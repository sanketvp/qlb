import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { ClaudeCodeLockTimeout, withCodexAuthLock, withProperLockfile } from '../src/cc-locks';
import { addCodexAccount, CodexAddError, productionCodexAddDeps } from '../src/codex-add';
import { codexFingerprint, type CodexAuthStableResult } from '../src/codex-auth';
import { CODEX_SWITCH_LOCK_STALE_MS, codexLockPaths, consumeCodexSlot, withCodexSwitchLock, type CodexConsumeOptions } from '../src/codex-consume';
import { classifyCodexSlotItem } from '../src/codex-repair';
import { CodexSlots, importActiveCodexSlot } from '../src/codex-slots';
import { runCodexImportActiveCommand } from '../src/commands/codex-import-active';
import refreshCommand, { readRefreshSnapshot } from '../src/commands/codex-refresh';
import { runCodexRepairCommand } from '../src/commands/codex-repair';
import { defaultConfig } from '../src/config';
import { MockKeychain, platformKeychain, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService } from '../src/keychain';
import type { CommandContext } from '../src/registry';
import { openStore } from '../src/store';
import { codexDocument } from '../test-support/codex-documents';

const S = 's:account';
const item = (slotId = S) => qlbKeychainService('openai-codex', slotId);

class RecordingKeychain extends MockKeychain {
  readonly writes: string[] = [];
  readonly unreadable = new Set<string>();
  setError: Error | null = null;

  override getSync(service: string, account: string): string {
    if (this.unreadable.has(service)) throw new Error('keychain helper failed');
    return super.getSync(service, account);
  }

  override setSync(service: string, account: string, value: string): void {
    this.writes.push(service);
    if (this.setError) throw this.setError;
    super.setSync(service, account, value);
  }
}

function harness(phase = 'cutover') {
  const root = mkdtempSync(join(tmpdir(), 'qlb-codex-repair-'));
  const home = join(root, 'home');
  const qlbHome = join(root, 'qlb');
  for (const dir of [home, qlbHome]) mkdirSync(dir);
  const dbPath = join(qlbHome, 'qlb.db');
  const keychain = new RecordingKeychain();
  const head = codexDocument('s', 'head');
  const store = openStore(dbPath);
  try {
    importActiveCodexSlot(head, { store, keychain, now: () => 1 });
  } finally {
    store.close();
  }
  const sql = (statement: string, ...params: Array<string | number | null>) => {
    const db = new DatabaseSync(dbPath);
    try { db.prepare(statement).run(...params); } finally { db.close(); }
  };
  sql('INSERT INTO lifecycle (state, began_at, cutover_at) VALUES (?, 1, 2)', phase);
  keychain.writes.length = 0;
  const authPath = join(home, 'auth.json');
  const stdout: string[] = [];
  const stderr: string[] = [];
  const config = { ...defaultConfig(home), dbPath, codexAuthJsonPath: authPath };
  const ctx: CommandContext = {
    stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line),
    env: { QLB_TEST_MODE: '1', HOME: home, QLB_HOME: qlbHome },
    config, loadConfig: () => config, home,
    registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
  };
  const query = <T>(statement: string, ...params: string[]): T[] => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try { return (db.prepare(statement).all(...params) as T[]).map((row) => ({ ...row })); } finally { db.close(); }
  };
  return {
    root, home, dbPath, keychain, head, authPath, stdout, stderr, ctx, sql, query,
    run: (args: string[], readLive?: () => Promise<CodexAuthStableResult>) =>
      runCodexRepairCommand(args, ctx, { keychain, ...(readLive ? { readLive } : {}) }),
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}

type Harness = ReturnType<typeof harness>;

const live = (doc: ReturnType<typeof codexDocument>) => async (): Promise<CodexAuthStableResult> => ({ status: 'ok', doc });

function snapshot(h: Harness): string {
  const tables = h.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name");
  return JSON.stringify(tables.map(({ name }) => [name, h.query(`SELECT * FROM "${name}"`)]));
}

function files(h: Harness): string[] {
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'locks' || entry.name.endsWith('.lock') ? [] : walk(path);
    return /-(wal|shm)$/.test(entry.name) ? [] : [relative(h.root, path)];
  });
  return walk(h.root).sort();
}

function slotRow(h: Harness, slotId = S) {
  return h.query<{ fingerprint: string; prev_fingerprint: string | null; last_refresh: string | null }>(
    'SELECT fingerprint, prev_fingerprint, last_refresh FROM codex_slots WHERE account_id = ?', slotId)[0];
}

function restores(h: Harness) {
  return h.query("SELECT from_fp, to_fp, by, evidence FROM lineage_log WHERE cause = 'slot-restore'");
}

describe('codex repair: classifier (T1)', () => {
  const head = codexDocument('s', 'head');
  const row = { fingerprint: codexFingerprint(head) };
  const value = (text: string) => ({ kind: 'value' as const, text });
  const cases: Array<[string, Parameters<typeof classifyCodexSlotItem>[1], Parameters<typeof classifyCodexSlotItem>[2], string]> = [
    ['tokens empty', row, value(JSON.stringify({ tokens: {} })), 'malformed'],
    ['same fingerprint, no identity', row, value(JSON.stringify({ ...head, tokens: { ...head.tokens, id_token: 'x.e30.sig', account_id: '' } })), 'malformed'],
  ];
  for (const [name, slot, read, expected] of cases) {
    it(name, () => assert.equal(classifyCodexSlotItem(S, slot, read), expected));
  }
});

describe('qlb codex repair', () => {
  it('a slot id containing whitespace exits 2 before the Keychain or the live login is read', async () => {
    for (const slotId of [' s:account', 's:account ', 's: account', 's:\taccount']) {
      const stderr: string[] = [];
      const ctx = { stdout: () => {}, stderr: (line: string) => stderr.push(line) } as unknown as CommandContext;
      const unused = (): never => { throw new Error('dependency used'); };
      assert.equal(await runCodexRepairCommand([slotId], ctx, {
        keychain: { getSync: unused, setSync: unused }, readLive: unused,
      }), 2, JSON.stringify(slotId));
      assert.deepEqual(stderr, ['usage: qlb codex repair <slot-id> | qlb codex repair --check [--json]']);
    }
  });

  it('restores a missing item from a live login at the head and leaves the row as it was (T2, T9)', async () => {
    const h = harness();
    try {
      h.keychain.deleteSync(item(), QLB_KEYCHAIN_ACCOUNT);
      writeFileSync(h.authPath, JSON.stringify(h.head));
      const before = { row: slotRow(h), files: files(h), relogins: h.query('SELECT * FROM relogin_events') };
      assert.equal(await h.run([S]), 0);
      assert.deepEqual(h.stdout, [`repaired ${S} from the live Codex login`]);
      assert.deepEqual(h.keychain.writes, [item()]);
      assert.deepEqual(JSON.parse(h.keychain.getSync(item(), QLB_KEYCHAIN_ACCOUNT)), h.head);
      assert.deepEqual(slotRow(h), before.row);
      assert.deepEqual(restores(h), [{ from_fp: null, to_fp: codexFingerprint(h.head), by: 'qlb-cli', evidence: 'repair' }]);
      assert.deepEqual(h.query('SELECT * FROM relogin_events'), before.relogins);
      assert.deepEqual(h.query('SELECT * FROM codex_stage_events'), []);
      assert.deepEqual(files(h), before.files);
      assert.equal(readFileSync(h.authPath, 'utf8'), JSON.stringify(h.head));
    } finally { h.close(); }
  });

  it('restores a missing or malformed item from a later login of the account and moves the head to it (T3)', async () => {
    const malformed = JSON.stringify(codexDocument('other', 'head'));
    for (const [name, seed] of [['missing', undefined], ['malformed', malformed]] as const) {
      const h = harness();
      try {
        if (seed === undefined) h.keychain.deleteSync(item(), QLB_KEYCHAIN_ACCOUNT);
        else h.keychain.setSync(item(), QLB_KEYCHAIN_ACCOUNT, seed);
        h.sql("UPDATE codex_slots SET dead = 1, dead_reason = 'invalid_grant', dead_at = 5, healed_at = 4, pending_adopt = 1 WHERE account_id = ?", S);
        h.keychain.writes.length = 0;
        const later = { ...codexDocument('s', 'later'), last_refresh: '2023-11-01T00:00:00.000Z' };
        assert.equal(await h.run([S], live(later)), 0, name);
        assert.deepEqual(h.keychain.writes, [item()], name);
        assert.deepEqual(JSON.parse(h.keychain.getSync(item(), QLB_KEYCHAIN_ACCOUNT)), later, name);
        const row = slotRow(h)!;
        assert.deepEqual([row.fingerprint, row.prev_fingerprint, row.last_refresh],
          [codexFingerprint(later), null, '2023-11-01T00:00:00.000Z'], name);
        assert.deepEqual(h.query('SELECT dead, dead_reason, dead_at, healed_at, pending_adopt FROM codex_slots WHERE account_id = ?', S),
          [{ dead: 0, dead_reason: null, dead_at: null, healed_at: null, pending_adopt: 0 }], name);
        assert.deepEqual(restores(h), [{ from_fp: null, to_fp: codexFingerprint(later), by: 'qlb-cli', evidence: 'repair' }], name);
      } finally { h.close(); }
    }
  });

  it('--check and repair use the login in CODEX_HOME, never an older default auth.json', async () => {
    const h = harness();
    try {
      h.keychain.deleteSync(item(), QLB_KEYCHAIN_ACCOUNT);
      writeFileSync(h.authPath, JSON.stringify(codexDocument('s', 'stale')));
      const codexHome = h.ctx.env.CODEX_HOME = join(h.root, 'codex');
      mkdirSync(codexHome);
      writeFileSync(join(codexHome, 'auth.json'), JSON.stringify(codexDocument('b', 'head')));
      const before = snapshot(h);
      assert.equal(await h.run(['--check']), 3);
      assert.deepEqual(h.stdout, [`${S} missing → log in to Codex as this account first (codex login), then run qlb codex repair ${S}`]);
      assert.equal(await h.run([S]), 3);
      assert.match(h.stderr.join('\n'), /^codex repair refused: live-not-slot;/);
      assert.deepEqual(h.keychain.writes, []);
      assert.equal(snapshot(h), before);

      const current = codexDocument('s', 'current');
      writeFileSync(join(codexHome, 'auth.json'), JSON.stringify(current));
      assert.equal(await h.run([S]), 0);
      assert.deepEqual(JSON.parse(h.keychain.getSync(item(), QLB_KEYCHAIN_ACCOUNT)), current);
      assert.equal(slotRow(h)!.fingerprint, codexFingerprint(current));
    } finally { h.close(); }
  });

  it('refuses with zero writes for every state and live login it cannot repair from (T4-T8)', async () => {
    const other = codexDocument('other', 'head');
    const cases: Array<{ name: string; setup: (h: Harness) => void; readLive?: () => Promise<CodexAuthStableResult>; exit: number; refusal: string }> = [
      { name: 'present', setup: () => {}, exit: 3, refusal: 'slot-present' },
      { name: 'diverged', setup: (h) => h.keychain.setSync(item(), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(codexDocument('s', 'other'))), exit: 3, refusal: 'slot-diverged' },
      { name: 'unreadable', setup: (h) => h.keychain.unreadable.add(item()), exit: 1, refusal: 'slot-unreadable' },
      { name: 'deleted row', setup: (h) => h.sql('DELETE FROM codex_slots WHERE account_id = ?', S), exit: 3, refusal: 'slot-not-found' },
      { name: 'archived row', setup: (h) => { h.sql('UPDATE codex_slots SET archived_at = 5 WHERE account_id = ?', S); h.keychain.deleteSync(item(), QLB_KEYCHAIN_ACCOUNT); }, exit: 3, refusal: 'slot-not-found' },
      { name: 'live missing', setup: (h) => h.keychain.deleteSync(item(), QLB_KEYCHAIN_ACCOUNT),
        readLive: async () => ({ status: 'missing' }), exit: 3, refusal: 'live-not-slot' },
      { name: 'live another account', setup: (h) => h.keychain.setSync(item(), QLB_KEYCHAIN_ACCOUNT, '{not json'), readLive: live(other), exit: 3, refusal: 'live-not-slot' },
    ];
    for (const c of cases) {
      const h = harness();
      try {
        c.setup(h);
        h.keychain.writes.length = 0;
        const before = { db: snapshot(h), files: files(h) };
        assert.equal(await h.run([S], c.readLive ?? live(h.head)), c.exit, c.name);
        assert.match(h.stderr.join('\n'), new RegExp(`^codex repair refused: ${c.refusal};`), c.name);
        assert.deepEqual(h.keychain.writes, [], c.name);
        assert.equal(snapshot(h), before.db, c.name);
        assert.deepEqual(files(h), before.files, c.name);
      } finally { h.close(); }
    }
  });

  it('is admitted where codex add is, including retired, and refused elsewhere', async () => {
    for (const [phase, exit] of [['cutting-over', 0], ['cutover', 0], ['retired', 0], ['pre-cutover', 3], ['rolled-back', 3]] as const) {
      const h = harness(phase);
      try {
        h.keychain.deleteSync(item(), QLB_KEYCHAIN_ACCOUNT);
        assert.equal(await h.run(['--check'], live(h.head)), 3, phase);
        assert.equal(h.stdout.pop(), exit === 0
          ? `${S} missing → the live Codex login is this account: run qlb codex repair ${S}`
          : `${S} missing → qlb codex repair is refused in this phase (phase=${phase})`, phase);
        assert.equal(await h.run([S], live(h.head)), exit, phase);
        if (exit === 3) assert.deepEqual(h.stderr, [`codex repair refused: phase=${phase}`], phase);
      } finally { h.close(); }
    }
  });

  it('holds the consume, switch and auth locks, so no QLB writer of the slot can run during a repair (T11c)', async () => {
    const h = harness();
    try {
      h.keychain.deleteSync(item(), QLB_KEYCHAIN_ACCOUNT);
      let entered!: () => void;
      let release!: () => void;
      const inside = new Promise<void>((resolve) => { entered = resolve; });
      const held = new Promise<void>((resolve) => { release = resolve; });
      const repair = h.run([S], async () => { entered(); await held; return { status: 'ok', doc: h.head }; });
      await inside;
      const quick = { timeoutMs: 50, retryMinMs: 1, retryJitterMs: 1 };
      await assert.rejects(withProperLockfile(codexLockPaths(h.dbPath, S).consume, { ...quick, stalenessMs: CODEX_SWITCH_LOCK_STALE_MS }, () => undefined),
        ClaudeCodeLockTimeout, 'consume');
      await assert.rejects(withCodexSwitchLock(h.dbPath, () => undefined, quick), ClaudeCodeLockTimeout, 'switch');
      await assert.rejects(withCodexAuthLock({ home: h.home, env: h.ctx.env, ...quick }, () => undefined), ClaudeCodeLockTimeout, 'auth');
      release();
      assert.equal(await repair, 0);
    } finally { h.close(); }
  });

  it('--check does not call a slot diverged when a repair finishes while it reads the live login', async () => {
    const h = harness();
    try {
      h.keychain.deleteSync(item(), QLB_KEYCHAIN_ACCOUNT);
      const later = live(codexDocument('s', 'later'));
      assert.equal(await h.run(['--check'], async () => {
        assert.equal(await h.run([S], later), 0);
        return later();
      }), 0);
      assert.equal(h.stdout.at(-1), `${S} present → nothing to repair`);
    } finally { h.close(); }
  });

  it('never prints credential bytes from the old item, the live login or a Keychain error (T16)', async () => {
    const h = harness();
    try {
      const canary = 'CANARY-7f3a';
      const login = codexDocument('s', `${canary}-refresh`);
      login.tokens.access_token = `${canary}-access`;
      h.keychain.setSync(item(), QLB_KEYCHAIN_ACCOUNT, `{"tokens":"${canary}-old"`);
      const readLive = live(login);
      for (const args of [['--check'], ['--check', '--json']]) await h.run(args, readLive);
      h.keychain.setError = new Error(`keychain set failed: ${canary}-error`);
      assert.equal(await h.run([S], readLive), 1);
      assert.equal(h.stderr.at(-1), 'codex repair failed before it finished; run qlb codex repair --check, then rerun');
      h.keychain.setError = null;
      assert.equal(await h.run([S], readLive), 0);
      for (const args of [[S], ['--check', '--json']]) await h.run(args, readLive);
      const output = [...h.stdout, ...h.stderr].join('\n');
      assert.equal(output.includes(canary), false);
    } finally { h.close(); }
  });

  it('--check reports each slot, its advice and the fence, writes nothing, and exits 1 over 3 over 0 (T17)', async () => {
    const h = harness();
    try {
      const store = openStore(h.dbPath);
      try {
        for (const user of ['d', 'f', 'm', 'u']) importActiveCodexSlot(codexDocument(user, 'head'), { store, keychain: h.keychain, now: () => 1 });
      } finally { store.close(); }
      h.keychain.setSync(item('d:account'), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(codexDocument('d', 'other')));
      h.keychain.setSync(item('f:account'), QLB_KEYCHAIN_ACCOUNT, 'garbage');
      h.keychain.deleteSync(item('m:account'), QLB_KEYCHAIN_ACCOUNT);
      h.keychain.unreadable.add(item('u:account'));
      h.sql("INSERT INTO config (key, value) VALUES ('codex.recoveryFence', ?)", JSON.stringify({ v: 1, switchId: 1, attempt: 'fixture',
        from: 'a:account', to: S, publishedAt: 1, reason: 'slot-split', involvedAccounts: [S], since: 1 }));
      h.keychain.writes.length = 0;
      const before = snapshot(h);
      const onM = live(codexDocument('m', 'head'));

      assert.equal(await h.run(['--check'], onM), 1);
      assert.deepEqual(h.stdout, [
        'd:account diverged → a valid login of this account at another fingerprint; no qlb command resolves this yet, so leave the item as it is',
        'f:account malformed → log in to Codex as this account first (codex login), then run qlb codex repair f:account',
        'm:account missing → the live Codex login is this account: run qlb codex repair m:account',
        `${S} present → nothing to repair`,
        'u:account unreadable → retry; the Keychain is locked or its helper failed',
        'switch recovery is fenced (slot-split); run qlb codex latch clear to re-check it',
      ]);
      h.stdout.length = 0;
      assert.equal(await h.run(['--check', '--json'], onM), 1);
      const report = JSON.parse(h.stdout[0]!) as { slots: Array<{ slotId: string; state: string }>; fence: string | null };
      assert.deepEqual(report.slots.map(({ slotId, state }) => [slotId, state]),
        [['d:account', 'diverged'], ['f:account', 'malformed'], ['m:account', 'missing'], [S, 'present'], ['u:account', 'unreadable']]);
      assert.equal(report.fence, 'slot-split');
      assert.equal(snapshot(h), before);

      h.keychain.unreadable.clear();
      h.sql("DELETE FROM codex_slots WHERE account_id = 'u:account'");
      assert.equal(await h.run(['--check'], onM), 3);
      h.sql("DELETE FROM codex_slots WHERE account_id <> ?", S);
      assert.equal(await h.run(['--check'], onM), 0);
      h.sql("UPDATE config SET value = NULL WHERE key = 'codex.recoveryFence'");
      h.stdout.length = 0;
      assert.equal(await h.run(['--check', '--json'], onM), 0);
      assert.equal(JSON.parse(h.stdout[0]!).fence, 'switch-recovery-malformed');
      assert.deepEqual(h.keychain.writes, []);

      h.stdout.length = 0;
      h.ctx.config.dbPath = join(h.root, 'absent', 'qlb.db');
      assert.equal(await h.run(['--check', '--json'], onM), 0);
      assert.deepEqual(JSON.parse(h.stdout[0]!), { slots: [], fence: null });
    } finally { h.close(); }
  });

  it('rejects a missing id, an extra argument and --check with an id', async () => {
    for (const args of [[], [S, 'extra'], ['--check', S], ['--json'], ['--check', '--json', 'x']]) {
      const h = harness();
      try {
        assert.equal(await h.run(args), 2, JSON.stringify(args));
      } finally { h.close(); }
    }
  });
});

describe('qlb codex repair never reinstalls a login QLB already moved past (SAN-322)', () => {
  const login = (refresh: string) => codexDocument('s', refresh);
  const fp = (refresh: string) => codexFingerprint(login(refresh));
  const rotateTo = (refresh: string): CodexConsumeOptions['transport'] => async () => ({
    status: 200, body: JSON.stringify({ refresh_token: refresh, access_token: login(refresh).tokens.access_token }),
  });
  const lostAnswer: CodexConsumeOptions['transport'] = async () => { throw new Error('connection reset after the send'); };

  async function consume(h: Harness, minute: number, transport: CodexConsumeOptions['transport']) {
    const store = openStore(h.dbPath);
    try {
      const slots = new CodexSlots({ keychain: h.keychain, stashDir: join(h.root, 'unclaimed'), now: () => 1 });
      return (await consumeCodexSlot({
        accountId: S, snapshot: slots.readSlot(S, { fresh: true }).document, trigger: 'force', force: true,
        slots, store, holders: async () => [], now: () => 1_700_000_000_000 + minute * 60_000, transport,
      })).status;
    } finally { store.close(); }
  }

  /** F→G→H through the real consume; #600 then holds no spend row for F. */
  async function rotateTwice(h: Harness): Promise<void> {
    assert.equal(await consume(h, 1, rotateTo('g')), 'refreshed');
    assert.equal(await consume(h, 2, rotateTo('h')), 'refreshed');
    assert.equal(slotRow(h)!.fingerprint, fp('h'));
    assert.deepEqual(h.query("SELECT key FROM config WHERE key LIKE 'codex.spend.%' AND key LIKE ?", `%${fp('head')}`), []);
  }

  const damage = (h: Harness, bytes: string | undefined) => {
    if (bytes === undefined) h.keychain.deleteSync(item(), QLB_KEYCHAIN_ACCOUNT);
    else h.keychain.setSync(item(), QLB_KEYCHAIN_ACCOUNT, bytes);
    h.keychain.writes.length = 0;
  };

  async function assertRefusedUnchanged(h: Harness, refresh: string, label: string): Promise<void> {
    const before = { db: snapshot(h), files: files(h) };
    h.stderr.length = 0;
    assert.equal(await h.run([S], live(login(refresh))), 3, label);
    assert.deepEqual(h.stderr, [`codex repair refused: live-superseded; the live Codex login is an older login of this account that QLB already replaced or sent; log in to Codex again (codex login), then rerun`], label);
    assert.deepEqual(h.keychain.writes, [], label);
    assert.equal(snapshot(h), before.db, label);
    assert.deepEqual(files(h), before.files, label);
  }

  for (const [state, bytes] of [['missing', undefined], ['malformed', '{not json']] as const) {
    it(`after F→G→H with the item ${state}, refuses a stale F or G and restores H`, async () => {
      const h = harness();
      try {
        await rotateTwice(h);
        damage(h, bytes);
        await assertRefusedUnchanged(h, 'head', `${state} F`);
        await assertRefusedUnchanged(h, 'g', `${state} G`);
        assert.equal(await h.run([S], live(login('h'))), 0, `${state} H`);
        assert.deepEqual(JSON.parse(h.keychain.getSync(item(), QLB_KEYCHAIN_ACCOUNT)), login('h'));
        assert.equal(slotRow(h)!.fingerprint, fp('h'));
      } finally { h.close(); }
    });
  }

  it('admits a new login no lineage or spend row knows, then still refuses the logins a restore cut off from the head', async () => {
    const h = harness();
    try {
      await rotateTwice(h);
      damage(h, undefined);
      assert.equal(await h.run([S], live(login('new'))), 0);
      assert.equal(slotRow(h)!.fingerprint, fp('new'));
      damage(h, undefined);
      // F's spend row is pruned and F is no ancestor of the new head; only its edge F→G proves it spent.
      await assertRefusedUnchanged(h, 'head', 'F after a restore to a new login');
      // H, the head the restore replaced, has no outgoing edge and no spend row; the lineage still records it.
      await assertRefusedUnchanged(h, 'h', 'the replaced head H after a restore to a new login');
    } finally { h.close(); }
  });

  it('refuses a held token with no outgoing edge, and restores the head while its own send is held', async () => {
    const h = harness();
    try {
      await rotateTwice(h);
      assert.equal(await consume(h, 3, lostAnswer), 'spend-held');
      damage(h, undefined);
      assert.equal(await h.run([S], live(login('h'))), 0, 'the head with a held spend row is restored as before');
      assert.equal(await consume(h, 4, rotateTo('never')), 'spend-held', 'consume still refuses to send the held head');
      damage(h, undefined);
      assert.equal(await h.run([S], live(login('new'))), 0);
      damage(h, undefined);
      assert.deepEqual(h.query('SELECT from_fp FROM lineage_log WHERE from_fp = ?', fp('h')), [], 'H has no outgoing edge');
      await assertRefusedUnchanged(h, 'h', 'held H after a restore to a new login');
    } finally { h.close(); }
  });

  it('--check tells the owner to log in again instead of running a repair that refuses', async () => {
    const h = harness();
    try {
      await rotateTwice(h);
      damage(h, undefined);
      const before = snapshot(h);
      assert.equal(await h.run(['--check'], live(login('head'))), 3);
      assert.deepEqual(h.stdout, [`${S} missing → the live Codex login is an older login of this account that QLB already replaced or sent; log in to Codex again (codex login), then run qlb codex repair ${S}`]);
      h.stdout.length = 0;
      assert.equal(await h.run(['--check'], live(login('h'))), 3);
      assert.deepEqual(h.stdout, [`${S} missing → the live Codex login is this account: run qlb codex repair ${S}`]);
      assert.equal(snapshot(h), before);
      assert.deepEqual(h.keychain.writes, []);
    } finally { h.close(); }
  });
});

describe('guidance for a missing or malformed managed-slot item', () => {
  const hint = (state: string) => `managed slot ${S} Keychain item is ${state}; run qlb codex repair ${S} while Codex is logged in as that account`;
  const damaged: Array<[string, string, string | undefined]> = [
    ['missing', 'missing', undefined],
    ['unparseable', 'malformed', '{not json'],
    ['same fingerprint, another identity', 'malformed', JSON.stringify(codexDocument('other', 'head'))],
  ];
  const damage = (h: Harness, bytes: string | undefined, keychain: Pick<MockKeychain, 'setSync' | 'deleteSync'> = h.keychain) => {
    if (bytes === undefined) keychain.deleteSync(item(), QLB_KEYCHAIN_ACCOUNT);
    else keychain.setSync(item(), QLB_KEYCHAIN_ACCOUNT, bytes);
  };

  it('import-active refuses with the repair hint, does not throw, and writes nothing (T13)', async () => {
    for (const [name, state, bytes] of damaged) {
      const h = harness();
      try {
        damage(h, bytes);
        h.keychain.writes.length = 0;
        const before = snapshot(h);
        const exit = await runCodexImportActiveCommand([], h.ctx, {
          keychain: h.keychain,
          readAuth: async () => ({ status: 'ok', doc: h.head }),
          writeAuth: async () => { throw new Error('auth.json must not be written'); },
          withAuthLock: withCodexAuthLock,
        });
        assert.equal(exit, 3, name);
        assert.deepEqual(h.stderr, [`codex import-active refused: ${hint(state)}`], name);
        assert.deepEqual(h.keychain.writes, [], name);
        assert.equal(snapshot(h), before, name);
      } finally { h.close(); }
    }
  });

  it('add --replace refuses with the repair hint before rekeying: no backup, no Keychain or row change (T14)', async () => {
    const replace = async (h: Harness) => {
      const store = openStore(h.dbPath);
      try {
        const deps = productionCodexAddDeps(store, h.keychain, h.ctx.env);
        deps.login = async (options) => {
          writeFileSync(join(options.cwd, 'auth.json'), JSON.stringify(codexDocument('s', 'second')), { mode: 0o600 });
          return 0;
        };
        return await addCodexAccount({ home: h.home, nativeAuthPath: h.authPath, replace: S }, deps);
      } finally { store.close(); }
    };
    const legacy = (h: Harness) => {
      const store = openStore(h.dbPath);
      try { store.upsertAccount('account', 'openai-codex', 'legacy'); } finally { store.close(); }
      writeFileSync(h.authPath, '{}');
    };
    const control = harness();
    try {
      legacy(control);
      assert.ok((await replace(control)).rekey.backupTaken, 'the fixture is a legacy-rekey candidate');
    } finally { control.close(); }

    for (const [name, state, bytes] of damaged) {
      const h = harness();
      try {
        legacy(h);
        damage(h, bytes);
        h.keychain.writes.length = 0;
        const before = { db: snapshot(h), files: files(h) };
        await assert.rejects(replace(h), (error: unknown) =>
          error instanceof CodexAddError && error.exitCode === 3 && error.message === hint(state), name);
        assert.deepEqual(h.keychain.writes, [], name);
        assert.equal(snapshot(h), before.db, name);
        assert.deepEqual(files(h), before.files, name);
      } finally { h.close(); }
    }
  });

  it('codex refresh reports slot-removed or slot-malformed with the repair hint and exits 3 (T14r)', async () => {
    for (const [name, state, bytes] of [...damaged, ['own fingerprint, another identity', 'malformed', JSON.stringify(codexDocument('other', 'fresh'))]] as const) {
      const h = harness();
      try {
        h.sql('DELETE FROM active_login');
        if (bytes !== undefined) damage(h, bytes, platformKeychain);
        assert.equal(await refreshCommand.execute!([S, '--force'], h.ctx), 3, name);
        assert.deepEqual(h.stdout, [`${S}: ${state === 'missing' ? 'slot-removed' : 'slot-malformed'}`], name);
        assert.deepEqual(h.stderr, [hint(state)], name);
      } finally {
        try { platformKeychain.deleteSync(item(), QLB_KEYCHAIN_ACCOUNT); } catch {}
        h.close();
      }
    }
  });

  it('codex refresh keeps a Keychain failure transient and a slot without a row plain slot-removed (T14r)', () => {
    const throwing = (error: Error) => ({ readSlot: () => { throw error; } });
    assert.deepEqual(readRefreshSnapshot(throwing(new Error('keychain helper failed')), S, true), { ok: false, result: { status: 'transient' } });
    const notFound = new Error(`keychain get failed for service=${item()} account=${QLB_KEYCHAIN_ACCOUNT}: item not found`);
    assert.deepEqual(readRefreshSnapshot(throwing(notFound), S, false), { ok: false, result: { status: 'slot-removed' } });
    assert.deepEqual(readRefreshSnapshot(throwing(new Error('stored Codex document is malformed')), S, false), { ok: false, result: { status: 'slot-malformed' } });
  });
});

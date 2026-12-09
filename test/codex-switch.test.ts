import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { existsSync, fsyncSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, type TestContext } from 'node:test';

import { attributeForPhase, checkCodexSwitchPreconditions, codexAuthFileIdentity, codexOldAccountLine, listCodexOldAccountSessions, classifyPostPublish, codexWatchTick, runDueCodexWatches, type CodexWatch, resolveRecoveryVerdict, reconcileCodexRecovery, reconcileCodexRecoveryLocked, switchCodex, codexRecoveryFenceState, freshenCodexTarget, preflightCodexLive, publishCodexAuth, type CodexSwitchDeps, type SwitchCodexInput, observeLiveCodex, withCodexSwitchLocks, CodexLiveChanged, probeCodexSwitchJournal, recordCodexSwitchRefusal } from '../src/codex-switch';
import { type CodexSwitchJournal, codexSwitchJournalOwnerLockPath, codexSwitchJournalPath, deleteCodexSwitchJournalIf, executingCodexAttempts, finishCodexSwitchAttempt, markCodexSwitchJournalUnresolved, readCodexSwitchJournal, releaseCodexSwitchJournal, releaseCodexSwitchJournalHeld, withCodexSwitchJournalOwner, writeCodexSwitchJournal } from '../src/codex-switch-journal';
import { ClaudeCodeLockTimeout, CodexAuthLockCompromised, codexAuthLockDir, withCodexAuthLock } from '../src/cc-locks';
import { codexLockPaths, consumeCodexSlot, withCodexSwitchLock } from '../src/codex-consume';
import { accessExpiry, codexFingerprint, codexIdentity, readCodexAuthStable, readCodexAuthStableWithStat, writeCodexAuthAtomic, type CodexAuthDocument } from '../src/codex-auth';
import { repairCodexSlot } from '../src/codex-repair';
import { CodexStashUnverifiable, importActiveCodexSlot } from '../src/codex-slots';
import { MockKeychain, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService, type KeychainBackend } from '../src/keychain';
import { assertReopened, flowBackend } from '../test-support/flow-backend';
import { holderSets, provenLiveness, readCodexSwitchHistory, startTime, type CodexProcess, type CodexRecoveryFence } from '../src/codex-sessions';
import { isProcIdentity, ownStartTime } from '../src/process-sighting';
import { procStartedBefore } from '../test-support/fake-proc';
import { consumeUnderCodexLocks, runCodexRefreshCommand } from '../src/commands/codex-refresh';
import { runCodexImportActiveCommand } from '../src/commands/codex-import-active';
import { createSwitchOpenAiCodexCommand } from '../src/commands/switch-openai-codex';
import { defaultConfig } from '../src/config';
import { discoverCommands, type CommandContext } from '../src/registry';
import { assertAdmitted, beginCutover, type LifecycleOperation } from '../src/lifecycle';
import { openStore, type Store } from '../src/store';
import { withL13Transaction } from '../src/codex-l13-store';
import { decideL13Receipt, type L13Attempt, type L13Evidence, type L13SwitchRow } from '../src/codex-l13';

/** SAN-340: the auth.json identity an ok row records for its watch, for a harness whose live file is <root>/auth.json. */
const watchedOf = (h: { root: string }): string | null => codexAuthFileIdentity(join(h.root, 'auth.json'));

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'qlb-codex-switch-'));
  const stashDir = join(root, 'stash');
  mkdirSync(stashDir);
  const store = openStore(join(root, 'qlb.db'));
  const db = (store as unknown as { db: DatabaseSync }).db;
  const deps = (overrides: Partial<CodexSwitchDeps> = {}): CodexSwitchDeps => ({
    store,
    readLive: async () => ({ status: 'ok', doc: {} as never, sha256: 'sha256-file:fixture', inode: 1 }),
    cswapProcesses: () => [],
    now: () => 1_700_000_000_000,
    attempt: 'attempt-fixture',
    // Switch tests run with the go-live flag on; the latch tests cover it off (KTD17).
    flagEnabled: true,
    ...overrides,
  });
  return { root, stashDir, store, db, deps };
}

const psReportsLstart = (lstart: string) => (recorded: Pick<CodexProcess, 'pid' | 'lstart'>) =>
  provenLiveness(recorded, { source: 'ps', runPs: async () => `${lstart}\n`, probePid: () => 'present' });

function lstartShiftedBy(lstart: string, ms: number): string {
  const [, weekday, day, month, year, time] = /^(\w{3}), (\d{2}) (\w{3}) (\d{4}) (\S+) GMT$/.exec(new Date(startTime(lstart)! + ms).toUTCString())!;
  return `${weekday} ${month} ${Number(day)} ${time} ${year}`;
}

/** KTD17: an automatic switch is admitted only while a Stage 2 run is open. */
function openStage2(store: ReturnType<typeof openStore>, at = 1_699_999_999_000): void {
  store.appendCodexStageEvent({ kind: 'stage-start', now: at, lifecycleId: null, buildStamp: null, flagEnabled: true, stage: 2,
    detail: { allow: [], frozenStatus: 'pass' } });
}

function freshenJwt(payload: Record<string, unknown>): string {
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;
}

function freshenDocument(expiry: number, refresh = 'freshen-refresh-a'): CodexAuthDocument {
  return {
    tokens: {
      id_token: freshenJwt({ 'https://api.openai.com/auth': { chatgpt_user_id: 'target', chatgpt_account_id: 'account' } }),
      access_token: freshenJwt({ exp: Math.floor(expiry / 1_000) }),
      refresh_token: refresh,
      account_id: 'account',
    },
    last_refresh: '2023-10-01T00:00:00.000Z',
  };
}

function freshenHarness(expiryOffset: number) {
  const h = fixture();
  const now = 1_700_000_000_000;
  const target = 'target:account';
  const journalDir = join(h.root, 'journal');
  let current = freshenDocument(now + expiryOffset);
  // The managed-slot metadata C10 checks before spending a grant (repairDrift).
  insertSlot(h.db, target);
  h.db.prepare('UPDATE codex_slots SET fingerprint = ? WHERE account_id = ?').run(codexFingerprint(current), target);
  let posts = 0;
  let writes = 0;
  let onTransport: () => void = () => {};
  const slots = {
    readSlot: () => ({ document: current, fingerprint: codexFingerprint(current) }),
    writeSlot: (_accountId: string, next: CodexAuthDocument) => { writes += 1; current = next; },
    stashUnclaimed: () => 'unused',
  };
  const transport = async () => {
    onTransport();
    posts += 1;
    return {
      status: 200,
      body: JSON.stringify({
        refresh_token: `freshen-refresh-${posts + 1}`,
        access_token: freshenJwt({ exp: Math.floor((now + 20 * 60_000) / 1_000) }),
      }),
    };
  };
  const run = (overrides: Partial<CodexSwitchDeps> = {}) => freshenCodexTarget(h.deps({
    dbPath: h.store.dbPath, slots, list: async () => [], transport, journalDir, ...overrides,
  }), { target, now, trigger: 'manual' });
  return {
    ...h, now, target, journalDir, slots, run, posts: () => posts, writes: () => writes, current: () => current,
    onTransport: (handler: () => void) => { onTransport = handler; },
  };
}

function recordFreshenHolder(h: ReturnType<typeof freshenHarness>, pid = 742): CodexProcess {
  h.store.recordSwitch({
    ts: 1, provider: 'openai-codex', fromAccount: 'old:account', toAccount: h.target,
    trigger: 'manual', outcome: 'failed',
  });
  return { pid, lstart: 'Sat Oct 24 12:00:00 2026', host: 'codex' };
}

function insertSlot(db: DatabaseSync, accountId: string, options: { dead?: boolean; pendingAdopt?: boolean } = {}): void {
  const separator = accountId.indexOf(':');
  db.prepare(`INSERT INTO codex_slots (
    account_id, chatgpt_user_id, chatgpt_account_id, fingerprint, prev_fingerprint,
    dead, pending_adopt, added_at, source
  ) VALUES (?, ?, ?, 'fingerprint', NULL, ?, ?, 1, 'fixture')`).run(
    accountId,
    separator === -1 ? accountId : accountId.slice(0, separator),
    separator === -1 ? accountId : accountId.slice(separator + 1),
    options.dead ? 1 : 0,
    options.pendingAdopt ? 1 : 0,
  );
}

function onUnclaimedLookup(store: Pick<Store, 'getCodexSlotByIdentity'>, identity: string, then: () => void): void {
  const lookup = store.getCodexSlotByIdentity.bind(store);
  store.getCodexSlotByIdentity = (accountId: string) => {
    const slot = lookup(accountId);
    if (accountId === identity) then();
    return slot;
  };
}

function dropSwitchLock(h: { store: { dbPath: string } }): void {
  const switchLock = codexLockPaths(h.store.dbPath, '').switch;
  for (const entry of readdirSync(switchLock)) if (entry.startsWith('.qlb-owner-')) rmSync(join(switchLock, entry));
}

function observedDocument(user: string, refresh: string): CodexAuthDocument {
  const document = freshenDocument(1_700_100_000_000, refresh);
  return {
    ...document,
    tokens: {
      ...document.tokens,
      id_token: freshenJwt({ 'https://api.openai.com/auth': { chatgpt_user_id: user, chatgpt_account_id: 'account' } }),
    },
  };
}

function observeHarness() {
  const h = fixture();
  const keychain = new MockKeychain();
  const authPath = join(h.root, 'auth.json');
  const a0 = observedDocument('a', 'a0');
  const plan = importActiveCodexSlot(a0, { store: h.store, keychain, now: () => 1 });
  writeFileSync(authPath, JSON.stringify(a0));
  // Idempotent by fingerprint, like CodexSlots.ensureUnclaimedStash.
  const stashed = new Set<string>();
  let stashError: Error | undefined;
  const slots = {
    readSlot: (accountId: string) => {
      const document = JSON.parse(keychain.getSync(qlbKeychainService('openai-codex', accountId), QLB_KEYCHAIN_ACCOUNT)) as CodexAuthDocument;
      return { document, fingerprint: codexFingerprint(document) };
    },
    ensureUnclaimedStash: async (document: CodexAuthDocument) => {
      if (stashError) throw stashError;
      const fingerprint = codexFingerprint(document);
      const created = !stashed.has(fingerprint);
      stashed.add(fingerprint);
      return { stashId: `fixture-stash-${fingerprint}`, created };
    },
  };
  const run = (
    overrides: Partial<CodexSwitchDeps> = {},
    assertHeld: () => void = () => undefined,
    options?: Parameters<typeof observeLiveCodex>[2],
  ) => observeLiveCodex(h.deps({
    dbPath: h.store.dbPath,
    authPath,
    keychain,
    slots: slots as never,
    list: async () => [],
    readLive: () => readCodexAuthStableWithStat(authPath, { delayMs: 0 }),
    ...overrides,
  }), assertHeld, options);
  return {
    ...h, keychain, authPath, a0, plan, slots, run,
    stashes: () => stashed.size,
    stashError: (error: Error | undefined) => { stashError = error; },
  };
}

function scalarCount(db: DatabaseSync, sql: string): number {
  return (db.prepare(sql).get() as { count: number }).count;
}

type TreeSnapshotEntry =
  | { path: string; type: 'file'; mode: number; bytes: Buffer }
  | { path: string; type: 'dir'; mode: number }
  | { path: string; type: 'symlink'; mode: number; target: string }
  | { path: string; type: 'other'; mode: number };

function snapshotFiles(root: string): TreeSnapshotEntry[] {
  if (!existsSync(root)) return [];
  const entries: TreeSnapshotEntry[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(directory, entry.name);
      const stat = lstatSync(path);
      const snapshot = { path: relative(root, path), mode: stat.mode };
      if (stat.isDirectory()) {
        entries.push({ ...snapshot, type: 'dir' });
        visit(path);
      } else if (stat.isFile()) {
        entries.push({ ...snapshot, type: 'file', bytes: readFileSync(path) });
      } else if (stat.isSymbolicLink()) {
        entries.push({ ...snapshot, type: 'symlink', target: readlinkSync(path) });
      } else {
        entries.push({ ...snapshot, type: 'other' });
      }
    }
  };
  visit(root);
  return entries;
}

function snapshotDatabase(db: DatabaseSync): Array<[string, unknown[]]> {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>)
    .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()] as [string, unknown[]]);
}

function switchRows(db: DatabaseSync): Array<Record<string, unknown>> {
  return (db.prepare(`SELECT provider, from_account, to_account, trigger, outcome, detail, steps_json, published_at
    FROM switch_log ORDER BY id`).all() as Array<Record<string, unknown>>).map((row) => ({ ...row }));
}

function switchHarness<K extends KeychainBackend = MockKeychain>(keychain: K = new MockKeychain() as KeychainBackend as K) {
  const h = fixture();
  const authPath = join(h.root, 'auth.json');
  const now = 1_700_000_000_000;
  const a = observedDocument('a', 'switch-a');
  const b = observedDocument('b', 'switch-b');
  importActiveCodexSlot(a, { store: h.store, keychain, now: () => now - 10 });
  importActiveCodexSlot(b, { store: h.store, keychain, now: () => now - 5 });
  h.store.setActiveLogin('openai-codex', 'a:account', 'import', now - 1);
  writeFileSync(authPath, JSON.stringify(a));
  const slots = {
    readSlot: (id: string) => {
      const text = keychain.getSync(qlbKeychainService('openai-codex', id), QLB_KEYCHAIN_ACCOUNT);
      // As CodexSlots.readService: an unparseable stored document is reported as malformed.
      let doc: CodexAuthDocument;
      try { doc = JSON.parse(text) as CodexAuthDocument; } catch { throw new Error('stored Codex document is malformed'); }
      return { document: doc, fingerprint: codexFingerprint(doc) };
    },
    writeSlot: (id: string, document: CodexAuthDocument) => {
      keychain.setSync(qlbKeychainService('openai-codex', id), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(document));
      h.db.prepare('UPDATE codex_slots SET fingerprint = ? WHERE account_id = ?').run(codexFingerprint(document), id);
    },
    stashUnclaimed: () => 'unused',
    ensureUnclaimedStash: async () => ({ stashId: 'unused', created: false }),
  };
  let tick = now;
  const runWith = (overrides: Partial<CodexSwitchDeps> = {}, input = { target: 'b:account', trigger: 'manual' }) => switchCodex(h.deps({ authPath, dbPath: h.store.dbPath, journalDir: join(h.root, 'journal'),
    authLockOptions: { home: h.root, timeoutMs: 50, retryMinMs: 1, retryJitterMs: 1 }, keychain, slots: slots as never,
    list: async () => [], transport: async () => { throw new Error('unexpected transport'); }, readLive: () => readCodexAuthStableWithStat(authPath, { delayMs: 0 }), now: () => tick++,
    sleep: async () => undefined, journalOwner: { pid: process.pid, lstart: 'fixture-owner' }, attempt: 'switch-attempt', ...overrides }), input);
  const recover = (overrides: Partial<CodexSwitchDeps> = {}) => reconcileCodexRecovery(h.deps({ authPath, dbPath: h.store.dbPath, journalDir: join(h.root, 'journal'),
    authLockOptions: { home: h.root, timeoutMs: 50, retryMinMs: 1, retryJitterMs: 1 }, keychain, slots: slots as never,
    list: async () => [], transport: async () => { throw new Error('unexpected transport'); }, readLive: () => readCodexAuthStableWithStat(authPath, { delayMs: 0 }), now: () => tick++,
    journalOwner: { pid: process.pid, lstart: 'fixture-owner' }, attempt: 'recovery-attempt', ...overrides }));
  const recoverLocked = (assertHeld: () => void, overrides: Partial<CodexSwitchDeps> = {}) => reconcileCodexRecoveryLocked(h.deps({ authPath,
    dbPath: h.store.dbPath, journalDir: join(h.root, 'journal'), keychain, slots: slots as never, list: async () => [],
    readLive: () => readCodexAuthStableWithStat(authPath, { delayMs: 0 }), now: () => tick++, attempt: 'recovery-attempt', ...overrides }), assertHeld);
  return { ...h, authPath, a, b, keychain, slots, run: () => runWith(), runWith, recover, recoverLocked };
}

describe('Codex switch preflight and preconditions', () => {
  it('refuses a missing, dead or pending-adopt target with one refused row', () => {
    const h = fixture();
    try {
      h.store.setActiveLogin('openai-codex', 'from:account', 'import');
      insertSlot(h.db, 'dead:account', { dead: true });
      insertSlot(h.db, 'pending:account', { pendingAdopt: true });

      const cases = [
        ['missing:account', 'target-missing'],
        ['dead:account', 'target-dead'],
        ['pending:account', 'target-pending-adopt'],
      ] as const;
      for (const [target, reason] of cases) {
        const result = checkCodexSwitchPreconditions(h.deps(), { target, trigger: 'manual' });
        assert.equal(result.kind, 'refused');
        if (result.kind === 'refused') assert.equal(result.reason, reason);
      }

      // A target that names no Codex slot is stored as the placeholder plus its length, never as typed (SAN-198).
      assert.deepEqual(switchRows(h.db), cases.map(([target, reason]) => ({
        provider: 'openai-codex', from_account: 'from:account',
        to_account: target === 'missing:account' ? '<unknown-target>' : target,
        trigger: 'manual', outcome: 'refused', detail: reason,
        steps_json: JSON.stringify(target === 'missing:account'
          ? { attempt: 'attempt-fixture', via: 'switch', targetLength: target.length }
          : { attempt: 'attempt-fixture', via: 'switch' }),
        published_at: null,
      })));
    } finally {
      h.store.close();
      rmSync(h.root, { recursive: true, force: true });
    }
  });

  it('a refusal row never stores a CLI target that names no Codex slot (SAN-198)', () => {
    const h = fixture();
    try {
      insertSlot(h.db, 'known:account');
      const typed = `typed-${'x'.repeat(16 * 1024)}`;
      // Refused before the target is looked up: the C-swap check runs first.
      checkCodexSwitchPreconditions(h.deps({ cswapProcesses: () => [{ pid: 1 }] }), { target: typed, trigger: 'manual' });
      checkCodexSwitchPreconditions(h.deps({ cswapProcesses: () => [{ pid: 1 }] }), { target: 'known:account', trigger: 'manual' });
      // The switch-engine refusal writer (switch-busy, codex-writing, ...) shares the rule.
      recordCodexSwitchRefusal(h.deps(), { from: null, target: typed, trigger: 'manual', reason: 'switch-busy' });
      recordCodexSwitchRefusal(h.deps(), { from: null, target: 'known:account', trigger: 'manual', reason: 'switch-busy' });
      const rows = switchRows(h.db);
      assert.deepEqual(rows.map((row) => [row.to_account, row.detail, JSON.parse(String(row.steps_json)).targetLength]), [
        ['<unknown-target>', 'cswap-process-alive', typed.length],
        ['known:account', 'cswap-process-alive', undefined],
        ['<unknown-target>', 'switch-busy', typed.length],
        ['known:account', 'switch-busy', undefined],
      ]);
      const stored = JSON.stringify(h.db.prepare('SELECT * FROM switch_log').all());
      assert.equal(stored.includes('typed-'), false);
    } finally {
      h.store.close();
      rmSync(h.root, { recursive: true, force: true });
    }
  });

  it('refuses when a C-swap process is alive or the process table cannot be read', () => {
    const h = fixture();
    try {
      insertSlot(h.db, 'target:account');
      const alive = checkCodexSwitchPreconditions(h.deps({ cswapProcesses: () => [{ pid: 1 }] }), {
        target: 'target:account', trigger: 'manual',
      });
      const unreadable = checkCodexSwitchPreconditions(h.deps({ cswapProcesses: () => { throw new Error('fixture'); } }), {
        target: 'target:account', trigger: 'manual',
      });
      assert.deepEqual([alive, unreadable].map((result) => result.kind === 'refused' ? result.reason : result.kind), [
        'cswap-process-alive', 'cswap-process-check-failed',
      ]);
      assert.deepEqual(switchRows(h.db).map((row) => row.detail), ['cswap-process-alive', 'cswap-process-check-failed']);
    } finally {
      h.store.close();
      rmSync(h.root, { recursive: true, force: true });
    }
  });

  it('a failed refusal write is not recorded as a process-table failure', () => {
    const h = fixture();
    try {
      insertSlot(h.db, 'target:account');
      const store = Object.create(h.store) as typeof h.store;
      let writes = 0;
      store.recordSwitch = (input) => {
        writes += 1;
        if (writes === 1) throw new Error('fixture store write failed');
        return h.store.recordSwitch(input);
      };
      assert.throws(
        () => checkCodexSwitchPreconditions(h.deps({ store, cswapProcesses: () => [{ pid: 1 }] }), {
          target: 'target:account', trigger: 'manual',
        }),
        /fixture store write failed/,
      );
      assert.equal(writes, 1, 'no second refusal row is attempted');
      assert.equal(switchRows(h.db).length, 0);
    } finally {
      h.store.close();
      rmSync(h.root, { recursive: true, force: true });
    }
  });

  it('an automatic trigger requires a valid codex.l13VerifiedAt receipt', () => {
    for (const [receipt, expected] of [
      [null, 'codex-l13-unverified'],
      ['', 'codex-l13-unverified'],
      ['abc', 'codex-l13-unverified'],
      ['8640000000000001', 'codex-l13-unverified'],
      ['8640000000000000', 'go'],
      ['1', 'go'],
    ] as const) {
      const h = fixture();
      try {
        insertSlot(h.db, 'target:account');
        if (receipt !== null) h.store.setConfig('codex.l13VerifiedAt', receipt);
        const result = checkCodexSwitchPreconditions(h.deps(), { target: 'target:account', trigger: 'proactive' });
        assert.deepEqual(result.kind === 'refused' ? result.reason : result.kind, expected);
        assert.deepEqual(switchRows(h.db).map((row) => row.detail), expected === 'go' ? [] : [expected]);
      } finally {
        h.store.close();
        rmSync(h.root, { recursive: true, force: true });
      }
    }
  });

  it('a manual trigger does not need the l13 receipt', () => {
    const h = fixture();
    try {
      insertSlot(h.db, 'target:account');
      assert.deepEqual(checkCodexSwitchPreconditions(h.deps(), { target: 'target:account', trigger: 'manual' }), { kind: 'go' });
      assert.equal(switchRows(h.db).length, 0);
    } finally {
      h.store.close();
      rmSync(h.root, { recursive: true, force: true });
    }
  });

  it('preflight writes nothing for a missing or unreadable file', async () => {
    const h = fixture();
    try {
      h.store.setConfig('fixture.config', 'unchanged');
      const configBefore = h.db.prepare('SELECT key, value FROM config ORDER BY key').all();
      const rowsBefore = switchRows(h.db);
      const stashBefore = readdirSync(h.stashDir);

      assert.deepEqual(await preflightCodexLive(h.deps({ readLive: async () => ({ status: 'missing' }) })), {
        kind: 'refused', reason: 'codex-logged-out', write: false,
      });
      assert.deepEqual(await preflightCodexLive(h.deps({ readLive: async () => ({ status: 'unreadable', code: 'EACCES' }) })), {
        kind: 'refused', reason: 'codex-auth-unreadable', write: false,
      });
      assert.deepEqual(switchRows(h.db), rowsBefore);
      assert.deepEqual(h.db.prepare('SELECT key, value FROM config ORDER BY key').all(), configBefore);
      assert.deepEqual(readdirSync(h.stashDir), stashBefore);
    } finally {
      h.store.close();
      rmSync(h.root, { recursive: true, force: true });
    }
  });
});

function failFsync(t: TestContext, kind: 'file' | 'directory', code: string): void {
  const fs = require('node:fs') as typeof import('node:fs');
  const { fsyncSync, fstatSync } = fs;
  t.mock.method(fs, 'fsyncSync', (fd: number) => {
    if (fstatSync(fd).isDirectory() === (kind === 'directory')) throw Object.assign(new Error(`fixture ${kind} fsync failure`), { code });
    return fsyncSync(fd);
  });
}

function journalFixture(root: string, overrides: Partial<CodexSwitchJournal> = {}): CodexSwitchJournal {
  return {
    v: 2, attemptId: 'attempt-1', from: 'from:account', to: 'to:account',
    target: { identity: { chatgpt_user_id: 'target', account_id: 'account' }, fingerprint: 'fp-target' },
    adoptingTarget: [], trigger: 'manual', decision: null,
    openSessions: [{ pid: 4101, lstart: 'Wed Oct 28 10:00:00 2026', host: 'codex' }],
    outgoing: { sha256: 'sha256-file:outgoing', inode: 42 }, publishedAt: 1_700_000_000_000,
    owner: { pid: 4101, lstart: 'Wed Oct 28 10:00:00 2026', state: 'active' },
    ...overrides,
  };
}

describe('Codex publish wrapper and post-publish classifier — C6-14', () => {
  function document(refresh: string): CodexAuthDocument {
    return freshenDocument(1_700_000_000_000 + 60 * 60_000, refresh);
  }

  function journal(root: string, target: CodexAuthDocument, overrides: Partial<CodexSwitchJournal> = {}): CodexSwitchJournal {
    return journalFixture(root, {
      target: { identity: { chatgpt_user_id: 'target', account_id: 'account' }, fingerprint: codexFingerprint(target) },
      ...overrides,
    });
  }

  it('the published target bytes classify ok', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-codex-publish-'));
    try {
      const path = join(root, 'auth.json');
      const target = document('target-refresh');
      const result = await publishCodexAuth(path, target);
      assert.equal(result.stage, 'published');
      const observed = await readCodexAuthStableWithStat(path, { delayMs: 0 });
      assert.equal(classifyPostPublish({ journal: journal(root, target), publish: result, observed,
        targetSlotFp: codexFingerprint(target) }), 'ok');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('a thrown rename classifies not-landed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-codex-publish-'));
    const mutableFs = require('node:fs') as { renameSync: typeof renameSync };
    const originalRename = mutableFs.renameSync;
    try {
      const path = join(root, 'auth.json');
      const target = document('target-refresh');
      mutableFs.renameSync = () => { throw Object.assign(new Error('fixture rename failure'), { code: 'ENOSPC' }); };
      const result = await publishCodexAuth(path, target);
      assert.equal(result.stage, 'rename-threw');
      const observed = { status: 'ok', doc: target, sha256: 'sha256-file:target', inode: 101 } as const;
      assert.equal(classifyPostPublish({ journal: journal(root, target), publish: result, observed,
        targetSlotFp: codexFingerprint(target) }), 'not-landed');
    } finally {
      mutableFs.renameSync = originalRename;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('unchanged inode and bytes classify not-landed in recovery', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-codex-publish-'));
    try {
      const target = document('target-refresh');
      const unchanged = { status: 'ok', doc: target, sha256: 'sha256-file:outgoing', inode: 42 } as const;
      assert.equal(classifyPostPublish({ journal: journal(root, target), observed: unchanged,
        targetSlotFp: codexFingerprint(target) }), 'not-landed');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('a parent-directory fsync error after the rename is verified, never classified not-landed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-codex-publish-'));
    const mutableFs = require('node:fs') as { fsyncSync: typeof fsyncSync };
    const originalFsync = mutableFs.fsyncSync;
    let fsyncs = 0;
    try {
      const path = join(root, 'auth.json');
      const target = document('target-refresh');
      mutableFs.fsyncSync = ((fd: number) => {
        fsyncs += 1;
        if (fsyncs === 2) throw Object.assign(new Error('fixture directory fsync failure'), { code: 'EIO' });
        return originalFsync(fd);
      }) as typeof fsyncSync;
      const result = await publishCodexAuth(path, target);
      assert.equal(result.stage, 'published');
      assert.ok(result.dirFsyncError instanceof Error);
      assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), target, 'rename landed before the directory sync failed');
      const observed = await readCodexAuthStableWithStat(path, { delayMs: 0 });
      assert.equal(classifyPostPublish({ journal: journal(root, target), publish: result, observed,
        targetSlotFp: codexFingerprint(target) }), 'ok');
    } finally {
      mutableFs.fsyncSync = originalFsync;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a publish through a symlinked auth.json fsyncs the directory the rename landed in (C6-14 r1)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-codex-publish-'));
    const mutableFs = require('node:fs') as { openSync: typeof import('node:fs').openSync };
    const originalOpen = mutableFs.openSync;
    const opened: string[] = [];
    try {
      const realDir = join(root, 'real');
      const linkDir = join(root, 'codex');
      mkdirSync(realDir);
      mkdirSync(linkDir);
      writeFileSync(join(realDir, 'auth.json'), '{}\n');
      const path = join(linkDir, 'auth.json');
      symlinkSync(join(realDir, 'auth.json'), path);
      const target = document('target-refresh');
      mutableFs.openSync = ((file: Parameters<typeof originalOpen>[0], ...rest: unknown[]) => {
        opened.push(String(file));
        return (originalOpen as (...args: unknown[]) => number)(file, ...rest);
      }) as typeof originalOpen;
      const result = await publishCodexAuth(path, target);
      mutableFs.openSync = originalOpen;
      assert.equal(result.stage, 'published');
      assert.equal(result.stage === 'published' ? result.dirFsyncError : 'n/a', undefined);
      assert.ok(lstatSync(path).isSymbolicLink(), 'the symlink is written through, not replaced');
      assert.deepEqual(JSON.parse(readFileSync(join(realDir, 'auth.json'), 'utf8')), target);
      assert.ok(opened.includes(realpathSync(realDir)), `the rename's directory is fsynced (opened: ${opened.join(', ')})`);
    } finally {
      mutableFs.openSync = originalOpen;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a directory fsync the filesystem does not support is reported as dirFsyncError (SAN-260)', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-codex-publish-'));
    try {
      failFsync(t, 'directory', 'EINVAL');
      const result = await publishCodexAuth(join(root, 'auth.json'), document('target-refresh'));
      assert.ok(result.stage === 'published');
      assert.equal((result.dirFsyncError as NodeJS.ErrnoException | undefined)?.code, 'EINVAL');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('a content fsync the filesystem does not support leaves the live file unpublished (SAN-260)', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-codex-publish-'));
    try {
      const path = join(root, 'auth.json');
      writeFileSync(path, '{"outgoing":true}\n');
      failFsync(t, 'file', 'EINVAL');
      const result = await publishCodexAuth(path, document('target-refresh'));
      assert.equal(result.stage, 'rename-threw');
      assert.equal(readFileSync(path, 'utf8'), '{"outgoing":true}\n');
      assert.deepEqual(readdirSync(root), ['auth.json']);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('slot B replaced after the swap with the live file still on the published bytes classifies target-changed', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-codex-publish-'));
    try {
      const target = document('target-refresh');
      const observed = { status: 'ok', doc: target, sha256: 'sha256-file:target', inode: 101 } as const;
      assert.equal(classifyPostPublish({ journal: journal(root, target), observed,
        targetSlotFp: 'sha256:replacement' }), 'target-changed');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('slot B and the live file both moved to B′ by an import after the swap classify target-changed, not ok', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-codex-publish-'));
    try {
      const target = document('target-refresh');
      const imported = { ...target, last_refresh: '2023-10-02T00:00:00.000Z' };
      const observed = { status: 'ok', doc: imported, sha256: 'sha256-file:imported', inode: 101 } as const;
      assert.equal(classifyPostPublish({ journal: journal(root, target), observed,
        targetSlotFp: 'sha256:imported-slot' }), 'target-changed');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("slot B moved by QLB's own recorded post-publish adopt is not target-changed", () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-codex-publish-'));
    try {
      const target = document('target-refresh');
      const adopted = document('adopted-refresh');
      const observed = { status: 'ok', doc: adopted, sha256: 'sha256-file:adopted', inode: 101 } as const;
      assert.deepEqual(classifyPostPublish({ journal: journal(root, target, { adoptingTarget: [codexFingerprint(adopted)] }), observed,
        targetSlotFp: codexFingerprint(adopted) }), { status: 'external', doc: adopted });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('the outgoing inode with different bytes is external', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-codex-publish-'));
    try {
      const target = document('target-refresh');
      const external = document('external-refresh');
      const observed = { status: 'ok', doc: external, sha256: 'sha256-file:external', inode: 42 } as const;
      assert.deepEqual(classifyPostPublish({ journal: journal(root, target), observed,
        targetSlotFp: codexFingerprint(target) }), { status: 'external', doc: external });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('unreadable passes through', () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-codex-publish-'));
    try {
      const target = document('target-refresh');
      const observed = { status: 'unreadable', code: 'EACCES' } as const;
      assert.equal(classifyPostPublish({ journal: journal(root, target), observed,
        targetSlotFp: codexFingerprint(target) }), observed);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('phase-aware attribution and §3.1 recovery resolution — C6-15', () => {
  function targetDocument(refresh = 'target-refresh'): CodexAuthDocument {
    return freshenDocument(1_700_000_000_000 + 60 * 60_000, refresh);
  }
  /** A document whose S29 identity is `<user>:account`. */
  function identityDocument(user: string, refresh: string): CodexAuthDocument {
    const doc = targetDocument(refresh);
    return { ...doc, tokens: { ...doc.tokens, id_token: freshenJwt({ 'https://api.openai.com/auth': { chatgpt_user_id: user, chatgpt_account_id: 'account' } }) } };
  }
  function context(target: CodexAuthDocument, phase: 'post' | 'recovery' | 'watch' = 'post', overrides: Record<string, unknown> = {}) {
    const journal = journalFixture('unused', {
      to: 'target:account',
      target: { identity: { chatgpt_user_id: 'target', account_id: 'account' }, fingerprint: codexFingerprint(target) },
    });
    const slotHeads = new Map<string, string | null>([
      ['from:account', codexFingerprint(identityDocument('from', 'from-head'))],
      ['target:account', codexFingerprint(target)],
    ]);
    return { phase, journal, targetSlotFingerprint: codexFingerprint(target), slotHeads, live: target, ...overrides } as const;
  }

  it('§3.1 not-landed is resolvable in post-publish and recovery', () => {
    const target = targetDocument();
    for (const phase of ['post', 'recovery'] as const) {
      assert.deepEqual(resolveRecoveryVerdict('not-landed', undefined, context(target, phase)), {
        class: 'resolvable', effect: { outcome: 'failed', detail: 'not-published' },
      });
    }
  });

  it('§3.1 ok requires both the live and current slot B fingerprints in post, recovery and watch', () => {
    const target = targetDocument();
    for (const phase of ['post', 'recovery', 'watch'] as const) {
      const verdict = resolveRecoveryVerdict('ok', { action: 'noop', accountId: 'target:account' }, context(target, phase));
      assert.equal(verdict.class, 'resolvable');
      if (verdict.class === 'resolvable') assert.equal(verdict.effect.outcome, phase === 'watch' ? 'quiet' : 'ok');
    }
  });

  it("a classified ok whose slot B moved by QLB's own adopt is not the §3.1 ok row", () => {
    const target = targetDocument();
    const moved = targetDocument('target-rotation');
    const verdict = resolveRecoveryVerdict('ok', { action: 'republish-forbidden', slotId: 'target:account' }, context(target, 'recovery', {
      targetSlotFingerprint: codexFingerprint(moved), live: target,
      journal: journalFixture('unused', {
        to: 'target:account',
        target: { identity: { chatgpt_user_id: 'target', account_id: 'account' }, fingerprint: codexFingerprint(target) },
        adoptingTarget: [codexFingerprint(moved)],
      }),
    }));
    assert.deepEqual(verdict, {
      class: 'unresolved', reason: 'target-ancestor', involvedAccounts: ['from:account', 'target:account'],
    });
  });

  it('target-changed after an import becomes resolvable only as failed(target-changed) once live equals the current slot head', () => {
    const target = targetDocument();
    const imported = targetDocument('imported-target');
    const slotHeads = new Map([['from:account', codexFingerprint(identityDocument('from', 'from-head'))], ['target:account', codexFingerprint(imported)]]);
    const unresolved = resolveRecoveryVerdict('target-changed', { action: 'adopt', accountId: 'target:account' }, context(target, 'recovery', {
      targetSlotFingerprint: codexFingerprint(imported), slotHeads, live: target,
    }));
    assert.equal(unresolved.class, 'unresolved');
    const resolved = resolveRecoveryVerdict('target-changed', { action: 'noop', accountId: 'target:account' }, context(target, 'recovery', {
      targetSlotFingerprint: codexFingerprint(imported), slotHeads, live: imported,
    }));
    assert.deepEqual(resolved, { class: 'resolvable', effect: { outcome: 'failed', detail: 'target-changed' } });
  });

  it('target-changed resolves as failed(target-changed) once live equals the outgoing slot\'s current head', () => {
    const target = targetDocument();
    const imported = targetDocument('imported-target');
    const fromHead = identityDocument('from', 'from-head');
    const verdict = resolveRecoveryVerdict('target-changed', undefined, context(target, 'recovery', {
      targetSlotFingerprint: codexFingerprint(imported),
      slotHeads: new Map([['from:account', codexFingerprint(fromHead)], ['target:account', codexFingerprint(imported)]]),
      live: fromHead,
    }));
    assert.deepEqual(verdict, { class: 'resolvable', effect: { outcome: 'failed', detail: 'target-changed' } });
  });

  it('an unresolved target-changed with live on a third managed slot C involves {from, to, C} without attribution', () => {
    const target = targetDocument();
    const imported = targetDocument('imported-target');
    const thirdLive = identityDocument('third', 'third-older');
    const verdict = resolveRecoveryVerdict('target-changed', undefined, context(target, 'recovery', {
      targetSlotFingerprint: codexFingerprint(imported),
      slotHeads: new Map([
        ['from:account', codexFingerprint(identityDocument('from', 'from-head'))],
        ['target:account', codexFingerprint(imported)],
        ['third:account', codexFingerprint(identityDocument('third', 'third-head'))],
      ]),
      live: thirdLive,
    }));
    assert.deepEqual(verdict, {
      class: 'unresolved', reason: 'target-changed', involvedAccounts: ['from:account', 'target:account', 'third:account'],
    });
  });

  it('a slot-split attribution keeps target-changed unresolved even when live equals the split slot\'s DB fingerprint', () => {
    const target = targetDocument();
    const imported = targetDocument('imported-target');
    const verdict = resolveRecoveryVerdict('target-changed', { action: 'slot-split', accountId: 'target:account' }, context(target, 'recovery', {
      targetSlotFingerprint: codexFingerprint(imported),
      // A split slot has no established head.
      slotHeads: new Map([['from:account', codexFingerprint(identityDocument('from', 'from-head'))], ['target:account', null]]),
      live: imported,
    }));
    assert.deepEqual(verdict, { class: 'unresolved', reason: 'slot-split', involvedAccounts: ['from:account', 'target:account'] });
  });

  it('§3.1 settled-on-target is ok in post/recovery and quiet-adopted in watch', () => {
    const target = targetDocument();
    const rotation = targetDocument('target-rotation');
    const external = { status: 'external', doc: rotation } as const;
    for (const phase of ['post', 'recovery'] as const) {
      assert.deepEqual(resolveRecoveryVerdict(external, { action: 'adopt', accountId: 'target:account' }, context(target, phase, { live: rotation })),
        { class: 'resolvable', effect: { outcome: 'ok', adopted: true } });
    }
    assert.deepEqual(resolveRecoveryVerdict(external, { action: 'adopt', accountId: 'target:account' }, context(target, 'watch', { live: rotation })),
      { class: 'resolvable', effect: { outcome: 'quiet', adopted: true } });
  });

  it('§3.1 settled-on-from-or-third-slot resolves to a revert in every phase', () => {
    const target = targetDocument();
    const third = targetDocument('third-rotation');
    for (const phase of ['post', 'recovery', 'watch'] as const) {
      assert.deepEqual(resolveRecoveryVerdict({ status: 'external', doc: third }, { action: 'drift', accountId: 'third:account', disposition: 'noop' },
        context(target, phase, { live: third })), { class: 'resolvable', effect: { outcome: 'reverted-by-codex', accountId: 'third:account' } });
    }
  });

  it('republish-slot onto the outgoing slot after the rename resolves to reverted-by-codex', () => {
    const target = targetDocument();
    for (const phase of ['post', 'recovery', 'watch'] as const) {
      assert.deepEqual(resolveRecoveryVerdict({ status: 'external', doc: target }, { action: 'republish-forbidden', slotId: 'from:account' }, context(target, phase)),
        { class: 'resolvable', effect: { outcome: 'reverted-by-codex', accountId: 'from:account' } });
    }
  });

  it('republish-slot onto the target is unresolved target-ancestor', () => {
    const target = targetDocument();
    for (const phase of ['post', 'recovery', 'watch'] as const) {
      const verdict = resolveRecoveryVerdict({ status: 'external', doc: target }, { action: 'republish-forbidden', slotId: 'target:account' }, context(target, phase));
      assert.equal(verdict.class, 'unresolved');
      if (verdict.class === 'unresolved') assert.equal(verdict.reason, 'target-ancestor');
    }
  });

  it('slot-split direct or as drift disposition is unresolved', () => {
    const target = targetDocument();
    for (const attribution of [
      { action: 'slot-split', accountId: 'third:account' },
      { action: 'drift', accountId: 'third:account', disposition: 'slot-split' },
    ] as const) {
      for (const phase of ['post', 'recovery', 'watch'] as const) {
        const verdict = resolveRecoveryVerdict({ status: 'external', doc: target }, attribution, context(target, phase));
        assert.equal(verdict.class, 'unresolved');
        if (verdict.class === 'unresolved') assert.equal(verdict.reason, 'slot-split');
      }
    }
  });

  it('an unresolved slot-split onto a third slot C involves {from, to, C}', () => {
    const target = targetDocument();
    assert.deepEqual(resolveRecoveryVerdict({ status: 'external', doc: target }, { action: 'slot-split', accountId: 'third:account' }, context(target)), {
      class: 'unresolved', reason: 'slot-split', involvedAccounts: ['from:account', 'target:account', 'third:account'],
    });
  });

  it('§3.1 unknown identity, stash-unverifiable and wiped have their table effects in every phase', () => {
    const target = targetDocument();
    for (const phase of ['post', 'recovery', 'watch'] as const) {
      assert.equal(resolveRecoveryVerdict({ status: 'external', doc: target }, { action: 'unclaimed' }, context(target, phase)).class, 'resolvable');
      const stash = resolveRecoveryVerdict({ status: 'external', doc: target }, { action: 'stash-unverifiable' }, context(target, phase));
      assert.deepEqual(stash, { class: 'unresolved', reason: 'stash-unverifiable', involvedAccounts: '*' });
      assert.equal(resolveRecoveryVerdict({ status: 'wiped', error: { ok: false, error: 'tokens-empty', status: 'wiped' } }, undefined, context(target, phase)).class, 'resolvable');
    }
  });

  it('§3.1 missing is unresolved after publish/recovery and stopped in watch', () => {
    const target = targetDocument();
    for (const phase of ['post', 'recovery'] as const) {
      assert.deepEqual(resolveRecoveryVerdict({ status: 'missing' }, undefined, context(target, phase, { live: undefined })),
        { class: 'unresolved', reason: 'logged-out', involvedAccounts: '*' });
    }
    assert.deepEqual(resolveRecoveryVerdict({ status: 'missing' }, undefined, context(target, 'watch', { live: undefined })),
      { class: 'resolvable', effect: { outcome: 'stopped', reason: 'logged-out' } });
  });

  it('§3.1 unstable and unreadable are pending in every phase', () => {
    const target = targetDocument();
    for (const phase of ['post', 'recovery', 'watch'] as const) {
      assert.deepEqual(resolveRecoveryVerdict({ status: 'unstable' }, undefined, context(target, phase)), { class: 'pending', status: 'unstable' });
      assert.deepEqual(resolveRecoveryVerdict({ status: 'unreadable', code: 'EIO' }, undefined, context(target, phase)), { class: 'pending', status: 'unreadable' });
    }
  });

  it('an unresolved verdict with no establishable identity involves every account', () => {
    const target = targetDocument();
    const malformed = { tokens: {} } as CodexAuthDocument;
    assert.deepEqual(resolveRecoveryVerdict({ status: 'external', doc: malformed }, { action: 'slot-split', accountId: 'third:account' },
      context(target, 'recovery', { live: malformed })), { class: 'unresolved', reason: 'slot-split', involvedAccounts: '*' });
  });

  it('a forbidden republish writes nothing to auth.json, Keychain or SQLite', async () => {
    const h = fixture();
    const keychain = new MockKeychain();
    const oldLive = targetDocument('live-a0');
    const newerSlot = targetDocument('slot-a1');
    const authPath = join(h.root, 'auth.json');
    try {
      const plan = importActiveCodexSlot(oldLive, { store: h.store, keychain, now: () => 1 });
      importActiveCodexSlot(newerSlot, { store: h.store, keychain, now: () => 2 });
      writeFileSync(authPath, JSON.stringify(oldLive));
      const service = qlbKeychainService('openai-codex', plan.slotId);
      const keychainBefore = codexFingerprint(JSON.parse(keychain.getSync(service, QLB_KEYCHAIN_ACCOUNT)) as CodexAuthDocument);
      const slotBefore = h.store.getCodexSlot(plan.slotId)?.fingerprint;
      const rowsBefore = h.db.prepare('SELECT COUNT(*) AS count FROM lineage_log').get() as { count: number };
      const result = await attributeForPhase({ assertHeld: () => undefined }, 'post', {
        store: h.store, keychain, slot: { accountId: plan.slotId, document: newerSlot }, live: oldLive,
        republish: () => writeFileSync(authPath, JSON.stringify(newerSlot)),
      });
      assert.deepEqual(result, { action: 'republish-forbidden', slotId: plan.slotId });
      assert.equal(codexFingerprint(JSON.parse(readFileSync(authPath, 'utf8')) as CodexAuthDocument), codexFingerprint(oldLive));
      assert.equal(codexFingerprint(JSON.parse(keychain.getSync(service, QLB_KEYCHAIN_ACCOUNT)) as CodexAuthDocument), keychainBefore);
      assert.equal(h.store.getCodexSlot(plan.slotId)?.fingerprint, slotBefore);
      assert.deepEqual(h.db.prepare('SELECT COUNT(*) AS count FROM lineage_log').get(), rowsBefore);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a forbidden republish whose stored document lacks identity claims is attributed to the selected slot, not to from', async () => {
    const h = fixture();
    const keychain = new MockKeychain();
    const oldLive = targetDocument('live-b0');
    const newerSlot = targetDocument('slot-b1');
    try {
      const plan = importActiveCodexSlot(oldLive, { store: h.store, keychain, now: () => 1 });
      importActiveCodexSlot(newerSlot, { store: h.store, keychain, now: () => 2 });
      // Same lineage bytes (fingerprint), but no identity claims to re-derive the slot from.
      const claimless = { ...newerSlot, tokens: { ...newerSlot.tokens, id_token: freshenJwt({}) } };
      const result = await attributeForPhase({ assertHeld: () => undefined }, 'recovery', {
        store: h.store, keychain, slot: { accountId: plan.slotId, document: claimless }, live: oldLive,
      });
      assert.deepEqual(result, { action: 'republish-forbidden', slotId: plan.slotId });
      assert.deepEqual(resolveRecoveryVerdict({ status: 'external', doc: oldLive }, result, context(newerSlot, 'recovery', { live: oldLive })), {
        class: 'unresolved', reason: 'target-ancestor', involvedAccounts: ['from:account', 'target:account'],
      });
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a forbidden republish with no establishable slot is unresolved and involves every account', () => {
    const target = targetDocument();
    for (const phase of ['post', 'recovery', 'watch'] as const) {
      assert.deepEqual(resolveRecoveryVerdict({ status: 'external', doc: target }, { action: 'republish-forbidden', slotId: null }, context(target, phase)),
        { class: 'unresolved', reason: 'target-ancestor', involvedAccounts: '*' });
    }
  });

  it('an external slot-split onto C without an explicit live document involves {from, to, C}', () => {
    const target = targetDocument();
    const third = identityDocument('third', 'third-live');
    assert.deepEqual(resolveRecoveryVerdict({ status: 'external', doc: third }, { action: 'slot-split', accountId: 'third:account' },
      context(target, 'recovery', { live: undefined })), {
      class: 'unresolved', reason: 'slot-split', involvedAccounts: ['from:account', 'target:account', 'third:account'],
    });
  });

  it('watch on an unclaimed identity stops with activeAccountId null', () => {
    const target = targetDocument();
    assert.deepEqual(resolveRecoveryVerdict({ status: 'external', doc: target }, { action: 'unclaimed' }, context(target, 'watch')), {
      class: 'resolvable', effect: { outcome: 'stopped', reason: 'unknown-live-identity', activeAccountId: null },
    });
  });

  it('attribution receives assertHeld in every phase', async () => {
    const h = fixture();
    const keychain = new MockKeychain();
    const document = targetDocument();
    try {
      const plan = importActiveCodexSlot(document, { store: h.store, keychain, now: () => 1 });
      for (const phase of ['pre', 'post', 'recovery', 'watch'] as const) {
        let assertions = 0;
        const result = await attributeForPhase({ assertHeld: () => { assertions += 1; } }, phase, {
          store: h.store, keychain, slot: { accountId: plan.slotId, document }, live: document,
        });
        assert.equal(result.action, 'noop');
        assert.ok(assertions > 0, `${phase} forwards assertHeld into attribution`);
      }
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });
});

describe('Codex locked observe step — C6-16', () => {
  it('truncated auth.json five times refuses codex-writing and leaves the file hash unchanged', async () => {
    const h = observeHarness();
    try {
      writeFileSync(h.authPath, '{"tokens":');
      const before = readFileSync(h.authPath, 'utf8');
      let reads = 0;
      const result = await h.run({ readLive: () => readCodexAuthStableWithStat(h.authPath, {
        attempts: 5, delayMs: 0,
        openRead: () => {
          reads += 1;
          return { text: readFileSync(h.authPath, 'utf8'), ino: statSync(h.authPath).ino };
        },
      }) });
      assert.deepEqual(result, { outcome: 'refused', reason: 'codex-writing' });
      assert.equal(reads, 10);
      assert.equal(readFileSync(h.authPath, 'utf8'), before);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('same identity and lineage settles noop and appends no observation', async () => {
    const h = observeHarness();
    try {
      h.store.recordCodexObservation({ identity: h.plan.slotId, lineageFp: codexFingerprint(h.a0), by: 'qlb-switch', now: 0 });
      const result = await h.run();
      assert.equal(result.outcome, 'settled');
      assert.equal(scalarCount(h.db, 'SELECT COUNT(*) AS count FROM codex_live_observations'), 1);
      assert.equal(scalarCount(h.db, "SELECT COUNT(*) AS count FROM lineage_log WHERE cause = 'adopt'"), 0);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('first observation with an empty graph adopts a1 with one adopt lineage row (B3)', async () => {
    const h = observeHarness();
    const a1 = observedDocument('a', 'a1');
    try {
      writeFileSync(h.authPath, JSON.stringify(a1));
      const result = await h.run();
      assert.equal(result.outcome, 'settled');
      assert.equal(h.store.getCodexSlot(h.plan.slotId)?.fingerprint, codexFingerprint(a1));
      assert.equal(scalarCount(h.db, "SELECT COUNT(*) AS count FROM lineage_log WHERE cause = 'adopt' AND by = 'tool'"), 1);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('slot newer than live republishes the slot and restarts', async () => {
    const h = observeHarness();
    const a1 = observedDocument('a', 'a1');
    try {
      importActiveCodexSlot(a1, { store: h.store, keychain: h.keychain, now: () => 2 });
      await assert.rejects(h.run(), CodexLiveChanged);
      assert.equal(codexFingerprint(JSON.parse(readFileSync(h.authPath, 'utf8')) as CodexAuthDocument), codexFingerprint(a1));
      assert.equal((await h.run()).outcome, 'settled');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a Codex write before the step-2 republish is not overwritten', async () => {
    const h = observeHarness();
    const a1 = observedDocument('a', 'a1');
    const codexWrite = observedDocument('a', 'codex-write');
    try {
      importActiveCodexSlot(a1, { store: h.store, keychain: h.keychain, now: () => 2 });
      let calls = 0;
      await assert.rejects(h.run({ readLive: async () => {
        calls += 1;
        if (calls === 2) writeFileSync(h.authPath, JSON.stringify(codexWrite));
        return readCodexAuthStableWithStat(h.authPath, { delayMs: 0 });
      } }, () => undefined, { onRepublish: 'settle' }), CodexLiveChanged);
      assert.equal(codexFingerprint(JSON.parse(readFileSync(h.authPath, 'utf8')) as CodexAuthDocument), codexFingerprint(codexWrite));
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a republish whose rename throws refuses republish-failed and leaves active unchanged', async () => {
    const h = observeHarness();
    const a1 = observedDocument('a', 'a1');
    const mutableFs = require('node:fs') as { renameSync: typeof renameSync };
    const originalRename = mutableFs.renameSync;
    try {
      importActiveCodexSlot(a1, { store: h.store, keychain: h.keychain, now: () => 2 });
      const activeBefore = h.store.getCodexActiveLogin();
      mutableFs.renameSync = () => { throw new Error('fixture rename failure'); };
      assert.deepEqual(await h.run(), { outcome: 'refused', reason: 'republish-failed' });
      assert.equal(h.store.getCodexActiveLogin(), activeBefore);
    } finally {
      mutableFs.renameSync = originalRename;
      h.store.close(); rmSync(h.root, { recursive: true, force: true });
    }
  });

  it('a crash after the step-2 republish leaves the file on the slot and the rerun records noop attribution', async () => {
    const h = observeHarness();
    const a1 = observedDocument('a', 'a1');
    const originalMark = h.store.markCodexSlotImportedActive.bind(h.store);
    try {
      importActiveCodexSlot(a1, { store: h.store, keychain: h.keychain, now: () => 2 });
      let crash = true;
      h.store.markCodexSlotImportedActive = ((...args: Parameters<typeof h.store.markCodexSlotImportedActive>) => {
        if (crash) { crash = false; throw new Error('fixture crash'); }
        return originalMark(...args);
      }) as typeof h.store.markCodexSlotImportedActive;
      await assert.rejects(h.run(), /fixture crash/);
      assert.equal(codexFingerprint(JSON.parse(readFileSync(h.authPath, 'utf8')) as CodexAuthDocument), codexFingerprint(a1));
      assert.equal((await h.run()).outcome, 'settled');
      assert.equal(scalarCount(h.db, "SELECT COUNT(*) AS count FROM lineage_log WHERE cause = 'adopt'"), 0);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('another known slot settles as outgoing with set_by adopt', async () => {
    const h = observeHarness();
    const b0 = observedDocument('b', 'b0');
    try {
      const b = importActiveCodexSlot(b0, { store: h.store, keychain: h.keychain, now: () => 2 });
      h.store.setActiveLogin('openai-codex', h.plan.slotId, 'import');
      writeFileSync(h.authPath, JSON.stringify(b0));
      assert.equal((await h.run()).outcome, 'settled');
      assert.equal(h.store.getCodexActiveLogin(), b.slotId);
      assert.equal((h.db.prepare("SELECT set_by FROM active_login WHERE provider = 'openai-codex'").get() as { set_by: string }).set_by, 'adopt');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('an unknown identity is stashed once, clears active_login and refuses unknown-live-identity', async () => {
    const h = observeHarness();
    const unknown = observedDocument('unknown', 'unknown-0');
    try {
      writeFileSync(h.authPath, JSON.stringify(unknown));
      assert.deepEqual(await h.run(), { outcome: 'refused', reason: 'unknown-live-identity' });
      assert.equal(h.stashes(), 1);
      assert.equal(h.store.getCodexActiveLogin(), null);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a stash that is unverifiable leaves active_login unchanged', async () => {
    const h = observeHarness();
    try {
      writeFileSync(h.authPath, JSON.stringify(observedDocument('unknown', 'unknown-0')));
      const active = h.store.getCodexActiveLogin();
      h.stashError(new CodexStashUnverifiable());
      assert.deepEqual(await h.run(), { outcome: 'refused', reason: 'stash-unverifiable' });
      assert.equal(h.store.getCodexActiveLogin(), active);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a wiped file writes one wiped event per transition', async () => {
    const h = observeHarness();
    const wiped = { status: 'wiped', error: { ok: false, error: 'tokens-empty', status: 'wiped' } } as const;
    try {
      assert.deepEqual(await h.run({ readLive: async () => wiped }), { outcome: 'refused', reason: 'wiped' });
      assert.deepEqual(await h.run({ readLive: async () => wiped }), { outcome: 'refused', reason: 'wiped' });
      await h.run();
      assert.deepEqual(await h.run({ readLive: async () => wiped }), { outcome: 'refused', reason: 'wiped' });
      assert.equal(scalarCount(h.db, "SELECT COUNT(*) AS count FROM relogin_events WHERE kind = 'wiped'"), 2);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a lost auth lock aborts before any write', async () => {
    const h = observeHarness();
    const a1 = observedDocument('a', 'a1');
    try {
      writeFileSync(h.authPath, JSON.stringify(a1));
      const before = scalarCount(h.db, 'SELECT COUNT(*) AS count FROM codex_live_observations');
      await assert.rejects(h.run({}, () => { throw new Error('auth lock lost'); }), /auth lock lost/);
      assert.equal(scalarCount(h.db, 'SELECT COUNT(*) AS count FROM codex_live_observations'), before);
      assert.equal(h.store.getCodexSlot(h.plan.slotId)?.fingerprint, codexFingerprint(h.a0));

      const republish = observeHarness();
      try {
        importActiveCodexSlot(a1, { store: republish.store, keychain: republish.keychain, now: () => 2 });
        let assertions = 0;
        await assert.rejects(republish.run({}, () => {
          assertions += 1;
          if (assertions === 3) throw new Error('auth lock lost');
        }), /auth lock lost/);
        assert.equal(codexFingerprint(JSON.parse(readFileSync(republish.authPath, 'utf8')) as CodexAuthDocument), codexFingerprint(republish.a0));
      } finally { republish.store.close(); rmSync(republish.root, { recursive: true, force: true }); }
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a crash inside the step-2 adopt is repaired by the next switch with exactly one adopt lineage row', async () => {
    const h = observeHarness();
    const a1 = observedDocument('a', 'a1');
    try {
      writeFileSync(h.authPath, JSON.stringify(a1));
      await assert.rejects(h.run({ observationBeforeSaveCommit: () => { throw new Error('fixture crash'); } }), /fixture crash/);
      assert.equal((await h.run()).outcome, 'settled');
      assert.equal(scalarCount(h.db, "SELECT COUNT(*) AS count FROM lineage_log WHERE cause = 'adopt' AND by = 'tool'"), 1);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a DB/Keychain split on the active slot refuses slot-split', async () => {
    const h = observeHarness();
    const a1 = observedDocument('a', 'a1');
    const a2 = observedDocument('a', 'a2');
    const service = qlbKeychainService('openai-codex', h.plan.slotId);
    try {
      // A hard kill after the Keychain write and before the SQLite commit: the
      // DB row still names a0, the Keychain holds a1, and no :prev records a0.
      h.keychain.setSync(service, QLB_KEYCHAIN_ACCOUNT, JSON.stringify(a1));
      writeFileSync(h.authPath, JSON.stringify(a2));
      assert.deepEqual(await h.run(), { outcome: 'refused', reason: 'slot-split' });
      assert.equal(h.store.getCodexSlot(h.plan.slotId)?.fingerprint, codexFingerprint(h.a0));
      assert.equal(h.keychain.getSync(service, QLB_KEYCHAIN_ACCOUNT), JSON.stringify(a1));
      assert.equal(codexFingerprint(JSON.parse(readFileSync(h.authPath, 'utf8')) as CodexAuthDocument), codexFingerprint(a2));
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a drift republish of another known slot restarts instead of settling on the replaced bytes', async () => {
    const h = observeHarness();
    const b0 = observedDocument('b', 'b0');
    const b1 = observedDocument('b', 'b1');
    try {
      importActiveCodexSlot(b0, { store: h.store, keychain: h.keychain, now: () => 2 });
      importActiveCodexSlot(b1, { store: h.store, keychain: h.keychain, now: () => 3 });
      h.store.setActiveLogin('openai-codex', h.plan.slotId, 'import');
      writeFileSync(h.authPath, JSON.stringify(b0));
      await assert.rejects(h.run(), CodexLiveChanged);
      assert.equal(codexFingerprint(JSON.parse(readFileSync(h.authPath, 'utf8')) as CodexAuthDocument), codexFingerprint(b1));
      const rerun = await h.run();
      assert.equal(rerun.outcome, 'settled');
      assert.equal(rerun.outcome === 'settled' && codexFingerprint(rerun.outgoing.document), codexFingerprint(b1));
      assert.equal(rerun.outcome === 'settled' && rerun.outgoing.inode, statSync(h.authPath).ino);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a repeated observe of the same unknown login with active_login NULL refuses unknown-live-identity and stashes once', async () => {
    const h = observeHarness();
    try {
      writeFileSync(h.authPath, JSON.stringify(observedDocument('unknown', 'unknown-0')));
      assert.deepEqual(await h.run(), { outcome: 'refused', reason: 'unknown-live-identity' });
      assert.equal(h.store.getCodexActiveLogin(), null);
      assert.deepEqual(await h.run(), { outcome: 'refused', reason: 'unknown-live-identity' });
      assert.equal(h.stashes(), 1);
      assert.equal(h.store.getCodexActiveLogin(), null);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('an unparseable live identity with active_login NULL refuses unknown-live-identity', async () => {
    const h = observeHarness();
    const anonymous = { ...h.a0, tokens: { ...h.a0.tokens, id_token: freshenJwt({}), account_id: '' } };
    try {
      h.store.setActiveLogin('openai-codex', null, 'adopt');
      writeFileSync(h.authPath, JSON.stringify(anonymous));
      assert.deepEqual(await h.run(), { outcome: 'refused', reason: 'unknown-live-identity' });
      assert.equal(h.stashes(), 1);
      assert.equal(h.store.getCodexActiveLogin(), null);
      assert.equal(h.store.getCodexSlot(h.plan.slotId)?.fingerprint, codexFingerprint(h.a0));
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a lock lost during the step-2 re-read aborts before the republish', async () => {
    const h = observeHarness();
    const a1 = observedDocument('a', 'a1');
    try {
      importActiveCodexSlot(a1, { store: h.store, keychain: h.keychain, now: () => 2 });
      let reads = 0;
      let lost = false;
      await assert.rejects(h.run({ readLive: async () => {
        reads += 1;
        // The lock is taken over while the stable re-read is waiting.
        if (reads === 2) lost = true;
        return readCodexAuthStableWithStat(h.authPath, { delayMs: 0 });
      } }, () => { if (lost) throw new Error('auth lock lost'); }), /auth lock lost/);
      assert.equal(reads, 2);
      assert.equal(codexFingerprint(JSON.parse(readFileSync(h.authPath, 'utf8')) as CodexAuthDocument), codexFingerprint(h.a0));
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a lost lock before the unknown-login stash writes no stash', async () => {
    const h = observeHarness();
    try {
      writeFileSync(h.authPath, JSON.stringify(observedDocument('unknown', 'unknown-0')));
      const active = h.store.getCodexActiveLogin();
      let assertions = 0;
      // The first assertion guards the observation row; the next is the stash's.
      await assert.rejects(h.run({}, () => {
        assertions += 1;
        if (assertions === 2) throw new Error('auth lock lost');
      }), /auth lock lost/);
      assert.equal(h.stashes(), 0);
      assert.equal(h.store.getCodexActiveLogin(), active);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('observeLiveCodex reports noop, republish-slot, adopt and drift as its action', async () => {
    const noop = observeHarness();
    const republish = observeHarness();
    const adopt = observeHarness();
    const drift = observeHarness();
    try {
      const nooped = await noop.run();
      assert.equal(nooped.outcome, 'settled');
      assert.equal(nooped.outcome === 'settled' && nooped.action, 'noop');

      const a1 = observedDocument('a', 'a1');
      importActiveCodexSlot(a1, { store: republish.store, keychain: republish.keychain, now: () => 2 });
      const republished = await republish.run({}, () => undefined, { onRepublish: 'settle' });
      assert.equal(republished.outcome, 'settled');
      assert.equal(republished.outcome === 'settled' && republished.action, 'republish-slot');

      const adopted = observedDocument('a', 'adopted');
      writeFileSync(adopt.authPath, JSON.stringify(adopted));
      const adoptedResult = await adopt.run();
      assert.equal(adoptedResult.outcome, 'settled');
      assert.equal(adoptedResult.outcome === 'settled' && adoptedResult.action, 'adopt');

      const b = observedDocument('b', 'b0');
      const bPlan = importActiveCodexSlot(b, { store: drift.store, keychain: drift.keychain, now: () => 2 });
      drift.store.setActiveLogin('openai-codex', drift.plan.slotId, 'import');
      writeFileSync(drift.authPath, JSON.stringify(b));
      const drifted = await drift.run();
      assert.equal(drifted.outcome, 'settled');
      assert.equal(drifted.outcome === 'settled' && drifted.action, 'drift');
      if (drifted.outcome !== 'settled' || drifted.action !== 'drift') assert.fail('expected drift');
      assert.equal(drifted.accountId, bPlan.slotId);
    } finally {
      for (const h of [noop, republish, adopt, drift]) {
        h.store.close();
        rmSync(h.root, { recursive: true, force: true });
      }
    }
  });

  it('observeLiveCodex records the observation with the caller\'s by (qlb-active) and defaults to qlb-switch', async () => {
    const active = observeHarness();
    const fallback = observeHarness();
    try {
      await active.run({}, () => undefined, { by: 'qlb-active' });
      await fallback.run();
      assert.equal((active.db.prepare('SELECT by FROM codex_live_observations ORDER BY id DESC LIMIT 1').get() as { by: string }).by, 'qlb-active');
      assert.equal((fallback.db.prepare('SELECT by FROM codex_live_observations ORDER BY id DESC LIMIT 1').get() as { by: string }).by, 'qlb-switch');
    } finally {
      for (const h of [active, fallback]) {
        h.store.close();
        rmSync(h.root, { recursive: true, force: true });
      }
    }
  });

  it('onRepublish=settle returns the republished slot document with the post-publish read instead of throwing', async () => {
    const h = observeHarness();
    const a1 = observedDocument('a', 'a1');
    try {
      importActiveCodexSlot(a1, { store: h.store, keychain: h.keychain, now: () => 2 });
      const result = await h.run({}, () => undefined, { onRepublish: 'settle' });
      assert.equal(result.outcome, 'settled');
      assert.equal(result.outcome === 'settled' && result.action, 'republish-slot');
      if (result.outcome !== 'settled' || result.action !== 'republish-slot') assert.fail('expected republish');
      assert.equal(codexFingerprint(result.outgoing.document), codexFingerprint(a1));
      assert.equal(result.postPublish.status, 'ok');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('onRepublish=settle uses the published file-byte hash when its post-publish read is not ok', async () => {
    const h = observeHarness();
    const a1 = observedDocument('a', 'a1');
    try {
      importActiveCodexSlot(a1, { store: h.store, keychain: h.keychain, now: () => 2 });
      let reads = 0;
      const result = await h.run({ readLive: async () => {
        reads += 1;
        if (reads === 3) return { status: 'unstable' };
        return readCodexAuthStableWithStat(h.authPath, { delayMs: 0 });
      } }, () => undefined, { onRepublish: 'settle' });
      assert.equal(result.outcome, 'settled');
      assert.equal(result.outcome === 'settled' && result.action, 'republish-slot');
      if (result.outcome !== 'settled' || result.action !== 'republish-slot') assert.fail('expected republish');
      const published = await readCodexAuthStableWithStat(h.authPath, { delayMs: 0 });
      assert.equal(published.status, 'ok');
      if (published.status !== 'ok') assert.fail('expected stable published file');
      assert.equal(result.postPublish.status, 'unstable');
      assert.equal(result.outgoing.sha256, published.sha256);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('onRepublish=settle returns a drifted republish with its post-publish read instead of throwing', async () => {
    const h = observeHarness();
    const b0 = observedDocument('b', 'b0');
    const b1 = observedDocument('b', 'b1');
    try {
      const b = importActiveCodexSlot(b0, { store: h.store, keychain: h.keychain, now: () => 2 });
      importActiveCodexSlot(b1, { store: h.store, keychain: h.keychain, now: () => 3 });
      h.store.setActiveLogin('openai-codex', h.plan.slotId, 'import');
      writeFileSync(h.authPath, JSON.stringify(b0));
      const result = await h.run({}, () => undefined, { onRepublish: 'settle' });
      assert.equal(result.outcome, 'settled');
      assert.equal(result.outcome === 'settled' && result.action, 'drift');
      if (result.outcome !== 'settled' || result.action !== 'drift') assert.fail('expected drift');
      assert.equal(result.disposition, 'republish-slot');
      assert.equal(result.accountId, b.slotId);
      assert.equal(codexFingerprint(result.outgoing.document), codexFingerprint(b1));
      assert.equal(result.postPublish?.status, 'ok');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('onRepublish defaults to throw: a republish and a drifted republish still throw CodexLiveChanged', async () => {
    const republish = observeHarness();
    const drift = observeHarness();
    try {
      importActiveCodexSlot(observedDocument('a', 'a1'), { store: republish.store, keychain: republish.keychain, now: () => 2 });
      await assert.rejects(republish.run(), CodexLiveChanged);

      const b0 = observedDocument('b', 'b0');
      importActiveCodexSlot(b0, { store: drift.store, keychain: drift.keychain, now: () => 2 });
      importActiveCodexSlot(observedDocument('b', 'b1'), { store: drift.store, keychain: drift.keychain, now: () => 3 });
      drift.store.setActiveLogin('openai-codex', drift.plan.slotId, 'import');
      writeFileSync(drift.authPath, JSON.stringify(b0));
      await assert.rejects(drift.run(), CodexLiveChanged);
    } finally {
      for (const h of [republish, drift]) {
        h.store.close();
        rmSync(h.root, { recursive: true, force: true });
      }
    }
  });

  it('settled outgoing and postPublish documents never reach a thrown error\'s message or a log line', async () => {
    const republish = observeHarness();
    const drift = observeHarness();
    const failing = observeHarness();
    const output = { log: [] as string[], error: [] as string[], stdout: [] as string[], stderr: [] as string[] };
    const originalLog = console.log;
    const originalError = console.error;
    const originalStdoutWrite = process.stdout.write;
    const originalStderrWrite = process.stderr.write;
    const a1 = observedDocument('a', 'leak-marker-republished-refresh-a1');
    const b0 = observedDocument('b', 'leak-marker-outgoing-refresh-b0');
    const b1 = observedDocument('b', 'leak-marker-drifted-refresh-b1');
    const failedPublish = observedDocument('a', 'leak-marker-failed-publish-refresh');
    try {
      console.log = (...values: unknown[]) => { output.log.push(values.map(String).join(' ')); };
      console.error = (...values: unknown[]) => { output.error.push(values.map(String).join(' ')); };
      process.stdout.write = ((chunk: string | Uint8Array) => { output.stdout.push(String(chunk)); return true; }) as typeof process.stdout.write;
      process.stderr.write = ((chunk: string | Uint8Array) => { output.stderr.push(String(chunk)); return true; }) as typeof process.stderr.write;

      importActiveCodexSlot(a1, { store: republish.store, keychain: republish.keychain, now: () => 2 });
      const republished = await republish.run({}, () => undefined, { onRepublish: 'settle' });
      assert.equal(republished.outcome, 'settled');
      assert.equal(republished.outcome === 'settled' && republished.action, 'republish-slot');
      assert.equal(republished.outcome === 'settled' && republished.action === 'republish-slot' && republished.postPublish.status, 'ok');

      const b = importActiveCodexSlot(b0, { store: drift.store, keychain: drift.keychain, now: () => 2 });
      importActiveCodexSlot(b1, { store: drift.store, keychain: drift.keychain, now: () => 3 });
      drift.store.setActiveLogin('openai-codex', drift.plan.slotId, 'import');
      writeFileSync(drift.authPath, JSON.stringify(b0));
      const drifted = await drift.run({}, () => undefined, { onRepublish: 'settle' });
      assert.equal(drifted.outcome, 'settled');
      assert.equal(drifted.outcome === 'settled' && drifted.action, 'drift');
      assert.equal(drifted.outcome === 'settled' && drifted.action === 'drift' && drifted.accountId, b.slotId);
      assert.equal(drifted.outcome === 'settled' && drifted.action === 'drift' && drifted.postPublish?.status, 'ok');

      importActiveCodexSlot(failedPublish, { store: failing.store, keychain: failing.keychain, now: () => 2 });
      let reads = 0;
      let thrown: Error | undefined;
      try {
        await failing.run({ readLive: async () => {
          reads += 1;
          if (reads === 3) throw new Error('fixture post-publish read failure');
          return readCodexAuthStableWithStat(failing.authPath, { delayMs: 0 });
        } }, () => undefined, { onRepublish: 'settle' });
      } catch (error) {
        thrown = error as Error;
      }
      assert.equal(reads, 3);
      assert.ok(thrown instanceof Error);
      assert.equal(thrown?.message, 'fixture post-publish read failure');

      const rawTokens = [a1, b1, failedPublish].flatMap((document) => [
        document.tokens.access_token, document.tokens.refresh_token, document.tokens.id_token,
      ]);
      for (const token of rawTokens) {
        assert.equal(thrown?.message.includes(token), false);
        for (const lines of Object.values(output)) {
          for (const line of lines) assert.equal(line.includes(token), false);
        }
      }
    } finally {
      console.log = originalLog;
      console.error = originalError;
      process.stdout.write = originalStdoutWrite;
      process.stderr.write = originalStderrWrite;
      for (const h of [republish, drift, failing]) {
        h.store.close();
        rmSync(h.root, { recursive: true, force: true });
      }
    }
  });

  it('keeps switch and auth locks held through the observe callback', async () => {
    const h = observeHarness();
    try {
      const result = await withCodexSwitchLocks({ dbPath: h.store.dbPath, authLockOptions: { home: h.root } }, (assertHeld) => h.run({}, assertHeld));
      assert.equal(result.outcome, 'settled');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });
});

function journalHarness() {
  const root = mkdtempSync(join(tmpdir(), 'qlb-codex-journal-'));
  const journalDir = join(root, 'qlb', '.qlb', 'journal');
  const options = {
    journalDir, now: () => 1_700_000_000_000,
    liveness: async () => 'dead' as const,
    ownerLockTimeoutMs: 20, ownerLockRetryMinMs: 1, ownerLockRetryJitterMs: 0,
  };
  return { root, journalDir, options };
}

describe('Codex recovery fence state — C6-12', () => {
  it('a journal and a config fence together fence the union and report the journal\'s reason', () => {
    const h = fixture();
    const journalDir = join(h.root, 'journal');
    try {
      writeCodexSwitchJournal(journalFixture(h.root, {
        unresolved: { reason: 'slot-split', involvedAccounts: ['from:account', 'journal-third:account'], since: 1 },
      }), { journalDir });
      h.store.setConfig('codex.recoveryFence', JSON.stringify({
        v: 1, switchId: 1, attempt: 'fence-attempt', from: 'fence-from:account', to: 'fence-to:account',
        publishedAt: 1, reason: 'target-ancestor', involvedAccounts: ['fence-third:account'], since: 1,
      }));
      const state = codexRecoveryFenceState(journalDir, h.store);
      assert.equal(state.state, 'fenced');
      if (state.state !== 'fenced') return;
      assert.equal(state.reason, 'slot-split');
      assert.equal(state.message, "Codex switch recovery needs you (slot-split): QLB's Keychain copy of a Codex slot in this switch disagrees with QLB's record. Run qlb codex repair --check to see which slot and what to do, then run qlb codex latch clear to re-check the recovery.");
      assert.deepEqual((state.accounts === '*' ? [] : [...state.accounts]).sort(), [
        'fence-from:account', 'fence-third:account', 'fence-to:account', 'from:account', 'journal-third:account', 'to:account',
      ]);
    } finally {
      h.store.close();
      rmSync(h.root, { recursive: true, force: true });
    }
  });
});

describe('Codex recovery fence state — C6-12 review r1', () => {
  it('a present recovery-fence row with a NULL value fences every account as malformed', () => {
    const h = fixture();
    try {
      h.db.prepare("INSERT INTO config (key, value) VALUES ('codex.recoveryFence', NULL)").run();
      const state = codexRecoveryFenceState(join(h.root, 'no-journal'), h.store);
      assert.equal(state.state, 'fenced');
      if (state.state !== 'fenced') return;
      assert.equal(state.accounts, '*');
      assert.equal(state.reason, 'switch-recovery-malformed');
    } finally {
      h.store.close();
      rmSync(h.root, { recursive: true, force: true });
    }
  });

  it('an in-flight journal is refused switch-in-flight without the unresolved-fence login instruction', () => {
    const h = fixture();
    const journalDir = join(h.root, 'journal');
    try {
      writeCodexSwitchJournal(journalFixture(h.root), { journalDir });
      const state = codexRecoveryFenceState(journalDir, h.store);
      assert.equal(state.state, 'fenced');
      if (state.state !== 'fenced') return;
      assert.equal(state.reason, 'switch-in-flight');
      assert.doesNotMatch(state.message, /codex login|import-active/);
      assert.deepEqual((state.accounts === '*' ? [] : [...state.accounts]).sort(), ['from:account', 'to:account']);
    } finally {
      h.store.close();
      rmSync(h.root, { recursive: true, force: true });
    }
  });
});

describe('Codex target freshen — C6-12b', () => {
  it('a target with more than ten minutes left is not freshened (0 transport calls)', async () => {
    const h = freshenHarness(10 * 60_000 + 1_000);
    try {
      assert.deepEqual(await h.run(), { kind: 'go' });
      assert.equal(h.posts(), 0);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a target whose recorded metadata disagrees with its slot is refused slot-split with no POST (C6-12b r1)', async () => {
    const h = freshenHarness(9 * 60_000);
    try {
      h.db.prepare("UPDATE codex_slots SET fingerprint = 'some-other-lineage' WHERE account_id = ?").run(h.target);
      assert.deepEqual(await h.run(), { kind: 'refused', reason: 'target-freshen-slot-split' });
      assert.equal(h.posts(), 0);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a slot whose document is another account is refused slot-malformed without a POST (C6-12b r1)', async () => {
    const h = freshenHarness(9 * 60_000);
    try {
      const other = freshenDocument(h.now + 9 * 60_000);
      other.tokens = { ...other.tokens!, id_token: freshenJwt({ 'https://api.openai.com/auth': { chatgpt_user_id: 'someone-else', chatgpt_account_id: 'account' } }) };
      assert.deepEqual(await h.run({ slots: { ...h.slots, readSlot: () => ({ document: other, fingerprint: codexFingerprint(other) }) } }), { kind: 'refused', reason: 'target-freshen-slot-malformed' });
      assert.equal(h.posts(), 0);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  for (const [label, error, reason] of [
    ['a malformed stored document', new Error('stored Codex document is malformed'), 'target-freshen-slot-malformed'],
    ['a transient Keychain error', new Error('keychain get failed: transient'), 'target-freshen-transient'],
    ['a missing item', new Error('keychain get failed for service=qlb:openai-codex:account: item not found'), 'target-freshen-slot-removed'],
    ['macOS status 44', Object.assign(new Error('keychain get failed: The specified item could not be found in the keychain.'), { status: 44 }), 'target-freshen-slot-removed'],
  ] as const) {
    it(`a target slot read that fails with ${label} is refused ${reason} without a POST`, async () => {
      const h = freshenHarness(9 * 60_000);
      try {
        const readSlot = () => { throw error; };
        assert.deepEqual(await h.run({ slots: { ...h.slots, readSlot } }), { kind: 'refused', reason });
        assert.equal(h.posts(), 0);
      } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
    });
  }

  it('a target another process refreshed while this freshen waited for the locks is not refreshed again (C6-12b r2)', async () => {
    const h = freshenHarness(9 * 60_000);
    try {
      const stale = h.current();
      const refreshed = freshenDocument(h.now + 20 * 60_000, 'freshen-refresh-other');
      let reads = 0;
      const readSlot = () => {
        reads += 1;
        const document = reads === 1 ? stale : refreshed;
        return { document, fingerprint: codexFingerprint(document) };
      };
      assert.deepEqual(await h.run({ slots: { ...h.slots, readSlot } }), { kind: 'go' });
      assert.equal(h.posts(), 0);
      assert.equal(h.writes(), 0);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a target within ten minutes and no holder is refreshed once under consume then switch lock', async () => {
    const h = freshenHarness(9 * 60_000);
    try {
      const paths = codexLockPaths(h.store.dbPath, h.target);
      h.onTransport(() => {
        assert.equal(existsSync(paths.consume), true);
        assert.equal(existsSync(paths.switch), true);
      });
      assert.deepEqual(await h.run(), { kind: 'go' });
      assert.equal(h.posts(), 1);
      assert.equal(existsSync(paths.consume), false);
      assert.equal(existsSync(paths.switch), false);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a held target with more than five minutes left skips the freshen', async () => {
    const h = freshenHarness(6 * 60_000);
    try {
      const holder = recordFreshenHolder(h);
      assert.deepEqual(await h.run({ list: async () => [holder] }), { kind: 'go' });
      assert.equal(h.posts(), 0);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a held target with five minutes or less is refused target-held-by-session naming the pids', async () => {
    const h = freshenHarness(5 * 60_000);
    try {
      const holder = recordFreshenHolder(h, 743);
      assert.deepEqual(await h.run({ list: async () => [holder] }), {
        kind: 'refused', reason: 'target-held-by-session', pids: [743],
      });
      assert.equal(h.posts(), 0);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a target that became active while waiting returns go without a POST', async () => {
    const h = freshenHarness(9 * 60_000);
    try {
      assert.deepEqual(await h.run({ list: async () => {
        h.store.setActiveLogin('openai-codex', h.target, 'import');
        return [];
      } }), { kind: 'go' });
      assert.equal(h.posts(), 0);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it(`a journal written (C6-10 writer) after this switch's recovery and before its freshen lock makes the freshen send zero POSTs and write nothing`, async () => {
    const h = freshenHarness(9 * 60_000);
    try {
      assert.deepEqual(await h.run({ list: async () => {
        writeCodexSwitchJournal(journalFixture(h.root, {
          from: 'from:account', to: h.target,
          target: { identity: { chatgpt_user_id: 'target', account_id: 'account' }, fingerprint: 'fp-target' },
        }), { journalDir: h.journalDir });
        return [];
      } }), { kind: 'refused', reason: 'switch-in-flight' });
      assert.equal(h.posts(), 0);
      assert.equal(h.writes(), 0);
      assert.deepEqual(switchRows(h.db), []);
    } finally { executingCodexAttempts.clear(); h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a fence naming the target as a third account refuses the freshen', async () => {
    const h = freshenHarness(9 * 60_000);
    try {
      h.store.setConfig('codex.recoveryFence', JSON.stringify({
        v: 1, switchId: 1, attempt: 'fence-attempt', from: 'from:account', to: 'to:account',
        publishedAt: h.now, reason: 'slot-split', involvedAccounts: [h.target], since: h.now,
      }));
      assert.deepEqual(await h.run(), { kind: 'refused', reason: 'slot-split' });
      assert.equal(h.posts(), 0);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a crash after the freshen leaves B fresh and the rerun sends no second POST', async () => {
    const h = freshenHarness(9 * 60_000);
    try {
      assert.deepEqual(await h.run(), { kind: 'go' });
      assert.ok((accessExpiry(h.current()) ?? 0) > h.now + 10 * 60_000);
      assert.deepEqual(await h.run(), { kind: 'go' });
      assert.equal(h.posts(), 1);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });
});

describe('Codex target freshen admission — CX19', () => {
  const at = 1_700_000_000_000;
  const nearExpiryTarget = (h: ReturnType<typeof switchHarness>) => {
    const soon = { ...h.b, tokens: { ...h.b.tokens, access_token: freshenJwt({ exp: Math.floor((at + 6 * 60_000) / 1_000) }) } };
    h.keychain.setSync(qlbKeychainService('openai-codex', 'b:account'), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(soon));
    h.db.prepare('UPDATE codex_slots SET fingerprint = ? WHERE account_id = ?').run(codexFingerprint(soon), 'b:account');
    let posts = 0;
    const transport = async () => {
      posts += 1;
      return { status: 200, body: JSON.stringify({ refresh_token: `cx19-post-${posts}`, access_token: freshenJwt({ exp: Math.floor((at + 60 * 60_000) / 1_000) }) }) };
    };
    const slots = { ...h.slots, writeSlot: (id: string, document: CodexAuthDocument) => {
      h.keychain.setSync(qlbKeychainService('openai-codex', id), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(document));
    } } as never;
    return { deps: { transport, slots }, posts: () => posts };
  };
  const closeStage2 = (h: ReturnType<typeof switchHarness>, now: number) => {
    h.store.appendCodexStageEvent({ kind: 'stage-close', now, lifecycleId: null, buildStamp: null, flagEnabled: true, stage: 2, detail: { frozenStatus: 'not-yet' } });
  };
  const liveAccount = (h: ReturnType<typeof switchHarness>) => codexIdentity(JSON.parse(readFileSync(h.authPath, 'utf8')) as CodexAuthDocument);
  const autoSwitchClosedBeforeFreshen = async (h: ReturnType<typeof switchHarness>) => {
    openStage2(h.store);
    h.store.setConfig('codex.l13VerifiedAt', String(at - 2_000));
    const target = nearExpiryTarget(h);
    const result = await h.runWith({ ...target.deps, hooks: { beforeFreshenLock: () => closeStage2(h, at + 1) } },
      { target: 'b:account', trigger: 'auto' });
    return { result, posts: target.posts() };
  };

  it('a Stage 2 close between the pre-freshen check and the freshen lock sends no target POST', async () => {
    const h = switchHarness();
    try {
      const { result, posts } = await autoSwitchClosedBeforeFreshen(h);
      assert.equal(result.outcome, 'refused', JSON.stringify(result));
      assert.equal(result.reason, 'codex-auto-outside-stage-2');
      assert.equal(posts, 0);
      assert.equal(liveAccount(h), 'a:account');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a freshen stage refusal writes no switch_log row', async () => {
    const h = switchHarness();
    try {
      const { result } = await autoSwitchClosedBeforeFreshen(h);
      assert.equal(result.reason, 'codex-auto-outside-stage-2');
      assert.deepEqual(switchRows(h.db), []);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a manual switch\'s freshen ignores stage state', async () => {
    const h = switchHarness();
    try {
      openStage2(h.store);
      closeStage2(h, at - 500);
      const target = nearExpiryTarget(h);
      const result = await h.runWith(target.deps);
      assert.equal(result.outcome, 'ok', JSON.stringify(result));
      assert.equal(target.posts(), 1);
      assert.equal(liveAccount(h), 'b:account');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });
});

describe('Codex switch journal v2', () => {
  it('journal v2 round-trips at mode 0600 and contains no token value', () => {
    const h = journalHarness();
    try {
      let fsynced = '';
      writeCodexSwitchJournal(journalFixture(h.root), { ...h.options, fsyncDirectory: (path) => { fsynced = path; } });
      const path = codexSwitchJournalPath(h.options);
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.equal(fsynced, h.journalDir);
      assert.deepEqual(readCodexSwitchJournal(h.options), { state: 'ok', journal: journalFixture(h.root) });
      assert.doesNotMatch(readFileSync(path, 'utf8'), /fixture-token-value/);
    } finally { executingCodexAttempts.clear(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('the journal writer persists only allowlisted fields, so extra caller properties never reach disk', () => {
    const h = journalHarness();
    try {
      const fixture = journalFixture(h.root);
      const leaky = { ...fixture, extraSecret: 'fixture-token-value',
        openSessions: [{ ...fixture.openSessions[0], access_token: 'fixture-token-value' } as CodexSwitchJournal['openSessions'][number]] } as CodexSwitchJournal;
      writeCodexSwitchJournal(leaky, h.options);
      assert.doesNotMatch(readFileSync(codexSwitchJournalPath(h.options), 'utf8'), /fixture-token-value/);
      assert.deepEqual(readCodexSwitchJournal(h.options), { state: 'ok', journal: fixture });
    } finally { executingCodexAttempts.clear(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a recovery mark does not re-register a finished attempt, so the same process can still resume it', async () => {
    const h = journalHarness();
    try {
      writeCodexSwitchJournal(journalFixture(h.root, { owner: { pid: process.pid, lstart: 'fixture', state: 'active' } }), h.options);
      finishCodexSwitchAttempt('attempt-1');
      const probe = await probeCodexSwitchJournal({ ...h.options, liveness: async () => 'alive' },
        ({ held }) => markCodexSwitchJournalUnresolved(held, 'attempt-1', 'slot-split', ['from:account'], h.options));
      assert.equal(probe.state === 'orphaned' ? probe.result : undefined, true);
      assert.equal(executingCodexAttempts.has('attempt-1'), false);
      assert.equal((await probeCodexSwitchJournal({ ...h.options, liveness: async () => 'alive' })).state, 'orphaned');
    } finally { executingCodexAttempts.clear(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('an orphaned journal is handed over with the owner lock held, and release works under that lock', async () => {
    const h = journalHarness();
    try {
      writeCodexSwitchJournal(journalFixture(h.root), h.options);
      const probe = await probeCodexSwitchJournal(h.options, ({ held }) => releaseCodexSwitchJournalHeld(held, 'attempt-1', h.options));
      assert.equal(probe.state === 'orphaned' ? probe.result : undefined, true);
      const read = readCodexSwitchJournal(h.options);
      assert.equal(read.state === 'ok' ? read.journal.owner.state : undefined, 'released');
    } finally { executingCodexAttempts.clear(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a live successor that replaced the journal while the probe waited for the owner lock is in progress, not orphaned', async () => {
    const h = journalHarness();
    try {
      writeCodexSwitchJournal(journalFixture(h.root), h.options);
      const options = { ...h.options, ownerLockTimeoutMs: 5_000, liveness: async (owner: { pid: number }) => owner.pid === 4242 ? 'alive' as const : 'dead' as const };
      let probe: ReturnType<typeof probeCodexSwitchJournal> | undefined;
      await withCodexSwitchJournalOwner(options, async () => {
        probe = probeCodexSwitchJournal(options, () => assert.fail('a live successor must not be handed over'));
        await new Promise((resolve) => setTimeout(resolve, 50));
        writeCodexSwitchJournal(journalFixture(h.root, { attemptId: 'attempt-2', owner: { pid: 4242, lstart: 'successor', state: 'active' } }), options);
      });
      const result = await probe!;
      assert.equal(result.state, 'in-progress');
      assert.equal(result.state === 'in-progress' ? result.journal.attemptId : undefined, 'attempt-2');
    } finally { executingCodexAttempts.clear(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a lock timeout thrown inside onOrphaned propagates instead of reading as owner-lock-not-yet-stale', async () => {
    const h = journalHarness();
    try {
      writeCodexSwitchJournal(journalFixture(h.root), h.options);
      await assert.rejects(probeCodexSwitchJournal(h.options, () => { throw new ClaudeCodeLockTimeout('other.lock'); }),
        (error: unknown) => error instanceof ClaudeCodeLockTimeout);
    } finally { executingCodexAttempts.clear(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a live successor holding the owner lock past the probe timeout is in progress', async () => {
    const h = journalHarness();
    try {
      writeCodexSwitchJournal(journalFixture(h.root), h.options);
      const options = { ...h.options, ownerLockTimeoutMs: 5_000, liveness: async (owner: { pid: number }) => owner.pid === 4242 ? 'alive' as const : 'dead' as const };
      const result = await withCodexSwitchJournalOwner(options, async () => {
        // The probe's first read sees the dead owner; the successor then writes and keeps the lock.
        const probe = probeCodexSwitchJournal({ ...options, ownerLockTimeoutMs: 20 });
        writeCodexSwitchJournal(journalFixture(h.root, { attemptId: 'attempt-2', owner: { pid: 4242, lstart: 'successor', state: 'active' } }), options);
        return probe;
      });
      assert.equal(result.state, 'in-progress');
      assert.equal(result.state === 'in-progress' ? result.journal.attemptId : undefined, 'attempt-2');
    } finally { executingCodexAttempts.clear(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('an owner lease lost during a journal operation is reported as a failure, not success', async () => {
    const h = journalHarness();
    try {
      writeCodexSwitchJournal(journalFixture(h.root), h.options);
      const lock = codexSwitchJournalOwnerLockPath(h.options);
      await assert.rejects(withCodexSwitchJournalOwner(h.options, () => {
        rmSync(lock, { recursive: true, force: true });
        mkdirSync(lock);
        return true;
      }));
      assert.ok(statSync(lock).isDirectory(), "the successor's lock is left in place");
    } finally { executingCodexAttempts.clear(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a truncated or v1 journal reads as malformed', () => {
    const h = journalHarness();
    try {
      mkdirSync(h.journalDir, { recursive: true });
      writeFileSync(codexSwitchJournalPath(h.options), '{"v":2');
      assert.deepEqual(readCodexSwitchJournal(h.options), { state: 'malformed' });
      writeFileSync(codexSwitchJournalPath(h.options), JSON.stringify({ ...journalFixture(h.root), v: 1 }));
      assert.deepEqual(readCodexSwitchJournal(h.options), { state: 'malformed' });
    } finally { rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a journal whose owner pid is alive with the same lstart and state active is in progress even after its lock went stale', async () => {
    const h = journalHarness();
    try {
      writeCodexSwitchJournal(journalFixture(h.root), h.options);
      mkdirSync(codexSwitchJournalOwnerLockPath(h.options), { recursive: true });
      utimesSync(codexSwitchJournalOwnerLockPath(h.options), new Date(Date.now() - 600_000), new Date(Date.now() - 600_000));
      const result = await probeCodexSwitchJournal({ ...h.options, liveness: async () => 'alive' });
      assert.equal(result.state, 'in-progress');
    } finally { executingCodexAttempts.clear(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a released journal owned by a live process is resumable', async () => {
    const h = journalHarness();
    try {
      writeCodexSwitchJournal(journalFixture(h.root, { owner: { pid: 4101, lstart: 'Wed Oct 28 10:00:00 2026', state: 'released' } }), h.options);
      assert.equal((await probeCodexSwitchJournal({ ...h.options, liveness: async () => 'alive' })).state, 'orphaned');
      assert.equal(await releaseCodexSwitchJournal('attempt-1', h.options), true);
    } finally { executingCodexAttempts.clear(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a journal owned by this process whose attempt is no longer executing is resumable without a restart', async () => {
    const h = journalHarness();
    try {
      writeCodexSwitchJournal(journalFixture(h.root, { owner: { pid: process.pid, lstart: 'fixture', state: 'active' } }), h.options);
      finishCodexSwitchAttempt('attempt-1');
      assert.equal((await probeCodexSwitchJournal({ ...h.options, liveness: async () => 'alive' })).state, 'orphaned');
    } finally { executingCodexAttempts.clear(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it(`a dead owner's fresh lock refuses with the retry time and the next attempt after five minutes recovers`, async () => {
    const h = journalHarness();
    try {
      writeCodexSwitchJournal(journalFixture(h.root), h.options);
      mkdirSync(codexSwitchJournalOwnerLockPath(h.options), { recursive: true });
      const fresh = await probeCodexSwitchJournal(h.options);
      assert.equal(fresh.state, 'owner-lock-not-yet-stale');
      if (fresh.state === 'owner-lock-not-yet-stale') assert.ok(fresh.retryAt > Date.now());
      utimesSync(codexSwitchJournalOwnerLockPath(h.options), new Date(Date.now() - 301_000), new Date(Date.now() - 301_000));
      // The fresh assertion above deliberately has a short refusal budget. A
      // stale takeover needs time for its async mkdir → stat → sidecar protocol,
      // which CPU contention can delay beyond that budget before it inspects mtime.
      assert.equal((await probeCodexSwitchJournal({ ...h.options, ownerLockTimeoutMs: 30_000 })).state, 'orphaned');
    } finally { executingCodexAttempts.clear(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it(`a dead owner's stale lock is reclaimed and reads orphaned`, async () => {
    const h = journalHarness();
    try {
      writeCodexSwitchJournal(journalFixture(h.root), h.options);
      mkdirSync(codexSwitchJournalOwnerLockPath(h.options), { recursive: true });
      utimesSync(codexSwitchJournalOwnerLockPath(h.options), new Date(Date.now() - 301_000), new Date(Date.now() - 301_000));
      // This is a takeover deadline, not the fresh-lock refusal budget used by
      // journalHarness: it must cover the async stale-lock inspection under load.
      assert.equal((await probeCodexSwitchJournal({ ...h.options, ownerLockTimeoutMs: 30_000 })).state, 'orphaned');
    } finally { executingCodexAttempts.clear(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('an unresolved mark unions involved accounts and never shrinks them', async () => {
    const h = journalHarness();
    try {
      writeCodexSwitchJournal(journalFixture(h.root), h.options);
      await withCodexSwitchJournalOwner(h.options, (held) => {
        assert.equal(markCodexSwitchJournalUnresolved(held, 'attempt-1', 'slot-split', ['from:account', 'third:account'], h.options), true);
        assert.equal(markCodexSwitchJournalUnresolved(held, 'attempt-1', 'target-ancestor', ['to:account'], h.options), true);
      });
      const read = readCodexSwitchJournal(h.options);
      assert.deepEqual(read.state === 'ok' ? read.journal.unresolved?.involvedAccounts : undefined, ['from:account', 'third:account', 'to:account']);
    } finally { executingCodexAttempts.clear(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a journal write fails when its directory cannot be synced, but a committed delete does not (SAN-260)', async (t) => {
    const h = journalHarness();
    try {
      writeCodexSwitchJournal(journalFixture(h.root), h.options);
      failFsync(t, 'directory', 'EINVAL');
      await withCodexSwitchJournalOwner(h.options, (held) => {
        assert.equal(deleteCodexSwitchJournalIf(h.journalDir, 'attempt-1', held, h.options), true);
      });
      assert.equal(readCodexSwitchJournal(h.options).state, 'absent');
      assert.throws(() => writeCodexSwitchJournal(journalFixture(h.root, { attemptId: 'attempt-2' }), h.options), { code: 'EINVAL' });
    } finally { executingCodexAttempts.clear(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a journal write fails when its content cannot be synced', (t) => {
    const h = journalHarness();
    try {
      failFsync(t, 'file', 'EINVAL');
      assert.throws(() => writeCodexSwitchJournal(journalFixture(h.root), h.options), { code: 'EINVAL' });
    } finally { rmSync(h.root, { recursive: true, force: true }); }
  });

  it('the first journal write syncs the directory that holds the new journal directory, retries included', () => {
    const h = journalHarness();
    try {
      const synced: string[] = [];
      let failParent = true;
      const options = {
        ...h.options,
        fsyncDirectory: (dir: string) => {
          synced.push(dir);
          if (failParent && dir === dirname(h.journalDir)) throw new Error('fixture parent directory sync failure');
        },
      };
      assert.throws(() => writeCodexSwitchJournal(journalFixture(h.root), options), /fixture parent directory sync failure/);
      failParent = false;
      synced.length = 0;
      writeCodexSwitchJournal(journalFixture(h.root), options);
      assert.ok(synced.includes(dirname(h.journalDir)), `the retry syncs the journal directory's parent (synced: ${synced.join(', ')})`);
      assert.ok(synced.includes(h.journalDir), `the retry syncs the journal directory (synced: ${synced.join(', ')})`);
    } finally { rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a first journal write under the owner lock syncs the parent of every directory it creates', async () => {
    const h = journalHarness();
    try {
      const synced: string[] = [];
      const options = { ...h.options, fsyncDirectory: (dir: string) => { synced.push(dir); } };
      await withCodexSwitchJournalOwner(options, () => { writeCodexSwitchJournal(journalFixture(h.root), options); });
      for (const dir of [dirname(h.journalDir), dirname(dirname(h.journalDir)), h.root]) {
        assert.ok(synced.includes(dir), `${dir} is synced (synced: ${synced.join(', ')})`);
      }
    } finally { executingCodexAttempts.clear(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a conditional delete or mark with another attempt id leaves the file', async () => {
    const h = journalHarness();
    try {
      writeCodexSwitchJournal(journalFixture(h.root), h.options);
      await withCodexSwitchJournalOwner(h.options, (held) => {
        assert.equal(markCodexSwitchJournalUnresolved(held, 'another-attempt', 'slot-split', ['third:account'], h.options), false);
        assert.equal(deleteCodexSwitchJournalIf(h.journalDir, 'another-attempt', held, h.options), false);
      });
      assert.equal(readCodexSwitchJournal(h.options).state, 'ok');
    } finally { executingCodexAttempts.clear(); rmSync(h.root, { recursive: true, force: true }); }
  });
});

describe('switchCodex landed and not-landed — C6-18', () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const journalState = (root: string) => readCodexSwitchJournal({ journalDir: join(root, 'journal') });
  const ownerState = (root: string) => { const read = journalState(root); return read.state === 'ok' ? read.journal.owner.state : read.state; };
  const liveIdentity = (path: string) => codexIdentity(JSON.parse(readFileSync(path, 'utf8')) as CodexAuthDocument);
  /**
   * Pauses the switch's first `list()`: with B fresh, the freshen lists nothing, so this is step 1 under switch → auth,
   * before any phase-L write. Records which locks were held at the pause.
   */
  const pauseUnderLocks = (root: string, dbPath: string) => {
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    const state = { paused: false, locksHeld: false, release: () => release() };
    const list = async (): Promise<CodexProcess[]> => {
      if (!state.paused) {
        state.paused = true;
        state.locksHeld = existsSync(codexLockPaths(dbPath, '').switch) && existsSync(codexAuthLockDir({ home: root }));
        await gate;
      }
      return [];
    };
    const untilPaused = async () => {
      const deadline = Date.now() + 5_000;
      while (!state.paused) {
        assert.ok(Date.now() < deadline, 'the switch reached step 1');
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    return { state, list, untilPaused };
  };

  it('stable live A publishes B, verifies it and commits ok with published_at = journaled time < committed_at', async () => {
    const h = switchHarness();
    try {
      let journaledAt: number | undefined;
      const result = await h.runWith({ hooks: { afterRename: () => {
        const read = journalState(h.root); if (read.state === 'ok') journaledAt = read.journal.publishedAt;
      } } });
      assert.equal(result.outcome, 'ok');
      const row = h.db.prepare(`SELECT outcome, published_at, committed_at FROM switch_log WHERE provider = 'openai-codex' ORDER BY id DESC`).get() as { outcome: string; published_at: number; committed_at: number };
      assert.equal(row.outcome, 'ok');
      assert.equal(typeof journaledAt, 'number');
      assert.equal(row.published_at, journaledAt);
      assert.ok(row.published_at < row.committed_at);
      assert.equal(liveIdentity(h.authPath), 'b:account');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('returns the recorded journal source', async () => {
    const h = switchHarness();
    try {
      const result = await h.run();
      assert.equal(result.from, 'a:account');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('CodexSwitchResult.from is enumerable', async () => {
    const h = switchHarness();
    try {
      const result = await h.run();
      assert.equal({ ...result }.from, 'a:account');
      assert.equal(JSON.parse(JSON.stringify(result)).from, 'a:account');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a preflight refusal reports the source re-read after the preflight', async () => {
    const h = switchHarness();
    try {
      const result = await h.runWith({ readLive: async () => {
        h.store.setActiveLogin('openai-codex', 'c:account', 'import', 1_700_000_000_000);
        return { status: 'missing' };
      } });
      assert.equal(result.reason, 'codex-logged-out');
      assert.equal(result.from, 'c:account');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a precondition refusal reports the source its refusal row records', async () => {
    const h = switchHarness();
    try {
      const result = await h.runWith({
        readLive: async () => {
          h.store.setActiveLogin('openai-codex', 'c:account', 'import', 1_700_000_000_000);
          return readCodexAuthStableWithStat(h.authPath, { delayMs: 0 });
        },
        cswapProcesses: () => [{ pid: 1 }],
      });
      assert.equal(result.reason, 'cswap-process-alive');
      assert.equal(result.from, 'c:account');
      assert.equal(switchRows(h.db).at(-1)?.from_account, 'c:account');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('the engine re-reads the source after recovery', async () => {
    const h = switchHarness();
    try {
      const result = await h.runWith({ hooks: { beforeDoctorGate: () => {
        h.store.setActiveLogin('openai-codex', 'c:account', 'import', 1_700_000_000_000);
        h.store.setConfig('codex.recoveryFence', 'not-json');
      } } });
      assert.equal(result.reason, 'switch-recovery-malformed');
      assert.equal(result.from, 'c:account');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('the journal is on disk at the moment of the rename (publish spy)', async () => {
    const h = switchHarness(); const mutableFs = require('node:fs') as { renameSync: typeof renameSync }; const original = mutableFs.renameSync;
    try {
      const atRename: Array<{ state: string; attemptId?: string }> = [];
      mutableFs.renameSync = ((from: Parameters<typeof original>[0], to: Parameters<typeof original>[1]) => {
        if (String(to) === h.authPath) {
          const read = journalState(h.root);
          atRename.push(read.state === 'ok' ? { state: read.state, attemptId: read.journal.attemptId } : { state: read.state });
        }
        return original(from, to);
      }) as typeof original;
      const result = await h.run();
      assert.equal(result.outcome, 'ok');
      assert.deepEqual(atRename, [{ state: 'ok', attemptId: 'switch-attempt' }]);
    } finally { mutableFs.renameSync = original; h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('no code path writes the staged outgoing bytes after the rename (publish spy sees exactly one write)', async () => {
    const h = switchHarness(); const mutableFs = require('node:fs') as { renameSync: typeof renameSync }; const original = mutableFs.renameSync;
    try {
      const atRename: Array<{ state: string; attemptId?: string }> = [];
      const aPrime = observedDocument('a', 'switch-a-prime');
      mutableFs.renameSync = ((from: Parameters<typeof original>[0], to: Parameters<typeof original>[1]) => {
        if (String(to) === h.authPath) {
          const read = journalState(h.root);
          atRename.push(read.state === 'ok' ? { state: read.state, attemptId: read.journal.attemptId } : { state: read.state });
        }
        return original(from, to);
      }) as typeof original;
      const result = await h.runWith({ hooks: { afterRename: () => { writeFileSync(h.authPath, JSON.stringify(aPrime)); } } });
      assert.equal(result.outcome, 'reverted-by-codex');
      assert.deepEqual(atRename, [{ state: 'ok', attemptId: 'switch-attempt' }]);
      assert.deepEqual(JSON.parse(readFileSync(h.authPath, 'utf8')), aPrime);
    } finally { mutableFs.renameSync = original; h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a missing or unreadable auth.json at the start of a full switch leaves the database, Keychain, journal and watch rows byte-identical and sends zero transport calls, even with a due watch row and a failing precondition', async () => {
    const dumpDb = (db: DatabaseSync) => JSON.stringify((db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all() as Array<{ name: string }>)
      .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]));
    const dumpKeychain = (keychain: MockKeychain) => JSON.stringify([...(keychain as unknown as { items: Map<string, string> }).items].sort());
    for (const live of [{ status: 'missing' }, { status: 'unreadable', code: 'EACCES' }] as const) {
      const h = switchHarness();
      try {
        h.db.prepare('INSERT INTO codex_watch (switch_id, provider, outgoing, target, next_at, until) VALUES (?, ?, ?, ?, ?, ?)')
          .run(77, 'openai-codex', 'a:account', 'b:account', 1_700_000_000_000 - 60_000, 1_700_000_000_000 + 240_000);
        const journalPath = join(h.root, 'journal', 'switch-openai-codex.json');
        const before = { db: dumpDb(h.db), keychain: dumpKeychain(h.keychain), journal: existsSync(journalPath), auth: readFileSync(h.authPath, 'utf8') };
        assert.match(before.db, /"codex_watch",\[\{"switch_id":77/);
        let posts = 0;
        const result = await h.runWith({ readLive: async () => live, cswapProcesses: () => [{ pid: 1 }], transport: async () => { posts += 1; throw new Error('unexpected'); } });
        assert.equal(result.outcome, 'refused');
        assert.equal(dumpDb(h.db), before.db);
        assert.equal(dumpKeychain(h.keychain), before.keychain);
        assert.equal(existsSync(journalPath), before.journal);
        assert.equal(readFileSync(h.authPath, 'utf8'), before.auth);
        assert.equal(posts, 0);
      } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
    }
  });

  it('open_sessions_json lists each codex pid with its holder set', async () => {
    const h = switchHarness();
    try {
      // An earlier C→A switch: sessions started before it hold C, sessions started after it hold A.
      const earlier = 1_699_990_000_000; // Tue Nov 14 19:26:40 2023 UTC
      h.store.recordSwitch({ ts: earlier, provider: 'openai-codex', fromAccount: 'c:account', toAccount: 'a:account', trigger: 'manual',
        outcome: 'ok', stepsJson: JSON.stringify({ attempt: 'earlier', via: 'switch' }), publishedAt: earlier, committedAt: earlier });
      const beforeEarlier = { pid: 9901, lstart: 'Tue Nov 14 18:00:00 2023', host: 'codex' };
      const afterEarlier = { pid: 9902, lstart: 'Tue Nov 14 21:00:00 2023', host: 'codex' };
      assert.equal((await h.runWith({ list: async () => [beforeEarlier, afterEarlier] })).outcome, 'ok');
      const sessions = JSON.parse((h.db.prepare('SELECT open_sessions_json FROM switch_log ORDER BY id DESC').get() as { open_sessions_json: string }).open_sessions_json) as Array<CodexProcess & { holderSet: string[] }>;
      assert.deepEqual(sessions, [{ ...beforeEarlier, holderSet: ['c:account'] }, { ...afterEarlier, holderSet: ['a:account'] }]);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('an unparseable lstart is recorded as holding every identity', async () => {
    const h = switchHarness();
    try {
      const earlier = 1_699_990_000_000;
      h.store.recordSwitch({ ts: earlier, provider: 'openai-codex', fromAccount: 'c:account', toAccount: 'a:account', trigger: 'manual',
        outcome: 'ok', stepsJson: JSON.stringify({ attempt: 'earlier', via: 'switch' }), publishedAt: earlier, committedAt: earlier });
      const undated = { pid: 9903, lstart: 'not a ps lstart', host: 'codex' };
      assert.equal((await h.runWith({ list: async () => [undated] })).outcome, 'ok');
      const sessions = JSON.parse((h.db.prepare('SELECT open_sessions_json FROM switch_log ORDER BY id DESC').get() as { open_sessions_json: string }).open_sessions_json) as Array<CodexProcess & { holderSet: string[] }>;
      assert.deepEqual(sessions, [{ ...undated, holderSet: ['a:account', 'b:account', 'c:account'] }]);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a Codex write between the first read and the pre-rename read restarts at step 2 and never loses the new bytes', async () => {
    const h = switchHarness();
    const a1 = observedDocument('a', 'switch-a1');
    try {
      let reads = 0; let freshens = 0;
      const result = await h.runWith({ hooks: { beforeFreshenLock: () => { freshens += 1; } }, readLive: async () => {
        reads += 1;
        if (reads === 3) writeFileSync(h.authPath, JSON.stringify(a1));
        return readCodexAuthStableWithStat(h.authPath, { delayMs: 0 });
      } });
      assert.equal(result.outcome, 'ok');
      // Preflight, step 1, the changed CAS read, step 1 again, the CAS read, the verify,
      // then the C6-22 foreground checks: the restart stays under the held locks.
      assert.equal(reads, 9);
      assert.equal(freshens, 1, 'a CAS restart does not release the locks or re-run the freshen');
      assert.equal(liveIdentity(h.authPath), 'b:account');
      assert.equal(h.store.getCodexSlot('a:account')?.fingerprint, codexFingerprint(a1));
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('six consecutive changes refuse codex-writing with no publish', async () => {
    const h = switchHarness();
    try {
      // Slot A moves on to a2, so the live `a` is a known ancestor: each step-1 read of it republishes a2 and restarts.
      importActiveCodexSlot(observedDocument('a', 'switch-a2'), { store: h.store, keychain: h.keychain, now: () => 1_700_000_000_000 - 2 });
      let reads = 0; let freshens = 0;
      const result = await h.runWith({ hooks: { beforeFreshenLock: () => { freshens += 1; } }, readLive: async () => {
        reads += 1;
        // Reads 2-7: three republish restarts (step-1 read of `a`, then the republish re-read).
        if (reads === 4 || reads === 6) writeFileSync(h.authPath, JSON.stringify(h.a));
        // Reads 8-13: three CAS restarts (step-1 read, then a changed pre-rename read).
        if (reads === 9 || reads === 11 || reads === 13) writeFileSync(h.authPath, JSON.stringify(observedDocument('a', `race-${reads}`)));
        return readCodexAuthStableWithStat(h.authPath, { delayMs: 0 });
      } });
      assert.deepEqual(result, { outcome: 'refused', reason: 'codex-writing', from: 'a:account' });
      assert.equal(reads, 13, 'one budget: the initial observation plus five restarts, whichever kind of change');
      assert.equal(freshens, 1);
      assert.equal(existsSync(join(h.root, 'journal', 'switch-openai-codex.json')), false);
      assert.notEqual(liveIdentity(h.authPath), 'b:account');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a rename that throws is failed not-published with the file unchanged and no codex_watch row', async () => {
    const h = switchHarness(); const mutableFs = require('node:fs') as { renameSync: typeof renameSync }; const original = mutableFs.renameSync;
    try {
      const before = readFileSync(h.authPath, 'utf8');
      mutableFs.renameSync = ((from: Parameters<typeof original>[0], to: Parameters<typeof original>[1]) => {
        if (String(to) === h.authPath) throw new Error('fixture rename');
        return original(from, to);
      }) as typeof original;
      const result = await h.run();
      assert.equal(result.outcome, 'failed');
      assert.equal(readFileSync(h.authPath, 'utf8'), before);
      // I11: the canonical Q1 marker, so holder sets open no era for B.
      const row = h.db.prepare('SELECT outcome, detail, published_at FROM switch_log ORDER BY id DESC').get() as Record<string, unknown>;
      assert.deepEqual({ ...row }, { outcome: 'failed', detail: 'not-published', published_at: null });
      assert.equal(scalarCount(h.db, 'SELECT COUNT(*) AS count FROM codex_watch'), 0);
      assert.equal(journalState(h.root).state, 'absent');
    } finally { mutableFs.renameSync = original; h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a commit failure after the rename keeps the journal and exits 1 with the file holding B', async () => {
    const h = switchHarness();
    try {
      h.db.exec("CREATE TEMP TRIGGER fail_switch BEFORE INSERT ON switch_log BEGIN SELECT RAISE(ABORT, 'commit failure'); END");
      assert.deepEqual(await h.run(), { outcome: 'failed', reason: 'commit-failed', attemptId: 'switch-attempt', from: 'a:account' });
      assert.equal(liveIdentity(h.authPath), 'b:account');
      assert.equal(ownerState(h.root), 'released');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a journal delete that fails after the commit returns the committed outcome, never commit-failed', async () => {
    const h = switchHarness();
    try {
      const journalDir = join(h.root, 'journal');
      const journalPath = codexSwitchJournalPath({ journalDir });
      const result = await h.runWith({ journalOptions: { fsyncDirectory: (dir) => {
        if (dir === journalDir && !existsSync(journalPath)) throw Object.assign(new Error('fixture EIO'), { code: 'EIO' });
      } } });
      assert.equal(result.outcome, 'ok'); assert.equal(result.reason, undefined); assert.equal(result.watch?.state, 'pending');
      assert.equal(scalarCount(h.db, `SELECT COUNT(*) AS count FROM switch_log WHERE outcome = 'ok'`), 1);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('A′ written between the rename and the verify read ⇒ reverted-by-codex, slot A holds A′, active_login A (adopt), file holds A′, dead 0, no relogin row, slot B unchanged', async () => {
    const h = switchHarness();
    try {
      const aPrime = observedDocument('a', 'switch-a-prime');
      const holder = { pid: 4411, lstart: 'Wed Oct 28 10:00:00 2026', host: 'codex' };
      const beforeB = h.slots.readSlot('b:account').document;
      const result = await h.runWith({ list: async () => [holder], hooks: { afterRename: () => { writeFileSync(h.authPath, JSON.stringify(aPrime)); } } });
      assert.equal(result.outcome, 'reverted-by-codex');
      assert.deepEqual(h.slots.readSlot('a:account').document, aPrime);
      assert.deepEqual(h.slots.readSlot('b:account').document, beforeB);
      assert.deepEqual(JSON.parse(readFileSync(h.authPath, 'utf8')), aPrime);
      assert.equal(h.store.getCodexActiveLogin(), 'a:account');
      assert.equal(scalarCount(h.db, `SELECT COUNT(*) AS count FROM codex_slots WHERE account_id = 'a:account' AND dead = 1`), 0);
      assert.equal(scalarCount(h.db, 'SELECT COUNT(*) AS count FROM relogin_events'), 0);
      assert.equal((h.db.prepare('SELECT outcome FROM switch_log ORDER BY id DESC').get() as { outcome: string }).outcome, 'reverted-by-codex');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a rotated B written there ⇒ ok and slot B holds the rotation', async (t) => {
    const flow = flowBackend();
    const h = switchHarness(flow.backend);
    try {
      const bPrime = observedDocument('b', 'switch-b-prime');
      const result = await h.runWith({ hooks: { afterRename: () => { writeFileSync(h.authPath, JSON.stringify(bPrime)); } } });
      assert.equal(result.outcome, 'ok');
      assert.deepEqual(h.slots.readSlot('b:account').document, bPrime);
      assert.deepEqual(JSON.parse(readFileSync(h.authPath, 'utf8')), bPrime);
      const service = qlbKeychainService('openai-codex', 'b:account');
      const reopenedB = JSON.parse(flow.reopen().getSync(service, QLB_KEYCHAIN_ACCOUNT)) as CodexAuthDocument;
      assert.deepEqual(reopenedB, bPrime);
      assert.notEqual(codexFingerprint(reopenedB), codexFingerprint(h.b));
      assertReopened(t, 'codex-switch-rotated-b', flow, [
        { service, account: QLB_KEYCHAIN_ACCOUNT, value: h.keychain.getSync(service, QLB_KEYCHAIN_ACCOUNT) },
      ], ['switch-a', 'switch-b-prime']);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a third known identity there ⇒ reverted-by-codex with active_login on that slot', async () => {
    const h = switchHarness();
    try {
      const c = observedDocument('c', 'switch-c');
      importActiveCodexSlot(c, { store: h.store, keychain: h.keychain, now: () => 1 });
      const result = await h.runWith({ hooks: { afterRename: () => { writeFileSync(h.authPath, JSON.stringify(c)); } } });
      assert.equal(result.outcome, 'reverted-by-codex');
      assert.equal(h.store.getCodexActiveLogin(), 'c:account');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a known ancestor of the outgoing slot after the rename records reverted-by-codex without writing auth.json', async () => {
    const h = switchHarness(); const mutableFs = require('node:fs') as { renameSync: typeof renameSync }; const original = mutableFs.renameSync;
    try {
      const aPrime = observedDocument('a', 'switch-a-prime');
      importActiveCodexSlot(aPrime, { store: h.store, keychain: h.keychain, now: () => 1 });
      let writes = 0;
      mutableFs.renameSync = ((from: Parameters<typeof original>[0], to: Parameters<typeof original>[1]) => {
        if (String(to) === h.authPath) writes += 1;
        return original(from, to);
      }) as typeof original;
      const result = await h.runWith({ hooks: { afterRename: () => { writeFileSync(h.authPath, JSON.stringify(h.a)); } } });
      assert.equal(result.outcome, 'reverted-by-codex');
      assert.equal(writes, 2, 'the step-2 republish and target publish are the only writes');
      assert.deepEqual(JSON.parse(readFileSync(h.authPath, 'utf8')), h.a);
    } finally { mutableFs.renameSync = original; h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a known ancestor of the target after the rename keeps the journal', async () => {
    const h = switchHarness();
    try {
      const bPrime = observedDocument('b', 'switch-b-prime');
      importActiveCodexSlot(bPrime, { store: h.store, keychain: h.keychain, now: () => 1 });
      const result = await h.runWith({ hooks: { afterRename: () => { writeFileSync(h.authPath, JSON.stringify(h.b)); } } });
      assert.equal(result.outcome, 'failed'); assert.equal(result.reason, 'target-ancestor');
      assert.equal(ownerState(h.root), 'released');
      assert.equal(scalarCount(h.db, 'SELECT COUNT(*) AS count FROM switch_log'), 0);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a split third slot C after the rename keeps the journal with involved {A, B, C}, and codex refresh of C is refused while it stands', async () => {
    const h = switchHarness();
    try {
      const c = observedDocument('c', 'switch-c'); const cSplit = observedDocument('c', 'switch-c-split'); const cExternal = observedDocument('c', 'switch-c-external');
      importActiveCodexSlot(c, { store: h.store, keychain: h.keychain, now: () => 1 });
      h.keychain.setSync(qlbKeychainService('openai-codex', 'c:account'), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(cSplit));
      const result = await h.runWith({ hooks: { afterRename: () => { writeFileSync(h.authPath, JSON.stringify(cExternal)); } } });
      assert.equal(result.outcome, 'failed'); assert.equal(result.reason, 'slot-split');
      const state = codexRecoveryFenceState(join(h.root, 'journal'), h.store);
      assert.equal(state.state, 'fenced');
      if (state.state !== 'fenced') return;
      assert.deepEqual([...state.accounts as Set<string>].sort(), ['a:account', 'b:account', 'c:account']);
      let posts = 0;
      const refresh = await consumeCodexSlot({ accountId: 'c:account', snapshot: h.slots.readSlot('c:account').document,
        trigger: 'force', force: true, slots: h.slots as never, holders: async () => [], inFlightSlots: state.accounts,
        transport: async () => { posts += 1; return { status: 200, body: '{}' }; } });
      assert.equal(refresh.status, 'switch-in-flight'); assert.equal(posts, 0);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('an unknown identity there ⇒ failed unknown-live-identity, active_login NULL, one stash', async () => {
    const h = switchHarness();
    try {
      const unknown = observedDocument('unknown', 'switch-unknown'); let stashes = 0;
      h.slots.ensureUnclaimedStash = async () => { stashes += 1; return { stashId: 'unknown', created: true }; };
      const result = await h.runWith({ hooks: { afterRename: () => { writeFileSync(h.authPath, JSON.stringify(unknown)); } } });
      assert.equal(result.outcome, 'failed');
      assert.equal((h.db.prepare('SELECT detail FROM switch_log ORDER BY id DESC').get() as { detail: string }).detail, 'unknown-live-identity');
      assert.equal(h.store.getCodexActiveLogin(), null); assert.equal(stashes, 1);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a post-publish attribution that loses the lock before the unclaimed stash writes no stash (SAN-240)', async () => {
    const h = switchHarness();
    try {
      const unknown = observedDocument('unknown', 'switch-unknown'); let stashes = 0;
      h.slots.ensureUnclaimedStash = async () => { stashes += 1; return { stashId: 'unknown', created: true }; };
      onUnclaimedLookup(h.store, 'unknown:account', () => dropSwitchLock(h));
      await h.runWith({ hooks: { afterRename: () => { writeFileSync(h.authPath, JSON.stringify(unknown)); } } }).catch(() => undefined);
      assert.equal(stashes, 0);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('an unstable, missing or unreadable verify keeps the journal, commits no row and exits 1', async () => {
    for (const status of ['unstable', 'missing', 'unreadable'] as const) {
      const h = switchHarness(); let verify = false;
      try {
        const result = await h.runWith({ hooks: { afterRename: () => { verify = true; } }, readLive: async () => verify
          ? status === 'unreadable' ? { status, code: 'EIO' } : { status }
          : readCodexAuthStableWithStat(h.authPath, { delayMs: 0 }) });
        assert.deepEqual(result, { outcome: 'failed', reason: `verify-${status}`, attemptId: 'switch-attempt', from: 'a:account' });
        assert.equal(ownerState(h.root), 'released'); assert.equal(scalarCount(h.db, 'SELECT COUNT(*) AS count FROM switch_log'), 0);
      } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
    }
  });

  const newestObservation = (db: DatabaseSync) => ({ ...db.prepare(`SELECT identity, lineage_fp FROM codex_live_observations
    ORDER BY ts DESC, id DESC LIMIT 1`).get() as Record<string, unknown> });

  it('a thrown rename with an unstable, missing or unreadable verify still records failed not-published and deletes the journal', async () => {
    // `foreign` is a stable verify read of another identity: the not-landed observation stays A with the outgoing fingerprint.
    for (const status of ['unstable', 'missing', 'unreadable', 'foreign'] as const) {
      const h = switchHarness(); const mutableFs = require('node:fs') as { renameSync: typeof renameSync }; const original = mutableFs.renameSync;
      let verify = false;
      try {
        const before = readFileSync(h.authPath, 'utf8');
        const foreign = observedDocument('c', 'switch-c-foreign');
        mutableFs.renameSync = ((from: Parameters<typeof original>[0], to: Parameters<typeof original>[1]) => {
          if (String(to) === h.authPath) throw new Error('fixture rename');
          return original(from, to);
        }) as typeof original;
        const result = await h.runWith({ hooks: { beforeVerify: () => { verify = true; } }, readLive: async () => !verify
          ? readCodexAuthStableWithStat(h.authPath, { delayMs: 0 })
          : status === 'foreign' ? { status: 'ok', doc: foreign, sha256: 'sha256-file:foreign', inode: 99 }
            : status === 'unreadable' ? { status, code: 'EIO' } : { status } });
        assert.equal(result.outcome, 'failed', status); assert.equal(result.reason, undefined, status);
        assert.equal(readFileSync(h.authPath, 'utf8'), before);
        const row = h.db.prepare('SELECT outcome, detail, published_at FROM switch_log ORDER BY id DESC').get() as Record<string, unknown>;
        assert.deepEqual({ ...row }, { outcome: 'failed', detail: 'not-published', published_at: null }, status);
        assert.equal(journalState(h.root).state, 'absent', status);
        assert.deepEqual(newestObservation(h.db), { identity: 'a:account', lineage_fp: codexFingerprint(h.a) }, status);
      } finally { mutableFs.renameSync = original; h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
    }
  });

  it('a wiped verify after the rename records no live observation of the outgoing account and records the wiped event', async () => {
    const h = switchHarness(); let verify = false;
    try {
      const wiped = { status: 'wiped', error: { ok: false, error: 'tokens-empty', status: 'wiped' } } as const;
      const observationsOfA = () => scalarCount(h.db, "SELECT COUNT(*) AS count FROM codex_live_observations WHERE identity = 'a:account'");
      const result = await h.runWith({ hooks: { afterRename: () => { verify = true; } }, readLive: async () => verify
        ? wiped : readCodexAuthStableWithStat(h.authPath, { delayMs: 0 }) });
      assert.equal(result.outcome, 'failed');
      assert.equal((h.db.prepare('SELECT detail FROM switch_log ORDER BY id DESC').get() as { detail: string }).detail, 'wiped');
      assert.deepEqual(newestObservation(h.db), { identity: null, lineage_fp: null });
      assert.equal(observationsOfA(), 1, 'only the pre-switch observation names A');
      assert.equal(scalarCount(h.db, "SELECT COUNT(*) AS count FROM relogin_events WHERE kind = 'wiped'"), 1);
      assert.equal(journalState(h.root).state, 'absent');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a wiped verify after the rename records no active login', async () => {
    const h = switchHarness(); let verify = false;
    try {
      const wiped = { status: 'wiped', error: { ok: false, error: 'tokens-empty', status: 'wiped' } } as const;
      const result = await h.runWith({ hooks: { afterRename: () => { verify = true; } }, readLive: async () => verify
        ? wiped : readCodexAuthStableWithStat(h.authPath, { delayMs: 0 }) });
      assert.equal(result.outcome, 'failed');
      assert.equal(h.store.getCodexActiveLogin(), null);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('an unresolved target-ancestor journal does not let a later import of those bytes resolve as ok', async () => {
    const h = switchHarness();
    try {
      const bPrime = observedDocument('b', 'switch-b-prime');
      importActiveCodexSlot(bPrime, { store: h.store, keychain: h.keychain, now: () => 1 });
      const result = await h.runWith({ hooks: { afterRename: () => { writeFileSync(h.authPath, JSON.stringify(h.b)); } } });
      assert.equal(result.reason, 'target-ancestor');
      const read = journalState(h.root);
      assert.equal(read.state, 'ok');
      if (read.state !== 'ok') return;
      assert.equal(read.journal.adoptingTarget.includes(codexFingerprint(h.b)), false);
      // The user imports the ancestor bytes into slot B without logging in again.
      h.slots.writeSlot('b:account', h.b);
      const observed = await readCodexAuthStableWithStat(h.authPath, { delayMs: 0 });
      const classified = classifyPostPublish({ journal: read.journal, observed, targetSlotFp: codexFingerprint(h.b) });
      assert.equal(classified, 'target-changed');
      const verdict = resolveRecoveryVerdict(classified, { action: 'noop', accountId: 'b:account' }, {
        phase: 'recovery', journal: read.journal, targetSlotFingerprint: codexFingerprint(h.b),
        slotHeads: new Map([['a:account', codexFingerprint(h.a)], ['b:account', codexFingerprint(h.b)]]), live: h.b });
      assert.notDeepEqual(verdict, { class: 'resolvable', effect: { outcome: 'ok', adopted: false } });
      assert.deepEqual(verdict, { class: 'resolvable', effect: { outcome: 'failed', detail: 'target-changed' } });
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a journal mark that returns false fails the attempt closed with the journal kept', async () => {
    // Replacing the journal's attempt id makes the conditional mark return false.
    const tamper = (root: string) => {
      const path = codexSwitchJournalPath({ journalDir: join(root, 'journal') });
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), attemptId: 'tampered' }));
    };
    for (const mark of ['adopting-target', 'unresolved'] as const) {
      const h = switchHarness();
      try {
        const beforeB = h.slots.readSlot('b:account');
        const live = mark === 'adopting-target' ? observedDocument('b', 'switch-b-prime') : observedDocument('c', 'switch-c-external');
        if (mark === 'unresolved') {
          importActiveCodexSlot(observedDocument('c', 'switch-c'), { store: h.store, keychain: h.keychain, now: () => 1 });
          h.keychain.setSync(qlbKeychainService('openai-codex', 'c:account'), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(observedDocument('c', 'switch-c-split')));
        }
        await assert.rejects(h.runWith({ hooks: { afterRename: () => { writeFileSync(h.authPath, JSON.stringify(live)); tamper(h.root); } } }), mark);
        const read = journalState(h.root);
        assert.equal(read.state, 'ok', mark);
        if (read.state !== 'ok') return;
        assert.equal(read.journal.attemptId, 'tampered', mark);
        assert.deepEqual(read.journal.adoptingTarget, [], mark); assert.equal(read.journal.unresolved, undefined, mark);
        assert.equal(scalarCount(h.db, 'SELECT COUNT(*) AS count FROM switch_log'), 0, mark);
        assert.deepEqual(h.slots.readSlot('b:account'), beforeB, mark);
        assert.equal(h.store.getCodexSlot('b:account')?.fingerprint, beforeB.fingerprint, mark);
      } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
    }
  });

  it('a journal written without an injected owner records this process\'s ps start so provenLiveness recognises it', async () => {
    const h = switchHarness();
    try {
      let owner: CodexSwitchJournal['owner'] | undefined;
      const result = await h.runWith({ journalOwner: undefined, hooks: { afterRename: () => {
        const read = journalState(h.root); if (read.state === 'ok') owner = read.journal.owner;
      } } });
      assert.equal(result.outcome, 'ok');
      assert.equal(owner?.pid, process.pid);
      assert.equal(await provenLiveness(owner!), 'alive');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a publishing switch reads its owner start time when it writes the journal', async () => {
    const h = switchHarness();
    try {
      const lstart = 'Mon Nov 13 10:00:00 2023';
      const order: string[] = [];
      let owner: CodexSwitchJournal['owner'] | undefined;
      const result = await h.runWith({ journalOwner: undefined, ownStartTime: async () => { order.push('owner'); return lstart; },
        list: async () => { order.push('list'); return []; }, hooks: {
          beforeJournal: () => { order.push('journal'); },
          afterRename: () => { const read = journalState(h.root); if (read.state === 'ok') owner = read.journal.owner; },
        } });
      assert.equal(result.outcome, 'ok');
      assert.deepEqual(owner, { pid: process.pid, lstart, state: 'active' });
      // Read once, before the last live observation (its session list), so no `ps` runs between it and the rename.
      assert.deepEqual(order.slice(-3), ['owner', 'list', 'journal']);
      assert.equal(order.filter((step) => step === 'owner').length, 1);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a publishing switch whose owner start time ps cannot show writes no journal and publishes nothing', async () => {
    const h = switchHarness();
    try {
      const before = readFileSync(h.authPath, 'utf8');
      await assert.rejects(h.runWith({ journalOwner: undefined, ownStartTime: async () => '' }), /Invalid Codex switch journal/);
      assert.equal(journalState(h.root).state, 'absent');
      assert.equal(readFileSync(h.authPath, 'utf8'), before);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a lost lock after the rename keeps the journal and does not commit', async () => {
    const h = switchHarness();
    try {
      const authLock = codexAuthLockDir({ home: h.root });
      const result = await h.runWith({ hooks: { afterRename: () => { rmSync(authLock, { recursive: true, force: true }); mkdirSync(authLock, { recursive: true }); } } });
      assert.deepEqual(result, { outcome: 'failed', reason: 'lock-lost-after-publish', attemptId: 'switch-attempt', from: 'a:account' });
      assert.equal(ownerState(h.root), 'released');
      assert.equal(scalarCount(h.db, 'SELECT COUNT(*) AS count FROM switch_log'), 0);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a compromise reported after the commit returns the committed outcome with lockLostAfterCommit', async () => {
    const h = switchHarness();
    try {
      const commit = h.store.commitCodexSwitch.bind(h.store); const authLock = codexAuthLockDir({ home: h.root });
      h.store.commitCodexSwitch = ((input: Parameters<typeof h.store.commitCodexSwitch>[0]) => {
        const id = commit(input); rmSync(authLock, { recursive: true, force: true }); mkdirSync(authLock, { recursive: true }); return id;
      }) as typeof h.store.commitCodexSwitch;
      const result = await h.run();
      assert.equal(result.outcome, 'ok'); assert.equal(result.lockLostAfterCommit, true);
      // The committed attempt's kept journal is released; C6-20 recovery would delete it (X7), as this test does.
      assert.equal(ownerState(h.root), 'released');
      rmSync(join(h.root, 'journal'), { recursive: true, force: true }); rmSync(authLock, { recursive: true, force: true });
      // The same rule for a committed noop (I3): the live file already holds B.
      const noop = await h.runWith({ attempt: 'switch-attempt-noop' });
      assert.equal(noop.outcome, 'noop'); assert.equal(noop.lockLostAfterCommit, true); assert.equal(typeof noop.switchId, 'number');
      assert.deepEqual((h.db.prepare('SELECT outcome FROM switch_log ORDER BY id').all() as Array<{ outcome: string }>).map((row) => row.outcome), ['ok', 'noop']);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('lock wait timeout refuses switch-busy', async () => {
    const h = switchHarness();
    try {
      const lock = codexLockPaths(h.store.dbPath, '').switch; mkdirSync(lock, { recursive: true });
      const result = await h.run();
      assert.deepEqual(result, { outcome: 'refused', reason: 'switch-busy', from: 'a:account' });
      assert.equal(liveIdentity(h.authPath), 'a:account');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a target whose Keychain bytes differ from its recorded fingerprint is refused target-slot-split', async () => {
    const h = switchHarness();
    try {
      h.keychain.setSync(qlbKeychainService('openai-codex', 'b:account'), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(observedDocument('b', 'split-b')));
      assert.deepEqual(await h.run(), { outcome: 'refused', reason: 'target-slot-split', from: 'a:account' });
      assert.equal(liveIdentity(h.authPath), 'a:account');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a target refreshed by codex refresh while the switch waited publishes the new successor', async () => {
    const h = switchHarness(); const fresh = observedDocument('b', 'fresh-b');
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; }); let held = false;
    try {
      // codex refresh holds the switch lock (consume → switch) while the switch queues behind it.
      const refreshing = withCodexSwitchLock(h.store.dbPath, async () => { held = true; await gate; });
      while (!held) await new Promise((resolve) => setImmediate(resolve));
      let targetReads = 0;
      const switching = h.runWith({ slots: { ...h.slots, readSlot: (id: string) => {
        if (id === 'b:account') targetReads += 1;
        return h.slots.readSlot(id);
      } } as never });
      while (targetReads === 0) await new Promise((resolve) => setImmediate(resolve));
      await sleep(400);
      assert.equal(targetReads, 1, 'the freshen read B and the switch is waiting for its lock');
      h.keychain.setSync(qlbKeychainService('openai-codex', 'b:account'), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(fresh));
      h.db.prepare('UPDATE codex_slots SET fingerprint = ? WHERE account_id = ?').run(codexFingerprint(fresh), 'b:account');
      release(); await refreshing;
      assert.equal((await switching).outcome, 'ok');
      assert.equal(codexFingerprint(JSON.parse(readFileSync(h.authPath, 'utf8')) as CodexAuthDocument), codexFingerprint(fresh));
    } finally { release(); h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a target with under five minutes left at publish is freshened again in lock order', async () => {
    const h = switchHarness();
    const withExpiry = (document: CodexAuthDocument, expiry: number) => ({ ...document, tokens: { ...document.tokens, access_token: freshenJwt({ exp: Math.floor(expiry / 1_000) }) } });
    const soon = withExpiry(h.b, 1_700_000_000_000 + 6 * 60_000);
    const near = { ...withExpiry(h.b, 1_700_000_000_000 + 4 * 60_000), tokens: { ...withExpiry(h.b, 1_700_000_000_000 + 4 * 60_000).tokens, refresh_token: 'fixture-refresh-near' } };
    const locks = { ...codexLockPaths(h.store.dbPath, 'b:account'), auth: codexAuthLockDir({ home: h.root }) };
    const held = () => ({ consume: existsSync(locks.consume), switch: existsSync(locks.switch), auth: existsSync(locks.auth) });
    try {
      h.keychain.setSync(qlbKeychainService('openai-codex', 'b:account'), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(soon));
      h.db.prepare('UPDATE codex_slots SET fingerprint = ? WHERE account_id = ?').run(codexFingerprint(soon), 'b:account');
      let scheduledMutation = false; let posts = 0; const events: Array<[string, ReturnType<typeof held>]> = [];
      const result = await h.runWith({ hooks: { beforeFreshenLock: () => { events.push(['freshen', held()]); } }, slots: { ...h.slots, writeSlot: (id: string, document: CodexAuthDocument) => {
        h.keychain.setSync(qlbKeychainService('openai-codex', id), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(document));
        if (!scheduledMutation) {
          scheduledMutation = true;
          queueMicrotask(() => {
            h.keychain.setSync(qlbKeychainService('openai-codex', id), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(near));
            h.db.prepare('UPDATE codex_slots SET fingerprint = ? WHERE account_id = ?').run(codexFingerprint(near), id);
          });
        }
      } } as never, transport: async () => {
        posts += 1; events.push(['post', held()]);
        return { status: 200, body: JSON.stringify({ refresh_token: `post-${posts}`, access_token: freshenJwt({ exp: 1_700_003_600 }) }) };
      } });
      assert.equal(result.outcome, 'ok'); assert.equal(posts, 2);
      // I4: each freshen starts with switch and auth released, and POSTs under consume → switch, never with auth held.
      const free = { consume: false, switch: false, auth: false }; const posting = { consume: true, switch: true, auth: false };
      assert.deepEqual(events, [['freshen', free], ['post', posting], ['freshen', free], ['post', posting]]);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a stale active_login naming the target still publishes when live is another slot', async () => {
    const h = switchHarness();
    try {
      h.store.setActiveLogin('openai-codex', 'b:account', 'import');
      assert.equal((await h.run()).outcome, 'ok');
      assert.equal(h.store.getCodexActiveLogin(), 'b:account');
      assert.equal(liveIdentity(h.authPath), 'b:account');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('codex import-active started during the switch waits on the auth lock and then sees B active', async () => {
    const h = switchHarness(); const pause = pauseUnderLocks(h.root, h.store.dbPath); const output: string[] = [];
    const ctx: CommandContext = {
      stdout: (line) => output.push(line), stderr: (line) => output.push(`stderr:${line}`),
      env: { QLB_TEST_MODE: '1', QLB_HOME: h.root, HOME: h.root, CODEX_HOME: h.root },
      config: { dbPath: h.store.dbPath, piAuthJsonPath: join(h.root, 'pi-auth.json') } as CommandContext['config'],
      loadConfig: () => { throw new Error('not used'); }, home: h.root,
      registerSecret: () => undefined, deliverSecret: () => undefined, knownSecrets: () => [],
    };
    const control = mkdtempSync(join(tmpdir(), 'qlb-codex-switch-control-'));
    try {
      beginCutover(h.store, 1);
      const switching = h.runWith({ list: pause.list });
      await pause.untilPaused();
      assert.equal(liveIdentity(h.authPath), 'a:account', 'paused before the rename');
      let importLocked = false; let committedWhenLocked = -1;
      const importing = runCodexImportActiveCommand(['--json'], ctx, {
        readAuth: readCodexAuthStable, writeAuth: writeCodexAuthAtomic, keychain: h.keychain,
        withAuthLock: (options, fn) => withCodexAuthLock({ ...options, retryMinMs: 1, retryJitterMs: 0 }, (held) => {
          importLocked = true; committedWhenLocked = scalarCount(h.db, `SELECT COUNT(*) AS count FROM switch_log WHERE outcome = 'ok'`);
          return fn(held);
        }),
      });
      // An uncontended auth lock is taken well within this window, so a still-blocked import is waiting on the switch.
      await withCodexAuthLock({ home: control, retryMinMs: 1, retryJitterMs: 0 }, () => undefined);
      await sleep(200);
      assert.equal(importLocked, false, 'import-active waits while the switch holds the auth lock');
      pause.state.release();
      assert.equal((await switching).outcome, 'ok');
      assert.equal(await importing, 0, output.join('\n'));
      assert.equal(committedWhenLocked, 1, 'import-active ran after the switch committed');
      assert.equal((JSON.parse(output.at(-1)!) as { slotId: string }).slotId, 'b:account');
      assert.equal(h.store.getCodexActiveLogin(), 'b:account');
    } finally { pause.state.release(); h.store.close(); rmSync(h.root, { recursive: true, force: true }); rmSync(control, { recursive: true, force: true }); }
  });

  it('a queued second switch to the same target records noop', async () => {
    const h = switchHarness(); const pause = pauseUnderLocks(h.root, h.store.dbPath);
    try {
      const first = h.runWith({ list: pause.list });
      await pause.untilPaused();
      let secondReads = 0;
      const second = h.runWith({ attempt: 'switch-attempt-2', readLive: async () => { secondReads += 1; return readCodexAuthStableWithStat(h.authPath, { delayMs: 0 }); } });
      await sleep(600);
      // Its preflight read saw A; it is now queued on the switch lock, so the noop must be decided live under phase L (I9).
      assert.equal(secondReads, 1);
      pause.state.release();
      assert.equal((await first).outcome, 'ok');
      assert.equal((await second).outcome, 'noop');
      const outcomes = h.db.prepare('SELECT outcome FROM switch_log ORDER BY id').all() as Array<{ outcome: string }>;
      assert.deepEqual(outcomes.map((row) => row.outcome), ['ok', 'noop']);
    } finally { pause.state.release(); h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a switch whose auth lock was taken over aborts before the rename and publishes nothing', async () => {
    const h = switchHarness();
    try {
      const authLock = codexAuthLockDir({ home: h.root });
      const takeOverAtJournalSync = (dir: string) => {
        if (dir === join(h.root, 'journal')) { rmSync(authLock, { recursive: true, force: true }); mkdirSync(authLock, { recursive: true }); }
      };
      const result = await h.runWith({ journalOptions: { fsyncDirectory: takeOverAtJournalSync } });
      assert.deepEqual(result, { outcome: 'refused', reason: 'lock-lost', from: 'a:account' });
      assert.equal(liveIdentity(h.authPath), 'a:account');
      assert.equal(ownerState(h.root), 'released');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a stalled switch resumes after takeover and publishes nothing', async () => {
    const h = switchHarness(); const pause = pauseUnderLocks(h.root, h.store.dbPath); const authLock = codexAuthLockDir({ home: h.root });
    let releaseTakeover!: () => void; const takeoverGate = new Promise<void>((resolve) => { releaseTakeover = resolve; });
    try {
      const observations = scalarCount(h.db, 'SELECT COUNT(*) AS count FROM codex_live_observations');
      const switching = h.runWith({ list: pause.list });
      await pause.untilPaused();
      assert.equal(pause.state.locksHeld, true, 'stalled holding switch and auth');
      // The stall outlives the lock's staleness, and another owner takes the lock over through the staleness path.
      const stale = new Date(Date.now() - 300_001); utimesSync(authLock, stale, stale);
      let tookOver = false;
      const takeover = withCodexAuthLock({ home: h.root, timeoutMs: 2_000, retryMinMs: 1, retryJitterMs: 0 }, async () => { tookOver = true; await takeoverGate; });
      while (!tookOver) await new Promise((resolve) => setImmediate(resolve));
      pause.state.release();
      assert.deepEqual(await switching, { outcome: 'refused', reason: 'lock-lost', from: 'a:account' });
      assert.equal(liveIdentity(h.authPath), 'a:account');
      assert.equal(scalarCount(h.db, 'SELECT COUNT(*) AS count FROM switch_log'), 0);
      assert.equal(scalarCount(h.db, 'SELECT COUNT(*) AS count FROM codex_live_observations'), observations);
      assert.equal(journalState(h.root).state, 'absent');
      assert.equal(existsSync(authLock), true, 'the new owner still holds the auth lock');
      releaseTakeover(); await takeover;
    } finally { pause.state.release(); releaseTakeover(); h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a switch whose owner died holding every lock is taken over after staleness and the next switch completes', async () => {
    const h = switchHarness();
    try {
      const locks = [codexLockPaths(h.store.dbPath, '').switch, codexAuthLockDir({ home: h.root }), codexSwitchJournalOwnerLockPath({ journalDir: join(h.root, 'journal') })];
      const age = (lock: string, ms: number) => { mkdirSync(lock, { recursive: true }); const at = new Date(Date.now() - ms); utimesSync(lock, at, at); };
      // A lock younger than five minutes still blocks.
      age(locks[0], 300_001); age(locks[1], 290_000); age(locks[2], 300_001);
      assert.deepEqual(await h.run(), { outcome: 'refused', reason: 'switch-busy', from: 'a:account' });
      assert.equal(liveIdentity(h.authPath), 'a:account');
      for (const lock of locks) age(lock, 300_001);
      assert.equal((await h.runWith({ attempt: 'switch-attempt-2' })).outcome, 'ok');
      assert.equal(liveIdentity(h.authPath), 'b:account');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });
});

function recoveryJournal(h: ReturnType<typeof switchHarness>, attemptId = 'recovery-journal'): CodexSwitchJournal {
  const bytes = readFileSync(h.authPath);
  return { v: 2, attemptId, from: 'a:account', to: 'b:account', target: { identity: { chatgpt_user_id: 'b', account_id: 'account' }, fingerprint: codexFingerprint(h.b) }, adoptingTarget: [], trigger: 'manual', decision: null, openSessions: [], outgoing: { sha256: `sha256-file:${createHash('sha256').update(bytes).digest('hex')}`, inode: statSync(h.authPath).ino }, publishedAt: 1_700_000_000_100, owner: { pid: process.pid, lstart: 'fixture-owner', state: 'released' } };
}

type SwitchHarness = ReturnType<typeof switchHarness>;
const recoveryMessage = (reason: string) => reason === 'slot-split'
  ? "Codex switch recovery needs you (slot-split): QLB's Keychain copy of a Codex slot in this switch disagrees with QLB's record. Run qlb codex repair --check to see which slot and what to do, then run qlb codex latch clear to re-check the recovery."
  : `Codex switch recovery needs you (${reason}): log in to Codex with the account you want (codex login), then run qlb codex import-active. QLB finishes the recovery at its next check.`;
/** Codex's own save: new bytes at a new inode. */
const codexWrites = (h: SwitchHarness, doc: CodexAuthDocument) => {
  const temp = `${h.authPath}.codex-save`;
  writeFileSync(temp, JSON.stringify(doc));
  renameSync(temp, h.authPath);
};
/** `qlb codex refresh <id> --force` with the production fence read under the locks (C6-12), a fake slot and a counting transport. */
const refresh = async (h: SwitchHarness, accountId: string) => {
  let posts = 0; let writes = 0; const errors: string[] = [];
  const document = h.slots.readSlot(accountId).document;
  const code = await runCodexRefreshCommand([accountId, '--force'], {
    getConfig: h.store.getConfig.bind(h.store),
    consume: async () => consumeUnderCodexLocks(h.store.dbPath, accountId, async (assertHeld) => {
      const fence = codexRecoveryFenceState(join(h.root, 'journal'), h.store);
      const result = await consumeCodexSlot({
        accountId, snapshot: document, trigger: 'force', force: true, assertHeld, holders: async () => [],
        slots: { readSlot: () => ({ document, fingerprint: codexFingerprint(document) }), writeSlot: () => { writes += 1; }, stashUnclaimed: () => 'unused' },
        inFlightSlots: fence.state === 'fenced' ? fence.accounts : undefined,
        transport: async () => { posts += 1; return { status: 500, body: '{}' }; },
      });
      return result.status === 'switch-in-flight' && fence.state === 'fenced' ? { ...result, message: fence.message } : result;
    }),
    write: () => {}, error: (line) => { errors.push(line); },
  });
  return { code, posts, writes, errors };
};

describe('reconcileCodexRecovery — C6-20', () => {
  type Harness = ReturnType<typeof switchHarness>;
  const journalDir = (h: Harness) => join(h.root, 'journal');
  const install = (h: Harness, j = recoveryJournal(h)) => { writeCodexSwitchJournal(j, { journalDir: journalDir(h) }); return j; };
  const close = (h: Harness) => { h.store.close(); rmSync(h.root, { recursive: true, force: true }); };
  const onDisk = (h: Harness) => readCodexSwitchJournal({ journalDir: journalDir(h) });
  const lastRow = (h: Harness) => ({ ...(h.db.prepare(`SELECT from_account, to_account, trigger, outcome, detail, published_at, steps_json
    FROM switch_log ORDER BY id DESC LIMIT 1`).get() as object) });
  const activeLogin = (h: Harness) => ({ ...(h.db.prepare("SELECT account_id, set_by FROM active_login WHERE provider = 'openai-codex'").get() as object) });
  const liveFp = (h: Harness) => codexFingerprint(JSON.parse(readFileSync(h.authPath, 'utf8')) as CodexAuthDocument);
  const slotFps = (h: Harness, id: string) => ({ db: h.store.getCodexSlot(id)?.fingerprint, keychain: h.slots.readSlot(id).fingerprint });
  const fenced = (result: { state: string; accounts?: Set<string> | '*' }) =>
    ({ ...result, accounts: result.accounts === '*' ? '*' : [...(result.accounts ?? [])].sort() });
  const unresolvedJournal = (h: Harness) => {
    const read = onDisk(h);
    return read.state === 'ok'
      ? { attempt: read.journal.attemptId, reason: read.journal.unresolved?.reason, accounts: read.journal.unresolved?.involvedAccounts }
      : read;
  };
  const refused = (reason: string) => ({ code: 3, posts: 0, writes: 0, errors: [recoveryMessage(reason)] });
  /** CX3: an ok row records the grant that landed (by default the journaled one); every other row records null. */
  /** CX3: an ok row records the grant that landed and (SAN-340) the auth.json its watch judges. */
  const viaJournal = (j: CodexSwitchJournal, outcome: string, detail: string | null, publishedAt: number | null = j.publishedAt,
    landed: string | null = outcome === 'ok' ? j.target.fingerprint : null, watchedAuth: string | null = null) => ({
    from_account: j.from, to_account: j.to, trigger: j.trigger, outcome, detail, published_at: publishedAt,
    steps_json: JSON.stringify({ attempt: j.attemptId, via: 'journal', publishedFp: landed,
      ...(landed !== null && landed !== j.target.fingerprint ? { adoptedExternal: true } : {}),
      ...(watchedAuth === null ? {} : { watchedAuth }), lifecycle: 'none' }),
  });

  it('kill before the rename ⇒ recovery records failed not-published and holderSets open no era for B', async () => {
    const h = switchHarness();
    const holdersOfB = () => {
      const history = readCodexSwitchHistory(h.store.dbPath, { journalDir: journalDir(h) });
      return holderSets(history.rows, history.observations).filter((set) => set.identities.includes('b:account'));
    };
    try {
      const j = install(h);
      // While the journal stands, B is a possible holder (I12).
      assert.notEqual(holdersOfB().length, 0);
      assert.deepEqual(await h.recover(), { state: 'clear' });
      assert.equal(switchRows(h.db).length, 1);
      assert.deepEqual(lastRow(h), viaJournal(j, 'failed', 'not-published', null));
      assert.deepEqual(holdersOfB(), []);
      assert.equal(onDisk(h).state, 'absent');
      assert.equal(liveFp(h), codexFingerprint(h.a));
      assert.equal((activeLogin(h) as { account_id: string }).account_id, 'a:account');
    } finally { close(h); }
  });

  it('kill after the rename ⇒ recovery commits ok with the journaled published_at and attempt', async () => {
    const h = switchHarness();
    try {
      const j = recoveryJournal(h);
      writeFileSync(h.authPath, JSON.stringify(h.b));
      install(h, j);
      assert.deepEqual(await h.recover(), { state: 'clear' });
      assert.equal(switchRows(h.db).length, 1);
      assert.deepEqual(lastRow(h), viaJournal(j, 'ok', null, j.publishedAt, j.target.fingerprint, j.watchedAuth ?? null));
      assert.deepEqual(activeLogin(h), { account_id: 'b:account', set_by: 'journal' });
      assert.equal(scalarCount(h.db, "SELECT COUNT(*) AS count FROM codex_watch WHERE outgoing = 'a:account' AND target = 'b:account'"), 1);
      assert.equal(onDisk(h).state, 'absent');
      assert.equal(liveFp(h), codexFingerprint(h.b));
    } finally { close(h); }
  });

  it('kill after the rename then A′ ⇒ recovery records reverted-by-codex and the file holds A′', async () => {
    const h = switchHarness();
    try {
      const aPrime = observedDocument('a', 'recovery-a');
      const j = install(h);
      writeFileSync(h.authPath, JSON.stringify(aPrime));
      assert.deepEqual(await h.recover(), { state: 'clear' });
      assert.deepEqual(lastRow(h), viaJournal(j, 'reverted-by-codex', null));
      assert.equal(readFileSync(h.authPath, 'utf8'), JSON.stringify(aPrime));
      assert.deepEqual(slotFps(h, 'a:account'), { db: codexFingerprint(aPrime), keychain: codexFingerprint(aPrime) });
      assert.deepEqual(slotFps(h, 'b:account'), { db: codexFingerprint(h.b), keychain: codexFingerprint(h.b) });
      assert.equal((activeLogin(h) as { account_id: string }).account_id, 'a:account');
      assert.equal(onDisk(h).state, 'absent');
    } finally { close(h); }
  });

  it('kill after commit ⇒ recovery deletes the journal and adds no row', async () => {
    const h = switchHarness();
    try {
      const j = install(h);
      h.store.commitCodexSwitch({ now: 2, accountId: j.to, setBy: 'journal', fromAccount: j.from, toAccount: j.to, trigger: j.trigger,
        outcome: 'ok', attempt: j.attemptId, via: 'journal', openSessionsJson: '[]', publishedAt: j.publishedAt,
        published: { fp: j.target.fingerprint, adoptedExternal: false }, committedAt: 2,
        outgoing: j.from, target: j.to, observation: { identity: j.to, lineageFp: j.target.fingerprint },
        decision: { leftHeadroom: null, leftRecoveryAt: null, leftTrigger: null } });
      const rows = switchRows(h.db);
      const active = activeLogin(h);
      const observations = scalarCount(h.db, 'SELECT COUNT(*) AS count FROM codex_live_observations');
      // The attempt row exists, so recovery only deletes: it does not read auth.json again.
      const result = await h.recover({ readLive: async () => { throw new Error('a committed attempt is not re-verified'); } });
      assert.deepEqual(result, { state: 'clear' });
      assert.equal(onDisk(h).state, 'absent');
      assert.deepEqual(switchRows(h.db), rows);
      assert.deepEqual(activeLogin(h), active);
      assert.equal(scalarCount(h.db, 'SELECT COUNT(*) AS count FROM codex_live_observations'), observations);
    } finally { close(h); }
  });

  it('a crash inside the post-publish adopt is finished by recovery with one adopt row and is not target-changed', async () => {
    const service = qlbKeychainService('openai-codex', 'b:account');
    // The post-publish adopt marks adoptingTarget, writes the Keychain, then commits SQLite (C6-19).
    for (const crash of ['after the Keychain write', 'after the SQLite commit'] as const) {
      const h = switchHarness();
      try {
        const bPrime = observedDocument('b', 'b-rotated');
        const j = recoveryJournal(h);
        j.adoptingTarget = [codexFingerprint(bPrime)];
        // Codex rotated the published B to B′ before the verify read.
        writeFileSync(h.authPath, JSON.stringify(bPrime));
        if (crash === 'after the Keychain write') {
          h.keychain.setSync(`${service}:prev`, QLB_KEYCHAIN_ACCOUNT, JSON.stringify(h.b));
          h.keychain.setSync(service, QLB_KEYCHAIN_ACCOUNT, JSON.stringify(bPrime));
        } else {
          await attributeForPhase({ assertHeld: () => undefined }, 'post', { store: h.store, keychain: h.keychain,
            slot: { accountId: 'b:account', document: h.b, fingerprint: codexFingerprint(h.b) }, activeSlotId: 'a:account',
            activeSetBy: 'adopt', live: bPrime, holderObservation: { aliveBefore: true, aliveAfter: false }, now: () => 3 });
          // Slot B no longer equals the journaled target: only adoptingTarget keeps it from target-changed.
          assert.equal(classifyPostPublish({ journal: { ...j, adoptingTarget: [] },
            observed: await readCodexAuthStableWithStat(h.authPath, { delayMs: 0 }),
            targetSlotFp: h.store.getCodexSlot('b:account')!.fingerprint! }), 'target-changed');
        }
        install(h, j);
        assert.deepEqual(await h.recover(), { state: 'clear' }, crash);
        assert.equal(scalarCount(h.db, "SELECT COUNT(*) AS count FROM lineage_log WHERE cause = 'adopt' AND account_id = 'b:account'"), 1, crash);
        // CX3: the row names B′, the grant that landed, and marks it an adopted rewrite.
        assert.deepEqual(lastRow(h), viaJournal(j, 'ok', null, j.publishedAt, codexFingerprint(bPrime), j.watchedAuth ?? null), crash);
        assert.deepEqual(slotFps(h, 'b:account'), { db: codexFingerprint(bPrime), keychain: codexFingerprint(bPrime) }, crash);
        assert.equal((activeLogin(h) as { account_id: string }).account_id, 'b:account', crash);
        assert.equal(onDisk(h).state, 'absent', crash);
      } finally { close(h); }
    }
  });

  it('a target-changed recovery that crashes after adopting onto B records failed(target-changed) with set_by adopt on the next recovery', async () => {
    const h = switchHarness();
    try {
      const bImported = observedDocument('b', 'b-imported');
      const bLive = observedDocument('b', 'b-live');
      const j = install(h);
      // An import changes B after the crashed A→B publish; Codex then saves B″.
      importActiveCodexSlot(bImported, { store: h.store, keychain: h.keychain, now: () => 2 });
      codexWrites(h, bLive);
      await assert.rejects(h.recover({
        crashAt: (checkpoint) => { if (checkpoint === 'recovery-before-commit') throw new Error('fixture crash'); },
      }), /fixture crash/);
      const afterCrash = onDisk(h);
      assert.ok(afterCrash.state === 'ok');
      if (afterCrash.state === 'ok') assert.deepEqual(afterCrash.journal.adoptingTarget, [codexFingerprint(bLive)]);
      assert.deepEqual(await h.recover(), { state: 'clear' });
      assert.deepEqual(lastRow(h), viaJournal(j, 'failed', 'target-changed'));
      assert.deepEqual(activeLogin(h), { account_id: 'b:account', set_by: 'adopt' });
      assert.equal(onDisk(h).state, 'absent');
    } finally { close(h); }
  });

  it('a target-changed recovery keeps that fact through a later target-ancestor and never resolves ok after B is restored', async () => {
    const h = switchHarness();
    try {
      const bImported = observedDocument('b', 'b-imported');
      const bLive = observedDocument('b', 'b-live');
      const j = install(h);
      // Recovery first records the external change, adopts B″, and crashes before its terminal row.
      importActiveCodexSlot(bImported, { store: h.store, keychain: h.keychain, now: () => 2 });
      codexWrites(h, bLive);
      await assert.rejects(h.recover({
        crashAt: (checkpoint) => { if (checkpoint === 'recovery-before-commit') throw new Error('fixture crash'); },
      }), /fixture crash/);
      // Codex then writes B's known ancestor, so recovery fails closed instead of completing the attempt.
      codexWrites(h, h.b);
      assert.deepEqual(fenced(await h.recover()), { state: 'fenced', reason: 'target-ancestor', message: recoveryMessage('target-ancestor'),
        accounts: ['a:account', 'b:account'] });
      // The fail-closed reason must not replace the fact that B changed outside this attempt.
      assert.deepEqual(unresolvedJournal(h), { attempt: j.attemptId, reason: 'target-changed', accounts: ['a:account', 'b:account'] });
      // Restoring B to the journaled fingerprint must finish as failed(target-changed), never ok.
      importActiveCodexSlot(h.b, { store: h.store, keychain: h.keychain, now: () => 3 });
      assert.deepEqual(await h.recover(), { state: 'clear' });
      assert.deepEqual(lastRow(h), viaJournal(j, 'failed', 'target-changed'));
      assert.deepEqual(activeLogin(h), { account_id: 'b:account', set_by: 'adopt' });
      assert.equal(onDisk(h).state, 'absent');
    } finally { close(h); }
  });

  it('a recorded holder that exits before recovery still counts as aliveBefore and writes no soft relogin row', async () => {
    const holder: CodexProcess = { pid: 44, lstart: 'Wed Oct 28 10:00:00 2026', host: 'codex' };
    const recover = async (openSessions: CodexProcess[]) => {
      const h = switchHarness();
      try {
        const j = recoveryJournal(h);
        j.openSessions = openSessions;
        install(h, j);
        writeFileSync(h.authPath, JSON.stringify(observedDocument('a', 'holder')));
        // The holder has exited: no Codex process is listed at recovery.
        assert.deepEqual(await h.recover({ list: async () => [] }), { state: 'clear' });
        assert.equal((lastRow(h) as { outcome: string }).outcome, 'reverted-by-codex');
        const row = h.db.prepare('SELECT open_sessions_json FROM switch_log ORDER BY id DESC LIMIT 1').get() as { open_sessions_json: string };
        return {
          openSessions: (JSON.parse(row.open_sessions_json) as Array<{ pid: number; holderSet: string[] }>).map(({ pid, holderSet }) => ({ pid, holderSet })),
          evidence: (h.db.prepare("SELECT evidence FROM lineage_log WHERE cause = 'adopt' AND account_id = 'a:account'").get() as { evidence: string }).evidence,
          relogins: (h.db.prepare("SELECT kind, detail FROM relogin_events WHERE provider = 'openai-codex'").all() as object[]).map((r) => ({ ...r })),
        };
      } finally { close(h); }
    };
    const recorded = await recover([holder]);
    // The committed row carries the journal's snapshot, and its holder of A is aliveBefore.
    assert.deepEqual(recorded.openSessions, [{ pid: 44, holderSet: ['a:account', 'b:account'] }]);
    assert.equal(recorded.evidence, 'holder');
    assert.deepEqual(recorded.relogins, []);
    // Control: without the recorded holder the same recovery writes the soft row.
    const unrecorded = await recover([]);
    assert.equal(unrecorded.evidence, 'identity');
    assert.deepEqual(unrecorded.relogins, [{ kind: 'external-login', detail: 'unattributed-rotation' }]);
  });

  it('recovery still treats an unparseable-lstart session as ambiguous', async () => {
    const h = switchHarness();
    try {
      const j = recoveryJournal(h);
      j.openSessions = [{ pid: 45, lstart: 'not a ps lstart', host: 'codex' }];
      install(h, j);
      writeFileSync(h.authPath, JSON.stringify(observedDocument('a', 'undated-holder')));
      assert.deepEqual(await h.recover({ list: async () => [] }), { state: 'clear' });
      assert.equal((lastRow(h) as { outcome: string }).outcome, 'reverted-by-codex');
      const row = h.db.prepare('SELECT open_sessions_json FROM switch_log ORDER BY id DESC LIMIT 1').get() as { open_sessions_json: string };
      assert.deepEqual((JSON.parse(row.open_sessions_json) as Array<{ pid: number; holderSet: string[] }>).map(({ pid, holderSet }) => ({ pid, holderSet })),
        [{ pid: 45, holderSet: ['a:account', 'b:account'] }]);
      assert.equal((h.db.prepare("SELECT evidence FROM lineage_log WHERE cause = 'adopt' AND account_id = 'a:account'").get() as { evidence: string }).evidence, 'holder');
    } finally { close(h); }
  });

  it('a target replaced after a crashed publish is not reconciled as ok and the journal is kept', async () => {
    const h = switchHarness();
    try {
      const bReplacement = observedDocument('b', 'b-new');
      const j = recoveryJournal(h);
      writeFileSync(h.authPath, JSON.stringify(h.b));
      install(h, j);
      importActiveCodexSlot(bReplacement, { store: h.store, keychain: h.keychain, now: () => 2 });
      const active = activeLogin(h);
      // X5d: slot B changed after the swap, so the published bytes are no longer the target.
      assert.equal(classifyPostPublish({ journal: j, observed: await readCodexAuthStableWithStat(h.authPath, { delayMs: 0 }),
        targetSlotFp: h.store.getCodexSlot('b:account')!.fingerprint! }), 'target-changed');
      // The live bytes are B's recorded predecessor, so the fail-closed known-ancestor row names the fence (C6-15).
      assert.deepEqual(fenced(await h.recover()), { state: 'fenced', reason: 'target-ancestor', message: recoveryMessage('target-ancestor'),
        accounts: ['a:account', 'b:account'] });
      assert.deepEqual(switchRows(h.db), []);
      // The immediate fence reports target-ancestor; the journal retains target-changed so it cannot later resolve ok.
      assert.deepEqual(unresolvedJournal(h), { attempt: j.attemptId, reason: 'target-changed', accounts: ['a:account', 'b:account'] });
      assert.deepEqual(slotFps(h, 'b:account'), { db: codexFingerprint(bReplacement), keychain: codexFingerprint(bReplacement) });
      assert.equal(liveFp(h), codexFingerprint(h.b));
      assert.deepEqual(activeLogin(h), active);
    } finally { close(h); }
  });

  it('known-ancestor bytes of the target at recovery keep the journal and refuse with the message', async () => {
    const h = switchHarness();
    try {
      const bHead = observedDocument('b', 'b-head');
      importActiveCodexSlot(bHead, { store: h.store, keychain: h.keychain, now: () => 2 });
      h.store.setActiveLogin('openai-codex', 'a:account', 'import', 3);
      const j = recoveryJournal(h);
      j.target = { ...j.target, fingerprint: codexFingerprint(bHead) };
      install(h, j);
      // After the rename Codex wrote B's older lineage over the published head.
      codexWrites(h, h.b);
      const expected = { state: 'fenced', reason: 'target-ancestor', message: recoveryMessage('target-ancestor'), accounts: ['a:account', 'b:account'] };
      assert.deepEqual(fenced(await h.recover()), expected);
      assert.deepEqual(unresolvedJournal(h), { attempt: j.attemptId, reason: 'target-ancestor', accounts: ['a:account', 'b:account'] });
      // Republish is forbidden after the rename: auth.json and slot B are untouched.
      assert.equal(readFileSync(h.authPath, 'utf8'), JSON.stringify(h.b));
      assert.deepEqual(slotFps(h, 'b:account'), { db: codexFingerprint(bHead), keychain: codexFingerprint(bHead) });
      assert.deepEqual(await h.run(), { outcome: 'refused', reason: 'target-ancestor', message: recoveryMessage('target-ancestor'), from: 'a:account' });
      assert.deepEqual(await refresh(h, 'b:account'), refused('target-ancestor'));
      assert.deepEqual(switchRows(h.db), []);
      assert.deepEqual(unresolvedJournal(h), { attempt: j.attemptId, reason: 'target-ancestor', accounts: ['a:account', 'b:account'] });
    } finally { close(h); }
  });

  it('a split slot at recovery keeps the journal, refuses the next switch and refreshes of every involved account, and clears after import makes it resolvable', async () => {
    const h = switchHarness();
    try {
      const j = install(h);
      // A killed adopt left slot B's Keychain on other bytes than its SQLite row, with no :prev.
      h.keychain.setSync(qlbKeychainService('openai-codex', 'b:account'), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(observedDocument('b', 'b-killed')));
      writeFileSync(h.authPath, JSON.stringify(observedDocument('b', 'b-rotated')));
      assert.deepEqual(fenced(await h.recover()), { state: 'fenced', reason: 'slot-split', message: recoveryMessage('slot-split'),
        accounts: ['a:account', 'b:account'] });
      assert.deepEqual(unresolvedJournal(h), { attempt: j.attemptId, reason: 'slot-split', accounts: ['a:account', 'b:account'] });
      assert.deepEqual(await h.run(), { outcome: 'refused', reason: 'slot-split', message: recoveryMessage('slot-split'), from: 'a:account' });
      for (const accountId of ['a:account', 'b:account']) {
        assert.deepEqual(await refresh(h, accountId), refused('slot-split'), accountId);
      }
      assert.deepEqual(switchRows(h.db), []);
      // The user logs in to B (codex login), then runs qlb codex import-active.
      const bLogin = observedDocument('b', 'b-login');
      codexWrites(h, bLogin);
      importActiveCodexSlot(bLogin, { store: h.store, keychain: h.keychain, now: () => 4 });
      assert.deepEqual(await h.recover(), { state: 'clear' });
      // Slot B moved, so the resolution is target-changed with the publish time, never ok.
      assert.deepEqual(lastRow(h), viaJournal(j, 'failed', 'target-changed'));
      // C6-Q2: the login actually in the file is active.
      assert.deepEqual(activeLogin(h), { account_id: 'b:account', set_by: 'adopt' });
      assert.equal(onDisk(h).state, 'absent');
      assert.deepEqual(codexRecoveryFenceState(journalDir(h), h.store), { state: 'none' });
    } finally { close(h); }
  });

  it('a split third slot C at orphan recovery fences C and clears after import of C', async () => {
    const h = switchHarness();
    try {
      importActiveCodexSlot(observedDocument('c', 'c0'), { store: h.store, keychain: h.keychain, now: () => 2 });
      h.store.setActiveLogin('openai-codex', 'a:account', 'import', 3);
      // An orphaned journal (released, not executing) whose recovery finds slot C split and Codex on C′.
      const j = install(h);
      h.keychain.setSync(qlbKeychainService('openai-codex', 'c:account'), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(observedDocument('c', 'c-killed')));
      writeFileSync(h.authPath, JSON.stringify(observedDocument('c', 'c-live')));
      assert.deepEqual(fenced(await h.recover()), { state: 'fenced', reason: 'slot-split', message: recoveryMessage('slot-split'),
        accounts: ['a:account', 'b:account', 'c:account'] });
      assert.deepEqual(unresolvedJournal(h), { attempt: j.attemptId, reason: 'slot-split', accounts: ['a:account', 'b:account', 'c:account'] });
      assert.deepEqual(await refresh(h, 'c:account'), refused('slot-split'));
      assert.deepEqual(switchRows(h.db), []);
      // The user logs in to C and imports it.
      const cLogin = observedDocument('c', 'c-login');
      codexWrites(h, cLogin);
      importActiveCodexSlot(cLogin, { store: h.store, keychain: h.keychain, now: () => 4 });
      assert.deepEqual(await h.recover(), { state: 'clear' });
      assert.deepEqual(lastRow(h), viaJournal(j, 'reverted-by-codex', null));
      assert.equal((activeLogin(h) as { account_id: string }).account_id, 'c:account');
      assert.equal(onDisk(h).state, 'absent');
      assert.deepEqual(codexRecoveryFenceState(journalDir(h), h.store), { state: 'none' });

      // The same fence held as config (a watch verdict, C6-21): a narrower unresolved verdict keeps C.
      const switchId = (h.db.prepare('SELECT MAX(id) AS id FROM switch_log').get() as { id: number }).id;
      h.db.prepare("INSERT INTO codex_watch (switch_id, provider, outgoing, target, next_at, until) VALUES (?, 'openai-codex', 'a:account', 'b:account', 1, 2)").run(switchId);
      importActiveCodexSlot(observedDocument('b', 'b-head'), { store: h.store, keychain: h.keychain, now: () => 5 });
      h.store.setActiveLogin('openai-codex', 'a:account', 'import', 6);
      const fence = { v: 1 as const, switchId, attempt: 'watch-fence', from: 'a:account', to: 'b:account', publishedAt: 1_700_000_000_500,
        reason: 'slot-split', involvedAccounts: ['a:account', 'b:account', 'c:account'], since: 7 };
      h.store.setRecoveryFence(fence);
      codexWrites(h, h.b);
      assert.deepEqual(fenced(await h.recover()), { state: 'fenced', reason: 'target-ancestor', message: recoveryMessage('target-ancestor'),
        accounts: ['a:account', 'b:account', 'c:account'] });
      assert.deepEqual(JSON.parse(h.store.getConfig('codex.recoveryFence')!), { ...fence, reason: 'target-ancestor' });
      assert.deepEqual(await refresh(h, 'c:account'), refused('target-ancestor'));
      const cLogin2 = observedDocument('c', 'c-login-2');
      codexWrites(h, cLogin2);
      importActiveCodexSlot(cLogin2, { store: h.store, keychain: h.keychain, now: () => 8 });
      assert.deepEqual(await h.recover(), { state: 'clear' });
      assert.deepEqual(lastRow(h), { from_account: 'a:account', to_account: 'b:account', trigger: 'manual', outcome: 'reverted-by-codex',
        detail: null, published_at: fence.publishedAt, steps_json: JSON.stringify({ attempt: fence.attempt, via: 'fence' }) });
      assert.deepEqual(activeLogin(h), { account_id: 'c:account', set_by: 'adopt' });
      assert.equal(h.store.hasConfig('codex.recoveryFence'), false);
      assert.equal(scalarCount(h.db, 'SELECT COUNT(*) AS count FROM codex_watch'), 0);
      assert.deepEqual(codexRecoveryFenceState(journalDir(h), h.store), { state: 'none' });
    } finally { close(h); }
  });

  it('an unresolved attempt returned by a still-running fake C8 owner is cleared by that same process\'s next reconcileCodexRecovery after user repair, without a restart', async () => {
    const h = switchHarness();
    try {
      importActiveCodexSlot(observedDocument('b', 'b-head'), { store: h.store, keychain: h.keychain, now: () => 2 });
      h.store.setActiveLogin('openai-codex', 'a:account', 'import', 3);
      // The long-lived owner is still running: its pid and lstart match.
      const stillRunning = { liveness: async () => 'alive' as const };
      // Codex writes B's older lineage right after the rename: target-ancestor, unresolved.
      const returned = await h.runWith({ ...stillRunning, hooks: { afterRename: () => { codexWrites(h, h.b); } } });
      assert.deepEqual(returned, { outcome: 'failed', reason: 'target-ancestor', message: recoveryMessage('target-ancestor'), attemptId: 'switch-attempt', from: 'a:account' });
      const kept = onDisk(h);
      assert.ok(kept.state === 'ok');
      assert.deepEqual({ attempt: kept.journal.attemptId, owner: kept.journal.owner, reason: kept.journal.unresolved?.reason },
        { attempt: 'switch-attempt', owner: { pid: process.pid, lstart: 'fixture-owner', state: 'released' }, reason: 'target-ancestor' });
      // Before the repair the same process sees the unresolved fence, not journal-in-progress.
      const before = await h.recover(stillRunning);
      assert.equal(before.state === 'fenced' && before.reason, 'target-ancestor');
      assert.equal(onDisk(h).state, 'ok');
      // The user logs in to B and imports it; the same process checks again.
      const bLogin = observedDocument('b', 'b-login');
      codexWrites(h, bLogin);
      importActiveCodexSlot(bLogin, { store: h.store, keychain: h.keychain, now: () => 4 });
      assert.deepEqual(await h.recover(stillRunning), { state: 'clear' });
      assert.deepEqual(lastRow(h), viaJournal(kept.journal, 'failed', 'target-changed'));
      // C6-Q2: the login actually in the file is active.
      assert.deepEqual(activeLogin(h), { account_id: 'b:account', set_by: 'adopt' });
      assert.equal(onDisk(h).state, 'absent');
      assert.deepEqual(codexRecoveryFenceState(journalDir(h), h.store), { state: 'none' });
    } finally { close(h); }
  });

  it('a narrower unresolved re-check of a journal returns the first fenced accounts', async () => {
    const h = switchHarness();
    try {
      importActiveCodexSlot(observedDocument('c', 'c0'), { store: h.store, keychain: h.keychain, now: () => 2 });
      const bHead = observedDocument('b', 'b-head');
      importActiveCodexSlot(bHead, { store: h.store, keychain: h.keychain, now: () => 3 });
      h.store.setActiveLogin('openai-codex', 'a:account', 'import', 4);
      const j = recoveryJournal(h);
      j.target = { ...j.target, fingerprint: codexFingerprint(bHead) };
      install(h, j);
      // First check: slot C is split and Codex is on C′ ⇒ slot-split {A, B, C}.
      h.keychain.setSync(qlbKeychainService('openai-codex', 'c:account'), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(observedDocument('c', 'c-killed')));
      writeFileSync(h.authPath, JSON.stringify(observedDocument('c', 'c-live')));
      assert.deepEqual(fenced(await h.recover()), { state: 'fenced', reason: 'slot-split', message: recoveryMessage('slot-split'),
        accounts: ['a:account', 'b:account', 'c:account'] });
      // Second check: Codex wrote B's older lineage ⇒ target-ancestor, whose own set is only {A, B}.
      codexWrites(h, h.b);
      assert.deepEqual(fenced(await h.recover()), { state: 'fenced', reason: 'target-ancestor', message: recoveryMessage('target-ancestor'),
        accounts: ['a:account', 'b:account', 'c:account'] });
      assert.deepEqual(unresolvedJournal(h), { attempt: j.attemptId, reason: 'target-ancestor', accounts: ['a:account', 'b:account', 'c:account'] });
      assert.deepEqual(await refresh(h, 'c:account'), refused('target-ancestor'));
      assert.deepEqual(switchRows(h.db), []);
    } finally { close(h); }
  });

  it('a pending re-check of a journal keeps the earlier unresolved accounts', async () => {
    const h = switchHarness();
    try {
      importActiveCodexSlot(observedDocument('c', 'c0'), { store: h.store, keychain: h.keychain, now: () => 2 });
      h.store.setActiveLogin('openai-codex', 'a:account', 'import', 3);
      const j = install(h);
      // First check: slot C is split and Codex is on C′ ⇒ slot-split {A, B, C}.
      h.keychain.setSync(qlbKeychainService('openai-codex', 'c:account'), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(observedDocument('c', 'c-killed')));
      writeFileSync(h.authPath, JSON.stringify(observedDocument('c', 'c-live')));
      assert.deepEqual(fenced(await h.recover()), { state: 'fenced', reason: 'slot-split', message: recoveryMessage('slot-split'),
        accounts: ['a:account', 'b:account', 'c:account'] });
      // Second check: the verify read is unreadable ⇒ pending, which keeps the fence.
      const pending = await h.recover({ readLive: async () => ({ status: 'unreadable', code: 'EACCES' }) });
      assert.deepEqual(fenced(pending), { state: 'fenced', reason: 'journal-verify-unreadable', message: recoveryMessage('journal-verify-unreadable'),
        accounts: ['a:account', 'b:account', 'c:account'] });
      assert.deepEqual(unresolvedJournal(h), { attempt: j.attemptId, reason: 'slot-split', accounts: ['a:account', 'b:account', 'c:account'] });
      assert.deepEqual(await refresh(h, 'c:account'), refused('slot-split'));
      assert.deepEqual(switchRows(h.db), []);
    } finally { close(h); }
  });

  it('a wiped auth.json at recovery records failed wiped and no active login', async () => {
    const h = switchHarness();
    try {
      const j = install(h);
      const wiped = { status: 'wiped', error: { ok: false, error: 'tokens-empty', status: 'wiped' } } as const;
      assert.deepEqual(await h.recover({ readLive: async () => wiped }), { state: 'clear' });
      assert.deepEqual(lastRow(h), viaJournal(j, 'failed', 'wiped'));
      assert.equal((activeLogin(h) as { account_id: string | null }).account_id, null);
      assert.equal(onDisk(h).state, 'absent');
    } finally { close(h); }
  });

  it('known-ancestor bytes of the outgoing slot at recovery commit reverted-by-codex and delete the journal', async () => {
    const h = switchHarness();
    try {
      const aHead = observedDocument('a', 'a-head');
      importActiveCodexSlot(aHead, { store: h.store, keychain: h.keychain, now: () => 2 });
      const j = install(h);
      // After the rename Codex wrote A's older lineage back: A's original bytes at a new inode.
      codexWrites(h, h.a);
      assert.deepEqual(await h.recover(), { state: 'clear' });
      assert.deepEqual(lastRow(h), viaJournal(j, 'reverted-by-codex', null));
      assert.equal((activeLogin(h) as { account_id: string }).account_id, 'a:account');
      // No file write: auth.json keeps A's older bytes and slot A keeps its newer head.
      assert.equal(readFileSync(h.authPath, 'utf8'), JSON.stringify(h.a));
      assert.deepEqual(slotFps(h, 'a:account'), { db: codexFingerprint(aHead), keychain: codexFingerprint(aHead) });
      assert.equal(onDisk(h).state, 'absent');
    } finally { close(h); }
  });

  it('two concurrent recoverers commit one row', async () => {
    const h = switchHarness();
    try {
      const j = install(h);
      writeFileSync(h.authPath, JSON.stringify(h.b));
      assert.deepEqual(await Promise.all([h.recover(), h.recover()]), [{ state: 'clear' }, { state: 'clear' }]);
      assert.deepEqual(switchRows(h.db).map(({ outcome, steps_json }) => ({ outcome, steps_json })),
        [{ outcome: 'ok', steps_json: JSON.stringify({ attempt: j.attemptId, via: 'journal', publishedFp: j.target.fingerprint, ...(j.watchedAuth ? { watchedAuth: j.watchedAuth } : {}), lifecycle: 'none' }) }]);
      assert.equal(onDisk(h).state, 'absent');
    } finally { close(h); }
  });

  it('a journal replaced after the probe is not deleted', async () => {
    const h = switchHarness();
    try {
      const j = install(h);
      writeFileSync(h.authPath, JSON.stringify(h.b));
      const successor = recoveryJournal(h, 'successor');
      const result = await h.recover({ crashAt: (at) => {
        if (at === 'recovery-after-commit') writeCodexSwitchJournal(successor, { journalDir: journalDir(h) });
      } });
      finishCodexSwitchAttempt(successor.attemptId);
      assert.deepEqual(result, { state: 'clear' });
      assert.deepEqual(switchRows(h.db).map(({ outcome, steps_json }) => ({ outcome, steps_json })),
        [{ outcome: 'ok', steps_json: JSON.stringify({ attempt: j.attemptId, via: 'journal', publishedFp: j.target.fingerprint, ...(j.watchedAuth ? { watchedAuth: j.watchedAuth } : {}), lifecycle: 'none' }) }]);
      assert.deepEqual(onDisk(h), { state: 'ok', journal: successor });
    } finally { close(h); }
  });

  it('a malformed journal is left and the switch is refused', async () => {
    const h = switchHarness();
    try {
      mkdirSync(journalDir(h), { recursive: true });
      const path = codexSwitchJournalPath({ journalDir: journalDir(h) });
      writeFileSync(path, '{');
      assert.deepEqual(await h.recover(), { state: 'fenced', reason: 'switch-recovery-malformed',
        message: recoveryMessage('switch-recovery-malformed'), accounts: '*' });
      assert.deepEqual(await h.run(), { outcome: 'refused', reason: 'switch-recovery-malformed', message: recoveryMessage('switch-recovery-malformed'), from: 'a:account' });
      assert.equal(readFileSync(path, 'utf8'), '{');
      assert.deepEqual(switchRows(h.db), []);
      assert.equal(liveFp(h), codexFingerprint(h.a));
    } finally { close(h); }
  });

  // ---- C6-20 review r1 ----
  /** A config fence (as a watch verdict would write it, C6-21) on its own committed A→B switch row. */
  const configFence = (h: Harness, reason = 'slot-split', involvedAccounts: string[] | '*' = ['a:account', 'b:account'], openSessions: CodexProcess[] = []) => {
    const switchId = h.store.recordSwitch({ ts: 1_700_000_000_400, provider: 'openai-codex', fromAccount: 'a:account', toAccount: 'b:account',
      trigger: 'manual', outcome: 'ok', detail: null, stepsJson: JSON.stringify({ attempt: 'watched-switch', via: 'switch' }),
      openSessionsJson: JSON.stringify(openSessions), publishedAt: 1_700_000_000_500, committedAt: 1_700_000_000_600 });
    const fence = { v: 1 as const, switchId, attempt: 'watch-fence', from: 'a:account', to: 'b:account', publishedAt: 1_700_000_000_500,
      reason, involvedAccounts, since: 7 };
    h.store.setRecoveryFence(fence);
    return fence;
  };
  const viaFence = (fence: { attempt: string; publishedAt: number }, outcome: string, detail: string | null) => ({ from_account: 'a:account',
    to_account: 'b:account', trigger: 'manual', outcome, detail, published_at: fence.publishedAt,
    steps_json: JSON.stringify({ attempt: fence.attempt, via: 'fence' }) });
  const inFlightMessage = (reason: string) => `codex refresh refused: ${reason} (a Codex switch involving this account has not finished)`;

  it('a target-changed journal whose auth.json is wiped or missing is fenced, not thrown (C6-20 r1)', async () => {
    const reads = {
      wiped: { status: 'wiped', error: { ok: false, error: 'tokens-empty', status: 'wiped' } },
      missing: { status: 'missing' },
    } as const;
    for (const [name, read] of Object.entries(reads)) {
      const h = switchHarness();
      try {
        const j = recoveryJournal(h);
        writeFileSync(h.authPath, JSON.stringify(h.b));
        install(h, j);
        // X5d: an import replaced slot B after the crashed publish.
        importActiveCodexSlot(observedDocument('b', 'b-new'), { store: h.store, keychain: h.keychain, now: () => 2 });
        const active = activeLogin(h);
        // §3.1 target-changed "whatever the live file holds"; no live identity ⇒ every account.
        assert.deepEqual(fenced(await h.recover({ readLive: async () => read })), { state: 'fenced', reason: 'target-changed',
          message: recoveryMessage('target-changed'), accounts: '*' }, name);
        assert.deepEqual(unresolvedJournal(h), { attempt: j.attemptId, reason: 'target-changed', accounts: '*' }, name);
        assert.deepEqual(switchRows(h.db), [], name);
        assert.deepEqual(activeLogin(h), active, name);
      } finally { close(h); }
    }
  });

  it('a classified ok whose slot B moved by a recorded adoption is attributed and fences target-ancestor, not thrown (C6-20 r1)', async () => {
    const h = switchHarness();
    try {
      const bPrime = observedDocument('b', 'b-rotated');
      const j = recoveryJournal(h);
      j.adoptingTarget = [codexFingerprint(bPrime)];
      // The post-publish adopt moved slot B to B′ (C6-19) ...
      await attributeForPhase({ assertHeld: () => undefined }, 'post', { store: h.store, keychain: h.keychain,
        slot: { accountId: 'b:account', document: h.b, fingerprint: codexFingerprint(h.b) }, activeSlotId: 'a:account',
        activeSetBy: 'adopt', live: bPrime, holderObservation: { aliveBefore: true, aliveAfter: false }, now: () => 3 });
      // ... and the file is back on B's published, older bytes.
      writeFileSync(h.authPath, JSON.stringify(h.b));
      install(h, j);
      assert.equal(classifyPostPublish({ journal: j, observed: await readCodexAuthStableWithStat(h.authPath, { delayMs: 0 }),
        targetSlotFp: h.store.getCodexSlot('b:account')!.fingerprint! }), 'ok');
      assert.deepEqual(fenced(await h.recover()), { state: 'fenced', reason: 'target-ancestor', message: recoveryMessage('target-ancestor'),
        accounts: ['a:account', 'b:account'] });
      assert.deepEqual(unresolvedJournal(h), { attempt: j.attemptId, reason: 'target-ancestor', accounts: ['a:account', 'b:account'] });
      assert.equal(readFileSync(h.authPath, 'utf8'), JSON.stringify(h.b));
      assert.deepEqual(switchRows(h.db), []);
    } finally { close(h); }
  });

  it('a reverted-by-codex resolved by journal recovery records active_login with set_by adopt (§3.1, C6-20 r1)', async () => {
    const h = switchHarness();
    try {
      const j = install(h);
      writeFileSync(h.authPath, JSON.stringify(observedDocument('a', 'recovery-a')));
      assert.deepEqual(await h.recover(), { state: 'clear' });
      assert.deepEqual(lastRow(h), viaJournal(j, 'reverted-by-codex', null));
      assert.deepEqual(activeLogin(h), { account_id: 'a:account', set_by: 'adopt' });
    } finally { close(h); }
  });

  it('an in-flight journal or a not-yet-stale owner lock refuses the switch with the in-flight text, not the log-in text (C6-20 r1)', async () => {
    const h = switchHarness();
    try {
      const j = recoveryJournal(h);
      j.owner = { pid: 4101, lstart: 'Wed Oct 28 10:00:00 2026', state: 'active' };
      install(h, j);
      // A live, active owner: the switch is still running.
      assert.deepEqual(await h.runWith({ liveness: async () => 'alive' }),
        { outcome: 'refused', reason: 'journal-in-progress', message: inFlightMessage('journal-in-progress'), from: 'a:account' });
      // A dead owner whose owner lock is still fresh: it goes stale on its own.
      mkdirSync(codexSwitchJournalOwnerLockPath({ journalDir: journalDir(h) }), { recursive: true });
      assert.deepEqual(await h.runWith({ liveness: async () => 'dead', journalOptions: { ownerLockTimeoutMs: 20 } }),
        { outcome: 'refused', reason: 'journal-owner-lock-not-yet-stale', message: inFlightMessage('journal-owner-lock-not-yet-stale'), from: 'a:account' });
      assert.deepEqual(switchRows(h.db), []);
    } finally { executingCodexAttempts.clear(); close(h); }
  });

  it('one liveness seam drives journal and session checks', async () => {
    const h = switchHarness();
    try {
      const lstart = 'Wed Oct 28 10:00:00 2026';
      const j = recoveryJournal(h);
      j.owner = { pid: 4101, lstart, state: 'active' };
      install(h, j);
      const liveness = psReportsLstart(lstart);
      assert.deepEqual(await h.runWith({ liveness }),
        { outcome: 'refused', reason: 'journal-in-progress', message: inFlightMessage('journal-in-progress'), from: 'a:account' });
      const revertedAt = Date.parse(`${lstart} UTC`) + 60_000;
      h.store.recordSwitch({ ts: revertedAt, provider: 'openai-codex', fromAccount: 'a:account', toAccount: 'b:account',
        trigger: 'manual', outcome: 'reverted-by-codex', publishedAt: revertedAt });
      const sessions = await listCodexOldAccountSessions(h.deps({ dbPath: h.store.dbPath, journalDir: journalDir(h),
        list: async () => [{ pid: 4101, lstart, host: 'codex' }], liveness }), { from: 'a:account' });
      assert.deepEqual(sessions.map(({ pid }) => pid), [4101]);
    } finally { executingCodexAttempts.clear(); close(h); }
  });

  it('an orphaned journal resolved in the same check as a config fence goes on to the fence (C6-20 r1)', async () => {
    const h = switchHarness();
    try {
      const j = install(h);
      writeFileSync(h.authPath, JSON.stringify(h.b));
      const fence = configFence(h);
      assert.deepEqual(await h.recover(), { state: 'clear' });
      // Both were resolved by the one call: the journal as ok, then the fence (live = B's head ⇒ ok).
      assert.deepEqual(switchRows(h.db).slice(-2).map(({ outcome, steps_json }) => ({ outcome, steps_json })), [
        { outcome: 'ok', steps_json: JSON.stringify({ attempt: j.attemptId, via: 'journal', publishedFp: j.target.fingerprint, ...(j.watchedAuth ? { watchedAuth: j.watchedAuth } : {}), lifecycle: 'none' }) },
        { outcome: 'ok', steps_json: JSON.stringify({ attempt: fence.attempt, via: 'fence' }) }]);
      assert.equal(onDisk(h).state, 'absent');
      assert.equal(h.store.hasConfig('codex.recoveryFence'), false);
    } finally { close(h); }
  });

  it('a pending re-check of a config fence returns the fence\'s from and to with its involved accounts (C6-20 r1)', async () => {
    const h = switchHarness();
    try {
      configFence(h, 'slot-split', ['c:account']);
      const pending = await h.recover({ readLive: async () => ({ status: 'unreadable', code: 'EACCES' }) });
      assert.deepEqual(fenced(pending).accounts, ['a:account', 'b:account', 'c:account']);
      assert.deepEqual(fenced(pending).accounts, fenced(codexRecoveryFenceState(journalDir(h), h.store)).accounts);
    } finally { close(h); }
  });

  it('a journal or fence recovery that loses its lock between attribution and the unclaimed stash writes no stash (SAN-240)', async () => {
    for (const path of ['journal', 'fence'] as const) {
      const h = switchHarness();
      try {
        if (path === 'journal') install(h); else configFence(h);
        codexWrites(h, observedDocument('z', 'z-live'));
        let lost = false; let stashes = 0;
        onUnclaimedLookup(h.store, 'z:account', () => { lost = true; });
        const slots = { ...h.slots, ensureUnclaimedStash: async () => { stashes += 1; return { stashId: 'fixture-stash', created: true }; } };
        await assert.rejects(h.recoverLocked(() => { if (lost) throw new Error('switch lock compromised'); }, { slots: slots as never }),
          /switch lock compromised/, path);
        assert.equal(stashes, 0, path);
      } finally { close(h); }
    }
  });

  it('a config-fence re-check that lost the switch lock writes neither a resolution nor a fence (C6-20 r1)', async () => {
    for (const name of ['resolution', 'unresolved'] as const) {
      const h = switchHarness();
      try {
        writeFileSync(h.authPath, JSON.stringify(h.b));
        configFence(h);
        // resolution: live = B's head ⇒ commitFenceResolution; unresolved: missing ⇒ logged-out ⇒ setRecoveryFence.
        if (name === 'unresolved') rmSync(h.authPath);
        const before = { fence: h.store.getConfig('codex.recoveryFence'), rows: switchRows(h.db), active: activeLogin(h) };
        let lost = false;
        const readLive = async () => { const read = await readCodexAuthStableWithStat(h.authPath, { delayMs: 0 }); lost = true; return read; };
        await assert.rejects(h.recoverLocked(() => { if (lost) throw new Error('switch lock compromised'); }, { readLive }), /switch lock compromised/, name);
        assert.deepEqual({ fence: h.store.getConfig('codex.recoveryFence'), rows: switchRows(h.db), active: activeLogin(h) }, before, name);
      } finally { close(h); }
    }
  });

  it('a config-fence re-check counts a holder recorded on the fence\'s switch row as aliveBefore (C6-20 r1)', async () => {
    const holder: CodexProcess = { pid: 44, lstart: 'Wed Oct 28 10:00:00 2026', host: 'codex' };
    const recover = async (openSessions: CodexProcess[]) => {
      const h = switchHarness();
      try {
        configFence(h, 'slot-split', ['a:account', 'b:account'], openSessions);
        writeFileSync(h.authPath, JSON.stringify(observedDocument('a', 'holder')));
        // The holder has exited: no Codex process is listed at the re-check.
        assert.deepEqual(await h.recover({ list: async () => [] }), { state: 'clear' });
        assert.equal((lastRow(h) as { outcome: string }).outcome, 'reverted-by-codex');
        return {
          evidence: (h.db.prepare("SELECT evidence FROM lineage_log WHERE cause = 'adopt' AND account_id = 'a:account'").get() as { evidence: string }).evidence,
          relogins: (h.db.prepare("SELECT kind, detail FROM relogin_events WHERE provider = 'openai-codex'").all() as object[]).map((r) => ({ ...r })),
        };
      } finally { close(h); }
    };
    const recorded = await recover([holder]);
    assert.equal(recorded.evidence, 'holder');
    assert.deepEqual(recorded.relogins, []);
    // Control: without the recorded holder the same re-check writes the soft row.
    const unrecorded = await recover([]);
    assert.equal(unrecorded.evidence, 'identity');
    assert.deepEqual(unrecorded.relogins, [{ kind: 'external-login', detail: 'unattributed-rotation' }]);
  });

  it('a target-changed config fence resolves as failed(target-changed) with the live slot active (C6-Q2, C6-20 r1)', async () => {
    const h = switchHarness();
    try {
      writeFileSync(h.authPath, JSON.stringify(h.b));
      const fence = configFence(h, 'target-changed');
      assert.deepEqual(await h.recover(), { state: 'clear' });
      assert.deepEqual(lastRow(h), viaFence(fence, 'failed', 'target-changed'));
      assert.deepEqual(activeLogin(h), { account_id: 'b:account', set_by: 'adopt' });
      assert.equal(h.store.hasConfig('codex.recoveryFence'), false);
    } finally { close(h); }
  });

  it('a target-changed fence re-checked as slot-split keeps target-changed and later resolves as failed(target-changed), never ok', async () => {
    const h = switchHarness();
    try {
      const fence = configFence(h, 'target-changed');
      // A killed adopt left slot B's Keychain on other bytes than its SQLite row; Codex is on a rotated B.
      h.keychain.setSync(qlbKeychainService('openai-codex', 'b:account'), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(observedDocument('b', 'b-killed')));
      codexWrites(h, observedDocument('b', 'b-rotated'));
      // The returned reason is the stored one, so this call and later fence reads agree (C6-20 r2).
      assert.deepEqual(fenced(await h.recover()), { state: 'fenced', reason: 'target-changed', message: recoveryMessage('target-changed'),
        accounts: ['a:account', 'b:account'] });
      assert.equal(codexRecoveryFenceState(journalDir(h), h.store).state === 'fenced'
        && (codexRecoveryFenceState(journalDir(h), h.store) as { reason: string }).reason, 'target-changed');
      // The fence is still target-changed (§3.1: never ok); only its account set is unioned.
      assert.deepEqual(JSON.parse(h.store.getConfig('codex.recoveryFence')!), { ...fence, reason: 'target-changed' });
      // The user logs in to B and imports it: live now equals B's current head.
      const bLogin = observedDocument('b', 'b-login');
      codexWrites(h, bLogin);
      importActiveCodexSlot(bLogin, { store: h.store, keychain: h.keychain, now: () => 4 });
      assert.deepEqual(await h.recover(), { state: 'clear' });
      assert.deepEqual(lastRow(h), viaFence(fence, 'failed', 'target-changed'));
      assert.deepEqual(activeLogin(h), { account_id: 'b:account', set_by: 'adopt' });
      assert.equal(h.store.hasConfig('codex.recoveryFence'), false);
    } finally { close(h); }
  });

  // ---- C6-20 review r2 ----
  const breakSlot = (h: Harness, id: string) => h.keychain.setSync(qlbKeychainService('openai-codex', id), QLB_KEYCHAIN_ACCOUNT, '{');

  it('a target-changed journal whose auth.json is unstable or unreadable stays pending and writes nothing (§3.1, C6-20 r2)', async () => {
    const reads = { unstable: { status: 'unstable' }, unreadable: { status: 'unreadable', code: 'EACCES' } } as const;
    for (const [name, read] of Object.entries(reads)) {
      const h = switchHarness();
      try {
        const j = recoveryJournal(h);
        writeFileSync(h.authPath, JSON.stringify(h.b));
        install(h, j);
        importActiveCodexSlot(observedDocument('b', 'b-new'), { store: h.store, keychain: h.keychain, now: () => 2 });
        const before = { journal: onDisk(h), rows: switchRows(h.db), active: activeLogin(h) };
        assert.deepEqual(fenced(await h.recover({ readLive: async () => read })), { state: 'fenced', reason: `journal-verify-${name}`,
          message: recoveryMessage(`journal-verify-${name}`), accounts: ['a:account', 'b:account'] }, name);
        assert.deepEqual({ journal: onDisk(h), rows: switchRows(h.db), active: activeLogin(h) }, before, name);
      } finally { close(h); }
    }
  });

  it('a target-changed fence whose auth.json is unstable or unreadable stays pending and writes nothing (§3.1, C6-20 r2)', async () => {
    const reads = { unstable: { status: 'unstable' }, unreadable: { status: 'unreadable', code: 'EACCES' } } as const;
    for (const [name, read] of Object.entries(reads)) {
      const h = switchHarness();
      try {
        configFence(h, 'target-changed');
        const before = { fence: h.store.getConfig('codex.recoveryFence'), rows: switchRows(h.db), active: activeLogin(h) };
        assert.deepEqual(fenced(await h.recover({ readLive: async () => read })), { state: 'fenced', reason: `journal-verify-${name}`,
          message: recoveryMessage(`journal-verify-${name}`), accounts: ['a:account', 'b:account'] }, name);
        assert.deepEqual({ fence: h.store.getConfig('codex.recoveryFence'), rows: switchRows(h.db), active: activeLogin(h) }, before, name);
      } finally { close(h); }
    }
  });

  it('an unreadable target slot during a target-changed re-check keeps the fence and does not throw', async () => {
    // A slot-split fence (external live, attribution needed) and a target-changed fence (live on no head).
    for (const reason of ['target-changed', 'slot-split']) {
      const h = switchHarness();
      try {
        const fence = configFence(h, reason);
        breakSlot(h, 'b:account');
        codexWrites(h, observedDocument('b', 'b-other'));
        assert.deepEqual(fenced(await h.recover()), { state: 'fenced', reason, message: recoveryMessage(reason),
          accounts: ['a:account', 'b:account'] }, reason);
        assert.deepEqual(JSON.parse(h.store.getConfig('codex.recoveryFence')!), fence, reason);
        assert.deepEqual(switchRows(h.db).filter(({ steps_json }) => String(steps_json).includes('"fence"')), [], reason);
      } finally { close(h); }
    }
  });

  it('an unreadable target slot does not stop a target-changed fence or journal resolving on another slot head (C6-20 r2)', async () => {
    {
      const h = switchHarness();
      try {
        const fence = configFence(h, 'target-changed');
        breakSlot(h, 'b:account');
        codexWrites(h, h.a);
        assert.deepEqual(await h.recover(), { state: 'clear' });
        assert.deepEqual(lastRow(h), viaFence(fence, 'failed', 'target-changed'));
        assert.deepEqual(activeLogin(h), { account_id: 'a:account', set_by: 'adopt' });
        assert.equal(h.store.hasConfig('codex.recoveryFence'), false);
      } finally { close(h); }
    }
    {
      const h = switchHarness();
      try {
        const j = recoveryJournal(h);
        install(h, j);
        importActiveCodexSlot(observedDocument('b', 'b-new'), { store: h.store, keychain: h.keychain, now: () => 2 });
        h.store.setActiveLogin('openai-codex', 'a:account', 'import', 3);
        breakSlot(h, 'b:account');
        codexWrites(h, h.a);
        assert.deepEqual(await h.recover(), { state: 'clear' });
        assert.deepEqual(lastRow(h), viaJournal(j, 'failed', 'target-changed'));
        assert.deepEqual(activeLogin(h), { account_id: 'a:account', set_by: 'adopt' });
        assert.equal(onDisk(h).state, 'absent');
      } finally { close(h); }
    }
  });

  // ---- C6-20 review r3 ----
  it('an unreadable target slot does not clear recovery on another slot whose Keychain copy is missing or different', async () => {
    const serviceA = qlbKeychainService('openai-codex', 'a:account');
    const damage = {
      missing: (h: Harness) => h.keychain.deleteSync(serviceA, QLB_KEYCHAIN_ACCOUNT),
      corrupt: (h: Harness) => h.keychain.setSync(serviceA, QLB_KEYCHAIN_ACCOUNT, '{'),
      different: (h: Harness) => h.keychain.setSync(serviceA, QLB_KEYCHAIN_ACCOUNT, JSON.stringify(observedDocument('a', 'a-other'))),
    };
    for (const [name, damageA] of Object.entries(damage)) {
      // Fence: live equals A's SQLite head, but A's Keychain copy does not back it.
      {
        const h = switchHarness();
        try {
          const fence = configFence(h, 'target-changed');
          breakSlot(h, 'b:account');
          codexWrites(h, h.a);
          damageA(h);
          const active = activeLogin(h);
          assert.deepEqual(fenced(await h.recover()), { state: 'fenced', reason: 'target-changed', message: recoveryMessage('target-changed'),
            accounts: ['a:account', 'b:account'] }, `fence ${name}`);
          assert.deepEqual(JSON.parse(h.store.getConfig('codex.recoveryFence')!), fence, `fence ${name}`);
          assert.deepEqual(activeLogin(h), active, `fence ${name}`);
          assert.deepEqual(switchRows(h.db).filter(({ steps_json }) => String(steps_json).includes('"fence"')), [], `fence ${name}`);
        } finally { close(h); }
      }
      // Journal: the same, on an orphaned target-changed journal.
      {
        const h = switchHarness();
        try {
          const j = install(h);
          importActiveCodexSlot(observedDocument('b', 'b-new'), { store: h.store, keychain: h.keychain, now: () => 2 });
          h.store.setActiveLogin('openai-codex', 'a:account', 'import', 3);
          breakSlot(h, 'b:account');
          codexWrites(h, h.a);
          damageA(h);
          const active = activeLogin(h);
          assert.deepEqual(fenced(await h.recover()), { state: 'fenced', reason: 'target-changed', message: recoveryMessage('target-changed'),
            accounts: ['a:account', 'b:account'] }, `journal ${name}`);
          assert.deepEqual(unresolvedJournal(h), { attempt: j.attemptId, reason: 'target-changed', accounts: ['a:account', 'b:account'] }, `journal ${name}`);
          assert.deepEqual(activeLogin(h), active, `journal ${name}`);
          assert.deepEqual(switchRows(h.db), [], `journal ${name}`);
        } finally { close(h); }
      }
    }
  });

  it('a fence kept because slot B is unreadable still fences the live identity\'s managed slot (§3.1, C6-20 r3)', async () => {
    const h = switchHarness();
    try {
      importActiveCodexSlot(observedDocument('c', 'c0'), { store: h.store, keychain: h.keychain, now: () => 2 });
      h.store.setActiveLogin('openai-codex', 'a:account', 'import', 3);
      const fence = configFence(h, 'slot-split');
      breakSlot(h, 'b:account');
      codexWrites(h, observedDocument('c', 'c-live'));
      assert.deepEqual(fenced(await h.recover()), { state: 'fenced', reason: 'slot-split', message: recoveryMessage('slot-split'),
        accounts: ['a:account', 'b:account', 'c:account'] });
      assert.deepEqual(JSON.parse(h.store.getConfig('codex.recoveryFence')!), { ...fence, involvedAccounts: ['a:account', 'b:account', 'c:account'] });
      assert.deepEqual(await refresh(h, 'c:account'), refused('slot-split'));
      assert.deepEqual(switchRows(h.db).filter(({ steps_json }) => String(steps_json).includes('"fence"')), []);
    } finally { close(h); }
  });

  // ---- C6-20d: journal recovery with an unreadable slot-B Keychain item ----
  const damageB = {
    missing: (h: Harness) => h.keychain.deleteSync(qlbKeychainService('openai-codex', 'b:account'), QLB_KEYCHAIN_ACCOUNT),
    corrupt: (h: Harness) => breakSlot(h, 'b:account'),
  };

  it('journal recovery with an unreadable B Keychain item and a live external write fences slot-split and writes nothing else', async () => {
    for (const [name, damage] of Object.entries(damageB)) {
      const h = switchHarness();
      try {
        const j = install(h);
        codexWrites(h, observedDocument('a', 'a-external'));
        damage(h);
        const before = { active: activeLogin(h), a: h.store.getCodexSlot('a:account')?.fingerprint,
          b: h.store.getCodexSlot('b:account')?.fingerprint, live: readFileSync(h.authPath, 'utf8') };
        assert.deepEqual(fenced(await h.recover()), { state: 'fenced', reason: 'slot-split', message: recoveryMessage('slot-split'),
          accounts: ['a:account', 'b:account'] }, name);
        assert.deepEqual(unresolvedJournal(h), { attempt: j.attemptId, reason: 'slot-split', accounts: ['a:account', 'b:account'] }, name);
        assert.deepEqual(switchRows(h.db), [], name);
        assert.deepEqual({ active: activeLogin(h), a: h.store.getCodexSlot('a:account')?.fingerprint,
          b: h.store.getCodexSlot('b:account')?.fingerprint, live: readFileSync(h.authPath, 'utf8') }, before, name);
        assert.equal(scalarCount(h.db, "SELECT COUNT(*) AS count FROM lineage_log WHERE cause = 'adopt'"), 0, name);
        assert.deepEqual(await refresh(h, 'a:account'), refused('slot-split'), name);
      } finally { close(h); }
    }
  });

  it('journal recovery with an unreadable B also fences the live identity\'s managed slot (C6-20d)', async () => {
    const h = switchHarness();
    try {
      importActiveCodexSlot(observedDocument('c', 'c0'), { store: h.store, keychain: h.keychain, now: () => 2 });
      h.store.setActiveLogin('openai-codex', 'a:account', 'import', 3);
      const j = install(h);
      codexWrites(h, observedDocument('c', 'c-live'));
      breakSlot(h, 'b:account');
      assert.deepEqual(fenced(await h.recover()), { state: 'fenced', reason: 'slot-split', message: recoveryMessage('slot-split'),
        accounts: ['a:account', 'b:account', 'c:account'] });
      assert.deepEqual(unresolvedJournal(h), { attempt: j.attemptId, reason: 'slot-split', accounts: ['a:account', 'b:account', 'c:account'] });
      assert.deepEqual(await refresh(h, 'c:account'), refused('slot-split'));
      assert.deepEqual(switchRows(h.db), []);
    } finally { close(h); }
  });

  it('journal recovery with an unreadable B fences every account when the live login has no identity (C6-20d)', async () => {
    const h = switchHarness();
    try {
      importActiveCodexSlot(observedDocument('c', 'c0'), { store: h.store, keychain: h.keychain, now: () => 2 });
      h.store.setActiveLogin('openai-codex', 'a:account', 'import', 3);
      const j = install(h);
      const noIdentity = freshenDocument(1_700_100_000_000, 'no-identity');
      codexWrites(h, { ...noIdentity, tokens: { ...noIdentity.tokens, id_token: freshenJwt({}) } });
      breakSlot(h, 'b:account');
      assert.deepEqual(fenced(await h.recover()), { state: 'fenced', reason: 'slot-split', message: recoveryMessage('slot-split'), accounts: '*' });
      assert.deepEqual(unresolvedJournal(h), { attempt: j.attemptId, reason: 'slot-split', accounts: '*' });
      assert.deepEqual(await refresh(h, 'c:account'), refused('slot-split'));
      assert.deepEqual(switchRows(h.db), []);
    } finally { close(h); }
  });

  it('journal recovery with an unreadable B after a recorded adoption fences slot-split (C6-20d)', async () => {
    for (const [name, damage] of Object.entries(damageB)) {
      const h = switchHarness();
      try {
        const bPrime = observedDocument('b', 'b-rotated');
        const j = recoveryJournal(h);
        j.adoptingTarget = [codexFingerprint(bPrime)];
        await attributeForPhase({ assertHeld: () => undefined }, 'post', { store: h.store, keychain: h.keychain,
          slot: { accountId: 'b:account', document: h.b, fingerprint: codexFingerprint(h.b) }, activeSlotId: 'a:account',
          activeSetBy: 'adopt', live: bPrime, holderObservation: { aliveBefore: true, aliveAfter: false }, now: () => 3 });
        writeFileSync(h.authPath, JSON.stringify(h.b));
        install(h, j);
        damage(h);
        assert.deepEqual(fenced(await h.recover()), { state: 'fenced', reason: 'slot-split', message: recoveryMessage('slot-split'),
          accounts: ['a:account', 'b:account'] }, name);
        assert.deepEqual(unresolvedJournal(h), { attempt: j.attemptId, reason: 'slot-split', accounts: ['a:account', 'b:account'] }, name);
        assert.deepEqual(switchRows(h.db), [], name);
      } finally { close(h); }
    }
  });

  it('the journal is kept after a slot-split fence and recovery resolves once B is readable again (C6-20d)', async () => {
    const h = switchHarness();
    try {
      const j = install(h);
      const external = observedDocument('a', 'a-external');
      codexWrites(h, external);
      const stored = h.keychain.getSync(qlbKeychainService('openai-codex', 'b:account'), QLB_KEYCHAIN_ACCOUNT)!;
      breakSlot(h, 'b:account');
      assert.equal((await h.recover()).state, 'fenced');
      // A second check while B is still unreadable keeps the journal and the same fence.
      assert.deepEqual(fenced(await h.recover()), { state: 'fenced', reason: 'slot-split', message: recoveryMessage('slot-split'),
        accounts: ['a:account', 'b:account'] });
      assert.equal(onDisk(h).state, 'ok');
      // Re-adding B (its Keychain copy backs its DB head again) lets recovery finish.
      h.keychain.setSync(qlbKeychainService('openai-codex', 'b:account'), QLB_KEYCHAIN_ACCOUNT, stored);
      assert.deepEqual(await h.recover(), { state: 'clear' });
      assert.equal(onDisk(h).state, 'absent');
      assert.equal(switchRows(h.db).length, 1);
      assert.equal((lastRow(h) as { from_account: string }).from_account, j.from);
    } finally { close(h); }
  });

  it('a transient Keychain error on B during journal recovery propagates and fences nothing (C6-20d)', async () => {
    const failures: Record<string, () => Error> = {
      timeout: () => Object.assign(new Error('security find-generic-password timed out after 10s'), { code: 'ETIMEDOUT' }),
      'access denied': () => new Error('keychain get failed: User interaction is not allowed.'),
    };
    for (const [label, failure] of Object.entries(failures)) {
      const h = switchHarness();
      try {
        const j = install(h);
        codexWrites(h, observedDocument('a', 'a-external'));
        const slots = { ...h.slots, readSlot: (id: string, opts?: unknown) => {
          if (id === 'b:account') throw failure();
          return (h.slots.readSlot as (id: string, opts?: unknown) => unknown)(id, opts);
        } };
        await assert.rejects(h.recover({ slots: slots as never }), (error: Error) => error.message === failure().message, label);
        assert.deepEqual(unresolvedJournal(h), { attempt: j.attemptId, reason: undefined, accounts: undefined }, label);
        assert.equal(h.store.getConfig('codex.recoveryFence'), null, label);
        assert.deepEqual(switchRows(h.db), [], label);
      } finally { close(h); }
    }
  });

  it('a target-changed journal with an unreadable B is unchanged by C6-20d', async () => {
    const h = switchHarness();
    try {
      const j = install(h);
      importActiveCodexSlot(observedDocument('b', 'b-new'), { store: h.store, keychain: h.keychain, now: () => 2 });
      h.store.setActiveLogin('openai-codex', 'a:account', 'import', 3);
      breakSlot(h, 'b:account');
      codexWrites(h, h.a);
      assert.deepEqual(await h.recover(), { state: 'clear' });
      assert.deepEqual(lastRow(h), viaJournal(j, 'failed', 'target-changed'));
      assert.equal(onDisk(h).state, 'absent');
    } finally { close(h); }
  });

  const repairSlot = (h: Harness, slotId: string) => repairCodexSlot(slotId, { dbPath: h.store.dbPath, keychain: h.keychain,
    readLive: () => readCodexAuthStable(h.authPath, { intervalMs: 0 }), withLocks: (_slotId, fn) => fn(() => undefined), now: () => 9 });
  const missingB = (h: Harness) => h.keychain.deleteSync(qlbKeychainService('openai-codex', 'b:account'), QLB_KEYCHAIN_ACCOUNT);
  const splitFence = (accounts: string[]) => ({ state: 'fenced', reason: 'slot-split', message: recoveryMessage('slot-split'), accounts });

  const journalSplit = async (h: Harness) => {
    const j = install(h);
    codexWrites(h, observedDocument('a', 'a-external'));
    missingB(h);
    assert.deepEqual(fenced(await h.recover()), splitFence(['a:account', 'b:account']));
    return j;
  };

  it('a journal slot-split on a missing B clears after repair from B at its head: the journal resolves ok (T15 row 1)', async () => {
    const h = switchHarness();
    try {
      const j = await journalSplit(h);
      codexWrites(h, h.b);
      assert.deepEqual(await repairSlot(h, 'b:account'), { ok: true });
      assert.deepEqual(await h.recover(), { state: 'clear' });
      assert.deepEqual(lastRow(h), viaJournal(j, 'ok', null, j.publishedAt, j.target.fingerprint, j.watchedAuth ?? null));
      assert.deepEqual(codexRecoveryFenceState(journalDir(h), h.store), { state: 'none' });
    } finally { close(h); }
  });

  it('a journal slot-split on a missing B clears after repair from a later B login: target-changed, resolved (T15 row 2)', async () => {
    const h = switchHarness();
    try {
      const j = await journalSplit(h);
      const bLater = observedDocument('b', 'b-later');
      codexWrites(h, bLater);
      assert.deepEqual(await repairSlot(h, 'b:account'), { ok: true });
      assert.deepEqual(await h.recover(), { state: 'clear' });
      assert.deepEqual(lastRow(h), viaJournal(j, 'failed', 'target-changed'));
      assert.deepEqual(codexRecoveryFenceState(journalDir(h), h.store), { state: 'none' });
    } finally { close(h); }
  });

  it('a watch fence slot-split on a missing B clears after repair from B at its head (T15 row 3)', async () => {
    const h = switchHarness();
    try {
      const switchId = h.store.recordSwitch({ ts: 1_700_000_000_400, provider: 'openai-codex', fromAccount: 'a:account', toAccount: 'b:account',
        trigger: 'manual', outcome: 'ok', detail: null, stepsJson: JSON.stringify({ attempt: 'watched-switch', via: 'switch' }),
        openSessionsJson: '[]', publishedAt: 1_700_000_000_500, committedAt: 1_700_000_000_600 });
      h.store.setRecoveryFence({ v: 1, switchId, attempt: 'watch-fence', from: 'a:account', to: 'b:account', publishedAt: 1_700_000_000_500,
        reason: 'slot-split', involvedAccounts: ['a:account', 'b:account'], since: 7 });
      codexWrites(h, h.b);
      missingB(h);
      assert.deepEqual(fenced(await h.recover()), splitFence(['a:account', 'b:account']));
      assert.deepEqual(await repairSlot(h, 'b:account'), { ok: true });
      assert.deepEqual(await h.recover(), { state: 'clear' });
      assert.equal(h.store.hasConfig('codex.recoveryFence'), false);
      assert.deepEqual(codexRecoveryFenceState(journalDir(h), h.store), { state: 'none' });
    } finally { close(h); }
  });

  it('with Codex on another account, repair refuses live-not-slot; after codex login as B, repair, and codex login back, the fence clears (T15 row 4)', async () => {
    const h = switchHarness();
    try {
      await journalSplit(h);
      assert.deepEqual(await repairSlot(h, 'b:account'), { ok: false, refusal: 'live-not-slot' });
      codexWrites(h, observedDocument('b', 'b-login'));
      assert.deepEqual(await repairSlot(h, 'b:account'), { ok: true });
      codexWrites(h, observedDocument('a', 'a-again'));
      assert.deepEqual(await h.recover(), { state: 'clear' });
      assert.deepEqual(codexRecoveryFenceState(journalDir(h), h.store), { state: 'none' });
    } finally { close(h); }
  });

  it('a split foreign slot C whose item is diverged is not repaired: repair refuses slot-diverged and leaves the item (T15 row 5)', async () => {
    const h = switchHarness();
    try {
      importActiveCodexSlot(observedDocument('c', 'c0'), { store: h.store, keychain: h.keychain, now: () => 2 });
      h.store.setActiveLogin('openai-codex', 'a:account', 'import', 3);
      install(h);
      const cService = qlbKeychainService('openai-codex', 'c:account');
      h.keychain.setSync(cService, QLB_KEYCHAIN_ACCOUNT, JSON.stringify(observedDocument('c', 'c-killed')));
      writeFileSync(h.authPath, JSON.stringify(observedDocument('c', 'c-live')));
      assert.deepEqual(fenced(await h.recover()), splitFence(['a:account', 'b:account', 'c:account']));
      const before = h.keychain.getSync(cService, QLB_KEYCHAIN_ACCOUNT);
      assert.deepEqual(await repairSlot(h, 'c:account'), { ok: false, refusal: 'slot-diverged' });
      assert.equal(h.keychain.getSync(cService, QLB_KEYCHAIN_ACCOUNT), before);
    } finally { close(h); }
  });
});

describe('Codex watch tick — C6-21', () => {
  type Harness = ReturnType<typeof switchHarness>;
  const close = (h: Harness) => { h.store.close(); rmSync(h.root, { recursive: true, force: true }); };
  const holderOfA: CodexProcess = { pid: 4401, lstart: 'Mon Nov 13 10:00:00 2023', host: 'codex' };
  /** Commit a real A→B switch and return its watch as C6-22's join will supply it. */
  const committedWatch = async (h: Harness, trigger = 'manual', list: () => Promise<CodexProcess[]> = async () => []): Promise<CodexWatch> => {
    // An automatic switch needs the S15 receipt and an open Stage 2 run.
    if (trigger !== 'manual') { h.store.setConfig('codex.l13VerifiedAt', '1'); openStage2(h.store); }
    assert.equal((await h.runWith({ list }, { target: 'b:account', trigger })).outcome, 'ok');
    const row = h.db.prepare(`SELECT w.switch_id, w.outgoing, w.target, w.until, s.trigger, json_extract(s.steps_json, '$.attempt') AS attempt,
      s.published_at, s.open_sessions_json FROM codex_watch w JOIN switch_log s ON s.id = w.switch_id`).get() as {
      switch_id: number; outgoing: string; target: string; until: number; trigger: string; attempt: string; published_at: number; open_sessions_json: string;
    };
    return { switchId: row.switch_id, outgoing: row.outgoing, target: row.target, trigger: row.trigger, attempt: row.attempt,
      publishedAt: row.published_at, until: row.until,
      openSessions: (JSON.parse(row.open_sessions_json) as CodexProcess[]).map(({ pid, lstart, host }) => ({ pid, lstart, host })) };
  };
  /** One tick at `publishedAt + offsetMs`. */
  const tick = (h: Harness, watch: CodexWatch, offsetMs: number, overrides: Partial<CodexSwitchDeps> = {}) => codexWatchTick(h.deps({
    authPath: h.authPath, dbPath: h.store.dbPath, journalDir: join(h.root, 'journal'),
    authLockOptions: { home: h.root, timeoutMs: 50, retryMinMs: 1, retryJitterMs: 1 }, keychain: h.keychain, slots: h.slots as never,
    list: async () => [], readLive: () => readCodexAuthStableWithStat(h.authPath, { delayMs: 0 }), now: () => watch.publishedAt + offsetMs,
    attempt: 'watch-tick', journalOwner: { pid: process.pid, lstart: 'fixture-owner' }, ...overrides }), watch);
  const rows = (h: Harness) => switchRows(h.db);
  const lastRow = (h: Harness) => rows(h).at(-1);
  const watchRows = (h: Harness) => scalarCount(h.db, 'SELECT COUNT(*) AS count FROM codex_watch');
  const activeLogin = (h: Harness) => ({ ...(h.db.prepare("SELECT account_id, set_by FROM active_login WHERE provider = 'openai-codex'").get() as object) });
  const slotFps = (h: Harness, id: string) => ({ db: h.store.getCodexSlot(id)?.fingerprint, keychain: h.slots.readSlot(id).fingerprint });
  const fence = (h: Harness) => { const raw = h.store.getConfig('codex.recoveryFence'); return raw === null ? null : JSON.parse(raw) as Record<string, unknown>; };
  const viaWatch = (watch: CodexWatch, outcome: string, detail: string | null, publishedAt: number | null, via = 'watch') => ({
    provider: 'openai-codex', from_account: watch.outgoing, to_account: watch.target, trigger: watch.trigger, outcome, detail,
    steps_json: JSON.stringify({ attempt: watch.attempt, via }), published_at: publishedAt,
  });
  const splitSlot = (h: Harness, id: string, refresh: string) => {
    const [user] = id.split(':');
    h.keychain.setSync(qlbKeychainService('openai-codex', id), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(observedDocument(user!, refresh)));
  };

  it('a watch revert or stop row records null', async () => {
    const publishedFps = (h: Harness) => withL13Transaction(h.store.dbPath, join(h.root, 'journal'), () => undefined,
      (tx) => tx.evidence(0).switches.map((row) => ({ outcome: row.outcome, publishedFp: row.publishedFp, adoptedExternal: row.adoptedExternal })));
    for (const [label, written, verdict] of [
      ['revert', observedDocument('a', 'a-prime'), { state: 'reverted' }],
      ['stop', observedDocument('z', 'z-live'), { state: 'stopped', reason: 'unknown-live-identity' }],
    ] as const) {
      const h = switchHarness();
      try {
        const watch = await committedWatch(h);
        codexWrites(h, written);
        assert.deepEqual(await tick(h, watch, 30_000), verdict, label);
        assert.deepEqual(publishedFps(h), [{ outcome: 'ok', publishedFp: codexFingerprint(h.b), adoptedExternal: false },
          { outcome: label === 'revert' ? 'reverted-by-codex' : 'failed', publishedFp: null, adoptedExternal: false }], label);
      } finally { close(h); }
    }
  });

  it('A′ at +30 s ⇒ reverted-by-codex row with the switch\'s trigger, slot A holds A′, active A, no dead mark, no relogin row', async () => {
    const h = switchHarness();
    try {
      // An auto switch with one Codex session that held A before the publish (aliveBefore from the switch row).
      const watch = await committedWatch(h, 'auto', async () => [holderOfA]);
      assert.equal(watch.trigger, 'auto');
      const aPrime = observedDocument('a', 'a-prime');
      codexWrites(h, aPrime);
      assert.deepEqual(await tick(h, watch, 30_000, { list: async () => [holderOfA] }), { state: 'reverted' });
      assert.equal(rows(h).length, 2);
      assert.deepEqual(lastRow(h), viaWatch(watch, 'reverted-by-codex', null, null));
      assert.deepEqual(slotFps(h, 'a:account'), { db: codexFingerprint(aPrime), keychain: codexFingerprint(aPrime) });
      assert.deepEqual(slotFps(h, 'b:account'), { db: codexFingerprint(h.b), keychain: codexFingerprint(h.b) });
      assert.equal(readFileSync(h.authPath, 'utf8'), JSON.stringify(aPrime));
      assert.deepEqual(activeLogin(h), { account_id: 'a:account', set_by: 'adopt' });
      assert.equal(scalarCount(h.db, 'SELECT COUNT(*) AS count FROM codex_slots WHERE dead != 0'), 0);
      assert.equal(scalarCount(h.db, "SELECT COUNT(*) AS count FROM relogin_events WHERE provider = 'openai-codex'"), 0);
      assert.equal(watchRows(h), 0);
    } finally { close(h); }
  });

  it('a manual B→A committed during an A→B watch ⇒ the watcher stops without logging reverted-by-codex', async () => {
    const h = switchHarness();
    try {
      const watch = await committedWatch(h);
      const back = await h.runWith({ attempt: 'switch-back' }, { target: 'a:account', trigger: 'manual' });
      assert.equal(back.outcome, 'ok');
      // auth.json now holds A, which the A→B watch alone would read as a reversion.
      assert.equal(codexIdentity(JSON.parse(readFileSync(h.authPath, 'utf8')) as CodexAuthDocument), 'a:account');
      const before = rows(h);
      assert.deepEqual(await tick(h, watch, 30_000), { state: 'stopped', reason: 'superseded' });
      assert.deepEqual(rows(h), before);
      assert.equal(scalarCount(h.db, "SELECT COUNT(*) AS count FROM switch_log WHERE outcome = 'reverted-by-codex'"), 0);
      assert.deepEqual(activeLogin(h), { account_id: 'a:account', set_by: 'manual' });
    } finally { close(h); }
  });

  it('a later switch whose orphaned journal the tick\'s own recovery commits supersedes the watch without logging reverted-by-codex', async () => {
    const h = switchHarness();
    try {
      const watch = await committedWatch(h);
      // A B→A attempt was killed after its rename: auth.json holds A and only its journal records it.
      const later = recoveryJournal(h, 'later-attempt');
      writeFileSync(h.authPath, JSON.stringify(h.a));
      writeCodexSwitchJournal({ ...later, from: 'b:account', to: 'a:account',
        target: { identity: { chatgpt_user_id: 'a', account_id: 'account' }, fingerprint: codexFingerprint(h.a) }, publishedAt: watch.publishedAt + 10_000 },
      { journalDir: join(h.root, 'journal') });
      assert.deepEqual(await tick(h, watch, 30_000), { state: 'stopped', reason: 'superseded' });
      assert.equal((lastRow(h) as { outcome: string }).outcome, 'ok');
      assert.equal(scalarCount(h.db, "SELECT COUNT(*) AS count FROM switch_log WHERE outcome = 'reverted-by-codex'"), 0);
    } finally { close(h); }
  });

  it('a refused or noop row during the watch does not stop it', async () => {
    const h = switchHarness();
    try {
      const watch = await committedWatch(h);
      assert.equal((await h.runWith({ attempt: 'refused-attempt', cswapProcesses: () => [{ pid: 1 }] })).outcome, 'refused');
      assert.equal((await h.runWith({ attempt: 'noop-attempt' })).outcome, 'noop');
      const before = rows(h);
      assert.deepEqual(before.slice(1).map((row) => [row.outcome, row.published_at]), [['refused', null], ['noop', null]]);
      assert.deepEqual(await tick(h, watch, 30_000), { state: 'quiet' });
      assert.deepEqual(rows(h), before);
      assert.equal(scalarCount(h.db, `SELECT COUNT(*) AS count FROM codex_watch WHERE switch_id = ${watch.switchId}`), 1);
    } finally { close(h); }
  });

  it('a missing or corrupt slot-B Keychain item when live equals B\'s recorded head fences {A, B}, writes no row and keeps the watch (C6-21b)', async () => {
    const service = qlbKeychainService('openai-codex', 'b:account');
    const damage = {
      missing: (h: Harness) => h.keychain.deleteSync(service, QLB_KEYCHAIN_ACCOUNT),
      corrupt: (h: Harness) => h.keychain.setSync(service, QLB_KEYCHAIN_ACCOUNT, '{not json'),
    };
    for (const [label, apply] of Object.entries(damage)) {
      const h = switchHarness();
      try {
        const watch = await committedWatch(h);
        const before = { rows: rows(h), active: activeLogin(h) };
        apply(h);
        assert.deepEqual(await tick(h, watch, 30_000), { state: 'unresolved', reason: 'slot-split' }, label);
        assert.deepEqual(fence(h), { v: 1, switchId: watch.switchId, attempt: watch.attempt, from: 'a:account', to: 'b:account',
          publishedAt: watch.publishedAt, reason: 'slot-split', involvedAccounts: ['a:account', 'b:account'], since: watch.publishedAt + 30_000 }, label);
        assert.deepEqual({ rows: rows(h), active: activeLogin(h) }, before, label);
        assert.equal(watchRows(h), 1, `${label}: the watch is kept`);
        h.keychain.setSync(service, QLB_KEYCHAIN_ACCOUNT, JSON.stringify(h.b));
        assert.deepEqual(await refresh(h, 'b:account'), { code: 3, posts: 0, writes: 0, errors: [recoveryMessage('slot-split')] }, label);
      } finally { close(h); }
    }
  });

  it('a valid but non-head slot-B Keychain document fences {A, B}, writes no row and keeps the watch (C6-21b r1)', async () => {
    const service = qlbKeychainService('openai-codex', 'b:account');
    const mismatches = {
      'another B version': observedDocument('b', 'b-other-version'),
      'another account': observedDocument('c', 'c-other-account'),
    };
    for (const [label, document] of Object.entries(mismatches)) {
      const h = switchHarness();
      try {
        const watch = await committedWatch(h);
        const before = { rows: rows(h), active: activeLogin(h) };
        h.keychain.setSync(service, QLB_KEYCHAIN_ACCOUNT, JSON.stringify(document));
        assert.deepEqual(await tick(h, watch, 30_000), { state: 'unresolved', reason: 'slot-split' }, label);
        assert.deepEqual(fence(h), { v: 1, switchId: watch.switchId, attempt: watch.attempt, from: 'a:account', to: 'b:account',
          publishedAt: watch.publishedAt, reason: 'slot-split', involvedAccounts: ['a:account', 'b:account'], since: watch.publishedAt + 30_000 }, label);
        assert.deepEqual({ rows: rows(h), active: activeLogin(h) }, before, label);
        assert.equal(watchRows(h), 1, `${label}: the watch is kept`);
      } finally { close(h); }
    }
  });

  it('a slot-B split fence remains until B\'s Keychain copy matches its recorded head (C6-21b r2)', async () => {
    const h = switchHarness();
    try {
      const watch = await committedWatch(h);
      splitSlot(h, 'b:account', 'b-killed');
      assert.deepEqual(await tick(h, watch, 1_000), { state: 'unresolved', reason: 'slot-split' });
      const beforeRetry = rows(h);
      assert.deepEqual(await tick(h, watch, 5_000), { state: 'fenced' });
      assert.deepEqual(fence(h), { v: 1, switchId: watch.switchId, attempt: watch.attempt, from: 'a:account', to: 'b:account',
        publishedAt: watch.publishedAt, reason: 'slot-split', involvedAccounts: ['a:account', 'b:account'], since: watch.publishedAt + 1_000 });
      assert.deepEqual(rows(h), beforeRetry, 'the unresolved fence writes no effect row');
      assert.equal(watchRows(h), 1, 'the watch remains while B is split');
      h.keychain.setSync(qlbKeychainService('openai-codex', 'b:account'), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(h.b));
      assert.deepEqual(await tick(h, watch, 30_000), { state: 'quiet' });
      assert.deepEqual(lastRow(h), viaWatch(watch, 'ok', null, watch.publishedAt, 'fence'));
      assert.equal(fence(h), null);
      // An ok resolution before until keeps the watch open for its at-until check (owner decision 2026-11-22).
      assert.equal(watchRows(h), 1);
    } finally { close(h); }
  });

  it('an external reversion with a split B fences instead of logging reverted-by-codex (C6-21b r3a)', async () => {
    const splitB = {
      'a non-head B': () => observedDocument('b', 'b-non-head'),
      'a wrong-identity B': () => {
        const document = observedDocument('b', 'b-wrong-identity');
        return { ...document, tokens: { ...document.tokens!, id_token: freshenJwt({ 'https://api.openai.com/auth': { chatgpt_user_id: 'c', chatgpt_account_id: 'account' } }) } };
      },
    };
    for (const [label, makeDocument] of Object.entries(splitB)) {
      const h = switchHarness();
      try {
        const watch = await committedWatch(h);
        h.keychain.setSync(qlbKeychainService('openai-codex', 'b:account'), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(makeDocument()));
        codexWrites(h, h.a);
        assert.deepEqual(await tick(h, watch, 30_000), { state: 'unresolved', reason: 'slot-split' }, label);
        assert.equal((fence(h) as { reason: string }).reason, 'slot-split', label);
        assert.equal(scalarCount(h.db, "SELECT COUNT(*) AS count FROM switch_log WHERE outcome IN ('ok', 'reverted-by-codex')"), 1, label);
        assert.equal(watchRows(h), 1, `${label}: the watch is kept`);
      } finally { close(h); }
    }
  });

  it('an existing slot-split fence remains while an external reversion leaves B split (C6-21b r3a)', async () => {
    const service = qlbKeychainService('openai-codex', 'b:account');
    const damage = {
      'a non-head B': (h: Harness) => splitSlot(h, 'b:account', 'b-non-head'),
      'a missing B': (h: Harness) => h.keychain.deleteSync(service, QLB_KEYCHAIN_ACCOUNT),
      'a corrupt B': (h: Harness) => h.keychain.setSync(service, QLB_KEYCHAIN_ACCOUNT, '{not json'),
    };
    for (const [label, apply] of Object.entries(damage)) {
      const h = switchHarness();
      try {
        const watch = await committedWatch(h);
        apply(h);
        assert.deepEqual(await tick(h, watch, 1_000), { state: 'unresolved', reason: 'slot-split' }, `${label}: creates the fence`);
        const before = rows(h);
        codexWrites(h, h.a);
        assert.deepEqual(await tick(h, watch, 5_000), { state: 'fenced' }, label);
        assert.equal((fence(h) as { reason: string }).reason, 'slot-split', label);
        assert.deepEqual(rows(h), before, `${label}: no fence-resolution row`);
        assert.equal(watchRows(h), 1, `${label}: the watch is kept`);
      } finally { close(h); }
    }
  });

  it('an external adopt-crash state repairs B instead of fencing it (C6-21b r2)', async () => {
    const h = switchHarness();
    try {
      const watch = await committedWatch(h);
      const bPrime = observedDocument('b', 'b-adopt-crash');
      const service = qlbKeychainService('openai-codex', 'b:account');
      // An adopt crashed after preserving B's predecessor and replacing its Keychain bytes, before its SQLite commit.
      h.keychain.setSync(`${service}:prev`, QLB_KEYCHAIN_ACCOUNT, JSON.stringify(h.b));
      h.keychain.setSync(service, QLB_KEYCHAIN_ACCOUNT, JSON.stringify(bPrime));
      codexWrites(h, bPrime);
      assert.deepEqual(await tick(h, watch, 30_000), { state: 'quiet' });
      assert.deepEqual(slotFps(h, 'b:account'), { db: codexFingerprint(bPrime), keychain: codexFingerprint(bPrime) });
      assert.equal(fence(h), null);
      assert.equal(scalarCount(h.db, "SELECT COUNT(*) AS count FROM lineage_log WHERE cause = 'adopt' AND account_id = 'b:account'"), 1);
    } finally { close(h); }
  });

  it('a same-refresh slot-B document with another identity fences the watch (C6-21b r2)', async () => {
    const h = switchHarness();
    try {
      const watch = await committedWatch(h);
      const otherIdentity = { ...h.b, tokens: { ...h.b.tokens!, id_token: freshenJwt({ 'https://api.openai.com/auth': { chatgpt_user_id: 'c', chatgpt_account_id: 'account' } }) } };
      h.keychain.setSync(qlbKeychainService('openai-codex', 'b:account'), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(otherIdentity));
      assert.deepEqual(await tick(h, watch, 30_000), { state: 'unresolved', reason: 'slot-split' });
      assert.equal((fence(h) as { reason: string }).reason, 'slot-split');
      assert.equal(watchRows(h), 1);
    } finally { close(h); }
  });

  it('a quiet B continues with no row', async () => {
    const h = switchHarness();
    try {
      const watch = await committedWatch(h);
      const watchRow = () => ({ ...(h.db.prepare('SELECT * FROM codex_watch WHERE switch_id = ?').get(watch.switchId) as object) });
      const before = { rows: rows(h), watch: watchRow(), active: activeLogin(h) };
      for (const offset of [1_000, 5_000, 30_000]) assert.deepEqual(await tick(h, watch, offset), { state: 'quiet' }, String(offset));
      assert.deepEqual({ rows: rows(h), watch: watchRow(), active: activeLogin(h) }, before);
      assert.equal(fence(h), null);
    } finally { close(h); }
  });

  it('a rotated B is adopted into slot B with no switch row', async () => {
    const h = switchHarness();
    try {
      const watch = await committedWatch(h);
      const before = rows(h);
      const bPrime = observedDocument('b', 'b-rotated');
      codexWrites(h, bPrime);
      assert.deepEqual(await tick(h, watch, 5_000), { state: 'quiet' });
      assert.deepEqual(slotFps(h, 'b:account'), { db: codexFingerprint(bPrime), keychain: codexFingerprint(bPrime) });
      assert.equal(scalarCount(h.db, "SELECT COUNT(*) AS count FROM lineage_log WHERE cause = 'adopt' AND account_id = 'b:account'"), 1);
      assert.deepEqual(rows(h), before);
      assert.equal((activeLogin(h) as { account_id: string }).account_id, 'b:account');
      assert.equal(watchRows(h), 1);
      // The adopted head is now settled on target.
      assert.deepEqual(await tick(h, watch, 30_000), { state: 'quiet' });
      assert.deepEqual(rows(h), before);
    } finally { close(h); }
  });

  it('an unresolved tick at +5 s writes the fence and a resolvable state at +30 s clears it through the tick\'s own locked recovery, writing exactly one effect row', async () => {
    const h = switchHarness();
    try {
      const watch = await committedWatch(h);
      // A killed adopt left slot B's Keychain on other bytes than its SQLite row; Codex then rotated B.
      splitSlot(h, 'b:account', 'b-killed');
      codexWrites(h, observedDocument('b', 'b-rotated'));
      assert.deepEqual(await tick(h, watch, 5_000), { state: 'unresolved', reason: 'slot-split' });
      assert.deepEqual(fence(h), { v: 1, switchId: watch.switchId, attempt: watch.attempt, from: 'a:account', to: 'b:account',
        publishedAt: watch.publishedAt, reason: 'slot-split', involvedAccounts: ['a:account', 'b:account'], since: watch.publishedAt + 5_000 });
      assert.equal(watchRows(h), 1, 'the row is kept');
      assert.equal(rows(h).length, 1);
      // The fence refuses the next switch, writing no row.
      assert.deepEqual(await h.run(), { outcome: 'refused', reason: 'slot-split', message: recoveryMessage('slot-split'), from: 'b:account' });
      assert.equal(rows(h).length, 1);

      // The user logs in to B and imports it.
      const bLogin = observedDocument('b', 'b-login');
      codexWrites(h, bLogin);
      importActiveCodexSlot(bLogin, { store: h.store, keychain: h.keychain, now: () => watch.publishedAt + 20_000 });
      const switchLock = codexLockPaths(h.store.dbPath, '').switch;
      const reads: boolean[] = [];
      const result = await tick(h, watch, 30_000, { readLive: async () => {
        reads.push(existsSync(switchLock));
        return readCodexAuthStableWithStat(h.authPath, { delayMs: 0 });
      } });
      assert.deepEqual(result, { state: 'quiet' });
      // The tick's recovery reads once under the lock; the ok resolution is before until, so the
      // watch stays open (owner decision 2026-11-22) and the tick observes it once more, still locked.
      assert.deepEqual(reads, [true, true]);
      assert.equal(rows(h).length, 2, 'the switch and one effect row');
      assert.deepEqual(lastRow(h), viaWatch(watch, 'ok', null, watch.publishedAt, 'fence'));
      assert.equal(fence(h), null);
      assert.equal(watchRows(h), 1);
      assert.deepEqual(codexRecoveryFenceState(join(h.root, 'journal'), h.store), { state: 'none' });
    } finally { close(h); }
  });

  it('a split third slot C in the watch fences C and codex refresh of C is refused', async () => {
    const h = switchHarness();
    try {
      importActiveCodexSlot(observedDocument('c', 'c0'), { store: h.store, keychain: h.keychain, now: () => 2 });
      h.store.setActiveLogin('openai-codex', 'a:account', 'import', 3);
      const watch = await committedWatch(h);
      splitSlot(h, 'c:account', 'c-killed');
      codexWrites(h, observedDocument('c', 'c-live'));
      assert.deepEqual(await tick(h, watch, 30_000), { state: 'unresolved', reason: 'slot-split' });
      assert.deepEqual((fence(h) as { involvedAccounts: string[] }).involvedAccounts, ['a:account', 'b:account', 'c:account']);
      assert.equal(rows(h).length, 1);
      assert.deepEqual(await refresh(h, 'c:account'), { code: 3, posts: 0, writes: 0, errors: [recoveryMessage('slot-split')] });
    } finally { close(h); }
  });

  it('a tick takes the switch lock once (no re-entry)', async () => {
    const h = switchHarness();
    try {
      const watch = await committedWatch(h);
      // A later attempt killed before its rename: the tick's recovery reads and commits it (not published),
      // then the tick reads again — both under the one switch lock it took.
      const later = recoveryJournal(h, 'later-not-landed');
      writeCodexSwitchJournal({ ...later, from: 'b:account', to: 'a:account',
        target: { identity: { chatgpt_user_id: 'a', account_id: 'account' }, fingerprint: codexFingerprint(h.a) } }, { journalDir: join(h.root, 'journal') });
      const switchLock = codexLockPaths(h.store.dbPath, '').switch;
      const owners: string[][] = [];
      const started = Date.now();
      const result = await tick(h, watch, 30_000, { readLive: async () => {
        owners.push(readdirSync(switchLock).filter((entry) => entry.startsWith('.qlb-owner-')));
        return readCodexAuthStableWithStat(h.authPath, { delayMs: 0 });
      } });
      // A second acquisition would wait out the 10 s switch-lock timeout.
      assert.ok(Date.now() - started < 5_000);
      assert.deepEqual(result, { state: 'quiet' });
      assert.equal((lastRow(h) as { detail: string }).detail, 'not-published');
      assert.equal(owners.length, 2, 'recovery read + tick read');
      assert.equal(owners[0]!.length, 1);
      assert.deepEqual(owners[1], owners[0], 'one owner token: one acquisition');
      assert.equal(existsSync(switchLock), false, 'released after the tick');
    } finally { close(h); }
  });

  it('a missing auth.json during the watch stops it with logged-out and writes no row', async () => {
    const h = switchHarness();
    try {
      const watch = await committedWatch(h);
      const before = { rows: rows(h), active: activeLogin(h), observations: scalarCount(h.db, 'SELECT COUNT(*) AS count FROM codex_live_observations') };
      rmSync(h.authPath);
      assert.deepEqual(await tick(h, watch, 30_000), { state: 'stopped', reason: 'logged-out' });
      assert.deepEqual({ rows: rows(h), active: activeLogin(h), observations: scalarCount(h.db, 'SELECT COUNT(*) AS count FROM codex_live_observations') }, before);
      assert.equal(watchRows(h), 0, 'row deleted');
      assert.equal(fence(h), null, 'no fence');
    } finally { close(h); }
  });

  it('a crash between the watch adopt and the revert commit is finished by the next tick', async () => {
    const h = switchHarness();
    try {
      const watch = await committedWatch(h, 'manual', async () => [holderOfA]);
      const aPrime = observedDocument('a', 'a-crash');
      codexWrites(h, aPrime);
      const crashAt = (checkpoint: string) => { if (checkpoint === 'watch-before-revert-commit') throw new Error('fixture crash'); };
      await assert.rejects(tick(h, watch, 5_000, { crashAt }), /fixture crash/);
      // The adopt landed; the revert row and the watch delete did not.
      assert.deepEqual(slotFps(h, 'a:account'), { db: codexFingerprint(aPrime), keychain: codexFingerprint(aPrime) });
      assert.equal(rows(h).length, 1);
      assert.equal(watchRows(h), 1);
      assert.deepEqual(await tick(h, watch, 30_000), { state: 'reverted' });
      assert.equal(rows(h).length, 2);
      assert.deepEqual(lastRow(h), viaWatch(watch, 'reverted-by-codex', null, null));
      assert.equal(scalarCount(h.db, "SELECT COUNT(*) AS count FROM lineage_log WHERE cause = 'adopt' AND account_id = 'a:account'"), 1);
      assert.deepEqual(activeLogin(h), { account_id: 'a:account', set_by: 'adopt' });
      assert.equal(watchRows(h), 0);
    } finally { close(h); }
  });

  it('an overdue watch (now ≥ until + 60 s) ends on one final observation: a write-back is reverted, its own fence unresolved (U5)', async () => {
    for (const fenced of [false, true]) {
      const h = switchHarness();
      try {
        const watch = await committedWatch(h);
        if (fenced) {
          splitSlot(h, 'b:account', 'b-killed');
          codexWrites(h, observedDocument('b', 'b-rotated'));
          assert.deepEqual(await tick(h, watch, 5_000), { state: 'unresolved', reason: 'slot-split' });
        }
        const storedFence = fence(h);
        codexWrites(h, observedDocument('a', 'a-late'));
        const before = rows(h);
        const overdue = watch.until - watch.publishedAt + 60_000;
        if (fenced) {
          assert.deepEqual(await tick(h, watch, overdue), { state: 'stopped', reason: 'unresolved' });
          assert.deepEqual(rows(h), before, 'no revert is attributed under the fence');
          assert.deepEqual(fence(h), storedFence, 'a fence is cleared only by recovery');
        } else {
          assert.deepEqual(await tick(h, watch, overdue), { state: 'reverted' });
          assert.deepEqual(lastRow(h), viaWatch(watch, 'reverted-by-codex', null, null));
          assert.equal(watchRows(h), 0);
        }
      } finally { close(h); }
    }
    // Control: one millisecond earlier the tick still attributes the reversion.
    const h = switchHarness();
    try {
      const watch = await committedWatch(h);
      codexWrites(h, observedDocument('a', 'a-late'));
      assert.deepEqual(await tick(h, watch, watch.until - watch.publishedAt + 59_999), { state: 'reverted' });
    } finally { close(h); }
  });

  it('an unknown live identity during the watch stashes it and commits failed unknown-live-identity, active_login NULL and the watch delete in one transaction', async () => {
    const unknownLogins = {
      'an unmanaged identity': observedDocument('z', 'z-live'),
      'no identity claims': (() => { const doc = freshenDocument(1_700_100_000_000, 'no-identity'); return { ...doc, tokens: { ...doc.tokens, id_token: freshenJwt({}) } }; })(),
    };
    for (const [label, unknown] of Object.entries(unknownLogins)) {
      const h = switchHarness();
      try {
        const watch = await committedWatch(h);
        const stashes: string[] = [];
        const slots = { ...h.slots, ensureUnclaimedStash: async (doc: CodexAuthDocument) => {
          stashes.push(codexFingerprint(doc)); return { stashId: 'fixture-stash', created: stashes.length === 1 };
        } };
        codexWrites(h, unknown);
        // The watch delete fails inside the transaction: nothing of the stop may remain.
        h.db.exec("CREATE TRIGGER fail_watch_delete BEFORE DELETE ON codex_watch BEGIN SELECT RAISE(ABORT, 'fixture delete failure'); END");
        await assert.rejects(tick(h, watch, 5_000, { slots: slots as never }), /fixture delete failure/, label);
        assert.equal(rows(h).length, 1, label);
        assert.deepEqual(activeLogin(h), { account_id: 'b:account', set_by: 'manual' }, label);
        assert.equal(watchRows(h), 1, label);
        h.db.exec('DROP TRIGGER fail_watch_delete');
        assert.deepEqual(await tick(h, watch, 30_000, { slots: slots as never }), { state: 'stopped', reason: 'unknown-live-identity' }, label);
        assert.deepEqual(rows(h).slice(1), [viaWatch(watch, 'failed', 'unknown-live-identity', null)], label);
        assert.deepEqual(activeLogin(h), { account_id: null, set_by: 'adopt' }, label);
        assert.equal(watchRows(h), 0, label);
        assert.deepEqual(stashes, [codexFingerprint(unknown), codexFingerprint(unknown)], `${label}: one body, ensured idempotently`);
      } finally { close(h); }
    }
  });

  it('a watch that lost its lock before the unknown-identity stash writes no stash', async () => {
    const h = switchHarness();
    try {
      const watch = await committedWatch(h);
      let stashes = 0;
      const slots = { ...h.slots, ensureUnclaimedStash: async () => { stashes += 1; return { stashId: 'fixture-stash', created: true }; } };
      codexWrites(h, observedDocument('z', 'z-live'));
      const switchLock = codexLockPaths(h.store.dbPath, '').switch;
      // Another holder takes the switch lock over while the tick lists Codex sessions.
      const list = async () => {
        for (const entry of readdirSync(switchLock)) if (entry.startsWith('.qlb-owner-')) rmSync(join(switchLock, entry));
        return [];
      };
      await assert.rejects(tick(h, watch, 5_000, { slots: slots as never, list }));
      assert.equal(stashes, 0);
      assert.equal(rows(h).length, 1);
      assert.equal(watchRows(h), 1);
    } finally { close(h); }
  });

  it('a watch that loses its lock between attribution and the unclaimed stash writes no stash (SAN-240)', async () => {
    const h = switchHarness();
    try {
      const watch = await committedWatch(h);
      let stashes = 0;
      const slots = { ...h.slots, ensureUnclaimedStash: async () => { stashes += 1; return { stashId: 'fixture-stash', created: true }; } };
      codexWrites(h, observedDocument('z', 'z-live'));
      onUnclaimedLookup(h.store, 'z:account', () => dropSwitchLock(h));
      await assert.rejects(tick(h, watch, 5_000, { slots: slots as never }));
      assert.equal(stashes, 0);
      assert.equal(rows(h).length, 1);
      assert.equal(watchRows(h), 1);
    } finally { close(h); }
  });

  it('a tick after its own fence resolved ok reports quiet, not superseded, whoever resolved it', async () => {
    for (const resolver of ['the +5 s tick', 'another caller\'s recovery'] as const) {
      const h = switchHarness();
      try {
        const watch = await committedWatch(h);
        splitSlot(h, 'b:account', 'b-killed');
        codexWrites(h, observedDocument('b', 'b-rotated'));
        assert.deepEqual(await tick(h, watch, 1_000), { state: 'unresolved', reason: 'slot-split' }, resolver);
        const bLogin = observedDocument('b', 'b-login');
        codexWrites(h, bLogin);
        importActiveCodexSlot(bLogin, { store: h.store, keychain: h.keychain, now: () => watch.publishedAt + 2_000 });
        if (resolver === 'the +5 s tick') assert.deepEqual(await tick(h, watch, 5_000), { state: 'quiet' }, resolver);
        else assert.deepEqual(await h.recover(), { state: 'clear' }, resolver);
        const after = rows(h);
        assert.deepEqual(after.at(-1), viaWatch(watch, 'ok', null, watch.publishedAt, 'fence'), resolver);
        assert.deepEqual(await tick(h, watch, 30_000), { state: 'quiet' }, resolver);
        assert.deepEqual(rows(h), after, resolver);
        // A later publication still supersedes the watch.
        assert.equal((await h.runWith({ attempt: 'switch-back' }, { target: 'a:account', trigger: 'manual' })).outcome, 'ok', resolver);
        assert.deepEqual(await tick(h, watch, 60_000), { state: 'stopped', reason: 'superseded' }, resolver);
      } finally { close(h); }
    }
  });

  it('a later commit whose steps_json is not JSON supersedes the watch instead of failing the tick', async () => {
    const h = switchHarness();
    try {
      const watch = await committedWatch(h);
      h.store.recordSwitch({ ts: watch.publishedAt + 1, provider: 'openai-codex', fromAccount: 'b:account', toAccount: 'a:account', trigger: 'manual',
        outcome: 'ok', stepsJson: 'not json', publishedAt: watch.publishedAt + 1, committedAt: watch.publishedAt + 1 });
      assert.equal((h.db.prepare('SELECT steps_json FROM switch_log ORDER BY id DESC LIMIT 1').get() as { steps_json: string }).steps_json, 'not json');
      assert.deepEqual(await tick(h, watch, 30_000), { state: 'stopped', reason: 'superseded' });
    } finally { close(h); }
  });

  it('a later commit whose steps_json is JSON but not an object supersedes the watch instead of failing the tick (C6-21 r2)', async () => {
    for (const stepsJson of ['null', '1', '"text"', '[]']) {
      const h = switchHarness();
      try {
        const watch = await committedWatch(h);
        h.store.recordSwitch({ ts: watch.publishedAt + 1, provider: 'openai-codex', fromAccount: 'b:account', toAccount: 'a:account', trigger: 'manual',
          outcome: 'ok', stepsJson, publishedAt: watch.publishedAt + 1, committedAt: watch.publishedAt + 1 });
        assert.deepEqual(await tick(h, watch, 30_000), { state: 'stopped', reason: 'superseded' }, stepsJson);
      } finally { close(h); }
    }
  });

  it('a tick whose slot B is unreadable also fences the live identity\'s managed slot, and every account when the live login has no identity (§3.1, C6-21 r2)', async () => {
    const noIdentity = (() => { const doc = freshenDocument(1_700_100_000_000, 'no-identity'); return { ...doc, tokens: { ...doc.tokens, id_token: freshenJwt({}) } }; })();
    const cases: Array<[string, CodexAuthDocument, string[] | '*']> = [
      ['a managed third slot C', observedDocument('c', 'c-live'), ['a:account', 'b:account', 'c:account']],
      ['an unmanaged identity', observedDocument('z', 'z-live'), ['a:account', 'b:account']],
      ['no identity claims', noIdentity, '*'],
    ];
    for (const [label, live, involved] of cases) {
      const h = switchHarness();
      try {
        importActiveCodexSlot(observedDocument('c', 'c0'), { store: h.store, keychain: h.keychain, now: () => 2 });
        h.store.setActiveLogin('openai-codex', 'a:account', 'import', 3);
        const watch = await committedWatch(h);
        codexWrites(h, live);
        h.keychain.deleteSync(qlbKeychainService('openai-codex', 'b:account'), QLB_KEYCHAIN_ACCOUNT);
        assert.deepEqual(await tick(h, watch, 30_000), { state: 'unresolved', reason: 'slot-split' }, label);
        assert.deepEqual((fence(h) as { involvedAccounts: unknown }).involvedAccounts, involved, label);
        assert.equal(rows(h).length, 1, label);
        assert.equal(watchRows(h), 1, label);
        if (involved === '*' || involved.includes('c:account')) {
          assert.deepEqual(await refresh(h, 'c:account'), { code: 3, posts: 0, writes: 0, errors: [recoveryMessage('slot-split')] }, label);
        }
      } finally { close(h); }
    }
  });

  it('a Keychain error other than a missing or corrupt slot-B item propagates out of the tick with no fence, no row and the watch kept (C6-21 r2)', async () => {
    const failures: Record<string, () => Error> = {
      timeout: () => Object.assign(new Error('security find-generic-password timed out after 10s'), { code: 'ETIMEDOUT' }),
      'access denied': () => new Error('keychain get failed: User interaction is not allowed.'),
    };
    for (const [label, failure] of Object.entries(failures)) {
      const h = switchHarness();
      try {
        const watch = await committedWatch(h);
        codexWrites(h, observedDocument('a', 'a-prime'));
        const slots = { ...h.slots, readSlot: (id: string) => { if (id === 'b:account') throw failure(); return h.slots.readSlot(id); } };
        const before = { rows: rows(h), active: activeLogin(h) };
        await assert.rejects(tick(h, watch, 30_000, { slots: slots as never }), (error: Error) => error.message === failure().message, label);
        assert.equal(fence(h), null, label);
        assert.deepEqual({ rows: rows(h), active: activeLogin(h) }, before, label);
        assert.equal(watchRows(h), 1, label);
      } finally { close(h); }
    }
  });

  it('two queued ticks that loaded the same watch over an unknown live identity commit one failed row and one stash write (C6-21 r2)', async () => {
    const h = switchHarness();
    try {
      const watch = await committedWatch(h);
      let stashes = 0;
      const slots = { ...h.slots, ensureUnclaimedStash: async () => { stashes += 1; return { stashId: 'fixture-stash', created: stashes === 1 }; } };
      codexWrites(h, observedDocument('z', 'z-live'));
      // Both callers hold the watch as loaded before either took the lock; the second runs once the first releases it.
      assert.deepEqual(await tick(h, watch, 5_000, { slots: slots as never }), { state: 'stopped', reason: 'unknown-live-identity' });
      assert.deepEqual(await tick(h, watch, 5_001, { slots: slots as never }), { state: 'stopped', reason: 'superseded' });
      assert.deepEqual(rows(h).slice(1), [viaWatch(watch, 'failed', 'unknown-live-identity', null)]);
      assert.equal(stashes, 1);
      assert.equal(watchRows(h), 0);
    } finally { close(h); }
  });

  it('a watch revert row leaves findCommittedSwitchByAttempt on the switch\'s ok commit', async () => {
    const h = switchHarness();
    try {
      const watch = await committedWatch(h, 'manual', async () => [holderOfA]);
      codexWrites(h, observedDocument('a', 'a-prime'));
      assert.deepEqual(await tick(h, watch, 30_000), { state: 'reverted' });
      const found = h.store.findCommittedSwitchByAttempt('openai-codex', watch.attempt);
      assert.deepEqual([found?.id, found?.outcome], [watch.switchId, 'ok']);
    } finally { close(h); }
  });

  it('after a fence resolution, findCommittedSwitchByAttempt returns the ok commit', async () => {
    const h = switchHarness();
    try {
      const watch = await committedWatch(h);
      splitSlot(h, 'b:account', 'b-killed');
      codexWrites(h, observedDocument('b', 'b-rotated'));
      assert.deepEqual(await tick(h, watch, 5_000), { state: 'unresolved', reason: 'slot-split' });
      const bLogin = observedDocument('b', 'b-login');
      codexWrites(h, bLogin);
      importActiveCodexSlot(bLogin, { store: h.store, keychain: h.keychain, now: () => watch.publishedAt + 6_000 });
      assert.deepEqual(await h.recover(), { state: 'clear' });
      const found = h.store.findCommittedSwitchByAttempt('openai-codex', watch.attempt);
      assert.deepEqual([found?.id, found?.outcome], [watch.switchId, 'ok']);
    } finally { close(h); }
  });

  it('switchCodex passes its trigger to admission', async () => {
    const h = switchHarness();
    try {
      const seen: Array<string | undefined> = [];
      assert.equal((await h.runWith({ admitted: (trigger?: string) => { seen.push(trigger); return { ok: true }; } })).outcome, 'ok');
      assert.deepEqual(seen, ['manual', 'manual', 'manual', 'manual', 'manual']);
    } finally { close(h); }
  });

  it('a missing or corrupt slot-B Keychain item during a tick fences slot-split with {A, B}, writes no row and keeps the watch (C6-21-R1)', async () => {
    const service = qlbKeychainService('openai-codex', 'b:account');
    const damage = {
      missing: (h: Harness) => h.keychain.deleteSync(service, QLB_KEYCHAIN_ACCOUNT),
      corrupt: (h: Harness) => h.keychain.setSync(service, QLB_KEYCHAIN_ACCOUNT, '{not json'),
    };
    for (const [label, apply] of Object.entries(damage)) {
      const h = switchHarness();
      try {
        const watch = await committedWatch(h);
        const aPrime = observedDocument('a', 'a-prime');
        codexWrites(h, aPrime);
        apply(h);
        const before = { rows: rows(h), a: h.store.getCodexSlot('a:account')?.fingerprint, active: activeLogin(h) };
        assert.deepEqual(await tick(h, watch, 30_000), { state: 'unresolved', reason: 'slot-split' }, label);
        assert.deepEqual(fence(h), { v: 1, switchId: watch.switchId, attempt: watch.attempt, from: 'a:account', to: 'b:account',
          publishedAt: watch.publishedAt, reason: 'slot-split', involvedAccounts: ['a:account', 'b:account'], since: watch.publishedAt + 30_000 }, label);
        assert.deepEqual({ rows: rows(h), a: h.store.getCodexSlot('a:account')?.fingerprint, active: activeLogin(h) }, before, label);
        assert.equal(watchRows(h), 1, `${label}: the watch is kept`);
        for (const accountId of ['a:account', 'b:account']) {
          if (accountId === 'b:account') h.keychain.setSync(service, QLB_KEYCHAIN_ACCOUNT, JSON.stringify(h.b)); // refresh reads the slot first
          assert.deepEqual(await refresh(h, accountId), { code: 3, posts: 0, writes: 0, errors: [recoveryMessage('slot-split')] }, `${label}: ${accountId}`);
        }
      } finally { close(h); }
    }
  });

  describe('watch schedule and runDueCodexWatches — C6-22', () => {
    it('a switch ticks at +1 s, +5 s and +30 s and returns', async () => {
      const h = switchHarness();
      try {
        let clock = 1_700_000_000_000;
        const waits: number[] = [];
        const admissions: Array<string | undefined> = [];
        const result = await h.runWith({
          now: () => clock,
          sleep: async (ms) => { waits.push(ms); clock += ms; },
          admitted: (trigger) => { admissions.push(trigger); return { ok: true }; },
        });
        assert.equal(result.outcome, 'ok');
        assert.deepEqual(waits, [1_000, 4_000, 25_000]);
        assert.deepEqual(admissions, ['manual', 'manual', 'manual', 'manual', 'manual'], 'initial admission, the journal-time re-read and all three ticks');
        assert.deepEqual(result.watch, { state: 'pending', until: 1_700_000_300_000 });
      } finally { close(h); }
    });

    it('a revert at the +5 s tick makes the switch result reverted-by-codex', async () => {
      const h = switchHarness();
      try {
        let clock = 1_700_000_000_000;
        const result = await h.runWith({ now: () => clock, sleep: async (ms) => {
          clock += ms;
          if (clock === 1_700_000_005_000) codexWrites(h, observedDocument('a', 'a-at-five'));
        } });
        assert.equal(result.outcome, 'reverted-by-codex');
        assert.equal(scalarCount(h.db, "SELECT COUNT(*) AS count FROM switch_log WHERE outcome = 'reverted-by-codex'"), 1);
      } finally { close(h); }
    });

    it('a missing auth.json at a foreground tick reports logged-out', async () => {
      const h = switchHarness();
      try {
        let clock = 1_700_000_000_000;
        const result = await h.runWith({ now: () => clock, sleep: async (ms) => {
          clock += ms; if (clock === 1_700_000_001_000) rmSync(h.authPath);
        } });
        assert.equal(result.outcome, 'ok');
        assert.deepEqual(result.watch, { state: 'stopped', reason: 'logged-out' });
        assert.equal(rows(h).length, 1, 'logged-out writes no watch result row');
        assert.equal(watchRows(h), 0, 'the terminal foreground stop consumes the durable row');
      } finally { close(h); }
    });

    it('runDueCodexWatches ticks at +2 min and +5 min and deletes the row', async () => {
      const h = switchHarness();
      try {
        const result = await h.runWith({ sleep: async () => undefined });
        assert.equal(result.outcome, 'ok');
        const due = h.db.prepare('SELECT next_at, until FROM codex_watch').get() as { next_at: number; until: number };
        const admissions: Array<string | undefined> = [];
        const admitted = (trigger?: string) => { admissions.push(trigger); return { ok: true }; };
        await runDueCodexWatches(h.deps({ authPath: h.authPath, dbPath: h.store.dbPath, journalDir: join(h.root, 'journal'), keychain: h.keychain,
          slots: h.slots as never, list: async () => [], readLive: () => readCodexAuthStableWithStat(h.authPath, { delayMs: 0 }),
          authLockOptions: { home: h.root, timeoutMs: 50, retryMinMs: 1, retryJitterMs: 1 }, now: () => due.next_at, admitted }), due.next_at);
        assert.equal((h.db.prepare('SELECT next_at FROM codex_watch').get() as { next_at: number }).next_at, due.until);
        await runDueCodexWatches(h.deps({ authPath: h.authPath, dbPath: h.store.dbPath, journalDir: join(h.root, 'journal'), keychain: h.keychain,
          slots: h.slots as never, list: async () => [], readLive: () => readCodexAuthStableWithStat(h.authPath, { delayMs: 0 }),
          authLockOptions: { home: h.root, timeoutMs: 50, retryMinMs: 1, retryJitterMs: 1 }, now: () => due.until, admitted }), due.until);
        assert.deepEqual(admissions, ['manual', 'manual'], 'both +2 and +5 minute ticks ran');
        assert.equal(watchRows(h), 0);
      } finally { close(h); }
    });

    it('a foreground stopped watch consumes not-admitted and superseded rows so the due consumer cannot resume either one', async () => {
      for (const terminal of ['not-admitted', 'superseded'] as const) {
        const h = switchHarness();
        try {
          let clock = 1_700_000_000_000;
          let checks = 0;
          const result = await h.runWith({
            now: () => clock,
            admitted: () => ({ ok: terminal !== 'not-admitted' || ++checks <= 2, reason: 'not-admitted' }),
            sleep: async (ms) => {
              clock += ms;
              if (terminal === 'superseded' && clock === 1_700_000_001_000) {
                h.store.recordSwitch({ ts: clock, provider: 'openai-codex', fromAccount: 'b:account', toAccount: 'a:account', trigger: 'manual',
                  outcome: 'ok', stepsJson: JSON.stringify({ attempt: 'later', via: 'switch' }), publishedAt: clock, committedAt: clock });
              }
            },
          });
          assert.deepEqual(result.watch, { state: 'stopped', reason: terminal });
          assert.equal(watchRows(h), 0, `${terminal}: foreground consumed the terminal watch`);
          const before = switchRows(h.db);
          await runDueCodexWatches(h.deps({ now: () => 1_700_000_120_000 }), 1_700_000_120_000);
          assert.deepEqual(switchRows(h.db), before, `${terminal}: later due pass did nothing`);
        } finally { close(h); }
      }
    });

    it('a foreground tick error returns the committed outcome and leaves its durable watch for C8', async () => {
      const h = switchHarness();
      try {
        let verifying = false;
        let readsAfterVerify = 0;
        const result = await h.runWith({
          hooks: { beforeVerify: () => { verifying = true; } },
          readLive: async () => {
            if (verifying && ++readsAfterVerify === 2) throw new Error('fixture foreground tick error');
            return readCodexAuthStableWithStat(h.authPath, { delayMs: 0 });
          },
        });
        assert.equal(result.outcome, 'ok');
        assert.equal(watchRows(h), 1);
      } finally { close(h); }
    });

    it('a foreground lock compromise re-reads a committed revert, but keeps a quiet watch pending', async () => {
      const h = switchHarness();
      try {
        let clock = 1_700_000_000_000;
        const store = Object.create(h.store) as typeof h.store;
        store.commitCodexWatchRevert = (input) => {
          const id = h.store.commitCodexWatchRevert(input);
          throw new CodexAuthLockCompromised();
          return id;
        };
        const reverted = await h.runWith({ store, now: () => clock, sleep: async (ms) => {
          clock += ms;
          if (clock === 1_700_000_001_000) codexWrites(h, observedDocument('a', 'a-before-compromise'));
        } });
        assert.equal(reverted.outcome, 'reverted-by-codex');
        assert.deepEqual(reverted.watch, { state: 'stopped', reason: 'reverted-by-codex' });
        assert.equal(reverted.lockLostAfterCommit, true);
        assert.equal(watchRows(h), 0);

        const quiet = switchHarness();
        try {
          let quietClock = 1_700_000_000_000;
          let foreground = false;
          const quietStore = Object.create(quiet.store) as typeof quiet.store;
          quietStore.recordCodexObservation = (input) => {
            const observation = quiet.store.recordCodexObservation(input);
            if (foreground) throw new CodexAuthLockCompromised();
            return observation;
          };
          const result = await quiet.runWith({ store: quietStore, now: () => quietClock, sleep: async (ms) => {
            foreground = true; quietClock += ms;
          } });
          assert.equal(result.outcome, 'ok');
          assert.equal(result.watch?.state, 'pending');
          assert.equal(result.lockLostAfterCommit, true);
          assert.equal(watchRows(quiet), 1);
        } finally { close(quiet); }
      } finally { close(h); }
    });

    it('a compromise after a tick sets the fence reports its unresolved durable result', async () => {
      const h = switchHarness();
      try {
        let clock = 1_700_000_000_000;
        const store = Object.create(h.store) as typeof h.store;
        store.setRecoveryFence = (input) => {
          h.store.setRecoveryFence(input);
          throw new CodexAuthLockCompromised();
        };
        const result = await h.runWith({ store, now: () => clock, sleep: async (ms) => {
          clock += ms;
          if (clock === 1_700_000_001_000) h.keychain.setSync(qlbKeychainService('openai-codex', 'b:account'), QLB_KEYCHAIN_ACCOUNT, '{');
        } });
        assert.equal(result.outcome, 'ok');
        assert.deepEqual(result.watch, { state: 'unresolved', reason: 'slot-split' });
        assert.equal(result.lockLostAfterCommit, true);
      } finally { close(h); }
    });

    it('a compromise after a superseding switch reports stopped/superseded from durable state', async () => {
      const h = switchHarness();
      try {
        let clock = 1_700_000_000_000;
        const store = Object.create(h.store) as typeof h.store;
        store.endCodexWatch = () => { throw new CodexAuthLockCompromised(); };
        const result = await h.runWith({ store, now: () => clock, sleep: async (ms) => {
          clock += ms;
          if (clock === 1_700_000_001_000) {
            h.store.recordSwitch({ ts: clock, provider: 'openai-codex', fromAccount: 'b:account', toAccount: 'a:account', trigger: 'manual',
              outcome: 'ok', stepsJson: JSON.stringify({ attempt: 'later', via: 'switch' }), publishedAt: clock, committedAt: clock });
          }
        } });
        assert.equal(result.outcome, 'ok');
        assert.deepEqual(result.watch, { state: 'stopped', reason: 'superseded' });
        assert.equal(result.lockLostAfterCommit, true);
      } finally { close(h); }
    });

    it('a completion injected between durable reads reports reverted-by-codex', async () => {
      const h = switchHarness();
      try {
        type DurableWatchResult = {
          completion: { outcome: string; detail: string | null } | null;
          hasWatch: boolean;
          recoveryFence: CodexRecoveryFence | null;
          hasSupersedingPublication: boolean;
        };
        type DurableStore = typeof h.store & {
          readCodexWatchDurableResult: (switchId: number, attempt: string) => DurableWatchResult;
        };
        const base = h.store as DurableStore;
        const store = Object.create(base) as DurableStore;
        let injected = false;
        let legacyReads = 0;
        let durableReads = 0;
        const injectCompletion = (switchId: number, attempt: string) => {
          if (injected) return;
          injected = true;
          h.store.commitCodexWatchRevert({ watch: { switchId, outgoing: 'a:account', target: 'b:account', trigger: 'manual' },
            setActive: 'a:account', attempt, now: 1_700_000_001_000 });
        };
        store.findCodexWatchCompletion = (switchId, attempt) => {
          legacyReads += 1;
          const completion = h.store.findCodexWatchCompletion(switchId, attempt);
          injectCompletion(switchId, attempt);
          return completion;
        };
        store.readCodexWatchDurableResult = (switchId, attempt) => {
          durableReads += 1;
          injectCompletion(switchId, attempt);
          return base.readCodexWatchDurableResult(switchId, attempt);
        };
        const result = await h.runWith({ store, hooks: { afterWatchLock: () => { throw new CodexAuthLockCompromised(); } } });
        assert.equal(injected, true);
        assert.equal(legacyReads, 0);
        assert.equal(durableReads, 1);
        assert.equal(result.outcome, 'reverted-by-codex');
        assert.deepEqual(result.watch, { state: 'stopped', reason: 'reverted-by-codex' });
        assert.equal(result.lockLostAfterCommit, true);
      } finally { close(h); }
    });

    it('runDueCodexWatches uses the live in-tick clock after lock acquisition', async () => {
      const h = switchHarness();
      try {
        const result = await h.runWith({ sleep: async () => undefined });
        assert.equal(result.outcome, 'ok');
        const row = h.db.prepare('SELECT until FROM codex_watch').get() as { until: number };
        let clock = row.until + 59_999;
        const before = switchRows(h.db);
        await runDueCodexWatches(h.deps({
          authPath: h.authPath, dbPath: h.store.dbPath, journalDir: join(h.root, 'journal'), keychain: h.keychain,
          slots: h.slots as never, list: async () => [], readLive: () => readCodexAuthStableWithStat(h.authPath, { delayMs: 0 }),
          authLockOptions: { home: h.root, timeoutMs: 50, retryMinMs: 1, retryJitterMs: 1 }, now: () => clock,
          hooks: { afterWatchLock: () => { clock += 1; } },
        }), clock);
        assert.deepEqual(switchRows(h.db), before, 'a quiet ending writes no switch_log row');
        assert.equal(watchRows(h), 0);
        // The clock read under the lock crossed the overdue line, so the ending is late, not confirmed.
        assert.equal(h.store.listCodexWatchVerdicts()[0]?.verdict, 'late');
      } finally { close(h); }
    });

    it('a lock timeout at +1 s still runs the +5 s and +30 s foreground ticks', async () => {
      const h = switchHarness();
      try {
        let clock = 1_700_000_000_000;
        let releaseLock!: () => void;
        let lockReady!: () => void;
        const lockHeld = new Promise<void>((resolve) => { releaseLock = resolve; });
        const lockIsReady = new Promise<void>((resolve) => { lockReady = resolve; });
        let lockOwner: Promise<unknown> | undefined;
        const admissions: Array<string | undefined> = [];
        const result = await h.runWith({
          now: () => clock,
          authLockOptions: { home: h.root, timeoutMs: 5, retryMinMs: 1, retryJitterMs: 1 },
          admitted: (trigger) => { admissions.push(trigger); return { ok: true }; },
          sleep: async (ms) => {
            clock += ms;
            if (clock === 1_700_000_001_000) {
              lockOwner = withCodexAuthLock({ home: h.root, timeoutMs: 50, retryMinMs: 1, retryJitterMs: 1 }, async () => {
                lockReady(); await lockHeld;
              });
              await lockIsReady;
            }
            if (clock === 1_700_000_005_000) { releaseLock(); await lockOwner; }
          },
        });
        assert.equal(result.outcome, 'ok');
        assert.deepEqual(admissions, ['manual', 'manual', 'manual', 'manual', 'manual']);
      } finally { close(h); }
    });

    it('runDueCodexWatches reads the clock again before each tick and drops a row that became overdue', async () => {
      const h = switchHarness();
      try {
        const result = await h.runWith({ sleep: async () => undefined });
        assert.equal(result.outcome, 'ok');
        const row = h.db.prepare('SELECT until FROM codex_watch').get() as { until: number };
        const started = row.until + 59_999;
        const before = switchRows(h.db);
        await runDueCodexWatches(h.deps({
          authPath: h.authPath, dbPath: h.store.dbPath, journalDir: join(h.root, 'journal'), keychain: h.keychain,
          slots: h.slots as never, list: async () => [], readLive: () => readCodexAuthStableWithStat(h.authPath, { delayMs: 0 }),
          authLockOptions: { home: h.root, timeoutMs: 50, retryMinMs: 1, retryJitterMs: 1 }, now: () => row.until + 60_000,
        }), started);
        assert.deepEqual(switchRows(h.db), before, 'a quiet ending writes no switch_log row');
        assert.equal(watchRows(h), 0);
        assert.equal(h.store.listCodexWatchVerdicts()[0]?.verdict, 'late', 'the per-row clock found the row overdue');
      } finally { close(h); }
    });

    it('a crash during the in-process window leaves the row and runDueCodexWatches consumes it', async () => {
      const h = switchHarness();
      try {
        let clock = 1_700_000_000_000;
        const interrupted = await h.runWith({ now: () => clock, sleep: async (ms) => { clock += ms; throw new Error('fixture crash'); } });
        assert.equal(interrupted.outcome, 'ok', 'an in-process foreground error keeps the committed outcome');
        assert.equal(watchRows(h), 1);
        await runDueCodexWatches(h.deps({ authPath: h.authPath, dbPath: h.store.dbPath, journalDir: join(h.root, 'journal'), keychain: h.keychain,
          slots: h.slots as never, list: async () => [], readLive: () => readCodexAuthStableWithStat(h.authPath, { delayMs: 0 }),
          authLockOptions: { home: h.root, timeoutMs: 50, retryMinMs: 1, retryJitterMs: 1 }, now: () => 1_700_000_120_000 }), 1_700_000_120_000);
        assert.equal(watchRows(h), 1);
        assert.equal((h.db.prepare('SELECT next_at FROM codex_watch').get() as { next_at: number }).next_at, 1_700_000_300_000);
      } finally { close(h); }
    });

    it('a watch row first consumed after its until ends late with no switch_log row (U5)', async () => {
      const h = switchHarness();
      try {
        const result = await h.runWith({ sleep: async () => undefined });
        assert.equal(result.outcome, 'ok');
        const row = h.db.prepare('SELECT until FROM codex_watch').get() as { until: number };
        const before = switchRows(h.db);
        await runDueCodexWatches(h.deps({ authPath: h.authPath, dbPath: h.store.dbPath, journalDir: join(h.root, 'journal'), keychain: h.keychain,
          slots: h.slots as never, list: async () => [], readLive: () => readCodexAuthStableWithStat(h.authPath, { delayMs: 0 }),
          authLockOptions: { home: h.root, timeoutMs: 50, retryMinMs: 1, retryJitterMs: 1 }, now: () => row.until + 60_000 }), row.until + 60_000);
        assert.deepEqual(switchRows(h.db), before);
        assert.equal(h.store.listCodexWatchVerdicts()[0]?.verdict, 'late');
        assert.equal(watchRows(h), 0);
      } finally { close(h); }
    });

    it('a codex_watch row of a superseded switch is deleted without a write', async () => {
      const h = switchHarness();
      try {
        const result = await h.runWith({ sleep: async () => undefined });
        assert.equal(result.outcome, 'ok');
        const row = h.db.prepare('SELECT published_at FROM switch_log ORDER BY id DESC LIMIT 1').get() as { published_at: number };
        const due = (h.db.prepare('SELECT next_at FROM codex_watch').get() as { next_at: number }).next_at;
        h.store.recordSwitch({ ts: row.published_at + 1, provider: 'openai-codex', fromAccount: 'b:account', toAccount: 'a:account', trigger: 'manual',
          outcome: 'ok', stepsJson: JSON.stringify({ attempt: 'later', via: 'switch' }), publishedAt: row.published_at + 1,
          committedAt: row.published_at + 1 });
        const before = switchRows(h.db);
        await runDueCodexWatches(h.deps({ authPath: h.authPath, dbPath: h.store.dbPath, journalDir: join(h.root, 'journal'), keychain: h.keychain,
          slots: h.slots as never, list: async () => [], readLive: () => readCodexAuthStableWithStat(h.authPath, { delayMs: 0 }),
          authLockOptions: { home: h.root, timeoutMs: 50, retryMinMs: 1, retryJitterMs: 1 }, now: () => due }), due);
        assert.deepEqual(switchRows(h.db), before);
        assert.equal(watchRows(h), 0);
      } finally { close(h); }
    });

    it('a Codex save landing just before the rename is adopted as reverted-by-codex when the session saves again during the watch', async () => {
      const h = switchHarness();
      try {
        let clock = 1_700_000_000_000;
        let preRenameSave = false;
        const savedBeforeRename = observedDocument('a', 'a-session-save-before-rename');
        const savedDuringWatch = observedDocument('a', 'a-session-save-during-watch');
        const result = await h.runWith({
          now: () => clock,
          hooks: { beforeRename: () => { preRenameSave = true; codexWrites(h, savedBeforeRename); } },
          sleep: async (ms) => {
            clock += ms;
            if (clock === 1_700_000_001_000) codexWrites(h, savedDuringWatch);
          },
        });
        assert.equal(preRenameSave, true, 'a Codex save landed after CAS and before QLB renamed B');
        assert.equal(result.outcome, 'reverted-by-codex');
        assert.deepEqual(slotFps(h, 'a:account'), { db: codexFingerprint(savedDuringWatch), keychain: codexFingerprint(savedDuringWatch) });
        assert.deepEqual(activeLogin(h), { account_id: 'a:account', set_by: 'adopt' });
      } finally { close(h); }
    });
  });

  it('a tick outside an admitting lifecycle state stops', async () => {
    const h = switchHarness();
    try {
      const watch = await committedWatch(h, 'auto');
      // cutting-over admits switch:manual but not switch:auto (§4.15).
      beginCutover(h.store, 1);
      const seen: Array<string | undefined> = [];
      const admitted = (trigger?: string) => {
        seen.push(trigger);
        const result = assertAdmitted(h.store, `switch:${trigger}` as LifecycleOperation);
        return { ok: result.ok, reason: result.code };
      };
      let reads = 0;
      const readLive = () => { reads += 1; return readCodexAuthStableWithStat(h.authPath, { delayMs: 0 }); };
      // The same state admits a manual switch's watch.
      assert.deepEqual(await tick(h, { ...watch, trigger: 'manual' }, 30_000, { admitted, readLive }), { state: 'quiet' });
      assert.deepEqual(seen, ['manual']);
      const before = { rows: rows(h), reads };
      assert.deepEqual(await tick(h, watch, 30_000, { admitted, readLive }), { state: 'stopped', reason: 'not-admitted' });
      assert.deepEqual(seen, ['manual', 'auto']);
      assert.deepEqual({ rows: rows(h), reads }, before, 'stopped before any read, with no switch_log row');
      assert.equal(watchRows(h), 0);
      assert.equal(h.store.listCodexWatchVerdicts().find((row) => row.switchId === watch.switchId)?.verdict, 'not-admitted');
    } finally { close(h); }
  });
});

describe('Codex old-account sessions — C6-23', () => {
  const old = 'a:account';
  const current = 'b:account';
  const switchedAt = Date.parse('Mon Nov 13 12:00:00 2023 UTC');
  const addRevert = (h: ReturnType<typeof fixture>) => h.store.recordSwitch({
    ts: switchedAt, provider: 'openai-codex', fromAccount: old, toAccount: current,
    trigger: 'manual', outcome: 'reverted-by-codex', publishedAt: switchedAt,
  });
  const find = (h: ReturnType<typeof fixture>, processes: CodexProcess[], liveness: CodexSwitchDeps['liveness'] = async () => 'alive') =>
    listCodexOldAccountSessions(h.deps({ dbPath: h.store.dbPath, journalDir: join(h.root, 'journal'),
      list: async () => processes, liveness }), { from: old });

  it('after a revert the holder pid of the old account is reported', async () => {
    const h = fixture();
    try {
      addRevert(h);
      const sessions = await find(h, [{ pid: 4401, lstart: 'Mon Nov 13 10:00:00 2023', host: 'Orca' }]);
      assert.deepEqual(sessions, [{ pid: 4401, host: 'Orca', identities: [old], ambiguous: false }]);
      assert.equal(codexOldAccountLine('old', sessions[0]!), 'Codex running on old account old: pid 4401 (Orca) — restart');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('an lstart change is detected from two different lstart values', async () => {
    const h = fixture();
    try {
      addRevert(h);
      const holder = { pid: 4401, lstart: 'Mon Nov 13 10:00:00 2023', host: 'Orca' };
      assert.deepEqual(await find(h, [holder], psReportsLstart('Mon Nov 13 10:00:00 2023')),
        [{ pid: 4401, host: 'Orca', identities: [old], ambiguous: false }]);
      assert.deepEqual(await find(h, [holder], psReportsLstart('Mon Nov 13 10:00:01 2023')), []);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('the production seam compares this process\'s real start identity: ps on macOS, /proc on Linux', async () => {
    const h = fixture();
    try {
      h.store.recordSwitch({ ts: Date.now() + 86_400_000, provider: 'openai-codex', fromAccount: old, toAccount: current,
        trigger: 'manual', outcome: 'reverted-by-codex', publishedAt: Date.now() + 86_400_000 });
      const lstart = await ownStartTime();
      assert.equal(await provenLiveness({ pid: process.pid, lstart }), 'alive', lstart);
      const listed = (at: string) => listCodexOldAccountSessions(h.deps({ dbPath: h.store.dbPath, journalDir: join(h.root, 'journal'),
        list: async () => [{ pid: process.pid, lstart: at, host: 'node' }] }), { from: old });
      assert.deepEqual((await listed(lstart)).map(({ pid }) => pid), [process.pid]);
      assert.deepEqual(await listed(isProcIdentity(lstart) ? procStartedBefore(lstart) : lstartShiftedBy(lstart, -1_000)), []);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('an ambiguous holder set prints the restart-to-resolve text', async () => {
    const h = fixture();
    try {
      addRevert(h);
      const sessions = await find(h, [{ pid: 4402, lstart: 'Mon Nov 13 12:00:00 2023', host: 'Orca' }]);
      assert.deepEqual(sessions, [{ pid: 4402, host: 'Orca', identities: [old, current], ambiguous: true }]);
      assert.equal(codexOldAccountLine('old', sessions[0]!), 'Codex running on a:account or b:account (started during a switch): pid 4402 (Orca) — restart to resolve');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a session only on the new account is not reported', async () => {
    const h = fixture();
    try {
      h.store.recordSwitch({ ts: switchedAt, provider: 'openai-codex', fromAccount: old, toAccount: current,
        trigger: 'manual', outcome: 'ok', publishedAt: switchedAt });
      assert.deepEqual(await find(h, [{ pid: 4403, lstart: 'Mon Nov 13 13:00:00 2023', host: 'Orca' }]), []);
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a session whose lstart names an impossible date is reported as ambiguous', async () => {
    const h = fixture();
    try {
      h.store.recordSwitch({ ts: switchedAt, provider: 'openai-codex', fromAccount: old, toAccount: current,
        trigger: 'manual', outcome: 'ok', publishedAt: switchedAt });
      for (const lstart of ['Thu Nov 31 13:00:00 2023', 'Mon Nov 13 24:00:00 2023']) {
        assert.deepEqual(await find(h, [{ pid: 4404, lstart, host: 'Orca' }]),
          [{ pid: 4404, host: 'Orca', identities: [old, current], ambiguous: true }], lstart);
      }
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });
});

describe('scenario 6 end to end and command contract — C6-26', () => {
  const close = (h: SwitchHarness) => { h.store.close(); rmSync(h.root, { recursive: true, force: true }); };

  it('scenario 6 reverts A at 92%, names pid 4411, then switches quietly to B after the pane exits', async () => {
    const h = switchHarness();
    try {
      const aPrime = observedDocument('a', 'scenario-6-a-prime');
      const aPrimeFingerprint = codexFingerprint(aPrime);
      const holder: CodexProcess = { pid: 4411, lstart: 'Tue Nov 14 21:00:00 2023', host: 'codex' };
      const beforeB = h.slots.readSlot('b:account').document;
      const decision = { leftHeadroom: 8, leftRecoveryAt: 1_700_000_360_000, leftTrigger: 'proactive' as const };
      const input: SwitchCodexInput = { target: 'b:account', trigger: 'proactive', decision };
      h.store.setConfig('codex.l13VerifiedAt', '1');
      openStage2(h.store);
      const revertStdout: string[] = [];
      const revertStderr: string[] = [];
      const scenarioDeps = () => h.deps({ authPath: h.authPath, dbPath: h.store.dbPath, journalDir: join(h.root, 'journal'), keychain: h.keychain,
        slots: h.slots as never, list: async () => [holder], liveness: async () => 'alive', readLive: () => readCodexAuthStableWithStat(h.authPath, { delayMs: 0 }),
        transport: async () => { throw new Error('unexpected transport'); }, authLockOptions: { home: h.root, timeoutMs: 50, retryMinMs: 1, retryJitterMs: 1 },
        journalOwner: { pid: process.pid, lstart: 'fixture-owner' }, hooks: { afterRename: () => {
          const journal = readCodexSwitchJournal({ journalDir: join(h.root, 'journal') });
          assert.deepEqual(journal.state === 'ok' ? journal.journal.decision : undefined, {
            leftHeadroom: 8, leftRecoveryAtMs: 1_700_000_360_000, leftTrigger: 'proactive',
          });
          writeFileSync(h.authPath, JSON.stringify(aPrime));
        } },
      });
      const revertCommand = createSwitchOpenAiCodexCommand({
        enabled: true, now: () => 1_700_000_000_000, openStore: () => ({ close: () => undefined }) as never,
        makeSwitchDeps: () => scenarioDeps(), switchCodex: (deps) => switchCodex(deps, input),
      });
      const revertContext: CommandContext = {
        stdout: (line) => revertStdout.push(line), stderr: (line) => revertStderr.push(line),
        env: { QLB_TEST_MODE: '1', HOME: h.root, QLB_HOME: join(h.root, 'qlb') },
        config: defaultConfig(h.root), loadConfig: () => defaultConfig(h.root), home: h.root,
        registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
      };

      assert.equal(await revertCommand.execute!(['b:account'], revertContext), 1);
      assert.deepEqual(revertStderr, []);
      assert.deepEqual(revertStdout, [
        'Codex switch a:account → b:account: reverted-by-codex',
        'Codex reverted the switch at 2023-11-14T22:13:20.000Z; 1 sessions on old account',
        'Codex running on old account a:account: pid 4411 (codex) — restart',
      ]);
      assert.deepEqual(h.slots.readSlot('a:account').document, aPrime);
      assert.deepEqual(h.slots.readSlot('b:account').document, beforeB);
      assert.deepEqual(JSON.parse(readFileSync(h.authPath, 'utf8')), aPrime);
      assert.deepEqual({ ...(h.db.prepare("SELECT account_id, set_by FROM active_login WHERE provider = 'openai-codex'").get() as object) },
        { account_id: 'a:account', set_by: 'adopt' });
      assert.deepEqual({ ...(h.db.prepare("SELECT provider, cause, evidence, to_fp FROM lineage_log WHERE account_id = 'a:account' ORDER BY id DESC LIMIT 1").get() as object) },
        { provider: 'openai-codex', cause: 'adopt', evidence: 'holder', to_fp: aPrimeFingerprint });
      assert.equal(h.store.getCodexSlot('a:account')?.fingerprint, aPrimeFingerprint);
      assert.equal(scalarCount(h.db, "SELECT COUNT(*) AS count FROM codex_slots WHERE account_id = 'a:account' AND dead != 0"), 0);
      assert.equal(scalarCount(h.db, "SELECT COUNT(*) AS count FROM relogin_events WHERE provider = 'openai-codex'"), 0);

      // U7: in a Stage 2 run the revert is a stop, recorded as the switch returns. The next
      // automatic switch is refused until the owner clears it and starts a new run.
      const stops = h.store.readCodexStageLog().events.filter((event) => event.kind === 'latch-set');
      assert.deepEqual(stops.map((stop) => stop.detail), [{ rule: 'unconfirmed-switch' }]);
      const latchedSwitch = await switchCodex(scenarioDeps(), input);
      assert.equal(latchedSwitch.reason, 'codex-stop-latched');
      h.store.appendCodexStageEvent({ kind: 'latch-clear', now: 1_700_000_500_001, lifecycleId: null, buildStamp: null, flagEnabled: true,
        throughId: stops[0].id, reason: 'pane restarted' });
      openStage2(h.store, 1_700_000_500_002);

      const switchTime = 1_700_000_600_000;
      let clock = switchTime;
      const waits: number[] = [];
      const engineDeps = () => h.deps({
        authPath: h.authPath, dbPath: h.store.dbPath, journalDir: join(h.root, 'journal'), keychain: h.keychain,
        slots: h.slots as never, list: async () => [], readLive: () => readCodexAuthStableWithStat(h.authPath, { delayMs: 0 }),
        transport: async () => { throw new Error('unexpected transport'); },
        authLockOptions: { home: h.root, timeoutMs: 50, retryMinMs: 1, retryJitterMs: 1 }, now: () => clock,
        sleep: async (ms) => { waits.push(ms); clock += ms; }, journalOwner: { pid: process.pid, lstart: 'fixture-owner' },
      });
      const stdout: string[] = [];
      const stderr: string[] = [];
      const command = createSwitchOpenAiCodexCommand({
        enabled: true,
        openStore: () => ({ close: () => undefined }) as never,
        makeSwitchDeps: () => engineDeps(),
      });
      const context: CommandContext = {
        stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line),
        env: { QLB_TEST_MODE: '1', HOME: h.root, QLB_HOME: join(h.root, 'qlb') },
        config: defaultConfig(h.root), loadConfig: () => defaultConfig(h.root), home: h.root,
        registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
      };

      assert.equal(await command.execute!(['b:account'], context), 0);
      assert.deepEqual(stderr, []);
      assert.deepEqual(waits, [1_000, 4_000, 25_000]);
      assert.deepEqual(stdout, ['Codex switch a:account → b:account: ok', 'QLB keeps checking until 2023-11-14T22:28:20.000Z']);
      assert.deepEqual({ ...(h.db.prepare("SELECT account_id FROM active_login WHERE provider = 'openai-codex'").get() as object) }, { account_id: 'b:account' });
      assert.deepEqual(h.slots.readSlot('b:account').document, beforeB);
      assert.deepEqual(JSON.parse(readFileSync(h.authPath, 'utf8')), beforeB);
      const due = h.db.prepare('SELECT next_at, until FROM codex_watch').get() as { next_at: number; until: number };
      assert.deepEqual({ ...due }, { next_at: switchTime + 120_000, until: switchTime + 300_000 });
      clock = switchTime + 120_000;
      await runDueCodexWatches(engineDeps(), clock);
      assert.deepEqual({ ...(h.db.prepare('SELECT next_at, until FROM codex_watch').get() as object) },
        { next_at: switchTime + 300_000, until: switchTime + 300_000 });
      clock = switchTime + 300_000;
      await runDueCodexWatches(engineDeps(), clock);
      assert.equal(scalarCount(h.db, 'SELECT COUNT(*) AS count FROM codex_watch'), 0);
    } finally { close(h); }
  });

  it('a dark build\'s registered command wiring refuses before store opening or dependency construction', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-c6-26-disabled-wiring-'));
    const home = join(root, 'home');
    const qlbHome = join(root, 'qlb');
    mkdirSync(home); mkdirSync(qlbHome);
    let opened = 0;
    let built = 0;
    const command = discoverCommands(undefined, undefined, (id) => id.endsWith('switch-openai-codex.js')
      ? { default: createSwitchOpenAiCodexCommand({
        enabled: false,
        openStore: () => { opened += 1; throw new Error('disabled command must not open a store'); },
        makeSwitchDeps: () => { built += 1; throw new Error('disabled command must not build dependencies'); },
      }) }
      : require(id),
    ).find(({ name }) => name === 'switch openai-codex');
    assert.ok(command?.execute, 'registered command is discoverable through its production wiring');
    const stdout: string[] = [];
    const stderr: string[] = [];
    const config = defaultConfig(home);
    const context: CommandContext = {
      stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line),
      env: { QLB_TEST_MODE: '1', HOME: home, QLB_HOME: qlbHome },
      config, loadConfig: () => config, home,
      registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
    };
    try {
      assert.equal(await command.execute(['b:account'], context), 3);
      assert.equal(opened, 0);
      assert.equal(built, 0);
      assert.deepEqual(stdout, []);
      assert.deepEqual(stderr, ['qlb switch openai-codex is not enabled yet: it turns on together with QLB\'s background checks (C8).']);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('the registered production command is on: before cutover it refuses phase-pre-cutover with a byte-for-byte unchanged state', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-c6-26-disabled-'));
    const home = join(root, 'home');
    const qlbHome = join(root, 'qlb');
    mkdirSync(home); mkdirSync(qlbHome);
    const config = defaultConfig(home);
    const store = openStore(config.dbPath);
    const db = (store as unknown as { db: DatabaseSync }).db;
    try {
      store.setConfig('c6-26.fixture', 'baseline');
      const switchId = store.recordSwitch({ ts: 1, provider: 'openai-codex', fromAccount: 'a:account', toAccount: 'b:account', trigger: 'manual', outcome: 'ok' });
      db.prepare("INSERT INTO codex_watch (switch_id, provider, outgoing, target, next_at, until) VALUES (?, 'openai-codex', 'a:account', 'b:account', 2, 3)").run(switchId);
      const journalDir = join(qlbHome, '.qlb', 'journal');
      mkdirSync(journalDir, { recursive: true });
      writeFileSync(join(journalDir, 'switch-openai-codex.json'), '{"fixture":"baseline"}');
      const before = {
        store: snapshotDatabase(db), config: db.prepare('SELECT key, value FROM config ORDER BY key').all(),
        journal: snapshotFiles(journalDir), watch: db.prepare('SELECT * FROM codex_watch ORDER BY switch_id').all(),
        files: { home: snapshotFiles(home), qlbHome: snapshotFiles(qlbHome) },
      };
      const stdout: string[] = [];
      const stderr: string[] = [];
      const command = discoverCommands().find(({ name }) => name === 'switch openai-codex');
      assert.ok(command?.execute, 'registered production command is discoverable');
      const context: CommandContext = {
        stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line),
        env: { QLB_TEST_MODE: '1', HOME: home, QLB_HOME: qlbHome },
        config, loadConfig: () => config, home,
        registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
      };

      assert.equal(await command.execute(['b:account'], context), 3);
      assert.deepEqual(stdout, ['Codex switch - → b:account: refused: phase-pre-cutover']);
      assert.deepEqual(stderr, []);
      const after = {
        store: snapshotDatabase(db), config: db.prepare('SELECT key, value FROM config ORDER BY key').all(),
        journal: snapshotFiles(journalDir), watch: db.prepare('SELECT * FROM codex_watch ORDER BY switch_id').all(),
        files: { home: snapshotFiles(home), qlbHome: snapshotFiles(qlbHome) },
      };
      assert.deepEqual(after, before);
    } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  });
});

describe('a waiting stash and a held spend at switch time — CX16a (SAN-309)', () => {
  function heldTargetHarness(stash: 'successor' | 'none') {
    const h = switchHarness();
    h.db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(`codex.spend.b:account.${codexFingerprint(h.b)}`, '1');
    const successor = observedDocument('b', 'switch-b2');
    let posts = 0;
    const slots = {
      ...h.slots,
      // The consume transaction owns the metadata row, so this Keychain stand-in writes only the document.
      writeSlot: (id: string, document: CodexAuthDocument) => {
        h.keychain.setSync(qlbKeychainService('openai-codex', id), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(document));
      },
      findStashedSuccessor: async (accountId: string, consumedFp: string) => stash === 'successor' && accountId === 'b:account' && consumedFp === codexFingerprint(h.b)
        ? { stashId: 'b-successor', document: successor, consumedFp }
        : null,
      removeStashedSuccessor: async () => undefined,
    };
    const run = () => h.runWith({ slots: slots as never, transport: async () => { posts += 1; throw new Error('unexpected transport'); } });
    return { h, successor, run, posts: () => posts };
  }

  it('a stashed successor of a held target is adopted before the switch, and the switch publishes it', async () => {
    const { h, successor, run, posts } = heldTargetHarness('successor');
    try {
      const result = await run();
      assert.equal(result.outcome, 'ok');
      assert.equal(posts(), 0);
      const live = JSON.parse(readFileSync(h.authPath, 'utf8')) as CodexAuthDocument;
      assert.equal(codexFingerprint(live), codexFingerprint(successor));
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a held target the freshen passes without a consume is refused target-spend-held under the lock', async () => {
    const { h, run, posts } = heldTargetHarness('none');
    try {
      // The freshen returns go for the active login without consuming; only the check under the lock stands between it and a publish.
      h.store.setActiveLogin('openai-codex', 'b:account', 'import', 1_700_000_000_000);
      const result = await run();
      assert.deepEqual({ outcome: result.outcome, reason: result.reason }, { outcome: 'refused', reason: 'target-spend-held' });
      assert.equal(posts(), 0);
      assert.equal(codexIdentity(JSON.parse(readFileSync(h.authPath, 'utf8')) as CodexAuthDocument), 'a:account');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });

  it('a held target with no stashed successor is still refused spend-held, sends nothing and publishes nothing', async () => {
    const { h, run, posts } = heldTargetHarness('none');
    try {
      const result = await run();
      assert.deepEqual({ outcome: result.outcome, reason: result.reason }, { outcome: 'refused', reason: 'target-freshen-spend-held' });
      assert.equal(posts(), 0);
      assert.equal(codexIdentity(JSON.parse(readFileSync(h.authPath, 'utf8')) as CodexAuthDocument), 'a:account');
    } finally { h.store.close(); rmSync(h.root, { recursive: true, force: true }); }
  });
});

describe('published fingerprint on switch rows — CX3 (SAN-327)', () => {
  const close = (h: SwitchHarness) => { h.store.close(); rmSync(h.root, { recursive: true, force: true }); };
  /** What the C9 receipt reads: every Codex switch row through the verify-l13 evidence reader. */
  const published = (h: SwitchHarness) => withL13Transaction(h.store.dbPath, join(h.root, 'journal'), () => undefined,
    (tx) => tx.evidence(0).switches.map((row) => ({ outcome: row.outcome, publishedFp: row.publishedFp, adoptedExternal: row.adoptedExternal })));
  const steps = (h: SwitchHarness) => (h.db.prepare('SELECT steps_json FROM switch_log ORDER BY id').all() as Array<{ steps_json: string | null }>)
    .map((row) => row.steps_json === null ? null : JSON.parse(row.steps_json) as Record<string, unknown>);
  const liveFp = (h: SwitchHarness) => codexFingerprint(JSON.parse(readFileSync(h.authPath, 'utf8')) as CodexAuthDocument);

  it('a committed switch records the published fingerprint', async () => {
    // The one in the Keychain slot and in auth.json after the publish.
    const h = switchHarness();
    try {
      assert.equal((await h.run()).outcome, 'ok');
      const fp = codexFingerprint(h.b);
      assert.deepEqual(published(h), [{ outcome: 'ok', publishedFp: fp, adoptedExternal: false }]);
      assert.equal(liveFp(h), fp);
      assert.equal(h.slots.readSlot('b:account').fingerprint, fp);
      // The row holds the fingerprint and nothing else new: no token.
      assert.deepEqual(steps(h), [{ attempt: 'switch-attempt', via: 'switch', publishedFp: fp, watchedAuth: watchedOf(h), lifecycle: 'none' }]);
    } finally { close(h); }
  });

  it('a recovered commit records the journaled published fingerprint', async () => {
    const h = switchHarness();
    try {
      const j = recoveryJournal(h);
      writeFileSync(h.authPath, JSON.stringify(h.b));
      writeCodexSwitchJournal(j, { journalDir: join(h.root, 'journal') });
      assert.deepEqual(await h.recover(), { state: 'clear' });
      assert.deepEqual(published(h), [{ outcome: 'ok', publishedFp: j.target.fingerprint, adoptedExternal: false }]);
    } finally { close(h); }
  });

  it('the published fingerprint differs from a later post-publish observation when Codex rewrites the file', async () => {
    const h = switchHarness();
    try {
      assert.equal((await h.run()).outcome, 'ok');
      // Codex rewrites the file after the commit: the row keeps what landed, the watch sees the rest.
      const bPrime = observedDocument('b', 'b-rotated-after-commit');
      codexWrites(h, bPrime);
      assert.deepEqual(published(h), [{ outcome: 'ok', publishedFp: codexFingerprint(h.b), adoptedExternal: false }]);
      assert.equal(liveFp(h), codexFingerprint(bPrime));
    } finally { close(h); }
  });

  it('a Codex rewrite adopted before the commit records the landed fingerprint and adoptedExternal', async () => {
    const h = switchHarness();
    try {
      const bPrime = observedDocument('b', 'b-rotated-before-verify');
      const result = await h.runWith({ hooks: { afterRename: () => { codexWrites(h, bPrime); } } });
      assert.equal(result.outcome, 'ok');
      const fp = codexFingerprint(bPrime);
      assert.deepEqual({ live: liveFp(h), db: h.store.getCodexSlot('b:account')?.fingerprint, keychain: h.slots.readSlot('b:account').fingerprint },
        { live: fp, db: fp, keychain: fp });
      assert.deepEqual(published(h), [{ outcome: 'ok', publishedFp: fp, adoptedExternal: true }]);
      assert.deepEqual(steps(h), [{ attempt: 'switch-attempt', via: 'switch', publishedFp: fp, adoptedExternal: true, watchedAuth: watchedOf(h), lifecycle: 'none' }]);
    } finally { close(h); }
  });

  it('a recovered commit after an adopted Codex rewrite records the landed fingerprint and adoptedExternal', async () => {
    const h = switchHarness();
    try {
      const j = recoveryJournal(h);
      // QLB renamed B in, then Codex replaced it with B′ before any verify read.
      const bPrime = observedDocument('b', 'b-rotated-before-recovery');
      writeFileSync(h.authPath, JSON.stringify(bPrime));
      writeCodexSwitchJournal(j, { journalDir: join(h.root, 'journal') });
      assert.deepEqual(await h.recover(), { state: 'clear' });
      const fp = codexFingerprint(bPrime);
      assert.deepEqual({ db: h.store.getCodexSlot('b:account')?.fingerprint, keychain: h.slots.readSlot('b:account').fingerprint }, { db: fp, keychain: fp });
      assert.deepEqual(published(h), [{ outcome: 'ok', publishedFp: fp, adoptedExternal: true }]);
    } finally { close(h); }
  });

  it('an ok row whose target Keychain copy does not hold the live grant records null', async () => {
    const h = switchHarness();
    try {
      let renamed = false;
      const readSlot = h.slots.readSlot;
      h.slots.readSlot = (id: string) => (renamed && id === 'b:account' ? { document: h.a, fingerprint: codexFingerprint(h.a) } : readSlot(id));
      assert.equal((await h.runWith({ hooks: { afterRename: () => { renamed = true; } } })).outcome, 'ok');
      assert.deepEqual(published(h), [{ outcome: 'ok', publishedFp: null, adoptedExternal: false }]);
    } finally { close(h); }
  });

  /** A verified-shaped C9 attempt and evidence (as in test/codex-l13.test.ts) around one real rowBA. */
  const c9Receipt = (successorFp: string, real: L13SwitchRow) => {
    const sample = (readStart: number) => ({ readStart, readEnd: readStart + 500, valid: true, identity: 'b:account' });
    const ab: L13SwitchRow = { id: 21, ts: 995_000, publishedAt: 994_000, committedAt: 995_000, trigger: 'manual', outcome: 'ok',
      from: 'a:account', to: 'b:account', publishedFp: 'fp-b', adoptedExternal: false, verdict: 'confirmed' };
    const ba: L13SwitchRow = { id: 22, ts: 1_076_000, publishedAt: 1_075_000, committedAt: 1_076_000, trigger: 'manual', outcome: 'ok',
      from: 'b:account', to: 'a:account', publishedFp: real.publishedFp, adoptedExternal: real.adoptedExternal, verdict: 'confirmed' };
    const evidence: L13Evidence = { switchInFlight: false, switches: [ab, ba], stop: null,
      samples: [...Array.from({ length: 10 }, (_, k) => sample(995_000 + 8_000 * k)), sample(1_073_000)], aLineageTs: [], pi: 'separate',
      session: [{ sessionStartedAt: 50_000, grantFp: 'fp-a', kind: 'refused', at: 1_004_000 }], sessionCoveredTo: 1_085_000 };
    const attempt: L13Attempt = { id: 'attempt-1', beginAt: 100_000, aSlot: 'a:account', aLineageFp: 'fp-a', aGrantAt: 40_000, aJwtExp: 1_000_000,
      aSessionStartedAt: 50_000, aSessionBinding: 'bound', phase: 'refreshed', messageAfterExpAt: 1_005_000, sentAt: 1_065_500,
      forcedRefreshAt: 1_066_000, successorFp };
    return decideL13Receipt(attempt, evidence, 1_085_000);
  };

  it('Grok C9 sequence: a B→A whose published successor Codex replaced before the verify read never verifies', async () => {
    const h = switchHarness();
    try {
      assert.equal((await h.run()).outcome, 'ok');
      // The forced refresh left successor S in slot A; the manual B→A journals and renames S in.
      const successorFp = h.slots.readSlot('a:account').fingerprint;
      const control = await h.runWith({ attempt: 'back-clean' }, { target: 'a:account', trigger: 'manual' });
      assert.equal(control.outcome, 'ok');
      const clean = withL13Transaction(h.store.dbPath, join(h.root, 'journal'), () => undefined, (tx) => tx.evidence(0).switches.at(-1)!);
      // With S landed and kept, the same evidence verifies: the fixture is otherwise complete.
      assert.deepEqual(c9Receipt(successorFp, clean), { class: 'ok', code: 'verified' });
      assert.equal((await h.runWith({ attempt: 'forth-again' })).outcome, 'ok');
      // Codex writes A′ before the verify read; the adopt copies A′ into slot A's Keychain item and head.
      const aPrime = observedDocument('a', 'a-prime-before-verify');
      const back = await h.runWith({ attempt: 'back-replaced', hooks: { afterRename: () => { codexWrites(h, aPrime); } } },
        { target: 'a:account', trigger: 'manual' });
      assert.equal(back.outcome, 'ok');
      assert.equal(h.slots.readSlot('a:account').fingerprint, codexFingerprint(aPrime));
      const replaced = withL13Transaction(h.store.dbPath, join(h.root, 'journal'), () => undefined, (tx) => tx.evidence(0).switches.at(-1)!);
      assert.deepEqual(c9Receipt(successorFp, replaced), { class: 'proof-gap', code: 'published-adopted-external' });
    } finally { close(h); }
  });

  it('a not-published row records null', async () => {
    const h = switchHarness(); const mutableFs = require('node:fs') as { renameSync: typeof renameSync }; const original = mutableFs.renameSync;
    try {
      mutableFs.renameSync = ((from: Parameters<typeof original>[0], to: Parameters<typeof original>[1]) => {
        if (String(to) === h.authPath) throw new Error('fixture rename');
        return original(from, to);
      }) as typeof original;
      assert.equal((await h.run()).outcome, 'failed');
      assert.deepEqual(published(h), [{ outcome: 'failed', publishedFp: null, adoptedExternal: false }]);
    } finally { mutableFs.renameSync = original; close(h); }
  });

  it('a noop row records null', async () => {
    const h = switchHarness();
    try {
      assert.equal((await h.runWith({}, { target: 'a:account', trigger: 'manual' })).outcome, 'noop');
      assert.deepEqual(published(h), [{ outcome: 'noop', publishedFp: null, adoptedExternal: false }]);
    } finally { close(h); }
  });

  it('a refusal row records null, before and under the switch lock', async () => {
    const h = switchHarness();
    try {
      // A precondition refusal (target missing), then a refusal under the lock (the live file never settles).
      assert.equal((await h.runWith({ attempt: 'refused-precondition' }, { target: 'c:account', trigger: 'manual' })).outcome, 'refused');
      const writing = await h.runWith({ attempt: 'refused-locked', readLive: async () => ({ status: 'unstable' }) });
      assert.deepEqual({ outcome: writing.outcome, reason: writing.reason }, { outcome: 'refused', reason: 'codex-writing' });
      assert.deepEqual(published(h), [{ outcome: 'refused', publishedFp: null, adoptedExternal: false }, { outcome: 'refused', publishedFp: null, adoptedExternal: false }]);
    } finally { close(h); }
  });

  it('a fence-resolution row records null', async () => {
    // D8: though it carries the fence's published_at.
    const h = switchHarness();
    try {
      assert.equal((await h.run()).outcome, 'ok');
      const switchId = (h.db.prepare('SELECT MAX(id) AS id FROM switch_log').get() as { id: number }).id;
      const fence: CodexRecoveryFence = { v: 1, switchId, attempt: 'fence-attempt', from: 'a:account', to: 'b:account', publishedAt: 1,
        reason: 'slot-split', involvedAccounts: ['a:account', 'b:account'], since: 2 };
      h.store.setRecoveryFence(fence);
      h.store.commitFenceResolution({ fence, effect: { outcome: 'ok' }, attempt: fence.attempt, now: 3 });
      assert.deepEqual(published(h), [{ outcome: 'ok', publishedFp: codexFingerprint(h.b), adoptedExternal: false }, { outcome: 'ok', publishedFp: null, adoptedExternal: false }]);
    } finally { close(h); }
  });

  const insertRows = (h: SwitchHarness, stepsJsons: Array<string | null>) => {
    const insert = h.db.prepare(`INSERT INTO switch_log (ts, provider, from_account, to_account, trigger, outcome, steps_json, published_at, committed_at)
      VALUES (1, 'openai-codex', 'a:account', 'b:account', 'manual', 'ok', ?, 1, 1)`);
    for (const stepsJson of stepsJsons) insert.run(stepsJson);
  };

  it('an old row reads null', () => {
    const h = switchHarness();
    try {
      insertRows(h, ['{"attempt":"before-cx3","via":"switch"}']);
      assert.deepEqual(published(h), [{ outcome: 'ok', publishedFp: null, adoptedExternal: false }]);
    } finally { close(h); }
  });

  it('a NULL, malformed or non-text steps_json reads null', () => {
    const h = switchHarness();
    try {
      insertRows(h, [null, '{not json', '{"attempt":"x","via":"switch","publishedFp":7}']);
      assert.deepEqual(published(h).map((row) => row.publishedFp), [null, null, null]);
    } finally { close(h); }
  });
});

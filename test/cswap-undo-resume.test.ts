import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { credentialWithRefresh } from '../test-support/claude-fixtures';
import { credentialFingerprint } from '../src/anthropic-oauth';
import { undoLineageMatchCheck } from '../src/checks/undo-lineage-match';
import { runUndoCswapCommand } from '../src/commands/undo-cswap';
import { productionTryAcquireLock } from '../src/cswap-agent';
import type { CswapSequenceMember, HandBackDestinationState, HandBackPlan, QlbAddArtifact, QlbAddSlotPlan } from '../src/cswap-undo';
import { beginCutover, markDrillBegan, phase, transition } from '../src/lifecycle';
import { openCutoverWindow } from '../test-support/drill-facts';
import type { CommandContext } from '../src/registry';
import { openStore, openStoreConnection } from '../src/store';

interface Account { accountId: string; number: number; email: string; refresh: string }

const A: Account = { accountId: 'account-a', number: 1, email: 'a@example.test', refresh: 'refresh-a' };
const Q: Account = { accountId: 'account-q', number: 2, email: 'q@example.test', refresh: 'refresh-q' };
const C: Account = { accountId: 'account-c', number: 3, email: 'c@example.test', refresh: 'refresh-c' };
const Q_ITEM = 'account-2-q@example.test';
const Q_ADDED_AT = Date.UTC(2026, 11, 4, 9, 30, 15, 250);
const Q_OAUTH = { accountUuid: Q.accountId, emailAddress: Q.email, organizationUuid: 'org-q', organizationName: 'Org Q' };
const Q_MEMBER: CswapSequenceMember = {
  email: Q.email, uuid: Q.accountId, organizationUuid: 'org-q', organizationName: 'Org Q', added: '2026-12-04T09:30:15Z',
};
const Z_MEMBER: CswapSequenceMember = {
  email: 'z@example.test', uuid: 'account-z', organizationUuid: 'org-z', organizationName: 'Org Z', added: '2025-01-01T00:00:00Z',
};
const Z_CONFIG = JSON.stringify({ oauthAccount: { accountUuid: 'account-z', emailAddress: Q.email } });

class RecordingKeychain {
  readonly writes: Array<{ service: string; account: string }> = [];
  reads = 0;
  private readonly values = new Map<string, string>();

  async set(service: string, account: string, value: string): Promise<void> {
    this.writes.push({ service, account });
    this.values.set(`${service}\0${account}`, value);
  }

  async get(service: string, account: string): Promise<string> {
    this.reads += 1;
    const value = this.values.get(`${service}\0${account}`);
    if (value === undefined) throw new Error('item not found');
    return value;
  }

  cswapWrites(item?: string): number {
    return this.writes.filter(({ service, account }) => service === 'claude-swap' && (item === undefined || account === item)).length;
  }
}

interface Fixture {
  root: string;
  home: string;
  backup: string;
  dbPath: string;
  sequencePath: string;
  keychain: RecordingKeychain;
  output: string[];
  active: Account;
}

interface FixtureOptions {
  active: 'imported' | 'qlb-add';
  qEmail?: string | null;
  qConfig?: Record<string, unknown>;
  qDead?: boolean;
  cDead?: boolean;
}

function memberOf(account: Account): CswapSequenceMember {
  return { email: account.email, uuid: account.accountId, organizationUuid: '', organizationName: '', added: '2025-01-01T00:00:00Z' };
}

function current(account: Account): string {
  return credentialWithRefresh(account.accountId, account.refresh);
}

function configPath(f: Fixture, account: Account = Q): string {
  return join(f.backup, 'configs', `.claude-config-${account.number}-${account.email}.json`);
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

function sequenceOf(f: Fixture): { activeAccountNumber: number; sequence: number[]; accounts: Record<string, unknown> } {
  return readJson(f.sequencePath) as never;
}

function writeSequence(f: Fixture, mutate: (sequence: ReturnType<typeof sequenceOf>) => void): void {
  const sequence = sequenceOf(f);
  mutate(sequence);
  writeFileSync(f.sequencePath, JSON.stringify(sequence));
}

function fixture(options: FixtureOptions): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'qlb-cswap-resume-'));
  const home = join(root, 'home');
  const backup = join(home, '.claude-swap-backup');
  const f: Fixture = {
    root, home, backup,
    dbPath: join(home, '.qlb', 'qlb.db'),
    sequencePath: join(backup, 'sequence.json'),
    keychain: new RecordingKeychain(),
    output: [],
    active: options.active === 'qlb-add' ? Q : A,
  };
  mkdirSync(join(backup, 'configs'), { recursive: true });
  mkdirSync(join(backup, 'credentials'));
  const store = openStore(f.dbPath);
  try {
    beginCutover(store, 1);
    assert.equal(transition(store, 'cutover', 2).ok, true);
    openCutoverWindow(store, 2);
    assert.equal(markDrillBegan(store, 3).ok, true);
  } finally { store.close(); }
  const db = openStoreConnection(f.dbPath);
  try {
    for (const account of [A, Q, C]) {
      const isQ = account === Q;
      db.prepare(`INSERT INTO claude_slots (account_id, slot_num, email, config_json, fingerprint, added_at, source, dead)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        account.accountId, account.number, isQ && options.qEmail !== undefined ? options.qEmail : account.email,
        JSON.stringify({ oauthAccount: isQ ? options.qConfig ?? Q_OAUTH : { accountUuid: account.accountId, emailAddress: account.email } }),
        credentialFingerprint(current(account)), isQ ? Q_ADDED_AT : 1, isQ ? 'qlb-add' : 'cswap-import',
        (isQ && options.qDead) || (account === C && options.cDead) ? 1 : 0,
      );
      void f.keychain.set(`qlb:anthropic:${account.accountId}`, 'qlb', current(account));
    }
    db.prepare("INSERT INTO active_login (provider, account_id, since, set_by) VALUES ('anthropic', ?, 1, 'test')").run(f.active.accountId);
  } finally { db.close(); }
  for (const account of [A, C]) {
    void f.keychain.set('claude-swap', `account-${account.number}-${account.email}`, current(account));
    writeFileSync(configPath(f, account), JSON.stringify({ oauthAccount: { accountUuid: account.accountId, emailAddress: account.email } }));
  }
  writeFileSync(f.sequencePath, JSON.stringify({
    activeAccountNumber: A.number,
    lastUpdated: '2025-01-01T00:00:00Z',
    sequence: [A.number, C.number],
    accounts: { [A.number]: memberOf(A), [C.number]: memberOf(C) },
  }));
  f.keychain.writes.length = 0;
  f.keychain.reads = 0;
  return f;
}

function close(f: Fixture): void {
  rmSync(f.root, { recursive: true, force: true });
}

function context(f: Fixture, env: Record<string, string> = {}): CommandContext {
  return {
    stdout: (line) => f.output.push(line),
    stderr: (line) => f.output.push(`ERR:${line}`),
    env: { QLB_TEST_MODE: '1', QLB_HOME: f.home, HOME: f.home, USER: 'fixture-user', ...env },
    config: { dbPath: f.dbPath, cswapSequencePath: f.sequencePath } as CommandContext['config'],
    loadConfig: () => { throw new Error('not used'); },
    home: f.home,
    registerSecret: () => undefined,
    deliverSecret: () => undefined,
    knownSecrets: () => [],
  };
}

type UndoDependencies = NonNullable<Parameters<typeof runUndoCswapCommand>[2]>;

async function run(f: Fixture, args: string[], overrides: Partial<UndoDependencies> = {}, env: Record<string, string> = {}): Promise<number> {
  let now = 10;
  f.output.length = 0;
  return runUndoCswapCommand(args, context(f, env), {
    keychain: f.keychain,
    backupDir: f.backup,
    bootoutQlbAgent: () => ({ ok: true }),
    listQlbPids: () => [],
    listHeldLocks: () => [],
    pendingStash: () => null,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    deleteEnc: (path) => rmSync(path, { force: true }),
    withActiveLocks: async (fn) => fn(),
    readActiveCredential: async () => ({
      credential: await f.keychain.get(`qlb:anthropic:${f.active.accountId}`, 'qlb'),
      accountId: f.active.accountId,
    }),
    resyncActive: async () => undefined,
    moveQlbPlist: () => ({ ok: true }),
    cswapAgent: { restorePlist: () => ({ ok: true }) },
    ...overrides,
  });
}

const undo = (f: Fixture, overrides?: Partial<UndoDependencies>) => run(f, ['--json'], overrides);
const resume = (f: Fixture, overrides?: Partial<UndoDependencies>) => run(f, ['--resume', '--json'], overrides);
const dryRun = (f: Fixture) => run(f, ['--dry-run', '--json']);

function lastJson<T = HandBackPlan & Record<string, unknown>>(f: Fixture): T {
  return JSON.parse(f.output.at(-1)!) as T;
}

function qEntry(plan: HandBackPlan): QlbAddSlotPlan {
  const entry = plan.slots.find((slot) => slot.accountNumber === Q.number);
  assert.ok(entry && entry.source === 'qlb-add', 'the plan has a qlb-add entry for slot 2');
  return entry;
}

function lifecycleState(f: Fixture): string {
  const store = openStore(f.dbPath);
  try { return phase(store).state; } finally { store.close(); }
}

async function assertHandedBack(f: Fixture, credential = current(Q)): Promise<void> {
  assert.equal(await f.keychain.get('claude-swap', Q_ITEM), credential);
  assert.deepEqual(readJson(configPath(f)), { oauthAccount: Q_OAUTH });
  const sequence = sequenceOf(f);
  assert.deepEqual(sequence.accounts[String(Q.number)], Q_MEMBER);
  assert.deepEqual(sequence.accounts[String(A.number)], memberOf(A));
  assert.deepEqual(sequence.accounts[String(C.number)], memberOf(C));
  assert.deepEqual(sequence.sequence, [A.number, Q.number, C.number]);
  assert.equal(sequence.activeAccountNumber, f.active.number);
  assert.equal(lifecycleState(f), 'rolled-back');
}

async function crashBeforeMemberWrite(f: Fixture): Promise<void> {
  const release = await productionTryAcquireLock(join(f.backup, '.lock'));
  assert.ok(release, 'fixture holds the C-swap sequence lock');
  try {
    assert.equal(await undo(f), 1, f.output.join('\n'));
  } finally { await release(); }
  assert.equal(lifecycleState(f), 'undoing');
  assert.equal(await f.keychain.get('claude-swap', Q_ITEM), current(Q));
  assert.deepEqual(readJson(configPath(f)), { oauthAccount: Q_OAUTH });
  assert.equal(String(Q.number) in sequenceOf(f).accounts, false);
  f.keychain.writes.length = 0;
}

function fileOrNull(path: string): string | null {
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

function drillRecorded(f: Fixture): boolean {
  const db = openStoreConnection(f.dbPath);
  try { return db.prepare("SELECT 1 FROM config WHERE key = 'drill.undoDryRunAt'").get() !== undefined; } finally { db.close(); }
}

describe('undo cswap: the planner classifies qlb-add slots from three artifacts (S48, T5b)', () => {
  it('HIGH 6, inactive: a crash before the member write resumes with exactly the member write', async () => {
    const f = fixture({ active: 'imported' });
    try {
      await crashBeforeMemberWrite(f);
      const config = readFileSync(configPath(f), 'utf8');
      assert.equal(await resume(f), 0, f.output.join('\n'));
      const entry = qEntry(lastJson(f));
      assert.deepEqual([entry.action, entry.writes], ['create', ['member']]);
      assert.equal(f.keychain.cswapWrites(Q_ITEM), 0);
      assert.equal(readFileSync(configPath(f), 'utf8'), config);
      await assertHandedBack(f);
    } finally { close(f); }
  });

  it('HIGH 6, active: the same crash for C-swap\'s active slot resumes under the default validator and sets the active number', async () => {
    const f = fixture({ active: 'qlb-add' });
    try {
      await crashBeforeMemberWrite(f);
      assert.equal(await resume(f), 0, f.output.join('\n'));
      const entry = qEntry(lastJson(f));
      assert.deepEqual([entry.action, entry.writes], ['create', ['member']]);
      assert.equal(f.keychain.cswapWrites(Q_ITEM), 0);
      await assertHandedBack(f);
      assert.equal(sequenceOf(f).activeAccountNumber, Q.number);
    } finally { close(f); }
  });

  it('4.3 item 5: a resume planned at L exports the native rotation L′ that the active hold adopts', async () => {
    const f = fixture({ active: 'qlb-add' });
    try {
      await crashBeforeMemberWrite(f);
      const rotated = credentialWithRefresh(Q.accountId, 'refresh-q-native');
      assert.equal(await resume(f, {
        readActiveCredential: async () => ({ credential: rotated, accountId: Q.accountId }),
        resyncActive: async (accountId, credential) => f.keychain.set(`qlb:anthropic:${accountId}`, 'qlb', credential),
      }), 0, f.output.join('\n'));
      const entry = qEntry(lastJson(f));
      assert.deepEqual([entry.action, entry.writes], ['create', ['member']]);
      assert.equal(entry.fingerprint, credentialFingerprint(current(Q))!.slice(0, 'sha256:'.length + 12));
      assert.equal(f.keychain.cswapWrites(Q_ITEM), 1);
      assert.equal(await f.keychain.get('claude-swap', `${Q_ITEM}.prev`), current(Q));
      await assertHandedBack(f, rotated);
    } finally { close(f); }
  });

  const conflicts: Array<{ name: string; refused: string; path: (f: Fixture) => string; seed: (f: Fixture) => void }> = [
    { name: 'another account\'s member at the slot number', refused: 'sequence-member-conflict', path: (f) => f.sequencePath,
      seed: (f) => writeSequence(f, (s) => { s.accounts['2'] = Z_MEMBER; s.sequence = [A.number, Q.number, C.number]; }) },
    { name: 'another account\'s config file', refused: 'qlb-add-config-conflict', path: (f) => configPath(f),
      seed: (f) => writeFileSync(configPath(f), Z_CONFIG) },
    { name: 'the same account at another number', refused: 'sequence-member-conflict', path: (f) => f.sequencePath,
      seed: (f) => writeSequence(f, (s) => { s.accounts['7'] = Q_MEMBER; s.sequence = [A.number, C.number, 7]; }) },
    { name: 'the same account uuid at another number', refused: 'sequence-member-conflict', path: (f) => f.sequencePath,
      seed: (f) => writeSequence(f, (s) => { s.accounts['7'] = { ...Q_MEMBER, email: 'old@example.test', organizationUuid: 'org-old' }; }) },
    { name: 'the same email and organization at another number', refused: 'sequence-member-conflict', path: (f) => f.sequencePath,
      seed: (f) => writeSequence(f, (s) => { s.accounts['7'] = { ...Q_MEMBER, uuid: 'account-z' }; }) },
  ];
  for (const active of ['imported', 'qlb-add'] as const) {
    it(`HIGH 6, conflict (${active} active): a conflicting config or member refuses before the fence with no destination write`, async () => {
      for (const conflict of conflicts) {
        const f = fixture({ active });
        try {
          conflict.seed(f);
          const config = fileOrNull(configPath(f));
          const sequence = readFileSync(f.sequencePath, 'utf8');
          const refusal = { refused: conflict.refused, slots: [{ accountNumber: Q.number, email: Q.email }], conflictPath: conflict.path(f) };
          assert.equal(await dryRun(f), 3, `${conflict.name}: ${f.output.join('\n')}`);
          assert.deepEqual(lastJson(f), { dryRun: true, ...refusal, nextStep: 'qlb undo cswap --dry-run' }, conflict.name);
          let bootouts = 0;
          assert.equal(await undo(f, { bootoutQlbAgent: () => { bootouts += 1; return { ok: true }; } }), 3, `${conflict.name}: ${f.output.join('\n')}`);
          assert.deepEqual(lastJson(f), { dryRun: false, ...refusal, nextStep: 'qlb undo cswap' }, conflict.name);
          assert.equal(f.keychain.reads, 0, `${conflict.name}: a conflict refuses before any credential read`);
          assert.equal(bootouts, 0, `${conflict.name}: a conflict refuses before the QLB agent stops`);
          assert.equal(lifecycleState(f), 'cutover', conflict.name);
          assert.equal(f.keychain.cswapWrites(), 0, conflict.name);
          assert.equal(fileOrNull(configPath(f)), config, conflict.name);
          assert.equal(readFileSync(f.sequencePath, 'utf8'), sequence, conflict.name);
        } finally { close(f); }
      }
    });
  }

  it('a same-email account in another organization at another number is not a conflict', async () => {
    const f = fixture({ active: 'imported' });
    try {
      const other = { ...Q_MEMBER, uuid: 'account-q-work', organizationUuid: 'org-work', organizationName: 'Work' };
      writeSequence(f, (s) => { s.accounts['7'] = other; s.sequence = [A.number, C.number, 7]; });
      assert.equal(await undo(f), 0, f.output.join('\n'));
      assert.deepEqual(sequenceOf(f).accounts['2'], Q_MEMBER);
      assert.deepEqual(sequenceOf(f).accounts['7'], other);
      assert.deepEqual(sequenceOf(f).sequence, [A.number, Q.number, C.number, 7]);
    } finally { close(f); }
  });

  it('a member conflict that lands after the check refuses before the slot\'s first write, and resume names it until a repair completes', async () => {
    const f = fixture({ active: 'qlb-add' });
    try {
      const refusal = {
        dryRun: false, refused: 'sequence-member-conflict', slots: [{ accountNumber: Q.number, email: Q.email }],
        conflictPath: f.sequencePath, nextStep: 'qlb undo cswap --resume',
      };
      assert.equal(await undo(f, { resyncActive: async () => writeSequence(f, (s) => { s.accounts['2'] = Z_MEMBER; }) }), 3, f.output.join('\n'));
      assert.deepEqual(lastJson(f), refusal);
      assert.equal(lifecycleState(f), 'undoing');
      assert.equal(f.keychain.cswapWrites(), 0);
      assert.equal(fileOrNull(configPath(f)), null);

      assert.equal(await resume(f), 3, f.output.join('\n'));
      assert.deepEqual(lastJson(f), refusal);
      assert.equal(await run(f, ['--resume']), 3);
      assert.deepEqual(f.output, [
        `ERR:qlb undo cswap: refused: sequence-member-conflict slot 2 (q@example.test); next: resolve the conflicting C-swap entry in ${f.sequencePath}, then run qlb undo cswap --resume`,
      ]);
      assert.equal(f.keychain.cswapWrites(), 0);

      writeSequence(f, (s) => { delete s.accounts['2']; });
      assert.equal(await resume(f), 0, f.output.join('\n'));
      assert.deepEqual(qEntry(lastJson(f)).writes, ['keychain', 'config', 'member']);
      await assertHandedBack(f);
    } finally { close(f); }
  });

  const KEYCHAIN = ['missing', 'match', 'rotated', 'malformed'] as const;
  const CONFIG = ['missing', 'match', 'conflict'] as const;
  const MEMBER = ['missing', 'match', 'outside-sequence', 'conflict'] as const;
  type State = { keychain: typeof KEYCHAIN[number]; config: typeof CONFIG[number]; member: typeof MEMBER[number] };

  async function seed(f: Fixture, state: State): Promise<void> {
    const item = { missing: null, match: current(Q), rotated: credentialWithRefresh(Q.accountId, 'refresh-q-stale'), malformed: 'not-a-credential' }[state.keychain];
    if (item !== null) await f.keychain.set('claude-swap', Q_ITEM, item);
    if (state.config === 'match') writeFileSync(configPath(f), JSON.stringify({ oauthAccount: Q_OAUTH }));
    if (state.config === 'conflict') writeFileSync(configPath(f), Z_CONFIG);
    if (state.member !== 'missing') {
      writeSequence(f, (s) => {
        s.accounts['2'] = state.member === 'conflict' ? Z_MEMBER : Q_MEMBER;
        s.sequence = state.member === 'outside-sequence' ? [A.number, C.number] : [A.number, Q.number, C.number];
      });
    }
    f.keychain.writes.length = 0;
  }

  function expected(state: State): { refused: string } | { action: string; writes: QlbAddArtifact[]; destinationState: HandBackDestinationState } {
    if (state.config === 'conflict') return { refused: 'qlb-add-config-conflict' };
    if (state.member === 'conflict') return { refused: 'sequence-member-conflict' };
    const writes: QlbAddArtifact[] = [];
    if (state.keychain !== 'match') writes.push('keychain');
    if (state.config === 'missing') writes.push('config');
    if (state.member !== 'match') writes.push('member');
    return { action: writes.length > 0 ? 'create' : 'noop', writes, destinationState: state.keychain };
  }

  it('exhaustive: every one of the 48 artifact states plans its §4.6 action or refusal, and every plan converges to noop', async () => {
    const tally = { states: 0, refused: 0, converged: 0 };
    for (const active of ['imported', 'qlb-add'] as const) {
      for (const keychain of KEYCHAIN) for (const config of CONFIG) for (const member of MEMBER) {
        const state = { keychain, config, member };
        const label = `${active} active, ${keychain}/${config}/${member}`;
        const want = expected(state);
        const f = fixture({ active });
        try {
          await seed(f, state);
          tally.states += 1;
          if ('refused' in want) {
            const sequence = readFileSync(f.sequencePath, 'utf8');
            const configBytes = fileOrNull(configPath(f));
            assert.equal(await dryRun(f), 3, label);
            assert.equal(lastJson<{ refused: string }>(f).refused, want.refused, label);
            assert.equal(await undo(f), 3, label);
            assert.equal(lastJson<{ refused: string }>(f).refused, want.refused, label);
            assert.equal(lifecycleState(f), 'cutover', label);
            assert.equal(f.keychain.cswapWrites(), 0, label);
            assert.equal(readFileSync(f.sequencePath, 'utf8'), sequence, label);
            assert.equal(fileOrNull(configPath(f)), configBytes, label);
            tally.refused += 1;
            continue;
          }
          assert.equal(await dryRun(f), 0, `${label}: ${f.output.join('\n')}`);
          const planned = qEntry(lastJson(f));
          assert.deepEqual({ action: planned.action, writes: planned.writes, destinationState: planned.destinationState }, want, label);
          assert.equal(await undo(f), 0, `${label}: ${f.output.join('\n')}`);
          await assertHandedBack(f);
          assert.equal(await dryRun(f), 0, label);
          const replanned = lastJson(f);
          const again = qEntry(replanned);
          assert.deepEqual([again.action, again.writes, again.destinationState, replanned.deleteEnc], ['noop', [], 'match', []], label);
          tally.converged += 1;
        } finally { close(f); }
      }
    }
    assert.deepEqual(tally, { states: 96, refused: 48, converged: 48 });
  });

  it('a dry run plans one create entry carrying every S48 field and the stale encrypted credential to delete', async () => {
    const f = fixture({ active: 'imported' });
    try {
      const enc = join(f.backup, 'credentials', `.creds-2-${Q.email}.enc`);
      writeFileSync(enc, Buffer.from(credentialWithRefresh(Q.accountId, 'refresh-q-stale')).toString('base64'));
      assert.equal(await dryRun(f), 0, f.output.join('\n'));
      const plan = lastJson(f);
      assert.deepEqual(plan.slots.filter((slot) => slot.action === 'create'), [{
        accountId: Q.accountId, accountNumber: Q.number, email: Q.email, item: Q_ITEM, source: 'qlb-add',
        action: 'create', destinationState: 'missing', fingerprint: credentialFingerprint(current(Q))!.slice(0, 'sha256:'.length + 12),
        writes: ['keychain', 'config', 'member'], oauthAccount: Q_OAUTH, member: Q_MEMBER,
      }]);
      assert.deepEqual(plan.deleteEnc, [enc]);
      assert.deepEqual(plan.skippedDead, []);
      assert.equal(await run(f, ['--dry-run']), 0);
      assert.ok(f.output.includes(`slot 2: create account-2-q@example.test (writes: keychain, config, member) fingerprint=${qEntry(plan).fingerprint}`), f.output.join('\n'));
    } finally { close(f); }
  });

  it('a real undo creates and verifies the entry, and undo:lineage-match is then PASS', async () => {
    const f = fixture({ active: 'imported' });
    try {
      writeFileSync(join(f.backup, 'credentials', `.creds-2-${Q.email}.enc`), Buffer.from(current(Q)).toString('base64'));
      assert.equal(await undo(f), 0, f.output.join('\n'));
      await assertHandedBack(f);
      assert.equal(existsSync(join(f.backup, 'credentials', `.creds-2-${Q.email}.enc`)), false);
      const check = (sequencePath = f.sequencePath) => undoLineageMatchCheck(f.dbPath, { available: true, phase: 'rolled-back' }, f.keychain, sequencePath);
      assert.deepEqual(await check(), { name: 'undo:lineage-match', level: 'PASS', message: 'all undo credential lineages match' });
      const custom = join(f.backup, 'custom-sequence.json');
      renameSync(f.sequencePath, custom);
      assert.deepEqual(await check(custom), { name: 'undo:lineage-match', level: 'PASS', message: 'all undo credential lineages match' });
      renameSync(custom, f.sequencePath);

      const sequence = readFileSync(f.sequencePath, 'utf8');
      writeSequence(f, (s) => { delete s.accounts['2']; });
      assert.deepEqual(await check(), { name: 'undo:lineage-match', level: 'FAIL', message: 'slot 2: C-swap sequence member missing' });
      writeFileSync(f.sequencePath, sequence);
      rmSync(configPath(f));
      assert.deepEqual(await check(), { name: 'undo:lineage-match', level: 'FAIL', message: 'slot 2: C-swap config missing' });
      writeFileSync(configPath(f), Z_CONFIG);
      assert.deepEqual(await check(), { name: 'undo:lineage-match', level: 'FAIL', message: 'refused: qlb-add-config-conflict' });
    } finally { close(f); }
  });

  it('a dead active qlb-add slot is refused before any credential read or fence', async () => {
    const f = fixture({ active: 'qlb-add', qDead: true });
    try {
      const refusal = { refused: 'qlb-add-dead-active', slots: [{ accountNumber: Q.number, email: Q.email }] };
      assert.equal(await dryRun(f), 3, f.output.join('\n'));
      assert.deepEqual(lastJson(f), { dryRun: true, ...refusal });
      assert.equal(await undo(f), 3, f.output.join('\n'));
      assert.deepEqual(lastJson(f), { dryRun: false, ...refusal });
      assert.equal(f.keychain.reads, 0);
      assert.equal(lifecycleState(f), 'cutover');
    } finally { close(f); }
  });

  it('a dead inactive qlb-add slot and a dead imported slot are both listed in skippedDead', async () => {
    const f = fixture({ active: 'imported', qDead: true, cDead: true });
    try {
      assert.equal(await dryRun(f), 0, f.output.join('\n'));
      const plan = lastJson(f);
      assert.deepEqual(plan.slots.map((slot) => slot.accountNumber), [A.number]);
      assert.deepEqual(plan.skippedDead, [
        { accountId: Q.accountId, accountNumber: Q.number, email: Q.email },
        { accountId: C.accountId, accountNumber: C.number, email: C.email },
      ]);
      assert.equal(await run(f, ['--dry-run']), 0);
      assert.deepEqual(f.output.filter((line) => line.startsWith('skip')), ['skip dead slot 2 (q@example.test)', 'skip dead slot 3 (c@example.test)']);
    } finally { close(f); }
  });

  it('a qlb-add slot with no email in the row or its oauthAccount is refused, and the oauthAccount email fills a missing row email', async () => {
    const { emailAddress: _omitted, ...noEmail } = Q_OAUTH;
    const missing = fixture({ active: 'imported', qEmail: null, qConfig: noEmail });
    try {
      assert.equal(await dryRun(missing), 3, missing.output.join('\n'));
      assert.deepEqual(lastJson(missing), { dryRun: true, refused: 'qlb-add-email-missing', slots: [{ accountNumber: Q.number, email: '' }] });
      assert.equal(await run(missing, ['--dry-run']), 3);
      assert.deepEqual(missing.output, ['ERR:qlb undo cswap: refused: qlb-add-email-missing slot 2 (no email)']);
    } finally { close(missing); }

    const fallback = fixture({ active: 'qlb-add', qEmail: null });
    try {
      assert.equal(await undo(fallback), 0, fallback.output.join('\n'));
      await assertHandedBack(fallback);
    } finally { close(fallback); }
  });

  it('a qlb-add row whose oauthAccount names another account or email is refused before any write', async () => {
    for (const qConfig of [{ ...Q_OAUTH, accountUuid: 'account-z' }, { ...Q_OAUTH, emailAddress: 'z@example.test' }]) {
      const f = fixture({ active: 'imported', qConfig });
      try {
        assert.equal(await undo(f), 3, f.output.join('\n'));
        assert.deepEqual(lastJson(f), { dryRun: false, refused: 'qlb-add-identity-mismatch', slots: [{ accountNumber: Q.number, email: Q.email }] });
        assert.equal(f.keychain.cswapWrites(), 0);
        assert.equal(lifecycleState(f), 'cutover');
      } finally { close(f); }
    }
  });

  const malformedSequences: Array<{ name: string; mutate: (s: Record<string, unknown>) => void }> = [
    { name: 'a string sequence', mutate: (s) => { s.sequence = '1,3'; } },
    { name: 'an object sequence', mutate: (s) => { s.sequence = { 0: 1, 1: 3 }; } },
    { name: 'a string account number', mutate: (s) => { s.sequence = [1, '3']; } },
    { name: 'no sequence field', mutate: (s) => { delete s.sequence; } },
  ];
  it('a qlb-add slot refuses a malformed sequence[] before the fence, with no write and no drill record', async () => {
    for (const malformed of malformedSequences) {
      const f = fixture({ active: 'imported' });
      try {
        writeSequence(f, (s) => malformed.mutate(s as unknown as Record<string, unknown>));
        const sequence = readFileSync(f.sequencePath, 'utf8');
        const refused = ['ERR:qlb undo cswap: refused: C-swap sequence.json is malformed'];
        assert.equal(await run(f, ['--dry-run', '--record-drill'], {}, { QLB_FAULT_INJECTION: '1' }), 3, malformed.name);
        assert.deepEqual(f.output, refused, malformed.name);
        assert.equal(drillRecorded(f), false, malformed.name);
        assert.equal(await undo(f), 3, malformed.name);
        assert.deepEqual(f.output, refused, malformed.name);
        assert.equal(f.keychain.reads, 0, malformed.name);
        assert.equal(lifecycleState(f), 'cutover', malformed.name);
        assert.equal(f.keychain.cswapWrites(), 0, malformed.name);
        assert.equal(fileOrNull(configPath(f)), null, malformed.name);
        assert.equal(readFileSync(f.sequencePath, 'utf8'), sequence, malformed.name);
      } finally { close(f); }
    }
  });

  it('two qlb-add slots that C-swap would name as one account refuse before any read or write', async () => {
    const f = fixture({ active: 'imported' });
    try {
      const db = openStoreConnection(f.dbPath);
      try {
        db.prepare("UPDATE claude_slots SET source = 'qlb-add', email = ?, config_json = ?, added_at = ? WHERE account_id = ?").run(
          Q.email, JSON.stringify({ oauthAccount: { ...Q_OAUTH, accountUuid: C.accountId } }), Q_ADDED_AT, C.accountId,
        );
      } finally { db.close(); }
      writeSequence(f, (s) => { delete s.accounts[String(C.number)]; s.sequence = [A.number]; });
      const sequence = readFileSync(f.sequencePath, 'utf8');
      const refusal = { refused: 'qlb-add-duplicate-account', slots: [{ accountNumber: Q.number, email: Q.email }, { accountNumber: C.number, email: Q.email }] };
      assert.equal(await dryRun(f), 3, f.output.join('\n'));
      assert.deepEqual(lastJson(f), { dryRun: true, ...refusal });
      assert.equal(await undo(f), 3, f.output.join('\n'));
      assert.deepEqual(lastJson(f), { dryRun: false, ...refusal });
      assert.equal(await run(f, []), 3);
      assert.deepEqual(f.output, ['ERR:qlb undo cswap: refused: qlb-add-duplicate-account slot 2 (q@example.test), 3 (q@example.test)']);
      assert.equal(f.keychain.reads, 0);
      assert.equal(lifecycleState(f), 'cutover');
      assert.equal(f.keychain.cswapWrites(), 0);
      assert.equal(readFileSync(f.sequencePath, 'utf8'), sequence);
    } finally { close(f); }
  });

  it('a migrated Pi provider is still refused by name when a qlb-add slot is present', async () => {
    const f = fixture({ active: 'qlb-add' });
    try {
      const store = openStore(f.dbPath);
      try { store.setConfig('pi.openai-codex.state', 'migrated'); } finally { store.close(); }
      assert.equal(await run(f, ['--dry-run']), 3);
      assert.deepEqual(f.output, ['ERR:qlb undo cswap: refused: migrated Pi provider openai-codex']);
      assert.equal(f.keychain.reads, 0);
    } finally { close(f); }
  });
});

describe('undo cswap: a qlb-add hand-back touches only its own C-swap data (T5b, Sol P1s)', () => {
  it('a matching active member replaced during the active resync refuses before C-swap points at the other account', async () => {
    const f = fixture({ active: 'qlb-add' });
    try {
      writeSequence(f, (s) => { s.accounts['2'] = Q_MEMBER; s.sequence = [A.number, Q.number, C.number]; });
      assert.equal(await undo(f, { resyncActive: async () => writeSequence(f, (s) => { s.accounts['2'] = Z_MEMBER; }) }), 3, f.output.join('\n'));
      assert.deepEqual(lastJson(f), {
        dryRun: false, refused: 'sequence-member-conflict', slots: [{ accountNumber: Q.number, email: Q.email }],
        conflictPath: f.sequencePath, nextStep: 'qlb undo cswap --resume',
      });
      assert.equal(sequenceOf(f).activeAccountNumber, A.number, 'C-swap still names the account it named before');
      assert.deepEqual(sequenceOf(f).accounts['2'], Z_MEMBER);
      assert.equal(lifecycleState(f), 'undoing');

      writeSequence(f, (s) => { s.accounts['2'] = Q_MEMBER; });
      assert.equal(await resume(f), 0, f.output.join('\n'));
      await assertHandedBack(f);
    } finally { close(f); }
  });

  it('a hand-back deletes only the encrypted fallback named for its own number and email', async () => {
    const f = fixture({ active: 'imported' });
    try {
      const own = join(f.backup, 'credentials', `.creds-2-${Q.email}.enc`);
      const foreign = join(f.backup, 'credentials', '.creds-2-foreign@example.test.enc');
      writeFileSync(own, Buffer.from(credentialWithRefresh(Q.accountId, 'refresh-q-stale')).toString('base64'));
      const foreignBytes = Buffer.from(credentialWithRefresh('account-foreign', 'refresh-foreign')).toString('base64');
      writeFileSync(foreign, foreignBytes);

      assert.equal(await dryRun(f), 0, f.output.join('\n'));
      assert.deepEqual(lastJson(f).deleteEnc, [own]);
      assert.equal(await undo(f), 0, f.output.join('\n'));
      await assertHandedBack(f);
      assert.equal(existsSync(own), false);
      assert.equal(fileOrNull(foreign), foreignBytes);
      assert.deepEqual(await undoLineageMatchCheck(f.dbPath, { available: true, phase: 'rolled-back' }, f.keychain, f.sequencePath),
        { name: 'undo:lineage-match', level: 'PASS', message: 'all undo credential lineages match' });
    } finally { close(f); }
  });

  /** `cswap add --slot 2` for an account with q's email in another organization: it takes number 2 and every name C-swap gives q there. */
  async function cswapAddsSameEmailAccountAtTwo(f: Fixture): Promise<{ assertUntouched: () => Promise<void> }> {
    const credential = credentialWithRefresh('account-z', 'refresh-z');
    const enc = join(f.backup, 'credentials', `.creds-2-${Q.email}.enc`);
    const encBytes = Buffer.from(credential).toString('base64');
    const config = JSON.stringify({ oauthAccount: { accountUuid: 'account-z', emailAddress: Q.email, organizationUuid: 'org-z' } });
    writeSequence(f, (s) => { s.accounts['2'] = { ...Z_MEMBER, email: Q.email }; });
    writeFileSync(configPath(f), config);
    writeFileSync(enc, encBytes);
    await f.keychain.set('claude-swap', Q_ITEM, credential);
    return {
      assertUntouched: async () => {
        assert.equal(await f.keychain.get('claude-swap', Q_ITEM), credential, "the other account's C-swap Keychain item is untouched");
        assert.equal(fileOrNull(enc), encBytes, "the other account's encrypted fallback is untouched");
        assert.equal(readFileSync(configPath(f), 'utf8'), config, "the other account's config is untouched");
      },
    };
  }

  function seedHandedBackQ(f: Fixture): void {
    writeSequence(f, (s) => { s.accounts['2'] = Q_MEMBER; s.sequence = [A.number, Q.number, C.number]; });
    writeFileSync(configPath(f), JSON.stringify({ oauthAccount: Q_OAUTH }));
    writeFileSync(join(f.backup, 'credentials', `.creds-2-${Q.email}.enc`), Buffer.from(credentialWithRefresh(Q.accountId, 'refresh-q-stale')).toString('base64'));
  }

  const lateConflict = (f: Fixture, refused = 'sequence-member-conflict', conflictPath = f.sequencePath) => ({
    dryRun: false, refused, slots: [{ accountNumber: Q.number, email: Q.email }], conflictPath, nextStep: 'qlb undo cswap --resume',
  });
  const lateConfigConflict = (f: Fixture) => lateConflict(f, 'qlb-add-config-conflict', configPath(f));

  it('an account with the same email taking the active qlb-add slot during the active resync keeps its C-swap item, fallback and config', async () => {
    const f = fixture({ active: 'qlb-add' });
    try {
      seedHandedBackQ(f);
      let takeover: Awaited<ReturnType<typeof cswapAddsSameEmailAccountAtTwo>> | undefined;
      assert.equal(await undo(f, { resyncActive: async () => { takeover = await cswapAddsSameEmailAccountAtTwo(f); } }), 3, f.output.join('\n'));
      assert.deepEqual(lastJson(f), lateConfigConflict(f));
      await takeover!.assertUntouched();
      assert.equal(sequenceOf(f).activeAccountNumber, A.number);
    } finally { close(f); }
  });

  it('an account with the same email taking an inactive qlb-add slot during its export keeps its C-swap item, fallback and config', async () => {
    const f = fixture({ active: 'imported' });
    try {
      seedHandedBackQ(f);
      let takeover: Awaited<ReturnType<typeof cswapAddsSameEmailAccountAtTwo>> | undefined;
      let reads = 0;
      const get = f.keychain.get.bind(f.keychain);
      f.keychain.get = async (service, account) => {
        // The first read is the plan's; the second is the export's own read, just before it writes.
        if (service === `qlb:anthropic:${Q.accountId}` && ++reads === 2) takeover = await cswapAddsSameEmailAccountAtTwo(f);
        return get(service, account);
      };
      assert.equal(await undo(f), 3, f.output.join('\n'));
      assert.deepEqual(lastJson(f), lateConfigConflict(f));
      await takeover!.assertUntouched();
    } finally { close(f); }
  });

  it('the active qlb-add member replaced after its export, before C-swap\'s active number moves, refuses without moving it', async () => {
    const f = fixture({ active: 'qlb-add' });
    try {
      seedHandedBackQ(f);
      const deleteEnc = (path: string) => {
        rmSync(path, { force: true });
        writeSequence(f, (s) => { s.accounts['2'] = Z_MEMBER; });
      };
      assert.equal(await undo(f, { deleteEnc }), 3, f.output.join('\n'));
      assert.deepEqual(lastJson(f), lateConflict(f));
      assert.equal(sequenceOf(f).activeAccountNumber, A.number);
    } finally { close(f); }
  });

  it('an inactive qlb-add member replaced after its export refuses with the conflict and the resume step, not a bare verification failure', async () => {
    const f = fixture({ active: 'imported' });
    try {
      writeSequence(f, (s) => { s.accounts['2'] = Q_MEMBER; s.sequence = [A.number, Q.number, C.number]; });
      assert.equal(await undo(f, { resyncActive: async () => writeSequence(f, (s) => { s.accounts['2'] = Z_MEMBER; }) }), 3, f.output.join('\n'));
      assert.deepEqual(lastJson(f), lateConflict(f));
      assert.equal(lifecycleState(f), 'undoing');
    } finally { close(f); }
  });

  it('a qlb-add member replaced while its credential is read back refuses with the conflict and the resume step, finalizing nothing', async () => {
    const f = fixture({ active: 'imported' });
    try {
      const readBack: UndoDependencies['readBack'] = async (slot) => {
        if (slot.accountNumber === Q.number) writeSequence(f, (s) => { s.accounts['2'] = Z_MEMBER; });
        return f.keychain.get('claude-swap', slot.item);
      };
      assert.equal(await undo(f, { readBack }), 3, f.output.join('\n'));
      assert.deepEqual(lastJson(f), lateConflict(f));
      assert.equal(lifecycleState(f), 'undoing');

      writeSequence(f, (s) => { s.accounts['2'] = Q_MEMBER; });
      assert.equal(await resume(f), 0, f.output.join('\n'));
      await assertHandedBack(f);
    } finally { close(f); }
  });

  it('a fallback named with the email in another case is deleted exactly when C-swap would open it for this account', async () => {
    const f = fixture({ active: 'imported' });
    try {
      const variant = join(f.backup, 'credentials', `.creds-2-${Q.email.toUpperCase()}.enc`);
      writeFileSync(variant, Buffer.from(credentialWithRefresh(Q.accountId, 'refresh-q-stale')).toString('base64'));
      const cswapOpensIt = existsSync(join(f.backup, 'credentials', `.creds-2-${Q.email}.enc`));
      assert.equal(await undo(f), 0, f.output.join('\n'));
      await assertHandedBack(f);
      assert.equal(existsSync(variant), !cswapOpensIt);
    } finally { close(f); }
  });

  it('a dry run refuses, and records no drill, when the real run would refuse the active sequence before its fence', async () => {
    const f = fixture({ active: 'imported' });
    try {
      const drill = () => run(f, ['--dry-run', '--record-drill'], {}, { QLB_FAULT_INJECTION: '1' });
      const refused = ['ERR:qlb undo cswap: refused: C-swap sequence.json is malformed'];
      writeSequence(f, (s) => { delete s.accounts[String(A.number)]; s.sequence = [C.number]; });

      assert.equal(await drill(), 3, f.output.join('\n'));
      assert.deepEqual(f.output, refused);
      assert.equal(drillRecorded(f), false);
      assert.equal(await run(f, ['--dry-run']), 3);
      assert.deepEqual(f.output, refused);
      assert.equal(await undo(f), 3);
      assert.deepEqual(f.output, refused);
      assert.equal(lifecycleState(f), 'cutover');

      writeSequence(f, (s) => { s.accounts[String(A.number)] = memberOf(A); s.sequence = [A.number, C.number]; });
      assert.equal(await drill(), 0, f.output.join('\n'));
      assert.equal(drillRecorded(f), true);
    } finally { close(f); }
  });
});

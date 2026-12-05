import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';

import { credentialWithRefresh } from '../test-support/claude-fixtures';
import { credentialFingerprint } from '../src/anthropic-oauth';
import { InMemoryClaudeSlotRepository, type ClaudeSlotBackend } from '../src/cc-slots';
import { runUndoCswapCommand } from '../src/commands/undo-cswap';
import { planCswapImport } from '../src/cswap-import';
import { productionTryAcquireLock } from '../src/cswap-agent';
import type { CswapSequenceMember, HandBackPlan, ImportedSlotPlan, QlbAddArtifact, QlbAddSlotPlan } from '../src/cswap-undo';
import { beginCutover, phase, transition } from '../src/lifecycle';
import type { CommandContext } from '../src/registry';
import { openStore, openStoreConnection } from '../src/store';

const CSWAP_V028_SOURCE = resolve(__dirname, '../../test/oracle/claude-swap-v0.28.0/src');

interface Account { accountId: string; number: number; email: string; refresh: string }

const A: Account = { accountId: 'account-a', number: 1, email: 'a@example.test', refresh: 'refresh-a' };
const Q: Account = { accountId: 'account-q', number: 2, email: 'q@example.test', refresh: 'refresh-q' };
const C: Account = { accountId: 'account-c', number: 3, email: 'c@example.test', refresh: 'refresh-c' };
const Q_ITEM = 'account-2-q@example.test';
const Q_OAUTH = { accountUuid: Q.accountId, emailAddress: Q.email, organizationUuid: 'org-q', organizationName: 'Org Q' };
const Q_MEMBER: CswapSequenceMember = {
  email: Q.email, uuid: Q.accountId, organizationUuid: 'org-q', organizationName: 'Org Q', added: '2026-12-04T00:00:00Z',
};

class RecordingKeychain {
  readonly writes: Array<{ service: string; account: string }> = [];
  private readonly values = new Map<string, string>();

  async set(service: string, account: string, value: string): Promise<void> {
    this.writes.push({ service, account });
    this.values.set(`${service}\0${account}`, value);
  }

  async get(service: string, account: string): Promise<string> {
    const value = this.values.get(`${service}\0${account}`);
    if (value === undefined) throw new Error('item not found');
    return value;
  }

  cswapWrites(item: string): number {
    return this.writes.filter(({ service, account }) => service === 'claude-swap' && account === item).length;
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

function memberOf(account: Account): CswapSequenceMember {
  return { email: account.email, uuid: account.accountId, organizationUuid: '', organizationName: '', added: '2025-01-01T00:00:00Z' };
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

function currentCredential(account: Account): string {
  return credentialWithRefresh(account.accountId, account.refresh);
}

function fixture(active: 'imported' | 'qlb-add'): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'qlb-cswap-create-'));
  const home = join(root, 'home');
  const backup = join(home, '.claude-swap-backup');
  const f: Fixture = {
    root, home, backup,
    dbPath: join(home, '.qlb', 'qlb.db'),
    sequencePath: join(backup, 'sequence.json'),
    keychain: new RecordingKeychain(),
    output: [],
    active: active === 'qlb-add' ? Q : A,
  };
  mkdirSync(join(backup, 'configs'), { recursive: true });
  mkdirSync(join(backup, 'credentials'));
  const store = openStore(f.dbPath);
  try {
    beginCutover(store, 1);
    assert.equal(transition(store, 'cutover', 2).ok, true);
    assert.equal(transition(store, 'undoing', 3).ok, true);
  } finally { store.close(); }
  const db = openStoreConnection(f.dbPath);
  try {
    for (const account of [A, Q, C]) {
      db.prepare(`INSERT INTO claude_slots (account_id, slot_num, email, config_json, fingerprint, added_at, source, dead)
        VALUES (?, ?, ?, ?, ?, 1, ?, 0)`).run(
        account.accountId, account.number, account.email,
        JSON.stringify({ oauthAccount: account === Q ? Q_OAUTH : { accountUuid: account.accountId, emailAddress: account.email } }),
        credentialFingerprint(currentCredential(account)), account === Q ? 'qlb-add' : 'cswap-import',
      );
      void f.keychain.set(`qlb:anthropic:${account.accountId}`, 'qlb', currentCredential(account));
    }
    db.prepare("INSERT INTO active_login (provider, account_id, since, set_by) VALUES ('anthropic', ?, 1, 'test')").run(f.active.accountId);
  } finally { db.close(); }
  for (const account of [A, C]) {
    void f.keychain.set('claude-swap', `account-${account.number}-${account.email}`, currentCredential(account));
    writeFileSync(configPath(f, account), JSON.stringify({ oauthAccount: { accountUuid: account.accountId, emailAddress: account.email } }));
  }
  writeFileSync(f.sequencePath, JSON.stringify({
    activeAccountNumber: A.number,
    lastUpdated: '2025-01-01T00:00:00Z',
    sequence: [A.number, C.number],
    accounts: { [A.number]: memberOf(A), [C.number]: memberOf(C) },
  }));
  f.keychain.writes.length = 0;
  return f;
}

function close(f: Fixture): void {
  rmSync(f.root, { recursive: true, force: true });
}

function context(f: Fixture): CommandContext {
  return {
    stdout: (line) => f.output.push(line),
    stderr: (line) => f.output.push(`ERR:${line}`),
    env: { QLB_TEST_MODE: '1', QLB_HOME: f.home, HOME: f.home, USER: 'fixture-user' },
    config: { dbPath: f.dbPath, cswapSequencePath: f.sequencePath } as CommandContext['config'],
    loadConfig: () => { throw new Error('not used'); },
    home: f.home,
    registerSecret: () => undefined,
    deliverSecret: () => undefined,
    knownSecrets: () => [],
  };
}

function fingerprintPrefix(credential: string): string {
  return credentialFingerprint(credential)!.slice(0, 'sha256:'.length + 12);
}

function imported(account: Account): ImportedSlotPlan {
  return {
    accountId: account.accountId, accountNumber: account.number, email: account.email,
    item: `account-${account.number}-${account.email}`, action: 'noop', destinationState: 'match',
    fingerprint: fingerprintPrefix(currentCredential(account)),
  };
}

function qlbAdd(writes: QlbAddArtifact[], credential = currentCredential(Q)): QlbAddSlotPlan {
  return {
    source: 'qlb-add', accountId: Q.accountId, accountNumber: Q.number, email: Q.email, item: Q_ITEM,
    action: writes.length > 0 ? 'create' : 'noop',
    destinationState: writes.includes('keychain') ? 'missing' : 'match',
    fingerprint: fingerprintPrefix(credential), writes, oauthAccount: Q_OAUTH, member: Q_MEMBER,
  };
}

function planWith(f: Fixture, entry: QlbAddSlotPlan): HandBackPlan {
  return { slots: [imported(A), entry, imported(C)], deleteEnc: [], skippedDead: [], activeAccountNumber: f.active.number };
}

async function observedPlan(f: Fixture): Promise<HandBackPlan> {
  const current = await f.keychain.get(`qlb:anthropic:${Q.accountId}`, 'qlb');
  const destination = await f.keychain.get('claude-swap', Q_ITEM).catch(() => null);
  const config = existsSync(configPath(f)) ? readJson(configPath(f)) : null;
  const sequence = sequenceOf(f);
  const record = sequence.accounts[String(Q.number)] as { uuid?: unknown } | undefined;
  const writes: QlbAddArtifact[] = [];
  if (destination === null || credentialFingerprint(destination) !== credentialFingerprint(current)) writes.push('keychain');
  if ((config?.oauthAccount as { accountUuid?: unknown } | undefined)?.accountUuid !== Q.accountId) writes.push('config');
  if (record?.uuid !== Q.accountId || !sequence.sequence.includes(Q.number)) writes.push('member');
  return planWith(f, qlbAdd(writes, current));
}

type UndoDependencies = NonNullable<Parameters<typeof runUndoCswapCommand>[2]>;

async function resume(f: Fixture, overrides: Partial<UndoDependencies> = {}): Promise<number> {
  let now = 10;
  f.output.length = 0;
  return runUndoCswapCommand(['--resume', '--json'], context(f), {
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
    plan: () => observedPlan(f),
    ...overrides,
  });
}

function lifecycleState(f: Fixture): string {
  const store = openStore(f.dbPath);
  try { return phase(store).state; } finally { store.close(); }
}

async function assertHandedBack(f: Fixture, credential = currentCredential(Q)): Promise<void> {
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

type Artifact = 'keychain' | 'config' | 'member';

async function seedExcept(f: Fixture, missing: readonly Artifact[]): Promise<void> {
  if (!missing.includes('keychain')) await f.keychain.set('claude-swap', Q_ITEM, currentCredential(Q));
  if (!missing.includes('config')) writeFileSync(configPath(f), JSON.stringify({ oauthAccount: Q_OAUTH }));
  if (!missing.includes('member')) {
    writeSequence(f, (sequence) => {
      sequence.accounts[String(Q.number)] = Q_MEMBER;
      sequence.sequence = [A.number, Q.number, C.number];
    });
  }
  if (f.active === Q) writeSequence(f, (sequence) => { sequence.activeAccountNumber = Q.number; });
  f.keychain.writes.length = 0;
}

function oracleListing(sequencePath: string, email: string): { listed: string[]; resolved: string[] } {
  const program = [
    'import json, logging, pathlib, sys, tempfile',
    `source = ${JSON.stringify(CSWAP_V028_SOURCE)}`,
    'with tempfile.TemporaryDirectory() as temp:',
    '    metadata = pathlib.Path(temp) / "claude_swap-0.28.0.dist-info"',
    '    metadata.mkdir()',
    '    (metadata / "METADATA").write_text("Metadata-Version: 2.1\\nName: claude-swap\\nVersion: 0.28.0\\n")',
    '    sys.path[:0] = [source, temp]',
    '    from claude_swap.switcher import ClaudeAccountSwitcher',
    '    args = json.load(sys.stdin)',
    // The constructor runs storage migrations that reach the macOS Keychain,
    // so the oracle reads sequence.json through an instance built without it.
    '    switcher = ClaudeAccountSwitcher.__new__(ClaudeAccountSwitcher)',
    '    switcher.sequence_file = pathlib.Path(args["sequence"])',
    '    switcher._logger = logging.getLogger("oracle")',
    '    print(json.dumps({"listed": list(switcher.account_policies()), "resolved": list(switcher.resolve_account(args["email"]))}))',
  ].join('\n');
  const wrapper = [
    'import os, subprocess, sys',
    'if sys.version_info < (3, 12):',
    '    found = subprocess.run(["uv", "python", "find", "3.12"], capture_output=True, check=False, text=True).stdout.strip()',
    '    if not found: raise RuntimeError("vendored claude-swap v0.28.0 requires Python 3.12 or newer")',
    `    os.execv(found, [found, '-I', '-B', '-c', ${JSON.stringify(program)}])`,
    `exec(${JSON.stringify(program)})`,
  ].join('\n');
  return JSON.parse(execFileSync('python3', ['-I', '-B', '-c', wrapper], {
    encoding: 'utf8',
    input: JSON.stringify({ sequence: sequencePath, email }),
  })) as { listed: string[]; resolved: string[] };
}

const PARTIAL_STATES: Artifact[][] = [
  [], ['keychain'], ['config'], ['member'],
  ['keychain', 'config'], ['keychain', 'member'], ['config', 'member'],
  ['keychain', 'config', 'member'],
];

describe('undo cswap: the engine creates a qlb-add entry (S48, T5a)', () => {
  it('an inactive create writes the item, a config the importer reads back, and a sorted member', async () => {
    const f = fixture('imported');
    try {
      assert.equal(await resume(f), 0, f.output.join('\n'));
      await assertHandedBack(f);
      const entry = (JSON.parse(f.output.at(-1)!) as HandBackPlan).slots[1] as QlbAddSlotPlan;
      assert.deepEqual([entry.action, entry.writes], ['create', ['keychain', 'config', 'member']]);
      const source = await planCswapImport({
        backupDir: f.backup,
        keychain: f.keychain as unknown as ClaudeSlotBackend,
        repository: new InMemoryClaudeSlotRepository(),
      });
      const read = source.slots.find((slot) => slot.slotNum === Q.number);
      assert.deepEqual([read?.accountId, read?.email, read?.fingerprint], [Q.accountId, Q.email, credentialFingerprint(currentCredential(Q))]);
    } finally { close(f); }
  });

  it('an active create completes under the default validator although sequence.json lacks the account', async () => {
    const f = fixture('qlb-add');
    try {
      assert.equal(String(Q.number) in sequenceOf(f).accounts, false);
      assert.equal(await resume(f), 0, f.output.join('\n'));
      await assertHandedBack(f);
      assert.equal(sequenceOf(f).activeAccountNumber, Q.number);
    } finally { close(f); }
  });

  it('a create that writes only the member leaves a current item and config untouched', async () => {
    const f = fixture('imported');
    try {
      await f.keychain.set('claude-swap', Q_ITEM, currentCredential(Q));
      const config = `${JSON.stringify({ oauthAccount: Q_OAUTH }, null, 2)}\n`;
      writeFileSync(configPath(f), config);
      f.keychain.writes.length = 0;
      assert.equal(await resume(f, { plan: async () => planWith(f, qlbAdd(['member'])) }), 0, f.output.join('\n'));
      assert.equal((JSON.parse(f.output.at(-1)!) as { skipped: number }).skipped, 2);
      assert.equal(f.keychain.writes.filter(({ service }) => service === 'claude-swap').length, 0);
      assert.equal(readFileSync(configPath(f), 'utf8'), config);
      assert.deepEqual(sequenceOf(f).accounts[String(Q.number)], Q_MEMBER);
      assert.deepEqual(sequenceOf(f).sequence, [A.number, Q.number, C.number]);
    } finally { close(f); }
  });

  it('verification fails when an artifact goes missing after the export, and a changed one refuses with its repair step, for a create and for a noop', async () => {
    const otherConfig = JSON.stringify({ oauthAccount: { accountUuid: 'account-z', emailAddress: Q.email } });
    const otherMember = { ...Q_MEMBER, uuid: 'account-z' };
    const staleEnc = Buffer.from(credentialWithRefresh(Q.accountId, 'refresh-stale')).toString('base64');
    const config = { refused: 'qlb-add-config-conflict', path: (f: Fixture) => configPath(f) };
    const member = { refused: 'sequence-member-conflict', path: (f: Fixture) => f.sequencePath };
    const cases: Array<{ name: string; writes: QlbAddArtifact[]; missing: Artifact[]; then?: (f: Fixture) => void; conflict?: typeof config }> = [
      { name: 'create, config missing', writes: ['member'], missing: ['config', 'member'] },
      { name: 'create, member missing', writes: ['config'], missing: ['config', 'member'] },
      { name: 'create, config differs', writes: ['member'], missing: ['member'], then: (f) => writeFileSync(configPath(f), otherConfig), conflict: config },
      { name: 'create, member differs', writes: ['config'], missing: ['config'], then: (f) => writeSequence(f, (s) => { s.accounts['2'] = otherMember; }), conflict: member },
      { name: 'create, stale encrypted credential', writes: ['config', 'member'], missing: ['config', 'member'],
        then: (f) => writeFileSync(join(f.backup, 'credentials', `.creds-2-${Q.email}.enc`), staleEnc) },
      { name: 'noop, config missing', writes: [], missing: ['config'] },
      { name: 'noop, member missing', writes: [], missing: ['member'] },
      { name: 'noop, member not in sequence', writes: [], missing: [], then: (f) => writeSequence(f, (s) => { s.sequence = [A.number, C.number]; }) },
      { name: 'noop, config differs', writes: [], missing: [], then: (f) => writeFileSync(configPath(f), otherConfig), conflict: config },
      { name: 'noop, member differs', writes: [], missing: [], then: (f) => writeSequence(f, (s) => { s.accounts['2'] = otherMember; }), conflict: member },
      { name: 'noop, config email differs', writes: [], missing: [],
        then: (f) => writeFileSync(configPath(f), JSON.stringify({ oauthAccount: { ...Q_OAUTH, emailAddress: 'z@example.test' } })), conflict: config },
      { name: 'noop, member organization differs', writes: [], missing: [],
        then: (f) => writeSequence(f, (s) => { s.accounts['2'] = { ...Q_MEMBER, organizationUuid: 'org-z' }; }), conflict: member },
      { name: 'noop, stale encrypted credential', writes: [], missing: [],
        then: (f) => writeFileSync(join(f.backup, 'credentials', `.creds-2-${Q.email}.enc`), staleEnc) },
    ];
    for (const testCase of cases) {
      const f = fixture('imported');
      try {
        await seedExcept(f, testCase.missing);
        assert.equal(await resume(f, {
          plan: async () => planWith(f, qlbAdd(testCase.writes)),
          resyncActive: async () => testCase.then?.(f),
        }), testCase.conflict ? 3 : 1, `${testCase.name}: ${f.output.join('\n')}`);
        if (testCase.conflict) {
          assert.deepEqual(JSON.parse(f.output.at(-1)!), {
            dryRun: false, refused: testCase.conflict.refused, slots: [{ accountNumber: Q.number, email: Q.email }],
            conflictPath: testCase.conflict.path(f), nextStep: 'qlb undo cswap --resume',
          }, testCase.name);
        } else {
          assert.equal(f.output.at(-1), 'ERR:qlb undo cswap: verification failed for slot 2', testCase.name);
        }
        assert.equal(lifecycleState(f), 'undoing', testCase.name);
      } finally { close(f); }
    }
  });

  it('the vendored claude-swap oracle lists the created account from sequence.json', async () => {
    const f = fixture('imported');
    try {
      assert.equal(await resume(f), 0, f.output.join('\n'));
      assert.deepEqual(oracleListing(f.sequencePath, Q.email), { listed: ['1', '2', '3'], resolved: ['2', Q.email, 'org-q'] });
    } finally { close(f); }
  });

  for (const writes of [['member'], []] as QlbAddArtifact[][]) {
    it(`an active ${writes.length > 0 ? 'create' : 'noop'} planned at L exports the rotation L′ that the hold adopts`, async () => {
      const f = fixture('qlb-add');
      try {
        await seedExcept(f, writes.includes('member') ? ['member'] : []);
        writeSequence(f, (sequence) => { sequence.activeAccountNumber = A.number; });
        const planned = planWith(f, qlbAdd(writes));
        const rotated = credentialWithRefresh(Q.accountId, 'refresh-q-native');
        assert.equal(await resume(f, {
          plan: async () => planned,
          readActiveCredential: async () => ({ credential: rotated, accountId: Q.accountId }),
          resyncActive: async (accountId, credential) => f.keychain.set(`qlb:anthropic:${accountId}`, 'qlb', credential),
        }), 0, f.output.join('\n'));
        assert.equal(f.keychain.cswapWrites(Q_ITEM), 1);
        assert.equal(await f.keychain.get('claude-swap', `${Q_ITEM}.prev`), currentCredential(Q));
        await assertHandedBack(f, rotated);
      } finally { close(f); }
    });
  }

  for (const active of ['imported', 'qlb-add'] as const) {
    it(`converges from every partial state of the three artifacts (${active} active), writing only what is absent`, async () => {
      for (const missing of PARTIAL_STATES) {
        const f = fixture(active);
        try {
          await seedExcept(f, missing);
          const configBefore = existsSync(configPath(f)) ? readFileSync(configPath(f), 'utf8') : null;
          const sequenceBefore = readFileSync(f.sequencePath, 'utf8');
          assert.equal(await resume(f), 0, `${missing.join('+') || 'none'}: ${f.output.join('\n')}`);
          await assertHandedBack(f);
          assert.equal((JSON.parse(f.output.at(-1)!) as { skipped: number }).skipped, missing.length === 0 ? 3 : 2, `${missing.join('+')} skipped`);
          assert.equal(f.keychain.cswapWrites(Q_ITEM), missing.includes('keychain') ? 1 : 0, `${missing.join('+')} keychain`);
          if (!missing.includes('config')) assert.equal(readFileSync(configPath(f), 'utf8'), configBefore, `${missing.join('+')} config`);
          if (missing.length === 0) assert.equal(readFileSync(f.sequencePath, 'utf8'), sequenceBefore, 'noop sequence');
        } finally { close(f); }
      }
    });
  }

  it('a matching member outside sequence[] keeps its C-swap record and gains its number', async () => {
    const f = fixture('imported');
    try {
      await seedExcept(f, []);
      const record = { ...Q_MEMBER, added: '2025-06-01T00:00:00Z', alias: 'work', threshold: 80 };
      writeSequence(f, (sequence) => {
        sequence.accounts['2'] = record;
        sequence.sequence = [C.number, A.number];
      });
      assert.equal(await resume(f), 0, f.output.join('\n'));
      assert.deepEqual(sequenceOf(f).accounts['2'], record);
      assert.deepEqual(sequenceOf(f).sequence, [A.number, Q.number, C.number]);
    } finally { close(f); }
  });

  it('a rotated item is replaced and kept as prev while the config and member are written', async () => {
    const f = fixture('qlb-add');
    try {
      const stale = credentialWithRefresh(Q.accountId, 'refresh-q-stale');
      await f.keychain.set('claude-swap', Q_ITEM, stale);
      assert.equal(await resume(f), 0, f.output.join('\n'));
      await assertHandedBack(f);
      assert.equal(await f.keychain.get('claude-swap', `${Q_ITEM}.prev`), stale);
    } finally { close(f); }
  });

  it('a crash before the member write resumes with exactly the member write', async () => {
    const f = fixture('qlb-add');
    try {
      const release = await productionTryAcquireLock(join(f.backup, '.lock'));
      assert.ok(release, 'fixture holds the C-swap sequence lock');
      try {
        assert.equal(await resume(f), 1, f.output.join('\n'));
      } finally { await release(); }
      assert.equal(lifecycleState(f), 'undoing');
      assert.equal(await f.keychain.get('claude-swap', Q_ITEM), currentCredential(Q));
      assert.deepEqual(readJson(configPath(f)), { oauthAccount: Q_OAUTH });
      assert.equal(String(Q.number) in sequenceOf(f).accounts, false);

      f.keychain.writes.length = 0;
      const config = readFileSync(configPath(f), 'utf8');
      assert.equal(await resume(f), 0, f.output.join('\n'));
      const entry = (JSON.parse(f.output.at(-1)!) as HandBackPlan).slots[1] as QlbAddSlotPlan;
      assert.deepEqual(entry.writes, ['member']);
      assert.equal(f.keychain.cswapWrites(Q_ITEM), 0);
      assert.equal(readFileSync(configPath(f), 'utf8'), config);
      await assertHandedBack(f);
    } finally { close(f); }
  });

  const Z_CONFIG = JSON.stringify({ oauthAccount: { accountUuid: 'account-z', emailAddress: Q.email } });
  const Z_MEMBER = { ...Q_MEMBER, uuid: 'account-z', organizationUuid: 'org-z' };
  const ALL: QlbAddArtifact[] = ['keychain', 'config', 'member'];
  const staleQ = credentialWithRefresh(Q.accountId, 'refresh-q-stale');
  const conflicts: Array<{ name: string; refused: string; writes: QlbAddArtifact[]; seed: (f: Fixture) => Promise<void> }> = [
    { name: 'another account\'s member at the slot number', refused: 'sequence-member-conflict', writes: ALL,
      seed: async (f) => writeSequence(f, (s) => {
        s.accounts['2'] = { ...Q_MEMBER, email: 'z@example.test', uuid: 'account-z' };
        s.sequence = [A.number, Q.number, C.number];
      }) },
    { name: 'another account\'s config file', refused: 'qlb-add-config-conflict', writes: ALL,
      seed: async (f) => writeFileSync(configPath(f), Z_CONFIG) },
    { name: 'a same-email identity holding the slot', refused: 'qlb-add-config-conflict', writes: ALL,
      seed: async (f) => {
        await f.keychain.set('claude-swap', Q_ITEM, credentialWithRefresh('account-z', 'refresh-z'));
        writeFileSync(configPath(f), Z_CONFIG);
        writeSequence(f, (s) => { s.accounts['2'] = Z_MEMBER; s.sequence = [A.number, Q.number, C.number]; });
      } },
    { name: 'a noop with a rotated item and another account\'s member', refused: 'sequence-member-conflict', writes: [],
      seed: async (f) => {
        await seedExcept(f, []);
        await f.keychain.set('claude-swap', Q_ITEM, staleQ);
        writeSequence(f, (s) => { s.accounts['2'] = Z_MEMBER; });
      } },
    { name: 'a noop with a rotated item and another account\'s config', refused: 'qlb-add-config-conflict', writes: [],
      seed: async (f) => {
        await seedExcept(f, []);
        await f.keychain.set('claude-swap', Q_ITEM, staleQ);
        writeFileSync(configPath(f), Z_CONFIG);
      } },
  ];
  it('a conflicting config or member refuses before any write, whatever the plan says', async () => {
    for (const conflict of conflicts) {
      const f = fixture('imported');
      try {
        await conflict.seed(f);
        f.keychain.writes.length = 0;
        const item = await f.keychain.get('claude-swap', Q_ITEM).catch(() => null);
        const config = existsSync(configPath(f)) ? readFileSync(configPath(f), 'utf8') : null;
        const sequence = readFileSync(f.sequencePath, 'utf8');
        assert.equal(await resume(f, { plan: async () => planWith(f, qlbAdd(conflict.writes)) }), 3, `${conflict.name}: ${f.output.join('\n')}`);
        assert.deepEqual(JSON.parse(f.output.at(-1)!), {
          dryRun: false, refused: conflict.refused, slots: [{ accountNumber: Q.number, email: Q.email }],
          conflictPath: conflict.refused === 'qlb-add-config-conflict' ? configPath(f) : f.sequencePath,
          nextStep: 'qlb undo cswap --resume',
        }, conflict.name);
        assert.deepEqual(f.keychain.writes.filter(({ service }) => service === 'claude-swap'), [], conflict.name);
        assert.equal(await f.keychain.get('claude-swap', Q_ITEM).catch(() => null), item, conflict.name);
        assert.equal(existsSync(configPath(f)) ? readFileSync(configPath(f), 'utf8') : null, config, conflict.name);
        assert.equal(readFileSync(f.sequencePath, 'utf8'), sequence, conflict.name);
        assert.equal(lifecycleState(f), 'undoing', conflict.name);
      } finally { close(f); }
    }
  });

  const races: Array<{ name: string; refused: string; inject: (f: Fixture) => void; kept: (f: Fixture) => void }> = [
    { name: 'member', refused: 'sequence-member-conflict',
      inject: (f) => writeSequence(f, (s) => { s.accounts['2'] = Z_MEMBER; }),
      kept: (f) => {
        assert.deepEqual(sequenceOf(f).accounts['2'], Z_MEMBER);
        assert.deepEqual(sequenceOf(f).sequence, [A.number, C.number]);
      } },
    { name: 'config', refused: 'qlb-add-config-conflict',
      inject: (f) => writeFileSync(configPath(f), Z_CONFIG),
      kept: (f) => {
        assert.equal(readFileSync(configPath(f), 'utf8'), Z_CONFIG);
        assert.equal(String(Q.number) in sequenceOf(f).accounts, false);
      } },
  ];
  for (const race of races) {
    it(`a ${race.name} conflict that appears after the check refuses at its write and is kept`, async () => {
      const f = fixture('qlb-add');
      try {
        assert.equal(await resume(f, { resyncActive: async () => race.inject(f) }), 3, f.output.join('\n'));
        assert.deepEqual(JSON.parse(f.output.at(-1)!), {
          dryRun: false, refused: race.refused, slots: [{ accountNumber: Q.number, email: Q.email }],
          conflictPath: race.refused === 'qlb-add-config-conflict' ? configPath(f) : f.sequencePath,
          nextStep: 'qlb undo cswap --resume',
        });
        race.kept(f);
        assert.equal(sequenceOf(f).activeAccountNumber, A.number);
        assert.equal(lifecycleState(f), 'undoing');
      } finally { close(f); }
    });
  }
});

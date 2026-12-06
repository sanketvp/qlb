import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { credential as claudeCredential } from '../test-support/claude-fixtures';
import { removedSlotItem, unreadableSlotItem, type SlotItemScenario } from '../test-support/security-read-keychain';

import { addClaudeLogin } from '../src/cc-add';
import { defaultConfig } from '../src/config';
import { claudePaths } from '../src/cc-paths';
import { ClaudeSlots, InMemoryClaudeSlotRepository, SqliteClaudeSlotRepository, type ClaudeSlotBackend, type ClaudeSlotRepository } from '../src/cc-slots';
import {
  claudeSwitchJournalPath,
  createClaudeSwitchJournal,
  deleteClaudeSwitchJournal,
  withClaudeSwitchJournalOwner,
  readClaudeSwitchJournal,
  readStagedRollback,
  updateClaudeSwitchJournal,
  validateClaudeSwitchJournalIdentity,
  writeStagedRollback,
  type ClaudeSwitchJournal,
} from '../src/cc-switch-journal';
import { MockKeychain, qlbKeychainService } from '../src/keychain';
import { reconcileClaudeSwitch, resolveClaudeSwitchJournal } from '../src/journal';
import { switchClaude, type ClaudeSwitchDeps } from '../src/cc-switch';
import { createSwitchAnthropicCommand } from '../src/commands/switch-anthropic';
import { createClaudeJournalResolveCommand } from '../src/commands/claude-journal-resolve';
import { ClaudeCodeLockTimeout, ProperLockfileCompromised } from '../src/cc-locks';
import { claudeSwitchJournalCheck } from '../src/checks/claude-switch-journal';
import { journalInProgressCheck } from '../src/checks/journal-in-progress';
import { runPiGate } from '../src/pi-gate';
import type { CommandContext } from '../src/registry';
import type { ProcessLiveness } from '../src/process-sighting';
import { openStore } from '../src/store';

const NOW = 1_000_000;
const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const credential = (tag: string) => claudeCredential(tag, { accessToken: `fixture-access-${tag}`, refreshToken: `fixture-refresh-${tag}`, expiresAt: NOW + 3_600_000 });

type Subject = Awaited<ReturnType<typeof fixture>>;

async function fixture(repository: ClaudeSlotRepository = new InMemoryClaudeSlotRepository(), slotBackend?: ClaudeSlotBackend) {
  const root = mkdtempSync(join(tmpdir(), 'qlb-journal-reconcile-'));
  const home = join(root, 'home');
  const env = { QLB_TEST_MODE: '1', QLB_HOME: join(root, 'qlb-home'), HOME: home };
  const paths = claudePaths({ home, env });
  mkdirSync(paths.configHome, { recursive: true });
  const backend = new MockKeychain();
  const slots = new ClaudeSlots({ backend: slotBackend ?? backend, repository, stashDir: join(root, 'unclaimed'), now: () => NOW });
  const outgoing = credential('a');
  const target = credential('b');
  const configText = `${JSON.stringify({ oauthAccount: { accountUuid: 'a' }, retained: 'yes' })}\n`;
  writeFileSync(paths.globalConfigPath, configText);
  await backend.set(paths.keychainService, 'fixture-user', outgoing);
  await slots.createSlot({ accountId: 'a', credential: outgoing, email: 'a@example.test', orgUuid: 'org-a', configJson: JSON.stringify({ oauthAccount: { accountUuid: 'a' } }), source: 'cswap-import' });
  await slots.createSlot({ accountId: 'b', credential: target, email: 'b@example.test', orgUuid: 'org-b', configJson: JSON.stringify({ oauthAccount: { accountUuid: 'b' } }), source: 'cswap-import' });
  let active = 'a';
  const rows: Array<Record<string, unknown>> = [];
  const commits: Array<Record<string, unknown>> = [];
  const committed = new Set<string>();
  const warnings: string[] = [];
  const deps: ClaudeSwitchDeps = {
    store: {
      getActiveLogin: () => ({ provider: 'anthropic', accountId: active, since: NOW, setBy: 'manual' }),
      getConfig: () => null,
      setActiveLogin: () => {},
      recordRelogin: () => 1,
      recordSwitch: (row: Record<string, unknown>) => { rows.push(row); return rows.length; },
      recordClaudeSwitchRefusal: (row: Record<string, unknown>) => { rows.push(row); return rows.length; },
      findCommittedSwitchByAttempt: (_provider: 'anthropic' | 'openai-codex', attempt: string) => committed.has(attempt) ? { id: 1, outcome: 'ok', ts: NOW, committedAt: NOW } : null,
      commitClaudeSwitch: (row: { toAccount: string; beforeCommit?: () => void }) => { row.beforeCommit?.(); commits.push(row); active = row.toAccount; return 1; },
    } as unknown as ClaudeSwitchDeps['store'],
    slots,
    live: { backend, paths, account: 'fixture-user' },
    readConfig: (path) => JSON.parse(readFileSync(path, 'utf8')),
    resolveProfile: async () => null,
    consume: { postRefresh: async () => ({ status: 500, body: '' }), withConsumeLock: async (fn) => fn(), withSwitchLock: async (fn) => fn() },
    env, home, now: () => NOW, by: 'qlb-cli', attempt: 'next-switch', journalDir: join(root, 'journal'),
    journalOwner: { pid: process.pid, lstart: 'fixture' },
    ownerLiveness: async () => 'dead',
    warn: (message) => warnings.push(message),
  };
  return { root, home, env, paths, backend, slots, outgoing, target, configText, deps, rows, commits, committed, warnings, active: () => active };
}

function journal(subject: Subject, patch: Partial<ClaudeSwitchJournal> = {}): ClaudeSwitchJournal {
  return {
    v: 1, provider: 'anthropic', attemptId: 'orphaned-attempt', from: 'a', to: 'b', trigger: 'manual', by: 'qlb-cli', republish: false, injected: false, detail: null,
    decision: { leftHeadroom: null, leftRecoveryAt: null, leftTrigger: null }, outgoingKind: 'own-bytes', bindingJson: null,
    step: 7, stagedBlobService: 'qlb:anthropic:staged-rollback:orphaned', stagedAccount: 'qlb', stagedWritten: true,
    keychainService: subject.paths.keychainService, configPath: subject.paths.globalConfigPath, configText: null, configWrittenHash: null,
    fromOauthAccount: null, credentialsWrittenHash: digest(subject.target), credentialsWriteStarted: true, credentialsWritten: true,
    configWriteStarted: false, configWritten: false, closed: null, startedAt: NOW,
    owner: { pid: 999_999, lstart: 'dead-process' }, ...patch,
  };
}

async function install(subject: Subject, entry = journal(subject)): Promise<ClaudeSwitchJournal> {
  createClaudeSwitchJournal(entry, { journalDir: subject.deps.journalDir, home: subject.home, env: subject.env, configPath: subject.paths.globalConfigPath, keychainService: subject.paths.keychainService });
  if (entry.stagedWritten) await writeStagedRollback(subject.backend, entry.stagedBlobService, subject.outgoing);
  return entry;
}

function journalExists(subject: Subject): boolean {
  return existsSync(join(subject.deps.journalDir!, 'switch-anthropic.json'));
}

function seedDoctorSlotInventory(dbPath: string): void {
  const repository = SqliteClaudeSlotRepository.open(dbPath);
  try {
    for (const accountId of ['a', 'b']) {
      repository.createSlot({ accountId, fingerprint: null, prevFingerprint: null, addedAt: NOW });
    }
  } finally { repository.close(); }
}

function wrappedBackend(backend: MockKeychain, overrides: Partial<ClaudeSwitchDeps['live']['backend']>): ClaudeSwitchDeps['live']['backend'] {
  return {
    kind: 'test-memory',
    get: overrides.get ?? ((service, account) => backend.get(service, account)),
    set: overrides.set ?? ((service, account, value) => backend.set(service, account, value)),
    delete: overrides.delete ?? ((service, account) => backend.delete(service, account)),
    setSync: overrides.setSync ?? ((service, account, value) => backend.setSync(service, account, value)),
    getSync: overrides.getSync ?? ((service, account) => backend.getSync(service, account)),
    deleteSync: overrides.deleteSync ?? ((service, account) => backend.deleteSync(service, account)),
  };
}

describe('Claude switch journal reconciliation (G10)', () => {
  it('doctor makes the switch journal applicable only during Claude cutover phases and passes without one', async () => {
    const subject = await fixture();
    const options = {
      journal: { journalDir: subject.deps.journalDir, home: subject.home, env: subject.env, configPath: subject.paths.globalConfigPath, keychainService: subject.paths.keychainService },
    };
    for (const phase of ['pre-cutover', 'undoing', 'rolled-back', 'aborted'] as const) {
      assert.deepEqual(await claudeSwitchJournalCheck('unused.sqlite', phase, options), {
        name: 'claude:switch-journal', level: 'N/A', message: `not applicable in phase=${phase}`,
      });
    }
    for (const phase of ['cutting-over', 'cutover', 'retired'] as const) {
      assert.deepEqual(await claudeSwitchJournalCheck('unused.sqlite', phase, options), {
        name: 'claude:switch-journal', level: 'PASS', message: 'no Claude switch journal',
      });
    }
  });

  it('doctor passes an unfinished switch journal while its owner lock is held', async () => {
    const subject = await fixture();
    await install(subject);
    const dbPath = join(subject.root, 'qlb.sqlite');
    const store = openStore(dbPath);
    store.close();
    seedDoctorSlotInventory(dbPath);
    const options = {
      journal: { journalDir: subject.deps.journalDir, home: subject.home, env: subject.env, configPath: subject.paths.globalConfigPath, keychainService: subject.paths.keychainService },
      ownerLiveness: async () => 'dead' as const,
    };
    await withClaudeSwitchJournalOwner(options.journal, async () => {
      assert.deepEqual(await claudeSwitchJournalCheck(dbPath, 'cutover', options), {
        name: 'claude:switch-journal', level: 'PASS', message: 'in progress',
      });
    });
  });

  it('doctor passes an unfinished switch journal while its owner process is alive', async () => {
    const subject = await fixture();
    await install(subject);
    const dbPath = join(subject.root, 'qlb.sqlite');
    const store = openStore(dbPath);
    store.close();
    seedDoctorSlotInventory(dbPath);
    const options = {
      journal: { journalDir: subject.deps.journalDir, home: subject.home, env: subject.env, configPath: subject.paths.globalConfigPath, keychainService: subject.paths.keychainService },
      ownerLiveness: async () => 'alive' as const,
    };
    assert.deepEqual(await claudeSwitchJournalCheck(dbPath, 'cutover', options), {
      name: 'claude:switch-journal', level: 'PASS', message: 'in progress',
    });
  });

  it('doctor passes a journal whose matching switch was committed', async () => {
    const subject = await fixture();
    const entry = await install(subject);
    const dbPath = join(subject.root, 'qlb.sqlite');
    const store = openStore(dbPath);
    try {
      store.recordSwitch({
        ts: NOW,
        provider: 'anthropic',
        fromAccount: entry.from,
        toAccount: entry.to,
        trigger: entry.trigger,
        outcome: 'ok',
        stepsJson: JSON.stringify({ attempt: entry.attemptId }),
        committedAt: NOW,
      });
    } finally {
      store.close();
    }
    seedDoctorSlotInventory(dbPath);
    assert.deepEqual(await claudeSwitchJournalCheck(dbPath, 'cutover', {
      journal: { journalDir: subject.deps.journalDir, home: subject.home, env: subject.env, configPath: subject.paths.globalConfigPath, keychainService: subject.paths.keychainService },
    }), {
      name: 'claude:switch-journal', level: 'PASS', message: 'finished',
    });
  });

  it('doctor fails an orphaned journal with a matching refused switch and leaves its sha256 byte-identical', async () => {
    const subject = await fixture();
    const entry = await install(subject);
    const dbPath = join(subject.root, 'qlb.sqlite');
    const store = openStore(dbPath);
    try {
      store.recordClaudeSwitchRefusal({
        from: entry.from,
        to: entry.to,
        trigger: entry.trigger,
        reason: 'fixture-refusal',
        injected: false,
        attempt: entry.attemptId,
        now: NOW,
      });
    } finally {
      store.close();
    }
    seedDoctorSlotInventory(dbPath);
    const path = claudeSwitchJournalPath({ journalDir: subject.deps.journalDir });
    const before = createHash('sha256').update(readFileSync(path)).digest('hex');
    const options = {
      journal: { journalDir: subject.deps.journalDir, home: subject.home, env: subject.env, configPath: subject.paths.globalConfigPath, keychainService: subject.paths.keychainService },
      ownerLiveness: async () => 'dead' as const,
    };
    const result = await claudeSwitchJournalCheck(dbPath, 'cutover', options);
    assert.equal(result.level, 'FAIL');
    assert.equal(result.message, `unfinished Claude switch journal ${path}: attemptId=${entry.attemptId} step=${entry.step} from=${entry.from} to=${entry.to}; run qlb claude journal resolve --forward or qlb claude journal resolve --back`);
    assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), before);
  });

  it('doctor fails a malformed switch journal without inspecting its contents', async () => {
    const subject = await fixture();
    mkdirSync(subject.deps.journalDir!, { recursive: true });
    writeFileSync(claudeSwitchJournalPath({ journalDir: subject.deps.journalDir }), '{malformed');
    const result = await claudeSwitchJournalCheck('unused.sqlite', 'cutover', {
      journal: { journalDir: subject.deps.journalDir, home: subject.home, env: subject.env, configPath: subject.paths.globalConfigPath, keychainService: subject.paths.keychainService },
    });
    assert.deepEqual(result, { name: 'claude:switch-journal', level: 'FAIL', message: 'malformed' });
  });

  it('rejects unknown journal identities before forward, back, or crash reconciliation writes', async () => {
    const invalidFields: Array<Partial<ClaudeSwitchJournal>> = [
      { from: 'sk-ant-token-like-journal-identity' },
      { from: 'prose-like journal identity that must not be persisted' },
      { to: 'sk-ant-token-like-journal-target' },
      { to: 'prose-like journal target that must not be persisted' },
      { trigger: 'sk-ant-token-like-journal-trigger' },
      { trigger: 'prose-like journal trigger that must not be persisted' },
    ];

    for (const patch of invalidFields) {
      for (const direction of ['back', 'forward'] as const) {
        const subject = await fixture();
        await install(subject, journal(subject, patch));
        const before = readFileSync(claudeSwitchJournalPath({ journalDir: subject.deps.journalDir }), 'utf8');
        assert.deepEqual(await resolveClaudeSwitchJournal(subject.deps, direction), {
          outcome: 'refused', reason: 'journal-identity-invalid',
        });
        assert.deepEqual(subject.rows, []);
        assert.deepEqual(subject.commits, []);
        assert.equal(readFileSync(claudeSwitchJournalPath({ journalDir: subject.deps.journalDir }), 'utf8'), before);
      }

      const subject = await fixture();
      await install(subject, journal(subject, patch));
      const before = readFileSync(claudeSwitchJournalPath({ journalDir: subject.deps.journalDir }), 'utf8');
      await reconcileClaudeSwitch(subject.deps);
      assert.deepEqual(subject.rows, []);
      assert.deepEqual(subject.commits, []);
      assert.equal(readFileSync(claudeSwitchJournalPath({ journalDir: subject.deps.journalDir }), 'utf8'), before);
    }
  });

  it('allows archived slots and the current parked autoswitch trigger in recovery journals', async () => {
    const subject = await fixture();
    await install(subject, journal(subject, { trigger: 'parked' }));
    const listSlots = subject.slots.listSlots.bind(subject.slots);
    subject.slots.listSlots = () => listSlots().map((slot) => (
      slot.accountId === 'b' ? { ...slot, archivedAt: NOW } : slot
    ));

    assert.equal((await resolveClaudeSwitchJournal(subject.deps, 'back')).outcome, 'resolved');
    assert.deepEqual(subject.rows.map((row) => [row.fromAccount, row.toAccount, row.trigger]), [['a', 'b', 'parked']]);
  });

  it('a journal naming a really archived slot passes identity validation', async () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'qlb-journal-archived-')), 'qlb.sqlite');
    openStore(dbPath).close();
    const repository = SqliteClaudeSlotRepository.open(dbPath);
    try {
      const subject = await fixture(repository);
      const db = new DatabaseSync(dbPath);
      try {
        // No production writer archives a slot yet (S66), so set the column on the real row.
        db.prepare('UPDATE claude_slots SET archived_at = ? WHERE account_id = ?').run(NOW, 'b');
      } finally { db.close(); }
      assert.equal(subject.slots.listSlots().find((slot) => slot.accountId === 'b')?.archivedAt, NOW);
      const entry = await install(subject, journal(subject, { trigger: 'parked' }));

      assert.equal(validateClaudeSwitchJournalIdentity(entry, subject.slots.listSlots()), true);

      const stdout: string[] = [];
      const stderr: string[] = [];
      const command = createClaudeJournalResolveCommand({
        openStore: () => ({ close: () => {} }) as never,
        assertAdmitted: () => ({ ok: true }),
        makeSwitchDeps: async () => ({ deps: subject.deps }),
      });
      const ctx = { ...({} as CommandContext), stderr: (line: string) => stderr.push(line), stdout: (line: string) => stdout.push(line), env: subject.env, home: subject.home,
        config: { ...defaultConfig(subject.root), dbPath } };

      assert.equal(await command.execute!(['--back'], ctx), 0, stderr.join('\n'));
      assert.match(stdout.join('\n'), /^Claude journal resolved back/);
      assert.deepEqual(subject.rows.map((row) => [row.fromAccount, row.toAccount, row.trigger, row.outcome]), [['a', 'b', 'parked', 'rolled-back']]);
      assert.equal(journalExists(subject), false);
    } finally { repository.close(); }
  });

  it('propagates slot inventory failures rather than treating them as invalid journals', async () => {
    for (const recover of [
      (subject: Subject) => resolveClaudeSwitchJournal(subject.deps, 'back'),
      (subject: Subject) => reconcileClaudeSwitch(subject.deps),
    ]) {
      const subject = await fixture();
      await install(subject);
      subject.slots.listSlots = () => { throw new Error('slot inventory unavailable'); };

      await assert.rejects(recover(subject), /slot inventory unavailable/);
      assert.deepEqual(subject.rows, []);
      assert.deepEqual(subject.commits, []);
    }
  });

  it('doctor reports an invalid journal without exposing its identity fields', async () => {
    const subject = await fixture();
    const injected = {
      from: 'sk-ant-token-like-doctor-from',
      to: 'prose-like doctor target that must not be displayed',
      trigger: 'prose-like doctor trigger that must not be displayed',
    };
    await install(subject, journal(subject, injected));
    const dbPath = join(subject.root, 'qlb.sqlite');
    openStore(dbPath).close();
    seedDoctorSlotInventory(dbPath);

    const result = await claudeSwitchJournalCheck(dbPath, 'cutover', {
      journal: { journalDir: subject.deps.journalDir, home: subject.home, env: subject.env, configPath: subject.paths.globalConfigPath, keychainService: subject.paths.keychainService },
    });

    assert.deepEqual(result, { name: 'claude:switch-journal', level: 'FAIL', message: 'invalid journal' });
    for (const value of Object.values(injected)) assert.equal(result.message.includes(value), false);
  });

  it('journal resolve reports lock contention as a refusal instead of usage failure', async () => {
    const subject = await fixture();
    const stderr: string[] = [];
    const command = createClaudeJournalResolveCommand({
      openStore: () => ({ close: () => {} }) as never,
      assertAdmitted: () => ({ ok: true }),
      makeSwitchDeps: async () => ({ deps: subject.deps }),
      resolve: async () => { throw new ClaudeCodeLockTimeout(join(subject.root, 'fixture.lock')); },
    });
    const ctx = { ...({} as CommandContext), stderr: (line: string) => stderr.push(line), stdout: () => {}, env: subject.env, home: subject.home,
      config: { ...defaultConfig(subject.root), dbPath: join(subject.root, 'unused.sqlite') } };

    assert.equal(await command.execute!(['--forward'], ctx), 3);
    assert.deepEqual(stderr, ['qlb claude journal resolve: refused: lock-timeout']);
  });

  it('journal resolve reports unexpected failures without exposing their message', async () => {
    const subject = await fixture();
    const stderr: string[] = [];
    const command = createClaudeJournalResolveCommand({
      openStore: () => ({ close: () => {} }) as never,
      assertAdmitted: () => ({ ok: true }),
      makeSwitchDeps: async () => ({ deps: subject.deps }),
      resolve: async () => { throw new Error('sensitive backend detail'); },
    });
    const ctx = { ...({} as CommandContext), stderr: (line: string) => stderr.push(line), stdout: () => {}, env: subject.env, home: subject.home,
      config: { ...defaultConfig(subject.root), dbPath: join(subject.root, 'unused.sqlite') } };

    assert.equal(await command.execute!(['--back'], ctx), 1);
    assert.deepEqual(stderr, ['qlb claude journal resolve: failed']);
  });

  it('operator forward completes a step-7 journal with journal provenance', async () => {
    const subject = await fixture();
    await install(subject);
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', subject.target);

    const result = await resolveClaudeSwitchJournal(subject.deps, 'forward');

    assert.equal(result.outcome, 'resolved');
    assert.deepEqual(result.fingerprints, [digest('fixture-refresh-b').slice(0, 12)]);
    assert.equal(subject.active(), 'b');
    assert.equal(JSON.parse(readFileSync(subject.paths.globalConfigPath, 'utf8')).oauthAccount.accountUuid, 'b');
    assert.equal(subject.commits[0]?.setBy, 'journal');
    assert.equal(subject.commits[0]?.detail, 'journal-forward');
    assert.equal(journalExists(subject), false);
  });

  it('operator forward of a republish journal ends the republished account\'s wiped episode (T6)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-journal-wipe-'));
    const store = openStore(join(dir, 'qlb.db'));
    try {
      const subject = await fixture(SqliteClaudeSlotRepository.open(store.dbPath));
      subject.deps.store = store;
      store.setActiveLogin('anthropic', 'a', 'manual', NOW);
      store.recordClaudeWipeEpisode({ accountId: 'a', wiped: true, ts: 100 });
      await install(subject, journal(subject, { from: 'a', to: 'a', republish: true, detail: 'republish', credentialsWrittenHash: digest(subject.outgoing) }));

      assert.equal((await resolveClaudeSwitchJournal(subject.deps, 'forward')).outcome, 'resolved');
      store.recordClaudeWipeEpisode({ accountId: 'a', wiped: true, ts: 500 });

      const wiped = (new DatabaseSync(store.dbPath).prepare("SELECT ts FROM relogin_events WHERE kind = 'wiped' ORDER BY id").all() as Array<{ ts: number }>).map((row) => row.ts);
      assert.deepEqual(wiped, [100, 500]);
    } finally {
      store.close();
    }
  });

  it('a failed step-7 forward preserves the outgoing account for a later resplice', async () => {
    const subject = await fixture();
    await install(subject);
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', subject.target);
    subject.deps.store.commitClaudeSwitch = () => { throw new Error('sqlite failure'); };

    await assert.rejects(resolveClaudeSwitchJournal(subject.deps, 'forward'), /sqlite failure/);
    writeFileSync(subject.paths.globalConfigPath, `${JSON.stringify({ oauthAccount: { accountUuid: 'b' }, retained: 'operator edit' })}\n`);

    assert.equal((await resolveClaudeSwitchJournal(subject.deps, 'back')).outcome, 'resolved');
    assert.deepEqual(JSON.parse(readFileSync(subject.paths.globalConfigPath, 'utf8')), {
      oauthAccount: { accountUuid: 'a' }, retained: 'operator edit',
    });
  });

  it('back resolves a not-landed foreign credential without changing it', async () => {
    const subject = await fixture();
    const foreign = credential('foreign');
    const entry = await install(subject, journal(subject, { credentialsWritten: false }));
    await writeStagedRollback(subject.backend, entry.stagedBlobService, foreign);
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', foreign);

    assert.equal((await resolveClaudeSwitchJournal(subject.deps, 'back')).outcome, 'resolved');
    assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), foreign);
    assert.equal(journalExists(subject), false);
  });

  it('back reports an unreadable live credential separately from staged rollback data', async () => {
    const subject = await fixture();
    await install(subject);
    subject.deps.live.backend = wrappedBackend(subject.backend, {
      get: async (service, account) => {
        if (service === subject.paths.keychainService) throw new Error('keychain unavailable');
        return subject.backend.get(service, account);
      },
    });

    assert.deepEqual(await resolveClaudeSwitchJournal(subject.deps, 'back'), { outcome: 'refused', reason: 'live-unreadable' });
    assert.equal(journalExists(subject), true);
  });

  it('forward distinguishes unreadable target and invalid config refusals', async () => {
    const subject = await fixture();
    await install(subject);
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', subject.target);
    const readSlot = subject.deps.slots.readSlot.bind(subject.deps.slots);
    subject.deps.slots.readSlot = async () => { throw new Error('slot unavailable'); };
    assert.deepEqual(await resolveClaudeSwitchJournal(subject.deps, 'forward'), { outcome: 'refused', reason: 'target-unreadable' });

    subject.deps.slots.readSlot = readSlot;
    writeFileSync(subject.paths.globalConfigPath, '{invalid');
    assert.deepEqual(await resolveClaudeSwitchJournal(subject.deps, 'forward'), { outcome: 'refused', reason: 'config-invalid' });
    assert.equal(journalExists(subject), true);
  });

  it('forward reports resolved when journal cleanup fails after commit', async () => {
    const subject = await fixture();
    await install(subject);
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', subject.target);
    subject.deps.journalOps = {
      update: (_held, patch, options) => {
        if (patch.committed !== undefined) throw new Error('journal disk failure');
        return updateClaudeSwitchJournal(_held, patch, options);
      },
      remove: deleteClaudeSwitchJournal,
    };

    const result = await resolveClaudeSwitchJournal(subject.deps, 'forward');
    assert.equal(result.outcome, 'resolved');
    assert.deepEqual(result.cleanup, ['journal']);
    assert.equal(subject.active(), 'b');
    assert.equal(journalExists(subject), true);
  });

  it('forward remains resolved when the owner lock is compromised after commit', async () => {
    const subject = await fixture();
    await install(subject);
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', subject.target);
    subject.deps.journalOps = { update: () => journal(subject), remove: () => {} };
    subject.deps.locks = {
      owner: async (_options, callback) => {
        await callback({} as never);
        throw new ProperLockfileCompromised(join(subject.root, 'journal.lock'));
      },
    };

    const result = await resolveClaudeSwitchJournal(subject.deps, 'forward');
    assert.equal(result.outcome, 'resolved');
    assert.deepEqual(result.cleanup, ['lock-timeout']);
    assert.equal(subject.active(), 'b');

    const stderr: string[] = [];
    const stdout: string[] = [];
    const command = createClaudeJournalResolveCommand({
      openStore: () => ({ close: () => {} }) as never,
      assertAdmitted: () => ({ ok: true }),
      makeSwitchDeps: async () => ({ deps: subject.deps }),
      resolve: async () => result,
    });
    const ctx = { ...({} as CommandContext), stderr: (line: string) => stderr.push(line), stdout: (line: string) => stdout.push(line), env: subject.env, home: subject.home,
      config: { ...defaultConfig(subject.root), dbPath: join(subject.root, 'unused.sqlite') } };
    assert.equal(await command.execute!(['--forward'], ctx), 0);
    assert.deepEqual(stderr, ['qlb claude journal resolve: warning: completed with cleanup warnings: lock-timeout']);
    assert.equal(stdout.length, 1);
  });

  it('operator forward preserves a step-8 snapshot if commit fails, so back restores the outgoing config', async () => {
    const subject = await fixture();
    const changedConfig = `${JSON.stringify({ oauthAccount: { accountUuid: 'b' }, retained: 'yes' })}\n`;
    await install(subject, journal(subject, {
      step: 8, configText: subject.configText, configWrittenHash: digest(changedConfig),
      fromOauthAccount: { accountUuid: 'a' }, configWriteStarted: true, configWritten: true,
    }));
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', subject.target);
    writeFileSync(subject.paths.globalConfigPath, changedConfig);
    subject.deps.store.commitClaudeSwitch = () => { throw new Error('sqlite failure'); };

    await assert.rejects(resolveClaudeSwitchJournal(subject.deps, 'forward'), /sqlite failure/);
    const afterForward = readClaudeSwitchJournal({ journalDir: subject.deps.journalDir, home: subject.home, env: subject.env, configPath: subject.paths.globalConfigPath, keychainService: subject.paths.keychainService });
    assert.equal(afterForward.state, 'ok');
    if (afterForward.state === 'ok') assert.equal(afterForward.journal.configText, subject.configText);

    const back = await resolveClaudeSwitchJournal(subject.deps, 'back');
    assert.equal(back.outcome, 'resolved');
    assert.equal(readFileSync(subject.paths.globalConfigPath, 'utf8'), subject.configText);
    assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), subject.outgoing);
  });

  it('operator forward refuses a step-8 journal after an unrelated config edit', async () => {
    const subject = await fixture();
    const written = `${JSON.stringify({ oauthAccount: { accountUuid: 'b' }, retained: 'yes' })}\n`;
    await install(subject, journal(subject, {
      step: 8, configText: subject.configText, configWrittenHash: digest(written),
      fromOauthAccount: { accountUuid: 'a' }, configWriteStarted: true, configWritten: true,
    }));
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', subject.target);
    const edited = `${JSON.stringify({ oauthAccount: { accountUuid: 'b' }, retained: 'operator edit' })}\n`;
    writeFileSync(subject.paths.globalConfigPath, edited);

    assert.deepEqual(await resolveClaudeSwitchJournal(subject.deps, 'forward'), { outcome: 'refused', reason: 'config-moved' });
    assert.equal(readFileSync(subject.paths.globalConfigPath, 'utf8'), edited);
    assert.equal(journalExists(subject), true);
  });
  it('a crash after step 7 restores live and config byte-equal, then a new switch succeeds', async () => {
    const subject = await fixture();
    const changedConfig = `${JSON.stringify({ oauthAccount: { accountUuid: 'b' }, retained: 'yes' })}\n`;
    const entry = await install(subject, journal(subject, {
      step: 8, configText: subject.configText, configWrittenHash: digest(changedConfig),
      fromOauthAccount: { accountUuid: 'a' }, configWriteStarted: true, configWritten: true,
    }));
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', subject.target);
    writeFileSync(subject.paths.globalConfigPath, changedConfig);
    await reconcileClaudeSwitch(subject.deps);
    assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), subject.outgoing);
    assert.equal(readFileSync(subject.paths.globalConfigPath, 'utf8'), subject.configText);
    assert.equal(journalExists(subject), false);
    assert.equal(await readStagedRollback(subject.backend, entry.stagedBlobService), null);
    assert.deepEqual(subject.rows.map((row) => [row.outcome, row.detail]), [['rolled-back', 'crash-reconcile']]);
    assert.equal((await switchClaude(subject.deps, { to: 'b', trigger: 'manual' })).outcome, 'ok');
  });

  it('marks recovered republish rollbacks so they never count as switches', async () => {
    const subject = await fixture();
    await install(subject, journal(subject, { republish: true }));
    await reconcileClaudeSwitch(subject.deps);
    assert.deepEqual(subject.rows.map((row) => [row.outcome, row.detail]), [['rolled-back', 'republish:crash-reconcile']]);
  });

  it('marks operator republish rollbacks so they never count as switches', async () => {
    const subject = await fixture();
    await install(subject, journal(subject, { republish: true }));
    assert.equal((await resolveClaudeSwitchJournal(subject.deps, 'back')).outcome, 'resolved');
    assert.deepEqual(subject.rows.map((row) => [row.outcome, row.detail]), [['rolled-back', 'republish:journal-back']]);
  });

  it('a staged delete failure leaves a finished journal for the next switch cleanup', async () => {
    const subject = await fixture();
    const entry = await install(subject);
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', subject.target);
    let failOnce = true;
    subject.deps.live.backend = wrappedBackend(subject.backend, {
      delete: async (service, account) => {
        if (service === entry.stagedBlobService && failOnce) {
          failOnce = false;
          throw new Error('staged delete failed');
        }
        await subject.backend.delete(service, account);
      },
    });
    await assert.rejects(reconcileClaudeSwitch(subject.deps), /staged delete failed/);
    const afterFailure = readClaudeSwitchJournal({ journalDir: subject.deps.journalDir, home: subject.home, env: subject.env, configPath: subject.paths.globalConfigPath, keychainService: subject.paths.keychainService });
    assert.equal(afterFailure.state, 'ok');
    if (afterFailure.state === 'ok') assert.equal(afterFailure.journal.closed, 'rolled-back');
    assert.equal(await readStagedRollback(subject.backend, entry.stagedBlobService), subject.outgoing);
    assert.equal((await switchClaude(subject.deps, { to: 'b', trigger: 'manual' })).outcome, 'ok');
    assert.equal(journalExists(subject), false);
    assert.equal(await readStagedRollback(subject.backend, entry.stagedBlobService), null);
    assert.equal(subject.rows.filter((row) => row.outcome === 'rolled-back').length, 1);
  });

  it('a journal delete failure leaves a finished journal for the next switch cleanup', async () => {
    const subject = await fixture();
    const entry = await install(subject);
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', subject.target);
    let failOnce = true;
    subject.deps.journalOps = {
      update: updateClaudeSwitchJournal,
      remove: (...args) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('journal delete failed');
        }
        deleteClaudeSwitchJournal(...args);
      },
    };
    await assert.rejects(reconcileClaudeSwitch(subject.deps), /journal delete failed/);
    const afterFailure = readClaudeSwitchJournal({ journalDir: subject.deps.journalDir, home: subject.home, env: subject.env, configPath: subject.paths.globalConfigPath, keychainService: subject.paths.keychainService });
    assert.equal(afterFailure.state, 'ok');
    if (afterFailure.state === 'ok') assert.equal(afterFailure.journal.closed, 'rolled-back');
    assert.equal(await readStagedRollback(subject.backend, entry.stagedBlobService), null);
    assert.equal((await switchClaude(subject.deps, { to: 'b', trigger: 'manual' })).outcome, 'ok');
    assert.equal(journalExists(subject), false);
    assert.equal(subject.rows.filter((row) => row.outcome === 'rolled-back').length, 1);
  });

  it('a C-swap process leaves live, config, journal, and staged state untouched without taking a lock', async () => {
    const subject = await fixture();
    const entry = await install(subject);
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', subject.target);
    subject.deps.cswapProcesses = () => [{ pid: 123 }];
    let locks = 0;
    subject.deps.locks = {
      switch: async () => { locks += 1; throw new Error('must not lock'); },
    };
    const before = {
      live: await subject.backend.get(subject.paths.keychainService, 'fixture-user'),
      config: readFileSync(subject.paths.globalConfigPath, 'utf8'),
      journal: readFileSync(claudeSwitchJournalPath({ journalDir: subject.deps.journalDir }), 'utf8'),
      staged: await readStagedRollback(subject.backend, entry.stagedBlobService),
    };
    await reconcileClaudeSwitch(subject.deps);
    assert.deepEqual({
      live: await subject.backend.get(subject.paths.keychainService, 'fixture-user'),
      config: readFileSync(subject.paths.globalConfigPath, 'utf8'),
      journal: readFileSync(claudeSwitchJournalPath({ journalDir: subject.deps.journalDir }), 'utf8'),
      staged: await readStagedRollback(subject.backend, entry.stagedBlobService),
    }, before);
    assert.equal(locks, 0);
    assert.deepEqual(subject.warnings, ['cswap-process-alive']);
  });

  it('a failed C-swap process check leaves live, config, journal, and staged state untouched without taking a lock', async () => {
    const subject = await fixture();
    const entry = await install(subject);
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', subject.target);
    subject.deps.cswapProcesses = () => { throw new Error('process table unavailable'); };
    let locks = 0;
    subject.deps.locks = {
      switch: async () => { locks += 1; throw new Error('must not lock'); },
    };
    const before = {
      live: await subject.backend.get(subject.paths.keychainService, 'fixture-user'),
      config: readFileSync(subject.paths.globalConfigPath, 'utf8'),
      journal: readFileSync(claudeSwitchJournalPath({ journalDir: subject.deps.journalDir }), 'utf8'),
      staged: await readStagedRollback(subject.backend, entry.stagedBlobService),
    };
    await reconcileClaudeSwitch(subject.deps);
    assert.deepEqual({
      live: await subject.backend.get(subject.paths.keychainService, 'fixture-user'),
      config: readFileSync(subject.paths.globalConfigPath, 'utf8'),
      journal: readFileSync(claudeSwitchJournalPath({ journalDir: subject.deps.journalDir }), 'utf8'),
      staged: await readStagedRollback(subject.backend, entry.stagedBlobService),
    }, before);
    assert.equal(locks, 0);
    assert.deepEqual(subject.warnings, ['cswap-process-check-failed']);
  });

  it('a C-swap process appearing under the owner lock leaves recovery untouched and switch refuses', async () => {
    const subject = await fixture();
    const entry = await install(subject);
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', subject.target);
    let checks = 0;
    subject.deps.cswapProcesses = () => {
      checks += 1;
      return checks === 1 ? [] : [{ pid: 123 }];
    };
    const before = {
      live: await subject.backend.get(subject.paths.keychainService, 'fixture-user'),
      config: readFileSync(subject.paths.globalConfigPath, 'utf8'),
      journal: readFileSync(claudeSwitchJournalPath({ journalDir: subject.deps.journalDir }), 'utf8'),
      staged: await readStagedRollback(subject.backend, entry.stagedBlobService),
    };
    await reconcileClaudeSwitch(subject.deps);
    assert.deepEqual({
      live: await subject.backend.get(subject.paths.keychainService, 'fixture-user'),
      config: readFileSync(subject.paths.globalConfigPath, 'utf8'),
      journal: readFileSync(claudeSwitchJournalPath({ journalDir: subject.deps.journalDir }), 'utf8'),
      staged: await readStagedRollback(subject.backend, entry.stagedBlobService),
    }, before);
    assert.equal(checks, 2);
    assert.deepEqual(subject.warnings, ['cswap-process-alive']);
    assert.equal((await switchClaude(subject.deps, { to: 'b', trigger: 'manual' })).outcome, 'refused');
  });

  it('a failed C-swap check under the owner lock leaves recovery untouched and switch refuses', async () => {
    const subject = await fixture();
    const entry = await install(subject);
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', subject.target);
    let checks = 0;
    subject.deps.cswapProcesses = () => {
      checks += 1;
      if (checks === 1) return [];
      throw new Error('process table unavailable');
    };
    const before = {
      live: await subject.backend.get(subject.paths.keychainService, 'fixture-user'),
      config: readFileSync(subject.paths.globalConfigPath, 'utf8'),
      journal: readFileSync(claudeSwitchJournalPath({ journalDir: subject.deps.journalDir }), 'utf8'),
      staged: await readStagedRollback(subject.backend, entry.stagedBlobService),
    };
    await reconcileClaudeSwitch(subject.deps);
    assert.deepEqual({
      live: await subject.backend.get(subject.paths.keychainService, 'fixture-user'),
      config: readFileSync(subject.paths.globalConfigPath, 'utf8'),
      journal: readFileSync(claudeSwitchJournalPath({ journalDir: subject.deps.journalDir }), 'utf8'),
      staged: await readStagedRollback(subject.backend, entry.stagedBlobService),
    }, before);
    assert.equal(checks, 2);
    assert.deepEqual(subject.warnings, ['cswap-process-check-failed']);
    assert.equal((await switchClaude(subject.deps, { to: 'b', trigger: 'manual' })).outcome, 'refused');
  });

  it('a crash before the live write needs no staged item', async () => {
    const subject = await fixture();
    await install(subject, journal(subject, { step: 6, stagedWritten: false, credentialsWriteStarted: false, credentialsWritten: false }));
    await reconcileClaudeSwitch(subject.deps);
    assert.equal(journalExists(subject), false);
    assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), subject.outgoing);
    assert.equal(readFileSync(subject.paths.globalConfigPath, 'utf8'), subject.configText);
    assert.equal(subject.rows[0]?.detail, 'crash-reconcile');
  });

  it('a crash between the SQLite commit and the journal marker is never rolled back', async () => {
    const subject = await fixture();
    const entry = await install(subject);
    subject.committed.add(entry.attemptId);
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', subject.target);
    const changedConfig = `${JSON.stringify({ oauthAccount: { accountUuid: 'b' }, retained: 'yes' })}\n`;
    writeFileSync(subject.paths.globalConfigPath, changedConfig);
    await reconcileClaudeSwitch(subject.deps);
    assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), subject.target);
    assert.equal(readFileSync(subject.paths.globalConfigPath, 'utf8'), changedConfig);
    assert.equal(journalExists(subject), true);
    assert.notEqual(await readStagedRollback(subject.backend, entry.stagedBlobService), null);
    assert.equal(subject.rows.length, 0);
  });

  it('live-moved keeps journal and staged item and writes nothing', async () => {
    const subject = await fixture();
    const entry = await install(subject);
    const moved = credential('moved');
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', moved);
    const beforeConfig = readFileSync(subject.paths.globalConfigPath, 'utf8');
    await reconcileClaudeSwitch(subject.deps);
    assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), moved);
    assert.equal(readFileSync(subject.paths.globalConfigPath, 'utf8'), beforeConfig);
    assert.equal(journalExists(subject), true);
    assert.equal(await readStagedRollback(subject.backend, entry.stagedBlobService), subject.outgoing);
    assert.deepEqual(subject.warnings, ['reconcile-unresolved']);
    assert.equal(subject.rows.length, 0);
  });

  it('staged-unreadable keeps journal and staged item and writes nothing', async () => {
    const subject = await fixture();
    const entry = await install(subject, journal(subject, { stagedWritten: false }));
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', subject.target);
    const beforeConfig = readFileSync(subject.paths.globalConfigPath, 'utf8');
    await reconcileClaudeSwitch(subject.deps);
    assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), subject.target);
    assert.equal(readFileSync(subject.paths.globalConfigPath, 'utf8'), beforeConfig);
    assert.equal(journalExists(subject), true);
    assert.equal(await readStagedRollback(subject.backend, entry.stagedBlobService), null);
    assert.deepEqual(subject.warnings, ['reconcile-unresolved']);
    assert.equal(subject.rows.length, 0);
  });

  it('a second run changes nothing', async () => {
    const subject = await fixture();
    await install(subject);
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', subject.target);
    await reconcileClaudeSwitch(subject.deps);
    const snapshot = JSON.stringify({ live: await subject.backend.get(subject.paths.keychainService, 'fixture-user'), config: readFileSync(subject.paths.globalConfigPath, 'utf8'), rows: subject.rows, journal: journalExists(subject) });
    await reconcileClaudeSwitch(subject.deps);
    assert.equal(JSON.stringify({ live: await subject.backend.get(subject.paths.keychainService, 'fixture-user'), config: readFileSync(subject.paths.globalConfigPath, 'utf8'), rows: subject.rows, journal: journalExists(subject) }), snapshot);
  });

  it('a live owner is left alone', async () => {
    const subject = await fixture();
    const entry = await install(subject);
    subject.deps.ownerLiveness = async () => 'alive';
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', subject.target);
    await reconcileClaudeSwitch(subject.deps);
    assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), subject.target);
    assert.equal(journalExists(subject), true);
    assert.equal(await readStagedRollback(subject.backend, entry.stagedBlobService), subject.outgoing);
    assert.equal(subject.rows.length, 0);
  });

  it('a malformed journal refuses', async () => {
    const subject = await fixture();
    mkdirSync(subject.deps.journalDir!, { recursive: true });
    writeFileSync(claudeSwitchJournalPath({ journalDir: subject.deps.journalDir }), '{not-json');
    await reconcileClaudeSwitch(subject.deps);
    const result = await switchClaude(subject.deps, { to: 'b', trigger: 'manual' });
    assert.equal(result.reason, 'switch-journal-malformed');
    assert.equal(journalExists(subject), true);
    assert.equal(subject.rows.at(-1)?.reason, 'switch-journal-malformed');
  });

  it('reconcile runs after admission', async () => {
    const subject = await fixture();
    await install(subject);
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', subject.target);
    const events: string[] = [];
    const command = createSwitchAnthropicCommand({
      openStore: () => ({ close: () => {} }) as never,
      bootstrap: async (hooks) => {
        events.push('bootstrap');
        await hooks?.assertAdmitted?.();
        events.push('admitted');
        await hooks?.reconcileJournals?.();
        events.push('reconciled');
      },
      assertAdmitted: () => { events.push('admission'); return { ok: true }; },
      makeSwitchDeps: async () => { events.push('make'); return { deps: subject.deps }; },
      switchClaude: async () => { events.push('switch'); return { outcome: 'noop', from: 'a', to: 'b', attempt: 'next-switch', exitCode: 0 }; },
    });
    const ctx: CommandContext = {
      stdout: () => {}, stderr: () => {}, env: subject.env, home: subject.home, config: { dbPath: join(subject.root, 'unused.sqlite') },
      loadConfig: () => ({ dbPath: join(subject.root, 'unused.sqlite') }), registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
    } as unknown as CommandContext;
    assert.equal(await command.execute!(['b'], ctx), 0);
    assert.deepEqual(events, ['bootstrap', 'admission', 'admitted', 'make', 'reconciled', 'switch']);
    assert.equal(journalExists(subject), false);
  });

  it('gate and doctor diagnostics leave a held Claude switch journal byte-identical', async () => {
    const subject = await fixture();
    await install(subject);
    const path = claudeSwitchJournalPath({ journalDir: subject.deps.journalDir });
    const before = createHash('sha256').update(readFileSync(path)).digest('hex');
    const dbPath = join(subject.root, 'qlb.sqlite');
    const store = openStore(dbPath);
    try { store.close(); } catch { /* test cleanup only */ }
    const options = {
      journal: { journalDir: subject.deps.journalDir, home: subject.home, env: subject.env, configPath: subject.paths.globalConfigPath, keychainService: subject.paths.keychainService },
      ownerLiveness: async () => 'dead' as const,
    };

    await withClaudeSwitchJournalOwner(options.journal, async () => {
      assert.equal(await runPiGate('anthropic', {
        dbPath, env: subject.env, guard: () => true, admitted: () => ({ ok: true }),
        cswapProcesses: () => [], prerequisites: async () => {}, deliver: () => {},
        provider: { read: async () => undefined as never },
      }), 1);
      assert.deepEqual(await journalInProgressCheck(dbPath, 'cutover', { ...options, journalDir: join(subject.root, 'backups') }), {
        name: 'journal:in-progress', level: 'INFO', message: `Claude switch journal ${path} is held`,
      });
      assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), before);
    });
  });

  it('only an admitted switch reconciliation clears a free orphaned journal', async () => {
    const subject = await fixture();
    await install(subject);
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', subject.target);
    const path = claudeSwitchJournalPath({ journalDir: subject.deps.journalDir });
    const before = createHash('sha256').update(readFileSync(path)).digest('hex');
    const dbPath = join(subject.root, 'qlb.sqlite');
    const store = openStore(dbPath);
    store.close();
    seedDoctorSlotInventory(dbPath);

    assert.equal(await runPiGate('anthropic', {
      dbPath, env: subject.env, guard: () => true, admitted: () => ({ ok: true }),
      cswapProcesses: () => [], prerequisites: async () => {}, deliver: () => {},
      provider: { read: async () => undefined as never },
    }), 1);
    assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), before);
    assert.equal((await claudeSwitchJournalCheck(dbPath, 'cutover', {
      journal: { journalDir: subject.deps.journalDir, home: subject.home, env: subject.env, configPath: subject.paths.globalConfigPath, keychainService: subject.paths.keychainService },
      ownerLiveness: async () => 'dead' as const,
    })).level, 'FAIL');
    assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), before);

    const command = createSwitchAnthropicCommand({
      openStore: () => ({ close: () => {} }) as never,
      bootstrap: async (hooks) => { await hooks?.assertAdmitted?.(); await hooks?.reconcileJournals?.(); },
      assertAdmitted: () => ({ ok: true }),
      makeSwitchDeps: async () => ({ deps: subject.deps }),
      switchClaude: async () => ({ outcome: 'noop', from: 'a', to: 'b', attempt: 'next-switch', exitCode: 0 }),
    });
    const ctx = { ...({} as CommandContext), stdout: () => {}, stderr: () => {}, env: subject.env, home: subject.home,
      config: { ...defaultConfig(subject.root), dbPath } };
    assert.equal(await command.execute!(['b'], ctx), 0);
    assert.equal(journalExists(subject), false);
  });

  it('a committed switch is never rolled back', async () => {
    const subject = await fixture();
    const entry = await install(subject, journal(subject, { committed: NOW }));
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', subject.target);
    await reconcileClaudeSwitch(subject.deps);
    assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), subject.target);
    assert.equal(journalExists(subject), true);
    assert.equal(await readStagedRollback(subject.backend, entry.stagedBlobService), subject.outgoing);
  });

  describe('forward with the target slot item gone', () => {
    const TARGET_SERVICE = qlbKeychainService('anthropic', 'b');
    const FIX = 'Claude slot b: its stored login was removed. Run `qlb claude journal resolve --back`; once it resolves, log in to Claude Code as this account and run `qlb claude add --replace b`; if qlb auto switched accounts before you ran it, run qlb doctor; it names the restore-unclaimed command';

    async function forwardSubject(scenario: SlotItemScenario, patch: (subject: Subject) => Partial<ClaudeSwitchJournal> = () => ({})) {
      const slot = scenario.make(TARGET_SERVICE);
      const subject = await fixture(new InMemoryClaudeSlotRepository(), slot.backend);
      await install(subject, journal(subject, patch(subject)));
      await subject.backend.set(subject.paths.keychainService, 'fixture-user', subject.target);
      await slot.breakRead();
      return subject;
    }

    async function assertUntouched(subject: Subject): Promise<void> {
      assert.equal(journalExists(subject), true);
      assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), subject.target);
      assert.equal(readFileSync(subject.paths.globalConfigPath, 'utf8'), subject.configText);
      assert.deepEqual(subject.commits, []);
      assert.equal(subject.active(), 'a');
    }

    for (const scenario of removedSlotItem) {
      it(`refuses target-slot-removed and names the fix (${scenario.label})`, async () => {
        const subject = await forwardSubject(scenario);
        assert.deepEqual(await resolveClaudeSwitchJournal(subject.deps, 'forward'), { outcome: 'refused', reason: 'target-slot-removed' });
        assert.deepEqual(subject.warnings, [FIX]);
        await assertUntouched(subject);
      });
    }

    for (const scenario of unreadableSlotItem) {
      it(`${scenario.label} keeps target-unreadable with no re-add advice`, async () => {
        const subject = await forwardSubject(scenario);
        assert.deepEqual(await resolveClaudeSwitchJournal(subject.deps, 'forward'), { outcome: 'refused', reason: 'target-unreadable' });
        assert.deepEqual(subject.warnings, []);
        await assertUntouched(subject);
      });
    }

    const plannedConfig = `${JSON.stringify({ oauthAccount: { accountUuid: 'b' }, retained: 'yes' })}\n`;
    const followable: ReadonlyArray<readonly [string, (subject: Subject) => Partial<ClaudeSwitchJournal>]> = [
      ['a step-7 journal', () => ({})],
      ['a step-8 journal whose config write had not landed', (subject) => ({ step: 8, configWriteStarted: true, configText: subject.configText, configWrittenHash: digest(plannedConfig), fromOauthAccount: { accountUuid: 'a' } })],
    ];
    for (const [label, patch] of followable) {
      it(`the named fix resolves ${label}: --back, a new Claude Code login as the target, then qlb claude add --replace`, async () => {
        const subject = await forwardSubject(removedSlotItem.find((scenario) => scenario.label.startsWith('the in-memory'))!, patch);
        assert.equal((await resolveClaudeSwitchJournal(subject.deps, 'forward')).reason, 'target-slot-removed');

        assert.equal((await resolveClaudeSwitchJournal(subject.deps, 'back')).outcome, 'resolved');
        assert.equal(journalExists(subject), false);
        assert.equal(subject.active(), 'a');
        assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), subject.outgoing);
        assert.equal(readFileSync(subject.paths.globalConfigPath, 'utf8'), subject.configText);

        const relogin = credential('b-relogin');
        await subject.backend.set(subject.paths.keychainService, 'fixture-user', relogin);
        writeFileSync(subject.paths.globalConfigPath, `${JSON.stringify({ oauthAccount: { accountUuid: 'b', emailAddress: 'b@example.test', organizationUuid: 'org-b' } })}\n`);
        const added = await addClaudeLogin({ credential: relogin, config: JSON.parse(readFileSync(subject.paths.globalConfigPath, 'utf8')), replace: 'b', slots: subject.slots });
        assert.equal(added.accountId, 'b');
        assert.equal((await subject.slots.readSlot('b', { fresh: true })).credential, relogin);
      });
    }

    it('after Claude Code renewed the target login, --back refuses live-not-outgoing and keeps the journal', async () => {
      const subject = await forwardSubject(removedSlotItem.find((scenario) => scenario.label.startsWith('the in-memory'))!);
      const renewed = credential('b-renewed');
      await subject.backend.set(subject.paths.keychainService, 'fixture-user', renewed);
      assert.equal((await resolveClaudeSwitchJournal(subject.deps, 'forward')).reason, 'target-slot-removed');
      assert.deepEqual(await resolveClaudeSwitchJournal(subject.deps, 'back'), { outcome: 'refused', reason: 'live-not-outgoing' });
      assert.equal(journalExists(subject), true);
      assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), renewed);
    });

    it('qlb claude journal resolve --forward prints the removal and the fix on stderr and exits 3', async () => {
      const subject = await forwardSubject(removedSlotItem[0]!);
      const stdout: string[] = [];
      const stderr: string[] = [];
      const command = createClaudeJournalResolveCommand({
        openStore: () => ({ close: () => {} }) as never,
        assertAdmitted: () => ({ ok: true }),
        makeSwitchDeps: async (_ctx, _store, warn) => ({ deps: { ...subject.deps, warn } }),
      });
      const ctx = { ...({} as CommandContext), stderr: (line: string) => stderr.push(line), stdout: (line: string) => stdout.push(line), env: subject.env, home: subject.home,
        config: { ...defaultConfig(subject.root), dbPath: join(subject.root, 'unused.sqlite') } };

      assert.equal(await command.execute!(['--forward'], ctx), 3);
      assert.deepEqual(stderr, [`qlb claude journal resolve: warning: ${FIX}`, 'qlb claude journal resolve: refused: target-slot-removed']);
      assert.deepEqual(stdout, []);
      await assertUntouched(subject);
    });
  });
});

describe('a Claude switch journal whose owner QLB cannot prove gone (SAN-344)', () => {
  async function exitedPid(): Promise<number> {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await new Promise((resolve) => child.once('exit', resolve));
    assert.ok(child.pid !== undefined);
    return child.pid;
  }

  /** A journal owned by `owner`, checked by the production owner check, with the target credential already live. */
  async function orphan(owner: ClaudeSwitchJournal['owner']) {
    const subject = await fixture();
    delete subject.deps.ownerLiveness;
    const entry = await install(subject, journal(subject, { owner }));
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', subject.target);
    return { subject, entry };
  }

  // This running process, recorded with no start time: ps can show neither that it wrote the journal nor that it is gone.
  const unproven = { pid: process.pid, lstart: '' };

  it('crash recovery leaves the journal, the staged copy, the live credential and the config alone', async () => {
    const { subject, entry } = await orphan(unproven);
    await reconcileClaudeSwitch(subject.deps);
    assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), subject.target);
    assert.equal(readFileSync(subject.paths.globalConfigPath, 'utf8'), subject.configText);
    assert.equal(journalExists(subject), true);
    assert.equal(await readStagedRollback(subject.backend, entry.stagedBlobService), subject.outgoing);
    assert.deepEqual(subject.rows, []);
  });

  it('crash recovery still rolls back a journal whose owner pid signal 0 finds gone', async () => {
    const { subject } = await orphan({ pid: await exitedPid(), lstart: '' });
    await reconcileClaudeSwitch(subject.deps);
    assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), subject.outgoing);
    assert.equal(journalExists(subject), false);
    assert.deepEqual(subject.rows.map((row) => row.outcome), ['rolled-back']);
  });

  it('qlb claude journal resolve refuses both directions with owner-liveness-unknown', async () => {
    const { subject, entry } = await orphan(unproven);
    for (const direction of ['forward', 'back'] as const) {
      assert.deepEqual(await resolveClaudeSwitchJournal(subject.deps, direction), { outcome: 'refused', reason: 'owner-liveness-unknown' });
    }
    assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), subject.target);
    assert.equal(journalExists(subject), true);
    assert.equal(await readStagedRollback(subject.backend, entry.stagedBlobService), subject.outgoing);
    assert.deepEqual(subject.rows, []);
  });

  // The owner reads as gone before the locks and as unknown under them: the second check alone decides.
  function goneThenUnknown(): NonNullable<ClaudeSwitchDeps['ownerLiveness']> {
    const answers: ProcessLiveness[] = ['dead', 'unknown'];
    return async () => answers.shift() ?? 'unknown';
  }

  it('crash recovery checks the owner again under the locks and leaves it when ps cannot tell', async () => {
    const { subject, entry } = await orphan(unproven);
    subject.deps.ownerLiveness = goneThenUnknown();
    await reconcileClaudeSwitch(subject.deps);
    assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), subject.target);
    assert.equal(journalExists(subject), true);
    assert.equal(await readStagedRollback(subject.backend, entry.stagedBlobService), subject.outgoing);
    assert.deepEqual(subject.rows, []);
  });

  it('qlb claude journal resolve checks the owner again under the locks and refuses owner-liveness-unknown', async () => {
    const { subject } = await orphan(unproven);
    for (const direction of ['forward', 'back'] as const) {
      subject.deps.ownerLiveness = goneThenUnknown();
      assert.deepEqual(await resolveClaudeSwitchJournal(subject.deps, direction), { outcome: 'refused', reason: 'owner-liveness-unknown' });
    }
    assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), subject.target);
    assert.equal(journalExists(subject), true);
  });

  it('doctor claude:switch-journal fails without sending the operator to journal resolve', async () => {
    const { subject, entry } = await orphan(unproven);
    const dbPath = join(subject.root, 'qlb.sqlite');
    openStore(dbPath).close();
    seedDoctorSlotInventory(dbPath);
    const journalOptions = { journalDir: subject.deps.journalDir, home: subject.home, env: subject.env, configPath: subject.paths.globalConfigPath, keychainService: subject.paths.keychainService };
    const path = claudeSwitchJournalPath({ journalDir: subject.deps.journalDir });
    assert.deepEqual(await claudeSwitchJournalCheck(dbPath, 'cutover', { journal: journalOptions }), {
      name: 'claude:switch-journal', level: 'FAIL',
      message: `unfinished Claude switch journal ${path}: attemptId=${entry.attemptId} step=${entry.step} from=${entry.from} to=${entry.to}; QLB cannot tell whether process ${process.pid}, which wrote it, still runs, so it is left alone`,
    });
  });

  it('doctor journal:in-progress warns that the journal may still be in progress', async () => {
    const { subject } = await orphan(unproven);
    const dbPath = join(subject.root, 'qlb.sqlite');
    openStore(dbPath).close();
    const journalOptions = { journalDir: subject.deps.journalDir, home: subject.home, env: subject.env, configPath: subject.paths.globalConfigPath, keychainService: subject.paths.keychainService };
    const path = claudeSwitchJournalPath({ journalDir: subject.deps.journalDir });
    assert.deepEqual(await journalInProgressCheck(dbPath, 'cutover', { journal: journalOptions, journalDir: join(subject.root, 'backups') }), {
      name: 'journal:in-progress', level: 'WARN', message: `Claude switch journal ${path} may be in progress: QLB cannot tell whether process ${process.pid}, which wrote it, still runs`,
    });
  });
});

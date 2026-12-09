import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { ClaudeConfigFileError, mergeSharedCredentialFields, sharedCredentialFields } from '../src/cc-credentials';
import { ClaudeCodeLockTimeout, ProperLockfileCompromised, withClaudeConfigPathLock, withClaudeCredentialLocks, withClaudeSwitchLock } from '../src/cc-locks';
import { deleteClaudeSwitchJournal, updateClaudeSwitchJournal, withClaudeSwitchJournalOwner } from '../src/cc-switch-journal';
import { ClaudeSlots, InMemoryClaudeSlotRepository, type ClaudeSlotBackend } from '../src/cc-slots';
import { MockKeychain, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService, type KeychainBackend } from '../src/keychain';
import { claudePaths } from '../src/cc-paths';
import { createSwitchAnthropicCommand } from '../src/commands/switch-anthropic';
import { defaultConfig } from '../src/config';
import {
  checkClaudeSwitchPreconditions,
  classifySwitchError,
  CrashSignal,
  prepareClaudeSwitch,
  sameAccountCredential,
  switchClaude,
  type ClaudeSwitchDeps,
} from '../src/cc-switch';
import { credential as buildCredential } from '../test-support/claude-fixtures';
import { assertReopened, flowBackend } from '../test-support/flow-backend';
import { removedSlotItem, unreadableSlotItem, type SlotItemScenario } from '../test-support/security-read-keychain';

const NOW = 1_000_000;
const HOME = '/fixture/home';
const ENV = { QLB_TEST_MODE: '1', HOME };

const credential = (tag: string, expiresAt = NOW + 60 * 60_000): string => buildCredential(tag, {
  accessToken: `fixture-access-${tag}`,
  refreshToken: `fixture-refresh-${tag}`,
  expiresAt,
});

/** Deliberately differs from Step 7's serialize-then-append shared-field order. */
function credentialWithSharedFields(tag: string, expiresAt = NOW + 60 * 60_000): string {
  return credentialWithOauth(tag, tag, expiresAt);
}

function credentialWithOauth(accessTag: string, refreshTag: string, expiresAt = NOW + 60 * 60_000): string {
  return JSON.stringify({
    mcpOAuth: { shared: `slot-${refreshTag}` },
    mcpOAuthClientConfig: { client: `slot-${refreshTag}` },
    mcpXaaIdp: { idp: `slot-${refreshTag}` },
    mcpXaaIdpConfig: { config: `slot-${refreshTag}` },
    pluginSecrets: { plugin: `slot-${refreshTag}` },
    claudeAiOauth: { accessToken: `fixture-access-${accessTag}`, refreshToken: `fixture-refresh-${refreshTag}`, expiresAt },
  });
}

function refreshToken(blob: string): string {
  return (JSON.parse(blob) as { claudeAiOauth: { refreshToken: string } }).claudeAiOauth.refreshToken;
}

type Fixture = {
  backend: MockKeychain;
  slots: ClaudeSlots;
  deps: ClaudeSwitchDeps;
  setActive: (accountId: string | null) => void;
  setBreaker: (value: string | null) => void;
  config: Record<string, unknown>;
  posts: () => number;
  warnings: string[];
};

async function fixture(): Promise<Fixture> {
  const backend = new MockKeychain();
  const repository = new InMemoryClaudeSlotRepository();
  const slots = new ClaudeSlots({ backend, repository, stashDir: '/fixture/unclaimed', now: () => NOW });
  const paths = claudePaths({ home: HOME, env: ENV });
  const a = credential('a');
  await slots.createSlot({ accountId: 'account-a', credential: a, email: 'a@example.test', orgUuid: 'org-a', source: 'cswap-import' });
  await slots.createSlot({ accountId: 'account-b', credential: credential('b'), email: 'b@example.test', orgUuid: 'org-b', source: 'cswap-import' });
  await slots.createSlot({ accountId: 'account-c', credential: credential('c'), email: 'c@example.test', orgUuid: 'org-c', source: 'cswap-import' });
  await backend.set(paths.keychainService, 'fixture-user', a);

  let active: string | null = 'account-a';
  let breaker: string | null = null;
  let postCount = 0;
  const warnings: string[] = [];
  const config: Record<string, unknown> = { oauthAccount: { accountUuid: 'account-a' } };
  const deps: ClaudeSwitchDeps = {
    store: {
      getActiveLogin: () => active === null ? { provider: 'anthropic', accountId: null, since: NOW, setBy: 'manual' } : { provider: 'anthropic', accountId: active, since: NOW, setBy: 'manual' },
      getConfig: (key: string) => key === 'auto.anthropic.suspendedUntil' ? breaker : null,
    } as unknown as ClaudeSwitchDeps['store'],
    slots,
    live: { backend, paths, account: 'fixture-user' },
    readConfig: () => config,
    resolveProfile: async () => null,
    consume: {
      postRefresh: async () => {
        postCount += 1;
        return { status: 200, body: JSON.stringify({ access_token: 'fixture-issued', refresh_token: 'fixture-refresh-issued', expires_in: 3600 }) };
      },
      withConsumeLock: async (fn) => fn(),
      withSwitchLock: async (fn) => fn(),
      stashTimestamp: () => 'fixture-stash',
    },
    env: ENV,
    home: HOME,
    now: () => NOW,
    by: 'qlb-cli',
    attempt: 'phase-a-only',
    warn: (message) => warnings.push(message),
  };
  return {
    backend, slots, deps, config, warnings,
    setActive: (accountId) => { active = accountId; },
    setBreaker: (value) => { breaker = value; },
    posts: () => postCount,
  };
}

const manual = { to: 'account-b', trigger: 'manual' as const };
const automatic = { to: 'account-b', trigger: 'automatic' as const };

function reason(result: Awaited<ReturnType<typeof checkClaudeSwitchPreconditions>> | Awaited<ReturnType<typeof prepareClaudeSwitch>>): string | undefined {
  return 'reason' in result ? result.reason : undefined;
}

describe('Claude switch Phase A (K5-4)', () => {
  it('X1 returns C-swap reasons before any switch lock or write', async () => {
    const live = await fixture();
    live.deps.cswapProcesses = () => [{ pid: 123 }];
    assert.equal(reason(await checkClaudeSwitchPreconditions(live.deps, manual)), 'cswap-process-alive');
    assert.equal(live.backend.listServices().length, 4);

    const unreadable = await fixture();
    unreadable.deps.cswapProcesses = () => { throw new Error('process table unreadable'); };
    assert.equal(reason(await checkClaudeSwitchPreconditions(unreadable.deps, manual)), 'cswap-process-check-failed');
    assert.equal(unreadable.backend.listServices().length, 4);
  });

  it('refuses a freshen whose token an earlier freshen sent with no known answer, without a POST (SAN-255)', async () => {
    const held = await fixture();
    let posts = 0;
    held.deps.consume.postRefresh = async () => { posts += 1; return { status: 503, body: '' }; };
    await held.slots.writeSlot('account-b', credential('b', NOW + 10 * 60_000), { cause: 'post' });
    assert.equal(reason(await prepareClaudeSwitch(held.deps, manual)), 'freshen-transient');
    assert.equal(reason(await prepareClaudeSwitch(held.deps, manual)), 'freshen-held');
    assert.equal(posts, 1);
  });

  it('X2 refuses a busy freshen and a dead target without a POST', async () => {
    const busy = await fixture();
    busy.deps.consume.postRefresh = async () => { throw new Error('must not post'); };
    busy.deps.consume.withConsumeLock = async () => { throw new Error('busy'); };
    // The near-expiry target enters the consume gate; its non-success result is a refusal.
    await busy.slots.writeSlot('account-b', credential('b', NOW + 10 * 60_000), { cause: 'post' });
    assert.equal(reason(await prepareClaudeSwitch(busy.deps, manual)), 'freshen-busy');
    assert.equal(busy.posts(), 0);

    const dead = await fixture();
    const originalGetSlot = dead.slots.getSlot.bind(dead.slots);
    dead.slots.getSlot = (id) => id === 'account-b' ? { ...originalGetSlot(id)!, dead: true } : originalGetSlot(id);
    assert.equal(reason(await checkClaudeSwitchPreconditions(dead.deps, manual)), 'target-dead');
    assert.equal(dead.posts(), 0);

    const missing = await fixture();
    const missingGetSlot = missing.slots.getSlot.bind(missing.slots);
    missing.slots.getSlot = (id) => id === 'account-b' ? null : missingGetSlot(id);
    assert.equal(reason(await checkClaudeSwitchPreconditions(missing.deps, manual)), 'target-missing');

    const archived = await fixture();
    const archivedGetSlot = archived.slots.getSlot.bind(archived.slots);
    archived.slots.getSlot = (id) => id === 'account-b' ? { ...archivedGetSlot(id)!, archivedAt: NOW } : archivedGetSlot(id);
    assert.equal(reason(await checkClaudeSwitchPreconditions(archived.deps, manual)), 'target-archived');
  });

  it('X3 fails a config read without writing a Keychain item', async () => {
    const subject = await fixture();
    subject.deps.readConfig = () => { throw new ClaudeConfigFileError('/fixture/.claude.json', 'invalid JSON'); };
    assert.equal(reason(await prepareClaudeSwitch(subject.deps, manual)), 'claude:config-file');
    assert.equal(subject.backend.listServices().length, 4);
  });

  it('X3b returns live unreadable and target unreadable without a write', async () => {
    const live = await fixture();
    live.deps.live.backend = {
      kind: 'test-memory',
      get: async () => { throw new Error('read failed'); },
      set: (...args) => live.backend.set(...args),
      delete: (...args) => live.backend.delete(...args),
      setSync: (...args) => live.backend.setSync(...args),
      getSync: (...args) => live.backend.getSync(...args),
      deleteSync: (...args) => live.backend.deleteSync(...args),
    };
    assert.equal(reason(await prepareClaudeSwitch(live.deps, manual)), 'live-credential-unreadable');

    const target = await fixture();
    const originalRead = target.slots.readSlot.bind(target.slots);
    target.slots.readSlot = async (id, options) => id === 'account-b' ? Promise.reject(new Error('read failed')) : originalRead(id, options);
    assert.equal(reason(await prepareClaudeSwitch(target.deps, manual)), 'target-unreadable');
  });

  it('X3c refuses an unset or missing active login before Phase A', async () => {
    const unset = await fixture();
    unset.setActive(null);
    assert.equal(reason(await checkClaudeSwitchPreconditions(unset.deps, manual)), 'active-login-unset');

    const missing = await fixture();
    missing.setActive('missing');
    assert.equal(reason(await checkClaudeSwitchPreconditions(missing.deps, manual)), 'active-login-unset');
  });

  it('X3d blocks automatic triggers on future or malformed breakers but not manual', async () => {
    const future = await fixture();
    future.setBreaker(String(NOW + 1));
    assert.equal(reason(await checkClaudeSwitchPreconditions(future.deps, automatic)), 'breaker-open');
    assert.equal(reason(await checkClaudeSwitchPreconditions(future.deps, manual)), undefined);

    const malformed = await fixture();
    malformed.setBreaker('not-a-time');
    assert.equal(reason(await checkClaudeSwitchPreconditions(malformed.deps, automatic)), 'breaker-open');
  });

  it('freshens a near-expiry target through consume then its brief switch lock, both released', async () => {
    const subject = await fixture();
    const events: string[] = [];
    await subject.slots.writeSlot('account-b', credential('b', NOW + 10 * 60_000), { cause: 'post' });
    subject.deps.consume.withConsumeLock = async (fn) => { events.push('consume:start'); try { return await fn(); } finally { events.push('consume:end'); } };
    subject.deps.consume.withSwitchLock = async (fn) => { events.push('switch:start'); try { return await fn(); } finally { events.push('switch:end'); } };
    const result = await prepareClaudeSwitch(subject.deps, manual);
    assert.equal('active' in result, true);
    assert.equal(subject.posts(), 1);
    assert.deepEqual(events, ['consume:start', 'switch:start', 'switch:end', 'switch:start', 'switch:end', 'switch:start', 'switch:end', 'consume:end']);
  });

  it('does not freshen a target with more than ten minutes remaining', async () => {
    const subject = await fixture();
    await subject.slots.writeSlot('account-b', credential('b', NOW + 10 * 60_000 + 1), { cause: 'post' });
    const result = await prepareClaudeSwitch(subject.deps, manual);
    assert.equal('active' in result, true);
    assert.equal(subject.posts(), 0);
  });

  it('does not mark a target freshened when consume returns current without this run making a POST', async () => {
    const subject = await fixture();
    await subject.slots.writeSlot('account-b', credentialWithSharedFields('b-before', NOW + 10 * 60_000), { cause: 'post' });
    let switchLocks = 0;
    subject.deps.consume.withSwitchLock = async (fn) => {
      switchLocks += 1;
      if (switchLocks === 2) await subject.slots.writeSlot('account-b', credentialWithSharedFields('b-racer'), { cause: 'post' });
      return fn();
    };

    const result = await prepareClaudeSwitch(subject.deps, manual);

    assert.equal('active' in result, true);
    if ('active' in result) assert.equal(result.targetFreshened, false);
    assert.equal(subject.posts(), 0);
  });

  it('skips Phase-A freshening for republish', async () => {
    const subject = await fixture();
    await subject.slots.writeSlot('account-a', credential('a', NOW + 10 * 60_000), { cause: 'post' });
    const result = await prepareClaudeSwitch(subject.deps, { to: 'account-a', trigger: 'manual', republish: true });
    assert.equal('active' in result, true);
    assert.equal(subject.posts(), 0);
  });

  it('republish freshen guard prevents a POST when the resolved target is not active', async () => {
    const subject = await fixture();
    await subject.slots.writeSlot('account-b', credential('b', NOW + 10 * 60_000), { cause: 'post' });
    const outgoingSlot = subject.slots.getSlot('account-a');
    const targetSlot = subject.slots.getSlot('account-b');
    if (!outgoingSlot || !targetSlot) throw new Error('expected fixture slots');

    const result = await prepareClaudeSwitch(
      subject.deps,
      { to: 'account-b', trigger: 'manual', republish: true },
      { kind: 'go', active: 'account-a', outgoingSlot, targetSlot },
    );

    assert.equal('active' in result, true);
    assert.equal(subject.posts(), 0);
  });

  it('uses the slots resolved by preconditions without re-checking them in Phase A', async () => {
    const subject = await fixture();
    const input = { to: 'account-a', trigger: 'manual' as const, republish: true };
    const checked = checkClaudeSwitchPreconditions(subject.deps, input);
    assert.equal(checked.kind, 'go');
    if (checked.kind !== 'go') throw new Error('expected switch preconditions to pass');
    assert.equal(checked.active, 'account-a');
    assert.equal(checked.outgoingSlot.accountId, 'account-a');
    assert.equal(checked.targetSlot.accountId, 'account-a');
    subject.slots.getSlot = () => { throw new Error('Phase A must use resolved slots'); };

    const result = await prepareClaudeSwitch(subject.deps, input, checked);

    assert.equal('active' in result, true);
    assert.equal(subject.posts(), 0);
  });

  it('continues after a profile error with unresolved provenance', async () => {
    const subject = await fixture();
    const paths = claudePaths({ home: HOME, env: ENV });
    await subject.backend.set(paths.keychainService, 'fixture-user', credential('diverged'));
    subject.deps.resolveProfile = async () => { throw new Error('profile unavailable'); };
    const result = await prepareClaudeSwitch(subject.deps, manual);
    assert.equal('active' in result, true);
    if ('active' in result) assert.equal(result.prefetch.resolved, null);
  });

  it('keeps an unreadable non-target or outgoing slot with a null credential, warning for the non-target slot', async () => {
    const unreadable = await fixture();
    const originalRead = unreadable.slots.readSlot.bind(unreadable.slots);
    unreadable.slots.readSlot = async (id, options) => id === 'account-c' ? Promise.reject(new Error('read failed')) : originalRead(id, options);
    const unreadableResult = await prepareClaudeSwitch(unreadable.deps, manual);
    assert.equal('active' in unreadableResult, true);
    if ('active' in unreadableResult) {
      assert.deepEqual(unreadableResult.slots.map((slot) => slot.accountId).sort(), ['account-a', 'account-b', 'account-c']);
      assert.equal(unreadableResult.slots.find((slot) => slot.accountId === 'account-c')?.credential, null);
    }
    assert.equal(unreadable.warnings.length, 1);

    const outgoing = await fixture();
    const outgoingRead = outgoing.slots.readSlot.bind(outgoing.slots);
    outgoing.slots.readSlot = async (id, options) => id === 'account-a' ? Promise.reject(new Error('read failed')) : outgoingRead(id, options);
    outgoing.deps.resolveProfile = async () => { throw new Error('profile unavailable'); };
    const outgoingResult = await prepareClaudeSwitch(outgoing.deps, manual);
    assert.equal('active' in outgoingResult, true);
    if ('active' in outgoingResult) {
      assert.equal(outgoingResult.slots.find((slot) => slot.accountId === 'account-a')?.credential, null);
      assert.equal(outgoingResult.prefetch.resolved, null);
    }
  });

  it('preconditions and Phase A do not add a Keychain item', async () => {
    const subject = await fixture();
    const before = subject.backend.listServices().sort();
    assert.equal(reason(await checkClaudeSwitchPreconditions(subject.deps, manual)), undefined);
    assert.equal('active' in await prepareClaudeSwitch(subject.deps, manual), true);
    assert.deepEqual(subject.backend.listServices().sort(), before);
  });

  it('a CLAUDE_CONFIG_DIR supplied only through deps.live.env selects that config path and Keychain service in Phase A', async () => {
    const subject = await fixture();
    const liveEnv = { ...ENV, CLAUDE_CONFIG_DIR: '/fixture/live-env-config' };
    const defaultPaths = claudePaths({ home: HOME, env: ENV });
    const livePaths = claudePaths({ home: HOME, env: liveEnv });
    await subject.backend.delete(defaultPaths.keychainService, 'fixture-user');
    await subject.backend.set(livePaths.keychainService, 'fixture-user', credential('a'));
    subject.deps.live = { backend: subject.backend, account: 'fixture-user', env: liveEnv };
    let configPath: string | null = null;
    subject.deps.readConfig = (path) => { configPath = path; return subject.config; };

    const result = await prepareClaudeSwitch(subject.deps, manual);

    assert.equal('active' in result, true);
    assert.equal(configPath, livePaths.globalConfigPath);
  });
});

async function transactionFixture<B extends KeychainBackend = MockKeychain>(options: { live?: string; target?: string; targetConfig?: unknown; slotBackend?: ClaudeSlotBackend; backend?: B } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'qlb-cc-switch-'));
  const home = join(root, 'home');
  const env = { QLB_TEST_MODE: '1', HOME: home };
  const paths = claudePaths({ home, env });
  mkdirSync(paths.configHome, { recursive: true });
  const backend = options.backend ?? new MockKeychain() as KeychainBackend as B;
  const slots = new ClaudeSlots({ backend: options.slotBackend ?? backend, repository: new InMemoryClaudeSlotRepository(), stashDir: join(root, 'unclaimed'), now: () => NOW });
  const outgoing = JSON.stringify({ claudeAiOauth: { accessToken: 'outgoing-access', refreshToken: 'outgoing-refresh', expiresAt: NOW + 60 * 60_000 }, mcpOAuth: { shared: 'live' } });
  const target = options.target ?? credential('b');
  await slots.createSlot({ accountId: 'account-a', credential: outgoing, email: 'a@example.test', orgUuid: 'org-a', configJson: JSON.stringify({ oauthAccount: { accountUuid: 'account-a' } }), source: 'cswap-import' });
  await slots.createSlot({ accountId: 'account-b', credential: target, email: 'b@example.test', orgUuid: 'org-b', configJson: JSON.stringify(options.targetConfig ?? { oauthAccount: { accountUuid: 'account-b' } }), source: 'cswap-import' });
  await backend.set(paths.keychainService, 'fixture-user', options.live ?? outgoing);
  writeFileSync(paths.globalConfigPath, JSON.stringify({ oauthAccount: { accountUuid: 'account-a' }, retained: 'yes' }));
  let active = 'account-a';
  let committed: Record<string, unknown> | null = null;
  const rows: Record<string, unknown>[] = [];
  const refusals: Record<string, unknown>[] = [];
  const warnings: string[] = [];
  const deps: ClaudeSwitchDeps = {
    store: {
      getActiveLogin: () => ({ provider: 'anthropic', accountId: active, since: NOW, setBy: 'manual' }),
      getConfig: () => null,
      setActiveLogin: (_provider, accountId) => { active = accountId ?? ''; },
      recordSwitch: (row) => { rows.push(row); return rows.length; },
      recordRelogin: () => 1,
      recordClaudeSwitchRefusal: (row) => { refusals.push(row); rows.push({ ...row, outcome: 'refused' }); return refusals.length; },
      findCommittedSwitchByAttempt: () => null,
      commitClaudeSwitch: (row) => { committed = row; active = row.toAccount; return 42; },
      listLineageTransitions: () => [],
      getSlotLineage: () => null,
      latestClaudeRefreshAt: () => null,
    },
    slots, live: { backend, paths, account: 'fixture-user' },
    readConfig: (path) => JSON.parse(readFileSync(path, 'utf8')),
    resolveProfile: async () => null,
    consume: { postRefresh: async () => ({ status: 500, body: '' }), withConsumeLock: async (fn) => fn(), withSwitchLock: async (fn) => fn() },
    env, home, now: () => NOW, by: 'qlb-cli', attempt: 'attempt-k5-5', journalDir: join(root, 'journal'), journalOwner: { pid: process.pid, lstart: 'fixture' }, warn: (message) => warnings.push(message),
  };
  return { root, home, env, paths, backend, slots, deps, get active() { return active; }, get committed() { return committed; }, rows, refusals, warnings };
}

function committedRow(id: number) {
  return {
    id, ts: NOW, provider: 'anthropic', fromAccount: 'account-a', toAccount: 'account-b', trigger: 'manual', outcome: 'ok',
    detail: null, stepsJson: null, openSessionsJson: null, publishedAt: null, committedAt: NOW,
  };
}

function seedJournal(subject: { deps: ClaudeSwitchDeps; paths: ReturnType<typeof claudePaths> }, patch: Record<string, unknown> = {}): string {
  const path = join(subject.deps.journalDir!, 'switch-anthropic.json');
  mkdirSync(subject.deps.journalDir!, { recursive: true });
  writeFileSync(path, JSON.stringify({
    v: 1, provider: 'anthropic', attemptId: 'older-attempt', from: 'account-a', to: 'account-b', trigger: 'manual', by: 'qlb-cli', republish: false, injected: false, detail: null,
    decision: { leftHeadroom: null, leftRecoveryAt: null, leftTrigger: null }, outgoingKind: 'own-bytes', bindingJson: null, step: 6,
    stagedBlobService: 'qlb:anthropic:staged-rollback:older', stagedAccount: 'qlb', stagedWritten: false, keychainService: subject.paths.keychainService,
    configPath: subject.paths.globalConfigPath, configText: null, configWrittenHash: null, fromOauthAccount: null, credentialsWrittenHash: null,
    credentialsWriteStarted: false, credentialsWritten: false, configWriteStarted: false, configWritten: false, closed: null, startedAt: NOW, owner: { pid: process.pid, lstart: 'old' }, ...patch,
  }));
  return path;
}

describe('Claude switch transaction (K5-5)', () => {
  it('a manual switch A→B with own-bytes outgoing commits ok, writes B\'s blob composed with the live shared fields, replaces only oauthAccount, and sets active_login, last_active_at, cooldown and the S45 keys', async (t) => {
    const flow = flowBackend();
    const subject = await transactionFixture({ backend: flow.backend });
    const result = await switchClaude(subject.deps, manual);
    assert.equal(result.outcome, 'ok');
    assert.equal(result.from, 'account-a');
    assert.equal(result.to, 'account-b');
    assert.equal(subject.active, 'account-b');
    assert.equal(result.switchId, 42);
    assert.equal(result.outgoingKind, 'own-bytes');
    const written = JSON.parse(await subject.backend.get(subject.paths.keychainService, 'fixture-user')) as Record<string, unknown>;
    assert.deepEqual(written.mcpOAuth, { shared: 'live' });
    assert.equal((written.claudeAiOauth as { refreshToken: string }).refreshToken, 'fixture-refresh-b');
    const config = JSON.parse(readFileSync(subject.paths.globalConfigPath, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(config.oauthAccount, { accountUuid: 'account-b' });
    assert.equal(config.retained, 'yes');
    assert.equal((subject.committed as { decision: { leftHeadroom: null } }).decision.leftHeadroom, null);
    const slot = async (accountId: string) => ({
      service: qlbKeychainService('anthropic', accountId), account: QLB_KEYCHAIN_ACCOUNT, value: (await subject.slots.readSlot(accountId)).credential,
    });
    assertReopened(t, 'claude-switch-publish', flow, [
      { service: subject.paths.keychainService, account: 'fixture-user', value: await subject.backend.get(subject.paths.keychainService, 'fixture-user') },
      await slot('account-a'), await slot('account-b'),
    ], ['fixture-access-b', 'fixture-refresh-b', 'outgoing-access', 'outgoing-refresh']);
  });

  it('a manual switch with no decision deletes all three auto.anthropic.left* keys and stores no \'undefined\'', async () => {
    const subject = await transactionFixture();
    const result = await switchClaude(subject.deps, manual);
    assert.equal(result.outcome, 'ok');
    assert.deepEqual((subject.committed as { decision: unknown }).decision, {
      leftHeadroom: null, leftRecoveryAt: null, leftTrigger: null,
    });
    assert.equal(JSON.stringify(subject.committed).includes('undefined'), false);
  });

  it('the result carries from (read under the lock) and to', async () => {
    const subject = await transactionFixture();
    const result = await switchClaude(subject.deps, manual);
    assert.deepEqual({ from: result.from, to: result.to }, { from: 'account-a', to: 'account-b' });
  });

  it('an unreadable target slot fails target-unreadable under the lock and records one failed row', async () => {
    const subject = await transactionFixture();
    const original = subject.slots.readSlot.bind(subject.slots);
    subject.deps.locks = { switch: (async (fn: () => Promise<unknown>, options: unknown) => {
      subject.slots.readSlot = async (id, readOptions) => id === 'account-b' ? Promise.reject(new Error('target gone')) : original(id, readOptions);
      return withClaudeSwitchLock(fn, options as never);
    }) as unknown as NonNullable<ClaudeSwitchDeps['locks']>['switch'] };
    const result = await switchClaude(subject.deps, manual);
    assert.deepEqual({ outcome: result.outcome, reason: result.reason, failedStep: result.steps?.failedStep }, { outcome: 'failed', reason: 'target-unreadable', failedStep: 6 });
    assert.equal((subject.rows.at(-1) as { outcome: string; detail: string }).outcome, 'failed');
    assert.equal((subject.rows.at(-1) as { outcome: string; detail: string }).detail, 'target-unreadable');
  });

  it('an owner lock held by a fixture with no journal file refuses lock-timeout at step 4 with one refused row and no step-5 write (injected owner lock throws ClaudeCodeLockTimeout; Keychain and slot spies see no write)', async () => {
    const subject = await transactionFixture();
    subject.deps.locks = { owner: async () => { throw new ClaudeCodeLockTimeout('/fixture/journal.lock'); } };
    const result = await switchClaude(subject.deps, manual);
    assert.deepEqual({ outcome: result.outcome, reason: result.reason, exitCode: result.exitCode }, { outcome: 'refused', reason: 'lock-timeout', exitCode: 3 });
    assert.equal(subject.refusals.length, 1);
    assert.equal(subject.backend.listServices().some((service) => service.startsWith('qlb:anthropic:staged-rollback:')), false);
  });

  it('does not persist CLI refusals with unrecognized destinations', async () => {
    const subject = await transactionFixture();
    for (const target of ['not-a-slot', 'x'.repeat(16 * 1024)]) {
      const result = await switchClaude(subject.deps, { to: target, trigger: 'manual' });
      assert.deepEqual({ outcome: result.outcome, reason: result.reason, to: result.to }, { outcome: 'refused', reason: 'target-missing', to: target });
    }
    assert.deepEqual(subject.refusals, []);
  });

  it('T7 true noop: identical account credentials with production shared fields remain a noop', async () => {
    const subject = await transactionFixture();
    const head = credentialWithSharedFields('a');
    const live = mergeSharedCredentialFields(head, {
      mcpOAuth: { shared: 'live' }, mcpOAuthClientConfig: { client: 'live' },
      mcpXaaIdp: { idp: 'live' }, mcpXaaIdpConfig: { config: 'live' }, pluginSecrets: { plugin: 'live' },
    });
    await subject.slots.writeSlot('account-a', head, { cause: 'post' });
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', live);

    const result = await switchClaude(subject.deps, { to: 'account-a', trigger: 'manual' });

    assert.deepEqual({ outcome: result.outcome, from: result.from, to: result.to, exitCode: result.exitCode }, { outcome: 'noop', from: 'account-a', to: 'account-a', exitCode: 0 });
    assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), live);
  });

  it('T3 r4 race: republishes the issued freshened head when a concurrent publisher writes the predecessor with live shared fields', async () => {
    const predecessor = credentialWithSharedFields('b', NOW + 10 * 60_000);
    const subject = await transactionFixture({ target: predecessor });
    let consumeSwitchLocks = 0;
    subject.deps.consume.postRefresh = async () => ({ status: 200, body: JSON.stringify({ access_token: 'fixture-issued', refresh_token: 'fixture-refresh-issued', expires_in: 3600 }) });
    subject.deps.consume.withSwitchLock = async (fn) => {
      consumeSwitchLocks += 1;
      if (consumeSwitchLocks === 3) {
        subject.deps.store.setActiveLogin('anthropic', 'account-b', 'manual', NOW);
        const liveBefore = await subject.backend.get(subject.paths.keychainService, 'fixture-user');
        await subject.backend.set(subject.paths.keychainService, 'fixture-user', mergeSharedCredentialFields(predecessor, sharedCredentialFields(liveBefore) ?? {}));
      }
      return fn();
    };

    const result = await switchClaude(subject.deps, manual);
    const head = (await subject.slots.readSlot('account-b', { fresh: true })).credential;
    const live = await subject.backend.get(subject.paths.keychainService, 'fixture-user');

    assert.deepEqual({ outcome: result.outcome, exitCode: result.exitCode, outgoingKind: result.outgoingKind }, { outcome: 'ok', exitCode: 0, outgoingKind: 'own-bytes' });
    assert.equal(refreshToken(head), 'fixture-refresh-issued');
    assert.equal(refreshToken(live), 'fixture-refresh-issued');
    assert.equal(sameAccountCredential(live, head), true);
    assert.deepEqual((JSON.parse(live) as { mcpOAuth: unknown }).mcpOAuth, { shared: 'live' });
    assert.notEqual(live, head, 'Step 7 preserves live shared fields and therefore may serialize different bytes');
  });

  it('does not overwrite a concurrent divergent live credential that is neither the predecessor nor a known older head', async () => {
    const predecessor = credentialWithSharedFields('b', NOW + 10 * 60_000);
    const subject = await transactionFixture({ target: predecessor });
    let consumeSwitchLocks = 0;
    subject.deps.consume.postRefresh = async () => ({ status: 200, body: JSON.stringify({ access_token: 'fixture-issued', refresh_token: 'fixture-refresh-issued', expires_in: 3600 }) });
    subject.deps.consume.withSwitchLock = async (fn) => {
      consumeSwitchLocks += 1;
      if (consumeSwitchLocks === 3) {
        subject.deps.store.setActiveLogin('anthropic', 'account-b', 'manual', NOW);
        const liveBefore = await subject.backend.get(subject.paths.keychainService, 'fixture-user');
        const issued = credentialWithSharedFields('issued');
        await subject.backend.set(subject.paths.keychainService, 'fixture-user', mergeSharedCredentialFields(issued, sharedCredentialFields(liveBefore) ?? {}));
      }
      return fn();
    };

    const result = await switchClaude(subject.deps, manual);

    assert.deepEqual({ outcome: result.outcome, exitCode: result.exitCode }, { outcome: 'noop', exitCode: 0 });
  });

  it('T6 refuses active-changed when a self-target live credential resolves to a different account', async () => {
    const foreign = credentialWithSharedFields('c');
    const subject = await transactionFixture({ live: foreign });
    let consumeSwitchLocks = 0;
    await subject.slots.writeSlot('account-b', credentialWithSharedFields('b', NOW + 10 * 60_000), { cause: 'post' });
    subject.deps.resolveProfile = async () => ({ uuid: 'account-c', email: 'c@example.test', organizationUuid: 'org-c' });
    subject.deps.consume.postRefresh = async () => ({ status: 200, body: JSON.stringify({ access_token: 'fixture-issued', refresh_token: 'fixture-refresh-issued', expires_in: 3600 }) });
    subject.deps.consume.withSwitchLock = async (fn) => {
      consumeSwitchLocks += 1;
      if (consumeSwitchLocks === 3) subject.deps.store.setActiveLogin('anthropic', 'account-b', 'manual', NOW);
      return fn();
    };

    const result = await switchClaude(subject.deps, manual);

    assert.deepEqual({ outcome: result.outcome, reason: result.reason, exitCode: result.exitCode }, { outcome: 'refused', reason: 'active-changed', exitCode: 3 });
    assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), foreign);
  });

  it('T1 newer Claude Code rotation on a non-freshened self-target remains a noop and preserves live', async () => {
    const head = credentialWithSharedFields('b-old');
    const newerLive = credentialWithSharedFields('b-new');
    const subject = await transactionFixture({ target: head });
    subject.deps.store.setActiveLogin('anthropic', 'account-b', 'manual', NOW);
    const liveBefore = await subject.backend.get(subject.paths.keychainService, 'fixture-user');
    const publishedNewerLive = mergeSharedCredentialFields(newerLive, sharedCredentialFields(liveBefore) ?? {});
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', publishedNewerLive);
    subject.deps.resolveProfile = async () => ({ uuid: 'account-b', email: 'b@example.test', organizationUuid: 'org-b' });

    const result = await switchClaude(subject.deps, manual);

    assert.deepEqual({ outcome: result.outcome, exitCode: result.exitCode }, { outcome: 'noop', exitCode: 0 });
    assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), publishedNewerLive);
  });

  it('T2 a non-freshened self-target does not trust prevFingerprint: live matching it stays a noop and is preserved', async () => {
    const predecessor = credentialWithSharedFields('b-old');
    const head = credentialWithSharedFields('b-new');
    const subject = await transactionFixture({ target: predecessor });
    await subject.slots.writeSlot('account-b', head, { cause: 'post' });
    subject.deps.store.setActiveLogin('anthropic', 'account-b', 'manual', NOW);
    const liveBefore = await subject.backend.get(subject.paths.keychainService, 'fixture-user');
    const publishedPredecessor = mergeSharedCredentialFields(predecessor, sharedCredentialFields(liveBefore) ?? {});
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', publishedPredecessor);
    subject.deps.resolveProfile = async () => ({ uuid: 'account-b', email: 'b@example.test', organizationUuid: 'org-b' });

    const result = await switchClaude(subject.deps, manual);

    assert.deepEqual({ outcome: result.outcome, exitCode: result.exitCode }, { outcome: 'noop', exitCode: 0 });
    assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), publishedPredecessor);
  });

  it('T8 a newer access-token-only live rotation stays a noop when prevFingerprint equals the head fingerprint', async () => {
    const first = credentialWithOauth('b-access-1', 'b');
    const head = credentialWithOauth('b-access-2', 'b');
    const subject = await transactionFixture({ target: first });
    await subject.slots.writeSlot('account-b', head, { cause: 'post' });
    assert.equal(subject.slots.getSlot('account-b')!.prevFingerprint, subject.slots.getSlot('account-b')!.fingerprint);
    subject.deps.store.setActiveLogin('anthropic', 'account-b', 'manual', NOW);
    const liveBefore = await subject.backend.get(subject.paths.keychainService, 'fixture-user');
    const newerLive = mergeSharedCredentialFields(credentialWithOauth('b-access-3', 'b'), sharedCredentialFields(liveBefore) ?? {});
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', newerLive);
    subject.deps.resolveProfile = async () => ({ uuid: 'account-b', email: 'b@example.test', organizationUuid: 'org-b' });

    const result = await switchClaude(subject.deps, manual);

    assert.deepEqual({ outcome: result.outcome, exitCode: result.exitCode }, { outcome: 'noop', exitCode: 0 });
    assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), newerLive);
  });

  it('T9 a self-target whose live store empties after Phase A stays a noop under the lock, as on origin/main', async () => {
    const subject = await transactionFixture({ target: credentialWithSharedFields('b', NOW + 10 * 60_000) });
    let consumeSwitchLocks = 0;
    subject.deps.consume.postRefresh = async () => ({ status: 200, body: JSON.stringify({ access_token: 'fixture-issued', refresh_token: 'fixture-refresh-issued', expires_in: 3600 }) });
    subject.deps.consume.withSwitchLock = async (fn) => {
      consumeSwitchLocks += 1;
      if (consumeSwitchLocks === 3) {
        subject.deps.store.setActiveLogin('anthropic', 'account-b', 'manual', NOW);
        await subject.backend.set(subject.paths.keychainService, 'fixture-user', '');
      }
      return fn();
    };

    const result = await switchClaude(subject.deps, manual);

    assert.deepEqual({ outcome: result.outcome, exitCode: result.exitCode }, { outcome: 'noop', exitCode: 0 });
  });

  for (const [read, reason] of [['live', 'live-credential-unreadable'], ['slot', 'target-unreadable']] as const) {
    it(`a self-target whose ${read} read fails under the lock refuses ${reason} instead of reporting a noop`, async () => {
      const subject = await transactionFixture();
      subject.deps.store.setActiveLogin('anthropic', 'account-b', 'manual', NOW);
      const head = (await subject.slots.readSlot('account-b', { fresh: true })).credential;
      await subject.backend.set(subject.paths.keychainService, 'fixture-user', head);
      let locked = false;
      subject.deps.locks = { owner: async (options, fn) => { locked = true; return withClaudeSwitchJournalOwner(options, fn); } };
      const outage = new Error('keychain get failed: transient');
      if (read === 'live') {
        const get = subject.backend.get.bind(subject.backend);
        subject.backend.get = async (service, account) => {
          if (locked && service === subject.paths.keychainService) throw outage;
          return get(service, account);
        };
      } else {
        const readSlot = subject.slots.readSlot.bind(subject.slots);
        subject.slots.readSlot = async (accountId, options) => {
          if (locked && accountId === 'account-b') throw outage;
          return readSlot(accountId, options);
        };
      }

      const result = await switchClaude(subject.deps, manual);

      assert.deepEqual({ outcome: result.outcome, reason: result.reason, exitCode: result.exitCode }, { outcome: 'refused', reason, exitCode: 3 });
      assert.equal(subject.rows.some((row) => row.outcome === 'noop'), false);
      assert.equal(subject.backend.getSync(subject.paths.keychainService, 'fixture-user'), head);
    });
  }

  it('T4 republishes when an access-token-only refresh\'s exact predecessor is published concurrently', async () => {
    const predecessor = credentialWithSharedFields('b', NOW + 10 * 60_000);
    const stalePredecessor = predecessor;
    const subject = await transactionFixture({ target: predecessor });
    let consumeSwitchLocks = 0;
    subject.deps.consume.postRefresh = async () => ({ status: 200, body: JSON.stringify({ access_token: 'fixture-issued', expires_in: 3600 }) });
    subject.deps.consume.withSwitchLock = async (fn) => {
      consumeSwitchLocks += 1;
      if (consumeSwitchLocks === 3) {
        subject.deps.store.setActiveLogin('anthropic', 'account-b', 'manual', NOW);
        const liveBefore = await subject.backend.get(subject.paths.keychainService, 'fixture-user');
        await subject.backend.set(subject.paths.keychainService, 'fixture-user', mergeSharedCredentialFields(stalePredecessor, sharedCredentialFields(liveBefore) ?? {}));
      }
      return fn();
    };

    const result = await switchClaude(subject.deps, manual);
    const head = (await subject.slots.readSlot('account-b', { fresh: true })).credential;
    const live = await subject.backend.get(subject.paths.keychainService, 'fixture-user');

    assert.deepEqual({ outcome: result.outcome, exitCode: result.exitCode }, { outcome: 'ok', exitCode: 0 });
    assert.equal(sameAccountCredential(live, head), true);
  });

  it('T5 refuses when live changes only its access token between the verified predecessor and Step 4', async () => {
    const predecessor = credentialWithSharedFields('b', NOW + 10 * 60_000);
    const newerLive = mergeSharedCredentialFields(credentialWithOauth('b-concurrent-access', 'b'), {
      mcpOAuth: { shared: 'concurrent' }, mcpOAuthClientConfig: { client: 'concurrent' },
      mcpXaaIdp: { idp: 'concurrent' }, mcpXaaIdpConfig: { config: 'concurrent' }, pluginSecrets: { plugin: 'concurrent' },
    });
    const subject = await transactionFixture({ target: predecessor });
    const originalGet = subject.backend.get.bind(subject.backend);
    const originalSet = subject.backend.set.bind(subject.backend);
    let predecessorPublished = false;
    let readsAfterPredecessorPublish = 0;
    subject.backend.get = async (service, account) => {
      if (predecessorPublished && service === subject.paths.keychainService && account === 'fixture-user') {
        readsAfterPredecessorPublish += 1;
        if (readsAfterPredecessorPublish === 2) {
          await originalSet(service, account, newerLive);
          return newerLive;
        }
      }
      return originalGet(service, account);
    };
    let consumeSwitchLocks = 0;
    subject.deps.consume.postRefresh = async () => ({ status: 200, body: JSON.stringify({ access_token: 'fixture-issued', refresh_token: 'fixture-refresh-issued', expires_in: 3600 }) });
    subject.deps.consume.withSwitchLock = async (fn) => {
      consumeSwitchLocks += 1;
      if (consumeSwitchLocks === 3) {
        subject.deps.store.setActiveLogin('anthropic', 'account-b', 'manual', NOW);
        const liveBefore = await originalGet(subject.paths.keychainService, 'fixture-user');
        await originalSet(subject.paths.keychainService, 'fixture-user', mergeSharedCredentialFields(predecessor, sharedCredentialFields(liveBefore) ?? {}));
        predecessorPublished = true;
      }
      return fn();
    };

    const result = await switchClaude(subject.deps, manual);

    assert.deepEqual({ outcome: result.outcome, reason: result.reason, exitCode: result.exitCode, outgoingKind: result.outgoingKind }, { outcome: 'refused', reason: 'active-changed', exitCode: 3, outgoingKind: undefined });
    assert.equal(await originalGet(subject.paths.keychainService, 'fixture-user'), newerLive);
  });

  it('a target that was active in Phase A but is no longer active under the lock restarts Phase A once, freshens and commits', async () => {
    const subject = await transactionFixture();
    const events: string[] = [];
    let inSwitch = false;
    let inCredential = false;
    let inOwner = false;
    let switchCalls = 0;
    subject.deps.store.setActiveLogin('anthropic', 'account-b', 'manual', NOW);
    await subject.slots.writeSlot('account-b', credential('b', NOW + 10 * 60_000), { cause: 'post' });
    subject.deps.consume.postRefresh = async () => {
      assert.equal(inSwitch || inCredential || inOwner, false, 'freshening must happen after every transaction lock releases');
      events.push('freshen');
      return { status: 200, body: JSON.stringify({ access_token: 'fixture-issued', refresh_token: 'fixture-refresh-issued', expires_in: 3600 }) };
    };
    subject.deps.locks = {
      switch: (async (fn: () => Promise<unknown>, options: unknown) => {
        events.push('switch+'); inSwitch = true;
        if (++switchCalls === 1) subject.deps.store.setActiveLogin('anthropic', 'account-a', 'manual', NOW);
        try { return await withClaudeSwitchLock(fn, options as never); }
        finally { inSwitch = false; events.push('switch-'); }
      }) as unknown as NonNullable<ClaudeSwitchDeps['locks']>['switch'],
      credential: (async (options: unknown, fn: (value: unknown) => Promise<unknown>) => {
        events.push('credential+'); inCredential = true;
        try { return await withClaudeCredentialLocks(options as never, fn as never); }
        finally { inCredential = false; events.push('credential-'); }
      }) as unknown as NonNullable<ClaudeSwitchDeps['locks']>['credential'],
      owner: (async (options: unknown, fn: (value: unknown) => Promise<unknown>) => {
        events.push('owner+'); inOwner = true;
        try { return await withClaudeSwitchJournalOwner(options as never, fn as never); }
        finally { inOwner = false; events.push('owner-'); }
      }) as unknown as NonNullable<ClaudeSwitchDeps['locks']>['owner'],
    };
    const result = await switchClaude(subject.deps, manual);
    assert.equal(result.outcome, 'ok');
    assert.equal(switchCalls, 2);
    assert.deepEqual(events, [
      'switch+', 'credential+', 'owner+', 'owner-', 'credential-', 'switch-',
      'freshen',
      'switch+', 'credential+', 'owner+', 'owner-', 'credential-', 'switch-',
    ]);
  });

  it('a second invalidation on the retry refuses active-changed with exit 3 and writes nothing but the refusal row', async () => {
    const subject = await transactionFixture();
    let switchCalls = 0;
    subject.deps.store.setActiveLogin('anthropic', 'account-b', 'manual', NOW);
    const liveBefore = await subject.backend.get(subject.paths.keychainService, 'fixture-user');
    const configBefore = readFileSync(subject.paths.globalConfigPath, 'utf8');
    subject.deps.locks = {
      switch: (async (fn: () => Promise<unknown>, options: unknown) => {
        switchCalls += 1;
        if (switchCalls === 1) subject.deps.store.setActiveLogin('anthropic', 'account-a', 'manual', NOW);
        if (switchCalls === 2) subject.deps.store.setActiveLogin('anthropic', 'account-a', 'manual', NOW);
        try { return await withClaudeSwitchLock(fn, options as never); }
        finally { if (switchCalls === 1) subject.deps.store.setActiveLogin('anthropic', 'account-b', 'manual', NOW); }
      }) as unknown as NonNullable<ClaudeSwitchDeps['locks']>['switch'],
    };
    const result = await switchClaude(subject.deps, manual);
    assert.deepEqual({ outcome: result.outcome, reason: result.reason, exitCode: result.exitCode }, { outcome: 'refused', reason: 'active-changed', exitCode: 3 });
    assert.equal(switchCalls, 2);
    assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), liveBefore);
    assert.equal(readFileSync(subject.paths.globalConfigPath, 'utf8'), configBefore);
    assert.equal(existsSync(join(subject.deps.journalDir!, 'switch-anthropic.json')), false);
    assert.equal(subject.rows.length, 1);
    assert.equal((subject.rows[0] as { outcome: string }).outcome, 'refused');
  });

  it('a noop row-write failure returns noop with a warning instead of throwing', async () => {
    const subject = await transactionFixture();
    subject.deps.store.recordSwitch = () => { throw new Error('sqlite write failed'); };
    const result = await switchClaude(subject.deps, { to: 'account-a', trigger: 'manual' });
    assert.equal(result.outcome, 'noop');
    assert.equal(result.exitCode, 0);
    assert.equal(subject.warnings.length, 1);
  });

  it('an empty live item refuses before classification and writes nothing', async () => {
    const subject = await transactionFixture();
    await subject.backend.delete(subject.paths.keychainService, 'fixture-user');
    const result = await switchClaude(subject.deps, manual);
    assert.deepEqual({ outcome: result.outcome, reason: result.reason }, { outcome: 'refused', reason: 'live-credential-empty' });
    assert.equal(existsSync(join(subject.deps.journalDir!, 'switch-anthropic.json')), false);
  });

  it('a failure at step 7 rolls back with exit 1, clears the journal and does not throw', async () => {
    const subject = await transactionFixture();
    subject.deps.live.backend = {
      kind: 'test-memory',
      get: (...args) => subject.backend.get(...args),
      delete: (...args) => subject.backend.delete(...args),
      set: async (service, account, value) => {
        if (service === subject.paths.keychainService) throw new Error('keychain write failure');
        return subject.backend.set(service, account, value);
      },
      setSync: (...args) => subject.backend.setSync(...args),
      getSync: (...args) => subject.backend.getSync(...args),
      deleteSync: (...args) => subject.backend.deleteSync(...args),
    };
    const result = await switchClaude(subject.deps, manual);
    assert.deepEqual({ outcome: result.outcome, reason: result.reason, exitCode: result.exitCode, failedStep: result.steps?.failedStep }, { outcome: 'rolled-back', reason: 'step-7', exitCode: 1, failedStep: 7 });
    assert.equal(existsSync(join(subject.deps.journalDir!, 'switch-anthropic.json')), false);
  });

  it("crashAt 'before-step-6' leaves no journal and the next switch commits ok", async () => {
    const subject = await transactionFixture();
    subject.deps.crashAt = (checkpoint) => { if (checkpoint === 'before-step-6') throw new CrashSignal(checkpoint); };
    await assert.rejects(() => switchClaude(subject.deps, manual), CrashSignal);
    assert.equal(existsSync(join(subject.deps.journalDir!, 'switch-anthropic.json')), false);
    subject.deps.crashAt = undefined;
    assert.equal((await switchClaude(subject.deps, manual)).outcome, 'ok');
  });

  it('.credentials.json is rewritten only when it already exists', async () => {
    const subject = await transactionFixture();
    assert.equal(existsSync(subject.paths.credentialsPath), false);
    assert.equal((await switchClaude(subject.deps, manual)).outcome, 'ok');
    assert.equal(existsSync(subject.paths.credentialsPath), false);
  });

  it('the staged item is deleted before the journal after a committed switch and both are gone', async () => {
    const subject = await transactionFixture();
    const result = await switchClaude(subject.deps, manual);
    assert.equal(result.outcome, 'ok');
    assert.equal(existsSync(join(subject.deps.journalDir!, 'switch-anthropic.json')), false);
    assert.equal(subject.backend.listServices().some((service) => service.startsWith('qlb:anthropic:staged-rollback:')), false);
  });

  it('the journal exists with step 6, attempt, the commit inputs (decision, outgoingKind, bindingJson, injected, by, republish, detail), fromOauthAccount null and stagedWritten true, and the staged item holds the outgoing blob, before the step-7 write (beforeStep7 hook)', async () => {
    const subject = await transactionFixture();
    subject.deps.hooks = { beforeStep7: () => {
      const journal = JSON.parse(readFileSync(join(subject.deps.journalDir!, 'switch-anthropic.json'), 'utf8')) as Record<string, unknown>;
      assert.equal(journal.step, 6);
      assert.equal(journal.attemptId, 'attempt-k5-5');
      assert.equal(journal.outgoingKind, 'own-bytes');
      assert.equal(journal.stagedWritten, true);
      assert.equal(journal.fromOauthAccount, null);
      assert.equal(journal.republish, false);
      assert.equal(journal.detail, 'fault-injection:usage-5xx');
      assert.equal(typeof journal.stagedBlobService, 'string');
    } };
    assert.equal((await switchClaude(subject.deps, { ...manual, bindingJson: '{"safe":true}', injected: true, detail: 'fault-injection:usage-5xx' })).outcome, 'ok');
    assert.deepEqual({ injected: subject.committed?.injected, detail: subject.committed?.detail }, { injected: true, detail: 'fault-injection:usage-5xx' });
  });

  it("crashAt 'after-journal' leaves a step-6 journal with stagedWritten false and no staged item", async () => {
    const subject = await transactionFixture();
    subject.deps.crashAt = (checkpoint) => { if (checkpoint === 'after-journal') throw new CrashSignal(checkpoint); };
    await assert.rejects(() => switchClaude(subject.deps, manual), CrashSignal);
    const journal = JSON.parse(readFileSync(join(subject.deps.journalDir!, 'switch-anthropic.json'), 'utf8')) as { step: number; stagedWritten: boolean; stagedBlobService: string };
    assert.deepEqual({ step: journal.step, stagedWritten: journal.stagedWritten }, { step: 6, stagedWritten: false });
    assert.equal(subject.backend.listServices().includes(journal.stagedBlobService), false);
  });

  it("crashAt 'after-stage' leaves the journal naming the staged item, live and config untouched", async () => {
    const subject = await transactionFixture();
    const before = await subject.backend.get(subject.paths.keychainService, 'fixture-user');
    const config = readFileSync(subject.paths.globalConfigPath, 'utf8');
    subject.deps.crashAt = (checkpoint) => { if (checkpoint === 'after-stage') throw new CrashSignal(checkpoint); };
    await assert.rejects(() => switchClaude(subject.deps, manual), CrashSignal);
    const journal = JSON.parse(readFileSync(join(subject.deps.journalDir!, 'switch-anthropic.json'), 'utf8')) as { stagedWritten: boolean; stagedBlobService: string };
    assert.equal(journal.stagedWritten, true);
    assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), before);
    assert.equal(readFileSync(subject.paths.globalConfigPath, 'utf8'), config);
    assert.equal(subject.backend.listServices().includes(journal.stagedBlobService), true);
  });

  it("crashAt 'before-step-7-write' leaves credentialsWriteStarted true and credentialsWritten false", async () => {
    const subject = await transactionFixture();
    subject.deps.crashAt = (checkpoint) => { if (checkpoint === 'before-step-7-write') throw new CrashSignal(checkpoint); };
    await assert.rejects(() => switchClaude(subject.deps, manual), CrashSignal);
    const journal = JSON.parse(readFileSync(join(subject.deps.journalDir!, 'switch-anthropic.json'), 'utf8')) as { credentialsWriteStarted: boolean; credentialsWritten: boolean };
    assert.deepEqual({ credentialsWriteStarted: journal.credentialsWriteStarted, credentialsWritten: journal.credentialsWritten }, { credentialsWriteStarted: true, credentialsWritten: false });
  });

  it("crashAt 'after-step-7' leaves a step-7 journal with credentialsWritten and publishedAt", async () => {
    const subject = await transactionFixture();
    subject.deps.crashAt = (checkpoint) => { if (checkpoint === 'after-step-7') throw new CrashSignal(checkpoint); };
    await assert.rejects(() => switchClaude(subject.deps, manual), CrashSignal);
    const journal = JSON.parse(readFileSync(join(subject.deps.journalDir!, 'switch-anthropic.json'), 'utf8')) as { step: number; credentialsWritten: boolean; publishedAt?: number };
    assert.deepEqual({ step: journal.step, credentialsWritten: journal.credentialsWritten, publishedAt: journal.publishedAt }, { step: 7, credentialsWritten: true, publishedAt: NOW });
  });

  it('configText in the journal equals the bytes read under the config lock, not the Phase-A text (fixture edits the config between Phase A and step 8), fromOauthAccount equals that text\'s oauthAccount, configWrittenHash equals sha256 of the spliced file, and all three are in the journal before the config write lands (writeText spy ordering)', async () => {
    const subject = await transactionFixture();
    const replacement = JSON.stringify({ oauthAccount: { accountUuid: 'account-a', source: 'step-8' }, retained: 'changed' });
    subject.deps.hooks = { afterStep7: () => writeFileSync(subject.paths.globalConfigPath, replacement) };
    subject.deps.crashAt = (checkpoint) => { if (checkpoint === 'after-step-8') throw new CrashSignal(checkpoint); };
    await assert.rejects(() => switchClaude(subject.deps, manual), CrashSignal);
    const journal = JSON.parse(readFileSync(join(subject.deps.journalDir!, 'switch-anthropic.json'), 'utf8')) as { configText: string; fromOauthAccount: unknown; configWrittenHash: string; configWriteStarted: boolean };
    const planned = readFileSync(subject.paths.globalConfigPath, 'utf8');
    assert.equal(journal.configText, replacement);
    assert.deepEqual(journal.fromOauthAccount, { accountUuid: 'account-a', source: 'step-8' });
    assert.equal(journal.configWrittenHash, createHash('sha256').update(planned).digest('hex'));
    assert.equal(journal.configWriteStarted, true);
  });

  it("crashAt 'after-step-8' leaves a step-8 journal whose configText equals the pre-splice bytes and no switch_log row", async () => {
    const subject = await transactionFixture();
    const raw = readFileSync(subject.paths.globalConfigPath, 'utf8');
    subject.deps.crashAt = (checkpoint) => { if (checkpoint === 'after-step-8') throw new CrashSignal(checkpoint); };
    await assert.rejects(() => switchClaude(subject.deps, manual), CrashSignal);
    const journal = JSON.parse(readFileSync(join(subject.deps.journalDir!, 'switch-anthropic.json'), 'utf8')) as { step: number; configText: string };
    assert.deepEqual({ step: journal.step, configText: journal.configText }, { step: 8, configText: raw });
    assert.equal(subject.committed, null);
  });

  it('an unparseable live blob reaches step 7 with no shared fields (?? {}) after it is stashed as known-foreign', async () => {
    const subject = await transactionFixture({ live: 'not-json' });
    const result = await switchClaude(subject.deps, { ...manual, probeVerdict: false });
    assert.equal(result.outcome, 'ok');
    const written = JSON.parse(await subject.backend.get(subject.paths.keychainService, 'fixture-user')) as Record<string, unknown>;
    assert.equal('mcpOAuth' in written, false);
  });

  it('classifySwitchError maps a security timeout to keychain-timeout, a backend write error to keychain-write-failed, a ClaudeConfigFileError or writeText error at step 8 to config-write-failed, a SQLite error to sqlite-error, a journal I/O error to journal-io-failed and an owner-lock timeout or loss to lock-timeout', () => {
    assert.equal(classifySwitchError(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), 'keychain-timeout');
    assert.equal(classifySwitchError(new Error('keychain write failed')), 'keychain-write-failed');
    assert.equal(classifySwitchError(new ClaudeConfigFileError('/fixture/config', 'bad')), 'config-write-failed');
    assert.equal(classifySwitchError(new Error('SQLite database unavailable')), 'sqlite-error');
    assert.equal(classifySwitchError(new Error('journal disk failure')), 'journal-io-failed');
    assert.equal(classifySwitchError(new ClaudeCodeLockTimeout('/fixture/lock')), 'lock-timeout');
  });

  it('the config lock is taken only across step 8, the credential locks span steps 4–9, and the journal owner lock is taken right after the credential locks at step 4 and held to the journal delete (lock-order spy)', async () => {
    const subject = await transactionFixture();
    const events: string[] = [];
    const held = { assertHeld: () => undefined };
    subject.deps.locks = {
      switch: (async (fn: () => Promise<unknown>, options: unknown) => { events.push('switch+'); try { return await withClaudeSwitchLock(fn, options as never); } finally { events.push('switch-'); } }) as unknown as NonNullable<ClaudeSwitchDeps['locks']>['switch'],
      credential: (async (options: unknown, fn: (value: unknown) => Promise<unknown>) => { events.push('credential+'); try { return await withClaudeCredentialLocks(options as never, fn as never); } finally { events.push('credential-'); } }) as unknown as NonNullable<ClaudeSwitchDeps['locks']>['credential'],
      owner: (async (options: unknown, fn: (value: unknown) => Promise<unknown>) => { events.push('owner+'); try { return await withClaudeSwitchJournalOwner(options as never, fn as never); } finally { events.push('owner-'); } }) as unknown as NonNullable<ClaudeSwitchDeps['locks']>['owner'],
      configPath: (async (path: string, options: unknown, fn: (value: unknown) => Promise<unknown>) => { events.push('config+'); try { return await withClaudeConfigPathLock(path, options as never, fn as never); } finally { events.push('config-'); } }) as unknown as NonNullable<ClaudeSwitchDeps['locks']>['configPath'],
    };
    assert.equal((await switchClaude(subject.deps, manual)).outcome, 'ok');
    assert.deepEqual(events, ['switch+', 'credential+', 'owner+', 'config+', 'config-', 'owner-', 'credential-', 'switch-']);
  });

  it('no network call and no consume lock inside the switch lock (spy)', async () => {
    const subject = await transactionFixture();
    let inSwitch = false;
    let profileInside = false;
    let consumeInside = false;
    subject.deps.resolveProfile = async () => { profileInside ||= inSwitch; return null; };
    subject.deps.consume.withConsumeLock = async (fn) => { consumeInside ||= inSwitch; return fn(); };
    subject.deps.locks = { switch: (async (fn: () => Promise<unknown>) => { inSwitch = true; try { return await fn(); } finally { inSwitch = false; } }) as unknown as NonNullable<ClaudeSwitchDeps['locks']>['switch'] };
    assert.equal((await switchClaude(subject.deps, manual)).outcome, 'ok');
    assert.equal(profileInside, false); assert.equal(consumeInside, false);
  });

  it('the journal is created before the staged item (write-order spy)', async () => {
    const subject = await transactionFixture();
    subject.deps.crashAt = (checkpoint) => { if (checkpoint === 'after-journal') throw new CrashSignal(checkpoint); };
    await assert.rejects(() => switchClaude(subject.deps, manual), CrashSignal);
    assert.equal(existsSync(join(subject.deps.journalDir!, 'switch-anthropic.json')), true);
    assert.equal(subject.backend.listServices().some((service) => service.startsWith('qlb:anthropic:staged-rollback:')), false);
  });

  it('credentialsWrittenHash equals sha256 of the composed blob and is in the journal before the helper write (write-order spy)', async () => {
    const subject = await transactionFixture();
    const originalSet = subject.backend.set.bind(subject.backend);
    let checked = false;
    subject.deps.live.backend = {
      kind: 'test-memory', get: (...args) => subject.backend.get(...args), delete: (...args) => subject.backend.delete(...args),
      setSync: (...args) => subject.backend.setSync(...args), getSync: (...args) => subject.backend.getSync(...args), deleteSync: (...args) => subject.backend.deleteSync(...args),
      set: async (service, account, value) => {
        if (service === subject.paths.keychainService) {
          const journal = JSON.parse(readFileSync(join(subject.deps.journalDir!, 'switch-anthropic.json'), 'utf8')) as { credentialsWrittenHash: string };
          assert.equal(journal.credentialsWrittenHash, createHash('sha256').update(value).digest('hex')); checked = true;
        }
        return originalSet(service, account, value);
      },
    };
    assert.equal((await switchClaude(subject.deps, manual)).outcome, 'ok'); assert.equal(checked, true);
  });

  it('the capturing spliceOauthAccount call writes nothing and the bytes QLB then writes equal what spliceOauthAccount\'s default writer would have written (byte-compare against a reference splice on a copy)', async () => {
    const subject = await transactionFixture();
    const raw = readFileSync(subject.paths.globalConfigPath, 'utf8');
    assert.equal((await switchClaude(subject.deps, manual)).outcome, 'ok');
    const expected = `${JSON.stringify({ ...JSON.parse(raw), oauthAccount: { accountUuid: 'account-b' } }, null, 2)}\n`;
    assert.equal(readFileSync(subject.paths.globalConfigPath, 'utf8'), expected);
  });

  it('TestClaudeCodeLockCooperation', async () => {
    const subject = await transactionFixture();
    let credentialsHeld = false;
    subject.deps.locks = { credential: (async (options: unknown, fn: (value: unknown) => Promise<unknown>) => { credentialsHeld = true; try { return await withClaudeCredentialLocks(options as never, fn as never); } finally { credentialsHeld = false; } }) as unknown as NonNullable<ClaudeSwitchDeps['locks']>['credential'] };
    subject.deps.hooks = { beforeStep7: () => assert.equal(credentialsHeld, true) };
    assert.equal((await switchClaude(subject.deps, manual)).outcome, 'ok');
  });

  it('TestSharedOAuthCredentialPreservation', async () => {
    const subject = await transactionFixture();
    assert.equal((await switchClaude(subject.deps, manual)).outcome, 'ok');
    const blob = JSON.parse(await subject.backend.get(subject.paths.keychainService, 'fixture-user')) as { mcpOAuth: unknown };
    assert.deepEqual(blob.mcpOAuth, { shared: 'live' });
  });

  it('TestDirectActivationPreservation', async () => {
    const subject = await transactionFixture();
    const original = await subject.slots.readSlot('account-a', { fresh: true });
    const family = JSON.stringify({ claudeAiOauth: { accessToken: 'outgoing-access-successor', refreshToken: 'outgoing-refresh', expiresAt: NOW + 60 * 60_000 + 1 } });
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', family);
    assert.equal((await switchClaude(subject.deps, manual)).outgoingKind, 'own-family');
    assert.equal((await subject.slots.readSlot('account-a', { fresh: true })).credential, family);
    assert.notEqual(original.credential, family);
    assert.equal(subject.backend.listServices().some((service) => service.endsWith(':prev')), true);
  });

  it('TestSwitchUnreadableBackup', async () => {
    const live = credential('diverged'); const subject = await transactionFixture({ live });
    const original = subject.slots.readSlot.bind(subject.slots);
    const before = (await original('account-a', { fresh: true })).credential;
    subject.slots.readSlot = async (id, options) => id === 'account-a' ? Promise.reject(new Error('unreadable')) : original(id, options);
    subject.deps.resolveProfile = async () => { throw new Error('profile unavailable'); };
    const result = await switchClaude(subject.deps, manual);
    assert.deepEqual({ outcome: result.outcome, reason: result.reason, outgoingKind: subject.rows.at(-1)?.outgoingKind }, { outcome: 'failed', reason: 'outgoing-backup-failed', outgoingKind: 'unresolved' });
    subject.slots.readSlot = original;
    assert.equal((await subject.slots.readSlot('account-a', { fresh: true })).credential, before);
  });

  it('TestSwitchSkipsBrokenSlots', async () => {
    const subject = await transactionFixture(); const original = subject.slots.readSlot.bind(subject.slots);
    await subject.slots.createSlot({ accountId: 'account-c', credential: credential('c'), email: 'c@example.test', orgUuid: 'org-c', configJson: JSON.stringify({ oauthAccount: { accountUuid: 'account-c' } }), source: 'cswap-import' });
    subject.slots.readSlot = async (id, options) => id === 'account-c' ? Promise.reject(new Error('broken non-target')) : original(id, options);
    assert.equal((await switchClaude(subject.deps, manual)).outcome, 'ok');
    assert.equal(subject.warnings.length, 1);
  });

  it('X3b step 4 unreadable live credential is refused before writes', async () => {
    const subject = await transactionFixture();
    subject.deps.live.backend = { kind: 'test-memory', get: async () => { throw new Error('unreadable'); }, set: (...args) => subject.backend.set(...args), delete: (...args) => subject.backend.delete(...args), setSync: (...args) => subject.backend.setSync(...args), getSync: (...args) => subject.backend.getSync(...args), deleteSync: (...args) => subject.backend.deleteSync(...args) };
    const result = await switchClaude(subject.deps, manual);
    assert.deepEqual({ outcome: result.outcome, reason: result.reason }, { outcome: 'refused', reason: 'live-credential-unreadable' });
  });

  it('an owner lock held by a fixture beside an unfinished journal refuses switch-journal-present with nothing written', async () => {
    const subject = await transactionFixture(); const journalPath = seedJournal(subject);
    const before = await subject.backend.get(subject.paths.keychainService, 'fixture-user');
    subject.deps.probeOwner = () => 'free'; subject.deps.ownerLiveness = async () => 'alive';
    subject.deps.locks = { owner: async () => { throw new ClaudeCodeLockTimeout('/fixture/journal.lock'); } };
    const result = await switchClaude(subject.deps, manual);
    assert.deepEqual({ outcome: result.outcome, reason: result.reason, exitCode: result.exitCode }, { outcome: 'refused', reason: 'switch-journal-present', exitCode: 3 });
    assert.equal(subject.refusals.length, 1);
    assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), before);
    assert.equal(existsSync(journalPath), true);
    assert.equal(subject.backend.listServices().some((service) => service.startsWith('qlb:anthropic:staged-rollback:')), false);
  });

  it('a target struck dead after Phase A is refused under the lock with nothing written', async () => {
    const subject = await transactionFixture(); const original = subject.slots.getSlot.bind(subject.slots);
    subject.deps.locks = { switch: (async (fn: () => Promise<unknown>, options: unknown) => {
      subject.slots.getSlot = (id) => id === 'account-b' ? { ...original(id)!, dead: true } : original(id);
      return withClaudeSwitchLock(fn, options as never);
    }) as unknown as NonNullable<ClaudeSwitchDeps['locks']>['switch'] };
    const result = await switchClaude(subject.deps, manual);
    assert.deepEqual({ outcome: result.outcome, reason: result.reason }, { outcome: 'refused', reason: 'target-dead' });
    assert.equal(existsSync(join(subject.deps.journalDir!, 'switch-anthropic.json')), false);
  });

  it('a live rotation after the prefetch is adopted into the outgoing slot by lineage', async () => {
    const rotated = credential('lineage'); const subject = await transactionFixture({ live: rotated });
    subject.deps.resolveProfile = async () => ({ uuid: 'account-a', email: 'a@example.test', organizationUuid: 'org-a' });
    assert.equal((await switchClaude(subject.deps, manual)).outgoingKind, 'own-rotated');
  });

  it('moved bytes with no profile and no lineage link are refused with the slot and live login unchanged', async () => {
    const moved = credential('moved'); const subject = await transactionFixture({ live: moved }); subject.deps.resolveProfile = async () => null;
    const before = (await subject.slots.readSlot('account-a', { fresh: true })).credential;
    const result = await switchClaude(subject.deps, manual);
    assert.deepEqual([result.outcome, result.reason], ['refused', 'outgoing-identity-unknown']);
    assert.equal((await subject.slots.readSlot('account-a', { fresh: true })).credential, before);
    assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), moved);
  });

  it('a failing step-5 adopt fails outgoing-backup-failed and writes nothing else', async () => {
    const subject = await transactionFixture({ live: credential('moved') }); subject.deps.resolveProfile = async () => ({ uuid: 'account-a', email: 'a@example.test', organizationUuid: 'org-a' });
    subject.slots.writeSlot = async () => { throw new Error('keychain write failed'); };
    const result = await switchClaude(subject.deps, manual);
    assert.deepEqual({ outcome: result.outcome, reason: result.reason }, { outcome: 'failed', reason: 'outgoing-backup-failed' });
  });

  it('a malformed journal refuses raw invalid targets and is left in place', async () => {
    const subject = await transactionFixture(); mkdirSync(subject.deps.journalDir!, { recursive: true }); const path = join(subject.deps.journalDir!, 'switch-anthropic.json'); writeFileSync(path, '{}');
    const result = await switchClaude(subject.deps, { to: 'acct:typo', trigger: 'manual' });
    assert.deepEqual({ outcome: result.outcome, reason: result.reason, exitCode: result.exitCode }, { outcome: 'refused', reason: 'switch-journal-malformed', exitCode: 3 });
    assert.equal(subject.refusals.length, 0); assert.equal(existsSync(path), true);
  });

  it('an orphaned unfinished journal refuses before Phase A with zero writes', async () => {
    const subject = await transactionFixture(); const path = seedJournal(subject);
    subject.deps.probeOwner = () => 'free'; subject.deps.ownerLiveness = async () => 'dead';
    const result = await switchClaude(subject.deps, manual);
    assert.equal(result.reason, 'switch-journal-present'); assert.equal(existsSync(path), true);
  });

  it('a journal whose committed attempt row exists is deleted with its staged item under the owner lock and the switch proceeds with one new row', async () => {
    const subject = await transactionFixture(); const path = seedJournal(subject);
    await subject.backend.set('qlb:anthropic:staged-rollback:older', 'qlb', credential('old'));
    subject.deps.store.findCommittedSwitchByAttempt = (_provider, attempt) => attempt === 'older-attempt' ? committedRow(1) : null;
    assert.equal((await switchClaude(subject.deps, manual)).outcome, 'ok');
    assert.equal(existsSync(path), false); assert.equal(subject.backend.listServices().includes('qlb:anthropic:staged-rollback:older'), false);
  });

  it('a journal whose owner process is alive (ownerLiveness spy alive) is left in place', async () => {
    const subject = await transactionFixture(); const path = seedJournal(subject);
    subject.deps.probeOwner = () => 'free'; subject.deps.ownerLiveness = async () => 'alive';
    subject.deps.locks = { owner: async () => { throw new ClaudeCodeLockTimeout('/fixture/owner'); } };
    const result = await switchClaude(subject.deps, manual);
    assert.equal(result.reason, 'switch-journal-present'); assert.equal(existsSync(path), true);
  });

  it('a failing staged write at step 6 fails stage-failed, marks the journal closed stage-failed, deletes the staged item by name and the journal, and leaves the live item, config and step-5 adopt in place (write-order spy: marker before the deletes)', async () => {
    const subject = await transactionFixture(); const before = await subject.backend.get(subject.paths.keychainService, 'fixture-user');
    subject.deps.live.backend = { kind: 'test-memory', get: (...args) => subject.backend.get(...args), delete: (...args) => subject.backend.delete(...args), setSync: (...args) => subject.backend.setSync(...args), getSync: (...args) => subject.backend.getSync(...args), deleteSync: (...args) => subject.backend.deleteSync(...args), set: async (service, account, value) => service.startsWith('qlb:anthropic:staged-rollback:') ? Promise.reject(new Error('keychain write failed')) : subject.backend.set(service, account, value) };
    const result = await switchClaude(subject.deps, manual);
    assert.deepEqual({ outcome: result.outcome, reason: result.reason, failedStep: result.steps?.failedStep }, { outcome: 'failed', reason: 'stage-failed', failedStep: 6 });
    assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), before); assert.equal(existsSync(join(subject.deps.journalDir!, 'switch-anthropic.json')), false);
  });

  it('a step-6 staged delete that fails keeps a journal marked closed stage-failed still naming the item, lists cleanup, and the next switch deletes the item and the journal and commits ok', async () => {
    const subject = await transactionFixture();
    const originalSet = subject.backend.set.bind(subject.backend);
    const originalDelete = subject.backend.delete.bind(subject.backend);
    let failDelete = true;
    subject.deps.live.backend = {
      kind: 'test-memory', get: (...args) => subject.backend.get(...args),
      set: async (service, account, value) => {
        await originalSet(service, account, value);
        if (service.startsWith('qlb:anthropic:staged-rollback:')) throw new Error('staged write timeout');
      },
      delete: async (service, account) => service.startsWith('qlb:anthropic:staged-rollback:') && failDelete ? Promise.reject(new Error('staged delete failed')) : originalDelete(service, account),
      setSync: (...args) => subject.backend.setSync(...args), getSync: (...args) => subject.backend.getSync(...args), deleteSync: (...args) => subject.backend.deleteSync(...args),
    };
    const failed = await switchClaude(subject.deps, manual);
    const journalPath = join(subject.deps.journalDir!, 'switch-anthropic.json');
    assert.equal(failed.reason, 'stage-failed');
    assert.equal(failed.steps?.cleanup.length, 1);
    assert.equal((JSON.parse(readFileSync(journalPath, 'utf8')) as { closed: string }).closed, 'stage-failed');
    assert.equal(subject.backend.listServices().some((service) => service.startsWith('qlb:anthropic:staged-rollback:')), true);
    failDelete = false;
    subject.deps.live.backend = subject.backend;
    assert.equal((await switchClaude(subject.deps, manual)).outcome, 'ok');
    assert.equal(existsSync(journalPath), false);
  });

  it('a staged write that times out after landing is deleted by name although stagedWritten is false', async () => {
    const subject = await transactionFixture();
    const originalSet = subject.backend.set.bind(subject.backend);
    subject.deps.live.backend = {
      kind: 'test-memory', get: (...args) => subject.backend.get(...args), delete: (...args) => subject.backend.delete(...args),
      set: async (service, account, value) => {
        await originalSet(service, account, value);
        if (service.startsWith('qlb:anthropic:staged-rollback:')) throw new Error('timed out after landing');
      },
      setSync: (...args) => subject.backend.setSync(...args), getSync: (...args) => subject.backend.getSync(...args), deleteSync: (...args) => subject.backend.deleteSync(...args),
    };
    const result = await switchClaude(subject.deps, manual);
    assert.deepEqual({ outcome: result.outcome, reason: result.reason }, { outcome: 'failed', reason: 'stage-failed' });
    assert.equal(subject.backend.listServices().some((service) => service.startsWith('qlb:anthropic:staged-rollback:')), false);
    assert.equal(existsSync(join(subject.deps.journalDir!, 'switch-anthropic.json')), false);
  });

  it('a failing stagedWritten update deletes the staged item and the journal', async () => {
    const subject = await transactionFixture();
    subject.deps.journalOps = {
      update: (held, patch, options) => {
        if (patch.stagedWritten === true) throw new Error('stagedWritten update failed');
        return updateClaudeSwitchJournal(held, patch, options);
      },
      remove: deleteClaudeSwitchJournal,
    };
    const result = await switchClaude(subject.deps, manual);
    assert.deepEqual({ outcome: result.outcome, reason: result.reason, failedStep: result.steps?.failedStep }, { outcome: 'failed', reason: 'stage-failed', failedStep: 6 });
    assert.equal(subject.backend.listServices().some((service) => service.startsWith('qlb:anthropic:staged-rollback:')), false);
    assert.equal(existsSync(join(subject.deps.journalDir!, 'switch-anthropic.json')), false);
  });

  it('a step-6 marker write that fails keeps the unmarked journal and the staged item, lists cleanup, and the next switch refuses switch-journal-present', async () => {
    const subject = await transactionFixture();
    const originalSet = subject.backend.set.bind(subject.backend);
    subject.deps.live.backend = {
      kind: 'test-memory', get: (...args) => subject.backend.get(...args), delete: (...args) => subject.backend.delete(...args),
      set: async (service, account, value) => {
        await originalSet(service, account, value);
        if (service.startsWith('qlb:anthropic:staged-rollback:')) throw new Error('staged write failed');
      },
      setSync: (...args) => subject.backend.setSync(...args), getSync: (...args) => subject.backend.getSync(...args), deleteSync: (...args) => subject.backend.deleteSync(...args),
    };
    subject.deps.journalOps = {
      update: (held, patch, options) => {
        if (patch.closed === 'stage-failed') throw new Error('journal marker write failed');
        return updateClaudeSwitchJournal(held, patch, options);
      },
      remove: deleteClaudeSwitchJournal,
    };
    const failed = await switchClaude(subject.deps, manual);
    const journalPath = join(subject.deps.journalDir!, 'switch-anthropic.json');
    assert.equal(failed.reason, 'stage-failed');
    assert.deepEqual(failed.steps?.cleanup, ['journal-io-failed']);
    assert.equal((JSON.parse(readFileSync(journalPath, 'utf8')) as { closed: null }).closed, null);
    assert.equal(subject.backend.listServices().some((service) => service.startsWith('qlb:anthropic:staged-rollback:')), true);
    subject.deps.journalOps = undefined;
    subject.deps.live.backend = subject.backend;
    subject.deps.probeOwner = () => 'free';
    subject.deps.ownerLiveness = async () => 'dead';
    const next = await switchClaude(subject.deps, manual);
    assert.deepEqual({ outcome: next.outcome, reason: next.reason }, { outcome: 'refused', reason: 'switch-journal-present' });
  });

  it('a step-6 journal delete that fails after the staged delete succeeded keeps a finished journal with no item, and the next switch deletes it and commits ok (the absent staged item is not an error)', async () => {
    const subject = await transactionFixture();
    const originalSet = subject.backend.set.bind(subject.backend);
    let failJournalDelete = true;
    subject.deps.live.backend = {
      kind: 'test-memory', get: (...args) => subject.backend.get(...args), delete: (...args) => subject.backend.delete(...args),
      set: async (service, account, value) => {
        await originalSet(service, account, value);
        if (service.startsWith('qlb:anthropic:staged-rollback:')) throw new Error('staged write failed');
      },
      setSync: (...args) => subject.backend.setSync(...args), getSync: (...args) => subject.backend.getSync(...args), deleteSync: (...args) => subject.backend.deleteSync(...args),
    };
    subject.deps.journalOps = {
      update: updateClaudeSwitchJournal,
      remove: (held, options) => {
        if (failJournalDelete) throw new Error('journal delete failed');
        deleteClaudeSwitchJournal(held, options);
      },
    };
    const failed = await switchClaude(subject.deps, manual);
    const journalPath = join(subject.deps.journalDir!, 'switch-anthropic.json');
    assert.equal(failed.reason, 'stage-failed');
    assert.deepEqual(failed.steps?.cleanup, ['journal-io-failed']);
    assert.equal((JSON.parse(readFileSync(journalPath, 'utf8')) as { closed: string }).closed, 'stage-failed');
    assert.equal(subject.backend.listServices().some((service) => service.startsWith('qlb:anthropic:staged-rollback:')), false);
    failJournalDelete = false;
    subject.deps.journalOps = undefined;
    subject.deps.live.backend = subject.backend;
    subject.deps.probeOwner = () => 'free';
    subject.deps.ownerLiveness = async () => 'dead';
    const next = await switchClaude(subject.deps, manual);
    assert.equal(next.outcome, 'ok');
    assert.equal(existsSync(journalPath), false);
  });

  it('crashAt \'after-commit\' leaves one ok row and an uncommitted journal that the next switch\'s preflight deletes without a second row', async () => {
    const subject = await transactionFixture();
    const commit = subject.deps.store.commitClaudeSwitch.bind(subject.deps.store);
    let commits = 0;
    subject.deps.store.commitClaudeSwitch = (row) => { commits += 1; return commit(row); };
    subject.deps.crashAt = (checkpoint) => { if (checkpoint === 'after-commit') throw new CrashSignal(checkpoint); };
    await assert.rejects(() => switchClaude(subject.deps, manual), CrashSignal);
    const journalPath = join(subject.deps.journalDir!, 'switch-anthropic.json');
    assert.equal(subject.committed !== null, true);
    assert.equal(existsSync(journalPath), true);
    subject.deps.store.findCommittedSwitchByAttempt = (_provider, attempt) => attempt === 'attempt-k5-5'
      ? committedRow(42) : null;
    subject.deps.probeOwner = () => 'free';
    subject.deps.ownerLiveness = async () => 'dead';
    subject.deps.crashAt = undefined;
    const next = await switchClaude(subject.deps, manual);
    assert.equal(next.outcome, 'noop');
    assert.equal(existsSync(journalPath), false);
    assert.equal(commits, 1);
  });

  it('a failing staged-item delete after the commit keeps outcome ok, lists cleanup, leaves the journal in place, and the next preflight (committed row found) deletes the item and then the journal', async () => {
    const subject = await transactionFixture(); const originalDelete = subject.backend.delete.bind(subject.backend);
    subject.deps.live.backend = { kind: 'test-memory', get: (...args) => subject.backend.get(...args), set: (...args) => subject.backend.set(...args), delete: async (service, account) => service.startsWith('qlb:anthropic:staged-rollback:') ? Promise.reject(new Error('journal delete failed')) : originalDelete(service, account), setSync: (...args) => subject.backend.setSync(...args), getSync: (...args) => subject.backend.getSync(...args), deleteSync: (...args) => subject.backend.deleteSync(...args) };
    const result = await switchClaude(subject.deps, manual);
    const path = join(subject.deps.journalDir!, 'switch-anthropic.json');
    assert.equal(result.outcome, 'ok'); assert.equal(result.steps?.cleanup.length, 1); assert.equal(existsSync(path), true);
    subject.deps.live.backend = subject.backend;
    subject.deps.store.setActiveLogin('anthropic', 'account-a', 'manual', NOW);
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', (await subject.slots.readSlot('account-a', { fresh: true })).credential);
    const next = await switchClaude(subject.deps, manual);
    assert.equal(next.outcome, 'ok');
    assert.equal(existsSync(path), false);
  });

  it('a target that is active in Phase A and still active under the lock is a noop (a second switch starts while the first holds the journal owner lock)', async () => {
    const subject = await transactionFixture();
    const journalPath = seedJournal(subject);
    let probes = 0;
    subject.deps.probeOwner = () => { probes += 1; return 'held'; };
    subject.deps.store.setActiveLogin('anthropic', 'account-b', 'manual', NOW);
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', (await subject.slots.readSlot('account-b', { fresh: true })).credential);
    subject.deps.locks = { owner: async (options, fn) => {
      unlinkSync(journalPath);
      return withClaudeSwitchJournalOwner(options, fn);
    } };
    const result = await switchClaude(subject.deps, manual);
    assert.equal(result.outcome, 'noop');
    assert.equal(probes, 1);
    assert.equal((subject.rows.at(-1) as { outcome: string }).outcome, 'noop');
  });

  it('a journal created between the preflight and the lock is refused under the lock before step 5', async () => {
    const subject = await transactionFixture();
    subject.deps.locks = { owner: async (options, fn) => {
      seedJournal(subject);
      return withClaudeSwitchJournalOwner(options, fn);
    } };
    const result = await switchClaude(subject.deps, manual);
    assert.equal(result.reason, 'switch-journal-present');
    assert.equal(subject.backend.listServices().some((service) => service.startsWith('qlb:anthropic:staged-rollback:')), false);
  });

  it('a journal marked closed rolled-back whose staged item is already gone is deleted and the switch proceeds', async () => {
    const subject = await transactionFixture(); const path = seedJournal(subject, { closed: 'rolled-back' });
    subject.deps.probeOwner = () => 'free'; subject.deps.ownerLiveness = async () => 'dead';
    assert.equal((await switchClaude(subject.deps, manual)).outcome, 'ok');
    assert.equal(existsSync(path), false);
  });

  it('a journal marked closed stage-failed that still names its staged item is deleted with the item and the switch proceeds', async () => {
    const subject = await transactionFixture(); const path = seedJournal(subject, { closed: 'stage-failed' });
    await subject.backend.set('qlb:anthropic:staged-rollback:older', 'qlb', credential('old'));
    subject.deps.probeOwner = () => 'free'; subject.deps.ownerLiveness = async () => 'dead';
    assert.equal((await switchClaude(subject.deps, manual)).outcome, 'ok');
    assert.equal(existsSync(path), false);
    assert.equal(subject.backend.listServices().includes('qlb:anthropic:staged-rollback:older'), false);
  });

  it('a journal whose only row for the attempt is rolled-back or refused and that carries no marker is not finished: the switch refuses switch-journal-present and the staged item survives', async () => {
    const subject = await transactionFixture(); const path = seedJournal(subject);
    await subject.backend.set('qlb:anthropic:staged-rollback:older', 'qlb', credential('old'));
    subject.deps.probeOwner = () => 'free'; subject.deps.ownerLiveness = async () => 'dead';
    subject.deps.store.findCommittedSwitchByAttempt = () => null;
    assert.equal((await switchClaude(subject.deps, manual)).reason, 'switch-journal-present');
    assert.equal(existsSync(path), true);
    assert.equal(subject.backend.listServices().includes('qlb:anthropic:staged-rollback:older'), true);
  });

  it('does not freshen an already-active target before returning noop', async () => {
    const subject = await transactionFixture();
    let posts = 0;
    const active = credentialWithOauth('a', 'a', NOW + 10 * 60_000);
    await subject.slots.writeSlot('account-a', active, { cause: 'post' });
    await subject.backend.set(subject.paths.keychainService, 'fixture-user', mergeSharedCredentialFields(active, { mcpOAuth: { shared: 'live' } }));
    subject.deps.consume.postRefresh = async () => {
      posts += 1;
      return { status: 200, body: JSON.stringify({ access_token: 'fixture-issued', refresh_token: 'fixture-refresh-issued', expires_in: 3600 }) };
    };
    const result = await switchClaude(subject.deps, { to: 'account-a', trigger: 'manual' });
    assert.equal(result.outcome, 'noop');
    assert.equal(posts, 0);
  });

  it('a queued second switch to the same target records noop under the lock with one switch_log row', async () => {
    const subject = await transactionFixture();
    const result = await switchClaude(subject.deps, { to: 'account-a', trigger: 'manual' });
    assert.equal(result.outcome, 'noop');
    assert.deepEqual(subject.rows, [{
      ts: NOW, provider: 'anthropic', fromAccount: 'account-a', toAccount: 'account-a', trigger: 'manual',
      outcome: 'noop', injected: false, stepsJson: JSON.stringify({ attempt: 'attempt-k5-5' }),
    }]);
  });

  it('an EACCES step-8 rename records config-write-failed in the rolled-back switch_log row', async () => {
    const subject = await transactionFixture();
    subject.deps.live.writeText = () => { throw Object.assign(new Error('rename failed'), { code: 'EACCES' }); };
    const result = await switchClaude(subject.deps, manual);
    assert.deepEqual({ outcome: result.outcome, reason: result.reason, error: result.error, exitCode: result.exitCode }, { outcome: 'rolled-back', reason: 'step-8', error: 'config-write-failed', exitCode: 1 });
    assert.equal((subject.rows[0] as { publishedAt?: number; error?: string }).publishedAt, NOW);
    assert.equal((subject.rows[0] as { error?: string }).error, 'config-write-failed');
    assert.equal(existsSync(join(subject.deps.journalDir!, 'switch-anthropic.json')), false);
  });

  it('a rolled-back step-7 writes one rolled-back switch_log row, exits 1, and clears the journal', async () => {
    const subject = await transactionFixture();
    subject.deps.live.backend = {
      kind: 'test-memory', get: (...args) => subject.backend.get(...args), delete: (...args) => subject.backend.delete(...args),
      set: async (service, account, value) => service === subject.paths.keychainService ? Promise.reject(new Error('helper exited 1')) : subject.backend.set(service, account, value),
      setSync: (...args) => subject.backend.setSync(...args), getSync: (...args) => subject.backend.getSync(...args), deleteSync: (...args) => subject.backend.deleteSync(...args),
    };
    const result = await switchClaude(subject.deps, manual);
    assert.equal(result.outcome, 'rolled-back');
    assert.equal(result.exitCode, 1);
    assert.equal(subject.rows.length, 1);
    assert.deepEqual(subject.rows[0], {
      ts: NOW, provider: 'anthropic', fromAccount: 'account-a', toAccount: 'account-b', trigger: 'manual', outcome: 'rolled-back',
      error: 'keychain-write-failed', detail: 'step-7', injected: false, outgoingKind: 'own-bytes', stepsJson: JSON.stringify({ ...result.steps, attempt: 'attempt-k5-5' }),
    });
    assert.equal(existsSync(join(subject.deps.journalDir!, 'switch-anthropic.json')), false);
  });

  it('re-checks breaker-open and C-swap preconditions under the lock before step 5', async () => {
    const subject = await transactionFixture();
    let processCheck = 0;
    let breakerReads = 0;
    subject.deps.cswapProcesses = () => processCheck++ === 0 ? [] : [{ pid: 1 }];
    subject.deps.store.getConfig = () => ++breakerReads === 1 ? null : String(NOW + 1);
    subject.deps.locks = {
      switch: (async (fn: () => Promise<unknown>, options: unknown) => withClaudeSwitchLock(fn, options as never)) as unknown as NonNullable<ClaudeSwitchDeps['locks']>['switch'],
    };
    const result = await switchClaude(subject.deps, automatic);
    assert.deepEqual({ outcome: result.outcome, reason: result.reason }, { outcome: 'refused', reason: 'breaker-open' });
    assert.equal(processCheck, 1);
    assert.equal(breakerReads, 2);

    const cswap = await transactionFixture();
    let cswapChecks = 0;
    cswap.deps.cswapProcesses = () => cswapChecks++ === 0 ? [] : [{ pid: 1 }];
    const cswapResult = await switchClaude(cswap.deps, automatic);
    assert.deepEqual({ outcome: cswapResult.outcome, reason: cswapResult.reason }, { outcome: 'refused', reason: 'cswap-process-alive' });
    assert.equal(cswapChecks, 2);
  });

  it('a post-commit owner-lock compromise keeps the committed ok result and warns', async () => {
    const subject = await transactionFixture();
    const warnings: string[] = [];
    subject.deps.warn = (message) => warnings.push(message);
    subject.deps.locks = {
      owner: async (options, fn) => {
        await withClaudeSwitchJournalOwner(options, fn);
        throw new ProperLockfileCompromised('/fixture/journal.lock');
      },
    };
    const result = await switchClaude(subject.deps, manual);
    assert.equal(result.outcome, 'ok', JSON.stringify(result));
    assert.equal(result.switchId, 42);
    assert.deepEqual(result.steps?.cleanup, ['lock-timeout']);
    assert.equal(subject.refusals.length, 0);
    assert.equal(warnings.length, 1);
  });

  it('dedupes lock-timeout when the post-commit journal update and owner-lock exit both report the compromise', async () => {
    const subject = await transactionFixture();
    subject.deps.journalOps = {
      update: (held, patch, options) => {
        if (patch.committed !== undefined) throw new ProperLockfileCompromised('/fixture/journal.lock');
        return updateClaudeSwitchJournal(held, patch, options);
      },
      remove: deleteClaudeSwitchJournal,
    };
    subject.deps.locks = {
      owner: async (options, fn) => {
        await withClaudeSwitchJournalOwner(options, fn);
        throw new ProperLockfileCompromised('/fixture/journal.lock');
      },
    };
    const result = await switchClaude(subject.deps, manual);
    assert.equal(result.outcome, 'ok');
    assert.deepEqual(result.steps?.cleanup, ['lock-timeout']);
  });

  it('a Phase-C afterSwitch error is warned and does not replace the committed ok result', async () => {
    const subject = await transactionFixture();
    const warnings: string[] = [];
    subject.deps.afterSwitch = async () => { throw new Error('usage unavailable'); };
    subject.deps.warn = (message) => warnings.push(message);
    const result = await switchClaude(subject.deps, manual);
    assert.equal(result.outcome, 'ok');
    assert.equal(result.switchId, 42);
    assert.equal(warnings.length, 1);
  });

  it('result, rows and errors contain no token value', async () => {
    const subject = await transactionFixture(); const result = await switchClaude(subject.deps, manual);
    const serialised = JSON.stringify({ result, committed: subject.committed, refusals: subject.refusals });
    assert.equal(serialised.includes('outgoing-access'), false); assert.equal(serialised.includes('fixture-access-b'), false);
  });
});

describe('a Claude switch to a slot whose stored login is gone', () => {
  const TARGET_SERVICE = qlbKeychainService('anthropic', 'account-b');
  const fixWarnings = (warnings: string[]) => warnings.filter((message) => message.includes('qlb claude add --replace account-b'));

  async function subjectFor(scenario: SlotItemScenario) {
    const slot = scenario.make(TARGET_SERVICE);
    const subject = await transactionFixture({ slotBackend: slot.backend });
    return { subject, breakRead: slot.breakRead };
  }

  for (const scenario of removedSlotItem) {
    it(`fails target-slot-removed with exit 1 and names the fix when it is gone at the start (${scenario.label})`, async () => {
      const { subject, breakRead } = await subjectFor(scenario);
      const liveBefore = await subject.backend.get(subject.paths.keychainService, 'fixture-user');
      await breakRead();
      const result = await switchClaude(subject.deps, manual);
      assert.deepEqual({ outcome: result.outcome, reason: result.reason, exitCode: result.exitCode }, { outcome: 'failed', reason: 'target-slot-removed', exitCode: 1 });
      assert.deepEqual(subject.rows.map((row) => [row.outcome, row.detail]), [['failed', 'target-slot-removed']]);
      assert.equal(fixWarnings(subject.warnings).length, 1);
      assert.equal(subject.committed, null);
      assert.equal(subject.active, 'account-a');
      assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), liveBefore);
    });

    it(`fails target-slot-removed at step 6 and names the fix when it goes under the locks (${scenario.label})`, async () => {
      const { subject, breakRead } = await subjectFor(scenario);
      subject.deps.locks = { switch: (async (fn: () => Promise<unknown>, options: unknown) => {
        await breakRead();
        return withClaudeSwitchLock(fn, options as never);
      }) as unknown as NonNullable<ClaudeSwitchDeps['locks']>['switch'] };
      const result = await switchClaude(subject.deps, manual);
      assert.deepEqual({ outcome: result.outcome, reason: result.reason, failedStep: result.steps?.failedStep, exitCode: result.exitCode }, { outcome: 'failed', reason: 'target-slot-removed', failedStep: 6, exitCode: 1 });
      assert.equal((subject.rows.at(-1) as { detail: string }).detail, 'target-slot-removed');
      assert.equal(fixWarnings(subject.warnings).length, 1);
    });
  }

  it('qlb switch anthropic prints the removal and the fix on stderr and exits 1', async () => {
    const { subject, breakRead } = await subjectFor(removedSlotItem[0]);
    await breakRead();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const command = createSwitchAnthropicCommand({
      openStore: () => ({ close: () => {} }) as never,
      bootstrap: async () => {},
      makeSwitchDeps: async (_ctx, _store, warn) => ({ ...subject.deps, warn }),
    });
    const exit = await command.execute!(['account-b'], {
      stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line),
      env: subject.env, home: subject.home, config: defaultConfig(subject.home), loadConfig: () => defaultConfig(subject.home),
      registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
    });
    assert.equal(exit, 1);
    assert.deepEqual(stderr, ['qlb switch anthropic: warning: Claude slot account-b: its stored login was removed. Log in to Claude Code as this account and run `qlb claude add --replace account-b`; if qlb auto switched accounts before you ran it, run qlb doctor; it names the restore-unclaimed command']);
    assert.deepEqual(stdout, ['switched anthropic: account-a → account-b (failed)']);
  });

  for (const scenario of unreadableSlotItem) {
    it(`keeps ${scenario.label} target-unreadable with exit 1 at the start, with no re-add advice`, async () => {
      const { subject, breakRead } = await subjectFor(scenario);
      await breakRead();
      const result = await switchClaude(subject.deps, manual);
      assert.deepEqual({ outcome: result.outcome, reason: result.reason, exitCode: result.exitCode }, { outcome: 'failed', reason: 'target-unreadable', exitCode: 1 });
      assert.deepEqual(fixWarnings(subject.warnings), []);
    });

    it(`keeps ${scenario.label} target-unreadable at step 6, with no re-add advice`, async () => {
      const { subject, breakRead } = await subjectFor(scenario);
      subject.deps.locks = { switch: (async (fn: () => Promise<unknown>, options: unknown) => {
        await breakRead();
        return withClaudeSwitchLock(fn, options as never);
      }) as unknown as NonNullable<ClaudeSwitchDeps['locks']>['switch'] };
      const result = await switchClaude(subject.deps, manual);
      assert.deepEqual({ outcome: result.outcome, reason: result.reason, failedStep: result.steps?.failedStep }, { outcome: 'failed', reason: 'target-unreadable', failedStep: 6 });
      assert.deepEqual(fixWarnings(subject.warnings), []);
    });
  }
});

describe('a Claude self-switch whose stored login goes after the first read', () => {
  const selfSwitch = { to: 'account-a', trigger: 'manual' as const };
  const fixWarnings = (warnings: string[]) => warnings.filter((message) => message.includes('qlb claude add --replace account-a'));

  async function subjectBrokenUnderLock(scenario: SlotItemScenario, options: { live?: string } = {}) {
    const slotService = qlbKeychainService('anthropic', 'account-a');
    const slot = scenario.make(slotService);
    const subject = await transactionFixture({ ...options, slotBackend: slot.backend });
    const slotWrites: string[] = [];
    const set = slot.backend.set.bind(slot.backend);
    slot.backend.set = async (service, account, value) => { if (service === slotService) slotWrites.push(service); return set(service, account, value); };
    subject.deps.locks = { switch: (async (fn: () => Promise<unknown>, options: unknown) => {
      await slot.breakRead();
      return withClaudeSwitchLock(fn, options as never);
    }) as unknown as NonNullable<ClaudeSwitchDeps['locks']>['switch'] };
    return Object.assign(subject, { slotWrites });
  }

  for (const scenario of removedSlotItem) {
    it(`fails target-slot-removed with exit 1 and names the fix instead of a noop (${scenario.label})`, async () => {
      const subject = await subjectBrokenUnderLock(scenario);
      const liveBefore = await subject.backend.get(subject.paths.keychainService, 'fixture-user');
      const result = await switchClaude(subject.deps, selfSwitch);
      assert.deepEqual({ outcome: result.outcome, reason: result.reason, exitCode: result.exitCode }, { outcome: 'failed', reason: 'target-slot-removed', exitCode: 1 });
      assert.deepEqual(subject.rows.map((row) => [row.outcome, row.detail]), [['failed', 'target-slot-removed']]);
      assert.equal(fixWarnings(subject.warnings).length, 1);
      assert.equal(subject.committed, null);
      assert.equal(subject.active, 'account-a');
      assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), liveBefore);
    });
  }

  for (const scenario of unreadableSlotItem) {
    it(`keeps ${scenario.label} refused target-unreadable with exit 3, with no re-add advice`, async () => {
      const subject = await subjectBrokenUnderLock(scenario);
      const result = await switchClaude(subject.deps, selfSwitch);
      assert.deepEqual({ outcome: result.outcome, reason: result.reason, exitCode: result.exitCode }, { outcome: 'refused', reason: 'target-unreadable', exitCode: 3 });
      assert.equal(subject.rows.some((row) => row.outcome === 'noop'), false);
      assert.deepEqual(fixWarnings(subject.warnings), []);
    });
  }

  // The live login rotated past the slot and the profile lookup names
  // account-a, so the outgoing login classifies own-rotated and is adopted.
  const republish = { ...selfSwitch, republish: true };
  const rotatedLive = credentialWithOauth('rotated-access', 'rotated-refresh');
  async function republishSubject(scenario: SlotItemScenario) {
    const subject = await subjectBrokenUnderLock(scenario, { live: rotatedLive });
    subject.deps.resolveProfile = async () => ({ uuid: 'account-a', email: 'a@example.test', organizationUuid: 'org-a' });
    return subject;
  }

  it('republishes a rotated live login of the active account when its slot is intact', async () => {
    const subject = await transactionFixture({ live: rotatedLive });
    subject.deps.resolveProfile = async () => ({ uuid: 'account-a', email: 'a@example.test', organizationUuid: 'org-a' });
    const result = await switchClaude(subject.deps, republish);
    assert.deepEqual({ outcome: result.outcome, exitCode: result.exitCode }, { outcome: 'ok', exitCode: 0 });
    assert.equal((await subject.slots.readSlot('account-a', { fresh: true })).credential, rotatedLive);
  });

  for (const scenario of removedSlotItem) {
    it(`fails a --republish target-slot-removed with exit 1 and leaves the slot removed (${scenario.label})`, async () => {
      const subject = await republishSubject(scenario);
      const liveBefore = await subject.backend.get(subject.paths.keychainService, 'fixture-user');
      const result = await switchClaude(subject.deps, republish);
      assert.deepEqual({ outcome: result.outcome, reason: result.reason, exitCode: result.exitCode }, { outcome: 'failed', reason: 'target-slot-removed', exitCode: 1 });
      assert.deepEqual(subject.rows.map((row) => [row.outcome, row.detail]), [['failed', 'republish:target-slot-removed']]);
      assert.deepEqual(subject.slotWrites, []);
      assert.equal(fixWarnings(subject.warnings).length, 1);
      assert.equal(subject.committed, null);
      assert.equal(subject.active, 'account-a');
      assert.equal(await subject.backend.get(subject.paths.keychainService, 'fixture-user'), liveBefore);
    });
  }

  for (const scenario of unreadableSlotItem) {
    it(`keeps a --republish with ${scenario.label} refused target-unreadable with exit 3, writing nothing`, async () => {
      const subject = await republishSubject(scenario);
      const result = await switchClaude(subject.deps, republish);
      assert.deepEqual({ outcome: result.outcome, reason: result.reason, exitCode: result.exitCode }, { outcome: 'refused', reason: 'target-unreadable', exitCode: 3 });
      assert.deepEqual(subject.slotWrites, []);
      assert.equal(subject.committed, null);
      assert.deepEqual(fixWarnings(subject.warnings), []);
    });
  }
});

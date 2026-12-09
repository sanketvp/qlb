import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { consumeClaudeSlot, consumeClaudeSlotOrStash } from '../src/cc-consume';
import { InMemoryCredentialBackend } from '../src/cc-credentials';
import { claudeLockPaths, withClaudeCredentialLocks, withClaudeSwitchLock, type HeldClaudeSwitchLock } from '../src/cc-locks';
import { claudePaths } from '../src/cc-paths';
import { ProbeVerdictMemo, credentialLineage, refreshActiveLogin, resyncRotatedBackup } from '../src/cc-resync';
import { ClaudeSlots, InMemoryClaudeSlotRepository, SqliteClaudeSlotRepository } from '../src/cc-slots';
import { CrashSignal, switchClaude, type ClaudeSwitchDeps } from '../src/cc-switch';
import { reconcileClaudeSwitch, resolveClaudeSwitchJournal } from '../src/journal';
import { MockKeychain } from '../src/keychain';
import { openStore } from '../src/store';
import { listStashes } from '../src/unclaimed-index';
import { claudeCodeTakesOver, scratchCredentialLocks } from '../test-support/claude-code-takeover';
import { credential as buildCredential } from '../test-support/claude-fixtures';
import { switchLockDir, takeOverSwitchLock } from '../test-support/switch-lock-takeover';

const NOW = 1_000_000;
const credential = (tag: string, expiresAt = NOW + 60 * 60_000): string => buildCredential(tag, {
  accessToken: `fixture-access-${tag}`, refreshToken: `fixture-refresh-${tag}`, expiresAt,
});

async function switchFixture() {
  const root = mkdtempSync(join(tmpdir(), 'qlb-switch-lock-'));
  const home = join(root, 'home');
  const env = { QLB_TEST_MODE: '1', HOME: home };
  const paths = claudePaths({ home, env });
  mkdirSync(paths.configHome, { recursive: true });
  const backend = new MockKeychain();
  const slots = new ClaudeSlots({ backend, repository: new InMemoryClaudeSlotRepository(), stashDir: join(root, 'unclaimed'), now: () => NOW });
  const outgoing = JSON.stringify({ claudeAiOauth: { accessToken: 'outgoing-access', refreshToken: 'outgoing-refresh', expiresAt: NOW + 60 * 60_000 }, mcpOAuth: { shared: 'live' } });
  await slots.createSlot({ accountId: 'account-a', credential: outgoing, email: 'a@example.test', orgUuid: 'org-a', configJson: JSON.stringify({ oauthAccount: { accountUuid: 'account-a' } }), source: 'cswap-import' });
  await slots.createSlot({ accountId: 'account-b', credential: credential('b'), email: 'b@example.test', orgUuid: 'org-b', configJson: JSON.stringify({ oauthAccount: { accountUuid: 'account-b' } }), source: 'cswap-import' });
  await backend.set(paths.keychainService, 'fixture-user', outgoing);
  writeFileSync(paths.globalConfigPath, JSON.stringify({ oauthAccount: { accountUuid: 'account-a' } }));
  let active = 'account-a';
  let committed = false;
  const rows: Array<{ outcome: string; detail?: string | null; reason?: string }> = [];
  const warnings: string[] = [];
  const deps: ClaudeSwitchDeps = {
    store: {
      getActiveLogin: () => ({ provider: 'anthropic', accountId: active, since: NOW, setBy: 'manual' }),
      getConfig: () => null,
      setActiveLogin: (_provider, accountId) => { active = accountId ?? ''; },
      recordSwitch: (row) => { rows.push(row); return rows.length; },
      recordRelogin: () => 1,
      recordClaudeSwitchRefusal: (row) => { rows.push({ ...row, outcome: 'refused' }); return rows.length; },
      findCommittedSwitchByAttempt: () => null,
      commitClaudeSwitch: (row) => { committed = true; active = row.toAccount; return 42; },
      listLineageTransitions: () => [],
      getSlotLineage: () => null,
      latestClaudeRefreshAt: () => null,
    },
    slots, live: { backend, paths, account: 'fixture-user' },
    readConfig: (path) => JSON.parse(readFileSync(path, 'utf8')),
    resolveProfile: async () => null,
    consume: { postRefresh: async () => ({ status: 500, body: '' }), withConsumeLock: async (fn) => fn(), withSwitchLock: async (fn) => fn() },
    env, home, now: () => NOW, by: 'qlb-cli', attempt: 'attempt-lock-lost', journalDir: join(root, 'journal'),
    journalOwner: { pid: process.pid, lstart: 'fixture' }, warn: (message) => warnings.push(message),
  };
  const journalPath = join(root, 'journal', 'switch-anthropic.json');
  const live = async () => backend.get(paths.keychainService, 'fixture-user');
  const configAccount = () => (JSON.parse(readFileSync(paths.globalConfigPath, 'utf8')) as { oauthAccount: { accountUuid: string } }).oauthAccount.accountUuid;
  return { home, paths, backend, slots, deps, outgoing, rows, warnings, journalPath, live, configAccount, get active() { return active; }, get committed() { return committed; } };
}

/** Consume deps whose switch lock another QLB process reclaims as the next callback starts, once armed. */
function consumeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'qlb-consume-lock-'));
  const home = join(root, 'home');
  const stashDir = join(root, 'unclaimed');
  const slots = new ClaudeSlots({ backend: new MockKeychain(), repository: new InMemoryClaudeSlotRepository(), stashDir, now: () => NOW });
  const warnings: string[] = [];
  let armed = false;
  let successor: { release: () => Promise<void> } | undefined;
  return {
    slots, stashDir, warnings,
    arm: () => { armed = true; },
    tookOver: () => successor !== undefined,
    release: async () => { await successor?.release(); },
    stashIds: async () => (await listStashes(stashDir, 'anthropic')).map((entry) => entry.stashId),
    deps: {
      slots, now: () => NOW, warn: (line: string) => { warnings.push(line); },
      withConsumeLock: async <T>(fn: () => Promise<T>) => fn(),
      withSwitchLock: <T>(fn: (held?: HeldClaudeSwitchLock) => Promise<T>) => withClaudeSwitchLock(async (held) => {
        if (armed && successor === undefined) successor = await takeOverSwitchLock(home);
        return fn(held);
      }, { home }),
      stashTimestamp: () => 'fixture-stash-issued',
    },
  };
}

describe('Claude switch lock ownership (L1)', () => {
  it('a switch whose lock is reclaimed before its first write refuses with exit 3, writes nothing, and leaves the successor its lock', async () => {
    const subject = await switchFixture();
    let successor: { release: () => Promise<void> } | undefined;
    subject.deps.hooks = { afterStep4: async () => { successor = await takeOverSwitchLock(subject.home); } };

    const result = await switchClaude(subject.deps, { to: 'account-b', trigger: 'manual' });

    assert.deepEqual({ outcome: result.outcome, reason: result.reason, exitCode: result.exitCode }, { outcome: 'refused', reason: 'switch-lock-lost', exitCode: 3 });
    assert.equal(await subject.live(), subject.outgoing);
    assert.equal(subject.configAccount(), 'account-a');
    assert.deepEqual({ active: subject.active, committed: subject.committed }, { active: 'account-a', committed: false });
    assert.equal(existsSync(subject.journalPath), false);
    assert.equal(subject.backend.listServices().some((service) => service.includes('staged-rollback')), false);
    assert.ok(subject.warnings.some((warning) => warning.includes('switch lock')));
    // The old holder's release must not remove the directory its successor now owns.
    assert.equal(existsSync(switchLockDir(subject.home)), true);
    await successor!.release();
    assert.equal(existsSync(switchLockDir(subject.home)), false);
  });

  it('a switch whose lock is reclaimed after the live credential write stops before the config write with exit 1 and leaves a journal the next reconcile rolls back', async () => {
    const subject = await switchFixture();
    let successor: { release: () => Promise<void> } | undefined;
    subject.deps.hooks = { afterStep7: async () => { successor = await takeOverSwitchLock(subject.home); } };

    const result = await switchClaude(subject.deps, { to: 'account-b', trigger: 'manual' });

    assert.deepEqual({ outcome: result.outcome, reason: result.reason, exitCode: result.exitCode }, { outcome: 'failed', reason: 'switch-lock-lost', exitCode: 1 });
    assert.notEqual(await subject.live(), subject.outgoing, 'the step-7 write landed before the takeover');
    assert.equal(subject.configAccount(), 'account-a', 'no config write after the takeover');
    assert.deepEqual({ active: subject.active, committed: subject.committed }, { active: 'account-a', committed: false });
    const journal = JSON.parse(readFileSync(subject.journalPath, 'utf8')) as { credentialsWritten: boolean; configWriteStarted: boolean; closed: unknown };
    assert.deepEqual({ credentialsWritten: journal.credentialsWritten, configWriteStarted: journal.configWriteStarted, closed: journal.closed }, { credentialsWritten: true, configWriteStarted: false, closed: null });
    assert.ok(subject.warnings.some((warning) => warning.includes('switch lock') && warning.includes('roll')));
    assert.equal(existsSync(switchLockDir(subject.home)), true);
    await successor!.release();

    // Once the stopped process is gone, the existing crash recovery rolls the part-way switch back.
    await reconcileClaudeSwitch({ ...subject.deps, ownerLiveness: async () => 'dead' });
    assert.equal(await subject.live(), subject.outgoing);
    assert.equal(existsSync(subject.journalPath), false);
    assert.equal(subject.rows.at(-1)?.detail, 'crash-reconcile');
  });

  it('a switch that keeps its lock commits as before and removes the lock directory', async () => {
    const subject = await switchFixture();
    const result = await switchClaude(subject.deps, { to: 'account-b', trigger: 'manual' });
    assert.deepEqual({ outcome: result.outcome, exitCode: result.exitCode }, { outcome: 'ok', exitCode: 0 });
    assert.equal(subject.configAccount(), 'account-b');
    assert.equal(subject.active, 'account-b');
    assert.equal(existsSync(switchLockDir(subject.home)), false);
  });

  it('a switch whose lock is taken over after its commit row reports the committed switch with a lock-lost cleanup warning', async () => {
    const subject = await switchFixture();
    subject.deps.crashAt = (checkpoint) => {
      // A successor removed the stale directory and created its own.
      if (checkpoint === 'after-commit') { rmSync(switchLockDir(subject.home), { recursive: true }); mkdirSync(switchLockDir(subject.home)); }
    };

    const result = await switchClaude(subject.deps, { to: 'account-b', trigger: 'manual' });

    assert.deepEqual({ outcome: result.outcome, exitCode: result.exitCode }, { outcome: 'ok', exitCode: 0 });
    assert.ok(result.steps?.cleanup.includes('lock-lost'));
    assert.deepEqual({ active: subject.active, committed: subject.committed }, { active: 'account-b', committed: true });
    assert.equal(existsSync(switchLockDir(subject.home)), true, 'the successor still owns its lock');
  });

  it('a switch-lock holder keeps exactly one owner token in the lock directory', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-switch-token-'));
    const entries = await withClaudeSwitchLock(async () => readdirSync(switchLockDir(home)), { home });
    assert.equal(entries.filter((entry) => entry.startsWith('.qlb-owner-')).length, 1);
    assert.equal(existsSync(switchLockDir(home)), false);
  });

  it('crash recovery that loses the switch lock before its first write warns, restores nothing and keeps its journal', async () => {
    const subject = await switchFixture();
    // Leave a step-7 journal as a crashed switch would.
    await assert.rejects(switchClaude({ ...subject.deps, crashAt: (checkpoint) => { if (checkpoint === 'after-step-7') throw new CrashSignal(checkpoint); } }, { to: 'account-b', trigger: 'manual' }), CrashSignal);
    assert.equal(existsSync(subject.journalPath), true);
    const written = await subject.live();

    let successor: { release: () => Promise<void> } | undefined;
    let calls = 0;
    const recovery = reconcileClaudeSwitch({
      ...subject.deps,
      // The second ownership check runs under the switch lock; take it over there.
      ownerLiveness: async () => { calls += 1; if (calls === 2) successor = await takeOverSwitchLock(subject.home); return 'dead'; },
    });

    await recovery;
    assert.equal(await subject.live(), written, 'no live restore after the takeover');
    assert.ok(subject.warnings.some((warning) => warning.includes('crash recovery stopped')));
    assert.equal(existsSync(subject.journalPath), true);
    assert.equal(existsSync(switchLockDir(subject.home)), true);
    await successor!.release();
  });

  it('a consume whose lock is reclaimed after the refresh POST does not write the slot and stashes the successor', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-consume-lock-'));
    const home = join(root, 'home');
    const backend = new MockKeychain();
    const slots = new ClaudeSlots({ backend, repository: new InMemoryClaudeSlotRepository(), stashDir: join(root, 'unclaimed'), now: () => NOW });
    const spent = credential('spent', NOW - 1);
    await slots.createSlot({ accountId: 'account-a', credential: spent, source: 'cswap-import' });
    let posted = false;
    let successor: { release: () => Promise<void> } | undefined;
    const readSlot = slots.readSlot.bind(slots);
    slots.readSlot = async (accountId, options) => {
      if (posted && successor === undefined) successor = await takeOverSwitchLock(home);
      return readSlot(accountId, options);
    };

    const result = await consumeClaudeSlot({
      slots,
      now: () => NOW,
      withConsumeLock: async (fn) => fn(),
      withSwitchLock: (fn) => withClaudeSwitchLock(fn, { home }),
      stashTimestamp: () => 'fixture-stash',
      postRefresh: async () => {
        posted = true;
        return { status: 200, body: JSON.stringify({ access_token: 'access-issued', refresh_token: 'refresh-issued', expires_in: 3600 }) };
      },
    }, { accountId: 'account-a', snapshot: spent });

    assert.equal(successor !== undefined, true, 'the takeover ran under the persist lock');
    assert.equal((await readSlot('account-a', { fresh: true })).credential, spent, 'no slot write after the takeover');
    assert.equal(result.stashed, true, 'the issued successor is kept in an unclaimed stash');
    assert.match(result.credential ?? '', /refresh-issued/);
    assert.equal(existsSync(switchLockDir(home)), true);
    await successor!.release();
  });

  it('a consume whose lock is reclaimed during the slot write\'s Keychain read does not write the slot and stashes the successor', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-consume-read-lock-'));
    const home = join(root, 'home');
    const backend = new MockKeychain();
    const slots = new ClaudeSlots({ backend, repository: new InMemoryClaudeSlotRepository(), stashDir: join(root, 'unclaimed'), now: () => NOW });
    const spent = credential('spent', NOW - 1);
    await slots.createSlot({ accountId: 'account-a', credential: spent, source: 'cswap-import' });
    let writing = false;
    let successor: { release: () => Promise<void> } | undefined;
    const writeSlot = slots.writeSlot.bind(slots);
    slots.writeSlot = async (...args: Parameters<ClaudeSlots['writeSlot']>) => {
      writing = true;
      try { return await writeSlot(...args); } finally { writing = false; }
    };
    const get = backend.get.bind(backend);
    backend.get = async (service, account) => {
      // A blocking Keychain read inside the slot write, after the fence let the call start.
      if (writing && successor === undefined) successor = await takeOverSwitchLock(home);
      return get(service, account);
    };
    const writesAfterTakeover: string[] = [];
    const set = backend.set.bind(backend);
    backend.set = async (service, account, value) => {
      if (successor !== undefined && !service.includes(':unclaimed:')) writesAfterTakeover.push(service);
      return set(service, account, value);
    };

    const result = await consumeClaudeSlot({
      slots,
      now: () => NOW,
      withConsumeLock: async (fn) => fn(),
      withSwitchLock: (fn) => withClaudeSwitchLock(fn, { home }),
      stashTimestamp: () => 'fixture-stash',
      postRefresh: async () => ({ status: 200, body: JSON.stringify({ access_token: 'access-issued', refresh_token: 'refresh-issued', expires_in: 3600 }) }),
    }, { accountId: 'account-a', snapshot: spent });

    assert.equal(successor !== undefined, true, 'the takeover ran inside the slot write');
    assert.deepEqual(writesAfterTakeover, [], 'no slot Keychain write after the takeover');
    assert.equal((await slots.readSlot('account-a', { fresh: true })).credential, spent, 'no slot write after the takeover');
    assert.equal(result.stashed, true);
    assert.match(result.credential ?? '', /refresh-issued/);
    assert.equal(existsSync(switchLockDir(home)), true);
    await successor!.release();
  });

  it('a consume whose lock is reclaimed after the slot write\'s Keychain write rolls the slot back and stashes the successor', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-consume-write-lock-'));
    const home = join(root, 'home');
    const backend = new MockKeychain();
    const slots = new ClaudeSlots({ backend, repository: new InMemoryClaudeSlotRepository(), stashDir: join(root, 'unclaimed'), now: () => NOW });
    const spent = credential('spent', NOW - 1);
    await slots.createSlot({ accountId: 'account-a', credential: spent, source: 'cswap-import' });
    let successor: { release: () => Promise<void> } | undefined;
    const set = backend.set.bind(backend);
    backend.set = async (service, account, value) => {
      await set(service, account, value);
      // The slot's Keychain item is written; the SQLite update has not run yet.
      if (successor === undefined && service === 'qlb:anthropic:account-a' && value.includes('refresh-issued')) successor = await takeOverSwitchLock(home);
    };

    const result = await consumeClaudeSlot({
      slots,
      now: () => NOW,
      withConsumeLock: async (fn) => fn(),
      withSwitchLock: (fn) => withClaudeSwitchLock(fn, { home }),
      stashTimestamp: () => 'fixture-stash',
      postRefresh: async () => ({ status: 200, body: JSON.stringify({ access_token: 'access-issued', refresh_token: 'refresh-issued', expires_in: 3600 }) }),
    }, { accountId: 'account-a', snapshot: spent });

    assert.equal(successor !== undefined, true, 'the takeover ran after the Keychain write');
    assert.equal(slots.getSlot('account-a')!.fingerprint, credentialLineage(spent), 'the slot row was not advanced');
    assert.equal((await slots.readSlot('account-a', { fresh: true })).credential, spent, 'the Keychain item was put back');
    assert.equal(result.stashed, true);
    await successor!.release();
  });

  it('qlb claude add that loses the switch lock before its Keychain write adds nothing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-add-lock-'));
    const home = join(root, 'home');
    const backend = new MockKeychain();
    const slots = new ClaudeSlots({
      backend, repository: new InMemoryClaudeSlotRepository(), stashDir: join(root, 'unclaimed'), now: () => NOW,
      withSwitchLock: (fn) => withClaudeSwitchLock(fn, { home }),
    });
    let successor: { release: () => Promise<void> } | undefined;
    const get = backend.get.bind(backend);
    backend.get = async (service, account) => {
      if (successor === undefined && existsSync(switchLockDir(home))) successor = await takeOverSwitchLock(home);
      return get(service, account);
    };

    await assert.rejects(
      slots.applyAdd({ accountId: 'account-n', credential: credential('n'), email: null, alias: null, orgUuid: null, configJson: '{}', replace: false }),
      { name: 'ClaudeSwitchLockLost' },
    );
    assert.equal(slots.getSlot('account-n'), null);
    assert.equal(backend.listServices().some((service) => service.includes('account-n')), false);
    assert.equal(existsSync(switchLockDir(home)), true, 'the successor still owns its lock');
    await successor!.release();
  });

  it('journal resolve --back that loses the switch lock before its first write refuses with lock-timeout and keeps the journal', async () => {
    const subject = await switchFixture();
    await assert.rejects(switchClaude({ ...subject.deps, crashAt: (checkpoint) => { if (checkpoint === 'after-stage') throw new CrashSignal(checkpoint); } }, { to: 'account-b', trigger: 'manual' }), CrashSignal);
    const rowsBefore = subject.rows.length;
    let successor: { release: () => Promise<void> } | undefined;
    let calls = 0;

    const result = await resolveClaudeSwitchJournal({
      ...subject.deps,
      ownerLiveness: async () => { calls += 1; if (calls === 2) successor = await takeOverSwitchLock(subject.home); return 'dead'; },
    }, 'back');

    assert.deepEqual(result, { outcome: 'refused', reason: 'lock-timeout' });
    assert.equal(existsSync(subject.journalPath), true);
    assert.equal(subject.rows.length, rowsBefore, 'no rolled-back row after the takeover');
    assert.equal(existsSync(switchLockDir(subject.home)), true);
    await successor!.release();
  });

  it('an active-login refresh whose lock is reclaimed during the POST writes neither the slot nor the live login and stashes the successor', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-refresh-lock-'));
    const env: NodeJS.ProcessEnv = { QLB_TEST_MODE: '1', HOME: home };
    const backend = new InMemoryCredentialBackend();
    const paths = claudePaths({ home, env });
    const store = openStore(join(home, 'state.sqlite'));
    const slots = new ClaudeSlots({ backend, repository: SqliteClaudeSlotRepository.open(store.dbPath), stashDir: join(home, 'unclaimed'), now: () => NOW });
    const spent = credential('slot', NOW - 1);
    await slots.createSlot({ accountId: 'account-a', credential: spent, email: 'a@example.test', orgUuid: 'org-a', source: 'cswap-import' });
    await backend.set(paths.keychainService, 'fixture-user', spent);
    let successor: { release: () => Promise<void> } | undefined;
    try {
      const result = await refreshActiveLogin({
        slots, store, live: { backend, paths, account: 'fixture-user', home, env }, now: () => NOW, verdicts: new ProbeVerdictMemo(), env, by: 'qlb-cli',
        readLiveIdentity: () => ({ accountId: 'account-a', email: 'a@example.test', orgUuid: 'org-a' }),
        withConsumeLock: async (fn) => fn(),
        withSwitchLock: (fn) => withClaudeSwitchLock(fn, { home }),
        stashTimestamp: () => 'fixture-stash',
        postRefresh: async () => {
          successor = await takeOverSwitchLock(home);
          return { status: 200, body: JSON.stringify({ access_token: 'access-issued', refresh_token: 'refresh-issued', expires_in: 3600 }) };
        },
      }, { accountId: 'account-a', email: 'a@example.test', orgUuid: 'org-a', creds: spent, degraded: false });

      assert.equal(result.outcome, 'stashed');
      assert.equal((await slots.readSlot('account-a', { fresh: true })).credential, spent, 'no slot write after the takeover');
      assert.equal(await backend.get(paths.keychainService, 'fixture-user'), spent, 'no live write after the takeover');
      assert.ok(credentialLineage(result.outcome === 'stashed' ? result.working : null));
      assert.equal(existsSync(switchLockDir(home)), true);
    } finally {
      await successor?.release();
      store.close();
    }
  });

  it('a stash restore that loses the switch lock before its slot write leaves the slot and the stash as they were', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-restore-lock-'));
    const home = join(root, 'home');
    const backend = new MockKeychain();
    const slots = new ClaudeSlots({
      backend, repository: new InMemoryClaudeSlotRepository(), stashDir: join(root, 'unclaimed'), now: () => NOW,
      withSwitchLock: (fn) => withClaudeSwitchLock(fn, { home }),
    });
    const before = credential('before');
    await slots.createSlot({ accountId: 'account-a', credential: before, source: 'cswap-import' });
    await slots.stashUnclaimed('fixture-stash', credential('successor'), credentialLineage(before)!, 'account-a');
    let successor: { release: () => Promise<void> } | undefined;
    const get = backend.get.bind(backend);
    backend.get = async (service, account) => {
      if (successor === undefined && service.includes('fixture-stash') && existsSync(switchLockDir(home))) successor = await takeOverSwitchLock(home);
      return get(service, account);
    };

    await assert.rejects(slots.restoreUnclaimed('fixture-stash', 'account-a'), { name: 'ClaudeSwitchLockLost' });
    assert.equal((await slots.readSlot('account-a', { fresh: true })).credential, before);
    assert.equal(backend.listServices().some((service) => service.includes('fixture-stash')), true, 'the stash is kept');
    assert.equal(existsSync(switchLockDir(home)), true);
    await successor!.release();
  });

  it('a stash discard that loses the switch lock while proving the stash obsolete keeps the stash', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-discard-lock-'));
    const home = join(root, 'home');
    const backend = new MockKeychain();
    const store = openStore(join(root, 'state.sqlite'));
    const slots = new ClaudeSlots({
      backend, repository: SqliteClaudeSlotRepository.open(store.dbPath), stashDir: join(root, 'unclaimed'), now: () => NOW,
      withSwitchLock: (fn) => withClaudeSwitchLock(fn, { home }),
    });
    const held = credential('held');
    await slots.createSlot({ accountId: 'account-a', credential: held, source: 'cswap-import' });
    await slots.stashUnclaimed('fixture-stash', buildCredential('copy', { refreshToken: 'fixture-refresh-held' }), 'sha256:an-older-token', 'account-a');
    const lineageBefore = store.listLineageTransitions('anthropic', 'account-a').length;
    let successor: { release: () => Promise<void> } | undefined;
    const get = backend.get.bind(backend);
    backend.get = async (service, account) => {
      if (successor === undefined && service.includes('fixture-stash') && existsSync(switchLockDir(home))) successor = await takeOverSwitchLock(home);
      return get(service, account);
    };
    try {
      await assert.rejects(slots.discardUnclaimed('fixture-stash', 'account-a'), { name: 'ClaudeSwitchLockLost' });
      assert.equal(backend.listServices().some((service) => service.includes('fixture-stash')), true, 'the stash body is kept');
      assert.deepEqual((await listStashes(join(root, 'unclaimed'), 'anthropic')).map((entry) => entry.stashId), ['fixture-stash'], 'the index row is kept');
      assert.equal(store.listLineageTransitions('anthropic', 'account-a').length, lineageBefore, 'the discard mark rolled back');
      assert.equal(existsSync(switchLockDir(home)), true);
    } finally {
      await successor?.release();
      store.close();
    }
  });

  it('a rotated-backup resync that loses the switch lock leaves the slot and records no lineage', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-resync-lock-'));
    const env: NodeJS.ProcessEnv = { QLB_TEST_MODE: '1', HOME: home };
    const backend = new InMemoryCredentialBackend();
    const paths = claudePaths({ home, env });
    const store = openStore(join(home, 'state.sqlite'));
    const slots = new ClaudeSlots({ backend, repository: SqliteClaudeSlotRepository.open(store.dbPath), stashDir: join(home, 'unclaimed'), now: () => NOW });
    const before = credential('slot');
    await slots.createSlot({ accountId: 'account-a', credential: before, email: 'a@example.test', orgUuid: 'org-a', source: 'cswap-import' });
    const served = credential('external');
    await backend.set(paths.keychainService, 'fixture-user', served);
    const warnings: string[] = [];
    let successor: { release: () => Promise<void> } | undefined;
    const a1 = scratchCredentialLocks();
    try {
      await resyncRotatedBackup({
        slots, store, live: { backend, paths, account: 'fixture-user', home, env }, env, verdicts: new ProbeVerdictMemo(), now: () => NOW,
        readLiveIdentity: () => ({ accountId: 'account-a', email: 'a@example.test', orgUuid: 'org-a' }),
        getProfile: async () => ({ status: 200, body: JSON.stringify({ account: { uuid: 'account-a', email: 'a@example.test' }, organization: { uuid: 'org-a' } }) }),
        warn: (line) => warnings.push(line),
        withSwitchLock: (fn) => withClaudeSwitchLock(fn, { home }),
        withCredentialLocks: async (fn) => { successor = await takeOverSwitchLock(home); return a1(fn); },
      }, { accountId: 'account-a', email: 'a@example.test', orgUuid: 'org-a', creds: served, slot: await slots.readSlot('account-a', { fresh: true }) });

      assert.equal(successor !== undefined, true, 'the takeover ran under the switch lock');
      assert.equal((await slots.readSlot('account-a', { fresh: true })).credential, before, 'no slot write after the takeover');
      assert.equal(store.listLineageTransitions('anthropic', 'account-a').some((row) => row.to_fp === credentialLineage(served)), false);
      assert.deepEqual(warnings, ['Claude rotated backup resync failed']);
      assert.equal(existsSync(switchLockDir(home)), true);
    } finally {
      await successor?.release();
      store.close();
    }
  });

  it('a consume that loses the switch lock before adopting a stashed successor sends nothing and leaves the slot and the stash', async () => {
    const f = consumeFixture();
    const spent = credential('spent', NOW - 1);
    await f.slots.createSlot({ accountId: 'account-a', credential: spent, source: 'cswap-import' });
    await f.slots.stashUnclaimed('fixture-stash', credential('next'), credentialLineage(spent)!, 'account-a');
    let posts = 0;
    f.arm();
    try {
      const result = await consumeClaudeSlot({ ...f.deps, postRefresh: async () => { posts += 1; return { status: 500, body: '' }; } }, { accountId: 'account-a', snapshot: spent });
      assert.equal(f.tookOver(), true);
      assert.equal(result.kind, 'transient');
      assert.equal(posts, 0);
      assert.equal((await f.slots.readSlot('account-a', { fresh: true })).credential, spent, 'the stash was not adopted');
      assert.deepEqual(await f.stashIds(), ['fixture-stash']);
    } finally {
      await f.release();
    }
  });

  it('a consume answered invalid_grant that loses the switch lock before its strike leaves the slot alive and says so', async () => {
    const f = consumeFixture();
    const spent = credential('spent', NOW - 1);
    await f.slots.createSlot({ accountId: 'account-a', credential: spent, source: 'cswap-import' });
    try {
      const result = await consumeClaudeSlot({
        ...f.deps,
        postRefresh: async () => { f.arm(); return { status: 400, body: JSON.stringify({ error: 'invalid_grant' }) }; },
      }, { accountId: 'account-a', snapshot: spent });
      assert.equal(f.tookOver(), true);
      assert.equal(result.kind, 'dead');
      assert.equal(f.slots.getSlot('account-a')!.dead, false, 'no strike after the takeover');
      assert.match(f.warnings.join('\n'), /could not be marked dead/);
    } finally {
      await f.release();
    }
  });

  it('a stash rescue that loses the switch lock before adopting the identity stash leaves the slot and the stash', async () => {
    const f = consumeFixture();
    const spent = credential('spent', NOW - 1);
    await f.slots.createSlot({ accountId: 'account-a', credential: spent, source: 'cswap-import' });
    await f.slots.stashUnclaimed('fixture-stash', credential('identity'), undefined, 'account-a');
    let posts = 0;
    try {
      const result = await consumeClaudeSlotOrStash({
        ...f.deps,
        postRefresh: async () => { posts += 1; f.arm(); return { status: 400, body: JSON.stringify({ error: 'invalid_grant' }) }; },
        loginExpired: () => false,
        stashAdoption: async () => ({ kind: 'now', loginUnchanged: async () => true }),
        withCredentialLocks: scratchCredentialLocks(),
      }, { accountId: 'account-a', snapshot: spent });
      assert.equal(f.tookOver(), true);
      assert.equal(result.kind, 'transient');
      assert.equal(posts, 1);
      assert.equal((await f.slots.readSlot('account-a', { fresh: true })).credential, spent, 'the identity stash was not adopted');
      assert.deepEqual(await f.stashIds(), ['fixture-stash']);
    } finally {
      await f.release();
    }
  });

  it('a stash rescue whose lock is reclaimed during the re-read after adopting the identity stash records no spend hold and sends no second refresh', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-rescue-reread-lock-'));
    const home = join(root, 'home');
    const slots = new ClaudeSlots({ backend: new MockKeychain(), repository: new InMemoryClaudeSlotRepository(), stashDir: join(root, 'unclaimed'), now: () => NOW });
    const spent = credential('spent', NOW - 1);
    const identity = credential('identity', NOW - 1);
    await slots.createSlot({ accountId: 'account-a', credential: spent, source: 'cswap-import' });
    await slots.stashUnclaimed('fixture-stash', identity, undefined, 'account-a');
    let adopted = false;
    let successor: { release: () => Promise<void> } | undefined;
    const adoptIdentityStash = slots.adoptIdentityStash.bind(slots);
    slots.adoptIdentityStash = async (...args) => { await adoptIdentityStash(...args); adopted = true; };
    const readSlot = slots.readSlot.bind(slots);
    slots.readSlot = async (accountId, options) => {
      if (adopted && successor === undefined) successor = await takeOverSwitchLock(home);
      return readSlot(accountId, options);
    };
    let posts = 0;
    try {
      const result = await consumeClaudeSlotOrStash({
        slots, now: () => NOW, stashTimestamp: () => 'fixture-stash-issued',
        withConsumeLock: async (fn) => fn(),
        withSwitchLock: (fn) => withClaudeSwitchLock(fn, { home }),
        postRefresh: async () => {
          posts += 1;
          return posts === 1
            ? { status: 400, body: JSON.stringify({ error: 'invalid_grant' }) }
            : { status: 200, body: JSON.stringify({ access_token: 'access-issued', refresh_token: 'refresh-issued', expires_in: 3600 }) };
        },
        loginExpired: () => false,
        stashAdoption: async () => ({ kind: 'now', loginUnchanged: async () => true }),
        withCredentialLocks: scratchCredentialLocks(),
      }, { accountId: 'account-a', snapshot: spent });
      assert.equal(successor !== undefined, true, 'the takeover ran during the re-read under the rescue\'s switch lock');
      assert.equal(result.kind, 'transient');
      assert.equal(posts, 1, 'no refresh is sent after the lock is lost');
      assert.equal((await slots.beginSpend('account-a', credentialLineage(identity)!, NOW)).kind, 'recorded', 'no spend hold was recorded under the lost lock');
      assert.equal(existsSync(switchLockDir(home)), true);
    } finally {
      await successor?.release();
    }
  });

  it('an active-login refresh that loses the switch lock during a POST the server answers with the same refresh token leaves no spend hold', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-refresh-hold-lock-'));
    const env: NodeJS.ProcessEnv = { QLB_TEST_MODE: '1', HOME: home };
    const backend = new InMemoryCredentialBackend();
    const paths = claudePaths({ home, env });
    const store = openStore(join(home, 'state.sqlite'));
    const slots = new ClaudeSlots({ backend, repository: SqliteClaudeSlotRepository.open(store.dbPath), stashDir: join(home, 'unclaimed'), now: () => NOW });
    const spent = credential('slot', NOW - 1);
    await slots.createSlot({ accountId: 'account-a', credential: spent, email: 'a@example.test', orgUuid: 'org-a', source: 'cswap-import' });
    await backend.set(paths.keychainService, 'fixture-user', spent);
    let successor: { release: () => Promise<void> } | undefined;
    try {
      await refreshActiveLogin({
        slots, store, live: { backend, paths, account: 'fixture-user', home, env }, now: () => NOW, verdicts: new ProbeVerdictMemo(), env, by: 'qlb-cli',
        readLiveIdentity: () => ({ accountId: 'account-a', email: 'a@example.test', orgUuid: 'org-a' }),
        withConsumeLock: async (fn) => fn(),
        withSwitchLock: (fn) => withClaudeSwitchLock(fn, { home }),
        stashTimestamp: () => 'fixture-stash',
        postRefresh: async () => {
          successor = await takeOverSwitchLock(home);
          return { status: 200, body: JSON.stringify({ access_token: 'access-kept', expires_in: 3600 }) };
        },
      }, { accountId: 'account-a', email: 'a@example.test', orgUuid: 'org-a', creds: spent, degraded: false });

      assert.equal(successor !== undefined, true);
      assert.equal((await slots.beginSpend('account-a', credentialLineage(spent)!, NOW)).kind, 'recorded', 'the definite answer released the spend hold');
    } finally {
      await successor?.release();
      store.close();
    }
  });

  it('a stash discard that loses the switch lock after deleting the body reports a partial discard', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-discard-partial-lock-'));
    const home = join(root, 'home');
    const backend = new MockKeychain();
    const store = openStore(join(root, 'state.sqlite'));
    const slots = new ClaudeSlots({
      backend, repository: SqliteClaudeSlotRepository.open(store.dbPath), stashDir: join(root, 'unclaimed'), now: () => NOW,
      withSwitchLock: (fn) => withClaudeSwitchLock(fn, { home }),
    });
    await slots.createSlot({ accountId: 'account-a', credential: credential('held'), source: 'cswap-import' });
    await slots.stashUnclaimed('fixture-stash', buildCredential('copy', { refreshToken: 'fixture-refresh-held' }), 'sha256:an-older-token', 'account-a');
    let successor: { release: () => Promise<void> } | undefined;
    const remove = backend.delete.bind(backend);
    backend.delete = async (service, account) => {
      await remove(service, account);
      if (successor === undefined && service.includes('fixture-stash')) successor = await takeOverSwitchLock(home);
    };
    try {
      await assert.rejects(slots.discardUnclaimed('fixture-stash', 'account-a'), { name: 'ClaudeSwitchLockLost', wrote: true });
      assert.deepEqual((await listStashes(join(root, 'unclaimed'), 'anthropic')).map((entry) => entry.stashId), ['fixture-stash'], 'the index row is kept');
    } finally {
      await successor?.release();
      store.close();
    }
  });
});

describe('Claude Code takes over an A1 lock while QLB holds it (SAN-370)', () => {
  for (const lock of ['oauthRefreshLockDir', 'credentialsLockDir'] as const) {
    it(`an active-login refresh whose ${lock} Claude Code takes over before the POST sends nothing, holds no spend and leaves Claude Code its lock`, async () => {
      const home = mkdtempSync(join(tmpdir(), 'qlb-a1-refresh-'));
      const env: NodeJS.ProcessEnv = { QLB_TEST_MODE: '1', HOME: home };
      const backend = new InMemoryCredentialBackend();
      const paths = claudePaths({ home, env });
      const lockDir = claudeLockPaths({ configDir: paths.configHome, env })[lock];
      const store = openStore(join(home, 'state.sqlite'));
      const slots = new ClaudeSlots({ backend, repository: SqliteClaudeSlotRepository.open(store.dbPath), stashDir: join(home, 'unclaimed'), now: () => NOW });
      const spent = credential('slot', NOW - 1);
      await slots.createSlot({ accountId: 'account-a', credential: spent, email: 'a@example.test', orgUuid: 'org-a', source: 'cswap-import' });
      await backend.set(paths.keychainService, 'fixture-user', spent);
      let claudeMtime: bigint | undefined;
      let switchLockHeld = false;
      const beginSpend = slots.beginSpend.bind(slots);
      slots.beginSpend = async (...args) => {
        const started = await beginSpend(...args);
        if (claudeMtime === undefined) {
          switchLockHeld = existsSync(switchLockDir(home));
          claudeMtime = claudeCodeTakesOver(lockDir);
        }
        return started;
      };
      let posts = 0;
      try {
        const result = await refreshActiveLogin({
          slots, store, live: { backend, paths, account: 'fixture-user', home, env }, now: () => NOW, verdicts: new ProbeVerdictMemo(), env, by: 'qlb-cli',
          readLiveIdentity: () => ({ accountId: 'account-a', email: 'a@example.test', orgUuid: 'org-a' }),
          withConsumeLock: async (fn) => fn(),
          withSwitchLock: (fn) => withClaudeSwitchLock(fn, { home }),
          stashTimestamp: () => 'fixture-stash',
          postRefresh: async () => {
            posts += 1;
            return { status: 200, body: JSON.stringify({ access_token: 'access-issued', refresh_token: 'refresh-issued', expires_in: 3600 }) };
          },
        }, { accountId: 'account-a', email: 'a@example.test', orgUuid: 'org-a', creds: spent, degraded: false });

        assert.deepEqual({ outcome: result.outcome, reason: result.outcome === 'refused' ? result.reason : undefined }, { outcome: 'refused', reason: 'claude-lock-lost' });
        assert.equal(posts, 0, 'no refresh POST after the takeover');
        assert.equal(switchLockHeld, true, 'QLB\'s switch lock was held throughout');
        assert.equal((await slots.readSlot('account-a', { fresh: true })).credential, spent);
        assert.equal(await backend.get(paths.keychainService, 'fixture-user'), spent);
        assert.equal(statSync(lockDir, { bigint: true }).mtimeNs, claudeMtime, 'QLB neither refreshed nor removed Claude Code\'s lock');
        assert.equal((await beginSpend('account-a', credentialLineage(spent)!, NOW)).kind, 'recorded', 'the unsent spend hold was released');
      } finally {
        store.close();
      }
    });

    it(`an active-login refresh whose ${lock} Claude Code takes over during the live Keychain write leaves .credentials.json to Claude Code`, async () => {
      const home = mkdtempSync(join(tmpdir(), 'qlb-a1-live-'));
      const env: NodeJS.ProcessEnv = { QLB_TEST_MODE: '1', HOME: home };
      const paths = claudePaths({ home, env });
      const lockDir = claudeLockPaths({ configDir: paths.configHome, env })[lock];
      let claudeMtime: bigint | undefined;
      let armed = false;
      const backend = new InMemoryCredentialBackend();
      const setSync = backend.setSync.bind(backend);
      backend.setSync = (service, account, value) => {
        setSync(service, account, value);
        if (armed && service === paths.keychainService) {
          armed = false;
          claudeMtime = claudeCodeTakesOver(lockDir);
        }
      };
      const store = openStore(join(home, 'state.sqlite'));
      const slots = new ClaudeSlots({ backend, repository: SqliteClaudeSlotRepository.open(store.dbPath), stashDir: join(home, 'unclaimed'), now: () => NOW });
      const spent = credential('slot', NOW - 1);
      await slots.createSlot({ accountId: 'account-a', credential: spent, email: 'a@example.test', orgUuid: 'org-a', source: 'cswap-import' });
      await backend.set(paths.keychainService, 'fixture-user', spent);
      mkdirSync(paths.configHome, { recursive: true });
      writeFileSync(paths.credentialsPath, spent);
      try {
        const result = await refreshActiveLogin({
          slots, store, live: { backend, paths, account: 'fixture-user', home, env }, now: () => NOW, verdicts: new ProbeVerdictMemo(), env, by: 'qlb-cli',
          readLiveIdentity: () => ({ accountId: 'account-a', email: 'a@example.test', orgUuid: 'org-a' }),
          withConsumeLock: async (fn) => fn(),
          withSwitchLock: (fn) => withClaudeSwitchLock(fn, { home }),
          stashTimestamp: () => 'fixture-stash',
          postRefresh: async () => {
            armed = true;
            return { status: 200, body: JSON.stringify({ access_token: 'access-issued', refresh_token: 'refresh-issued', expires_in: 3600 }) };
          },
        }, { accountId: 'account-a', email: 'a@example.test', orgUuid: 'org-a', creds: spent, degraded: false });

        assert.equal(claudeMtime !== undefined, true, 'Claude Code took the lock over during the live write');
        assert.equal(result.outcome, 'posted-live-unwritten');
        assert.equal(readFileSync(paths.credentialsPath, 'utf8'), spent, 'no live-login file write after the takeover');
        assert.equal(statSync(lockDir, { bigint: true }).mtimeNs, claudeMtime, 'QLB neither refreshed nor removed Claude Code\'s lock');
      } finally {
        store.close();
      }
    });

    it(`a switch whose ${lock} Claude Code takes over before the live write leaves the live login, rolls back with claude-lock-lost and leaves Claude Code its lock`, async () => {
      const subject = await switchFixture();
      const lockDir = claudeLockPaths({ configDir: subject.paths.configHome, env: subject.deps.env })[lock];
      let claudeMtime: bigint | undefined;
      let switchLockHeld = false;
      subject.deps.hooks = {
        beforeStep7: () => {
          switchLockHeld = existsSync(switchLockDir(subject.home));
          claudeMtime = claudeCodeTakesOver(lockDir);
        },
      };

      const result = await switchClaude(subject.deps, { to: 'account-b', trigger: 'manual' });

      assert.deepEqual({ outcome: result.outcome, error: result.error, exitCode: result.exitCode }, { outcome: 'rolled-back', error: 'claude-lock-lost', exitCode: 1 });
      assert.equal(switchLockHeld, true, 'QLB\'s switch lock was held throughout');
      assert.equal(await subject.live(), subject.outgoing, 'no live write after the takeover');
      assert.equal(subject.configAccount(), 'account-a');
      assert.deepEqual({ active: subject.active, committed: subject.committed }, { active: 'account-a', committed: false });
      assert.equal(existsSync(subject.journalPath), false, 'nothing landed, so the rollback closed its journal');
      assert.equal(statSync(lockDir, { bigint: true }).mtimeNs, claudeMtime, 'QLB neither refreshed nor removed Claude Code\'s lock');
    });

    it(`a stash rescue whose ${lock} Claude Code takes over before its POST sends nothing, holds no spend and leaves Claude Code its lock`, async () => {
      const root = mkdtempSync(join(tmpdir(), 'qlb-a1-rescue-'));
      const home = join(root, 'home');
      const configHome = join(home, '.claude');
      mkdirSync(configHome, { recursive: true });
      const lockDir = claudeLockPaths({ configDir: configHome, env: {} })[lock];
      const slots = new ClaudeSlots({ backend: new MockKeychain(), repository: new InMemoryClaudeSlotRepository(), stashDir: join(root, 'unclaimed'), now: () => NOW });
      const spent = credential('spent', NOW - 1);
      const identity = credential('identity', NOW - 1);
      await slots.createSlot({ accountId: 'account-a', credential: spent, source: 'cswap-import' });
      await slots.stashUnclaimed('fixture-stash', identity, undefined, 'account-a');
      let claudeMtime: bigint | undefined;
      let spends = 0;
      const beginSpend = slots.beginSpend.bind(slots);
      slots.beginSpend = async (...args) => {
        const started = await beginSpend(...args);
        spends += 1;
        if (spends === 2) claudeMtime = claudeCodeTakesOver(lockDir);
        return started;
      };
      let posts = 0;

      const result = await consumeClaudeSlotOrStash({
        slots, now: () => NOW, stashTimestamp: () => 'fixture-stash-issued',
        withConsumeLock: async (fn) => fn(),
        withSwitchLock: (fn) => withClaudeSwitchLock(fn, { home }),
        withCredentialLocks: (fn) => withClaudeCredentialLocks({ configDir: configHome, env: {} }, fn),
        postRefresh: async () => {
          posts += 1;
          return { status: 400, body: JSON.stringify({ error: 'invalid_grant' }) };
        },
        loginExpired: () => false,
        stashAdoption: async () => ({ kind: 'now', loginUnchanged: async () => true }),
      }, { accountId: 'account-a', snapshot: spent });

      assert.equal(spends, 2, 'the rescue reached its spend hold under the credential locks');
      assert.equal(posts, 1, 'only the first, unlocked spend was sent');
      assert.equal(result.kind, 'claude-lock-lost');
      assert.equal(statSync(lockDir, { bigint: true }).mtimeNs, claudeMtime, 'QLB neither refreshed nor removed Claude Code\'s lock');
      assert.equal((await beginSpend('account-a', credentialLineage(identity)!, NOW)).kind, 'recorded', 'the unsent spend hold was released');
    });
  }

  it('an active-login refresh whose credential-lock handle is not a live holding sends nothing', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-a1-handle-'));
    const env: NodeJS.ProcessEnv = { QLB_TEST_MODE: '1', HOME: home };
    const backend = new InMemoryCredentialBackend();
    const paths = claudePaths({ home, env });
    const store = openStore(join(home, 'state.sqlite'));
    const slots = new ClaudeSlots({ backend, repository: SqliteClaudeSlotRepository.open(store.dbPath), stashDir: join(home, 'unclaimed'), now: () => NOW });
    const spent = credential('slot', NOW - 1);
    await slots.createSlot({ accountId: 'account-a', credential: spent, email: 'a@example.test', orgUuid: 'org-a', source: 'cswap-import' });
    await backend.set(paths.keychainService, 'fixture-user', spent);
    let posts = 0;
    try {
      const result = await refreshActiveLogin({
        slots, store, live: { backend, paths, account: 'fixture-user', home, env }, now: () => NOW, verdicts: new ProbeVerdictMemo(), env, by: 'qlb-cli',
        readLiveIdentity: () => ({ accountId: 'account-a', email: 'a@example.test', orgUuid: 'org-a' }),
        withConsumeLock: async (fn) => fn(),
        withSwitchLock: (fn) => withClaudeSwitchLock(fn, { home }),
        withCredentialLocks: async (fn) => fn({} as never),
        postRefresh: async () => { posts += 1; return { status: 500, body: '' }; },
      }, { accountId: 'account-a', email: 'a@example.test', orgUuid: 'org-a', creds: spent, degraded: false });

      assert.deepEqual({ outcome: result.outcome, reason: result.outcome === 'refused' ? result.reason : undefined }, { outcome: 'refused', reason: 'claude-lock-lost' });
      assert.equal(posts, 0);
    } finally {
      store.close();
    }
  });

  for (const [name, handle] of [['a handle cc-locks never issued', {}], ['no handle', undefined]] as const) {
    it(`a stash rescue given ${name} under Claude Code's credential locks sends no second refresh`, async () => {
      const root = mkdtempSync(join(tmpdir(), 'qlb-a1-rescue-handle-'));
      const slots = new ClaudeSlots({ backend: new MockKeychain(), repository: new InMemoryClaudeSlotRepository(), stashDir: join(root, 'unclaimed'), now: () => NOW });
      const spent = credential('spent', NOW - 1);
      await slots.createSlot({ accountId: 'account-a', credential: spent, source: 'cswap-import' });
      await slots.stashUnclaimed('fixture-stash', credential('identity', NOW - 1), undefined, 'account-a');
      const a1 = scratchCredentialLocks();
      let posts = 0;
      const result = await consumeClaudeSlotOrStash({
        slots, now: () => NOW, stashTimestamp: () => 'fixture-stash-issued',
        withConsumeLock: async (fn) => fn(),
        withSwitchLock: (fn) => withClaudeSwitchLock(fn, { home: join(root, 'home') }),
        postRefresh: async () => {
          posts += 1;
          return posts === 1
            ? { status: 400, body: JSON.stringify({ error: 'invalid_grant' }) }
            : { status: 200, body: JSON.stringify({ access_token: 'access-issued', refresh_token: 'refresh-issued', expires_in: 3600 }) };
        },
        loginExpired: () => false,
        stashAdoption: async () => ({ kind: 'now', loginUnchanged: async () => true }),
        withCredentialLocks: (fn) => a1(() => fn(handle as never)),
      }, { accountId: 'account-a', snapshot: spent });

      assert.equal(result.kind, 'claude-lock-lost');
      assert.equal(posts, 1, 'only the first, unlocked refresh was sent');
    });
  }
});

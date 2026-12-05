import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it } from 'node:test';

import { claudePaths } from '../src/cc-paths';
import { claudeLockPaths, withClaudeCredentialLocks, TAKEOVER_SUFFIX, type LockClock } from '../src/cc-locks';
import { ClaudeSlots, InMemoryClaudeSlotRepository } from '../src/cc-slots';
import { switchClaude, type ClaudeSwitchDeps } from '../src/cc-switch';
import { MockKeychain } from '../src/keychain';
import { openStore } from '../src/store';
import { credential as buildCredential, twoSlotFixture } from '../test-support/claude-fixtures';
import { recordTimerWaits } from '../test-support/timer-waits';

const SLOT_NOW = 1_000_000;
const ACCOUNT = 'fixture-user';

const credential = (tag: string): string => buildCredential(tag, {
  accessToken: `fixture-access-${tag}`,
  refreshToken: `fixture-refresh-${tag}`,
  expiresAt: Date.now() + 60 * 60_000,
});

function fingerprint(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

async function switchFixture() {
  const root = mkdtempSync(join(tmpdir(), 'qlb-cc-switch-locks-'));
  const home = join(root, 'home');
  const qlbHome = join(root, 'qlb');
  const configHome = join(root, 'claude-config');
  const env = { QLB_TEST_MODE: '1', HOME: home, QLB_HOME: qlbHome, CLAUDE_CONFIG_DIR: configHome };
  const paths = claudePaths({ home, env });
  mkdirSync(home, { recursive: true });
  mkdirSync(qlbHome, { recursive: true });
  mkdirSync(paths.configHome, { recursive: true });
  const backend = new MockKeychain();
  const slots = new ClaudeSlots({
    backend,
    repository: new InMemoryClaudeSlotRepository(),
    stashDir: join(root, 'unclaimed'),
    now: () => SLOT_NOW,
  });
  const outgoing = credential('a');
  const [first, second] = twoSlotFixture(outgoing, credential('b'));
  await slots.createSlot(first);
  await slots.createSlot(second);
  await backend.set(paths.keychainService, ACCOUNT, outgoing);
  writeFileSync(paths.globalConfigPath, JSON.stringify({ oauthAccount: { accountUuid: 'account-a' }, retained: 'yes' }));

  const store = openStore(join(root, 'qlb.db'));
  const db = (store as unknown as { db: { prepare: (sql: string) => { run: () => void } } }).db;
  db.prepare(`INSERT INTO claude_slots (account_id, slot_num, config_json, added_at)
    VALUES ('account-a', 1, '{}', 1), ('account-b', 2, '{}', 1)`).run();
  store.setActiveLogin('anthropic', 'account-a', 'manual', Date.now());

  const deps: ClaudeSwitchDeps = {
    store,
    slots,
    live: { backend, paths, account: ACCOUNT },
    readConfig: (path) => JSON.parse(readFileSync(path, 'utf8')),
    resolveProfile: async () => null,
    consume: {
      postRefresh: async () => ({ status: 500, body: '' }),
      withConsumeLock: async (fn) => fn(),
      withSwitchLock: async (fn) => fn(),
    },
    env,
    home,
    now: Date.now,
    by: 'qlb-cli',
    attempt: 'lock-fixture-attempt',
    journalDir: join(root, 'journal'),
    journalOwner: { pid: process.pid, lstart: 'fixture' },
  };

  return { root, env, paths, lockPaths: claudeLockPaths({ configDir: paths.configHome, env }), backend, store, deps };
}

/**
 * A lock clock that counts only the waiting a lock asks for: each sleep is real and adds its
 * length to `now()`. A starved event loop slows the test but never moves this clock.
 */
function waitClock(): LockClock {
  let waited = 0;
  return {
    now: () => waited,
    sleep: async (ms) => {
      waited += ms;
      await new Promise((resolve) => setTimeout(resolve, ms));
    },
  };
}

function stale(path: string, ageMs: number): void {
  mkdirSync(path, { recursive: true });
  const timestamp = new Date(Date.now() - ageMs);
  utimesSync(path, timestamp, timestamp);
}

function switchLogRows(store: ReturnType<typeof openStore>): Array<{ outcome: string; detail: string | null }> {
  const db = (store as unknown as { db: { prepare: (sql: string) => { all: () => Array<{ outcome: string; detail: string | null }> } } }).db;
  return db.prepare('SELECT outcome, detail FROM switch_log ORDER BY id').all();
}

describe('Claude switch credential lock timing (K5-7 / AC3)', () => {
  it('X4: a credential lock aged 30 s refuses between 8 s and 20 s with nothing written', { timeout: 60_000 }, async () => {
    const subject = await switchFixture();
    try {
      stale(subject.lockPaths.oauthRefreshLockDir, 30_000);
      const liveBefore = fingerprint(await subject.backend.get(subject.paths.keychainService, ACCOUNT));
      const configBefore = fingerprint(readFileSync(subject.paths.globalConfigPath, 'utf8'));
      const clock = waitClock();
      subject.deps.locks = { credential: (options, fn) => withClaudeCredentialLocks({ ...options, clock }, fn) };
      const result = await switchClaude(subject.deps, { to: 'account-b', trigger: 'manual' });
      const elapsed = clock.now();

      assert.deepEqual({ outcome: result.outcome, reason: result.reason, exitCode: result.exitCode }, { outcome: 'refused', reason: 'lock-timeout', exitCode: 3 });
      assert.ok(elapsed >= 8_000 && elapsed <= 20_000, `credential-lock wait was ${elapsed.toFixed(0)}ms, expected 8–20 s`);
      assert.equal(fingerprint(await subject.backend.get(subject.paths.keychainService, ACCOUNT)), liveBefore);
      assert.equal(fingerprint(readFileSync(subject.paths.globalConfigPath, 'utf8')), configBefore);
      assert.equal(existsSync(join(subject.deps.journalDir!, 'switch-anthropic.json')), false);
      assert.deepEqual(switchLogRows(subject.store).map(({ outcome, detail }) => ({ outcome, detail })), [{ outcome: 'refused', detail: 'lock-timeout' }]);
    } finally {
      subject.store.close();
      rmSync(subject.root, { recursive: true, force: true });
    }
  });

  it('X5: a credential lock aged 61 s is taken over in under 2 s and the switch commits ok', { timeout: 60_000 }, async () => {
    const subject = await switchFixture();
    try {
      stale(subject.lockPaths.oauthRefreshLockDir, 61_000);
      const waits = recordTimerWaits();
      let result;
      try {
        result = await switchClaude(subject.deps, { to: 'account-b', trigger: 'manual' });
      } finally {
        waits.restore();
      }
      const waited = waits.waitedMs();

      assert.equal(result.outcome, 'ok');
      assert.ok(waited < 2_000, `stale credential-lock takeover waited ${waited}ms, expected under 2 s`);
      assert.equal(existsSync(`${subject.lockPaths.oauthRefreshLockDir}${TAKEOVER_SUFFIX}`), false);
    } finally {
      subject.store.close();
      rmSync(subject.root, { recursive: true, force: true });
    }
  });

  // Sidecar mutual exclusion is covered by test/cc-locks.test.ts: `serializes two waiters taking over one stale lock`.
  it('X5b: stale re-check lets two contenders deterministically take over one stale .oauth_refresh.lock once, then both acquire', { timeout: 30_000 }, async (t) => {
    const subject = await switchFixture();
    const fsPromises = require('node:fs/promises') as Record<string, (...args: any[]) => Promise<any>>;
    let switchRun!: ReturnType<typeof switchClaude>;
    let waiterRun!: ReturnType<typeof withClaudeCredentialLocks>;
    const originalMkdir = fsPromises.mkdir;
    const originalRmdir = fsPromises.rmdir;
    const originalStat = fsPromises.stat;
    const contender = new AsyncLocalStorage<'switch' | 'waiter'>();
    let releaseBothStaleStats!: () => void;
    const bothStaleStats = new Promise<void>((resolve) => { releaseBothStaleStats = resolve; });
    let releaseWaiterAfterRetake!: () => void;
    const waiterAfterRetake = new Promise<void>((resolve) => { releaseWaiterAfterRetake = resolve; });
    let releaseSwitch!: () => void;
    const switchReleased = new Promise<void>((resolve) => { releaseSwitch = resolve; });
    let releaseSwitchEntered!: () => void;
    const switchEntered = new Promise<void>((resolve) => { releaseSwitchEntered = resolve; });
    let staleStats = 0;
    let staleLockRemovals = 0;
    let inside = 0;
    let mostInside = 0;
    let waiterAcquired = false;
    let switchAcquired = false;
    const switchWaits = recordTimerWaits(() => contender.getStore() === 'switch');
    t.after(async () => {
      switchWaits.restore();
      releaseSwitch?.();
      releaseWaiterAfterRetake?.();
      releaseBothStaleStats?.();
      releaseSwitchEntered?.();
      let settleTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled([switchRun, waiterRun]),
          new Promise<void>((resolve) => { settleTimer = setTimeout(resolve, 5_000); }),
        ]);
      } finally {
        clearTimeout(settleTimer);
      }
      fsPromises.mkdir = originalMkdir;
      fsPromises.rmdir = originalRmdir;
      fsPromises.stat = originalStat;
      subject.store.close();
      rmSync(subject.root, { recursive: true, force: true });
    });
    try {
      stale(subject.lockPaths.oauthRefreshLockDir, 61_000);
      subject.deps.hooks = {
        afterStep4: async () => {
          switchAcquired = true;
          inside += 1;
          mostInside = Math.max(mostInside, inside);
          releaseSwitchEntered();
          await switchReleased;
          inside -= 1;
        },
      };
      fsPromises.stat = async (...args: any[]) => {
        const path = String(args[0]);
        const who = contender.getStore();
        const result = await originalStat(...args);
        if (path === subject.lockPaths.oauthRefreshLockDir && who && staleStats < 2) {
          staleStats += 1;
          if (staleStats === 2) releaseBothStaleStats();
          await bothStaleStats;
          if (who === 'waiter') await waiterAfterRetake;
        }
        return result;
      };
      fsPromises.mkdir = async (...args: any[]) => {
        const result = await originalMkdir(...args);
        if (String(args[0]) === subject.lockPaths.oauthRefreshLockDir && contender.getStore() === 'switch' && staleStats === 2) {
          releaseWaiterAfterRetake();
        }
        return result;
      };
      fsPromises.rmdir = async (...args: any[]) => {
        if (String(args[0]) === subject.lockPaths.oauthRefreshLockDir && switchAcquired === false) staleLockRemovals += 1;
        return originalRmdir(...args);
      };

      switchRun = contender.run('switch', () => switchClaude(subject.deps, { to: 'account-b', trigger: 'manual' }));
      waiterRun = contender.run('waiter', () => withClaudeCredentialLocks(
        { configDir: subject.paths.configHome, env: subject.env, clock: waitClock() },
        async () => {
          waiterAcquired = true;
          inside += 1;
          mostInside = Math.max(mostInside, inside);
          inside -= 1;
        },
      ));
      switchRun.then(releaseWaiterAfterRetake, releaseWaiterAfterRetake);
      await Promise.race([switchEntered, switchRun.then(
        (r) => { throw new Error('switch settled before step 4: ' + r.outcome + '/' + r.reason); },
        () => { throw new Error('switch settled before step 4: rejected'); },
      ), waiterRun.then(
        () => { throw new Error('waiter settled before switch reached step 4'); },
        () => { throw new Error('waiter settled before switch reached step 4: rejected'); },
      )]);
      const waited = switchWaits.waitedMs();

      assert.equal(staleStats, 2, 'both contenders must observe the stale lock before takeover');
      assert.equal(staleLockRemovals, 1, 'exactly one stale lock removal is allowed');
      assert.equal(switchAcquired, true);
      assert.ok(waited < 2_000, `stale credential-lock takeover waited ${waited}ms, expected under 2 s`);
      releaseSwitch();
      const [result] = await Promise.all([switchRun, waiterRun]);
      assert.equal(result.outcome, 'ok');
      assert.equal(waiterAcquired, true);
      assert.equal(mostInside, 1, 'the switch and waiter must never hold the credential locks at the same time');
      assert.equal(existsSync(`${subject.lockPaths.oauthRefreshLockDir}${TAKEOVER_SUFFIX}`), false);
    } finally {
      releaseSwitch?.();
      releaseWaiterAfterRetake?.();
      releaseBothStaleStats?.();
      releaseSwitchEntered?.();
    }
  });

  it('X5b: stale re-check reclaims a .takeover dir aged 5.001 s in under 2 s by the stale-lock switch', { timeout: 60_000 }, async () => {
    const subject = await switchFixture();
    try {
      stale(subject.lockPaths.oauthRefreshLockDir, 61_000);
      stale(`${subject.lockPaths.oauthRefreshLockDir}${TAKEOVER_SUFFIX}`, 5_001);
      const waits = recordTimerWaits();
      let result;
      try {
        result = await switchClaude(subject.deps, { to: 'account-b', trigger: 'manual' });
      } finally {
        waits.restore();
      }
      const waited = waits.waitedMs();

      assert.equal(result.outcome, 'ok');
      assert.ok(waited < 2_000, `stale takeover-dir reclaim waited ${waited}ms, expected under 2 s`);
      assert.equal(existsSync(`${subject.lockPaths.oauthRefreshLockDir}${TAKEOVER_SUFFIX}`), false);
    } finally {
      subject.store.close();
      rmSync(subject.root, { recursive: true, force: true });
    }
  });
});

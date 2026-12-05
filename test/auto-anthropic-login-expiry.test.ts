import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { runAuto } from '../src/auto';
import { anthropicTick, type AnthropicTickResult } from '../src/auto/anthropic';
import { readAnthropicStoreSnapshots } from '../src/anthropic-usage-view';
import { claudePaths } from '../src/cc-paths';
import { switchClaude } from '../src/cc-switch';
import { makeProductionSwitchDeps } from '../src/commands/switch-anthropic';
import { defaultConfig } from '../src/config';
import { platformKeychain } from '../src/keychain';
import { macosKeychainAccountName } from '../src/keychain-allowlist';
import { openStore, openStoreConnection } from '../src/store';
import { DEFAULT_WHY_MODEL, explainWhy } from '../src/why';
import { credential } from '../test-support/claude-fixtures';

const NOW = 1_700_000_000_000;
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const ACTIVE = 'expiry-active';
const RELOGIN = /log in to Claude Code as that account, then qlb claude add --replace /;

interface SlotSpec {
  accountId: string;
  /** refreshTokenExpiresAt relative to NOW; undefined leaves it unreported. */
  loginExpiresIn?: number;
  usedPct: number;
  /** A `post` lineage row at NOW + this offset. */
  refreshedAt?: number;
}

async function fixture(specs: SlotSpec[]) {
  const home = mkdtempSync(join(tmpdir(), 'qlb-login-expiry-'));
  const env = { QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home, USER: macosKeychainAccountName() };
  const dbPath = join(home, 'qlb.db');
  const paths = claudePaths({ home, env });
  const liveItem = [paths.keychainService, macosKeychainAccountName(env)] as const;
  const context = { env, home, config: { ...defaultConfig(home), dbPath } } as never;
  const store = openStore(dbPath);
  const posted: string[] = [];
  const warnings: string[] = [];
  const fetchFn = async (url: string) => {
    if (new URL(url).pathname.endsWith('/oauth/token')) posted.push(url);
    return { status: 500, headers: new Headers(), text: async () => '{}' };
  };
  let attempt = 0;
  const resources = await makeProductionSwitchDeps({ processLstart: async () => '', now: () => NOW, fetchFn, randomUUID: () => `attempt-${++attempt}` }, context, store, (message) => { warnings.push(message); });
  const { slots } = resources.deps;
  const blobs = new Map<string, string>();
  for (const spec of specs) {
    const blob = credential(spec.accountId, {
      expiresAt: NOW + 2 * HOUR,
      ...(spec.loginExpiresIn === undefined ? {} : { extra: { refreshTokenExpiresAt: NOW + spec.loginExpiresIn } }),
    });
    blobs.set(spec.accountId, blob);
    const oauthAccount = { accountUuid: spec.accountId, emailAddress: `${spec.accountId}@example.test`, organizationUuid: `org-${spec.accountId}` };
    await slots.createSlot({ accountId: spec.accountId, credential: blob, email: oauthAccount.emailAddress, orgUuid: oauthAccount.organizationUuid, configJson: JSON.stringify({ oauthAccount }), source: 'fixture' });
    if (spec.accountId === ACTIVE) {
      mkdirSync(paths.configHome, { recursive: true });
      writeFileSync(paths.globalConfigPath, JSON.stringify({ oauthAccount }));
    }
    store.upsertSnapshot(spec.accountId, '5h', { usedPct: spec.usedPct, fetchedAt: NOW, source: 'provider-poll', confidence: 'authoritative' });
    if (spec.refreshedAt !== undefined) {
      const db = openStoreConnection(dbPath);
      try {
        db.prepare(`INSERT INTO lineage_log (ts, provider, account_id, from_fp, to_fp, cause, by, evidence)
          VALUES (?, 'anthropic', ?, NULL, 'fixture-fp', 'post', 'fixture', 'post')`).run(NOW + spec.refreshedAt, spec.accountId);
      } finally { db.close(); }
    }
  }
  store.setActiveLogin('anthropic', ACTIVE, 'fixture', NOW);
  await platformKeychain.set(...liveItem, blobs.get(ACTIVE)!);
  return {
    dbPath, store, slots, posted, warnings,
    dryRunCli: async () => {
      const lines: string[] = [];
      const result = await runAuto({ dryRun: true }, {
        env, home, config: { ...defaultConfig(home), dbPath }, now: () => NOW,
        assertAdmitted: () => ({ ok: true }), log: (line: string) => { lines.push(line); },
      });
      return { decision: result.decisions[0], lines };
    },
    tick: (dryRun = true): Promise<AnthropicTickResult> => anthropicTick({ store, slots, now: () => NOW, dryRun }),
    switchTo: (to: string) => switchClaude({ ...resources.deps, afterSwitch: undefined }, { to, trigger: 'manual' }),
    async close() {
      for (const spec of specs) await slots.deleteSlot(spec.accountId).catch(() => undefined);
      await platformKeychain.delete(...liveItem).catch(() => undefined);
      resources.close?.();
      store.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

async function withFixture<T>(specs: SlotSpec[], run: (subject: Awaited<ReturnType<typeof fixture>>) => Promise<T>): Promise<T> {
  const subject = await fixture(specs);
  try { return await run(subject); } finally { await subject.close(); }
}

const exhaustedActive: SlotSpec = { accountId: ACTIVE, usedPct: 100 };
const target = (decision: AnthropicTickResult['decision']) => decision.kind === 'switch' ? decision.targetId : `${decision.kind}:${'reason' in decision ? decision.reason : ''}`;

describe('qlb auto and an inactive Claude login whose stored date has passed', () => {
  it('switches to the healthy account, not the expired one that has more room', async () => {
    await withFixture([
      exhaustedActive,
      { accountId: 'expiry-expired', loginExpiresIn: -6 * HOUR, usedPct: 0 },
      { accountId: 'expiry-healthy', loginExpiresIn: 30 * DAY, usedPct: 20 },
    ], async ({ tick }) => {
      const result = await tick();
      assert.equal(target(result.decision), 'expiry-healthy');
      assert.deepEqual(result.loginExpired?.map((item) => item.accountId), ['expiry-expired']);
    });
  });

  it('stays put and names the expired login and the re-login step when it is the only candidate', async () => {
    await withFixture([
      exhaustedActive,
      { accountId: 'expiry-expired', loginExpiresIn: -6 * HOUR, usedPct: 0 },
    ], async ({ tick }) => {
      const result = await tick();
      assert.equal(result.decision.kind, 'stay');
      assert.deepEqual(result.loginExpired, [{ accountId: 'expiry-expired', expiresAt: new Date(NOW - 6 * HOUR).toISOString().replace(/\.\d{3}Z$/, 'Z') }]);

      const lines: string[] = [];
      await runAuto({ once: true }, {
        makeLiveBinding: () => ({ store: { setConfig: () => {} }, close: () => {}, reconcile: async () => {}, poll: async () => [], tick: async () => result }),
        assertAdmitted: () => ({ ok: true }), listCswapProcesses: () => [], log: (line: string) => { lines.push(line); },
      });
      const line = lines.find((item) => item.startsWith('auto: stay('));
      assert.match(line ?? '', /login expired: expiry-expired \(2023-11-14T\d\d:\d\d:\d\dZ\)/);
      assert.match(line ?? '', RELOGIN);
    });
  });

  it('treats a login refreshed after its stored date as eligible', async () => {
    await withFixture([
      exhaustedActive,
      { accountId: 'expiry-refreshed', loginExpiresIn: -6 * HOUR, usedPct: 0, refreshedAt: -HOUR },
    ], async ({ tick }) => {
      const result = await tick();
      assert.equal(target(result.decision), 'expiry-refreshed');
      assert.equal(result.loginExpired, undefined);
    });
  });

  it('still excludes a login whose only refresh came before its stored date', async () => {
    await withFixture([
      exhaustedActive,
      { accountId: 'expiry-stale-refresh', loginExpiresIn: -6 * HOUR, usedPct: 0, refreshedAt: -7 * HOUR },
    ], async ({ tick }) => {
      assert.equal((await tick()).decision.kind, 'stay');
    });
  });

  it('keeps a login whose stored date is within 7 days, or unreported, eligible', async () => {
    await withFixture([
      exhaustedActive,
      { accountId: 'expiry-soon', loginExpiresIn: 2 * DAY, usedPct: 0 },
    ], async ({ tick }) => {
      assert.equal(target((await tick()).decision), 'expiry-soon');
    });
    await withFixture([
      exhaustedActive,
      { accountId: 'expiry-unreported', usedPct: 0 },
    ], async ({ tick }) => {
      assert.equal(target((await tick()).decision), 'expiry-unreported');
    });
  });

  it('does not treat an expired active login as a reason to leave it', async () => {
    await withFixture([
      { accountId: ACTIVE, loginExpiresIn: -6 * HOUR, usedPct: 10 },
      { accountId: 'expiry-healthy', loginExpiresIn: 30 * DAY, usedPct: 0 },
    ], async ({ tick }) => {
      const result = await tick();
      assert.equal(target(result.decision), 'stay:below-threshold');
      assert.equal(result.loginExpired, undefined);
    });
  });

  it('shows the expired login in the status and why rows until its credential changes', async () => {
    await withFixture([
      exhaustedActive,
      { accountId: 'expiry-expired', loginExpiresIn: -6 * HOUR, usedPct: 0 },
    ], async ({ tick, dbPath, slots }) => {
      assert.equal((await tick(false)).decision.kind, 'stay');
      const row = () => readAnthropicStoreSnapshots(dbPath, NOW / 1000)?.snapshots.find((snap) => snap.accountId === 'expiry-expired');
      assert.match(row()?.error ?? '', /login expired 2023-11-14T\d\d:\d\d:\d\dZ/);
      assert.match(row()?.error ?? '', RELOGIN);
      const why = explainWhy({ model: DEFAULT_WHY_MODEL, snapshots: readAnthropicStoreSnapshots(dbPath, NOW / 1000)!.snapshots });
      assert.match(why.losers.find((loser) => loser.accountId === 'expiry-expired')?.detail ?? '', /login expired .*qlb claude add --replace expiry-expired/);

      await slots.writeSlot('expiry-expired', credential('expiry-expired-relogin', { expiresAt: NOW + 2 * HOUR }), { cause: 'fixture-relogin' });
      assert.equal(row()?.error, undefined);
    });
  });
});

describe('qlb auto --dry-run and an expired Claude login', () => {
  it('reads no credential and applies what the last live tick recorded', async () => {
    await withFixture([
      exhaustedActive,
      { accountId: 'expiry-expired', loginExpiresIn: -6 * HOUR, usedPct: 0 },
    ], async ({ tick, dryRunCli, slots }) => {
      assert.equal((await tick(false)).decision.kind, 'stay');
      const dry = await dryRunCli();
      assert.equal(dry.decision?.kind, 'stay');
      assert.match(dry.lines.find((line) => line.startsWith('auto: stay(')) ?? '', /login expired: expiry-expired \(2023-11-14T\d\d:\d\d:\d\dZ\)/);

      await slots.writeSlot('expiry-expired', credential('expiry-expired-relogin', { expiresAt: NOW + 2 * HOUR }), { cause: 'fixture-relogin' });
      assert.equal((await dryRunCli()).decision?.kind, 'switch');
    });
  });
});

describe('qlb switch anthropic to a Claude login whose stored date has passed', () => {
  it('refuses with the re-login step and sends no refresh', async () => {
    await withFixture([
      { accountId: ACTIVE, usedPct: 10 },
      { accountId: 'expiry-expired', loginExpiresIn: -6 * HOUR, usedPct: 0 },
    ], async ({ switchTo, warnings, posted, store }) => {
      const result = await switchTo('expiry-expired');
      assert.deepEqual({ outcome: result.outcome, reason: result.reason }, { outcome: 'refused', reason: 'target-login-expired' });
      assert.equal(posted.length, 0);
      assert.equal(store.getActiveLogin('anthropic')?.accountId, ACTIVE);
      const warning = warnings.find((item) => item.includes('expiry-expired')) ?? '';
      assert.match(warning, /expired 2023-11-14T\d\d:\d\d:\d\dZ/);
      assert.match(warning, /qlb claude add --replace expiry-expired/);
    });
  });

  it('still switches to a login refreshed after its stored date', async () => {
    await withFixture([
      { accountId: ACTIVE, usedPct: 10 },
      { accountId: 'expiry-refreshed', loginExpiresIn: -6 * HOUR, usedPct: 0, refreshedAt: -HOUR },
    ], async ({ switchTo }) => {
      const result = await switchTo('expiry-refreshed');
      assert.notEqual(result.reason, 'target-login-expired');
    });
  });
});

import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { scratchCredentialLocks } from '../test-support/claude-code-takeover';
import { credential as claudeCredential } from '../test-support/claude-fixtures';

import { anthropicTick, freshAnthropicAccounts, pollAnthropic } from '../src/auto/anthropic';
import { anthropicStoreSnapshots } from '../src/anthropic-usage-view';
import type { ConsumeGateDeps } from '../src/cc-consume';
import { ClaudeCodeLockTimeout, claudeLockPaths } from '../src/cc-locks';
import { claudePaths } from '../src/cc-paths';
import { credentialLineage, ProbeVerdictMemo, type FetchActiveUsageDeps, type LiveIdentity } from '../src/cc-resync';
import { ClaudeSlots, InMemoryClaudeSlotRepository, SqliteClaudeSlotRepository, type ClaudeSlotBackend } from '../src/cc-slots';
import { qlbHomeDir } from '../src/home';
import { MockKeychain, qlbKeychainService } from '../src/keychain';
import { statusRowsForAccount } from '../src/dashboard';
import { CANDIDATE_DEFAULT_INTERVAL_S, JITTER_FRAC, MIN_INTERVAL_S } from '../src/poll-policy';
import { listReloginEvents } from '../src/relogin';
import { openStore } from '../src/store';
import { listStashes } from '../src/unclaimed-index';
import { removedSlotItem, unreadableSlotItem, type SlotItemScenario } from '../test-support/security-read-keychain';

const NOW = 1_700_000_000;
const credential = (tag: string, expiresAt = (NOW + 3600) * 1000) => claudeCredential(tag, { expiresAt });

async function fixture(activeThreshold?: number, slotBackend?: ClaudeSlotBackend) {
  const home = mkdtempSync(join(tmpdir(), 'qlb-auto-anthropic-'));
  const env = { QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home };
  const store = openStore(join(home, 'qlb.db'));
  const backend = new MockKeychain();
  let now = NOW;
  const repository = new InMemoryClaudeSlotRepository();
  const slots = new ClaudeSlots({ backend: slotBackend ?? backend, repository, stashDir: join(home, 'unclaimed'), now: () => now * 1000 });
  await slots.createSlot({ accountId: 'active', credential: credential('active'), email: 'active@example.test', orgUuid: 'active-org', slotNum: 1, threshold: activeThreshold, source: 'fixture' });
  await slots.createSlot({ accountId: 'inactive', credential: credential('inactive'), email: 'inactive@example.test', orgUuid: 'inactive-org', slotNum: 2, source: 'fixture' });
  store.setActiveLogin('anthropic', 'active', 'fixture', NOW);
  let gets = 0;
  const usageGets = new Map<string, number>();
  let posts = 0;
  let response: { status: number; body: string; retryAfterS?: number } = { status: 200, body: JSON.stringify({ five_hour: { utilization: 20 }, seven_day: { utilization: 10 } }) };
  const paths = claudePaths({ home, env });
  const deps = () => ({
    store, slots, now: () => now, rng: () => 0.5,
    fetchActiveDeps: {
      live: { backend, paths, account: 'fixture', home, env }, env, now: () => now * 1000,
      verdicts: new ProbeVerdictMemo(), by: 'qlb-auto' as const, postRefresh: async () => { posts += 1; return { status: 500, body: '' }; },
    },
    resyncDeps: {
      live: { backend, paths, account: 'fixture', home, env }, env, now: () => now * 1000,
      getProfile: async () => ({ status: 500, body: '' }), readLiveIdentity: (): LiveIdentity | null => null, by: 'qlb-auto' as const,
    },
    consumeDeps: {
      postRefresh: async () => { posts += 1; return { status: 200, body: JSON.stringify({ access_token: 'access-refreshed', refresh_token: 'refresh-refreshed', expires_in: 3600 }) }; },
    },
    getUsage: async (accessToken: string) => {
      gets += 1;
      usageGets.set(accessToken, (usageGets.get(accessToken) ?? 0) + 1);
      return response;
    },
  });
  return {
    store, slots, repository, backend, paths, stashDir: join(home, 'unclaimed'), deps, calls: () => ({ gets, posts }), usageGets: (accessToken: string) => usageGets.get(accessToken) ?? 0,
    now: (value: number) => { now = value; },
    response: (value: typeof response) => { response = value; },
  };
}

function skipActive(f: Awaited<ReturnType<typeof fixture>>) {
  f.store.writeUsagePollPlans('anthropic', { active: { nextDueAt: NOW + 300, pollIntervalS: 300 } });
}

describe('auto anthropic poll (G8)', () => {
  it('records an injected active 500 without reading credentials or usage', async () => {
    const f = await fixture();
    f.store.writeUsagePollPlans('anthropic', {
      active: { nextDueAt: NOW + 300, pollIntervalS: 300 },
      inactive: { nextDueAt: NOW + 300, pollIntervalS: 300 },
    });
    f.store.upsertSnapshot('active', '5h', { usedPct: 42, fetchedAt: NOW * 1000, source: 'poll', confidence: 'authoritative' });
    let readSlot = false;
    let getUsage = false;
    (f.slots as unknown as { readSlot: typeof f.slots.readSlot }).readSlot = async () => {
      readSlot = true;
      throw new Error('must not read a slot');
    };
    const deps = f.deps();
    deps.getUsage = async () => {
      getUsage = true;
      throw new Error('must not fetch usage');
    };

    const accounts = await pollAnthropic({ ...deps, injectUsage5xx: true });

    assert.equal(readSlot, false);
    assert.equal(getUsage, false);
    assert.equal(f.store.listUsagePolls('anthropic').active?.lastStatus, 'http-500');
    assert.equal(f.store.getAllSnapshots('active')['5h']?.usedPct, 42);
    assert.equal(accounts.find((account) => account.accountId === 'active')?.buckets['5h'], undefined);
  });

  it('keeps auto quota verdicts provider-authoritative', async () => {
    for (const reading of [
      { source: 'provider-poll' as const, confidence: 'authoritative' as const, fetchedAt: (NOW - 301) * 1000 },
      { source: 'poll' as const, confidence: 'authoritative' as const, fetchedAt: NOW * 1000 },
      { source: 'poll' as const, confidence: 'unknown' as const, fetchedAt: NOW * 1000 },
      { source: 'headers' as const, confidence: 'advisory' as const, fetchedAt: NOW * 1000 },
    ]) {
      const f = await fixture();
      for (const accountId of ['active', 'inactive']) {
        f.store.upsertSnapshot(accountId, '5h', {
          usedPct: 100, resetAt: (NOW + 60) * 1000, ...reading,
        });
      }
      const result = await anthropicTick({ store: f.store, slots: f.slots, now: () => NOW * 1000, dryRun: true });
      assert.deepEqual(result.decision, { kind: 'stay', reason: 'unknown', unhealthyTicks: 1 });
    }
  });

  it('switches at a fresh provider-reported limit', async () => {
    const f = await fixture();
    for (const [accountId, usedPct] of [['active', 100], ['inactive', 0]] as const) {
      f.store.upsertSnapshot(accountId, '5h', {
        usedPct, fetchedAt: NOW * 1000, source: 'provider-poll', confidence: 'authoritative',
      });
    }
    const result = await anthropicTick({ store: f.store, slots: f.slots, now: () => NOW * 1000, dryRun: true });
    assert.equal(result.decision.kind, 'switch');
    if (result.decision.kind === 'switch') assert.equal(result.decision.reason, 'at-limit');
  });

  it('parks a fresh provider-reported exhausted fleet', async () => {
    const f = await fixture();
    f.store.upsertSnapshot('active', '5h', {
      usedPct: 100, resetAt: (NOW + 120) * 1000, fetchedAt: NOW * 1000,
      source: 'provider-poll', confidence: 'authoritative',
    });
    f.store.upsertSnapshot('inactive', '5h', {
      usedPct: 100, resetAt: (NOW + 60) * 1000, fetchedAt: NOW * 1000,
      source: 'provider-poll', confidence: 'authoritative',
    });
    const result = await anthropicTick({ store: f.store, slots: f.slots, now: () => NOW * 1000, dryRun: true });
    assert.equal(result.decision.kind, 'switch');
    if (result.decision.kind === 'switch') assert.equal(result.decision.reason, 'parked');
  });

  it('does not park away from a provider reading after its reset', async () => {
    const f = await fixture();
    f.store.upsertSnapshot('active', '5h', {
      usedPct: 100, resetAt: (NOW - 1) * 1000, fetchedAt: (NOW - 250) * 1000,
      source: 'provider-poll', confidence: 'authoritative',
    });
    f.store.upsertSnapshot('inactive', '5h', {
      usedPct: 100, resetAt: (NOW + 3000) * 1000, fetchedAt: NOW * 1000,
      source: 'provider-poll', confidence: 'authoritative',
    });

    const result = await anthropicTick({ store: f.store, slots: f.slots, now: () => (NOW + 30) * 1000, dryRun: true });

    assert.deepEqual(result.decision, { kind: 'stay', reason: 'unknown', unhealthyTicks: 1 });
  });

  it('makes a failed provider poll unknown instead of reusing its prior quota', async () => {
    const f = await fixture();
    for (const accountId of ['active', 'inactive']) {
      f.store.upsertSnapshot(accountId, '5h', {
        usedPct: accountId === 'active' ? 100 : 0, fetchedAt: NOW * 1000,
        source: 'provider-poll', confidence: 'authoritative',
      });
    }
    f.store.recordUsagePollResult('anthropic', 'active', { attemptedAt: NOW, status: 'http-500' });
    for (let tick = 0; tick < 3; tick += 1) {
      const result = await anthropicTick({ store: f.store, slots: f.slots, now: () => (NOW + tick * 60) * 1000, dryRun: true });
      assert.deepEqual(result.decision, { kind: 'stay', reason: 'unknown', unhealthyTicks: 0 });
    }
  });

  it('holds an unmeasured active after a transient usage failure', async () => {
    const f = await fixture();
    f.store.setConfig('autoswitch.unhealthyTicks', '1');
    f.store.upsertSnapshot('inactive', '5h', {
      usedPct: 10, fetchedAt: NOW * 1000, source: 'provider-poll', confidence: 'authoritative',
    });
    f.store.recordUsagePollResult('anthropic', 'active', { attemptedAt: NOW, status: 'http-500' });

    const result = await anthropicTick({ store: f.store, slots: f.slots, now: () => NOW * 1000, dryRun: true });

    assert.deepEqual(result.decision, { kind: 'stay', reason: 'unknown', unhealthyTicks: 0 });
  });

  it('refreshes an unmeasured candidate when the active provider reading needs one', async () => {
    const f = await fixture(80);
    f.store.upsertSnapshot('active', '5h', {
      usedPct: 85, fetchedAt: NOW * 1000, source: 'provider-poll', confidence: 'authoritative',
    });
    f.store.writeUsagePollPlans('anthropic', {
      active: { nextDueAt: NOW + 300, pollIntervalS: 240 },
      inactive: { nextDueAt: NOW + 300, pollIntervalS: 600 },
    });

    const accounts = await pollAnthropic(f.deps());

    assert.equal(f.calls().gets, 1);
    assert.equal(accounts.find((account) => account.accountId === 'inactive')?.buckets['5h']?.usedPct, 20);
  });

  it('an expired inactive slot is refreshed through the consume gate once', async () => {
    const f = await fixture();
    await f.slots.writeSlot('inactive', credential('expired', (NOW - 1) * 1000), { cause: 'fixture' });
    skipActive(f);
    await pollAnthropic(f.deps());
    assert.deepEqual(f.calls(), { gets: 1, posts: 1 });
  });

  it('a poll failure counts as unknown and keeps the last reading within 180 s', async () => {
    const f = await fixture();
    skipActive(f);
    f.store.upsertSnapshot('inactive', '5h', { usedPct: 42, fetchedAt: NOW * 1000, source: 'poll', confidence: 'authoritative' });
    f.response({ status: 500, body: 'unavailable' });
    const accounts = await pollAnthropic(f.deps());
    assert.equal(f.store.getAllSnapshots('inactive')['5h']?.usedPct, 42);
    assert.equal(accounts.find((account) => account.accountId === 'inactive')?.buckets['5h'], undefined);
    assert.equal(f.store.listUsagePolls('anthropic').inactive?.lastStatus, 'http-500');
  });

  it('the active slot is never POSTed while it has more than 5 minutes left', async () => {
    const f = await fixture();
    f.store.writeUsagePollPlans('anthropic', { inactive: { nextDueAt: NOW + 300, pollIntervalS: 300 } });
    await pollAnthropic(f.deps());
    assert.deepEqual(f.calls(), { gets: 1, posts: 0 });
  });

  it('a tick before next_due_at makes no HTTP call', async () => {
    const f = await fixture();
    f.store.writeUsagePollPlans('anthropic', {
      active: { nextDueAt: NOW + 1, pollIntervalS: 300 }, inactive: { nextDueAt: NOW + 1, pollIntervalS: 300 },
    });
    await pollAnthropic(f.deps());
    assert.deepEqual(f.calls(), { gets: 0, posts: 0 });
  });

  it('a recent 429 lengthens the next poll', async () => {
    const f = await fixture();
    skipActive(f);
    f.response({ status: 429, body: 'rate limited' });
    await pollAnthropic(f.deps());
    assert.ok((f.store.listUsagePolls('anthropic').inactive?.pollIntervalS ?? 0) > 300);
  });

  it('token-shaped text in a usage body never reaches usage_polls.last_status', async () => {
    const f = await fixture();
    skipActive(f);
    const secret = 'sk-abcdefghijklmnopqrstuvwxyz123456';
    f.response({ status: 200, body: `{not-json ${secret}}` });
    await pollAnthropic(f.deps());
    const status = f.store.listUsagePolls('anthropic').inactive?.lastStatus ?? '';
    assert.equal(status.includes(secret), false);
    assert.equal(status, 'usage-unreadable');
  });

  it('keeps the active provider reading measured across scheduled gaps', async () => {
    const f = await fixture();
    let observedUnknown = false;
    await f.slots.writeSlot('active', credential('active-long', (NOW + 7200) * 1000), { cause: 'fixture' });
    for (let tick = 0; tick < 60; tick += 1) {
      f.now(NOW + tick * 60);
      const accounts = await pollAnthropic(f.deps());
      observedUnknown ||= accounts.some((account) => account.buckets['5h'] === undefined);
      assert.notEqual(accounts.find((account) => account.accountId === 'active')?.buckets['5h'], undefined);
    }
    assert.equal(observedUnknown, true);
  });

  it('holds a stale scheduled active measurement instead of failing over', async () => {
    const f = await fixture();
    f.store.setConfig('autoswitch.unhealthyTicks', '1');
    f.store.recordUsagePollResult('anthropic', 'active', {
      attemptedAt: NOW - 360,
      status: 'ok',
      readings: { '5h': { usedPct: 20, fetchedAt: (NOW - 301) * 1000, source: 'provider-poll', confidence: 'authoritative' } },
    });
    f.store.writeUsagePollPlans('anthropic', { active: { nextDueAt: NOW + 60, pollIntervalS: 360 } });
    f.store.upsertSnapshot('inactive', '5h', { usedPct: 10, fetchedAt: NOW * 1000, source: 'provider-poll', confidence: 'authoritative' });

    const result = await anthropicTick({ store: f.store, slots: f.slots, now: () => NOW * 1000, dryRun: true });

    assert.deepEqual(result.decision, { kind: 'stay', reason: 'unknown', unhealthyTicks: 0 });
  });

  it('holds an active measurement after its reset instead of failing over', async () => {
    const f = await fixture();
    f.store.setConfig('autoswitch.unhealthyTicks', '1');
    f.store.recordUsagePollResult('anthropic', 'active', {
      attemptedAt: NOW - 60,
      status: 'ok',
      readings: { '5h': { usedPct: 40, resetAt: (NOW - 1) * 1000, fetchedAt: NOW * 1000, source: 'provider-poll', confidence: 'authoritative' } },
    });
    f.store.writeUsagePollPlans('anthropic', { active: { nextDueAt: NOW + 60, pollIntervalS: 180 } });
    f.store.upsertSnapshot('inactive', '5h', { usedPct: 10, fetchedAt: NOW * 1000, source: 'provider-poll', confidence: 'authoritative' });

    const result = await anthropicTick({ store: f.store, slots: f.slots, now: () => NOW * 1000, dryRun: true });

    assert.deepEqual(result.decision, { kind: 'stay', reason: 'unknown', unhealthyTicks: 0 });
  });

  it('two simulated hours with fresh tokens make 0 POSTs and poll only on schedule', async () => {
    const f = await fixture();
    const durationS = 120 * 60;
    for (const accountId of ['active', 'inactive']) {
      await f.slots.writeSlot(accountId, credential(`${accountId}-long`, (NOW + 10_800) * 1000), { cause: 'fixture' });
    }
    f.store.writeUsagePollPlans('anthropic', {
      active: { nextDueAt: NOW, pollIntervalS: 300 },
      inactive: { nextDueAt: NOW, pollIntervalS: 300 },
    });

    for (let tick = 0; tick < 120; tick += 1) {
      const now = NOW + tick * 60;
      f.now(now);
      const before = f.calls().gets;
      const dueOrOverdue = Object.values(f.store.listUsagePolls('anthropic'))
        .filter((plan) => plan.nextDueAt !== null && plan.nextDueAt <= now).length;
      await pollAnthropic(f.deps());
      assert.equal(f.calls().gets - before, dueOrOverdue, `tick ${tick} polled once on the first tick at or after next_due_at`);

      const snapshots = anthropicStoreSnapshots(f.slots.listSlots(), f.store, now).snapshots;
      assert.equal(snapshots.length, 2);
      for (const snapshot of snapshots) {
        assert.equal(Object.keys(snapshot.buckets).length, 2, `tick ${tick} has no unknown gap for ${snapshot.accountId}`);
        assert.ok(Object.values(snapshot.buckets).every((reading) => reading.confidence === 'authoritative' || reading.confidence === 'stale'));
      }
    }
    assert.equal(f.calls().posts, 0);
    assert.ok(f.usageGets('access-active-long') <= Math.ceil(durationS / (MIN_INTERVAL_S * (1 - JITTER_FRAC))) + 1);
    assert.ok(f.usageGets('access-inactive-long') <= Math.ceil(durationS / (CANDIDATE_DEFAULT_INTERVAL_S * (1 - JITTER_FRAC))) + 1);
  });

  it('strikes a dead inactive token and never posts it again', async () => {
    const f = await fixture();
    await f.slots.writeSlot('inactive', credential('expired', (NOW - 1) * 1000), { cause: 'fixture' });
    skipActive(f);
    const deps = f.deps();
    let deadPosts = 0;
    deps.consumeDeps.postRefresh = async () => { deadPosts += 1; return { status: 400, body: '{"error":"invalid_grant"}' }; };
    await pollAnthropic(deps);
    assert.equal(f.store.listUsagePolls('anthropic').inactive?.lastStatus, 'consume-dead');
    assert.equal(f.slots.getSlot('inactive')?.dead, true);
    await pollAnthropic(deps);
    assert.equal(deadPosts, 1);
  });

  describe('a rejected inactive slot with stashes (SAN-232)', () => {
    const EXPIRED = (NOW - 1) * 1000;

    async function rejectedSlot(accepted: readonly string[] = []) {
      const f = await fixture();
      await f.slots.writeSlot('inactive', credential('rt1', EXPIRED), { cause: 'fixture' });
      skipActive(f);
      const posted: string[] = [];
      type Answer = { status: number; body: string } | undefined;
      const poll = async (
        answer?: (token: string, timeoutMs?: number) => Answer | Promise<Answer>,
        getProfile?: () => Promise<{ status: number; body: string }>,
        { withCredentialLocks, ...gateLocks }: Pick<ConsumeGateDeps, 'withConsumeLock' | 'withSwitchLock'>
          & Pick<FetchActiveUsageDeps, 'withCredentialLocks'> = {},
      ) => {
        const deps = f.deps();
        if (getProfile) deps.resyncDeps.getProfile = getProfile;
        Object.assign(deps.consumeDeps, gateLocks);
        if (withCredentialLocks) Object.assign(deps.fetchActiveDeps, { withCredentialLocks });
        deps.consumeDeps.postRefresh = async (request?: { body?: string; timeoutMs?: number }) => {
          const token = (JSON.parse(request?.body ?? '{}') as { refresh_token: string }).refresh_token;
          posted.push(token);
          return await answer?.(token, request?.timeoutMs) ?? (accepted.includes(token)
            ? { status: 200, body: JSON.stringify({ access_token: `access-next-${token}`, refresh_token: `next-${token}`, expires_in: 3600 }) }
            : { status: 400, body: '{"error":"invalid_grant"}' });
        };
        await pollAnthropic(deps);
      };
      return {
        ...f, posted, poll,
        slot: () => f.slots.getSlot('inactive'),
        slotToken: async () => JSON.parse((await f.slots.readSlot('inactive')).credential).claudeAiOauth.refreshToken as string,
        status: () => f.store.listUsagePolls('anthropic').inactive?.lastStatus,
        setLive: (live: string) => f.backend.set(f.paths.keychainService, 'fixture', live),
        backoffOver: () => {
          f.now(NOW + 7200);
          f.store.writeUsagePollPlans('anthropic', { active: { nextDueAt: NOW + 9000, pollIntervalS: 300 } });
        },
        stash: (id: string, tag: string, accountId: string | undefined, consumedFp?: string, expiresAt = EXPIRED) =>
          f.slots.stashUnclaimed(id, credential(tag, expiresAt), consumedFp, accountId),
        stashes: async () => (await listStashes(f.stashDir, 'anthropic')).map((entry) => entry.stashId),
      };
    }

    it('recovers from the stash a switch tagged with its account', async () => {
      const f = await rejectedSlot(['refresh-rt2']);
      await f.stash('foreign-stash', 'rt2', 'inactive');
      await f.poll();
      assert.deepEqual(f.posted, ['refresh-rt1', 'refresh-rt2']);
      assert.equal(f.slot()?.dead, false);
      assert.equal(await f.slotToken(), 'next-refresh-rt2');
      assert.equal(f.status(), 'ok');
      assert.deepEqual(await f.stashes(), []);
    });

    it('probes the Keychain helper again before the rescue sends its second token, and sends it once the helper is usable (SAN-252)', async () => {
      const f = await rejectedSlot(['refresh-rt2']);
      await f.stash('foreign-stash', 'rt2', 'inactive');
      let probes = 0;
      Object.assign(f.backend, { assertHelperUsable: () => { probes += 1; if (probes === 2) throw new Error('keychain helper signature mismatch'); } });
      await f.poll();
      assert.deepEqual(f.posted, ['refresh-rt1']);
      assert.equal(f.status(), 'consume-transient');
      f.backoffOver();
      await f.poll();
      assert.deepEqual(f.posted, ['refresh-rt1', 'refresh-rt2']);
      assert.equal(await f.slotToken(), 'next-refresh-rt2');
    });

    it('strikes a slot that holds no refresh token with that reason', async () => {
      const f = await rejectedSlot();
      await f.slots.writeSlot('inactive', JSON.stringify({ claudeAiOauth: { accessToken: 'access-only', expiresAt: EXPIRED } }), { cause: 'fixture' });
      await f.poll();
      assert.deepEqual(f.posted, []);
      assert.equal(f.slot()?.dead, true);
      assert.equal(f.slot()?.deadReason, 'no_refresh_token');
    });

    it('tries a stash when the slot holds no refresh token', async () => {
      const f = await rejectedSlot(['refresh-rt2']);
      await f.slots.writeSlot('inactive', JSON.stringify({ claudeAiOauth: { accessToken: 'access-only', expiresAt: EXPIRED } }), { cause: 'fixture' });
      await f.stash('foreign-stash', 'rt2', 'inactive');
      await f.poll();
      assert.deepEqual(f.posted, ['refresh-rt2']);
      assert.equal(f.slot()?.dead, false);
    });

    it('tries a stash whose access token expired before the slot\'s did', async () => {
      const f = await rejectedSlot(['refresh-rt2']);
      await f.stash('foreign-stash', 'rt2', 'inactive', undefined, EXPIRED - 3 * 3600_000);
      await f.poll();
      assert.deepEqual(f.posted, ['refresh-rt1', 'refresh-rt2']);
      assert.equal(await f.slotToken(), 'next-refresh-rt2');
    });

    it('does not post again a stash that holds the rejected token itself', async () => {
      const f = await rejectedSlot();
      await f.slots.stashUnclaimed('synced-stash', claudeCredential('rt1', { accessToken: 'access-rt1-newer', expiresAt: EXPIRED }), undefined, 'inactive');
      await f.poll();
      assert.deepEqual(f.posted, ['refresh-rt1']);
      assert.equal(f.slot()?.dead, true);
      assert.deepEqual(await f.stashes(), ['synced-stash']);
    });

    it('leaves a stash alone while another slot holds its token', async () => {
      const f = await rejectedSlot(['refresh-active']);
      await f.stash('shared', 'active', 'inactive');
      await f.poll();
      assert.deepEqual(f.posted, ['refresh-rt1']);
      assert.equal(await f.slotToken(), 'refresh-rt1');
      assert.deepEqual(await f.stashes(), ['shared']);
    });

    for (const { cause, evidence } of [
      { cause: 'post', evidence: 'post' },
      { cause: 'resync', evidence: 'oracle' },
      { cause: 'replace', evidence: 'identity' },
    ] as const) {
      it(`never goes back to a token its slot moved on from by ${cause}`, async () => {
        const f = await rejectedSlot(['refresh-earlier']);
        await f.slots.writeSlot('inactive', credential('earlier', EXPIRED), { cause: 'fixture' });
        await f.slots.writeSlot('inactive', credential('rt1-next', EXPIRED), { cause, evidence });
        await f.stash('synced-stash', 'earlier', 'inactive');
        await f.poll();
        assert.deepEqual(f.posted, ['refresh-rt1-next']);
        assert.equal(f.slot()?.dead, true);
        assert.equal(await f.slotToken(), 'refresh-rt1-next');
        assert.deepEqual(await f.stashes(), ['synced-stash']);
        await assert.rejects(f.slots.restoreUnclaimed('synced-stash', 'inactive'), /unclaimed lineage mismatch/);
      });
    }

    it('still tries a token that its slot lost to a login of unproven ownership', async () => {
      const f = await rejectedSlot(['refresh-rt2']);
      await f.slots.writeSlot('inactive', credential('rt2', EXPIRED), { cause: 'fixture', evidence: null });
      await f.slots.writeSlot('inactive', credential('unresolved', EXPIRED), { cause: 'adopt', evidence: null });
      await f.stash('foreign-stash', 'rt2', 'inactive');
      await f.poll();
      assert.deepEqual(f.posted, ['refresh-unresolved', 'refresh-rt2']);
      assert.equal(await f.slotToken(), 'next-refresh-rt2');
    });

    it('still tries a token that another slot held by mistake until its owner logged in again', async () => {
      const f = await rejectedSlot(['refresh-rt2']);
      await f.slots.writeSlot('active', credential('rt2'), { cause: 'adopt', evidence: null });
      await f.slots.writeSlot('active', credential('active-again'), { cause: 'replace', evidence: 'identity' });
      await f.stash('foreign-stash', 'rt2', 'inactive');
      await f.poll();
      assert.deepEqual(f.posted, ['refresh-rt1', 'refresh-rt2']);
      assert.equal(await f.slotToken(), 'next-refresh-rt2');
    });

    it('never spends a token another slot already exchanged', async () => {
      const f = await rejectedSlot(['refresh-rt2']);
      await f.slots.writeSlot('active', credential('rt2'), { cause: 'adopt', evidence: null });
      await f.slots.writeSlot('active', credential('rt2-next'), { cause: 'post', evidence: 'post' });
      await f.stash('foreign-stash', 'rt2', 'inactive');
      await f.poll();
      assert.deepEqual(f.posted, ['refresh-rt1']);
    });

    for (const deletesFail of [false, true]) {
      it(`posts each token once when a spent stash leads back to the rejected one${deletesFail ? ' and stashes cannot be deleted' : ''}`, async () => {
        const f = await rejectedSlot();
        await f.stash('spent', 's', 'inactive');
        await f.stash('successor', 'rt1', 'inactive', credentialLineage(credential('s', EXPIRED))!, EXPIRED + 500);
        const remove = f.backend.delete.bind(f.backend);
        f.backend.delete = async (service, account) => {
          if (deletesFail && service.includes(':unclaimed:')) throw new Error('fixture keychain locked');
          return remove(service, account);
        };
        await f.poll(() => { assert.ok(f.posted.length < 10, 'the poll must end'); return undefined; });
        assert.deepEqual(f.posted, ['refresh-rt1']);
        assert.equal(f.slot()?.dead, true);
      });
    }

    const profile = (uuid: string) => async () => ({ status: 200, body: JSON.stringify({ account: { uuid, email: 'fixture@example.test' } }) });
    const profileDown = async () => ({ status: 503, body: '' });
    const profileUnreachable = async () => { throw new Error('fixture network down'); };
    for (const { name, live, getProfile, tried, status } of [
      { name: 'the profile says is this account', live: credential('rotated-from-rt2'), getProfile: profile('inactive'), tried: false, status: 'consume-busy' },
      { name: 'the profile says is another account', live: credential('relogin'), getProfile: profile('active'), tried: true, status: 'ok' },
      { name: 'the profile says is an account QLB does not manage', live: credential('relogin'), getProfile: profile('unmanaged'), tried: true, status: 'ok' },
      { name: 'the profile service cannot identify', live: credential('relogin'), getProfile: profileDown, tried: false, status: 'consume-busy' },
      { name: 'the profile service is not reachable for', live: credential('relogin'), getProfile: profileUnreachable, tried: false, status: 'consume-busy' },
      { name: 'the log proves is the active account\'s while the profile service is down', live: credential('active'), getProfile: profileDown, tried: true, status: 'ok' },
      { name: 'the profile says is this account though the log gives it to the active one', live: credential('active'), getProfile: profile('inactive'), tried: false, status: 'consume-busy' },
      { name: 'that was logged out', live: JSON.stringify({ claudeAiOauth: { accessToken: '', refreshToken: '', expiresAt: 0 } }), getProfile: profileDown, tried: true, status: 'ok' },
      { name: 'that was logged out but still has an expiry', live: JSON.stringify({ claudeAiOauth: { accessToken: '', refreshToken: '', expiresAt: (NOW + 3600) * 1000 } }), getProfile: profileDown, tried: true, status: 'ok' },
      { name: 'with no OAuth section', live: '{}', getProfile: profileDown, tried: true, status: 'ok' },
      { name: 'that is an API key', live: 'sk-ant-api03-fixture', getProfile: profileDown, tried: true, status: 'ok' },
      { name: 'that cannot be parsed', live: 'not json', getProfile: profileDown, tried: false, status: 'consume-busy' },
      { name: 'that has expired and belongs to the active slot', live: credential('active', EXPIRED), getProfile: profileDown, tried: true, status: 'ok' },
      { name: 'that has expired and nothing identifies', live: credential('rotated-from-rt2', EXPIRED), getProfile: profileDown, tried: false, status: 'consume-dead' },
      { name: 'the profile still says is another account minutes before it expires', live: credential('relogin', (NOW + 240) * 1000), getProfile: profile('unmanaged'), tried: true, status: 'ok' },
    ]) {
      it(`${tried ? 'spends' : 'does not spend'} a stash while Claude Code holds a login ${name}`, async () => {
        const f = await rejectedSlot(['refresh-rt2']);
        await f.stash('foreign-stash', 'rt2', 'inactive');
        await f.backend.set(f.paths.keychainService, 'fixture', live);
        await f.poll(undefined, getProfile);
        assert.deepEqual(f.posted, tried ? ['refresh-rt1', 'refresh-rt2'] : ['refresh-rt1']);
        assert.equal(f.status(), status);
        assert.equal(f.slot()?.dead, status === 'consume-dead');
        assert.equal(await f.slotToken(), tried ? 'next-refresh-rt2' : 'refresh-rt1');
        assert.deepEqual(await f.stashes(), tried ? [] : ['foreign-stash']);
      });
    }

    for (const { cause, evidence, tried } of [
      { cause: 'resync', evidence: 'oracle', tried: true },
      { cause: 'post', evidence: 'post', tried: true },
      { cause: 'stash-adopt', evidence: 'lineage', tried: true },
      { cause: 'adopt', evidence: null, tried: false },
    ] as const) {
      it(`${tried ? 'spends' : 'does not spend'} a stash beside an expired login the active slot got by ${cause} with ${evidence ?? 'no'} evidence`, async () => {
        const f = await rejectedSlot(['refresh-rt2']);
        await f.stash('foreign-stash', 'rt2', 'inactive');
        const live = credential('seen-before', EXPIRED);
        await f.slots.writeSlot('active', live, { cause, evidence });
        await f.slots.writeSlot('active', credential('newer'), { cause: 'fixture' });
        await f.backend.set(f.paths.keychainService, 'fixture', live);
        await f.poll(undefined, profileDown);
        assert.deepEqual(f.posted, tried ? ['refresh-rt1', 'refresh-rt2'] : ['refresh-rt1']);
        assert.equal(f.slot()?.dead, !tried);
      });
    }

    it('does not spend a stash when the live login became unreadable after the first check', async () => {
      const f = await rejectedSlot(['refresh-rt2']);
      await f.stash('foreign-stash', 'rt2', 'inactive');
      const get = f.backend.get.bind(f.backend);
      f.backend.get = async (service, account) => {
        if (f.posted.length > 0 && service === f.paths.keychainService) throw new Error('fixture keychain locked');
        return get(service, account);
      };
      await f.poll();
      assert.deepEqual(f.posted, ['refresh-rt1']);
      assert.equal(f.status(), 'consume-busy');
    });

    it('adopts and posts every stash under the consume, switch and Claude credential locks, and the slot\'s own token under the consume lock', async () => {
      const f = await rejectedSlot(['refresh-older']);
      await f.stash('older', 'older', 'inactive');
      f.now(NOW + 1);
      await f.stash('newer', 'newer', 'inactive');
      const held: string[] = [];
      const events: string[] = [];
      const lock = (name: string) => async <T>(fn: (handle: never) => Promise<T>): Promise<T> => {
        held.push(name);
        try { return await fn({ assertHeld: () => {} } as never); } finally { held.splice(held.lastIndexOf(name), 1); }
      };
      const a1 = scratchCredentialLocks();
      const set = f.backend.set.bind(f.backend);
      f.backend.set = async (service, account, value) => {
        if (service === 'qlb:anthropic:inactive') events.push(`write ${JSON.parse(value).claudeAiOauth.refreshToken} under ${held.join(',')}`);
        return set(service, account, value);
      };
      await f.poll((token, timeoutMs) => { events.push(`post ${token} within ${timeoutMs} under ${held.join(',')}`); return undefined; }, undefined, {
        withConsumeLock: lock('consume'), withSwitchLock: lock('switch'),
        withCredentialLocks: (fn) => a1((handle) => lock('credential')(() => fn(handle))),
      });
      assert.deepEqual(events, [
        'post refresh-rt1 within 10000 under consume',
        'write refresh-newer under consume,switch,credential',
        'post refresh-newer within 6000 under consume,switch,credential',
        'write refresh-older under consume,switch,credential',
        'post refresh-older within 6000 under consume,switch,credential',
        'write next-refresh-older under consume,switch,credential',
      ]);
    });

    it('holds its own lock directories and the ones Claude Code uses while it spends a stash, and none after', async () => {
      const f = await rejectedSlot(['refresh-rt2']);
      await f.stash('foreign-stash', 'rt2', 'inactive');
      const { oauthRefreshLockDir, credentialsLockDir } = claudeLockPaths({ configDir: f.paths.configHome, env: {} });
      const own = (name: string) => join(qlbHomeDir(), '.qlb', 'locks', name);
      const locks = () => [own('consume-anthropic-inactive.lock'), own('switch-anthropic.lock'), oauthRefreshLockDir, credentialsLockDir].map((path) => existsSync(path));
      const held: Record<string, boolean[]> = {};
      await f.poll((token) => { held[token] = locks(); return undefined; });
      assert.deepEqual(held, { 'refresh-rt1': [true, false, false, false], 'refresh-rt2': [true, true, true, true] });
      assert.deepEqual(locks(), [false, false, false, false]);
    });

    type RejectedSlot = Awaited<ReturnType<typeof rejectedSlot>>;
    const rightAfterAdopting = (f: RejectedSlot, tag: string, change: () => Promise<unknown>) => {
      const set = f.backend.set.bind(f.backend);
      f.backend.set = async (service, account, value) => {
        await set(service, account, value);
        if (service === 'qlb:anthropic:inactive' && value.includes(`"refresh-${tag}"`)) await change();
      };
    };
    for (const { name, change } of [
      { name: 'Claude Code logged in with it', change: (f: RejectedSlot) => f.setLive(credential('rt2', EXPIRED)) },
      { name: 'Claude Code logged in with another token', change: (f: RejectedSlot) => f.setLive(credential('relogin')) },
      { name: 'Claude Code renewed only its access token', change: (f: RejectedSlot) => f.setLive(claudeCredential('active', { accessToken: 'access-renewed', expiresAt: (NOW + 3600) * 1000 })) },
      { name: 'Claude Code was logged out', change: (f: RejectedSlot) => f.backend.delete(f.paths.keychainService, 'fixture') },
      { name: 'Claude Code\'s login became unreadable', change: async (f: RejectedSlot) => {
        const get = f.backend.get.bind(f.backend);
        f.backend.get = async (service, account) => {
          if (service === f.paths.keychainService) throw new Error('fixture keychain locked');
          return get(service, account);
        };
      } },
    ]) {
      it(`does not post an adopted token when ${name} right after the adoption`, async () => {
        const f = await rejectedSlot(['refresh-rt2']);
        await f.stash('foreign-stash', 'rt2', 'inactive');
        await f.setLive(credential('active'));
        rightAfterAdopting(f, 'rt2', () => change(f));
        await f.poll(undefined, profileDown);
        assert.deepEqual(f.posted, ['refresh-rt1']);
        assert.equal(f.status(), 'consume-busy');
        assert.equal(f.slot()?.dead, false);
        assert.equal(await f.slotToken(), 'refresh-rt2');
      });
    }

    it('does not post a second adopted token when Claude Code\'s login changed right after its adoption', async () => {
      const f = await rejectedSlot(['refresh-older']);
      await f.stash('older', 'older', 'inactive');
      f.now(NOW + 1);
      await f.stash('newer', 'newer', 'inactive');
      rightAfterAdopting(f, 'older', () => f.setLive(credential('older', EXPIRED)));
      await f.poll();
      assert.deepEqual(f.posted, ['refresh-rt1', 'refresh-newer']);
      assert.equal(f.status(), 'consume-busy');
      assert.equal(f.slot()?.dead, false);
    });

    const LATER = (NOW + 90_000) * 1000;
    for (const { name, held, adopt } of [
      { name: 'the login check stopped', adopt: async (f: RejectedSlot) => {
        rightAfterAdopting(f, 'rt2', async () => { if (f.posted.length === 1) await f.setLive(credential('relogin')); });
        await f.poll();
        assert.deepEqual(f.posted, ['refresh-rt1']);
      } },
      { name: 'an ambiguous answer left', held: true, adopt: async (f: RejectedSlot) => {
        await f.poll((token) => token === 'refresh-rt2' ? { status: 503, body: '' } : undefined);
        assert.deepEqual(f.posted, ['refresh-rt1', 'refresh-rt2']);
      } },
      { name: 'the owner restored', adopt: async (f: RejectedSlot) => {
        await f.slots.strikeDead('inactive', { reason: 'invalid_grant', struckFp: credentialLineage(credential('rt1', EXPIRED))!, ts: NOW * 1000 });
        await f.slots.restoreUnclaimed('foreign-stash', 'inactive');
      } },
    ] as { name: string; held?: boolean; adopt: (f: RejectedSlot) => Promise<void> }[]) {
      for (const { holder, uuid, live, spent: unlocked } of [
        { holder: 'this account\'s login', uuid: 'inactive', live: credential('rotated-from-rt2', LATER), spent: false },
        { holder: 'a login nobody can identify', uuid: undefined, live: credential('rotated-from-rt2', LATER), spent: false },
        { holder: 'an expired login nobody can identify', uuid: undefined, live: credential('rotated-from-rt2', EXPIRED), spent: false },
        { holder: 'another account\'s login', uuid: 'active', live: credential('relogin', LATER), spent: true },
      ]) {
        const spent = unlocked && !held;
        it(`${spent ? 'spends under Claude Code\'s locks' : 'does not spend'} a token ${name} in its slot while Claude Code holds ${holder}`, async () => {
          const f = await rejectedSlot(['refresh-rt2']);
          await f.stash('foreign-stash', 'rt2', 'inactive');
          await adopt(f);
          assert.equal(await f.slotToken(), 'refresh-rt2');
          const before = f.posted.length;
          await f.setLive(live);
          f.backoffOver();
          const { oauthRefreshLockDir } = claudeLockPaths({ configDir: f.paths.configHome, env: {} });
          const lockedAtPost: boolean[] = [];
          await f.poll(() => { lockedAtPost.push(existsSync(oauthRefreshLockDir)); return undefined; }, uuid === undefined ? profileDown : profile(uuid));
          assert.deepEqual(f.posted.slice(before), spent ? ['refresh-rt2'] : []);
          assert.deepEqual(lockedAtPost, spent ? [true] : []);
          assert.equal(f.status(), spent ? 'ok' : unlocked ? 'consume-held' : 'consume-busy');
          assert.equal(f.slot()?.dead, false);
          assert.equal(await f.slotToken(), spent ? 'next-refresh-rt2' : 'refresh-rt2');
        });
      }
    }

    it('judges a token that was adopted after the poll read the slot', async () => {
      const f = await rejectedSlot(['refresh-rt2']);
      await f.stash('foreign-stash', 'rt2', 'inactive');
      await f.setLive(credential('rotated-from-rt2'));
      let adopted = false;
      await f.poll(undefined, profile('inactive'), {
        withConsumeLock: async (fn) => {
          if (!adopted) {
            adopted = true;
            await f.slots.adoptIdentityStash('foreign-stash', 'inactive', credentialLineage(credential('rt1', EXPIRED))!);
          }
          return fn();
        },
      });
      assert.deepEqual(f.posted, []);
      assert.equal(f.status(), 'consume-busy');
      assert.equal(await f.slotToken(), 'refresh-rt2');
    });

    it('spends a successor of its own lineage while nobody can identify Claude Code\'s login', async () => {
      const f = await rejectedSlot(['refresh-next']);
      await f.stash('own-successor', 'next', 'inactive', credentialLineage(credential('rt1', EXPIRED))!, EXPIRED + 1);
      await f.slots.adoptStashedSuccessor('inactive');
      assert.equal(await f.slotToken(), 'refresh-next');
      await f.setLive(credential('relogin', LATER));
      await f.poll(undefined, profileDown);
      assert.deepEqual(f.posted, ['refresh-next']);
      assert.equal(await f.slotToken(), 'next-refresh-next');
    });

    it('holds a stash token an ambiguous answer left in the slot instead of trading it for an older stash', async () => {
      const f = await rejectedSlot(['refresh-older']);
      await f.stash('older', 'older', 'inactive');
      f.now(NOW + 1);
      await f.stash('newer', 'newer', 'inactive');
      await f.poll((token) => token === 'refresh-newer' ? { status: 503, body: '' } : undefined);
      assert.equal(await f.slotToken(), 'refresh-newer');
      f.backoffOver();
      await f.poll();
      assert.deepEqual(f.posted, ['refresh-rt1', 'refresh-newer']);
      assert.equal(await f.slotToken(), 'refresh-newer');
      assert.equal(f.status(), 'consume-held');
      assert.equal(f.slot()?.dead, false);
      assert.deepEqual(await f.stashes(), ['older']);
    });

    it('keeps a successor of an adopted token that its slot could not store, and continues from it at the next poll', async () => {
      const f = await rejectedSlot(['refresh-rt2', 'next-refresh-rt2']);
      await f.stash('foreign-stash', 'rt2', 'inactive');
      const set = f.backend.set.bind(f.backend);
      let full = true;
      f.backend.set = async (service, account, value) => {
        if (full && service === 'qlb:anthropic:inactive' && value.includes('next-refresh-rt2')) throw new Error('fixture keychain full');
        return set(service, account, value);
      };
      await f.poll();
      assert.equal(f.status(), 'consume-transient');
      assert.equal((await f.stashes()).length, 1);
      full = false;
      f.backoffOver();
      await f.poll();
      assert.deepEqual(f.posted, ['refresh-rt1', 'refresh-rt2', 'next-refresh-rt2']);
      assert.equal(await f.slotToken(), 'next-next-refresh-rt2');
    });

    it('holds the account when a successor of an adopted token could be stored nowhere', async () => {
      const f = await rejectedSlot(['refresh-rt2']);
      await f.stash('foreign-stash', 'rt2', 'inactive');
      const set = f.backend.set.bind(f.backend);
      f.backend.set = async (service, account, value) => {
        if (value.includes('next-refresh-rt2')) throw new Error('fixture keychain full');
        return set(service, account, value);
      };
      f.slots.stashUnclaimed = async () => { throw new Error('fixture stash full'); };
      await f.poll();
      assert.deepEqual(f.posted, ['refresh-rt1', 'refresh-rt2']);
      assert.equal(f.status(), 'consume-consume-gate-unpersisted');
      assert.equal(f.slot()?.dead, false);
      assert.equal(f.store.listUsagePolls('anthropic').inactive?.backoffUntil, NOW + 3600);
    });

    for (const { name, change } of [
      { name: 'Claude Code logged in with the stashed token',change: (f: RejectedSlot) => f.setLive(credential('rt2', EXPIRED)) },
      { name: 'Claude Code rotated its login', change: (f: RejectedSlot) => f.setLive(credential('rotated')) },
      { name: 'the account became the active login', change: async (f: RejectedSlot) => { f.store.setActiveLogin('anthropic', 'inactive', 'fixture', NOW); } },
    ]) {
      it(`neither adopts nor posts a stash when ${name} before its locks were taken`, async () => {
        const f = await rejectedSlot(['refresh-rt2']);
        await f.stash('foreign-stash', 'rt2', 'inactive');
        const a1 = scratchCredentialLocks();
        await f.poll(undefined, undefined, {
          withCredentialLocks: async (fn) => { await change(f); return a1(fn); },
        });
        assert.deepEqual(f.posted, ['refresh-rt1']);
        assert.equal(f.status(), 'consume-busy');
        assert.equal(f.slot()?.dead, false);
        assert.equal(await f.slotToken(), 'refresh-rt1');
        assert.deepEqual(await f.stashes(), ['foreign-stash']);
      });
    }

    it('keeps the slot and its stash while Claude Code holds its own locks, then spends the stash without sending the rejected token again', async () => {
      const f = await rejectedSlot(['refresh-rt2']);
      await f.stash('foreign-stash', 'rt2', 'inactive');
      await f.poll(undefined, undefined, { withCredentialLocks: async () => { throw new ClaudeCodeLockTimeout('fixture.lock'); } });
      assert.deepEqual(f.posted, ['refresh-rt1']);
      assert.equal(f.status(), 'consume-transient');
      assert.equal(f.slot()?.dead, false);
      assert.equal(await f.slotToken(), 'refresh-rt1');
      assert.deepEqual(await f.stashes(), ['foreign-stash']);
      f.backoffOver();
      await f.poll();
      assert.deepEqual(f.posted, ['refresh-rt1', 'refresh-rt2']);
      assert.equal(await f.slotToken(), 'next-refresh-rt2');
      assert.equal(f.slot()?.dead, false);
    });

    it('a held account with no stash stays held and sends nothing', async () => {
      const f = await rejectedSlot();
      await f.poll((token) => token === 'refresh-rt1' ? { status: 503, body: '' } : undefined);
      f.backoffOver();
      await f.poll();
      assert.deepEqual(f.posted, ['refresh-rt1']);
      assert.equal(f.status(), 'consume-held');
      assert.equal(f.slot()?.dead, false);
    });

    it('tries the newest tagged stash first and then the older one', async () => {
      const f = await rejectedSlot(['refresh-older']);
      await f.stash('stash-b-older', 'older', 'inactive');
      f.now(NOW + 1);
      await f.stash('stash-a-newer', 'newer', 'inactive');
      await f.poll();
      assert.deepEqual(f.posted, ['refresh-rt1', 'refresh-newer', 'refresh-older']);
      assert.equal(f.slot()?.dead, false);
      assert.equal(await f.slotToken(), 'next-refresh-older');
      assert.deepEqual(f.repository.relogins.filter((row) => row.kind === 'dead'), []);
    });

    it('strikes the slot only after every tagged stash was rejected', async () => {
      const f = await rejectedSlot();
      await f.stash('stash-1', 'rt2', 'inactive');
      f.now(NOW + 1);
      await f.stash('stash-2', 'rt3', 'inactive');
      await f.poll();
      assert.deepEqual(f.posted, ['refresh-rt1', 'refresh-rt3', 'refresh-rt2']);
      assert.equal(f.slot()?.dead, true);
      assert.equal(f.slot()?.deadReason, 'invalid_grant');
      assert.equal(f.status(), 'consume-dead');
    });

    for (const [name, accountId, consumedFp] of [
      ['tagged with another account', 'active', undefined],
      ['with no account tag', undefined, undefined],
      ['issued from another lineage', 'inactive', 'some-other-lineage'],
    ] as const) {
      it(`never spends a stash ${name}`, async () => {
        const f = await rejectedSlot(['refresh-rt2']);
        await f.stash('not-ours', 'rt2', accountId, consumedFp);
        await f.poll();
        assert.deepEqual(f.posted, ['refresh-rt1']);
        assert.equal(f.slot()?.dead, true);
        assert.equal(await f.slotToken(), 'refresh-rt1');
        assert.deepEqual(await f.stashes(), ['not-ours']);
      });
    }

    for (const { name, ambiguous, status } of [
      { name: 'a 503', ambiguous: () => ({ status: 503, body: '' }), status: 'consume-transient' },
      { name: 'a network error', ambiguous: () => { throw new Error('fixture network down'); }, status: 'consume-transient' },
      { name: 'an unusable 200', ambiguous: () => ({ status: 200, body: '{}' }), status: 'consume-transient' },
      { name: 'a 401 without an OAuth error', ambiguous: () => ({ status: 401, body: '{}' }), status: 'consume-transient' },
      { name: 'invalid_client', ambiguous: () => ({ status: 401, body: '{"error":"invalid_client"}' }), status: 'invalid_client' },
    ]) {
      it(`holds an adopted token after ${name} as it holds the slot's own: no later poll sends it again`, async () => {
        const afterAmbiguousAnswer = async (adopted: boolean) => {
          const f = await rejectedSlot();
          const token = adopted ? 'refresh-rt2' : 'refresh-rt1';
          if (adopted) await f.stash('foreign-stash', 'rt2', 'inactive');
          await f.poll((posted) => posted === token ? ambiguous() : undefined);
          assert.equal(f.slot()?.dead, false);
          assert.equal(f.status(), status);
          assert.equal(await f.slotToken(), token);
          const before = f.posted.length;
          await f.poll();
          assert.equal(f.posted.length, before);
          const backoffUntil = f.store.listUsagePolls('anthropic').inactive?.backoffUntil;
          f.backoffOver();
          await f.poll((posted) => posted === token
            ? { status: 200, body: JSON.stringify({ access_token: 'access-next', refresh_token: 'refresh-next', expires_in: 3600 }) } : undefined);
          return {
            backoffUntil, status: f.status(), dead: f.slot()?.dead,
            sentAgain: f.posted.slice(before),
            kept: await f.slotToken() === token,
          };
        };
        const own = await afterAmbiguousAnswer(false);
        assert.deepEqual(await afterAmbiguousAnswer(true), own);
        assert.deepEqual(own.sentAgain, []);
        assert.equal(own.status, 'consume-held');
        assert.equal(own.dead, false);
        assert.equal(own.kept, true);
      });
    }

    it('does not spend a stash that Claude Code is logged in with, and does not strike', async () => {
      const f = await rejectedSlot(['refresh-rt2']);
      await f.stash('foreign-stash', 'rt2', 'inactive');
      await f.backend.set(f.paths.keychainService, 'fixture', credential('rt2', EXPIRED));
      await f.poll();
      assert.deepEqual(f.posted, ['refresh-rt1']);
      assert.equal(f.slot()?.dead, false);
    });

    it('does not spend a stash once its account became the active login', async () => {
      const f = await rejectedSlot(['refresh-rt2']);
      await f.stash('foreign-stash', 'rt2', 'inactive');
      await f.poll((token) => {
        if (token === 'refresh-rt1') f.store.setActiveLogin('anthropic', 'inactive', 'fixture', NOW);
        return undefined;
      });
      assert.deepEqual(f.posted, ['refresh-rt1']);
      assert.equal(f.slot()?.dead, false);
    });

    it('leaves the slot alone when another process renewed it meanwhile', async () => {
      const f = await rejectedSlot(['refresh-rt2']);
      await f.stash('foreign-stash', 'rt2', 'inactive');
      await f.poll(async () => {
        await f.slots.writeSlot('inactive', credential('renewed'), { cause: 'fixture' });
        return undefined;
      });
      assert.deepEqual(f.posted, ['refresh-rt1']);
      assert.equal(f.slot()?.dead, false);
      assert.equal(await f.slotToken(), 'refresh-renewed');
      assert.deepEqual(await f.stashes(), ['foreign-stash']);
    });

    it('uses a stash whose access token is still valid without another refresh', async () => {
      const f = await rejectedSlot();
      await f.stash('foreign-stash', 'rt2', 'inactive', undefined, (NOW + 3600) * 1000);
      await f.poll();
      assert.deepEqual(f.posted, ['refresh-rt1']);
      assert.equal(f.slot()?.dead, false);
      assert.equal(f.usageGets('access-rt2'), 1);
      assert.equal(f.status(), 'ok');
    });

    it('defers instead of striking while a stash of its own cannot be read', async () => {
      const f = await rejectedSlot();
      await f.stash('foreign-stash', 'rt2', 'inactive');
      const get = f.backend.get.bind(f.backend);
      let rejected = false;
      f.backend.get = async (service, account) => {
        if (rejected && service.includes(':unclaimed:')) throw new Error('fixture keychain locked');
        return get(service, account);
      };
      await f.poll(() => { rejected = true; return undefined; });
      assert.deepEqual(f.posted, ['refresh-rt1']);
      assert.equal(f.slot()?.dead, false);
      assert.equal(f.status(), 'consume-stash-unreadable');
    });

    it('is not held up by an unreadable stash of another account', async () => {
      const f = await rejectedSlot(['refresh-rt2']);
      await f.stash('1-own-stash', 'rt2', 'inactive');
      await f.stash('2-other-stash', 'other', 'active');
      const get = f.backend.get.bind(f.backend);
      f.backend.get = async (service, account) => {
        if (service.endsWith(':2-other-stash')) throw new Error('fixture keychain locked');
        return get(service, account);
      };
      await f.poll();
      assert.deepEqual(f.posted, ['refresh-rt1', 'refresh-rt2']);
      assert.equal(f.status(), 'ok');
    });

    it('every mix of two stashes: strikes only when no own token works, and posts each own token at most once', async () => {
      const kinds = [
        { name: 'own', own: true, accountId: 'inactive', consumedFp: undefined },
        { name: 'other account', own: false, accountId: 'active', consumedFp: undefined },
        { name: 'untagged', own: false, accountId: undefined, consumedFp: undefined },
        { name: 'other lineage', own: false, accountId: 'inactive', consumedFp: 'some-other-lineage' },
      ];
      const verdicts = ['accept', 'reject', 'transient'] as const;
      const stashes = kinds.flatMap((kind) => verdicts.map((verdict) => ({ ...kind, verdict })));
      for (const older of stashes) for (const newer of stashes) {
        const label = `older ${older.name}/${older.verdict}, newer ${newer.name}/${newer.verdict}`;
        const f = await rejectedSlot();
        await f.stash('stash-older', 'older', older.accountId, older.consumedFp);
        f.now(NOW + 1);
        await f.stash('stash-newer', 'newer', newer.accountId, newer.consumedFp);
        await f.poll((token) => {
          const verdict = token === 'refresh-older' ? older.verdict : token === 'refresh-newer' ? newer.verdict : 'reject';
          if (verdict === 'reject') return undefined;
          return verdict === 'transient' ? { status: 503, body: '' }
            : { status: 200, body: JSON.stringify({ access_token: 'access-next', refresh_token: `next-${token}`, expires_in: 3600 }) };
        });
        const expected = ['refresh-rt1'];
        let end: 'accept' | 'transient' | 'reject' = 'reject';
        for (const [tag, candidate] of [['newer', newer], ['older', older]] as const) {
          if (!candidate.own || end !== 'reject') continue;
          expected.push(`refresh-${tag}`);
          end = candidate.verdict;
        }
        assert.deepEqual(f.posted, expected, label);
        assert.equal(f.slot()?.dead, end === 'reject', label);
        assert.equal(f.status(), end === 'accept' ? 'ok' : end === 'transient' ? 'consume-transient' : 'consume-dead', label);
      }
    });
  });

  it('a lineage-moved dead strike does not quarantine an inactive slot', async () => {
    const f = await fixture();
    await f.slots.writeSlot('inactive', credential('expired', (NOW - 1) * 1000), { cause: 'fixture' });
    skipActive(f);
    const deps = f.deps();
    deps.consumeDeps.postRefresh = async () => ({ status: 400, body: '{"error":"invalid_grant"}' });
    (f.slots as unknown as { strikeDead: () => Promise<'lineage-moved'> }).strikeDead = async () => 'lineage-moved';
    await pollAnthropic(deps);
    assert.equal(f.slots.getSlot('inactive')?.dead, false);
    assert.equal(f.store.listUsagePolls('anthropic').inactive?.lastStatus, 'consume-dead');
  });

  it('a dead inactive token whose strike fails is never posted again, and a later poll strikes it', async () => {
    const f = await fixture();
    await f.slots.writeSlot('inactive', credential('expired', (NOW - 1) * 1000), { cause: 'fixture' });
    skipActive(f);
    const deps = f.deps();
    let deadPosts = 0;
    deps.consumeDeps.postRefresh = async () => { deadPosts += 1; return { status: 400, body: '{"error":"invalid_grant"}' }; };
    const refusing = f.slots as unknown as { strikeDead?: () => Promise<never> };
    refusing.strikeDead = async () => { throw new Error('fixture store refuses'); };
    await pollAnthropic(deps);
    assert.equal(f.slots.getSlot('inactive')?.dead, false);
    f.now(f.store.listUsagePolls('anthropic').inactive!.nextDueAt!);
    await pollAnthropic(deps);
    assert.equal(f.slots.getSlot('inactive')?.dead, false);
    delete refusing.strikeDead;
    f.now(f.store.listUsagePolls('anthropic').inactive!.nextDueAt!);
    await pollAnthropic(deps);
    assert.equal(deadPosts, 1);
    assert.equal(f.slots.getSlot('inactive')?.dead, true);
    assert.equal(f.store.listUsagePolls('anthropic').inactive?.lastStatus, 'consume-dead');
  });

  it('records an unpersisted inactive successor as a failed consume without using it', async () => {
    const f = await fixture();
    await f.slots.writeSlot('inactive', credential('expired', (NOW - 1) * 1000), { cause: 'fixture' });
    skipActive(f);
    (f.slots as unknown as { writeSlot: () => Promise<void> }).writeSlot = async () => { throw new Error('fixture write failure'); };
    (f.slots as unknown as { stashUnclaimed: () => Promise<void> }).stashUnclaimed = async () => { throw new Error('fixture stash failure'); };
    await pollAnthropic(f.deps());
    const row = f.store.listUsagePolls('anthropic').inactive;
    assert.equal(row?.lastStatus, 'consume-consume-gate-unpersisted');
    assert.ok((row?.backoffUntil ?? 0) >= NOW + 3600);
    const db = (f.store as unknown as { db: { prepare: (sql: string) => { get: () => { detail: string } | undefined } } }).db;
    assert.equal(db.prepare("SELECT detail FROM switch_log WHERE detail = 'freshen-consume-gate-unpersisted'").get()?.detail, 'freshen-consume-gate-unpersisted');
    f.now(NOW + 3599);
    await pollAnthropic(f.deps());
    assert.equal(f.calls().posts, 1);
  });

  it('drops unconfigured scoped windows from returned accounts', async () => {
    const f = await fixture();
    f.store.writeUsagePollPlans('anthropic', {
      active: { nextDueAt: NOW + 300, pollIntervalS: 300 }, inactive: { nextDueAt: NOW + 300, pollIntervalS: 300 },
    });
    f.store.upsertSnapshot('active', '5h', { usedPct: 20, fetchedAt: NOW * 1000, source: 'poll', confidence: 'authoritative' });
    f.store.upsertSnapshot('active', '7d:Fable', { usedPct: 100, fetchedAt: NOW * 1000, source: 'poll', confidence: 'authoritative' });
    const accounts = await pollAnthropic({ ...f.deps(), models: [] });
    assert.equal(accounts.find((account) => account.accountId === 'active')?.buckets['7d:Fable'], undefined);
  });

  it('rechecks active ownership before refreshing an inactive candidate', async () => {
    const f = await fixture();
    await f.slots.writeSlot('inactive', credential('expired', (NOW - 1) * 1000), { cause: 'fixture' });
    skipActive(f);
    const readSlot = f.slots.readSlot.bind(f.slots);
    let switched = false;
    (f.slots as unknown as { readSlot: typeof f.slots.readSlot }).readSlot = async (accountId, options) => {
      const read = await readSlot(accountId, options);
      if (accountId === 'inactive' && !switched) {
        switched = true;
        f.store.setActiveLogin('anthropic', 'inactive', 'fixture', NOW);
      }
      return read;
    };
    await pollAnthropic(f.deps());
    assert.deepEqual(f.calls(), { gets: 0, posts: 0 });
  });

  it('never refreshes an inactive slot that shares Claude Code live lineage', async () => {
    const f = await fixture();
    const expired = credential('shared', (NOW - 1) * 1000);
    await f.slots.writeSlot('inactive', expired, { cause: 'fixture' });
    await f.backend.set(f.paths.keychainService, 'fixture', expired);
    skipActive(f);
    await pollAnthropic(f.deps());
    assert.deepEqual(f.calls(), { gets: 0, posts: 0 });
  });

  it('uses the live credential for an active usage poll', async () => {
    const f = await fixture();
    await f.backend.set(f.paths.keychainService, 'fixture', credential('live'));
    f.store.writeUsagePollPlans('anthropic', { inactive: { nextDueAt: NOW + 300, pollIntervalS: 300 } });
    let servedLive = false;
    const deps = f.deps();
    deps.getUsage = async (accessToken) => {
      servedLive = accessToken === 'access-live';
      return { status: 200, body: JSON.stringify({ five_hour: { utilization: 20 }, seven_day: { utilization: 10 } }) };
    };
    await pollAnthropic(deps);
    assert.equal(servedLive, true);
  });

  it('an unknown credential that replaces the expired live login during recovery is never used for usage', async () => {
    const f = await fixture();
    const expired = credential('active', (NOW - 1) * 1000);
    const foreign = credential('foreign');
    await f.slots.writeSlot('active', expired, { cause: 'fixture' });
    await f.backend.set(f.paths.keychainService, 'fixture', expired);
    f.store.writeUsagePollPlans('anthropic', { inactive: { nextDueAt: NOW + 300, pollIntervalS: 300 } });
    const deps = f.deps();
    const lockedDeps = deps.fetchActiveDeps as typeof deps.fetchActiveDeps & {
      withConsumeLock?: <T>(fn: () => Promise<T>, options?: { timeoutMs?: number }) => Promise<T>;
      readLiveIdentity?: () => LiveIdentity | null;
    };
    lockedDeps.readLiveIdentity = () => ({ accountId: 'active', email: 'active@example.test', orgUuid: 'active-org' });
    lockedDeps.withConsumeLock = async (fn) => {
      await f.backend.set(f.paths.keychainService, 'fixture', foreign);
      return fn();
    };
    deps.resyncDeps.readLiveIdentity = () => ({ accountId: 'active', email: 'active@example.test', orgUuid: 'active-org' });
    deps.resyncDeps.getProfile = async () => ({ status: 500, body: '' });
    const usageTokens: string[] = [];
    const getUsage = deps.getUsage;
    deps.getUsage = async (accessToken) => { usageTokens.push(accessToken); return getUsage(accessToken); };

    await pollAnthropic(deps);

    assert.deepEqual(usageTokens, []);
    assert.equal(f.store.listUsagePolls('anthropic').active?.lastStatus, 'token-expired');
    assert.deepEqual(f.store.getAllSnapshots('active'), {});
  });

  const recordLiveAsSlotPredecessor = (f: Awaited<ReturnType<typeof fixture>>, live: string) => f.store.recordLineage({
    ts: NOW * 1000, provider: 'anthropic', accountId: 'active', fromFp: credentialLineage(live), toFp: credentialLineage(credential('active'))!,
    cause: 'post', by: 'qlb-auto', evidence: 'post',
  });

  it('records usage when an expired live predecessor of the active slot is restored from the slot backup', async () => {
    const f = await fixture();
    const stranded = credential('stranded', (NOW - 1) * 1000);
    await f.backend.set(f.paths.keychainService, 'fixture', stranded);
    recordLiveAsSlotPredecessor(f, stranded);
    f.store.writeUsagePollPlans('anthropic', { inactive: { nextDueAt: NOW + 300, pollIntervalS: 300 } });
    const deps = f.deps();
    const fetchDeps = deps.fetchActiveDeps as typeof deps.fetchActiveDeps & {
      readLiveIdentity?: () => LiveIdentity | null;
    };
    fetchDeps.readLiveIdentity = () => ({ accountId: 'active', email: 'active@example.test', orgUuid: 'active-org' });

    await pollAnthropic(deps);

    assert.equal(f.store.listUsagePolls('anthropic').active?.lastStatus, 'ok');
    assert.equal(f.store.getAllSnapshots('active')['5h']?.usedPct, 20);
  });

  it('leaves an expired unknown live login and the active slot alone when no lineage orders them, and records token-expired', async () => {
    const f = await fixture();
    const unknown = credential('unknown', (NOW - 1) * 1000);
    await f.backend.set(f.paths.keychainService, 'fixture', unknown);
    f.store.writeUsagePollPlans('anthropic', { inactive: { nextDueAt: NOW + 300, pollIntervalS: 300 } });
    const deps = f.deps();
    const fetchDeps = deps.fetchActiveDeps as typeof deps.fetchActiveDeps & {
      readLiveIdentity?: () => LiveIdentity | null;
    };
    fetchDeps.readLiveIdentity = () => ({ accountId: 'active', email: 'active@example.test', orgUuid: 'active-org' });

    await pollAnthropic(deps);

    assert.equal(f.store.listUsagePolls('anthropic').active?.lastStatus, 'token-expired');
    assert.deepEqual(f.store.getAllSnapshots('active'), {});
    assert.equal(f.calls().posts, 0);
    assert.equal(await f.backend.get(f.paths.keychainService, 'fixture'), unknown);
    assert.equal((await f.slots.readSlot('active')).credential, credential('active'));
  });

  it('records usage when an expired active slot posts a successor from its backup', async () => {
    const f = await fixture();
    await f.slots.writeSlot('active', credential('active', (NOW - 1) * 1000), { cause: 'fixture' });
    const stranded = credential('stranded', (NOW - 2) * 1000);
    await f.backend.set(f.paths.keychainService, 'fixture', stranded);
    recordLiveAsSlotPredecessor(f, stranded);
    f.store.writeUsagePollPlans('anthropic', { inactive: { nextDueAt: NOW + 300, pollIntervalS: 300 } });
    const deps = f.deps();
    const fetchDeps = deps.fetchActiveDeps as typeof deps.fetchActiveDeps & {
      readLiveIdentity?: () => LiveIdentity | null;
    };
    fetchDeps.readLiveIdentity = () => ({ accountId: 'active', email: 'active@example.test', orgUuid: 'active-org' });
    deps.fetchActiveDeps.postRefresh = async () => ({
      status: 200,
      body: JSON.stringify({ access_token: 'access-successor', refresh_token: 'refresh-successor', expires_in: 3600 }),
    });

    await pollAnthropic(deps);

    assert.equal(f.store.listUsagePolls('anthropic').active?.lastStatus, 'ok');
    assert.equal(f.store.getAllSnapshots('active')['5h']?.usedPct, 20);
  });

  it('a foreign live credential with a profile 500 records live-unattributed and no usage under the active account', async () => {
    const f = await fixture();
    await f.backend.set(f.paths.keychainService, 'fixture', credential('foreign'));
    f.store.writeUsagePollPlans('anthropic', { inactive: { nextDueAt: NOW + 300, pollIntervalS: 300 } });
    const deps = f.deps();
    deps.resyncDeps.readLiveIdentity = () => ({ accountId: 'active', email: 'active@example.test', orgUuid: 'active-org' });
    deps.resyncDeps.getProfile = async () => ({ status: 500, body: '' });

    await pollAnthropic(deps);

    assert.equal(f.store.listUsagePolls('anthropic').active?.lastStatus, 'live-unattributed');
    assert.deepEqual(f.store.getAllSnapshots('active'), {});
  });

  it('a foreign live credential with a mismatching profile records foreign-credential and 0 POSTs', async () => {
    const f = await fixture();
    await f.backend.set(f.paths.keychainService, 'fixture', credential('foreign'));
    f.store.writeUsagePollPlans('anthropic', { inactive: { nextDueAt: NOW + 300, pollIntervalS: 300 } });
    const deps = f.deps();
    deps.resyncDeps.readLiveIdentity = () => ({ accountId: 'active', email: 'active@example.test', orgUuid: 'active-org' });
    deps.resyncDeps.getProfile = async () => ({ status: 200, body: JSON.stringify({ account: { uuid: 'other-account' } }) });

    await pollAnthropic(deps);

    assert.equal(f.store.listUsagePolls('anthropic').active?.lastStatus, 'foreign-credential');
    assert.equal(f.calls().posts, 0);
  });

  it('a same-account rotation attributed by the probe in the same pass records usage', async () => {
    const f = await fixture();
    const rotated = credential('active-rotated');
    await f.backend.set(f.paths.keychainService, 'fixture', rotated);
    f.store.writeUsagePollPlans('anthropic', { inactive: { nextDueAt: NOW + 300, pollIntervalS: 300 } });
    const deps = f.deps();
    deps.resyncDeps.readLiveIdentity = () => ({ accountId: 'active', email: 'active@example.test', orgUuid: 'active-org' });
    deps.resyncDeps.getProfile = async () => ({ status: 200, body: JSON.stringify({ account: { uuid: 'active' }, organization: { uuid: 'active-org' } }) });

    await pollAnthropic(deps);

    assert.equal(f.store.listUsagePolls('anthropic').active?.lastStatus, 'ok');
    assert.equal(f.store.getAllSnapshots('active')['5h']?.usedPct, 20);
    assert.equal(f.slots.getSlot('active')?.fingerprint, credentialLineage(rotated));
  });

  it('a re-logged-in slot is polled again', async () => {
    const f = await fixture();
    await f.slots.writeSlot('inactive', credential('expired', (NOW - 1) * 1000), { cause: 'fixture' });
    skipActive(f);
    const deps = f.deps();
    deps.consumeDeps.postRefresh = async () => ({ status: 400, body: '{"error":"invalid_grant"}' });
    await pollAnthropic(deps);
    assert.equal(f.slots.getSlot('inactive')?.dead, true);
    await f.slots.writeSlot('inactive', credential('relogged'), { cause: 'fixture-relogin' });
    const dueAt = f.store.listUsagePolls('anthropic').inactive?.nextDueAt;
    assert.ok(dueAt !== undefined);
    f.now(dueAt!);
    await pollAnthropic(deps);
    assert.equal(f.store.listUsagePolls('anthropic').inactive?.lastStatus, 'ok');
  });

  it('a throttled active becomes unknown during its provider backoff', async () => {
    const f = await fixture();
    f.store.writeUsagePollPlans('anthropic', { inactive: { nextDueAt: NOW + 10_000, pollIntervalS: 300 } });
    await pollAnthropic(f.deps());
    const dueAt = f.store.listUsagePolls('anthropic').active?.nextDueAt;
    assert.ok(dueAt !== undefined);
    f.now(dueAt!);
    f.response({ status: 429, body: 'rate limited', retryAfterS: 3600 });
    await pollAnthropic(f.deps());
    const blockUntil = f.store.listUsagePolls('anthropic').active?.backoffUntil;
    assert.ok(blockUntil !== undefined);
    f.now(blockUntil! - 1);
    const accounts = await pollAnthropic(f.deps());
    assert.equal(accounts.find((account) => account.accountId === 'active')?.buckets['5h'], undefined);
  });

  it('an active hard sentinel does not extend the last reading past 180 s', async () => {
    const f = await fixture();
    f.store.writeUsagePollPlans('anthropic', { inactive: { nextDueAt: NOW + 10_000, pollIntervalS: 300 } });
    await pollAnthropic(f.deps());
    const dueAt = f.store.listUsagePolls('anthropic').active?.nextDueAt;
    assert.ok(dueAt !== undefined);
    await f.slots.writeSlot('active', credential('expired-active', (NOW - 1) * 1000), { cause: 'fixture' });
    f.now(dueAt!);
    await pollAnthropic(f.deps());
    f.now(dueAt! + 181);
    const accounts = await pollAnthropic(f.deps());
    assert.equal(accounts.find((account) => account.accountId === 'active')?.buckets['5h'], undefined);
  });

  it('fails over after hard active identity failures', async () => {
    for (const status of ['foreign-credential', 'http-401', 'refresh-held']) {
      const f = await fixture();
      f.store.setConfig('autoswitch.unhealthyTicks', '1');
      f.store.upsertSnapshot('active', '5h', {
        usedPct: 20, fetchedAt: (NOW - 181) * 1000, source: 'provider-poll', confidence: 'authoritative',
      });
      f.store.upsertSnapshot('inactive', '5h', {
        usedPct: 10, fetchedAt: NOW * 1000, source: 'provider-poll', confidence: 'authoritative',
      });
      f.store.recordUsagePollResult('anthropic', 'active', { attemptedAt: NOW, status });

      const result = await anthropicTick({ store: f.store, slots: f.slots, now: () => NOW * 1000, dryRun: true });

      assert.equal(result.decision.kind, 'switch', status);
      if (result.decision.kind === 'switch') assert.equal(result.decision.reason, 'failover', status);
    }
  });

  it('does not switch to an account whose refresh token is held (SAN-255)', async () => {
    const target = async (status: string) => {
      const f = await fixture();
      f.store.upsertSnapshot('active', '5h', {
        usedPct: 99, fetchedAt: NOW * 1000, source: 'provider-poll', confidence: 'authoritative',
      });
      f.store.upsertSnapshot('inactive', '5h', {
        usedPct: 10, fetchedAt: (NOW - 181) * 1000, source: 'provider-poll', confidence: 'authoritative',
      });
      f.store.recordUsagePollResult('anthropic', 'inactive', { attemptedAt: NOW, status });
      const { decision } = await anthropicTick({ store: f.store, slots: f.slots, now: () => NOW * 1000, dryRun: true });
      return decision.kind === 'switch' ? decision.targetId : undefined;
    };
    assert.equal(await target('consume-transient'), 'inactive');
    assert.equal(await target('consume-held'), undefined);
  });

  it('does not switch to an account a switch freshen left held while its readings are still fresh (SAN-255)', async () => {
    const target = async (held: boolean) => {
      const home = mkdtempSync(join(tmpdir(), 'qlb-auto-anthropic-held-'));
      const store = openStore(join(home, 'qlb.db'));
      const slots = new ClaudeSlots({
        backend: new MockKeychain(), repository: SqliteClaudeSlotRepository.open(store.dbPath), stashDir: join(home, 'unclaimed'), now: () => NOW * 1000,
      });
      for (const [index, accountId] of ['active', 'inactive'].entries()) {
        await slots.createSlot({ accountId, credential: credential(accountId), slotNum: index + 1, source: 'fixture' });
        store.upsertSnapshot(accountId, '5h', {
          usedPct: accountId === 'active' ? 99 : 10, fetchedAt: NOW * 1000, source: 'provider-poll', confidence: 'authoritative',
        });
      }
      store.setActiveLogin('anthropic', 'active', 'fixture', NOW);
      store.recordUsagePollResult('anthropic', 'inactive', { attemptedAt: NOW, status: 'ok' });
      if (held) await slots.beginSpend('inactive', slots.getSlot('inactive')!.fingerprint!, NOW * 1000);
      const { decision } = await anthropicTick({ store, slots, now: () => NOW * 1000, dryRun: true });
      return decision.kind === 'switch' ? decision.targetId : undefined;
    };
    assert.equal(await target(false), 'inactive');
    assert.equal(await target(true), undefined);
  });

  it('keeps polling and repairs a same-account Claude Code rotation across many ticks', async () => {
    const f = await fixture();
    const rotated = credential('active-rotated', (NOW + 7_200) * 1000);
    await f.backend.set(f.paths.keychainService, 'fixture', rotated);
    f.store.writeUsagePollPlans('anthropic', { inactive: { nextDueAt: NOW + 10_000, pollIntervalS: 300 } });
    const deps = f.deps();
    deps.resyncDeps.readLiveIdentity = () => ({ accountId: 'active', email: 'active@example.test', orgUuid: 'active-org' });
    deps.resyncDeps.getProfile = async () => ({ status: 200, body: JSON.stringify({ account: { uuid: 'active' }, organization: { uuid: 'active-org' } }) });
    for (let tick = 0; tick < 45; tick += 1) {
      f.now(NOW + tick * 60);
      const accounts = await pollAnthropic(deps);
      assert.equal(f.store.getActiveLogin('anthropic')?.accountId, 'active');
      assert.equal(accounts.find((account) => account.accountId === 'active')?.buckets['5h']?.usedPct, 20);
    }
    assert.ok(f.calls().gets > 1);
    assert.equal(f.calls().posts, 0);
    assert.equal(f.slots.getSlot('active')?.fingerprint, credentialLineage(rotated));
  });

  it('discards an active reading when the active account changes during its poll', async () => {
    const f = await fixture();
    const deps = f.deps();
    let requests = 0;
    deps.getUsage = async () => {
      requests += 1;
      f.store.setActiveLogin('anthropic', 'inactive', 'fixture', NOW);
      return { status: 200, body: JSON.stringify({ five_hour: { utilization: 20 }, seven_day: { utilization: 10 } }) };
    };
    await pollAnthropic(deps);
    assert.equal(requests, 1);
    assert.deepEqual(f.store.listUsagePolls('anthropic'), {});
    assert.deepEqual(f.store.getAllSnapshots('active'), {});
    assert.deepEqual(f.store.getAllSnapshots('inactive'), {});
  });

  it('a spend-guard skip yields to the next inactive candidate', async () => {
    const f = await fixture();
    const shared = credential('shared', (NOW - 1) * 1000);
    await f.slots.writeSlot('inactive', shared, { cause: 'fixture' });
    await f.backend.set(f.paths.keychainService, 'fixture', shared);
    await f.slots.createSlot({ accountId: 'other', credential: credential('other'), email: 'other@example.test', orgUuid: 'other-org', slotNum: 3, source: 'fixture' });
    skipActive(f);
    await pollAnthropic(f.deps());
    f.now(NOW + 1);
    await pollAnthropic(f.deps());
    assert.equal(f.store.listUsagePolls('anthropic').other?.lastStatus, 'ok');
  });

  it('an unreadable live credential fails closed before inactive spend', async () => {
    const f = await fixture();
    await f.slots.writeSlot('inactive', credential('expired', (NOW - 1) * 1000), { cause: 'fixture' });
    skipActive(f);
    const deps = f.deps();
    deps.fetchActiveDeps.live.backend.get = async () => { throw new Error('fixture unreadable'); };
    await pollAnthropic(deps);
    assert.equal(f.calls().posts, 0);
  });

  it('does not spend an expired inactive slot when no active row exists', async () => {
    const f = await fixture();
    await f.slots.writeSlot('inactive', credential('expired', (NOW - 1) * 1000), { cause: 'fixture' });
    await f.backend.set(f.paths.keychainService, 'fixture', credential('rotated-live'));
    f.store.setActiveLogin('anthropic', null, 'fixture', NOW);
    f.store.writeUsagePollPlans('anthropic', { active: { nextDueAt: NOW + 300, pollIntervalS: 300 } });
    await pollAnthropic(f.deps());
    assert.deepEqual(f.calls(), { gets: 0, posts: 0 });
  });

  it('records inactive invalid_client for the doctor check', async () => {
    const f = await fixture();
    await f.slots.writeSlot('inactive', credential('expired', (NOW - 1) * 1000), { cause: 'fixture' });
    skipActive(f);
    const deps = f.deps();
    deps.consumeDeps.postRefresh = async () => ({ status: 400, body: '{"error":"invalid_client"}' });
    await pollAnthropic(deps);
    assert.equal(f.store.listUsagePolls('anthropic').inactive?.lastStatus, 'invalid_client');
  });

  it('a 429 hold makes every auto quota bucket unknown', async () => {
    const f = await fixture();
    f.store.writeUsagePollPlans('anthropic', {
      active: { nextDueAt: NOW + 10_000, pollIntervalS: 10_000 }, inactive: { nextDueAt: NOW + 10_000, pollIntervalS: 10_000 },
    });
    for (const [label, resetAt] of [['5h', NOW + 86_400], ['7d', NOW + 172_800], ['7d:Fable', NOW - 1]] as const) {
      f.store.upsertSnapshot('active', label, { usedPct: 20, fetchedAt: (NOW - 301) * 1000, resetAt: resetAt * 1000, source: 'poll', confidence: 'authoritative' });
    }
    f.store.recordUsagePollResult('anthropic', 'active', { attemptedAt: NOW, status: 'http-429', http429: true });

    const active = (await pollAnthropic({ ...f.deps(), models: ['opus'] })).find((account) => account.accountId === 'active');
    assert.equal(active?.buckets['5h'], undefined);
    assert.equal(active?.buckets['7d'], undefined);
  });

  it('keeps failed-poll snapshots for status but not auto', async () => {
    const f = await fixture();
    f.store.writeUsagePollPlans('anthropic', {
      active: { nextDueAt: NOW + 10_000, pollIntervalS: 10_000 }, inactive: { nextDueAt: NOW + 10_000, pollIntervalS: 10_000 },
    });
    f.store.upsertSnapshot('active', '5h', { usedPct: 20, fetchedAt: NOW * 1000, resetAt: (NOW + 86_400) * 1000, source: 'poll', confidence: 'authoritative' });
    f.store.upsertSnapshot('active', '7d', { usedPct: 10, fetchedAt: NOW * 1000, resetAt: (NOW + 172_800) * 1000, source: 'poll', confidence: 'authoritative' });
    f.store.upsertSnapshot('active', '7d:Fable', { usedPct: 100, fetchedAt: (NOW - 301) * 1000, resetAt: (NOW - 1) * 1000, source: 'poll', confidence: 'authoritative' });
    f.store.recordUsagePollResult('anthropic', 'active', { attemptedAt: NOW, status: 'http-429', http429: true });

    const auto = (await pollAnthropic({ ...f.deps(), models: ['all'] })).find((account) => account.accountId === 'active');
    const status = anthropicStoreSnapshots(f.slots.listSlots(), f.store, NOW).snapshots.find((snapshot) => snapshot.accountId === 'active');
    assert.equal(auto?.buckets['5h'], undefined);
    assert.equal(auto?.buckets['7d'], undefined);
    assert.equal(auto?.buckets['7d:Fable'], undefined);
    assert.equal(status?.buckets['5h']?.usedPct, 20);
    assert.equal(status?.buckets['7d']?.usedPct, 10);
    assert.equal(status?.buckets['7d:Fable'], undefined);
  });

  it('a 5h reset during a 429 hold still drops the snapshot', async () => {
    const f = await fixture();
    f.store.writeUsagePollPlans('anthropic', {
      active: { nextDueAt: NOW + 10_000, pollIntervalS: 10_000 }, inactive: { nextDueAt: NOW + 10_000, pollIntervalS: 10_000 },
    });
    f.store.upsertSnapshot('active', '5h', { usedPct: 20, fetchedAt: (NOW - 301) * 1000, resetAt: NOW * 1000 - 1, source: 'poll', confidence: 'authoritative' });
    f.store.upsertSnapshot('active', '7d', { usedPct: 10, fetchedAt: (NOW - 301) * 1000, resetAt: (NOW + 86_400) * 1000, source: 'poll', confidence: 'authoritative' });
    f.store.recordUsagePollResult('anthropic', 'active', { attemptedAt: NOW - 301, status: 'http-429', http429: true });
    const accounts = await pollAnthropic(f.deps());
    assert.deepEqual(accounts.find((account) => account.accountId === 'active')?.buckets, {});
  });

  it('keeps last_429_at after a later successful poll', async () => {
    const f = await fixture();
    skipActive(f);
    f.response({ status: 429, body: 'rate limited' });
    await pollAnthropic(f.deps());
    const dueAt = f.store.listUsagePolls('anthropic').inactive?.nextDueAt;
    assert.ok(dueAt !== undefined);
    f.now(dueAt!);
    f.response({ status: 200, body: JSON.stringify({ five_hour: { utilization: 20 }, seven_day: { utilization: 10 } }) });
    await pollAnthropic(f.deps());
    assert.equal(f.store.listUsagePolls('anthropic').inactive?.last429At, NOW);
  });

  it('persists Retry-After as a due-candidate backoff', async () => {
    const f = await fixture();
    skipActive(f);
    f.response({ status: 429, body: 'rate limited', retryAfterS: 3000 });
    await pollAnthropic(f.deps());
    const row = f.store.listUsagePolls('anthropic').inactive;
    assert.ok((row?.backoffUntil ?? 0) >= NOW + 3000);
    f.now(NOW + 2999);
    f.store.writeUsagePollPlans('anthropic', { active: { nextDueAt: NOW + 3299, pollIntervalS: 300 } });
    await pollAnthropic(f.deps());
    assert.equal(f.calls().gets, 1);
  });
});

describe('the five_hour window of a Claude usage response', () => {
  const resetsAt = new Date((NOW + 3600) * 1000).toISOString();

  async function afterPoll(body: unknown) {
    const f = await fixture();
    f.response({ status: 200, body: JSON.stringify(body) });
    await pollAnthropic(f.deps());
    const status = anthropicStoreSnapshots(f.slots.listSlots(), f.store, NOW).snapshots.find((snapshot) => snapshot.accountId === 'active');
    assert.ok(status);
    const { decision } = await anthropicTick({ store: f.store, slots: f.slots, now: () => NOW * 1000, dryRun: true });
    return { status, fiveHour: statusRowsForAccount(status, NOW * 1000)[0], decision };
  }

  it('reads five_hour: null as an account with no 5-hour limit', async () => {
    const { status, fiveHour, decision } = await afterPoll({ five_hour: null, seven_day: { utilization: 40, resets_at: resetsAt } });
    assert.equal(status.noFiveHourLimit, true);
    assert.equal(fiveHour?.window, '5h');
    assert.equal(fiveHour?.detail, 'no 5-hour limit reported by anthropic');
    assert.equal(decision.kind, 'stay');
    if (decision.kind === 'stay') assert.equal(decision.reason, 'below-threshold');
  });

  it('reads utilization: null as unknown usage, never as 0%', async () => {
    const { status, fiveHour, decision } = await afterPoll({ five_hour: { utilization: null, resets_at: resetsAt } });
    assert.equal(status.noFiveHourLimit, undefined);
    assert.equal(status.buckets['5h']?.usedPct, null);
    assert.equal(fiveHour?.used, 'unknown');
    assert.match(fiveHour?.detail ?? '', /^unknown used {2}unknown left/);
    assert.equal(decision.kind, 'stay');
    if (decision.kind === 'stay') assert.equal(decision.reason, 'unknown');
  });

  it('shows a measured 5-hour window as its percentage', async () => {
    const { status, fiveHour } = await afterPoll({ five_hour: { utilization: 12, resets_at: resetsAt }, seven_day: { utilization: 40, resets_at: resetsAt } });
    assert.equal(status.noFiveHourLimit, undefined);
    assert.equal(fiveHour?.used, '12%');
  });

  for (const [name, body] of [
    ['a malformed utilization', { five_hour: { utilization: '12' }, seven_day: { utilization: 40 } }],
    ['an empty window', { five_hour: {}, seven_day: { utilization: 40 } }],
    ['no five_hour key', { seven_day: { utilization: 40 } }],
  ] as const) {
    it(`reads ${name} as unknown 5-hour usage, never as no limit`, async () => {
      const { status, fiveHour } = await afterPoll(body);
      assert.equal(status.noFiveHourLimit, undefined);
      assert.equal(fiveHour?.used, 'unknown');
    });
  }

  async function pollAt(f: Awaited<ReturnType<typeof fixture>>, atS: number, response: { status: number; body: string }) {
    f.now(atS);
    f.response(response);
    f.store.writeUsagePollPlans('anthropic', { active: { nextDueAt: atS, pollIntervalS: 300 } });
    await pollAnthropic(f.deps());
  }

  function current(f: Awaited<ReturnType<typeof fixture>>) {
    const status = anthropicStoreSnapshots(f.slots.listSlots(), f.store, NOW).snapshots.find((snapshot) => snapshot.accountId === 'active');
    assert.ok(status);
    const auto = freshAnthropicAccounts(f.slots.listSlots(), f.store, f.store.listUsagePolls('anthropic'), NOW, [])
      .find((account) => account.accountId === 'active');
    return { status, fiveHour: statusRowsForAccount(status, NOW * 1000)[0], auto };
  }

  for (const [name, earlierS] of [['a later second', NOW - 60], ['the same second', NOW]] as const) {
    it(`lets a no-limit poll in ${name} replace every earlier window`, async () => {
      const f = await fixture();
      await pollAt(f, earlierS, { status: 200, body: JSON.stringify({ five_hour: { utilization: 80 }, seven_day: { utilization: 40 } }) });
      await pollAt(f, NOW, { status: 200, body: JSON.stringify({ five_hour: null }) });
      const { status, fiveHour, auto } = current(f);
      assert.deepEqual(status.buckets, {});
      assert.equal(status.error, undefined);
      assert.equal(fiveHour?.detail, 'no 5-hour limit reported by anthropic');
      assert.deepEqual(auto?.buckets, {});
    });
  }

  it('lets an unknown 5-hour reading in the same second replace a measured one', async () => {
    const f = await fixture();
    await pollAt(f, NOW, { status: 200, body: JSON.stringify({ five_hour: { utilization: 95 } }) });
    await pollAt(f, NOW, { status: 200, body: JSON.stringify({ five_hour: { utilization: null } }) });
    const { fiveHour, auto } = current(f);
    assert.equal(fiveHour?.used, 'unknown');
    assert.deepEqual(auto?.buckets, { '5h': { usedPct: null } });
  });

  it('does not show no limit once a later poll of the account fails', async () => {
    const f = await fixture();
    await pollAt(f, NOW - 30, { status: 200, body: JSON.stringify({ five_hour: null, seven_day: { utilization: 40 } }) });
    await pollAt(f, NOW, { status: 500, body: '' });
    const { status, fiveHour } = current(f);
    assert.equal(status.noFiveHourLimit, undefined);
    assert.notEqual(fiveHour?.detail, 'no 5-hour limit reported by anthropic');
  });

  async function racePolls(firstStartS: number, secondStartS: number) {
    const f = await fixture();
    f.store.writeUsagePollPlans('anthropic', {
      active: { nextDueAt: firstStartS, pollIntervalS: 300 },
      inactive: { nextDueAt: NOW + 3600, pollIntervalS: 300 },
    });
    let releaseFirst!: (value: { status: number; body: string }) => void;
    let firstAwaitsUsage!: () => void;
    const awaitingUsage = new Promise<void>((resolve) => { firstAwaitsUsage = resolve; });
    f.now(firstStartS);
    const firstDeps = f.deps();
    firstDeps.getUsage = async () => {
      firstAwaitsUsage();
      return new Promise((resolve) => { releaseFirst = resolve; });
    };
    const first = pollAnthropic(firstDeps);
    await awaitingUsage;
    f.now(secondStartS);
    f.response({ status: 200, body: JSON.stringify({ five_hour: null, seven_day: { utilization: 30 } }) });
    await pollAnthropic(f.deps());
    const committed = f.store.listUsagePolls('anthropic').active;
    releaseFirst({ status: 200, body: JSON.stringify({ five_hour: { utilization: 80 }, seven_day: { utilization: 10 } }) });
    await first;
    return { f, committed };
  }

  for (const [name, firstStartS] of [['an earlier second', NOW - 1], ['the same second', NOW]] as const) {
    it(`keeps a newer poll when one started in ${name} completes late`, async () => {
      const { f, committed } = await racePolls(firstStartS, NOW);
      assert.deepEqual(f.store.listUsagePolls('anthropic').active, committed);
      assert.deepEqual(Object.keys(f.store.getAllSnapshots('active')), ['7d']);
      assert.equal(f.store.getAllSnapshots('active')['7d']?.usedPct, 30);
      assert.equal(current(f).fiveHour?.detail, 'no 5-hour limit reported by anthropic');
    });
  }
});

describe('a Claude usage poll of a slot whose stored login is gone', () => {
  const LATER = NOW + 200;

  async function pollAfterReading(scenario: SlotItemScenario, accountId: 'active' | 'inactive') {
    const slot = scenario.make(qlbKeychainService('anthropic', accountId));
    const f = await fixture(undefined, slot.backend);
    const other = accountId === 'active' ? 'inactive' : 'active';
    f.store.writeUsagePollPlans('anthropic', { [other]: { nextDueAt: NOW + 10_000, pollIntervalS: 300 } });
    await pollAnthropic(f.deps());
    assert.equal(f.store.listUsagePolls('anthropic')[accountId]?.lastStatus, 'ok');
    await slot.breakRead();
    f.now(LATER);
    f.store.writeUsagePollPlans('anthropic', {
      [accountId]: { nextDueAt: LATER, pollIntervalS: 300 },
      [other]: { nextDueAt: LATER + 10_000, pollIntervalS: 300 },
    });
    const accounts = await pollAnthropic(f.deps());
    const poll = f.store.listUsagePolls('anthropic')[accountId];
    return {
      status: poll?.lastStatus,
      nextDueAt: poll?.nextDueAt,
      buckets: accounts.find((account) => account.accountId === accountId)?.buckets,
      usageRequests: f.usageGets(`access-${accountId}`),
    };
  }

  for (const accountId of ['active', 'inactive'] as const) {
    for (const scenario of removedSlotItem) {
      it(`records the ${accountId} slot as slot-removed, stops serving its reading and keeps the failure schedule (${scenario.label})`, async () => {
        const removed = await pollAfterReading(scenario, accountId);
        const unreadable = await pollAfterReading(unreadableSlotItem[0], accountId);
        assert.equal(removed.status, 'slot-removed');
        assert.deepEqual(removed.buckets, {});
        assert.equal(removed.usageRequests, 1);
        assert.equal(removed.nextDueAt, unreadable.nextDueAt);
        assert.ok(removed.nextDueAt! > LATER);
      });
    }

    for (const scenario of unreadableSlotItem) {
      it(`keeps the ${accountId} slot slot-unreadable for ${scenario.label}`, async () => {
        const unreadable = await pollAfterReading(scenario, accountId);
        assert.equal(unreadable.status, 'slot-unreadable');
        assert.deepEqual(unreadable.buckets, {});
      });
    }
  }
});

describe('auto anthropic ranks unknown usage after known usage', () => {
  async function threeSlots() {
    const f = await fixture();
    await f.slots.createSlot({ accountId: 'third', credential: credential('third'), email: 'third@example.test', orgUuid: 'third-org', slotNum: 3, source: 'fixture' });
    return f;
  }
  const seed = (f: Awaited<ReturnType<typeof fixture>>, accountId: string, bucket: string, usedPct: number | null) => {
    f.store.upsertSnapshot(accountId, bucket, { usedPct, fetchedAt: NOW * 1000, source: 'provider-poll', confidence: 'authoritative' });
  };

  it('switches to the known 90% account, not the unknown 5-hour one', async () => {
    const f = await threeSlots();
    seed(f, 'active', '5h', 100);
    seed(f, 'inactive', '5h', null);
    seed(f, 'inactive', '7d', 0);
    seed(f, 'third', '5h', 90);
    seed(f, 'third', '7d', 0);
    const result = await anthropicTick({ store: f.store, slots: f.slots, now: () => NOW * 1000, dryRun: true });
    assert.equal(result.decision.kind, 'switch');
    if (result.decision.kind === 'switch') assert.equal(result.decision.targetId, 'third');
  });

  it('still switches when the only candidate has an unknown 5-hour window', async () => {
    const f = await fixture();
    seed(f, 'active', '5h', 100);
    seed(f, 'inactive', '5h', null);
    seed(f, 'inactive', '7d', 10);
    const result = await anthropicTick({ store: f.store, slots: f.slots, now: () => NOW * 1000, dryRun: true });
    assert.equal(result.decision.kind, 'switch');
    if (result.decision.kind === 'switch') assert.equal(result.decision.targetId, 'inactive');
  });

  it('projects an unknown window to the engine as unknown', async () => {
    const f = await fixture();
    seed(f, 'inactive', '5h', null);
    seed(f, 'inactive', '7d', 10);
    const inactive = freshAnthropicAccounts(f.slots.listSlots(), f.store, f.store.listUsagePolls('anthropic'), NOW, [])
      .find((account) => account.accountId === 'inactive');
    assert.deepEqual(inactive?.buckets, { '5h': { usedPct: null }, '7d': { usedPct: 10 } });
  });
});

describe('a wiped live Claude login seen by the active poll (T6, S69)', () => {
  const wiped = JSON.stringify({ claudeAiOauth: { accessToken: '', refreshToken: '', expiresAt: (NOW + 3600) * 1000 } });

  async function pollActiveAt(f: Awaited<ReturnType<typeof fixture>>, at: number, live: string | null) {
    if (live === null) await f.backend.delete(f.paths.keychainService, 'fixture').catch(() => undefined);
    else await f.backend.set(f.paths.keychainService, 'fixture', live);
    f.now(at);
    f.store.writeUsagePollPlans('anthropic', {
      active: { nextDueAt: at, pollIntervalS: 300 },
      inactive: { nextDueAt: at + 10_000, pollIntervalS: 300 },
    });
    return pollAnthropic(f.deps());
  }

  const relogins = (f: Awaited<ReturnType<typeof fixture>>) => listReloginEvents(f.store.dbPath)
    .map(({ ts, provider, accountId, kind, detail, evidence }) => ({ ts, provider, accountId, kind, detail, evidence }));

  it('records one wiped relogin and keeps the poll status and decision of a login with no tokens', async () => {
    const f = await fixture();
    const accounts = await pollActiveAt(f, NOW, wiped);
    const control = await fixture();
    const controlAccounts = await pollActiveAt(control, NOW, '{}');

    assert.deepEqual(relogins(f), [{ ts: NOW * 1000, provider: 'anthropic', accountId: 'active', kind: 'wiped', detail: null, evidence: 'wiped' }]);
    assert.deepEqual(relogins(control), []);
    assert.equal(f.store.listUsagePolls('anthropic').active?.lastStatus, 'no-credentials');
    assert.deepEqual(f.store.listUsagePolls('anthropic'), control.store.listUsagePolls('anthropic'));
    assert.deepEqual(accounts, controlAccounts);
    const tick = (subject: typeof f, projected: typeof accounts) => anthropicTick({ store: subject.store, slots: subject.slots, now: () => NOW * 1000, accounts: projected, dryRun: true });
    assert.deepEqual((await tick(f, accounts)).decision, (await tick(control, controlAccounts)).decision);
  });

  it('records the same wiped episode once across polls', async () => {
    const f = await fixture();
    await pollActiveAt(f, NOW, wiped);
    await pollActiveAt(f, NOW + 300, wiped);
    await pollActiveAt(f, NOW + 600, wiped);
    assert.deepEqual(relogins(f).map((row) => row.ts), [NOW * 1000]);
  });

  it('records a second episode after a readable login', async () => {
    const f = await fixture();
    await pollActiveAt(f, NOW, wiped);
    await pollActiveAt(f, NOW + 300, credential('relogged'));
    await pollActiveAt(f, NOW + 600, wiped);
    assert.deepEqual(relogins(f).map((row) => [row.ts, row.kind, row.evidence]), [
      [NOW * 1000, 'wiped', 'wiped'],
      [(NOW + 600) * 1000, 'wiped', 'wiped'],
    ]);
  });

  it('records a second episode after QLB republishes the wiped login and it is wiped again', async () => {
    const f = await fixture();
    await pollActiveAt(f, NOW, wiped);
    (f.store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
      .prepare("INSERT INTO claude_slots (account_id, slot_num, org_uuid, config_json, added_at) VALUES ('active', 1, 'org', '{}', 1)").run();
    f.store.commitClaudeSwitch({
      now: (NOW + 100) * 1000, fromAccount: 'active', toAccount: 'active', trigger: 'manual', setBy: 'manual', attempt: 'republish-1',
      outgoingKind: 'wiped', bindingJson: null, stepsJson: null, publishedAt: null, injected: false, detail: null, republish: true,
      decision: { leftHeadroom: null, leftRecoveryAt: null, leftTrigger: null },
    });
    await pollActiveAt(f, NOW + 300, wiped);
    assert.deepEqual(relogins(f).map((row) => row.ts), [NOW * 1000, (NOW + 300) * 1000]);
  });

  it('records a wipe of a newly active account while another account\'s episode is open', async () => {
    const f = await fixture();
    await pollActiveAt(f, NOW, wiped);
    f.store.setActiveLogin('anthropic', 'inactive', 'manual', NOW + 100);
    f.now(NOW + 300);
    f.store.writeUsagePollPlans('anthropic', {
      inactive: { nextDueAt: NOW + 300, pollIntervalS: 300 },
      active: { nextDueAt: NOW + 10_000, pollIntervalS: 300 },
    });
    await pollAnthropic(f.deps());
    assert.deepEqual(relogins(f).map((row) => [row.accountId, row.ts]), [['active', NOW * 1000], ['inactive', (NOW + 300) * 1000]]);
  });

  it('keeps the poll result when the wipe cannot be recorded, and records it at the next poll', async () => {
    const f = await fixture();
    const control = await fixture();
    const record = f.store.recordClaudeWipeEpisode.bind(f.store);
    f.store.recordClaudeWipeEpisode = () => { throw new Error('fixture database busy'); };
    const accounts = await pollActiveAt(f, NOW, wiped);
    const controlAccounts = await pollActiveAt(control, NOW, wiped);
    assert.deepEqual(relogins(f), []);
    assert.deepEqual(f.store.listUsagePolls('anthropic'), control.store.listUsagePolls('anthropic'));
    assert.deepEqual(accounts, controlAccounts);
    f.store.recordClaudeWipeEpisode = record;
    await pollActiveAt(f, NOW + 300, wiped);
    assert.deepEqual(relogins(f).map((row) => row.ts), [(NOW + 300) * 1000]);
  });

  it('keeps a wiped episode open across polls that could not read the live login', async () => {
    const f = await fixture();
    await pollActiveAt(f, NOW, wiped);
    await pollActiveAt(f, NOW + 300, null);
    await pollActiveAt(f, NOW + 600, wiped);
    assert.deepEqual(relogins(f).map((row) => row.ts), [NOW * 1000]);
  });

  for (const [name, live] of [['missing', null], ['unreadable', 'throw']] as const) {
    it(`records nothing and keeps the slot fallback when the live login is ${name}`, async () => {
      const f = await fixture();
      if (live === 'throw') {
        await f.backend.set(f.paths.keychainService, 'fixture', wiped);
        const deps = f.deps();
        const get = f.backend.get.bind(f.backend);
        deps.fetchActiveDeps.live.backend.get = async (service, account) => {
          if (service === f.paths.keychainService) throw new Error('fixture unreadable');
          return get(service, account);
        };
        f.store.writeUsagePollPlans('anthropic', { inactive: { nextDueAt: NOW + 10_000, pollIntervalS: 300 } });
        await pollAnthropic(deps);
      } else {
        await pollActiveAt(f, NOW, live);
      }
      assert.deepEqual(relogins(f), []);
      assert.equal(f.store.listUsagePolls('anthropic').active?.lastStatus, 'ok');
    });
  }

  for (const scenario of [...removedSlotItem, ...unreadableSlotItem]) {
    it(`records nothing for an active slot item that is gone or unreadable (${scenario.label})`, async () => {
      const slot = scenario.make(qlbKeychainService('anthropic', 'active'));
      const f = await fixture(undefined, slot.backend);
      await pollActiveAt(f, NOW, credential('active'));
      await slot.breakRead();
      await pollActiveAt(f, NOW + 300, credential('active'));
      assert.match(f.store.listUsagePolls('anthropic').active?.lastStatus ?? '', /^slot-(removed|unreadable)$/);
      assert.deepEqual(relogins(f), []);
    });
  }
});

describe('an inactive Claude poll whose stored login date has passed', () => {
  const ACCESS_EXPIRED = (NOW - 1) * 1000;
  const loginDate = (NOW - 6 * 3600) * 1000;
  const passedLogin = (tag: string, accessExpiresAt = ACCESS_EXPIRED) =>
    claudeCredential(tag, { expiresAt: accessExpiresAt, extra: { refreshTokenExpiresAt: loginDate } });

  it('sends no refresh, records login-expired and leaves the slot alive', async () => {
    const f = await fixture();
    await f.slots.writeSlot('inactive', passedLogin('passed'), { cause: 'fixture' });
    skipActive(f);
    await pollAnthropic(f.deps());
    assert.deepEqual(f.calls(), { gets: 0, posts: 0 });
    assert.equal(f.store.listUsagePolls('anthropic').inactive?.lastStatus, 'login-expired');
    assert.equal(f.slots.getSlot('inactive')?.dead, false);

    f.now(NOW + 24 * 3600);
    skipActive(f);
    f.store.writeUsagePollPlans('anthropic', {
      active: { nextDueAt: NOW + 48 * 3600, pollIntervalS: 300 },
      inactive: { nextDueAt: NOW, pollIntervalS: 300 },
    });
    await pollAnthropic(f.deps());
    assert.deepEqual(f.calls(), { gets: 0, posts: 0 });
  });

  it('still refreshes a login that Anthropic refreshed after its stored date', async () => {
    const f = await fixture();
    await f.slots.writeSlot('inactive', passedLogin('passed'), { cause: 'fixture' });
    f.store.recordLineage({ ts: loginDate + 1, provider: 'anthropic', accountId: 'inactive', toFp: 'fixture-fp', cause: 'post', by: 'fixture' });
    skipActive(f);
    await pollAnthropic(f.deps());
    assert.deepEqual(f.calls(), { gets: 1, posts: 1 });
    assert.equal(f.store.listUsagePolls('anthropic').inactive?.lastStatus, 'ok');
  });

  it('reads usage without a refresh while the access token is still valid', async () => {
    const f = await fixture();
    await f.slots.writeSlot('inactive', passedLogin('passed', (NOW + 3600) * 1000), { cause: 'fixture' });
    skipActive(f);
    await pollAnthropic(f.deps());
    assert.deepEqual(f.calls(), { gets: 1, posts: 0 });
    assert.equal(f.store.listUsagePolls('anthropic').inactive?.lastStatus, 'ok');
  });

  it('adopts a stashed successor of the passed login without a refresh', async () => {
    const f = await fixture();
    const spent = passedLogin('rt1');
    await f.slots.writeSlot('inactive', spent, { cause: 'fixture' });
    await f.slots.stashUnclaimed('successor', credential('rt2'), credentialLineage(spent)!, 'inactive');
    skipActive(f);
    await pollAnthropic(f.deps());
    assert.deepEqual(f.calls(), { gets: 1, posts: 0 });
    assert.equal(f.store.listUsagePolls('anthropic').inactive?.lastStatus, 'ok');
    assert.equal(JSON.parse((await f.slots.readSlot('inactive')).credential).claudeAiOauth.refreshToken, 'refresh-rt2');
  });

  it('does not spend a rescue stash whose stored login date passed', async () => {
    const f = await fixture();
    await f.slots.writeSlot('inactive', credential('rt1', ACCESS_EXPIRED), { cause: 'fixture' });
    await f.slots.stashUnclaimed('rescue', passedLogin('rt2'), undefined, 'inactive');
    skipActive(f);
    const deps = f.deps();
    const posted: string[] = [];
    deps.consumeDeps.postRefresh = async (request?: { body?: string }) => {
      posted.push((JSON.parse(request?.body ?? '{}') as { refresh_token: string }).refresh_token);
      return { status: 400, body: '{"error":"invalid_grant"}' };
    };
    await pollAnthropic(deps);
    assert.deepEqual(posted, ['refresh-rt1']);
    assert.equal(f.store.listUsagePolls('anthropic').inactive?.lastStatus, 'login-expired');
    assert.equal(f.slots.getSlot('inactive')?.dead, false);
  });

  it('stops serving the last reading after 180 s, like other hard failures', async () => {
    const f = await fixture();
    await f.slots.writeSlot('inactive', passedLogin('passed'), { cause: 'fixture' });
    f.store.upsertSnapshot('inactive', '5h', { usedPct: 42, fetchedAt: (NOW - 200) * 1000, source: 'provider-poll', confidence: 'authoritative' });
    skipActive(f);
    const accounts = await pollAnthropic(f.deps());
    assert.equal(f.store.listUsagePolls('anthropic').inactive?.lastStatus, 'login-expired');
    assert.equal(accounts.find((account) => account.accountId === 'inactive')?.buckets['5h'], undefined);
  });
});

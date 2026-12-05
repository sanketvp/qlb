// Ported from claude-swap v0.28.0 (MIT) tests/test_switcher.py:2039-3513,7857-7946,8098-8180
import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import {
  ProbeVerdictMemo,
  adoptRotatedLive,
  chooseRefreshInput,
  credentialLineage,
  fetchActiveUsage,
  mapRefreshOutcome,
  preLockAttribution,
  refreshActiveLogin,
  resyncHook,
  resyncRotatedBackup,
  resolveCswapCheck,
  type FetchActiveUsageDeps,
  type RefreshActiveLoginDeps,
  type RefreshOutcome,
} from '../src/cc-resync';
import { consumeClaudeSlot } from '../src/cc-consume';
import { InMemoryCredentialBackend, readLiveClaudeCredentials, writeLiveClaudeCredentials } from '../src/cc-credentials';
import { OAUTH_EXPIRY_BUFFER_MS } from '../src/anthropic-oauth';
import { CREDENTIALS_STALENESS_MS, ClaudeCodeLockTimeout, claudeLockPaths, withClaudeConfigPathLock, withClaudeCredentialLocks } from '../src/cc-locks';
import { claudePaths } from '../src/cc-paths';
import { ClaudeSlots, SqliteClaudeSlotRepository } from '../src/cc-slots';
import { QLB_KEYCHAIN_ACCOUNT, qlbKeychainService } from '../src/keychain';
import { listReloginEvents } from '../src/relogin';
import { openStore } from '../src/store';
import { sendRefresh } from '../src/gate/anthropic';
import { credential as buildCredential } from '../test-support/claude-fixtures';
import { redirectingTokenServer } from '../test-support/redirecting-token-server';

const NOW = 1_700_000_000_000;

const credential = (tag: string, expiresAt = NOW - 1): string => buildCredential(tag, { expiresAt });

function outcomeIsExhaustive(outcome: RefreshOutcome): string {
  switch (outcome.outcome) {
    case 'posted': return outcome.working;
    case 'restored': return outcome.working;
    case 'adopted': return outcome.working;
    case 'posted-live-unwritten': return outcome.working;
    case 'posted-slot-unwritten': return outcome.working;
    case 'stashed': return outcome.working;
    case 'unpersisted': return outcome.successorFailure;
    case 'failed': return outcome.reason;
    case 'dead': return outcome.reason;
    case 'deferred': return outcome.deferReason;
    case 'refused': return outcome.reason;
    default: {
      const exhaustive: never = outcome;
      return exhaustive;
    }
  }
}

function choice(input: Partial<Parameters<typeof chooseRefreshInput>[0]> = {}) {
  const backup = credential('backup', NOW + 60 * 60_000);
  return chooseRefreshInput({
    creds: credential('live'),
    live: credential('live'),
    backup,
    backupUsable: true,
    slotFp: credentialLineage(backup),
    attributed: false,
    liveSuperseded: false,
    forceRefresh: false,
    now: NOW,
    ...input,
  });
}

interface RefreshFixture {
  slots: ClaudeSlots;
  backend: InMemoryCredentialBackend;
  store: ReturnType<typeof openStore>;
  liveOptions: { backend: InMemoryCredentialBackend; paths: ReturnType<typeof claudePaths>; account: string; home: string; env: NodeJS.ProcessEnv };
  deps: Omit<RefreshActiveLoginDeps, 'postRefresh'>;
  posts: () => number;
}

async function refreshFixture(options: { claudeConfigDir?: string } = {}): Promise<RefreshFixture> {
  const home = mkdtempSync(join(tmpdir(), 'qlb-cc-resync-'));
  const env: NodeJS.ProcessEnv = { QLB_TEST_MODE: '1', HOME: home, ...(options.claudeConfigDir ? { CLAUDE_CONFIG_DIR: join(home, options.claudeConfigDir) } : {}) };
  const backend = new InMemoryCredentialBackend();
  const paths = claudePaths({ home, env });
  const liveOptions = { backend, paths, account: 'fixture-user', home, env };
  const store = openStore(join(home, 'state.sqlite'));
  const repository = SqliteClaudeSlotRepository.open(store.dbPath);
  const slots = new ClaudeSlots({ backend, repository, stashDir: join(home, 'unclaimed'), now: () => NOW });
  const initial = credential('slot');
  await slots.createSlot({ accountId: 'account-a', credential: initial, email: 'a@example.test', orgUuid: 'org-a', source: 'cswap-import' });
  await backend.set(paths.keychainService, 'fixture-user', initial);
  let postCount = 0;
  const deps: Omit<RefreshActiveLoginDeps, 'postRefresh'> = {
    slots, store, live: liveOptions, now: () => NOW, verdicts: new ProbeVerdictMemo(), env, by: 'qlb-cli',
    readLiveIdentity: () => ({ accountId: 'account-a', email: 'a@example.test', orgUuid: 'org-a' }),
    withConsumeLock: async (fn) => fn(),
    withSwitchLock: async (fn) => fn(),
  };
  return { slots, backend, store, liveOptions, deps, posts: () => postCount };
}

function recordSuccessor(fixture: RefreshFixture, predecessor: string, successor: string): void {
  fixture.store.recordLineage({ ts: NOW, provider: 'anthropic', accountId: 'account-a', fromFp: credentialLineage(predecessor), toFp: credentialLineage(successor)!, cause: 'post', by: 'qlb-cli', evidence: 'post' });
}

async function refresh(fixture: RefreshFixture, overrides: Partial<RefreshActiveLoginDeps> = {}, inputOverrides: Partial<Parameters<typeof refreshActiveLogin>[1]> = {}) {
  let postCount = fixture.posts();
  return refreshActiveLogin({
    ...fixture.deps,
    postRefresh: async () => ({
      status: 200,
      body: JSON.stringify({ access_token: `access-issued-${++postCount}`, refresh_token: `refresh-issued-${postCount}`, expires_in: 3600 }),
    }),
    ...overrides,
  }, {
    accountId: 'account-a', email: 'a@example.test', orgUuid: 'org-a', creds: credential('slot'), degraded: false,
    ...inputOverrides,
  });
}

describe('Claude active refresh provenance decisions (K6-2)', () => {
  it('same-lineage live is the refresh input', () => {
    const live = credential('live');
    const result = choice({ live, creds: live, slotFp: credentialLineage(live) });
    assert.deepEqual(result, { kind: 'post', input: live, inputLineageIsSlot: true, source: 'live' });
  });

  it('cleared live store refreshes from the backup', () => {
    const backup = credential('backup');
    assert.deepEqual(choice({ live: null, backup, slotFp: credentialLineage(backup) }), {
      kind: 'post', input: backup, inputLineageIsSlot: true, source: 'slot',
    });
  });

  it('a stranded live predecessor of a usable backup is restored without a POST', () => {
    const live = credential('old', NOW + 60_000);
    const backup = credential('new', NOW + 60 * 60_000);
    assert.deepEqual(choice({ live, creds: live, backup, slotFp: credentialLineage(backup), liveSuperseded: true }), {
      kind: 'restore',
    });
  });

  for (const [order, liveExpiry] of [['later', NOW + 60 * 60_000], ['sooner', NOW + 30_000]] as const) {
    it(`an attributed live login the slot does not descend from is POSTed, though it expires ${order} than the slot`, () => {
      const live = credential('live', liveExpiry);
      const backup = credential('backup', NOW + 60_000);
      for (const forceRefresh of [false, true]) {
        assert.deepEqual(choice({ live, creds: live, backup, slotFp: credentialLineage(backup), attributed: true, forceRefresh }), {
          kind: 'post', input: live, inputLineageIsSlot: false, source: 'live',
        });
      }
    });

    it(`an unattributed live login the slot does not descend from is deferred, never traded for the slot, though it expires ${order}`, () => {
      const live = credential('live', liveExpiry);
      const backup = credential('backup', NOW + 60_000);
      for (const forceRefresh of [false, true]) {
        assert.deepEqual(choice({ live, creds: live, backup, slotFp: credentialLineage(backup), forceRefresh }), {
          kind: 'defer', reason: 'live-unattributed-newer',
        });
      }
    });
  }

  it('live moved mid-flight defers', () => {
    assert.deepEqual(choice({ live: credential('moved'), creds: credential('observed') }), {
      kind: 'defer', reason: 'live-moved',
    });
  });

  it('never picks a live login the slot descends from, however late it expires', () => {
    const live = credential('live', NOW + 2 * 60 * 60_000);
    assert.deepEqual(choice({ live, creds: live, attributed: true, liveSuperseded: true }), { kind: 'restore' });
    assert.deepEqual(choice({ live, creds: live, attributed: true, liveSuperseded: true, backupUsable: false }), { kind: 'defer', reason: 'unattributable' });
  });

  it('a wiped live credential is never adopted', () => {
    const wiped = JSON.stringify({ claudeAiOauth: {} });
    assert.deepEqual(adoptRotatedLive({
      creds: credential('observed'), live: wiped, backup: credential('backup'), slotFp: credentialLineage(credential('backup')),
      liveSuperseded: false, liveFollowsSlot: false, verdict: undefined, now: NOW,
    }), { kind: 'none' });
  });

  it('a known-foreign rotated live credential is foreign, never adopted', () => {
    const live = credential('foreign', NOW + 60 * 60_000);
    assert.deepEqual(adoptRotatedLive({
      creds: credential('observed'), live, backup: credential('backup'), slotFp: credentialLineage(credential('backup')),
      liveSuperseded: false, liveFollowsSlot: false, verdict: { match: false, source: 'oracle' }, now: NOW,
    }), { kind: 'foreign' });
  });

  it('an unverified rotated live credential is adopted for usage without a slot write only when lineage records it after the slot', () => {
    const live = credential('rotated', NOW + 60 * 60_000);
    const adopt = (liveFollowsSlot: boolean) => adoptRotatedLive({
      creds: credential('observed'), live, backup: credential('backup'), slotFp: credentialLineage(credential('backup')),
      liveSuperseded: false, liveFollowsSlot, verdict: undefined, now: NOW,
    });
    assert.deepEqual(adopt(true), { kind: 'adopt', working: live, writeSlot: false });
    assert.deepEqual(adopt(false), { kind: 'unattributed' });
  });

  it('forced recovery never takes the restore branch', () => {
    const live = credential('old', NOW + 60_000);
    const backup = credential('new', NOW + 60 * 60_000);
    assert.deepEqual(choice({ live, creds: live, backup, slotFp: credentialLineage(backup), liveSuperseded: true, forceRefresh: true }), {
      kind: 'post', input: backup, inputLineageIsSlot: true, source: 'slot',
    });
  });

  it('pre-lock attribution recognizes slot and oracle-proven lineages', () => {
    const own = credential('own');
    const foreign = credential('foreign');
    assert.equal(preLockAttribution({ creds: own, slotFp: credentialLineage(own), slotPrevFp: null }), true);
    assert.equal(preLockAttribution({ creds: foreign, slotFp: credentialLineage(own), slotPrevFp: null, verdict: { match: true, source: 'oracle' } }), true);
  });

  it('the result union is exhaustive', () => {
    const result: RefreshOutcome = { outcome: 'posted-slot-unwritten', working: credential('working') };
    assert.equal(outcomeIsExhaustive(result), credential('working'));
  });
});

describe('Claude active usage fetch (K6-4)', () => {
  function usageBody(): string {
    return JSON.stringify({ five_hour: { utilization: 12, resets_at: '2024-01-01T01:00:00Z' } });
  }

  async function fetch(
    fixture: RefreshFixture,
    getUsage: (accessToken: string) => Promise<{ status: number; body: string; retryAfterS?: number }>,
    overrides: Partial<Omit<FetchActiveUsageDeps, 'getUsage'>> = {},
    inputOverrides: Partial<Parameters<typeof fetchActiveUsage>[1]> = {},
  ) {
    return fetchActiveUsage({
      ...fixture.deps,
      postRefresh: async () => ({
        status: 200,
        body: JSON.stringify({ access_token: 'access-issued', refresh_token: 'refresh-issued', expires_in: 3600 }),
      }),
      getUsage,
      ...overrides,
    }, {
      accountId: 'account-a', email: 'a@example.test', orgUuid: 'org-a', creds: credential('slot'), degraded: false,
      ...inputOverrides,
    });
  }

  it('a struck active login is quarantined: no usage GET, no POST, sentinel relogin-needed, even with a valid access token', async () => {
    const fixture = await refreshFixture();
    const fresh = credential('slot', NOW + 60 * 60_000);
    await fixture.slots.writeSlot('account-a', fresh, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', fresh);
    await fixture.slots.strikeDead('account-a', { reason: 'invalid_grant', struckFp: credentialLineage(fresh)!, ts: NOW });
    let gets = 0;
    let posts = 0;
    const result = await fetch(fixture, async () => { gets += 1; return { status: 200, body: usageBody() }; }, {
      postRefresh: async () => { posts += 1; return { status: 500, body: '' }; },
    }, { creds: fresh });
    assert.deepEqual(result, { sentinel: 'relogin-needed' });
    assert.equal(gets, 0);
    assert.equal(posts, 0);
  });

  it('a 401 with an unchanged access token forces exactly one POST', async () => {
    const fixture = await refreshFixture();
    const fresh = credential('slot', NOW + 60 * 60_000);
    await fixture.slots.writeSlot('account-a', fresh, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', fresh);
    let posts = 0;
    const tokens: string[] = [];
    const result = await fetch(fixture, async (token) => {
      tokens.push(token);
      return tokens.length === 1 ? { status: 401, body: '' } : { status: 200, body: usageBody() };
    }, { postRefresh: async () => {
      posts += 1;
      return { status: 200, body: JSON.stringify({ access_token: 'access-rotated', refresh_token: 'refresh-rotated', expires_in: 3600 }) };
    } }, { creds: fresh });
    assert.equal(posts, 1);
    assert.deepEqual(tokens, ['access-slot', 'access-rotated']);
    assert.ok(result.usage);
  });

  it('a 401 with unchanged access but changed shared fields forces exactly one POST', async () => {
    const fixture = await refreshFixture();
    const fresh = credential('slot', NOW + 60 * 60_000);
    const live = JSON.stringify({
      claudeAiOauth: { accessToken: 'access-slot', refreshToken: 'refresh-slot', expiresAt: NOW + 60 * 60_000 },
      mcpOAuth: { machine: true },
    });
    await fixture.slots.writeSlot('account-a', fresh, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', live);
    let posts = 0;
    let postedRefreshToken: string | null = null;
    const tokens: string[] = [];
    const result = await fetch(fixture, async (token) => {
      tokens.push(token);
      return tokens.length === 1 ? { status: 401, body: '' } : { status: 200, body: usageBody() };
    }, { postRefresh: async (request) => {
      posts += 1;
      postedRefreshToken = (JSON.parse(request.body ?? '{}') as { refresh_token?: string }).refresh_token ?? null;
      return { status: 200, body: JSON.stringify({ access_token: 'access-rotated', refresh_token: 'refresh-rotated', expires_in: 3600 }) };
    } }, { creds: fresh });
    assert.equal(posts, 1);
    assert.equal(postedRefreshToken, 'refresh-slot');
    assert.deepEqual(tokens, ['access-slot', 'access-rotated']);
    assert.ok(result.usage);
  });

  it('a 401 with unchanged access but a rotated refresh token returns the 401 without a POST or dead slot', async () => {
    const fixture = await refreshFixture();
    const fresh = credential('slot', NOW + 60 * 60_000);
    const live = credential('refresh-rotated', NOW + 60 * 60_000).replace('access-refresh-rotated', 'access-slot');
    await fixture.slots.writeSlot('account-a', fresh, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', live);
    let posts = 0;
    const result = await fetch(fixture, async () => ({ status: 401, body: '' }), {
      postRefresh: async () => {
        posts += 1;
        return { status: 200, body: JSON.stringify({ access_token: 'access-rotated', refresh_token: 'refresh-successor', expires_in: 3600 }) };
      },
    }, { creds: fresh });
    assert.deepEqual(result, { error: 'http-401' });
    assert.equal(posts, 0);
    assert.equal(fixture.slots.getSlot('account-a')!.dead, false);
  });

  it('a rotated refresh lineage cannot strike the slot after an invalid_grant', async () => {
    const fixture = await refreshFixture();
    const fresh = credential('slot', NOW + 60 * 60_000);
    const live = credential('refresh-rotated', NOW + 60 * 60_000).replace('access-refresh-rotated', 'access-slot');
    await fixture.slots.writeSlot('account-a', fresh, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', live);
    let posts = 0;
    const result = await fetch(fixture, async () => ({ status: 401, body: '' }), {
      postRefresh: async () => {
        posts += 1;
        return { status: 400, body: JSON.stringify({ error: 'invalid_grant' }) };
      },
    }, { creds: fresh });
    assert.deepEqual(result, { error: 'http-401' });
    assert.equal(posts, 0);
    assert.equal(fixture.slots.getSlot('account-a')!.dead, false);
  });

  it('a 401 with a changed access token POSTs nothing and surfaces the 401 record', async () => {
    const fixture = await refreshFixture();
    const fresh = credential('slot', NOW + 60 * 60_000);
    await fixture.slots.writeSlot('account-a', fresh, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', fresh);
    let posts = 0;
    const result = await fetch(fixture, async () => {
      await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', credential('moved', NOW + 60 * 60_000));
      return { status: 401, body: '', retryAfterS: 7 };
    }, { postRefresh: async () => { posts += 1; return { status: 500, body: '' }; } }, { creds: fresh });
    assert.deepEqual(result, { error: 'http-401', retryAfterS: 7 });
    assert.equal(posts, 0);
  });

  it('a non-expired token fetches usage without refreshing and outside every lock', async () => {
    const fixture = await refreshFixture();
    const fresh = credential('slot', NOW + 60 * 60_000);
    await fixture.slots.writeSlot('account-a', fresh, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', fresh);
    let locks = 0;
    const result = await fetch(fixture, async (token) => {
      assert.equal(token, 'access-slot');
      return { status: 200, body: usageBody() };
    }, { withConsumeLock: async () => { locks += 1; throw new Error('must not lock'); } }, { creds: fresh });
    assert.ok(result.usage);
    assert.equal(locks, 0);
  });

  it('a live write failure after a 2xx yields token-expired and no usage GET', async () => {
    const fixture = await refreshFixture();
    let gets = 0;
    let posts = 0;
    const result = await fetch(fixture, async () => { gets += 1; return { status: 200, body: usageBody() }; }, {
      postRefresh: async () => {
        posts += 1;
        return { status: 200, body: JSON.stringify({ access_token: 'access-issued', refresh_token: 'refresh-issued', expires_in: 3600 }) };
      },
      withConfigLock: async () => { throw new Error('fixture live failure'); },
    });
    assert.deepEqual(result, { sentinel: 'token-expired' });
    assert.equal(posts, 1);
    assert.equal(gets, 0);
  });

  it('a degraded read plus a server 401 defers with the 401 record', async () => {
    const fixture = await refreshFixture();
    const fresh = credential('slot', NOW + 60 * 60_000);
    await fixture.slots.writeSlot('account-a', fresh, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', fresh);
    const result = await fetch(fixture, async () => ({ status: 401, body: '', retryAfterS: 4 }), {}, { creds: fresh, degraded: true });
    assert.deepEqual(result, { error: 'http-401', retryAfterS: 4 });
  });

  it('no token returns no-credentials', async () => {
    const fixture = await refreshFixture();
    const noToken = JSON.stringify({ claudeAiOauth: { refreshToken: 'refresh-only', expiresAt: NOW + 60 * 60_000 } });
    const result = await fetch(fixture, async () => { throw new Error('must not fetch'); }, {}, { creds: noToken });
    assert.deepEqual(result, { sentinel: 'no-credentials' });
  });

  it('a known-foreign served lineage returns foreign-credential and records no usage', async () => {
    const fixture = await refreshFixture();
    const foreign = credential('foreign', NOW + 60 * 60_000);
    fixture.deps.verdicts.set('account-a', 'a@example.test', credentialLineage(foreign)!, 'org-a', { match: false, source: 'oracle' });
    let hooks = 0;
    const result = await fetch(fixture, async () => ({ status: 200, body: usageBody() }), {
      afterAcceptedUsage: async () => { hooks += 1; },
    }, { creds: foreign });
    assert.deepEqual(result, { sentinel: 'foreign-credential' });
    assert.equal(hooks, 0);
  });

  it('a resync hook that discovers a foreign served lineage blocks usage in the same pass', async () => {
    const fixture = await refreshFixture();
    const served = credential('served', NOW + 60 * 60_000);
    const result = await fetch(fixture, async () => ({ status: 200, body: usageBody() }), {
      afterAcceptedUsage: async ({ creds }) => {
        fixture.deps.verdicts.set('account-a', 'a@example.test', credentialLineage(creds)!, 'org-a', { match: false, source: 'oracle' });
      },
    }, { creds: served });
    assert.deepEqual(result, { sentinel: 'foreign-credential' });
  });

  it('a known-foreign forced lineage is never POSTed', async () => {
    const fixture = await refreshFixture();
    const foreign = credential('foreign', NOW + 60 * 60_000);
    await fixture.slots.writeSlot('account-a', foreign, { cause: 'adopt', by: 'qlb-cli', evidence: 'oracle' });
    await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', foreign);
    fixture.deps.verdicts.set('account-a', 'a@example.test', credentialLineage(foreign)!, 'org-a', { match: false, source: 'oracle' });
    let posts = 0;
    const result = await fetch(fixture, async () => ({ status: 401, body: '' }), {
      postRefresh: async () => {
        posts += 1;
        return { status: 200, body: JSON.stringify({ access_token: 'access-issued', refresh_token: 'refresh-issued', expires_in: 3600 }) };
      },
    }, { creds: foreign });
    assert.deepEqual(result, { sentinel: 'foreign-credential' });
    assert.equal(posts, 0);
  });

  it('an unusable same-access live snapshot still reaches the locked reread', async () => {
    const fixture = await refreshFixture();
    const fresh = credential('slot', NOW + 60 * 60_000);
    const live = JSON.stringify({ claudeAiOauth: { accessToken: 'access-slot', expiresAt: NOW + 60 * 60_000 } });
    await fixture.slots.writeSlot('account-a', fresh, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', live);
    let locks = 0;
    let posts = 0;
    const result = await fetch(fixture, async () => ({ status: 401, body: '' }), {
      withConsumeLock: async (fn) => { locks += 1; return fn(); },
      postRefresh: async () => { posts += 1; return { status: 500, body: '' }; },
    }, { creds: fresh });
    assert.deepEqual(result, { error: 'http-401' });
    assert.equal(locks, 1);
    assert.equal(posts, 0);
  });

  it('a same-lineage access rotation during the lock wait is adopted, not POSTed', async () => {
    const fixture = await refreshFixture();
    const fresh = credential('slot', NOW + 60 * 60_000);
    const rotated = JSON.stringify({ claudeAiOauth: { accessToken: 'access-new', refreshToken: 'refresh-slot', expiresAt: NOW + 60 * 60_000 } });
    await fixture.slots.writeSlot('account-a', fresh, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', fresh);
    const used: string[] = [];
    let posts = 0;
    const result = await fetch(fixture, async (token) => {
      used.push(token);
      return token === 'access-new' ? { status: 200, body: usageBody() } : { status: 401, body: '' };
    }, {
      withConsumeLock: async (fn) => {
        await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', rotated);
        return fn();
      },
      postRefresh: async () => { posts += 1; return { status: 400, body: JSON.stringify({ error: 'invalid_grant' }) }; },
    }, { creds: fresh });
    assert.ok('usage' in result);
    assert.equal(posts, 0);
    assert.deepEqual(used, ['access-slot', 'access-new']);
    assert.equal(fixture.slots.getSlot('account-a')!.dead, false);
  });

  it('a forced 401 on an unattributed access-only credential POSTs nothing', async () => {
    const fixture = await refreshFixture();
    const accessOnly = JSON.stringify({ claudeAiOauth: { accessToken: 'access-x', expiresAt: NOW + 60 * 60_000 } });
    await fixture.slots.writeSlot('account-a', credential('slot', NOW + 60 * 60_000), { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', accessOnly);
    let posts = 0;
    const result = await fetch(fixture, async () => ({ status: 401, body: '' }), {
      postRefresh: async () => { posts += 1; return { status: 400, body: JSON.stringify({ error: 'invalid_grant' }) }; },
    }, { creds: accessOnly });
    assert.deepEqual(result, { error: 'http-401' });
    assert.equal(posts, 0);
    assert.equal(fixture.slots.getSlot('account-a')!.dead, false);
    assert.equal(await fixture.backend.get(fixture.liveOptions.paths.keychainService, 'fixture-user'), accessOnly);
  });

  it('the relogin sentinel surfaces in the same pass as the invalid_grant', async () => {
    const fixture = await refreshFixture();
    const result = await fetch(fixture, async () => { throw new Error('must not fetch'); }, {
      postRefresh: async () => ({ status: 400, body: JSON.stringify({ error: 'invalid_grant' }) }),
    });
    assert.deepEqual(result, { sentinel: 'relogin-needed', error: 'invalid_grant' });
  });

  it('a server-rejected token with no recovery path surfaces the 401, not token-expired', async () => {
    const fixture = await refreshFixture();
    const foreign = credential('foreign', NOW + 60 * 60_000);
    await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', foreign);
    const result = await fetch(fixture, async () => ({ status: 401, body: '' }), {}, { creds: foreign });
    assert.deepEqual(result, { error: 'http-401' });
  });

  it('the rotated token is used for the usage fetch after the refresh', async () => {
    const fixture = await refreshFixture();
    const used: string[] = [];
    const result = await fetch(fixture, async (token) => { used.push(token); return { status: 200, body: usageBody() }; }, {
      postRefresh: async () => ({ status: 200, body: JSON.stringify({ access_token: 'access-rotated', refresh_token: 'refresh-rotated', expires_in: 3600 }) }),
    });
    assert.deepEqual(used, ['access-rotated']);
    assert.equal(result.servedLineage, credentialLineage(credential('rotated', NOW + 60 * 60_000)));
  });

  it('a stashed or unpersisted successor yields token-expired and no usage GET', async () => {
    for (const [stashFails, expected] of [
      [false, { sentinel: 'token-expired' }],
      [true, { sentinel: 'token-expired', unpersisted: true }],
    ] as const) {
      const fixture = await refreshFixture();
      const slots = fixture.slots as unknown as {
        writeSlot: typeof fixture.slots.writeSlot;
        stashUnclaimed: typeof fixture.slots.stashUnclaimed;
      };
      slots.writeSlot = async () => { throw new Error('fixture slot failure'); };
      if (stashFails) slots.stashUnclaimed = async () => { throw new Error('fixture stash failure'); };
      let gets = 0;
      let posts = 0;
      const result = await fetch(fixture, async () => { gets += 1; return { status: 200, body: usageBody() }; }, {
        postRefresh: async () => {
          posts += 1;
          return { status: 200, body: JSON.stringify({ access_token: 'access-issued', refresh_token: 'refresh-issued', expires_in: 3600 }) };
        },
        withConfigLock: async () => { throw new Error('fixture live failure'); },
      });
      assert.deepEqual(result, expected);
      assert.equal(posts, 1);
      assert.equal(gets, 0);
    }
  });

  it('an expired active credential is no longer statically gated', async () => {
    const fixture = await refreshFixture();
    let posts = 0;
    const result = await fetch(fixture, async () => ({ status: 200, body: usageBody() }), {
      postRefresh: async () => {
        posts += 1;
        return { status: 200, body: JSON.stringify({ access_token: 'access-rotated', refresh_token: 'refresh-rotated', expires_in: 3600 }) };
      },
    });
    assert.equal(posts, 1);
    assert.ok(result.usage);
  });

  it('a strike bound to the slot is not lifted by a differing live fingerprint', async () => {
    const fixture = await refreshFixture();
    const struck = credential('slot', NOW + 60 * 60_000);
    await fixture.slots.writeSlot('account-a', struck, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    await fixture.slots.strikeDead('account-a', { reason: 'invalid_grant', struckFp: credentialLineage(struck)!, ts: NOW });
    const result = await fetch(fixture, async () => { throw new Error('must not fetch'); }, {}, { creds: credential('different', NOW + 60 * 60_000) });
    assert.deepEqual(result, { sentinel: 'relogin-needed' });
    assert.equal(fixture.slots.getSlot('account-a')!.dead, true);
  });

  it('a slot write failure with a good live write still fetches usage with the new token and resyncs the slot', async () => {
    const fixture = await refreshFixture();
    const originalWrite = fixture.slots.writeSlot.bind(fixture.slots);
    let writes = 0;
    (fixture.slots as unknown as { writeSlot: typeof fixture.slots.writeSlot }).writeSlot = async (...args) => {
      writes += 1;
      if (writes === 1) throw new Error('fixture slot failure');
      return originalWrite(...args);
    };
    const result = await fetch(fixture, async (token) => {
      assert.equal(token, 'access-rotated');
      return { status: 200, body: usageBody() };
    }, {
      postRefresh: async () => ({ status: 200, body: JSON.stringify({ access_token: 'access-rotated', refresh_token: 'refresh-rotated', expires_in: 3600 }) }),
      afterAcceptedUsage: async ({ creds }) => originalWrite('account-a', creds, { cause: 'resync', by: 'qlb-cli', evidence: 'lineage' }),
    });
    assert.ok(result.usage);
    assert.equal(credentialLineage((await fixture.slots.readSlot('account-a')).credential), credentialLineage(credential('rotated', NOW + 60 * 60_000)));
  });

  it('a healed strike unblocks fetching', async () => {
    const fixture = await refreshFixture();
    const current = credential('slot', NOW + 60 * 60_000);
    await fixture.slots.writeSlot('account-a', current, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    await fixture.slots.strikeDead('account-a', { reason: 'invalid_grant', struckFp: credentialLineage(current)!, ts: NOW });
    const healed = credential('healed', NOW + 60 * 60_000);
    await fixture.slots.writeSlot('account-a', healed, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    let gets = 0;
    const result = await fetch(fixture, async () => { gets += 1; return { status: 200, body: usageBody() }; }, {}, { creds: healed });
    assert.ok(result.usage);
    assert.equal(gets, 1);
  });

  it('every RefreshOutcome variant maps to exactly one record shape', () => {
    const working = credential('working');
    const cases: Array<[RefreshOutcome, unknown]> = [
      [{ outcome: 'posted', working }, { working }],
      [{ outcome: 'posted-slot-unwritten', working }, { working }],
      [{ outcome: 'restored', working }, { working }],
      [{ outcome: 'adopted', working }, { working }],
      [{ outcome: 'posted-live-unwritten', working }, { sentinel: 'token-expired' }],
      [{ outcome: 'stashed', working }, { sentinel: 'token-expired' }],
      [{ outcome: 'unpersisted', working, successorFailure: 'unable to persist refresh successor' }, { sentinel: 'token-expired', unpersisted: true }],
      [{ outcome: 'failed', reason: 'refresh-failed' }, { error: 'refresh-failed' }],
      [{ outcome: 'failed', reason: 'invalid_client' }, { error: 'invalid_client' }],
      [{ outcome: 'failed', reason: 'refresh-not-sent' }, { error: 'refresh-failed' }],
      [{ outcome: 'failed', reason: 'foreign-credential' }, { sentinel: 'foreign-credential' }],
      [{ outcome: 'failed', reason: 'slot-removed' }, { error: 'slot-removed' }],
      [{ outcome: 'dead', reason: 'invalid_grant', struckFp: null }, { sentinel: 'relogin-needed', error: 'invalid_grant' }],
      [{ outcome: 'dead', reason: 'no_refresh_token', struckFp: null }, { sentinel: 'relogin-needed', error: 'no_refresh_token' }],
      [{ outcome: 'deferred', deferReason: 'degraded-read' }, { sentinel: 'keychain-unavailable' }],
      [{ outcome: 'deferred', deferReason: 'degraded-read', forceRecord: { error: 'http-401' } }, { error: 'http-401' }],
      [{ outcome: 'deferred', deferReason: 'locks-held' }, { sentinel: 'token-expired' }],
      [{ outcome: 'deferred', deferReason: 'unexpected', forceRecord: { error: 'http-401' } }, { error: 'http-401' }],
      [{ outcome: 'refused', reason: 'store-unmirrored' }, { error: 'store-unmirrored' }],
    ];
    for (const [outcome, expected] of cases) assert.deepEqual(mapRefreshOutcome(outcome), expected);
  });
});

describe('Claude active refresh locked branch (K6-3)', () => {
  it('restore branch rewrites live from a non-expired slot with 0 POSTs and keeps the live shared fields', async () => {
    const fixture = await refreshFixture();
    const fresh = credential('slot', NOW + 60 * 60_000);
    await fixture.slots.writeSlot('account-a', fresh, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    const oldLive = JSON.stringify({ claudeAiOauth: { accessToken: 'old', refreshToken: 'old', expiresAt: NOW - 1 }, mcpOAuth: { machine: true } });
    await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', oldLive);
    recordSuccessor(fixture, oldLive, fresh);
    let posts = 0;
    const result = await refresh(fixture, { postRefresh: async () => { posts += 1; return { status: 500, body: '' }; } }, { creds: oldLive });
    assert.equal(result.outcome, 'restored');
    assert.equal(posts, 0);
    const written = JSON.parse(await fixture.backend.get(fixture.liveOptions.paths.keychainService, 'fixture-user'));
    assert.deepEqual(written.mcpOAuth, { machine: true });
  });

  it('holds consume, switch and both credential locks across the POST, and Claude Code\'s config lock only around the writes after it', async () => {
    const fixture = await refreshFixture();
    const events: string[] = [];
    const result = await refresh(fixture, {
      cswapProcesses: () => { events.push('cswap-check'); return []; },
      withConsumeLock: async (fn) => { events.push('consume+'); try { return await fn(); } finally { events.push('consume-'); } },
      withSwitchLock: async (fn) => { events.push('switch+'); try { return await fn(); } finally { events.push('switch-'); } },
      withCredentialLocks: async (fn) => { events.push('credentials+'); try { return await fn({} as never); } finally { events.push('credentials-'); } },
      // This test only observes lock topology; publishing is deliberately
      // forced to fail after the issued successor has been written to its slot.
      withConfigLock: async (fn) => { events.push('config+'); try { return await fn(); } finally { events.push('config-'); } },
      postRefresh: async () => { events.push('POST'); return { status: 200, body: JSON.stringify({ access_token: 'access-issued', refresh_token: 'refresh-issued', expires_in: 3600 }) }; },
    });
    assert.equal(result.outcome, 'posted-live-unwritten');
    assert.deepEqual(events, ['cswap-check', 'consume+', 'switch+', 'credentials+', 'POST', 'config+', 'config-', 'credentials-', 'switch-', 'consume-']);
  });

  it('a waiting process re-reads the slot under the locks and restores a successor another process persisted, with 0 POSTs', async () => {
    const fixture = await refreshFixture();
    let posts = 0;
    const result = await refresh(fixture, {
      withConsumeLock: async (fn) => {
        // This models a peer that won the consume lock while this caller was
        // queued. The caller's pre-lock creds remain stale.
        await fixture.slots.writeSlot('account-a', credential('successor', NOW + 60 * 60_000), { cause: 'post', by: 'qlb-cli', evidence: 'post' });
        return fn();
      },
      postRefresh: async () => { posts += 1; return { status: 500, body: '' }; },
    });
    assert.equal(result.outcome, 'restored');
    assert.equal(posts, 0);
    assert.equal(fixture.slots.getSlot('account-a')!.dead, false);
  });

  it('a dead slot is refused before any lock and never POSTed, even when forced', async () => {
    const fixture = await refreshFixture();
    const fp = credentialLineage(credential('slot'))!;
    await fixture.slots.strikeDead('account-a', { reason: 'invalid_grant', struckFp: fp, ts: NOW });
    let locked = 0;
    const result = await refresh(fixture, {
      withConsumeLock: async () => { locked += 1; throw new Error('must not lock'); },
      postRefresh: async () => { throw new Error('must not post'); },
    });
    assert.deepEqual(result, { outcome: 'dead', reason: 'invalid_grant', struckFp: null });
    assert.equal(locked, 0);
  });

  it('invalid_grant whose POSTed lineage is no longer the slot’s strikes nothing', async () => {
    const fixture = await refreshFixture();
    const result = await refresh(fixture, {
      postRefresh: async () => {
        await fixture.slots.writeSlot('account-a', credential('racer'), { cause: 'post', by: 'qlb-cli', evidence: 'post' });
        return { status: 400, body: '{"error":"invalid_grant"}' };
      },
    });
    assert.deepEqual(result, { outcome: 'failed', reason: 'refresh-failed' });
    assert.equal(fixture.slots.getSlot('account-a')!.dead, false);
  });

  it('strikes an unmoved live-sourced invalid_grant by lineage when live bytes differ from the slot', async () => {
    const fixture = await refreshFixture();
    const live = JSON.stringify({
      claudeAiOauth: { accessToken: 'access-live', refreshToken: 'refresh-slot', expiresAt: NOW - 1 },
      mcpOAuth: { machine: true },
    });
    await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', live);
    const result = await refresh(fixture, {
      postRefresh: async () => ({ status: 400, body: '{"error":"invalid_grant"}' }),
    });
    assert.deepEqual(result, { outcome: 'dead', reason: 'invalid_grant', struckFp: credentialLineage(live) });
    assert.equal(fixture.slots.getSlot('account-a')!.dead, true);
  });

  it('does not strike when a live-sourced lineage moves after the POST', async () => {
    const fixture = await refreshFixture();
    const result = await refresh(fixture, {
      postRefresh: async () => {
        await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', credential('racer'));
        return { status: 400, body: '{"error":"invalid_grant"}' };
      },
    });
    assert.deepEqual(result, { outcome: 'failed', reason: 'refresh-failed' });
    assert.equal(fixture.slots.getSlot('account-a')!.dead, false);
  });

  it('keeps a slot-sourced invalid_grant demotion bound to the slot lineage', async () => {
    const fixture = await refreshFixture();
    const observed = credential('observed');
    await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', observed);
    recordSuccessor(fixture, observed, credential('slot'));
    const result = await refresh(fixture, {
      postRefresh: async () => {
        await fixture.slots.writeSlot('account-a', credential('racer'), { cause: 'post', by: 'qlb-cli', evidence: 'post' });
        return { status: 400, body: '{"error":"invalid_grant"}' };
      },
    }, { creds: observed });
    assert.deepEqual(result, { outcome: 'failed', reason: 'refresh-failed' });
    assert.equal(fixture.slots.getSlot('account-a')!.dead, false);
  });

  it('a consumed generation survives when Claude Code\'s config lock cannot be taken: the next refresh restores it with 0 POSTs', async () => {
    const fixture = await refreshFixture();
    const first = await refresh(fixture, { withConfigLock: async () => { throw new Error('fixture config lock timeout'); } });
    assert.equal(first.outcome, 'stashed');
    assert.equal((await fixture.slots.readSlot('account-a')).credential, credential('slot'));
    let posts = 0;
    const next = await refresh(fixture, { postRefresh: async () => { posts += 1; return { status: 500, body: '' }; } });
    assert.equal(posts, 0);
    assert.equal(next.outcome, 'restored');
    assert.equal(credentialLineage(await fixture.backend.get(fixture.liveOptions.paths.keychainService, 'fixture-user')), credentialLineage((first as Extract<RefreshOutcome, { outcome: 'stashed' }>).working));
  });

  it('the default process check is skipped when only process.env carries QLB_TEST_MODE', () => {
    const previous = process.env.QLB_TEST_MODE;
    process.env.QLB_TEST_MODE = '1';
    let called = 0;
    try {
      assert.deepEqual(resolveCswapCheck(undefined, { QLB_PI_TOKEN_CALL: '1' }, () => { called += 1; return []; })(), []);
      assert.equal(called, 0);
    } finally {
      if (previous === undefined) delete process.env.QLB_TEST_MODE;
      else process.env.QLB_TEST_MODE = previous;
    }
  });

  it('the securestorage override refuses with store-unmirrored and takes no lock', async () => {
    const fixture = await refreshFixture();
    let locks = 0;
    const result = await refresh(fixture, { env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: '/fixture' }, live: { ...fixture.liveOptions, env: undefined }, withConsumeLock: async () => { locks += 1; throw new Error('must not lock'); } });
    assert.deepEqual(result, { outcome: 'refused', reason: 'store-unmirrored' });
    assert.equal(locks, 0);
  });

  it('the live credential environment securestorage override refuses before taking a lock', async () => {
    const fixture = await refreshFixture();
    let locks = 0;
    const result = await refresh(fixture, {
      live: { ...fixture.liveOptions, env: { ...fixture.liveOptions.env, CLAUDE_SECURESTORAGE_CONFIG_DIR: '/fixture' } },
      withConsumeLock: async () => { locks += 1; throw new Error('must not lock'); },
    });
    assert.deepEqual(result, { outcome: 'refused', reason: 'store-unmirrored' });
    assert.equal(locks, 0);
  });

  it('identity check compares the organization too', async () => {
    const fixture = await refreshFixture();
    const result = await refresh(fixture, { readLiveIdentity: () => ({ accountId: 'account-a', email: 'a@example.test', orgUuid: 'other-org' }) });
    assert.deepEqual(result, { outcome: 'deferred', deferReason: 'identity-mismatch' });
  });
});

describe('Claude active refresh writes only over the credential it spent (SAN-253)', () => {
  const issued = { status: 200, body: JSON.stringify({ access_token: 'access-issued', refresh_token: 'refresh-issued', expires_in: 3600 }) };
  const readLive = (fixture: RefreshFixture) => fixture.backend.get(fixture.liveOptions.paths.keychainService, 'fixture-user');
  const stashes = (fixture: RefreshFixture) => ClaudeSlots.listUnclaimedStashIndex(join(fixture.liveOptions.home, 'unclaimed'));

  const takeOverAndLogIn = async (fixture: RefreshFixture, login: string): Promise<void> => {
    const { oauthRefreshLockDir, credentialsLockDir } = claudeLockPaths({ configDir: fixture.liveOptions.paths.configHome, env: fixture.liveOptions.env });
    const longAgo = new Date(Date.now() - 2 * CREDENTIALS_STALENESS_MS);
    utimesSync(oauthRefreshLockDir, longAgo, longAgo);
    utimesSync(credentialsLockDir, longAgo, longAgo);
    await withClaudeCredentialLocks({ configDir: fixture.liveOptions.paths.configHome, env: fixture.liveOptions.env, timeoutMs: 2_000 },
      (held) => writeLiveClaudeCredentials(login, fixture.liveOptions, held));
  };

  for (const { name, login } of [
    { name: 'a newer login', login: credential('newer-login', NOW + 60 * 60_000) },
    { name: 'a renewed access token on the same refresh token', login: buildCredential('renewed', { refreshToken: 'refresh-slot', expiresAt: NOW + 60 * 60_000 }) },
  ]) {
    for (const during of ['the POST', "the wait for Claude Code's config lock"] as const) {
      it(`keeps ${name} written after the Claude locks were taken over during ${during}, and stashes the successor`, async () => {
        const fixture = await refreshFixture();
        const logIn = () => takeOverAndLogIn(fixture, login);
        const result = await refresh(fixture, during === 'the POST'
          ? { postRefresh: async () => { await logIn(); return issued; } }
          : { postRefresh: async () => issued, withConfigLock: async (fn) => { await logIn(); return fn(); } });
        assert.equal(result.outcome, 'stashed');
        assert.equal(await readLive(fixture), login);
        assert.equal((await fixture.slots.readSlot('account-a')).credential, credential('slot'));
        assert.deepEqual((await stashes(fixture)).map((entry) => entry.consumedFp), [credentialLineage(credential('slot'))]);
      });
    }
  }

  it('keeps a newer login written while a restore waited for Claude Code\'s config lock', async () => {
    const fixture = await refreshFixture();
    await fixture.slots.writeSlot('account-a', credential('slot', NOW + 60 * 60_000), { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    const oldLive = credential('old', NOW - 1);
    await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', oldLive);
    recordSuccessor(fixture, oldLive, credential('slot'));
    const login = credential('newer-login', NOW + 2 * 60 * 60_000);
    let posts = 0;
    const result = await refresh(fixture, {
      postRefresh: async () => { posts += 1; return issued; },
      withConfigLock: async (fn) => { await takeOverAndLogIn(fixture, login); return fn(); },
    }, { creds: oldLive });
    assert.equal(posts, 0);
    assert.deepEqual(result, { outcome: 'deferred', deferReason: 'unexpected' });
    assert.equal(await readLive(fixture), login);
  });

  for (const { name, relogin } of [
    { name: 'a new login', relogin: credential('relogin', NOW + 60 * 60_000) },
    { name: 'a renewed access token on the same refresh token', relogin: buildCredential('renewed', { refreshToken: 'refresh-slot', expiresAt: NOW + 60 * 60_000 }) },
  ]) {
    it(`keeps ${name} written to the slot by another process during the POST, and stashes the successor`, async () => {
      const fixture = await refreshFixture();
      const result = await refresh(fixture, {
        postRefresh: async () => {
          await fixture.slots.writeSlot('account-a', relogin, { cause: 'add', by: 'qlb-cli', evidence: 'identity' });
          return issued;
        },
      });
      assert.equal(result.outcome, 'stashed');
      assert.equal((await fixture.slots.readSlot('account-a')).credential, relogin);
      assert.equal(await readLive(fixture), credential('slot'));
      assert.equal((await stashes(fixture)).length, 1);
    });
  }

  for (const outcome of ['posted', 'restored'] as const) {
    it(`a ${outcome} live login ends the account's wiped episode (T6)`, async () => {
      const fixture = await refreshFixture();
      let creds = credential('slot');
      if (outcome === 'restored') {
        const fresh = credential('slot', NOW + 60 * 60_000);
        await fixture.slots.writeSlot('account-a', fresh, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
        creds = JSON.stringify({ claudeAiOauth: { accessToken: 'old', refreshToken: 'old', expiresAt: NOW - 1 } });
        await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', creds);
        recordSuccessor(fixture, creds, fresh);
      }
      fixture.store.recordClaudeWipeEpisode({ accountId: 'account-a', wiped: true, ts: 100 });
      assert.equal((await refresh(fixture, {}, { creds })).outcome, outcome);
      fixture.store.recordClaudeWipeEpisode({ accountId: 'account-a', wiped: true, ts: 500 });
      assert.deepEqual(listReloginEvents(fixture.store.dbPath).filter((row) => row.kind === 'wiped').map((row) => row.ts), [100, 500]);
    });
  }

  it('writes the successor of a stashed successor that it adopted into the slot before the POST', async () => {
    const fixture = await refreshFixture();
    await fixture.slots.stashUnclaimed('fixture-stash', buildCredential('stashed', { expiresAt: NOW + 1_000 }), credentialLineage(credential('slot'))!, 'account-a');
    const posted: string[] = [];
    const result = await refresh(fixture, { postRefresh: async (request) => { posted.push(JSON.parse(request.body!).refresh_token); return issued; } });
    assert.deepEqual(posted, ['refresh-stashed']);
    assert.equal(result.outcome, 'posted');
    assert.equal(JSON.parse(await readLive(fixture)).claudeAiOauth.refreshToken, 'refresh-issued');
  });

  it('writes the successor of an attributed newer live login that it adopted into the slot before the POST', async () => {
    const fixture = await refreshFixture();
    const rotated = credential('rotated', NOW + 60_000);
    await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', rotated);
    fixture.deps.verdicts.set('account-a', 'a@example.test', credentialLineage(rotated)!, 'org-a', { match: true, source: 'oracle' });
    const posted: string[] = [];
    const result = await refresh(fixture, {
      postRefresh: async (request) => { posted.push(JSON.parse(request.body!).refresh_token); return issued; },
    }, { creds: rotated });
    assert.deepEqual(posted, ['refresh-rotated']);
    assert.equal(result.outcome, 'posted');
    assert.equal(JSON.parse((await fixture.slots.readSlot('account-a')).credential).claudeAiOauth.refreshToken, 'refresh-issued');
    assert.equal(JSON.parse(await readLive(fixture)).claudeAiOauth.refreshToken, 'refresh-issued');
    assert.deepEqual(await stashes(fixture), []);
  });

  it('writes nothing when the live login cannot be read after the POST', async () => {
    const fixture = await refreshFixture();
    const get = fixture.backend.get.bind(fixture.backend);
    let posted = false;
    fixture.backend.get = async (service, account) => {
      if (posted && service === fixture.liveOptions.paths.keychainService) throw new Error('fixture keychain locked');
      return get(service, account);
    };
    const result = await refresh(fixture, { postRefresh: async () => { posted = true; return issued; } });
    fixture.backend.get = get;
    assert.equal(result.outcome, 'stashed');
    assert.equal(await readLive(fixture), credential('slot'));
    assert.equal((await fixture.slots.readSlot('account-a')).credential, credential('slot'));
  });

  it('leaves the stashed successor alone while the newer login is live, and a later consume adopts it without a POST', async () => {
    const fixture = await refreshFixture();
    const login = credential('newer-login', NOW + 60 * 60_000);
    const first = await refresh(fixture, { postRefresh: async () => { await takeOverAndLogIn(fixture, login); return issued; } });
    assert.equal(first.outcome, 'stashed');
    let posts = 0;
    const next = await refresh(fixture, { postRefresh: async () => { posts += 1; return issued; } }, { creds: login });
    assert.equal(next.outcome, 'deferred');
    assert.equal(await readLive(fixture), login);
    assert.equal((await stashes(fixture)).length, 1);
    const consumed = await consumeClaudeSlot({
      slots: fixture.slots, now: () => NOW,
      withConsumeLock: async (fn) => fn(), withSwitchLock: async (fn) => fn(),
      postRefresh: async () => { posts += 1; return { status: 500, body: '' }; },
    }, { accountId: 'account-a', snapshot: credential('slot') });
    assert.equal(consumed.kind, 'current');
    assert.equal(posts, 0);
    assert.equal(credentialLineage((await fixture.slots.readSlot('account-a')).credential), credentialLineage(buildCredential('issued', { refreshToken: 'refresh-issued' })));
  });
  it('a later consume adopts the stashed successor even when it expires before the spent login would have', async () => {
    const fixture = await refreshFixture();
    const spent = credential('slot', NOW + 30_000);
    await fixture.slots.writeSlot('account-a', spent, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', spent);
    const posted: string[] = [];
    const postRefresh = async (request: { body?: string }) => {
      const token = JSON.parse(request.body!).refresh_token as string;
      const again = posted.includes(token);
      posted.push(token);
      if (again) return { status: 400, body: '{"error":"invalid_grant"}' };
      if (posted.length === 1) await takeOverAndLogIn(fixture, credential('newer-login', NOW + 60 * 60_000));
      return { status: 200, body: JSON.stringify({ access_token: `access-issued-${posted.length}`, refresh_token: `refresh-issued-${posted.length}`, expires_in: 10 }) };
    };
    assert.equal((await refresh(fixture, { postRefresh }, { creds: spent })).outcome, 'stashed');
    const consumed = await consumeClaudeSlot({
      slots: fixture.slots, now: () => NOW, withConsumeLock: async (fn) => fn(), withSwitchLock: async (fn) => fn(), postRefresh,
    }, { accountId: 'account-a', snapshot: spent });
    assert.notEqual(consumed.kind, 'dead');
    assert.deepEqual(posted.filter((token) => token === 'refresh-slot'), ['refresh-slot']);
    assert.equal(fixture.slots.getSlot('account-a')!.dead, false);
  });
  for (const { name, lifetimesS, then } of [
    { name: 'a 30 s login and its 10 s successor', lifetimesS: [30, 10], then: 'posted' },
    { name: 'a 30 min login and its 10 min successor', lifetimesS: [30 * 60, 10 * 60], then: 'restored' },
  ]) {
    it(`never sends a spent live login again after adopting its shorter-lived successor (${name})`, async () => {
      const fixture = await refreshFixture();
      const posted: string[] = [];
      const postRefresh = async (request: { body?: string }) => {
        const token = JSON.parse(request.body!).refresh_token as string;
        const again = posted.includes(token);
        posted.push(token);
        if (again) return { status: 400, body: '{"error":"invalid_grant"}' };
        return { status: 200, body: JSON.stringify({ access_token: `access-issued-${posted.length}`, refresh_token: `refresh-issued-${posted.length}`, expires_in: lifetimesS.shift() ?? 3600 }) };
      };
      assert.equal((await refresh(fixture, { postRefresh })).outcome, 'posted');
      const spent = await readLive(fixture);
      const get = fixture.backend.get.bind(fixture.backend);
      let liveUnreadable = false;
      fixture.backend.get = async (service, account) => {
        if (liveUnreadable && service === fixture.liveOptions.paths.keychainService) throw new Error('fixture keychain locked');
        return get(service, account);
      };
      const unanswered = await refresh(fixture, { postRefresh: async (request) => { const answer = await postRefresh(request); liveUnreadable = true; return answer; } }, { creds: spent });
      liveUnreadable = false;
      assert.equal(unanswered.outcome, 'stashed');
      const next = await refresh(fixture, { postRefresh }, { creds: spent });
      assert.deepEqual(posted.filter((token) => token === 'refresh-issued-1'), ['refresh-issued-1']);
      assert.equal(next.outcome, then);
      assert.equal(fixture.slots.getSlot('account-a')!.dead, false);
      assert.notEqual(JSON.parse(await readLive(fixture)).claudeAiOauth.refreshToken, 'refresh-issued-1');
    });
  }

  it('never adopts back the spent live login the slot descends from when only its expiry moved by 1 ms', async () => {
    const fixture = await refreshFixture();
    const spentAt = NOW + OAUTH_EXPIRY_BUFFER_MS;
    const spent = buildCredential('slot', { expiresAt: spentAt });
    await fixture.slots.writeSlot('account-a', spent, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', spent);
    const successor = buildCredential('issued', { expiresAt: NOW + 60 * 60_000 });
    await fixture.slots.stashUnclaimed('fixture-stash', successor, credentialLineage(spent)!, 'account-a');
    assert.equal((await fixture.slots.adoptStashedSuccessor('account-a'))?.credential, successor);
    await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', buildCredential('slot', { expiresAt: spentAt + 1 }));
    const posted: string[] = [];
    const postRefresh = async (request: { body?: string }) => {
      const token = JSON.parse(request.body!).refresh_token as string;
      posted.push(token);
      if (token === 'refresh-slot') return { status: 400, body: '{"error":"invalid_grant"}' };
      return { status: 200, body: JSON.stringify({ access_token: 'access-next', refresh_token: 'refresh-next', expires_in: 3600 }) };
    };

    const first = await refresh(fixture, { postRefresh }, { creds: spent });
    assert.equal(first.outcome, 'restored');
    assert.equal(credentialLineage((await fixture.slots.readSlot('account-a')).credential), credentialLineage(successor));
    assert.equal(credentialLineage(await readLive(fixture)), credentialLineage(successor));
    const later = NOW + 2 * 60 * 60_000;
    await refresh(fixture, { postRefresh, now: () => later }, { creds: await readLive(fixture) });
    assert.deepEqual(posted, ['refresh-issued']);
    assert.equal(fixture.slots.getSlot('account-a')!.dead, false);
  });

  for (const status of [307, 308] as const) {
    it(`sends a refresh answered with ${status} once and changes nothing`, async () => {
      const fixture = await refreshFixture();
      const server = await redirectingTokenServer(status);
      try {
        const result = await refresh(fixture, { postRefresh: (request) => sendRefresh({ ...request, url: server.url }) });
        assert.deepEqual(server.requests, ['POST /v1/oauth/token']);
        assert.deepEqual(result, { outcome: 'failed', reason: 'refresh-failed' });
        assert.equal(fixture.slots.getSlot('account-a')!.dead, false);
        assert.equal((await fixture.slots.readSlot('account-a')).credential, credential('slot'));
        assert.equal(await readLive(fixture), credential('slot'));
        assert.deepEqual(await stashes(fixture), []);
      } finally {
        await server.close();
      }
    });
  }

  for (const profile of ['the default profile', 'a CLAUDE_CONFIG_DIR profile'] as const) {
    for (const step of ['the successor', 'a restore'] as const) {
      it(`writes ${step} to the live login while holding the config lock qlb switch takes (${profile})`, async () => {
        const fixture = await refreshFixture(profile === 'the default profile' ? {} : { claudeConfigDir: 'profile' });
        let creds = credential('slot');
        if (step === 'a restore') {
          await fixture.slots.writeSlot('account-a', credential('slot', NOW + 60 * 60_000), { cause: 'post', by: 'qlb-cli', evidence: 'post' });
          creds = credential('old', NOW - 1);
          await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', creds);
          recordSuccessor(fixture, creds, credential('slot'));
        }
        const switchConfigPath = claudePaths({ home: fixture.liveOptions.home, env: fixture.liveOptions.env }).globalConfigPath;
        const set = fixture.backend.set.bind(fixture.backend);
        const switchLockDuringLiveWrites: string[] = [];
        fixture.backend.set = async (service, account, value) => {
          if (service === fixture.liveOptions.paths.keychainService) {
            switchLockDuringLiveWrites.push(await withClaudeConfigPathLock(switchConfigPath, { env: fixture.liveOptions.env, timeoutMs: 300, retryMinMs: 50, retryJitterMs: 0 }, () => 'free')
              .catch((error: unknown) => error instanceof ClaudeCodeLockTimeout ? 'held' : 'error'));
          }
          return set(service, account, value);
        };

        const result = await refresh(fixture, {}, { creds });
        assert.equal(result.outcome, step === 'a restore' ? 'restored' : 'posted');
        assert.deepEqual(switchLockDuringLiveWrites, ['held']);
      });
    }
  }
});

describe('Claude active refresh never sends a refresh token twice after an unknown answer (SAN-255)', () => {
  for (const { name, answer, first } of [
    { name: 'a network error', answer: async () => { throw new Error('fixture network down'); }, first: 'refresh-failed' },
    { name: 'a 503', answer: async () => ({ status: 503, body: '' }), first: 'refresh-failed' },
    { name: 'an unusable 200', answer: async () => ({ status: 200, body: '{}' }), first: 'refresh-failed' },
    { name: 'a 200 with an empty access token', answer: async () => ({ status: 200, body: '{"access_token":"","expires_in":3600}' }), first: 'refresh-failed' },
    { name: 'a 200 with a blank access token', answer: async () => ({ status: 200, body: '{"access_token":"  ","expires_in":3600}' }), first: 'refresh-failed' },
    { name: 'a 200 whose access token expires at once', answer: async () => ({ status: 200, body: '{"access_token":"access-next","expires_in":0}' }), first: 'refresh-failed' },
    { name: 'a 200 with an empty refresh token', answer: async () => ({ status: 200, body: '{"access_token":"access-next","refresh_token":"","expires_in":3600}' }), first: 'refresh-failed' },
    { name: 'a 200 with a blank refresh token', answer: async () => ({ status: 200, body: '{"access_token":"access-next","refresh_token":"  ","expires_in":3600}' }), first: 'refresh-failed' },
    { name: 'a 200 that echoes the token with an empty access token', answer: async () => ({ status: 200, body: '{"access_token":"","refresh_token":"refresh-slot","expires_in":3600}' }), first: 'refresh-failed' },
    { name: 'a 401 without an OAuth error', answer: async () => ({ status: 401, body: '{}' }), first: 'refresh-failed' },
    { name: 'invalid_client', answer: async () => ({ status: 401, body: '{"error":"invalid_client"}' }), first: 'invalid_client' },
  ]) {
    it(`holds the token after ${name}: the next refresh sends nothing`, async () => {
      const fixture = await refreshFixture();
      const posted: string[] = [];
      const postRefresh = async (request: { body?: string }) => { posted.push(JSON.parse(request.body!).refresh_token); return answer(); };
      assert.deepEqual(await refresh(fixture, { postRefresh }), { outcome: 'failed', reason: first });
      assert.equal((await fixture.slots.readSlot('account-a', { fresh: true })).credential, credential('slot'));
      assert.equal(await readLiveClaudeCredentials(fixture.liveOptions), credential('slot'));
      const again = await refresh(fixture, { postRefresh, slots: new ClaudeSlots({
        backend: fixture.backend, repository: SqliteClaudeSlotRepository.open(fixture.store.dbPath),
        stashDir: join(fixture.liveOptions.home, 'unclaimed'), now: () => NOW,
      }) });
      assert.deepEqual(again, { outcome: 'refused', reason: 'refresh-held' });
      assert.deepEqual(posted, ['refresh-slot']);
      assert.equal(fixture.slots.getSlot('account-a')!.dead, false);
    });
  }

  it('sends a token again when the server answered without issuing a new one', async () => {
    const fixture = await refreshFixture();
    const posted: string[] = [];
    let issued = 0;
    const postRefresh = async (request: { body?: string }) => {
      posted.push(JSON.parse(request.body!).refresh_token);
      return { status: 200, body: JSON.stringify({ access_token: `access-kept-${++issued}`, expires_in: 3600 }) };
    };
    const first = await refresh(fixture, { postRefresh });
    assert.equal(first.outcome, 'posted');
    const again = await refresh(fixture, { postRefresh }, { creds: 'working' in first ? first.working : '' });
    assert.equal(again.outcome, 'posted');
    assert.deepEqual(posted, ['refresh-slot', 'refresh-slot']);
  });

  it('sends nothing while the account\'s spend record is unreadable', async () => {
    const fixture = await refreshFixture();
    fixture.store.setConfig('claude.spend.account-a', '{');
    let posts = 0;
    assert.deepEqual(await refresh(fixture, { postRefresh: async () => { posts += 1; return { status: 503, body: '' }; } }), { outcome: 'refused', reason: 'refresh-held' });
    assert.equal(posts, 0);
    assert.equal(fixture.store.getConfig('claude.spend.account-a'), '{');
  });

  it('writes the hold to auto.log when the caller passes no warning sink, as the Pi gate does', async () => {
    const fixture = await refreshFixture();
    const postRefresh = async () => ({ status: 503, body: '' });
    await refresh(fixture, { postRefresh });
    assert.deepEqual(await refresh(fixture, { postRefresh }), { outcome: 'refused', reason: 'refresh-held' });
    const autoLog = join(dirname(fixture.store.dbPath), 'auto.log');
    assert.match(existsSync(autoLog) ? readFileSync(autoLog, 'utf8') : '', new RegExp(`^claude:refresh-held provider=anthropic account=account-a at=${NOW}$`, 'm'));
  });

  it('a POST that never answers holds the token for every later refresher', async () => {
    const fixture = await refreshFixture();
    const posted: string[] = [];
    const stolenLocks = { withCredentialLocks: async <T>(fn: (held: never) => Promise<T>) => fn({} as never) };
    void refresh(fixture, { ...stolenLocks, postRefresh: async (request) => { posted.push(JSON.parse(request.body!).refresh_token); return new Promise(() => {}); } });
    while (posted.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    const again = await refresh(fixture, { ...stolenLocks, postRefresh: async (request) => { posted.push(JSON.parse(request.body!).refresh_token); return { status: 503, body: '' }; } });
    assert.deepEqual(again, { outcome: 'refused', reason: 'refresh-held' });
    assert.deepEqual(posted, ['refresh-slot']);
  });
});

describe('Claude rotated backup resync (K6-5)', () => {
  async function fixture() {
    const value = await refreshFixture();
    const run = async (served: string, overrides: Record<string, unknown> = {}, holderObservation?: { aliveBefore: boolean; aliveAfter: boolean }, slotOverride?: { fingerprint: string }) => resyncRotatedBackup({
      slots: value.slots, store: value.store, live: value.liveOptions, env: value.liveOptions.env,
      verdicts: new ProbeVerdictMemo(), now: () => NOW,
      readLiveIdentity: () => ({ accountId: 'account-a', email: 'a@example.test', orgUuid: 'org-a' }),
      getProfile: async () => ({ status: 200, body: JSON.stringify({ account: { uuid: 'account-a', email: 'a@example.test' }, organization: { uuid: 'org-a' } }) }),
      withSwitchLock: async <T>(fn: () => Promise<T>) => fn(),
      withCredentialLocks: async <T>(fn: (held: never) => Promise<T>) => fn({} as never),
      ...overrides,
    }, { accountId: 'account-a', email: 'a@example.test', orgUuid: 'org-a', creds: served,
      slot: slotOverride ?? await value.slots.readSlot('account-a', { fresh: true }), holderObservation });
    return { ...value, run };
  }

  it('a fresh fetch resyncs the slot after an external rotation attributed by the oracle', async () => {
    const f = await fixture(); const served = credential('external', NOW + 60 * 60_000);
    await f.backend.set(f.liveOptions.paths.keychainService, 'fixture-user', served);
    await f.run(served);
    assert.equal((await f.slots.readSlot('account-a')).fingerprint, credentialLineage(served));
    assert.deepEqual({ ...f.store.listLineageTransitions('anthropic', 'account-a').at(-1) }, { from_fp: credentialLineage(credential('slot')), to_fp: credentialLineage(served) });
    const row = (f.store as unknown as { db: { prepare(sql: string): { get(...args: unknown[]): unknown } } }).db
      .prepare("SELECT cause, by, evidence FROM lineage_log WHERE provider = 'anthropic' AND account_id = ? ORDER BY id DESC")
      .get('account-a');
    assert.deepEqual({ ...(row as object) }, { cause: 'resync', by: 'tool', evidence: 'oracle' });
  });

  it('same lineage skips the resync', async () => {
    const f = await fixture(); let profiles = 0;
    await f.run(credential('slot'), { getProfile: async () => { profiles += 1; return { status: 500, body: '' }; } });
    assert.equal(profiles, 0);
  });

  it('a durable post edge skips the probe and resyncs without network', async () => {
    const f = await fixture(); const served = credential('post-successor', NOW + 60 * 60_000);
    f.store.recordLineage({ provider: 'anthropic', accountId: 'account-a', fromFp: credentialLineage(credential('slot')), toFp: credentialLineage(served)!,  cause: 'post', by: 'qlb-cli', evidence: 'post' });
    await f.backend.set(f.liveOptions.paths.keychainService, 'fixture-user', served);
    let profiles = 0; await f.run(served, { getProfile: async () => { profiles += 1; throw new Error('must not probe'); } });
    assert.equal(profiles, 0); assert.equal((await f.slots.readSlot('account-a')).fingerprint, credentialLineage(served));
  });

  it('a foreign probe mismatch skips the resync, warns once and caches the verdict', async () => {
    const f = await fixture(); const served = credential('foreign', NOW + 60 * 60_000); const verdicts = new ProbeVerdictMemo(); const warnings: string[] = [];
    await f.backend.set(f.liveOptions.paths.keychainService, 'fixture-user', served);
    const deps = { verdicts, warn: (line: string) => warnings.push(line), getProfile: async () => ({ status: 200, body: JSON.stringify({ account: { uuid: 'other' } }) }) };
    await f.run(served, deps); await f.run(served, deps);
    assert.equal(verdicts.get('account-a', 'a@example.test', credentialLineage(served)!, 'org-a')?.match, false); assert.equal(warnings.length, 1);
  });

  it('a profile without a uuid is unverifiable and never cached', async () => {
    const f = await fixture(); const served = credential('partial', NOW + 60 * 60_000); const verdicts = new ProbeVerdictMemo();
    await f.backend.set(f.liveOptions.paths.keychainService, 'fixture-user', served);
    await f.run(served, { verdicts, getProfile: async () => ({ status: 200, body: JSON.stringify({ account: { email: 'a@example.test' } }) }) });
    assert.equal(verdicts.get('account-a', 'a@example.test', credentialLineage(served)!, 'org-a'), undefined);
  });

  it('a normal Claude Code rotation with no holder observation records 0 relogin rows', async () => {
    const f = await fixture(); const served = credential('normal', NOW + 60 * 60_000);
    await f.backend.set(f.liveOptions.paths.keychainService, 'fixture-user', served); await f.run(served);
    assert.equal(listReloginEvents(f.store.dbPath).length, 0);
  });

  it('a login-expiry jump with L41 verified and a holder alive records one hard row', async () => {
    const f = await fixture(); const previous = JSON.stringify({ claudeAiOauth: { accessToken: 'access-before', refreshToken: 'refresh-before', expiresAt: NOW - 1, refreshTokenExpiresAt: NOW + 1_000_000 } }); const served = JSON.stringify({ claudeAiOauth: { accessToken: 'access-hard', refreshToken: 'refresh-hard', expiresAt: NOW + 60 * 60_000, refreshTokenExpiresAt: NOW + 2_000_000 } });
    await f.slots.writeSlot('account-a', previous, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    await f.backend.set(f.liveOptions.paths.keychainService, 'fixture-user', served); await f.run(served, { l41Verified: true }, { aliveBefore: true, aliveAfter: false });
    assert.deepEqual(listReloginEvents(f.store.dbPath).map(({ kind, evidence }) => ({ kind, evidence })), [{ kind: 'external-login', evidence: 'login-expiry-jump' }]);
  });

  it('a non-successor rotation observed with no holder at either point records one soft row', async () => {
    const f = await fixture(); const served = credential('soft', NOW + 60 * 60_000);
    await f.backend.set(f.liveOptions.paths.keychainService, 'fixture-user', served); await f.run(served, {}, { aliveBefore: false, aliveAfter: false });
    assert.deepEqual(listReloginEvents(f.store.dbPath).map((row) => row.evidence), ['unattributed-rotation']);
  });

  it('a probe failure skips the resync and retries next pass', async () => {
    const f = await fixture(); const served = credential('retry', NOW + 60 * 60_000); let probes = 0;
    await f.backend.set(f.liveOptions.paths.keychainService, 'fixture-user', served);
    const deps = { getProfile: async () => { probes += 1; if (probes === 1) throw new Error('fixture'); return { status: 200, body: JSON.stringify({ account: { uuid: 'account-a' } }) }; } };
    await f.run(served, deps); await f.run(served, deps);
    assert.equal(probes, 2); assert.equal((await f.slots.readSlot('account-a')).fingerprint, credentialLineage(served));
  });

  it('the lineage key binds the stored email and organization too', async () => {
    const f = await fixture(); const served = credential('identity-bound', NOW + 60 * 60_000); const verdicts = new ProbeVerdictMemo();
    verdicts.set('account-a', 'other@example.test', credentialLineage(served)!, 'org-a', { match: false, source: 'oracle' });
    verdicts.set('account-a', 'a@example.test', credentialLineage(served)!, 'other-org', { match: false, source: 'oracle' });
    await f.backend.set(f.liveOptions.paths.keychainService, 'fixture-user', served); await f.run(served, { verdicts });
    assert.equal((await f.slots.readSlot('account-a')).fingerprint, credentialLineage(served));
  });

  it('a verdict does not survive a slot identity change', async () => {
    const f = await fixture(); const served = credential('identity-change', NOW + 60 * 60_000);
    await f.backend.set(f.liveOptions.paths.keychainService, 'fixture-user', served);
    await f.run(served, { readLiveIdentity: () => ({ accountId: 'account-a', email: 'other@example.test', orgUuid: 'org-a' }) });
    assert.equal((await f.slots.readSlot('account-a')).fingerprint, credentialLineage(credential('slot')));
  });

  it('a K6-3 post memo with a missing post edge records 0 relogin rows', async () => {
    const f = await fixture(); const served = credential('post-memo', NOW + 60 * 60_000); const verdicts = new ProbeVerdictMemo();
    verdicts.set('account-a', 'a@example.test', credentialLineage(served)!, 'org-a', { match: true, source: 'post' });
    await f.backend.set(f.liveOptions.paths.keychainService, 'fixture-user', served);
    await f.run(served, { verdicts }, { aliveBefore: false, aliveAfter: false });
    assert.equal(listReloginEvents(f.store.dbPath).length, 0);
  });

  it('never resyncs over a posted-live-unwritten successor', async () => {
    const f = await fixture(); const served = credential('served-predecessor', NOW + 60 * 60_000); const successor = credential('issued-successor', NOW + 2 * 60 * 60_000);
    await f.slots.writeSlot('account-a', served, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    await f.slots.writeSlot('account-a', successor, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    await f.backend.set(f.liveOptions.paths.keychainService, 'fixture-user', served);
    const verdicts = new ProbeVerdictMemo();
    verdicts.set('account-a', 'a@example.test', credentialLineage(served)!, 'org-a', { match: true, source: 'oracle' });
    await f.run(served, { verdicts }, { aliveBefore: false, aliveAfter: false });
    assert.equal((await f.slots.readSlot('account-a')).fingerprint, credentialLineage(successor));
    assert.equal(f.store.listLineageTransitions('anthropic', 'account-a').some((edge) => edge.from_fp === credentialLineage(successor) && edge.to_fp === credentialLineage(served)), false);
    assert.equal(listReloginEvents(f.store.dbPath).length, 0);
  });

  it('never rolls the slot back when it moves to a successor while resync waits for locks', async () => {
    const f = await fixture(); const served = credential('race-served', NOW + 60 * 60_000); const successor = credential('race-successor', NOW + 2 * 60 * 60_000);
    await f.slots.writeSlot('account-a', served, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    await f.backend.set(f.liveOptions.paths.keychainService, 'fixture-user', served);
    const verdicts = new ProbeVerdictMemo();
    verdicts.set('account-a', 'a@example.test', credentialLineage(served)!, 'org-a', { match: true, source: 'oracle' });
    await f.run(served, {
      verdicts,
      withSwitchLock: async <T>(fn: () => Promise<T>) => {
        await f.slots.writeSlot('account-a', successor, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
        return fn();
      },
    }, undefined, { fingerprint: credentialLineage(credential('slot'))! });
    assert.equal((await f.slots.readSlot('account-a')).fingerprint, credentialLineage(successor));
    assert.equal(f.store.listLineageTransitions('anthropic', 'account-a').some((edge) => edge.from_fp === credentialLineage(successor) && edge.to_fp === credentialLineage(served)), false);
  });

  it('the same hard case after a restart records no second row', async () => {
    const f = await fixture(); const previous = JSON.stringify({ claudeAiOauth: { accessToken: 'access-before', refreshToken: 'refresh-before', expiresAt: NOW - 1, refreshTokenExpiresAt: NOW + 1_000_000 } }); const served = JSON.stringify({ claudeAiOauth: { accessToken: 'access-hard-restart', refreshToken: 'refresh-hard-restart', expiresAt: NOW + 60 * 60_000, refreshTokenExpiresAt: NOW + 2_000_000 } });
    await f.slots.writeSlot('account-a', previous, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    await f.backend.set(f.liveOptions.paths.keychainService, 'fixture-user', served);
    const originalWrite = f.slots.writeSlot.bind(f.slots);
    f.slots.writeSlot = async () => { throw new Error('fixture resync write failed'); };
    try {
      await f.run(served, { l41Verified: true }, { aliveBefore: false, aliveAfter: false });
      await f.run(served, { l41Verified: true, verdicts: new ProbeVerdictMemo() }, { aliveBefore: false, aliveAfter: false });
    } finally {
      f.slots.writeSlot = originalWrite;
    }
    assert.equal(listReloginEvents(f.store.dbPath).filter((row) => row.kind === 'external-login').length, 1);
  });

  it('the hook shares its memo with fetchActiveUsage and blocks a foreign rotation in the same pass', async () => {
    const f = await fixture(); const foreign = credential('hook-foreign', NOW + 60 * 60_000);
    await f.backend.set(f.liveOptions.paths.keychainService, 'fixture-user', foreign);
    const hook = resyncHook({
      slots: f.slots, store: f.store, live: f.liveOptions, env: f.liveOptions.env, verdicts: f.deps.verdicts, now: () => NOW,
      readLiveIdentity: () => ({ accountId: 'account-a', email: 'a@example.test', orgUuid: 'org-a' }),
      getProfile: async () => ({ status: 200, body: JSON.stringify({ account: { uuid: 'other-account' } }) }),
      withSwitchLock: async <T>(fn: () => Promise<T>) => fn(),
      withCredentialLocks: async <T>(fn: (held: never) => Promise<T>) => fn({} as never),
    });
    const result = await fetchActiveUsage({
      ...f.deps,
      postRefresh: async () => ({ status: 500, body: '' }),
      getUsage: async () => ({ status: 200, body: JSON.stringify({ five_hour: { utilization: 12 } }) }),
      afterAcceptedUsage: hook,
    }, { accountId: 'account-a', email: 'a@example.test', orgUuid: 'org-a', creds: foreign, degraded: false });
    assert.deepEqual(result, { sentinel: 'foreign-credential' });
  });

  it('a degraded read never feeds the resync write', async () => {
    const f = await fixture(); const served = credential('degraded-resync', NOW + 60 * 60_000); let profiles = 0;
    await f.backend.set(f.liveOptions.paths.keychainService, 'fixture-user', served);
    const hook = resyncHook({
      slots: f.slots, store: f.store, live: f.liveOptions, env: f.liveOptions.env, verdicts: f.deps.verdicts, now: () => NOW,
      readLiveIdentity: () => ({ accountId: 'account-a', email: 'a@example.test', orgUuid: 'org-a' }),
      getProfile: async () => { profiles += 1; return { status: 200, body: JSON.stringify({ account: { uuid: 'account-a' } }) }; },
      withSwitchLock: async <T>(fn: () => Promise<T>) => fn(),
      withCredentialLocks: async <T>(fn: (held: never) => Promise<T>) => fn({} as never),
    });
    await fetchActiveUsage({
      ...f.deps,
      postRefresh: async () => ({ status: 500, body: '' }),
      getUsage: async () => ({ status: 200, body: JSON.stringify({ five_hour: { utilization: 12 } }) }),
      afterAcceptedUsage: hook,
    }, { accountId: 'account-a', email: 'a@example.test', orgUuid: 'org-a', creds: served, degraded: true });
    assert.equal(profiles, 0);
    assert.equal((await f.slots.readSlot('account-a')).fingerprint, credentialLineage(credential('slot')));
  });

  it('a non-successor rotation with a holder alive records none', async () => {
    const f = await fixture(); const served = credential('holder', NOW + 60 * 60_000);
    await f.backend.set(f.liveOptions.paths.keychainService, 'fixture-user', served); await f.run(served, {}, { aliveBefore: true, aliveAfter: false });
    assert.equal(listReloginEvents(f.store.dbPath).length, 0);
  });

  it('L41 unverified writes no hard row', async () => {
    const f = await fixture(); const previous = JSON.stringify({ claudeAiOauth: { accessToken: 'access-before', refreshToken: 'refresh-before', expiresAt: NOW - 1, refreshTokenExpiresAt: NOW + 1_000_000 } }); const served = JSON.stringify({ claudeAiOauth: { accessToken: 'access-l41', refreshToken: 'refresh-l41', expiresAt: NOW + 60 * 60_000, refreshTokenExpiresAt: NOW + 2_000_000 } });
    await f.slots.writeSlot('account-a', previous, { cause: 'post', by: 'qlb-cli', evidence: 'post' }); await f.backend.set(f.liveOptions.paths.keychainService, 'fixture-user', served);
    await f.run(served, { l41Verified: false }, { aliveBefore: true, aliveAfter: false });
    assert.equal(listReloginEvents(f.store.dbPath).length, 0);
  });
});

describe('Keychain helper probe before the active Claude refresh POST (SAN-252)', () => {
  const issued = { status: 200, body: JSON.stringify({ access_token: 'access-issued', refresh_token: 'refresh-issued', expires_in: 3600 }) };
  const refusals: Record<string, () => never> = {
    'the helper refuses': () => { throw new Error('keychain helper signature mismatch'); },
    'the probe throws a non-Error': () => { throw 'timeout'; },
  };

  for (const [name, refuse] of Object.entries(refusals)) {
    it(`does not POST or change the slot, live login or stashes while the Keychain helper is unusable: ${name}`, async () => {
      const fixture = await refreshFixture();
      Object.assign(fixture.backend, { assertHelperUsable: refuse });
      let posts = 0;
      const result = await refresh(fixture, { postRefresh: async () => { posts += 1; return issued; } });
      assert.equal(posts, 0);
      assert.deepEqual(result, { outcome: 'failed', reason: 'refresh-not-sent' });
      assert.equal((await fixture.slots.readSlot('account-a', { fresh: true })).credential, credential('slot'));
      assert.equal(await fixture.backend.get(fixture.liveOptions.paths.keychainService, 'fixture-user'), credential('slot'));
      assert.deepEqual(await ClaudeSlots.listUnclaimedStashIndex(join(fixture.liveOptions.home, 'unclaimed')), []);
    });
  }

  it('leaves no refresh hold when the helper probe stops the POST (SAN-255)', async () => {
    const fixture = await refreshFixture();
    Object.assign(fixture.backend, { assertHelperUsable: refusals['the helper refuses'] });
    let posts = 0;
    const post = async () => { posts += 1; return issued; };
    assert.deepEqual(await refresh(fixture, { postRefresh: post }), { outcome: 'failed', reason: 'refresh-not-sent' });
    Object.assign(fixture.backend, { assertHelperUsable: () => {} });
    assert.equal((await refresh(fixture, { postRefresh: post })).outcome, 'posted');
    assert.equal(posts, 1);
  });

  it('reports a usage fetch the helper probe stopped as refresh-failed, with no POST and no usage GET', async () => {
    const fixture = await refreshFixture();
    Object.assign(fixture.backend, { assertHelperUsable: refusals['the helper refuses'] });
    let calls = 0;
    const result = await fetchActiveUsage({
      ...fixture.deps,
      postRefresh: async () => { calls += 1; return issued; },
      getUsage: async () => { calls += 1; return { status: 200, body: '{}' }; },
    }, { accountId: 'account-a', email: 'a@example.test', orgUuid: 'org-a', creds: credential('slot'), degraded: false });
    assert.deepEqual(result, { error: 'refresh-failed' });
    assert.equal(calls, 0);
  });

  it('probes the helper before the POST and refreshes when it is usable', async () => {
    const fixture = await refreshFixture();
    const calls: string[] = [];
    Object.assign(fixture.backend, { assertHelperUsable: () => { calls.push('helper'); } });
    const result = await refresh(fixture, { postRefresh: async () => { calls.push('post'); return issued; } });
    assert.equal(result.outcome, 'posted');
    assert.deepEqual(calls.slice(0, 2), ['helper', 'post']);
  });
});

describe('Claude active refresh reports every exit before the POST as refresh-not-sent', () => {
  const unsent: Record<string, { oauth: Record<string, unknown>; strikeDead?: () => Promise<never> }> = {
    'a refresh token that is not a string': { oauth: { accessToken: 'access-odd', refreshToken: 42 } },
    'no refresh token and a strike that throws': {
      oauth: { accessToken: 'access-bare' },
      strikeDead: async () => { throw new Error('fixture strike failure'); },
    },
  };

  for (const [name, { oauth, strikeDead }] of Object.entries(unsent)) {
    it(name, async () => {
      const fixture = await refreshFixture();
      const blob = JSON.stringify({ claudeAiOauth: oauth });
      await fixture.slots.writeSlot('account-a', blob, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
      await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', blob);
      if (strikeDead) Object.assign(fixture.slots, { strikeDead });
      let posts = 0;
      const result = await refresh(fixture, { postRefresh: async () => { posts += 1; return { status: 500, body: '' }; } }, { creds: blob });
      assert.deepEqual(result, { outcome: 'failed', reason: 'refresh-not-sent' });
      assert.equal(posts, 0);
      assert.equal(fixture.store.getConfig('claude.spend.account-a'), null);
    });
  }
});

describe('Claude active refresh orders the live login and the slot by lineage, never by expiry (SAN-270)', () => {
  const readLive = (fixture: RefreshFixture) => fixture.backend.get(fixture.liveOptions.paths.keychainService, 'fixture-user');

  const claudeCodeRotated = async (slotLifetimeMs: number, liveLifetimeMs: number, options: { lineageRecorded?: boolean } = {}) => {
    const fixture = await refreshFixture();
    const spent = credential('slot', NOW + slotLifetimeMs);
    await fixture.slots.writeSlot('account-a', spent, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    const rotated = credential('rotated', NOW + liveLifetimeMs);
    await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', rotated);
    if (options.lineageRecorded) recordSuccessor(fixture, spent, rotated);
    const posted: string[] = [];
    const postRefresh = async (request: { body?: string }) => {
      const token = JSON.parse(request.body!).refresh_token as string;
      posted.push(token);
      if (token === 'refresh-slot') return { status: 400, body: '{"error":"invalid_grant"}' };
      return { status: 200, body: JSON.stringify({ access_token: 'access-issued', refresh_token: 'refresh-issued', expires_in: 3600 }) };
    };
    return { fixture, spent, rotated, posted, postRefresh };
  };

  for (const { name, slotMs, liveMs, forced } of [
    { name: '30 s and 10 s left', slotMs: 30_000, liveMs: 10_000, forced: false },
    { name: '30 min and 10 min left', slotMs: 30 * 60_000, liveMs: 10 * 60_000, forced: false },
    { name: '30 min and 10 min left, after a usage 401', slotMs: 30 * 60_000, liveMs: 10 * 60_000, forced: true },
  ]) {
    it(`neither sends nor restores the slot over an unordered newer Claude Code login that expires sooner (${name})`, async () => {
      const { fixture, spent, rotated, posted, postRefresh } = await claudeCodeRotated(slotMs, liveMs);
      const warnings: string[] = [];
      const overrides: Partial<RefreshActiveLoginDeps> = { postRefresh, warn: (message) => warnings.push(message) };
      const input = { creds: rotated, ...(forced ? { forceRecord: { error: 'http-401' } } : {}) };
      const result = await refresh(fixture, overrides, input);
      await refresh(fixture, overrides, input);
      assert.deepEqual(posted, []);
      assert.equal(result.outcome, 'deferred');
      assert.equal(warnings.filter((warning) => warning.includes('qlb claude add --replace account-a')).length, 1);
      assert.equal(await readLive(fixture), rotated);
      assert.equal((await fixture.slots.readSlot('account-a')).credential, spent);
      assert.equal(fixture.slots.getSlot('account-a')!.dead, false);
    });
  }

  it('refreshes the live login that lineage records as the slot\'s successor, however soon it expires', async () => {
    const { fixture, posted, postRefresh, rotated } = await claudeCodeRotated(30_000, 10_000, { lineageRecorded: true });
    const result = await refresh(fixture, { postRefresh }, { creds: rotated });
    assert.deepEqual(posted, ['refresh-rotated']);
    assert.equal(result.outcome, 'posted');
    assert.equal(JSON.parse((await fixture.slots.readSlot('account-a')).credential).claudeAiOauth.refreshToken, 'refresh-issued');
    assert.equal(JSON.parse(await readLive(fixture)).claudeAiOauth.refreshToken, 'refresh-issued');
    assert.equal(fixture.slots.getSlot('account-a')!.dead, false);
  });

  const slotItem = (fixture: RefreshFixture) => fixture.backend.get(qlbKeychainService('anthropic', 'account-a'), QLB_KEYCHAIN_ACCOUNT);
  const crashAfterSlotKeychainWrite = async (fixture: RefreshFixture, predecessor: string, successor: string) => {
    await fixture.backend.set(qlbKeychainService('anthropic', 'account-a:prev'), QLB_KEYCHAIN_ACCOUNT, predecessor);
    await fixture.backend.set(qlbKeychainService('anthropic', 'account-a'), QLB_KEYCHAIN_ACCOUNT, successor);
  };
  const postsSpent = (spent: string, posted: string[]) => async (request: { body?: string }) => {
    const token = JSON.parse(request.body!).refresh_token as string;
    posted.push(token);
    if (token === spent) return { status: 400, body: '{"error":"invalid_grant"}' };
    return { status: 200, body: JSON.stringify({ access_token: 'access-issued', refresh_token: 'refresh-issued', expires_in: 3600 }) };
  };

  for (const spendRecorded of [true, false]) for (const attributed of [false, true]) {
    it(`changes neither the live login nor a slot Keychain copy ahead of its row when no lineage orders them (spend ${spendRecorded ? 'recorded' : 'absent'}, live ${attributed ? 'attributed' : 'unattributed'})`, async () => {
      const fixture = await refreshFixture();
      const spent = credential('slot');
      const successor = credential('successor', NOW + 60 * 60_000);
      if (spendRecorded) await fixture.slots.beginSpend('account-a', credentialLineage(spent)!, NOW);
      await crashAfterSlotKeychainWrite(fixture, spent, successor);
      if (attributed) fixture.deps.verdicts.set('account-a', 'a@example.test', credentialLineage(spent)!, 'org-a', { match: true, source: 'post' });
      const posted: string[] = [];
      const result = await refresh(fixture, { postRefresh: postsSpent('refresh-slot', posted), warn: () => undefined }, { creds: spent });
      assert.deepEqual(posted, []);
      assert.deepEqual(result, { outcome: 'deferred', deferReason: 'live-unattributed-newer' });
      assert.equal(await slotItem(fixture), successor);
      assert.equal(await readLive(fixture), spent);
      assert.equal(fixture.slots.getSlot('account-a')!.dead, false);
    });
  }

  for (const { name, liveMs, keychainMs } of [
    { name: '10 s and 30 s left', liveMs: 10_000, keychainMs: 30_000 },
    { name: '30 min and 10 min left', liveMs: 30 * 60_000, keychainMs: 10 * 60_000 },
  ]) {
    it(`changes neither the live login nor a slot Keychain copy ahead of its row when the lineage log records them in both orders (${name})`, async () => {
      const fixture = await refreshFixture();
      const predecessor = credential('predecessor', NOW + liveMs);
      await fixture.slots.writeSlot('account-a', predecessor, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
      await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', predecessor);
      const successor = credential('successor', NOW + keychainMs);
      await crashAfterSlotKeychainWrite(fixture, predecessor, successor);
      recordSuccessor(fixture, predecessor, successor);
      recordSuccessor(fixture, successor, predecessor);
      const posted: string[] = [];
      const warnings: string[] = [];
      const result = await refresh(fixture, { postRefresh: postsSpent('refresh-predecessor', posted), warn: (message) => warnings.push(message) }, { creds: predecessor });
      assert.deepEqual(posted, []);
      assert.deepEqual(result, { outcome: 'deferred', deferReason: 'live-unattributed-newer' });
      assert.equal(warnings.filter((warning) => warning.includes('qlb claude add --replace account-a')).length, 1);
      assert.equal(await slotItem(fixture), successor);
      assert.equal(await readLive(fixture), predecessor);
      assert.equal(fixture.slots.getSlot('account-a')!.dead, false);
    });
  }

  it('neither uses nor sends a fresh unordered login that replaced the observed one while the refresh waited for its locks', async () => {
    const fixture = await refreshFixture();
    const observed = credential('slot');
    const rotated = credential('rotated', NOW + 60 * 60_000);
    await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', rotated);
    const posted: string[] = [];
    const warnings: string[] = [];
    const result = await refresh(fixture, { postRefresh: postsSpent('refresh-slot', posted), warn: (message) => warnings.push(message) }, { creds: observed });
    assert.deepEqual(posted, []);
    assert.deepEqual(result, { outcome: 'deferred', deferReason: 'live-unattributed-newer' });
    assert.equal(warnings.filter((warning) => warning.includes('qlb claude add --replace account-a')).length, 1);
    assert.equal(await readLive(fixture), rotated);
    assert.equal((await fixture.slots.readSlot('account-a')).credential, observed);
  });

  for (const forced of [false, true]) {
    it(`never sends a live login that lineage records as spent by the slot row, while the slot Keychain copy is ahead of that row (${forced ? 'after a usage 401' : 'expired'})`, async () => {
      const fixture = await refreshFixture();
      const spent = credential('slot');
      const issued = credential('issued-1');
      await fixture.slots.writeSlot('account-a', issued, { cause: 'post', by: 'qlb-gate', evidence: 'post' });
      const successor = credential('issued-2', NOW + 60 * 60_000);
      await fixture.slots.beginSpend('account-a', credentialLineage(issued)!, NOW);
      await crashAfterSlotKeychainWrite(fixture, issued, successor);
      fixture.deps.verdicts.set('account-a', 'a@example.test', credentialLineage(spent)!, 'org-a', { match: true, source: 'post' });
      const posted: string[] = [];
      const result = await refresh(fixture, { postRefresh: postsSpent('refresh-slot', posted) }, { creds: spent, ...(forced ? { forceRecord: { error: 'http-401' } } : {}) });
      assert.deepEqual(posted, forced ? ['refresh-issued-2'] : []);
      assert.equal(result.outcome, forced ? 'posted' : 'restored');
      assert.notEqual(JSON.parse(await readLive(fixture)).claudeAiOauth.refreshToken, 'refresh-slot');
      assert.equal(fixture.slots.getSlot('account-a')!.dead, false);
    });
  }

  for (const { name, liveExpiresAt, slotKeeps } of [
    { name: 'an earlier expiry', liveExpiresAt: NOW + 30 * 60_000, slotKeeps: true },
    { name: 'the same expiry', liveExpiresAt: NOW + 60 * 60_000, slotKeeps: true },
    { name: 'a later expiry', liveExpiresAt: NOW + 2 * 60 * 60_000, slotKeeps: false },
  ]) {
    it(`adopts a live copy of the slot's refresh token with ${name} into the slot only when it is newer`, async () => {
      const fixture = await refreshFixture();
      const slotCopy = buildCredential('slot-copy', { refreshToken: 'refresh-slot', expiresAt: NOW + 60 * 60_000 });
      await fixture.slots.writeSlot('account-a', slotCopy, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
      const liveCopy = buildCredential('live-copy', { refreshToken: 'refresh-slot', expiresAt: liveExpiresAt });
      await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', liveCopy);
      const result = await refresh(fixture, {}, { creds: slotCopy });
      assert.deepEqual(result, { outcome: 'adopted', working: liveCopy });
      assert.equal((await fixture.slots.readSlot('account-a')).credential, slotKeeps ? slotCopy : liveCopy);
    });
  }
});

describe('Claude refresh after a replace that died before its commit (H7)', () => {
  it('keeps the stash that is the last copy of the replaced token once the refresh posts the Keychain login', async () => {
    const fixture = await refreshFixture();
    const replaced = credential('slot');
    const relogin = credential('relogin');
    const stashId = '2026-10-01T00-00-00Z';
    const slotItem = qlbKeychainService('anthropic', 'account-a');
    const prevItem = qlbKeychainService('anthropic', 'account-a:prev');
    await fixture.slots.stashUnclaimed(stashId, replaced, 'sha256:an-older-token', 'account-a');
    // `qlb claude add --replace` persisted the live login into both slot items, then died before its SQLite commit.
    await fixture.backend.set(fixture.liveOptions.paths.keychainService, 'fixture-user', relogin);
    await fixture.backend.set(prevItem, QLB_KEYCHAIN_ACCOUNT, replaced);
    await fixture.backend.set(slotItem, QLB_KEYCHAIN_ACCOUNT, relogin);

    const result = await refresh(fixture, {
      postRefresh: async () => ({ status: 200, body: JSON.stringify({ access_token: 'access-kept', expires_in: 3600 }) }),
    }, { creds: relogin });

    assert.equal(result.outcome, 'posted');
    assert.equal(credentialLineage(await fixture.backend.get(slotItem, QLB_KEYCHAIN_ACCOUNT)), credentialLineage(relogin));
    assert.equal(await fixture.backend.get(prevItem, QLB_KEYCHAIN_ACCOUNT), relogin, 'the slot items no longer hold the replaced token');
    await assert.rejects(fixture.slots.discardUnclaimed(stashId, 'account-a'), /cannot prove/);
    const kept = JSON.parse(await fixture.backend.get(qlbKeychainService('anthropic', `unclaimed:${stashId}`), QLB_KEYCHAIN_ACCOUNT)) as { credential: string };
    assert.equal(kept.credential, replaced);
  });
});

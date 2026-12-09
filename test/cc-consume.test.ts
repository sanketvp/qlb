// Ported from claude-swap v0.28.0 (MIT) tests/test_switcher.py:9826-10386.
import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';

import { productionRequest } from '../src/auto';
import { credentialFingerprint } from '../src/anthropic-oauth';
import { consumeClaudeSlot, consumeClaudeSlotOrStash, defaultStashTimestamp, type ConsumeGateDeps } from '../src/cc-consume';
import { ClaudeSlots, InMemoryClaudeSlotRepository, SqliteClaudeSlotRepository, type ClaudeSlotBackend } from '../src/cc-slots';
import { claudeRefreshHoldCheck } from '../src/checks/claude-refresh-hold';
import { beginCutover } from '../src/lifecycle';
import { openStore, openStoreConnection } from '../src/store';
import { MockKeychain, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService, type KeychainBackend } from '../src/keychain';
import { recordStash } from '../src/unclaimed-index';
import { scratchCredentialLocks } from '../test-support/claude-code-takeover';
import { assertReopened, flowBackend } from '../test-support/flow-backend';
import { credential as buildCredential } from '../test-support/claude-fixtures';
import { redirectingTokenServer } from '../test-support/redirecting-token-server';

const NOW = 1_000_000;

const credential = (tag: string, expiresAt = NOW - 1): string => buildCredential(tag, { expiresAt });

function fixture(backend: KeychainBackend = new MockKeychain()): { slots: ClaudeSlots; backend: KeychainBackend; deps: ConsumeGateDeps; posts: () => number } {
  const slots = new ClaudeSlots({
    backend,
    repository: new InMemoryClaudeSlotRepository(),
    stashDir: join(mkdtempSync(join(tmpdir(), 'qlb-cc-consume-')), 'unclaimed'),
    now: () => NOW,
  });
  let count = 0;
  const deps: ConsumeGateDeps = {
    slots,
    now: () => NOW,
    withConsumeLock: async (fn) => fn(),
    withSwitchLock: async (fn) => fn(),
    postRefresh: async () => {
      count += 1;
      return { status: 200, body: JSON.stringify({ access_token: `access-issued-${count}`, refresh_token: `refresh-issued-${count}`, expires_in: 3600 }) };
    },
  };
  return { slots, backend, deps, posts: () => count };
}

describe('Claude consume gate (K3 / AC6)', () => {
  it('N8 returns a changed, fresh re-read without a POST', async () => {
    const { slots, deps, posts } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('before'), source: 'cswap-import' });
    const snapshot = (await slots.readSlot('account-a')).credential;
    await slots.writeSlot('account-a', credential('racer', NOW + 600_000), { cause: 'post' });

    const result = await consumeClaudeSlot(deps, { accountId: 'account-a', snapshot });
    assert.equal(result.kind, 'current');
    assert.equal(posts(), 0);
  });

  it('N8 POSTs a changed but expired re-read', async () => {
    const { slots, deps, posts } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('before'), source: 'cswap-import' });
    const snapshot = (await slots.readSlot('account-a')).credential;
    await slots.writeSlot('account-a', credential('racer'), { cause: 'post' });

    const result = await consumeClaudeSlot(deps, { accountId: 'account-a', snapshot });
    assert.equal(result.kind, 'refreshed');
    assert.equal(posts(), 1);
  });

  it('N8 POSTs an unchanged access-token 401 retry', async (t) => {
    const flow = flowBackend();
    const { slots, deps, posts } = fixture(flow.backend);
    await slots.createSlot({ accountId: 'account-a', credential: credential('before'), source: 'cswap-import' });
    const snapshot = (await slots.readSlot('account-a')).credential;

    const result = await consumeClaudeSlot(deps, { accountId: 'account-a', snapshot });
    assert.equal(result.kind, 'refreshed');
    assert.equal(posts(), 1);
    const refreshed = (await slots.readSlot('account-a', { fresh: true })).credential;
    assert.match(refreshed, /refresh-issued-1/);
    assertReopened(t, 'claude-consume-refresh', flow, [
      { service: qlbKeychainService('anthropic', 'account-a'), account: QLB_KEYCHAIN_ACCOUNT, value: refreshed },
    ], ['access-issued-1', 'refresh-issued-1']);
  });

  it('serializes concurrent consumers so one refresh token is POSTed once', async () => {
    const { slots, deps, posts } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('before'), source: 'cswap-import' });
    let tail = Promise.resolve();
    deps.withConsumeLock = async (fn) => {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      try { return await fn(); } finally { release(); }
    };

    const [first, second] = await Promise.all([
      consumeClaudeSlot(deps, { accountId: 'account-a', snapshot: credential('before') }),
      consumeClaudeSlot(deps, { accountId: 'account-a', snapshot: credential('before') }),
    ]);
    assert.equal(first.kind, 'refreshed');
    assert.equal(second.kind, 'current');
    assert.equal(posts(), 1);
  });

  it('returns the racer credential after a post-POST CAS conflict', async (t) => {
    const flow = flowBackend();
    const { slots, deps } = fixture(flow.backend);
    await slots.createSlot({ accountId: 'account-a', credential: credential('before'), source: 'cswap-import' });
    let postCount = 0;
    deps.postRefresh = async () => {
      postCount += 1;
      await slots.writeSlot('account-a', credential('racer', NOW + 600_000), { cause: 'post' });
      return { status: 200, body: JSON.stringify({ access_token: 'access-issued', refresh_token: 'refresh-issued', expires_in: 3600 }) };
    };

    let stashes = 0;
    let stashService = '';
    const stash = slots.stashUnclaimed.bind(slots);
    slots.stashUnclaimed = async (...args) => {
      stashes += 1;
      stashService = qlbKeychainService('anthropic', `unclaimed:${args[0]}`);
      return stash(...args);
    };

    const result = await consumeClaudeSlot(deps, { accountId: 'account-a', snapshot: credential('before') });
    assert.equal(result.kind, 'current');
    assert.equal(result.credential, credential('racer', NOW + 600_000));
    assert.equal(result.stashed, true);
    assert.equal(stashes, 1);
    assert.equal(postCount, 1);
    const stashed = await flow.backend.get(stashService, QLB_KEYCHAIN_ACCOUNT);
    assert.match(stashed, /refresh-issued/);
    assertReopened(t, 'claude-consume-cas-stash', flow, [
      { service: stashService, account: QLB_KEYCHAIN_ACCOUNT, value: stashed },
      { service: qlbKeychainService('anthropic', 'account-a'), account: QLB_KEYCHAIN_ACCOUNT, value: credential('racer', NOW + 600_000) },
    ], ['access-issued', 'refresh-issued', 'access-racer', 'refresh-racer']);
  });

  it('installs the issued successor over a same-lineage racer write, and the next consume is current without another POST', async () => {
    const { slots, deps } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('before'), source: 'cswap-import' });
    const racer = JSON.stringify({ claudeAiOauth: { accessToken: 'access-racer', refreshToken: 'refresh-before', expiresAt: NOW - 1 } });
    let posts = 0;
    deps.postRefresh = async () => {
      posts += 1;
      await slots.writeSlot('account-a', racer, { cause: 'post' });
      return { status: 200, body: JSON.stringify({ access_token: 'access-issued', refresh_token: 'refresh-issued', expires_in: 3600 }) };
    };

    assert.equal((await consumeClaudeSlot(deps, { accountId: 'account-a', snapshot: credential('before') })).kind, 'refreshed');
    assert.equal((await consumeClaudeSlot(deps, { accountId: 'account-a', snapshot: racer })).kind, 'current');
    assert.equal(posts, 1);
    assert.match((await slots.readSlot('account-a', { fresh: true })).credential, /refresh-issued/);
  });

  it('returns busy without posting when the consume lock is unavailable', async () => {
    const { slots, deps, posts } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('before'), source: 'cswap-import' });
    deps.withConsumeLock = async () => { throw new Error('consume lock unavailable'); };

    assert.equal((await consumeClaudeSlot(deps, { accountId: 'account-a', snapshot: credential('before') })).kind, 'busy');
    assert.equal(posts(), 0);
  });

  it('stashes a successor after a persist failure and adopts it without a second POST', async () => {
    class FailingSlotBackend implements ClaudeSlotBackend {
      readonly inner = new MockKeychain();
      failSlotWrite = false;
      async get(service: string, account: string): Promise<string> { return this.inner.get(service, account); }
      async set(service: string, account: string, value: string): Promise<void> {
        if (this.failSlotWrite && service === 'qlb:anthropic:account-a') throw new Error('fixture persist failure');
        return this.inner.set(service, account, value);
      }
      async delete(service: string, account: string): Promise<void> { return this.inner.delete(service, account); }
    }
    const backend = new FailingSlotBackend();
    const slots = new ClaudeSlots({ backend, repository: new InMemoryClaudeSlotRepository(), stashDir: join(mkdtempSync(join(tmpdir(), 'qlb-cc-consume-')), 'unclaimed'), now: () => NOW });
    await slots.createSlot({ accountId: 'account-a', credential: credential('before'), source: 'cswap-import' });
    let posts = 0;
    const deps: ConsumeGateDeps = {
      slots, now: () => NOW, withConsumeLock: async (fn) => fn(), withSwitchLock: async (fn) => fn(),
      postRefresh: async () => ({ status: 200, body: JSON.stringify({ access_token: `access-issued-${++posts}`, refresh_token: 'refresh-issued', expires_in: 3600 }) }),
      stashTimestamp: () => 'fixture-stash',
    };
    backend.failSlotWrite = true;
    assert.equal((await consumeClaudeSlot(deps, { accountId: 'account-a', snapshot: credential('before') })).kind, 'transient');
    backend.failSlotWrite = false;

    assert.equal((await consumeClaudeSlot(deps, { accountId: 'account-a', snapshot: credential('before') })).kind, 'current');
    assert.equal(posts, 1);
  });

  it('reports invalid_client as systemic without treating the slot as dead', async () => {
    const { slots, deps, posts } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('before'), source: 'cswap-import' });
    let postCalls = 0;
    deps.postRefresh = async () => {
      postCalls += 1;
      return { status: 400, body: '{"error":"invalid_client"}' };
    };
    const result = await consumeClaudeSlot(deps, { accountId: 'account-a', snapshot: credential('before') });
    assert.equal(result.kind, 'systemic');
    assert.equal(postCalls, 1);
    assert.equal(posts(), 0);
    assert.equal(slots.listSlots()[0]?.dead, false);
  });

  it('a fresh ClaudeSlots instance adopts a prior Keychain stash without another POST', async () => {
    class FailingSlotBackend implements ClaudeSlotBackend {
      readonly inner = new MockKeychain();
      failSlotWrite = false;
      async get(service: string, account: string): Promise<string> { return this.inner.get(service, account); }
      async set(service: string, account: string, value: string): Promise<void> {
        if (this.failSlotWrite && service === 'qlb:anthropic:account-a') throw new Error('fixture persist failure');
        return this.inner.set(service, account, value);
      }
      async delete(service: string, account: string): Promise<void> { return this.inner.delete(service, account); }
    }
    const backend = new FailingSlotBackend();
    const repository = new InMemoryClaudeSlotRepository();
    const stashDir = join(mkdtempSync(join(tmpdir(), 'qlb-cc-consume-')), 'unclaimed');
    const first = new ClaudeSlots({ backend, repository, stashDir, now: () => NOW });
    await first.createSlot({ accountId: 'account-a', credential: credential('before'), source: 'cswap-import' });
    let posts = 0;
    const makeDeps = (slots: ClaudeSlots): ConsumeGateDeps => ({
      slots, now: () => NOW, withConsumeLock: async (fn) => fn(), withSwitchLock: async (fn) => fn(),
      postRefresh: async () => ({ status: 200, body: JSON.stringify({ access_token: `access-issued-${++posts}`, refresh_token: 'refresh-issued', expires_in: 3600 }) }),
      stashTimestamp: () => 'restart-stash',
    });
    backend.failSlotWrite = true;
    assert.equal((await consumeClaudeSlot(makeDeps(first), { accountId: 'account-a', snapshot: credential('before') })).kind, 'transient');
    backend.failSlotWrite = false;

    const second = new ClaudeSlots({ backend, repository, stashDir, now: () => NOW });
    assert.equal((await consumeClaudeSlot(makeDeps(second), { accountId: 'account-a', snapshot: credential('before') })).kind, 'current');
    assert.equal(posts, 1);
  });

  it('defers only the account with an unreadable stash, without posting it', async () => {
    class UnreadableStashBackend implements ClaudeSlotBackend {
      readonly inner = new MockKeychain();
      unreadable = false;
      async get(service: string, account: string): Promise<string> {
        if (this.unreadable && service.includes(':unclaimed:')) throw new Error('fixture unreadable stash');
        return this.inner.get(service, account);
      }
      async set(service: string, account: string, value: string): Promise<void> { return this.inner.set(service, account, value); }
      async delete(service: string, account: string): Promise<void> { return this.inner.delete(service, account); }
    }
    const backend = new UnreadableStashBackend();
    const slots = new ClaudeSlots({ backend, repository: new InMemoryClaudeSlotRepository(), stashDir: join(mkdtempSync(join(tmpdir(), 'qlb-cc-consume-')), 'unclaimed'), now: () => NOW });
    await slots.createSlot({ accountId: 'account-a', credential: credential('a'), source: 'cswap-import' });
    await slots.createSlot({ accountId: 'account-b', credential: credential('b'), source: 'cswap-import' });
    const consumedFp = (await slots.readSlot('account-a')).fingerprint;
    await slots.stashUnclaimed('unreadable-a', credential('issued-a'), consumedFp, 'account-a');
    backend.unreadable = true;
    let posts = 0;
    const deps: ConsumeGateDeps = {
      slots, now: () => NOW, withConsumeLock: async (fn) => fn(), withSwitchLock: async (fn) => fn(),
      postRefresh: async () => ({ status: 200, body: JSON.stringify({ access_token: `access-issued-${++posts}`, refresh_token: 'refresh-issued', expires_in: 3600 }) }),
    };
    assert.equal((await consumeClaudeSlot(deps, { accountId: 'account-a', snapshot: credential('a') })).kind, 'stash-unreadable');
    assert.equal(posts, 0);
    assert.equal((await consumeClaudeSlot(deps, { accountId: 'account-b', snapshot: credential('b') })).kind, 'refreshed');
    assert.equal(posts, 1);
  });

  it('writes the issued successor after a same-lineage post-POST CAS conflict', async () => {
    const { slots, deps } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('before'), source: 'cswap-import' });
    const racer = JSON.stringify({ claudeAiOauth: { accessToken: 'access-racer', refreshToken: 'refresh-before', expiresAt: NOW + 600_000, subscriptionType: 'racer-tier' } });
    let stashes = 0;
    const stash = slots.stashUnclaimed.bind(slots);
    slots.stashUnclaimed = async (...args) => {
      stashes += 1;
      return stash(...args);
    };
    deps.postRefresh = async () => {
      await slots.writeSlot('account-a', racer, { cause: 'post' });
      return { status: 200, body: JSON.stringify({ access_token: 'access-issued', refresh_token: 'refresh-issued', expires_in: 3600 }) };
    };

    const result = await consumeClaudeSlot(deps, { accountId: 'account-a', snapshot: credential('before') });
    assert.equal(result.kind, 'refreshed');
    assert.equal(result.stashed, undefined);
    assert.equal(stashes, 0);
    assert.equal((await slots.readSlot('account-a')).credential, result.credential);
    const stored = JSON.parse(result.credential ?? '{}');
    assert.equal(stored.claudeAiOauth.subscriptionType, 'racer-tier');
    assert.equal(stored.claudeAiOauth.accessToken, 'access-issued');
    assert.equal(stored.claudeAiOauth.refreshToken, 'refresh-issued');
    assert.equal(stored.claudeAiOauth.expiresAt, NOW + 3_600_000);
  });

  it('does not let restore interleave a consume CAS held by the shared switch lock', async () => {
    let tail = Promise.resolve();
    let releaseCas!: () => void;
    let enteredCas!: () => void;
    const casEntered = new Promise<void>((resolve) => { enteredCas = resolve; });
    const allowCas = new Promise<void>((resolve) => { releaseCas = resolve; });
    let lockCalls = 0;
    const sharedSwitchLock = async <T>(fn: () => Promise<T>): Promise<T> => {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      try {
        lockCalls += 1;
        if (lockCalls === 3) {
          enteredCas();
          await allowCas;
        }
        return await fn();
      } finally {
        release();
      }
    };
    const backend = new MockKeychain();
    const slots = new ClaudeSlots({
      backend, repository: new InMemoryClaudeSlotRepository(),
      stashDir: join(mkdtempSync(join(tmpdir(), 'qlb-cc-consume-')), 'unclaimed'), now: () => NOW,
      withSwitchLock: sharedSwitchLock,
    });
    await slots.createSlot({ accountId: 'account-a', credential: credential('before'), source: 'cswap-import' });
    const consumedFp = (await slots.readSlot('account-a')).fingerprint;
    const deps: ConsumeGateDeps = {
      slots, now: () => NOW, withConsumeLock: async (fn) => fn(), withSwitchLock: sharedSwitchLock,
      postRefresh: async () => {
        await slots.stashUnclaimed('restore-race', credential('restore'), consumedFp, 'account-a');
        // Retaining the token makes the later restore valid only after the gate writes.
        return { status: 200, body: JSON.stringify({ access_token: 'access-issued', expires_in: 3600 }) };
      },
    };

    const consuming = consumeClaudeSlot(deps, { accountId: 'account-a', snapshot: credential('before') });
    await casEntered;
    let restored = false;
    const restoring = slots.restoreUnclaimed('restore-race', 'account-a').then(() => { restored = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(restored, false);
    releaseCas();
    assert.equal((await consuming).kind, 'refreshed');
    await restoring;
    assert.equal((await slots.readSlot('account-a')).credential, credential('restore'));
  });

  it('ignores a throwing warning sink after stashing an issued successor', async () => {
    const { slots, deps } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('before'), source: 'cswap-import' });
    slots.writeSlot = async () => { throw new Error('fixture persist failure'); };
    deps.warn = () => { throw new Error('fixture warn failure'); };

    const result = await consumeClaudeSlot(deps, { accountId: 'account-a', snapshot: credential('before') });
    assert.equal(result.kind, 'transient');
    assert.equal(result.stashed, true);
    assert.ok(result.credential);
  });

  it('returns the issued successor rather than busy when stash id generation throws', async () => {
    const { slots, deps } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('before'), source: 'cswap-import' });
    slots.writeSlot = async () => { throw new Error('fixture persist failure'); };
    const warnings: string[] = [];
    deps.warn = (message) => { warnings.push(message); };
    deps.stashTimestamp = () => { throw new Error('SECRET-TOKEN-XYZ'); };

    const result = await consumeClaudeSlot(deps, { accountId: 'account-a', snapshot: credential('before') });
    assert.equal(result.kind, 'consume-gate-unpersisted');
    assert.equal(result.stashed, false);
    assert.ok(result.credential);
    assert.doesNotMatch(JSON.stringify({ warnings, result }), /SECRET-TOKEN-XYZ/);
  });

  it('returns successor-unpersisted rather than discarding an issued successor after a CAS-conflict stash failure', async () => {
    class FailingStashBackend implements ClaudeSlotBackend {
      readonly inner = new MockKeychain();
      failStash = false;
      async get(service: string, account: string): Promise<string> { return this.inner.get(service, account); }
      async set(service: string, account: string, value: string): Promise<void> {
        if (this.failStash && service.includes(':unclaimed:')) throw new Error('fixture stash failure');
        return this.inner.set(service, account, value);
      }
      async delete(service: string, account: string): Promise<void> { return this.inner.delete(service, account); }
    }
    const backend = new FailingStashBackend();
    const stashDir = join(mkdtempSync(join(tmpdir(), 'qlb-cc-consume-')), 'blocked-stash-dir');
    const slots = new ClaudeSlots({ backend, repository: new InMemoryClaudeSlotRepository(), stashDir, now: () => NOW });
    await slots.createSlot({ accountId: 'account-a', credential: credential('before'), source: 'cswap-import' });
    const racer = credential('racer', NOW + 600_000);
    const deps: ConsumeGateDeps = {
      slots, now: () => NOW, withConsumeLock: async (fn) => fn(), withSwitchLock: async (fn) => fn(),
      stashTimestamp: () => 'failed-stash',
      postRefresh: async () => {
        await slots.writeSlot('account-a', racer, { cause: 'post' });
        writeFileSync(stashDir, 'blocked');
        backend.failStash = true;
        return { status: 200, body: JSON.stringify({ access_token: 'access-issued', refresh_token: 'refresh-issued', expires_in: 3600 }) };
      },
    };
    const result = await consumeClaudeSlot(deps, { accountId: 'account-a', snapshot: credential('before') });
    assert.equal(result.kind, 'consume-gate-unpersisted');
    assert.equal(result.stashed, false);
    assert.equal(result.successorFailure?.kind, 'successor-unpersisted');
    assert.match(result.successorFailure?.stashFailure ?? '', /unclaimed|persist/i);
    assert.notEqual(result.credential, racer);
  });

  it('default stash id is accepted by the Windows-safe rule', () => {
    const id = defaultStashTimestamp(NOW);
    assert.doesNotMatch(id, /[\x00-\x1F\x7F\\/:*?"<>|]|[. ]$/);
  });

  it('generates collision-free default stash IDs across child processes', () => {
    const modulePath = join(__dirname, '..', 'src', 'cc-consume.js');
    const child = (): string[] => {
      const result = spawnSync(process.execPath, ['-e',
        "const { defaultStashTimestamp } = require(process.argv[1]); for (let i = 0; i < 100; i += 1) console.log(defaultStashTimestamp(1000000));",
        modulePath,
      ], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim().split('\n').filter(Boolean);
    };
    const ids = [...child(), ...child(), defaultStashTimestamp(NOW), defaultStashTimestamp(NOW)];
    assert.equal(new Set(ids).size, ids.length);
  });
});

describe('Keychain helper probe before a Claude refresh POST (SAN-252)', () => {
  const refusals: Record<string, () => never> = {
    'the helper refuses': () => { throw new Error('keychain helper signature mismatch'); },
    'the probe throws a non-Error': () => { throw 'timeout'; },
  };

  for (const [name, refuse] of Object.entries(refusals)) {
    it(`does not POST or change the slot while the Keychain helper is unusable: ${name}`, async () => {
      const { slots, backend, deps, posts } = fixture();
      await slots.createSlot({ accountId: 'account-a', credential: credential('before'), source: 'cswap-import' });
      Object.assign(backend, { assertHelperUsable: refuse });
      const result = await consumeClaudeSlot(deps, { accountId: 'account-a', snapshot: credential('before') });
      assert.equal(result.kind, 'transient');
      assert.equal(posts(), 0);
      assert.equal((await slots.readSlot('account-a', { fresh: true })).credential, credential('before'));
    });
  }

  it('leaves no refresh hold when the helper probe stops the POST (SAN-255)', async () => {
    const { slots, backend, deps, posts } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('before'), source: 'cswap-import' });
    Object.assign(backend, { assertHelperUsable: refusals['the helper refuses'] });
    assert.equal((await consumeClaudeSlot(deps, { accountId: 'account-a', snapshot: credential('before') })).kind, 'transient');
    Object.assign(backend, { assertHelperUsable: () => {} });
    assert.equal((await consumeClaudeSlot(deps, { accountId: 'account-a', snapshot: credential('before') })).kind, 'refreshed');
    assert.equal(posts(), 1);
  });

  it('serves a changed, fresh slot without probing the helper', async () => {
    const { slots, backend, deps, posts } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('before'), source: 'cswap-import' });
    await slots.writeSlot('account-a', credential('racer', NOW + 600_000), { cause: 'post' });
    Object.assign(backend, { assertHelperUsable: refusals['the helper refuses'] });
    const result = await consumeClaudeSlot(deps, { accountId: 'account-a', snapshot: credential('before') });
    assert.equal(result.kind, 'current');
    assert.equal(posts(), 0);
  });

  it('probes the helper before the POST and refreshes when it is usable', async () => {
    const { slots, backend, deps } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('before'), source: 'cswap-import' });
    const calls: string[] = [];
    Object.assign(backend, { assertHelperUsable: () => { calls.push('helper'); } });
    const post = deps.postRefresh;
    deps.postRefresh = async (request) => { calls.push('post'); return post(request); };
    const result = await consumeClaudeSlot(deps, { accountId: 'account-a', snapshot: credential('before') });
    assert.equal(result.kind, 'refreshed');
    assert.deepEqual(calls.slice(0, 2), ['helper', 'post']);
  });
});

describe('Claude consume gate never sends a refresh token twice after an unknown answer (SAN-255)', () => {
  function sqliteFixture() {
    const home = mkdtempSync(join(tmpdir(), 'qlb-cc-consume-spend-'));
    const dbPath = join(home, 'qlb.db');
    openStore(dbPath).close();
    const backend = new MockKeychain();
    const stashDir = join(home, 'unclaimed');
    const connect = () => new ClaudeSlots({ backend, repository: SqliteClaudeSlotRepository.open(dbPath), stashDir, now: () => NOW });
    return { dbPath, backend, stashDir, connect };
  }
  type SpendFixture = ReturnType<typeof sqliteFixture>;
  const execute = (dbPath: string, sql: string): void => {
    const db = openStoreConnection(dbPath);
    try { db.exec(sql); } finally { db.close(); }
  };
  const posted: string[] = [];
  const gate = (slots: ClaudeSlots, answer: () => Promise<{ status: number; body: string }>): ConsumeGateDeps => ({
    slots, now: () => NOW,
    withConsumeLock: async (fn) => fn(), withSwitchLock: async (fn) => fn(),
    postRefresh: async (request) => { posted.push(JSON.parse(request.body!).refresh_token); return answer(); },
  });

  for (const { name, answer } of [
    { name: 'a network error', answer: async () => { throw new Error('fixture network down'); } },
    { name: 'a 503', answer: async () => ({ status: 503, body: '' }) },
    { name: 'an unusable 200', answer: async () => ({ status: 200, body: '{}' }) },
    { name: 'a 200 with an empty access token', answer: async () => ({ status: 200, body: '{"access_token":"","expires_in":3600}' }) },
    { name: 'a 200 with a blank access token', answer: async () => ({ status: 200, body: '{"access_token":"  ","expires_in":3600}' }) },
    { name: 'a 200 whose access token expires at once', answer: async () => ({ status: 200, body: '{"access_token":"access-next","expires_in":0}' }) },
    { name: 'a 200 with an empty refresh token', answer: async () => ({ status: 200, body: '{"access_token":"access-next","refresh_token":"","expires_in":3600}' }) },
    { name: 'a 200 with a blank refresh token', answer: async () => ({ status: 200, body: '{"access_token":"access-next","refresh_token":"  ","expires_in":3600}' }) },
    { name: 'a 200 that echoes the token with an empty access token', answer: async () => ({ status: 200, body: '{"access_token":"","refresh_token":"refresh-rt1","expires_in":3600}' }) },
    { name: 'a 401 without an OAuth error', answer: async () => ({ status: 401, body: '{}' }) },
    { name: 'invalid_client', answer: async () => ({ status: 401, body: '{"error":"invalid_client"}' }) },
  ]) {
    it(`holds the token after ${name}: the next consume sends nothing`, async () => {
      const f = sqliteFixture();
      const slots = f.connect();
      await slots.createSlot({ accountId: 'account-a', credential: credential('rt1'), source: 'cswap-import' });
      posted.length = 0;
      await consumeClaudeSlot(gate(slots, answer), { accountId: 'account-a', snapshot: credential('rt1') });
      assert.equal((await f.connect().readSlot('account-a')).credential, credential('rt1'));
      const again = await consumeClaudeSlot(gate(f.connect(), answer), { accountId: 'account-a', snapshot: credential('rt1') });
      assert.deepEqual(posted, ['refresh-rt1']);
      assert.equal(again.kind, 'held');
      assert.equal(slots.getSlot('account-a')?.dead, false);
    });
  }

  const corrupt = (dbPath: string, value: string | null): void => {
    const db = openStoreConnection(dbPath);
    try {
      db.prepare(`INSERT INTO config (key, value) VALUES ('claude.spend.account-a', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(value);
    } finally { db.close(); }
  };
  const storedSpend = (dbPath: string): unknown => {
    const db = openStoreConnection(dbPath, true);
    try { return (db.prepare("SELECT value FROM config WHERE key = 'claude.spend.account-a'").get() as { value: unknown } | undefined)?.value; }
    finally { db.close(); }
  };
  const issue = async () => ({ status: 200, body: JSON.stringify({ access_token: 'access-next', refresh_token: 'refresh-next', expires_in: 3600 }) });
  function spentRecordsQlbNeverWrites(): [string, string][] {
    const fp = credentialFingerprint(credential('rt1'))!;
    const hex = fp.slice('sha256:'.length);
    const record = (value: Record<string, unknown>): string => JSON.stringify(value);
    return [
      ['naming a lineage one digit short', record({ fp: fp.slice(0, -1), at: NOW })],
      ['naming a lineage one digit long', record({ fp: `${fp}0`, at: NOW })],
      ['naming a lineage in upper case', record({ fp: `sha256:${hex.toUpperCase()}`, at: NOW })],
      ['naming a lineage with another prefix', record({ fp: `sha256-full:${hex}`, at: NOW })],
      ['naming a lineage with a non-hex digit', record({ fp: `${fp.slice(0, -1)}g`, at: NOW })],
      ['with a fractional time', record({ fp, at: NOW + 0.5 })],
      ['with a negative time', record({ fp, at: -1 })],
      ['with a time out of Date range', record({ fp, at: 1e300 })],
      ['with a field QLB never writes', record({ fp, at: NOW, by: 'fixture' })],
    ];
  }

  for (const [name, value] of [
    ['cut short', '{'], ['empty', ''], ['NULL', null], ['JSON null', 'null'], ['a list', '[]'],
    ['missing its time', '{"fp":"lineage"}'], ['naming no lineage', '{"fp":1,"at":2}'],
    ...spentRecordsQlbNeverWrites(),
  ] as const) {
    it(`holds the account while its spend record is ${name}, and qlb doctor fails it`, async () => {
      const f = sqliteFixture();
      const slots = f.connect();
      await slots.createSlot({ accountId: 'account-a', credential: credential('rt1'), source: 'cswap-import' });
      await consumeClaudeSlot(gate(slots, async () => ({ status: 503, body: '' })), { accountId: 'account-a', snapshot: credential('rt1') });
      corrupt(f.dbPath, value);
      const doctor = claudeRefreshHoldCheck(f.dbPath, 'cutover');
      assert.equal(doctor.level, 'FAIL');
      assert.match(doctor.message, /account-a/);
      assert.match(doctor.message, /qlb claude add --replace/);
      posted.length = 0;
      assert.equal((await consumeClaudeSlot(gate(f.connect(), issue), { accountId: 'account-a', snapshot: credential('rt1') })).kind, 'held');
      assert.deepEqual(posted, []);
      assert.equal(storedSpend(f.dbPath), value);
    });
  }

  it('an unreadable spend record holds every token the account has had until a new login is stored', async () => {
    const f = sqliteFixture();
    const store = openStore(f.dbPath);
    beginCutover(store);
    store.close();
    const slots = f.connect();
    await slots.createSlot({ accountId: 'account-a', credential: credential('rt1'), source: 'cswap-import' });
    await slots.writeSlot('account-a', credential('rt2'), { cause: 'fixture' });
    corrupt(f.dbPath, '{');
    posted.length = 0;
    assert.equal((await consumeClaudeSlot(gate(slots, issue), { accountId: 'account-a', snapshot: credential('rt2') })).kind, 'held');
    const relogin = (tag: string) => slots.applyAdd({
      accountId: 'account-a', credential: credential(tag), email: null, alias: null, orgUuid: null, configJson: '{}', replace: true,
    });
    for (const tag of ['rt2', 'rt1']) {
      await relogin(tag);
      assert.equal(claudeRefreshHoldCheck(f.dbPath, 'cutting-over').level, 'FAIL', tag);
      assert.equal((await consumeClaudeSlot(gate(slots, issue), { accountId: 'account-a', snapshot: credential(tag) })).kind, 'held', tag);
    }
    await slots.writeSlot('account-a', credential('rt2'), { cause: 'adopt' });
    assert.equal(claudeRefreshHoldCheck(f.dbPath, 'cutting-over').level, 'FAIL');
    await relogin('rt3');
    assert.equal(claudeRefreshHoldCheck(f.dbPath, 'cutting-over').level, 'PASS');
    assert.equal((await consumeClaudeSlot(gate(slots, issue), { accountId: 'account-a', snapshot: credential('rt3') })).kind, 'refreshed');
    assert.deepEqual(posted, ['refresh-rt3']);
  });

  it('a new login that a slot write stores before qlb claude add releases an unreadable record', async () => {
    const f = sqliteFixture();
    const store = openStore(f.dbPath);
    beginCutover(store);
    store.close();
    const slots = f.connect();
    await slots.createSlot({ accountId: 'account-a', credential: credential('rt1'), source: 'cswap-import' });
    corrupt(f.dbPath, '{');
    await slots.writeSlot('account-a', credential('rt2'), { cause: 'adopt' });
    assert.equal(storedSpend(f.dbPath), undefined);
    assert.equal((await slots.applyAdd({
      accountId: 'account-a', credential: credential('rt2'), email: null, alias: null, orgUuid: null, configJson: '{}', replace: true,
    })).kind, 'already-current');
    assert.equal(claudeRefreshHoldCheck(f.dbPath, 'cutting-over').level, 'PASS');
    posted.length = 0;
    assert.equal((await consumeClaudeSlot(gate(f.connect(), issue), { accountId: 'account-a', snapshot: credential('rt2') })).kind, 'refreshed');
    assert.deepEqual(posted, ['refresh-rt2']);
  });

  for (const { record, token, holder } of [
    { record: 'sent', token: 'rt2', holder: 'the Keychain' },
    { record: 'unreadable', token: 'rt2', holder: 'the Keychain' },
    { record: 'unreadable', token: 'rt1', holder: 'the slot row of a store with no lineage log' },
  ] as const) {
    it(`a re-login with the token ${holder} holds keeps the hold (${record} record) after a crash left the two apart`, async () => {
      const f = sqliteFixture();
      const store = openStore(f.dbPath);
      beginCutover(store);
      store.close();
      await f.connect().createSlot({ accountId: 'account-a', credential: credential('rt1'), source: 'cswap-import' });
      await f.backend.set('qlb:anthropic:account-a', 'qlb', credential('rt2'));
      if (token === 'rt1') {
        const db = openStoreConnection(f.dbPath);
        try { db.exec('DELETE FROM lineage_log'); } finally { db.close(); }
      }
      posted.length = 0;
      if (record === 'sent') {
        await consumeClaudeSlot(gate(f.connect(), async () => ({ status: 503, body: '' })), { accountId: 'account-a', snapshot: credential('rt2') });
      } else {
        corrupt(f.dbPath, '{');
      }
      const held = storedSpend(f.dbPath);
      await f.connect().applyAdd({
        accountId: 'account-a', credential: credential(token), email: null, alias: null, orgUuid: null, configJson: '{}', replace: true,
      });
      assert.equal(storedSpend(f.dbPath), held);
      assert.equal((await consumeClaudeSlot(gate(f.connect(), issue), { accountId: 'account-a', snapshot: credential(token) })).kind, 'held');
      assert.deepEqual(posted, record === 'sent' ? ['refresh-rt2'] : []);
    });
  }

  it('a re-login with a token the Keychain keeps as previous keeps the hold after two slot writes were cut short', async () => {
    const f = sqliteFixture();
    const store = openStore(f.dbPath);
    beginCutover(store);
    store.close();
    await f.connect().createSlot({ accountId: 'account-a', credential: credential('rt1'), source: 'cswap-import' });
    await f.backend.set('qlb:anthropic:account-a', 'qlb', credential('rt2'));
    posted.length = 0;
    await consumeClaudeSlot(gate(f.connect(), async () => ({ status: 503, body: '' })), { accountId: 'account-a', snapshot: credential('rt2') });
    await f.backend.set('qlb:anthropic:account-a:prev', 'qlb', credential('rt2'));
    await f.backend.set('qlb:anthropic:account-a', 'qlb', credential('rt3'));
    corrupt(f.dbPath, '{');
    await f.connect().applyAdd({
      accountId: 'account-a', credential: credential('rt2'), email: null, alias: null, orgUuid: null, configJson: '{}', replace: true,
    });
    assert.equal(storedSpend(f.dbPath), '{');
    assert.equal(claudeRefreshHoldCheck(f.dbPath, 'cutover').level, 'FAIL');
    assert.equal((await consumeClaudeSlot(gate(f.connect(), issue), { accountId: 'account-a', snapshot: credential('rt2') })).kind, 'held');
    assert.deepEqual(posted, ['refresh-rt2']);
  });

  const fp = (tag: string): string => credentialFingerprint(credential(tag))!;
  const stashFile = (f: SpendFixture, stashId: string, body: object | string): void => {
    mkdirSync(f.stashDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(f.stashDir, `${stashId}.json`), typeof body === 'string' ? body : JSON.stringify(body), { mode: 0o600 });
  };
  const stashTemp = (f: SpendFixture, writerPid: number): void => {
    mkdirSync(f.stashDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(f.stashDir, `stash-a.json.tmp.${writerPid}.0123456789abcdef`),
      JSON.stringify({ credential: credential('rt2'), consumedFp: fp('rt1'), accountId: 'account-a' }), { mode: 0o600 });
  };
  const locations: { where: string; held: boolean; seed: (f: SpendFixture) => Promise<(() => void) | void> }[] = [
    { where: 'the Keychain\'s previous item', held: true, seed: async (f) => { await f.backend.set('qlb:anthropic:account-a:prev', 'qlb', credential('rt2')); } },
    { where: 'the slot row\'s previous lineage', held: true, seed: async (f) => {
      execute(f.dbPath, `DELETE FROM lineage_log; UPDATE claude_slots SET prev_fingerprint = '${fp('rt2')}'`);
    } },
    { where: 'a stash it was sent to get', held: true, seed: async (f) => { await f.connect().stashUnclaimed('stash-a', credential('rt9'), fp('rt2'), 'account-a'); } },
    { where: 'a stash holding it', held: true, seed: async (f) => { await f.connect().stashUnclaimed('stash-a', credential('rt2'), fp('rt1'), 'account-a'); } },
    { where: 'a stash with no account', held: true, seed: async (f) => { await f.connect().stashUnclaimed('stash-a', credential('rt2'), fp('rt8')); } },
    { where: 'a stash QLB cannot read', held: true, seed: async (f) => {
      await f.connect().stashUnclaimed('stash-a', credential('rt9'), fp('rt8'), 'account-a');
      const get = f.backend.get.bind(f.backend);
      f.backend.get = async (service, account) => {
        if (service.includes(':unclaimed:')) throw new Error('fixture unreadable stash');
        return get(service, account);
      };
      return () => { f.backend.get = get; };
    } },
    { where: 'the fallback file of a stash whose Keychain copy holds another lineage', held: true, seed: async (f) => {
      await f.connect().stashUnclaimed('stash-a', credential('rt9'), fp('rt8'), 'account-a');
      stashFile(f, 'stash-a', { credential: credential('rt2'), consumedFp: fp('rt1'), accountId: 'account-a' });
    } },
    { where: 'the Keychain copy of a stash whose fallback file holds another lineage', held: true, seed: async (f) => {
      await f.connect().stashUnclaimed('stash-a', credential('rt2'), fp('rt1'), 'account-a');
      stashFile(f, 'stash-a', { credential: credential('rt9'), consumedFp: fp('rt8'), accountId: 'account-a' });
    } },
    { where: 'a stash whose fallback file QLB cannot read, beside a Keychain copy of another lineage', held: true, seed: async (f) => {
      await f.connect().stashUnclaimed('stash-a', credential('rt9'), fp('rt8'), 'account-a');
      stashFile(f, 'stash-a', '{');
    } },
    { where: 'a stash whose Keychain copy QLB cannot read, beside a fallback file of another lineage', held: true, seed: async (f) => {
      stashFile(f, 'stash-a', { credential: credential('rt9'), consumedFp: fp('rt8'), accountId: 'account-a' });
      await f.backend.set('qlb:anthropic:unclaimed:stash-a', 'qlb', '{');
    } },
    { where: 'a stash reserved by a writer that has not written it yet', held: true, seed: async (f) => {
      await recordStash(f.stashDir, {
        provider: 'anthropic', accountId: 'account-a', stashId: 'stash-a', consumedFp: fp('rt8'), location: 'keychain', createdAt: NOW, pending: process.pid,
      });
    } },
    { where: 'the fallback temp of a writer still running', held: true, seed: async (f) => {
      stashTemp(f, process.pid);
    } },
    { where: 'the fallback temp a killed writer never linked', held: true, seed: async (f) => {
      stashTemp(f, spawnSync(process.execPath, ['-e', '']).pid);
    } },
    { where: 'a Pi export record', held: true, seed: async (f) => {
      execute(f.dbPath, `INSERT INTO pi_export_targets (provider, target, slot_account_id, lineage_fp, recorded_at)
        VALUES ('anthropic', 'fixture-target', 'account-a', '${fp('rt2')}', ${NOW})`);
    } },
    { where: 'nowhere, beside a stash of another lineage', held: false, seed: async (f) => {
      await f.connect().stashUnclaimed('stash-a', credential('rt9'), fp('rt8'), 'account-a');
    } },
    { where: 'nowhere, beside a stash whose two copies hold other lineages', held: false, seed: async (f) => {
      await f.connect().stashUnclaimed('stash-a', credential('rt9'), fp('rt8'), 'account-a');
      stashFile(f, 'stash-a', { credential: credential('rt7'), consumedFp: fp('rt6'), accountId: 'account-a' });
    } },
  ];
  for (const { where, held, seed } of locations) {
    for (const write of ['qlb claude add --replace', 'a slot write'] as const) {
      it(`an unreadable record ${held ? 'stays' : 'is released'} when ${write} stores a token found in ${where}`, async () => {
        const f = sqliteFixture();
        const store = openStore(f.dbPath);
        beginCutover(store);
        store.close();
        await f.connect().createSlot({ accountId: 'account-a', credential: credential('rt1'), source: 'cswap-import' });
        const restore = await seed(f);
        corrupt(f.dbPath, '{');
        if (write === 'a slot write') await f.connect().writeSlot('account-a', credential('rt2'), { cause: 'adopt' });
        else {
          await f.connect().applyAdd({
            accountId: 'account-a', credential: credential('rt2'), email: null, alias: null, orgUuid: null, configJson: '{}', replace: true,
          });
        }
        restore?.();
        assert.equal(storedSpend(f.dbPath), held ? '{' : undefined);
        assert.equal(claudeRefreshHoldCheck(f.dbPath, 'cutover').level, held ? 'FAIL' : 'PASS');
        posted.length = 0;
        const result = await consumeClaudeSlot(gate(f.connect(), issue), { accountId: 'account-a', snapshot: credential('rt2') });
        assert.equal(result.kind, held ? 'held' : 'refreshed');
        assert.deepEqual(posted, held ? [] : ['refresh-rt2']);
      });
    }
  }

  it('a held token is still held when the slot returns to it after a new login', async () => {
    const f = sqliteFixture();
    const store = openStore(f.dbPath);
    beginCutover(store);
    store.close();
    await f.connect().createSlot({ accountId: 'account-a', credential: credential('rt1'), source: 'cswap-import' });
    posted.length = 0;
    await consumeClaudeSlot(gate(f.connect(), async () => ({ status: 503, body: '' })), { accountId: 'account-a', snapshot: credential('rt1') });
    await f.connect().applyAdd({
      accountId: 'account-a', credential: credential('rt2'), email: null, alias: null, orgUuid: null, configJson: '{}', replace: true,
    });
    await f.connect().writeSlot('account-a', credential('rt1'), { cause: 'adopt' });
    assert.equal(claudeRefreshHoldCheck(f.dbPath, 'cutover').level, 'WARN');
    assert.equal((await consumeClaudeSlot(gate(f.connect(), issue), { accountId: 'account-a', snapshot: credential('rt1') })).kind, 'held');
    assert.deepEqual(posted, ['refresh-rt1']);
  });

  it('sends the successor of an answered token', async () => {
    const f = sqliteFixture();
    const slots = f.connect();
    await slots.createSlot({ accountId: 'account-a', credential: credential('rt1'), source: 'cswap-import' });
    posted.length = 0;
    let issued = 0;
    const answer = async () => ({ status: 200, body: JSON.stringify({ access_token: `access-next-${++issued}`, refresh_token: `refresh-next-${issued}`, expires_in: 3600 }) });
    assert.equal((await consumeClaudeSlot(gate(slots, answer), { accountId: 'account-a', snapshot: credential('rt1') })).kind, 'refreshed');
    const snapshot = (await slots.readSlot('account-a')).credential;
    assert.equal((await consumeClaudeSlot(gate(slots, answer), { accountId: 'account-a', snapshot })).kind, 'refreshed');
    assert.deepEqual(posted, ['refresh-rt1', 'refresh-next-1']);
  });

  it('sends a token again when the server answered without issuing a new one', async () => {
    const f = sqliteFixture();
    const slots = f.connect();
    await slots.createSlot({ accountId: 'account-a', credential: credential('rt1'), source: 'cswap-import' });
    posted.length = 0;
    let issued = 0;
    const answer = async () => ({ status: 200, body: JSON.stringify({ access_token: `access-next-${++issued}`, expires_in: 3600 }) });
    assert.equal((await consumeClaudeSlot(gate(slots, answer), { accountId: 'account-a', snapshot: credential('rt1') })).kind, 'refreshed');
    const snapshot = (await slots.readSlot('account-a')).credential;
    assert.equal((await consumeClaudeSlot(gate(f.connect(), answer), { accountId: 'account-a', snapshot })).kind, 'refreshed');
    assert.deepEqual(posted, ['refresh-rt1', 'refresh-rt1']);
  });

  it('a second consumer sends nothing while the first one\'s POST of that token is unanswered (crashed, or paused past its lock)', async () => {
    const f = sqliteFixture();
    const first = f.connect();
    await first.createSlot({ accountId: 'account-a', credential: credential('rt1'), source: 'cswap-import' });
    posted.length = 0;
    void consumeClaudeSlot(gate(first, () => new Promise(() => {})), { accountId: 'account-a', snapshot: credential('rt1') });
    await new Promise((resolve) => setImmediate(resolve));
    while (posted.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await consumeClaudeSlot(gate(f.connect(), async () => ({ status: 503, body: '' })), { accountId: 'account-a', snapshot: credential('rt1') });
    assert.deepEqual(posted, ['refresh-rt1']);
    assert.equal(second.kind, 'held');
  });

  it('a late clear for an answered token leaves a newer token\'s hold in place', async () => {
    const f = sqliteFixture();
    const first = f.connect();
    const second = f.connect();
    assert.deepEqual(await first.beginSpend('account-a', fp('rt1'), NOW), { kind: 'recorded' });
    assert.deepEqual(await second.beginSpend('account-a', fp('rt2'), NOW + 1), { kind: 'recorded' });
    assert.equal(await first.clearSpend('account-a', fp('rt1')), false);
    assert.deepEqual(await f.connect().beginSpend('account-a', fp('rt2'), NOW + 2), { kind: 'held', at: NOW + 1 });
  });

  it('qlb doctor names a held account until a new login replaces its token', async () => {
    const f = sqliteFixture();
    const slots = f.connect();
    await slots.createSlot({ accountId: 'account-a', credential: credential('rt1'), source: 'cswap-import' });
    await slots.createSlot({ accountId: 'account-b', credential: credential('rt9'), source: 'cswap-import' });
    assert.equal(claudeRefreshHoldCheck(f.dbPath, 'cutover').level, 'PASS');
    await consumeClaudeSlot(gate(slots, async () => ({ status: 503, body: '' })), { accountId: 'account-a', snapshot: credential('rt1') });
    const held = claudeRefreshHoldCheck(f.dbPath, 'cutover');
    assert.equal(held.level, 'WARN');
    assert.match(held.message, /held: account-a;/);
    assert.equal(claudeRefreshHoldCheck(f.dbPath, 'pre-cutover').level, 'N/A');
    await slots.writeSlot('account-a', credential('rt2'), { cause: 'fixture' });
    assert.equal(claudeRefreshHoldCheck(f.dbPath, 'retired').level, 'PASS');
  });

  it('qlb doctor names a hold made while the cutover is in progress', async () => {
    const f = sqliteFixture();
    const slots = f.connect();
    await slots.createSlot({ accountId: 'account-a', credential: credential('rt1'), source: 'cswap-import' });
    await consumeClaudeSlot(gate(slots, async () => ({ status: 503, body: '' })), { accountId: 'account-a', snapshot: credential('rt1') });
    const held = claudeRefreshHoldCheck(f.dbPath, 'cutting-over');
    assert.equal(held.level, 'WARN');
    assert.match(held.message, /held: account-a;/);
  });

  it('sends nothing when the spend cannot be recorded first', async () => {
    const f = sqliteFixture();
    const slots = f.connect();
    await slots.createSlot({ accountId: 'account-a', credential: credential('rt1'), source: 'cswap-import' });
    const db = openStoreConnection(f.dbPath);
    db.exec(`CREATE TRIGGER fixture_refuse_spend BEFORE INSERT ON config WHEN NEW.key LIKE 'claude.spend.%'
      BEGIN SELECT RAISE(ABORT, 'fixture store refuses'); END`);
    db.close();
    posted.length = 0;
    const result = await consumeClaudeSlot(gate(slots, async () => ({ status: 503, body: '' })), { accountId: 'account-a', snapshot: credential('rt1') });
    assert.deepEqual(posted, []);
    assert.notEqual(result.kind, 'refreshed');
  });
});

describe('Claude consume gate marks a rejected inactive token dead and never sends it again', () => {
  const invalidGrant = async () => ({ status: 400, body: '{"error":"invalid_grant"}' });
  function storeFixture() {
    const home = mkdtempSync(join(tmpdir(), 'qlb-cc-consume-dead-'));
    const dbPath = join(home, 'qlb.db');
    openStore(dbPath).close();
    const backend = new MockKeychain();
    const connect = () => new ClaudeSlots({ backend, repository: SqliteClaudeSlotRepository.open(dbPath), stashDir: join(home, 'unclaimed'), now: () => NOW });
    const posted: string[] = [];
    const gate = (slots: ClaudeSlots, answer: () => Promise<{ status: number; body: string }> = invalidGrant): ConsumeGateDeps => ({
      slots, now: () => NOW,
      withConsumeLock: async (fn) => fn(), withSwitchLock: async (fn) => fn(),
      postRefresh: async (request) => { posted.push(JSON.parse(request.body!).refresh_token); return answer(); },
    });
    const refuseStrike = (): void => {
      const db = openStoreConnection(dbPath);
      try {
        db.exec(`CREATE TRIGGER fixture_refuse_strike BEFORE UPDATE OF dead ON claude_slots WHEN NEW.dead = 1
          BEGIN SELECT RAISE(ABORT, 'fixture store refuses'); END`);
      } finally { db.close(); }
    };
    const allowStrike = (): void => {
      const db = openStoreConnection(dbPath);
      try { db.exec('DROP TRIGGER fixture_refuse_strike'); } finally { db.close(); }
    };
    return { dbPath, backend, connect, gate, posted, refuseStrike, allowStrike };
  }

  it('strikes the slot on invalid_grant, and the next consume sends nothing', async () => {
    const f = storeFixture();
    const slots = f.connect();
    await slots.createSlot({ accountId: 'account-a', credential: credential('rt1'), source: 'cswap-import' });
    const first = await consumeClaudeSlot(f.gate(slots), { accountId: 'account-a', snapshot: credential('rt1') });
    assert.equal(first.kind, 'dead');
    assert.deepEqual([f.connect().getSlot('account-a')?.dead, f.connect().getSlot('account-a')?.deadReason], [true, 'invalid_grant']);
    const again = await consumeClaudeSlot(f.gate(f.connect()), { accountId: 'account-a', snapshot: credential('rt1') });
    assert.equal(again.kind, 'dead');
    assert.deepEqual(f.posted, ['refresh-rt1']);
  });

  it('keeps the rejected token unsent while the strike cannot be stored, and strikes at the next consume once it can', async () => {
    const f = storeFixture();
    const slots = f.connect();
    await slots.createSlot({ accountId: 'account-a', credential: credential('rt1'), source: 'cswap-import' });
    f.refuseStrike();
    assert.equal((await consumeClaudeSlot(f.gate(slots), { accountId: 'account-a', snapshot: credential('rt1') })).kind, 'dead');
    assert.equal(f.connect().getSlot('account-a')?.dead, false);
    assert.equal((await consumeClaudeSlot(f.gate(f.connect()), { accountId: 'account-a', snapshot: credential('rt1') })).kind, 'dead');
    assert.equal(f.connect().getSlot('account-a')?.dead, false);
    const doctor = claudeRefreshHoldCheck(f.dbPath, 'cutover');
    assert.equal(doctor.level, 'WARN');
    assert.match(doctor.message, /held: account-a;/);
    f.allowStrike();
    assert.equal((await consumeClaudeSlot(f.gate(f.connect()), { accountId: 'account-a', snapshot: credential('rt1') })).kind, 'dead');
    assert.deepEqual([f.connect().getSlot('account-a')?.dead, f.connect().getSlot('account-a')?.deadReason], [true, 'invalid_grant']);
    assert.deepEqual(f.posted, ['refresh-rt1']);
  });

  it('keeps a token held after an answer that was not a rejection', async () => {
    const f = storeFixture();
    const slots = f.connect();
    await slots.createSlot({ accountId: 'account-a', credential: credential('rt1'), source: 'cswap-import' });
    assert.equal((await consumeClaudeSlot(f.gate(slots, async () => ({ status: 503, body: '' })), { accountId: 'account-a', snapshot: credential('rt1') })).kind, 'transient');
    assert.equal((await consumeClaudeSlot(f.gate(f.connect()), { accountId: 'account-a', snapshot: credential('rt1') })).kind, 'held');
    assert.equal(f.connect().getSlot('account-a')?.dead, false);
    assert.deepEqual(f.posted, ['refresh-rt1']);
  });

  it('does not strike a slot whose login moved on during the POST', async () => {
    const f = storeFixture();
    const slots = f.connect();
    await slots.createSlot({ accountId: 'account-a', credential: credential('rt1'), source: 'cswap-import' });
    const result = await consumeClaudeSlot(f.gate(slots, async () => {
      await slots.writeSlot('account-a', credential('rt2'), { cause: 'fixture' });
      return invalidGrant();
    }), { accountId: 'account-a', snapshot: credential('rt1') });
    assert.equal(result.kind, 'dead');
    assert.equal(f.connect().getSlot('account-a')?.dead, false);
  });

  it('does not strike a slot whose stored login moved on ahead of its row during the POST', async () => {
    const f = storeFixture();
    const slots = f.connect();
    await slots.createSlot({ accountId: 'account-a', credential: credential('rt1'), source: 'cswap-import' });
    await consumeClaudeSlot(f.gate(slots, async () => {
      await f.backend.set(qlbKeychainService('anthropic', 'account-a'), QLB_KEYCHAIN_ACCOUNT, credential('rt2'));
      return invalidGrant();
    }), { accountId: 'account-a', snapshot: credential('rt1') });
    assert.equal(f.connect().getSlot('account-a')?.dead, false);
  });

  it('strikes a slot that has no refresh token, without a POST', async () => {
    const f = storeFixture();
    const slots = f.connect();
    const tokenless = buildCredential('tokenless', { refreshToken: '', expiresAt: NOW - 1 });
    await slots.createSlot({ accountId: 'account-a', credential: tokenless, source: 'cswap-import' });
    const result = await consumeClaudeSlot(f.gate(slots), { accountId: 'account-a', snapshot: tokenless });
    assert.equal(result.kind, 'dead');
    assert.deepEqual([f.connect().getSlot('account-a')?.dead, f.connect().getSlot('account-a')?.deadReason], [true, 'no_refresh_token']);
    assert.deepEqual(f.posted, []);
  });
});

describe('Claude stash adoption keeps a successor whose refresh token was rotated, whatever its expiry', () => {
  /** Each refresh token works once, as Anthropic's token endpoint does. */
  function rotatingServer(expiresInS: number) {
    const posted: string[] = [];
    return {
      posted,
      postRefresh: async (request: { body?: string }) => {
        const token = JSON.parse(request.body!).refresh_token as string;
        const spent = posted.includes(token);
        posted.push(token);
        if (spent) return { status: 400, body: '{"error":"invalid_grant"}' };
        return { status: 200, body: JSON.stringify({ access_token: `access-issued-${posted.length}`, refresh_token: `refresh-issued-${posted.length}`, expires_in: expiresInS }) };
      },
    };
  }

  for (const { name, leftMs, issuedS } of [
    { name: '30 s left and a 10 s successor', leftMs: 30_000, issuedS: 10 },
    { name: '30 min left and a 10 min successor', leftMs: 30 * 60_000, issuedS: 10 * 60 },
  ]) {
    it(`adopts the successor a failed slot write stashed (${name}): the spent token is sent once and nothing is struck`, async () => {
      class FailingSlotBackend implements ClaudeSlotBackend {
        readonly inner = new MockKeychain();
        failSlotWrite = false;
        async get(service: string, account: string): Promise<string> { return this.inner.get(service, account); }
        async set(service: string, account: string, value: string): Promise<void> {
          if (this.failSlotWrite && service === 'qlb:anthropic:account-a') throw new Error('fixture persist failure');
          return this.inner.set(service, account, value);
        }
        async delete(service: string, account: string): Promise<void> { return this.inner.delete(service, account); }
      }
      const backend = new FailingSlotBackend();
      const slots = new ClaudeSlots({ backend, repository: new InMemoryClaudeSlotRepository(), stashDir: join(mkdtempSync(join(tmpdir(), 'qlb-cc-consume-')), 'unclaimed'), now: () => NOW });
      const before = credential('before', NOW + leftMs);
      await slots.createSlot({ accountId: 'account-a', credential: before, source: 'cswap-import' });
      const server = rotatingServer(issuedS);
      const deps: ConsumeGateDeps = {
        slots, now: () => NOW, withConsumeLock: async (fn) => fn(), withSwitchLock: async (fn) => fn(),
        postRefresh: server.postRefresh, stashTimestamp: () => 'fixture-stash',
      };
      backend.failSlotWrite = true;
      await consumeClaudeSlot(deps, { accountId: 'account-a', snapshot: before });
      backend.failSlotWrite = false;
      const second = await consumeClaudeSlot(deps, { accountId: 'account-a', snapshot: before });
      assert.deepEqual(server.posted.filter((token) => token === 'refresh-before'), ['refresh-before']);
      assert.notEqual(second.kind, 'dead');
      assert.equal(slots.getSlot('account-a')!.dead, false);
      assert.notEqual(JSON.parse((await slots.readSlot('account-a')).credential).claudeAiOauth.refreshToken, 'refresh-before');
      if (issuedS * 1000 > 5 * 60_000) assert.deepEqual(server.posted, ['refresh-before']);
    });
  }

  it('still drops a stash that kept the refresh token and expires no later than the slot', async () => {
    const stashDir = join(mkdtempSync(join(tmpdir(), 'qlb-cc-consume-')), 'unclaimed');
    const slots = new ClaudeSlots({ backend: new MockKeychain(), repository: new InMemoryClaudeSlotRepository(), stashDir, now: () => NOW });
    const current = credential('before', NOW + 30_000);
    await slots.createSlot({ accountId: 'account-a', credential: current, source: 'cswap-import' });
    await slots.stashUnclaimed('fixture-stash', buildCredential('kept', { refreshToken: 'refresh-before', expiresAt: NOW + 10_000 }), slots.getSlot('account-a')!.fingerprint!, 'account-a');
    assert.equal(await slots.adoptStashedSuccessor('account-a'), null);
    assert.equal((await slots.readSlot('account-a')).credential, current);
    assert.deepEqual(await ClaudeSlots.listUnclaimedStashIndex(stashDir), []);
  });
});

describe('Claude stash rescue with a redirected refresh (SAN-253)', () => {
  for (const status of [307, 308] as const) {
    it(`sends a refresh answered with ${status} once and keeps the slot`, async () => {
      const { slots, deps } = fixture();
      await slots.createSlot({ accountId: 'account-a', credential: credential('slot'), source: 'cswap-import' });
      const server = await redirectingTokenServer(status);
      try {
        const result = await consumeClaudeSlotOrStash({
          ...deps,
          postRefresh: (request) => productionRequest({ ...request, url: server.url }),
          loginExpired: () => false,
          stashAdoption: async () => ({ kind: 'now', loginUnchanged: async () => true }),
          withCredentialLocks: scratchCredentialLocks(),
        }, { accountId: 'account-a', snapshot: credential('slot') });
        assert.deepEqual(server.requests, ['POST /v1/oauth/token']);
        assert.equal(result.kind, 'transient');
        assert.equal(slots.getSlot('account-a')!.dead, false);
        assert.equal((await slots.readSlot('account-a', { fresh: true })).credential, credential('slot'));
      } finally {
        await server.close();
      }
    });
  }
});

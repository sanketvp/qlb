import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { consumeClaudeSlot, consumeClaudeSlotOrStash, type ConsumeGateDeps } from '../src/cc-consume';
import { ClaudeSlots, InMemoryClaudeSlotRepository } from '../src/cc-slots';
import { MacosKeychainBackend, markFakeExecutor } from '../src/credential-backends';
import { MockKeychain, qlbKeychainService } from '../src/keychain';
import { credential as buildCredential } from '../test-support/claude-fixtures';

const NOW = 1_000_000;
const ACCOUNT = 'account-a';
const SLOT_SERVICE = qlbKeychainService('anthropic', ACCOUNT);

function securityFailure(status: number, stderr: string): () => Error {
  return () => Object.assign(new Error(`Command failed: security find-generic-password\n${stderr}`), { status });
}

const missing = securityFailure(44, 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n');
const missingNoStderr = securityFailure(44, '');

const unrelated: ReadonlyArray<readonly [string, () => unknown]> = [
  ['a locked Keychain (status 36)', securityFailure(36, 'security: SecKeychainSearchCopyNext: User interaction is not allowed.\n')],
  ['a denied read (status 51)', securityFailure(51, 'security: SecKeychainSearchCopyNext: The user name or passphrase you entered is not correct.\n')],
  ['a cancelled access prompt (status 128)', securityFailure(128, '')],
  ['a timeout', () => Object.assign(new Error('spawnSync security ETIMEDOUT'), { code: 'ETIMEDOUT' })],
  ['an I/O error', () => Object.assign(new Error('read EIO'), { code: 'EIO' })],
];

type FailingRead = 'stash adoption' | 'locked re-read' | 'read after the POST';

class SecurityReadKeychain extends MockKeychain {
  failure: (() => unknown) | null = null;
  readsBeforeFailure = 0;

  override async get(service: string, account: string): Promise<string> {
    const failure = this.failure;
    if (!failure || service !== SLOT_SERVICE) return super.get(service, account);
    if (this.readsBeforeFailure > 0) {
      this.readsBeforeFailure -= 1;
      return super.get(service, account);
    }
    return new MacosKeychainBackend({ execFileSync: markFakeExecutor(() => { throw failure(); }) }).get(service, account);
  }
}

async function fixture(failingRead: FailingRead, failure: () => unknown) {
  const backend = new SecurityReadKeychain();
  const slots = new ClaudeSlots({
    backend,
    repository: new InMemoryClaudeSlotRepository(),
    stashDir: join(mkdtempSync(join(tmpdir(), 'qlb-cc-slot-evidence-')), 'unclaimed'),
    now: () => NOW,
  });
  const snapshot = buildCredential('before', { expiresAt: NOW - 1 });
  await slots.createSlot({ accountId: ACCOUNT, credential: snapshot, source: 'cswap-import' });
  if (failingRead !== 'read after the POST') {
    backend.failure = failure;
    backend.readsBeforeFailure = failingRead === 'locked re-read' ? 1 : 0;
  }
  const warnings: string[] = [];
  let posts = 0;
  const deps: ConsumeGateDeps = {
    slots,
    now: () => NOW,
    withConsumeLock: async (fn) => fn(),
    withSwitchLock: async (fn) => fn(),
    stashTimestamp: () => `fixture-stash-${posts}`,
    warn: (message) => warnings.push(message),
    postRefresh: async () => {
      posts += 1;
      if (failingRead === 'read after the POST') backend.failure = failure;
      return { status: 200, body: JSON.stringify({ access_token: 'access-issued', refresh_token: 'refresh-issued', expires_in: 3600 }) };
    },
  };
  return { deps, snapshot, warnings, posts: () => posts };
}

const PRE_POST_READS: readonly FailingRead[] = ['stash adoption', 'locked re-read'];

describe('a Claude slot whose Keychain item is missing', () => {
  for (const [label, failure] of [['with stderr', missing], ['with no stderr', missingNoStderr]] as const) {
    for (const [when, read] of [['when the gate starts', 'stash adoption'], ['after stash adoption', 'locked re-read']] as const) {
      it(`is slot-removed when the item is gone ${when} (status 44 ${label}), and nothing is sent`, async () => {
        const f = await fixture(read, failure);
        const result = await consumeClaudeSlot(f.deps, { accountId: ACCOUNT, snapshot: f.snapshot });
        assert.equal(result.kind, 'slot-removed');
        assert.equal(f.posts(), 0);
      });
    }
  }

  it('is slot-removed for the inactive usage poll entry (status 44)', async () => {
    const f = await fixture('locked re-read', missing);
    const result = await consumeClaudeSlotOrStash({
      ...f.deps,
      stashAdoption: async () => ({ kind: 'later' }),
      withCredentialLocks: async (fn) => fn(),
    }, { accountId: ACCOUNT, snapshot: f.snapshot });
    assert.equal(result.kind, 'slot-removed');
    assert.equal(f.posts(), 0);
  });

  it('stashes the issued successor as consume-gate-slot-removed when the item vanishes during the POST (status 44)', async () => {
    const f = await fixture('read after the POST', missing);
    const result = await consumeClaudeSlot(f.deps, { accountId: ACCOUNT, snapshot: f.snapshot });
    assert.equal(result.kind, 'transient');
    assert.equal(result.stashed, true);
    assert.deepEqual(f.warnings, ['Claude refresh successor stashed after consume-gate-slot-removed']);
  });
});

describe('a Claude slot read that fails for any other reason is not a missing slot', () => {
  for (const [label, failure] of unrelated) {
    for (const read of PRE_POST_READS) {
      it(`${label} at the ${read} is transient, and nothing is sent`, async () => {
        const f = await fixture(read, failure);
        const result = await consumeClaudeSlot(f.deps, { accountId: ACCOUNT, snapshot: f.snapshot });
        assert.equal(result.kind, 'transient');
        assert.equal(f.posts(), 0);
      });
    }

    it(`${label} at the read after the POST stashes the successor as consume-gate-store-unreadable`, async () => {
      const f = await fixture('read after the POST', failure);
      const result = await consumeClaudeSlot(f.deps, { accountId: ACCOUNT, snapshot: f.snapshot });
      assert.equal(result.kind, 'transient');
      assert.equal(result.stashed, true);
      assert.deepEqual(f.warnings, ['Claude refresh successor stashed after consume-gate-store-unreadable']);
    });
  }
});

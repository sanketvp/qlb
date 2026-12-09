import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { describe, it } from 'node:test';

import { ClaudeSlots, InMemoryClaudeSlotRepository, SqliteClaudeSlotRepository, type ClaudeSlotBackend, type ClaudeSlotFileOps } from '../src/cc-slots';
import { runClaudeRestoreUnclaimedCommand } from '../src/commands/claude-restore-unclaimed';
import { CredentialPinRefused } from '../src/credential-pin';
import { MockKeychain, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService, type KeychainBackend } from '../src/keychain';
import { beginCutover } from '../src/lifecycle';
import { listStashes, recordStash } from '../src/unclaimed-index';
import { openStore } from '../src/store';
import type { CommandContext } from '../src/registry';
import { credential as buildCredential } from '../test-support/claude-fixtures';
import { assertReopened, flowBackend } from '../test-support/flow-backend';

const credential = (tag: string, expiresAt = tag === 'issued' ? 2_000 : 1_000): string => buildCredential(tag, { expiresAt });
const credentialWithRefresh = (tag: string, refreshToken: string, expiresAt: number): string => buildCredential(tag, { refreshToken, expiresAt });
const credentialWithoutExpiry = (tag: string): string => buildCredential(tag);

function failNextCommit(repository: SqliteClaudeSlotRepository): void {
  const db = (repository as unknown as { db: { exec(sql: string): void } }).db;
  const exec = db.exec.bind(db);
  let pending = true;
  db.exec = (sql: string): void => {
    if (pending && sql === 'COMMIT') {
      pending = false;
      throw new Error('fixture commit failed');
    }
    exec(sql);
  };
}

class StashFailingBackend implements ClaudeSlotBackend {
  readonly kind = 'test-memory' as const;
  failUnclaimedWrites = false;
  failUnclaimedDeletes = false;
  unclaimedGets = 0;
  /** Every unclaimed-item call refuses as an unpinned Linux store does. */
  refuseUnclaimed = false;

  constructor(readonly inner: KeychainBackend = new MockKeychain()) {}

  private refuse(service: string): void {
    if (this.refuseUnclaimed && service.includes(':unclaimed:')) throw new CredentialPinRefused('credential-backend-unpinned', 'fixture');
  }
  async get(service: string, account: string): Promise<string> {
    if (service.includes(':unclaimed:')) this.unclaimedGets += 1;
    this.refuse(service);
    return this.inner.get(service, account);
  }
  async set(service: string, account: string, value: string): Promise<void> {
    this.refuse(service);
    if (this.failUnclaimedWrites && service.includes(':unclaimed:')) throw new Error('fixture keychain write failed');
    return this.inner.set(service, account, value);
  }
  async delete(service: string, account: string): Promise<void> {
    this.refuse(service);
    if (this.failUnclaimedDeletes && service.includes(':unclaimed:')) throw new Error('fixture keychain delete failed');
    return this.inner.delete(service, account);
  }
}

function fixture(options: {
  platform?: NodeJS.Platform;
  directorySync?: (path: string) => Promise<void>;
  warn?: (message: string) => void;
  files?: ClaudeSlotFileOps;
  isPendingWriterAlive?: (pid: number) => boolean;
  afterStashReservation?: () => void | Promise<void>;
  backend?: KeychainBackend;
} = {}): { slots: ClaudeSlots; backend: StashFailingBackend; repository: InMemoryClaudeSlotRepository; stashDir: string } {
  const { backend: inner, ...slotOptions } = options;
  const stashDir = join(mkdtempSync(join(tmpdir(), 'qlb-unclaimed-')), 'unclaimed');
  const backend = new StashFailingBackend(inner);
  const repository = new InMemoryClaudeSlotRepository();
  return {
    slots: new ClaudeSlots({ backend, repository, stashDir, now: () => 1_000, ...slotOptions }),
    backend,
    repository,
    stashDir,
  };
}

function context(output: string[]): CommandContext {
  return {
    stdout: (line) => output.push(line),
    stderr: (line) => output.push(`ERR:${line}`),
    env: { QLB_TEST_MODE: '1', QLB_HOME: '/fixture' },
    config: { dbPath: '/fixture/qlb.db' } as CommandContext['config'],
    loadConfig: () => { throw new Error('not used'); },
    home: '/fixture',
    registerSecret: () => {},
    deliverSecret: () => {},
    knownSecrets: () => [],
  };
}

describe('Claude unclaimed stash and restore (K2 / AC48)', () => {
  it('still rejects a colon in a NEW stash id', async () => {
    const { slots } = fixture();
    await assert.rejects(slots.stashUnclaimed('invalid:stash', credential('issued')), /invalid unclaimed timestamp/);
  });

  it('skips directory fsync on win32 and still stashes to the Keychain', async () => {
    const { slots } = fixture({
      platform: 'win32',
      directorySync: async () => { throw new Error('directory fsync must not run on Windows'); },
    });
    assert.deepEqual(await slots.stashUnclaimed('win32-stash', credential('issued')), { location: 'keychain' });
  });

  it('restores and sweeps a stash whose id contains colons from before the Windows-safe rule', async () => {
    const { slots, backend, stashDir } = fixture();
    const stashId = '2026-10-25T12:00:00Z';
    await slots.createSlot({ accountId: 'account-a', credential: credential('one'), source: 'cswap-import' });
    const current = (await slots.readSlot('account-a', { fresh: true })).fingerprint;
    const entry = {
      provider: 'anthropic', accountId: 'account-a', stashId, consumedFp: current,
      location: 'file' as const, createdAt: 1_000,
    };
    mkdirSync(join(stashDir, 'index', 'anthropic'), { recursive: true, mode: 0o700 });
    writeFileSync(join(stashDir, 'index', 'anthropic', `${stashId}.json`), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    mkdirSync(stashDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stashDir, `${stashId}.json`), JSON.stringify({ credential: credential('issued'), consumedFp: current, accountId: 'account-a' }), { mode: 0o600 });

    assert.deepEqual(await slots.sweepUnclaimed(), { swept: 1, retained: 0 });
    assert.deepEqual(await listStashes(stashDir, 'anthropic'), [{ ...entry, location: 'keychain' }]);
    await slots.restoreUnclaimed(stashId, 'account-a');
    assert.equal((await slots.readSlot('account-a', { fresh: true })).credential, credential('issued'));
    await assert.rejects(backend.get(`qlb:anthropic:unclaimed:${stashId}`, 'qlb'));
  });

  it('falls back to a private file, then sweeps it into Keychain', async (t) => {
    const flow = flowBackend();
    const { slots, backend, stashDir } = fixture({ backend: flow.backend });
    backend.failUnclaimedWrites = true;
    const stored = await slots.stashUnclaimed('2026-10-25T12-00-00Z', credential('issued'), 'sha256:consumed');
    assert.equal(stored.location, 'file');
    assert.equal(statSync(stashDir).mode & 0o777, 0o700);
    assert.equal(statSync(stored.path!).mode & 0o777, 0o600);

    backend.failUnclaimedWrites = false;
    assert.deepEqual(await slots.sweepUnclaimed(), { swept: 1, retained: 0 });
    const service = 'qlb:anthropic:unclaimed:2026-10-25T12-00-00Z';
    const sweptText = await backend.get(service, QLB_KEYCHAIN_ACCOUNT);
    const swept = JSON.parse(sweptText) as { consumedFp: string };
    assert.equal(swept.consumedFp, 'sha256:consumed');
    assertReopened(t, 'claude-stash-sweep', flow, [{ service, account: QLB_KEYCHAIN_ACCOUNT, value: sweptText }], ['access-issued', 'refresh-issued']);
  });

  it('falls back after a locked Keychain read and a failed write', async () => {
    const { slots, backend, stashDir } = fixture();
    const originalGet = backend.get.bind(backend);
    backend.get = async (service, account) => {
      if (service.includes(':unclaimed:')) {
        backend.unclaimedGets += 1;
        throw new Error('fixture keychain locked');
      }
      return originalGet(service, account);
    };
    backend.failUnclaimedWrites = true;

    const stored = await slots.stashUnclaimed('locked-stash', credential('issued'), 'sha256:consumed', 'account-a');
    assert.equal(stored.location, 'file');
    assert.ok(backend.unclaimedGets > 0);
    assert.equal(statSync(join(stashDir, 'locked-stash.json')).mode & 0o777, 0o600);
  });

  it('uses a file fallback when the index cannot be updated', async () => {
    const { slots, backend, stashDir } = fixture();
    mkdirSync(stashDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stashDir, 'index'), 'blocked');
    backend.failUnclaimedWrites = true;

    const stored = await slots.stashUnclaimed('index-failure', credential('issued'), 'sha256:consumed', 'account-a');
    assert.equal(stored.location, 'file');
    assert.equal(statSync(stored.path!).mode & 0o777, 0o600);
  });

  it('keeps the durable account id when a fresh instance sweeps a fallback file', async () => {
    const { slots, backend, stashDir } = fixture();
    backend.failUnclaimedWrites = true;
    await slots.stashUnclaimed('sweep-restart', credential('issued'), 'sha256:consumed', 'account-a');
    backend.failUnclaimedWrites = false;

    const sweeper = new ClaudeSlots({ backend, repository: new InMemoryClaudeSlotRepository(), stashDir, now: () => 2_000 });
    assert.deepEqual(await sweeper.sweepUnclaimed(), { swept: 1, retained: 0 });
    assert.deepEqual(await listStashes(stashDir, 'anthropic'), [{
      provider: 'anthropic', accountId: 'account-a', stashId: 'sweep-restart', consumedFp: 'sha256:consumed',
      location: 'keychain', createdAt: 1_000,
    }]);
  });

  it('refuses a reused stash id when a row-less fallback file already exists and the Keychain is healthy', async () => {
    const { slots, backend, stashDir } = fixture();
    mkdirSync(stashDir, { recursive: true, mode: 0o700 });
    const path = join(stashDir, 'row-less-id.json');
    const original = JSON.stringify({ credential: credential('original') });
    writeFileSync(path, original, { mode: 0o600 });

    await assert.rejects(slots.stashUnclaimed('row-less-id', credential('replacement')), /already exists/);
    assert.equal(readFileSync(path, 'utf8'), original);
    await assert.rejects(backend.get('qlb:anthropic:unclaimed:row-less-id', 'qlb'));
    assert.deepEqual(await listStashes(stashDir, 'anthropic'), []);
  });

  it('cleans its reservation when a row-less Keychain stash id already exists', async () => {
    const { slots, backend, stashDir } = fixture();
    await backend.set('qlb:anthropic:unclaimed:reused-id', 'qlb', JSON.stringify({ credential: credential('original') }));

    await assert.rejects(slots.stashUnclaimed('reused-id', credential('replacement'), 'sha256:replacement', 'account-a'), /already exists/);
    assert.deepEqual(await listStashes(stashDir, 'anthropic'), []);
  });

  it('reports already exists when reservation cleanup after a Keychain collision fails', async () => {
    const warnings: string[] = [];
    const { slots, backend } = fixture({
      directorySync: async (path) => {
        if (basename(path) === 'anthropic' && !existsSync(join(path, 'cleanup-failure.json'))) {
          throw new Error('fixture index cleanup failed');
        }
      },
      warn: (message) => warnings.push(message),
    });
    await backend.set('qlb:anthropic:unclaimed:cleanup-failure', 'qlb', JSON.stringify({ credential: credential('original') }));

    await assert.rejects(slots.stashUnclaimed('cleanup-failure', credential('replacement')), /already exists/);
    assert.deepEqual(warnings, ['unclaimed stash reservation cleanup failed for anthropic cleanup-failure']);
  });

  it('refuses a reused stash id whose existing row cannot be re-synced, leaving the first stash the only copy', async (t) => {
    t.mock.method(console, 'warn', () => {});
    let failIndexSync = false;
    const { slots, backend, stashDir } = fixture({
      directorySync: async (path) => {
        if (failIndexSync && basename(path) === 'anthropic') throw Object.assign(new Error('fixture index sync failed'), { code: 'EIO' });
      },
    });
    const first = credential('first');
    assert.deepEqual(await slots.stashUnclaimed('repeated-id', first, 'sha256:first', 'account-a'), { location: 'keychain' });

    failIndexSync = true;
    await assert.rejects(slots.stashUnclaimed('repeated-id', credential('second'), 'sha256:second', 'account-a'), /already exists/);

    assert.equal(JSON.parse(await backend.get('qlb:anthropic:unclaimed:repeated-id', 'qlb')).credential, first);
    assert.equal(existsSync(join(stashDir, 'repeated-id.json')), false);
    assert.deepEqual((await listStashes(stashDir, 'anthropic')).map(({ location, consumedFp }) => ({ location, consumedFp })),
      [{ location: 'keychain', consumedFp: 'sha256:first' }]);
  });

  it('refuses to replace an existing fallback file for a reused stash id', async () => {
    const { slots, backend, stashDir } = fixture();
    mkdirSync(stashDir, { recursive: true, mode: 0o700 });
    const path = join(stashDir, 'reused-id.json');
    const original = JSON.stringify({ credential: credential('original') });
    writeFileSync(path, original, { mode: 0o600 });
    backend.failUnclaimedWrites = true;

    await assert.rejects(slots.stashUnclaimed('reused-id', credential('replacement')), /already exists/);
    assert.equal(readFileSync(path, 'utf8'), original);
    assert.deepEqual(readdirSync(stashDir).filter((name) => name.includes('.tmp.')), []);
  });

  it('finishes a sweep that copied to the Keychain but failed the index on the next sweep', async () => {
    let failDirectorySync = false;
    const { slots, backend, stashDir } = fixture({
      directorySync: async () => {
        if (failDirectorySync) throw new Error('fixture index sync failed');
      },
    });
    backend.failUnclaimedWrites = true;
    await slots.stashUnclaimed('retry-sweep', credential('issued'), 'sha256:consumed', 'account-a');
    backend.failUnclaimedWrites = false;
    failDirectorySync = true;

    assert.deepEqual(await slots.sweepUnclaimed(), { swept: 0, retained: 1 });
    assert.equal(readFileSync(join(stashDir, 'retry-sweep.json'), 'utf8').length > 0, true);
    assert.equal((await backend.get('qlb:anthropic:unclaimed:retry-sweep', 'qlb')).length > 0, true);

    failDirectorySync = false;
    assert.deepEqual(await slots.sweepUnclaimed(), { swept: 1, retained: 0 });
    assert.deepEqual(await listStashes(stashDir, 'anthropic'), [{
      provider: 'anthropic', accountId: 'account-a', stashId: 'retry-sweep', consumedFp: 'sha256:consumed',
      location: 'keychain', createdAt: 1_000,
    }]);
    assert.throws(() => statSync(join(stashDir, 'retry-sweep.json')));
  });

  it('leaves both copies when the Keychain holds a different credential for the same id', async () => {
    const warnings: string[] = [];
    const { slots, backend, stashDir } = fixture({ warn: (message) => warnings.push(message) });
    backend.failUnclaimedWrites = true;
    await slots.stashUnclaimed('different-copy', credential('file'), 'sha256:consumed', 'account-a');
    backend.failUnclaimedWrites = false;
    await backend.set('qlb:anthropic:unclaimed:different-copy', 'qlb', JSON.stringify({ credential: credential('keychain') }));

    assert.deepEqual(await slots.sweepUnclaimed(), { swept: 0, retained: 1 });
    assert.equal(readFileSync(join(stashDir, 'different-copy.json'), 'utf8').length > 0, true);
    assert.equal((await backend.get('qlb:anthropic:unclaimed:different-copy', 'qlb')).length > 0, true);
    assert.deepEqual(warnings, ['unclaimed fallback conflicts with Keychain entry for different-copy']);
  });

  it('a Codex file stash indexed under openai-codex is not adopted as an Anthropic legacy stash', async () => {
    const { slots, stashDir } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('one'), source: 'cswap-import' });
    const codexBody = JSON.stringify({ credential: {} });
    const codexPath = join(stashDir, 'codex-file.json');
    mkdirSync(stashDir, { recursive: true, mode: 0o700 });
    writeFileSync(codexPath, codexBody, { mode: 0o600 });
    await recordStash(stashDir, {
      provider: 'openai-codex', accountId: 'codex-account', stashId: 'codex-file', consumedFp: 'sha256:codex',
      location: 'file', createdAt: 1,
    });

    assert.equal(await slots.adoptStashedSuccessor('account-a'), null);
    assert.equal((await slots.readSlot('account-a', { fresh: true })).credential, credential('one'));
    assert.equal(readFileSync(codexPath, 'utf8'), codexBody);
  });

  it('an unindexed Codex -lost- body is not adopted as an Anthropic legacy stash', async () => {
    const { slots, stashDir } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('one'), source: 'cswap-import' });
    const codexBody = JSON.stringify({ credential: {} });
    const codexPath = join(stashDir, '2026-10-29T19-56-46.123Z-4242-0123456789abcdef01234567-lost-deadbeef.json');
    mkdirSync(stashDir, { recursive: true, mode: 0o700 });
    writeFileSync(codexPath, codexBody, { mode: 0o600 });

    assert.equal(await slots.adoptStashedSuccessor('account-a'), null);
    assert.equal((await slots.readSlot('account-a', { fresh: true })).credential, credential('one'));
    assert.equal(readFileSync(codexPath, 'utf8'), codexBody);
  });

  it('a row-less Anthropic stash whose id merely contains -lost- is still adopted', async () => {
    const { slots, stashDir } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('one'), source: 'cswap-import' });
    const current = (await slots.readSlot('account-a')).fingerprint;
    mkdirSync(stashDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stashDir, 'anthropic-lost-copy.json'), JSON.stringify({ credential: credential('issued'), consumedFp: current }), { mode: 0o600 });

    assert.equal((await slots.adoptStashedSuccessor('account-a'))?.credential, credential('issued'));
  });

  it('a Codex Keychain-located row sharing an id does not hide an Anthropic row-less file', async () => {
    const { slots, stashDir } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('one'), source: 'cswap-import' });
    const current = (await slots.readSlot('account-a')).fingerprint;
    mkdirSync(stashDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stashDir, 'shared-id.json'), JSON.stringify({ credential: credential('issued'), consumedFp: current }), { mode: 0o600 });
    await recordStash(stashDir, {
      provider: 'openai-codex', accountId: 'codex-account', stashId: 'shared-id', consumedFp: 'sha256:codex',
      location: 'keychain', createdAt: 1,
    });

    assert.equal((await slots.adoptStashedSuccessor('account-a'))?.credential, credential('issued'));
  });

  it('a genuine row-less Anthropic legacy stash is still adopted', async () => {
    const { slots, stashDir } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('one'), source: 'cswap-import' });
    const current = (await slots.readSlot('account-a')).fingerprint;
    mkdirSync(stashDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stashDir, 'legacy-file.json'), JSON.stringify({ credential: credential('issued'), consumedFp: current }), { mode: 0o600 });

    assert.equal((await slots.adoptStashedSuccessor('account-a'))?.credential, credential('issued'));
  });

  it('a fresh instance adopts a prior Keychain stash', async (t) => {
    const flow = flowBackend();
    const { slots, repository, stashDir } = fixture({ backend: flow.backend });
    await slots.createSlot({ accountId: 'account-a', credential: credential('one'), source: 'cswap-import' });
    const current = (await slots.readSlot('account-a')).fingerprint;
    await slots.stashUnclaimed('fresh-keychain', credential('issued'), current, 'account-a');

    const fresh = new ClaudeSlots({ backend: flow.reopen(), repository, stashDir, now: () => 1_000 });
    assert.equal((await fresh.adoptStashedSuccessor('account-a'))?.credential, credential('issued'));
    assertReopened(t, 'claude-stash-adopt-reopened', flow, [{ service: qlbKeychainService('anthropic', 'account-a'), account: QLB_KEYCHAIN_ACCOUNT, value: credential('issued') }], ['access-issued', 'refresh-issued']);
  });

  it('a malformed index row defers adoption with unclaimed credential unavailable', async () => {
    const { slots, backend, stashDir } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('one'), source: 'cswap-import' });
    const current = (await slots.readSlot('account-a')).fingerprint;
    await slots.stashUnclaimed('keychain-intact', credential('issued'), current, 'account-a');
    mkdirSync(join(stashDir, 'index', 'anthropic'), { recursive: true, mode: 0o700 });
    writeFileSync(join(stashDir, 'index', 'anthropic', 'other.json'), '{not json', { mode: 0o600 });

    await assert.rejects(slots.adoptStashedSuccessor('account-a'), /unclaimed credential unavailable/);
    assert.equal((await backend.get('qlb:anthropic:unclaimed:keychain-intact', 'qlb')).length > 0, true);
  });

  it("another account's corrupt fallback file does not defer this account", async () => {
    const { slots, stashDir } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('a'), source: 'cswap-import' });
    await slots.createSlot({ accountId: 'account-b', credential: credential('b'), source: 'cswap-import' });
    const current = (await slots.readSlot('account-a')).fingerprint;
    await recordStash(stashDir, {
      provider: 'anthropic', accountId: 'account-a', stashId: 'a-corrupt-file', consumedFp: current,
      location: 'file', createdAt: 1,
    });
    mkdirSync(stashDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stashDir, 'a-corrupt-file.json'), '{not json', { mode: 0o600 });

    assert.equal(await slots.adoptStashedSuccessor('account-b'), null);
  });

  it('defers an account whose own fallback body is corrupt', async () => {
    const { slots, stashDir } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('a'), source: 'cswap-import' });
    const current = (await slots.readSlot('account-a')).fingerprint;
    await recordStash(stashDir, {
      provider: 'anthropic', accountId: 'account-a', stashId: 'own-corrupt-file', consumedFp: current,
      location: 'file', createdAt: 1,
    });
    mkdirSync(stashDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stashDir, 'own-corrupt-file.json'), '{not json', { mode: 0o600 });

    await assert.rejects(slots.adoptStashedSuccessor('account-a'), /unclaimed credential unavailable/);
    assert.equal((await listStashes(stashDir, 'anthropic')).length, 1);
  });

  it('refuses to adopt a record whose accountId names another account', async () => {
    const { slots, backend, repository } = fixture();
    const currentCredential = credentialWithRefresh('current', 'shared-refresh', 1_000);
    await slots.createSlot({ accountId: 'account-a', credential: currentCredential, source: 'cswap-import' });
    // createSlot refuses a second slot on one lineage (K3-r); a store written
    // before that rule can still hold one, so seed account-b directly.
    repository.createSlot({ ...slots.getSlot('account-a')!, accountId: 'account-b', slotNum: null });
    await backend.set(qlbKeychainService('anthropic', 'account-b'), 'qlb', currentCredential);
    const current = (await slots.readSlot('account-a')).fingerprint;
    await slots.stashUnclaimed('foreign-account', credentialWithRefresh('issued', 'next-refresh', 2_000), current, 'account-a');

    assert.equal(await slots.adoptStashedSuccessor('account-b'), null);
    assert.notEqual(await backend.get('qlb:anthropic:unclaimed:foreign-account', 'qlb'), '');
    await assert.rejects(slots.restoreUnclaimed('foreign-account', 'account-b'), /belongs to a different account/);
  });

  it('defers an in-progress reservation until its body is durable, then adopts it', async () => {
    let rowsDuringReservation: Awaited<ReturnType<typeof listStashes>> = [];
    const { slots, stashDir } = fixture({
      isPendingWriterAlive: () => true,
      afterStashReservation: async () => {
        assert.equal(await slots.adoptStashedSuccessor('account-a'), null);
        rowsDuringReservation = await listStashes(stashDir, 'anthropic');
      },
    });
    await slots.createSlot({ accountId: 'account-a', credential: credential('one'), source: 'cswap-import' });
    const current = (await slots.readSlot('account-a')).fingerprint;

    await slots.stashUnclaimed('in-progress-stash', credential('issued'), current, 'account-a');

    assert.equal(rowsDuringReservation.length, 1);
    assert.equal(rowsDuringReservation[0]?.pending, process.pid);
    assert.equal((await listStashes(stashDir, 'anthropic'))[0]?.pending, undefined);
    assert.equal((await slots.adoptStashedSuccessor('account-a'))?.credential, credential('issued'));
  });

  it('clears a both-absent pending reservation after its writer is dead', async () => {
    const warnings: string[] = [];
    const { slots, stashDir } = fixture({ isPendingWriterAlive: () => false, warn: (message) => warnings.push(message) });
    await slots.createSlot({ accountId: 'account-a', credential: credential('one'), source: 'cswap-import' });
    const current = (await slots.readSlot('account-a')).fingerprint;
    await recordStash(stashDir, {
      provider: 'anthropic', accountId: 'account-a', stashId: 'dead-pending', consumedFp: current,
      location: 'keychain', createdAt: 1, pending: 123,
    });

    assert.equal(await slots.adoptStashedSuccessor('account-a'), null);
    assert.deepEqual(await listStashes(stashDir, 'anthropic'), []);
    assert.deepEqual(warnings, ['stash-lost dead-pending credential-and-file-not-found']);
  });

  it('clears both absent legacy rows, records stash-lost, and continues', async () => {
    const warnings: string[] = [];
    const { slots, stashDir } = fixture({ warn: (message) => warnings.push(message) });
    await slots.createSlot({ accountId: 'account-a', credential: credential('one'), source: 'cswap-import' });
    const current = (await slots.readSlot('account-a')).fingerprint;
    await recordStash(stashDir, { provider: 'anthropic', accountId: 'account-a', stashId: 'lost-keychain', consumedFp: current, location: 'keychain', createdAt: 1 });
    await recordStash(stashDir, { provider: 'anthropic', accountId: 'account-a', stashId: 'lost-file', consumedFp: current, location: 'file', createdAt: 2 });

    assert.equal(await slots.adoptStashedSuccessor('account-a'), null);
    assert.deepEqual(await listStashes(stashDir, 'anthropic'), []);
    assert.deepEqual(warnings, [
      'stash-lost lost-keychain credential-and-file-not-found',
      'stash-lost lost-file credential-and-file-not-found',
    ]);
  });

  it('a Linux-style operational keychain error with no fallback file defers and keeps the row', async () => {
    const { slots, backend, stashDir } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('one'), source: 'cswap-import' });
    const current = (await slots.readSlot('account-a')).fingerprint;
    await recordStash(stashDir, { provider: 'anthropic', accountId: 'account-a', stashId: 'linux-operational', consumedFp: current, location: 'keychain', createdAt: 1 });
    const originalGet = backend.get.bind(backend);
    backend.get = async (service, account) => {
      if (service.includes(':unclaimed:')) throw new Error('keychain get failed: exit 1');
      return originalGet(service, account);
    };

    await assert.rejects(slots.adoptStashedSuccessor('account-a'), /unclaimed credential unavailable/);
    assert.equal((await listStashes(stashDir, 'anthropic')).length, 1);
  });

  it('adopts a matching successor when the installed primary has no expiry', async () => {
    const { slots } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credentialWithoutExpiry('one'), source: 'cswap-import' });
    const current = (await slots.readSlot('account-a')).fingerprint;
    await slots.stashUnclaimed('unknown-primary-expiry', credential('issued', 2_000), current, 'account-a');

    assert.equal((await slots.adoptStashedSuccessor('account-a'))?.credential, credential('issued', 2_000));
  });

  it('adopts a matching successor when the successor has no expiry', async () => {
    const { slots } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('one', 1_000), source: 'cswap-import' });
    const current = (await slots.readSlot('account-a')).fingerprint;
    await slots.stashUnclaimed('unknown-successor-expiry', credentialWithoutExpiry('issued'), current, 'account-a');

    assert.equal((await slots.adoptStashedSuccessor('account-a'))?.credential, credentialWithoutExpiry('issued'));
  });

  it('fails closed when fallback discovery cannot read its directory', async () => {
    const { slots, stashDir } = fixture({
      files: {
        open: fs.open, link: fs.link, lstat: fs.lstat, readFile: fs.readFile, rm: fs.rm,
        readdir: async (path) => {
          if (path === stashDir) throw Object.assign(new Error('fixture unreadable directory'), { code: 'EACCES' });
          return fs.readdir(path);
        },
      },
    });
    await slots.createSlot({ accountId: 'account-a', credential: credential('one'), source: 'cswap-import' });

    await assert.rejects(slots.adoptStashedSuccessor('account-a'), /unclaimed credential unavailable/);
  });

  it('removes a matching stash that kept the refresh token and is not strictly newer than the installed primary', async () => {
    const warnings: string[] = [];
    const { slots, backend, stashDir } = fixture({ warn: (message) => warnings.push(message) });
    await slots.createSlot({ accountId: 'account-a', credential: credential('one', 2_000), source: 'cswap-import' });
    const current = (await slots.readSlot('account-a')).fingerprint;
    await slots.stashUnclaimed('obsolete-stash', credentialWithRefresh('issued', 'refresh-one', 2_000), current, 'account-a');

    assert.equal(await slots.adoptStashedSuccessor('account-a'), null);
    await assert.rejects(backend.get('qlb:anthropic:unclaimed:obsolete-stash', 'qlb'));
    assert.deepEqual(await listStashes(stashDir, 'anthropic'), []);
    assert.deepEqual(warnings, ['stash-obsolete obsolete-stash not-newer-than-primary']);
  });

  for (const { name, primary } of [
    { name: 'the primary expires', primary: credential('one', 2_000) },
    { name: 'neither expires', primary: credentialWithoutExpiry('one') },
  ]) {
    it(`removes a matching stash that kept the refresh token and has no expiry when ${name}`, async () => {
      const warnings: string[] = [];
      const { slots, stashDir } = fixture({ warn: (message) => warnings.push(message) });
      await slots.createSlot({ accountId: 'account-a', credential: primary, source: 'cswap-import' });
      const current = (await slots.readSlot('account-a')).fingerprint;
      await slots.stashUnclaimed('no-expiry-stash', buildCredential('issued', { refreshToken: 'refresh-one' }), current, 'account-a');

      assert.equal(await slots.adoptStashedSuccessor('account-a'), null);
      assert.equal((await slots.readSlot('account-a', { fresh: true })).credential, primary);
      assert.deepEqual(await listStashes(stashDir, 'anthropic'), []);
      assert.deepEqual(warnings, ['stash-obsolete no-expiry-stash not-newer-than-primary']);
    });
  }

  it('adopts a matching stash that kept the refresh token when only the stash has an expiry', async () => {
    const { slots } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credentialWithoutExpiry('one'), source: 'cswap-import' });
    const current = (await slots.readSlot('account-a')).fingerprint;
    const renewed = credentialWithRefresh('issued', 'refresh-one', 2_000);
    await slots.stashUnclaimed('renewed-stash', renewed, current, 'account-a');

    assert.equal((await slots.adoptStashedSuccessor('account-a'))?.credential, renewed);
  });

  it('restores only when the stash consumed lineage matches the current slot', async () => {
    const { slots } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('one'), source: 'cswap-import' });
    const current = (await slots.readSlot('account-a', { fresh: true })).fingerprint;
    await slots.stashUnclaimed('2026-10-25T12-01-00Z', credential('issued'), current);

    await slots.restoreUnclaimed('2026-10-25T12-01-00Z', 'account-a');
    assert.equal((await slots.readSlot('account-a', { fresh: true })).credential, credential('issued'));
  });

  it('reports when a restored stash could not be deleted', async () => {
    const { slots, backend } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('one'), source: 'cswap-import' });
    const current = (await slots.readSlot('account-a', { fresh: true })).fingerprint;
    await slots.stashUnclaimed('2026-10-25T12-01-30Z', credential('issued'), current);
    backend.failUnclaimedDeletes = true;

    assert.deepEqual(await slots.restoreUnclaimed('2026-10-25T12-01-30Z', 'account-a'), { cleanupPending: true });
  });

  it('keeps the stash retryable when the outer SQLite commit fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qlb-unclaimed-commit-'));
    const dbPath = join(root, 'qlb.db');
    const store = openStore(dbPath);
    store.close();
    const backend = new StashFailingBackend();
    const repository = SqliteClaudeSlotRepository.open(dbPath);
    const slots = new ClaudeSlots({ backend, repository, stashDir: join(root, 'unclaimed'), now: () => 1_000 });
    await slots.createSlot({ accountId: 'account-a', credential: credential('one'), source: 'cswap-import' });
    const current = (await slots.readSlot('account-a', { fresh: true })).fingerprint;
    await slots.stashUnclaimed('2026-10-25T12-01-45Z', credential('issued'), current);
    failNextCommit(repository);

    await assert.rejects(slots.restoreUnclaimed('2026-10-25T12-01-45Z', 'account-a'), /fixture commit failed/);
    assert.notEqual(await backend.get('qlb:anthropic:unclaimed:2026-10-25T12-01-45Z', 'qlb'), '');
    assert.deepEqual(await slots.restoreUnclaimed('2026-10-25T12-01-45Z', 'account-a'), { cleanupPending: false });
    await assert.rejects(backend.get('qlb:anthropic:unclaimed:2026-10-25T12-01-45Z', 'qlb'));
    repository.close();
  });

  it('refuses a restore whose consumed lineage no longer matches', async () => {
    const { slots } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('one'), source: 'cswap-import' });
    await slots.stashUnclaimed('2026-10-25T12-02-00Z', credential('issued'), 'sha256:other');
    await assert.rejects(slots.restoreUnclaimed('2026-10-25T12-02-00Z', 'account-a'), /lineage mismatch/);
  });

  it('refuses a foreign safety stash without a consumed lineage', async () => {
    const { slots } = fixture();
    await slots.createSlot({ accountId: 'account-a', credential: credential('one'), source: 'cswap-import' });
    await slots.stashUnclaimed('2026-10-25T12-02-30Z', credential('foreign'));
    await assert.rejects(slots.restoreUnclaimed('2026-10-25T12-02-30Z', 'account-a'), /lineage mismatch/);
    assert.equal((await slots.readSlot('account-a')).credential, credential('one'));
  });

  describe('restoring a stash tagged with its account and no consumed lineage (SAN-232)', () => {
    const ID = '2026-10-25T12-03-00Z';
    async function tagged(options: { dead: boolean; tag?: string; accountId?: string }) {
      const f = fixture();
      await f.slots.createSlot({ accountId: 'account-a', credential: credential('one'), source: 'cswap-import' });
      const struckFp = (await f.slots.readSlot('account-a')).fingerprint;
      if (options.dead) assert.equal(await f.slots.strikeDead('account-a', { reason: 'invalid_grant', struckFp, ts: 1_000 }), 'struck');
      await f.slots.stashUnclaimed(ID, credential(options.tag ?? 'issued'), undefined, 'accountId' in options ? options.accountId : 'account-a');
      return f;
    }

    it('heals the dead slot and removes the stash', async () => {
      const { slots, stashDir, repository } = await tagged({ dead: true });
      assert.deepEqual(await slots.restoreUnclaimed(ID, 'account-a'), { cleanupPending: false });
      const restored = repository.transitions.at(-1);
      assert.deepEqual([restored?.cause, restored?.evidence], ['stash-adopt', 'identity']);
      assert.equal((await slots.readSlot('account-a', { fresh: true })).credential, credential('issued'));
      assert.equal(slots.getSlot('account-a')?.dead, false);
      assert.deepEqual(await listStashes(stashDir, 'anthropic'), []);
    });

    it('refuses a token the slot already spent, so a dead slot is not shown as healed', async () => {
      const { slots, stashDir } = await tagged({ dead: false, tag: 'one' });
      await slots.writeSlot('account-a', credential('two'), { cause: 'post', evidence: 'post' });
      await slots.strikeDead('account-a', { reason: 'invalid_grant', struckFp: (await slots.readSlot('account-a')).fingerprint, ts: 1_000 });
      await assert.rejects(slots.restoreUnclaimed(ID, 'account-a'), /lineage mismatch/);
      assert.equal(slots.getSlot('account-a')?.dead, true);
      assert.equal((await slots.readSlot('account-a', { fresh: true })).credential, credential('two'));
      assert.equal((await listStashes(stashDir, 'anthropic')).length, 1);
    });

    it('refuses a token another slot holds', async () => {
      const { slots } = await tagged({ dead: true });
      await slots.createSlot({ accountId: 'account-b', credential: credential('issued'), source: 'cswap-import' });
      await assert.rejects(slots.restoreUnclaimed(ID, 'account-a'), /lineage mismatch/);
      assert.equal(slots.getSlot('account-a')?.dead, true);
    });

    for (const [name, options, refusal] of [
      ['a slot that is not dead', { dead: false }, /lineage mismatch/],
      ['the same rejected lineage', { dead: true, tag: 'one' }, /lineage mismatch/],
      ['an untagged stash', { dead: true, accountId: undefined }, /lineage mismatch/],
      ['another account\'s stash', { dead: true, accountId: 'account-b' }, /belongs to a different account/],
    ] as const) {
      it(`refuses ${name} and keeps slot and stash as they were`, async () => {
        const { slots, stashDir } = await tagged(options);
        await assert.rejects(slots.restoreUnclaimed(ID, 'account-a'), refusal);
        assert.equal((await slots.readSlot('account-a', { fresh: true })).credential, credential('one'));
        assert.equal(slots.getSlot('account-a')?.dead, options.dead);
        assert.deepEqual((await listStashes(stashDir, 'anthropic')).map((entry) => entry.stashId), [ID]);
      });
    }
  });

  for (const storage of ['memory', 'SQLite'] as const) {
    describe(`choosing among an account's own stashes with ${storage} slots (SAN-232)`, () => {
      async function withSlots(run: (slots: ClaudeSlots, repository: SqliteClaudeSlotRepository | InMemoryClaudeSlotRepository) => Promise<void>): Promise<void> {
        const root = mkdtempSync(join(tmpdir(), 'qlb-unclaimed-choose-'));
        const dbPath = join(root, 'qlb.db');
        const store = openStore(dbPath);
        beginCutover(store);
        store.close();
        const repository = storage === 'SQLite' ? SqliteClaudeSlotRepository.open(dbPath) : new InMemoryClaudeSlotRepository();
        let clock = 1_000;
        try {
          const slots = new ClaudeSlots({ backend: new StashFailingBackend(), repository, stashDir: join(root, 'unclaimed'), now: () => clock++ });
          await slots.createSlot({ accountId: 'account-a', credential: credential('a-one'), source: 'cswap-import' });
          await slots.createSlot({ accountId: 'account-b', credential: credential('b-one'), source: 'cswap-import' });
          await run(slots, repository);
        } finally {
          if (repository instanceof SqliteClaudeSlotRepository) repository.close();
        }
      }
      const move = (accountId: string, cause: string, evidence: 'post' | 'oracle' | 'identity' | null) => async (slots: ClaudeSlots) => {
        await slots.writeSlot(accountId, credential('kept'), { cause: 'adopt', evidence: null });
        await slots.writeSlot(accountId, credential('after'), { cause, evidence });
      };
      for (const { name, prepare, usable } of [
        { name: 'no slot has held', prepare: async () => {}, usable: true },
        { name: 'another slot holds', prepare: (slots: ClaudeSlots) => slots.writeSlot('account-b', credential('kept'), { cause: 'adopt', evidence: null }), usable: false },
        { name: 'the account exchanged', prepare: move('account-a', 'post', 'post'), usable: false },
        { name: 'another account exchanged', prepare: move('account-b', 'post', 'post'), usable: false },
        { name: 'a stash replaced after its rejection', prepare: move('account-a', 'stash-adopt', null), usable: false },
        { name: 'the account rotated away from outside QLB', prepare: move('account-a', 'adopt', 'oracle'), usable: false },
        { name: 'the owner replaced by a new login', prepare: move('account-a', 'replace', 'identity'), usable: false },
        { name: 'a login of unproven ownership overwrote', prepare: move('account-a', 'adopt', null), usable: true },
        { name: 'another account held by mistake', prepare: move('account-b', 'replace', 'identity'), usable: true },
      ]) {
        it(`${usable ? 'offers and restores' : 'passes over and refuses'} a token ${name}`, () => withSlots(async (slots) => {
          await prepare(slots);
          await slots.stashUnclaimed('tagged', credential('kept'), undefined, 'account-a');
          await slots.strikeDead('account-a', { reason: 'invalid_grant', struckFp: (await slots.readSlot('account-a')).fingerprint, ts: 1_000 });
          assert.equal((await slots.newestUnusedIdentityStash('account-a'))?.stashId, usable ? 'tagged' : undefined);
          if (usable) {
            await slots.restoreUnclaimed('tagged', 'account-a');
            assert.equal((await slots.readSlot('account-a')).credential, credential('kept'));
          } else {
            await assert.rejects(slots.restoreUnclaimed('tagged', 'account-a'), /unclaimed lineage mismatch/);
          }
        }));
      }

      for (const replaced of ['account-a', 'account-b']) {
        it(`${replaced === 'account-a' ? 'passes over and refuses' : 'offers and restores'} a stash older than the owner's last login of ${replaced}`, () => withSlots(async (slots) => {
          await slots.stashUnclaimed('old-login', credential('kept'), undefined, 'account-a');
          await slots.applyAdd({ accountId: replaced, credential: credential('new-login'), email: null, alias: null, orgUuid: 'another-org', configJson: '{}', replace: true });
          await slots.strikeDead('account-a', { reason: 'invalid_grant', struckFp: (await slots.readSlot('account-a')).fingerprint, ts: 1_000 });
          if (replaced === 'account-a') {
            assert.equal(await slots.newestUnusedIdentityStash('account-a'), null);
            await assert.rejects(slots.restoreUnclaimed('old-login', 'account-a'), /unclaimed lineage mismatch/);
          } else {
            assert.equal((await slots.newestUnusedIdentityStash('account-a'))?.stashId, 'old-login');
            await slots.restoreUnclaimed('old-login', 'account-a');
          }
        }));
      }

      it('passes over and refuses a stash older than an owner login whose token the slot already held', () => withSlots(async (slots) => {
        await slots.stashUnclaimed('old-login', credential('kept'), undefined, 'account-a');
        await slots.writeSlot('account-a', credential('new-login'), { cause: 'adopt', evidence: null });
        await slots.applyAdd({ accountId: 'account-a', credential: credential('new-login'), email: null, alias: null, orgUuid: 'another-org', configJson: '{}', replace: true });
        await slots.strikeDead('account-a', { reason: 'invalid_grant', struckFp: (await slots.readSlot('account-a')).fingerprint, ts: 1_000 });
        assert.equal(await slots.newestUnusedIdentityStash('account-a'), null);
        await assert.rejects(slots.restoreUnclaimed('old-login', 'account-a'), /unclaimed lineage mismatch/);
      }));

      it('passes over a stash older than the login that brought an archived account back', () => withSlots(async (slots, repository) => {
        await slots.stashUnclaimed('old-login', credential('kept'), undefined, 'account-c');
        await slots.applyAdd({ accountId: 'account-c', credential: credential('back'), email: null, alias: null, orgUuid: null, configJson: '{}', replace: false });
        assert.equal(await slots.newestUnusedIdentityStash('account-c'), null);
        assert.ok(repository.lastOwnerLoginAt('account-c') > 0);
      }));

      it('keeps offering a stash after a C-swap import of the same login', () => withSlots(async (slots, repository) => {
        await slots.stashUnclaimed('tagged', credential('kept'), undefined, 'account-a');
        repository.commitCswapImport({
          runId: 'again', startedAt: 9_000, committedAt: 9_000, activeAccountId: null,
          slots: [{ slot: slots.getSlot('account-a')!, lineageFrom: null }],
        });
        assert.equal((await slots.newestUnusedIdentityStash('account-a'))?.stashId, 'tagged');
      }));

      for (const { cause, evidence, proven } of [
        { cause: 'post', evidence: 'post', proven: true },
        { cause: 'adopt', evidence: 'oracle', proven: true },
        { cause: 'replace', evidence: 'identity', proven: true },
        { cause: 'import', evidence: 'import', proven: true },
        { cause: 'stash-adopt', evidence: 'lineage', proven: true },
        { cause: 'adopt', evidence: 'lineage', proven: false },
      ] as const) {
        it(`${proven ? 'proves' : 'does not prove'} the owner of a token by ${cause} with ${evidence} evidence, and only that owner`, () => withSlots(async (slots) => {
          await slots.writeSlot('account-a', credential('kept'), { cause, evidence });
          const lineage = (await slots.readSlot('account-a')).fingerprint;
          await slots.writeSlot('account-a', credential('after'), { cause: 'post', evidence: 'post' });
          assert.equal(slots.lineageProven('account-a', lineage), proven);
          assert.equal(slots.lineageProven('account-b', lineage), false);
        }));
      }

      it('passes over a stash with nothing to refresh, another account\'s stash and a known successor', () => withSlots(async (slots) => {
        await slots.stashUnclaimed('1-usable', credential('kept'), undefined, 'account-a');
        await slots.stashUnclaimed('2-successor', credential('issued'), 'sha256:consumed', 'account-a');
        await slots.stashUnclaimed('3-foreign', credential('foreign'), undefined, 'account-b');
        await slots.stashUnclaimed('4-untagged', credential('untagged'));
        await slots.stashUnclaimed('5-access-only', JSON.stringify({ claudeAiOauth: { accessToken: 'access-only', expiresAt: 1 } }), undefined, 'account-a');
        assert.equal((await slots.newestUnusedIdentityStash('account-a'))?.stashId, '1-usable');
      }));
    });
  }

  it('restore CLI accepts a legacy colon id with strict argument handling and no credential output', async () => {
    const output: string[] = [];
    const seen: Array<[string, string]> = [];
    const restore = async (timestamp: string, slot: string) => { seen.push([timestamp, slot]); };
    assert.equal(await runClaudeRestoreUnclaimedCommand(['2026-10-25T12-03-00Z', 'account-a'], context(output), { restore }), 0);
    assert.deepEqual(seen, [['2026-10-25T12-03-00Z', 'account-a']]);
    assert.deepEqual(output, ['restored unclaimed credential to account-a']);
    assert.equal(await runClaudeRestoreUnclaimedCommand([], context(output), { restore }), 2);
    assert.equal(await runClaudeRestoreUnclaimedCommand(['2026-10-25T12-03-00Z', 'a:prev'], context(output), { restore }), 2);
    assert.equal(await runClaudeRestoreUnclaimedCommand(['..', 'account-a'], context(output), { restore }), 2);
  });

  it('restore CLI names discard-unclaimed when the lineage does not match (H7)', async () => {
    const output: string[] = [];
    const restore = async () => { throw new Error('unclaimed lineage mismatch'); };
    assert.equal(await runClaudeRestoreUnclaimedCommand(['2026-10-25T12-03-00Z', 'account-a'], context(output), { restore }), 3);
    assert.deepEqual(output, [
      'ERR:qlb claude restore-unclaimed: unclaimed lineage mismatch',
      'ERR:qlb claude restore-unclaimed: if QLB can prove this stash obsolete, qlb claude discard-unclaimed 2026-10-25T12-03-00Z account-a deletes it',
    ]);
  });

  it('prints a warning when command-level stash cleanup is pending', async () => {
    const output: string[] = [];
    const restore = async () => ({ cleanupPending: true });
    assert.equal(await runClaudeRestoreUnclaimedCommand(['2026-10-25T12-04-00Z', 'account-a'], context(output), { restore }), 0);
    assert.deepEqual(output, [
      'restored unclaimed credential to account-a',
      'ERR:qlb claude restore-unclaimed: warning: stash cleanup pending',
    ]);
  });
});

describe('a credential pin refusal in the Claude stash', () => {
  it('keeps an issued successor in the file when the store refuses, since the body is its only copy', async () => {
    const { slots, backend, stashDir } = fixture();
    backend.refuseUnclaimed = true;
    assert.deepEqual(await slots.stashUnclaimed('refused-stash', credential('issued'), 'sha256:consumed', 'account-a'),
      { location: 'file', path: join(stashDir, 'refused-stash.json') });
    assert.equal(JSON.parse(readFileSync(join(stashDir, 'refused-stash.json'), 'utf8')).credential, credential('issued'));
  });

  it('a sweep surfaces the refusal and leaves the file stash in place', async () => {
    const { slots, backend, stashDir } = fixture();
    backend.failUnclaimedWrites = true;
    await slots.stashUnclaimed('sweep-refused', credential('issued'), 'sha256:consumed', 'account-a');
    backend.failUnclaimedWrites = false;
    backend.refuseUnclaimed = true;
    await assert.rejects(slots.sweepUnclaimed(), (error: unknown) => error instanceof CredentialPinRefused && error.code === 'credential-backend-unpinned');
    assert.equal(existsSync(join(stashDir, 'sweep-refused.json')), true);
  });
});

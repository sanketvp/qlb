import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { ClaudeSwitchLockLost } from '../src/cc-locks';
import { ClaudeSlots, InMemoryClaudeSlotRepository, SqliteClaudeSlotRepository, type ClaudeSlotBackend } from '../src/cc-slots';
import { claudeUnclaimedCheck } from '../src/checks/claude-unclaimed';
import { runClaudeDiscardUnclaimedCommand } from '../src/commands/claude-discard-unclaimed';
import { CredentialPinRefused } from '../src/credential-pin';
import { MockKeychain } from '../src/keychain';
import { beginCutover } from '../src/lifecycle';
import { openStore } from '../src/store';
import { listStashes, recordStash } from '../src/unclaimed-index';
import type { CommandContext } from '../src/registry';
import { credential as buildCredential } from '../test-support/claude-fixtures';

const credential = (tag: string): string => buildCredential(tag, { expiresAt: 1_000 });
const sameRefresh = (tag: string, refreshOf: string): string => buildCredential(tag, { refreshToken: `refresh-${refreshOf}`, expiresAt: 5_000 });
const STASH = '2026-10-01T00-00-00Z';
const ITEM = `qlb:anthropic:unclaimed:${STASH}`;
const SLOT_ITEM = 'qlb:anthropic:account-a';
const PREV_ITEM = 'qlb:anthropic:account-a:prev';
const MARKS_SINCE = 'lineage.keychainAheadMarksSince';
const DAY = 24 * 60 * 60 * 1_000;

class FlakyBackend implements ClaudeSlotBackend {
  readonly kind = 'test-memory' as const;
  readonly inner = new MockKeychain();
  failUnclaimedWrites = false;
  failUnclaimedDeletes = false;
  refuseUnclaimedReads = false;
  async get(service: string, account: string): Promise<string> {
    if (this.refuseUnclaimedReads && service.includes(':unclaimed:')) throw new CredentialPinRefused('credential-backend-unpinned', 'fixture');
    return this.inner.get(service, account);
  }
  async set(service: string, account: string, value: string): Promise<void> {
    if (this.failUnclaimedWrites && service.includes(':unclaimed:')) throw new Error('fixture keychain write failed');
    return this.inner.set(service, account, value);
  }
  async delete(service: string, account: string): Promise<void> {
    if (this.failUnclaimedDeletes && service.includes(':unclaimed:')) throw new Error('fixture keychain delete failed');
    return this.inner.delete(service, account);
  }
}

interface Fixture {
  slots: ClaudeSlots;
  backend: FlakyBackend;
  stashDir: string;
  dbPath: string;
  repository: SqliteClaudeSlotRepository | InMemoryClaudeSlotRepository;
  fp(tag: string): string;
  head(): Promise<string>;
  audits(): Array<{ accountId: string; fromFp: string | null; toFp: string }>;
  bodyExists(): Promise<boolean>;
  rowExists(): Promise<boolean>;
  newSlots(): ClaudeSlots;
  lineage(row: { fromFp: string; toFp: string; cause: string }): void;
}

async function withFixture(storage: 'SQLite' | 'memory', run: (fx: Fixture) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'qlb-discard-unclaimed-'));
  const dbPath = join(root, 'qlb.db');
  const store = openStore(dbPath);
  beginCutover(store);
  store.close();
  const stashDir = join(root, 'unclaimed');
  const backend = new FlakyBackend();
  const repository = storage === 'SQLite' ? SqliteClaudeSlotRepository.open(dbPath) : new InMemoryClaudeSlotRepository();
  let clock = 1_000;
  const opened: SqliteClaudeSlotRepository[] = [];
  const slots = new ClaudeSlots({ backend, repository, stashDir, now: () => clock++ });
  const fx: Fixture = {
    slots, backend, stashDir, dbPath, repository,
    fp: (tag) => `sha256:${createHash('sha256').update(`refresh-${tag}`, 'utf8').digest('hex')}`,
    head: async () => (await slots.readSlot('account-a', { fresh: true })).fingerprint,
    audits: () => {
      if (repository instanceof InMemoryClaudeSlotRepository) {
        return repository.transitions.filter((row) => row.cause === 'stash-discard')
          .map(({ accountId, fromFp, toFp }) => ({ accountId, fromFp, toFp }));
      }
      const db = new DatabaseSync(dbPath);
      try {
        return (db.prepare(`SELECT account_id AS accountId, from_fp AS fromFp, to_fp AS toFp FROM lineage_log
          WHERE cause = 'stash-discard' ORDER BY id`).all() as Array<{ accountId: string; fromFp: string | null; toFp: string }>)
          .map((row) => ({ ...row }));
      } finally {
        db.close();
      }
    },
    bodyExists: async () => {
      const inKeychain = await backend.inner.get(ITEM, 'qlb').then(() => true, () => false);
      return inKeychain || existsSync(join(stashDir, `${STASH}.json`));
    },
    rowExists: async () => (await listStashes(stashDir, 'anthropic')).some((entry) => entry.stashId === STASH),
    lineage: ({ fromFp, toFp, cause }) => {
      if (repository instanceof InMemoryClaudeSlotRepository) {
        repository.transitions.push({ ts: clock++, provider: 'anthropic', accountId: 'account-a', fromFp, toFp, cause, by: 'qlb-auto', evidence: 'post' });
        return;
      }
      const db = new DatabaseSync(dbPath);
      try {
        db.prepare(`INSERT INTO lineage_log (ts, provider, account_id, from_fp, to_fp, cause, by, evidence)
          VALUES (?, 'anthropic', 'account-a', ?, ?, ?, 'qlb-auto', 'post')`).run(clock++, fromFp, toFp, cause);
      } finally {
        db.close();
      }
    },
    newSlots: () => {
      const other = SqliteClaudeSlotRepository.open(dbPath);
      opened.push(other);
      return new ClaudeSlots({ backend, repository: other, stashDir, now: () => clock++ });
    },
  };
  try {
    await slots.createSlot({ accountId: 'account-a', credential: credential('one'), source: 'cswap-import' });
    await slots.createSlot({ accountId: 'account-b', credential: credential('b-one'), source: 'cswap-import' });
    await run(fx);
  } finally {
    for (const other of opened) other.close();
    if (repository instanceof SqliteClaudeSlotRepository) repository.close();
  }
}

/** `qlb claude add --replace` wrote both Keychain items, then died before its SQLite commit. */
async function replaceDiedBeforeCommit(fx: Fixture, login: string): Promise<void> {
  await fx.backend.inner.set(PREV_ITEM, 'qlb', await fx.backend.inner.get(SLOT_ITEM, 'qlb'));
  await fx.backend.inner.set(SLOT_ITEM, 'qlb', login);
}

async function assertKept(fx: Fixture, refusal: RegExp): Promise<void> {
  await assert.rejects(fx.slots.discardUnclaimed(STASH, 'account-a'), refusal);
  assert.equal(await fx.bodyExists(), true, 'the stash body is kept');
  assert.equal(await fx.rowExists(), true, 'the index row is kept');
  assert.deepEqual(fx.audits(), [], 'a refusal records no discard');
}

for (const storage of ['SQLite', 'memory'] as const) {
  describe(`qlb claude discard-unclaimed with ${storage} slots (H7)`, () => {
    it('discards a stash whose refresh token QLB already exchanged, and doctor then passes', () => withFixture(storage, async (fx) => {
      await fx.slots.stashUnclaimed(STASH, credential('two'), await fx.head(), 'account-a');
      await fx.slots.writeSlot('account-a', credential('two'), { cause: 'stash-adopt', evidence: 'lineage' });
      await fx.slots.writeSlot('account-a', credential('three'), { cause: 'post', evidence: 'post' });

      assert.deepEqual(await fx.slots.discardUnclaimed(STASH, 'account-a'), { proof: 'spent' });
      assert.equal(await fx.bodyExists(), false);
      assert.equal(await fx.rowExists(), false);
      assert.deepEqual(fx.audits(), [{ accountId: 'account-a', fromFp: fx.fp('two'), toFp: fx.fp('two') }]);
      assert.equal((await fx.slots.readSlot('account-a', { fresh: true })).credential, credential('three'));
      assert.deepEqual(await claudeUnclaimedCheck(fx.stashDir, 'cutover', 100 * DAY), {
        name: 'claude:unclaimed', level: 'PASS', message: 'no unclaimed Claude stashes',
      });
    }));

    it('discards a stash whose token another stash adoption proved was sent', () => withFixture(storage, async (fx) => {
      await fx.slots.writeSlot('account-a', credential('two'), { cause: 'adopt', evidence: null });
      await fx.slots.stashUnclaimed(STASH, credential('two'), undefined, 'account-a');
      await fx.slots.stashUnclaimed('2026-10-02T00-00-00Z', credential('three'), await fx.head(), 'account-a');
      await fx.slots.restoreUnclaimed('2026-10-02T00-00-00Z', 'account-a');
      assert.deepEqual(await fx.slots.discardUnclaimed(STASH, 'account-a'), { proof: 'spent' });
    }));

    it('discards a stash whose token a stash adoption proved was sent while the slot Keychain item was missing', () => withFixture(storage, async (fx) => {
      await fx.slots.stashUnclaimed(STASH, credential('one'), 'sha256:an-older-token', 'account-a');
      await fx.slots.stashUnclaimed('2026-10-02T00-00-00Z', credential('two'), await fx.head(), 'account-a');
      await fx.backend.inner.delete(SLOT_ITEM, 'qlb');
      await fx.slots.restoreUnclaimed('2026-10-02T00-00-00Z', 'account-a');
      assert.deepEqual(await fx.slots.discardUnclaimed(STASH, 'account-a'), { proof: 'spent' });
    }));

    it('discards a stash whose token Anthropic rejected, even after the owner logged in again', () => withFixture(storage, async (fx) => {
      await fx.slots.stashUnclaimed(STASH, credential('one'), 'sha256:an-older-token', 'account-a');
      await fx.slots.strikeDead('account-a', { reason: 'invalid_grant', struckFp: await fx.head(), ts: 1_000 });
      await fx.slots.writeSlot('account-a', credential('relogin'), { cause: 'replace', evidence: 'identity' });
      assert.deepEqual(await fx.slots.discardUnclaimed(STASH, 'account-a'), { proof: 'rejected' });
      assert.deepEqual(fx.audits(), [{ accountId: 'account-a', fromFp: fx.fp('one'), toFp: fx.fp('one') }]);
    }));

    it('discards a stash that copies the refresh token its slot holds', () => withFixture(storage, async (fx) => {
      await fx.slots.stashUnclaimed(STASH, sameRefresh('copy', 'one'), 'sha256:an-older-token', 'account-a');
      assert.deepEqual(await fx.slots.discardUnclaimed(STASH, 'account-a'), { proof: 'held' });
      assert.equal((await fx.slots.readSlot('account-a', { fresh: true })).credential, credential('one'));
    }));

    it('keeps a copy of the slot token when the slot Keychain item no longer holds it', () => withFixture(storage, async (fx) => {
      await fx.slots.stashUnclaimed(STASH, sameRefresh('copy', 'one'), 'sha256:an-older-token', 'account-a');
      await fx.backend.inner.delete('qlb:anthropic:account-a', 'qlb');
      await assertKept(fx, /cannot prove/);
    }));

    it('refuses a token the server kept on refresh, which is still valid after a re-login', () => withFixture(storage, async (fx) => {
      await fx.slots.stashUnclaimed(STASH, credential('one'), fx.fp('one'), 'account-a');
      fx.lineage({ fromFp: fx.fp('one'), toFp: fx.fp('one'), cause: 'post' });
      await fx.slots.writeSlot('account-a', credential('relogin'), { cause: 'replace', evidence: 'identity' });
      await assertKept(fx, /cannot prove/);
    }));

    it('refuses a token recorded as exchanged while the Keychain held another login', () => withFixture(storage, async (fx) => {
      await fx.slots.stashUnclaimed(STASH, sameRefresh('copy', 'one'), 'sha256:an-older-token', 'account-a');
      await fx.backend.inner.set('qlb:anthropic:account-a', 'qlb', credential('relogin'));
      await fx.slots.writeSlot('account-a', credential('two'), { cause: 'post', evidence: 'post' });
      await assertKept(fx, /cannot prove/);
    }));

    it('refuses the last copy of a token when a refresh kept the Keychain login that a failed replace left ahead', () => withFixture(storage, async (fx) => {
      await fx.slots.stashUnclaimed(STASH, credential('one'), 'sha256:an-older-token', 'account-a');
      await replaceDiedBeforeCommit(fx, credential('relogin'));
      await fx.slots.writeSlot('account-a', sameRefresh('kept', 'relogin'), { cause: 'post', evidence: 'post' });
      assert.equal(await fx.backend.inner.get(PREV_ITEM, 'qlb'), credential('relogin'), 'the slot items no longer hold the stashed token');
      await assertKept(fx, /cannot prove/);
    }));

    it('refuses the last copy of a token when a stash adoption kept the Keychain login that a failed replace left ahead', () => withFixture(storage, async (fx) => {
      await fx.slots.stashUnclaimed(STASH, credential('one'), 'sha256:an-older-token', 'account-a');
      await replaceDiedBeforeCommit(fx, credential('relogin'));
      await fx.slots.stashUnclaimed('2026-10-02T00-00-00Z', sameRefresh('newer', 'relogin'), fx.fp('relogin'), 'account-a');
      assert.equal((await fx.slots.adoptStashedSuccessor('account-a'))?.credential, sameRefresh('newer', 'relogin'));
      assert.equal(await fx.backend.inner.get(PREV_ITEM, 'qlb'), credential('relogin'), 'the slot items no longer hold the stashed token');
      await assertKept(fx, /cannot prove/);
    }));

    it('discards a token exchanged while the Keychain held a newer copy of that same token', () => withFixture(storage, async (fx) => {
      await fx.slots.stashUnclaimed(STASH, credential('one'), 'sha256:an-older-token', 'account-a');
      await fx.backend.inner.set(SLOT_ITEM, 'qlb', sameRefresh('newer-copy', 'one'));
      await fx.slots.writeSlot('account-a', credential('two'), { cause: 'post', evidence: 'post' });
      assert.deepEqual(await fx.slots.discardUnclaimed(STASH, 'account-a'), { proof: 'spent' });
    }));

    it('refuses a live successor and points at restore-unclaimed', () => withFixture(storage, async (fx) => {
      await fx.slots.stashUnclaimed(STASH, credential('two'), await fx.head(), 'account-a');
      await assertKept(fx, /live successor.*restore-unclaimed/);
    }));

    it('refuses a live successor even when its token is recorded as sent elsewhere', () => withFixture(storage, async (fx) => {
      await fx.slots.stashUnclaimed(STASH, credential('b-two'), await fx.head(), 'account-a');
      await fx.slots.writeSlot('account-b', credential('b-two'), { cause: 'adopt', evidence: null });
      await fx.slots.writeSlot('account-b', credential('b-three'), { cause: 'post', evidence: 'post' });
      await assertKept(fx, /live successor/);
    }));

    it('refuses a stash of unknown lineage', () => withFixture(storage, async (fx) => {
      await fx.slots.stashUnclaimed(STASH, credential('stranger'), 'sha256:an-older-token', 'account-a');
      await assertKept(fx, /cannot prove.*nothing was deleted/);
    }));

    it('refuses a token the owner replaced by a new login, which does not revoke it', () => withFixture(storage, async (fx) => {
      await fx.slots.stashUnclaimed(STASH, credential('one'), 'sha256:an-older-token', 'account-a');
      await fx.slots.writeSlot('account-a', credential('relogin'), { cause: 'replace', evidence: 'identity' });
      await assertKept(fx, /cannot prove/);
    }));

    it('refuses an unused stash that may be a working login of the slot', () => withFixture(storage, async (fx) => {
      await fx.slots.stashUnclaimed(STASH, credential('unused'), undefined, 'account-a');
      await assertKept(fx, /working login.*once the slot is dead/);
    }));

    it('refuses a stash that belongs to another account', () => withFixture(storage, async (fx) => {
      await fx.slots.stashUnclaimed(STASH, credential('one'), 'sha256:an-older-token', 'account-b');
      await assertKept(fx, /different account/);
    }));

    it('refuses an unindexed file body tagged for another account', () => withFixture(storage, async (fx) => {
      await fx.slots.writeSlot('account-a', credential('two'), { cause: 'post', evidence: 'post' });
      mkdirSync(fx.stashDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(fx.stashDir, `${STASH}.json`), JSON.stringify({ credential: credential('one'), accountId: 'account-b' }), { mode: 0o600 });
      await assert.rejects(fx.slots.discardUnclaimed(STASH, 'account-a'), /different account/);
      assert.equal(await fx.bodyExists(), true);
    }));

    it('refuses a missing stash and a missing slot', () => withFixture(storage, async (fx) => {
      await assert.rejects(fx.slots.discardUnclaimed(STASH, 'account-a'), /unclaimed stash not found/);
      await fx.slots.stashUnclaimed(STASH, credential('one'), 'sha256:an-older-token');
      await assert.rejects(fx.slots.discardUnclaimed(STASH, 'account-gone'), /Claude slot not found/);
      assert.equal(await fx.bodyExists(), true);
    }));

    it('discards a file-fallback body', () => withFixture(storage, async (fx) => {
      fx.backend.failUnclaimedWrites = true;
      assert.equal((await fx.slots.stashUnclaimed(STASH, credential('two'), await fx.head(), 'account-a')).location, 'file');
      fx.backend.failUnclaimedWrites = false;
      await fx.slots.writeSlot('account-a', credential('two'), { cause: 'stash-adopt', evidence: 'lineage' });
      await fx.slots.writeSlot('account-a', credential('three'), { cause: 'post', evidence: 'post' });
      assert.deepEqual(await fx.slots.discardUnclaimed(STASH, 'account-a'), { proof: 'spent' });
      assert.equal(existsSync(join(fx.stashDir, `${STASH}.json`)), false);
      assert.equal(await fx.rowExists(), false);
    }));

    it('keeps both copies when the file copy holds a token it cannot prove obsolete', () => withFixture(storage, async (fx) => {
      await fx.slots.stashUnclaimed(STASH, credential('two'), await fx.head(), 'account-a');
      await fx.slots.writeSlot('account-a', credential('two'), { cause: 'stash-adopt', evidence: 'lineage' });
      await fx.slots.writeSlot('account-a', credential('three'), { cause: 'post', evidence: 'post' });
      mkdirSync(fx.stashDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(fx.stashDir, `${STASH}.json`), JSON.stringify({ credential: credential('stranger'), consumedFp: 'sha256:an-older-token', accountId: 'account-a' }), { mode: 0o600 });
      await assertKept(fx, /cannot prove/);
      assert.equal(existsSync(join(fx.stashDir, `${STASH}.json`)), true);
    }));

    it('keeps the stash when one copy is unreadable', () => withFixture(storage, async (fx) => {
      await fx.slots.stashUnclaimed(STASH, credential('two'), await fx.head(), 'account-a');
      await fx.slots.writeSlot('account-a', credential('two'), { cause: 'stash-adopt', evidence: 'lineage' });
      await fx.slots.writeSlot('account-a', credential('three'), { cause: 'post', evidence: 'post' });
      mkdirSync(fx.stashDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(fx.stashDir, `${STASH}.json`), 'not json', { mode: 0o600 });
      await assertKept(fx, /unclaimed credential unavailable/);
    }));

    it('deletes the body before the index row, and a rerun finishes after a failed body delete', () => withFixture(storage, async (fx) => {
      await fx.slots.stashUnclaimed(STASH, credential('two'), await fx.head(), 'account-a');
      await fx.slots.writeSlot('account-a', credential('two'), { cause: 'stash-adopt', evidence: 'lineage' });
      await fx.slots.writeSlot('account-a', credential('three'), { cause: 'post', evidence: 'post' });
      fx.backend.failUnclaimedDeletes = true;
      await assert.rejects(fx.slots.discardUnclaimed(STASH, 'account-a'), /unable to remove unclaimed credential/);
      assert.equal(await fx.bodyExists(), true);
      assert.equal(await fx.rowExists(), true);
      fx.backend.failUnclaimedDeletes = false;
      assert.deepEqual(await fx.slots.discardUnclaimed(STASH, 'account-a'), { proof: 'spent' });
      assert.equal(await fx.rowExists(), false);
      assert.equal(fx.audits().length, 1, 'a rerun records the discard once');
    }));

    it('finishes a discard that stopped between the body delete and the index delete, which doctor still names', () => withFixture(storage, async (fx) => {
      await fx.slots.stashUnclaimed(STASH, credential('two'), await fx.head(), 'account-a');
      await fx.slots.writeSlot('account-a', credential('two'), { cause: 'stash-adopt', evidence: 'lineage' });
      await fx.slots.writeSlot('account-a', credential('three'), { cause: 'post', evidence: 'post' });
      await fx.backend.inner.delete(ITEM, 'qlb');
      const before = await claudeUnclaimedCheck(fx.stashDir, 'cutover', 100 * DAY, new Map(), new Map([['account-a', await fx.head()]]));
      assert.equal(before.level, 'INFO');
      assert.match(before.message, new RegExp(`qlb claude discard-unclaimed <stash> <slot> .*: ${STASH} account-a$`));
      assert.deepEqual(await fx.slots.discardUnclaimed(STASH, 'account-a'), { proof: 'body-gone' });
      assert.equal(await fx.rowExists(), false);
    }));

    it('refuses a body-less row while its writer may still be writing it', () => withFixture(storage, async (fx) => {
      await recordStash(fx.stashDir, { provider: 'anthropic', accountId: 'account-a', stashId: STASH, consumedFp: 'sha256:an-older-token', location: 'keychain', createdAt: 1_000, pending: process.pid });
      await assert.rejects(fx.slots.discardUnclaimed(STASH, 'account-a'), /still being written/);
      assert.equal(await fx.rowExists(), true);
    }));
  });
}

function withDb<T>(dbPath: string, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbPath);
  try {
    return run(db);
  } finally {
    db.close();
  }
}

function marksSince(dbPath: string): string | null {
  return withDb(dbPath, (db) => (db.prepare('SELECT value FROM config WHERE key = ?').get(MARKS_SINCE) as { value: string } | undefined)?.value ?? null);
}

function setMarksSince(dbPath: string, value: string | null): void {
  withDb(dbPath, (db) => {
    db.prepare('DELETE FROM config WHERE key = ?').run(MARKS_SINCE);
    if (value !== null) db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(MARKS_SINCE, value);
  });
}

function lastLineageId(dbPath: string): number {
  return withDb(dbPath, (db) => (db.prepare('SELECT max(id) AS id FROM lineage_log').get() as { id: number }).id);
}

/** A store last written by a build that never marked a Keychain-ahead head, opened by this build. */
function upgradeInPlace(dbPath: string): void {
  setMarksSince(dbPath, null);
  openStore(dbPath).close();
}

describe('exchange rows written before Keychain-ahead marking (H7)', () => {
  it('refuses a token whose only exchange row predates the marker, and accepts one recorded after it', () => withFixture('SQLite', async (fx) => {
    await fx.slots.stashUnclaimed(STASH, credential('one'), 'sha256:an-older-token', 'account-a');
    await fx.slots.writeSlot('account-a', credential('two'), { cause: 'post', evidence: 'post' });
    upgradeInPlace(fx.dbPath);
    await assertKept(fx, /cannot prove/);

    const later = '2026-10-02T00-00-00Z';
    await fx.slots.stashUnclaimed(later, credential('two'), 'sha256:an-older-token', 'account-a');
    await fx.slots.writeSlot('account-a', credential('three'), { cause: 'post', evidence: 'post' });
    assert.deepEqual(await fx.slots.discardUnclaimed(later, 'account-a'), { proof: 'spent' });
  }));

  const keptAdvice = 'qlb claude discard-unclaimed <stash> <slot> deletes one only if QLB can prove it obsolete';
  const oldStashHistories: Array<[string, (fx: Fixture) => Promise<void>]> = [
    ['adopted and refreshed onward before the marker', async (fx) => {
      await fx.slots.stashUnclaimed(STASH, credential('two'), await fx.head(), 'account-a');
      await fx.slots.writeSlot('account-a', credential('two'), { cause: 'stash-adopt', evidence: 'lineage' });
      await fx.slots.writeSlot('account-a', credential('three'), { cause: 'post', evidence: 'post' });
      upgradeInPlace(fx.dbPath);
    }],
    ['refreshed onward before the marker without adoption', async (fx) => {
      await fx.slots.stashUnclaimed(STASH, credential('one'), 'sha256:an-older-token', 'account-a');
      await fx.slots.writeSlot('account-a', credential('two'), { cause: 'post', evidence: 'post' });
      upgradeInPlace(fx.dbPath);
    }],
    ['replaced by a new login', async (fx) => {
      await fx.slots.stashUnclaimed(STASH, credential('one'), 'sha256:an-older-token', 'account-a');
      await fx.slots.writeSlot('account-a', credential('relogin'), { cause: 'replace', evidence: 'identity' });
    }],
    ['tagged by a switch for a live slot', async (fx) => {
      await fx.slots.stashUnclaimed(STASH, credential('unused'), undefined, 'account-a');
    }],
  ];
  for (const [history, build] of oldStashHistories) {
    it(`does not tell the owner to discard an old stash QLB refuses to discard (${history}, SAN-400)`, () => withFixture('SQLite', async (fx) => {
      await build(fx);
      await assertKept(fx, /nothing was deleted/);
      assert.deepEqual(await claudeUnclaimedCheck(fx.stashDir, 'cutover', 100 * DAY, new Map(), new Map([['account-a', await fx.head()]])), {
        name: 'claude:unclaimed', level: 'INFO',
        message: `1 unclaimed Claude stash(es) older than 30 days kept, no action needed (${keptAdvice}): ${STASH} account-a`,
      });
    }));
  }

  it('records the marker once, on the first store open by this build, and never moves it', () => withFixture('SQLite', async (fx) => {
    assert.equal(marksSince(fx.dbPath), '1', 'a new store marks every lineage row');
    await fx.slots.writeSlot('account-a', credential('two'), { cause: 'post', evidence: 'post' });
    openStore(fx.dbPath).close();
    assert.equal(marksSince(fx.dbPath), '1');

    upgradeInPlace(fx.dbPath);
    const since = String(lastLineageId(fx.dbPath) + 1);
    assert.equal(marksSince(fx.dbPath), since);
    await fx.slots.writeSlot('account-a', credential('three'), { cause: 'post', evidence: 'post' });
    openStore(fx.dbPath).close();
    assert.equal(marksSince(fx.dbPath), since);
  }));

  it('counts no exchange row as spent while the marker is missing or unreadable', () => withFixture('SQLite', async (fx) => {
    await fx.slots.stashUnclaimed(STASH, credential('one'), 'sha256:an-older-token', 'account-a');
    await fx.slots.writeSlot('account-a', credential('two'), { cause: 'post', evidence: 'post' });
    for (const value of [null, '', 'not-a-row', '0', '-1', '1.5', '1e3']) {
      setMarksSince(fx.dbPath, value);
      await assertKept(fx, /cannot prove/);
    }
    setMarksSince(fx.dbPath, '1');
    assert.deepEqual(await fx.slots.discardUnclaimed(STASH, 'account-a'), { proof: 'spent' });
  }));
});

describe('discard against adoption (H7)', () => {
  for (const order of ['adopt first', 'discard first'] as const) {
    it(`never loses a successor when adoption in another connection races a discard (${order})`, () => withFixture('SQLite', async (fx) => {
      await fx.slots.stashUnclaimed(STASH, credential('two'), await fx.head(), 'account-a');
      const adopter = fx.newSlots();
      const discardFirst = order === 'discard first' ? fx.slots.discardUnclaimed(STASH, 'account-a') : null;
      const adopting = adopter.adoptStashedSuccessor('account-a');
      const discarding = discardFirst ?? fx.slots.discardUnclaimed(STASH, 'account-a');
      const [adopted, discarded] = await Promise.allSettled([adopting, discarding]);
      assert.equal(adopted.status, 'fulfilled');
      assert.equal((await fx.slots.readSlot('account-a', { fresh: true })).credential, credential('two'));
      if (discarded.status === 'fulfilled') assert.ok(['held', 'body-gone'].includes(discarded.value.proof), discarded.value.proof);
    }));
  }

  it('rolls back the whole slot write when its Keychain-ahead mark cannot be written', () => withFixture('SQLite', async (fx) => {
    await replaceDiedBeforeCommit(fx, credential('relogin'));
    fx.repository.markLineage = () => { throw new Error('fixture mark write failed'); };
    await assert.rejects(fx.slots.writeSlot('account-a', sameRefresh('kept', 'relogin'), { cause: 'post', evidence: 'post' }), /fixture mark write failed/);
    assert.equal(await fx.backend.inner.get(SLOT_ITEM, 'qlb'), credential('relogin'));
    assert.equal(await fx.backend.inner.get(PREV_ITEM, 'qlb'), credential('one'));
    assert.equal(fx.newSlots().getSlot('account-a')?.fingerprint, fx.fp('one'));
    const db = new DatabaseSync(fx.dbPath);
    try {
      assert.equal((db.prepare(`SELECT count(*) AS n FROM lineage_log WHERE cause IN ('post', 'keychain-ahead')`).get() as { n: number }).n, 0);
    } finally {
      db.close();
    }
  }));

  it('discards a stash left behind by its own adoption as a copy of the slot token', () => withFixture('SQLite', async (fx) => {
    await fx.slots.stashUnclaimed(STASH, credential('two'), await fx.head(), 'account-a');
    fx.backend.failUnclaimedDeletes = true;
    assert.equal((await fx.newSlots().adoptStashedSuccessor('account-a'))?.credential, credential('two'));
    fx.backend.failUnclaimedDeletes = false;
    assert.equal(await fx.bodyExists(), true);
    assert.deepEqual(await fx.slots.discardUnclaimed(STASH, 'account-a'), { proof: 'held' });
  }));
});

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

describe('qlb claude discard-unclaimed command (H7)', () => {
  it('rejects malformed arguments without touching anything', async () => {
    for (const args of [[], [STASH], [STASH, 'account-a', 'extra'], ['../escape', 'account-a'], [STASH, 'a/b'], [STASH, 'a:prev']]) {
      const output: string[] = [];
      assert.equal(await runClaudeDiscardUnclaimedCommand(args, context(output), {
        discard: async () => { throw new Error('must not run'); },
      }), 2, args.join(' '));
      assert.deepEqual(output, ['ERR:qlb claude discard-unclaimed: expected <stash> <slot>']);
    }
  });

  it('reports the proof on success and the reason on refusal', async () => {
    const output: string[] = [];
    assert.equal(await runClaudeDiscardUnclaimedCommand([STASH, 'account-a'], context(output), {
      discard: async () => ({ proof: 'spent' }),
    }), 0);
    assert.equal(await runClaudeDiscardUnclaimedCommand([STASH, 'account-a'], context(output), {
      discard: async () => { throw new Error('unclaimed stash may be the live successor of this slot; use qlb claude restore-unclaimed'); },
    }), 3);
    assert.deepEqual(output, [
      `discarded unclaimed Claude stash ${STASH}: its refresh token was already sent`,
      'ERR:qlb claude discard-unclaimed: unclaimed stash may be the live successor of this slot; use qlb claude restore-unclaimed',
    ]);
  });

  it('exits 1 with the rerun step when the switch lock is lost after the discard proof was written', async () => {
    const output: string[] = [];
    assert.equal(await runClaudeDiscardUnclaimedCommand([STASH, 'account-a'], context(output), {
      discard: async () => { throw new ClaudeSwitchLockLost(undefined, true); },
    }), 1);
    assert.match(output.join('\n'), /^ERR:qlb claude discard-unclaimed: .*switch lock.* Run the same command again to finish the discard\.$/);
  });
});

describe('discard-unclaimed under a credential pin refusal', () => {
  it('surfaces the refusal from the stash read instead of reading the body as unreadable', () => withFixture('memory', async (fx) => {
    await fx.slots.stashUnclaimed(STASH, credential('two'), await fx.head(), 'account-a');
    fx.backend.refuseUnclaimedReads = true;
    await assertKept(fx, /credential-backend-unpinned: fixture$/);
    await assert.rejects(fx.slots.discardUnclaimed(STASH, 'account-a'), CredentialPinRefused);
  }));
});

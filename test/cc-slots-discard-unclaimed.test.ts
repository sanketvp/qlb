import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { ClaudeSlots, InMemoryClaudeSlotRepository, SqliteClaudeSlotRepository, type ClaudeSlotBackend } from '../src/cc-slots';
import { claudeUnclaimedCheck } from '../src/checks/claude-unclaimed';
import { runClaudeDiscardUnclaimedCommand } from '../src/commands/claude-discard-unclaimed';
import { MockKeychain } from '../src/keychain';
import { beginCutover } from '../src/lifecycle';
import { openStore } from '../src/store';
import { listStashes } from '../src/unclaimed-index';
import type { CommandContext } from '../src/registry';
import { credential as buildCredential } from '../test-support/claude-fixtures';

const credential = (tag: string): string => buildCredential(tag, { expiresAt: 1_000 });
const sameRefresh = (tag: string, refreshOf: string): string => buildCredential(tag, { refreshToken: `refresh-${refreshOf}`, expiresAt: 5_000 });
const STASH = '2026-10-01T00-00-00Z';
const ITEM = `qlb:anthropic:unclaimed:${STASH}`;
const DAY = 24 * 60 * 60 * 1_000;

class FlakyBackend implements ClaudeSlotBackend {
  readonly kind = 'test-memory' as const;
  readonly inner = new MockKeychain();
  failUnclaimedWrites = false;
  failUnclaimedDeletes = false;
  get(service: string, account: string): Promise<string> { return this.inner.get(service, account); }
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
      await assertKept(fx, /working login.*restore-unclaimed/);
    }));

    it('refuses a stash that belongs to another account', () => withFixture(storage, async (fx) => {
      await fx.slots.stashUnclaimed(STASH, credential('one'), 'sha256:an-older-token', 'account-b');
      await assertKept(fx, /different account/);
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
      writeFileSync(join(fx.stashDir, `${STASH}.json`), JSON.stringify({ credential: credential('stranger'), accountId: 'account-a' }), { mode: 0o600 });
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
      assert.equal(before.level, 'WARN');
      assert.match(before.message, new RegExp(`qlb claude discard-unclaimed ${STASH} account-a`));
      assert.deepEqual(await fx.slots.discardUnclaimed(STASH, 'account-a'), { proof: 'body-gone' });
      assert.equal(await fx.rowExists(), false);
    }));
  });
}

describe('discard against adoption (H7)', () => {
  it('never discards a successor that an adoption in another connection may take', () => withFixture('SQLite', async (fx) => {
    await fx.slots.stashUnclaimed(STASH, credential('two'), await fx.head(), 'account-a');
    const adopter = fx.newSlots();
    const [adopted, discarded] = await Promise.allSettled([
      adopter.adoptStashedSuccessor('account-a'),
      fx.slots.discardUnclaimed(STASH, 'account-a'),
    ]);
    assert.equal(discarded.status, 'rejected');
    assert.equal(adopted.status, 'fulfilled');
    assert.equal((await fx.slots.readSlot('account-a', { fresh: true })).credential, credential('two'));
    assert.deepEqual(fx.audits(), []);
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
});

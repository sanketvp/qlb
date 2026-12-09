import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import {
  CODEX_SWITCH_LOCK_STALE_MS,
  codexLockPaths,
  consumeCodexSlot,
  sendCodexRefresh,
  withCodexConsumeThenSwitchLocks,
  withCodexSwitchLock,
} from '../src/codex-consume';
import { ClaudeCodeLockTimeout } from '../src/cc-locks';
import { consumeUnderCodexLocks, runCodexRefreshCommand } from '../src/commands/codex-refresh';
import { codexFingerprint, type CodexAuthDocument } from '../src/codex-auth';
import { codexRecoveryFenceState } from '../src/codex-switch';
import { writeCodexSwitchJournal, type CodexSwitchJournal } from '../src/codex-switch-journal';
import type { CodexProcess } from '../src/codex-sessions';
import { CodexSlots, importActiveCodexSlot } from '../src/codex-slots';
import { MockKeychain, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService, type KeychainBackend } from '../src/keychain';
import { openStore } from '../src/store';
import { listStashes } from '../src/unclaimed-index';
import { assertReopened, flowBackend } from '../test-support/flow-backend';

function jwt(payload: Record<string, unknown>): string {
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;
}

function document(refresh = 'refresh-a', access = 'access-a'): CodexAuthDocument {
  return {
    tokens: {
      id_token: jwt({ 'https://api.openai.com/auth': { chatgpt_user_id: 'user-a', chatgpt_account_id: 'account-a' } }),
      access_token: jwt({ exp: 2_000_000_000, sub: access }),
      refresh_token: refresh,
      account_id: 'account-a',
    },
    last_refresh: '2026-10-24T12:00:00.000Z',
  };
}

function slots(initial: CodexAuthDocument) {
  let current = initial;
  const writes: CodexAuthDocument[] = [];
  return {
    slots: {
      readSlot: () => ({ document: current, fingerprint: codexFingerprint(current) }),
      writeSlot: (_accountId: string, next: CodexAuthDocument) => { current = next; writes.push(next); },
      stashUnclaimed: () => 'fixture-stash',
    },
    writes,
    current: () => current,
  };
}

const holder: CodexProcess = { pid: 741, lstart: 'Sat Oct 24 12:00:00 2026', host: 'codex' };

function recoveryJournal(overrides: Partial<CodexSwitchJournal> = {}): CodexSwitchJournal {
  return {
    v: 2, attemptId: 'recovery-attempt', from: 'user-a:account-a', to: 'user-b:account-b',
    target: { identity: { chatgpt_user_id: 'user-b', account_id: 'account-b' }, fingerprint: 'fixture-target' },
    adoptingTarget: [], trigger: 'manual', decision: null, openSessions: [],
    outgoing: { sha256: 'sha256-file:fixture', inode: 1 }, publishedAt: 1, owner: { pid: 1, lstart: 'fixture', state: 'released' },
    ...overrides,
  };
}

const ownerToken = /^\.qlb-owner-\d+-[0-9a-f]+$/;

function managedFixture(initial: CodexAuthDocument = document('refresh-a', 'access-a'), keychain: KeychainBackend = new MockKeychain()) {
  const home = mkdtempSync(join(tmpdir(), 'qlb-codex-consume-'));
  const store = openStore(join(home, 'qlb.db'));
  const plan = importActiveCodexSlot(initial, { store, keychain, now: () => 1 });
  return {
    home, store, keychain, plan, initial,
    slots: new CodexSlots({ keychain, stashDir: join(home, 'unclaimed'), now: () => 1 }),
  };
}

describe('Codex consume lock helpers — C6-2', () => {
  it('codexLockPaths encodes the slot id and matches the codex refresh lock paths', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-codex-lock-paths-'));
    const dbPath = join(home, 'state', 'qlb.db');
    const accountId = 'user:a/account';
    const paths = codexLockPaths(dbPath, accountId);
    try {
      assert.deepEqual(paths, {
        consume: join(dirname(dbPath), 'locks', 'consume-openai-codex-user%3Aa%2Faccount.lock'),
        switch: join(dirname(dbPath), 'locks', 'switch-openai-codex.lock'),
      });
      await withCodexConsumeThenSwitchLocks(dbPath, accountId, async () => {
        assert.equal(existsSync(paths.consume), true);
        assert.equal(existsSync(paths.switch), true);
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('codex refresh takes consume then switch with owner tokens (lock-order spy)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-codex-lock-order-'));
    const dbPath = join(home, 'qlb.db');
    const paths = codexLockPaths(dbPath, 'user:account');
    const fsPromises = require('node:fs/promises') as Record<string, (...args: any[]) => Promise<any>>;
    const originalMkdir = fsPromises.mkdir;
    const acquired: string[] = [];
    try {
      fsPromises.mkdir = async (...args: any[]) => {
        if (args[0] === paths.consume || args[0] === paths.switch) acquired.push(args[0]);
        return originalMkdir(...args);
      };
      await withCodexConsumeThenSwitchLocks(dbPath, 'user:account', async () => {
        assert.ok(readdirSync(paths.consume).some((entry) => ownerToken.test(entry)));
        assert.ok(readdirSync(paths.switch).some((entry) => ownerToken.test(entry)));
      });
      assert.deepEqual(acquired, [paths.consume, paths.switch]);
    } finally {
      fsPromises.mkdir = originalMkdir;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('withCodexConsumeThenSwitchLocks honours options.timeoutMs on both locks and defaults to 10 s', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-codex-lock-timeout-'));
    const dbPath = join(home, 'qlb.db');
    const paths = codexLockPaths(dbPath, 'user:account');
    try {
      for (const lockPath of [paths.consume, paths.switch]) {
        mkdirSync(lockPath, { recursive: true });
        await assert.rejects(
          withCodexConsumeThenSwitchLocks(dbPath, 'user:account', async () => assert.fail('must not acquire a held lock'), { timeoutMs: 20 }),
          ClaudeCodeLockTimeout,
        );
        rmSync(lockPath, { recursive: true, force: true });
      }
      await withCodexConsumeThenSwitchLocks(dbPath, 'user:account', async () => {});
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('a switch lock younger than five minutes is not taken over', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-codex-lock-stale-'));
    const dbPath = join(home, 'qlb.db');
    const { switch: lock } = codexLockPaths(dbPath, 'user:account');
    try {
      mkdirSync(lock, { recursive: true });
      const fourMinutesAgo = new Date(Date.now() - 4 * 60_000);
      utimesSync(lock, fourMinutesAgo, fourMinutesAgo);
      await assert.rejects(
        withCodexSwitchLock(dbPath, async () => assert.fail('a young lock must not be acquired'), { timeoutMs: 20 }),
        ClaudeCodeLockTimeout,
      );
      assert.equal(existsSync(lock), true);

      const sixMinutesAgo = new Date(Date.now() - CODEX_SWITCH_LOCK_STALE_MS - 60_000);
      utimesSync(lock, sixMinutesAgo, sixMinutesAgo);
      await withCodexSwitchLock(dbPath, async () => {
        assert.ok(readdirSync(lock).some((entry) => ownerToken.test(entry)));
      }, { timeoutMs: 1_000 });
      assert.equal(existsSync(lock), false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("releasing a lock that was taken over leaves the new owner's lock directory", async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-codex-lock-release-'));
    const dbPath = join(home, 'qlb.db');
    const { switch: lock } = codexLockPaths(dbPath, 'user:account');
    const replacementToken = '.qlb-owner-999-deadbeef';
    try {
      await assert.rejects(withCodexSwitchLock(dbPath, async () => {
        rmSync(lock, { recursive: true, force: true });
        mkdirSync(lock);
        writeFileSync(join(lock, replacementToken), '', { flag: 'wx', mode: 0o600 });
      }), /Lock ownership was lost/);
      assert.equal(existsSync(lock), true);
      assert.deepEqual(readdirSync(lock), [replacementToken]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('Codex consume gate — AC34', () => {
  it('does not POST when an S12 holder may renew the inactive slot', async () => {
    const fixture = slots(document());
    let posts = 0;

    const result = await consumeCodexSlot({
      accountId: 'user-a:account-a',
      snapshot: fixture.current(),
      trigger: 'scheduled',
      slots: fixture.slots,
      holders: async () => [holder],
      transport: async () => { posts += 1; return { status: 200, body: '{}' }; },
      now: () => Date.parse('2026-10-24T12:01:00.000Z'),
    });

    assert.deepEqual(result, { status: 'held', holders: [741] });
    assert.equal(posts, 0);
    assert.equal(fixture.writes.length, 0);
  });

  it('serializes concurrent inactive consumers so one POST produces the winner', async () => {
    const fixture = slots(document());
    let posts = 0;
    let release!: () => void;
    const sent = new Promise<void>((resolve) => { release = resolve; });
    const input = () => consumeCodexSlot({
      accountId: 'user-a:account-a',
      snapshot: document(),
      trigger: 'scheduled',
      slots: fixture.slots,
      holders: async () => [],
      transport: async () => {
        posts += 1;
        await sent;
        return { status: 200, body: JSON.stringify({ refresh_token: 'refresh-b', access_token: jwt({ exp: 2_000_000_000, sub: 'access-b' }) }) };
      },
      now: () => Date.parse('2026-10-24T12:01:00.000Z'),
    });

    const first = input();
    const second = input();
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      assert.equal(posts, 1);
    } finally {
      release();
    }
    assert.equal((await first).status, 'refreshed');
    assert.equal((await second).status, 'fresh');
    assert.equal(posts, 1);
  });

  it('uses forced refresh_reason, persists its successor first, and records post lineage', async () => {
    const fixture = slots(document());
    const events: string[] = [];
    let body = '';

    const result = await consumeCodexSlot({
      accountId: 'user-a:account-a',
      snapshot: fixture.current(),
      trigger: 'force',
      force: true,
      slots: fixture.slots,
      holders: async () => [],
      transport: async (request) => {
        body = request.body ?? '';
        return { status: 200, body: JSON.stringify({ refresh_token: 'refresh-b', access_token: 'access-b' }) };
      },
      record: (event) => events.push(event.kind),
      now: () => Date.parse('2026-10-24T12:01:00.000Z'),
    });

    assert.equal(result.status, 'refreshed');
    assert.equal(JSON.parse(body).refresh_reason, 'forced');
    assert.equal(fixture.writes.length, 1);
    assert.deepEqual(events, ['post']);
  });

  it('uses N8 to return a peer successor without POSTing it again', async () => {
    const fixture = slots(document('refresh-b', 'access-b'));
    let posts = 0;

    const result = await consumeCodexSlot({
      accountId: 'user-a:account-a',
      snapshot: document('refresh-a', 'access-a'),
      trigger: 'scheduled',
      slots: fixture.slots,
      holders: async () => [],
      transport: async () => { posts += 1; return { status: 200, body: '{}' }; },
      now: () => Date.parse('2026-10-24T12:01:00.000Z'),
    });

    assert.equal(result.status, 'fresh');
    assert.equal(posts, 0);
  });

  it('returns a typed unpersisted-successor outcome when every post-POST persistence path fails', async () => {
    const fixture = slots(document());
    fixture.slots.writeSlot = () => { throw new Error('fixture keychain unavailable'); };
    (fixture.slots as unknown as { stashUnclaimed: () => never }).stashUnclaimed = () => { throw new Error('fixture stash unavailable'); };

    const result = await consumeCodexSlot({
      accountId: 'user-a:account-a', snapshot: fixture.current(), trigger: 'force', force: true,
      slots: fixture.slots, holders: async () => [], now: () => 1,
      transport: async () => ({ status: 200, body: JSON.stringify({ refresh_token: 'refresh-b', access_token: 'access-b' }) }),
    });

    assert.equal(result.status, 'successor-unpersisted');
    assert.equal(result.successorFailure?.kind, 'successor-unpersisted');
  });

  it('adopts a matching stashed successor before it can POST the spent predecessor', async () => {
    const fixture = slots(document());
    let posts = 0;
    const successor = document('refresh-b', 'access-b');
    const findStashedSuccessor = async () => ({ stashId: 'fixture-stash', document: successor, consumedFp: codexFingerprint(document()) });

    const result = await consumeCodexSlot({
      accountId: 'user-a:account-a', snapshot: fixture.current(), trigger: 'scheduled',
      slots: { ...fixture.slots, findStashedSuccessor }, holders: async () => [], now: () => 1,
      transport: async () => { posts += 1; return { status: 500, body: '{}' }; },
    });

    assert.equal(result.status, 'fresh');
    assert.equal(posts, 0);
  });

  it('treats a C9 reuse response as dead evidence even while a holder exists', async () => {
    const fixture = slots(document());
    const result = await consumeCodexSlot({
      accountId: 'user-a:account-a', snapshot: fixture.current(), trigger: 'force', force: true, allowHeld: true,
      slots: fixture.slots, holders: async () => [holder], now: () => 1,
      transport: async () => ({ status: 400, body: JSON.stringify({ error: 'refresh_token_reused' }) }),
    });
    assert.equal(result.status, 'dead');
  });

  it('repairs a Keychain successor that descends from the recorded row before its next POST', async () => {
    const h = managedFixture();
    try {
      const successor = document('refresh-b', 'access-b');
      h.slots.writeSlot(h.plan.slotId, successor, h.initial);
      let posts = 0;
      const result = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: successor, trigger: 'force', force: true,
        slots: h.slots, store: h.store, holders: async () => [], now: () => 2,
        transport: async () => {
          posts += 1;
          return { status: 200, body: JSON.stringify({ refresh_token: 'refresh-c', access_token: 'access-c' }) };
        },
      });
      assert.equal(result.status, 'refreshed');
      assert.equal(posts, 1);
      const db = new DatabaseSync(h.store.dbPath, { readOnly: true });
      try {
        const row = db.prepare('SELECT fingerprint FROM codex_slots WHERE account_id = ?').get(h.plan.slotId) as { fingerprint: string };
        assert.equal(row.fingerprint, codexFingerprint(h.slots.readSlot(h.plan.slotId, { fresh: true }).document));
      } finally { db.close(); }
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('keeps an adoption stash when its metadata CAS cannot commit', async () => {
    const h = managedFixture();
    try {
      const successor = document('refresh-b', 'access-b');
      await h.slots.stashUnclaimedDurably('adoption-stash', successor, codexFingerprint(h.initial), h.plan.slotId);
      (h.store as unknown as { db: DatabaseSync }).db.exec(`CREATE TRIGGER reject_adoption
        BEFORE UPDATE OF fingerprint ON codex_slots WHEN NEW.fingerprint = '${codexFingerprint(successor)}'
        BEGIN SELECT RAISE(FAIL, 'fixture metadata failure'); END;`);
      const result = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'scheduled', slots: h.slots, store: h.store,
        holders: async () => [], now: () => 2,
        transport: async () => { throw new Error('must not POST while adoption is unresolved'); },
      });
      assert.equal(result.status, 'stashed');
      assert.equal((await listStashes(join(h.home, 'unclaimed'), 'openai-codex', h.plan.slotId)).length, 1);
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('reports an adopted stash it could not remove, keeps it listed, and does not adopt it again after the refresh token rotates', async () => {
    const h = managedFixture();
    const warnings: string[] = [];
    const warn = console.warn;
    try {
      const stashDir = join(h.home, 'unclaimed');
      const successor = document('refresh-b', 'access-b');
      await h.slots.stashUnclaimedDurably('adoption-stash', successor, codexFingerprint(h.initial), h.plan.slotId);
      const deleteSync = h.keychain.deleteSync.bind(h.keychain);
      h.keychain.deleteSync = () => { throw new Error('keychain delete failed: transient'); };
      console.warn = (message: string) => { warnings.push(message); };

      const adopted = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'scheduled', slots: h.slots, store: h.store,
        holders: async () => [], now: () => 2,
        transport: async () => { throw new Error('must adopt the stashed successor before POSTing'); },
      });

      assert.deepEqual({ status: adopted.status, stashId: adopted.stashId }, { status: 'fresh', stashId: 'adoption-stash' });
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /adoption-stash/);
      assert.deepEqual((await listStashes(stashDir, 'openai-codex', h.plan.slotId)).map((entry) => entry.stashId), ['adoption-stash']);

      h.keychain.deleteSync = deleteSync;
      let posts = 0;
      const next = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: successor, trigger: 'force', force: true, slots: h.slots, store: h.store,
        holders: async () => [], now: () => 3,
        transport: async (request) => {
          posts += 1;
          assert.match(String(request.body), /refresh-b/);
          return { status: 200, body: JSON.stringify({ refresh_token: 'refresh-c', access_token: 'access-c' }) };
        },
      });

      assert.equal(next.status, 'refreshed');
      assert.equal(posts, 1);
      assert.equal(h.slots.readSlot(h.plan.slotId, { fresh: true }).document.tokens.refresh_token, 'refresh-c');
      assert.deepEqual((await listStashes(stashDir, 'openai-codex', h.plan.slotId)).map((entry) => entry.stashId), ['adoption-stash']);
    } finally {
      console.warn = warn;
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('a same-fingerprint successor stash is adopted once, then a POST is sent', async () => {
    const h = managedFixture();
    // Real clocks: the stashed successor's last_refresh (its issue time) is after the slot's.
    const at = (minute: number) => Date.parse('2026-10-25T00:00:00.000Z') + minute * 60_000;
    const warnings: string[] = [];
    const warn = console.warn;
    try {
      let dbPath = h.store.dbPath;
      const store = { get dbPath(): string { return dbPath; } };
      const stashed = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'force', force: true, slots: h.slots, store,
        holders: async () => [], now: () => at(2),
        transport: async () => {
          dbPath = join(h.home, 'missing', 'qlb.db');
          return { status: 200, body: JSON.stringify({ access_token: document('refresh-a', 'access-2').tokens.access_token }) };
        },
      });
      dbPath = h.store.dbPath;
      assert.equal(stashed.status, 'stashed');
      h.keychain.deleteSync = () => { throw new Error('keychain delete failed: persistent'); };
      console.warn = (message: string) => { warnings.push(message); };

      let posts = 0;
      const statuses: string[] = [];
      for (const now of [at(3), at(4)]) {
        const result = await consumeCodexSlot({
          accountId: h.plan.slotId, snapshot: h.slots.readSlot(h.plan.slotId, { fresh: true }).document, trigger: 'force', force: true,
          slots: h.slots, store: h.store, holders: async () => [], now: () => now,
          transport: async () => {
            posts += 1;
            return { status: 200, body: JSON.stringify({ refresh_token: 'refresh-c', access_token: document('refresh-c', 'access-3').tokens.access_token }) };
          },
        });
        statuses.push(result.status);
      }

      assert.deepEqual(statuses, ['fresh', 'refreshed']);
      assert.equal(posts, 1);
      assert.equal(h.slots.readSlot(h.plan.slotId, { fresh: true }).document.tokens.refresh_token, 'refresh-c');
      assert.equal((await listStashes(join(h.home, 'unclaimed'), 'openai-codex', h.plan.slotId)).length, 1);
    } finally {
      console.warn = warn;
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('refuses an unrelated Keychain/metadata split without POSTing', async () => {
    const h = managedFixture();
    try {
      h.slots.writeSlot(h.plan.slotId, document('refresh-foreign', 'access-foreign'), document('refresh-unrelated', 'access-unrelated'));
      let posts = 0;
      const result = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'force', force: true,
        slots: h.slots, store: h.store, holders: async () => [], now: () => 2,
        transport: async () => { posts += 1; return { status: 500, body: '{}' }; },
      });
      assert.equal(result.status, 'slot-split');
      assert.equal(posts, 0);
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('adopts a stashed successor after one metadata failure, then refreshes again without wedging', async () => {
    const h = managedFixture();
    try {
      (h.store as unknown as { db: DatabaseSync }).db.exec(`CREATE TRIGGER reject_post_once
        BEFORE UPDATE OF fingerprint ON codex_slots WHEN NEW.fingerprint != OLD.fingerprint
        BEGIN SELECT RAISE(FAIL, 'fixture metadata failure'); END;`);
      let posts = 0;
      const refresh = async () => consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.slots.readSlot(h.plan.slotId, { fresh: true }).document,
        trigger: 'force', force: true, slots: h.slots, store: h.store, holders: async () => [], now: () => 2,
        transport: async () => {
          posts += 1;
          return { status: 200, body: JSON.stringify({ refresh_token: `refresh-${String.fromCharCode(97 + posts)}`, access_token: `access-${posts}` }) };
        },
      });
      assert.equal((await refresh()).status, 'stashed');
      (h.store as unknown as { db: DatabaseSync }).db.exec('DROP TRIGGER reject_post_once');
      assert.equal((await refresh()).status, 'fresh');
      assert.equal((await refresh()).status, 'refreshed');
      assert.equal(posts, 2);
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('stashes a successor when opening the transition database fails after its POST, then adopts it', async (t) => {
    const flow = flowBackend();
    const h = managedFixture(undefined, flow.backend);
    try {
      let dbPath = h.store.dbPath;
      const store = { get dbPath(): string { return dbPath; } };
      let posts = 0;
      const result = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'force', force: true,
        slots: h.slots, store, holders: async () => [], now: () => 2,
        transport: async () => {
          posts += 1;
          dbPath = join(h.home, 'missing', 'qlb.db');
          return { status: 200, body: JSON.stringify({ refresh_token: 'refresh-b', access_token: 'access-b' }) };
        },
      });
      assert.equal(result.status, 'stashed');
      assert.equal(posts, 1);
      assert.equal((await listStashes(join(h.home, 'unclaimed'), 'openai-codex', h.plan.slotId)).length, 1);

      dbPath = h.store.dbPath;
      const adopted = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'scheduled',
        slots: h.slots, store, holders: async () => [], now: () => 3,
        transport: async () => { assert.fail('must adopt the stashed successor before POSTing'); },
      });
      assert.equal(adopted.status, 'fresh');
      assert.equal(codexFingerprint(h.slots.readSlot(h.plan.slotId, { fresh: true }).document), codexFingerprint(document('refresh-b', 'access-b')));
      assert.equal((await listStashes(join(h.home, 'unclaimed'), 'openai-codex', h.plan.slotId)).length, 0);
      const service = qlbKeychainService('openai-codex', h.plan.slotId);
      assertReopened(t, 'codex-consume-stash-adopt', flow, [{ service, account: QLB_KEYCHAIN_ACCOUNT, value: h.keychain.getSync(service, QLB_KEYCHAIN_ACCOUNT) }], ['refresh-a', 'refresh-b']);
      const reopened = new CodexSlots({ keychain: flow.reopen(), stashDir: join(h.home, 'unclaimed'), now: () => 4 });
      assert.equal(codexFingerprint(reopened.readSlot(h.plan.slotId, { fresh: true }).document), codexFingerprint(document('refresh-b', 'access-b')));
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('keeps the issued successor in the managed slot when transition DB open and stash recovery both fail', async () => {
    const h = managedFixture();
    try {
      let dbPath = h.store.dbPath;
      const store = { get dbPath(): string { return dbPath; } };
      const failingSlots = {
        readSlot: h.slots.readSlot.bind(h.slots),
        writeSlot: h.slots.writeSlot.bind(h.slots),
        stashUnclaimed: h.slots.stashUnclaimed.bind(h.slots),
        stashUnclaimedDurably: async () => { throw new Error('fixture stash failure'); },
      };
      const result = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'force', force: true,
        slots: failingSlots, store, holders: async () => [], now: () => 2,
        transport: async () => {
          dbPath = join(h.home, 'missing', 'qlb.db');
          return { status: 200, body: JSON.stringify({ refresh_token: 'refresh-b', access_token: 'access-b' }) };
        },
      });
      assert.equal(result.status, 'successor-unpersisted');
      assert.equal(codexFingerprint(h.slots.readSlot(h.plan.slotId, { fresh: true }).document), codexFingerprint(document('refresh-b', 'access-b')));
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('rolls back the C9 receipt with a failed post metadata transaction', async () => {
    const h = managedFixture();
    try {
      (h.store as unknown as { db: DatabaseSync }).db.exec(`CREATE TRIGGER reject_c9
        BEFORE UPDATE OF fingerprint ON codex_slots WHEN NEW.fingerprint != OLD.fingerprint
        BEGIN SELECT RAISE(FAIL, 'fixture metadata failure'); END;`);
      const result = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'force', force: true, allowHeld: true,
        slots: h.slots, store: h.store, holders: async () => [], now: () => 2,
        transport: async () => ({ status: 200, body: JSON.stringify({ refresh_token: 'refresh-b', access_token: 'access-b' }) }),
      });
      assert.equal(result.status, 'stashed');
      assert.equal(h.store.getConfig('codex.l13.aForcedRefresh'), null);
      assert.equal(h.store.getConfig('codex.l13.aForcedRefreshAt'), null);
      assert.equal(h.store.getConfig('codex.l13.aForcedRefreshSlot'), null);
      assert.equal(h.store.getConfig('codex.l13VerifiedAt'), null);
      assert.equal(codexFingerprint(h.slots.readSlot(h.plan.slotId, { fresh: true }).document), codexFingerprint(h.initial));
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('a C10 consume whose lock was taken over before the POST sends nothing and writes nothing', async () => {
    const fixture = slots(document());
    let posts = 0;
    const input = {
      accountId: 'user-a:account-a', snapshot: fixture.current(), trigger: 'force' as const, force: true,
      slots: fixture.slots, holders: async () => [], now: () => 1,
      assertHeld: () => { throw new Error('owner token replaced'); },
      transport: async () => { posts += 1; return { status: 200, body: '{}' }; },
    };

    const result = await consumeCodexSlot(input);
    assert.equal(result.status, 'transient');
    assert.equal(posts, 0);
    assert.equal(fixture.writes.length, 0);
  });

  it("a C10 consume that loses its lock after a successful POST stashes the successor, mutates no slot or row, leaves the new owner's lock, and the next refresh adopts it with no second POST", async () => {
    const h = managedFixture();
    try {
      const original = codexFingerprint(h.initial);
      let posted = false;
      let posts = 0;
      const first = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'force', force: true, slots: h.slots, store: h.store,
        holders: async () => [], now: () => 2,
        assertHeld: () => { if (posted) throw new Error('new owner holds the lock'); },
        transport: async () => {
          posts += 1;
          posted = true;
          return { status: 200, body: JSON.stringify({ refresh_token: 'refresh-b', access_token: 'access-b' }) };
        },
      });
      assert.equal(first.status, 'stashed-lock-lost');
      assert.ok(first.stashId);
      assert.equal(posts, 1);
      assert.equal(codexFingerprint(h.slots.readSlot(h.plan.slotId, { fresh: true }).document), original);
      const db = new DatabaseSync(h.store.dbPath, { readOnly: true });
      try {
        const row = db.prepare('SELECT fingerprint FROM codex_slots WHERE account_id = ?').get(h.plan.slotId) as { fingerprint: string };
        assert.equal(row.fingerprint, original);
      } finally { db.close(); }

      const next = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'scheduled', slots: h.slots, store: h.store,
        holders: async () => [], now: () => 3,
        transport: async () => { posts += 1; throw new Error('must adopt instead of POSTing'); },
      });
      assert.equal(next.status, 'fresh');
      assert.equal(posts, 1);
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it("a new owner consuming while the old owner's emergency stash is between body and index adopts it and sends no POST", async () => {
    const h = managedFixture();
    let bodyWritten!: () => void;
    const bodyReady = new Promise<void>((resolve) => { bodyWritten = resolve; });
    let continueIndex!: () => void;
    const indexMayContinue = new Promise<void>((resolve) => { continueIndex = resolve; });
    try {
      const slotsWithBarrier = new CodexSlots({
        keychain: h.keychain,
        stashDir: join(h.home, 'unclaimed'),
        emergencyStashAfterBody: async () => { bodyWritten(); await indexMayContinue; },
      });
      const owner = slotsWithBarrier.stashSuccessorEmergency(
        h.plan.slotId, document('refresh-b', 'access-b'), codexFingerprint(h.initial), 2,
      );
      await bodyReady;
      let posts = 0;
      const adopted = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'scheduled', slots: slotsWithBarrier, store: h.store,
        holders: async () => [], now: () => 3,
        transport: async () => { posts += 1; throw new Error('must adopt orphan before POSTing'); },
      });
      assert.equal(adopted.status, 'fresh');
      assert.equal(posts, 0);
      continueIndex();
      await owner;
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('the store-backed path asserts before the :344 slot write and the metadata transaction', async () => {
    const h = managedFixture();
    try {
      let assertions = 0;
      const originalWrite = h.slots.writeSlot.bind(h.slots);
      h.slots.writeSlot = (accountId, successor, predecessor) => {
        assert.ok(assertions >= 3, 'the authority fences run before the slot write');
        originalWrite(accountId, successor, predecessor);
      };
      const result = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'force', force: true, slots: h.slots, store: h.store,
        holders: async () => [], now: () => 2,
        assertHeld: () => { assertions += 1; },
        transport: async () => ({ status: 200, body: JSON.stringify({ refresh_token: 'refresh-b', access_token: 'access-b' }) }),
      });
      assert.equal(result.status, 'refreshed');
      assert.ok(assertions >= 3);
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it("a lock taken over during codex refresh still reports the issued successor's emergency stash, and a pre-POST loss still asks for a retry", async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-codex-lock-outcome-'));
    const dbPath = join(home, 'qlb.db');
    const { consume: lock } = codexLockPaths(dbPath, 'user:account');
    const takeOver = (): void => {
      rmSync(lock, { recursive: true, force: true });
      mkdirSync(lock);
      writeFileSync(join(lock, '.qlb-owner-999-deadbeef'), '', { flag: 'wx', mode: 0o600 });
    };
    try {
      const kept = await consumeUnderCodexLocks(dbPath, 'user:account', async (assertHeld) => {
        takeOver();
        assert.throws(assertHeld);
        return { status: 'stashed-lock-lost' as const, stashId: 'fixture-lost' };
      });
      assert.deepEqual(kept, { status: 'stashed-lock-lost', stashId: 'fixture-lost' });
      rmSync(lock, { recursive: true, force: true });

      await assert.rejects(consumeUnderCodexLocks(dbPath, 'user:account', async (assertHeld) => {
        takeOver();
        assert.throws(assertHeld);
        return { status: 'transient' as const };
      }), /Lock ownership was lost/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('a lock lost after a durable stash skips the audit row and writes no second emergency copy', async () => {
    const h = managedFixture();
    try {
      let posted = false;
      let afterPost = 0;
      const result = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'force', force: true, slots: h.slots, store: h.store,
        holders: async () => [], now: () => 2,
        // Passes the pre-transaction fence, then fails at the stash audit.
        assertHeld: () => { if (posted && ++afterPost >= 2) throw new Error('new owner holds the lock'); },
        transport: async () => {
          posted = true;
          // Another writer moves the metadata row, so the transaction stashes.
          const db = new DatabaseSync(h.store.dbPath);
          try { db.prepare("UPDATE codex_slots SET fingerprint = 'moved' WHERE account_id = ?").run(h.plan.slotId); } finally { db.close(); }
          return { status: 200, body: JSON.stringify({ refresh_token: 'refresh-b', access_token: 'access-b' }) };
        },
      });
      assert.equal(result.status, 'stashed');
      const stashDir = join(h.home, 'unclaimed');
      const lost = existsSync(stashDir) ? readdirSync(stashDir).filter((name) => name.includes('-lost-')) : [];
      assert.deepEqual(lost, [], 'no emergency copy of an already durable successor');
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('a lock lost between the slot write and COMMIT rolls the metadata back and stashes the successor', async () => {
    const h = managedFixture();
    try {
      const original = codexFingerprint(h.initial);
      let wrote = false;
      const originalWrite = h.slots.writeSlot.bind(h.slots);
      h.slots.writeSlot = (accountId, successor, predecessor) => { originalWrite(accountId, successor, predecessor); wrote = true; };
      const result = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'force', force: true, slots: h.slots, store: h.store,
        holders: async () => [], now: () => 2,
        assertHeld: () => { if (wrote) throw new Error('new owner holds the lock'); },
        transport: async () => ({ status: 200, body: JSON.stringify({ refresh_token: 'refresh-b', access_token: 'access-b' }) }),
      });
      assert.equal(result.status, 'stashed-lock-lost');
      const db = new DatabaseSync(h.store.dbPath, { readOnly: true });
      try {
        const row = db.prepare('SELECT fingerprint FROM codex_slots WHERE account_id = ?').get(h.plan.slotId) as { fingerprint: string };
        assert.equal(row.fingerprint, original, 'the stale owner does not commit');
      } finally { db.close(); }
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('a consume whose locks stay held writes as before', async () => {
    const fixture = slots(document());
    let assertions = 0;
    const result = await consumeCodexSlot({
      accountId: 'user-a:account-a', snapshot: fixture.current(), trigger: 'force', force: true,
      slots: fixture.slots, holders: async () => [], now: () => 1,
      assertHeld: () => { assertions += 1; },
      transport: async () => ({ status: 200, body: JSON.stringify({ refresh_token: 'refresh-b', access_token: 'access-b' }) }),
    });
    assert.equal(result.status, 'refreshed');
    assert.equal(fixture.writes.length, 1);
    assert.ok(assertions > 0);
  });

  it('codex refresh of the journal target and source is refused while the journal exists', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-codex-refresh-fence-'));
    const store = openStore(join(home, 'qlb.db'));
    const journalDir = join(home, 'journal');
    let posts = 0;
    try {
      writeCodexSwitchJournal(recoveryJournal(), { journalDir });
      for (const accountId of ['user-a:account-a', 'user-b:account-b']) {
        const state = codexRecoveryFenceState(journalDir, store);
        const fixture = slots(document());
        const result = await consumeCodexSlot({
          accountId, snapshot: fixture.current(), trigger: 'force', force: true, slots: fixture.slots, holders: async () => [],
          inFlightSlots: state.state === 'fenced' ? state.accounts : undefined,
          transport: async () => { posts += 1; return { status: 200, body: '{}' }; },
        });
        assert.equal(result.status, 'switch-in-flight');
        assert.equal(fixture.writes.length, 0);
      }
      assert.equal(posts, 0);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("a journal created between the refresh's start and its switch lock is honoured", async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-codex-refresh-race-'));
    const store = openStore(join(home, 'qlb.db'));
    const journalDir = join(home, 'journal');
    const fixture = slots(document());
    let posts = 0;
    try {
      assert.equal(codexRecoveryFenceState(journalDir, store).state, 'none');
      const result = await consumeUnderCodexLocks(join(home, 'qlb.db'), 'user-a:account-a', async () => {
        writeCodexSwitchJournal(recoveryJournal(), { journalDir });
        const state = codexRecoveryFenceState(journalDir, store);
        return consumeCodexSlot({
          accountId: 'user-a:account-a', snapshot: fixture.current(), trigger: 'force', force: true, slots: fixture.slots,
          holders: async () => [], inFlightSlots: state.state === 'fenced' ? state.accounts : undefined,
          transport: async () => { posts += 1; return { status: 200, body: '{}' }; },
        });
      });
      assert.equal(result.status, 'switch-in-flight');
      assert.equal(posts, 0);
      assert.equal(fixture.writes.length, 0);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('an unresolved fence that names a third slot C refuses codex refresh of C with the recovery message and zero POSTs', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-codex-refresh-third-fence-'));
    const store = openStore(join(home, 'qlb.db'));
    const fixture = slots(document());
    let posts = 0;
    const expected = "Codex switch recovery needs you (slot-split): QLB's Keychain copy of a Codex slot in this switch disagrees with QLB's record. Run qlb codex repair --check to see which slot and what to do, then run qlb codex latch clear to re-check the recovery.";
    try {
      store.setConfig('codex.recoveryFence', JSON.stringify({
        v: 1, switchId: 1, attempt: 'fence-attempt', from: 'user-a:account-a', to: 'user-b:account-b', publishedAt: 1,
        reason: 'slot-split', involvedAccounts: ['user-a:account-a', 'user-b:account-b', 'user-c:account-c'], since: 1,
      }));
      const state = codexRecoveryFenceState(join(home, 'no-journal'), store);
      assert.equal(state.state, 'fenced');
      if (state.state !== 'fenced') return;
      assert.equal(state.message, expected);
      const code = await runCodexRefreshCommand(['user-c:account-c', '--force'], {
        getConfig: store.getConfig.bind(store),
        consume: async () => {
          const result = await consumeCodexSlot({
            accountId: 'user-c:account-c', snapshot: fixture.current(), trigger: 'force', force: true, slots: fixture.slots,
            holders: async () => [], inFlightSlots: state.accounts,
            transport: async () => { posts += 1; return { status: 200, body: '{}' }; },
          });
          return { ...result, message: state.message };
        },
        write: () => {}, error: (line) => { assert.equal(line, expected); },
      });
      assert.equal(code, 3);
      assert.equal(posts, 0);
      assert.equal(fixture.writes.length, 0);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('a malformed fence refuses every account', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-codex-refresh-malformed-fence-'));
    const store = openStore(join(home, 'qlb.db'));
    let posts = 0;
    try {
      store.setConfig('codex.recoveryFence', '{');
      const state = codexRecoveryFenceState(join(home, 'no-journal'), store);
      assert.equal(state.state, 'fenced');
      if (state.state !== 'fenced') return;
      assert.equal(state.accounts, '*');
      for (const accountId of ['user-a:account-a', 'other:account']) {
        const fixture = slots(document());
        const result = await consumeCodexSlot({
          accountId, snapshot: fixture.current(), trigger: 'force', force: true, slots: fixture.slots, holders: async () => [],
          inFlightSlots: state.accounts,
          transport: async () => { posts += 1; return { status: 200, body: '{}' }; },
        });
        assert.equal(result.status, 'switch-in-flight');
        assert.equal(fixture.writes.length, 0);
      }
      assert.equal(posts, 0);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('codex refresh proceeds once the fence is gone', async () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-codex-refresh-fence-cleared-'));
    const store = openStore(join(home, 'qlb.db'));
    const fixture = slots(document());
    let posts = 0;
    try {
      store.setConfig('codex.recoveryFence', '{');
      const fenced = codexRecoveryFenceState(join(home, 'no-journal'), store);
      assert.equal(fenced.state, 'fenced');
      const blocked = await consumeCodexSlot({
        accountId: 'user-a:account-a', snapshot: fixture.current(), trigger: 'force', force: true, slots: fixture.slots,
        holders: async () => [], inFlightSlots: fenced.state === 'fenced' ? fenced.accounts : undefined,
        transport: async () => { posts += 1; return { status: 200, body: '{}' }; },
      });
      assert.equal(blocked.status, 'switch-in-flight');
      (store as unknown as { db: DatabaseSync }).db.prepare("DELETE FROM config WHERE key = 'codex.recoveryFence'").run();
      const clear = codexRecoveryFenceState(join(home, 'no-journal'), store);
      const refreshed = await consumeCodexSlot({
        accountId: 'user-a:account-a', snapshot: fixture.current(), trigger: 'force', force: true, slots: fixture.slots,
        holders: async () => [], inFlightSlots: clear.state === 'fenced' ? clear.accounts : undefined,
        transport: async () => { posts += 1; return { status: 200, body: JSON.stringify({ refresh_token: 'refresh-b', access_token: 'access-b' }) }; },
      });
      assert.equal(refreshed.status, 'refreshed');
      assert.equal(posts, 1);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('a --c9 2xx writes codex.l13.aForcedRefresh=ok, aForcedRefreshAt and aForcedRefreshSlot in the POST transaction and never writes codex.l13VerifiedAt', async () => {
    const h = managedFixture();
    try {
      const result = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'force', force: true, allowHeld: true,
        slots: h.slots, store: h.store, holders: async () => [], now: () => 2,
        transport: async () => ({ status: 200, body: JSON.stringify({ refresh_token: 'refresh-b', access_token: 'access-b' }) }),
      });
      assert.equal(result.status, 'refreshed');
      assert.equal(h.store.getConfig('codex.l13.aForcedRefresh'), 'ok');
      assert.equal(h.store.getConfig('codex.l13.aForcedRefreshAt'), '2');
      assert.equal(h.store.getConfig('codex.l13.aForcedRefreshSlot'), h.plan.slotId);
      assert.equal(h.store.getConfig('codex.l13VerifiedAt'), null);
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('a second forced POST racing the receipt rolls back and stashes the successor', async () => {
    const h = managedFixture();
    try {
      h.store.setConfig('codex.l13.aForcedRefresh', 'ok');
      const result = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'force', force: true, allowHeld: true,
        slots: h.slots, store: h.store, holders: async () => [], now: () => 2,
        transport: async () => ({ status: 200, body: JSON.stringify({ refresh_token: 'refresh-b', access_token: 'access-b' }) }),
      });
      assert.equal(result.status, 'stashed');
      assert.equal(codexFingerprint(h.slots.readSlot(h.plan.slotId, { fresh: true }).document), codexFingerprint(h.initial));
      assert.equal((await listStashes(join(h.home, 'unclaimed'), 'openai-codex', h.plan.slotId)).length, 1);
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('refuses a forced refresh of the active Codex slot', async () => {
    let called = 0;
    const errors: string[] = [];
    const code = await runCodexRefreshCommand(['user-a:account-a', '--force'], {
      getConfig: () => null,
      isActive: () => true,
      consume: async () => { called += 1; return { status: 'refreshed' }; },
      write: () => assert.fail('must not report success'),
      error: (line) => errors.push(line),
    });
    assert.equal(code, 3);
    assert.equal(called, 0);
    assert.match(errors[0] ?? '', /active-slot/);
  });

  it('allows --c9 only for an unverified recorded A JWT and only then bypasses holders', async () => {
    const fixture = slots(document());
    let posts = 0;
    const consume = async (input: { allowHeld: boolean }) => {
      posts += 1;
      assert.equal(input.allowHeld, true);
      return { status: 'refreshed' as const };
    };
    const output: string[] = [];
    const receiptWindow = new Map([
      ['codex.l13.aJwtExp', '1700000000000'],
      ['codex.l13.aSlot', 'user-a:account-a'],
      ['codex.l13.messageAfterExpAt', '1700000000001'],
      ['codex.l13.piServedFp', 'sha256:fixture'],
      ['codex.l13.bSlot', 'user-b:account-b'],
    ]);

    const code = await runCodexRefreshCommand(['user-a:account-a', '--force', '--c9', '--json'], {
      getConfig: (key) => receiptWindow.get(key) ?? null,
      isActive: (accountId) => accountId === 'user-b:account-b',
      consume,
      write: (line) => output.push(line),
      error: () => assert.fail('unexpected command error'),
    });
    assert.equal(code, 0);
    assert.equal(posts, 1);
    assert.deepEqual(JSON.parse(output[0]), { accountId: 'user-a:account-a', status: 'refreshed' });

    const rejected = await runCodexRefreshCommand(['user-a:account-a', '--force', '--c9'], {
      getConfig: () => null,
      isActive: () => false,
      consume,
      write: () => assert.fail('must not write success'),
      error: (line) => output.push(line),
    });
    assert.equal(rejected, 3);
    assert.equal(posts, 1);
    assert.match(output.at(-1) ?? '', /c9-unavailable/);
  });

  it('--c9 considers only a valid l13 receipt verified', async () => {
    const base = new Map([
      ['codex.l13.aJwtExp', '1700000000000'],
      ['codex.l13.aSlot', 'user-a:account-a'],
      ['codex.l13.messageAfterExpAt', '1700000000001'],
      ['codex.l13.piServedFp', 'sha256:fixture'],
      ['codex.l13.bSlot', 'user-b:account-b'],
    ]);
    for (const [receipt, expectedCode] of [
      [null, 0],
      ['', 0],
      ['abc', 0],
      ['8640000000000001', 0],
      ['8640000000000000', 3],
      ['1', 3],
    ] as const) {
      const config = new Map(base);
      if (receipt !== null) config.set('codex.l13VerifiedAt', receipt);
      let calls = 0;
      const code = await runCodexRefreshCommand(['user-a:account-a', '--force', '--c9'], {
        getConfig: (key) => config.get(key) ?? null,
        isActive: (accountId) => accountId === 'user-b:account-b',
        consume: async () => { calls += 1; return { status: 'refreshed' }; },
        write: () => undefined,
        error: () => undefined,
      });
      assert.equal(code, expectedCode);
      assert.equal(calls, expectedCode === 0 ? 1 : 0);
    }
  });

  it('--c9 is refused c9-unavailable once codex.l13.aForcedRefresh is set, with 0 POSTs', async () => {
    const config = new Map([
      ['codex.l13.aJwtExp', '1700000000000'],
      ['codex.l13.aSlot', 'user-a:account-a'],
      ['codex.l13.messageAfterExpAt', '1700000000001'],
      ['codex.l13.piServedFp', 'sha256:fixture'],
      ['codex.l13.bSlot', 'user-b:account-b'],
      ['codex.l13.aForcedRefresh', 'ok'],
    ]);
    let posts = 0;
    const code = await runCodexRefreshCommand(['user-a:account-a', '--force', '--c9'], {
      getConfig: (key) => config.get(key) ?? null,
      isActive: (accountId) => accountId === 'user-b:account-b',
      consume: async () => { posts += 1; return { status: 'refreshed' }; },
      write: () => assert.fail('must not write success'),
      error: (line) => assert.match(line, /c9-unavailable/),
    });
    assert.equal(code, 3);
    assert.equal(posts, 0);
  });

  it('--c9 on a slot other than codex.l13.aSlot is refused c9-unavailable with 0 POSTs', async () => {
    const config = new Map([
      ['codex.l13.aJwtExp', '1700000000000'],
      ['codex.l13.aSlot', 'user-a:account-a'],
      ['codex.l13.messageAfterExpAt', '1700000000001'],
      ['codex.l13.piServedFp', 'sha256:fixture'],
      ['codex.l13.bSlot', 'user-b:account-b'],
    ]);
    let posts = 0;
    const code = await runCodexRefreshCommand(['other:account', '--force', '--c9'], {
      getConfig: (key) => config.get(key) ?? null,
      isActive: (accountId) => accountId === 'user-b:account-b',
      consume: async () => { posts += 1; return { status: 'refreshed' }; },
      write: () => assert.fail('must not write success'),
      error: (line) => assert.match(line, /c9-unavailable/),
    });
    assert.equal(code, 3);
    assert.equal(posts, 0);
  });

  it('--c9 before messageAfterExpAt, without piServedFp, or while bSlot is not active is refused c9-unavailable with 0 POSTs', async () => {
    const base = new Map([
      ['codex.l13.aJwtExp', '1700000000000'],
      ['codex.l13.aSlot', 'user-a:account-a'],
      ['codex.l13.messageAfterExpAt', '1700000000001'],
      ['codex.l13.piServedFp', 'sha256:fixture'],
      ['codex.l13.bSlot', 'user-b:account-b'],
    ]);
    for (const [key, value, active] of [
      ['codex.l13.messageAfterExpAt', '1700000000000', true],
      ['codex.l13.piServedFp', null, true],
      ['codex.l13.bSlot', 'user-b:account-b', false],
    ] as const) {
      const config = new Map(base);
      if (value === null) config.delete(key); else config.set(key, value);
      let posts = 0;
      const code = await runCodexRefreshCommand(['user-a:account-a', '--force', '--c9'], {
        getConfig: (configKey) => config.get(configKey) ?? null,
        isActive: (accountId) => active && accountId === 'user-b:account-b',
        consume: async () => { posts += 1; return { status: 'refreshed' }; },
        write: () => assert.fail('must not write success'),
        error: (line) => assert.match(line, /c9-unavailable/),
      });
      assert.equal(code, 3);
      assert.equal(posts, 0);
    }
  });
});

describe('helper preflight before a Codex refresh POST (SAN-252)', () => {
  it('does not POST while the Keychain helper cannot store the successor', async () => {
    const h = managedFixture();
    Object.assign(h.keychain, { assertHelperUsable: () => { throw new Error('keychain helper signature mismatch'); } });
    const events: Array<{ kind: string; reason?: string }> = [];
    try {
      const result = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'force', force: true,
        slots: h.slots, store: h.store, holders: async () => [], now: () => 2,
        record: (event) => events.push({ kind: event.kind, reason: event.reason }),
        transport: async () => assert.fail('no POST while the helper is unusable'),
      });
      assert.equal(result.status, 'transient');
      assert.deepEqual(events, [{ kind: 'transient', reason: 'helper-unusable' }]);
      assert.equal(codexFingerprint(h.slots.readSlot(h.plan.slotId, { fresh: true }).document), codexFingerprint(h.initial));
      assert.equal((await listStashes(join(h.home, 'unclaimed'), 'openai-codex', h.plan.slotId)).length, 0);
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('probes the helper before the POST and refreshes when it is usable', async () => {
    const h = managedFixture();
    const calls: string[] = [];
    Object.assign(h.keychain, { assertHelperUsable: () => { calls.push('helper'); } });
    try {
      const result = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'force', force: true,
        slots: h.slots, store: h.store, holders: async () => [], now: () => 2,
        transport: async () => {
          calls.push('post');
          return { status: 200, body: JSON.stringify({ refresh_token: 'refresh-b', access_token: 'access-b' }) };
        },
      });
      assert.equal(result.status, 'refreshed');
      assert.deepEqual(calls.slice(0, 2), ['helper', 'post']);
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('checks the lock, then the helper, right before the POST', async () => {
    const h = managedFixture();
    const calls: string[] = [];
    Object.assign(h.keychain, { assertHelperUsable: () => { calls.push('helper'); } });
    try {
      await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'force', force: true,
        slots: h.slots, store: h.store, holders: async () => [], now: () => 2,
        assertHeld: () => { calls.push('held'); },
        transport: async () => {
          calls.push('post');
          return { status: 200, body: JSON.stringify({ refresh_token: 'refresh-b', access_token: 'access-b' }) };
        },
      });
      const post = calls.indexOf('post');
      assert.deepEqual(calls.slice(post - 2, post), ['held', 'helper']);
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('does not follow a redirect on a Codex refresh POST', async () => {
    const h = managedFixture();
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      if (request.url === '/oauth/token') {
        response.writeHead(307, { Location: '/elsewhere/token' }).end();
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ refresh_token: 'refresh-b', access_token: 'access-b' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const tokenUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/oauth/token`;
    let checks = 0;
    Object.assign(h.keychain, { assertHelperUsable: () => { checks += 1; } });
    const events: string[] = [];
    try {
      const result = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'force', force: true,
        slots: h.slots, store: h.store, holders: async () => [], now: () => 2,
        record: (event) => events.push(event.kind),
        transport: (request) => sendCodexRefresh({ ...request, url: tokenUrl }),
      });
      assert.equal(result.status, 'spend-held');
      assert.deepEqual(requests, ['POST /oauth/token']);
      assert.equal(checks, 1);
      assert.deepEqual(events, []);
      assert.equal(codexFingerprint(h.slots.readSlot(h.plan.slotId, { fresh: true }).document), codexFingerprint(h.initial));
      assert.equal((await listStashes(join(h.home, 'unclaimed'), 'openai-codex', h.plan.slotId)).length, 0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });
});

describe('Codex stash ordering (Q32) and spend-row retention — CX16a', () => {
  const issued = (minute: number) => Date.parse('2026-10-25T00:00:00.000Z') + minute * 60_000;
  const rotated = () => ({ status: 200, body: JSON.stringify({ refresh_token: 'refresh-c', access_token: document('refresh-c', 'access-c').tokens.access_token }) });
  const withLastRefresh = (doc: CodexAuthDocument, lastRefresh: string | undefined): CodexAuthDocument => {
    const { last_refresh: _dropped, ...rest } = doc;
    return lastRefresh === undefined ? rest : { ...rest, last_refresh: lastRefresh };
  };

  async function consumeBesideStash(stash: CodexAuthDocument, initial = document('refresh-a', 'access-a')) {
    const h = managedFixture(initial);
    let posts = 0;
    try {
      await h.slots.stashUnclaimedDurably('ordering-stash', stash, codexFingerprint(initial), h.plan.slotId);
      const result = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: initial, trigger: 'force', force: true, slots: h.slots, store: h.store,
        holders: async () => [], now: () => issued(1),
        transport: async () => { posts += 1; return rotated(); },
      });
      return { status: result.status, posts, slotRefresh: h.slots.readSlot(h.plan.slotId, { fresh: true }).document.tokens.refresh_token };
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  }

  const slotLastRefresh = document().last_refresh!;
  const sameTokenCases: Array<[string, string | undefined, boolean]> = [
    ['a strictly newer', '2026-10-24T12:00:00.001Z', true],
    ['an equal', slotLastRefresh, false],
    ['an older', '2026-10-24T11:59:59.999Z', false],
    ['an unparseable', 'not-a-timestamp', false],
    ['a missing', undefined, false],
  ];
  for (const [label, lastRefresh, adopted] of sameTokenCases) {
    it(`a same-fingerprint stash with ${label} last_refresh is ${adopted ? 'adopted without a POST' : 'not adopted, and the unspent token is POSTed'}`, async () => {
      const outcome = await consumeBesideStash(withLastRefresh(document('refresh-a', 'access-stash'), lastRefresh));
      assert.deepEqual(outcome, adopted
        ? { status: 'fresh', posts: 0, slotRefresh: 'refresh-a' }
        : { status: 'refreshed', posts: 1, slotRefresh: 'refresh-c' });
    });
  }

  it('a same-fingerprint stash is not adopted when the slot last_refresh is unparseable', async () => {
    const outcome = await consumeBesideStash(
      withLastRefresh(document('refresh-a', 'access-stash'), '2026-10-24T12:00:00.001Z'),
      withLastRefresh(document('refresh-a', 'access-a'), 'not-a-timestamp'),
    );
    assert.deepEqual(outcome, { status: 'refreshed', posts: 1, slotRefresh: 'refresh-c' });
  });

  for (const [label, lastRefresh] of [['an older', '2026-10-01T00:00:00.000Z'], ['an unparseable', 'not-a-timestamp']] as const) {
    it(`a rotated successor stash with ${label} last_refresh is still adopted, so its spent predecessor is never POSTed`, async () => {
      const outcome = await consumeBesideStash(withLastRefresh(document('refresh-b', 'access-b'), lastRefresh));
      assert.deepEqual(outcome, { status: 'fresh', posts: 0, slotRefresh: 'refresh-b' });
    });
  }

  it('a kept answer issued before a later unanswered send does not release that send\'s spend row', async () => {
    const h = managedFixture();
    const account = h.plan.slotId;
    let posts = 0;
    const consumeAt = (minute: number, transport: Parameters<typeof consumeCodexSlot>[0]['transport']) => consumeCodexSlot({
      accountId: account, snapshot: h.slots.readSlot(account, { fresh: true }).document, trigger: 'force', force: true,
      slots: h.slots, store: h.store, holders: async () => [], now: () => issued(minute), transport,
    });
    try {
      const unanswered = await consumeAt(1, async () => { posts += 1; throw new Error('connection reset after the send'); });
      assert.equal(unanswered.status, 'spend-held');
      // An overlapping consumer's kept answer to an earlier send lands only now.
      await h.slots.stashUnclaimedDurably('earlier-kept-answer',
        withLastRefresh(document('refresh-a', 'access-kept'), new Date(issued(0)).toISOString()), codexFingerprint(h.initial), account);

      const adopted = await consumeAt(2, async () => { posts += 1; return rotated(); });
      const after = await consumeAt(3, async () => { posts += 1; return rotated(); });

      assert.deepEqual([adopted.status, after.status, posts], ['fresh', 'spend-held', 1]);
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('a spend row whose send time cannot be read is kept when a kept answer is adopted', async () => {
    const h = managedFixture();
    const account = h.plan.slotId;
    const spendKey = `codex.spend.${account}.${codexFingerprint(h.initial)}`;
    const db = new DatabaseSync(h.store.dbPath);
    try {
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(spendKey, 'not-a-time');
      await h.slots.stashUnclaimedDurably('kept-answer',
        withLastRefresh(document('refresh-a', 'access-kept'), new Date(issued(0)).toISOString()), codexFingerprint(h.initial), account);
      const adopted = await consumeCodexSlot({
        accountId: account, snapshot: h.initial, trigger: 'force', force: true, slots: h.slots, store: h.store,
        holders: async () => [], now: () => issued(1), transport: async () => { throw new Error('must adopt, not POST'); },
      });
      assert.equal(adopted.status, 'fresh');
      assert.equal((db.prepare('SELECT value FROM config WHERE key = ?').get(spendKey) as { value: string } | undefined)?.value, 'not-a-time');
    } finally {
      db.close();
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('prunes a spend row only once its token rotated and committed, keeping the predecessor and every unresolved spend', async () => {
    const h = managedFixture();
    const db = new DatabaseSync(h.store.dbPath);
    const account = h.plan.slotId;
    const spendKeys = () => (db.prepare("SELECT key FROM config WHERE key LIKE 'codex.spend.%' ORDER BY key").all() as Array<{ key: string }>)
      .map(({ key }) => key);
    const key = (accountId: string, fp: string) => `codex.spend.${accountId}.${fp}`;
    const lineage = db.prepare(`INSERT INTO lineage_log (ts, provider, account_id, from_fp, to_fp, cause, by, evidence)
      VALUES (1, 'openai-codex', ?, ?, ?, ?, 'qlb-cli', 'post')`);
    try {
      const fpA = codexFingerprint(h.initial);
      // fp-old rotated into A and committed; fp-unknown was sent with no known outcome (only stashed).
      lineage.run(account, 'fp-old', fpA, 'post');
      lineage.run(account, 'fp-unknown', 'fp-unknown-successor', 'stash');
      for (const spent of [key(account, 'fp-old'), key(account, 'fp-unknown'), key('user-z:account-z', 'fp-old')]) {
        db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(spent, '1');
      }

      const refreshTo = async (refresh: string, minute: number) => consumeCodexSlot({
        accountId: account, snapshot: h.slots.readSlot(account, { fresh: true }).document, trigger: 'force', force: true,
        slots: h.slots, store: h.store, holders: async () => [], now: () => issued(minute),
        transport: async () => ({ status: 200, body: JSON.stringify({ refresh_token: refresh, access_token: document(refresh, `access-${refresh}`).tokens.access_token }) }),
      });

      assert.equal((await refreshTo('refresh-b', 1)).status, 'refreshed');
      assert.deepEqual(spendKeys(), [key(account, fpA), key(account, 'fp-unknown'), key('user-z:account-z', 'fp-old')].sort());

      assert.equal((await refreshTo('refresh-c', 2)).status, 'refreshed');
      const fpB = codexFingerprint(document('refresh-b'));
      assert.deepEqual(spendKeys(), [key(account, fpB), key(account, 'fp-unknown'), key('user-z:account-z', 'fp-old')].sort());
    } finally {
      db.close();
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });
});

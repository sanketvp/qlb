import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, fstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { link, open, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, type TestContext } from 'node:test';

import { codexFingerprint, parseCodexAuth } from '../src/codex-auth';
import { createCodexAdapter } from '../src/adapters/codex';
import { consumeCodexSlot } from '../src/codex-consume';
import {
  KeychainBackedOff,
  KeychainReadBackoff,
  MockKeychain,
  QLB_KEYCHAIN_ACCOUNT,
  qlbKeychainService,
} from '../src/keychain';
import {
  CodexSlots,
  CodexStashNotFound,
  CodexStashUnverifiable,
  codexHeaderAccountId,
  importActiveCodexSlot,
  planImportActiveCodex,
} from '../src/codex-slots';
import { snapshotsFromStore } from '../src/resolve';
import { openStore } from '../src/store';
import { listStashes, recordStash } from '../src/unclaimed-index';
import { ClaudeSlots, InMemoryClaudeSlotRepository } from '../src/cc-slots';

function jwt(payload: Record<string, unknown>): string {
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;
}

function document(refresh = 'fixture-refresh-token') {
  return {
    auth_mode: 'chatgpt',
    tokens: {
      id_token: jwt({
        'https://api.openai.com/auth': {
          chatgpt_user_id: 'fixture-user',
          chatgpt_account_id: 'fixture-account',
        },
      }),
      access_token: jwt({ exp: 2_000_000_000 }),
      refresh_token: refresh,
      account_id: 'fixture-account',
    },
  };
}

function parsedDocument(refresh?: string) {
  const parsed = parseCodexAuth(JSON.stringify(document(refresh)));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) throw new Error('fixture must parse');
  return parsed.doc;
}

/** A slot head sharing no refresh token with any stash here, so Q32 ordering never filters these lineage tests. */
const otherHead = parsedDocument('slot-head');

function parsedDocumentWithAccountIds(tokensAccountId: string | undefined, claimAccountId: string | undefined) {
  const claims: Record<string, string> = { chatgpt_user_id: 'fixture-user' };
  if (claimAccountId !== undefined) claims.chatgpt_account_id = claimAccountId;
  const doc: { auth_mode: string; tokens: Record<string, unknown> } = document();
  doc.tokens.id_token = jwt({ 'https://api.openai.com/auth': claims });
  if (tokensAccountId === undefined) delete doc.tokens.account_id;
  else doc.tokens.account_id = tokensAccountId;
  const parsed = parseCodexAuth(JSON.stringify(doc));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) throw new Error('fixture must parse');
  return parsed.doc;
}

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'qlb-codex-slots-'));
  const store = openStore(join(home, 'qlb.db'));
  return { home, store, keychain: new MockKeychain() };
}

class CountingKeychain extends MockKeychain {
  gets = 0;
  unavailable = false;

  override getSync(service: string, account: string): string {
    this.gets += 1;
    if (this.unavailable) throw new Error('fixture unavailable');
    return super.getSync(service, account);
  }
}

function plain(row: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  return row && { ...row };
}

function dbRows(path: string): { slot: Record<string, unknown> | undefined; account: Record<string, unknown> | undefined; active: Record<string, unknown> | undefined; lineage: Record<string, unknown> | undefined; baseline: string | undefined } {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return {
      slot: plain(db.prepare('SELECT account_id, chatgpt_user_id, chatgpt_account_id, source FROM codex_slots').get() as Record<string, unknown> | undefined),
      account: plain(db.prepare("SELECT id, provider, status FROM accounts WHERE id = 'fixture-user:fixture-account'").get() as Record<string, unknown> | undefined),
      active: plain(db.prepare("SELECT provider, account_id, set_by FROM active_login WHERE provider = 'openai-codex'").get() as Record<string, unknown> | undefined),
      lineage: plain(db.prepare("SELECT provider, account_id, cause, by, evidence FROM lineage_log WHERE provider = 'openai-codex'").get() as Record<string, unknown> | undefined),
      baseline: (db.prepare("SELECT value FROM config WHERE key = 'pi.openai-codex.baselineConsumedBy'").get() as { value?: string } | undefined)?.value,
    };
  } finally {
    db.close();
  }
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', '']);
  assert.ok(child.pid);
  return child.pid;
}

describe('Codex slots and import-active', () => {
  it('codex-default yields no header even with no slot row', () => {
    let lookups = 0;
    assert.equal(codexHeaderAccountId(() => {
      lookups += 1;
      return undefined;
    }, 'codex-default'), undefined);
    assert.equal(lookups, 0);
  });

  it('a null lookup falls through to the suffix/bare header rule', () => {
    assert.equal(codexHeaderAccountId(null, 'user:legacy-account'), 'legacy-account');
    assert.equal(codexHeaderAccountId(null, 'bare-legacy-account'), 'bare-legacy-account');
  });

  it("header value is the slot's chatgpt_account_id, else the slot-id suffix, else a bare id", () => {
    const slot = {
      accountId: 'user:slot-account',
      chatgptUserId: 'user',
      chatgptAccountId: 'stored-account',
      fingerprint: null,
      prevFingerprint: null,
      dead: false,
      pendingAdopt: false,
    };
    assert.equal(codexHeaderAccountId((id) => id === slot.accountId ? slot : undefined, slot.accountId), 'stored-account');
    assert.equal(codexHeaderAccountId(() => undefined, 'user:legacy-account:extra'), 'legacy-account:extra');
    assert.equal(codexHeaderAccountId(() => undefined, 'bare-legacy-account'), 'bare-legacy-account');
  });

  it('plans an S29 slot without writing credentials or the store', () => {
    const h = fixture();
    try {
      const plan = planImportActiveCodex(parsedDocument());
      assert.deepEqual(plan, {
        chatgptUserId: 'fixture-user',
        accountId: 'fixture-account',
        slotId: 'fixture-user:fixture-account',
      });
      assert.throws(() => h.keychain.getSync(qlbKeychainService('openai-codex', plan.slotId), QLB_KEYCHAIN_ACCOUNT));
      assert.deepEqual(dbRows(h.store.dbPath), { slot: undefined, account: undefined, active: undefined, lineage: undefined, baseline: undefined });
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('import-active renames the bare row to the slot id with readings, pins, lease and failover pointer (file-backed)', () => {
    const h = fixture();
    try {
      // This is an adapter-era bare-id row. Import moves it and its dependents to the S29 slot id.
      h.store.upsertAccount('fixture-account', 'openai-codex', 'adapter-owned label', 'active');
      const seed = (h.store as unknown as { db: DatabaseSync }).db;
      seed.prepare(`INSERT INTO snapshots (account_id, bucket, used_pct, fetched_at)
        VALUES ('fixture-account', 'primary', 12, 1)`).run();
      seed.prepare(`INSERT INTO overrides (kind, account_id, session, until)
        VALUES ('pin', 'fixture-account', 'fixture-session', 2)`).run();
      seed.prepare(`INSERT INTO leases (name, holder_pid, holder_id, until, generation)
        VALUES ('refresh:fixture-account', 1, 'fixture-holder', 1699999999999, 0)`).run();
      seed.prepare(`INSERT INTO config (key, value)
        VALUES ('failover:openai-codex', 'fixture-account')`).run();
      const result = importActiveCodexSlot(parsedDocument(), {
        store: h.store,
        keychain: h.keychain,
        now: () => 1_700_000_000_000,
        piBaseline: { type: 'oauth', refresh: 'fixture-refresh-token' },
      });
      assert.equal(result.slotId, 'fixture-user:fixture-account');
      assert.doesNotThrow(() => h.keychain.getSync(qlbKeychainService('openai-codex', result.slotId), QLB_KEYCHAIN_ACCOUNT));
      assert.deepEqual(dbRows(h.store.dbPath), {
        slot: { account_id: 'fixture-user:fixture-account', chatgpt_user_id: 'fixture-user', chatgpt_account_id: 'fixture-account', source: 'import-active' },
        account: { id: 'fixture-user:fixture-account', provider: 'openai-codex', status: 'active' },
        active: { provider: 'openai-codex', account_id: 'fixture-user:fixture-account', set_by: 'import' },
        lineage: { provider: 'openai-codex', account_id: 'fixture-user:fixture-account', cause: 'import', by: 'qlb-cli', evidence: 'import' },
        baseline: 'fixture-user:fixture-account',
      });
      const db = new DatabaseSync(h.store.dbPath, { readOnly: true });
      try {
        const slotId = 'fixture-user:fixture-account';
        assert.equal((db.prepare("SELECT count(*) AS count FROM accounts WHERE provider = 'openai-codex'").get() as { count: number }).count, 1);
        assert.equal((db.prepare('SELECT id FROM accounts WHERE id = ?').get(slotId) as { id: string }).id, slotId);
        assert.equal((db.prepare('SELECT account_id FROM snapshots WHERE bucket = ?').get('primary') as { account_id: string }).account_id, slotId);
        assert.equal((db.prepare('SELECT account_id FROM overrides WHERE kind = ?').get('pin') as { account_id: string }).account_id, slotId);
        assert.equal((db.prepare('SELECT name FROM leases').get() as { name: string }).name, `refresh:${slotId}`);
        assert.equal((db.prepare('SELECT value FROM config WHERE key = ?').get('failover:openai-codex') as { value: string }).value, slotId);
        assert.equal((db.prepare(`SELECT count(*) AS count FROM accounts WHERE id = 'fixture-account'`).get() as { count: number }).count, 0);
        assert.equal((db.prepare(`SELECT count(*) AS count FROM snapshots WHERE account_id = 'fixture-account'`).get() as { count: number }).count, 0);
        assert.equal((db.prepare(`SELECT count(*) AS count FROM overrides WHERE account_id = 'fixture-account'`).get() as { count: number }).count, 0);
        assert.equal((db.prepare(`SELECT count(*) AS count FROM leases WHERE name = 'refresh:fixture-account'`).get() as { count: number }).count, 0);
        assert.equal((db.prepare(`SELECT count(*) AS count FROM config WHERE key = 'failover:openai-codex' AND value = 'fixture-account'`).get() as { count: number }).count, 0);
        assert.deepEqual(snapshotsFromStore(h.store, 'openai-codex').map((snapshot) => snapshot.accountId), [slotId]);
      } finally {
        db.close();
      }
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('uses the token account id for import-active while the adapter writes no account row', async () => {
    const h = fixture();
    try {
      const doc = parsedDocumentWithAccountIds('token-account', undefined);
      const plan = importActiveCodexSlot(doc, { store: h.store, keychain: h.keychain });
      const adapter = createCodexAdapter({
        authPath: join(h.home, 'auth.json'),
        readAuth: async () => JSON.stringify(doc),
      });

      const [snapshot] = await adapter.fetchSnapshots();
      assert.equal(plan.accountId, 'token-account');
      assert.equal(snapshot?.accountId, plan.slotId);
      const db = new DatabaseSync(h.store.dbPath, { readOnly: true });
      try {
        assert.deepEqual(
          (db.prepare("SELECT id FROM accounts WHERE provider = 'openai-codex' ORDER BY id").all() as Array<{ id: string }>).map((row) => row.id),
          ['fixture-user:token-account'],
        );
      } finally {
        db.close();
      }
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('prefers the token account id over a differing id-token claim in both paths', async () => {
    const h = fixture();
    try {
      const doc = parsedDocumentWithAccountIds('token-account', 'claim-account');
      const adapter = createCodexAdapter({
        authPath: join(h.home, 'auth.json'),
        readAuth: async () => JSON.stringify(doc),
      });

      assert.equal(planImportActiveCodex(doc).accountId, 'token-account');
      assert.equal((await adapter.fetchSnapshots())[0]?.accountId, 'fixture-user:token-account');
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('keeps the id-token account claim fallback when tokens.account_id is absent', async () => {
    const h = fixture();
    try {
      const doc = parsedDocumentWithAccountIds(undefined, 'claim-account');
      const adapter = createCodexAdapter({
        authPath: join(h.home, 'auth.json'),
        readAuth: async () => JSON.stringify(doc),
      });

      assert.equal(planImportActiveCodex(doc).accountId, 'claim-account');
      assert.equal((await adapter.fetchSnapshots())[0]?.accountId, 'fixture-user:claim-account');
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('import-active takes the claim account for a whitespace token account id and refuses a padded one', () => {
    const blank = parsedDocumentWithAccountIds('   ', 'claim-account');
    assert.deepEqual(planImportActiveCodex(blank), {
      chatgptUserId: 'fixture-user', accountId: 'claim-account', slotId: 'fixture-user:claim-account',
    });
    assert.throws(() => planImportActiveCodex(parsedDocumentWithAccountIds('token-account ', 'claim-account')), /no S29 identity/);
  });

  it('preserves a prior managed document as :prev when re-importing a successor', () => {
    const h = fixture();
    try {
      const first = importActiveCodexSlot(parsedDocument('first-refresh'), { store: h.store, keychain: h.keychain, now: () => 1 });
      importActiveCodexSlot(parsedDocument('second-refresh'), { store: h.store, keychain: h.keychain, now: () => 2 });
      const service = qlbKeychainService('openai-codex', first.slotId);
      assert.notEqual(
        h.keychain.getSync(`${service}:prev`, QLB_KEYCHAIN_ACCOUNT),
        h.keychain.getSync(service, QLB_KEYCHAIN_ACCOUNT),
      );
      const db = new DatabaseSync(h.store.dbPath, { readOnly: true });
      try {
        const row = db.prepare('SELECT prev_fingerprint FROM codex_slots WHERE account_id = ?').get(first.slotId) as { prev_fingerprint: string | null };
        assert.notEqual(row.prev_fingerprint, null);
        const transitions = db.prepare('SELECT count(*) AS count FROM lineage_log').get() as { count: number };
        assert.equal(transitions.count, 2);
      } finally {
        db.close();
      }
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('uses a sixty-second display cache, backs off failures, and lets fresh Codex reads bypass it', () => {
    let now = 1_000;
    const keychain = new CountingKeychain();
    const plan = planImportActiveCodex(parsedDocument());
    const service = qlbKeychainService('openai-codex', plan.slotId);
    keychain.setSync(service, QLB_KEYCHAIN_ACCOUNT, JSON.stringify(parsedDocument()));
    const slots = new CodexSlots({
      keychain,
      now: () => now,
      readBackoff: new KeychainReadBackoff({ now: () => now }),
    });

    assert.equal(slots.readSlot(plan.slotId).fingerprint, slots.readSlot(plan.slotId).fingerprint);
    assert.equal(keychain.gets, 1);
    now += 60_001;
    slots.readSlot(plan.slotId);
    assert.equal(keychain.gets, 2);

    keychain.unavailable = true;
    now += 60_001;
    assert.throws(() => slots.readSlot(plan.slotId), /fixture unavailable/);
    assert.throws(() => slots.readSlot(plan.slotId), KeychainBackedOff);
    keychain.unavailable = false;
    assert.equal(slots.readSlot(plan.slotId, { fresh: true }).fingerprint.length > 0, true);
    assert.equal(keychain.gets, 4);
  });

  it('does not arm the shared read backoff when an optional predecessor is absent', () => {
    const keychain = new CountingKeychain();
    const plan = planImportActiveCodex(parsedDocument());
    keychain.setSync(qlbKeychainService('openai-codex', plan.slotId), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(parsedDocument()));
    const slots = new CodexSlots({ keychain });

    assert.throws(() => slots.readPrevious(plan.slotId), /item not found/);
    assert.doesNotThrow(() => slots.readSlot(plan.slotId));
  });

  it('does not expose its cache-fill document for caller mutation', () => {
    const keychain = new MockKeychain();
    const plan = planImportActiveCodex(parsedDocument());
    keychain.setSync(qlbKeychainService('openai-codex', plan.slotId), QLB_KEYCHAIN_ACCOUNT, JSON.stringify(parsedDocument('original-refresh')));
    const slots = new CodexSlots({ keychain });

    const first = slots.readSlot(plan.slotId);
    first.document.tokens.refresh_token = 'mutated-fixture-refresh';
    assert.equal(slots.readSlot(plan.slotId).document.tokens.refresh_token, 'original-refresh');
  });

  it('stores unclaimed native documents beside the saved predecessor', () => {
    const keychain = new MockKeychain();
    const plan = planImportActiveCodex(parsedDocument());
    const service = qlbKeychainService('openai-codex', plan.slotId);
    const first = parsedDocument('first-refresh');
    const second = parsedDocument('second-refresh');
    const unclaimed = parsedDocument('unclaimed-refresh');
    keychain.setSync(service, QLB_KEYCHAIN_ACCOUNT, JSON.stringify(second));
    keychain.setSync(`${service}:prev`, QLB_KEYCHAIN_ACCOUNT, JSON.stringify(first));
    const slots = new CodexSlots({ keychain });

    assert.equal(slots.readUnclaimed(slots.stashUnclaimed('fixture-time', unclaimed, codexFingerprint(second))).fingerprint, codexFingerprint(unclaimed));
    assert.equal(slots.readSlot(plan.slotId, { fresh: true }).fingerprint, codexFingerprint(second));
    assert.equal(slots.readPrevious(plan.slotId, { fresh: true }).fingerprint, codexFingerprint(first));
  });

  it('unarchives an active re-import while preserving same-lineage death evidence and slot source', () => {
    const h = fixture();
    try {
      const first = parsedDocument('first-refresh');
      const next = parsedDocument('next-refresh');
      const plan = importActiveCodexSlot(first, { store: h.store, keychain: h.keychain });
      (h.store as unknown as { db: DatabaseSync }).db.prepare(`UPDATE codex_slots
        SET archived_at = 1, dead = 1, dead_reason = 'fixture-dead', dead_at = 2, healed_at = 3, source = 'qlb-add'
        WHERE account_id = ?`).run(plan.slotId);

      importActiveCodexSlot(first, { store: h.store, keychain: h.keychain });
      const sameLineage = { ...((h.store as unknown as { db: DatabaseSync }).db.prepare(`SELECT archived_at, dead, source
        FROM codex_slots WHERE account_id = ?`).get(plan.slotId) as { archived_at: number | null; dead: number; source: string }) };
      assert.deepEqual(sameLineage, { archived_at: null, dead: 1, source: 'qlb-add' });

      importActiveCodexSlot(next, { store: h.store, keychain: h.keychain });
      const successor = { ...((h.store as unknown as { db: DatabaseSync }).db.prepare(`SELECT dead, dead_reason, dead_at, healed_at, source
        FROM codex_slots WHERE account_id = ?`).get(plan.slotId) as { dead: number; dead_reason: string | null; dead_at: number | null; healed_at: number | null; source: string }) };
      assert.deepEqual(successor, { dead: 0, dead_reason: null, dead_at: null, healed_at: null, source: 'qlb-add' });
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('does not overwrite the predecessor after a failed database commit is retried', () => {
    const h = fixture();
    try {
      const first = parsedDocument('first-refresh');
      const second = parsedDocument('second-refresh');
      const plan = importActiveCodexSlot(first, { store: h.store, keychain: h.keychain });
      let rejectCommit = true;
      const withFailingCommit = <T>(_store: unknown, fn: (db: DatabaseSync) => T): T => {
        const db = (h.store as unknown as { db: DatabaseSync }).db;
        const proxy = new Proxy(db, {
          get(target, property, receiver) {
            if (property === 'exec') return (sql: string) => {
              if (sql === 'COMMIT' && rejectCommit) {
                rejectCommit = false;
                throw new Error('fixture commit failure');
              }
              return target.exec(sql);
            };
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        return fn(proxy);
      };
      assert.throws(() => importActiveCodexSlot(second, { store: h.store, keychain: h.keychain, withDb: withFailingCommit }), /fixture commit failure/);
      importActiveCodexSlot(second, { store: h.store, keychain: h.keychain });

      const service = qlbKeychainService('openai-codex', plan.slotId);
      const slots = new CodexSlots({ keychain: h.keychain });
      assert.equal(slots.readPrevious(plan.slotId).fingerprint, codexFingerprint(first));
      assert.equal(slots.readSlot(plan.slotId, { fresh: true }).fingerprint, codexFingerprint(second));
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('rejects an auth document without the S29 identity before any write', () => {
    const h = fixture();
    try {
      const doc = parsedDocument();
      doc.tokens.id_token = jwt({ sub: 'not-an-S29-identity' });
      assert.throws(() => importActiveCodexSlot(doc, { store: h.store, keychain: h.keychain }), /S29 identity/);
      assert.deepEqual(dbRows(h.store.dbPath), { slot: undefined, account: undefined, active: undefined, lineage: undefined, baseline: undefined });
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('the same unknown login stashed twice keeps one stash', async () => {
    const h = fixture();
    try {
      const stashDir = join(h.home, 'stash');
      const slots = new CodexSlots({ keychain: h.keychain, stashDir });
      const doc = parsedDocument('unknown-refresh');

      const first = await slots.ensureUnclaimedStash(doc, 1);
      const second = await slots.ensureUnclaimedStash(doc, 2);

      assert.deepEqual(second, { stashId: first.stashId, created: false });
      assert.equal(readdirSync(join(stashDir, 'index', 'openai-codex')).length, 1);
      const read = await slots.readUnclaimedDurable(first.stashId);
      assert.equal(read.fingerprint, codexFingerprint(doc));
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('a file-backed body is reused', async () => {
    class FileOnlyKeychain extends MockKeychain {
      override setSync(service: string, account: string, value: string): void {
        if (service.includes(':unclaimed:')) throw new Error('fixture Keychain write failed');
        super.setSync(service, account, value);
      }
    }
    const h = fixture();
    try {
      const stashDir = join(h.home, 'stash');
      const keychain = new FileOnlyKeychain();
      const slots = new CodexSlots({ keychain, stashDir });
      const doc = parsedDocument('file-backed-unknown-refresh');

      const first = await slots.ensureUnclaimedStash(doc, 1);
      const second = await slots.ensureUnclaimedStash(doc, 2);

      assert.deepEqual(second, { stashId: first.stashId, created: false });
      assert.equal(existsSync(join(stashDir, `${first.stashId}.json`)), true);
      assert.equal(readdirSync(join(stashDir, 'index', 'openai-codex')).length, 1);
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('an index entry whose body is in neither location is completed, not duplicated', async () => {
    const h = fixture();
    try {
      const stashDir = join(h.home, 'stash');
      const slots = new CodexSlots({ keychain: h.keychain, stashDir });
      const doc = parsedDocument('completed-unknown-refresh');
      const fp = codexFingerprint(doc);
      const stashId = 'bodyless-stash-unknown';
      await slots.stashUnclaimedDurably(stashId, doc, fp, planImportActiveCodex(doc).slotId!);
      h.keychain.deleteSync(qlbKeychainService('openai-codex', `unclaimed:${stashId}`), QLB_KEYCHAIN_ACCOUNT);

      assert.deepEqual(await slots.ensureUnclaimedStash(doc, 2), { stashId, created: true });
      assert.equal(readdirSync(join(stashDir, 'index', 'openai-codex')).length, 1);
      const read = await slots.readUnclaimedDurable(stashId);
      assert.equal(read.fingerprint, fp, 'the completed body is readable and carries the login');
      assert.equal(read.consumedFp, fp);
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('a bodyless reservation owned by another account is not completed with this login', async () => {
    const h = fixture();
    try {
      const stashDir = join(h.home, 'stash');
      const slots = new CodexSlots({ keychain: h.keychain, stashDir });
      const doc = parsedDocument('foreign-reservation-refresh');
      const fp = codexFingerprint(doc);
      const stashId = 'foreign-reservation-unknown';
      await slots.stashUnclaimedDurably(stashId, doc, fp, 'some-other-account');
      h.keychain.deleteSync(qlbKeychainService('openai-codex', `unclaimed:${stashId}`), QLB_KEYCHAIN_ACCOUNT);

      await assert.rejects(slots.ensureUnclaimedStash(doc, 2), CodexStashUnverifiable);
      await assert.rejects(slots.readUnclaimedDurable(stashId), CodexStashNotFound);
      assert.equal(readdirSync(join(stashDir, 'index', 'openai-codex')).length, 1);
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('an unknown-login stash is never returned as its own successor', async () => {
    const h = fixture();
    try {
      const stashDir = join(h.home, 'stash');
      const slots = new CodexSlots({ keychain: h.keychain, stashDir });
      const doc = parsedDocument('imported-later-refresh');
      const { stashId } = await slots.ensureUnclaimedStash(doc, 1);
      const slotId = planImportActiveCodex(doc).slotId!;

      assert.equal(await slots.findStashedSuccessor(slotId, codexFingerprint(doc), doc), null);
      const read = await slots.readUnclaimedDurable(stashId);
      assert.equal(read.fingerprint, codexFingerprint(doc), 'the safety stash is kept');
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('a stashed successor whose refresh token was not rotated is still adopted when it is newer', async () => {
    const h = fixture();
    try {
      const stashDir = join(h.home, 'stash');
      const slots = new CodexSlots({ keychain: h.keychain, stashDir });
      const predecessor = parsedDocument('unrotated-refresh');
      predecessor.last_refresh = '2026-10-29T00:00:00.000Z';
      const successor = parsedDocument('unrotated-refresh');
      successor.last_refresh = '2026-10-30T00:00:00.000Z';
      const consumedFp = codexFingerprint(predecessor);
      assert.equal(codexFingerprint(successor), consumedFp, 'fixture keeps the refresh token');
      const slotId = planImportActiveCodex(predecessor).slotId!;
      await slots.stashUnclaimedDurably('unrotated-successor', successor, consumedFp, slotId);

      const found = await slots.findStashedSuccessor(slotId, consumedFp, predecessor);
      assert.equal(found?.stashId, 'unrotated-successor');
      assert.equal(found?.document.last_refresh, '2026-10-30T00:00:00.000Z');
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('a readable successor row for this login is not reused as its unknown-login stash', async () => {
    const h = fixture();
    try {
      const stashDir = join(h.home, 'stash');
      const slots = new CodexSlots({ keychain: h.keychain, stashDir });
      const doc = parsedDocument('readable-successor-row');
      const fp = codexFingerprint(doc);
      await slots.stashUnclaimedDurably('readable-successor', doc, fp, planImportActiveCodex(doc).slotId!);

      await assert.rejects(slots.ensureUnclaimedStash(doc, 2), CodexStashUnverifiable);
      assert.equal(readdirSync(join(stashDir, 'index', 'openai-codex')).length, 1, 'nothing new is written');
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('a bodyless successor reservation for this login is not completed as an unknown-login stash', async () => {
    const h = fixture();
    try {
      const stashDir = join(h.home, 'stash');
      const slots = new CodexSlots({ keychain: h.keychain, stashDir });
      const doc = parsedDocument('own-successor-reservation');
      const fp = codexFingerprint(doc);
      const stashId = 'successor-reservation';
      await slots.stashUnclaimedDurably(stashId, doc, fp, planImportActiveCodex(doc).slotId!);
      h.keychain.deleteSync(qlbKeychainService('openai-codex', `unclaimed:${stashId}`), QLB_KEYCHAIN_ACCOUNT);

      await assert.rejects(slots.ensureUnclaimedStash(doc, 2), CodexStashUnverifiable);
      await assert.rejects(slots.readUnclaimedDurable(stashId), CodexStashNotFound);
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('an unreadable body fails closed and writes nothing', async () => {
    class UnavailableUnclaimedKeychain extends MockKeychain {
      unavailable = false;
      writes = 0;

      override getSync(service: string, account: string): string {
        if (this.unavailable && service.includes(':unclaimed:')) throw new Error('fixture Keychain unavailable');
        return super.getSync(service, account);
      }

      override setSync(service: string, account: string, value: string): void {
        this.writes += 1;
        super.setSync(service, account, value);
      }
    }
    const h = fixture();
    try {
      const stashDir = join(h.home, 'stash');
      const keychain = new UnavailableUnclaimedKeychain();
      const slots = new CodexSlots({ keychain, stashDir });
      const doc = parsedDocument('unreadable-unknown-refresh');
      const fp = codexFingerprint(doc);
      const stashId = 'unreadable-stash';
      await slots.stashUnclaimedDurably(stashId, doc, fp, planImportActiveCodex(doc).slotId!);
      keychain.deleteSync(qlbKeychainService('openai-codex', `unclaimed:${stashId}`), QLB_KEYCHAIN_ACCOUNT);
      const index = readFileSync(join(stashDir, 'index', 'openai-codex', `${stashId}.json`), 'utf8');
      const writes = keychain.writes;
      keychain.unavailable = true;

      await assert.rejects(slots.ensureUnclaimedStash(doc, 2), CodexStashUnverifiable);
      assert.equal(keychain.writes, writes);
      assert.equal(existsSync(join(stashDir, `${stashId}.json`)), false);
      assert.equal(readFileSync(join(stashDir, 'index', 'openai-codex', `${stashId}.json`), 'utf8'), index);
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('a body with another fingerprint fails closed and is not replaced', async () => {
    const h = fixture();
    try {
      const stashDir = join(h.home, 'stash');
      const slots = new CodexSlots({ keychain: h.keychain, stashDir });
      const doc = parsedDocument('expected-unknown-refresh');
      const other = parsedDocument('other-unknown-refresh');
      const fp = codexFingerprint(doc);
      const stashId = 'mismatched-stash-unknown';
      await slots.stashUnclaimedDurably(stashId, other, fp, planImportActiveCodex(doc).slotId!);
      const before = h.keychain.getSync(qlbKeychainService('openai-codex', `unclaimed:${stashId}`), QLB_KEYCHAIN_ACCOUNT);

      await assert.rejects(slots.ensureUnclaimedStash(doc, 2), CodexStashUnverifiable);
      assert.equal(h.keychain.getSync(qlbKeychainService('openai-codex', `unclaimed:${stashId}`), QLB_KEYCHAIN_ACCOUNT), before);
      assert.equal(readdirSync(join(stashDir, 'index', 'openai-codex')).length, 1);
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('an emergency stash paused after the body and before the index is found by a concurrent locked consume, which adopts it and sends no POST', async () => {
    const h = fixture();
    let bodyWritten!: () => void;
    const bodyReady = new Promise<void>((resolve) => { bodyWritten = resolve; });
    let continueIndex!: () => void;
    const indexMayContinue = new Promise<void>((resolve) => { continueIndex = resolve; });
    try {
      const accountId = planImportActiveCodex(parsedDocument()).slotId;
      const successor = parsedDocument('emergency-successor');
      const slots = new CodexSlots({
        keychain: h.keychain,
        stashDir: join(h.home, 'stash'),
        emergencyStashAfterBody: async () => { bodyWritten(); await indexMayContinue; },
      });
      const write = slots.stashSuccessorEmergency(accountId, successor, codexFingerprint(parsedDocument('predecessor')), 1);
      await bodyReady;

      // findStashedSuccessor is the consume-path operation that skips its POST.
      const found = await slots.findStashedSuccessor(accountId, codexFingerprint(parsedDocument('predecessor')), parsedDocument('predecessor'));
      assert.equal(found?.document.tokens.refresh_token, 'emergency-successor');
      continueIndex();
      await write;
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('an emergency stash killed before the index is discovered from its file and adopted', async () => {
    const h = fixture();
    let bodyWritten!: () => void;
    const bodyReady = new Promise<void>((resolve) => { bodyWritten = resolve; });
    let continueIndex!: () => void;
    const indexMayContinue = new Promise<void>((resolve) => { continueIndex = resolve; });
    try {
      const accountId = planImportActiveCodex(parsedDocument()).slotId;
      const predecessor = codexFingerprint(parsedDocument('predecessor'));
      const slots = new CodexSlots({
        keychain: h.keychain,
        stashDir: join(h.home, 'stash'),
        emergencyStashAfterBody: async () => { bodyWritten(); await indexMayContinue; },
      });
      const interruptedOwner = slots.stashSuccessorEmergency(accountId, parsedDocument('emergency-successor'), predecessor, 1);
      await bodyReady;

      const recovered = await new CodexSlots({ keychain: h.keychain, stashDir: join(h.home, 'stash') })
        .findStashedSuccessor(accountId, predecessor, otherHead);
      assert.equal(recovered?.document.tokens.refresh_token, 'emergency-successor');
      continueIndex();
      await interruptedOwner;
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it("the owner's later index write after a concurrent adoption is harmless (EEXIST is success; no second body)", async () => {
    const h = fixture();
    let bodyWritten!: () => void;
    const bodyReady = new Promise<void>((resolve) => { bodyWritten = resolve; });
    let continueIndex!: () => void;
    const indexMayContinue = new Promise<void>((resolve) => { continueIndex = resolve; });
    try {
      const accountId = planImportActiveCodex(parsedDocument()).slotId;
      const predecessor = codexFingerprint(parsedDocument('predecessor'));
      const stashDir = join(h.home, 'stash');
      const slots = new CodexSlots({
        keychain: h.keychain,
        stashDir,
        emergencyStashAfterBody: async () => { bodyWritten(); await indexMayContinue; },
      });
      const owner = slots.stashSuccessorEmergency(accountId, parsedDocument('emergency-successor'), predecessor, 1);
      await bodyReady;
      const adopted = await slots.findStashedSuccessor(accountId, predecessor, otherHead);
      assert.ok(adopted);
      continueIndex();
      await owner;
      assert.equal(readdirSync(stashDir).filter((name) => name.endsWith('.json')).length, 1);
      assert.equal(readdirSync(join(stashDir, 'index', 'openai-codex')).length, 1);
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('a -lost- reservation is never deleted as bodyless', async () => {
    const h = fixture();
    try {
      const accountId = planImportActiveCodex(parsedDocument()).slotId;
      const stashDir = join(h.home, 'stash');
      const slots = new CodexSlots({ keychain: h.keychain, stashDir });
      const { stashId } = await slots.stashSuccessorEmergency(
        accountId, parsedDocument('emergency-successor'), codexFingerprint(parsedDocument('predecessor')), 1,
      );
      rmSync(join(stashDir, `${stashId}.json`));

      assert.equal(await slots.findStashedSuccessor(accountId, codexFingerprint(parsedDocument('predecessor')), parsedDocument('predecessor')), null);
      assert.equal(existsSync(join(stashDir, 'index', 'openai-codex', `${stashId}.json`)), true);
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('an emergency stash leaves no second link to the body after it returns', async () => {
    const h = fixture();
    try {
      const accountId = planImportActiveCodex(parsedDocument()).slotId;
      const stashDir = join(h.home, 'stash');
      const slots = new CodexSlots({ keychain: h.keychain, stashDir });
      const { stashId } = await slots.stashSuccessorEmergency(
        accountId, parsedDocument('emergency-successor'), codexFingerprint(parsedDocument('predecessor')), 1,
      );

      assert.deepEqual(readdirSync(stashDir).filter((name) => name !== 'index').sort(), [`${stashId}.json`]);
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('an orphan -lost- stash that cannot be read fails closed instead of reporting no successor', async () => {
    const h = fixture();
    const stashDir = join(h.home, 'stash');
    const orphan = join(stashDir, 'unreadable-lost-deadbeef.json');
    try {
      const accountId = planImportActiveCodex(parsedDocument()).slotId;
      mkdirSync(stashDir, { recursive: true, mode: 0o700 });
      writeFileSync(orphan, '{}', { mode: 0o600 });
      chmodSync(orphan, 0o000);

      const slots = new CodexSlots({ keychain: h.keychain, stashDir });
      await assert.rejects(
        slots.findStashedSuccessor(accountId, codexFingerprint(parsedDocument('predecessor')), parsedDocument('predecessor')),
        /unclaimed credential unavailable/,
      );
      assert.equal(existsSync(orphan), true);
    } finally {
      try { chmodSync(orphan, 0o600); } catch { /* already removed */ }
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('a partial temp file is never read as a stash', async () => {
    const h = fixture();
    try {
      const accountId = planImportActiveCodex(parsedDocument()).slotId;
      const stashDir = join(h.home, 'stash');
      mkdirSync(stashDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(stashDir, 'anything-lost-deadbeef.json.tmp'), '{', { mode: 0o600 });

      const slots = new CodexSlots({ keychain: h.keychain, stashDir });
      assert.equal(await slots.findStashedSuccessor(accountId, codexFingerprint(parsedDocument('predecessor')), parsedDocument('predecessor')), null);
      assert.equal(existsSync(join(stashDir, 'index')), false);
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('an unparseable orphan -lost- stash is neither adopted nor deleted', async () => {
    const h = fixture();
    try {
      const accountId = planImportActiveCodex(parsedDocument()).slotId;
      const stashDir = join(h.home, 'stash');
      const orphan = join(stashDir, 'corrupt-lost-deadbeef.json');
      mkdirSync(stashDir, { recursive: true, mode: 0o700 });
      writeFileSync(orphan, '{', { mode: 0o600 });

      const slots = new CodexSlots({ keychain: h.keychain, stashDir });
      assert.equal(await slots.findStashedSuccessor(accountId, codexFingerprint(parsedDocument('predecessor')), parsedDocument('predecessor')), null);
      assert.equal(existsSync(orphan), true);
      assert.equal(existsSync(join(stashDir, 'index')), false);
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('an orphan -lost- stash for another account is neither adopted nor deleted', async () => {
    const h = fixture();
    let bodyWritten!: () => void;
    const bodyReady = new Promise<void>((resolve) => { bodyWritten = resolve; });
    let continueIndex!: () => void;
    const indexMayContinue = new Promise<void>((resolve) => { continueIndex = resolve; });
    try {
      const accountId = planImportActiveCodex(parsedDocument()).slotId;
      const otherAccountId = planImportActiveCodex(parsedDocumentWithAccountIds('other-account', 'other-account')).slotId;
      const stashDir = join(h.home, 'stash');
      const slots = new CodexSlots({
        keychain: h.keychain,
        stashDir,
        emergencyStashAfterBody: async () => { bodyWritten(); await indexMayContinue; },
      });
      const owner = slots.stashSuccessorEmergency(
        otherAccountId, parsedDocumentWithAccountIds('other-account', 'other-account'), codexFingerprint(parsedDocument('predecessor')), 1,
      );
      await bodyReady;

      assert.equal(await slots.findStashedSuccessor(accountId, codexFingerprint(parsedDocument('predecessor')), parsedDocument('predecessor')), null);
      assert.equal(readdirSync(stashDir).filter((name) => name.endsWith('.json')).length, 1);
      assert.equal(existsSync(join(stashDir, 'index')), false);
      continueIndex();
      await owner;
    } finally {
      h.store.close();
      rmSync(h.home, { recursive: true, force: true });
    }
  });

  it('runs codex import-active --dry-run from CODEX_HOME without creating QLB state', () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-codex-import-home-'));
    const codexHome = mkdtempSync(join(tmpdir(), 'qlb-codex-import-auth-'));
    try {
      writeFileSync(join(codexHome, 'auth.json'), JSON.stringify(document()), { mode: 0o600 });
      const result = spawnSync(process.execPath, [join(__dirname, '..', 'src', 'cli.js'), 'codex', 'import-active', '--dry-run', '--json'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          QLB_TEST_MODE: '1',
          QLB_HOME: home,
          HOME: home,
          CODEX_HOME: codexHome,
        },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), {
        chatgptUserId: 'fixture-user',
        accountId: 'fixture-account',
        slotId: 'fixture-user:fixture-account',
        dryRun: true,
      });
      assert.equal(existsSync(join(home, '.qlb')), false, 'dry run must not create QLB state');
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(codexHome, { recursive: true, force: true });
    }
  });
});

describe('Codex stash file fallback durability', () => {
  class RefusingKeychain extends MockKeychain {
    refusing = true;
    beforeRefusal?: () => void;

    override setSync(service: string, account: string, value: string): void {
      if (!this.refusing) return super.setSync(service, account, value);
      this.beforeRefusal?.();
      throw new Error('fixture Keychain write refused');
    }
  }

  const successor = parsedDocument('successor');
  const successorFp = codexFingerprint(successor);
  const accountId = planImportActiveCodex(successor).slotId;
  const body = JSON.stringify({ credential: successor, consumedFp: successorFp });

  const fallbackWriters = [
    {
      name: 'a new stash',
      stashId: 'new-stash',
      keepsUnsynced: true,
      reserve: async (_root: string) => {},
      write: (slots: CodexSlots) => slots.stashUnclaimedDurably('new-stash', successor, successorFp, accountId),
    },
    {
      name: 'a reserved stash',
      stashId: 'reserved-stash-unknown',
      keepsUnsynced: false,
      reserve: async (root: string) => {
        await recordStash(root, {
          provider: 'openai-codex', accountId, stashId: 'reserved-stash-unknown', consumedFp: successorFp,
          location: 'keychain', createdAt: 1,
        });
      },
      write: (slots: CodexSlots) => slots.ensureUnclaimedStash(successor, 2),
    },
  ];
  const writers = [
    ...fallbackWriters,
    {
      name: 'an emergency stash',
      keepsUnsynced: true,
      reserve: async (_root: string) => {},
      write: (slots: CodexSlots) => slots.stashSuccessorEmergency(accountId, successor, successorFp, 2),
    },
  ];

  const syncTargets = [
    {
      name: 'body',
      inodes: (_home: string, root: string) => bodyFiles(root).map((name) => statSync(join(root, name)).ino),
    },
    { name: 'stash directory', directory: true, inodes: (_home: string, root: string) => [statSync(root).ino] },
    { name: 'stash directory parent', directory: true, inodes: (home: string, _root: string) => [statSync(home).ino] },
  ];

  async function withRefusingKeychain(
    run: (h: { home: string; root: string; keychain: RefusingKeychain; slots: CodexSlots }) => Promise<void>,
  ): Promise<void> {
    const home = mkdtempSync(join(tmpdir(), 'qlb-codex-stash-fallback-'));
    const root = join(home, 'unclaimed');
    const keychain = new RefusingKeychain();
    try {
      await run({ home, root, keychain, slots: new CodexSlots({ keychain, stashDir: root }) });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  async function beforeEachSync(t: TestContext, hook: (inode: number) => void): Promise<void> {
    const handle = await open(tmpdir(), 'r');
    const prototype = Object.getPrototypeOf(handle) as FileHandle;
    await handle.close();
    const sync = prototype.sync;
    t.mock.method(prototype, 'sync', async function (this: FileHandle) {
      hook(fstatSync(this.fd).ino);
      await sync.call(this);
    });
  }

  function onBodyOpen(t: TestContext, root: string, change: (handle: FileHandle) => void): void {
    const fsPromises = require('node:fs/promises') as { open: typeof open };
    const originalOpen = fsPromises.open;
    t.mock.method(fsPromises, 'open', async (...args: Parameters<typeof open>) => {
      const handle = await originalOpen(...args);
      if (dirname(String(args[0])) === root && args[1] === 'wx') change(handle);
      return handle;
    });
  }

  function failAfter(handle: FileHandle, step: 'sync' | 'close'): void {
    const original = handle[step].bind(handle);
    handle[step] = async () => {
      await original();
      throw new Error(`fixture ${step} failed`);
    };
  }

  function failPublication(t: TestContext, root: string): void {
    const fsPromises = require('node:fs/promises') as { link: typeof link };
    const originalLink = fsPromises.link;
    t.mock.method(fsPromises, 'link', async (...args: Parameters<typeof link>) => {
      if (dirname(String(args[1])) === root) throw new Error('fixture link failed');
      await originalLink(...args);
    });
  }

  function assertOnlyUnpublishedBody(root: string, expected: string, published: readonly string[] = []): void {
    const unpublished = bodyFiles(root).filter((name) => !name.endsWith('.json'));
    assert.deepEqual(unpublished.map((name) => readFileSync(join(root, name), 'utf8')), [expected]);
    assert.equal(statSync(join(root, unpublished[0])).mode & 0o777, 0o600);
    assert.deepEqual(bodyFiles(root).filter((name) => name.endsWith('.json')), published);
  }

  function bodyFiles(root: string): string[] {
    return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
  }

  async function assertOnlyReadableBody(root: string, slots: CodexSlots): Promise<string> {
    const [name, ...others] = bodyFiles(root);
    assert.deepEqual(others, []);
    assert.match(name, /\.json$/);
    assert.equal((await slots.readUnclaimedDurable(name.slice(0, -'.json'.length))).fingerprint, successorFp);
    return join(root, name);
  }

  for (const writer of writers) {
    it(`${writer.name} reaches disk whole before its name exists, and its name before success`, async (t) => {
      await withRefusingKeychain(async ({ home, root, slots }) => {
        await writer.reserve(root);
        const bodySyncs: { contents: string; published: boolean }[] = [];
        const namesAtRootSync: string[][] = [];
        const namesAtHomeSync: string[][] = [];
        await beforeEachSync(t, (inode) => {
          const names = bodyFiles(root);
          if (inode === statSync(root).ino) namesAtRootSync.push(names);
          if (inode === statSync(home).ino) namesAtHomeSync.push(readdirSync(home));
          const synced = names.find((name) => statSync(join(root, name)).ino === inode);
          if (synced) {
            bodySyncs.push({
              contents: readFileSync(join(root, synced), 'utf8'),
              published: names.some((name) => name.endsWith('.json')),
            });
          }
        });

        await writer.write(slots);

        const published = await assertOnlyReadableBody(root, slots);
        assert.deepEqual(bodySyncs, [{ contents: body, published: false }]);
        assert.deepEqual(namesAtRootSync.at(-1), [basename(published)]);
        assert.deepEqual(namesAtHomeSync.at(-1), ['unclaimed']);
        assert.equal(statSync(published).mode & 0o777, 0o600);
      });
    });

    for (const target of syncTargets) {
      if (writer.keepsUnsynced && 'directory' in target) {
        it(`${writer.name} whose ${target.name} sync fails is kept, not durably synced, and warns`, async (t) => {
          await withRefusingKeychain(async ({ home, root, slots }) => {
            await writer.reserve(root);
            await beforeEachSync(t, (inode) => {
              if (target.inodes(home, root).includes(inode)) throw new Error('fixture sync failed');
            });
            const warnings = t.mock.method(console, 'warn', () => {});

            assert.notEqual((await writer.write(slots) as { sync?: string }).sync, 'synced');
            assert.ok(warnings.mock.calls.some((call) => String(call.arguments[0]).includes('is kept')));
            await assertOnlyReadableBody(root, slots);
          });
        });
        continue;
      }
      it(`${writer.name} whose ${target.name} sync fails is not reported stashed, but its only copy is kept`, async (t) => {
        await withRefusingKeychain(async ({ home, root, slots }) => {
          await writer.reserve(root);
          await beforeEachSync(t, (inode) => {
            if (target.inodes(home, root).includes(inode)) throw new Error('fixture sync failed');
          });

          await assert.rejects(writer.write(slots));
          await assertOnlyReadableBody(root, slots);
        });
      });
    }

    for (const steps of [['close'], ['sync', 'close']] as const) {
      it(`${writer.name} whose body ${steps.join(' and ')} fails is not reported stashed, but its only copy is kept`, async (t) => {
        await withRefusingKeychain(async ({ root, slots }) => {
          await writer.reserve(root);
          onBodyOpen(t, root, (handle) => { for (const step of steps) failAfter(handle, step); });

          await assert.rejects(writer.write(slots));
          await assertOnlyReadableBody(root, slots);
        });
      });
    }

    it(`${writer.name} cut short by a failed write keeps the bytes it wrote, unpublished`, async (t) => {
      await withRefusingKeychain(async ({ root, slots }) => {
        await writer.reserve(root);
        const written = body.slice(0, -1);
        onBodyOpen(t, root, (handle) => {
          const writeFile = handle.writeFile.bind(handle);
          handle.writeFile = async () => {
            await writeFile(written, 'utf8');
            throw new Error('fixture write failed');
          };
        });

        await assert.rejects(writer.write(slots));
        assertOnlyUnpublishedBody(root, written);
      });
    });

    it(`${writer.name} that cannot be published keeps its only copy, unpublished`, async (t) => {
      await withRefusingKeychain(async ({ root, slots }) => {
        await writer.reserve(root);
        failPublication(t, root);

        await assert.rejects(writer.write(slots));
        assertOnlyUnpublishedBody(root, body);
      });
    });

    it(`${writer.name} that cannot be published is found by a later pass once its writer has ended`, async (t) => {
      await withRefusingKeychain(async ({ root, keychain, slots }) => {
        await writer.reserve(root);
        failPublication(t, root);
        await assert.rejects(writer.write(slots));
        t.mock.restoreAll();
        const [temporary] = bodyFiles(root);
        renameSync(join(root, temporary), join(root, temporary.replace(`.tmp.${process.pid}.`, `.tmp.${deadPid()}.`)));

        const later = new CodexSlots({ keychain, stashDir: root });
        if (writer.name === 'a reserved stash') {
          assert.deepEqual(await later.ensureUnclaimedStash(successor, 3), { stashId: 'reserved-stash-unknown', created: false });
        } else {
          assert.equal((await later.findStashedSuccessor(accountId, successorFp, otherHead))?.document.tokens.refresh_token, successor.tokens.refresh_token);
        }
        assert.deepEqual(bodyFiles(root).filter((name) => !name.endsWith('.json')), []);
      });
    });

    it(`${writer.name} never removes a temp file another writer created`, async (t) => {
      await withRefusingKeychain(async ({ root, slots }) => {
        await writer.reserve(root);
        const fsPromises = require('node:fs/promises') as { open: typeof open };
        const originalOpen = fsPromises.open;
        t.mock.method(fsPromises, 'open', async (...args: Parameters<typeof open>) => {
          const path = String(args[0]);
          if (dirname(path) === root && args[1] === 'wx') writeFileSync(path, 'another writer', { mode: 0o600 });
          return await originalOpen(...args);
        });

        await assert.rejects(writer.write(slots));
        assert.deepEqual(bodyFiles(root).map((name) => readFileSync(join(root, name), 'utf8')), ['another writer']);
      });
    });
  }

  for (const reserved of [false, true]) {
    for (const target of syncTargets) {
      const name = `${reserved ? 'a reserved' : 'a new'} stash left by a failed ${target.name} sync`;

      it(`${name} is not reported stashed on retry until that sync succeeds`, async (t) => {
        await withRefusingKeychain(async ({ home, root, keychain, slots }) => {
          if (reserved) await fallbackWriters[1].reserve(root);
          let failing = true;
          let synced = false;
          await beforeEachSync(t, (inode) => {
            if (!target.inodes(home, root).includes(inode)) return;
            if (failing) throw new Error('fixture sync failed');
            synced = true;
          });

          await assert.rejects(slots.ensureUnclaimedStash(successor, 2));
          const later = new CodexSlots({ keychain, stashDir: root });
          await assert.rejects(later.ensureUnclaimedStash(successor, 3), /unable to persist unclaimed credential/);
          failing = false;
          const retried = await later.ensureUnclaimedStash(successor, 4);

          assert.equal(retried.created, false);
          assert.equal(synced, true);
          assert.equal(basename(await assertOnlyReadableBody(root, slots)), `${retried.stashId}.json`);
        });
      });
    }
  }

  it('a successor search in the writing process waits out a body still being written', async (t) => {
    await withRefusingKeychain(async ({ root, keychain, slots }) => {
      const fsPromises = require('node:fs/promises') as { link: typeof link };
      const originalLink = fsPromises.link;
      let searched: Promise<unknown> | undefined;
      t.mock.method(fsPromises, 'link', async (...args: Parameters<typeof link>) => {
        if (!searched && dirname(String(args[1])) === root) {
          searched = new CodexSlots({ keychain, stashDir: root }).findStashedSuccessor(accountId, successorFp, otherHead).catch((error: Error) => error.message);
          await searched;
        }
        await originalLink(...args);
      });

      assert.deepEqual(await slots.stashUnclaimedDurably('in-flight', successor, successorFp, accountId), { stashId: 'in-flight', location: 'file', sync: 'synced' });
      assert.equal(await searched, 'unclaimed credential unavailable');
    });
  });

  it('a temp older than any live write is recovered even when its pid now names a live process', async (t) => {
    await withRefusingKeychain(async ({ root, keychain, slots }) => {
      failPublication(t, root);
      await assert.rejects(slots.stashUnclaimedDurably('stale-stash', successor, successorFp, accountId));
      t.mock.restoreAll();
      const unrelated = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' });
      try {
        const [left] = bodyFiles(root);
        const temporary = join(root, left.replace(`.tmp.${process.pid}.`, `.tmp.${unrelated.pid}.`));
        renameSync(join(root, left), temporary);
        const longAgo = new Date(Date.now() - 5 * 60_000);
        utimesSync(temporary, longAgo, longAgo);

        const found = await new CodexSlots({ keychain, stashDir: root }).findStashedSuccessor(accountId, successorFp, otherHead);

        assert.equal(found?.stashId, 'stale-stash');
        assert.deepEqual(bodyFiles(root), ['stale-stash.json']);
      } finally {
        unrelated.kill();
      }
    });
  });

  it('a stash whose writer is still running keeps its row and temp, and the successor search fails closed', async (t) => {
    await withRefusingKeychain(async ({ root, keychain, slots }) => {
      failPublication(t, root);
      await assert.rejects(slots.stashUnclaimedDurably('running-stash', successor, successorFp, accountId));
      t.mock.restoreAll();
      const writer = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' });
      try {
        const [left] = bodyFiles(root);
        const temporary = left.replace(`.tmp.${process.pid}.`, `.tmp.${writer.pid}.`);
        renameSync(join(root, left), join(root, temporary));

        await assert.rejects(new CodexSlots({ keychain, stashDir: root }).findStashedSuccessor(accountId, successorFp, otherHead), /unavailable/);

        assert.equal(readFileSync(join(root, temporary), 'utf8'), body);
        assert.deepEqual((await listStashes(root, 'openai-codex')).map((entry) => entry.stashId), ['running-stash']);
      } finally {
        writer.kill();
      }
    });
  });

  for (const writer of fallbackWriters) {
    it(`${writer.name} never overwrites a body that appears first, nor reports it as its own`, async () => {
      await withRefusingKeychain(async ({ root, keychain, slots }) => {
        const first = join(root, `${writer.stashId}.json`);
        await writer.reserve(root);
        keychain.beforeRefusal = () => writeFileSync(first, 'first writer', { mode: 0o600 });

        await assert.rejects(writer.write(slots), /unable to persist unclaimed credential/);
        assert.equal(readFileSync(first, 'utf8'), 'first writer');
        assertOnlyUnpublishedBody(root, body, [basename(first)]);

        assert.equal(await new CodexSlots({ keychain, stashDir: root }).findStashedSuccessor(accountId, 'sha256:another-lineage', otherHead), null);
        assertOnlyUnpublishedBody(root, body, [basename(first)]);
      });
    });
  }

  function refreshing(slots: CodexSlots, keychain: RefusingKeychain) {
    const predecessor = parsedDocument('predecessor');
    keychain.refusing = false;
    slots.writeSlot(accountId, predecessor, predecessor);
    keychain.refusing = true;
    const spent: unknown[] = [];
    const consume = () => consumeCodexSlot({
      accountId, snapshot: predecessor, trigger: 'scheduled', force: true, slots,
      transport: async (request) => {
        spent.push(JSON.parse(String(request.body)).refresh_token);
        return { status: 200, body: JSON.stringify({ refresh_token: 'rotated' }) };
      },
    });
    return { spent, consume };
  }

  it('a successor reaches the file fallback on a filesystem that refuses chmod, and warns', async (t) => {
    await withRefusingKeychain(async ({ root, slots }) => {
      const refuse = () => { throw Object.assign(new Error('fixture chmod refusal'), { code: 'EPERM' }); };
      const fs = require('node:fs') as typeof import('node:fs');
      t.mock.method(fs, 'chmodSync', refuse);
      t.mock.method(fs, 'fchmodSync', refuse);
      t.mock.method(fs.promises, 'chmod', async () => refuse());
      const warnings = t.mock.method(console, 'warn', () => {});
      await slots.stashUnclaimedDurably('new-stash', successor, successorFp, accountId);
      assert.deepEqual(bodyFiles(root), ['new-stash.json']);
      assert.ok(warnings.mock.callCount() >= 1);
    });
  });

  it('a refreshed login whose stash fails to close is adopted by the next consume, without a second request', async (t) => {
    await withRefusingKeychain(async ({ root, keychain, slots }) => {
      const { spent, consume } = refreshing(slots, keychain);
      let failing = true;
      onBodyOpen(t, root, (handle) => { if (failing) failAfter(handle, 'close'); });

      assert.equal((await consume()).status, 'successor-unpersisted');
      keychain.refusing = false;
      failing = false;
      const recovered = await consume();

      assert.deepEqual(spent, ['predecessor']);
      assert.equal(recovered.status, 'fresh');
      assert.equal(slots.readSlot(accountId, { fresh: true }).document.tokens.refresh_token, 'rotated');
    });
  });

  for (const target of syncTargets) {
    it(`a refreshed login left by a failed ${target.name} sync is reported stashed, and a later consume adopts nothing until that sync succeeds`, async (t) => {
      await withRefusingKeychain(async ({ home, root, keychain, slots }) => {
        const { spent, consume } = refreshing(slots, keychain);
        let failing = true;
        let synced = false;
        await beforeEachSync(t, (inode) => {
          if (!target.inodes(home, root).includes(inode)) return;
          if (failing) throw new Error('fixture sync failed');
          synced = true;
        });

        assert.equal((await consume()).status, target.name === 'body' ? 'successor-unpersisted' : 'stashed');
        assert.equal((await consume()).status, 'transient');
        failing = false;
        assert.equal((await consume()).status, 'stashed');

        assert.equal(synced, true);
        assert.deepEqual(spent, ['predecessor']);
        assert.equal(slots.readSlot(accountId, { fresh: true }).document.tokens.refresh_token, 'predecessor');
      });
    });
  }

  it('an orphan -lost- stash its killed writer never synced is synced before recovery returns it', async (t) => {
    await withRefusingKeychain(async ({ home, root, slots }) => {
      mkdirSync(root, { mode: 0o700 });
      writeFileSync(join(root, 'killed-lost-deadbeef.json'), body, { mode: 0o600 });
      const synced = new Set<string>();
      await beforeEachSync(t, (inode) => {
        for (const target of syncTargets) if (target.inodes(home, root).includes(inode)) synced.add(target.name);
      });

      const found = await slots.findStashedSuccessor(accountId, successorFp, otherHead);

      assert.equal(found?.stashId, 'killed-lost-deadbeef');
      assert.deepEqual([...synced].sort(), syncTargets.map((target) => target.name).sort());
    });
  });
});

describe('a Codex stash whose index fails keeps its successor (SAN-258)', () => {
  const accountId = planImportActiveCodex(parsedDocument('successor')).slotId;
  const successor = parsedDocument('successor');
  const successorFp = codexFingerprint(successor);
  const consumedFp = codexFingerprint(parsedDocument('predecessor'));

  async function withStashRoot(run: (h: { root: string; keychain: MockKeychain; slots: CodexSlots }) => Promise<void>): Promise<void> {
    const home = mkdtempSync(join(tmpdir(), 'qlb-codex-index-fails-'));
    const root = join(home, 'unclaimed');
    const keychain = new MockKeychain();
    try {
      await run({ root, keychain, slots: new CodexSlots({ keychain, stashDir: root }) });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  function inKeychain(keychain: MockKeychain, stashId: string): boolean {
    try {
      keychain.getSync(qlbKeychainService('openai-codex', `unclaimed:${stashId}`), QLB_KEYCHAIN_ACCOUNT);
      return true;
    } catch {
      return false;
    }
  }

  async function failIndexDirectorySyncs(t: TestContext, root: string): Promise<void> {
    const handle = await open(tmpdir(), 'r');
    const prototype = Object.getPrototypeOf(handle) as FileHandle;
    await handle.close();
    const sync = prototype.sync;
    t.mock.method(prototype, 'sync', async function (this: FileHandle) {
      const inode = fstatSync(this.fd).ino;
      for (const dir of [join(root, 'index'), join(root, 'index', 'openai-codex')]) {
        if (existsSync(dir) && statSync(dir).ino === inode) throw Object.assign(new Error('fixture EIO'), { code: 'EIO' });
      }
      await sync.call(this);
    });
  }

  function failIndexWrites(t: TestContext, root: string): void {
    const fsPromises = require('node:fs/promises') as Record<'link' | 'rename', (from: string, to: string) => Promise<void>>;
    const index = join(root, 'index', 'openai-codex');
    for (const name of ['link', 'rename'] as const) {
      const original = fsPromises[name];
      t.mock.method(fsPromises, name, async (from: string, to: string) => {
        if (dirname(String(to)) === index) throw Object.assign(new Error('fixture EIO'), { code: 'EIO' });
        await original(from, to);
      });
    }
  }

  function anthropicReader(root: string): ClaudeSlots {
    const keychain = new MockKeychain();
    return new ClaudeSlots({
      backend: {
        get: async (service, account) => keychain.getSync(service, account),
        set: async (service, account, value) => keychain.setSync(service, account, value),
        delete: async (service, account) => keychain.deleteSync(service, account),
      },
      repository: new InMemoryClaudeSlotRepository(),
      stashDir: root,
      warn: () => {},
    });
  }

  it('a successor whose index row cannot be synced is stored in a file its row names, never in the Keychain behind that row', async (t) => {
    await withStashRoot(async ({ root, keychain, slots }) => {
      await failIndexDirectorySyncs(t, root);
      t.mock.method(console, 'warn', () => {});

      assert.deepEqual(await slots.stashUnclaimedDurably('index-eio', successor, consumedFp, accountId), { stashId: 'index-eio', location: 'file', sync: 'synced' });
      assert.equal(inKeychain(keychain, 'index-eio'), false);
      assert.deepEqual((await listStashes(root, 'openai-codex')).map((entry) => entry.location), ['file']);
      const found = await new CodexSlots({ keychain, stashDir: root }).findStashedSuccessor(accountId, consumedFp, otherHead);
      assert.equal(found?.document.tokens.refresh_token, 'successor');
    });
  });

  it('a finished writer\'s row-less temp is left unpublished, so Anthropic discovery never reads it as its own', async () => {
    await withStashRoot(async ({ root, slots }) => {
      const stashId = '2026-12-02T10-57-08.719Z-123-0123456789abcdef01234567';
      mkdirSync(root, { recursive: true, mode: 0o700 });
      const temporary = join(root, `.${stashId}.tmp.${deadPid()}.0123456789abcdef`);
      writeFileSync(temporary, JSON.stringify({ credential: successor, consumedFp }), { mode: 0o600 });

      assert.equal(await slots.findStashedSuccessor(accountId, consumedFp, otherHead), null);

      assert.equal(existsSync(join(root, `${stashId}.json`)), false);
      assert.equal(existsSync(temporary), true);
      assert.equal(await anthropicReader(root).newestUnusedIdentityStash('account-a'), null);
    });
  });

  it('a successor whose index cannot be written at all is never left as a row-less body that Anthropic discovery would read', async (t) => {
    await withStashRoot(async ({ root, slots }) => {
      failIndexWrites(t, root);

      await assert.rejects(slots.stashUnclaimedDurably('index-unwritable', successor, consumedFp, accountId), /unable to persist unclaimed credential/);
      assert.equal(existsSync(join(root, 'index-unwritable.json')), false);
      assert.equal(await anthropicReader(root).newestUnusedIdentityStash('account-a'), null);
    });
  });

  it('a reserved stash whose Keychain write fails names the file it falls back to', async () => {
    await withStashRoot(async ({ root, keychain, slots }) => {
      const stashId = `2026-12-02T00-00-00.000Z-1-${'0'.repeat(24)}-unknown`;
      await recordStash(root, {
        provider: 'openai-codex', accountId, stashId, consumedFp: successorFp, location: 'keychain', createdAt: 1,
      });
      const write = keychain.setSync.bind(keychain);
      keychain.setSync = (service, account, value) => {
        if (service.includes(':unclaimed:')) throw new Error('fixture Keychain write refused');
        write(service, account, value);
      };

      assert.deepEqual(await slots.ensureUnclaimedStash(successor, 2), { stashId, created: true });
      assert.deepEqual((await listStashes(root, 'openai-codex')).map((entry) => entry.location), ['file']);
      assert.equal(await anthropicReader(root).newestUnusedIdentityStash('account-a'), null);
    });
  });

  it('a -lost- body whose re-indexed row cannot be synced is still found', async (t) => {
    await withStashRoot(async ({ root, slots }) => {
      failIndexWrites(t, root);
      t.mock.method(console, 'warn', () => {});
      const { stashId } = await slots.stashSuccessorEmergency(accountId, successor, consumedFp, 1);
      t.mock.restoreAll();
      await failIndexDirectorySyncs(t, root);
      t.mock.method(console, 'warn', () => {});

      assert.equal((await slots.findStashedSuccessor(accountId, consumedFp, otherHead))?.stashId, stashId);
    });
  });

  it('an emergency stash whose index cannot be written still reports its stored body, which recovery adopts', async (t) => {
    await withStashRoot(async ({ root, keychain, slots }) => {
      failIndexWrites(t, root);
      t.mock.method(console, 'warn', () => {});

      const { stashId } = await slots.stashSuccessorEmergency(accountId, successor, consumedFp, 1);
      t.mock.restoreAll();
      const found = await new CodexSlots({ keychain, stashDir: root }).findStashedSuccessor(accountId, consumedFp, otherHead);
      assert.equal(found?.stashId, stashId);
    });
  });
});

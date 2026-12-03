import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, type TestContext } from 'node:test';

import { codexFingerprint, type CodexAuthDocument } from '../src/codex-auth';
import { consumeCodexSlot, type CodexConsumeEvent } from '../src/codex-consume';
import { CodexSlots, importActiveCodexSlot } from '../src/codex-slots';
import { MockKeychain, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService } from '../src/keychain';
import { openStore } from '../src/store';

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

const issued = { status: 200, body: JSON.stringify({ refresh_token: 'refresh-b', access_token: 'access-b' }) };
const successorFp = codexFingerprint(document('refresh-b', 'access-b'));

/** A Keychain that cannot hold unclaimed stashes, so every stash takes the file fallback. */
class NoUnclaimedKeychain extends MockKeychain {
  override setSync(service: string, account: string, value: string): void {
    if (service.includes(':unclaimed:')) throw new Error('fixture: unclaimed Keychain write refused');
    super.setSync(service, account, value);
  }
}

function managedFixture() {
  const home = mkdtempSync(join(tmpdir(), 'qlb-codex-slot-evidence-'));
  const store = openStore(join(home, 'qlb.db'));
  const keychain = new NoUnclaimedKeychain();
  const initial = document();
  const plan = importActiveCodexSlot(initial, { store, keychain, now: () => 1 });
  const stashDir = join(home, 'unclaimed');
  return {
    home, store, keychain, plan, initial, stashDir,
    slots: new CodexSlots({ keychain, stashDir, now: () => 1 }),
    slotFp: (slots: CodexSlots) => codexFingerprint(slots.readSlot(plan.slotId, { fresh: true }).document),
    rowFp: () => {
      const db = new DatabaseSync(store.dbPath, { readOnly: true });
      try {
        return (db.prepare('SELECT fingerprint FROM codex_slots WHERE account_id = ?').get(plan.slotId) as { fingerprint: string }).fingerprint;
      } finally { db.close(); }
    },
    stashBodies: () => (existsSync(stashDir) ? readdirSync(stashDir).filter((name) => name.endsWith('.json')) : []),
    close: () => { store.close(); rmSync(home, { recursive: true, force: true }); },
  };
}

/** Directory fsync fails (EIO) while `failing` is true; file content syncs still succeed. */
function failDirectorySyncs(t: TestContext): { failing: boolean; warnings: string[] } {
  const fsPromises = require('node:fs/promises') as typeof import('node:fs/promises');
  const state = { failing: true, warnings: [] as string[] };
  const realOpen = fsPromises.open;
  t.mock.method(fsPromises, 'open', async (...args: Parameters<typeof fsPromises.open>) => {
    const handle = await realOpen(...args);
    if (!state.failing || !(await handle.stat()).isDirectory()) return handle;
    return new Proxy(handle, {
      get(target, property) {
        if (property === 'sync') return async () => { throw Object.assign(new Error('fixture directory fsync failure'), { code: 'EIO' }); };
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  });
  t.mock.method(console, 'warn', (message: unknown) => { state.warnings.push(String(message)); });
  return state;
}

describe('a Codex slot read that the Keychain reports as missing', () => {
  const missing = () => Object.assign(new Error('keychain get failed: The specified item could not be found in the keychain.'), { status: 44 });
  const wrapped = () => new Error('keychain read failed', { cause: missing() });

  for (const [label, error] of [['macOS status 44', missing], ['a status 44 wrapped as a cause', wrapped]] as const) {
    it(`the first read (${label}) is slot-removed, with no POST`, async () => {
      let posts = 0;
      const result = await consumeCodexSlot({
        accountId: 'user-a:account-a', snapshot: document(), trigger: 'force', force: true,
        slots: { readSlot: () => { throw error(); }, writeSlot: () => {}, stashUnclaimed: () => 'unused' },
        holders: async () => [], now: () => 1,
        transport: async () => { posts += 1; return issued; },
      });
      assert.equal(result.status, 'slot-removed');
      assert.equal(posts, 0);
    });
  }

  it('the re-read after a rejected refresh token (status 44) is slot-removed', async () => {
    let reads = 0;
    const result = await consumeCodexSlot({
      accountId: 'user-a:account-a', snapshot: document(), trigger: 'force', force: true,
      slots: {
        readSlot: () => { reads += 1; if (reads > 1) throw missing(); return { document: document(), fingerprint: codexFingerprint(document()) }; },
        writeSlot: () => {}, stashUnclaimed: () => 'unused',
      },
      holders: async () => [], now: () => 1,
      transport: async () => ({ status: 400, body: JSON.stringify({ error: 'invalid_grant' }) }),
    });
    assert.equal(result.status, 'slot-removed');
  });

  it('the re-read after an issued successor (status 44) stashes it as consume-gate-slot-removed', async () => {
    let reads = 0;
    const events: CodexConsumeEvent[] = [];
    const result = await consumeCodexSlot({
      accountId: 'user-a:account-a', snapshot: document(), trigger: 'force', force: true,
      slots: {
        readSlot: () => { reads += 1; if (reads > 1) throw missing(); return { document: document(), fingerprint: codexFingerprint(document()) }; },
        writeSlot: () => {}, stashUnclaimed: () => 'fixture-stash',
      },
      holders: async () => [], now: () => 1, record: (event) => events.push(event),
      transport: async () => issued,
    });
    assert.equal(result.status, 'stashed');
    assert.deepEqual(events.map((event) => [event.kind, event.reason]), [['stash', 'consume-gate-slot-removed']]);
  });
});

describe('a Codex slot whose stored document is malformed', () => {
  it('consume reports slot-malformed, not transient, and sends no POST', async () => {
    const h = managedFixture();
    try {
      h.keychain.setSync(qlbKeychainService('openai-codex', h.plan.slotId), QLB_KEYCHAIN_ACCOUNT, '{not json');
      let posts = 0;
      const result = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'force', force: true, slots: h.slots, store: h.store,
        holders: async () => [], now: () => 2,
        transport: async () => { posts += 1; return issued; },
      });
      assert.equal(result.status, 'slot-malformed');
      assert.equal(posts, 0);
    } finally { h.close(); }
  });
});

describe('a Codex stash body that is linked but whose directory cannot be synced', () => {
  it('after the slot write: reports stashed with a kept warning, and never restores the spent predecessor over the successor', async (t) => {
    const h = managedFixture();
    try {
      (h.store as unknown as { db: DatabaseSync }).db.exec(`CREATE TRIGGER reject_post
        BEFORE UPDATE OF fingerprint ON codex_slots WHEN NEW.fingerprint != OLD.fingerprint
        BEGIN SELECT RAISE(FAIL, 'fixture metadata failure'); END;`);
      const sync = failDirectorySyncs(t);
      const result = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'force', force: true, slots: h.slots, store: h.store,
        holders: async () => [], now: () => 2, transport: async () => issued,
      });
      sync.failing = false;
      assert.equal(result.status, 'stashed');
      assert.equal(result.successorFailure, undefined);
      assert.ok(sync.warnings.some((line) => line.includes('is kept')), sync.warnings.join('\n'));
      assert.equal(h.stashBodies().length, 1, 'the successor body is on disk');
      assert.equal(h.slotFp(h.slots), successorFp, 'the slot still holds the successor');
      const found = await h.slots.findStashedSuccessor(h.plan.slotId, codexFingerprint(h.initial));
      assert.equal(found && codexFingerprint(found.document), successorFp, 'the kept body is found');
    } finally { h.close(); }
  });

  it('before the slot write: reports stashed and keeps the successor in the slot', async (t) => {
    const h = managedFixture();
    try {
      let dbPath = h.store.dbPath;
      const store = { get dbPath(): string { return dbPath; } };
      const sync = failDirectorySyncs(t);
      const result = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'force', force: true, slots: h.slots, store,
        holders: async () => [], now: () => 2,
        transport: async () => { dbPath = join(h.home, 'missing', 'qlb.db'); return issued; },
      });
      sync.failing = false;
      assert.equal(result.status, 'stashed');
      assert.equal(h.stashBodies().length, 1, 'the successor body is on disk');
      assert.equal(h.slotFp(h.slots), successorFp, 'the slot holds the successor as well');
    } finally { h.close(); }
  });

  it('after a lost lock: reports stashed-lock-lost, and the next consume adopts the kept body with no second POST', async (t) => {
    const h = managedFixture();
    try {
      let posted = false;
      let posts = 0;
      const sync = failDirectorySyncs(t);
      const first = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'force', force: true, slots: h.slots, store: h.store,
        holders: async () => [], now: () => 2,
        assertHeld: () => { if (posted) throw new Error('new owner holds the lock'); },
        transport: async () => { posts += 1; posted = true; return issued; },
      });
      sync.failing = false;
      assert.equal(first.status, 'stashed-lock-lost');
      assert.ok(sync.warnings.some((line) => line.includes('is kept')), sync.warnings.join('\n'));

      const next = await consumeCodexSlot({
        accountId: h.plan.slotId, snapshot: h.initial, trigger: 'scheduled', slots: h.slots, store: h.store,
        holders: async () => [], now: () => 3,
        transport: async () => { posts += 1; throw new Error('must adopt instead of POSTing'); },
      });
      assert.equal(next.status, 'fresh');
      assert.equal(posts, 1);
      assert.equal(h.slotFp(h.slots), successorFp);
      assert.equal(h.rowFp(), successorFp);
    } finally { h.close(); }
  });
});

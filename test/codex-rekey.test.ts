import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { observationConfigKey } from '../src/candidates';
import {
  applyCodexRekey,
  CodexAdmissionRefused,
  codexAdmission,
  ensureCodexSlotAccount,
  planCodexRekey,
  rekeyCodexAccounts,
} from '../src/codex-rekey';
import { platformKeychain, type KeychainBackend } from '../src/keychain';
import { failoverConfigKey } from '../src/overrides';
import { openStore, refreshLeaseName } from '../src/store';

function fixture(): { db: DatabaseSync; path: string; close: () => void } {
  const path = join(mkdtempSync(join(tmpdir(), 'qlb-codex-rekey-')), 'qlb.db');
  const store = openStore(path);
  return {
    db: (store as unknown as { db: DatabaseSync }).db,
    path,
    close: () => store.close(),
  };
}

function slot(db: DatabaseSync, accountId: string, chatgptAccountId: string): void {
  db.prepare(`INSERT INTO codex_slots (
    account_id, chatgpt_user_id, chatgpt_account_id, added_at
  ) VALUES (?, 'fixture-user', ?, 1)`).run(accountId, chatgptAccountId);
}

function account(db: DatabaseSync, id: string, provider: string | null): void {
  db.prepare(`INSERT INTO accounts (id, provider, label, status, created_at)
    VALUES (?, ?, 'fixture', 'active', 1)`).run(id, provider);
}

function plan(db: DatabaseSync, prospective?: { accountId: string; chatgptAccountId: string }) {
  return planCodexRekey(db, { now: 100, prospective });
}

function journal(db: DatabaseSync, store: string, state: string, detailJson: string): void {
  db.prepare(`INSERT INTO migrations (store, state, updated_at, detail_json)
    VALUES (?, ?, 1, ?)`)
    .run(store, state, detailJson);
}

function lease(db: DatabaseSync, accountId: string, until: number): void {
  db.prepare(`INSERT INTO leases (name, holder_pid, holder_id, until, generation)
    VALUES (?, 1, 'fixture', ?, 1)`)
    .run(refreshLeaseName(accountId), until);
}

function pollClaim(db: DatabaseSync, accountId: string, until: number | null): void {
  db.prepare(`INSERT INTO poll_claims (account_id, holder_id, claimed_at, until)
    VALUES (?, 'fixture', 1, ?)`)
    .run(accountId, until);
}

function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function applyPlan(db: DatabaseSync, now = 100): void {
  inTransaction(db, () => applyCodexRekey(db, plan(db), { now }));
}

function configs(db: DatabaseSync): Array<{ key: string; value: string | null }> {
  return db.prepare('SELECT key, value FROM config ORDER BY key').all() as Array<{ key: string; value: string | null }>;
}

function rekeyState(db: DatabaseSync): unknown[] {
  return [
    db.prepare('SELECT * FROM accounts ORDER BY id').all(),
    db.prepare('SELECT * FROM snapshots ORDER BY account_id, bucket').all(),
    db.prepare('SELECT * FROM overrides ORDER BY account_id, kind, session').all(),
    db.prepare('SELECT * FROM poll_claims ORDER BY account_id').all(),
    db.prepare('SELECT * FROM usage_polls ORDER BY provider, account_id').all(),
    db.prepare('SELECT * FROM leases ORDER BY name').all(),
    configs(db),
  ];
}

function plainRows(rows: object[]): object[] {
  return rows.map((row) => ({ ...row }));
}

function everyTableState(db: DatabaseSync): string {
  const tables = db.prepare(`SELECT name FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as Array<{ name: string }>;
  return JSON.stringify(tables.map(({ name }) => ({
    name,
    rows: db.prepare(`SELECT rowid, * FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`).all(),
  })));
}

describe('Codex rekey planner', () => {
  it('a bare row with one matching slot is a rename', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      assert.deepEqual(plan(f.db).moves, [{ from: 'bare', to: 'user:bare', kind: 'rename' }]);
    } finally { f.close(); }
  });

  it('a prospective slot counts as a slot', () => {
    const f = fixture();
    try {
      account(f.db, 'bare', 'openai-codex');
      assert.deepEqual(plan(f.db, { accountId: 'future-user:bare', chatgptAccountId: 'bare' }).moves, [
        { from: 'bare', to: 'future-user:bare', kind: 'rename' },
      ]);
    } finally { f.close(); }
  });

  it('no slot ⇒ no-slot', () => {
    const f = fixture();
    try {
      account(f.db, 'bare', 'openai-codex');
      assert.deepEqual(plan(f.db).skipped, [{ id: 'bare', reason: 'no-slot' }]);
    } finally { f.close(); }
  });

  it('a bare id shared by two slots ⇒ ambiguous', () => {
    const f = fixture();
    try {
      slot(f.db, 'first:bare', 'bare');
      slot(f.db, 'second:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      assert.deepEqual(plan(f.db).skipped, [{ id: 'bare', reason: 'ambiguous' }]);
    } finally { f.close(); }
  });

  it('codex-default maps only when exactly one slot exists', () => {
    const f = fixture();
    try {
      account(f.db, 'codex-default', 'openai-codex');
      assert.deepEqual(plan(f.db).skipped, [{ id: 'codex-default', reason: 'no-slot' }]);

      slot(f.db, 'user:bare', 'bare');
      assert.deepEqual(plan(f.db).moves, [{ from: 'codex-default', to: 'user:bare', kind: 'rename' }]);

      slot(f.db, 'other:other', 'other');
      assert.deepEqual(plan(f.db).skipped, [{ id: 'codex-default', reason: 'ambiguous' }]);
    } finally { f.close(); }
  });

  it('orphan codex-default snapshots and pins with one slot ⇒ orphan move', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      f.db.prepare(`INSERT INTO snapshots (account_id, bucket, fetched_at) VALUES ('codex-default', 'primary', 1)`).run();
      f.db.prepare(`INSERT INTO overrides (kind, account_id, session, until) VALUES ('pin', 'codex-default', 'fixture', 2)`).run();
      assert.deepEqual(plan(f.db).moves, [{ from: 'codex-default', to: 'user:bare', kind: 'orphan' }]);
    } finally { f.close(); }
  });

  it('an orphan id that is not provably Codex is ignored', () => {
    const f = fixture();
    try {
      f.db.prepare(`INSERT INTO snapshots (account_id, bucket, fetched_at) VALUES ('unknown', 'primary', 1)`).run();
      assert.deepEqual(plan(f.db), { moves: [], skipped: [] });
    } finally { f.close(); }
  });

  it('a NULL-provider codex row ⇒ no-provider', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', null);
      assert.deepEqual(plan(f.db).skipped, [{ id: 'bare', reason: 'no-provider' }]);
    } finally { f.close(); }
  });

  it('two candidates for one target: rename then merge', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      account(f.db, 'codex-default', 'openai-codex');
      assert.deepEqual(plan(f.db).moves, [
        { from: 'bare', to: 'user:bare', kind: 'rename' },
        { from: 'codex-default', to: 'user:bare', kind: 'merge' },
      ]);
    } finally { f.close(); }
  });

  it('recovery pending skips everything', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      account(f.db, 'codex-default', 'openai-codex');
      f.db.prepare(`INSERT INTO config (key, value) VALUES ('migrations.recovery_pending', '1')`).run();
      assert.deepEqual(plan(f.db), {
        moves: [],
        skipped: [
          { id: 'bare', reason: 'recovery-pending' },
          { id: 'codex-default', reason: 'recovery-pending' },
        ],
      });
    } finally { f.close(); }
  });

  it('a malformed journal row skips everything', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      account(f.db, 'codex-default', 'openai-codex');
      journal(f.db, 'pi-pool', 'QLB_OWNED', 'not-json');
      assert.deepEqual(plan(f.db).skipped, [
        { id: 'bare', reason: 'journal-untrusted' },
        { id: 'codex-default', reason: 'journal-untrusted' },
      ]);
    } finally { f.close(); }
  });

  it('an unknown store or state skips everything', () => {
    for (const row of [
      { store: 'unknown', state: 'QLB_OWNED' },
      { store: 'pi-pool', state: 'UNKNOWN' },
    ]) {
      const f = fixture();
      try {
        slot(f.db, 'user:bare', 'bare');
        account(f.db, 'bare', 'openai-codex');
        account(f.db, 'codex-default', 'openai-codex');
        journal(f.db, row.store, row.state, '{}');
        assert.deepEqual(plan(f.db).skipped, [
          { id: 'bare', reason: 'journal-untrusted' },
          { id: 'codex-default', reason: 'journal-untrusted' },
        ]);
      } finally { f.close(); }
    }
  });

  it('a journal provider mismatch skips everything', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      account(f.db, 'codex-default', 'openai-codex');
      journal(f.db, 'pi-pool', 'QLB_OWNED', JSON.stringify({
        accounts: [{ id: 'bare', provider: 'anthropic' }],
      }));
      assert.deepEqual(plan(f.db).skipped, [
        { id: 'bare', reason: 'journal-untrusted' },
        { id: 'codex-default', reason: 'journal-untrusted' },
      ]);
    } finally { f.close(); }
  });

  it('a trusted QLB_OWNED row naming the bare id ⇒ journal-named', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      journal(f.db, 'pi-pool', 'QLB_OWNED', JSON.stringify({ qlbAccountIds: ['bare'] }));
      assert.deepEqual(plan(f.db).skipped, [{ id: 'bare', reason: 'journal-named' }]);
    } finally { f.close(); }
  });

  it('a NATIVE row does not protect', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      journal(f.db, 'pi-pool', 'NATIVE', JSON.stringify({ qlbAccountIds: ['bare'] }));
      assert.deepEqual(plan(f.db).moves, [{ from: 'bare', to: 'user:bare', kind: 'rename' }]);
    } finally { f.close(); }
  });

  it('an orphan codex-default named by a trusted journal is skipped', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      f.db.prepare(`INSERT INTO snapshots (account_id, bucket, fetched_at)
        VALUES ('codex-default', 'primary', 1)`).run();
      journal(f.db, 'pi-pool', 'QLB_OWNED', JSON.stringify({ qlbAccountIds: ['codex-default'] }));
      assert.deepEqual(plan(f.db).skipped, [{ id: 'codex-default', reason: 'journal-named' }]);
    } finally { f.close(); }
  });

  it('an unrelated trusted cswap-consume CONSUMED row does not block', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      journal(f.db, 'cswap-anthropic', 'CONSUMED', '{}');
      assert.deepEqual(plan(f.db).moves, [{ from: 'bare', to: 'user:bare', kind: 'rename' }]);
    } finally { f.close(); }
  });

  it('a target owned by another provider ⇒ provider-mismatch', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      account(f.db, 'user:bare', 'anthropic');
      assert.deepEqual(plan(f.db).skipped, [{ id: 'bare', reason: 'provider-mismatch' }]);
    } finally { f.close(); }
  });

  it('a live lease on the source skips the account', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      account(f.db, 'codex-default', 'openai-codex');
      lease(f.db, 'bare', 101);
      assert.deepEqual(plan(f.db).skipped, [
        { id: 'bare', reason: 'in-use' },
        { id: 'codex-default', reason: 'in-use' },
      ]);
    } finally { f.close(); }
  });

  it('a poll claim with no end time counts as in use', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      pollClaim(f.db, 'bare', null);
      assert.deepEqual(plan(f.db).skipped, [{ id: 'bare', reason: 'in-use' }]);
    } finally { f.close(); }
  });

  it('a busy source skips every candidate for its target', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      account(f.db, 'codex-default', 'openai-codex');
      pollClaim(f.db, 'bare', 101);
      assert.deepEqual(plan(f.db).skipped, [
        { id: 'bare', reason: 'in-use' },
        { id: 'codex-default', reason: 'in-use' },
      ]);
    } finally { f.close(); }
  });

  it('a live poll claim on the target skips every candidate for it', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      account(f.db, 'codex-default', 'openai-codex');
      pollClaim(f.db, 'user:bare', 101);
      assert.deepEqual(plan(f.db).skipped, [
        { id: 'bare', reason: 'in-use' },
        { id: 'codex-default', reason: 'in-use' },
      ]);
    } finally { f.close(); }
  });

  it('a skipped first candidate turns the second into a rename', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      account(f.db, 'codex-default', 'openai-codex');
      journal(f.db, 'pi-pool', 'QLB_OWNED', JSON.stringify({ qlbAccountIds: ['bare'] }));
      assert.deepEqual(plan(f.db), {
        moves: [{ from: 'codex-default', to: 'user:bare', kind: 'rename' }],
        skipped: [{ id: 'bare', reason: 'journal-named' }],
      });
    } finally { f.close(); }
  });

  it('a self-target is not reported even when recovery is pending', () => {
    const f = fixture();
    try {
      slot(f.db, 'bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      f.db.prepare(`INSERT INTO config (key, value) VALUES ('migrations.recovery_pending', '1')`).run();
      assert.deepEqual(plan(f.db), { moves: [], skipped: [] });
    } finally { f.close(); }
  });

  it('a slot already on its own id produces no move and changes nothing', () => {
    const f = fixture();
    try {
      slot(f.db, 'bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      f.db.prepare("INSERT INTO snapshots (account_id, bucket, fetched_at) VALUES ('bare', 'primary', 1)").run();
      f.db.prepare("INSERT INTO overrides (kind, account_id, session, until) VALUES ('pin', 'bare', 'fixture', 2)").run();
      const before = JSON.stringify([
        f.db.prepare('SELECT * FROM accounts ORDER BY id').all(),
        f.db.prepare('SELECT * FROM snapshots ORDER BY account_id, bucket').all(),
        f.db.prepare('SELECT * FROM overrides ORDER BY account_id, kind, session').all(),
      ]);
      assert.deepEqual(plan(f.db), { moves: [], skipped: [] });
      applyPlan(f.db);
      assert.equal(JSON.stringify([
        f.db.prepare('SELECT * FROM accounts ORDER BY id').all(),
        f.db.prepare('SELECT * FROM snapshots ORDER BY account_id, bucket').all(),
        f.db.prepare('SELECT * FROM overrides ORDER BY account_id, kind, session').all(),
      ]), before);
    } finally { f.close(); }
  });

  it('planning writes nothing (total_changes unchanged)', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      const before = (f.db.prepare('SELECT total_changes() AS changes').get() as { changes: number }).changes;
      plan(f.db);
      const after = (f.db.prepare('SELECT total_changes() AS changes').get() as { changes: number }).changes;
      assert.equal(after, before);
    } finally { f.close(); }
  });
});

describe('Codex admission', () => {
  it('a trusted QLB_OWNED pi-openai-codex row naming the bare id refuses legacy-codex-takeover-active', () => {
    const f = fixture();
    try {
      journal(f.db, 'pi-openai-codex', 'QLB_OWNED', JSON.stringify({ qlbAccountIds: ['bare'] }));
      const refusal = codexAdmission(f.db, { slotId: 'user:bare', bareAccountId: 'bare' });
      assert.deepEqual(refusal, {
        code: 'legacy-codex-takeover-active',
        message: 'hand the older takeover back first',
      });
      assert.ok(refusal);
      const error = new CodexAdmissionRefused(refusal.code, refusal.message);
      assert.equal(error.code, refusal.code);
      assert.equal(error.exitCode, 3);
      assert.equal(error.message, refusal.message);
    } finally { f.close(); }
  });

  it('a trusted VALIDATED or MIRRORED row also refuses', () => {
    for (const state of ['VALIDATED', 'MIRRORED']) {
      const f = fixture();
      try {
        journal(f.db, 'pi-openai-codex', state, JSON.stringify({ qlbAccountIds: ['bare'] }));
        assert.equal(codexAdmission(f.db, { slotId: 'user:bare', bareAccountId: 'bare' })?.code, 'legacy-codex-takeover-active');
      } finally { f.close(); }
    }
  });

  it('a row naming codex-default refuses for any login', () => {
    const f = fixture();
    try {
      journal(f.db, 'pi-openai-codex', 'QLB_OWNED', JSON.stringify({ qlbAccountIds: ['codex-default'] }));
      assert.equal(codexAdmission(f.db, { slotId: 'user:other', bareAccountId: 'other' })?.code, 'legacy-codex-takeover-active');
    } finally { f.close(); }
  });

  it('a NATIVE (handed-back) row allows', () => {
    const f = fixture();
    try {
      journal(f.db, 'pi-openai-codex', 'NATIVE', JSON.stringify({ qlbAccountIds: ['bare'] }));
      assert.equal(codexAdmission(f.db, { slotId: 'user:bare', bareAccountId: 'bare' }), null);
    } finally { f.close(); }
  });

  it('a takeover naming a different bare id allows', () => {
    const f = fixture();
    try {
      journal(f.db, 'pi-openai-codex', 'QLB_OWNED', JSON.stringify({ qlbAccountIds: ['different'] }));
      assert.equal(codexAdmission(f.db, { slotId: 'user:bare', bareAccountId: 'bare' }), null);
    } finally { f.close(); }
  });

  it('a takeover naming an S29 id allows', () => {
    const f = fixture();
    try {
      journal(f.db, 'pi-openai-codex', 'QLB_OWNED', JSON.stringify({ qlbAccountIds: ['user:bare'] }));
      assert.equal(codexAdmission(f.db, { slotId: 'user:bare', bareAccountId: 'bare' }), null);
    } finally { f.close(); }
  });

  it('an untrusted pi-openai-codex row refuses legacy-codex-takeover-unreadable', () => {
    const f = fixture();
    try {
      journal(f.db, 'pi-openai-codex', 'QLB_OWNED', 'not-json');
      assert.deepEqual(codexAdmission(f.db, { slotId: 'user:bare', bareAccountId: 'bare' }), {
        code: 'legacy-codex-takeover-unreadable',
        message: 'hand the older takeover back first (its record is unreadable)',
      });
    } finally { f.close(); }
  });

  it('an untrusted row of another store does not refuse', () => {
    const f = fixture();
    try {
      journal(f.db, 'pi-pool', 'QLB_OWNED', 'not-json');
      assert.equal(codexAdmission(f.db, { slotId: 'user:bare', bareAccountId: 'bare' }), null);
    } finally { f.close(); }
  });

  it('a slot-id row with provider xai or NULL refuses slot-account-provider-mismatch', () => {
    for (const provider of ['xai', null]) {
      const f = fixture();
      try {
        account(f.db, 'user:bare', provider);
        assert.deepEqual(codexAdmission(f.db, { slotId: 'user:bare', bareAccountId: 'bare' }), {
          code: 'slot-account-provider-mismatch',
          message: 'Codex slot id is already used by a non-Codex account',
        });
      } finally { f.close(); }
    }
  });

  it('admission writes nothing', () => {
    const f = fixture();
    try {
      journal(f.db, 'pi-openai-codex', 'QLB_OWNED', JSON.stringify({ qlbAccountIds: ['bare'] }));
      const before = (f.db.prepare('SELECT total_changes() AS changes').get() as { changes: number }).changes;
      codexAdmission(f.db, { slotId: 'user:bare', bareAccountId: 'bare' });
      const after = (f.db.prepare('SELECT total_changes() AS changes').get() as { changes: number }).changes;
      assert.equal(after, before);
    } finally { f.close(); }
  });
});

describe('Codex rekey apply', () => {
  it('rename carries snapshots, pins, poll claim, usage poll and expired lease', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      f.db.prepare("UPDATE accounts SET label = 'original', status = 'disabled', created_at = 42 WHERE id = 'bare'").run();
      const originalAccount = { ...f.db.prepare("SELECT id, provider, label, status, created_at FROM accounts WHERE id = 'bare'").get() as object };
      f.db.prepare("INSERT INTO snapshots (account_id, bucket, fetched_at) VALUES ('bare', 'primary', 1)").run();
      f.db.prepare("INSERT INTO overrides (kind, account_id, session, until) VALUES ('pin', 'bare', 'fixture', 2)").run();
      pollClaim(f.db, 'bare', 99);
      f.db.prepare("INSERT INTO usage_polls (provider, account_id, next_due_at) VALUES ('openai-codex', 'bare', 3)").run();
      lease(f.db, 'bare', 99);
      applyPlan(f.db);
      for (const [table, key] of [['snapshots', 'account_id'], ['overrides', 'account_id'], ['poll_claims', 'account_id'], ['usage_polls', 'account_id']] as const) {
        assert.equal(f.db.prepare(`SELECT 1 FROM ${table} WHERE ${key} = 'user:bare'`).get() !== undefined, true);
      }
      assert.equal(f.db.prepare('SELECT 1 FROM leases WHERE name = ?').get(refreshLeaseName('user:bare')) !== undefined, true);
      assert.deepEqual({ ...f.db.prepare("SELECT id, provider, label, status, created_at FROM accounts WHERE id = 'user:bare'").get() as object }, {
        ...originalAccount,
        id: 'user:bare',
      });
      assert.equal(f.db.prepare("SELECT 1 FROM accounts WHERE id = 'bare'").get(), undefined);
      assert.deepEqual(JSON.parse((f.db.prepare("SELECT value FROM config WHERE key = 'codex.rekey.v1'").get() as { value: string }).value), {
        bare: { to: 'user:bare', kind: 'rename', at: 100 },
      });
    } finally { f.close(); }
  });

  it('an applied orphan move ensures the destination account row', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      f.db.prepare("INSERT INTO snapshots (account_id, bucket, fetched_at) VALUES ('bare', 'primary', 1)").run();
      applyPlan(f.db);
      assert.deepEqual({ ...f.db.prepare("SELECT id, provider, label, status, created_at FROM accounts WHERE id = 'user:bare'").get() as object }, {
        id: 'user:bare', provider: 'openai-codex', label: 'user:bare', status: 'active', created_at: 100,
      });
    } finally { f.close(); }
  });

  it("two slots A and B: B's orphan bare dependents, including a usage_polls row left by a prune, move to composite-B, B's account row exists, and a second plan+apply changes nothing", () => {
    const f = fixture();
    try {
      slot(f.db, 'composite-A', 'bare-A');
      slot(f.db, 'composite-B', 'bare-B');
      account(f.db, 'bare-A', 'openai-codex');
      f.db.prepare("INSERT INTO snapshots (account_id, bucket, fetched_at) VALUES ('bare-B', 'primary', 1)").run();
      f.db.prepare("INSERT INTO overrides (kind, account_id, session, until) VALUES ('pin', 'bare-B', 'fixture', 2)").run();
      f.db.prepare("INSERT INTO usage_polls (provider, account_id, next_due_at) VALUES ('openai-codex', 'bare-B', 3)").run();
      applyPlan(f.db);
      for (const table of ['snapshots', 'overrides', 'usage_polls']) {
        assert.equal((f.db.prepare(`SELECT count(*) AS count FROM ${table} WHERE account_id = 'composite-B'`).get() as { count: number }).count, 1);
        assert.equal((f.db.prepare(`SELECT count(*) AS count FROM ${table} WHERE account_id = 'bare-B'`).get() as { count: number }).count, 0);
      }
      assert.equal(f.db.prepare("SELECT 1 FROM accounts WHERE id = 'composite-A' AND provider = 'openai-codex'").get() !== undefined, true);
      assert.equal(f.db.prepare("SELECT 1 FROM accounts WHERE id = 'bare-A'").get(), undefined);
      const before = [
        f.db.prepare('SELECT * FROM snapshots ORDER BY account_id, bucket').all(),
        f.db.prepare('SELECT * FROM overrides ORDER BY account_id, kind, session').all(),
        f.db.prepare('SELECT * FROM usage_polls ORDER BY provider, account_id').all(), configs(f.db),
      ];
      applyPlan(f.db);
      assert.equal(f.db.prepare("SELECT 1 FROM accounts WHERE id = 'composite-B' AND provider = 'openai-codex'").get() !== undefined, true);
      assert.deepEqual([
        f.db.prepare('SELECT * FROM snapshots ORDER BY account_id, bucket').all(),
        f.db.prepare('SELECT * FROM overrides ORDER BY account_id, kind, session').all(),
        f.db.prepare('SELECT * FROM usage_polls ORDER BY provider, account_id').all(), configs(f.db),
      ], before);
    } finally { f.close(); }
  });

  it('a skipped orphan (in-use, journal-named, provider-mismatch) creates no account row', () => {
    for (const setup of [
      (db: DatabaseSync) => db.prepare("UPDATE poll_claims SET until = 101 WHERE account_id = 'bare'").run(),
      (db: DatabaseSync) => journal(db, 'pi-pool', 'QLB_OWNED', JSON.stringify({ qlbAccountIds: ['bare'] })),
      (db: DatabaseSync) => account(db, 'user:bare', 'anthropic'),
    ]) {
      const f = fixture();
      try {
        slot(f.db, 'user:bare', 'bare');
        f.db.prepare("INSERT INTO snapshots (account_id, bucket, fetched_at) VALUES ('bare', 'primary', 1)").run();
        f.db.prepare("INSERT INTO overrides (kind, account_id, session, until) VALUES ('pin', 'bare', 'fixture', 2)").run();
        pollClaim(f.db, 'bare', 99);
        f.db.prepare("INSERT INTO usage_polls (provider, account_id, next_due_at) VALUES ('openai-codex', 'bare', 3)").run();
        lease(f.db, 'bare', 99);
        setup(f.db);
        const foreignTarget = JSON.stringify(f.db.prepare("SELECT * FROM accounts WHERE id = 'user:bare'").get());
        applyPlan(f.db);
        assert.equal(f.db.prepare("SELECT 1 FROM accounts WHERE id = 'user:bare' AND provider = 'openai-codex'").get(), undefined);
        for (const table of ['snapshots', 'overrides', 'poll_claims', 'usage_polls']) {
          assert.equal((f.db.prepare(`SELECT count(*) AS count FROM ${table} WHERE account_id = 'bare'`).get() as { count: number }).count, 1);
          assert.equal((f.db.prepare(`SELECT count(*) AS count FROM ${table} WHERE account_id = 'user:bare'`).get() as { count: number }).count, 0);
        }
        assert.equal(f.db.prepare('SELECT 1 FROM leases WHERE name = ?').get(refreshLeaseName('bare')) !== undefined, true);
        assert.equal(f.db.prepare('SELECT 1 FROM leases WHERE name = ?').get(refreshLeaseName('user:bare')), undefined);
        assert.equal(JSON.stringify(f.db.prepare("SELECT * FROM accounts WHERE id = 'user:bare'").get()), foreignTarget);
      } finally { f.close(); }
    }
  });

  it('ensureCodexSlotAccount inserts once and never changes an existing row', () => {
    const f = fixture();
    try {
      inTransaction(f.db, () => ensureCodexSlotAccount(f.db, 'user:bare', 100));
      f.db.prepare("UPDATE accounts SET label = 'kept', status = 'disabled', created_at = 1 WHERE id = 'user:bare'").run();
      inTransaction(f.db, () => ensureCodexSlotAccount(f.db, 'user:bare', 200));
      assert.deepEqual({ ...f.db.prepare("SELECT provider, label, status, created_at FROM accounts WHERE id = 'user:bare'").get() as object }, {
        provider: 'openai-codex', label: 'kept', status: 'disabled', created_at: 1,
      });
    } finally { f.close(); }
  });

  it("another provider's usage_polls row with the same id is untouched", () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      f.db.prepare("INSERT INTO usage_polls (provider, account_id, next_due_at) VALUES ('openai-codex', 'bare', 3)").run();
      f.db.prepare("INSERT INTO usage_polls (provider, account_id, next_due_at) VALUES ('anthropic', 'bare', 4)").run();
      applyPlan(f.db);
      assert.deepEqual({ ...f.db.prepare("SELECT provider, account_id, next_due_at FROM usage_polls WHERE provider = 'anthropic'").get() as object }, {
        provider: 'anthropic', account_id: 'bare', next_due_at: 4,
      });
    } finally { f.close(); }
  });

  it('failover pointer follows the rename', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      const key = failoverConfigKey('openai-codex');
      f.db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(key, 'bare');
      applyPlan(f.db);
      assert.equal((f.db.prepare('SELECT value FROM config WHERE key = ?').get(key) as { value: string }).value, 'user:bare');
    } finally { f.close(); }
  });

  it('observed cache is reset only when something moved', () => {
    const f = fixture();
    try {
      const key = observationConfigKey('openai-codex');
      f.db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(key, 'cached');
      applyPlan(f.db);
      assert.equal(f.db.prepare('SELECT 1 FROM config WHERE key = ?').get(key) !== undefined, true);
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      applyPlan(f.db);
      assert.equal(f.db.prepare('SELECT 1 FROM config WHERE key = ?').get(key), undefined);
    } finally { f.close(); }
  });

  it('a second plan+apply changes nothing (dependent tables and config identical)', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      f.db.prepare("INSERT INTO snapshots (account_id, bucket, fetched_at) VALUES ('bare', 'primary', 1)").run();
      f.db.prepare("INSERT INTO overrides (kind, account_id, session, until) VALUES ('pin', 'bare', 'fixture', 2)").run();
      pollClaim(f.db, 'bare', 99);
      f.db.prepare("INSERT INTO usage_polls (provider, account_id, next_due_at) VALUES ('openai-codex', 'bare', 3)").run();
      lease(f.db, 'bare', 99);
      const failoverKey = failoverConfigKey('openai-codex');
      const observationKey = observationConfigKey('openai-codex');
      f.db.prepare('INSERT INTO config (key, value) VALUES (?, ?), (?, ?)').run(failoverKey, 'bare', observationKey, 'cached');
      applyPlan(f.db);
      const before = rekeyState(f.db);
      applyPlan(f.db);
      assert.deepEqual(rekeyState(f.db), before);
    } finally { f.close(); }
  });

  it('refuses outside a transaction', () => {
    const f = fixture();
    try {
      assert.throws(() => applyCodexRekey(f.db, { moves: [], skipped: [] }, { now: 100 }), /rekey-needs-transaction/);
      assert.throws(() => rekeyCodexAccounts(f.db, { dbPath: f.path, now: 100 }), /rekey-needs-transaction/);
    } finally { f.close(); }
  });

  it('codex_watch, decisions, switch_log, lineage_log and migrations are unchanged', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      f.db.prepare("INSERT INTO codex_watch (switch_id, provider, outgoing, target, next_at, until) VALUES (1, 'openai-codex', 'a', 'b', 1, 2)").run();
      f.db.prepare("INSERT INTO decisions (ts, account_id) VALUES (1, 'bare')").run();
      f.db.prepare("INSERT INTO switch_log (ts, provider, to_account, trigger, outcome) VALUES (1, 'openai-codex', 'bare', 'fixture', 'ok')").run();
      f.db.prepare("INSERT INTO lineage_log (ts, provider, account_id, to_fp, cause, by) VALUES (1, 'openai-codex', 'bare', 'fp', 'fixture', 'fixture')").run();
      journal(f.db, 'pi-pool', 'NATIVE', '{}');
      const tables = ['codex_watch', 'decisions', 'switch_log', 'lineage_log', 'migrations'];
      const before = tables.map((table) => f.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
      applyPlan(f.db);
      assert.deepEqual(tables.map((table) => f.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()), before);
    } finally { f.close(); }
  });

  it('never touches the Keychain (spy never called)', () => {
    const f = fixture();
    const keychain = platformKeychain as KeychainBackend;
    const original = {
      get: keychain.get, set: keychain.set, delete: keychain.delete,
      getSync: keychain.getSync, setSync: keychain.setSync, deleteSync: keychain.deleteSync,
    };
    let calls = 0;
    const keychainSpy = () => { calls += 1; throw new Error('unexpected Keychain access'); };
    keychain.get = keychainSpy as KeychainBackend['get'];
    keychain.set = keychainSpy as KeychainBackend['set'];
    keychain.delete = keychainSpy as KeychainBackend['delete'];
    keychain.getSync = keychainSpy as KeychainBackend['getSync'];
    keychain.setSync = keychainSpy as KeychainBackend['setSync'];
    keychain.deleteSync = keychainSpy as KeychainBackend['deleteSync'];
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      applyPlan(f.db);
      assert.equal(calls, 0);
    } finally {
      Object.assign(keychain, original);
      f.close();
    }
  });

  it('apply refuses a self-move', () => {
    const f = fixture();
    try {
      account(f.db, 'bare', 'openai-codex');
      f.db.prepare("INSERT INTO snapshots (account_id, bucket, fetched_at) VALUES ('bare', 'primary', 1)").run();
      f.db.prepare("INSERT INTO overrides (kind, account_id, session, until) VALUES ('pin', 'bare', 'fixture', 2)").run();
      const before = everyTableState(f.db);
      assert.throws(() => inTransaction(f.db, () => applyCodexRekey(f.db, {
        moves: [{ from: 'bare', to: 'bare', kind: 'merge' }],
        skipped: [],
      }, { now: 100 })), /rekey-self-move/);
      assert.equal(everyTableState(f.db), before);
    } finally { f.close(); }
  });

  it('a NULL-bucket snapshot moves on rename and on merge', () => {
    const rename = fixture();
    try {
      slot(rename.db, 'user:bare', 'bare');
      account(rename.db, 'bare', 'openai-codex');
      rename.db.prepare(`INSERT INTO snapshots (account_id, bucket, used_pct, fetched_at)
        VALUES ('bare', NULL, 80, 20)`).run();
      applyPlan(rename.db);
      assert.deepEqual(plainRows(rename.db.prepare('SELECT * FROM snapshots ORDER BY account_id, bucket').all()), [
        { account_id: 'user:bare', bucket: null, used_pct: 80, used: null, limit_val: null, remaining: null, reset_at: null, fetched_at: 20, source: null, confidence: null },
      ]);
    } finally { rename.close(); }

    const merge = fixture();
    try {
      slot(merge.db, 'user:bare', 'bare');
      account(merge.db, 'bare', 'openai-codex');
      account(merge.db, 'user:bare', 'openai-codex');
      merge.db.prepare(`INSERT INTO snapshots (account_id, bucket, used_pct, fetched_at)
        VALUES ('bare', NULL, 80, 20), ('user:bare', NULL, 10, 10)`).run();
      applyPlan(merge.db);
      assert.deepEqual(plainRows(merge.db.prepare(`SELECT account_id, bucket, used_pct, fetched_at
        FROM snapshots ORDER BY fetched_at`).all()), [
        { account_id: 'user:bare', bucket: null, used_pct: 10, fetched_at: 10 },
        { account_id: 'user:bare', bucket: null, used_pct: 80, fetched_at: 20 },
      ]);
    } finally { merge.close(); }
  });

  it('several NULL-bucket readings all survive a merge', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      account(f.db, 'user:bare', 'openai-codex');
      f.db.prepare(`INSERT INTO snapshots (account_id, bucket, fetched_at) VALUES
        ('bare', NULL, 5), ('bare', NULL, 20), ('user:bare', NULL, 10)`).run();
      applyPlan(f.db);
      assert.deepEqual(plainRows(f.db.prepare(`SELECT account_id, bucket, fetched_at
        FROM snapshots ORDER BY fetched_at`).all()), [
        { account_id: 'user:bare', bucket: null, fetched_at: 5 },
        { account_id: 'user:bare', bucket: null, fetched_at: 10 },
        { account_id: 'user:bare', bucket: null, fetched_at: 20 },
      ]);
      assert.equal(f.db.prepare("SELECT 1 FROM accounts WHERE id = 'bare'").get(), undefined);
    } finally { f.close(); }
  });

  it('several NULL-bucket readings all survive a rename', () => {
    for (const fetchedAts of [[5, 20], [20, 5]]) {
      const f = fixture();
      try {
        slot(f.db, 'user:bare', 'bare');
        account(f.db, 'bare', 'openai-codex');
        f.db.prepare(`INSERT INTO snapshots (account_id, bucket, fetched_at) VALUES
          ('bare', NULL, ?), ('bare', NULL, ?)`).run(...fetchedAts);
        applyPlan(f.db);
        assert.deepEqual(plainRows(f.db.prepare(`SELECT account_id, bucket, fetched_at
          FROM snapshots ORDER BY fetched_at`).all()), [
          { account_id: 'user:bare', bucket: null, fetched_at: 5 },
          { account_id: 'user:bare', bucket: null, fetched_at: 20 },
        ]);
      } finally { f.close(); }
    }
  });

  it('a clashing expired poll claim keeps the target claim', () => {
    const expired = fixture();
    try {
      slot(expired.db, 'user:bare', 'bare');
      account(expired.db, 'bare', 'openai-codex');
      account(expired.db, 'user:bare', 'openai-codex');
      pollClaim(expired.db, 'bare', 99);
      expired.db.prepare(`INSERT INTO poll_claims (account_id, holder_id, claimed_at, until)
        VALUES ('user:bare', 'target', 2, 101)`).run();
      inTransaction(expired.db, () => applyCodexRekey(expired.db, {
        moves: [{ from: 'bare', to: 'user:bare', kind: 'merge' }],
        skipped: [],
      }, { now: 100 }));
      assert.deepEqual(plainRows(expired.db.prepare('SELECT * FROM poll_claims ORDER BY account_id').all()), [
        { account_id: 'user:bare', holder_id: 'target', claimed_at: 2, until: 101 },
      ]);
    } finally { expired.close(); }

    const live = fixture();
    try {
      account(live.db, 'bare', 'openai-codex');
      account(live.db, 'user:bare', 'openai-codex');
      pollClaim(live.db, 'bare', 101);
      live.db.prepare(`INSERT INTO poll_claims (account_id, holder_id, claimed_at, until)
        VALUES ('user:bare', 'target', 2, 101)`).run();
      const before = everyTableState(live.db);
      assert.throws(() => inTransaction(live.db, () => applyCodexRekey(live.db, {
        moves: [{ from: 'bare', to: 'user:bare', kind: 'merge' }],
        skipped: [],
      }, { now: 100 })), /rekey-dependents-remain/);
      assert.equal(everyTableState(live.db), before);
    } finally { live.close(); }
  });

  it('usage-poll merge follows D-B83', () => {
    type UsagePoll = {
      provider: string;
      account_id: string;
      last_fetch_at: number | null;
      last_attempt_at: number | null;
      next_due_at: number | null;
      poll_interval_s: number | null;
      last_status: string | null;
      consecutive_failures: number | null;
      backoff_until: number | null;
      last_429_at: number | null;
      held_until: number | null;
    };
    type PollPair = {
      source: Omit<UsagePoll, 'provider' | 'account_id'>;
      target: Omit<UsagePoll, 'provider' | 'account_id'>;
      merged: Omit<UsagePoll, 'provider' | 'account_id'>;
      otherProvider?: Omit<UsagePoll, 'provider' | 'account_id'>;
    };
    type Fixture = PollPair & { name: string; reverse?: PollPair };
    const fixtures: Fixture[] = [
      {
        name: '1 source schedule and hold, target attempt fetch and status',
        source: { last_fetch_at: 15, last_attempt_at: 10, next_due_at: 40, poll_interval_s: 90, last_status: 'source', consecutive_failures: 2, backoff_until: 5, last_429_at: 6, held_until: 50 },
        target: { last_fetch_at: 25, last_attempt_at: 20, next_due_at: 30, poll_interval_s: 60, last_status: 'target', consecutive_failures: 1, backoff_until: 7, last_429_at: 8, held_until: null },
        merged: { last_fetch_at: 25, last_attempt_at: 20, next_due_at: 40, poll_interval_s: 90, last_status: 'target', consecutive_failures: 2, backoff_until: 7, last_429_at: 8, held_until: 50 },
      },
      {
        name: '2 source attempt fetch and status, target backoff 429 and failures',
        source: { last_fetch_at: 30, last_attempt_at: 30, next_due_at: 10, poll_interval_s: 10, last_status: 'source', consecutive_failures: 1, backoff_until: 2, last_429_at: 3, held_until: 4 },
        target: { last_fetch_at: 20, last_attempt_at: 20, next_due_at: 15, poll_interval_s: 15, last_status: 'target', consecutive_failures: 4, backoff_until: 9, last_429_at: 11, held_until: 7 },
        merged: { last_fetch_at: 30, last_attempt_at: 30, next_due_at: 15, poll_interval_s: 15, last_status: 'source', consecutive_failures: 4, backoff_until: 9, last_429_at: 11, held_until: 7 },
      },
      {
        name: '3 a set hold beats a NULL source hold',
        source: { last_fetch_at: 1, last_attempt_at: 1, next_due_at: 1, poll_interval_s: 1, last_status: 'source', consecutive_failures: 1, backoff_until: 1, last_429_at: 1, held_until: null },
        target: { last_fetch_at: 2, last_attempt_at: 2, next_due_at: 2, poll_interval_s: 2, last_status: 'target', consecutive_failures: 2, backoff_until: 2, last_429_at: 2, held_until: 9 },
        merged: { last_fetch_at: 2, last_attempt_at: 2, next_due_at: 2, poll_interval_s: 2, last_status: 'target', consecutive_failures: 2, backoff_until: 2, last_429_at: 2, held_until: 9 },
        reverse: {
          source: { last_fetch_at: 2, last_attempt_at: 2, next_due_at: 2, poll_interval_s: 2, last_status: 'source', consecutive_failures: 2, backoff_until: 2, last_429_at: 2, held_until: 9 },
          target: { last_fetch_at: 1, last_attempt_at: 1, next_due_at: 1, poll_interval_s: 1, last_status: 'target', consecutive_failures: 1, backoff_until: 1, last_429_at: 1, held_until: null },
          merged: { last_fetch_at: 2, last_attempt_at: 2, next_due_at: 2, poll_interval_s: 2, last_status: 'source', consecutive_failures: 2, backoff_until: 2, last_429_at: 2, held_until: 9 },
        },
      },
      {
        name: '4 both backoffs NULL',
        source: { last_fetch_at: 2, last_attempt_at: 2, next_due_at: 2, poll_interval_s: 2, last_status: 'source', consecutive_failures: 2, backoff_until: null, last_429_at: 2, held_until: 2 },
        target: { last_fetch_at: 1, last_attempt_at: 1, next_due_at: 1, poll_interval_s: 1, last_status: 'target', consecutive_failures: 1, backoff_until: null, last_429_at: 1, held_until: 1 },
        merged: { last_fetch_at: 2, last_attempt_at: 2, next_due_at: 2, poll_interval_s: 2, last_status: 'source', consecutive_failures: 2, backoff_until: null, last_429_at: 2, held_until: 2 },
      },
      {
        name: '5 NULL source attempt loses status selection',
        source: { last_fetch_at: 20, last_attempt_at: null, next_due_at: 20, poll_interval_s: 20, last_status: 'source', consecutive_failures: 2, backoff_until: 20, last_429_at: 20, held_until: 20 },
        target: { last_fetch_at: 10, last_attempt_at: 10, next_due_at: 10, poll_interval_s: 10, last_status: 'target', consecutive_failures: 1, backoff_until: 10, last_429_at: 10, held_until: 10 },
        merged: { last_fetch_at: 20, last_attempt_at: 10, next_due_at: 20, poll_interval_s: 20, last_status: 'target', consecutive_failures: 2, backoff_until: 20, last_429_at: 20, held_until: 20 },
      },
      {
        name: '6 equal attempts use later fetch for status',
        source: { last_fetch_at: 20, last_attempt_at: 10, next_due_at: 20, poll_interval_s: 20, last_status: 'source', consecutive_failures: 2, backoff_until: 20, last_429_at: 20, held_until: 20 },
        target: { last_fetch_at: 10, last_attempt_at: 10, next_due_at: 10, poll_interval_s: 10, last_status: 'target', consecutive_failures: 1, backoff_until: 10, last_429_at: 10, held_until: 10 },
        merged: { last_fetch_at: 20, last_attempt_at: 10, next_due_at: 20, poll_interval_s: 20, last_status: 'source', consecutive_failures: 2, backoff_until: 20, last_429_at: 20, held_until: 20 },
      },
      {
        name: '7 timestamp tie keeps target status',
        source: { last_fetch_at: 10, last_attempt_at: 10, next_due_at: 20, poll_interval_s: 20, last_status: 'source', consecutive_failures: 2, backoff_until: 20, last_429_at: 20, held_until: 20 },
        target: { last_fetch_at: 10, last_attempt_at: 10, next_due_at: 10, poll_interval_s: 10, last_status: 'target', consecutive_failures: 1, backoff_until: 10, last_429_at: 10, held_until: 10 },
        merged: { last_fetch_at: 10, last_attempt_at: 10, next_due_at: 20, poll_interval_s: 20, last_status: 'target', consecutive_failures: 2, backoff_until: 20, last_429_at: 20, held_until: 20 },
      },
      {
        name: '8 another provider row remains byte-identical',
        source: { last_fetch_at: 20, last_attempt_at: 20, next_due_at: 20, poll_interval_s: 20, last_status: 'source', consecutive_failures: 2, backoff_until: 20, last_429_at: 20, held_until: 20 },
        target: { last_fetch_at: 10, last_attempt_at: 10, next_due_at: 10, poll_interval_s: 10, last_status: 'target', consecutive_failures: 1, backoff_until: 10, last_429_at: 10, held_until: 10 },
        merged: { last_fetch_at: 20, last_attempt_at: 20, next_due_at: 20, poll_interval_s: 20, last_status: 'source', consecutive_failures: 2, backoff_until: 20, last_429_at: 20, held_until: 20 },
        otherProvider: { last_fetch_at: 99, last_attempt_at: 98, next_due_at: 97, poll_interval_s: 96, last_status: 'other', consecutive_failures: 95, backoff_until: 94, last_429_at: 93, held_until: 92 },
      },
    ];
    const insert = (db: DatabaseSync, provider: string, accountId: string, row: Omit<UsagePoll, 'provider' | 'account_id'>) => {
      db.prepare(`INSERT INTO usage_polls (
        provider, account_id, last_fetch_at, last_attempt_at, next_due_at, poll_interval_s,
        last_status, consecutive_failures, backoff_until, last_429_at, held_until
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        provider, accountId, row.last_fetch_at, row.last_attempt_at, row.next_due_at, row.poll_interval_s,
        row.last_status, row.consecutive_failures, row.backoff_until, row.last_429_at, row.held_until,
      );
    };
    for (const schedule of fixtures) {
      const pairs: PollPair[] = [schedule, ...(schedule.reverse ? [schedule.reverse] : [])];
      for (const [index, pair] of pairs.entries()) {
        const f = fixture();
        const caseName = `${schedule.name}${index === 0 ? '' : ' (reverse)'}`;
        try {
          slot(f.db, 'user:bare', 'bare');
          account(f.db, 'bare', 'openai-codex');
          account(f.db, 'user:bare', 'openai-codex');
          insert(f.db, 'openai-codex', 'bare', pair.source);
          insert(f.db, 'openai-codex', 'user:bare', pair.target);
          if (pair.otherProvider) insert(f.db, 'anthropic', 'bare', pair.otherProvider);
          applyPlan(f.db);
          assert.deepEqual({ ...f.db.prepare(`SELECT provider, account_id, last_fetch_at, last_attempt_at,
            next_due_at, poll_interval_s, last_status, consecutive_failures, backoff_until, last_429_at, held_until
            FROM usage_polls WHERE provider = 'openai-codex' AND account_id = 'user:bare'`).get() as object }, {
            provider: 'openai-codex', account_id: 'user:bare', ...pair.merged,
          }, caseName);
          assert.equal(f.db.prepare(`SELECT 1 FROM usage_polls
            WHERE provider = 'openai-codex' AND account_id = 'bare'`).get(), undefined, caseName);
          if (pair.otherProvider) {
            assert.equal(JSON.stringify(f.db.prepare(`SELECT provider, account_id, last_fetch_at, last_attempt_at,
              next_due_at, poll_interval_s, last_status, consecutive_failures, backoff_until, last_429_at, held_until
              FROM usage_polls WHERE provider = 'anthropic' AND account_id = 'bare'`).get()), JSON.stringify({
              provider: 'anthropic', account_id: 'bare', ...pair.otherProvider,
            }), caseName);
          }
        } finally { f.close(); }
      }
    }
  });

  it('a clashing reading keeps the newer one', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      account(f.db, 'user:bare', 'openai-codex');
      f.db.prepare(`INSERT INTO snapshots (account_id, bucket, used_pct, fetched_at)
        VALUES ('bare', 'primary', 80, 20), ('user:bare', 'primary', 10, 10)`).run();
      applyPlan(f.db);
      assert.deepEqual(plainRows(f.db.prepare('SELECT * FROM snapshots ORDER BY account_id, bucket').all()), [
        { account_id: 'user:bare', bucket: 'primary', used_pct: 80, used: null, limit_val: null, remaining: null, reset_at: null, fetched_at: 20, source: null, confidence: null },
      ]);
    } finally { f.close(); }
  });

  it('a NULL fetched_at loses', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      account(f.db, 'user:bare', 'openai-codex');
      f.db.prepare(`INSERT INTO snapshots (account_id, bucket, used_pct, fetched_at)
        VALUES ('bare', 'primary', 80, NULL), ('user:bare', 'primary', 10, 10)`).run();
      applyPlan(f.db);
      assert.deepEqual(plainRows(f.db.prepare('SELECT * FROM snapshots ORDER BY account_id, bucket').all()), [
        { account_id: 'user:bare', bucket: 'primary', used_pct: 10, used: null, limit_val: null, remaining: null, reset_at: null, fetched_at: 10, source: null, confidence: null },
      ]);
    } finally { f.close(); }
  });

  it('a tie keeps the target reading', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      account(f.db, 'user:bare', 'openai-codex');
      f.db.prepare(`INSERT INTO snapshots (account_id, bucket, used_pct, fetched_at)
        VALUES ('bare', 'primary', 80, 10), ('user:bare', 'primary', 10, 10)`).run();
      applyPlan(f.db);
      assert.deepEqual(plainRows(f.db.prepare('SELECT * FROM snapshots ORDER BY account_id, bucket').all()), [
        { account_id: 'user:bare', bucket: 'primary', used_pct: 10, used: null, limit_val: null, remaining: null, reset_at: null, fetched_at: 10, source: null, confidence: null },
      ]);
    } finally { f.close(); }
  });

  it('identical pins are kept once and different pins are all kept', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      account(f.db, 'user:bare', 'openai-codex');
      f.db.prepare(`INSERT INTO overrides (kind, account_id, session, until) VALUES
        ('pin', 'bare', 'duplicate', NULL),
        ('pin', 'user:bare', 'duplicate', NULL),
        ('pin', 'bare', 'source-only', 1),
        ('pin', 'user:bare', 'target-only', 2)`).run();
      applyPlan(f.db);
      assert.deepEqual(plainRows(f.db.prepare('SELECT kind, account_id, session, until FROM overrides ORDER BY session').all()), [
        { kind: 'pin', account_id: 'user:bare', session: 'duplicate', until: null },
        { kind: 'pin', account_id: 'user:bare', session: 'source-only', until: 1 },
        { kind: 'pin', account_id: 'user:bare', session: 'target-only', until: 2 },
      ]);
    } finally { f.close(); }
  });

  it('a clashing expired lease keeps the target generation', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      account(f.db, 'user:bare', 'openai-codex');
      lease(f.db, 'bare', 99);
      f.db.prepare(`INSERT INTO leases (name, holder_pid, holder_id, until, generation)
        VALUES (?, 2, 'target', 99, 8)`).run(refreshLeaseName('user:bare'));
      applyPlan(f.db);
      assert.deepEqual(plainRows(f.db.prepare('SELECT name, holder_pid, holder_id, until, generation FROM leases ORDER BY name').all()), [
        { name: refreshLeaseName('user:bare'), holder_pid: 2, holder_id: 'target', until: 99, generation: 8 },
      ]);
    } finally { f.close(); }
  });

  it('merge deletes only the emptied source row and keeps target fields', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      account(f.db, 'user:bare', 'openai-codex');
      f.db.prepare("UPDATE accounts SET label = 'source', status = 'disabled', created_at = 2 WHERE id = 'bare'").run();
      f.db.prepare("UPDATE accounts SET label = 'target', status = 'active', created_at = 3 WHERE id = 'user:bare'").run();
      f.db.prepare("INSERT INTO snapshots (account_id, bucket, fetched_at) VALUES ('bare', 'primary', 1)").run();
      applyPlan(f.db);
      assert.deepEqual(plainRows(f.db.prepare('SELECT id, provider, label, status, created_at FROM accounts ORDER BY id').all()), [
        { id: 'user:bare', provider: 'openai-codex', label: 'target', status: 'active', created_at: 3 },
      ]);
      assert.deepEqual(plainRows(f.db.prepare('SELECT * FROM snapshots ORDER BY account_id, bucket').all()), [
        { account_id: 'user:bare', bucket: 'primary', used_pct: null, used: null, limit_val: null, remaining: null, reset_at: null, fetched_at: 1, source: null, confidence: null },
      ]);
    } finally { f.close(); }
  });

  it('bare and codex-default into one slot: rename then merge', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      account(f.db, 'codex-default', 'openai-codex');
      f.db.prepare(`INSERT INTO snapshots (account_id, bucket, fetched_at) VALUES
        ('bare', 'primary', 1), ('codex-default', 'secondary', 2)`).run();
      applyPlan(f.db);
      assert.deepEqual(plainRows(f.db.prepare('SELECT id, provider, label, status, created_at FROM accounts ORDER BY id').all()), [
        { id: 'user:bare', provider: 'openai-codex', label: 'fixture', status: 'active', created_at: 1 },
      ]);
      assert.deepEqual(plainRows(f.db.prepare('SELECT * FROM snapshots ORDER BY account_id, bucket').all()), [
        { account_id: 'user:bare', bucket: 'primary', used_pct: null, used: null, limit_val: null, remaining: null, reset_at: null, fetched_at: 1, source: null, confidence: null },
        { account_id: 'user:bare', bucket: 'secondary', used_pct: null, used: null, limit_val: null, remaining: null, reset_at: null, fetched_at: 2, source: null, confidence: null },
      ]);
    } finally { f.close(); }
  });

  it("another provider's usage_polls row does not block the merge count", () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      account(f.db, 'user:bare', 'openai-codex');
      f.db.prepare("INSERT INTO snapshots (account_id, bucket, fetched_at) VALUES ('bare', 'primary', 1)").run();
      f.db.prepare("INSERT INTO usage_polls (provider, account_id, next_due_at) VALUES ('anthropic', 'bare', 4)").run();
      applyPlan(f.db);
      assert.deepEqual(plainRows(f.db.prepare('SELECT id, provider FROM accounts ORDER BY id').all()), [
        { id: 'user:bare', provider: 'openai-codex' },
      ]);
      assert.deepEqual(plainRows(f.db.prepare('SELECT * FROM usage_polls ORDER BY provider, account_id').all()), [
        { provider: 'anthropic', account_id: 'bare', last_fetch_at: null, last_attempt_at: null, next_due_at: 4, poll_interval_s: null, last_status: null, consecutive_failures: 0, backoff_until: null, last_429_at: null, held_until: null, unpersisted_at: null, codex_diag_class: null, codex_diag_http_status: null, codex_diag_endpoint: null, codex_diag_fallback_attempted: null, codex_diag_parser_shape: null, codex_diag_entitlement_evidence: null },
      ]);
    } finally { f.close(); }
  });

  it('a remaining Codex dependent aborts the merge and nothing is committed', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      account(f.db, 'user:bare', 'openai-codex');
      f.db.prepare("INSERT INTO snapshots (account_id, bucket, fetched_at) VALUES ('bare', 'primary', 1)").run();
      const before = everyTableState(f.db);
      assert.throws(() => inTransaction(f.db, () => applyCodexRekey(f.db, plan(f.db), {
        now: 100,
        // Test-only seam: simulate a dependent written during a caller-owned transaction.
        testOnlyBeforeMergeCount: (db) => db.prepare(`INSERT INTO snapshots (account_id, bucket, fetched_at)
          VALUES ('bare', 'late', 2)`).run(),
      })), /rekey-dependents-remain/);
      assert.equal(everyTableState(f.db), before);
    } finally { f.close(); }
  });
});

describe('Codex rekey backup wrapper', () => {
  it('the first run with a move takes one verified backup and records its path', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      const summary = inTransaction(f.db, () => rekeyCodexAccounts(f.db, { dbPath: f.path, now: 100 }));
      assert.equal(summary.backupMissing, false);
      assert.ok(summary.backupTaken);
      assert.equal(existsSync(summary.backupTaken), true);
      assert.equal((f.db.prepare('SELECT value FROM config WHERE key = ?').get('codex.rekey.backupPath') as { value: string }).value, summary.backupTaken);
      const copy = new DatabaseSync(summary.backupTaken, { readOnly: true });
      try {
        assert.equal(copy.prepare("SELECT 1 FROM accounts WHERE id = 'bare'").get() !== undefined, true);
        assert.equal(copy.prepare("SELECT 1 FROM accounts WHERE id = 'user:bare'").get(), undefined);
      } finally { copy.close(); }
    } finally { f.close(); }
  });

  it('the backup includes rows committed by another connection but not checkpointed (wal_autocheckpoint=0)', () => {
    const f = fixture();
    const other = new DatabaseSync(f.path);
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      other.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0');
      other.prepare("INSERT INTO config (key, value) VALUES ('other-committed', 'yes')").run();
      const summary = inTransaction(f.db, () => rekeyCodexAccounts(f.db, { dbPath: f.path, now: 100 }));
      assert.ok(summary.backupTaken);
      const copy = new DatabaseSync(summary.backupTaken, { readOnly: true });
      try {
        assert.equal((copy.prepare("SELECT value FROM config WHERE key = 'other-committed'").get() as { value: string }).value, 'yes');
      } finally { copy.close(); }
    } finally {
      other.close();
      f.close();
    }
  });

  it('a run after an earlier uncommitted write fails closed with backup verification failed', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      assert.throws(() => inTransaction(f.db, () => {
        f.db.prepare("INSERT INTO config (key, value) VALUES ('earlier-write', 'uncommitted')").run();
        rekeyCodexAccounts(f.db, { dbPath: f.path, now: 100 });
      }), /backup verification failed/);
      assert.equal(f.db.prepare("SELECT 1 FROM config WHERE key = 'earlier-write'").get(), undefined);
      assert.equal(f.db.prepare("SELECT 1 FROM accounts WHERE id = 'bare'").get() !== undefined, true);
    } finally { f.close(); }
  });

  it('a failing backup aborts with nothing written', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      const before = everyTableState(f.db);
      assert.throws(() => inTransaction(f.db, () => rekeyCodexAccounts(f.db, {
        dbPath: f.path,
        now: 100,
        backup: () => { throw new Error('backup failed'); },
      })), /backup failed/);
      assert.equal(everyTableState(f.db), before);
    } finally { f.close(); }
  });

  it('a no-move run and a later run take no backup', () => {
    const f = fixture();
    try {
      let calls = 0;
      const backup = () => { calls += 1; return join(f.path, 'unexpected.sqlite'); };
      inTransaction(f.db, () => rekeyCodexAccounts(f.db, { dbPath: f.path, now: 100, backup }));
      inTransaction(f.db, () => rekeyCodexAccounts(f.db, { dbPath: f.path, now: 101, backup }));
      assert.equal(calls, 0);
    } finally { f.close(); }
  });

  it('a recorded backup path whose file is gone ⇒ backupMissing true and no new copy', () => {
    const f = fixture();
    try {
      slot(f.db, 'user:bare', 'bare');
      account(f.db, 'bare', 'openai-codex');
      f.db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run('codex.rekey.backupPath', join(f.path, 'gone.sqlite'));
      let calls = 0;
      const summary = inTransaction(f.db, () => rekeyCodexAccounts(f.db, {
        dbPath: f.path,
        now: 100,
        backup: () => { calls += 1; return join(f.path, 'unexpected.sqlite'); },
      }));
      assert.equal(summary.backupTaken, undefined);
      assert.equal(summary.backupMissing, true);
      assert.equal(calls, 0);
    } finally { f.close(); }
  });
});

-- fresh store left by 503ece2ca35f87879650d9cd0129000c12fd8cbc (20260907); regenerate with scripts/store-schema-fixtures.mjs
PRAGMA user_version = 3;
BEGIN;
CREATE TABLE accounts (
        id TEXT PRIMARY KEY,
        provider TEXT,
        label TEXT,
        status TEXT,
        created_at INTEGER
      , grant_generation INTEGER DEFAULT 0);
CREATE TABLE snapshots (
        account_id TEXT,
        bucket TEXT,
        used_pct REAL,
        used REAL,
        limit_val REAL,
        remaining REAL,
        reset_at INTEGER,
        fetched_at INTEGER,
        source TEXT,
        confidence TEXT,
        PRIMARY KEY (account_id, bucket)
      );
CREATE TABLE decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER,
        session TEXT,
        harness TEXT,
        requested_model TEXT,
        effort TEXT,
        served_model TEXT,
        account_id TEXT,
        mode TEXT,
        reason TEXT,
        snapshot_json TEXT
      );
CREATE TABLE overrides (
        kind TEXT,
        account_id TEXT,
        session TEXT,
        until INTEGER
      );
CREATE TABLE poll_claims (
        account_id TEXT PRIMARY KEY,
        holder_id TEXT,
        claimed_at INTEGER,
        until INTEGER
      );
CREATE TABLE config (
        key TEXT PRIMARY KEY,
        value TEXT
      );
CREATE TABLE leases (
          name TEXT PRIMARY KEY,
          holder_pid INTEGER,
          holder_id TEXT,
          until INTEGER,
          generation INTEGER
        );
CREATE TABLE migrations (
          store TEXT PRIMARY KEY,
          state TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          detail_json TEXT
        );
INSERT INTO "accounts" VALUES ('acct-1', 'anthropic', 'accounts.label.1', 'accounts.status.1', 1001, 1001);
INSERT INTO "accounts" VALUES ('acct-2', 'openai-codex', 'accounts.label.2', 'accounts.status.2', 1002, 1002);
INSERT INTO "snapshots" VALUES ('acct-1', 'snapshots.bucket.1', 1.5, 1.5, 1.5, 1.5, 1001, 1001, 'snapshots.source.1', 'snapshots.confidence.1');
INSERT INTO "snapshots" VALUES ('acct-2', 'snapshots.bucket.2', 2.5, 2.5, 2.5, 2.5, 1002, 1002, 'snapshots.source.2', 'snapshots.confidence.2');
INSERT INTO "decisions" VALUES (11, 1001, 'decisions.session.1', 'decisions.harness.1', 'decisions.requested_model.1', 'decisions.effort.1', 'decisions.served_model.1', 'acct-1', 'decisions.mode.1', 'decisions.reason.1', 'decisions.snapshot_json.1');
INSERT INTO "decisions" VALUES (12, 1002, 'decisions.session.2', 'decisions.harness.2', 'decisions.requested_model.2', 'decisions.effort.2', 'decisions.served_model.2', 'acct-2', 'decisions.mode.2', 'decisions.reason.2', 'decisions.snapshot_json.2');
INSERT INTO "overrides" VALUES ('overrides.kind.1', 'acct-1', 'overrides.session.1', 1001);
INSERT INTO "overrides" VALUES ('overrides.kind.2', 'acct-2', 'overrides.session.2', 1002);
INSERT INTO "poll_claims" VALUES ('acct-1', 'poll_claims.holder_id.1', 1001, 1001);
INSERT INTO "poll_claims" VALUES ('acct-2', 'poll_claims.holder_id.2', 1002, 1002);
INSERT INTO "config" VALUES ('config.key.1', 'config.value.1');
INSERT INTO "config" VALUES ('config.key.2', 'config.value.2');
INSERT INTO "leases" VALUES ('leases.name.1', 1001, 'leases.holder_id.1', 1001, 1001);
INSERT INTO "leases" VALUES ('leases.name.2', 1002, 'leases.holder_id.2', 1002, 1002);
INSERT INTO "migrations" VALUES ('migrations.store.1', 'migrations.state.1', 1001, 'migrations.detail_json.1');
INSERT INTO "migrations" VALUES ('migrations.store.2', 'migrations.state.2', 1002, 'migrations.detail_json.2');
DELETE FROM sqlite_sequence;
INSERT INTO sqlite_sequence (name, seq) VALUES ('decisions', 12);
COMMIT;

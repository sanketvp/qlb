-- fresh store left by 07013a9f52f00a2060a78c40f43bac83aebbbd8f (20260913); regenerate with scripts/store-schema-fixtures.mjs
PRAGMA user_version = 4;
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
        snapshot_json TEXT,
        strategy TEXT,
        provider TEXT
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
CREATE TABLE policies (
          harness TEXT,
          virtual_model TEXT,
          real_model TEXT,
          effort TEXT,
          fallback_json TEXT,
          session_mode TEXT,
          created_at INTEGER,
          PRIMARY KEY (harness, virtual_model)
        );
INSERT INTO "accounts" VALUES ('acct-1', 'anthropic', 'accounts.label.1', 'accounts.status.1', 1001, 1001);
INSERT INTO "accounts" VALUES ('acct-2', 'openai-codex', 'accounts.label.2', 'accounts.status.2', 1002, 1002);
INSERT INTO "snapshots" VALUES ('acct-1', 'snapshots.bucket.1', 1.5, 1.5, 1.5, 1.5, 1001, 1001, 'snapshots.source.1', 'snapshots.confidence.1');
INSERT INTO "snapshots" VALUES ('acct-2', 'snapshots.bucket.2', 2.5, 2.5, 2.5, 2.5, 1002, 1002, 'snapshots.source.2', 'snapshots.confidence.2');
INSERT INTO "decisions" VALUES (11, 1001, 'decisions.session.1', 'decisions.harness.1', 'decisions.requested_model.1', 'decisions.effort.1', 'decisions.served_model.1', 'acct-1', 'decisions.mode.1', 'decisions.reason.1', 'decisions.snapshot_json.1', 'decisions.strategy.1', 'anthropic');
INSERT INTO "decisions" VALUES (12, 1002, 'decisions.session.2', 'decisions.harness.2', 'decisions.requested_model.2', 'decisions.effort.2', 'decisions.served_model.2', 'acct-2', 'decisions.mode.2', 'decisions.reason.2', 'decisions.snapshot_json.2', 'decisions.strategy.2', 'openai-codex');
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
INSERT INTO "policies" VALUES ('policies.harness.1', 'policies.virtual_model.1', 'policies.real_model.1', 'policies.effort.1', 'policies.fallback_json.1', 'policies.session_mode.1', 1001);
INSERT INTO "policies" VALUES ('policies.harness.2', 'policies.virtual_model.2', 'policies.real_model.2', 'policies.effort.2', 'policies.fallback_json.2', 'policies.session_mode.2', 1002);
DELETE FROM sqlite_sequence;
INSERT INTO sqlite_sequence (name, seq) VALUES ('decisions', 12);
COMMIT;

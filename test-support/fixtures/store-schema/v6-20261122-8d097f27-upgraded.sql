-- upgraded store left by 8d097f273608e7d1f62999a93318ecc461c59ee3 (20261122); regenerate with scripts/store-schema-fixtures.mjs
PRAGMA user_version = 6;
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
      , strategy TEXT, provider TEXT);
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
CREATE TABLE claude_slots (
        account_id TEXT PRIMARY KEY, slot_num INTEGER UNIQUE, email TEXT, alias TEXT, org_uuid TEXT,
        config_json TEXT NOT NULL, fingerprint TEXT, prev_fingerprint TEXT, threshold REAL,
        dead INTEGER NOT NULL DEFAULT 0, dead_reason TEXT, dead_at INTEGER, healed_at INTEGER,
        added_at INTEGER NOT NULL, last_active_at INTEGER, source TEXT, archived_at INTEGER
      );
CREATE TABLE codex_slots (
        account_id TEXT PRIMARY KEY, chatgpt_user_id TEXT NOT NULL, chatgpt_account_id TEXT NOT NULL,
        email TEXT, alias TEXT, fingerprint TEXT, prev_fingerprint TEXT, threshold REAL, last_refresh TEXT,
        dead INTEGER NOT NULL DEFAULT 0, dead_reason TEXT, dead_at INTEGER, healed_at INTEGER,
        pending_adopt INTEGER NOT NULL DEFAULT 0, added_at INTEGER NOT NULL, last_active_at INTEGER, source TEXT, archived_at INTEGER
      );
CREATE TABLE active_login (provider TEXT PRIMARY KEY, account_id TEXT, since INTEGER NOT NULL, set_by TEXT NOT NULL);
CREATE TABLE switch_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, provider TEXT NOT NULL, from_account TEXT, to_account TEXT NOT NULL,
        trigger TEXT NOT NULL, outcome TEXT NOT NULL, outgoing_kind TEXT, binding_json TEXT, steps_json TEXT, open_sessions_json TEXT, error TEXT,
        injected INTEGER NOT NULL DEFAULT 0, detail TEXT, published_at INTEGER, committed_at INTEGER
      );
CREATE TABLE usage_polls (
        provider TEXT NOT NULL, account_id TEXT NOT NULL, last_fetch_at INTEGER, last_attempt_at INTEGER, next_due_at INTEGER,
        last_status TEXT, consecutive_failures INTEGER NOT NULL DEFAULT 0, backoff_until INTEGER, last_429_at INTEGER, held_until INTEGER, poll_interval_s REAL, unpersisted_at INTEGER, codex_diag_class TEXT CHECK (codex_diag_class IS NULL OR codex_diag_class IN ('preflight-no-bare-account-id','transport-failure','unauthorized','forbidden-or-provider-ineligible','rate-limited','http-other','provider-gauge','success-unrecognized-shape')), codex_diag_http_status INTEGER CHECK (codex_diag_http_status IS NULL OR codex_diag_http_status BETWEEN 100 AND 599), codex_diag_endpoint TEXT CHECK (codex_diag_endpoint IS NULL OR codex_diag_endpoint IN ('none','wham','codex-api')), codex_diag_fallback_attempted INTEGER CHECK (codex_diag_fallback_attempted IS NULL OR codex_diag_fallback_attempted IN (0,1)), codex_diag_parser_shape TEXT CHECK (codex_diag_parser_shape IS NULL OR codex_diag_parser_shape IN ('not-applicable','recognized-primary-or-secondary','unrecognized-success')), codex_diag_entitlement_evidence TEXT CHECK (codex_diag_entitlement_evidence IS NULL OR codex_diag_entitlement_evidence IN ('unknown','provider-gauge-recognized','provider-forbidden-or-ineligible')),
        PRIMARY KEY (provider, account_id)
      );
CREATE TABLE relogin_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, provider TEXT NOT NULL, account_id TEXT,
        kind TEXT NOT NULL, detail TEXT, evidence TEXT, user_denied_at INTEGER
      );
CREATE TABLE health_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, phase TEXT NOT NULL, overall TEXT NOT NULL,
        failing_json TEXT NOT NULL, dead_slots_json TEXT NOT NULL, release_sha TEXT
      );
CREATE TABLE lineage_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, provider TEXT NOT NULL, account_id TEXT NOT NULL,
        from_fp TEXT, to_fp TEXT NOT NULL, cause TEXT NOT NULL, by TEXT NOT NULL, evidence TEXT
      );
CREATE TABLE lifecycle (
        id INTEGER PRIMARY KEY AUTOINCREMENT, state TEXT NOT NULL, began_at INTEGER NOT NULL, cutover_at INTEGER, window_end INTEGER,
        extended_at INTEGER, undo_began_at INTEGER, rollback_at INTEGER, retired_at INTEGER, closed_at INTEGER,
        release_sha TEXT, drill_done_at INTEGER, note TEXT, pre_fence_state TEXT
      , drill_began_at INTEGER);
CREATE TABLE codex_watch (switch_id INTEGER PRIMARY KEY, provider TEXT NOT NULL, outgoing TEXT NOT NULL, target TEXT NOT NULL, next_at INTEGER NOT NULL, until INTEGER NOT NULL);
CREATE TABLE import_runs (run_id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, committed_at INTEGER);
CREATE TABLE pi_export_targets (provider TEXT NOT NULL, target TEXT NOT NULL, slot_account_id TEXT NOT NULL, lineage_fp TEXT NOT NULL, recorded_at INTEGER NOT NULL, recorded_by TEXT NOT NULL DEFAULT 'pool-inventory', PRIMARY KEY (provider, target));
CREATE TABLE codex_live_observations (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, identity TEXT, lineage_fp TEXT, by TEXT NOT NULL);
CREATE UNIQUE INDEX lifecycle_one_open ON lifecycle ((1))
  WHERE state IN ('cutting-over','cutover','undoing','rolled-back','retired','aborted');
CREATE TABLE pi_export_inventories (provider TEXT PRIMARY KEY, recorded_at INTEGER NOT NULL, complete INTEGER NOT NULL);
CREATE TABLE pi_export_inventory_members (provider TEXT NOT NULL, target TEXT NOT NULL, slot_account_id TEXT, PRIMARY KEY (provider, target));
CREATE TABLE usage_discrepancies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      observed_at INTEGER NOT NULL,
      last_observed_at INTEGER NOT NULL,
      account_id TEXT NOT NULL,
      bucket TEXT NOT NULL,
      source_class TEXT NOT NULL CHECK (source_class IN ('provider-direct','local','import','advisory')),
      comparison_source_class TEXT CHECK (comparison_source_class IS NULL OR comparison_source_class IN ('provider-direct','local','import','advisory')),
      provider_observed_at INTEGER,
      comparison_observed_at INTEGER,
      provider_value REAL,
      comparison_value REAL,
      tolerance REAL NOT NULL,
      resolution TEXT NOT NULL CHECK (resolution IN ('provider-wins-discrepancy','provider-anomaly-unavailable'))
    );
CREATE UNIQUE INDEX usage_discrepancies_dedupe ON usage_discrepancies(
      account_id, bucket, source_class,
      COALESCE(comparison_source_class, ''),
      COALESCE(provider_value, 1e308),
      COALESCE(comparison_value, 1e308),
      resolution
    );
CREATE INDEX usage_discrepancies_last_observed_at ON usage_discrepancies(last_observed_at);
CREATE TABLE codex_stage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      recorded_at INTEGER NOT NULL,
      lifecycle_id INTEGER,
      build_stamp TEXT,
      flag_enabled INTEGER,
      stage INTEGER,
      evidence TEXT,
      through_id INTEGER,
      reason TEXT,
      detail_json TEXT
    );
CREATE UNIQUE INDEX codex_stage_events_latch_evidence
      ON codex_stage_events(evidence) WHERE kind = 'latch-set';
CREATE TABLE codex_watch_verdicts (
      switch_id INTEGER PRIMARY KEY,
      verdict TEXT NOT NULL,
      recorded_at INTEGER NOT NULL,
      detail_json TEXT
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
INSERT INTO "config" VALUES ('relogin.scrubbedAt', '1767225600000');
INSERT INTO "config" VALUES ('config.key.1', 'config.value.1');
INSERT INTO "config" VALUES ('config.key.2', 'config.value.2');
INSERT INTO "leases" VALUES ('leases.name.1', 1001, 'leases.holder_id.1', 1001, 1001);
INSERT INTO "leases" VALUES ('leases.name.2', 1002, 'leases.holder_id.2', 1002, 1002);
INSERT INTO "migrations" VALUES ('migrations.store.1', 'migrations.state.1', 1001, 'migrations.detail_json.1');
INSERT INTO "migrations" VALUES ('migrations.store.2', 'migrations.state.2', 1002, 'migrations.detail_json.2');
INSERT INTO "policies" VALUES ('policies.harness.1', 'policies.virtual_model.1', 'policies.real_model.1', 'policies.effort.1', 'policies.fallback_json.1', 'policies.session_mode.1', 1001);
INSERT INTO "policies" VALUES ('policies.harness.2', 'policies.virtual_model.2', 'policies.real_model.2', 'policies.effort.2', 'policies.fallback_json.2', 'policies.session_mode.2', 1002);
INSERT INTO "claude_slots" VALUES ('acct-1', 1001, 'claude_slots.email.1', 'claude_slots.alias.1', 'claude_slots.org_uuid.1', 'claude_slots.config_json.1', 'claude_slots.fingerprint.1', 'claude_slots.prev_fingerprint.1', 1.5, 1001, 'claude_slots.dead_reason.1', 1001, 1001, 1001, 1001, 'claude_slots.source.1', 1001);
INSERT INTO "claude_slots" VALUES ('acct-2', 1002, 'claude_slots.email.2', 'claude_slots.alias.2', 'claude_slots.org_uuid.2', 'claude_slots.config_json.2', 'claude_slots.fingerprint.2', 'claude_slots.prev_fingerprint.2', 2.5, 1002, 'claude_slots.dead_reason.2', 1002, 1002, 1002, 1002, 'claude_slots.source.2', 1002);
INSERT INTO "codex_slots" VALUES ('acct-1', 'codex_slots.chatgpt_user_id.1', 'codex_slots.chatgpt_account_id.1', 'codex_slots.email.1', 'codex_slots.alias.1', 'codex_slots.fingerprint.1', 'codex_slots.prev_fingerprint.1', 1.5, 'codex_slots.last_refresh.1', 1001, 'codex_slots.dead_reason.1', 1001, 1001, 1001, 1001, 1001, 'codex_slots.source.1', 1001);
INSERT INTO "codex_slots" VALUES ('acct-2', 'codex_slots.chatgpt_user_id.2', 'codex_slots.chatgpt_account_id.2', 'codex_slots.email.2', 'codex_slots.alias.2', 'codex_slots.fingerprint.2', 'codex_slots.prev_fingerprint.2', 2.5, 'codex_slots.last_refresh.2', 1002, 'codex_slots.dead_reason.2', 1002, 1002, 1002, 1002, 1002, 'codex_slots.source.2', 1002);
INSERT INTO "active_login" VALUES ('anthropic', 'acct-1', 1001, 'active_login.set_by.1');
INSERT INTO "active_login" VALUES ('openai-codex', 'acct-2', 1002, 'active_login.set_by.2');
INSERT INTO "switch_log" VALUES (11, 1001, 'anthropic', 'switch_log.from_account.1', 'switch_log.to_account.1', 'switch_log.trigger.1', 'switch_log.outcome.1', 'switch_log.outgoing_kind.1', 'switch_log.binding_json.1', 'switch_log.steps_json.1', 'switch_log.open_sessions_json.1', 'switch_log.error.1', 1001, 'switch_log.detail.1', 1001, 1001);
INSERT INTO "switch_log" VALUES (12, 1002, 'openai-codex', 'switch_log.from_account.2', 'switch_log.to_account.2', 'switch_log.trigger.2', 'switch_log.outcome.2', 'switch_log.outgoing_kind.2', 'switch_log.binding_json.2', 'switch_log.steps_json.2', 'switch_log.open_sessions_json.2', 'switch_log.error.2', 1002, 'switch_log.detail.2', 1002, 1002);
INSERT INTO "usage_polls" VALUES ('anthropic', 'acct-1', 1001, 1001, 1001, 'consume-consume-gate-unpersisted', 1001, 1001, 1001, 1001, 1.5, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "usage_polls" VALUES ('openai-codex', 'acct-2', 1002, 1002, 1002, 'ok', 1002, 1002, 1002, 1002, 2.5, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "relogin_events" VALUES (11, 1001, 'anthropic', 'acct-1', 'relogin_events.kind.1', 'relogin_events.detail.1', 'relogin_events.evidence.1', 1001);
INSERT INTO "relogin_events" VALUES (12, 1002, 'openai-codex', 'acct-2', 'relogin_events.kind.2', 'relogin_events.detail.2', 'relogin_events.evidence.2', 1002);
INSERT INTO "health_log" VALUES (11, 1001, 'health_log.phase.1', 'health_log.overall.1', 'health_log.failing_json.1', 'health_log.dead_slots_json.1', 'health_log.release_sha.1');
INSERT INTO "health_log" VALUES (12, 1002, 'health_log.phase.2', 'health_log.overall.2', 'health_log.failing_json.2', 'health_log.dead_slots_json.2', 'health_log.release_sha.2');
INSERT INTO "lineage_log" VALUES (11, 1001, 'anthropic', 'acct-1', 'lineage_log.from_fp.1', 'lineage_log.to_fp.1', 'lineage_log.cause.1', 'lineage_log.by.1', 'lineage_log.evidence.1');
INSERT INTO "lineage_log" VALUES (12, 1002, 'openai-codex', 'acct-2', 'lineage_log.from_fp.2', 'lineage_log.to_fp.2', 'lineage_log.cause.2', 'lineage_log.by.2', 'lineage_log.evidence.2');
INSERT INTO "lifecycle" VALUES (11, 'closed', 1001, 1001, 1001, 1001, 1001, 1001, 1001, 1001, 'lifecycle.release_sha.1', 1001, 'lifecycle.note.1', 'lifecycle.pre_fence_state.1', 1001);
INSERT INTO "lifecycle" VALUES (12, 'cutover', 1002, 1002, 1002, 1002, 1002, 1002, 1002, 1002, 'lifecycle.release_sha.2', 1002, 'lifecycle.note.2', 'lifecycle.pre_fence_state.2', 1002);
INSERT INTO "codex_watch" VALUES (11, 'anthropic', 'codex_watch.outgoing.1', 'codex_watch.target.1', 1001, 1001);
INSERT INTO "codex_watch" VALUES (12, 'openai-codex', 'codex_watch.outgoing.2', 'codex_watch.target.2', 1002, 1002);
INSERT INTO "import_runs" VALUES ('import_runs.run_id.1', 1001, 1001);
INSERT INTO "import_runs" VALUES ('import_runs.run_id.2', 1002, 1002);
INSERT INTO "pi_export_targets" VALUES ('anthropic', 'pi_export_targets.target.1', 'pi_export_targets.slot_account_id.1', 'pi_export_targets.lineage_fp.1', 1001, 'pi_export_targets.recorded_by.1');
INSERT INTO "pi_export_targets" VALUES ('openai-codex', 'pi_export_targets.target.2', 'pi_export_targets.slot_account_id.2', 'pi_export_targets.lineage_fp.2', 1002, 'pi_export_targets.recorded_by.2');
INSERT INTO "codex_live_observations" VALUES (11, 1001, 'codex_live_observations.identity.1', 'codex_live_observations.lineage_fp.1', 'codex_live_observations.by.1');
INSERT INTO "codex_live_observations" VALUES (12, 1002, 'codex_live_observations.identity.2', 'codex_live_observations.lineage_fp.2', 'codex_live_observations.by.2');
INSERT INTO "pi_export_inventories" VALUES ('anthropic', 1001, 1001);
INSERT INTO "pi_export_inventories" VALUES ('openai-codex', 1002, 1002);
INSERT INTO "pi_export_inventory_members" VALUES ('anthropic', 'pi_export_inventory_members.target.1', 'pi_export_inventory_members.slot_account_id.1');
INSERT INTO "pi_export_inventory_members" VALUES ('openai-codex', 'pi_export_inventory_members.target.2', 'pi_export_inventory_members.slot_account_id.2');
INSERT INTO "usage_discrepancies" VALUES (11, 1001, 1001, 'acct-1', 'usage_discrepancies.bucket.1', 'provider-direct', 'local', 1001, 1001, 1.5, 1.5, 1.5, 'provider-wins-discrepancy');
INSERT INTO "usage_discrepancies" VALUES (12, 1002, 1002, 'acct-2', 'usage_discrepancies.bucket.2', 'provider-direct', 'local', 1002, 1002, 2.5, 2.5, 2.5, 'provider-anomaly-unavailable');
INSERT INTO "codex_stage_events" VALUES (11, 'codex_stage_events.kind.1', 1001, 1001, 'codex_stage_events.build_stamp.1', 1001, 1001, 'codex_stage_events.evidence.1', 1001, 'codex_stage_events.reason.1', 'codex_stage_events.detail_json.1');
INSERT INTO "codex_stage_events" VALUES (12, 'codex_stage_events.kind.2', 1002, 1002, 'codex_stage_events.build_stamp.2', 1002, 1002, 'codex_stage_events.evidence.2', 1002, 'codex_stage_events.reason.2', 'codex_stage_events.detail_json.2');
INSERT INTO "codex_watch_verdicts" VALUES (11, 'codex_watch_verdicts.verdict.1', 1001, 'codex_watch_verdicts.detail_json.1');
INSERT INTO "codex_watch_verdicts" VALUES (12, 'codex_watch_verdicts.verdict.2', 1002, 'codex_watch_verdicts.detail_json.2');
DELETE FROM sqlite_sequence;
INSERT INTO sqlite_sequence (name, seq) VALUES ('codex_live_observations', 12);
INSERT INTO sqlite_sequence (name, seq) VALUES ('codex_stage_events', 12);
INSERT INTO sqlite_sequence (name, seq) VALUES ('decisions', 12);
INSERT INTO sqlite_sequence (name, seq) VALUES ('health_log', 12);
INSERT INTO sqlite_sequence (name, seq) VALUES ('lifecycle', 12);
INSERT INTO sqlite_sequence (name, seq) VALUES ('lineage_log', 12);
INSERT INTO sqlite_sequence (name, seq) VALUES ('relogin_events', 12);
INSERT INTO sqlite_sequence (name, seq) VALUES ('switch_log', 12);
INSERT INTO sqlite_sequence (name, seq) VALUES ('usage_discrepancies', 12);
COMMIT;

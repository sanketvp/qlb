// SQLite backend: Node's built-in `node:sqlite` (DatabaseSync).
// Verified available in this environment (Node v26.5.0). Spec §4.1 mentions
// better-sqlite3 for the same synchronous BEGIN IMMEDIATE style; node:sqlite
// provides that without a native addon, so we use it instead of adding a
// dependency. If `node:sqlite` is ever unavailable, switch to `better-sqlite3`.
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { LATEST_CLAUDE_REFRESH_SQL } from './claude-login-expiry';
import { assertStoredReloginFields, isReloginEvidenceClass, reloginDetailFingerprint, reloginDetailValue } from './relogin-fields';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { backup, DatabaseSync, type StatementSync } from 'node:sqlite';
import { inspectAccountSafety, safetyRefusalMessage } from './accounts-prune';
import { config } from './config';
import { redactJson, redactKeyValueText, redactSecrets } from './redact';
import { ROW_FLOOR_TS_SQL } from './row-floor';
import type { BucketReading, Confidence } from './types';
import { parseCodexRecoveryFence, type CodexRecoveryFence } from './codex-sessions';
import type { CodexWatch } from './codex-switch';
import { classifyProviderPercentage } from './routing-authority';
import { newerSchemaMessage, readUserVersion, SCHEMA_VERSION } from './schema-version';
import { assertCodexUsageDiagnosticAttempt, type CodexUsageDiagnosticAttempt } from './codex-usage-diagnostic-shared';
export { SCHEMA_VERSION };

/** The first lineage_log id written by a build that marks a Keychain-ahead row head (H7). */
export const LINEAGE_MARKS_SINCE_KEY = 'lineage.keychainAheadMarksSince';

export const DEFAULT_DB_PATH = config.dbPath;

export interface AccountRow {
  id: string;
  provider: string;
  label: string;
  status: string;
  created_at: number;
  grant_generation: number;
}

export interface PollClaimRow {
  account_id: string;
  holder_id: string;
  claimed_at: number;
  until: number;
}

/** Scheduler and outcome state for one provider/account usage poll. Times are epoch seconds. */
export interface UsagePollRow {
  accountId: string;
  lastFetchAt: number | null;
  lastAttemptAt: number | null;
  nextDueAt: number | null;
  pollIntervalS: number | null;
  lastStatus: string | null;
  consecutiveFailures: number;
  backoffUntil: number | null;
  last429At: number | null;
  heldUntil: number | null;
}

export interface AnthropicAutoswitchBreakerRow {
  ts: number;
  trigger: string;
  outcome: string;
  automatic: boolean;
  injected: boolean;
}

/** Shared by Store and read-only consumers so breaker state has one projection. */
export function listAnthropicAutoswitchBreakerRows(db: DatabaseSync): AnthropicAutoswitchBreakerRow[] {
  return (db.prepare(`SELECT committed_at AS ts, trigger, outcome,
    CASE WHEN trigger = 'manual' THEN 0 ELSE 1 END AS automatic, injected
    FROM switch_log
    WHERE provider = 'anthropic' AND committed_at IS NOT NULL`).all() as Array<{
    ts: number; trigger: string; outcome: string; automatic: number; injected: number;
  }>).map((row) => ({ ...row, automatic: row.automatic !== 0, injected: row.injected !== 0 }));
}

export interface UsagePollResult {
  attemptedAt: number;
  status: string;
  readings?: Record<string, BucketReading>;
  http429?: boolean;
  /** Provider Retry-After, in seconds, for a failed usage fetch. */
  retryAfterS?: number;
  /** Finite redacted result from the explicitly authorized Codex usage refresh. */
  codexDiagnostic?: CodexUsageDiagnosticAttempt;
  versionBeforeFetch?: number | null;
}

function isSupersededPoll(
  stored: { rowid: number; last_fetch_at: number | null } | undefined,
  result: UsagePollResult,
): boolean {
  if (stored?.last_fetch_at == null) return false;
  return stored.last_fetch_at > result.attemptedAt
    || (stored.last_fetch_at === result.attemptedAt && stored.rowid !== result.versionBeforeFetch);
}

/** Every differing provider and QLB percentage is a discrepancy. */
export const USAGE_DISCREPANCY_TOLERANCE_PCT = 0;
export const USAGE_DISCREPANCY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const USAGE_DISCREPANCY_MAX_ROWS = 10_000;
export const CLAUDE_WIPED_EPISODE_KEY = 'auto.anthropic.wipedEpisode';

export type UsageSourceClass = 'provider-direct' | 'local' | 'import' | 'advisory';
export type UsageDiscrepancyResolution = 'provider-wins-discrepancy' | 'provider-anomaly-unavailable';

export interface UsageObservation {
  usedPct: number | null;
  used?: number | null;
  limit?: number | null;
  remaining?: number | null;
  resetAt?: number | null;
  fetchedAt: number;
  source: string;
  confidence: string;
}

export interface UsageDiscrepancyAggregate {
  discrepancies: number;
  anomalies: number;
}

function usageFailureBackoffS(failures: number, retryAfterS: number | undefined, rateLimited: boolean): number {
  const computed = Math.min(30 * (2 ** Math.min(Math.max(0, failures - 1), 32)), 600);
  if (typeof retryAfterS !== 'number' || !Number.isFinite(retryAfterS)) return computed;
  if (retryAfterS === 0) return rateLimited ? Math.min(Math.max(computed, 300), 600) : computed;
  let asked = Math.max(0, retryAfterS);
  if (asked > 600 && rateLimited) asked += 900;
  return Math.max(computed, Math.min(asked, rateLimited ? 4500 : 3600));
}

/** Credential-refresh lease (§4.7 / §4.8.2). De-duplication only — not a correctness fence. */
export interface LeaseRow {
  name: string;
  holder_pid: number;
  holder_id: string;
  until: number;
  generation: number;
}

/** Immutable lineage edge retained for successor proofs (S46). */
export interface LineageTransitionRow {
  from_fp: string | null;
  to_fp: string;
}

/** Current slot lineage and its immediate predecessor, when this provider has slots. */
export interface SlotLineageRow {
  fingerprint: string | null;
  prev_fingerprint: string | null;
}

/** Public S56 view of a managed Codex slot; credential bytes stay in Keychain. */
export interface CodexSlotRecord {
  accountId: string;
  chatgptUserId: string;
  chatgptAccountId: string;
  fingerprint: string | null;
  prevFingerprint: string | null;
  dead: boolean;
  pendingAdopt: boolean;
}

/** Read-only anthropic slot view used by the Pi pool inventory. */
export interface AnthropicSlotLineageRow {
  accountId: string;
  fingerprint: string | null;
}

/** Read-only full lineage component for one active Anthropic slot (S46/S61). */
export interface AnthropicSlotLineageChainRow {
  accountId: string;
  lineages: string[];
}

/** Read-only full lineage component for one active Codex slot (S46/S61). */
export interface CodexSlotLineageChainRow {
  accountId: string;
  source: string | null;
  lineages: string[];
}

/** The durable writer provenance for a Pi export target. */
export type PiExportTargetRecordedBy = 'pool-inventory' | 'pi-migrate';

/** S61's durable undo-export mapping for an anthropic-pool entry. */
export interface PiExportTargetRow {
  provider: string;
  target: string;
  slotAccountId: string;
  lineageFp: string;
  recordedAt: number;
  recordedBy: PiExportTargetRecordedBy;
}

/** Input permits callers without provenance to use the pool-inventory default. */
export type PiExportTargetInput = Omit<PiExportTargetRow, 'recordedBy'> & {
  recordedBy?: PiExportTargetRecordedBy;
};

export interface PiExportInventorySnapshot {
  recordedAt: number;
  complete: boolean;
  members: Array<{ target: string; slotAccountId: string | null }>;
}

export type PiExportInventoryClassified = PiExportInventorySnapshot & {
  targets: PiExportTargetInput[];
};

/** Atomic admission/insert result for the add-only Pi export inventory write. */
export interface PiExportTargetRecordResult {
  ok: boolean;
  code?: string;
}

/** Result of classifying and add-only recording on one immediate transaction. */
export type PiExportTargetClassifiedRecordResult<T> =
  | { ok: true; result: T }
  | { ok: false; code?: string };

/** Credential-migration journal (§4.8.3). One row per native store. */
export interface MigrationRow {
  store: string;
  state: string;
  updated_at: number;
  detail_json: string;
}

/** Virtual-model policy lookup (§4.9.2b). */
export interface PolicyRow {
  harness: string;
  virtual_model: string;
  real_model: string;
  effort: string;
  fallback_json: string;
  session_mode: string;
  created_at: number;
}

export function refreshLeaseName(accountId: string): string {
  return `refresh:${accountId}`;
}

export interface AutoswitchSettings {
  threshold: number;
  weeklyThreshold: number | null;
  cooldownSeconds: number;
  hysteresisPct: number;
  unhealthyTicks: number;
  strategy: 'best' | 'consume-first';
}

function clampedConfigNumber(raw: string | null, fallback: number, minimum: number, maximum: number, integer = false): number {
  const parsed = raw == null || raw.trim() === '' ? NaN : Number(raw);
  const value = Number.isFinite(parsed) ? parsed : fallback;
  const bounded = Math.min(maximum, Math.max(minimum, value));
  return integer ? Math.trunc(bounded) : bounded;
}

export interface OverrideRow {
  kind: string;
  account_id: string;
  session: string | null;
  until: number | null;
}

export const ROUTING_DECISION_MODES = [
  'headroom',
  'all-in',
  'fallback',
  'fallback-all-in',
  'pin',
  'spread',
  'round-robin',
  'failover',
  'pin_unavailable',
  'unavailable',
  'exhausted',
] as const;

const ROUTING_MODE_SQL = ROUTING_DECISION_MODES.map((mode) => `'${mode}'`).join(', ');

export interface DecisionInput {
  ts?: number;
  session?: string | null;
  harness?: string | null;
  requested_model: string;
  effort?: string | null;
  served_model?: string | null;
  account_id?: string | null;
  mode: string;
  reason: string;
  snapshot_json: string;
  strategy?: string | null;
  provider?: string | null;
}

/** Row shape of `decisions` as stored today (no `outcome` column). */
export interface DecisionRow {
  id: number;
  ts: number;
  session: string | null;
  harness: string | null;
  requested_model: string;
  effort: string | null;
  served_model: string | null;
  account_id: string | null;
  mode: string;
  reason: string;
  snapshot_json: string;
  strategy: string | null;
  provider: string | null;
}

export interface DecisionsReader {
  listRoutingDecisions(limit: number): DecisionRow[];
  getAccountProvider(accountId: string): string | null;
  close(): void;
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return cols.some((c) => c.name === column);
}

const DECISION_SELECT = `id, ts, session, harness, requested_model, effort, served_model,
                account_id, mode, reason, snapshot_json, strategy, provider`;

/** Thrown by openDecisionsReader when a read-only open cannot create WAL sidecars. */
export const WAL_SIDECAR_UNREADABLE = 'WAL_SIDECAR_UNREADABLE';

export function isWalSidecarUnreadableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const extra =
    err && typeof err === 'object'
      ? `${'code' in err ? String((err as { code: unknown }).code) : ''} ${
          'errstr' in err ? String((err as { errstr: unknown }).errstr) : ''
        } ${'errcode' in err ? String((err as { errcode: unknown }).errcode) : ''}`
      : '';
  const combined = `${msg} ${extra}`.toLowerCase();
  const errcode =
    err && typeof err === 'object' && 'errcode' in err
      ? Number((err as { errcode: unknown }).errcode)
      : NaN;
  // SQLITE_PERM=3, SQLITE_READONLY=8, SQLITE_CANTOPEN=14, SQLITE_IOERR=10
  if (errcode === 3 || errcode === 8 || errcode === 14 || errcode === 10) return true;
  return (
    combined.includes('attempt to write a readonly database') ||
    combined.includes('readonly database') ||
    combined.includes('unable to open database file') ||
    combined.includes('cantopen') ||
    combined.includes('disk i/o error') ||
    combined.includes('permission denied')
  );
}

export function walSidecarUnreadableMessage(dir: string): string {
  return `qlb audit: store is not readable without write access to ${dir} (WAL sidecar); run from a writable location or vacuum the store`;
}

function throwIfWalSidecar(err: unknown): never {
  if (isWalSidecarUnreadableError(err) || (err instanceof Error && err.message === WAL_SIDECAR_UNREADABLE)) {
    throw new Error(WAL_SIDECAR_UNREADABLE);
  }
  throw err;
}

export function openDecisionsReader(path: string): DecisionsReader | null {
  if (!existsSync(path)) return null;
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { readOnly: true });
  } catch (err) {
    throwIfWalSidecar(err);
  }
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const version = readUserVersion(db);
    if (version > SCHEMA_VERSION) {
      throw new Error(newerSchemaMessage(version));
    }
    const strategySelect = hasColumn(db, 'decisions', 'strategy')
      ? 'strategy, provider'
      : 'NULL AS strategy, NULL AS provider';
    const listStmt = db.prepare(`
      SELECT id, ts, session, harness, requested_model, effort, served_model,
             account_id, mode, reason, snapshot_json, ${strategySelect}
      FROM decisions
      WHERE mode IN (${ROUTING_MODE_SQL})
      ORDER BY ts DESC, id DESC
      LIMIT ?
    `);
    let accountStmt: ReturnType<DatabaseSync['prepare']> | null = null;
    try {
      accountStmt = db.prepare('SELECT provider FROM accounts WHERE id = ?');
    } catch {
      accountStmt = null;
    }
    return {
      listRoutingDecisions(limit: number): DecisionRow[] {
        const n = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 0;
        try {
          return listStmt.all(n) as unknown as DecisionRow[];
        } catch (err) {
          throwIfWalSidecar(err);
        }
      },
      getAccountProvider(accountId: string): string | null {
        if (!accountStmt) return null;
        try {
          const row = accountStmt.get(accountId) as { provider: string } | undefined;
          return row?.provider ?? null;
        } catch {
          return null;
        }
      },
      close(): void {
        db.close();
      },
    };
  } catch (err) {
    try {
      db.close();
    } catch {
      // preserve the original error
    }
    throwIfWalSidecar(err);
  }
}

function switchToWal(db: DatabaseSync): void {
  const deadline = performance.now() + 5000;
  for (;;) {
    try {
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('PRAGMA busy_timeout = 5000');
      return;
    } catch (error) {
      // SQLite skips the busy handler while another process writes to a rollback-journal database.
      const remaining = deadline - performance.now();
      if ((error as { errcode?: number }).errcode !== 5 || remaining <= 0) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(10, remaining));
      db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(deadline - performance.now()))}`);
    }
  }
}

/** Opens a short-lived store connection with the same lock contract as Store. */
export function openStoreConnection(dbPath: string, readOnly = false): DatabaseSync {
  const db = new DatabaseSync(dbPath, { readOnly });
  try {
    // Match Store: install the busy handler before a lock-taking WAL request.
    db.exec('PRAGMA busy_timeout = 5000');
    if (!readOnly && dbPath !== ':memory:') switchToWal(db);
    return db;
  } catch (error) {
    try { db.close(); } catch { /* preserve the open error */ }
    throw error;
  }
}

function ensurePrivateDir(dir: string): void {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  try {
    chmodSync(dir, 0o700);
  } catch {
    // best-effort; non-fatal on some filesystems
  }
}

type BackupVerifier = (source: DatabaseSync, copy: DatabaseSync) => boolean;

const LIFECYCLE_ONE_OPEN_INDEX_SQL = `CREATE UNIQUE INDEX lifecycle_one_open ON lifecycle ((1))
  WHERE state IN ('cutting-over','cutover','undoing','rolled-back','retired','aborted')`;

// sqlite_master keeps each statement's text, whitespace included.
const CORE_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, provider TEXT, label TEXT, status TEXT, created_at INTEGER, grant_generation INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS snapshots (account_id TEXT, bucket TEXT, used_pct REAL, used REAL, limit_val REAL, remaining REAL, reset_at INTEGER, fetched_at INTEGER, source TEXT, confidence TEXT, PRIMARY KEY (account_id, bucket));
  CREATE TABLE IF NOT EXISTS overrides (kind TEXT, account_id TEXT, session TEXT, until INTEGER);
  CREATE TABLE IF NOT EXISTS poll_claims (account_id TEXT PRIMARY KEY, holder_id TEXT, claimed_at INTEGER, until INTEGER);
  CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE IF NOT EXISTS leases (name TEXT PRIMARY KEY, holder_pid INTEGER, holder_id TEXT, until INTEGER, generation INTEGER);
  CREATE TABLE IF NOT EXISTS migrations (store TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at INTEGER NOT NULL, detail_json TEXT);
  CREATE TABLE IF NOT EXISTS policies (harness TEXT, virtual_model TEXT, real_model TEXT, effort TEXT, fallback_json TEXT, session_mode TEXT, created_at INTEGER, PRIMARY KEY (harness, virtual_model));
`;

const V5_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS decisions (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, session TEXT, harness TEXT, requested_model TEXT, effort TEXT, served_model TEXT, account_id TEXT, mode TEXT, reason TEXT, snapshot_json TEXT, strategy TEXT, provider TEXT);
  CREATE TABLE IF NOT EXISTS claude_slots (account_id TEXT PRIMARY KEY, slot_num INTEGER UNIQUE, email TEXT, alias TEXT, org_uuid TEXT, config_json TEXT NOT NULL, fingerprint TEXT, prev_fingerprint TEXT, threshold REAL, dead INTEGER NOT NULL DEFAULT 0, dead_reason TEXT, dead_at INTEGER, healed_at INTEGER, added_at INTEGER NOT NULL, last_active_at INTEGER, source TEXT, archived_at INTEGER);
  CREATE TABLE IF NOT EXISTS codex_slots (account_id TEXT PRIMARY KEY, chatgpt_user_id TEXT NOT NULL, chatgpt_account_id TEXT NOT NULL, email TEXT, alias TEXT, fingerprint TEXT, prev_fingerprint TEXT, threshold REAL, last_refresh TEXT, dead INTEGER NOT NULL DEFAULT 0, dead_reason TEXT, dead_at INTEGER, healed_at INTEGER, pending_adopt INTEGER NOT NULL DEFAULT 0, added_at INTEGER NOT NULL, last_active_at INTEGER, source TEXT, archived_at INTEGER);
  CREATE TABLE IF NOT EXISTS active_login (provider TEXT PRIMARY KEY, account_id TEXT, since INTEGER NOT NULL, set_by TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS switch_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, provider TEXT NOT NULL, from_account TEXT, to_account TEXT NOT NULL, trigger TEXT NOT NULL, outcome TEXT NOT NULL, outgoing_kind TEXT, binding_json TEXT, steps_json TEXT, open_sessions_json TEXT, error TEXT, injected INTEGER NOT NULL DEFAULT 0, detail TEXT, published_at INTEGER, committed_at INTEGER);
  CREATE TABLE IF NOT EXISTS usage_polls (provider TEXT NOT NULL, account_id TEXT NOT NULL, last_fetch_at INTEGER, last_attempt_at INTEGER, next_due_at INTEGER, poll_interval_s REAL, last_status TEXT, consecutive_failures INTEGER NOT NULL DEFAULT 0, backoff_until INTEGER, last_429_at INTEGER, held_until INTEGER, unpersisted_at INTEGER, codex_diag_class TEXT CHECK (codex_diag_class IS NULL OR codex_diag_class IN ('preflight-no-bare-account-id','transport-failure','unauthorized','forbidden-or-provider-ineligible','rate-limited','http-other','provider-gauge','success-unrecognized-shape')), codex_diag_http_status INTEGER CHECK (codex_diag_http_status IS NULL OR codex_diag_http_status BETWEEN 100 AND 599), codex_diag_endpoint TEXT CHECK (codex_diag_endpoint IS NULL OR codex_diag_endpoint IN ('none','wham','codex-api')), codex_diag_fallback_attempted INTEGER CHECK (codex_diag_fallback_attempted IS NULL OR codex_diag_fallback_attempted IN (0,1)), codex_diag_parser_shape TEXT CHECK (codex_diag_parser_shape IS NULL OR codex_diag_parser_shape IN ('not-applicable','recognized-primary-or-secondary','unrecognized-success')), codex_diag_entitlement_evidence TEXT CHECK (codex_diag_entitlement_evidence IS NULL OR codex_diag_entitlement_evidence IN ('unknown','provider-gauge-recognized','provider-forbidden-or-ineligible')), PRIMARY KEY (provider, account_id));
  CREATE TABLE IF NOT EXISTS relogin_events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, provider TEXT NOT NULL, account_id TEXT, kind TEXT NOT NULL, detail TEXT, evidence TEXT, user_denied_at INTEGER);
  CREATE TABLE IF NOT EXISTS health_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, phase TEXT NOT NULL, overall TEXT NOT NULL, failing_json TEXT NOT NULL, dead_slots_json TEXT NOT NULL, release_sha TEXT);
  CREATE TABLE IF NOT EXISTS lineage_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, provider TEXT NOT NULL, account_id TEXT NOT NULL, from_fp TEXT, to_fp TEXT NOT NULL, cause TEXT NOT NULL, by TEXT NOT NULL, evidence TEXT);
  CREATE TABLE IF NOT EXISTS lifecycle (id INTEGER PRIMARY KEY AUTOINCREMENT, state TEXT NOT NULL, began_at INTEGER NOT NULL, cutover_at INTEGER, window_end INTEGER, extended_at INTEGER, undo_began_at INTEGER, rollback_at INTEGER, retired_at INTEGER, closed_at INTEGER, release_sha TEXT, drill_began_at INTEGER, drill_done_at INTEGER, note TEXT, pre_fence_state TEXT);
  CREATE TABLE IF NOT EXISTS codex_watch (switch_id INTEGER PRIMARY KEY, provider TEXT NOT NULL, outgoing TEXT NOT NULL, target TEXT NOT NULL, next_at INTEGER NOT NULL, until INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS import_runs (run_id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, committed_at INTEGER);
  CREATE TABLE IF NOT EXISTS pi_export_targets (provider TEXT NOT NULL, target TEXT NOT NULL, slot_account_id TEXT NOT NULL, lineage_fp TEXT NOT NULL, recorded_at INTEGER NOT NULL, recorded_by TEXT NOT NULL DEFAULT 'pool-inventory', PRIMARY KEY (provider, target));
  CREATE TABLE IF NOT EXISTS pi_export_inventories (provider TEXT PRIMARY KEY, recorded_at INTEGER NOT NULL, complete INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS pi_export_inventory_members (provider TEXT NOT NULL, target TEXT NOT NULL, slot_account_id TEXT, PRIMARY KEY (provider, target));
  CREATE TABLE IF NOT EXISTS codex_live_observations (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, identity TEXT, lineage_fp TEXT, by TEXT NOT NULL);
`;

const LATER_TABLES_SQL = `
    CREATE TABLE IF NOT EXISTS usage_discrepancies (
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
    CREATE TABLE IF NOT EXISTS codex_stage_events (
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
    CREATE TABLE IF NOT EXISTS codex_watch_verdicts (
      switch_id INTEGER PRIMARY KEY,
      verdict TEXT NOT NULL,
      recorded_at INTEGER NOT NULL,
      detail_json TEXT
    );
`;

const LATER_INDEXES_SQL = `
    CREATE UNIQUE INDEX IF NOT EXISTS usage_discrepancies_dedupe ON usage_discrepancies(
      account_id, bucket, source_class,
      COALESCE(comparison_source_class, ''),
      COALESCE(provider_value, 1e308),
      COALESCE(comparison_value, 1e308),
      resolution
    );
    CREATE INDEX IF NOT EXISTS usage_discrepancies_last_observed_at ON usage_discrepancies(last_observed_at);
    CREATE UNIQUE INDEX IF NOT EXISTS codex_stage_events_latch_evidence
      ON codex_stage_events(evidence) WHERE kind = 'latch-set';
`;

const STORE_TABLES_SQL = CORE_TABLES_SQL + V5_TABLES_SQL + LATER_TABLES_SQL;

interface V5ColumnShape {
  name: string;
  definition: string;
  type: string;
  notNull: boolean;
  defaultValue: string | null;
  primaryKeyOrder: number;
  unique: boolean;
}

interface V5TableShape {
  columns: V5ColumnShape[];
  sql: string;
}

interface TableColumn {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
  hidden?: number;
}

function splitColumnDefinitions(definitions: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < definitions.length; index += 1) {
    if (definitions[index] === '(') depth += 1;
    if (definitions[index] === ')') depth -= 1;
    if (definitions[index] === ',' && depth === 0) {
      parts.push(definitions.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(definitions.slice(start).trim());
  return parts;
}

function loadTableShapes(sql: string): Map<string, V5TableShape> {
  const tables = new Map<string, V5TableShape>();
  for (const match of sql.matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*?)\);/g)) {
    const [, name, definitions] = match;
    const parts = splitColumnDefinitions(definitions);
    const tablePrimaryKey = parts.find((definition) => /^PRIMARY KEY\s*\(/i.test(definition));
    const primaryKeyNames = tablePrimaryKey
      ? (tablePrimaryKey.match(/\(([^)]+)\)/)?.[1].split(',').map((column) => column.trim().replace(/^"|"$/g, '')) ?? [])
      : [];
    const columns = parts.flatMap((definition): V5ColumnShape[] => {
      if (/^(PRIMARY|UNIQUE|CHECK|CONSTRAINT|FOREIGN)\b/i.test(definition)) return [];
      const column = /^(\w+)\s+(\w+)/.exec(definition);
      if (!column) return [];
      const defaultMatch = /\bDEFAULT\s+([^\s,]+)/i.exec(definition);
      const tablePrimaryKeyOrder = primaryKeyNames.indexOf(column[1]) + 1;
      return [{
        name: column[1],
        definition,
        type: column[2],
        notNull: /\bNOT NULL\b/i.test(definition),
        defaultValue: defaultMatch?.[1] ?? null,
        primaryKeyOrder: /\bPRIMARY KEY\b/i.test(definition) ? 1 : tablePrimaryKeyOrder,
        unique: /\bUNIQUE\b/i.test(definition),
      }];
    });
    tables.set(name, { columns, sql: `CREATE TABLE ${name} (${definitions})` });
  }
  return tables;
}

const v5TableShapes = loadTableShapes(V5_TABLES_SQL);
const storeTableShapes = loadTableShapes(STORE_TABLES_SQL);

/** Every table this build's schema declares. */
export const STORE_TABLE_NAMES: ReadonlySet<string> = new Set(storeTableShapes.keys());

// An appended column lands last, so this order is part of the stored schema.
const APPENDED_COLUMNS = ([
  ['accounts', ['grant_generation']],
  ['decisions', ['strategy', 'provider']],
  ['usage_polls', ['poll_interval_s', 'codex_diag_class', 'codex_diag_http_status', 'codex_diag_endpoint', 'codex_diag_fallback_attempted', 'codex_diag_parser_shape', 'codex_diag_entitlement_evidence']],
  ['claude_slots', ['archived_at']],
  ['codex_slots', ['pending_adopt', 'archived_at']],
  ['switch_log', ['injected', 'detail', 'published_at', 'committed_at']],
  ['relogin_events', ['evidence', 'user_denied_at']],
  ['lineage_log', ['evidence']],
  ['lifecycle', ['drill_began_at', 'pre_fence_state']],
  ['pi_export_targets', ['recorded_by']],
] as const).flatMap(([table, names]) => names.map((name) => {
  const column = storeTableShapes.get(table)?.columns.find((declared) => declared.name === name);
  if (!column) throw new Error(`the store schema declares no ${table}.${name}`);
  return { table, name, definition: column.definition };
}));

function appendMissingColumns(db: DatabaseSync): void {
  for (const { table, name, definition } of APPENDED_COLUMNS) {
    if (!hasColumn(db, table, name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
  }
}

function userTableCounts(db: DatabaseSync): Map<string, number> {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>;
  const counts = new Map<string, number>();
  for (const { name } of tables) {
    // Names originate in sqlite_master, not caller input.
    const row = db.prepare(`SELECT count(*) AS count FROM "${name.replace(/"/g, '""')}"`).get() as { count: number };
    counts.set(name, row.count);
  }
  return counts;
}

function tableContentDigest(db: DatabaseSync, table: string): string {
  // Table names are read from sqlite_master. rowid gives a deterministic order
  // for the rowid tables used by this store; the column-order fallback supports
  // callers of the exported backup helper with WITHOUT ROWID tables.
  const quoted = `"${table.replace(/"/g, '""')}"`;
  let rows: unknown[];
  try {
    rows = db.prepare(`SELECT * FROM ${quoted} ORDER BY rowid`).all();
  } catch {
    const columns = db.prepare(`PRAGMA table_info(${quoted})`).all() as Array<{ name: string }>;
    const order = columns.map(({ name }) => `"${name.replace(/"/g, '""')}"`).join(', ');
    rows = db.prepare(`SELECT * FROM ${quoted}${order ? ` ORDER BY ${order}` : ''}`).all();
  }
  return createHash('sha256').update(JSON.stringify(rows, (_key, value) => (
    value instanceof Uint8Array ? Buffer.from(value).toString('base64') : value
  ))).digest('hex');
}

function schemaEntries(db: DatabaseSync): Array<{ type: string; name: string; sql: string | null }> {
  return db.prepare(`SELECT type, name, sql FROM sqlite_master
    WHERE name NOT LIKE 'sqlite_%'
    ORDER BY type, name`).all() as Array<{ type: string; name: string; sql: string | null }>;
}

function sqliteSequenceRows(db: DatabaseSync): Array<{ name: string; seq: number }> {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'").get()) return [];
  return db.prepare('SELECT name, seq FROM sqlite_sequence ORDER BY name').all() as Array<{ name: string; seq: number }>;
}

export function verifyBackup(source: DatabaseSync, copy: DatabaseSync): boolean {
  const integrity = copy.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | string | undefined;
  const result = typeof integrity === 'string' ? integrity : integrity?.integrity_check;
  if (result !== 'ok') return false;
  if (JSON.stringify(schemaEntries(source)) !== JSON.stringify(schemaEntries(copy))) return false;
  if (JSON.stringify(sqliteSequenceRows(source)) !== JSON.stringify(sqliteSequenceRows(copy))) return false;
  const sourceCounts = userTableCounts(source);
  const copyCounts = userTableCounts(copy);
  if (sourceCounts.size !== copyCounts.size) return false;
  for (const [table, count] of sourceCounts) {
    if (copyCounts.get(table) !== count || tableContentDigest(source, table) !== tableContentDigest(copy, table)) return false;
  }
  return true;
}

/**
 * Creates an online SQLite backup before migration and verifies the copy before
 * the caller changes the source. Copy and verification share one WAL read
 * snapshot, so writers neither wait for them nor change what they compare.
 * An empty database has nothing to back up and returns undefined.
 */
export async function backupBeforeMigrate(
  dbPath: string,
  backupPath: string = join(dirname(dbPath), 'backups', `db-${Date.now()}.sqlite`),
  verify: BackupVerifier = verifyBackup,
): Promise<string | undefined> {
  const source = new DatabaseSync(dbPath);
  try {
    source.exec('PRAGMA busy_timeout = 5000');
    const { page_count: pageCount } = source.prepare('PRAGMA page_count').get() as { page_count: number };
    if (pageCount === 0) return undefined;
    const { journal_mode: journalMode } = source.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    if (journalMode !== 'wal') {
      throw new Error(`${dbPath} is not in WAL mode; run \`qlb why\` once to convert it, then retry`);
    }
    mkdirSync(dirname(backupPath), { recursive: true, mode: 0o700 });
    // BEGIN alone takes no snapshot; the first read does.
    source.exec('BEGIN; SELECT count(*) FROM sqlite_master');
    await backup(source, backupPath);
    const copy = new DatabaseSync(backupPath, { readOnly: true });
    try {
      if (!verify(source, copy)) throw new Error('backup verification failed; migration aborted');
    } finally {
      copy.close();
    }
    try { chmodSync(backupPath, 0o600); } catch { /* best effort */ }
    return backupPath;
  } catch (err) {
    try { rmSync(backupPath, { force: true }); } catch { /* preserve original error */ }
    throw err;
  } finally {
    source.close();
  }
}

function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function tableColumns(db: DatabaseSync, table: string): TableColumn[] {
  return db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as unknown as TableColumn[];
}

function normalizedDefault(value: string | null): string | null {
  return value === null ? null : value.replace(/\s+/g, ' ').trim().toLowerCase();
}

function hasUniqueConstraint(db: DatabaseSync, table: string, columns: string[]): boolean {
  const indexes = db.prepare(`PRAGMA index_list(${quoteIdentifier(table)})`).all() as Array<{ name: string; unique: number; partial: number }>;
  return indexes.some((index) => index.unique === 1 && index.partial === 0 && (
    db.prepare(`PRAGMA index_info(${quoteIdentifier(index.name)})`).all() as Array<{ name: string }>
  ).map(({ name }) => name).join('\0') === columns.join('\0'));
}

function tableMatchesV5Shape(db: DatabaseSync, table: string, shape: V5TableShape): boolean {
  const existing = new Map(tableColumns(db, table).map((column) => [column.name, column]));
  return shape.columns.every((expected) => {
    const actual = existing.get(expected.name);
    return actual !== undefined
      && actual.type.trim().toLowerCase() === expected.type.trim().toLowerCase()
      && Boolean(actual.notnull) === expected.notNull
      && normalizedDefault(actual.dflt_value) === normalizedDefault(expected.defaultValue)
      && actual.pk === expected.primaryKeyOrder
      && (!expected.unique || hasUniqueConstraint(db, table, [expected.name]));
  });
}

function schemaNeedsV5Correction(db: DatabaseSync): boolean {
  for (const [table, shape] of v5TableShapes) {
    const found = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    if (!found || !tableMatchesV5Shape(db, table, shape)) return true;
  }
  return !lifecycleOneOpenIndexMatches(db);
}

/**
 * Validate a connection that must remain read-only. Read-only callers cannot
 * migrate or repair an old v5-shaped store, so they share this exact gate.
 */
export function readOnlySchemaRefusal(db: DatabaseSync): 'schema-migration-required' | null {
  const version = readUserVersion(db);
  if (version > SCHEMA_VERSION) {
    throw new Error(newerSchemaMessage(version));
  }
  return version !== SCHEMA_VERSION || schemaNeedsV5Correction(db)
    ? 'schema-migration-required'
    : null;
}

export type ReadOnlyStoreRefusal = 'no-store' | 'store-unreadable' | 'schema-newer' | 'schema-migration-required';

export function openReadOnlyStore(dbPath: string): { db: DatabaseSync } | { ok: false; reason: ReadOnlyStoreRefusal } {
  if (!existsSync(dbPath)) return { ok: false, reason: 'no-store' };
  let db: DatabaseSync;
  try {
    db = openStoreConnection(dbPath, true);
  } catch {
    return { ok: false, reason: 'store-unreadable' };
  }
  let reason: ReadOnlyStoreRefusal | null;
  try {
    reason = readUserVersion(db) > SCHEMA_VERSION ? 'schema-newer' : readOnlySchemaRefusal(db);
  } catch {
    reason = 'store-unreadable';
  }
  if (reason === null) return { db };
  db.close();
  return { ok: false, reason };
}

/** Applies the one-time legacy relogin scrub without writing the store. */
export function scrubReloginFields(row: { detail: unknown; evidence: unknown }): {
  detail: string | null;
  evidence: string | null;
} {
  return {
    detail: row.detail == null
      ? null
      : typeof row.detail === 'string'
        ? reloginDetailValue(row.detail)
        : reloginDetailFingerprint(String(row.detail)),
    evidence: isReloginEvidenceClass(row.evidence) ? row.evidence : null,
  };
}

/**
 * Sanitizes relogin fields for read-only output without relying on the
 * one-time scrub marker. Canonical stored values remain stable on every read.
 */
export function sanitizeReloginFieldsForRead(row: { detail: unknown; evidence: unknown }): {
  detail: string | null;
  evidence: string | null;
} {
  const storedDetail = row.detail === null ? null : String(row.detail);
  if (storedDetail === null) {
    return { detail: null, evidence: isReloginEvidenceClass(row.evidence) ? row.evidence : null };
  }
  try {
    assertStoredReloginFields(storedDetail, null);
    return { detail: storedDetail, evidence: isReloginEvidenceClass(row.evidence) ? row.evidence : null };
  } catch {
    return {
      detail: reloginDetailFingerprint(storedDetail),
      evidence: isReloginEvidenceClass(row.evidence) ? row.evidence : null,
    };
  }
}

function sqlWithoutLiteralsOrComments(sql: string, keepQuotedIdentifiers = false): string {
  let result = '';
  for (let index = 0; index < sql.length;) {
    const character = sql[index];
    const next = sql[index + 1];
    if (character === '-' && next === '-') {
      index = sql.indexOf('\n', index + 2);
      if (index === -1) break;
      result += '\n';
      index += 1;
    } else if (character === '/' && next === '*') {
      const end = sql.indexOf('*/', index + 2);
      index = end === -1 ? sql.length : end + 2;
      result += ' ';
    } else if (character === '\'' || character === '"' || character === '`' || character === '[') {
      const terminator = character === '[' ? ']' : character;
      const start = index;
      index += 1;
      while (index < sql.length) {
        if (sql[index] !== terminator) {
          index += 1;
          continue;
        }
        if (terminator !== ']' && sql[index + 1] === terminator) {
          index += 2;
          continue;
        }
        index += 1;
        break;
      }
      result += keepQuotedIdentifiers && character !== '\'' ? sql.slice(start, index) : ' ';
    } else {
      result += character;
      index += 1;
    }
  }
  return result;
}

function sqlReferencesTableIdentifier(sql: string, table: string): boolean {
  const escaped = table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^A-Za-z0-9_$])(?:${escaped}|"${escaped}"|\\[${escaped}\\]|\\x60${escaped}\\x60)(?=$|[^A-Za-z0-9_$])`, 'i').test(sqlWithoutLiteralsOrComments(sql, true));
}

function refuseInexactV5Rebuild(table: string, reason: string, verifiedBackupPath: string): never {
  throw new Error(`cannot correct pre-release v5 ${table}: ${reason}; verified backup: ${verifiedBackupPath}`);
}

interface V5TableFacts {
  xinfo: TableColumn[];
  constraintIndexes: string[];
  strict: number;
  withoutRowid: number;
  sql: string;
}

function v5TableFacts(db: DatabaseSync, table: string): V5TableFacts {
  const xinfo = db.prepare(`PRAGMA table_xinfo(${quoteIdentifier(table)})`).all() as unknown as TableColumn[];
  const indexes = db.prepare(`PRAGMA index_list(${quoteIdentifier(table)})`).all() as Array<{ name: string; origin: string }>;
  const constraintIndexes = indexes
    .filter(({ origin }) => origin === 'u' || origin === 'pk')
    .map(({ name, origin }) => {
      const columns = db.prepare(`PRAGMA index_xinfo(${quoteIdentifier(name)})`).all() as Array<{
        name: string | null;
        key: number;
        coll: string | null;
        desc: number;
      }>;
      return `${origin}:${columns
        .filter((column) => column.key === 1)
        .map((column) => `${column.name ?? '<expression>'}:${column.coll ?? ''}:${column.desc}`)
        .join('\0')}`;
    });
  const tableList = db.prepare('PRAGMA table_list').all() as Array<{ name: string; strict: number; wr: number }>;
  const options = tableList.find(({ name }) => name === table);
  const master = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string } | undefined;
  if (!options || !master?.sql) throw new Error(`cannot inspect pre-release v5 ${table} table definition`);
  return { xinfo, constraintIndexes, strict: Number(options.strict), withoutRowid: Number(options.wr), sql: master.sql };
}

function canonicalV5TableFacts(shape: V5TableShape, table: string): V5TableFacts {
  const scratch = new DatabaseSync(':memory:');
  try {
    scratch.exec(shape.sql);
    return v5TableFacts(scratch, table);
  } finally {
    scratch.close();
  }
}

function containsSqlKeyword(sql: string, keyword: 'CHECK' | 'COLLATE' | 'CONFLICT' | 'DESC' | 'ASC' | 'AUTOINCREMENT'): boolean {
  return new RegExp(`\\b${keyword}\\b`, 'i').test(sqlWithoutLiteralsOrComments(sql));
}

function assertV5RebuildCanBeExact(db: DatabaseSync, table: string, shape: V5TableShape, verifiedBackupPath: string): void {
  const actual = v5TableFacts(db, table);
  const expected = canonicalV5TableFacts(shape, table);
  if (actual.strict !== expected.strict || actual.withoutRowid !== expected.withoutRowid) {
    refuseInexactV5Rebuild(table, 'table options differ from the canonical definition', verifiedBackupPath);
  }

  const hidden = actual.xinfo.find((column) => column.hidden !== undefined && column.hidden !== 0);
  if (hidden) {
    refuseInexactV5Rebuild(table, `column ${hidden.name} is generated or hidden and cannot be reproduced`, verifiedBackupPath);
  }

  // Exact spelling only: a case-variant column would skip the per-column checks below.
  const canonical = new Set(shape.columns.map(({ name }) => name));
  const extra = actual.xinfo.find(({ name }) => !canonical.has(name));
  if (extra) {
    const respelled = shape.columns.find(({ name }) => name.toLowerCase() === extra.name.toLowerCase());
    refuseInexactV5Rebuild(table, respelled
      ? `column ${extra.name} differs in case from the canonical ${respelled.name} and cannot be reproduced`
      : `column ${extra.name} is not in the canonical definition and cannot be reproduced`, verifiedBackupPath);
  }

  const expectedColumns = new Map(expected.xinfo.map((column) => [column.name, column]));
  for (const column of actual.xinfo) {
    const canonicalColumn = expectedColumns.get(column.name);
    if (!canonicalColumn) continue;
    if (column.type.trim().toLowerCase() !== canonicalColumn.type.trim().toLowerCase()) {
      refuseInexactV5Rebuild(table, `column ${column.name} type differs from the canonical definition`, verifiedBackupPath);
    }
    if (Boolean(column.notnull) && !Boolean(canonicalColumn.notnull)) {
      refuseInexactV5Rebuild(table, `column ${column.name} not-null constraint differs from the canonical definition`, verifiedBackupPath);
    }
    const actualDefault = normalizedDefault(column.dflt_value);
    const canonicalDefault = normalizedDefault(canonicalColumn.dflt_value);
    if (actualDefault !== canonicalDefault && actualDefault !== null) {
      refuseInexactV5Rebuild(table, `column ${column.name} default differs from the canonical definition`, verifiedBackupPath);
    }
  }

  const actualPrimaryKey = actual.xinfo
    .filter(({ pk }) => pk > 0)
    .sort((left, right) => left.pk - right.pk)
    .map(({ name, pk }) => `${pk}:${name.toLowerCase()}`);
  const canonicalPrimaryKey = shape.columns
    .filter(({ primaryKeyOrder }) => primaryKeyOrder > 0)
    .sort((left, right) => left.primaryKeyOrder - right.primaryKeyOrder)
    .map(({ name, primaryKeyOrder }) => `${primaryKeyOrder}:${name.toLowerCase()}`);
  if (actualPrimaryKey.join('\0') !== canonicalPrimaryKey.join('\0')) {
    refuseInexactV5Rebuild(table, 'primary-key columns differ from the canonical definition', verifiedBackupPath);
  }

  for (const keyword of ['CHECK', 'COLLATE', 'CONFLICT', 'DESC', 'ASC'] as const) {
    if (containsSqlKeyword(actual.sql, keyword) && !containsSqlKeyword(expected.sql, keyword)) {
      refuseInexactV5Rebuild(table, `${keyword} differs from the canonical definition`, verifiedBackupPath);
    }
  }
  if (containsSqlKeyword(actual.sql, 'AUTOINCREMENT') !== containsSqlKeyword(expected.sql, 'AUTOINCREMENT')) {
    refuseInexactV5Rebuild(table, 'AUTOINCREMENT differs from the canonical definition', verifiedBackupPath);
  }

  const expectedIndexCounts = new Map<string, number>();
  for (const index of expected.constraintIndexes) expectedIndexCounts.set(index, (expectedIndexCounts.get(index) ?? 0) + 1);
  for (const index of actual.constraintIndexes) {
    const remaining = expectedIndexCounts.get(index) ?? 0;
    if (remaining === 0) {
      refuseInexactV5Rebuild(table, 'unique index differs from the canonical definition', verifiedBackupPath);
    }
    expectedIndexCounts.set(index, remaining - 1);
  }

  const ownForeignKeys = db.prepare(`PRAGMA foreign_key_list(${quoteIdentifier(table)})`).all();
  if (ownForeignKeys.length !== 0) {
    refuseInexactV5Rebuild(table, 'foreign-key definition differs from the canonical definition', verifiedBackupPath);
  }

  const otherTables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND lower(name) <> lower(?) ORDER BY name").all(table) as Array<{ name: string }>;
  for (const { name } of otherTables) {
    const foreignKeys = db.prepare(`PRAGMA foreign_key_list(${quoteIdentifier(name)})`).all() as Array<{ table: string }>;
    if (foreignKeys.some((foreignKey) => foreignKey.table.toLowerCase() === table.toLowerCase())) {
      refuseInexactV5Rebuild(table, `foreign key on ${name} references ${table} and prevents an exact rebuild`, verifiedBackupPath);
    }
  }

  const dependents = db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master
    WHERE type IN ('view', 'trigger') AND sql IS NOT NULL AND (type = 'view' OR tbl_name <> ?)
    ORDER BY type, name`).all(table) as Array<{ type: 'view' | 'trigger'; name: string; sql: string }>;
  const dependent = dependents.find(({ sql }) => sqlReferencesTableIdentifier(sql, table));
  if (dependent) {
    const subject = dependent.type === 'view'
      ? `view ${dependent.name} references ${table}`
      : `trigger ${dependent.name} on another table references ${table}`;
    refuseInexactV5Rebuild(table, `${subject} and prevents an exact rebuild`, verifiedBackupPath);
  }
}

function rebuildV5Table(db: DatabaseSync, table: string, shape: V5TableShape, existing: TableColumn[], verifiedBackupPath: string): void {
  const newTable = `${table}__v5new`;
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(newTable)) {
    throw new Error(`cannot correct pre-release v5 ${table}: temporary table ${newTable} already exists`);
  }
  assertV5RebuildCanBeExact(db, table, shape, verifiedBackupPath);
  const definitions = shape.sql.slice(shape.sql.indexOf('(') + 1, -1);
  const createSql = `CREATE TABLE ${quoteIdentifier(newTable)} (${definitions})`;
  const preservedObjects = db.prepare(`SELECT type, name, sql FROM sqlite_master
    WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL AND name <> 'lifecycle_one_open'
    ORDER BY type, name`).all(table) as Array<{ sql: string }>;
  const sequenceExists = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'").get());
  const sequence = sequenceExists ? db.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(table) as { seq: number } | undefined : undefined;
  db.exec(createSql);
  const names = existing.map(({ name }) => quoteIdentifier(name)).join(', ');
  try {
    if (names) db.exec(`INSERT INTO ${quoteIdentifier(newTable)} (${names}) SELECT ${names} FROM ${quoteIdentifier(table)}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`cannot correct pre-release v5 ${table}: copied rows violate new constraints (${message})`);
  }
  db.exec(`DROP TABLE ${quoteIdentifier(table)}; ALTER TABLE ${quoteIdentifier(newTable)} RENAME TO ${quoteIdentifier(table)}`);
  if (sequence) {
    db.prepare('DELETE FROM sqlite_sequence WHERE name = ?').run(table);
    db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(table, sequence.seq);
  }
  for (const { sql } of preservedObjects) db.exec(sql);
}

interface V5RepairPlan {
  existing: TableColumn[];
  missing: V5ColumnShape[];
  requiresRebuild: boolean;
  impossible: V5ColumnShape[];
  populated: boolean;
}

function v5RepairPlan(db: DatabaseSync, table: string, shape: V5TableShape): V5RepairPlan {
  const existing = tableColumns(db, table);
  const found = new Set(existing.map(({ name }) => name));
  const missing = shape.columns.filter(({ name }) => !found.has(name));
  const requiresRebuild = existing.some((actual) => {
    const expected = shape.columns.find(({ name }) => name === actual.name);
    return expected !== undefined && (
      actual.type.trim().toLowerCase() !== expected.type.trim().toLowerCase()
      || Boolean(actual.notnull) !== expected.notNull
      || normalizedDefault(actual.dflt_value) !== normalizedDefault(expected.defaultValue)
      || actual.pk !== expected.primaryKeyOrder
      || (expected.unique && !hasUniqueConstraint(db, table, [expected.name]))
    );
  }) || missing.some((column) => column.primaryKeyOrder > 0 || column.unique || (column.notNull && column.defaultValue === null));
  const impossible = missing.filter((column) => column.primaryKeyOrder > 0 || (column.notNull && column.defaultValue === null));
  return {
    existing,
    missing,
    requiresRebuild,
    impossible,
    populated: Boolean(db.prepare(`SELECT 1 FROM ${quoteIdentifier(table)} LIMIT 1`).get()),
  };
}

const PROVIDERLESS_USAGE_POLLS_COLUMNS = new Set([
  'account_id', 'last_fetch_at', 'last_attempt_at', 'next_due_at', 'poll_interval_s',
  'last_status', 'consecutive_failures', 'backoff_until', 'last_429_at', 'held_until',
]);

const PROVIDERLESS_USAGE_POLLS_SHAPE: V5TableShape = {
  columns: v5TableShapes.get('usage_polls')!.columns.filter(({ name }) => name !== 'provider'),
  sql: `CREATE TABLE usage_polls (
    account_id TEXT NOT NULL, last_fetch_at INTEGER, last_attempt_at INTEGER, next_due_at INTEGER,
    poll_interval_s REAL, last_status TEXT, consecutive_failures INTEGER NOT NULL DEFAULT 0,
    backoff_until INTEGER, last_429_at INTEGER, held_until INTEGER, PRIMARY KEY (account_id)
  )`,
};

function assertProviderlessUsagePollsCanBeMigrated(db: DatabaseSync, verifiedBackupPath: string): void {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'usage_polls'").get()
    || hasColumn(db, 'usage_polls', 'provider')) return;
  const actual = v5TableFacts(db, 'usage_polls');
  const expected = canonicalV5TableFacts(PROVIDERLESS_USAGE_POLLS_SHAPE, 'usage_polls');
  if (actual.strict !== expected.strict || actual.withoutRowid !== expected.withoutRowid) {
    refuseInexactV5Rebuild('usage_polls', 'table options differ from the canonical definition', verifiedBackupPath);
  }
  const hidden = actual.xinfo.find((column) => column.hidden !== undefined && column.hidden !== 0);
  if (hidden) {
    refuseInexactV5Rebuild('usage_polls', `column ${hidden.name} is generated or hidden and cannot be reproduced`, verifiedBackupPath);
  }
  const expectedColumns = new Map(expected.xinfo.map((column) => [column.name, column]));
  for (const column of actual.xinfo) {
    if (!PROVIDERLESS_USAGE_POLLS_COLUMNS.has(column.name)) {
      refuseInexactV5Rebuild('usage_polls', `column ${column.name} is not in the canonical definition and cannot be reproduced`, verifiedBackupPath);
    }
    const canonical = expectedColumns.get(column.name);
    if (!canonical) continue;
    const actualDefault = normalizedDefault(column.dflt_value);
    const canonicalDefault = normalizedDefault(canonical.dflt_value);
    if (column.type.trim().toLowerCase() !== canonical.type.trim().toLowerCase()
      || (Boolean(column.notnull) && !Boolean(canonical.notnull))
      || (actualDefault !== canonicalDefault && actualDefault !== null)
      || column.pk !== canonical.pk) {
      refuseInexactV5Rebuild('usage_polls', `column ${column.name} differs from the canonical definition and cannot be reproduced`, verifiedBackupPath);
    }
    if (Boolean(canonical.notnull) && !Boolean(column.notnull)
      && db.prepare(`SELECT 1 FROM usage_polls WHERE ${quoteIdentifier(column.name)} IS NULL LIMIT 1`).get()) {
      refuseInexactV5Rebuild('usage_polls', `copied rows violate new constraints (NOT NULL constraint failed: usage_polls_v5.${column.name})`, verifiedBackupPath);
    }
  }
  if (actual.constraintIndexes.join('\0') !== expected.constraintIndexes.join('\0')) {
    refuseInexactV5Rebuild('usage_polls', 'constraint index differs from the canonical definition and cannot be reproduced', verifiedBackupPath);
  }
  if (containsSqlKeyword(actual.sql, 'CHECK') && !containsSqlKeyword(expected.sql, 'CHECK')) {
    refuseInexactV5Rebuild('usage_polls', 'CHECK differs from the canonical definition and cannot be reproduced', verifiedBackupPath);
  }
  const ownForeignKeys = db.prepare('PRAGMA foreign_key_list(usage_polls)').all();
  if (ownForeignKeys.length !== 0) {
    refuseInexactV5Rebuild('usage_polls', 'foreign-key definition differs from the canonical definition and cannot be reproduced', verifiedBackupPath);
  }
  const otherTables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND lower(name) <> 'usage_polls' ORDER BY name").all() as Array<{ name: string }>;
  for (const { name } of otherTables) {
    const foreignKeys = db.prepare(`PRAGMA foreign_key_list(${quoteIdentifier(name)})`).all() as Array<{ table: string }>;
    if (foreignKeys.some((foreignKey) => foreignKey.table.toLowerCase() === 'usage_polls')) {
      refuseInexactV5Rebuild('usage_polls', `foreign key on ${name} references usage_polls and prevents an exact rebuild`, verifiedBackupPath);
    }
  }
  const schemaObjects = db.prepare(`SELECT type, name FROM sqlite_schema
    WHERE tbl_name = ? AND type IN ('index', 'trigger')
      AND (type = 'trigger' OR name NOT LIKE 'sqlite_autoindex_%')
    ORDER BY type, name`).all('usage_polls') as Array<{ type: 'index' | 'trigger'; name: string }>;
  const schemaObject = schemaObjects[0];
  if (schemaObject) {
    refuseInexactV5Rebuild('usage_polls', `${schemaObject.type} ${schemaObject.name} cannot be reproduced`, verifiedBackupPath);
  }
  const dependents = db.prepare(`SELECT type, name, sql FROM sqlite_schema
    WHERE type IN ('view', 'trigger') AND sql IS NOT NULL
    ORDER BY type, name`).all() as Array<{ type: 'view' | 'trigger'; name: string; sql: string }>;
  const dependent = dependents.find(({ sql }) => sqlReferencesTableIdentifier(sql, 'usage_polls'));
  if (dependent) {
    const subject = dependent.type === 'view'
      ? `view ${dependent.name} references usage_polls`
      : `trigger ${dependent.name} on another table references usage_polls`;
    refuseInexactV5Rebuild('usage_polls', `${subject} and prevents an exact rebuild`, verifiedBackupPath);
  }
  const nullRow = db.prepare('SELECT 1 FROM usage_polls WHERE consecutive_failures IS NULL LIMIT 1').get();
  if (nullRow) {
    refuseInexactV5Rebuild('usage_polls', 'copied rows violate new constraints (NOT NULL constraint failed: usage_polls_v5.consecutive_failures)', verifiedBackupPath);
  }
  const rows = db.prepare('SELECT account_id FROM usage_polls').all() as Array<{ account_id: string }>;
  const providerFor = db.prepare('SELECT provider FROM accounts WHERE id = ?');
  for (const row of rows) {
    const providers = providerFor.all(row.account_id) as Array<{ provider: string | null }>;
    if (providers.length !== 1 || !providers[0]?.provider) {
      refuseInexactV5Rebuild('usage_polls', `account_id '${row.account_id}' is ambiguous`, verifiedBackupPath);
    }
  }
}

/** Refusals detectable without writing must not create another backup on every open. */
function preflightV5Correction(db: DatabaseSync, verifiedBackupPath: string): void {
  assertProviderlessUsagePollsCanBeMigrated(db, verifiedBackupPath);
  for (const [table, shape] of v5TableShapes) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
      || tableMatchesV5Shape(db, table, shape)
      // This pre-release shape is handled by the preserving provider migration above.
      || (table === 'usage_polls' && !hasColumn(db, table, 'provider'))) continue;
    const plan = v5RepairPlan(db, table, shape);
    if (plan.populated && plan.impossible.length) {
      refuseInexactV5Rebuild(table, `populated table is missing required column(s) ${plan.impossible.map(({ name }) => name).join(', ')}`, verifiedBackupPath);
    }
    if (plan.requiresRebuild) {
      for (const canonicalColumn of shape.columns) {
        const existingColumn = plan.existing.find(({ name }) => name === canonicalColumn.name);
        if (!existingColumn || !canonicalColumn.notNull || existingColumn.notnull) continue;
        const nullRow = db.prepare(`SELECT 1 FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(canonicalColumn.name)} IS NULL LIMIT 1`).get();
        if (nullRow) {
          refuseInexactV5Rebuild(
            table,
            `copied rows violate new constraints (NOT NULL constraint failed: ${table}__v5new.${canonicalColumn.name})`,
            verifiedBackupPath,
          );
        }
      }
      const constraints = [
        ...shape.columns.filter(({ unique }) => unique).map(({ name }) => ({ kind: 'UNIQUE', columns: [name] })),
        ...(shape.columns.some(({ primaryKeyOrder }) => primaryKeyOrder > 0)
          ? [{
              kind: 'PRIMARY KEY',
              columns: shape.columns
                .filter(({ primaryKeyOrder }) => primaryKeyOrder > 0)
                .sort((left, right) => left.primaryKeyOrder - right.primaryKeyOrder)
                .map(({ name }) => name),
            }]
          : []),
      ];
      for (const { kind, columns } of constraints) {
        if (!columns.every((column) => plan.existing.some(({ name }) => name === column))) continue;
        const names = columns.map(quoteIdentifier).join(', ');
        const nonNull = columns.map((name) => `${quoteIdentifier(name)} IS NOT NULL`).join(' AND ');
        const duplicate = db.prepare(`SELECT 1 FROM ${quoteIdentifier(table)} WHERE ${nonNull}
          GROUP BY ${names} HAVING count(*) > 1 LIMIT 1`).get();
        if (duplicate) {
          refuseInexactV5Rebuild(table, `duplicate values violate canonical ${kind} constraint on ${columns.join(', ')}`, verifiedBackupPath);
        }
      }
      const newTable = `${table}__v5new`;
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(newTable)) {
        refuseInexactV5Rebuild(table, `temporary table ${newTable} already exists`, verifiedBackupPath);
      }
      assertV5RebuildCanBeExact(db, table, shape, verifiedBackupPath);
    }
  }
}

function repairMissingV5Columns(db: DatabaseSync, verifiedBackupPath: string): void {
  for (const [table, shape] of v5TableShapes) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) continue;
    if (tableMatchesV5Shape(db, table, shape)) continue;
    const plan = v5RepairPlan(db, table, shape);
    if (plan.populated && plan.impossible.length) {
      refuseInexactV5Rebuild(table, `populated table is missing required column(s) ${plan.impossible.map(({ name }) => name).join(', ')}`, verifiedBackupPath);
    }
    if (plan.requiresRebuild) rebuildV5Table(db, table, shape, plan.existing, verifiedBackupPath);
    else for (const column of plan.missing) db.exec(`ALTER TABLE ${quoteIdentifier(table)} ADD COLUMN ${column.definition}`);
  }
}

function convertProviderlessUsagePolls(db: DatabaseSync): void {
  if (!hasTable(db, 'usage_polls') || hasColumn(db, 'usage_polls', 'provider')) return;
  const rows = db.prepare('SELECT account_id FROM usage_polls').all() as Array<{ account_id: string }>;
  const providerFor = db.prepare('SELECT provider FROM accounts WHERE id = ?');
  const pollIntervalValue = hasColumn(db, 'usage_polls', 'poll_interval_s') ? 'poll_interval_s' : 'NULL';
  db.exec(`
        CREATE TABLE usage_polls_v5 (
          provider TEXT NOT NULL, account_id TEXT NOT NULL,
          -- Spec §3.2 usage_polls.poll_interval_s (D-B11).
          last_fetch_at INTEGER, last_attempt_at INTEGER, next_due_at INTEGER, poll_interval_s REAL,
          last_status TEXT, consecutive_failures INTEGER NOT NULL DEFAULT 0,
          backoff_until INTEGER, last_429_at INTEGER, held_until INTEGER, unpersisted_at INTEGER,
          PRIMARY KEY (provider, account_id)
        )
      `);
  const copy = db.prepare(`INSERT INTO usage_polls_v5 (provider, account_id, last_fetch_at, last_attempt_at, next_due_at, poll_interval_s, last_status, consecutive_failures, backoff_until, last_429_at, held_until, unpersisted_at)
    SELECT ?, account_id, last_fetch_at, last_attempt_at, next_due_at, ${pollIntervalValue}, last_status, consecutive_failures, backoff_until, last_429_at, held_until, NULL FROM usage_polls WHERE account_id = ?`);
  for (const row of rows) {
    const provider = (providerFor.get(row.account_id) as { provider: string }).provider;
    copy.run(provider, row.account_id);
  }
  db.exec('DROP TABLE usage_polls; ALTER TABLE usage_polls_v5 RENAME TO usage_polls');
}

function redactJsonText(value: string): string {
  try {
    const parsed = JSON.parse(value);
    const redacted = redactJson(parsed, []);
    // Preserve audit JSON byte-for-byte unless redaction actually changed it:
    // JSON.parse would otherwise round large numbers and collapse duplicate keys.
    return redacted === JSON.stringify(parsed) ? value : redacted;
  } catch {
    return redactKeyValueText(value, []);
  }
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

export function hasUsageDiscrepanciesTable(db: DatabaseSync): boolean {
  return hasTable(db, 'usage_discrepancies');
}

function hasCodexStageTables(db: DatabaseSync): boolean {
  return hasTable(db, 'codex_stage_events') && hasTable(db, 'codex_watch_verdicts');
}

function requireCodexStageInitialize(db: DatabaseSync, now: number): void {
  const codexHistory = db.prepare("SELECT 1 FROM switch_log WHERE provider = 'openai-codex' LIMIT 1").get();
  if (codexHistory) {
    db.prepare("INSERT INTO codex_stage_events (kind, recorded_at) VALUES ('initialize-required', ?)").run(now);
  }
}

const CODEX_STAGE_EVENT_KIND_LIST = [
  'stage-start', 'stage-close', 'latch-set', 'latch-clear', 'initialize-required', 'initialize',
] as const;

export type CodexStageEventKind = typeof CODEX_STAGE_EVENT_KIND_LIST[number];

const CODEX_STAGE_EVENT_KINDS: ReadonlySet<string> = new Set(CODEX_STAGE_EVENT_KIND_LIST);

export interface CodexStageEvent {
  id: number;
  kind: CodexStageEventKind;
  recordedAt: number;
  lifecycleId: number | null;
  buildStamp: string | null;
  flagEnabled: boolean | null;
  stage: 1 | 2 | null;
  /** Latch-set only: the row that caused the stop, e.g. `switch_log:12`. */
  evidence: string | null;
  /** Latch-clear only: the newest latch-set id this clear covers. */
  throughId: number | null;
  reason: string | null;
  detail: unknown;
}

export interface CodexStageEventInput {
  kind: Exclude<CodexStageEventKind, 'initialize-required'>;
  now: number;
  lifecycleId: number | null;
  buildStamp: string | null;
  flagEnabled: boolean;
  stage?: 1 | 2;
  evidence?: string;
  throughId?: number;
  reason?: string;
  detail?: unknown;
}

/**
 * `unknown` is fail-closed: the tables are missing (read-only open of a store
 * no writer has upgraded), a row is unreadable, or the store was restored with
 * Codex history and not yet initialized. Every write path treats it as latched.
 */
export type CodexStageLog =
  | { status: 'readable'; events: CodexStageEvent[] }
  | { status: 'unknown'; reason: 'tables-missing' | 'unreadable-row' | 'initialize-required'; events: CodexStageEvent[] };

export type CodexWatchVerdict =
  | 'confirmed' | 'reverted' | 'unresolved' | 'inconclusive' | 'late'
  | 'wiped' | 'unknown-live-identity' | 'superseded' | 'not-admitted';

export interface CodexWatchVerdictRow {
  switchId: number;
  /** Read as text: a verdict written by a newer build is passed through for the classifier to judge. */
  verdict: string;
  recordedAt: number;
  detail: unknown;
}

export interface CodexStopEvidence {
  switches: Array<{ id: number; ts: number; trigger: string; outcome: string; error: string | null; detail: string | null }>;
  relogins: Array<{ id: number; ts: number; kind: string; accountId: string | null }>;
}

function parseDetailJson(text: unknown): { ok: true; value: unknown } | { ok: false } {
  if (text == null) return { ok: true, value: null };
  if (typeof text !== 'string') return { ok: false };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

function nullableNumber(value: unknown): number | null | undefined {
  if (value == null) return null;
  return typeof value === 'number' || typeof value === 'bigint' ? Number(value) : undefined;
}

function nullableText(value: unknown): string | null | undefined {
  if (value == null) return null;
  return typeof value === 'string' ? value : undefined;
}

function parseCodexStageEvent(row: Record<string, unknown>): CodexStageEvent | null {
  if (typeof row.kind !== 'string' || !CODEX_STAGE_EVENT_KINDS.has(row.kind)) return null;
  const id = nullableNumber(row.id);
  const recordedAt = nullableNumber(row.recorded_at);
  const lifecycleId = nullableNumber(row.lifecycle_id);
  const flag = nullableNumber(row.flag_enabled);
  const stage = nullableNumber(row.stage);
  const throughId = nullableNumber(row.through_id);
  const buildStamp = nullableText(row.build_stamp);
  const evidence = nullableText(row.evidence);
  const reason = nullableText(row.reason);
  const detail = parseDetailJson(row.detail_json);
  if (id == null || recordedAt == null || !detail.ok) return null;
  if (lifecycleId === undefined || throughId === undefined) return null;
  if (buildStamp === undefined || evidence === undefined || reason === undefined) return null;
  if (flag !== null && flag !== 0 && flag !== 1) return null;
  if (stage !== null && stage !== 1 && stage !== 2) return null;
  // A row missing the field its kind is defined by cannot be judged, so it reads as unreadable.
  if (row.kind === 'latch-set' && evidence === null) return null;
  if (row.kind === 'latch-clear' && throughId === null) return null;
  if ((row.kind === 'stage-start' || row.kind === 'stage-close') && stage === null) return null;
  return {
    id,
    kind: row.kind as CodexStageEventKind,
    recordedAt,
    lifecycleId,
    buildStamp,
    flagEnabled: flag === null ? null : flag === 1,
    stage,
    evidence,
    throughId,
    reason,
    detail: detail.value,
  };
}

/** Reads the Codex stage log from any connection, including a read-only one. */
export function readCodexStageLogFrom(db: DatabaseSync): CodexStageLog {
  if (!hasTable(db, 'codex_stage_events')) return { status: 'unknown', reason: 'tables-missing', events: [] };
  const rows = db.prepare('SELECT * FROM codex_stage_events ORDER BY id').all() as Array<Record<string, unknown>>;
  const events: CodexStageEvent[] = [];
  for (const row of rows) {
    const event = parseCodexStageEvent(row);
    if (!event) return { status: 'unknown', reason: 'unreadable-row', events };
    events.push(event);
  }
  const lastId = (kind: CodexStageEventKind): number =>
    events.reduce((last, event) => (event.kind === kind ? event.id : last), 0);
  return lastId('initialize-required') > lastId('initialize')
    ? { status: 'unknown', reason: 'initialize-required', events }
    : { status: 'readable', events };
}

/**
 * Appends a stage event on any writable connection and returns its id, or null
 * when a latch-set for the same evidence already exists. Any other constraint
 * failure throws.
 */
export function appendCodexStageEventTo(db: DatabaseSync, input: CodexStageEventInput): number | null {
  const result = db.prepare(`INSERT INTO codex_stage_events
    (kind, recorded_at, lifecycle_id, build_stamp, flag_enabled, stage, evidence, through_id, reason, detail_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (evidence) WHERE kind = 'latch-set' DO NOTHING`).run(
    input.kind,
    input.now,
    input.lifecycleId,
    input.buildStamp,
    input.flagEnabled ? 1 : 0,
    input.stage ?? null,
    input.evidence ?? null,
    input.throughId ?? null,
    input.reason == null ? null : redactSecrets(input.reason, []),
    input.detail == null ? null : redactJsonText(JSON.stringify(input.detail)),
  );
  return result.changes === 0 ? null : Number(result.lastInsertRowid);
}

/** Reads every recorded watch verdict; empty when the table is missing. */
export function listCodexWatchVerdictsFrom(db: DatabaseSync): CodexWatchVerdictRow[] {
  if (!hasTable(db, 'codex_watch_verdicts')) return [];
  const rows = db.prepare('SELECT switch_id, verdict, recorded_at, detail_json FROM codex_watch_verdicts ORDER BY switch_id')
    .all() as Array<{ switch_id: number; verdict: string; recorded_at: number; detail_json: string | null }>;
  return rows.map((row) => {
    const detail = parseDetailJson(row.detail_json);
    return {
      switchId: row.switch_id,
      verdict: row.verdict,
      recordedAt: row.recorded_at,
      detail: detail.ok ? detail.value : row.detail_json,
    };
  });
}

/** The Codex switch and re-login rows recorded at or after `sinceTs`, oldest first. */
export function listCodexStopEvidenceFrom(db: DatabaseSync, sinceTs: number): CodexStopEvidence {
  const switches = db.prepare(`SELECT id, ts, trigger, outcome, error, detail FROM switch_log
    WHERE provider = 'openai-codex' AND ts >= ? ORDER BY id`).all(sinceTs) as CodexStopEvidence['switches'];
  const relogins = db.prepare(`SELECT id, ts, kind, account_id AS accountId FROM relogin_events
    WHERE provider = 'openai-codex' AND ts >= ? ORDER BY id`).all(sinceTs) as CodexStopEvidence['relogins'];
  // node:sqlite rows have a null prototype; hand callers plain objects.
  return { switches: switches.map((row) => ({ ...row })), relogins: relogins.map((row) => ({ ...row })) };
}

function migrationNeeded(db: DatabaseSync): boolean {
  const version = readUserVersion(db);
  return version < SCHEMA_VERSION
    || (version === SCHEMA_VERSION && schemaNeedsV5Correction(db))
    || !hasUsageDiscrepanciesTable(db)
    || !hasCodexStageTables(db);
}

function normalizedSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim().toLowerCase();
}

function lifecycleOneOpenIndexMatches(db: DatabaseSync): boolean {
  const index = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'lifecycle_one_open'").get() as { sql?: string } | undefined;
  return Boolean(index?.sql && normalizedSql(index.sql) === normalizedSql(LIFECYCLE_ONE_OPEN_INDEX_SQL));
}

/** Synchronous bridge for Store's established synchronous constructor. Caller holds BEGIN IMMEDIATE. */
function latestExistingBackupPath(dbPath: string): string {
  if (dbPath === ':memory:') return 'none taken';
  const backupsDir = join(dirname(dbPath), 'backups');
  if (!existsSync(backupsDir)) return 'none taken';
  const candidates = readdirSync(backupsDir)
    .filter((name) => name.endsWith('.sqlite'))
    .flatMap((name) => {
      const path = join(backupsDir, name);
      try {
        const stats = statSync(path);
        return stats.isFile() ? [{ path, mtimeMs: stats.mtimeMs }] : [];
      } catch { return []; }
    })
    .sort((left, right) => right.mtimeMs - left.mtimeMs || right.path.localeCompare(left.path));
  return candidates[0]?.path ?? 'none taken';
}

export function backupBeforeMigrateSync(dbPath: string, source: DatabaseSync): string {
  const backupPath = join(dirname(dbPath), 'backups', `db-${Date.now()}-${process.pid}.sqlite`);
  mkdirSync(dirname(backupPath), { recursive: true, mode: 0o700 });
  const script = `
    const { backup, DatabaseSync } = process.getBuiltinModule('node:sqlite');
    (async () => { const source = new DatabaseSync(process.argv[1]); try { await backup(source, process.argv[2]); } finally { source.close(); } })()
      .catch((error) => { console.error(error.message); process.exitCode = 1; });
  `;
  const result = spawnSync(process.execPath, ['-e', script, dbPath, backupPath], { encoding: 'utf8' });
  if (result.status !== 0) {
    try { rmSync(backupPath, { force: true }); } catch { /* preserve failure */ }
    throw new Error(`database backup failed; migration aborted: ${result.stderr.trim() || result.error?.message || 'unknown error'}`);
  }
  const copy = new DatabaseSync(backupPath, { readOnly: true });
  try {
    if (!verifyBackup(source, copy)) throw new Error('backup verification failed; migration aborted');
  } catch (err) {
    try { rmSync(backupPath, { force: true }); } catch { /* preserve failure */ }
    throw err;
  } finally {
    copy.close();
  }
  try { chmodSync(backupPath, 0o600); } catch { /* best effort */ }
  return backupPath;
}

function toReading(row: {
  used_pct: number | null;
  used: number | null;
  limit_val: number | null;
  remaining: number | null;
  reset_at: number | null;
  fetched_at: number | null;
  source: string;
  confidence: string;
}): BucketReading {
  const reading: BucketReading = {
    usedPct: row.used_pct,
    source: (row.source as BucketReading['source']) || 'poll',
    confidence: (row.confidence as Confidence) || 'unknown',
    fetchedAt: row.fetched_at ?? 0,
  };
  if (row.used != null) reading.used = row.used;
  if (row.limit_val != null) reading.limit = row.limit_val;
  if (row.remaining != null) reading.remaining = row.remaining;
  if (row.reset_at != null) reading.resetAt = row.reset_at;
  return reading;
}

export function readConfig(db: DatabaseSync, key: string): string | null {
  const row = db.prepare('SELECT value FROM config WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

/** True when a config row exists, even one whose value is NULL. */
export function hasConfigRow(db: DatabaseSync, key: string): boolean {
  return db.prepare('SELECT 1 FROM config WHERE key = ?').get(key) !== undefined;
}

export interface ActiveLoginRow {
  provider: string;
  accountId: string | null;
  since: number;
  setBy: string;
}

export function readActiveLogin(db: DatabaseSync, provider: string): ActiveLoginRow | null {
  const row = db.prepare('SELECT provider, account_id, since, set_by FROM active_login WHERE provider = ?').get(provider) as
    | { provider: string; account_id: string | null; since: number; set_by: string }
    | undefined;
  return row ? { provider: row.provider, accountId: row.account_id, since: row.since, setBy: row.set_by } : null;
}

export function readAllSnapshots(db: DatabaseSync, accountId: string): Record<string, BucketReading> {
  const rows = db.prepare('SELECT * FROM snapshots WHERE account_id = ?').all(accountId) as Array<{
    bucket: string;
    used_pct: number | null;
    used: number | null;
    limit_val: number | null;
    remaining: number | null;
    reset_at: number | null;
    fetched_at: number | null;
    source: string;
    confidence: string;
  }>;
  const out: Record<string, BucketReading> = {};
  for (const row of rows) {
    out[row.bucket] = toReading(row);
  }
  return out;
}

export function readUsagePolls(db: DatabaseSync, provider: string): Record<string, UsagePollRow> {
  const rows = db.prepare(`SELECT account_id, last_fetch_at, last_attempt_at, next_due_at,
    poll_interval_s, last_status, consecutive_failures, backoff_until, last_429_at, held_until
    FROM usage_polls WHERE provider = ?`).all(provider) as Array<Record<string, unknown>>;
  const out: Record<string, UsagePollRow> = {};
  for (const row of rows) {
    const value = (key: string): number | null => typeof row[key] === 'number' ? row[key] : null;
    const accountId = String(row.account_id);
    out[accountId] = {
      accountId,
      lastFetchAt: value('last_fetch_at'), lastAttemptAt: value('last_attempt_at'),
      nextDueAt: value('next_due_at'), pollIntervalS: value('poll_interval_s'),
      lastStatus: typeof row.last_status === 'string' ? row.last_status : null,
      consecutiveFailures: typeof row.consecutive_failures === 'number' ? row.consecutive_failures : 0,
      backoffUntil: value('backoff_until'), last429At: value('last_429_at'), heldUntil: value('held_until'),
    };
  }
  return out;
}

/** Settings.py:128-170 bounds; out-of-range persisted strings clamp, not reject. */
export function readAutoswitchSettings(db: DatabaseSync): AutoswitchSettings {
  // settings.py:128-134: threshold and weeklyThreshold are 50..99.9.
  const threshold = clampedConfigNumber(readConfig(db, 'autoswitch.threshold'), 90, 50, 99.9);
  const weeklyRaw = readConfig(db, 'autoswitch.weeklyThreshold');
  // settings.py:141-143: cooldownSeconds is 0..86400 seconds.
  const cooldownSeconds = clampedConfigNumber(readConfig(db, 'autoswitch.cooldownSeconds'), 300, 0, 86400);
  // settings.py:145-147: hysteresisPct is 0..50.
  const hysteresisPct = clampedConfigNumber(readConfig(db, 'autoswitch.hysteresisPct'), 10, 0, 50);
  // settings.py:158-160: unhealthyTicks is an integer from 1..100.
  const unhealthyTicks = clampedConfigNumber(readConfig(db, 'autoswitch.unhealthyTicks'), 3, 1, 100, true);
  const strategyRaw = readConfig(db, 'autoswitch.strategy');
  return {
    threshold,
    weeklyThreshold: weeklyRaw == null || weeklyRaw.trim() === '' ? null : clampedConfigNumber(weeklyRaw, threshold, 50, 99.9),
    cooldownSeconds,
    hysteresisPct,
    unhealthyTicks,
    strategy: strategyRaw === 'consume-first' ? 'consume-first' : 'best',
  };
}

export function readLatestCommittedAnthropicAutoswitchAt(db: DatabaseSync): number | undefined {
  const row = db.prepare(`SELECT committed_at FROM switch_log
    WHERE provider = 'anthropic' AND outcome = 'ok' AND trigger <> 'manual'
      AND committed_at IS NOT NULL
      AND (detail IS NULL OR detail <> 'fault-injection:breaker-rows:seed')
    ORDER BY committed_at DESC, id DESC LIMIT 1`).get() as { committed_at: number } | undefined;
  return row?.committed_at;
}

function isDirectProviderSource(source: string): boolean {
  return source === 'provider-poll' || source === 'provider-headers';
}

function observationSourceClass(reading: Pick<UsageObservation, 'source' | 'confidence'>): UsageSourceClass {
  if (isDirectProviderSource(reading.source)) return 'provider-direct';
  // Keep the legacy import spelling so pre-change rows remain comparable;
  // new C-swap and Codex rollouts name their external-cache provenance.
  if (reading.source === 'external-cache' || reading.source === 'cswap-import') return 'import';
  if (reading.confidence === 'advisory' || reading.source === 'plugin') return 'advisory';
  return 'local';
}

function comparablePercentage(usedPct: number | null | undefined): number | null {
  const classification = classifyProviderPercentage(usedPct);
  return classification === 'usable' || classification === 'exhausted' ? usedPct as number : null;
}

function bindFinitePct(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

/** Unlocked helper: caller supplies the connection already inside a write transaction. */
export function persistUsageObservation(
  db: DatabaseSync,
  accountId: string,
  bucket: string,
  reading: UsageObservation,
): void {
  const previousRow = db.prepare(
    'SELECT used_pct, fetched_at, source, confidence FROM snapshots WHERE account_id = ? AND bucket = ?',
  ).get(accountId, bucket) as {
    used_pct: number | null;
    fetched_at: number | null;
    source: string;
    confidence: string;
  } | undefined;
  const previous = previousRow
    ? {
      usedPct: previousRow.used_pct,
      fetchedAt: previousRow.fetched_at ?? 0,
      source: previousRow.source || 'poll',
      confidence: previousRow.confidence || 'unknown',
    }
    : null;

  let eligible: {
    sourceClass: UsageSourceClass;
    comparisonSourceClass: UsageSourceClass | null;
    providerObservedAt: number | null;
    comparisonObservedAt: number | null;
    providerValue: number | null;
    comparisonValue: number | null;
    resolution: UsageDiscrepancyResolution;
  } | null = null;

  if (isDirectProviderSource(reading.source) && classifyProviderPercentage(reading.usedPct) === 'malformed') {
    eligible = {
      sourceClass: 'provider-direct',
      comparisonSourceClass: null,
      providerObservedAt: reading.fetchedAt,
      comparisonObservedAt: null,
      providerValue: bindFinitePct(reading.usedPct),
      comparisonValue: null,
      resolution: 'provider-anomaly-unavailable',
    };
  } else if (previous) {
    const incomingDirect = isDirectProviderSource(reading.source);
    const previousDirect = isDirectProviderSource(previous.source);
    const provider = incomingDirect && !previousDirect ? reading : !incomingDirect && previousDirect ? previous : null;
    const comparison = incomingDirect && !previousDirect ? previous : !incomingDirect && previousDirect ? reading : null;
    if (provider && comparison) {
      const providerPct = comparablePercentage(provider.usedPct);
      const comparisonPct = comparablePercentage(comparison.usedPct);
      if (providerPct != null && comparisonPct != null
        && Number.isFinite(provider.fetchedAt) && Number.isFinite(comparison.fetchedAt)
        && Math.abs(providerPct - comparisonPct) > USAGE_DISCREPANCY_TOLERANCE_PCT) {
        eligible = {
          sourceClass: 'provider-direct',
          comparisonSourceClass: observationSourceClass(comparison),
          providerObservedAt: provider.fetchedAt,
          comparisonObservedAt: comparison.fetchedAt,
          providerValue: providerPct,
          comparisonValue: comparisonPct,
          resolution: 'provider-wins-discrepancy',
        };
      }
    }
  }

  if (eligible && hasUsageDiscrepanciesTable(db)) {
    const now = Date.now();
    db.prepare('DELETE FROM usage_discrepancies WHERE last_observed_at < ?').run(now - USAGE_DISCREPANCY_RETENTION_MS);
    db.prepare(`INSERT INTO usage_discrepancies (
      observed_at, last_observed_at, account_id, bucket, source_class, comparison_source_class,
      provider_observed_at, comparison_observed_at, provider_value, comparison_value,
      tolerance, resolution
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET
      last_observed_at = excluded.last_observed_at,
      provider_observed_at = excluded.provider_observed_at,
      comparison_observed_at = excluded.comparison_observed_at`).run(
      now, now, accountId, bucket, eligible.sourceClass, eligible.comparisonSourceClass,
      eligible.providerObservedAt, eligible.comparisonObservedAt,
      eligible.providerValue, eligible.comparisonValue,
      USAGE_DISCREPANCY_TOLERANCE_PCT, eligible.resolution,
    );
    db.prepare(`DELETE FROM usage_discrepancies WHERE id IN (
      SELECT id FROM usage_discrepancies
      ORDER BY CASE resolution WHEN 'provider-wins-discrepancy' THEN 0 ELSE 1 END,
               last_observed_at DESC, id DESC
      LIMIT -1 OFFSET ?
    )`).run(USAGE_DISCREPANCY_MAX_ROWS);
  }

  db.prepare(`
    INSERT INTO snapshots (
      account_id, bucket, used_pct, used, limit_val, remaining,
      reset_at, fetched_at, source, confidence
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_id, bucket) DO UPDATE SET
      used_pct = excluded.used_pct,
      used = excluded.used,
      limit_val = excluded.limit_val,
      remaining = excluded.remaining,
      reset_at = excluded.reset_at,
      fetched_at = excluded.fetched_at,
      source = excluded.source,
      confidence = excluded.confidence
    WHERE (excluded.source IN ('provider-poll', 'provider-headers')
        AND (snapshots.source NOT IN ('provider-poll', 'provider-headers')
          OR excluded.fetched_at > snapshots.fetched_at))
      OR (excluded.source NOT IN ('provider-poll', 'provider-headers')
        AND snapshots.source NOT IN ('provider-poll', 'provider-headers')
        AND excluded.fetched_at > snapshots.fetched_at)
  `).run(
    accountId,
    bucket,
    bindFinitePct(reading.usedPct),
    reading.used ?? null,
    reading.limit ?? null,
    reading.remaining ?? null,
    reading.resetAt ?? null,
    reading.fetchedAt,
    reading.source,
    reading.confidence,
  );
}

/** Missing table and out-of-window rows count as zero. */
export function usageDiscrepancyAggregate(
  db: DatabaseSync,
  now = Date.now(),
): UsageDiscrepancyAggregate {
  if (!hasUsageDiscrepanciesTable(db)) return { discrepancies: 0, anomalies: 0 };
  const rows = db.prepare(`SELECT resolution, COUNT(*) AS count FROM usage_discrepancies
    WHERE last_observed_at >= ? GROUP BY resolution`).all(now - USAGE_DISCREPANCY_RETENTION_MS) as Array<{
      resolution: string;
      count: number;
    }>;
  let discrepancies = 0;
  let anomalies = 0;
  for (const row of rows) {
    if (row.resolution === 'provider-wins-discrepancy') discrepancies = Number(row.count);
    else if (row.resolution === 'provider-anomaly-unavailable') anomalies = Number(row.count);
  }
  return { discrepancies, anomalies };
}

export class Store {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly getSnapStmt: StatementSync;
  private readonly insertDecisionStmt: StatementSync;
  private readonly getOverrideStmt: StatementSync;
  private readonly claimPollStmt: StatementSync;
  private readonly getPollStmt: StatementSync;
  private readonly releasePollStmt: StatementSync;
  private readonly upsertAccountStmt: StatementSync;
  private readonly listAccountsStmt: StatementSync;
  private readonly listAccountsByProviderStmt: StatementSync;
  private readonly getAccountStmt: StatementSync;
  private readonly getGenStmt: StatementSync;
  private readonly setGenCasStmt: StatementSync;
  private readonly setStatusStmt: StatementSync;
  private readonly getLeaseStmt: StatementSync;
  private readonly upsertLeaseStmt: StatementSync;
  private readonly heartbeatLeaseStmt: StatementSync;
  private readonly deleteLeaseByHolderStmt: StatementSync;
  private readonly stealLeaseStmt: StatementSync;
  private readonly getMigrationStmt: StatementSync;
  private readonly upsertMigrationStmt: StatementSync;
  private readonly listMigrationsStmt: StatementSync;
  private readonly upsertPolicyStmt: StatementSync;
  private readonly getPolicyStmt: StatementSync;
  private readonly listPoliciesStmt: StatementSync;
  private readonly listPoliciesByHarnessStmt: StatementSync;
  private readonly setConfigStmt: StatementSync;
  private readonly deleteAccountStmt: StatementSync;
  private readonly deleteSnapshotsByAccountStmt: StatementSync;
  private readonly deleteOverridesByAccountStmt: StatementSync;
  private readonly deletePollClaimsByAccountStmt: StatementSync;
  private readonly deleteLeaseByNameStmt: StatementSync;
  private readonly deleteUsageDiscrepanciesByAccountStmt: StatementSync;

  constructor(dbPath: string = DEFAULT_DB_PATH) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      const dir = dirname(dbPath);
      if (dbPath === DEFAULT_DB_PATH) {
        ensurePrivateDir(dir);
      } else if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
    }

    this.db = openStoreConnection(dbPath);
    try {
      this.db.exec('PRAGMA synchronous = NORMAL');
      this.migrateIfNeeded();

    if (dbPath !== ':memory:') {
      try {
        chmodSync(dbPath, 0o600);
      } catch {
        // best-effort
      }
    }

    this.getSnapStmt = this.db.prepare(
      'SELECT * FROM snapshots WHERE account_id = ? AND bucket = ?',
    );
    this.insertDecisionStmt = this.db.prepare(`
      INSERT INTO decisions (
        ts, session, harness, requested_model, effort, served_model,
        account_id, mode, reason, snapshot_json, strategy, provider
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.getOverrideStmt = this.db.prepare(`
      SELECT kind, account_id, session, until FROM overrides
      WHERE account_id = ? AND (until IS NULL OR until > ?)
      ORDER BY until DESC
      LIMIT 1
    `);
    // Take the claim if none exists, or the existing one has expired.
    // `changes = 0` means a live claim by someone else still holds.
    this.claimPollStmt = this.db.prepare(`
      INSERT INTO poll_claims (account_id, holder_id, claimed_at, until)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(account_id) DO UPDATE SET
        holder_id = excluded.holder_id,
        claimed_at = excluded.claimed_at,
        until = excluded.until
      WHERE poll_claims.until <= excluded.claimed_at
    `);
    this.getPollStmt = this.db.prepare(
      'SELECT account_id, holder_id, claimed_at, until FROM poll_claims WHERE account_id = ?',
    );
    this.releasePollStmt = this.db.prepare(
      'DELETE FROM poll_claims WHERE account_id = ? AND holder_id = ? AND claimed_at = ?',
    );
    this.upsertAccountStmt = this.db.prepare(`
      INSERT INTO accounts (id, provider, label, status, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        provider = excluded.provider,
        label = excluded.label
    `);
    this.listAccountsStmt = this.db.prepare(
      'SELECT id, provider, label, status, created_at, grant_generation FROM accounts',
    );
    this.listAccountsByProviderStmt = this.db.prepare(
      'SELECT id, provider, label, status, created_at, grant_generation FROM accounts WHERE provider = ?',
    );
    this.getAccountStmt = this.db.prepare(
      'SELECT id, provider, label, status, created_at, grant_generation FROM accounts WHERE id = ?',
    );
    this.getGenStmt = this.db.prepare(
      'SELECT grant_generation FROM accounts WHERE id = ?',
    );
    this.setGenCasStmt = this.db.prepare(
      'UPDATE accounts SET grant_generation = ? WHERE id = ? AND grant_generation = ?',
    );
    this.setStatusStmt = this.db.prepare(
      'UPDATE accounts SET status = ? WHERE id = ?',
    );
    this.getLeaseStmt = this.db.prepare(
      'SELECT name, holder_pid, holder_id, until, generation FROM leases WHERE name = ?',
    );
    this.upsertLeaseStmt = this.db.prepare(`
      INSERT INTO leases (name, holder_pid, holder_id, until, generation)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        holder_pid = excluded.holder_pid,
        holder_id = excluded.holder_id,
        until = excluded.until,
        generation = excluded.generation
    `);
    this.heartbeatLeaseStmt = this.db.prepare(
      'UPDATE leases SET until = ? WHERE name = ? AND holder_id = ?',
    );
    this.deleteLeaseByHolderStmt = this.db.prepare(
      'DELETE FROM leases WHERE name = ? AND holder_id = ?',
    );
    this.stealLeaseStmt = this.db.prepare(
      'UPDATE leases SET holder_id = ? WHERE name = ?',
    );
    this.getMigrationStmt = this.db.prepare(
      'SELECT store, state, updated_at, detail_json FROM migrations WHERE store = ?',
    );
    this.upsertMigrationStmt = this.db.prepare(`
      INSERT INTO migrations (store, state, updated_at, detail_json)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(store) DO UPDATE SET
        state = excluded.state,
        updated_at = excluded.updated_at,
        detail_json = excluded.detail_json
    `);
    this.listMigrationsStmt = this.db.prepare(
      'SELECT store, state, updated_at, detail_json FROM migrations',
    );
    this.upsertPolicyStmt = this.db.prepare(`
      INSERT INTO policies (
        harness, virtual_model, real_model, effort, fallback_json, session_mode, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(harness, virtual_model) DO UPDATE SET
        real_model = excluded.real_model,
        effort = excluded.effort,
        fallback_json = excluded.fallback_json,
        session_mode = excluded.session_mode
    `);
    this.getPolicyStmt = this.db.prepare(
      'SELECT harness, virtual_model, real_model, effort, fallback_json, session_mode, created_at FROM policies WHERE harness = ? AND virtual_model = ?',
    );
    this.listPoliciesStmt = this.db.prepare(
      'SELECT harness, virtual_model, real_model, effort, fallback_json, session_mode, created_at FROM policies ORDER BY harness, virtual_model',
    );
    this.listPoliciesByHarnessStmt = this.db.prepare(
      'SELECT harness, virtual_model, real_model, effort, fallback_json, session_mode, created_at FROM policies WHERE harness = ? ORDER BY virtual_model',
    );
    this.setConfigStmt = this.db.prepare(`
      INSERT INTO config (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);
    this.deleteAccountStmt = this.db.prepare('DELETE FROM accounts WHERE id = ?');
    this.deleteSnapshotsByAccountStmt = this.db.prepare(
      'DELETE FROM snapshots WHERE account_id = ?',
    );
    this.deleteOverridesByAccountStmt = this.db.prepare(
      'DELETE FROM overrides WHERE account_id = ?',
    );
    this.deletePollClaimsByAccountStmt = this.db.prepare(
      'DELETE FROM poll_claims WHERE account_id = ?',
    );
    this.deleteLeaseByNameStmt = this.db.prepare('DELETE FROM leases WHERE name = ?');
    this.deleteUsageDiscrepanciesByAccountStmt = this.db.prepare(
      'DELETE FROM usage_discrepancies WHERE account_id = ?',
    );
    } catch (err) {
      try {
        this.db.close();
      } catch {
        // Best-effort cleanup; preserve the original initialization error.
      }
      throw err;
    }
  }

  /** Additive migration through the §3.2 v5 schema (including pre-release v5 correction). */
  private migrateIfNeeded(): void {
    const version = readUserVersion(this.db);
    if (version > SCHEMA_VERSION) {
      throw new Error(newerSchemaMessage(version));
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (migrationNeeded(this.db)) {
        // Refuse exactness failures before making a new backup: a permanently
        // uncorrectable store must not accumulate one copy per open attempt.
        preflightV5Correction(this.db, latestExistingBackupPath(this.dbPath));
        const verifiedBackupPath = this.dbPath !== ':memory:'
          ? backupBeforeMigrateSync(this.dbPath, this.db)
          : ':memory:';
        const hadCodexStageEvents = hasTable(this.db, 'codex_stage_events');
        convertProviderlessUsagePolls(this.db);
        this.db.exec(STORE_TABLES_SQL);
        appendMissingColumns(this.db);
        repairMissingV5Columns(this.db, verifiedBackupPath);
        this.db.prepare(`UPDATE usage_polls SET unpersisted_at = last_attempt_at * 1000
          WHERE provider = 'anthropic' AND last_status = 'consume-consume-gate-unpersisted'
            AND unpersisted_at IS NULL`).run();
        if (!lifecycleOneOpenIndexMatches(this.db)) {
          this.db.exec('DROP INDEX IF EXISTS lifecycle_one_open');
          this.db.exec(`${LIFECYCLE_ONE_OPEN_INDEX_SQL};`);
        }
        this.db.exec(LATER_INDEXES_SQL);
        if (!hadCodexStageEvents) requireCodexStageInitialize(this.db, Date.now());
        this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      }
      this.scrubReloginEvents();
      this.db.prepare(`INSERT OR IGNORE INTO config (key, value)
        SELECT ?, CAST(COALESCE(MAX(id), 0) + 1 AS TEXT) FROM lineage_log`).run(LINEAGE_MARKS_SINCE_KEY);
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* preserve original error */ }
      throw err;
    }
  }

  /** One-time D-B23 scrub of rows predating the relogin field boundary. */
  private scrubReloginEvents(): void {
    const alreadyScrubbed = this.db.prepare("SELECT 1 FROM config WHERE key = 'relogin.scrubbedAt'").get();
    if (alreadyScrubbed) return;
    const rows = this.db.prepare('SELECT id, detail, evidence FROM relogin_events').all() as Array<{
      id: number;
      detail: unknown;
      evidence: unknown;
    }>;
    const update = this.db.prepare('UPDATE relogin_events SET detail = ?, evidence = ? WHERE id = ?');
    for (const row of rows) {
      const { detail, evidence } = scrubReloginFields(row);
      if (detail !== row.detail || evidence !== row.evidence) update.run(detail, evidence, row.id);
    }
    this.db.prepare("INSERT INTO config (key, value) VALUES ('relogin.scrubbedAt', ?)").run(String(Date.now()));
  }

  close(): void {
    this.db.close();
  }

  upsertAccount(
    id: string,
    provider: string,
    label: string,
    status: string = 'active',
  ): void {
    this.upsertAccountStmt.run(id, provider, label, status, Date.now());
  }

  listAccounts(provider?: string): AccountRow[] {
    const rows = provider
      ? this.listAccountsByProviderStmt.all(provider)
      : this.listAccountsStmt.all();
    return rows as unknown as AccountRow[];
  }

  isAccountLiveForRouting(provider: string, accountId: string): boolean | null {
    const table = provider === 'anthropic' ? 'claude_slots'
      : provider === 'openai-codex' ? 'codex_slots'
        : null;
    if (table === null) return null;
    const row = this.db.prepare(`SELECT dead, archived_at FROM ${table} WHERE account_id = ?`).get(accountId) as
      | { dead: number; archived_at: number | null }
      | undefined;
    if (!row) return null;
    return row.dead === 0 && row.archived_at === null;
  }

  /** Current provider-owned login, if an adoption or switch has recorded one. */
  getActiveLogin(provider: string): ActiveLoginRow | null {
    return readActiveLogin(this.db, provider);
  }

  /** Identity needed to match a QLB slot row or a legacy C-swap cache row. */
  getAnthropicSlotStatusIdentity(accountId: string): {
    accountId: string;
    orgUuid: string | null;
    email: string | null;
    orgUuidSlotCount: number;
  } | null {
    const row = this.db.prepare('SELECT org_uuid, email FROM claude_slots WHERE account_id = ?').get(accountId) as
      | { org_uuid: string | null; email: string | null }
      | undefined;
    if (!row) return null;
    const orgUuidSlotCount = row.org_uuid === null
      ? 0
      : (this.db.prepare('SELECT COUNT(*) AS count FROM claude_slots WHERE org_uuid = ? AND archived_at IS NULL')
        .get(row.org_uuid) as { count: number }).count;
    return { accountId, orgUuid: row.org_uuid, email: row.email, orgUuidSlotCount };
  }

  /** Additive active-login upsert used by provider-specific adoption paths. */
  setActiveLogin(provider: string, accountId: string | null, setBy: string, since: number = Date.now()): void {
    this.db.prepare(`INSERT INTO active_login (provider, account_id, since, set_by) VALUES (?, ?, ?, ?)
      ON CONFLICT(provider) DO UPDATE SET account_id = excluded.account_id, since = excluded.since, set_by = excluded.set_by`)
      .run(provider, accountId, since, setBy);
  }

  upsertSnapshot(accountId: string, bucket: string, reading: BucketReading): void {
    this.runImmediate(() => persistUsageObservation(this.db, accountId, bucket, reading));
  }

  getSnapshot(accountId: string, bucket: string): BucketReading | null {
    const row = this.getSnapStmt.get(accountId, bucket) as
      | {
          used_pct: number | null;
          used: number | null;
          limit_val: number | null;
          remaining: number | null;
          reset_at: number | null;
          fetched_at: number | null;
          source: string;
          confidence: string;
        }
      | undefined;
    return row ? toReading(row) : null;
  }

  getAllSnapshots(accountId: string): Record<string, BucketReading> {
    return readAllSnapshots(this.db, accountId);
  }

  recordDecision(input: DecisionInput): number {
    const ts = input.ts ?? Date.now();
    const result = this.insertDecisionStmt.run(
      ts,
      input.session ?? null,
      input.harness ?? null,
      input.requested_model,
      input.effort ?? null,
      input.served_model ?? null,
      input.account_id ?? null,
      input.mode,
      input.reason,
      input.snapshot_json,
      input.strategy ?? null,
      input.provider ?? null,
    );
    return Number(result.lastInsertRowid);
  }

  /**
   * Read-only query over `decisions`. There is no `outcome` column — callers
   * (Phase 4 retirement) classify ok/failed from mode/reason/snapshot_json.
   */
  listDecisions(opts: {
    harnesses?: string[];
    sinceTs?: number;
  } = {}): DecisionRow[] {
    const since = opts.sinceTs ?? 0;
    const rows = this.db
      .prepare(
        `SELECT ${DECISION_SELECT}
         FROM decisions
         WHERE ts >= ?
         ORDER BY ts ASC`,
      )
      .all(since) as unknown as DecisionRow[];
    if (!opts.harnesses || opts.harnesses.length === 0) return rows;
    const allowed = new Set(opts.harnesses);
    return rows.filter((r) => r.harness != null && allowed.has(r.harness));
  }

  /** Newest-first audit read. Tie-break on id DESC. Does not change listDecisions. */
  listRecentDecisions(limit: number): DecisionRow[] {
    const n = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 0;
    return this.db
      .prepare(
        `SELECT ${DECISION_SELECT}
         FROM decisions
         ORDER BY ts DESC, id DESC
         LIMIT ?`,
      )
      .all(n) as unknown as DecisionRow[];
  }

  listRoutingDecisions(limit: number): DecisionRow[] {
    const n = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 0;
    return this.db
      .prepare(
        `SELECT ${DECISION_SELECT}
         FROM decisions
         WHERE mode IN (${ROUTING_MODE_SQL})
         ORDER BY ts DESC, id DESC
         LIMIT ?`,
      )
      .all(n) as unknown as DecisionRow[];
  }

  getOverride(accountId: string): OverrideRow | null {
    const row = this.getOverrideStmt.get(accountId, Date.now()) as OverrideRow | undefined;
    return row ?? null;
  }

  /**
   * BEGIN IMMEDIATE claim. Returns true iff this holder acquired (or took over
   * an expired) poll_claims row.
   */
  claimPoll(accountId: string, holderId: string, ttlMs: number): boolean {
    const now = Date.now();
    const until = now + ttlMs;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.claimPollStmt.run(accountId, holderId, now, until);
      this.db.exec('COMMIT');
      return result.changes > 0;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * P2 under the write lock: if the cache is already fresh relative to `seen`,
   * do not claim. Otherwise try to acquire.
   */
  claimPollOrFresh(
    accountId: string,
    holderId: string,
    ttlMs: number,
    seenFetchedAt: number | null,
  ): 'acquired' | 'fresh' | 'busy' {
    const now = Date.now();
    const until = now + ttlMs;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const cached = this.getAllSnapshots(accountId);
      const rowFetched = newestFetchedAt(cached);
      if (isFresh(rowFetched, seenFetchedAt)) {
        this.db.exec('COMMIT');
        return 'fresh';
      }
      const result = this.claimPollStmt.run(accountId, holderId, now, until);
      this.db.exec('COMMIT');
      return result.changes > 0 ? 'acquired' : 'busy';
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getPollClaim(accountId: string): PollClaimRow | null {
    const row = this.getPollStmt.get(accountId) as PollClaimRow | undefined;
    return row ?? null;
  }

  releasePollClaim(accountId: string, holderId: string, claimedAt: number): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.releasePollStmt.run(accountId, holderId, claimedAt);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  listUsagePolls(provider: string): Record<string, UsagePollRow> {
    return readUsagePolls(this.db, provider);
  }

  usagePollVersion(provider: string, accountId: string): number | null {
    const row = this.db.prepare('SELECT rowid FROM usage_polls WHERE provider = ? AND account_id = ?')
      .get(provider, accountId) as { rowid: number } | undefined;
    return row?.rowid ?? null;
  }

  /** Atomically retain accepted readings or record a redacted failed attempt. */
  recordUsagePollResult(provider: string, accountId: string, result: UsagePollResult): 'recorded' | 'superseded' {
    const status = redactSecrets(result.status, []);
    if (result.codexDiagnostic !== undefined) {
      if (provider !== 'openai-codex') throw new Error('Codex usage diagnostic requires openai-codex');
      assertCodexUsageDiagnosticAttempt(result.codexDiagnostic);
    }
    return this.runImmediate(() => {
      if (result.status === 'codex-won') {
        // A Codex holder refreshed the credential; this coordination receipt is neither a usage fetch nor a failure.
        this.db.prepare(`INSERT INTO usage_polls (provider, account_id, last_attempt_at, last_status)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(provider, account_id) DO UPDATE SET last_attempt_at = excluded.last_attempt_at,
            last_status = excluded.last_status`)
          .run(provider, accountId, result.attemptedAt, status);
      } else if (result.readings) {
        if (provider === 'anthropic') {
          const stored = this.db.prepare('SELECT rowid, last_fetch_at FROM usage_polls WHERE provider = ? AND account_id = ?')
            .get(provider, accountId) as { rowid: number; last_fetch_at: number | null } | undefined;
          if (isSupersededPoll(stored, result)) return 'superseded';
          this.db.prepare("DELETE FROM snapshots WHERE account_id = ? AND source = 'provider-poll'").run(accountId);
        }
        for (const [bucket, reading] of Object.entries(result.readings)) {
          persistUsageObservation(this.db, accountId, bucket, reading);
        }
        this.db.prepare(`INSERT INTO usage_polls (provider, account_id, last_fetch_at, last_attempt_at, last_status, consecutive_failures, backoff_until, last_429_at)
          VALUES (?, ?, ?, ?, ?, 0, NULL, NULL)
          ON CONFLICT(provider, account_id) DO UPDATE SET last_fetch_at = excluded.last_fetch_at,
            last_attempt_at = excluded.last_attempt_at, last_status = excluded.last_status,
            consecutive_failures = 0, backoff_until = NULL,
            last_429_at = usage_polls.last_429_at`).run(provider, accountId, result.attemptedAt, result.attemptedAt, status);
        if (provider === 'anthropic') {
          this.db.prepare(`UPDATE usage_polls SET rowid = (SELECT max(rowid) + 1 FROM usage_polls)
            WHERE provider = ? AND account_id = ?`).run(provider, accountId);
        }
      } else {
        const prior = this.db.prepare('SELECT consecutive_failures FROM usage_polls WHERE provider = ? AND account_id = ?')
          .get(provider, accountId) as { consecutive_failures: number } | undefined;
        const failures = (prior?.consecutive_failures ?? 0) + 1;
        const backoffUntil = result.attemptedAt + usageFailureBackoffS(failures, result.retryAfterS, result.http429 === true);
        const unpersistedAt = provider === 'anthropic' && status === 'consume-consume-gate-unpersisted'
          ? result.attemptedAt * 1000
          : null;
        this.db.prepare(`INSERT INTO usage_polls (provider, account_id, last_attempt_at, last_status, consecutive_failures, backoff_until, last_429_at, unpersisted_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(provider, account_id) DO UPDATE SET last_attempt_at = excluded.last_attempt_at,
            last_status = excluded.last_status, consecutive_failures = excluded.consecutive_failures,
            backoff_until = excluded.backoff_until,
            last_429_at = CASE WHEN excluded.last_429_at IS NULL THEN usage_polls.last_429_at ELSE excluded.last_429_at END,
            unpersisted_at = CASE WHEN excluded.unpersisted_at IS NULL THEN usage_polls.unpersisted_at ELSE excluded.unpersisted_at END`)
          .run(provider, accountId, result.attemptedAt, status, failures, backoffUntil, result.http429 ? result.attemptedAt : null, unpersistedAt);
      }
      if (result.codexDiagnostic !== undefined) {
        this.db.prepare(`UPDATE usage_polls SET codex_diag_class = ?, codex_diag_http_status = ?,
          codex_diag_endpoint = ?, codex_diag_fallback_attempted = ?, codex_diag_parser_shape = ?,
          codex_diag_entitlement_evidence = ? WHERE provider = ? AND account_id = ?`).run(
          result.codexDiagnostic.classification, result.codexDiagnostic.httpStatus,
          result.codexDiagnostic.endpoint, result.codexDiagnostic.fallbackAttempted ? 1 : 0,
          result.codexDiagnostic.parserShape, result.codexDiagnostic.entitlementEvidence, provider, accountId,
        );
      } else if (provider === 'openai-codex') {
        this.db.prepare(`UPDATE usage_polls SET codex_diag_class = NULL, codex_diag_http_status = NULL,
          codex_diag_endpoint = NULL, codex_diag_fallback_attempted = NULL, codex_diag_parser_shape = NULL,
          codex_diag_entitlement_evidence = NULL WHERE provider = ? AND account_id = ?`).run(provider, accountId);
      }
      return 'recorded';
    });
  }

  /**
   * Persist next-poll plans as one short write transaction.  This deliberately
   * does not alter fetch, attempt, hold, or failure state, so the policy can
   * re-spread a wake-from-sleep cohort without claiming or polling it.
   */
  writeUsagePollPlans(
    provider: string,
    plans: Readonly<Record<string, {
      nextDueAt: number;
      pollIntervalS: number;
      expectedNextDueAt?: number | null;
      expectedPollIntervalS?: number | null;
    }>>,
    now?: number,
  ): number {
    const rows = Object.entries(plans);
    if (rows.length === 0) return 0;
    let written = 0;
    this.runImmediate(() => {
      const upsert = this.db.prepare(`
        INSERT INTO usage_polls (provider, account_id, next_due_at, poll_interval_s)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(provider, account_id) DO UPDATE SET
          next_due_at = excluded.next_due_at,
          poll_interval_s = excluded.poll_interval_s
      `);
      const repair = this.db.prepare(`
        UPDATE usage_polls SET next_due_at = ?, poll_interval_s = ?
        WHERE provider = ? AND account_id = ?
          AND next_due_at IS ? AND poll_interval_s IS ?
          AND (backoff_until IS NULL OR backoff_until <= ?)
          AND (held_until IS NULL OR held_until <= ?)
          AND last_status IS NOT 'token_dead'
      `);
      for (const [accountId, plan] of rows) {
        const isRepair = now !== undefined
          && Object.hasOwn(plan, 'expectedNextDueAt')
          && Object.hasOwn(plan, 'expectedPollIntervalS');
        const result = isRepair
          ? repair.run(plan.nextDueAt, plan.pollIntervalS, provider, accountId, plan.expectedNextDueAt ?? null, plan.expectedPollIntervalS ?? null, now, now)
          : upsert.run(provider, accountId, plan.nextDueAt, plan.pollIntervalS);
        written += Number(result.changes);
      }
    });
    return written;
  }

  /** Update only the Codex-renewer lease (heldUntilS is epoch seconds), retaining all other poll state. */
  setUsagePollHeldUntil(provider: string, accountId: string, heldUntilS: number | null): void {
    this.runImmediate(() => {
      this.db.prepare(`
        INSERT INTO usage_polls (provider, account_id, held_until)
        VALUES (?, ?, ?)
        ON CONFLICT(provider, account_id) DO UPDATE SET held_until = excluded.held_until
      `).run(provider, accountId, heldUntilS);
    });
  }

  /**
   * Replace a Codex-renewer lease only if it is still the value observed by
   * the caller. A null expectation also permits inserting a previously absent
   * row, but never replaces a concurrently installed lease.
   */
  compareAndSetUsagePollHeldUntil(provider: string, accountId: string, expectedHeldUntilS: number | null, heldUntilS: number | null): boolean {
    return this.runImmediate(() => {
      if (expectedHeldUntilS === null) {
        const result = this.db.prepare(`
          INSERT INTO usage_polls (provider, account_id, held_until)
          VALUES (?, ?, ?)
          ON CONFLICT(provider, account_id) DO UPDATE SET held_until = excluded.held_until
          WHERE usage_polls.held_until IS NULL
        `).run(provider, accountId, heldUntilS);
        return result.changes > 0;
      }
      const result = this.db.prepare(`
        UPDATE usage_polls SET held_until = ?
        WHERE provider = ? AND account_id = ? AND held_until = ?
      `).run(heldUntilS, provider, accountId, expectedHeldUntilS);
      return result.changes > 0;
    });
  }

  /**
   * Rule W + release in one BEGIN IMMEDIATE (spec §4.3.3 P3).
   * Writes snapshots only if poll_claims still shows (holderId, claimedAt).
   * Always deletes our claim row (no-op if taken over).
   * Returns whether the snapshot write landed.
   */
  completePoll(
    accountId: string,
    holderId: string,
    claimedAt: number,
    readings: Record<string, BucketReading> | null,
  ): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      let wrote = false;
      if (readings) {
        const claim = this.getPollStmt.get(accountId) as PollClaimRow | undefined;
        if (claim && claim.holder_id === holderId && claim.claimed_at === claimedAt) {
          for (const [bucket, reading] of Object.entries(readings)) {
            persistUsageObservation(this.db, accountId, bucket, reading);
          }
          wrote = true;
        }
      }
      this.releasePollStmt.run(accountId, holderId, claimedAt);
      this.db.exec('COMMIT');
      return wrote;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Run `fn` inside BEGIN IMMEDIATE. `fn` MUST be synchronous — no `await` —
   * so another coroutine cannot interleave a second BEGIN on this connection.
   * Keychain I/O inside `fn` must use the sync backend (C3: if the Keychain
   * write lands and this throws before COMMIT, SQLite rolls back and the next
   * reader repairs via kgen > gen).
   */
  runImmediate<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // BEGIN may have failed, or SQLite already rolled back
      }
      throw err;
    }
  }

  /**
   * Reconcile a Keychain document with the fingerprint authority in
   * `codex_slots`. The write lock spans every Keychain read, the conditional
   * write, and the post-write DB verification. If either that verification or
   * COMMIT fails, compensation runs before ROLLBACK and only restores the
   * exact bytes written by this repair.
   */
  repairCodexSlotKeychain<T>(input: {
    accountId: string;
    /** Caller-owned capability, checked immediately before transaction publication. */
    assertNotCompromised?: () => void;
    prepare: (fingerprint: string) => { current: string; replacement: string; value: T } | undefined;
    writeIfUnchanged: (repair: { current: string; replacement: string; value: T }) => boolean;
    /** Restores only self-written bytes; false means its value CAS no longer matches. */
    restore: (repair: { current: string; replacement: string; value: T }) => boolean;
  }): { fingerprint: string | null; repaired: boolean; value?: T } {
    this.db.exec('BEGIN IMMEDIATE');
    let repair: { current: string; replacement: string; value: T } | undefined;
    let wrote = false;
    try {
      const row = this.db.prepare('SELECT fingerprint FROM codex_slots WHERE account_id = ?')
        .get(input.accountId) as { fingerprint: string | null } | undefined;
      if (!row?.fingerprint) {
        this.db.exec('COMMIT');
        return { fingerprint: null, repaired: false };
      }
      const fingerprint = row.fingerprint;
      repair = input.prepare(fingerprint);
      if (!repair) {
        this.db.exec('COMMIT');
        return { fingerprint, repaired: false };
      }

      // Re-check the exact row after choosing the replacement and before its
      // Keychain write. BEGIN IMMEDIATE prevents a cooperating adopter from
      // changing it between these reads.
      const beforeWrite = this.db.prepare('SELECT fingerprint FROM codex_slots WHERE account_id = ?')
        .get(input.accountId) as { fingerprint: string | null } | undefined;
      if (beforeWrite?.fingerprint !== fingerprint) {
        this.db.exec('COMMIT');
        return { fingerprint: beforeWrite?.fingerprint ?? null, repaired: false };
      }

      input.assertNotCompromised?.();
      wrote = input.writeIfUnchanged(repair);
      if (!wrote) {
        this.db.exec('COMMIT');
        return { fingerprint, repaired: false };
      }

      // This also makes a DB/commit failure after the Keychain mutation pass
      // through the compensating path below.
      const afterWrite = this.db.prepare('SELECT fingerprint FROM codex_slots WHERE account_id = ?')
        .get(input.accountId) as { fingerprint: string | null } | undefined;
      if (afterWrite?.fingerprint !== fingerprint) {
        throw new Error('Codex slot changed during split repair');
      }
      input.assertNotCompromised?.();
      this.db.exec('COMMIT');
      return { fingerprint, repaired: true, value: repair.value };
    } catch (error) {
      let compensationFailed = false;
      if (wrote && repair) {
        try {
          compensationFailed = !input.restore(repair);
        } catch (restoreError) {
          if (error && typeof error === 'object') Object.assign(error, { restoreError });
        }
      }
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // BEGIN may have failed, or SQLite already rolled back.
      }
      if (compensationFailed) {
        throw new Error(`Codex Keychain compensation compare-and-set failed for ${input.accountId}`, { cause: error });
      }
      throw error;
    }
  }

  getAccount(id: string): AccountRow | null {
    const row = this.getAccountStmt.get(id) as AccountRow | undefined;
    if (!row) return null;
    return { ...row, grant_generation: Number(row.grant_generation ?? 0) };
  }

  getGrantGeneration(accountId: string): number | null {
    const row = this.getGenStmt.get(accountId) as
      | { grant_generation: number | null }
      | undefined;
    if (!row) return null;
    return Number(row.grant_generation ?? 0);
  }

  /** CAS: set generation to `toGen` only if it currently equals `fromGen`. Returns changes. */
  casGrantGeneration(accountId: string, fromGen: number, toGen: number): number {
    const result = this.setGenCasStmt.run(toGen, accountId, fromGen);
    return Number(result.changes);
  }

  bumpGrantGeneration(accountId: string, expectedGen: number): number {
    return this.casGrantGeneration(accountId, expectedGen, expectedGen + 1);
  }

  repairGrantGeneration(accountId: string, fromGen: number, toGen: number): void {
    this.runImmediate(() => {
      this.casGrantGeneration(accountId, fromGen, toGen);
    });
  }

  setAccountStatus(accountId: string, status: string): void {
    this.setStatusStmt.run(status, accountId);
  }

  /**
   * Hard-delete an account and every row referencing it (`snapshots`,
   * `overrides`, `poll_claims`, refresh `leases`). No ownership check — the
   * prune path must use `pruneAccountIfUnowned` so the journal inspection
   * and this delete share one BEGIN IMMEDIATE.
   */
  deleteAccountCascade(accountId: string): {
    accounts: number;
    snapshots: number;
    overrides: number;
    pollClaims: number;
    leases: number;
    usageDiscrepancies: number;
  } {
    return this.runImmediate(() => this.deleteAccountCascadeUnlocked(accountId));
  }

  private deleteAccountCascadeUnlocked(accountId: string): {
    accounts: number;
    snapshots: number;
    overrides: number;
    pollClaims: number;
    leases: number;
    usageDiscrepancies: number;
  } {
    const snapshots = Number(this.deleteSnapshotsByAccountStmt.run(accountId).changes);
    const overrides = Number(this.deleteOverridesByAccountStmt.run(accountId).changes);
    const pollClaims = Number(this.deletePollClaimsByAccountStmt.run(accountId).changes);
    const leases = Number(this.deleteLeaseByNameStmt.run(refreshLeaseName(accountId)).changes);
    const usageDiscrepancies = Number(this.deleteUsageDiscrepanciesByAccountStmt.run(accountId).changes);
    const accounts = Number(this.deleteAccountStmt.run(accountId).changes);
    return { accounts, snapshots, overrides, pollClaims, leases, usageDiscrepancies };
  }

  /**
   * Atomically: read the account, recovery marker, decode every journal row,
   * check provider consistency, and cascade-delete only if the account is
   * unprotected. One BEGIN IMMEDIATE covers check+delete. No filesystem,
   * Keychain, or network I/O inside this transaction.
   */
  pruneAccountIfUnowned(accountId: string):
    | {
        deleted: true;
        removed: {
          accounts: number;
          snapshots: number;
          overrides: number;
          pollClaims: number;
          leases: number;
          usageDiscrepancies: number;
        };
      }
    | { deleted: false; reason: string } {
    return this.runImmediate(() => {
      const account = this.getAccount(accountId);
      if (!account) {
        return { deleted: false as const, reason: 'no_such_account' };
      }
      if (this.getConfig('migrations.recovery_pending') !== null) {
        return { deleted: false as const, reason: 'recovery_pending' };
      }
      const safety = inspectAccountSafety(this.listMigrations(), accountId, (id) => {
        const row = this.getAccount(id);
        if (!row) return { present: false as const };
        return { present: true as const, provider: row.provider ?? null };
      });
      if (safety.unsafe) {
        return { deleted: false as const, reason: safetyRefusalMessage(accountId, safety) };
      }
      return { deleted: true as const, removed: this.deleteAccountCascadeUnlocked(accountId) };
    });
  }

  getLease(name: string): LeaseRow | null {
    const row = this.getLeaseStmt.get(name) as LeaseRow | undefined;
    return row ?? null;
  }

  /**
   * Step 3 of §4.8.2: re-check generation, skip if another holder is live,
   * otherwise UPSERT the lease. Own BEGIN IMMEDIATE.
   */
  acquireRefreshLease(
    accountId: string,
    holderId: string,
    holderPid: number,
    expectedGen: number,
    ttlMs: number,
  ): 'acquired' | 'busy' | 'stale_gen' {
    const name = refreshLeaseName(accountId);
    const now = Date.now();
    return this.runImmediate(() => {
      const gen = this.getGrantGeneration(accountId);
      if (gen === null) {
        throw new Error(`unknown account ${accountId}`);
      }
      if (gen !== expectedGen) return 'stale_gen';
      const row = this.getLease(name);
      if (row && row.until > now && row.holder_id !== holderId) {
        return 'busy';
      }
      this.upsertLeaseStmt.run(name, holderPid, holderId, now + ttlMs, expectedGen);
      return 'acquired';
    });
  }

  /**
   * Step 4 heartbeat: ok iff we still hold the lease AND generation is unchanged.
   * Renews `until` when ok. Own BEGIN IMMEDIATE.
   */
  heartbeatRefreshLease(
    accountId: string,
    holderId: string,
    expectedGen: number,
    ttlMs: number,
  ): boolean {
    const name = refreshLeaseName(accountId);
    const now = Date.now();
    return this.runImmediate(() => {
      const gen = this.getGrantGeneration(accountId);
      const row = this.getLease(name);
      const ok = row?.holder_id === holderId && gen === expectedGen;
      if (ok) {
        this.heartbeatLeaseStmt.run(now + ttlMs, name, holderId);
      }
      return ok;
    });
  }

  releaseRefreshLease(accountId: string, holderId: string): void {
    const name = refreshLeaseName(accountId);
    this.runImmediate(() => {
      this.deleteLeaseByHolderStmt.run(name, holderId);
    });
  }

  /** No-txn variant for use inside an already-open write transaction (step 5). */
  deleteLeaseIfHolder(name: string, holderId: string): void {
    this.deleteLeaseByHolderStmt.run(name, holderId);
  }

  /** Fault injection for T-CONC-6 (`lease:steal`). Not used in production paths. */
  stealLease(name: string, newHolderId: string): void {
    this.stealLeaseStmt.run(newHolderId, name);
  }

  getMigration(store: string): MigrationRow | null {
    const row = this.getMigrationStmt.get(store) as MigrationRow | undefined;
    return row ?? null;
  }

  listMigrations(): MigrationRow[] {
    return this.listMigrationsStmt.all() as unknown as MigrationRow[];
  }

  upsertMigration(
    store: string,
    state: string,
    detailJson: string = '{}',
    updatedAt: number = Date.now(),
  ): void {
    this.upsertMigrationStmt.run(store, state, updatedAt, detailJson);
  }

  upsertPolicy(row: {
    harness: string;
    virtualModel: string;
    realModel: string;
    effort: string;
    fallback?: string[];
    sessionMode?: string;
    createdAt?: number;
  }): void {
    this.upsertPolicyStmt.run(
      row.harness,
      row.virtualModel,
      row.realModel,
      row.effort,
      JSON.stringify(row.fallback ?? []),
      row.sessionMode ?? 'header',
      row.createdAt ?? Date.now(),
    );
  }

  getPolicy(harness: string, virtualModel: string): PolicyRow | null {
    const row = this.getPolicyStmt.get(harness, virtualModel) as PolicyRow | undefined;
    return row ?? null;
  }

  listPolicies(harness?: string): PolicyRow[] {
    const rows = harness
      ? this.listPoliciesByHarnessStmt.all(harness)
      : this.listPoliciesStmt.all();
    return rows as unknown as PolicyRow[];
  }

  getConfig(key: string): string | null {
    return readConfig(this.db, key);
  }

  hasConfig(key: string): boolean {
    return hasConfigRow(this.db, key);
  }

  setConfig(key: string, value: string): void {
    this.setConfigStmt.run(key, value);
  }

  private setOrDeleteConfig(key: string, value: number | string | null): void {
    if (value === null) {
      this.db.prepare('DELETE FROM config WHERE key = ?').run(key);
    } else {
      this.setConfig(key, String(value));
    }
  }

  recordClaudeWipeEpisode(input: { accountId: string; wiped: boolean; ts: number }): void {
    if (!input.wiped && this.getConfig(CLAUDE_WIPED_EPISODE_KEY) === null) return;
    this.runImmediate(() => {
      if (!input.wiped) {
        this.setOrDeleteConfig(CLAUDE_WIPED_EPISODE_KEY, null);
        return;
      }
      if (this.getConfig(CLAUDE_WIPED_EPISODE_KEY) === input.accountId) return;
      this.recordRelogin({ ts: input.ts, provider: 'anthropic', accountId: input.accountId, kind: 'wiped', evidence: 'wiped' });
      this.setConfig(CLAUDE_WIPED_EPISODE_KEY, input.accountId);
    });
  }

  /** Record one de-duplicated, credential-free observation of the live Codex login. */
  recordCodexObservation(input: {
    identity: string | null;
    lineageFp: string | null;
    by: 'qlb-switch' | 'qlb-watch' | 'qlb-reconcile' | 'qlb-active' | 'qlb-gate' | 'qlb-verify-l13';
    now: number;
  }): { appended: boolean; wipedEvent: boolean } {
    return this.runImmediate(() => this.recordCodexObservationInTransaction(input));
  }

  /** Caller holds this Store's BEGIN IMMEDIATE transaction. */
  private recordCodexObservationInTransaction(input: {
    identity: string | null;
    lineageFp: string | null;
    by: 'qlb-switch' | 'qlb-watch' | 'qlb-reconcile' | 'qlb-active' | 'qlb-gate' | 'qlb-verify-l13';
    now: number;
  }): { appended: boolean; wipedEvent: boolean } {
    this.setConfig('codex.lastObservedAt', String(input.now));
    if (!Number.isFinite(input.now) || input.by.trim() === '') {
      throw new Error('Invalid Codex live observation');
    }
    if (input.identity !== null && input.identity.length === 0) {
      throw new Error('Invalid Codex live observation identity');
    }

    const newest = this.db.prepare(`SELECT identity, lineage_fp FROM codex_live_observations
      ORDER BY ts DESC, id DESC LIMIT 1`).get() as { identity: string | null; lineage_fp: string | null } | undefined;
    const appended = newest === undefined
      || newest.identity !== input.identity
      || newest.lineage_fp !== input.lineageFp;
    let wipedEvent = false;

    if (appended) {
      this.db.prepare(
        'INSERT INTO codex_live_observations (ts, identity, lineage_fp, by) VALUES (?, ?, ?, ?)',
      ).run(input.now, input.identity, input.lineageFp, input.by);
      if (input.lineageFp === null) {
        assertStoredReloginFields('wiped', 'wiped');
        this.db.prepare(`INSERT INTO relogin_events (ts, provider, account_id, kind, detail, evidence, user_denied_at)
          VALUES (${ROW_FLOOR_TS_SQL}, 'openai-codex', NULL, 'wiped', 'wiped', 'wiped', NULL)`).run(input.now);
        wipedEvent = true;
      }
    }

    return { appended, wipedEvent };
  }

  getAutoswitchSettings(): AutoswitchSettings {
    return readAutoswitchSettings(this.db);
  }

  recordSwitch(row: {
    ts?: number; provider: string; fromAccount?: string | null; toAccount: string; trigger: string; outcome: string;
    outgoingKind?: string | null; bindingJson?: string | null; stepsJson?: string | null; openSessionsJson?: string | null;
    error?: string | null; injected?: boolean; detail?: string | null; publishedAt?: number | null; committedAt?: number | null;
  }): number {
    const result = this.db.prepare(`INSERT INTO switch_log (ts, provider, from_account, to_account, trigger, outcome, outgoing_kind, binding_json, steps_json, open_sessions_json, error, injected, detail, published_at, committed_at)
      VALUES (${ROW_FLOOR_TS_SQL}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.ts ?? Date.now(), row.provider, row.fromAccount ?? null, row.toAccount, row.trigger, row.outcome,
      row.outgoingKind ?? null,
      row.bindingJson == null ? null : redactJsonText(row.bindingJson),
      row.stepsJson == null ? null : redactJsonText(row.stepsJson),
      row.openSessionsJson == null ? null : redactJsonText(row.openSessionsJson),
      row.error == null ? null : redactSecrets(row.error, []), row.injected ? 1 : 0,
      row.detail == null ? null : redactSecrets(row.detail, []), row.publishedAt ?? null, row.committedAt ?? null,
    );
    return Number(result.lastInsertRowid);
  }

  /**
   * Step 9: atomically publish a Claude switch after the live writes complete.
   * `beforeCommit` is a fail-step seam and must remain the final operation in
   * the transaction so a throw rolls back every durable switch effect.
   */
  commitClaudeSwitch(input: {
    now: number;
    fromAccount: string;
    toAccount: string;
    trigger: string;
    setBy: 'manual' | 'auto' | 'journal';
    attempt: string;
    outgoingKind: string | null;
    bindingJson: string | null;
    stepsJson: string | null;
    publishedAt: number | null;
    injected: boolean;
    detail: string | null;
    republish: boolean;
    decision: {
      leftHeadroom: number | string | null;
      leftRecoveryAt: number | string | null;
      leftTrigger: number | string | null;
    };
    beforeCommit?: () => void;
  }): number {
    return this.runImmediate(() => {
      let steps: Record<string, unknown> = {};
      if (input.stepsJson !== null) {
        const parsed: unknown = JSON.parse(input.stepsJson);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          throw new Error('Claude switch stepsJson must be an object');
        }
        steps = parsed as Record<string, unknown>;
      }
      const stepsJson = JSON.stringify({ ...steps, attempt: input.attempt });

      const targetExists = this.db.prepare('SELECT 1 FROM claude_slots WHERE account_id = ?').get(input.toAccount);
      if (!targetExists) throw new Error('Claude switch target slot not found');
      if (!input.republish) {
        this.db.prepare('UPDATE claude_slots SET last_active_at = ? WHERE account_id = ?').run(input.now, input.toAccount);
        this.setActiveLogin('anthropic', input.toAccount, input.setBy, input.now);
        this.setConfig('cooldown.anthropic', String(input.now + 300_000));
        this.setConfig('auto.anthropic.lastSwitchFrom', input.fromAccount);
        this.setOrDeleteConfig('auto.anthropic.lastSwitchTo', input.trigger === 'manual' ? null : input.toAccount);
        this.setOrDeleteConfig('auto.anthropic.leftHeadroom', input.decision.leftHeadroom);
        this.setOrDeleteConfig('auto.anthropic.leftRecoveryAt', input.decision.leftRecoveryAt);
        this.setOrDeleteConfig('auto.anthropic.leftTrigger', input.decision.leftTrigger);
      }
      this.setOrDeleteConfig(CLAUDE_WIPED_EPISODE_KEY, null);
      const switchId = this.recordSwitch({
        ts: input.now,
        provider: 'anthropic',
        fromAccount: input.fromAccount,
        toAccount: input.toAccount,
        trigger: input.trigger,
        outcome: 'ok',
        outgoingKind: input.outgoingKind,
        bindingJson: input.bindingJson,
        stepsJson,
        publishedAt: input.publishedAt,
        committedAt: input.now,
        injected: input.injected,
        detail: input.republish ? 'republish' : input.detail,
      });
      input.beforeCommit?.();
      return switchId;
    });
  }

  /** Write one refusal row before a Claude switch has changed any state. */
  recordClaudeSwitchRefusal(input: {
    from: string | null;
    to: string;
    trigger: string;
    reason: string;
    republish?: boolean;
    injected: boolean;
    attempt: string;
    now: number;
  }): number {
    return this.recordSwitch({
      ts: input.now,
      provider: 'anthropic',
      fromAccount: input.from,
      toAccount: input.to,
      trigger: input.trigger,
      outcome: 'refused',
      detail: input.republish ? `republish:${input.reason}` : input.reason,
      injected: input.injected,
      stepsJson: JSON.stringify({ attempt: input.attempt }),
    });
  }

  /**
   * Persist the breaker drill's synthetic evidence without touching credential state. `admit` runs first inside the
   * same write transaction; when it returns false nothing is written and this returns false.
   */
  recordAnthropicBreakerRowsDrill(input: { now: number; activeAccountId: string; suspendedUntil: number }, admit: () => boolean): boolean {
    return this.runImmediate(() => {
      if (!admit()) return false;
      for (let offset = 3; offset > 0; offset -= 1) {
        const at = input.now - offset;
        this.recordSwitch({
          ts: at, provider: 'anthropic', fromAccount: input.activeAccountId, toAccount: input.activeAccountId,
          trigger: 'failover', outcome: 'ok', injected: true,
          detail: 'fault-injection:breaker-rows:seed', committedAt: at,
        });
      }
      this.recordSwitch({
        ts: input.now, provider: 'anthropic', fromAccount: input.activeAccountId, toAccount: input.activeAccountId,
        trigger: 'failover', outcome: 'refused', error: 'breaker', injected: true,
        detail: 'fault-injection:breaker-rows',
      });
      this.setConfig('auto.anthropic.suspendedUntil', String(input.suspendedUntil));
      return true;
    });
  }

  /** S14's read-only automatic Claude switch-history projection. */
  listAnthropicAutoswitchBreakerRows(): AnthropicAutoswitchBreakerRow[] {
    return listAnthropicAutoswitchBreakerRows(this.db);
  }

  latestCommittedAnthropicAutoswitchAt(): number | undefined {
    return readLatestCommittedAnthropicAutoswitchAt(this.db);
  }

  /** The actual transaction commit time for one successful Claude switch. */
  committedAnthropicSwitchAt(switchId: number): number | undefined {
    const row = this.db.prepare(`SELECT committed_at FROM switch_log
      WHERE id = ? AND provider = 'anthropic' AND outcome = 'ok'
        AND committed_at IS NOT NULL`).get(switchId) as { committed_at: number } | undefined;
    return row?.committed_at;
  }


  /**
   * Step 5: atomically make a fully classified Codex switch observable.
   * `now`, `publishedAt`, and `committedAt` are caller-owned durable times;
   * this method deliberately does not sample the clock while committing.
   */
  commitCodexSwitch(input: {
    now: number;
    accountId: string | null;
    setBy: 'manual' | 'auto' | 'adopt' | 'journal';
    fromAccount: string;
    toAccount: string;
    trigger: string;
    outcome: string;
    attempt: string;
    via: 'switch' | 'journal';
    openSessionsJson: string;
    publishedAt: number | null;
    /**
     * The grant proven live in auth.json and both copies of the target slot when an ok row commits, and
     * whether it is a Codex rewrite QLB adopted instead of the grant it journaled. Null on every other row.
     */
    published: { fp: string; adoptedExternal: boolean } | null;
    committedAt: number;
    /** The auth.json an ok row's watch may judge (`codexAuthFileIdentity`); null when it could not be read. */
    watchedAuth?: string | null;
    detail?: string | null;
    outgoing: string;
    target: string;
    observation: { identity: string | null; lineageFp: string | null };
    decision: {
      leftHeadroom: number | string | null;
      leftRecoveryAt: number | string | null;
      leftTrigger: number | string | null;
    };
  }): number {
    return this.runImmediate(() => {
      this.setActiveLogin('openai-codex', input.accountId, input.setBy, input.now);
      this.setConfig('cooldown.openai-codex', String(input.now + 300_000));

      if (input.outcome === 'ok') {
        this.setConfig('auto.openai-codex.lastSwitchFrom', input.fromAccount);
        this.setOrDeleteConfig(
          'auto.openai-codex.lastSwitchTo',
          input.trigger === 'manual' ? null : input.toAccount,
        );
        this.setOrDeleteConfig('auto.openai-codex.leftHeadroom', input.decision.leftHeadroom);
        this.setOrDeleteConfig('auto.openai-codex.leftRecoveryAt', input.decision.leftRecoveryAt);
        this.setOrDeleteConfig('auto.openai-codex.leftTrigger', input.decision.leftTrigger);
      }

      const switchId = this.recordSwitch({
        ts: input.now,
        provider: 'openai-codex',
        fromAccount: input.fromAccount,
        toAccount: input.toAccount,
        trigger: input.trigger,
        outcome: input.outcome,
        stepsJson: JSON.stringify({ attempt: input.attempt, via: input.via, publishedFp: input.published?.fp ?? null,
          ...(input.published?.adoptedExternal ? { adoptedExternal: true } : {}),
          ...(input.outcome === 'ok' && input.watchedAuth ? { watchedAuth: input.watchedAuth } : {}), lifecycle: this.lifecycleMarkIn() }),
        openSessionsJson: input.openSessionsJson,
        publishedAt: input.publishedAt,
        committedAt: input.committedAt,
        detail: input.detail ?? null,
      });
      this.recordCodexObservationInTransaction({
        ...input.observation,
        by: input.via === 'journal' ? 'qlb-reconcile' : 'qlb-switch',
        now: input.now,
      });
      if (input.outcome === 'ok') {
        this.db.prepare(`INSERT INTO codex_watch (switch_id, provider, outgoing, target, next_at, until)
          VALUES (?, 'openai-codex', ?, ?, ?, ?)`).run(
          switchId, input.outgoing, input.target, input.now + 120_000, input.now + 300_000,
        );
      }
      return switchId;
    });
  }

  /**
   * Find a committed switch for a durable attempt id. Only commit helpers write
   * committed_at, so refusals, rollbacks, watch rows, and C6-20e fence rows do
   * not finish an attempt; malformed steps_json has no attempt.
   */
  findCommittedSwitchByAttempt(provider: 'anthropic' | 'openai-codex', attempt: string): {
    id: number;
    ts: number;
    provider: string;
    fromAccount: string | null;
    toAccount: string;
    trigger: string;
    outcome: string;
    detail: string | null;
    stepsJson: string | null;
    openSessionsJson: string | null;
    publishedAt: number | null;
    committedAt: number | null;
  } | null {
    const row = this.db.prepare(`SELECT id, ts, provider, from_account, to_account, trigger, outcome, detail,
      steps_json, open_sessions_json, published_at, committed_at
      FROM switch_log
      WHERE provider = ? AND committed_at IS NOT NULL
        AND CASE WHEN json_valid(steps_json) THEN json_extract(steps_json, '$.attempt') END = ?
      ORDER BY id DESC LIMIT 1`).get(provider, attempt) as {
      id: number; ts: number; provider: string; from_account: string | null; to_account: string;
      trigger: string; outcome: string; detail: string | null; steps_json: string | null;
      open_sessions_json: string | null; published_at: number | null; committed_at: number | null;
    } | undefined;
    if (!row) return null;
    return {
      id: row.id,
      ts: row.ts,
      provider: row.provider,
      fromAccount: row.from_account,
      toAccount: row.to_account,
      trigger: row.trigger,
      outcome: row.outcome,
      detail: row.detail,
      stepsJson: row.steps_json,
      openSessionsJson: row.open_sessions_json,
      publishedAt: row.published_at,
      committedAt: row.committed_at,
    };
  }

  /**
   * Persist an unresolved recovery fence. Repeated unresolved observations can
   * only widen its account set; malformed prior state fails closed to '*'.
   */
  setRecoveryFence(fence: CodexRecoveryFence): void {
    this.runImmediate(() => {
      const raw = this.getConfig('codex.recoveryFence');
      const prior = parseCodexRecoveryFence(raw);
      // '*' on either side stays '*': a narrower re-check never releases an account.
      const involvedAccounts = (this.hasConfig('codex.recoveryFence') && prior === null)
        || prior?.involvedAccounts === '*' || fence.involvedAccounts === '*'
        ? '*'
        : prior === null ? fence.involvedAccounts
          : [...new Set([...prior.involvedAccounts, ...fence.involvedAccounts])].sort();
      // A target-changed fence stays target-changed until cleared, so it can never resolve as ok (§3.1).
      const next: CodexRecoveryFence = { ...fence, reason: prior?.reason === 'target-changed' ? 'target-changed' : fence.reason,
        involvedAccounts, since: prior?.since ?? fence.since };
      this.setConfig('codex.recoveryFence', JSON.stringify(next));
    });
  }

  /** Clearing is intentionally only called by locked reconciliation. */
  clearRecoveryFence(): void {
    this.db.prepare("DELETE FROM config WHERE key = 'codex.recoveryFence'").run();
  }

  /** Resolve a config fence and its old watch in one transaction. No committed_at: the attempt's ok commit remains findable. */
  commitFenceResolution(input: {
    fence: CodexRecoveryFence;
    effect: { outcome: 'failed'; detail: string } | { outcome: 'reverted-by-codex'; accountId: string } | { outcome: 'ok' | 'quiet' | 'stopped'; reason?: string; detail?: string };
    setActive?: string | null;
    attempt: string;
    now: number;
  }): number {
    return this.runImmediate(() => {
      const source = this.db.prepare(`SELECT from_account, to_account, trigger FROM switch_log WHERE id = ?`)
        .get(input.fence.switchId) as { from_account: string | null; to_account: string; trigger: string } | undefined;
      if (!source || source.from_account === null) throw new Error('Recovery fence switch row is missing');
      if (input.setActive !== undefined) this.setActiveLogin('openai-codex', input.setActive, 'adopt', input.now);
      const outcome = input.effect.outcome === 'quiet' ? 'ok' : input.effect.outcome === 'stopped' ? 'failed' : input.effect.outcome;
      const detail = input.effect.outcome === 'failed' ? input.effect.detail
        : input.effect.outcome === 'stopped' ? (input.effect.reason ?? null) : null;
      const switchId = this.recordSwitch({ ts: input.now, provider: 'openai-codex', fromAccount: source.from_account,
        toAccount: source.to_account, trigger: source.trigger, outcome,
        stepsJson: JSON.stringify({ attempt: input.attempt, via: 'fence' }), publishedAt: input.fence.publishedAt,
        detail });
      this.clearRecoveryFence();
      // Owner decision (2026-11-22): an ok resolution confirms only once the
      // window has ended; before that the watch stays open for its at-until check.
      const watch = this.db.prepare('SELECT until FROM codex_watch WHERE switch_id = ?').get(input.fence.switchId) as { until: number } | undefined;
      if (outcome !== 'ok' || watch === undefined || input.now >= watch.until) {
        const verdict: CodexWatchVerdict = outcome === 'ok' ? 'confirmed' : outcome === 'reverted-by-codex' ? 'reverted' : 'unresolved';
        this.endCodexWatchIn(input.fence.switchId, verdict, input.now);
      }
      return switchId;
    });
  }

  /**
   * The lifecycle a Codex commit lands in, read inside its own transaction: the newest lifecycle row and whether
   * it was closed, or `none`. Two commits carry equal marks exactly when no lifecycle began or closed between them.
   */
  private lifecycleMarkIn(): string {
    const newest = this.db.prepare('SELECT id, closed_at FROM lifecycle ORDER BY id DESC LIMIT 1').get() as
      { id: number; closed_at: number | null } | undefined;
    return newest === undefined ? 'none' : `${newest.id}:${newest.closed_at === null ? 'open' : 'closed'}`;
  }

  /**
   * The published Codex rows after a watch's switch, split into the latest one that resolved this watch's own
   * recovery fence (`via` fence, the watch's attempt) and whether any other exists.
   */
  codexWatchPublicationsAfter(switchId: number, attempt: string): { ownFence: { outcome: string; detail: string | null } | null; other: boolean } {
    const rows = this.db.prepare(`SELECT outcome, detail,
        CASE WHEN json_valid(steps_json) THEN json_extract(steps_json, '$.via') = 'fence' AND json_extract(steps_json, '$.attempt') = ? END AS own
      FROM switch_log WHERE provider = 'openai-codex' AND id > ? AND published_at IS NOT NULL ORDER BY id`).all(attempt, switchId) as
      Array<{ outcome: string; detail: string | null; own: number | null }>;
    const own = rows.filter((row) => row.own === 1).at(-1);
    return { ownFence: own ? { outcome: own.outcome, detail: own.detail } : null, other: rows.some((row) => row.own !== 1) };
  }

  /** The auth.json a watch's switch published, as `codexAuthFileIdentity` names it; null when the row recorded none. */
  codexWatchedAuthFile(switchId: number): string | null {
    const row = this.db.prepare(`SELECT CASE WHEN json_valid(steps_json) THEN json_extract(steps_json, '$.watchedAuth') END AS watched
      FROM switch_log WHERE id = ?`).get(switchId) as { watched: unknown } | undefined;
    return typeof row?.watched === 'string' ? row.watched : null;
  }

  /**
   * Whether a later committed switch supersedes a watch: an `ok`, published Codex switch away from the watched
   * target, with no lifecycle beginning or closing between the two commits. Both commits' lifecycle marks decide
   * that; rows written before the marks existed fall back to the commit times.
   */
  codexWatchSupersededByCommit(switchId: number, target: string): boolean {
    const mark = (row: string): string => `CASE WHEN json_valid(${row}.steps_json) THEN json_extract(${row}.steps_json, '$.lifecycle') END`;
    return this.db.prepare(`SELECT 1 FROM switch_log watched JOIN switch_log later ON later.id > watched.id
      WHERE watched.id = ? AND later.provider = 'openai-codex' AND later.from_account = ? AND later.outcome = 'ok'
        AND later.published_at IS NOT NULL AND later.committed_at IS NOT NULL
        AND CASE WHEN ${mark('watched')} IS NOT NULL AND ${mark('later')} IS NOT NULL THEN ${mark('watched')} = ${mark('later')}
          ELSE NOT EXISTS (SELECT 1 FROM lifecycle
            WHERE (began_at > watched.committed_at AND began_at <= later.committed_at)
              OR (closed_at > watched.committed_at AND closed_at <= later.committed_at)) END
      LIMIT 1`).get(switchId, target) !== undefined;
  }

  /**
   * The terminal row a watch wrote for one committed switch attempt.  The
   * attempt is unique and is stored on both the committing and watch rows, so
   * it remains a stable association after the watch row has been consumed.
   */
  findCodexWatchCompletion(switchId: number, attempt: string): { outcome: string; detail: string | null } | null {
    const row = this.db.prepare(`SELECT outcome, detail FROM switch_log
      WHERE provider = 'openai-codex' AND id > ?
        AND CASE WHEN json_valid(steps_json) THEN json_extract(steps_json, '$.attempt') END = ?
      ORDER BY id DESC LIMIT 1`).get(switchId, attempt) as { outcome: string; detail: string | null } | undefined;
    return row ?? null;
  }

  /** Snapshot the durable effects a foreground watch may have left before losing its locks. */
  readCodexWatchDurableResult(switchId: number, attempt: string): {
    completion: { outcome: string; detail: string | null } | null;
    hasWatch: boolean;
    recoveryFence: CodexRecoveryFence | null;
    hasSupersedingPublication: boolean;
  } {
    return this.runImmediate(() => {
      const completion = this.findCodexWatchCompletion(switchId, attempt);
      const hasWatch = this.hasCodexWatch(switchId);
      const recoveryFence = parseCodexRecoveryFence(this.getConfig('codex.recoveryFence'));
      const hasSupersedingPublication = this.db.prepare(`SELECT 1 FROM switch_log
        WHERE provider = 'openai-codex' AND id > ?
          AND (published_at IS NOT NULL OR outcome = 'reverted-by-codex') LIMIT 1`).get(switchId) !== undefined;
      return { completion, hasWatch, recoveryFence, hasSupersedingPublication };
    });
  }

  /** Atomically record a watch reversion and consume its watch row. No committed_at: the committed switch remains findable. */
  commitCodexWatchRevert(input: {
    watch: { switchId: number; outgoing: string; target: string; trigger: string };
    setActive: string;
    attempt: string;
    now: number;
  }): number {
    return this.runImmediate(() => {
      this.setActiveLogin('openai-codex', input.setActive, 'adopt', input.now);
      const switchId = this.recordSwitch({ ts: input.now, provider: 'openai-codex', fromAccount: input.watch.outgoing,
        toAccount: input.watch.target, trigger: input.watch.trigger, outcome: 'reverted-by-codex',
        stepsJson: JSON.stringify({ attempt: input.attempt, via: 'watch' }), publishedAt: null });
      this.endCodexWatchIn(input.watch.switchId, 'reverted', input.now);
      return switchId;
    });
  }

  /** Atomically record a watch's unknown-live-identity stop: no active login, a failed row, the watch consumed. */
  commitCodexWatchStop(input: {
    watch: { switchId: number; outgoing: string; target: string; trigger: string };
    attempt: string;
    now: number;
  }): number {
    return this.runImmediate(() => {
      this.setActiveLogin('openai-codex', null, 'adopt', input.now);
      const switchId = this.recordSwitch({ ts: input.now, provider: 'openai-codex', fromAccount: input.watch.outgoing,
        toAccount: input.watch.target, trigger: input.watch.trigger, outcome: 'failed', detail: 'unknown-live-identity',
        stepsJson: JSON.stringify({ attempt: input.attempt, via: 'watch' }), publishedAt: null });
      this.endCodexWatchIn(input.watch.switchId, 'unknown-live-identity', input.now);
      return switchId;
    });
  }

  /** Due watches carry their switch provenance from the committing switch row. */
  listDueCodexWatches(now: number): Array<{
    switchId: number; outgoing: string; target: string; nextAt: number; until: number;
    trigger: string; attempt: string; publishedAt: number; openSessions: Array<{ pid: number; lstart: string; host: string }>;
  }> {
    return this.db.prepare(`SELECT w.switch_id, w.outgoing, w.target, w.next_at, w.until,
      s.trigger, json_extract(s.steps_json, '$.attempt') AS attempt, s.published_at, s.open_sessions_json
      FROM codex_watch w JOIN switch_log s ON s.id = w.switch_id
      WHERE w.next_at <= ? ORDER BY w.next_at, w.switch_id`).all(now).map((row) => {
      const typed = row as { switch_id: number; outgoing: string; target: string; next_at: number; until: number;
        trigger: string; attempt: string; published_at: number; open_sessions_json: string | null };
      let openSessions: Array<{ pid: number; lstart: string; host: string }> = [];
      try {
        const parsed = typed.open_sessions_json === null ? [] : JSON.parse(typed.open_sessions_json) as unknown;
        if (Array.isArray(parsed)) openSessions = parsed.filter((entry): entry is { pid: number; lstart: string; host: string } =>
          typeof entry === 'object' && entry !== null && typeof (entry as { pid?: unknown }).pid === 'number'
          && typeof (entry as { lstart?: unknown }).lstart === 'string' && typeof (entry as { host?: unknown }).host === 'string');
      } catch { /* committed switches write valid JSON; malformed legacy data has no holder evidence */ }
      if (typeof typed.attempt !== 'string' || !Number.isFinite(typed.published_at)) {
        throw new Error(`Codex watch ${typed.switch_id} has invalid committed switch provenance`);
      }
      return { switchId: typed.switch_id, outgoing: typed.outgoing, target: typed.target, nextAt: typed.next_at, until: typed.until,
        trigger: typed.trigger, attempt: typed.attempt, publishedAt: typed.published_at, openSessions };
    });
  }

  /** Every pending watch with its committed-switch provenance, for the foreground C9 watcher. */
  listCodexWatches(): CodexWatch[] {
    return this.db.prepare(`SELECT w.switch_id, w.outgoing, w.target, w.until,
      s.trigger, s.steps_json, s.published_at, s.open_sessions_json
      FROM codex_watch w JOIN switch_log s ON s.id = w.switch_id
      ORDER BY w.switch_id`).all().map((row) => {
      const typed = row as {
        switch_id: number; outgoing: string; target: string; until: number;
        trigger: string; steps_json: string; published_at: number; open_sessions_json: string;
      };
      const attempt = (JSON.parse(typed.steps_json) as { attempt: string }).attempt;
      const openSessions = JSON.parse(typed.open_sessions_json) as CodexWatch['openSessions'];
      return {
        switchId: typed.switch_id,
        outgoing: typed.outgoing,
        target: typed.target,
        until: typed.until,
        trigger: typed.trigger,
        publishedAt: typed.published_at,
        attempt,
        openSessions,
      };
    });
  }

  /** Move a non-terminal durable watch to its next fixed background tick. */
  advanceCodexWatch(switchId: number, nextAt: number): void {
    this.db.prepare('UPDATE codex_watch SET next_at = ? WHERE switch_id = ?').run(nextAt, switchId);
  }

  /** Whether a watch row is still pending (not yet consumed by a terminal outcome). */
  hasCodexWatch(switchId: number): boolean {
    return this.db.prepare('SELECT 1 FROM codex_watch WHERE switch_id = ?').get(switchId) !== undefined;
  }

  /** Ends a watch with its verdict, for a terminal outcome that does not itself need a switch-log row. */
  endCodexWatch(input: { switchId: number; verdict: CodexWatchVerdict; now: number; detail?: unknown }): void {
    this.runImmediate(() => this.endCodexWatchIn(input.switchId, input.verdict, input.now, input.detail));
  }

  /**
   * The one place a watch row is deleted. The verdict is written in the same
   * transaction, and only when this call ended the watch, so a watch that
   * already ended keeps its first verdict. Callers hold a transaction.
   */
  private endCodexWatchIn(switchId: number, verdict: CodexWatchVerdict, now: number, detail?: unknown): void {
    const ended = this.db.prepare('DELETE FROM codex_watch WHERE switch_id = ?').run(switchId).changes > 0;
    if (ended) this.insertCodexWatchVerdict({ switchId, verdict, now, detail });
  }

  /**
   * Appends one Codex stage event. Returns the new row id, or null when a
   * latch-set for the same evidence pointer is already recorded.
   */
  appendCodexStageEvent(input: CodexStageEventInput): number | null {
    return appendCodexStageEventTo(this.db, input);
  }

  readCodexStageLog(): CodexStageLog {
    return readCodexStageLogFrom(this.db);
  }

  /** Records a switch's final watch verdict. The first verdict wins; returns false when one exists. */
  insertCodexWatchVerdict(input: { switchId: number; verdict: CodexWatchVerdict; now: number; detail?: unknown }): boolean {
    const result = this.db.prepare(`INSERT INTO codex_watch_verdicts (switch_id, verdict, recorded_at, detail_json)
      VALUES (?, ?, ?, ?) ON CONFLICT (switch_id) DO NOTHING`).run(
      input.switchId,
      input.verdict,
      input.now,
      input.detail == null ? null : redactJsonText(JSON.stringify(input.detail)),
    );
    return result.changes > 0;
  }

  listCodexWatchVerdicts(): CodexWatchVerdictRow[] {
    return listCodexWatchVerdictsFrom(this.db);
  }

  listCodexStopEvidence(sinceTs: number): CodexStopEvidence {
    return listCodexStopEvidenceFrom(this.db, sinceTs);
  }

  /** S56 lookup by the composite identity; never exposes a credential document. */
  getCodexSlot(accountId: string): CodexSlotRecord | null {
    const row = this.db.prepare(`SELECT account_id, chatgpt_user_id, chatgpt_account_id, fingerprint, prev_fingerprint, dead, pending_adopt
      FROM codex_slots WHERE account_id = ?`).get(accountId) as {
      account_id: string; chatgpt_user_id: string; chatgpt_account_id: string;
      fingerprint: string | null; prev_fingerprint: string | null; dead: number; pending_adopt: number;
    } | undefined;
    if (!row) return null;
    return {
      accountId: row.account_id,
      chatgptUserId: row.chatgpt_user_id,
      chatgptAccountId: row.chatgpt_account_id,
      fingerprint: row.fingerprint,
      prevFingerprint: row.prev_fingerprint,
      dead: row.dead !== 0,
      pendingAdopt: row.pending_adopt !== 0,
    };
  }

  /** S56 lookup for a live document whose identity belongs to another managed slot. */
  getCodexSlotByIdentity(accountId: string): CodexSlotRecord | null {
    return this.getCodexSlot(accountId);
  }

  /**
   * Persist an adopted native Codex successor plus its S46/S65 evidence in
   * one SQLite transaction. The Keychain caller writes `:prev` before this
   * method so the durable slot metadata never points beyond the saved copy.
   */
  adoptCodexSlot(input: {
    accountId: string; fingerprint: string; previousFingerprint: string; lastRefresh?: string | null;
    ts?: number; evidence: 'holder' | 'identity'; reloginEvidence?: 'auth-time' | 'unattributed-rotation' | null;
  }): void {
    const ts = input.ts ?? Date.now();
    this.runImmediate(() => {
      const updated = this.db.prepare(`UPDATE codex_slots SET fingerprint = ?, prev_fingerprint = ?, last_refresh = ?,
        dead = 0, dead_reason = NULL, dead_at = NULL, healed_at = CASE WHEN dead != 0 THEN ? ELSE healed_at END,
        pending_adopt = 0, archived_at = NULL, last_active_at = ?
        WHERE account_id = ? AND fingerprint = ?`).run(
        input.fingerprint, input.previousFingerprint, input.lastRefresh ?? null, ts, ts, input.accountId, input.previousFingerprint,
      );
      if (updated.changes !== 1) throw new Error('Codex slot changed before adoption');
      this.db.prepare(`INSERT INTO lineage_log (ts, provider, account_id, from_fp, to_fp, cause, by, evidence)
        VALUES (?, 'openai-codex', ?, ?, ?, 'adopt', 'tool', ?)`).run(
        ts, input.accountId, input.previousFingerprint, input.fingerprint, input.evidence,
      );
      this.db.prepare(`INSERT INTO active_login (provider, account_id, since, set_by) VALUES ('openai-codex', ?, ?, 'adopt')
        ON CONFLICT(provider) DO UPDATE SET account_id = excluded.account_id, since = excluded.since, set_by = excluded.set_by`)
        .run(input.accountId, ts);
      if (input.reloginEvidence != null) {
        assertStoredReloginFields(input.reloginEvidence, input.reloginEvidence);
        this.db.prepare(`INSERT INTO relogin_events (ts, provider, account_id, kind, detail, evidence, user_denied_at)
          VALUES (${ROW_FLOOR_TS_SQL}, 'openai-codex', ?, 'external-login', ?, ?, NULL)`)
          .run(ts, input.accountId, input.reloginEvidence, input.reloginEvidence);
      }
    });
  }

  /**
   * S56 adoption with the Keychain write held between the metadata CAS and
   * commit. The caller restores only items it changed if any later step fails.
   */
  adoptCodexSlotWithKeychain(input: {
    accountId: string; fingerprint: string; previousFingerprint: string; lastRefresh?: string | null;
    ts?: number; evidence: 'holder' | 'identity'; reloginEvidence?: 'auth-time' | 'unattributed-rotation' | null;
    setBy?: 'import' | 'adopt';
    writeKeychain: () => void;
    /** Restores only self-written bytes; false means a compensation CAS failed. */
    restoreKeychain: () => boolean;
    /** Caller-owned capability, checked immediately before each SQLite write. */
    assertNotCompromised?: () => void;
    /** Called after the compare-and-set pre-check and before the first write. */
    beforeWrite?: (db: DatabaseSync, dbPath: string) => undefined;
    /** Called after the final write and immediately before COMMIT. */
    beforeCommit?: (db: DatabaseSync, kind: 'existing-adopt') => undefined;
  }): void {
    const ts = input.ts ?? Date.now();
    const setBy = input.setBy ?? 'import';
    this.runImmediate(() => {
      let keychainWriteStarted = false;
      try {
        input.assertNotCompromised?.();
        const current = this.db.prepare('SELECT 1 FROM codex_slots WHERE account_id = ? AND fingerprint = ?')
          .get(input.accountId, input.previousFingerprint);
        if (!current) throw new Error('Codex slot changed before adoption');
        if (input.beforeWrite) {
          const result: unknown = input.beforeWrite(this.db, this.dbPath);
          if (result && typeof (result as { then?: unknown }).then === 'function') {
            (result as PromiseLike<unknown>).then(undefined, () => undefined);
            throw new Error('Codex save hooks must be synchronous');
          }
          input.assertNotCompromised?.();
        }
        const updated = this.db.prepare(`UPDATE codex_slots SET fingerprint = ?, prev_fingerprint = ?, last_refresh = ?,
          dead = 0, dead_reason = NULL, dead_at = NULL, healed_at = CASE WHEN dead != 0 THEN ? ELSE healed_at END,
          pending_adopt = 0, archived_at = NULL, last_active_at = ?
          WHERE account_id = ? AND fingerprint = ?`).run(
          input.fingerprint, input.previousFingerprint, input.lastRefresh ?? null, ts, ts, input.accountId, input.previousFingerprint,
        );
        if (updated.changes !== 1) throw new Error('Codex slot changed before adoption');
        keychainWriteStarted = true;
        input.writeKeychain();
        input.assertNotCompromised?.();
        this.db.prepare(`INSERT INTO lineage_log (ts, provider, account_id, from_fp, to_fp, cause, by, evidence)
          VALUES (?, 'openai-codex', ?, ?, ?, 'adopt', 'tool', ?)`).run(
          ts, input.accountId, input.previousFingerprint, input.fingerprint, input.evidence,
        );
        input.assertNotCompromised?.();
        this.db.prepare(`INSERT INTO active_login (provider, account_id, since, set_by) VALUES ('openai-codex', ?, ?, ?)
          ON CONFLICT(provider) DO UPDATE SET account_id = excluded.account_id, since = excluded.since, set_by = excluded.set_by`)
          .run(input.accountId, ts, setBy);
        if (input.reloginEvidence != null) {
          assertStoredReloginFields(input.reloginEvidence, input.reloginEvidence);
          input.assertNotCompromised?.();
          this.db.prepare(`INSERT INTO relogin_events (ts, provider, account_id, kind, detail, evidence, user_denied_at)
            VALUES (${ROW_FLOOR_TS_SQL}, 'openai-codex', ?, 'external-login', ?, ?, NULL)`)
            .run(ts, input.accountId, input.reloginEvidence, input.reloginEvidence);
        }
        if (input.beforeCommit) {
          const result: unknown = input.beforeCommit(this.db, 'existing-adopt');
          if (result && typeof (result as { then?: unknown }).then === 'function') {
            (result as PromiseLike<unknown>).then(undefined, () => undefined);
            throw new Error('Codex save hooks must be synchronous');
          }
          input.assertNotCompromised?.();
        }
      } catch (error) {
        let compensationFailed = false;
        if (keychainWriteStarted) {
          try {
            // Keep the SQLite write lock until the compensating write has
            // either restored our bytes or observed a newer adopter's bytes.
            compensationFailed = !input.restoreKeychain();
          } catch (restoreError) {
            if (error && typeof error === 'object') Object.assign(error, { restoreError });
          }
        }
        if (compensationFailed) {
          throw new Error(`Codex Keychain compensation compare-and-set failed for ${input.accountId}`, { cause: error });
        }
        throw error;
      }
    });
  }

  /** Mark an observed slot as active only if its locked fingerprint is still current. */
  markCodexSlotImportedActive(
    accountId: string,
    fingerprint: string,
    ts: number = Date.now(),
    assertNotCompromised?: () => void,
    hooks?: {
      beforeWrite?: (db: DatabaseSync, dbPath: string) => undefined;
      beforeCommit?: (db: DatabaseSync, kind: 'existing-mark') => undefined;
    },
    setBy: 'import' | 'adopt' = 'import',
  ): boolean {
    return this.runImmediate(() => {
      assertNotCompromised?.();
      const current = this.db.prepare('SELECT 1 FROM codex_slots WHERE account_id = ? AND fingerprint = ?').get(accountId, fingerprint);
      if (!current) return false;
      if (hooks?.beforeWrite) {
        const result: unknown = hooks.beforeWrite(this.db, this.dbPath);
        if (result && typeof (result as { then?: unknown }).then === 'function') {
          (result as PromiseLike<unknown>).then(undefined, () => undefined);
          throw new Error('Codex save hooks must be synchronous');
        }
        assertNotCompromised?.();
      }
      const updated = this.db.prepare(`UPDATE codex_slots SET pending_adopt = 0, archived_at = NULL, last_active_at = ?
        WHERE account_id = ? AND fingerprint = ?`).run(ts, accountId, fingerprint);
      if (updated.changes !== 1) return false;
      assertNotCompromised?.();
      this.db.prepare(`INSERT INTO active_login (provider, account_id, since, set_by) VALUES ('openai-codex', ?, ?, ?)
        ON CONFLICT(provider) DO UPDATE SET account_id = excluded.account_id, since = excluded.since, set_by = excluded.set_by`)
        .run(accountId, ts, setBy);
      if (hooks?.beforeCommit) {
        const result: unknown = hooks.beforeCommit(this.db, 'existing-mark');
        if (result && typeof (result as { then?: unknown }).then === 'function') {
          (result as PromiseLike<unknown>).then(undefined, () => undefined);
          throw new Error('Codex save hooks must be synchronous');
        }
        assertNotCompromised?.();
      }
      return true;
    });
  }

  /** Return the current Codex slot named by active_login, if there is one. */
  getCodexActiveLogin(): string | null {
    const row = this.db.prepare("SELECT account_id FROM active_login WHERE provider = 'openai-codex'").get() as { account_id: string | null } | undefined;
    return row?.account_id ?? null;
  }

  /** S56 drift adopts another known identity as the active Codex slot. */
  setCodexActiveLogin(accountId: string, ts: number = Date.now()): void {
    this.db.prepare(`INSERT INTO active_login (provider, account_id, since, set_by) VALUES ('openai-codex', ?, ?, 'adopt')
      ON CONFLICT(provider) DO UPDATE SET account_id = excluded.account_id, since = excluded.since, set_by = excluded.set_by`)
      .run(accountId, ts);
  }

  recordLineage(row: {
    ts?: number; provider: string; accountId: string; fromFp?: string | null; toFp: string; cause: string; by: string; evidence?: string | null;
  }): number {
    const result = this.db.prepare('INSERT INTO lineage_log (ts, provider, account_id, from_fp, to_fp, cause, by, evidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      row.ts ?? Date.now(), row.provider, row.accountId, row.fromFp ?? null, row.toFp, row.cause, row.by,
      row.evidence == null ? null : redactSecrets(row.evidence, []),
    );
    return Number(result.lastInsertRowid);
  }

  latestClaudeRefreshAt(accountId: string): number | null {
    const row = this.db.prepare(LATEST_CLAUDE_REFRESH_SQL).get(accountId) as { ts: number | null } | undefined;
    return row?.ts ?? null;
  }

  /** Read the immutable per-slot graph used by lineage-log.ts to prove successor order (S46). */
  listLineageTransitions(provider: string, accountId: string): LineageTransitionRow[] {
    return this.db.prepare(
      'SELECT from_fp, to_fp FROM lineage_log WHERE provider = ? AND account_id = ? ORDER BY id ASC',
    ).all(provider, accountId) as unknown as LineageTransitionRow[];
  }

  /** Return the slot's persisted `:prev` edge; unknown providers have no slot table. */
  getSlotLineage(provider: string, accountId: string): SlotLineageRow | null {
    const table = provider === 'anthropic'
      ? 'claude_slots'
      : provider === 'openai-codex'
        ? 'codex_slots'
        : null;
    if (!table) return null;
    const row = this.db.prepare(`SELECT fingerprint, prev_fingerprint FROM ${table} WHERE account_id = ?`).get(accountId);
    return (row as SlotLineageRow | undefined) ?? null;
  }

  // --- P11 pool-inventory additions (S61) ---------------------------------

  listAnthropicSlotLineages(): AnthropicSlotLineageRow[] {
    return this.db.prepare('SELECT account_id AS accountId, fingerprint FROM claude_slots ORDER BY account_id')
      .all() as unknown as AnthropicSlotLineageRow[];
  }

  /** Every Claude slot row, including dead and archived, for adoption matching. */
  listClaudeAdoptionSlots(): Array<{ accountId: string; email: string | null; dead: boolean; archivedAt: number | null }> {
    const rows = this.db.prepare(
      'SELECT account_id, email, dead, archived_at FROM claude_slots ORDER BY account_id',
    ).all() as Array<{ account_id: string; email: string | null; dead: number; archived_at: number | null }>;
    return rows.map((row) => ({
      accountId: row.account_id,
      email: row.email,
      dead: row.dead !== 0,
      archivedAt: row.archived_at,
    }));
  }

  /**
   * Return each active slot's connected lineage component.  The graph is
   * deliberately traversed by recorded edges rather than by hash ordering:
   * either end may be the persisted current or `:prev` value after adoption.
   */
  listAnthropicSlotLineageChains(): AnthropicSlotLineageChainRow[] {
    const slots = this.db.prepare(`SELECT account_id AS accountId, fingerprint, prev_fingerprint AS prevFingerprint
      FROM claude_slots WHERE archived_at IS NULL AND dead = 0 ORDER BY account_id`).all() as Array<{
      accountId: string; fingerprint: string | null; prevFingerprint: string | null;
    }>;
    const transitions = this.db.prepare(`SELECT account_id AS accountId, from_fp AS fromFp, to_fp AS toFp
      FROM lineage_log WHERE provider = 'anthropic' ORDER BY id`).all() as Array<{
      accountId: string; fromFp: string | null; toFp: string;
    }>;
    return slots.map((slot) => {
      const lineages = new Set<string>();
      if (slot.fingerprint) lineages.add(slot.fingerprint);
      if (slot.prevFingerprint) lineages.add(slot.prevFingerprint);
      let changed = true;
      while (changed) {
        changed = false;
        for (const edge of transitions) {
          if (edge.accountId !== slot.accountId) continue;
          if (edge.fromFp && lineages.has(edge.fromFp) && !lineages.has(edge.toFp)) {
            lineages.add(edge.toFp);
            changed = true;
          }
          if (edge.fromFp && lineages.has(edge.toFp) && !lineages.has(edge.fromFp)) {
            lineages.add(edge.fromFp);
            changed = true;
          }
        }
      }
      return { accountId: slot.accountId, lineages: [...lineages] };
    });
  }

  /** Return each active Codex slot's connected lineage component (S46/S61). */
  listCodexSlotLineageChains(): CodexSlotLineageChainRow[] {
    const slots = this.db.prepare(`SELECT account_id AS accountId, source, fingerprint, prev_fingerprint AS prevFingerprint
      FROM codex_slots WHERE archived_at IS NULL AND dead = 0 ORDER BY account_id`).all() as Array<{
      accountId: string; source: string | null; fingerprint: string | null; prevFingerprint: string | null;
    }>;
    const transitions = this.db.prepare(`SELECT account_id AS accountId, from_fp AS fromFp, to_fp AS toFp
      FROM lineage_log WHERE provider = 'openai-codex' ORDER BY id`).all() as Array<{
      accountId: string; fromFp: string | null; toFp: string;
    }>;
    return slots.map((slot) => {
      const lineages = new Set<string>();
      if (slot.fingerprint) lineages.add(slot.fingerprint);
      if (slot.prevFingerprint) lineages.add(slot.prevFingerprint);
      let changed = true;
      while (changed) {
        changed = false;
        for (const edge of transitions) {
          if (edge.accountId !== slot.accountId) continue;
          if (edge.fromFp && lineages.has(edge.fromFp) && !lineages.has(edge.toFp)) {
            lineages.add(edge.toFp);
            changed = true;
          }
          if (edge.fromFp && lineages.has(edge.toFp) && !lineages.has(edge.fromFp)) {
            lineages.add(edge.fromFp);
            changed = true;
          }
        }
      }
      return { accountId: slot.accountId, source: slot.source, lineages: [...lineages] };
    });
  }

  /** Replace one provider's observed export targets as a single write transaction. */
  replacePiExportTargets(provider: string, targets: PiExportTargetInput[]): void {
    this.runImmediate(() => {
      this.db.prepare('DELETE FROM pi_export_targets WHERE provider = ?').run(provider);
      const insert = this.db.prepare(`INSERT INTO pi_export_targets
        (provider, target, slot_account_id, lineage_fp, recorded_at, recorded_by) VALUES (?, ?, ?, ?, ?, ?)`);
      for (const target of targets) {
        if (target.provider !== provider) throw new Error('pi export target provider mismatch');
        insert.run(target.provider, target.target, target.slotAccountId, target.lineageFp, target.recordedAt, target.recordedBy ?? 'pool-inventory');
      }
    });
  }

  deletePiExportTargets(provider: string, recordedBy: PiExportTargetRecordedBy): number {
    return Number(this.db.prepare('DELETE FROM pi_export_targets WHERE provider = ? AND recorded_by = ?').run(provider, recordedBy).changes);
  }

  /**
   * Add an observed target set only when no provider rows exist. The caller's
   * lifecycle admission runs on this transaction's connection, so neither it
   * nor the empty-table check can race the durable insert.
   */
  recordPiExportTargetsIfEmpty(
    provider: string,
    targets: PiExportTargetInput[],
    admit: (db: DatabaseSync) => PiExportTargetRecordResult,
  ): PiExportTargetRecordResult {
    return this.runImmediate(() => {
      const admission = admit(this.db);
      if (!admission.ok) return admission;
      if (this.db.prepare('SELECT 1 FROM pi_export_targets WHERE provider = ? LIMIT 1').get(provider)) {
        return { ok: false, code: 'pi-export-targets-exist' };
      }
      const insert = this.db.prepare(`INSERT INTO pi_export_targets
        (provider, target, slot_account_id, lineage_fp, recorded_at, recorded_by) VALUES (?, ?, ?, ?, ?, ?)`);
      for (const target of targets) {
        if (target.provider !== provider) throw new Error('pi export target provider mismatch');
        insert.run(target.provider, target.target, target.slotAccountId, target.lineageFp, target.recordedAt, 'pool-inventory');
      }
      return { ok: true };
    });
  }

  /**
   * Classify and add observed targets under one immediate transaction. The
   * classifier may read store state, which is therefore protected from a slot
   * writer until either this insert commits or classification rolls back.
   */
  recordPiExportTargetsIfEmptyClassified<T extends PiExportInventoryClassified>(
    provider: string,
    classifyInTransaction: () => T,
    admit: (db: DatabaseSync) => PiExportTargetRecordResult,
  ): PiExportTargetClassifiedRecordResult<T> {
    return this.runImmediate(() => {
      const classified = classifyInTransaction();
      const admission = admit(this.db);
      if (!admission.ok) return { ok: false, code: admission.code };
      const hasExisting = Boolean(this.db.prepare('SELECT 1 FROM pi_export_targets WHERE provider = ? LIMIT 1').get(provider));
      if (!hasExisting && classified.targets.length > 0) {
        const insert = this.db.prepare(`INSERT INTO pi_export_targets
          (provider, target, slot_account_id, lineage_fp, recorded_at, recorded_by) VALUES (?, ?, ?, ?, ?, ?)`);
        for (const target of classified.targets) {
          if (target.provider !== provider) throw new Error('pi export target provider mismatch');
          insert.run(target.provider, target.target, target.slotAccountId, target.lineageFp, target.recordedAt, 'pool-inventory');
        }
      }
      this.db.prepare('DELETE FROM pi_export_inventory_members WHERE provider = ?').run(provider);
      this.db.prepare(`INSERT INTO pi_export_inventories (provider, recorded_at, complete) VALUES (?, ?, ?)
        ON CONFLICT(provider) DO UPDATE SET recorded_at = excluded.recorded_at, complete = excluded.complete`)
        .run(provider, classified.recordedAt, classified.complete ? 1 : 0);
      const insertMember = this.db.prepare(`INSERT INTO pi_export_inventory_members (provider, target, slot_account_id)
        VALUES (?, ?, ?)`);
      for (const member of classified.members) insertMember.run(provider, member.target, member.slotAccountId);
      return { ok: true, result: classified };
    });
  }

  listPiExportTargets(provider: string): PiExportTargetRow[] {
    return this.db.prepare(`SELECT provider, target, slot_account_id AS slotAccountId,
      lineage_fp AS lineageFp, recorded_at AS recordedAt, recorded_by AS recordedBy FROM pi_export_targets
      WHERE provider = ? ORDER BY target`).all(provider) as unknown as PiExportTargetRow[];
  }

  recordRelogin(row: { ts?: number; provider: string; accountId?: string | null; kind: string; detail?: string | null; evidence?: string | null; userDeniedAt?: number | null }): number {
    const detail = row.detail ?? null;
    const evidence = row.evidence ?? null;
    assertStoredReloginFields(detail, evidence);
    const result = this.db.prepare(`INSERT INTO relogin_events (ts, provider, account_id, kind, detail, evidence, user_denied_at) VALUES (${ROW_FLOOR_TS_SQL}, ?, ?, ?, ?, ?, ?)`).run(
      row.ts ?? Date.now(), row.provider, row.accountId ?? null, row.kind,
      detail, evidence, row.userDeniedAt ?? null,
    );
    return Number(result.lastInsertRowid);
  }

  getPinOverride(session: string, now: number = Date.now()): OverrideRow | null {
    const row = this.db
      .prepare(
        `SELECT kind, account_id, session, until FROM overrides
         WHERE kind = 'pin' AND session = ? AND (until IS NULL OR until > ?)
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(session, now) as OverrideRow | undefined;
    return row ?? null;
  }

  listActiveOverrides(now: number = Date.now()): OverrideRow[] {
    return this.db
      .prepare(
        `SELECT kind, account_id, session, until FROM overrides
         WHERE until IS NULL OR until > ?
         ORDER BY kind, account_id, session`,
      )
      .all(now) as unknown as OverrideRow[];
  }

  upsertOverride(row: {
    kind: string;
    accountId: string;
    session?: string | null;
    until: number | null;
  }): OverrideRow {
    const session = row.session ?? null;
    this.runImmediate(() => {
      if (row.kind === 'pin') {
        this.db
          .prepare(`DELETE FROM overrides WHERE kind = 'pin' AND session = ?`)
          .run(session);
      } else {
        this.db
          .prepare(
            `DELETE FROM overrides WHERE kind = ? AND account_id = ? AND (session IS NULL OR session = ?)`,
          )
          .run(row.kind, row.accountId, session);
      }
      this.db
        .prepare(
          `INSERT INTO overrides (kind, account_id, session, until) VALUES (?, ?, ?, ?)`,
        )
        .run(row.kind, row.accountId, session, row.until);
    });
    return {
      kind: row.kind,
      account_id: row.accountId,
      session,
      until: row.until,
    };
  }

  clearOverrides(opts: {
    session?: string;
    accountId?: string;
    all?: boolean;
    now?: number;
  }): number {
    return this.runImmediate(() => {
      if (opts.all) {
        const result = this.db.prepare('DELETE FROM overrides').run();
        return Number(result.changes);
      }
      if (opts.session) {
        const result = this.db
          .prepare('DELETE FROM overrides WHERE session = ?')
          .run(opts.session);
        return Number(result.changes);
      }
      if (opts.accountId) {
        const result = this.db
          .prepare('DELETE FROM overrides WHERE account_id = ?')
          .run(opts.accountId);
        return Number(result.changes);
      }
      return 0;
    });
  }

  /**
   * Atomically increment a per-provider round-robin index modulo `count`.
   * Uses BEGIN IMMEDIATE so concurrent resolvers cannot observe the same slot.
   */
  nextRoundRobinIndex(key: string, count: number): number {
    if (count <= 0) return 0;
    return this.runImmediate(() => {
      const raw = this.getConfig(key);
      const last = raw != null && /^-?\d+$/.test(raw) ? Number(raw) : -1;
      const next = (last + 1) % count;
      this.setConfig(key, String(next));
      return next;
    });
  }
}

export function newestFetchedAt(buckets: Record<string, BucketReading>): number | null {
  let max: number | null = null;
  for (const reading of Object.values(buckets)) {
    if (reading.fetchedAt != null && (max === null || reading.fetchedAt > max)) {
      max = reading.fetchedAt;
    }
  }
  return max;
}

/** NULL-safe fresh(row) predicate from spec §4.3.3 v6. */
export function isFresh(rowFetchedAt: number | null, seen: number | null): boolean {
  return seen === null ? rowFetchedAt !== null : rowFetchedAt !== null && rowFetchedAt > seen;
}

let defaultStore: Store | null = null;

export function getStore(): Store {
  if (!defaultStore) defaultStore = new Store(DEFAULT_DB_PATH);
  return defaultStore;
}

export function openStore(dbPath: string): Store {
  return new Store(dbPath);
}

/** Test-only: replace the process-wide default store. */
export function setStoreForTests(store: Store | null): void {
  defaultStore = store;
}

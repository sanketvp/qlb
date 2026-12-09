import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config';
import {
  configuredMatchObserved, isPiCodexReadingStale, parsePiCodexObservation, slotIdPrefix,
  PI_CODEX_EXPECTED_ACCOUNT_KEY, PI_CODEX_OBSERVATION_KEY,
  type ConfiguredMatch, type PiCodexReading, type PiCodexStatus,
} from './pi-codex-observation';
import { newerSchemaMessage, readUserVersion, SCHEMA_VERSION } from './schema-version';
import {
  currentProviderObservation,
  failedProviderAttemptAfterReadings,
  isProviderAuthoritativeReading,
  STALE_OK_S,
} from './usage-freshness';
import type { BucketReading } from './types';

const CACHE_EXPORT_BUSY_TIMEOUT_MS = 150;

type SnapshotRow = {
  account_id: string;
  provider: string;
  label: string;
  bucket: string;
  used_pct: number | null;
  used: number | null;
  limit_val: number | null;
  remaining: number | null;
  reset_at: number | null;
  fetched_at: number;
  source: 'provider-poll' | 'provider-headers' | 'poll' | 'headers' | 'plugin' | 'external-cache' | 'error';
  confidence: 'authoritative' | 'advisory' | 'stale' | 'unknown';
  status: string;
};

type UsagePollRow = {
  provider: string;
  account_id: string;
  last_attempt_at: number | null;
  last_status: string | null;
};

export type CacheExportReading = {
  accountId: string;
  provider: string;
  label: string;
  bucket: string;
  usedPct: number | null;
  used: number | null;
  limit: number | null;
  remaining: number | null;
  resetAt: number | null;
  fetchedAt: number;
  source: 'provider-poll' | 'provider-headers' | 'poll' | 'headers' | 'plugin' | 'external-cache' | 'error';
  confidence: 'authoritative' | 'advisory' | 'stale' | 'unknown';
  status: string;
  stale: boolean;
  /** Per-reading provenance only; this export never performs selection. */
  routingAuthority: 'fresh-provider' | 'display-only';
};

export type CacheExportSurfaceMember = {
  target: string;
  accountId: string | null;
  readings: CacheExportReading[];
};

export type CacheExportSurface = {
  id: 'anthropic-pi-pool';
  source: 'pool-inventory';
  recordedAt: number;
  complete: boolean;
  members: CacheExportSurfaceMember[];
};

/** Pi's Codex login as of its last `qlb codex pi-status --probe` (SAN-210). Account ids are prefixes only. */
export type CacheExportPiCodex = {
  /** `none` before the first probe; `unknown` when the stored row cannot be read. */
  status: PiCodexStatus | 'none' | 'unknown';
  slotIdPrefix: string | null;
  managedSlot: boolean | null;
  observedAtMs: number | null;
  nextEligibleAtMs: number | null;
  expectedSlotIdPrefix: string | null;
  /** The expected account against the last observation's account, not against Pi's live login. */
  configuredMatch: ConfiguredMatch;
  lastOk: {
    slotIdPrefix: string;
    fetchedAtMs: number;
    readings: PiCodexReading[];
    stale: boolean;
    routingAuthority: 'display-only';
  } | null;
};

export type CacheExport = {
  exportedAt: number;
  readings: CacheExportReading[];
  surfaces: CacheExportSurface[];
  piCodex?: CacheExportPiCodex;
};

function exportDbPath(): string {
  return config.dbPath;
}

function parseArgs(args: string[]): boolean {
  return args.length === 2 && args.includes('--cache-only') && args.includes('--json');
}

function accountKey(provider: string, accountId: string): string {
  return `${provider}\u0000${accountId}`;
}

function readingFromRow(row: SnapshotRow): BucketReading {
  return {
    usedPct: row.used_pct,
    source: row.source,
    confidence: row.confidence,
    fetchedAt: row.fetched_at,
  };
}

function piCodexBlock(db: DatabaseSync, now: number): CacheExportPiCodex {
  const read = db.prepare('SELECT value FROM config WHERE key = ?');
  const value = (key: string) => (read.get(key) as { value: string | null } | undefined)?.value ?? null;
  const expected = value(PI_CODEX_EXPECTED_ACCOUNT_KEY);
  const observation = parsePiCodexObservation(value(PI_CODEX_OBSERVATION_KEY));
  const observed = observation !== null && 'v' in observation ? observation : null;
  const lastOk = observed?.lastOk ?? null;
  return {
    status: observation?.status ?? 'none',
    slotIdPrefix: observed?.slotId == null ? null : slotIdPrefix(observed.slotId),
    managedSlot: observed?.managedSlot ?? null,
    observedAtMs: observed?.observedAtMs ?? null,
    nextEligibleAtMs: observed?.nextEligibleAtMs ?? null,
    expectedSlotIdPrefix: expected === null ? null : slotIdPrefix(expected),
    configuredMatch: configuredMatchObserved(expected, observation),
    lastOk: lastOk === null ? null : {
      slotIdPrefix: slotIdPrefix(lastOk.slotId),
      fetchedAtMs: lastOk.fetchedAtMs,
      readings: lastOk.readings,
      stale: isPiCodexReadingStale(lastOk.fetchedAtMs, now),
      routingAuthority: 'display-only',
    },
  };
}

/**
 * Reads the last persisted readings without importing the normal CLI application
 * graph, adapters, credential stores, or network clients. The SQLite connection
 * is read-only and is closed before returning.
 */
export function cacheOnlyExport(now = Date.now(), dbPath = exportDbPath()): CacheExport {
  if (!existsSync(dbPath)) return { exportedAt: now, readings: [], surfaces: [] };

  const db = new DatabaseSync(dbPath, { readOnly: true });
  let reading = false;
  try {
    db.exec(`PRAGMA busy_timeout = ${CACHE_EXPORT_BUSY_TIMEOUT_MS}`);
    db.exec('BEGIN');
    reading = true;
    const version = readUserVersion(db);
    if (version > SCHEMA_VERSION) {
      throw new Error(`qlb export: ${newerSchemaMessage(version)}`);
    }
    const rows = db.prepare(`
      SELECT s.account_id, a.provider, a.label, a.status, s.bucket, s.used_pct, s.used,
             s.limit_val, s.remaining, s.reset_at, s.fetched_at, s.source, s.confidence
      FROM snapshots AS s
      JOIN accounts AS a ON a.id = s.account_id
      ORDER BY a.provider, a.id, s.bucket
    `).all() as SnapshotRow[];
    const hasUsagePolls = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'usage_polls'").get());
    const hasPollProvider = hasUsagePolls && (db.prepare('PRAGMA table_info(usage_polls)').all() as Array<{ name: string }>)
      .some((column) => column.name === 'provider');
    const pollRows = !hasUsagePolls
      ? []
      : hasPollProvider
        ? db.prepare('SELECT provider, account_id, last_attempt_at, last_status FROM usage_polls').all() as UsagePollRow[]
        : db.prepare(`SELECT a.provider, p.account_id, p.last_attempt_at, p.last_status
            FROM usage_polls AS p JOIN accounts AS a ON a.id = p.account_id`).all() as UsagePollRow[];
    const polls = new Map(pollRows.map((poll) => [accountKey(poll.provider, poll.account_id), {
      lastAttemptAt: poll.last_attempt_at,
      lastStatus: poll.last_status,
    }]));
    const bucketsByAccount = new Map<string, Record<string, BucketReading>>();
    for (const row of rows) {
      const key = accountKey(row.provider, row.account_id);
      const buckets = bucketsByAccount.get(key) ?? {};
      buckets[row.bucket] = readingFromRow(row);
      bucketsByAccount.set(key, buckets);
    }
    const observedByAccount = new Map([...bucketsByAccount].map(([key, buckets]) => [key, currentProviderObservation(buckets)]));
    const readings: CacheExportReading[] = rows.map((row) => {
      const stale = now - row.fetched_at > STALE_OK_S * 1000;
      const key = accountKey(row.provider, row.account_id);
      const observed = observedByAccount.get(key) ?? {};
      const failed = failedProviderAttemptAfterReadings(observed, polls.get(key));
      return {
        accountId: row.account_id,
        provider: row.provider,
        label: row.label,
        bucket: row.bucket,
        usedPct: row.used_pct,
        used: row.used,
        limit: row.limit_val,
        remaining: row.remaining,
        resetAt: row.reset_at,
        fetchedAt: row.fetched_at,
        source: row.source,
        confidence: row.confidence,
        status: row.status,
        stale,
        routingAuthority: !failed && observed[row.bucket] !== undefined
          && isProviderAuthoritativeReading(observed[row.bucket], now)
          ? 'fresh-provider'
          : 'display-only',
      };
    });
    const hasInventory = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pi_export_inventories'").get());
    const hasMembers = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pi_export_inventory_members'").get());
    const inventory = hasInventory && hasMembers
      ? db.prepare(`SELECT recorded_at, complete FROM pi_export_inventories WHERE provider = 'anthropic'`).get() as
        | { recorded_at: number; complete: number }
        | undefined
      : undefined;
    const inventoryMembers = inventory
      ? db.prepare(`SELECT target, slot_account_id FROM pi_export_inventory_members
          WHERE provider = 'anthropic' ORDER BY target`).all() as Array<{ target: string; slot_account_id: string | null }>
      : [];
    const complete = inventory !== undefined && inventory.complete !== 0;
    const hasLifecycle = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lifecycle'").get());
    const lifecycle = hasLifecycle
      ? db.prepare("SELECT state, began_at FROM lifecycle WHERE state <> 'closed' ORDER BY id DESC LIMIT 1").get() as { state: string; began_at: number } | undefined
      : undefined;
    const servingPool = (lifecycle?.state === 'cutting-over' || lifecycle?.state === 'cutover' || lifecycle?.state === 'retired')
      && inventory !== undefined
      && inventory.recorded_at >= lifecycle.began_at;
    const surfaces: CacheExportSurface[] = servingPool && inventory ? [{
      id: 'anthropic-pi-pool',
      source: 'pool-inventory',
      recordedAt: inventory.recorded_at,
      complete,
      members: inventoryMembers.map((member) => ({
        target: member.target,
        accountId: member.slot_account_id,
        readings: member.slot_account_id === null ? [] : readings.filter((reading) =>
          reading.provider === 'anthropic' && reading.accountId === member.slot_account_id),
      })),
    }] : [];
    const hasConfig = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'config'").get());
    const piCodex = hasConfig ? piCodexBlock(db, now) : undefined;
    db.exec('COMMIT');
    reading = false;
    return { exportedAt: now, readings, surfaces, ...(piCodex === undefined ? {} : { piCodex }) };
  } finally {
    if (reading) db.exec('ROLLBACK');
    db.close();
  }
}

export function runCacheOnlyExport(args: string[]): number {
  if (!parseArgs(args)) {
    console.error('Usage: qlb export --cache-only --json');
    return 1;
  }
  try {
    console.log(JSON.stringify(cacheOnlyExport()));
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : `qlb export: ${String(err)}`);
    return 1;
  }
}

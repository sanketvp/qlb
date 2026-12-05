// Read-only Anthropic usage projection shared by auto, status, and doctor.

import { DatabaseSync } from 'node:sqlite';
import { CLAUDE_LOGIN_EXPIRED_KEY, CLAUDE_RELOGIN_STEP, type ExpiredClaudeLogin } from './claude-login-expiry';
import { redactSecrets } from './redact';
import { currentProviderObservation, failedProviderAttemptAfterReadings, PROVIDER_READING_MAX_AGE_MS } from './routing-authority';
import type { AccountSnapshot, BucketReading, Confidence } from './types';
import { STALE_OK_S } from './usage-freshness';
export { STALE_OK_S };
export const TRUST_MAX_AGE_S = 3600;
export const RATE_LIMIT_TRUST_MAX_AGE_S = 7200;
const QLB_USAGE_PHASES = new Set(['cutting-over', 'cutover', 'retired']);
const HARD_SENTINEL_STATUSES = new Set(['token-expired', 'foreign-credential', 'live-unattributed', 'keychain-unavailable', 'no-credentials', 'relogin-needed']);

/** The read-only slot fields required to render persisted Anthropic usage. */
export interface AnthropicUsageSlot {
  accountId: string;
  email?: string | null;
  threshold?: number | null;
  dead?: boolean;
  archivedAt?: number | null;
  /** Set when `qlb auto` last excluded this slot's current credential for a passed login date. */
  loginExpiredAt?: string;
}

export interface AnthropicStatusSnapshot extends AccountSnapshot {
  threshold?: number;
}

/** The read-only poll fields required to decide whether a retained reading is usable. */
export interface AnthropicUsagePollRow {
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

/** QLB owns Anthropic usage only while its Claude cutover is active or retired. */
export function qlbOwnsAnthropicUsage(phase: string): boolean {
  return QLB_USAGE_PHASES.has(phase);
}

export function decisionTrusts(
  row: AnthropicUsagePollRow | undefined,
  fetchedAt: number,
  snapshotResetAt: number | undefined,
  nowS: number,
): boolean {
  const ageS = nowS - fetchedAt / 1000;
  if (HARD_SENTINEL_STATUSES.has(row?.lastStatus ?? '')) return ageS <= 180;
  if (row?.lastStatus === 'http-429') {
    if (snapshotResetAt !== undefined && nowS * 1000 > snapshotResetAt) return false;
    if (ageS <= STALE_OK_S) return true;
    return ageS <= RATE_LIMIT_TRUST_MAX_AGE_S;
  }
  if (ageS <= STALE_OK_S) return true;
  if (!row || ageS > TRUST_MAX_AGE_S) return false;
  return row.consecutiveFailures > 0
    || (row.nextDueAt !== null && row.nextDueAt !== undefined && nowS < row.nextDueAt)
    || (row.heldUntil !== null && row.heldUntil !== undefined && nowS < row.heldUntil);
}

function newestFetchedAt(
  snapshot: Record<string, BucketReading>,
  include: (label: string) => boolean,
): number | undefined {
  return Object.entries(snapshot).reduce<number | undefined>((newest, [label, reading]) =>
    (reading.source !== 'poll' && reading.source !== 'provider-poll') || !include(label) ? newest : newest === undefined ? reading.fetchedAt : Math.max(newest, reading.fetchedAt), undefined);
}

function earliestResetAt(
  snapshot: Record<string, BucketReading>,
  include: (label: string) => boolean,
  newest: number | undefined,
): number | undefined {
  return Object.entries(snapshot).reduce<number | undefined>((earliest, [label, reading]) =>
    (reading.source !== 'poll' && reading.source !== 'provider-poll') || !include(label) || reading.fetchedAt !== newest || reading.resetAt === undefined
      ? earliest
      : earliest === undefined ? reading.resetAt : Math.min(earliest, reading.resetAt), undefined);
}

/** Confidence for a retained reading; `unknown` means it must not be served. */
export function anthropicUsageConfidence(
  row: AnthropicUsagePollRow | undefined,
  reading: BucketReading,
  snapshotResetAt: number | undefined,
  nowS: number,
): Confidence {
  if (reading.resetAt !== undefined && nowS * 1000 > reading.resetAt) return 'unknown';
  const trusted = decisionTrusts(row, reading.fetchedAt, snapshotResetAt, nowS);
  const ageS = nowS - reading.fetchedAt / 1000;
  const providerDirect = reading.source === 'provider-poll' || reading.source === 'provider-headers';
  if (providerDirect && ageS * 1000 > PROVIDER_READING_MAX_AGE_MS) {
    if (HARD_SENTINEL_STATUSES.has(row?.lastStatus ?? '') || row?.lastStatus === 'http-429') {
      return trusted ? 'stale' : 'unknown';
    }
    return ageS <= TRUST_MAX_AGE_S ? 'stale' : 'unknown';
  }
  if (!trusted) return 'unknown';
  return ageS <= STALE_OK_S ? 'authoritative' : 'stale';
}

/**
 * Projects usable store readings without doing I/O. The optional predicate lets
 * auto restrict model-scoped windows while status keeps every recorded window.
 */
export function projectAnthropicUsageReadings(
  snapshot: Record<string, BucketReading>,
  row: AnthropicUsagePollRow | undefined,
  nowS: number,
  include: (label: string) => boolean = () => true,
): Record<string, BucketReading> {
  const newest = newestFetchedAt(snapshot, include);
  const snapshotResetAt = earliestResetAt(snapshot, include, newest);
  return Object.fromEntries(Object.entries(snapshot).flatMap(([label, reading]) => {
    if ((reading.source !== 'poll' && reading.source !== 'provider-poll') || !include(label)) return [];
    const confidence = anthropicUsageConfidence(row, reading, snapshotResetAt, nowS);
    return confidence === 'unknown' ? [] : [[label, { ...reading, confidence }]];
  }));
}

export interface AnthropicUsageStoreReader {
  listUsagePolls(provider: string): Record<string, AnthropicUsagePollRow>;
  getAllSnapshots(accountId: string): Record<string, BucketReading>;
}

export interface AnthropicStoreSnapshots {
  hasPolls: boolean;
  snapshots: AnthropicStatusSnapshot[];
}

function isoSeconds(value: number | null | undefined): string | null {
  if (value == null || !Number.isFinite(value)) return null;
  try {
    return new Date(value * 1000).toISOString();
  } catch {
    return null;
  }
}

function unavailableUsageFields(
  row: AnthropicUsagePollRow | undefined,
  nowS: number,
): Pick<AnthropicStatusSnapshot, 'usageError' | 'usageRetryAt'> {
  if (!row) return {};
  const usageError = row.lastStatus && row.lastStatus !== 'ok' && row.lastStatus !== 'codex-won'
    ? redactSecrets(row.lastStatus, [])
    : undefined;
  const usageRetryAt = row.backoffUntil != null && row.backoffUntil > nowS
    ? isoSeconds(row.backoffUntil) ?? undefined
    : undefined;
  return {
    ...(usageError === undefined ? {} : { usageError }),
    ...(usageRetryAt === undefined ? {} : { usageRetryAt }),
  };
}

function statusSnapshot(
  slot: AnthropicUsageSlot,
  snapshot: AccountSnapshot,
  row: AnthropicUsagePollRow | undefined,
  nowS: number,
): AnthropicStatusSnapshot {
  const usageUnavailable = snapshot.error === 'unavailable';
  return {
    ...snapshot,
    ...(slot.threshold == null || !Number.isFinite(slot.threshold) ? {} : { threshold: slot.threshold }),
    ...(usageUnavailable ? unavailableUsageFields(row, nowS) : {}),
  };
}

function freshNoFiveHourLimit(
  stored: Record<string, BucketReading>,
  row: AnthropicUsagePollRow | undefined,
  nowS: number,
): boolean {
  if (stored['5h'] !== undefined || row?.lastStatus !== 'ok' || row.lastFetchAt == null) return false;
  const ageS = nowS - row.lastFetchAt;
  return ageS >= 0 && ageS <= STALE_OK_S;
}

function hasPollsForLiveSlots(
  slots: readonly AnthropicUsageSlot[],
  polls: Record<string, AnthropicUsagePollRow>,
): boolean {
  return slots.some((slot) => slot.archivedAt == null && polls[slot.accountId] !== undefined);
}

/** Read-only status projection of QLB-owned slots and stored poll results. */
export function anthropicStoreSnapshots(
  slots: readonly AnthropicUsageSlot[],
  store: AnthropicUsageStoreReader,
  nowS: number,
): AnthropicStoreSnapshots {
  const liveSlots = slots.filter((slot) => slot.archivedAt == null);
  const polls = store.listUsagePolls('anthropic');
  const hasPolls = hasPollsForLiveSlots(slots, polls);
  if (liveSlots.length === 0) {
    return {
      hasPolls,
      snapshots: [{
        accountId: 'anthropic', provider: 'anthropic', label: 'Claude (Anthropic)', buckets: {}, error: 'unavailable',
      }],
    };
  }
  return {
    hasPolls,
    snapshots: liveSlots.map((slot) => {
      const label = slot.email ?? slot.accountId;
      const row = polls[slot.accountId];
      if (slot.dead) {
        return statusSnapshot(
          slot,
          { accountId: slot.accountId, provider: 'anthropic', label, buckets: {}, error: 'token_dead' },
          row,
          nowS,
        );
      }
      if (slot.loginExpiredAt !== undefined) {
        const error = `login expired ${slot.loginExpiredAt}; ${CLAUDE_RELOGIN_STEP} ${slot.accountId}`;
        return statusSnapshot(slot, { accountId: slot.accountId, provider: 'anthropic', label, buckets: {}, error }, row, nowS);
      }
      const stored = store.getAllSnapshots(slot.accountId);
      const observed = currentProviderObservation(stored);
      const buckets = projectAnthropicUsageReadings(observed, row, nowS);
      const noFiveHourLimit = freshNoFiveHourLimit(stored, row, nowS);
      return statusSnapshot(
        slot,
        Object.keys(buckets).length > 0 || noFiveHourLimit
          ? {
            accountId: slot.accountId, provider: 'anthropic', label, buckets,
            ...(failedProviderAttemptAfterReadings(observed, row) ? { failed: true } : {}),
            ...(noFiveHourLimit ? { noFiveHourLimit: true as const } : {}),
          }
          : { accountId: slot.accountId, provider: 'anthropic', label, buckets: {}, error: 'unavailable' },
        row,
        nowS,
      );
    }),
  };
}

/** Whether any persisted Anthropic poll has a currently usable reading. */
function hasFreshAnthropicUsagePoll(
  slots: readonly AnthropicUsageSlot[],
  store: AnthropicUsageStoreReader,
  nowS: number,
): boolean {
  const polls = store.listUsagePolls('anthropic');
  return slots.filter((slot) => slot.archivedAt == null).some((slot) => {
    const row = polls[slot.accountId];
    if (row === undefined) return false;
    const snapshot = store.getAllSnapshots(slot.accountId);
    if (freshNoFiveHourLimit(snapshot, row, nowS)) return true;
    const newest = newestFetchedAt(snapshot, () => true);
    const snapshotResetAt = earliestResetAt(snapshot, () => true, newest);
    return Object.values(projectAnthropicUsageReadings(snapshot, row, nowS))
      .some((reading) => decisionTrusts(row, reading.fetchedAt, snapshotResetAt, nowS));
  });
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' ? value : null;
}

/** The excluded logins `qlb auto` recorded; malformed entries are ignored. */
function expiredLogins(db: DatabaseSync): Map<string, ExpiredClaudeLogin> {
  const raw = (db.prepare('SELECT value FROM config WHERE key = ?').get(CLAUDE_LOGIN_EXPIRED_KEY) as { value?: unknown } | undefined)?.value;
  const entries = new Map<string, ExpiredClaudeLogin>();
  if (typeof raw !== 'string' || raw === '') return entries;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return entries; }
  if (!Array.isArray(parsed)) return entries;
  for (const item of parsed as Array<Record<string, unknown>>) {
    if (typeof item?.accountId !== 'string' || typeof item.expiresAt !== 'string') continue;
    if (item.fingerprint !== null && typeof item.fingerprint !== 'string') continue;
    entries.set(item.accountId, { accountId: item.accountId, fingerprint: item.fingerprint, expiresAt: item.expiresAt });
  }
  return entries;
}

function loginExpiredAt(entries: Map<string, ExpiredClaudeLogin>, accountId: string, fingerprint: string | null): { loginExpiredAt?: string } {
  const entry = entries.get(accountId);
  return entry !== undefined && entry.fingerprint === fingerprint ? { loginExpiredAt: entry.expiresAt } : {};
}

function readOnlyStoreData(dbPath: string): {
  slots: AnthropicUsageSlot[];
  polls: Record<string, AnthropicUsagePollRow>;
  snapshots: Map<string, Record<string, BucketReading>>;
} | null {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('BEGIN');
    const pollRows = db.prepare(`SELECT account_id, last_fetch_at, last_attempt_at, next_due_at,
      poll_interval_s, last_status, consecutive_failures, backoff_until, last_429_at, held_until
      FROM usage_polls WHERE provider = 'anthropic'`).all() as Array<Record<string, unknown>>;
    const polls: Record<string, AnthropicUsagePollRow> = {};
    for (const row of pollRows) {
      const accountId = String(row.account_id);
      polls[accountId] = {
        accountId,
        lastFetchAt: numberOrNull(row.last_fetch_at), lastAttemptAt: numberOrNull(row.last_attempt_at),
        nextDueAt: numberOrNull(row.next_due_at), pollIntervalS: numberOrNull(row.poll_interval_s),
        lastStatus: typeof row.last_status === 'string' ? row.last_status : null,
        consecutiveFailures: typeof row.consecutive_failures === 'number' ? row.consecutive_failures : 0,
        backoffUntil: numberOrNull(row.backoff_until), last429At: numberOrNull(row.last_429_at), heldUntil: numberOrNull(row.held_until),
      };
    }
    const slots = db.prepare(`SELECT account_id, email, threshold, dead, archived_at, fingerprint
      FROM claude_slots`).all() as Array<Record<string, unknown>>;
    const loginExpired = expiredLogins(db);
    const snapshots = new Map<string, Record<string, BucketReading>>();
    const snapshotRows = db.prepare(`SELECT account_id, bucket, used_pct, used, limit_val, remaining,
      reset_at, fetched_at, source, confidence FROM snapshots`).all() as Array<Record<string, unknown>>;
    for (const row of snapshotRows) {
      const accountId = String(row.account_id);
      const reading: BucketReading = {
        usedPct: numberOrNull(row.used_pct),
        source: (typeof row.source === 'string' ? row.source : 'poll') as BucketReading['source'],
        confidence: (typeof row.confidence === 'string' ? row.confidence : 'unknown') as Confidence,
        fetchedAt: numberOrNull(row.fetched_at) ?? 0,
      };
      if (typeof row.used === 'number') reading.used = row.used;
      if (typeof row.limit_val === 'number') reading.limit = row.limit_val;
      if (typeof row.remaining === 'number') reading.remaining = row.remaining;
      if (typeof row.reset_at === 'number') reading.resetAt = row.reset_at;
      const accountSnapshots = snapshots.get(accountId) ?? {};
      accountSnapshots[String(row.bucket)] = reading;
      snapshots.set(accountId, accountSnapshots);
    }
    db.exec('COMMIT');
    return {
      slots: slots.map((row) => ({
        accountId: String(row.account_id),
        email: typeof row.email === 'string' ? row.email : null,
        threshold: numberOrNull(row.threshold),
        dead: Number(row.dead) !== 0,
        archivedAt: numberOrNull(row.archived_at),
        ...loginExpiredAt(loginExpired, String(row.account_id), typeof row.fingerprint === 'string' ? row.fingerprint : null),
      })),
      polls,
      snapshots,
    };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** Reads the status projection through a read-only SQLite handle; it never migrates or scrubs. */
export function readAnthropicStoreSnapshots(
  dbPath: string,
  nowS: number,
): AnthropicStoreSnapshots | null {
  const data = readOnlyStoreData(dbPath);
  if (!data) return null;
  return anthropicStoreSnapshots(data.slots, {
    listUsagePolls: () => data.polls,
    getAllSnapshots: (accountId) => data.snapshots.get(accountId) ?? {},
  }, nowS);
}

/** Reads persisted poll freshness through a SQLite read-only handle. */
export function readAnthropicUsagePollFreshness(
  dbPath: string,
  nowS: number,
): { hasPolls: boolean; fresh: boolean } | null {
  const data = readOnlyStoreData(dbPath);
  if (!data) return null;
  const hasPolls = hasPollsForLiveSlots(data.slots, data.polls);
  return {
    hasPolls,
    fresh: hasFreshAnthropicUsagePoll(data.slots, {
      listUsagePolls: () => data.polls,
      getAllSnapshots: (accountId) => data.snapshots.get(accountId) ?? {},
    }, nowS),
  };
}

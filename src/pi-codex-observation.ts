import { PROVIDER_READING_MAX_AGE_MS } from './usage-freshness';

export const PI_CODEX_OBSERVATION_KEY = 'pi.codex.observation';
export const PI_CODEX_EXPECTED_ACCOUNT_KEY = 'pi.codex.expectedAccount';

const STATUSES = [
  'ok', 'rejected', 'http-429', 'usage-unknown', 'discarded-account-changed',
  'deferred-spacing', 'deferred-retry-after', 'deferred-cli-backoff', 'pi-login-expired',
  'unattributed', 'no-pi-login', 'pi-auth-unreadable', 'qlb-placeholder',
] as const;
export type PiCodexStatus = (typeof STATUSES)[number];

export type PiCodexReading = { usedPct: number; resetAtMs?: number; windowMin?: number; source: 'provider-poll'; confidence: 'authoritative' };
export type PiCodexLastOk = { slotId: string; fetchedAtMs: number; readings: PiCodexReading[] };

/** The `pi.codex.observation` row (plan §3.3). Every timestamp is epoch ms. */
export interface PiCodexObservation {
  v: 1;
  slotId: string | null;
  managedSlot: boolean;
  status: PiCodexStatus;
  observedAtMs: number;
  lastAttemptAtMs: number | null;
  retryAfterUntilMs: number | null;
  nextEligibleAtMs: number | null;
  lastOk: PiCodexLastOk | null;
}

export type ParsedPiCodexObservation = PiCodexObservation | { status: 'unknown' };
export type ConfiguredMatch = 'unset' | 'unknown' | 'match' | 'mismatch';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isMs = (value: unknown): value is number => Number.isSafeInteger(value);
const isMsOrNull = (value: unknown): boolean => value === null || isMs(value);
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function isReading(value: unknown): value is PiCodexReading {
  return isObject(value) && isFiniteNumber(value.usedPct)
    && (value.resetAtMs === undefined || isMs(value.resetAtMs))
    && (value.windowMin === undefined || isFiniteNumber(value.windowMin))
    && value.source === 'provider-poll' && value.confidence === 'authoritative';
}

function isLastOk(value: unknown): value is PiCodexLastOk | null {
  return value === null || (isObject(value) && typeof value.slotId === 'string' && isMs(value.fetchedAtMs)
    && Array.isArray(value.readings) && value.readings.every(isReading));
}

/** Null when there is no row; a malformed row degrades to `{ status: 'unknown' }`. */
export function parsePiCodexObservation(text: string | null): ParsedPiCodexObservation | null {
  if (text === null) return null;
  let row: unknown;
  try {
    row = JSON.parse(text);
  } catch {
    return { status: 'unknown' };
  }
  if (!isObject(row) || row.v !== 1 || !(row.slotId === null || typeof row.slotId === 'string')
    || typeof row.managedSlot !== 'boolean' || !STATUSES.includes(row.status as PiCodexStatus)
    || !isMs(row.observedAtMs) || !isMsOrNull(row.lastAttemptAtMs) || !isMsOrNull(row.retryAfterUntilMs)
    || !isMsOrNull(row.nextEligibleAtMs) || !isLastOk(row.lastOk)) return { status: 'unknown' };
  const { v, slotId, managedSlot, status, observedAtMs, lastAttemptAtMs, retryAfterUntilMs, nextEligibleAtMs, lastOk } = row as unknown as PiCodexObservation;
  return { v, slotId, managedSlot, status, observedAtMs, lastAttemptAtMs, retryAfterUntilMs, nextEligibleAtMs, lastOk };
}

function compare(expected: string | null, slotId: string | null): ConfiguredMatch {
  if (expected === null) return 'unset';
  if (slotId === null) return 'unknown';
  return expected === slotId ? 'match' : 'mismatch';
}

/** For `qlb codex pi-status` only: the expected account against the slot derived from Pi auth in this run. */
export function configuredMatchLive(expected: string | null, liveSlotId: string | null): ConfiguredMatch {
  return compare(expected, liveSlotId);
}

/** For the export only: the expected account against the last observation, as of that observation. */
export function configuredMatchObserved(expected: string | null, observation: ParsedPiCodexObservation | null): ConfiguredMatch {
  return compare(expected, observation !== null && 'slotId' in observation ? observation.slotId : null);
}

export type PiCodexGateState = Pick<PiCodexObservation, 'lastAttemptAtMs' | 'retryAfterUntilMs'>;
export interface PiCodexGateInput {
  nowMs: number;
  attributable: boolean;
  expMs: number | null;
  cliBackoffUntilS: number | null;
}
export type PiCodexGate = 'identity' | 'expired' | 'spacing' | 'retryAfter' | 'cliBackoff';
export type PiCodexProbeResult =
  | { status: 'ok' | 'rejected' | 'usage-unknown' | 'discarded-account-changed' }
  | { status: 'http-429'; retryAfterS: number | undefined };

export function admitPiCodexProbe(state: PiCodexGateState, input: PiCodexGateInput): PiCodexGate | 'send' {
  const { nowMs, attributable, expMs, cliBackoffUntilS } = input;
  if (!attributable) return 'identity';
  if (expMs === null || expMs <= nowMs) return 'expired';
  if (state.lastAttemptAtMs !== null && nowMs < state.lastAttemptAtMs + 60_000) return 'spacing';
  if (state.retryAfterUntilMs !== null && nowMs < state.retryAfterUntilMs) return 'retryAfter';
  if (cliBackoffUntilS !== null && nowMs < cliBackoffUntilS * 1000) return 'cliBackoff';
  return 'send';
}

export function piCodexPreSend(state: PiCodexGateState, nowMs: number): PiCodexGateState {
  return { ...state, lastAttemptAtMs: nowMs };
}

export function piCodexResult(state: PiCodexGateState, result: PiCodexProbeResult, responseAtMs: number): PiCodexGateState {
  if (result.status !== 'http-429') return state;
  const waitMs = result.retryAfterS === undefined ? 900_000 : Math.max(60, Math.ceil(result.retryAfterS)) * 1000;
  return { ...state, retryAfterUntilMs: responseAtMs + waitMs };
}

export function isPiCodexReadingStale(fetchedAtMs: number, nowMs: number): boolean {
  return fetchedAtMs > nowMs || nowMs - fetchedAtMs > PROVIDER_READING_MAX_AGE_MS;
}

const cut = (part: string): string => `${part.slice(0, 8)}…`;

/** The only printed form of a slot id: the first 8 characters of its user and account parts. */
export function slotIdPrefix(slotId: string): string {
  const separator = slotId.indexOf(':');
  return separator < 0 ? cut(slotId) : `${cut(slotId.slice(0, separator))}:${cut(slotId.slice(separator + 1))}`;
}

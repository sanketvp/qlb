import { accessTokenExpiryMs, codexIdentityFromAccessToken, codexIdentityKey } from './codex-auth';
import { piCodexEntryIsQlbPlaceholder, readPiCredentialStable, type PiCredential } from './pi-codex-auth';
import {
  isManagedCodexSlot, openPiCodexDbReadOnly, readCodexBackoffUntilS, readPiCodexKey, writePiCodexKey, type PiCodexDbRefusal,
} from './pi-codex-db';
import {
  admitPiCodexProbe, configuredMatchLive, parsePiCodexObservation, piCodexPreSend, piCodexResult,
  PI_CODEX_EXPECTED_ACCOUNT_KEY, PI_CODEX_OBSERVATION_KEY,
  type ConfiguredMatch, type ParsedPiCodexObservation, type PiCodexGate, type PiCodexGateState, type PiCodexLastOk,
  type PiCodexObservation, type PiCodexProbeResult, type PiCodexReading, type PiCodexStatus,
} from './pi-codex-observation';
import { probeCodexUsageWithAccess, type CodexAccessUsageResult, type UsageFetch } from './usage/openai-codex-access';

export type PiCodexIdentity =
  | { status: 'ok'; slotId: string }
  | { status: 'no-pi-login' | 'pi-auth-unreadable' | 'qlb-placeholder' | 'unattributed'; slotId: null };

type PiCodexAccess = { slotId: string; accessToken: string; wireAccountId: string; expMs: number | null };

function readPiCodexLogin(piAuthPath: string): { identity: PiCodexIdentity; access?: PiCodexAccess } {
  let credential: PiCredential | null;
  try {
    credential = readPiCredentialStable(piAuthPath);
  } catch {
    return { identity: { status: piCodexEntryIsQlbPlaceholder(piAuthPath) ? 'qlb-placeholder' : 'pi-auth-unreadable', slotId: null } };
  }
  if (credential === null) return { identity: { status: 'no-pi-login', slotId: null } };
  const identity = codexIdentityFromAccessToken(credential.access, credential.accountId);
  const claim = codexIdentityFromAccessToken(credential.access);
  // A stored account id that disagrees with the token's claim attributes the login to no account.
  if (identity === null || (claim !== null && codexIdentityKey(claim) !== codexIdentityKey(identity))) {
    return { identity: { status: 'unattributed', slotId: null } };
  }
  const slotId = codexIdentityKey(identity);
  return {
    identity: { status: 'ok', slotId },
    access: { slotId, accessToken: credential.access, wireAccountId: identity.account_id, expMs: accessTokenExpiryMs(credential.access) },
  };
}

/** Pi's Codex account, derived from its auth file in this run (plan §3.1). */
export function derivePiCodexIdentity(piAuthPath: string): PiCodexIdentity {
  return readPiCodexLogin(piAuthPath).identity;
}

export type PiCodexStatusReport = { identity: PiCodexIdentity } & (
  | { database: 'missing' }
  | { database: 'refused'; reason: string }
  | {
    database: 'ok'; managedSlot: boolean; expected: string | null; configuredMatch: ConfiguredMatch;
    observation: ParsedPiCodexObservation | null; codexBackoffUntilMs: number | null;
  });

function withLastOkOnlyFor(liveSlotId: string | null, observation: ParsedPiCodexObservation | null): ParsedPiCodexObservation | null {
  if (observation === null || !('lastOk' in observation) || observation.lastOk === null) return observation;
  return observation.lastOk.slotId === liveSlotId ? observation : { ...observation, lastOk: null };
}

export function piCodexStatusReport(paths: { piAuthJsonPath: string; dbPath: string }): PiCodexStatusReport {
  const identity = derivePiCodexIdentity(paths.piAuthJsonPath);
  const opened = openPiCodexDbReadOnly(paths.dbPath);
  if (opened.kind === 'missing') return { identity, database: 'missing' };
  if (opened.kind === 'refused') return { identity, database: 'refused', reason: opened.reason };
  try {
    const expected = readPiCodexKey(opened.db, PI_CODEX_EXPECTED_ACCOUNT_KEY);
    const backoffUntilS = identity.slotId === null ? null : readCodexBackoffUntilS(opened.db, identity.slotId);
    return {
      identity,
      database: 'ok',
      managedSlot: identity.slotId !== null && isManagedCodexSlot(opened.db, identity.slotId),
      expected,
      configuredMatch: configuredMatchLive(expected, identity.slotId),
      observation: withLastOkOnlyFor(identity.slotId, parsePiCodexObservation(readPiCodexKey(opened.db, PI_CODEX_OBSERVATION_KEY))),
      codexBackoffUntilMs: backoffUntilS === null ? null : backoffUntilS * 1000,
    };
  } finally {
    opened.db.close();
  }
}

const CLOSED_STATUS: Record<Exclude<PiCodexGate, 'identity'>, PiCodexStatus> = {
  expired: 'pi-login-expired', spacing: 'deferred-spacing', retryAfter: 'deferred-retry-after', cliBackoff: 'deferred-cli-backoff',
};

function probeResult(usage: CodexAccessUsageResult): PiCodexProbeResult {
  if (usage.status === 401 || usage.status === 403) return { status: 'rejected' };
  if (usage.status === 429) return { status: 'http-429', retryAfterS: usage.retryAfterS };
  return { status: usage.windows === undefined ? 'usage-unknown' : 'ok' };
}

function readings(usage: CodexAccessUsageResult): PiCodexReading[] {
  return (usage.windows ?? []).map((window) => {
    const resetAtMs = window.resetAt === undefined ? undefined : Math.floor(window.resetAt);
    return {
      usedPct: window.usedPct,
      ...(resetAtMs !== undefined && Number.isSafeInteger(resetAtMs) ? { resetAtMs } : {}),
      ...(window.windowMin === undefined ? {} : { windowMin: window.windowMin }),
      source: 'provider-poll',
      confidence: 'authoritative',
    };
  });
}

type ObservationFields = Pick<PiCodexObservation, 'slotId' | 'managedSlot' | 'status' | 'observedAtMs' | 'lastOk'>;

function observation(fields: ObservationFields, gate: PiCodexGateState): PiCodexObservation {
  const spacingEndsAtMs = gate.lastAttemptAtMs === null ? null : gate.lastAttemptAtMs + 60_000;
  const waits = [spacingEndsAtMs, gate.retryAfterUntilMs].filter((ms): ms is number => ms !== null);
  return { v: 1, ...fields, ...gate, nextEligibleAtMs: waits.length === 0 ? null : Math.max(...waits) };
}

function publish(dbPath: string, row: PiCodexObservation): boolean {
  try {
    return writePiCodexKey(dbPath, PI_CODEX_OBSERVATION_KEY, JSON.stringify(row)).kind === 'written';
  } catch {
    return false;
  }
}

function managedSlotOf(dbPath: string, slotId: string | null): boolean {
  if (slotId === null) return false;
  const opened = openPiCodexDbReadOnly(dbPath);
  if (opened.kind !== 'open') return false;
  try {
    return isManagedCodexSlot(opened.db, slotId);
  } finally {
    opened.db.close();
  }
}

export type PiCodexProbeRun =
  | PiCodexDbRefusal
  | { kind: 'observed'; sent: boolean; observation: PiCodexObservation }
  | { kind: 'unwritten'; sent: boolean };

export async function observePiCodex(
  paths: { piAuthJsonPath: string; dbPath: string },
  deps: { now: () => number; fetchFn: UsageFetch },
): Promise<PiCodexProbeRun> {
  const { identity, access } = readPiCodexLogin(paths.piAuthJsonPath);
  const opened = openPiCodexDbReadOnly(paths.dbPath);
  if (opened.kind !== 'open') return opened;
  let previous: ParsedPiCodexObservation | null;
  let managedSlot: boolean;
  let cliBackoffUntilS: number | null;
  try {
    previous = parsePiCodexObservation(readPiCodexKey(opened.db, PI_CODEX_OBSERVATION_KEY));
    managedSlot = identity.slotId !== null && isManagedCodexSlot(opened.db, identity.slotId);
    cliBackoffUntilS = identity.slotId === null ? null : readCodexBackoffUntilS(opened.db, identity.slotId);
  } finally {
    opened.db.close();
  }
  const prior = previous !== null && 'v' in previous ? previous : null;
  const lastOkFor = (slotId: string | null): PiCodexLastOk | null => (prior?.lastOk && prior.lastOk.slotId === slotId ? prior.lastOk : null);
  const gate: PiCodexGateState = { lastAttemptAtMs: prior?.lastAttemptAtMs ?? null, retryAfterUntilMs: prior?.retryAfterUntilMs ?? null };
  const startedAtMs = deps.now();
  const decision = admitPiCodexProbe(gate, { nowMs: startedAtMs, attributable: access !== undefined, expMs: access?.expMs ?? null, cliBackoffUntilS });
  if (decision !== 'send' || access === undefined) {
    const row = observation({
      slotId: identity.slotId, managedSlot, observedAtMs: startedAtMs, lastOk: lastOkFor(identity.slotId),
      status: decision === 'send' || decision === 'identity' ? identity.status : CLOSED_STATUS[decision],
    }, gate);
    return publish(paths.dbPath, row) ? { kind: 'observed', sent: false, observation: row } : { kind: 'unwritten', sent: false };
  }

  const { slotId, accessToken, wireAccountId } = access;
  const preSend = piCodexPreSend(gate, startedAtMs);
  const pending = observation({
    slotId, managedSlot, status: prior?.status ?? 'usage-unknown', observedAtMs: startedAtMs, lastOk: lastOkFor(slotId),
  }, preSend);
  if (!publish(paths.dbPath, pending)) return { kind: 'unwritten', sent: false };

  const usage = await probeCodexUsageWithAccess({ accessToken, wireAccountId, fetchFn: deps.fetchFn });
  const responseAtMs = deps.now();
  const result = probeResult(usage);
  const gateAfter = piCodexResult(preSend, result, responseAtMs);
  const after = derivePiCodexIdentity(paths.piAuthJsonPath);
  const changed = after.slotId !== slotId;
  const row = observation({
    slotId: after.slotId,
    managedSlot: changed ? managedSlotOf(paths.dbPath, after.slotId) : managedSlot,
    status: changed ? 'discarded-account-changed' : result.status,
    observedAtMs: deps.now(),
    lastOk: !changed && result.status === 'ok' ? { slotId, fetchedAtMs: responseAtMs, readings: readings(usage) } : lastOkFor(after.slotId),
  }, gateAfter);
  return publish(paths.dbPath, row) ? { kind: 'observed', sent: true, observation: row } : { kind: 'unwritten', sent: true };
}

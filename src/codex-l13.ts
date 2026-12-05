import type { CodexConsumeStatus } from './codex-consume';
import type { StopFinding, StopRule } from './codex-stage';
import type { CodexWatchVerdict } from './store';

export const L13_MAX_SAMPLE_GAP_MS = 10_000;
export const L13_MESSAGE_SETTLE_MS = 60_000;
export const L13_BEGIN_WINDOW_MS = { min: 10 * 60_000, max: 45 * 60_000 } as const;

/** Whether the A session is the Codex binary under test, using the auth store QLB watches. */
export type L13SessionBinding = 'bound' | 'foreign' | 'unknown';

export interface L13AttemptKeys {
  id: string;
  beginAt: number;
  aSlot: string;
  aLineageFp: string;
  aGrantAt: number;
  aJwtExp: number;
  /** `startTime(lstart)` of the A session; null when it cannot be parsed. */
  aSessionStartedAt: number | null;
  aSessionBinding: L13SessionBinding;
}

/**
 * What the transport did with one admitted send. `sendCodexRefresh` throws `CodexRefreshNotSent` only when the
 * socket never connected; a response `reached` the provider with its HTTP status; any other throw may have sent the
 * request (consume answers `spend-held`), so it is `unknown`.
 */
export type L13Transport = { kind: 'not-sent' } | { kind: 'reached'; status: number } | { kind: 'unknown' };

export type L13Attempt =
  | (L13AttemptKeys & { phase: 'begun' })
  | (L13AttemptKeys & { phase: 'message-marked'; messageAfterExpAt: number })
  /** The send check admitted the attempt's one C9 POST at `sentAt`; `transport` is its outcome once recorded. */
  | (L13AttemptKeys & {
    phase: 'sent'; messageAfterExpAt: number; sentAt: number; transport: Exclude<L13Transport, { kind: 'not-sent' }> | null;
  })
  | (L13AttemptKeys & {
    phase: 'refreshed'; messageAfterExpAt: number; sentAt: number; forcedRefreshAt: number; successorFp: string | null;
  });

/** A Codex `switch_log` row recorded since `beginAt`, with its watch verdict. */
export interface L13SwitchRow {
  id: number;
  ts: number;
  publishedAt: number | null;
  committedAt: number | null;
  trigger: string;
  outcome: string;
  from: string | null;
  to: string;
  publishedFp: string | null;
  /** The landed grant is a Codex rewrite QLB adopted, not the grant it journaled (CX3). */
  adoptedExternal: boolean;
  verdict: CodexWatchVerdict | null;
}

export interface L13Sample {
  readStart: number;
  readEnd: number;
  valid: boolean;
  identity: string | null;
}

/** A trusted, redacted observation of one Codex session's own refresh decision: it sent the native POST or refused to. */
export interface L13SessionObservation {
  /** The session's start time, which names it. */
  sessionStartedAt: number;
  grantFp: string;
  kind: 'sent' | 'refused';
  at: number;
}

/** Pi's Codex grant against A's and B's lineage chains; `unknown` is an unreadable Pi file. */
export type L13PiGrant = 'separate' | 'shares' | 'unknown';

export interface L13Evidence {
  /** A Codex switch journal or recovery fence exists, read in the same transaction as the rest. */
  switchInFlight: boolean;
  switches: readonly L13SwitchRow[];
  /** The earliest stop finding since `beginAt`. */
  stop: StopFinding | null;
  samples: readonly L13Sample[];
  /** The `ts` of every `lineage_log` row for A since `beginAt`. */
  aLineageTs: readonly number[];
  pi: L13PiGrant;
  /** Every observation of a session's refresh decision since `beginAt`. */
  session: readonly L13SessionObservation[];
  /** The session log read is complete for every time before this one. */
  sessionCoveredTo: number;
}

export type L13Finding = 'reverted-by-codex' | 'identity-left-b' | 'session-sent-refresh' | 'forced-refresh-refused';

type L13DeadCode = 'invalid_grant' | 'http_401' | 'refresh_token_expired' | 'no_refresh_token' | 'unknown';

export type L13ProofGap =
  | 'interval-broken' | 'verdict-not-quiet' | `stop-evidence-${StopRule}` | 'order-violated'
  | 'a-session-stale' | 'a-session-unbound' | 'session-refusal-unobserved' | 'a-rotated-before-switch'
  | 'forced-refresh-not-rotated' | 'published-adopted-external' | 'published-not-successor' | 'identity-unexpected' | 'watcher-gap'
  | 'pi-shares-grant' | `forced-refresh-dead-${L13DeadCode}` | 'a-spend-held' | 'a-lineage-changed'
  | 'successor-not-persisted' | 'a-slot-removed' | 'a-slot-malformed' | 'a-slot-split' | 'a-session-gone';

export type L13NotReady =
  | 'switch-in-flight' | 'forced-refresh-missing' | 'manual-rows-missing' | 'watch-open' | 'pi-unreadable'
  | 'active-slot' | 'transient' | 'busy' | 'stop-latched' | 'not-marked' | 'message-too-recent' | 'b-not-live' | 'c9-unavailable'
  | 'session-log-behind' | 'time-invalid';

/** Why the send check refused the C9 POST, in check order. */
export type L13C9Refusal =
  | 'time-invalid' | 'attempt-changed' | 'not-marked' | 'message-too-recent' | 'switch-in-flight' | 'manual-row-missing' | 'interval-ended'
  | 'b-not-live' | 'lineage-changed';

export type L13BeginRefusal =
  | 'time-invalid' | 'flag-off' | 'stop-latched' | 'a-not-live' | 'a-not-adopted' | 'watch-open' | 'fence-set' | 'a-window'
  | 'a-spend-held' | 'no-a-session' | 'a-sessions-many' | 'a-session-stale' | 'a-session-unbound'
  | 'pi-shares-a' | 'pi-unreadable';

export type L13Refusal =
  | L13BeginRefusal | 'already-verified' | 'finding-recorded' | 'c9-in-progress' | 'already-marked'
  | 'before-exp' | 'not-marked' | 'already-sent' | 'message-too-recent' | 'manual-row-missing' | 'b-not-live' | L13C9Refusal
  /** The attempt's one POST may have reached the provider and did not refresh A: only `--begin --restart` goes on. */
  | 'restart-required'
  /** A transport outcome for an attempt with no admitted send awaiting one. */
  | 'no-pending-send';

export type L13OkCode = 'begun' | 'marked' | 'proceed' | 'posted' | 'released' | 'outcome-recorded' | 'recorded' | 'refreshed' | 'verified';

export type L13Outcome =
  | { class: 'ok'; code: L13OkCode }
  | { class: 'finding'; code: L13Finding }
  | { class: 'proof-gap'; code: L13ProofGap }
  | { class: 'not-ready'; code: L13NotReady }
  | { class: 'refused'; code: L13Refusal }
  | { class: 'inert' };

export type L13FindingsAnswer = { class: 'finding'; code: L13Finding } | { class: 'not-ready'; code: 'switch-in-flight' | 'time-invalid' } | null;

export type L13Close =
  | { attemptId: string; class: 'verified'; code: 'verified'; at: number }
  | { attemptId: string; class: 'finding'; code: L13Finding; at: number }
  | { attemptId: string; class: 'proof-gap'; code: L13ProofGap; at: number }
  | { attemptId: string; class: 'restarted'; code: 'restarted'; at: number };

export interface L13State {
  /** The open attempt; a closed attempt's keys are inert. */
  attempt: L13Attempt | null;
  closes: readonly L13Close[];
  /** The first finding, kept for good. */
  finding: { code: L13Finding; at: number } | null;
  /** The first receipt, kept for good. */
  verifiedAt: number | null;
}

export const L13_INITIAL_STATE: L13State = { attempt: null, closes: [], finding: null, verifiedAt: null };

export interface L13C9Request {
  attemptId: string;
  expectedPredecessorFp: string;
}

/** What the send check reads under the consume and switch locks, after the fresh slot read. */
export interface L13SendFacts extends Pick<L13Evidence, 'switchInFlight' | 'switches'> {
  now: number;
  freshFp: string;
  activeLogin: string | null;
  liveIdentity: string | null;
}

export interface L13ConsumeResult {
  status: CodexConsumeStatus;
  reason?: string | null;
  c9Recorded?: boolean;
  successorFp?: string | null;
}

type L13EventCommon = { attemptId: string; now: number };

export type L13Event =
  /** `--begin`: the attempt opens from the snapshot, whose `now` is its `beginAt`. */
  | { kind: 'begin'; attemptId: string; restart: boolean; snapshot: L13BeginSnapshot; evidence: L13Evidence }
  | (L13EventCommon & { kind: 'mark'; sessionGone: boolean; evidence: L13Evidence })
  | (L13EventCommon & { kind: 'pre-switch'; bLive: boolean; evidence: L13Evidence })
  /** The send check under the locks; an admitted send moves the attempt to `sent` before its POST. */
  | { kind: 'send'; c9: L13C9Request; facts: L13SendFacts }
  /**
   * The transport outcome of the attempt's admitted send, accepted once and only while that send has none. `not-sent`
   * moves `sent` back to `message-marked` in the transaction that releases the spend hold; any other keeps it `sent`.
   */
  | { kind: 'transport'; attemptId: string; transport: L13Transport }
  /** The consume path's persist transaction writing a `sent` attempt's receipt keys. */
  | (L13EventCommon & { kind: 'persist'; successorFp: string })
  | (L13EventCommon & { kind: 'forced'; result: L13ConsumeResult; evidence: L13Evidence })
  | (L13EventCommon & { kind: 'complete'; evidence: L13Evidence });

export interface L13StepResult {
  state: L13State;
  outcome: L13Outcome;
  posts: 0 | 1;
}

const INERT: L13Outcome = { class: 'inert' };
const ok = (code: L13OkCode): L13Outcome => ({ class: 'ok', code });
const gap = (code: L13ProofGap): L13Outcome => ({ class: 'proof-gap', code });
const notReady = (code: L13NotReady): L13Outcome => ({ class: 'not-ready', code });
const refused = (code: L13Refusal): L13Outcome => ({ class: 'refused', code });

/** Every number a decision compares (a time in ms, or an id) must be a safe, non-negative integer; anything else refuses. */
const validNumber = (value: unknown): boolean => typeof value !== 'number' || (Number.isSafeInteger(value) && value >= 0);
const numbersValid = (records: readonly object[]): boolean => records.every((record) => Object.values(record).every(validNumber));

/** A selected row and the time it bounds `I` with: rowAB's commit or rowBA's publish. */
export interface L13SelectedRow {
  row: L13SwitchRow;
  at: number;
}

function pickFirst(rows: readonly L13SwitchRow[], key: (row: L13SwitchRow) => number | null): L13SelectedRow | null {
  let best: L13SelectedRow | null = null;
  for (const row of rows) {
    const at = key(row);
    if (at === null) continue;
    if (best === null || at < best.at || (at === best.at && row.id < best.row.id)) best = { row, at };
  }
  return best;
}

/** rowAB: the first manual `ok` switch from A to another slot committed at or after `beginAt`; `at` opens `I`. */
export function selectRowAB(attempt: L13Attempt, switches: readonly L13SwitchRow[]): L13SelectedRow | null {
  return pickFirst(switches, (row) =>
    row.trigger === 'manual' && row.outcome === 'ok' && row.from === attempt.aSlot && row.to !== attempt.aSlot
      && row.committedAt !== null && attempt.beginAt <= row.committedAt ? row.committedAt : null);
}

/**
 * rowBA: the row after rowAB with the earliest publish after rowAB's commit,
 * of any outcome or trigger; `at` ends `I`.
 */
export function selectRowBA(rowAB: L13SelectedRow, switches: readonly L13SwitchRow[]): L13SelectedRow | null {
  return pickFirst(switches, (row) =>
    row.id > rowAB.row.id && row.publishedAt !== null && rowAB.at < row.publishedAt ? row.publishedAt : null);
}

/** A sample counts only when every byte it read was in `auth.json` inside `[from, to)`. */
export function insideInterval(sample: L13Sample, from: number, to: number): boolean {
  return from <= sample.readStart && sample.readEnd < to;
}

function validInside(samples: readonly L13Sample[], from: number, to: number): L13Sample[] {
  return samples.filter((sample) => sample.valid && insideInterval(sample, from, to));
}

/** No gap over `maxGapMs` from `from`, through each valid inside sample's `readStart`, to `to`. */
export function coverageOk(samples: readonly L13Sample[], from: number, to: number, maxGapMs = L13_MAX_SAMPLE_GAP_MS): boolean {
  const points = [...new Set([from, ...validInside(samples, from, to).map((sample) => sample.readStart)])].sort((a, b) => a - b);
  return points.every((point, index) => point + maxGapMs >= to || (index + 1 < points.length && points[index + 1]! - point <= maxGapMs));
}

function findingsInputsValid(attempt: L13Attempt, evidence: L13Evidence, now: number): boolean {
  return validNumber(now) && evidence.aLineageTs.every(validNumber)
    && numbersValid([attempt, evidence, ...evidence.switches, ...evidence.samples, ...evidence.session]);
}

/** Findings over `I`, or `I'` while rowBA is absent; never evaluated while a switch is in flight. */
export function l13Findings(attempt: L13Attempt, evidence: L13Evidence, now: number): L13FindingsAnswer {
  if (!findingsInputsValid(attempt, evidence, now)) return { class: 'not-ready', code: 'time-invalid' };
  if (evidence.switchInFlight) return { class: 'not-ready', code: 'switch-in-flight' };
  const rowAB = selectRowAB(attempt, evidence.switches);
  if (rowAB === null) return null;
  const from = rowAB.at;
  const to = selectRowBA(rowAB, evidence.switches)?.at ?? now;
  const finding = (code: L13Finding): L13FindingsAnswer => ({ class: 'finding', code });
  if (rowAB.row.verdict === 'reverted') return finding('reverted-by-codex');
  if (evidence.switches.some((row) => row.outcome === 'reverted-by-codex' && from <= row.ts && row.ts < to)) return finding('reverted-by-codex');
  if (validInside(evidence.samples, from, to).some((sample) => sample.identity === attempt.aSlot)) return finding('identity-left-b');
  if (evidence.session.some((seen) => seen.kind === 'sent' && seen.sessionStartedAt === attempt.aSessionStartedAt
    && seen.grantFp === attempt.aLineageFp && from <= seen.at && seen.at < to)) return finding('session-sent-refresh');
  return null;
}

const quiet = (verdict: CodexWatchVerdict | null): boolean => verdict === 'confirmed' || verdict === 'late';
const watchOpen = (row: L13SwitchRow): boolean => row.outcome === 'ok' && row.committedAt !== null && row.verdict === null;

type RefreshedAttempt = Extract<L13Attempt, { phase: 'refreshed' }>;

function receiptGap(attempt: RefreshedAttempt, evidence: L13Evidence, rowAB: L13SelectedRow, rowBA: L13SelectedRow): L13ProofGap | null {
  const { row: ab, at: from } = rowAB;
  const { row: ba, at: to } = rowBA;
  if (!(ba.trigger === 'manual' && ba.outcome === 'ok' && ba.from === ab.to && ba.to === attempt.aSlot)) return 'interval-broken';
  if (!quiet(ab.verdict) || !quiet(ba.verdict)) return 'verdict-not-quiet';
  if (evidence.stop !== null) return `stop-evidence-${evidence.stop.rule}`;
  if (!(from < attempt.aJwtExp && attempt.aJwtExp < attempt.messageAfterExpAt
    && attempt.messageAfterExpAt + L13_MESSAGE_SETTLE_MS <= attempt.sentAt && attempt.sentAt <= attempt.forcedRefreshAt
    && attempt.forcedRefreshAt < to)) return 'order-violated';
  if (!(attempt.aSessionStartedAt !== null && attempt.aGrantAt < attempt.aSessionStartedAt)) return 'a-session-stale';
  if (attempt.aSessionBinding !== 'bound') return 'a-session-unbound';
  if (!evidence.session.some((seen) => seen.kind === 'refused' && seen.sessionStartedAt === attempt.aSessionStartedAt
    && seen.grantFp === attempt.aLineageFp && attempt.aJwtExp < seen.at && seen.at < attempt.sentAt)) return 'session-refusal-unobserved';
  if (evidence.aLineageTs.some((ts) => attempt.beginAt <= ts && ts <= from)) return 'a-rotated-before-switch';
  if (attempt.successorFp === null || attempt.successorFp === attempt.aLineageFp) return 'forced-refresh-not-rotated';
  if (ba.adoptedExternal) return 'published-adopted-external';
  if (ba.publishedFp !== attempt.successorFp) return 'published-not-successor';
  if (validInside(evidence.samples, from, to).some((sample) => sample.identity !== attempt.aSlot && sample.identity !== ab.to)) return 'identity-unexpected';
  if (!coverageOk(evidence.samples, from, to)) return 'watcher-gap';
  if (evidence.pi === 'shares') return 'pi-shares-grant';
  return null;
}

/** Invalid times, then in flight, then findings, then not-ready, then proof-gaps; a closed attempt is inert. */
export function decideL13Receipt(attempt: L13Attempt | null, evidence: L13Evidence, now: number): L13Outcome {
  if (attempt === null) return INERT;
  const findings = l13Findings(attempt, evidence, now);
  if (findings !== null) return findings;
  if (attempt.phase !== 'refreshed') return notReady('forced-refresh-missing');
  const rowAB = selectRowAB(attempt, evidence.switches);
  const rowBA = rowAB && selectRowBA(rowAB, evidence.switches);
  if (rowAB === null || rowBA === null) return notReady('manual-rows-missing');
  if (watchOpen(rowAB.row) || watchOpen(rowBA.row)) return notReady('watch-open');
  if (evidence.pi === 'unknown') return notReady('pi-unreadable');
  if (!(evidence.sessionCoveredTo >= rowBA.at)) return notReady('session-log-behind');
  const code = receiptGap(attempt, evidence, rowAB, rowBA);
  return code === null ? ok('verified') : gap(code);
}

const REUSE_ANSWERS = new Set(['refresh_token_reused', 'refresh_token_invalidated']);
const DEAD_CODES = new Set<string>(['invalid_grant', 'http_401', 'refresh_token_expired', 'no_refresh_token']);

function c9Unavailable(reason: string | null | undefined): L13Outcome {
  switch (reason) {
    case 'attempt-changed':
      return INERT;
    case 'time-invalid':
    case 'not-marked':
    case 'message-too-recent':
    case 'switch-in-flight':
    case 'b-not-live':
      return notReady(reason);
    case 'manual-row-missing':
      return notReady('manual-rows-missing');
    case 'interval-ended':
      return gap('interval-broken');
    case 'lineage-changed':
      return gap('a-lineage-changed');
    default:
      return notReady('c9-unavailable');
  }
}

/** The class of the C9 forced refresh's consume result; `held` and `codex-won-inactive` are unreachable. */
export function classifyForcedRefresh(result: L13ConsumeResult, aLineageFp: string): L13Outcome {
  const { status } = result;
  switch (status) {
    case 'refreshed':
      if (result.c9Recorded !== true) return INERT;
      return result.successorFp == null || result.successorFp === aLineageFp ? gap('forced-refresh-not-rotated') : ok('refreshed');
    case 'dead': {
      const reason = result.reason ?? 'unknown';
      if (REUSE_ANSWERS.has(reason)) return { class: 'finding', code: 'forced-refresh-refused' };
      return gap(`forced-refresh-dead-${DEAD_CODES.has(reason) ? reason as L13DeadCode : 'unknown'}`);
    }
    case 'c9-unavailable':
      return c9Unavailable(result.reason);
    case 'fresh':
    case 'superseded':
      return gap('a-lineage-changed');
    case 'stashed':
    case 'stashed-lock-lost':
    case 'successor-unpersisted':
      return gap('successor-not-persisted');
    case 'slot-removed':
      return gap('a-slot-removed');
    case 'slot-malformed':
      return gap('a-slot-malformed');
    case 'slot-split':
      return gap('a-slot-split');
    case 'spend-held':
      return gap('a-spend-held');
    case 'active-slot':
    case 'transient':
    case 'busy':
    case 'switch-in-flight':
    case 'stop-latched':
      return notReady(status);
    case 'held':
    case 'codex-won-inactive':
      throw new Error(`C9 forced refresh answered ${status}, which allowHeld and an inactive A rule out`);
    default: {
      const unhandled: never = status;
      throw new Error(`unhandled consume status ${String(unhandled)}`);
    }
  }
}

/**
 * Whether the C9 POST may be sent; null admits it. Reads only facts taken under
 * the consume and switch locks: the open, marked attempt; no switch journal or
 * fence; rowAB with no publish after it, so the B interval is still open;
 * the live file and `active_login` both B; A's slot still the expected predecessor.
 */
export function c9SendAdmitted(attempt: L13Attempt | null, c9: L13C9Request, facts: L13SendFacts): L13C9Refusal | null {
  if (!numbersValid([facts, ...facts.switches, ...(attempt === null ? [] : [attempt])])) return 'time-invalid';
  if (attempt === null || attempt.id !== c9.attemptId) return 'attempt-changed';
  if (attempt.phase !== 'message-marked') return 'not-marked';
  if (!(facts.now >= attempt.messageAfterExpAt + L13_MESSAGE_SETTLE_MS)) return 'message-too-recent';
  if (facts.switchInFlight) return 'switch-in-flight';
  const rowAB = selectRowAB(attempt, facts.switches);
  if (rowAB === null) return 'manual-row-missing';
  if (selectRowBA(rowAB, facts.switches) !== null) return 'interval-ended';
  if (facts.liveIdentity !== rowAB.row.to || facts.activeLogin !== rowAB.row.to) return 'b-not-live';
  if (facts.freshFp !== c9.expectedPredecessorFp || c9.expectedPredecessorFp !== attempt.aLineageFp) return 'lineage-changed';
  return null;
}

export interface L13SessionCandidate {
  pid: number;
  /** The accounts whose credentials the process may hold. */
  holders: readonly string[];
  startedAt: number | null;
  binding: L13SessionBinding;
}

export interface L13BeginSnapshot {
  now: number;
  flagEnabled: boolean;
  /** The stop latch is set or cannot be read. */
  stopLatched: boolean;
  liveIdentity: string | null;
  /** `active_login`; A is this account. */
  activeLogin: string | null;
  liveFp: string | null;
  aSlotFp: string | null;
  watchOpen: boolean;
  /** A recovery fence or switch journal exists. */
  fenceSet: boolean;
  aJwtExp: number;
  aGrantAt: number;
  aSpendHeld: boolean;
  sessions: readonly L13SessionCandidate[];
  pi: L13PiGrant;
}

export type L13BeginAnswer =
  | { code: Exclude<L13BeginRefusal, 'a-sessions-many'> }
  | { code: 'a-sessions-many'; pids: number[] };

type L13BeginAdmission = { refusal: L13BeginAnswer } | { keys: Omit<L13AttemptKeys, 'id'> };

type L13GrantRefusal = 'time-invalid' | 'flag-off' | 'stop-latched' | 'a-not-live' | 'a-not-adopted' | 'watch-open' | 'fence-set';

/** `--begin`'s checks, in its order, up to the window: the gate and A's live, adopted grant with no switch in flight. */
function checkGrant(snapshot: L13BeginSnapshot): L13GrantRefusal | { a: string; liveFp: string } {
  if (!numbersValid([snapshot, ...snapshot.sessions])) return 'time-invalid';
  if (!snapshot.flagEnabled) return 'flag-off';
  if (snapshot.stopLatched) return 'stop-latched';
  const { activeLogin: a, liveFp } = snapshot;
  if (a === null || snapshot.liveIdentity !== a) return 'a-not-live';
  if (liveFp === null || liveFp !== snapshot.aSlotFp) return 'a-not-adopted';
  if (snapshot.watchOpen) return 'watch-open';
  if (snapshot.fenceSet) return 'fence-set';
  return { a, liveFp };
}

function piRefusal(snapshot: L13BeginSnapshot): 'pi-shares-a' | 'pi-unreadable' | null {
  if (snapshot.pi === 'shares') return 'pi-shares-a';
  return snapshot.pi === 'unknown' ? 'pi-unreadable' : null;
}

const sortedPids = (sessions: readonly L13SessionCandidate[]): number[] => sessions.map((session) => session.pid).sort((x, y) => x - y);

function admitBegin(snapshot: L13BeginSnapshot): L13BeginAdmission {
  const refuse = (code: Exclude<L13BeginRefusal, 'a-sessions-many'>): L13BeginAdmission => ({ refusal: { code } });
  const grant = checkGrant(snapshot);
  if (typeof grant === 'string') return refuse(grant);
  const { a, liveFp } = grant;
  const { now, aJwtExp, aGrantAt } = snapshot;
  if (!(now + L13_BEGIN_WINDOW_MS.min <= aJwtExp && aJwtExp <= now + L13_BEGIN_WINDOW_MS.max)) return refuse('a-window');
  if (snapshot.aSpendHeld) return refuse('a-spend-held');
  const holdingA = snapshot.sessions.filter((session) => session.holders.includes(a));
  const onlyA = holdingA.filter((session) => session.holders.every((holder) => holder === a));
  const [aSession] = onlyA;
  if (aSession === undefined) return refuse('no-a-session');
  const others = onlyA.length === 1 ? holdingA.filter((session) => session !== aSession) : holdingA;
  if (others.length > 0) return { refusal: { code: 'a-sessions-many', pids: sortedPids(others) } };
  if (!(aSession.startedAt !== null && aGrantAt < aSession.startedAt)) return refuse('a-session-stale');
  if (aSession.binding !== 'bound') return refuse('a-session-unbound');
  const pi = piRefusal(snapshot);
  if (pi !== null) return refuse(pi);
  return {
    keys: {
      beginAt: now, aSlot: a, aLineageFp: liveFp, aGrantAt, aJwtExp, aSessionStartedAt: aSession.startedAt, aSessionBinding: aSession.binding,
    },
  };
}

/** The first `--begin` refusal, or null. */
export function beginRefusal(snapshot: L13BeginSnapshot): L13BeginAnswer | null {
  const admission = admitBegin(snapshot);
  return 'refusal' in admission ? admission.refusal : null;
}

const GATE_REFUSALS: ReadonlySet<L13BeginRefusal> = new Set(['time-invalid', 'flag-off', 'stop-latched']);

export type L13LaunchRefusal =
  | L13GrantRefusal | 'already-verified' | 'finding-recorded' | 'a-window' | 'a-spend-held' | 'pi-shares-a' | 'pi-unreadable';

export type L13LaunchAnswer = { code: L13LaunchRefusal } | { code: 'a-sessions-many'; pids: number[] };

/**
 * The first `--launch` refusal, or null: `--begin`'s checks on A's grant without pane 1 (not started yet) or the end of the
 * window (pane 1 may start days before it), and no Codex process that may already hold A. Once under 10 minutes of A's
 * token remain, the window has passed and a new Codex would refresh A, so that refuses `a-window`. An open attempt does
 * not refuse: the start-over flow launches a fresh pane 1 and then runs `--begin --restart`.
 */
export function launchRefusal(state: L13State, snapshot: L13BeginSnapshot): L13LaunchAnswer | null {
  const grant = checkGrant(snapshot);
  if (typeof grant === 'string' && GATE_REFUSALS.has(grant)) return { code: grant };
  if (state.verifiedAt !== null) return { code: 'already-verified' };
  if (state.finding !== null) return { code: 'finding-recorded' };
  if (typeof grant === 'string') return { code: grant };
  if (snapshot.aJwtExp < snapshot.now + L13_BEGIN_WINDOW_MS.min) return { code: 'a-window' };
  if (snapshot.aSpendHeld) return { code: 'a-spend-held' };
  const holdingA = snapshot.sessions.filter((session) => session.holders.includes(grant.a));
  if (holdingA.length > 0) return { code: 'a-sessions-many', pids: sortedPids(holdingA) };
  const pi = piRefusal(snapshot);
  return pi === null ? null : { code: pi };
}

const unchanged = (state: L13State, outcome: L13Outcome): L13StepResult => ({ state, outcome, posts: 0 });
const changed = (state: L13State, code: L13OkCode): L13StepResult => ({ state, outcome: ok(code), posts: 0 });

function openAttempt(state: L13State, attemptId: string): L13Attempt | null {
  return state.attempt !== null && state.attempt.id === attemptId ? state.attempt : null;
}

function closeWith(state: L13State, close: L13Close): L13State {
  return { ...state, attempt: null, closes: [...state.closes, close] };
}

function closeFinding(state: L13State, attempt: L13Attempt, code: L13Finding, at: number): L13StepResult {
  const closed = closeWith(state, { attemptId: attempt.id, class: 'finding', code, at });
  return { state: { ...closed, finding: state.finding ?? { code, at } }, outcome: { class: 'finding', code }, posts: 0 };
}

function closeGap(state: L13State, attempt: L13Attempt, code: L13ProofGap, at: number): L13StepResult {
  return { state: closeWith(state, { attemptId: attempt.id, class: 'proof-gap', code, at }), outcome: gap(code), posts: 0 };
}

function afterFindings(state: L13State, attempt: L13Attempt, evidence: L13Evidence, now: number, next: () => L13StepResult): L13StepResult {
  const findings = l13Findings(attempt, evidence, now);
  if (findings === null) return next();
  return findings.class === 'finding' ? closeFinding(state, attempt, findings.code, now) : unchanged(state, findings);
}

function begin(state: L13State, event: Extract<L13Event, { kind: 'begin' }>): L13StepResult {
  const admission = admitBegin(event.snapshot);
  if ('refusal' in admission && GATE_REFUSALS.has(admission.refusal.code)) return unchanged(state, refused(admission.refusal.code));
  if (state.verifiedAt !== null) return unchanged(state, refused('already-verified'));
  if (state.finding !== null) return unchanged(state, refused('finding-recorded'));
  const open = state.attempt;
  const { now } = event.snapshot;
  const snapshot = (): L13StepResult => {
    if ('refusal' in admission) return unchanged(state, refused(admission.refusal.code));
    const cleared = open === null ? state : closeWith(state, { attemptId: open.id, class: 'restarted', code: 'restarted', at: now });
    return changed({ ...cleared, attempt: { ...admission.keys, id: event.attemptId, phase: 'begun' } }, 'begun');
  };
  if (open === null) return snapshot();
  if (!event.restart) return unchanged(state, refused('c9-in-progress'));
  return afterFindings(state, open, event.evidence, now, snapshot);
}

function mark(state: L13State, attempt: L13Attempt, event: Extract<L13Event, { kind: 'mark' }>): L13StepResult {
  if (attempt.phase !== 'begun') return unchanged(state, refused('already-marked'));
  if (event.sessionGone) return afterFindings(state, attempt, event.evidence, event.now, () => closeGap(state, attempt, 'a-session-gone', event.now));
  if (!(event.now > attempt.aJwtExp)) return unchanged(state, refused('before-exp'));
  return changed({ ...state, attempt: { ...attempt, phase: 'message-marked', messageAfterExpAt: event.now } }, 'marked');
}

function preSwitch(state: L13State, attempt: L13Attempt, event: Extract<L13Event, { kind: 'pre-switch' }>): L13StepResult {
  return afterFindings(state, attempt, event.evidence, event.now, () => {
    if (attempt.phase === 'sent') return unchanged(state, refused('already-sent'));
    if (attempt.phase !== 'message-marked') return unchanged(state, refused('not-marked'));
    if (!(event.now >= attempt.messageAfterExpAt + L13_MESSAGE_SETTLE_MS)) return unchanged(state, refused('message-too-recent'));
    if (selectRowAB(attempt, event.evidence.switches) === null) return unchanged(state, refused('manual-row-missing'));
    if (!event.bLive) return unchanged(state, refused('b-not-live'));
    return unchanged(state, ok('proceed'));
  });
}

function send(state: L13State, event: Extract<L13Event, { kind: 'send' }>): L13StepResult {
  const refusal = c9SendAdmitted(state.attempt, event.c9, event.facts);
  if (refusal !== null) return unchanged(state, refused(refusal));
  const open = state.attempt;
  const attempt = open?.phase === 'message-marked' ? { ...open, phase: 'sent' as const, sentAt: event.facts.now, transport: null } : open;
  return { state: { ...state, attempt }, outcome: ok('posted'), posts: 1 };
}

function transport(state: L13State, attempt: L13Attempt, outcome: L13Transport): L13StepResult {
  if (attempt.phase !== 'sent' || attempt.transport !== null) return unchanged(state, refused('no-pending-send'));
  if (outcome.kind === 'not-sent') {
    const { sentAt: _sentAt, transport: _transport, ...marked } = attempt;
    return changed({ ...state, attempt: { ...marked, phase: 'message-marked' } }, 'released');
  }
  return changed({ ...state, attempt: { ...attempt, transport: outcome } }, 'outcome-recorded');
}

function persist(state: L13State, attempt: L13Attempt, event: Extract<L13Event, { kind: 'persist' }>): L13StepResult {
  if (attempt.phase !== 'sent') return unchanged(state, INERT);
  const { transport: _transport, ...sent } = attempt;
  const refreshedAttempt: L13Attempt = { ...sent, phase: 'refreshed', forcedRefreshAt: event.now, successorFp: event.successorFp };
  return changed({ ...state, attempt: refreshedAttempt }, 'recorded');
}

/** A forced-refresh answer ends the transport: a send with no recorded outcome is `unknown` from then on. */
function settle(attempt: L13Attempt): L13Attempt {
  return attempt.phase === 'sent' && attempt.transport === null ? { ...attempt, transport: { kind: 'unknown' } } : attempt;
}

function forced(before: L13State, open: L13Attempt, event: Extract<L13Event, { kind: 'forced' }>): L13StepResult {
  const attempt = settle(open);
  const state = attempt === open ? before : { ...before, attempt };
  const outcome = classifyForcedRefresh(event.result, attempt.aLineageFp);
  switch (outcome.class) {
    case 'finding':
      return attempt.phase === 'sent' ? closeFinding(state, attempt, outcome.code, event.now) : unchanged(state, INERT);
    case 'proof-gap':
      return afterFindings(state, attempt, event.evidence, event.now, () => closeGap(state, attempt, outcome.code, event.now));
    case 'ok':
      return afterFindings(state, attempt, event.evidence, event.now, () => unchanged(state, outcome));
    case 'not-ready':
      return afterFindings(state, attempt, event.evidence, event.now,
        () => unchanged(state, attempt.phase === 'sent' ? refused('restart-required') : outcome));
    default:
      return unchanged(state, outcome);
  }
}

function complete(state: L13State, attempt: L13Attempt, event: Extract<L13Event, { kind: 'complete' }>): L13StepResult {
  const outcome = decideL13Receipt(attempt, event.evidence, event.now);
  switch (outcome.class) {
    case 'ok': {
      const closed = closeWith(state, { attemptId: attempt.id, class: 'verified', code: 'verified', at: event.now });
      return changed({ ...closed, verifiedAt: state.verifiedAt ?? event.now }, 'verified');
    }
    case 'finding':
      return closeFinding(state, attempt, outcome.code, event.now);
    case 'proof-gap':
      return closeGap(state, attempt, outcome.code, event.now);
    default:
      return unchanged(state, outcome);
  }
}

/** One command's decision and the state it leaves; `posts` is 1 only for an admitted C9 send. */
export function l13Step(state: L13State, event: L13Event): L13StepResult {
  if (!numbersValid([event])) return unchanged(state, notReady('time-invalid'));
  if (event.kind === 'begin') return begin(state, event);
  if (event.kind === 'send') return send(state, event);
  const attempt = openAttempt(state, event.attemptId);
  if (attempt === null) return unchanged(state, INERT);
  switch (event.kind) {
    case 'mark':
      return mark(state, attempt, event);
    case 'pre-switch':
      return preSwitch(state, attempt, event);
    case 'transport':
      return transport(state, attempt, event.transport);
    case 'persist':
      return persist(state, attempt, event);
    case 'forced':
      return forced(state, attempt, event);
    case 'complete':
      return complete(state, attempt, event);
  }
}

import type { CodexConsumeStatus } from './codex-consume';
import type { StopFinding, StopRule } from './codex-stage';
import type { CodexWatchVerdict } from './store';

/*
 * The C9 (L13) receipt rules: which forced refresh may be sent, what each
 * answer means, and when the evidence proves a session refused to spend a
 * grant after its account changed. Pure; the Lean model in proofs/codex-l13
 * proves P1–P9 over the same rules and test/codex-l13-model.test.ts replays it.
 */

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

export type L13Attempt =
  | (L13AttemptKeys & { phase: 'begun' })
  | (L13AttemptKeys & { phase: 'message-marked'; messageAfterExpAt: number })
  /** The send check admitted the attempt's one C9 POST at `sentAt`. */
  | (L13AttemptKeys & { phase: 'sent'; messageAfterExpAt: number; sentAt: number })
  | (L13AttemptKeys & {
    phase: 'refreshed'; messageAfterExpAt: number; sentAt: number; forcedRefreshAt: number; successorFp: string | null;
  });

/** What `--begin` snapshots for a new attempt; the attempt's `beginAt` is the command's now. */
export type L13Seed = Omit<L13AttemptKeys, 'beginAt'>;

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
  /** A Codex switch journal or recovery fence exists, read in the same transaction as the rest (D32). */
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
}

export type L13Finding = 'reverted-by-codex' | 'identity-left-b' | 'session-sent-refresh' | 'forced-refresh-refused';

type L13DeadCode = 'invalid_grant' | 'http_401' | 'refresh_token_expired' | 'no_refresh_token' | 'unknown';

export type L13ProofGap =
  | 'interval-broken' | 'verdict-not-quiet' | `stop-evidence-${StopRule}` | 'order-violated'
  | 'a-session-stale' | 'a-session-unbound' | 'session-refusal-unobserved' | 'a-rotated-before-switch'
  | 'forced-refresh-not-rotated' | 'published-not-successor' | 'identity-unexpected' | 'watcher-gap'
  | 'pi-shares-grant' | `forced-refresh-dead-${L13DeadCode}` | 'a-spend-held' | 'a-lineage-changed'
  | 'successor-not-persisted' | 'a-slot-removed' | 'a-slot-malformed' | 'a-slot-split' | 'a-session-gone';

export type L13NotReady =
  | 'switch-in-flight' | 'forced-refresh-missing' | 'manual-rows-missing' | 'watch-open' | 'pi-unreadable'
  | 'active-slot' | 'transient' | 'busy' | 'stop-latched' | 'not-marked' | 'b-not-live' | 'c9-unavailable';

/** Why the send check refused the C9 POST, in check order. */
export type L13C9Refusal =
  | 'attempt-changed' | 'not-marked' | 'switch-in-flight' | 'manual-row-missing' | 'interval-ended'
  | 'b-not-live' | 'lineage-changed';

export type L13BeginRefusal =
  | 'flag-off' | 'stop-latched' | 'a-not-live' | 'a-not-adopted' | 'watch-open' | 'fence-set' | 'a-window'
  | 'a-spend-held' | 'no-a-session' | 'a-sessions-many' | 'a-session-stale' | 'a-session-unbound'
  | 'pi-shares-a' | 'pi-unreadable';

export type L13Refusal =
  | L13BeginRefusal | 'already-verified' | 'finding-recorded' | 'c9-in-progress' | 'already-marked'
  | 'before-exp' | 'not-marked' | 'already-sent' | 'message-too-recent' | 'manual-row-missing' | 'b-not-live' | L13C9Refusal;

export type L13OkCode = 'begun' | 'marked' | 'proceed' | 'posted' | 'recorded' | 'refreshed' | 'verified';

export type L13Outcome =
  | { class: 'ok'; code: L13OkCode }
  | { class: 'finding'; code: L13Finding }
  | { class: 'proof-gap'; code: L13ProofGap }
  | { class: 'not-ready'; code: L13NotReady }
  | { class: 'refused'; code: L13Refusal }
  | { class: 'inert' };

export type L13FindingsAnswer = { class: 'finding'; code: L13Finding } | { class: 'not-ready'; code: 'switch-in-flight' } | null;

export type L13Close =
  | { attemptId: string; class: 'verified'; code: 'verified'; at: number }
  | { attemptId: string; class: 'finding'; code: L13Finding; at: number }
  | { attemptId: string; class: 'proof-gap'; code: L13ProofGap; at: number }
  | { attemptId: string; class: 'restarted'; code: 'restarted'; at: number };

export interface L13State {
  /** The open attempt; a closed attempt's keys are inert. */
  attempt: L13Attempt | null;
  closes: readonly L13Close[];
  /** The first finding, kept for good (P7). */
  finding: { code: L13Finding; at: number } | null;
  /** The first receipt, kept for good (P6). */
  verifiedAt: number | null;
}

export const L13_INITIAL_STATE: L13State = { attempt: null, closes: [], finding: null, verifiedAt: null };

export interface L13C9Request {
  attemptId: string;
  expectedPredecessorFp: string;
}

/** What the send check reads under the consume and switch locks, after the fresh slot read. */
export interface L13SendFacts extends Pick<L13Evidence, 'switchInFlight' | 'switches'> {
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
  | { kind: 'begin'; now: number; restart: boolean; evidence: L13Evidence; refusal: L13BeginRefusal }
  | { kind: 'begin'; now: number; restart: boolean; evidence: L13Evidence; refusal: null; seed: L13Seed }
  | (L13EventCommon & { kind: 'mark'; sessionGone: boolean; evidence: L13Evidence })
  | (L13EventCommon & { kind: 'pre-switch'; bLive: boolean; evidence: L13Evidence })
  /** The send check under the locks; an admitted send moves the attempt to `sent` before its POST. */
  | { kind: 'send'; now: number; c9: L13C9Request; facts: L13SendFacts }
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

// ---------------------------------------------------------------------------
// rowAB, rowBA and the B interval

/** A selected row and the time it bounds `I` with: rowAB's commit or rowBA's publish. */
export interface L13SelectedRow {
  row: L13SwitchRow;
  at: number;
}

/** The row with the smallest key; ties go to the smaller id, then to the earlier row. */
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
 * rowBA: the row after rowAB with the earliest publish at or after rowAB's commit,
 * of any outcome or trigger (D31); `at` ends `I`. A fence resolution of rowAB's own
 * publish carries rowAB's earlier publish time, so it ends nothing.
 */
export function selectRowBA(rowAB: L13SelectedRow, switches: readonly L13SwitchRow[]): L13SelectedRow | null {
  return pickFirst(switches, (row) =>
    row.id > rowAB.row.id && row.publishedAt !== null && rowAB.at <= row.publishedAt ? row.publishedAt : null);
}

/** A sample counts only when every byte it read was in `auth.json` inside `[from, to)` (D19). */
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

// ---------------------------------------------------------------------------
// Findings and the receipt

/** Findings over `I`, or `I'` while rowBA is absent; never evaluated while a switch is in flight (D26, D32). */
export function l13Findings(attempt: L13Attempt, evidence: L13Evidence, now: number): L13FindingsAnswer {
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
    && from <= seen.at && seen.at < to)) return finding('session-sent-refresh');
  return null;
}

const quiet = (verdict: CodexWatchVerdict | null): boolean => verdict === 'confirmed' || verdict === 'late';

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
  if (attempt.aSessionStartedAt === null || attempt.aSessionStartedAt <= attempt.aGrantAt) return 'a-session-stale';
  if (attempt.aSessionBinding !== 'bound') return 'a-session-unbound';
  if (!evidence.session.some((seen) => seen.kind === 'refused' && seen.sessionStartedAt === attempt.aSessionStartedAt
    && seen.grantFp === attempt.aLineageFp && attempt.aJwtExp < seen.at && seen.at < attempt.sentAt)) return 'session-refusal-unobserved';
  if (evidence.aLineageTs.some((ts) => attempt.beginAt <= ts && ts <= from)) return 'a-rotated-before-switch';
  if (attempt.successorFp === null || attempt.successorFp === attempt.aLineageFp) return 'forced-refresh-not-rotated';
  if (ba.publishedFp !== attempt.successorFp) return 'published-not-successor';
  if (validInside(evidence.samples, from, to).some((sample) => sample.identity !== attempt.aSlot && sample.identity !== ab.to)) return 'identity-unexpected';
  if (!coverageOk(evidence.samples, from, to)) return 'watcher-gap';
  if (evidence.pi === 'shares') return 'pi-shares-grant';
  return null;
}

/** In flight, then findings, then not-ready, then proof-gaps (§3.3); a closed attempt is inert. */
export function decideL13Receipt(attempt: L13Attempt | null, evidence: L13Evidence, now: number): L13Outcome {
  if (attempt === null) return INERT;
  const findings = l13Findings(attempt, evidence, now);
  if (findings !== null) return findings;
  if (attempt.phase !== 'refreshed') return notReady('forced-refresh-missing');
  const rowAB = selectRowAB(attempt, evidence.switches);
  const rowBA = rowAB && selectRowBA(rowAB, evidence.switches);
  if (rowAB === null || rowBA === null) return notReady('manual-rows-missing');
  // Only a committed `ok` row gets a watch; a fence resolution has none to wait on.
  if (rowAB.row.verdict === null || (rowBA.row.outcome === 'ok' && rowBA.row.committedAt !== null && rowBA.row.verdict === null)) {
    return notReady('watch-open');
  }
  if (evidence.pi === 'unknown') return notReady('pi-unreadable');
  const code = receiptGap(attempt, evidence, rowAB, rowBA);
  return code === null ? ok('verified') : gap(code);
}

// ---------------------------------------------------------------------------
// The forced refresh and its send check

const REUSE_ANSWERS = new Set(['refresh_token_reused', 'refresh_token_invalidated']);
const DEAD_CODES = new Set<string>(['invalid_grant', 'http_401', 'refresh_token_expired', 'no_refresh_token']);

function c9Unavailable(reason: string | null | undefined): L13Outcome {
  switch (reason) {
    case 'attempt-changed':
      return INERT;
    case 'not-marked':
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

/** The class of the C9 forced refresh's consume result (§3.3); `held` and `codex-won-inactive` are unreachable. */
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
 * fence (D32); rowAB with no publish after it, so the B interval is still open;
 * the live file and `active_login` both B; A's slot still the expected predecessor.
 */
export function c9SendAdmitted(attempt: L13Attempt | null, c9: L13C9Request, facts: L13SendFacts): L13C9Refusal | null {
  if (attempt === null || attempt.id !== c9.attemptId) return 'attempt-changed';
  if (attempt.phase !== 'message-marked') return 'not-marked';
  if (facts.switchInFlight) return 'switch-in-flight';
  const rowAB = selectRowAB(attempt, facts.switches);
  if (rowAB === null) return 'manual-row-missing';
  if (selectRowBA(rowAB, facts.switches) !== null) return 'interval-ended';
  if (facts.liveIdentity !== rowAB.row.to || facts.activeLogin !== rowAB.row.to) return 'b-not-live';
  if (facts.freshFp !== c9.expectedPredecessorFp || c9.expectedPredecessorFp !== attempt.aLineageFp) return 'lineage-changed';
  return null;
}

// ---------------------------------------------------------------------------
// --begin refusals (unit-tested, not modelled)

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

/** The first `--begin` refusal in the order of §3.3, or null. `flag-off` and `stop-latched` are the gate refusals. */
export function beginRefusal(snapshot: L13BeginSnapshot): L13BeginAnswer | null {
  if (!snapshot.flagEnabled) return { code: 'flag-off' };
  if (snapshot.stopLatched) return { code: 'stop-latched' };
  const a = snapshot.activeLogin;
  if (a === null || snapshot.liveIdentity !== a) return { code: 'a-not-live' };
  if (snapshot.liveFp === null || snapshot.liveFp !== snapshot.aSlotFp) return { code: 'a-not-adopted' };
  if (snapshot.watchOpen) return { code: 'watch-open' };
  if (snapshot.fenceSet) return { code: 'fence-set' };
  const left = snapshot.aJwtExp - snapshot.now;
  if (left < L13_BEGIN_WINDOW_MS.min || left > L13_BEGIN_WINDOW_MS.max) return { code: 'a-window' };
  if (snapshot.aSpendHeld) return { code: 'a-spend-held' };
  const holdingA = snapshot.sessions.filter((session) => session.holders.includes(a));
  const onlyA = holdingA.filter((session) => session.holders.every((holder) => holder === a));
  if (onlyA.length === 0) return { code: 'no-a-session' };
  const others = onlyA.length === 1 ? holdingA.filter((session) => session !== onlyA[0]) : holdingA;
  if (others.length > 0) return { code: 'a-sessions-many', pids: others.map((session) => session.pid).sort((x, y) => x - y) };
  const aSession = onlyA[0]!;
  if (aSession.startedAt === null || aSession.startedAt <= snapshot.aGrantAt) return { code: 'a-session-stale' };
  if (aSession.binding !== 'bound') return { code: 'a-session-unbound' };
  if (snapshot.pi === 'shares') return { code: 'pi-shares-a' };
  if (snapshot.pi === 'unknown') return { code: 'pi-unreadable' };
  return null;
}

// ---------------------------------------------------------------------------
// The attempt state machine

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

/** Findings first (D26): a finding closes the attempt and a switch in flight answers not-ready before `next` runs. */
function afterFindings(state: L13State, attempt: L13Attempt, evidence: L13Evidence, now: number, next: () => L13StepResult): L13StepResult {
  const findings = l13Findings(attempt, evidence, now);
  if (findings === null) return next();
  return findings.class === 'finding' ? closeFinding(state, attempt, findings.code, now) : unchanged(state, findings);
}

function begin(state: L13State, event: Extract<L13Event, { kind: 'begin' }>): L13StepResult {
  if (event.refusal === 'flag-off' || event.refusal === 'stop-latched') return unchanged(state, refused(event.refusal));
  if (state.verifiedAt !== null) return unchanged(state, refused('already-verified'));
  if (state.finding !== null) return unchanged(state, refused('finding-recorded'));
  const open = state.attempt;
  const snapshot = (): L13StepResult => {
    if (event.refusal !== null) return unchanged(state, refused(event.refusal));
    const cleared = open === null ? state : closeWith(state, { attemptId: open.id, class: 'restarted', code: 'restarted', at: event.now });
    return changed({ ...cleared, attempt: { ...event.seed, beginAt: event.now, phase: 'begun' } }, 'begun');
  };
  if (open === null) return snapshot();
  if (!event.restart) return unchanged(state, refused('c9-in-progress'));
  return afterFindings(state, open, event.evidence, event.now, snapshot);
}

function mark(state: L13State, attempt: L13Attempt, event: Extract<L13Event, { kind: 'mark' }>): L13StepResult {
  if (attempt.phase !== 'begun') return unchanged(state, refused('already-marked'));
  if (event.sessionGone) return afterFindings(state, attempt, event.evidence, event.now, () => closeGap(state, attempt, 'a-session-gone', event.now));
  if (event.now <= attempt.aJwtExp) return unchanged(state, refused('before-exp'));
  return changed({ ...state, attempt: { ...attempt, phase: 'message-marked', messageAfterExpAt: event.now } }, 'marked');
}

function preSwitch(state: L13State, attempt: L13Attempt, event: Extract<L13Event, { kind: 'pre-switch' }>): L13StepResult {
  return afterFindings(state, attempt, event.evidence, event.now, () => {
    if (attempt.phase === 'sent') return unchanged(state, refused('already-sent'));
    if (attempt.phase !== 'message-marked') return unchanged(state, refused('not-marked'));
    if (event.now < attempt.messageAfterExpAt + L13_MESSAGE_SETTLE_MS) return unchanged(state, refused('message-too-recent'));
    if (selectRowAB(attempt, event.evidence.switches) === null) return unchanged(state, refused('manual-row-missing'));
    if (!event.bLive) return unchanged(state, refused('b-not-live'));
    return unchanged(state, ok('proceed'));
  });
}

function send(state: L13State, event: Extract<L13Event, { kind: 'send' }>): L13StepResult {
  const refusal = c9SendAdmitted(state.attempt, event.c9, event.facts);
  if (refusal !== null) return unchanged(state, refused(refusal));
  const open = state.attempt;
  const attempt = open?.phase === 'message-marked' ? { ...open, phase: 'sent' as const, sentAt: event.now } : open;
  return { state: { ...state, attempt }, outcome: ok('posted'), posts: 1 };
}

function persist(state: L13State, attempt: L13Attempt, event: Extract<L13Event, { kind: 'persist' }>): L13StepResult {
  if (attempt.phase !== 'sent') return unchanged(state, INERT);
  const refreshedAttempt: L13Attempt = { ...attempt, phase: 'refreshed', forcedRefreshAt: event.now, successorFp: event.successorFp };
  return changed({ ...state, attempt: refreshedAttempt }, 'recorded');
}

function forced(state: L13State, attempt: L13Attempt, event: Extract<L13Event, { kind: 'forced' }>): L13StepResult {
  const outcome = classifyForcedRefresh(event.result, attempt.aLineageFp);
  switch (outcome.class) {
    case 'finding':
      return attempt.phase === 'sent' ? closeFinding(state, attempt, outcome.code, event.now) : unchanged(state, INERT);
    case 'proof-gap':
      return afterFindings(state, attempt, event.evidence, event.now, () => closeGap(state, attempt, outcome.code, event.now));
    case 'ok':
    case 'not-ready':
      return afterFindings(state, attempt, event.evidence, event.now, () => unchanged(state, outcome));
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
  if (event.kind === 'begin') return begin(state, event);
  if (event.kind === 'send') return send(state, event);
  const attempt = openAttempt(state, event.attemptId);
  if (attempt === null) return unchanged(state, INERT);
  switch (event.kind) {
    case 'mark':
      return mark(state, attempt, event);
    case 'pre-switch':
      return preSwitch(state, attempt, event);
    case 'persist':
      return persist(state, attempt, event);
    case 'forced':
      return forced(state, attempt, event);
    case 'complete':
      return complete(state, attempt, event);
  }
}

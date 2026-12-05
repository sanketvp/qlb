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

interface L13AttemptKeys {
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
  | (L13AttemptKeys & { phase: 'refreshed'; messageAfterExpAt: number; forcedRefreshAt: number; successorFp: string | null });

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

/** A trusted, redacted observation of the A session's own refresh decision for A's expired grant. */
export type L13SessionObservation =
  | { kind: 'unobserved' }
  | { kind: 'refused'; at: number }
  | { kind: 'sent'; at: number };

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
  session: L13SessionObservation;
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
  | 'before-exp' | 'not-marked' | 'message-too-recent' | 'manual-row-missing' | 'b-not-live' | L13C9Refusal;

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
export interface L13SendFacts {
  freshFp: string;
  activeLogin: string | null;
  liveIdentity: string | null;
  evidence: L13Evidence;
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
  | { kind: 'send'; c9: L13C9Request; facts: L13SendFacts }
  /** The consume path's persist transaction writing the receipt keys. */
  | (L13EventCommon & { kind: 'persist'; successorFp: string })
  | (L13EventCommon & { kind: 'forced'; result: L13ConsumeResult; evidence: L13Evidence })
  | (L13EventCommon & { kind: 'complete'; evidence: L13Evidence });

export interface L13StepResult {
  state: L13State;
  outcome: L13Outcome;
  posts: 0 | 1;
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

interface Selected {
  row: L13SwitchRow;
  at: number;
}

const unbuilt = (): never => {
  throw new Error('not implemented');
};

export const selectRowAB = (_attempt: L13Attempt, _switches: readonly L13SwitchRow[]): Selected | null => unbuilt();
export const selectRowBA = (_rowAB: L13SwitchRow, _switches: readonly L13SwitchRow[]): Selected | null => unbuilt();
export const insideInterval = (_sample: L13Sample, _from: number, _to: number): boolean => unbuilt();
export const coverageOk = (_samples: readonly L13Sample[], _from: number, _to: number, _maxGapMs = L13_MAX_SAMPLE_GAP_MS): boolean => unbuilt();
export const l13Findings = (_attempt: L13Attempt, _evidence: L13Evidence, _now: number): L13FindingsAnswer => unbuilt();
export const decideL13Receipt = (_attempt: L13Attempt | null, _evidence: L13Evidence, _now: number): L13Outcome => unbuilt();
export const classifyForcedRefresh = (_result: L13ConsumeResult, _aLineageFp: string): L13Outcome => unbuilt();
export const c9SendAdmitted = (_attempt: L13Attempt | null, _c9: L13C9Request, _facts: L13SendFacts): L13C9Refusal | null => unbuilt();
export const beginRefusal = (_snapshot: L13BeginSnapshot): L13BeginAnswer | null => unbuilt();
export const l13Step = (_state: L13State, _event: L13Event): L13StepResult => unbuilt();

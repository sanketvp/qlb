import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import type { CodexConsumeStatus } from '../src/codex-consume';
import type { StopRule } from '../src/codex-stage';
import type { CodexWatchVerdict } from '../src/store';
import {
  L13_BEGIN_WINDOW_MS,
  L13_INITIAL_STATE,
  c9SendAdmitted,
  classifyForcedRefresh,
  decideL13Receipt,
  beginRefusal,
  launchRefusal,
  l13Step,
  type L13Attempt,
  type L13AttemptKeys,
  type L13BeginAnswer,
  type L13BeginSnapshot,
  type L13C9Request,
  type L13Close,
  type L13ConsumeResult,
  type L13Event,
  type L13Evidence,
  type L13Outcome,
  type L13SendFacts,
  type L13State,
  type L13Transport,
} from '../src/codex-l13';

type ModelRow = {
  id: number; ts: number; publishedAt: number | null; committedAt: number | null; trigger: string; outcome: string;
  from: number | null; to: number; publishedFp: number | null; adoptedExternal: boolean; verdict: CodexWatchVerdict | null;
};
type ModelSample = { readStart: number; readEnd: number; valid: boolean; identity: number | null };
type ModelObservation = { sessionStartedAt: number; grantFp: number; kind: 'refused' | 'sent'; at: number };
type ModelEvidence = {
  switchInFlight: boolean; switches: ModelRow[]; stop: StopRule | null; samples: ModelSample[]; aLineage: number[];
  pi: L13Evidence['pi']; session: ModelObservation[]; sessionCoveredTo: number;
};
type EvidenceRef = string | ModelEvidence;
type ModelKeys = {
  id: number; beginAt: number; aSlot: number; aLineageFp: number; aGrantAt: number; aJwtExp: number;
  aSessionStartedAt: number | null; aSessionBinding: L13Attempt['aSessionBinding'];
};
type ModelAttempt =
  | ModelKeys & { phase: 'begun' }
  | ModelKeys & { phase: 'message-marked'; messageAfterExpAt: number }
  | ModelKeys & { phase: 'sent'; messageAfterExpAt: number; sentAt: number; transport: L13Transport | null }
  | ModelKeys & { phase: 'refreshed'; messageAfterExpAt: number; sentAt: number; forcedRefreshAt: number; successorFp: number | null };
type ModelSession = { pid: number; holders: number[]; startedAt: number | null; binding: L13Attempt['aSessionBinding'] };
type ModelSnapshot = Omit<L13BeginSnapshot, 'liveIdentity' | 'activeLogin' | 'liveFp' | 'aSlotFp' | 'sessions'> & {
  liveIdentity: number | null; activeLogin: number | null; liveFp: number | null; aSlotFp: number | null; sessions: ModelSession[];
};
type ModelConsume = { status: CodexConsumeStatus; reason?: string | null; c9Recorded?: boolean; successorFp?: number | null };
type ModelFacts = { now: number; expectedFp: number; freshFp: number; activeLogin: number | null; liveIdentity: number | null; evidence: EvidenceRef };
type ModelEvent =
  | { kind: 'begin'; attemptId: number; restart: boolean; snapshot: ModelSnapshot; evidence: EvidenceRef }
  | { kind: 'mark'; attemptId: number; now: number; sessionGone: boolean; evidence: EvidenceRef }
  | { kind: 'pre-switch'; attemptId: number; now: number; bLive: boolean; evidence: EvidenceRef }
  | { kind: 'send'; attemptId: number; facts: ModelFacts }
  | { kind: 'transport'; attemptId: number; transport: L13Transport }
  | { kind: 'persist'; attemptId: number; successorFp: number; now: number }
  | { kind: 'forced'; attemptId: number; now: number; result: ModelConsume; evidence: EvidenceRef }
  | { kind: 'complete'; attemptId: number; now: number; evidence: EvidenceRef };
type ModelOutcome = { class: L13Outcome['class'] | 'unreachable'; code?: string };
type ModelClose = { attemptId: number; class: L13Close['class']; code: string; at: number };
type ModelState = { attempt: ModelAttempt | null; closes: ModelClose[]; finding: { code: string; at: number } | null; verifiedAt: number | null };

type DecideCase = { rule: 'decide'; name: string; input: { attempt: ModelAttempt | null; evidence: EvidenceRef; now: number }; expected: ModelOutcome };
type ClassifyCase = { rule: 'classify'; input: { result: ModelConsume; aLineageFp: number }; expected: ModelOutcome };
type AdmitCase = { rule: 'admit'; input: { attempt: ModelAttempt | null; attemptId: number; facts: ModelFacts }; expected: string | null };
type BeginCase = { rule: 'begin'; name: string; input: ModelSnapshot; expected: L13BeginAnswer | null };
type TraceCase = {
  rule: 'trace'; name: string; input: { events: ModelEvent[] };
  expected: { steps: { outcome: ModelOutcome; posts: number }[]; state: ModelState };
};
type Case = DecideCase | ClassifyCase | AdmitCase | BeginCase | TraceCase;

const fixture = JSON.parse(readFileSync(join(process.cwd(), 'test/fixtures/codex-l13-model-cases.json'), 'utf8')) as {
  evidence: Record<string, ModelEvidence>;
  cases: Case[];
};
const cases = fixture.cases;
const ofRule = <R extends Case['rule']>(rule: R) => cases.filter((entry): entry is Extract<Case, { rule: R }> => entry.rule === rule);

const slot = (n: number): string => `acct-l13-${n}`;
const fp = (n: number): string => `fp-l13-${n}`;
const attemptId = (n: number): string => `attempt-l13-${n}`;
const orNull = <T, U>(value: T | null, map: (value: T) => U): U | null => (value === null ? null : map(value));

function evidence(ref: EvidenceRef): L13Evidence {
  const model = typeof ref === 'string' ? fixture.evidence[ref] : ref;
  assert.ok(model, `named evidence ${String(ref)}`);
  return {
    switchInFlight: model.switchInFlight,
    switches: model.switches.map((row) => ({
      ...row, from: orNull(row.from, slot), to: slot(row.to), publishedFp: orNull(row.publishedFp, fp),
    })),
    stop: orNull(model.stop, (rule) => ({ pointer: 'switch_log:1', rule, ts: 0 })),
    samples: model.samples.map((sample) => ({ ...sample, identity: orNull(sample.identity, slot) })),
    aLineageTs: model.aLineage,
    pi: model.pi,
    session: model.session.map((seen) => ({ ...seen, grantFp: fp(seen.grantFp) })),
    sessionCoveredTo: model.sessionCoveredTo,
  };
}

function snapshot(model: ModelSnapshot): L13BeginSnapshot {
  return {
    ...model, liveIdentity: orNull(model.liveIdentity, slot), activeLogin: orNull(model.activeLogin, slot),
    liveFp: orNull(model.liveFp, fp), aSlotFp: orNull(model.aSlotFp, fp),
    sessions: model.sessions.map((session) => ({ ...session, holders: session.holders.map(slot) })),
  };
}

function keys(model: ModelKeys): L13AttemptKeys {
  return {
    id: attemptId(model.id), beginAt: model.beginAt, aSlot: slot(model.aSlot), aLineageFp: fp(model.aLineageFp),
    aGrantAt: model.aGrantAt, aJwtExp: model.aJwtExp, aSessionStartedAt: model.aSessionStartedAt,
    aSessionBinding: model.aSessionBinding,
  };
}

function attempt(model: ModelAttempt | null): L13Attempt | null {
  if (model === null) return null;
  switch (model.phase) {
    case 'begun':
      return { ...keys(model), phase: 'begun' };
    case 'message-marked':
      return { ...keys(model), phase: 'message-marked', messageAfterExpAt: model.messageAfterExpAt };
    case 'sent':
      assert.notEqual(model.transport?.kind, 'not-sent', 'a sent attempt never holds not-sent');
      return {
        ...keys(model), phase: 'sent', messageAfterExpAt: model.messageAfterExpAt, sentAt: model.sentAt,
        transport: model.transport as Exclude<L13Transport, { kind: 'not-sent' }> | null,
      };
    case 'refreshed':
      return {
        ...keys(model), phase: 'refreshed', messageAfterExpAt: model.messageAfterExpAt, sentAt: model.sentAt,
        forcedRefreshAt: model.forcedRefreshAt, successorFp: orNull(model.successorFp, fp),
      };
  }
}

function consumeVariants(model: ModelConsume): L13ConsumeResult[] {
  const result: L13ConsumeResult = { ...model, successorFp: model.successorFp === undefined ? undefined : orNull(model.successorFp, fp) };
  if (model.reason !== null) return [result];
  return [{ ...result, reason: undefined }, result, { ...result, reason: 'reason-l13-unknown' }];
}

function send(id: number, model: ModelFacts): { c9: L13C9Request; facts: L13SendFacts } {
  const { switchInFlight, switches } = evidence(model.evidence);
  return {
    c9: { attemptId: attemptId(id), expectedPredecessorFp: fp(model.expectedFp) },
    facts: {
      now: model.now, freshFp: fp(model.freshFp), activeLogin: orNull(model.activeLogin, slot), liveIdentity: orNull(model.liveIdentity, slot),
      switchInFlight, switches,
    },
  };
}

function event(model: ModelEvent): L13Event {
  switch (model.kind) {
    case 'begin':
      return {
        kind: 'begin', attemptId: attemptId(model.attemptId), restart: model.restart, snapshot: snapshot(model.snapshot),
        evidence: evidence(model.evidence),
      };
    case 'mark':
      return { kind: 'mark', attemptId: attemptId(model.attemptId), now: model.now, sessionGone: model.sessionGone, evidence: evidence(model.evidence) };
    case 'pre-switch':
      return { kind: 'pre-switch', attemptId: attemptId(model.attemptId), now: model.now, bLive: model.bLive, evidence: evidence(model.evidence) };
    case 'send':
      return { kind: 'send', ...send(model.attemptId, model.facts) };
    case 'transport':
      return { kind: 'transport', attemptId: attemptId(model.attemptId), transport: model.transport };
    case 'persist':
      return { kind: 'persist', attemptId: attemptId(model.attemptId), successorFp: fp(model.successorFp), now: model.now };
    case 'forced':
      return { kind: 'forced', attemptId: attemptId(model.attemptId), now: model.now, result: consumeVariants(model.result)[0]!, evidence: evidence(model.evidence) };
    case 'complete':
      return { kind: 'complete', attemptId: attemptId(model.attemptId), now: model.now, evidence: evidence(model.evidence) };
  }
}

function state(model: ModelState): L13State {
  return {
    attempt: attempt(model.attempt),
    closes: model.closes.map((close) => ({ ...close, attemptId: attemptId(close.attemptId) }) as L13Close),
    finding: model.finding as L13State['finding'],
    verifiedAt: model.verifiedAt,
  };
}

const outcome = (model: ModelOutcome): L13Outcome => model as L13Outcome;

test('the committed fixture covers every receipt row, consume status, send refusal, begin refusal and step', () => {
  const decides = ofRule('decide');
  assert.deepEqual(new Set(decides.map((entry) => entry.expected.code ?? entry.expected.class)), new Set([
    'inert', 'verified', 'reverted-by-codex', 'identity-left-b', 'session-sent-refresh',
    'switch-in-flight', 'forced-refresh-missing', 'manual-rows-missing', 'watch-open', 'pi-unreadable', 'session-log-behind',
    'interval-broken', 'verdict-not-quiet', 'order-violated', 'a-session-stale', 'a-session-unbound',
    'session-refusal-unobserved', 'a-rotated-before-switch', 'forced-refresh-not-rotated', 'published-adopted-external', 'published-not-successor',
    'identity-unexpected', 'watcher-gap', 'pi-shares-grant',
    'stop-evidence-forced-relogin', 'stop-evidence-half-finished-switch', 'stop-evidence-unconfirmed-switch',
    'stop-evidence-unexplained-refusal', 'stop-evidence-unrecognized-row', 'stop-evidence-recorded-stop',
  ]));
  const statuses: CodexConsumeStatus[] = [
    'refreshed', 'fresh', 'held', 'busy', 'active-slot', 'c9-unavailable', 'dead', 'superseded', 'codex-won-inactive',
    'transient', 'stashed', 'stashed-lock-lost', 'successor-unpersisted', 'slot-removed', 'slot-malformed', 'slot-split',
    'switch-in-flight', 'stop-latched', 'spend-held',
  ];
  assert.deepEqual(new Set(ofRule('classify').map((entry) => entry.input.result.status)), new Set(statuses));
  assert.deepEqual(new Set(ofRule('admit').map((entry) => entry.expected)), new Set([
    null, 'attempt-changed', 'not-marked', 'message-too-recent', 'switch-in-flight', 'manual-row-missing', 'interval-ended', 'b-not-live', 'lineage-changed',
  ]));
  assert.deepEqual(new Set(ofRule('begin').map((entry) => entry.expected?.code ?? null)), new Set([
    null, 'flag-off', 'stop-latched', 'a-not-live', 'a-not-adopted', 'watch-open', 'fence-set', 'a-window', 'a-spend-held',
    'no-a-session', 'a-sessions-many', 'a-session-stale', 'a-session-unbound', 'pi-shares-a', 'pi-unreadable',
  ]));
  const traces = ofRule('trace');
  assert.deepEqual(new Set(traces.flatMap((entry) => entry.input.events.map((step) => step.kind))),
    new Set(['begin', 'mark', 'pre-switch', 'send', 'transport', 'persist', 'forced', 'complete']));
  assert.deepEqual(new Set(traces.flatMap((entry) => entry.input.events.flatMap((step) => step.kind === 'transport' ? [step.transport.kind] : []))),
    new Set(['not-sent', 'reached', 'unknown']));
  const transportOutcomes = traces.flatMap((entry) => entry.input.events.flatMap((step, index) =>
    step.kind === 'transport' ? [entry.expected.steps[index]!.outcome.code ?? entry.expected.steps[index]!.outcome.class] : []));
  assert.deepEqual(new Set(transportOutcomes), new Set(['released', 'outcome-recorded', 'no-pending-send', 'inert']));
  const names = new Set(traces.map((entry) => entry.name));
  for (const name of ['witness: happy', 'witness: reuse answer', 'witness: straddle rowBA', "witness: A inside I' at pre-switch",
    "witness: A inside I' at complete", "witness: A inside I' at restart", 'witness: switch in flight, then recovered',
    'sol: both clients refreshed', 'sol: session sent its refresh', 'sol: session under another CODEX_HOME',
    'sol: B to C between pre-switch and the locked send', 'sol: CAS miss with healthy locks', 'lock lost: restart during the POST',
    "opus: a fence copy of rowAB's publish keeps the findings", 'sol: a 429 after the send is terminal; the retry makes no POST',
    "sol: a not-sent after the 429's restart-required is refused", 'a not-sent after a recorded 429 is refused',
    'a proven no-send rearms the attempt; the retry makes its one POST',
    'an unknown outcome, then spend-held: the token is never resent', 'sol: --complete with a session log read before the send']) {
    assert.ok(names.has(name), `trace ${name}`);
  }
  assert.equal(traces.length, 1028, 'the named traces, every insertion into and replacement in the happy trace, every pair after a begin');
});

test('every Lean receipt decision matches decideL13Receipt', () => {
  for (const entry of ofRule('decide')) {
    const actual = decideL13Receipt(attempt(entry.input.attempt), evidence(entry.input.evidence), entry.input.now);
    assert.deepEqual(actual, outcome(entry.expected), entry.name);
  }
});

test('every Lean forced-refresh class matches classifyForcedRefresh', () => {
  for (const entry of ofRule('classify')) {
    for (const result of consumeVariants(entry.input.result)) {
      const label = JSON.stringify(result);
      if (entry.expected.class === 'unreachable') {
        assert.throws(() => classifyForcedRefresh(result, fp(entry.input.aLineageFp)), /allowHeld/, label);
      } else {
        assert.deepEqual(classifyForcedRefresh(result, fp(entry.input.aLineageFp)), outcome(entry.expected), label);
      }
    }
  }
});

test('every Lean send check matches c9SendAdmitted', () => {
  for (const entry of ofRule('admit')) {
    const { c9, facts } = send(entry.input.attemptId, entry.input.facts);
    const actual = c9SendAdmitted(attempt(entry.input.attempt), c9, facts);
    assert.equal(actual, entry.expected, JSON.stringify(entry.input));
  }
});

test('every Lean begin check matches beginRefusal', () => {
  for (const entry of ofRule('begin')) {
    assert.deepEqual(beginRefusal(snapshot(entry.input)), entry.expected, entry.name);
  }
});

/** `--launch` checks begin's gate and A's grant in begin's order, then refuses any process that may already hold A. */
const LAUNCH_SHARES = new Set(['time-invalid', 'flag-off', 'stop-latched', 'a-not-live', 'a-not-adopted', 'watch-open', 'fence-set']);

test('every Lean begin case gives launchRefusal begin\'s gate answer and its too-late a-window, and an admitted begin\'s pane refuses a second launch', () => {
  let shared = 0;
  let tooLate = 0;
  let admitted = 0;
  for (const entry of ofRule('begin')) {
    const input = snapshot(entry.input);
    const begin = beginRefusal(input);
    const launch = launchRefusal(L13_INITIAL_STATE, input);
    if (begin !== null && LAUNCH_SHARES.has(begin.code)) {
      shared += 1;
      assert.deepEqual(launch, begin, entry.name);
    } else if (begin?.code === 'a-window' && input.aJwtExp < input.now + L13_BEGIN_WINDOW_MS.min) {
      tooLate += 1;
      assert.deepEqual(launch, begin, entry.name);
    } else if (begin === null) {
      admitted += 1;
      const holdingA = input.sessions.filter((session) => session.holders.includes(input.activeLogin!)).map((session) => session.pid);
      assert.deepEqual(launch, { code: 'a-sessions-many', pids: holdingA.sort((x, y) => x - y) }, entry.name);
    }
  }
  assert.ok(shared > 0 && tooLate > 0 && admitted > 0, `the fixture exercises each (shared ${shared}, too late ${tooLate}, admitted ${admitted})`);
});

test('every Lean trace gives the same outcomes, POST counts and final state in l13Step', () => {
  for (const entry of ofRule('trace')) {
    let current: L13State = L13_INITIAL_STATE;
    entry.input.events.forEach((step, index) => {
      const result = l13Step(current, event(step));
      const expected = entry.expected.steps[index]!;
      assert.deepEqual({ outcome: result.outcome, posts: result.posts }, { outcome: outcome(expected.outcome), posts: expected.posts },
        `${entry.name} step ${index + 1} (${step.kind})`);
      current = result.state;
    });
    assert.deepEqual(current, state(entry.expected.state), `${entry.name} final state`);
  }
});

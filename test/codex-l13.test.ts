import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { StopRule } from '../src/codex-stage';
import {
  L13_INITIAL_STATE,
  beginRefusal,
  c9SendAdmitted,
  classifyForcedRefresh,
  coverageOk,
  decideL13Receipt,
  insideInterval,
  l13Step,
  type L13Attempt,
  type L13AttemptKeys,
  type L13BeginSnapshot,
  type L13ConsumeResult,
  type L13Event,
  type L13Evidence,
  type L13Outcome,
  type L13Sample,
  type L13SendFacts,
  type L13SessionObservation,
  type L13State,
  type L13SwitchRow,
} from '../src/codex-l13';

const A = 'acct-a';
const B = 'acct-b';
const C = 'acct-c';
const FP_A = 'fp-a';
const FP_NEXT = 'fp-a-next';
const NOW = 200_000;

const rowAB: L13SwitchRow = {
  id: 21, ts: 110_000, publishedAt: 109_000, committedAt: 110_000, trigger: 'manual', outcome: 'ok',
  from: A, to: B, publishedFp: 'fp-b', verdict: 'confirmed',
};
const rowBA: L13SwitchRow = {
  id: 22, ts: 191_000, publishedAt: 190_000, committedAt: 191_000, trigger: 'manual', outcome: 'ok',
  from: B, to: A, publishedFp: FP_NEXT, verdict: 'confirmed',
};
const fenceCopy: L13SwitchRow = { ...rowAB, id: 23, ts: 150_000, committedAt: null, verdict: null };
const revertRow = (ts: number): L13SwitchRow => ({
  id: 23, ts, publishedAt: null, committedAt: null, trigger: 'watch', outcome: 'reverted-by-codex',
  from: B, to: A, publishedFp: null, verdict: null,
});

const sample = (readStart: number, identity: string | null = B, valid = true): L13Sample => ({ readStart, readEnd: readStart + 500, valid, identity });
const watched = [...Array.from({ length: 10 }, (_, k) => sample(110_000 + 8_000 * k)), sample(188_000)];

const seen = (over: Partial<L13SessionObservation> = {}): L13SessionObservation => ({
  sessionStartedAt: 50_000, grantFp: FP_A, kind: 'refused', at: 119_000, ...over,
});
const refusal = seen();

const evidence = (over: Partial<L13Evidence> = {}): L13Evidence => ({
  switchInFlight: false, switches: [rowAB, rowBA], stop: null, samples: watched, aLineageTs: [], pi: 'separate',
  session: [refusal], ...over,
});

const keys: L13AttemptKeys = {
  id: 'attempt-1', beginAt: 100_000, aSlot: A, aLineageFp: FP_A, aGrantAt: 40_000, aJwtExp: 115_000,
  aSessionStartedAt: 50_000, aSessionBinding: 'bound',
};
const begun: L13Attempt = { ...keys, phase: 'begun' };
const marked: L13Attempt = { ...keys, phase: 'message-marked', messageAfterExpAt: 120_000 };
const SENT_AT = 180_500;
const sent: L13Attempt = { ...keys, phase: 'sent', messageAfterExpAt: 120_000, sentAt: SENT_AT };
const refreshed = (over: Partial<Extract<L13Attempt, { phase: 'refreshed' }>> = {}): L13Attempt => ({
  ...keys, phase: 'refreshed', messageAfterExpAt: 120_000, sentAt: SENT_AT, forcedRefreshAt: 181_000, successorFp: FP_NEXT, ...over,
});

const verified: L13Outcome = { class: 'ok', code: 'verified' };
const finding = (code: Extract<L13Outcome, { class: 'finding' }>['code']): L13Outcome => ({ class: 'finding', code });
const gap = (code: Extract<L13Outcome, { class: 'proof-gap' }>['code']): L13Outcome => ({ class: 'proof-gap', code });
const notReady = (code: Extract<L13Outcome, { class: 'not-ready' }>['code']): L13Outcome => ({ class: 'not-ready', code });

const stopRules: StopRule[] = ['forced-relogin', 'half-finished-switch', 'unconfirmed-switch', 'unexplained-refusal', 'unrecognized-row', 'recorded-stop'];

const receiptRows: [string, L13Attempt | null, L13Evidence, L13Outcome][] = [
  ['a happy receipt is verified', refreshed(), evidence(), verified],
  ['a closed attempt is inert', null, evidence(), { class: 'inert' }],
  ['finding reverted-by-codex: rowAB\'s verdict is reverted', refreshed(), evidence({ switches: [{ ...rowAB, verdict: 'reverted' }, rowBA] }), finding('reverted-by-codex')],
  ['finding reverted-by-codex: a reverted-by-codex row lies in I', refreshed(), evidence({ switches: [rowAB, rowBA, revertRow(150_000)] }), finding('reverted-by-codex')],
  ['a reverted-by-codex row at rowBA\'s publish lies outside I', refreshed(), evidence({ switches: [rowAB, rowBA, revertRow(190_000)] }), verified],
  ['finding identity-left-b: a valid sample inside I reads A', refreshed(), evidence({ samples: [...watched, sample(150_000, A)] }), finding('identity-left-b')],
  ['finding identity-left-b: inside I\' before rowBA exists', marked, evidence({ switches: [rowAB], samples: [sample(150_000, A)] }), finding('identity-left-b')],
  ['an A sample that straddles rowBA\'s publish counts for nothing', refreshed(), evidence({ samples: [...watched, sample(189_700, A)] }), verified],
  ['an A sample that starts before rowAB\'s commit counts for nothing', refreshed(), evidence({ samples: [...watched, sample(109_900, A)] }), verified],
  ['an invalid A sample is not a finding', refreshed(), evidence({ samples: [...watched, sample(150_000, A, false)] }), verified],
  ['finding session-sent-refresh: the session sent a refresh inside I', refreshed(), evidence({ session: [refusal, seen({ kind: 'sent', at: 183_000 })] }), finding('session-sent-refresh')],
  ['finding session-sent-refresh: the session sent at I\'s start', refreshed(), evidence({ session: [refusal, seen({ kind: 'sent', at: 110_000 })] }), finding('session-sent-refresh')],
  ['the session\'s refresh of another grant inside I is not a finding', refreshed(), evidence({ session: [refusal, seen({ kind: 'sent', at: 183_000, grantFp: 'fp-b' })] }), verified],
  ['another session\'s send inside I is not the A session\'s finding', refreshed(), evidence({ session: [refusal, seen({ kind: 'sent', at: 183_000, sessionStartedAt: 60_000 })] }), verified],
  ['a fence copy of rowAB\'s publish ends nothing', refreshed(), evidence({ switches: [rowAB, fenceCopy, rowBA] }), verified],
  ['a fence copy of rowAB\'s publish hides no A sample inside I', refreshed(), evidence({ switches: [rowAB, fenceCopy, rowBA], samples: [...watched, sample(150_000, A)] }), finding('identity-left-b')],
  ['not-ready switch-in-flight comes before the findings', refreshed(), evidence({ switchInFlight: true, samples: [...watched, sample(150_000, A)] }), notReady('switch-in-flight')],
  ['not-ready forced-refresh-missing: the attempt is only marked', marked, evidence(), notReady('forced-refresh-missing')],
  ['not-ready forced-refresh-missing: the attempt sent but recorded no refresh', sent, evidence(), notReady('forced-refresh-missing')],
  ['not-ready forced-refresh-missing: the attempt is only begun', begun, evidence(), notReady('forced-refresh-missing')],
  ['not-ready manual-rows-missing: rowBA is absent', refreshed(), evidence({ switches: [rowAB] }), notReady('manual-rows-missing')],
  ['not-ready manual-rows-missing: the A→B switch committed before begin', refreshed(), evidence({ switches: [{ ...rowAB, committedAt: 99_000 }, rowBA] }), notReady('manual-rows-missing')],
  ['not-ready watch-open: rowAB\'s watch has no verdict', refreshed(), evidence({ switches: [{ ...rowAB, verdict: null }, rowBA] }), notReady('watch-open')],
  ['not-ready watch-open: rowBA\'s watch has no verdict', refreshed(), evidence({ switches: [rowAB, { ...rowBA, verdict: null }] }), notReady('watch-open')],
  ['a fence-resolved rowBA has no watch to wait on and is not quiet', refreshed(), evidence({ switches: [rowAB, { ...rowBA, committedAt: null, verdict: null }] }), gap('verdict-not-quiet')],
  ['not-ready pi-unreadable', refreshed(), evidence({ pi: 'unknown' }), notReady('pi-unreadable')],
  ['proof-gap interval-broken: rowBA goes to C', refreshed(), evidence({ switches: [rowAB, { ...rowBA, to: C }] }), gap('interval-broken')],
  ['proof-gap interval-broken: rowBA is automatic', refreshed(), evidence({ switches: [rowAB, { ...rowBA, trigger: 'proactive' }] }), gap('interval-broken')],
  ['proof-gap interval-broken: a failed publish after rowAB ends the interval first', refreshed(),
    evidence({ switches: [rowAB, { ...rowBA, publishedAt: 150_000, outcome: 'failed', verdict: null }, { ...rowBA, id: 24 }] }), gap('interval-broken')],
  ['late verdicts are quiet', refreshed(), evidence({ switches: [{ ...rowAB, verdict: 'late' }, { ...rowBA, verdict: 'late' }] }), verified],
  ['proof-gap verdict-not-quiet: rowAB superseded', refreshed(), evidence({ switches: [{ ...rowAB, verdict: 'superseded' }, rowBA] }), gap('verdict-not-quiet')],
  ['proof-gap verdict-not-quiet: rowBA reverted', refreshed(), evidence({ switches: [rowAB, { ...rowBA, verdict: 'reverted' }] }), gap('verdict-not-quiet')],
  ...stopRules.map((rule): [string, L13Attempt, L13Evidence, L13Outcome] =>
    [`proof-gap stop-evidence-${rule}`, refreshed(), evidence({ stop: { pointer: 'switch_log:9', rule, ts: 150_000 } }), gap(`stop-evidence-${rule}`)]),
  ['proof-gap order-violated: rowAB committed at A\'s exp', refreshed(), evidence({ switches: [{ ...rowAB, committedAt: 115_000 }, rowBA] }), gap('order-violated')],
  ['proof-gap order-violated: the message was marked at A\'s exp', refreshed({ messageAfterExpAt: 115_000 }), evidence(), gap('order-violated')],
  ['proof-gap order-violated: the forced send came 1 ms inside the settle', refreshed({ sentAt: 179_999 }), evidence(), gap('order-violated')],
  ['a forced send exactly 60 s after the message is in order', refreshed({ sentAt: 180_000 }), evidence(), verified],
  ['proof-gap order-violated: the refresh recorded before the send', refreshed({ sentAt: 181_500 }), evidence(), gap('order-violated')],
  ['proof-gap order-violated: the forced refresh at rowBA\'s publish', refreshed({ forcedRefreshAt: 190_000 }), evidence(), gap('order-violated')],
  ['proof-gap a-session-stale: the session started at A\'s grant', refreshed({ aSessionStartedAt: 40_000 }), evidence(), gap('a-session-stale')],
  ['proof-gap a-session-stale: the session start is unparseable', refreshed({ aSessionStartedAt: null }), evidence(), gap('a-session-stale')],
  ['proof-gap a-session-unbound: the session uses another CODEX_HOME', refreshed({ aSessionBinding: 'foreign' }), evidence(), gap('a-session-unbound')],
  ['proof-gap a-session-unbound: the session binding is unknown', refreshed({ aSessionBinding: 'unknown' }), evidence(), gap('a-session-unbound')],
  ['proof-gap session-refusal-unobserved: nothing shows the session refused', refreshed(), evidence({ session: [] }), gap('session-refusal-unobserved')],
  ['proof-gap session-refusal-unobserved: a refusal at A\'s exp', refreshed(), evidence({ session: [seen({ at: 115_000 })] }), gap('session-refusal-unobserved')],
  ['proof-gap session-refusal-unobserved: a refusal at the forced send', refreshed(), evidence({ session: [seen({ at: SENT_AT })] }), gap('session-refusal-unobserved')],
  ['a refusal 1 ms before the forced send is in time', refreshed(), evidence({ session: [seen({ at: SENT_AT - 1 })] }), verified],
  ['proof-gap session-refusal-unobserved: a send before rowAB', refreshed(), evidence({ session: [seen({ kind: 'sent', at: 105_000 })] }), gap('session-refusal-unobserved')],
  ['proof-gap session-refusal-unobserved: another session refused', refreshed(), evidence({ session: [seen({ sessionStartedAt: 60_000 })] }), gap('session-refusal-unobserved')],
  ['proof-gap session-refusal-unobserved: the session refused another grant', refreshed(), evidence({ session: [seen({ grantFp: 'fp-other' })] }), gap('session-refusal-unobserved')],
  ['proof-gap a-rotated-before-switch: A rotated between begin and rowAB', refreshed(), evidence({ aLineageTs: [105_000] }), gap('a-rotated-before-switch')],
  ['proof-gap a-rotated-before-switch: A rotated at rowAB\'s commit', refreshed(), evidence({ aLineageTs: [110_000] }), gap('a-rotated-before-switch')],
  ['A\'s forced rotation after rowAB is not a rotation before the switch', refreshed(), evidence({ aLineageTs: [181_000] }), verified],
  ['proof-gap forced-refresh-not-rotated: no successor recorded', refreshed({ successorFp: null }), evidence(), gap('forced-refresh-not-rotated')],
  ['proof-gap forced-refresh-not-rotated: the successor is the predecessor', refreshed({ successorFp: FP_A }), evidence({ switches: [rowAB, { ...rowBA, publishedFp: FP_A }] }), gap('forced-refresh-not-rotated')],
  ['proof-gap published-not-successor: rowBA published another grant', refreshed(), evidence({ switches: [rowAB, { ...rowBA, publishedFp: 'fp-other' }] }), gap('published-not-successor')],
  ['proof-gap published-not-successor: rowBA recorded no fingerprint', refreshed(), evidence({ switches: [rowAB, { ...rowBA, publishedFp: null }] }), gap('published-not-successor')],
  ['proof-gap identity-unexpected: a sample inside I reads C', refreshed(), evidence({ samples: [...watched, sample(150_000, C)] }), gap('identity-unexpected')],
  ['proof-gap identity-unexpected: a sample inside I reads no identity', refreshed(), evidence({ samples: [...watched, sample(150_000, null)] }), gap('identity-unexpected')],
  ['proof-gap watcher-gap: one gap over 10 s', refreshed(), evidence({ samples: watched.filter((s) => s.readStart !== 150_000) }), gap('watcher-gap')],
  ['samples exactly 10 s apart cover I', refreshed(), evidence({ samples: Array.from({ length: 8 }, (_, k) => sample(110_000 + 10_000 * k)) }), verified],
  ['proof-gap pi-shares-grant', refreshed(), evidence({ pi: 'shares' }), gap('pi-shares-grant')],
];

for (const [name, attempt, ev, expected] of receiptRows) {
  test(`decideL13Receipt: ${name}`, () => {
    assert.deepEqual(decideL13Receipt(attempt, ev, NOW), expected);
  });
}

const forcedRows: [string, L13ConsumeResult, L13Outcome][] = [
  ['refreshed, recorded, with a new successor is ok', { status: 'refreshed', c9Recorded: true, successorFp: FP_NEXT }, { class: 'ok', code: 'refreshed' }],
  ['refreshed, recorded, with the predecessor\'s fingerprint is forced-refresh-not-rotated', { status: 'refreshed', c9Recorded: true, successorFp: FP_A }, gap('forced-refresh-not-rotated')],
  ['refreshed, recorded, with no successor is forced-refresh-not-rotated', { status: 'refreshed', c9Recorded: true, successorFp: null }, gap('forced-refresh-not-rotated')],
  ['refreshed without c9Recorded is inert', { status: 'refreshed', c9Recorded: false, successorFp: FP_NEXT }, { class: 'inert' }],
  ['dead refresh_token_reused is the finding forced-refresh-refused', { status: 'dead', reason: 'refresh_token_reused' }, finding('forced-refresh-refused')],
  ['dead refresh_token_invalidated is the finding forced-refresh-refused', { status: 'dead', reason: 'refresh_token_invalidated' }, finding('forced-refresh-refused')],
  ['dead invalid_grant is a proof-gap', { status: 'dead', reason: 'invalid_grant' }, gap('forced-refresh-dead-invalid_grant')],
  ['dead http_401 is a proof-gap', { status: 'dead', reason: 'http_401' }, gap('forced-refresh-dead-http_401')],
  ['dead refresh_token_expired is a proof-gap', { status: 'dead', reason: 'refresh_token_expired' }, gap('forced-refresh-dead-refresh_token_expired')],
  ['dead no_refresh_token is a proof-gap', { status: 'dead', reason: 'no_refresh_token' }, gap('forced-refresh-dead-no_refresh_token')],
  ['dead with no reason is a proof-gap', { status: 'dead' }, gap('forced-refresh-dead-unknown')],
  ['dead with an unrecognised reason is a proof-gap', { status: 'dead', reason: 'server_error' }, gap('forced-refresh-dead-unknown')],
  ['spend-held is a-spend-held', { status: 'spend-held' }, gap('a-spend-held')],
  ['fresh is a-lineage-changed', { status: 'fresh' }, gap('a-lineage-changed')],
  ['superseded is a-lineage-changed', { status: 'superseded' }, gap('a-lineage-changed')],
  ['c9-unavailable lineage-changed is a-lineage-changed', { status: 'c9-unavailable', reason: 'lineage-changed' }, gap('a-lineage-changed')],
  ['stashed is successor-not-persisted', { status: 'stashed' }, gap('successor-not-persisted')],
  ['stashed-lock-lost is successor-not-persisted', { status: 'stashed-lock-lost' }, gap('successor-not-persisted')],
  ['successor-unpersisted is successor-not-persisted', { status: 'successor-unpersisted' }, gap('successor-not-persisted')],
  ['slot-removed is a-slot-removed', { status: 'slot-removed' }, gap('a-slot-removed')],
  ['slot-malformed is a-slot-malformed', { status: 'slot-malformed' }, gap('a-slot-malformed')],
  ['slot-split is a-slot-split', { status: 'slot-split' }, gap('a-slot-split')],
  ['c9-unavailable attempt-changed is inert', { status: 'c9-unavailable', reason: 'attempt-changed' }, { class: 'inert' }],
  ['c9-unavailable not-marked is not-ready', { status: 'c9-unavailable', reason: 'not-marked' }, notReady('not-marked')],
  ['c9-unavailable message-too-recent is not-ready', { status: 'c9-unavailable', reason: 'message-too-recent' }, notReady('message-too-recent')],
  ['c9-unavailable b-not-live is not-ready', { status: 'c9-unavailable', reason: 'b-not-live' }, notReady('b-not-live')],
  ['c9-unavailable switch-in-flight is not-ready', { status: 'c9-unavailable', reason: 'switch-in-flight' }, notReady('switch-in-flight')],
  ['c9-unavailable manual-row-missing is not-ready', { status: 'c9-unavailable', reason: 'manual-row-missing' }, notReady('manual-rows-missing')],
  ['c9-unavailable interval-ended is interval-broken', { status: 'c9-unavailable', reason: 'interval-ended' }, gap('interval-broken')],
  ['c9-unavailable with an unrecognised reason is not-ready', { status: 'c9-unavailable', reason: 'active-slot' }, notReady('c9-unavailable')],
  ['active-slot is not-ready', { status: 'active-slot' }, notReady('active-slot')],
  ['transient is not-ready', { status: 'transient' }, notReady('transient')],
  ['busy is not-ready', { status: 'busy' }, notReady('busy')],
  ['switch-in-flight is not-ready', { status: 'switch-in-flight' }, notReady('switch-in-flight')],
  ['stop-latched is not-ready', { status: 'stop-latched' }, notReady('stop-latched')],
];

for (const [name, result, expected] of forcedRows) {
  test(`classifyForcedRefresh: ${name}`, () => {
    assert.deepEqual(classifyForcedRefresh(result, FP_A), expected);
  });
}

test('classifyForcedRefresh: held and codex-won-inactive are unreachable and throw', () => {
  for (const status of ['held', 'codex-won-inactive'] as const) {
    assert.throws(() => classifyForcedRefresh({ status }, FP_A), /allowHeld/);
  }
});

const underLock = (over: Partial<L13SendFacts> = {}): L13SendFacts => ({
  now: SENT_AT, freshFp: FP_A, activeLogin: B, liveIdentity: B, switchInFlight: false, switches: [rowAB], ...over,
});
const c9 = { attemptId: 'attempt-1', expectedPredecessorFp: FP_A };
const rowBC: L13SwitchRow = { ...rowBA, id: 22, ts: 180_200, publishedAt: 180_100, committedAt: 180_200, to: C, publishedFp: 'fp-c', verdict: null };

const sendRows: [string, L13Attempt | null, typeof c9, L13SendFacts, string | null][] = [
  ['admits the open, marked attempt with B live and A\'s predecessor', marked, c9, underLock(), null],
  ['attempt-changed: no open attempt', null, c9, underLock(), 'attempt-changed'],
  ['attempt-changed: another attempt is open', { ...marked, id: 'attempt-2' }, c9, underLock(), 'attempt-changed'],
  ['not-marked: the attempt is begun', begun, c9, underLock(), 'not-marked'],
  ['not-marked: the attempt already sent its one POST', sent, c9, underLock(), 'not-marked'],
  ['not-marked: the attempt already refreshed', refreshed(), c9, underLock(), 'not-marked'],
  ['message-too-recent: the send 1 ms inside the settle', marked, c9, underLock({ now: 179_999 }), 'message-too-recent'],
  ['a send exactly 60 s after the message is admitted', marked, c9, underLock({ now: 180_000 }), null],
  ['switch-in-flight: a switch journal or fence exists', marked, c9, underLock({ switchInFlight: true }), 'switch-in-flight'],
  ['manual-row-missing: no manual A→B row', marked, c9, underLock({ switches: [] }), 'manual-row-missing'],
  ['interval-ended: B→C committed between --pre-switch and the lock', marked, c9, underLock({ switches: [rowAB, rowBC], liveIdentity: C, activeLogin: C }), 'interval-ended'],
  ['interval-ended: a publish after rowAB that has not committed', marked, c9, underLock({ switches: [rowAB, { ...rowBC, committedAt: null, to: B }] }), 'interval-ended'],
  ['a refused switch after rowAB that published nothing leaves the interval open', marked, c9, underLock({ switches: [rowAB, { ...rowBC, publishedAt: null }] }), null],
  ['a fence copy of rowAB\'s publish leaves the interval open', marked, c9, underLock({ switches: [rowAB, fenceCopy] }), null],
  ['a publish at rowAB\'s commit leaves the interval open', marked, c9, underLock({ switches: [rowAB, { ...fenceCopy, publishedAt: 110_000 }] }), null],
  ['b-not-live: the live file is A', marked, c9, underLock({ liveIdentity: A }), 'b-not-live'],
  ['b-not-live: active_login is A', marked, c9, underLock({ activeLogin: A }), 'b-not-live'],
  ['b-not-live: active_login is unknown', marked, c9, underLock({ activeLogin: null }), 'b-not-live'],
  ['lineage-changed: A\'s slot holds another grant', marked, c9, underLock({ freshFp: 'fp-other' }), 'lineage-changed'],
  ['lineage-changed: the request names another predecessor', marked, { ...c9, expectedPredecessorFp: 'fp-other' }, underLock({ freshFp: 'fp-other' }), 'lineage-changed'],
];

for (const [name, attempt, request, facts, expected] of sendRows) {
  test(`c9SendAdmitted: ${name}`, () => {
    assert.equal(c9SendAdmitted(attempt, request, facts), expected);
  });
}

const snapshot = (over: Partial<L13BeginSnapshot> = {}): L13BeginSnapshot => ({
  now: 100_000, flagEnabled: true, stopLatched: false, liveIdentity: A, activeLogin: A, liveFp: FP_A, aSlotFp: FP_A,
  watchOpen: false, fenceSet: false, aJwtExp: 100_000 + 30 * 60_000, aGrantAt: 40_000, aSpendHeld: false,
  sessions: [{ pid: 101, holders: [A], startedAt: 50_000, binding: 'bound' }, { pid: 102, holders: [B], startedAt: 10_000, binding: 'bound' }],
  pi: 'separate', ...over,
});

const beginRows: [string, Partial<L13BeginSnapshot>, ReturnType<typeof beginRefusal>][] = [
  ['admits a fresh, bound, only A session inside the window', {}, null],
  ['flag-off comes first', { flagEnabled: false, stopLatched: true, liveIdentity: B }, { code: 'flag-off' }],
  ['stop-latched: the latch is set or unknown', { stopLatched: true, liveIdentity: B }, { code: 'stop-latched' }],
  ['a-not-live: the live identity is not active_login', { liveIdentity: B }, { code: 'a-not-live' }],
  ['a-not-live: active_login is unknown', { activeLogin: null }, { code: 'a-not-live' }],
  ['a-not-adopted: the live fingerprint differs from A\'s slot', { liveFp: 'fp-other' }, { code: 'a-not-adopted' }],
  ['watch-open: a codex_watch row exists', { watchOpen: true }, { code: 'watch-open' }],
  ['fence-set: a recovery fence or switch journal exists', { fenceSet: true }, { code: 'fence-set' }],
  ['a-window: A expires in under 10 min', { aJwtExp: 100_000 + 10 * 60_000 - 1 }, { code: 'a-window' }],
  ['a-window: A expires in over 45 min', { aJwtExp: 100_000 + 45 * 60_000 + 1 }, { code: 'a-window' }],
  ['the window includes exactly 10 min', { aJwtExp: 100_000 + 10 * 60_000 }, null],
  ['the window includes exactly 45 min', { aJwtExp: 100_000 + 45 * 60_000 }, null],
  ['a-spend-held', { aSpendHeld: true }, { code: 'a-spend-held' }],
  ['no-a-session: no process holds only A', { sessions: [{ pid: 103, holders: [A, B], startedAt: 50_000, binding: 'bound' }] }, { code: 'no-a-session' }],
  ['a-sessions-many: another process may hold A, named by pid', {
    sessions: [{ pid: 101, holders: [A], startedAt: 50_000, binding: 'bound' }, { pid: 207, holders: [A, B], startedAt: 50_000, binding: 'bound' }],
  }, { code: 'a-sessions-many', pids: [207] }],
  ['a-sessions-many: two processes hold only A', {
    sessions: [{ pid: 301, holders: [A], startedAt: 50_000, binding: 'bound' }, { pid: 101, holders: [A], startedAt: 50_000, binding: 'bound' }],
  }, { code: 'a-sessions-many', pids: [101, 301] }],
  ['a-session-stale: the session started at A\'s grant', { sessions: [{ pid: 101, holders: [A], startedAt: 40_000, binding: 'bound' }] }, { code: 'a-session-stale' }],
  ['a-session-stale: the session start is unparseable', { sessions: [{ pid: 101, holders: [A], startedAt: null, binding: 'bound' }] }, { code: 'a-session-stale' }],
  ['a-session-unbound: the session uses another CODEX_HOME', { sessions: [{ pid: 101, holders: [A], startedAt: 50_000, binding: 'foreign' }] }, { code: 'a-session-unbound' }],
  ['pi-shares-a: Pi\'s grant is in A\'s chain', { pi: 'shares' }, { code: 'pi-shares-a' }],
  ['pi-unreadable: Pi\'s auth file cannot be read', { pi: 'unknown' }, { code: 'pi-unreadable' }],
];

for (const [name, over, expected] of beginRows) {
  test(`beginRefusal: ${name}`, () => {
    assert.deepEqual(beginRefusal(snapshot(over)), expected);
  });
}

test('insideInterval counts a read that starts at from and ends before to', () => {
  assert.equal(insideInterval({ readStart: 100, readEnd: 199, valid: true, identity: B }, 100, 200), true);
  assert.equal(insideInterval({ readStart: 99, readEnd: 150, valid: true, identity: B }, 100, 200), false);
  assert.equal(insideInterval({ readStart: 150, readEnd: 200, valid: true, identity: B }, 100, 200), false);
});

test('coverageOk allows gaps of exactly maxGapMs and no more', () => {
  const at = (readStart: number): L13Sample => ({ readStart, readEnd: readStart, valid: true, identity: B });
  assert.equal(coverageOk([], 0, 10, 10), true);
  assert.equal(coverageOk([], 0, 11, 10), false);
  assert.equal(coverageOk([at(20), at(10)], 0, 30, 10), true);
  assert.equal(coverageOk([at(10), at(21)], 0, 30, 10), false);
  assert.equal(coverageOk([at(10), { ...at(20), valid: false }], 0, 30, 10), false);
  assert.equal(coverageOk([at(10), at(10), at(20)], 0, 30, 10), true);
});

const evNone = evidence({ switches: [], samples: [] });
const evPre = evidence({ switches: [rowAB], samples: watched.filter((s) => s.readEnd < 180_000) });
const { beginAt: _beginAt, ...seedKeys } = keys;
const beginEvent = (id: string, now: number, restart = false, ev: L13Evidence = evNone): L13Event =>
  ({ kind: 'begin', now, restart, evidence: ev, refusal: null, seed: { ...seedKeys, id } });
const run = (events: L13Event[], from: L13State = L13_INITIAL_STATE) => {
  let state = from;
  const outcomes = events.map((event) => {
    const result = l13Step(state, event);
    state = result.state;
    return result;
  });
  return { state, outcomes };
};
const openMarked = (): L13State => run([beginEvent('attempt-1', 100_000), { kind: 'mark', attemptId: 'attempt-1', now: 120_000, sessionGone: false, evidence: evPre }]).state;

test('l13Step: a write carrying a stale attempt id changes nothing (P3)', () => {
  const opened = openMarked();
  for (const event of [
    { kind: 'persist', attemptId: 'attempt-0', now: 181_000, successorFp: FP_NEXT },
    { kind: 'mark', attemptId: 'attempt-0', now: 121_000, sessionGone: true, evidence: evPre },
    { kind: 'complete', attemptId: 'attempt-0', now: NOW, evidence: evidence() },
  ] satisfies L13Event[]) {
    assert.deepEqual(l13Step(opened, event), { state: opened, outcome: { class: 'inert' }, posts: 0 });
  }
});

test('l13Step: a not-ready answer changes nothing (P4)', () => {
  const opened = openMarked();
  const result = l13Step(opened, { kind: 'complete', attemptId: 'attempt-1', now: NOW, evidence: evidence() });
  assert.deepEqual(result, { state: opened, outcome: notReady('forced-refresh-missing'), posts: 0 });
});

test('l13Step: --begin refuses c9-in-progress without --restart, and a gate refusal comes first', () => {
  const opened = openMarked();
  assert.deepEqual(l13Step(opened, beginEvent('attempt-2', 130_000)).outcome, { class: 'refused', code: 'c9-in-progress' });
  const verifiedState: L13State = { ...L13_INITIAL_STATE, verifiedAt: 1 };
  assert.deepEqual(l13Step(verifiedState, { kind: 'begin', now: 130_000, restart: false, evidence: evNone, refusal: 'flag-off' }).outcome,
    { class: 'refused', code: 'flag-off' });
  assert.deepEqual(l13Step(verifiedState, { kind: 'begin', now: 130_000, restart: false, evidence: evNone, refusal: 'a-window' }).outcome,
    { class: 'refused', code: 'already-verified' });
});

test('l13Step: --begin refuses finding-recorded after a finding (P7)', () => {
  const opened = openMarked();
  const found = run([{ kind: 'pre-switch', attemptId: 'attempt-1', now: 180_000, bLive: true, evidence: { ...evPre, samples: [sample(170_000, A)] } }], opened);
  assert.deepEqual(found.outcomes[0]!.outcome, finding('identity-left-b'));
  assert.deepEqual(l13Step(found.state, beginEvent('attempt-2', 190_000)).outcome, { class: 'refused', code: 'finding-recorded' });
});

test('l13Step: a stored finding stays the first when an open attempt closes on another (P7)', () => {
  const stored: L13State = { ...openMarked(), finding: { code: 'reverted-by-codex', at: 1 } };
  const result = l13Step(stored, { kind: 'pre-switch', attemptId: 'attempt-1', now: 180_000, bLive: true, evidence: { ...evPre, samples: [sample(170_000, A)] } });
  assert.deepEqual(result.outcome, finding('identity-left-b'));
  assert.deepEqual(result.state.finding, { code: 'reverted-by-codex', at: 1 });
});

test('l13Step: --begin --restart closes the open attempt restarted and opens the new one', () => {
  const opened = openMarked();
  const { state, outcomes } = run([beginEvent('attempt-2', 130_000, true, evPre)], opened);
  assert.deepEqual(outcomes[0]!.outcome, { class: 'ok', code: 'begun' });
  assert.deepEqual(state.closes, [{ attemptId: 'attempt-1', class: 'restarted', code: 'restarted', at: 130_000 }]);
  assert.equal(state.attempt?.id, 'attempt-2');
  assert.equal(state.attempt?.beginAt, 130_000);
});

test('l13Step: --begin --restart closes as a finding when a reverted-by-codex row lies in I\'', () => {
  const opened = openMarked();
  const { state, outcomes } = run([beginEvent('attempt-2', 160_000, true, { ...evPre, switches: [rowAB, revertRow(150_000)] })], opened);
  assert.deepEqual(outcomes[0]!.outcome, finding('reverted-by-codex'));
  assert.deepEqual(state.finding, { code: 'reverted-by-codex', at: 160_000 });
  assert.equal(state.attempt, null);
});

test('l13Step: --begin --restart with a switch in flight answers switch-in-flight and closes nothing (P9)', () => {
  const opened = openMarked();
  const result = l13Step(opened, beginEvent('attempt-2', 160_000, true, { ...evPre, switchInFlight: true, samples: [sample(150_000, A)] }));
  assert.deepEqual(result, { state: opened, outcome: notReady('switch-in-flight'), posts: 0 });
});

test('l13Step: --mark-message refuses before exp and closes a-session-gone for a changed lstart', () => {
  const begunState = run([beginEvent('attempt-1', 100_000)]).state;
  assert.deepEqual(l13Step(begunState, { kind: 'mark', attemptId: 'attempt-1', now: 115_000, sessionGone: false, evidence: evNone }).outcome,
    { class: 'refused', code: 'before-exp' });
  const gone = l13Step(begunState, { kind: 'mark', attemptId: 'attempt-1', now: 116_000, sessionGone: true, evidence: evNone });
  assert.deepEqual(gone.outcome, gap('a-session-gone'));
  assert.equal(gone.state.attempt, null);
});

const sendEvent = (facts: L13SendFacts = underLock()): L13Event => ({ kind: 'send', c9, facts });
const reuse: L13ConsumeResult = { status: 'dead', reason: 'refresh_token_reused' };

test('l13Step: an admitted send counts one POST and moves the attempt to sent; no second send is admitted', () => {
  const opened = openMarked();
  const posted = l13Step(opened, sendEvent());
  assert.deepEqual(posted, {
    state: { ...opened, attempt: { ...opened.attempt!, phase: 'sent', sentAt: SENT_AT } as L13Attempt }, outcome: { class: 'ok', code: 'posted' }, posts: 1,
  });
  assert.deepEqual(l13Step(posted.state, sendEvent()), { state: posted.state, outcome: { class: 'refused', code: 'not-marked' }, posts: 0 });
  assert.deepEqual(l13Step(posted.state, { kind: 'pre-switch', attemptId: 'attempt-1', now: 181_000, bLive: true, evidence: evPre }).outcome,
    { class: 'refused', code: 'already-sent' });
});

test('l13Step: a send after B→C counts no POST', () => {
  const opened = openMarked();
  const ended = l13Step(opened, sendEvent(underLock({ switches: [rowAB, rowBC] })));
  assert.deepEqual(ended, { state: opened, outcome: { class: 'refused', code: 'interval-ended' }, posts: 0 });
});

test('l13Step: before the send, a persist and a reuse answer are inert; after it, the reuse answer is the finding (P2)', () => {
  const opened = openMarked();
  for (const event of [
    { kind: 'persist', attemptId: 'attempt-1', now: 181_000, successorFp: FP_NEXT },
    { kind: 'forced', attemptId: 'attempt-1', now: 181_000, result: reuse, evidence: evPre },
  ] satisfies L13Event[]) {
    assert.deepEqual(l13Step(opened, event), { state: opened, outcome: { class: 'inert' }, posts: 0 });
  }
  const { state, outcomes } = run([sendEvent(), { kind: 'forced', attemptId: 'attempt-1', now: 181_000, result: reuse, evidence: evPre }], opened);
  assert.deepEqual(outcomes[1]!.outcome, finding('forced-refresh-refused'));
  assert.deepEqual(state.finding, { code: 'forced-refresh-refused', at: 181_000 });
});

test('l13Step: a forced refresh answered after --complete closed the attempt on a finding writes nothing', () => {
  const opened = openMarked();
  const closed = run([{ kind: 'complete', attemptId: 'attempt-1', now: 175_000, evidence: { ...evPre, samples: [sample(170_000, A)] } }], opened).state;
  assert.deepEqual(closed.finding, { code: 'identity-left-b', at: 175_000 });
  const late = run([
    { kind: 'persist', attemptId: 'attempt-1', now: 181_000, successorFp: FP_NEXT },
    { kind: 'forced', attemptId: 'attempt-1', now: 182_000, result: { status: 'refreshed', c9Recorded: false, successorFp: FP_NEXT }, evidence: evPre },
  ], closed);
  assert.deepEqual(late.outcomes.map((result) => result.outcome), [{ class: 'inert' }, { class: 'inert' }]);
  assert.deepEqual(late.state, closed);
});

test('l13Step: the happy trace verifies once and keeps the first receipt (P6)', () => {
  const opened = openMarked();
  const { state, outcomes } = run([
    { kind: 'pre-switch', attemptId: 'attempt-1', now: 180_000, bLive: true, evidence: evPre },
    sendEvent(),
    { kind: 'persist', attemptId: 'attempt-1', now: 181_000, successorFp: FP_NEXT },
    { kind: 'forced', attemptId: 'attempt-1', now: 182_000, result: { status: 'refreshed', c9Recorded: true, successorFp: FP_NEXT }, evidence: evPre },
    { kind: 'complete', attemptId: 'attempt-1', now: NOW, evidence: evidence() },
  ], opened);
  assert.deepEqual(outcomes.map((result) => result.outcome.class === 'inert' ? 'inert' : result.outcome.code),
    ['proceed', 'posted', 'recorded', 'refreshed', 'verified']);
  assert.equal(state.verifiedAt, NOW);
  assert.deepEqual(l13Step(state, beginEvent('attempt-2', NOW + 1)).outcome, { class: 'refused', code: 'already-verified' });
});

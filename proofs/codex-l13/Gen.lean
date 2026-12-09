import Model
import Scenarios
import Proofs

open CodexL13
open CodexL13.Scenarios

private def q (s : String) : String := "\"" ++ s ++ "\""
private def num (n : Nat) : String := toString n
private def jbool (b : Bool) : String := if b then "true" else "false"
private def opt (f : α → String) : Option α → String
  | some x => f x
  | none => "null"
private def arr (xs : List String) : String := "[" ++ String.intercalate "," xs ++ "]"
private def obj (fields : List (String × String)) : String :=
  "{" ++ String.intercalate "," (fields.map fun (k, v) => q k ++ ":" ++ v) ++ "}"

private def verdictName : Verdict → String
  | .confirmed => "confirmed"
  | .late => "late"
  | .reverted => "reverted"
  | .other => "superseded"

private def rowJson (r : Row) : String := obj [
  ("id", num r.id), ("ts", num r.ts), ("publishedAt", opt num r.publishedAt), ("committedAt", opt num r.committedAt),
  ("trigger", q (if r.manual then "manual" else "proactive")),
  ("outcome", q (match r.outcome with | .ok => "ok" | .revertedByCodex => "reverted-by-codex" | .other => "failed")),
  ("from", opt num r.src), ("to", num r.dst), ("publishedFp", opt num r.publishedFp),
  ("adoptedExternal", jbool r.adoptedExternal), ("verdict", opt (q ∘ verdictName) r.verdict)]

private def sampleJson (s : Sample) : String := obj [
  ("readStart", num s.readStart), ("readEnd", num s.readEnd), ("valid", jbool s.valid), ("identity", opt num s.identity)]

private def stopName : StopRule → String
  | .forcedRelogin => "forced-relogin"
  | .halfFinishedSwitch => "half-finished-switch"
  | .unconfirmedSwitch => "unconfirmed-switch"
  | .unexplainedRefusal => "unexplained-refusal"
  | .unrecognizedRow => "unrecognized-row"
  | .recordedStop => "recorded-stop"

private def observationJson (o : Observation) : String := obj [
  ("sessionStartedAt", num o.sessionStart), ("grantFp", num o.grantFp), ("kind", q (if o.sent then "sent" else "refused")),
  ("at", num o.at_)]

private def piName : Pi → String
  | .separate => "separate"
  | .shares => "shares"
  | .unknown => "unknown"

private def evidenceJson (ev : Evidence) : String := obj [
  ("switchInFlight", jbool ev.switchInFlight), ("switches", arr (ev.rows.map rowJson)),
  ("stop", opt (q ∘ stopName) ev.stop), ("samples", arr (ev.samples.map sampleJson)),
  ("aLineage", arr (ev.aLineage.map num)),
  ("pi", q (piName ev.pi)),
  ("session", arr (ev.session.map observationJson)), ("sessionCoveredTo", num ev.sessionCoveredTo)]

private def bindingName : Binding → String
  | .bound => "bound"
  | .foreign => "foreign"
  | .unknown => "unknown"

private def transportJson : Transport → String
  | .notSent => obj [("kind", q "not-sent")]
  | .reached status => obj [("kind", q "reached"), ("status", num status)]
  | .unknown => obj [("kind", q "unknown")]

private def attemptJson (a : Attempt) : String :=
  let base := [("id", num a.id), ("beginAt", num a.beginAt), ("aSlot", num a.aSlot),
    ("aLineageFp", num a.aLineageFp), ("aGrantAt", num a.aGrantAt), ("aJwtExp", num a.aJwtExp),
    ("aSessionStartedAt", opt num a.aSessionStart), ("aSessionBinding", q (bindingName a.aSessionBinding))]
  obj (match a.phase with
    | .begun => ("phase", q "begun") :: base
    | .marked messageAt => ("phase", q "message-marked") :: base ++ [("messageAfterExpAt", num messageAt)]
    | .sent messageAt sentAt outcome => ("phase", q "sent") :: base ++
        [("messageAfterExpAt", num messageAt), ("sentAt", num sentAt), ("transport", opt transportJson outcome)]
    | .refreshed messageAt sentAt refreshAt successor => ("phase", q "refreshed") :: base ++
        [("messageAfterExpAt", num messageAt), ("sentAt", num sentAt), ("forcedRefreshAt", num refreshAt),
          ("successorFp", opt num successor)])

private def findingName : Finding → String
  | .revertedByCodex => "reverted-by-codex"
  | .identityLeftB => "identity-left-b"
  | .sessionSentRefresh => "session-sent-refresh"
  | .forcedRefreshRefused => "forced-refresh-refused"

private def deadName : DeadReason → String
  | .reused => "refresh_token_reused"
  | .invalidated => "refresh_token_invalidated"
  | .invalidGrant => "invalid_grant"
  | .http401 => "http_401"
  | .expired => "refresh_token_expired"
  | .noRefreshToken => "no_refresh_token"
  | .unknown => "unknown"

private def gapName : Gap → String
  | .intervalBroken => "interval-broken"
  | .verdictNotQuiet => "verdict-not-quiet"
  | .stopEvidence rule => "stop-evidence-" ++ stopName rule
  | .orderViolated => "order-violated"
  | .aSessionStale => "a-session-stale"
  | .aSessionUnbound => "a-session-unbound"
  | .sessionRefusalUnobserved => "session-refusal-unobserved"
  | .aRotatedBeforeSwitch => "a-rotated-before-switch"
  | .forcedRefreshNotRotated => "forced-refresh-not-rotated"
  | .publishedAdoptedExternal => "published-adopted-external"
  | .publishedNotSuccessor => "published-not-successor"
  | .identityUnexpected => "identity-unexpected"
  | .watcherGap => "watcher-gap"
  | .piSharesGrant => "pi-shares-grant"
  | .forcedRefreshDead reason => "forced-refresh-dead-" ++ deadName reason
  | .aSpendHeld => "a-spend-held"
  | .aLineageChanged => "a-lineage-changed"
  | .successorNotPersisted => "successor-not-persisted"
  | .aSlotRemoved => "a-slot-removed"
  | .aSlotMalformed => "a-slot-malformed"
  | .aSlotSplit => "a-slot-split"
  | .aSessionGone => "a-session-gone"

private def notReadyName : NotReady → String
  | .switchInFlight => "switch-in-flight"
  | .forcedRefreshMissing => "forced-refresh-missing"
  | .manualRowsMissing => "manual-rows-missing"
  | .watchOpen => "watch-open"
  | .piUnreadable => "pi-unreadable"
  | .activeSlot => "active-slot"
  | .transient => "transient"
  | .busy => "busy"
  | .stopLatched => "stop-latched"
  | .notMarked => "not-marked"
  | .messageTooRecent => "message-too-recent"
  | .bNotLive => "b-not-live"
  | .c9Unavailable => "c9-unavailable"
  | .sessionLogBehind => "session-log-behind"

private def beginRefusalName : BeginRefusal → String
  | .flagOff => "flag-off"
  | .stopLatched => "stop-latched"
  | .aNotLive => "a-not-live"
  | .aNotAdopted => "a-not-adopted"
  | .watchOpen => "watch-open"
  | .fenceSet => "fence-set"
  | .aWindow => "a-window"
  | .aSpendHeld => "a-spend-held"
  | .noASession => "no-a-session"
  | .aSessionsMany _ => "a-sessions-many"
  | .aSessionStale => "a-session-stale"
  | .aSessionUnbound => "a-session-unbound"
  | .piSharesA => "pi-shares-a"
  | .piUnreadable => "pi-unreadable"

private def beginAnswerJson : Option BeginRefusal → String
  | none => "null"
  | some (.aSessionsMany pids) => obj [("code", q "a-sessions-many"), ("pids", arr (pids.map num))]
  | some r => obj [("code", q (beginRefusalName r))]

private def c9Name : C9Refusal → String
  | .attemptChanged => "attempt-changed"
  | .notMarked => "not-marked"
  | .messageTooRecent => "message-too-recent"
  | .switchInFlight => "switch-in-flight"
  | .manualRowMissing => "manual-row-missing"
  | .intervalEnded => "interval-ended"
  | .bNotLive => "b-not-live"
  | .lineageChanged => "lineage-changed"

private def refusalName : Refusal → String
  | .begin reason => beginRefusalName reason
  | .alreadyVerified => "already-verified"
  | .findingRecorded => "finding-recorded"
  | .c9InProgress => "c9-in-progress"
  | .alreadyMarked => "already-marked"
  | .beforeExp => "before-exp"
  | .notMarked => "not-marked"
  | .alreadySent => "already-sent"
  | .messageTooRecent => "message-too-recent"
  | .manualRowMissing => "manual-row-missing"
  | .bNotLive => "b-not-live"
  | .c9 reason => c9Name reason
  | .restartRequired => "restart-required"
  | .noPendingSend => "no-pending-send"

private def okName : OkCode → String
  | .begun => "begun"
  | .marked => "marked"
  | .proceed => "proceed"
  | .posted => "posted"
  | .released => "released"
  | .outcomeRecorded => "outcome-recorded"
  | .recorded => "recorded"
  | .refreshed => "refreshed"
  | .verified => "verified"

private def outcomeJson : Outcome → String
  | .ok code => obj [("class", q "ok"), ("code", q (okName code))]
  | .finding code => obj [("class", q "finding"), ("code", q (findingName code))]
  | .gap code => obj [("class", q "proof-gap"), ("code", q (gapName code))]
  | .notReady code => obj [("class", q "not-ready"), ("code", q (notReadyName code))]
  | .refused code => obj [("class", q "refused"), ("code", q (refusalName code))]
  | .inert => obj [("class", q "inert")]
  | .unreachable => obj [("class", q "unreachable")]

private def consumeJson : Consume → String
  | .refreshed recorded successor => obj [("status", q "refreshed"), ("c9Recorded", jbool recorded), ("successorFp", opt num successor)]
  | .dead reason => obj [("status", q "dead"), ("reason", if reason = .unknown then "null" else q (deadName reason))]
  | .c9Unavailable reason => obj [("status", q "c9-unavailable"), ("reason", opt (q ∘ c9Name) reason)]
  | .fresh => obj [("status", q "fresh")]
  | .superseded => obj [("status", q "superseded")]
  | .stashed => obj [("status", q "stashed")]
  | .stashedLockLost => obj [("status", q "stashed-lock-lost")]
  | .successorUnpersisted => obj [("status", q "successor-unpersisted")]
  | .slotRemoved => obj [("status", q "slot-removed")]
  | .slotMalformed => obj [("status", q "slot-malformed")]
  | .slotSplit => obj [("status", q "slot-split")]
  | .spendHeld => obj [("status", q "spend-held")]
  | .activeSlot => obj [("status", q "active-slot")]
  | .transient => obj [("status", q "transient")]
  | .busy => obj [("status", q "busy")]
  | .switchInFlight => obj [("status", q "switch-in-flight")]
  | .stopLatched => obj [("status", q "stop-latched")]
  | .held => obj [("status", q "held")]
  | .codexWonInactive => obj [("status", q "codex-won-inactive")]

private def closeJson : Close → String
  | .verified id at_ => obj [("attemptId", num id), ("class", q "verified"), ("code", q "verified"), ("at", num at_)]
  | .finding id code at_ => obj [("attemptId", num id), ("class", q "finding"), ("code", q (findingName code)), ("at", num at_)]
  | .gap id code at_ => obj [("attemptId", num id), ("class", q "proof-gap"), ("code", q (gapName code)), ("at", num at_)]
  | .restarted id at_ => obj [("attemptId", num id), ("class", q "restarted"), ("code", q "restarted"), ("at", num at_)]

private def stateJson (s : State) : String := obj [
  ("attempt", opt attemptJson s.attempt), ("closes", arr (s.closes.map closeJson)),
  ("finding", opt (fun (code, at_) => obj [("code", q (findingName code)), ("at", num at_)]) s.finding),
  ("verifiedAt", opt num s.verifiedAt)]

private def named : List (String × Evidence) := [
  ("none", evNone), ("pre", evPre), ("full", evFull),
  ("pre-a-inside", withA evPre 1055000),
  ("pre-in-flight", { evPre with switchInFlight := true }),
  ("pre-interval-ended", { evPre with rows := [rowAB, rowBC] }),
  ("full-watch-open", { evFull with rows := [rowAB, { rowBA with verdict := none }] }),
  ("full-a-inside", withA evFull 1035000),
  ("full-in-flight", { evFull with switchInFlight := true }),
  ("full-a-straddle", withA evFull (baPublishedAt - 300)),
  ("full-unobserved", { evFull with session := [] }),
  ("full-session-sent", { evFull with session := [refusal, sentBy 1068000] }),
  ("full-log-behind", { evFull with sessionCoveredTo := forcedAt + 1000 }),
  ("full-stale-sent", { evFull with session := [refusal, sentBy 1070000] }),
  ("pre-unobserved", { evPre with session := [] }),
  ("prime-a-inside", withA { evPre with samples := watched.filter (·.readEnd < 1080000) } 1071000),
  ("renamed-in-flight", { withA { evPre with samples := watched } (baPublishedAt + 1000) with switchInFlight := true }),
  ("full-after-rename", withA evFull (baPublishedAt + 1000)),
  ("pre-no-rows", { evPre with rows := [] }),
  ("pre-with-ba", { evPre with rows := [rowAB, rowBA] }),
  ("pre-refused-after-ab", { evPre with rows := [rowAB, { rowBC with publishedAt := none }] })]

private def evRef (ev : Evidence) : String :=
  match named.find? (·.2 = ev) with
  | some (name, _) => q name
  | none => evidenceJson ev

private def sessionJson (p : Session) : String := obj [
  ("pid", num p.pid), ("holders", arr (p.holders.map num)), ("startedAt", opt num p.startedAt),
  ("binding", q (bindingName p.binding))]

private def snapshotJson (snap : Snapshot) : String := obj [
  ("now", num snap.now), ("flagEnabled", jbool snap.flagEnabled), ("stopLatched", jbool snap.stopLatched),
  ("liveIdentity", opt num snap.liveIdentity), ("activeLogin", opt num snap.activeLogin), ("liveFp", opt num snap.liveFp),
  ("aSlotFp", opt num snap.aSlotFp), ("watchOpen", jbool snap.watchOpen), ("fenceSet", jbool snap.fenceSet),
  ("aJwtExp", num snap.aJwtExp), ("aGrantAt", num snap.aGrantAt), ("aSpendHeld", jbool snap.aSpendHeld),
  ("sessions", arr (snap.sessions.map sessionJson)), ("pi", q (piName snap.pi))]

private def factsJson (f : SendFacts) : String := obj [
  ("now", num f.now), ("expectedFp", num f.expectedFp), ("freshFp", num f.freshFp), ("activeLogin", opt num f.activeLogin),
  ("liveIdentity", opt num f.liveIdentity), ("evidence", evRef f.ev)]

private def eventJson : Event → String
  | .begin id restart snap ev => obj [("kind", q "begin"), ("attemptId", num id), ("restart", jbool restart),
      ("snapshot", snapshotJson snap), ("evidence", evRef ev)]
  | .transport id outcome => obj [("kind", q "transport"), ("attemptId", num id), ("transport", transportJson outcome)]
  | .mark id now gone ev => obj [("kind", q "mark"), ("attemptId", num id), ("now", num now),
      ("sessionGone", jbool gone), ("evidence", evRef ev)]
  | .preSwitch id now bLive ev => obj [("kind", q "pre-switch"), ("attemptId", num id), ("now", num now),
      ("bLive", jbool bLive), ("evidence", evRef ev)]
  | .send id facts => obj [("kind", q "send"), ("attemptId", num id), ("facts", factsJson facts)]
  | .persist id successor now => obj [("kind", q "persist"), ("attemptId", num id), ("successorFp", num successor),
      ("now", num now)]
  | .forced id now result ev => obj [("kind", q "forced"), ("attemptId", num id), ("now", num now),
      ("result", consumeJson result), ("evidence", evRef ev)]
  | .complete id now ev => obj [("kind", q "complete"), ("attemptId", num id), ("now", num now), ("evidence", evRef ev)]

private def begunAttempt (id : Nat) : Attempt := (snapAt beginAt).attempt id

private def refreshedAttempt : Attempt :=
  { begunAttempt 1 with phase := .refreshed markAt sendAt refreshAt (some fpSuccessor) }

private def withRefresh (messageAt sentAt refreshAt' : Nat) (successor : Option Nat := some fpSuccessor) : Attempt :=
  { refreshedAttempt with phase := .refreshed messageAt sentAt refreshAt' successor }

private def withSession (ev : Evidence) (session : List Observation) : Evidence := { ev with session := session }

private def tenSecond : List Sample := (List.range 8).map fun k => sample (abCommittedAt + 10000 * k)

private def withBA (ev : Evidence) (ba : Row) : Evidence := { ev with rows := [rowAB, ba] }

private def revertedRow (id ts : Nat) : Row :=
  { rowBA with id := id, ts := ts, publishedAt := none, committedAt := none, outcome := .revertedByCodex, verdict := none }

private def laterRow (base : Row) (id ts : Nat) (published committed : Option Nat) (outcome : RowOutcome) : Row :=
  { base with id := id, ts := ts, publishedAt := published, committedAt := committed, outcome := outcome, verdict := none }

private def plusRow (ev : Evidence) (r : Row) : Evidence := { ev with rows := ev.rows ++ [r] }

private def moveSample (samples : List Sample) (start to : Nat) : List Sample :=
  samples.map fun s => if s.readStart = start then sample to else s

private def invalidAt (samples : List Sample) (start : Nat) : List Sample :=
  samples.map fun s => if s.readStart = start then { s with valid := false } else s

private def earlyAB (id ts : Nat) (manual : Bool) : Row :=
  { rowAB with id := id, ts := ts, publishedAt := some (ts - 1000), committedAt := some ts, manual := manual }

private def decideCases : List (String × Option Attempt × Evidence × Nat) :=
  let a := some refreshedAttempt
  let full := evFull
  [ ("happy", a, full, completeAt),
    ("no open attempt", none, full, completeAt),
    ("switch in flight", a, { full with switchInFlight := true }, completeAt),
    ("rowAB reverted", a, { full with rows := [{ rowAB with verdict := some .reverted }, rowBA] }, completeAt),
    ("reverted row inside I", a, plusRow full (revertedRow 30 1035000), completeAt),
    ("reverted row at rowAB commit", a, plusRow full (revertedRow 30 abCommittedAt), completeAt),
    ("reverted row at rowBA publish", a, plusRow full (revertedRow 30 baPublishedAt), completeAt),
    ("reverted row before rowAB", a, plusRow full (revertedRow 20 105000), completeAt),
    ("A sample inside I", a, withA full 1035000, completeAt),
    ("A sample read from rowAB commit", a, withA full abCommittedAt, completeAt),
    ("A sample straddling rowAB commit", a, withA full (abCommittedAt - 200), completeAt),
    ("A sample straddling rowBA publish", a, withA full (baPublishedAt - 300), completeAt),
    ("A sample ending at rowBA publish", a, withA full (baPublishedAt - 500), completeAt),
    ("A sample ending before rowBA publish", a, withA full (baPublishedAt - 501), completeAt),
    ("invalid A sample inside I", a, { full with samples := full.samples ++ [{ sample 1035000 slotA with valid := false }] }, completeAt),
    ("session sent inside I", a, withSession full [refusal, sentBy 1068000], completeAt),
    ("session sent before rowAB", a, withSession full [refusal, sentBy 100000], completeAt),
    ("session sent at rowBA publish", a, withSession full [refusal, sentBy baPublishedAt], completeAt),
    ("another session sent inside I", a, withSession full [refusal, { sentBy 1068000 with sessionStart := aSessionStart + 1 }], completeAt),
    ("session sent at I's start", a, withSession full [refusal, sentBy abCommittedAt], completeAt),
    ("session sent another grant inside I", a, withSession full [refusal, { sentBy 1068000 with grantFp := fpB }], completeAt),
    ("session sent inside I, then refused", a, withSession full [sentBy 1068000, refusal], completeAt),
    ("attempt begun", some (begunAttempt 1), full, completeAt),
    ("attempt marked", some { refreshedAttempt with phase := .marked markAt }, full, completeAt),
    ("attempt sent, not yet refreshed", some { refreshedAttempt with phase := .sent markAt sendAt none }, full, completeAt),
    ("attempt sent, its 429 recorded", some { refreshedAttempt with phase := .sent markAt sendAt (some (.reached 429)) }, full,
      completeAt),
    ("no rows", a, { full with rows := [] }, completeAt),
    ("no rows, attempt begun", some (begunAttempt 1), { full with rows := [] }, completeAt),
    ("rowBA absent", a, { full with rows := [rowAB] }, completeAt),
    ("rowBA absent, A inside I'", a, withA { full with rows := [rowAB] } 1080000, completeAt),
    ("rowBA absent, A read past now", a, withA { full with rows := [rowAB] } (completeAt - 400), completeAt),
    ("rowAB watch open", a, { full with rows := [{ rowAB with verdict := none }, rowBA] }, completeAt),
    ("rowBA watch open", a, withBA full { rowBA with verdict := none }, completeAt),
    ("failed rowBA has no watch", a, withBA full { rowBA with outcome := .other, verdict := none }, completeAt),
    ("pi unreadable", a, { full with pi := .unknown }, completeAt),
    ("rowBA goes to C", a, withBA full { rowBA with dst := slotC }, completeAt),
    ("rowBA automatic", a, withBA full { rowBA with manual := false }, completeAt),
    ("rowBA from C", a, withBA full { rowBA with src := some slotC }, completeAt),
    ("both verdicts late", a, { full with rows := [{ rowAB with verdict := some .late }, { rowBA with verdict := some .late }] }, completeAt),
    ("rowAB superseded", a, { full with rows := [{ rowAB with verdict := some .other }, rowBA] }, completeAt),
    ("rowBA reverted", a, withBA full { rowBA with verdict := some .reverted }, completeAt),
    ("stop forced-relogin", a, { full with stop := some .forcedRelogin }, completeAt),
    ("stop half-finished-switch", a, { full with stop := some .halfFinishedSwitch }, completeAt),
    ("stop unconfirmed-switch", a, { full with stop := some .unconfirmedSwitch }, completeAt),
    ("stop unexplained-refusal", a, { full with stop := some .unexplainedRefusal }, completeAt),
    ("stop unrecognized-row", a, { full with stop := some .unrecognizedRow }, completeAt),
    ("stop recorded-stop", a, { full with stop := some .recordedStop }, completeAt),
    ("exp at rowAB commit", some { refreshedAttempt with aJwtExp := abCommittedAt }, full, completeAt),
    ("message at exp", some (withRefresh aJwtExp sendAt refreshAt), full, completeAt),
    ("message before exp", some (withRefresh (aJwtExp - 1) sendAt refreshAt), full, completeAt),
    ("send 1 ms inside the settle", some (withRefresh markAt (markAt + settleMs - 1) refreshAt), full, completeAt),
    ("send exactly at the settle", some (withRefresh markAt (markAt + settleMs) refreshAt), full, completeAt),
    ("persist before the send", some (withRefresh markAt sendAt (sendAt - 1)), full, completeAt),
    ("persist at rowBA publish", some (withRefresh markAt sendAt baPublishedAt), full, completeAt),
    ("session started at grant", some { refreshedAttempt with aSessionStart := some aGrantAt }, full, completeAt),
    ("session start unparseable", some { refreshedAttempt with aSessionStart := none }, full, completeAt),
    ("session bound to another CODEX_HOME", some { refreshedAttempt with aSessionBinding := .foreign }, full, completeAt),
    ("session binding unknown", some { refreshedAttempt with aSessionBinding := .unknown }, full, completeAt),
    ("session refusal unobserved", a, withSession full [], completeAt),
    ("session refused at exp", a, withSession full [{ refusal with at_ := aJwtExp }], completeAt),
    ("session refused at the forced send", a, withSession full [{ refusal with at_ := sendAt }], completeAt),
    ("session refused 1 ms before the forced send", a, withSession full [{ refusal with at_ := sendAt - 1 }], completeAt),
    ("session refused 1 ms after exp", a, withSession full [{ refusal with at_ := aJwtExp + 1 }], completeAt),
    ("another session refused", a, withSession full [{ refusal with sessionStart := aSessionStart + 1 }], completeAt),
    ("the session refused another grant", a, withSession full [{ refusal with grantFp := fpB }], completeAt),
    ("A rotated after begin", a, { full with aLineage := [105000] }, completeAt),
    ("A rotated at begin", a, { full with aLineage := [beginAt] }, completeAt),
    ("A rotated at rowAB commit", a, { full with aLineage := [abCommittedAt] }, completeAt),
    ("A rotated after rowAB commit", a, { full with aLineage := [abCommittedAt + 1] }, completeAt),
    ("A rotated before begin", a, { full with aLineage := [beginAt - 1] }, completeAt),
    ("successor unrecorded", some (withRefresh markAt sendAt refreshAt none), full, completeAt),
    ("successor is the predecessor", some (withRefresh markAt sendAt refreshAt (some fpA)), full, completeAt),
    ("rowBA published nothing recorded", a, withBA full { rowBA with publishedFp := none }, completeAt),
    ("rowBA published another grant", a, withBA full { rowBA with publishedFp := some 12 }, completeAt),
    ("rowBA landed an adopted Codex rewrite", a, withBA full { rowBA with adoptedExternal := true }, completeAt),
    ("C sample inside I", a, { full with samples := full.samples ++ [sample 1035000 slotC] }, completeAt),
    ("identity-less sample inside I", a, { full with samples := full.samples ++ [{ sample 1035000 with identity := none }] }, completeAt),
    ("samples exactly 10 s apart", a, { full with samples := tenSecond }, completeAt),
    ("samples 10 s apart, reversed", a, { full with samples := tenSecond.reverse }, completeAt),
    ("samples 10 s apart, doubled", a, { full with samples := tenSecond ++ tenSecond }, completeAt),
    ("one gap of 10 s and 1 ms", a, { full with samples := moveSample tenSecond (abCommittedAt + 30000) (abCommittedAt + 30001) }, completeAt),
    ("missing sample", a, { full with samples := watched.filter (·.readStart ≠ abCommittedAt + 32000) }, completeAt),
    ("invalid sample leaves a gap", a, { full with samples := invalidAt watched (abCommittedAt + 32000) }, completeAt),
    ("straddling sample leaves a gap", a, { full with samples := moveSample tenSecond (abCommittedAt + 70000) (baPublishedAt - 400) }, completeAt),
    ("no samples", a, { full with samples := [] }, completeAt),
    ("pi shares a grant", a, { full with pi := .shares }, completeAt),
    ("rowAB is the earliest commit; a second A→B publish ends I", a, { full with rows := [rowBA, rowAB, earlyAB 25 1035000 true] }, completeAt),
    ("an A→B commit before begin is not rowAB", a, { full with rows := [earlyAB 19 99000 true, rowAB, rowBA] }, completeAt),
    ("an automatic A→B switch is not rowAB", a, { full with rows := [earlyAB 20 105000 false, rowAB, rowBA] }, completeAt),
    ("a C→B switch is not rowAB", a, { full with rows := [{ earlyAB 20 105000 true with src := some slotC, verdict := none }, rowAB, rowBA] }, completeAt),
    ("an A→A switch is not rowAB", a, { full with rows := [{ earlyAB 20 105000 true with dst := slotA }, rowAB, rowBA] }, completeAt),
    ("equal commits: the smaller id is rowAB", a, { full with rows := [{ rowAB with id := 23 }, { rowAB with id := 19 }, rowBA] }, completeAt),
    ("an earlier failed publish ends the interval", a, plusRow full (laterRow rowBA 23 1071000 (some 1070000) (some 1071000) .other), completeAt),
    ("a refused row after rowAB does not end the interval", a, plusRow full (laterRow rowBA 23 1071000 none none .other), completeAt),
    ("a fence copy of rowAB's publish ends nothing", a, plusRow full fenceCopy, completeAt),
    ("a fence copy of rowAB's publish hides no A sample", a, withA (plusRow full fenceCopy) 1035000, completeAt),
    ("a publish at rowAB's commit ends nothing", a, withA (plusRow full { fenceCopy with publishedAt := some abCommittedAt }) 1035000, completeAt),
    ("a fence copy hides no A sample before rowBA exists", some { refreshedAttempt with phase := .marked markAt },
      withA { evPre with rows := [rowAB, fenceCopy] } 1055000, preSwitchAt),
    ("a fence-resolved B→A rowBA has no watch to wait on", a, withBA full (laterRow rowBA 22 baCommittedAt (some baPublishedAt) none .ok), completeAt),
    ("a recovered reverted publish ends the interval", a, plusRow full (laterRow rowBA 23 1072000 (some 1070000) (some 1072000) .revertedByCodex), completeAt),
    ("session log read before rowBA's publish", a, { full with sessionCoveredTo := baPublishedAt - 1 }, completeAt),
    ("session log read through rowBA's publish", a, { full with sessionCoveredTo := baPublishedAt }, completeAt),
    ("a stale session log hides a send inside I", a, { full with sessionCoveredTo := forcedAt + 1000 }, completeAt) ]

private def decideCaseJson (c : String × Option Attempt × Evidence × Nat) : String :=
  let (name, attempt, ev, now) := c
  obj [("rule", q "decide"), ("name", q name),
    ("input", obj [("attempt", opt attemptJson attempt), ("evidence", evidenceJson ev), ("now", num now)]),
    ("expected", outcomeJson (decideReceipt attempt ev now))]

private def consumes : List Consume :=
  [true, false].flatMap (fun recorded => [none, some fpA, some fpSuccessor].map (Consume.refreshed recorded)) ++
  [DeadReason.reused, .invalidated, .invalidGrant, .http401, .expired, .noRefreshToken, .unknown].map Consume.dead ++
  ([none] ++ [C9Refusal.attemptChanged, .notMarked, .messageTooRecent, .switchInFlight, .manualRowMissing, .intervalEnded, .bNotLive,
    .lineageChanged].map some).map Consume.c9Unavailable ++
  [.fresh, .superseded, .stashed, .stashedLockLost, .successorUnpersisted, .slotRemoved, .slotMalformed, .slotSplit,
    .spendHeld, .activeSlot, .transient, .busy, .switchInFlight, .stopLatched, .held, .codexWonInactive]

private def classifyCaseJson (result : Consume) : String :=
  obj [("rule", q "classify"), ("input", obj [("result", consumeJson result), ("aLineageFp", num fpA)]),
    ("expected", outcomeJson (classify result fpA))]

private def sendAttempts : List (Option Attempt) :=
  [none, some (begunAttempt 1), some { begunAttempt 1 with phase := .marked markAt },
    some { begunAttempt 1 with phase := .sent markAt sendAt none },
    some { begunAttempt 1 with phase := .sent markAt sendAt (some (.reached 429)) }, some refreshedAttempt,
    some { begunAttempt 2 with phase := .marked markAt }]

private def sendVariants : List SendFacts :=
  let base := sendFacts
  [ base,
    { base with now := markAt + settleMs - 1 },
    { base with now := markAt + settleMs },
    { base with ev := { evPre with switchInFlight := true } },
    { base with ev := { evPre with rows := [] } },
    { base with ev := { evPre with rows := [rowAB, rowBC] } },
    { base with ev := { evPre with rows := [rowAB, rowBA] } },
    { base with ev := { evPre with rows := [rowAB, { rowBC with publishedAt := none }] } },
    { base with ev := { evPre with rows := [rowAB, fenceCopy] } },
    { base with ev := { evPre with rows := [rowAB, { fenceCopy with publishedAt := some abCommittedAt }] } },
    { base with liveIdentity := none },
    { base with liveIdentity := some slotA },
    { base with liveIdentity := some slotC },
    { base with activeLogin := none },
    { base with activeLogin := some slotA },
    { base with activeLogin := some slotC },
    { base with freshFp := fpSuccessor },
    { base with expectedFp := fpSuccessor, freshFp := fpSuccessor } ]

private def admitCaseJson (attempt : Option Attempt) (id : Nat) (f : SendFacts) : String :=
  obj [("rule", q "admit"), ("input", obj [("attempt", opt attemptJson attempt), ("attemptId", num id),
      ("facts", obj [("now", num f.now), ("expectedFp", num f.expectedFp), ("freshFp", num f.freshFp), ("activeLogin", opt num f.activeLogin),
        ("liveIdentity", opt num f.liveIdentity), ("evidence", evRef f.ev)])]),
    ("expected", opt (q ∘ c9Name) (admission attempt id f))]

private def admitCases : List String :=
  sendAttempts.flatMap fun attempt => [1, 2].flatMap fun id => sendVariants.map (admitCaseJson attempt id)

inductive Template where
  | begin | restart | restartFinding | beginGate | beginSnapshot
  | mark | markEarly | markGone | markGoneFinding | markStale
  | preSwitch | preFinding | preInFlight | preNotLive | preEarly
  | send | sendActiveA | sendEnded | sendStale | notSent | reached | unknown
  | persist | persistStale
  | forcedOk | forcedReuse | forcedTransient | forcedInvalidGrant | forcedGapFinding | forcedUnrecorded | forcedEnded
  | complete | completeWatchOpen | completeFinding | completeInFlight | completeStale
  deriving Repr, DecidableEq

private def templates : List Template :=
  [.begin, .restart, .restartFinding, .beginGate, .beginSnapshot, .mark, .markEarly, .markGone, .markGoneFinding, .markStale,
    .preSwitch, .preFinding, .preInFlight, .preNotLive, .preEarly, .send, .sendActiveA, .sendEnded, .sendStale, .notSent,
    .reached, .unknown,
    .persist, .persistStale, .forcedOk, .forcedReuse, .forcedTransient, .forcedInvalidGrant, .forcedGapFinding, .forcedUnrecorded,
    .forcedEnded, .complete, .completeWatchOpen, .completeFinding, .completeInFlight, .completeStale]

private def begins (events : List Event) : Nat :=
  events.foldl (fun n e => match e with | .begin .. => n + 1 | _ => n) 0

private def current (s : State) (events : List Event) : Nat :=
  match s.attempt with
  | some a => a.id
  | none => max 1 (begins events)

private def resolve (s : State) (events : List Event) : Template → Event
  | .begin => .begin (begins events + 1) false (snapAt beginAt) evNone
  | .restart => .begin (begins events + 1) true (snapAt (preSwitchAt + 500)) evPre
  | .restartFinding => .begin (begins events + 1) true (snapAt (preSwitchAt + 500)) (withA evPre 1055000)
  | .beginGate => .begin (begins events + 1) true { snapAt beginAt with flagEnabled := false } evPre
  | .beginSnapshot => .begin (begins events + 1) true { snapAt beginAt with aJwtExp := beginAt + beginMinMs - 1 } evPre
  | .mark => .mark (current s events) markAt false evPre
  | .markEarly => .mark (current s events) aJwtExp false evPre
  | .markGone => .mark (current s events) markAt true evPre
  | .markGoneFinding => .mark (current s events) markAt true (withA evPre 997000)
  | .markStale => .mark (current s events + 50) markAt false evPre
  | .preSwitch => .preSwitch (current s events) preSwitchAt true evPre
  | .preFinding => .preSwitch (current s events) preSwitchAt true (withA evPre 1055000)
  | .preInFlight => .preSwitch (current s events) preSwitchAt true { evPre with switchInFlight := true }
  | .preNotLive => .preSwitch (current s events) preSwitchAt false evPre
  | .preEarly => .preSwitch (current s events) (markAt + settleMs - 1) true evPre
  | .send => .send (current s events) sendFacts
  | .sendActiveA => .send (current s events) { sendFacts with activeLogin := some slotA }
  | .sendEnded => .send (current s events) (sendFacts { evPre with rows := [rowAB, rowBC] })
  | .sendStale => .send (current s events + 50) sendFacts
  | .notSent => .transport (current s events) .notSent
  | .reached => .transport (current s events) (.reached 429)
  | .unknown => .transport (current s events) .unknown
  | .persist => .persist (current s events) fpSuccessor refreshAt
  | .persistStale => .persist (current s events + 50) fpSuccessor refreshAt
  | .forcedOk => .forced (current s events) forcedAt (.refreshed true (some fpSuccessor)) evPre
  | .forcedReuse => .forced (current s events) forcedAt (.dead .reused) evPre
  | .forcedTransient => .forced (current s events) forcedAt .transient evPre
  | .forcedInvalidGrant => .forced (current s events) forcedAt (.dead .invalidGrant) evPre
  | .forcedGapFinding => .forced (current s events) forcedAt (.dead .invalidGrant) (withA evPre 1055000)
  | .forcedUnrecorded => .forced (current s events) forcedAt (.refreshed false (some fpSuccessor)) evPre
  | .forcedEnded => .forced (current s events) forcedAt (.c9Unavailable (some .intervalEnded)) { evPre with rows := [rowAB, rowBC] }
  | .complete => .complete (current s events) completeAt evFull
  | .completeWatchOpen => .complete (current s events) completeAt { evFull with rows := [rowAB, { rowBA with verdict := none }] }
  | .completeFinding => .complete (current s events) completeAt (withA evFull 1035000)
  | .completeInFlight => .complete (current s events) completeAt { evFull with switchInFlight := true }
  | .completeStale => .complete (current s events + 50) completeAt evFull

private def happyTemplates : List Template := [.begin, .mark, .preSwitch, .send, .persist, .forcedOk, .complete]

private def build (picks : List Template) : List Event :=
  (picks.foldl (fun (acc : List Event × State) t =>
    let (events, s) := acc
    let e := resolve s events t
    (events ++ [e], (step s e).state)) ([], initial)).1

private def traceJson (name : String) (events : List Event) : String :=
  let (steps, final) := events.foldl (fun (acc : List String × State) e =>
    let (steps, s) := acc
    let r := step s e
    (steps ++ [obj [("outcome", outcomeJson r.outcome), ("posts", num r.posts)]], r.state)) ([], initial)
  obj [("rule", q "trace"), ("name", q name), ("input", obj [("events", arr (events.map eventJson))]),
    ("expected", obj [("steps", arr steps), ("state", stateJson final)])]

private def scenarioTraces : List (String × List Event) := [
  ("witness: happy", happy), ("witness: reuse answer", reuse), ("witness: straddle rowBA", straddle),
  ("witness: A inside I' at pre-switch", aInsidePrimePreSwitch),
  ("witness: A inside I' at complete", aInsidePrimeComplete),
  ("witness: A inside I' at restart", aInsidePrimeRestart),
  ("witness: switch in flight, then recovered", inFlightThenRecovered),
  ("sol: both clients refreshed", bothRefreshed), ("sol: session sent its refresh", sessionSent),
  ("sol: session under another CODEX_HOME", foreignHome),
  ("sol: B to C between pre-switch and the locked send", intervalEndedBeforeSend),
  ("sol: CAS miss with healthy locks", casMissHealthyLocks),
  ("lock lost: restart during the POST", casMissLockLost),
  ("opus: a fence copy of rowAB's publish keeps the findings", fenceCopyKeepsFindings),
  ("sol: a 429 after the send is terminal; the retry makes no POST", httpTransientThenRetry),
  ("sol: a not-sent after the 429's restart-required is refused", notSentAfterRestartRequired),
  ("a not-sent after a recorded 429 is refused", notSentAfterReached),
  ("a proven no-send rearms the attempt; the retry makes its one POST", notSentThenRetry),
  ("an unknown outcome, then spend-held: the token is never resent", unknownThenSpendHeld),
  ("sol: --complete with a session log read before the send", staleSessionLog)]

private def insertAt (xs : List Template) (i : Nat) (t : Template) : List Template := xs.take i ++ [t] ++ xs.drop i
private def replaceAt (xs : List Template) (i : Nat) (t : Template) : List Template := xs.take i ++ [t] ++ xs.drop (i + 1)

private def templateName (t : Template) : String := (reprStr t).replace "Template." ""

private def pairStarts : List Template :=
  [.begin, .restart, .beginGate, .mark, .markGone, .preFinding, .send, .persist, .forcedReuse, .completeFinding,
    .forcedTransient, .notSent, .reached]

private def enumeratedTraces : List (String × List Event) :=
  let inserts := (List.range (happyTemplates.length + 1)).flatMap fun i => templates.map fun t =>
    ("insert " ++ templateName t ++ " at " ++ toString i, build (insertAt happyTemplates i t))
  let replaces := (List.range happyTemplates.length).flatMap fun i => templates.map fun t =>
    ("replace " ++ toString i ++ " with " ++ templateName t, build (replaceAt happyTemplates i t))
  let pairs := pairStarts.flatMap fun t1 => templates.map fun t2 =>
    ("begin then " ++ templateName t1 ++ ", " ++ templateName t2, build [.begin, t1, t2])
  inserts ++ replaces ++ pairs

private def onlyA (pid : Nat) (startedAt : Option Nat := some aSessionStart) (binding : Binding := .bound) : Session :=
  { pid := pid, holders := [slotA], startedAt := startedAt, binding := binding }

private def beginCases : List (String × Snapshot) :=
  let base := snapAt beginAt
  [ ("admits a fresh, bound, only A session inside the window", base),
    ("flag-off comes first", { base with flagEnabled := false, stopLatched := true, liveIdentity := some slotB }),
    ("stop-latched", { base with stopLatched := true, liveIdentity := some slotB }),
    ("a-not-live: the live identity is not active_login", { base with liveIdentity := some slotB }),
    ("a-not-live: active_login is unknown", { base with activeLogin := none }),
    ("a-not-live: the live identity is unknown", { base with liveIdentity := none }),
    ("a-not-adopted: the live fingerprint differs", { base with liveFp := some fpB }),
    ("a-not-adopted: the live fingerprint is unknown", { base with liveFp := none }),
    ("a-not-adopted: A's slot fingerprint is unknown", { base with aSlotFp := none }),
    ("watch-open", { base with watchOpen := true }),
    ("fence-set", { base with fenceSet := true }),
    ("a-window: A expires 1 ms inside 10 min", { base with aJwtExp := beginAt + beginMinMs - 1 }),
    ("the window includes exactly 10 min", { base with aJwtExp := beginAt + beginMinMs }),
    ("the window includes exactly 45 min", { base with aJwtExp := beginAt + beginMaxMs }),
    ("a-window: A expires 1 ms past 45 min", { base with aJwtExp := beginAt + beginMaxMs + 1 }),
    ("a-window: A already expired", { base with aJwtExp := beginAt - 1 }),
    ("a-spend-held", { base with aSpendHeld := true }),
    ("no-a-session: no process holds A", { base with sessions := [] }),
    ("no-a-session: the only A process also holds B", { base with sessions := [{ onlyA 9 with holders := [slotA, slotB] }] }),
    ("a-sessions-many: another process may hold A, named by pid",
      { base with sessions := [onlyA 7, { onlyA 207 with holders := [slotB, slotA] }, { onlyA 31 with holders := [slotA, slotC] }] }),
    ("a-sessions-many: two processes hold only A", { base with sessions := [onlyA 301, onlyA 7, { onlyA 5 with holders := [slotB] }] }),
    ("a process that holds no account is not an A session", { base with sessions := [onlyA 7, { onlyA 9 with holders := [] }] }),
    ("a-session-stale: started at A's grant", { base with sessions := [onlyA 7 (some aGrantAt)] }),
    ("a session started 1 ms after A's grant is fresh", { base with sessions := [onlyA 7 (some (aGrantAt + 1))] }),
    ("a-session-stale: unparseable start", { base with sessions := [onlyA 7 none] }),
    ("a-session-unbound: another CODEX_HOME", { base with sessions := [onlyA 7 (binding := .foreign)] }),
    ("a-session-unbound: binding unknown", { base with sessions := [onlyA 7 (binding := .unknown)] }),
    ("pi-shares-a", { base with pi := .shares }),
    ("pi-unreadable", { base with pi := .unknown }) ]

private def beginCaseJson (c : String × Snapshot) : String :=
  obj [("rule", q "begin"), ("name", q c.1), ("input", snapshotJson c.2), ("expected", beginAnswerJson (beginRefusal c.2))]

private def fixture : String :=
  let cases := decideCases.map decideCaseJson ++ consumes.map classifyCaseJson ++ admitCases ++ beginCases.map beginCaseJson ++
    (scenarioTraces ++ enumeratedTraces).map fun (name, events) => traceJson name events
  let evidence := obj (named.map fun (name, ev) => (name, evidenceJson ev))
  "{\"evidence\":" ++ evidence ++ ",\n\"cases\":[\n" ++ String.intercalate ",\n" cases ++ "\n]}\n"

def main (args : List String) : IO UInt32 := do
  let output := args.getD 0 "../../test/fixtures/codex-l13-model-cases.json"
  IO.FS.writeFile output fixture
  IO.println s!"generated {decideCases.length + consumes.length + admitCases.length + beginCases.length + scenarioTraces.length + enumeratedTraces.length} fixed cases"
  return 0

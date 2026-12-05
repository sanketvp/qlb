import Model

namespace CodexL13.Scenarios

def slotA : Nat := 1
def slotB : Nat := 2
def slotC : Nat := 3
def fpA : Nat := 10
def fpSuccessor : Nat := 11
def fpB : Nat := 20

def beginAt : Nat := 100000
def aGrantAt : Nat := 40000
def aSessionStart : Nat := 50000
/-- 15 minutes after `--begin`, inside its 10 to 45 minute window. -/
def aJwtExp : Nat := beginAt + 900000
def abPublishedAt : Nat := 994000
def abCommittedAt : Nat := 995000
def sessionRefusedAt : Nat := 1004000
def markAt : Nat := 1005000
def preSwitchAt : Nat := 1065000
def sendAt : Nat := 1065500
def refreshAt : Nat := 1066000
def forcedAt : Nat := 1067000
def baPublishedAt : Nat := 1075000
def baCommittedAt : Nat := 1076000
def completeAt : Nat := 1085000

def paneOne : Session := { pid := 7, holders := [slotA], startedAt := some aSessionStart, binding := .bound }

/-- An admissible `--begin` snapshot at `now`: A live and adopted, its token 15 minutes from expiry. -/
def snapAt (now : Nat) (binding : Binding := .bound) : Snapshot :=
  { now := now, flagEnabled := true, stopLatched := false, liveIdentity := some slotA, activeLogin := some slotA,
    liveFp := some fpA, aSlotFp := some fpA, watchOpen := false, fenceSet := false, aJwtExp := now + 900000,
    aGrantAt := aGrantAt, aSpendHeld := false,
    sessions := [{ paneOne with binding := binding }, { pid := 8, holders := [slotB], startedAt := some 10000, binding := .bound }],
    pi := .separate }

def rowAB : Row :=
  { id := 21, ts := abCommittedAt, publishedAt := some abPublishedAt, committedAt := some abCommittedAt,
    manual := true, outcome := .ok, src := some slotA, dst := slotB, publishedFp := some fpB, verdict := some .confirmed }

def rowBA : Row :=
  { id := 22, ts := baCommittedAt, publishedAt := some baPublishedAt, committedAt := some baCommittedAt,
    manual := true, outcome := .ok, src := some slotB, dst := slotA, publishedFp := some fpSuccessor, verdict := some .confirmed }

def rowBC : Row :=
  { id := 22, ts := 1065200, publishedAt := some 1065100, committedAt := some 1065200,
    manual := true, outcome := .ok, src := some slotB, dst := slotC, publishedFp := some 30, verdict := none }

def fenceCopy : Row :=
  { rowAB with id := 23, ts := 1035000, committedAt := none, verdict := none }

def refusal : Observation := { sessionStart := aSessionStart, grantFp := fpA, sent := false, at_ := sessionRefusedAt }

def sentBy (at_ : Nat) : Observation := { sessionStart := aSessionStart, grantFp := fpA, sent := true, at_ := at_ }

def sample (start : Nat) (identity : Nat := slotB) : Sample :=
  { readStart := start, readEnd := start + 500, valid := true, identity := some identity }

def watched : List Sample :=
  (List.range 10).map (fun k => sample (abCommittedAt + 8000 * k)) ++ [sample 1073000]

def samplesBefore (t : Nat) : List Sample := watched.filter (fun s => s.readEnd < t)

def evNone : Evidence :=
  { switchInFlight := false, rows := [], stop := none, samples := [], aLineage := [], pi := .separate, session := [],
    sessionCoveredTo := 0 }

def evPre : Evidence :=
  { evNone with rows := [rowAB], samples := samplesBefore preSwitchAt, session := [refusal], sessionCoveredTo := preSwitchAt }

def evFull : Evidence := { evPre with rows := [rowAB, rowBA], samples := watched, sessionCoveredTo := completeAt }

def withA (ev : Evidence) (start : Nat) : Evidence := { ev with samples := ev.samples ++ [sample start slotA] }

def sendFacts (ev : Evidence := evPre) : SendFacts :=
  { now := sendAt, expectedFp := fpA, freshFp := fpA, activeLogin := some slotB, liveIdentity := some slotB, ev := ev }

def happy (id : Nat := 1) (binding : Binding := .bound) (pre : Evidence := evPre) (full : Evidence := evFull) : List Event :=
  [ .begin id false (snapAt beginAt binding) evNone,
    .mark id markAt false pre,
    .preSwitch id preSwitchAt true pre,
    .send id (sendFacts pre),
    .persist id fpSuccessor refreshAt,
    .forced id forcedAt (.refreshed true (some fpSuccessor)) pre,
    .complete id completeAt full ]

def refreshedPrefix : List Event := (happy).take 6

def reuse : List Event :=
  (happy).take 4 ++ [.forced 1 forcedAt (.dead .reused) evPre]

def straddle : List Event := happy (full := withA evFull (baPublishedAt - 300))

def aInsidePrimePreSwitch : List Event :=
  (happy).take 2 ++ [.preSwitch 1 preSwitchAt true (withA evPre 1055000)]

def aInsidePrimeComplete : List Event :=
  refreshedPrefix ++ [.complete 1 (preSwitchAt + 15000) (withA { evPre with samples := watched.filter (·.readEnd < 1080000) } 1071000)]

def aInsidePrimeRestart : List Event :=
  (happy).take 2 ++ [.begin 2 true (snapAt preSwitchAt) (withA evPre 1055000)]

def inFlightThenRecovered : List Event :=
  let afterRename := withA { evPre with samples := watched } (baPublishedAt + 1000)
  refreshedPrefix ++
    [ .complete 1 completeAt { afterRename with switchInFlight := true },
      .complete 1 (completeAt + 1000) (withA evFull (baPublishedAt + 1000)) ]

def bothRefreshed : List Event := happy (pre := { evPre with session := [] }) (full := { evFull with session := [] })

def sessionSent : List Event := happy (full := { evFull with session := [refusal, sentBy 1068000] })

def foreignHome : List Event := happy (binding := .foreign)

def intervalEndedBeforeSend : List Event :=
  let underLock := { evPre with rows := [rowAB, rowBC] }
  (happy).take 3 ++
    [ .send 1 (sendFacts underLock),
      .forced 1 forcedAt (.c9Unavailable (some .intervalEnded)) underLock ]

def casMissHealthyLocks : List Event :=
  (happy).take 4 ++
    [ .complete 1 forcedAt (withA evPre 1060000),
      .persist 1 fpSuccessor refreshAt,
      .forced 1 forcedAt (.refreshed false (some fpSuccessor)) evPre ]

def casMissLockLost : List Event :=
  (happy).take 4 ++
    [ .begin 2 true (snapAt (preSwitchAt + 500)) evPre,
      .persist 1 fpSuccessor refreshAt,
      .forced 1 forcedAt (.refreshed false (some fpSuccessor)) evPre ]

def fenceCopyKeepsFindings : List Event :=
  (happy).take 2 ++ [.preSwitch 1 preSwitchAt true (withA { evPre with rows := [rowAB, fenceCopy] } 1055000)]

/-- A 429 after the send reached OpenAI: the attempt stays `sent`, and the retry makes no POST. -/
def httpTransientThenRetry : List Event :=
  (happy).take 4 ++
    [ .forced 1 forcedAt .transient evPre,
      .preSwitch 1 (forcedAt + 1000) true evPre,
      .send 1 { sendFacts with now := forcedAt + 1000 } ]

/-- Sol's trace: a `not-sent` after the 429's restart-required, then a retry. -/
def notSentAfterRestartRequired : List Event :=
  (happy).take 4 ++
    [ .forced 1 forcedAt .transient evPre,
      .transport 1 .notSent,
      .preSwitch 1 (forcedAt + 1000) true evPre,
      .send 1 { sendFacts with now := forcedAt + 1000 } ]

/-- The transport reports the 429, then a `not-sent` for the same send arrives. -/
def notSentAfterReached : List Event :=
  (happy).take 4 ++
    [ .transport 1 (.reached 429),
      .forced 1 forcedAt .transient evPre,
      .transport 1 .notSent,
      .preSwitch 1 (forcedAt + 1000) true evPre,
      .send 1 { sendFacts with now := forcedAt + 1000 } ]

/-- The POST never left: the release rearms the attempt, and the retry makes the attempt's one provider POST. -/
def notSentThenRetry : List Event :=
  (happy).take 4 ++
    [ .transport 1 .notSent,
      .forced 1 forcedAt .transient evPre,
      .preSwitch 1 (forcedAt + 1000) true evPre,
      .send 1 { sendFacts with now := forcedAt + 1000 },
      .transport 1 (.reached 200),
      .persist 1 fpSuccessor (forcedAt + 1500),
      .forced 1 (forcedAt + 2000) (.refreshed true (some fpSuccessor)) evPre,
      .complete 1 completeAt evFull ]

/-- The transport threw after it connected: consume keeps the spend held, the attempt closes, and the token is never resent. -/
def unknownThenSpendHeld : List Event :=
  (happy).take 4 ++
    [ .transport 1 .unknown,
      .forced 1 forcedAt .spendHeld evPre,
      .transport 1 .notSent,
      .send 1 { sendFacts with now := forcedAt + 1000 } ]

/-- `--complete` combines the final rows with a session log read before the A session's send. -/
def staleSessionLog : List Event :=
  refreshedPrefix ++
    [ .complete 1 completeAt { evFull with sessionCoveredTo := forcedAt + 1000 },
      .complete 1 (completeAt + 1000) { evFull with session := [refusal, sentBy 1070000] } ]

end CodexL13.Scenarios

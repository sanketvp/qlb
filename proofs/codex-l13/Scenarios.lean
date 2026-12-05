import Model

/-
One C9 rehearsal timeline (milliseconds) shared by the witnesses in Proofs and
the generated cases in Gen. Slot A is 1, B is 2, C is 3. A's predecessor grant
is fingerprint 10 and QLB's forced successor is 11; B's grant is 20.
-/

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
def aJwtExp : Nat := 115000
def abPublishedAt : Nat := 109000
def abCommittedAt : Nat := 110000
def sessionRefusedAt : Nat := 119000
def markAt : Nat := 120000
def preSwitchAt : Nat := 180000
def sendAt : Nat := 180500
def refreshAt : Nat := 181000
def forcedAt : Nat := 182000
def baPublishedAt : Nat := 190000
def baCommittedAt : Nat := 191000
def completeAt : Nat := 200000

def seed (id : Nat) (binding : Binding := .bound) (at_ : Nat := beginAt) : Seed :=
  { id := id, beginAt := at_, aSlot := slotA, aLineageFp := fpA, aGrantAt := aGrantAt, aJwtExp := aJwtExp,
    aSessionStart := some aSessionStart, aSessionBinding := binding }

def rowAB : Row :=
  { id := 21, ts := abCommittedAt, publishedAt := some abPublishedAt, committedAt := some abCommittedAt,
    manual := true, outcome := .ok, src := some slotA, dst := slotB, publishedFp := some fpB, verdict := some .confirmed }

def rowBA : Row :=
  { id := 22, ts := baCommittedAt, publishedAt := some baPublishedAt, committedAt := some baCommittedAt,
    manual := true, outcome := .ok, src := some slotB, dst := slotA, publishedFp := some fpSuccessor, verdict := some .confirmed }

/-- A manual B→C switch that committed after `--pre-switch` saw B and before the send took the locks. -/
def rowBC : Row :=
  { id := 22, ts := 179600, publishedAt := some 179500, committedAt := some 179600,
    manual := true, outcome := .ok, src := some slotB, dst := slotC, publishedFp := some 30, verdict := none }

/-- A rowBA candidate written when a fence on rowAB's own publish resolves: rowAB's publish time, no commit. -/
def fenceCopy : Row :=
  { rowAB with id := 23, ts := 150000, committedAt := none, verdict := none }

/-- The A session refused A's expired grant. -/
def refusal : Observation := { sessionStart := aSessionStart, grantFp := fpA, sent := false, at_ := sessionRefusedAt }

/-- The A session sent a native refresh POST. -/
def sentBy (at_ : Nat) : Observation := { sessionStart := aSessionStart, grantFp := fpA, sent := true, at_ := at_ }

def sample (start : Nat) (identity : Nat := slotB) : Sample :=
  { readStart := start, readEnd := start + 500, valid := true, identity := some identity }

/-- Every 8 s from rowAB's commit, then one at 188 s: no gap over 10 s up to rowBA's publish. -/
def watched : List Sample :=
  (List.range 10).map (fun k => sample (abCommittedAt + 8000 * k)) ++ [sample 188000]

def samplesBefore (t : Nat) : List Sample := watched.filter (fun s => s.readEnd < t)

def evNone : Evidence :=
  { switchInFlight := false, rows := [], stop := none, samples := [], aLineage := [], pi := .separate, session := [] }

/-- What `--pre-switch` and the forced refresh see: rowAB, samples so far, the session's refusal. -/
def evPre : Evidence :=
  { evNone with rows := [rowAB], samples := samplesBefore preSwitchAt, session := [refusal] }

/-- What `--complete` sees after rowBA's watch confirmed. -/
def evFull : Evidence := { evPre with rows := [rowAB, rowBA], samples := watched }

def withA (ev : Evidence) (start : Nat) : Evidence := { ev with samples := ev.samples ++ [sample start slotA] }

def sendFacts (ev : Evidence := evPre) : SendFacts :=
  { expectedFp := fpA, freshFp := fpA, activeLogin := some slotB, liveIdentity := some slotB, ev := ev }

def happy (id : Nat := 1) (binding : Binding := .bound) (pre : Evidence := evPre) (full : Evidence := evFull) : List Event :=
  [ .begin none false (seed id binding) evNone,
    .mark id markAt false pre,
    .preSwitch id preSwitchAt true pre,
    .send id sendAt (sendFacts pre),
    .persist id fpSuccessor refreshAt,
    .forced id forcedAt (.refreshed true (some fpSuccessor)) pre,
    .complete id completeAt full ]

/-- The happy trace up to and including the forced refresh. -/
def refreshedPrefix : List Event := (happy).take 6

/-- W2: the forced refresh is answered with a reuse error. -/
def reuse : List Event :=
  (happy).take 4 ++ [.forced 1 forcedAt (.dead .reused) evPre]

/-- W3: an A sample that straddles rowBA's publish counts for nothing. -/
def straddle : List Event := happy (full := withA evFull (baPublishedAt - 300))

/-- W4: the old session wrote A back inside `I'` before rowBA exists, seen at `--pre-switch`. -/
def aInsidePrimePreSwitch : List Event :=
  (happy).take 2 ++ [.preSwitch 1 preSwitchAt true (withA evPre 170000)]

/-- W4 at `--complete`, after the forced refresh, while rowBA is still absent. -/
def aInsidePrimeComplete : List Event :=
  refreshedPrefix ++ [.complete 1 (preSwitchAt + 15000) (withA { evPre with samples := watched.filter (·.readEnd < 195000) } 186000)]

/-- W4 at `--begin --restart`. -/
def aInsidePrimeRestart : List Event :=
  (happy).take 2 ++ [.begin none true (seed 2 (at_ := preSwitchAt)) (withA evPre 170000)]

/-- W5: a switch back to A renamed and wrote no row yet; after recovery writes rowBA it verifies. -/
def inFlightThenRecovered : List Event :=
  let afterRename := withA { evPre with samples := watched } (baPublishedAt + 1000)
  refreshedPrefix ++
    [ .complete 1 completeAt { afterRename with switchInFlight := true },
      .complete 1 (completeAt + 1000) (withA evFull (baPublishedAt + 1000)) ]

/-- Sol HIGH 1: both clients refreshed A; nothing shows the old session refused, so no receipt. -/
def bothRefreshed : List Event := happy (pre := { evPre with session := [] }) (full := { evFull with session := [] })

/-- Sol HIGH 1: the old session refused, then sent its own refresh inside I: a finding. -/
def sessionSent : List Event := happy (full := { evFull with session := [refusal, sentBy 183000] })

/-- Sol HIGH 1: a session that runs with another CODEX_HOME answers for unrelated credentials. -/
def foreignHome : List Event := happy (binding := .foreign)

/-- Sol HIGH 2: a manual B→C switch commits between `--pre-switch` and the locked send. -/
def intervalEndedBeforeSend : List Event :=
  let underLock := { evPre with rows := [rowAB, rowBC] }
  (happy).take 3 ++
    [ .send 1 sendAt (sendFacts underLock),
      .forced 1 forcedAt (.c9Unavailable (some .intervalEnded)) underLock ]

/-- Sol MEDIUM: `--complete` closes on a finding through SQLite alone while the POST runs; locks are healthy. -/
def casMissHealthyLocks : List Event :=
  (happy).take 4 ++
    [ .complete 1 forcedAt (withA evPre 175000),
      .persist 1 fpSuccessor refreshAt,
      .forced 1 forcedAt (.refreshed false (some fpSuccessor)) evPre ]

/-- D30: the locks were lost and a restart closed the attempt during the POST. -/
def casMissLockLost : List Event :=
  (happy).take 4 ++
    [ .begin none true (seed 2 (at_ := preSwitchAt + 500)) evPre,
      .persist 1 fpSuccessor refreshAt,
      .forced 1 forcedAt (.refreshed false (some fpSuccessor)) evPre ]

/-- Opus review: a fence copy of rowAB's publish ends nothing, so an A sample after it is still a finding. -/
def fenceCopyKeepsFindings : List Event :=
  (happy).take 2 ++ [.preSwitch 1 preSwitchAt true (withA { evPre with rows := [rowAB, fenceCopy] } 170000)]

end CodexL13.Scenarios

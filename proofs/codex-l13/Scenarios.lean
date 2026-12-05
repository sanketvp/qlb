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

def rowBC : Row :=
  { id := 22, ts := 180200, publishedAt := some 180100, committedAt := some 180200,
    manual := true, outcome := .ok, src := some slotB, dst := slotC, publishedFp := some 30, verdict := none }

def fenceCopy : Row :=
  { rowAB with id := 23, ts := 150000, committedAt := none, verdict := none }

def refusal : Observation := { sessionStart := aSessionStart, grantFp := fpA, sent := false, at_ := sessionRefusedAt }

def sentBy (at_ : Nat) : Observation := { sessionStart := aSessionStart, grantFp := fpA, sent := true, at_ := at_ }

def sample (start : Nat) (identity : Nat := slotB) : Sample :=
  { readStart := start, readEnd := start + 500, valid := true, identity := some identity }

def watched : List Sample :=
  (List.range 10).map (fun k => sample (abCommittedAt + 8000 * k)) ++ [sample 188000]

def samplesBefore (t : Nat) : List Sample := watched.filter (fun s => s.readEnd < t)

def evNone : Evidence :=
  { switchInFlight := false, rows := [], stop := none, samples := [], aLineage := [], pi := .separate, session := [] }

def evPre : Evidence :=
  { evNone with rows := [rowAB], samples := samplesBefore preSwitchAt, session := [refusal] }

def evFull : Evidence := { evPre with rows := [rowAB, rowBA], samples := watched }

def withA (ev : Evidence) (start : Nat) : Evidence := { ev with samples := ev.samples ++ [sample start slotA] }

def sendFacts (ev : Evidence := evPre) : SendFacts :=
  { now := sendAt, expectedFp := fpA, freshFp := fpA, activeLogin := some slotB, liveIdentity := some slotB, ev := ev }

def happy (id : Nat := 1) (binding : Binding := .bound) (pre : Evidence := evPre) (full : Evidence := evFull) : List Event :=
  [ .begin none false (seed id binding) evNone,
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
  (happy).take 2 ++ [.preSwitch 1 preSwitchAt true (withA evPre 170000)]

def aInsidePrimeComplete : List Event :=
  refreshedPrefix ++ [.complete 1 (preSwitchAt + 15000) (withA { evPre with samples := watched.filter (·.readEnd < 195000) } 186000)]

def aInsidePrimeRestart : List Event :=
  (happy).take 2 ++ [.begin none true (seed 2 (at_ := preSwitchAt)) (withA evPre 170000)]

def inFlightThenRecovered : List Event :=
  let afterRename := withA { evPre with samples := watched } (baPublishedAt + 1000)
  refreshedPrefix ++
    [ .complete 1 completeAt { afterRename with switchInFlight := true },
      .complete 1 (completeAt + 1000) (withA evFull (baPublishedAt + 1000)) ]

def bothRefreshed : List Event := happy (pre := { evPre with session := [] }) (full := { evFull with session := [] })

def sessionSent : List Event := happy (full := { evFull with session := [refusal, sentBy 183000] })

def foreignHome : List Event := happy (binding := .foreign)

def intervalEndedBeforeSend : List Event :=
  let underLock := { evPre with rows := [rowAB, rowBC] }
  (happy).take 3 ++
    [ .send 1 (sendFacts underLock),
      .forced 1 forcedAt (.c9Unavailable (some .intervalEnded)) underLock ]

def casMissHealthyLocks : List Event :=
  (happy).take 4 ++
    [ .complete 1 forcedAt (withA evPre 175000),
      .persist 1 fpSuccessor refreshAt,
      .forced 1 forcedAt (.refreshed false (some fpSuccessor)) evPre ]

def casMissLockLost : List Event :=
  (happy).take 4 ++
    [ .begin none true (seed 2 (at_ := preSwitchAt + 500)) evPre,
      .persist 1 fpSuccessor refreshAt,
      .forced 1 forcedAt (.refreshed false (some fpSuccessor)) evPre ]

def fenceCopyKeepsFindings : List Event :=
  (happy).take 2 ++ [.preSwitch 1 preSwitchAt true (withA { evPre with rows := [rowAB, fenceCopy] } 170000)]

end CodexL13.Scenarios

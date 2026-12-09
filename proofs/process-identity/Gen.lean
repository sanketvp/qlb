import Model
import Proofs

open ProcessIdentity

private def recordPidNs : Nat := 4026531836
private def recordTimeNs : Nat := 4026531834
private def recordOwner : Identity := { bootId := 0, pidNs := recordPidNs, timeNs := recordTimeNs, ticks := 1234567 }
/-- 2^53 + 1, which a Number comparison reads as equal to 2^53. -/
private def bigOwner : Identity := { recordOwner with ticks := 9007199254740993 }

private def bootText (n : Nat) : String :=
  if n == 0 then "0f6c2a1e-4b7d-4e2a-9c3b-5d8e1f2a3b4c" else "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"

private def identityText (id : Identity) : String :=
  "proc:" ++ bootText id.bootId ++ ":" ++ toString id.pidNs ++ ":" ++ toString id.timeNs ++ ":" ++ toString id.ticks

private def letters : List Char :=
  (List.range 26).map (fun i => Char.ofNat (65 + i)) ++ (List.range 26).map (fun i => Char.ofNat (97 + i))

private def otherStates : List Char := letters.filter fun c => !gone c && !running c

private inductive Read where
  | same | other | unreadable
  deriving DecidableEq

private def reads : List Read := [.same, .other, .unreadable]

private def bootRead : Read → Option Nat
  | .same => some 0 | .other => some 1 | .unreadable => none

/-- Another namespace reads as the record's other namespace inode, so a swapped comparison matches. -/
private def pidRead : Read → Option Nat
  | .same => some recordPidNs | .other => some recordTimeNs | .unreadable => none

private def timeRead : Read → Option Nat
  | .same => some recordTimeNs | .other => some recordPidNs | .unreadable => none

private inductive StatClass where
  | unreadable | gone | other | runLt | runEq | runGt

private def statClasses : List StatClass := [.unreadable, .gone, .other, .runLt, .runEq, .runGt]

/-- Rotates the state letter of each class by `j`, so the cases use every letter of the small classes. -/
private def statFor (r : Identity) (j : Nat) : StatClass → Option (Char × Nat)
  | .unreadable => none
  | .gone => some (goneStates.getD (j % goneStates.length) 'Z', r.ticks)
  | .other => some (otherStates.getD (j % otherStates.length) 'U', r.ticks)
  | .runLt => some (runningStates.getD (j % runningStates.length) 'R', r.ticks - 1)
  | .runEq => some (runningStates.getD (j % runningStates.length) 'R', r.ticks)
  | .runGt => some (runningStates.getD (j % runningStates.length) 'R', r.ticks + 1)

private def proofSignals : List (Bool × Signal) :=
  [(true, .absent), (true, .present), (true, .unknown), (false, .absent), (false, .present), (false, .unknown)]

private structure Case where
  recorded : String
  facts : Facts
  deriving DecidableEq

private def procCase (r : Identity) (boot pid time : Read) (proven : Bool) (signal : Signal)
    (stat : Option (Char × Nat)) : Case :=
  { recorded := identityText r,
    facts := { recorded := .proc r, bootId := bootRead boot, pidNs := pidRead pid, timeNs := timeRead time,
               procfsProven := proven, signal := signal, stat := stat } }

private def indexed {α : Type} (xs : List α) : List (α × Nat) := xs.zip (List.range xs.length)

/-- Matching namespaces: every boot read, procfs proof, signal and stat class. -/
private def decisive : List Case :=
  let rows := reads.flatMap fun b => proofSignals.map fun ps => (b, ps)
  (indexed rows).flatMap fun ((b, proven, signal), j) =>
    statClasses.map fun sc => procCase recordOwner b .same .same proven signal (statFor recordOwner j sc)

/-- The 24 boot and namespace reads with a namespace that differs or cannot be read. -/
private def mismatchedScopes : List (Read × Read × Read) :=
  reads.flatMap fun p => reads.flatMap fun t =>
    if p = .same ∧ t = .same then [] else reads.map fun b => (b, p, t)

/-- Each mismatched scope with every stat class and two of the six proof and signal pairs, rotating so that each
pair meets 8 of the 24 scopes: 288 of the 864 cases. -/
private def namespaces : List Case :=
  (indexed mismatchedScopes).flatMap fun ((b, p, t), s) =>
    [s % 6, (s + 3) % 6].flatMap fun q =>
      let (proven, signal) := proofSignals.getD q (true, .absent)
      statClasses.map fun sc => procCase recordOwner b p t proven signal (statFor recordOwner s sc)

/-- Every state letter, on a live owner's reads with equal ticks. -/
private def letterSweep : List Case :=
  letters.map fun c => procCase recordOwner .same .same .same true .present (some (c, recordOwner.ticks))

private def otherRecords : List (Recorded × String) :=
  [(.legacy, "Mon Nov 13 10:00:00 2023"), (.legacy, ""), (.unverifiable, "proc:unverifiable"),
   (.unverifiable, "proc:" ++ bootText 0 ++ ":" ++ toString recordPidNs ++ ":" ++ toString recordTimeNs),
   (.unverifiable, "proc:" ++ (bootText 0).toUpper ++ ":" ++ toString recordPidNs ++ ":" ++ toString recordTimeNs ++
     ":" ++ toString recordOwner.ticks)]

private def otherRecordCases : List Case :=
  (indexed otherRecords).flatMap fun ((recorded, text), k) =>
    [Read.same, .unreadable].flatMap fun b => proofSignals.flatMap fun (proven, signal) =>
      [StatClass.unreadable, .runEq].map fun sc =>
        { recorded := text,
          facts := { recorded := recorded, bootId := bootRead b, pidNs := pidRead .same, timeNs := timeRead .same,
                     procfsProven := proven, signal := signal, stat := statFor recordOwner k sc } }

private def bigTicks : List Case :=
  [StatClass.runLt, .runEq, .runGt].map fun sc => procCase bigOwner .same .same .same true .present (statFor bigOwner 0 sc)

private def quoted (s : String) : String := "\"" ++ s ++ "\""

private def optJson : Option String → String
  | none => "null"
  | some s => quoted s

private def signalText : Signal → String
  | .absent => "absent" | .present => "present" | .unknown => "unknown"

private def livenessText : Liveness → String
  | .alive => "alive" | .dead => "dead" | .unknown => "unknown"

private def statJson : Option (Char × Nat) → String
  | none => "null"
  | some (c, t) => "{\"state\":" ++ quoted c.toString ++ ",\"ticks\":" ++ quoted (toString t) ++ "}"

private def sightingJson : Sighting → String
  | .running id => "{\"state\":\"running\",\"lstart\":" ++ quoted (identityText id) ++ "}"
  | .exited => "{\"state\":\"exited\"}"
  | .unknown => "{\"state\":\"unknown\"}"

private def caseJson (c : Case) : String :=
  let f := c.facts
  "{\"recorded\":" ++ quoted c.recorded ++
  ",\"bootId\":" ++ optJson (f.bootId.map bootText) ++
  ",\"pidNs\":" ++ optJson (f.pidNs.map toString) ++
  ",\"timeNs\":" ++ optJson (f.timeNs.map toString) ++
  ",\"procfsProven\":" ++ (if f.procfsProven then "true" else "false") ++
  ",\"signal\":" ++ quoted (signalText f.signal) ++
  ",\"stat\":" ++ statJson f.stat ++
  ",\"sighting\":" ++ sightingJson (sight f) ++
  ",\"liveness\":" ++ quoted (livenessText (liveness f)) ++ "}"

private def maxLines : Nat := 600

def main (args : List String) : IO UInt32 := do
  let output := args.getD 0 "../../test/fixtures/process-identity-model-cases.json"
  let cases := (decisive ++ namespaces ++ letterSweep ++ otherRecordCases ++ bigTicks).eraseDups
  if cases.length + 2 > maxLines then
    IO.eprintln s!"{cases.length} cases exceed {maxLines} fixture lines"
    return 1
  IO.FS.writeFile output ("[\n" ++ String.intercalate ",\n" (cases.map caseJson) ++ "\n]\n")
  IO.println s!"decisive {decisive.length}, namespaces {namespaces.length}, letters {letterSweep.length}, other records {otherRecordCases.length}, big ticks {bigTicks.length}; wrote {cases.length} cases"
  return 0

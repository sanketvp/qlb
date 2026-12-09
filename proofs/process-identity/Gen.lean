import Model
import Proofs

open ProcessIdentity

private def recordPidNs : Nat := 4026531836
private def recordTimeNs : Nat := 4026531834
private def otherPidNs : Nat := 4026532001
private def otherTimeNs : Nat := 4026532002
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

private def pidRead : Read → Option Nat
  | .same => some recordPidNs | .other => some otherPidNs | .unreadable => none

private def timeRead : Read → Option Nat
  | .same => some recordTimeNs | .other => some otherTimeNs | .unreadable => none

private inductive StatClass where
  | unreadable | gone | other | runLt | runEq | runGt

private def statClasses : List StatClass := [.unreadable, .gone, .other, .runLt, .runEq, .runGt]

private def statFor (r : Identity) (letterIndex : Nat) : StatClass → Option Stat
  | .unreadable => none
  | .gone => some ⟨goneStates.getD (letterIndex % goneStates.length) 'Z', r.ticks⟩
  | .other => some ⟨otherStates.getD (letterIndex % otherStates.length) 'U', r.ticks⟩
  | .runLt => some ⟨runningStates.getD (letterIndex % runningStates.length) 'R', r.ticks - 1⟩
  | .runEq => some ⟨runningStates.getD (letterIndex % runningStates.length) 'R', r.ticks⟩
  | .runGt => some ⟨runningStates.getD (letterIndex % runningStates.length) 'R', r.ticks + 1⟩

private def proofSignals : List (Bool × Signal) :=
  [(true, .absent), (true, .present), (true, .unknown), (false, .absent), (false, .present), (false, .unknown)]

private structure Case where
  recorded : String
  facts : Facts
  deriving DecidableEq

private def procCase (r : Identity) (boot pid time : Read) (proven : Bool) (signal : Signal)
    (stat : Option Stat) : Case :=
  { recorded := identityText r,
    facts := { recorded := .proc r, bootId := bootRead boot, pidNs := pidRead pid, timeNs := timeRead time,
               procfsProven := proven, signal := signal, stat := stat } }

private def indexed {α : Type} (xs : List α) : List (α × Nat) := xs.zip (List.range xs.length)

private def matchingNamespaces : List Case :=
  let rows := reads.flatMap fun b => proofSignals.map fun ps => (b, ps)
  (indexed rows).flatMap fun ((b, proven, signal), letterIndex) =>
    statClasses.map fun sc => procCase recordOwner b .same .same proven signal (statFor recordOwner letterIndex sc)

private def mismatchedNamespaceReads : List (Read × Read) :=
  (reads.flatMap fun p => reads.map fun t => (p, t)).filter fun (p, t) => !(p == .same && t == .same)

/-- With the namespaces matched, only the same boot, a proven procfs and a present pid make the verdict turn on the
stat, so that row keeps every stat class. Any other row keeps classes `k` and `k + 3` of six; with `k` the sum of the
namespace, boot and proof-signal indices, each stat class meets every value of any two of those three. -/
private def sampledStatClasses (b : Read) (proven : Bool) (signal : Signal) (k : Nat) : List StatClass :=
  if b == .same && proven && signal == .present then statClasses
  else [statClasses.getD (k % 6) .unreadable, statClasses.getD ((k + 3) % 6) .unreadable]

private def mismatchedNamespaceSample : List Case :=
  (indexed mismatchedNamespaceReads).flatMap fun ((p, t), n) =>
    (indexed reads).flatMap fun (b, bi) =>
      (indexed proofSignals).flatMap fun ((proven, signal), q) =>
        (sampledStatClasses b proven signal (n + bi + q)).map fun sc =>
          procCase recordOwner b p t proven signal (statFor recordOwner (n + bi + q) sc)

private def letterSweep : List Case :=
  letters.map fun c => procCase recordOwner .same .same .same true .present (some ⟨c, recordOwner.ticks⟩)

private def otherRecords : List (Recorded × String) :=
  [(.notProc, "Mon Nov 13 10:00:00 2023"), (.notProc, ""), (.notProc, "x" ++ identityText recordOwner),
   (.unparsedProc, "proc:unverifiable"),
   (.unparsedProc, "proc:" ++ bootText 0 ++ ":" ++ toString recordPidNs ++ ":" ++ toString recordTimeNs),
   -- bootText 0 in upper case, written out: String.toUpper rests on Classical.choice.
   (.unparsedProc, "proc:" ++ "0F6C2A1E-4B7D-4E2A-9C3B-5D8E1F2A3B4C" ++ ":" ++ toString recordPidNs ++ ":" ++ toString recordTimeNs ++
     ":" ++ toString recordOwner.ticks),
   (.unparsedProc, identityText recordOwner ++ ":1")]

/-- Each record with both boot reads and every proof-signal pair; the stat alternates between unreadable and a
live owner's, so a record read as the owner's identity meets the live case. -/
private def otherRecordCases : List Case :=
  (indexed otherRecords).flatMap fun ((recorded, text), k) =>
    (indexed [Read.same, .unreadable]).flatMap fun (b, bi) =>
      (indexed proofSignals).map fun ((proven, signal), q) =>
        let sc := if (bi + q) % 2 == 0 then StatClass.unreadable else .runEq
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

private def statJson : Option Stat → String
  | none => "null"
  | some s => "{\"state\":" ++ quoted s.state.toString ++ ",\"ticks\":" ++ quoted (toString s.ticks) ++ "}"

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
  ",\"sighting\":" ++ sightingJson (procSighting f) ++
  ",\"liveness\":" ++ quoted (livenessText (decideProcLiveness f)) ++ "}"

private def maxLines : Nat := 600

def main (args : List String) : IO UInt32 := do
  let output := args.getD 0 "../../test/fixtures/process-identity-model-cases.json"
  let cases := (matchingNamespaces ++ mismatchedNamespaceSample ++ letterSweep ++ otherRecordCases ++ bigTicks).eraseDups
  if cases.length + 2 > maxLines then
    IO.eprintln s!"{cases.length} cases exceed {maxLines} fixture lines"
    return 1
  IO.FS.writeFile output ("[\n" ++ String.intercalate ",\n" (cases.map caseJson) ++ "\n]\n")
  IO.println s!"matching namespaces {matchingNamespaces.length}, mismatched namespaces {mismatchedNamespaceSample.length} of 864, letters {letterSweep.length}, other records {otherRecordCases.length}, big ticks {bigTicks.length}; wrote {cases.length} cases"
  return 0

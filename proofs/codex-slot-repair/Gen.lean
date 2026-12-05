import Model
import Proofs

open CodexSlotRepair

private def itemJson : Item → String
  | .missing => "{\"kind\":\"missing\"}"
  | .malformed bytes => "{\"kind\":\"malformed\",\"bytes\":" ++ toString bytes ++ "}"
  | .unreadable => "{\"kind\":\"unreadable\"}"
  | .valid fp own => "{\"kind\":\"valid\",\"fp\":" ++ toString fp ++ ",\"own\":" ++ toString own ++ "}"

private def liveJson : Live → String
  | .none => "null"
  | .login fp own => "{\"fp\":" ++ toString fp ++ ",\"own\":" ++ toString own ++ "}"

private def crashJson : Crash → String
  | .none => "\"none\""
  | .interfere => "\"interfere\""
  | .lockLostBeforeCommit => "\"lock-lost-before-commit\""
  | .lockLostBeforeSet => "\"lock-lost-before-set\""
  | .setThrowsBefore => "\"set-throws-before\""
  | .setThrowsAfter => "\"set-throws-after\""

private def outcomeJson : Outcome → String
  | .repaired => "\"repaired\""
  | .failed => "\"failed\""
  | .refused .slotNotFound => "\"slot-not-found\""
  | .refused .slotPresent => "\"slot-present\""
  | .refused .slotDiverged => "\"slot-diverged\""
  | .refused .slotUnreadable => "\"slot-unreadable\""
  | .refused .liveNotSlot => "\"live-not-slot\""
  | .refused .liveSuperseded => "\"live-superseded\""
  | .refused .slotChanged => "\"slot-changed\""

private def stateJson (s : State) : String :=
  "{\"head\":" ++ toString s.head ++ ",\"rowPrev\":" ++ (match s.rowPrev with | some fp => toString fp | none => "null") ++
    ",\"item\":" ++ itemJson s.item ++ ",\"audit\":" ++ toString s.audit ++ "}"

private def runJson (result : Outcome × State) : String :=
  "{\"outcome\":" ++ outcomeJson result.1 ++ ",\"state\":" ++ stateJson result.2 ++ "}"

private def initial (row : Bool) (item : Item) : State :=
  { row := row, head := 1, rowPrev := some 9, item := item, prevItem := 7, audit := 0, spent := [4, 6] }

/-- One case per branch of `repairCodexSlot`; the theorems in Proofs.lean cover every input. -/
private def runs : List (Bool × Item × Live × Crash) :=
  [.unreadable, .valid 1 true, .valid 2 true].map (fun item => (true, item, .login 1 true, .none)) ++
  [(false, .missing, .login 1 true, .none), (true, .missing, .none, .none), (true, .malformed 5, .login 3 false, .none)] ++
  ([.missing, .malformed 5, .valid 1 false].flatMap fun item => [1, 3].map fun fp => (true, item, .login fp true, .none)) ++
  ([.missing, .malformed 5].flatMap fun item => [1, 3].map fun fp => (true, item, .login fp true, .interfere)) ++
  ([.missing, .malformed 5].flatMap fun item => [4, 6, 9].map fun fp => (true, item, .login fp true, .none)) ++
  [(true, .missing, .login 9 true, .interfere), (true, .missing, .login 9 true, .lockLostBeforeCommit)] ++
  ([.lockLostBeforeCommit, .lockLostBeforeSet, .setThrowsBefore, .setThrowsAfter].flatMap fun crash =>
    [1, 3].map fun fp => (true, .missing, .login fp true, crash))

private def caseJson (row : Bool) (item : Item) (live : Live) (crash : Crash) : String :=
  let first := repair (initial row item) live crash
  "{\"input\":{\"row\":" ++ toString row ++ ",\"item\":" ++ itemJson item ++ ",\"live\":" ++ liveJson live ++
    ",\"crash\":" ++ crashJson crash ++ "},\"expected\":{\"run\":" ++ runJson first ++
    ",\"rerun\":" ++ runJson (repair first.2 live .none) ++ "}}"

private def cases : List String :=
  runs.map fun (row, item, live, crash) => caseJson row item live crash

private def fixture : String := "[\n" ++ String.intercalate ",\n" cases ++ "\n]\n"

def main (args : List String) : IO UInt32 := do
  let output := args.getD 0 "../../test/fixtures/codex-slot-repair-model-cases.json"
  IO.FS.writeFile output fixture
  IO.println s!"generated {cases.length} fixed cases"
  return 0

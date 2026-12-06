import Model
import Proofs

open PiCodexProbeGate

/-
Fixed cases for test/pi-codex-probe-gate-model.test.ts. Traces start from the
empty state and from one seeded state with both fields set. Each run starts
exactly at, or 1 ms before, a gate boundary: spacing, Retry-After and the CLI
backoff. A completed send answers 1,000 ms after its start, so a mix-up between
`now` and the response time shows. At most one run per trace takes a pre-gate
variant other than open. The fixture keeps every one-step trace, every two-step
trace whose runs are both open, and a fixed stride over the rest: the smallest
stride that keeps the file at or under 600 lines.
-/

private def base : Nat := 1800000000000
private def latency : Nat := 1000

private inductive Boundary where
  | spacingAt | spacingBefore | retryAt | retryBefore | cliAt | cliBefore
  deriving Repr, DecidableEq

private inductive Variant where
  | openV | nonAttributable | expired | expNull | nonAttributableExpNull
  deriving Repr, DecidableEq

private def boundaries : List Boundary := [.spacingAt, .spacingBefore, .retryAt, .retryBefore, .cliAt, .cliBefore]
/-- The last closes identity and expiry together, which pins identity before expiry. -/
private def variants : List Variant := [.openV, .nonAttributable, .expired, .expNull, .nonAttributableExpNull]
/-- `none` is a crash after the pre-send write. -/
private def outcomes : List (Option Outcome) :=
  [some .ok, some .rejected, some .usageUnknown, some .discarded,
   some (.http429 none), some (.http429 (some 0)), some (.http429 (some 120)), none]

/-- A start `(now, cliBackoffUntilS)`, or `none` when the boundary is absent or precedes the previous end. -/
private def resolve (s : State) (prevEnd : Nat) : Boundary → Option (Nat × Option Nat)
  | .spacingAt => s.lastAttempt.bind fun a => let t := a + spacingMs; if prevEnd ≤ t then some (t, none) else none
  | .spacingBefore => s.lastAttempt.bind fun a => let t := a + spacingMs - 1; if prevEnd ≤ t then some (t, none) else none
  | .retryAt => s.retryUntil.bind fun u => if prevEnd ≤ u then some (u, none) else none
  | .retryBefore => s.retryUntil.bind fun u => if prevEnd ≤ u - 1 then some (u - 1, none) else none
  | .cliAt => let b := prevEnd / 1000 + 30; some (b * 1000, some b)
  | .cliBefore => let b := prevEnd / 1000 + 30; some (b * 1000 - 1, some b)

private def starts (s : State) (prevEnd : Nat) : List (Nat × Option Nat) :=
  (boundaries.filterMap (resolve s prevEnd)).eraseDups

/-- Every `expMs` is a whole second, so a JWT `exp` in seconds can carry it. -/
private def inputFor (v : Variant) (now : Nat) (cli : Option Nat) : Input :=
  { now := now,
    attributable := v != .nonAttributable && v != .nonAttributableExpNull,
    expMs := match v with
      | .expNull | .nonAttributableExpNull => none
      | .expired => some (now / 1000 * 1000)
      | _ => some ((now / 1000 + 3600) * 1000),
    cliBackoffUntilS := cli }

private structure Rec where
  step : Step
  variant : Variant
  decision : Decision
  after : State

private def stepFor (i : Input) : Option Outcome → Step
  | some o => .run i o (i.now + latency)
  | none => .crash i

/-- Every trace of exactly `n` steps from `s`. A closed run's outcome is irrelevant, so it takes one. -/
private def tracesN : Nat → State → Nat → Bool → List (List Rec)
  | 0, _, _, _ => [[]]
  | n + 1, s, prevEnd, variantUsed =>
    (starts s prevEnd).flatMap fun (now, cli) =>
    (variants.filter fun v => v == .openV || !variantUsed).flatMap fun v =>
      let i := inputFor v now cli
      let d := admit s i
      let outs := if d == .send then outcomes else [some .ok]
      outs.flatMap fun o =>
        let st := stepFor i o
        let s' := step s st
        (tracesN n s' (stepEnd s st) (variantUsed || v != .openV)).map fun rest =>
          { step := st, variant := v, decision := d, after := s' } :: rest

private def optJson : Option Nat → String
  | none => "null"
  | some n => toString n

private def decisionJson : Decision → String
  | .send => "\"send\""
  | .closed .identity => "\"identity\""
  | .closed .expired => "\"expired\""
  | .closed .spacing => "\"spacing\""
  | .closed .retryAfter => "\"retryAfter\""
  | .closed .cliBackoff => "\"cliBackoff\""

private def variantJson : Variant → String
  | .openV => "\"open\""
  | .nonAttributable => "\"nonAttributable\""
  | .expired => "\"expired\""
  | .expNull => "\"expNull\""
  | .nonAttributableExpNull => "\"nonAttributableExpNull\""

/-- The step 5 status the shipped code records for each outcome. -/
private def outcomeJson : Step → String
  | .crash _ => "{\"kind\":\"crash\"}"
  | .run _ o responseAt =>
    let status := match o with
      | .ok => "\"ok\""
      | .rejected => "\"rejected\""
      | .usageUnknown => "\"usage-unknown\""
      | .discarded => "\"discarded-account-changed\""
      | .http429 r => "\"http-429\",\"retryAfterS\":" ++ optJson r
    "{\"kind\":\"response\",\"status\":" ++ status ++ ",\"responseAtMs\":" ++ toString responseAt ++ "}"

private def stateJson (s : State) : String :=
  "{\"lastAttemptAtMs\":" ++ optJson s.lastAttempt ++ ",\"retryAfterUntilMs\":" ++ optJson s.retryUntil ++ "}"

private def recJson (r : Rec) : String :=
  let i := r.step.input
  "{\"nowMs\":" ++ toString i.now ++ ",\"variant\":" ++ variantJson r.variant ++
  ",\"expMs\":" ++ optJson i.expMs ++ ",\"cliBackoffUntilS\":" ++ optJson i.cliBackoffUntilS ++
  ",\"decision\":" ++ decisionJson r.decision ++
  ",\"outcome\":" ++ (if r.decision == .send then outcomeJson r.step else "null") ++
  ",\"after\":" ++ stateJson r.after ++ "}"

private def caseJson (start : State) (tr : List Rec) : String :=
  "{\"start\":" ++ stateJson start ++ ",\"steps\":[" ++ String.intercalate "," (tr.map recJson) ++ "]}"

private def seeded : State := { lastAttempt := some (base - 30000), retryUntil := some (base + 120000) }

private def all (n : Nat) : List (State × List Rec) :=
  [empty, seeded].flatMap fun s => (tracesN n s base false).map (s, ·)

private def allOpen (tr : List Rec) : Bool := tr.all (·.variant == .openV)

private def maxLines : Nat := 600

def main (args : List String) : IO UInt32 := do
  let output := args.getD 0 "../../test/fixtures/pi-codex-probe-gate-model-cases.json"
  let one := all 1
  let two := all 2
  let three := all 3
  let kept := one ++ two.filter (allOpen ·.2)
  let rest := two.filter (!allOpen ·.2) ++ three
  -- Two lines hold the brackets; the stride fills the remaining room.
  let room := maxLines - 2 - kept.length
  let stride := (rest.length + room - 1) / room
  let strided := (rest.zip (List.range rest.length)).filterMap fun (c, k) => if k % stride == 0 then some c else none
  let cases := (kept ++ strided).map fun (s, tr) => caseJson s tr
  IO.FS.writeFile output ("[\n" ++ String.intercalate ",\n" cases ++ "\n]\n")
  IO.println s!"one-step {one.length}, two-step {two.length} (all-open {(two.filter (allOpen ·.2)).length}), three-step {three.length}; kept {kept.length}; stride {stride} over {rest.length}; wrote {cases.length} cases"
  return 0

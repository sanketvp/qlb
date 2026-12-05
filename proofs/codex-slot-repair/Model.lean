/-
Executable model of `qlb codex repair <S>` in src/codex-repair.ts: the item
classifier and one repair run, with every point where the run can be cut
short. The generated cases replay through `repairCodexSlot`, which is the tie
between this model and the shipped code. Lock exclusion is not modelled here;
test/codex-repair.test.ts checks it against the real lock files.
-/

namespace CodexSlotRepair

/-- QLB's Keychain item `qlb:openai-codex:S`. `malformed` carries an opaque witness of its bytes. -/
inductive Item where
  | missing
  | malformed (bytes : Nat)
  | unreadable
  | valid (fp : Nat) (ownIdentity : Bool)
  deriving Repr, DecidableEq

/-- The native Codex login, read once under the locks. -/
inductive Live where
  | none
  | login (fp : Nat) (ownIdentity : Bool)
  deriving Repr, DecidableEq

/-- Where a run is cut short. -/
inductive Crash where
  | none
  /-- Something outside QLB rewrites the item between the classification and the re-check. -/
  | interfere
  | lockLostBeforeCommit
  | lockLostBeforeSet
  /-- The Keychain write throws without setting the item. -/
  | setThrowsBefore
  /-- The Keychain write sets the item, then throws. -/
  | setThrowsAfter
  deriving Repr, DecidableEq

structure State where
  /-- A non-archived `codex_slots` row for S exists. -/
  row : Bool
  head : Nat
  /-- The row's `prev_fingerprint` column; `none` is NULL. -/
  rowPrev : Option Nat
  item : Item
  /-- The Keychain `:prev` item, which is distinct from `rowPrev`. -/
  prevItem : Nat
  /-- `slot-restore` rows in `lineage_log` for S. -/
  audit : Nat
  /-- Fingerprints the slot's lineage records or whose send is held. Repair's own `slot-restore` row
    records the login it installs, which is then the head; the model leaves this list unchanged. -/
  spent : List Nat
  deriving Repr, DecidableEq

/-- Models `codexLoginSuperseded`: the store proves QLB moved past `fp`. -/
def superseded (s : State) (fp : Nat) : Prop := fp ∈ s.spent ∨ s.rowPrev = some fp

instance (s : State) (fp : Nat) : Decidable (superseded s fp) := by unfold superseded; infer_instance

inductive Class where
  | noSlot | missing | malformed | unreadable | present | diverged
  deriving Repr, DecidableEq

/-- Models `classifyCodexSlotItem`. -/
def classify (s : State) : Class :=
  if s.row then
    match s.item with
    | .missing => .missing
    | .malformed _ => .malformed
    | .unreadable => .unreadable
    | .valid fp own => if own then (if fp = s.head then .present else .diverged) else .malformed
  else .noSlot

inductive Refusal where
  | slotNotFound | slotPresent | slotDiverged | slotUnreadable | liveNotSlot | liveSuperseded | slotChanged
  deriving Repr, DecidableEq

inductive Outcome where
  | refused (refusal : Refusal)
  | repaired
  /-- The run threw. Before COMMIT nothing was written; after it, the committed rows stay. -/
  | failed
  deriving Repr, DecidableEq

/-- What the outside writer leaves in the item: always bytes that differ from what was classified. -/
def disturb : Item → Item
  | .malformed bytes => .malformed (bytes + 1)
  | _ => .malformed 0

/-- The committed SQL writes. -/
def commitRows (s : State) (fp : Nat) : State :=
  if fp = s.head then { s with audit := s.audit + 1 }
  else { s with head := fp, rowPrev := none, audit := s.audit + 1 }

def afterCommit (committed : State) (fp : Nat) : Crash → Outcome × State
  | .lockLostBeforeSet => (.failed, committed)
  | .setThrowsBefore => (.failed, committed)
  | .setThrowsAfter => (.failed, { committed with item := .valid fp true })
  | _ => (.repaired, { committed with item := .valid fp true })

def repairable (s : State) (live : Live) (crash : Crash) : Outcome × State :=
  match live with
  | .none => (.refused .liveNotSlot, s)
  | .login fp own =>
    if own then
      if crash = .interfere then (.refused .slotChanged, { s with item := disturb s.item })
      else if fp ≠ s.head ∧ superseded s fp then (.refused .liveSuperseded, s)
      else if crash = .lockLostBeforeCommit then (.failed, s)
      else afterCommit (commitRows s fp) fp crash
    else (.refused .liveNotSlot, s)

/-- Models one `repairCodexSlot` run. -/
def repair (s : State) (live : Live) (crash : Crash) : Outcome × State :=
  match classify s with
  | .noSlot => (.refused .slotNotFound, s)
  | .present => (.refused .slotPresent, s)
  | .diverged => (.refused .slotDiverged, s)
  | .unreadable => (.refused .slotUnreadable, s)
  | .missing => repairable s live crash
  | .malformed => repairable s live crash

end CodexSlotRepair

/-
Executable model of the Pi Codex probe gate in src/pi-codex-observation.ts:
`admitPiCodexProbe`, `piCodexPreSend` and `piCodexResult`. It covers the
retained, non-overlapping admission, pre-send, result and crash transitions of
`lastAttemptAtMs` and `retryAfterUntilMs`. The generated cases replay through
those functions, which is the tie between this model and the shipped code.
All times are epoch ms except `cliBackoffUntilS`, which is seconds, as
`usage_polls.backoff_until` stores it.
-/

namespace PiCodexProbeGate

structure State where
  lastAttempt : Option Nat
  retryUntil : Option Nat
  deriving Repr, DecidableEq

def empty : State := { lastAttempt := none, retryUntil := none }

structure Input where
  now : Nat
  attributable : Bool
  expMs : Option Nat
  cliBackoffUntilS : Option Nat
  deriving Repr, DecidableEq

inductive Gate where
  | identity | expired | spacing | retryAfter | cliBackoff
  deriving Repr, DecidableEq

inductive Decision where
  | closed (gate : Gate)
  | send
  deriving Repr, DecidableEq

def spacingMs : Nat := 60000
def unknownRetryMs : Nat := 900000

def expiredAt (expMs : Option Nat) (now : Nat) : Bool :=
  match expMs with
  | none => true
  | some e => decide (e ≤ now)

def spacingClosed (s : State) (now : Nat) : Bool :=
  match s.lastAttempt with
  | none => false
  | some a => decide (now < a + spacingMs)

def retryClosed (s : State) (now : Nat) : Bool :=
  match s.retryUntil with
  | none => false
  | some u => decide (now < u)

def cliClosed (b : Option Nat) (now : Nat) : Bool :=
  match b with
  | none => false
  | some b => decide (now < b * 1000)

/-- Models `admitPiCodexProbe`: the gates in table order; the first closed gate decides. -/
def admit (s : State) (i : Input) : Decision :=
  if !i.attributable then .closed .identity
  else if expiredAt i.expMs i.now then .closed .expired
  else if spacingClosed s i.now then .closed .spacing
  else if retryClosed s i.now then .closed .retryAfter
  else if cliClosed i.cliBackoffUntilS i.now then .closed .cliBackoff
  else .send

inductive Outcome where
  | ok | rejected | usageUnknown | discarded
  /-- `r` is the parser's output in seconds, capped at 86,400 and rounded up to whole seconds. -/
  | http429 (r : Option Nat)
  deriving Repr, DecidableEq

def retryWaitMs : Option Nat → Nat
  | none => unknownRetryMs
  | some r => max 60 r * 1000

/-- Models `piCodexPreSend`. -/
def preSend (s : State) (now : Nat) : State := { s with lastAttempt := some now }

/-- Models `piCodexResult`: only a 429 changes state; every other outcome keeps both fields. -/
def result (s : State) : Outcome → Nat → State
  | .http429 r, responseAt => { s with retryUntil := some (responseAt + retryWaitMs r) }
  | _, _ => s

inductive Step where
  | run (i : Input) (o : Outcome) (responseAt : Nat)
  /-- The process dies after the pre-send write. -/
  | crash (i : Input)
  deriving Repr, DecidableEq

def Step.input : Step → Input
  | .run i _ _ => i
  | .crash i => i

def step (s : State) : Step → State
  | .run i o responseAt =>
    match admit s i with
    | .send => result (preSend s i.now) o responseAt
    | .closed _ => s
  | .crash i =>
    match admit s i with
    | .send => preSend s i.now
    | .closed _ => s

/-- When a step ends: the response time for a completed send, its start otherwise. -/
def stepEnd (s : State) : Step → Nat
  | .run i _ responseAt => if admit s i = .send then responseAt else i.now
  | .crash i => i.now

def run (s : State) (steps : List Step) : State := steps.foldl step s

/--
Non-overlap: each step starts at or after the previous step's end, and a
response never precedes its run. Each run reads the state the previous run
left, so overlapping runs cannot be represented; they are outside the model.
-/
def NonOverlapping : State → Nat → List Step → Prop
  | _, _, [] => True
  | s, t, st :: rest =>
    t ≤ st.input.now ∧
    (match st with | .run i _ r => i.now ≤ r | .crash _ => True) ∧
    NonOverlapping (step s st) (stepEnd s st) rest

/-- Start times of the admitted runs, completed or crashed, in order. -/
def admittedStarts : State → List Step → List Nat
  | _, [] => []
  | s, st :: rest =>
    (if admit s st.input = .send then [st.input.now] else []) ++ admittedStarts (step s st) rest

end PiCodexProbeGate

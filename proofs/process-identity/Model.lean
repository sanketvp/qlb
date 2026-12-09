namespace ProcessIdentity

/-- Signal 0 on the recorded pid: `absent` is ESRCH, `present` is success or EPERM, `unknown` is any other error. -/
inductive Signal where
  | absent | present | unknown
  deriving Repr, DecidableEq

structure Identity where
  bootId : Nat
  pidNs : Nat
  timeNs : Nat
  ticks : Nat
  deriving Repr, DecidableEq

inductive Recorded where
  | notProc
  | unparsedProc
  | proc (id : Identity)
  deriving Repr, DecidableEq

structure Stat where
  state : Char
  ticks : Nat
  deriving Repr, DecidableEq

structure Facts where
  recorded : Recorded
  bootId : Option Nat
  pidNs : Option Nat
  timeNs : Option Nat
  procfsProven : Bool
  signal : Signal
  stat : Option Stat
  deriving Repr, DecidableEq

inductive Liveness where
  | alive | dead | unknown
  deriving Repr, DecidableEq

inductive Sighting where
  | running (id : Identity)
  | exited
  | unknown
  deriving Repr, DecidableEq

def goneStates : List Char := ['Z', 'X', 'x']
def runningStates : List Char := ['R', 'S', 'D', 'T', 't', 'W', 'K', 'P', 'I']

def gone (c : Char) : Bool := goneStates.contains c
def running (c : Char) : Bool := runningStates.contains c

def procSighting (f : Facts) : Sighting :=
  match f.bootId, f.pidNs, f.timeNs with
  | some b, some p, some t =>
    if !f.procfsProven then .unknown else
    match f.signal with
    | .unknown => .unknown
    | .absent => .exited
    | .present =>
      match f.stat with
      | none => .unknown
      | some s =>
        if gone s.state then .exited
        else if running s.state then .running { bootId := b, pidNs := p, timeNs := t, ticks := s.ticks }
        else .unknown
  | _, _, _ => .unknown

def decideProcLiveness (f : Facts) : Liveness :=
  match f.recorded with
  | .notProc => if f.signal = .absent then .dead else .unknown
  | .unparsedProc => .unknown
  | .proc r =>
    if f.pidNs ≠ some r.pidNs ∨ f.timeNs ≠ some r.timeNs then .unknown else
    match f.bootId with
    | none => .unknown
    | some b =>
      if b ≠ r.bootId then .dead else
      match procSighting f with
      | .exited => .dead
      | .unknown => .unknown
      | .running seen => if seen.ticks = r.ticks then .alive else if r.ticks < seen.ticks then .dead else .unknown

structure Reading where
  facts : Facts
  clock : Int
  deriving Repr, DecidableEq

def decideProcLivenessAt (r : Reading) : Liveness := decideProcLiveness r.facts

/-- The `ps lstart` rule on Linux, for contrast: procps prints the start as (clock − uptime) + ticks,
re-deriving boot time from the wall clock at every read. -/
structure PsReading where
  recordedStart : Int
  ticks : Nat
  uptime : Nat
  clock : Int
  deriving Repr, DecidableEq

def psStart (r : PsReading) : Int := r.clock - r.uptime + r.ticks

def psLiveness (r : PsReading) : Liveness :=
  if psStart r = r.recordedStart then .alive
  else if r.recordedStart < psStart r ∧ psStart r ≤ r.clock then .dead
  else .unknown

end ProcessIdentity

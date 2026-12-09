namespace ProcessIdentity

/-- Signal 0 on the recorded pid: `absent` is ESRCH, `present` is success or EPERM, `unknown` is any other error. -/
inductive Signal where
  | absent | present | unknown
  deriving Repr, DecidableEq

/-- An owner's `/proc` identity: boot id, pid and time namespace inodes, and start ticks. -/
structure Identity where
  bootId : Nat
  pidNs : Nat
  timeNs : Nat
  ticks : Nat
  deriving Repr, DecidableEq

/-- What the owner recorded: a `ps` start or an empty one (`legacy`), a `proc:` string that does not parse,
such as `proc:unverifiable` (`unverifiable`), or a `proc:` identity. -/
inductive Recorded where
  | legacy
  | unverifiable
  | proc (id : Identity)
  deriving Repr, DecidableEq

/-- What one reader sees. Each `/proc` read is `none` when it fails or does not parse. There is no clock. -/
structure Facts where
  recorded : Recorded
  bootId : Option Nat
  pidNs : Option Nat
  timeNs : Option Nat
  /-- The reader's own `NSpid:` is one field equal to its pid. -/
  procfsProven : Bool
  signal : Signal
  /-- The state letter and start ticks of `/proc/<pid>/stat`. -/
  stat : Option (Char × Nat)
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

/-- `procSighting`: what the reader may say of the pid, before any record is compared. -/
def sight (f : Facts) : Sighting :=
  match f.bootId, f.pidNs, f.timeNs with
  | some b, some p, some t =>
    if !f.procfsProven then .unknown else
    match f.signal with
    | .unknown => .unknown
    | .absent => .exited
    | .present =>
      match f.stat with
      | none => .unknown
      | some (c, ticks) =>
        if gone c then .exited
        else if running c then .running { bootId := b, pidNs := p, timeNs := t, ticks := ticks }
        else .unknown
  | _, _, _ => .unknown

/-- `decideProcLiveness`. -/
def liveness (f : Facts) : Liveness :=
  match f.recorded with
  | .legacy => if f.signal = .absent then .dead else .unknown
  | .unverifiable => .unknown
  | .proc r =>
    if f.pidNs ≠ some r.pidNs ∨ f.timeNs ≠ some r.timeNs then .unknown else
    match f.bootId with
    | none => .unknown
    | some b =>
      if b ≠ r.bootId then .dead else
      match sight f with
      | .exited => .dead
      | .unknown => .unknown
      | .running seen => if seen.ticks = r.ticks then .alive else if r.ticks < seen.ticks then .dead else .unknown

/-- A reading with the wall clock beside it. `livenessAt` never looks at the clock. -/
structure Reading where
  facts : Facts
  clock : Int
  deriving Repr, DecidableEq

def livenessAt (r : Reading) : Liveness := liveness r.facts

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

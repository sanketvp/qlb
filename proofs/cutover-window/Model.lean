/-
Executable model of the cutover window, the fire drill, the agent's readiness and the row floor
(cutover trial plan rev 4.3 §4.8), as shipped in src/lifecycle.ts, src/row-floor.ts,
src/auto-agent-control.ts and the drill, remeasure and report commands. The generated cases
replay through those functions (test/cutover-window-model.test.ts), and the report-level cases through
`report cutover` and `buildCutoverReport` (test/cutover-window-report.test.ts), which ties the model to the code.
-/

namespace CutoverWindow

def DAY : Nat := 86400000
def W7 : Nat := 7 * DAY
def W14 : Nat := 14 * DAY
/-- Non-injected automatic Anthropic switches the coverage row needs. -/
def COVERAGE_MIN : Nat := 10

inductive Phase where
  | cutover | undoing | rolledBack | retired
  deriving Repr, DecidableEq

inductive RowKind where
  /-- Injected drill facts. -/
  | usage5xx | failStep8 | breakerRows
  /-- A non-injected automatic Anthropic switch (the coverage row). -/
  | auto
  /-- A non-injected rolled-back Anthropic switch (AC19). -/
  | bad
  /-- An Anthropic relogin (AC18). -/
  | relogin
  /-- A PASS `health_log` row with no dead slot (AC21). -/
  | health
  deriving Repr, DecidableEq

inductive Table where
  | switch | health | relogin
  deriving Repr, DecidableEq

def RowKind.table : RowKind → Table
  | .health => .health
  | .relogin => .relogin
  | _ => .switch

/-- The highest id in each counted table (`RowIds`). -/
structure Ids where
  switch : Nat
  health : Nat
  relogin : Nat
  deriving Repr, DecidableEq

def Ids.zero : Ids := ⟨0, 0, 0⟩

def Ids.get (ids : Ids) : Table → Nat
  | .switch => ids.switch
  | .health => ids.health
  | .relogin => ids.relogin

def Ids.bump (ids : Ids) : Table → Ids
  | .switch => { ids with switch := ids.switch + 1 }
  | .health => { ids with health := ids.health + 1 }
  | .relogin => { ids with relogin := ids.relogin + 1 }

structure Row where
  id : Nat
  ts : Nat
  kind : RowKind
  deriving Repr, DecidableEq

/-- One `cutover.remeasures` entry of this lifecycle. -/
structure Replaced where
  start : Nat
  stop : Nat
  replacedAt : Nat
  lastIds : Ids
  deriving Repr, DecidableEq

/-- `drill.attempt`. -/
structure Binding where
  token : Nat
  afterSwitchId : Nat
  deriving Repr, DecidableEq

/-- `drill.undoDryRunAt`: `<lifecycleId>:<generation>:<token>:<at>`; the lifecycle id is fixed. -/
structure Marker where
  generation : Nat
  token : Nat
  stamp : Nat
  deriving Repr, DecidableEq

inductive Outcome where
  | pass | fail | extend
  deriving Repr, DecidableEq

inductive Check where
  | ac19 | ac21Health | ac18 | coverage | drill
  deriving Repr, DecidableEq

/-- `report.lastOutcome`: `stop` is the window end the report measured, before any extension. -/
structure Bound where
  generation : Nat
  stop : Nat
  outcome : Outcome
  windowFailing : List Check
  deriving Repr, DecidableEq

inductive Mode where
  | service | throwing | oneShot | terminal
  deriving Repr, DecidableEq

/-- `auto.agentTick`: a loop tick from service process `pid`, or from a terminal-run loop. -/
inductive Tick where
  | svc (pid seq : Nat)
  | terminal
  deriving Repr, DecidableEq

structure Agent where
  loaded : Bool
  pid : Nat
  seq : Nat
  tick : Tick
  mode : Mode
  printFails : Bool
  bootstrapLoads : Bool
  deriving Repr, DecidableEq

inductive Obs where
  | ready | loadedUnconfirmed | unloaded | probeFailed | pidChanged | tickChanged
  deriving Repr, DecidableEq

inductive Code where
  | drillBusy | retirementLocked | retirementInProgress | undoInProgress | phaseRolledBack | phaseRetired
  | drillAlreadyBegun | drillAlreadyDone | drillNotActive | windowEnded | drillRowsMissing
  | autoLockStillHeld | agentStillLoaded | switchLockHeld | agentNotReady
  | drillActive | retirementJournalPresent | windowNotEnded | replacementUsed
  | lastOutcomeMissing | lastOutcomeNotFail | lastOutcomeReceiptOnly
  | rollbackRecorded | windowChanged | drillAttemptChanged | drillNotRecorded | windowStateInvalid
  deriving Repr, DecidableEq

inductive Fact where
  | usage5xx | failStep8 | breakerRows | undoDryRun
  deriving Repr, DecidableEq

inductive AttemptOutcome where
  | aborted | done
  deriving Repr, DecidableEq

/-- One `drill.attempts` entry (`endDrillAttempt`); the lifecycle id is fixed and the note is not modelled. -/
structure Attempt where
  generation : Nat
  beganAt : Option Nat
  endedAt : Nat
  outcome : AttemptOutcome
  factsPresent : List Fact
  deriving Repr, DecidableEq

structure ReportStart where
  reportAt : Nat
  doctorFails : Bool
  windowEnd : Nat
  extendedAt : Option Nat
  generation : Nat
  start : Nat
  deriving Repr, DecidableEq

inductive Pending where
  | none
  /-- Remeasure past its readiness wait and probe, holding the retirement lock and `drill.lock`. -/
  | remeasure (pid seq : Nat)
  /-- Remeasure past its guards, inside its readiness wait, holding the retirement lock and `drill.lock`. -/
  | remeasureWait
  /-- drill-begin past its bootout, holding `drill.lock` and the auto lock, before the switch lock. -/
  | drillBegin
  | report (start : ReportStart)
  | undo (generation token : Nat)
  | switch (kind : RowKind)
  deriving Repr, DecidableEq

structure State where
  now : Nat
  phase : Phase
  /-- The retirement fence (`note = retirement-in-progress`). -/
  fenced : Bool
  /-- `<state>/journal/retire-cswap.json` exists. -/
  journal : Bool
  cutoverAt : Nat
  windowEnd : Nat
  extendedAt : Option Nat
  history : List Replaced
  drillBeganAt : Option Nat
  drillDoneAt : Option Nat
  binding : Option Binding
  nextToken : Nat
  marker : Option Marker
  attempts : List Attempt
  rows : List Row
  ids : Ids
  floor : Nat
  bound : Option Bound
  receipt : Bool
  drillLockExternal : Bool
  agent : Agent
  pending : Pending
  deriving Repr

def initialAgent : Agent :=
  { loaded := true, pid := 1, seq := 1, tick := .svc 1 1, mode := .service, printFails := false, bootstrapLoads := true }

def initial (cutoverAt now : Nat) : State :=
  { now, phase := .cutover, fenced := false, journal := false, cutoverAt, windowEnd := cutoverAt + W7, extendedAt := none,
    history := [], drillBeganAt := none, drillDoneAt := none, binding := none, nextToken := 1, marker := none,
    attempts := [], rows := [], ids := Ids.zero, floor := 0, bound := none, receipt := false, drillLockExternal := false,
    agent := initialAgent, pending := .none }

/-! ## The window (`cutoverWindow`) -/

structure Window where
  generation : Nat
  start : Nat
  stop : Nat
  rowsAfter : Ids
  deriving Repr, DecidableEq

def State.window (s : State) : Window :=
  match s.history.getLast? with
  | none => ⟨0, s.cutoverAt, s.windowEnd, Ids.zero⟩
  | some r => ⟨s.history.length, r.replacedAt, s.windowEnd, r.lastIds⟩

/-- AC18, AC19, AC21 and coverage count a row iff its stored ts is in [start, end] and its id is above the generation's fence. -/
def Window.counts (w : Window) (r : Row) : Bool :=
  decide (w.rowsAfter.get r.kind.table < r.id) && decide (w.start ≤ r.ts) && decide (r.ts ≤ w.stop)

/-- The row floor: every insert stores `max(captured, floor)` (`ROW_FLOOR_TS_SQL`). -/
def insert (s : State) (kind : RowKind) (captured : Nat) : State :=
  let ids := s.ids.bump kind.table
  { s with rows := s.rows ++ [⟨ids.get kind.table, max captured s.floor, kind⟩], ids }

def insertN (s : State) (kind : RowKind) (captured : Nat) : Nat → State
  | 0 => s
  | n + 1 => insertN (insert s kind captured) kind captured n

/-! ## Drill facts (`drillRowsPresent`, `recordedDrillFacts`) -/

def drillActive (s : State) : Bool :=
  s.phase == .cutover && s.drillBeganAt.isSome && s.drillDoneAt.isNone

def allFacts : List Fact := [.usage5xx, .failStep8, .breakerRows, .undoDryRun]

def Fact.kind : Fact → Option RowKind
  | .usage5xx => some .usage5xx
  | .failStep8 => some .failStep8
  | .breakerRows => some .breakerRows
  | .undoDryRun => none

def factCounts (w : Window) (b : Binding) (last : Nat) (r : Row) : Bool :=
  r.kind.table == .switch && decide (max b.afterSwitchId w.rowsAfter.switch < r.id) && decide (w.start ≤ r.ts) && decide (r.ts ≤ last)

def markerCounts (w : Window) (b : Binding) (last : Nat) : Option Marker → Bool
  | none => false
  | some m => m.generation == w.generation && m.token == b.token && decide (w.start ≤ m.stamp) && decide (m.stamp ≤ last)

def factPresent (s : State) (b : Binding) (last : Nat) (fact : Fact) : Bool :=
  match fact.kind with
  | some kind => s.rows.any fun r => r.kind == kind && factCounts s.window b last r
  | none => markerCounts s.window b last s.marker

def missingFacts (s : State) (upTo : Nat) : List Fact :=
  match s.binding with
  | none => allFacts
  | some b => allFacts.filter fun fact => !factPresent s b (min upTo s.window.stop) fact

/-- `recordedDrillFacts`, the report's and doctor's drill check: `none` when the drill is recorded. -/
def recordedDrill (s : State) : Option (Code × List Fact) :=
  match s.drillDoneAt with
  | none => some (.drillNotRecorded, allFacts)
  | some doneAt =>
    if s.window.start ≤ doneAt ∧ doneAt ≤ s.window.stop then
      if (missingFacts s doneAt).isEmpty then none else some (.drillRowsMissing, missingFacts s doneAt)
    else some (.drillNotRecorded, allFacts)

def drillRecorded (s : State) : Bool := (recordedDrill s).isNone

/-- `markDrillDone` after admission: the window, then the facts up to now. -/
def doneFacts (s : State) : Option (Code × List Fact) :=
  if s.window.stop < s.now then some (.windowEnded, [])
  else if (missingFacts s s.now).isEmpty then none
  else some (.drillRowsMissing, missingFacts s s.now)

def presentFacts (missing : List Fact) : List Fact := allFacts.filter fun fact => !missing.contains fact

def endAttempt (s : State) (outcome : AttemptOutcome) (missing : List Fact) : State :=
  { s with attempts := s.attempts ++ [⟨s.window.generation, s.drillBeganAt, s.now, outcome, presentFacts missing⟩] }

/-- `abortDrill` of an active drill: the attempt keeps the facts present by now, and the drill ends. -/
def abortAttempt (s : State) : State := { endAttempt s .aborted (missingFacts s s.now) with drillBeganAt := none }

/-! ## The report verdict (`reportRows`) -/

def countedOf (s : State) (kind : RowKind) : List Row :=
  s.rows.filter fun r => r.kind == kind && s.window.counts r

structure Verdict where
  failing : List Check
  extend : Bool
  receiptFails : Bool
  deriving Repr, DecidableEq

/-- Codex and Pi rows are DEFERRED (`cutover.piDeferredAt = cutover_at`); `injected:switches` always passes. -/
def verdict (s : State) (doctorFails : Bool) : Verdict :=
  let ac19 := !(countedOf s .bad).isEmpty
  let health := !(countedOf s .health).isEmpty
  let ac18 := !(countedOf s .relogin).isEmpty
  let correctnessPass := !ac19 && health && !ac18
  let covered := COVERAGE_MIN ≤ (countedOf s .auto).length
  let extend := !covered && s.extendedAt.isNone && correctnessPass
  let drill := drillRecorded s
  let failing := [(Check.ac19, ac19), (.ac21Health, !health), (.ac18, ac18), (.coverage, !covered && !extend), (.drill, !drill)]
  { failing := (failing.filter (·.2)).map (·.1), extend, receiptFails := doctorFails }

def Verdict.ok (v : Verdict) : Bool := v.failing.isEmpty && !v.extend && !v.receiptFails

def Verdict.outcome (v : Verdict) : Outcome := if v.ok then .pass else if v.extend then .extend else .fail

/-! ## The agent (`probeAutoService`, `observeAgent`, `waitForAgentReady`) -/

def bootout (a : Agent) : Agent := { a with loaded := false }

/-- An already-loaded service fails the bootstrap, which is ignored (D25). -/
def bootstrap (a : Agent) : Agent :=
  if a.loaded || !a.bootstrapLoads then a else { a with loaded := true, pid := a.pid + 1, seq := 0 }

def waitReady (a : Agent) : Agent × Obs :=
  let ticked : Agent :=
    if a.loaded && a.mode == .service then { a with seq := a.seq + 1, tick := .svc a.pid (a.seq + 1) }
    else if a.mode == .terminal then { a with tick := .terminal }
    else a
  let obs :=
    if a.printFails then .probeFailed
    else if !a.loaded then .unloaded
    else if a.mode == .service then .ready
    else .loadedUnconfirmed
  (ticked, obs)

inductive ProbeChange where
  | unload | respawn | printFail
  deriving Repr, DecidableEq

def ProbeChange.apply : Option ProbeChange → Agent → Agent
  | none, a => a
  | some .unload, a => { a with loaded := false }
  | some .respawn, a => { a with pid := a.pid + 1, seq := 0 }
  | some .printFail, a => { a with printFails := true }

/-- `waitForLoadedAgentTick`: readiness, then one more probe that must still show the observed pid. -/
def readyAndProbed (a : Agent) (change : Option ProbeChange) : Agent × Except Obs (Nat × Nat) :=
  let waited := (waitReady a).1
  if (waitReady a).2 != .ready then (waited, .error (waitReady a).2)
  else
    let probed := ProbeChange.apply change waited
    if probed.printFails then (probed, .error .probeFailed)
    else if !probed.loaded then (probed, .error .unloaded)
    else if probed.pid != waited.pid then (probed, .error .pidChanged)
    else (probed, .ok (waited.pid, waited.seq))

/-- `stillConfirmedAgent`: the stored tick is from the confirmed pid with a seq no lower than the confirmed one. -/
def stillConfirmed (tick : Tick) (pid seq : Nat) : Bool :=
  match tick with
  | .svc p q => p == pid && decide (seq ≤ q)
  | .terminal => false

structure Out where
  exit : Nat
  code : Option Code := none
  bootouts : Nat := 0
  bootstraps : Nat := 0
  /-- Any `launchctl print` ran. -/
  probed : Bool := false
  agent : Option Obs := none
  missing : List Fact := []
  aborted : Option Bool := none
  deriving Repr, DecidableEq

def refuse (code : Code) : Out := { exit := 3, code := some code }

def drillLockHeld (s : State) : Bool :=
  s.drillLockExternal || match s.pending with
    | .remeasure _ _ | .remeasureWait | .drillBegin => true
    | _ => false

/-- Admission for `auto:drill-begin`, `auto:drill-abort`, `lifecycle-drill-done` and `cutover-remeasure`: the fence comes first. -/
def admitDrill (s : State) : Option Code :=
  if s.fenced then some .retirementInProgress
  else match s.phase with
    | .cutover => none
    | .undoing => some .undoInProgress
    | .rolledBack => some .phaseRolledBack
    | .retired => some .phaseRetired

/-- Admission for `report-cutover`, which the fence does not refuse. -/
def admitReport (s : State) : Option Code :=
  if s.phase == .undoing then some .undoInProgress else none

/-- Admission for `undo-cswap:dry-run-record`: `cutover` only, and the fence does not refuse it. -/
def admitUndoRecord (s : State) : Option Code :=
  match s.phase with
  | .cutover => none
  | .undoing => some .undoInProgress
  | .rolledBack => some .phaseRolledBack
  | .retired => some .phaseRetired

def recoverAgent (s : State) : State × Obs :=
  ({ s with agent := (waitReady (bootstrap s.agent)).1 }, (waitReady (bootstrap s.agent)).2)

def beginPrecheck (s : State) : Option Code :=
  match admitDrill s with
  | some code => some code
  | none =>
    if drillActive s then some .drillAlreadyBegun
    else if s.drillDoneAt.isSome then some .drillAlreadyDone
    else none

def beginRecover (s : State) (code : Code) : State × Out :=
  let obs := (recoverAgent s).2
  ((recoverAgent s).1,
   { exit := if obs == .ready then 3 else 1, code := some (if obs == .ready then code else .agentNotReady),
     bootouts := 1, bootstraps := 1, probed := true, agent := some obs })

def beginStart (s : State) : (State × Out) ⊕ State :=
  if drillLockHeld s then .inl (s, refuse .drillBusy)
  else match beginPrecheck s with
    | some code => .inl (s, refuse code)
    | none =>
      let out := { s with agent := bootout s.agent }
      if out.agent.mode == .terminal then .inl (beginRecover out .autoLockStillHeld)
      else if out.agent.printFails then .inl (beginRecover out .agentStillLoaded)
      else .inr out

/-- `markDrillBegan` under the switch lock: it checks the precheck again and binds the attempt after every switch row so far. -/
def beginFinish (s : State) (switchHeld : Bool) : State × Out :=
  if switchHeld then beginRecover s .switchLockHeld
  else match beginPrecheck s with
    | some code => beginRecover s code
    | none =>
      ({ s with drillBeganAt := some s.now, binding := some ⟨s.nextToken, s.ids.switch⟩, nextToken := s.nextToken + 1 },
       { exit := 0, bootouts := 1, probed := true })

def switchPending (s : State) : Bool :=
  match s.pending with
  | .switch _ => true
  | _ => false

def drillBegin (s : State) : State × Out :=
  match beginStart s with
  | .inl done => done
  | .inr paused => beginFinish paused (switchPending paused)

def drillBeginBehindSwitch (s : State) : State × Out :=
  match beginStart s with
  | .inl done => done
  | .inr paused =>
    match paused.pending with
    | .switch kind => beginFinish (insert { paused with pending := .none } kind paused.now) false
    | _ => beginFinish paused false

def drillAbort (s : State) : State × Out :=
  if drillLockHeld s then (s, refuse .drillBusy)
  else match admitDrill s with
    | some code => (s, refuse code)
    | none =>
      let aborted := drillActive s
      let r := recoverAgent (if aborted then abortAttempt s else s)
      let obs := r.2
      (r.1,
       { exit := if obs == .ready then 0 else 1, code := if obs == .ready then none else some .agentNotReady,
         bootstraps := 1, probed := true, agent := some obs, aborted := some aborted })

def drillDone (s : State) : State × Out :=
  match admitDrill s with
  | some code => (s, refuse code)
  | none =>
    if drillLockHeld s then (s, refuse .drillBusy)
    else
      if !drillActive s then (s, refuse .drillNotActive)
      else match doneFacts s with
        | some (code, missing) => (s, { refuse code with missing })
        | none =>
          let r := recoverAgent { endAttempt s .done [] with drillDoneAt := some s.now }
          let obs := r.2
          (r.1,
           { exit := if obs == .ready then 0 else 1, code := if obs == .ready then none else some .agentNotReady,
             bootstraps := 1, probed := true, agent := some obs })

def activeRef (s : State) : Option (Nat × Nat) :=
  if drillActive s then s.binding.map fun b => (s.window.generation, b.token) else none

def undoFinish (s : State) (generation token : Nat) : State × Out :=
  match admitUndoRecord s with
  | some code => (s, refuse code)
  | none =>
    if activeRef s == some (generation, token) then ({ s with marker := some ⟨generation, token, s.now⟩ }, { exit := 0 })
    else (s, refuse .drillAttemptChanged)

/-- `checkRemeasure`: the §4.2 guards in order, each `some code` when it fails. -/
def remeasureChecks (s : State) : List (Option Code) :=
  let w := s.window
  let boundMatches := match s.bound with
    | some b => b.generation == w.generation && b.stop == w.stop
    | none => false
  [admitDrill s,
   if drillActive s then some .drillActive else none,
   if s.journal then some .retirementJournalPresent else none,
   if s.now ≤ w.stop then some .windowNotEnded else none,
   if 1 ≤ w.generation then some .replacementUsed else none,
   if !boundMatches then some .lastOutcomeMissing else none,
   if s.bound.any (·.outcome != .fail) then some .lastOutcomeNotFail else none,
   if s.bound.any (·.windowFailing.isEmpty) then some .lastOutcomeReceiptOnly else none]

def remeasureGuard (s : State) : Option Code := (remeasureChecks s).findSome? id

def remeasurePending (s : State) : Bool :=
  match s.pending with
  | .remeasure _ _ | .remeasureWait => true
  | _ => false

/-- `remeasureUnderLocks` after its guards: the readiness wait and the probe. -/
def remeasureReady (s : State) (change : Option ProbeChange) : (State × Out) ⊕ (State × Nat × Nat) :=
  let agent := (readyAndProbed s.agent change).1
  match (readyAndProbed s.agent change).2 with
  | .error obs => .inl ({ s with agent }, { refuse .agentNotReady with probed := true, agent := some obs })
  | .ok (pid, seq) => .inr ({ s with agent }, pid, seq)

def remeasureStart (s : State) (change : Option ProbeChange) : (State × Out) ⊕ (State × Nat × Nat) :=
  if remeasurePending s then .inl (s, refuse .retirementLocked)
  else if drillLockHeld s then .inl (s, refuse .drillBusy)
  else match remeasureGuard s with
    | some code => .inl (s, refuse code)
    | none => remeasureReady s change

def commitRemeasure (s : State) : State :=
  let w := s.window
  { s with history := s.history ++ [⟨w.start, w.stop, s.now, s.ids⟩], windowEnd := s.now + W7, extendedAt := none,
           drillBeganAt := none, drillDoneAt := none, receipt := false, floor := max s.floor s.now }

def remeasureFinish (s : State) (pid seq : Nat) : State × Out :=
  match remeasureGuard s with
  | some code => (s, { refuse code with probed := true })
  | none =>
    if !stillConfirmed s.agent.tick pid seq then (s, { refuse .agentNotReady with probed := true, agent := some .tickChanged })
    else (commitRemeasure s, { exit := 0, probed := true, agent := some .ready })

/-- The doctor appends its health row (`appendHealthLog`) at the report's now, before the report awaits it. -/
def doctorRow (s : State) : State := insert s .health s.now

def reportStart (s : State) (doctorFails : Bool) : (State × Out) ⊕ (State × ReportStart) :=
  if let some code := admitReport s then .inl (s, refuse code)
  else if s.phase == .rolledBack then .inl (s, refuse .rollbackRecorded)
  else if s.now < s.window.stop then .inl (s, refuse .windowNotEnded)
  else
    let w := s.window
    .inr (doctorRow s, ⟨s.now, doctorFails, s.windowEnd, s.extendedAt, w.generation, w.start⟩)

def phaseCode : Phase → Code
  | .rolledBack => .phaseRolledBack
  | .retired => .phaseRetired
  | _ => .undoInProgress

def reportFinish (s : State) (r : ReportStart) : State × Out :=
  match admitReport s with
  | some code => (s, refuse code)
  | none =>
    let w := s.window
    if s.phase == .rolledBack then (s, refuse .rollbackRecorded)
    else if s.windowEnd != r.windowEnd || s.extendedAt != r.extendedAt then (s, refuse .windowChanged)
    else if w.generation != r.generation || w.start != r.start then (s, refuse .windowChanged)
    else
      let v := verdict s r.doctorFails
      if v.extend && s.phase != .cutover then (s, refuse (phaseCode s.phase))
      else
        ({ s with windowEnd := if v.extend then w.start + W14 else s.windowEnd,
                  extendedAt := if v.extend then some r.reportAt else s.extendedAt,
                  receipt := v.ok,
                  bound := some ⟨w.generation, w.stop, v.outcome, v.failing⟩,
                  floor := max s.floor (max r.reportAt (w.stop + 1)) },
         { exit := if v.ok then 0 else 1 })

inductive TickSource where
  | service
  | terminal
  | restart
  deriving Repr, DecidableEq

inductive Event where
  | advance (ms : Nat)
  | write (kind : RowKind) (n captured : Nat)
  | tick (source : TickSource)
  | mode (mode : Mode)
  | printFails (on : Bool)
  | bootstrapLoads (on : Bool)
  | unload
  | lockDrill
  | unlockDrill
  | journal
  | fence
  | undo
  | rollback
  | retire
  | drillBegin (hold : Bool)
  | drillBeginBehindSwitch
  | drillAbort
  | drillDone
  | undoDryRun (hold : Bool)
  | remeasure (hold : Bool) (change : Option ProbeChange)
  /-- A remeasure that pauses inside its readiness wait when nothing else is paused. -/
  | remeasureWait
  | report (hold : Bool) (doctorFails : Bool)
  | switchHold (kind : RowKind)
  | resume
  deriving Repr, DecidableEq

def tickAgent (a : Agent) : TickSource → Agent
  | .service => if a.loaded then { a with seq := a.seq + 1, tick := .svc a.pid (a.seq + 1) } else a
  | .terminal => { a with tick := .terminal }
  | .restart => { a with tick := .svc a.pid 0 }

def withAgent (s : State) (f : Agent → Agent) : State := { s with agent := f s.agent }

def finished (r : State × Out) : State × Option Out := (r.1, some r.2)

def resume (s : State) : State × Option Out :=
  let s0 := { s with pending := .none }
  match s.pending with
  | .none => (s, none)
  | .remeasure pid seq => finished (remeasureFinish s0 pid seq)
  | .remeasureWait =>
    match remeasureReady s0 none with
    | .inl (s', out) => (s', some out)
    | .inr (ready, pid, seq) => finished (remeasureFinish ready pid seq)
  | .drillBegin => finished (beginFinish s0 false)
  | .report r => finished (reportFinish s0 r)
  | .undo generation token => finished (undoFinish s0 generation token)
  | .switch kind => (insert s0 kind s.now, none)

def canHold (s : State) (hold : Bool) : Bool := hold && s.pending == .none

def step (s : State) : Event → State × Option Out
  | .advance ms => ({ s with now := s.now + ms }, none)
  | .write kind n captured => (insertN s kind captured n, none)
  | .tick source => (withAgent s (tickAgent · source), none)
  | .mode mode => (withAgent s ({ · with mode }), none)
  | .printFails on => (withAgent s ({ · with printFails := on }), none)
  | .bootstrapLoads on => (withAgent s ({ · with bootstrapLoads := on }), none)
  | .unload => (withAgent s bootout, none)
  | .lockDrill => ({ s with drillLockExternal := true }, none)
  | .unlockDrill => ({ s with drillLockExternal := false }, none)
  | .journal => ({ s with journal := true }, none)
  | .fence => (if s.phase == .cutover && !s.fenced then { s with fenced := true } else s, none)
  | .undo => (if s.phase == .cutover then { s with phase := .undoing } else s, none)
  | .rollback => (if s.phase == .undoing then { s with phase := .rolledBack } else s, none)
  | .retire => (if s.phase == .cutover then { s with phase := .retired } else s, none)
  | .drillBegin hold =>
    if canHold s hold then
      match beginStart s with
      | .inl (s', out) => (s', some out)
      | .inr paused => ({ paused with pending := .drillBegin }, none)
    else finished (drillBegin s)
  | .drillBeginBehindSwitch => finished (drillBeginBehindSwitch s)
  | .drillAbort => finished (drillAbort s)
  | .drillDone => finished (drillDone s)
  | .undoDryRun hold =>
    match admitUndoRecord s, activeRef s with
    | some code, _ => (s, some (refuse code))
    | none, none => (s, some (refuse .drillNotActive))
    | none, some (generation, token) =>
      if canHold s hold then ({ s with pending := .undo generation token }, none)
      else finished (undoFinish s generation token)
  | .remeasure hold change =>
    match remeasureStart s change with
    | .inl (s', out) => (s', some out)
    | .inr (paused, pid, seq) =>
      if canHold s hold then ({ paused with pending := .remeasure pid seq }, none)
      else finished (remeasureFinish paused pid seq)
  | .remeasureWait =>
    if s.pending == .none && !drillLockHeld s && remeasureGuard s == none then ({ s with pending := .remeasureWait }, none)
    else
      match remeasureStart s none with
      | .inl (s', out) => (s', some out)
      | .inr (paused, pid, seq) => finished (remeasureFinish paused pid seq)
  | .report hold doctorFails =>
    match reportStart s doctorFails with
    | .inl (s', out) => (s', some out)
    | .inr (paused, r) =>
      if canHold s hold then ({ paused with pending := .report r }, none)
      else finished (reportFinish paused r)
  | .switchHold kind =>
    if s.pending == .none then ({ s with pending := .switch kind }, none) else (insert s kind s.now, none)
  | .resume => resume s

def run (s : State) (events : List Event) : State × List (Option Out) :=
  events.foldl (fun (acc : State × List (Option Out)) e => let r := step acc.1 e; (r.1, acc.2 ++ [r.2])) (s, [])

/-! ## The stored history (`readRemeasureHistory`, `measureWindow`) -/

/-- One `cutover.remeasures` entry as stored, of this lifecycle (`own`) or of another. -/
structure Entry where
  own : Bool
  generation : Nat
  start : Nat
  stop : Nat
  replacedAt : Nat
  deriving Repr, DecidableEq

/-- `readRemeasureHistory` checks every entry, of any lifecycle: it spans 7 or 14 days and was replaced after its end. -/
def Entry.valid (e : Entry) : Bool :=
  (decide (e.start + W7 = e.stop) || decide (e.start + W14 = e.stop)) && decide (e.stop < e.replacedAt)

/-- `cutoverWindow` accepts a history iff every entry is valid and this lifecycle's entries, at most one, chain from
`cutoverAt` in generation order. The current window's width holds in every state the model reaches. -/
def historyValid (cutoverAt : Nat) (entries : List Entry) : Bool :=
  entries.all Entry.valid &&
    match entries.filter (·.own) with
    | [] => true
    | [e] => e.generation == 0 && e.start == cutoverAt
    | _ => false

/-- `report cutover` over a stored history: it reads the window before its doctor runs, so over an invalid history it
refuses `window-state-invalid` and writes nothing. Every other event is `step`. -/
def reportStep (entries : List Entry) (s : State) (e : Event) : State × Option Out :=
  match e with
  | .report _ _ => if historyValid s.cutoverAt entries then step s e else (s, some (refuse .windowStateInvalid))
  | _ => step s e

end CutoverWindow

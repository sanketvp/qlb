namespace LinuxGreenfield

/-! ## The entry rule: `greenfieldEntryDecision` (src/greenfield.ts) -/

inductive Platform where
  | linux | darwin
  deriving Repr, DecidableEq

inductive Stage where
  | dark | m1 | m2
  deriving Repr, DecidableEq

/-- `TraceState`: what a content or claude-swap evidence probe proved. -/
inductive Trace where
  | absent | present | unknown
  deriving Repr, DecidableEq

/-- The backend the host would pick (`CredentialBackendKind`), `unknown` when its lookup failed, `pending` until read. -/
inductive Backend where
  | pending | unknown | macosKeychain | linuxLibsecret | linuxFile | windowsDpapi | testMemory
  deriving Repr, DecidableEq

inductive MachineRead where
  | pending | unreadable | readable
  deriving Repr, DecidableEq

/-- What the store already holds: no greenfield row and pin, an unreadable store, or how its pin compares with this host. -/
inductive Initialised where
  | pending | none | unknown | pinMatch | backendChanged | hostChanged | keyForeign
  deriving Repr, DecidableEq

structure Pass where
  content : Trace
  evidence : Trace
  deriving Repr, DecidableEq

def Pass.clean : Pass := ⟨.absent, .absent⟩

inductive KeyRead where
  | pending | foreign | usable
  deriving Repr, DecidableEq

structure EntryFacts where
  platform : Platform
  stage : Stage
  attested : Bool
  backend : Backend
  machineId : MachineRead
  initialised : Initialised
  /-- The content and evidence passes, in the order taken; the key step sits between the first and the second. -/
  passes : List Pass
  key : KeyRead
  /-- The store's rows as the commit transaction sees them; `none` until read. -/
  inTransaction : Option Trace
  deriving Repr, DecidableEq

inductive Refusal where
  | linuxOnly | portDark | attestationMissing | backendUnknown | backendUnsupported | machineIdUnknown
  | storeNotEmpty | storeStateUnknown | cswapTracePresent | cswapTraceUnknown
  | backendChanged | hostChanged | keyForeign
  deriving Repr, DecidableEq

inductive Decision where
  | refuse (r : Refusal)
  | alreadyInitialised
  /-- `continue`: a fact the next rule needs is still pending. -/
  | readMore
  | commit
  deriving Repr, DecidableEq

def contentRefusal : Trace → Option Refusal
  | .absent => none
  | .present => some .storeNotEmpty
  | .unknown => some .storeStateUnknown

def passRefusal (p : Pass) : Option Refusal :=
  match contentRefusal p.content, p.evidence with
  | some r, _ => some r
  | none, .absent => none
  | none, .present => some .cswapTracePresent
  | none, .unknown => some .cswapTraceUnknown

def secondPassDecision (second : Option Pass) (inTransaction : Option Trace) : Decision :=
  match second with
  | none => .readMore
  | some p =>
    match passRefusal p with
    | some r => .refuse r
    | none =>
      match inTransaction with
      | none => .readMore
      | some t =>
        match contentRefusal t with
        | some r => .refuse r
        | none => .commit

def passesDecision (passes : List Pass) (key : KeyRead) (inTransaction : Option Trace) : Decision :=
  match passes with
  | [] => .readMore
  | first :: rest =>
    match passRefusal first with
    | some r => .refuse r
    | none =>
      match key with
      | .pending => .readMore
      | .foreign => .refuse .keyForeign
      | .usable => secondPassDecision rest.head? inTransaction

def initialisedDecision (f : EntryFacts) : Decision :=
  match f.initialised with
  | .pending => .readMore
  | .pinMatch => .alreadyInitialised
  | .unknown => .refuse .storeStateUnknown
  | .backendChanged => .refuse .backendChanged
  | .hostChanged => .refuse .hostChanged
  | .keyForeign => .refuse .keyForeign
  | .none => passesDecision f.passes f.key f.inTransaction

def hostDecision (f : EntryFacts) : Decision :=
  match f.backend with
  | .pending => .readMore
  | .unknown => .refuse .backendUnknown
  | .linuxFile =>
    match f.machineId with
    | .pending => .readMore
    | .unreadable => .refuse .machineIdUnknown
    | .readable => initialisedDecision f
  | _ => .refuse .backendUnsupported

/-- The entry rule (plan r3, C-G): the first rule that applies wins, and a pending fact answers `readMore`. -/
def entryDecision (f : EntryFacts) : Decision :=
  match f.platform, f.stage, f.attested with
  | .darwin, _, _ => .refuse .linuxOnly
  | .linux, .dark, _ => .refuse .portDark
  | .linux, _, false => .refuse .attestationMissing
  | .linux, _, true => hostDecision f

/-! ## Admission: `admissionRefusal` and `PHASE_RULES` (src/lifecycle.ts) -/

inductive LState where
  | preCutover | cuttingOver | cutover | undoing | rolledBack | retired | aborted
  deriving Repr, DecidableEq

/-- A lifecycle row's note: NULL, one of the four markers, or any other text. -/
inductive Note where
  | none | greenfield | cutoverBeginInProgress | cswapRestorePending | retirementInProgress | other
  deriving Repr, DecidableEq

/-- Every `LifecycleOperation` literal, less a trailing `:dry-run`, `:resume` or `:dry-run-record`. -/
inductive Base where
  | gate | switchManual | switchAuto | auto | autoDrillBegin | autoDrillAbort
  | importCswap | importCswapReconcile | importCswapReconcilePreview | undoCswap | retireCswap
  | piMigrate | piInventoryRecord | piRollback | piRepair
  | codexImportActive | codexAdd | codexRepair | claudeAdd | claudeThreshold
  | cutoverBegin | cutoverCommit | cutoverAbort | cutoverRemeasure
  | keychainAuthorizeCswap | keychainCheckLaunchdLive | verifyL13 | reportCutover | doctor | status
  | lifecycleClose | lifecycleDrillDone | lifecycleSentinelsRecord | claudeJournalResolve
  | codexStageStart | codexStageClose | codexLatchClear
  deriving Repr, DecidableEq

def Base.all : List Base :=
  [.gate, .switchManual, .switchAuto, .auto, .autoDrillBegin, .autoDrillAbort,
   .importCswap, .importCswapReconcile, .importCswapReconcilePreview, .undoCswap, .retireCswap,
   .piMigrate, .piInventoryRecord, .piRollback, .piRepair,
   .codexImportActive, .codexAdd, .codexRepair, .claudeAdd, .claudeThreshold,
   .cutoverBegin, .cutoverCommit, .cutoverAbort, .cutoverRemeasure,
   .keychainAuthorizeCswap, .keychainCheckLaunchdLive, .verifyL13, .reportCutover, .doctor, .status,
   .lifecycleClose, .lifecycleDrillDone, .lifecycleSentinelsRecord, .claudeJournalResolve,
   .codexStageStart, .codexStageClose, .codexLatchClear]

/-- An operation's form: the base itself, or the base with `:dry-run`, `:resume` or `:dry-run-record`. -/
inductive Form where
  | plain | dryRun | resume | dryRunRecord
  deriving Repr, DecidableEq

def Form.all : List Form := [.plain, .dryRun, .resume, .dryRunRecord]

structure Op where
  base : Base
  form : Form
  deriving Repr, DecidableEq

def Base.op (b : Base) : Op := ⟨b, .plain⟩

/-- The fenced families of plan r3 C-F. -/
inductive Family where
  | importCswap | undoCswap | retireCswap | reportCutover
  | cutoverBegin | cutoverCommit | cutoverAbort | cutoverRemeasure
  | autoDrillBegin | autoDrillAbort | lifecycleDrillDone | keychainAuthorizeCswap | keychainCheckLaunchdLive
  deriving Repr, DecidableEq

def Family.all : List Family :=
  [.importCswap, .undoCswap, .retireCswap, .reportCutover, .cutoverBegin, .cutoverCommit, .cutoverAbort, .cutoverRemeasure,
   .autoDrillBegin, .autoDrillAbort, .lifecycleDrillDone, .keychainAuthorizeCswap, .keychainCheckLaunchdLive]

/-- The family whose name a base equals or extends after a colon (`import-cswap:reconcile` is in `import-cswap`). -/
def Base.family : Base → Option Family
  | .importCswap | .importCswapReconcile | .importCswapReconcilePreview => some .importCswap
  | .undoCswap => some .undoCswap
  | .retireCswap => some .retireCswap
  | .reportCutover => some .reportCutover
  | .cutoverBegin => some .cutoverBegin
  | .cutoverCommit => some .cutoverCommit
  | .cutoverAbort => some .cutoverAbort
  | .cutoverRemeasure => some .cutoverRemeasure
  | .autoDrillBegin => some .autoDrillBegin
  | .autoDrillAbort => some .autoDrillAbort
  | .lifecycleDrillDone => some .lifecycleDrillDone
  | .keychainAuthorizeCswap => some .keychainAuthorizeCswap
  | .keychainCheckLaunchdLive => some .keychainCheckLaunchdLive
  | _ => none

/-- `greenfieldFenced`: every form of a fenced family's operations. -/
def fenced (op : Op) : Bool := op.base.family.isSome

/-- `PHASE_RULES`, §4.15's admission table. -/
def rules : LState → List Op
  | .preCutover => [Base.doctor.op, Base.status.op, Base.lifecycleSentinelsRecord.op, Base.cutoverBegin.op]
  | .cuttingOver =>
    [Base.doctor.op, Base.status.op, Base.importCswap.op, Base.importCswapReconcile.op, Base.importCswapReconcilePreview.op,
     Base.codexImportActive.op, Base.codexAdd.op, Base.codexRepair.op, Base.claudeAdd.op, Base.claudeThreshold.op,
     Base.claudeJournalResolve.op, Base.piMigrate.op, Base.piInventoryRecord.op, Base.piRollback.op, Base.piRepair.op,
     Base.switchManual.op, Base.gate.op, ⟨.auto, .dryRun⟩, Base.cutoverCommit.op, Base.cutoverAbort.op,
     Base.keychainAuthorizeCswap.op, Base.keychainCheckLaunchdLive.op, Base.lifecycleSentinelsRecord.op, Base.codexLatchClear.op]
  | .cutover =>
    [Base.doctor.op, Base.status.op, Base.switchManual.op, Base.switchAuto.op, Base.auto.op, ⟨.auto, .dryRun⟩,
     ⟨.auto, .resume⟩, Base.autoDrillBegin.op, Base.gate.op, Base.importCswapReconcile.op, Base.importCswapReconcilePreview.op,
     Base.codexImportActive.op, Base.codexAdd.op, Base.codexRepair.op, Base.claudeAdd.op, Base.claudeThreshold.op,
     Base.claudeJournalResolve.op, Base.piMigrate.op, Base.piInventoryRecord.op, Base.piRollback.op, Base.piRepair.op,
     Base.verifyL13.op, Base.reportCutover.op, Base.undoCswap.op, ⟨.undoCswap, .dryRunRecord⟩, Base.retireCswap.op,
     ⟨.retireCswap, .resume⟩, Base.lifecycleDrillDone.op, Base.lifecycleSentinelsRecord.op, Base.autoDrillAbort.op,
     Base.cutoverRemeasure.op, Base.codexStageStart.op, Base.codexStageClose.op, Base.codexLatchClear.op]
  | .undoing => [Base.doctor.op, Base.status.op, Base.lifecycleSentinelsRecord.op, ⟨.undoCswap, .resume⟩, Base.piRollback.op]
  | .rolledBack =>
    [Base.doctor.op, Base.status.op, Base.lifecycleSentinelsRecord.op, Base.reportCutover.op, ⟨.undoCswap, .resume⟩,
     Base.piRollback.op, Base.lifecycleClose.op]
  | .retired =>
    [Base.doctor.op, Base.status.op, Base.gate.op, Base.piRepair.op, Base.switchManual.op, Base.switchAuto.op, Base.auto.op,
     ⟨.auto, .dryRun⟩, ⟨.auto, .resume⟩, Base.claudeAdd.op, Base.claudeThreshold.op, Base.codexAdd.op, Base.codexRepair.op,
     Base.claudeJournalResolve.op, Base.reportCutover.op, ⟨.retireCswap, .resume⟩, Base.piInventoryRecord.op,
     Base.lifecycleClose.op, Base.lifecycleSentinelsRecord.op, Base.codexLatchClear.op]
  | .aborted =>
    [Base.doctor.op, Base.status.op, Base.lifecycleSentinelsRecord.op, Base.reportCutover.op, ⟨.undoCswap, .resume⟩,
     Base.piRollback.op, Base.lifecycleClose.op]

/-- The operations the retirement marker refuses. -/
def retirementFenced (op : Op) : Bool :=
  [Base.undoCswap.op, ⟨.undoCswap, .resume⟩, Base.piRollback.op, Base.retireCswap.op, Base.piInventoryRecord.op,
   Base.lifecycleClose.op, Base.autoDrillBegin.op, Base.autoDrillAbort.op, Base.lifecycleDrillDone.op,
   Base.cutoverRemeasure.op].contains op

inductive AdmissionRefusal where
  | greenfieldNoCswap | cutoverBeginInProgress | cswapRestorePending | retirementInProgress | undoInProgress
  | phase (s : LState)
  deriving Repr, DecidableEq

/-- The open lifecycle row as admission reads it; no open row reads as `pre-cutover` with no note. -/
structure Row where
  state : LState
  note : Note
  deriving Repr, DecidableEq

/-- Admission without the greenfield marker: the rule a row without the marker has always had. -/
def admissionPlain (r : Row) (op : Op) : Option AdmissionRefusal :=
  if r.state ≠ .undoing ∧ op.form = .dryRun then none
  else if r.note = .cutoverBeginInProgress ∧ op ≠ Base.doctor.op ∧ op ≠ Base.status.op then some .cutoverBeginInProgress
  else if r.note = .cswapRestorePending ∧ op = Base.lifecycleClose.op then some .cswapRestorePending
  else if r.note = .retirementInProgress ∧ retirementFenced op = true then some .retirementInProgress
  else if (rules r.state).contains op then none
  else if r.state = .undoing then some .undoInProgress
  else some (.phase r.state)

/-- `admissionRefusal`: the greenfield fence runs first, ahead of the `:dry-run` return. -/
def admission (r : Row) (op : Op) : Option AdmissionRefusal :=
  if r.note = .greenfield ∧ fenced op = true then some .greenfieldNoCswap else admissionPlain r op

/-! ## The command-entry check: `greenfieldFencedCommand` (src/app.ts) -/

/-- The registry commands the entry check names; every other registry command is `other`. -/
inductive Cmd where
  | importCswap | undoCswap | retireCswap | reportCutover | cutover | auto | lifecycle | keychain | piPoolInventory | other
  deriving Repr, DecidableEq

/-- The argument words the check inspects, the subcommands that name a family, form flags, and any other word. -/
inductive Token where
  | drillBegin | drillAbort | drillDone | json | authorize | cswap | checkLaunchd | live | against | slots
  | begin | commit | abort | remeasure | dryRun | resume | recordDrill | other
  deriving Repr, DecidableEq

def Token.all : List Token :=
  [.drillBegin, .drillAbort, .drillDone, .json, .authorize, .cswap, .checkLaunchd, .live, .against, .slots,
   .begin, .commit, .abort, .remeasure, .dryRun, .resume, .recordDrill, .other]

def firstNonJson : List Token → Option Token
  | [] => none
  | .json :: rest => firstNonJson rest
  | t :: _ => some t

/-- The word after the first `--against`: `none` without one, `some none` when it is last. -/
def againstValue : List Token → Option (Option Token)
  | [] => none
  | .against :: rest => some rest.head?
  | _ :: rest => againstValue rest

def entryFenced : Cmd → List Token → Bool
  | .importCswap, _ | .undoCswap, _ | .retireCswap, _ | .reportCutover, _ | .cutover, _ => true
  | .auto, args => args.head? == some .drillBegin || args.head? == some .drillAbort
  | .lifecycle, args => firstNonJson args == some .drillDone
  | .keychain, args =>
    (args.head? == some .authorize && args.tail.contains .cswap) ||
    (args.head? == some .checkLaunchd && args.tail.contains .live)
  | .piPoolInventory, args => againstValue args != some (some .slots)
  | .other, _ => false

/-- The command and leading words that run each family's operation. -/
def Family.cli : Family → Cmd × List Token
  | .importCswap => (.importCswap, [])
  | .undoCswap => (.undoCswap, [])
  | .retireCswap => (.retireCswap, [])
  | .reportCutover => (.reportCutover, [])
  | .cutoverBegin => (.cutover, [.begin])
  | .cutoverCommit => (.cutover, [.commit])
  | .cutoverAbort => (.cutover, [.abort])
  | .cutoverRemeasure => (.cutover, [.remeasure])
  | .autoDrillBegin => (.auto, [.drillBegin])
  | .autoDrillAbort => (.auto, [.drillAbort])
  | .lifecycleDrillDone => (.lifecycle, [.drillDone])
  | .keychainAuthorizeCswap => (.keychain, [.authorize, .cswap])
  | .keychainCheckLaunchdLive => (.keychain, [.checkLaunchd, .live])

/-! ## Lifecycle writers: `transition` and the note writers (src/lifecycle.ts) -/

/-- The open row as stored: state, note, `pre_fence_state`, and which stamps are set. -/
structure OpenRow where
  state : LState
  note : Note
  preFence : Option LState
  undoBeganAt : Bool := false
  rollbackAt : Bool := false
  retiredAt : Bool := false
  deriving Repr, DecidableEq

/-- A lifecycle row after a write: still open, or closed with its note. -/
inductive Stored where
  | live (r : OpenRow)
  | closed (r : OpenRow) (note : Note)
  deriving Repr, DecidableEq

def OpenRow.row (r : OpenRow) : Row := ⟨r.state, r.note⟩

/-- No open row reads as the `pre-cutover` default. -/
def readRow : Option OpenRow → Row
  | none => ⟨.preCutover, .none⟩
  | some r => r.row

/-- `transition`'s note argument: left out, or a value written (`none` is NULL). -/
inductive NoteArg where
  | keep
  | set (n : Note)
  deriving Repr, DecidableEq

inductive Writer where
  | transition (to : LState) (note : NoteArg)
  | beginRetirementFence
  | clearRetirementFence
  | completeCutoverBegin
  | abortCutoverBegin
  | close
  deriving Repr, DecidableEq

inductive WriteRefusal where
  | greenfieldNoTransition | transition (src dst : LState) | retirementFenceStateLost | cutoverBeginStateLost
  | phase (s : LState) | retirementInProgress | cswapRestorePending
  deriving Repr, DecidableEq

structure WriteResult where
  refusal : Option WriteRefusal
  after : Option Stored
  deriving Repr, DecidableEq

def edges : LState → List LState
  | .cuttingOver => [.cutover, .undoing, .aborted]
  | .cutover => [.undoing, .retired]
  | .undoing => [.rolledBack, .aborted]
  | _ => []

def unchanged (row : Option OpenRow) (r : WriteRefusal) : WriteResult := ⟨some r, row.map .live⟩

def written (r : OpenRow) : WriteResult := ⟨none, some (.live r)⟩

def NoteArg.apply : NoteArg → Note → Note
  | .keep, n => n
  | .set n, _ => n

/-- The edge rule `transition` checks before it writes, without the greenfield marker. -/
def edgeRefusal (cur : Row) (pre : Option LState) (to : LState) : Option WriteRefusal :=
  if !(edges cur.state).contains to then some (.transition cur.state to)
  else if cur.state = .undoing ∧ ((to = .aborted ∧ pre ≠ some .cuttingOver) ∨ (to = .rolledBack ∧ pre ≠ some .cutover))
  then some (.transition cur.state to)
  else none

def transitionWrite (r : OpenRow) (to : LState) (note : NoteArg) : OpenRow :=
  { state := to
    note := note.apply r.note
    preFence := if to = .undoing then some r.state else r.preFence
    undoBeganAt := r.undoBeganAt || to == .undoing
    rollbackAt := r.rollbackAt || to == .rolledBack || to == .aborted
    retiredAt := r.retiredAt || to == .retired }

/-- `transition` without the greenfield marker: the edge rule, then the guarded UPDATE. -/
def transitionPlain (row : Option OpenRow) (to : LState) (note : NoteArg) : WriteResult :=
  match edgeRefusal (readRow row) (row.bind (·.preFence)) to, row with
  | some r, _ => unchanged row r
  | none, none => unchanged row (.transition .preCutover to)
  | none, some r => written (transitionWrite r to note)

def transition (row : Option OpenRow) (to : LState) (note : NoteArg) : WriteResult :=
  if (readRow row).note = .greenfield then unchanged row .greenfieldNoTransition else transitionPlain row to note

/-- Every guarded UPDATE also requires `note IS NULL OR note <> 'greenfield'`. -/
def guarded (row : Option OpenRow) (lost : WriteRefusal) (ok : OpenRow → Bool) (write : OpenRow → Stored) : WriteResult :=
  match row with
  | some r => if r.note ≠ .greenfield ∧ ok r = true then ⟨none, some (write r)⟩ else unchanged row lost
  | none => unchanged row lost

def write (w : Writer) (row : Option OpenRow) : WriteResult :=
  match w with
  | .transition to note => transition row to note
  | .beginRetirementFence =>
    let cur := readRow row
    if cur.note = .retirementInProgress then ⟨none, row.map .live⟩
    else if cur.state ≠ .cutover ∨ cur.note ≠ .none then unchanged row .retirementFenceStateLost
    else guarded row .retirementFenceStateLost (fun r => r.state == .cutover && r.note == .none)
      (fun r => .live { r with note := .retirementInProgress })
  | .clearRetirementFence =>
    let cur := readRow row
    if cur.state ≠ .retired ∨ cur.note ≠ .retirementInProgress then unchanged row .retirementFenceStateLost
    else guarded row .retirementFenceStateLost (fun r => r.state == .retired && r.note == .retirementInProgress)
      (fun r => .live { r with note := .none })
  | .completeCutoverBegin =>
    guarded row .cutoverBeginStateLost (fun r => r.state == .cuttingOver && r.note == .cutoverBeginInProgress)
      (fun r => .live { r with note := .none })
  | .abortCutoverBegin =>
    guarded row (.transition .cuttingOver .aborted) (fun r => r.state == .cuttingOver && r.note == .cutoverBeginInProgress)
      (fun r => .live { r with state := .aborted, rollbackAt := true, preFence := some .cuttingOver, note := .other })
  | .close =>
    let cur := readRow row
    if !([LState.rolledBack, .aborted, .retired].contains cur.state) then unchanged row (.phase cur.state)
    else if cur.note = .retirementInProgress then unchanged row .retirementInProgress
    else if cur.note = .cswapRestorePending then unchanged row .cswapRestorePending
    else guarded row (.phase cur.state) (fun _ => true) (fun r => .closed r .other)

/-- The writers' callers never write the greenfield note. -/
def Writer.callerNote : Writer → Bool
  | .transition _ (.set .greenfield) => false
  | _ => true

/-! ## The store, and `initGreenfield` against it -/

/-- Which machine or key a pin names: this host's, or another. -/
inductive Tag where
  | this | other
  deriving Repr, DecidableEq

inductive PinVal where
  | malformed
  | pin (machine : Tag) (key : Tag)
  deriving Repr, DecidableEq

structure Store where
  openRow : Option OpenRow
  /-- Rows outside the one-open index: pre-cutover or closed. -/
  otherRows : Nat
  pin : Option PinVal
  evidence : Bool
  deriving Repr, DecidableEq

def Store.empty : Store := ⟨none, 0, none, false⟩

inductive StoreView where
  | missing | unreadable
  | rows (s : Store)
  deriving Repr, DecidableEq

structure World where
  store : StoreView
  /-- A `.credkey` is present. -/
  key : Bool
  /-- A `credentials-linux.json` is present. -/
  credentials : Bool
  deriving Repr, DecidableEq

def greenfieldRow : OpenRow := ⟨.cutover, .greenfield, none, false, false, false⟩

def Store.hasRows (s : Store) : Bool := s.openRow.isSome || s.otherRows != 0 || s.pin.isSome || s.evidence

/-- `checkStoreContent` on the rows, the pin and the evidence record, and the credential file. -/
def contentOf (w : World) : Trace :=
  match w.store with
  | .unreadable => .unknown
  | .missing => if w.credentials then .present else .absent
  | .rows s => if s.hasRows || w.credentials then .present else .absent

/-- `storeRowsFinding`: the rows alone, as the commit transaction sees them. -/
def rowsTrace : StoreView → Trace
  | .rows s => if s.hasRows then .present else .absent
  | .missing => .absent
  | .unreadable => .unknown

def comparePin (p : PinVal) (keyPresent : Bool) : Initialised :=
  match p with
  | .malformed => .backendChanged
  | .pin .other _ => .hostChanged
  | .pin .this .other => .keyForeign
  | .pin .this .this => if keyPresent then .pinMatch else .keyForeign

/-- `readInitialised`: a marked open row with a pin compares the pin; anything else is left to the content rule. -/
def initialisedOf (v : StoreView) (keyPresent : Bool) : Initialised :=
  match v with
  | .missing => .none
  | .unreadable => .unknown
  | .rows s =>
    match s.openRow, s.pin with
    | some r, some p => if r.note = .greenfield then comparePin p keyPresent else .none
    | _, _ => .none

/-- `secret-tool` lookup: found, not found, or the lookup failed. -/
inductive Presence where
  | absent | present | unknown
  deriving Repr, DecidableEq

def backendOf : Platform → Presence → Backend
  | .darwin, _ => .macosKeychain
  | .linux, .absent => .linuxFile
  | .linux, .present => .linuxLibsecret
  | .linux, .unknown => .unknown

/-- `GreenfieldStep`, where the run calls `onStep`. -/
inductive Step where
  | firstPass | keyReady | secondPass | rowInserted | pinWritten
  deriving Repr, DecidableEq

/-- What another process writes at `second-pass`: nothing, a pre-cutover row, or a whole greenfield init. -/
inductive Inject where
  | none | plainRow | greenfieldInit
  deriving Repr, DecidableEq

structure Scenario where
  platform : Platform
  stage : Stage
  attested : Bool
  presence : Presence
  machineReadable : Bool
  evidence1 : Trace
  /-- A credential file appears during the first pass, after its content check. -/
  credentialsAppear : Bool
  evidence2 : Trace
  /-- Another process adds a pre-cutover row at `key-ready`. -/
  rowAtKeyReady : Bool
  inject : Inject
  /-- The run stops at this step, after any write another process makes there. -/
  crash : Option Step
  deriving Repr, DecidableEq

inductive Outcome where
  | initialised | alreadyInitialised
  | refused (r : Refusal)
  | crashed (s : Step)
  /-- `initGreenfield` returned no outcome; `stalled_never` shows no run does. -/
  | stalled
  deriving Repr, DecidableEq

structure Run where
  outcome : Outcome
  world : World
  deriving Repr, DecidableEq

def openStore : StoreView → StoreView
  | .missing => .rows Store.empty
  | v => v

def addOtherRow : StoreView → StoreView
  | .rows s => .rows { s with otherRows := s.otherRows + 1 }
  | v => v

/-- Inserts the greenfield row, the pin naming this machine and this key, and the evidence record. -/
def commitTo : StoreView → StoreView
  | .rows s => .rows { s with openRow := some greenfieldRow, pin := some (.pin .this .this), evidence := true }
  | v => v

def injectAt : Inject → StoreView → StoreView
  | .none, v => v
  | .plainRow, v => addOtherRow v
  | .greenfieldInit, .rows s => if s.openRow.isNone then commitTo (.rows s) else .rows s
  | .greenfieldInit, v => v

def settled : Decision → Option Outcome
  | .refuse r => some (.refused r)
  | .alreadyInitialised => some .alreadyInitialised
  | _ => none

def hostFacts (sc : Scenario) (w : World) : EntryFacts :=
  { platform := sc.platform, stage := sc.stage, attested := sc.attested,
    backend := backendOf sc.platform sc.presence,
    machineId := if sc.machineReadable then .readable else .unreadable,
    initialised := initialisedOf w.store w.key, passes := [], key := .pending, inTransaction := none }

/-- The commit transaction: re-read the pin, check the rows, then the three inserts, or a crash that rolls back. -/
def commitStep (sc : Scenario) (f : EntryFacts) (w : World) : Run :=
  match entryDecision { f with initialised := initialisedOf w.store true, inTransaction := some (rowsTrace w.store) } with
  | .commit =>
    match sc.crash with
    | some s => ⟨.crashed s, w⟩
    | none => ⟨.initialised, { w with store := commitTo w.store }⟩
  | .refuse r => ⟨.refused r, w⟩
  | .alreadyInitialised => ⟨.alreadyInitialised, w⟩
  | .readMore => ⟨.stalled, w⟩

/-- After the key: the second pass, another process's write, then the transaction. -/
def secondPassStep (sc : Scenario) (f : EntryFacts) (p1 : Pass) (w : World) : Run :=
  let f6 := { f with initialised := initialisedOf w.store true, passes := [p1, ⟨contentOf w, sc.evidence2⟩] }
  match settled (entryDecision f6) with
  | some o => ⟨o, w⟩
  | none =>
    let w4 := { w with store := injectAt sc.inject w.store }
    if sc.crash = some .secondPass then ⟨.crashed .secondPass, w4⟩ else commitStep sc f6 w4

/-- The key step under the credential lock: a credential file means the key is foreign; otherwise adopt or create it. -/
def keyStep (sc : Scenario) (f : EntryFacts) (p1 : Pass) (w : World) : Run :=
  let f5 := { f with key := if w.credentials then .foreign else .usable }
  match settled (entryDecision f5) with
  | some o => ⟨o, w⟩
  | none =>
    let w3 := { w with key := true, store := if sc.rowAtKeyReady then addOtherRow w.store else w.store }
    if sc.crash = some .keyReady then ⟨.crashed .keyReady, w3⟩ else secondPassStep sc f5 p1 w3

/-- `initGreenfield`: the host facts, the first pass, opening the store, then the key step. -/
def run (sc : Scenario) (w : World) : Run :=
  let f3 := hostFacts sc w
  match settled (entryDecision f3) with
  | some o => ⟨o, w⟩
  | none =>
    let p1 : Pass := ⟨contentOf w, sc.evidence1⟩
    let w1 := { w with credentials := w.credentials || sc.credentialsAppear }
    let f4 := { f3 with passes := [p1] }
    match settled (entryDecision f4) with
    | some o => ⟨o, w1⟩
    | none =>
      if sc.crash = some .firstPass then ⟨.crashed .firstPass, w1⟩
      else keyStep sc f4 p1 { w1 with store := openStore w1.store }

/-! ## The pin and the row together -/

def StoreView.pinOf : StoreView → Option PinVal
  | .rows s => s.pin
  | _ => none

def StoreView.greenfield : StoreView → Bool
  | .rows s => s.openRow.any (·.note == .greenfield)
  | _ => false

def StoreView.evidenceOf : StoreView → Bool
  | .rows s => s.evidence
  | _ => false

/-- GF5's invariant: a pin exists exactly when a greenfield row exists. -/
abbrev Coupled (v : StoreView) : Prop := v.pinOf.isSome = v.greenfield

/-- A writer applied to the store's open row; a closed row leaves the one-open index. -/
def applyWrite (w : Writer) (s : Store) : Store :=
  match (write w s.openRow).after with
  | some (.live r) => { s with openRow := some r }
  | some (.closed _ _) => { s with openRow := none, otherRows := s.otherRows + 1 }
  | none => s

end LinuxGreenfield

import Model
import Proofs

open LinuxGreenfield

/-! Writes `test/fixtures/linux-greenfield-model-cases.json`: every entry-rule input (run-length encoded), every
admission row and operation form, every command-entry argument list up to three words (run-length encoded), every
writer on every open row, and a pairwise covering of the `initGreenfield` scenarios. -/

private def q (s : String) : String := "\"" ++ s ++ "\""
private def arr (xs : List String) : String := "[" ++ String.intercalate "," xs ++ "]"
private def lines (xs : List String) : String := "[\n" ++ String.intercalate ",\n" xs ++ "\n]"
private def obj (fields : List (String × String)) : String :=
  "{" ++ String.intercalate "," (fields.map fun (k, v) => q k ++ ":" ++ v) ++ "}"
private def jbool (b : Bool) : String := if b then "true" else "false"
private def opt {α : Type} (f : α → String) : Option α → String
  | none => "null"
  | some a => f a

/-- Run-length encoding of a sequence: each run is a value and how many times it repeats. -/
private def pushRun {α : Type} [DecidableEq α] (runs : Array (α × Nat)) (a : α) : Array (α × Nat) :=
  match runs.back? with
  | some (b, n) => if b = a then runs.pop.push (b, n + 1) else runs.push (a, 1)
  | none => runs.push (a, 1)

private def runsJson {α : Type} (name : α → String) (runs : Array (α × Nat)) : String :=
  arr (runs.toList.map fun (a, n) => arr [name a, toString n])

/-! ## Names, as the shipped code spells them -/

private def platformName : Platform → String
  | .linux => "linux" | .darwin => "darwin"

private def stageName : Stage → String
  | .dark => "dark" | .m1 => "m1" | .m2 => "m2"

private def traceName : Trace → String
  | .absent => "absent" | .present => "present" | .unknown => "unknown"

private def backendName : Backend → String
  | .pending => "pending" | .unknown => "unknown" | .macosKeychain => "macos-keychain"
  | .linuxLibsecret => "linux-libsecret" | .linuxFile => "linux-file" | .windowsDpapi => "windows-dpapi"
  | .testMemory => "test-memory"

private def machineName : MachineRead → String
  | .pending => "pending" | .unreadable => "unreadable" | .readable => "readable"

private def initialisedName : Initialised → String
  | .pending => "pending" | .none => "none" | .unknown => "unknown" | .pinMatch => "match"
  | .backendChanged => "credential-backend-changed" | .hostChanged => "credential-host-changed"
  | .keyForeign => "credential-key-foreign"

private def keyName : KeyRead → String
  | .pending => "pending" | .foreign => "foreign" | .usable => "usable"

private def refusalName : Refusal → String
  | .linuxOnly => "greenfield-linux-only" | .portDark => "linux-port-dark"
  | .attestationMissing => "greenfield-attestation-missing" | .backendUnknown => "greenfield-backend-unknown"
  | .backendUnsupported => "greenfield-backend-unsupported" | .machineIdUnknown => "greenfield-machine-id-unknown"
  | .storeNotEmpty => "store-not-empty" | .storeStateUnknown => "store-state-unknown"
  | .cswapTracePresent => "cswap-trace-present" | .cswapTraceUnknown => "cswap-trace-unknown"
  | .backendChanged => "credential-backend-changed" | .hostChanged => "credential-host-changed"
  | .keyForeign => "credential-key-foreign"

private def decisionName : Decision → String
  | .refuse r => refusalName r | .alreadyInitialised => "already-initialised" | .readMore => "continue"
  | .commit => "commit"

private def stateName : LState → String
  | .preCutover => "pre-cutover" | .cuttingOver => "cutting-over" | .cutover => "cutover" | .undoing => "undoing"
  | .rolledBack => "rolled-back" | .retired => "retired" | .aborted => "aborted"

/-- A note as stored text, `null` for NULL; `other` stands for any text that is not a marker. -/
private def noteText : Note → String
  | .none => "null" | .greenfield => "greenfield" | .cutoverBeginInProgress => "cutover-begin-in-progress"
  | .cswapRestorePending => "cswap-restore-pending" | .retirementInProgress => "retirement-in-progress"
  | .other => "other"

private def noteJson : Note → String
  | .none => "null"
  | n => q (noteText n)

private def baseName : Base → String
  | .gate => "gate" | .switchManual => "switch:manual" | .switchAuto => "switch:auto" | .auto => "auto"
  | .autoDrillBegin => "auto:drill-begin" | .autoDrillAbort => "auto:drill-abort" | .importCswap => "import-cswap"
  | .importCswapReconcile => "import-cswap:reconcile" | .importCswapReconcilePreview => "import-cswap:reconcile-preview"
  | .undoCswap => "undo-cswap" | .retireCswap => "retire-cswap" | .piMigrate => "pi-migrate"
  | .piInventoryRecord => "pi-inventory-record" | .piRollback => "pi-rollback" | .piRepair => "pi-repair"
  | .codexImportActive => "codex-import-active" | .codexAdd => "codex-add" | .codexRepair => "codex-repair"
  | .claudeAdd => "claude-add" | .claudeThreshold => "claude-threshold" | .cutoverBegin => "cutover-begin"
  | .cutoverCommit => "cutover-commit" | .cutoverAbort => "cutover-abort" | .cutoverRemeasure => "cutover-remeasure"
  | .keychainAuthorizeCswap => "keychain-authorize-cswap" | .keychainCheckLaunchdLive => "keychain-check-launchd-live"
  | .verifyL13 => "verify-l13" | .reportCutover => "report-cutover" | .doctor => "doctor" | .status => "status"
  | .lifecycleClose => "lifecycle-close" | .lifecycleDrillDone => "lifecycle-drill-done"
  | .lifecycleSentinelsRecord => "lifecycle-sentinels-record" | .claudeJournalResolve => "claude-journal-resolve"
  | .codexStageStart => "codex-stage-start" | .codexStageClose => "codex-stage-close"
  | .codexLatchClear => "codex-latch-clear"

private def formSuffix : Form → String
  | .plain => "" | .dryRun => ":dry-run" | .resume => ":resume" | .dryRunRecord => ":dry-run-record"

private def familyName : Family → String
  | .importCswap => "import-cswap" | .undoCswap => "undo-cswap" | .retireCswap => "retire-cswap"
  | .reportCutover => "report-cutover" | .cutoverBegin => "cutover-begin" | .cutoverCommit => "cutover-commit"
  | .cutoverAbort => "cutover-abort" | .cutoverRemeasure => "cutover-remeasure" | .autoDrillBegin => "auto:drill-begin"
  | .autoDrillAbort => "auto:drill-abort" | .lifecycleDrillDone => "lifecycle-drill-done"
  | .keychainAuthorizeCswap => "keychain-authorize-cswap" | .keychainCheckLaunchdLive => "keychain-check-launchd-live"

private def admissionRefusalName : AdmissionRefusal → String
  | .greenfieldNoCswap => "greenfield-no-cswap" | .cutoverBeginInProgress => "cutover-begin-in-progress"
  | .cswapRestorePending => "cswap-restore-pending" | .retirementInProgress => "retirement-in-progress"
  | .undoInProgress => "undo-in-progress" | .phase s => "phase=" ++ stateName s

private def cmdName : Cmd → String
  | .importCswap => "import cswap" | .undoCswap => "undo cswap" | .retireCswap => "retire cswap"
  | .reportCutover => "report cutover" | .cutover => "cutover" | .auto => "auto" | .lifecycle => "lifecycle"
  | .keychain => "keychain" | .piPoolInventory => "pi pool-inventory" | .other => "other"

private def tokenName : Token → String
  | .drillBegin => "drill-begin" | .drillAbort => "drill-abort" | .drillDone => "drill-done" | .json => "--json"
  | .authorize => "authorize" | .cswap => "cswap" | .checkLaunchd => "check-launchd" | .live => "--live"
  | .against => "--against" | .slots => "slots" | .begin => "begin" | .commit => "commit" | .abort => "abort"
  | .remeasure => "remeasure" | .dryRun => "--dry-run" | .resume => "--resume" | .recordDrill => "--record-drill"
  | .other => "other-word"

private def writeRefusalName : WriteRefusal → String
  | .greenfieldNoTransition => "greenfield-no-transition"
  | .transition src dst => "transition=" ++ stateName src ++ "->" ++ stateName dst
  | .retirementFenceStateLost => "retirement-fence-state-lost" | .cutoverBeginStateLost => "cutover-begin-state-lost"
  | .phase s => "phase=" ++ stateName s | .retirementInProgress => "retirement-in-progress"
  | .cswapRestorePending => "cswap-restore-pending"

private def stepName : Step → String
  | .firstPass => "first-pass" | .keyReady => "key-ready" | .secondPass => "second-pass"
  | .rowInserted => "row-inserted" | .pinWritten => "pin-written"

private def outcomeName : Outcome → String
  | .initialised => "initialised" | .alreadyInitialised => "already-initialised" | .refused r => refusalName r
  | .crashed s => "crashed:" ++ stepName s | .stalled => "stalled"

/-! ## The entry rule, every input -/

private def backends : List Backend :=
  [.pending, .unknown, .macosKeychain, .linuxLibsecret, .linuxFile, .windowsDpapi, .testMemory]
private def machines : List MachineRead := [.pending, .unreadable, .readable]
private def initialiseds : List Initialised :=
  [.pending, .none, .unknown, .pinMatch, .backendChanged, .hostChanged, .keyForeign]
private def traces : List Trace := [.absent, .present, .unknown]
private def onePasses : List Pass := traces.flatMap fun c => traces.map fun e => ⟨c, e⟩
/-- Index 0 is no pass, 1 to 9 one pass, 10 to 90 two passes (first pass major). -/
private def passLists : List (List Pass) :=
  [[]] ++ onePasses.map (fun p => [p]) ++ onePasses.flatMap fun p => onePasses.map fun p' => [p, p']
private def keys : List KeyRead := [.pending, .foreign, .usable]
private def transactions : List (Option Trace) := none :: traces.map some

private def passName (p : Pass) : String := traceName p.content ++ "/" ++ traceName p.evidence

private def transactionName : Option Trace → String
  | none => "pending"
  | some t => traceName t

private def decisionRuns : Array (Decision × Nat) := Id.run do
  let mut runs : Array (Decision × Nat) := #[]
  for platform in [Platform.linux, .darwin] do
    for stage in [Stage.dark, .m1, .m2] do
      for attested in [true, false] do
        for backend in backends do
          for machineId in machines do
            for initialised in initialiseds do
              for passes in passLists do
                for key in keys do
                  for inTransaction in transactions do
                    runs := pushRun runs (entryDecision ⟨platform, stage, attested, backend, machineId, initialised,
                      passes, key, inTransaction⟩)
  return runs

private def decisionJson : String :=
  obj [("digits", lines [
      obj [("name", q "platform"), ("values", arr ([Platform.linux, .darwin].map (q ∘ platformName)))],
      obj [("name", q "stage"), ("values", arr ([Stage.dark, .m1, .m2].map (q ∘ stageName)))],
      obj [("name", q "attested"), ("values", arr ["true", "false"])],
      obj [("name", q "backend"), ("values", arr (backends.map (q ∘ backendName)))],
      obj [("name", q "machineId"), ("values", arr (machines.map (q ∘ machineName)))],
      obj [("name", q "initialised"), ("values", arr (initialiseds.map (q ∘ initialisedName)))],
      obj [("name", q "passes"), ("values", arr (passLists.map fun ps => arr (ps.map (q ∘ passName))))],
      obj [("name", q "key"), ("values", arr (keys.map (q ∘ keyName)))],
      obj [("name", q "inTransaction"), ("values", arr (transactions.map (q ∘ transactionName)))]]),
    ("runs", runsJson (q ∘ decisionName) decisionRuns)]

/-! ## Admission, every row and operation form -/

private def states : List LState := [.preCutover, .cuttingOver, .cutover, .undoing, .rolledBack, .retired, .aborted]
private def notes : List Note := [.none, .greenfield, .cutoverBeginInProgress, .cswapRestorePending, .retirementInProgress, .other]
private def ops : List Op := Base.all.flatMap fun b => Form.all.map fun f => ⟨b, f⟩
private def opName (op : Op) : String := baseName op.base ++ formSuffix op.form

private def admissionJson : String :=
  obj [("ops", arr (ops.map (q ∘ opName))),
    ("families", arr (Family.all.map (q ∘ familyName))),
    ("fenced", arr (ops.map fun op => jbool (fenced op))),
    ("rows", lines (states.flatMap fun s => notes.map fun n =>
      obj [("state", q (stateName s)), ("note", noteJson n),
        ("refusals", arr (ops.map fun op => opt (q ∘ admissionRefusalName) (admission ⟨s, n⟩ op)))]))]

/-! ## Command entry, every argument list up to three words -/

private def cmds : List Cmd :=
  [.importCswap, .undoCswap, .retireCswap, .reportCutover, .cutover, .auto, .lifecycle, .keychain, .piPoolInventory, .other]

/-- Every list of at most three tokens: by length, then lexicographically with the first word most significant. -/
private def argLists : List (List Token) :=
  let one := Token.all.map fun t => [t]
  let two := Token.all.flatMap fun a => Token.all.map fun b => [a, b]
  let three := Token.all.flatMap fun a => Token.all.flatMap fun b => Token.all.map fun c => [a, b, c]
  [[]] ++ one ++ two ++ three

private def commandEntryJson : String :=
  obj [("tokens", arr (Token.all.map (q ∘ tokenName))), ("maxArgs", "3"),
    ("familyForms", lines (Family.all.map fun fam =>
      obj [("family", q (familyName fam)), ("command", q (cmdName fam.cli.1)), ("args", arr (fam.cli.2.map (q ∘ tokenName)))])),
    ("commands", lines (cmds.map fun c =>
      obj [("command", q (cmdName c)),
        ("runs", runsJson jbool (argLists.foldl (fun runs args => pushRun runs (entryFenced c args)) #[]))]))]

/-! ## Writers, every writer on every open row -/

private def openStates : List LState := [.cuttingOver, .cutover, .undoing, .rolledBack, .retired, .aborted]
private def rowsFor (s : LState) : List OpenRow :=
  let pres : List (Option LState) := if s = .undoing then [none, some .cuttingOver, some .cutover] else [none]
  notes.flatMap fun n => pres.map fun p => ⟨s, n, p, false, false, false⟩
private def writerRows : List (Option OpenRow) := none :: (openStates.flatMap rowsFor).map some

private def noteArgs : List NoteArg := .keep :: notes.map .set
private def writers : List Writer :=
  (states.flatMap fun s => noteArgs.map fun n => Writer.transition s n) ++
    [.beginRetirementFence, .clearRetirementFence, .completeCutoverBegin, .abortCutoverBegin, .close]

private def writerJson : Writer → String
  | .transition to n =>
    obj [("kind", q "transition"), ("to", q (stateName to)),
      ("note", match n with | .keep => q "keep" | .set v => noteJson v)]
  | .beginRetirementFence => obj [("kind", q "begin-retirement-fence")]
  | .clearRetirementFence => obj [("kind", q "clear-retirement-fence")]
  | .completeCutoverBegin => obj [("kind", q "complete-cutover-begin")]
  | .abortCutoverBegin => obj [("kind", q "abort-cutover-begin")]
  | .close => obj [("kind", q "close")]

private def stampText (r : OpenRow) : String :=
  (if r.undoBeganAt then "1" else "0") ++ (if r.rollbackAt then "1" else "0") ++ (if r.retiredAt then "1" else "0")

/-- A stored row as `state|note|pre-fence state|stamps`, the stamps being undo-began, rollback and retired. -/
private def storedText : Stored → String
  | .live r => stateName r.state ++ "|" ++ noteText r.note ++ "|" ++ opt stateName r.preFence ++ "|" ++ stampText r
  | .closed r n => "closed|" ++ noteText n ++ "|" ++ opt stateName r.preFence ++ "|" ++ stampText r

private def openRowJson (r : OpenRow) : String :=
  obj [("state", q (stateName r.state)), ("note", noteJson r.note), ("preFence", opt (q ∘ stateName) r.preFence)]

private def writersJson : String :=
  obj [("writers", lines (writers.map writerJson)),
    ("cases", lines (writerRows.map fun row =>
      obj [("row", opt openRowJson row),
        ("results", arr (writers.map fun w =>
          let result := write w row
          arr [opt (q ∘ writeRefusalName) result.refusal, opt (q ∘ storedText) result.after]))]))]

/-! ## `initGreenfield`: the baseline, every single change, and every pair of changes -/

private def priors : List (String × World) :=
  [("empty", ⟨.missing, false, false⟩),
   ("key-only", ⟨.missing, true, false⟩),
   ("mac-row", ⟨.rows ⟨some macCutover, 0, none, false⟩, false, false⟩),
   ("row-without-pin", ⟨.rows ⟨some greenfieldRow, 0, none, false⟩, false, false⟩),
   ("initialised", ⟨.rows ⟨some greenfieldRow, 0, some (.pin .this .this), true⟩, true, false⟩),
   ("other-host", ⟨.rows ⟨some greenfieldRow, 0, some (.pin .other .this), true⟩, true, false⟩),
   ("other-key", ⟨.rows ⟨some greenfieldRow, 0, some (.pin .this .other), true⟩, true, false⟩),
   ("malformed-pin", ⟨.rows ⟨some greenfieldRow, 0, some .malformed, true⟩, true, false⟩),
   ("pin-without-row", ⟨.rows ⟨none, 0, some (.pin .this .this), true⟩, true, false⟩),
   ("pin-with-mac-row", ⟨.rows ⟨some macCutover, 0, some (.pin .this .this), true⟩, true, false⟩),
   ("unreadable", ⟨.unreadable, false, false⟩)]

private def sites : List (Platform × Stage) :=
  [(.linux, .m1), (.linux, .m2), (.linux, .dark), (.darwin, .dark), (.darwin, .m1), (.darwin, .m2)]
private def presences : List Presence := [.absent, .present, .unknown]
private def injects : List Inject := [.none, .plainRow, .greenfieldInit]
private def crashes : List (Option Step) :=
  [none, some .firstPass, some .keyReady, some .secondPass, some .rowInserted, some .pinWritten]

/-- How many values each scenario dimension takes; value 0 is the baseline. -/
private def dims : List Nat :=
  [sites.length, 2, presences.length, 2, priors.length, traces.length, 2, traces.length, 2, injects.length, crashes.length]

private def decode (ix : List Nat) : String × Scenario × World :=
  let g := fun (d : Nat) => ix.getD d 0
  let (platform, stage) := sites.getD (g 0) (.linux, .m1)
  let (priorName, world) := priors.getD (g 4) ("empty", ⟨.missing, false, false⟩)
  (priorName,
   { platform, stage, attested := g 1 == 0, presence := presences.getD (g 2) .absent, machineReadable := g 3 == 0,
     evidence1 := traces.getD (g 5) .absent, credentialsAppear := g 6 == 1, evidence2 := traces.getD (g 7) .absent,
     rowAtKeyReady := g 8 == 1, inject := injects.getD (g 9) .none, crash := crashes.getD (g 10) none },
   world)

/-- The baseline, each dimension at each other value, and each pair of dimensions at each pair of other values. -/
private def coveringIndices : List (List Nat) :=
  let base := dims.map fun _ => 0
  let dimIx := List.range dims.length
  let others := fun (d : Nat) => (List.range (dims.getD d 1)).drop 1
  let singles := dimIx.flatMap fun d => (others d).map fun v => base.set d v
  let pairs := dimIx.flatMap fun d => (dimIx.filter (· > d)).flatMap fun e =>
    (others d).flatMap fun v => (others e).map fun u => (base.set d v).set e u
  base :: singles ++ pairs

private def injectName : Inject → String
  | .none => "none" | .plainRow => "plain-row" | .greenfieldInit => "greenfield-init"

private def presenceName : Presence → String
  | .absent => "absent" | .present => "present" | .unknown => "unknown"

private def tagName : Tag → String
  | .this => "this" | .other => "other"

private def pinJson : PinVal → String
  | .malformed => q "malformed"
  | .pin m k => obj [("machine", q (tagName m)), ("key", q (tagName k))]

private def storeJson : StoreView → String
  | .missing => q "missing"
  | .unreadable => q "unreadable"
  | .rows s => obj [("open", opt openRowJson s.openRow), ("otherRows", toString s.otherRows),
      ("pin", opt pinJson s.pin), ("evidence", jbool s.evidence)]

private def worldJson (w : World) : String :=
  obj [("store", storeJson w.store), ("key", jbool w.key), ("credentials", jbool w.credentials)]

private def scenarioJson (sc : Scenario) : String :=
  obj [("platform", q (platformName sc.platform)), ("stage", q (stageName sc.stage)), ("attested", jbool sc.attested),
    ("presence", q (presenceName sc.presence)), ("machineReadable", jbool sc.machineReadable),
    ("evidence1", q (traceName sc.evidence1)), ("credentialsAppear", jbool sc.credentialsAppear),
    ("evidence2", q (traceName sc.evidence2)), ("rowAtKeyReady", jbool sc.rowAtKeyReady),
    ("inject", q (injectName sc.inject)), ("crash", opt (q ∘ stepName) sc.crash)]

private def initJson : List String :=
  coveringIndices.map fun ix =>
    let (priorName, sc, w) := decode ix
    let result := run sc w
    obj [("prior", q priorName), ("before", worldJson w), ("scenario", scenarioJson sc), ("outcome", q (outcomeName result.outcome)),
      ("world", worldJson result.world)]

def main (args : List String) : IO UInt32 := do
  let output := args.getD 0 "../../test/fixtures/linux-greenfield-model-cases.json"
  let initCases := initJson
  let decisions := decisionRuns.foldl (fun n (_, k) => n + k) 0
  IO.FS.writeFile output (obj [
    ("decision", decisionJson), ("admission", admissionJson), ("commandEntry", commandEntryJson),
    ("writers", writersJson), ("init", lines initCases)] ++ "\n")
  IO.println s!"entry decisions {decisions} in {decisionRuns.size} runs; admission {states.length * notes.length} rows x {ops.length} operations; command entry {cmds.length} commands x {argLists.length} argument lists; writers {writerRows.length} rows x {writers.length} writers; init {initCases.length} scenarios"
  return 0

import Model
import Proofs

open CutoverWindow

def CUTOVER_AT : Nat := 1764000000000
def HOUR : Nat := 3600000

private def jstr (s : String) : String := "\"" ++ s ++ "\""
private def jbool (b : Bool) : String := if b then "true" else "false"
private def jnum (n : Nat) : String := toString n
private def jopt (f : α → String) : Option α → String
  | none => "null"
  | some a => f a
private def jarr (items : List String) : String := "[" ++ String.intercalate "," items ++ "]"
private def jobj (fields : List (String × String)) : String :=
  "{" ++ String.intercalate "," (fields.map fun (k, v) => jstr k ++ ":" ++ v) ++ "}"

private def codeName : Code → String
  | .drillBusy => "drill-busy"
  | .retirementLocked => "retirement-locked"
  | .retirementInProgress => "retirement-in-progress"
  | .undoInProgress => "undo-in-progress"
  | .phaseRolledBack => "phase=rolled-back"
  | .phaseRetired => "phase=retired"
  | .drillAlreadyBegun => "drill-already-begun"
  | .drillAlreadyDone => "drill-already-done"
  | .drillNotActive => "drill-not-active"
  | .windowEnded => "window-ended"
  | .drillRowsMissing => "drill-rows-missing"
  | .autoLockStillHeld => "auto-lock-still-held"
  | .agentStillLoaded => "agent-still-loaded"
  | .switchLockHeld => "switch-lock-held"
  | .agentNotReady => "agent-not-ready"
  | .drillActive => "drill-active"
  | .retirementJournalPresent => "retirement-journal-present"
  | .windowNotEnded => "window-not-ended"
  | .replacementUsed => "replacement-used"
  | .lastOutcomeMissing => "last-outcome-missing"
  | .lastOutcomeNotFail => "last-outcome-not-fail"
  | .lastOutcomeReceiptOnly => "last-outcome-receipt-only"
  | .rollbackRecorded => "rollback-recorded"
  | .windowChanged => "window-changed"
  | .drillAttemptChanged => "drill-attempt-changed"
  | .drillNotRecorded => "drill-not-recorded"
  | .windowStateInvalid => "window-state-invalid"

private def obsName : Obs → String
  | .ready => "ready"
  | .loadedUnconfirmed => "loaded-unconfirmed"
  | .unloaded => "unloaded"
  | .probeFailed => "probe-failed"
  | .pidChanged => "pid-changed"
  | .tickChanged => "tick-changed"

private def factName : Fact → String
  | .usage5xx => "usage-5xx"
  | .failStep8 => "fail-step-8"
  | .breakerRows => "breaker-rows"
  | .undoDryRun => "undo-dry-run"

private def checkName : Check → String
  | .ac19 => "AC19:anthropic-switches"
  | .ac21Health => "AC21:health-log"
  | .ac18 => "AC18:relogins"
  | .coverage => "anthropic:automatic-switches"
  | .drill => "drill:four-facts"

private def outcomeName : Outcome → String
  | .pass => "PASS"
  | .fail => "FAIL"
  | .extend => "EXTEND"

private def kindName : RowKind → String
  | .usage5xx => "usage-5xx"
  | .failStep8 => "fail-step-8"
  | .breakerRows => "breaker-rows"
  | .auto => "auto"
  | .bad => "bad"
  | .relogin => "relogin"
  | .health => "health"

private def tableName : Table → String
  | .switch => "switch_log"
  | .health => "health_log"
  | .relogin => "relogin_events"

private def phaseName : Phase → String
  | .cutover => "cutover"
  | .undoing => "undoing"
  | .rolledBack => "rolled-back"
  | .retired => "retired"

private def modeName : Mode → String
  | .service => "service"
  | .throwing => "throwing"
  | .oneShot => "one-shot"
  | .terminal => "terminal"

private def sourceName : TickSource → String
  | .service => "service"
  | .terminal => "terminal"
  | .restart => "restart"

private def changeName : ProbeChange → String
  | .unload => "unload"
  | .respawn => "respawn"
  | .printFail => "print-fails"

private def eventJson : Event → String
  | .advance ms => jobj [("e", jstr "advance"), ("ms", jnum ms)]
  | .write kind n captured => jobj [("e", jstr "write"), ("kind", jstr (kindName kind)), ("n", jnum n), ("captured", jnum captured)]
  | .tick source => jobj [("e", jstr "tick"), ("source", jstr (sourceName source))]
  | .mode mode => jobj [("e", jstr "mode"), ("mode", jstr (modeName mode))]
  | .printFails on => jobj [("e", jstr "print-fails"), ("on", jbool on)]
  | .bootstrapLoads on => jobj [("e", jstr "bootstrap-loads"), ("on", jbool on)]
  | .unload => jobj [("e", jstr "unload")]
  | .lockDrill => jobj [("e", jstr "lock-drill")]
  | .unlockDrill => jobj [("e", jstr "unlock-drill")]
  | .journal => jobj [("e", jstr "journal")]
  | .fence => jobj [("e", jstr "fence")]
  | .undo => jobj [("e", jstr "undo")]
  | .rollback => jobj [("e", jstr "rollback")]
  | .retire => jobj [("e", jstr "retire")]
  | .drillBegin hold => jobj [("e", jstr "drill-begin"), ("hold", jbool hold)]
  | .drillBeginBehindSwitch => jobj [("e", jstr "drill-begin-behind-switch")]
  | .drillAbort => jobj [("e", jstr "drill-abort")]
  | .drillDone => jobj [("e", jstr "drill-done")]
  | .undoDryRun hold => jobj [("e", jstr "undo-dry-run"), ("hold", jbool hold)]
  | .remeasure hold change => jobj [("e", jstr "remeasure"), ("hold", jbool hold), ("probeChange", jopt (jstr ∘ changeName) change)]
  | .remeasureWait => jobj [("e", jstr "remeasure-wait")]
  | .report hold doctorFails => jobj [("e", jstr "report"), ("hold", jbool hold), ("doctorFails", jbool doctorFails)]
  | .switchHold kind => jobj [("e", jstr "switch-hold"), ("kind", jstr (kindName kind))]
  | .resume => jobj [("e", jstr "resume")]

private def outJson (out : Out) : String :=
  jobj [("exit", jnum out.exit), ("code", jopt (jstr ∘ codeName) out.code), ("bootouts", jnum out.bootouts),
    ("bootstraps", jnum out.bootstraps), ("probed", jbool out.probed), ("agent", jopt (jstr ∘ obsName) out.agent),
    ("missing", jarr (out.missing.map (jstr ∘ factName))), ("aborted", jopt jbool out.aborted)]

private def rowJson (r : Row) : String :=
  jobj [("table", jstr (tableName r.kind.table)), ("id", jnum r.id), ("ts", jnum r.ts)]

private def replacedJson (r : Replaced) : String :=
  jobj [("start", jnum r.start), ("end", jnum r.stop), ("replacedAt", jnum r.replacedAt),
    ("lastRowIds", jobj [("switchLog", jnum r.lastIds.switch), ("healthLog", jnum r.lastIds.health),
      ("reloginEvents", jnum r.lastIds.relogin)])]

private def attemptJson (a : Attempt) : String :=
  jobj [("generation", jnum a.generation), ("beganAt", jopt jnum a.beganAt), ("endedAt", jnum a.endedAt),
    ("outcome", jstr (match a.outcome with | .aborted => "aborted" | .done => "done")),
    ("factsPresent", jarr (a.factsPresent.map (jstr ∘ factName)))]

private def stateJson (s : State) : String :=
  let w := s.window
  jobj [
    ("phase", jstr (phaseName s.phase)), ("fenced", jbool s.fenced), ("generation", jnum w.generation), ("start", jnum w.start),
    ("end", jnum w.stop), ("extendedAt", jopt jnum s.extendedAt), ("drillBeganAt", jopt jnum s.drillBeganAt),
    ("drillDoneAt", jopt jnum s.drillDoneAt), ("afterSwitchId", jopt (jnum ∘ Binding.afterSwitchId) s.binding),
    ("marker", jopt (fun m => jobj [("generation", jnum m.generation), ("at", jnum m.stamp),
      ("current", jbool (s.binding.any (·.token == m.token)))]) s.marker),
    ("floor", jnum s.floor),
    ("bound", jopt (fun b => jobj [("generation", jnum b.generation), ("end", jnum b.stop), ("outcome", jstr (outcomeName b.outcome)),
      ("windowFailing", jarr (b.windowFailing.map (jstr ∘ checkName)))]) s.bound),
    ("receipt", jbool s.receipt), ("history", jarr (s.history.map replacedJson)),
    ("attempts", jarr (s.attempts.map attemptJson)), ("rows", jarr (s.rows.map rowJson))]

inductive Template where
  | ev (e : Event)
  | toEnd (plus : Nat)
  | late (kind : RowKind) (back : Nat)
  | ahead (kind : RowKind) (ms : Nat)
  | row (kind : RowKind)
  | autos

private def resolve (s : State) : Template → Event
  | .ev e => e
  | .toEnd plus => .advance (s.window.stop + plus - s.now)
  | .late kind back => .write kind 1 (s.window.stop - back)
  | .ahead kind ms => .write kind 1 (s.now + ms)
  | .row kind => .write kind 1 s.now
  | .autos => .write .auto COVERAGE_MIN s.now

private def START : State := initial CUTOVER_AT (CUTOVER_AT + DAY)

private def build (templates : List Template) : List Event :=
  (templates.foldl (fun (acc : State × List Event) t =>
    let e := resolve acc.1 t
    ((step acc.1 e).1, acc.2 ++ [e])) (START, [])).2

private def traceCase (name : String) (templates : List Template) : String :=
  let events := build templates
  let (final, outs) := run START events
  jobj [("family", jstr "trace"), ("name", jstr name), ("events", jarr (events.map eventJson)),
    ("expected", jobj [("outs", jarr (outs.map (jopt outJson))), ("final", stateJson final)])]

private def e (event : Event) : Template := .ev event
private def begin : Template := e (.drillBegin false)
private def abort : Template := e .drillAbort
private def done : Template := e .drillDone
private def undoRun : Template := e (.undoDryRun false)
private def remeasure : Template := e (.remeasure false none)
private def report : Template := e (.report false false)
private def resume : Template := e .resume
private def adv (ms : Nat) : Template := e (.advance ms)
private def switchFacts : List Template := [.row .usage5xx, .row .failStep8, .row .breakerRows]
private def fullDrill : List Template := [begin] ++ switchFacts ++ [undoRun, done]
private def goodRows : List Template := [.row .health, .autos]

private def failedWindow : List Template := [.row .relogin, .toEnd 1, report]
private def passedWindow : List Template := goodRows ++ fullDrill ++ [.toEnd 1, report]

private def scenarios : List (String × List Template) := [
  ("P7 drill happy path", fullDrill),
  ("P7 drill-done without facts", [begin, done]),
  ("P9 drill-done missing usage-5xx", [begin, .row .failStep8, .row .breakerRows, undoRun, done]),
  ("P9 drill-done missing fail-step-8", [begin, .row .usage5xx, .row .breakerRows, undoRun, done]),
  ("P9 drill-done missing breaker-rows", [begin, .row .usage5xx, .row .failStep8, undoRun, done]),
  ("P9 drill-done missing the marker", [begin] ++ switchFacts ++ [done]),
  ("P9 facts before the begin are not the attempt's", switchFacts ++ [adv 1, begin, undoRun, done]),
  ("P7 drill-done not active", [done]),
  ("P9 drill-done after the window end", [begin] ++ switchFacts ++ [undoRun, .toEnd 1, done]),
  ("P9 drill-done at the window end", [begin] ++ switchFacts ++ [undoRun, .toEnd 0, done]),
  ("P4 facts dated after the end do not count", [begin, .toEnd 1] ++ switchFacts ++ [undoRun, abort]),
  ("P4 facts dated at the end count for an abort after it", [begin, .toEnd 0] ++ switchFacts ++ [undoRun, adv 1, abort]),
  ("P4 drill-done refuses a fact dated after its now", [begin, .row .usage5xx, .row .failStep8, .ahead .breakerRows HOUR,
    undoRun, done, adv HOUR, done]),
  ("P4 drill-abort keeps only the facts dated by its now", [begin, .row .usage5xx, .ahead .failStep8 HOUR, undoRun, abort]),
  ("P4 a breaker row clamped past the end never supplies the fact", [begin, .row .usage5xx, .row .failStep8, undoRun,
    .toEnd 1, report, .late .breakerRows HOUR, abort, report]),
  ("P7 abort active, then idle, then after done", [begin, abort, abort] ++ fullDrill ++ [abort]),
  ("P7 begin twice, begin after done", [begin, begin, abort] ++ fullDrill ++ [begin]),
  ("P7 throwing ticks: abort and done exit 1 loaded", [begin] ++ switchFacts ++ [undoRun, e (.mode .throwing), done, abort]),
  ("P7 one-shot ticks never make ready", [e (.mode .oneShot), abort, begin]),
  ("P7 terminal loop ticks never make ready", [e (.mode .terminal), abort, begin]),
  ("P7 terminal loop during a drill", [begin, e (.mode .terminal), abort]),
  ("P7 service tick makes ready again", [e (.mode .throwing), abort, e (.mode .service), abort]),
  ("P7 print fails", [e (.printFails true), abort, begin, e (.printFails false), abort]),
  ("P7 unloaded agent, bootstrap loads", [e .unload, abort, begin]),
  ("P7 unloaded agent, bootstrap broken", [e .unload, e (.bootstrapLoads false), abort, begin, e (.bootstrapLoads true), abort]),
  ("P7 drill.lock held refuses every drill command and remeasure", [e .lockDrill, begin, abort, done, remeasure, e .unlockDrill, begin]),
  ("P7 fence refuses drill commands", [begin, e .fence, abort, done, begin, remeasure, undoRun, report]),
  ("P7 undoing refuses drill commands", [begin, e .undo, abort, done, begin, remeasure, undoRun]),
  ("P7 rolled-back refuses drill commands", [e .undo, e .rollback, abort, done, begin, remeasure, report]),
  ("P7 retired refuses drill commands", [e .retire, abort, done, begin, remeasure, .toEnd 1, report]),
  ("P7 begin paused, then the fence: recovery", [e (.drillBegin true), e .fence, resume]),
  ("P7 begin paused, then undo: recovery", [e (.drillBegin true), e .undo, resume]),
  ("P7 begin paused, drill commands busy", [e (.drillBegin true), abort, done, e (.drillBegin false), resume, abort]),
  ("P9 a switch holding the lock across an attempt change", [begin, e (.switchHold .failStep8), abort, e .drillBeginBehindSwitch,
    .row .usage5xx, .row .breakerRows, undoRun, done, .row .failStep8, done]),
  ("P9 a usage-5xx switch across an attempt change", [begin, e (.switchHold .usage5xx), abort, e .drillBeginBehindSwitch,
    .row .failStep8, .row .breakerRows, undoRun, done]),
  ("P9 a begin while a switch holds the lock: switch-lock-held", [e (.switchHold .failStep8), begin, resume, begin]),
  ("P9 A's rollback row at T, B begun at T", [begin, .row .failStep8, abort, begin, .row .usage5xx, .row .breakerRows, undoRun, done]),
  ("P9 attempt changed during the undo dry run", [begin, e (.undoDryRun true), abort, begin, resume] ++ switchFacts ++ [done, undoRun, done]),
  ("P9 attempt aborted during the undo dry run", [begin, e (.undoDryRun true), abort, resume, undoRun]),
  ("P9 undo dry run with no active drill", [undoRun, begin, abort, undoRun]),
  ("P9 marker of attempt A after B begins", [begin, undoRun, abort, begin] ++ switchFacts ++ [done]),
  ("P9 undo dry run paused across undoing", [begin, e (.undoDryRun true), e .undo, resume]),
  ("P5 remeasure commits", failedWindow ++ [remeasure]),
  ("P5 remeasure before the end", [.row .relogin, remeasure, .toEnd 0, remeasure]),
  ("P5 remeasure without a report", [.row .relogin, .toEnd 1, remeasure]),
  ("P5 remeasure after a PASS", passedWindow ++ [remeasure]),
  ("P5 remeasure after a receipt-only FAIL", goodRows ++ fullDrill ++ [.toEnd 1, e (.report false true), remeasure]),
  ("P5 remeasure after an EXTEND", [.row .health] ++ fullDrill ++ [.toEnd 1, report, remeasure, .toEnd 1, remeasure]),
  ("P5 remeasure while a drill is active", [.row .relogin, begin, .toEnd 1, report, remeasure, abort, remeasure]),
  ("P5 remeasure with the retirement journal", failedWindow ++ [e .journal, remeasure]),
  ("P5 remeasure under the fence", failedWindow ++ [e .fence, remeasure]),
  ("P5 remeasure while undoing", failedWindow ++ [e .undo, remeasure]),
  ("P3 remeasure in generation 1 is refused", failedWindow ++ [remeasure, .row .relogin, .toEnd 1, report, remeasure]),
  ("P3 remeasure twice at once", failedWindow ++ [remeasure, remeasure]),
  ("P5 generation 1 ended without a report", failedWindow ++ [remeasure, .toEnd 1, remeasure]),
  ("P10 remeasure, agent unloaded", failedWindow ++ [e .unload, remeasure]),
  ("P10 remeasure, ticks throw", failedWindow ++ [e (.mode .throwing), remeasure]),
  ("P10 remeasure, one-shot only", failedWindow ++ [e (.mode .oneShot), remeasure]),
  ("P10 remeasure, terminal loop only", failedWindow ++ [e (.mode .terminal), remeasure]),
  ("P10 remeasure, print fails", failedWindow ++ [e (.printFails true), remeasure]),
  ("P10 remeasure, booted out before the probe", failedWindow ++ [e (.remeasure false (some .unload))]),
  ("P10 remeasure, respawned before the probe", failedWindow ++ [e (.remeasure false (some .respawn))]),
  ("P10 remeasure, print fails at the probe", failedWindow ++ [e (.remeasure false (some .printFail))]),
  ("P3 two remeasure callers", failedWindow ++ [e (.remeasure true none), remeasure, resume, remeasure]),
  ("P10 drill-begin while remeasure holds drill.lock", failedWindow ++ [e (.remeasure true none), begin, abort, done, resume, begin]),
  ("P10 drill commands during the remeasure's readiness wait", failedWindow ++ [e .remeasureWait, begin, abort, done, remeasure,
    resume, begin]),
  ("P10 agent unloaded during the readiness wait", failedWindow ++ [e .remeasureWait, e .unload, resume]),
  ("P10 ticks throw during the readiness wait", failedWindow ++ [e .remeasureWait, e (.mode .throwing), resume]),
  ("P10 fence during the readiness wait", failedWindow ++ [e .remeasureWait, e .fence, resume]),
  ("P10 a readiness wait its guards refuse", [.row .relogin, e .remeasureWait]),
  ("P10 a remeasure while a report is paused", failedWindow ++ [e (.report true false), e .remeasureWait, resume]),
  ("P10 remeasure while drill-begin holds drill.lock", failedWindow ++ [e (.drillBegin true), remeasure, resume, abort, remeasure]),
  ("P10 a tick from another pid before the commit", failedWindow ++ [e (.remeasure true none), e (.tick .terminal), resume]),
  ("P10 a restarted seq before the commit", failedWindow ++ [e (.remeasure true none), e (.tick .restart), resume]),
  ("P10 a later service tick before the commit", failedWindow ++ [e (.remeasure true none), e (.tick .service), resume]),
  ("P10 undo before the commit", failedWindow ++ [e (.remeasure true none), e .undo, resume]),
  ("P10 fence before the commit", failedWindow ++ [e (.remeasure true none), e .fence, resume]),
  ("P10 journal before the commit", failedWindow ++ [e (.remeasure true none), e .journal, resume]),
  ("P10 a passing rerun before the commit", [.row .relogin] ++ fullDrill ++ [.toEnd 1, report, e (.remeasure true none),
    report, resume]),
  ("P6 remeasure during the report's doctor", [.row .relogin, .toEnd 1, report, adv HOUR, e (.report true false), remeasure, resume]),
  ("P6 extension during the report's doctor", [.row .health] ++ fullDrill ++ [.toEnd 1, e (.report true false), report, resume]),
  ("P6 rollback during the report's doctor", [.toEnd 1, e (.report true false), e .undo, e .rollback, resume]),
  ("P6 undoing during the report's doctor", [.toEnd 1, e (.report true false), e .undo, resume]),
  ("P6 rows committed during the doctor are read", goodRows ++ fullDrill ++ [.toEnd 1, e (.report true false), .row .relogin, resume]),
  ("P2 report before the end", [report, .toEnd 0, report]),
  ("P2 report at the end counts its own health row", [.autos] ++ fullDrill ++ [.toEnd 0, report]),
  ("P2 EXTEND then FAIL extended-once", [.row .health] ++ fullDrill ++ [.toEnd 1, report, .toEnd 1, report]),
  ("P2 EXTEND then PASS", [.row .health] ++ fullDrill ++ [.toEnd 1, report, .autos, .toEnd 1, report]),
  ("P8 a late relogin after a PASS", passedWindow ++ [.late .relogin 1, report]),
  ("P8 late rows of every kind after a PASS", passedWindow ++ [.late .relogin 0, .late .bad 0, .late .health 0, .late .auto 0, report]),
  ("P8 a late relogin after a FAIL", failedWindow ++ [.late .relogin 1, report]),
  ("P8 a late row after a remeasure lands in generation 1", failedWindow ++ [remeasure, .late .relogin (7 * DAY)] ++ goodRows ++ fullDrill ++ [.toEnd 1, report]),
  ("P8 a late relogin after an EXTEND lands in the extended window", [.row .health] ++ fullDrill ++ [.toEnd 1, report, .late .relogin 1, .toEnd 1, report]),
  ("P4 generation 1 passes on its own rows", failedWindow ++ [remeasure] ++ goodRows ++ fullDrill ++ [.toEnd 1, report]),
  ("P4 generation 1 ignores generation 0's drill", fullDrill ++ [.row .relogin, .toEnd 1, report, remeasure] ++ goodRows ++ [.toEnd 1, report]),
  ("P4 a fact committed at the remeasure's instant", failedWindow ++ [remeasure, begin] ++ switchFacts ++ [undoRun, done])
]

private def bases : List (String × List Template) := [
  ("idle", []),
  ("drill active", [begin]),
  ("drill done", fullDrill),
  ("ended, FAIL bound", failedWindow),
  ("ended, PASS bound", passedWindow),
  ("generation 1", failedWindow ++ [remeasure])
]

private def environments : List (String × List Template) := [
  ("", []),
  ("drill.lock held, ", [e .lockDrill]),
  ("fenced, ", [e .fence]),
  ("undoing, ", [e .undo]),
  ("retired, ", [e .retire]),
  ("journal, ", [e .journal]),
  ("terminal loop, ", [e (.mode .terminal)]),
  ("print fails, ", [e (.printFails true)])
]

private def commands : List (String × Template) := [
  ("drill-begin", begin), ("drill-abort", abort), ("drill-done", done), ("undo dry run", undoRun),
  ("remeasure", remeasure), ("report", report)
]

private def sweep : List (String × List Template) :=
  bases.flatMap fun (base, prefix_) =>
  environments.flatMap fun (env, change) =>
  commands.map fun (command, t) => (s!"sweep: {base}, {env}{command}", prefix_ ++ change ++ [t])

private def traceCases : List String :=
  (scenarios ++ sweep).map fun (name, templates) => traceCase name templates

private structure MembershipCase where
  generation : Nat
  floor : Nat
  committedBeforeRemeasure : List (RowKind × Nat)
  writes : List (RowKind × Nat)

private def REPLACED_AT : Nat := CUTOVER_AT + W7 + HOUR

private def membershipState (m : MembershipCase) : State :=
  let withPre := m.committedBeforeRemeasure.foldl (fun s (kind, captured) => insert s kind captured) START
  let windowed :=
    if m.generation = 0 then withPre
    else { withPre with history := [⟨CUTOVER_AT, CUTOVER_AT + W7, REPLACED_AT, withPre.ids⟩], windowEnd := REPLACED_AT + W7 }
  let floored := { windowed with floor := m.floor }
  m.writes.foldl (fun s (kind, captured) => insert s kind captured) floored

private def membershipCase (m : MembershipCase) : String :=
  let s := membershipState m
  let w := s.window
  let pairs := fun (items : List (RowKind × Nat)) => jarr (items.map fun (kind, captured) => jobj [("kind", jstr (kindName kind)), ("captured", jnum captured)])
  let ids := fun (kind : RowKind) => jarr ((countedOf s kind).map (jnum ∘ Row.id))
  jobj [("family", jstr "membership"),
    ("input", jobj [("generation", jnum m.generation), ("floor", jnum m.floor), ("committedBeforeRemeasure", pairs m.committedBeforeRemeasure), ("writes", pairs m.writes),
      ("replacedAt", jnum REPLACED_AT)]),
    ("expected", jobj [("start", jnum w.start), ("end", jnum w.stop), ("rows", jarr (s.rows.map rowJson)),
      ("counted", jobj [("relogin", ids .relogin), ("bad", ids .bad), ("health", jnum (countedOf s .health).length),
        ("auto", jnum (countedOf s .auto).length)])])]

private def windowOf (generation : Nat) : Nat × Nat :=
  if generation = 0 then (CUTOVER_AT, CUTOVER_AT + W7) else (REPLACED_AT, REPLACED_AT + W7)

private def countedKinds : List RowKind := [.relogin, .bad, .health, .auto]

private def committedBeforeRemeasure (generation : Nat) : List (RowKind × Nat) :=
  if generation = 0 then [] else countedKinds.map fun kind => (kind, REPLACED_AT + HOUR)

private def membershipCases : List String :=
  [0, 1].flatMap fun generation =>
    let (start, stop) := windowOf generation
    let captures := [start - 1, start, stop, stop + 1]
    [0, start, stop + 1].flatMap fun floor =>
      let single := countedKinds.flatMap fun kind => captures.map fun captured =>
        membershipCase ⟨generation, floor, committedBeforeRemeasure generation, [(kind, captured)]⟩
      let all := membershipCase ⟨generation, floor, committedBeforeRemeasure generation, countedKinds.flatMap fun kind => captures.map (kind, ·)⟩
      single ++ [all]

inductive Decision where
  | report | done | abort

/-- A seeded drill attempt, decided by the report's drill check (`recordedDrillFacts`) at `drill_done_at = cutoff`, or
by drill-done or drill-abort at `now = cutoff`. Rows in `before` are committed before the attempt binds, `after` before
the floor is raised to `floor`, and `late` after it. -/
private structure FactCase where
  decision : Decision
  cutoff : Nat
  before : List (RowKind × Nat)
  after : List (RowKind × Nat)
  floor : Nat
  late : List (RowKind × Nat)
  marker : Option (Bool × Nat)

private def BEGAN : Nat := CUTOVER_AT + DAY
private def MID : Nat := CUTOVER_AT + 3 * DAY
private def STOP : Nat := CUTOVER_AT + W7

private def factState (c : FactCase) : State :=
  let inserted := fun (s : State) (rows : List (RowKind × Nat)) => rows.foldl (fun s (kind, captured) => insert s kind captured) s
  let before := inserted START c.before
  let bound := inserted { before with binding := some ⟨1, before.ids.switch⟩, nextToken := 3, drillBeganAt := some BEGAN } c.after
  let late := inserted { bound with floor := max bound.floor c.floor } c.late
  let marked := { late with marker := c.marker.map fun (current, stamp) => ⟨0, if current = true then 1 else 2, stamp⟩ }
  match c.decision with
  | .report => { marked with drillDoneAt := some c.cutoff }
  | .done | .abort => { marked with now := c.cutoff }

private def factCase (c : FactCase) : String :=
  let s := factState c
  let pairs := fun (items : List (RowKind × Nat)) => jarr (items.map fun (kind, captured) => jobj [("kind", jstr (kindName kind)), ("captured", jnum captured)])
  let facts := fun (items : List Fact) => jarr (items.map (jstr ∘ factName))
  let (decision, code, missing, present) : String × Option Code × Option (List Fact) × Option (List Fact) :=
    match c.decision with
    | .report => match recordedDrill s with
      | none => ("report", none, some [], none)
      | some (code, missing) => ("report", some code, some missing, none)
    | .done => ("done", (drillDone s).2.code, some (drillDone s).2.missing, none)
    | .abort => ("abort", none, none, (drillAbort s).1.attempts.getLast?.map (·.factsPresent))
  jobj [("family", jstr "facts"),
    ("input", jobj [("decision", jstr decision), ("cutoff", jnum c.cutoff), ("before", pairs c.before), ("after", pairs c.after),
      ("floor", jnum c.floor), ("late", pairs c.late),
      ("marker", jopt (fun (current, stamp) => jobj [("current", jbool current), ("at", jnum stamp)]) c.marker)]),
    ("expected", jobj [("rows", jarr (s.rows.map rowJson)), ("code", jopt (jstr ∘ codeName) code), ("missing", jopt facts missing),
      ("factsPresent", jopt facts present)])]

private def FACT_KINDS : List RowKind := [.usage5xx, .failStep8, .breakerRows]

/-- Every fact dated at `min(cutoff, end)`, then one fact at a time moved before the start, past the cutoff, past the
end, behind the binding's fence (another token for the marker), or written after the floor was raised past the end. -/
private def factGrid (decision : Decision) (cutoff : Nat) : List FactCase :=
  let b := min cutoff STOP
  let base : FactCase := { decision, cutoff, before := [], after := FACT_KINDS.map (·, b), floor := 0, late := [], marker := some (true, b) }
  let dates := if b + 1 = STOP + 1 then [CUTOVER_AT - 1, b + 1] else [CUTOVER_AT - 1, b + 1, STOP + 1]
  let rows := FACT_KINDS.flatMap fun kind =>
    let others := base.after.filter (·.1 != kind)
    dates.map (fun date => { base with after := others ++ [(kind, date)] }) ++ [{ base with before := [(kind, b)], after := others }]
  let marker := dates.map (fun date => { base with marker := some (true, date) }) ++ [{ base with marker := some (false, b) }]
  let clamped := { base with after := base.after.filter (·.1 != .breakerRows), floor := STOP + 1, late := [(.breakerRows, b)] }
  [base] ++ rows ++ marker ++ [clamped]

private def baseOnly (decision : Decision) (cutoff : Nat) : List FactCase := (factGrid decision cutoff).take 1

private def factCases : List String :=
  (factGrid .report MID ++ factGrid .report STOP ++ baseOnly .report (STOP + HOUR) ++ baseOnly .report (CUTOVER_AT - 1) ++
    factGrid .done MID ++ factGrid .done STOP ++ baseOnly .done (STOP + HOUR) ++
    factGrid .abort MID ++ factGrid .abort STOP ++ factGrid .abort (STOP + HOUR)).map factCase

/-! ## Report-level cases (T8)

Each case seeds a dated state the way `test/cutover-window-report.test.ts` seeds its store, then runs its steps through
`reportStep`. Every report that finishes carries the model's verdict for each window row. -/

inductive DrillSeed where
  | absent | complete | missingBreaker
  /-- Every fact, but drill-done recorded an hour after the window end. -/
  | doneAfterEnd
  deriving DecidableEq

/-- A gen-1 case seeds this lifecycle's replaced window `[CUTOVER_AT, CUTOVER_AT + W7]`, replaced at `replacedAt`, after
`pre` was committed. `foreign` entries belong to another lifecycle. The floor is set after the history, then the drill
is seeded at the current start, then `writes`. -/
private structure ReportCase where
  name : String
  generation : Nat
  replacedAt : Nat
  foreign : List Entry
  pre : List (RowKind × Nat)
  floor : Nat
  drill : DrillSeed
  writes : List (RowKind × Nat)
  steps : List Template

private def inserted (s : State) (rows : List (RowKind × Nat)) : State :=
  rows.foldl (fun s (kind, captured) => insert s kind captured) s

private def withPre (c : ReportCase) : State := inserted START c.pre

private def ownEntries (c : ReportCase) : List Entry :=
  if c.generation = 0 then [] else [⟨true, 0, CUTOVER_AT, CUTOVER_AT + W7, c.replacedAt⟩]

private def entries (c : ReportCase) : List Entry := ownEntries c ++ c.foreign

private def floored (c : ReportCase) : State :=
  let pre := withPre c
  let windowed :=
    if c.generation = 0 then pre
    else { pre with history := [⟨CUTOVER_AT, CUTOVER_AT + W7, c.replacedAt, pre.ids⟩], windowEnd := c.replacedAt + W7 }
  { windowed with floor := c.floor }

private def drillFacts : DrillSeed → List RowKind
  | .absent => []
  | .complete => [.usage5xx, .failStep8, .breakerRows]
  | .missingBreaker => [.usage5xx, .failStep8]
  | .doneAfterEnd => [.usage5xx, .failStep8, .breakerRows]

private def doneAt (seed : DrillSeed) (w : Window) : Nat :=
  if seed = .doneAfterEnd then w.stop + HOUR else w.start + 3 * HOUR

/-- The drill: bound after every switch row so far, begun at start + 1 h, facts and the undo marker at start + 2 h, done
at `doneAt`. -/
private def seeded (c : ReportCase) : State :=
  let f := floored c
  let start := f.window.start
  let drilled :=
    if c.drill = .absent then f
    else
      let bound := { f with binding := some ⟨1, f.ids.switch⟩, nextToken := 2, drillBeganAt := some (start + HOUR) }
      { inserted bound ((drillFacts c.drill).map (·, start + 2 * HOUR)) with
        marker := some ⟨f.window.generation, 1, start + 2 * HOUR⟩, drillDoneAt := some (doneAt c.drill f.window) }
  { inserted drilled c.writes with now := start }

private def statusOf (v : Verdict) (c : Check) : String :=
  if c == .coverage && v.extend then "EXTEND" else if v.failing.contains c then "FAIL" else "PASS"

/-- The window rows `reportRows` prints. `AC21:dead-slots` passes because no modelled health row records a dead slot;
`injected:switches` always passes. Codex, Pi and receipt rows are fixed by the replay's environment, not the window. -/
private def verdictJson (s : State) (v : Verdict) : String :=
  jobj [("rows", jobj [("AC19:anthropic-switches", jstr (statusOf v .ac19)), ("AC21:health-log", jstr (statusOf v .ac21Health)),
      ("AC21:dead-slots", jstr "PASS"), ("AC18:relogins", jstr (statusOf v .ac18)),
      ("anthropic:automatic-switches", jstr (statusOf v .coverage)), ("drill:four-facts", jstr (statusOf v .drill)),
      ("injected:switches", jstr "PASS")]),
    ("history", jarr ((List.range s.history.length).map jnum)), ("receiptFails", jbool v.receiptFails),
    ("outcome", jstr (outcomeName v.outcome))]

/-- The verdict a report finishing at this event publishes, read in the state `reportFinish` reads it in. -/
private def finishingVerdict (es : List Entry) (s : State) : Event → Option String
  | .report hold doctorFails =>
    if !historyValid s.cutoverAt es || canHold s hold then none
    else match reportStart s doctorFails with
      | .inl _ => none
      | .inr (p, r) => if (reportFinish p r).2.code.isNone then some (verdictJson p (verdict p doctorFails)) else none
  | .resume =>
    match s.pending with
    | .report r =>
      let p := { s with pending := .none }
      if (reportFinish p r).2.code.isNone then some (verdictJson p (verdict p r.doctorFails)) else none
    | _ => none
  | _ => none

private def boundJson (s : State) : String :=
  jopt (fun b => jobj [("generation", jnum b.generation), ("end", jnum b.stop), ("outcome", jstr (outcomeName b.outcome)),
    ("windowFailing", jarr (b.windowFailing.map (jstr ∘ checkName)))]) s.bound

private def pairsJson (items : List (RowKind × Nat)) : String :=
  jarr (items.map fun (kind, captured) => jobj [("kind", jstr (kindName kind)), ("captured", jnum captured)])

private def idsJson (ids : Ids) : String :=
  jobj [("switchLog", jnum ids.switch), ("healthLog", jnum ids.health), ("reloginEvents", jnum ids.relogin)]

private def reportCase (c : ReportCase) : String :=
  let es := entries c
  let s0 := seeded c
  let f := floored c
  let (final, events, outs) := c.steps.foldl (fun (acc : State × List Event × List String) t =>
    let (s, events, outs) := acc
    let e := resolve s t
    let (s', out) := reportStep es s e
    let outJson := jopt (fun (o : Out) => jobj [("exit", jnum o.exit), ("code", jopt (jstr ∘ codeName) o.code),
      ("receipt", jbool s'.receipt), ("verdict", (finishingVerdict es s e).getD "null")]) out
    (s', events ++ [e], outs ++ [outJson])) (s0, [], [])
  let valid := historyValid CUTOVER_AT es
  let w := final.window
  let entryJson := fun (e : Entry) => jobj [("own", jbool e.own), ("generation", jnum e.generation), ("start", jnum e.start),
    ("end", jnum e.stop), ("replacedAt", jnum e.replacedAt), ("lastRowIds", idsJson (if e.own then (withPre c).ids else Ids.zero))]
  let drill := if c.drill = .absent then "null"
    else jobj [("afterSwitchId", jnum f.ids.switch), ("beganAt", jnum (f.window.start + HOUR)),
      ("factsAt", jnum (f.window.start + 2 * HOUR)), ("facts", jarr ((drillFacts c.drill).map (jstr ∘ kindName))),
      ("markerAt", jnum (f.window.start + 2 * HOUR)), ("doneAt", jnum (doneAt c.drill f.window))]
  jobj [("family", jstr "report"), ("name", jstr c.name),
    ("input", jobj [("history", jarr (es.map entryJson)), ("windowEnd", jnum f.windowEnd), ("pre", pairsJson c.pre),
      ("floor", jnum c.floor), ("drill", drill), ("writes", pairsJson c.writes), ("now", jnum s0.now),
      ("events", jarr (events.map eventJson))]),
    ("expected", jobj [("outs", jarr outs),
      ("final", jobj [("window", if valid then jobj [("generation", jnum w.generation), ("start", jnum w.start),
          ("end", jnum w.stop), ("extendedAt", jopt jnum final.extendedAt)] else "null"),
        ("floor", jnum final.floor), ("receipt", jbool final.receipt), ("bound", boundJson final),
        ("rows", jarr (final.rows.map rowJson))])])]

private def E0 : Nat := CUTOVER_AT + W7
private def MINUTE : Nat := 60000

private def dated (name : String) (generation : Nat) (steps : List Template) : ReportCase :=
  { name := name, generation := generation, replacedAt := REPLACED_AT, foreign := [], pre := [], floor := if generation = 0 then 0 else REPLACED_AT,
    drill := .complete, writes := [], steps }

/-- `autos` automatic switches and one health row at start + 4 h. -/
private def good (start autos : Nat) : List (RowKind × Nat) :=
  List.replicate autos (.auto, start + 4 * HOUR) ++ [(.health, start + 4 * HOUR)]

private def ended : List Template := [.toEnd 1, report]

private def reportScenarios : List ReportCase := [
  { dated "a passing window" 0 ended with writes := good CUTOVER_AT COVERAGE_MIN },
  { dated "P8 a late relogin and a late failed switch after a PASS: the rerun still passes" 0
      (ended ++ [.late .relogin 1, .late .bad 0, adv HOUR, report]) with writes := good CUTOVER_AT COVERAGE_MIN },
  { dated "coverage short: EXTEND, then PASS in the extension" 0 (ended ++ [.row .auto, .toEnd 1, report]) with
      writes := good CUTOVER_AT (COVERAGE_MIN - 1) },
  { dated "coverage short after the extension: FAIL extended-once" 0 (ended ++ [.toEnd 1, report]) with
      writes := good CUTOVER_AT (COVERAGE_MIN - 1) },
  { dated "a receipt-only FAIL" 0 [.toEnd 1, e (.report false true)] with writes := good CUTOVER_AT COVERAGE_MIN },
  { dated "T3 a late injected breaker row never supplies the drill fact on a rerun" 0
      (ended ++ [.late .breakerRows 0, adv HOUR, report]) with drill := .missingBreaker, writes := good CUTOVER_AT COVERAGE_MIN },
  { dated "T3 a drill fact dated after drill-done, inside the window, does not count" 0 ended with
      drill := .missingBreaker, writes := (.breakerRows, CUTOVER_AT + 4 * HOUR) :: good CUTOVER_AT COVERAGE_MIN },
  { dated "a drill done after the window end is not recorded" 0 ended with
      drill := .doneAfterEnd, writes := good CUTOVER_AT COVERAGE_MIN },
  { dated "T4d a remeasure fences a health row committed before it but dated after it (clock stepped back)" 0
      (ended ++ [.ahead .health MINUTE, remeasure, .toEnd 1, report]) with
      writes := (.relogin, CUTOVER_AT + HOUR) :: good CUTOVER_AT COVERAGE_MIN },
  { dated "T4b replacedAt equal to the replaced end is refused" 1 ended with
      replacedAt := E0, pre := [(.relogin, E0)], floor := E0, writes := good E0 COVERAGE_MIN },
  { dated "T4b another lifecycle's invalid entry is refused" 0 ended with
      foreign := [⟨false, 0, CUTOVER_AT, CUTOVER_AT + 9 * DAY, CUTOVER_AT + 10 * DAY⟩], writes := good CUTOVER_AT COVERAGE_MIN },
  { dated "T4d an automatic switch committed at the remeasure's instant does not count" 1 ended with
      pre := [(.auto, REPLACED_AT)], writes := good REPLACED_AT (COVERAGE_MIN - 1) },
  { dated "T4d a health row committed before the remeasure but dated after it (clock stepped back)" 1 ended with
      pre := [(.health, REPLACED_AT + MINUTE)], writes := List.replicate COVERAGE_MIN (.auto, REPLACED_AT + 4 * HOUR) },
  { dated "T4b a relogin dated before generation 1's start does not count" 1 ended with
      floor := 0, writes := (.relogin, REPLACED_AT - 1) :: good REPLACED_AT COVERAGE_MIN },
  { dated "P6 an extension during the report's doctor: the stale finalize writes nothing" 0
      [.toEnd 1, e (.report true false), report, resume] with writes := good CUTOVER_AT (COVERAGE_MIN - 1) },
  { dated "P6 a remeasure during the report's doctor: the stale finalize writes nothing" 0
      (ended ++ [adv HOUR, e (.report true false), remeasure, resume]) with
      writes := (.relogin, CUTOVER_AT + HOUR) :: good CUTOVER_AT COVERAGE_MIN }
]

/-- Every `membership` case, run as a report over a complete drill, which the floor may push past the end. -/
private def membershipReports : List ReportCase :=
  [0, 1].flatMap fun generation =>
    let (start, stop) := windowOf generation
    let captures := [("start-1", start - 1), ("start", start), ("end", stop), ("end+1", stop + 1)]
    [("0", 0), ("start", start), ("end+1", stop + 1)].flatMap fun (floorName, floor) =>
      let one := fun (label : String) (writes : List (RowKind × Nat)) =>
        { dated s!"dated: generation {generation}, floor at {floorName}, {label}" generation ended with
            pre := committedBeforeRemeasure generation, floor := floor, drill := .complete, writes := writes }
      (countedKinds.flatMap fun kind => captures.map fun (label, captured) => one s!"{kindName kind} at {label}" [(kind, captured)]) ++
        [one "every kind at every date" (countedKinds.flatMap fun kind => captures.map fun (_, captured) => (kind, captured))]

private def reportCases : List String := (reportScenarios ++ membershipReports).map reportCase

private def cases : List String := traceCases ++ membershipCases ++ factCases ++ reportCases

private def fixture : String := "[\n" ++ String.intercalate ",\n" cases ++ "\n]\n"

def main (args : List String) : IO UInt32 := do
  let output := args.getD 0 "../../test/fixtures/cutover-window-model-cases.json"
  IO.FS.writeFile output fixture
  IO.println s!"generated {cases.length} fixed cases ({traceCases.length} traces, {membershipCases.length} membership, {factCases.length} drill facts, {reportCases.length} report)"
  return 0

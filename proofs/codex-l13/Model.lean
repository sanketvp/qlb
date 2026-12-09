namespace CodexL13

def maxGapMs : Nat := 10000
def settleMs : Nat := 60000
/-- `--begin` admits A's token only while it expires 10 to 45 minutes from now. -/
def beginMinMs : Nat := 600000
def beginMaxMs : Nat := 2700000

inductive Verdict where
  | confirmed | late | reverted | other
  deriving Repr, DecidableEq

inductive RowOutcome where
  | ok | revertedByCodex | other
  deriving Repr, DecidableEq

/-- One Codex `switch_log` row recorded since `beginAt`, with its watch verdict. -/
structure Row where
  id : Nat
  ts : Nat
  publishedAt : Option Nat
  committedAt : Option Nat
  manual : Bool
  outcome : RowOutcome
  src : Option Nat
  dst : Nat
  publishedFp : Option Nat
  verdict : Option Verdict
  /-- The landed grant is a Codex rewrite QLB adopted, not the one it journaled (CX3). -/
  adoptedExternal : Bool := false
  deriving Repr, DecidableEq

/-- One watcher sample: both stamps, whether the read was stable, the identity read. -/
structure Sample where
  readStart : Nat
  readEnd : Nat
  valid : Bool
  identity : Option Nat
  deriving Repr, DecidableEq

inductive StopRule where
  | forcedRelogin | halfFinishedSwitch | unconfirmedSwitch | unexplainedRefusal | unrecognizedRow | recordedStop
  deriving Repr, DecidableEq

/-- Pi's Codex grant against A's and B's lineage chains; `unknown` is an unreadable Pi file. -/
inductive Pi where
  | separate | shares | unknown
  deriving Repr, DecidableEq

/--
A trusted, redacted observation of one Codex session's own refresh decision: the
session by its start time, the grant it concerns, and whether it sent a native
refresh POST or refused to.
-/
structure Observation where
  sessionStart : Nat
  grantFp : Nat
  sent : Bool
  at_ : Nat
  deriving Repr, DecidableEq

/-- Whether the A session is the Codex binary under test, using the auth store QLB watches. -/
inductive Binding where
  | bound | foreign | unknown
  deriving Repr, DecidableEq

structure Evidence where
  /-- A Codex switch journal or recovery fence exists. -/
  switchInFlight : Bool
  rows : List Row
  /-- The earliest stop finding since `beginAt`. -/
  stop : Option StopRule
  samples : List Sample
  /-- The `ts` of every `lineage_log` row for A since `beginAt`. -/
  aLineage : List Nat
  pi : Pi
  /-- Every observation of a session's refresh decision since `beginAt`. -/
  session : List Observation
  /-- The session log read is complete for every time before this one. -/
  sessionCoveredTo : Nat
  deriving Repr, DecidableEq

/--
What the transport did with one admitted send. `sendCodexRefresh` throws `CodexRefreshNotSent` only
when the socket never connected; a response is `reached`, with its HTTP status; any other throw may
have sent the request (consume keeps the spend held), so it is `unknown`.
-/
inductive Transport where
  | notSent
  | reached (status : Nat)
  | unknown
  deriving Repr, DecidableEq

inductive Phase where
  | begun
  | marked (messageAt : Nat)
  /-- The send check admitted the attempt's one C9 POST at `sentAt`; `outcome` is its transport outcome, once recorded. -/
  | sent (messageAt sentAt : Nat) (outcome : Option Transport)
  | refreshed (messageAt sentAt refreshAt : Nat) (successorFp : Option Nat)
  deriving Repr, DecidableEq

structure Attempt where
  id : Nat
  phase : Phase
  beginAt : Nat
  aSlot : Nat
  aLineageFp : Nat
  aGrantAt : Nat
  aJwtExp : Nat
  aSessionStart : Option Nat
  aSessionBinding : Binding
  deriving Repr, DecidableEq

inductive Finding where
  | revertedByCodex | identityLeftB | sessionSentRefresh | forcedRefreshRefused
  deriving Repr, DecidableEq

inductive DeadReason where
  | reused | invalidated | invalidGrant | http401 | expired | noRefreshToken | unknown
  deriving Repr, DecidableEq

inductive Gap where
  | intervalBroken | verdictNotQuiet | stopEvidence (rule : StopRule) | orderViolated | aSessionStale
  | aSessionUnbound | sessionRefusalUnobserved
  | aRotatedBeforeSwitch | forcedRefreshNotRotated | publishedAdoptedExternal | publishedNotSuccessor | identityUnexpected
  | watcherGap | piSharesGrant
  | forcedRefreshDead (reason : DeadReason) | aSpendHeld | aLineageChanged | successorNotPersisted
  | aSlotRemoved | aSlotMalformed | aSlotSplit
  | aSessionGone
  deriving Repr, DecidableEq

inductive NotReady where
  | switchInFlight | forcedRefreshMissing | manualRowsMissing | watchOpen | piUnreadable
  | activeSlot | transient | busy | stopLatched | notMarked | messageTooRecent | bNotLive | c9Unavailable
  | sessionLogBehind
  deriving Repr, DecidableEq

/-- A process that may hold Codex credentials, with the accounts it may hold. -/
structure Session where
  pid : Nat
  holders : List Nat
  startedAt : Option Nat
  binding : Binding
  deriving Repr, DecidableEq

/-- What `--begin` reads under the switch and auth locks; A is `activeLogin`. -/
structure Snapshot where
  now : Nat
  flagEnabled : Bool
  stopLatched : Bool
  liveIdentity : Option Nat
  activeLogin : Option Nat
  liveFp : Option Nat
  aSlotFp : Option Nat
  watchOpen : Bool
  fenceSet : Bool
  aJwtExp : Nat
  aGrantAt : Nat
  aSpendHeld : Bool
  sessions : List Session
  pi : Pi
  deriving Repr, DecidableEq

inductive BeginRefusal where
  | flagOff | stopLatched | aNotLive | aNotAdopted | watchOpen | fenceSet | aWindow | aSpendHeld | noASession
  | aSessionsMany (pids : List Nat) | aSessionStale | aSessionUnbound | piSharesA | piUnreadable
  deriving Repr, DecidableEq

def BeginRefusal.isGate : BeginRefusal → Bool
  | .flagOff => true
  | .stopLatched => true
  | _ => false

/-- Why the send check refused the C9 POST, in check order. -/
inductive C9Refusal where
  | attemptChanged | notMarked | messageTooRecent | switchInFlight | manualRowMissing | intervalEnded | bNotLive
  | lineageChanged
  deriving Repr, DecidableEq

inductive Refusal where
  | begin (reason : BeginRefusal)
  | alreadyVerified | findingRecorded | c9InProgress
  | alreadyMarked | beforeExp
  | notMarked | alreadySent | messageTooRecent | manualRowMissing | bNotLive
  | c9 (reason : C9Refusal)
  /-- The attempt's one POST may have reached the provider and did not refresh A: only `--begin --restart` goes on. -/
  | restartRequired
  /-- A transport outcome for an attempt with no admitted send awaiting one. -/
  | noPendingSend
  deriving Repr, DecidableEq

inductive OkCode where
  | begun | marked | proceed | posted | released | outcomeRecorded | recorded | refreshed | verified
  deriving Repr, DecidableEq

inductive Outcome where
  | ok (code : OkCode)
  | finding (code : Finding)
  | gap (code : Gap)
  | notReady (code : NotReady)
  | refused (code : Refusal)
  | inert
  /-- `held` or `codex-won-inactive` under `allowHeld`: the shipped function throws. -/
  | unreachable
  deriving Repr, DecidableEq

def pickFirst (key : Row → Option Nat) : List Row → Option (Row × Nat)
  | [] => none
  | r :: rest =>
    match key r, pickFirst key rest with
    | none, best => best
    | some k, none => some (r, k)
    | some k, some (b, kb) => if k < kb ∨ (k = kb ∧ r.id ≤ b.id) then some (r, k) else some (b, kb)

/-- rowAB's key: a manual `ok` switch from A to another slot, committed at or after `beginAt`. -/
def abKey (a : Attempt) (r : Row) : Option Nat :=
  if r.manual = true ∧ r.outcome = .ok ∧ r.src = some a.aSlot ∧ r.dst ≠ a.aSlot then
    match r.committedAt with
    | some c => if a.beginAt ≤ c then some c else none
    | none => none
  else none

/-- rowBA's key: a row after rowAB that published at or after rowAB's commit, by its publish time. -/
def baKey (ab : Row) (lo : Nat) (r : Row) : Option Nat :=
  if ab.id < r.id then
    match r.publishedAt with
    | some p => if lo < p then some p else none
    | none => none
  else none

def selectAB (a : Attempt) (rows : List Row) : Option (Row × Nat) := pickFirst (abKey a) rows

def selectBA (ab : Row) (lo : Nat) (rows : List Row) : Option (Row × Nat) := pickFirst (baKey ab lo) rows

/-- A sample counts only when every byte it read was in `auth.json` inside `[lo, hi)`. -/
def inside (s : Sample) (lo hi : Nat) : Bool := decide (lo ≤ s.readStart) && decide (s.readEnd < hi)

def coveragePoints (samples : List Sample) (lo hi : Nat) : List Nat :=
  lo :: (samples.filter (fun s => s.valid && inside s lo hi)).map (·.readStart)

/-- No gap over `maxGapMs` from `lo`, through each valid inside sample's start, to `hi`. -/
def covered (samples : List Sample) (lo hi : Nat) : Bool :=
  let pts := coveragePoints samples lo hi
  pts.all fun p => !decide (p + maxGapMs < hi) || pts.any fun q => decide (p < q) && decide (q ≤ p + maxGapMs)

inductive Findings where
  | inFlight
  | clear
  | found (code : Finding)
  deriving Repr, DecidableEq

def intervalEnd (ab : Row) (lo : Nat) (rows : List Row) (now : Nat) : Nat :=
  match selectBA ab lo rows with
  | some (_, hi) => hi
  | none => now

/-- Models `l13Findings`: not evaluated while a switch is in flight. -/
def findings (a : Attempt) (ev : Evidence) (now : Nat) : Findings :=
  if ev.switchInFlight then .inFlight
  else match selectAB a ev.rows with
    | none => .clear
    | some (ab, lo) =>
      let hi := intervalEnd ab lo ev.rows now
      if ab.verdict = some .reverted then .found .revertedByCodex
      else if ev.rows.any (fun r => decide (r.outcome = .revertedByCodex) && decide (lo ≤ r.ts) && decide (r.ts < hi)) then
        .found .revertedByCodex
      else if ev.samples.any (fun s => s.valid && inside s lo hi && decide (s.identity = some a.aSlot)) then
        .found .identityLeftB
      else if ev.session.any (fun o => o.sent && decide (some o.sessionStart = a.aSessionStart) && decide (o.grantFp = a.aLineageFp)
          && decide (lo ≤ o.at_)
          && decide (o.at_ < hi)) then .found .sessionSentRefresh
      else .clear

def watchOpen (r : Row) : Bool := decide (r.outcome = .ok) && r.committedAt.isSome && decide (r.verdict = none)

def quiet : Option Verdict → Bool
  | some .confirmed => true
  | some .late => true
  | _ => false

def sessionFresh (a : Attempt) : Bool :=
  match a.aSessionStart with
  | some start => decide (a.aGrantAt < start)
  | none => false

def sessionRefused (a : Attempt) (obs : List Observation) (sentAt : Nat) : Bool :=
  obs.any fun o => !o.sent && decide (some o.sessionStart = a.aSessionStart) && decide (o.grantFp = a.aLineageFp)
    && decide (a.aJwtExp < o.at_) && decide (o.at_ < sentAt)

def manualOkBackToA (a : Attempt) (ab ba : Row) : Bool :=
  ba.manual && decide (ba.outcome = .ok) && decide (ba.src = some ab.dst) && decide (ba.dst = a.aSlot)

def receiptGaps (a : Attempt) (ev : Evidence) (ab : Row) (lo : Nat) (ba : Row) (hi : Nat)
    (messageAt sentAt refreshAt : Nat) (successor : Option Nat) : Outcome :=
  if !manualOkBackToA a ab ba then .gap .intervalBroken
  else if !(quiet ab.verdict && quiet ba.verdict) then .gap .verdictNotQuiet
  else match ev.stop with
  | some rule => .gap (.stopEvidence rule)
  | none =>
  if !(decide (lo < a.aJwtExp) && decide (a.aJwtExp < messageAt) && decide (messageAt + settleMs ≤ sentAt)
      && decide (sentAt ≤ refreshAt) && decide (refreshAt < hi)) then .gap .orderViolated
  else if !sessionFresh a then .gap .aSessionStale
  else if a.aSessionBinding ≠ .bound then .gap .aSessionUnbound
  else if !sessionRefused a ev.session sentAt then .gap .sessionRefusalUnobserved
  else if ev.aLineage.any (fun t => decide (a.beginAt ≤ t) && decide (t ≤ lo)) then .gap .aRotatedBeforeSwitch
  else match successor with
  | none => .gap .forcedRefreshNotRotated
  | some succ =>
  if succ = a.aLineageFp then .gap .forcedRefreshNotRotated
  else if ba.adoptedExternal then .gap .publishedAdoptedExternal
  else if ba.publishedFp ≠ some succ then .gap .publishedNotSuccessor
  else if ev.samples.any (fun s => s.valid && inside s lo hi && decide (s.identity ≠ some a.aSlot)
      && decide (s.identity ≠ some ab.dst)) then .gap .identityUnexpected
  else if !covered ev.samples lo hi then .gap .watcherGap
  else if ev.pi = .shares then .gap .piSharesGrant
  else .ok .verified

/-- Models `decideL13Receipt`: in flight, then findings, then not-ready, then proof-gaps. -/
def decideReceipt (attempt : Option Attempt) (ev : Evidence) (now : Nat) : Outcome :=
  match attempt with
  | none => .inert
  | some a =>
  match findings a ev now with
  | .inFlight => .notReady .switchInFlight
  | .found code => .finding code
  | .clear =>
  match a.phase with
  | .begun => .notReady .forcedRefreshMissing
  | .marked _ => .notReady .forcedRefreshMissing
  | .sent _ _ _ => .notReady .forcedRefreshMissing
  | .refreshed messageAt sentAt refreshAt successor =>
  match selectAB a ev.rows with
  | none => .notReady .manualRowsMissing
  | some (ab, lo) =>
  match selectBA ab lo ev.rows with
  | none => .notReady .manualRowsMissing
  | some (ba, hi) =>
  if watchOpen ab || watchOpen ba then .notReady .watchOpen
  else if ev.pi = .unknown then .notReady .piUnreadable
  else if ev.sessionCoveredTo < hi then .notReady .sessionLogBehind
  else receiptGaps a ev ab lo ba hi messageAt sentAt refreshAt successor

inductive Consume where
  | refreshed (recorded : Bool) (successor : Option Nat)
  | dead (reason : DeadReason)
  /-- `none` is a refusal without a recognised reason. -/
  | c9Unavailable (reason : Option C9Refusal)
  | fresh | superseded | stashed | stashedLockLost | successorUnpersisted
  | slotRemoved | slotMalformed | slotSplit | spendHeld
  | activeSlot | transient | busy | switchInFlight | stopLatched
  | held | codexWonInactive
  deriving Repr, DecidableEq

def isReuse : DeadReason → Bool
  | .reused => true
  | .invalidated => true
  | _ => false

/-- Models `classifyForcedRefresh`, total over the consume statuses. -/
def classify (result : Consume) (aLineageFp : Nat) : Outcome :=
  match result with
  | .refreshed false _ => .inert
  | .refreshed true none => .gap .forcedRefreshNotRotated
  | .refreshed true (some succ) => if succ = aLineageFp then .gap .forcedRefreshNotRotated else .ok .refreshed
  | .dead reason => if isReuse reason then .finding .forcedRefreshRefused else .gap (.forcedRefreshDead reason)
  | .c9Unavailable (some .attemptChanged) => .inert
  | .c9Unavailable (some .notMarked) => .notReady .notMarked
  | .c9Unavailable (some .messageTooRecent) => .notReady .messageTooRecent
  | .c9Unavailable (some .switchInFlight) => .notReady .switchInFlight
  | .c9Unavailable (some .manualRowMissing) => .notReady .manualRowsMissing
  | .c9Unavailable (some .intervalEnded) => .gap .intervalBroken
  | .c9Unavailable (some .bNotLive) => .notReady .bNotLive
  | .c9Unavailable (some .lineageChanged) => .gap .aLineageChanged
  | .c9Unavailable none => .notReady .c9Unavailable
  | .fresh => .gap .aLineageChanged
  | .superseded => .gap .aLineageChanged
  | .stashed => .gap .successorNotPersisted
  | .stashedLockLost => .gap .successorNotPersisted
  | .successorUnpersisted => .gap .successorNotPersisted
  | .slotRemoved => .gap .aSlotRemoved
  | .slotMalformed => .gap .aSlotMalformed
  | .slotSplit => .gap .aSlotSplit
  | .spendHeld => .gap .aSpendHeld
  | .activeSlot => .notReady .activeSlot
  | .transient => .notReady .transient
  | .busy => .notReady .busy
  | .switchInFlight => .notReady .switchInFlight
  | .stopLatched => .notReady .stopLatched
  | .held => .unreachable
  | .codexWonInactive => .unreachable

/-- The facts the send check reads under the consume and switch locks. -/
structure SendFacts where
  now : Nat
  expectedFp : Nat
  freshFp : Nat
  activeLogin : Option Nat
  liveIdentity : Option Nat
  ev : Evidence
  deriving Repr, DecidableEq

/--
Models `c9SendAdmitted`; `none` admits the POST. Under the locks: the open,
marked attempt; no switch journal or fence at all; rowAB exists and no
QLB publish followed it, so the B interval is still open; the live file and
`active_login` are both B; and A's slot still holds the expected predecessor.
-/
def admission (attempt : Option Attempt) (id : Nat) (f : SendFacts) : Option C9Refusal :=
  match attempt with
  | none => some .attemptChanged
  | some a =>
    if a.id ≠ id then some .attemptChanged
    else match a.phase with
      | .marked messageAt =>
        if f.now < messageAt + settleMs then some .messageTooRecent
        else if f.ev.switchInFlight then some .switchInFlight
        else match selectAB a f.ev.rows with
          | none => some .manualRowMissing
          | some (ab, lo) =>
            if (selectBA ab lo f.ev.rows).isSome then some .intervalEnded
            else if f.liveIdentity ≠ some ab.dst ∨ f.activeLogin ≠ some ab.dst then some .bNotLive
            else if f.freshFp ≠ f.expectedFp ∨ f.expectedFp ≠ a.aLineageFp then some .lineageChanged
            else none
      | _ => some .notMarked

inductive Close where
  | verified (id at_ : Nat)
  | finding (id : Nat) (code : Finding) (at_ : Nat)
  | gap (id : Nat) (code : Gap) (at_ : Nat)
  | restarted (id at_ : Nat)
  deriving Repr, DecidableEq

structure State where
  /-- The open attempt; a closed attempt's keys are inert, so they are not kept. -/
  attempt : Option Attempt
  closes : List Close
  finding : Option (Finding × Nat)
  verifiedAt : Option Nat
  deriving Repr, DecidableEq

def initial : State := { attempt := none, closes := [], finding := none, verifiedAt := none }

def insertNat (x : Nat) : List Nat → List Nat
  | [] => [x]
  | y :: ys => if x ≤ y then x :: y :: ys else y :: insertNat x ys

def sortNat : List Nat → List Nat
  | [] => []
  | x :: xs => insertNat x (sortNat xs)

def holdsOnly (a : Nat) (p : Session) : Bool := p.holders.all (· == a)

def holding (a : Nat) (sessions : List Session) : List Session := sessions.filter (·.holders.contains a)

def startedAfter (p : Session) (t : Nat) : Bool :=
  match p.startedAt with
  | some start => decide (t < start)
  | none => false

/-- Models `beginRefusal`: the first `--begin` refusal, or `none`. -/
def beginRefusal (snap : Snapshot) : Option BeginRefusal :=
  if !snap.flagEnabled then some .flagOff
  else if snap.stopLatched then some .stopLatched
  else match snap.activeLogin with
  | none => some .aNotLive
  | some a =>
  if snap.liveIdentity ≠ some a then some .aNotLive
  else if snap.liveFp = none ∨ snap.liveFp ≠ snap.aSlotFp then some .aNotAdopted
  else if snap.watchOpen then some .watchOpen
  else if snap.fenceSet then some .fenceSet
  else if !(decide (snap.now + beginMinMs ≤ snap.aJwtExp) && decide (snap.aJwtExp ≤ snap.now + beginMaxMs)) then some .aWindow
  else if snap.aSpendHeld then some .aSpendHeld
  else match (holding a snap.sessions).filter (holdsOnly a) with
  | [] => some .noASession
  | [p] =>
    let others := (holding a snap.sessions).filter (fun q => !holdsOnly a q)
    if others ≠ [] then some (.aSessionsMany (sortNat (others.map (·.pid))))
    else if !startedAfter p snap.aGrantAt then some .aSessionStale
    else if p.binding ≠ .bound then some .aSessionUnbound
    else if snap.pi = .shares then some .piSharesA
    else if snap.pi = .unknown then some .piUnreadable
    else none
  | _ => some (.aSessionsMany (sortNat ((holding a snap.sessions).map (·.pid))))

/-- The attempt an admitted `--begin` opens; `beginAt` is the snapshot's now. -/
def Snapshot.attempt (snap : Snapshot) (id : Nat) : Attempt :=
  let a := snap.activeLogin.getD 0
  let session := ((holding a snap.sessions).filter (holdsOnly a)).head?
  { id := id, phase := .begun, beginAt := snap.now, aSlot := a, aLineageFp := snap.aSlotFp.getD 0,
    aGrantAt := snap.aGrantAt, aJwtExp := snap.aJwtExp, aSessionStart := session.bind (·.startedAt),
    aSessionBinding := (session.map (·.binding)).getD .unknown }

inductive Event where
  | begin (id : Nat) (restart : Bool) (snap : Snapshot) (ev : Evidence)
  | mark (id now : Nat) (sessionGone : Bool) (ev : Evidence)
  | preSwitch (id now : Nat) (bLive : Bool) (ev : Evidence)
  /-- The send check under the locks; an admitted send moves the attempt to `sent` before its POST. -/
  | send (id : Nat) (facts : SendFacts)
  /--
  The transport outcome of the attempt's admitted send, accepted once and only while that send has
  none. `notSent` moves `sent` back to `marked` in the transaction that releases the spend hold; any
  other outcome keeps the attempt `sent`.
  -/
  | transport (id : Nat) (outcome : Transport)
  /-- The consume path's persist transaction: writes the receipt keys of a `sent` attempt (the slot write is not modelled). -/
  | persist (id successorFp now : Nat)
  | forced (id now : Nat) (result : Consume) (ev : Evidence)
  | complete (id now : Nat) (ev : Evidence)
  deriving Repr, DecidableEq

structure Result where
  state : State
  outcome : Outcome
  posts : Nat
  deriving Repr, DecidableEq

def unchanged (s : State) (o : Outcome) : Result := { state := s, outcome := o, posts := 0 }

def changed (s : State) (code : OkCode) : Result := { state := s, outcome := .ok code, posts := 0 }

def openWith (s : State) (id : Nat) : Option Attempt :=
  match s.attempt with
  | some a => if a.id = id then some a else none
  | none => none

/-- A forced-refresh answer ends the transport: a send with no recorded outcome is `unknown` from then on. -/
def Attempt.settle (a : Attempt) : Attempt :=
  match a.phase with
  | .sent messageAt sentAt none => { a with phase := .sent messageAt sentAt (some .unknown) }
  | _ => a

/-- `Attempt.settle` on the open attempt `id`, if there is one. -/
def State.settle (s : State) (id : Nat) : State :=
  match openWith s id with
  | some a => { s with attempt := some a.settle }
  | none => s

def closeWith (s : State) (c : Close) : State := { s with attempt := none, closes := s.closes ++ [c] }

def closeFinding (s : State) (a : Attempt) (code : Finding) (now : Nat) : Result :=
  let keep := match s.finding with
    | some first => some first
    | none => some (code, now)
  { state := { closeWith s (.finding a.id code now) with finding := keep }, outcome := .finding code, posts := 0 }

def closeGap (s : State) (a : Attempt) (code : Gap) (now : Nat) : Result :=
  { state := closeWith s (.gap a.id code now), outcome := .gap code, posts := 0 }

def start (s : State) (a : Attempt) : State := { s with attempt := some a }

def Attempt.sendAt (a : Attempt) (now : Nat) : Attempt :=
  match a.phase with
  | .marked messageAt => { a with phase := .sent messageAt now none }
  | _ => a

def afterFindings (s : State) (a : Attempt) (ev : Evidence) (now : Nat) (next : Unit → Result) : Result :=
  match findings a ev now with
  | .inFlight => unchanged s (.notReady .switchInFlight)
  | .found code => closeFinding s a code now
  | .clear => next ()

def beginStep (s : State) (id : Nat) (restart : Bool) (snap : Snapshot) (ev : Evidence) : Result :=
  let refusal := beginRefusal snap
  let snapshot : Unit → Result := fun _ => match refusal with
    | some reason => unchanged s (.refused (.begin reason))
    | none => changed (start (match s.attempt with
        | some a => closeWith s (.restarted a.id snap.now)
        | none => s) (snap.attempt id)) .begun
  if (refusal.map BeginRefusal.isGate).getD false then unchanged s (.refused (.begin (refusal.getD .flagOff)))
  else if s.verifiedAt.isSome then unchanged s (.refused .alreadyVerified)
  else if s.finding.isSome then unchanged s (.refused .findingRecorded)
  else match s.attempt with
    | none => snapshot ()
    | some a =>
      if !restart then unchanged s (.refused .c9InProgress)
      else afterFindings s a ev snap.now snapshot

/-- Models `l13Step`: one command's decision and the state it leaves. -/
def step (s : State) : Event → Result
  | .begin id restart snap ev => beginStep s id restart snap ev
  | .mark id now sessionGone ev =>
    match openWith s id with
    | none => unchanged s .inert
    | some a =>
      match a.phase with
      | .begun =>
        if sessionGone then afterFindings s a ev now fun _ => closeGap s a .aSessionGone now
        else if now ≤ a.aJwtExp then unchanged s (.refused .beforeExp)
        else changed { s with attempt := some { a with phase := .marked now } } .marked
      | _ => unchanged s (.refused .alreadyMarked)
  | .preSwitch id now bLive ev =>
    match openWith s id with
    | none => unchanged s .inert
    | some a =>
      afterFindings s a ev now fun _ =>
        match a.phase with
        | .marked messageAt =>
          if now < messageAt + settleMs then unchanged s (.refused .messageTooRecent)
          else if (selectAB a ev.rows).isNone then unchanged s (.refused .manualRowMissing)
          else if !bLive then unchanged s (.refused .bNotLive)
          else unchanged s (.ok .proceed)
        | .sent _ _ _ => unchanged s (.refused .alreadySent)
        | _ => unchanged s (.refused .notMarked)
  | .send id facts =>
    match admission s.attempt id facts with
    | none => { state := { s with attempt := s.attempt.map (·.sendAt facts.now) }, outcome := .ok .posted, posts := 1 }
    | some reason => unchanged s (.refused (.c9 reason))
  | .transport id outcome =>
    match openWith s id with
    | none => unchanged s .inert
    | some a =>
      match a.phase, outcome with
      | .sent messageAt _ none, .notSent => changed { s with attempt := some { a with phase := .marked messageAt } } .released
      | .sent messageAt sentAt none, _ =>
        changed { s with attempt := some { a with phase := .sent messageAt sentAt (some outcome) } } .outcomeRecorded
      | _, _ => unchanged s (.refused .noPendingSend)
  | .persist id successorFp now =>
    match openWith s id with
    | none => unchanged s .inert
    | some a =>
      match a.phase with
      | .sent messageAt sentAt _ =>
        changed { s with attempt := some { a with phase := .refreshed messageAt sentAt now (some successorFp) } } .recorded
      | _ => unchanged s .inert
  | .forced id now result ev =>
    let s := s.settle id
    match openWith s id with
    | none => unchanged s .inert
    | some a =>
      match classify result a.aLineageFp with
      | .finding code =>
        match a.phase with
        | .sent _ _ _ => closeFinding s a code now
        | _ => unchanged s .inert
      | .gap code => afterFindings s a ev now fun _ => closeGap s a code now
      | .ok code => afterFindings s a ev now fun _ => unchanged s (.ok code)
      | .notReady code => afterFindings s a ev now fun _ =>
        match a.phase with
        | .sent _ _ _ => unchanged s (.refused .restartRequired)
        | _ => unchanged s (.notReady code)
      | other => unchanged s other
  | .complete id now ev =>
    match openWith s id with
    | none => unchanged s .inert
    | some a =>
      match decideReceipt (some a) ev now with
      | .ok _ =>
        let keep := match s.verifiedAt with
          | some first => some first
          | none => some now
        changed { closeWith s (.verified a.id now) with verifiedAt := keep } .verified
      | .finding code => closeFinding s a code now
      | .gap code => closeGap s a code now
      | other => unchanged s other

def run (s : State) (events : List Event) : State := (events.foldl (fun r e => step r e |>.state) s)

end CodexL13

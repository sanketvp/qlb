import Model

namespace LinuxGreenfield

/-! ## GF1, the entry rule -/

theorem contentRefusal_none (t : Trace) : contentRefusal t = none ↔ t = .absent := by
  cases t <;> simp [contentRefusal]

theorem passRefusal_none (p : Pass) : passRefusal p = none ↔ p = Pass.clean := by
  obtain ⟨c, e⟩ := p
  cases c <;> cases e <;> simp [passRefusal, contentRefusal, Pass.clean]

theorem secondPassDecision_commit (s : Option Pass) (t : Option Trace) :
    secondPassDecision s t = .commit ↔ s = some Pass.clean ∧ t = some .absent := by
  cases s with
  | none => simp [secondPassDecision]
  | some p =>
    cases hp : passRefusal p with
    | some r =>
      have : p ≠ Pass.clean := fun h => by simp [h, passRefusal, contentRefusal, Pass.clean] at hp
      simp [secondPassDecision, hp, this]
    | none =>
      have := (passRefusal_none p).mp hp
      subst this
      cases t with
      | none => simp [secondPassDecision, hp]
      | some t => cases t <;> simp [secondPassDecision, hp, contentRefusal]

theorem passesDecision_commit (ps : List Pass) (k : KeyRead) (t : Option Trace) :
    passesDecision ps k t = .commit ↔ (∃ rest, ps = Pass.clean :: Pass.clean :: rest) ∧ k = .usable ∧ t = some .absent := by
  cases ps with
  | nil => simp [passesDecision]
  | cons first rest =>
    cases hp : passRefusal first with
    | some r =>
      have : first ≠ Pass.clean := fun h => by simp [h, passRefusal, contentRefusal, Pass.clean] at hp
      simp [passesDecision, hp, this]
    | none =>
      have := (passRefusal_none first).mp hp
      subst this
      cases k with
      | pending => simp [passesDecision, hp]
      | foreign => simp [passesDecision, hp]
      | usable =>
        cases rest with
        | nil => simp [passesDecision, hp, secondPassDecision]
        | cons second more => simp [passesDecision, hp, secondPassDecision_commit]

/-- GF1 at the entry rule: it commits exactly when the host is Linux past dark, the owner attested, the backend is the
Linux file store, the machine id reads, the store holds no greenfield row or pin, both passes found nothing, the key is
usable and the transaction sees no rows. -/
theorem gf1_entry_commit_iff (f : EntryFacts) :
    entryDecision f = .commit ↔
      f.platform = .linux ∧ f.stage ≠ .dark ∧ f.attested = true ∧ f.backend = .linuxFile ∧ f.machineId = .readable ∧
      f.initialised = .none ∧ (∃ rest, f.passes = Pass.clean :: Pass.clean :: rest) ∧ f.key = .usable ∧
      f.inTransaction = some .absent := by
  obtain ⟨platform, stage, attested, backend, machineId, initialised, passes, key, inTransaction⟩ := f
  cases platform <;> cases stage <;> cases attested <;>
    simp only [entryDecision, reduceCtorEq, false_and, and_false, ne_eq, not_true_eq_false, not_false_eq_true, true_and,
      Bool.false_eq_true] <;>
    (cases backend <;> simp [hostDecision]) <;>
    (cases machineId <;> simp [initialisedDecision]) <;>
    (cases initialised <;> simp [passesDecision_commit])

/-! ## GF2, the fence at admission and at command entry -/

/-- GF2, admission: on a greenfield row, every form of every fenced family's operations refuses, in every state. -/
theorem gf2_admission_fenced (s : LState) (b : Base) (fam : Family) (hb : b.family = some fam) (form : Form) :
    admission ⟨s, .greenfield⟩ ⟨b, form⟩ = some .greenfieldNoCswap := by
  simp [admission, fenced, hb]

/-- GF2, admission: every other operation on the greenfield row is admitted exactly by `PHASE_RULES.cutover`
(and the dry-run rule every cutover row has). -/
theorem gf2_admission_other (op : Op) (h : fenced op = false) :
    admission ⟨.cutover, .greenfield⟩ op =
      if op.form = .dryRun ∨ (rules .cutover).contains op = true then none else some (.phase .cutover) := by
  unfold admission admissionPlain
  by_cases hd : op.form = .dryRun <;> simp [h, hd]

/-- GF2, admission: outside the fenced families, the greenfield row is admitted like a Mac cutover row. -/
theorem gf2_admission_other_as_mac (op : Op) (h : fenced op = false) :
    admission ⟨.cutover, .greenfield⟩ op = admission ⟨.cutover, .none⟩ op := by
  simp [admission, admissionPlain, h]

/-- GF2, command entry: each fenced family's command and leading words are fenced, whatever follows them. -/
theorem gf2_entry_fenced (fam : Family) (rest : List Token) : entryFenced fam.cli.1 (fam.cli.2 ++ rest) = true := by
  cases fam <;> simp [Family.cli, entryFenced, firstNonJson]

/-- Every fenced family names an admission operation, so the entry layer and admission fence the same families. -/
theorem family_has_base (fam : Family) : ∃ b : Base, b.family = some fam := by
  cases fam
  case importCswap => exact ⟨.importCswap, rfl⟩
  case undoCswap => exact ⟨.undoCswap, rfl⟩
  case retireCswap => exact ⟨.retireCswap, rfl⟩
  case reportCutover => exact ⟨.reportCutover, rfl⟩
  case cutoverBegin => exact ⟨.cutoverBegin, rfl⟩
  case cutoverCommit => exact ⟨.cutoverCommit, rfl⟩
  case cutoverAbort => exact ⟨.cutoverAbort, rfl⟩
  case cutoverRemeasure => exact ⟨.cutoverRemeasure, rfl⟩
  case autoDrillBegin => exact ⟨.autoDrillBegin, rfl⟩
  case autoDrillAbort => exact ⟨.autoDrillAbort, rfl⟩
  case lifecycleDrillDone => exact ⟨.lifecycleDrillDone, rfl⟩
  case keychainAuthorizeCswap => exact ⟨.keychainAuthorizeCswap, rfl⟩
  case keychainCheckLaunchdLive => exact ⟨.keychainCheckLaunchdLive, rfl⟩

/-- GF2 at both layers: a greenfield row refuses each fenced family at command entry (any trailing words) and at
admission (any form, any state). -/
theorem gf2_both_layers (fam : Family) (b : Base) (hb : b.family = some fam) (form : Form) (s : LState) (rest : List Token) :
    entryFenced fam.cli.1 (fam.cli.2 ++ rest) = true ∧ admission ⟨s, .greenfield⟩ ⟨b, form⟩ = some .greenfieldNoCswap :=
  ⟨gf2_entry_fenced fam rest, gf2_admission_fenced s b fam hb form⟩

/-- The entry check fences no command outside the families and C-swap pool inventory. -/
theorem entry_other_open (args : List Token) : entryFenced .other args = false := rfl

/-- Pool inventory is fenced unless the first `--against` names `slots`, its default being `cswap`. -/
theorem entry_pool_inventory (args : List Token) :
    entryFenced .piPoolInventory args = false ↔ againstValue args = some (some .slots) := by
  simp [entryFenced]

/-- GF2 needs the marker: the same form on a Mac cutover row is admitted, and so are its dry run and its resume
where `PHASE_RULES` lists them. -/
theorem gf2_witness :
    admission ⟨.cutover, .greenfield⟩ ⟨.undoCswap, .dryRun⟩ = some .greenfieldNoCswap ∧
    admission ⟨.cutover, .none⟩ ⟨.undoCswap, .dryRun⟩ = none ∧
    admission ⟨.cutover, .greenfield⟩ ⟨.undoCswap, .dryRunRecord⟩ = some .greenfieldNoCswap ∧
    admission ⟨.cutover, .none⟩ ⟨.undoCswap, .dryRunRecord⟩ = none ∧
    admission ⟨.retired, .greenfield⟩ ⟨.retireCswap, .resume⟩ = some .greenfieldNoCswap ∧
    admission ⟨.retired, .none⟩ ⟨.retireCswap, .resume⟩ = none ∧
    admission ⟨.cutover, .greenfield⟩ ⟨.auto, .resume⟩ = none ∧
    entryFenced .keychain [.authorize, .other, .cswap] = true ∧ entryFenced .keychain [.cswap, .authorize] = false ∧
    entryFenced .lifecycle [.json, .drillDone] = true ∧ entryFenced .piPoolInventory [.against, .slots] = false ∧
    entryFenced .piPoolInventory [.against, .cswap, .against, .slots] = true := by
  decide

/-! ## GF3, rows without the marker -/

/-- GF3: admission on a row without the marker is the rule it has always been. -/
theorem gf3_admission (r : Row) (op : Op) (h : r.note ≠ .greenfield) : admission r op = admissionPlain r op := by
  simp [admission, h]

/-- GF3: `transition` on a row without the marker, passed any note but the reserved greenfield one, is the rule it
has always been. -/
theorem gf3_transition (row : Option OpenRow) (to : LState) (note : NoteArg) (h : (readRow row).note ≠ .greenfield)
    (hn : note ≠ .set .greenfield) : transition row to note = transitionPlain row to note := by
  simp [transition, h, hn]

def macCutover : OpenRow := ⟨.cutover, .none, none, false, false, false⟩

/-- GF3 turns on the note alone: the same cutover row retires without the marker and is refused with it. -/
theorem gf3_witness :
    (transition (some macCutover) .retired .keep).refusal = none ∧
    (transition (some greenfieldRow) .retired .keep).refusal = some .greenfieldNoTransition ∧
    admission ⟨.cutover, .none⟩ Base.undoCswap.op = none ∧
    admission ⟨.cutover, .greenfield⟩ Base.undoCswap.op = some .greenfieldNoCswap := by
  decide

/-! ## GF4, the writers never change a greenfield row -/

/-- GF4: every `transition` and note writer refuses a greenfield row and leaves it as it was. -/
theorem gf4_greenfield_unchanged (w : Writer) (r : OpenRow) (h : r.note = .greenfield) :
    (write w (some r)).after = some (.live r) ∧ (write w (some r)).refusal.isSome := by
  cases w <;> simp [write, transition, readRow, OpenRow.row, h, guarded, unchanged] <;> split <;> simp_all

/-- GF4 needs the marker: the same row without it is written by `transition` and the retirement fence. -/
theorem gf4_witness :
    (write (.transition .retired .keep) (some macCutover)).after ≠ some (.live macCutover) ∧
    (write .beginRetirementFence (some macCutover)).after ≠ some (.live macCutover) ∧
    (write (.transition .retired .keep) (some greenfieldRow)).after = some (.live greenfieldRow) := by
  decide

/-! ## The init run -/

theorem settled_ne_initialised {d : Decision} {o : Outcome} (h : settled d = some o) : o ≠ .initialised := by
  cases d <;> simp [settled] at h <;> subst h <;> simp

theorem contentOf_absent (w : World) :
    contentOf w = .absent ↔ w.credentials = false ∧ (w.store = .missing ∨ w.store = .rows Store.empty) := by
  obtain ⟨store, key, credentials⟩ := w
  cases store with
  | missing => cases credentials <;> simp [contentOf]
  | unreadable => simp [contentOf]
  | rows s =>
    obtain ⟨o, n, p, e⟩ := s
    cases credentials <;> cases o <;> cases p <;> cases e <;> simp [contentOf, Store.hasRows, Store.empty]

/-- Everything a committing run needs: the host, an empty home, two clean passes, a usable key, no other writer, no crash. -/
def GoodRun (sc : Scenario) (w : World) : Prop :=
  sc.platform = .linux ∧ sc.stage ≠ .dark ∧ sc.attested = true ∧ sc.machineReadable = true ∧
  contentOf w = .absent ∧ sc.evidence1 = .absent ∧ sc.credentialsAppear = false ∧ sc.evidence2 = .absent ∧
  sc.rowAtKeyReady = false ∧ sc.inject = .none ∧ sc.crash = none

theorem commitStep_initialised (sc : Scenario) (f : EntryFacts) (w : World) (h : (commitStep sc f w).outcome = .initialised) :
    entryDecision { f with initialised := initialisedOf w.store true, inTransaction := some (rowsTrace w.store) } = .commit ∧
      sc.crash = none ∧ (commitStep sc f w).world = { w with store := commitTo w.store } := by
  unfold commitStep at *
  split at h
  · rename_i hd
    cases hc : sc.crash <;> simp_all
  all_goals simp at h

theorem backendOf_file (p : Platform) (h : backendOf p = .linuxFile) : p = .linux := by
  cases p <;> simp_all [backendOf]

theorem addOtherRow_present (v : StoreView) (h : ∃ s, v = .rows s) (c : Bool) : contentOf ⟨addOtherRow v, true, c⟩ = .present := by
  obtain ⟨s, rfl⟩ := h
  simp [addOtherRow, contentOf, Store.hasRows]

/-- GF1, the run: it commits only on Linux past dark, attested, file-backed, with a readable machine id, an empty home,
two clean passes, no credential file at the key step, no row added by another process, and no crash. -/
theorem gf1_run_only_if (sc : Scenario) (w : World) (h : (run sc w).outcome = .initialised) : GoodRun sc w := by
  simp only [run, keyStep, secondPassStep] at h
  split at h
  · exact absurd (by simpa using h) (settled_ne_initialised (by assumption))
  split at h
  · exact absurd (by simpa using h) (settled_ne_initialised (by assumption))
  split at h
  · simp at h
  split at h
  · exact absurd (by simpa using h) (settled_ne_initialised (by assumption))
  split at h
  · simp at h
  split at h
  · exact absurd (by simpa using h) (settled_ne_initialised (by assumption))
  split at h
  · simp at h
  rename_i hc3 _ hc2 _ hc1 _ _
  obtain ⟨hd, hcrash, -⟩ := commitStep_initialised _ _ _ h
  have := (gf1_entry_commit_iff _).mp hd
  simp only [hostFacts] at this
  obtain ⟨hp, hs, ha, -, hm, -, ⟨rest, hpasses⟩, hk, ht⟩ := this
  simp only [List.cons.injEq, List.nil_eq, Pass.clean, Pass.mk.injEq] at hpasses
  obtain ⟨⟨hw, he1⟩, ⟨hw3, he2⟩, -⟩ := hpasses
  have hm' : sc.machineReadable = true := by cases hmr : sc.machineReadable <;> simp_all
  have hcreds := (contentOf_absent w).mp hw
  have happear : sc.credentialsAppear = false := by
    cases happ : sc.credentialsAppear <;> simp_all
  refine ⟨hp, hs, ha, hm', hw, he1, happear, he2, ?_, ?_, hcrash⟩
  · cases hr : sc.rowAtKeyReady
    · rfl
    · rcases hcreds.2 with hst | hst <;> simp_all [openStore, addOtherRow, contentOf, Store.hasRows, Store.empty]
  · cases hi : sc.inject
    · rfl
    all_goals
      rcases hcreds.2 with hst | hst <;> cases hr : sc.rowAtKeyReady <;>
        simp_all [openStore, addOtherRow, injectAt, commitTo, rowsTrace, contentOf, Store.hasRows, Store.empty]

/-- The converse of GF1: such a run commits, adopting or creating the key, and its store holds the three inserts. -/
theorem gf1_run_if (sc : Scenario) (w : World) (h : GoodRun sc w) :
    run sc w = ⟨.initialised, { store := commitTo (openStore w.store), key := true, credentials := false }⟩ := by
  obtain ⟨platform, stage, attested, machineReadable, evidence1, credentialsAppear, evidence2, rowAtKeyReady, inject,
    crash⟩ := sc
  obtain ⟨hp, hs, ha, hm, hw, he1, hca, he2, hr, hi, hc⟩ := h
  simp only at hp hs ha hm he1 hca he2 hr hi hc
  subst hp ha hm he1 hca he2 hr hi hc
  obtain ⟨store, key, credentials⟩ := w
  obtain ⟨hcred, hst⟩ := (contentOf_absent _).mp hw
  simp only at hcred hst
  subst hcred
  cases stage <;> simp at hs <;> rcases hst with rfl | rfl <;> cases key <;> decide

theorem gf1_run_initialised_iff (sc : Scenario) (w : World) : (run sc w).outcome = .initialised ↔ GoodRun sc w :=
  ⟨gf1_run_only_if sc w, fun h => by rw [gf1_run_if sc w h]⟩

def StoreView.triple (v : StoreView) : Bool × Option PinVal × Bool := (v.greenfield, v.pinOf, v.evidenceOf)

/-- GF1, all or nothing: a run that does not commit leaves the greenfield row, the pin and the evidence record as it
found them (with no other writer), and a committing run found none of them and leaves all three. -/
theorem gf1_nothing_without_commit (sc : Scenario) (w : World) (hi : sc.inject = .none)
    (h : (run sc w).outcome ≠ .initialised) : (run sc w).world.store.triple = w.store.triple := by
  simp only [run, keyStep, secondPassStep, commitStep, hi, injectAt] at h ⊢
  repeat' split
  all_goals (cases hs : w.store <;>
    simp_all [StoreView.triple, openStore, addOtherRow, StoreView.greenfield, StoreView.pinOf, StoreView.evidenceOf,
      Store.empty])

theorem gf1_commit_writes_all (sc : Scenario) (w : World) (h : (run sc w).outcome = .initialised) :
    w.store.triple = (false, none, false) ∧ (run sc w).world.store.triple = (true, some (.pin .this .this), true) := by
  have good := gf1_run_only_if sc w h
  rw [gf1_run_if sc w good]
  rcases ((contentOf_absent w).mp good.2.2.2.2.1).2 with hs | hs <;>
    simp [hs, StoreView.triple, openStore, commitTo, StoreView.greenfield, StoreView.pinOf, StoreView.evidenceOf,
      greenfieldRow, Store.empty]

/-- Two inits racing: when another init commits first, this one never commits, so there is one row and one pin. -/
theorem gf1_concurrent_init_never_commits (sc : Scenario) (w : World) (h : sc.inject = .greenfieldInit) :
    (run sc w).outcome ≠ .initialised := fun hi => by
  have := gf1_run_only_if sc w hi
  simp [GoodRun, h] at this

theorem initialisedOf_ne_pending (v : StoreView) (k : Bool) : initialisedOf v k ≠ .pending := by
  cases v with
  | missing => simp [initialisedOf]
  | unreadable => simp [initialisedOf]
  | rows s =>
    obtain ⟨o, n, p, e⟩ := s
    cases o <;> cases p <;> simp [initialisedOf]
    rename_i r pv
    split
    · cases pv with
      | malformed => simp [comparePin]
      | pin m key => cases m <;> cases key <;> cases k <;> simp [comparePin]
    · simp

theorem backendOf_ne_pending (p : Platform) : backendOf p ≠ .pending := by
  cases p <;> simp [backendOf]

/-- The rule never asks for more once every fact is read. -/
theorem entry_complete (f : EntryFacts) (hb : f.backend ≠ .pending) (hm : f.machineId ≠ .pending)
    (hi : f.initialised ≠ .pending) (hk : f.key ≠ .pending) (p1 p2 : Pass) (rest : List Pass)
    (hp : f.passes = p1 :: p2 :: rest) (t : Trace) (ht : f.inTransaction = some t) : entryDecision f ≠ .readMore := by
  obtain ⟨platform, stage, attested, backend, machineId, initialised, passes, key, inTransaction⟩ := f
  simp only at hb hm hi hk hp ht
  subst hp ht
  cases platform <;> cases stage <;> cases attested <;> simp [entryDecision] <;>
    (cases backend <;> simp_all [hostDecision]) <;> (cases machineId <;> simp_all [initialisedDecision]) <;>
    (cases initialised <;> simp_all [passesDecision]) <;>
    (cases passRefusal p1 <;> cases key <;> simp_all [secondPassDecision]) <;>
    (cases passRefusal p2 <;> simp) <;> (cases contentRefusal t <;> simp)

theorem settled_ne_stalled {d : Decision} {o : Outcome} (h : settled d = some o) : o ≠ .stalled := by
  cases d <;> simp [settled] at h <;> subst h <;> simp

/-- `initGreenfield` always ends with an outcome: every fact is read before the transaction decides. -/
theorem stalled_never (sc : Scenario) (w : World) : (run sc w).outcome ≠ .stalled := by
  simp only [run, keyStep, secondPassStep, commitStep]
  split
  · exact settled_ne_stalled (by assumption)
  split
  · exact settled_ne_stalled (by assumption)
  split
  · simp
  split
  · exact settled_ne_stalled (by assumption)
  split
  · simp
  split
  · exact settled_ne_stalled (by assumption)
  split
  · simp
  split
  · split <;> simp
  · simp
  · simp
  · rename_i hd
    refine absurd hd (entry_complete _ (backendOf_ne_pending _) ?_ (initialisedOf_ne_pending _ _) ?_ _ _ [] rfl _ rfl)
    · simp only [hostFacts]; split <;> simp
    · simp only; split <;> simp

/-! ## GF5, the pin and the row together -/

theorem coupled_openStore (v : StoreView) (h : Coupled v) : Coupled (openStore v) := by
  cases v <;> simp_all [openStore, Coupled, StoreView.pinOf, StoreView.greenfield, Store.empty]

theorem coupled_addOtherRow (v : StoreView) (h : Coupled v) : Coupled (addOtherRow v) := by
  cases v <;> simp_all [addOtherRow, Coupled, StoreView.pinOf, StoreView.greenfield]

theorem coupled_commitTo (v : StoreView) (h : Coupled v) : Coupled (commitTo v) := by
  cases v <;> simp_all [commitTo, Coupled, StoreView.pinOf, StoreView.greenfield, greenfieldRow]

theorem coupled_injectAt (i : Inject) (v : StoreView) (h : Coupled v) : Coupled (injectAt i v) := by
  cases i with
  | none => exact h
  | plainRow => exact coupled_addOtherRow v h
  | greenfieldInit =>
    cases v with
    | rows s => simp only [injectAt]; split
                · exact coupled_commitTo _ h
                · exact h
    | missing => exact h
    | unreadable => exact h

/-- GF5, the run: from a store where a pin exists exactly when a greenfield row exists, every run (committing,
refusing or crashing, with or without another process's writes) leaves a store where that still holds. -/
theorem gf5_run_coupled (sc : Scenario) (w : World) (h : Coupled w.store) : Coupled (run sc w).world.store := by
  simp only [run, keyStep, secondPassStep, commitStep]
  have h2 := coupled_openStore _ h
  have h3 := coupled_addOtherRow _ h2
  repeat' split
  all_goals first
    | exact h
    | exact h2
    | exact h3
    | exact coupled_injectAt _ _ h2
    | exact coupled_injectAt _ _ h3
    | exact coupled_commitTo _ (coupled_injectAt _ _ h2)
    | exact coupled_commitTo _ (coupled_injectAt _ _ h3)

/-- GF5, the key: a committing run leaves a key present, and the pin names this machine and that key. -/
theorem gf5_pin_names_key (sc : Scenario) (w : World) (h : (run sc w).outcome = .initialised) :
    (run sc w).world.key = true ∧ (run sc w).world.store.pinOf = some (.pin .this .this) := by
  have good := gf1_run_only_if sc w h
  rw [gf1_run_if sc w good]
  rcases ((contentOf_absent w).mp good.2.2.2.2.1).2 with hs | hs <;>
    simp [hs, openStore, commitTo, StoreView.pinOf, Store.empty]

theorem write_none_after (wr : Writer) : (write wr none).after = none := by
  cases wr <;> simp [write, transition, transitionPlain, readRow, edgeRefusal, edges, unchanged, guarded] <;>
    split <;> simp

/-- No write marks a row: `transition` refuses a caller's greenfield note, so every write leaves an unmarked open
row unmarked. -/
theorem write_keeps_unmarked (wr : Writer) (r : OpenRow) (hr : r.note ≠ .greenfield)
    (r' : OpenRow) (h : (write wr (some r)).after = some (.live r')) : r'.note ≠ .greenfield := by
  cases wr with
  | transition to note =>
    simp only [write, transition, readRow, OpenRow.row, hr, ite_false] at h
    by_cases hn : note = .set .greenfield
    · simp only [hn, ite_true, unchanged, Option.map_some, Option.some.injEq, Stored.live.injEq] at h
      subst h; exact hr
    simp only [hn, ite_false, transitionPlain] at h
    split at h
    · simp only [unchanged, Option.map_some, Option.some.injEq, Stored.live.injEq] at h
      subst h; exact hr
    · simp_all
    · simp only [Option.some.injEq] at *
      subst_vars
      simp only [written, Option.some.injEq, Stored.live.injEq] at h
      subst h
      cases note with
      | keep => simpa [transitionWrite, NoteArg.apply] using hr
      | set n => cases n <;> simp_all [transitionWrite, NoteArg.apply]
  | beginRetirementFence =>
    simp only [write, readRow, OpenRow.row, guarded, unchanged] at h
    by_cases h1 : r.note = .retirementInProgress <;> by_cases h2 : r.state = .cutover <;>
      by_cases h3 : r.note = .none <;> simp_all <;> (subst_vars; simp_all)
  | clearRetirementFence =>
    simp only [write, readRow, OpenRow.row, guarded, unchanged] at h
    by_cases h1 : r.note = .retirementInProgress <;> by_cases h2 : r.state = .retired <;>
      simp_all <;> (subst_vars; simp_all)
  | completeCutoverBegin =>
    simp only [write, guarded, unchanged] at h
    by_cases h1 : r.note = .cutoverBeginInProgress <;> by_cases h2 : r.state = .cuttingOver <;>
      simp_all <;> (subst_vars; simp_all)
  | abortCutoverBegin =>
    simp only [write, guarded, unchanged] at h
    by_cases h1 : r.note = .cutoverBeginInProgress <;> by_cases h2 : r.state = .cuttingOver <;>
      simp_all <;> (subst_vars; simp_all)
  | close =>
    simp only [write, readRow, OpenRow.row, guarded, unchanged] at h
    obtain ⟨state, note, preFence, u, rb, rt⟩ := r
    cases state <;> cases note <;> simp_all <;> subst_vars <;> simp_all

/-- GF5, the writers: every `transition` and note writer, with any note, keeps the pin and the greenfield row
together, and leaves the pin alone. -/
theorem gf5_write_coupled (wr : Writer) (s : Store) (h : Coupled (.rows s)) :
    Coupled (.rows (applyWrite wr s)) := by
  obtain ⟨o, n, p, e⟩ := s
  cases o with
  | none => simpa [applyWrite, write_none_after] using h
  | some r =>
    by_cases hr : r.note = .greenfield
    · simpa [applyWrite, (gf4_greenfield_unchanged wr r hr).1] using h
    · have hp : p = none := by cases p <;> simp_all [Coupled, StoreView.pinOf, StoreView.greenfield]
      subst hp
      simp only [applyWrite]
      split
      · rename_i r' h'
        simp [Coupled, StoreView.pinOf, StoreView.greenfield, write_keeps_unmarked wr r hr r' h']
      · simp [Coupled, StoreView.pinOf, StoreView.greenfield]
      · simp [Coupled, StoreView.pinOf, StoreView.greenfield, hr]

/-- GF1 across writers: no `transition` or note writer creates a greenfield row, whatever note it is passed. -/
theorem gf1_writers_never_mark (wr : Writer) (s : Store)
    (h : (StoreView.rows s).greenfield = false) : (StoreView.rows (applyWrite wr s)).greenfield = false := by
  obtain ⟨o, n, p, e⟩ := s
  cases o with
  | none => simp [applyWrite, write_none_after, h]
  | some r =>
    have hr : r.note ≠ .greenfield := by simpa [StoreView.greenfield] using h
    simp only [applyWrite]
    split
    · rename_i r' h'
      simp [StoreView.greenfield, write_keeps_unmarked wr r hr r' h']
    · simp [StoreView.greenfield]
    · simpa [StoreView.greenfield] using hr

def baseline : Scenario := ⟨.linux, .m1, true, true, .absent, false, .absent, false, .none, none⟩
def emptyHome : World := ⟨.missing, false, false⟩
def macStore : Store := ⟨some macCutover, 0, none, false⟩

/-- GF1 needs each hypothesis: the baseline commits, and each single change stops it, with a crash in the
transaction leaving no row, pin or evidence. -/
theorem gf1_witness :
    (run baseline emptyHome).outcome = .initialised ∧
    (run { baseline with stage := .dark } emptyHome).outcome = .refused .portDark ∧
    (run { baseline with platform := .darwin } emptyHome).outcome = .refused .linuxOnly ∧
    (run { baseline with attested := false } emptyHome).outcome = .refused .attestationMissing ∧
    (run { baseline with machineReadable := false } emptyHome).outcome = .refused .machineIdUnknown ∧
    (run baseline { emptyHome with store := .rows macStore }).outcome = .refused .storeNotEmpty ∧
    (run { baseline with evidence1 := .unknown } emptyHome).outcome = .refused .cswapTraceUnknown ∧
    (run { baseline with credentialsAppear := true } emptyHome).outcome = .refused .keyForeign ∧
    (run { baseline with evidence2 := .present } emptyHome).outcome = .refused .cswapTracePresent ∧
    (run { baseline with rowAtKeyReady := true } emptyHome).outcome = .refused .storeNotEmpty ∧
    (run { baseline with inject := .plainRow } emptyHome).outcome = .refused .storeNotEmpty ∧
    (run { baseline with inject := .greenfieldInit } emptyHome).outcome = .alreadyInitialised ∧
    (run { baseline with crash := some .pinWritten } emptyHome).world.store.triple = (false, none, false) ∧
    (run { baseline with crash := some .rowInserted } emptyHome).world.store.triple = (false, none, false) := by
  decide

/-- GF5 rests on `transition` refusing the greenfield note: the write that would mark a row without a pin is
refused and leaves the store as it was, and an init never adds a pin to a row left without one. -/
theorem gf5_witness :
    Coupled (.rows macStore) ∧
    (write (.transition .retired (.set .greenfield)) (some macCutover)).refusal = some .greenfieldNoteReserved ∧
    applyWrite (.transition .retired (.set .greenfield)) macStore = macStore ∧
    ¬ Coupled (.rows ⟨some greenfieldRow, 0, none, false⟩) ∧
    (run baseline { emptyHome with store := .rows ⟨some greenfieldRow, 0, none, false⟩ }).outcome = .refused .storeNotEmpty := by
  decide

end LinuxGreenfield

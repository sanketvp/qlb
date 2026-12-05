import Model
import Scenarios

namespace CodexL13

/-! Selection: rowAB and rowBA are the first rows by their key (D31). -/

theorem pickFirst_none (key : Row → Option Nat) (rows : List Row)
    (h : pickFirst key rows = none) : ∀ r ∈ rows, key r = none := by
  induction rows with
  | nil => simp
  | cons x rest ih =>
    simp only [pickFirst] at h
    split at h
    · rename_i hx
      intro r hr
      rcases List.mem_cons.mp hr with rfl | hr
      · exact hx
      · exact ih h r hr
    · simp at h
    · split at h <;> simp at h

theorem pickFirst_spec (key : Row → Option Nat) (rows : List Row) (r : Row) (k : Nat)
    (h : pickFirst key rows = some (r, k)) :
    r ∈ rows ∧ key r = some k ∧ ∀ r' ∈ rows, ∀ k', key r' = some k' → k ≤ k' := by
  induction rows generalizing r k with
  | nil => simp [pickFirst] at h
  | cons x rest ih =>
    simp only [pickFirst] at h
    split at h
    · rename_i hx
      obtain ⟨mem, hk, least⟩ := ih r k h
      refine ⟨List.mem_cons_of_mem _ mem, hk, ?_⟩
      intro r' hr' k' hk'
      rcases List.mem_cons.mp hr' with rfl | hr'
      · rw [hx] at hk'; cases hk'
      · exact least r' hr' k' hk'
    · rename_i kx hx hnone
      simp at h
      obtain ⟨rfl, rfl⟩ := h
      refine ⟨List.mem_cons_self .., hx, ?_⟩
      intro r' hr' k' hk'
      rcases List.mem_cons.mp hr' with rfl | hr'
      · rw [hx] at hk'; cases hk'; exact Nat.le_refl _
      · have := pickFirst_none key rest hnone r' hr'
        rw [this] at hk'; cases hk'
    · rename_i kx b kb hx hb
      obtain ⟨bmem, bk, bleast⟩ := ih b kb hb
      split at h
      · rename_i better
        simp at h
        obtain ⟨rfl, rfl⟩ := h
        refine ⟨List.mem_cons_self .., hx, ?_⟩
        intro r' hr' k' hk'
        rcases List.mem_cons.mp hr' with rfl | hr'
        · rw [hx] at hk'; cases hk'; exact Nat.le_refl _
        · have := bleast r' hr' k' hk'; omega
      · rename_i worse
        simp at h
        obtain ⟨rfl, rfl⟩ := h
        refine ⟨List.mem_cons_of_mem _ bmem, bk, ?_⟩
        intro r' hr' k' hk'
        rcases List.mem_cons.mp hr' with rfl | hr'
        · rw [hx] at hk'; cases hk'; omega
        · exact bleast r' hr' k' hk'

/-- rowAB is a manual `ok` switch out of A, committed at or after `beginAt`, and the first such. -/
theorem selectAB_spec (a : Attempt) (rows : List Row) (ab : Row) (lo : Nat)
    (h : selectAB a rows = some (ab, lo)) :
    ab ∈ rows ∧ ab.manual = true ∧ ab.outcome = .ok ∧ ab.src = some a.aSlot ∧ ab.dst ≠ a.aSlot ∧
      ab.committedAt = some lo ∧ a.beginAt ≤ lo ∧
      ∀ r ∈ rows, ∀ c, abKey a r = some c → lo ≤ c := by
  obtain ⟨mem, key, least⟩ := pickFirst_spec _ _ _ _ h
  refine ⟨mem, ?_⟩
  simp only [abKey] at key
  split at key
  · rename_i cond
    obtain ⟨m, o, s, d⟩ := cond
    split at key
    · rename_i c hc
      split at key
      · rename_i le
        simp at key; subst key
        exact ⟨m, o, s, d, hc, le, least⟩
      · simp at key
    · simp at key
  · simp at key

/-- rowBA is the row after rowAB with the earliest publish time: no QLB publish is skipped (D31, D32). -/
theorem selectBA_spec (ab : Row) (rows : List Row) (ba : Row) (hi : Nat)
    (h : selectBA ab rows = some (ba, hi)) :
    ba ∈ rows ∧ ab.id < ba.id ∧ ba.publishedAt = some hi ∧
      ∀ r ∈ rows, ab.id < r.id → ∀ p, r.publishedAt = some p → hi ≤ p := by
  obtain ⟨mem, key, least⟩ := pickFirst_spec _ _ _ _ h
  simp only [baKey] at key
  split at key
  · rename_i after
    refine ⟨mem, after, key, ?_⟩
    intro r hr later p hp
    exact least r hr p (by simp [baKey, later, hp])
  · simp at key

/-- With no rowBA, no row after rowAB published. -/
theorem selectBA_none (ab : Row) (rows : List Row) (h : selectBA ab rows = none) :
    ∀ r ∈ rows, ab.id < r.id → r.publishedAt = none := by
  intro r hr later
  have := pickFirst_none _ _ h r hr
  simpa [baKey, later] using this

/-! P2: finding soundness of the forced-refresh classification. -/

/-- Only a decisive reuse answer is a finding; spend-held, unknown, stash, lineage and other `dead` answers never are. -/
theorem classify_finding_only_reuse (result : Consume) (fp : Nat) (code : Finding)
    (h : classify result fp = .finding code) :
    code = .forcedRefreshRefused ∧ (result = .dead .reused ∨ result = .dead .invalidated) := by
  cases result with
  | refreshed recorded successor =>
    cases recorded <;> cases successor <;> simp [classify] at h
    split at h <;> simp at h
  | dead reason => cases reason <;> simp_all [classify, isReuse]
  | c9Unavailable reason =>
    cases reason with
    | none => simp [classify] at h
    | some r => cases r <;> simp [classify] at h
  | _ => simp [classify] at h

theorem classify_reuse_is_finding (fp : Nat) :
    classify (.dead .reused) fp = .finding .forcedRefreshRefused ∧
    classify (.dead .invalidated) fp = .finding .forcedRefreshRefused := by
  simp [classify, isReuse]

/-- Only a recorded refresh whose successor differs from A's predecessor is ok; a non-rotating 2xx never is. -/
theorem classify_ok_only_rotated (result : Consume) (fp : Nat) (code : OkCode)
    (h : classify result fp = .ok code) :
    ∃ successor, result = .refreshed true (some successor) ∧ successor ≠ fp := by
  cases result with
  | refreshed recorded successor =>
    cases recorded <;> cases successor <;> simp [classify] at h
    rename_i succ
    split at h
    · simp at h
    · exact ⟨succ, rfl, by assumption⟩
  | dead reason => cases reason <;> simp_all [classify, isReuse]
  | c9Unavailable reason =>
    cases reason with
    | none => simp [classify] at h
    | some r => cases r <;> simp [classify] at h
  | _ => simp [classify] at h

/-! P5: a forced send needs the open, marked attempt, the expected predecessor, and B still live under the locks. -/

theorem admit_iff (attempt : Option Attempt) (id : Nat) (f : SendFacts) :
    admit attempt id f = none ↔
      ∃ a messageAt ab lo, attempt = some a ∧ a.id = id ∧ a.phase = .marked messageAt ∧
        f.ev.switchInFlight = false ∧ selectAB a f.ev.rows = some (ab, lo) ∧ selectBA ab f.ev.rows = none ∧
        f.liveIdentity = some ab.dst ∧ f.activeLogin = some ab.dst ∧
        f.freshFp = f.expectedFp ∧ f.expectedFp = a.aLineageFp := by
  constructor
  · intro h
    cases attempt with
    | none => simp [admit] at h
    | some a =>
      simp only [admit] at h
      split at h
      · simp at h
      · rename_i sameId
        split at h
        · rename_i messageAt phase
          split at h
          · simp at h
          · rename_i noFlight
            split at h
            · simp at h
            · rename_i ab lo hab
              split at h
              · simp at h
              · rename_i noBA
                split at h
                · simp at h
                · rename_i live
                  split at h
                  · simp at h
                  · rename_i fps
                    simp only [not_or, Decidable.not_not] at live fps
                    refine ⟨a, messageAt, ab, lo, rfl, Decidable.not_not.mp sameId, phase, by simpa using noFlight,
                      hab, ?_, live.1, live.2, fps.1, fps.2⟩
                    cases hba : selectBA ab f.ev.rows <;> simp_all
        · simp at h
  · rintro ⟨a, messageAt, ab, lo, rfl, rfl, phase, noFlight, hab, hba, live, active, fresh, expected⟩
    simp [admit, phase, noFlight, hab, hba, live, active, fresh, expected]

/-- An admitted send never refreshes the active login: the live file and `active_login` are B, not A. -/
theorem admitted_a_not_active (a : Attempt) (id : Nat) (f : SendFacts)
    (h : admit (some a) id f = none) : f.activeLogin ≠ some a.aSlot ∧ f.liveIdentity ≠ some a.aSlot := by
  obtain ⟨a', _, ab, lo, same, _, _, _, hab, _, live, active, _, _⟩ := (admit_iff _ _ _).mp h
  cases same
  have := (selectAB_spec _ _ _ _ hab).2.2.2.2.1
  constructor <;> simp_all

/-- While any switch journal or fence exists, no C9 POST is admitted (D32 at the send). -/
theorem admit_refuses_in_flight (attempt : Option Attempt) (id : Nat) (f : SendFacts)
    (flight : f.ev.switchInFlight = true) : admit attempt id f ≠ none := by
  intro h
  obtain ⟨_, _, _, _, _, _, _, noFlight, _⟩ := (admit_iff _ _ _).mp h
  simp_all

/-- A publish after rowAB ends the B interval, so no C9 POST is admitted after it (Sol review HIGH 2). -/
theorem admit_refuses_after_interval (a : Attempt) (id : Nat) (f : SendFacts) (ab : Row) (lo : Nat) (r : Row) (p : Nat)
    (hab : selectAB a f.ev.rows = some (ab, lo)) (mem : r ∈ f.ev.rows) (later : ab.id < r.id)
    (published : r.publishedAt = some p) : admit (some a) id f ≠ none := by
  intro h
  obtain ⟨a', _, ab', lo', same, _, _, _, hab', hba, _⟩ := (admit_iff _ _ _).mp h
  cases same
  rw [hab] at hab'; cases hab'
  have := selectBA_none _ _ hba r mem later
  simp_all

/-! The state machine. -/

def Outcome.writes : Outcome → Bool
  | .ok _ => true
  | .finding _ => true
  | .gap _ => true
  | _ => false

/-- No open attempt carries `id`: there is none, or it has another id. -/
def Stale (s : State) (id : Nat) : Prop := ∀ a, s.attempt = some a → a.id ≠ id

theorem openWith_stale (s : State) (id : Nat) (stale : Stale s id) : openWith s id = none := by
  unfold openWith
  cases h : s.attempt with
  | none => rfl
  | some a => simp [stale a h]

theorem stale_admit (s : State) (id : Nat) (f : SendFacts) (stale : Stale s id) :
    admit s.attempt id f = some .attemptChanged := by
  cases h : s.attempt with
  | none => simp [admit]
  | some a => simp [admit, stale a h]

/-- P3: an event carrying an attempt id that is not the open attempt writes no attempt key and sends nothing. -/
theorem stale_event_inert (s : State) (id now fp : Nat) (gone bLive : Bool) (ev : Evidence) (result : Consume)
    (f : SendFacts) (stale : Stale s id) :
    step s (.mark id now gone ev) = unchanged s .inert ∧
    step s (.preSwitch id now bLive ev) = unchanged s .inert ∧
    step s (.persist id fp now) = unchanged s .inert ∧
    step s (.forced id now result ev) = unchanged s .inert ∧
    step s (.complete id now ev) = unchanged s .inert ∧
    step s (.send id f) = unchanged s (.refused (.c9 .attemptChanged)) := by
  simp [step, openWith_stale s id stale, stale_admit s id f stale]

/-- P4: an answer that is not ok, a finding or a proof-gap (not-ready, refused, inert) changes no state. -/
theorem quiet_keeps_state (s : State) (e : Event) (h : (step s e).outcome.writes = false) :
    (step s e).state = s := by
  cases e <;> simp only [step, beginStep, afterFindings] at h ⊢ <;> (repeat' split) <;>
    simp_all [unchanged, changed, closeFinding, closeGap, Outcome.writes]

/-- Only a send the check admits makes a POST, and it is the only step that does. -/
theorem posts_only_admitted_send (s : State) (e : Event) (h : (step s e).posts ≠ 0) :
    ∃ id f, e = .send id f ∧ admit s.attempt id f = none ∧ (step s e).posts = 1 := by
  cases e with
  | send id f =>
    refine ⟨id, f, rfl, ?_⟩
    simp only [step] at h ⊢
    split at h <;> simp_all [unchanged]
  | _ =>
    exfalso; apply h
    simp only [step, beginStep, afterFindings]
    (repeat' split) <;> simp [unchanged, changed, closeFinding, closeGap]

/-- P6: the receipt is never removed or replaced. -/
theorem verified_kept (s : State) (e : Event) (t : Nat) (h : s.verifiedAt = some t) :
    (step s e).state.verifiedAt = some t := by
  cases e <;> simp only [step, beginStep, afterFindings] <;> (repeat' split) <;>
    simp_all [unchanged, changed, closeFinding, closeGap, closeWith]

/-- P6: after the receipt, `--begin` refuses and writes nothing. -/
theorem begin_after_verified (s : State) (refusal : Option BeginRefusal) (restart : Bool) (seed : Seed) (ev : Evidence)
    (h : s.verifiedAt.isSome) :
    ∃ r, step s (.begin refusal restart seed ev) = unchanged s (.refused r) := by
  simp only [step, beginStep]
  split
  · exact ⟨_, rfl⟩
  · exact ⟨_, rfl⟩

/-- P7: a finding is never removed or replaced. -/
theorem finding_kept (s : State) (e : Event) (x : Finding × Nat) (h : s.finding = some x) :
    (step s e).state.finding = some x := by
  cases e <;> simp only [step, beginStep, afterFindings] <;> (repeat' split) <;>
    simp_all [unchanged, changed, closeFinding, closeGap, closeWith]

/-- P7: after a finding, `--begin` refuses and writes nothing. -/
theorem begin_after_finding (s : State) (refusal : Option BeginRefusal) (restart : Bool) (seed : Seed) (ev : Evidence)
    (h : s.finding.isSome) :
    ∃ r, step s (.begin refusal restart seed ev) = unchanged s (.refused r) := by
  simp only [step, beginStep]
  split
  · exact ⟨_, rfl⟩
  · split
    · exact ⟨_, rfl⟩
    · exact ⟨_, rfl⟩

def openAt (s : State) (a : Attempt) : Prop := s.attempt = some a

theorem openWith_self (s : State) (a : Attempt) (h : openAt s a) : openWith s a.id = some a := by
  simp [openWith, openAt] at *; simp [h]

/-- P8: while no switch is in flight and a finding holds, every evaluation that could close or wait closes as that finding. -/
theorem findings_first (s : State) (a : Attempt) (ev : Evidence) (now : Nat) (code : Finding)
    (isOpen : openAt s a) (found : findings a ev now = .found code) :
    (step s (.complete a.id now ev)).outcome = .finding code ∧
    (∀ bLive, (step s (.preSwitch a.id now bLive ev)).outcome = .finding code) ∧
    (a.phase = .begun → (step s (.mark a.id now true ev)).outcome = .finding code) ∧
    (∀ result, (∃ g, classify result a.aLineageFp = .gap g) ∨ (∃ c, classify result a.aLineageFp = .ok c) ∨
      (∃ n, classify result a.aLineageFp = .notReady n) →
      (step s (.forced a.id now result ev)).outcome = .finding code) := by
  have self := openWith_self s a isOpen
  refine ⟨?_, ?_, ?_, ?_⟩
  · simp [step, self, decideReceipt, found, closeFinding]
  · intro bLive; simp [step, self, afterFindings, found, closeFinding]
  · intro begun; simp [step, self, begun, afterFindings, found, closeFinding]
  · rintro result (⟨_, hc⟩ | ⟨_, hc⟩ | ⟨_, hc⟩) <;> simp [step, self, hc, afterFindings, found, closeFinding]

/-- P8 at `--begin --restart`: an open attempt with a finding closes as that finding, never as restarted. -/
theorem restart_findings_first (s : State) (a : Attempt) (refusal : Option BeginRefusal) (seed : Seed) (ev : Evidence)
    (code : Finding) (isOpen : openAt s a) (found : findings a ev seed.beginAt = .found code)
    (noGate : (refusal.map BeginRefusal.isGate).getD false = false) (notVerified : s.verifiedAt = none)
    (noFinding : s.finding = none) :
    (step s (.begin refusal true seed ev)).outcome = .finding code := by
  simp [openAt] at isOpen
  simp [step, beginStep, noGate, notVerified, noFinding, isOpen, afterFindings, found, closeFinding]

/-- P9: while a switch journal or fence exists, every evaluation answers switch-in-flight and changes nothing. -/
theorem in_flight_not_ready (s : State) (a : Attempt) (ev : Evidence) (now : Nat)
    (isOpen : openAt s a) (flight : ev.switchInFlight = true) :
    step s (.complete a.id now ev) = unchanged s (.notReady .switchInFlight) ∧
    (∀ bLive, step s (.preSwitch a.id now bLive ev) = unchanged s (.notReady .switchInFlight)) ∧
    (a.phase = .begun → step s (.mark a.id now true ev) = unchanged s (.notReady .switchInFlight)) ∧
    (∀ result, (∃ g, classify result a.aLineageFp = .gap g) ∨ (∃ c, classify result a.aLineageFp = .ok c) ∨
      (∃ n, classify result a.aLineageFp = .notReady n) →
      step s (.forced a.id now result ev) = unchanged s (.notReady .switchInFlight)) := by
  have self := openWith_self s a isOpen
  have inFlight : findings a ev now = .inFlight := by simp [findings, flight]
  refine ⟨?_, ?_, ?_, ?_⟩
  · simp [step, self, decideReceipt, inFlight]
  · intro bLive; simp [step, self, afterFindings, inFlight]
  · intro begun; simp [step, self, begun, afterFindings, inFlight]
  · rintro result (⟨_, hc⟩ | ⟨_, hc⟩ | ⟨_, hc⟩) <;> simp [step, self, hc, afterFindings, inFlight]

/-- P9 at `--begin --restart`: nothing is closed while a switch is in flight. -/
theorem restart_in_flight (s : State) (a : Attempt) (refusal : Option BeginRefusal) (seed : Seed) (ev : Evidence)
    (isOpen : openAt s a) (flight : ev.switchInFlight = true)
    (noGate : (refusal.map BeginRefusal.isGate).getD false = false) (notVerified : s.verifiedAt = none)
    (noFinding : s.finding = none) :
    step s (.begin refusal true seed ev) = unchanged s (.notReady .switchInFlight) := by
  simp [openAt] at isOpen
  simp [step, beginStep, noGate, notVerified, noFinding, isOpen, afterFindings, findings, flight]

/-! P1: receipt soundness. -/

theorem ite_gap_ok {c : Prop} [Decidable c] {g : Gap} {rest : Outcome} {v : OkCode}
    (h : (if c then Outcome.gap g else rest) = .ok v) : ¬c ∧ rest = .ok v := by
  split at h
  · cases h
  · exact ⟨by assumption, h⟩

theorem ite_notReady_ok {c : Prop} [Decidable c] {n : NotReady} {rest : Outcome} {v : OkCode}
    (h : (if c then Outcome.notReady n else rest) = .ok v) : ¬c ∧ rest = .ok v := by
  split at h
  · cases h
  · exact ⟨by assumption, h⟩

theorem findings_clear (a : Attempt) (ev : Evidence) (now : Nat) (ab : Row) (lo : Nat)
    (hf : findings a ev now = .clear) (hab : selectAB a ev.rows = some (ab, lo)) :
    ev.switchInFlight = false ∧ ab.verdict ≠ some .reverted ∧
    (∀ r ∈ ev.rows, r.outcome = .revertedByCodex → ¬(lo ≤ r.ts ∧ r.ts < intervalEnd ab ev.rows now)) ∧
    (∀ s ∈ ev.samples, s.valid = true → inside s lo (intervalEnd ab ev.rows now) = true → s.identity ≠ some a.aSlot) := by
  simp only [findings, hab] at hf
  split at hf
  · cases hf
  · rename_i noFlight
    refine ⟨by simpa using noFlight, ?_⟩
    split at hf
    · cases hf
    · rename_i notReverted
      refine ⟨notReverted, ?_⟩
      split at hf
      · cases hf
      · rename_i noRow
        split at hf
        · cases hf
        · rename_i noSample
          simp only [List.any_eq_true, Bool.and_eq_true, decide_eq_true_eq, not_exists, not_and] at noRow noSample
          exact ⟨fun r hr ho ⟨l, u⟩ => noRow r hr ⟨ho, l⟩ u, fun s hs hv hi => noSample s hs ⟨hv, hi⟩⟩

/-- P1: `decideL13Receipt` answers ok only when every receipt predicate holds, the Sol-review session predicates included. -/
theorem decide_ok_sound (a : Attempt) (ev : Evidence) (now : Nat) (code : OkCode)
    (h : decideReceipt (some a) ev now = .ok code) :
    ev.switchInFlight = false ∧
    ∃ messageAt refreshAt successor ab lo ba hi,
      a.phase = .refreshed messageAt refreshAt (some successor) ∧
      selectAB a ev.rows = some (ab, lo) ∧ selectBA ab ev.rows = some (ba, hi) ∧
      ba.manual = true ∧ ba.outcome = .ok ∧ ba.src = some ab.dst ∧ ba.dst = a.aSlot ∧
      quiet ab.verdict = true ∧ quiet ba.verdict = true ∧ ev.stop = none ∧
      lo < a.aJwtExp ∧ a.aJwtExp < messageAt ∧ messageAt + settleMs ≤ refreshAt ∧ refreshAt < hi ∧
      (∃ start, a.aSessionStart = some start ∧ a.aGrantAt < start) ∧
      a.aSessionBinding = .bound ∧
      (∃ at_, ev.session = .refused at_ ∧ a.aJwtExp < at_ ∧ at_ < refreshAt) ∧
      (∀ t ∈ ev.aLineage, ¬(a.beginAt ≤ t ∧ t ≤ lo)) ∧
      successor ≠ a.aLineageFp ∧ ba.publishedFp = some successor ∧
      (∀ r ∈ ev.rows, r.outcome = .revertedByCodex → ¬(lo ≤ r.ts ∧ r.ts < hi)) ∧
      (∀ s ∈ ev.samples, s.valid = true → lo ≤ s.readStart → s.readEnd < hi → s.identity = some ab.dst) ∧
      (∀ p ∈ coveragePoints ev.samples lo hi, p + maxGapMs < hi →
        ∃ q ∈ coveragePoints ev.samples lo hi, p < q ∧ q ≤ p + maxGapMs) ∧
      ev.pi = .separate := by
  simp only [decideReceipt] at h
  split at h
  · cases h
  · cases h
  rename_i hf
  split at h
  · cases h
  · cases h
  rename_i messageAt refreshAt successor hphase
  split at h
  · cases h
  rename_i ab lo hab
  split at h
  · cases h
  rename_i ba hi hba
  have hEnd : intervalEnd ab ev.rows now = hi := by simp [intervalEnd, hba]
  obtain ⟨noFlight, _, noRow, noA⟩ := findings_clear a ev now ab lo hf hab
  rw [hEnd] at noRow noA
  obtain ⟨_, h⟩ := ite_notReady_ok h
  obtain ⟨piKnown, h⟩ := ite_notReady_ok h
  simp only [receiptGaps] at h
  obtain ⟨backToA, h⟩ := ite_gap_ok h
  obtain ⟨verdicts, h⟩ := ite_gap_ok h
  cases hs : ev.stop with
  | some rule => rw [hs] at h; cases h
  | none =>
  rw [hs] at h
  obtain ⟨order, h⟩ := ite_gap_ok h
  obtain ⟨fresh, h⟩ := ite_gap_ok h
  obtain ⟨bound, h⟩ := ite_gap_ok h
  obtain ⟨refused, h⟩ := ite_gap_ok h
  obtain ⟨noRotation, h⟩ := ite_gap_ok h
  cases successor with
  | none => cases h
  | some succ =>
  simp only at h
  obtain ⟨rotated, h⟩ := ite_gap_ok h
  obtain ⟨published, h⟩ := ite_gap_ok h
  obtain ⟨noThird, h⟩ := ite_gap_ok h
  obtain ⟨cover, h⟩ := ite_gap_ok h
  obtain ⟨notShared, _⟩ := ite_gap_ok h
  simp only [manualOkBackToA, Bool.not_eq_true', Bool.not_eq_false, Bool.and_eq_true, decide_eq_true_eq] at backToA
  simp only [Bool.not_eq_true', Bool.not_eq_false, Bool.and_eq_true] at verdicts
  simp only [Bool.not_eq_true', Bool.not_eq_false, Bool.and_eq_true, decide_eq_true_eq] at order
  simp only [Bool.not_eq_true', Bool.not_eq_false] at fresh refused cover
  simp only [sessionFresh] at fresh
  simp only [sessionRefused] at refused
  simp only [List.any_eq_true, Bool.and_eq_true, decide_eq_true_eq, not_exists, not_and] at noRotation noThird
  simp only [covered, List.all_eq_true, Bool.or_eq_true, Bool.not_eq_true', decide_eq_false_iff_not,
    List.any_eq_true, Bool.and_eq_true, decide_eq_true_eq] at cover
  refine ⟨noFlight, messageAt, refreshAt, succ, ab, lo, ba, hi, hphase, hab, hba, ?_⟩
  refine ⟨backToA.1.1.1, backToA.1.1.2, backToA.1.2, backToA.2, verdicts.1, verdicts.2, rfl, order.1.1.1, order.1.1.2,
    order.1.2, order.2, ?_, ?_, ?_, ?_, rotated, by simpa using published, ?_, ?_, ?_, ?_⟩
  · cases hstart : a.aSessionStart with
    | none => simp [hstart] at fresh
    | some start => simp [hstart] at fresh; exact ⟨start, rfl, fresh⟩
  · simpa using bound
  · cases hobs : ev.session with
    | refused at_ => simp [hobs] at refused; exact ⟨at_, rfl, refused.1, refused.2⟩
    | _ => simp [hobs] at refused
  · intro t ht ⟨l, u⟩; exact noRotation t ht l u
  · intro r hr ho ⟨l, u⟩; exact noRow r hr ho ⟨l, u⟩
  · intro s hs hv l u
    have inside' : inside s lo hi = true := by simp [inside, l, u]
    exact Decidable.not_not.mp (noThird s hs ⟨⟨hv, inside'⟩, noA s hs hv inside'⟩)
  · intro p hp gap
    rcases cover p hp with far | near
    · exact absurd gap far
    · exact near
  · cases hpi : ev.pi <;> simp_all

/-! Witnesses: the plan's five traces and the Sol-review false passes. -/

open Scenarios

theorem witness_happy_verified : (run initial (happy)).verifiedAt = some completeAt := by decide
theorem witness_reuse_finding : (run initial reuse).finding = some (.forcedRefreshRefused, forcedAt) := by decide
theorem witness_straddle_verified : (run initial straddle).verifiedAt = some completeAt := by decide
theorem witness_prime_pre_switch : (run initial aInsidePrimePreSwitch).finding = some (.identityLeftB, preSwitchAt) := by decide
theorem witness_prime_complete : (run initial aInsidePrimeComplete).finding = some (.identityLeftB, preSwitchAt + 15000) := by decide
theorem witness_prime_restart : (run initial aInsidePrimeRestart).finding = some (.identityLeftB, preSwitchAt) := by decide
theorem witness_in_flight_then_recovered :
    (run initial inFlightThenRecovered).verifiedAt = some (completeAt + 1000) ∧
    (step (run initial refreshedPrefix) ((inFlightThenRecovered).getD 6 (.complete 0 0 evNone))).outcome =
      .notReady .switchInFlight := by decide

/-- Sol HIGH 1: both clients refreshed A; with no observed refusal there is no receipt. -/
theorem false_pass_both_refreshed :
    (run initial bothRefreshed).verifiedAt = none ∧
    (run initial bothRefreshed).closes = [.gap 1 .sessionRefusalUnobserved completeAt] := by decide

theorem false_pass_session_sent : (run initial sessionSent).finding = some (.sessionSentRefresh, completeAt) := by decide

/-- Sol HIGH 1: a session bound to another CODEX_HOME never yields a receipt. -/
theorem false_pass_foreign_home :
    (run initial foreignHome).verifiedAt = none ∧
    (run initial foreignHome).closes = [.gap 1 .aSessionUnbound completeAt] := by decide

/-- Sol HIGH 2: a B→C switch between `--pre-switch` and the locked send makes zero POSTs. -/
theorem interval_ended_zero_posts :
    (step (run initial ((happy).take 3)) (.send 1 (sendFacts { evPre with rows := [rowAB, rowBC] }))).posts = 0 ∧
    (run initial intervalEndedBeforeSend).closes = [.gap 1 .intervalBroken forcedAt] := by decide

/-- Sol MEDIUM: a CAS miss with healthy locks, after `--complete` closed on a finding, writes no attempt key. -/
theorem cas_miss_healthy_locks :
    (run initial casMissHealthyLocks).closes = [.finding 1 .identityLeftB forcedAt] ∧
    (run initial casMissHealthyLocks).attempt = none := by decide

/-- D30: with the locks lost, a restart during the POST leaves the new attempt untouched. -/
theorem cas_miss_lock_lost :
    (run initial casMissLockLost).closes = [.restarted 1 (preSwitchAt + 500)] ∧
    (run initial casMissLockLost).attempt = some (seed 2 (at_ := preSwitchAt + 500)).attempt := by decide

end CodexL13

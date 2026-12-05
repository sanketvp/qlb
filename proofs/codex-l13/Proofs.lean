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

/--
rowBA is the row after rowAB with the earliest publish at or after rowAB's commit: no QLB
publish inside the interval is skipped, and `I` is never empty (D31, D32).
-/
theorem selectBA_spec (ab : Row) (lo : Nat) (rows : List Row) (ba : Row) (hi : Nat)
    (h : selectBA ab lo rows = some (ba, hi)) :
    ba ∈ rows ∧ ab.id < ba.id ∧ ba.publishedAt = some hi ∧ lo ≤ hi ∧
      ∀ r ∈ rows, ab.id < r.id → ∀ p, r.publishedAt = some p → lo ≤ p → hi ≤ p := by
  obtain ⟨mem, key, least⟩ := pickFirst_spec _ _ _ _ h
  simp only [baKey] at key
  split at key
  · rename_i after
    split at key
    · rename_i p hp
      split at key
      · rename_i atOrAfter
        simp at key; subst key
        refine ⟨mem, after, hp, atOrAfter, ?_⟩
        intro r hr later p' hp' le
        exact least r hr p' (by simp [baKey, later, hp', le])
      · simp at key
    · simp at key
  · simp at key

/-- With no rowBA, every row after rowAB that published did so before rowAB's commit. -/
theorem selectBA_none (ab : Row) (lo : Nat) (rows : List Row) (h : selectBA ab lo rows = none) :
    ∀ r ∈ rows, ab.id < r.id → ∀ p, r.publishedAt = some p → p < lo := by
  intro r hr later p hp
  have := pickFirst_none _ _ h r hr
  simp [baKey, later, hp] at this
  omega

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
        f.ev.switchInFlight = false ∧ selectAB a f.ev.rows = some (ab, lo) ∧ selectBA ab lo f.ev.rows = none ∧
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
                    cases hba : selectBA ab lo f.ev.rows <;> simp_all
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

/-- A publish after rowAB's commit ends the B interval, so no C9 POST is admitted after it (Sol review HIGH 2). -/
theorem admit_refuses_after_interval (a : Attempt) (id : Nat) (f : SendFacts) (ab : Row) (lo : Nat) (r : Row) (p : Nat)
    (hab : selectAB a f.ev.rows = some (ab, lo)) (mem : r ∈ f.ev.rows) (later : ab.id < r.id)
    (published : r.publishedAt = some p) (inInterval : lo ≤ p) : admit (some a) id f ≠ none := by
  intro h
  obtain ⟨a', _, ab', lo', same, _, _, _, hab', hba, _⟩ := (admit_iff _ _ _).mp h
  cases same
  rw [hab] at hab'; cases hab'
  have := selectBA_none _ _ _ hba r mem later p published
  omega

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
    step s (.send id now f) = unchanged s (.refused (.c9 .attemptChanged)) := by
  simp [step, openWith_stale s id stale, stale_admit s id f stale]

/-- P4: an answer that is not ok, a finding or a proof-gap (not-ready, refused, inert) changes no state. -/
theorem quiet_keeps_state (s : State) (e : Event) (h : (step s e).outcome.writes = false) :
    (step s e).state = s := by
  cases e <;> simp only [step, beginStep, afterFindings] at h ⊢ <;> (repeat' split) <;>
    simp_all [unchanged, changed, closeFinding, closeGap, Outcome.writes]

/-- Only a send the check admits makes a POST, and it is the only step that does. -/
theorem posts_only_admitted_send (s : State) (e : Event) (h : (step s e).posts ≠ 0) :
    ∃ id now f, e = .send id now f ∧ admit s.attempt id f = none ∧ (step s e).posts = 1 := by
  cases e with
  | send id now f =>
    refine ⟨id, now, f, rfl, ?_⟩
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
    (∀ r ∈ ev.rows, r.outcome = .revertedByCodex → ¬(lo ≤ r.ts ∧ r.ts < intervalEnd ab lo ev.rows now)) ∧
    (∀ s ∈ ev.samples, s.valid = true → inside s lo (intervalEnd ab lo ev.rows now) = true → s.identity ≠ some a.aSlot) ∧
    (∀ o ∈ ev.session, o.sent = true → some o.sessionStart = a.aSessionStart →
      ¬(lo ≤ o.at_ ∧ o.at_ < intervalEnd ab lo ev.rows now)) := by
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
          split at hf
          · cases hf
          · rename_i noSent
            simp only [List.any_eq_true, Bool.and_eq_true, decide_eq_true_eq, not_exists, not_and] at noRow noSample noSent
            exact ⟨fun r hr ho ⟨l, u⟩ => noRow r hr ⟨ho, l⟩ u, fun s hs hv hi => noSample s hs ⟨hv, hi⟩,
              fun o ho hs hst ⟨l, u⟩ => noSent o ho ⟨⟨hs, hst⟩, l⟩ u⟩

/-- P1: `decideL13Receipt` answers ok only when every receipt predicate holds, the Sol-review session predicates included. -/
theorem decide_ok_sound (a : Attempt) (ev : Evidence) (now : Nat) (code : OkCode)
    (h : decideReceipt (some a) ev now = .ok code) :
    ev.switchInFlight = false ∧
    ∃ messageAt sentAt refreshAt successor ab lo ba hi,
      a.phase = .refreshed messageAt sentAt refreshAt (some successor) ∧
      selectAB a ev.rows = some (ab, lo) ∧ selectBA ab lo ev.rows = some (ba, hi) ∧
      ba.manual = true ∧ ba.outcome = .ok ∧ ba.src = some ab.dst ∧ ba.dst = a.aSlot ∧
      quiet ab.verdict = true ∧ quiet ba.verdict = true ∧ ev.stop = none ∧
      lo < a.aJwtExp ∧ a.aJwtExp < messageAt ∧ messageAt + settleMs ≤ sentAt ∧ sentAt ≤ refreshAt ∧ refreshAt < hi ∧
      (∃ start, a.aSessionStart = some start ∧ a.aGrantAt < start) ∧
      a.aSessionBinding = .bound ∧
      (∃ o ∈ ev.session, o.sent = false ∧ some o.sessionStart = a.aSessionStart ∧ o.grantFp = a.aLineageFp ∧
        a.aJwtExp < o.at_ ∧ o.at_ < sentAt) ∧
      (∀ o ∈ ev.session, o.sent = true → some o.sessionStart = a.aSessionStart → ¬(lo ≤ o.at_ ∧ o.at_ < hi)) ∧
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
  · cases h
  rename_i messageAt sentAt refreshAt successor hphase
  split at h
  · cases h
  rename_i ab lo hab
  split at h
  · cases h
  rename_i ba hi hba
  have hEnd : intervalEnd ab lo ev.rows now = hi := by simp [intervalEnd, hba]
  obtain ⟨noFlight, _, noRow, noA, noSent⟩ := findings_clear a ev now ab lo hf hab
  rw [hEnd] at noRow noA noSent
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
  refine ⟨noFlight, messageAt, sentAt, refreshAt, succ, ab, lo, ba, hi, hphase, hab, hba, ?_⟩
  refine ⟨backToA.1.1.1, backToA.1.1.2, backToA.1.2, backToA.2, verdicts.1, verdicts.2, rfl, order.1.1.1.1,
    order.1.1.1.2, order.1.1.2, order.1.2, order.2, ?_, ?_, ?_, noSent, ?_, rotated, by simpa using published,
    ?_, ?_, ?_, ?_⟩
  · cases hstart : a.aSessionStart with
    | none => simp [hstart] at fresh
    | some start => simp [hstart] at fresh; exact ⟨start, rfl, fresh⟩
  · simpa using bound
  · simp only [List.any_eq_true, Bool.and_eq_true, Bool.not_eq_true', decide_eq_true_eq] at refused
    obtain ⟨o, ho, ⟨⟨⟨⟨notSent, sameSession⟩, sameGrant⟩, afterExp⟩, beforeSend⟩⟩ := refused
    exact ⟨o, ho, by simpa using notSent, sameSession, sameGrant, afterExp, beforeSend⟩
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
    (step (run initial ((happy).take 3)) (.send 1 sendAt (sendFacts { evPre with rows := [rowAB, rowBC] }))).posts = 0 ∧
    (run initial intervalEndedBeforeSend).closes = [.gap 1 .intervalBroken forcedAt] := by decide

/-- Sol MEDIUM: a CAS miss with healthy locks, after `--complete` closed on a finding, writes no attempt key. -/
theorem cas_miss_healthy_locks :
    (run initial casMissHealthyLocks).closes = [.finding 1 .identityLeftB forcedAt] ∧
    (run initial casMissHealthyLocks).attempt = none := by decide

/-- D30: with the locks lost, a restart during the POST leaves the new attempt untouched. -/
theorem cas_miss_lock_lost :
    (run initial casMissLockLost).closes = [.restarted 1 (preSwitchAt + 500)] ∧
    (run initial casMissLockLost).attempt = some (seed 2 (at_ := preSwitchAt + 500)).attempt := by decide

/-- Opus review: a fence copy of rowAB's publish does not end `I`, so the A sample after it is a finding. -/
theorem fence_copy_keeps_findings :
    (run initial fenceCopyKeepsFindings).finding = some (.identityLeftB, preSwitchAt) := by decide

/-! The attempt's one POST (Opus and Fable review). -/

def Phase.posted : Phase → Bool
  | .sent _ _ => true
  | .refreshed _ _ _ _ => true
  | _ => false

/-- The state holds a receipt, or an attempt past its admitted send. -/
def advanced (s : State) : Bool := s.verifiedAt.isSome || (s.attempt.map (·.phase.posted)).getD false

theorem openWith_some {s : State} {id : Nat} {a : Attempt} (h : openWith s id = some a) : s.attempt = some a := by
  unfold openWith at h
  cases hs : s.attempt with
  | none => simp [hs] at h
  | some b => by_cases same : b.id = id <;> simp_all

theorem decide_ok_posted {a : Attempt} {ev : Evidence} {now : Nat} {code : OkCode}
    (h : decideReceipt (some a) ev now = .ok code) : a.phase.posted = true := by
  obtain ⟨_, _, _, _, _, _, _, _, _, hphase, _⟩ := decide_ok_sound a ev now code h
  simp [hphase, Phase.posted]

theorem step_advanced (s : State) (e : Event) :
    advanced (step s e).state = true → advanced s = true ∨ (step s e).posts = 1 := by
  cases e with
  | complete id now ev =>
    simp only [step]
    split
    · simp [unchanged]
    · rename_i a ha
      have isOpen := openWith_some ha
      split
      · rename_i c hc
        intro _; left; simp [advanced, isOpen, decide_ok_posted hc]
      all_goals simp_all [advanced, unchanged, closeFinding, closeGap, closeWith]
  | persist id fp now =>
    simp only [step]
    split
    · simp [unchanged]
    · rename_i a ha
      have isOpen := openWith_some ha
      split <;> simp_all [advanced, unchanged, changed, Phase.posted]
  | send id now f =>
    simp only [step]
    split <;> simp_all [unchanged]
  | _ =>
    simp only [step, beginStep, afterFindings]
    (repeat' split) <;>
      simp_all [advanced, unchanged, changed, closeFinding, closeGap, closeWith, start, Seed.attempt, Phase.posted]

/-- The state a trace leaves and the POSTs it made. -/
def runPosts : State → List Event → State × Nat
  | s, [] => (s, 0)
  | s, e :: es => ((runPosts (step s e).state es).1, (step s e).posts + (runPosts (step s e).state es).2)

theorem runPosts_state (s : State) (es : List Event) : (runPosts s es).1 = run s es := by
  induction es generalizing s with
  | nil => simp [runPosts, run]
  | cons e es ih => simp [runPosts, run, ih]

theorem runPosts_advanced (s : State) (es : List Event) (h : advanced (runPosts s es).1 = true) :
    advanced s = true ∨ 0 < (runPosts s es).2 := by
  induction es generalizing s with
  | nil => exact Or.inl (by simpa [runPosts] using h)
  | cons e es ih =>
    simp only [runPosts] at h ⊢
    rcases ih _ h with adv | pos
    · rcases step_advanced s e adv with done | posted
      · exact Or.inl done
      · exact Or.inr (by omega)
    · exact Or.inr (by omega)

/-- A receipt needs an admitted C9 POST: no trace from the initial state verifies with zero POSTs. -/
theorem verified_needs_post (es : List Event) (h : (run initial es).verifiedAt.isSome) :
    0 < (runPosts initial es).2 := by
  rw [← runPosts_state] at h
  rcases runPosts_advanced initial es (by simp [advanced, h]) with done | posted
  · simp [advanced, initial] at done
  · exact posted

/-- An attempt past its send admits no further POST. -/
theorem posted_no_post (s : State) (e : Event) (a : Attempt) (isOpen : s.attempt = some a)
    (posted : a.phase.posted = true) : (step s e).posts = 0 := by
  rcases Nat.eq_zero_or_pos (step s e).posts with zero | pos
  · exact zero
  · obtain ⟨id, now, f, rfl, adm, _⟩ := posts_only_admitted_send s e (by omega)
    obtain ⟨a', m, _, _, same, _, phase, _⟩ := (admit_iff _ _ _).mp adm
    rw [isOpen] at same; cases same
    simp [phase, Phase.posted] at posted

/--
At most one POST per attempt: an attempt past its send never returns to `marked`, the only
phase the send check admits; another POST needs a new `--begin` and `--mark-message`.
-/
theorem posted_never_marked (s : State) (e : Event) (a : Attempt) (isOpen : s.attempt = some a)
    (posted : a.phase.posted = true) (b : Attempt) (hb : (step s e).state.attempt = some b) (m : Nat) :
    b.phase ≠ .marked m := by
  have notBegun : a.phase ≠ .begun := by intro hp; simp [hp, Phase.posted] at posted
  have notMarked : ∀ m', a.phase ≠ .marked m' := by intro m' hp; simp [hp, Phase.posted] at posted
  cases e <;> simp only [step, beginStep, afterFindings, openWith, isOpen] at hb <;> (repeat' split at hb) <;>
    simp_all [unchanged, changed, closeFinding, closeGap, closeWith, start, Seed.attempt, Attempt.sendAt] <;>
    (subst hb; simp)

theorem findings_code (a : Attempt) (ev : Evidence) (now : Nat) (code : Finding)
    (h : findings a ev now = .found code) : code ≠ .forcedRefreshRefused := by
  simp only [findings] at h
  (repeat' split at h) <;> simp_all <;> (subst h; decide)

/-- P2 at the step: a reuse answer closes an attempt only after that attempt's one POST was admitted. -/
theorem forced_refused_needs_sent (s : State) (id now : Nat) (result : Consume) (ev : Evidence)
    (h : (step s (.forced id now result ev)).outcome = .finding .forcedRefreshRefused) :
    ∃ a messageAt sentAt, openWith s id = some a ∧ a.phase = .sent messageAt sentAt := by
  simp only [step] at h
  split at h
  · simp [unchanged] at h
  · rename_i a ha
    split at h
    · split at h
      · rename_i m t hp; exact ⟨a, m, t, ha, hp⟩
      · simp [unchanged] at h
    all_goals
      try simp only [afterFindings] at h
      try split at h
      all_goals first
        | (simp [unchanged, closeGap] at h; done)
        | (rename_i code hf; simp [closeFinding] at h; exact absurd h (findings_code a ev now code hf))
        | simp_all [unchanged]

end CodexL13

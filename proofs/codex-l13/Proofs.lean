import Model
import Scenarios

namespace CodexL13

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
rowBA is the row after rowAB with the earliest publish after rowAB's commit: no QLB
publish inside the interval is skipped, and `I` is never empty.
-/
theorem selectBA_spec (ab : Row) (lo : Nat) (rows : List Row) (ba : Row) (hi : Nat)
    (h : selectBA ab lo rows = some (ba, hi)) :
    ba ∈ rows ∧ ab.id < ba.id ∧ ba.publishedAt = some hi ∧ lo < hi ∧
      ∀ r ∈ rows, ab.id < r.id → ∀ p, r.publishedAt = some p → lo < p → hi ≤ p := by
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

/-- With no rowBA, every row after rowAB that published did so at or before rowAB's commit. -/
theorem selectBA_none (ab : Row) (lo : Nat) (rows : List Row) (h : selectBA ab lo rows = none) :
    ∀ r ∈ rows, ab.id < r.id → ∀ p, r.publishedAt = some p → p ≤ lo := by
  intro r hr later p hp
  have := pickFirst_none _ _ h r hr
  simp [baKey, later, hp] at this
  omega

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

theorem admit_iff (attempt : Option Attempt) (id : Nat) (f : SendFacts) :
    admit attempt id f = none ↔
      ∃ a messageAt ab lo, attempt = some a ∧ a.id = id ∧ a.phase = .marked messageAt ∧
        f.ev.switchInFlight = false ∧ selectAB a f.ev.rows = some (ab, lo) ∧ selectBA ab lo f.ev.rows = none ∧
        f.liveIdentity = some ab.dst ∧ f.activeLogin = some ab.dst ∧
        f.freshFp = f.expectedFp ∧ f.expectedFp = a.aLineageFp ∧ messageAt + settleMs ≤ f.now := by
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
          rename_i settled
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
                      hab, ?_, live.1, live.2, fps.1, fps.2, by omega⟩
                    cases hba : selectBA ab lo f.ev.rows <;> simp_all
        · simp at h
  · rintro ⟨a, messageAt, ab, lo, rfl, rfl, phase, noFlight, hab, hba, live, active, fresh, expected, settled⟩
    simp [admit, phase, noFlight, hab, hba, live, active, fresh, expected, Nat.not_lt.mpr settled]

/-- An admitted send never refreshes the active login: the live file and `active_login` are B, not A. -/
theorem admitted_a_not_active (a : Attempt) (id : Nat) (f : SendFacts)
    (h : admit (some a) id f = none) : f.activeLogin ≠ some a.aSlot ∧ f.liveIdentity ≠ some a.aSlot := by
  obtain ⟨a', _, ab, lo, same, _, _, _, hab, _, live, active, _, _⟩ := (admit_iff _ _ _).mp h
  cases same
  have := (selectAB_spec _ _ _ _ hab).2.2.2.2.1
  constructor <;> simp_all

/-- While any switch journal or fence exists, no C9 POST is admitted. -/
theorem admit_refuses_in_flight (attempt : Option Attempt) (id : Nat) (f : SendFacts)
    (flight : f.ev.switchInFlight = true) : admit attempt id f ≠ none := by
  intro h
  obtain ⟨_, _, _, _, _, _, _, noFlight, _⟩ := (admit_iff _ _ _).mp h
  simp_all

/-- A publish after rowAB's commit ends the B interval, so no C9 POST is admitted after it. -/
theorem admit_refuses_after_interval (a : Attempt) (id : Nat) (f : SendFacts) (ab : Row) (lo : Nat) (r : Row) (p : Nat)
    (hab : selectAB a f.ev.rows = some (ab, lo)) (mem : r ∈ f.ev.rows) (later : ab.id < r.id)
    (published : r.publishedAt = some p) (inInterval : lo < p) : admit (some a) id f ≠ none := by
  intro h
  obtain ⟨a', _, ab', lo', same, _, _, _, hab', hba, _⟩ := (admit_iff _ _ _).mp h
  cases same
  rw [hab] at hab'; cases hab'
  have := selectBA_none _ _ _ hba r mem later p published
  omega

def Outcome.writes : Outcome → Bool
  | .ok _ => true
  | .finding _ => true
  | .gap _ => true
  | _ => false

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

@[simp] theorem Attempt.settle_id (a : Attempt) : a.settle.id = a.id := by
  unfold Attempt.settle; split <;> rfl

@[simp] theorem Attempt.settle_aLineageFp (a : Attempt) : a.settle.aLineageFp = a.aLineageFp := by
  unfold Attempt.settle; split <;> rfl

@[simp] theorem findings_settle (a : Attempt) (ev : Evidence) (now : Nat) : findings a.settle ev now = findings a ev now := by
  unfold Attempt.settle; split <;> rfl

@[simp] theorem State.settle_verifiedAt (s : State) (id : Nat) : (s.settle id).verifiedAt = s.verifiedAt := by
  unfold State.settle; split <;> rfl

@[simp] theorem State.settle_finding (s : State) (id : Nat) : (s.settle id).finding = s.finding := by
  unfold State.settle; split <;> rfl

@[simp] theorem State.settle_closes (s : State) (id : Nat) : (s.settle id).closes = s.closes := by
  unfold State.settle; split <;> rfl

theorem settle_open (s : State) (a : Attempt) (h : s.attempt = some a) :
    openWith (s.settle a.id) a.id = some a.settle := by
  simp [State.settle, openWith, h]

theorem settle_stale (s : State) (id : Nat) (stale : Stale s id) : s.settle id = s := by
  simp [State.settle, openWith_stale s id stale]

/-- An event carrying an attempt id that is not the open attempt writes no attempt key and sends nothing. -/
theorem stale_event_inert (s : State) (id now fp : Nat) (gone bLive : Bool) (ev : Evidence) (result : Consume)
    (f : SendFacts) (t : Transport) (stale : Stale s id) :
    step s (.mark id now gone ev) = unchanged s .inert ∧
    step s (.preSwitch id now bLive ev) = unchanged s .inert ∧
    step s (.persist id fp now) = unchanged s .inert ∧
    step s (.forced id now result ev) = unchanged s .inert ∧
    step s (.complete id now ev) = unchanged s .inert ∧
    step s (.transport id t) = unchanged s .inert ∧
    step s (.send id f) = unchanged s (.refused (.c9 .attemptChanged)) := by
  simp [step, settle_stale s id stale, openWith_stale s id stale, stale_admit s id f stale]

/--
An answer that is not ok, a finding or a proof-gap (not-ready, refused, inert) changes no state,
except that a forced-refresh answer records `unknown` for a send with no transport outcome.
-/
theorem quiet_keeps_state (s : State) (e : Event) (h : (step s e).outcome.writes = false) :
    (step s e).state = s ∨ ∃ id now result ev, e = .forced id now result ev ∧ (step s e).state = s.settle id := by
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

/-- The receipt is never removed or replaced. -/
theorem verified_kept (s : State) (e : Event) (t : Nat) (h : s.verifiedAt = some t) :
    (step s e).state.verifiedAt = some t := by
  cases e <;> simp only [step, beginStep, afterFindings] <;> (repeat' split) <;>
    simp_all [unchanged, changed, closeFinding, closeGap, closeWith]

/-- After the receipt, `--begin` refuses and writes nothing. -/
theorem begin_after_verified (s : State) (id : Nat) (restart : Bool) (snap : Snapshot) (ev : Evidence)
    (h : s.verifiedAt.isSome) :
    ∃ r, step s (.begin id restart snap ev) = unchanged s (.refused r) := by
  simp only [step, beginStep]
  split
  · exact ⟨_, rfl⟩
  · exact ⟨_, rfl⟩

/-- A finding is never removed or replaced. -/
theorem finding_kept (s : State) (e : Event) (x : Finding × Nat) (h : s.finding = some x) :
    (step s e).state.finding = some x := by
  cases e <;> simp only [step, beginStep, afterFindings] <;> (repeat' split) <;>
    simp_all [unchanged, changed, closeFinding, closeGap, closeWith]

/-- After a finding, `--begin` refuses and writes nothing. -/
theorem begin_after_finding (s : State) (id : Nat) (restart : Bool) (snap : Snapshot) (ev : Evidence)
    (h : s.finding.isSome) :
    ∃ r, step s (.begin id restart snap ev) = unchanged s (.refused r) := by
  simp only [step, beginStep]
  split
  · exact ⟨_, rfl⟩
  · split
    · exact ⟨_, rfl⟩
    · exact ⟨_, rfl⟩

def openAt (s : State) (a : Attempt) : Prop := s.attempt = some a

theorem openWith_self (s : State) (a : Attempt) (h : openAt s a) : openWith s a.id = some a := by
  simp [openWith, openAt] at *; simp [h]

/-- While no switch is in flight and a finding holds, every evaluation that could close or wait closes as that finding. -/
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
  · have settled := settle_open s a isOpen
    rintro result (⟨_, hc⟩ | ⟨_, hc⟩ | ⟨_, hc⟩) <;> simp [step, settled, hc, afterFindings, found, closeFinding]

/-- At `--begin --restart`, an open attempt with a finding closes as that finding, never as restarted. -/
theorem restart_findings_first (s : State) (a : Attempt) (id : Nat) (snap : Snapshot) (ev : Evidence)
    (code : Finding) (isOpen : openAt s a) (found : findings a ev snap.now = .found code)
    (noGate : ((beginRefusal snap).map BeginRefusal.isGate).getD false = false) (notVerified : s.verifiedAt = none)
    (noFinding : s.finding = none) :
    (step s (.begin id true snap ev)).outcome = .finding code := by
  simp [openAt] at isOpen
  simp [step, beginStep, noGate, notVerified, noFinding, isOpen, afterFindings, found, closeFinding]

/--
While a switch journal or fence exists, every evaluation answers switch-in-flight and changes
nothing; a forced answer records only that its send's transport has ended.
-/
theorem in_flight_not_ready (s : State) (a : Attempt) (ev : Evidence) (now : Nat)
    (isOpen : openAt s a) (flight : ev.switchInFlight = true) :
    step s (.complete a.id now ev) = unchanged s (.notReady .switchInFlight) ∧
    (∀ bLive, step s (.preSwitch a.id now bLive ev) = unchanged s (.notReady .switchInFlight)) ∧
    (a.phase = .begun → step s (.mark a.id now true ev) = unchanged s (.notReady .switchInFlight)) ∧
    (∀ result, (∃ g, classify result a.aLineageFp = .gap g) ∨ (∃ c, classify result a.aLineageFp = .ok c) ∨
      (∃ n, classify result a.aLineageFp = .notReady n) →
      step s (.forced a.id now result ev) = unchanged (s.settle a.id) (.notReady .switchInFlight)) := by
  have self := openWith_self s a isOpen
  have inFlight : findings a ev now = .inFlight := by simp [findings, flight]
  refine ⟨?_, ?_, ?_, ?_⟩
  · simp [step, self, decideReceipt, inFlight]
  · intro bLive; simp [step, self, afterFindings, inFlight]
  · intro begun; simp [step, self, begun, afterFindings, inFlight]
  · have settled := settle_open s a isOpen
    rintro result (⟨_, hc⟩ | ⟨_, hc⟩ | ⟨_, hc⟩) <;> simp [step, settled, hc, afterFindings, inFlight]

/-- At `--begin --restart`, nothing is closed while a switch is in flight. -/
theorem restart_in_flight (s : State) (a : Attempt) (id : Nat) (snap : Snapshot) (ev : Evidence)
    (isOpen : openAt s a) (flight : ev.switchInFlight = true)
    (noGate : ((beginRefusal snap).map BeginRefusal.isGate).getD false = false) (notVerified : s.verifiedAt = none)
    (noFinding : s.finding = none) :
    step s (.begin id true snap ev) = unchanged s (.notReady .switchInFlight) := by
  simp [openAt] at isOpen
  simp [step, beginStep, noGate, notVerified, noFinding, isOpen, afterFindings, findings, flight]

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
    (∀ o ∈ ev.session, o.sent = true → some o.sessionStart = a.aSessionStart → o.grantFp = a.aLineageFp →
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
              fun o ho hs hst hg ⟨l, u⟩ => noSent o ho ⟨⟨⟨hs, hst⟩, hg⟩, l⟩ u⟩

/-- `decideL13Receipt` answers ok only when every receipt predicate holds, the session predicates included. -/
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
      (∀ o ∈ ev.session, o.sent = true → some o.sessionStart = a.aSessionStart → o.grantFp = a.aLineageFp →
        ¬(lo ≤ o.at_ ∧ o.at_ < hi)) ∧
      (∀ t ∈ ev.aLineage, ¬(a.beginAt ≤ t ∧ t ≤ lo)) ∧
      successor ≠ a.aLineageFp ∧ ba.publishedFp = some successor ∧
      (∀ r ∈ ev.rows, r.outcome = .revertedByCodex → ¬(lo ≤ r.ts ∧ r.ts < hi)) ∧
      (∀ s ∈ ev.samples, s.valid = true → lo ≤ s.readStart → s.readEnd < hi → s.identity = some ab.dst) ∧
      (∀ p ∈ coveragePoints ev.samples lo hi, p + maxGapMs < hi →
        ∃ q ∈ coveragePoints ev.samples lo hi, p < q ∧ q ≤ p + maxGapMs) ∧
      ev.pi = .separate ∧ hi ≤ ev.sessionCoveredTo := by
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
  obtain ⟨logCovered, h⟩ := ite_notReady_ok h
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
    ?_, ?_, ?_, ?_, by omega⟩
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

def runPosts : State → List Event → State × Nat
  | s, [] => (s, 0)
  | s, e :: es => ((runPosts (step s e).state es).1, (step s e).posts + (runPosts (step s e).state es).2)

/-- Every admitted send of the current attempt, newest first, with the outcome first recorded for it. -/
abbrev Ledger := List (Nat × Option Transport)

/-- Sends that may have reached the provider: each whose outcome is not `notSent`, one with no outcome yet included. -/
def reaching (L : Ledger) : Nat := (L.filter (fun r => decide (r.2 ≠ some .notSent))).length

/-- The newest send takes an outcome only while it has none, and only for its own attempt id. -/
def Ledger.settle (L : Ledger) (id : Nat) (t : Transport) : Ledger :=
  match L with
  | (i, none) :: rest => if i = id then (i, some t) :: rest else L
  | _ => L

/--
The ledger after one step. `--begin` that opens an attempt starts an empty one; an admitted send is
added with no outcome; a transport outcome is recorded for the newest send; a persist or a forced
answer proves nothing about the transport, so it records `unknown`. Nothing overwrites an outcome.
-/
def record (L : Ledger) (s : State) (e : Event) : Ledger :=
  match e with
  | .begin .. => if (step s e).outcome = .ok .begun then [] else L
  | .send id _ => if (step s e).posts = 1 then (id, none) :: L else L
  | .transport id t => L.settle id t
  | .persist id _ _ => L.settle id .unknown
  | .forced id _ _ _ => L.settle id .unknown
  | _ => L

def runLedger : State → Ledger → List Event → State × Ledger
  | s, L, [] => (s, L)
  | s, L, e :: es => runLedger (step s e).state (record L s e) es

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

/-- Both clients refreshed A; with no observed refusal there is no receipt. -/
theorem false_pass_both_refreshed :
    (run initial bothRefreshed).verifiedAt = none ∧
    (run initial bothRefreshed).closes = [.gap 1 .sessionRefusalUnobserved completeAt] := by decide

theorem false_pass_session_sent : (run initial sessionSent).finding = some (.sessionSentRefresh, completeAt) := by decide

/-- A session bound to another CODEX_HOME never yields a receipt: `--begin` refuses it and opens nothing. -/
theorem false_pass_foreign_home :
    (step initial ((foreignHome).getD 0 (.transport 0 .notSent))).outcome = .refused (.begin .aSessionUnbound) ∧
    (run initial foreignHome).verifiedAt = none ∧ (run initial foreignHome).attempt = none ∧
    (run initial foreignHome).closes = [] := by decide

/-- A B→C switch between `--pre-switch` and the locked send makes zero POSTs. -/
theorem interval_ended_zero_posts :
    (step (run initial ((happy).take 3)) (.send 1 (sendFacts { evPre with rows := [rowAB, rowBC] }))).posts = 0 ∧
    (run initial intervalEndedBeforeSend).closes = [.gap 1 .intervalBroken forcedAt] := by decide

/-- The send's own check holds the 60 s settle: a send 1 ms early makes no POST and leaves the attempt marked. -/
theorem settle_zero_posts :
    let early := step (run initial ((happy).take 3)) (.send 1 { sendFacts with now := markAt + settleMs - 1 })
    early.posts = 0 ∧ early.outcome = .refused (.c9 .messageTooRecent) ∧
      early.state = run initial ((happy).take 3) := by decide

/-- A CAS miss with healthy locks, after `--complete` closed on a finding, writes no attempt key. -/
theorem cas_miss_healthy_locks :
    (run initial casMissHealthyLocks).closes = [.finding 1 .identityLeftB forcedAt] ∧
    (run initial casMissHealthyLocks).attempt = none := by decide

/-- With the locks lost, a restart during the POST leaves the new attempt untouched. -/
theorem cas_miss_lock_lost :
    (run initial casMissLockLost).closes = [.restarted 1 (preSwitchAt + 500)] ∧
    (run initial casMissLockLost).attempt = some ((snapAt (preSwitchAt + 500)).attempt 2) := by decide

/-- A 429 after the send is terminal: the retry is refused with no POST, and only `--begin --restart` goes on. -/
theorem http_transient_zero_retry_posts :
    (step (run initial ((httpTransientThenRetry).take 4)) (.forced 1 forcedAt .transient evPre)).outcome =
      .refused .restartRequired ∧
    (runPosts initial httpTransientThenRetry).2 = 1 ∧
    (step (run initial ((httpTransientThenRetry).take 6)) (.send 1 { sendFacts with now := forcedAt + 1000 })).outcome =
      .refused (.c9 .notMarked) := by decide

/-- Sol's trace: a `not-sent` after the 429's restart-required is refused, and the retry makes no POST. -/
theorem not_sent_after_restart_required_refused :
    (step (run initial ((notSentAfterRestartRequired).take 5)) (.transport 1 .notSent)).outcome = .refused .noPendingSend ∧
    (step (run initial ((notSentAfterRestartRequired).take 7)) (.send 1 { sendFacts with now := forcedAt + 1000 })).outcome =
      .refused (.c9 .notMarked) ∧
    (runPosts initial notSentAfterRestartRequired).2 = 1 ∧
    (runLedger initial [] notSentAfterRestartRequired).2 = [(1, some .unknown)] := by decide

/-- A `not-sent` for a send whose 429 was recorded is refused, and the retry makes no POST. -/
theorem not_sent_after_reached_refused :
    (step (run initial ((notSentAfterReached).take 4)) (.transport 1 (.reached 429))).outcome = .ok .outcomeRecorded ∧
    (step (run initial ((notSentAfterReached).take 6)) (.transport 1 .notSent)).outcome = .refused .noPendingSend ∧
    (step (run initial ((notSentAfterReached).take 8)) (.send 1 { sendFacts with now := forcedAt + 1000 })).outcome =
      .refused (.c9 .notMarked) ∧
    (runPosts initial notSentAfterReached).2 = 1 ∧
    (runLedger initial [] notSentAfterReached).2 = [(1, some (.reached 429))] := by decide

/--
A proven no-send rearms the attempt: exactly one more send is admitted, it is the one that reaches
the provider, and the receipt follows. Two sends were admitted; one may have reached the provider.
-/
theorem not_sent_rearms_one_post :
    (step (run initial ((notSentThenRetry).take 4)) (.transport 1 .notSent)).outcome = .ok .released ∧
    (run initial notSentThenRetry).verifiedAt = some completeAt ∧ (runPosts initial notSentThenRetry).2 = 2 ∧
    (runLedger initial [] notSentThenRetry).2 = [(1, some (.reached 200)), (1, some .notSent)] ∧
    reaching (runLedger initial [] notSentThenRetry).2 = 1 ∧
    (step (run initial ((notSentThenRetry).take 9)) (.transport 1 .notSent)).outcome = .refused .noPendingSend ∧
    (step (run initial ((notSentThenRetry).take 9)) (.send 1 { sendFacts with now := forcedAt + 1000 })).outcome =
      .refused (.c9 .notMarked) := by decide

/--
An outcome the transport cannot place (it threw after connecting) keeps the attempt sent; consume's
`spend-held` answer closes it as a proof-gap, and nothing resends the held token.
-/
theorem unknown_spend_held_never_resent :
    (run initial unknownThenSpendHeld).closes = [.gap 1 .aSpendHeld forcedAt] ∧
    (step (run initial ((unknownThenSpendHeld).take 6)) (.transport 1 .notSent)).outcome = .inert ∧
    (runPosts initial unknownThenSpendHeld).2 = 1 ∧
    (runLedger initial [] unknownThenSpendHeld).2 = [(1, some .unknown)] := by decide

/-- A session log read that stops before rowBA's publish never verifies; the covering read finds the send. -/
theorem false_pass_stale_session_log :
    (step (run initial refreshedPrefix) (.complete 1 completeAt { evFull with sessionCoveredTo := forcedAt + 1000 })).outcome =
      .notReady .sessionLogBehind ∧
    (run initial staleSessionLog).verifiedAt = none ∧
    (run initial staleSessionLog).finding = some (.sessionSentRefresh, completeAt + 1000) := by decide

/-- The happy witness's `--begin` runs inside the 10 to 45 minute window. -/
theorem witness_inside_window :
    beginRefusal (snapAt beginAt) = none ∧ beginMinMs ≤ aJwtExp - beginAt ∧ aJwtExp - beginAt ≤ beginMaxMs := by decide

/-- A fence copy of rowAB's publish does not end `I`, so the A sample after it is a finding. -/
theorem fence_copy_keeps_findings :
    (run initial fenceCopyKeepsFindings).finding = some (.identityLeftB, preSwitchAt) := by decide

def Phase.posted : Phase → Bool
  | .sent _ _ _ => true
  | .refreshed _ _ _ _ => true
  | _ => false

def advanced (s : State) : Bool := s.verifiedAt.isSome || (s.attempt.map (·.phase.posted)).getD false

theorem openWith_some {s : State} {id : Nat} {a : Attempt} (h : openWith s id = some a) : s.attempt = some a := by
  unfold openWith at h
  cases hs : s.attempt with
  | none => simp [hs] at h
  | some b => by_cases same : b.id = id <;> simp_all

theorem Attempt.settle_posted (a : Attempt) : a.settle.phase.posted = a.phase.posted := by
  unfold Attempt.settle; split <;> simp_all [Phase.posted]

theorem advanced_settle (s : State) (id : Nat) : advanced (s.settle id) = advanced s := by
  unfold State.settle
  split
  · rename_i a ha
    simp [advanced, openWith_some ha, Attempt.settle_posted]
  · rfl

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
  | send id f =>
    simp only [step]
    split <;> simp_all [unchanged]
  | transport id t =>
    simp only [step]
    split
    · simp [unchanged]
    · rename_i a ha
      have isOpen := openWith_some ha
      split <;> simp_all [advanced, unchanged, changed, Phase.posted]
  | forced id now result ev =>
    rw [← advanced_settle s id]
    simp only [step, afterFindings]
    generalize s.settle id = st
    (repeat' split) <;> simp_all [advanced, unchanged, closeFinding, closeGap, closeWith]
  | _ =>
    simp only [step, beginStep, afterFindings]
    (repeat' split) <;>
      simp_all [advanced, unchanged, changed, closeFinding, closeGap, closeWith, start, Snapshot.attempt, Phase.posted]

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
  · obtain ⟨id, f, rfl, adm, _⟩ := posts_only_admitted_send s e (by omega)
    obtain ⟨a', m, _, _, same, _, phase, _⟩ := (admit_iff _ _ _).mp adm
    rw [isOpen] at same; cases same
    simp [phase, Phase.posted] at posted

/--
An attempt past its send returns to `marked`, the only phase the send check admits, only through a
`notSent` outcome for that attempt, and only while its send has no outcome: never after a refresh,
a recorded outcome such as a 429, or a forced answer.
-/
theorem posted_marked_only_by_not_sent (s : State) (e : Event) (a : Attempt) (isOpen : s.attempt = some a)
    (posted : a.phase.posted = true) (b : Attempt) (hb : (step s e).state.attempt = some b) (m : Nat)
    (marked : b.phase = .marked m) :
    e = .transport a.id .notSent ∧ ∃ t, a.phase = .sent m t none := by
  have notBegun : a.phase ≠ .begun := by intro hp; simp [hp, Phase.posted] at posted
  have notMarked : ∀ m', a.phase ≠ .marked m' := by intro m' hp; simp [hp, Phase.posted] at posted
  cases e with
  | transport id t =>
    simp only [step] at hb
    split at hb
    · simp [unchanged, isOpen] at hb; subst hb; exact absurd marked (notMarked m)
    · rename_i a' ha'
      have same := openWith_some ha'
      rw [isOpen] at same; cases same
      have sameId : a.id = id := by simp [openWith, isOpen] at ha'; exact ha'
      split at hb
      · rename_i m' t' hp
        simp [changed] at hb; subst hb; simp at marked; subst marked
        exact ⟨by rw [sameId], t', hp⟩
      · simp [changed] at hb; subst hb; simp at marked
      · simp [unchanged, isOpen] at hb; subst hb; exact absurd marked (notMarked m)
  | forced id now result ev =>
    exfalso
    have hst : ∀ c, (s.settle id).attempt = some c → c.phase.posted = true := by
      intro c hc
      unfold State.settle at hc
      split at hc
      · rename_i a' ha'
        simp at hc; subst hc
        have same := openWith_some ha'
        rw [isOpen] at same; cases same
        rw [Attempt.settle_posted]; exact posted
      · rw [isOpen] at hc; cases hc; exact posted
    simp only [step, afterFindings] at hb
    generalize s.settle id = st at hb hst
    have keep : b.phase.posted = true := by
      (repeat' split at hb) <;> simp_all [unchanged, closeFinding, closeGap, closeWith]
    simp [marked, Phase.posted] at keep
  | _ =>
    simp only [step, beginStep, afterFindings, openWith, isOpen] at hb <;>
    (repeat' split at hb) <;>
    simp_all [unchanged, changed, closeFinding, closeGap, closeWith, start, Snapshot.attempt, Attempt.sendAt] <;>
    (subst hb; simp_all)

def Phase.unsent : Phase → Bool
  | .begun => true
  | .marked _ => true
  | _ => false

/--
The ledger invariant: at most one send may have reached the provider; none while the open attempt
can still send; and while its send has no outcome, that send is the newest in the ledger.
-/
def Inv (s : State) (L : Ledger) : Prop :=
  reaching L ≤ 1 ∧ ∀ a, s.attempt = some a →
    (a.phase.unsent = true → reaching L = 0) ∧
    (∀ m t, a.phase = .sent m t none → reaching L = 1 ∧ L.head? = some (a.id, none))

theorem inv_initial : Inv initial [] := by simp [Inv, initial, reaching]

theorem reaching_cons (i : Nat) (o : Option Transport) (L : Ledger) :
    reaching ((i, o) :: L) = reaching L + (if o = some .notSent then 0 else 1) := by
  by_cases h : o = some .notSent <;> simp [reaching, h]

theorem settle_le (L : Ledger) (id : Nat) (t : Transport) : reaching (L.settle id t) ≤ reaching L := by
  unfold Ledger.settle
  split
  · split
    · rw [reaching_cons, reaching_cons]; split <;> simp
    · exact Nat.le_refl _
  · exact Nat.le_refl _

theorem settle_zero (L : Ledger) (id : Nat) (t : Transport) (h : reaching L = 0) : L.settle id t = L := by
  unfold Ledger.settle
  split
  · rw [reaching_cons] at h; simp at h
  · rfl

theorem settle_other (L : Ledger) (id i : Nat) (t : Transport) (h : L.head? = some (i, none)) (ne : i ≠ id) :
    L.settle id t = L := by
  cases L with
  | nil => simp at h
  | cons r rest => simp at h; subst h; simp [Ledger.settle, ne]

theorem settle_head (L : Ledger) (id : Nat) (t : Transport) (h : L.head? = some (id, none)) :
    L.settle id t = (id, some t) :: L.tail := by
  cases L with
  | nil => simp at h
  | cons r rest => simp at h; subst h; simp [Ledger.settle]

theorem inv_closed {s : State} {L : Ledger} (h : Inv s L) {st : State} (none : st.attempt = none) : Inv st L :=
  ⟨h.1, fun a ha => by simp [none] at ha⟩

theorem inv_kept {s : State} {L : Ledger} (h : Inv s L) {st : State} (kept : st = s ∨ st.attempt = none) : Inv st L := by
  rcases kept with same | none
  · exact same ▸ h
  · exact inv_closed h none

/-- An outcome for an id whose send is not the open, unanswered one leaves the invariant in place. -/
theorem inv_settle_other {s : State} {L : Ledger} (h : Inv s L) (id : Nat) (t : Transport)
    (away : ∀ a, s.attempt = some a → a.id = id → ∀ m t', a.phase ≠ .sent m t' none) :
    Inv s (L.settle id t) := by
  refine ⟨Nat.le_trans (settle_le L id t) h.1, fun a ha => ?_⟩
  obtain ⟨unsent, pending⟩ := h.2 a ha
  refine ⟨fun hu => by rw [settle_zero L id t (unsent hu)]; exact unsent hu, fun m t' hp => ?_⟩
  obtain ⟨one, head⟩ := pending m t' hp
  have ne : a.id ≠ id := fun eq => away a ha eq m t' hp
  rw [settle_other L id a.id t head ne]
  exact ⟨one, head⟩

theorem away_of_none {s : State} {id : Nat} (h : openWith s id = none) :
    ∀ a, s.attempt = some a → a.id = id → ∀ m t', a.phase ≠ .sent m t' none := by
  intro a ha eq
  simp [openWith, ha, eq] at h

theorem inv_after {s : State} {L : Ledger} {a : Attempt} {ev : Evidence} {now : Nat} {next : Unit → Result}
    (h : Inv s L) (hn : Inv (next ()).state L ∧ (next ()).posts = 0) :
    Inv (afterFindings s a ev now next).state L ∧ (afterFindings s a ev now next).posts = 0 := by
  unfold afterFindings
  split
  · exact ⟨h, rfl⟩
  · exact ⟨inv_closed h (by simp [closeFinding, closeWith]), rfl⟩
  · exact hn

theorem inv_begin (s : State) (L : Ledger) (id : Nat) (restart : Bool) (snap : Snapshot) (ev : Evidence) (h : Inv s L) :
    Inv (step s (.begin id restart snap ev)).state (record L s (.begin id restart snap ev)) ∧
    (step s (.begin id restart snap ev)).posts = 0 := by
  have opened : Inv (start (match s.attempt with
      | some a => closeWith s (.restarted a.id snap.now)
      | none => s) (snap.attempt id)) [] := by
    refine ⟨by simp [reaching], fun a ha => ?_⟩
    simp [start] at ha; subst ha
    simp [Snapshot.attempt, Phase.unsent, reaching]
  simp only [record, step, beginStep]
  (repeat' split) <;> simp_all [unchanged, changed] <;>
    first
      | exact opened
      | exact inv_closed h (by simp [closeFinding, closeWith])
      | (simp [afterFindings] at *; (repeat' split) <;> simp_all [unchanged, closeFinding, closeWith] <;>
          first | exact opened | exact inv_closed h (by simp) | exact h)

theorem inv_mark (s : State) (L : Ledger) (id now : Nat) (gone : Bool) (ev : Evidence) (h : Inv s L) :
    Inv (step s (.mark id now gone ev)).state (record L s (.mark id now gone ev)) ∧
    (step s (.mark id now gone ev)).posts = 0 := by
  simp only [record, step]
  split
  · exact ⟨h, rfl⟩
  · rename_i a ha
    have isOpen := openWith_some ha
    split
    · rename_i begun
      split
      · exact inv_after h ⟨inv_closed h (by simp [closeGap, closeWith]), rfl⟩
      · split
        · exact ⟨h, rfl⟩
        · have zero := (h.2 a isOpen).1 (by simp [begun, Phase.unsent])
          refine ⟨⟨h.1, fun b hb => ?_⟩, rfl⟩
          simp [changed] at hb
          subst hb
          simp [Phase.unsent, zero]
    · exact ⟨h, rfl⟩

theorem inv_preSwitch (s : State) (L : Ledger) (id now : Nat) (bLive : Bool) (ev : Evidence) (h : Inv s L) :
    Inv (step s (.preSwitch id now bLive ev)).state (record L s (.preSwitch id now bLive ev)) ∧
    (step s (.preSwitch id now bLive ev)).posts = 0 := by
  simp only [record, step]
  split
  · exact ⟨h, rfl⟩
  · exact inv_after h (by split <;> (try split) <;> (try split) <;> (try split) <;> exact ⟨h, rfl⟩)

theorem inv_send (s : State) (L : Ledger) (id : Nat) (f : SendFacts) (h : Inv s L) :
    Inv (step s (.send id f)).state (record L s (.send id f)) ∧ ((step s (.send id f)).posts = 1 → reaching L = 0) := by
  rcases Option.eq_none_or_eq_some (admit s.attempt id f) with adm | ⟨r, adm⟩
  · obtain ⟨a, m, _, _, same, sameId, phase, _⟩ := (admit_iff _ _ _).mp adm
    have zero : reaching L = 0 := (h.2 a same).1 (by simp [phase, Phase.unsent])
    simp only [record, step, adm, ↓reduceIte]
    refine ⟨⟨by simp [reaching_cons, zero], fun b hb => ?_⟩, fun _ => zero⟩
    simp [same, Attempt.sendAt, phase] at hb
    subst hb
    simp [Phase.unsent, reaching_cons, zero, sameId]
  · simp only [record, step, adm]
    exact ⟨by simpa [unchanged] using h, by simp [unchanged]⟩

theorem openWith_id {s : State} {id : Nat} {a : Attempt} (h : openWith s id = some a) : a.id = id := by
  unfold openWith at h
  split at h
  · split at h
    · simp at h; subst h; assumption
    · simp at h
  · simp at h

theorem tail_zero {L : Ledger} {id : Nat} (one : reaching L = 1) (head : L.head? = some (id, none)) :
    reaching L.tail = 0 := by
  cases L with
  | nil => simp at head
  | cons r rest => simp at head; subst head; rw [reaching_cons] at one; simpa using one

theorem inv_transport (s : State) (L : Ledger) (id : Nat) (t : Transport) (h : Inv s L) :
    Inv (step s (.transport id t)).state (record L s (.transport id t)) ∧ (step s (.transport id t)).posts = 0 := by
  simp only [record]
  rcases ho : openWith s id with _ | a
  · simp only [step, ho]
    exact ⟨inv_settle_other h id t (away_of_none ho), rfl⟩
  · have isOpen := openWith_some ho
    have sameId := openWith_id ho
    by_cases pending : ∃ m sentAt, a.phase = .sent m sentAt none
    · obtain ⟨m, sentAt, hp⟩ := pending
      obtain ⟨one, head⟩ := (h.2 a isOpen).2 m sentAt hp
      rw [sameId] at head
      have tail0 := tail_zero one head
      rw [settle_head L id t head]
      cases t <;> simp only [step, ho, hp] <;> refine ⟨⟨by simp [reaching_cons, tail0], fun b hb => ?_⟩, rfl⟩ <;>
        simp [changed] at hb <;> subst hb <;> simp [Phase.unsent, reaching_cons, tail0]
    · have kept : step s (.transport id t) = unchanged s (.refused .noPendingSend) := by
        simp only [step, ho]
        split
        · exact absurd ⟨_, _, ‹a.phase = _›⟩ pending
        · exact absurd ⟨_, _, ‹a.phase = _›⟩ pending
        · rfl
      rw [kept]
      refine ⟨inv_settle_other h id t ?_, rfl⟩
      intro b hb _ m' t' hp
      rw [isOpen] at hb; cases hb
      exact pending ⟨m', t', hp⟩

theorem inv_persist (s : State) (L : Ledger) (id fp now : Nat) (h : Inv s L) :
    Inv (step s (.persist id fp now)).state (record L s (.persist id fp now)) ∧ (step s (.persist id fp now)).posts = 0 := by
  simp only [record]
  rcases ho : openWith s id with _ | a
  · simp only [step, ho]
    exact ⟨inv_settle_other h id .unknown (away_of_none ho), rfl⟩
  · have isOpen := openWith_some ho
    by_cases sent : ∃ m sentAt o, a.phase = .sent m sentAt o
    · obtain ⟨m, sentAt, o, hp⟩ := sent
      simp only [step, ho, hp]
      refine ⟨⟨Nat.le_trans (settle_le L id .unknown) h.1, fun b hb => ?_⟩, rfl⟩
      simp [changed] at hb
      subst hb
      simp [Phase.unsent]
    · have kept : step s (.persist id fp now) = unchanged s .inert := by
        simp only [step, ho]
        split
        · exact absurd ⟨_, _, _, ‹a.phase = _›⟩ sent
        · rfl
      rw [kept]
      refine ⟨inv_settle_other h id .unknown ?_, rfl⟩
      intro b hb _ m' t' hp
      rw [isOpen] at hb; cases hb
      exact sent ⟨m', t', none, hp⟩

theorem inv_settled (s : State) (L : Ledger) (id : Nat) (h : Inv s L) : Inv (s.settle id) (L.settle id .unknown) := by
  unfold State.settle
  rcases ho : openWith s id with _ | a
  · exact inv_settle_other h id .unknown (away_of_none ho)
  · have isOpen := openWith_some ho
    have sameId := openWith_id ho
    simp only
    by_cases pending : ∃ m sentAt, a.phase = .sent m sentAt none
    · obtain ⟨m, sentAt, hp⟩ := pending
      obtain ⟨one, head⟩ := (h.2 a isOpen).2 m sentAt hp
      rw [sameId] at head
      have tail0 := tail_zero one head
      rw [settle_head L id .unknown head]
      refine ⟨by simp [reaching_cons, tail0], fun b hb => ?_⟩
      simp [Attempt.settle, hp] at hb
      subst hb
      simp [Phase.unsent]
    · have same : a.settle = a := by
        unfold Attempt.settle
        split
        · exact absurd ⟨_, _, ‹a.phase = _›⟩ pending
        · rfl
      have st : ({ s with attempt := some a.settle } : State) = s := by
        rw [same]; cases s; simp_all
      rw [st]
      refine inv_settle_other h id .unknown ?_
      intro b hb _ m' t' hp
      rw [isOpen] at hb; cases hb
      exact pending ⟨m', t', hp⟩

theorem inv_forced (s : State) (L : Ledger) (id now : Nat) (result : Consume) (ev : Evidence) (h : Inv s L) :
    Inv (step s (.forced id now result ev)).state (record L s (.forced id now result ev)) ∧
    (step s (.forced id now result ev)).posts = 0 := by
  have hs := inv_settled s L id h
  simp only [record, step]
  generalize s.settle id = st at hs ⊢
  split
  · exact ⟨hs, rfl⟩
  · rename_i a _
    split
    · split
      · exact ⟨inv_closed hs (by simp [closeFinding, closeWith]), rfl⟩
      · exact ⟨hs, rfl⟩
    · exact inv_after hs ⟨inv_closed hs (by simp [closeGap, closeWith]), rfl⟩
    · exact inv_after hs ⟨hs, rfl⟩
    · exact inv_after hs (by split <;> exact ⟨hs, rfl⟩)
    · exact ⟨hs, rfl⟩

theorem inv_complete (s : State) (L : Ledger) (id now : Nat) (ev : Evidence) (h : Inv s L) :
    Inv (step s (.complete id now ev)).state (record L s (.complete id now ev)) ∧
    (step s (.complete id now ev)).posts = 0 := by
  simp only [record, step]
  split
  · exact ⟨h, rfl⟩
  · split
    · exact ⟨inv_closed h (by simp [changed, closeWith]), rfl⟩
    · exact ⟨inv_closed h (by simp [closeFinding, closeWith]), rfl⟩
    · exact ⟨inv_closed h (by simp [closeGap, closeWith]), rfl⟩
    · exact ⟨h, rfl⟩

theorem inv_step (s : State) (L : Ledger) (e : Event) (h : Inv s L) :
    Inv (step s e).state (record L s e) ∧ ((step s e).posts = 1 → reaching L = 0) := by
  cases e with
  | begin id restart snap ev => have := inv_begin s L id restart snap ev h; exact ⟨this.1, by simp [this.2]⟩
  | mark id now gone ev => have := inv_mark s L id now gone ev h; exact ⟨this.1, by simp [this.2]⟩
  | preSwitch id now bLive ev => have := inv_preSwitch s L id now bLive ev h; exact ⟨this.1, by simp [this.2]⟩
  | send id f => exact inv_send s L id f h
  | transport id t => have := inv_transport s L id t h; exact ⟨this.1, by simp [this.2]⟩
  | persist id fp now => have := inv_persist s L id fp now h; exact ⟨this.1, by simp [this.2]⟩
  | forced id now result ev => have := inv_forced s L id now result ev h; exact ⟨this.1, by simp [this.2]⟩
  | complete id now ev => have := inv_complete s L id now ev h; exact ⟨this.1, by simp [this.2]⟩

theorem runLedger_inv (s : State) (L : Ledger) (es : List Event) (h : Inv s L) :
    Inv (runLedger s L es).1 (runLedger s L es).2 := by
  induction es generalizing s L with
  | nil => simpa [runLedger] using h
  | cons e es ih => exact ih _ _ (inv_step s L e h).1

/--
At most one POST per attempt may reach the provider. From the initial state, along every trace, the
current attempt's admitted sends whose first recorded outcome is not `notSent` (an unanswered send
counts) number at most one, and a send is admitted only when there are none.
-/
theorem provider_posts_at_most_one (es : List Event) (e : Event) :
    reaching (runLedger initial [] es).2 ≤ 1 ∧
    ((step (runLedger initial [] es).1 e).posts = 1 → reaching (runLedger initial [] es).2 = 0) := by
  have inv := runLedger_inv initial [] es inv_initial
  exact ⟨inv.1, (inv_step _ _ e inv).2⟩

theorem findings_code (a : Attempt) (ev : Evidence) (now : Nat) (code : Finding)
    (h : findings a ev now = .found code) : code ≠ .forcedRefreshRefused := by
  simp only [findings] at h
  (repeat' split at h) <;> simp_all <;> (subst h; decide)

theorem openWith_settled {s : State} {id : Nat} {a : Attempt} (h : openWith (s.settle id) id = some a) :
    ∃ a0, openWith s id = some a0 ∧ a = a0.settle := by
  unfold State.settle at h
  rcases ho : openWith s id with _ | a0
  · rw [ho] at h; simp only at h; rw [ho] at h; cases h
  · refine ⟨a0, rfl, ?_⟩
    rw [ho] at h
    simp [openWith, openWith_id ho] at h
    exact h.symm

theorem Attempt.settle_sent {a : Attempt} {m t : Nat} {o : Option Transport} (h : a.settle.phase = .sent m t o) :
    ∃ o', a.phase = .sent m t o' := by
  unfold Attempt.settle at h
  split at h
  · rename_i m' t' hp; simp at h; obtain ⟨rfl, rfl, _⟩ := h; exact ⟨none, hp⟩
  · exact ⟨o, h⟩

/-- A reuse answer closes an attempt only after that attempt's one POST was admitted. -/
theorem forced_refused_needs_sent (s : State) (id now : Nat) (result : Consume) (ev : Evidence)
    (h : (step s (.forced id now result ev)).outcome = .finding .forcedRefreshRefused) :
    ∃ a messageAt sentAt outcome, openWith s id = some a ∧ a.phase = .sent messageAt sentAt outcome := by
  simp only [step] at h
  split at h
  · simp [unchanged] at h
  · rename_i a ha
    split at h
    · split at h
      · rename_i m t o hp
        obtain ⟨a0, ha0, rfl⟩ := openWith_settled ha
        obtain ⟨o', hp'⟩ := Attempt.settle_sent hp
        exact ⟨a0, m, t, o', ha0, hp'⟩
      · simp [unchanged] at h
    all_goals
      try simp only [afterFindings] at h
      try split at h
      all_goals first
        | (simp [unchanged, closeGap] at h; done)
        | (rcases hp : a.phase with _ | _ | _ | _ <;> simp [hp, unchanged] at h; done)
        | (rename_i code hf; simp [closeFinding] at h; exact absurd h (findings_code a ev now code hf))
        | simp_all [unchanged]

end CodexL13

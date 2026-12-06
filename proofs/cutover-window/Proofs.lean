import Model

namespace CutoverWindow

def SumAll {α β : Type} (P : α → Prop) (Q : β → Prop) : α ⊕ β → Prop
  | .inl a => P a
  | .inr b => Q b

theorem W7_lt_W14 : W7 < W14 := by unfold W7 W14 DAY; omega

theorem Ids.get_bump_self (ids : Ids) (t : Table) : (ids.bump t).get t = ids.get t + 1 := by
  cases t <;> rfl

theorem Ids.get_bump_le (ids : Ids) (t t' : Table) : ids.get t' ≤ (ids.bump t).get t' := by
  cases t <;> cases t' <;> simp [Ids.bump, Ids.get]

theorem window_generation (s : State) : s.window.generation = s.history.length := by
  unfold State.window
  split
  · next h => simp [List.getLast?_eq_none_iff.mp h]
  · rfl

theorem window_stop (s : State) : s.window.stop = s.windowEnd := by
  unfold State.window; split <;> rfl

theorem window_congr {s t : State} (hh : t.history = s.history) (hc : t.cutoverAt = s.cutoverAt)
    (hw : t.windowEnd = s.windowEnd) : t.window = s.window := by
  unfold State.window; rw [hh, hc, hw]

theorem window_start_congr {s t : State} (hh : t.history = s.history) (hc : t.cutoverAt = s.cutoverAt) :
    t.window.start = s.window.start ∧ t.window.generation = s.window.generation ∧ t.window.rowsAfter = s.window.rowsAfter := by
  unfold State.window; rw [hh, hc]; cases s.history.getLast? <;> exact ⟨rfl, rfl, rfl⟩

theorem commit_window (s : State) :
    (commitRemeasure s).window = ⟨s.history.length + 1, s.now, s.now + W7, s.ids⟩ := by
  simp [commitRemeasure, State.window]

structure Inv (s : State) : Prop where
  /-- P3: generation ≤ 1. -/
  generation : s.history.length ≤ 1
  /-- P2: `end − start` is 7 d, or 14 d once extended. -/
  width : s.windowEnd = s.window.start + (if s.extendedAt.isSome then W14 else W7)
  rowIds : ∀ r ∈ s.rows, r.id ≤ s.ids.get r.kind.table
  binding : ∀ b, s.binding = some b → b.token < s.nextToken
  marker : ∀ m, s.marker = some m → m.token < s.nextToken
  began : s.drillBeganAt.isSome → s.binding.isSome
  beginUnloaded : s.pending = .drillBegin → s.agent.loaded = false

theorem inv_initial (c n : Nat) : Inv (initial c n) where
  generation := by simp [initial]
  width := by simp [initial, State.window]
  rowIds := by simp [initial]
  binding := by simp [initial]
  marker := by simp [initial]
  began := by simp [initial]
  beginUnloaded := by simp [initial]

structure Grows (s t : State) : Prop where
  cutoverAt : t.cutoverAt = s.cutoverAt
  floor : s.floor ≤ t.floor
  ids : ∀ tb, s.ids.get tb ≤ t.ids.get tb
  rows : ∃ extra, t.rows = s.rows ++ extra ∧ ∀ r ∈ extra, s.floor ≤ r.ts ∧ s.ids.get r.kind.table < r.id
  history : ∃ extra, t.history = s.history ++ extra
  /-- P2: no transition moves `end` backward. -/
  windowEnd : s.windowEnd ≤ t.windowEnd
  /-- P3: an extended window keeps its end and extension until its generation is replaced. -/
  extendOnce : t.history = s.history → s.extendedAt.isSome → t.extendedAt = s.extendedAt ∧ t.windowEnd = s.windowEnd
  nextToken : s.nextToken ≤ t.nextToken

theorem Grows.refl (s : State) : Grows s s where
  cutoverAt := rfl
  floor := Nat.le_refl _
  ids := fun _ => Nat.le_refl _
  rows := ⟨[], by simp, by simp⟩
  history := ⟨[], by simp⟩
  windowEnd := Nat.le_refl _
  extendOnce := fun _ _ => ⟨rfl, rfl⟩
  nextToken := Nat.le_refl _

theorem Grows.trans {s t u : State} (h₁ : Grows s t) (h₂ : Grows t u) : Grows s u where
  cutoverAt := h₂.cutoverAt.trans h₁.cutoverAt
  floor := Nat.le_trans h₁.floor h₂.floor
  ids := fun tb => Nat.le_trans (h₁.ids tb) (h₂.ids tb)
  rows := by
    obtain ⟨e₁, hr₁, he₁⟩ := h₁.rows
    obtain ⟨e₂, hr₂, he₂⟩ := h₂.rows
    refine ⟨e₁ ++ e₂, by simp [hr₂, hr₁], fun r hr => ?_⟩
    rcases List.mem_append.mp hr with hr | hr
    · exact he₁ r hr
    · have := he₂ r hr
      exact ⟨Nat.le_trans h₁.floor this.1, Nat.lt_of_le_of_lt (h₁.ids _) this.2⟩
  history := by
    obtain ⟨e₁, hh₁⟩ := h₁.history
    obtain ⟨e₂, hh₂⟩ := h₂.history
    exact ⟨e₁ ++ e₂, by simp [hh₂, hh₁]⟩
  windowEnd := Nat.le_trans h₁.windowEnd h₂.windowEnd
  extendOnce := by
    intro hu hs
    obtain ⟨e₁, hh₁⟩ := h₁.history
    obtain ⟨e₂, hh₂⟩ := h₂.history
    have hl := congrArg List.length (hu.symm.trans (hh₂.trans (by rw [hh₁])))
    simp only [List.length_append] at hl
    have ht : t.history = s.history := by
      rw [hh₁, List.length_eq_zero_iff.mp (by omega : e₁.length = 0)]; simp
    obtain ⟨hx, hw⟩ := h₁.extendOnce ht hs
    obtain ⟨hx', hw'⟩ := h₂.extendOnce (hu.trans ht.symm) (hx ▸ hs)
    exact ⟨hx'.trans hx, hw'.trans hw⟩
  nextToken := Nat.le_trans h₁.nextToken h₂.nextToken

def Good (s t : State) : Prop := Inv t ∧ Grows s t ∧ t.phase = s.phase

theorem Good.trans {s t u : State} (h₁ : Good s t) (h₂ : Good t u) : Good s u :=
  ⟨h₂.1, h₁.2.1.trans h₂.2.1, h₂.2.2.trans h₁.2.2⟩

theorem good_of {s t : State} (h : Inv s)
    (hc : t.cutoverAt = s.cutoverAt) (hph : t.phase = s.phase) (hh : t.history = s.history)
    (hw : t.windowEnd = s.windowEnd) (he : t.extendedAt = s.extendedAt) (hr : t.rows = s.rows)
    (hi : t.ids = s.ids) (hf : t.floor = s.floor) (hb : t.binding = s.binding)
    (hn : t.nextToken = s.nextToken) (hm : t.marker = s.marker)
    (hd : t.drillBeganAt.isSome → s.drillBeganAt.isSome)
    (hp : t.pending = .drillBegin → t.agent.loaded = false) : Good s t := by
  have hwin := window_congr hh hc hw
  refine ⟨⟨?_, ?_, ?_, ?_, ?_, ?_, hp⟩, ⟨hc, by omega, by simp [hi], ⟨[], by simp [hr], by simp⟩,
    ⟨[], by simp [hh]⟩, by omega, fun _ _ => ⟨he, hw⟩, by omega⟩, hph⟩
  · rw [hh]; exact h.generation
  · rw [hwin, hw, he]; exact h.width
  · rw [hr, hi]; exact h.rowIds
  · rw [hb, hn]; exact h.binding
  · rw [hm, hn]; exact h.marker
  · intro hd'; rw [hb]; exact h.began (hd hd')

theorem good_refl {s : State} (h : Inv s) : Good s s :=
  good_of h rfl rfl rfl rfl rfl rfl rfl rfl rfl rfl rfl id h.beginUnloaded

theorem good_insert {s : State} (h : Inv s) (k : RowKind) (c : Nat) : Good s (insert s k c) := by
  refine ⟨⟨h.generation, h.width, ?_, h.binding, h.marker, h.began, h.beginUnloaded⟩,
    ⟨rfl, Nat.le_refl _, fun tb => Ids.get_bump_le _ _ _, ⟨_, rfl, ?_⟩, ⟨[], by simp [insert]⟩,
     Nat.le_refl _, fun _ _ => ⟨rfl, rfl⟩, Nat.le_refl _⟩, rfl⟩
  · intro r hr
    simp only [insert, List.mem_append, List.mem_singleton] at hr
    rcases hr with hr | rfl
    · exact Nat.le_trans (h.rowIds r hr) (Ids.get_bump_le _ _ _)
    · exact Nat.le_refl _
  · intro r hr
    simp only [List.mem_singleton] at hr
    subst hr
    exact ⟨Nat.le_max_right _ _, by simp [Ids.get_bump_self]⟩

theorem good_insertN {s : State} (h : Inv s) (k : RowKind) (c n : Nat) : Good s (insertN s k c n) := by
  induction n generalizing s with
  | zero => exact good_refl h
  | succ n ih => exact (good_insert h k c).trans (ih (good_insert h k c).1)

theorem guard_none {s : State} (hg : remeasureGuard s = none) :
    admitDrill s = none ∧ drillActive s = false ∧ s.journal = false ∧ s.windowEnd < s.now ∧ s.history = [] := by
  simp only [remeasureGuard, remeasureChecks, List.findSome?_eq_none_iff, List.mem_cons, List.mem_nil_iff,
    forall_eq_or_imp, id, or_false, forall_eq] at hg
  obtain ⟨h1, h2, h3, h4, h5, -⟩ := hg
  refine ⟨h1, ?_, ?_, ?_, ?_⟩
  · revert h2; cases drillActive s <;> simp
  · revert h3; cases s.journal <;> simp
  · rw [← window_stop]; revert h4; split <;> simp_all
  · rw [window_generation] at h5
    revert h5; split
    · simp
    · next hl => intro _; exact List.length_eq_zero_iff.mp (by omega)

theorem good_commit {s : State} (h : Inv s) (hg : remeasureGuard s = none) : Good s (commitRemeasure s) := by
  obtain ⟨-, -, -, hlt, hnil⟩ := guard_none hg
  have hw := commit_window s
  refine ⟨⟨?_, ?_, h.rowIds, h.binding, h.marker, by simp [commitRemeasure], h.beginUnloaded⟩,
    ⟨rfl, Nat.le_max_left _ _, fun _ => Nat.le_refl _, ⟨[], by simp [commitRemeasure], by simp⟩,
     ⟨_, rfl⟩, ?_, ?_, Nat.le_refl _⟩, rfl⟩
  · simp [commitRemeasure, hnil]
  · rw [hw]; simp [commitRemeasure]
  · simp only [commitRemeasure]; omega
  · intro hh; simp [commitRemeasure] at hh

theorem verdict_extend {s : State} {d : Bool} (hv : (verdict s d).extend = true) : s.extendedAt = none := by
  simp only [verdict, Bool.and_eq_true] at hv
  exact Option.isNone_iff_eq_none.mp hv.1.2

theorem good_report {s : State} (h : Inv s) (r : ReportStart) (d : Bool)
    (hv : (verdict s d).extend = true → s.extendedAt = none) (t : State)
    (ht : t = { s with windowEnd := if (verdict s d).extend then s.window.start + W14 else s.windowEnd,
                       extendedAt := if (verdict s d).extend then some r.reportAt else s.extendedAt,
                       receipt := (verdict s d).ok,
                       bound := some ⟨s.window.generation, s.window.stop, (verdict s d).outcome, (verdict s d).failing⟩,
                       floor := max s.floor (max r.reportAt (s.window.stop + 1)) }) : Good s t := by
  have hwin : t.window.start = s.window.start := (window_start_congr (by subst ht; rfl) (by subst ht; rfl)).1
  have hwidth := h.width
  have h714 := W7_lt_W14
  refine ⟨⟨by subst ht; exact h.generation, ?_, by subst ht; exact h.rowIds, by subst ht; exact h.binding,
      by subst ht; exact h.marker, by subst ht; exact h.began, by subst ht; exact h.beginUnloaded⟩,
    ⟨by subst ht; rfl, by subst ht; exact Nat.le_max_left _ _, fun _ => by subst ht; exact Nat.le_refl _,
     ⟨[], by subst ht; simp, by simp⟩, ⟨[], by subst ht; simp⟩, ?_, ?_, by subst ht; exact Nat.le_refl _⟩,
    by subst ht; rfl⟩
  · rw [hwin]; subst ht
    cases hx : (verdict s d).extend
    · simpa using hwidth
    · simp
  · subst ht
    cases hx : (verdict s d).extend
    · simp
    · simp only [ite_true]; rw [hv hx] at hwidth; simp at hwidth; omega
  · intro _ hs; subst ht
    cases hx : (verdict s d).extend
    · simp
    · rw [hv hx] at hs; simp at hs

theorem not_held_pending {s : State} (h : ¬drillLockHeld s = true) : s.pending ≠ .drillBegin := by
  intro hp; simp [drillLockHeld, hp] at h

theorem good_agent {s : State} (h : Inv s) (hp : s.pending ≠ .drillBegin) (a : Agent) : Good s { s with agent := a } :=
  good_of h rfl rfl rfl rfl rfl rfl rfl rfl rfl rfl rfl id (fun e => absurd e hp)

theorem good_pending {s : State} (h : Inv s) (p : Pending) (hp : p = .drillBegin → s.agent.loaded = false) :
    Good s { s with pending := p } :=
  good_of h rfl rfl rfl rfl rfl rfl rfl rfl rfl rfl rfl id hp

theorem good_mark {s : State} (h : Inv s) :
    Good s { s with drillBeganAt := some s.now, binding := some ⟨s.nextToken, s.ids.switch⟩, nextToken := s.nextToken + 1 } := by
  refine ⟨⟨h.generation, h.width, h.rowIds, ?_, ?_, by simp, h.beginUnloaded⟩,
    ⟨rfl, Nat.le_refl _, fun _ => Nat.le_refl _, ⟨[], by simp, by simp⟩, ⟨[], by simp⟩, Nat.le_refl _,
     fun _ _ => ⟨rfl, rfl⟩, by simp⟩, rfl⟩
  · intro b hb; simp at hb; subst hb; simp
  · intro m hm; have := h.marker m hm; simp; omega

theorem activeRef_binding {s : State} {g tk : Nat} (ha : activeRef s = some (g, tk)) :
    drillActive s = true ∧ ∃ b, s.binding = some b ∧ b.token = tk ∧ s.window.generation = g := by
  unfold activeRef at ha
  split at ha
  · next hd =>
    refine ⟨hd, ?_⟩
    cases hb : s.binding with
    | none => simp [hb] at ha
    | some b => simp [hb] at ha; exact ⟨b, rfl, ha.2, ha.1⟩
  · simp at ha

theorem good_beginFinish {s : State} (h : Inv s) (hp : s.pending ≠ .drillBegin) (sw : Bool) :
    Good s (beginFinish s sw).1 := by
  unfold beginFinish beginRecover recoverAgent
  repeat' split
  all_goals first | exact good_agent h hp _ | exact good_mark h

theorem good_beginStart {s : State} (h : Inv s) :
    SumAll (fun r => Good s r.1) (fun p => Good s p ∧ p.agent.loaded = false ∧ p.pending = s.pending ∧ s.pending ≠ .drillBegin)
      (beginStart s) := by
  unfold beginStart beginRecover recoverAgent
  dsimp only
  split
  · exact good_refl h
  · next hl =>
    have hp := not_held_pending hl
    repeat' split
    all_goals first
      | exact good_refl h
      | exact (good_agent h hp _).trans (good_agent (good_agent h hp _).1 hp _)
      | exact ⟨good_agent h hp _, rfl, rfl, hp⟩

theorem good_drillAbort {s : State} (h : Inv s) : Good s (drillAbort s).1 := by
  unfold drillAbort recoverAgent
  dsimp only
  split
  · exact good_refl h
  · next hl =>
    have hp := not_held_pending hl
    split
    · exact good_refl h
    · split
      · have g : Good s (abortAttempt s) :=
          good_of h rfl rfl rfl rfl rfl rfl rfl rfl rfl rfl rfl (by simp [abortAttempt]) (fun e => absurd e hp)
        exact g.trans (good_agent g.1 hp _)
      · exact good_agent h hp _

theorem good_drillDone {s : State} (h : Inv s) : Good s (drillDone s).1 := by
  unfold drillDone recoverAgent
  dsimp only
  split
  · exact good_refl h
  · split
    · exact good_refl h
    · next hl =>
      have hp := not_held_pending hl
      repeat' split
      all_goals first
        | exact good_refl h
        | exact good_of h rfl rfl rfl rfl rfl rfl rfl rfl rfl rfl rfl id (fun e => absurd e hp)

theorem good_undoFinish {s : State} (h : Inv s) (g tk : Nat) : Good s (undoFinish s g tk).1 := by
  unfold undoFinish
  split
  · exact good_refl h
  · split
    · next ha =>
      obtain ⟨-, b, hb, htk, -⟩ := activeRef_binding (beq_iff_eq.mp ha)
      refine ⟨⟨h.generation, h.width, h.rowIds, h.binding, ?_, h.began, h.beginUnloaded⟩,
        ⟨rfl, Nat.le_refl _, fun _ => Nat.le_refl _, ⟨[], by simp, by simp⟩, ⟨[], by simp⟩, Nat.le_refl _,
         fun _ _ => ⟨rfl, rfl⟩, Nat.le_refl _⟩, rfl⟩
      intro m hm; simp at hm; subst hm; rw [← htk]; exact h.binding b hb
    · exact good_refl h

theorem good_remeasureReady {s : State} (h : Inv s) (hp : s.pending ≠ .drillBegin) (c : Option ProbeChange) :
    SumAll (fun r => Good s r.1) (fun p => Good s p.1 ∧ p.1.pending = s.pending) (remeasureReady s c) := by
  unfold remeasureReady
  dsimp only
  split
  · exact good_agent h hp _
  · exact ⟨good_agent h hp _, rfl⟩

theorem good_remeasureStart {s : State} (h : Inv s) (c : Option ProbeChange) :
    SumAll (fun r => Good s r.1) (fun p => Good s p.1 ∧ p.1.pending = s.pending ∧ s.pending ≠ .drillBegin)
      (remeasureStart s c) := by
  unfold remeasureStart
  split
  · exact good_refl h
  · split
    · exact good_refl h
    · next hl =>
      have hp := not_held_pending hl
      split
      · exact good_refl h
      · have hr := good_remeasureReady h hp c
        cases hq : remeasureReady s c with
        | inl r => rw [hq] at hr; exact hr
        | inr p => rw [hq] at hr; exact ⟨hr.1, hr.2, hp⟩

theorem good_remeasureFinish {s : State} (h : Inv s) (pid seq : Nat) : Good s (remeasureFinish s pid seq).1 := by
  unfold remeasureFinish
  split
  · exact good_refl h
  · next hg =>
    split
    · exact good_refl h
    · exact good_commit h hg

theorem good_reportStart {s : State} (h : Inv s) (d : Bool) :
    SumAll (fun r => Good s r.1) (fun p => Good s p.1 ∧ p.1.pending = s.pending) (reportStart s d) := by
  unfold reportStart
  dsimp only
  split
  · exact good_refl h
  · split
    · exact good_refl h
    · split
      · exact good_refl h
      · exact ⟨good_insert h _ _, rfl⟩

theorem good_reportFinish {s : State} (h : Inv s) (r : ReportStart) : Good s (reportFinish s r).1 := by
  unfold reportFinish
  dsimp only
  repeat (split; exact good_refl h)
  exact good_report h r r.doctorFails verdict_extend _ rfl

theorem good_clear {s : State} (h : Inv s) : Good s { s with pending := .none } := good_pending h .none (by simp)

theorem good_resume {s : State} (h : Inv s) : Good s (resume s).1 := by
  have g := good_clear h
  unfold resume
  split
  · exact good_refl h
  · exact g.trans (good_remeasureFinish g.1 _ _)
  · have hr := good_remeasureReady g.1 (by simp) none
    dsimp only
    cases hq : remeasureReady { s with pending := .none } none with
    | inl r => obtain ⟨s', o⟩ := r; rw [hq] at hr; exact g.trans hr
    | inr p =>
      obtain ⟨t, pid, seq⟩ := p
      rw [hq] at hr
      exact g.trans (hr.1.trans (good_remeasureFinish hr.1.1 _ _))
  · exact g.trans (good_beginFinish g.1 (by simp) _)
  · exact g.trans (good_reportFinish g.1 _)
  · exact g.trans (good_undoFinish g.1 _ _)
  · exact g.trans (good_insert g.1 _ _)

theorem good_drillBegin {s : State} (h : Inv s) : Good s (drillBegin s).1 := by
  have hb := good_beginStart h
  unfold drillBegin
  split
  · next heq => rw [heq] at hb; exact hb
  · next heq => rw [heq] at hb; exact hb.1.trans (good_beginFinish hb.1.1 (hb.2.2.1 ▸ hb.2.2.2) _)

theorem good_drillBeginBehindSwitch {s : State} (h : Inv s) : Good s (drillBeginBehindSwitch s).1 := by
  have hb := good_beginStart h
  unfold drillBeginBehindSwitch
  split
  · next heq => rw [heq] at hb; exact hb
  · next p heq =>
    rw [heq] at hb
    obtain ⟨g, -, hpp, hp⟩ := hb
    split
    · next kind _ =>
      have g' := g.trans (good_clear g.1)
      have g'' := g'.trans (good_insert g'.1 kind p.now)
      exact g''.trans (good_beginFinish g''.1 (by simp [insert]) _)
    · exact g.trans (good_beginFinish g.1 (hpp ▸ hp) _)

def Event.movesPhase : Event → Bool
  | .undo | .rollback | .retire => true
  | _ => false

theorem ig_phase {s : State} (h : Inv s) (p : Phase) :
    Inv { s with phase := p } ∧ Grows s { s with phase := p } :=
  ⟨⟨h.generation, h.width, h.rowIds, h.binding, h.marker, h.began, h.beginUnloaded⟩,
   ⟨rfl, Nat.le_refl _, fun _ => Nat.le_refl _, ⟨[], by simp, by simp⟩, ⟨[], by simp⟩, Nat.le_refl _,
    fun _ _ => ⟨rfl, rfl⟩, Nat.le_refl _⟩⟩

theorem good_withAgent {s : State} (h : Inv s) (f : Agent → Agent) (hf : (f s.agent).loaded = true → s.agent.loaded = true) :
    Good s (withAgent s f) := by
  refine good_of h rfl rfl rfl rfl rfl rfl rfl rfl rfl rfl rfl id (fun hp => ?_)
  have := h.beginUnloaded hp
  cases hx : (f s.agent).loaded
  · exact hx
  · simp_all

/-- The whole-trace step: every event keeps the invariant, only grows the window and row state, and moves
the phase only through undo, rollback or retire. -/
theorem step_good {s : State} (h : Inv s) (e : Event) :
    Inv (step s e).1 ∧ Grows s (step s e).1 ∧ (e.movesPhase = false → (step s e).1.phase = s.phase) := by
  suffices hg : e.movesPhase = false → Good s (step s e).1 by
    cases e
    case undo | rollback | retire =>
      simp only [step]
      split
      · exact ⟨(ig_phase h _).1, (ig_phase h _).2, by simp [Event.movesPhase]⟩
      · exact ⟨h, Grows.refl s, fun _ => rfl⟩
    all_goals exact ⟨(hg rfl).1, (hg rfl).2.1, fun _ => (hg rfl).2.2⟩
  intro hm
  cases e with
  | undo | rollback | retire => simp [Event.movesPhase] at hm
  | advance ms => exact good_of h rfl rfl rfl rfl rfl rfl rfl rfl rfl rfl rfl id h.beginUnloaded
  | write k n c => exact good_insertN h k c n
  | tick src =>
    refine good_withAgent h (tickAgent · src) ?_
    cases src <;> simp only [tickAgent] <;> (try split) <;> simp_all
  | mode m => exact good_withAgent h (fun a => { a with mode := m }) id
  | printFails on => exact good_withAgent h (fun a => { a with printFails := on }) id
  | bootstrapLoads on => exact good_withAgent h (fun a => { a with bootstrapLoads := on }) id
  | unload => exact good_withAgent h bootout (by simp [bootout])
  | lockDrill | unlockDrill | journal =>
    exact good_of h rfl rfl rfl rfl rfl rfl rfl rfl rfl rfl rfl id h.beginUnloaded
  | fence =>
    simp only [step]
    split
    · exact good_of h rfl rfl rfl rfl rfl rfl rfl rfl rfl rfl rfl id h.beginUnloaded
    · exact good_refl h
  | drillBegin hold =>
    simp only [step]
    split
    · have hb := good_beginStart h
      split
      · next heq => rw [heq] at hb; exact hb
      · next p heq =>
        rw [heq] at hb
        exact hb.1.trans (good_pending hb.1.1 .drillBegin (fun _ => hb.2.1))
    · exact good_drillBegin h
  | drillBeginBehindSwitch => exact good_drillBeginBehindSwitch h
  | drillAbort => exact good_drillAbort h
  | drillDone => exact good_drillDone h
  | undoDryRun hold =>
    simp only [step]
    split
    · exact good_refl h
    · exact good_refl h
    · split
      · exact good_pending h _ (by simp)
      · exact good_undoFinish h _ _
  | remeasure hold c =>
    simp only [step]
    have hb := good_remeasureStart h c
    split
    · next heq => rw [heq] at hb; exact hb
    · next p pid seq heq =>
      rw [heq] at hb
      obtain ⟨g, -, -⟩ := hb
      split
      · exact g.trans (good_pending g.1 _ (by simp))
      · exact g.trans (good_remeasureFinish g.1 _ _)
  | remeasureWait =>
    simp only [step]
    split
    · exact good_pending h _ (by simp)
    · have hb := good_remeasureStart h none
      split
      · next heq => rw [heq] at hb; exact hb
      · next heq => rw [heq] at hb; exact hb.1.trans (good_remeasureFinish hb.1.1 _ _)
  | report hold d =>
    simp only [step]
    have hb := good_reportStart h d
    split
    · next heq => rw [heq] at hb; exact hb
    · next p r heq =>
      rw [heq] at hb
      obtain ⟨g, -⟩ := hb
      split
      · exact g.trans (good_pending g.1 _ (by simp))
      · exact g.trans (good_reportFinish g.1 _)
  | switchHold k =>
    simp only [step]
    split
    · exact good_pending h _ (by simp)
    · exact good_insert h _ _
  | resume => exact good_resume h

inductive Steps : State → State → Prop
  | refl (s : State) : Steps s s
  | tail {s t : State} (e : Event) : Steps s t → Steps s (step t e).1

def Reachable (s : State) : Prop := ∃ c n, Steps (initial c n) s

theorem Steps.inv_grows {s t : State} (h : Inv s) (hs : Steps s t) : Inv t ∧ Grows s t := by
  induction hs with
  | refl => exact ⟨h, Grows.refl _⟩
  | tail e _ ih =>
    have := step_good ih.1 e
    exact ⟨this.1, ih.2.trans this.2.1⟩

theorem Steps.trans {s t u : State} (h₁ : Steps s t) (h₂ : Steps t u) : Steps s u := by
  induction h₂ with
  | refl => exact h₁
  | tail e _ ih => exact .tail e ih

theorem Reachable.inv {s : State} (h : Reachable s) : Inv s := by
  obtain ⟨c, n, hs⟩ := h
  exact (hs.inv_grows (inv_initial c n)).1

/-! ## P1: remeasure and every drill command keep the phase and `cutover_at` -/

/-- Stronger than P1: only undo, rollback and retire move the phase, and nothing moves `cutover_at`. -/
theorem P1 {s : State} (h : Inv s) (e : Event) :
    (step s e).1.cutoverAt = s.cutoverAt ∧ (e.movesPhase = false → (step s e).1.phase = s.phase) :=
  ⟨(step_good h e).2.1.cutoverAt, (step_good h e).2.2⟩

/-! ## P2: `end − start ∈ {7 d, 14 d}`, and no transition moves `end` backward -/

theorem P2_width {s : State} (h : Reachable s) :
    s.window.stop = s.window.start + W7 ∨ s.window.stop = s.window.start + W14 := by
  have hw := h.inv.width
  rw [window_stop, hw]
  split
  · exact .inr rfl
  · exact .inl rfl

theorem P2_monotone {s : State} (h : Inv s) (e : Event) : s.window.stop ≤ (step s e).1.window.stop := by
  rw [window_stop, window_stop]; exact (step_good h e).2.1.windowEnd

/-! ## P3: generation ≤ 1 and at most one extension per generation, for any interleaving -/

theorem P3_generation {s : State} (h : Reachable s) : s.window.generation ≤ 1 := by
  rw [window_generation]; exact h.inv.generation

/-- Once a generation is extended, no later state of that generation changes its end or extension. -/
theorem P3_extend_once {s t : State} (h : Inv s) (hs : Steps s t) (hh : t.history = s.history)
    (he : s.extendedAt.isSome) : t.extendedAt = s.extendedAt ∧ t.window.stop = s.window.stop := by
  have := (hs.inv_grows h).2.extendOnce hh he
  rw [window_stop, window_stop]; exact this

/-- A second remeasure while one is paused, in its readiness wait or before its commit, refuses `retirement-locked`
and writes nothing. -/
theorem P3_second_caller {s : State} (hp : remeasurePending s = true) {e : Event}
    (he : (∃ hold c, e = .remeasure hold c) ∨ e = .remeasureWait) : step s e = (s, some (refuse .retirementLocked)) := by
  have hn : s.pending ≠ .none := by intro h; simp [remeasurePending, h] at hp
  rcases he with ⟨hold, c, rfl⟩ | rfl
  · simp [step, remeasureStart, hp]
  · simp [step, remeasureStart, hp, hn]

/-! ## P4: membership is `ts ∈ [start, end]` above the generation's fence; facts also need the attempt -/

theorem P4_counts {s : State} {k : RowKind} {r : Row} :
    r ∈ countedOf s k ↔
      r ∈ s.rows ∧ r.kind = k ∧ s.window.rowsAfter.get r.kind.table < r.id ∧ s.window.start ≤ r.ts ∧ r.ts ≤ s.window.stop := by
  simp [countedOf, Window.counts, and_assoc]

theorem P4_fact {w : Window} {b : Binding} {last : Nat} {r : Row} :
    factCounts w b last r = true ↔
      r.kind.table = .switch ∧ b.afterSwitchId < r.id ∧ w.rowsAfter.switch < r.id ∧ w.start ≤ r.ts ∧ r.ts ≤ last := by
  simp [factCounts, Nat.max_lt, and_assoc]

/-- A row or marker that supplies `fact` to binding `b` by `last`, stated over the stored rows and marker. -/
def Supplies (s : State) (b : Binding) (last : Nat) (fact : Fact) : Prop :=
  match fact.kind with
  | some kind => ∃ r ∈ s.rows, r.kind = kind ∧ max b.afterSwitchId s.window.rowsAfter.switch < r.id ∧
      s.window.start ≤ r.ts ∧ r.ts ≤ last
  | none => ∃ m, s.marker = some m ∧ m.generation = s.window.generation ∧ m.token = b.token ∧
      s.window.start ≤ m.stamp ∧ m.stamp ≤ last

theorem factPresent_iff {s : State} {b : Binding} {last : Nat} {fact : Fact} :
    factPresent s b last fact = true ↔ Supplies s b last fact := by
  cases fact
  case undoDryRun =>
    simp only [factPresent, Fact.kind, Supplies]
    cases hm : s.marker <;> simp [markerCounts, and_assoc]
  all_goals
    simp only [factPresent, Fact.kind, Supplies, List.any_eq_true, Bool.and_eq_true, beq_iff_eq, factCounts,
      decide_eq_true_eq, and_assoc]
    constructor
    · rintro ⟨r, hr, hk, -, h⟩; exact ⟨r, hr, hk, h⟩
    · rintro ⟨r, hr, hk, h⟩; exact ⟨r, hr, hk, by rw [hk]; rfl, h⟩

/-- P4 for drill facts: a fact is present at cutoff `upTo` exactly when a row or marker supplies it by `min(upTo, end)`. -/
theorem present_iff {s : State} {upTo : Nat} {fact : Fact} :
    fact ∉ missingFacts s upTo ↔ ∃ b, s.binding = some b ∧ Supplies s b (min upTo s.window.stop) fact := by
  have hall : fact ∈ allFacts := by cases fact <;> simp [allFacts]
  unfold missingFacts
  cases hb : s.binding with
  | none => simp [hall]
  | some b =>
    rw [List.mem_filter]
    constructor
    · intro hn
      refine ⟨b, rfl, factPresent_iff.mp ?_⟩
      cases hp : factPresent s b (min upTo s.window.stop) fact
      · exact absurd ⟨hall, by simp [hp]⟩ hn
      · rfl
    · rintro ⟨b', hb', hp⟩ ⟨-, hn⟩
      cases hb'
      simp [factPresent_iff.mpr hp] at hn

theorem missing_iff {s : State} {upTo : Nat} {fact : Fact} :
    fact ∈ missingFacts s upTo ↔ ¬ ∃ b, s.binding = some b ∧ Supplies s b (min upTo s.window.stop) fact :=
  ⟨fun hin hex => present_iff.mpr hex hin,
   fun hn => if h : fact ∈ missingFacts s upTo then h else absurd (present_iff.mp h) hn⟩

/-- P4 at the report's and doctor's drill check (`recordedDrillFacts`): the drill counts as recorded only when
`drill_done_at` is in the window and every fact is supplied by a row or marker dated in [start, min(drill_done_at, end)]
above both fences. A later or fenced row never records it. -/
theorem P4_recorded {s : State} :
    recordedDrill s = none ↔ ∃ d, s.drillDoneAt = some d ∧ s.window.start ≤ d ∧ d ≤ s.window.stop ∧
      ∀ fact, ∃ b, s.binding = some b ∧ Supplies s b (min d s.window.stop) fact := by
  unfold recordedDrill
  cases hd : s.drillDoneAt with
  | none => simp
  | some d =>
    simp only [Option.some.injEq, exists_eq_left']
    split
    · next hw =>
      split
      · next hm =>
        refine iff_of_true rfl ⟨hw.1, hw.2, fun fact => present_iff.mp ?_⟩
        rw [List.isEmpty_iff.mp hm]; exact List.not_mem_nil
      · next hm =>
        refine iff_of_false (by simp) ?_
        rintro ⟨-, -, hall⟩
        apply hm
        cases hl : missingFacts s d with
        | nil => rfl
        | cons x _ => exact absurd (by rw [hl]; exact List.mem_cons_self ..) (present_iff.mpr (hall x))
    · next hw =>
      refine iff_of_false (by simp) ?_
      rintro ⟨h1, h2, -⟩; exact hw ⟨h1, h2⟩

/-- The facts the report names missing are exactly those nothing supplies by `min(drill_done_at, end)`. -/
theorem P4_recorded_missing {s : State} {missing : List Fact} (h : recordedDrill s = some (.drillRowsMissing, missing)) :
    ∃ d, s.drillDoneAt = some d ∧
      ∀ fact, fact ∈ missing ↔ ¬ ∃ b, s.binding = some b ∧ Supplies s b (min d s.window.stop) fact := by
  unfold recordedDrill at h
  cases hd : s.drillDoneAt with
  | none => simp [hd] at h
  | some d =>
    simp only [hd] at h
    refine ⟨d, rfl, fun fact => ?_⟩
    split at h
    · split at h
      · simp at h
      · simp only [Option.some.injEq, Prod.mk.injEq] at h
        rw [← h.2]; exact missing_iff
    · simp at h

theorem doneFacts_none {s : State} (h : doneFacts s = none) : s.now ≤ s.window.stop ∧ missingFacts s s.now = [] := by
  unfold doneFacts at h
  split at h
  · simp at h
  · next hw =>
    split at h
    · next hm => exact ⟨by omega, List.isEmpty_iff.mp hm⟩
    · simp at h

/-- P4 at drill-done: it records the drill only when `now ≤ end` and every fact is supplied by a row or marker dated
in [start, now] above both fences. -/
theorem P4_done_records {s : State} (h : (drillDone s).1.drillDoneAt ≠ s.drillDoneAt) :
    s.now ≤ s.window.stop ∧ ∀ fact, ∃ b, s.binding = some b ∧ Supplies s b (min s.now s.window.stop) fact := by
  unfold drillDone at h
  dsimp only at h
  split at h
  · exact absurd rfl h
  · split at h
    · exact absurd rfl h
    · split at h
      · exact absurd rfl h
      · split at h
        · exact absurd rfl h
        · next hd =>
          obtain ⟨hw, hm⟩ := doneFacts_none hd
          exact ⟨hw, fun fact => present_iff.mp (by rw [hm]; exact List.not_mem_nil)⟩

/-- drill-done's refusal names exactly the facts nothing supplies by `now`. -/
theorem P4_done_missing {s : State} {missing : List Fact} (h : doneFacts s = some (.drillRowsMissing, missing)) :
    ∀ fact, fact ∈ missing ↔ ¬ ∃ b, s.binding = some b ∧ Supplies s b (min s.now s.window.stop) fact := by
  unfold doneFacts at h
  split at h
  · simp at h
  · split at h
    · simp at h
    · simp only [Option.some.injEq, Prod.mk.injEq] at h
      intro fact; rw [← h.2]; exact missing_iff

/-- P4 at drill-abort: the attempt it records lists exactly the facts a row or marker dated in [start, min(now, end)]
above both fences supplies. -/
theorem P4_abort {s : State} {a : Attempt} (h : (drillAbort s).1.attempts = s.attempts ++ [a]) (fact : Fact) :
    fact ∈ a.factsPresent ↔ ∃ b, s.binding = some b ∧ Supplies s b (min s.now s.window.stop) fact := by
  have ha : a.factsPresent = presentFacts (missingFacts s s.now) := by
    unfold drillAbort recoverAgent at h
    dsimp only at h
    split at h
    · simp at h
    · split at h
      · simp at h
      · split at h
        · simp only [abortAttempt, endAttempt, List.append_cancel_left_eq, List.cons.injEq, and_true] at h
          rw [← h]
        · simp at h
  have hall : fact ∈ allFacts := by cases fact <;> simp [allFacts]
  rw [ha, ← present_iff]
  simp [presentFacts, List.mem_filter, hall]

/-- After a remeasure, no row written before it counts in any later state: generation 1 is final. -/
theorem P4_fence {s u : State} (h : Inv s) (hg : remeasureGuard s = none) (hs : Steps (commitRemeasure s) u) :
    ∀ r ∈ s.rows, u.window.counts r = false := by
  have gc := good_commit h hg
  obtain ⟨hu, gr⟩ := hs.inv_grows gc.1
  obtain ⟨extra, hh⟩ := gr.history
  have hlen := hu.generation
  rw [hh] at hlen
  have hnil := (guard_none hg).2.2.2.2
  simp only [commitRemeasure, hnil, List.nil_append, List.length_append, List.length_singleton] at hlen
  have hx : extra = [] := List.length_eq_zero_iff.mp (by omega)
  have hhist : u.history = (commitRemeasure s).history := by rw [hh, hx, List.append_nil]
  have hw := (window_start_congr hhist gr.cutoverAt).2.2
  intro r hr
  have hid := h.rowIds r hr
  rw [commit_window] at hw
  simp only [Window.counts, hw, Bool.and_eq_false_iff, decide_eq_false_iff_not]
  left; left; omega

/-! ## P5: a refused remeasure names the first failing §4.2 guard and writes nothing -/

/-- The guards are read in the §4.2 order and the first failing one is the refusal. -/
theorem P5_order (s : State) : remeasureGuard s = (remeasureChecks s).findSome? id := rfl

theorem P5_refused {s : State} {c : Code} (hg : remeasureGuard s = some c) (hp : remeasurePending s = false)
    (hl : drillLockHeld s = false) (hold : Bool) (ch : Option ProbeChange) :
    step s (.remeasure hold ch) = (s, some (refuse c)) := by
  simp [step, remeasureStart, hg, hp, hl]

theorem remeasureFinish_cases (s : State) (pid seq : Nat) :
    ((remeasureFinish s pid seq).2.exit = 0 ∧ remeasureGuard s = none ∧ stillConfirmed s.agent.tick pid seq = true ∧
      (remeasureFinish s pid seq).1 = commitRemeasure s) ∨
    ((remeasureFinish s pid seq).2.exit = 3 ∧ (remeasureFinish s pid seq).1 = s) := by
  unfold remeasureFinish
  split
  · exact .inr ⟨rfl, rfl⟩
  · next hg =>
    split
    · exact .inr ⟨rfl, rfl⟩
    · next ht => exact .inl ⟨rfl, hg, by simpa using ht, rfl⟩

theorem readyAndProbed_ok {a : Agent} {c : Option ProbeChange} {pid seq : Nat}
    (h : (readyAndProbed a c).2 = .ok (pid, seq)) :
    (waitReady a).2 = .ready ∧ pid = (waitReady a).1.pid ∧ seq = (waitReady a).1.seq ∧
      (readyAndProbed a c).1.loaded = true ∧ (readyAndProbed a c).1.pid = pid ∧ (readyAndProbed a c).1.printFails = false := by
  unfold readyAndProbed at h ⊢
  dsimp only at h ⊢
  split at h
  · simp at h
  · next h1 =>
    split at h
    · simp at h
    · next h2 =>
      split at h
      · simp at h
      · next h3 =>
        split at h
        · simp at h
        · next h4 =>
          simp only [Except.ok.injEq, Prod.mk.injEq] at h
          obtain ⟨rfl, rfl⟩ := h
          simp only [h1, h2, h3, h4, Bool.false_eq_true, ↓reduceIte]
          simp only [bne_iff_ne, ne_eq, Decidable.not_not, Bool.not_eq_eq_eq_not, Bool.not_true] at h1 h2 h3
          simp_all

theorem remeasureReady_cases (s : State) (c : Option ProbeChange) :
    SumAll (fun r => r.2.exit = 3 ∧ r.1 = { s with agent := r.1.agent })
      (fun p => p.1 = { s with agent := p.1.agent } ∧
        (waitReady s.agent).2 = .ready ∧ p.2.1 = (waitReady s.agent).1.pid ∧ p.2.2 = (waitReady s.agent).1.seq ∧
        p.1.agent.loaded = true ∧ p.1.agent.pid = p.2.1)
      (remeasureReady s c) := by
  unfold remeasureReady
  dsimp only
  split
  · exact ⟨rfl, rfl⟩
  · next pid seq hrp =>
    obtain ⟨h1, h2, h3, h4, h5, -⟩ := readyAndProbed_ok hrp
    exact ⟨rfl, h1, h2, h3, h4, h5⟩

theorem remeasureStart_cases (s : State) (c : Option ProbeChange) :
    SumAll (fun r => r.2.exit = 3 ∧ r.1 = { s with agent := r.1.agent })
      (fun p => p.1 = { s with agent := p.1.agent } ∧ remeasureGuard s = none ∧ drillLockHeld s = false ∧
        (waitReady s.agent).2 = .ready ∧ p.2.1 = (waitReady s.agent).1.pid ∧ p.2.2 = (waitReady s.agent).1.seq ∧
        p.1.agent.loaded = true ∧ p.1.agent.pid = p.2.1)
      (remeasureStart s c) := by
  unfold remeasureStart
  split
  · exact ⟨rfl, rfl⟩
  · split
    · exact ⟨rfl, rfl⟩
    · next hl =>
      split
      · exact ⟨rfl, rfl⟩
      · next hg =>
        have hr := remeasureReady_cases s c
        cases hq : remeasureReady s c with
        | inl r => rw [hq] at hr; exact hr
        | inr p =>
          rw [hq] at hr
          obtain ⟨h0, h1, h2, h3, h4, h5⟩ := hr
          exact ⟨h0, hg, by simpa using hl, h1, h2, h3, h4, h5⟩

/-- Every remeasure refusal, including `agent-not-ready` and the in-transaction recheck, leaves all but the agent unchanged. -/
theorem P5_no_write {s : State} (hold : Bool) (c : Option ProbeChange) {out : Out}
    (ho : (step s (.remeasure hold c)).2 = some out) (hx : out.exit ≠ 0) :
    (step s (.remeasure hold c)).1 = { s with agent := (step s (.remeasure hold c)).1.agent } := by
  have hc := remeasureStart_cases s c
  simp only [step] at ho ⊢
  split at ho
  · next t o heq =>
    rw [heq] at hc
    exact hc.2
  · next p pid seq heq =>
    rw [heq] at hc
    split at ho
    · simp at ho
    · next hch =>
      rw [ite_eq_right_iff.mpr (fun h => absurd h hch)]
      simp only [finished, Option.some.injEq] at ho ⊢
      rcases remeasureFinish_cases p pid seq with hfin | hfin
      · rw [← ho] at hx; exact absurd hfin.1 hx
      · rw [hfin.2]; exact hc.1

/-! ## P6: a stale finalize writes nothing; the verdict is read in the committing transaction -/

theorem P6_captured {s p : State} {d : Bool} {r : ReportStart} (h : reportStart s d = .inr (p, r)) :
    r.windowEnd = s.windowEnd ∧ r.extendedAt = s.extendedAt ∧ r.generation = s.window.generation ∧
      r.start = s.window.start ∧ p = doctorRow s := by
  unfold reportStart at h
  dsimp only at h
  split at h
  · simp at h
  · split at h
    · simp at h
    · split at h
      · simp at h
      · simp only [Sum.inr.injEq, Prod.mk.injEq] at h
        obtain ⟨rfl, rfl⟩ := h
        exact ⟨rfl, rfl, rfl, rfl, rfl⟩

theorem P6_stale {u : State} {r : ReportStart}
    (hs : u.window.generation ≠ r.generation ∨ u.window.start ≠ r.start ∨ u.windowEnd ≠ r.windowEnd ∨
      u.extendedAt ≠ r.extendedAt ∨ u.phase = .rolledBack ∨ u.phase = .undoing) :
    (reportFinish u r).1 = u ∧ (reportFinish u r).2.exit = 3 := by
  unfold reportFinish
  dsimp only
  repeat (split; exact ⟨rfl, rfl⟩)
  exfalso
  rename_i h₁ h₂ h₃ h₄ _
  simp only [admitReport] at h₁
  simp_all

/-- A finalize that commits publishes the verdict of the rows it reads in that transaction. -/
theorem P6_reads_at_commit {u : State} {r : ReportStart} (hx : (reportFinish u r).2.exit ≠ 3) :
    (reportFinish u r).1.bound =
        some ⟨u.window.generation, u.window.stop, (verdict u r.doctorFails).outcome, (verdict u r.doctorFails).failing⟩ ∧
      (reportFinish u r).1.receipt = (verdict u r.doctorFails).ok := by
  unfold reportFinish at hx ⊢
  dsimp only at hx ⊢
  repeat (split at hx; exact absurd rfl hx)
  repeat' split
  all_goals first | exact ⟨rfl, rfl⟩ | simp_all

theorem rolledBack_absorbing {s t : State} (hs : Steps s t) (h : Inv s) (hp : s.phase = .rolledBack) :
    t.phase = .rolledBack := by
  induction hs with
  | refl => exact hp
  | tail e hst ih =>
    rename_i t'
    have ht := (hst.inv_grows h).1
    cases hm : e.movesPhase
    · rw [(step_good ht e).2.2 hm]; exact ih
    · cases e <;> simp [Event.movesPhase] at hm <;> simp only [step] <;> split <;> simp_all

theorem history_sandwich {s u v : State} (h₁ : Grows s u) (h₂ : Grows u v) (hv : v.history = s.history) :
    u.history = s.history := by
  obtain ⟨e₁, hh₁⟩ := h₁.history
  obtain ⟨e₂, hh₂⟩ := h₂.history
  have hl := congrArg List.length (hv.symm.trans (hh₂.trans (by rw [hh₁])))
  simp only [List.length_append] at hl
  rw [hh₁, List.length_eq_zero_iff.mp (by omega : e₁.length = 0), List.append_nil]

/-- If a remeasure, an extension or a rollback lands after the report's pre-await read, then every later
finalize of that report writes nothing. -/
theorem P6 {s p u v : State} {d : Bool} {r : ReportStart} (h : Inv s) (hst : reportStart s d = .inr (p, r))
    (hpu : Steps p u) (huv : Steps u v)
    (hchg : u.history ≠ s.history ∨ u.extendedAt ≠ s.extendedAt ∨ u.phase = .rolledBack) :
    (reportFinish v r).1 = v ∧ (reportFinish v r).2.exit = 3 := by
  obtain ⟨hwe, hex, hgen, -, hp⟩ := P6_captured hst
  have gp : Good s p := hp ▸ good_insert h _ _
  obtain ⟨hu, gpu⟩ := hpu.inv_grows gp.1
  have gsu := gp.2.1.trans gpu
  have guv := (huv.inv_grows hu).2
  have gsv := gsu.trans guv
  apply P6_stale
  by_cases hvh : v.history = s.history
  · have hus := history_sandwich gsu guv hvh
    rcases hchg with hh | hx | hr
    · exact absurd hus hh
    · right; right; right; left
      rw [hex]
      cases hse : s.extendedAt.isSome
      · have hsn : s.extendedAt = none := Option.isNone_iff_eq_none.mp (by simpa using hse)
        have hus' : u.extendedAt.isSome := by
          cases hue : u.extendedAt
          · rw [hue, hsn] at hx; exact absurd rfl hx
          · rfl
        have := (guv.extendOnce (hvh.trans hus.symm) hus').1
        rw [this]; exact hx
      · exact absurd (gsu.extendOnce hus hse).1 hx
    · right; right; right; right; left
      exact rolledBack_absorbing huv hu hr
  · left
    rw [hgen, window_generation, window_generation]
    obtain ⟨e, he⟩ := gsv.history
    intro hl
    rw [he, List.length_append] at hl
    have : e = [] := List.length_eq_zero_iff.mp (by omega)
    rw [this, List.append_nil] at he
    exact hvh he

/-! ## P7: readiness, drill-begin's bootout, and no `launchctl` call when a drill command is refused up front -/

theorem waitReady_keeps (a : Agent) :
    (waitReady a).1.loaded = a.loaded ∧ (waitReady a).1.mode = a.mode ∧ (waitReady a).1.pid = a.pid := by
  unfold waitReady; dsimp only; split <;> (try split) <;> exact ⟨rfl, rfl, rfl⟩

theorem waitReady_ready {a : Agent} (h : (waitReady a).2 = .ready) :
    a.loaded = true ∧ a.mode = .service ∧ a.printFails = false ∧ (waitReady a).1.tick = .svc a.pid (a.seq + 1) := by
  unfold waitReady at h ⊢
  dsimp only at h ⊢
  split at h
  · simp at h
  · split at h
    · simp at h
    · next h1 h2 =>
      split at h
      · next h3 => simp_all
      · simp at h

theorem waitReady_unloaded {a : Agent} (h : (waitReady a).2 = .unloaded) : (waitReady a).1.loaded = false := by
  rw [(waitReady_keeps a).1]
  unfold waitReady at h; dsimp only at h
  split at h
  · simp at h
  · next h1 =>
    split at h
    · simpa using (by assumption : (!a.loaded) = true)
    · split at h <;> simp at h

theorem waitReady_unconfirmed {a : Agent} (h : (waitReady a).2 = .loadedUnconfirmed) :
    (waitReady a).1.loaded = true ∧ a.mode ≠ .service := by
  rw [(waitReady_keeps a).1]
  unfold waitReady at h; dsimp only at h
  split at h
  · simp at h
  · split at h
    · simp at h
    · next h2 =>
      split at h
      · simp at h
      · next h3 => simp_all

theorem bootstrap_mode (a : Agent) : (bootstrap a).mode = a.mode := by
  unfold bootstrap; split <;> rfl

def Observed (s : State) (r : State × Out) : Prop :=
  (r.2.exit = 0 → r.2.agent = some .ready ∧ r.1.agent.loaded = true ∧ r.1.agent.mode = .service ∧
      r.1.agent.pid = (bootstrap s.agent).pid ∧ r.1.agent.tick = .svc (bootstrap s.agent).pid ((bootstrap s.agent).seq + 1)) ∧
  (r.2.agent = some .unloaded → r.1.agent.loaded = false) ∧
  (r.2.agent = some .loadedUnconfirmed → r.1.agent.loaded = true) ∧
  r.1.agent.mode = s.agent.mode

theorem observed_recover (s t : State) (ht : t.agent = s.agent) (out : Out) (hx : out.exit = 0 ↔ (recoverAgent t).2 = .ready)
    (ha : out.agent = some (recoverAgent t).2) : Observed s ((recoverAgent t).1, out) := by
  simp only [recoverAgent] at hx ha ⊢
  rw [ht] at hx ha ⊢
  have hk := waitReady_keeps (bootstrap s.agent)
  refine ⟨fun h0 => ?_, fun hu => ?_, fun hu => ?_, by simp [hk.2.1, bootstrap_mode]⟩
  · have hr := waitReady_ready (hx.mp h0)
    exact ⟨by rw [ha, hx.mp h0], by simp [hk.1, hr.1], by simp [hk.2.1, hr.2.1], by simp [hk.2.2], hr.2.2.2⟩
  · rw [ha] at hu; exact waitReady_unloaded (Option.some.inj hu)
  · rw [ha] at hu; exact (waitReady_unconfirmed (Option.some.inj hu)).1

theorem P7_abort {s : State} (hc : admitDrill s = none) (hl : drillLockHeld s = false) : Observed s (drillAbort s) := by
  unfold drillAbort
  simp only [hl, hc, Bool.false_eq_true, ↓reduceIte]
  apply observed_recover
  · split <;> rfl
  · split <;> simp
  · rfl

theorem drillDone_ok {s : State} (h0 : (drillDone s).2.exit = 0) :
    admitDrill s = none ∧ drillLockHeld s = false ∧ drillActive s = true ∧ doneFacts s = none := by
  unfold drillDone at h0
  dsimp only at h0
  split at h0
  · simp [refuse] at h0
  · next hc =>
    split at h0
    · simp [refuse] at h0
    · next hl =>
      split at h0
      · simp [refuse] at h0
      · next ha =>
        split at h0
        · simp [refuse] at h0
        · next hd => exact ⟨hc, by simpa using hl, by simpa using ha, hd⟩

theorem P7_done {s : State} (h0 : (drillDone s).2.exit = 0) : Observed s (drillDone s) := by
  obtain ⟨hc, hl, ha, hd⟩ := drillDone_ok h0
  unfold drillDone
  simp only [hc, hl, ha, hd, Bool.false_eq_true, ↓reduceIte, Bool.not_true]
  apply observed_recover
  · rfl
  · split <;> simp_all
  · rfl

/-- A loop that is not the loaded service's own (one-shot, terminal or throwing) never lets drill-abort or drill-done exit 0. -/
theorem P7_no_other_tick {s : State} (hm : s.agent.mode ≠ .service) :
    (drillAbort s).2.exit ≠ 0 ∧ (drillDone s).2.exit ≠ 0 := by
  constructor
  · intro h0
    cases hl : drillLockHeld s
    · cases hc : admitDrill s
      · have := (P7_abort hc hl).1 h0
        exact hm ((P7_abort hc hl).2.2.2 ▸ this.2.2.1)
      · simp [drillAbort, hl, hc, refuse] at h0
    · simp [drillAbort, hl, refuse] at h0
  · intro h0
    have hobs := P7_done h0
    exact hm (hobs.2.2.2 ▸ (hobs.1 h0).2.2.1)

theorem beginFinish_cases (s : State) (sw : Bool) :
    ((beginFinish s sw).2.exit = 0 ∧ admitDrill s = none ∧ s.drillDoneAt = none ∧ s.phase = .cutover ∧
      (beginFinish s sw).1 = { s with drillBeganAt := some s.now, binding := some ⟨s.nextToken, s.ids.switch⟩,
                                      nextToken := s.nextToken + 1 }) ∨
    ((beginFinish s sw).2.exit ≠ 0) := by
  unfold beginFinish beginRecover
  split
  · right; dsimp only; split <;> simp
  · split
    · right; dsimp only; split <;> simp
    · next hp =>
      left
      unfold beginPrecheck at hp
      split at hp
      · simp at hp
      · next hc =>
        split at hp
        · simp at hp
        · next ha =>
          split at hp
          · simp at hp
          · next hd =>
            refine ⟨rfl, hc, by simpa using hd, ?_, rfl⟩
            unfold admitDrill at hc; split at hc
            · simp at hc
            · split at hc <;> simp_all

theorem beginStart_cases (s : State) :
    SumAll (fun r => r.2.exit ≠ 0)
      (fun p => p = { s with agent := bootout s.agent } ∧ drillLockHeld s = false ∧ p.agent.mode ≠ .terminal ∧
        p.agent.printFails = false)
      (beginStart s) := by
  unfold beginStart beginRecover
  dsimp only
  split
  · simp [SumAll, refuse]
  · next hl =>
    split
    · simp [SumAll, refuse]
    · split
      · simp only [SumAll]; split <;> simp
      · next hm =>
        split
        · simp only [SumAll]; split <;> simp
        · next hpf => exact ⟨rfl, by simpa using hl, by simpa using hm, by simpa using hpf⟩

/-- drill-begin gets past its bootout only after the auto lock came free (no terminal loop holds it) and the probe
answered, reading the service unloaded. -/
theorem P7_begin_probe {s p : State} (h : beginStart s = .inr p) :
    p.agent.loaded = false ∧ p.agent.printFails = false ∧ p.agent.mode ≠ .terminal := by
  have hc := beginStart_cases s
  rw [h] at hc
  obtain ⟨rfl, -, hm, hpf⟩ := hc
  exact ⟨rfl, hpf, hm⟩

/-- P9's core: no row present when an attempt is marked (by id, so also one sharing the mark's clock value)
is a switch fact of that attempt. -/
theorem P9_rows_before_mark {s : State} (h : Inv s) {r : Row} (hr : r ∈ s.rows) (w : Window) (tok last : Nat) :
    factCounts w ⟨tok, s.ids.switch⟩ last r = false := by
  cases hf : factCounts w ⟨tok, s.ids.switch⟩ last r
  · rfl
  · obtain ⟨ht, hid, -⟩ := P4_fact.mp hf
    have := h.rowIds r hr
    rw [ht] at this
    simp only [Ids.get] at this hid
    omega

def FreshAttempt (u : State) : Prop :=
  drillActive u = true ∧ u.agent.loaded = false ∧
    ∃ b, u.binding = some b ∧ ∀ r ∈ u.rows, ∀ w last, factCounts w b last r = false

theorem begin_exit0 {s : State} (h : Inv s) {e : Event}
    (he : (∃ hold, e = .drillBegin hold) ∨ e = .drillBeginBehindSwitch ∨ (e = .resume ∧ s.pending = .drillBegin))
    {out : Out} (ho : (step s e).2 = some out) (hx : out.exit = 0) : FreshAttempt (step s e).1 := by
  have fin : ∀ t sw, Inv t → t.agent.loaded = false → (beginFinish t sw).2.exit = 0 → FreshAttempt (beginFinish t sw).1 := by
    intro t sw ht hl h0
    rcases beginFinish_cases t sw with ⟨-, -, hd, hph, heq⟩ | hne
    · rw [heq]
      exact ⟨by simp [drillActive, hph, hd], hl, ⟨_, rfl, fun r hr w last => P9_rows_before_mark ht hr w _ last⟩⟩
    · exact absurd h0 hne
  have hs := beginStart_cases s
  have hg := good_beginStart h
  rcases he with ⟨hold, rfl⟩ | rfl | ⟨rfl, hp⟩
  · simp only [step] at ho ⊢
    split at ho
    · split at ho
      · next t o heq => rw [heq] at hs; simp only [Option.some.injEq] at ho; rw [← ho] at hx; exact absurd hx hs
      · simp at ho
    · next hch =>
      rw [ite_eq_right_iff.mpr (fun h => absurd h hch)]
      simp only [finished, drillBegin, Option.some.injEq] at ho ⊢
      split at ho
      · next t o heq =>
        rw [heq] at hs; rw [← ho] at hx; exact absurd hx hs
      · next p heq =>
        rw [heq] at hs hg
        rw [← ho] at hx
        exact fin p _ hg.1.1 (by rw [hs.1]; rfl) hx
  · simp only [step, finished, drillBeginBehindSwitch, Option.some.injEq] at ho ⊢
    split at ho
    · next t o heq => rw [heq] at hs; rw [← ho] at hx; exact absurd hx hs
    · next p heq =>
      rw [heq] at hs hg
      rw [← ho] at hx
      split at hx
      · exact fin _ false (good_insert (good_clear hg.1.1).1 _ _).1 (by simp [insert, hs.1, bootout]) hx
      · exact fin p false hg.1.1 (by rw [hs.1]; rfl) hx
  · simp only [step, resume, hp, finished, Option.some.injEq] at ho ⊢
    rw [← ho] at hx
    exact fin _ false (good_clear h).1 (h.beginUnloaded hp) hx

/-- drill-begin exits 0 only with the drill active and the service booted out, also when it was paused
before the switch lock or waited behind a switch. -/
theorem P7_begin {s : State} (h : Inv s) {e : Event}
    (he : (∃ hold, e = .drillBegin hold) ∨ e = .drillBeginBehindSwitch ∨ (e = .resume ∧ s.pending = .drillBegin))
    {out : Out} (ho : (step s e).2 = some out) (hx : out.exit = 0) :
    drillActive (step s e).1 = true ∧ (step s e).1.agent.loaded = false :=
  ⟨(begin_exit0 h he ho hx).1, (begin_exit0 h he ho hx).2.1⟩

/-- Outside `cutover`, under the retirement fence or with `drill.lock` held, a drill command refuses,
changes nothing and makes no `launchctl` call (its output carries no bootout, bootstrap or print). -/
theorem P7_quiet {s : State} (hq : admitDrill s ≠ none ∨ drillLockHeld s = true) {e : Event}
    (he : (∃ hold, e = .drillBegin hold) ∨ e = .drillBeginBehindSwitch ∨ e = .drillAbort ∨ e = .drillDone) :
    ∃ c, step s e = (s, some (refuse c)) := by
  have hstart : ∃ c, beginStart s = .inl (s, refuse c) := by
    unfold beginStart beginPrecheck
    rcases hq with hq | hq
    · split
      · exact ⟨_, rfl⟩
      · obtain ⟨c, hc⟩ := Option.ne_none_iff_exists'.mp hq
        simp only [hc]; exact ⟨c, rfl⟩
    · simp only [hq, ↓reduceIte]; exact ⟨_, rfl⟩
  obtain ⟨c, hc⟩ := hstart
  rcases he with ⟨hold, rfl⟩ | rfl | rfl | rfl
  · refine ⟨c, ?_⟩
    simp only [step, drillBegin, finished, hc]
    split <;> rfl
  · exact ⟨c, by simp [step, drillBeginBehindSwitch, finished, hc]⟩
  · rcases hq with hq | hq
    · obtain ⟨c', hc'⟩ := Option.ne_none_iff_exists'.mp hq
      cases hl : drillLockHeld s
      · exact ⟨c', by simp [step, drillAbort, finished, hl, hc']⟩
      · exact ⟨.drillBusy, by simp [step, drillAbort, finished, hl]⟩
    · exact ⟨.drillBusy, by simp [step, drillAbort, finished, hq]⟩
  · cases ha : admitDrill s
    · rcases hq with hq | hq
      · exact absurd ha hq
      · exact ⟨.drillBusy, by simp [step, drillDone, finished, ha, hq]⟩
    · rename_i c'; exact ⟨c', by simp [step, drillDone, finished, ha]⟩

theorem refuse_quiet (c : Code) : (refuse c).bootouts = 0 ∧ (refuse c).bootstraps = 0 ∧ (refuse c).probed = false :=
  ⟨rfl, rfl, rfl⟩

/-! ## P8: the row floor -/

theorem P8_finalize_floor {s : State} {r : ReportStart} (hx : (reportFinish s r).2.exit ≠ 3) :
    max r.reportAt (s.window.stop + 1) ≤ (reportFinish s r).1.floor := by
  unfold reportFinish at hx ⊢
  dsimp only at hx ⊢
  repeat (split at hx; exact absurd rfl hx)
  repeat' split
  all_goals first | exact Nat.le_max_right _ _ | simp_all

theorem P8_remeasure_floor (s : State) : s.now ≤ (commitRemeasure s).floor ∧ (commitRemeasure s).window.start = s.now :=
  ⟨Nat.le_max_right _ _, by rw [commit_window]⟩

/-- Every row committed after `s`, by any later events, is stored at or above `s`'s floor. -/
theorem P8_later_rows {s t : State} (h : Inv s) (hs : Steps s t) :
    ∃ extra, t.rows = s.rows ++ extra ∧ ∀ r ∈ extra, s.floor ≤ r.ts := by
  obtain ⟨e, he, hr⟩ := (hs.inv_grows h).2.rows
  exact ⟨e, he, fun r hm => (hr r hm).1⟩

/-- `List.filter_eq_nil_iff` without its `Classical.choice`. -/
theorem filter_nil_of {p : Row → Bool} : ∀ {l : List Row}, (∀ r ∈ l, p r = false) → l.filter p = []
  | [], _ => rfl
  | r :: l, h => by
    rw [List.filter_cons, h r (List.mem_cons_self ..)]
    exact filter_nil_of fun x hx => h x (List.mem_cons_of_mem _ hx)

/-- Over an unchanged window whose end is below the floor, later rows change no window-row count. -/
theorem P8_stable {u v : State} (h : Inv u) (hs : Steps u v) (hw : v.window = u.window)
    (hf : u.window.stop < u.floor) (k : RowKind) : countedOf v k = countedOf u k := by
  obtain ⟨e, he, hr⟩ := P8_later_rows h hs
  unfold countedOf
  rw [he, hw, List.filter_append]
  have hnil : List.filter (fun r => r.kind == k && u.window.counts r) e = [] := by
    refine filter_nil_of fun r hm => ?_
    have hts : ¬ r.ts ≤ u.window.stop := Nat.not_le_of_lt (Nat.lt_of_lt_of_le hf (hr r hm))
    simp [Window.counts, hts]
  rw [hnil, List.append_nil]

/-- A committed finalize that did not extend leaves the floor above its window's end, so P8_stable applies to a rerun. -/
theorem P8_rerun {s : State} {r : ReportStart} (hx : (reportFinish s r).2.exit ≠ 3)
    (hext : (reportFinish s r).1.windowEnd = s.windowEnd) :
    (reportFinish s r).1.window.stop < (reportFinish s r).1.floor := by
  have := P8_finalize_floor hx
  rw [window_stop, hext]; rw [window_stop] at this; omega

/-! ## P9: attempt binding -/

theorem P9_begin {s : State} (h : Inv s) {e : Event}
    (he : (∃ hold, e = .drillBegin hold) ∨ e = .drillBeginBehindSwitch ∨ (e = .resume ∧ s.pending = .drillBegin))
    {out : Out} (ho : (step s e).2 = some out) (hx : out.exit = 0) :
    ∃ b, (step s e).1.binding = some b ∧ ∀ r ∈ (step s e).1.rows, ∀ w last, factCounts w b last r = false :=
  (begin_exit0 h he ho hx).2.2

/-- The undo marker is published only for the attempt captured at the dry run's start, if it is still the active one. -/
theorem P9_marker {s : State} {g tk : Nat} (hm : (undoFinish s g tk).1.marker ≠ s.marker) :
    activeRef s = some (g, tk) ∧ (undoFinish s g tk).1.marker = some ⟨g, tk, s.now⟩ := by
  unfold undoFinish at hm ⊢
  cases hc : admitUndoRecord s with
  | some c => simp [hc] at hm
  | none =>
    simp only [hc] at hm ⊢
    by_cases ha : (activeRef s == some (g, tk)) = true
    · simp only [ha, ↓reduceIte]
      exact ⟨beq_iff_eq.mp ha, trivial⟩
    · simp [ha] at hm

/-- A marker from an earlier attempt never counts for a new one: the new token is the next unused one. -/
theorem P9_old_marker {s : State} (h : Inv s) {m : Marker} (hm : s.marker = some m) (w : Window) (a last : Nat) :
    markerCounts w ⟨s.nextToken, a⟩ last (some m) = false := by
  have := h.marker m hm
  simp only [markerCounts, Bool.and_eq_false_iff, beq_eq_false_iff_ne, ne_eq, decide_eq_false_iff_not]
  left; left; right; omega

/-- drill-done needs an active, bound attempt with all four facts. -/
theorem P9_done {s : State} (h : Inv s) (hx : (drillDone s).2.exit = 0) :
    drillActive s = true ∧ s.binding.isSome = true ∧ missingFacts s s.now = [] := by
  obtain ⟨-, -, ha, hd⟩ := drillDone_ok hx
  refine ⟨ha, h.began ?_, (doneFacts_none hd).2⟩
  simp only [drillActive, Bool.and_eq_true] at ha
  exact ha.1.2

/-! ## P10: the remeasure gate -/

theorem P10_finish {s : State} {pid seq : Nat} (hx : (remeasureFinish s pid seq).2.exit = 0) :
    remeasureGuard s = none ∧ stillConfirmed s.agent.tick pid seq = true ∧ (remeasureFinish s pid seq).1 = commitRemeasure s := by
  rcases remeasureFinish_cases s pid seq with h | h
  · exact h.2
  · rw [h.1] at hx; simp at hx

/-- Remeasure reaches its commit only after readiness and a probe that still shows the observed pid. -/
theorem P10_start {s : State} {c : Option ProbeChange} {p : State × Nat × Nat} (h : remeasureStart s c = .inr p) :
    remeasureGuard s = none ∧ drillLockHeld s = false ∧ (waitReady s.agent).2 = .ready ∧
      p.2.1 = (waitReady s.agent).1.pid ∧ p.1.agent.loaded = true ∧ p.1.agent.pid = p.2.1 := by
  have hc := remeasureStart_cases s c
  rw [h] at hc
  obtain ⟨-, h1, h2, h3, h4, -, h5, h6⟩ := hc
  exact ⟨h1, h2, h3, h4, h5, h6⟩

/-- While a remeasure holds `drill.lock`, from inside its readiness wait to its commit, every drill command refuses
and changes nothing, so no drill-begin bootout falls between its observation and its commit. -/
theorem P10_drill_blocked {s : State} (hp : remeasurePending s = true) {e : Event}
    (he : (∃ hold, e = .drillBegin hold) ∨ e = .drillBeginBehindSwitch ∨ e = .drillAbort ∨ e = .drillDone) :
    ∃ c, step s e = (s, some (refuse c)) :=
  P7_quiet (.inr (by unfold remeasurePending at hp; unfold drillLockHeld; split at hp <;> simp_all)) he

theorem hist_beginFinish (s : State) (sw : Bool) : (beginFinish s sw).1.history = s.history := by
  unfold beginFinish beginRecover recoverAgent; repeat' split
  all_goals rfl

theorem hist_beginStart (s : State) :
    SumAll (fun r => r.1.history = s.history) (fun p => p.history = s.history) (beginStart s) := by
  unfold beginStart beginRecover recoverAgent; dsimp only; repeat' split
  all_goals rfl

theorem hist_insertN (s : State) (k : RowKind) (c n : Nat) : (insertN s k c n).history = s.history := by
  induction n generalizing s with
  | zero => rfl
  | succ n ih => exact ih (insert s k c)

theorem hist_drillAbort (s : State) : (drillAbort s).1.history = s.history := by
  unfold drillAbort recoverAgent; dsimp only; repeat' split
  all_goals rfl

theorem hist_drillDone (s : State) : (drillDone s).1.history = s.history := by
  unfold drillDone recoverAgent; dsimp only; repeat' split
  all_goals rfl

theorem hist_undoFinish (s : State) (g tk : Nat) : (undoFinish s g tk).1.history = s.history := by
  unfold undoFinish; repeat' split
  all_goals rfl

theorem hist_reportStart (s : State) (d : Bool) :
    SumAll (fun r => r.1.history = s.history) (fun p => p.1.history = s.history) (reportStart s d) := by
  unfold reportStart; dsimp only; repeat' split
  all_goals rfl

theorem hist_reportFinish (s : State) (r : ReportStart) : (reportFinish s r).1.history = s.history := by
  unfold reportFinish; dsimp only; repeat' split
  all_goals rfl

/-- Only a remeasure commit changes the window history, and it commits only with every §4.2 guard true and the
confirmed tick still current in the committing state (immediately, or when its paused commit resumes). -/
theorem P10_commit {s : State} (e : Event) (hc : (step s e).1.history ≠ s.history) :
    ∃ t pid seq, remeasureGuard t = none ∧ stillConfirmed t.agent.tick pid seq = true ∧
      (step s e).1 = commitRemeasure t ∧
      ((∃ hold c, e = .remeasure hold c ∧ remeasureStart s c = .inr (t, pid, seq)) ∨
        (e = .remeasureWait ∧ remeasureStart s none = .inr (t, pid, seq)) ∨
        (e = .resume ∧ s.pending = .remeasure pid seq ∧ t = { s with pending := .none }) ∨
        (e = .resume ∧ s.pending = .remeasureWait ∧ remeasureReady { s with pending := .none } none = .inr (t, pid, seq))) := by
  cases e with
  | remeasure hold c =>
    have hs := remeasureStart_cases s c
    simp only [step] at hc ⊢
    split at hc
    · next t o heq =>
      rw [heq] at hs
      exact absurd (by simpa using congrArg State.history hs.2) hc
    · next p pid seq heq =>
      rw [heq] at hs
      have hp1 : p.history = s.history := by simpa using congrArg State.history hs.1
      split at hc
      · exact absurd hp1 hc
      · next hch =>
        rw [ite_eq_right_iff.mpr (fun h => absurd h hch)]
        simp only [finished] at hc ⊢
        rcases remeasureFinish_cases p pid seq with hf | hf
        · exact ⟨p, pid, seq, hf.2.1, hf.2.2.1, hf.2.2.2, .inl ⟨hold, c, rfl, heq⟩⟩
        · rw [hf.2] at hc; exact absurd hp1 hc
  | remeasureWait =>
    have hs := remeasureStart_cases s none
    simp only [step] at hc ⊢
    split at hc
    · exact absurd rfl hc
    · next hw =>
      rw [ite_eq_right_iff.mpr (fun h => absurd h hw)]
      split at hc
      · next t o heq =>
        rw [heq] at hs
        exact absurd (by simpa using congrArg State.history hs.2) hc
      · next p pid seq heq =>
        rw [heq] at hs
        have hp1 : p.history = s.history := by simpa using congrArg State.history hs.1
        simp only [finished] at hc ⊢
        rcases remeasureFinish_cases p pid seq with hf | hf
        · exact ⟨p, pid, seq, hf.2.1, hf.2.2.1, hf.2.2.2, .inr (.inl ⟨trivial, heq⟩)⟩
        · rw [hf.2] at hc; exact absurd hp1 hc
  | resume =>
    cases hp : s.pending with
    | none => simp [step, resume, hp] at hc
    | remeasure pid seq =>
      simp only [step, resume, hp, finished] at hc ⊢
      rcases remeasureFinish_cases { s with pending := .none } pid seq with hf | hf
      · refine ⟨_, pid, seq, hf.2.1, hf.2.2.1, hf.2.2.2, ?_⟩
        simp
      · rw [hf.2] at hc; exact absurd rfl hc
    | remeasureWait =>
      simp only [step, resume, hp] at hc ⊢
      have hr := remeasureReady_cases { s with pending := .none } none
      cases hq : remeasureReady { s with pending := .none } none with
      | inl r =>
        obtain ⟨s', o⟩ := r
        rw [hq] at hr
        simp only [hq] at hc
        exact absurd (by simpa using congrArg State.history hr.2) hc
      | inr p =>
        obtain ⟨t, pid, seq⟩ := p
        rw [hq] at hr
        simp only [hq, finished] at hc ⊢
        have ht : t.history = s.history := by simpa using congrArg State.history hr.1
        rcases remeasureFinish_cases t pid seq with hf | hf
        · exact ⟨t, pid, seq, hf.2.1, hf.2.2.1, hf.2.2.2, .inr (.inr (.inr ⟨trivial, trivial, by simp⟩))⟩
        · rw [hf.2] at hc; exact absurd ht hc
    | drillBegin => simp only [step, resume, hp, finished] at hc; exact absurd (hist_beginFinish _ _) hc
    | report r => simp only [step, resume, hp, finished] at hc; exact absurd (hist_reportFinish _ _) hc
    | undo g tk => simp only [step, resume, hp, finished] at hc; exact absurd (hist_undoFinish _ _ _) hc
    | switch k => simp only [step, resume, hp] at hc; exact absurd rfl hc
  | write k n c => exact absurd (hist_insertN s k c n) hc
  | drillBegin hold =>
    have hs := hist_beginStart s
    simp only [step, drillBegin, finished] at hc
    split at hc
    · split at hc
      · next heq => rw [heq] at hs; exact absurd hs hc
      · next heq => rw [heq] at hs; exact absurd hs hc
    · split at hc
      · next heq => rw [heq] at hs; exact absurd hs hc
      · next p heq => rw [heq] at hs; exact absurd ((hist_beginFinish _ _).trans hs) hc
  | drillBeginBehindSwitch =>
    have hs := hist_beginStart s
    simp only [step, drillBeginBehindSwitch, finished] at hc
    split at hc
    · next heq => rw [heq] at hs; exact absurd hs hc
    · next p heq =>
      rw [heq] at hs
      split at hc
      · exact absurd (by rw [hist_beginFinish]; exact hs) hc
      · exact absurd (by rw [hist_beginFinish]; exact hs) hc
  | drillAbort => exact absurd (hist_drillAbort s) hc
  | drillDone => exact absurd (hist_drillDone s) hc
  | undoDryRun hold =>
    simp only [step, finished] at hc
    repeat' split at hc
    all_goals first | exact absurd rfl hc | exact absurd (hist_undoFinish _ _ _) hc
  | report hold d =>
    have hs := hist_reportStart s d
    simp only [step, finished] at hc
    split at hc
    · next heq => rw [heq] at hs; exact absurd hs hc
    · next p r heq =>
      rw [heq] at hs
      split at hc
      · exact absurd hs hc
      · exact absurd ((hist_reportFinish _ _).trans hs) hc
  | switchHold k =>
    simp only [step] at hc
    split at hc <;> exact absurd rfl hc
  | fence | undo | rollback | retire =>
    simp only [step] at hc
    split at hc <;> exact absurd rfl hc
  | advance _ | tick _ | mode _ | printFails _ | bootstrapLoads _ | unload | lockDrill | unlockDrill | journal =>
    exact absurd rfl hc

theorem steps_run_aux (acc : State × List (Option Out)) (evs : List Event) :
    Steps acc.1 (evs.foldl (fun (a : State × List (Option Out)) e => let r := step a.1 e; (r.1, a.2 ++ [r.2])) acc).1 := by
  induction evs generalizing acc with
  | nil => exact .refl _
  | cons e evs ih =>
    simp only [List.foldl_cons]
    exact (Steps.tail e (.refl _)).trans (ih ((step acc.1 e).1, acc.2 ++ [(step acc.1 e).2]))

theorem reachable_run (c n : Nat) (evs : List Event) : Reachable (run (initial c n) evs).1 :=
  ⟨c, n, steps_run_aux (initial c n, []) evs⟩

/-! ## Non-vacuity: every property's premise is reachable from `initial` -/

def failTrace : List Event := [.advance (W7 + 1), .write .relogin 1 1, .report false false]
def drillTrace : List Event :=
  [.drillBegin false, .write .usage5xx 1 0, .write .failStep8 1 0, .write .breakerRows 1 0, .undoDryRun false]

/-- P3_generation, P4_fence, P10_commit: a failed window's remeasure commits the one replacement. -/
theorem witness_remeasure_commits :
    (step (run (initial 0 0) failTrace).1 (.remeasure false none)).1.history.length = 1 := by decide

/-- P3_second_caller, P10_drill_blocked: while a remeasure is paused before its commit, a second remeasure refuses
`retirement-locked` and drill-begin refuses `drill-busy`. -/
theorem witness_remeasure_paused :
    let s := (run (initial 0 0) (failTrace ++ [.remeasure true none])).1
    remeasurePending s = true ∧ (step s (.remeasure false none)).2 = some (refuse .retirementLocked) ∧
      (step s (.drillBegin false)).2 = some (refuse .drillBusy) := by
  decide

/-- P3_second_caller, P10_drill_blocked, P10_commit: a remeasure paused inside its readiness wait already holds both
locks, and on resume it waits, probes and commits. -/
theorem witness_remeasure_waiting :
    let s := (run (initial 0 0) (failTrace ++ [.remeasureWait])).1
    s.pending = .remeasureWait ∧ (step s (.remeasure false none)).2 = some (refuse .retirementLocked) ∧
      (step s (.drillBegin false)).2 = some (refuse .drillBusy) ∧ (step s .resume).1.history.length = 1 := by
  decide

/-- P5_refused: a remeasure before the window ends refuses `window-not-ended`. -/
theorem witness_remeasure_early :
    let s := (run (initial 0 0) [.write .relogin 1 0]).1
    remeasurePending s = false ∧ drillLockHeld s = false ∧ remeasureGuard s = some .windowNotEnded := by
  decide

/-- P10_start's probe: a pid that changes between readiness and the probe refuses `agent-not-ready` (`pid-changed`);
`witness_remeasure_commits` reaches the other side, a remeasure past its probe. -/
theorem witness_pid_changed : (step (run (initial 0 0) failTrace).1 (.remeasure false (some .respawn))).2 =
    some { refuse .agentNotReady with probed := true, agent := some .pidChanged } := by decide

/-- P6: a remeasure that commits while a report is paused makes that report's finalize refuse `window-changed`. -/
theorem witness_report_window_changed :
    let s := (run (initial 0 0) (failTrace ++ [.report true false, .remeasure false none])).1
    (step s .resume).2 = some (refuse .windowChanged) := by decide

/-- P2_width, P3_extend_once: a short window with no failure extends once to 14 days, and a later report keeps that end. -/
theorem witness_extend_once :
    let s := (run (initial 0 0) [.write .health 1 1, .advance (W7 + 1), .report false false]).1
    s.extendedAt = some (W7 + 1) ∧ s.windowEnd = W14 ∧ (step (step s (.advance W7)).1 (.report false false)).1.windowEnd = W14 := by
  decide

/-- P8_rerun: a committed report that did not extend leaves the floor above its window's end. -/
theorem witness_report_floor :
    let s := (run (initial 0 0) failTrace).1
    s.bound.isSome = true ∧ s.windowEnd = W7 ∧ s.window.stop < s.floor := by decide

/-- P8_later_rows, P8_stable: a row captured before the end but committed after the report lands at the floor, outside
the window it would have changed. -/
theorem witness_late_row :
    let s := (run (initial 0 0) failTrace).1
    let t := (step s (.write .relogin 1 1)).1
    (countedOf t .relogin).length = 1 ∧ t.rows.getLast?.map (·.ts) = some (W7 + 1) := by
  decide

/-- P7_begin, P7_done, P9_done: drill-begin exits 0 after one bootout, and a drill with every fact exits 0 from
drill-done after one bootstrap and a confirmed tick. -/
theorem witness_drill_done :
    (run (initial 0 0) [.drillBegin false]).2 = [some { exit := 0, bootouts := 1, probed := true }] ∧
    (run (initial 0 0) (drillTrace ++ [.drillDone])).2.getLast? =
      some (some { exit := 0, bootstraps := 1, probed := true, agent := some .ready }) := by
  decide

/-- P7_abort: abort restores and confirms the agent, and reports `agent-not-ready` when only a terminal loop ticks. -/
theorem witness_abort :
    (run (initial 0 0) [.drillBegin false, .drillAbort]).2.getLast? = some (some
      { exit := 0, bootstraps := 1, probed := true, agent := some .ready, aborted := some true }) ∧
    (run (initial 0 0) [.drillBegin false, .mode .terminal, .drillAbort]).2.getLast? = some (some
      { exit := 1, code := some .agentNotReady, bootstraps := 1, probed := true, agent := some .loadedUnconfirmed,
        aborted := some true }) := by
  decide

/-- P7_quiet: under the retirement fence, abort of an active drill refuses `retirement-in-progress`. -/
theorem witness_fenced_abort :
    let s := (run (initial 0 0) [.drillBegin false, .fence]).1
    drillActive s = true ∧ (step s .drillAbort).2 = some (refuse .retirementInProgress) := by decide

/-- P9_marker, P9_old_marker: the undo dry run marks the active attempt; after a new begin, neither that marker nor the
earlier attempt's facts count. -/
theorem witness_marker :
    let s := (run (initial 0 0) drillTrace).1
    let t := (run (initial 0 0) (drillTrace ++ [.drillAbort, .drillBegin false])).1
    s.marker = some ⟨0, 1, 0⟩ ∧ activeRef s = some (0, 1) ∧ missingFacts s s.now = [] ∧
      t.marker = s.marker ∧ missingFacts t t.now = allFacts := by
  decide

/-- P9_begin: a begin queued behind a switch binds after that switch's row, so the row is not the attempt's fact. -/
theorem witness_behind_switch :
    let s := (run (initial 0 0) [.switchHold .failStep8, .drillBeginBehindSwitch]).1
    s.binding = some ⟨1, 1⟩ ∧ s.rows.map (·.ts) = [0] ∧ s.drillBeganAt = some 0 ∧ missingFacts s s.now = allFacts := by
  decide

/-- P4_abort: after the end, abort records none of the facts dated after it, though a row or the marker for each is
above the fence and dated by now. -/
theorem witness_abort_after_end :
    let s := (run (initial 0 0) [.drillBegin false, .advance (W7 + 1), .write .usage5xx 1 (W7 + 1),
      .write .failStep8 1 (W7 + 1), .write .breakerRows 1 (W7 + 1), .undoDryRun false]).1
    (s.binding.any fun b => allFacts.all (factPresent s b s.now)) = true ∧
      (step s .drillAbort).1.attempts.map (·.factsPresent) = [[]] := by
  decide

/-- P4_done_records, P4_done_missing: drill-done refuses a fact dated after its now, though the row is above the fence
and inside the window, and records the drill once now reaches it. -/
theorem witness_done_future_fact :
    let s := (run (initial 0 0) [.drillBegin false, .write .usage5xx 1 0, .write .failStep8 1 0,
      .write .breakerRows 1 DAY, .undoDryRun false]).1
    (s.binding.any fun b => factPresent s b s.window.stop .breakerRows) = true ∧
      doneFacts s = some (.drillRowsMissing, [.breakerRows]) ∧
      (run s [.drillDone, .advance DAY, .drillDone]).1.attempts.map (·.factsPresent) = [allFacts] := by
  decide

/-- P4_recorded, P4_recorded_missing: a breaker row written after the report raised the floor lands past the end, so
it never supplies the fact to a drill done inside the window. Seeded, because drill-done itself refuses before a trace
can reach a done drill without its facts. -/
theorem witness_recorded_late_row :
    let s := (run (initial 0 0) [.drillBegin false, .write .usage5xx 1 0, .write .failStep8 1 0, .undoDryRun false,
      .advance (W7 + 1), .report false false, .write .breakerRows 1 0]).1
    let t := { s with drillDoneAt := some 0 }
    (t.binding.any fun b => factPresent t b t.now .breakerRows) = true ∧
      recordedDrill t = some (.drillRowsMissing, [.breakerRows]) := by
  decide

/-! ## The stored history -/

/-- P11 (history): a valid entry ends strictly before its replacement starts. -/
theorem Entry.valid_stop_lt {e : Entry} (h : e.valid = true) : e.stop < e.replacedAt := by
  simp [Entry.valid] at h
  exact h.2

/-- P11: so no stored ts counts in both the replaced window, which ends at `stop`, and the window that starts at
`replacedAt`. `replacedAt = stop` with both endpoints inclusive was the T4b false PASS. -/
theorem replaced_disjoint {e : Entry} (h : e.valid = true) {ts : Nat} (hts : ts ≤ e.stop) : ts < e.replacedAt :=
  Nat.lt_of_le_of_lt hts (Entry.valid_stop_lt h)

/-- P11: an invalid entry of any lifecycle, including another lifecycle's, invalidates the whole history. Filtering by
lifecycle before validating was the other T4b false PASS. -/
theorem historyValid_of_invalid_entry {c : Nat} {entries : List Entry} {e : Entry} (he : e ∈ entries)
    (hv : e.valid = false) : historyValid c entries = false := by
  have hall : entries.all Entry.valid = false := by
    cases h : entries.all Entry.valid with
    | false => rfl
    | true =>
      have := List.all_eq_true.mp h e he
      rw [hv] at this
      exact absurd this (by decide)
  simp [historyValid, hall]

/-- P11: over an invalid history every report refuses `window-state-invalid` and leaves the state unchanged. -/
theorem reportStep_invalid {entries : List Entry} {s : State} (h : historyValid s.cutoverAt entries = false)
    (hold d : Bool) : reportStep entries s (.report hold d) = (s, some (refuse .windowStateInvalid)) := by
  simp [reportStep, h]

end CutoverWindow

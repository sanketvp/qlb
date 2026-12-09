import Model

namespace PiCodexProbeGate

theorem step_of_closed (s : State) (st : Step) (h : admission s st.input ≠ .send) : step s st = s := by
  cases st with
  | run i o r =>
    simp only [Step.input] at h
    cases hd : admission s i with
    | send => exact absurd hd h
    | closed g => simp [step, hd]
  | crash i =>
    simp only [Step.input] at h
    cases hd : admission s i with
    | send => exact absurd hd h
    | closed g => simp [step, hd]

theorem lastAttempt_of_send (s : State) (st : Step) (h : admission s st.input = .send) :
    (step s st).lastAttempt = some st.input.now := by
  cases st with
  | run i o r =>
    simp only [Step.input] at h
    cases o <;> simp [step, h, result, preSend, Step.input]
  | crash i =>
    simp only [Step.input] at h
    simp [step, h, preSend, Step.input]

theorem closed_keeps_state (s : State) (i : Input) (g : Gate) (o : Outcome) (r : Nat)
    (h : admission s i = .closed g) :
    step s (.run i o r) = s ∧ step s (.crash i) = s := by
  simp [step, h]

theorem send_implies_gates_open (s : State) (i : Input) (h : admission s i = .send) :
    i.attributable = true ∧
    (∃ e, i.expMs = some e ∧ i.now < e) ∧
    (∀ a, s.lastAttempt = some a → a + spacingMs ≤ i.now) ∧
    (∀ u, s.retryUntil = some u → u ≤ i.now) ∧
    (∀ b, i.cliBackoffUntilS = some b → b * 1000 ≤ i.now) := by
  unfold admission at h
  by_cases hA : i.attributable = true
  · by_cases hE : expiredAt i.expMs i.now = true
    · simp [hA, hE] at h
    · by_cases hS : spacingClosed s i.now = true
      · simp [hA, hE, hS] at h
      · by_cases hR : retryClosed s i.now = true
        · simp [hA, hE, hS, hR] at h
        · by_cases hC : cliClosed i.cliBackoffUntilS i.now = true
          · simp [hA, hE, hS, hR, hC] at h
          · refine ⟨hA, ?_, ?_, ?_, ?_⟩
            · unfold expiredAt at hE
              cases he : i.expMs with
              | none => simp [he] at hE
              | some e => simp [he] at hE; exact ⟨e, rfl, by omega⟩
            · intro a ha; unfold spacingClosed at hS; simp [ha] at hS; omega
            · intro u hu; unfold retryClosed at hR; simp [hu] at hR; omega
            · intro b hb; unfold cliClosed at hC; simp [hb] at hC; omega
  · simp [hA] at h

theorem first_run_open (i : Input) (hA : i.attributable = true)
    (hE : ∃ e, i.expMs = some e ∧ i.now < e)
    (hC : ∀ b, i.cliBackoffUntilS = some b → b * 1000 ≤ i.now) :
    admission empty i = .send := by
  obtain ⟨e, he, hlt⟩ := hE
  have hexp : expiredAt i.expMs i.now = false := by
    simp [expiredAt, he]; omega
  have hcli : cliClosed i.cliBackoffUntilS i.now = false := by
    unfold cliClosed
    cases hb : i.cliBackoffUntilS with
    | none => rfl
    | some b => have := hC b hb; simp; omega
  simp [admission, hA, hexp, hcli, spacingClosed, retryClosed, empty]

theorem starts_after_lastAttempt :
    ∀ (steps : List Step) (s : State) (a : Nat), s.lastAttempt = some a →
      ∀ y ∈ admittedStarts s steps, a + spacingMs ≤ y := by
  intro steps
  induction steps with
  | nil => intro s a _ y hy; simp [admittedStarts] at hy
  | cons st rest ih =>
    intro s a ha y hy
    simp only [admittedStarts, List.mem_append] at hy
    by_cases hs : admission s st.input = .send
    · have gates := (send_implies_gates_open s st.input hs).2.2.1 a ha
      rcases hy with hy | hy
      · simp [hs] at hy; omega
      · have := ih (step s st) st.input.now (lastAttempt_of_send s st hs) y hy
        omega
    · rcases hy with hy | hy
      · simp [hs] at hy
      · rw [step_of_closed s st hs] at hy
        exact ih s a ha y hy

theorem sends_spaced (steps : List Step) (s : State) :
    (admittedStarts s steps).Pairwise (fun x y => x + spacingMs ≤ y) := by
  induction steps generalizing s with
  | nil => simp [admittedStarts]
  | cons st rest ih =>
    simp only [admittedStarts]
    by_cases hs : admission s st.input = .send
    · simp only [hs, ite_true, List.singleton_append, List.pairwise_cons]
      exact ⟨starts_after_lastAttempt rest (step s st) st.input.now (lastAttempt_of_send s st hs),
        ih (step s st)⟩
    · simpa [hs] using ih (step s st)

theorem crash_keeps_spacing (s : State) (i : Input) (h : admission s i = .send) (rest : List Step) :
    ∀ y ∈ admittedStarts (step s (.crash i)) rest, i.now + spacingMs ≤ y :=
  starts_after_lastAttempt rest _ i.now (lastAttempt_of_send s (.crash i) h)

theorem retryUntil_step (s : State) (st : Step) (u : Nat) (hu : s.retryUntil = some u)
    (hwf : match st with | .run i _ r => i.now ≤ r | .crash _ => True) :
    ∃ u', (step s st).retryUntil = some u' ∧ u ≤ u' := by
  by_cases hs : admission s st.input = .send
  · have open_ := (send_implies_gates_open s st.input hs).2.2.2.1 u hu
    cases st with
    | run i o r =>
      simp only [Step.input] at hs open_
      simp only at hwf
      cases o with
      | http429 w => exact ⟨r + retryWaitMs w, by simp [step, hs, result, preSend], by omega⟩
      | _ => exact ⟨u, by simp [step, hs, result, preSend, hu], Nat.le_refl u⟩
    | crash i =>
      simp only [Step.input] at hs
      exact ⟨u, by simp [step, hs, preSend, hu], Nat.le_refl u⟩
  · exact ⟨u, by rw [step_of_closed s st hs]; exact hu, Nat.le_refl u⟩

theorem starts_after_retryUntil :
    ∀ (steps : List Step) (s : State) (t u : Nat), NonOverlapping s t steps → s.retryUntil = some u →
      ∀ y ∈ admittedStarts s steps, u ≤ y := by
  intro steps
  induction steps with
  | nil => intro s t u _ _ y hy; simp [admittedStarts] at hy
  | cons st rest ih =>
    intro s t u hno hu y hy
    simp only [NonOverlapping] at hno
    obtain ⟨_, hwf, hrest⟩ := hno
    simp only [admittedStarts, List.mem_append] at hy
    obtain ⟨u', hu', hle⟩ := retryUntil_step s st u hu hwf
    rcases hy with hy | hy
    · by_cases hs : admission s st.input = .send
      · simp [hs] at hy
        have := (send_implies_gates_open s st.input hs).2.2.2.1 u hu
        omega
      · simp [hs] at hy
    · have := ih (step s st) _ u' hrest hu' y hy
      omega

theorem retry_after_honoured (s : State) (i : Input) (r : Option Nat) (R : Nat)
    (h : admission s i = .send) (rest : List Step) (t : Nat)
    (hno : NonOverlapping (step s (.run i (.http429 r) R)) t rest) :
    ∀ y ∈ admittedStarts (step s (.run i (.http429 r) R)) rest, R + retryWaitMs r ≤ y := by
  apply starts_after_retryUntil rest _ t _ hno
  simp [step, h, result, preSend]

theorem retry_until_monotone :
    ∀ (steps : List Step) (s : State) (t u : Nat), NonOverlapping s t steps → s.retryUntil = some u →
      ∃ u', (run s steps).retryUntil = some u' ∧ u ≤ u' := by
  intro steps
  induction steps with
  | nil => intro s t u _ hu; exact ⟨u, by simpa [run] using hu, Nat.le_refl u⟩
  | cons st rest ih =>
    intro s t u hno hu
    simp only [NonOverlapping] at hno
    obtain ⟨_, hwf, hrest⟩ := hno
    obtain ⟨u', hu', hle⟩ := retryUntil_step s st u hu hwf
    obtain ⟨u'', hu'', hle'⟩ := ih (step s st) _ u' hrest hu'
    exact ⟨u'', by simpa [run, List.foldl] using hu'', by omega⟩

end PiCodexProbeGate

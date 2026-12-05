import Model

namespace CodexSlotRepair

private theorem repairable_cases (s : State) (live : Live) (crash : Crash) :
    (∃ refusal, repairable s live crash = (.refused refusal, s) ∧
      (refusal = .liveNotSlot ∨ refusal = .liveSuperseded)) ∨
    (crash = .interfere ∧ ∃ fp, live = .login fp true ∧
      repairable s live crash = (.refused .slotChanged, { s with item := disturb s.item })) ∨
    (crash = .lockLostBeforeCommit ∧ ∃ fp, live = .login fp true ∧ repairable s live crash = (.failed, s)) ∨
    (crash ≠ .interfere ∧ crash ≠ .lockLostBeforeCommit ∧ ∃ fp, live = .login fp true ∧
      ¬(fp ≠ s.head ∧ superseded s fp) ∧
      repairable s live crash = afterCommit (commitRows s fp) fp crash) := by
  cases live with
  | none => exact Or.inl ⟨.liveNotSlot, rfl, Or.inl rfl⟩
  | login fp own =>
    cases own with
    | false => exact Or.inl ⟨.liveNotSlot, rfl, Or.inl rfl⟩
    | true =>
      by_cases hs : fp ≠ s.head ∧ superseded s fp
      · cases crash
        case interfere => simp [repairable]
        all_goals exact Or.inl ⟨.liveSuperseded, by simp [repairable, hs], Or.inr rfl⟩
      · cases crash <;> simp_all [repairable]

/-- P1: a refusal other than `slot-changed` writes nothing. -/
theorem refusal_writes_nothing (s : State) (live : Live) (crash : Crash) (refusal : Refusal)
    (refused : (repair s live crash).1 = .refused refusal) (notChanged : refusal ≠ .slotChanged) :
    (repair s live crash).2 = s := by
  unfold repair at *
  split at * <;> try simp_all
  all_goals
    rcases repairable_cases s live crash with ⟨r, h, _⟩ | ⟨_, _, _, h⟩ | ⟨_, _, _, h⟩ | ⟨c1, c2, fp, _, _, h⟩
    · simp [h]
    · simp_all
    · simp_all
    · rw [h] at refused; cases crash <;> simp_all [afterCommit]

/-- P1: `slot-changed` leaves only the outside writer's bytes; repair itself writes nothing. -/
theorem slot_changed_writes_nothing (s : State) (live : Live) (crash : Crash)
    (refused : (repair s live crash).1 = .refused .slotChanged) :
    (repair s live crash).2 = { s with item := disturb s.item } := by
  unfold repair at *
  split at * <;> try simp_all
  all_goals
    rcases repairable_cases s live crash with ⟨r, h, hr⟩ | ⟨_, _, _, h⟩ | ⟨_, _, _, h⟩ | ⟨c1, c2, fp, _, _, h⟩
    · rw [h] at refused; simp_all
    · simp [h]
    · simp_all
    · rw [h] at refused; cases crash <;> simp_all [afterCommit]

/-- P1: losing the locks before COMMIT writes nothing. -/
theorem lock_lost_before_commit_writes_nothing (s : State) (live : Live) :
    (repair s live .lockLostBeforeCommit).2 = s := by
  have kept : (repairable s live .lockLostBeforeCommit).2 = s := by
    rcases repairable_cases s live .lockLostBeforeCommit with ⟨_, h, _⟩ | ⟨c, _⟩ | ⟨_, _, _, h⟩ | ⟨_, c, _⟩
    · rw [h]
    · cases c
    · rw [h]
    · exact absurd rfl c
  unfold repair
  split <;> first | rfl | exact kept

private theorem commitRows_facts (s : State) (fp : Nat) :
    (commitRows s fp).head = fp ∧ (commitRows s fp).row = s.row ∧ (commitRows s fp).item = s.item ∧
    (commitRows s fp).prevItem = s.prevItem ∧ (commitRows s fp).audit = s.audit + 1 := by
  unfold commitRows; split <;> simp_all

private theorem afterCommit_facts (c : State) (fp : Nat) (crash : Crash) :
    (afterCommit c fp crash).2.row = c.row ∧ (afterCommit c fp crash).2.head = c.head ∧
    (afterCommit c fp crash).2.prevItem = c.prevItem ∧ (afterCommit c fp crash).2.audit = c.audit ∧
    ((afterCommit c fp crash).2.item = c.item ∨ (afterCommit c fp crash).2.item = .valid fp true) ∧
    ((afterCommit c fp crash).1 = .repaired → (afterCommit c fp crash).2.item = .valid fp true) := by
  cases crash <;> simp [afterCommit]

private theorem repairable_start (s : State) (live : Live) (crash : Crash)
    (start : classify s = .missing ∨ classify s = .malformed) :
    repair s live crash = repairable s live crash := by
  rcases start with h | h <;> simp [repair, h]

private theorem start_row (s : State) (start : classify s = .missing ∨ classify s = .malformed) : s.row = true := by
  cases hr : s.row
  · rcases start with h | h <;> simp [classify, hr] at h
  · rfl

private theorem classify_same_item (s t : State) (hr : t.row = s.row) (hi : t.item = s.item)
    (start : classify s = .missing ∨ classify s = .malformed) : classify t = classify s := by
  have row := start_row s start
  cases hitem : s.item with
  | missing => simp [classify, hr, hi, row, hitem]
  | malformed bytes => simp [classify, hr, hi, row, hitem]
  | unreadable => rcases start with h | h <;> simp [classify, row, hitem] at h
  | valid fp own =>
    cases own with
    | false => simp [classify, hr, hi, row, hitem]
    | true =>
      rcases start with h | h <;> simp [classify, row, hitem] at h <;> split at h <;> simp at h

/-- Every run ends one of four ways. -/
theorem repair_cases (s : State) (live : Live) (crash : Crash) :
    (∃ refusal, repair s live crash = (.refused refusal, s) ∧ refusal ≠ .slotChanged) ∨
    ((classify s = .missing ∨ classify s = .malformed) ∧
      repair s live crash = (.refused .slotChanged, { s with item := disturb s.item })) ∨
    repair s live crash = (.failed, s) ∨
    ((classify s = .missing ∨ classify s = .malformed) ∧ ∃ fp, live = .login fp true ∧
      ¬(fp ≠ s.head ∧ superseded s fp) ∧
      repair s live crash = afterCommit (commitRows s fp) fp crash) := by
  by_cases start : classify s = .missing ∨ classify s = .malformed
  · rw [repairable_start s live crash start]
    rcases repairable_cases s live crash with ⟨r, h, hr⟩ | ⟨_, _, _, h⟩ | ⟨_, _, _, h⟩ | ⟨_, _, fp, hl, hs, h⟩
    · exact Or.inl ⟨r, h, by rcases hr with rfl | rfl <;> simp⟩
    · exact Or.inr (Or.inl ⟨start, h⟩)
    · exact Or.inr (Or.inr (Or.inl h))
    · exact Or.inr (Or.inr (Or.inr ⟨start, fp, hl, hs, h⟩))
  · left
    cases hc : classify s <;> simp_all [repair]

/-- P2: repair never writes the Keychain `:prev` item, never creates or archives the row, and appends at most one audit row. -/
theorem write_scope (s : State) (live : Live) (crash : Crash) :
    (repair s live crash).2.prevItem = s.prevItem ∧ (repair s live crash).2.row = s.row ∧
    (repair s live crash).2.audit ≤ s.audit + 1 := by
  rcases repair_cases s live crash with ⟨_, h, _⟩ | ⟨_, h⟩ | h | ⟨_, fp, _, _, h⟩
  all_goals rw [h]
  · simp
  · simp
  · simp
  · have c := commitRows_facts s fp
    have a := afterCommit_facts (commitRows s fp) fp crash
    refine ⟨by rw [a.2.2.1, c.2.2.2.1], by rw [a.1, c.2.1], by rw [a.2.2.2.1, c.2.2.2.2]; exact Nat.le_refl _⟩

/-- P3: from `missing` or `malformed`, every run and every crash leaves the item repairable or present, never diverged. -/
theorem crash_safety (s : State) (live : Live) (crash : Crash)
    (start : classify s = .missing ∨ classify s = .malformed) :
    classify (repair s live crash).2 = .missing ∨ classify (repair s live crash).2 = .malformed ∨
    classify (repair s live crash).2 = .present := by
  have row := start_row s start
  rcases repair_cases s live crash with ⟨_, h, _⟩ | ⟨_, h⟩ | h | ⟨_, fp, _, _, h⟩
  · rw [h]; rcases start with h' | h' <;> simp [h']
  · rw [h]; right; left
    cases s.item <;> simp [classify, row, disturb]
  · rw [h]; rcases start with h' | h' <;> simp [h']
  · rw [h]
    have c := commitRows_facts s fp
    have a := afterCommit_facts (commitRows s fp) fp crash
    rcases a.2.2.2.2.1 with same | written
    · have := classify_same_item s (afterCommit (commitRows s fp) fp crash).2
        (by rw [a.1, c.2.1]) (by rw [same, c.2.2.1]) start
      rw [this]; rcases start with h' | h' <;> simp [h']
    · right; right
      simp [classify, a.1, c.2.1, row, written, a.2.1, c.1]

/-- P4: a completed repair leaves the item equal to the live login, at the row's head. -/
theorem repaired_equals_live (s : State) (live : Live) (crash : Crash)
    (done : (repair s live crash).1 = .repaired) :
    ∃ fp, live = .login fp true ∧ (repair s live crash).2.item = .valid fp true ∧ (repair s live crash).2.head = fp := by
  rcases repair_cases s live crash with ⟨_, h, _⟩ | ⟨_, h⟩ | h | ⟨_, fp, hl, _, h⟩
  · rw [h] at done; simp at done
  · rw [h] at done; simp at done
  · rw [h] at done; simp at done
  · rw [h] at done ⊢
    have c := commitRows_facts s fp
    have a := afterCommit_facts (commitRows s fp) fp crash
    exact ⟨fp, hl, a.2.2.2.2.2 done, by rw [a.2.1, c.1]⟩

/-- P6: after a completed repair, every later run refuses `slot-present`. -/
theorem rerun_refuses_present (s : State) (live : Live) (crash : Crash) (live' : Live) (crash' : Crash)
    (done : (repair s live crash).1 = .repaired) :
    (repair (repair s live crash).2 live' crash').1 = .refused .slotPresent := by
  obtain ⟨fp, _, item, head⟩ := repaired_equals_live s live crash done
  have row : (repair s live crash).2.row = true := by
    rw [(write_scope s live crash).2.1]
    cases hr : s.row
    · simp [repair, classify, hr] at done
    · rfl
  generalize (repair s live crash).2 = t at row item head
  simp [repair, classify, row, item, head]

/-- P7 (SAN-322): a completed repair installs the head or a login the store does not prove superseded. -/
theorem repaired_not_superseded (s : State) (live : Live) (crash : Crash)
    (done : (repair s live crash).1 = .repaired) :
    ∃ fp, live = .login fp true ∧ (fp = s.head ∨ ¬ superseded s fp) := by
  rcases repair_cases s live crash with ⟨_, h, _⟩ | ⟨_, h⟩ | h | ⟨_, fp, hl, hs, _⟩
  · rw [h] at done; simp at done
  · rw [h] at done; simp at done
  · rw [h] at done; simp at done
  · refine ⟨fp, hl, ?_⟩
    by_cases e : fp = s.head
    · exact Or.inl e
    · exact Or.inr fun sup => hs ⟨e, sup⟩

end CodexSlotRepair

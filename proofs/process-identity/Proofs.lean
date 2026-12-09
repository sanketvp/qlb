import Model

namespace ProcessIdentity

theorem running_not_gone (c : Char) (h : running c = true) : gone c = false := by
  simp [running, runningStates] at h
  rcases h with rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl <;> decide

/-- PI1: the rule has no clock input. Two readings that differ only in the wall clock decide alike.
The replay checks the shipped function the same way, at several clock offsets. -/
theorem pi1_clock_free (f : Facts) (c₁ c₂ : Int) :
    livenessAt { facts := f, clock := c₁ } = livenessAt { facts := f, clock := c₂ } := rfl

/-- PI1 is not free: the `ps lstart` rule reads one unchanged process alive, then dead after the clock steps forward. -/
theorem ps_rule_breaks_pi1 :
    ∃ r : PsReading, psLiveness r = .alive ∧ psLiveness { r with clock := r.clock + 5 } = .dead :=
  ⟨{ recordedStart := 100, ticks := 10, uptime := 20, clock := 110 }, by decide, by decide⟩

/-- PI2: a live owner (every read shows the recorded process: same boot and namespaces, procfs proven,
signal 0 finds the pid, a running state, equal ticks) is alive. -/
theorem pi2_live_owner_alive (f : Facts) (r : Identity) (c : Char)
    (hr : f.recorded = .proc r) (hb : f.bootId = some r.bootId) (hp : f.pidNs = some r.pidNs)
    (ht : f.timeNs = some r.timeNs) (hproc : f.procfsProven = true) (hs : f.signal = .present)
    (hstat : f.stat = some (c, r.ticks)) (hc : running c = true) :
    liveness f = .alive := by
  have hg := running_not_gone c hc
  simp [liveness, sight, hr, hb, hp, ht, hproc, hs, hstat, hc, hg]

/-- PI2, whatever procfs says and whatever signal 0 says other than ESRCH: an owner whose stat shows its own
ticks and no zombie is never dead. -/
theorem pi2_live_owner_never_dead (f : Facts) (r : Identity) (c : Char)
    (hr : f.recorded = .proc r) (hb : f.bootId = some r.bootId) (hp : f.pidNs = some r.pidNs)
    (ht : f.timeNs = some r.timeNs) (hs : f.signal ≠ .absent)
    (hstat : f.stat = some (c, r.ticks)) (hg : gone c = false) :
    liveness f ≠ .dead := by
  cases hproc : f.procfsProven <;> cases hsig : f.signal <;> cases hc : running c <;>
    simp_all [liveness, sight]

/-- PI3: a pid or time namespace that differs from the record, or cannot be read, is unknown, whatever the boot. -/
theorem pi3_namespace_unknown (f : Facts) (r : Identity) (hr : f.recorded = .proc r)
    (h : f.pidNs ≠ some r.pidNs ∨ f.timeNs ≠ some r.timeNs) :
    liveness f = .unknown := by
  simp [liveness, hr, h]

theorem pi3_namespace_never_dead (f : Facts) (r : Identity) (hr : f.recorded = .proc r)
    (h : f.pidNs ≠ some r.pidNs ∨ f.timeNs ≠ some r.timeNs) :
    liveness f ≠ .dead := by
  simp [pi3_namespace_unknown f r hr h]

/-- PI4: in the record's boot, an unproven procfs blocks every dead reason (ESRCH, a zombie, larger ticks). -/
theorem pi4_unproven_never_dead (f : Facts) (r : Identity) (hr : f.recorded = .proc r)
    (hb : f.bootId = some r.bootId) (hproc : f.procfsProven = false) :
    liveness f ≠ .dead := by
  cases hp : f.pidNs <;> cases ht : f.timeNs <;> simp_all [liveness, sight]

/-- PI4, read failures: in the record's boot, a signal 0 error other than ESRCH or EPERM, or a stat line that
cannot be read while the pid is present, is never dead. -/
theorem pi4_read_failure_never_dead (f : Facts) (r : Identity) (hr : f.recorded = .proc r)
    (hb : f.bootId = some r.bootId)
    (h : f.signal = .unknown ∨ (f.signal = .present ∧ f.stat = none)) :
    liveness f ≠ .dead := by
  cases hp : f.pidNs <;> cases ht : f.timeNs <;> cases hproc : f.procfsProven <;>
    rcases h with h | ⟨h, hst⟩ <;> simp_all [liveness, sight]

/-- PI4, read failures: a boot id that cannot be read is unknown. -/
theorem pi4_unreadable_boot_unknown (f : Facts) (r : Identity) (hr : f.recorded = .proc r)
    (hb : f.bootId = none) :
    liveness f = .unknown := by
  simp [liveness, hr, hb]

/-- What a readable stat line proves of the recorded owner: a zombie, or a running process with larger ticks. -/
def StatDead (r : Identity) : Option (Char × Nat) → Prop
  | some (c, t) => gone c = true ∨ (running c = true ∧ r.ticks < t)
  | none => False

/-- The conditions under which an owner is dead. -/
def DeadSpec (f : Facts) : Prop :=
  (f.recorded = .legacy ∧ f.signal = .absent) ∨
  ∃ r b, f.recorded = .proc r ∧ f.pidNs = some r.pidNs ∧ f.timeNs = some r.timeNs ∧ f.bootId = some b ∧
    (b ≠ r.bootId ∨
     (b = r.bootId ∧ f.procfsProven = true ∧
       (f.signal = .absent ∨ (f.signal = .present ∧ StatDead r f.stat))))

/-- PI5: dead exactly when a legacy record's pid is gone (ESRCH), or the namespaces match and either the boot
differs, or (same boot, procfs proven) signal 0 gives ESRCH, the process is a zombie, or its ticks are larger. -/
theorem pi5_dead_iff (f : Facts) : liveness f = .dead ↔ DeadSpec f := by
  obtain ⟨recorded, bootId, pidNs, timeNs, procfsProven, signal, stat⟩ := f
  cases recorded with
  | legacy => cases signal <;> simp [liveness, DeadSpec]
  | unverifiable => simp [liveness, DeadSpec]
  | proc r =>
    cases bootId with
    | none => simp [liveness, DeadSpec]
    | some b =>
      cases pidNs with
      | none => simp [liveness, DeadSpec]
      | some p =>
        cases timeNs with
        | none => simp [liveness, DeadSpec]
        | some t =>
          by_cases hns : p = r.pidNs ∧ t = r.timeNs
          · obtain ⟨rfl, rfl⟩ := hns
            by_cases hb : b = r.bootId
            · subst hb
              cases procfsProven <;> cases signal <;> simp [liveness, sight, DeadSpec]
              cases stat with
              | none => simp [StatDead]
              | some st =>
                obtain ⟨c, ticks⟩ := st
                cases hg : gone c <;> cases hc : running c <;> simp [StatDead, hg, hc]
                by_cases he : ticks = r.ticks
                · simp [he]
                · by_cases hlt : r.ticks < ticks <;> simp [he, hlt]
            · simp [liveness, DeadSpec, hb]
          · have : p ≠ r.pidNs ∨ t ≠ r.timeNs := by
              by_cases hp : p = r.pidNs
              · exact Or.inr (fun ht => hns ⟨hp, ht⟩)
              · exact Or.inl hp
            rcases this with h | h <;> simp [liveness, DeadSpec, h]

/-- The converse of PI2: alive only when every read shows the recorded process. -/
theorem alive_iff (f : Facts) : liveness f = .alive ↔
    ∃ r c, f.recorded = .proc r ∧ f.bootId = some r.bootId ∧ f.pidNs = some r.pidNs ∧ f.timeNs = some r.timeNs ∧
      f.procfsProven = true ∧ f.signal = .present ∧ f.stat = some (c, r.ticks) ∧ running c = true := by
  constructor
  · intro h
    obtain ⟨recorded, bootId, pidNs, timeNs, procfsProven, signal, stat⟩ := f
    cases recorded with
    | legacy => cases signal <;> simp [liveness] at h
    | unverifiable => simp [liveness] at h
    | proc r =>
      cases bootId <;> cases pidNs <;> cases timeNs <;> simp [liveness] at h
      rename_i b p t
      by_cases hns : p = r.pidNs ∧ t = r.timeNs
      · obtain ⟨rfl, rfl⟩ := hns
        by_cases hb : b = r.bootId
        · subst hb
          cases procfsProven <;> cases signal <;> simp [sight] at h
          cases stat with
          | none => simp at h
          | some st =>
            obtain ⟨c, ticks⟩ := st
            cases hg : gone c <;> cases hc : running c <;> simp [hg, hc] at h
            by_cases he : ticks = r.ticks
            · subst he; exact ⟨r, c, rfl, rfl, rfl, rfl, rfl, rfl, rfl, hc⟩
            · simp [he] at h; split at h <;> simp at h
        · simp [hb] at h
      · have : p ≠ r.pidNs ∨ t ≠ r.timeNs := by
          by_cases hp : p = r.pidNs
          · exact Or.inr (fun ht => hns ⟨hp, ht⟩)
          · exact Or.inl hp
        rcases this with h' | h' <;> simp [h'] at h
  · rintro ⟨r, c, hr, hb, hp, ht, hproc, hs, hstat, hc⟩
    exact pi2_live_owner_alive f r c hr hb hp ht hproc hs hstat hc

/-- The writer and the reader agree: the identity a sighting records reads alive against the same reads. -/
theorem sight_roundtrip (f : Facts) (id : Identity) (h : sight f = .running id) :
    liveness { f with recorded := .proc id } = .alive := by
  obtain ⟨recorded, bootId, pidNs, timeNs, procfsProven, signal, stat⟩ := f
  cases bootId <;> cases pidNs <;> cases timeNs <;> simp [sight] at h
  rename_i b p t
  cases procfsProven <;> cases signal <;> simp at h
  cases stat with
  | none => simp at h
  | some st =>
    obtain ⟨c, ticks⟩ := st
    cases hg : gone c <;> cases hc : running c <;> simp [hg, hc] at h
    subst h
    simp [liveness, sight, hg, hc]

/-! Witnesses: each hypothesis above can hold, and each conclusion turns on it. -/

def owner : Identity := { bootId := 0, pidNs := 1, timeNs := 2, ticks := 100 }

def liveOwner : Facts :=
  { recorded := .proc owner, bootId := some 0, pidNs := some 1, timeNs := some 2,
    procfsProven := true, signal := .present, stat := some ('S', 100) }

/-- PI2's hypotheses hold, and the equal ticks carry it: one tick later is dead. -/
theorem pi2_witness :
    liveness liveOwner = .alive ∧ liveness { liveOwner with stat := some ('S', 101) } = .dead := by decide

/-- PI3 turns on the namespace: another boot is dead in the record's namespaces, and unknown with the time
namespace unreadable or the pid namespace changed. -/
theorem pi3_witness :
    liveness { liveOwner with bootId := some 9 } = .dead ∧
    liveness { liveOwner with bootId := some 9, timeNs := none } = .unknown ∧
    liveness { liveOwner with bootId := some 9, pidNs := some 7 } = .unknown := by decide

/-- PI4 turns on the proof: ESRCH, a zombie and larger ticks are each dead with procfs proven, unknown without. -/
theorem pi4_witness :
    liveness { liveOwner with signal := .absent } = .dead ∧
    liveness { liveOwner with signal := .absent, procfsProven := false } = .unknown ∧
    liveness { liveOwner with stat := some ('Z', 100) } = .dead ∧
    liveness { liveOwner with stat := some ('Z', 100), procfsProven := false } = .unknown ∧
    liveness { liveOwner with stat := some ('S', 101) } = .dead ∧
    liveness { liveOwner with stat := some ('S', 101), procfsProven := false } = .unknown := by decide

/-- PI5 has both sides: a legacy record is dead only on ESRCH, and an unverifiable one never. -/
theorem pi5_witness :
    liveness { liveOwner with recorded := .legacy, signal := .absent } = .dead ∧
    liveness { liveOwner with recorded := .legacy } = .unknown ∧
    liveness { liveOwner with recorded := .unverifiable, signal := .absent } = .unknown := by decide

end ProcessIdentity

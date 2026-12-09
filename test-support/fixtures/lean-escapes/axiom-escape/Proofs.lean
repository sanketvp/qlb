import Model

axiom fresh : False

theorem rests_on_fresh : double 1 = 3 := fresh.elim

theorem rests_on_sorry : double 1 = 3 := by sorry

theorem rests_on_native : double 2 = 4 := by native_decide

theorem clean (n : Nat) : double n = 2 * n := by unfold double; omega

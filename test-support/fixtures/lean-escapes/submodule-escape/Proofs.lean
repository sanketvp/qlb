import Model
import Model.Helper

theorem clean (n : Nat) : double n = 2 * n := by unfold double; omega

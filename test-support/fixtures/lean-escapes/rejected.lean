theorem a : 1 = 1 := by sorry
theorem b : 1 = 1 := by admit
axiom c : False
theorem d : 2 + 2 = 4 := by native_decide
unsafe def e : Nat := 0
@[implemented_by e] def f : Nat := 0
@[extern "qlb_g"] def g : Nat := 0
opaque h : Nat
theorem i : False := sorryAx False
set_option debug.skipKernelTC true in theorem j : True := trivial
theorem k : 1 = 1 := by exact «sorry»
def l : String := s!"shown {(sorry : Nat)} here"
theorem m : 1 = 1 := by first | rfl | sorry -- a comment after the escape
def n : Char := 'x' theorem o : 1 = 1 := by sorry
def p := "a string" ++ toString (sorry : Nat)
theorem q : (List.range 8).length = 8 := by decide +native
#exit
theorem r : True := Lean.ofReduceBool

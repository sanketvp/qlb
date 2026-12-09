-- sorry admit axiom native_decide unsafe implemented_by extern opaque sorryAx skipKernelTC
/- sorry admit axiom native_decide unsafe implemented_by @[extern opaque sorryAx skipKernelTC -/
/- outer /- nested sorry -/ still inside: admit axiom -/
/-- A doc comment: `sorry`, `admit`, an opaque witness, @[extern "x"]. -/
def docs : Nat := 0
/-! Module doc: native_decide and unsafe stay out of proofs. -/
def s1 : String := "sorry admit axiom native_decide unsafe implemented_by extern opaque"
def s2 : String := "an escaped \" quote, then sorry and -- not a comment"
def s3 : String := s!"interpolated text: sorry {docs} admit"
def s4 : String := r"raw sorry \ admit"
def s5 : String := r#"raw with a " quote: axiom opaque"#
def c1 : Char := '"'
def c2 : Char := '\''
def admission (n : Nat) : Nat := n
theorem admission_self (n : Nat) : admission n = n := rfl
theorem sorry' : True := trivial
def axioms_used : List String := ["propext"]
def unsafely : Nat := 0
def h' : Nat := 1
def notOpaque : Nat := h' + unsafely
-- decide +native and #exit in a comment
def s6 : String := "#exit and +native in a string"
structure Out where
  exit : Nat
def exitCode (o : Out) : Nat := o.exit

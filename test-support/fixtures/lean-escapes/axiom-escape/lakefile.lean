import Lake
open Lake DSL

package "axiom-escape" where
  version := v!"0.1.0"

@[default_target]
lean_lib "Model" where
  roots := #[`Model, `Proofs]

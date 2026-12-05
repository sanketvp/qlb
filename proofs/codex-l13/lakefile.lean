import Lake
open Lake DSL

package "codex-l13" where
  version := v!"0.1.0"

lean_lib "Model" where
  roots := #[`Model, `Scenarios, `Proofs]

@[default_target]
lean_exe "gen" where
  root := `Gen

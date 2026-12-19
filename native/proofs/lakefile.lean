import Lake
open Lake DSL

package modelScriptProofs where
  -- Dependency-free Lean 4 core proofs for ModelScript's TCB certificate checker.

@[default_target]
lean_lib ModelScriptProofs where
  roots := #[`ModelScriptProofs]

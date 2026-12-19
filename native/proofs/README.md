# ModelScript TCB Proof Certificates (`native/proofs/`)

Dependency-free Lean 4 core proofs covering the independent proof-certificate checker in
[`native/packages/compiler/src/verify/cert.ms`](../packages/compiler/src/verify/cert.ms).

## Modules

- `ModelScriptProofs/OctFarkas.lean`: soundness of `verifyOctFarkasCert` (`oct_farkas_sound`).
- `ModelScriptProofs/IntervalCmp.lean`: soundness of `verifyIntervalCmpCert` (`interval_cmp_sound`).
- `ModelScriptProofs/LraFarkas.lean`: soundness of `verifyLraFarkasCert` (`lra_farkas_sound`).

## Trusted Computing Base (TCB) Boundary

- **Proven in Lean 4**: mathematical soundness of the certificate checkers (Farkas refutation & interval comparison).
- **Translation-validated**: scalar/pure optimizations via `--verify-opt` (`passes/verify-opt.ms`).
- **Remains trusted**: frontend lexer/parser/elaborator, WASM/C23 emitters, and external Clang/LLVM or WASM runtime.
- **Per-program Lean export (`--emit=lean`)**: still used for hard user obligations (`PRED_UNKNOWN` — loops, nonlinear math, functional specs) and regulatory audit artifacts.

## Checking Locally

When Lean 4 (`elan`/`lake`) is installed:

```bash
cd native/proofs && lake build
```

Without Lean installed, run the JS conformance checker against emitted `ProofCert`s:

```bash
cd native && node tools/host/check-cert-lean.mjs testsuite/modelscript/contracts
```

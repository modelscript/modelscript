---
title: "SLAM II-Compatible Hybrid Simulation (.slam)"
description: "SLAM II-compatible combined discrete-event network & continuous ODE simulation"
---

# SLAM II-Compatible (`.slam`)

**Package:** `@modelscript/slam` · **Maturity:** `Pre-Alpha` · **Extensions:** `.slam`

ModelScript Pre-Alpha language package for **SLAM II-compatible** (Simulation Language for Alternative Modeling, 1979) decks.

## Features

- Native WebAssembly GLR parser (`@modelscript/dsl` → `dist/parser.wasm`) supporting `GEN`, `LIMITS`, `CONTINUOUS`, `INTLC`, `NETWORK`/`ENDNETWORK`, `CREATE`, `QUEUE`, `ACTIVITY`, `AWAIT`, `FREE`, `DETECT`, `COLCT`, `TERMINATE`, and `DD(i)`/`SS(i)` equations.
- Diagnostics (`SLAM1001`–`SLAM5006`) for undefined resources/gates/labels, `CONTINUOUS` bounds, `DETECT` crossings, and unmatched blocks.
- Combined discrete-continuous `DAEBuilder` lowering, hybrid RK4 + DES event-queue + `DETECT` threshold-crossing solver, and Modelica projection.
- Cleanroom standard library (`@modelscript/slam-std-lib`) with 14 SLAM II network and continuous-state block archetypes.
- Full LSP service (document symbols, hover, completion, diagnostics).

---

## CLI & Toolchain Integration

```bash
# Validate and lint SLAM II models
msx lint model.slam

# Inspect parsed symbols and model summary
msx inspect model.slam
```

## Diagnostic Rules

<LintRules lang="slam" />

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="slam" />

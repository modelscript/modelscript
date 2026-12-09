---
title: "ACSL-Compatible Continuous Simulation (.csl)"
description: "ACSL-compatible (Advanced Continuous Simulation Language) ODE/hybrid solver"
---

# ACSL-Compatible (`.csl`)

**Package:** `@modelscript/acsl` · **Maturity:** `Pre-Alpha` · **Extensions:** `.csl`

ModelScript Pre-Alpha language package for **ACSL-compatible** (Advanced Continuous Simulation Language, 1975) models.

## Features

- Native WebAssembly GLR parser (`@modelscript/dsl` → `dist/parser.wasm`) with linear-memory CST access.
- Comprehensive diagnostics (`ACSL1001`–`ACSL5006`) for section placement, integrator initialization, algebraic loops, and `SCHEDULE` targets.
- Direct `DAEBuilder` linear-memory lowering, RK4/Dormand-Prince hybrid ODE/event solver, and Modelica 3.x projection.
- Cleanroom standard library (`@modelscript/acsl-std-lib`) with 14 classic ACSL operators (`INTEG`, `REALPL`, `CMPXPL`, `LEDLAG`, `DELAY`, `PULSE`, `RAMP`, `STEP`, `BOUND`, `DEAD`, `QUANT`, `SW`, `ZHOLD`, `LIMINT`).
- Full LSP service (document symbols, hover, completion, diagnostics).

---

## CLI & Toolchain Integration

```bash
# Validate and lint ACSL models
msx lint model.csl

# Inspect parsed symbols and model summary
msx inspect model.csl
```

## Diagnostic Rules

<LintRules lang="acsl" />

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="acsl" />

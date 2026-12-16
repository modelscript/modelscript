---
title: "tNavigator Reservoir Simulation & UQ (.tnav, .data, .dat)"
description: "@modelscript/tnavigator provides RFD tNavigator parsing, automated history matching, Latin Hypercube UQ ensembles, DAE lowering, and Modelica projection."
---

# tNavigator Reservoir Simulation & UQ (`.tnav`, `.data`, `.dat`)

`@modelscript/tnavigator` (`languages/tnavigator`) provides Rock Flow Dynamics (RFD) **tNavigator** reservoir simulation, automated history matching, and uncertainty quantification (UQ) support for ModelScript, extending `@modelscript/eclipse`.

---

## Supported Extensions

| Extension        | Format                    | Description                                                                                                                 |
| :--------------- | :------------------------ | :-------------------------------------------------------------------------------------------------------------------------- |
| `.tnav`          | tNavigator Project / Deck | Extended deck with `ARITHMETIC`, `USER_FUNCTION`, `UNCERTAINTY`, `HM_PARAMETER`, `HM_OBJECTIVE`, and `PYTHON_SCRIPT` blocks |
| `.data` / `.dat` | ECLIPSE-Compatible Deck   | Base reservoir simulation grid, PVT, and schedule definitions                                                               |

---

## Key Capabilities

- **Uncertainty Quantification & History Matching**: Parses `UNCERTAINTY`, `HM_PARAMETER`, and `HM_OBJECTIVE` blocks and runs seeded Latin Hypercube Sampling (LHS) ensembles via `runTNavigatorUncertaintyEnsemble`.
- **UQ & HM Linting**: Validates parameter bounds, objective definitions, and script references (`M9301`–`M9306`).
- **Direct DAE Lowering & Modelica Projection**: Lowers reservoir dynamics into `DAEBuilder` and projects models to Modelica 3.x.

---

## Pre-Flight Diagnostics

<LintRules lang="tnavigator" />

---

## CLI Usage

```bash
msx tnavigator inspect uq_case.tnav
msx tnavigator lint uq_case.tnav
msx tnavigator solve uq_case.tnav
```

---

## Benchmarks

<LanguageBenchmarks lang="tnavigator" />

---
title: Reproducible Anchor Parity Benchmarks
description: Methodology, exact CLI reproduction commands, and tolerance thresholds for the 8 anchor-language analytical parity benchmarks, distinguishing automated CI Alpha parity from external binary Beta certification.
---

# Reproducible Anchor Parity Benchmarks

ModelScript continuously verifies end-to-end compilation, static linting, arena/solver lowering, and numerical accuracy across **8 anchor engineering languages** using a deterministic, zero-external-binary benchmark suite (`scripts/bench/generate-parity-report.ts` and `testsuite/benchmarks/anchor-parity-report.test.ts`).

> [!IMPORTANT]
> **Analytical Parity (`Alpha` Tier) vs. External Binary Certification (`Beta` Tier)**:
> The automated anchor parity suite validates **Analytical Parity** in CI against closed-form mathematical solutions, conservation laws, KKT optimality conditions, and structural ground truth. **Zero languages are claimed as `Beta` today** (`betaPromotionMutated: false`): promotion from `Alpha` to `Beta` requires formal external incumbent binary certification (`modelscript.betaCertified: true`) plus $\ge 100$ test files and $\ge 500$ test cases audited by `scripts/lint/audit-language-maturity.ts`.

---

## Reproducing the Benchmarks Locally or in CI

Run the standalone report generator to evaluate all 8 anchor languages and emit machine-readable JSON plus a self-contained dark-mode HTML scorecard:

```bash
# Run all 8 anchor-language parity benchmarks and print console summary
npx tsx scripts/bench/generate-parity-report.ts

# Export JSON report and air-gap-safe HTML scorecard
npx tsx scripts/bench/generate-parity-report.ts \
  --out-json reports/anchor-parity.json \
  --out-html reports/anchor-parity.html

# Filter to a specific subset of anchor languages
npx tsx scripts/bench/generate-parity-report.ts --languages modelica,psse,spice
```

Run the automated test suite (`testsuite/benchmarks/anchor-parity-report.test.ts`) to assert all 8 benchmarks pass within tolerance, confirm `betaPromotionMutated === false`, and validate HTML scorecard escaping and zero-external-URL guarantees:

```bash
node --import tsx --test testsuite/benchmarks/anchor-parity-report.test.ts
```

---

## The 8 Anchor-Language Benchmarks

Every benchmark exercises the full package pipeline (parsing, CST/symbol indexing or netlist extraction, linting, lowering/solving) and evaluates Root Mean Square Error (`rmse`) and `maxRelativeError` against an exact analytical or structural reference:

| Anchor Language | Benchmark ID                             | Pipeline Exercised                                                                                                                                                                                         | Analytical / Reference Standard                                                                                                                                                       | Tolerance (`rmse <=`) |
| :-------------- | :--------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :-------------------: |
| `modelica`      | `modelica-harmonic-oscillator-dopri5`    | WASM GLR parser $\to$ `Context.flattenArena` $\to$ `simulateArena` (`dopri5`, $t \in [0, 2\pi]$, $\Delta t = 0.02$)                                                                                        | OpenModelica / Analytical cosine $x(t) = \cos(t)$                                                                                                                                     |       `1.00e-4`       |
| `sysml2`        | `sysml2-spacecraft-stage-structure-reqs` | WASM GLR parser $\to$ `WorkspaceIndex` + embedded KerML stdlib $\to$ `QueryEngine` lints + `SysML2DaeLowerer.execute`                                                                                      | OMG SysML v2 (KerML 1.0) structural element counts (`3` partDefs, `3` partUsages, `2` reqDefs, `1` actionDef, `0` lint errors) & action outputs (`totalMass = 2000`, `massRatio = 4`) |       `1.00e-6`       |
| `psse`          | `psse-2bus-newton-raphson-analytical`    | `parseRaw` (PSS/E 33 2-bus 100 MVA base) $\to$ `solvePowerFlow` (`newton_raphson`, `1e-8` mismatch tol)                                                                                                    | Siemens PSS/E 33 / Exact quadratic 2-bus lossless AC power flow ($V_2$, $\delta_2$)                                                                                                   |       `1.00e-5`       |
| `pscad`         | `pscad-pscx-dommel-emt-phasor`           | `parsePscx` + `extractEmtNetlist` + `EmtSolver` ($\Delta t = 50\;\mu\text{s}$, `0.05 s`, CDA enabled)                                                                                                      | PSCAD/EMTDC Dommel Trapezoidal / Analytical AC RL phasor divider $H = Z_{\text{load}} / (Z_{\text{src}} + Z_{\text{line}} + Z_{\text{load}})$                                         |       `1.00e-2`       |
| `ampl`          | `ampl-2var-production-lp`                | `parseAmplModel` $\to$ `instantiateAmpl` $\to$ `solveAmpl` (`OPTIMAL`)                                                                                                                                     | AMPL LP / Analytical KKT optimum ($x_1^* = 2$, $x_2^* = 6$, $\text{obj}^* = 36$)                                                                                                      |       `1.00e-5`       |
| `spice`         | `spice-rc-step-transient`                | `parseSpice` ($R = 1\;\text{k}\Omega$, $C = 1\;\mu\text{F}$, $\tau = 1\;\text{ms}$) $\to$ `solveTran` ($\Delta t = 10\;\mu\text{s}$, `4 ms`, `UIC`)                                                        | Berkeley SPICE3f5 / Analytical RC step $V(t) = 5\,(1 - e^{-t/(RC)})$                                                                                                                  |       `1.00e-2`       |
| `kicad`         | `kicad-rc-schematic-erc-mna-transient`   | `parseKiCadSchematic` $\to$ `lintKiCadSchematic` (ERC) $\to$ `extractSchematicNetlist` $\to$ `lowerKiCadSchematicToDAE` (`10` vars $\times$ `7` eqs) $\to$ `exportKiCadSchematicToSpice` $\to$ `solveTran` | KiCad 8 Eeschema Netlist/ERC/MNA & analytical RC step response ($\tau = 100\;\mu\text{s}$)                                                                                            |       `1.00e-2`       |
| `olga`          | `olga-flowline-hydraulic-conservation`   | `parseOpi` ($1000\;\text{m}$ inclined flowline, `10` cells) $\to$ `simulateDriftFlux` (`TVD_VAN_LEER`, `120 s`)                                                                                            | SLB OLGA / Steady-state liquid mass conservation & interior cell Churchill friction + hydrostatic pressure drop                                                                       |       `5.00e-2`       |

---

## Error Metrics & Scorecard Invariants

### Error Metric Definition

For each benchmark sample pair $(y_{\text{sim},i},\, y_{\text{ref},i})$ with optional normalization scale $s_i$:

$$\text{RMSE} = \sqrt{\frac{1}{N}\sum_{i=1}^{N} \left(y_{\text{sim},i} - y_{\text{ref},i}\right)^2}, \qquad \text{MaxRelErr} = \max_{1 \le i \le N} \frac{\lvert y_{\text{sim},i} - y_{\text{ref},i} \rvert}{\max(\lvert \text{denom}_i \rvert,\, 10^{-12})}$$

where $\text{denom}_i = s_i$ when a benchmark provides an explicit reference scale (such as step amplitude or phasor gain), and $\lvert y_{\text{ref},i} \rvert$ otherwise.

### HTML Scorecard Security & CI Invariants

`renderParityReportHtml(report)` generates a standalone HTML5 report designed for both public CI artifacts and air-gapped security enclaves:

- **Zero External Network Calls**: Asserted in CI (`!/https?:\/\//i.test(html)`), ensuring zero external CSS, fonts, scripts, or images.
- **Strict Output Escaping**: All dynamic string fields (`language`, `benchmarkId`, `referenceStandard`, `details`, `generatedAt`) escape `&`, `<`, `>`, `"`, `'`, and `` ` `` to prevent HTML/XSS injection.
- **Non-Mutating Tier Audit (`betaPromotionMutated: false`)**: The report explicitly records `betaPromotionMutated: false` to guarantee that benchmark passes never automatically alter `package.json#modelscript.tier` or `betaCertified` flags.

---

## Analytical Parity vs. External Binary Certification

ModelScript separates **automated CI verification** from **formal incumbent binary certification** so procurement and engineering teams always have an auditable record of what is verified today versus what is gated on external vendor binaries:

| Verification Dimension    | Analytical Parity (Automated in CI Today)                                                            | External Incumbent Binary Certification (Required for `Beta`)                                                           |
| :------------------------ | :--------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------- |
| **Maturity Tier**         | **`Alpha`** (all 8 anchor languages)                                                                 | **`Beta`** (0 languages currently promoted)                                                                             |
| **Ground Truth Source**   | Closed-form analytical trajectories, conservation laws, KKT optima, KerML/MNA structural counts      | Licensed external incumbent binaries (`omc`, PSS®E, PSCAD/EMTDC, SLB OLGA, SPICE3f5/ngspice, KiCad 8 CLI, AMPL solvers) |
| **Execution Environment** | Zero-proprietary-binary GitHub Actions / air-gapped CI (`npm test` / `anchor-parity-report.test.ts`) | Dedicated certification runners with side-by-side trajectory and diagnostic diffing                                     |
| **Volume Gate**           | Core pillar tests + $\ge 8$ test files (`audit-language-maturity.ts`)                                | `modelscript.betaCertified: true`, $\ge 100$ test files, and $\ge 500$ test cases (`lint-package-manifests.ts`)         |
| **Purpose**               | Detect parser, linter, lowering, and solver regressions on every commit                              | Certify drop-in behavioral equivalence against incumbent commercial tools on industrial benchmarks                      |

For full maturity-tier criteria across all documented formats, see [Polyglot Language Ecosystem](/languages/overview) and [Architecture Overview](/architecture/overview).

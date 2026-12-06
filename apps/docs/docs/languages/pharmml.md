---
title: "PharmML Pharmacometrics Markup Language (.pharmml, .xml)"
description: "@modelscript/pharmml provides WASM GLR XML parsing, NLME variability and structural PK/PD validation, direct DAEBuilder ODE lowering, and LSP services for DDMoRe PharmML."
---

# PharmML Pharmacometrics Markup Language (`.pharmml`, `.xml`)

`@modelscript/pharmml` (`languages/pharmml`) provides native WebAssembly GLR XML parsing, workspace symbol indexing, pharmacometric parameter and variability validation (`lintPharmml`, codes `M9401`–`M9407`), direct `DAEBuilder` PK/PD compartmental ODE lowering (`lowerPharmmlToDae`), and Language Server Protocol (LSP) services for **DDMoRe PharmML** nonlinear mixed-effects (NLME) models.

---

## Supported Extensions & Standards

| Extension  | Format           | Description                                                                                                                                    |
| :--------- | :--------------- | :--------------------------------------------------------------------------------------------------------------------------------------------- |
| `.pharmml` | PharmML 0.8+ XML | DDMoRe Pharmacometrics Markup Language encoding `VariabilityModel`, `ParameterModel`, `StructuralModel`, `ObservationModel`, and `TrialDesign` |
| `.xml`     | PharmML XML      | Standard XML document carrying `<PharmML>` pharmacometrics definitions and Content MathML equations                                            |

---

## Key Capabilities

### 1. Hierarchical NLME Pharmacometric Parsing

- Parses `<VariabilityModel>` hierarchies (`parameterVariability`, `residualError`), `<ParameterModel>` population parameters (`PopulationParameter`), individual parameters, covariates, and `<RandomVariable>` distributions (`Normal`, `LogNormal`).
- Parses `<StructuralModel>` `<DerivativeVariable>` differential equations and algebraic `<Variable>` definitions encoded in PharmML Content MathML (`<math:Binop>`, `<math:Uniop>`, `<ct:SymbRef>`) or infix expressions, alongside `<ObservationModel>` error models and `<TrialDesign>` dosing interventions and arms.

### 2. Compartmental PK/PD ODE Lowering (`DAEBuilder`)

`lowerPharmmlToDae` lowers population/individual parameters, trial design dosing amounts, observation outputs, and structural differential equations directly into `@modelscript/runtime`'s `DAEBuilder` arena:

$$\frac{d A_d}{dt} = -k_a \, A_d, \qquad \frac{d A_c}{dt} = k_a \, A_d - \frac{CL}{V} \, A_c, \qquad C_{\text{obs}} = \frac{A_c}{V}$$

| Symbol           | Meaning                                                | Units / Domain                                  |
| :--------------- | :----------------------------------------------------- | :---------------------------------------------- |
| $A_d, A_c$       | Depot and central compartment drug amounts             | $\text{mg}$ ($\ge 0$)                           |
| $k_a$            | First-order oral absorption rate constant              | $\text{h}^{-1}$ ($> 0$)                         |
| $CL, V$          | Apparent systemic clearance and volume of distribution | $\text{L}/\text{h}$ ($> 0$), $\text{L}$ ($> 0$) |
| $C_{\text{obs}}$ | Predicted plasma drug concentration observation        | $\text{mg}/\text{L}$ ($\ge 0$)                  |

### 3. Interoperability with NONMEM, Monolix & QSP Solvers

- Complements [NMTRAN (NONMEM)](./nmtran.md) and [MLXTRAN (Monolix)](./mlxtran.md) clinical pharmacometrics formats and pairs with `@modelscript/simulate`'s `fitNlmePopulation`, `evaluatePetabLikelihood`, and WebGPU virtual-patient cohort sweeps (`runBatchedVirtualPopulation`).

---

## Pre-Flight Diagnostics

The PharmML analyzer checks undeclared structural symbol references, variability level validity, positive clearance/volume parameters, observation outputs, and dosing arm integrity:

<LintRules lang="pharmml" />

---

## CLI Usage

```bash
# Validate PharmML structural parameters, variability levels, and PK bounds
msx lint OneCompOralPK.pharmml

# Parse PharmML XML using the native WASM GLR parser
msx parse OneCompOralPK.pharmml

# Lower PharmML PK/PD structural equations to DAEBuilder
msx domain pharmml to-dae OneCompOralPK.pharmml
```

---

## Programmatic TypeScript SDK

```typescript
import { lintPharmml, lowerPharmmlToDae, parsePharmml } from "@modelscript/pharmml";

const doc = parsePharmml(pharmmlXml, "OneCompOralPK.pharmml");
const diagnostics = lintPharmml(doc);
const dae = lowerPharmmlToDae(doc);
```

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="pharmml" />

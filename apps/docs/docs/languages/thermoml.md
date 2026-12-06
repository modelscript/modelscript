---
title: "IUPAC ThermoML Experimental Thermophysical Data (.thermoml, .tml.xml)"
description: "@modelscript/thermoml provides WASM GLR XML parsing, mole-fraction and T/P consistency linting, direct DAEBuilder observable and uncertainty lowering, and LSP services for IUPAC ThermoML."
---

# IUPAC ThermoML Experimental Thermophysical Data (`.thermoml`, `.tml.xml`)

`@modelscript/thermoml` (`languages/thermoml`) provides native WebAssembly GLR XML parsing, workspace symbol indexing, compound reference, state-variable, and mole-fraction sum validation (`lintThermoML`, codes `M9651`–`M9658`), direct `DAEBuilder` property observable and uncertainty bound lowering (`lowerThermoMLToDae`), and Language Server Protocol (LSP) services for **IUPAC ThermoML** experimental thermophysical and phase-equilibrium datasets.

---

## Supported Extensions & Standards

| Extension   | Format           | Description                                                                                    |
| :---------- | :--------------- | :--------------------------------------------------------------------------------------------- |
| `.thermoml` | ThermoML XML     | IUPAC standardized XML `<DataReport>` containing `<Compound>` and `<PureOrMixtureData>` tables |
| `.tml.xml`  | ThermoML Dataset | NIST TRC / IUPAC ThermoML experimental property dataset with combined expanded uncertainties   |
| `.xml`      | ThermoML XML     | Standard XML document declaring the ThermoML namespace                                         |

---

## Key Capabilities

### 1. IUPAC Compound Indexing & Mixture Property Extraction

- Parses `<Citation>` provenance (authors, journal, DOI), `<Compound>` chemical identifiers (`nOrgNum`, `sCommonName`, `sFormulaMolec`, `sStandardInChI`, `sStandardInChIKey`), and `<PureOrMixtureData>` property tables (`ePropName`, `ePropPhase`, `VariableID`, `NumValues`).
- Cross-checks every `<Component>` reference (`nOrgNum`), `<VariableValue>` index (`nVarNumber`), and `<PropertyValue>` index (`nPropNumber`) against declared definitions, and verifies physical positivity ($T > 0\text{ K}$, $P \ge 0$) and mixture mole-fraction normalization:

$$\sum_{i=1}^{N_c} x_i = 1, \qquad x_i \in [0, 1]$$

### 2. Observable & Uncertainty Lowering (`DAEBuilder`)

`lowerThermoMLToDae` lowers experimental state variables, measured property observables, and combined uncertainty bounds directly into `@modelscript/runtime`'s `DAEBuilder` arena for parameter estimation and EOS parity calibration:

$$y_{\text{lower},k} = y_{\text{meas},k} - U_k, \qquad y_{\text{upper},k} = y_{\text{meas},k} + U_k$$

| Symbol              | Meaning                                             | Units / Domain                                                                         |
| :------------------ | :-------------------------------------------------- | :------------------------------------------------------------------------------------- |
| $x_i$               | Mixture mole fraction of component $i$              | Dimensionless ($[0, 1]$)                                                               |
| $T, P$              | Experimental temperature and pressure               | $\text{K}$ ($> 0$), $\text{kPa}$ ($\ge 0$)                                             |
| $y_{\text{meas},k}$ | Measured thermophysical property value at point $k$ | Property-specific (e.g., $\text{kg}/\text{m}^3$, $\text{J}/(\text{mol}\cdot\text{K})$) |
| $U_k$               | Combined expanded experimental uncertainty          | Matches $y_{\text{meas},k}$ units ($\ge 0$)                                            |

### 3. Equation-of-State & Cheminformatics Integration

- Pairs directly with [InChI](./inchi.md) compound identifiers, [DWSIM](./dwsim.md) thermodynamic packages, and `@modelscript/simulate`'s cubic (`solveCubicEos`), `solvePcSaftEos`, and multiphase flash calibration workflows.

---

## Pre-Flight Diagnostics

The ThermoML analyzer validates `<DataReport>` structure, unique compound registration numbers, defined variable/property indices, positive temperatures, and mole-fraction closure:

<LintRules lang="thermoml" />

---

## CLI Usage

```bash
# Validate ThermoML compound refs, T/P bounds, and mole fraction sums
msx lint WaterEthanolDensity.thermoml

# Parse ThermoML XML using the WASM GLR parser
msx parse WaterEthanolDensity.thermoml

# Lower experimental property observables and uncertainties to DAEBuilder
msx domain thermoml to-dae WaterEthanolDensity.thermoml
```

---

## Programmatic TypeScript SDK

```typescript
import { lintThermoML, lowerThermoMLToDae, parseThermoML } from "@modelscript/thermoml";

const doc = parseThermoML(thermomlXml, "WaterEthanolDensity.thermoml");
const diagnostics = lintThermoML(doc);
const dae = lowerThermoMLToDae(doc);
```

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="thermoml" />

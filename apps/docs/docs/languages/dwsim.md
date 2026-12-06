---
title: "DWSIM Chemical Process Flowsheets (.dwxmz, .dwsim.xml)"
description: "@modelscript/dwsim provides WASM GLR XML parsing, flowsheet stream and property package linting, direct DAEBuilder material/energy balance lowering, sequential-modular PT-flash solving, and DEXPI bridging."
---

# DWSIM Chemical Process Flowsheets (`.dwxmz`, `.dwsim.xml`)

`@modelscript/dwsim` (`languages/dwsim`) provides native WebAssembly GLR XML parsing, workspace symbol indexing, stream/topology/thermodynamic validation (`lintDwsim`, codes `M9601`–`M9608`), direct `DAEBuilder` material and energy balance lowering (`lowerDwsimToDae`), and Language Server Protocol (LSP) services for **DWSIM** chemical process flowsheets, paired with sequential-modular flowsheet solving and DEXPI P&ID bridging in `@modelscript/exchange`.

---

## Supported Extensions & Standards

| Extension    | Format             | Description                                                                                          |
| :----------- | :----------------- | :--------------------------------------------------------------------------------------------------- |
| `.dwxmz`     | DWSIM Archive      | Compressed ZIP container holding `simulation.xml` / `.dwxml` flowsheet and property package data     |
| `.dwsim.xml` | DWSIM Flowsheet    | Uncompressed `<DWSIM_Simulation_Data>` XML defining compounds, property packages, streams, and units |
| `.xml`       | DWSIM XML Document | Standard DWSIM XML simulation document                                                               |

---

## Key Capabilities

### 1. Flowsheet Topology, Property Packages & Sequential-Modular Flash

- Parses `<Compounds>`, `<PropertyPackages>` (`Peng-Robinson`, `SRK`, `NRTL`, `Wilson`, `SteamTables`), `<SimulationObjects>` (`MaterialStream`, `EnergyStream`, `Mixer`, `Splitter`, `Pump`, `Compressor`, `Valve`, `Heater`, `Cooler`, `HeatExchanger`, `Vessel`, `ShortcutColumn`, `Reactor_Conversion`), and `<Connections>`.
- Executes sequential-modular unit-operation solving (`solveDwsimFlowsheet` in `@modelscript/exchange`) backed by `@modelscript/simulate`'s isothermal Rachford-Rice `solvePTFlash` equilibrium engine:

$$\sum_{i=1}^{N_c} \frac{z_i (K_i - 1)}{1 + \beta (K_i - 1)} = 0, \qquad K_i = \frac{\phi_i^L(T, P, \mathbf{x})}{\phi_i^V(T, P, \mathbf{y})}$$

### 2. Material & Energy Balance Lowering (`DAEBuilder`)

`lowerDwsimToDae` lowers stream temperatures, pressures, mass flows, and unit-operation energy and momentum balances directly into `@modelscript/runtime`'s `DAEBuilder` arena:

$$\dot{m}_{\text{out}} = \sum_{k \in \text{inlets}} \dot{m}_k, \qquad \dot{m}_{\text{out}} \, c_p \, (T_{\text{out}} - T_{\text{in}}) = \dot{Q}_{\text{unit}}, \qquad P_{\text{out}} = P_{\text{in}} - \Delta P$$

| Symbol                                      | Meaning                                              | Units / Domain                                  |
| :------------------------------------------ | :--------------------------------------------------- | :---------------------------------------------- |
| $z_i, K_i, \beta$                           | Feed mole fraction, K-value, and vapor fraction      | Dimensionless ($0 \le \beta \le 1$)             |
| $\phi_i^L, \phi_i^V$                        | Liquid and vapor phase fugacity coefficients         | Dimensionless ($> 0$)                           |
| $\dot{m}_{\text{in}}, \dot{m}_{\text{out}}$ | Stream mass flow rates                               | $\text{kg}/\text{s}$ ($\ge 0$)                  |
| $T, P, \Delta P$                            | Stream temperature, pressure, and unit pressure drop | $\text{K}$ ($> 0$), $\text{Pa}$ ($> 0$)         |
| $\dot{Q}_{\text{unit}}, c_p$                | Unit heat duty and stream heat capacity              | $\text{W}$, $\text{J}/(\text{kg}\cdot\text{K})$ |

### 3. Bidirectional DEXPI P&ID Interchange

- Converts between DWSIM flowsheets and [DEXPI / Proteus XML](./dexpi.md) plant P&IDs (`dwsimToDexpiPlant` and `dexpiToDwsimFlowsheet`) while preserving unit classes, nozzles, and stream connectivity.

---

## Pre-Flight Diagnostics

The DWSIM analyzer validates `<DWSIM_Simulation_Data>` structure, property package bindings, dangling stream connections, positive stream temperatures/pressures, and non-negative mass flows:

<LintRules lang="dwsim" />

---

## CLI Usage

```bash
# Validate DWSIM flowsheet topology, property packages, and stream conditions
msx lint WaterHeaterTrain.dwsim.xml --language dwsim

# Parse DWSIM XML flowsheet into linear-memory CST
msx parse WaterHeaterTrain.dwsim.xml --language dwsim

# Lower stream and unit-operation mass/energy balances to DAEBuilder
msx domain dwsim to-dae WaterHeaterTrain.dwsim.xml
```

---

## Programmatic TypeScript SDK

```typescript
import { lintDwsim, lowerDwsimToDae, parseDwsim } from "@modelscript/dwsim";

const doc = parseDwsim(dwsimXml, "WaterHeaterTrain.dwsim.xml");
const diagnostics = lintDwsim(doc);
const dae = lowerDwsimToDae(doc);
```

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="dwsim" />

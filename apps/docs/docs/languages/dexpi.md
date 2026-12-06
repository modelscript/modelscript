---
title: "DEXPI / Proteus XML Process & Instrumentation Diagrams (.dexpi, .pid.xml)"
description: "@modelscript/dexpi provides native WASM GLR XML parsing, equipment and piping topology linting, direct DAEBuilder flow/pressure lowering, DWSIM bridging, and ISA-5.1 P&ID SVG rendering for DEXPI / Proteus XML."
---

# DEXPI / Proteus XML Process & Instrumentation Diagrams (`.dexpi`, `.pid.xml`)

`@modelscript/dexpi` (`languages/dexpi`) provides native WebAssembly GLR XML parsing, workspace symbol indexing, structural topology and tag validation (`lintDexpi`, codes `M8901`–`M8908`), direct `DAEBuilder` flow and pressure lowering (`lowerDexpiToDae`), bidirectional DWSIM flowsheet bridging, and ISA-5.1 SVG schematic synthesis for **DEXPI (Data Exchange in the Process Industry) / Proteus XML** Piping & Instrumentation Diagrams (P&IDs).

---

## Supported Extensions & Standards

| Extension  | Format             | Description                                                                                              |
| :--------- | :----------------- | :------------------------------------------------------------------------------------------------------- |
| `.dexpi`   | DEXPI Proteus P&ID | Standard ISO 15926 / Proteus XML `<PlantModel>` schema encoding equipment, nozzles, piping, and loops    |
| `.pid.xml` | Proteus XML P&ID   | XML plant topology document containing `<Equipment>`, `<PipingNetworkSystem>`, and `<ProcessInstrument>` |

---

## Key Capabilities

### 1. Plant Topology, Equipment, Nozzles & Piping Graphs

- Parses hierarchical `<PlantModel>` assemblies into typed equipment (`CentrifugalPump`, `ChemicalReactor`, `HeatExchanger`, `Vessel`, `Valve`), `<Nozzle>` connection ports, `<PipingNetworkSystem>` / `<PipingNetworkSegment>` fluid lines, and `<ProcessInstrument>` control loops (`MeasuredVariable`, `ProcessEquipmentRef`).
- Extracts engineering attributes from `<GenericAttributes>` blocks including nominal diameters ($D_{\text{nom}}$), design flows ($Q_{\text{des}}$), design pressures ($P_{\text{des}}$), design temperatures ($T_{\text{des}}$), and vessel holdup volumes ($V_{\text{equip}}$).

### 2. Flow, Pressure Drop & Vessel Holdup Lowering (`DAEBuilder`)

`lowerDexpiToDae` lowers the P&ID graph directly into `@modelscript/runtime`'s linear-memory `DAEBuilder` struct-of-arrays arena without intermediate wrapper allocations:

- Assigns nodal pressure variables $P_{\text{equip}}$ to each equipment unit and boost head parameters $\Delta P_{\text{pump}}$ to pumps, compressors, and blowers.
- Assigns segment volumetric/mass flow variables $Q_{\text{seg}}$ and linearized hydraulic resistances $R_{\text{seg}}$ to each piping segment connecting upstream unit $u$ and downstream unit $v$:

$$P_u + \Delta P_{\text{boost},u} - P_v = R_{\text{seg}} \, Q_{\text{seg}}$$

- Emits continuous mass/volume holdup balances for vessels, drums, reactors, columns, and separators with volume $V_{\text{equip}} > 0$:

$$V_{\text{equip}} \frac{d P_{\text{equip}}}{dt} = \sum_{k \in \mathcal{I}(\text{equip})} Q_k - \sum_{m \in \mathcal{O}(\text{equip})} Q_m$$

| Symbol                       | Meaning                                        | Units / Domain                                   |
| :--------------------------- | :--------------------------------------------- | :----------------------------------------------- |
| $P_u, P_v, P_{\text{equip}}$ | Equipment nodal pressures                      | $\text{Pa}$ (or $\text{bar}$)                    |
| $\Delta P_{\text{boost},u}$  | Pump or compressor differential pressure boost | $\text{Pa}$ ($\ge 0$)                            |
| $Q_{\text{seg}}$             | Piping network segment flow rate               | $\text{m}^3/\text{s}$ (or $\text{m}^3/\text{h}$) |
| $R_{\text{seg}}$             | Linearized hydraulic segment resistance        | $\text{Pa}\cdot\text{s}/\text{m}^3$ ($> 0$)      |
| $V_{\text{equip}}$           | Holdup volume of vessel, reactor, or separator | $\text{m}^3$ ($> 0$)                             |

### 3. DWSIM Flowsheet Bridging & ISA-5.1 Diagrams

- **Bidirectional DWSIM Exchange**: Maps DEXPI P&ID equipment classes and piping connectivity into sequential-modular [DWSIM](./dwsim.md) flowsheets (`dexpiToDwsimFlowsheet`) and back (`dwsimToDexpiPlant`) via `@modelscript/exchange`.
- **ISA-5.1 SVG Rendering**: Renders equipment symbols, piping lines, instrument bubbles, and thermodynamic stream overlays via `msx biochem dexpi --svg` and `@modelscript/diagram`'s `buildDexpiPidDiagram`.

---

## Pre-Flight Diagnostics

The DEXPI analyzer validates `<PlantModel>` root structure, tag/ID uniqueness, dangling nozzle references, equipment class metadata, and positive nominal parameters:

<LintRules lang="dexpi" />

---

## CLI Usage

```bash
# Validate DEXPI P&ID topology, duplicate tags, and dangling piping connections
msx lint ReactorFeedUnit.dexpi

# Parse DEXPI Proteus XML into a typed linear-memory CST
msx parse ReactorFeedUnit.dexpi

# Parse via biochem CLI and render an ISA-5.1 P&ID SVG diagram
msx biochem dexpi ReactorFeedUnit.dexpi --svg ReactorFeedUnit.svg --theme dark

# Lower P&ID equipment and piping segments to DAEBuilder
msx domain dexpi to-dae ReactorFeedUnit.dexpi
```

---

## Programmatic TypeScript SDK

```typescript
import { lintDexpi, lowerDexpiToDae, parseDexpi } from "@modelscript/dexpi";

const doc = parseDexpi(dexpiXml, "ReactorFeedUnit.dexpi");
const diagnostics = lintDexpi(doc);
const dae = lowerDexpiToDae(doc);
```

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="dexpi" />

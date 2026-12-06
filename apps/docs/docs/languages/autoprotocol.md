---
title: "Autoprotocol Laboratory Automation & Liquid Handling (.ap.json, .autoprotocol.json)"
description: "@modelscript/autoprotocol provides WASM GLR JSON parsing, container and thermal safety linting, direct DAEBuilder container volume and thermal ODE lowering, and LSP services for Autoprotocol."
---

# Autoprotocol Laboratory Automation & Liquid Handling (`.ap.json`, `.autoprotocol.json`)

`@modelscript/autoprotocol` (`languages/autoprotocol`) provides a native WebAssembly GLR JSON grammar and parser (`parseAutoprotocol`), unit-aware volume/duration/temperature parsers, workspace symbol indexing, pre-flight laboratory protocol safety linting (`lintAutoprotocol`, codes `M9541`–`M9547`), direct `DAEBuilder` container volume and thermal state lowering (`lowerAutoprotocolToDae`), and Language Server Protocol (LSP) services for **Autoprotocol** robotic liquid-handling and thermocycling specifications.

---

## Supported Extensions & Standards

| Extension            | Format            | Description                                                                                       |
| :------------------- | :---------------- | :------------------------------------------------------------------------------------------------ |
| `.ap.json`           | Autoprotocol JSON | Compact Autoprotocol JSON defining labware `refs` and robotic `instructions`                      |
| `.autoprotocol.json` | Autoprotocol JSON | Full Autoprotocol specification with `pipette`, `dispense`, `incubate`, `thermocycle`, and `spin` |
| `.json`              | Autoprotocol JSON | JSON protocol document parsed with explicit `--language autoprotocol`                             |

---

## Key Capabilities

### 1. Robotic Labware & Unit-Aware Instruction Parsing

- Parses container `refs` (`new`, `store.where`, `discard`) and liquid-handling / analytical `instructions` (`pipette`, `dispense`, `incubate`, `thermocycle`, `spin`, `absorbance`).
- Normalizes unit-tagged strings (`"20:microliter"`, `"30:second"`, `"1:minute"`, `"95:celsius"`, `"cold_4"`, `"ambient"`) into microliters ($\mu\text{L}$), seconds ($\text{s}$), and degrees Celsius ($^\circ\text{C}$).

### 2. Container Volume & Thermal Dynamics Lowering (`DAEBuilder`)

`lowerAutoprotocolToDae` lowers per-container liquid volumes $V_c$ ($\mu\text{L}$), net volumetric transfer rates $Q_{\text{net},c}$ ($\mu\text{L}/\text{s}$), and container temperature trajectories $T_c$ ($^\circ\text{C}$) into `@modelscript/runtime`'s `DAEBuilder` arena:

$$\frac{d V_c}{dt} = Q_{\text{in},c} - Q_{\text{out},c}, \qquad \tau_{\text{th}} \frac{d T_c}{dt} = T_{\text{set},c} - T_c$$

| Symbol                              | Meaning                                                   | Units / Domain                   |
| :---------------------------------- | :-------------------------------------------------------- | :------------------------------- |
| $V_c$                               | Liquid volume inside labware container $c$                | $\mu\text{L}$ ($\ge 0$)          |
| $Q_{\text{in},c}, Q_{\text{out},c}$ | Volumetric dispense/pipette inflow and aspiration outflow | $\mu\text{L}/\text{s}$ ($\ge 0$) |
| $T_c, T_{\text{set},c}$             | Container temperature and storage/thermocycler setpoint   | $^\circ\text{C}$ ($[-196, 110]$) |
| $\tau_{\text{th}}$                  | Thermal equilibration time constant                       | $\text{s}$ ($> 0$)               |

---

## Pre-Flight Diagnostics

The Autoprotocol analyzer checks undefined `refs` container targets, negative transfer volumes or step durations, out-of-range thermal setpoints ($[-196, 110]\ ^\circ\text{C}$), and invalid thermocycle counts:

<LintRules lang="autoprotocol" />

---

## CLI Usage

```bash
# Validate Autoprotocol container references, volumes, and thermal setpoints
msx lint PcrSetup.autoprotocol.json --language autoprotocol

# Parse Autoprotocol JSON into linear-memory CST
msx parse PcrSetup.autoprotocol.json --language autoprotocol

# Lower container volume and thermal state equations to DAEBuilder
msx domain autoprotocol to-dae PcrSetup.autoprotocol.json
```

---

## Programmatic TypeScript SDK

```typescript
import { lintAutoprotocol, lowerAutoprotocolToDae, parseAutoprotocol } from "@modelscript/autoprotocol";

const doc = parseAutoprotocol(protocolJson, "PcrSetup.autoprotocol.json");
const diagnostics = lintAutoprotocol(doc);
const dae = lowerAutoprotocolToDae(doc);
```

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="autoprotocol" />

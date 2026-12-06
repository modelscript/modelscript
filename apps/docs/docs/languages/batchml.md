---
title: "ANSI/ISA-88 BatchML Master Recipes (.batchml, .b2mml.xml)"
description: "@modelscript/batchml provides WASM GLR XML parsing, procedural step reachability and equipment requirement linting, discrete ArenaStateMachine DAEBuilder lowering, and FDA 21 CFR Part 11 GxP dossier validation for ISA-88 BatchML / B2MML."
---

# ANSI/ISA-88 BatchML Master Recipes (`.batchml`, `.b2mml.xml`)

`@modelscript/batchml` (`languages/batchml`) provides native WebAssembly GLR XML parsing, workspace symbol indexing, procedural logic and equipment requirement linting (`lintBatchml`, codes `M8951`–`M8958`), direct `DAEBuilder` discrete state-machine lowering (`lowerBatchmlToDae`), and Language Server Protocol (LSP) services for **ANSI/ISA-88 BatchML / B2MML** Master Recipes.

---

## Supported Extensions & Standards

| Extension    | Format           | Description                                                                                              |
| :----------- | :--------------- | :------------------------------------------------------------------------------------------------------- |
| `.batchml`   | ISA-88 BatchML   | B2MML `<BatchInformation>` / `<MasterRecipe>` procedural control, formula parameters, and equipment reqs |
| `.b2mml.xml` | B2MML Recipe XML | MESA B2MML XML serialization of ISA-88 recipe steps, transitions, unit procedures, and operations        |

---

## Key Capabilities

### 1. ISA-88 Procedural Hierarchy & Equipment Bindings

- Parses `<MasterRecipe>` definitions including `<Header>` metadata (`ProductID`, `ProductName`, `Version`), `<EquipmentRequirement>` unit classes and constraints, `<Formula>` parameters with units of measure, and `<ProcedureLogic>` steps (`Begin`, `Phase`, `Operation`, `End`) and `<Transition>` guards.
- Validates graph reachability from the initial `Begin` step, detects dangling transition references (`FromStepID`, `ToStepID`), verifies equipment requirement bindings, and flags missing transition conditions.

### 2. Discrete State-Machine & Dwell-Timer Lowering (`DAEBuilder`)

`lowerBatchmlToDae` lowers the ISA-88 sequential procedure graph directly into `@modelscript/runtime`'s `DAEBuilder` and synchronous `ArenaStateMachine` representation:

- Allocates a discrete integer state selector $s_{\text{recipe}} \in \{0, \dots, N_{\text{steps}} - 1\}$, per-step Boolean active indicators $a_k \in \{\text{false}, \text{true}\}$, per-step parameter durations $d_k$, and per-transition guard flags $g_m$.
- Emits a continuous phase dwell timer $\tau_{\text{phase}}(t)$ advancing at unit rate during active procedural steps:

$$\frac{d \tau_{\text{phase}}}{dt} = 1, \qquad a_k = \mathbb{I}(s_{\text{recipe}} = k)$$

| Symbol                   | Meaning                                           | Units / Domain                               |
| :----------------------- | :------------------------------------------------ | :------------------------------------------- |
| $s_{\text{recipe}}$      | Discrete active step index in the master recipe   | Integer ($\{0, \dots, N_{\text{steps}}-1\}$) |
| $\tau_{\text{phase}}(t)$ | Continuous phase dwell time since last transition | $\text{s}$ (or recipe time unit)             |
| $a_k$                    | Discrete Boolean active flag for step $k$         | Boolean                                      |
| $d_k$                    | Nominal duration parameter for step $k$           | $\text{s}$ ($\ge 0$)                         |

### 3. Bioprocess Digital Twin & 21 CFR Part 11 GxP Dossiers

- Integrates with `@modelscript/exchange`'s `validateBatchRecipe` and `@modelscript/ee`'s `buildGxpBioPharmaDossier` to package ISA-88 Master Recipes alongside [SBML](./sbml.md) metabolism and [DEXPI](./dexpi.md) plant topology in Ed25519-signed FDA 21 CFR Part 11 dossiers.

---

## Pre-Flight Diagnostics

The BatchML analyzer validates `<MasterRecipe>` presence, duplicate IDs, step reachability, transition endpoints, and equipment requirement references:

<LintRules lang="batchml" />

---

## CLI Usage

```bash
# Validate ISA-88 BatchML procedural reachability and equipment requirements
msx lint PolymerBatch.batchml

# Parse BatchML XML using the WASM GLR parser
msx parse PolymerBatch.batchml

# Validate recipe structure and transitions via biochem CLI
msx biochem batch PolymerBatch.batchml

# Lower MasterRecipe procedural logic to DAEBuilder state machine
msx domain batchml to-dae PolymerBatch.batchml
```

---

## Programmatic TypeScript SDK

```typescript
import { lintBatchml, lowerBatchmlToDae, parseBatchml } from "@modelscript/batchml";

const doc = parseBatchml(batchmlXml, "PolymerBatch.batchml");
const diagnostics = lintBatchml(doc);
const dae = lowerBatchmlToDae(doc);
```

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="batchml" />

---
title: "CMG Reservoir Simulation (.dat, .cmg, .inc)"
description: "@modelscript/cmg provides IMEX, GEM, and STARS deck parsing, dual-porosity/compositional/thermal solving, DAE lowering, and Modelica projection."
---

# CMG Reservoir Simulation (`.dat`, `.cmg`, `.inc`)

`@modelscript/cmg` (`languages/cmg`) provides Computer Modelling Group (**CMG — IMEX, GEM, STARS**) reservoir simulation support for ModelScript, including `*KEYWORD` deck parsing, automatic mode inference, DAE lowering, Modelica 3.x projection, LSP services, and TGG rules.

---

## Supported Extensions & Modes

| Extension       | Format           | Description                                               |
| :-------------- | :--------------- | :-------------------------------------------------------- |
| `.dat` / `.cmg` | CMG Master Deck  | Structured `*KEYWORD` deck with `**` comments             |
| `.inc`          | CMG Include File | Modular sub-deck for grid, PVT, or well schedule sections |

---

## Key Capabilities

- **Automatic Simulator Mode Inference**: Detects `IMEX` (black-oil), `GEM` (compositional), and `STARS` (thermal / reactive) decks from keyword structure.
- **Fractured & Dual-Continuum Modeling**: Supports dual-porosity and dual-permeability formulations (`*DUALPOR`, `*DUALPERM`, `*DIFRAC`).
- **Compositional & Thermal Physics**: Includes Peng-Robinson / SRK EOS compositional flash (`GEM`) and thermal energy balance with Arrhenius reactions (`STARS`).
- **Direct DAE Lowering & Modelica Projection**: Lowers reservoir material/energy balances into `DAEBuilder` and projects models to Modelica 3.x.

---

## Pre-Flight Diagnostics

<LintRules lang="cmg" />

---

## CLI Usage

```bash
msx cmg inspect imex_waterflood.dat
msx cmg lint imex_waterflood.dat
msx cmg solve imex_waterflood.dat
```

---

## Benchmarks

<LanguageBenchmarks lang="cmg" />

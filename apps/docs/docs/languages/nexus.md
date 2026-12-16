---
title: "Nexus Coupled Reservoir Simulation (.fcs, .nx, .dat)"
description: "@modelscript/nexus provides Halliburton Nexus .fcs/.nx parsing, coupled surface-subsurface nodal solving, DAE lowering, and Modelica projection."
---

# Nexus Coupled Reservoir Simulation (`.fcs`, `.nx`, `.dat`)

`@modelscript/nexus` (`languages/nexus`) provides Halliburton **Nexus** coupled surface–subsurface reservoir simulation support for ModelScript, with `.fcs` master control file parsing, network topology linting, coupled nodal solving, DAE lowering, and TGG bridges to `@modelscript/olga` and `@modelscript/modelica`.

---

## Supported Extensions

| Extension      | Format                    | Description                                                                                                   |
| :------------- | :------------------------ | :------------------------------------------------------------------------------------------------------------ |
| `.fcs`         | Nexus Master Control File | Coordinates coupled subsurface reservoir and surface network decks                                            |
| `.nx` / `.dat` | Nexus ASCII Deck          | Structured `RUNCONTROL`, `GRID`, `WELLSPEC`, `NODES`, `CONNS`, `WELLHEAD`, `CONSTRAINTS`, and `TIME` sections |

---

## Key Capabilities

- **Coupled Surface–Subsurface Nodal Solver**: Solves coupled reservoir and surface network nodal pressures via `solveCoupledNexus`.
- **Network Topology Linting**: Validates surface network connectivity, wellhead/constraint bindings, and control consistency (`M9501`–`M9510`).
- **Direct DAE Lowering & TGG Bridges**: Lowers coupled systems into `DAEBuilder`, projects to Modelica 3.x, and bridges to `@modelscript/olga`.

---

## Pre-Flight Diagnostics

<LintRules lang="nexus" />

---

## CLI Usage

```bash
msx nexus inspect coupled_field.fcs
msx nexus lint coupled_field.fcs
msx nexus solve coupled_field.fcs
```

---

## Benchmarks

<LanguageBenchmarks lang="nexus" />

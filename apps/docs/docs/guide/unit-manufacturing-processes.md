---
title: Unit Manufacturing Processes (UMP)
description: "Compose, validate, simulate, optimize, compile, and calibrate ASTM E3012 / DIN 8580 / IOF Core Unit Manufacturing Process plans in ModelScript."
---

# Unit Manufacturing Processes (UMP)

ModelScript treats manufacturing operations—machining, additive manufacturing, heat treatment, forming, molding, joining, and metrology—as typed, composable **Unit Manufacturing Processes (UMPs)** with physics-backed multi-fidelity execution and formal ontological validation.

---

## 1. Standards Architecture & `WorkpieceState` Tokens

ModelScript aligns three industrial manufacturing standards into a single executable model:

- **ASTM E3012** (Standard Guide for Characterizing Environmental Aspects of Manufacturing Processes): Structured input/output flows, transformation equations, energy/CO₂/waste KPIs, and equipment capability envelopes.
- **DIN 8580 / ISO 14649 / ISO 52900**: Process taxonomy classification across primary shaping (`DIN8580:1.1` LPBF, `1.2` injection molding), forming (`2.2` stamping), cutting/subtractive (`3.2` milling), joining (`4.7` reflow soldering), and property modification (`6.1` vacuum heat treatment).
- **BFO / IOF Core Manufacturing Ontology**: Every `(UMP, material, tool)` binding is projected into OWL 2 axioms and checked against **SHACL** shapes (`validateUmpBinding`) to prevent incompatible material-machine pairings or envelope violations before simulation.

### `WorkpieceState` Token

As a part flows through a process plan DAG, each UMP consumes and transforms an immutable `WorkpieceState` token (`advanceWorkpieceState`):

| Field                          | Contents                                                                                                                                       |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`, `partNumber`, `revision` | Part identification and revision lineage                                                                                                       |
| `geometry`                     | CAD reference (`step`, `stl`, `three-mf`, `brep-ref`), bounding box, volume (mm³), mass (kg)                                                   |
| `materialState`                | Bound material package, alloy/grade, temperature (K), phase fractions, residual stress (MPa), surface roughness $R_a$ (μm), porosity           |
| `features`                     | Tracked dimensional and QIF 3.0 GD&T characteristics (`nominalMm`, `tolerancePlusMm`, `toleranceMinusMm`, predicted/measured values, $C_{pk}$) |
| `genealogy`                    | Append-only step lineage recording UMP version, tool, material, fidelity, timestamp, and parameters                                            |
| `kpis`                         | Cumulative `cycleTimeSec`, `energyKwh`, `co2Kg`, `costUsd`, `scrapMassKg`, `toolWearFraction`                                                  |

---

## 2. `modelscript.yaml` Manufacturing Manifests

Every manufacturing package declares a `manufacturing` block in `modelscript.yaml` using one of four archetypes (`ump`, `material`, `tool`, `process-plan`):

### `ump` (Unit Manufacturing Process)

```yaml
name: "@mfg-process/cnc-3axis-milling"
version: "0.1.0"
license: "AGPL-3.0-or-later"
manufacturing:
  kind: ump
  taxonomy: ["DIN8580:3.2", "ISO14649:Milling"]
  provides: ["MaterialRemoval.Milling", "SurfaceFinish.Ra"]
  requires:
    workpieceMaterial:
      kind: material
      traits: ["FlowStress.JohnsonCook", "ThermalConductivity"]
    machineTool:
      kind: tool
      traits: ["EndMillGeometry", "SpindleEnvelope"]
      constraints:
        maxSpindleRpm: { min: 6000, unit: "rpm" }
  envelope:
    toleranceMinMm: 0.01
    roughnessMinUm: 0.8
  fidelities:
    L0-dae: "./models/cnc_milling_l0.mo"
    L1-cosim: "./models/cnc_milling_cosim.ssp"
  targets: ["gcode", "step-nc", "qif"]
  qualification:
    standards: ["AS9100"]
    certified: true
```

### `material`, `tool`, and `process-plan`

- **`material`**: Declares constitutive and thermal traits in `provides` (e.g., `FlowStress.JohnsonCook`, `PowderBedAbsorptivity`, `MeltViscosity.CrossWLF`) plus thermal limits and property `metrics` inside `envelope`.
- **`tool`**: Declares equipment/tooling capabilities (`EndMillGeometry`, `LaserOpticsEnvelope`, `ThermalChamberEnvelope`), `workVolumeMm`, `maxPowerKw`, `maxSpindleRpm`, and `qualifiedMaterials`.
- **`process-plan`**: Composes UMP, material, and tool dependencies into an end-to-end multi-stage plan with `fidelities`, execution `targets`, and `qualification` metadata (see [`packages/examples/ti64-bracket-mfg`](https://github.com/modelscript/modelscript)).

---

## 3. Registry Capability Search

Discover qualified UMPs, alloys, machines, and process plans by physical traits, tolerances, or execution targets using the CLI or REST API:

```bash
# Search certified UMPs supporting G-code with <= 0.02 mm tolerance
msx search --kind ump --trait MaterialRemoval.Milling --max-tolerance 0.02 --target gcode --qualified

# Search alloys compatible with LPBF and CNC workflows
msx search --kind material --trait FlowStress.JohnsonCook --json
```

The ModelScript Hub REST endpoint `GET /api/v1/packages` accepts matching capability query parameters:

- `mfgKind` (`ump`, `material`, `tool`, `process-plan`)
- `taxonomy` (e.g., `DIN8580:3.2`)
- `trait` (required provided physical trait)
- `material` (qualified material substring)
- `maxToleranceMm` / `maxRoughnessUm`
- `target` (`gcode`, `step-nc`, `plcopen`, `urdf`, `ros2`, `qif`, `aasx`)
- `qualified=true`

---

## 4. Multi-Fidelity Execution (`L0`–`L3`)

Every UMP step can execute at four selectable fidelity levels without changing the process-plan graph:

| Fidelity       | Model Representation                         | Physics & Capabilities                                                                                                   |
| -------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `L0-dae`       | Modelica / DAE algebraic-differential kernel | Fast analytical/DAE physics (Kienzle force & power, thermal balance, Taylor wear, theoretical $R_a$, KPI deltas)         |
| `L1-cosim`     | SSP 1.0 co-simulation (`FMI`)                | Coupled multi-step transient servo/thermal drift, progressive wear, cantilever deflection, swept-volume collision checks |
| `L2-continuum` | Continuum FEA / CFD / thermomechanical deck  | Synthesizes solver decks for peak von Mises residual stress, distortion, and melt-pool temperature fields                |
| `L3-surrogate` | Distilled linear or MLP surrogate weights    | Fast uncertainty-aware evaluation (`mean` + `std`) for rapid sweeps, optimization, and online control                    |

```bash
msx mfg validate
msx mfg simulate --fidelity L0-dae
msx mfg simulate --fidelity L1-cosim
msx mfg export-ssp --out ti64-bracket.ssd
```

---

## 5. Analysis & Shop-Floor Codegen

Run design-space exploration, stochastic quality analysis, surrogate distillation, formal safety proofs, and shop-floor artifact compilation directly from `msx mfg`:

- **Pareto Optimization (`msx mfg optimize`)**: Sweeps controllable process parameters (e.g., `spindleRpm`, `feedMmMin`) to compute the non-dominated Pareto front balancing cycle time, energy, and surface roughness $R_a$.
- **Monte Carlo UQ (`msx mfg uq`)**: Runs seeded stochastic trials (`--samples`, `--seed`) over uncertain inputs (such as laser power drift) to estimate process yield rate and feature capability indices ($C_p / C_{pk}$).
- **Surrogate Distillation (`msx mfg distill`)**: Samples a higher-fidelity adapter (`L0`/`L1`/`L2`) over a DOE grid and emits a fast `L3-surrogate` JSON model.
- **Formal Safety Verification (`msx mfg verify`)**: Checks power envelopes, thermal ceilings, residual stress limits, and GD&T tolerances across the entire plan.
- **Shop-Floor Compilation (`msx mfg compile`)**: Emits ready-to-deploy execution artifacts with `--compile-target gcode|plcopen|ros2|qif|aasx|all`:
  - `gcode` (`.nc` CNC/additive toolpath program)
  - `plcopen` (`.plcopen.xml` IEC 61131-3 PLCopen XML)
  - `ros2` (`.ros2.json` robot trajectory & cell motion plan)
  - `qif` (`.qif.xml` QIF 3.0 metrology inspection plan enriched with UQ stats)
  - `aasx` (`.aas.json` / `.aasx` Asset Administration Shell v3 package bundling all artifacts)

```bash
msx mfg optimize --fidelity L0-dae
msx mfg uq --samples 50 --seed 42
msx mfg distill --fidelity L1-cosim --out ./surrogate-l3.json
msx mfg verify --fidelity L0-dae
msx mfg compile --compile-target all --out ./dist/shopfloor
```

---

## 6. Live MTConnect / UNS Shadow Twin & Closed-Loop Calibration

ModelScript connects simulated process steps to shop-floor telemetry using canonical **ISA-95 Unified Namespace (UNS)** topics (`<enterprise>/<site>/<area>/<line>/<cell>/<nodeId>/<metric>`) and MTConnect stream adapters:

- `generateUnsTagBindings` maps UMP nodes to standardized UNS topics (`power_kw`, `temperature_k`, `spindle_rpm`, `cutting_force_n`, `tool_wear`, `melt_pool_depth_um`).
- `runShadowTwinSync` interpolates predicted telemetry against live machine samples, computes per-metric relative residuals, flags process/tool drift, and raises `warning` / `critical` interlock alarms.
- `msx mfg calibrate` re-identifies drifted material or tool parameters (such as `machinabilityIndex`, `wearMultiplier`, and `thermalDriftCoeff`) and writes a versioned overlay `modelscript.yaml`, optionally packaging a signed `.msx.zip` bundle and FDA 21 CFR Part 11 / AS9100 calibration audit dossier:

```bash
msx mfg calibrate \
  --out ./calibrated-overlay.yaml \
  --publish-overlay \
  --audit-out ./calibration-audit.json
```

---

## 7. MCP Tools for AI Manufacturing Agents

`@modelscript/mcp` exposes five deterministic manufacturing tools so AI assistants can discover, validate, simulate, optimize, and compile manufacturing plans without guessing physics:

| MCP Tool                | Purpose                                                                 | Key Inputs                                                                              |
| ----------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `mfg_search_catalog`    | Query reference catalog or live Hub (`/api/v1/packages`)                | `kind`, `query`, `trait`, `material`, `maxToleranceMm`, `target`, `qualified`, `apiUrl` |
| `mfg_validate_binding`  | Check trait compatibility, envelopes, and IOF SHACL shapes              | `ump`, `materials`, `tools`                                                             |
| `mfg_simulate_plan`     | Simulate a process plan (`WorkpieceState` + KPIs + optional SSP `.ssd`) | `plan`, `fidelity`, `verify`, `includeSsdXml`                                           |
| `mfg_optimize_and_uq`   | Run CNC Pareto optimization and/or seeded Monte Carlo UQ                | `mode` (`optimize`/`uq`/`both`), `fidelity`, `samples`, `seed`                          |
| `mfg_compile_artifacts` | Compile shop-floor artifacts and optionally calibrate drift overlay     | `targets`, `fidelity`, `driftScaleFactor`                                               |

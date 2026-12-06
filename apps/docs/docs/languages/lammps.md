---
title: "LAMMPS Molecular Dynamics Input & Data (.in, .lmp, .lammps)"
description: "@modelscript/lammps provides WASM GLR parsing, force-field and integrator timestep linting, linear-memory DAEBuilder thermodynamic observable lowering, and LSP services for LAMMPS molecular dynamics scripts."
---

# LAMMPS Molecular Dynamics Input & Data (`.in`, `.lmp`, `.lammps`)

`@modelscript/lammps` (`languages/lammps`) provides a native WebAssembly GLR grammar and parser (`parseLammps`), workspace symbol indexing, pre-flight integrator and force-field linting (`lintLammps`, codes `M9501`–`M9507`), direct `DAEBuilder` thermodynamic observable lowering (`lowerLammpsToDae`), and Language Server Protocol (LSP) services for **LAMMPS (Large-scale Atomic/Molecular Massively Parallel Simulator)** input scripts.

---

## Supported Extensions & Standards

| Extension | Format              | Description                                                                                            |
| :-------- | :------------------ | :----------------------------------------------------------------------------------------------------- |
| `.in`     | LAMMPS Input Script | Classical MD simulation command deck (`units`, `atom_style`, `pair_style`, `pair_coeff`, `fix`, `run`) |
| `.lmp`    | LAMMPS Script/Data  | LAMMPS input deck or atomic topology/coordinate data specification                                     |
| `.lammps` | LAMMPS Input Deck   | Standalone molecular dynamics script with thermostat/barostat fixes and thermodynamic outputs          |

---

## Key Capabilities

### 1. Force-Field, Integrator & Unit-Aware Stability Linting

- Parses LAMMPS commands (`units`, `atom_style`, `dimension`, `boundary`, `lattice`, `region`, `mass`, `velocity`, `pair_style`, `pair_coeff`, `fix`, `timestep`, `thermo`, `variable`, `compute`, `run`) with source ranges.
- Validates `pair_coeff` completeness, presence of an active time-integration fix (`fix nve`, `nvt`, `npt`), positive Lennard-Jones $\varepsilon, \sigma$ parameters, valid `units` styles (`lj`, `real`, `metal`, `si`, `cgs`, `electron`, `micro`, `nano`), and unit-aware timestep stability bounds.

### 2. Ensemble Thermodynamic & Relaxation ODE Lowering (`DAEBuilder`)

`lowerLammpsToDae` lowers thermodynamic ensemble observables—temperature $T$, pressure $P$, kinetic energy $E_{\text{kin}}$, potential energy $E_{\text{pot}}$, and total energy $E_{\text{total}}$—alongside thermostat/barostat relaxation equations into `@modelscript/runtime`'s `DAEBuilder` arena:

$$\tau_T \frac{dT}{dt} = T_{\text{target}} - T, \qquad E_{\text{total}} = E_{\text{kin}} + E_{\text{pot}}$$

For Lennard-Jones 12-6 systems, `@modelscript/exchange`'s `runLammpsLjStep` executes periodic minimum-image velocity-Verlet reference trajectories from the potential:

$$U_{\text{LJ}}(r) = 4 \varepsilon \left[ \left(\frac{\sigma}{r}\right)^{12} - \left(\frac{\sigma}{r}\right)^{6} \right], \qquad r < r_c$$

| Symbol                                             | Meaning                                                  | Units / Domain                                                 |
| :------------------------------------------------- | :------------------------------------------------------- | :------------------------------------------------------------- |
| $T, T_{\text{target}}$                             | Instantaneous and target thermostat temperatures         | Reduced ($T^*$) or $\text{K}$ ($> 0$)                          |
| $\tau_T$                                           | Thermostat relaxation damping time constant              | Time unit ($\text{ps}$, $\text{fs}$, or $\tau$, $> 0$)         |
| $E_{\text{kin}}, E_{\text{pot}}, E_{\text{total}}$ | Kinetic, potential, and total ensemble energies          | Energy unit ($\text{kcal/mol}$, $\text{eV}$, or $\varepsilon$) |
| $\varepsilon, \sigma, r_c$                         | Lennard-Jones well depth, collision diameter, and cutoff | Energy, length ($\text{\AA}$ or $\sigma$)                      |

---

## Pre-Flight Diagnostics

The LAMMPS linter detects missing `pair_coeff` declarations, missing time integrators before `run`, invalid unit styles, and excessive or non-positive timesteps:

<LintRules lang="lammps" />

---

## CLI Usage

```bash
# Validate LAMMPS force fields, integration fixes, and unit-aware timestep bounds
msx lint LennardJonesNvt.in

# Parse LAMMPS script commands into linear-memory CST
msx parse LennardJonesNvt.in

# Lower MD ensemble observables and relaxation ODEs to DAEBuilder
msx domain lammps to-dae LennardJonesNvt.in
```

---

## Programmatic TypeScript SDK

```typescript
import { lintLammps, lowerLammpsToDae, parseLammps } from "@modelscript/lammps";

const doc = parseLammps(scriptText, "LennardJonesNvt.in");
const diagnostics = lintLammps(doc);
const dae = lowerLammpsToDae(doc);
```

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="lammps" />

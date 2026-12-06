---
title: "GROMACS Biomolecular Dynamics Parameters & Topologies (.mdp, .top, .itp)"
description: "@modelscript/gromacs provides WASM GLR parsing, thermostat/barostat/timestep linting, direct DAEBuilder ensemble observable lowering, and LSP services for GROMACS MD parameter and topology files."
---

# GROMACS Biomolecular Dynamics Parameters & Topologies (`.mdp`, `.top`, `.itp`)

`@modelscript/gromacs` (`languages/gromacs`) provides a native WebAssembly GLR grammar and parser (`parseGromacs`), workspace symbol indexing, pre-flight molecular dynamics stability and coupling linting (`lintGromacs`, codes `M9601`–`M9608`), direct `DAEBuilder` thermodynamic observable lowering (`lowerGromacsToDae`), and Language Server Protocol (LSP) services for **GROMACS** simulation parameter (`.mdp`) and topology (`.top`, `.itp`) files.

---

## Supported Extensions & Standards

| Extension | Format             | Description                                                                                           |
| :-------- | :----------------- | :---------------------------------------------------------------------------------------------------- |
| `.mdp`    | Molecular Dynamics | Run parameters configuring `integrator`, `dt`, `nsteps`, `tcoupl`, `pcoupl`, and `coulombtype`        |
| `.top`    | System Topology    | Molecular system topology defining `[ moleculetype ]`, `[ atoms ]`, `[ system ]`, and `[ molecules ]` |
| `.itp`    | Include Topology   | Reusable force-field, ligand, or macromolecule parameter include topology file                        |

---

## Key Capabilities

### 1. Pre-Flight MD Integrator, Thermostat & Barostat Validation

- Parses `.mdp` key-value directives and `.top`/`.itp` bracketed sections with source ranges.
- Enforces timestep positivity (`dt > 0`) and stability bounds (`dt <= 0.004 ps` warning threshold), positive `nsteps`, complete thermostat parameters (`ref_t`, `tau_t`, `tc-grps` count parity), complete barostat parameters (`ref_p`, `tau_p`, `compressibility`), recognized electrostatic methods (`PME`, `Cut-off`, `Reaction-Field`, `Ewald`), and `[ system ]` presence.

### 2. Ensemble Observable & Bath Relaxation Lowering (`DAEBuilder`)

`lowerGromacsToDae` lowers MD ensemble observables ($T$, $P$, $E_{\text{kin}}$, $E_{\text{pot}}$, $E_{\text{total}}$) and weak-coupling thermostat/barostat relaxation dynamics into `@modelscript/runtime`'s structurally square `DAEBuilder`:

$$\tau_T \frac{dT}{dt} = T_{\text{ref}} - T, \qquad \tau_P \frac{dP}{dt} = P_{\text{ref}} - P, \qquad E_{\text{total}} = E_{\text{kin}} + E_{\text{pot}}$$

| Symbol                                             | Meaning                                                       | Units / Domain         |
| :------------------------------------------------- | :------------------------------------------------------------ | :--------------------- |
| $T, T_{\text{ref}}$                                | Instantaneous and target bath temperatures (`ref_t`)          | $\text{K}$ ($> 0$)     |
| $P, P_{\text{ref}}$                                | Instantaneous and target barostat pressures (`ref_p`)         | $\text{bar}$           |
| $\tau_T, \tau_P$                                   | Thermostat and barostat coupling constants (`tau_t`, `tau_p`) | $\text{ps}$ ($> 0$)    |
| $E_{\text{kin}}, E_{\text{pot}}, E_{\text{total}}$ | Kinetic, potential, and total system energies                 | $\text{kJ}/\text{mol}$ |

---

## Pre-Flight Diagnostics

The GROMACS linter validates timestep stability, step counts, thermostat/barostat group parity, electrostatics, and topology structure:

<LintRules lang="gromacs" />

---

## CLI Usage

```bash
# Validate GROMACS .mdp timestep stability, thermostat, and barostat coupling
msx lint NptProduction.mdp

# Parse GROMACS .mdp or .top files into linear-memory CST
msx parse NptProduction.mdp

# Lower GROMACS ensemble observables and bath relaxation ODEs to DAEBuilder
msx domain gromacs to-dae NptProduction.mdp
```

---

## Programmatic TypeScript SDK

```typescript
import { lintGromacs, lowerGromacsToDae, parseGromacs } from "@modelscript/gromacs";

const doc = parseGromacs(mdpText, "NptProduction.mdp");
const diagnostics = lintGromacs(doc);
const dae = lowerGromacsToDae(doc);
```

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="gromacs" />

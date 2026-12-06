---
title: "PDBx / mmCIF Macromolecular Crystallography (.cif, .mmcif)"
description: "@modelscript/mmcif provides WASM GLR parsing, loop table and coordinate integrity linting, direct DAEBuilder center-of-mass and radius of gyration lowering, and LSP services for PDBx/mmCIF."
---

# PDBx / mmCIF Macromolecular Crystallography (`.cif`, `.mmcif`)

`@modelscript/mmcif` (`languages/mmcif`) provides a native WebAssembly GLR grammar and parser (`parseMmcif`), workspace symbol indexing, structural and crystallographic loop integrity linting (`lintMmcif`, codes `M9701`–`M9707`), direct `DAEBuilder` structural observable lowering (`lowerMmcifToDae`), and Language Server Protocol (LSP) services for **PDBx/mmCIF (Macromolecular Crystallographic Information File)** 3D biomolecular structures.

---

## Supported Extensions & Standards

| Extension | Format       | Description                                                                                                |
| :-------- | :----------- | :--------------------------------------------------------------------------------------------------------- |
| `.mmcif`  | PDBx / mmCIF | Macromolecular Crystallographic Information File (`data_`, `loop_`, `_entity`, `_chem_comp`, `_atom_site`) |
| `.cif`    | mmCIF / CIF  | STAR-formatted structural dictionary file containing macromolecular coordinates and polymer metadata       |

---

## Key Capabilities

### 1. STAR / `loop_` Table & Macromolecular Category Parsing

- Parses `data_<id>` block headers, scalar data items (`_entry.id`, `_refine.ls_d_res_high`), and relational `loop_` tables (`_entity`, `_chem_comp`, `_struct_asym`, `_atom_site`) into linear-memory CST nodes with source ranges.
- Cross-validates relational foreign keys across `_atom_site.label_entity_id` ($\to$ `_entity`), `_atom_site.label_asym_id` ($\to$ `_struct_asym`), and `_atom_site.label_comp_id` ($\to$ `_chem_comp`), and flags `loop_` column count mismatches.

### 2. Center-of-Mass, Radius of Gyration & Strain Lowering (`DAEBuilder`)

`lowerMmcifToDae` computes and lowers mass-weighted center-of-mass ($\mathbf{R}_{\text{cm}}$), radius of gyration ($R_g$), and structural relaxation strain observables directly into `@modelscript/runtime`'s structurally square `DAEBuilder`:

$$\mathbf{R}_{\text{cm}} = \frac{\sum_{k=1}^N m_k \mathbf{r}_k}{\sum_{k=1}^N m_k}, \qquad R_g = \sqrt{\frac{\sum_{k=1}^N m_k \|\mathbf{r}_k - \mathbf{R}_{\text{cm}}\|^2}{\sum_{k=1}^N m_k}}$$

| Symbol                   | Meaning                                                             | Units / Domain                             |
| :----------------------- | :------------------------------------------------------------------ | :----------------------------------------- |
| $N$                      | Total number of parsed `_atom_site` atoms                           | Integer ($> 0$)                            |
| $m_k, \mathbf{r}_k$      | Atomic mass and Cartesian coordinates `(Cartn_x, Cartn_y, Cartn_z)` | $\text{Da}$, $\text{\AA}$ ($\mathbb{R}^3$) |
| $\mathbf{R}_{\text{cm}}$ | Mass-weighted macromolecular center of mass                         | $\text{\AA}$ ($\mathbb{R}^3$)              |
| $R_g$                    | Radius of gyration measuring fold compactness                       | $\text{\AA}$ ($\ge 0$)                     |

### 3. Integration with PDB & Structural Biology

- Complements [`@modelscript/pdb`](./pdb.md) for Gaussian Network Model (GNM) normal-mode dynamics, Ramachandran $(\phi, \psi)$ geometry, and 3D OpenSCAD ribbon synthesis.

---

## Pre-Flight Diagnostics

The mmCIF analyzer validates `data_` block headers, numeric Cartesian coordinates, entity/chain/residue foreign-key references, and `loop_` column parity:

<LintRules lang="mmcif" />

---

## CLI Usage

```bash
# Validate mmCIF loop tables, Cartesian coordinates, and entity/chain references
msx lint AlanineDipeptide.mmcif

# Parse PDBx/mmCIF categories using the native WASM GLR parser
msx parse AlanineDipeptide.mmcif

# Lower macromolecular COM and radius of gyration observables to DAEBuilder
msx domain mmcif to-dae AlanineDipeptide.mmcif
```

---

## Programmatic TypeScript SDK

```typescript
import { lintMmcif, lowerMmcifToDae, parseMmcif } from "@modelscript/mmcif";

const doc = parseMmcif(mmcifText, "AlanineDipeptide.mmcif");
const diagnostics = lintMmcif(doc);
const dae = lowerMmcifToDae(doc);
```

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="mmcif" />

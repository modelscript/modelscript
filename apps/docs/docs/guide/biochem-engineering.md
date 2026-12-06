---
title: Bio & Chemical Engineering
description: "Polyglot biochemical, systems biology, pharmacometrics, and chemical process engineering — solvers, COMBINE/PEtab/CAPE-OPEN/DEXPI/ISA-88 exchange, 21 CFR Part 11 dossiers, and the Bioprocess Digital Twin."
---

# Bio & Chemical Engineering

ModelScript unifies **systems biology, synthetic biology, pharmacometrics (QSP/PK/PD), chemical process thermodynamics, reaction kinetics, and plant automation** on a single linear-memory compiler, solver, and ontology stack. Models authored in domain formats compile into `DAEBuilder` systems, couple with Modelica plant physics, execute on deterministic TypeScript and WebGPU kernels, and export signed compliance dossiers.

---

## 1. Supported Bio & Chemical Languages

ModelScript ships native WASM GLR parsers, semantic linters, and `DAEBuilder` / Modelica / SBML projections across life sciences, pharmacometrics, molecular chemistry, and process engineering:

### Systems Biology, Synthetic Biology & Pharmacometrics

| Language                    | Package / Page                                                              | Extensions                           | Primary Capabilities                                                                                                                        |
| :-------------------------- | :-------------------------------------------------------------------------- | :----------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------ |
| **SBML**                    | [`/languages/sbml`](/languages/sbml)                                        | `.sbml`, `.xml`                      | SBML Level 2 & 3 Core/FBC parsing, chemical formula/charge conservation, RK4 ODEs, `DAEBuilder` lowering, and Modelica 3.x projection       |
| **Antimony**                | [`/languages/antimony`](/languages/antimony)                                | `.ant`                               | Modular text reactions, compartments, events, submodel imports, and SBML/Modelica compilation                                               |
| **BioNetGen (BNGL)**        | [`/languages/bngl`](/languages/bngl)                                        | `.bngl`                              | Rule-based multiprotein signaling, site-specific network expansion, observables, and ODE/Modelica lowering                                  |
| **Kappa**                   | [`/languages/kappa`](/languages/kappa)                                      | `.ka`                                | Site-graph rule-based biochemical signaling, bond-index linting, and mass-action ODE `DAEBuilder` lowering                                  |
| **COBRA / Escher**          | [`/languages/cobra`](/languages/cobra)                                      | `.cobra.json`, `.escher.json`        | Genome-scale metabolic reconstructions, flux-bound linting, and stoichiometric ODE `DAEBuilder` lowering                                    |
| **SBOL3**                   | [`/languages/sbol`](/languages/sbol)                                        | `.sbol`                              | Synthetic biology genetic circuits, Hill-function regulatory kinetics, and SBOL Visual 3 SVG synthesis                                      |
| **SED-ML**                  | [`/languages/sedml`](/languages/sedml)                                      | `.sedml`                             | COMBINE reproducible simulation experiment protocols, uniform time-course tasks, and parameter scans                                        |
| **NMTRAN (NONMEM)**         | [`/languages/nmtran`](/languages/nmtran)                                    | `.ctl`                               | Clinical PK/PD compartmental dosing, `$PK`/`$DES`/`$ERROR` blocks, and population exposure models                                           |
| **MLXTRAN (Monolix)**       | [`/languages/mlxtran`](/languages/mlxtran)                                  | `.mlxtran`                           | Longitudinal PK/PD compartmental models, covariates, and structural parameter blocks                                                        |
| **PharmML**                 | [`/languages/pharmml`](/languages/pharmml)                                  | `.pharmml`, `.xml`                   | DDMoRe PharmML `VariabilityModel`, `ParameterModel`, `StructuralModel`, and `TrialDesign` parsing, linting, and `DAEBuilder` PK/PD lowering |
| **CellML**                  | [`/languages/cellml`](/languages/cellml)                                    | `.cellml`                            | Cellular electrophysiology and Physiome ODE component networks                                                                              |
| **PhysiCell / MultiCellDS** | [`/languages/physicell`](/languages/physicell)                              | `.physicell.xml`, `.multicellds.xml` | Multicellular agent-based tissue microenvironments, substrate diffusion/decay, and cell population `DAEBuilder` lowering                    |
| **PDB / mmCIF**             | [`/languages/pdb`](/languages/pdb) & [`/languages/mmcif`](/languages/mmcif) | `.pdb`, `.cif`, `.mmcif`             | 3D protein coordinates, Ramachandran geometry, `loop_` integrity linting, $R_g$, and Gaussian Network Model (GNM) dynamics                  |
| **GenBank / FASTA**         | [`/languages/genbank`](/languages/genbank)                                  | `.gb`, `.fasta`                      | Annotated nucleotide sequences, open reading frames (ORFs), and restriction maps                                                            |
| **Autoprotocol**            | [`/languages/autoprotocol`](/languages/autoprotocol)                        | `.ap.json`, `.autoprotocol.json`     | Automated liquid-handling and thermocycling protocols, container volume/thermal ODE lowering, and safety lints                              |
| **Allotrope ASM**           | [`/languages/allotrope`](/languages/allotrope)                              | `.asm.json`, `.allotrope.json`       | Analytical chemistry and chromatography ASM JSON validation, unit checks, and Gaussian peak channel `DAEBuilder` lowering                   |

### Chemical Process, Kinetics, Cheminformatics & Plant Topology

| Language / Format            | Package / Page                               | Extensions                     | Primary Capabilities                                                                                                                                                   |
| :--------------------------- | :------------------------------------------- | :----------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Aspen Plus / HYSYS**       | [`/languages/aspen`](/languages/aspen)       | `.bkp`, `.inp`                 | Chemical process flowsheets, unit-operation blocks, thermodynamic property packages, and CAPE-OPEN / FMU linking                                                       |
| **gPROMS / PML**             | [`/languages/gproms`](/languages/gproms)     | `.gproms`                      | Equation-oriented dynamic process models, distributed PDEs, and CAPE-OPEN `ForeignObject` / FMU linking                                                                |
| **Cantera**                  | [`/languages/cantera`](/languages/cantera)   | `.yaml`                        | Gas-phase reaction mechanisms, NASA-7 thermochemistry, and constant-TP/UV/HP reactor kinetics                                                                          |
| **SMILES / reaction SMILES** | [`/languages/smiles`](/languages/smiles)     | `.smi`, `.rxn`                 | Molecular graph parsing, Morgan fingerprints, Tanimoto similarity, Joback group-contribution estimation, and reaction atom balancing                                   |
| **InChI / SMARTS / SMIRKS**  | [`/languages/inchi`](/languages/inchi)       | `.inchi`, `.smarts`, `.smirks` | IUPAC layered InChI parsing, SMARTS substructure queries, reaction SMIRKS atom/charge balance, and elemental `DAEBuilder` lowering                                     |
| **MDL Molfile / SDF**        | [`/languages/molfile`](/languages/molfile)   | `.mol`, `.sdf`                 | V2000/V3000 molecular connection tables, conformer libraries, and screening assays                                                                                     |
| **JCAMP-DX**                 | [`/languages/jcamp-dx`](/languages/jcamp-dx) | `.jdx`, `.dx`                  | Analytical IR/NMR/UV-Vis spectroscopy XY datasets, absorbance/transmittance conversion, and peak annotation                                                            |
| **PHREEQC**                  | [`/languages/phreeqc`](/languages/phreeqc)   | `.pqi`                         | Aqueous geochemistry, ionic speciation, and mineral saturation indices                                                                                                 |
| **IWA ASM**                  | [`/languages/asm`](/languages/asm)           | `.asm`                         | Activated Sludge Models (`ASM1`, `ASM2d`, `ASM3`, `ADM1`) for biochemical wastewater treatment                                                                         |
| **DEXPI / Proteus XML**      | [`/languages/dexpi`](/languages/dexpi)       | `.dexpi`, `.pid.xml`           | P&ID plant equipment, nozzles, piping segments, and instrumentation parsing, linting (`M8901`–`M8908`), `DAEBuilder` flow/pressure lowering, and ISA-5.1 SVG rendering |
| **ISA-88 BatchML**           | [`/languages/batchml`](/languages/batchml)   | `.batchml`, `.b2mml.xml`       | B2MML `MasterRecipe` WASM GLR parsing, procedural/equipment lints (`M8951`–`M8958`), `DAEBuilder` state-machine lowering, and `validateBatchRecipe`                    |
| **DWSIM**                    | [`/languages/dwsim`](/languages/dwsim)       | `.dwxmz`, `.dwsim.xml`         | Sequential-modular flowsheet parsing, `solvePTFlash`-backed flowsheet solving, `DAEBuilder` mass/energy lowering, and bidirectional DEXPI P&ID ↔ DWSIM conversion      |
| **ThermoML**                 | [`/languages/thermoml`](/languages/thermoml) | `.thermoml`, `.tml.xml`        | IUPAC experimental thermophysical data parsing, mole-fraction/T-P linting (`M9651`–`M9658`), and observable `DAEBuilder` lowering                                      |
| **LAMMPS**                   | [`/languages/lammps`](/languages/lammps)     | `.in`, `.lmp`, `.lammps`       | MD input/data parsing, integrator/timestep lints (`lintLammps`), `DAEBuilder` thermodynamic observable lowering, and Lennard-Jones velocity-Verlet trajectories        |
| **GROMACS**                  | [`/languages/gromacs`](/languages/gromacs)   | `.mdp`, `.top`, `.itp`         | Biomolecular MD parameter/topology parsing, thermostat/barostat/timestep linting, and ensemble observable `DAEBuilder` lowering                                        |

---

## 2. Computational Bio & Chemical Solvers (`@modelscript/simulate`)

`@modelscript/simulate` implements deterministic thermodynamic, stoichiometric, kinetic, metabolic, and pharmacometric solvers with zero external runtime dependencies.

### Thermodynamics & Multiphase Equilibrium (`solvers/chem/`)

- **`solveCubicEos`**: Solves Peng-Robinson (`"PR"`) and Soave-Redlich-Kwong (`"SRK"`) cubic equations of state with quadratic van der Waals mixing rules, exact Viète/Cardano roots ($Z > B$), phase fugacity coefficients ($\phi_L$, $\phi_V$), and departure enthalpies ($H - H^{\text{ig}}$).
- **`solvePcSaftEos`**: Implements the Gross-Sadowski Perturbed-Chain Statistical Associating Fluid Theory (PC-SAFT) equation of state across hard-chain, dispersion, and optional 2B association contributions for associating and polymer/solvent mixtures.
- **Multiphase Flash Family**:
  - `solvePTFlash`: Isothermal Rachford-Rice vapor-liquid equilibrium flash supporting `"PR"`, `"SRK"`, `"NRTL"`, `"Wilson"`, `"UNIQUAC"`, `"UNIFAC"`, and `"ideal"` models (plus `antoineVaporPressure` and `estimateJobackProperties` for missing critical/heat-capacity data).
  - `solvePHFlash` & `solvePSFlash`: Isobaric-isenthalpic (PH) and isobaric-isentropic (PS) flashes using bracketed outer temperature iteration around `solvePTFlash`.
  - `solveUVFlash`: Isochoric-isoenergetic (UV) multiphase flash solving $U(T,P) = U_{\text{target}}$ and $V(T,P) = V_{\text{target}}$ via damped Newton in $(T, \ln P)$ with a monotone nested Brent fallback.
  - `solveVLLEFlash`: Three-phase Vapor-Liquid-Liquid Equilibrium (VLLE) flash combining Michelsen Tangent Plane Distance (TPD) liquid-phase splitting stability checks with convex dual Rachford-Rice iteration.
- **`computeIapwsIf97Water`**: Evaluates IAPWS-IF97 industrial water and steam properties (density, specific enthalpy, specific entropy, saturation pressure) across Region 1 (compressed liquid), Region 2 (superheated vapor), and Region 4 (saturation line) for $T \in [273.15, 1073.15]\,\text{K}$ and $P \in (0, 100]\,\text{MPa}$.

### Stoichiometry, Conservation & Mechanism Reduction (`solvers/chem/`)

- **`verifyNetworkBalances`**: Parses nested chemical formulas and ionic charges (`parseChemicalFormula`, e.g., `C6H11O9P-2`, `Fe2(SO4)3`, `SO4^2-`) and checks reaction-by-reaction elemental and charge conservation across an entire reaction network.
- **`analyzeStoichiometry` & `solvePbeMoments`**: Computes stoichiometric matrix rank, conserved moieties (left nullspace), and steady-state flux modes (right nullspace), alongside Method of Moments ($m_0 \dots m_3$) RK4 integration for Population Balance Equations (`solvePbeMoments`).
- **`reduceMechanismDrgep`**: Executes Directed Relation Graph with Error Propagation (DRGEP) skeletal mechanism reduction from target species across thermochemical sample states, returning retained species, retained reactions, and interaction coefficients (paired with `computeSparseKineticsJacobian` for analytical COO/CSR mass-action Jacobians).

### Systems Biology, Metabolic Engineering & QSP/PK/PD (`solvers/bio/`)

- **`runDynamicFba`**: Couples linear-programming metabolic optimization (`solveFluxBalanceAnalysis`) with fed-batch bioreactor ODEs tracking working liquid volume $V(t)$, biomass $X(t)$, Michaelis-Menten substrate uptake, and product accumulation.
- **`solveParsimoniousFba` (pFBA)**: Two-stage metabolic optimization maximizing growth objective $\mathbf{c}^\top \mathbf{v}$ and then minimizing total enzyme/flux burden ($\ell_1 / \ell_2$ flux norm) subject to $\mathbf{S}\mathbf{v} = \mathbf{0}$.
- **`solveMoma` (MOMA)**: Solves Minimization of Metabolic Adjustment ($\min_{\mathbf{v}} \|\mathbf{v} - \mathbf{v}_{\text{wt}}\|_2^2$) via box-constrained QP to predict mutant flux redistribution immediately after reaction knockouts.
- **`solveOptKnock`**: Combinatorial bilevel strain design searching reaction knockout sets that maximize a target biochemical product flux while the inner cell maximizes biomass growth.
- **`evaluatePetabLikelihood` & `fitNlmePopulation`**:
  - `evaluatePetabLikelihood` computes multi-condition PEtab negative log-likelihood (`nll`), $\chi^2$, and standardized residuals across `"normal"`, `"logNormal"`, and `"log10Normal"` noise models (paired with `computeIdentifiability` and `computeProfileLikelihood` for FIM/SVD and Raue profile-likelihood practical identifiability).
  - `fitNlmePopulation` fits Nonlinear Mixed-Effects (NLME) population PK/PD models via Empirical Bayes MAP estimation with EM covariance updates for fixed effects $\boldsymbol{\theta}$, inter-individual covariance $\boldsymbol{\Omega}$, and residual variance $\sigma^2$.
- **WebGPU Batched Ensembles**: `packages/simulate/src/gpu/shaders/biochem-batched.wgsl.ts` provides WGSL compute kernels (`BIOCHEM_BATCHED_SSA_WGSL` tau-leaping SSA and `BIOCHEM_BATCHED_VP_PK_WGSL` 2-compartment + $E_{\max}$ virtual-patient RK4 sweeps) dispatched via `runBatchedBioChemCompute` with deterministic CPU fallback, alongside `runBatchedVirtualPopulation` for P5/P50/P95 and responder-rate statistics.

---

## 3. Standards Exchange, Ontologies & Compliance

### `@modelscript/exchange` Bio & Process Codecs

`packages/exchange/src/biochem/` provides unified parsing, validation, and archive packaging across process and systems-biology standards:

| Standard                 | Module                             | Key Functions & Capabilities                                                                                                                                                      |
| :----------------------- | :--------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **COMBINE `.omex`**      | `combine-omex.ts`                  | `parseOmexManifestXml`, `createOmexBundle`, `packOmexArchive`, `unpackOmexArchive`, `validateOmexBundle` (manifest + entry URI checks)                                            |
| **PEtab**                | `petab.ts`                         | `parsePetabProblem`, `parsePetabTsv`, `serializePetabTsv`, `validatePetabProblem` (`parameters`, `conditions`, `observables`, `measurements`, YAML)                               |
| **CAPE-OPEN**            | `cape-open.ts`                     | `CAPE_OPEN_CATEGORY_IDS`, `createCapeOpenPropertyPackageAdapter`, `exportCapeOpenMetadataXml` (PMC v1.1/v1.2 thermo & unit-operation contracts, paired with Aspen/gPROMS linkers) |
| **DEXPI / Proteus XML**  | `dexpi-s88.ts`                     | `parseDexpiPid`, `exportDexpiPid`, `dexpiToDwsimFlowsheet`, `dwsimToDexpiPlant`                                                                                                   |
| **ISA-88 BatchML**       | `dexpi-s88.ts`                     | `parseBatchMlRecipe`, `validateBatchRecipe` (reachability, transitions, equipment class checks)                                                                                   |
| **ThermoML / Atomistic** | `thermoml-cheminf.ts`, `lammps.ts` | `parseThermoMl`, `parseReactionSmiles`, `parseMdlRxn`, `parseInChI`, `checkReactionAtomBalance`, GROMACS/VASP/Quantum ESPRESSO/LAMMPS parsers & validators                        |

### Semantic Auditing (`@modelscript/ontology`)

`getBioChemOntologyPack()` aligns **BFO / IOF Core** with **ChEBI** (`CHEBI.Metabolite`, `CHEBI.has_chemical_formula`), **SBO** (`SBO.MetabolicReaction`, `SBO.has_reactant`, `SBO.has_product`, `SBO.has_flux_bound`), **OntoCAPE** (`ONTOCAPE.Bioreactor`, `ONTOCAPE.HeatExchanger`, `ONTOCAPE.MaterialStream`, `ONTOCAPE.has_recipe_reference`), and **QUDT** (`QUDT_BIOCHEM`), enabling OWL 2 consistency checking and SHACL shape validation across SBML, DEXPI, and BatchML artifacts.

### Enterprise Edition FDA 21 CFR Part 11 Dossier (`@modelscript/ee`)

For regulated biopharma and GxP submissions, `ee/src/compliance/gxp-biopharma-dossier.ts` provides **`buildGxpBioPharmaDossier`** and **`verifyGxpBioPharmaDossier`**:

- Unpacks and validates the COMBINE `.omex` archive (`validateOmexBundle`), optional PEtab tables (`validatePetabProblem`), and optional ISA-88 BatchML recipe (`validateBatchRecipe`).
- Computes SHA-256 digests over every embedded artifact file, manifest, and simulation provenance record (solver, version, tolerances, seed, parameters, and output trajectories).
- Attaches **FDA 21 CFR Part 11 (§ 11.50 / § 11.70)** electronic signature metadata (`signer`, `signerId`, `role`, `meaning`, `signedAtUtc`, `organization`) and signs the canonical dossier digest with an **Ed25519** private key for offline verification.

```ts
import { buildGxpBioPharmaDossier, verifyGxpBioPharmaDossier } from "@modelscript/ee";

const dossier = buildGxpBioPharmaDossier(
  {
    studyOrBatchId: "BATCH-2026-042",
    organization: "BioProcess Operations",
    omex: omexBundle,
    batchMlXml,
    simulationProvenance: {
      modelId: "FedBatchBioreactor",
      solver: "CVODE",
      startTime: 0,
      stopTime: 12,
      tolerance: 1e-6,
    },
    part11Signature: {
      signer: "Lead Bioprocess Engineer",
      role: "Principal Scientist",
      meaning: "approval",
    },
  },
  ed25519PrivateKeyPem,
);

const verification = verifyGxpBioPharmaDossier(dossier, ed25519PublicKeyPem);
```

---

## 4. Toolchain & Workbench Surfaces

Every bio and chemical engine is accessible across CLI, REST API, MCP, VS Code IDE, and browser surfaces:

### CLI (`msx biochem`)

See [`/cli/overview`](/cli/overview) and [`/cli/commands`](/cli/commands) for global CLI conventions. `msx biochem` exposes eight actions:

```bash
# 1. Verify elemental/charge balance & stoichiometric rank/nullspace
msx biochem balance network.json --json

# 2. Solve isothermal PT flash (PR, SRK, NRTL, Wilson, or ideal)
msx biochem flash mixture.json --model PR --temperature 350 --pressure 200000

# 3. Estimate Tc, Pc, Tb, omega, and Cp coefficients from SMILES
msx biochem props "CCO" --json

# 4. Run fed-batch dynamic Flux Balance Analysis (dFBA)
msx biochem dfba dfba-config.json --t-end 12 --dt 0.25

# 5. Validate a COMBINE .omex manifest or archive
msx biochem omex packages/examples/bioprocess-digital-twin/manifest.xml

# 6. Validate a PEtab parameter estimation problem
msx biochem petab ./petab-study --yaml problem.yaml

# 7. Parse DEXPI P&ID XML and render an ISA-5.1 SVG
msx biochem dexpi packages/examples/bioprocess-digital-twin/plant.dexpi.xml --svg ./plant-pid.svg --theme dark

# 8. Parse and validate an ISA-88 BatchML Master Recipe
msx biochem batch packages/examples/bioprocess-digital-twin/recipe.batchml.xml
```

### REST API (`/api/v1/biochem/*`)

`apps/api/src/routes/biochem.ts` mounts stateless authenticated JSON endpoints under `/api/v1/biochem`:

| Endpoint                              | Purpose                                                                                                                        |
| :------------------------------------ | :----------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/v1/biochem/balance`        | Elemental/charge network verification (`verifyNetworkBalances`) and stoichiometric rank/nullspace (`analyzeStoichiometry`)     |
| `POST /api/v1/biochem/flash`          | `PT`, `PH`, `PS`, and 3-phase `VLLE` flash calculations across `PR`, `SRK`, `NRTL`, `Wilson`, `ideal`, `UNIQUAC`, and `UNIFAC` |
| `POST /api/v1/biochem/properties`     | Joback group-contribution estimation (`estimateJobackProperties`) from SMILES or functional group counts                       |
| `POST /api/v1/biochem/dfba`           | Fed-batch dynamic Flux Balance Analysis (`runDynamicFba`)                                                                      |
| `POST /api/v1/biochem/validate/omex`  | COMBINE `.omex` manifest XML and bundle validation                                                                             |
| `POST /api/v1/biochem/validate/petab` | PEtab YAML + TSV problem validation                                                                                            |
| `POST /api/v1/biochem/diagram/dexpi`  | Headless ISA-5.1 DEXPI P&ID SVG synthesis (`buildDexpiPidDiagram`)                                                             |
| `POST /api/v1/biochem/diagram/flux`   | Escher-style metabolic flux pathway SVG synthesis (`buildMetabolicFluxDiagram`)                                                |
| `POST /api/v1/biochem/diagram/sbol`   | SBOL Visual 3 genetic circuit (`buildSbolVisualDiagram`) and SBGN-PD (`buildSbgnProcessDiagram`) SVG synthesis                 |

### MCP Tools (`@modelscript/mcp`)

`packages/mcp/src/biochem-tools.ts` registers six deterministic tools for AI coding assistants (see [`/reference/mcp-and-ide`](/reference/mcp-and-ide)):

- `biochem_check_balance` — atom/charge conservation and stoichiometric nullspace analysis
- `biochem_pt_flash` — isothermal Rachford-Rice PT flash (`PR`, `SRK`, `NRTL`, `Wilson`, `ideal`)
- `biochem_estimate_properties` — Joback $T_b$, $T_c$, $P_c$, $\omega$, and ideal-gas $C_p$ estimation
- `biochem_run_dfba` — fed-batch dFBA bioreactor simulation
- `biochem_validate_omex_petab` — COMBINE `.omex` and PEtab problem validation
- `biochem_parse_dexpi_batch` — DEXPI P&ID parsing and ISA-88 BatchML recipe validation

### IDE BioChem Studio & Web `/biochem`

- **VS Code / IDE BioChem Studio (`packages/ide/src/biochem-studio-panel.ts`)**: Interactive four-mode `BioChemStudioPanel` (`modelscript.biochemStudio`) rendering **DEXPI P&ID** (ISA-5.1 with thermodynamic stream overlays), **SBOL / SBGN** (genetic constructs & process descriptions), **Metabolic Flux** (Escher-style reversible FBA/dFBA flux maps), and **JCAMP Spectrum** (absorbance/transmittance XY spectroscopy with peak markers), alongside the **Stoichiometry & Pathways** (`BiochemInspector`) workbench tab for SBML, Antimony, Cantera, BNGL, and SMILES compound tables.
- **Web Workbench (`/biochem`)**: `apps/web/src/pages/BioChemStudioPage.tsx` provides a browser workbench wired to `/api/v1/biochem/*` with seven interactive tabs: **Reaction Balance**, **PT/PH/PS/VLLE Flash**, **SMILES Joback Properties**, **Fed-Batch dFBA**, **DEXPI P&ID SVG**, **SBOL / Metabolic Flux**, and **OMEX & PEtab**.

---

## 5. End-to-End Walkthrough: Bioprocess Digital Twin

The reference workspace at `packages/examples/bioprocess-digital-twin/` ties cellular metabolism, stirred-tank bioreactor physics, plant P&ID topology, ISA-88 batch automation, semantic ontologies, and SVG visualization into one verified digital thread:

| Artifact             | Standard                  | Role in Digital Twin                                                                                                                                                                                        |
| :------------------- | :------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `metabolism.sbml`    | SBML Level 3 v1 + FBC v2  | Central carbon metabolism (`CentralCarbonMetabolism`, 18 species, 11 reactions covering glycolysis, fermentation, respiration, ATP maintenance, and biomass assembly)                                       |
| `bioreactor.mo`      | Modelica                  | Continuous-time `FedBatchBioreactor` tracking volume `V`, biomass `X`, glucose `S`, product `P`, dissolved oxygen `DO`, temperature `T`, exponential feed `F`, and PI cooling control (`TIC-201` / `E-201`) |
| `plant.dexpi.xml`    | DEXPI / Proteus XML 4.0.1 | Plant P&ID defining Seed Fermenter `V-101`, Production Bioreactor `R-201`, Jacket Heat Exchanger `E-201`, Harvest Pump `P-201`, piping segments (`SYS-BIO-200`), and `TIC-201` / `AIC-201` loops            |
| `recipe.batchml.xml` | ISA-88 / B2MML BatchML    | Master Recipe `REC-BIOPROCESS-DT-001` sequencing `Sterilize` → `Inoculate` → `Fed-Batch Growth` → `Harvest` across four `EquipmentRequirement` bindings                                                     |
| `manifest.xml`       | COMBINE OMEX Manifest     | Archive manifest indexing `metabolism.sbml` (`master="true"`), `bioreactor.mo`, `plant.dexpi.xml`, and `recipe.batchml.xml`                                                                                 |

### Pipeline Stages Exercised by `verify-digital-twin.test.ts`

1. **Standards Exchange & Packaging**: Parses `plant.dexpi.xml` (`parseDexpiPid`), validates `recipe.batchml.xml` (`parseBatchMlRecipe` + `validateBatchRecipe`), and packages/validates the in-memory `.omex` archive (`parseOmexManifestXml` → `createOmexBundle` → `validateOmexBundle`).
2. **Conservation & Dynamic FBA**: Extracts FBC formulas and charges from `metabolism.sbml`, verifies atom/charge balance across all 10 chemical reactions with `verifyNetworkBalances`, and runs a 4-hour fed-batch simulation with `runDynamicFba` coupling glucose uptake and ethanol production to liquid volume expansion ($100\,\text{L} \to 110\,\text{L}$).
3. **Ontology Consistency & SHACL Audit**: Loads `getBfoIofCoreAxioms()` and `getBioChemOntologyPack()` into `TableauReasoner`, projects SBML species (`CHEBI.Metabolite`), reactions (`SBO.MetabolicReaction`), DEXPI equipment/streams (`ONTOCAPE.Bioreactor`, `ONTOCAPE.HeatExchanger`, `ONTOCAPE.MaterialStream`), and BatchML recipe references, and confirms zero OWL 2 inconsistencies and zero SHACL violations.
4. **Headless Diagram Synthesis**: Generates both an ISA-5.1 P&ID SVG (`buildDexpiPidDiagram`) from `plant.dexpi.xml` and an Escher-style metabolic flux pathway SVG (`buildMetabolicFluxDiagram`) from `metabolism.sbml`.

Run the complete end-to-end verification suite from the repository root:

```bash
timeout 60 npx tsx --test packages/examples/bioprocess-digital-twin/verify-digital-twin.test.ts
```

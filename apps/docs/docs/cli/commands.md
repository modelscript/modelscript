---
title: CLI Commands Reference
description: "Complete command, subcommand, and flag reference for the modelscript (msx) CLI across compilation, simulation, verification, digital thread, and {{metrics.languages}} documented engineering formats."
---

# CLI Commands Reference

This reference documents the core and domain-specific commands, subcommands, and flags registered in `@modelscript/cli` (`apps/cli/src/main.ts` and `apps/cli/src/commands/`). All **{{metrics.cliCommands}} registered commands** across **{{metrics.languages}} documented engineering formats** ({{metrics.tierBreakdown}}) can be invoked via `modelscript` or its shorthand alias `msx`, and any command can be accelerated with the global `--daemon` flag.

---

## Compilation, Simulation & Optimization

### `compile` / `flatten`

Compiles and flattens a hierarchical Modelica class into a canonical Differential-Algebraic Equation (DAE) representation in linear WebAssembly memory (`DAEBuilder`). `flatten` is an exact alias for `compile`.

<CliCommand name="compile" />

```bash
# Flatten a model using the hybrid WASM kernel with timing breakdowns
msx flatten Modelica.Electrical.Analog.Examples.ChuaCircuit -L ./libraries --timing
```

---

### `instantiate`

Instantiates a Modelica class via the Salsa `QueryEngine` and prints the resolved component hierarchy, inherited modifications, and bindings prior to DAE index reduction.

<CliCommand name="instantiate" />

---

### `simulate`

Compiles a model, performs Block Lower Triangular (BLT) Pantelides index reduction and tearing, and executes a numerical time-domain or steady-state simulation locally or on a remote Slurm HPC cluster.

<CliCommand name="simulate" />

```bash
# Run a stiff DAE simulation using the 4th-order Rosenbrock solver and sparse symbolic Jacobians
msx simulate RLC_Circuit circuit.mo --stop-time 10.0 --solver rodas4p --engine arena --jacobian sparse --format csv > trajectory.csv

# Dispatch a heavy multi-domain simulation to the Cloud HPC cluster
msx simulate ThermalGrid plant.mo --cloud --profile high-cpu --stop-time 3600 --output-dir ./runs/thermal
```

---

### `optimize`

Formulates and solves a nonlinear Dynamic Optimization / Optimal Control Problem (OCP) over a flattened DAE using direct collocation and sequential quadratic programming (SQP).

<CliCommand name="optimize" />

```bash
msx optimize EV_BatteryPack vehicle.mo \
  --objective energyLoss \
  --controls currentCommand \
  --control-bounds "currentCommand:-200:200" \
  --stop-time 600 \
  --num-intervals 100 \
  --format json > optimal_profile.json
```

---

### `bifurcation`

Traces steady-state equilibrium curves and detects saddle-node (fold) and Hopf bifurcations using Pseudo-Arclength Continuation (PALC).

<CliCommand name="bifurcation" />

---

### `frac`

Executes the hydraulic fracturing digital twin simulator (`@modelscript/simulate`), solving coupled PKN/KGD fracture geometry, Carter leak-off, proppant slurry transport, and Nolte-Smith pressure diagnostics.

<CliCommand name="frac" />

---

### `grad`

Computes forward, adjoint, or central finite-difference parameter sensitivities ($\nabla_{\mathbf{p}} J$) of scalar objective metrics with respect to model parameters.

<CliCommand name="grad" />

---

### `surrogate`

Executes a Design of Experiments (DoE) campaign over a physics model, trains a Reduced-Order Model (ROM) surrogate, attaches convex-hull/bounding-box extrapolation guardrails, and exports standalone C, ONNX, or Modelica `.mo` blocks.

<CliCommand name="surrogate" />

```bash
msx surrogate HeatExchanger thermal.mo \
  --inputs "massFlow,inletTemp" \
  --input-bounds "massFlow:0.1:5.0,inletTemp:280:380" \
  --outputs "outletTemp,pressureDrop" \
  --strategy sobol \
  --num-samples 128 \
  --architecture mlp \
  --format all \
  --out-file build/hx_rom
```

---

### `mc`

Runs high-throughput Monte Carlo uncertainty propagation across stochastic parameter distributions using worker threads and the linear-memory WASM evaluator.

<CliCommand name="mc" />

```bash
msx mc RLC_Filter filter.mo \
  --params "R:gaussian:100:5,C:uniform:1e-6:1.2e-6" \
  --runs 5000 \
  --lhs \
  --threads 8 \
  --seed 42 \
  --output mc_summary.json
```

---

### `csg`

Extracts Constructive Solid Geometry (CSG) primitives and kinematic frame transformations from a Modelica class, writes `build/csg/execution_graph.json`, and invokes the OpenCASCADE (`@modelscript/cad`) worker to generate 3D CAD meshes.

<CliCommand name="csg" />

---

## Linting, Formatting, Diffing & Compiler Inspection

### `lint`

Executes the static analysis pipeline (WASM GLR parse validation, CST lint rules, Salsa semantic queries, unit checking, and control-flow analysis) across one or more files or directories.

<CliCommand name="lint" />

```bash
# Lint an entire polyglot workspace and emit JSON for CI processing
msx lint ./models ./requirements --format json
```

---

### `parse`

Parses a file using its registered native WebAssembly GLR parser (`parser.wasm`) and prints the concrete syntax tree (CST), node byte offsets, or parse errors.

<CliCommand name="parse" />

---

### `format`

Formats source files canonically using the grammar's CST-preserving pretty-printer while preserving comments and annotations.

<CliCommand name="format" />

---

### `unparse`

Parses a source file into linear CST memory and unparses it back into text to verify lossless round-trip grammar rules.

<CliCommand name="unparse" />

---

### `diff`

Computes a structural CST/AST and semantic DAE comparison between two files (`oldFile` and `newFile`), identifying added/removed components, modified parameter bindings, and altered equations regardless of whitespace formatting.

<CliCommand name="diff" />

---

### `merge`

Performs a 3-way semantic CST/AST merge across a common base revision and two modified branches, detecting conflicting parameter bindings or rewired acausal connections.

<CliCommand name="merge" />

---

### `pr-diff`

Generates visual schematic/architectural diffs (highlighting added components in green, modified in amber, and deleted in red) and PR review summaries between two Git revisions.

<CliCommand name="pr-diff" />

---

### `i18n`

Extracts translatable descriptions, documentation strings, and identifier aliases from models (`extract`), compiles translation catalogs (`compile`), or translates a model into a target locale (`translate`).

<CliCommand name="i18n" />

---

## Formal Verification, Safety & Test Synthesis

### `verify`

Unified formal verification and simulation validation for SysML v2 and Modelica: decision tables, assume-guarantee contracts, state machines, and optional flowpipe reachability. Results can be emitted as terminal output or as JSON, CTRF, JUnit, SARIF, HTML, or DHF reports for CI/CD and compliance workflows.

<CliCommand name="verify" />

```bash
# Verify a controller and emit a GitHub Code Scanning SARIF report
msx verify BrakingController brake.mo --format sarif --report results.sarif
```

---

### `falsify`

Performs optimization-guided falsification of Signal Temporal Logic (STL) safety properties ($\square_{[a,b]} \phi$, $\lozenge_{[a,b]} \phi$, $\phi_1 \mathcal{U}_{[a,b]} \phi_2$) by searching disturbance and parameter spaces to minimize quantitative robustness $\rho(\phi, \mathbf{x}, t) < 0$.

<CliCommand name="falsify" />

---

### `export-formal`

Translates SysML v2 models into external formal verification formats: SMT-LIB2, nuXmv, and OCRA contract specifications.

<CliCommand name="export-formal" />

```bash
# Export a SysML v2 controller to a nuXmv model
msx export-formal acc.sysml --format nuxmv -o acc.smv
```

---

### `verify-decisions`

Evaluates Architectural Decision Records (ADRs) and SysML v2 trade-study constraints against flattened simulation parameters and formal bounds.

<CliCommand name="verify-decisions" />

---

### `decompose`

Performs structural subsystem partitioning and Assume-Guarantee ($A/G$) contract decomposition across large system models, checking whether top-level system guarantees follow compositionally from subsystem contracts ($\bigwedge_i (A_i \Rightarrow G_i) \vdash G_{\text{sys}}$).

<CliCommand name="decompose" />

---

### `generate-tests`

Synthesizes deterministic test vectors and stimulus harnesses from model guard conditions and assertions to achieve Modified Condition/Decision Coverage (MC/DC) and boundary-value coverage.

<CliCommand name="generate-tests" />

---

### `dossier`

Generates cryptographically hashed regulatory compliance dossiers across power systems and municipal water standards (`NERC PRC-024`, `NERC PRC-029`, `IEEE 2800-2022`, `ENTSO-E RfG`, `IEEE 1547-2018`, `IEEE 519`, and `AWWA M36`).

<CliCommand name="dossier" />

---

### `gatekeeper`

Executes automated CI/CD compliance gatekeeper pipelines across power grid, water, and multi-physics workspaces, emitting SARIF 2.1.0, Markdown PR comments, and HTML summaries.

<CliCommand name="gatekeeper" />

---

### `ci`

Headless polyglot CI/CD verification gates (`msx ci gate`), SHA-256 verification dossier inspection/verification (`msx ci verify-dossier`), SARIF 2.1.0 / JUnit XML reporting, and offline air-gap asset bundling (`msx ci airgap-bundle`).

```bash
msx ci <action> [paths..]
msx ci verify-dossier <dossier.json> [--public-key <pem>] [--print-html <out.html>] [--json]
```

| Action           | Description                                                                                                                                                                      |
| :--------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gate`           | Discover supported polyglot files across `paths` (default `.`), run compiler/lint checks, evaluate gate policies, and emit reports.                                              |
| `verify-dossier` | Verify the integrity hash (and optional Ed25519 signature via `--public-key`) of a `<dossier.json>` report, optionally rendering a self-contained HTML summary (`--print-html`). |
| `airgap-bundle`  | Package `--source <dir>` or built-in `--preset stdlib-core` assets into `--out <dir>` with a SHA-256 `bundle-manifest.json` manifest.                                            |

| Option              | Type      | Default               | Description                                                                                                                        |
| :------------------ | :-------- | :-------------------- | :--------------------------------------------------------------------------------------------------------------------------------- |
| `--config`          | `string`  | `modelscript.ci.json` | Path to CI gate JSON configuration file (`paths`, `strict`, `failOnWarning`, `maxErrors`, `maxWarnings`, `exclude`, `safetyGate`). |
| `--preset`          | `string`  | —                     | Preset profile: gate domain (`power-grid`, `mbse`, `pcb`, `pipeline`, `aerospace`, `medical`) or `airgap-bundle` (`stdlib-core`).  |
| `--sarif`           | `string`  | —                     | Write SARIF 2.1.0 diagnostic report to path.                                                                                       |
| `--junit`           | `string`  | —                     | Write JUnit XML test report to path.                                                                                               |
| `--dossier`         | `string`  | —                     | Write SHA-256 hashed verification dossier JSON to path.                                                                            |
| `--public-key`      | `string`  | —                     | Path to PEM-encoded public key used by `verify-dossier` to validate dossier signatures.                                            |
| `--print-html`      | `string`  | —                     | Write a self-contained HTML summary report of a verified dossier to path (`verify-dossier`).                                       |
| `--strict`          | `boolean` | —                     | Enforce strict gate checks (treat warnings as failures).                                                                           |
| `--fail-on-warning` | `boolean` | —                     | Exit non-zero if any warning diagnostics are emitted.                                                                              |
| `--json`            | `boolean` | `false`               | Emit machine-readable JSON output (`CiDossier`, dossier verification result, or `AirgapBundleManifest`) to stdout.                 |
| `--source`          | `string`  | —                     | Source directory for `airgap-bundle` (optional when `--preset stdlib-core` is set).                                                |
| `--out`             | `string`  | —                     | Output directory for `airgap-bundle`.                                                                                              |

**Domain Gate Presets (`--preset` for `msx ci gate`)**:

| Preset       | Domain                               | Languages                                              | Compliance Standards                                          | Strict  |
| :----------- | :----------------------------------- | :----------------------------------------------------- | :------------------------------------------------------------ | :------ |
| `power-grid` | Power Grid & EMT Compliance          | `psse`, `pscad`, `opendss`                             | `NERC-MOD-032`, `NERC-PRC-024`, `IEEE-2800-2022`, `FERC-CEII` | `true`  |
| `mbse`       | MBSE & Systems Engineering           | `modelica`, `sysml2`, `magicdraw`, `reqif`, `ssp`      | `OMG-SysML-v2`, `OMG-ReqIF-1.2`, `ISO-80000`                  | `false` |
| `pcb`        | PCB, Analog SPICE & Hardware         | `kicad`, `spice`, `atopile`                            | `IPC-2581`, `ERC/DRC`                                         | `false` |
| `pipeline`   | Pipeline & Flow Assurance            | `olga`, `lps`                                          | `ASME-B31.4`, `ASME-B31.8`, `NACE-MR0175`                     | `true`  |
| `aerospace`  | Aerospace, Autonomy & Digital Thread | `simulink`, `opendrive`, `openscenario`, `step`, `qif` | `DO-178C`, `IEEE-2846-RSS`, `ISO-23952-QIF`                   | `true`  |
| `medical`    | Medical Devices, Radiotherapy & QSP  | `dicom-rt`, `three-mf`, `sbml`                         | `FDA-21-CFR-Part-11`, `QUANTEC`                               | `true`  |

**Air-Gap Bundle Preset (`--preset stdlib-core` for `msx ci airgap-bundle`)**: packages `packages/pdk-sky130/assets`, `packages/pdk-gf180mcu/assets`, `packages/pdk-ihp-sg13g2/assets`, `languages/sysml2`, and `languages/modelica` into `<out>/bundle-manifest.json`.

**Exit Codes**:

| Code | Meaning                                                                                                                                                                                                                                                                                                                           |
| :--- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | Pass (`gate` succeeded with zero blocking diagnostics/policy violations, `verify-dossier` confirmed the dossier is valid, or `airgap-bundle` succeeded).                                                                                                                                                                          |
| `1`  | Lint / diagnostic failure (compiler/lint errors present, or warnings when `--strict` / `--fail-on-warning` is enabled).                                                                                                                                                                                                           |
| `2`  | Safety / gate policy failure (`safetyGate` violation such as `disallowEmptyWorkspace`, `requiredLanguages`, `requireZeroErrors`, `requireAllDomainsPass`, `maxErrors`/`maxWarnings` exceeded, or `M7xxx`/`S7xxx`/`X7xxx`/`SAFETY`/`formal-proof-defect`/`safety-*` diagnostics), or tampered/invalid dossier in `verify-dossier`. |
| `3`  | Usage, configuration, missing input path, unknown preset/action, or `airgap-bundle` runtime error.                                                                                                                                                                                                                                |

```bash
# Run a power-grid CI gate emitting SARIF, JUnit XML, and a SHA-256 dossier
msx ci gate ./substation-models --preset power-grid --sarif out/results.sarif --junit out/junit.xml --dossier out/dossier.json

# Verify a dossier's SHA-256 integrity and signature, emitting HTML and JSON summaries
msx ci verify-dossier out/dossier.json --public-key keys/ci-pub.pem --print-html out/dossier.html --json

# Package built-in stdlib & PDK assets for an air-gapped enterprise appliance
msx ci airgap-bundle --preset stdlib-core --out ./offline-bundle
```

---

## Polyglot Digital Thread, Co-Simulation & Standards Interop

### `render`

Renders headless, publication-grade SVG diagrams for Modelica component icons/schematics, SysML v2 architectural views, and PSCAD Single-Line Diagrams (SLDs) using `@modelscript/diagram`.

<CliCommand name="render" />

```bash
# Render a SysML v2 Internal Block Diagram in blueprint theme
msx render SpacecraftPower spacecraft.sysml --view IBD --theme blueprint -o docs/ibd.svg
```

---

### `fmu`

Exports a Modelica class as a Functional Mock-up Unit (`.fmu` ZIP archive) compliant with **FMI 2.0** and/or **FMI 3.0** for Model Exchange (`me`) and Co-Simulation (`cs`), or imports/inspects an existing `.fmu` via `msx fmu import <file.fmu>`. `export-fmu` is an alias for `fmu`.

<CliCommand name="fmu" />

```bash
# Export an FMI 3.0 Co-Simulation FMU with embedded C sources and WebAssembly binary
msx fmu DC_Motor motor.mo --fmi-version 3 --type cs --wasm --output build/DC_Motor.fmu
```

---

### `import-fmu`

Unpacks an external FMI 2.0 or FMI 3.0 `.fmu` archive, parses its `modelDescription.xml`, and generates a strongly typed Modelica wrapper `block` (and optional SSP system binding) so the FMU can be connected and simulated inside ModelScript. `fmu-import` is an alias for `import-fmu`.

<CliCommand name="import-fmu" />

---

### `cosim`

Manages distributed FMI/SSP Co-Simulation master orchestration sessions, participant FMUs, recorded trajectory histories, and adaptive communication step-size optimization against the ModelScript Hub / Co-Simulation service.

<CliCommand name="cosim" :show-actions="false" />

| Subcommand     | Arguments     | Description                                                                                                         |
| :------------- | :------------ | :------------------------------------------------------------------------------------------------------------------ |
| `status`       | —             | Display health and active worker metrics of the Co-Simulation master orchestrator.                                  |
| `sessions`     | —             | List active and completed distributed Co-Simulation sessions.                                                       |
| `participants` | `<sessionId>` | List connected FMU/simulator participants, port couplings, and current simulation time $t$ in a session.            |
| `fmus`         | —             | List registered FMU artifacts available in the Co-Simulation repository.                                            |
| `upload`       | `<path.fmu>`  | Upload a local `.fmu` archive to the Co-Simulation registry.                                                        |
| `replay`       | `<sessionId>` | Deterministically replay a recorded Co-Simulation session from its saved input/coupling log.                        |
| `history`      | `<sessionId>` | Fetch step-by-step coupling residuals, rollbacks, and trajectory history for a session.                             |
| `optimize`     | `<sessionId>` | Run post-mortem Richardson extrapolation analysis on a session to recommend optimal communication step sizes $H_i$. |

---

### `pscad`

Provides full lifecycle tooling for Manitoba Hydro **PSCAD** electromagnetic transient (EMT) workspaces (`.pscx` cases and `.pswx` workspaces), including domain-specific electrical linting, Single-Line Diagram (SLD) generation, EMT simulation, **IEEE Std 2800-2022** grid interconnection verification, and conversion to Modelica/SSP.

<CliCommand name="pscad" :show-actions="false" />

| Action            | Description                                                                                                                                                                                                      |
| :---------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lint`            | Validate `.pscx`/`.pswx` schematics against electrical EMT rules (`M6001`–`M6011`, including floating nodes, transformer winding ratios, CSMF unconnected inputs, and traveling-wave line $\Delta t$ underflow). |
| `diagram`         | Render a publication-quality SVG Single-Line Diagram (SLD) from a `.pscx` project.                                                                                                                               |
| `diff`            | Compute a topological and parameter diff between two `.pscx` revisions.                                                                                                                                          |
| `sim`             | Execute a fixed-step nodal admittance ($\mathbf{G}\mathbf{v}(t) = \mathbf{i}_{\text{hist}}(t - \Delta t)$) EMT simulation.                                                                                       |
| `verify-ieee2800` | Run automated **IEEE Std 2800-2022** Inverter-Based Resource (IBR) compliance checks (Low/High Voltage Ride-Through LVRT/HVRT, frequency ride-through, and reactive current injection step response).            |
| `export-modelica` | Translate a `.pscx` schematic into an equivalent Modelica `.mo` model using `Modelica.Electrical`.                                                                                                               |
| `export-ssp`      | Package a `.pswx` multi-project workspace into an SSP 1.0 `.ssp` architecture container.                                                                                                                         |

```bash
# Verify IEEE 2800-2022 LVRT/HVRT compliance on a solar plant PSCAD case
msx pscad verify-ieee2800 SolarPlant_250MW.pscx --tstop 3.0 --step 20us -o ieee2800_report.json
```

---

### `polyglot`

Queries the unified multi-language `WorkspaceIndex`, verifies cross-domain traceability links (`@satisfies`, `@verifies`, `@allocates`), inspects digital threads, and monitors operational digital twin drift across all {{metrics.languages}} documented engineering formats.

<CliCommand name="polyglot" :show-actions="false" />

| Subcommand          | Description                                                                                                                                                                                 |
| :------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `project [dir]`     | Summarize all indexed languages, files, symbols, and cross-language bindings in a workspace.                                                                                                |
| `verify [dir]`      | Verify cross-language dimensional consistency, port types, requirement satisfaction, and digital thread integrity.                                                                          |
| `thread <symbol>`   | Trace the upstream/downstream polyglot digital thread for a symbol (from OWL2 ontology $\to$ SysML v2 requirement $\to$ Modelica equation $\to$ STEP CAD geometry $\to$ ReqIF/DHF dossier). |
| `query <expr>`      | Execute a cross-language symbol or FLWOR query against the unified `WorkspaceIndex`.                                                                                                        |
| `check-twins [dir]` | Compare live telemetry streams or CSV logs against nominal model predictions to detect parameter drift and anomalies.                                                                       |
| `index [dir]`       | Build and serialize the workspace-wide polyglot symbol and dependency index (`polyglot-index.json`).                                                                                        |

---

### `align`

Executes the Triple Graph Grammar (TGG) and Critical Pair Analysis (CPA) bidirectional synchronization engine across paired architectural, physical, and geometric models.

<CliCommand name="align" />

---

### `sysml`

Provides dedicated interoperability workflows between **OMG SysML v2** (`.sysml`) and **Modelica** (`.mo`) models.

<CliCommand name="sysml" :show-actions="false" />

| Subcommand                    | Description                                                                                                                      |
| :---------------------------- | :------------------------------------------------------------------------------------------------------------------------------- |
| `export <file.mo>`            | Project a Modelica class hierarchy into a SysML v2 `.sysml` `part def` / `port def` / `connection` architecture model.           |
| `import <file.sysml>`         | Synthesize executable Modelica `.mo` skeleton classes, connectors, and `connect()` equations from a SysML v2 file.               |
| `check <files...>`            | Validate SysML v2 $\leftrightarrow$ Modelica port compatibility, KerML quantity units, and `@satisfies` requirement constraints. |
| `info <file.sysml>`           | Print package metrics (part definitions, ports, state machines, requirements, and constraint blocks).                            |
| `sync <file.sysml> <file.mo>` | Synchronize structural changes and parameter values bi-directionally between `.sysml` and `.mo` files.                           |

---

### `oslc`

Exposes workspace models and requirements as **OASIS OSLC 3.0** Linked Data resources (Requirements Management `oslc_rm` and Architecture Management `oslc_am`) with **TRS 3.0** (Tracked Resource Set) changelog feeds for IBM DOORS Next, Polarion, and Jira integration.

<CliCommand name="oslc" :show-actions="false" />

| Subcommand      | Description                                                                                                    |
| :-------------- | :------------------------------------------------------------------------------------------------------------- |
| `export [path]` | Serialize workspace symbols, requirements, and traceability links as static OSLC 3.0 RDF documents.            |
| `serve [path]`  | Start an HTTP OSLC 3.0 Service Provider catalog, delegated UI preview server, and TRS 3.0 change log endpoint. |

---

### `reqif`

Imports and exports **OMG ReqIF 1.2** (Requirements Interchange Format `.reqif` XML and `.reqifz` archives), translating specification hierarchies and attributes directly to and from SysML v2 `requirement def` blocks.

<CliCommand name="reqif" />

---

### `ddp`

Inspects, packs, and converts **ISO/PAS 81346** Digital Data Packages (`.ddp`) and **IDTA Asset Administration Shell (AAS v3.0)** packages (`.aasx`) for industrial digital twin handover.

<CliCommand name="ddp" :show-actions="false" />

| Subcommand           | Description                                                                                                                                          |
| :------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inspect <file.ddp>` | Validate and list reference designations (`=`, `+`, `-` aspect trees), models, and documents inside a `.ddp` archive.                                |
| `pack <dir>`         | Bundle a workspace directory into a signed ISO/PAS 81346 `.ddp` archive.                                                                             |
| `to-aasx <file.ddp>` | Convert a `.ddp` package or workspace manifest into an IDTA AAS v3.0 `.aasx` Digital Twin package with TechnicalData and SimulationModels submodels. |

---

### `dhf`

Generates, inspects, and cryptographically audits **Design History File (DHF)** compliance dossiers structured for **FDA 21 CFR Part 820.30**, **ISO 13485**, **ISO 26262**, and **DO-178C** regulatory submissions.

<CliCommand name="dhf" :show-actions="false" />

| Subcommand      | Description                                                                                                                                         |
| :-------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------- |
| `export [path]` | Compile requirements traceability matrices (RTM), formal verification proofs, simulation summaries, and SHA-256 artifact hashes into a DHF dossier. |
| `status [path]` | Report requirement verification coverage, unverified hazards, and suspect links across the workspace.                                               |
| `audit [file]`  | Verify the cryptographic SHA-256 hash chain and Ed25519 signatures of an exported DHF bundle.                                                       |

---

### `simulink`

Inspects, lints, compiles into linear DAEs, and projects MATLAB Simulink control block diagrams (`.slx` zip packages and `.mdl` structured text).

<CliCommand name="simulink" :show-actions="false" />

| Action        | Description                                                                                                        |
| :------------ | :----------------------------------------------------------------------------------------------------------------- |
| `inspect`     | Dump subsystem block tree, parameters, solver settings, and line routing.                                          |
| `lint`        | Run pre-flight static analysis (algebraic loops `M7202`, unconnected ports `M7201`, divide-by-zero risks `M7209`). |
| `to-modelica` | Translate block diagram into standard acausal `Modelica.Blocks` models.                                            |
| `to-dae`      | Lower continuous states and transfer functions directly into the WebAssembly DAE arena.                            |

```bash
msx simulink inspect CruiseControl.slx
msx simulink lint EngineGovernor.mdl
msx simulink to-modelica Suspension.slx --out=Suspension.mo
```

---

### `autosar`

Inspects, lints, projects, and simulates AUTOSAR Classic and Adaptive (`.arxml`) software component architectures and Virtual Run-Time Environment (RTE) runnables.

<CliCommand name="autosar" :show-actions="false" />

| Action         | Description                                                                                                                           |
| :------------- | :------------------------------------------------------------------------------------------------------------------------------------ |
| `inspect`      | Inspect software component types, port prototypes, runnables, timing events, and network PDUs.                                        |
| `lint`         | Detect unconnected R-ports (`M7401`), interface mismatches (`M7402`), WCET budget overflows (`M7405`), and PDU bit overlap (`M7406`). |
| `to-modelica`  | Generate Modelica standard interface blocks for SIL plant co-simulation.                                                              |
| `to-sysml`     | Project software architecture into OMG SysML v2 `part def` hierarchies.                                                               |
| `to-dae`       | Lower software states and calibrated parameters into ModelScript linear-memory DAE arena.                                             |
| `simulate-rte` | Execute the discrete event Virtual RTE scheduler and route signals across assembly connectors.                                        |

```bash
msx autosar inspect Powertrain.arxml
msx autosar lint BrakeController.arxml
msx autosar to-sysml Steering.arxml --out=Steering.sysml
msx autosar simulate-rte PowertrainSystem.arxml --duration=0.5 --step=0.01 --out=rte_trace.json
```

---

### `olga`

Provides complete command-line tooling for OLGA-compatible transient multiphase flow models (`.opi`, `.key`, `.genkey`, `.tab`, `.tpl`, `.ppl`), including drift-flux hydrodynamic simulation, severe slugging analysis, PVT flash, autonomous history matching, and flow assurance verification.

<CliCommand name="olga" :show-actions="false" />

| Action        | Description                                                                                                                               |
| :------------ | :---------------------------------------------------------------------------------------------------------------------------------------- |
| `inspect`     | Dump flowpath pipe discretization, valve configurations, sources, and boundary conditions.                                                |
| `lint`        | Run pre-flight flow assurance checks (`M7001`–`M7013`: CFL violations, severe slugging, pig stuck hazards, wax/asphaltene precipitation). |
| `simulate`    | Execute transient 1D drift-flux simulation with Lagrangian slug tracking and scraper pig dynamics.                                        |
| `verify`      | Check formal regulatory limits (MAOP, hydrate subcooling margin, slug surge volume, erosion limits).                                      |
| `diagram`     | Render SVG schematics, seabed bathymetry elevation profiles, PVT envelopes, or slug statistics.                                           |
| `tune`        | Run automated history matching against field measurement CSV telemetry.                                                                   |
| `flash`       | Compute Peng-Robinson (PR) or Soave-Redlich-Kwong (SRK) thermodynamic vapor-liquid equilibrium (VLE) flash.                               |
| `network`     | Solve coupled gathering network transients across multiple branches and subsea manifolds.                                                 |
| `cosim`       | Run multi-rate SSP co-simulation coupling flowlines with topside process facilities.                                                      |
| `to-dae`      | Lower flowline equations into ModelScript DAE arena.                                                                                      |
| `to-modelica` | Translate pipe and boundary networks into `Modelica.Fluid` models.                                                                        |

```bash
msx olga simulate subsea_tieback.opi --duration=3600 --out=traj.csv
msx olga lint deepwater_riser.genkey
msx olga diagram tieback.opi --view=profile --out=profile.svg
msx olga flash --comp="C1:0.75,C2:0.10,C3:0.08,nC4:0.04,C7:0.03" --p=50 --t=295.15 --envelope
```

---

### `simpack`

Tooling for SIMPACK-compatible multibody dynamics (`.spck` XML and `.sim` ASCII decks), including Grübler mobility analysis, 3D kinematic joint evaluation, Berg elastomeric bushings, and Craig-Bampton flexible body lowering.

<CliCommand name="simpack" :show-actions="false" />

| Action        | Description                                                                                      |
| :------------ | :----------------------------------------------------------------------------------------------- |
| `lint`        | Check for dangling marker references, kinematic loops, and parameter inconsistencies.            |
| `mobility`    | Calculate mechanism spatial degrees of freedom ($M = 6n - \sum c_i$) and detect overconstraints. |
| `to-modelica` | Project the mechanism into standard `Modelica.Mechanics.MultiBody` components.                   |
| `simulate`    | Lower the multibody model to a DAE and integrate it in time.                                     |
| `to-fmu`      | Package the multibody assembly as an FMI 2.0 Co-Simulation FMU.                                  |
| `report`      | Generate a homologation-style report for the model.                                              |

```bash
msx simpack lint DoubleWishbone.spck
msx simpack mobility Suspension.spck
msx simpack to-modelica Mechanism.sim --out=Mechanism.mo
```

---

### `gensys`

Tooling for **GENSYS** railway vehicle dynamics (`.calc`, `.geom`, `.track`), including FASTSIM wheel-rail contact mechanics, Polach non-linear creep, ERRI B176 track irregularities, Sperling ride comfort, and **EN 14363 / UIC 518** running safety homologation.

<CliCommand name="gensys" :show-actions="false" />

| Action        | Description                                                                                                                       |
| :------------ | :-------------------------------------------------------------------------------------------------------------------------------- |
| `lint`        | Validate vehicle inertial and geometric parameters against railway engineering rules.                                             |
| `to-modelica` | Project the vehicle model into Modelica.                                                                                          |
| `verify`      | Evaluate EN 14363 derailment quotient ($Y/Q \le 0.80$) and Prud'homme lateral limit from `--y-force`, `--q-force`, `--axle-load`. |
| `simulate`    | Lower the vehicle model to a DAE and integrate it in time.                                                                        |
| `to-fmu`      | Package the vehicle model as an FMI Co-Simulation FMU.                                                                            |
| `report`      | Write an EN 14363 homologation report (`--format html \| sarif \| junit \| ctrf`).                                                |

```bash
msx gensys lint ManchesterBenchmark.calc
msx gensys verify --y-force 40 --q-force 80 --axle-load 160
msx gensys report ManchesterBenchmark.calc --format html --out homologation.html
```

---

### `spice`

Analog circuit simulation and netlist analysis for **SPICE** (`.cir`, `.sp`, `.net`, `.lib`), including DC operating point, transient, and AC analyses (AC sweep parameters come from the netlist `.AC` directive), and ECAD graph generation.

<CliCommand name="spice" />

```bash
msx spice simulate LowPassFilter.cir --analysis op
msx spice simulate PowerSupply.cir --analysis tran --tstep 1e-6 --tstop 0.02 --out transient.csv
msx spice simulate AudioAmplifier.sp --analysis ac --format csv --out bode.csv
```

---

### `adams`

Tooling for **Adams-compatible** mechanism datasets (`.adm`) and command files (`.cmd`), including 3D Euler/Cardan kinematics, Grübler spatial mobility analysis, and cross-domain SIMPACK / Modelica projections.

<CliCommand name="adams" :show-actions="false" />

| Action        | Description                                                                                           |
| :------------ | :---------------------------------------------------------------------------------------------------- |
| `lint`        | Check the dataset for dangling references and parameter inconsistencies.                              |
| `mobility`    | Calculate mechanism degrees of freedom and detect overconstraints.                                    |
| `to-modelica` | Project the mechanism into `Modelica.Mechanics.MultiBody` components.                                 |
| `to-simpack`  | Convert the Adams dataset into SIMPACK `.spck` XML.                                                   |
| `simulate`    | Lower to a DAE (Baumgarte or algebraic stabilization via `--stabilization`) and integrate it in time. |

```bash
msx adams mobility FourBarLinkage.adm
msx adams lint LandingGear.adm
msx adams to-simpack RobotArm.adm --out=RobotArm.spck
```

---

### `urdf`

Robotics compiler tooling for **ROS URDF** (`.urdf`) and **Xacro** (`.xacro`) descriptions, featuring Featherstone recursive dynamics (ABA forward dynamics, RNEA inverse dynamics), joint limit verification, and 3D CAD projections.

<CliCommand name="urdf" :show-actions="false" />

| Action        | Description                                                                                          |
| :------------ | :--------------------------------------------------------------------------------------------------- |
| `lint`        | Validate kinematic tree acyclicity (`M7504`), joint limits (`M7508`), and inertia tensors (`M7506`). |
| `rnea`        | Evaluate inverse dynamics (RNEA) at test joint coordinates.                                          |
| `to-modelica` | Generate a `Modelica.Mechanics.MultiBody` robotic system.                                            |
| `to-simpack`  | Project the robot description into SIMPACK `.spck` XML.                                              |
| `to-adams`    | Project the robot description into an Adams-compatible `.adm` dataset.                               |
| `to-dae`      | Lower kinematic state equations directly into the `DAEBuilder` arena.                                |

```bash
msx urdf rnea KukaIiwa14.urdf
msx urdf lint Manipulator.xacro
msx urdf to-modelica PandaArm.urdf --out=PandaArm.mo
```

---

### `easy5`

Tooling for **EASY5-compatible** dynamic models (`.ez5`, `.ezm`, `.ezd`), including linear state-space analysis, User General (UG) Fortran routines, tabular map interpolation, and Modelica/SSP projections.

<CliCommand name="easy5" :show-actions="false" />

| Action        | Description                                                           |
| :------------ | :-------------------------------------------------------------------- |
| `inspect`     | Dump component blocks, connection topology, and parameter tables.     |
| `lint`        | Check for dangling connections, missing table files, and rate limits. |
| `to-modelica` | Project continuous block diagram to Modelica 3.x.                     |
| `to-ssp`      | Package model as an FMI SystemStructure.ssd container.                |
| `to-dae`      | Lower continuous and discrete equations into `DAEBuilder` arena.      |

---

### `gtsuite`

Tooling for **GT-SUITE-compatible** powertrain and engine models (`.gtm`, `.gtd`), including crank-slider kinematics, Wiebe combustion, Woschni heat transfer, Zeldovich NOx emissions, and DAE lowering.

<CliCommand name="gtsuite" :show-actions="false" />

| Action        | Description                                                                                      |
| :------------ | :----------------------------------------------------------------------------------------------- |
| `inspect`     | Inspect engine cylinders, intake/exhaust manifolds, valves, and turbochargers.                   |
| `lint`        | Detect compressor surge (`M9002`), invalid compression ratio (`M9005`), and acoustic CFL limits. |
| `simulate`    | Execute in-WASM Mean-Value Engine Model (MVEM) transient simulation.                             |
| `to-modelica` | Project 1D powertrain architecture to Modelica standard blocks.                                  |
| `to-dae`      | Lower engine thermodynamics and flow dynamics into `DAEBuilder` arena.                           |

---

### `sima`

Tooling for **SIMA-compatible** marine systems (`.inp`, `.sima`, `.sys`, `.hyd`), including Cummins equation 6-DOF floater dynamics, catenary mooring solvers, and DNV-OS-E301 station-keeping verification.

<CliCommand name="sima" :show-actions="false" />

| Action        | Description                                                                                  |
| :------------ | :------------------------------------------------------------------------------------------- |
| `inspect`     | Inspect marine vessels, mooring lines, catenary segments, and environmental loads.           |
| `lint`        | Check negative metacentric height (`M7001`), line underflow (`M7002`), and attachment nodes. |
| `summary`     | Print a model summary: vessels, lines, and environment.                                      |
| `verify`      | Verify DNV-OS-E301 / DNV-ST-0119 line tension safety factors.                                |
| `offset`      | Report vessel watch-circle and offset limits.                                                |
| `to-modelica` | Project marine system into acausal Modelica physical components.                             |
| `to-ssp`      | Export an SSP `SystemStructure.ssd`.                                                         |
| `to-sysml2`   | Export a SysML v2 model.                                                                     |
| `to-dae`      | Lower hydrodynamics and mooring tension equations into `DAEBuilder` arena.                   |

---

### `rocets`

Tooling for NASA **ROCETS** liquid rocket engine transient decks (`.roc`, `.deck`, `.map`), including turbopump flow balance, CEA equilibrium combustion, supersonic nozzle expansion, and Bartz throat heat transfer.

<CliCommand name="rocets" :show-actions="false" />

| Action        | Description                                                                                          |
| :------------ | :--------------------------------------------------------------------------------------------------- |
| `inspect`     | Inspect turbopumps, combustion chambers, regenerative cooling channels, and valves.                  |
| `lint`        | Detect extreme mixture ratios (`M8011`), turbine overspeed (`M8013`), and negative chamber pressure. |
| `simulate`    | Solve steady-state flow balance or transient rocket engine ignition start sequence.                  |
| `to-modelica` | Project cryogenic fluid networks and turbomachinery into Modelica 3.x.                               |
| `to-dae`      | Lower propulsion governing equations into `DAEBuilder` arena.                                        |

---

### `psse`

Tooling for Siemens **PSS/E** power transmission cases (`.raw`, `.dyr`, `.sav`), including bus/branch netlist extraction, Full-Newton AC power flow solving, and Modelica / PSCAD EMT projections.

<CliCommand name="psse" :show-actions="false" />

| Action        | Description                                                                                |
| :------------ | :----------------------------------------------------------------------------------------- |
| `inspect`     | Dump bus count, generators, transmission lines, transformers, and load summary.            |
| `lint`        | Validate bus voltage bounds, check for isolated buses, and verify generator $P/Q$ limits.  |
| `solve`       | Solve steady-state AC power flow on the nodal admittance matrix $\mathbf{Y}_{\text{bus}}$. |
| `summary`     | Print a base-case summary.                                                                 |
| `diagram`     | Export a single-line diagram as SVG.                                                       |
| `netlist`     | Extract the bus/branch netlist.                                                            |
| `to-modelica` | Project power grid into acausal Modelica transmission lines and generators.                |
| `to-dae`      | Lower bus injection equations and generator swing dynamics into `DAEBuilder` arena.        |

---

### `lps`

Tooling for Energy Solutions **PipelineStudio** gas and liquid pipeline networks (`.lps`, `.tgx`, `.tlx`, `.psg`), including AGA-8 / GERG-2008 natural gas compressibility, hydrogen blending ($H_2 \le 20\%$), open-channel slack line flow, water hammer liquid surge, and transient line pack accounting.

<CliCommand name="lps" :show-actions="false" />

| Action        | Description                                                                                        |
| :------------ | :------------------------------------------------------------------------------------------------- |
| `inspect`     | Dump pipeline pipes, compressors, pumps, delivery regulators, and receipt nodes.                   |
| `lint`        | Check for MAOP overpressure (`M8001`), compressor surge (`M8002`), and high hydrogen blend ratios. |
| `simulate`    | Run transient fluid network pressure propagation and inventory line pack calculations.             |
| `solve`       | Solve the steady-state network.                                                                    |
| `linepack`    | Compute pipeline inventory (line pack).                                                            |
| `sysml`       | Project pipeline topology and control station hierarchies into OMG SysML v2.                       |
| `verify`      | Run design and safety verification on the steady-state solution.                                   |
| `to-modelica` | Project pipe network into `Modelica.Fluid` gas/liquid transmission models.                         |
| `to-dae`      | Lower Euler gas/liquid equations directly into `DAEBuilder` arena.                                 |

---

### `cgmes`

Tooling for **ENTSO-E CIM / CGMES** (IEC 61970-600-1/2) European transmission grid RDF/XML profiles (`Equipment`, `Topology`, `SteadyStateHypothesis`, `StateVariables`), including bus-branch Union-Find topology consolidation, `C1001`–`C1010` static linting, AC/DC OPF solving, and projections to Siemens PSS/E and Modelica.

<CliCommand name="cgmes" :show-actions="false" />

| Action        | Description                                                                                                        |
| :------------ | :----------------------------------------------------------------------------------------------------------------- |
| `inspect`     | Summarize topological nodes, buses, AC line segments, power transformers, synchronous machines, and loads.         |
| `lint`        | Run CGMES static checks (`C1001`–`C1010`: slack bus presence, non-positive impedance, transformer apparent power). |
| `to-psse`     | Project consolidated bus-branch topology and per-unit impedances into a PSS/E v33 `.raw` case.                     |
| `to-modelica` | Generate an acausal 3-phase positive-sequence Modelica `.mo` transmission network model.                           |
| `solve`       | Solve steady-state power flow or optimal power flow (`--alg nr \| helm \| dc-opf \| ac-opf`).                      |

```bash
msx cgmes inspect Grid_EQ.xml Grid_TP.xml Grid_SSH.xml
msx cgmes lint Grid_EQ.xml Grid_SSH.xml
msx cgmes to-psse Grid_EQ.xml Grid_TP.xml --out=Grid.raw
msx cgmes solve Grid_EQ.xml Grid_SSH.xml --alg ac-opf
```

---

### `qif`

Tooling for **ISO 23952 Quality Information Framework (QIF)** digital metrology documents (`.qif`), including ASME Y14.5 GD&T and NIST QIF semantic validation (`Q1001`–`Q1010`), Statistical Process Control ($C_p$, $C_{pk}$, Test Uncertainty Ratio, MMC/LMC bonus tolerance), STEP AP242 reconciliation, and SysML v2 / Modelica projections.

<CliCommand name="qif" :show-actions="false" />

| Action           | Description                                                                                                    |
| :--------------- | :------------------------------------------------------------------------------------------------------------- |
| `inspect`        | Summarize datums, geometric features, GD&T characteristics, measurement devices, and inspection actuals.       |
| `validate`       | Run NIST QIF and ASME Y14.5 GD&T static checks (`Q1001`–`Q1010`).                                              |
| `spc`            | Compute Statistical Process Control metrics ($C_p$, $C_{pk}$, TUR, pass/fail status, and MMC/LMC bonus).       |
| `reconcile-step` | Reconcile QIF metrology characteristics against a companion STEP AP242 B-Rep CAD model (`--step <file.step>`). |
| `from-step`      | Synthesize an initial QIF inspection plan from STEP AP242 Product and Manufacturing Information (PMI).         |
| `to-sysml`       | Project GD&T characteristics and SPC bounds into SysML v2 `requirement def` and `verification def` blocks.     |
| `to-modelica`    | Generate a Modelica 3.x tolerance stack-up and CMM error budget model.                                         |
| `to-dae`         | Lower metrology tolerance chains directly into the `DAEBuilder` arena.                                         |

```bash
msx qif inspect TurbineBlade.qif
msx qif validate TurbineBlade.qif
msx qif spc TurbineBlade.qif --out=spc_report.json
msx qif reconcile-step TurbineBlade.qif --step=TurbineBlade.step
```

---

### `oscal`

Tooling for **NIST OSCAL** (Open Security Controls Assessment Language `.oscal.json`, `.oscal.yaml`, `.oscal.xml`), including profile baseline resolution, **NIST SP 800-53 Rev 5** and **NIST SP 800-82 Rev 3** OT/ICS cyber-physical architecture compliance auditing, lossless format conversion, and SysML v2 / ReqIF projections.

<CliCommand name="oscal" :show-actions="false" />

| Action      | Description                                                                                                          |
| :---------- | :------------------------------------------------------------------------------------------------------------------- |
| `inspect`   | Summarize OSCAL document metadata, controls, system components, implemented requirements, findings, and POA&M items. |
| `verify`    | Run NIST OSCAL structural and OT/ICS cyber-physical security diagnostics (`O1001`–`O1010`).                          |
| `resolve`   | Resolve an OSCAL Profile import/merge/modify pipeline into a flat baseline Catalog.                                  |
| `audit-cps` | Audit cyber-physical architecture components (PLCs, IEDs, OT controllers) against SP 800-53 / SP 800-82 controls.    |
| `convert`   | Convert an OSCAL document across JSON, YAML, and XML representations (`--format json \| yaml \| xml`).               |
| `to-sysml`  | Project security controls and component implementations into SysML v2 security requirement definitions.              |
| `to-reqif`  | Export security controls and assessment findings into an OMG ReqIF 1.2 XML archive.                                  |

```bash
msx oscal inspect SubstationSSP.oscal.json
msx oscal verify SubstationSSP.oscal.json
msx oscal audit-cps SubstationSSP.oscal.json
msx oscal to-sysml SubstationSSP.oscal.json --out=SecurityReqs.sysml
```

---

### `aml`

Tooling for **IEC 62714 AutomationML / CAEX** industrial plant topologies (`.aml`, `.caex`, `.amlx`), including Product-Process-Resource (PPR) semantic validation (`A1001`–`A1010`), closed-loop Virtual PLC commissioning, and SSP / SysML v2 / Modelica projections (`automationml` and `caex` are aliases for `aml`).

<CliCommand name="aml" :show-actions="false" />

| Action        | Description                                                                                                       |
| :------------ | :---------------------------------------------------------------------------------------------------------------- |
| `inspect`     | Summarize CAEX InstanceHierarchy elements, SystemUnitClasses, RoleClasses, InterfaceClasses, and InternalLinks.   |
| `lint`        | Validate CAEX role bindings, COLLADA/PLCopen external references, and port directions (`A1001`–`A1010`).          |
| `commission`  | Execute closed-loop virtual commissioning coupling `VirtualPlc` scan cycles (`--cycles`, `--dt`) with plant ODEs. |
| `to-ssp`      | Export the AutomationML topology as an FMI System Structure and Parameterization (`SystemStructure.ssd`).         |
| `to-sysml`    | Project the CAEX hierarchy into SysML v2 `part def` and `connection` blocks.                                      |
| `to-modelica` | Project the workcell into an acausal Modelica multi-domain plant model.                                           |
| `to-dae`      | Lower workcell actuator/sensor equations into the `DAEBuilder` arena.                                             |

```bash
msx aml inspect RoboticWorkcell.aml
msx aml lint RoboticWorkcell.aml
msx aml commission RoboticWorkcell.aml --cycles 50 --dt 10
msx aml to-sysml RoboticWorkcell.aml --out=Workcell.sysml
```

---

### `opensim`

Tooling for **OpenSim** musculoskeletal biomechanics models (`.osim`), including anatomical joint and Hill-type muscle-tendon equilibrium validation (`M9101`–`M9110`), activation-contraction dynamics simulation, and Modelica / ROS URDF projections.

<CliCommand name="opensim" :show-actions="false" />

| Action        | Description                                                                                                           |
| :------------ | :-------------------------------------------------------------------------------------------------------------------- |
| `inspect`     | Summarize rigid bodies, anatomical joints, Hill-type muscle actuators (`Thelen2003Muscle`, `Millard2012`), & markers. |
| `validate`    | Run biomechanical static checks (`M9101`–`M9110`: mass/inertia positivity, physiological muscle parameters).          |
| `simulate`    | Integrate Zajac / Thelen Hill-type muscle activation and fiber contraction dynamics.                                  |
| `to-modelica` | Project skeletal bodies, joints, and muscle actuators into `Modelica.Mechanics.MultiBody`.                            |
| `to-urdf`     | Export the skeletal kinematic tree as a ROS `.urdf` robot description.                                                |
| `to-dae`      | Lower multibody equations of motion and muscle contraction ODEs into `DAEBuilder`.                                    |

```bash
msx opensim inspect Gait2392.osim
msx opensim validate Gait2392.osim
msx opensim simulate Arm26.osim
```

---

### `dicom-rt`

Tooling for **DICOM-RT** radiation oncology treatment plans (`.rtplan`, `.rtstruct`, `.rtdose`), including QUANTEC Organ-at-Risk (OAR) dose-volume constraint verification, Multi-Leaf Collimator (MLC) leaf kinematics and gantry collision checks (`M9201`–`M9210`), DVH / BED / $\text{EQD}_2$ dosimetry evaluation, and OpenSCAD / SysML v2 projections.

<CliCommand name="dicom-rt" :show-actions="false" />

| Action      | Description                                                                                                        |
| :---------- | :----------------------------------------------------------------------------------------------------------------- |
| `inspect`   | Summarize prescription dose, fractionation, PTV/OAR structures, and linac beam control points.                     |
| `validate`  | Run radiation oncology safety rules (`M9201`–`M9210`: QUANTEC OAR limits, MLC leaf overtravel, gantry collision).  |
| `dosimetry` | Compute cumulative Dose-Volume Histograms (DVH), Conformity/Homogeneity Indices (CI/HI), BED, and $\text{EQD}_2$.  |
| `to-scad`   | Project treatment beam cones, MLC apertures, and anatomical ROI contours into 3D OpenSCAD geometry.                |
| `to-sysml`  | Project prescription goals and QUANTEC OAR tolerances into SysML v2 safety requirements.                           |
| `to-dae`    | Lower linear-quadratic (LQ) fractionated cell-survival and normal-tissue complication equations into `DAEBuilder`. |

```bash
msx dicom-rt inspect ProstateIMRT.rtplan
msx dicom-rt validate ProstateIMRT.rtplan
msx dicom-rt dosimetry HeadNeckVMAT.rtplan
```

---

### `cellml`

Tooling for **CellML 1.0 / 1.1 / 2.0** cellular electrophysiology and physiological models (`.cellml`), including SI dimensional unit consistency (`M9301`–`M9310`), Hodgkin-Huxley / Noble / Ten Tusscher cardiac action-potential integration, and Modelica / SBML projections.

<CliCommand name="cellml" :show-actions="false" />

| Action        | Description                                                                                                         |
| :------------ | :------------------------------------------------------------------------------------------------------------------ |
| `inspect`     | Summarize CellML components, variables, custom unit definitions, encapsulation trees, and variable mappings.        |
| `validate`    | Run physiological and MathML dimensional checks (`M9301`–`M9310`: unit homogeneity, encapsulation port directions). |
| `simulate`    | Integrate stiff cellular electrophysiology and ion-channel gating ODEs.                                             |
| `to-modelica` | Project encapsulated CellML components and MathML equations into Modelica 3.x classes.                              |
| `to-sbml`     | Translate compartmental state variables and reaction fluxes into SBML Level 3 XML.                                  |
| `to-dae`      | Lower CellML differential-algebraic equations into the `DAEBuilder` arena.                                          |

```bash
msx cellml inspect TenTusscher2006.cellml
msx cellml validate TenTusscher2006.cellml
msx cellml simulate HodgkinHuxley1952.cellml
```

---

### `febio`

Tooling for **FEBio** nonlinear soft-tissue biomechanics (`.feb`) and **SOFA** interactive surgical simulation scenes (`.scn`), including hyperelastic/biphasic material stability and mesh Jacobian checks (`M9401`–`M9410`), strain-energy evaluation, and CalculiX `.inp` / Modelica projections (`sofa` is an alias for `febio`).

<CliCommand name="febio" :show-actions="false" />

| Action        | Description                                                                                                                  |
| :------------ | :--------------------------------------------------------------------------------------------------------------------------- |
| `inspect`     | Summarize hyperelastic/viscoelastic/biphasic materials, nodal coordinates, finite elements, and boundary loads.              |
| `validate`    | Check Drucker/polyconvexity material stability, element Jacobian determinants, and hydraulic permeability (`M9401`–`M9410`). |
| `solve`       | Evaluate hyperelastic strain-energy density ($\Psi$), principal Cauchy stresses, and biphasic interstitial pore pressure.    |
| `to-inp`      | Convert the FEBio mesh and hyperelastic material cards into an Abaqus / CalculiX `.inp` deck.                                |
| `to-modelica` | Project lumped tissue compliance and viscoelastic damping into Modelica mechanical components.                               |
| `to-dae`      | Lower tissue constitutive and poroelastic filtration equations into `DAEBuilder`.                                            |

```bash
msx febio inspect ArterialWall.feb
msx febio validate ArticularCartilage.feb
msx febio solve LiverDeformation.scn
```

---

### `nifti`

Tooling for **NIfTI-1 / NIfTI-2** (`.nii`) and **NRRD** (`.nrrd`, `.nhdr`) volumetric medical imaging headers and segmentation masks, including `qform`/`sform` RAS+ affine orientation validation (`M9501`–`M9510`), marching-cubes iso-surface mesh extraction, and OpenSCAD / STEP projections (`nrrd` is an alias for `nifti`).

<CliCommand name="nifti" :show-actions="false" />

| Action     | Description                                                                                                            |
| :--------- | :--------------------------------------------------------------------------------------------------------------------- |
| `inspect`  | Print voxel grid dimensions (`dim`), millimeter spacing (`pixdim`), datatype, and `qform`/`sform` affine matrices.     |
| `validate` | Check quaternion normalization, affine determinant handedness, slice spacing, and intensity scaling (`M9501`–`M9510`). |
| `mesh`     | Extract a 3D triangulated surface mesh and anatomical bounding box from segmented voxel labels.                        |
| `to-scad`  | Project anatomical bounding boxes and fiducial landmarks into 3D OpenSCAD CSG primitives.                              |
| `to-step`  | Export segmented anatomical surface geometry as an ISO 10303-21 STEP AP242 solid model.                                |
| `to-dae`   | Lower voxel-to-world affine coordinate transformations into `DAEBuilder`.                                              |

```bash
msx nifti inspect BrainT1w.nii
msx nifti validate PelvicCT.nrrd
msx nifti mesh MandibleSegmentation.nii
```

---

### `topas`

Tooling for **TOPAS** (`.topas`) and **GATE** (`.mac`) Monte Carlo proton, carbon-ion, and photon radiation transport parameter files, including Geant4 geometry overlap and beamline validation (`M9601`–`M9610`), analytical Bortfeld Bragg-peak depth-dose calculation, and OpenSCAD / Modelica projections (`gate` is an alias for `topas`).

<CliCommand name="topas" :show-actions="false" />

| Action        | Description                                                                                                          |
| :------------ | :------------------------------------------------------------------------------------------------------------------- |
| `inspect`     | Summarize hierarchical `Ge/` geometry components, `So/` particle beam sources, and `Sc/` dose/LET scorers.           |
| `validate`    | Check parent-child volume containment, range-shifter water-equivalent thickness, and SOBP weights (`M9601`–`M9610`). |
| `bragg-peak`  | Compute analytical Bethe-Bloch / Bortfeld depth-dose curves, CSDA range $R_0$, and distal $R_{80}$ in water.         |
| `to-scad`     | Project nozzle collimators, range shifters, and water phantoms into 3D OpenSCAD CSG geometry.                        |
| `to-modelica` | Project beamline scanning magnet currents and dose-rate delivery dynamics into Modelica.                             |
| `to-dae`      | Lower continuous-slowing-down approximation (CSDA) stopping-power equations into `DAEBuilder`.                       |

```bash
msx topas inspect ProtonPencilBeam.topas
msx topas validate ProtonPencilBeam.topas
msx topas bragg-peak ProtonPencilBeam.topas
```

---

### `three-mf`

Tooling for **ISO/ASTM 52915 3MF Medical** additive manufacturing archives (`.3mf`) for patient-specific surgical cutting guides, cranial plates, and orthopedic implants, including 2-manifold Euler-Poincaré topology verification (`M9701`–`M9710`) and STEP / OpenSCAD projections (`3mf` is an alias for `three-mf`).

<CliCommand name="three-mf" :show-actions="false" />

| Action     | Description                                                                                                             |
| :--------- | :---------------------------------------------------------------------------------------------------------------------- |
| `inspect`  | Summarize mesh objects, vertex/triangle counts, build items, biocompatible materials, and surgical guide sleeves.       |
| `validate` | Check 2-manifold watertightness, outward normal volume, minimum wall thickness, and K-wire clearance (`M9701`–`M9710`). |
| `topology` | Compute exact edge-valence histograms, signed mesh volume, surface area, and Euler characteristic $\chi = V - E + F$.   |
| `to-step`  | Convert the triangulated 3MF implant or cutting guide mesh into an ISO 10303-21 STEP B-Rep shell.                       |
| `to-scad`  | Export the mesh and osteotomy cutting plane cylinders as an OpenSCAD `polyhedron()` module.                             |
| `to-dae`   | Lower surgical guide sleeve trajectory constraints and structural stiffness bounds into `DAEBuilder`.                   |

```bash
msx three-mf inspect MandibularOsteotomyGuide.3mf
msx three-mf validate MandibularOsteotomyGuide.3mf
msx three-mf topology CranialImplant_Ti6Al4V.3mf
```

---

### `igtl`

Tooling for **OpenIGTLink** and **PLUS Toolkit** surgical navigation configurations (`.igtl`, `.plus.xml`), including $SE(3)$ rotation matrix orthogonality and coordinate-frame tree validation (`M9801`–`M9810`), stylus pivot calibration and Fitzpatrick Target Registration Error (TRE) solving, and ROS URDF / Modelica projections (`openigtlink` is an alias for `igtl`).

<CliCommand name="igtl" :show-actions="false" />

| Action        | Description                                                                                                            |
| :------------ | :--------------------------------------------------------------------------------------------------------------------- |
| `inspect`     | Summarize optical/EM tracker devices, tracked tool reference frames, `Transform` matrices, and OpenIGTLink servers.    |
| `validate`    | Check $\mathrm{SO}(3)$ orthogonality, coordinate-frame tree connectivity, and fiducial collinearity (`M9801`–`M9810`). |
| `calibrate`   | Solve algebraic stylus tip pivot calibration ($\mathbf{p}_{\text{tip}}, \mathbf{p}_{\text{pivot}}$) and estimate TRE.  |
| `to-urdf`     | Project the surgical coordinate-frame hierarchy (`World -> Tracker -> Reference -> Stylus`) into a ROS `.urdf` tree.   |
| `to-modelica` | Project 6-DOF frame transformations and tracking latency filters into Modelica.                                        |
| `to-dae`      | Lower rigid-body $SE(3)$ kinematic chains and TRE propagation equations into `DAEBuilder`.                             |

```bash
msx igtl inspect CranialNavigation.plus.xml
msx igtl validate CranialNavigation.plus.xml
msx igtl calibrate StylusPivotConfig.igtl
```

---

### `ampl`

Tooling for **AMPL** algebraic mathematical programming models (`.mod`, `.dat`, `.run`), including domain linting (`M9801`–`M9810`), linear/mixed-integer/nonlinear optimization solving (`COIN-OR CLP/CBC`, interior-point NLP), Gay `.nl` / `.sol` ASL bridge, and Modelica / DAE lowering.

<CliCommand name="ampl" />

---

### `matpower`

Tooling for **MATPOWER** transmission power flow and optimal power flow cases (`.m`), including pre-flight electrical and topological linting (`MP2001`–`MP4001`), DC and AC Optimal Power Flow dispatch, Siemens PSS/E (`.raw`) projection, and linear WebAssembly DAE lowering.

<CliCommand name="matpower" />

```bash
# Print network summary of buses, lines, generators, and demand
msx matpower summary case14.m

# Run pre-flight lint diagnostics
msx matpower lint case14.m

# Solve DC Optimal Power Flow
msx matpower solve case14.m --formulation=dc

# Convert to Siemens PSS/E RAW
msx matpower to-psse case14.m --out=case14.raw
```

---

### `opf`

Two-tier **Optimal Power Flow (OPF)** solver and exascale export engine supporting MATPOWER (`.m`), Siemens PSS/E (`.raw`), and JSON power network cases. See the complete [Optimal Power Flow Manual](./opf.md) for mathematical formulation details.

<CliCommand name="opf" />

```bash
# Solve DC-OPF using Tier 2 Direct Zero-GC solver
msx opf solve case14.m --formulation=dc

# Export algebraic AMPL model and data files
msx opf to-ampl case14.m --formulation=dc --out=./case14_ampl

# Export PNNL ExaGO exascale HPC optimization bundle
msx opf to-exago case14.m --app=scopflow --mpi-ranks=16 --out=./case14_exago
```

---

### `powerfactory`

Tooling for **DIgSILENT PowerFactory** archives (`.dz`, `.pfd`), XML models (`.xml`), and DSL control blocks (`.dsl`), including static linting (`PF1001`–`PF1008`), AC Newton-Raphson power flow, short-circuit, modal stability, and projections to Siemens PSS/E and Modelica (`pf` is also registered as a top-level alias).

<CliCommand name="powerfactory" />

<CliCommand name="pf" />

---

### `pslf`

Tooling for **GE PSLF** Western Electricity Coordinating Council (WECC) power flow decks (`.epc`) and dynamic model libraries (`.dyd`), including static diagnostics (`PSLF-E001`–`PSLF-W003`), AC power flow, dynamic DAE compilation, and bidirectional PSS/E `.raw` / Modelica conversion.

<CliCommand name="pslf" />

---

### `opendss`

Tooling for **EPRI OpenDSS** unbalanced multi-phase distribution feeders (`.dss`), including Carson's equations primitive impedance, Z-Bus power flow, harmonic distortion (`IEEE 519`), Quasi-Static Time-Series (`QSTS`), `IEEE 1547-2018` volt-var/volt-watt hosting capacity, and FLISR reconfiguration.

<CliCommand name="opendss" />

---

### `ocpp` & `openadr`

Tooling for **OCPP 1.6J / 2.0.1** electric vehicle smart-charging transcripts (`.ocpp`) and **OpenADR 2.0b / 3.0** automated demand-response events (`.openadr`).

<CliCommand name="ocpp" />

<CliCommand name="openadr" />

---

### `optical`, `ran` & `fiber`

Telecommunications engineering commands for **ITU-T DWDM Optical** networks & Telcordia SR-4731 OTDR traces (`.optical`, `.sor`), **3GPP 5G NR / LTE RAN** RF coverage & NSMA antenna patterns (`.ran`, `.adf`, `.msi`), and **TIA-598-D Outside-Plant Fiber** cables & splice closures (`.fiber`).

<CliCommand name="optical" />

<CliCommand name="ran" />

<CliCommand name="fiber" />

---

### `epanet`, `swmm` & `hec-ras`

Civil & municipal water network commands for **US EPA EPANET 2.2** pressurized water distribution & AWWA M36 audits (`.inp`), **EPA SWMM 5.x** 1D Saint-Venant dynamic wave stormwater routing (`.inp`), and **USACE HEC-RAS** 1D standard-step river hydraulics (`.prj`, `.g01`).

<CliCommand name="epanet" />

<CliCommand name="swmm" />

<CliCommand name="hec-ras" />

---

### `tough`, `modflow`, `landgem` & `gtfs`

Subsurface, environmental, and transit commands for **TOUGH2/TOUGH3** multiphase geothermal reservoirs (`.tough`), **USGS MODFLOW 6** 3D groundwater flow (`.nam`, `.dis`), **US EPA LandGEM** landfill methane kinetics (`.landgem`), and **GTFS** transit schedule feeds (`.gtfs`).

<CliCommand name="tough" />

<CliCommand name="modflow" />

<CliCommand name="landgem" />

<CliCommand name="gtfs" />

---

## Language Workbench, Daemon & IDE Tooling

### `daemon`

Controls the lifecycle of the persistent background ModelScript compiler daemon (`~/.modelscript/daemon.sock`).

<CliCommand name="daemon" :show-actions="false" />

| Subcommand | Description                                                                        |
| :--------- | :--------------------------------------------------------------------------------- |
| `start`    | Spawn the background compiler daemon if not already running.                       |
| `stop`     | Gracefully shut down the running daemon and remove its socket file.                |
| `status`   | Report whether the daemon is running, its PID, uptime, and cached workspace count. |
| `restart`  | Stop any active daemon instance and immediately start a fresh one.                 |

---

### `build`

Compiles a `@modelscript/dsl` grammar definition into a zero-dependency native WebAssembly GLR parser (`parser.wasm`) along with strongly typed TypeScript CST node definitions.

<CliCommand name="build" />

---

### `generate`

Scaffolds a new WebAssembly GLR parser (`parser`) or a complete standalone VS Code language extension (`extension` including TextMate grammars, LSP wiring, and `package.json` contributions) from a `@modelscript/dsl` language definition.

<CliCommand name="generate" />

---

### `language`

Manages the dynamic polyglot language registry (`lang` is an alias for `language`).

<CliCommand name="language" :show-actions="false" />

| Subcommand        | Description                                                                                                                                                               |
| :---------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `list`            | List all registered languages (`.mo`, `.sysml`, `.msx`, `.pscx`, `.scad`, `.stp`, `.owl`, `.ssp`, `.csv`, `.su2`, `.inp`, `.gbr`) and their loaded `.wasm` parser states. |
| `register <path>` | Dynamically register a custom language plugin module into `~/.modelscript/languages.json`.                                                                                |
| `unregister <id>` | Remove a dynamically registered language plugin by language ID.                                                                                                           |

---

### `lsp`

Starts the multi-language ModelScript Language Server Protocol (`@modelscript/lsp`) server.

<CliCommand name="lsp" />

---

### `editor`

Launches a lightweight single-language UI editor (or the dual-editor grammar-DSL workbench when `lang` is omitted).

<CliCommand name="editor" />

---

### `sandbox`

Starts a local VS Code Web sandbox server (`http://localhost:3000`) with an on-the-fly compiled multi-language extension for the supplied files or directories.

<CliCommand name="sandbox" />

---

### `algo`

Executes advanced engineering algorithm kernels (Welch PSD/Prony, Vector Fitting/DMD, MOR balanced truncation, Fault Tree/CTMC, CBF-QP, GR(1), Nash, RCPSP/STN, Max-Flow, topology optimization, LVS, PCB routing, FBA, Gibbs equilibrium, ray optics, radiation dose).

<CliCommand name="algo" />

---

### `rlvr` & `rlvr-serve`

Headless Reinforced Learning with Verifiable Rewards (RLVR) verification daemon, multi-dialect 4-gate verifier, anti-hack CI gate, and HTTP evaluation server for Python Gymnasium / GRPO / veRL / TRL SDKs.

<CliCommand name="rlvr" />

<CliCommand name="rlvr-serve" />

---

### `dataset`, `memory`, `train-llm`, `model`, `runs`

Relational Zonotope dataset compilation, DiskANN vector memory queries, Dynamic-m LoRA training & Formal Eval promotion gates, Model Registry management, and training run telemetry inspection.

<CliCommand name="dataset" />

<CliCommand name="memory" />

<CliCommand name="train-llm" />

<CliCommand name="model" />

<CliCommand name="runs" />

---

## Package Registry, Cloud HPC & Hub Administration

### `init`

Initializes a new `modelscript.yaml` package manifest in the current directory.

<CliCommand name="init" />

---

### `login`, `logout`, `whoami`

Manages authentication sessions against the ModelScript Package Registry or self-hosted ModelScript hub node. Credentials and signing keys are stored in `~/.modelscriptrc`.

<CliCommand name="login" />

<CliCommand name="logout" />

<CliCommand name="whoami" />

---

### `install`

Resolves semantic version constraints, verifies SHA-256 content-addressable digests and Ed25519 publisher signatures, and installs Modelica/SysML/ModelScript packages into `.modelscript/packages/` while updating `modelscript.lock`.

<CliCommand name="install" />

---

### `search`

Searches packages published to the ModelScript Package Registry.

<CliCommand name="search" />

---

### `stdlib`

Browses, searches, and bootstraps official standard libraries across all {{metrics.languages}} documented engineering formats.

<CliCommand name="stdlib" />

---

### `pack`, `publish`, `unpublish`

Packages, cryptographically signs, and publishes libraries to the ModelScript Package Registry.

<CliCommand name="pack" />

<CliCommand name="publish" />

<CliCommand name="unpublish" />

---

### `deprecate`, `yank`, `vendor`, `mirror`

Lifecycle governance and air-gapped supply-chain commands for deprecating or yanking registry versions, vendoring offline dependency trees, and mirroring packages into air-gapped enclaves.

<CliCommand name="deprecate" />

<CliCommand name="yank" />

<CliCommand name="vendor" />

<CliCommand name="mirror" />

---

### `cloud`

Manages remote high-performance computing (HPC) simulation sweeps, Slurm batch jobs, and organization compute credit wallets on ModelScript Cloud HPC.

<CliCommand name="cloud" :show-actions="false" />

| Subcommand           | Arguments  | Description                                                                                                                                                |
| :------------------- | :--------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `profiles`           | —          | List available CPU/GPU hardware execution profiles (`standard`, `high-memory`, `gpu-a100`, `hpc-mpi-64`, `emt-distributed-cluster`) and credit burn rates. |
| `balance` / `wallet` | —          | Display current organization compute credit balance, active reservations, and ledger history.                                                              |
| `jobs` / `list`      | —          | List recent and running cloud simulation jobs.                                                                                                             |
| `status`             | `<jobId>`  | Query real-time queue state (`QUEUED`, `RUNNING`, `COMPLETED`, `FAILED`) and progress percentage for a job.                                                |
| `logs`               | `<jobId>`  | Stream stdout/stderr compiler and solver logs from a cloud worker.                                                                                         |
| `cancel`             | `<jobId>`  | Terminate a queued or running cloud job and refund unused reserved credits.                                                                                |
| `download`           | `<jobId>`  | Download completed trajectory CSV/Parquet artifacts and diagnostic reports (pass `--output` / `-o` for destination path).                                  |
| `dispatch`           | `[target]` | Directly submit a containerized simulation or DoE sweep job to the cloud queue.                                                                            |

---

### `sweep`

Headless polyglot parameter sweep planner, cost/runtime estimator, and dispatcher (`msx sweep templates`, `msx sweep estimate`, and `msx sweep run`) supporting local sharded staging (`--target local`), air-gapped Enterprise Appliance dispatch (`--target appliance`), and Cloud HPC offload (`--target hpc`).

```bash
msx sweep <action> [paths..]
msx sweep estimate --template <id> --samples <N> [--shard-size <K>] [--max-parallel <M>] [--profile <p>] [--api-url <url>] [--json]
```

| Action      | Description                                                                                                                                    |
| :---------- | :--------------------------------------------------------------------------------------------------------------------------------------------- |
| `templates` | List all 17 built-in polyglot Design-of-Experiments (DoE) / Uncertainty Quantification (UQ) sweep templates (`--json` for structured output).  |
| `estimate`  | Estimate wall-clock runtime, CPU core-hours, compute credits, speedup factor, and Slurm array directive offline or remotely via `--api-url`.   |
| `run`       | Package polyglot workspace files, compute a deterministic SHA-256 shard plan, and stage local manifests or dispatch a gzipped bundle remotely. |

| Option           | Type                        | Default                                      | Description                                                                                                         |
| :--------------- | :-------------------------- | :------------------------------------------- | :------------------------------------------------------------------------------------------------------------------ |
| `--template`     | `string`                    | `"modelica-uq"`                              | Sweep template ID (see `msx sweep templates`) or supported legacy alias.                                            |
| `--samples`      | `number`                    | Template `defaultSamples`                    | Total number of sweep samples to generate.                                                                          |
| `--shard-size`   | `number`                    | `4` (`run`) / template default (`estimate`)  | Number of samples per execution shard.                                                                              |
| `--max-parallel` | `number`                    | `4` (`run`) / `min(shards, 16)` (`estimate`) | Maximum number of parallel shards per execution wave.                                                               |
| `--profile`      | `string`                    | Template recommended                         | Compute profile ID for `estimate` (`standard`, `high-memory`, `gpu-a100`, `hpc-mpi-64`, `emt-distributed-cluster`). |
| `--target`       | `local \| appliance \| hpc` | `"local"`                                    | Execution target (`local` stages manifests; `appliance`/`hpc` uploads & dispatches).                                |
| `--api-url`      | `string`                    | —                                            | ModelScript Appliance or Cloud HPC API URL (for `run --target appliance\|hpc` or remote `estimate`).                |
| `--out`          | `string`                    | `.modelscript-sweep/<id>`                    | Output directory for local sweep artifacts.                                                                         |
| `--report-html`  | `string`                    | —                                            | Write a self-contained HTML sweep summary report to path.                                                           |
| `--json`         | `boolean`                   | `false`                                      | Output machine-readable JSON.                                                                                       |

**Built-in Sweep Templates (`msx sweep templates`)**:

| Template ID              | Domain         | Strategy      | Default Samples | Extensions                                        |
| :----------------------- | :------------- | :------------ | :-------------- | :------------------------------------------------ |
| `psse-n1`                | `psse`         | `lhs`         | `50`            | `.raw`, `.dyr`                                    |
| `pscad-scr-lvrt`         | `pscad`        | `sobol`       | `40`            | `.pscx`, `.mo`                                    |
| `opendss-hosting`        | `opendss`      | `lhs`         | `50`            | `.dss`                                            |
| `modelica-uq`            | `modelica`     | `sobol`       | `32`            | `.mo`, `.msx`                                     |
| `ssp-cosim-uq`           | `ssp`          | `lhs`         | `24`            | `.ssp`, `.ssd`, `.mo`                             |
| `ampl-scenario-opt`      | `ampl`         | `monte-carlo` | `64`            | `.mod`, `.dat`                                    |
| `spice-pvt`              | `spice`        | `monte-carlo` | `100`           | `.cir`, `.sp`                                     |
| `kicad-tolerance`        | `kicad`        | `lhs`         | `100`           | `.kicad_sch`, `.kicad_pcb`, `.cir`, `.sp`, `.ato` |
| `telecom-rf-siting`      | `rf`           | `sobol`       | `64`            | `.mo`, `.msx`                                     |
| `olga-flow-assurance`    | `olga`         | `lhs`         | `40`            | `.opi`, `.mo`                                     |
| `lps-surge`              | `lps`          | `lhs`         | `40`            | `.lps`, `.inp`, `.mo`                             |
| `adas-openscenario`      | `openscenario` | `sobol`       | `48`            | `.xosc`, `.xodr`, `.mo`                           |
| `gensys-homologation`    | `gensys`       | `lhs`         | `48`            | `.mo`                                             |
| `cad-cae-parametric`     | `fea`          | `lhs`         | `24`            | `.inp`, `.step`, `.stp`                           |
| `nuclear-bepu-wilks`     | `relap5`       | `monte-carlo` | `59`            | `.inp`, `.mo`                                     |
| `pharma-poppk`           | `sbml`         | `monte-carlo` | `100`           | `.xml`, `.mo`                                     |
| `water-climate-ensemble` | `swmm`         | `lhs`         | `48`            | `.inp`, `.mo`                                     |

Legacy aliases accepted for `--template`: `modelica-doe` (`modelica-uq`), `sysml2-trade-study` (`modelica-uq`), `grid-n1-contingency` (`psse-n1`), `ecad-monte-carlo` (`spice-pvt`), `multiphysics-coupled` (`ssp-cosim-uq`), `process-flow-uq` (`olga-flow-assurance`), and `autonomy-scenario-matrix` (`adas-openscenario`).

**Exit Codes**:

| Code | Meaning                                                                                                                             |
| :--- | :---------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | Success (`templates` listed, `estimate` computed, local sweep manifest/shards staged, or remote sweep bundle uploaded & submitted). |
| `1`  | Error (no supported polyglot files found in `paths`, unknown template/action, missing API URL/auth, or HTTP failure).               |

```bash
# List all 17 built-in polyglot sweep templates
msx sweep templates

# Estimate wall-clock runtime, core-hours, credits, and Slurm directive for a 1,000-sample sweep
msx sweep estimate --template modelica-uq --samples 1000 --shard-size 250 --max-parallel 16 --profile high-memory --json

# Stage a local sharded Modelica UQ sweep with an HTML summary report
msx sweep run ./models --template modelica-uq --samples 32 --shard-size 4 --max-parallel 4 --report-html reports/sweep.html

# Dispatch a compressed workspace bundle to an air-gapped Enterprise Appliance
msx sweep run ./grid-study --template psse-n1 --target appliance --api-url https://appliance.internal:8080 --report-html reports/n1.html
```

---

### `hub`, `db`, `archive`

Administrative CLI commands for operators managing a self-hosted **ModelScript Enterprise Hub** instance (see [Platform Administration Guide](../guide/administration.md)).

<CliCommand name="hub" />

<CliCommand name="db" />

<CliCommand name="archive" />

```bash
# Initialize Hub configuration or query cluster service health
msx hub <init|status> [--api-url <url>]

# Inspect database migration state, plan schema upgrades, or verify relational and physical integrity (online or offline air-gapped)
msx db <status|upgrade|rollback|plan|verify> [--db <file.sqlite>] [--dry-run] [--skip-backup]

# Request, poll, or download long-term regulatory cold-storage archives
msx archive <request|status|download> <targetId> [-o <path>]
```

---

### `keys`

Manages user-held cryptographic signing keys (Ed25519 and FIDO2/U2F hardware keys) for **Signed Accounts** and bidirectional Git transport (53. `msx keys`).

<CliCommand name="keys" :show-actions="false" />

| Subcommand | Arguments               | Description                                                                                                       |
| :--------- | :---------------------- | :---------------------------------------------------------------------------------------------------------------- |
| `list`     | —                       | List all registered user-held signing keys, active status, SHA-256 fingerprints, and trust levels.                |
| `generate` | `[path] [-c <comment>]` | Generate a new, non-custodial Ed25519 keypair for commit and post signing.                                        |
| `register` | `<pubkey> [-l <label>]` | Register a public key (`~/.ssh/id_ed25519.pub`) with the server via Proof-of-Possession (PoP) challenge/response. |
| `revoke`   | `<id>`                  | Revoke a compromised or retired signing key.                                                                      |
| `policy`   | `<strict\|optional>`    | Query or update the account's signing policy (strict mode rejects unsigned commits and posts).                    |

```bash
# Generate a new local Ed25519 signing keypair
msx keys generate

# Register a public key to activate Signed Account status
msx keys register ~/.ssh/id_ed25519.pub --label "Work Laptop"

# Enforce strict signing mode (all git pushes and posts must be signed)
msx keys policy strict
```

---

### `sign`

Generates or verifies W3C Data Integrity (`eddsa-jcs-2022`) proofs for Markdown posts, tutorials, and engineering artifacts (54. `msx sign`).

<CliCommand name="sign" />

```bash
# Sign a post file with your Ed25519 private key
msx sign posts/thruster-design.md -k ~/.ssh/id_ed25519

# Verify a post's cryptographic proof sidecar against a public key or server registry
msx sign posts/thruster-design.md --verify -p ~/.ssh/id_ed25519.pub
```

---

## Additional Core & Domain Commands

### `domain`

Unified domain command router (`msx domain <lang> <action> [files..]`, alias `tool`) for invoking lifecycle or specialty actions across any registered language.

<CliCommand name="domain" />

---

### `inspect`

Inspect and summarize engineering models across any supported language (aliases: `info`, `summary`).

<CliCommand name="inspect" />

---

### `benchmark`

Run industrial verification and scalability benchmarks for PSS/E and PSCAD.

<CliCommand name="benchmark" />

---

### `token`

Manage granular personal access tokens (`create`, `list`, `revoke`).

<CliCommand name="token" />

---

### `atp`

Inspect, lint, simulate, and convert ATP-EMTP transient card decks (`.atp`, `.dat`).

<CliCommand name="atp" />

---

### `comtrade`

Inspect, lint, analyze, and convert IEEE C37.111 COMTRADE fault recordings (`.cfg`, `.dat`, `.cff`).

<CliCommand name="comtrade" />

---

### `scl`

Inspect, lint, audit, and convert IEC 61850 Substation Configuration files (`.scd`, `.cid`, `.ssd`).

<CliCommand name="scl" />

---

### `dnp3`

Inspect, lint, process telemetry, and convert IEEE 1815 / DNP3 device profiles (`.dnp3`, `.xml`, `.json`).

<CliCommand name="dnp3" />

---

### `oneliner`

Inspect, lint, solve short-circuit faults, and convert ASPEN OneLiner / CAPE cases (`.olx`, `.dxt`).

<CliCommand name="oneliner" />

---

### `sel`

Inspect, lint, evaluate protection, and convert SEL relay settings (`.rcf`, `.rdb`, `.sel`, `.txt`).

<CliCommand name="sel" />

---

### `verilog-a`

Inspect, validate, lower to DAE, and project Verilog-A / Verilog-AMS compact models (`.va`, `.vams`).

<CliCommand name="verilog-a" />

---

### `ibis`

Inspect, lint, evaluate, and lower ANSI/EIA-656-B IBIS buffer models (`.ibs`).

<CliCommand name="ibis" />

---

### `touchstone`

Inspect, lint, verify passivity, and lower Touchstone N-Port models (`.s1p` ... `.sNp`, `.ts`).

<CliCommand name="touchstone" />

---

### `eclipse`

Inspect, lint, solve reservoir depletion, and lower ECLIPSE-format reservoir decks (`.data`, `.dat`, `.inc`).

<CliCommand name="eclipse" />

---

### `aspen`

Inspect, lint, solve, and lower Aspen-compatible chemical process flowsheets (`.in`, `.inp`, `.bkp`).

<CliCommand name="aspen" />

---

### `relap5`

Inspect, lint, solve kinetics, and lower RELAP5-3D thermal-hydraulic reactor decks (`.i`, `.inp`, `.r5`).

<CliCommand name="relap5" />

---

### `energyplus`

Inspect, validate, lower to DAE, and project US DOE EnergyPlus building models (`.idf`, `.epJSON`).

<CliCommand name="energyplus" />

---

### `hec-hms`

Inspect, lint, simulate runoff, and convert USACE HEC-HMS hydrologic basin models (`.basin`, `.hms`).

<CliCommand name="hec-hms" />

---

### `waterml`

Inspect, lint, fit rating curves, and convert OGC WaterML 2.0 timeseries (`.waterml`, `.wml2`, `.xml`, `.json`).

<CliCommand name="waterml" />

---

### `asm`

Inspect, lint, simulate biokinetics, and convert IWA Activated Sludge Models (`.asm`, `.bsm`, `.wrrf`).

<CliCommand name="asm" />

---

### `opendrive`

Inspect, validate, sample clothoids, lower to DAE, and project ASAM OpenDRIVE road networks (`.xodr`, `.xml`).

<CliCommand name="opendrive" />

---

### `openscenario`

Inspect, lint, simulate, and lower ASAM OpenSCENARIO scenario files (`.xosc`, `.osc`).

<CliCommand name="openscenario" />

---

### `plcopen`

Inspect, validate, simulate, and project IEC 61131-3 PLCopen XML & Structured Text models (`.xml`, `.plcopen`, `.st`).

<CliCommand name="plcopen" />

---

### `jsbsim`

Inspect, lint, simulate 6-DOF flight dynamics, and lower JSBSim models (`.xml`).

<CliCommand name="jsbsim" />

---

### `ccsds`

Inspect, validate, propagate, lower to DAE, and project CCSDS and XTCE spacecraft data (`.oem`, `.opm`, `.omm`, `.xtce`).

<CliCommand name="ccsds" />

---

### `cfd`

Inspect, lint, solve, and project CFD aerodynamic models (`.cfg`, `.foam`, `.su2`).

<CliCommand name="cfd" />

---

### `fea`

Inspect, lint, solve, and project FEA structural models (`.inp`, `.bdf`, `.dat`).

<CliCommand name="fea" />

---

### `c`

Inspect, lint, and bridge C99/ANSI C files and headers (`.c`, `.h`).

<CliCommand name="c" />

---

### `sbml`

Inspect, lint, simulate biochemical networks, and lower SBML models (`.sbml`, `.xml`).

<CliCommand name="sbml" />

---

### `uq`

Run analytical, spectral, or reliability Uncertainty Quantification (`fosm`, `unscented`, `sobol`, `pce`, `form`, `sorm`, `subset`, `pbox`) over a Modelica or DAE model.

<CliCommand name="uq" />

```bash
# Run Polynomial Chaos Expansion (gPCE) uncertainty quantification
msx uq RLCDamper circuit.mo --method pce --degree 3 --params "R:normal:10:0.5,C:uniform:0.0009:0.0011"
```

---

### `sysml-run`

Compile AssemblyScript or TypeScript capability kernels and verify SysML v2 definitions headlessly, emitting structured JSON or signed proof bundles.

<CliCommand name="sysml-run" />

```bash
# Run headless SysML v2 verification with a 10s per-kernel watchdog timeout
msx sysml-run system.sysml --def ThermalVerification --timeout 10000 --json
```

---

### `magicdraw`

Inspect, lint, semantically diff (by stable `xmi:id`), render diagrams, and migrate Dassault MagicDraw / Cameo (`.mdzip`, `.mdxml`, `.xmi`) SysML 1.x models into multi-file OMG SysML v2, ReqIF, or Modelica workspaces.

<CliCommand name="magicdraw" />

```bash
# Inspect a Cameo .mdzip archive and migrate it to SysML v2
msx magicdraw inspect spacecraft.mdzip
msx magicdraw migrate spacecraft.mdzip --out ./sysml2-workspace
```

---

### `kicad`

Lint KiCad `.kicad_pcb` and `.kicad_sch` designs, run ERC/DRC checks, extract trace RLGC/$Z_0$/IPC-2221 parasitics, verify schematic-to-PCB consistency, and translate to/from IPC-2581C, IDX, Specctra, and SPICE.

<CliCommand name="kicad" />

```bash
# Run KiCad DRC/ERC lints and extract trace RLGC parasitics
msx kicad lint controller.kicad_pcb
msx kicad parasitics controller.kicad_pcb --temp-rise 10 --format json
```

---

### `atopile`

Lint Atopile (`.ato`) code-first hardware designs, verify worst-case tolerance `assert` bounds, run Monte Carlo tolerance UQ, elaborate canonical `NetlistGraph` + BOM JSON, and export IPC-2581C XML.

<CliCommand name="atopile" />

```bash
# Lint an atopile hardware design and run tolerance UQ
msx atopile lint power_stage.ato
msx atopile uq power_stage.ato --samples 2000 --seed 42
```

---

### `init-kernel`

Scaffold a new SysML v2 + AssemblyScript (`as`) or TypeScript (`ts`) executable capability kernel package with a starter `modelscript.yaml` manifest and test harness.

<CliCommand name="init-kernel" />

```bash
# Scaffold an AssemblyScript WASM capability kernel
msx init-kernel step-auditor --lang as
```

---

### `remote`

Manage protocol and API-based ALM remote dependencies (IBM DOORS Next, Jama Connect, Codebeamer, Siemens Polarion, Jira, Azure DevOps, Windchill) in `modelscript.yaml` (`add`, `list`, `remove`).

<CliCommand name="remote" />

```bash
# Register a remote Polarion or Jira requirement source in modelscript.yaml
msx remote add @reqs/battery-safety "polarion+https://alm.example.com/polarion/BatteryPack" --baseline R2.4
msx remote list
```

---

### `sync`

Synchronize declared ALM remote dependencies (`pull`, `status`, `push`), materializing local requirement projections and pinning remote revisions in `modelscript.lock`.

<CliCommand name="sync" />

```bash
# Pull latest ALM requirements into local projections and check drift
msx sync pull
msx sync status --json
```

---

### `twentysim`

Inspect, lint (SCAP causality), simulate, render SVG, and lower 20-sim Bond Graph & SIDOPS models (`.emx`, `.emxz`, `.sid`).

<CliCommand name="twentysim" />

---

### `pdk`

Manage open-source PDK manifests (SKY130A, GF180MCU D, IHP SG13G2), lazy streaming cache, and offline track bundles.

<CliCommand name="pdk" />

---

### `tapeout`

Synthesize, formally verify (SAT LEC), place, route, and export Verilog or VHDL RTL to binary GDSII.

<CliCommand name="tapeout" />

---

### `btx`

Inspect hierarchical multi-quant BTX dependency graphs, lazy derivations, or check runnability.

<CliCommand name="btx" />

---

### `ros2`

Inspect live ROS 2 robots via `rosbridge` v2 WebSocket, echo topics, and compare ModelScript/URDF simulations against `.mcap` or JSON telemetry.

```bash
msx ros2 inspect --url ws://localhost:9090
msx ros2 echo /joint_states --url ws://localhost:9090 --count 5 --timeout 3000
msx ros2 sim2real-diff --sim sim_traj.json --real robot_run.mcap --threshold 0.05
```

---

### `skills`

List and install packaged ModelScript AI agent skills (`parametric-cad`, `ros2-sim-to-real`, `ecad-pcb`, `embedded-fpga`, `manufacturing-3dp`) into Claude Code, Codex, or Cursor.

```bash
msx skills list
msx skills install all --target claude
msx skills install parametric-cad --target cursor
```

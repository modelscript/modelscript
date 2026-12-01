---
title: "Export & Exchange Formats Reference"
description: "Reference guide to over 30 industry-standard formats natively imported and exported by ModelScript across FMI, SSP, CAD/ECAD, simulation, and compliance."
---

# Export & Exchange Formats Reference

ModelScript serves as an open interoperability hub across systems engineering, multi-physics simulation, CAD/ECAD, formal verification, and regulatory compliance. Through `@modelscript/exchange`, `@modelscript/cad`, `@modelscript/runtime`, and `@modelscript/simulate`, the platform natively imports and exports **over 30 industry-standard formats**.

---

## 1. Functional Mock-up Interface (FMI 2.0 & FMI 3.0)

ModelScript compiles flattened DAE systems into self-contained `.fmu` archives (and imports external third-party `.fmu` binaries) conforming to the Modelica Association **FMI 2.0** and **FMI 3.0** specifications for both **Model Exchange (ME)** and **Co-Simulation (CS)**.

```bash
# Export an FMI 3.0 Co-Simulation FMU with embedded C99 source and WebAssembly binary
msx fmu DC_Motor motor.mo --fmi-version 3 --type cs --wasm --output DC_Motor.fmu

# Export a universal FMI 2.0 + 3.0 archive supporting both ME and CS
msx fmu ThermalPlant plant.mo --fmi-version both --type both --target all -o ThermalPlant.fmu

# Import an external third-party FMU and synthesize a typed Modelica wrapper block
msx import-fmu ./vendor/BatteryController.fmu -o BatteryControllerWrapper.mo
```

### Archive Layout & Capabilities

| Artifact Path                            | Standard      | Description                                                                                                                                                                                                                                                          |
| :--------------------------------------- | :------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `modelDescription.xml`                   | FMI 2.0 / 3.0 | Declares `ModelVariables`, causalities (`input`, `output`, `parameter`, `local`), physical units, `ModelStructure` (`Outputs`, `Derivatives`, `InitialUnknowns`), directional derivative sparsity patterns, and FMI 3.0 `Clock` / multidimensional array dimensions. |
| `sources/*.c`, `sources/*.h`             | ANSI C99      | Zero-dependency generated C99 implementation of `fmi2*` / `fmi3*` entry points, analytic Jacobians (`fmi2GetDirectionalDerivative` / `fmi3GetDirectionalDerivative`), and embedded RK4/BDF Co-Simulation steppers.                                                   |
| `binaries/<platform>/*.so\|.dll\|.dylib` | Native ABI    | Pre-compiled host shared libraries generated when `--compile` is passed.                                                                                                                                                                                             |
| `binaries/wasm32-wasi/<model>.wasm`      | WebAssembly   | Portable, sandboxed WASM FMU binary generated when `--wasm` or `--target wasm` is passed, executable directly in browser workers and edge runtimes.                                                                                                                  |

### Universal Binary FMUs & In-WASM CPU Emulation

A major limitation of traditional FMI co-simulation is platform lock-in: an FMU containing a Windows x86 `.dll` cannot run on Linux or Apple Silicon without native source access.

Through `@modelscript/exchange/fmu/pe-emulator`, ModelScript includes **user-space CPU emulators and binary loaders executing inside WebAssembly**:

- **Cross-Architecture Execution**: Runs legacy Windows x86/x64 (`.dll`), Linux ELF (`.so`), and macOS Mach-O (`.dylib`) binary FMUs directly inside Node.js, browsers, or cloud runners without installing Wine or virtual machines.
- **CPU Translation Engines**:
  - **x86 / x86-64 Engine (`x86-cpu.ts`)**: Decodes instruction prefixes, registers, and floating-point/AVX2 vector instructions into typed array memory operations.
  - **AArch64 Engine (`aarch64-cpu.ts`)**: Decodes 64-bit ARM instruction streams and executes floating-point NEON vectors.
  - **C Runtime Shims (`c-runtime-shims.ts`)**: Traps standard C library calls (`malloc`, `free`, `sin`, `cos`, `printf`, `memcpy`) and routes them directly to host memory for native execution speed.
- **In-Browser C Compilation Worker (`wasm-compiler-worker.ts`)**:
  - Compiles FMI C99 source code into sandboxed WebAssembly modules on the fly directly inside browser WebWorkers.
  - Eliminates the need for server-side GCC/Clang compilation infrastructure when simulating customer models in the browser.

### FMI 3.0 Layered Standard for Electromagnetic Transients (`fmi-ls-emt`)

Standard FMI Co-Simulation exchanges explicit inputs/outputs across step boundaries, introducing a one-timestep ($\Delta t$) delay that destabilizes stiff power-system switching and inverter-based resource (IBR) models. Through `@modelscript/exchange` (`fmi-ls-emt.ts`), ModelScript implements the **`org.fmi-standard.fmi-ls-emt`** FMI 3.0 layered standard for **simultaneous Dommel Norton-companion nodal stamping**:

- **Manifest Annotation (`modelDescription.xml`)**: Declares `<Annotation type="org.fmi-standard.fmi-ls-emt">` with `<EmtCompanion version="1.0" supportsHalfStepCda="..." supportsNewtonIteration="..."/>` and `<EmtTerminal>` bindings (`terminalName`, `phases`, `vNodeVar`, `gEqVar`, `iHistVar`).
- **Two-Phase Nodal Protocol**:
  1. **Pre-Solve (`stampCompanion(tSec, dtSec)`)**: Stamps the `phases x phases` companion conductance matrix `gEq` (Siemens) and history current vector `iHist` (Amperes) into the global nodal matrix $G \cdot v = I_{\text{hist}}$.
  2. **Post-Solve (`doStep(tSec, dtSec, vNode)`)**: Feeds solved terminal bus voltages `vNode` (Volts) back into the FMU or WASM companion to advance internal trapezoidal/integrator states without 1-step delay.
- **WebAssembly Companion ABI**: Supports compiled AssemblyScript/C companions exporting `<name>_init(paramsPtr, count)`, `<name>_stampCompanion(t, dt, gPtr, iPtr)`, and `<name>_doStep(t, dt, vPtr)` for native speed in both Node.js and browser Web Workers.
- **Additional FMI 3.0 Layered Standards & Certification**: `@modelscript/exchange/fmu` also implements **FMI-LS-BUS** (`fmi-ls-bus.ts` for CAN, LIN, FlexRay, and Ethernet frame manifests), **FMI-LS-RMS** (`fmi-ls-rms.ts` for phasor power systems), **IEEE P3743** (`packages/exchange/src/p3743/`), **CIGRE TB 881** (`cigre-tb881-abi.ts`), `certified-wam-fmu.ts`, and `hil-wrappers.ts`.

---

## 2. System Structure and Parameterization (SSP 1.0 & SSV 1.0)

ModelScript natively parses, lints (`SSP_*` and `SSV_*` rules), simulates, and packages **Modelica Association SSP 1.0** system containers:

| Extension | XML Namespace                                                  | Purpose                                                                                                                                                   |
| :-------- | :------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.ssp`    | ZIP Container                                                  | Bundles `SystemStructure.ssd`, `resources/*.fmu` components, parameter sets (`*.ssv`), and signal dictionaries (`*.ssm`).                                 |
| `.ssd`    | `http://ssp-standard.org/SSP1/SystemStructureDescription`      | Defines hierarchical system architectures, FMU component references, typed connectors, causal signal connections, and `<ssd:DefaultExperiment>` metadata. |
| `.ssv`    | `http://ssp-standard.org/SSP1/SystemStructureParameterValues`  | Externalizes parameter sets (`Real`, `Integer`, `Boolean`, `String`, `Enumeration`, and units) for variant management without recompiling FMUs.           |
| `.ssm`    | `http://ssp-standard.org/SSP1/SystemStructureParameterMapping` | Maps abstract parameter names in `.ssv` catalogs to concrete hierarchical component paths.                                                                |

```bash
# Lint an SSP architecture and its SSV parameter bindings
msx lint SystemStructure.ssd NominalParams.ssv

# Export a multi-project PSCAD workspace to an SSP 1.0 container
msx pscad export-ssp GridInterconnection.pswx -o GridInterconnection.ssp
```

---

## 3. Formal Verification Formats

The `msx export-formal` command translates SysML v2 models (constraints, requirements, and state machines) into three formal verification formats for external solvers and model checkers:

```bash
# Export constraints to SMT-LIB v2.6 for Z3 / cvc5 (logic auto-detected as QF_LRA or QF_NRA)
msx export-formal FlightControl.sysml --format smt2 -o fcs.smt2

# Export state machines to nuXmv with an extra safety invariant
msx export-formal FlightControl.sysml --format nuxmv --module FlightControl --invariants "altitude >= 0" -o fcs.smv

# Export assume-guarantee contracts to OCRA
msx export-formal FlightControl.sysml --format ocra -o fcs.oss
```

| Format Flag | Extension | Target Toolchains | Encoding Semantics                                                                                                                     |
| :---------- | :-------- | :---------------- | :------------------------------------------------------------------------------------------------------------------------------------- |
| `smt2`      | `.smt2`   | Z3, cvc5          | SMT-LIB v2.6 with a `set-logic` directive (`--logic QF_LRA\|QF_NRA\|QF_IDL\|ALL`) and optional `--minimize` / `--maximize` objectives. |
| `nuxmv`     | `.smv`    | nuXmv             | Symbolic transition system module with optional `INVARSPEC` (`--invariants`) and `LTLSPEC` (`--ltl`) properties.                       |
| `ocra`      | `.oss`    | OCRA              | Contract-based component specification; `--module` sets the top-level component name.                                                  |

---

## 4. CI/CD Quality Gates & Regulatory Compliance Dossiers

The `msx verify`, `msx dhf`, `msx dossier`, and `msx gatekeeper` commands serialize static diagnostics, formal proof certificates, grid interconnection scorecards, and requirement traceability matrices into industry-standard CI/CD and regulatory formats:

```bash
# SARIF v2.1.0 for GitHub Code Scanning / Azure DevOps Security Tab
msx verify system.mo --format sarif --report linter-report.sarif

# CTRF (Common Test Report Format) JSON for unified CI dashboards
msx verify system.mo --format ctrf --report ctrf-report.json

# JUnit XML for Jenkins, GitLab CI, and CircleCI test summaries
msx verify system.mo --format junit --report junit-report.xml

# FDA 21 CFR Part 820 / ISO 13485 / ISO 26262 Design History File (DHF) Dossier
msx verify system.mo --format dhf --report dossier.md
msx dhf export ./workspace --format markdown -o DHF_Dossier.md

# NERC RSAW & NIST OSCAL 1.1 compliance dossier with FERC CEII watermark & Ed25519 signature
msx dossier build plant-manifest.json --out plant-rsaw.md --key keys/ed25519.pem

# Automated 5-stage ISO / Transmission Planner Grid Code Gatekeeper scorecard
msx gatekeeper evaluate submission.zip --interconnection Western --mva 150 --kv 230 --out scorecard.json
```

| Format / Dossier                   | Schema / Standard                      | Key Payload Contents                                                                                                                                        |
| :--------------------------------- | :------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **SARIF** (`sarif`)                | OASIS SARIF v2.1.0                     | Rule descriptors (`M1000`–`M9910`, `S1001`–`S7006`), physical file locations (1-indexed line/column spans), severity levels, and counterexample code flows. |
| **CTRF** (`ctrf`)                  | CTRF v0.0.0 JSON                       | Standardized `results.summary` (`tests`, `passed`, `failed`, `skipped`) and per-property verification duration and witness traces.                          |
| **JUnit** (`junit`)                | JUnit XML                              | `<testsuites>` and `<testcase>` elements with `<failure>` stack traces for falsified invariants or lint errors.                                             |
| **DHF** (`dhf`)                    | FDA 21 CFR 820.30 / ISO 13485          | End-to-end Requirements Traceability Matrix (RTM), formal proof summaries, simulation verification evidence, and SHA-256 artifact integrity digests.        |
| **NERC RSAW / OSCAL** (`dossier`)  | NERC PRC-024-3 / MOD-026 / OSCAL 1.1.2 | Automated Reliability Standard Audit Worksheet (RSAW), NIST OSCAL Assessment Results JSON, FERC CEII header watermarks, and Ed25519 cryptographic tokens.   |
| **Grid Gatekeeper** (`gatekeeper`) | NERC MOD-032-1 / IEEE Std 2800-2022    | 5-stage interconnection screening scorecard (MOD-032 completeness, 20 s flat-start drift, weak-grid $\text{SCR}=1.5$, IEEE 2800 LVRT/HVRT, EMT-RMS parity). |

---

## 5. Systems Engineering & Requirements Interop (SysML v2, ReqIF, OSLC, OWL2)

ModelScript bridges descriptive MBSE specifications and semantic knowledge graphs with executable physics:

| Standard                         | Extensions / Media Types                                                  | CLI Command / API                                                                | Description                                                                                                                                                                         |
| :------------------------------- | :------------------------------------------------------------------------ | :------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **OMG SysML v2 / KerML**         | `.sysml`, `.kerml`, `application/json`                                    | `msx sysml <export\|import\|sync>` & REST `/api/v1/sysml2`                       | Textual SysML v2 notation and full **OMG Systems Modeling API and Services v2.0** REST compliance (`projects`, `commits`, `branches`, `tags`, `elements`, `relationships`).         |
| **OMG ReqIF 1.2**                | `.reqif`, `.reqifz`                                                       | `msx reqif <import\|export>`                                                     | Bidirectional mapping between DOORS/Polarion-compatible ReqIF `SPEC-OBJECT` / `SPEC-RELATION` hierarchies and SysML v2 `requirement def` / `satisfy` blocks.                        |
| **OASIS OSLC 3.0 & TRS 3.0**     | `.ttl`, `.jsonld`, `.rdf`                                                 | `msx oslc <export\|serve>`                                                       | Exposes requirements (`oslc_rm:Requirement`) and architecture resources (`oslc_am:Resource`) with Tracked Resource Set (TRS 3.0) incremental change logs and delegated UI previews. |
| **W3C OWL 2 / RDF / SPARQL 1.1** | `.owl` (Functional Syntax), `.ttl` (Turtle), `.nt` (N-Triples), `.jsonld` | `/api/v1/libraries/rdf`, `/api/v1/libraries/sparql`, MCP `query_ontology_sparql` | Extracts ontological axioms, executes OWL 2 RL forward-chaining reasoning, and answers SPARQL 1.1 queries over workspace models.                                                    |

---

## 6. Industrial Digital Twin & Open Hardware Packaging (DDP, AASX, OKH)

For manufacturing handover, Industry 4.0 asset integration, and open-source hardware certification, ModelScript supports three complementary packaging standards:

```bash
# Pack a workspace into an ISO/PAS 81346 Digital Data Package (.ddp)
msx ddp pack ./workspace -o PumpStation.ddp

# Convert a DDP archive into an IDTA Asset Administration Shell v3.0 (.aasx) package
msx ddp to-aasx PumpStation.ddp -o PumpStation.aasx
```

| Standard                      | Format / Endpoint                                  | Description                                                                                                                                                 |
| :---------------------------- | :------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ISO/PAS 81346 DDP**         | `.ddp` (ZIP + XML/JSON)                            | Structures multi-domain engineering deliverables by function (`=`), product (`-`), and location (`+`) reference designation aspect trees.                   |
| **IDTA AAS v3.0**             | `.aasx` (Open Packaging Conventions) & `?lens=aas` | Packages Asset Administration Shells containing standardized `Nameplate`, `TechnicalData`, `HandoverDocumentation`, and `SimulationModels` (FMU) submodels. |
| **DIN SPEC 3105 / OSHWA OKH** | `okh.json` / `okh.toml` & `?lens=okh`              | Generates Open Know-How (OKH v1.0) manifests detailing bill of materials (BOM), CAD/ECAD design files, manufacturing tolerances, and SPDX licenses.         |

---

## 7. CAD, ECAD & Multi-Physics CAE Formats (STEP, CSG, OpenUSD, Gerber, SU2, CalculiX)

`@modelscript/cad` and the polyglot language plugins provide direct geometric, scene-graph, and mesh interoperability:

| Domain                          | Format / Standard                                                                                                                                        | Extensions                                                      | Capabilities                                                                                                                                                                                   |
| :------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **3D B-Rep CAD**                | **ISO 10303-21 STEP** (AP203 / AP214 / AP242)                                                                                                            | `.stp`, `.step`                                                 | Native GLR parser for `DATA` entity graphs (`ADVANCED_FACE`, `B_SPLINE_SURFACE_WITH_KNOTS`, `MANIFOLD_SOLID_BREP`, `PRODUCT_DEFINITION`) and OpenCASCADE B-Rep export.                         |
| **Parametric CSG & Meshes**     | **OpenSCAD**, **STL**, **OBJ**, **glTF 2.0 / GLB**                                                                                                       | `.scad`, `.stl`, `.obj`, `.gltf`, `.glb`                        | Evaluates `.scad` scripts and Modelica `Visualizers` (`msx csg`) into watertight boundary-representation solids, 3D formal verification overlays, and glTF 2.0 web assets.                     |
| **3D Scene Graph & Physics**    | **Pixar OpenUSD (`UsdPhysics` & `UsdShade`)**                                                                                                            | `.usda`, `.usdc`, `.usdz`                                       | Parses and exports hierarchical `Xform`/`Mesh` prims, `PhysicsRigidBodyAPI` mass/inertia, joints, PBR materials, and 3D reachability-tube / SOS barrier-shell overlays.                        |
| **ECAD / PCB Manufacturing**    | **Gerber RS-274X / X2**, **Excellon**, **IPC-2581 (Import & Export)**, **ODB++**, **EDIF**, **IDX / ProSTEP EDMD**, **Specctra DSN**, **Centroid / PnP** | `.gbr`, `.gtl`, `.gbl`, `.drl`, `.xml`, `.idx`, `.dsn`, `.edif` | Parses aperture definitions (`%ADD...*%`), copper traces, solder mask layers, NC drill coordinates, IPC-2581B/C import/export, ODB++, Specctra autorouting, and IDX mechanical-ECAD co-design. |
| **3D Visual & Robotics Meshes** | **VRML**, **COLLADA (`.dae`)**                                                                                                                           | `.wrl`, `.dae`                                                  | Imports VRML and COLLADA articulated mesh geometry (`parseColladaMesh`) for robotics/URDF scene construction.                                                                                  |
| **CFD (Fluid Dynamics)**        | **SU2- & OpenFOAM-Compatible**, **CGNS / VTK**                                                                                                           | `.cfg`, `.su2`, `.vtk`                                          | Parses and validates SU2 solver configurations (`SOLVER=RANS`, boundary markers, CFL schedules) and unstructured finite-volume meshes (`NDIME=`, `NELEM=`, `NPOIN=`).                          |
| **FEA (Structural / Thermal)**  | **CalculiX- & Abaqus-Compatible**, **NASTRAN-Compatible BDF**                                                                                            | `.inp`, `.bdf`, `.frd`                                          | Parses `*NODE`, `*ELEMENT`, `*MATERIAL`, `*ELASTIC`, `*STEP`, and `*BOUNDARY` decks for thermo-mechanical ROM extraction and stress verification.                                              |

---

## 8. Power Systems, Grid Interconnect & Electronics (PSCAD, PSS/E, PowerFactory, PSLF, CGMES, OpenDSS, SPICE)

| Format                     | Extensions                    | CLI / Tooling                                                                                                              | Capabilities                                                                                                                                                                                                       |
| :------------------------- | :---------------------------- | :------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **PSCAD EMT**              | `.pscx`, `.pswx`, `.psmx`     | `msx pscad <lint\|diagram\|sim\|verify-ieee2800\|export-modelica\|export-ssp>`                                             | Parses hierarchical XML schematics, Blackbox/CSMF control blocks, transmission line segments, and executes nodal admittance EMT simulation and IEEE Std 2800-2022 compliance checks.                               |
| **Siemens PSS/E**          | `.raw`, `.dyr`, `.seq`        | `msx psse <inspect\|lint\|solve\|n1\|n11\|modes\|fault\|cct\|opf\|cpf\|verify-nerc\|to-modelica>`                          | Parses v33/v34/v35 power flow and dynamic records (`GENROU`, `REGCA1`, `REECA1`, `REPCA1`), runs AC/DC power flow, $N-1$ contingency screening, and exports OpenIPSL Modelica.                                     |
| **DIgSILENT PowerFactory** | `.dz`, `.pfd`, `.xml`, `.dsl` | `msx powerfactory <inspect\|diagram\|solve\|fault\|modes\|dlr\|harmonics\|qdsl\|opf\|gridcode\|to-psse\|to-modelica>`      | Compiles `.dz`/`.pfd`/`.xml` network tables (`ElmTerm`, `ElmSym`, `ElmLne`) and `.dsl` control blocks (`ElmComp`, `BlkDef`) for power flow, short-circuit fault, modal, harmonic, QDSL, and Modelica/PSS/E export. |
| **GE Vernova PSLF**        | `.epc`, `.dyd`                | `msx pslf <inspect\|summary\|lint\|solve\|to-psse\|from-psse>`                                                             | Parses WECC power flow (`.epc`) and dynamic model libraries (`.dyd`), executes WECC disturbance ride-through and oscillatory damping studies, and converts to/from PSS/E & Modelica.                               |
| **ENTSO-E CIM / CGMES**    | `.xml`, `.rdf`                | `msx cgmes <inspect\|lint\|solve\|to-psse\|to-modelica>`                                                                   | Parses IEC 61970-600-2 CGMES v2.4.15 / v3.0 `EQ`, `SSH`, `TP`, `SV`, and `DY` RDF/XML profiles, runs multi-island AC power flow, and lowers directly to `DAEBuilder` and Modelica.                                 |
| **EPRI OpenDSS**           | `.dss`                        | `msx opendss <inspect\|lint\|powerflow\|ybus\|opf\|fault\|harmonics\|hosting-capacity\|flisr\|to-modelica>`                | Solves unbalanced 3-phase multi-wire distribution networks, IEEE 1547 DER hosting capacity, smart-inverter Volt-VAR droop, FLISR restoration, and harmonics.                                                       |
| **SPICE & Verilog-A**      | `.sp`, `.cir`, `.net`, `.va`  | `msx spice <op\|tran\|ac\|lint\|to-modelica>`, `msx verilog-a <inspect\|lint\|to-modelica\|to-spice\|to-dae>`, `msx align` | Bi-directionally maps SPICE netlists and compact semiconductor device equations (`I(p,n) <+ ...`, `ddt()`) to `Modelica.Electrical.Analog` / `Spice3` components.                                                  |

---

## 9. Surrogate Modeling & Machine Learning (ONNX, C99, Modelica ROM)

The `msx surrogate` pipeline exports trained Reduced-Order Models (MLP neural networks, multivariate polynomials, and Radial Basis Functions) with embedded domain-validity guardrails:

```bash
# Train an MLP surrogate and export ONNX, standalone C99, and pure Modelica (.mo) simultaneously
msx surrogate Compressor compressor.mo \
  --inputs "rpm,pressureRatio" \
  --input-bounds "rpm:1000:12000,pressureRatio:1.1:4.5" \
  --outputs "massFlow,efficiency" \
  --format all \
  --out-file build/compressor_rom
```

- **ONNX (`.onnx`)**: Serializes weights, biases, input normalization scalers, and activation layers (`Tanh`, `ReLU`, `GELU`) as a standard ONNX protobuf graph for deployment in ONNX Runtime, TensorRT, or PyTorch. Can also be imported via `--from-onnx`.
- **Standalone ANSI C99 (`.c` / `.h`)**: Zero-dependency static C inference function with compile-time weight arrays and bounding-box extrapolation flags for embedded MCU deployment.
- **Modelica Block (`.mo`)**: Self-contained Modelica `block` containing pure matrix/vector equations, `isExtrapolating` boolean output port, and `assert()` guardrails.

---

## 10. Simulation Trajectories & Scientific Data (CSV, JSON, MAT v4, HDF5, Parquet)

Simulation and Monte Carlo runners (`msx simulate`, `msx mc`, and Cloud HPC workers) produce structured time-series outputs:

```bash
# Export standard RFC 4180 CSV trajectory
msx simulate DC_Motor motor.mo --stop-time 5.0 --format csv > trajectory.csv

# Export structured JSON trajectory with variable metadata and solver statistics
msx simulate DC_Motor motor.mo --stop-time 5.0 --format json > trajectory.json
```

| Format                      | Source / Consumer                                                      | Description                                                                                                                                                                                             |
| :-------------------------- | :--------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **CSV (`.csv`)**            | `msx simulate --format csv`, `msx mc --format csv`, `@modelscript/csv` | Leading monotonic `time` column followed by state, derivative (`der(...)`), and algebraic variable columns; directly consumable by `Modelica.Blocks.Tables.CombiTimeTable` and `msl-comparison-runner`. |
| **JSON (`.json`)**          | `msx simulate --format json`, `msx mc --format json`                   | Contains `time: number[]`, `signals: Record<string, number[]>`, `units: Record<string, string>`, `events`, and solver convergence telemetry.                                                            |
| **MATLAB Level 4 (`.mat`)** | OpenModelica / Dymola compatibility                                    | Dual-matrix (`Aclass`, `name`, `description`, `dataInfo`, `data_1` parameters, `data_2` trajectories) binary format for legacy post-processing scripts.                                                 |
| **Apache Parquet & HDF5**   | Cloud HPC (`msx cloud download`) & Digital Twin Archive                | Columnar Zstandard-compressed trajectory storage for multi-gigabyte Monte Carlo ensembles and long-horizon operational twin logs.                                                                       |
| **ASAM MDF4 & MCAP**        | `@modelscript/exchange` (`mdf4_reader.ts`, `mcap_reader.ts`)           | Automotive measurement data format (MDF4 `.mf4`) and robotics/ROS telemetry container (`.mcap`) readers for hardware-in-the-loop replay and calibration.                                                |
| **MLCommons Croissant**     | `@modelscript/exchange` (`croissant-adapter.ts`)                       | Standardized Croissant JSON-LD dataset metadata export for engineering simulation and RLVR training corpora.                                                                                            |

---

## 11. Interactive Notebooks & Visual Diagrams (`.monb`, SVG, HTML)

| Artifact                                              | Producer                                                                | Description                                                                                                                                                                                            |
| :---------------------------------------------------- | :---------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ModelScript Notebook (`.monb`)**                    | VS Code / Studio (`modelscript-notebook`)                               | JSON document format interleaving GitHub-Flavored Markdown + KaTeX cells with executable `.mo`, `.sysml`, and `.msx` cells and inline interactive Plotly/SVG simulation outputs.                       |
| **Vector Diagrams (`.svg`)**                          | `msx render`, `msx pscad diagram`, `msx pr-diff --format visual-svg`    | Standalone, CSS-styled SVG schematics with ELK orthogonal port routing, Modelica `Icon`/`Diagram` coordinate graphics, SysML v2 BDD/IBD/State/Activity compartments, and dark/blueprint theme support. |
| **Interactive Diff & Benchmark Dashboards (`.html`)** | `msx pr-diff --format visual-html`, `npm run test:msl -- --report-html` | Self-contained, dark-mode HTML reports with pan/zoom SVG diff overlays and interactive trajectory error charts.                                                                                        |

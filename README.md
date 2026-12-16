<div align="center"><b>بِسْمِ اللَّهِ الرَّحْمَٰنِ الرَّحِيمِ</b></div>
<div align="center">In the name of Allah, the Compassionate, the Merciful</div>

<div align="center">
  <h1>
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./apps/docs/docs/public/ms-logo-on-dark.png" />
      <source media="(prefers-color-scheme: light)" srcset="./apps/docs/docs/public/ms-logo.png" />
      <img alt="ModelScript logo" src="./apps/docs/docs/public/ms-logo.png" height="128" />
    </picture>
  </h1>

  <p><strong>Web-native, open-source neuro-symbolic engineering intelligence — compilation, simulation, formal verification, and a computable digital thread.</strong></p>

  <p>
    <a href="https://github.com/modelscript/modelscript/actions/workflows/ci.yml"><img src="https://github.com/modelscript/modelscript/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI/CD" /></a>
    <a href="./COPYING"><img src="https://img.shields.io/badge/license-AGPL--3.0--or--later-blue" alt="License: AGPL-3.0-or-later" /></a>
    <a href="https://modelscript.org/languages/overview"><img src="https://img.shields.io/badge/formats-256%20clean--room-10b981" alt="256 Clean-Room Formats" /></a>
    <a href="https://ghcr.io/modelscript/api-ce"><img src="https://img.shields.io/badge/ghcr.io-api--ce-blue?logo=docker" alt="Docker API CE" /></a>
    <a href="https://ghcr.io/modelscript/web"><img src="https://img.shields.io/badge/ghcr.io-web-blue?logo=docker" alt="Docker Web" /></a>
    <a href="https://ghcr.io/modelscript/appliance"><img src="https://img.shields.io/badge/ghcr.io-appliance-indigo?logo=docker" alt="Docker Appliance" /></a>
  </p>

  <p>
    <a href="https://modelscript.org">Website</a> ·
    <a href="https://modelscript.net/editor">Browser Editor</a> ·
    <a href="https://modelscript.net/studio">Studio IDE</a> ·
    <a href="https://modelscript.org/guide/introduction">Documentation</a> ·
    <a href="https://modelscript.org/blog/2026-12-07-introducing-modelscript">Blog</a>
  </p>
</div>

---

Engineering systems span requirements, multiphysics, power grids, electronics, 3D geometry, and unstructured specifications, yet those artifacts usually remain trapped inside disconnected desktop suites and heavyweight PLM middleware. **ModelScript** is a **Web-native neuro-symbolic engineering intelligence** platform unifying **251 engineering formats**, **94 clean-room standard libraries**, **cross-language links**, and **unstructured data** into a single computable digital thread: ahead-of-time GLR parsers, incremental workspace indexing, continuous/hybrid DAE and EMT solvers, B-Rep CAD/ECAD/CAM kernels, and a **26-domain formal verification engine** covering units, ontologies, continuous reachability, and 3D clearances.

Designed to run locally with **zero middleware required**, ModelScript delivers the same deterministic engine across three surfaces:

- **IDE** _(Browser & VS Code)_ — Draft models, inspect schematics and 3D CAD, trace cross-language links, debug simulations, and work with compiler-grounded AI.
- **CLI** _(`msx` & CI/CD)_ — Compile, simulate, run formal verification gates, export FMI 2.0/3.0 FMUs, STEP geometry, and SARIF dossiers, and drive 4-gate datasets and RLVR pipelines.
- **API** _(Optional Middleware)_ — Scale local workflows into shared middleware with **GraphQL & SPARQL 1.1** digital-thread graphs, OWL 2 / SHACL reasoning, SysML v2 REST, unstructured-to-formal ingestion, and **285 MCP tools**.

<p align="center">
  <a href="https://modelscript.org/blog/2026-12-07-introducing-modelscript">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./apps/docs/docs/public/blog/assets/2026-12-07-introducing-modelscript/robot-arm-dark.webp" />
      <source media="(prefers-color-scheme: light)" srcset="./apps/docs/docs/public/blog/assets/2026-12-07-introducing-modelscript/robot-arm-light.webp" />
      <img alt="ModelScript workbench showing a 3-DOF Modelica-compatible robot arm schematic, simulation plot, and 3D WebGL view running in browser WebAssembly" src="./apps/docs/docs/public/blog/assets/2026-12-07-introducing-modelscript/robot-arm-light.webp" width="880" />
    </picture>
  </a>
  <br />
  <sub><em>3-DOF Modelica-compatible robot arm compiled, simulated, and rendered in 3D WebGL locally in browser WebAssembly.</em></sub>
</p>

---

## Capabilities

| Area                                      | What It Covers                                                                                                                                                                                                                                                                                                         |
| :---------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Parsing, Linting & Standard Libraries** | Native WebAssembly GLR parsers, incremental workspace indexing, 3,244 static lint rules across 251 cataloged formats, and 94 built-in clean-room standard libraries (including Modelica-compatible Standard Library components, power-system dynamic models, Simulink-compatible blocks, and process unit operations). |
| **Simulation & Numerical Solvers**        | Continuous and hybrid DAE integration (Sundials CVODE/IDA, DOPRI5, explicit/implicit Runge-Kutta), electromagnetic transient (EMT) microgrid simulation, power-flow analysis, SPICE circuit solving, and local finite-element/fluid studies.                                                                           |
| **Cross-Domain Verification**             | Dimensional consistency checks, assume-guarantee contract checking, continuous reachability flowpipes, abstract-interpretation checks, 3D clearance/tolerance analysis, and IEEE 2800 / regulatory compliance checks coordinated across 26 domain verifiers.                                                           |
| **Editors & Visualization**               | Browser-based code/diagram workbench (`modelscript.net/editor`), VS Code desktop and Web extension (`@modelscript/ide-client`), auto-laid-out schematics, 3D CAD/CAE viewports, and an equation-level simulation debugger.                                                                                             |
| **Interoperability & Export**             | FMI 2.0/3.0 FMU import and export, SSP system packaging, STEP B-Rep geometry export, C99/DLL hardware-in-the-loop targets, SARIF/CTRF CI reports, ReqIF/OSLC/SysML v2-compatible API bridges, and Design History File (DHF) reports.                                                                                   |
| **Agent & ML Tooling**                    | Model Context Protocol server (`@modelscript/mcp`, 285 tools), validated dataset compilation (`msx ml-dataset`), headless RL evaluation server (`msx rlvr-serve` and Python SDK), and browser WebGPU small-language-model tooling.                                                                                     |

---

## Quickstart

### Browser & Containers

- **[Browser Editor](https://modelscript.net/editor)** — Edit, lint, simulate, and inspect schematics in WebAssembly without installing local tools.
- **[ModelScript Studio](https://modelscript.net/studio)** — Browser VS Code workbench with schematic views, plots, 3D viewports, and simulation debugging.
- **Docker** — Pre-built container images are published on GHCR; see [Docker Deployment](#docker-deployment).

### Build & Run from Source

Prerequisites: **Node.js >= 24** (`.nvmrc`), **pnpm** (via Corepack), and **Git**. (`emsdk` is not required; parsers compile to WebAssembly through Node build scripts.)

```bash
git clone https://github.com/modelscript/modelscript.git
cd modelscript
pnpm install
pnpm run build
```

Run these commands against the bundled example workspaces in [`packages/examples/`](./packages/examples/):

```bash
# 1. Verify cross-domain requirements and contracts across Modelica-compatible and SysML v2-compatible models
npx msx verify packages/examples/drone-reachability/modelica/DroneSimulation.mo \
  packages/examples/drone-reachability/sysml/drone_specs.sysml

# 2. Flatten and simulate Modelica-compatible dynamics (JSON output)
npx msx compile DroneSimulation packages/examples/drone-reachability/modelica/DroneSimulation.mo
npx msx simulate DroneSimulation packages/examples/drone-reachability/modelica/DroneSimulation.mo \
  --stop-time 10 --solver dopri5 --format json

# 3. Lint, simulate, and check IEEE 2800 compliance on a PSCAD-compatible microgrid
npx msx pscad lint packages/examples/pscad-microgrid/Microgrid_IBR.pscx
npx msx pscad sim packages/examples/pscad-microgrid/Microgrid_IBR.pscx --step=20us --tstop=0.25
npx msx pscad verify-ieee2800 packages/examples/pscad-microgrid/Microgrid_IBR.pscx

# 4. Export SVGs, STEP geometry, FMI 3.0 FMUs, and design history documentation
npx msx render DroneSimulation packages/examples/drone-reachability/modelica/DroneSimulation.mo > diagram.svg
npx msx polyglot project packages/examples/drone-reachability/cad/drone.scad --target step --out drone.step
npx msx fmu DroneSimulation packages/examples/drone-reachability/modelica/DroneSimulation.mo \
  --fmi-version 3 --output DroneSimulation.fmu
npx msx dhf export packages/examples/drone-reachability --format markdown -o Drone_DHF.md

# 5. Compile verified dataset shards or start the headless RL evaluation server
npx msx ml-dataset compile packages/examples/drone-reachability --out-dir .modelscript/datasets
npx msx rlvr-serve --port 8765 --workers 4
```

<details>
<summary><strong>Start the local web stack &amp; VS Code extension build</strong></summary>

```bash
# Launch API (http://localhost:3001) + Web (http://localhost:3000)
pnpm run dev

# Launch the VitePress documentation site separately
pnpm run dev:docs

# Build and package the standalone VS Code extension (.vsix)
pnpm run build:ide:extension
pnpm run package:ide:extension

# Optional: download browser-local WebLLM weights (Qwen3-0.6B, ~350 MB)
pnpm --filter @modelscript/ide run download-model
```

</details>

---

## Architecture

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./apps/docs/docs/public/architecture-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./apps/docs/docs/public/architecture-light.svg" />
    <img alt="ModelScript architecture diagram showing WebAssembly parsers, incremental query engine, ontology store, multi-theory verifier, linear-memory DAE arena, hardware/FMU export, and execution surfaces" src="./apps/docs/docs/public/architecture-light.svg" width="960" />
  </picture>
  <br />
  <sub><em>High-level compilation, verification, simulation, export, and deployment architecture (declared in <a href="./scripts/build/architecture-diagram.json"><code>scripts/build/architecture-diagram.json</code></a> and rendered via <a href="./scripts/build/render-architecture-svg.ts"><code>scripts/build/render-architecture-svg.ts</code></a>).</em></sub>
</p>

### 1. Compilation & Linear-Memory Pipeline

Language grammars under `languages/` are compiled ahead-of-time by `@modelscript/dsl` into WebAssembly GLR parsers. Parsed concrete syntax trees remain in flat linear memory and feed a Salsa-style incremental query layer and symbol table across files. Models are lowered directly into a struct-of-arrays equation/variable arena without constructing heavy intermediate wrapper objects, allowing the same solver pipeline and 94 built-in standard libraries to run in browser WebWorkers, Node.js, or native workers.

### 2. Cross-Domain Synchronization & Verification

Relationships across formats (`SysML v2`, `Modelica`, `STEP`, `URDF`, `KiCad`, power-grid decks) are maintained with declarative Triple Graph Grammars (checked statically via critical-pair analysis) and requirement traceability links. System-wide invariants are checked by a multi-theory coordinator ([`packages/runtime/README.md`](./packages/runtime/README.md)) that exchanges equality constraints, bounds, and conflict clauses across 26 domain verifiers covering units, ontologies, intervals, abstract domains, continuous reachability, 3D geometry clearance, and electrical/structural domain rules.

### 3. Execution Surfaces

The same underlying compiler and verification core powers multiple delivery targets:

- **Browser & Embedded Views:** Runs directly inside client WebWorkers for interactive editing, schematics, simulation plots, and 3D inspection.
- **CLI & CI Pipelines:** Headless `msx` commands produce SARIF/CTRF reports, FMUs, STEP files, and compliance dossiers without GUI dependencies.
- **IDE & AI Integrations:** Language Server Protocol (`@modelscript/lsp`), VS Code extension, and MCP server (`@modelscript/mcp`).
- **Self-Hosted & Air-Gapped Deployments:** Docker Compose configurations for federated community instances or offline enterprise intranets (`ee/`).

---

## Supported Languages & Formats (256 Languages)

<!-- BEGIN:LANGUAGES -->

ModelScript compiles **256 documented engineering languages and industrial formats** under `languages/` via native WebAssembly GLR parsers, linear-memory CST arenas, static linters (**3,244 rules**), and direct `DAEBuilder` lowering.

> **Maturity Tiers** (enforced in `package.json#modelscript.tier` via `pnpm run lint:manifests` and audited via `pnpm run audit:languages`; currently **0 Beta**, **24 Alpha**, **232 Pre-Alpha**):
>
> - **`Beta`** — Externally conformance-certified (`modelscript.betaCertified: true`) with ≥ 100 test files and ≥ 500 test cases across all 6 hardened pillars.
> - **`Alpha`** — Domain-complete across all 6 hardened pillars (native parser, static domain linter, `DAEBuilder`/solver lowering, numerical benchmarks, zero-GC arena, and LSP services) with ≥ 10k `src/` LOC and ≥ 10 test files (or curated priority coverage with ≥ 8 test files).
> - **`Pre-Alpha`** — Native parser and DAE/arena lowering undergoing 6-pillar verification.

### Flagship Alpha Languages (24)

| Language                                                                       | Extensions                                             | Domain                                                 | Lint Rules | Capabilities                                                                                            |
| :----------------------------------------------------------------------------- | :----------------------------------------------------- | :----------------------------------------------------- | ---------: | :------------------------------------------------------------------------------------------------------ |
| **Modelica-compat**<br>[`languages/modelica/`](./languages/modelica/)          | `.mo`                                                  | Core, Systems Engineering & Optimization               |        334 | Acausal multi-domain physics _(GLR · DAE · Sim · → DAE, C, FMU)_                                        |
| **AMPL-compat**<br>[`languages/ampl/`](./languages/ampl/)                      | `.mod`, `.dat`, `.run`, `.nl`, `.mps`                  | Core, Systems Engineering & Optimization               |         19 | Mathematical programming & optimization (LP, MILP, NLP) _(GLR · DAE · Sim · → Modelica, DAE, ASL .nl)_  |
| **SysML v2-compat / KerML**<br>[`languages/sysml2/`](./languages/sysml2/)      | `.sysml`                                               | Core, Systems Engineering & Optimization               |        121 | Systems architecture & requirements _(GLR · Sim · → Modelica, ReqIF)_                                   |
| **ReqIF**<br>[`languages/reqif/`](./languages/reqif/)                          | `.reqif`                                               | Core, Systems Engineering & Optimization               |         13 | Requirements interchange & contract entailment _(GLR · → SysML v2, Modelica)_                           |
| **OWL2**<br>[`languages/owl2/`](./languages/owl2/)                             | `.owl`                                                 | Core, Systems Engineering & Optimization               |         24 | Ontologies & description-logic reasoning _(GLR · → SPARQL, SysML v2)_                                   |
| **STEP (ISO 10303)**<br>[`languages/step/`](./languages/step/)                 | `.step`                                                | 3D CAD, BIM, Metrology & Continuum Physics             |         14 | B-Rep CAD assemblies & AP242 PMI _(GLR · → Modelica, CSG)_                                              |
| **IFC (ISO 16739)**<br>[`languages/ifc/`](./languages/ifc/)                    | `.ifc`, `.ifcspf`                                      | 3D CAD, BIM, Metrology & Continuum Physics             |         22 | BIM geometry, IDS/Z3 code compliance, 4D/5D/6D & multi-physics _(GLR · DAE)_                            |
| **QIF (ISO 23952)**<br>[`languages/qif/`](./languages/qif/)                    | `.qif`                                                 | 3D CAD, BIM, Metrology & Continuum Physics             |         13 | ASME Y14.5 / ISO 1101 GD&T metrology & SPC capability _(GLR · DAE · → SysML v2, Modelica, STEP)_        |
| **OpenSCAD**<br>[`languages/scad/`](./languages/scad/)                         | `.scad`                                                | 3D CAD, BIM, Metrology & Continuum Physics             |         13 | Parametric constructive solid geometry _(GLR · → CSG, STEP)_                                            |
| **OpenUSD-compat**<br>[`languages/usd/`](./languages/usd/)                     | `.usd / .usda / .usdz`                                 | 3D CAD, BIM, Metrology & Continuum Physics             |          7 | Universal Scene Description 3D stages & UsdPhysics digital twins _(GLR · DAE · → STEP, URDF, Modelica)_ |
| **C**<br>[`languages/c/`](./languages/c/)                                      | `.c`                                                   | Heritage, Telemetry, Data Formats & Digital Humanities |         34 | Numerical & embedded C integration _(GLR · DAE · Sim · → Modelica)_                                     |
| **Fortran**<br>[`languages/fortran/`](./languages/fortran/)                    | `.f90`                                                 | Heritage, Telemetry, Data Formats & Digital Humanities |         34 | Legacy scientific subroutines _(GLR · DAE · Sim)_                                                       |
| **PSCAD-compat / EMTDC**<br>[`languages/pscad/`](./languages/pscad/)           | `.pscx`                                                | Power & Energy Grids                                   |         55 | Electromagnetic transients (EMT) _(GLR · Sim · → Modelica, SSP)_                                        |
| **PSS/E-compat**<br>[`languages/psse/`](./languages/psse/)                     | `.raw`, `.dyr`                                         | Power & Energy Grids                                   |         90 | Transmission power flow & transient stability _(GLR · DAE · Sim · → Modelica)_                          |
| **OLGA-compat**<br>[`languages/olga/`](./languages/olga/)                      | `.opi`, `.genkey`                                      | Oil, Gas & Subsurface                                  |         13 | Transient multiphase flow assurance _(GLR · DAE · Sim · → Modelica)_                                    |
| **SPICE**<br>[`languages/spice/`](./languages/spice/)                          | `.cir`                                                 | Electronics, EDA & Semiconductors                      |         13 | Analog circuit simulation _(GLR · DAE · Sim · → Modelica, ECAD)_                                        |
| **KiCad ECAD**<br>[`languages/kicad/`](./languages/kicad/)                     | `.kicad_pcb`, `.kicad_sch`, `.kicad_sym`, `.kicad_mod` | Electronics, EDA & Semiconductors                      |         21 | PCB layouts, schematics, footprints & DRC/DFM verification _(GLR · DAE · → SPICE)_                      |
| **URDF / Xacro**<br>[`languages/urdf/`](./languages/urdf/)                     | `.urdf`                                                | Robotics & Autonomy                                    |         14 | Robot kinematics & dynamics _(GLR · DAE · Sim · → Modelica, SIMPACK, MSC Adams)_                        |
| **Verilog-compat (IEEE 1364)**<br>[`languages/verilog/`](./languages/verilog/) | `.v`                                                   | Electronics, EDA & Semiconductors                      |          9 | IEEE 1364 4-state event-driven RTL & gate-level simulation _(GLR · DAE · Sim)_                          |
| **GDSII**<br>[`languages/gdsii/`](./languages/gdsii/)                          | `.gds`                                                 | Electronics, EDA & Semiconductors                      |         12 | Calma GDSII binary stream & GDT IC mask layout & DRC _(GLR · DAE)_                                      |
| **CIDOC-CRM**<br>[`languages/cidoc-crm/`](./languages/cidoc-crm/)              | `.crm`                                                 | Heritage, Telemetry, Data Formats & Digital Humanities |          9 | ISO 21127 cultural heritage conceptual reference model & events _(GLR)_                                 |
| **CoNLL-U**<br>[`languages/conllu/`](./languages/conllu/)                      | `.conllu`                                              | Heritage, Telemetry, Data Formats & Digital Humanities |          7 | Universal Dependencies morphological & syntactic treebank format _(GLR)_                                |
| **TEI P5 / EpiDoc**<br>[`languages/tei/`](./languages/tei/)                    | `.tei`                                                 | Heritage, Telemetry, Data Formats & Digital Humanities |          7 | Text Encoding Initiative scholarly editions & standoff markup _(GLR)_                                   |
| **MEI XML**<br>[`languages/mei/`](./languages/mei/)                            | `.mei`                                                 | Heritage, Telemetry, Data Formats & Digital Humanities |          8 | Music Encoding Initiative XML scores, meter & counterpoint lints _(GLR)_                                |

### Complete Catalog by Domain (251 Languages)

<details open>
<summary><strong>Core, Systems Engineering & Optimization (30)</strong> — Modelica-compat, AMPL-compat, SysML v2-compat / KerML, ReqIF, …</summary>

| Language                                                                         | Extensions                            |  Maturity   | Domain & Capabilities                                                                                                                         |
| :------------------------------------------------------------------------------- | :------------------------------------ | :---------: | :-------------------------------------------------------------------------------------------------------------------------------------------- |
| **Modelica-compat**<br>[`languages/modelica/`](./languages/modelica/)            | `.mo`                                 |   `Alpha`   | Acausal multi-domain physics _(WASM GLR · Lint (334) · DAE Arena · Simulate · Projections: DAE, C, FMU)_                                      |
| **AMPL-compat**<br>[`languages/ampl/`](./languages/ampl/)                        | `.mod`, `.dat`, `.run`, `.nl`, `.mps` |   `Alpha`   | Mathematical programming & optimization (LP, MILP, NLP) _(WASM GLR · Lint (19) · DAE Arena · Simulate · Projections: Modelica, DAE, ASL .nl)_ |
| **SysML v2-compat / KerML**<br>[`languages/sysml2/`](./languages/sysml2/)        | `.sysml`                              |   `Alpha`   | Systems architecture & requirements _(WASM GLR · Lint (121) · Simulate · Projections: Modelica, ReqIF)_                                       |
| **ReqIF**<br>[`languages/reqif/`](./languages/reqif/)                            | `.reqif`                              |   `Alpha`   | Requirements interchange & contract entailment _(WASM GLR · Lint (13) · Projections: SysML v2, Modelica)_                                     |
| **MagicDraw / Cameo-compat**<br>[`languages/magicdraw/`](./languages/magicdraw/) | `.mdzip`                              | `Pre-Alpha` | SysML 1.x / UML 2.x archive inspection, diagrams & SysML v2 migration _(WASM GLR · Lint (14) · DAE Arena · Projections: SysML v2, Modelica)_  |
| **NIST OSCAL**<br>[`languages/oscal/`](./languages/oscal/)                       | `.oscal.json`                         | `Pre-Alpha` | Cyber-physical security controls & SP 800-53 assessment _(WASM GLR · Lint (13) · Projections: SysML v2, ReqIF)_                               |
| **SSP**<br>[`languages/ssp/`](./languages/ssp/)                                  | `.ssp`                                | `Pre-Alpha` | FMU system structure & parameterization _(WASM GLR · Lint (18) · DAE Arena · Projections: FMU, Modelica)_                                     |
| **OWL2**<br>[`languages/owl2/`](./languages/owl2/)                               | `.owl`                                |   `Alpha`   | Ontologies & description-logic reasoning _(WASM GLR · Lint (24) · Projections: SPARQL, SysML v2)_                                             |
| **SPARQL 1.1**<br>[`languages/sparql/`](./languages/sparql/)                     | `.rq`, `.sparql`                      | `Pre-Alpha` | RDF knowledge-graph & digital-thread semantic queries _(WASM GLR · Lint (5))_                                                                 |
| **ACSL**<br>[`languages/acsl/`](./languages/acsl/)                               | `.csl`                                | `Pre-Alpha` | Advanced Continuous Simulation Language (1975) ODE/hybrid solver _(WASM GLR · Lint (14) · DAE Arena · Simulate)_                              |
| **CSMP / CSSL-67**<br>[`languages/csmp/`](./languages/csmp/)                     | `.csmp`                               | `Pre-Alpha` | IBM System/360 continuous ODE modeling & topological sorting _(WASM GLR · Lint (15) · DAE Arena · Simulate)_                                  |
| **DYNAMO**<br>[`languages/dynamo/`](./languages/dynamo/)                         | `.dyn`                                | `Pre-Alpha` | MIT System Dynamics stock-flow & feedback modeling _(WASM GLR · Lint (7) · DAE Arena · Simulate)_                                             |
| **GPSS**<br>[`languages/gpss/`](./languages/gpss/)                               | `.gps`                                | `Pre-Alpha` | IBM General Purpose Simulation System transaction-flow DES _(WASM GLR · Lint (17) · DAE Arena · Simulate)_                                    |
| **SIMSCRIPT II.5-compat**<br>[`languages/simscript/`](./languages/simscript/)    | `.sim`                                | `Pre-Alpha` | RAND process/entity/resource discrete-event simulation _(WASM GLR · Lint (13) · DAE Arena · Simulate)_                                        |
| **SLAM II-compat**<br>[`languages/slam/`](./languages/slam/)                     | `.slam`                               | `Pre-Alpha` | Combined discrete-event network & continuous ODE simulation _(WASM GLR · Lint (14) · DAE Arena · Simulate)_                                   |
| **GAMS-compat**<br>[`languages/gams/`](./languages/gams/)                        | `.gms`                                | `Pre-Alpha` | General Algebraic Modeling System LP/MILP/NLP optimization _(WASM GLR · Lint (15) · DAE Arena · Simulate)_                                    |
| **MPS-compat**<br>[`languages/mps/`](./languages/mps/)                           | `.mps`                                | `Pre-Alpha` | Fixed & free Mathematical Programming System LP/MILP/QP _(WASM GLR · Lint (20) · DAE Arena · Simulate)_                                       |
| **CPLEX LP / LINDO-compat**<br>[`languages/cplex-lp/`](./languages/cplex-lp/)    | `.lp`                                 | `Pre-Alpha` | Algebraic LP/MILP/QP optimization & simplex/B&B solver _(WASM GLR · Lint (12) · DAE Arena · Simulate)_                                        |
| **NetCDF Classic / CDL**<br>[`languages/netcdf/`](./languages/netcdf/)           | `.cdl`                                | `Pre-Alpha` | Unidata self-describing scientific arrays, CF linting & heatmap viewer _(WASM GLR · Lint (18) · DAE Arena)_                                   |
| **NCSA HDF4**<br>[`languages/hdf4/`](./languages/hdf4/)                          | `.hdf`                                | `Pre-Alpha` | Hierarchical Data Format v4 Vgroup/SDS binary codec & heatmap viewer _(WASM GLR · Lint (17) · DAE Arena)_                                     |
| **ALGOL 60**<br>[`languages/algol60/`](./languages/algol60/)                     | `.alg`                                | `Pre-Alpha` | Historical ALGOL 60 block-structured numerical algorithms _(WASM GLR · Lint (8) · DAE Arena)_                                                 |
| **APL**<br>[`languages/apl/`](./languages/apl/)                                  | `.apl`                                | `Pre-Alpha` | Interactive array-oriented mathematical notation & tensor kernels _(WASM GLR · Lint (7) · DAE Arena)_                                         |
| **Bond Graph**<br>[`languages/bondgraph/`](./languages/bondgraph/)               | `.bg`                                 | `Pre-Alpha` | Multi-domain power-port bond graph causality & state-space DAE _(WASM GLR · Lint (8) · DAE Arena)_                                            |
| **GASP IV**<br>[`languages/gasp4/`](./languages/gasp4/)                          | `.g4`                                 | `Pre-Alpha` | Combined continuous and discrete-event simulation language _(WASM GLR · Lint (7) · DAE Arena)_                                                |
| **Common Lisp**<br>[`languages/lisp/`](./languages/lisp/)                        | `.lisp`                               | `Pre-Alpha` | Symbolic computation, S-expression macros & CAD/AI scripting _(WASM GLR · Lint (9) · DAE Arena)_                                              |
| **MATLAB / Octave-compat**<br>[`languages/matlab/`](./languages/matlab/)         | `.m`                                  | `Pre-Alpha` | Matrix-oriented numerical computing, control & signal scripts _(WASM GLR · Lint (10) · DAE Arena)_                                            |
| **MIMIC**<br>[`languages/mimic/`](./languages/mimic/)                            | `.mim`                                | `Pre-Alpha` | Early continuous-system differential equation simulation language _(WASM GLR · Lint (7) · DAE Arena)_                                         |
| **Omola**<br>[`languages/omola/`](./languages/omola/)                            | `.omo`                                | `Pre-Alpha` | Object-oriented modeling language precursor to Modelica _(WASM GLR · Lint (9) · DAE Arena)_                                                   |
| **Plankalkül**<br>[`languages/plankalkul/`](./languages/plankalkul/)             | `.pk`                                 | `Pre-Alpha` | Konrad Zuse's historical algorithmic & relational specification _(WASM GLR · Lint (8) · DAE Arena)_                                           |
| **Simula 67**<br>[`languages/simula67/`](./languages/simula67/)                  | `.sim`                                | `Pre-Alpha` | Object-oriented discrete-event process simulation language _(WASM GLR · Lint (11) · DAE Arena)_                                               |

</details>

<details>
<summary><strong>Power & Energy Grids (25)</strong> — PSCAD-compat / EMTDC, PSS/E-compat, PowerFactory-compat, PSLF-compat, …</summary>

| Language                                                                          | Extensions                     |  Maturity   | Domain & Capabilities                                                                                                                         |
| :-------------------------------------------------------------------------------- | :----------------------------- | :---------: | :-------------------------------------------------------------------------------------------------------------------------------------------- |
| **PSCAD-compat / EMTDC**<br>[`languages/pscad/`](./languages/pscad/)              | `.pscx`                        |   `Alpha`   | Electromagnetic transients (EMT) _(WASM GLR · Lint (55) · Simulate · Projections: Modelica, SSP)_                                             |
| **PSS/E-compat**<br>[`languages/psse/`](./languages/psse/)                        | `.raw`, `.dyr`                 |   `Alpha`   | Transmission power flow & transient stability _(WASM GLR · Lint (90) · DAE Arena · Simulate · Projections: Modelica)_                         |
| **PowerFactory-compat**<br>[`languages/powerfactory/`](./languages/powerfactory/) | `.dz`, `.pfd`, `.dsl`          | `Pre-Alpha` | Node-breaker power flow, IEC 60909 short-circuit & RMS/EMT _(WASM GLR · Lint (6) · DAE Arena · Simulate · Projections: PSS/E, Modelica, DAE)_ |
| **PSLF-compat**<br>[`languages/pslf/`](./languages/pslf/)                         | `.epc`, `.dyd`                 | `Pre-Alpha` | WECC bulk transmission power flow & dynamic models _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: PSS/E, Modelica, DAE)_        |
| **CIM / CGMES**<br>[`languages/cgmes/`](./languages/cgmes/)                       | `.xml`, `.rdf`                 | `Pre-Alpha` | ENTSO-E IEC 61970 transmission grid exchange & topology _(WASM GLR · Lint (10) · Simulate · Projections: PSS/E, Modelica)_                    |
| **OpenDSS**<br>[`languages/opendss/`](./languages/opendss/)                       | `.dss`                         | `Pre-Alpha` | Unbalanced distribution & DER hosting _(WASM GLR · Lint (13) · DAE Arena · Simulate · Projections: Modelica)_                                 |
| **OCPP**<br>[`languages/ocpp/`](./languages/ocpp/)                                | `.ocpp`, `.json`               | `Pre-Alpha` | EV smart charging & transformer load management _(WASM GLR · Lint (5) · DAE Arena · Simulate · Projections: Modelica, DAE)_                   |
| **OpenADR**<br>[`languages/openadr/`](./languages/openadr/)                       | `.oadr`, `.xml`, `.json`       | `Pre-Alpha` | Automated demand response & peak shaving _(WASM GLR · Lint (4) · DAE Arena · Simulate · Projections: Modelica, DAE)_                          |
| **LBNL TOUGH**<br>[`languages/tough/`](./languages/tough/)                        | `.tgh`, `.dat`                 | `Pre-Alpha` | Geothermal reservoir & wellbore flashing thermodynamics _(WASM GLR · Lint (5) · DAE Arena · Simulate · Projections: Modelica, DAE)_           |
| **MATPOWER**<br>[`languages/matpower/`](./languages/matpower/)                    | `.m`                           | `Pre-Alpha` | Power flow & optimal power flow (OPF) _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: PSS/E)_                                    |
| **IEEE COMTRADE**<br>[`languages/comtrade/`](./languages/comtrade/)               | `.cfg`, `.dat`, `.cff`         | `Pre-Alpha` | Digital fault recorder & transient disturbance analysis _(WASM GLR · Lint (5) · DAE Arena)_                                                   |
| **IEC 61850 SCL**<br>[`languages/scl/`](./languages/scl/)                         | `.scd`, `.cid`, `.ssd`, `.xml` | `Pre-Alpha` | Substation automation, GOOSE & Sampled Values dataflow _(WASM GLR · Lint (6) · DAE Arena)_                                                    |
| **ATP-EMTP**<br>[`languages/atp/`](./languages/atp/)                              | `.atp`, `.dat`                 | `Pre-Alpha` | Electromagnetic transient program card decks _(WASM GLR · Lint (4) · DAE Arena · Simulate)_                                                   |
| **IEEE 1815 / DNP3**<br>[`languages/dnp3/`](./languages/dnp3/)                    | `.xml`, `.json`, `.dnp3`       | `Pre-Alpha` | Utility digital twin & SCADA deadband telemetry _(WASM GLR · Lint (4) · DAE Arena)_                                                           |
| **OneLiner / CAPE-compat**<br>[`languages/oneliner/`](./languages/oneliner/)      | `.olx`, `.dxt`                 | `Pre-Alpha` | Short-circuit fault currents & TOC protection coordination _(WASM GLR · Lint (4) · DAE Arena)_                                                |
| **SEL-compat Relay Settings**<br>[`languages/sel/`](./languages/sel/)             | `.rdb`, `.rcf`, `.sel`, `.txt` | `Pre-Alpha` | Protective relay settings, SELogic & 50/51/21 protection _(WASM GLR · Lint (4) · DAE Arena)_                                                  |
| **IEEE C37.118 Synchrophasor**<br>[`languages/c37118/`](./languages/c37118/)      | `.c37118`, `.pmu`              | `Pre-Alpha` | Synchrophasor PMU streaming telemetry & wide-area monitoring _(WASM GLR · Lint (6) · DAE Arena)_                                              |
| **CYME-compat**<br>[`languages/cyme/`](./languages/cyme/)                         | `.sxst`, `.cyme`               | `Pre-Alpha` | Distribution network load flow, hosting capacity & protection _(WASM GLR · Lint (6) · DAE Arena)_                                             |
| **GridLAB-D**<br>[`languages/gridlabd/`](./languages/gridlabd/)                   | `.glm`                         | `Pre-Alpha` | Agent-based distribution grid & transactive energy simulation _(WASM GLR · Lint (10) · DAE Arena)_                                            |
| **IEC 60870-5-104**<br>[`languages/iec104/`](./languages/iec104/)                 | `.iec104`, `.104`              | `Pre-Alpha` | Substation telecontrol & SCADA protocol telemetry _(WASM GLR · Lint (7) · DAE Arena)_                                                         |
| **PLS-CADD-compat**<br>[`languages/plscadd/`](./languages/plscadd/)               | `.pol`, `.loa`, `.plscadd`     | `Pre-Alpha` | Overhead transmission line sag-tension & structure clearances _(WASM GLR · Lint (6) · DAE Arena)_                                             |
| **PowerWorld-compat**<br>[`languages/powerworld/`](./languages/powerworld/)       | `.aux`, `.cdf`                 | `Pre-Alpha` | Transmission power flow, contingency screening & OPF _(WASM GLR · Lint (7) · DAE Arena)_                                                      |
| **PyPSA**<br>[`languages/pypsa/`](./languages/pypsa/)                             | `.pypsa`, `.pypsa.json`        | `Pre-Alpha` | Sector-coupled power & energy system capacity expansion _(WASM GLR · Lint (7) · DAE Arena)_                                                   |
| **RTDS / RSCAD-compat**<br>[`languages/rtds/`](./languages/rtds/)                 | `.dft`, `.rtds`                | `Pre-Alpha` | Real-time digital simulator EMT drafts & HIL models _(WASM GLR · Lint (6) · DAE Arena)_                                                       |
| **IEEE CDF & BPA IPF**<br>[`languages/ieee-cdf/`](./languages/ieee-cdf/)          | `.cdf`                         | `Pre-Alpha` | IEEE Common Data Format AC Newton-Raphson power flow _(WASM GLR · Lint (15) · DAE Arena · Simulate)_                                          |

</details>

<details>
<summary><strong>Electronics, EDA & Semiconductors (29)</strong> — SPICE, atopile, Zener, KiCad ECAD, …</summary>

| Language                                                                       | Extensions                                             |  Maturity   | Domain & Capabilities                                                                                                               |
| :----------------------------------------------------------------------------- | :----------------------------------------------------- | :---------: | :---------------------------------------------------------------------------------------------------------------------------------- |
| **SPICE**<br>[`languages/spice/`](./languages/spice/)                          | `.cir`                                                 |   `Alpha`   | Analog circuit simulation _(WASM GLR · Lint (13) · DAE Arena · Simulate · Projections: Modelica, ECAD)_                             |
| **atopile**<br>[`languages/atopile/`](./languages/atopile/)                    | `.ato`                                                 | `Pre-Alpha` | Code-first electronic hardware & PCB design _(WASM GLR · Lint (4) · DAE Arena)_                                                     |
| **Zener**<br>[`languages/zener/`](./languages/zener/)                          | `.zen`                                                 | `Pre-Alpha` | Diode Zener code-first electronic hardware & PCB design _(WASM GLR · Lint (8) · DAE Arena)_                                         |
| **KiCad ECAD**<br>[`languages/kicad/`](./languages/kicad/)                     | `.kicad_pcb`, `.kicad_sch`, `.kicad_sym`, `.kicad_mod` |   `Alpha`   | PCB layouts, schematics, footprints & DRC/DFM verification _(WASM GLR · Lint (21) · DAE Arena · Projections: SPICE)_                |
| **Verilog-A / AMS-compat**<br>[`languages/verilog-a/`](./languages/verilog-a/) | `.va`, `.vams`                                         | `Pre-Alpha` | Analog compact device models _(WASM GLR · Lint (10) · DAE Arena · Projections: Modelica, SPICE)_                                    |
| **IBIS**<br>[`languages/ibis/`](./languages/ibis/)                             | `.ibs`                                                 | `Pre-Alpha` | I/O buffer behavioral models _(WASM GLR · Lint (9) · DAE Arena · Simulate · Projections: Modelica)_                                 |
| **Touchstone**<br>[`languages/touchstone/`](./languages/touchstone/)           | `.sNp`                                                 | `Pre-Alpha` | RF & signal-integrity S-parameters _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: Modelica)_                          |
| **OpenROADM & OTDR (.sor)**<br>[`languages/optical/`](./languages/optical/)    | `.sor`                                                 | `Pre-Alpha` | OTDR trace analytics & DWDM transmission _(WASM GLR · Lint (7) · DAE Arena · Simulate · Projections: SysML v2, OWL2)_               |
| **NSMA WG16 & RAN Antenna**<br>[`languages/ran/`](./languages/ran/)            | `.adf`, `.pat`                                         | `Pre-Alpha` | Antenna 3D patterns, RF MPE safety & microwave links _(WASM GLR · Lint (5) · DAE Arena · Projections: SysML v2, OWL2)_              |
| **TIA-598-D Outside Plant**<br>[`languages/fiber/`](./languages/fiber/)        | `.geojson`                                             | `Pre-Alpha` | Fiber strand tracing, NESC pole loading & OTDR GIS fault location _(WASM GLR · Lint (6) · DAE Arena · Projections: SysML v2, OWL2)_ |
| **VHDL (IEEE 1076)**<br>[`languages/vhdl/`](./languages/vhdl/)                 | `.vhd`                                                 | `Pre-Alpha` | IEEE 1076-1987 9-value std_logic delta-cycle RTL simulation _(WASM GLR · Lint (16) · DAE Arena · Simulate)_                         |
| **Verilog-compat (IEEE 1364)**<br>[`languages/verilog/`](./languages/verilog/) | `.v`                                                   |   `Alpha`   | IEEE 1364 4-state event-driven RTL & gate-level simulation _(WASM GLR · Lint (9) · DAE Arena · Simulate)_                           |
| **SDL-88**<br>[`languages/sdl/`](./languages/sdl/)                             | `.sdl`                                                 | `Pre-Alpha` | ITU-T Z.100 communicating Extended Finite State Machines _(WASM GLR · Lint (16) · DAE Arena · Simulate)_                            |
| **EDIF 2.0.0**<br>[`languages/edif/`](./languages/edif/)                       | `.edf`                                                 | `Pre-Alpha` | Electronic Design Interchange Format hierarchical netlists _(WASM GLR · Lint (21) · DAE Arena · Simulate)_                          |
| **GDSII**<br>[`languages/gdsii/`](./languages/gdsii/)                          | `.gds`                                                 |   `Alpha`   | Calma GDSII binary stream & GDT IC mask layout & DRC _(WASM GLR · Lint (12) · DAE Arena)_                                           |
| **CIF 2.0**<br>[`languages/cif/`](./languages/cif/)                            | `.cif`                                                 | `Pre-Alpha` | Caltech Intermediate Form IC mask layout & MOSIS SCMOS DRC _(WASM GLR · Lint (16) · DAE Arena)_                                     |
| **Gerber RS-274-D/X**<br>[`languages/gerber/`](./languages/gerber/)            | `.gbr`                                                 | `Pre-Alpha` | PCB photoplotter aperture/arc/region geometry & IPC-2221 DFM _(WASM GLR · Lint (14) · DAE Arena)_                                   |
| **NEC-2**<br>[`languages/nec2/`](./languages/nec2/)                            | `.nec`                                                 | `Pre-Alpha` | LLNL thin-wire Method-of-Moments antenna impedance & gain _(WASM GLR · Lint (16) · DAE Arena · Simulate)_                           |
| **HEX-compat (Intel HEX)**<br>[`languages/ihex/`](./languages/ihex/)           | `.hex`                                                 | `Pre-Alpha` | I8/I16/I32HEX ROM images, CRC-32, memory-map & hex/ASCII dump viewer _(WASM GLR · Lint (17) · DAE Arena)_                           |
| **S-Record-compat**<br>[`languages/srec/`](./languages/srec/)                  | `.srec`                                                | `Pre-Alpha` | S0–S9 firmware images, memory-region & hex/ASCII dump viewer _(WASM GLR · Lint (9) · DAE Arena)_                                    |
| **JEDEC JESD3**<br>[`languages/jedec/`](./languages/jedec/)                    | `.jed`                                                 | `Pre-Alpha` | PAL/GAL fuse-maps, Boolean SOP extractor & fuse-matrix grid viewer _(WASM GLR · Lint (16) · DAE Arena)_                             |
| **ASN.1 (X.208 / X.680)**<br>[`languages/asn1/`](./languages/asn1/)            | `.asn1`                                                | `Pre-Alpha` | ASN.1 schemas, canonical BER/DER TLV codec & type-graph/TLV viewer _(WASM GLR · Lint (17) · DAE Arena)_                             |
| **Berkeley BLIF**<br>[`languages/blif/`](./languages/blif/)                    | `.blif`                                                | `Pre-Alpha` | Berkeley Logic Interchange Format gate-level netlists & FSMs _(WASM GLR · Lint (11) · DAE Arena)_                                   |
| **Excellon NC Drill**<br>[`languages/excellon/`](./languages/excellon/)        | `.drl`                                                 | `Pre-Alpha` | PCB CNC drill & routing coordinate files & tool tables _(WASM GLR · Lint (9) · DAE Arena)_                                          |
| **ANS Forth**<br>[`languages/forth/`](./languages/forth/)                      | `.fth`                                                 | `Pre-Alpha` | Stack-based embedded control & real-time instrumentation language _(WASM GLR · Lint (7) · DAE Arena)_                               |
| **LEF / DEF-compat**<br>[`languages/lef-def/`](./languages/lef-def/)           | `.lef`                                                 | `Pre-Alpha` | IC physical design library exchange & routed netlist layout _(WASM GLR · Lint (8) · DAE Arena)_                                     |
| **PALASM**<br>[`languages/palasm/`](./languages/palasm/)                       | `.pds`                                                 | `Pre-Alpha` | Programmable Array Logic Boolean equation & pinout compiler _(WASM GLR · Lint (8) · DAE Arena)_                                     |
| **SCPI (IEEE 488.2)**<br>[`languages/scpi/`](./languages/scpi/)                | `.scpi`                                                | `Pre-Alpha` | Standard Commands for Programmable Instruments test sequences _(WASM GLR · Lint (9) · DAE Arena)_                                   |
| **Zemax ZMX-compat**<br>[`languages/zemax/`](./languages/zemax/)               | `.zmx`                                                 | `Pre-Alpha` | Sequential optical prescription, paraxial ray tracing & lens data _(WASM GLR · Lint (10) · DAE Arena)_                              |

</details>

<details>
<summary><strong>3D CAD, BIM, Metrology & Continuum Physics (19)</strong> — STEP (ISO 10303), IFC (ISO 16739), QIF (ISO 23952), OpenSCAD, …</summary>

| Language                                                                             | Extensions             |  Maturity   | Domain & Capabilities                                                                                                                    |
| :----------------------------------------------------------------------------------- | :--------------------- | :---------: | :--------------------------------------------------------------------------------------------------------------------------------------- |
| **STEP (ISO 10303)**<br>[`languages/step/`](./languages/step/)                       | `.step`                |   `Alpha`   | B-Rep CAD assemblies & AP242 PMI _(WASM GLR · Lint (14) · Projections: Modelica, CSG)_                                                   |
| **IFC (ISO 16739)**<br>[`languages/ifc/`](./languages/ifc/)                          | `.ifc`, `.ifcspf`      |   `Alpha`   | BIM geometry, IDS/Z3 code compliance, 4D/5D/6D & multi-physics _(WASM GLR · Lint (22) · DAE Arena)_                                      |
| **QIF (ISO 23952)**<br>[`languages/qif/`](./languages/qif/)                          | `.qif`                 |   `Alpha`   | ASME Y14.5 / ISO 1101 GD&T metrology & SPC capability _(WASM GLR · Lint (13) · DAE Arena · Projections: SysML v2, Modelica, STEP)_       |
| **OpenSCAD**<br>[`languages/scad/`](./languages/scad/)                               | `.scad`                |   `Alpha`   | Parametric constructive solid geometry _(WASM GLR · Lint (13) · Projections: CSG, STEP)_                                                 |
| **CFD (SU2 / OpenFOAM-compat)**<br>[`languages/cfd/`](./languages/cfd/)              | `.su2`                 | `Pre-Alpha` | Computational fluid dynamics meshes _(WASM GLR · Lint (12) · DAE Arena · Simulate · Projections: Modelica)_                              |
| **FEA (CalculiX / Abaqus / NASTRAN-compat)**<br>[`languages/fea/`](./languages/fea/) | `.inp`                 | `Pre-Alpha` | Finite-element structural analysis _(WASM GLR · Lint (12) · DAE Arena · Simulate · Projections: Modelica)_                               |
| **OpenUSD-compat**<br>[`languages/usd/`](./languages/usd/)                           | `.usd / .usda / .usdz` |   `Alpha`   | Universal Scene Description 3D stages & UsdPhysics digital twins _(WASM GLR · Lint (7) · DAE Arena · Projections: STEP, URDF, Modelica)_ |
| **IGES 5.3**<br>[`languages/iges/`](./languages/iges/)                               | `.igs`                 | `Pre-Alpha` | Initial Graphics Exchange Specification NURBS & B-Rep CAD _(WASM GLR · Lint (20))_                                                       |
| **DXF-compat**<br>[`languages/dxf/`](./languages/dxf/)                               | `.dxf`                 | `Pre-Alpha` | Drawing Exchange Format 2D/3D CAD entities & INSERT blocks _(WASM GLR · Lint (20))_                                                      |
| **G-code / RS-274**<br>[`languages/gcode/`](./languages/gcode/)                      | `.gcode`               | `Pre-Alpha` | ISO 6983 CNC toolpath kinematics, canned cycles & cycle time _(WASM GLR · Lint (12) · DAE Arena)_                                        |
| **APT (ISO 4342)**<br>[`languages/apt/`](./languages/apt/)                           | `.apt`                 | `Pre-Alpha` | Automatically Programmed Tools analytic CLDATA toolpath solver _(WASM GLR · Lint (14) · DAE Arena)_                                      |
| **LS-DYNA / DYNA3D-compat**<br>[`languages/lsdyna/`](./languages/lsdyna/)            | `.k`                   | `Pre-Alpha` | Explicit dynamics finite-element keyword deck & CFL solver _(WASM GLR · Lint (23) · DAE Arena · Simulate)_                               |
| **APDL-compat**<br>[`languages/apdl/`](./languages/apdl/)                            | `.apdl`                | `Pre-Alpha` | Parametric Design Language macro expander & static/modal FEA _(WASM GLR · Lint (18) · DAE Arena · Simulate)_                             |
| **NASA PLOT3D**<br>[`languages/plot3d/`](./languages/plot3d/)                        | `.xyz`                 | `Pre-Alpha` | Multi-block structured CFD grid & conservative solution format _(WASM GLR · Lint (14) · DAE Arena)_                                      |
| **USGS DEM**<br>[`languages/usgs-dem/`](./languages/usgs-dem/)                       | `.dem`                 | `Pre-Alpha` | Digital Elevation Model slope/aspect, D8 flow & topographic map viewer _(WASM GLR · Lint (13) · DAE Arena)_                              |
| **STL-compat (3D Mesh)**<br>[`languages/stl/`](./languages/stl/)                     | `.stl`                 | `Pre-Alpha` | ASCII/Binary STL meshes, mass/inertia, manifold lints & 3D shaded viewer _(WASM GLR · Lint (13) · DAE Arena)_                            |
| **OBJ / MTL-compat**<br>[`languages/obj/`](./languages/obj/)                         | `.obj`                 | `Pre-Alpha` | 3D polygon meshes, MTL materials, CAD lowering & 3D shaded mesh viewer _(WASM GLR · Lint (10) · DAE Arena)_                              |
| **HP-GL / HP-GL/2**<br>[`languages/hpgl/`](./languages/hpgl/)                        | `.hpgl`                | `Pre-Alpha` | Vector plotter & CNC pen-movement graphics command stream _(WASM GLR · Lint (12) · DAE Arena)_                                           |
| **VTK Legacy**<br>[`languages/vtk/`](./languages/vtk/)                               | `.vtk`                 | `Pre-Alpha` | Visualization Toolkit unstructured/structured grids & field data _(WASM GLR · Lint (8) · DAE Arena)_                                     |

</details>

<details>
<summary><strong>Robotics & Autonomy (5)</strong> — URDF / Xacro, PLCopen-compat / IEC 61131-3, AutomationML-compat (IEC 62714), Adams-compat, …</summary>

| Language                                                                                      | Extensions |  Maturity   | Domain & Capabilities                                                                                                                      |
| :-------------------------------------------------------------------------------------------- | :--------- | :---------: | :----------------------------------------------------------------------------------------------------------------------------------------- |
| **URDF / Xacro**<br>[`languages/urdf/`](./languages/urdf/)                                    | `.urdf`    |   `Alpha`   | Robot kinematics & dynamics _(WASM GLR · Lint (14) · DAE Arena · Simulate · Projections: Modelica, SIMPACK, MSC Adams)_                    |
| **PLCopen-compat / IEC 61131-3**<br>[`languages/plcopen/`](./languages/plcopen/)              | `.st`      | `Pre-Alpha` | PLC control software _(WASM GLR · Lint (13) · DAE Arena · Simulate · Projections: Modelica, SysML v2)_                                     |
| **AutomationML-compat (IEC 62714)**<br>[`languages/automationml/`](./languages/automationml/) | `.aml`     | `Pre-Alpha` | CAEX mechatronic plant hierarchy & virtual commissioning _(WASM GLR · Lint (12) · DAE Arena · Projections: SSP, SysML v2, Modelica, URDF)_ |
| **Adams-compat**<br>[`languages/adams/`](./languages/adams/)                                  | `.adm`     | `Pre-Alpha` | Mechanical system dynamics _(WASM GLR · Lint (9) · DAE Arena · Simulate · Projections: Modelica, SIMPACK)_                                 |
| **SDFormat (Gazebo)**<br>[`languages/sdf/`](./languages/sdf/)                                 | `.sdf`     | `Pre-Alpha` | Simulation Description Format robots, sensors & physics worlds _(WASM GLR · Lint (9) · DAE Arena)_                                         |

</details>

<details>
<summary><strong>Automotive & Mobility (15)</strong> — AUTOSAR-compat, Simulink-compat, GT-SUITE-compat, ASAM OpenDRIVE, …</summary>

| Language                                                                        | Extensions      |  Maturity   | Domain & Capabilities                                                                                                       |
| :------------------------------------------------------------------------------ | :-------------- | :---------: | :-------------------------------------------------------------------------------------------------------------------------- |
| **AUTOSAR-compat**<br>[`languages/autosar/`](./languages/autosar/)              | `.arxml`        | `Pre-Alpha` | Classic & Adaptive software architecture _(WASM GLR · Lint (15) · DAE Arena · Simulate · Projections: Modelica, SysML v2)_  |
| **Simulink-compat**<br>[`languages/simulink/`](./languages/simulink/)           | `.slx`          | `Pre-Alpha` | Block diagrams & control systems _(WASM GLR · Lint (10) · DAE Arena · Projections: Modelica, DAE)_                          |
| **GT-SUITE-compat**<br>[`languages/gtsuite/`](./languages/gtsuite/)             | `.gtm`          | `Pre-Alpha` | Engine, powertrain & thermal flow _(WASM GLR · Lint (15) · DAE Arena · Simulate · Projections: Modelica, SysML v2, SSP)_    |
| **ASAM OpenDRIVE**<br>[`languages/opendrive/`](./languages/opendrive/)          | `.xodr`         | `Pre-Alpha` | Road network geometry _(WASM GLR · Lint (11) · DAE Arena · Projections: GENSYS)_                                            |
| **ASAM OpenSCENARIO**<br>[`languages/openscenario/`](./languages/openscenario/) | `.xosc`         | `Pre-Alpha` | Driving scenarios & RSS safety margins _(WASM GLR · Lint (13) · DAE Arena · Simulate · Projections: Modelica)_              |
| **ASAM OSI**<br>[`languages/asam-osi/`](./languages/asam-osi/)                  | `.osi`, `.json` | `Pre-Alpha` | Open Simulation Interface sensor & ground-truth streams _(WASM GLR · Lint (10) · DAE Arena)_                                |
| **CAN DBC-compat**<br>[`languages/can-dbc/`](./languages/can-dbc/)              | `.dbc`          | `Pre-Alpha` | CAN & CAN-FD bus frames, signals & DAE lowering _(WASM GLR · Lint (10) · DAE Arena)_                                        |
| **LIN LDF**<br>[`languages/lin-ldf/`](./languages/lin-ldf/)                     | `.ldf`          | `Pre-Alpha` | LIN bus nodes, frames, signals & encodings _(Lossless CST · Signal Bounds · BFO/IOF Correspondence)_                        |
| **ASAM A2L**<br>[`languages/a2l/`](./languages/a2l/)                            | `.a2l`          | `Pre-Alpha` | ASAP2 calibration measurements, characteristics & memory addresses _(Lossless Block CST · Range/Type Correspondence)_       |
| **WireViz Harness**<br>[`languages/wireviz/`](./languages/wireviz/)             | `.wireviz.yml`  | `Pre-Alpha` | Wiring harnesses, connectors, splices, 85 °C ampacity & ASIL isolation _(YAML CST · Pin/Protection/FFI TGG)_                |
| **KBL Harness**<br>[`languages/kbl/`](./languages/kbl/)                         | `.kbl`          | `Pre-Alpha` | VDA 4964 / KBL 2.4 harness cavities, wires & splices _(WASM XML CST · BFO/IOF Harness Correspondence)_                      |
| **VEC Harness**<br>[`languages/vec/`](./languages/vec/)                         | `.vec`          | `Pre-Alpha` | VEC Vehicle Electric Container harness geometry & signal roles _(WASM XML CST · BFO/IOF Harness Correspondence)_            |
| **MCAP**<br>[`languages/mcap/`](./languages/mcap/)                              | `.mcap`         | `Pre-Alpha` | ROS 2 bag binary logs, CDR decoding & STL monitoring _(WASM GLR · Lint (10) · DAE Arena)_                                   |
| **ASAM MDF4**<br>[`languages/mdf4/`](./languages/mdf4/)                         | `.mf4`, `.mdf`  | `Pre-Alpha` | Automotive measurement logs, CAN decoding & STL/DAE _(WASM GLR · Lint (10) · DAE Arena)_                                    |
| **GTFS**<br>[`languages/gtfs/`](./languages/gtfs/)                              | `.gtfs`, `.zip` | `Pre-Alpha` | Transit schedules & fleet electrification power _(WASM GLR · Lint (7) · DAE Arena · Simulate · Projections: Modelica, DAE)_ |

</details>

<details>
<summary><strong>Aerospace, Flight Dynamics & Controls (22)</strong> — JSBSim, NASA ROCETS, CCSDS, EASY5-compat, …</summary>

| Language                                                                           | Extensions |  Maturity   | Domain & Capabilities                                                                                                 |
| :--------------------------------------------------------------------------------- | :--------- | :---------: | :-------------------------------------------------------------------------------------------------------------------- |
| **JSBSim**<br>[`languages/jsbsim/`](./languages/jsbsim/)                           | `.xml`     | `Pre-Alpha` | 6-DOF flight dynamics _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: Modelica)_                         |
| **NASA ROCETS**<br>[`languages/rocets/`](./languages/rocets/)                      | `.roc`     | `Pre-Alpha` | Liquid rocket engine transients _(WASM GLR · Lint (14) · DAE Arena · Simulate · Projections: Modelica, SSP)_          |
| **CCSDS**<br>[`languages/ccsds/`](./languages/ccsds/)                              | `.xtce`    | `Pre-Alpha` | Astrodynamics & spacecraft telemetry _(WASM GLR · Lint (8) · DAE Arena · Simulate · Projections: Modelica, SysML v2)_ |
| **EASY5-compat**<br>[`languages/easy5/`](./languages/easy5/)                       | `.ez5`     | `Pre-Alpha` | Dynamic simulation & linear control _(WASM GLR · Lint (12) · DAE Arena · Projections: Modelica, SSP)_                 |
| **20-sim-compat**<br>[`languages/twentysim/`](./languages/twentysim/)              | `.emx`     | `Pre-Alpha` | Multi-domain Bond Graphs & SIDOPS simulation _(WASM GLR · Lint (8) · DAE Arena · Simulate · Projections: Modelica)_   |
| **ESL**<br>[`languages/esl/`](./languages/esl/)                                    | `.esl`     | `Pre-Alpha` | European Space Agency hybrid continuous/discrete simulation _(WASM GLR · Lint (7) · DAE Arena · Simulate)_            |
| **Lustre**<br>[`languages/lustre/`](./languages/lustre/)                           | `.lus`     | `Pre-Alpha` | Synchronous dataflow, clock calculus & formal observers _(WASM GLR · Lint (16) · DAE Arena · Simulate)_               |
| **Esterel**<br>[`languages/esterel/`](./languages/esterel/)                        | `.strl`    | `Pre-Alpha` | Synchronous imperative reactive systems & constructive semantics _(WASM GLR · Lint (18) · DAE Arena · Simulate)_      |
| **SINDA / FLUINT-compat**<br>[`languages/sinda/`](./languages/sinda/)              | `.sin`     | `Pre-Alpha` | NASA lumped-parameter thermal RC & radiation network solver _(WASM GLR · Lint (14) · DAE Arena · Simulate)_           |
| **TRASYS**<br>[`languages/trasys/`](./languages/trasys/)                           | `.tra`     | `Pre-Alpha` | NASA radiative view-factor & orbital solar/albedo/IR flux _(WASM GLR · Lint (14) · DAE Arena · Simulate)_             |
| **USAF Digital DATCOM**<br>[`languages/datcom/`](./languages/datcom/)              | `.dcm`     | `Pre-Alpha` | Semi-empirical aircraft stability & control derivatives _(WASM GLR · Lint (18) · DAE Arena · Simulate)_               |
| **NASA CEA**<br>[`languages/cea/`](./languages/cea/)                               | `.cea`     | `Pre-Alpha` | Gibbs free-energy chemical equilibrium & rocket Isp solver _(WASM GLR · Lint (20) · DAE Arena · Simulate)_            |
| **FITS 4.0**<br>[`languages/fits/`](./languages/fits/)                             | `.fits`    | `Pre-Alpha` | NASA/IAU Flexible Image Transport System HDU & WCS astrometry _(WASM GLR · Lint (16) · DAE Arena)_                    |
| **NASA CDF**<br>[`languages/nasa-cdf/`](./languages/nasa-cdf/)                     | `.skt`     | `Pre-Alpha` | Space-physics binary/skeleton telemetry, ISTP EPOCH & strip-chart viewer _(WASM GLR · Lint (19) · DAE Arena)_         |
| **ARINC 429**<br>[`languages/arinc429/`](./languages/arinc429/)                    | `.a429`    | `Pre-Alpha` | Commercial avionics 32-bit BNR/BCD bus codec & PFD instrument viewer _(WASM GLR · Lint (13) · DAE Arena)_             |
| **RINEX v2**<br>[`languages/rinex/`](./languages/rinex/)                           | `.obs`     | `Pre-Alpha` | GNSS OBS/NAV Keplerian ephemeris, 3D pseudorange fix & skyplot viewer _(WASM GLR · Lint (13) · DAE Arena · Simulate)_ |
| **IRIG 106 / TMATS**<br>[`languages/irig106/`](./languages/irig106/)               | `.tmats`   | `Pre-Alpha` | Flight-test PCM telemetry commutator & major/minor frame grid viewer _(WASM GLR · Lint (11) · DAE Arena)_             |
| **Ada 83/2012**<br>[`languages/ada/`](./languages/ada/)                            | `.adb`     | `Pre-Alpha` | Safety-critical Ada packages, tasks, contracts & DAE lowering _(WASM GLR · Lint (10) · DAE Arena)_                    |
| **MIT AVL**<br>[`languages/avl/`](./languages/avl/)                                | `.avl`     | `Pre-Alpha` | Athena Vortex Lattice aerodynamic stability & trim analysis _(WASM GLR · Lint (12) · DAE Arena)_                      |
| **NASA PDS3**<br>[`languages/pds3/`](./languages/pds3/)                            | `.lbl`     | `Pre-Alpha` | Planetary Data System v3 ODL metadata labels & spacecraft tables _(WASM GLR · Lint (10) · DAE Arena)_                 |
| **NAIF SPICE Kernels**<br>[`languages/spice-kernels/`](./languages/spice-kernels/) | `.tf`      | `Pre-Alpha` | NASA/JPL spacecraft ephemeris, frame & leapsecond text kernels _(WASM GLR · Lint (9) · DAE Arena)_                    |
| **NORAD TLE / 3LE**<br>[`languages/tle/`](./languages/tle/)                        | `.tle`     | `Pre-Alpha` | Two-Line Element orbital ephemeris & SGP4 propagation checks _(WASM GLR · Lint (8) · DAE Arena)_                      |

</details>

<details>
<summary><strong>Process, Fluids & Chemical Engineering (19)</strong> — Aspen-compat, gPROMS / PML-compat, Cantera, PHREEQC, …</summary>

| Language                                                                        | Extensions                     |  Maturity   | Domain & Capabilities                                                                                                              |
| :------------------------------------------------------------------------------ | :----------------------------- | :---------: | :--------------------------------------------------------------------------------------------------------------------------------- |
| **Aspen-compat**<br>[`languages/aspen/`](./languages/aspen/)                    | `.bkp`                         | `Pre-Alpha` | Chemical process flowsheets _(WASM GLR · Lint (18) · DAE Arena · Simulate · Projections: Modelica)_                                |
| **gPROMS / PML-compat**<br>[`languages/gproms/`](./languages/gproms/)           | `.gproms`                      | `Pre-Alpha` | Equation-oriented dynamic process & distributed PDEs _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: Modelica, DAE)_  |
| **Cantera**<br>[`languages/cantera/`](./languages/cantera/)                     | `.yaml`                        | `Pre-Alpha` | Gas-phase chemical kinetics & NASA-7 thermochemistry _(WASM GLR · Lint (13) · DAE Arena · Simulate · Projections: Modelica, DAE)_  |
| **PHREEQC**<br>[`languages/phreeqc/`](./languages/phreeqc/)                     | `.pqi`                         | `Pre-Alpha` | Aqueous geochemistry, speciation & mineral saturation _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: Modelica, DAE)_ |
| **SMILES / SDF**<br>[`languages/smiles/`](./languages/smiles/)                  | `.smi`                         | `Pre-Alpha` | Molecular graph parsing & Joback property estimation _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: SBML, OWL2)_     |
| **DEXPI / Proteus XML**<br>[`languages/dexpi/`](./languages/dexpi/)             | `.dexpi`, `.pid.xml`           | `Pre-Alpha` | Process plant P&ID equipment, piping topology & ISA-5.1 schematics _(WASM GLR · Lint (8) · DAE Arena)_                             |
| **ISA-88 BatchML**<br>[`languages/batchml/`](./languages/batchml/)              | `.batchml`, `.b2mml.xml`       | `Pre-Alpha` | B2MML master recipes, procedural state machines & equipment bindings _(WASM GLR · Lint (8) · DAE Arena)_                           |
| **DWSIM**<br>[`languages/dwsim/`](./languages/dwsim/)                           | `.dwxmz`, `.dwsim.xml`         | `Pre-Alpha` | Chemical process flowsheets, thermodynamic flash & DEXPI bridging _(WASM GLR · Lint (8) · DAE Arena)_                              |
| **ThermoML**<br>[`languages/thermoml/`](./languages/thermoml/)                  | `.thermoml`, `.tml.xml`        | `Pre-Alpha` | IUPAC experimental thermophysical & phase-equilibrium property XML _(WASM GLR · Lint (8) · DAE Arena)_                             |
| **LAMMPS**<br>[`languages/lammps/`](./languages/lammps/)                        | `.in`, `.lmp`, `.lammps`       | `Pre-Alpha` | Molecular dynamics input scripts, force fields & ensemble observables _(WASM GLR · Lint (7) · DAE Arena)_                          |
| **GROMACS**<br>[`languages/gromacs/`](./languages/gromacs/)                     | `.mdp`, `.top`, `.itp`         | `Pre-Alpha` | Biomolecular MD parameters, topologies & thermostat/barostat ODEs _(WASM GLR · Lint (8) · DAE Arena)_                              |
| **InChI / SMARTS / SMIRKS**<br>[`languages/inchi/`](./languages/inchi/)         | `.inchi`, `.smarts`, `.smirks` | `Pre-Alpha` | IUPAC layered chemical identifiers, substructure queries & reaction stoichiometry _(WASM GLR · Lint (8) · DAE Arena)_              |
| **CHEMKIN-compat**<br>[`languages/chemkin/`](./languages/chemkin/)              | `.ck`                          | `Pre-Alpha` | Sandia gas-phase chemical kinetics & NASA-7 combustion solver _(WASM GLR · Lint (12) · DAE Arena · Simulate)_                      |
| **Molfile / SDF-compat**<br>[`languages/molfile/`](./languages/molfile/)        | `.mol`                         | `Pre-Alpha` | V2000/V3000/SDF molecular graphs, SSSR rings & UFF energy _(WASM GLR · Lint (13) · DAE Arena · Simulate)_                          |
| **Gaussian-compat Input**<br>[`languages/gaussian/`](./languages/gaussian/)     | `.gjf`                         | `Pre-Alpha` | Quantum chemistry input, NeRF Z-matrix & vibrational modes _(WASM GLR · Lint (19) · DAE Arena · Simulate)_                         |
| **JCAMP-DX**<br>[`languages/jcamp-dx/`](./languages/jcamp-dx/)                  | `.jdx`                         | `Pre-Alpha` | IUPAC IR/NMR/MS ASDF/DIFDUP spectroscopy & interactive spectrum viewer _(WASM GLR · Lint (15) · DAE Arena)_                        |
| **IUCr Crystallographic CIF**<br>[`languages/iucr-cif/`](./languages/iucr-cif/) | `.mcif`                        | `Pre-Alpha` | STAR/CIF crystal structures, powder XRD simulator & 3D lattice viewer _(WASM GLR · Lint (14) · DAE Arena)_                         |
| **ASCEND**<br>[`languages/ascend/`](./languages/ascend/)                        | `.a4c`                         | `Pre-Alpha` | Declarative equation-based process & engineering modeling _(WASM GLR · Lint (8) · DAE Arena)_                                      |
| **GAMESS-US**<br>[`languages/gamess/`](./languages/gamess/)                     | `.inp`                         | `Pre-Alpha` | Ab-initio quantum chemistry deck parsing & molecular geometry _(WASM GLR · Lint (8) · DAE Arena)_                                  |

</details>

<details>
<summary><strong>Buildings, Civil Water & Infrastructure (18)</strong> — EnergyPlus, EPANET, EPA SWMM, USACE HEC-RAS, …</summary>

| Language                                                                | Extensions                      |  Maturity   | Domain & Capabilities                                                                                                       |
| :---------------------------------------------------------------------- | :------------------------------ | :---------: | :-------------------------------------------------------------------------------------------------------------------------- |
| **EnergyPlus**<br>[`languages/energyplus/`](./languages/energyplus/)    | `.idf`                          | `Pre-Alpha` | Building energy & HVAC _(WASM GLR · Lint (8) · DAE Arena · Simulate · Projections: Modelica)_                               |
| **EPANET**<br>[`languages/epanet/`](./languages/epanet/)                | `.inp`                          | `Pre-Alpha` | Pressurized water distribution _(WASM GLR · Lint (8) · DAE Arena · Simulate · Projections: Modelica)_                       |
| **EPA SWMM**<br>[`languages/swmm/`](./languages/swmm/)                  | `.inp`                          | `Pre-Alpha` | Stormwater & urban drainage _(WASM GLR · Lint (13) · DAE Arena · Simulate · Projections: Modelica)_                         |
| **USACE HEC-RAS**<br>[`languages/hec-ras/`](./languages/hec-ras/)       | `.g01`, `.g02`, `.rasgeo`       | `Pre-Alpha` | River basin & open-channel hydraulics _(WASM GLR · Lint (8) · DAE Arena · Simulate · Projections: Modelica, DAE)_           |
| **USGS MODFLOW**<br>[`languages/modflow/`](./languages/modflow/)        | `.dis`, `.dis6`, `.npf`, `.wel` | `Pre-Alpha` | Regional groundwater aquifers & 3D Darcy flow _(WASM GLR · Lint (6) · DAE Arena · Simulate · Projections: Modelica, DAE)_   |
| **EPA LandGEM**<br>[`languages/landgem/`](./languages/landgem/)         | `.landgem`, `.lfg`, `.biogas`   | `Pre-Alpha` | Solid waste methane decay & landfill biogas CHP _(WASM GLR · Lint (6) · DAE Arena · Simulate · Projections: Modelica, DAE)_ |
| **USACE HEC-HMS**<br>[`languages/hec-hms/`](./languages/hec-hms/)       | `.basin`, `.hms`                | `Pre-Alpha` | Precipitation runoff, SCS-CN excess & Muskingum routing _(WASM GLR · Lint (6) · DAE Arena)_                                 |
| **OGC WaterML 2.0**<br>[`languages/waterml/`](./languages/waterml/)     | `.waterml`, `.wml2`, `.xml`     | `Pre-Alpha` | Streamflow telemetry & stage-discharge rating curves _(WASM GLR · Lint (5) · DAE Arena)_                                    |
| **IWA Activated Sludge Models**<br>[`languages/asm/`](./languages/asm/) | `.asm`, `.bsm`, `.wrrf`         | `Pre-Alpha` | Biokinetics, Petersen matrix & Takács clarifier settling _(WASM GLR · Lint (5) · DAE Arena)_                                |
| **TRNSYS-compat**<br>[`languages/trnsys/`](./languages/trnsys/)         | `.dck`                          | `Pre-Alpha` | Transient solar, thermal storage & building component decks _(WASM GLR · Lint (13) · DAE Arena · Simulate)_                 |
| **DOE-2 BDL**<br>[`languages/doe2/`](./languages/doe2/)                 | `.bdl`                          | `Pre-Alpha` | LBNL Building Description Language envelope & HVAC load solver _(WASM GLR · Lint (15) · DAE Arena · Simulate)_              |
| **USACE HEC-1**<br>[`languages/hec1/`](./languages/hec1/)               | `.hc1`                          | `Pre-Alpha` | Flood hydrograph SCS CN, unit hydrograph & Muskingum routing _(WASM GLR · Lint (16) · DAE Arena · Simulate)_                |
| **USACE HEC-2**<br>[`languages/hec2/`](./languages/hec2/)               | `.hc2`                          | `Pre-Alpha` | 1D Standard Step open-channel water surface profile solver _(WASM GLR · Lint (12) · DAE Arena · Simulate)_                  |
| **WMO GRIB Ed. 1**<br>[`languages/grib/`](./languages/grib/)            | `.grb`                          | `Pre-Alpha` | Gridded binary meteorology, geostrophic wind & geographic heatmap viewer _(WASM GLR · Lint (17) · DAE Arena)_               |
| **WMO BUFR**<br>[`languages/bufr/`](./languages/bufr/)                  | `.bufr`                         | `Pre-Alpha` | Table-driven synoptic weather bit-streams & upper-air sounding viewer _(WASM GLR · Lint (14) · DAE Arena)_                  |
| **SAP IV / SAP2000-compat**<br>[`languages/sap/`](./languages/sap/)     | `.sap`                          | `Pre-Alpha` | Structural Analysis Program frame/shell finite-element decks _(WASM GLR · Lint (13) · DAE Arena)_                           |
| **ICES STRUDL**<br>[`languages/strudl/`](./languages/strudl/)           | `.strudl`                       | `Pre-Alpha` | MIT Structural Design Language truss, frame & load analysis _(WASM GLR · Lint (10) · DAE Arena)_                            |
| **OGC CityGML**<br>[`languages/citygml/`](./languages/citygml/)         | `.citygml`                      | `Pre-Alpha` | 3D urban & heritage BIM semantic city modeling and CAD projection _(WASM GLR · Lint (6))_                                   |

</details>

<details>
<summary><strong>Nuclear Energy & Thermal-Hydraulics (6)</strong> — RELAP5-3D-compat, MCNP, MELCOR, SCALE / KENO / ORIGEN, …</summary>

| Language                                                              | Extensions    |  Maturity   | Domain & Capabilities                                                                                         |
| :-------------------------------------------------------------------- | :------------ | :---------: | :------------------------------------------------------------------------------------------------------------ |
| **RELAP5-3D-compat**<br>[`languages/relap5/`](./languages/relap5/)    | `.r5`, `.inp` | `Pre-Alpha` | Reactor thermal-hydraulics & kinetics _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: Modelica)_ |
| **MCNP**<br>[`languages/mcnp/`](./languages/mcnp/)                    | `.mcnp`       | `Pre-Alpha` | Los Alamos Monte Carlo N-Particle CSG & k_eff transport _(WASM GLR · Lint (20) · DAE Arena · Simulate)_       |
| **MELCOR**<br>[`languages/melcor/`](./languages/melcor/)              | `.mel`        | `Pre-Alpha` | Sandia severe accident thermal-hydraulics & core degradation _(WASM GLR · Lint (18) · DAE Arena · Simulate)_  |
| **SCALE / KENO / ORIGEN**<br>[`languages/scale/`](./languages/scale/) | `.scale`      | `Pre-Alpha` | ORNL Bateman isotope depletion & KENO criticality geometry _(WASM GLR · Lint (18) · DAE Arena · Simulate)_    |
| **ENDF-6**<br>[`languages/endf6/`](./languages/endf6/)                | `.endf`       | `Pre-Alpha` | Evaluated nuclear cross-sections, Breit-Wigner resonances & log-log plot _(WASM GLR · Lint (18) · DAE Arena)_ |
| **ORNL ORIGEN**<br>[`languages/origen/`](./languages/origen/)         | `.ori`        | `Pre-Alpha` | Isotope generation, radioactive decay & nuclear depletion decks _(WASM GLR · Lint (8) · DAE Arena)_           |

</details>

<details>
<summary><strong>Oil, Gas & Subsurface (9)</strong> — OLGA-compat, PipelineStudio-compat, ECLIPSE-compat, INTERSECT, tNavigator, CMG, Nexus, CWLS LAS Well Logs, …</summary>

| Language                                                             | Extensions        |  Maturity   | Domain & Capabilities                                                                                                        |
| :------------------------------------------------------------------- | :---------------- | :---------: | :--------------------------------------------------------------------------------------------------------------------------- |
| **OLGA-compat**<br>[`languages/olga/`](./languages/olga/)            | `.opi`, `.genkey` |   `Alpha`   | Transient multiphase flow assurance _(WASM GLR · Lint (13) · DAE Arena · Simulate · Projections: Modelica)_                  |
| **PipelineStudio-compat**<br>[`languages/lps/`](./languages/lps/)    | `.lps`            | `Pre-Alpha` | Gas & liquid pipeline hydraulics _(WASM GLR · Lint (12) · DAE Arena · Simulate · Projections: Modelica, SysML v2)_           |
| **ECLIPSE-compat**<br>[`languages/eclipse/`](./languages/eclipse/)   | `.data`           |   `Alpha`   | Reservoir engineering _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: Modelica)_                                |
| **INTERSECT**<br>[`languages/intersect/`](./languages/intersect/)    | `.ixf`, `.ixpy`   |   `Alpha`   | SLB INTERSECT reservoir + IxPy field management _(WASM GLR · Lint (6) · DAE Arena · Simulate · Projections: Modelica)_       |
| **tNavigator**<br>[`languages/tnavigator/`](./languages/tnavigator/) | `.tnav`, `.data`  |   `Alpha`   | RFD tNavigator UQ & assisted history matching _(WASM GLR · Lint (6) · DAE Arena · Simulate · Projections: Modelica)_         |
| **CMG**<br>[`languages/cmg/`](./languages/cmg/)                      | `.dat`, `.cmg`    |   `Alpha`   | CMG IMEX / GEM / STARS fractured & thermal reservoir _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: Modelica)_ |
| **Nexus**<br>[`languages/nexus/`](./languages/nexus/)                | `.fcs`, `.nx`     |   `Alpha`   | Halliburton Nexus coupled surface–subsurface network _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: Modelica)_ |
| **CWLS LAS Well Logs**<br>[`languages/las/`](./languages/las/)       | `.las`            | `Pre-Alpha` | Petrophysical wireline well-log curves & formation evaluation _(WASM GLR · Lint (7))_                                        |
| **SEG-Y**<br>[`languages/segy/`](./languages/segy/)                  | `.sgy`            | `Pre-Alpha` | Geophysical seismic EBCDIC/IBM-float codec, NMO & FFT solver _(WASM GLR · Lint (12) · DAE Arena)_                            |

</details>

<details>
<summary><strong>Rail & Transit (2)</strong> — GENSYS-compat, SIMPACK-compat</summary>

| Language                                                           | Extensions |  Maturity   | Domain & Capabilities                                                                                         |
| :----------------------------------------------------------------- | :--------- | :---------: | :------------------------------------------------------------------------------------------------------------ |
| **GENSYS-compat**<br>[`languages/gensys/`](./languages/gensys/)    | `.calc`    | `Pre-Alpha` | Railway vehicle dynamics & track _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: Modelica, FMU)_ |
| **SIMPACK-compat**<br>[`languages/simpack/`](./languages/simpack/) | `.spck`    | `Pre-Alpha` | Spatial multibody dynamics _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: Modelica, FMU)_       |

</details>

<details>
<summary><strong>Marine & Offshore (2)</strong> — SIMA / SIMO / RIFLEX-compat, NMEA 0183</summary>

| Language                                                                  | Extensions |  Maturity   | Domain & Capabilities                                                                                                     |
| :------------------------------------------------------------------------ | :--------- | :---------: | :------------------------------------------------------------------------------------------------------------------------ |
| **SIMA / SIMO / RIFLEX-compat**<br>[`languages/sima/`](./languages/sima/) | `.sima`    | `Pre-Alpha` | Marine operations & riser dynamics _(WASM GLR · Lint (15) · DAE Arena · Simulate · Projections: Modelica, SSP, SysML v2)_ |
| **NMEA 0183**<br>[`languages/nmea0183/`](./languages/nmea0183/)           | `.nmea`    | `Pre-Alpha` | Marine/GPS ASCII telemetry, WGS-84 geodesy & track/skyplot viewer _(WASM GLR · Lint (14) · DAE Arena)_                    |

</details>

<details>
<summary><strong>Life Sciences, Chemistry, Biology & Medical (26)</strong> — SBML, Antimony, BioNetGen (BNGL), SBOL3, …</summary>

| Language                                                                        | Extensions                           |  Maturity   | Domain & Capabilities                                                                                                                            |
| :------------------------------------------------------------------------------ | :----------------------------------- | :---------: | :----------------------------------------------------------------------------------------------------------------------------------------------- |
| **SBML**<br>[`languages/sbml/`](./languages/sbml/)                              | `.sbml`                              | `Pre-Alpha` | Biochemical reaction networks _(WASM GLR · Lint (13) · DAE Arena · Simulate · Projections: Modelica)_                                            |
| **Antimony**<br>[`languages/antimony/`](./languages/antimony/)                  | `.ant`                               | `Pre-Alpha` | Modular human-readable systems biology models _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: SBML, Modelica)_                      |
| **BioNetGen (BNGL)**<br>[`languages/bngl/`](./languages/bngl/)                  | `.bngl`                              | `Pre-Alpha` | Rule-based multiprotein signaling & reaction expansion _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: SBML, Modelica)_             |
| **SBOL3**<br>[`languages/sbol/`](./languages/sbol/)                             | `.sbol`                              | `Pre-Alpha` | Synthetic biology genetic circuits & Hill kinetics _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: SBML, OWL2)_                     |
| **SED-ML**<br>[`languages/sedml/`](./languages/sedml/)                          | `.sedml`                             | `Pre-Alpha` | COMBINE reproducible simulation experiment protocols _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: SBML, Modelica)_               |
| **NMTRAN (NONMEM-compat)**<br>[`languages/nmtran/`](./languages/nmtran/)        | `.ctl`                               | `Pre-Alpha` | Clinical PK/PD compartmental dosing & exposure _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: Modelica, DAE)_                      |
| **MLXTRAN (Monolix-compat)**<br>[`languages/mlxtran/`](./languages/mlxtran/)    | `.mlxtran`                           | `Pre-Alpha` | Monolix-compatible PK/PD longitudinal & compartmental models _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: Modelica, DAE)_        |
| **PharmML**<br>[`languages/pharmml/`](./languages/pharmml/)                     | `.pharmml`, `.xml`                   | `Pre-Alpha` | DDMoRe NLME variability, structural PK/PD ODEs & trial designs _(WASM GLR · Lint (7) · DAE Arena)_                                               |
| **PDB / mmCIF**<br>[`languages/pdb/`](./languages/pdb/)                         | `.pdb`                               | `Pre-Alpha` | 3D protein structures, Ramachandran & GNM dynamics _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: SBML, OWL2)_                     |
| **PDBx / mmCIF**<br>[`languages/mmcif/`](./languages/mmcif/)                    | `.cif`, `.mmcif`                     | `Pre-Alpha` | Macromolecular crystallographic loop tables, radius of gyration & DAE observables _(WASM GLR · Lint (7) · DAE Arena)_                            |
| **COBRA / Escher**<br>[`languages/cobra/`](./languages/cobra/)                  | `.cobra.json`, `.escher.json`        | `Pre-Alpha` | Genome-scale metabolic reconstructions, flux bounds & stoichiometric ODEs _(WASM GLR · Lint (8) · DAE Arena)_                                    |
| **Kappa**<br>[`languages/kappa/`](./languages/kappa/)                           | `.ka`                                | `Pre-Alpha` | Site-graph rule-based biochemical signaling & mass-action ODE expansion _(WASM GLR · Lint (8) · DAE Arena)_                                      |
| **Autoprotocol**<br>[`languages/autoprotocol/`](./languages/autoprotocol/)      | `.ap.json`, `.autoprotocol.json`     | `Pre-Alpha` | Automated liquid-handling, thermocycling & container volume/thermal DAEs _(WASM GLR · Lint (7) · DAE Arena)_                                     |
| **Allotrope ASM**<br>[`languages/allotrope/`](./languages/allotrope/)           | `.asm.json`, `.allotrope.json`       | `Pre-Alpha` | Analytical chemistry & chromatography ASM JSON channels and peak reconstructions _(WASM GLR · Lint (8) · DAE Arena)_                             |
| **PhysiCell / MultiCellDS**<br>[`languages/physicell/`](./languages/physicell/) | `.physicell.xml`, `.multicellds.xml` | `Pre-Alpha` | Multicellular agent-based tissue microenvironments & substrate diffusion DAEs _(WASM GLR · Lint (8) · DAE Arena)_                                |
| **GenBank / FASTA**<br>[`languages/genbank/`](./languages/genbank/)             | `.gb`                                | `Pre-Alpha` | Annotated nucleotide sequences, ORFs & restriction maps _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: SBML, OWL2)_                |
| **CellML**<br>[`languages/cellml/`](./languages/cellml/)                        | `.cellml`                            | `Pre-Alpha` | Cellular electrophysiology & Physiome ODE models _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: Modelica, DAE)_                    |
| **NMODL (NEURON)**<br>[`languages/nmodl/`](./languages/nmodl/)                  | `.mod`                               | `Pre-Alpha` | NEURON ion-channel & Hodgkin-Huxley membrane kinetics _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: Modelica, DAE)_               |
| **OpenSim**<br>[`languages/opensim/`](./languages/opensim/)                     | `.osim`                              | `Pre-Alpha` | Musculoskeletal multibody & Hill-type muscle dynamics _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: Modelica, DAE)_               |
| **FEBio / SOFA**<br>[`languages/febio/`](./languages/febio/)                    | `.feb`                               | `Pre-Alpha` | Hyperelastic soft-tissue biomechanics & surgical scenes _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: Modelica, STEP, OpenSCAD)_  |
| **DICOM-RT**<br>[`languages/dicom-rt/`](./languages/dicom-rt/)                  | `.rtplan`                            | `Pre-Alpha` | Clinical radiotherapy plans, DVH metrics & BED/EQD2 _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: SysML v2, NIfTI, DICOM-RT)_     |
| **TOPAS / GATE**<br>[`languages/topas/`](./languages/topas/)                    | `.topas`                             | `Pre-Alpha` | Proton & hadrontherapy nozzles and Bortfeld Bragg peaks _(WASM GLR · Lint (10) · DAE Arena · Simulate · Projections: Modelica, NIfTI, DICOM-RT)_ |
| **NIfTI / NRRD**<br>[`languages/nifti/`](./languages/nifti/)                    | `.nii`                               | `Pre-Alpha` | Volumetric medical imaging, RAS affines & iso-surfacing _(WASM GLR · Lint (10) · DAE Arena · Projections: NIfTI, DICOM-RT)_                      |
| **3MF Medical**<br>[`languages/three-mf/`](./languages/three-mf/)               | `.3mf`                               | `Pre-Alpha` | Patient-specific 3D-printed cutting guides & implants _(WASM GLR · Lint (10) · DAE Arena · Projections: STEP, OpenSCAD)_                         |
| **OpenIGTLink / PLUS**<br>[`languages/igtl/`](./languages/igtl/)                | `.igtl`                              | `Pre-Alpha` | Image-guided surgical tracking, pivot calibration & TRE _(WASM GLR · Lint (10) · DAE Arena · Projections: Modelica, URDF, DICOM-RT)_             |
| **FASTA**<br>[`languages/fasta/`](./languages/fasta/)                           | `.fasta`                             | `Pre-Alpha` | Nucleotide & protein sequence alignment and bioinformatics records _(WASM GLR · Lint (11) · DAE Arena)_                                          |

</details>

<details>
<summary><strong>Heritage, Telemetry, Data Formats & Digital Humanities (33)</strong> — CSV, C, Fortran, Csound, …</summary>

| Language                                                                      | Extensions  |  Maturity   | Domain & Capabilities                                                                                      |
| :---------------------------------------------------------------------------- | :---------- | :---------: | :--------------------------------------------------------------------------------------------------------- |
| **CSV**<br>[`languages/csv/`](./languages/csv/)                               | `.csv`      | `Pre-Alpha` | Time-series & sensor logs _(WASM GLR · Lint (7) · Projections: Modelica, DAE)_                             |
| **C**<br>[`languages/c/`](./languages/c/)                                     | `.c`        |   `Alpha`   | Numerical & embedded C integration _(WASM GLR · Lint (34) · DAE Arena · Simulate · Projections: Modelica)_ |
| **Fortran**<br>[`languages/fortran/`](./languages/fortran/)                   | `.f90`      |   `Alpha`   | Legacy scientific subroutines _(WASM GLR · Lint (34) · DAE Arena · Simulate)_                              |
| **Csound**<br>[`languages/csound/`](./languages/csound/)                      | `.csd`      | `Pre-Alpha` | Audio synthesis & signal-processing orchestra/score DSL _(WASM GLR · Lint (8) · DAE Arena)_                |
| **OMG IDL / Interactive Data**<br>[`languages/idl/`](./languages/idl/)        | `.idl`      | `Pre-Alpha` | Interface definition & scientific array data analysis language _(WASM GLR · Lint (8) · DAE Arena)_         |
| **CIDOC-CRM**<br>[`languages/cidoc-crm/`](./languages/cidoc-crm/)             | `.crm`      |   `Alpha`   | ISO 21127 cultural heritage conceptual reference model & events _(WASM GLR · Lint (9))_                    |
| **CoNLL-U**<br>[`languages/conllu/`](./languages/conllu/)                     | `.conllu`   |   `Alpha`   | Universal Dependencies morphological & syntactic treebank format _(WASM GLR · Lint (7))_                   |
| **TEI P5 / EpiDoc**<br>[`languages/tei/`](./languages/tei/)                   | `.tei`      |   `Alpha`   | Text Encoding Initiative scholarly editions & standoff markup _(WASM GLR · Lint (7))_                      |
| **MEI XML**<br>[`languages/mei/`](./languages/mei/)                           | `.mei`      |   `Alpha`   | Music Encoding Initiative XML scores, meter & counterpoint lints _(WASM GLR · Lint (8))_                   |
| **ABC Notation**<br>[`languages/abc/`](./languages/abc/)                      | `.abc`      | `Pre-Alpha` | Compact text music notation with rational barline balance checks _(WASM GLR · Lint (5))_                   |
| **Humdrum **kern**<br>[`languages/humdrum/`](./languages/humdrum/)            | `.krn`      | `Pre-Alpha` | Symbolic music analysis spines, voice-leading & counterpoint _(WASM GLR · Lint (5))_                       |
| **GNU LilyPond**<br>[`languages/lilypond/`](./languages/lilypond/)            | `.ly`       | `Pre-Alpha` | Music engraving DSL with rational meter and bar-check validation _(WASM GLR · Lint (5))_                   |
| **MusicXML**<br>[`languages/musicxml/`](./languages/musicxml/)                | `.musicxml` | `Pre-Alpha` | Standard sheet-music interchange with exact rational measure checks _(WASM GLR · Lint (6))_                |
| **ANNIS Query Language**<br>[`languages/annisql/`](./languages/annisql/)      | `.aql`      | `Pre-Alpha` | Multilevel linguistic corpus query DSL & span evaluator _(WASM GLR · Lint (4))_                            |
| **CQP Corpus Query**<br>[`languages/cqp/`](./languages/cqp/)                  | `.cqp`      | `Pre-Alpha` | Corpus Query Processor token-sequence pattern matching DSL _(WASM GLR · Lint (5))_                         |
| **CLDF**<br>[`languages/cldf/`](./languages/cldf/)                            | `.json`     | `Pre-Alpha` | Cross-Linguistic Data Format frictionless comparative datasets _(WASM GLR · Lint (5))_                     |
| **ELAN EAF**<br>[`languages/elan/`](./languages/elan/)                        | `.eaf`      | `Pre-Alpha` | Multimodal linguistic annotation XML with time-aligned tiers _(WASM GLR · Lint (8))_                       |
| **Praat TextGrid**<br>[`languages/textgrid/`](./languages/textgrid/)          | `.textgrid` | `Pre-Alpha` | Phonetic speech interval and point-tier annotation format _(WASM GLR · Lint (5))_                          |
| **OntoLex-Lemon**<br>[`languages/ontolex/`](./languages/ontolex/)             | `.ontolex`  | `Pre-Alpha` | W3C lexical-ontology interface & OWL 2 semantic projection _(WASM GLR · Lint (6))_                         |
| **LMNL**<br>[`languages/lmnl/`](./languages/lmnl/)                            | `.lmnl`     | `Pre-Alpha` | Layered Markup and Annotation Language for overlapping ranges _(WASM GLR · Lint (4))_                      |
| **TAGML**<br>[`languages/tagml/`](./languages/tagml/)                         | `.tagml`    | `Pre-Alpha` | Text-As-Graph markup for overlapping document hierarchies _(WASM GLR · Lint (6))_                          |
| **CITE / CTS Exchange**<br>[`languages/cts/`](./languages/cts/)               | `.cex`      | `Pre-Alpha` | Canonical Text Services URNs, corpora and scholarly catalogs _(WASM GLR · Lint (5))_                       |
| **BibTeX / BibLaTeX**<br>[`languages/bibtex/`](./languages/bibtex/)           | `.bib`      | `Pre-Alpha` | Bibliographic citation database linting & CSL-JSON projection _(WASM GLR · Lint (5))_                      |
| **RIS Citations**<br>[`languages/ris/`](./languages/ris/)                     | `.ris`      | `Pre-Alpha` | Tagged bibliographic reference interchange & CSL-JSON projection _(WASM GLR · Lint (5))_                   |
| **LOC MODS XML**<br>[`languages/mods/`](./languages/mods/)                    | `.mods`     | `Pre-Alpha` | Library of Congress bibliographic metadata schema & validation _(WASM GLR · Lint (5))_                     |
| **EAC-CPF**<br>[`languages/eac-cpf/`](./languages/eac-cpf/)                   | `.eac`      | `Pre-Alpha` | Encoded Archival Context for corporate bodies, persons & families _(WASM GLR · Lint (7))_                  |
| **EAD3**<br>[`languages/ead3/`](./languages/ead3/)                            | `.ead`      | `Pre-Alpha` | Encoded Archival Description v3 hierarchical finding aids _(WASM GLR · Lint (7))_                          |
| **ISO 8601-2 EDTF**<br>[`languages/edtf/`](./languages/edtf/)                 | `.edtf`     | `Pre-Alpha` | Extended Date/Time Format for uncertain & historical chronology _(WASM GLR · Lint (5))_                    |
| **Fountain**<br>[`languages/fountain/`](./languages/fountain/)                | `.fountain` | `Pre-Alpha` | Plain-text screenplay & drama markup with speaker graph extraction _(WASM GLR · Lint (4))_                 |
| **GEDCOM 5.5/7.0**<br>[`languages/gedcom/`](./languages/gedcom/)              | `.ged`      | `Pre-Alpha` | Genealogical data interchange with kinship & chronology checks _(WASM GLR · Lint (5))_                     |
| **Harris Matrix**<br>[`languages/harris-matrix/`](./languages/harris-matrix/) | `.hm`       | `Pre-Alpha` | Archaeological stratigraphy DAG, cycle & EDTF chronology checks _(WASM GLR · Lint (6))_                    |
| **IIIF Presentation**<br>[`languages/iiif/`](./languages/iiif/)               | `.json`     | `Pre-Alpha` | International Image Interoperability Framework manifests & canvases _(WASM GLR · Lint (7))_                |
| **Linked Places (LPF)**<br>[`languages/lpf/`](./languages/lpf/)               | `.json`     | `Pre-Alpha` | GeoJSON-T historical gazetteer & spatio-temporal place validation _(WASM GLR · Lint (5))_                  |

</details>

<!-- END:LANGUAGES -->

---

## Repository Structure

ModelScript is organized as a **pnpm** and **Nx** monorepo containing **5 applications**, **33 core packages**, **252 language packages** (251 cataloged formats plus [`languages/modelscript/`](./languages/modelscript/)), and **Enterprise Edition (`ee/`)**.

### Applications (`apps/`) & Enterprise Edition (`ee/`)

| Package                             | Responsibility                                                                                                                                 |
| :---------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@modelscript/cli`](./apps/cli/)   | Unified `modelscript` (`msx`) CLI with 190 top-level (227 total) commands across compilation, simulation, verification, export, and ML tooling |
| [`@modelscript/api`](./apps/api/)   | Backend server providing REST, GraphQL, SPARQL, Git Smart HTTP, ActivityPub federation, SysML v2 API, HPC dispatch, and hosted MCP endpoints   |
| [`@modelscript/ide`](./apps/ide/)   | Browser VS Code workbench host and static extension asset bundler                                                                              |
| [`@modelscript/web`](./apps/web/)   | Web frontend serving the package registry, project hubs, scholarly references, `/editor`, and `/studio`                                        |
| [`@modelscript/docs`](./apps/docs/) | VitePress documentation portal (`modelscript.org`), engineering blog, and PDF manual builder                                                   |
| [`@modelscript/ee`](./ee/)          | Commercial Enterprise Edition — offline Ed25519 licensing, ISO grid compliance workflows, air-gapped enclave controls, SSO/RBAC, and HPC tools |

<details>
<summary><strong>Core Packages (<code>packages/</code> — 33 packages)</strong></summary>

| Package                                                   | Responsibility                                                                                                               |
| :-------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------- |
| [`@modelscript/dsl`](./packages/dsl/)                     | Grammar DSL, WebAssembly GLR parser generator, Triple Graph Grammar rewriting, and critical-pair analysis                    |
| [`@modelscript/compiler`](./packages/compiler/)           | Self-hosting ModelScript compiler in AssemblyScript targeting WebAssembly                                                    |
| [`@modelscript/native`](./packages/native/)               | Native CPU kernels (`wasm2c`), WebGPU/CUDA/HIP hardware backends, N-API bindings, and standalone HPC worker binary           |
| [`@modelscript/runtime`](./packages/runtime/)             | Linear-memory equation arena, incremental query cache, multi-file indexing, eigensolvers, and 26-oracle formal coordinator   |
| [`@modelscript/sdk`](./packages/sdk/)                     | TypeScript and AssemblyScript SDK for authoring custom language capabilities, visualizers, and WASM kernels                  |
| [`@modelscript/simulate`](./packages/simulate/)           | Numerical time-domain solvers, WebGPU batched simulation, power-grid/protection analysis, FEA/CFD runners, and surrogates    |
| [`@modelscript/reservoir`](./packages/reservoir/)         | Subsurface reservoir workflows — DFN upscaling, ES-MDA history matching, EOS/SCAL, UQ, surveillance, EOR, lift/FDP, SPE-PRMS |
| [`@modelscript/solve`](./packages/solve/)                 | Core interval arithmetic, problem/solver abstractions, verification certificates, and scoped WASM scratch memory             |
| [`@modelscript/wasm-core`](./packages/wasm-core/)         | Shared AssemblyScript linear-memory, dense linear algebra, SIMD, PRNG, and hashing primitives                                |
| [`@modelscript/lsp`](./packages/lsp/)                     | Multi-language LSP engine with workspace indexing, CodeLens metrics, quick-fixes, and background worker pool                 |
| [`@modelscript/diagram`](./packages/diagram/)             | Schematic layout engine, engineering chart builders (SLD, P-Q, R-X, TCC), network diffs, and SVG rendering                   |
| [`@modelscript/canvas`](./packages/canvas/)               | Zoomable spatial whiteboard with LOD rendering, digital-thread wiring, and CRDT collaboration state                          |
| [`@modelscript/exchange`](./packages/exchange/)           | FMI 2.0/3.0 FMU import/export, SSP packaging, co-simulation orchestration, C99/DLL codegen, and telemetry adapters           |
| [`@modelscript/manufacturing`](./packages/manufacturing/) | Process planning, factory flow simulation, layout routing, and G-code/PLC/QIF/AASX output                                    |
| [`@modelscript/formal`](./packages/formal/)               | Standalone abstract interpretation, CHC/SMT solving, Craig interpolation, controller synthesis, and DAE reachability         |
| [`@modelscript/ontology`](./packages/ontology/)           | WebAssembly OWL 2 reasoner, SHACL validator, SWRL rules, BFO/IOF mapping, and SPARQL pattern engine                          |
| [`@modelscript/ml`](./packages/ml/)                       | Relational hypergraph compilation, dataset geometry checks, recipe debugging, and RL evaluation harness                      |
| [`@modelscript/scada`](./packages/scada/)                 | Supervisory SCADA compiler (`scl`/`dnp3`/grid), unified namespace model, runtime safety shields, and alarm logic             |
| [`@modelscript/cad`](./packages/cad/)                     | Mechanical and electronic CAD geometry, OpenCascade/Manifold B-Rep operations, STEP I/O, tolerance stacks, and Gerber/PCB    |
| [`@modelscript/eda`](./packages/eda/)                     | Digital EDA intermediate representation, logic synthesis, place-and-route, static timing, equivalence checking, and DRC      |
| [`@modelscript/pdk`](./packages/pdk/)                     | Streamable open-PDK manifests and cell mappings (`sky130`, `gf180mcu`, `ihp-sg13g2`)                                         |
| [`@modelscript/cad-viewer`](./packages/cad-viewer/)       | Three.js / React Three Fiber 3D CAD, FEA/CFD field, WebXR, and verification overlay viewport components                      |
| [`@modelscript/rotunda`](./packages/rotunda/)             | WebXR spatial workbench, 3D diagram editor, component gallery catalog, and scene orchestration                               |
| [`@modelscript/mcp`](./packages/mcp/)                     | Model Context Protocol server exposing 281 compilation, simulation, verification, and domain tools to AI assistants          |
| [`@modelscript/ide-client`](./packages/ide/)              | Shared VS Code Desktop and Web extension client, DAP simulation debugger, `.monb` notebooks, and custom webview editors      |
| [`@modelscript/ide-packager`](./packages/ide-packager/)   | VS Code manifest, TextMate grammar, and multi-target extension bundler                                                       |
| [`@modelscript/embed`](./packages/embed/)                 | Embeddable `<modelscript-viewer>` Web Component, iframe RPC client, and shareable permalink codec                            |
| [`@modelscript/design-tokens`](./packages/design-tokens/) | Shared CSS design tokens and theme primitives across web, docs, and IDE views                                                |
| [`@modelscript/editor`](./packages/editor/)               | Host-agnostic editor workbench components and LSP transport layer                                                            |
| [`@modelscript/editor-dev`](./packages/editor-dev/)       | Lightweight development host for testing grammars and single-language editor integrations                                    |
| [`@modelscript/api-types`](./packages/api-types/)         | Generated OpenAPI TypeScript contract definitions shared across web, CLI, and external clients                               |
| [`@modelscript/rlvr-core`](./packages/rlvr-core/)         | Verifiable RL environment runtime, multi-gate grading rubrics, and starter evaluation suites                                 |
| [`@modelscript/webgpu-slm`](./packages/webgpu-slm/)       | WASM and WebGPU runtime for small language models, browser QLoRA/GRPO training, and GGUF export                              |
| [`@modelscript/react`](./packages/react/)                 | React UI hooks and engineering inspection widgets backed by WebAssembly workers                                              |
| [`@modelscript/examples`](./packages/examples/)           | 21 polyglot reference workspaces (drone reachability, microgrid, vehicle dynamics, digital twins, and RL suites)             |

</details>

---

## Testing, Linting & Verification

```bash
# Run tests for changed packages
pnpm test

# Run the full test suite across the monorepo
pnpm run test:all

# Run OpenModelica testsuite cases
pnpm run test:modelica -- OpenModelica/flattening/modelica/types
pnpm run test:single -- OpenModelica/flattening/modelica/types/IntegerToEnumeration.mo

# Run Modelica Standard Library (MSL) verification and benchmarks
pnpm run test:msl

# Code quality, manifest integrity, and language/docs audits
pnpm run lint
pnpm run lint:manifests
pnpm run audit:languages
pnpm run format
```

---

## Docker Deployment

Container images with provenance and SBOM metadata are published to `ghcr.io/modelscript/*` on releases and merges to `main`.

Run a self-hosted **Community instance** (with optional ActivityPub federation):

```bash
export PUBLIC_DOMAIN=localhost
export JWT_SECRET=$(openssl rand -hex 32)
docker compose -f docker-compose.federated.yml pull
docker compose -f docker-compose.federated.yml up -d
```

Or run the **Enterprise Intranet Appliance** (requires `MSX_LICENSE_KEY`):

```bash
export MSX_LICENSE_KEY=msx_lic_...
export JWT_SECRET=$(openssl rand -hex 32)
docker compose -f ee/deploy/docker-compose.yml up -d
```

Build and run locally from source:

```bash
docker compose --profile standalone up -d --build
```

<details>
<summary><strong>Services &amp; Ports</strong></summary>

| Service         | Port           | Protocol | Purpose                                                                          |
| :-------------- | :------------- | :------- | :------------------------------------------------------------------------------- |
| **Caddy**       | `80`, `443`    | HTTP(S)  | Automatic TLS reverse proxy (`config/Caddyfile.federated` or `config/Caddyfile`) |
| **API**         | `3001`         | HTTP     | Simulation, GraphQL, SPARQL, verification API, and VS Code Web extension host    |
| **Web**         | `3000`         | HTTP     | Package registry, collaboration hub, `/editor`, `/studio`, and documentation     |
| **MQTT**        | `1883`, `9001` | TCP, WS  | Optional (`--profile historian`): Mosquitto broker for telemetry events          |
| **TimescaleDB** | `5432`         | TCP      | Optional (`--profile historian`): Time-series database for simulation history    |

</details>

---

## Contributing & Scope

Contributions are welcome. Please review [`CONTRIBUTING.md`](./CONTRIBUTING.md), [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md), and [`CLA.md`](./CLA.md) before opening a pull request, and report security issues privately through [`SECURITY.md`](./SECURITY.md).

- **Civilian-Only Project Scope:** Upstream development and contributions to ModelScript are strictly limited to civilian, commercial, scientific, and industrial engineering applications. Pure military, weapons, warfare, or intelligence (`SIGINT`/`ELINT`) languages, protocols, and features are outside the scope of this repository (without adding non-OSI use restrictions to the `AGPL-3.0-or-later` license).

---

## License

ModelScript uses an **Open-Core and Dual-License** model:

- **Community Edition (`packages/`, `languages/`, `apps/`)**: Licensed under the **GNU Affero General Public License v3.0 or later (`AGPL-3.0-or-later`)**. See [`COPYING`](./COPYING).
- **Enterprise Edition ([`ee/`](./ee/))**: Proprietary add-ons and enterprise deployment bundles licensed under the **ModelScript Enterprise License (`LicenseRef-ModelScript-Enterprise`)**. See [`ee/LICENSE`](./ee/LICENSE).
- **Commercial OEM License**: Organizations embedding ModelScript components into closed-source products or SaaS platforms without AGPL-3.0 obligations may purchase a commercial license via `licensing@modelscript.org`. _(Note: The optional 3D CAD kernel `@modelscript/cad` uses Open CASCADE WebAssembly under LGPL-2.1 Section 6 dynamic linking terms.)_

---

Copyright © 2025-2026 Mohamad Omar Nachawati and ModelScript Contributors.

Third-party product and format names are trademarks of their respective owners, used solely to indicate compatibility; ModelScript is an independent project not affiliated with or endorsed by any third-party vendor. See the [ModelScript Trademark Policy](https://modelscript.org/trademark).

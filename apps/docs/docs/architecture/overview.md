---
title: "Architecture Overview"
description: "ModelScript's data-oriented, WebAssembly-first compiler architecture runs parsing, DAE flattening, linear algebra, and verification on SoA linear memory."
---

# Architecture Overview

ModelScript is built on a **data-oriented, WebAssembly-first compiler architecture**. Rather than allocating deep hierarchies of garbage-collected JavaScript AST wrapper objects, every stage of the compiler—from GLR parsing to DAE flattening, sparse linear algebra, and formal verification—operates on contiguous **Struct-of-Arrays (SoA)** arenas in WebAssembly linear memory.

---

## End-to-End Compilation Pipeline

```mermaid
flowchart TB
    subgraph Languages["Polyglot Source Languages ({{metrics.languages}} Documented Formats — {{metrics.tierBreakdown}})"]
        direction TB
        MO[".mo (Modelica 3.x) / .mod (AMPL)"]
        SYS[".sysml / .kerml / .reqif / .oscal.json"]
        STEP[".step / .usd / .qif / .scad / .3mf"]
        OWL[".owl / .ofn / .ttl (OWL2) / .rq (SPARQL)"]
        SSP[".ssp / .ssd / .ssv (SSP 1.0/2.0)"]
        PSCAD[".pscx / .raw / .dsl / .epc / .dss / .cir / .va / .ato / .kicad_sch"]
        TELECOM[".optical / .ran / .fiber / .ocpp / .openadr"]
        CAE[".cfd / .su2 / .fea / .inp / .feb"]
        MBD[".spck / .calc / .adm / .urdf / .osim / .gtfs"]
        FLOW[".opi / .lps / .bkp / .gproms / .yaml / .pqi / .tough / .prj / .nam"]
        AUTO[".arxml / .st / .aml / .slx / .ez5"]
        SPACE[".oem / .opm / .xtce / .roc"]
        BIO[".sbml / .ant / .bngl / .sbol / .ctl / .cellml"]
        MED[".rtplan / .topas / .nii / .igtl"]
        MSX[".msx / .modelscript (ModelScript)"]
    end

    subgraph Frontend["1. Linear-Memory Parsing & Indexing (@modelscript/dsl)"]
        GLR["Native WASM GLR Parser (parser.wasm)"]
        CST["Linear Memory CST Arena"]
        IDX["SymbolIndexer & Unified WorkspaceIndex"]
    end

    subgraph Semantics["2. Incremental Semantic Engine (@modelscript/runtime)"]
        SALSA["Salsa QueryEngine (Memoized Dependency Graph)"]
        TGG["Triple Graph Grammar (TGG) & DPO Rewriting Engine"]
        LINT["CompilerLint & Multi-Domain Semantic Lints"]
    end

    subgraph Lowering["3. Arena DAE Lowering & Formal Verification"]
        FLAT["ModelicaFlattener (AssemblyScript WASM Kernel + TS Bridge)"]
        DAE["DAEBuilder (SoA Linear Memory: varData, exprData, eqData)"]
        THEORY["Multi-Domain Theory Coordinator (22 Domain Oracles)"]
    end

    subgraph Backend["4. Causalization, Codegen & Execution (@modelscript/solve & @modelscript/simulate)"]
        BLT["Hopcroft-Karp Matching + Tarjan BLT + Pantelides Index Reduction"]
        SOLVE["SUNDIALS CVODE (WASM) / IDA (C) / Radau IIA / Rodas4P & 5P / TR-BDF2 / Tsit5 / Verner / IMEX / QSS / DDE / Dommel EMT / WebGPU"]
        FMU["FMI 2.0 / 3.0 C99 & WASM FMU Exporter (@modelscript/exchange)"]
    end

    Languages --> GLR --> CST --> IDX --> SALSA
    SALSA --> LINT
    SALSA --> TGG
    SALSA --> FLAT --> DAE
    DAE --> THEORY
    DAE --> BLT --> SOLVE
    DAE --> FMU
```

---

## Core Architectural Pillars

### 1. Zero-Wrapper Linear Memory CST & DAE Arena

Equations, expressions, and statements are lowered directly from 32-bit linear-memory CST node pointers (`u32`) into `DAEBuilder` integer IDs (`VarId`, `ExprId`, `EqId`, `StmtId`). This eliminates garbage-collection pauses even when flattening multi-thousand-equation Modelica Standard Library (MSL) models.

### 2. Demand-Driven Incremental Compilation (Salsa)

Inspired by the Rust compiler (`rust-analyzer`), `QueryEngine` implements the **Salsa** incremental recomputation algorithm (`fetch → deep_verify → execute → backdate`). When a user edits a parameter in the IDE, only queries whose transitive input hashes actually changed are recomputed.

### 3. Polyglot Synchronization via Triple Graph Grammars (TGG)

Cross-language traceability is enforced algebraically via **Double-Pushout (DPO)** graph rewriting (`packages/dsl/src/dsl/tgg-types.ts` and `packages/dsl/src/codegen/compile_tgg.ts`) with **Critical Pair Analysis (CPA)** confluence verification (`packages/dsl/src/codegen/cpa.ts`). Changes in SysML v2 requirements, Modelica parameters, STEP CAD assemblies, or ModelScript `@unmanaged` structs propagate bidirectionally without losing comments or formatting.

### 4. Multi-Domain Theory Coordinator ($\text{CDCL}(\mathcal{T})$)

Twenty-two specialized **Domain Theory Oracles**—spanning OWL2 Description Logic (`OntologyTheoryOracle`), SysML v2 intervals (`ConstraintTheoryOracle`), Zones/Octagons (`AbstractDomainOracle`), Barrier Certificates & Taylor Flowpipes (`SafetyTheoryOracle`), 3D B-Rep clearance (`SpatialPhysicsOracle`), FEA/CFD contracts (`CaeContractOracle`), DAE structural matching (`CausalizationTheoryOracle`), SI dimensional analysis (`DimensionalTheoryOracle`), Assume-Guarantee refinement (`EntailmentTheoryOracle`), Kirchhoff/stream conservation (`FlowAlgebraOracle`), AP242 GD&T stack-up (`ToleranceStackOracle`), Conformal UQ (`UqTheoryOracle`), McCarthy Arrays (`ArrayTheoryOracle`), Fixed-Width Bit-Vectors (`BitVectorTheoryOracle`), Strings & Word Equations (`StringTheoryOracle`), Power Grid & Ride-Through (`PowerGridTheoryOracle`), Marine Mooring (`MarineMooringTheoryOracle`), ASME Pressure Vessels (`PressureVesselOracle`), Optical/RAN Telecom (`TelecomTheoryOracle`), Motion/Trajectory Obstacle Clearance (`MotionSafetyOracle`), Scattering/Immittance Passivity (`PassivityTheoryOracle`), and ROBDD Fault Tree / CTMC Reliability (`ProbabilisticModelCheckingOracle`)—exchange variable bounds and Nelson-Oppen equalities until a global fixpoint or minimal unsatisfiable core (`ConflictClause`) is reached.

---

## Monorepo Package Matrix

| Package                      | Path                     | Primary Responsibility                                                                                                                                                                                                                                                                                                      |
| :--------------------------- | :----------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@modelscript/dsl`           | `packages/dsl`           | Grammar combinators, Ahead-of-Time WASM GLR parser compiler (`buildParser`), TGG/DPO engine, Critical Pair Analysis, E-graphs                                                                                                                                                                                               |
| `@modelscript/compiler`      | `packages/compiler`      | Self-hosting ModelScript compiler in AssemblyScript targeting WebAssembly (lexer, parser, type checker, WASM emitter)                                                                                                                                                                                                       |
| `@modelscript/runtime`       | `packages/runtime`       | Linear-memory `DAEBuilder`, `ArenaDAEPrinter`, Salsa `QueryEngine`, `WorkspaceIndex`, BLT/Pantelides solver, Sparse Arnoldi eigensolver, 22 Formal Theory Oracles                                                                                                                                                           |
| `@modelscript/solve`         | `packages/solve`         | Unified SciML-inspired solver, reachability, and formal verification foundation — outward-rounded intervals, typed problems/algorithms, verification certificates, WASM scratch pool                                                                                                                                        |
| `@modelscript/formal`        | `packages/formal`        | Standalone formal verification engines — abstract interpretation, CHC/Spacer, DPLL(T)/NLSAT, Craig interpolation, GR(1)/CEGIS synthesis, causal SCM, and DAE reachability                                                                                                                                                   |
| `@modelscript/ontology`      | `packages/ontology`      | WASM-backed OWL 2 RL/EL/QL/DL tableau & saturation reasoner, SHACL validator, SWRL engine, BFO/IOF semantic projector, SPARQL BGP engine, and paged B-tree store                                                                                                                                                            |
| `@modelscript/wasm-core`     | `packages/wasm-core`     | Shared zero-GC AssemblyScript linear-memory, dense linear algebra, SIMD, RNG, and hash primitives for ModelScript WASM kernels                                                                                                                                                                                              |
| `@modelscript/simulate`      | `packages/simulate`      | Numerical integrators (SUNDIALS CVODE WASM / IDA C, Radau IIA, Rodas4P/5P, TR-BDF2, Tsit5, Verner, IMEX, QSS, DDE, SDE, PDE-MoL, Dommel EMT), Tet4/Tet10 FEA, WebGPU LBM & contingency, PALC                                                                                                                                |
| `@modelscript/native`        | `packages/native`        | Platform-native `wasm2c` CPU kernels, Dawn WebGPU runtime, and CUDA/HIP hardware FP64 acceleration backend                                                                                                                                                                                                                  |
| `@modelscript/cad`           | `packages/cad`           | OpenCascade (OCCT) B-Rep kernel, CSG evaluator, STEP AP214/AP242 serializer, swept-volume clearance, GD&T stack-up, 3D formal verification overlays, Gerber ECAD & PCB router/DRC                                                                                                                                           |
| `@modelscript/cad-viewer`    | `packages/cad-viewer`    | Reusable 3D CAD, CAE, FEA/CFD, WebXR, and Zonotope viewport components                                                                                                                                                                                                                                                      |
| `@modelscript/eda`           | `packages/eda`           | Unified Digital EDA IR, 2D Schematic & FSM diagram builders, 4-state VCD/STL waveform monitor, and IC3 formal verification (Verilog/VHDL/EDIF)                                                                                                                                                                              |
| `@modelscript/pdk`           | `packages/pdk`           | Thin streamable manifest & cell mapping package (`sky130`, `gf180mcu`, `ihp-sg13g2`) for open-source PDKs                                                                                                                                                                                                                   |
| `@modelscript/diagram`       | `packages/diagram`       | Polyglot schematic layout engine, orthogonal Manhattan router, TCC / R-X / P-Q / Water Diff specialized builders, SVG/Canvas renderer                                                                                                                                                                                       |
| `@modelscript/canvas`        | `packages/canvas`        | Polyglot Infinite Spatial Canvas — zoomable multiplayer whiteboard for all {{metrics.languages}} languages with live Digital Thread & FMI/SSP wiring                                                                                                                                                                        |
| `@modelscript/rotunda`       | `packages/rotunda`       | WebXR Engineering Rotunda, 3D spatial diagram editor, drafting podium, and component showcase                                                                                                                                                                                                                               |
| `@modelscript/exchange`      | `packages/exchange`      | FMI 2.0/3.0 FMU import/export, SSP 1.0/2.0 container toolkit, Co-Simulation Master Orchestrator, MISRA-C / Q8.24 fixed-point firmware synthesizer, WebSerial HIL                                                                                                                                                            |
| `@modelscript/manufacturing` | `packages/manufacturing` | Unit Manufacturing Process (UMP) engine, CAPP synthesis, process graph/SSP composition, DES & hybrid L0–L3 simulation, generative factory layout/routing/USD export, G-code/PLC/QIF/AASX codegen, and shadow twin calibration                                                                                               |
| `@modelscript/scada`         | `packages/scada`         | Dual-Mode Electric Verified Cognitive SCADA — persistent ISA-95 UNS, zero-touch Auto-SCADA compiler, formal safety shield, ISA-18.2 alarms, IEC 61850/DNP3/OPC-UA/Sparkplug-B drivers, and air-gapped Zonotope copilot                                                                                                      |
| `@modelscript/reservoir`     | `packages/reservoir`     | Unified subsurface reservoir engineering workbench — DFN dual-porosity upscaling, ES-MDA history matching, EOS/SCAL tuning, UQ/sensitivity, surveillance, workover/EOR screening, infill/lift/network FDP, and SPE-PRMS 1P/2P/3P auditable reporting                                                                        |
| `@modelscript/lsp`           | `packages/lsp`           | Multi-language LSP server across all {{metrics.languages}} documented languages, semantic tokens, hover, go-to-definition, code actions, background worker pool                                                                                                                                                             |
| `@modelscript/mcp`           | `packages/mcp`           | Unified Model Context Protocol server exposing {{metrics.mcpTools}} core and domain-specific ModelScript compilation, simulation, verification, grid/water/telecom, and KG tools                                                                                                                                            |
| `@modelscript/ml`            | `packages/ml`            | Relational hypergraph compilation, dynamic-m zonotope geometric certification, RLVR evaluation harness, recipe debugging, and sandboxed rollout execution                                                                                                                                                                   |
| `@modelscript/rlvr-core`     | `packages/rlvr-core`     | Verifiable RLVR environment runtime, multi-gate engineering rubrics, and procedural starter workspaces                                                                                                                                                                                                                      |
| `modelscript-rlvr`           | `python/rlvr-py`         | Python-first RLVR SDK (HTTP/UDS client, GRPO `RolloutPool`, and Gymnasium/verifiers adapters)                                                                                                                                                                                                                               |
| `@modelscript/webgpu-slm`    | `packages/webgpu-slm`    | AssemblyScript WASM & WebGPU Small Language Model trainer, GGUF/Ollama exporter, and wllama runner                                                                                                                                                                                                                          |
| `modelscript-trainer`        | `python/ml-trainer`      | Tier 2 GPU training kernels (PyTorch + Triton) for Dynamic-$m$ Relational Zonotope Small LLMs                                                                                                                                                                                                                               |
| `@modelscript/sdk`           | `packages/sdk`           | TypeScript and AssemblyScript SDK for authoring user-defined ModelScript capabilities, visual artifacts, and WASM kernels                                                                                                                                                                                                   |
| `modelscript-sysml`          | `python/python-sdk`      | Python SDK and OMG SysML v2 Systems Modeling REST API (ptc/2024-02-03) stdlib client                                                                                                                                                                                                                                        |
| `@modelscript/editor`        | `packages/editor`        | Host-agnostic visual modeling & code editor core, LSP transport abstraction, and host context adapter for web, embed, and single-language editor environments                                                                                                                                                               |
| `@modelscript/editor-dev`    | `packages/editor-dev`    | Interactive ModelScript DSL grammar workbench and lightweight language editor dev server                                                                                                                                                                                                                                    |
| `@modelscript/api-types`     | `packages/api-types`     | Generated OpenAPI TypeScript contract types shared across ModelScript clients                                                                                                                                                                                                                                               |
| `@modelscript/ide-client`    | `packages/ide`           | Reusable WebAssembly IDE client components, Monaco/CodeMirror language bindings, and dockable engineering viewports with 3D verification overlays                                                                                                                                                                           |
| `@modelscript/ide-packager`  | `packages/ide-packager`  | VS Code extension packager, workspace language discovery, manifest generator, and esbuild bundler                                                                                                                                                                                                                           |
| `@modelscript/react`         | `packages/react`         | ModelScript & ModelScript Network React SDK and widgets — engineering UI primitives, WebAssembly solver hooks, and IDE bridges                                                                                                                                                                                              |
| `@modelscript/embed`         | `packages/embed`         | ModelScript & ModelScript Network embed client SDK — iframe bridge, Web Component custom elements, and permalink codec                                                                                                                                                                                                      |
| `@modelscript/design-tokens` | `packages/design-tokens` | Shared CSS design tokens and primitive component styles for the documentation site, web application, and IDE webviews                                                                                                                                                                                                       |
| _(workspace dir)_            | `packages/examples`      | Curated multi-domain reference workspaces (`alm-gitops`, `asme-bpvc-viii-1`, `drone-chassis`, `drone-reachability`, `emt-screening-pack`, `pscad-microgrid`, `rlvr-acsl-migration`, `rlvr-active-filter`, `rlvr-buck-controller`, `rlvr-grid-redispatch`, `rlvr-sensor-bracket`, `sysml-wasm-pack`, `telecom-co-microgrid`) |
| `@modelscript/cli` (`msx`)   | `apps/cli`               | Unified command-line interface ({{metrics.cliCommands}} commands across `flatten`, `simulate`, `verify`, `dossier`, `gatekeeper`, `ampl`, `powerfactory`, `pslf`, `fmu`, `csg`, `surrogate`, etc.)                                                                                                                          |
| `@modelscript/api`           | `apps/api`               | REST, GraphQL, SPARQL, Regulatory Dossier, Grid Gatekeeper, and WebSocket simulation backend server                                                                                                                                                                                                                         |
| `@modelscript/docs`          | `apps/docs`              | Unified `modelscript.org` website and VitePress documentation portal                                                                                                                                                                                                                                                        |
| `@modelscript/ide`           | `apps/ide`               | ModelScript Studio (VS Code Web) with GitHub/GitLab repository integration                                                                                                                                                                                                                                                  |
| `@modelscript/web`           | `apps/web`               | ModelScript Web application (ModelScript Editor, ModelScript Studio, Package Registry, and social modeling platform)                                                                                                                                                                                                        |
| `@modelscript/ee`            | `ee`                     | Enterprise Edition (`LicenseRef-ModelScript-Enterprise`) — Ed25519 license verification, SSO/SAML, RBAC, Slurm HPC dispatcher, Digital Twin Historian, HIL                                                                                                                                                                  |

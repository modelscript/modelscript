---
title: Introduction
description: "Overview of ModelScript's Web-native neuro-symbolic engineering intelligence platform: compilation, simulation, {{metrics.theoryOracles}}-oracle formal verification, and computable digital thread across {{metrics.languages}} formats and unstructured data."
---

# Introduction

> **Web-native, open-source neuro-symbolic engineering intelligence — compilation, simulation, formal verification, and a computable digital thread.**

Welcome to **ModelScript**—a **Web-native, open-source neuro-symbolic engineering intelligence** platform unifying **{{metrics.languages}} documented engineering formats**, **{{metrics.cleanroomStdlibs}} clean-room standard libraries**, **cross-language links**, and **unstructured engineering data**. It runs locally in your **IDE** and **CLI** with **zero middleware required**, and scales cleanly to **API** middleware when teams need shared knowledge graphs or multi-worker orchestration.

### One Engine, Three Surfaces

| Surface                         | Deployment         | What It Covers                                                                                                                                                                                                  |
| :------------------------------ | :----------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **IDE** _(Browser & VS Code)_   | Web-native / Local | Author models, inspect schematics and 3D CAD, trace **cross-language links**, debug simulations, and work with compiler-grounded AI—zero server setup.                                                          |
| **CLI** _(`msx` & CI/CD)_       | Local / Git CI     | Compile, simulate, run **formal verification** gates, check **digital thread** consistency on PRs, export FMU/STEP/SARIF, and drive 4-gate datasets and RLVR pipelines.                                         |
| **API** _(Optional Middleware)_ | Team / Server      | Scale local workflows into shared middleware: **GraphQL & SPARQL 1.1** digital-thread graphs, OWL 2 / SHACL reasoning, SysML v2 REST, unstructured-to-formal ingestion, and **{{metrics.mcpTools}} MCP tools**. |

---

## What is the Computable Digital Thread?

Modern cyber-physical systems — from electric vehicles, utility power grids, and satellites to surgical robots, proton therapy nozzles, and subsea flowlines — require tight coordination across **{{metrics.languages}} documented engineering formats** (**{{metrics.tierBreakdown}}**) spanning **{{metrics.industries}} industry verticals**:

- **System Architecture, Requirements, Security & Ontologies** (`SysML v2-compatible`, `KerML`, `ReqIF`, `NIST OSCAL`, `OSLC 3.0`, `OWL2`, `AAS / DDP`)
- **Multi-Domain Acausal, Optimization & Block-Diagram Simulation** (`Modelica-compatible 3.x`, `ModelScript .msx`, `AMPL-compatible`, `Simulink-compatible`, `EASY5-compatible`, `FMI 2.0/3.0 FMU`, `SSP 1.0/2.0`)
- **Power Grids, Telecom, Electronics & Embedded Control** (`PSCAD-compatible EMT`, `PSS/E-compatible`, `PowerFactory-compatible`, `PSLF-compatible`, `CIM / CGMES`, `OpenDSS`, `OCPP`, `OpenADR`, `DWDM Optical`, `5G NR RAN`, `Outside-Plant Fiber`, `SPICE`, `Verilog-A-compatible`, `IBIS`, `Touchstone`, `PLCopen-compatible IEC 61131-3`, `AutomationML-compatible`, `AUTOSAR-compatible ARXML`, `ANSI C`, `Fortran`)
- **3D CAD Geometry, Metrology, Multibody & Robotics** (`STEP AP214/AP242`, `OpenUSD-compatible`, `ISO 23952 QIF`, `OpenSCAD CSG`, `ROS URDF / Xacro`, `SIMPACK-compatible`, `Adams-compatible`, `GENSYS-compatible`, `OpenSim`, `ASAM OpenDRIVE / OpenSCENARIO`, `GTFS`)
- **Continuum CAE, Process, Chemistry, Thermal, Subsurface & Water Networks** (`CalculiX / Abaqus-compatible FEA`, `SU2 / OpenFOAM-compatible CFD`, `OLGA-compatible`, `PipelineStudio-compatible`, `ECLIPSE-compatible`, `TOUGH2/TOUGH3`, `Aspen-compatible`, `gPROMS-compatible`, `Cantera`, `PHREEQC`, `SMILES / SDF`, `RELAP5-3D-compatible`, `EnergyPlus`, `EPANET`, `EPA SWMM`, `USACE HEC-RAS`, `USGS MODFLOW 6`, `US EPA LandGEM`)
- **Systems/Synthetic Biology, Radiology & Computer-Assisted Surgery** (`SBML`, `Antimony`, `BioNetGen`, `SBOL3`, `SED-ML`, `NONMEM NMTRAN-compatible`, `Monolix MLXTRAN-compatible`, `PDB / mmCIF`, `GenBank / FASTA`, `CellML`, `NEURON NMODL`, `FEBio / SOFA`, `DICOM-RT`, `TOPAS / GATE`, `NIfTI / NRRD`, `3MF Medical`, `OpenIGTLink / PLUS`)

Traditionally, these disciplines operate in disconnected silos. Enterprise "digital threads" have historically been **passive and descriptive** — composed of static document links, heavyweight PLM databases, and manual spreadsheets that drift out of sync the moment a parameter changes.

**ModelScript makes the digital thread _computable_.**

Instead of passive hyperlinks, ModelScript treats every engineering artifact as **executable, Git-versioned source code** compiled into a shared WebAssembly representation and continuously checked by graph rewriting engines and mathematical solvers:

```mermaid
flowchart LR
    A["Architecture & Requirements<br/>(SysML v2 / ReqIF / OSCAL / OWL2)"] <-->|"Bidirectional TGG"| P["1D & Multibody Physics<br/>(Modelica / Simulink / PSCAD)"]
    P <-->|"Dynamic Kinematic & CSG Binding"| G["3D CAD, Metrology & Robotics<br/>(STEP / QIF / OpenSCAD / URDF)"]
    P <-->|"ROM Surrogates & Field Coupling"| C["Continuum CAE, Process & Bio/Med<br/>(FEA / CFD / OLGA / DICOM-RT)"]
    A & P & G & C -->|"{{metrics.theoryOracles}} Nelson-Oppen Theory Oracles"| V["SARIF Proof Manifests<br/>& Regulatory DHF Dossiers"]
    M["AI Agents (@modelscript/mcp)"] <-->|"Closed-Loop Synthesis"| P & V
```

### Traditional Passive PLM vs. Computable Digital Thread

| Dimension                    | Traditional Passive PLM / MBSE                              | ModelScript Computable Digital Thread                                                                                               |
| :--------------------------- | :---------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------- |
| **Artifact Storage**         | Proprietary binary blobs in centralized SQL/PLM vaults      | Plain-text, human-readable source files versioned in Git                                                                            |
| **Cross-Domain Links**       | Manual, untyped hyperlinks that silently go stale           | Typed `@satisfies` / `@verifies` bindings & bidirectional Triple Graph Grammars (TGG)                                               |
| **Static Analysis**          | Checked manually during design reviews                      | **{{metrics.lintRules}} static lint rules** across **{{metrics.lintedLanguages}}** formats evaluated on every keystroke and CI push |
| **Requirement Verification** | Post-hoc spreadsheet sign-offs                              | Automated $\text{CDCL}(\mathcal{T})$ SMT, IC3/PDR, and Taylor-model reachability proofs                                             |
| **Code Review & Diffs**      | Opaque binary attachments or screenshot exports             | Structural AST/DAE diffs and visual schematic PR diffs (`msx pr-diff`)                                                              |
| **AI Copilot Integration**   | Unverified text generation prone to physical hallucinations | Closed-loop MCP server (`@modelscript/mcp`) grounded in DAE solvers and formal counterexamples                                      |

---

## Core Pillars of ModelScript

### 1. Code-First Engineering Across {{metrics.languages}} Documented Formats ({{metrics.tierBreakdown}})

Every model, schematic, requirement, netlist, and mesh configuration lives as clean text in Git. Engineers diff, review, merge, and gate physical hardware designs using standard pull requests, SARIF code scanning, and reproducible CI/CD pipelines.

### 2. Zero-Allocation WebAssembly CST & DAE Arenas

Each language grammar compiles ahead-of-time via `@modelscript/dsl` (`buildParser`) into a native WebAssembly GLR parser (`parser.wasm`). Concrete syntax trees and flattened Differential-Algebraic Equations (`DAEBuilder`) reside in Struct-of-Arrays (SoA) linear memory with zero JavaScript object wrapper overhead, delivering consistent compiler performance across the CLI, VS Code, and browser WebWorkers.

### 3. Bidirectional Triple Graph Grammars (TGG) & Critical Pair Analysis

Keep system architecture, electronics, CAD, and physics in permanent synchronization. Declarative Double-Pushout (DPO) Triple Graph Grammar rules propagate architectural changes (`SysML v2`) forward into physical simulation models (`Modelica`, `SPICE`, `STEP`), while back-annotating numerical sizing results back into system requirements — verified for confluence via static Critical Pair Analysis (CPA).

### 4. Nelson-Oppen Multi-Theory Formal Verification ({{metrics.theoryOracles}} Theory Oracles)

Cross-domain verification is orchestrated by a $\text{CDCL}(\mathcal{T})$ Nelson-Oppen coordinator (`@modelscript/runtime`) that exchanges equality facts, interval contractors, and conflict clauses across **{{metrics.theoryOracles}} specialized domain theory oracles**:

1. **Ontology Theory (`OntologyTheoryOracle`)** — OWL2 Description Logic ($\mathcal{SROIQ}$) subsumption and disjointness
2. **Interval Constraint Theory (`ConstraintTheoryOracle`)** — SysML v2 / KerML HC4 revise and $\delta$-complete contractors
3. **Abstract Interpretation (`AbstractDomainOracle`)** — Relational Zone (Difference-Bound Matrix) and Octagon invariants
4. **Continuous Safety (`SafetyTheoryOracle`)** — Control Barrier Functions (CBF) and Picard Taylor-model flowpipes
5. **Uncertainty & Reliability (`UqTheoryOracle`, `ProbabilisticModelCheckingOracle`)** — Polynomial Chaos Expansion, split conformal prediction intervals, ROBDD fault trees, and CTMC uniformization
6. **3D Spatial Physics (`SpatialPhysicsOracle`)** — OpenCASCADE B-Rep minimum clearance, collision, and mass-property bounds
7. **CAE Contracts (`CaeContractOracle`)** — Structural FEA von Mises yield margins and CFD aerodynamic envelope contracts
8. **Causalization & Structural Matching (`CausalizationTheoryOracle`)** — Hopcroft-Karp matching, Pantelides DAE index, and algebraic loops
9. **Dimensional Analysis (`DimensionalTheoryOracle`)** — 7-base SI dimension exponent vector algebra ($\mathbb{Q}^7$) and affine unit conversions
10. **Assume-Guarantee Refinement (`EntailmentTheoryOracle`)** — Compositional contract refinement ($\mathcal{A}_2 \subseteq \mathcal{A}_1 \land \mathcal{G}_1 \subseteq \mathcal{G}_2$)
11. **Flow Conservation (`FlowAlgebraOracle`)** — Kirchhoff and fluid stream conservation ($\sum f_i = 0$) across connector graphs
12. **GD&T Tolerance Stack-Up (`ToleranceStackOracle`)** — Worst-case and RSS geometric tolerance stack-up from STEP AP242 PMI
13. **SMT Core Theories (`ArrayTheoryOracle`, `BitVectorTheoryOracle`, `StringTheoryOracle`)** — McCarthy read-over-write arrays, modular fixed-width bitvectors, and regex/string length reasoning
14. **Motion Safety (`MotionSafetyOracle`)** — Trajectory waypoint and disturbance tube obstacle clearance for robotics/autonomy
15. **Passivity & Immittance (`PassivityTheoryOracle`)** — Scattering passivity ($\sigma_{\max}(S(j\omega)) \le 1$) and positive-realness checks
16. **Domain Infrastructure (`PowerGridTheoryOracle`, `MarineMooringTheoryOracle`, `PressureVesselOracle`, `TelecomTheoryOracle`)** — Grid $N-1$/IEEE 2800 ride-through, DNV mooring safety factors, ASME vessel burst/buckling, and DWDM/5G timing budgets

### 5. 93 Built-In Clean-Room Standard Libraries

Parsing legacy engineering syntax is not enough if models depend on dongle-locked vendor component blocks. ModelScript ships **[93 zero-I/O clean-room standard libraries](./cleanroom-standard-libraries.md)** derived from open IEEE, IEC, WECC, NIST, IAPWS-IF97, and OMG specifications—covering **366 IEEE/WECC PSS/E-compatible dynamic models**, PSCAD-compatible EMT, **90 Simulink/Simscape-compatible blocks**, **69 Aspen-compatible unit operations**, Adams-compatible multibody, SPICE, RELAP5-compatible, and Modelica-compatible Standard Library models—executing identically in browsers, CLI, and stateless RL workers.

### 6. Unified Multi-Language LSP & Incrementally Memoized Salsa Engine

A single background worker pool (`@modelscript/lsp`) indexes polyglot workspaces through an incremental Salsa query engine (`fetch → deep_verify → execute → backdate`). Engineers get cross-language go-to-definition, hover equations, unit checking, schematic rendering, and suspect-link diagnostics in VS Code and the browser Studio.

### 7. Democratized Physical AI: Cross-Format RLVR, Certified Datasets & Sovereign Enclaves

- **Anti-Hack RLVR (`@modelscript/rlvr-core` & `modelscript-rlvr`):** Turns 22-oracle cross-format verification and hidden-corner Relational Zonotopes into deterministic rewards (`8.2×–22.9×` faster rollouts) for `veRL`, `TRL`, and `GRPO`.
- **4-Gate Pre-Train & Post-Train Datasets (`msx dataset`):** Compiles multi-format repositories into decontaminated Relational Zonotope shards with **MLCommons Croissant** metadata and explicit `allowPretrain` / `allowPosttrain` nutrition labels—powering both **ModelScript Commons** _(entering preview for public & university labs)_ and **sovereign internal training** inside the zero-egress **[Air-Gapped Enterprise Appliance](./air-gapped-appliance.md)**.
- **Closed-Loop Agentic Engineering (`@modelscript/mcp`):** Exposes **{{metrics.mcpTools}} deterministic compiler, simulation, CAD, ECAD, TGG, grid/water/telecom, UQ, and formal verification tools** over the Model Context Protocol (MCP).

---

## Ready to Get Started?

- **[Installation](./installation.md)** — Explore zero-install ModelScript Editor and ModelScript Studio, or set up the VS Code extension, `msx` CLI, or `@modelscript/mcp` server.
- **[Getting Started Tutorial](./getting-started.md)** — Build, verify, bind to 3D CAD, simulate, and export your first end-to-end computable digital thread.
- **[RLVR, Certified Datasets & SLMs](./rlvr-and-slm.md)** — Train Physical AI models with multi-oracle verifiable rewards, 4-gate datasets, and WebGPU/PyTorch SLMs.
- **[Air-Gapped Enterprise Appliance](./air-gapped-appliance.md)** — Deploy zero-egress verification, 100k-case sweeps, and sovereign AI training inside ITAR, CEII, and NERC CIP enclaves.

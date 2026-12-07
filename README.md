<div align="center"><b>بِسْمِ اللَّهِ الرَّحْمَٰنِ الرَّحِيمِ</b></div>
<div align="center">In the name of Allah, the Compassionate, the Merciful</div>

# ModelScript

[![CI/CD](https://github.com/modelscript/modelscript/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/modelscript/modelscript/actions/workflows/ci.yml)
[![npm @modelscript/cli](https://img.shields.io/npm/v/@modelscript/cli?label=cli)](https://www.npmjs.com/package/@modelscript/cli)
[![Docker API CE](https://img.shields.io/badge/ghcr.io-api--ce-blue?logo=docker)](https://ghcr.io/modelscript/api-ce)
[![Docker API EE](https://img.shields.io/badge/ghcr.io-api--ee-blue?logo=docker)](https://ghcr.io/modelscript/api-ee)
[![Docker Web](https://img.shields.io/badge/ghcr.io-web-blue?logo=docker)](https://ghcr.io/modelscript/web)
[![Docker Appliance](https://img.shields.io/badge/ghcr.io-appliance-blue?logo=docker)](https://ghcr.io/modelscript/appliance)
[![VS Marketplace](https://img.shields.io/visual-studio-marketplace/v/modelscript.modelscript?label=VS%20Marketplace&logo=visualstudiocode)](https://marketplace.visualstudio.com/items?itemName=modelscript.modelscript)
[![Open VSX](https://img.shields.io/open-vsx/v/modelscript/modelscript?label=Open%20VSX&logo=eclipseide)](https://open-vsx.org/extension/modelscript/modelscript)

ModelScript is a Web-native, polyglot compiler & engineering intelligence platform that unifies **174 open standards and industrial simulation formats** — spanning systems engineering & optimization (ModelScript, Modelica, AMPL, SysML v2, SSP, ReqIF, NIST OSCAL, OWL 2, CSV), power, RF, telecommunications & electronics (PSCAD, PSS/E, CIM / CGMES, OpenDSS, DIgSILENT PowerFactory, GE PSLF, OCPP, OpenADR, SPICE, Verilog-A, IBIS, Touchstone, Optical Transport, RAN & Microwave, Fiber Outside Plant), fluid/process, subsurface, civil water & nuclear (OLGA, PipelineStudio, Aspen Plus, gPROMS, ECLIPSE, EPANET, SWMM, RELAP5, EnergyPlus, HEC-RAS, TOUGH, MODFLOW, LandGEM), multibody/automotive/robotics/rail & transit (ADAMS, SIMPACK, GENSYS, GT-SUITE, SIMA, URDF, OpenDRIVE, OpenSCENARIO, AUTOSAR, CAN DBC, ASAM MDF4, MCAP / ROS 2, ASAM OSI, GTFS, PLCopen, AutomationML), aerospace & controls (Simulink, EASY5, JSBSim, ROCETS, CCSDS), 3D CAD/CAE & metrology (STEP, ISO 23952 QIF, OpenSCAD, OpenUSD, CalculiX FEA, SU2 CFD), chemistry & systems/synthetic biology (SBML, Antimony, Cantera, SMILES/SDF, NMTRAN, SBOL3, BioNetGen, SED-ML, PDB/mmCIF, GenBank/FASTA, PHREEQC, Fortran, C99), and radiology, radiation oncology & computer-assisted surgery (OpenSim, DICOM-RT, CellML, FEBio/SOFA, NIfTI/NRRD, TOPAS/GATE, 3MF Medical, OpenIGTLink/PLUS) — into a continuous digital thread for end-to-end design, simulation, formal verification, and compliance auditing.

---

## Architecture Highlights

```
┌──────────────────────────────────────────────────────────────────────────────────────────┐
│                                 ModelScript Digital Thread                               │
├──────────────────┬─────────────────┬─────────────────┬─────────────────┬─────────────────┤
│ SysML v2 / ReqIF │ Modelica / SSP  │ STEP / QIF / CAD│ Power / Fluids  │ Bio / Medical / │
│  OSCAL / OWL 2   │ Simulink / EASY5│  (OpenSCAD/FEA) │ (PSCAD/OLGA/+)  │ Aero / Robotics │
└────────┬─────────┴────────┬────────┴────────┬────────┴────────┬────────┴────────┬────────┘
         │                  │                 │                 │                 │
         ▼                  ▼                 ▼                 ▼                 ▼
┌──────────────────────────────────────────────────────────────────────────────────────────┐
│                 Native WebAssembly GLR Incremental Parsers & CST Arenas                  │
├──────────────────────────────────────────────────────────────────────────────────────────┤
│                  Polyglot Triple Graph Grammars (TGG) & AOT Rewriting                    │
│           (Bidirectional forward/backward propagation & Critical Pair Analysis)          │
├──────────────────────────────────────────────────────────────────────────────────────────┤
│                      Salsa Query Engine & Workspace Symbol Index                         │
│                    (Incremental memoization, dependency invalidation)                    │
├──────────────────────────────────────────────────────────────────────────────────────────┤
│                       Semantic Theory Coordinator (Nelson-Oppen)                         │
│   Ontology ─── Constraint/Arithmetic ─── Abstract Domains ─── Continuous Safety ─── CAD  │
├──────────────────────────────────────────────────────────────────────────────────────────┤
│                        Data-Oriented DAE Arena & Solvers                                 │
│   DAEBuilder ── BLT ── SUNDIALS CVODE/IDA ── WebGPU Batched ── Direct Collocation Opt    │
└──────────────────────────────────────────────────────────────────────────────────────────┘
```

### 1. Polyglot Triple Graph Grammars (TGG)

ModelScript features a declarative, AOT-compiled **Triple Graph Grammar (TGG)** and Double-Pushout (DPO) graph rewriting engine (`@modelscript/dsl/tgg`). Rather than relying on fragile manual point-to-point synchronizers, TGG rules declaratively define correspondences between source, target, and correspondence graphs. The engine compiles these rules into high-performance AssemblyScript dispatch tables in WebAssembly (`tgg_forward_dispatch`, `tgg_backward_dispatch`, `tgg_propagate_all_stale`), verified for confluence and termination via integrated **Critical Pair Analysis (CPA)**.

### 2. Semantic Theory Coordinator (Nelson-Oppen Multi-Solver)

Cross-domain verification is orchestrated by a generalized **Nelson-Oppen Semantic Theory Coordinator** (`@modelscript/runtime/formal/theory_coordinator`), exchanging equality facts, tight numeric intervals, and conflict clauses across **19 domain theory oracles** with CDCL(T) case splitting:

- **Ontology Domain (`OntologyTheoryOracle`)**: Tableau Description Logic (DL) reasoner, OWL2 bundle closure, BFO ISO/IEC 21838-2 upper-level semantic alignment (`SemanticProjector`), concept subsumption, and scoped disjointness.
- **Constraint Domain (`ConstraintTheoryOracle`)**: Non-linear interval contraction via HC4 contractor, DPLL(T) arithmetic solver, and variable domain bounding.
- **Abstract Domain (`AbstractDomainOracle`)**: Octagon Difference Bound Matrices (DBM), 4D spatio-temporal intervals, and relational numerical bounds.
- **Continuous Safety & Reliability Domain (`ContinuousSafetyOracle` / `SafetyTheoryOracle`)**: Reachability analysis via zonotopes, constrained zonotopes, star sets, Sum-of-Squares (SOS) barrier certificates, Fault Tree Analysis (FTA), Minimal Cut Sets (MCS), and ISO 26262 / DO-178C safety metrics.
- **Dynamic Simulation Domain (`DynamicSimulationOracle`)**: DAE numerical trajectory integration, Signal Temporal Logic (STL) quantitative robustness monitoring, and tolerance propagation.
- **Spatial Physics Domain (`SpatialPhysicsOracle`)**: Watertight B-Rep CAD solid query, collision/clearance checks, geometric mass properties, 3D verification overlays (reachability tubes, SOS barrier shells, clearance vectors), and 3D FEA/CFD field coupling.
- **CAE Contract Domain (`CaeContractOracle`)**: FEA structural stress/deflection and CFD aerodynamic performance contract verification synchronized with the Digital Thread hypergraph.
- **Causalization Domain (`CausalizationOracle`)**: Pantelides Index-1 structural non-singularity, algebraic loop solvability, and Nyquist-Shannon sampling stability verification.
- **Dimensional Domain (`DimensionalOracle`)**: ISO 80000 7-element rational exponent vector (`[L, M, T, I, Θ, N, J]`) dimensional homogeneity, unit consistency, and cross-domain polyglot drift checking (`checkPolyglotPhysicalDrift`).
- **Entailment Domain (`EntailmentOracle`)**: V-Model requirements decomposition completeness proving ($\bigwedge R_{\text{child},i} \models R_{\text{parent}}$) with signed proof manifest generation.
- **Flow Algebra Domain (`FlowAlgebraOracle`)**: SysML v2 / KerML conjugated port involution (`~Port`), Kirchhoff conservative flow balancing, and 1D–3D CFD boundary flux coupling.
- **Tolerance Stack & UQ Domains (`ToleranceStackOracle`, `UqOracle`)**: STEP AP242 GD&T 1D/3D tolerance chain evaluation (Worst-Case, RSS, Six-Sigma $C_{pk}$) and stochastic Uncertainty Quantification via analytical CDFs and Monte Carlo sampling.
- **Radiology & Surgical CAS Domain (`RadiologyCasTheoryOracle`)**: QUANTEC organ-at-risk (OAR) radiotherapy DVH/BED/EQD2 dose constraints, Hadrontherapy Bragg peak range verification, $SE(3)$ surgical navigation transform orthogonality, Fitzpatrick Target Registration Error ($\text{TRE}$), and 2-manifold patient-specific cutting guide safety checks.
- **Additional Domain Oracles**: `ArrayTheoryOracle` (array read-over-write axioms), `BitVectorTheoryOracle` (fixed-width bit-vector arithmetic), `StringTheoryOracle` (string & regex constraints), `PowerGridTheoryOracle` (AC power flow & grid stability), `TelecomTheoryOracle` (RF MPE, DWDM GSNR & siting), `MarineMooringTheoryOracle` (catenary mooring & DNV-OS-E301), and `PressureVesselOracle` (ASME BPVC Sec. VIII Div. 1 pressure vessel rules) — see [`packages/runtime/README.md`](./packages/runtime/README.md).

### 3. Data-Oriented Linear Memory Simulation (DAE Arena)

The simulation runtime employs a zero-allocation Struct-of-Arrays (SoA) layout (`DAEBuilder`) in linear WebAssembly memory. Equations, variables, and expressions are lowered directly from linear parser CST nodes into integer arena handles, enabling microsecond Pantelides index reduction, Tarjan BLT partition sorting, alias elimination, Implicitly Restarted Arnoldi sparse eigenvalue extraction, and SIMD/WebGPU batched numerical solving without garbage collection overhead.

### 4. Salsa-Based Incremental Computation

Inspired by Rust's Salsa, compilation, name resolution, and specialized class instances are fully memoized on a demand-driven dependency graph. When an engineer modifies a single equation or parameter, only transitively affected queries and DAE blocks are re-flattened.

---

## Supported Languages & Domain Capabilities (174 Languages)

ModelScript provides first-class support for **174 engineering languages and simulation formats** under `languages/`, organized across domain clusters and powered by native WebAssembly parsers, linear-memory CST arenas, static pre-flight linters, and direct `DAEBuilder` lowering.

> **Maturity Tiers** (enforced in `package.json#modelscript.tier` via `pnpm run lint:manifests` and audited via `pnpm run audit:languages`; currently **`0 Beta`**, **`19 Alpha`**, **`155 Pre-Alpha`**):
>
> - **`Beta`** — Externally conformance-certified (`modelscript.betaCertified: true`) with $\ge 100$ test files and $\ge 500$ test cases across all 6 hardened pillars.
> - **`Alpha`** — Domain-complete across all 6 hardened pillars (native parser, static domain linter, `DAEBuilder`/solver lowering, numerical benchmarks, zero-GC arena, and LSP services) with $\ge 10\text{k}$ `src/` LOC and $\ge 10$ test files (or curated priority coverage with $\ge 8$ test files).
> - **`Pre-Alpha`** — Early-stage native parser and DAE lowering undergoing 6-pillar verification.

### 1. Native & Core Systems Engineering (11)

| Language & Directory                                                    | Extensions                 |  Maturity   | Domain & Core Capabilities                                                                                                                                                                                                                                           |
| :---------------------------------------------------------------------- | :------------------------- | :---------: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ModelScript**<br>[`languages/modelscript/`](./languages/modelscript/) | `.msx`                     | `Pre-Alpha` | Unified declarative multi-domain language combining acausal physical equations, hierarchical state machines, spatial CAD constraints, and direct compilation to the WebAssembly DAE arena.                                                                           |
| **Modelica**<br>[`languages/modelica/`](./languages/modelica/)          | `.mo`                      |   `Alpha`   | Complete Modelica 3.x equation-based modeling; native AssemblyScript flattening kernel (`ModelicaFlattener`) supporting `hybrid`, `wasm`, `ts`, and `diff` modes; connector balancing; BLT partitioning; and OMC conformance.                                        |
| **AMPL**<br>[`languages/ampl/`](./languages/ampl/)                      | `.mod`, `.dat`, `.nl`      |   `Alpha`   | Algebraic modeling language for mathematical optimization (LP, MILP, NLP, MINLP), relational set and multidimensional array unrolling, automatic differentiation tape lowering, ASL `.nl` / MPS interchange, and native COIN-OR (CLP/CBC/IPOPT) WebAssembly solving. |
| **SysML v2 / KerML**<br>[`languages/sysml2/`](./languages/sysml2/)      | `.sysml`, `.kerml`         |   `Alpha`   | OMG Systems Modeling Language v2 & KerML parsing, standard library snapshot, structural part/port definitions, state machine & fUML activity execution, decision table verification, and requirements allocation.                                                    |
| **SSP 1.0**<br>[`languages/ssp/`](./languages/ssp/)                     | `.ssp`, `.ssd`, `.ssv`     | `Pre-Alpha` | System Structure and Parameterization standard packaging, multi-FMU co-simulation topologies (`SystemStructure.ssd`), parameter value catalogs (`.ssv`), and signal dictionary mappings (`.ssm`).                                                                    |
| **ReqIF**<br>[`languages/reqif/`](./languages/reqif/)                   | `.reqif`, `.reqifz`        |   `Alpha`   | OMG Requirements Interchange Format v1.2 parsing, `SPEC-OBJECTS` / `SPEC-RELATIONS` traceability graph extraction, suspect-link detection, and bidirectional SysML v2 requirement synchronization.                                                                   |
| **MagicDraw**<br>[`languages/magicdraw/`](./languages/magicdraw/)       | `.mdzip`, `.mdxml`, `.xmi` | `Pre-Alpha` | MagicDraw / Cameo Systems Modeler `.mdzip` archive & OMG UML 2.x / SysML 1.x XMI parsing, clean-room OMG standard profiles & QUDV units, BDD/IBD/REQ/PAR/STM diagram rendering, lints (`M9921`–`M9934`), and SysML v2 / ReqIF / Modelica / DAE projections.          |
| **NIST OSCAL**<br>[`languages/oscal/`](./languages/oscal/)              | `.json`, `.xml`            | `Pre-Alpha` | NIST Open Security Controls Assessment Language (OSCAL 1.1.x) parsing, SP 800-53 rev 5 catalog baseline resolution, Cyber-Physical Systems (CPS) security control mapping, and regulatory compliance verification.                                                   |
| **OWL 2**<br>[`languages/owl2/`](./languages/owl2/)                     | `.owl`, `.ofn`             |   `Alpha`   | W3C OWL 2 Functional-Style Syntax parsing, Tableau Description Logic (DL) reasoning, BFO ISO/IEC 21838-2 alignment, concept subsumption, Manchester syntax rendering, OWL 2 DL/EL profile linting, and SPARQL-DL querying.                                           |
| **SPARQL 1.1**<br>[`languages/sparql/`](./languages/sparql/)            | `.rq`, `.sparql`           | `Pre-Alpha` | Native W3C SPARQL 1.1 Query & Update WASM GLR parser, algebra compiler, generalized Leapfrog Triejoin (WCOJ) engine, and direct triple-store adapters (`WasmOntologyReasoner`, `WasmOntologyStore`, `PagedStorageEngine`, `SqliteRdfSource`).                        |
| **CSV**<br>[`languages/csv/`](./languages/csv/)                         | `.csv`                     | `Pre-Alpha` | High-throughput tabular data parsing, RFC 4180 structural linting, experimental sensor telemetry ingestion, trajectory regression comparison, and parameter calibration datasets.                                                                                    |

### 2. Electrical Power Grids, RF, Telecommunications & Electronics (32)

| Language & Directory                                                       | Extensions                                             |  Maturity   | Domain & Core Capabilities                                                                                                                                                                                                                                                                                             |
| :------------------------------------------------------------------------- | :----------------------------------------------------- | :---------: | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **PSCAD**<br>[`languages/pscad/`](./languages/pscad/)                      | `.pscx`, `.pslx`, `.psout`                             |   `Alpha`   | Electromagnetic transient (EMT) parsing, Dommel companion-circuit & Bergeron traveling-wave line simulation, Gustavsen-Semlyen rational Vector Fitting, RMS-vs-EMT Phase-Mode Ratio (PMR) benchmarking, IEEE 2800-2022 ride-through verification, COMTRADE `.cfg`/`.dat` I/O, and Modelica/SLD projection.             |
| **ATP-EMTP**<br>[`languages/atp/`](./languages/atp/)                       | `.atp`, `.dat`                                         | `Pre-Alpha` | Alternative Transients Program (ATP-EMTP) card-deck parsing, Dommel companion-matrix trapezoidal transient integration, time-controlled breaker switches, and DAE arena lowering.                                                                                                                                      |
| **RTDS RSCAD**<br>[`languages/rtds/`](./languages/rtds/)                   | `.dft`, `.rtds`                                        | `Pre-Alpha` | RTDS RSCAD Draft (`.dft`) real-time digital simulator & HIL netlist parsing, EMT time-step validation, ATP-EMTP card-deck projection, and linear-memory `DAEBuilder` lowering.                                                                                                                                         |
| **PSS/E**<br>[`languages/psse/`](./languages/psse/)                        | `.raw`, `.dyr`                                         |   `Alpha`   | PSS/E v33/v34 transmission grid parsing, Newton-Raphson AC power flow, WebGPU 70k-bus N-1 ACCC contingency screening, IEEE C37.118 PMU hybrid playback & `.dyr` calibration, WECC collector equivalencing, NERC PRC-019/024/025 protection auditing, and Single-Line Diagram (SLD) synthesis.                          |
| **CIM / CGMES**<br>[`languages/cgmes/`](./languages/cgmes/)                | `.xml`, `.rdf`                                         | `Pre-Alpha` | ENTSO-E Common Grid Model Exchange Standard (CGMES v2.4.15/v3.0 / IEC 61970) RDF/XML parsing (EQ/TP/SSH/SV), node-breaker topology processing, PSS/E base case projection, and OpenIPSL Modelica synthesis.                                                                                                            |
| **OpenDSS**<br>[`languages/opendss/`](./languages/opendss/)                | `.dss`                                                 | `Pre-Alpha` | EPRI OpenDSS unbalanced multi-phase distribution network parsing, multi-phase Y-bus & forward-backward sweep power flow, short-circuit, IEEE 519 harmonics, TCC protection, FLISR, VVO, DER hosting capacity analysis, and Modelica projection.                                                                        |
| **GridLAB-D**<br>[`languages/gridlabd/`](./languages/gridlabd/)            | `.glm`                                                 | `Pre-Alpha` | PNNL GridLAB-D distribution & DER simulation DSL (`.glm`) parsing, WASM GLR grammar, semantic linting, LSP services, and linear-memory `DAEBuilder` lowering for feeders, transformers, loads, and solar/inverter DERs.                                                                                                |
| **CYME**<br>[`languages/cyme/`](./languages/cyme/)                         | `.sxst`, `.cyme`                                       | `Pre-Alpha` | Eaton CYME (`CYMDIST`) distribution feeder (`.sxst` XML / ASCII) parsing, semantic linting, OpenDSS `.dss` projection, and linear-memory `DAEBuilder` lowering.                                                                                                                                                        |
| **PowerFactory**<br>[`languages/powerfactory/`](./languages/powerfactory/) | `.dz`, `.pfd`, `.xml`, `.dsl`                          | `Pre-Alpha` | DIgSILENT PowerFactory project archive, XML object models, union-find breaker reduction, IEC 60909 short-circuit corrections, DSL transfer function compiler, SLD heatmap rendering, and PSS/E / Modelica projection.                                                                                                  |
| **GE PSLF**<br>[`languages/pslf/`](./languages/pslf/)                      | `.epc`, `.dyd`                                         | `Pre-Alpha` | GE PSLF power flow (`.epc`) and dynamic simulation (`.dyd`) parsing, WECC renewable/synchronous dynamic model mapping, bidirectional PSS/E projection, and topology linter.                                                                                                                                            |
| **PowerWorld**<br>[`languages/powerworld/`](./languages/powerworld/)       | `.aux`                                                 | `Pre-Alpha` | PowerWorld Simulator Auxiliary (`.aux`) transmission power flow, contingency, and script parsing, WASM GLR grammar, semantic linting, PSS/E `.raw` projection, and linear-memory `DAEBuilder` lowering.                                                                                                                |
| **PLS-CADD**<br>[`languages/plscadd/`](./languages/plscadd/)               | `.pol`, `.loa`, `.plscadd`                             | `Pre-Alpha` | Bentley PLS-CADD overhead transmission line sag-tension, ground clearance checking, Carson/GMD `R/X` impedance derivation, and linear-memory `DAEBuilder` lowering.                                                                                                                                                    |
| **MATPOWER**<br>[`languages/matpower/`](./languages/matpower/)             | `.m`, `.matpower`                                      | `Pre-Alpha` | MATPOWER AC/DC power flow and optimal power flow (OPF) case parsing, lossless bidirectional PSS/E projection, linear-memory DAE arena lowering, and grid benchmark solving.                                                                                                                                            |
| **PyPSA**<br>[`languages/pypsa/`](./languages/pypsa/)                      | `.pypsa`, `.pypsa.json`                                | `Pre-Alpha` | PyPSA / GenX capacity expansion, sector-coupled energy system, and nodal DC-OPF network parsing, semantic linting, AMPL optimization export, and `DAEBuilder` lowering.                                                                                                                                                |
| **ASPEN OneLiner**<br>[`languages/oneliner/`](./languages/oneliner/)       | `.olx`, `.dxt`                                         | `Pre-Alpha` | ASPEN OneLiner / CAPE short-circuit & relay coordination deck parsing, symmetrical component fault analysis (3-phase/SLG), IEEE C37.112 TOC curves, breaker rating checks, and DAE lowering.                                                                                                                           |
| **SEL Relay Settings**<br>[`languages/sel/`](./languages/sel/)             | `.rcf`, `.rdb`, `.sel`, `.txt`                         | `Pre-Alpha` | Schweitzer Engineering Laboratories (SEL) relay settings parsing (SEL-311/411/751/700), IEEE C37.112 TOC curves, multi-zone distance reach, SELogic equation solver, and DAE lowering.                                                                                                                                 |
| **COMTRADE**<br>[`languages/comtrade/`](./languages/comtrade/)             | `.cfg`, `.dat`, `.cff`                                 | `Pre-Alpha` | IEEE C37.111 / IEC 60255-24 transient & disturbance recording parsing, sliding 1-cycle DFT dynamic phasor extraction, fault playback lowering to linear-memory `DAEBuilder` arena, and CFF container serialization.                                                                                                    |
| **IEC 61850 SCL**<br>[`languages/scl/`](./languages/scl/)                  | `.scd`, `.cid`, `.icd`, `.ssd`                         | `Pre-Alpha` | IEC 61850 Substation Configuration Language (SCL Ed. 2.1) parsing, GOOSE & Sampled Values communication stream validation, Type 1A trip latency verification, node-breaker SLD projection, and DAE arena automation lowering.                                                                                          |
| **DNP3 / IEEE 1815**<br>[`languages/dnp3/`](./languages/dnp3/)             | `.dnp3`, `.xml`, `.json`                               | `Pre-Alpha` | IEEE Std 1815-2012 / DNP3 SCADA device profile parsing (XML/JSON), RTU/PLC point list compilation (BI/BO/AI/AO/CTR), analog deadband event filtering, engineering unit scaling, and DAE arena lowering.                                                                                                                |
| **IEC 60870-5-104**<br>[`languages/iec104/`](./languages/iec104/)          | `.iec104`, `.104`                                      | `Pre-Alpha` | IEC 60870-5-104 SCADA telecontrol profile compilation (M_SP/M_DP/M_ME/M_IT/C_SC/C_SE), APCI k/w window & ASDU validation, IOA point mapping, and DAE arena lowering.                                                                                                                                                   |
| **IEEE C37.118**<br>[`languages/c37118/`](./languages/c37118/)             | `.c37118`, `.pmu`                                      | `Pre-Alpha` | IEEE C37.118.2 synchrophasor (PMU/PDC) configuration & frame parsing, IDCODE/rate/ROCOF validation, and linear-memory `DAEBuilder` lowering.                                                                                                                                                                           |
| **OCPP**<br>[`languages/ocpp/`](./languages/ocpp/)                         | `.ocpp`, `.ocpp.json`, `.cpo`                          | `Pre-Alpha` | Open Charge Point Protocol (OCPP 2.0.1 / 1.6J) EV public charging & smart charging profile parsing, transformer power capacity allocation, and DAE lowering.                                                                                                                                                           |
| **OpenADR**<br>[`languages/openadr/`](./languages/openadr/)                | `.oadr`, `.oadr.xml`, `.oadr.json`                     | `Pre-Alpha` | Open Automated Demand Response (OpenADR 2.0b / 3.0) grid flexibility, dynamic pricing, and curtailment dispatch package for ModelScript.                                                                                                                                                                               |
| **SPICE**<br>[`languages/spice/`](./languages/spice/)                      | `.cir`, `.sp`, `.spice`                                |   `Alpha`   | Berkeley SPICE / LTspice / Ngspice netlist parsing, Modified Nodal Analysis (MNA) conservation lowering (`DAEBuilder`), MOSFET/BJT/diode device models, floating node & voltage-loop linting, and Modelica projection.                                                                                                 |
| **KiCad**<br>[`languages/kicad/`](./languages/kicad/)                      | `.kicad_pcb`, `.kicad_sch`, `.kicad_sym`, `.kicad_mod` |   `Alpha`   | KiCad 6/7/8/9 S-expression WASM GLR parser, `.kicad_pcb` ↔ `@modelscript/cad` `PCBLayout` bridge (DRC, 3D PCBA, IPC-2581/ODB++/IDX/Specctra/Gerber), multi-sheet hierarchical netlist & ERC, direct MNA + Shockley diode `DAEBuilder` lowering, SPICE projection, trace RLGC/impedance parasitics, and cross-file LSP. |
| **atopile**<br>[`languages/atopile/`](./languages/atopile/)                | `.ato`                                                 | `Pre-Alpha` | Code-first electronic hardware DSL WASM GLR parser, physical SI units & worst-case tolerance `assert` verification, Monte Carlo tolerance UQ, multi-file hierarchical `NetlistGraph`/BOM elaboration, and direct MNA `DAEBuilder` lowering.                                                                            |
| **Diode Zener**<br>[`languages/zener/`](./languages/zener/)                | `.zen`                                                 | `Pre-Alpha` | Diode Zener (`.zen` Starlark) code-first electronic hardware & PCB design language: WASM GLR parser, sandboxed Starlark elaboration to `NetlistGraph`/BOM, `@modelscript/eda` PCB placement/autorouting/DRC, `Z1001`–`Z4003` linting, and MNA `DAEBuilder` lowering.                                                   |
| **Verilog-A**<br>[`languages/verilog-a/`](./languages/verilog-a/)          | `.va`, `.vams`                                         | `Pre-Alpha` | Accellera Verilog-A / Verilog-AMS analog behavioral hardware description parsing, `discipline`/`nature` extraction, branch contribution (`V(p,n) <+ ...`, `I(p,n) <+ ddt(...)`) lowering to DAE arena, and Modelica export.                                                                                            |
| **IBIS**<br>[`languages/ibis/`](./languages/ibis/)                         | `.ibs`                                                 | `Pre-Alpha` | ANSI/EIA-656-B I/O Buffer Information Specification parsing, piecewise-linear pullup/pulldown & clamping diode I/V curve interpolation, dynamic output impedance & signal integrity eye analysis, monotonicity linting, and DAE lowering.                                                                              |
| **Touchstone**<br>[`languages/touchstone/`](./languages/touchstone/)       | `.s1p`–`.s32p`, `.ts2`                                 | `Pre-Alpha` | Touchstone v1.0/v2.0 N-port S/Y/Z network parameter parsing, spectral norm passivity verification ($\|\mathbf{S}(f)\|_2 \le 1$), Gustavsen-Semlyen rational Vector Fitting to state-space $(\mathbf{A},\mathbf{B},\mathbf{C},\mathbf{D})$, and DAE macromodel lowering.                                                |
| **Optical Transport**<br>[`languages/optical/`](./languages/optical/)      | `.sor`, `.json`                                        | `Pre-Alpha` | Telcordia/Bellcore Standard Optical Report (GR-196/SR-4731 `.sor`) binary OTDR trace codec, OpenROADM MSA & GNPy DWDM topology parsing, RWA & EDFA tilt modeling, multi-span power budget and GSNR evaluation, and fiber event localization.                                                                           |
| **RAN & Microwave**<br>[`languages/ran/`](./languages/ran/)                | `.adf`, `.pat`, `.msi`                                 | `Pre-Alpha` | NSMA WG16 (`.adf`/`.nsma`) & Planet (`.pat`/`.msi`) antenna pattern parsing, 3GPP 5G NR / LTE coverage & PCI planning, FCC OET-65 / ICNIRP RF MPE exclusion zones, FAA Part 77 / ICAO / ITU siting clearance, and BBU/RRH thermal DAE lowering.                                                                        |
| **Fiber Outside Plant**<br>[`languages/fiber/`](./languages/fiber/)        | `.geojson`, `.kml`                                     | `Pre-Alpha` | Optical fiber outside plant (OSP) cadastre parsing, ANSI/TIA-598-D 12-color strand/tube resolution, NESC C2 Rule 250B/C/D aerial catenary sag-tension solver, bidirectional OTDR-to-GIS fault localization, and thermal-mechanical strain DAE lowering.                                                                |

### 3. Fluid, Process, Subsurface, Civil Water & Nuclear Thermal-Hydraulics (16)

| Language & Directory                                                 | Extensions                                     |  Maturity   | Domain & Core Capabilities                                                                                                                                                                                                                                      |
| :------------------------------------------------------------------- | :--------------------------------------------- | :---------: | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **OLGA**<br>[`languages/olga/`](./languages/olga/)                   | `.opi`, `.olga`, `.key`                        |   `Alpha`   | Multiphase dynamic flow assurance parsing, 1D two-fluid / drift-flux hydrodynamic simulation, severe slugging (Bøe/Pots), hydrate/wax/asphaltene & NACE MR0175 sour corrosion verification, and SysML/Modelica projection.                                      |
| **PipelineStudio (LPS)**<br>[`languages/lps/`](./languages/lps/)     | `.lps`, `.tgx`, `.tlx`                         | `Pre-Alpha` | Gas and liquid transmission pipeline network parsing, Colebrook-White steady-state hydraulics, linepack inventory, isothermal Euler transient surge simulation, ASME B31.4/B31.8 MAOP checks, and Modelica projection.                                          |
| **Aspen Plus**<br>[`languages/aspen/`](./languages/aspen/)           | `.in`, `.inp`, `.bkp`                          | `Pre-Alpha` | Chemical process flowsheet parsing, Rachford-Rice isothermal vapor-liquid equilibrium (VLE) flash solving, RadFrac distillation stage balances, tear-stream convergence linting, and Modelica fluid process projection.                                         |
| **DEXPI**<br>[`languages/dexpi/`](./languages/dexpi/)                | `.dexpi`, `.pid.xml`                           | `Pre-Alpha` | DEXPI / Proteus XML P&ID plant model parsing, duplicate tag/ID & dangling piping connection linting, and flow/pressure topology lowering to `DAEBuilder`.                                                                                                       |
| **BatchML**<br>[`languages/batchml/`](./languages/batchml/)          | `.batchml`, `.b2mml.xml`                       | `Pre-Alpha` | ANSI/ISA-88 BatchML Master Recipe parsing, unreachable step & missing equipment requirement linting, and discrete state-machine lowering to `DAEBuilder`.                                                                                                       |
| **DWSIM**<br>[`languages/dwsim/`](./languages/dwsim/)                | `.dwxmz`, `.dwsim.xml`                         | `Pre-Alpha` | DWSIM open-source chemical process flowsheet parsing (streams, unit ops, property packages), dangling stream & T/P linting, and flow/energy `DAEBuilder` lowering.                                                                                              |
| **ThermoML**<br>[`languages/thermoml/`](./languages/thermoml/)       | `.thermoml`, `.tml.xml`                        | `Pre-Alpha` | IUPAC ThermoML experimental thermophysical property data parsing (`PureOrMixtureData`, `NumValues`, uncertainty), mole-fraction/compound linting, and observable `DAEBuilder` lowering.                                                                         |
| **IWA ASM**<br>[`languages/asm/`](./languages/asm/)                  | `.asm`, `.bsm`, `.wrrf`                        | `Pre-Alpha` | IWA Activated Sludge Models (ASM1, ASM2d, ASM3, ADM1) biokinetics, Petersen matrix stoichiometric rates, BSM1 wastewater benchmark, Takács 10-layer clarifier sedimentation, and DAE arena lowering.                                                            |
| **OGC WaterML**<br>[`languages/waterml/`](./languages/waterml/)      | `.waterml`, `.wml2`, `.xml`, `.json`           | `Pre-Alpha` | OGC WaterML 2.0 / TimeseriesML hydrologic telemetry parsing (XML/JSON), stage-discharge rating curve fitting ($Q=a(h-h_0)^b$), HEC-RAS flow hydrograph / EPANET pattern projections, and DAE lowering.                                                          |
| **ECLIPSE**<br>[`languages/eclipse/`](./languages/eclipse/)          | `.data`, `.dat`, `.inc`                        | `Pre-Alpha` | ECLIPSE-compatible 100/300 black-oil reservoir deck parsing (`RUNSPEC`, `GRID`, `PROPS`, `SOLUTION`, `SCHEDULE`), multiphase Darcy depletion & Peaceman wellbore inflow solver, PVT table linting, and DAE lowering.                                            |
| **EPANET**<br>[`languages/epanet/`](./languages/epanet/)             | `.inp`                                         | `Pre-Alpha` | US EPA pressurized municipal water distribution network parsing, Todini & Pilati Global Gradient Method (GGM), MOC water-hammer transients, chlorine/DBP water quality, GeoJSON GIS ingestion, US EPA LCRR/LCRI compliance export, and DAE/Modelica projection. |
| **SWMM**<br>[`languages/swmm/`](./languages/swmm/)                   | `.inp`                                         | `Pre-Alpha` | US EPA Storm Water Management Model v5 urban drainage parsing, Manning open-channel & Saint-Venant dynamic wave routing, LID sizing, GeoJSON GIS ingestion, US EPA NPDES NetDMR CSO/SSO compliance export, and DAE/Modelica projection.                         |
| **RELAP5-3D**<br>[`languages/relap5/`](./languages/relap5/)          | `.i`, `.inp`, `.r5`                            | `Pre-Alpha` | US NRC nuclear reactor thermal-hydraulics deck parsing (hydrodynamic volumes, junctions, heat structures, trips), in-WASM 6-group delayed neutron point-kinetics solver with Doppler/moderator feedback, and DAE lowering.                                      |
| **EnergyPlus**<br>[`languages/energyplus/`](./languages/energyplus/) | `.idf`, `.epjson`                              | `Pre-Alpha` | US DOE building energy simulation parsing (`Zone`, `Material`, `Construction`, 3D `BuildingSurface:Detailed`), polygon convexity & interzone surface linting, multi-zone RC thermal network DAE lowering, and Modelica sync.                                    |
| **HEC-HMS**<br>[`languages/hec-hms/`](./languages/hec-hms/)          | `.basin`, `.hms`, `.met`                       | `Pre-Alpha` | USACE HEC-HMS watershed rainfall-runoff hydrology, SCS Curve Number loss, unit hydrograph convolution, Muskingum channel routing, HEC-RAS `.u01` unsteady boundary flow export, and DAE lowering.                                                               |
| **HEC-RAS**<br>[`languages/hec-ras/`](./languages/hec-ras/)          | `.g01`–`.g99`, `.u01`, `.f01`, `.prj`          | `Pre-Alpha` | USACE HEC-RAS 1D/2D river hydraulics, open-channel cross sections, standard-step backwater curves, and Saint-Venant DAE lowering.                                                                                                                               |
| **TOUGH**<br>[`languages/tough/`](./languages/tough/)                | `.tough`, `.dat`, `.inp`                       | `Pre-Alpha` | LBNL TOUGH2/TOUGH3 non-isothermal multiphase flow in fractured porous media, geothermal reservoirs, grid block connectivity (`ELEME`/`CONNE`), and mass-energy balance DAE lowering.                                                                            |
| **20-sim**<br>[`languages/twentysim/`](./languages/twentysim/)       | `.emx`, `.emxz`, `.sid`                        | `Pre-Alpha` | Controllab 20-sim multi-domain Bond Graph and SIDOPS/SIDOPS+ modeling, `.emx`/`.emxz` container parsing, SCAP causality verification, RK4 simulation, SVG rendering, bidirectional Modelica TGG, and `DAEBuilder` lowering.                                     |
| **MODFLOW**<br>[`languages/modflow/`](./languages/modflow/)          | `.dis`, `.npf`, `.wel`, `.riv`, `.chd`, `.nam` | `Pre-Alpha` | USGS MODFLOW 6 multi-layer aquifer groundwater flow, structured grid discretization, Darcy conductances, well abstraction, and river exchange DAE lowering.                                                                                                     |
| **LandGEM**<br>[`languages/landgem/`](./languages/landgem/)          | `.landgem`, `.lfg`, `.biogas`                  | `Pre-Alpha` | US EPA LandGEM landfill gas first-order decay methane kinetics, anaerobic digestion (ADM1) CSTR biochemical balances, and RNG / CHP power recovery DAE lowering.                                                                                                |
| **LAS**<br>[`languages/las/`](./languages/las/)                      | `.las`                                         | `Pre-Alpha` | CWLS Log ASCII Standard (1.2 / 2.0 / 3.0) well-log parsing, wrapped & delimited data ingestion, `NULL` normalization, `@modelscript/simulate/charts` `IndexedDataset` conversion, and Modelica curve array generation.                                          |

### 4. Multibody, Automotive, Robotics, Marine & Rail (10)

| Language & Directory                                                       | Extensions                |  Maturity   | Domain & Core Capabilities                                                                                                                                                                                                       |
| :------------------------------------------------------------------------- | :------------------------ | :---------: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Adams**<br>[`languages/adams/`](./languages/adams/)                      | `.adm`, `.cmd`, `.acf`    | `Pre-Alpha` | Multibody dynamics deck & command script parsing, Grübler-Kutzbach mobility & redundant constraint analysis, IMPACT contact and bushing force lowering to `DAEBuilder`, and `Modelica.Mechanics.MultiBody` projection.           |
| **SIMPACK**<br>[`languages/simpack/`](./languages/simpack/)                | `.spck`, `.sim`, `.fbi`   | `Pre-Alpha` | Multibody systems & Craig-Bampton flexible body (`.fbi`) parsing, in-WASM spatial kinematics, Baumgarte stabilization & Newton-Raphson kinematic loop closure, Berg hydro-mount bushing model, and DAE/Modelica projection.      |
| **GENSYS**<br>[`languages/gensys/`](./languages/gensys/)                   | `.calc`, `.run`, `.trax`  | `Pre-Alpha` | Railway vehicle dynamics & track geometry parsing, in-WASM SIMD Kalker FASTSIM & Polach creep force solvers, UIC60/S1002 wheel-rail contact, ERRI/FRA track PSD synthesis, EN 14067-6 cross-wind, and EN 14363 homologation.     |
| **GT-SUITE**<br>[`languages/gtsuite/`](./languages/gtsuite/)               | `.gtm`, `.gtx`, `.gtd`    | `Pre-Alpha` | 1D powertrain and engine deck parsing, Wiebe combustion burn rate, Woschni heat transfer, slider-crank kinematics, turbocharger maps, 1D gas dynamics solver, and Modelica/SSP export.                                           |
| **SIMA**<br>[`languages/sima/`](./languages/sima/)                         | `.sima`, `.stask`, `.sys` | `Pre-Alpha` | SIMO/RIFLEX-compatible offshore marine card deck & archive parsing, Cummins 6-DOF floater dynamics, analytical inelastic catenary mooring solver, DNV-OS-E301 tension safety factor verification, and polar spread diagrams.     |
| **URDF / SDF**<br>[`languages/urdf/`](./languages/urdf/)                   | `.urdf`, `.sdf`, `.world` |   `Alpha`   | ROS 2 Robot Description Format & Gazebo SDF parsing, kinematic tree & triangle-inequality inertia tensor validation, Newton-Euler rigid-body DAE lowering, and `Modelica.Mechanics.MultiBody` projection.                        |
| **OpenDRIVE**<br>[`languages/opendrive/`](./languages/opendrive/)          | `.xodr`                   | `Pre-Alpha` | ASAM OpenDRIVE v1.4–v1.8 road network parsing, analytical clothoid (Euler spiral), arc, and cubic polynomial reference line evaluation, $C^1$ heading continuity verification, and 6-DOF vehicle road-tire DAE lowering.         |
| **OpenSCENARIO**<br>[`languages/openscenario/`](./languages/openscenario/) | `.xosc`, `.osc`           | `Pre-Alpha` | ASAM OpenSCENARIO v1.x XML & v2.0 DSL autonomous driving scenario parsing, closed-loop actor maneuver/trigger simulation, Time-to-Collision (TTC) & IEEE 2846 RSS longitudinal safety margin verification, and DAE lowering.     |
| **AUTOSAR**<br>[`languages/autosar/`](./languages/autosar/)                | `.arxml`                  | `Pre-Alpha` | AUTOSAR Classic & Adaptive R22-11 `.arxml` parsing, Software Component (`SWC`), Sender/Receiver & Client/Server port interface validation, runnable WCET utilization & CAN/FlexRay PDU bit-packing linting, and Modelica export. |
| **CAN DBC**<br>[`languages/can-dbc/`](./languages/can-dbc/)                | `.dbc`                    | `Pre-Alpha` | Vector CAN / CAN-FD signal database parsing, Intel/Motorola frame codec, bit-overlap & bus-load linting (`M9601`–`M9610`), `DAEBuilder` lowering, and AUTOSAR/Modelica projection.                                               |
| **ASAM MDF4**<br>[`languages/mdf4/`](./languages/mdf4/)                    | `.mf4`, `.mdf`            | `Pre-Alpha` | ASAM MDF4 binary log parser/writer (`##DT`/`##DZ`), CAN-in-MDF4 bus decoding via `@modelscript/can-dbc`, `TrajectoryTrace`/`StlMonitor` bridge, and `DAEBuilder` lowering.                                                       |
| **MCAP / ROS 2**<br>[`languages/mcap/`](./languages/mcap/)                 | `.mcap`                   | `Pre-Alpha` | MCAP v0 / ROS 2 bag binary log reader/writer, CDR decoding (`Odometry`, `Twist`, `PoseStamped`), STL monitoring, and disengagement-to-OpenSCENARIO scenario mining.                                                              |
| **ASAM OSI**<br>[`languages/asam-osi/`](./languages/asam-osi/)             | `.osi`, `.osi.json`       | `Pre-Alpha` | ASAM Open Simulation Interface 3.x protobuf & JSON parser, ISO 8855 linter (`M9751`–`M9760`), bidirectional OpenSCENARIO bridge, OSMP co-simulation support, and `DAEBuilder` lowering.                                          |
| **GTFS**<br>[`languages/gtfs/`](./languages/gtfs/)                         | `.gtfs`, `.gtfs-rt`       | `Pre-Alpha` | General Transit Feed Specification transit routes, stop times, e-Bus kinematic traction power, and depot charging DAE lowering.                                                                                                  |

### 5. Aerospace, Flight Dynamics, Astrodynamics & Controls (7)

| Language & Directory                                                       | Extensions                      |  Maturity   | Domain & Core Capabilities                                                                                                                                                                                                          |
| :------------------------------------------------------------------------- | :------------------------------ | :---------: | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Simulink**<br>[`languages/simulink/`](./languages/simulink/)             | `.slx`, `.mdl`                  | `Pre-Alpha` | Simulink-compatible `.slx` (OPC ZIP XML) and legacy `.mdl` block diagram parsing, Stateflow chart extraction, algebraic loop & sample-time hit linting, direct lowering to `DAEBuilder`, and `Modelica.Blocks` projection.          |
| **EASY5**<br>[`languages/easy5/`](./languages/easy5/)                      | `.ez5`, `.ezm`, `.dat`          | `Pre-Alpha` | EASY5-compatible schematic & macro library parsing, continuous/discrete control block topology extraction, state-space linearization ($A, B, C, D$), Bode/Nyquist frequency response, and Modelica/SSP export.                      |
| **JSBSim**<br>[`languages/jsbsim/`](./languages/jsbsim/)                   | `.xml`                          | `Pre-Alpha` | JSBSim 2.0 6-DOF flight dynamics model (`<fdm_config>`) parsing, ISA atmosphere & aerodynamic coefficient evaluation, flight control system (FCS) channel validation, RK4 trajectory integration, and Modelica projection.          |
| **ROCETS**<br>[`languages/rocets/`](./languages/rocets/)                   | `.roc`, `.inp`, `.deck`         | `Pre-Alpha` | NASA liquid rocket engine propulsion deck parsing, cryogenic turbopump/turbine shaft power balance cycle solver, injector/regenerative cooling jacket pressure drop, transient startup/shutdown simulation, and DAE lowering.       |
| **CCSDS / XTCE**<br>[`languages/ccsds/`](./languages/ccsds/)               | `.oem`, `.opm`, `.omm`, `.xtce` | `Pre-Alpha` | CCSDS Orbit Ephemeris/Parameter/Mean-Elements KVN & OMG XTCE satellite telemetry parsing, 6-DOF Cowell orbit propagator ($J_2$ oblateness, drag, solar radiation pressure), bit-packing overlap linting, and SysML/Modelica export. |
| **PLCopen IEC 61131-3**<br>[`languages/plcopen/`](./languages/plcopen/)    | `.st`, `.iec`, `.plcxml`        | `Pre-Alpha` | IEC 61131-3 Structured Text (`.st`) and PLCopen TC6 XML (`.plcxml`) industrial control parsing, deterministic scan-cycle state machine lowering to synchronous clocked DAE equations, and `Modelica_Synchronous` export.            |
| **AutomationML**<br>[`languages/automationml/`](./languages/automationml/) | `.aml`                          | `Pre-Alpha` | IEC 62714 AutomationML (CAEX 2.15/3.0) mechatronic plant topology parsing, virtual commissioning connector validation, co-simulation orchestration bridge, and PLCopen/Modelica projection.                                         |

### 6. 3D CAD, Digital Metrology & Continuum Physics — FEA / CFD / QIF (6)

| Language & Directory                                           | Extensions                      |  Maturity   | Domain & Core Capabilities                                                                                                                                                                                                             |
| :------------------------------------------------------------- | :------------------------------ | :---------: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **STEP (ISO 10303)**<br>[`languages/step/`](./languages/step/) | `.step`, `.stp`, `.p21`         |   `Alpha`   | ISO 10303-21 (AP203/AP214/AP242) Clear Text Encoding parsing, B-Rep topological entity graph traversal, assembly hierarchy extraction, GD&T datum/tolerance validation, and solid volume/centroid integration.                         |
| **IFC (ISO 16739)**<br>[`languages/ifc/`](./languages/ifc/)    | `.ifc`, `.ifcspf`               |   `Alpha`   | IFC4 / IFC4X3 BIM parsing, spatial/MEP indexing, 3D mesh & 2D floorplan compilation, buildingSMART IDS & BVH clash linting, Z3/SMT code verification, EnergyPlus/Modelica/SysML2 TGGs, and thermal `DAEBuilder` lowering.              |
| **QIF (ISO 23952)**<br>[`languages/qif/`](./languages/qif/)    | `.qif`, `.xml`                  |   `Alpha`   | Quality Information Framework (QIF 3.0) digital metrology parsing, ASME Y14.5 / ISO 1101 GD&T datum evaluation, STEP AP242 CAD feature association, and Statistical Process Control ($C_p, C_{pk}$) calculation.                       |
| **OpenSCAD**<br>[`languages/scad/`](./languages/scad/)         | `.scad`                         |   `Alpha`   | Constructive Solid Geometry (CSG) AST evaluation, 3D boolean transformations (`union`, `difference`, `intersection`, `hull`), parametric dimension extraction, surgical AST writeback, and STEP/Modelica CAD synchronisation.          |
| **OpenUSD**<br>[`languages/usd/`](./languages/usd/)            | `.usd`, `.usda`, `.usdz`        |   `Alpha`   | Alliance for OpenUSD digital twin scene description, UsdPhysics rigid-body & joint kinematics, 64-byte aligned USDZ archiver, semantic linter (`USD_*`), and linear WebAssembly `DAEBuilder` lowering.                                 |
| **FEA**<br>[`languages/fea/`](./languages/fea/)                | `.fea`, `.inp`, `.bdf`          | `Pre-Alpha` | CalculiX/Abaqus (`.inp`), Nastran (`.bdf`), and declarative `.fea` structural mesh setup, Tet4/Tet10 thermo-elastic stiffness assembly, von Mises stress recovery, and CAE boundary contract verification.                             |
| **CFD**<br>[`languages/cfd/`](./languages/cfd/)                | `.cfd`, `.cfg`, `.su2`, `.foam` | `Pre-Alpha` | SU2 (`.cfg`/`.su2`), OpenFOAM (`.foam`), and declarative `.cfd` flow specification parsing, $y^+$ & Courant-Friedrichs-Lewy (CFL) mesh quality linting, WebGPU D3Q19 Lattice Boltzmann coupling, and aerodynamic drag/lift extraction. |

### 7. Chemistry, Systems/Synthetic Biology & Scientific Code (16)

| Language & Directory                                                       | Extensions                           |  Maturity   | Domain & Core Capabilities                                                                                                                                                                                                              |
| :------------------------------------------------------------------------- | :----------------------------------- | :---------: | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **SBML**<br>[`languages/sbml/`](./languages/sbml/)                         | `.sbml`, `.xml`                      | `Pre-Alpha` | Systems Biology Markup Language (Level 2 / Level 3) parsing, compartment/species/reaction stoichiometry matrix construction, MathML & infix kinetic law evaluation, RK4 concentration ODE solver, and DAE/Modelica lowering.            |
| **Antimony**<br>[`languages/antimony/`](./languages/antimony/)             | `.ant`                               | `Pre-Alpha` | Human-readable modular systems biology DSL (`model ... end`), submodel composition, rate/assignment rules, state-triggered events, RK4 integration, `DAEBuilder` lowering, and bidirectional SBML/Modelica projection.                  |
| **Cantera**<br>[`languages/cantera/`](./languages/cantera/)                | `.yaml`, `.cti`                      | `Pre-Alpha` | Gas-phase chemical kinetics & combustion mechanisms, NASA-7 thermochemical polynomials ($C_p^\circ, H^\circ, S^\circ$), modified Arrhenius & Troe falloff rates, batch reactor ODE solver, and `DAEBuilder`/Modelica lowering.          |
| **SMILES / SDF**<br>[`languages/smiles/`](./languages/smiles/)             | `.smi`, `.smarts`, `.mol`, `.sdf`    | `Pre-Alpha` | Zero-regex SMILES/SMARTS & MDL Molfile V2000/SDF molecular graph parser, Hückel $4n+2$ aromaticity & valence linter, Joback & Reid group-contribution critical property estimator ($T_b, T_c, P_c, V_c, \omega$), and Aspen/DAE export. |
| **MLXTRAN**<br>[`languages/mlxtran/`](./languages/mlxtran/)                | `.mlxtran`, `.txt`                   | `Pre-Alpha` | Monolix MLXTRAN clinical pharmacometrics & population PK/PD modeling (`[LONGITUDINAL]`, `[INDIVIDUAL]`, `[POPULATION]`, `EQUATION:`), multi-compartment ADME solver, live streaming visualizer, and DAE/Modelica lowering.              |
| **NMODL**<br>[`languages/nmodl/`](./languages/nmodl/)                      | `.mod`                               | `Pre-Alpha` | NEURON Model Description Language (NMODL) electrophysiology & ion channel kinetic mechanisms (`NEURON`, `PARAMETER`, `STATE`, `BREAKPOINT`, `DERIVATIVE`), Hodgkin-Huxley gating, morphological cable, and DAE lowering.                |
| **NMTRAN (NONMEM)**<br>[`languages/nmtran/`](./languages/nmtran/)          | `.ctl`, `.mod`                       | `Pre-Alpha` | Pharmacometrics & clinical PK/PD control stream parser (`$PROBLEM`, `$SUBROUTINES ADVAN1..13`, `$PK`, `$DES`, `$THETA`, `$OMEGA`), multi-dose (`II`/`ADDL`) AUC/$C_{\max}$/$t_{1/2}$ solver, and `DAEBuilder`/Modelica lowering.        |
| **PharmML (DDMoRe)**<br>[`languages/pharmml/`](./languages/pharmml/)       | `.pharmml`, `.xml`                   | `Pre-Alpha` | DDMoRe PharmML XML pharmacometrics parser (`StructuralModel`, `ParameterModel`, `VariabilityModel`, `ObservationModel`, `TrialDesign`), structural/variability/PK linter, PK/PD `DAEBuilder` lowering, and LSP services.                |
| **LAMMPS**<br>[`languages/lammps/`](./languages/lammps/)                   | `.in`, `.lmp`, `.lammps`             | `Pre-Alpha` | LAMMPS molecular dynamics script grammar & parser (`units`, `atom_style`, `pair_style`, `pair_coeff`, `fix`, `timestep`, `thermo`, `run`), integrator/timestep/force-field linter, and ensemble observable `DAEBuilder` lowering.       |
| **SBOL3**<br>[`languages/sbol/`](./languages/sbol/)                        | `.sbol`, `.ttl`                      | `Pre-Alpha` | Synthetic Biology Open Language (SBOL3 RDF/XML & Turtle) genetic circuit parser, Sequence Ontology (`SO`) & SBO interaction verification, Hill transcriptional activation/repression ODE solver, and SBML/Modelica projection.          |
| **BioNetGen (BNGL)**<br>[`languages/bngl/`](./languages/bngl/)             | `.bngl`                              | `Pre-Alpha` | Rule-based biochemical modeling of multiprotein complexes and site-specific phosphorylation (`L(r!1).R(l!1,Y~P)`), automated rule-expansion reaction network generation, RK4/observable solver, and SBML/Modelica/DAE lowering.         |
| **SED-ML**<br>[`languages/sedml/`](./languages/sedml/)                     | `.sedml`                             | `Pre-Alpha` | COMBINE Simulation Experiment Description Markup Language (L1V3/L1V4), KiSAO solver selection, uniform time-course & parameter-change execution, MathML `dataGenerator` post-processing, and Modelica experiment projection.            |
| **PDB / mmCIF**<br>[`languages/pdb/`](./languages/pdb/)                    | `.pdb`, `.cif`                       | `Pre-Alpha` | 3D macromolecular structural biology (`ATOM`, `HETATM`, `HELIX`, `SHEET`, `SSBOND`, `CONECT`, mmCIF `_atom_site`), Ramachandran $(\phi, \psi)$ torsion & steric clash linter, Gaussian Network Model (GNM) solver, and DAE lowering.    |
| **GenBank / FASTA**<br>[`languages/genbank/`](./languages/genbank/)        | `.gb`, `.gbk`, `.fasta`              | `Pre-Alpha` | Annotated nucleotide/plasmid sequence parser (`LOCUS`, `FEATURES`, `ORIGIN`), NCBI genetic code CDS translation linter, 6-frame ORF finder, restriction enzyme digestion mapper, CAI calculator, and SBOL3/Modelica/DAE export.         |
| **GROMACS**<br>[`languages/gromacs/`](./languages/gromacs/)                | `.mdp`, `.top`                       | `Pre-Alpha` | GROMACS molecular dynamics parameter & topology grammar (`integrator`, `dt`, `nsteps`, `tcoupl`, `pcoupl`, `[ moleculetype ]`), timestep/thermostat linting, and ensemble `DAEBuilder` lowering.                                        |
| **mmCIF (PDBx)**<br>[`languages/mmcif/`](./languages/mmcif/)               | `.cif`, `.mmcif`                     | `Pre-Alpha` | PDBx/mmCIF macromolecular structure grammar (`data_`, `loop_`, `_atom_site`, `_entity`, `_chem_comp`), coordinate/entity ref linting, and center-of-mass / radius-of-gyration `DAEBuilder` lowering.                                    |
| **InChI / SMIRKS**<br>[`languages/inchi/`](./languages/inchi/)             | `.inchi`, `.smarts`, `.smirks`       | `Pre-Alpha` | IUPAC InChI, SMARTS, and Reaction SMIRKS (`A>>B`) parser, layer/bracket/atom-balance linting, and elemental count & formal charge `DAEBuilder` lowering.                                                                                |
| **COBRA JSON**<br>[`languages/cobra/`](./languages/cobra/)                 | `.cobra.json`, `.json`               | `Pre-Alpha` | COBRA JSON / Escher genome-scale metabolic network parser (`metabolites`, `reactions`, `genes`), flux bound & metabolite ref linting, and stoichiometric ODE `DAEBuilder` lowering.                                                     |
| **Kappa**<br>[`languages/kappa/`](./languages/kappa/)                      | `.ka`                                | `Pre-Alpha` | Kappa rule-based systems biology grammar (`%agent:`, `%init:`, `%var:`, `%obs:`, rules), site-graph & bond index linting, and mass-action observable `DAEBuilder` lowering.                                                             |
| **Autoprotocol**<br>[`languages/autoprotocol/`](./languages/autoprotocol/) | `.ap.json`, `.autoprotocol.json`     | `Pre-Alpha` | Autoprotocol lab automation protocol parser (`refs`, `pipette`, `dispense`, `incubate`, `thermocycle`, `spin`, `absorbance`), container/volume/temperature linting, and liquid/thermal `DAEBuilder` lowering.                           |
| **Allotrope (ASM)**<br>[`languages/allotrope/`](./languages/allotrope/)    | `.asm.json`, `.allotrope.json`       | `Pre-Alpha` | Allotrope Simple Model (ASM) analytical data grammar (`$asm.manifest`, chromatography/spectrometry/bioreactor peaks), unit & manifest linting, and measurement channel `DAEBuilder` lowering.                                           |
| **PhysiCell**<br>[`languages/physicell/`](./languages/physicell/)          | `.physicell.xml`, `.multicellds.xml` | `Pre-Alpha` | PhysiCell / MultiCellDS multicellular simulation XML parser (`domain`, `microenvironment_setup`, `cell_definitions`), diffusion/domain/`dt` linting, and substrate/population ODE `DAEBuilder` lowering.                                |
| **gPROMS / PML**<br>[`languages/gproms/`](./languages/gproms/)             | `.gproms`, `.pml`                    | `Pre-Alpha` | Equation-oriented dynamic chemical process & distributed parameter (`DISTRIBUTION_DOMAIN`, `PARTIAL`) modeling, Method-of-Lines (MOL) spatial finite-difference discretization, RK4 PDE-DAE solver, and `DAEBuilder`/Modelica export.   |
| **PHREEQC**<br>[`languages/phreeqc/`](./languages/phreeqc/)                | `.pqi`, `.dat`                       | `Pre-Alpha` | USGS PHREEQC aqueous geochemistry, Davies / Extended Debye-Hückel ionic activity coefficients, carbonate/redox ($pe$/pH) speciation, mineral Saturation Index ($\text{SI} = \log_{10}(\text{IAP}/K_{sp})$) solver, and DAE lowering.    |
| **Fortran**<br>[`languages/fortran/`](./languages/fortran/)                | `.f`, `.for`, `.f90`, `.f95`         |   `Alpha`   | Fixed-form Fortran 77 and free-form Fortran 90/95 legacy scientific code parsing, `COMMON` block & `EQUIVALENCE` symbol extraction, `DO`/`GOTO` control-flow lifting, and direct lowering into the WebAssembly DAE arena.               |
| **C (ISO C99)**<br>[`languages/c/`](./languages/c/)                        | `.c`, `.h`                           |   `Alpha`   | Embedded flight/automotive control C99 source parsing, Static Single Assignment (SSA) control-flow graph construction, pointer/buffer safety linting, in-browser C-to-WASM compilation, and synchronous DAE lowering.                   |

### 8. Radiology, Radiation Oncology & Computer-Assisted Surgery (8)

| Language & Directory                                              | Extensions                        |  Maturity   | Domain & Core Capabilities                                                                                                                                                                                                              |
| :---------------------------------------------------------------- | :-------------------------------- | :---------: | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **OpenSim**<br>[`languages/opensim/`](./languages/opensim/)       | `.osim`                           | `Pre-Alpha` | Musculoskeletal multibody kinematics, Hill-type muscle-tendon activation & contraction dynamics (`Thelen2003Muscle`, `Millard2012EquilibriumMuscle`), wrapping surfaces, `DAEBuilder` lowering, and Modelica/URDF projection.           |
| **DICOM-RT**<br>[`languages/dicom-rt/`](./languages/dicom-rt/)    | `.rtplan`, `.rtstruct`, `.rtdose` | `Pre-Alpha` | Radiotherapy treatment plan (`RTPLAN`), structure set (`RTSTRUCT`), and 3D dose (`RTDOSE`) parsing, cumulative/differential DVH evaluation, BED/EQD2 calculation, MLC leaf & gantry collision linting, and OpenSCAD/SysML v2 export.    |
| **CellML**<br>[`languages/cellml/`](./languages/cellml/)          | `.cellml`                         | `Pre-Alpha` | IUPS Physiome Project CellML 1.0/1.1/2.0 electrophysiology, cardiac action potential (Hodgkin-Huxley / Rush-Larsen gating), microvascular perfusion, SI dimensional unit verification, `DAEBuilder` lowering, and SBML/Modelica export. |
| **FEBio / SOFA**<br>[`languages/febio/`](./languages/febio/)      | `.feb`, `.scn`                    | `Pre-Alpha` | FEBio 3.x/4.x non-linear soft-tissue biomechanics (neo-Hookean, Mooney-Rivlin, Ogden, Holmes-Mow biphasic cartilage) and SOFA Framework surgical scene graphs (`.scn`), Jacobian/hyperelastic stability linting, and FEA lowering.      |
| **NIfTI / NRRD**<br>[`languages/nifti/`](./languages/nifti/)      | `.nii`, `.nrrd`, `.nhdr`          | `Pre-Alpha` | Volumetric medical imaging (`NIfTI-1/2` & `NRRD`), $4 \times 4$ `qform`/`sform` RAS affine coordinate transformations, anatomical segmentation labelmap extraction, Marching Tetrahedra iso-surfacing, and CAD/STEP projection.         |
| **TOPAS / GATE**<br>[`languages/topas/`](./languages/topas/)      | `.topas`, `.mac`                  | `Pre-Alpha` | Geant4-based TOPAS parameter hierarchies and GATE macros for proton/carbon-ion hadrontherapy beamlines, analytical Bortfeld Bragg peak depth-dose calculation, bounding-box hierarchy linting, and 3D CSG geometry synthesis.           |
| **3MF Medical**<br>[`languages/three-mf/`](./languages/three-mf/) | `.3mf`                            | `Pre-Alpha` | ISO/ASTM 52915 3MF Medical/Healthcare extension for 3D-printed patient-specific surgical cutting guides and cranial/orthopedic implants, half-edge manifold & wall-thickness verification, osteotomy plane validation, and STEP export. |
| **OpenIGTLink / PLUS**<br>[`languages/igtl/`](./languages/igtl/)  | `.igtl`, `.plus.xml`              | `Pre-Alpha` | OpenIGTLink surgical navigation messages and PLUS Toolkit optical/EM tracker & ultrasound calibration configurations, $SE(3)$ homogeneous transform graphs, stylus pivot calibration, and Fitzpatrick FRE/TRE error verification.       |

### 9. Heritage 1960s–1980s Simulation, EDA, Nuclear/Aerospace, Optimization, CAD/CAM & Scientific Languages (44)

| Language & Directory                                                     | Extensions                      |  Maturity   | Domain & Core Capabilities                                                                                                                                                      |
| :----------------------------------------------------------------------- | :------------------------------ | :---------: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **ACSL**<br>[`languages/acsl/`](./languages/acsl/)                       | `.csl`, `.acsl`                 | `Pre-Alpha` | Advanced Continuous Simulation Language (1975) ODE/hybrid simulation, `DERIVATIVE`/`DISCRETE`/`SCHEDULE`, RK4/RK45 solver, cleanroom stdlib, and `DAEBuilder`/Modelica export.  |
| **CSMP / CSSL-67**<br>[`languages/csmp/`](./languages/csmp/)             | `.csmp`, `.cssl`                | `Pre-Alpha` | IBM System/360 CSMP & CSSL-67 (1967) continuous simulation with topological `SORT`, `INTGRL`, RK4/Milne integrators, cleanroom stdlib, and `DAEBuilder`/Modelica export.        |
| **DYNAMO**<br>[`languages/dynamo/`](./languages/dynamo/)                 | `.dyn`, `.dy`                   | `Pre-Alpha` | MIT DYNAMO System Dynamics (1959–60s) `L`/`R`/`A`/`N`/`C`/`T` stock-flow equations, `.K`/`.J`/`.JK` subscripts, Euler/RK2 solver, cleanroom stdlib, and Modelica export.        |
| **ESL**<br>[`languages/esl/`](./languages/esl/)                          | `.esl`                          | `Pre-Alpha` | European Space Agency Simulation Language (1980s) `MODEL`/`SUBMODEL`/`WHEN` hybrid ODE/event simulation, aerospace stdlib, and `DAEBuilder`/Modelica lowering.                  |
| **GPSS**<br>[`languages/gpss/`](./languages/gpss/)                       | `.gps`, `.gpss`                 | `Pre-Alpha` | IBM General Purpose Simulation System (1961) transaction-flow discrete-event simulation (`GENERATE`/`SEIZE`/`ADVANCE`/`QUEUE`), Erlang-C parity, and `DAEBuilder` lowering.     |
| **SIMSCRIPT II.5**<br>[`languages/simscript/`](./languages/simscript/)   | `.sim`, `.simscript`            | `Pre-Alpha` | RAND SIMSCRIPT II.5 (1962–68) process/entity/resource discrete-event simulation, `TALLY`/`ACCUMULATE`, seeded DES engine, cleanroom stdlib, and `DAEBuilder` lowering.          |
| **SLAM II**<br>[`languages/slam/`](./languages/slam/)                    | `.slam`, `.slm`                 | `Pre-Alpha` | Pritsker SLAM II (1979) combined discrete-continuous network & `DD`/`SS` ODE simulation with `DETECT` threshold crossings, cleanroom stdlib, and Modelica export.               |
| **VHDL (IEEE 1076-87)**<br>[`languages/vhdl/`](./languages/vhdl/)        | `.vhd`, `.vhdl`                 | `Pre-Alpha` | IEEE 1076-1987 VHSIC Hardware Description Language, 9-value `std_logic` delta-cycle RTL simulator, cleanroom IEEE stdlib, and synchronous Modelica/Verilog projections.         |
| **Verilog (IEEE 1364)**<br>[`languages/verilog/`](./languages/verilog/)  | `.v`, `.vh`                     |   `Alpha`   | IEEE 1364 Verilog (1984) 4-state (`0/1/X/Z`) event-driven RTL/gate-level simulator, cleanroom gate primitives stdlib, and synchronous Modelica/VHDL projections.                |
| **Lustre**<br>[`languages/lustre/`](./languages/lustre/)                 | `.lus`, `.ec`                   | `Pre-Alpha` | Synchronous dataflow language (1984) with `pre`/`->`/`when`/`current`/`merge`, clock calculus, causality linting, clocked `DAEBuilder` lowering, and Modelica 3.3+ export.      |
| **Esterel**<br>[`languages/esterel/`](./languages/esterel/)              | `.strl`                         | `Pre-Alpha` | Synchronous imperative reactive language (1984) with Berry constructive fixpoint simulator, causality linting, Mealy FSM/DAE lowering, and Modelica/Lustre projections.         |
| **SDL-88**<br>[`languages/sdl/`](./languages/sdl/)                       | `.sdl`, `.pr`                   | `Pre-Alpha` | ITU-T Z.100 Specification and Description Language (1976–88) communicating EFSMs, channels, timers, reachability/deadlock analysis, and Modelica state-machine projection.      |
| **EDIF 2.0.0**<br>[`languages/edif/`](./languages/edif/)                 | `.edf`, `.edif`, `.edn`         | `Pre-Alpha` | Electronic Design Interchange Format (1983) S-expression hierarchical netlist flattener, MNA DC/logic solver, `GENERIC` cell stdlib, and SPICE/Modelica projections.            |
| **GDSII**<br>[`languages/gdsii/`](./languages/gdsii/)                    | `.gds`, `.gdsii`, `.gdt`        |   `Alpha`   | Calma GDSII (1978) binary stream & GDT ASCII IC mask layout codec (IBM Real64), DRC linting, `@modelscript/cad` 3D stack extrusion, parasitic RC DAE, and CIF/SVG export.       |
| **CIF 2.0**<br>[`languages/cif/`](./languages/cif/)                      | `.cif`                          | `Pre-Alpha` | Caltech Intermediate Form (1979) IC layout parser, hierarchical affine flattening, MOSIS SCMOS lambda DRC stdlib, parasitic RC DAE, and GDSII/SVG export.                       |
| **Gerber RS-274-D/X**<br>[`languages/gerber/`](./languages/gerber/)      | `.gbr`, `.ger`, `.gtl`, `.gbl`  | `Pre-Alpha` | Gerber PCB photoplotter format (1960s–70s) aperture/arc/region geometry lowering, IPC-2221 DFM linting, copper trace RC DAE, and SVG/DXF export.                                |
| **MCNP**<br>[`languages/mcnp/`](./languages/mcnp/)                       | `.mcnp`, `.i`, `.inp`           | `Pre-Alpha` | Los Alamos Monte Carlo N-Particle transport deck (1970s–80) Boolean CSG ray-casting, 3D Monte Carlo $k_{\text{eff}}$/shielding solver, ENDF stdlib, and Modelica/OpenSCAD.      |
| **MELCOR**<br>[`languages/melcor/`](./languages/melcor/)                 | `.mel`, `.melcor`               | `Pre-Alpha` | Sandia severe accident analysis deck (1982) `CVH`/`FL`/`HS`/`COR` packages, blowdown & Zircaloy oxidation H2 solver, cleanroom stdlib, and Modelica/RELAP5 projections.         |
| **SCALE / KENO / ORIGEN**<br>[`languages/scale/`](./languages/scale/)    | `.scl`, `.scale`, `.inp`        | `Pre-Alpha` | ORNL SCALE/KENO/ORIGEN (1960s–80s) Padé/RK4 Bateman nuclide depletion ODE solver, KENO CSG lattice geometry, standard compositions stdlib, and Modelica/MCNP projections.       |
| **SINDA / FLUINT**<br>[`languages/sinda/`](./languages/sinda/)           | `.sin`, `.sinda`                | `Pre-Alpha` | NASA thermal network analyzer (late 1960s) diffusion/arithmetic/boundary nodes, linear & $\sigma T^4$ radiation conductors, `STDSTL`/`CRANKN` solver, and Modelica export.      |
| **TRASYS**<br>[`languages/trasys/`](./languages/trasys/)                 | `.tra`, `.trasys`               | `Pre-Alpha` | NASA Thermal Radiation Analyzer System (1970s) analytical/Monte Carlo view factors $F_{ij}$, Gebhart $B_{ij}$, orbital solar/albedo/IR flux, and SINDA/Modelica export.         |
| **NEC-2**<br>[`languages/nec2/`](./languages/nec2/)                      | `.nec`                          | `Pre-Alpha` | LLNL Numerical Electromagnetics Code (1977–81) thin-wire Method-of-Moments ($Z I = V$) antenna impedance/gain/pattern solver, RLC DAE lowering, and Touchstone `.s1p` export.   |
| **USAF Digital DATCOM**<br>[`languages/datcom/`](./languages/datcom/)    | `.dcm`, `.datcom`               | `Pre-Alpha` | USAF Stability & Control DATCOM (1970s) Fortran NAMELIST parser, semi-empirical aerodynamic derivatives, 6-DOF flight-dynamics DAE, NACA stdlib, and JSBSim/Modelica export.    |
| **NASA CEA**<br>[`languages/cea/`](./languages/cea/)                     | `.cea`, `.inp`                  | `Pre-Alpha` | NASA Chemical Equilibrium with Applications (1960s–70s) Gibbs free-energy minimizer, 1D rocket $I_{sp}$/$c^*$ & CJ detonation solver, NASA-7 stdlib, and Cantera/ROCETS.        |
| **GAMS**<br>[`languages/gams/`](./languages/gams/)                       | `.gms`                          | `Pre-Alpha` | General Algebraic Modeling System (1978–87) relational set instantiator, Two-Phase Simplex & Branch-and-Bound LP/MILP solver, GAMSlib stdlib, and MPS/AMPL/Modelica export.     |
| **IBM MPS**<br>[`languages/mps/`](./languages/mps/)                      | `.mps`, `.qps`                  | `Pre-Alpha` | IBM Mathematical Programming System (1960s–70s) fixed & free-format LP/MILP/QP parser/writer, presolver, Revised Simplex & MIP solver, and CPLEX LP/AMPL/Modelica export.       |
| **CPLEX LP / LINDO**<br>[`languages/cplex-lp/`](./languages/cplex-lp/)   | `.lp`, `.ltx`                   | `Pre-Alpha` | CPLEX LP & LINDO (late 1970s–80s) algebraic LP/MILP/QP parser, Two-Phase Simplex & Branch-and-Bound solver, `DAEBuilder` lowering, and MPS/Modelica projections.                |
| **IGES 5.3**<br>[`languages/iges/`](./languages/iges/)                   | `.igs`, `.iges`                 | `Pre-Alpha` | Initial Graphics Exchange Specification (1980) 80-col `S`/`G`/`D`/`P`/`T` parser, Cox-de Boor NURBS & Type 124/186 B-Rep lowering to `@modelscript/cad`, and STEP/SVG export.   |
| **AutoCAD DXF**<br>[`languages/dxf/`](./languages/dxf/)                  | `.dxf`                          | `Pre-Alpha` | AutoCAD Drawing Exchange Format (1982) group-code parser, hierarchical `INSERT` & bulge `LWPOLYLINE` lowering to `@modelscript/cad`, ACI stdlib, and SVG/STEP export.           |
| **G-code / RS-274**<br>[`languages/gcode/`](./languages/gcode/)          | `.gcode`, `.nc`, `.ngc`, `.tap` | `Pre-Alpha` | ISO 6983 / RS-274 CNC numerical control (1960s–70s) modal 3-axis/helical/canned-cycle toolpath kinematics, collision linting, cutting-power DAE, and SVG/DXF export.            |
| **APT (ISO 4342)**<br>[`languages/apt/`](./languages/apt/)               | `.apt`, `.aptsource`, `.cls`    | `Pre-Alpha` | Automatically Programmed Tools (1957–60s) analytic geometry intersection & cutter-offset CLDATA solver, swept-volume CAD lowering, and RS-274 G-code/SVG export.                |
| **LS-DYNA / DYNA3D**<br>[`languages/lsdyna/`](./languages/lsdyna/)       | `.k`, `.key`, `.dyn`            | `Pre-Alpha` | LS-DYNA / DYNA3D (1976–88) fixed/free keyword deck parser, central-difference explicit FE solver with CFL & energy tracking, MAT/SECTION stdlib, and Abaqus/Modelica export.    |
| **ANSYS APDL**<br>[`languages/apdl/`](./languages/apdl/)                 | `.apdl`, `.mac`, `.ans`         | `Pre-Alpha` | ANSYS Parametric Design Language (1970) `*DO`/`*IF` macro expander, `BEAM188`/`LINK180` direct-stiffness static & modal FE solver, element stdlib, and NASTRAN/Modelica.        |
| **NASA PLOT3D**<br>[`languages/plot3d/`](./languages/plot3d/)            | `.xyz`, `.p3d`, `.q`, `.f`      | `Pre-Alpha` | NASA Ames PLOT3D (1982) ASCII & Fortran unformatted binary multi-block structured CFD grid/solution codec, Jacobian/isentropic diagnostics, and VTK/OpenFOAM/Modelica export.   |
| **TRNSYS**<br>[`languages/trnsys/`](./languages/trnsys/)                 | `.dck`, `.trd`                  | `Pre-Alpha` | TRNSYS (1975) transient solar/thermal component deck parser, Type 1/2/3/4/14/15/56 stdlib & successive-substitution solver, `DAEBuilder` lowering, and Modelica/EnergyPlus.     |
| **DOE-2 BDL**<br>[`languages/doe2/`](./languages/doe2/)                  | `.bdl`, `.inp`                  | `Pre-Alpha` | LBNL DOE-2 Building Description Language (1979) multi-layer ASHRAE envelope R/U-value & 24h RK4 zone thermal load solver, HVAC stdlib, and EnergyPlus IDF/Modelica export.      |
| **CHEMKIN**<br>[`languages/chemkin/`](./languages/chemkin/)              | `.ck`, `.therm`, `.inp`         | `Pre-Alpha` | Sandia CHEMKIN (1980) NASA-7 thermodynamics & Arrhenius/Troe/Lindemann/PLOG kinetics, ROS2 0D adiabatic batch reactor solver, `DAEBuilder` lowering, and Cantera/Modelica.      |
| **MDL Molfile / SDF**<br>[`languages/molfile/`](./languages/molfile/)    | `.mol`, `.sdf`                  | `Pre-Alpha` | MDL Molfile V2000/V3000 & SDF (1979–80s) molecular graph parser, IUPAC MW/formula/SSSR ring/3D geometry & UFF force-field analyzer, periodic stdlib, and SMILES/PDB export.     |
| **Gaussian Input**<br>[`languages/gaussian/`](./languages/gaussian/)     | `.gjf`, `.com`                  | `Pre-Alpha` | Gaussian Input & Z-Matrix (1970) Link0/Route/Z-matrix parser, charge/multiplicity parity linter, NeRF Z-matrix→Cartesian & vibrational normal-mode solver, and XYZ/Molfile/PDB. |
| **IEEE CDF & BPA IPF**<br>[`languages/ieee-cdf/`](./languages/ieee-cdf/) | `.cdf`, `.ipf`, `.dat`          | `Pre-Alpha` | IEEE Common Data Format (1973) & BPA IPF power-flow parser, $Y_{\text{bus}}$ & polar AC Newton-Raphson solver (IEEE 14-bus parity), and MATPOWER/PSS/E/Modelica export.         |
| **USACE HEC-1**<br>[`languages/hec1/`](./languages/hec1/)                | `.hc1`, `.hec1`, `.dat`         | `Pre-Alpha` | USACE HEC-1 Flood Hydrograph Package (1968) fixed/free card deck, SCS Curve Number, Clark/Snyder UH, Muskingum routing solver, TR-55 stdlib, and HEC-HMS/Modelica export.       |
| **USACE HEC-2**<br>[`languages/hec2/`](./languages/hec2/)                | `.hc2`, `.hec2`, `.dat`         | `Pre-Alpha` | USACE HEC-2 Water Surface Profiles (1960s–70s) fixed/free card deck, 1D Standard Step gradually-varied flow solver, Chow Manning's $n$ stdlib, and HEC-RAS/Modelica export.     |
| **SEG-Y**<br>[`languages/segy/`](./languages/segy/)                      | `.sgy`, `.segy`                 | `Pre-Alpha` | SEG-Y Rev 0/Rev 1 (1975) EBCDIC/ASCII reel header & IBM 32-bit float binary trace codec, Ricker/NMO/FFT/bandpass/AGC solver, acoustic DAE, and CSV/LAS well-tie bridge.         |
| **FITS 4.0**<br>[`languages/fits/`](./languages/fits/)                   | `.fits`, `.fit`, `.fts`         | `Pre-Alpha` | NASA/IAU Flexible Image Transport System (1981) 2880-byte Primary/Image/Table HDU codec, WCS `TAN`/`SIN`/`ARC` astrometry & aperture photometry solver, and CSV/CCSDS/SVG.      |

### 10. Heritage 1960s–1980s Engineering, Telemetry, Nuclear, Spectroscopy, 3D Mesh & Firmware Data Formats (19)

| Format & Directory                                                              | Extensions                      |  Maturity   | Domain & Core Capabilities (+ Interactive React/SVG Viewer Panel)                                                                                                                      |
| :------------------------------------------------------------------------------ | :------------------------------ | :---------: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **NetCDF Classic / CDL**<br>[`languages/netcdf/`](./languages/netcdf/)          | `.cdl`, `.nc`                   | `Pre-Alpha` | Unidata NetCDF v1/v2 binary & CDL parser, CF-1.x linting, bilinear slicing, `DAEBuilder` lowering, and 2D heatmap/contour SVG viewer (`NetcdfPanel`).                                  |
| **NASA CDF**<br>[`languages/nasa-cdf/`](./languages/nasa-cdf/)                  | `.skt`, `.cdf`                  | `Pre-Alpha` | NASA Common Data Format v2/v3 binary & skeleton table codec, ISTP/EPOCH/TT2000 space-physics analysis, and multi-channel strip-chart SVG viewer (`NasaCdfPanel`).                      |
| **WMO GRIB Ed. 1**<br>[`languages/grib/`](./languages/grib/)                    | `.grb`, `.grib`, `.grib1`       | `Pre-Alpha` | WMO Gridded Binary Ed. 1 bit-packed IBM-float codec, geostrophic wind & hypsometric diagnostics, and geographic heatmap/isobar/wind-barb SVG viewer (`GribPanel`).                     |
| **WMO BUFR**<br>[`languages/bufr/`](./languages/bufr/)                          | `.bufr`, `.bfr`                 | `Pre-Alpha` | WMO FM 94 BUFR Table B/D bit-stream codec, Magnus-Tetens/ISA sounding QA, EPW export, and upper-air log-P sounding/station-plot SVG viewer (`BufrPanel`).                              |
| **USGS DEM**<br>[`languages/usgs-dem/`](./languages/usgs-dem/)                  | `.dem`                          | `Pre-Alpha` | USGS 7.5-min/1-deg ASCII elevation grid parser, Horn slope/aspect, D8 watershed flow, `@modelscript/cad` terrain solid, and hypsometric/contour SVG viewer (`UsgsDemPanel`).           |
| **NCSA HDF4**<br>[`languages/hdf4/`](./languages/hdf4/)                         | `.hdf`, `.h4`, `.hdf4`, `.eos`  | `Pre-Alpha` | NCSA HDF4 DDL & binary DDH/DD tag-ref codec, Vgroup/SDS hierarchy & statistics, NetCDF CDL export, and hierarchy/heatmap SVG viewer (`Hdf4Panel`).                                     |
| **ARINC 429**<br>[`languages/arinc429/`](./languages/arinc429/)                 | `.a429`, `.arinc429`            | `Pre-Alpha` | Commercial avionics 32-bit BNR/BCD/Discrete word codec, odd-parity & bus bandwidth linting, and 32-bit word bit-field + PFD artificial horizon SVG viewer (`Arinc429Panel`).           |
| **NMEA 0183**<br>[`languages/nmea0183/`](./languages/nmea0183/)                 | `.nmea`, `.nma`                 | `Pre-Alpha` | Marine & GPS ASCII sentence parser, XOR checksum linting, WGS-84 Vincenty/ECEF/ENU kinematics, GPX/OpenDRIVE export, and 2D track + skyplot SVG viewer (`Nmea0183Panel`).              |
| **RINEX v2**<br>[`languages/rinex/`](./languages/rinex/)                        | `.obs`, `.nav`, `.rnx`          | `Pre-Alpha` | GNSS `OBS`/`NAV` parser, ICD-GPS-200 Keplerian satellite ECEF propagator, Gauss-Newton 3D pseudorange fix & DOPs, and constellation skyplot SVG viewer (`RinexPanel`).                 |
| **IRIG 106 / TMATS**<br>[`languages/irig106/`](./languages/irig106/)            | `.tmats`, `.tmt`, `.irig106`    | `Pre-Alpha` | Flight-test PCM telemetry TMATS Chapter 9 parser, commutator frame builder, XTCE export, and major/minor frame commutator grid SVG viewer (`Irig106Panel`).                            |
| **ENDF-6**<br>[`languages/endf6/`](./languages/endf6/)                          | `.endf`, `.endf6`, `.pendf`     | `Pre-Alpha` | Evaluated Nuclear Data File 80-col card parser, `INT=1..5` interpolation, Breit-Wigner resonances, multigroup collapse, MCNP/SCALE export, and log-log $\sigma(E)$ SVG (`Endf6Panel`). |
| **JCAMP-DX**<br>[`languages/jcamp-dx/`](./languages/jcamp-dx/)                  | `.jdx`, `.dx`, `.jcm`           | `Pre-Alpha` | IUPAC spectroscopy LDR parser + full ASDF/SQZ/DIF/DUP/DIFDUP codec, Beer-Lambert & peak finder, and interactive IR/NMR/MS spectrum SVG viewer (`JcampDxPanel`).                        |
| **IUCr Crystallographic CIF**<br>[`languages/iucr-cif/`](./languages/iucr-cif/) | `.mcif`, `.icif`, `.star`       | `Pre-Alpha` | IUCr STAR/CIF 1.1 parser, metric tensor, Wyckoff symmetry expansion, Cu-$K\alpha$ powder XRD simulator, and 3D unit-cell lattice + XRD pattern SVG viewer (`IucrCifPanel`).            |
| **3D Systems STL**<br>[`languages/stl/`](./languages/stl/)                      | `.stl`                          | `Pre-Alpha` | ASCII & Binary STL mesh codec, exact tetrahedral volume/centroid/inertia, manifold & watertight linting, `@modelscript/cad` solid, and 3D shaded SVG viewer (`StlPanel`).              |
| **Wavefront OBJ / MTL**<br>[`languages/obj/`](./languages/obj/)                 | `.obj`, `.mtl`                  | `Pre-Alpha` | Wavefront OBJ/MTL parser with relative indexing, fan triangulation, `@modelscript/cad` mesh, STL/STEP/USD export, and 3D shaded mesh + material swatch SVG viewer (`ObjPanel`).        |
| **Intel HEX**<br>[`languages/ihex/`](./languages/ihex/)                         | `.hex`, `.ihx`, `.ihex`         | `Pre-Alpha` | I8HEX/I16HEX/I32HEX firmware image codec, 2's-complement checksum & overlap linting, IEEE CRC-32, SREC/Verilog export, and memory-map + hex/ASCII dump viewer (`IhexPanel`).           |
| **Motorola S-Record**<br>[`languages/srec/`](./languages/srec/)                 | `.srec`, `.s19`, `.s28`, `.s37` | `Pre-Alpha` | Motorola `S0`–`S9` 16/24/32-bit firmware codec, 1's-complement checksum & `S5`/`S6` count linting, Intel HEX/Verilog export, and memory-region + hex dump viewer (`SrecPanel`).        |
| **JEDEC JESD3**<br>[`languages/jedec/`](./languages/jedec/)                     | `.jed`, `.jedec`                | `Pre-Alpha` | PLD fuse-map & test-vector parser, 16-bit fuse/ETX checksums, PAL/GAL Boolean SOP extractor & vector simulator, Verilog/VHDL export, and fuse-matrix SVG viewer (`JedecPanel`).        |
| **ASN.1 (X.208/X.680)**<br>[`languages/asn1/`](./languages/asn1/)               | `.asn`, `.asn1`                 | `Pre-Alpha` | ASN.1 schema parser + canonical X.690 BER/DER TLV codec, cyclic/tag linting, wire-size bounds, SDL/C/JSON Schema export, and type-graph + TLV byte-layout SVG viewer (`Asn1Panel`).    |

### 11. Classic 1940s–1990s Simulation, Scientific, Aerospace, Nuclear, EDA & Structural Languages (33)

| Language & Directory                                                              | Extensions                                  |  Maturity   | Domain & Core Capabilities                                                                                                                                          |
| :-------------------------------------------------------------------------------- | :------------------------------------------ | :---------: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **SIMULA 67**<br>[`languages/simula67/`](./languages/simula67/)                   | `.sim67`, `.sim`                            | `Pre-Alpha` | Nygaard & Dahl (1967) OOP & discrete-event simulation (`CLASS`/`PROCESS`/`HOLD`/`ACTIVATE`), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.               |
| **MIMIC / MIDAS**<br>[`languages/mimic/`](./languages/mimic/)                     | `.mim`, `.mimic`, `.midas`                  | `Pre-Alpha` | Wright-Patterson AFB (1963–65) digital analog-computer simulator (`CON`/`PAR`/`INT`/`FIN`), WASM GLR parser, linter, LSP, and `DAEBuilder` ODE lowering.            |
| **ASCEND**<br>[`languages/ascend/`](./languages/ascend/)                          | `.a4c`, `.a4l`, `.asc`                      | `Pre-Alpha` | CMU (1980s) equation-based process modeling (`MODEL`/`IS_A`/`FIX`/`METHODS`), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.                              |
| **OMOLA**<br>[`languages/omola/`](./languages/omola/)                             | `.om`, `.omola`                             | `Pre-Alpha` | Lund University (1989) Modelica predecessor (`ISA`/`PARAMETER`/`EQUATION`/`x'`), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.                           |
| **ENPORT / Bond Graph**<br>[`languages/bondgraph/`](./languages/bondgraph/)       | `.bg`, `.enp`, `.enport`                    | `Pre-Alpha` | Paynter & Rosenberg (1960s–70s) acausal multi-domain bond graphs (`SE`/`SF`/`I`/`C`/`R`/`TF`/`GY`/`0`/`1`), WASM GLR parser, linter, LSP, and `DAEBuilder`.         |
| **GASP IV**<br>[`languages/gasp4/`](./languages/gasp4/)                           | `.gasp`, `.g4`                              | `Pre-Alpha` | Pritsker (1974) combined continuous/discrete simulation (`STATE`/`SS`/`DD`/`SCOND`), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.                       |
| **Classic MATLAB M-File**<br>[`languages/matlab/`](./languages/matlab/)           | `.m`                                        | `Pre-Alpha` | Classic (1984) scientific/matrix scripts & functions (`function`/`for`/`while`/`ode45`), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.                   |
| **Ada 83 / Ada 95**<br>[`languages/ada/`](./languages/ada/)                       | `.adb`, `.ads`, `.ada`                      | `Pre-Alpha` | DoD (1980–95) mission-critical avionics & real-time systems (`package`/`task`/`range`), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.                    |
| **ALGOL 60**<br>[`languages/algol60/`](./languages/algol60/)                      | `.alg`, `.a60`, `.algol`                    | `Pre-Alpha` | Classic (1960) numerical algorithms language (`begin`/`end`/`procedure`/`step`/`until`), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.                   |
| **APL**<br>[`languages/apl/`](./languages/apl/)                                   | `.apl`, `.aplf`, `.dyalog`                  | `Pre-Alpha` | Iverson (1962/66) array-oriented mathematical notation (`←`/`∇`/`⍴`/`⍳`/`+/`/`∘.`), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.                        |
| **Forth**<br>[`languages/forth/`](./languages/forth/)                             | `.fth`, `.4th`, `.forth`, `.fs`             | `Pre-Alpha` | Chuck Moore (1970) stack-based embedded/spacecraft language (`:`/`;`/`VARIABLE`/`CONSTANT`), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.               |
| **IDL**<br>[`languages/idl/`](./languages/idl/)                                   | `.pro`, `.idl`                              | `Pre-Alpha` | Interactive Data Language (1977) NASA/ESA array processing (`PRO`/`FUNCTION`/`FINDGEN`), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.                   |
| **Plankalkül**<br>[`languages/plankalkul/`](./languages/plankalkul/)              | `.pk`, `.plk`, `.plankalkul`                | `Pre-Alpha` | Konrad Zuse (1942–45) linearized first high-level language (`P1`/`V0`/`Z0`/`R0`/`=>`/`Fin`), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.               |
| **LISP 1.5 / Macsyma**<br>[`languages/lisp/`](./languages/lisp/)                  | `.lsp`, `.lisp`, `.mac`, `.max`             | `Pre-Alpha` | LISP 1.5 (1958) & Macsyma (1968) symbolic algebra (`DEFUN`/`SETQ`/`diff`/`ode2`), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.                          |
| **NORAD TLE**<br>[`languages/tle/`](./languages/tle/)                             | `.tle`, `.3le`                              | `Pre-Alpha` | 69-column orbital elements format (1960s–70s) with mod-10 checksum validation, WASM GLR parser, linter, LSP, and Keplerian/two-body `DAEBuilder` lowering.          |
| **JPL SPICE Kernels**<br>[`languages/spice-kernels/`](./languages/spice-kernels/) | `.tf`, `.tpc`, `.tls`, `.tm`, `.ti`, `.tsc` | `Pre-Alpha` | NASA JPL SPICE (1980s) text kernels (`KPL/*`, `\begindata`, planetary/frame constants), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.                    |
| **AVL / XFOIL**<br>[`languages/avl/`](./languages/avl/)                           | `.avl`, `.mass`, `.run`, `.airfoil`         | `Pre-Alpha` | Mark Drela / MIT (1986–88) vortex-lattice & airfoil geometry (`SURFACE`/`SECTION`/`NACA`), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.                 |
| **ORIGEN / ORIGEN2**<br>[`languages/origen/`](./languages/origen/)                | `.ori`, `.origen`, `.o2`                    | `Pre-Alpha` | ORNL (1973) nuclear isotope depletion/decay decks (`TIT`/`LIB`/`IRP`/`DEC`/`END`), WASM GLR parser, linter, LSP, and Bateman ODE `DAEBuilder` lowering.             |
| **NASA PDS3 ODL**<br>[`languages/pds3/`](./languages/pds3/)                       | `.lbl`, `.pds`, `.odl`                      | `Pre-Alpha` | NASA Planetary Data System (1990) Object Description Language (`PDS_VERSION_ID`/`OBJECT`/`GROUP`), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.         |
| **PALASM / ABEL / CUPL**<br>[`languages/palasm/`](./languages/palasm/)            | `.pal`, `.abl`, `.pld`, `.cupl`             | `Pre-Alpha` | Classic PLD/PAL/GAL Boolean & FSM languages (1978–83) (`CHIP`/`MODULE`/`PIN`/`EQUATIONS`), WASM GLR parser, linter, LSP, and Boolean `DAEBuilder` lowering.         |
| **BLIF**<br>[`languages/blif/`](./languages/blif/)                                | `.blif`, `.mv`                              | `Pre-Alpha` | UC Berkeley SIS (1980s) logic synthesis netlist (`.model`/`.inputs`/`.outputs`/`.names`/`.latch`), WASM GLR parser, linter, LSP, and Boolean `DAEBuilder` lowering. |
| **IEEE 1497 SDF**<br>[`languages/sdf/`](./languages/sdf/)                         | `.sdf`, `.sdf3`                             | `Pre-Alpha` | Standard Delay Format (1991) back-annotated ASIC timing (`DELAYFILE`/`IOPATH`/`TIMINGCHECK`), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.              |
| **Cadence LEF / DEF**<br>[`languages/lef-def/`](./languages/lef-def/)             | `.lef`, `.def`                              | `Pre-Alpha` | Cadence (1990s) IC cell library & floorplan/routing (`MACRO`/`DIEAREA`/`COMPONENTS`/`NETS`), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.               |
| **Excellon NC Drill**<br>[`languages/excellon/`](./languages/excellon/)           | `.drl`, `.xln`, `.exc`                      | `Pre-Alpha` | Excellon (1970s–80s) PCB NC drill format (`M48`/`INCH`/`METRIC`/`T01C...`/`M30`), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.                          |
| **HP-GL / HP-GL/2**<br>[`languages/hpgl/`](./languages/hpgl/)                     | `.hpgl`, `.plt`, `.hpg`                     | `Pre-Alpha` | Hewlett-Packard (1977) pen-plotter vector graphics (`IN`/`SP`/`PU`/`PD`/`CI`/`LB`), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.                        |
| **SCPI / GPIB**<br>[`languages/scpi/`](./languages/scpi/)                         | `.scpi`, `.gpib`                            | `Pre-Alpha` | IEEE-488.2 / SCPI (1978–90) programmable instrumentation commands (`*RST`/`:MEASure`/`:SOURce`), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.           |
| **ICES STRUDL**<br>[`languages/strudl/`](./languages/strudl/)                     | `.strudl`, `.gti`                           | `Pre-Alpha` | MIT (1965) structural engineering analysis (`JOINT COORDINATES`/`MEMBER INCIDENCES`/`STIFFNESS`), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.          |
| **SAP IV / SAP2000**<br>[`languages/sap/`](./languages/sap/)                      | `.s2k`, `.sap`, `.sap4`                     | `Pre-Alpha` | UC Berkeley (1973) structural FEA tables (`JOINT COORDINATES`/`CONNECTIVITY`/`MATERIAL PROPERTIES`), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.       |
| **Legacy ASCII VTK**<br>[`languages/vtk/`](./languages/vtk/)                      | `.vtk`                                      | `Pre-Alpha` | Kitware (1993) scientific mesh & scalar/vector field format (`DATASET`/`POINTS`/`CELLS`/`POINT_DATA`), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.     |
| **Csound / MUSIC-N**<br>[`languages/csound/`](./languages/csound/)                | `.orc`, `.sco`, `.csd`                      | `Pre-Alpha` | MIT (1957–85) unit-generator DSP/acoustic synthesis (`sr`/`kr`/`instr`/`oscil`/`f`/`i`), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.                   |
| **Zemax / CODE V**<br>[`languages/zemax/`](./languages/zemax/)                    | `.zmx`, `.len`, `.seq`                      | `Pre-Alpha` | Optical lens prescription formats (1970s–90s) (`VERS`/`SURF`/`CURV`/`DISZ`/`GLAS`/`RDY`/`THI`), WASM GLR parser, linter, LSP, and paraxial `DAEBuilder` lowering.   |
| **GAMESS / MOPAC**<br>[`languages/gamess/`](./languages/gamess/)                  | `.gms`, `.mop`, `.zmat`                     | `Pre-Alpha` | Quantum chemistry input decks (1970s–80s) (`$CONTRL`/`$BASIS`/`$DATA`/`PM3`/`AM1`), WASM GLR parser, linter, LSP, and `DAEBuilder` lowering.                        |
| **FASTA / FASTQ**<br>[`languages/fasta/`](./languages/fasta/)                     | `.fastq`, `.fna`, `.faa`, `.fasta`, `.fa`   | `Pre-Alpha` | Lipman & Pearson (1985) sequence & quality records (`>`/`@`), WASM GLR parser, linter, LSP, and GC/MW `DAEBuilder` lowering.                                        |

### Digital Humanities & Cultural Heritage (29)

| Language & Directory                                                          | Extensions              |  Maturity   | Domain & Core Capabilities                                                                                                                                                                |
| :---------------------------------------------------------------------------- | :---------------------- | :---------: | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **TEI-XML / EpiDoc**<br>[`languages/tei/`](./languages/tei/)                  | `.tei`, `.epidoc.xml`   |   `Alpha`   | TEI P5 / EpiDoc critical edition & epigraphy XML grammar, apparatus witness/pointer/gap linting, `StandoffGraphArena` lowering, bidirectional TGG rules, and CIDOC-CRM triple extraction. |
| **BibTeX / BibLaTeX**<br>[`languages/bibtex/`](./languages/bibtex/)           | `.bib`                  | `Pre-Alpha` | BibTeX/BibLaTeX grammar, duplicate-key & required-field linting, `@string` macro resolution, and CSL-JSON projection (`bibtexToCslJson`).                                                 |
| **EDTF (ISO 8601-2)**<br>[`languages/edtf/`](./languages/edtf/)               | `.edtf`                 | `Pre-Alpha` | ISO 8601-2 Extended Date/Time Format grammar, inverted-interval & calendar linting, and normalized `[minYear, maxYear]` uncertainty evaluation (`evaluateEdtf`).                          |
| **CoNLL-U**<br>[`languages/conllu/`](./languages/conllu/)                     | `.conllu`               |   `Alpha`   | Universal Dependencies CoNLL-U treebank grammar, 10-column/UPOS/HEAD-cycle/root linting, standoff lowering, and bidirectional `TEI ↔ CoNLL-U` TGG rules.                                  |
| **MEI**<br>[`languages/mei/`](./languages/mei/)                               | `.mei`                  |   `Alpha`   | Music Encoding Initiative XML grammar, exact rational measure-duration & pitch linting, `MusicTheoryOracle` counterpoint checks, and staff SVG engraving.                                 |
| **Harris Matrix**<br>[`languages/harris-matrix/`](./languages/harris-matrix/) | `.hm`, `.harris`        | `Pre-Alpha` | Archaeological stratigraphy DSL (`above`, `below`, `cuts`, `equal`, EDTF dating), cycle & inversion linting, and transitive-reduction DAG analysis (`computeHarrisMatrix`).               |
| **CIDOC-CRM**<br>[`languages/cidoc-crm/`](./languages/cidoc-crm/)             | `.crm`, `.cidoc`        |   `Alpha`   | ISO 21127 CIDOC-CRM v7.1.3 & LRMoo assertion DSL, subclass-aware domain/range & lifespan anachronism linting, Nelson-Oppen verification, and OWL 2 / SPARQL projections.                  |
| **IIIF Manifest**<br>[`languages/iiif/`](./languages/iiif/)                   | `.iiif.json`, `.iiif`   | `Pre-Alpha` | IIIF Presentation API 3.0 JSON grammar, required-metadata & `xywh` canvas-bounds linting, and canvas-zone extraction (`extractIiifCanvasZones`) for TEI alignment.                        |
| **TAGML**<br>[`languages/tagml/`](./languages/tagml/)                         | `.tagml`                | `Pre-Alpha` | Native overlapping-hierarchy markup grammar (`[tag+layer>...<tag]`, milestones), layer-mismatch linting, and `lowerTagmlToStandoffSpans`.                                                 |
| **CTS / CITE (.cex)**<br>[`languages/cts/`](./languages/cts/)                 | `.cex`                  | `Pre-Alpha` | CITE/CTS Exchange block grammar (`#!ctsdata`, `#!ctscatalog`, `#!citecollections`), `urn:cts:` URN validation, and duplicate passage linting.                                             |
| **EAD3**<br>[`languages/ead3/`](./languages/ead3/)                            | `.ead`, `.ead3.xml`     | `Pre-Alpha` | Encoded Archival Description 3 XML grammar, `<control>`/`<archdesc>`/`<did>`/`<unittitle>` structural & `@level` linting.                                                                 |
| **ELAN (.eaf)**<br>[`languages/elan/`](./languages/elan/)                     | `.eaf`                  | `Pre-Alpha` | ELAN time-aligned audio/video annotation XML grammar, `TIME_SLOT_REF` & inverted-interval checks, and parent-tier linting.                                                                |
| **CLDF**<br>[`languages/cldf/`](./languages/cldf/)                            | `.cldf.json`            | `Pre-Alpha` | Cross-Linguistic Data Format Frictionless Table Schema JSON grammar, CSVW/CLDF conformance & foreign-key column validation.                                                               |
| **CQP**<br>[`languages/cqp/`](./languages/cqp/)                               | `.cqp`                  | `Pre-Alpha` | Corpus Query Processor pattern DSL (`[attr="regex"]`, quantifiers, `within <struct>`), regex/quantifier linting, and `executeCqpQuery`.                                                   |
| **Humdrum `**kern`**<br>[`languages/humdrum/`](./languages/humdrum/)          | `.krn`                  | `Pre-Alpha` | Humdrum multi-spine `**kern` score grammar, spine-count & terminator linting, pitch/duration validation, and parallel fifth/octave checks.                                                |
| **Fountain**<br>[`languages/fountain/`](./languages/fountain/)                | `.fountain`             | `Pre-Alpha` | Plain-text screenplay/drama grammar, structural/orphan-dialogue linting, and `extractSpeakerNetwork` character co-occurrence analysis.                                                    |
| **Linked Places Format**<br>[`languages/lpf/`](./languages/lpf/)              | `.lpf.json`             | `Pre-Alpha` | Historical gazetteer GeoJSON-T / LPF JSON grammar, `when.timespans` & WGS-84 bounds linting, and `LPF ↔ CIDOC-CRM` TGG rules.                                                             |
| **GEDCOM**<br>[`languages/gedcom/`](./languages/gedcom/)                      | `.ged`, `.gedcom`       | `Pre-Alpha` | GEDCOM 5.5.1/7.0 genealogical grammar, `@XREF@` integrity, ancestor-cycle & anachronism checks, and `GEDCOM ↔ CIDOC-CRM` TGG rules.                                                       |
| **EAC-CPF**<br>[`languages/eac-cpf/`](./languages/eac-cpf/)                   | `.eac-cpf.xml`          | `Pre-Alpha` | Encoded Archival Context for Corporate Bodies, Persons, and Families XML grammar, entity-type & `<existDates>` linting.                                                                   |
| **MODS**<br>[`languages/mods/`](./languages/mods/)                            | `.mods`, `.mods.xml`    | `Pre-Alpha` | Library of Congress MODS XML bibliographic grammar, `<titleInfo>`/`<roleTerm>` linting, and CSL-JSON projection (`modsToCslJson`).                                                        |
| **RIS**<br>[`languages/ris/`](./languages/ris/)                               | `.ris`                  | `Pre-Alpha` | RIS tagged bibliographic citation format grammar, tag/terminator/year linting, and CSL-JSON projection (`risToCslJson`).                                                                  |
| **LMNL**<br>[`languages/lmnl/`](./languages/lmnl/)                            | `.lmnl`                 | `Pre-Alpha` | Layered Markup and Annotation Language grammar (`[tag}...{tag]`), overlapping range lints, and `lowerLmnlToStandoffSpans`.                                                                |
| **Praat TextGrid**<br>[`languages/textgrid/`](./languages/textgrid/)          | `.textgrid`             | `Pre-Alpha` | Praat phonetic annotation grammar (`IntervalTier`, `TextTier`), interval overlap/order & global bounds linting.                                                                           |
| **OntoLex-Lemon**<br>[`languages/ontolex/`](./languages/ontolex/)             | `.ontolex`, `.lemon`    | `Pre-Alpha` | W3C OntoLex-Lemon / TEI Lex-0 computational lexicon DSL, BCP-47 & canonical-form linting, and OWL 2 projection (`projectOntolexToOwl2`).                                                  |
| **ANNIS-QL**<br>[`languages/annisql/`](./languages/annisql/)                  | `.aql`, `.annis`        | `Pre-Alpha` | ANNIS corpus query grammar (`_=_`, `_o_`, `_i_`, `>`, `.`), node-ref & regex linting, and `executeAnnisQuery`.                                                                            |
| **MusicXML**<br>[`languages/musicxml/`](./languages/musicxml/)                | `.musicxml`, `.mxl.xml` | `Pre-Alpha` | MusicXML score-partwise XML grammar, part-list reference, pitch/octave, and exact rational measure-duration linting.                                                                      |
| **ABC Notation**<br>[`languages/abc/`](./languages/abc/)                      | `.abc`                  | `Pre-Alpha` | ABC Music Notation grammar (`X:`/`T:`/`M:`/`L:`/`K:`), required header & exact rational bar-duration balance linting.                                                                     |
| **GNU LilyPond**<br>[`languages/lilypond/`](./languages/lilypond/)            | `.ly`                   | `Pre-Alpha` | GNU LilyPond engraving DSL grammar, brace/polyphony balance, `\version`, and bar-check duration linting.                                                                                  |
| **CityGML**<br>[`languages/citygml/`](./languages/citygml/)                   | `.gml`, `.citygml`      | `Pre-Alpha` | OGC CityGML 2.0/3.0 Heritage BIM XML grammar, LoD/`LinearRing`/`posList` 3D geometry linting, and `projectCityGmlToCadSummary`.                                                           |

---

## Key Use Cases Enabled by this Architecture

1. **Continuous Multi-Domain Requirements Verification**:
   Automatically evaluate system requirements across disparate engineering domains. For example, verify that an electric vehicle battery pack's thermal dissipation (computed in 1D Modelica), structural stress limits (derived from 3D FEA), and spatial enclosure envelope (enforced by STEP CAD) simultaneously satisfy high-level SysML v2 safety requirements under uncertainty.
2. **Bidirectional Architecture ↔ Simulation Co-Evolution (TGG)**:
   Keep architecture and physics in permanent sync. Modifications to component hierarchies, ports, or ratings in SysML v2 are translated via forward TGG rewriting directly into Modelica physics models; reciprocally, parameter sizing optimizations discovered during simulation propagate backwards into architectural specifications.
3. **Surrogate Reduced Order Modeling (ROM)**:
   Extract high-fidelity 3D CFD or FEA simulation snapshots and construct ultra-fast, real-time surrogate models (polynomial chaos, Gaussian processes, neural ODEs). Embed these ROMs directly into real-time Modelica plant loops or web dashboards for sub-millisecond execution.
4. **Coordinated Multi-Theory Safety Certification**:
   Use the Nelson-Oppen Semantic Theory Coordinator to prove complex invariants that single solvers cannot resolve—combining symbolic ontology axioms (e.g. subsystem redundancy rules) with non-linear arithmetic constraints and dynamical reachability flowpipes (e.g. collision-free trajectories).
5. **Cross-Enterprise Interoperability & Audit Trails**:
   Ingest industry-standard requirements (ReqIF), architectural definitions (SysML v2), and CAD geometry (STEP), trace them via an immutable digital thread hypergraph, and export production-ready verification manifests and compliance artifacts.

---

## Monorepo Structure

ModelScript is managed with **Nx** and **pnpm workspaces**:

### Packages (`packages/`)

| Package                                                   | Responsibility                                                                                                                                                                                                    |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@modelscript/dsl`](./packages/dsl/)                     | Grammar DSL syntax combinators, WASM GLR parser compiler (`buildParser`), TGG rewriting compiler, CPA engine, term-rewriting                                                                                      |
| [`@modelscript/native`](./packages/native/)               | Platform-native `wasm2c` CPU kernels, Dawn WebGPU runtime, CUDA/HIP hardware FP64 backend, N-API addon (`modelscript_native.node`), and standalone `msx-hpc-worker` binary                                        |
| [`@modelscript/runtime`](./packages/runtime/)             | Linear-memory DAE arena, `DAEBuilder`, `ArenaDAEPrinter`, Salsa `QueryEngine`, `WorkspaceIndex`, sparse Arnoldi eigensolver, BFO ontology projector, 19-oracle Nelson-Oppen theory coordinator                    |
| [`@modelscript/sdk`](./packages/sdk/)                     | TypeScript and AssemblyScript SDK for authoring user-defined ModelScript capabilities, visual artifacts, and WASM kernels                                                                                         |
| [`@modelscript/simulate`](./packages/simulate/)           | Numerical simulation runner, SUNDIALS CVODE/IDA, TSIT5/TRBDF2/RODAS4P, WebGPU batched solver, harmonics/QDS/DLR powerflow, IEEE 1584 arc-flash & relay protection, 3D FEA/LBM CFD, surrogate ROMs                 |
| [`@modelscript/solve`](./packages/solve/)                 | Unified SciML-inspired solver & formal verification foundation — canonical outward-rounded intervals, typed problems/algorithms, strict verification certificates, and scoped WASM scratch pools                  |
| [`@modelscript/wasm-core`](./packages/wasm-core/)         | Shared zero-GC AssemblyScript linear-memory, dense linear algebra, SIMD, RNG, and hash primitives for ModelScript WASM kernels                                                                                    |
| [`@modelscript/lsp`](./packages/lsp/)                     | Polyglot Language Server Protocol engine across all 174 languages, incremental Salsa workspace index, live 3D CAD metrics CodeLens, reasoner quick-fixes, background worker pool                                  |
| [`@modelscript/diagram`](./packages/diagram/)             | Polyglot diagram builder across 174 languages, Sugiyama/TSM auto-layout, PowerFactory SLD, P-Q capability, R-X impedance, log-log TCC relay charts, water network diffs, dark-mode SVG rendering                  |
| [`@modelscript/canvas`](./packages/canvas/)               | Polyglot Infinite Spatial Canvas — zoomable multiplayer whiteboard across all 174 languages with 4-tier LOD, WebGL budget pooling, Digital Thread & FMI/SSP visual wiring, and CRDT state sync                    |
| [`@modelscript/exchange`](./packages/exchange/)           | FMI 2.0/3.0 FMU export/import, SSP 1.0 toolkit, `CoSimMaster`, C99 HIL & CIGRE B4 DLL firmware generator, benchmark catalog, AASX/DDP/OKH lenses, MDF4/MCAP binary telemetry                                      |
| [`@modelscript/manufacturing`](./packages/manufacturing/) | Unit Manufacturing Process (UMP) engine, CAPP synthesis, process graph/SSP composition, DES & hybrid L0–L3 simulation, generative factory layout/routing/USD export, G-code/PLC/QIF/AASX codegen, and shadow twin |
| [`@modelscript/formal`](./packages/formal/)               | Standalone formal verification engines — abstract interpretation, CHC/Spacer, DPLL(T)/NLSAT, Craig interpolation, GR(1)/CEGIS synthesis, causal SCM, and DAE reachability                                         |
| [`@modelscript/ontology`](./packages/ontology/)           | Standalone WebAssembly-backed OWL 2 RL/EL/QL/DL ontology store & reasoner, SHACL validator, SWRL engine, BFO/IOF semantic projector, SPARQL BGP engine, and paged B-tree store                                    |
| [`@modelscript/ml`](./packages/ml/)                       | Relational hypergraph compilation, dynamic-$m$ zonotope certification, dataset geometry, RLVR evaluation harness, recipe debugger, and sandboxed rollout execution                                                |
| [`@modelscript/scada`](./packages/scada/)                 | Dual-mode Electric Verified Cognitive SCADA — Persistent ISA-95 UNS, Auto-SCADA compiler (`scl`/`dnp3`/grid), Formal Supervisory Safety Shield, ISA-18.2/STL alarms, and air-gapped Zonotope Copilot & RLVR DERMS |
| [`@modelscript/cad`](./packages/cad/)                     | MCAD & ECAD engine — CSG primitives, OpenCascade/Manifold B-Rep, STEP AP242 I/O, 3D verification overlays (reachability tubes, SOS barrier shells, clearance vectors), GD&T stack-up, Gerber/PCB                  |
| [`@modelscript/eda`](./packages/eda/)                     | Unified Digital EDA IR, AIG/logic synthesis, placement/routing/tapeout, LEF/DEF/Liberty/SDC/SPEF formats, affine STA, formal LEC/IC3, LVS/DRC/thermal/yield signoff, VCD waveform sim, schematic/FSM diagrams     |
| [`@modelscript/pdk`](./packages/pdk/)                     | Thin streamable manifest & cell mapping wrappers (`@modelscript/pdk/{sky130,gf180mcu,ihp-sg13g2}`) for open PDKs (lazy HTTP Range streaming over S3 + GitHub Releases)                                            |
| [`@modelscript/cad-viewer`](./packages/cad-viewer/)       | 3D CAD, CAE (FEA/CFD), WebXR, and Zonotope viewport components — Three.js / React Three Fiber rendering, VTK field visualization, local browser CAE study runner, and shared-scissor 3D viewport hosting          |
| [`@modelscript/rotunda`](./packages/rotunda/)             | WebXR Engineering Rotunda, 3D spatial diagram editor, drafting podium, magnetic port wiring, turntable showcase carousel, matrix stockroom, and curated component gallery catalog                                 |
| [`@modelscript/mcp`](./packages/mcp/)                     | Model Context Protocol (MCP) server exposing 121 compilation, simulation, ontology, TGG, RTM, grid/water/telecom, medical, and domain tools to AI agents                                                          |
| [`@modelscript/ide-client`](./packages/ide/)              | VS Code Desktop & Web Extension client, DAP equation debugger, 3-Tier AI Copilot, `.monb` notebooks, 54 registered viewTypes/panels, custom editors, and 3D verification viewport overlays                        |
| [`@modelscript/ide-packager`](./packages/ide-packager/)   | VS Code extension packager, workspace language discovery, manifest & TextMate grammar generator, and esbuild bundler for browser/desktop extension hosts, webviews, and browser LSP server                        |
| [`@modelscript/embed`](./packages/embed/)                 | Embeddable `<modelscript-viewer>` Web Component, iframe postMessage RPC client, and compressed permalink URL codec                                                                                                |
| [`@modelscript/design-tokens`](./packages/design-tokens/) | Shared CSS design tokens (`--ms-*`), runtime theme helpers, and primitive `.ms-btn` / `.ms-chip` styles for the docs site, web app, and IDE webviews                                                              |
| [`@modelscript/editor`](./packages/editor/)               | Host-agnostic visual modeling & code editor core (`EditorLspTransport`, `EditorHostProvider`, workbench components) for web, embeds, and single-language ModelScript Editor environments                          |
| [`@modelscript/editor-dev`](./packages/editor-dev/)       | Interactive ModelScript DSL grammar workbench HTTP server and lightweight single-language editor development host                                                                                                 |
| [`@modelscript/api-types`](./packages/api-types/)         | Generated OpenAPI TypeScript contract types (`ApiSchemas`) shared across ModelScript web, CLI, and external clients                                                                                               |
| [`@modelscript/rlvr-core`](./packages/rlvr-core/)         | Verifiable RLVR environment runtime, multi-gate engineering rubrics, custom bundle loader, and 5 seeded procedural starter environments (`msx rlvr-serve` & `modelscript-rlvr` Python SDK core)                   |
| [`@modelscript/webgpu-slm`](./packages/webgpu-slm/)       | AssemblyScript WASM & WebGPU Small Language Model runtime, browser-native QLoRA/GRPO trainer, GGUF/Ollama exporter, OPFS checkpointing, and `wllama` adapter                                                      |
| [`@modelscript/react`](./packages/react/)                 | React SDK & engineering UI widgets (`ModelScriptProvider`, `BlackboxInspector`, `StepResponseTestbench`, WebWorker/WASM hooks)                                                                                    |
| [`@modelscript/examples`](./packages/examples/)           | 8 end-to-end polyglot reference workspaces (`alm-gitops`, `asme-bpvc-viii-1`, `drone-chassis`, `drone-reachability`, `emt-screening-pack`, `pscad-microgrid`, `sysml-wasm-pack`, and `telecom-co-microgrid`)      |

### Applications (`apps/`)

| Package                             | Responsibility                                                                                                                                                                                                 |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@modelscript/cli`](./apps/cli/)   | `modelscript` (`msx`) unified command-line toolchain — 146 commands across compilation, simulation, verification, grid/water/telecom, and domains                                                              |
| [`@modelscript/api`](./apps/api/)   | ModelScript & ModelScript Network backend — REST, GraphQL, SPARQL, Git Smart HTTP, ActivityPub, SysML v2 REST, Slurm HPC, and MCP SSE                                                                          |
| [`@modelscript/ide`](./apps/ide/)   | Browser-based VS Code Web engineering workbench with GitHub virtual filesystem (`github://`) and static CDN bundling                                                                                           |
| [`@modelscript/web`](./apps/web/)   | ModelScript Network (`modelscript.net`) web platform — package registry, federated engineering network, scholarly citations, Git vault, Cloud HPC, & `/editor`                                                 |
| [`@modelscript/docs`](./apps/docs/) | Unified `modelscript.org` documentation portal, `/blog/` engineering blog (VitePress with unified search, interactive ModelScript artifacts, and RSS/Atom feeds), and automated PDF Reference Manual generator |

### Enterprise Edition (`ee/`)

| Package                    | Responsibility                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@modelscript/ee`](./ee/) | Commercial Enterprise Edition (`LicenseRef-ModelScript-Enterprise`) — offline Ed25519 license verifier (`MSX_LICENSE_KEY`), 5-stage ISO Interconnection Gatekeeper, NERC RSAW & NIST OSCAL regulatory dossiers, FCC OET-65 / NORS / FAA Part 77 telecom compliance, air-gapped NERC CIP / FERC CEII & EAR/OFAC controls, FDA 21 CFR Part 11 DHF attestations, SAML/OIDC SSO & Org RBAC, Slurm HPC, Operational Digital Twins, HIL codegen, and PLM connectors |

---

## Interoperability, Reporting & Export Formats

ModelScript bridges modern engineering workflows with extensive export and auditing formats:

- **FMI 2.0 & 3.0 FMU Export/Import**: Export standalone Modelica models as Functional Mock-up Units (Model Exchange and Co-Simulation in C99, WASM, or JS) or import external FMUs into composite systems.
- **C99 HIL & CIGRE B4.82 DLL Real-Time Firmware**: Compile controllers and plant models to zero-malloc MISRA-C / C99 source and IEEE/CIGRE B4 DLLs for dSPACE, OPAL-RT, RTDS, Speedgoat, PSCAD, and PSS®E.
- **SSP 1.0, IDTA AASX & PSI 21 DDP Packaging**: Package multi-model simulation architectures into `.ssp` containers, Industry 4.0 Asset Administration Shells (`.aasx`), ISO/PAS 81346 Digital Data Packages (`.ddp`), and DIN SPEC 3105 Open Know-How (`okh.json`) manifests.
- **Standard Interop Gateways**: OSLC 3.0 (Open Services for Lifecycle Collaboration) REST endpoints, OMG SysML v2 REST API, and ReqIF 1.2 synchronization.
- **Auditing & Compliance Reports**:
  - **CTRF**: Common Test Report Format output for CI/CD test tracking.
  - **SARIF**: Static Analysis Results Interchange Format for deep linter and static verification diagnostics in GitHub Code Scanning.
  - **NERC RSAW, NIST OSCAL & ISO Interconnection Gatekeeper Dossiers**: Automated Reliability Standard Audit Worksheets (TPL-001-5, MOD-026/027, PRC-019/024/025), 5-stage ISO interconnection queue readiness certificates, US EPA LCRR/NetDMR reports, and FCC OET-65 / FAA Part 77 siting dossiers.
  - **FDA / ISO Design History Files (DHF) & EN 14363 / IEEE 2800 Dossiers**: Regulatory compliance dossiers with SHA-256 cryptographic proof manifests.
  - **LaTeX & Interactive HTML**: High-precision formal verification certificates and self-contained graphical HTML reports with embedded simulation trajectories and SVG diagrams.

---

## Getting Started

### Prerequisites

- **Node.js** ≥ 24 (see `.nvmrc`)
- **pnpm** (managed via Corepack / `packageManager`)
- **Git**

> [!NOTE]
> All language parsers are generated and executed in WebAssembly using Node.js devDependencies (`asc`). The Emscripten SDK (`emsdk`) is **not** required for standard development or parser compilation; it is only needed if rebuilding native C/C++ third-party solver libraries (`sundials`, `coin-or`) from source in `packages/simulate/scripts/`.

### Installation

```bash
git clone https://github.com/modelscript/modelscript.git
cd modelscript
pnpm install
```

### Building

Build all packages in dependency order via Nx:

```bash
pnpm run build
```

#### Building the VS Code Extension (`.vsix`)

```bash
# Build the complete standalone IDE extension into apps/ide/dist/extension/
pnpm run build:ide:extension

# Package the complete IDE extension into a deployable .vsix bundle (~121 MB)
pnpm run package:ide:extension

# Or generate a lightweight multi-language syntax extension into dist/extension/
pnpm run build:extension
```

### Running (Development)

Start development services concurrently:

```bash
pnpm run dev
```

This launches the primary development stack:

| Service | Port / URL              | Description                                                                    |
| ------- | ----------------------- | ------------------------------------------------------------------------------ |
| **API** | `http://localhost:3001` | REST / GraphQL / SPARQL / MCP SSE API server & embedded VS Code Web IDE host   |
| **Web** | `http://localhost:3000` | Unified package registry, social hub, `/editor`, `/ide`, and VitePress `/docs` |

#### Browser-Local AI Assistant (Optional)

The IDE includes a browser-local AI assistant powered by WebLLM (`Qwen3-0.6B`). To enable it, download the model weights (~350 MB, one-time):

```bash
pnpm --filter @modelscript/ide run download-model
```

---

## 60-Second Quick Tour & CLI Usage (`modelscript` / `msx`)

After building (`pnpm run build`), the unified CLI is available as `modelscript` (alias `msx`). You can run these commands immediately against the bundled reference workspaces in [`packages/examples/`](./packages/examples/):

```bash
# 1. Verify cross-domain requirements & zonotope reachability on the polyglot drone workspace
npx msx verify packages/examples/drone-reachability/modelica/DroneSimulation.mo \
  --sysml packages/examples/drone-reachability/sysml/drone_specs.sysml

# 2. Flatten & simulate the Modelica flight dynamics (CSV or JSON output)
npx msx compile DroneSimulation packages/examples/drone-reachability/modelica/DroneSimulation.mo
npx msx simulate DroneSimulation packages/examples/drone-reachability/modelica/DroneSimulation.mo \
  --stop-time 10 --solver dopri5 --format json

# 3. Simulate the multi-disciplinary drone chassis trade study
npx msx simulate TradeStudy packages/examples/drone-chassis/TradeStudy.mo --stop-time 5.0

# 4. Lint, simulate, and verify IEEE 2800-2022 grid compliance on the PSCAD 230 kV microgrid
npx msx pscad lint packages/examples/pscad-microgrid/Microgrid_IBR.pscx
npx msx pscad sim packages/examples/pscad-microgrid/Microgrid_IBR.pscx --step=20us --tstop=0.25
npx msx pscad verify-ieee2800 packages/examples/pscad-microgrid/Microgrid_IBR.pscx

# 5. Render a schematic diagram to SVG or project OpenSCAD to ISO 10303-21 STEP
npx msx render DroneSimulation packages/examples/drone-reachability/modelica/DroneSimulation.mo > diagram.svg
npx msx polyglot project packages/examples/drone-reachability/cad/drone.scad --target step --out drone.step

# 6. Export an FMI 3.0 FMU or FDA/ISO Design History File (DHF) compliance dossier
npx msx fmu DroneSimulation packages/examples/drone-reachability/modelica/DroneSimulation.mo \
  --fmi-version 3 --output DroneSimulation.fmu
npx msx dhf export packages/examples/drone-reachability --format markdown -o Drone_DHF.md
```

---

## Testing, Linting & Formatting

```bash
# Run tests for git-affected packages
pnpm test

# Run the complete test suite across all monorepo packages
pnpm run test:all

# Run OpenModelica testsuite runner
pnpm run test:modelica -- OpenModelica/flattening/modelica/types
pnpm run test:single -- OpenModelica/flattening/modelica/types/IntegerToEnumeration.mo

# Run Modelica Standard Library (MSL) verification & benchmark suite
pnpm run test:msl

# Code quality & manifest integrity checks
pnpm run lint
pnpm run lint:manifests
pnpm run format
```

---

## Docker Deployment

Pre-built images with SLSA provenance and SBOM attestations are published to the GitHub Container Registry (`ghcr.io/modelscript/*`) on releases and pushes to `main`.

Run a self-hosted **Federated Node** (Community Edition, ActivityPub enabled):

```bash
export PUBLIC_DOMAIN=localhost
export JWT_SECRET=$(openssl rand -hex 32)
docker compose -f docker-compose.federated.yml pull
docker compose -f docker-compose.federated.yml up -d
```

Or run the **Hardened Enterprise Intranet Appliance** (requires `MSX_LICENSE_KEY`):

```bash
export MSX_LICENSE_KEY=msx_lic_...
export JWT_SECRET=$(openssl rand -hex 32)
docker compose -f ee/deploy/docker-compose.yml up -d
```

To build and run locally from source:

```bash
docker compose --profile standalone up -d --build
```

### Deployed Services & Ports

| Service         | Port           | Protocol | Description                                                                                   |
| --------------- | -------------- | -------- | --------------------------------------------------------------------------------------------- |
| **Caddy**       | `80`, `443`    | HTTP(S)  | Automatic TLS reverse proxy (`config/Caddyfile.federated` or `config/Caddyfile`)              |
| **API**         | `3001`         | HTTP     | Backend simulation, GraphQL, SPARQL, verification API, and VS Code Web IDE host               |
| **Web**         | `3000`         | HTTP     | Unified library registry, hub, `/editor`, `/studio`, and VitePress docs                       |
| **MQTT**        | `1883`, `9001` | TCP, WS  | Optional (`--profile historian`): Eclipse Mosquitto broker for event bus & telemetry          |
| **TimescaleDB** | `5432`         | TCP      | Optional (`--profile historian`): Time-series database for telemetry historian & trajectories |

---

## Contributing & Project Scope

Contributions are welcome! Please read [`CONTRIBUTING.md`](./CONTRIBUTING.md), our [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md), and the [`CLA.md`](./CLA.md) before opening a pull request, and report security issues privately via [`SECURITY.md`](./SECURITY.md).

- **Civilian-Only Project Scope:** Upstream development and contributions to ModelScript are strictly limited to **civilian, commercial, scientific, and industrial engineering** applications. Pure military, weapons, warfare, or intelligence (`SIGINT`/`ELINT`) languages, protocols, and features are outside the scope of this repository (without adding non-OSI use restrictions to the `AGPL-3.0-or-later` license).

---

## License

ModelScript follows an **Open-Core and Dual-License** model:

- **Community Edition (Open Core)**: All packages under `packages/`, `languages/`, and `apps/` are licensed under the **GNU Affero General Public License v3.0 or later (`AGPL-3.0-or-later`)**. See [`COPYING`](./COPYING) for the full license text.
- **Enterprise Edition ([`ee/`](./ee/))**: All files inside `ee/` (`@modelscript/ee`) and the pre-hardened Enterprise Intranet Appliance (`ee/deploy/`) are proprietary and licensed under the **ModelScript Enterprise License (`LicenseRef-ModelScript-Enterprise`)**. See [`ee/LICENSE`](./ee/LICENSE) for terms.
- **Commercial OEM Dual-License**: Organizations embedding ModelScript compilers, solvers, or UI components into proprietary closed-source products or SaaS platforms without AGPL-3.0 Section 13 copyleft obligations may purchase a Commercial SDK License. Contact `licensing@modelscript.org` for details. _(Note: Embedding the optional 3D CAD engine `@modelscript/cad` utilizes Open CASCADE WebAssembly components under LGPL-2.1 Section 6 dynamic linking terms)._

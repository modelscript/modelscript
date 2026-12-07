---
title: "Modernizing Desktop Engineering Workflows with ModelScript Network"
description: "ModelScript Network brings web-native collaboration, Git CI/CD, and cloud HPC to existing multi-domain engineering models—coexisting with or complementing desktop authoring tools."
---

# Modernizing Desktop Engineering Workflows with ModelScript Network

**ModelScript Network** (`modelscript.net`) complements and modernizes fragmented, desktop-bound engineering workflows across Modelica, SysML, Simulink-compatible, PSCAD-compatible, PSS/E-compatible, and multiphase flow models.

Rather than functioning as a generic consumer social network, ModelScript Network serves as the **Collaborative Systems Engineering Cloud**: uniting the zero-install accessibility of web-native CAD/vector tools, the branching and review rigor of modern software version control, and the model distribution capabilities of contemporary package registries for {{metrics.languages}} physical and mathematical engineering domains.

---

## The Incumbent Failure Modes

Practicing engineers in automotive, aerospace, energy, and biomedical sectors frequently encounter structural bottlenecks in traditional first-party toolchains:

```
┌────────────────────────────────────────────────────────────────────────┐
│ The First-Party Workflow Bottleneck Matrix                             │
├────────────────────┬─────────────────────────────┬─────────────────────┤
│ Dimension          │ Legacy First-Party Status   │ ModelScript Network │
├────────────────────┼─────────────────────────────┼─────────────────────┤
│ Licensing          │ Per-seat desktop licensing  │ Open-core engine &  │
│                    │ & floating-pool contention  │ web-native access   │
├────────────────────┼─────────────────────────────┼─────────────────────┤
│ Distribution       │ 500MB proprietary zip files │ URL permalinks &    │
│                    │ emailed or stored on shared │ WebAssembly runtime │
│                    │ network folders             │ in the browser      │
├────────────────────┼─────────────────────────────┼─────────────────────┤
│ Collaboration      │ Monolithic binary files     │ Git Smart HTTP with │
│                    │ (.slx, .pscx, .mdzip) that  │ visual schematic    │
│                    │ prevent code review         │ & trajectory diffs  │
├────────────────────┼─────────────────────────────┼─────────────────────┤
│ Interoperability   │ Isolated disciplinary silos │ Cross-domain Salsa  │
│                    │ bridged only by static      │ hypergraph linking  │
│                    │ PowerPoint screenshots      │ {{metrics.languages}} format parsers  │
└────────────────────┴─────────────────────────────┴─────────────────────┘
```

---

## The 5-Stage Replacement Wedge

Displacing an entrenched engineering monolith cannot occur through immediate, disruptive rip-and-replace mandates. ModelScript Network employs a phased adoption wedge that provides immediate utility before expanding into primary authoring:

```mermaid
flowchart TD
    Wedge1["Stage 1: Zero-Install Review & Handoff<br/>(Replace 500MB zip emails & viewer seats)"]
    Wedge2["Stage 2: Cross-Domain Digital Thread<br/>(Connect SysML v2, Modelica, PSCAD & CAD)"]
    Wedge3["Stage 3: Git-Native Engineering CI/CD<br/>(Automated PR diffs & trajectory regression)"]
    Wedge4["Stage 4: Living Decision Records & Literature<br/>(Link DOI references & runnable calibration)"]
    Wedge5["Stage 5: Primary Authoring & Cloud HPC<br/>(In-browser Studio & Slurm cluster offload)"]

    Wedge1 --> Wedge2
    Wedge2 --> Wedge3
    Wedge3 --> Wedge4
    Wedge4 --> Wedge5
```

### Stage 1: Zero-Install Review and Client Handoff

- **The Problem:** Non-authoring stakeholders—project managers, systems certifiers, contracting officers, and downstream integration teams—are routinely locked out of inspecting engineering models because acquiring a dedicated desktop license seat cannot be justified for read-only evaluation.
- **The ModelScript Network Workflow:**
  1. An author opens or imports an existing model in **ModelScript Editor** (`/editor`).
  2. The entire multi-domain model is encoded into a deterministic, compressed permalink or published as a versioned engineering model.
  3. The reviewer opens the URL in any standard web browser on Linux, macOS, Windows, or iPadOS.
  4. The model compiles and simulates directly on the client using WebAssembly, exposing interactive parameter sliders, schematic diagrams, 3D CAD viewports, and numerical time-series charts.
- **Workflows Replaced:**
  - Purchasing costly read-only or review licenses.
  - Assembling manual 60-slide PowerPoint presentations containing static trajectory captures.
  - Waiting for organizational IT clearance to install multi-gigabyte desktop client binaries.

### Stage 2: Cross-Disciplinary Digital Thread Integration

- **The Problem:** Single-domain tools are rarely built to validate multi-physics and cross-domain constraints together. Systems architects define requirements in SysML/MBSE tools; thermal engineers build models in Modelica; electrical teams model protection schemes in PSCAD-compatible projects; structural teams author geometry in STEP CAD. Cross-domain inconsistencies are typically identified late during physical test-bench integration.
- **The ModelScript Network Workflow:**
  - ModelScript Network maintains a unified **Digital Thread Explorer** (`/thread`) powered by Triple Graph Grammars (TGG) and ModelScript's Salsa query engine.
  - Requirements authored in SysML v2 (`requirement def`) are bound directly to continuous differential algebraic equations (DAEs) in Modelica and electrical grid components in PSCAD.
  - Mathematical balance and constraint satisfaction are verified automatically across domain boundaries.
- **Workflows Replaced:**
  - Manual verification matrices maintained in disconnected spreadsheets.
  - Point-to-point co-simulation setups susceptible to algebraic loops and numerical divergence.
  - Unsynchronized requirements databases.

### Stage 3: Git-Native Engineering CI/CD and Pull Requests

- **The Problem:** Legacy tools treat source control as an afterthought. Binary model files cannot be inspected in traditional git diff tools, leading to blind merges, undetected regressions, and parameter drift.
- **The ModelScript Network Workflow:**
  - Repositories in ModelScript Network are backed by standard Git Smart HTTP storage.
  - Pull requests trigger automated validation pipelines:
    - **Visual Schematic Diffs:** Identifies added, removed, and modified components, connector ports, and routing coordinates.
    - **Trajectory Regression Testing:** Compares simulation trajectories against reference baselines using RMSE and Normalized Max Relative Error thresholds.
    - **Physical Rule Audits:** Evaluates unit consistency, DAE algebraic index, and domain safety standards (such as IEEE Std 2800 for power grids or EN 14363 for rail vehicles).
- **Workflows Replaced:**
  - Manual design review meetings dedicated to inspecting line-item changes.
  - Undetected parameter overwrites during multi-engineer project handoffs.
  - Unvalidated pull requests in engineering repositories.

### Stage 4: Living Engineering Decision Records (EDRs)

- **The Problem:** Organizational knowledge is commonly fragmented across internal wikis, static PDFs, and local spreadsheets. When project personnel change, the physical rationale, experimental telemetry, and bibliographic citations behind critical parameters are lost.
- **The ModelScript Network Workflow:**
  - Replaces static wiki entries with **Executable Engineering Decision Records (EDRs)**.
  - Each EDR incorporates:
    - Bibliographic references queried directly from OpenAlex and Crossref (`[@cite_key]`).
    - Embedded client-side simulation runners with locked or tunable parameter bands.
    - Experimental calibration datasets (CSV) paired with automated optimization routines (such as Nelder-Mead simplex or gradient descent).
- **Workflows Replaced:**
  - Internal documentation containing disconnected, outdated screenshots.
  - Static research papers whose governing equations cannot be evaluated or reproduced.
  - Spreadsheets storing untracked calibration constants.

### Stage 5: Primary Authoring and Cloud HPC Offload

- **The Problem:** High-dimension parameter sweeps, Monte Carlo reliability studies, and 3D continuum simulations monopolize local workstation CPU cores for hours, halting other engineering activities.
- **The ModelScript Network Workflow:**
  - Authors construct models within **ModelScript Studio** (`/studio`), utilizing Monaco code editing, language server diagnostics (`@modelscript/lsp`), and equation-level Debug Adapter Protocol (DAP) stepping.
  - Parametric sweeps and surrogate model training are dispatched directly to remote Slurm HPC clusters or batched WebGPU kernels via the ModelScript Cloud Dispatcher.
- **Workflows Replaced:**
  - Workstation lockups during large computational batch sweeps.
  - Purchasing dedicated parallel computing toolbox licenses per user workstation.

---

## Domain-Specific Modernization & Coexistence Playbooks

```mermaid
graph LR
    subgraph "Desktop Engineering Tools"
        Dymola["Desktop Modelica Tools"]
        Cameo["Desktop MBSE / SysML 1.x Tools"]
        PSCAD["Desktop EMT & Power Grid Tools"]
        Simulink["Desktop Block-Diagram Tools"]
        OLGA["Desktop Process & Flow Tools"]
    end

    subgraph "ModelScript Network Architecture"
        Studio["ModelScript Studio (/studio)"]
        Editor["ModelScript Editor (/editor)"]
        Registry["Package Registry (/packages)"]
        Thread["Digital Thread (/thread)"]
    end

    Dymola -->|WASM DAE & DAP Debugger| Studio
    Cameo -->|SysML v2 Native Engine| Thread
    PSCAD -->|IEEE 2800 CI Gates| Registry
    Simulink -->|B2B Trajectory Parity| Editor
    OLGA -->|Flow Assurance Pre-Flight| Studio
```

### 1. Modelica & Multi-Physics

- **Common Desktop Bottlenecks:** Traditional desktop Modelica environments often tie simulation and model review to local workstation installations and license servers, while standalone open-source tools lack integrated collaborative web workspaces.
- **ModelScript Network Capabilities:**
  - Native in-browser GLR parsing and linear-memory DAE compilation.
  - Debug Adapter Protocol (DAP) simulation debugging: engineers step through continuous-time integration intervals ($\Delta t$), monitor Jacobian condition numbers, and inspect algebraic state iterations inside VS Code / Studio.
  - Content-Addressable Package Registry (`/packages`) with automated dependency resolution, replacing manual folder unzipping.

### 2. Systems Modeling & MBSE

- **Common Desktop Bottlenecks:** Legacy SysML 1.x desktop repositories rely on heavyweight client runtimes and monolithic archives (`.mdzip`) that make git diffing and direct numerical execution of physical differential equations difficult.
- **ModelScript Network Capabilities:**
  - Native parser and Salsa query engine for **SysML v2** and **KerML**, alongside ingestion of MagicDraw/Cameo-compatible `.mdzip`/XMI exports.
  - Direct translation of SysML v2 parts into continuous DAE representations for dynamic simulation.
  - Bidirectional visual editing between textual SysML v2 source code and graphical block definition diagrams (BDD) / internal block diagrams (IBD).

### 3. Electrical Power Systems

- **Common Desktop Bottlenecks:** Desktop EMT and transmission tools often require OS-specific workstation setups and local license seats, complicating automated cloud CI/CD checks on `.pscx` and `.raw`/`.dyr` submittals.
- **ModelScript Network Capabilities:**
  - Fixed-step nodal admittance electromagnetic transient (EMT) simulation directly from PSCAD-compatible `.pscx` XML models and AC power flow / dynamic screening on PSS/E-compatible `.raw`/`.dyr` decks.
  - Automated **IEEE Std 2800-2022** grid compliance testing (LVRT/HVRT voltage and frequency ride-through verification) executing as automated pull request checks.
  - Direct export of `.pscx` schematics into standardized Modelica and FMI/SSP container topologies.

### 4. Dynamic Control Systems

- **Common Desktop Bottlenecks:** Full-featured desktop control suites carry large local installation footprints, opaque binary `.slx` packaging for version control, and per-toolbox licensing constraints across large review teams.
- **ModelScript Network Capabilities:**
  - Parsing and AST transformation of Simulink-compatible `.slx`/`.mdl` models into readable Modelica and C99 code.
  - Automated ISO 26262 Back-to-Back (B2B) trajectory equivalence testing verifying numeric output tolerances.
  - Shareable URL permalinks for instantaneous stakeholder evaluation without requiring a local desktop suite.

### 5. Flow Assurance & Chemical Process

- **Common Desktop Bottlenecks:** Specialized multiphase transient and process simulation seats are typically scarce resources reserved for specialist modelers, limiting pre-flight checks and visual review in broader engineering workflows.
- **ModelScript Network Capabilities:**
  - Pre-flight automated linting for OLGA-compatible multiphase pipelines (`.opi`/`.key`, evaluating Courant-Friedrichs-Lewy stability criteria, hydrate formation subcooling margins, and severe riser slugging risks) and Aspen-compatible flowsheets (`.inp`/`.bkp`).
  - Parsing and visualization of `.tpl` and `.ppl` trend/profile logs into interactive web charts and spatial pipeline elevation diagrams.

---

## Enterprise Trust and Security

To satisfy operational requirements in regulated and high-assurance engineering environments, ModelScript Network provides specific architectural guarantees:

1. **Client-Side Sandbox Execution:** In ModelScript Network, compilation, Salsa dependency resolution, and numerical integration execute inside the client's WebAssembly sandbox. Model source code and equations do not need to be transmitted to remote servers.
2. **Cryptographic Data Sovereignty:** Every project repository is backed by standard Git Smart HTTP infrastructure with support for Ed25519 commit verification. Teams retain complete local data ownership and can clone or export full histories at any time.
3. **Air-Gapped On-Premises Deployment:** Organizations can deploy standalone ModelScript Network nodes (`ghcr.io/modelscript/api-ce` or `ghcr.io/modelscript/api-ee`) inside sovereign VPCs, Kubernetes clusters, or air-gapped internal intranets with LDAP, SAML/SSO, and Slurm HPC cluster federation.

---
title: "Introducing ModelScript: Unlocking Physical AI Across Hundreds of Engineering Formats"
slug: introducing-modelscript
date: 2026-12-04
updated: 2026-12-06
author: omar
tags: [launch, physical-ai, rlvr, modelica, sysml, verification, datasets, wasm, enterprise]
featured: true
draft: false
description: "Clean-room WASM compiler, 22-oracle formal verifier, and sovereign data engine unlocking Physical AI across {{metrics.languages}} engineering formats."
ogAlt: "Introducing ModelScript — unlocking Physical AI across hundreds of engineering formats"
social:
  twitter: >-
    ModelScript is live: a clean-room WASM compiler, 22-oracle formal verifier, and RLVR + dataset engine across {{metrics.languages}} engineering formats—built for open labs and air-gapped enclaves.
  linkedin: |
    Software AI took off once open Git repos fueled pre-training and fast compilers (`rustc`, `tsc`, `pytest`) turned unit tests into deterministic RLVR rewards. Physical AI hit three walls: {{metrics.languages}} incompatible formats locked behind $50k/seat desktop licenses, cross-domain reward hacking when policies exploit single-file simulators, and zero clean training corpora.

    Today we're launching ModelScript in public preview: a clean-room WebAssembly compiler, DAE solver, and cross-format formal verifier built to democratize Physical AI.

    What's inside:
    • Portable clean-room execution across {{metrics.languages}} engineering formats & 93 built-in standard libraries (8.2x–22.9x faster RL rollouts, zero vendor dongles)
    • Un-hackable RLVR combining 64-bit Merkle CSTs, Triple Graph Grammars, Nelson-Oppen across 22 theory oracles, and Relational Zonotope proofs
    • Dual-track AI data infrastructure: an emerging open Commons & certified Croissant/Zonotope datasets for university labs, plus our zero-egress Air-Gapped Appliance for corporate and government vaults

    Part 1 of a 5-part launch series—try the live 3-DOF Robot Arm & RLVR proof engine in your browser.
  hashtags: [PhysicalAI, RLVR, ModelScript, FormalVerification, Modelica, SysMLv2, WebAssembly]
---

::: info Executive Summary
Software AI scaled because open Git repositories supplied trillions of pre-training tokens and fast, zero-license compilers (`rustc`, `tsc`, `pytest`) supplied deterministic **RLVR** (Reinforcement Learning with Verifiable Rewards) signals for post-training. Physical AI has lacked both: real engineering designs span **{{metrics.languages}} fragmented formats** locked behind five-figure desktop seats, proprietary vendor libraries, and slow C-codegen loops—while single-simulator RL rewards get exploited across file and uncertainty boundaries.

Today we are launching **ModelScript** in public preview: a clean-room, web-native polyglot compiler, DAE solver, and multi-theory formal verifier built to democratize Physical AI across three interlocking pillars:

1. **Frictionless Clean-Room Execution:** Parse, simulate, and differentiate **{{metrics.languages}} engineering formats** plus **93 built-in clean-room standard libraries** inside one zero-I/O WebAssembly arena—portable from a browser tab to 10,000 headless Python RL workers (`8.2×–22.9×` faster rollouts).
2. **Cross-Format Formal RLVR:** Bind multi-file designs with **Triple Graph Grammars (TGGs)** and co-verify them via **Nelson-Oppen + $\text{CDCL}(\mathcal{T})$ across 22 specialized theory oracles** and **Relational Zonotopes**, turning multi-domain physics into dense, anti-hack rewards.
3. **Open Commons & Sovereign Training Data:** Set the stage for open, formally certified pre-training and post-training datasets (entering preview on ModelScript Commons) for **public and university labs**, alongside our **Air-Gapped Enterprise Appliance** for **corporate, utility, aerospace, and government labs** training on proprietary vaults.

_Part 1 of a 5-part series—deep dives on TGG/Nelson-Oppen, BLT/Abstract Interpretation, Clean-Room Power Grids, and Certified Datasets follow below._
:::

## Why Software AI Exploded—and Physical AI Hit Three Walls

When a coding model proposes a Rust or TypeScript patch, `cargo test` or `tsc` returns an exact line-level verdict in milliseconds at zero marginal license cost. That tight, deterministic compiler loop is why RLVR transformed code generation and mathematical reasoning.

Try building that same training loop for a surgical robot, an electric aircraft actuator, or a 400 kV transmission grid, and you hit three structural walls:

1. **The Format & License Wall:** Real hardware never lives in one language. Requirements sit in SysML v2 (`.sysml`); tolerances in ISO 10303-242 STEP (`.step`); kinematics in URDF (`.urdf`); multiphysics dynamics in Modelica (`.mo`), Simulink (`.slx`), or Adams (`.adm`); circuits in SPICE (`.cir`) and KiCad (`.kicad_pcb`); power grids in PSS/E (`.raw`/`.dyr`) and PSCAD (`.pscx`); firmware in C (`.c`). Most formats are trapped behind five-figure per-seat desktop GUIs, proprietary vendor DLLs, and multi-second C-codegen builds—impossible to scale across thousands of parallel RL workers or share in a browser.
2. **The Cross-Domain Reward-Hacking Wall:** Wrapping a single point-trajectory simulator in Python is not enough for Physical AI. An RL policy optimizing a nominal Modelica controller will happily exploit loose boundaries—passing a single nominal trajectory while silently violating a STEP bearing clearance, exceeding a URDF joint torque limit, breaking an IEEE 2800 grid ride-through contract, or colliding under a $\pm 10\%$ payload shift.
3. **The Training Data Wall:** University and public AI labs have no clean, unit-checked, physics-verified equivalent of GitHub or Common Crawl for engineering models. Conversely, industrial OEMs, utilities, defense primes, and national labs sit on decades of gold-standard engineering archives that can never leave air-gapped ITAR, EAR, FERC CEII, or NERC CIP enclaves.

**ModelScript was built from scratch to tear down all three walls inside one unified compiler architecture.**

---

## Pillar 1: Portable, Clean-Room Execution Across {{metrics.languages}} Formats

To make physical engineering runnable anywhere—from a student's browser tab to an air-gapped Slurm cluster—we replaced legacy C-codegen pipelines and vendor binary dependencies with two clean-room foundations:

- **Shared Linear-Memory WASM Compiler & Solver (`@modelscript/dsl` + `@modelscript/runtime`):** Every supported format compiles through a declarative WebAssembly Generalized LR (GLR) parser directly into a Struct-of-Arrays (SoA) `DAEBuilder` arena—zero AST wrapper allocations, zero JS/C FFI copying, and zero GCC invocations during parameter or structure edits.
- **93 Built-In Clean-Room Standard Libraries:** Parsing syntax is useless if a model calls vendor-locked component blocks. ModelScript ships [93 zero-I/O clean-room standard libraries](/guide/cleanroom-standard-libraries) derived from published IEEE, IEC, WECC, NIST, IAPWS-IF97, OMG, and peer-reviewed specifications—including **366 IEEE/WECC PSS/E dynamic models**, PSCAD EMT master components, **90 Simulink/Simscape blocks**, **69 Aspen unit operations**, Adams multibody joints, SPICE semiconductors, RELAP5 thermal-hydraulics, and Modelica Standard Library support. Every library compiles to zero-GC WebAssembly and registers identically in browsers, CLI, and headless workers without a single vendor license server on disk.

### Try the compiler live in your browser

Click the workbench below to boot the WebAssembly GLR parser, clean-room Modelica Standard Library bundle, DAE flattener, solver, and formal verifier directly in browser memory—the exact same binary that runs headlessly inside our Python RLVR workers:

<BlogLiveEditor
  lang="modelica"
  poster-light="/blog/assets/2026-12-04-introducing-modelscript/robot-arm-light.webp"
  poster-dark="/blog/assets/2026-12-04-introducing-modelscript/robot-arm-dark.webp"
  title="3-DOF Articulated Robot Arm (RoboticArmMultiBody.mo)"
  description="Modelica Standard Library MultiBody arm with three PID servo drives, conveyor indexing, and a live 3D pick-and-place scene—compiled and verified in WebAssembly."
  domain="Modelica · MultiBody"
  figure="Figure 1"
  caption="3-DOF pick-and-place robotic cell compiled, simulated, rendered in 3D, and formally verified locally in browser WebAssembly."
  hint="Click to boot the WASM compiler, switch between Code, Diagram, Simulate (tcpY), 3D WebGL, and Verify mode, or inject a fault and apply Fix with Agent."
/>

Eliminating FFI marshaling and C compilation changes the economics of simulation-in-the-loop AI training. Incremental WASM GLR re-parses stay at **`0.16–0.19 ms`** up to $N = 5{,}000$ components (**97.4×** faster than fresh parses), incremental Salsa flattening runs **3.1× faster** than cold flattening, and end-to-end flatten + simulate rollouts run **`8.2×–22.9×` faster** than C-codegen `OpenModelica` (`28.1 ms` at $N=100$, `342.3 ms` at $N=5{,}000$):

<BlogScalabilityChart />

---

## Pillar 2: Unparalleled RLVR via Polyglot CSTs, TGGs & 22-Oracle Nelson-Oppen

Fast single-file simulation is necessary for Physical AI—but by itself, it gets reward-hacked. What makes ModelScript a step-change for RLVR is how **four formal verification layers interlock across formats** inside every rollout step:

<BlogDigitalThreadDiagram />

### How the four layers work together to defeat reward hacking

1. **Polyglot 64-Bit Merkle CSTs ($O(\log N)$ Delta Tracking):** Every artifact in a multi-domain repository—`.sysml`, `.step`, `.urdf`, `.mo`, `.raw`, `.pscx`, `.cir`, and `.c`—lives in the same WASM arena with bottom-up 64-bit Merkle digests. When an RL agent patches a controller gain or CAD dimension, only the edited spine re-hashes in microseconds; untouched subsystems stay cached in Salsa.
2. **Bidirectional Triple Graph Grammars (`tggRule`):** Instead of fragile one-shot Python glue scripts, declarative [Triple Graph Grammar](/architecture/tgg) correspondence hyperedges bind shared physical quantities directly across native files—linking, for example, an ISO 10303-242 `STEP` bearing tolerance (`#12`) $\leftrightarrow$ a `SysML v2` radial clearance contract $\leftrightarrow$ a `Modelica` inverse-dynamics peak torque $\leftrightarrow$ a `URDF` actuator effort limit. An agent editing `.mo` can no longer hide from geometric or systems constraints in `.step` or `.sysml`.
3. **Nelson-Oppen + $\text{CDCL}(\mathcal{T})$ Across 22 Specialized Theory Oracles:** Synchronized variable names do not prove physical safety—every domain's mathematics must hold simultaneously. ModelScript's [`SemanticTheoryCoordinator`](/architecture/theory-coordinator) runs **22 domain theory oracles** in a monotone bound-tightening and equality-sharing fixpoint loop:

   $$I^{(k+1)}(x) = I^{(k)}(x) \cap \bigcap_{m=1}^{22} \text{Oracle}_m.\text{propagate}\!\left(I^{(k)}\right)(x)$$

   - **Spatial, Geometric & Continuum Oracles:** `ToleranceStackOracle` (STEP AP242 GD&T stacks), `SpatialPhysicsOracle` (3D B-Rep clearance & URDF mass/effort envelopes), `MotionSafetyOracle`, `CaeContractOracle` (FEA von Mises & CFD bounds), `PressureVesselOracle` (ASME BPVC VIII), and `MarineMooringTheoryOracle` (DNV-OS-E301).
   - **Grid, Circuit & Telecom Oracles:** `PowerGridTheoryOracle` (AC power flow & IEEE 2800 ride-through), `PassivityTheoryOracle` (Touchstone/SPICE scattering passivity), and `TelecomTheoryOracle` (WDM optical & 5G PTP timing).
   - **Systems, Unit & Ontological Oracles:** `DimensionalTheoryOracle` (7-D SI unit matrix), `CausalizationTheoryOracle` (Hopcroft-Karp / Pantelides DAE balance), `FlowAlgebraOracle` (Kirchhoff/D'Alembert conservation), `EntailmentTheoryOracle` (assume-guarantee contracts), and `OntologyTheoryOracle` (BFO 2020 / IOF OWL 2 port disjointness).
   - **Set-Based Trajectory, UQ & Code Safety Oracles:** `SafetyTheoryOracle` (Control Barrier Functions & Taylor flowpipes), `AbstractDomainOracle` (Zone/Octagon DBMs + C/Modelica abstract interpretation), `UqTheoryOracle` (PCE & conformal bounds), `ProbabilisticModelCheckingOracle` (SIL/ASIL fault trees), plus `ConstraintTheoryOracle`, `ArrayTheoryOracle`, `BitVectorTheoryOracle`, and `StringTheoryOracle`.

   Whenever any cross-domain bound collapses to $I(x) = \emptyset$, $\text{CDCL}(\mathcal{T})$ extracts a minimal **multi-file conflict clause** pinpointing the exact offending AST spans across files (e.g., `BearingFit_AP242.step:12` $\times$ `HarmonicDriveDynamics.mo:48` $\times$ `SurgicalArm.urdf:83`). Instead of a sparse binary `0` reward, the training loop receives dense, causal credit assignment.

4. **Hidden-Corner Relational Zonotope Grading (`@modelscript/rlvr-core`):** Finally, inside `RlvrEnvironment`, agents inspect only public files while hidden keep-out obstacles and parameter perturbations remain sealed until `submit()`. Step through the four candidate policies on our Robot Arm below:

<BlogRlvrRollout />

Look closely at **Candidate B** and **Candidate C** above:

- **Candidate B** tries to hard-code `tcpY = 0.969` directly—caught at **Gate 2** (`M7803` structural contradiction) before numerical integration even starts.
- **Candidate C** tunes soft PID gains that _pass_ a standard nominal point simulation (`min tcpY = 0.271 m >= 0.250 m`), fooling conventional trajectory graders—until **Gate 4 (`gdt_zonotope`)** propagates a **Relational Zonotope** ($Z = \langle c, G \rangle$) across $\pm 10\%$ joint inertia and torque uncertainty, exposing a `0.241 m` floor collision!

Drag the uncertainty sliders below to see why Gate 4 uses **Relational Zonotopes** alongside **Octagon DBMs** rather than naive interval arithmetic: un-correlated intervals ($[l_i, u_i]$) explode into false alarms (`-1.295 m` @ `t = 0.36 s`) from the wrapping effect, whereas shared noise generators $\varepsilon_j \in [-1, 1]$ prove exact conveyor clearance (`0.294 m` in **`4.02 ms`**) across _every_ uncertain parameter combination in a single pass:

<BlogRobotZonotope />

Lab engineers can connect this verifier directly to Python `veRL`, `TRL`, `Gymnasium`, or custom `GRPO` / MCTS tree-search (`fork_episode`) pipelines via `modelscript-rlvr`, headless `msx rlvr-serve`, or **{{metrics.mcpTools}} MCP tools**:

```bash
# Start an 8-worker headless HTTP/UDS RLVR verification daemon for veRL / TRL / GRPO
msx rlvr-serve --port 8765 --workers 8

# Gate a multi-corner candidate submission from CLI or CI
msx rlvr verify packages/examples/rlvr-active-filter --write-lock
```

---

## Pillar 3: Setting the Stage for Democratized Physical AI—Open Labs & Sovereign Enclaves

Verifiable reward environments solve **post-training**, but accelerating Physical AI across academia, industry, and government also requires solving **pre-training corpora, benchmark hygiene, and data sovereignty**.

Over the past several months we have been building a unified AI data layer on top of ModelScript's compiler and 22-oracle verifier. While our web-hosted community hubs are **entering research preview** rather than general availability today, the underlying dataset compiler (`msx dataset`), RLVR SDK (`modelscript-rlvr`), WebGPU SLM kernels (`@modelscript/webgpu-slm`), and **Air-Gapped Enterprise Appliance** already share one common format—designed to serve two very different research worlds:

### 1. For Public, University & Open-Source Labs: _The Open Physical AI Commons (Entering Preview)_

Academic PIs, graduate students, and open-weights collectives shouldn't need \$100,000 in commercial CAD/CAE seats or ad-hoc web scrapes to train engineering models. We are laying the foundation for an open ecosystem on **ModelScript Commons** (`modelscript.net`):

- **A Wikipedia-Style Browsable Engineering Encyclopedia:** Indexing clean-room standard libraries, community packages, equations, connector topologies, auto-laid-out schematics, and OpenAlex/DOI literature links into a zero-install, citable web knowledge graph—legible to both students and retrieval-augmented agents.
- **Formally Certified Pre-Train & Post-Train Dataset Shards (`msx ml-dataset`):** Packaging open and crowdsourced repositories into `dataset-pretrain` and `dataset-posttrain` shards where every training example is audited through a **4-gate formal certification pipeline** (WASM GLR syntax, SI/QUDV dimensional units, SMT/oracle feasibility, and DAE structural balance), decontaminated against `sealed_test` benchmark splits, exported with **MLCommons Croissant** metadata, and stamped with explicit `allowPretrain` / `allowPosttrain` licensing nutrition labels.
- **Accessible Training From Browser WebGPU to Campus Slurm:** Prototype zero-install QLoRA post-training directly in browser WebGPU (`@modelscript/webgpu-slm`), or scale **Dynamic-$m$ Relational Zonotope** LoRA and GRPO runs (`modelscript-trainer`) on university GPU clusters.

```bash
# Compile formally certified, m_init-bucketed Relational Zonotope shards for pre/post-training
msx ml-dataset compile ./models --out-dir ./shards --recipe-name @lab/robotics-pretrain

# Pre-flight audit a shard directory for gate certificates and bucketing efficiency
msx ml-dataset audit ./shards
```

### 2. For Corporate, Utility, Aerospace & Government Labs: _Sovereign Training via the Air-Gapped Appliance (Available Today)_

National laboratories, defense primes, grid operators, semiconductor teams, and industrial OEMs possess the single highest-value Physical AI asset in the world: **decades of validated internal `.mo`, `.raw`, `.pscx`, `.step`, `.inp`, `.slx`, and `.cir` engineering archives**. Because those files are governed by ITAR, EAR, FERC CEII (`18 CFR § 388.113`), NERC CIP, or strict trade-secret policies, they will never touch a public foundation-model API.

The **[ModelScript Air-Gapped Enterprise Appliance](/guide/air-gapped-appliance)** turns those locked vaults into a zero-egress Physical AI factory inside your own firewall or classified enclave:

- **Strict Zero-Egress & Offline Ed25519 Licensing:** Ships as hardened Docker Compose or restricted Kubernetes (`NetworkPolicy` zero-egress, non-root `readOnlyRootFilesystem` workers) with offline Ed25519 license tokens and SHA-256 tamper-checked clean-room standard library and open PDK bundles (`msx ci airgap-bundle --preset stdlib-core`).
- **Private Pre-Training & Multi-Oracle RLVR at HPC Scale:** Run the exact same `msx dataset` compiler, decontamination auditor, 22-oracle `SemanticTheoryCoordinator`, and 100k-rollout Slurm `msx rlvr-serve` workers entirely over internal proprietary repositories—training domain-specialized models that respect your house design rules without leaking a byte outside the enclave.
- **Automated Regulatory Evidence:** Every verification run and dataset build emits cryptographically signed **NIST OSCAL**, **NERC CIP**, **SARIF 2.1**, and **FDA 21 CFR Part 11** compliance artifacts.

---

## Up Next in This 5-Part Launch Series

Everything in ModelScript's core compiler, solver, clean-room libraries, and RLVR runtime is open source (`AGPL-3.0-or-later`). To keep this overview focused, we split the architectural, numerical, infrastructure, and dataset deep dives into four companion posts:

1. **Part 2 (Frontend & Cross-Domain Verification):** _Why We Ditched Tree-sitter and Passive PLM Databases_ — Declarative WASM GLR (`@modelscript/dsl`), 64-bit Merkle CSTs, Triple Graph Grammars, and 22-oracle Nelson-Oppen verification on the Surgical Robot Harmonic Drive (`SysML v2` $\leftrightarrow$ `URDF` $\leftrightarrow$ `Modelica` $\leftrightarrow$ `STEP AP242`).
2. **Part 3 (Numerics, Solvers & Code Proofs):** _Inside ModelScript's Compiler_ — Arena flattening, Pantelides index-3 reduction, interactive BLT & tearing matrices, Gilbert–Peierls Sparse LU, dual/adjoint autodiff, Modelica/C abstract interpretation, and full OpenModelica parity benchmarks.
3. **Part 4 (Clean-Room Libraries & Critical Infrastructure):** _Zero-License Clean-Room Standard Libraries in WebAssembly_ — How 93 clean-room libraries unlock legacy formats without vendor dongles, featuring a live browser workbench and OpenIPSL transient parity benchmark on **Syria's 400/230 kV reconstruction grid** (`SyriaGrid400kV.raw` + `.dyr` + `.sysml` + `.pscx`).
4. **Part 5 (Democratized Physical AI & Sovereign Data):** _Open Engineering Commons, Certified Datasets & Sovereign Training_ — Previewing the Wikipedia-style class encyclopedia, 4-gate Croissant/Zonotope pre-train and post-train dataset pipelines, Dynamic-$m$ SLMs, and air-gapped Appliance training workflows.

## Get Started

- **Engineers & Builders:** Launch the [live Robot Arm workbench](#try-the-compiler-live-in-your-browser) above, explore [ModelScript Studio](https://modelscript.net/studio), or read [Getting Started](/guide/getting-started) and [Clean-Room Standard Libraries](/guide/cleanroom-standard-libraries).
- **University & Open AI Research Labs:** Build verifiable environments with [RLVR Environments & Compact SLMs](/guide/rlvr-and-slm) and [AI Agents & MCP](/guide/ai-agents), or reach out at [contact@modelscript.org](mailto:contact@modelscript.org) for early academic preview access to **ModelScript Commons** datasets and benchmark suites.
- **Corporate, Utility & Government R&D Labs:** Deploy the [Air-Gapped Enterprise Appliance](/guide/air-gapped-appliance) on your internal Kubernetes or Slurm enclave—start a [30-day sovereign pilot](/pricing) or email [sales@modelscript.org](mailto:sales@modelscript.org) · [RSS](/blog/rss.xml) · [Atom](/blog/atom.xml)

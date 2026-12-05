---
title: "Introducing ModelScript: Unlocking Physical AI Across Hundreds of Engineering Formats"
slug: introducing-modelscript
date: 2026-12-04
updated: 2026-12-05
author: omar
tags: [launch, physical-ai, rlvr, modelica, sysml, psse, verification, wasm, enterprise]
featured: true
draft: false
description: "Web-native compiler, solver, and formal verifier across hundreds of engineering formats—turning physics into verifiable rewards for Physical AI."
ogAlt: "Introducing ModelScript — unlocking Physical AI across hundreds of engineering formats"
social:
  twitter: >-
    ModelScript is live: a web-native compiler, DAE solver, and formal verifier across hundreds of engineering formats—turning physics into verifiable RLVR rewards for Physical AI. Try the Robot Arm & Syria 400 kV Grid live in browser.
  linkedin: |
    Software AI exploded once RLVR—Reinforcement Learning with Verifiable Rewards—paired models with fast compilers and unit tests. Physical AI hasn't had that compiler: engineering models live across hundreds of fragmented formats (.mo, .sysml, .raw, .urdf, .step, .kicad_pcb, .c) trapped behind desktop GUIs, per-seat licenses, and slow C-codegen pipelines.

    Today we're launching ModelScript in public preview: a clean-room, web-native polyglot compiler, DAE solver, and formal verifier spanning hundreds of engineering formats in WebAssembly, CLI, and Python/RLVR workers.

    In this launch post, you can run our landing-page demos live and explore interactive proofs:
    • A 3-DOF Modelica robot arm (`RoboticArmMultiBody.mo`) with live 3D kinematics
    • Syria's 400/230 kV reconstruction grid (`SyriaGrid400kV.raw`) in native WASM PSS/E
    • Interactive Robot Arm Zonotope reachability proofs vs. interval wrapping explosion
    • Live 4-gate `@modelscript/rlvr-core` reward grading (8x–23x faster rollouts)

    Part 1 of a 3-part series—deep dives on GLR/Merkle/TGG/Nelson-Oppen and BLT/Tearing/Abstract Interpretation follow next.
  hashtags: [PhysicalAI, RLVR, ModelScript, Modelica, SysMLv2, FormalVerification, WebAssembly]
---

::: info Executive Summary
Software AI exploded once RLVR—Reinforcement Learning with Verifiable Rewards—paired models with fast compilers and unit tests. Physical AI hasn't had that compiler: engineering models live across hundreds of fragmented formats (`.mo`, `.sysml`, `.raw`, `.urdf`, `.step`, `.kicad_pcb`, `.c`) trapped behind desktop GUIs, per-seat licenses, and slow C-codegen pipelines.

Today we're launching ModelScript in public preview: a clean-room, web-native polyglot compiler, DAE solver, and formal verifier spanning hundreds of engineering formats in WebAssembly, CLI, and Python/RLVR workers.

In this launch post, you can run our landing-page demos live and explore interactive proofs:

- A 3-DOF Modelica robot arm (`RoboticArmMultiBody.mo`) with live 3D kinematics
- Syria's 400/230 kV reconstruction grid (`SyriaGrid400kV.raw`) in native WASM PSS/E
- Interactive Robot Arm Zonotope reachability proofs vs. interval wrapping explosion
- Live 4-gate `@modelscript/rlvr-core` reward grading (`8×–23×` faster rollouts)

Part 1 of a 3-part series—deep dives on GLR/Merkle/TGG/Nelson-Oppen and BLT/Tearing/Abstract Interpretation follow next.
:::

## Physical AI needs a compiler, not another wrapper script

Software AI got fast feedback from `tsc`, `rustc`, and `pytest`. Every candidate patch returns a deterministic reward and an exact line-level failure.

Physical engineering has no equivalent loop. Mechanical dynamics live in Modelica or URDF; safety contracts live in SysML v2; tolerances live in STEP AP242; transmission grids live in PSS/E and PSCAD; embedded controllers live in C and Fortran. Most toolchains treat those **hundreds of formats** as opaque files behind desktop licenses and multi-second C-codegen builds.

**ModelScript compiles all of them inside one data-oriented WebAssembly runtime.** Every keystroke, CI gate, MCP tool call, and reinforcement-learning rollout shares one Concrete Syntax Tree, one differential-algebraic solver arena, and one formal proof engine—running directly in a browser tab, CLI, or air-gapped cluster.

---

## Try our two live landing-page models in your browser

Both editors below are the same workbenches embedded on our homepage. Nothing heavy loads until you click; then the WebAssembly compiler and language server boot directly in browser memory.

### 1. Three-axis MultiBody robot arm (`RoboticArmMultiBody.mo`)

Three Modelica Standard Library PID servo loops (`yawPid`, `shoulderPid`, `elbowPid`) drive rotational inertias (`yawJoint`, `shoulderJoint`, `elbowJoint`) while indexing three soda cans from a conveyor into a packing box.

<BlogLiveEditor
  lang="modelica"
  poster-light="/blog/assets/2026-12-04-introducing-modelscript/robot-arm-light.webp"
  poster-dark="/blog/assets/2026-12-04-introducing-modelscript/robot-arm-dark.webp"
  title="3-DOF Articulated Robot Arm (RoboticArmMultiBody.mo)"
  description="Modelica Standard Library MultiBody arm with three PID servo drives, conveyor indexing, and a live 3D pick-and-place scene—compiled and verified in WebAssembly."
  domain="Modelica · MultiBody"
  figure="Figure 1"
  caption="3-DOF pick-and-place robotic cell running locally in browser WebAssembly."
  hint="Click to boot the WASM compiler, switch between Code, Diagram, Simulate (tcpY), 3D WebGL, and Verify mode, or inject a fault and apply Fix with Agent."
/>

### 2. Syria 400/230 kV reconstruction grid (`SyriaGrid400kV.raw`)

Critical infrastructure reconstruction cannot wait on five-figure per-seat simulation licenses. This workspace pairs a synthetic 28-bus 50 Hz transmission backbone (`SyriaGrid400kV.raw` + `.dyr`) with `SyriaReconstructionStudy.sysml` contracts, `SyriaBadiaSolarIbr.pscx` EMT controls, and a live bound Markdown report (`ReconstructionReport.md`).

<BlogLiveEditor
  lang="psse"
  poster-light="/blog/assets/2026-12-04-introducing-modelscript/syria-grid-light.webp"
  poster-dark="/blog/assets/2026-12-04-introducing-modelscript/syria-grid-dark.webp"
  title="Syrian 400/230 kV Grid Study (SyriaGrid400kV.raw + .dyr)"
  description="Geographic single-line diagram of a synthetic 400/230 kV backbone with Jordan, Turkey, and Lebanon interconnections, SysML v2 contracts, and live bound reports in WASM."
  domain="PSS/E · Power Grid"
  figure="Figure 2"
  caption="Synthetic 400/230 kV transmission backbone solved and verified natively in WebAssembly."
  hint="Click to run power flow (converges in 3 iterations, 5.67 ms) and inspect bus voltages alongside the geographic single-line diagram."
/>

Against our projected OpenIPSL 3.1.0 Modelica translation, native WASM PSS/E passes **8 / 8** signals on the Plant SMIB test (`5.68%` max NRMSE) and **46 / 46** signals on the full 28-bus 3-phase fault (`13.94%` max NRMSE, Bus 101 `RMSE = 5.14e-3`) in **7–11 ms**.

<BlogSyriaGridParity />

---

## Proofs over point runs: interactive Robot Arm zonotopes

Point simulation only checks one nominal set of masses, inertias, and loads. For physical AI systems, we want a **set-based enclosure** proving safety across _every_ uncertain parameter at once.

Naive interval arithmetic ($[l_i, u_i]$) fails on coupled multi-joint dynamics because un-correlated boxes rotate and expand at every step (**wrapping explosion**). ModelScript's **Relational Zonotopes** propagate affine generators sharing noise symbols $\varepsilon_j \in [-1, 1]$ alongside **Octagon DBM** ($\pm x_i \pm x_j \le c_{ij}$) relational invariants:

$$Z = \left\langle c,\, G \right\rangle = \left\{\, c + \sum_{j=1}^{p} \varepsilon_j\, g_j \;\middle|\; \varepsilon_j \in [-1, 1] \,\right\}, \qquad A Z \oplus U = \left\langle A c + c_U,\; [\,A G,\; G_U\,] \right\rangle$$

Drag the sliders below—computed directly from `RoboticArmMultiBody.mo` dynamics using `@modelscript/runtime`'s `Zonotope`, `OctagonDBM`, and `Interval` engines—to see naive intervals trigger a false alarm (`-1.295 m` @ `t = 0.36 s`) at $\pm 10\%$ uncertainty while the relational zonotope proves clearance (`0.294 m` above the `0.25 m` conveyor floor in `4.02 ms`):

<BlogRobotZonotope />

---

## Turning physics into RLVR rewards across hundreds of formats

When an AI policy generates engineering code, reward quality determines whether it learns real physics or exploits loose checks. In `@modelscript/rlvr-core` (`RlvrEnvironment`, `evaluateRubricVerdict`, and the Python SDK `modelscript-rlvr` for `veRL` / `TRL` / `GRPO`), every candidate edit is compiled inside a sandbox that hides perturbed corners and obstacles until `submit()`:

<BlogRlvrRollout />

Notice how **Candidate C** tricks a naive trajectory grader—passing nominal `tcpY`—until **Gate 4 (`gdt_zonotope`)** exposes a collision under $\pm 10\%$ inertia uncertainty, and **Candidate B** is caught at **Gate 2** before simulation even runs. Running this multi-gate pipeline in WASM without C codegen or GCC gives **8.2×–22.9× faster end-to-end flatten + simulate rollouts** (`28.1 ms` at $N=100$, `342.3 ms` at $N=5{,}000$) cleanly via CLI, headless HTTP/UDS server (`msx rlvr-serve`), or **{{metrics.mcpTools}} MCP tools**:

```bash
# Start headless HTTP/UDS RLVR grading daemon for Python GRPO / veRL / TRL workers
msx rlvr-serve --port 8765 --workers 8

# Gate a candidate Modelica/SPICE/CAD/PowerGrid submission with hidden corners
msx rlvr verify packages/examples/rlvr-active-filter --write-lock
```

See the [RLVR & Engineering SLM guide](/guide/rlvr-and-slm) for the full `@modelscript/rlvr-core`, Python `RolloutPool`, and WebGPU batched (`vmap`) API.

---

## Performance & compatibility snapshot

In headless Chromium against the live homepage workbenches, keystroke lints stay interactive at **`148 ms`** on the 38-component Robot Arm and **`0.1 ms`** on the Syria 28-bus grid (warm no-edit grid re-runs hit the Salsa cache in **`15.8 ms`**; first robot-arm click downloads and caches the ~21 MB MSL bundle). In Node, incremental WASM GLR re-parses stay at **`0.16–0.19 ms`** up to $N = 5{,}000$ components (**97.4×** faster than fresh parses), and end-to-end `CoupledPDE` simulation runs up to **22.9× faster** than `OpenModelica`:

<BlogScalabilityChart />

Against **OpenModelica** (`v1.28.0-dev`), our Modelica compiler continues improving rapidly while keeping every gap transparent:

<BlogCompatibilityMatrix />

---

## Built for regulated teams & open source

Everything in the core compiler, solver, and RLVR runtime is open source (`AGPL-3.0-or-later`). For utility, aerospace, automotive, and medical-device teams whose models cannot touch external clouds, the **ModelScript Enterprise Appliance** ships offline Docker/Kubernetes images with Ed25519 air-gapped licenses, NERC CIP / NIST OSCAL / FDA 21 CFR Part 11 evidence packs, and 100k-case Slurm sweeps.

### Up next in this series

1. **Part 2 (Architecture):** _Why We Ditched Tree-sitter and Passive PLM Databases_ — WASM GLR + `@modelscript/dsl`, 64-bit Merkle CSTs, Triple Graph Grammars, and Nelson-Oppen verification on the Surgical Robot Harmonic Drive & Syria Grid.
2. **Part 3 (Compiler & Formal Proofs):** _Inside ModelScript’s Compiler_ — Hierarchical flattening, Pantelides index-3 reduction, interactive BLT & tearing matrices, sparse LU, autodiff, and Octagon abstract interpretation across Modelica `algorithm` blocks and embedded C.

## Get started

- **Try live:** Open the [Robot Arm](#_1-three-axis-multibody-robot-arm-roboticarmmultibody-mo) or [Syria 400 kV Grid](#_2-syria-400-230-kv-reconstruction-grid-syriagrid400kv-raw) editor above, or launch [ModelScript Studio](https://modelscript.net/studio)
- **Train with RLVR:** Read [RLVR Environments & SLMs](/guide/rlvr-and-slm), [AI Agents & MCP](/guide/ai-agents), and [Getting Started](/guide/getting-started)
- **Enterprise evaluation:** Start a [30-day pilot](/pricing) or email [sales@modelscript.org](mailto:sales@modelscript.org) · [RSS](/blog/rss.xml) · [Atom](/blog/atom.xml)

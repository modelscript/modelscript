---
title: "Introducing ModelScript: Author, Verify, and Simulate {{metrics.languages}} Engineering Languages in Your Browser"
slug: introducing-modelscript
date: 2026-12-04
author: omar
tags: [launch, modelica, sysml, psse, verification, wasm, enterprise]
featured: true
draft: false
description: "Author, verify, and simulate {{metrics.languages}} engineering languages in the browser—from Modelica robots to PSS/E grids—then scale to air-gapped enterprise clusters."
ogAlt: "Introducing ModelScript — author, verify, and simulate engineering models in the browser"
social:
  twitter: >-
    ModelScript is live: author, verify, and simulate {{metrics.languages}} engineering languages in your browser.
    Try a Modelica robot arm and a PSS/E model of Syria's 400 kV grid right in the launch post.
  linkedin: |
    In October I presented ModelScript at the American Modelica & FMI Conference at Georgia Tech. The energy around AI for digital engineering was remarkable, and so was the recurring question: how do we trust a model an AI wrote?

    Today ModelScript is in public preview. It's a web-native, polyglot compiler that parses, links, formally verifies, and simulates {{metrics.languages}} engineering languages, including Modelica, SysML v2, PSS/E, PSCAD, SPICE, KiCad, and STEP, entirely in WebAssembly.

    The launch post has two live editors you can open without installing anything:
    • A 3-DOF Modelica MultiBody robot arm with PID servo loops and a live 3D view
    • A PSS/E model of Syria's 400/230 kV backbone for post-war reconstruction studies

    It also covers Triple Graph Grammar sync between SysML v2 and Modelica, set-based reachability proofs, reproducible parser, solver, and MSL/OpenModelica benchmarks from the current build, and the air-gapped Enterprise Appliance for regulated teams.
  hashtags: [ModelScript, Modelica, SysMLv2, PowerSystems, DigitalEngineering, WebAssembly]
---

In October I presented ModelScript at the [American Modelica & FMI Conference 2026](https://modelica.org/events/american2026/) at Georgia Tech. My paper, [_ModelScript: Rethinking the Digital Thread with a Web-Native, Polyglot Compiler for Modelica, SysML v2 & Beyond_](https://modelica.org/events/american2026/files/AmericanModelicaFMI2026_Proceedings_Part1_p1-152.pdf), argued that the digital thread breaks because engineering models are treated as opaque files, not as code a compiler can understand.

What stayed with me most was the hallway conversation. Almost everyone was excited about AI for digital engineering, and almost everyone asked a version of the same question: _how do we trust a model an AI wrote?_ My answer is that you check it the way you check software. You compile it, lint it, verify it against its requirements, and simulate it, every time it changes.

Today ModelScript is in public preview. It's a web-native, polyglot compiler that parses, links, and lints **{{metrics.languages}} engineering languages and formats** ({{metrics.tierBreakdown}}), with deep Alpha compilation, diagramming, verification, and simulation toolchains for Modelica, SysML v2, PSS/E, PSCAD, SPICE, KiCad, and STEP—in a browser tab, in CI, or inside an air-gapped enterprise network.

## Try it: a robot arm, live in this post

The editor below is the same workbench as our homepage. It shows a static thumbnail until you click. Then it boots the WebAssembly compiler and language server in your browser and opens a 3-DOF articulated robot arm built from the Modelica Standard Library: three PID servo loops (base yaw, shoulder, elbow) drive MultiBody revolute joints, while a conveyor indexes soda cans into a packing box.

<BlogLiveEditor
  lang="modelica"
  poster-light="/blog/assets/2026-12-04-introducing-modelscript/robot-arm-light.webp"
  poster-dark="/blog/assets/2026-12-04-introducing-modelscript/robot-arm-dark.webp"
  title="3-DOF Robotic Packing Cell — Modelica MultiBody + Live 3D"
  description="Modelica Standard Library MultiBody arm with three PID servo drives, conveyor indexing, and a live 3D pick-and-place scene. Compiled, verified, and simulated locally in WebAssembly."
  domain="Modelica · MultiBody · Controls"
  figure="Figure 1"
  hint="Open the Diagram tab to see the three PID servo loops, then switch to 3D. Try changing shoulderPid's gain from k = 28 to k = 8 and watch the live checks re-run as you type."
  caption="The landing-page workbench, embedded. Nothing loads until you click; after that, everything runs on your machine."
/>

A few things happen behind that click that are easy to miss:

- **The whole toolchain runs client-side.** A WebAssembly GLR parser, an incremental query engine, the linter, the flattener, and the solvers all execute in your tab. Your model isn't uploaded anywhere to be compiled.
- **You're authoring, not just viewing.** The diagram, the code, the 3D scene, and the inspector are views of one model. Edit any of them and the others follow.
- **Checks are tiered.** Syntax and lint checks run on every keystroke (the _Live_ number in the toolbar). The full Tier 1–3 verification, including structural analysis, runs on demand (the _Full_ number).

## A second domain: Syria's 400 kV grid

Modelica is where I started, but real systems cross domains and toolchains. So the second editor is something completely different: a PSS/E v35 power-flow case of the Syrian 400/230 kV transmission backbone, with cross-border ties to Jordan, Turkey, and Lebanon and a companion `.dyr` file of standard 50 Hz dynamic models (GENROU machines, ESST4B exciters, and TGOV1 governors).

After more than a decade of war, Syria's grid is being rebuilt, and planning that work means running the studies grid engineers run everywhere: power flow, contingencies, short-circuit, and stability. Those studies usually need expensive desktop licenses that many of the engineers and researchers who need them don't have. A browser tab is a much lower bar.

<BlogLiveEditor
  lang="psse"
  poster-light="/blog/assets/2026-12-04-introducing-modelscript/syria-grid-light.webp"
  poster-dark="/blog/assets/2026-12-04-introducing-modelscript/syria-grid-dark.webp"
  title="PSS/E v35 — Syrian 400/230 kV Backbone (Synthetic)"
  description="Geographic single-line diagram of a synthetic 400/230 kV case with Jordan, Turkey, and Lebanon interconnections and companion 50 Hz dynamic models. Parsed, linted, and verified in WebAssembly."
  domain="PSS/E · Transmission planning"
  figure="Figure 2"
  hint="Use Focus Bus to isolate Palmyra or Deir ez-Zor, open the companion SyriaGrid400kV.dyr tab to inspect the machine models, and click Cross-Verify (OpenIPSL) to overlay PSS/E and OpenIPSL transients."
  caption="An approximate, synthetic case built from public substation coordinates, not operational data. It's for illustrating planning workflows."
/>

> [!NOTE]
> This case is synthetic. Bus locations come from public GeoJSON substation coordinates, and impedances and loading are engineering approximations. It's not operational data from any utility.

The same file runs headless, too. On my workstation, `msx psse solve SyriaGrid400kV.raw` converges a full Newton–Raphson AC power flow in **3 iterations** (**5.67 ms**, max mismatch **6.62 × 10⁻⁷ pu**), dispatching **3,390.2 MW** against **3,340.0 MW** of demand with **50.19 MW** of losses.

Clicking **Cross-Verify (OpenIPSL)** projects the native `.raw`/`.dyr` network automatically to **OpenIPSL 3.1.0** Modelica, compiles both through ModelScript's WASM DAE solver, and overlays every machine and bus signal (`stopTime = 2.0 s`) against a **15% per-signal NRMSE** pass gate. Both scopes pass every channel: **8/8** signals on the single-machine infinite-bus (SMIB) plant at Bus 101 (max NRMSE **5.7%**, `Vm_Bus101_pu` RMSE **0.00796 pu**) and **46/46** signals across the full 28-bus, 9-machine grid (max NRMSE **13.9%**, `Vm_Bus101_pu` RMSE **0.00514 pu**).

![Syrian 400/230 kV PSS/E vs OpenIPSL 3.1.0 transient parity overlay for Plant SMIB and Full 28-Bus Grid](/blog/assets/2026-12-04-introducing-modelscript/syria-grid-parity-plot.svg)

<details>
<summary>Raw PSS/E ↔ OpenIPSL 3.1.0 parity metrics</summary>

| PSS/E ↔ OpenIPSL Scope         | Signals Passed | Max NRMSE (≤15% Gate) | `Vm_Bus101_pu` RMSE (Max Err) | `Efd_Bus101_pu` RMSE | Native / OpenIPSL Time |
| :----------------------------- | -------------: | --------------------: | ----------------------------: | -------------------: | ---------------------: |
| Plant SMIB (Bus 101 generator) |          8 / 8 |                  5.7% |       0.00796 pu (0.04232 pu) |            0.3320 pu |          7 ms / 136 ms |
| Full 28-Bus Grid               |        46 / 46 |                 13.9% |       0.00514 pu (0.01793 pu) |            0.2593 pu |       11 ms / 9,854 ms |

</details>

The homepage also pairs this case with a PSCAD model of a 460 MVA solar-plus-grid-forming-storage plant in the Badia desert and a SysML v2 reconstruction study that states the grid-code requirements both must meet.

## One thread across languages: Triple Graph Grammars

Two models in two languages are still two silos unless something keeps them consistent. Most digital-thread tools do this with one-shot translation scripts, which regenerate the target and destroy any hand refinements. ModelScript keeps the source languages as they are and maintains live **correspondences** between them using [Triple Graph Grammars](/architecture/tgg) (TGGs).

Here is the drone example from my AMC paper. The SysML v2 side states the architecture and the safety requirement; the Modelica side holds the physics:

```sysml
part def Drone {
  attribute v_max : Speed = 4.0 [m/s];
  attribute mass  : Mass  = 45.0 [kg];
  attribute v_climb : Speed;
  assert constraint { v_climb <= v_max }
}
```

```modelica
model DroneSimulation
  parameter Speed v_max = SysML2.Drone.v_max;                    // 1-way read
  parameter Mass  m = 45.0 annotation(twin = "SysML2::Drone.mass",
                                      mode = "bidirectional");   // 2-way twin
  parameter Area  A = 0.60 annotation(twin = "CAD::drone.step#projectedArea");
  Speed v_climb; Force thrust, w;
equation
  der(v_climb) = (thrust - 0.49 * A * v_climb * abs(v_climb) + w) / m;
end DroneSimulation;
```

A TGG rule (`ModelicaSysmlParamTwin`) binds `m` to `Drone.mass` and checks that their units agree. Change the mass on either side and the other side updates. Rename the SysML attribute and the stale Modelica binding is flagged in the editor. The frontal area `A` comes straight from the STEP geometry. Because these correspondences are hyperedges in one shared index, adding a language adds one projection, not a bridge to every other language.

## Proofs, not just plots

A simulation shows you one trajectory. A requirement like `v_climb <= v_max` is a statement about _every_ trajectory. ModelScript's [theory coordinator](/architecture/theory-coordinator) lets domain solvers cooperate in the Nelson–Oppen style: the CAD theory supplies `A = 0.60 m²`, a reachability engine bounds the Modelica dynamics, and the requirement theory checks the result against SysML.

To benchmark the verification side separately on the current runtime, I measured five set-based invariant and reachability engines in Node/WASM—spanning static relational invariants, certified uncertain-DAE flowpipes, nonlinear Taylor-model enclosures, and a `1.2 kg` quadrotor climb benchmark (`v_limit = 12.0 m/s`, `±0.5 N` wind gusts):

| Reachability / Invariant Engine            | Benchmark Case                       | Verdict / Outcome          | Median Time | Note                                                                         |
| :----------------------------------------- | :----------------------------------- | :------------------------- | ----------: | :--------------------------------------------------------------------------- |
| Octagon DBM Closure (8 vars)               | Static relational invariants         | Certified bounds           |     1.01 ms | Exact `±xᵢ ± xⱼ ≤ c` closure                                                 |
| Zonotope-DAE Flowpipe (`runEnsembleArena`) | Uncertain ODE (`k ∈ [1.8, 2.2]`)     | `proven` (`zonotope-dae`)  |     1.49 ms | `x(t) ≤ 1.05` proven in single certified pass                                |
| Taylor Model Flowpipe (`order = 4`)        | Van der Pol (25 Picard steps)        | Certified (`t = 0.50 s`)   |    55.13 ms | Schauder-checked polynomial remainder                                        |
| Conservative Linearization (Althoff 2008)  | Nonlinear damped pendulum (20 steps) | `unknown` (`0` violations) |     0.74 ms | 0 violations across 20 tubes; float-precision envelope (not outward-rounded) |
| Linearized Drone Zonotope vs Interval      | `1.2 kg` quadrotor climb (251 steps) | `unknown` (`not-rigorous`) |     0.70 ms | Zonotope peaks at 11.42 m/s vs Interval breach at `t = 3.42 s` (83.59 m/s)   |

![Quadrotor climb reachability envelope comparing relational Zonotope bounds with naive Interval wrapping explosion](/blog/assets/2026-12-04-introducing-modelscript/drone-reachability-plot.svg)

Two details in that table are worth noting honestly. First, the quadrotor chart shows why interval arithmetic alone fails on coupled dynamics: naive interval bounds suffer wrapping explosion and report a spurious breach (`83.59 m/s` at `t = 3.42 s`), while relational zonotopes stay bounded (`11.42 m/s`, `0` violations). Second, the fast linearized drone and pendulum passes report `unknown` because their envelopes use floating-point arithmetic without outward rounding, so formal soundness proofs route through the certified `zonotope-dae`, Taylor-model, or Octagon DBM engines. Beyond reachability, the same pipeline runs CDCL(T) SMT for contracts, IC3/PDR for invariants, and STL falsification to hunt for counterexamples. Results come out as SARIF, so they show up in GitHub code scanning like any other failing check. See [CHC verification](/algorithms/verification-chc) and [abstract interpretation](/algorithms/abstract-interpretation) for the details.

## Performance and scalability

Interactive editing requires sub-frame parsing, incremental semantic invalidation, and predictable cold simulation. I measured the WASM compiler core in Node.js `v24.22.1` against `OpenModelica 1.27.2` on an `Intel Core Ultra 9 285H` (16 cores, 31 GB RAM, Linux 6.12), alongside the full embedded workbench in headless Chromium 153. You can reproduce the full Node + `omc` suite with `pnpm --filter @modelscript/docs run blog:bench`.

**1. WASM GLR parsing & incremental re-parse (Node.js WASM runtime).** On Modelica models scaled from `N = 10` to `N = 5,000` components, fresh WASM GLR parses grow from `0.06 ms` to `18.51 ms`, while single-edit incremental re-parses stay **under 0.2 ms** across the entire curve—reaching `0.19 ms` at `N = 5,000` (**97.4×** faster than fresh parsing). Across a **200-keystroke burst at `N = 2,000`**, median re-parse latency is **0.16 ms** (`0.16 ms` average) with bit-for-bit CST parity against fresh parsing:

![Modelica WASM GLR parser fresh vs incremental re-parse scalability](/blog/assets/2026-12-04-introducing-modelscript/parser-scalability.svg)

<details>
<summary>Raw GLR parser scaling numbers (median of 5 runs after JIT warm-up)</summary>

| Components (`N`) | Fresh GLR | Incremental GLR | Speedup |
| ---------------: | --------: | --------------: | ------: |
|               10 |   0.06 ms |         0.05 ms |    1.2× |
|              100 |   0.41 ms |         0.04 ms |   10.3× |
|              500 |   2.19 ms |         0.07 ms |   31.3× |
|            1,000 |   4.18 ms |         0.10 ms |   41.8× |
|            2,000 |   7.29 ms |         0.11 ms |   66.3× |
|            5,000 |  18.51 ms |         0.19 ms |   97.4× |

</details>

**2. Incremental flattening & end-to-end simulation vs OpenModelica 1.27.2 (Node.js vs `omc`).** While incremental GLR parsing runs synchronously in `< 0.2 ms` on every keystroke, Salsa flattening runs asynchronously in the background Web Worker. On `HeatConduction1D` (`N = 10` to `5,000` components), localized edits (equation edits, parameter updates, structural additions) stay **3.1× faster** than cold flattening at `N = 5,000` (`392.8–401.1 ms` vs `1,233.8 ms`), while `omc`'s native C++ frontend remains faster on cold flattens at `N ≥ 500` (`532.3 ms` vs `1,233.8 ms` at `N = 5,000`). Once you include C code generation and compilation in an end-to-end `CoupledPDE` **flatten + simulate** workflow (`N = 100` to `10,000`), ModelScript's arena pipeline finishes **8.2× to 22.9× faster** than `omc` (`28.1 ms` vs `493.9 ms` at `N = 100`, `342.3 ms` vs `7,837.6 ms` at `N = 5,000`, and `1,551.1 ms` vs `12,756.7 ms` at `N = 10,000`):

![Incremental flattener and end-to-end simulation scalability compared to OpenModelica 1.27.2](/blog/assets/2026-12-04-introducing-modelscript/flattener-sim-scalability.svg)

<details>
<summary>Raw flattener (HeatConduction1D) and end-to-end simulation (CoupledPDE) numbers</summary>

| `HeatConduction1D` (`N`) | MS Cold Flatten | MS Eq Edit | MS Param Edit | MS Struct Edit | `omc` Cold Flatten |
| -----------------------: | --------------: | ---------: | ------------: | -------------: | -----------------: |
|                       10 |         7.40 ms |    2.14 ms |       1.44 ms |        2.09 ms |            69.5 ms |
|                      100 |        29.85 ms |   15.90 ms |       9.70 ms |        7.94 ms |            92.3 ms |
|                      500 |       159.36 ms |   41.84 ms |      40.65 ms |       41.49 ms |           103.9 ms |
|                    1,000 |       256.46 ms |   80.06 ms |      77.41 ms |       78.08 ms |           169.0 ms |
|                    5,000 |     1,233.83 ms |  392.79 ms |     392.86 ms |      401.14 ms |           532.3 ms |

| `CoupledPDE` (`N`) | MS Flatten |  MS Sim |   MS Total | `omc` Flatten+Compile+Sim | End-to-End Speedup |
| -----------------: | ---------: | ------: | ---------: | ------------------------: | -----------------: |
|                100 |     9.0 ms | 19.1 ms |    28.1 ms |                  493.9 ms |              17.6× |
|              1,000 |    61.9 ms | 11.1 ms |    73.0 ms |                1,399.9 ms |              19.2× |
|              5,000 |   290.4 ms | 51.9 ms |   342.3 ms |                7,837.6 ms |              22.9× |
|             10,000 | 1,452.3 ms | 98.8 ms | 1,551.1 ms |               12,756.7 ms |               8.2× |

</details>

**3. End-to-end workbench in headless Chromium 153.** I loaded each demo in the same workbench embedded above and read the verifier's own timings (median of three fresh page loads, or of five warm re-runs):

| Workbench timing                        | Robot arm (Modelica) | Syria grid (PSS/E) |
| :-------------------------------------- | -------------------: | -----------------: |
| Live checks (syntax and lint, per edit) |               148 ms |             0.1 ms |
| First full verification (Tier 1–3)      |               1.72 s |             3.88 s |
| Warm full re-verification, no edits     |               1.07 s |            15.8 ms |

_Intel Core Ultra 9 285H, Chromium 153 headless with software rendering, local production build, with other dev servers running on the same machine. For the robot arm, "first" includes booting the WebAssembly worker; the grid was measured after switching from the arm, so its worker was already running._

Two things stand out. The live tier stays interactive even on a 38-component MultiBody model, which keeps typing responsive. On warm no-edit re-runs, the grid drops from `3.88 s` to `15.8 ms` because its power-flow and validation queries hit the Salsa cache directly, whereas the robot arm (`1.07 s`) re-executes the Tier 3 MultiBody DAE simulation pass on each full-verification trigger. One honest caveat: the very first click also downloads the Modelica Standard Library (about 21 MB). On my setup that made the first robot-arm load take roughly 21.6 seconds end to end; after that, the library is cached in the browser.

The [WebGPU batched solver](/languages/modelica) pushes the same architecture further for Monte Carlo and reachability sweeps, running parameter ensembles in parallel on the GPU without leaving the page.

## AI proposes, the compiler checks

Back to the question from Georgia Tech. ModelScript ships an MCP server with **{{metrics.mcpTools}} tools**, so AI agents can parse, lint, simulate, and verify models through the same engine you just used, and read the real diagnostics, before they suggest a change. The agent doesn't have to be right about the physics; it has to pass the checks. [AI Agents & MCP Workflows](/guide/ai-agents) shows how to wire this into Claude Code, Cursor, GitHub Copilot, or your own agents, and [CI/CD & GitHub Actions](/guide/ci-cd) shows the same gates on pull requests.

## For regulated teams: the Enterprise Appliance

Everything above is open source under `AGPL-3.0-or-later`. Many of the teams who stopped by after my talk work at utilities, defense primes, automotive OEMs, and medical-device companies, and their models can't leave the building. For them we built the **ModelScript Enterprise Appliance**:

- **Runs fully offline.** Docker Compose or hardened Kubernetes manifests with zero network egress. Licenses are Ed25519-signed and verified offline, with no phone-home. Standard libraries and open PDKs ship as a SHA-256-verified offline bundle.
- **Gates every change.** Scoped CI tokens for internal GitLab or GitHub Enterprise runners, with SARIF, JUnit, and signed evidence packs that support NERC CIP, NIST OSCAL, and FDA 21 CFR Part 11 workflows.
- **Scales out.** Sharded parameter sweeps on Slurm or Kubernetes, up to 100,000 cases, with 17 domain templates including PSS/E N-1 contingency, PSCAD ride-through, SPICE PVT corners, and Modelica uncertainty quantification.

We run structured **30-day pilots** on your own models, either an air-gapped CI gate or a 10,000-case sweep. Details are on the [Enterprise](/enterprise) and [Pricing](/pricing) pages, or in the [air-gapped deployment guide](/guide/air-gapped-appliance).

## Where things stand

This is a public preview, and I'd rather you hear the limits from me. Language support spans {{metrics.tierBreakdown}} packages, and the maturity tier of each one is documented on its [language overview](/languages/overview). For Modelica, running the current compiler directly against `OpenModelica 1.27.2` shows strong progress alongside clear gaps:

- **OpenModelica Flattening Test Suite (`2,749` tests):** passes **85.2%** (`2,220 / 2,607`) of runnable tests (**80.8%** overall, `387` failing, `142` skipped/pending).
- **MSL 4.0.0 Flattening (`649` indexed examples):** `0` ModelScript crashes across all `649` models, with **43.5%** (`268 / 616` comparable) exact full-DAE matches (**41.3%** overall, `342` structural/printing diffs, `6` timeouts).
- **MSL 4.0.0 Simulation (`tol = 10⁻³` full-trajectory gate, `30 s` timeout):** **24.8%** (`141 / 568` comparable) pass the strict all-variable full-trajectory parity check (**21.7%** overall). Of the remainder, `290` simulated end-to-end with numerical/event diffs, `135` hit the `30 s` per-model timeout, only **`2`** raised runtime errors (down from `38`), `72` failed in OpenModelica itself, and `9` non-simulatable utility/bus classes had `0` non-`time` output variables. On matched nonlinear models like `Modelica.Mechanics.Rotational.Examples.First` below, trajectories align to `5.19 × 10⁻⁴` max relative error (`2.69 × 10⁻³` RMSE across 48 matched variables in `199 ms` vs `1,201 ms` for `omc`).

![Modelica Standard Library simulation parity overlay for Modelica.Mechanics.Rotational.Examples.First vs OpenModelica 1.27.2](/blog/assets/2026-12-04-introducing-modelscript/msl-sim-parity-plot.svg)

![Modelica compatibility against OpenModelica 1.27.2 flattening suite and Modelica Standard Library 4.0.0](/blog/assets/2026-12-04-introducing-modelscript/compatibility-benchmarks.svg)

<details>
<summary>Raw OpenModelica 1.27.2 & MSL 4.0.0 compatibility breakdown</summary>

| Compatibility Benchmark (`OpenModelica 1.27.2`)         | Passed / Matched |                          Basis / Denom | Overall % | Runnable / Comparable % | Breakdown                                                                      |
| :------------------------------------------------------ | ---------------: | -------------------------------------: | --------: | ----------------------: | :----------------------------------------------------------------------------- |
| OpenModelica Flattening Suite (`ctrf-testsuite-report`) |            2,220 |           2,749 total (2,607 runnable) | **80.8%** |               **85.2%** | 387 fail · 142 skipped/pending (`199.2 s`)                                     |
| MSL 4.0.0 Flattening Parity (`--stage=flatten`)         |              268 |            649 indexed (616 OMC-valid) | **41.3%** |               **43.5%** | 342 diffs · 0 MS errors · 33 OMC errors · 6 timeouts (`332.2 s`)               |
| MSL 4.0.0 Simulation Parity (`--stage=simulate`, 30 s)  |              141 | 649 indexed (568 OMC-valid, 9 skipped) | **21.7%** |               **24.8%** | 290 diffs · 2 MS errors · 72 OMC errors · 9 skipped · 135 timeouts (`868.2 s`) |

</details>

Closing those `342` DAE flattening diffs and `135` simulation timeouts—especially discrete events and large sparse linear systems in MSL—is the top item on the roadmap, along with FMI 3.0 clocked execution and native `msx` binaries.

If you were at AMC and we talked, thank you. Your questions shaped this release. If you weren't, the fastest way in is to click one of the editors above. After that:

- **Explore:** open [ModelScript Studio](https://modelscript.net/studio), follow the [Getting Started tutorial](/guide/getting-started), or read the [paper](https://modelica.org/events/american2026/files/AmericanModelicaFMI2026_Proceedings_Part1_p1-152.pdf).
- **Evaluate for your team:** start a [30-day Enterprise pilot](/pricing) or email [sales@modelscript.org](mailto:sales@modelscript.org).
- **Follow along:** subscribe via [RSS](/blog/rss.xml) or [Atom](/blog/atom.xml).

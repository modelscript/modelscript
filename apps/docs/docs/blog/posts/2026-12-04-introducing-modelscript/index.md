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

    It also covers Triple Graph Grammar sync between SysML v2 and Modelica, set-based reachability proofs, the benchmarks from my AMC 2026 paper, and the air-gapped Enterprise Appliance for regulated teams.
  hashtags: [ModelScript, Modelica, SysMLv2, PowerSystems, DigitalEngineering, WebAssembly]
---

In October I presented ModelScript at the [American Modelica & FMI Conference 2026](https://modelica.org/events/american2026/) at Georgia Tech. My paper, [_ModelScript: Rethinking the Digital Thread with a Web-Native, Polyglot Compiler for Modelica, SysML v2 & Beyond_](https://modelica.org/events/american2026/files/AmericanModelicaFMI2026_Proceedings_Part1_p1-152.pdf), argued that the digital thread breaks because engineering models are treated as opaque files, not as code a compiler can understand.

What stayed with me most was the hallway conversation. Almost everyone was excited about AI for digital engineering, and almost everyone asked a version of the same question: _how do we trust a model an AI wrote?_ My answer is that you check it the way you check software. You compile it, lint it, verify it against its requirements, and simulate it, every time it changes.

Today ModelScript is in public preview. It's a web-native, polyglot compiler that does exactly that for **{{metrics.languages}} engineering languages and formats**, in a browser tab, in CI, or inside an air-gapped enterprise network.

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
  hint="Use Focus Bus to isolate Palmyra or Deir ez-Zor, then open the companion SyriaGrid400kV.dyr tab to see the machine models attached to each generator bus."
  caption="An approximate, synthetic case built from public substation coordinates, not operational data. It's for illustrating planning workflows."
/>

> [!NOTE]
> This case is synthetic. Bus locations come from public GeoJSON substation coordinates, and impedances and loading are engineering approximations. It's not operational data from any utility.

The same file runs headless, too. On my workstation, `msx psse solve SyriaGrid400kV.raw` converges a full Newton–Raphson AC power flow in **3 iterations** (max mismatch 6.6 × 10⁻⁷ pu), dispatching 3,390 MW against 3,340 MW of demand with 50.2 MW of losses. The homepage also pairs this case with a PSCAD model of a 460 MVA solar-plus-grid-forming-storage plant in the Badia desert and a SysML v2 reconstruction study that states the grid-code requirements both must meet.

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

For the drone, with initial altitude and climb-rate uncertainty and a ±18 N wind gust, the paper compares several set-based methods running in WebAssembly:

| Method              | Result        | Peak climb rate | Time    |
| :------------------ | :------------ | :-------------- | :------ |
| Zonotopes           | ✓ Proven safe | 3.90 m/s        | 1.89 ms |
| Octagon DBM         | ✓ Proven safe | 3.92 m/s        | 0.19 ms |
| Taylor models (k=4) | ✓ Proven safe | 3.95 m/s        | 16.3 ms |
| Affine forms        | ✓ Proven safe | 3.97 m/s        | 4.66 ms |
| Intervals           | ✗ False alarm | diverges        | 0.21 ms |

_Best of 3 runs after one warm-up; 350 steps, Δt = 20 ms. From the AMC 2026 paper._

The interval row matters as much as the others. Naive bounds explode and report a breach that can't happen, which is why the coordinator uses tighter abstractions. Beyond reachability, the same pipeline runs CDCL(T) SMT for contracts, IC3/PDR for invariants, and STL falsification to hunt for counterexamples. Results come out as SARIF, so they show up in GitHub code scanning like any other failing check. See [CHC verification](/algorithms/verification-chc) and [abstract interpretation](/algorithms/abstract-interpretation) for the details.

## How fast is "in the browser"?

Speed is what makes this usable while you type, so I measured it.

**Live editing, from the paper.** On a 1D heat-conduction model scaled from N = 10 to 5,000 components, ModelScript's incremental pipeline re-flattens after a localized edit (a parameter rename, an equation change, a new structural loop) in **2–4 ms at N ≤ 100**, inside a 16 ms frame budget, and in **80–122 ms at N = 5,000**. A cold OpenModelica flatten of the same model takes 138 ms at N = 10 and 1.09 s at N = 5,000. To be fair: at N = 5,000 a _cold_ ModelScript flatten (2.0 s) is still slower than OpenModelica's, and that's on the roadmap. The point of the incremental design is that you rarely pay the cold cost.

**The two demos above, measured for this post.** I loaded each demo in the same workbench you see above, in headless Chromium, and read the verifier's own timings. Each number is the median of three fresh page loads, or of five warm re-runs:

| Workbench timing                        | Robot arm (Modelica) | Syria grid (PSS/E) |
| :-------------------------------------- | -------------------: | -----------------: |
| Live checks (syntax and lint, per edit) |               148 ms |             < 1 ms |
| First full verification (Tier 1–3)      |               1.72 s |             3.88 s |
| Warm full re-verification, no edits     |               1.07 s |              15 ms |

_Intel Core Ultra 9 285H, Chromium 153 headless with software rendering, local production build, with other dev servers running on the same machine. For the robot arm, "first" includes booting the WebAssembly worker; the grid was measured after switching from the arm, so its worker was already running._

Two things stand out. The live tier stays interactive even on a 38-component MultiBody model, which is what makes typing feel immediate. And the grid's warm re-run drops from 3.9 s to 15 ms because the incremental query engine reuses every cached result when nothing has changed. One honest caveat: the very first click also downloads the Modelica Standard Library (about 21 MB). On my setup that made the first robot-arm load take roughly 20 seconds end to end. After that, the library is cached in the browser.

The [WebGPU batched solver](/languages/modelica) pushes the same idea further for Monte Carlo and reachability sweeps, running many parameter variants in parallel on the GPU without leaving the page.

## AI proposes, the compiler checks

Back to the question from Georgia Tech. ModelScript ships an MCP server with **{{metrics.mcpTools}} tools**, so AI agents can parse, lint, simulate, and verify models through the same engine you just used, and read the real diagnostics, before they suggest a change. The agent doesn't have to be right about the physics; it has to pass the checks. [AI Agents & MCP Workflows](/guide/ai-agents) shows how to wire this into Claude Code, Cursor, GitHub Copilot, or your own agents, and [CI/CD & GitHub Actions](/guide/ci-cd) shows the same gates on pull requests.

## For regulated teams: the Enterprise Appliance

Everything above is open source under `AGPL-3.0-or-later`. Many of the teams who stopped by after my talk work at utilities, defense primes, automotive OEMs, and medical-device companies, and their models can't leave the building. For them we built the **ModelScript Enterprise Appliance**:

- **Runs fully offline.** Docker Compose or hardened Kubernetes manifests with zero network egress. Licenses are Ed25519-signed and verified offline, with no phone-home. Standard libraries and open PDKs ship as a SHA-256-verified offline bundle.
- **Gates every change.** Scoped CI tokens for internal GitLab or GitHub Enterprise runners, with SARIF, JUnit, and signed evidence packs that support NERC CIP, NIST OSCAL, and FDA 21 CFR Part 11 workflows.
- **Scales out.** Sharded parameter sweeps on Slurm or Kubernetes, up to 100,000 cases, with 17 domain templates including PSS/E N-1 contingency, PSCAD ride-through, SPICE PVT corners, and Modelica uncertainty quantification.

We run structured **30-day pilots** on your own models, either an air-gapped CI gate or a 10,000-case sweep. Details are on the [Enterprise](/enterprise) and [Pricing](/pricing) pages, or in the [air-gapped deployment guide](/guide/air-gapped-appliance).

## Where things stand

This is a public preview, and I'd rather you hear the limits from me. Language support spans {{metrics.tierBreakdown}} packages, and the maturity tier of each one is on its [language page](/languages/overview). For Modelica, the paper reports **65.3%** conformance on the OpenModelica flattening test suite (1,795 of 2,749 tests) and **67.3% DAE / 65.8% simulation parity** on the 790 Modelica Standard Library examples. Closing that gap is the top item on the roadmap, along with FMI 3.0 clocked execution and native `msx` binaries.

If you were at AMC and we talked, thank you. Your questions shaped this release. If you weren't, the fastest way in is to click one of the editors above. After that:

- **Explore:** open [ModelScript Studio](https://modelscript.net/studio), follow the [Getting Started tutorial](/guide/getting-started), or read the [paper](https://modelica.org/events/american2026/files/AmericanModelicaFMI2026_Proceedings_Part1_p1-152.pdf).
- **Evaluate for your team:** start a [30-day Enterprise pilot](/pricing) or email [sales@modelscript.org](mailto:sales@modelscript.org).
- **Follow along:** subscribe via [RSS](/blog/rss.xml) or [Atom](/blog/atom.xml).

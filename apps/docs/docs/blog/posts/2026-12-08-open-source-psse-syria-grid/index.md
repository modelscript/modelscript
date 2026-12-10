---
title: "Simulating Syria's Post-War Power Grid Reconstruction in the Browser: ModelScript PSS/E-Compat & OpenIPSL"
slug: open-source-psse-syria-grid
date: 2026-12-08
author: omar
tags: [psse-compat, openipsl, power-systems, modelica, wasm]
featured: false
draft: false
aiDisclosure: [Carbon, Neon]
coverImage: /blog/assets/2026-12-08-open-source-psse-syria-grid/cover.jpg
description: "Clean-room ModelScript PSS/E-compat v35 simulation, OpenIPSL 3.1.0 equilibrium seeding, and sparse DAE execution in WebAssembly—explored on a synthetic Syria 400/230 kV reconstruction grid."
ogAlt: "Syria's 400/230 kV Post-War Power Grid in ModelScript's browser-based PSS/E-compatible workbench alongside OpenIPSL 3.1.0 and OpenModelica cross-verification"
social:
  twitter: >-
    Bismillah. Praise be to Allah on the 2nd anniversary of the liberation of Damascus (Dec 8). Run a synthetic 28-bus Syrian 400/230 kV reconstruction grid in your browser via ModelScript PSS/E-compat + OpenIPSL 3.1.0—no costly desktop license.
  linkedin: |
    In the name of Allah, the Compassionate, the Merciful. Praise be to Allah—today, December 8, marks the second anniversary of the liberation of Damascus. Studying Syria's post-war power grid reconstruction shouldn't depend on costly Windows-only licenses and opaque binary files. When local utility engineers, university students, and diaspora specialists collaborate on grid recovery, everyone needs an open environment to inspect topology, screen N-1 contingencies, and verify transient stability.

    In this post, I use an open synthetic 50 Hz model of Syria's 400/230 kV transmission backbone to show how I built ModelScript's clean-room PSS/E-compatible engine and accelerated OpenIPSL 3.1.0 execution in WebAssembly:

    - ModelScript PSS/E-compat v30–v35 parsing, electrical linting, sparse Ybus Newton-Raphson & HELM power flow, IEC 60909 fault duty (c<sub>max</sub> = 1.10), N-1 screening, and 50 Hz subtransient dynamics.
    - Translating .raw and .dyr decks into OpenIPSL 3.1.0 Modelica with exact t = 0 equilibrium seeding so acausal networks initialize flat without startup transients.
    - Bypassing dense O(k³) tearing on meshed grids, caching sparse LU factorizations across fault epochs, and eliminating gcc latency—achieving 0.00073 pu RMSE and roughly 2–3× faster end-to-end OpenIPSL execution than OpenModelica (by skipping the C compile step).
  hashtags: [ModelScript, PowerSystems, PSSECompat, OpenIPSL, Modelica, OpenSource, WebAssembly]
---

<script setup>
import { useWorkbenchUrls } from "../../../.vitepress/theme/util/network";
import syriaRaw from "./files/SyriaGrid400kV.raw?raw";
import syriaDyr from "./files/SyriaGrid400kV.dyr?raw";
import pssePipelineSpec from "./files/psse-pipeline-diagram.json";
import faultEpochsSpec from "./files/fault-epochs-diagram.json";

const { studioUrl } = useWorkbenchUrls();
</script>

In the name of Allah, the Compassionate, the Merciful. Praise be to Allah—today, December 8, marks the second anniversary of the liberation of Damascus. Two years on, as Syrians work to rebuild homes, hospitals, universities, and vital infrastructure after years of devastation, few engineering challenges sit closer to daily life than restoring a reliable national power grid.

When engineers study post-war electrical grid reconstruction—in Syria or any region recovering from damaged substations, fragmented islands, and chronic blackouts—the shortage is rarely talent. Local utility engineers, university students in Damascus and Aleppo, humanitarian infrastructure teams, and diaspora specialists all want to answer the same concrete questions: how to reinforce weak radial corridors, where reactive compensation prevents voltage collapse, how cross-border ties damp rotor swings, and which $N-1$ outages threaten cascading trips.

What blocks open collaboration is the software stack. Bulk transmission planning has spent decades locked inside proprietary, Windows-only PSS/E desktop licenses that are widely reported to cost tens of thousands of dollars per seat once dynamic stability and scripting modules are included. Meanwhile, open-source power-flow libraries often stop at steady-state load flow, while equation-based Modelica power-system libraries pay steep flattening and C-compilation penalties that slow interactive iteration.

I built ModelScript's clean-room **PSS/E-compatible** engine—together with direct projection and cross-verification against **OpenIPSL 3.1.0**—so transmission decks can be edited, linted, solved, and dynamically verified right inside a browser tab, in CI, or offline. To ground this work in a realistic regional topology, I centered it on a synthetic 50 Hz model of Syria's 400/230 kV transmission backbone and its cross-border interconnections with Jordan, Turkey, and Lebanon.

> [!NOTE]
> **Model Transparency:** `SyriaGrid400kV.raw` and `SyriaGrid400kV.dyr` are **approximate synthetic 50 Hz models built from public GeoJSON substation coordinates**—they are _not_ operational utility data. They serve as an open benchmark capturing realistic transmission distances, voltage tiers, tie-lines, and IEEE machine controls.

---

## Try It Live: Syria's 400/230 kV Transmission Backbone

Both `SyriaGrid400kV.raw` and `SyriaGrid400kV.dyr` live directly inside this post and run locally in WebAssembly when you activate the workbench below. The synthetic deck spans 28 buses across 4 control areas (Syria, Jordan NEPCO, Turkey TEİAŞ, and Lebanon EDL), 9 synchronous generators with round-rotor GENROU machines, ESST4B static exciters, and TGOV1 governors, 28 loads totaling 3,340 MW, 41 AC transmission circuits, six 400/230 kV autotransformers (parallel banks at Damascus and Hama, single units at Aleppo and Deir ez-Zor), switched shunt compensation at Palmyra, and geographic coordinates for all 24 substations.

<BlogLiveEditor
  lang="psse"
  :files="[
    { filename: 'SyriaGrid400kV.raw', code: syriaRaw },
    { filename: 'SyriaGrid400kV.dyr', code: syriaDyr },
  ]"
  poster-light="/blog/assets/2026-12-08-open-source-psse-syria-grid/syria-grid-light.webp"
  poster-dark="/blog/assets/2026-12-08-open-source-psse-syria-grid/syria-grid-dark.webp"
  title="Syria Post-War 400/230 kV Reconstruction Grid (SyriaGrid400kV.raw + .dyr)"
  description="Synthetic 50 Hz 28-bus 400/230 kV transmission backbone with Jordan/Turkey/Lebanon tie-lines, substation coordinates, and IEEE dynamic machine controls."
  domain="ModelScript PSS/E-Compat v35 · Power Flow & Dynamics"
  figure="Figure 1"
  hint="Click to launch the workbench. Pan the transmission map in Diagram, edit records in Code (or use Inject fault) to watch live electrical lints fire, inspect solved bus/branch tables in Inspector, view fault voltages in Simulation, or click Cross-Verify (OpenIPSL) to generate and compare the OpenIPSL 3.1.0 Modelica model live."
  caption="The standalone ModelScript PSS/E-compat workbench running SyriaGrid400kV.raw and SyriaGrid400kV.dyr locally in browser WebAssembly."
/>

Running steady-state, short-circuit, $N-1$, and modal studies on this synthetic grid highlights three behaviors typical of stretched 50 Hz networks:

- **Northeastern 230 kV sag:** While the southern 400 kV hub at Deir Ali stays stiff (1.025 pu, 8,874 MVA / 12.8 kA fault strength) and pushes the 25.8 km Deir Ali–Damascus link to 89.7% of its 900 MVA rating, the long eastern 230 kV corridor past Thawra sags to 0.955 pu at Qamishli (−22.5° phase lag), where 3-phase fault strength drops nearly sevenfold to 1,269 MVA (3.2 kA).
- **Capacitive line charging & Ferranti rise at Palmyra:** The 144.5 km Homs–Palmyra and 191.2 km Palmyra–Deir ez-Zor 400 kV lines inject over 200 MVAr of capacitive charging. Disconnecting Palmyra's switched reactor bank raises steady-state voltage from 1.001 pu to 1.019 pu even under load.
- **$N-1$ security and damping:** Screening all 55 single-element contingencies produces zero voltage collapses—anchored by reinforced double-circuit 400 kV reconstruction ties to Jordan and Turkey—while flagging 17 limit excursions (worst voltage dip: 0.791 pu at Irbid 230 kV—which is fed radially through Daraa in this synthetic deck— alongside a 141.3% thermal overload on Homs–Adraa 400 kV when the Deir Ali–Damascus 400 kV link trips). Sparse Arnoldi modal analysis finds 36 stable modes but only a 1.23% minimum damping ratio—the nine fast static exciters (ESST4B, no power-system stabilizers) leave the electromechanical modes poorly damped, so ModelScript's linter raises a [`P6006`](/reference/linter-rules#psse-p6006) warning on this deck. That is a realistic finding for a synthetic grid without PSS tuning, and exactly the kind of issue the workbench is meant to surface.

---

## Inside ModelScript's Clean-Room PSS/E-Compat Engine

ModelScript's PSS/E-compat engine implements the complete chain from v30–v35 ingestion through static electrical linting, steady-state and bulk grid solvers, and time-domain transient dynamics:

<MsArchDiagram
  :spec="pssePipelineSpec"
  figure="Figure 2"
  caption="End-to-end ModelScript PSS/E-compat parsing, linting, steady-state, bulk study, clean-room RK4 dynamics, and OpenIPSL 3.1.0 cross-verification pipeline."
/>

- **WebAssembly Parsing & Compatibility:** A compiled WebAssembly GLR parser lowers v30–v35 `.raw` and `.dyr` decks directly into flat struct-of-arrays tables, alongside a binary `.sav` codec and a psspy-compatible scripting shim.
- **Pre-Flight Electrical Linting:** Before matrix assembly, static checks catch missing bus references, isolated islands, missing swing buses, NERC voltage violations, inverted generator $P/Q$ limits, zero-inertia machines, cross-voltage lines missing a transformer, and malformed dynamic parameter counts.
- **Sparse $\mathbf{Y}\_{\text{bus}}$ & Steady-State Solvers:** Lines, fixed/switched shunts, and transformers with complex off-nominal tap ratios $\bar{a} = a e^{j\phi}$ (asymmetric mutual admittances $-\frac{y_s}{\bar{a}^{\ast}}$ and $-\frac{y_s}{\bar{a}}$) are stamped into compressed sparse structures. Newton-Raphson with AMD ordering, Gilbert-Peierls sparse LU, and automatic PV-to-PQ reactive limiting converges in 3 iterations to a $6.6 \times 10^{-7}\text{ pu}$ mismatch. For stressed corridors, a Holomorphic Embedding Load Flow (HELM) solver analytically continues $V(s)$ and $W(s) = 1/V^{\ast}(s^{\ast})$ via Wynn's $\varepsilon$-algorithm to locate the operable high-voltage branch or flag voltage collapse.
- **Bulk Security, Fault Duty & Modal Solvers:** Built directly on the factorized sparse admittance and state matrices, the engine runs $N-1$/$N-2$ AC contingency screening, continuation power flow (CPF), IEC 60909 short-circuit breaker duty, and Sparse Arnoldi small-signal eigenanalysis.
- **Clean-Room Subtransient Time-Domain Dynamics:** Initializes 6th-order `GENROU` subtransient and transient fluxes from the solved AC power flow, couples calibrated 50 Hz exciter and governor controls (with full block-diagram lowering in DAE and OpenIPSL modes), pre-factors the pre-fault, fault-on, and post-fault admittance networks, and integrates a 2-second transient fault directly in browser WebAssembly.

---

## Projecting to OpenIPSL 3.1.0 (and Why Equilibrium Seeding Matters)

A clean-room dynamic solver is only as trustworthy as its cross-verification against an independent reference. ModelScript translates any solved `.raw` and `.dyr` deck directly into executable **OpenIPSL 3.1.0** (Modelica Standard Library 4.x)—either for the full 28-bus grid or an automatically reduced Single-Machine Infinite-Bus (SMIB) plant equivalent.

In a traditional sequential workflow, load flow converges first and an imperative initialization routine algebraically back-solves each machine's initial rotor angle $\delta_0$, internal fluxes, field voltage $E_{fd0}$, and mechanical power $P_{m0}$ from terminal phasor $V_t \angle \theta_t$ and power $P_g + jQ_g$.

In Modelica, **OpenIPSL is fully acausal and simultaneously coupled**. Every bus, generator, exciter, governor, line, and transformer contributes nonlinear differential and algebraic initial equations at $t = 0$. If terminal voltages, phase angles, or dispatches are omitted or slightly inconsistent across parallel units, the global initialization solver either diverges at $t = 0$ or launches into artificial pre-fault oscillations.

ModelScript guarantees a flat $t = 0$ equilibrium in four stages:

1. **Pre-solve the AC Base Case:** Solves AC power flow on the full network (or Thévenin SMIB equivalent) to extract exact bus voltage magnitudes $V_m$, angles $\theta$ in radians, and generator injections $(P_g, Q_g)$ partitioned cleanly across parallel units.
2. **Global System Base & Bus Seeding:** Stamps the 100 MVA / 50 Hz system base and solved initial phasors onto every OpenIPSL bus so all complex nodal voltages start in exact balance.
3. **Machine & Control Handshake Wiring:** Seeds solved injections, machine MVA bases, and dynamic parameters onto each generator, and connects OpenIPSL's steady-state initialization ports (terminal voltage, initial field voltage, exciter feedback, speed, and initial mechanical power) so every controller begins with zero derivative mismatch.
4. **Constant-Admittance Load Conversion & Synchronized Fault:** Following the 100% constant-impedance dynamic load convention, converts every load at solved voltage $V_m$ into a constant-admittance shunt:

$$G = \frac{P_L}{S_b V_m^2}, \qquad B = -\frac{Q_L}{S_b V_m^2}$$

and attaches a synchronized 3-phase fault ($X_f = 0.25\text{ pu}$, $t = 0.25\text{–}0.40\text{ s}$) at the highest-load PQ bus on the full 28-bus network (Bus 108, Aleppo 400 kV), or at the generator bus in the plant SMIB equivalent (Bus 101, Deir Ali 400 kV)—with a signal-by-signal trace map back to the source deck.

Here is an excerpt of the generated OpenIPSL 3.1.0 Modelica around Bus 101 (Deir Ali 400 kV) and the Bus 108 (Aleppo 400 kV) disturbance:

```modelica
model SyriaGrid400kV_OpenIPSL
  inner OpenIPSL.Electrical.SystemBase SysData(S_b = 1.0e8, fn = 50);

  OpenIPSL.Electrical.Buses.Bus bus_101(v_0 = 1.025, angle_0 = 0) "Bus 101 [DEIR_ALI_400]";
  ...
  OpenIPSL.Electrical.Buses.Bus bus_108(v_0 = 1.014283, angle_0 = -0.101434) "Bus 108 [ALEPPO_400]";
  ...
  OpenIPSL.Electrical.Machines.PSSE.GENROU gen_101_1(
    M_b = 8.0e8, S_b = SysData.S_b,
    P_0 = 4.401925e8, Q_0 = 8.944618e7, v_0 = 1.025, angle_0 = 0,
    Tpd0 = 6.8, Tppd0 = 0.035, Tpq0 = 0.6, Tppq0 = 0.055, H = 5.2, D = 2, R_a = 0,
    Xd = 1.85, Xq = 1.75, Xpd = 0.25, Xpq = 0.45, Xppd = 0.18, Xppq = 0.18,
    Xpp = 0.18, Xl = 0.12, S10 = 0.1, S12 = 0.35);
  OpenIPSL.Electrical.Controls.PSSE.ES.ESST4B exc_101_1(
    T_R = 0.02, K_PR = 10, K_IR = 10, V_RMAX = 4.5, V_RMIN = -3.5, T_A = 0.02,
    K_PM = 1, K_IM = 0, V_MMAX = 4.5, V_MMIN = -3.5, K_G = 0, K_P = 5, K_I = 0,
    V_BMAX = 8, K_C = 0.1, X_L = 0, THETAP = 0);
  OpenIPSL.Electrical.Controls.PSSE.TG.TGOV1 gov_101_1(
    R = 0.05, T_1 = 0.5, V_MAX = 1.05, V_MIN = 0.1, T_2 = 1, T_3 = 3, D_t = 0);
  ...
  OpenIPSL.Electrical.Events.PwFault fault_1(R = 0, X = 0.25, t1 = 0.25, t2 = 0.4);

equation
  connect(gen_101_1.p, exc_101_1.Gen_terminal);
  connect(exc_101_1.Bus, bus_101.p);
  connect(gen_101_1.ETERM, exc_101_1.ECOMP);
  connect(gen_101_1.EFD0, exc_101_1.EFD0);
  connect(exc_101_1.EFD, gen_101_1.EFD);
  connect(gen_101_1.XADIFD, exc_101_1.XADIFD);
  ...
  connect(gen_101_1.SPEED, gov_101_1.SPEED);
  connect(gen_101_1.PMECH0, gov_101_1.PMECH0);
  connect(gov_101_1.PMECH, gen_101_1.PMECH);
  ...
  connect(fault_1.p, bus_108.p);
end SyriaGrid400kV_OpenIPSL;
```

---

## Executing OpenIPSL Faster Than OpenModelica

Flattening the full 28-bus OpenIPSL model produces 5,959 variables and 3,506 equations (the variable count includes parameters, constants, and aliases that are eliminated before solving). Because constant-admittance load lowering makes the passive network linear and Jacobian-invariant between switching events, ModelScript avoids the slow steps that hold back generic Modelica compilers:

<MsArchDiagram
  :spec="faultEpochsSpec"
  figure="Figure 3"
  caption="Three discrete fault epochs require only three sparse LU factorizations across the entire 2.0 s transient, collapsing intermediate solver stages to O(nnz) triangular solves."
/>

1. **Analytical Sparse CSC Dispatch ($k > 24$):** Instead of dense $O(k^3)$ factorizations of finite-difference Jacobians for large torn meshed loops, ModelScript dispatches directly to a compiled sparse Jacobian and sparse direct solver.
2. **Fault-Epoch Sparse LU Caching:** Linear network blocks are cached by discrete event epoch, so the entire 2-second fault transient needs only three sparse LU factorizations (pre-fault, fault-on, post-fault), reducing intermediate stages to $O(\text{nnz})$ triangular solves.
3. **Zero C-Compiler Latency:** Rather than regenerating C source and invoking a C compiler before running a binary, ModelScript flattens incrementally into WebAssembly linear memory and executes immediately in-process.

---

## Cross-Verification & Runtime vs. OpenModelica

To verify both waveform fidelity and execution speed on identical physics, I benchmarked ModelScript's clean-room PSS/E-compatible solver, ModelScript's OpenIPSL 3.1.0 runtime, and OpenModelica compiling the exact same Modelica model under a 3-phase fault ($X_f = 0.25\text{ pu}$, $t = 0.25\text{–}0.40\text{ s}$)—faulting Bus 108 (Aleppo 400 kV) on the full 28-bus grid and Bus 101 (Deir Ali 400 kV) on the plant SMIB equivalent:

<BlogSyriaOmcParity />

Across the full 28-bus network, all 46 cross-verified channels pass within a **1.46% max NRMSE**, tracking OpenModelica to **0.00073 pu** Bus 101 (slack bus) voltage RMSE in ModelScript's OpenIPSL runtime and **0.00074 pu** RMSE in ModelScript's clean-room PSS/E-compat solver. The speed-up is end-to-end and comes mainly from skipping the compile step: in this run OpenModelica spends 2.19 s on C code generation and `gcc` compilation (1.69 s of that in `gcc`) out of a 3.90 s `simulate` total (4.56 s cold wall time), and its compiled binary then integrates in only 0.13 s. ModelScript executes the full 5,959-variable OpenIPSL 3.1.0 DAE in-process in **1.40 s** (**2.8× faster end-to-end**; OpenModelica's compiled binary alone is faster at run time). OpenModelica's compile times vary noticeably between runs on the same machine (its `simulate` total ranged from 3.4 s to 6.3 s, and ModelScript's run from 1.4 s to 3.2 s, across repeated runs while preparing this post), so treat the end-to-end ratio as roughly 1–3×, not a fixed constant. The clean-room RK4 transient screener, which solves a reduced model rather than the full DAE, completes the same 2-second fault study in about **13 ms**—a screening tool, not a like-for-like replacement.

---

## Run It in Your Terminal or CI

Every check, study, and OpenIPSL projection in this post runs identically from the CLI:

```bash
msx psse lint SyriaGrid400kV.raw --dyr=SyriaGrid400kV.dyr
msx psse solve SyriaGrid400kV.raw
msx psse n1 SyriaGrid400kV.raw
msx psse to-modelica SyriaGrid400kV.raw --dyr=SyriaGrid400kV.dyr --target=openipsl
```

Launch the workspace in <a :href="studioUrl">ModelScript Studio</a> or read the [ModelScript PSS/E-compat language reference](/languages/psse).

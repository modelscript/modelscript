---
title: "Inside ModelScript's Compiler: Flattening, Pantelides Index Reduction, BLT Tearing & Abstract Interpretation"
slug: inside-modelscript-blt-tearing-abstract-interpretation
date: 2026-12-08
author: omar
tags: [compilers, modelica, blt, index-reduction, zonotopes, abstract-interpretation, sparse-lu]
featured: false
draft: true
description: "How ModelScript flattens, index-reduces, orders, differentiates, and formally proves physical systems and C/Modelica algorithms inside WebAssembly."
ogAlt: "Inside ModelScript's Compiler — Flattening, Index Reduction, BLT Tearing & Abstract Interpretation"
social:
  twitter: >-
    Deep dive into ModelScript's numerical & formal core: linear-memory flattening, Pantelides index-3 reduction, BLT tearing, Gilbert-Peierls CSC sparse LU, dual/adjoint autodiff, and Octagon abstract interpretation for Modelica & C.
  linkedin: |
    How do you compile and formally verify complex MultiBody robotics and embedded control code in milliseconds inside WebAssembly?

    In Part 3 of our 5-part launch series, we look inside the numerical and formal-verification engine powering ModelScript:
    • Direct linear-memory flattening (no intermediate AST wrappers) & connect() conservation lowering
    • Pantelides index-3 -> index-1 reduction + Mattsson-Söderlind dummy derivatives
    • Interactive BLT incidence ordering, algebraic loop tearing & Gilbert-Peierls CSC Sparse LU
    • Forward dual / sparse adjoint autodiff (8.2x–22.9x faster end-to-end vs. C codegen)
    • Relational Zonotopes, Octagon DBMs, CFA/HC4 Abstract Interpretation across Modelica & C, and full OpenModelica parity benchmarks
  hashtags: [NumericalComputing, Modelica, BLT, AbstractInterpretation, Zonotopes, WebAssembly]
---

In [Part 1](/blog/2026-12-04-introducing-modelscript) we introduced RLVR for Physical AI across **{{metrics.languages}} engineering formats**, and in **Part 2** we covered WASM GLR parsing, Merkle CSTs, TGGs, and 22-oracle Nelson-Oppen orchestration.

Part 3 traces what happens once equations enter the solver arena: how hierarchical acausal models flatten directly into linear memory, shed high-index singularities, solve nonlinear loops with sparse autodiff, prove safety over both continuous trajectories and imperative Modelica/C code, and benchmark transparently against `OpenModelica`.

---

## 1. Arena-native flattening: two non-trivial examples

Unlike compilers that materialize heavyweight TypeScript/C++ AST classes per expression node, `ModelicaFlattener` lowers linear-memory CST spans directly into struct-of-arrays integer IDs (`ExprId`, `EqId`, `StmtId`) inside `DAEBuilder`:

1. **`RoboticArmMultiBody.mo` hierarchical servo & piecewise kinematics:** Nested `Modelica.Blocks.Continuous.PID` components (`k`, `Ti`, `Td`, `Nd`), MultiBody visualizers, and piecewise pick-and-place timing profiles flatten through Salsa's memoized `instantiate` and `effectiveModification` queries—folding `fixed` bindings, applying Real-to-Integer coercions (`100 -> 100.0`), and normalizing negated products `-(a * b) -> (-a) * b` in linear memory.
2. **Conservative `connect()` lowering across MultiBody & rotational networks:** Whenever `connect(yawDrive.flange, yawJoint.flange_a)` connects rotational or MultiBody ports, potential angles generate pairwise equality constraints while `flow` torques/forces aggregate into Kirchhoff/D'Alembert conservation sums:

$$q_1 = q_2 = \dots = q_k, \qquad \sum_{i=1}^{k} \tau_{\text{flow}, i} = 0$$

---

## 2. Index reduction, BLT ordering, tearing & sparse autodiff

Constrained kinematic chains produce holonomic position equations $g(q) = 0$ whose differential index is 3—attempting direct integration yields a structurally singular Jacobian.

1. **Pantelides index reduction & dummy derivatives:** Differentiating position constraints twice exposes constraint reactions $\lambda$, and **Mattsson–Söderlind dummy derivative selection** replaces dependent state derivatives with algebraic variables so the active DAE is strictly index-1:

$$g(q) = 0 \quad \xrightarrow{\frac{d}{dt}} \quad \dot{g} = J_q(q)\,\dot{q} = 0 \quad \xrightarrow{\frac{d}{dt}} \quad \ddot{g} = J_q(q)\,\ddot{q} + \dot{J}_q(q,\dot{q})\,\dot{q} = 0$$

2. **BLT ordering, tearing & Gilbert–Peierls Sparse LU:** Tarjan Strongly Connected Components permute the incidence matrix into **Block Lower Triangular (BLT)** form, isolating $1 \times 1$ explicit assignments from coupled algebraic SCCs. Inside coupled loops, **tearing** selects minimal tearing variables $v_t$ to collapse $m \times m$ loops into low-dimensional residual solves $r(v_t) = 0$; untorn blocks with $m \ge 24$ automatically switch to CSC **Gilbert–Peierls Sparse LU** (`sparseLuFactor` / `sparseLuSolve`).
3. **Exact dual & graph-colored sparse autodiff:** Inner Newton iterations compute exact derivatives via forward-mode dual numbers ($f(x + \varepsilon\dot{x}) = f(x) + \varepsilon f'(x)\dot{x}$), while BDF and adjoint passes compress Jacobian columns via graph coloring into sparse CSC evaluations.

Click through the three stages below to watch an index-3 MultiBody subset transform from a singular raw system into an explicit lower-triangular BLT schedule with a single tearing residual:

<BlogBltMatrix />

Skipping C code generation and GCC keeps incremental flattening **3.1× faster** than cold flattening at $N = 5{,}000$ (`392.8–401.1 ms` vs. `1,233.8 ms`), and lets end-to-end `CoupledPDE` flatten + simulate run **8.2×–22.9× faster** than `OpenModelica`:

<BlogScalabilityChart />

---

## 3. Formal verification: zonotopes, octagons & abstract interpretation in Modelica & C

Set-based verification replaces brittle point sweeps with sound over-approximations:

- **Interval arithmetic ($[l_i, u_i]$):** fast ($<0.2\text{ ms}$), but suffers exponential **wrapping explosion** on coupled dynamics.
- **Relational Zonotopes ($Z = \langle c, G \rangle$):** shared noise symbols $\varepsilon_j \in [-1, 1]$ preserve correlations across linear maps $A Z \oplus U$ with zero wrapping error:

$$Z = \left\langle c,\, G \right\rangle = \left\{\, c + \sum_{j=1}^{p} \varepsilon_j\, g_j \;\middle|\; \varepsilon_j \in [-1, 1] \,\right\}, \qquad A Z \oplus U = \left\langle A c + c_U,\; [\,A G,\; G_U\,] \right\rangle$$

On `RoboticArmMultiBody.mo`, this proves conveyor clearance in **4.02 ms** (`min tcpY = 0.294 m`) where naive intervals false-alarm (`-1.295 m` @ `t = 0.36 s`).

- **Octagon DBMs ($\pm x_i \pm x_j \le c\_{ij}$):** solved via Floyd–Warshall strong closure in **1.12 ms** (`8` variables).

### Abstract interpretation for imperative Modelica & embedded C

Acausal DAEs execute alongside imperative Modelica `algorithm`/`function` sections and embedded C firmware. ModelScript lowers both to Control-Flow Automata (CFA) verified by Interval, HC4 contractor, MemoryStore, and Octagon DBM domains—catching bugs **before** hardware-in-the-loop testing:

#### Modelica `algorithm` / `function` static formal checks (`M7801` · `M7804`)

```modelica
function computeJointTorque "Servo torque clamp with domain checks"
  input Real tau_raw;
  input Real inertia_kgm2(min = 0.0, max = 0.50);
  output Real tau_cmd;
algorithm
  if tau_raw > 0.0 then
    tau_cmd := tau_raw / inertia_kgm2;
//             ^^^^^^^^^^^^^^^^^^^^^^^
//  [M7801] Error: Potential division by zero: divisor 'inertia_kgm2' interval [0.0, 0.50] contains 0.
//  [M7804] Warning: HC4 interval for 'tau_cmd' exceeds drive limit (140 N.m) on positive branch.
  elseif tau_raw < -1e-6 then
    tau_cmd := -140.0;
  end if;
//^^^^^^
//  [M7801] Error: Output 'tau_cmd' is not definitely assigned when tau_raw in [-1e-6, 0.0].
end computeJointTorque;
```

#### Embedded C firmware verification (Interval + Octagon + MemoryStore)

```c
void apply_servo_gains(int idx, const float gains[3], float scale, float *out) {
  float denom = scale - 1.0f;
  out[idx] = gains[idx] / denom;
//  ^^^^^    ^^^^^^^^^  ^^^^^^^
//  [C_VERIFY_NULL_DEREF]        Error: Pointer 'out' lacks non-null precondition.
//  [C_VERIFY_ARRAY_OUT_OF_BOUNDS] Error: Unconstrained 'idx' may exceed gains[0..2].
//  [C_VERIFY_DIV_BY_ZERO]       Error: Interval for 'denom' contains 0 when scale == 1.0f.
}
```

Guarding those preconditions (`if (out && idx >= 0 && idx < 3 && denom > 1e-4f)`) proves all three safety obligations `SAFE` in `< 2 ms` and emits clean SARIF 2.1 evidence.

| Reachability / Abstract Engine      | Scope                                                       | Verdict                  |   Median Time | Note                                          |
| :---------------------------------- | :---------------------------------------------------------- | :----------------------- | ------------: | :-------------------------------------------- |
| `OctagonDBM` Closure (`8` vars)     | Static $\pm x_i \pm x_j \le c$ closure                      | **Certified**            |   **1.12 ms** | Relational difference invariants              |
| `RobotArm` Zonotope vs Interval     | `RoboticArmMultiBody.mo` (`101` steps, $\pm 10\%$ $J/\tau$) | **Safe (`0.294 m`)**     |   **4.02 ms** | Interval false-alarms `-1.295 m` @ `t=0.36 s` |
| `Zonotope-DAE` (`runEnsembleArena`) | Uncertain ODE ($k \in [1.8, 2.2]$)                          | **`proven`**             |   **4.98 ms** | Proves $x(t) \le 1.05$ in single pass         |
| Conservative Linearization          | Nonlinear pendulum (`20` steps)                             | `unknown` (`0` viol.)    |   **1.19 ms** | Fast float envelope (`0` violations)          |
| Taylor Model Flowpipe (`order = 4`) | Van der Pol (`25` steps)                                    | **Certified (`0.50 s`)** | **103.53 ms** | Schauder-checked remainder                    |

---

## 4. Full Modelica compatibility & OpenModelica parity

Running the current compiler directly against **OpenModelica** (`v1.28.0-dev`) shows strong progress on variable instantiation (`90.4%` exact MSL variable-count parity, `0` crashes) alongside clear engineering targets for the remaining simulation timeouts (`150` >30 s stalls from un-cached pre-sim flatten/KLU ABI fallback and nonlinear switching events):

![Modelica Standard Library simulation parity overlay for Modelica.Mechanics.Rotational.Examples.First](/blog/assets/2026-12-04-introducing-modelscript/msl-sim-parity-plot.svg)

<BlogCompatibilityMatrix />

| Compatibility Benchmark (`OpenModelica`)    | Passed / Matched |                        Basis | Overall % | Comparable / Runnable % | Breakdown                                                                           |
| :------------------------------------------ | ---------------: | ---------------------------: | --------: | ----------------------: | :---------------------------------------------------------------------------------- |
| OMC Flattening Suite (`ctrf-testsuite`)     |        **2,224** | 2,749 total (2,607 runnable) | **80.9%** |               **85.3%** | 383 fail · 142 skipped/pending (`150.0 s`)                                          |
| MSL 4.0.0 Flattening (`--stage=flatten`)    |          **284** | 649 indexed (616 comparable) | **43.8%** |               **46.1%** | **90.4%** (`557/616`) exact var counts · `326` diffs · `0` MS errors · `6` timeouts |
| MSL 4.0.0 Simulation (`tol = 1e-3`, `30 s`) |          **138** | 649 indexed (569 comparable) | **21.3%** |               **24.3%** | `280` diffs · `1` MS error · `71` OMC errors · `9` skipped · `150` timeouts         |

Up next in **Part 4**: how ModelScript's **93 zero-I/O clean-room standard libraries** execute legacy power-grid, process, and controls formats without vendor seat licenses—featuring our live **Syria 400/230 kV Reconstruction Grid** workbench and OpenIPSL transient parity benchmarks.

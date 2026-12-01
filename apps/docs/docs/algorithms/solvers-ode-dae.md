---
title: "Numerical ODE, DAE & Co-Simulation Solvers"
description: "Implementation: packages/simulate/src/solvers/ and packages/runtime/src/solvers/"
---

# Numerical ODE, DAE & Co-Simulation Solvers

**Implementation**: [`packages/simulate/src/solvers/`](https://github.com/modelscript/modelscript/tree/main/packages/simulate/src/solvers/) and [`packages/runtime/src/solvers/`](https://github.com/modelscript/modelscript/tree/main/packages/runtime/src/solvers/)

---

## 1. Tsitouras 5(4) Adaptive Runge-Kutta (Tsit5)

### Academic Citations

- **Tsitouras, Ch. (2011)**. _"Runge-Kutta pairs of order 5 (4) satisfying only the first column simplifying assumption."_  
  **Computers & Mathematics with Applications**, 62(2), pp. 770–775.  
  DOI: [10.1016/j.camwa.2011.06.002](https://doi.org/10.1016/j.camwa.2011.06.002)
- **Rackauckas, C., & Nie, Q. (2017)**. _"DifferentialEquations.jl – A Performant and Feature-Rich Ecosystem for Solving Differential Equations in Julia."_  
  **Journal of Open Research Software**, 5(1), 15. DOI: [10.5334/jors.151](https://doi.org/10.5334/jors.151)

### ModelScript Rationale & Modifications

For non-stiff systems (e.g. mechanical multi-body dynamics, kinematics, flight control), high-order adaptive explicit Runge-Kutta pairs offer peak throughput without Newton-Raphson linear algebra costs. Tsit5 demonstrates significantly lower error coefficients and wider stability regions than classical Dormand-Prince (DOPRI5).

- **Modifications**: Employs the First-Same-As-Last (FSAL) optimization eliminating stage 1 evaluation in successive steps; embeds a 5th-order continuous dense output polynomial for sub-interval event zero-crossing localization.

---

## 2. TR-BDF2 Composite Stiff Solver

### Academic Citations

- **Bank, R. E., Coughran, W. M., et al. (1985)**. _"Transient simulation of silicon devices and circuits."_  
  **IEEE Transactions on CAD of Integrated Circuits**, 4(4), pp. 436–446.  
  DOI: [10.1109/TCAD.1985.1270142](https://doi.org/10.1109/TCAD.1985.1270142)
- **Hosea, M. E., & Shampine, L. F. (1996)**. _"Analysis and implementation of TR-BDF2."_  
  **Applied Numerical Mathematics**, 20(1-2), pp. 21–37.  
  DOI: [10.1016/0168-9274(95)00115-8](<https://doi.org/10.1016/0168-9274(95)00115-8>)

### ModelScript Rationale & Modifications

Cyber-physical models featuring frequent hybrid discrete events (switches, impacts, hysteresis) severely penalize multistep BDF solvers (which must drop to order 1 after every event). TR-BDF2 is an L-stable one-step composite method pairing a trapezoidal half-step with a BDF2 completion step:

- **Modifications**: Shares the diagonal Jacobian coefficient $d = 1 - 1/\sqrt{2}$ across both internal stages, requiring only **one** sparse LU factorization per time step; connects directly with ModelScript's in-WASM sparse matrix kernel (`sparse_lu.ts`).

---

## 3. RODAS-4P Linearly Implicit Rosenbrock Solver

### Academic Citations

- **Steinebach, G. (1995)**. _"Order-reduction of ROW-methods for DAEs and method of lines applications."_  
  **TH Darmstadt Preprint 1742**.
- **Hairer, E., & Wanner, G. (1996)**. _Solving Ordinary Differential Equations II: Stiff and Differential-Algebraic Problems_.  
  **Springer-Verlag**. Section IV.8.

### ModelScript Rationale & Modifications

Solves stiff index-1 DAEs and method-of-lines continuum discretizations without iterative non-linear Newton solves. It solves only a sequence of linear systems sharing the same system matrix $I - \gamma h J$.

- **Modifications**: Optimized for in-WASM sparse Jacobian caching; utilizes automatic differentiation coloring (`coloring.ts`) for fast Jacobian updates.

---

## 4. Itô Stochastic Differential Equations (SDE) Solver

### Academic Citations

- **Rößler, A. (2010)**. _"Runge-Kutta methods for Itô stochastic differential equations with additive noise."_  
  **SIAM Journal on Numerical Analysis**, 48(3), pp. 922–952. DOI: [10.1137/09076636X](https://doi.org/10.1137/09076636X)
- **Kloeden, P. E., & Platen, E. (1992)**. _Numerical Solution of Stochastic Differential Equations_.  
  **Springer**. DOI: [10.1007/978-3-662-12616-5](https://doi.org/10.1007/978-3-662-12616-5)

### ModelScript Rationale & Modifications

Physical systems operate under thermal noise, turbulence, and sensor fluctuations, modeled as Itô stochastic differential equations combining deterministic drift and stochastic diffusion:
$$dx = f(t, x) \, dt + g(t, x) \, dW_t$$

| Symbol    | Meaning                                                   | Units / Domain                              |
| :-------- | :-------------------------------------------------------- | :------------------------------------------ |
| $t$       | Simulation time                                           | $\text{s}$                                  |
| $x$       | Stochastic state vector                                   | $\mathbb{R}^n$                              |
| $f(t, x)$ | Deterministic drift vector field                          | $\mathbb{R}^n/\text{s}$                     |
| $g(t, x)$ | Diffusion (noise-intensity) matrix                        | $\mathbb{R}^{n \times m} / \sqrt{\text{s}}$ |
| $W_t$     | $m$-dimensional standard Wiener process (Brownian motion) | $\mathbb{R}^m$ ($\sqrt{\text{s}}$)          |

- **Modifications**: Employs an in-WASM `Xoshiro256pp` PRNG with Box-Muller transformation; provides both fixed-step Euler-Maruyama (strong order 0.5) and adaptive Rößler SRIW1 (strong order 1.5) integrators for Monte Carlo uncertainty rollouts.

---

## 5. Co-Simulation Master Orchestrator

### Academic Citations

- **Bastian, J., et al. (2011)**. _"Master for Co-Simulation Using FMI."_  
  **Proceedings of the 8th International Modelica Conference**, pp. 115–120. DOI: [10.3384/ecp11063115](https://doi.org/10.3384/ecp11063115)
- **Kübler, R., & Schiehlen, W. (2000)**. _"Two methods of simulator coupling."_  
  **Mathematical and Computer Modelling of Dynamical Systems**, 6(2), pp. 93–113. DOI: [10.1076/1387-3954(200006)6:2;1-M;FT093](<https://doi.org/10.1076/1387-3954(200006)6:2;1-M;FT093>)

### ModelScript Rationale & Modifications

Coordinates multi-rate, multi-vendor FMI Functional Mock-up Units (FMUs) and SSP topologies. Implements Richardson extrapolation error estimation to dynamically adapt the inter-simulator communication step size $H_{\text{comm}}$, preventing divergence while maximizing simulation speed.

---

## 6. Dommel Companion-Circuit EMT & Bergeron Traveling-Wave Solver

### Academic Citations

- **Dommel, H. W. (1969)**. _"Digital Computer Solution of Electromagnetic Transients in Single- and Multiphase Networks."_  
  **IEEE Transactions on Power Apparatus and Systems**, PAS-88(4), pp. 388–399.  
  DOI: [10.1109/TPAS.1969.292459](https://doi.org/10.1109/TPAS.1969.292459)
- **Marti, J. R. (1982)**. _"Accurate Modelling of Frequency-Dependent Transmission Lines in Electromagnetic Transient Simulations."_  
  **IEEE Transactions on Power Apparatus and Systems**, PAS-101(1), pp. 147–157.  
  DOI: [10.1109/TPAS.1982.317332](https://doi.org/10.1109/TPAS.1982.317332)

### ModelScript Rationale & Modifications

Implemented in `EmtSolver` (`packages/simulate/src/solvers/emt/emt-solver.ts`), this solver targets microsecond-scale electromagnetic transients, power electronics switching (IGBTs/breakers), and distributed transmission lines imported from `@modelscript/pscad`:

- **Trapezoidal Companion Models & Constant Nodal Matrix**: Inductors ($G_L = \frac{\Delta t}{2L}$) and capacitors ($G_C = \frac{2C}{\Delta t}$) are discretized into Norton companion equivalents $\mathbf{G}\mathbf{v}(t) = \mathbf{i}_{\text{hist}}(t - \Delta t) + \mathbf{i}_{\text{src}}(t)$, allowing $\mathbf{G}$ to remain constant between switching events.
- **Critical Damping Adjustment (CDA)**: Automatically transitions from Trapezoidal to Backward Euler integration ($G_L = \frac{\Delta t}{L}, G_C = \frac{C}{\Delta t}$) for two half-steps ($\Delta t / 2$) immediately after any breaker or semiconductor switching discontinuity to suppress artificial $dv/dt$ numerical oscillations.
- **Bergeron Traveling-Wave Line Decoupling & Norton FMU Interface**: Distributed transmission lines with propagation delay $\tau = \ell / v \ge \Delta t$ decouple the nodal admittance matrix into independent sub-grids using interpolated history ring buffers, and expose `getNortonEquivalent(portNode)` ($I_{\text{eq}}, G_{\text{eq}}$) for zero-delay FMI Co-Simulation coupling.

---

## 7. High-Order Taylor Model Flowpipe Integration

### Academic Citations

- **Makino, K., & Berz, M. (2003)**. _"Taylor Models and Other Validated Functional Inclusion Methods."_  
  **International Journal of Pure and Applied Mathematics**, 4(4), pp. 379–456.
- **Chen, X., Ábrahám, E., & Sankaranarayanan, S. (2013)**. _"Flow\*: An Analyzer for Non-Linear Hybrid Systems."_  
  **Computer Aided Verification (CAV 2013)**, LNCS vol. 8044, pp. 258–263.  
  DOI: [10.1007/978-3-642-39799-8_18](https://doi.org/10.1007/978-3-642-39799-8_18)

### ModelScript Rationale & Modifications

Implemented in `TaylorModel` (`packages/runtime/src/analysis/wasm_taylor_model.ts`), validated Taylor Model arithmetic bounds all trajectories of a non-linear ODE/DAE system subject to uncertain initial sets $x(0) \in X_0$ and parameter intervals without wrapping-effect blowup:

- **Polynomial + Interval Remainder Representation**: Represents each state reachable tube over normalized domain $\mathbf{z} \in [-1, 1]^d$ as a multivariate polynomial $P_k(\mathbf{z})$ of order $k$ plus a sound interval remainder $I = [\underline{r}, \overline{r}]$, where truncated higher-order terms ($> k$) are conservatively swept into $I$.
- **Picard-Lindelöf Validated Operator**: Evaluates the contractive Picard integral operator $\mathcal{P}(X)(t) = X_0 + \int_0^t f(s, X(s))\,ds$ directly on Taylor models to construct guaranteed continuous-time flowpipes consumed by `SafetyTheoryOracle` and SysML v2 hybrid state-machine reachability (`languages/sysml2/src/hybrid-flowpipe-bridge.ts`).

---

## 8. Pseudo-Arclength Continuation (PALC) & Hopf Bifurcation Analysis (`bifurcation-palc.ts`)

### Academic Citations

- **Keller, H. B. (1977)**. _"Numerical solution of bifurcation and nonlinear eigenvalue problems."_  
  In _Applications of Bifurcation Theory_, Academic Press, pp. 359–384.
- **Kuznetsov, Y. A. (2004)**. _Elements of Applied Bifurcation Theory_ (3rd ed.).  
  **Springer Applied Mathematical Sciences**, Vol. 112. DOI: [10.1007/978-1-4757-3978-7](https://doi.org/10.1007/978-1-4757-3978-7)

### ModelScript Rationale & Modifications

Implemented in `runBifurcationContinuation` (`packages/simulate/src/analysis/bifurcation-palc.ts` and `msx bifurcation`), this engine traces nonlinear equilibrium manifolds $f(x, \mu) = 0$ past fold turning points (voltage collapse nose curves, snap-through buckling, thermal runaway) where standard parameter stepping fails due to singular $f_x$:

- **Bordered Arclength Parameterization**: Augments $f(x, \mu) = 0$ with the pseudo-arclength hyperplane constraint $\dot{x}_0^T (x - x_0) + \dot{\mu}_0 (\mu - \mu_0) - \Delta s = 0$, solving the nonsingular $(n + 1) \times (n + 1)$ bordered Newton-Raphson system at each step $\Delta s$.
- **Saddle-Node (Fold) & Hopf Bifurcation Localization**: Monitors the sign of $\dot{\mu}$ and real parts of complex-conjugate eigenvalues $\lambda = \alpha(\mu) \pm i \omega(\mu)$ of the state Jacobian $J_x = \partial f / \partial x$ (via `eigenvaluesQR`), localizing exact Saddle-Node turning points ($\det J_x = 0$) and oscillatory Hopf instability boundaries ($\alpha(\mu^_) = 0, \omega(\mu^_) > 0$).

---

## 9. WebGPU Batched $N-1$ Contingency & Transient Stability Screener (`webgpu-batched-contingency.ts`)

### Academic Citations

- **Pavella, M., Ernst, D., & Ruiz-Vega, D. (2000)**. _Transient Stability of Power Systems: A Unified Approach to Assessment and Control_.  
  **Springer**. DOI: [10.1007/978-1-4615-4319-0](https://doi.org/10.1007/978-1-4615-4319-0) _(Single Machine Equivalent — SIME)_

### ModelScript Rationale & Modifications

Implemented in `packages/simulate/src/solvers/powerflow/webgpu-batched-contingency.ts`, this engine screens hundreds of $N-1$ transmission branch outages and 3-phase fault-clearing sequences concurrently:

- **WGSL Compute-Shader Parallel Rollout**: Encodes all $K$ contingency reduced admittance matrices $Y_{\text{red}}^{(k)}$ into packed `Float32Array` storage buffers and dispatches a single WGSL compute shader (`@workgroup_size(64)`) that integrates the multi-machine classical swing equations $2 H_i \ddot{\delta}_i + D_i \dot{\delta}*i = P*{m,i} - P_{e,i}^{(k)}(\boldsymbol{\delta})$ via 4th-order Runge-Kutta across pre-fault, fault-on, and post-fault stages.
- **SIME Stability Margin & CPU Fallback**: Computes maximum Center-of-Inertia (COI) rotor angle separation $\Delta\delta_{\max}$, transient stability margin $\eta = (180^\circ - \Delta\delta_{\max}) / 180^\circ$, and minimum bus voltage dip envelopes, with an identical deterministic TypeScript CPU fallback for headless CI runners.

---

## 10. Unified Solver Foundation (`@modelscript/solve`) & Extended Solver Suite

[`packages/solve/`](https://github.com/modelscript/modelscript/tree/main/packages/solve/) (`@modelscript/solve`) provides a shared SciML-inspired interface (`problems.ts`, `algorithms.ts`, `solve.ts`), IEEE-754 outward-rounded intervals (`outward-interval.ts`), formal verification certificates (`certificate.ts`), and scoped WASM scratch pools (`wasm-scratch-pool.ts`). On top of this foundation, `packages/simulate/src/solvers/` provides additional specialized integrators:

| Solver Module            | Method Family & Target Domain                                                                                       |
| :----------------------- | :------------------------------------------------------------------------------------------------------------------ |
| `radau-iia.ts`           | 3-stage, 5th-order L-stable implicit Runge-Kutta (Radau IIA) for very stiff ODEs and index-1/2 DAEs                 |
| `rodas5p.ts`             | 5th-order L-stable Rosenbrock-Wanner method for stiff systems requiring tighter tolerances than Rodas4P             |
| `imex-kencarp4.ts`       | Kennedy-Carpenter 4th-order Additive Runge-Kutta (IMEX) splitting stiff linear/diffusion and non-stiff advection    |
| `verner.ts`              | High-order explicit Verner Runge-Kutta pairs (`Vern6`/`Vern7`/`Vern8`/`Vern9`) with lazy dense interpolation        |
| `sprk.ts`                | Symplectic Partitioned Runge-Kutta (Störmer-Verlet / Yoshida) preserving energy and phase volume in Hamiltonian ODE |
| `qss-solver.ts`          | Event-driven Quantized State Systems (QSS1/QSS2/LIQSS) for sparse, loosely coupled hybrid and discrete-event models |
| `dde-solver.ts`          | Delay Differential Equations (DDE) using method-of-steps with continuous Hermite history interpolation              |
| `jump-process.ts`        | Gillespie Direct SSA and Tau-Leaping solvers for discrete stochastic chemical kinetics and biological networks      |
| `pde-mol.ts`             | 1D/2D PDE Method-of-Lines spatial discretization (finite difference / WENO) coupled to stiff/IMEX time integrators  |
| `des-engine.ts`          | Binary-heap event-calendar **Discrete-Event Simulation** (`DiscreteEventEngine`), M/M/c Erlang-C, and Jackson nets  |
| `ran-coverage-solver.ts` | 3D urban AABB ray-tracing, 3GPP TR 38.901 antennas, and ITU-R P.526 Deygout diffraction (WGSL WebGPU + CPU)         |

### Domain-Specific Solver Suites (`packages/simulate/src/solvers/`)

| Subdirectory      | Implemented Solvers & Capabilities                                                                                   |
| :---------------- | :------------------------------------------------------------------------------------------------------------------- |
| `opf/`            | Direct DC/AC-OPF, Branch-and-Bound MILP Unit Commitment, LODF N-1 SCOPF, multi-period/stochastic OPF, ExaGO bridge   |
| `protection/`     | Arc-flash incident energy (`arc-flash.ts`), distance relay impedance zones (`distance-protection.ts`), relay schemas |
| `water/`          | Pipe hydraulic sensitivity (`hydraulic-sensitivity.ts`) and WebGPU batched water network screening                   |
| `bio/`            | Systems biology and Flux Balance Analysis / kinetics (`systems-biology.ts`, `bio-advanced.ts`)                       |
| `medical/`        | Pencil-beam radiation dose transport and DVH evaluation (`dose-transport.ts`)                                        |
| `em/` & `cables/` | Electromagnetic field kernels (`electromagnetics.ts`) and power cable ampacity/thermal sizing (`cable-sizing.ts`)    |

---

## Upstream & Downstream Pipeline Connections

- **Upstream Inputs**:
  - DAE blocks partitioned and torn by [`BltEngine`](./blt.md) and [`TornBlock`](./tearing.md).
  - Sparse Jacobians computed via [`Dual Numbers & Graph Coloring`](./autodiff.md).
- **Downstream Consumers**:
  - Powers `msx simulate`, `msx bifurcation`, `msx psse contingency`, `msx optimize`, and the Studio charting canvas.
  - Feeds state trajectories and validated flowpipes into [`Signal Temporal Logic (STL) Monitor & Theory Coordinator`](./theory-coordinator.md) and formal verification oracles.

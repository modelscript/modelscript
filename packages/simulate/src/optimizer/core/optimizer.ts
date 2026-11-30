// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Optimal control solver for Modelica models using direct collocation.
 *
 * Transcribes the continuous-time optimal control problem:
 *   min_{u(t)} ∫₀ᵀ L(x,u,t) dt + Φ(x(T))
 *   s.t. ẋ = f(x,u,t),  x(0) = x₀,  u_min ≤ u(t) ≤ u_max
 *
 * into a finite-dimensional NLP using trapezoidal collocation, then solves
 * with a sequential quadratic programming (SQP) method using BFGS Hessian
 * approximation.
 *
 * Pure TypeScript — no native dependencies.
 */

import { DAEBuilder, Variability } from "@modelscript/runtime";
import { luFactorFlat, luSolveFlat } from "@modelscript/runtime/wasm_gaussian.js";
import { StaticTapeBuilder, evaluateTapeForward, evaluateTapeReverse } from "@modelscript/runtime/wasm_tape.js";
import { ArenaSimulator, simulateArena } from "../../core/simulate-arena.js";
import type { SolverOptions } from "../../core/solver-options.js";
import type { MonteCarloOptions, RandomVariable } from "../../uq/monte-carlo.js";
import { wasmSqpBfgsUpdate, wasmSqpKktStep } from "../../wasm/simulate-wasm.js";
import {
  ProgressiveHedging,
  SampleAverageApproximation,
  type MultiStageStochasticProblem,
  type StochasticProblem,
} from "./stochastic-optimizer.js";

// ── Public interfaces ──

/** Transcription method for optimal control. */
export type TranscriptionMethod = "trapezoidal" | "lgr" | "multiple-shooting" | "single-shooting";

/** Robust optimization formulation. */
export type RobustMethod = "worst-case" | "chance-constrained" | "expected-value" | "cvar" | "distributionally-robust";

export interface OptimizationProblem {
  /** Lagrange cost integrand expression string or arena ExprId handle */
  objective: string | number;
  /** Variable names treated as free controls */
  controls: string[];
  /** Box constraints on controls: name → { min, max } */
  controlBounds: Map<string, { min: number; max: number }>;
  /** Optional Mayer terminal cost expression string or arena ExprId handle */
  terminalCost?: string | number | undefined;
  startTime: number;
  stopTime: number;
  /** Number of collocation intervals */
  numIntervals: number;
  /** NLP convergence tolerance (default 1e-6) */
  tolerance?: number | undefined;
  /** Maximum SQP iterations (default 200) */
  maxIterations?: number | undefined;
  /** Override parameters for the simulation */
  parameterOverrides?: Map<string, number> | undefined;
  /** Solver options for optimization and simulation */
  solverOptions?: SolverOptions | undefined;
  /** Transcription method (default: "trapezoidal") */
  method?: TranscriptionMethod | undefined;
  /** Random variables with uncertainty distributions */
  randomVariables?: RandomVariable[] | undefined;
  /** Robust/stochastic optimization formulation */
  robustMethod?: RobustMethod | undefined;
  /** Conditional Value at Risk (CVaR) confidence level (e.g. 0.95) */
  cvarLevel?: number | undefined;
  /** Chance constraint probability level (default: 0.95) */
  chanceLevel?: number | undefined;
  /** Monte Carlo options (for SAA-based methods) */
  monteCarloOptions?: MonteCarloOptions | undefined;
  /** Whether to use analytical uncertainty propagation in the NLP (default: true) */
  analyticalUncertainty?: boolean | undefined;
  /**
   * External state-variable inequality constraints.
   * Each entry maps a state variable name to upper/lower bounds that will
   * be applied at every collocation grid point.
   * Typically injected from SysML2 requirement constraints.
   */
  stateConstraints?: { variable: string; bound: number; type: "<=" | ">=" }[] | undefined;
}

/**
 * Transcription strategy interface: converts a continuous-time OCP
 * into a finite-dimensional NLP.
 */
export interface TranscriptionStrategy {
  /** Number of NLP decision variables. */
  nVars: number;
  /** Number of equality constraints. */
  nEq: number;
  /** Initial guess. */
  z0: Float64Array;
  /** Lower bounds on decision variables. */
  lb: Float64Array;
  /** Upper bounds on decision variables. */
  ub: Float64Array;
  /** Evaluate the NLP objective. */
  evalObjective(z: Float64Array): number;
  /** Evaluate the NLP equality constraints. */
  evalConstraints(z: Float64Array, c: Float64Array): void;
  /** Time grid for results extraction. */
  tGrid: number[];
  /** Extract state trajectories from the NLP solution. */
  extractStates(z: Float64Array): Map<string, number[]>;
  /** Extract control trajectories from the NLP solution. */
  extractControls(z: Float64Array): Map<string, number[]>;
}

export interface OptimizationResult {
  success: boolean;
  cost: number;
  iterations: number;
  /** Time grid points */
  t: number[];
  /** Optimal state trajectories: name → values at each grid point */
  states: Map<string, number[]>;
  /** Optimal control trajectories: name → values at each grid point */
  controls: Map<string, number[]>;
  /** Cost at each SQP iteration */
  costHistory: number[];
  messages: string;
}

// ── LGR Quadrature Utilities ──

/**
 * Compute Legendre-Gauss-Radau (LGR) collocation nodes and quadrature weights
 * on the interval [-1, 1]. The right endpoint +1 is included as a node.
 *
 * Uses the companion matrix eigenvalue method for the LGR nodes.
 * @param degree Number of interior collocation points (total nodes = degree + 1).
 */
export function lgrNodesAndWeights(degree: number): { nodes: number[]; weights: number[] } {
  if (degree < 1) return { nodes: [1], weights: [2] };

  // LGR nodes: roots of P_n(x) + P_{n-1}(x) where P_n is Legendre polynomial
  // For small degrees, use known analytical values
  const N = degree;
  const nodes: number[] = new Array(N + 1);
  const weights: number[] = new Array(N + 1);

  // Initial guess via Chebyshev nodes
  for (let i = 0; i < N; i++) {
    nodes[i] = -Math.cos((Math.PI * (2 * i + 1)) / (2 * N));
  }
  nodes[N] = 1; // Right endpoint is always included in LGR

  // Newton iteration to refine interior nodes (roots of P_N + P_{N-1})
  for (let i = 0; i < N; i++) {
    let x = nodes[i]!;
    for (let iter = 0; iter < 100; iter++) {
      // Evaluate P_N(x) and P_{N-1}(x) via recurrence
      let pNm1 = 1,
        pN = x;
      for (let k = 2; k <= N; k++) {
        const pNp1 = ((2 * k - 1) * x * pN - (k - 1) * pNm1) / k;
        pNm1 = pN;
        pN = pNp1;
      }
      // Also need P_{N-1}
      let qNm2 = 1,
        qNm1 = x;
      for (let k = 2; k < N; k++) {
        const q = ((2 * k - 1) * x * qNm1 - (k - 1) * qNm2) / k;
        qNm2 = qNm1;
        qNm1 = q;
      }
      const f = pN + (N > 1 ? qNm1 : 1);
      // Derivative: P'_N(x) + P'_{N-1}(x)
      const dpN = (N * (pNm1 - x * pN)) / (1 - x * x + 1e-30);
      let dpNm1 = 0;
      if (N > 1) dpNm1 = ((N - 1) * (qNm2 - x * qNm1)) / (1 - x * x + 1e-30);
      const df = dpN + dpNm1;
      if (Math.abs(df) < 1e-30) break;
      const dx = -f / df;
      x += dx;
      if (Math.abs(dx) < 1e-15) break;
    }
    nodes[i] = x;
  }

  // Compute weights via the formula: w_i = (1 - x_i) / (N * P_{N-1}(x_i))^2
  for (let i = 0; i <= N; i++) {
    const x = nodes[i]!;
    // Evaluate P_{N}(x) and P_{N-1}(x)
    let pNm1 = 1,
      pN = x;
    for (let k = 2; k <= N; k++) {
      const pNp1 = ((2 * k - 1) * x * pN - (k - 1) * pNm1) / k;
      pNm1 = pN;
      pN = pNp1;
    }
    if (i < N) {
      // Interior LGR weight
      weights[i] = (1 - x) / (N * N * pNm1 * pNm1 + 1e-30);
    } else {
      // Endpoint weight
      weights[i] = 2 / (N * N + N);
    }
  }

  return { nodes, weights };
}

/**
 * Compute the LGR differentiation matrix D such that D @ f ≈ f'
 * at the LGR collocation nodes.
 */
export function lgrDifferentiationMatrix(nodes: number[]): Float64Array {
  const N = nodes.length;
  const D = new Float64Array(N * N);

  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      if (i !== j) {
        // Barycentric Lagrange differentiation
        let numI = 1,
          numJ = 1;
        for (let k = 0; k < N; k++) {
          if (k !== i) numI *= nodes[i]! - nodes[k]!;
          if (k !== j) numJ *= nodes[j]! - nodes[k]!;
        }
        D[i * N + j] = numI !== 0 ? numJ / (numI * (nodes[i]! - nodes[j]!)) : 0;
      }
    }
    // Diagonal: D[i,i] = -sum_{j≠i} D[i,j]
    let diag = 0;
    for (let j = 0; j < N; j++) {
      if (j !== i) diag -= D[i * N + j]!;
    }
    D[i * N + i] = diag;
  }

  return D;
}

// ── SQP Solver ──

/** Maximum SQP iterations */
const DEFAULT_MAX_ITER = 200;
/** Armijo line search parameter */
const ARMIJO_C1 = 1e-4;
/** Minimum step size for line search */
const MIN_ALPHA = 1e-12;
/** Finite-difference perturbation */
const FD_EPS = 1e-7;

/**
 * Solve a box-constrained NLP:
 *   min f(z)  s.t.  c(z) = 0,  lb ≤ z ≤ ub
 *
 * Uses SQP with BFGS Hessian approximation and augmented Lagrangian merit function.
 */
function sqpSolve(
  n: number,
  nEq: number,
  evalObjective: (z: Float64Array) => number,
  evalConstraints: (z: Float64Array, c: Float64Array) => void,
  lb: Float64Array,
  ub: Float64Array,
  z0: Float64Array,
  tol: number,
  maxIter: number,
  evalGradient?: (z: Float64Array, g: Float64Array) => void,
  evalJacobian?: (z: Float64Array, J: Float64Array[]) => void,
): { z: Float64Array; cost: number; iterations: number; costHistory: number[]; converged: boolean } {
  const z = new Float64Array(z0);
  const costHistory: number[] = [];

  // BFGS Hessian approximation — start with identity (flat row-major n x n)
  const H = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    H[i * n + i] = 1.0;
  }

  const grad = new Float64Array(n);
  const gradPrev = new Float64Array(n);
  const c = new Float64Array(nEq);
  const cTrial = new Float64Array(nEq);

  // Penalty parameter for L1 exact merit function
  let mu = 10.0;
  // Lagrange multiplier estimates
  const lambda = new Float64Array(nEq);

  function computeGrad(zz: Float64Array, g: Float64Array): void {
    if (evalGradient) {
      // Use AD-based exact gradient
      evalGradient(zz, g);
    } else {
      // Fallback: finite differences
      const f0 = evalObjective(zz);
      for (let i = 0; i < n; i++) {
        const orig = zz[i]!;
        const h = Math.max(FD_EPS, Math.abs(orig) * FD_EPS);
        zz[i] = orig + h;
        g[i] = (evalObjective(zz) - f0) / h;
        zz[i] = orig;
      }
    }
  }

  function computeJacobianAt(zz: Float64Array, cc: Float64Array, Jout: Float64Array[]): void {
    if (evalJacobian) {
      evalJacobian(zz, Jout);
    } else {
      const c0 = new Float64Array(cc);
      const cPerturbed = new Float64Array(nEq);
      for (let j = 0; j < n; j++) {
        const orig = zz[j]!;
        const h = Math.max(FD_EPS, Math.abs(orig) * FD_EPS);
        zz[j] = orig + h;
        evalConstraints(zz, cPerturbed);
        zz[j] = orig;
        for (let i = 0; i < nEq; i++) {
          Jout[i]![j] = (cPerturbed[i]! - c0[i]!) / h;
        }
      }
    }
  }

  function computeLagrangianGrad(
    g: Float64Array,
    Jmat: Float64Array[],
    lam: Float64Array,
    outLagGrad: Float64Array,
  ): void {
    for (let j = 0; j < n; j++) {
      let sum = g[j]!;
      for (let i = 0; i < nEq; i++) {
        sum += Jmat[i]![j]! * lam[i]!;
      }
      outLagGrad[j] = sum;
    }
  }

  function computeKKTStationarity(zz: Float64Array, g: Float64Array, Jmat: Float64Array[], lam: Float64Array): number {
    let maxRes = 0;
    for (let j = 0; j < n; j++) {
      // Pinned variables (lb[j] == ub[j]) have unrestricted bound multiplier nu = nu_L - nu_U
      if (ub[j]! - lb[j]! <= 1e-12) continue;
      let lagGradJ = g[j]!;
      for (let i = 0; i < nEq; i++) {
        lagGradJ += Jmat[i]![j]! * lam[i]!;
      }
      // Project onto active lower/upper bounds (complementary slackness nu_L >= 0, nu_U >= 0)
      if (zz[j]! <= lb[j]! + 1e-9 && lagGradJ > 0) {
        lagGradJ = 0;
      } else if (zz[j]! >= ub[j]! - 1e-9 && lagGradJ < 0) {
        lagGradJ = 0;
      }
      maxRes = Math.max(maxRes, Math.abs(lagGradJ));
    }
    return maxRes;
  }

  function meritFunction(zz: Float64Array): number {
    const f = evalObjective(zz);
    evalConstraints(zz, cTrial);
    let l1Norm = 0;
    for (let i = 0; i < nEq; i++) {
      l1Norm += Math.abs(cTrial[i]!);
    }
    return f + mu * l1Norm;
  }

  let cost = evalObjective(z);
  costHistory.push(cost);

  let converged = false;
  let iter: number;

  const JFlat = new Float64Array(nEq * n);
  const J = new Array<Float64Array>(nEq);
  for (let i = 0; i < nEq; i++) J[i] = JFlat.subarray(i * n, (i + 1) * n);
  const JNextFlat = new Float64Array(nEq * n);
  const JNext = new Array<Float64Array>(nEq);
  for (let i = 0; i < nEq; i++) JNext[i] = JNextFlat.subarray(i * n, (i + 1) * n);
  const lagGradPrev = new Float64Array(n);
  const lagGradCurr = new Float64Array(n);
  const d = new Float64Array(n);

  evalConstraints(z, c);
  computeGrad(z, grad);
  computeJacobianAt(z, c, J);

  for (iter = 0; iter < maxIter; iter++) {
    let constraintViol = 0;
    let cL1 = 0;
    for (let i = 0; i < nEq; i++) {
      const absCi = Math.abs(c[i]!);
      constraintViol = Math.max(constraintViol, absCi);
      cL1 += absCi;
    }

    // Check KKT conditions with current multiplier estimates
    const kktResidualPre = computeKKTStationarity(z, grad, J, lambda);
    if (kktResidualPre < tol && constraintViol < tol) {
      converged = true;
      break;
    }

    // ── Solve QP subproblem ──
    // min  grad'·d + 0.5·d'·H·d
    // s.t. c + J·d = 0
    //      lb - z ≤ d ≤ ub - z
    //
    // Solve the KKT system:
    //   [H   J'] [d     ]   [-grad]
    //   [J   0 ] [lambda] = [-c   ]

    if (!wasmSqpKktStep(n, nEq, H, JFlat, grad, c, z, lb, ub, d, lambda)) {
      const kktSize = n + nEq;
      const KKT = new Float64Array(kktSize * kktSize);

      // Fill H block
      for (let i = 0; i < n; i++) {
        KKT.set(H.subarray(i * n, (i + 1) * n), i * kktSize);
      }
      // Fill J and J' blocks
      for (let i = 0; i < nEq; i++) {
        for (let j = 0; j < n; j++) {
          const val = J[i]![j]!;
          KKT[(n + i) * kktSize + j] = val;
          KKT[j * kktSize + (n + i)] = val;
        }
      }

      // RHS
      const rhs = new Float64Array(kktSize);
      for (let i = 0; i < n; i++) rhs[i] = -grad[i]!;
      for (let i = 0; i < nEq; i++) rhs[n + i] = -c[i]!;

      // Solve via LU
      const lu = luFactorFlat(KKT, kktSize);
      luSolveFlat(lu, rhs);

      d.set(rhs.subarray(0, n));
      // Update multiplier estimates from QP KKT solution
      for (let i = 0; i < nEq; i++) lambda[i] = rhs[n + i]!;

      // Project step onto box constraints
      for (let i = 0; i < n; i++) {
        const newZ = z[i]! + d[i]!;
        if (newZ < lb[i]!) d[i] = lb[i]! - z[i]!;
        if (newZ > ub[i]!) d[i] = ub[i]! - z[i]!;
      }
    }

    // Re-check KKT stationarity with updated QP multipliers
    const kktResidualPost = computeKKTStationarity(z, grad, J, lambda);
    if (kktResidualPost < tol && constraintViol < tol) {
      converged = true;
      break;
    }

    // Ensure penalty parameter mu dominates dual multiplier infinity-norm
    for (let i = 0; i < nEq; i++) {
      mu = Math.max(mu, Math.abs(lambda[i]!) + 1.0);
    }

    // ── Armijo backtracking line search on L1 exact merit function ──
    const m0 = cost + mu * cL1;
    let gradDotD = 0;
    for (let i = 0; i < n; i++) gradDotD += grad[i]! * d[i]!;
    const dirDeriv = gradDotD - mu * cL1;

    let alpha = 1.0;
    const zTrial = new Float64Array(n);
    while (alpha > MIN_ALPHA) {
      for (let i = 0; i < n; i++) {
        zTrial[i] = Math.max(lb[i]!, Math.min(ub[i]!, z[i]! + alpha * d[i]!));
      }
      const mTrial = meritFunction(zTrial);
      if (mTrial <= m0 + ARMIJO_C1 * alpha * dirDeriv) break;
      alpha *= 0.5;
    }

    // Save previous Lagrangian gradient at (z_k, lambda_{k+1}) for BFGS curvature
    gradPrev.set(grad);
    computeLagrangianGrad(gradPrev, J, lambda, lagGradPrev);

    // Take step
    for (let i = 0; i < n; i++) {
      z[i] = Math.max(lb[i]!, Math.min(ub[i]!, z[i]! + alpha * d[i]!));
    }

    cost = evalObjective(z);
    costHistory.push(cost);

    // Evaluate constraints, gradient, and Jacobian at new iterate z_{k+1}
    evalConstraints(z, c);
    computeGrad(z, grad);
    computeJacobianAt(z, c, JNext);
    computeLagrangianGrad(grad, JNext, lambda, lagGradCurr);

    JFlat.set(JNextFlat);

    // ── BFGS update using Lagrangian gradient difference ──
    const s = new Float64Array(n);
    const y = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      s[i] = alpha * d[i]!;
      y[i] = lagGradCurr[i]! - lagGradPrev[i]!;
    }

    if (!wasmSqpBfgsUpdate(n, H, s, y)) {
      const Hs = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        let sum = 0;
        const rowOff = i * n;
        for (let j = 0; j < n; j++) sum += H[rowOff + j]! * s[j]!;
        Hs[i] = sum;
      }
      let sHs = 0;
      let sy = 0;
      for (let i = 0; i < n; i++) {
        sHs += s[i]! * Hs[i]!;
        sy += s[i]! * y[i]!;
      }

      // Powell's damped BFGS modification to maintain positive definiteness
      if (sHs > 1e-12) {
        if (sy < 0.2 * sHs) {
          const theta = (0.8 * sHs) / (sHs - sy);
          sy = 0;
          for (let i = 0; i < n; i++) {
            y[i] = theta * y[i]! + (1 - theta) * Hs[i]!;
            sy += s[i]! * y[i]!;
          }
        }
        if (sy > 1e-12) {
          for (let i = 0; i < n; i++) {
            const rowOff = i * n;
            for (let j = 0; j < n; j++) {
              H[rowOff + j] = H[rowOff + j]! + (y[i]! * y[j]!) / sy - (Hs[i]! * Hs[j]!) / sHs;
            }
          }
        }
      }
    }

    // Increase penalty if constraints are not decreasing
    if (constraintViol > tol * 10) {
      mu = Math.min(mu * 1.5, 1e6);
    }
  }

  return { z, cost, iterations: iter, costHistory, converged };
}

// ── ModelicaOptimizer ──

export class ModelicaOptimizer {
  private dae: DAEBuilder;
  private simulator: ArenaSimulator;
  private problem: OptimizationProblem;

  constructor(dae: DAEBuilder, problem: OptimizationProblem) {
    this.dae = dae;
    this.simulator = new ArenaSimulator(dae);
    this.problem = problem;
  }

  /**
   * Solve the optimal control problem.
   *
   * If the problem contains random variables, it dispatches to the
   * stochastic optimization solvers (SAA or Progressive Hedging).
   */
  public solve(augmentedLagrangian?: {
    multipliers: Map<string, number[]>;
    consensus: Map<string, number[]>;
    rho: number;
  }): OptimizationResult {
    // ── Stochastic Optimization Dispatch ──
    if (this.problem.randomVariables && this.problem.randomVariables.length > 0) {
      if (this.problem.robustMethod === "distributionally-robust" || augmentedLagrangian) {
        // Use Progressive Hedging (augmentedLagrangian is passed during PH iterations)
        if (!augmentedLagrangian) {
          const ph = new ProgressiveHedging();
          const { randomVariables: _randomVariables, ...baseProblem } = this.problem;
          const msProblem: MultiStageStochasticProblem = {
            stages: [
              { variables: this.problem.controls, ...(this.problem.method ? { method: this.problem.method } : {}) },
            ],
            scenarios: [], // Will be generated by PH
            weights: [],
          };
          return ph.solve(
            msProblem,
            (bp, overrides, aug) => {
              const subSolver = new ModelicaOptimizer(this.dae, {
                ...bp,
                parameterOverrides: overrides,
              });
              return subSolver.solve(aug);
            },
            baseProblem,
          );
        }
      } else {
        // Default to Sample Average Approximation for expected-value, chance-constrained, CVaR
        // Only run SAA if we're not already inside a PH subproblem loop (augmentedLagrangian is undefined)
        if (!augmentedLagrangian) {
          const saa = new SampleAverageApproximation();
          const {
            randomVariables: _randomVariables,
            monteCarloOptions: _monteCarloOptions,
            ...baseProblem
          } = this.problem;
          const sp: StochasticProblem = {
            baseProblem,
            randomVariables: this.problem.randomVariables,
            ...(this.problem.monteCarloOptions ? { monteCarloOptions: this.problem.monteCarloOptions } : {}),
          };
          return saa.solve(sp, (bp, overrides) => {
            const subSolver = new ModelicaOptimizer(this.dae, {
              ...bp,
              parameterOverrides: overrides,
            });
            return subSolver.solve();
          });
        }
      }
    }

    // ── Deterministic NLP Construction ──
    const { startTime, stopTime, numIntervals, controls, controlBounds } = this.problem;
    const tol = this.problem.tolerance ?? 1e-6;
    const maxIter = this.problem.maxIterations ?? DEFAULT_MAX_ITER;

    // Prepare the simulator (causalize equations, build execution blocks)
    this.simulator.prepare();

    const stateNames: string[] = [];
    for (const varIdx of this.simulator.stateVars) {
      stateNames.push(this.dae.getVarName(varIdx));
    }
    const nStates = stateNames.length;
    const nControls = controls.length;
    const N = numIntervals;
    const nPoints = N + 1;
    const dt = (stopTime - startTime) / N;

    // Build time grid
    const tGrid: number[] = [];
    for (let k = 0; k <= N; k++) {
      tGrid.push(startTime + k * dt);
    }

    // Decision variable layout: [x₀, u₀, x₁, u₁, ..., xₙ, uₙ]
    const varsPerPoint = nStates + nControls;
    const nVars = nPoints * varsPerPoint;

    // Equality constraints: dynamics (trapezoidal collocation) at each interval
    // x_{k+1} - x_k - (dt/2)(f_k + f_{k+1}) = 0, for each state, each interval
    const nEqConstraints = N * nStates;

    // Build initial guess: simulate forward with midpoint controls
    const z0 = new Float64Array(nVars);

    // Resolve initial state values
    const paramEnv = new Map<string, number>();
    for (let i = 0; i < this.dae.varCount; i++) {
      if (this.dae.isVarRemoved(i)) continue;
      const v = this.dae.getVarVariability(i);
      if (v === Variability.Parameter || v === Variability.Constant) {
        paramEnv.set(this.dae.getVarName(i), this.dae.getVarStartValue(i));
      }
    }

    for (let i = 0; i < nStates; i++) {
      const name = stateNames[i]!;
      const varIdx = this.dae.getVarIdxByName(name);
      const initVal = varIdx >= 0 ? this.dae.getVarStartValue(varIdx) : 0;
      // Set initial states at all grid points (crude initial guess)
      for (let k = 0; k < nPoints; k++) {
        z0[k * varsPerPoint + i] = initVal;
      }
    }

    // Set initial controls to midpoint of bounds
    for (let j = 0; j < nControls; j++) {
      const name = controls[j]!;
      const bounds = controlBounds.get(name);
      const mid = bounds ? (bounds.min + bounds.max) / 2 : 0;
      for (let k = 0; k < nPoints; k++) {
        z0[k * varsPerPoint + nStates + j] = mid;
      }
    }

    // Build box constraints
    const lb = new Float64Array(nVars).fill(-1e10);
    const ub = new Float64Array(nVars).fill(1e10);

    // Apply control bounds
    for (let j = 0; j < nControls; j++) {
      const name = controls[j]!;
      const bounds = controlBounds.get(name);
      if (bounds) {
        for (let k = 0; k < nPoints; k++) {
          lb[k * varsPerPoint + nStates + j] = bounds.min;
          ub[k * varsPerPoint + nStates + j] = bounds.max;
        }
      }
    }

    // Fix initial state values (equality constraints via tight bounds)
    for (let i = 0; i < nStates; i++) {
      const initVal = z0[i]!;
      lb[i] = initVal;
      ub[i] = initVal;
    }

    // Apply external state-variable constraints (e.g., from SysML2 requirements)
    if (this.problem.stateConstraints) {
      for (const sc of this.problem.stateConstraints) {
        const stateIdx = stateNames.indexOf(sc.variable);
        if (stateIdx === -1) continue; // Variable not a state — skip

        // Apply at all grid points (except k=0 which is pinned by initial conditions)
        for (let k = 1; k < nPoints; k++) {
          const idx = k * varsPerPoint + stateIdx;
          if (sc.type === "<=") {
            ub[idx] = Math.min(ub[idx]!, sc.bound);
          } else {
            lb[idx] = Math.max(lb[idx]!, sc.bound);
          }
        }
      }
    }

    // Helper: extract state and control values at grid point k
    const getStateMap = (z: Float64Array, k: number): Map<string, number> => {
      const m = new Map<string, number>();
      for (let i = 0; i < nStates; i++) {
        m.set(stateNames[i]!, z[k * varsPerPoint + i]!);
      }
      return m;
    };

    const getControlMap = (z: Float64Array, k: number): Map<string, number> => {
      const m = new Map<string, number>();
      for (let j = 0; j < nControls; j++) {
        m.set(controls[j]!, z[k * varsPerPoint + nStates + j]!);
      }
      return m;
    };

    // Augmented Lagrangian penalty for Progressive Hedging consensus
    const evaluateAugmentedLagrangian = (z: Float64Array): number => {
      if (!augmentedLagrangian) return 0;
      let penalty = 0;
      const { multipliers, consensus, rho } = augmentedLagrangian;

      for (let j = 0; j < nControls; j++) {
        const name = controls[j]!;
        const w = multipliers.get(name);
        const xbar = consensus.get(name);
        if (!w || !xbar) continue;

        for (let k = 0; k < nPoints; k++) {
          const idx = k * varsPerPoint + nStates + j;
          const u_k = z[idx]!;
          const w_k = w[k] ?? 0;
          const xbar_k = xbar[k] ?? 0;
          const diff = u_k - xbar_k;

          penalty += w_k * diff + (rho / 2) * diff * diff;
        }
      }
      return penalty;
    };

    // Compile AD tape for arbitrary objective expression if ExprId handle is provided
    let objTape: StaticTapeBuilder | null = null;
    let objOutputIdx = -1;
    if (typeof this.problem.objective === "number") {
      objTape = new StaticTapeBuilder(this.dae.interner);
      objOutputIdx = objTape.addExpression(this.problem.objective, this.dae);
    }

    // Objective: trapezoidal integration of Lagrange cost
    const evalObjective = (z: Float64Array): number => {
      let cost = 0;
      for (let k = 0; k < nPoints; k++) {
        const uMap = getControlMap(z, k);
        let L = 0;
        if (objTape && objOutputIdx >= 0) {
          const pointMap = new Map<string, number>(getStateMap(z, k));
          for (const [uName, uVal] of uMap) pointMap.set(uName, uVal);
          const t = evaluateTapeForward(objTape, pointMap);
          L = t[objOutputIdx] ?? 0;
        } else {
          // Evaluate cost integrand: sum of u_i^2 (standard quadratic control cost)
          for (const [, uVal] of uMap) {
            L += uVal * uVal;
          }
        }
        const w = k === 0 || k === N ? 0.5 : 1.0;
        cost += w * dt * L;
      }
      cost += evaluateAugmentedLagrangian(z);
      return cost;
    };

    // Equality constraints: trapezoidal collocation dynamics
    const evalConstraints = (z: Float64Array, c: Float64Array): void => {
      for (let k = 0; k < N; k++) {
        const xk = getStateMap(z, k);
        const uk = getControlMap(z, k);
        const xk1 = getStateMap(z, k + 1);
        const uk1 = getControlMap(z, k + 1);

        const fk = this.simulator.evaluateRHS(tGrid[k]!, xk, uk);
        const fk1 = this.simulator.evaluateRHS(tGrid[k + 1]!, xk1, uk1);

        for (let i = 0; i < nStates; i++) {
          const name = stateNames[i]!;
          const xkVal = z[k * varsPerPoint + i]!;
          const xk1Val = z[(k + 1) * varsPerPoint + i]!;
          const fkVal = fk.get(name) ?? 0;
          const fk1Val = fk1.get(name) ?? 0;
          // Trapezoidal: x_{k+1} - x_k - (dt/2)(f_k + f_{k+1}) = 0
          c[k * nStates + i] = xk1Val - xkVal - (dt / 2) * (fkVal + fk1Val);
        }
      }
    };

    // Direct trapezoidal gradient computation (via reverse-mode AD or quadratic control)
    const evalGradient = (z: Float64Array, g: Float64Array): void => {
      g.fill(0);
      for (let k = 0; k < nPoints; k++) {
        const w = k === 0 || k === N ? 0.5 : 1.0;
        if (objTape && objOutputIdx >= 0) {
          const pointMap = new Map<string, number>(getStateMap(z, k));
          for (const [uName, uVal] of getControlMap(z, k)) pointMap.set(uName, uVal);
          const t = evaluateTapeForward(objTape, pointMap);
          const grads = evaluateTapeReverse(objTape, t, objOutputIdx);
          for (let i = 0; i < nStates; i++) {
            const sName = stateNames[i]!;
            const gVal = grads.get(sName) ?? 0;
            g[k * varsPerPoint + i] = g[k * varsPerPoint + i]! + w * dt * gVal;
          }
          for (let j = 0; j < nControls; j++) {
            const cName = controls[j]!;
            const gVal = grads.get(cName) ?? 0;
            g[k * varsPerPoint + nStates + j] = g[k * varsPerPoint + nStates + j]! + w * dt * gVal;
          }
        } else {
          for (let j = 0; j < nControls; j++) {
            const idx = k * varsPerPoint + nStates + j;
            const uVal = z[idx] ?? 0;
            // ∂(w * dt * u^2)/∂u = 2 * w * dt * u
            g[idx] = g[idx]! + 2 * w * dt * uVal;
          }
        }
      }
    };

    // AD-based constraint Jacobian using forward-mode AD through the model dynamics
    const evalJacobian = (z: Float64Array, J: Float64Array[]): void => {
      // All seed variable names: state names + control names
      const allSeeds = [...stateNames, ...controls];

      for (let k = 0; k < N; k++) {
        const xk = getStateMap(z, k);
        const uk = getControlMap(z, k);
        const xk1 = getStateMap(z, k + 1);
        const uk1 = getControlMap(z, k + 1);

        // Jacobians of f at grid points k and k+1
        const { J: Jk } = this.simulator.evaluateRHSWithJacobian(tGrid[k]!, xk, uk, allSeeds);
        const { J: Jk1 } = this.simulator.evaluateRHSWithJacobian(tGrid[k + 1]!, xk1, uk1, allSeeds);

        // Constraint: c_{k,i} = x_{k+1,i} - x_{k,i} - (dt/2)(f_{k,i} + f_{k+1,i}) = 0
        // ∂c_{k,i}/∂z_j:
        //   If z_j is x_{k,m}:    -δ_{im} - (dt/2)(∂f_k_i/∂x_m)
        //   If z_j is u_{k,m}:             - (dt/2)(∂f_k_i/∂u_m)
        //   If z_j is x_{k+1,m}:  +δ_{im} - (dt/2)(∂f_{k+1}_i/∂x_m)
        //   If z_j is u_{k+1,m}:           - (dt/2)(∂f_{k+1}_i/∂u_m)
        for (let i = 0; i < nStates; i++) {
          const stateName = stateNames[i]!;
          const row = k * nStates + i;
          const JkRow = Jk.get(stateName);
          const Jk1Row = Jk1.get(stateName);

          // Derivatives w.r.t. variables at grid point k
          for (let m = 0; m < nStates; m++) {
            const col = k * varsPerPoint + m;
            const dfk = JkRow?.get(stateNames[m]!) ?? 0;
            // -δ_{im} from -x_k term, -(dt/2)·∂f_k/∂x_m from dynamics
            J[row]![col] = -(m === i ? 1 : 0) - (dt / 2) * dfk;
          }
          for (let m = 0; m < nControls; m++) {
            const col = k * varsPerPoint + nStates + m;
            const dfk = JkRow?.get(controls[m]!) ?? 0;
            J[row]![col] = -(dt / 2) * dfk;
          }

          // Derivatives w.r.t. variables at grid point k+1
          for (let m = 0; m < nStates; m++) {
            const col = (k + 1) * varsPerPoint + m;
            const dfk1 = Jk1Row?.get(stateNames[m]!) ?? 0;
            // +δ_{im} from +x_{k+1} term, -(dt/2)·∂f_{k+1}/∂x_m from dynamics
            J[row]![col] = (m === i ? 1 : 0) - (dt / 2) * dfk1;
          }
          for (let m = 0; m < nControls; m++) {
            const col = (k + 1) * varsPerPoint + nStates + m;
            const dfk1 = Jk1Row?.get(controls[m]!) ?? 0;
            J[row]![col] = -(dt / 2) * dfk1;
          }
        }
      }
    };

    // Solve the NLP with AD-based gradient and Jacobian
    const result = sqpSolve(
      nVars,
      nEqConstraints,
      evalObjective,
      evalConstraints,
      lb,
      ub,
      z0,
      tol,
      maxIter,
      evalGradient,
      evalJacobian,
    );

    // Run one final simulation with the optimal controls to get the fine-grained state trajectories
    const optControls = new Map<string, number[]>();
    for (let j = 0; j < nControls; j++) {
      const name = controls[j]!;
      const uOpt = new Array<number>(nPoints);
      for (let k = 0; k < nPoints; k++) {
        uOpt[k] = result.z[k * varsPerPoint + nStates + j]!;
      }
      optControls.set(name, uOpt);
    }

    // Extract results
    const stateTrajectories = new Map<string, number[]>();
    const controlTrajectories = new Map<string, number[]>();

    const solverOpts = this.problem.solverOptions
      ? {
          solver: this.problem.solverOptions.integrator as "euler" | "rk4" | "dopri5" | "bdf" | "auto" | undefined,
          atol: this.problem.solverOptions.atol,
          rtol: this.problem.solverOptions.rtol,
        }
      : {};

    const currentStateOverrides = new Map<string, number>();
    for (let i = 0; i < nStates; i++) {
      const name = stateNames[i]!;
      currentStateOverrides.set(name, result.z[i]!);
      stateTrajectories.set(name, [result.z[i]!]);
    }

    for (let k = 0; k < N; k++) {
      const intervalParamOverrides = new Map<string, number>(this.problem.parameterOverrides ?? []);
      for (const name of controls) {
        intervalParamOverrides.set(name, optControls.get(name)![k]!);
      }

      const tStart = tGrid[k]!;
      const tEnd = tGrid[k + 1]!;
      const simResult = simulateArena(this.dae, {
        startTime: tStart,
        stopTime: tEnd,
        step: tEnd - tStart,
        numberOfIntervals: 1,
        parameterOverrides: intervalParamOverrides,
        initialStateOverrides: new Map<string, number>(currentStateOverrides),
        ...solverOpts,
      });

      const lastRow = simResult.y[simResult.y.length - 1] ?? [];
      for (let i = 0; i < nStates; i++) {
        const name = stateNames[i]!;
        const nextVal = lastRow[i] ?? result.z[(k + 1) * varsPerPoint + i]!;
        stateTrajectories.get(name)!.push(nextVal);
        currentStateOverrides.set(name, nextVal);
      }
    }

    for (let j = 0; j < nControls; j++) {
      const name = controls[j]!;
      const vals: number[] = [];
      for (let k = 0; k < nPoints; k++) {
        vals.push(result.z[k * varsPerPoint + nStates + j]!);
      }
      controlTrajectories.set(name, vals);
    }

    return {
      success: result.converged,
      cost: result.cost,
      iterations: result.iterations,
      t: tGrid,
      states: stateTrajectories,
      controls: controlTrajectories,
      costHistory: result.costHistory,
      messages: result.converged
        ? `Converged in ${result.iterations} iterations.`
        : `Did not converge after ${result.iterations} iterations (cost=${result.cost.toExponential(4)}).`,
    };
  }
}

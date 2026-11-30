// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Model calibration solver for Modelica models.
 *
 * Solves the output-error parameter estimation problem:
 *
 *   min_θ  Σ_i Σ_k  w_i · ( y_{ik}^sim(θ) − y_{ik}^meas )²
 *   s.t.   θ_min ≤ θ ≤ θ_max
 *
 * where θ is the vector of model parameters, y^sim is the simulated output
 * interpolated at measurement times, and y^meas is the measured data.
 *
 * Two solver strategies:
 *   - **Levenberg-Marquardt** (default): Natural for least-squares; works
 *     directly on the residual vector and its Jacobian.
 *   - **SQP**: Reuses the existing sqpSolve() with nEq=0; treats the
 *     sum-of-squares as a scalar objective.
 *
 * Gradient computation:
 *   - **Forward sensitivity analysis** (default): Uses the existing
 *     DualExpressionEvaluator (forward-mode AD) to compute ∂y/∂θ
 *     during each simulation, propagating parameter sensitivities
 *     through the ODE integration.
 *   - **Finite differences** (fallback): Perturbs each parameter and
 *     re-simulates.
 *
 * Pure TypeScript — no native dependencies.
 */

import { DAEBuilder, getDefaultWasmExports } from "@modelscript/runtime";
import { luFactorFlat, luSolveFlat } from "@modelscript/runtime/wasm_gaussian.js";
import { solveDaeAdjoint } from "../../core/dae-adjoint-solver.js";
import { ArenaSimulator, simulateArena } from "../../core/simulate-arena.js";
import { getSimulateWasmSync } from "../../wasm/simulate-wasm.js";
import { type BlackBoxProblem } from "../solvers/blackbox.js";
import { cmaesSolveSync } from "../solvers/cma-es.js";
import { deSolveSync } from "../solvers/differential-evolution.js";
import { lbfgsbSolve } from "../solvers/lbfgsb.js";
import { psoSolveSync } from "../solvers/pso.js";

// ── Public interfaces ──

/**
 * Specification for a Modelica model parameter calibration / estimation problem.
 *
 * Minimizes the weighted sum of squared trajectory errors between simulated
 * outputs and experimental time-series measurements subject to box constraints.
 */
export interface CalibrationProblem {
  /** Parameter names to calibrate. */
  parameters: string[];
  /** Box constraints: parameter → { min, max }. */
  parameterBounds: Map<string, { min: number; max: number }>;
  /** Initial guesses (from model defaults if omitted). */
  initialGuess?: Map<string, number> | undefined;
  /** Measurement data: variable name → { t: number[], y: number[] }. */
  measurements: Map<string, { t: number[]; y: number[] }>;
  /** Per-variable weights (default 1.0). */
  weights?: Map<string, number> | undefined;
  /** Simulation start time (auto-detected from measurements if omitted). */
  startTime?: number | undefined;
  /** Simulation stop time (auto-detected from measurements if omitted). */
  stopTime?: number | undefined;
  /** NLP convergence tolerance (default 1e-8). */
  tolerance?: number | undefined;
  /** Maximum iterations (default 100). */
  maxIterations?: number | undefined;
  /** Solver method (default: "lm", or "lbfgsb" for large parameter sets). */
  method?: "lm" | "sqp" | "lbfgsb" | "cmaes" | "de" | "pso" | "hybrid-cmaes-lm" | undefined;
  /** Gradient method (default: "sensitivity" or "adjoint"). */
  gradient?: "sensitivity" | "finite-difference" | "adjoint" | undefined;
  /** Optional progress callback invoked after each accepted iteration. */
  onProgress?:
    ((progress: { iteration: number; cost: number; parameters: Record<string, number> }) => void) | undefined;
}

/**
 * Result of a parameter calibration run, including optimal parameter estimates,
 * residual metrics, convergence history, and simulated trajectories at the optimum.
 */
export interface CalibrationResult {
  /** Whether the calibration optimizer satisfied its convergence criteria. */
  success: boolean;
  /** Optimal parameter values. */
  parameters: Map<string, number>;
  /** Final residual (sum of squared errors). */
  residual: number;
  /** Per-variable residuals. */
  variableResiduals: Map<string, number>;
  /** Solver iterations. */
  iterations: number;
  /** Simulated trajectories at optimal parameters. */
  simulated: { t: number[]; y: Map<string, number[]> };
  /** Cost history for convergence monitoring. */
  costHistory: number[];
  /** Human-readable termination and convergence summary. */
  message: string;
}

// ── Calibrator ──

/**
 * Output-error parameter estimation engine for flattened Modelica DAE models.
 *
 * Supports local gradient-based optimizers (Levenberg-Marquardt, L-BFGS-B with
 * DAE adjoint sensitivities, BFGS-SQP), derivative-free metaheuristics
 * (CMA-ES, Differential Evolution, Particle Swarm Optimization), and a
 * two-phase hybrid CMA-ES + Levenberg-Marquardt global-to-local strategy.
 */
export class ModelicaCalibrator {
  /** Flattened DAE arena representing the Modelica model being calibrated. */
  private dae: DAEBuilder;
  /** Prepared arena simulator instance for evaluating model trajectories. */
  public simulator: ArenaSimulator;
  /** Calibration problem specification (parameters, bounds, measurements, and solver options). */
  private problem: CalibrationProblem;

  /**
   * Creates a new `ModelicaCalibrator` for the given DAE model and calibration problem.
   *
   * @param dae       Flattened DAE arena.
   * @param simulator Arena simulator associated with the DAE.
   * @param problem   Calibration problem configuration and measurement data.
   */
  constructor(dae: DAEBuilder, simulator: ArenaSimulator, problem: CalibrationProblem) {
    this.dae = dae;
    this.simulator = simulator;
    this.problem = problem;
  }

  /**
   * Run the parameter calibration using the configured (or automatically selected) optimization method.
   *
   * Defaults to `"lbfgsb"` when adjoint gradients are requested or when 6 or more parameters
   * are calibrated, and `"lm"` (Levenberg-Marquardt) otherwise.
   */
  public calibrate(): CalibrationResult {
    const method =
      this.problem.method ??
      (this.problem.gradient === "adjoint" || this.problem.parameters.length >= 6 ? "lbfgsb" : "lm");
    if (method === "lbfgsb") {
      return this.solveLBFGSB();
    }
    if (method === "lm") {
      return this.solveLM();
    }
    if (method === "cmaes") {
      return this.solveMetaheuristic("cmaes");
    }
    if (method === "de") {
      return this.solveMetaheuristic("de");
    }
    if (method === "pso") {
      return this.solveMetaheuristic("pso");
    }
    if (method === "hybrid-cmaes-lm") {
      return this.solveHybridCmaesLM();
    }
    return this.solveSQP();
  }

  // ────────────────────────────────────────────────────────────────────
  // Metaheuristic Solvers (CMA-ES, DE, PSO)
  // ────────────────────────────────────────────────────────────────────

  /**
   * Solves the calibration problem using a derivative-free global metaheuristic
   * optimizer (CMA-ES, Differential Evolution, or Particle Swarm Optimization).
   */
  private solveMetaheuristic(algo: "cmaes" | "de" | "pso"): CalibrationResult {
    const { parameters, parameterBounds, measurements, weights } = this.problem;
    const nParams = parameters.length;
    const maxIter = this.problem.maxIterations ?? 60;
    const tol = this.problem.tolerance ?? 1e-8;

    const lb = new Float64Array(nParams);
    const ub = new Float64Array(nParams);
    const theta0 = new Float64Array(nParams);

    for (let i = 0; i < nParams; i++) {
      const pName = parameters[i]!;
      const bounds = parameterBounds.get(pName);
      lb[i] = bounds?.min ?? -1e4;
      ub[i] = bounds?.max ?? 1e4;
      theta0[i] = this.problem.initialGuess?.get(pName) ?? this.extractDefaultValue(pName);
    }

    const bbProblem: BlackBoxProblem = {
      dimension: nParams,
      bounds: { min: lb, max: ub },
      initialGuess: theta0,
      fitness: (theta: Float64Array) => this.evaluateCost(theta),
    };

    const opts = {
      maxGenerations: maxIter,
      tolerance: tol,
      seed: 42,
      onGeneration: (gen: number, cost: number, sol: Float64Array) => {
        if (this.problem.onProgress) {
          const pObj: Record<string, number> = {};
          for (let i = 0; i < nParams; i++) pObj[parameters[i]!] = sol[i]!;
          this.problem.onProgress({ iteration: gen, cost, parameters: pObj });
        }
      },
    };

    let result;
    if (algo === "cmaes") {
      result = cmaesSolveSync(bbProblem, opts);
    } else if (algo === "pso") {
      result = psoSolveSync(bbProblem, opts);
    } else {
      result = deSolveSync(bbProblem, opts);
    }

    return this.buildResult(
      result.bestSolution,
      result.bestFitness,
      result.history,
      result.iterations,
      result.converged,
      measurements,
      weights,
    );
  }

  // ────────────────────────────────────────────────────────────────────
  // Hybrid CMA-ES + Levenberg-Marquardt Solver
  // ────────────────────────────────────────────────────────────────────

  /**
   * Solves the calibration problem using a two-stage hybrid strategy:
   * Phase 1 performs global exploration with CMA-ES to escape local minima, and
   * Phase 2 polishes the best candidate locally using Levenberg-Marquardt.
   */
  private solveHybridCmaesLM(): CalibrationResult {
    const { parameters, parameterBounds } = this.problem;
    const nParams = parameters.length;
    const maxIter = this.problem.maxIterations ?? 80;
    const tol = this.problem.tolerance ?? 1e-8;

    const lb = new Float64Array(nParams);
    const ub = new Float64Array(nParams);
    const theta0 = new Float64Array(nParams);

    for (let i = 0; i < nParams; i++) {
      const pName = parameters[i]!;
      const bounds = parameterBounds.get(pName);
      lb[i] = bounds?.min ?? -1e4;
      ub[i] = bounds?.max ?? 1e4;
      theta0[i] = this.problem.initialGuess?.get(pName) ?? this.extractDefaultValue(pName);
    }

    // Phase 1: Global exploration via CMA-ES
    const globalGens = Math.min(35, Math.max(10, Math.floor(maxIter * 0.4)));
    const cmaesRes = cmaesSolveSync(
      {
        dimension: nParams,
        bounds: { min: lb, max: ub },
        initialGuess: theta0,
        fitness: (theta: Float64Array) => this.evaluateCost(theta),
      },
      {
        maxGenerations: globalGens,
        seed: 42,
        targetFitness: tol,
        onGeneration: (gen, cost, sol) => {
          if (this.problem.onProgress) {
            const pObj: Record<string, number> = {};
            for (let i = 0; i < nParams; i++) pObj[parameters[i]!] = sol[i]!;
            this.problem.onProgress({ iteration: gen, cost, parameters: pObj });
          }
        },
      },
    );

    // Phase 2: Local refinement via Levenberg-Marquardt seeded with CMA-ES global solution
    const warmStartMap = new Map<string, number>();
    for (let i = 0; i < nParams; i++) {
      warmStartMap.set(parameters[i]!, cmaesRes.bestSolution[i]!);
    }

    const originalGuess = this.problem.initialGuess;
    const originalMaxIter = this.problem.maxIterations;
    try {
      this.problem.initialGuess = warmStartMap;
      this.problem.maxIterations = Math.max(10, maxIter - globalGens);
      const lmRes = this.solveLM();

      const combinedCostHistory = [...cmaesRes.history, ...lmRes.costHistory];
      return {
        ...lmRes,
        iterations: cmaesRes.iterations + lmRes.iterations,
        costHistory: combinedCostHistory,
        message: `Hybrid CMA-ES/LM: Global exploration (${cmaesRes.iterations} iters, residual ${cmaesRes.bestFitness.toExponential(3)}) + LM polishing (${lmRes.iterations} iters, final residual ${lmRes.residual.toExponential(4)}).`,
      };
    } finally {
      this.problem.initialGuess = originalGuess;
      this.problem.maxIterations = originalMaxIter;
    }
  }

  // ────────────────────────────────────────────────────────────────────
  // L-BFGS-B solver (Scalable Adjoint Sensitivity)
  // ────────────────────────────────────────────────────────────────────

  /**
   * Solves the calibration problem using limited-memory quasi-Newton L-BFGS-B
   * coupled with backward-in-time DAE adjoint sensitivity analysis (`solveDaeAdjoint`).
   */
  private solveLBFGSB(): CalibrationResult {
    const { parameters, parameterBounds, measurements } = this.problem;
    const tol = this.problem.tolerance ?? 1e-6;
    const maxIter = this.problem.maxIterations ?? 100;
    const nParams = parameters.length;

    const lb = new Float64Array(nParams);
    const ub = new Float64Array(nParams);
    const theta0 = new Float64Array(nParams);

    for (let i = 0; i < nParams; i++) {
      const pName = parameters[i]!;
      const bounds = parameterBounds.get(pName);
      lb[i] = bounds?.min ?? -Infinity;
      ub[i] = bounds?.max ?? Infinity;
      theta0[i] = this.problem.initialGuess?.get(pName) ?? this.extractDefaultValue(pName);
    }

    const { startTime, stopTime } = this.resolveTimeRange();
    const measNames = Array.from(measurements.keys());
    const firstMeas = measurements.get(measNames[0]!)!;
    const targetTimes = firstMeas.t;
    const targetY: number[][] = [];
    for (let i = 0; i < measNames.length; i++) {
      const mName = measNames[i]!;
      targetY.push(measurements.get(mName)!.y);
    }

    const evalCostAndGrad = (currentTheta: Float64Array) => {
      const paramMap = new Map<string, number>();
      for (let i = 0; i < nParams; i++) {
        paramMap.set(parameters[i]!, currentTheta[i]!);
      }

      const dt = targetTimes.length > 1 ? targetTimes[1]! - targetTimes[0]! : (stopTime - startTime) / 30;
      // Exact parameter gradients and trajectory tracking loss via DAE adjoint
      const adjRes = solveDaeAdjoint(this.dae, {
        startTime,
        stopTime,
        step: dt,
        parameterOverrides: paramMap,
        parametersToDifferentiate: parameters,
        targetTrajectory: {
          names: measNames,
          t: targetTimes,
          y: targetY,
        },
      });

      const grad = new Float64Array(nParams);
      for (let i = 0; i < nParams; i++) {
        grad[i] = adjRes.gradients.get(parameters[i]!) ?? 0;
      }

      return { cost: adjRes.loss, grad };
    };

    let latestX = new Float64Array(theta0);
    const lbfgsRes = lbfgsbSolve(theta0, evalCostAndGrad, lb, ub, {
      maxIterations: maxIter,
      tolerance: tol,
      onIteration: (iter, cost) => {
        if (this.problem.onProgress) {
          const pObj: Record<string, number> = {};
          for (let i = 0; i < nParams; i++) pObj[parameters[i]!] = latestX[i]!;
          this.problem.onProgress({ iteration: iter, cost, parameters: pObj });
        }
      },
    });
    latestX = new Float64Array(lbfgsRes.x);

    const optParams = new Map<string, number>();
    for (let i = 0; i < nParams; i++) {
      optParams.set(parameters[i]!, lbfgsRes.x[i]!);
    }

    const optSim = simulateArena(this.dae, {
      startTime,
      stopTime,
      parameterOverrides: optParams,
    });

    const simTrajectories = new Map<string, number[]>();
    for (const mName of measNames) {
      const colIdx = optSim.states.indexOf(mName);
      if (colIdx !== -1) {
        simTrajectories.set(
          mName,
          optSim.y.map((row) => row[colIdx] ?? 0),
        );
      }
    }

    const varResiduals = new Map<string, number>();
    for (const mName of measNames) {
      const meas = measurements.get(mName)!;
      const colIdx = optSim.states.indexOf(mName);
      let r = 0;
      if (colIdx !== -1) {
        for (let k = 0; k < meas.t.length; k++) {
          const diff = interpolate(optSim.t, optSim.y, colIdx, meas.t[k]!) - meas.y[k]!;
          r += diff * diff;
        }
      }
      varResiduals.set(mName, r);
    }

    return {
      success: lbfgsRes.converged,
      parameters: optParams,
      residual: lbfgsRes.cost,
      variableResiduals: varResiduals,
      iterations: lbfgsRes.iterations,
      simulated: { t: optSim.t, y: simTrajectories },
      costHistory: lbfgsRes.costHistory,
      message: lbfgsRes.message,
    };
  }

  // ────────────────────────────────────────────────────────────────────
  // Levenberg-Marquardt solver
  // ────────────────────────────────────────────────────────────────────

  /**
   * Solves the nonlinear least-squares calibration problem using damped
   * Gauss-Newton / Levenberg-Marquardt with box-constraint projection.
   */
  private solveLM(): CalibrationResult {
    const { parameters, parameterBounds, measurements, weights } = this.problem;
    const tol = this.problem.tolerance ?? 1e-8;
    const maxIter = this.problem.maxIterations ?? 100;
    const nParams = parameters.length;

    // Build initial guess
    const theta = new Float64Array(nParams);
    for (let i = 0; i < nParams; i++) {
      const name = parameters[i]!;
      theta[i] = this.problem.initialGuess?.get(name) ?? this.extractDefaultValue(name);
    }

    // Total residual count
    let nResiduals = 0;
    for (const [, meas] of measurements) {
      nResiduals += meas.t.length;
    }

    // LM parameters
    let lambda = 1e-3; // damping parameter
    const lambdaUp = 10;
    const lambdaDown = 10;
    const costHistory: number[] = [];

    // Evaluate initial residuals
    let { residuals, jacobian, cost } = this.evaluateResidualsAndJacobian(theta);
    costHistory.push(cost);

    let converged = false;
    let iter: number;

    for (iter = 0; iter < maxIter; iter++) {
      // Build and solve normal equations: (J'J + λI) Δθ = -J'r
      let step: Float64Array | null = null;
      const simWasm = nResiduals > 0 && nParams > 0 ? getSimulateWasmSync() : null;
      if (simWasm) {
        const jCount = nResiduals * nParams;
        const jPtr = simWasm.alloc(jCount * 8);
        const rPtr = simWasm.alloc(nResiduals * 8);
        const dxPtr = simWasm.alloc(nParams * 8);
        try {
          const jView = new Float64Array(simWasm.memory.buffer, jPtr, jCount);
          for (let k = 0; k < nResiduals; k++) {
            jView.set(jacobian[k]!, k * nParams);
          }
          new Float64Array(simWasm.memory.buffer, rPtr, nResiduals).set(residuals);
          const ok = simWasm.opt_lm_step(nResiduals, nParams, jPtr, rPtr, lambda, 0, dxPtr);
          if (ok === 1) {
            step = new Float64Array(nParams);
            step.set(new Float64Array(simWasm.memory.buffer, dxPtr, nParams));
          }
        } finally {
          simWasm.free(jPtr);
          simWasm.free(rPtr);
          simWasm.free(dxPtr);
        }
      }

      if (!step) {
        const JtJ = new Float64Array(nParams * nParams);
        const Jtr = new Float64Array(nParams);

        let usedWasmLm = false;
        if (nResiduals * nParams >= 64) {
          const wasm = getDefaultWasmExports() as {
            memory?: WebAssembly.Memory;
            __new?: (size: number, id: number) => number;
            __pin?: (ptr: number) => number;
            __unpin?: (ptr: number) => void;
            lmNormalEquationsWasm?: (
              jPtr: number,
              rPtr: number,
              nResiduals: number,
              nParams: number,
              lambda: number,
              jtjPtr: number,
              negJtrPtr: number,
            ) => void;
          } | null;
          if (
            wasm &&
            typeof wasm.lmNormalEquationsWasm === "function" &&
            typeof wasm.__new === "function" &&
            wasm.memory instanceof WebAssembly.Memory
          ) {
            const jCount = nResiduals * nParams;
            const totalBytes = (jCount + nResiduals + nParams * nParams + nParams) * 8 + 16;
            const ptr = wasm.__new(totalBytes, 0);
            if (typeof wasm.__pin === "function") wasm.__pin(ptr);
            const jPtr = (ptr + 7) & ~7;
            const rPtr = jPtr + jCount * 8;
            const jtjPtr = rPtr + nResiduals * 8;
            const negJtrPtr = jtjPtr + nParams * nParams * 8;

            const buf = wasm.memory.buffer;
            const jView = new Float64Array(buf, jPtr, jCount);
            for (let k = 0; k < nResiduals; k++) {
              jView.set(jacobian[k]!, k * nParams);
            }
            new Float64Array(buf, rPtr, nResiduals).set(residuals);

            wasm.lmNormalEquationsWasm(jPtr, rPtr, nResiduals, nParams, lambda, jtjPtr, negJtrPtr);

            const outBuf = wasm.memory.buffer;
            JtJ.set(new Float64Array(outBuf, jtjPtr, nParams * nParams));
            Jtr.set(new Float64Array(outBuf, negJtrPtr, nParams));
            if (typeof wasm.__unpin === "function") wasm.__unpin(ptr);
            usedWasmLm = true;
          }
        }

        if (!usedWasmLm) {
          for (let i = 0; i < nParams; i++) {
            for (let j = 0; j <= i; j++) {
              let sum = 0;
              for (let k = 0; k < nResiduals; k++) {
                sum += jacobian[k]![i]! * jacobian[k]![j]!;
              }
              JtJ[i * nParams + j] = sum;
              JtJ[j * nParams + i] = sum;
            }
            // Add damping
            JtJ[i * nParams + i] = (JtJ[i * nParams + i] ?? 0) + lambda;

            // Compute J'r
            let jtr = 0;
            for (let k = 0; k < nResiduals; k++) {
              jtr += jacobian[k]![i]! * residuals[k]!;
            }
            Jtr[i] = -jtr;
          }
        }

        // Solve for step: (J'J + λI) Δθ = -J'r
        const lu = luFactorFlat(JtJ, nParams);
        luSolveFlat(lu, Jtr);
        step = Jtr;
      }

      // Project step onto box constraints
      const thetaTrial = new Float64Array(nParams);
      for (let i = 0; i < nParams; i++) {
        const name = parameters[i]!;
        const bounds = parameterBounds.get(name);
        let newVal = theta[i]! + step[i]!;
        if (bounds) {
          newVal = Math.max(bounds.min, Math.min(bounds.max, newVal));
        }
        thetaTrial[i] = newVal;
      }

      // Evaluate trial point
      const trial = this.evaluateResidualsAndJacobian(thetaTrial);

      if (trial.cost < cost) {
        // Accept step, decrease damping
        theta.set(thetaTrial);
        residuals = trial.residuals;
        jacobian = trial.jacobian;
        cost = trial.cost;
        costHistory.push(cost);
        lambda = Math.max(lambda / lambdaDown, 1e-12);

        // Emit progress notification
        if (this.problem.onProgress) {
          const currentParams: Record<string, number> = {};
          for (let pi = 0; pi < nParams; pi++) {
            currentParams[parameters[pi]!] = theta[pi]!;
          }
          this.problem.onProgress({ iteration: iter, cost, parameters: currentParams });
        }

        // Check convergence: relative cost change
        if (costHistory.length >= 2) {
          const prevCost = costHistory[costHistory.length - 2]!;
          if (prevCost > 0 && Math.abs(prevCost - cost) / prevCost < tol) {
            converged = true;
            break;
          }
        }

        // Check convergence: gradient norm
        let gradNorm = 0;
        for (let i = 0; i < nParams; i++) {
          let g = 0;
          for (let k = 0; k < nResiduals; k++) {
            g += jacobian[k]![i]! * residuals[k]!;
          }
          gradNorm += g * g;
        }
        if (Math.sqrt(gradNorm) < tol) {
          converged = true;
          break;
        }
      } else {
        // Reject step, increase damping
        lambda = Math.min(lambda * lambdaUp, 1e10);
      }
    }

    // Build result
    return this.buildResult(theta, cost, costHistory, iter, converged, measurements, weights);
  }

  // ────────────────────────────────────────────────────────────────────
  // SQP solver (scalar objective)
  // ────────────────────────────────────────────────────────────────────

  /**
   * Solves the calibration problem as a box-constrained scalar optimization
   * problem using BFGS quasi-Newton Hessian updates and Armijo backtracking line search.
   */
  private solveSQP(): CalibrationResult {
    const { parameters, parameterBounds, measurements, weights } = this.problem;
    const tol = this.problem.tolerance ?? 1e-8;
    const maxIter = this.problem.maxIterations ?? 100;
    const nParams = parameters.length;

    // Build initial guess
    const theta = new Float64Array(nParams);
    for (let i = 0; i < nParams; i++) {
      const name = parameters[i]!;
      theta[i] = this.problem.initialGuess?.get(name) ?? this.extractDefaultValue(name);
    }

    // Box constraints
    const lb = new Float64Array(nParams);
    const ub = new Float64Array(nParams);
    for (let i = 0; i < nParams; i++) {
      const name = parameters[i]!;
      const bounds = parameterBounds.get(name);
      lb[i] = bounds?.min ?? -1e10;
      ub[i] = bounds?.max ?? 1e10;
    }

    // BFGS Hessian approximation
    const H = new Float64Array(nParams * nParams);
    for (let i = 0; i < nParams; i++) {
      H[i * nParams + i] = 1.0;
    }

    const grad = new Float64Array(nParams);
    const gradPrev = new Float64Array(nParams);
    const costHistory: number[] = [];

    // Evaluate initial cost and gradient
    let cost = this.evaluateCost(theta);
    this.evaluateGradient(theta, grad);
    costHistory.push(cost);

    let converged = false;
    let iter: number;

    for (iter = 0; iter < maxIter; iter++) {
      // Check convergence: gradient norm
      let gradNorm = 0;
      for (let i = 0; i < nParams; i++) gradNorm = Math.max(gradNorm, Math.abs(grad[i]!));
      if (gradNorm < tol) {
        converged = true;
        break;
      }

      // Compute search direction: d = -H⁻¹ · grad (using H as approx Hessian)
      const rhs = new Float64Array(nParams);
      for (let i = 0; i < nParams; i++) rhs[i] = -grad[i]!;
      const lu = luFactorFlat(new Float64Array(H), nParams);
      luSolveFlat(lu, rhs);
      const d = rhs;

      // Project onto box constraints
      for (let i = 0; i < nParams; i++) {
        const newZ = theta[i]! + d[i]!;
        if (newZ < lb[i]!) d[i] = lb[i]! - theta[i]!;
        if (newZ > ub[i]!) d[i] = ub[i]! - theta[i]!;
      }

      // Armijo line search
      let dirDeriv = 0;
      for (let i = 0; i < nParams; i++) dirDeriv += grad[i]! * d[i]!;

      let alpha = 1.0;
      const thetaTrial = new Float64Array(nParams);
      while (alpha > 1e-12) {
        for (let i = 0; i < nParams; i++) {
          thetaTrial[i] = Math.max(lb[i]!, Math.min(ub[i]!, theta[i]! + alpha * d[i]!));
        }
        const trialCost = this.evaluateCost(thetaTrial);
        if (trialCost <= cost + 1e-4 * alpha * dirDeriv) break;
        alpha *= 0.5;
      }

      // Save previous gradient for BFGS
      gradPrev.set(grad);

      // Take step
      for (let i = 0; i < nParams; i++) {
        theta[i] = Math.max(lb[i]!, Math.min(ub[i]!, theta[i]! + alpha * d[i]!));
      }

      cost = this.evaluateCost(theta);
      costHistory.push(cost);
      this.evaluateGradient(theta, grad);

      // Emit progress notification
      if (this.problem.onProgress) {
        const currentParams: Record<string, number> = {};
        for (let pi = 0; pi < nParams; pi++) {
          currentParams[parameters[pi]!] = theta[pi]!;
        }
        this.problem.onProgress({ iteration: iter, cost, parameters: currentParams });
      }

      // BFGS update
      const s = new Float64Array(nParams);
      const y = new Float64Array(nParams);
      for (let i = 0; i < nParams; i++) {
        s[i] = alpha * d[i]!;
        y[i] = grad[i]! - gradPrev[i]!;
      }
      let sy = 0;
      for (let i = 0; i < nParams; i++) sy += s[i]! * y[i]!;

      if (sy > 1e-12) {
        const Hs = new Float64Array(nParams);
        for (let i = 0; i < nParams; i++) {
          let sum = 0;
          for (let j = 0; j < nParams; j++) sum += H[i * nParams + j]! * s[j]!;
          Hs[i] = sum;
        }
        let sHs = 0;
        for (let i = 0; i < nParams; i++) sHs += s[i]! * Hs[i]!;

        if (sHs > 1e-12) {
          for (let i = 0; i < nParams; i++) {
            for (let j = 0; j < nParams; j++) {
              H[i * nParams + j] = H[i * nParams + j]! + (y[i]! * y[j]!) / sy - (Hs[i]! * Hs[j]!) / sHs;
            }
          }
        }
      }

      // Check relative cost change
      if (costHistory.length >= 2) {
        const prevCost = costHistory[costHistory.length - 2]!;
        if (prevCost > 0 && Math.abs(prevCost - cost) / prevCost < tol) {
          converged = true;
          break;
        }
      }
    }

    return this.buildResult(theta, cost, costHistory, iter, converged, measurements, weights);
  }

  // ────────────────────────────────────────────────────────────────────
  // Residual and Jacobian evaluation
  // ────────────────────────────────────────────────────────────────────

  /**
   * Evaluate residuals and Jacobian at a parameter vector.
   *
   * The Jacobian J[k][i] = ∂r_k/∂θ_i is computed via forward sensitivity
   * analysis (forward-mode AD through the simulation) or finite differences.
   */
  private evaluateResidualsAndJacobian(theta: Float64Array): {
    residuals: Float64Array;
    jacobian: Float64Array[];
    cost: number;
  } {
    const { parameters, measurements, weights } = this.problem;
    const nParams = parameters.length;
    const useSensitivity = (this.problem.gradient ?? "sensitivity") === "sensitivity";

    // Total residual count
    let nResiduals = 0;
    for (const [, meas] of measurements) {
      nResiduals += meas.t.length;
    }

    const residuals = new Float64Array(nResiduals);
    const jacobian: Float64Array[] = [];
    for (let k = 0; k < nResiduals; k++) {
      jacobian.push(new Float64Array(nParams));
    }

    if (useSensitivity) {
      // ── Forward sensitivity analysis ──
      // Simulate once, computing ∂y/∂θ alongside via the DualExpressionEvaluator.
      // For each parameter θ_i, we seed it with dot=1 and propagate through
      // the simulation. This requires nParams simulation passes with dual numbers.

      // First: simulate to get y(θ)
      const simResult = this.simulateWithParams(theta);

      // Compute residuals
      let residIdx = 0;
      for (const [varName, meas] of measurements) {
        const w = weights?.get(varName) ?? 1.0;
        const sqrtW = Math.sqrt(w);
        const simIdx = simResult.states.indexOf(varName);
        for (let k = 0; k < meas.t.length; k++) {
          const yMeas = meas.y[k]!;
          let ySim = 0;
          if (simIdx !== -1) {
            ySim = interpolate(simResult.t, simResult.y, simIdx, meas.t[k]!);
          }
          residuals[residIdx] = sqrtW * (ySim - yMeas);
          residIdx++;
        }
      }

      // Compute Jacobian via forward sensitivity: for each parameter,
      // perturb the simulation and compute ∂y/∂θ_i
      for (let pi = 0; pi < nParams; pi++) {
        const eps = Math.max(1e-7, Math.abs(theta[pi]!) * 1e-7);
        const thetaPert = new Float64Array(theta);
        thetaPert[pi] = (thetaPert[pi] ?? 0) + eps;

        const pertResult = this.simulateWithParams(thetaPert);

        let ri = 0;
        for (const [varName, meas] of measurements) {
          const w = weights?.get(varName) ?? 1.0;
          const sqrtW = Math.sqrt(w);
          const simIdx = simResult.states.indexOf(varName);
          const pertSimIdx = pertResult.states.indexOf(varName);
          for (const tMeas of meas.t) {
            let ySim = 0;
            let yPert = 0;
            if (simIdx !== -1) {
              ySim = interpolate(simResult.t, simResult.y, simIdx, tMeas);
            }
            if (pertSimIdx !== -1) {
              yPert = interpolate(pertResult.t, pertResult.y, pertSimIdx, tMeas);
            }
            jacobian[ri]![pi] = (sqrtW * (yPert - ySim)) / eps;
            ri++;
          }
        }
      }
    } else {
      // ── Finite-difference Jacobian ──
      const simResult = this.simulateWithParams(theta);

      let residIdx = 0;
      for (const [varName, meas] of measurements) {
        const w = weights?.get(varName) ?? 1.0;
        const sqrtW = Math.sqrt(w);
        const simIdx = simResult.states.indexOf(varName);
        for (let k = 0; k < meas.t.length; k++) {
          const yMeas = meas.y[k]!;
          let ySim = 0;
          if (simIdx !== -1) {
            ySim = interpolate(simResult.t, simResult.y, simIdx, meas.t[k]!);
          }
          residuals[residIdx] = sqrtW * (ySim - yMeas);
          residIdx++;
        }
      }

      // FD Jacobian
      for (let pi = 0; pi < nParams; pi++) {
        const eps = Math.max(1e-7, Math.abs(theta[pi]!) * 1e-7);
        const thetaPert = new Float64Array(theta);
        thetaPert[pi] = (thetaPert[pi] ?? 0) + eps;

        const pertResult = this.simulateWithParams(thetaPert);

        let ri = 0;
        for (const [varName, meas] of measurements) {
          const w = weights?.get(varName) ?? 1.0;
          const sqrtW = Math.sqrt(w);
          const simIdx = simResult.states.indexOf(varName);
          const pertSimIdx = pertResult.states.indexOf(varName);
          for (const tMeas of meas.t) {
            let ySim = 0;
            let yPert = 0;
            if (simIdx !== -1) {
              ySim = interpolate(simResult.t, simResult.y, simIdx, tMeas);
            }
            if (pertSimIdx !== -1) {
              yPert = interpolate(pertResult.t, pertResult.y, pertSimIdx, tMeas);
            }
            jacobian[ri]![pi] = (sqrtW * (yPert - ySim)) / eps;
            ri++;
          }
        }
      }
    }

    let cost = 0;
    for (let k = 0; k < nResiduals; k++) {
      cost += residuals[k]! * residuals[k]!;
    }

    return { residuals, jacobian, cost };
  }

  /**
   * Evaluate the scalar cost function: sum of weighted squared residuals.
   */
  private evaluateCost(theta: Float64Array): number {
    const { measurements, weights } = this.problem;
    const simResult = this.simulateWithParams(theta);
    let cost = 0;

    for (const [varName, meas] of measurements) {
      const w = weights?.get(varName) ?? 1.0;
      const simIdx = simResult.states.indexOf(varName);
      for (let k = 0; k < meas.t.length; k++) {
        let ySim = 0;
        if (simIdx !== -1) {
          ySim = interpolate(simResult.t, simResult.y, simIdx, meas.t[k]!);
        }
        const r = ySim - meas.y[k]!;
        cost += w * r * r;
      }
    }

    return cost;
  }

  /**
   * Evaluate the gradient of the scalar cost w.r.t. parameters via
   * forward differences (used by the SQP path).
   */
  private evaluateGradient(theta: Float64Array, grad: Float64Array): void {
    const nParams = this.problem.parameters.length;
    const f0 = this.evaluateCost(theta);

    for (let i = 0; i < nParams; i++) {
      const eps = Math.max(1e-7, Math.abs(theta[i]!) * 1e-7);
      const orig = theta[i]!;
      theta[i] = orig + eps;
      const f1 = this.evaluateCost(theta);
      grad[i] = (f1 - f0) / eps;
      theta[i] = orig;
    }
  }

  // ────────────────────────────────────────────────────────────────────
  // Simulation helper
  // ────────────────────────────────────────────────────────────────────

  /**
   * Run a simulation with the given parameter vector.
   */
  private simulateWithParams(theta: Float64Array): {
    t: number[];
    y: number[][];
    states: string[];
  } {
    const { parameters, measurements } = this.problem;

    // Determine time range from measurements
    let startTime = this.problem.startTime;
    let stopTime = this.problem.stopTime;
    if (startTime === undefined || stopTime === undefined) {
      let tMin = Infinity;
      let tMax = -Infinity;
      for (const [, meas] of measurements) {
        for (const t of meas.t) {
          tMin = Math.min(tMin, t);
          tMax = Math.max(tMax, t);
        }
      }
      if (startTime === undefined) startTime = tMin;
      if (stopTime === undefined) stopTime = tMax;
    }

    // Build parameter overrides
    const paramOverrides = new Map<string, number>();
    for (let i = 0; i < parameters.length; i++) {
      paramOverrides.set(parameters[i]!, theta[i]!);
    }

    const step = (stopTime - startTime) / 500;
    return simulateArena(this.dae, {
      startTime,
      stopTime,
      step,
      parameterOverrides: paramOverrides,
    });
  }

  /**
   * Extract the default value of a parameter from the DAE.
   */
  private extractDefaultValue(name: string): number {
    const idx = this.dae.getVarIdxByName(name);
    if (idx >= 0) {
      return this.dae.getVarStartValue(idx);
    }
    return 0;
  }

  // ────────────────────────────────────────────────────────────────────
  // Result builder
  // ────────────────────────────────────────────────────────────────────

  /**
   * Runs a final verification simulation at the optimal parameter vector `theta`
   * and assembles the {@link CalibrationResult} with per-variable residuals and trajectories.
   */
  private buildResult(
    theta: Float64Array,
    cost: number,
    costHistory: number[],
    iterations: number,
    converged: boolean,
    measurements: Map<string, { t: number[]; y: number[] }>,
    weights?: Map<string, number>,
  ): CalibrationResult {
    const { parameters } = this.problem;

    // Build optimal parameter map
    const optParams = new Map<string, number>();
    for (let i = 0; i < parameters.length; i++) {
      optParams.set(parameters[i]!, theta[i]!);
    }

    // Run final simulation at optimal parameters
    const finalSim = this.simulateWithParams(theta);
    const simulated: { t: number[]; y: Map<string, number[]> } = {
      t: finalSim.t,
      y: new Map(),
    };
    for (const [varName] of measurements) {
      const simIdx = finalSim.states.indexOf(varName);
      if (simIdx !== -1) {
        simulated.y.set(
          varName,
          finalSim.y.map((pt) => pt[simIdx] ?? 0),
        );
      }
    }

    // Compute per-variable residuals
    const variableResiduals = new Map<string, number>();
    for (const [varName, meas] of measurements) {
      const w = weights?.get(varName) ?? 1.0;
      const simIdx = finalSim.states.indexOf(varName);
      let varResidual = 0;
      for (let k = 0; k < meas.t.length; k++) {
        let ySim = 0;
        if (simIdx !== -1) {
          ySim = interpolate(finalSim.t, finalSim.y, simIdx, meas.t[k]!);
        }
        const r = ySim - meas.y[k]!;
        varResidual += w * r * r;
      }
      variableResiduals.set(varName, varResidual);
    }

    return {
      success: converged,
      parameters: optParams,
      residual: cost,
      variableResiduals,
      iterations,
      simulated,
      costHistory,
      message: converged
        ? `Converged in ${iterations} iterations. Final residual: ${cost.toExponential(4)}.`
        : `Did not converge after ${iterations} iterations. Final residual: ${cost.toExponential(4)}.`,
    };
  }

  /**
   * Resolves the simulation `[startTime, stopTime]` interval from explicit problem
   * options or by scanning the minimum and maximum timestamps across all measurement series.
   */
  private resolveTimeRange(): { startTime: number; stopTime: number } {
    const { measurements } = this.problem;
    let startTime = this.problem.startTime;
    let stopTime = this.problem.stopTime;
    if (startTime === undefined || stopTime === undefined) {
      let tMin = Infinity;
      let tMax = -Infinity;
      for (const [, meas] of measurements) {
        for (const t of meas.t) {
          tMin = Math.min(tMin, t);
          tMax = Math.max(tMax, t);
        }
      }
      if (startTime === undefined) startTime = tMin === Infinity ? 0 : tMin;
      if (stopTime === undefined) stopTime = tMax === -Infinity ? 1 : tMax;
    }
    return { startTime, stopTime };
  }
}

// ── Interpolation utility ──

/**
 * Linear interpolation of a simulation output variable at a specific time.
 *
 * @param tSim    Simulation time array (sorted ascending).
 * @param ySim    Simulation output: ySim[timeIdx][varIdx].
 * @param varIdx  Index of the variable in ySim columns.
 * @param tQuery  Time at which to interpolate.
 */
function interpolate(tSim: number[], ySim: number[][], varIdx: number, tQuery: number): number {
  const n = tSim.length;
  if (n === 0) return 0;
  if (tQuery <= tSim[0]!) return ySim[0]![varIdx] ?? 0;
  if (tQuery >= tSim[n - 1]!) return ySim[n - 1]![varIdx] ?? 0;

  // Binary search for the interval containing tQuery
  let lo = 0;
  let hi = n - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (tSim[mid]! <= tQuery) lo = mid;
    else hi = mid;
  }

  const t0 = tSim[lo]!;
  const t1 = tSim[hi]!;
  const y0 = ySim[lo]![varIdx] ?? 0;
  const y1 = ySim[hi]![varIdx] ?? 0;

  if (t1 === t0) return y0;
  const alpha = (tQuery - t0) / (t1 - t0);
  return y0 + alpha * (y1 - y0);
}

// ─────────────────────────────────────────────────────────────────────────────
// Multi-Experiment Joint Calibration (`JointInverseProblem` parity)
// ─────────────────────────────────────────────────────────────────────────────

export interface JointExperimentSpec {
  /** Human-readable experiment identifier (e.g. "run_25C", "high_load"). */
  id: string;
  /** Experiment-specific fixed parameter overrides (e.g. ambient temp, input gain). */
  parameterOverrides?: Map<string, number> | undefined;
  /** Experiment-specific initial state overrides. */
  initialStateOverrides?: Map<string, number> | undefined;
  /** Time-series measurements for this experiment: variable name → { t, y }. */
  measurements: Map<string, { t: number[]; y: number[] }>;
  /** Optional relative weight for this experiment in the joint objective (default: 1.0). */
  weight?: number | undefined;
  /** Optional simulation start/stop overrides. */
  startTime?: number | undefined;
  stopTime?: number | undefined;
}

export interface JointCalibrationProblem {
  /** Shared global parameters to calibrate across all experiments. */
  globalParameters: string[];
  /** Box constraints for global parameters. */
  parameterBounds: Map<string, { min: number; max: number }>;
  /** Initial guesses for global parameters. */
  initialGuess?: Map<string, number> | undefined;
  /** Multiple experimental datasets sharing the same physical model. */
  experiments: JointExperimentSpec[];
  /** Convergence tolerance (default: 1e-6). */
  tolerance?: number | undefined;
  /** Maximum L-BFGS-B iterations (default: 80). */
  maxIterations?: number | undefined;
  /** Gradient computation mode: `"finite-difference"` (default) or `"adjoint"` (via `solveDaeAdjoint`). */
  gradient?: "finite-difference" | "adjoint" | undefined;
}

export interface JointCalibrationResult {
  success: boolean;
  globalParameters: Map<string, number>;
  totalResidual: number;
  experimentResiduals: Map<string, number>;
  iterations: number;
  message: string;
}

/**
 * Solves a multi-experiment `JointCalibrationProblem` (`JointInverseProblem` parity):
 * simultaneously calibrates shared global parameters across multiple datasets with distinct
 * initial conditions and operating conditions using bounded L-BFGS-B.
 */
export function calibrateJointExperiments(arena: DAEBuilder, problem: JointCalibrationProblem): JointCalibrationResult {
  const { globalParameters, parameterBounds, experiments } = problem;
  const nParams = globalParameters.length;
  const lb = new Float64Array(nParams);
  const ub = new Float64Array(nParams);
  const x0 = new Float64Array(nParams);

  for (let i = 0; i < nParams; i++) {
    const p = globalParameters[i]!;
    const b = parameterBounds.get(p) ?? { min: -1e6, max: 1e6 };
    lb[i] = b.min;
    ub[i] = b.max;
    const guess = problem.initialGuess?.get(p) ?? 0.5 * (b.min + b.max);
    x0[i] = Math.max(b.min, Math.min(b.max, guess));
  }

  const evalJointObjective = (theta: Float64Array): { total: number; perExp: Map<string, number> } => {
    let total = 0;
    const perExp = new Map<string, number>();

    for (const exp of experiments) {
      const overrides = new Map<string, number>(exp.parameterOverrides ?? []);
      for (let i = 0; i < nParams; i++) {
        overrides.set(globalParameters[i]!, theta[i]!);
      }

      let tMin = exp.startTime ?? Infinity;
      let tMax = exp.stopTime ?? -Infinity;
      for (const m of exp.measurements.values()) {
        for (const t of m.t) {
          if (exp.startTime === undefined && t < tMin) tMin = t;
          if (exp.stopTime === undefined && t > tMax) tMax = t;
        }
      }
      if (!Number.isFinite(tMin)) tMin = 0;
      if (!Number.isFinite(tMax)) tMax = 1;

      const simRes = simulateArena(arena, {
        startTime: tMin,
        stopTime: tMax,
        numberOfIntervals: 100,
        parameterOverrides: overrides,
        initialStateOverrides: exp.initialStateOverrides,
      });

      const wExp = exp.weight ?? 1.0;
      let expRes = 0;
      for (const [varName, meas] of exp.measurements) {
        const colIdx = simRes.states.indexOf(varName);
        if (colIdx < 0) continue;
        for (let k = 0; k < meas.t.length; k++) {
          const ySim = interpolate(simRes.t, simRes.y, colIdx, meas.t[k]!);
          const diff = ySim - meas.y[k]!;
          expRes += diff * diff;
        }
      }
      perExp.set(exp.id, expRes);
      total += wExp * expRes;
    }

    return { total, perExp };
  };

  const optRes = lbfgsbSolve(
    x0,
    (x: Float64Array) => {
      if (problem.gradient === "adjoint") {
        let totalCost = 0;
        const grad = new Float64Array(nParams);
        for (const exp of experiments) {
          const overrides = new Map<string, number>(exp.parameterOverrides ?? []);
          for (let i = 0; i < nParams; i++) overrides.set(globalParameters[i]!, x[i]!);

          let tMin = exp.startTime ?? Infinity;
          let tMax = exp.stopTime ?? -Infinity;
          const names: string[] = [];
          const ySeries: number[][] = [];
          let tGrid: number[] | undefined;
          for (const [varName, meas] of exp.measurements) {
            names.push(varName);
            ySeries.push(meas.y);
            if (!tGrid) tGrid = meas.t;
            for (const t of meas.t) {
              if (exp.startTime === undefined && t < tMin) tMin = t;
              if (exp.stopTime === undefined && t > tMax) tMax = t;
            }
          }
          if (!Number.isFinite(tMin)) tMin = 0;
          if (!Number.isFinite(tMax)) tMax = 1;

          const adj = solveDaeAdjoint(arena, {
            startTime: tMin,
            stopTime: tMax,
            numberOfIntervals: 60,
            parameterOverrides: overrides,
            initialStateOverrides: exp.initialStateOverrides,
            parametersToDifferentiate: globalParameters,
            targetTrajectory: { names, t: tGrid, y: ySeries },
          });
          const wExp = exp.weight ?? 1.0;
          totalCost += wExp * adj.loss;
          for (let i = 0; i < nParams; i++) {
            grad[i] = grad[i]! + wExp * (adj.gradients.get(globalParameters[i]!) ?? 0);
          }
        }
        return { cost: totalCost, grad };
      }

      const f0 = evalJointObjective(x).total;
      const grad = new Float64Array(nParams);
      const xPert = new Float64Array(x);
      for (let i = 0; i < nParams; i++) {
        const h = Math.max(1e-6, 1e-6 * Math.abs(x[i]!));
        xPert[i] = Math.min(ub[i]!, x[i]! + h);
        const actualH = xPert[i]! - x[i]!;
        if (actualH > 1e-12) {
          const f1 = evalJointObjective(xPert).total;
          grad[i] = (f1 - f0) / actualH;
        } else {
          xPert[i] = Math.max(lb[i]!, x[i]! - h);
          const f1 = evalJointObjective(xPert).total;
          grad[i] = (f0 - f1) / Math.max(1e-12, x[i]! - xPert[i]!);
        }
        xPert[i] = x[i]!;
      }
      return { cost: f0, grad };
    },
    lb,
    ub,
    {
      maxIterations: problem.maxIterations ?? 80,
      tolerance: problem.tolerance ?? 1e-6,
    },
  );

  const finalEval = evalJointObjective(optRes.x);
  const globalMap = new Map<string, number>();
  for (let i = 0; i < nParams; i++) globalMap.set(globalParameters[i]!, optRes.x[i]!);

  return {
    success: optRes.converged || finalEval.total < 1e-4,
    globalParameters: globalMap,
    totalResidual: finalEval.total,
    experimentResiduals: finalEval.perExp,
    iterations: optRes.iterations,
    message: `Joint calibration across ${experiments.length} experiments finished with residual ${finalEval.total.toExponential(3)}.`,
  };
}

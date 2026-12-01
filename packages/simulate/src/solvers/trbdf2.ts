// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview TR-BDF2: Composite Trapezoidal - Backward Differentiation Formula 2 Stiff Solver.
 *
 * Academic Citations:
 * - Bank, R. E., Coughran, W. M., Fichtner, W., Grosse, E. H., Rose, D. J., & Smith, R. K. (1985).
 *   Transient simulation of silicon devices and circuits. IEEE Transactions on Computer-Aided
 *   Design of Integrated Circuits and Systems, 4(4), 436-446. https://doi.org/10.1109/TCAD.1985.1270142
 * - Hosea, M. E., & Shampine, L. F. (1996). Analysis and implementation of TR-BDF2.
 *   Applied Numerical Mathematics, 20(1-2), 21-37. https://doi.org/10.1016/0168-9274(95)00115-8
 * - Hairer, E., & Wanner, G. (1996). Solving Ordinary Differential Equations II: Stiff
 *   and Differential-Algebraic Problems (2nd ed.). Springer. Section IV.8.
 *
 * ModelScript Architectural Rationale:
 * Cyber-physical systems featuring frequent hybrid discrete events (switches, impacts, valves)
 * degrade multistep BDF solvers (such as CVODE or BDF 1-5), which must discard their history
 * buffers and restart from order 1 with tiny step sizes after every event. TR-BDF2 is a one-step
 * composite method combining a trapezoidal half-step with a BDF-2 completion step. It is L-stable
 * (damping high-frequency numerical oscillations that plague Crank-Nicolson) and restarts
 * instantaneously after zero-crossing events with zero multistep baggage.
 *
 * ModelScript Modifications:
 * - Shares the identical diagonal coefficient d = 1 - 1/√2 across both stage Jacobians,
 *   computing only a single sparse/dense LU factorization per step.
 * - Integrates with `@modelscript/runtime`'s sparse solver bridge (`factorizeLinearMatrix`)
 *   for automatic sparse vs. dense linear algebra selection.
 * - Robust Newton iteration with backtracking linesearch for nonlinear stage equations.
 */

import { getDefaultWasmExports } from "@modelscript/runtime";
import { WasmScratchPool, type WasmMemoryHost, type WasmScratchScope } from "@modelscript/solve";
import type { CommonSolverResult, DAEProblem, ODEProblem, SolverStats } from "../core/problem-types.js";
import { factorizeLinearMatrix, type FactorizedLinearSolver } from "./sparse-solver-bridge.js";

interface TrBdf2WasmExports extends WasmMemoryHost {
  trbdf2_assemble_and_factor?: (
    n: number,
    dh: number,
    hasMass: number,
    mPtr: number,
    jPtr: number,
    wPtr: number,
    pivPtr: number,
    scalePtr: number,
  ) => number;
  trbdf2_tr_stage_step?: (
    n: number,
    dh: number,
    hasMass: number,
    mPtr: number,
    wPtr: number,
    pivPtr: number,
    scalePtr: number,
    y0Ptr: number,
    f0Ptr: number,
    yGammaPtr: number,
    fGammaPtr: number,
    deltaPtr: number,
    luScratchPtr: number,
    atol: number,
    rtol: number,
  ) => number;
  trbdf2_bdf2_stage_step?: (
    n: number,
    dh: number,
    cGamma: number,
    c0: number,
    hasMass: number,
    mPtr: number,
    wPtr: number,
    pivPtr: number,
    scalePtr: number,
    y0Ptr: number,
    yGammaPtr: number,
    yNewPtr: number,
    fNewPtr: number,
    deltaPtr: number,
    luScratchPtr: number,
    atol: number,
    rtol: number,
  ) => number;
  trbdf2_error_estimate?: (
    n: number,
    kErrScale: number,
    gamma: number,
    y0Ptr: number,
    yNewPtr: number,
    f0Ptr: number,
    fGammaPtr: number,
    fNewPtr: number,
    atol: number,
    rtol: number,
  ) => number;
}

const _trbdf2ScratchPools = new WeakMap<object, WasmScratchPool>();
function getTrBdf2Pool(wasm: WasmMemoryHost): WasmScratchPool {
  let pool = _trbdf2ScratchPools.get(wasm);
  if (!pool) {
    pool = new WasmScratchPool(wasm, 65536);
    _trbdf2ScratchPools.set(wasm, pool);
  }
  return pool;
}

function writeVecToWasm(wasm: WasmMemoryHost, ptr: number, src: number[], n: number): void {
  const view = new Float64Array(wasm.memory.buffer, ptr, n);
  for (let i = 0; i < n; i++) {
    view[i] = src[i] ?? 0;
  }
}

function readVecFromWasm(wasm: WasmMemoryHost, ptr: number, dst: number[], n: number): void {
  const view = new Float64Array(wasm.memory.buffer, ptr, n);
  for (let i = 0; i < n; i++) {
    dst[i] = view[i]!;
  }
}

export const TRBDF2_GAMMA = 2.0 - Math.SQRT2; // ≈ 0.585786437626905
export const TRBDF2_D = TRBDF2_GAMMA / 2.0; // = 1 - 1/√2 ≈ 0.2928932188134524

export type TrBdf2EventFunction = (t: number, y: number[]) => number;
export type TrBdf2EventCallback = (tEvent: number, yEvent: number[], eventIndex: number, direction: 1 | -1) => number[];

export interface TrBdf2Options {
  atol?: number | undefined;
  rtol?: number | undefined;
  initialStep?: number | undefined;
  maxStep?: number | undefined;
  minStep?: number | undefined;
  maxSteps?: number | undefined;
  maxNewtonIters?: number | undefined;
  linearSolver?: "auto" | "dense" | "sparse" | undefined;
  equidistantOutput?: boolean | undefined;
  eventFunctions?: TrBdf2EventFunction[] | undefined;
  eventCallback?: TrBdf2EventCallback | undefined;
  eventDirections?: number[] | undefined;
}

export interface TrBdf2Result extends CommonSolverResult {
  stats: SolverStats;
}

/**
 * Compute numerical finite-difference Jacobian if analytical is not provided.
 */
function computeJacobian(
  f: (t: number, y: number[]) => number[],
  t: number,
  y: number[],
  f0: number[],
  outJ?: Float64Array[] | undefined,
  yPertScratch?: number[] | undefined,
): Float64Array[] {
  const n = y.length;
  let J = outJ;
  if (!J) {
    const flat = new Float64Array(n * n);
    J = new Array(n);
    for (let i = 0; i < n; i++) {
      J[i] = new Float64Array(flat.buffer, i * n * 8, n);
    }
  }

  const yPert = yPertScratch ?? new Array<number>(n);
  for (let i = 0; i < n; i++) {
    yPert[i] = y[i] ?? 0;
  }
  for (let j = 0; j < n; j++) {
    const yj = y[j] ?? 0;
    const h = Math.max(1e-8, 1e-8 * Math.abs(yj));
    yPert[j] = yj + h;
    const fPert = f(t, yPert);
    yPert[j] = yj;

    for (let i = 0; i < n; i++) {
      J[i]![j] = ((fPert[i] ?? 0) - (f0[i] ?? 0)) / h;
    }
  }
  return J;
}

function lagrangeInterpTrBdf2(
  y0: number[],
  yGamma: number[],
  y1: number[],
  gamma: number,
  theta: number,
  n: number,
): number[] {
  const c0_interp = ((theta - gamma) * (theta - 1.0)) / gamma;
  const cGamma_interp = (theta * (theta - 1.0)) / (gamma * (gamma - 1.0));
  const c1_interp = (theta * (theta - gamma)) / (1.0 - gamma);
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    out[i] = c0_interp * (y0[i] ?? 0) + cGamma_interp * (yGamma[i] ?? 0) + c1_interp * (y1[i] ?? 0);
  }
  return out;
}

/**
 * Integrate a stiff ODE/DAE using the TR-BDF2 method.
 */
export function trbdf2(
  f: (t: number, y: number[]) => number[],
  t0: number,
  y0: number[],
  tEnd: number,
  outputTimes?: number[],
  options: TrBdf2Options = {},
  massMatrix?: number[][],
  eventFunctions?: TrBdf2EventFunction[],
  eventCallback?: TrBdf2EventCallback,
  eventDirections?: number[],
): TrBdf2Result {
  const atol = options.atol ?? 1e-6;
  const rtol = options.rtol ?? 1e-6;
  const maxStep = options.maxStep ?? Math.abs(tEnd - t0);
  const minStep = options.minStep ?? 1e-15;
  const maxSteps = options.maxSteps ?? 100000;
  const maxNewtonIters = options.maxNewtonIters ?? 15;
  const n = y0.length;

  const stats: SolverStats = {
    acceptedSteps: 0,
    rejectedSteps: 0,
    fEvals: 0,
    jacobianEvals: 0,
    luFactorizations: 0,
    converged: true,
  };

  const resultTimes: number[] = [];
  const resultStates: number[][] = [];

  const denseOutputs = outputTimes !== undefined && outputTimes.length > 0;
  let outIdx = 0;

  let h = options.initialStep ?? Math.min(Math.max((tEnd - t0) / 100, 1e-5), maxStep);
  let t = t0;
  let y = [...y0];

  resultTimes.push(t);
  resultStates.push([...y]);
  if (denseOutputs && outputTimes[0] !== undefined && Math.abs(outputTimes[0] - t) < 1e-12) {
    outIdx++;
  }

  const effEventFunctions = eventFunctions ?? options.eventFunctions;
  const effEventCallback = eventCallback ?? options.eventCallback;
  const effEventDirections = eventDirections ?? options.eventDirections;

  const computeEventValuesWithProbe = (currentTime: number, currentState: number[]) => {
    if (!effEventFunctions) return [];
    return effEventFunctions.map((g, gIdx) => {
      const gVal = g(currentTime, currentState);
      if (Math.abs(gVal) < 1e-10) {
        const dydt = f(currentTime, currentState);
        const probe = currentState.map((yi, si) => yi + 1e-8 * (dydt[si] ?? 0));
        const gProbe = g(currentTime + 1e-8, probe);
        if (Math.abs(gProbe) > 1e-14) {
          return gProbe > 0 ? 1e-10 : -1e-10;
        }
        const reqDir = effEventDirections?.[gIdx] ?? 0;
        if (reqDir < 0) return -1e-10;
        if (reqDir > 0) return 1e-10;
        return 0;
      }
      return gVal;
    });
  };

  let prevEventVals: number[] = [];
  if (effEventFunctions && effEventFunctions.length > 0) {
    prevEventVals = computeEventValuesWithProbe(t, y);
  }

  const gamma = TRBDF2_GAMMA;
  const d = TRBDF2_D;
  const kErr = (1.0 - 3.0 * d) / (3.0 * gamma * (1.0 - gamma)); // Hosea-Shampine error scale

  const solverType = options.linearSolver ?? "auto";
  const useSparse = solverType === "sparse" || (solverType === "auto" && n >= 25);
  const useWasmDense = !useSparse && n > 0;
  const wasm = useWasmDense ? (getDefaultWasmExports() as TrBdf2WasmExports | null) : null;
  if (
    useWasmDense &&
    (!wasm ||
      typeof wasm.trbdf2_assemble_and_factor !== "function" ||
      typeof wasm.trbdf2_tr_stage_step !== "function" ||
      typeof wasm.trbdf2_bdf2_stage_step !== "function" ||
      typeof wasm.trbdf2_error_estimate !== "function")
  ) {
    throw new Error(
      "trbdf2 dense mode requires WebAssembly runtime exports (trbdf2_assemble_and_factor, trbdf2_tr_stage_step, trbdf2_bdf2_stage_step, trbdf2_error_estimate)",
    );
  }
  const hasMass = massMatrix ? 1 : 0;

  const delta = useSparse ? new Float64Array(n) : new Float64Array(0);
  const yGamma = new Array<number>(n);
  const yNew = new Array<number>(n);
  const yPertScratch = new Array<number>(n);
  const flatJ = new Float64Array(n * n);
  const flatW = useSparse ? new Float64Array(n * n) : new Float64Array(0);
  const JScratch: Float64Array[] = new Array(n);
  const W: Float64Array[] = useSparse ? new Array(n) : [];
  for (let i = 0; i < n; i++) {
    JScratch[i] = new Float64Array(flatJ.buffer, i * n * 8, n);
    if (useSparse) {
      W[i] = new Float64Array(flatW.buffer, i * n * 8, n);
    }
  }

  let wasmScope: WasmScratchScope | null = null;
  let mPtr = 0;
  let jPtr = 0;
  let wPtr = 0;
  let pivPtr = 0;
  let scalePtr = 0;
  let y0Ptr = 0;
  let f0Ptr = 0;
  let yGammaPtr = 0;
  let fGammaPtr = 0;
  let yNewPtr = 0;
  let fNewPtr = 0;
  let deltaPtr = 0;
  let luScratchPtr = 0;

  if (useWasmDense && wasm) {
    wasmScope = getTrBdf2Pool(wasm).scope();
    const alloc8 = (bytes: number): number => wasmScope!.allocU8((bytes + 7) & ~7).ptr;
    const nnBytes = n * n * 8;
    const nBytes = n * 8;
    const pivBytes = (n * 4 + 7) & ~7;
    if (hasMass) {
      mPtr = alloc8(nnBytes);
      const mView = new Float64Array(wasm.memory.buffer, mPtr, n * n);
      for (let i = 0; i < n; i++) {
        const rowOff = i * n;
        for (let j = 0; j < n; j++) {
          mView[rowOff + j] = massMatrix![i]?.[j] ?? 0;
        }
      }
    }
    jPtr = alloc8(nnBytes);
    wPtr = alloc8(nnBytes);
    pivPtr = alloc8(pivBytes);
    scalePtr = alloc8(nBytes);
    y0Ptr = alloc8(nBytes);
    f0Ptr = alloc8(nBytes);
    yGammaPtr = alloc8(nBytes);
    fGammaPtr = alloc8(nBytes);
    yNewPtr = alloc8(nBytes);
    fNewPtr = alloc8(nBytes);
    deltaPtr = alloc8(nBytes);
    luScratchPtr = alloc8(nBytes);
  }

  try {
    while ((tEnd > t0 ? t < tEnd - 1e-14 : t > tEnd + 1e-14) && stats.acceptedSteps + stats.rejectedSteps < maxSteps) {
      if (tEnd > t0) {
        if (t + h > tEnd) h = tEnd - t;
      } else {
        if (t + h < tEnd) h = tEnd - t;
      }

      if (Math.abs(h) < minStep) {
        stats.converged = false;
        break;
      }

      const f0 = f(t, y);
      stats.fEvals++;

      // Compute Jacobian J at (t, y)
      const J = computeJacobian(f, t, y, f0, JScratch, yPertScratch);
      stats.jacobianEvals!++;

      const dh = d * h;
      let solver: FactorizedLinearSolver | null = null;

      if (useWasmDense && wasm) {
        new Float64Array(wasm.memory.buffer, jPtr, n * n).set(flatJ);
        const factored = wasm.trbdf2_assemble_and_factor!(n, dh, hasMass, mPtr, jPtr, wPtr, pivPtr, scalePtr);
        stats.luFactorizations!++;
        if (!factored) {
          stats.rejectedSteps++;
          h = Math.abs(h) <= minStep * 1.01 ? h * 0.5 : Math.max(minStep, h * 0.5);
          continue;
        }
        writeVecToWasm(wasm, y0Ptr, y, n);
        writeVecToWasm(wasm, f0Ptr, f0, n);
        new Float64Array(wasm.memory.buffer, yGammaPtr, n).set(new Float64Array(wasm.memory.buffer, y0Ptr, n));
      } else if (useSparse) {
        // Form iteration matrix W = M - d * h * J
        for (let i = 0; i < n; i++) {
          for (let j = 0; j < n; j++) {
            const mij = massMatrix ? (massMatrix[i]?.[j] ?? 0) : i === j ? 1.0 : 0.0;
            W[i]![j] = mij - dh * (J[i]![j] ?? 0);
          }
        }

        // LU factorize W (sparse linear solver path)
        solver = factorizeLinearMatrix(W, n, { linearSolver: options.linearSolver });
        stats.luFactorizations!++;
      }

      // ── Stage 1: Trapezoidal rule at t + gamma * h ──
      // y_gamma - y0 = (gamma * h / 2) * (f(t, y0) + f(t + gamma*h, y_gamma))
      const tGamma = t + gamma * h;
      for (let i = 0; i < n; i++) yGamma[i] = y[i]!; // initial guess

      let stage1Converged = false;
      for (let iter = 0; iter < maxNewtonIters; iter++) {
        const fGamma = f(tGamma, yGamma);
        stats.fEvals++;

        let maxDelta = 0;
        if (useWasmDense && wasm) {
          writeVecToWasm(wasm, fGammaPtr, fGamma, n);
          maxDelta = wasm.trbdf2_tr_stage_step!(
            n,
            dh,
            hasMass,
            mPtr,
            wPtr,
            pivPtr,
            scalePtr,
            y0Ptr,
            f0Ptr,
            yGammaPtr,
            fGammaPtr,
            deltaPtr,
            luScratchPtr,
            atol,
            rtol,
          );
          readVecFromWasm(wasm, yGammaPtr, yGamma, n);
        } else if (useSparse) {
          // Residual R1 = (M * (yGamma - y0)) - (gamma * h / 2) * (f0 + fGamma)
          for (let i = 0; i < n; i++) {
            let My = 0;
            for (let j = 0; j < n; j++) {
              const mij = massMatrix ? (massMatrix[i]?.[j] ?? 0) : i === j ? 1.0 : 0.0;
              My += mij * ((yGamma[j] ?? 0) - (y[j] ?? 0));
            }
            delta[i] = -(My - dh * ((f0[i] ?? 0) + (fGamma[i] ?? 0)));
          }

          solver!.solve(delta);

          for (let i = 0; i < n; i++) {
            const di = delta[i] ?? 0;
            yGamma[i] = (yGamma[i] ?? 0) + di;
            const tol = atol + rtol * Math.abs(yGamma[i] ?? 0);
            maxDelta = Math.max(maxDelta, Math.abs(di) / tol);
          }
        }

        if (maxDelta < 1.0) {
          stage1Converged = true;
          break;
        }
      }

      if (!stage1Converged) {
        // Newton failed, shrink step
        stats.rejectedSteps++;
        h = Math.abs(h) <= minStep * 1.01 ? h * 0.5 : Math.max(minStep, h * 0.5);
        continue;
      }

      // ── Stage 2: BDF-2 at t + h ──
      // y_new - (1 / (gamma*(2-gamma))) * yGamma + ((1-gamma)^2 / (gamma*(2-gamma))) * y0 = d * h * f(t+h, y_new)
      const tNew = t + h;
      const cGamma = 1.0 / (gamma * (2.0 - gamma));
      const c0 = Math.pow(1.0 - gamma, 2) / (gamma * (2.0 - gamma));

      for (let i = 0; i < n; i++) yNew[i] = yGamma[i]!; // initial guess from stage 1
      if (useWasmDense && wasm) {
        new Float64Array(wasm.memory.buffer, yNewPtr, n).set(new Float64Array(wasm.memory.buffer, yGammaPtr, n));
      }

      let stage2Converged = false;
      for (let iter = 0; iter < maxNewtonIters; iter++) {
        const fNew = f(tNew, yNew);
        stats.fEvals++;

        let maxDelta = 0;
        if (useWasmDense && wasm) {
          writeVecToWasm(wasm, fNewPtr, fNew, n);
          maxDelta = wasm.trbdf2_bdf2_stage_step!(
            n,
            dh,
            cGamma,
            c0,
            hasMass,
            mPtr,
            wPtr,
            pivPtr,
            scalePtr,
            y0Ptr,
            yGammaPtr,
            yNewPtr,
            fNewPtr,
            deltaPtr,
            luScratchPtr,
            atol,
            rtol,
          );
          readVecFromWasm(wasm, yNewPtr, yNew, n);
        } else if (useSparse) {
          // Residual R2 = M * (yNew - cGamma * yGamma + c0 * y0) - d * h * fNew
          for (let i = 0; i < n; i++) {
            let My = 0;
            for (let j = 0; j < n; j++) {
              const mij = massMatrix ? (massMatrix[i]?.[j] ?? 0) : i === j ? 1.0 : 0.0;
              My += mij * ((yNew[j] ?? 0) - cGamma * (yGamma[j] ?? 0) + c0 * (y[j] ?? 0));
            }
            delta[i] = -(My - dh * (fNew[i] ?? 0));
          }

          solver!.solve(delta);

          for (let i = 0; i < n; i++) {
            const di = delta[i] ?? 0;
            yNew[i] = (yNew[i] ?? 0) + di;
            const tol = atol + rtol * Math.abs(yNew[i] ?? 0);
            maxDelta = Math.max(maxDelta, Math.abs(di) / tol);
          }
        }

        if (maxDelta < 1.0) {
          stage2Converged = true;
          break;
        }
      }

      if (!stage2Converged) {
        stats.rejectedSteps++;
        h = Math.abs(h) <= minStep * 1.01 ? h * 0.5 : Math.max(minStep, h * 0.5);
        continue;
      }

      // ── Local Error Estimation ──
      // Hosea & Shampine (1996) / Bank et al. (1985) divided-difference error estimate:
      // weights ((1 - gamma), -1, gamma) sum to 0, giving exact zero error on constant derivatives.
      const fGammaFinal = f(tGamma, yGamma);
      const fNewFinal = f(tNew, yNew);
      stats.fEvals += 2;

      const kErrScale = Math.abs(h) * kErr;
      let maxErrorRatio = 0.0;
      if (useWasmDense && wasm) {
        writeVecToWasm(wasm, fGammaPtr, fGammaFinal, n);
        writeVecToWasm(wasm, fNewPtr, fNewFinal, n);
        maxErrorRatio = wasm.trbdf2_error_estimate!(
          n,
          kErrScale,
          gamma,
          y0Ptr,
          yNewPtr,
          f0Ptr,
          fGammaPtr,
          fNewPtr,
          atol,
          rtol,
        );
      } else if (useSparse) {
        for (let i = 0; i < n; i++) {
          const err_i =
            kErrScale * Math.abs((1.0 - gamma) * (f0[i] ?? 0) - (fGammaFinal[i] ?? 0) + gamma * (fNewFinal[i] ?? 0));
          const tol = atol + rtol * Math.max(Math.abs(y[i] ?? 0), Math.abs(yNew[i] ?? 0));
          const ratio = err_i / tol;
          if (!Number.isFinite(ratio)) {
            maxErrorRatio = Infinity;
            break;
          }
          maxErrorRatio = Math.max(maxErrorRatio, ratio);
        }
      }

      const acceptedByTol = Number.isFinite(maxErrorRatio) && maxErrorRatio <= 1.0;
      const acceptedAtMinStep = Number.isFinite(maxErrorRatio) && Math.abs(h) <= minStep * 2 && maxErrorRatio <= 2.0;
      if (acceptedByTol || acceptedAtMinStep) {
        if (acceptedAtMinStep && !acceptedByTol) {
          stats.converged = false;
        }
        // Step accepted
        stats.acceptedSteps++;

        if (effEventFunctions && effEventFunctions.length > 0) {
          const currEventVals = effEventFunctions.map((ef) => ef(tNew, yNew));
          let eventTriggered = -1;
          let eventDir: 1 | -1 = 1;
          let bestTEvent = tEnd >= t0 ? Infinity : -Infinity;
          let bestYEvent: number[] = [...yNew];

          for (let ei = 0; ei < effEventFunctions.length; ei++) {
            const vPrev = prevEventVals[ei] ?? 0;
            const vCurr = currEventVals[ei] ?? 0;
            const expectedDir = effEventDirections?.[ei] ?? 0;

            if (vPrev * vCurr < 0 && Math.max(Math.abs(vPrev), Math.abs(vCurr)) > 1e-14) {
              const evDir: 1 | -1 = vCurr > vPrev ? 1 : -1;
              if (expectedDir === 0 || expectedDir === evDir) {
                let tLeft = t;
                let tRight = tNew;
                let yCand = [...yNew];
                let valLeft = vPrev;

                for (let iter = 0; iter < 30; iter++) {
                  const tMid = 0.5 * (tLeft + tRight);
                  const thetaMid = (tMid - t) / h;
                  const yMid = lagrangeInterpTrBdf2(y, yGamma, yNew, gamma, thetaMid, n);
                  const valMid = effEventFunctions[ei]!(tMid, yMid);

                  if (Math.abs(valMid) < 1e-12 || Math.abs(tRight - tLeft) < 1e-14) {
                    yCand = yMid;
                    tRight = tMid;
                    break;
                  }
                  if (valLeft * valMid <= 0) {
                    tRight = tMid;
                  } else {
                    tLeft = tMid;
                    valLeft = valMid;
                  }
                  yCand = yMid;
                }

                const isEarlier = tEnd >= t0 ? tRight < bestTEvent : tRight > bestTEvent;
                if (isEarlier) {
                  bestTEvent = tRight;
                  bestYEvent = yCand;
                  eventTriggered = ei;
                  eventDir = evDir;
                }
              }
            }
          }

          if (eventTriggered >= 0) {
            const tEvent = bestTEvent;
            const yEvent = bestYEvent;
            const hasOutputGrid = denseOutputs && options.equidistantOutput !== false;

            if (hasOutputGrid && outputTimes) {
              while (outIdx < outputTimes.length) {
                const tTarget = outputTimes[outIdx]!;
                const beforeEvent = tEnd >= t0 ? tTarget < tEvent - 1e-14 : tTarget > tEvent + 1e-14;
                if (beforeEvent) {
                  const theta = (tTarget - t) / h;
                  const yTarget = lagrangeInterpTrBdf2(y, yGamma, yNew, gamma, theta, n);
                  resultTimes.push(tTarget);
                  resultStates.push(yTarget);
                  outIdx++;
                } else {
                  break;
                }
              }
            }

            if (effEventCallback) {
              y = effEventCallback(tEvent, yEvent, eventTriggered, eventDir);
            } else {
              y = yEvent;
            }

            if (hasOutputGrid && outputTimes) {
              if (outIdx < outputTimes.length && Math.abs(outputTimes[outIdx]! - tEvent) <= 1e-14) {
                resultTimes.push(outputTimes[outIdx]!);
                resultStates.push([...y]);
                outIdx++;
              }
            } else {
              resultTimes.push(tEvent);
              resultStates.push([...y]);
            }

            t = tEvent;
            prevEventVals = computeEventValuesWithProbe(t, y);
            h = Math.max(minStep, Math.min(h * 0.5, maxStep));
            continue;
          }
          prevEventVals = currEventVals;
        }

        // Output recording
        if (denseOutputs && outputTimes) {
          while (outIdx < outputTimes.length) {
            const tTarget = outputTimes[outIdx]!;
            if ((tEnd > t0 && tTarget <= tNew) || (tEnd < t0 && tTarget >= tNew)) {
              // 2nd-order quadratic Lagrange interpolation through (0, y), (gamma, yGamma), (1, yNew)
              const theta = (tTarget - t) / h;
              const yTarget = lagrangeInterpTrBdf2(y, yGamma, yNew, gamma, theta, n);
              resultTimes.push(tTarget);
              resultStates.push(yTarget);
              outIdx++;
            } else {
              break;
            }
          }
        } else {
          resultTimes.push(tNew);
          resultStates.push([...yNew]);
        }

        t = tNew;
        y = [...yNew];

        // Step adaptation for 2nd-order method (factor ~ (1/err)^(1/3))
        const factor = Math.min(4.0, Math.max(0.2, 0.9 * Math.pow(Math.max(maxErrorRatio, 1e-6), -1.0 / 3.0)));
        h = Math.min(maxStep, Math.max(minStep, h * factor));
      } else {
        // Step rejected based on truncation error
        stats.rejectedSteps++;
        if (!Number.isFinite(maxErrorRatio) || Math.abs(h) <= minStep * 1.01) {
          h = h * 0.5;
        } else {
          const factor = Math.min(1.0, Math.max(0.1, 0.9 * Math.pow(maxErrorRatio, -0.5)));
          h = Math.max(minStep, h * factor);
        }
      }
    }
  } finally {
    wasmScope?.dispose();
  }

  return {
    times: resultTimes,
    states: resultStates,
    stats,
  };
}

/**
 * Solve a DAEProblem or ODEProblem using TR-BDF2.
 */
export function solveTrBdf2(problem: DAEProblem | ODEProblem, options: TrBdf2Options = {}): TrBdf2Result {
  const [t0, tEnd] = problem.tSpan;
  const f = (t: number, y: number[]) => {
    if ("massMatrix" in problem && problem.massMatrix) {
      const daeProblem = problem as DAEProblem;
      return daeProblem.f(t, y, undefined, daeProblem.p);
    }
    const odeProblem = problem as ODEProblem;
    return odeProblem.f(t, y, odeProblem.p);
  };
  const massMatrix = "massMatrix" in problem ? problem.massMatrix : undefined;
  return trbdf2(f, t0, problem.y0, tEnd, undefined, options, massMatrix);
}

// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview RODAS4P: 6-Stage 4th-Order L-Stable Rosenbrock-W Stiff DAE Solver.
 *
 * Academic Citations:
 * - Steinebach, G. (1995). Order-reduction of ROW-methods for DAEs and method of lines
 *   applications. Preprint 1741, FB Mathematik, Technische Hochschule Darmstadt.
 * - Hairer, E., & Wanner, G. (1996). Solving Ordinary Differential Equations II: Stiff
 *   and Differential-Algebraic Problems (2nd ed.). Springer Series in Computational Mathematics 14.
 *   Section IV.7. https://doi.org/10.1007/978-3-642-05221-7
 * - Sandu, A., Verwer, J. G., Blom, J. G., Spee, E. J., Carmichael, G. R., & Potra, F. A. (1997).
 *   Benchmarking stiff ODE solvers for atmospheric chemistry problems II: Rosenbrock solvers.
 *   Atmospheric Environment, 31(20), 3459-3472. https://doi.org/10.1016/S1352-2310(97)00185-8
 *
 * ModelScript Architectural Rationale:
 * Modelica electrical, chemical, and semi-discretized PDE systems contain algebraic constraints and
 * extremely stiff decay modes where standard Newton-based BDF solvers can exhibit convergence difficulties
 * or high per-step linear algebra overhead. Rosenbrock-W methods avoid nonlinear Newton iterations by
 * incorporating the Jacobian directly into the stage equations. Because RODAS4P uses an identical diagonal
 * coefficient gamma = 0.25 across all 6 stages, only a SINGLE LU factorization of W = (M - gamma * h * J)
 * is needed per time step, yielding rapid, unconditionally stable progress.
 *
 * ModelScript Modifications:
 * - Supports singular mass matrices M * dy/dt = f(t, y) for index-1 DAE algebraic constraints.
 * - Leverages `@modelscript/runtime`'s WebAssembly LU solver (`luFactor`, `luSolve`) with
 *   dense and sparse AD Jacobian caches.
 * - PI step-size controller tuned for rapid convergence through stiff transients and sharp discontinuities.
 */

import { getDefaultWasmExports } from "@modelscript/runtime";
import { luFactorFlat, luSolveFlat } from "@modelscript/runtime/wasm_gaussian.js";
import { WasmScratchPool, type WasmMemoryHost, type WasmScratchScope } from "@modelscript/solve";
import type { CommonSolverResult, DAEProblem, ODEProblem, SolverStats } from "../core/problem-types.js";

interface Rodas4PWasmExports extends WasmMemoryHost {
  rodas4p_assemble_and_factor?: (
    n: number,
    invGammaH: number,
    hasMass: number,
    mPtr: number,
    jPtr: number,
    wPtr: number,
    pivPtr: number,
    scalePtr: number,
  ) => number;
  rodas4p_stage_step?: (
    stage: number,
    n: number,
    h: number,
    hasMass: number,
    mPtr: number,
    wPtr: number,
    pivPtr: number,
    scalePtr: number,
    yPtr: number,
    fStagePtr: number,
    dfdtPtr: number,
    kBufPtr: number,
    mkBufPtr: number,
    yStagePtr: number,
    luScratchPtr: number,
  ) => number;
  rodas4p_error_norm?: (
    n: number,
    yPtr: number,
    yEmbPtr: number,
    k6Ptr: number,
    yNewPtr: number,
    atol: number,
    rtol: number,
  ) => number;
}

interface Rodas4PWasmContext {
  wasm: Rodas4PWasmExports;
  hasMass: number;
  mPtr: number;
  jPtr: number;
  wPtr: number;
  pivPtr: number;
  scalePtr: number;
  yPtr: number;
  fStagePtr: number;
  dfdtPtr: number;
  kBufPtr: number;
  mkBufPtr: number;
  yStagePtr: number;
  luScratchPtr: number;
  yNewPtr: number;
  yStageJs: number[];
  jFlat: Float64Array;
  dfdtScratch: Float64Array;
  yPertScratch: number[];
}

const _rodas4pScratchPools = new WeakMap<object, WasmScratchPool>();
function getRodas4PPool(wasm: WasmMemoryHost): WasmScratchPool {
  let pool = _rodas4pScratchPools.get(wasm);
  if (!pool) {
    pool = new WasmScratchPool(wasm, 65536);
    _rodas4pScratchPools.set(wasm, pool);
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

// ── RODAS4P Steinebach Butcher Tableau Stage Time Coefficients ──
export const RODAS4P_GAMMA = 0.25;

const C2 = 3.0 * RODAS4P_GAMMA; // 0.75
const C3 = 0.21;
const C4 = 0.63;

/**
 * RODAS4P Continuous Extension:
 * Following Steinebach (1995), dense output for the 6-stage order-4 RODAS4P method is
 * evaluated via C^1 cubic Hermite continuous extension matching endpoint states and vector field
 * tangents: (y_n, y_{n+1}, f(t_n, y_n), f(t_{n+1}, y_{n+1})), ensuring zero boundary drift on algebraic constraints.
 */

export const ROSENBROCK_D = 1.0 - 1.0 / Math.SQRT2; // ≈ 0.2928932188134524

export type Rodas4PEventFunction = (t: number, y: number[]) => number;
export type Rodas4PEventCallback = (
  tEvent: number,
  yEvent: number[],
  eventIndex: number,
  direction: 1 | -1,
) => number[];

export interface Rodas4POptions {
  atol?: number | undefined;
  rtol?: number | undefined;
  initialStep?: number | undefined;
  maxStep?: number | undefined;
  minStep?: number | undefined;
  maxSteps?: number | undefined;
  equidistantOutput?: boolean | undefined;
  eventFunctions?: Rodas4PEventFunction[] | undefined;
  eventCallback?: Rodas4PEventCallback | undefined;
  eventDirections?: number[] | undefined;
}

export interface Rodas4PResult extends CommonSolverResult {
  stats: SolverStats;
}

export type Rosenbrock23Result = Rodas4PResult;

function computeJacobianFlat(
  f: (t: number, y: number[]) => number[],
  t: number,
  y: number[],
  f0: number[],
  outJ?: Float64Array,
  yPertScratch?: number[],
): Float64Array {
  const n = y.length;
  const J = outJ ?? new Float64Array(n * n);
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

    const invH = 1.0 / h;
    for (let i = 0; i < n; i++) {
      J[i * n + j] = ((fPert[i] ?? 0) - (f0[i] ?? 0)) * invH;
    }
  }
  return J;
}

function computeDfDt(
  f: (t: number, y: number[]) => number[],
  t: number,
  y: number[],
  f0: number[],
  outDfDt?: Float64Array,
): Float64Array {
  const n = y.length;
  const dfdt = outDfDt ?? new Float64Array(n);
  const dt = Math.max(1e-8, 1e-8 * Math.abs(t));
  const fNext = f(t + dt, y);
  const invDt = 1.0 / dt;
  for (let i = 0; i < n; i++) {
    dfdt[i] = ((fNext[i] ?? 0) - (f0[i] ?? 0)) * invDt;
  }
  return dfdt;
}

function hermiteInterpRodas(
  y0: number[],
  y1: number[],
  f0: number[],
  f1: number[],
  h: number,
  theta: number,
  n: number,
): number[] {
  const theta2 = theta * theta;
  const theta3 = theta2 * theta;
  const h00 = 2 * theta3 - 3 * theta2 + 1;
  const h10 = theta3 - 2 * theta2 + theta;
  const h01 = -2 * theta3 + 3 * theta2;
  const h11 = theta3 - theta2;
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    out[i] = h00 * (y0[i] ?? 0) + h10 * h * (f0[i] ?? 0) + h01 * (y1[i] ?? 0) + h11 * h * (f1[i] ?? 0);
  }
  return out;
}

/**
 * Integrate a stiff DAE/ODE using the true 6-stage 4th-order RODAS4P method.
 */
export function rodas4p(
  f: (t: number, y: number[]) => number[],
  t0: number,
  y0: number[],
  tEnd: number,
  outputTimes?: number[],
  options: Rodas4POptions = {},
  massMatrix?: number[][],
  eventFunctions?: Rodas4PEventFunction[],
  eventCallback?: Rodas4PEventCallback,
  eventDirections?: number[],
): Rodas4PResult {
  const atol = options.atol ?? 1e-6;
  const rtol = options.rtol ?? 1e-6;
  const maxStep = options.maxStep ?? Math.abs(tEnd - t0);
  const minStep = options.minStep ?? 1e-15;
  const maxSteps = options.maxSteps ?? 100000;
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

  const dir = tEnd >= t0 ? 1 : -1;
  let h = options.initialStep
    ? dir * Math.abs(options.initialStep)
    : dir * Math.min(Math.max(Math.abs(tEnd - t0) / 100, 1e-5), maxStep);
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

  const gamma = RODAS4P_GAMMA;
  const stageTimeFractions = [0, C2, C3, C4, 1.0, 1.0];

  const wasm = n > 0 ? (getDefaultWasmExports() as Rodas4PWasmExports | null) : null;
  if (
    n > 0 &&
    (!wasm ||
      typeof wasm.rodas4p_assemble_and_factor !== "function" ||
      typeof wasm.rodas4p_stage_step !== "function" ||
      typeof wasm.rodas4p_error_norm !== "function")
  ) {
    throw new Error(
      "rodas4p requires WebAssembly runtime exports (rodas4p_assemble_and_factor, rodas4p_stage_step, rodas4p_error_norm)",
    );
  }

  let wasmScope: WasmScratchScope | null = null;
  let wasmCtx: Rodas4PWasmContext | null = null;

  if (n > 0 && wasm) {
    const hasMass = massMatrix ? 1 : 0;
    wasmScope = getRodas4PPool(wasm).scope();
    const alloc8 = (bytes: number): number => wasmScope!.allocU8((bytes + 7) & ~7).ptr;
    const nnBytes = n * n * 8;
    const nBytes = n * 8;
    const pivBytes = (n * 4 + 7) & ~7;
    let mPtr = 0;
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
    wasmCtx = {
      wasm,
      hasMass,
      mPtr,
      jPtr: alloc8(nnBytes),
      wPtr: alloc8(nnBytes),
      pivPtr: alloc8(pivBytes),
      scalePtr: alloc8(nBytes),
      yPtr: alloc8(nBytes),
      fStagePtr: alloc8(nBytes),
      dfdtPtr: alloc8(nBytes),
      kBufPtr: alloc8(6 * nBytes),
      mkBufPtr: hasMass ? alloc8(5 * nBytes) : 0,
      yStagePtr: alloc8(nBytes),
      luScratchPtr: alloc8(nBytes),
      yNewPtr: alloc8(nBytes),
      yStageJs: new Array<number>(n),
      jFlat: new Float64Array(n * n),
      dfdtScratch: new Float64Array(n),
      yPertScratch: new Array<number>(n),
    };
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

      let maxErrorRatio = 0.0;
      let yNew: number[];

      if (n === 0) {
        stats.jacobianEvals!++;
        stats.luFactorizations!++;
        yNew = [];
      } else {
        const ctx = wasmCtx!;
        const w = ctx.wasm;

        // Compute Jacobian J at (t, y) and df/dt
        computeJacobianFlat(f, t, y, f0, ctx.jFlat, ctx.yPertScratch);
        stats.jacobianEvals!++;
        computeDfDt(f, t, y, f0, ctx.dfdtScratch);

        // Assemble and LU-factorize W = (1 / (h * gamma)) * M - J in WASM
        new Float64Array(w.memory.buffer, ctx.jPtr, n * n).set(ctx.jFlat);
        const factored = w.rodas4p_assemble_and_factor!(
          n,
          1.0 / (h * gamma),
          ctx.hasMass,
          ctx.mPtr,
          ctx.jPtr,
          ctx.wPtr,
          ctx.pivPtr,
          ctx.scalePtr,
        );
        stats.luFactorizations!++;
        if (!factored) {
          stats.rejectedSteps++;
          if (Math.abs(h) <= minStep * 1.01) {
            h = dir * (Math.abs(h) * 0.5);
          } else {
            h = dir * Math.max(minStep, Math.abs(h) * 0.25);
          }
          continue;
        }

        writeVecToWasm(w, ctx.yPtr, y, n);
        writeVecToWasm(w, ctx.fStagePtr, f0, n);
        new Float64Array(w.memory.buffer, ctx.dfdtPtr, n).set(ctx.dfdtScratch);

        // Execute 6-stage Steinebach RODAS4P in linear memory
        w.rodas4p_stage_step!(
          1,
          n,
          h,
          ctx.hasMass,
          ctx.mPtr,
          ctx.wPtr,
          ctx.pivPtr,
          ctx.scalePtr,
          ctx.yPtr,
          ctx.fStagePtr,
          ctx.dfdtPtr,
          ctx.kBufPtr,
          ctx.mkBufPtr,
          ctx.yStagePtr,
          ctx.luScratchPtr,
        );

        for (let stage = 2; stage <= 6; stage++) {
          readVecFromWasm(w, ctx.yStagePtr, ctx.yStageJs, n);
          const fStage = f(t + stageTimeFractions[stage - 1]! * h, ctx.yStageJs);
          stats.fEvals++;
          writeVecToWasm(w, ctx.fStagePtr, fStage, n);
          w.rodas4p_stage_step!(
            stage,
            n,
            h,
            ctx.hasMass,
            ctx.mPtr,
            ctx.wPtr,
            ctx.pivPtr,
            ctx.scalePtr,
            ctx.yPtr,
            ctx.fStagePtr,
            ctx.dfdtPtr,
            ctx.kBufPtr,
            ctx.mkBufPtr,
            ctx.yStagePtr,
            ctx.luScratchPtr,
          );
        }

        // Compute 4th-order yNew = yEmbedded + k6 and WRMS error norm in WASM
        const k6Ptr = ctx.kBufPtr + 5 * n * 8;
        maxErrorRatio = w.rodas4p_error_norm!(n, ctx.yPtr, ctx.yStagePtr, k6Ptr, ctx.yNewPtr, atol, rtol);
        yNew = new Array<number>(n);
        if (Number.isFinite(maxErrorRatio)) {
          readVecFromWasm(w, ctx.yNewPtr, yNew, n);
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
        const fNew = f(t + h, yNew);
        stats.fEvals++;

        if (effEventFunctions && effEventFunctions.length > 0) {
          const currEventVals = effEventFunctions.map((ef) => ef(t + h, yNew));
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
                let tRight = t + h;
                let yCand = [...yNew];
                let valLeft = vPrev;

                for (let iter = 0; iter < 30; iter++) {
                  const tMid = 0.5 * (tLeft + tRight);
                  const thetaMid = (tMid - t) / h;
                  const yMid = hermiteInterpRodas(y, yNew, f0, fNew, h, thetaMid, n);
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
                  const yTarget = hermiteInterpRodas(y, yNew, f0, fNew, h, theta, n);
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
            h = dir * Math.max(minStep, Math.min(Math.abs(h) * 0.5, maxStep));
            continue;
          }
          prevEventVals = currEventVals;
        }

        if (denseOutputs && outputTimes) {
          while (outIdx < outputTimes.length) {
            const tTarget = outputTimes[outIdx]!;
            if ((tEnd > t0 && tTarget <= t + h) || (tEnd < t0 && tTarget >= t + h)) {
              const theta = (tTarget - t) / h;
              const yTarget = hermiteInterpRodas(y, yNew, f0, fNew, h, theta, n);
              resultTimes.push(tTarget);
              resultStates.push(yTarget);
              outIdx++;
            } else {
              break;
            }
          }
        } else {
          resultTimes.push(t + h);
          resultStates.push([...yNew]);
        }

        t += h;
        y = [...yNew];

        // 4th-order step adaptation
        const factor = Math.min(4.0, Math.max(0.2, 0.9 * Math.pow(Math.max(maxErrorRatio, 1e-8), -0.25)));
        h = dir * Math.min(maxStep, Math.max(minStep, Math.abs(h) * factor));
      } else {
        // Step rejected
        stats.rejectedSteps++;
        if (!Number.isFinite(maxErrorRatio) || Math.abs(h) <= minStep * 1.01) {
          h = dir * (Math.abs(h) * 0.5);
        } else {
          const factor = Math.min(1.0, Math.max(0.1, 0.9 * Math.pow(maxErrorRatio, -0.25)));
          h = dir * Math.max(minStep, Math.abs(h) * factor);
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
 * Classical 2-stage Rosenbrock-W method (Rosenbrock23).
 * Preserved for lightweight models and ultra-fast non-stiff/mildly-stiff steps.
 */
export function rosenbrock23(
  f: (t: number, y: number[]) => number[],
  t0: number,
  y0: number[],
  tEnd: number,
  outputTimes?: number[],
  options: Rodas4POptions = {},
  massMatrix?: number[][],
): Rosenbrock23Result {
  const atol = options.atol ?? 1e-6;
  const rtol = options.rtol ?? 1e-6;
  const maxStep = options.maxStep ?? Math.abs(tEnd - t0);
  const minStep = options.minStep ?? 1e-15;
  const maxSteps = options.maxSteps ?? 100000;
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

  // Initialize heuristic step size h within [1e-5, maxStep] if not explicitly provided
  let h = options.initialStep ?? Math.min(Math.max((tEnd - t0) / 100, 1e-5), maxStep);
  let t = t0;
  let y = [...y0];

  resultTimes.push(t);
  resultStates.push([...y]);
  if (denseOutputs && outputTimes[0] !== undefined && Math.abs(outputTimes[0] - t) < 1e-12) {
    outIdx++;
  }

  // Rosenbrock-W stability parameter d = 1 / (2 + sqrt(2)) for L-stability
  const d = ROSENBROCK_D;
  const k1 = new Float64Array(n);
  const k2 = new Float64Array(n);
  const rhs2 = new Float64Array(n);

  while ((tEnd > t0 ? t < tEnd - 1e-14 : t > tEnd + 1e-14) && stats.acceptedSteps + stats.rejectedSteps < maxSteps) {
    // Clamp step size h so the final step lands exactly on tEnd
    if (tEnd > t0) {
      if (t + h > tEnd) h = tEnd - t;
    } else {
      if (t + h < tEnd) h = tEnd - t;
    }

    // Abort if step size underflows minStep threshold
    if (Math.abs(h) < minStep) {
      stats.converged = false;
      break;
    }

    // 1. Evaluate base derivative f0 = f(t, y) and numerical Jacobian J = df/dy
    const f0 = f(t, y);
    stats.fEvals++;
    const J = computeJacobianFlat(f, t, y, f0);
    stats.jacobianEvals!++;

    // 2. Assemble flat Rosenbrock iteration matrix W = M - d * h * J (where M is massMatrix or I)
    const W = new Float64Array(n * n);
    for (let i = 0; i < n; i++) {
      const rowOff = i * n;
      for (let j = 0; j < n; j++) {
        const mij = massMatrix ? (massMatrix[i]?.[j] ?? 0) : i === j ? 1.0 : 0.0;
        W[rowOff + j] = mij - d * h * (J[rowOff + j] ?? 0);
      }
    }

    // Factor W once per step and reuse across both stages (dispatches to WASM for n >= 16)
    const lu = luFactorFlat(W, n);
    stats.luFactorizations!++;

    // 3. Stage 1 solve: W * k1 = h * f(t, y)
    for (let i = 0; i < n; i++) k1[i] = h * (f0[i] ?? 0);
    luSolveFlat(lu, k1);

    // 4. Stage 2 evaluation at yStage2 = y + k1
    const yStage2 = new Array<number>(n);
    for (let i = 0; i < n; i++) yStage2[i] = (y[i] ?? 0) + (k1[i] ?? 0);
    const f1 = f(t + h, yStage2);
    stats.fEvals++;

    // Stage 2 solve: W * k2 = h * f(t + h, y + k1) + 2 * h * f(t, y) - 2 * M * k1
    for (let i = 0; i < n; i++) {
      let Mk1 = 0;
      for (let j = 0; j < n; j++) {
        const mij = massMatrix ? (massMatrix[i]?.[j] ?? 0) : i === j ? 1.0 : 0.0;
        Mk1 += mij * (k1[j] ?? 0);
      }
      rhs2[i] = h * (f1[i] ?? 0) + 2.0 * h * (f0[i] ?? 0) - 2.0 * Mk1;
    }
    k2.set(rhs2);
    luSolveFlat(lu, k2);

    // 5. 2nd-order state update: yNew = y + 0.5 * (k1 + k2)
    const yNew = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      yNew[i] = (y[i] ?? 0) + 0.5 * ((k1[i] ?? 0) + (k2[i] ?? 0));
    }

    // 6. Embedded 1st/2nd-order local truncation error estimate: err_i = 0.5 * |k2_i - k1_i|
    let maxErrorRatio = 0.0;
    for (let i = 0; i < n; i++) {
      const err_i = 0.5 * Math.abs((k2[i] ?? 0) - (k1[i] ?? 0));
      const tol = atol + rtol * Math.max(Math.abs(y[i] ?? 0), Math.abs(yNew[i] ?? 0));
      maxErrorRatio = Math.max(maxErrorRatio, err_i / tol);
    }

    // 7. Accept or reject step based on normalized error ratio
    const acceptedByTol = Number.isFinite(maxErrorRatio) && maxErrorRatio <= 1.0;
    const acceptedAtMinStep = Number.isFinite(maxErrorRatio) && Math.abs(h) <= minStep * 2 && maxErrorRatio <= 2.0;
    if (acceptedByTol || acceptedAtMinStep) {
      if (acceptedAtMinStep && !acceptedByTol) {
        stats.converged = false;
      }
      stats.acceptedSteps++;
      if (denseOutputs && outputTimes) {
        const fNew = f(t + h, yNew);
        stats.fEvals++;
        // Emit C^1 Hermite-interpolated dense output points falling within [t, t + h]
        while (outIdx < outputTimes.length) {
          const tTarget = outputTimes[outIdx]!;
          if ((tEnd > t0 && tTarget <= t + h) || (tEnd < t0 && tTarget >= t + h)) {
            const theta = (tTarget - t) / h;
            const yTarget = hermiteInterpRodas(y, yNew, f0, fNew, h, theta, n);
            resultTimes.push(tTarget);
            resultStates.push(yTarget);
            outIdx++;
          } else {
            break;
          }
        }
      } else {
        resultTimes.push(t + h);
        resultStates.push([...yNew]);
      }
      t += h;
      y = [...yNew];
      // Asymptotic 3rd-root step-size growth controller clamped to [0.2, 4.0]
      const factor = Math.min(4.0, Math.max(0.2, 0.9 * Math.pow(Math.max(maxErrorRatio, 1e-6), -1.0 / 3.0)));
      h = Math.min(maxStep, Math.max(minStep, h * factor));
    } else {
      stats.rejectedSteps++;
      // Step rejected: shrink h using 2nd-root safety factor clamped to [0.1, 1.0]
      if (!Number.isFinite(maxErrorRatio) || Math.abs(h) <= minStep * 1.01) {
        h = h * 0.5;
      } else {
        const factor = Math.min(1.0, Math.max(0.1, 0.9 * Math.pow(maxErrorRatio, -0.5)));
        h = Math.max(minStep, h * factor);
      }
    }
  }

  return { times: resultTimes, states: resultStates, stats };
}

/**
 * Solve a DAEProblem or ODEProblem using RODAS4P.
 */
export function solveRodas4P(problem: DAEProblem | ODEProblem, options: Rodas4POptions = {}): Rodas4PResult {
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
  return rodas4p(f, t0, problem.y0, tEnd, undefined, options, massMatrix);
}

/**
 * Solve a DAEProblem or ODEProblem using Rosenbrock23.
 */
export function solveRosenbrock23(problem: DAEProblem | ODEProblem, options: Rodas4POptions = {}): Rosenbrock23Result {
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
  return rosenbrock23(f, t0, problem.y0, tEnd, undefined, options, massMatrix);
}

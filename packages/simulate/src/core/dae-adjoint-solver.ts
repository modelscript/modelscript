// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Semi-Explicit Index-1 DAE Continuous Adjoint Sensitivity Solver.
 *
 * Computes exact gradients through DAE simulation trajectories using
 * continuous Hermite checkpoint reconstruction and backward adjoint integration.
 *
 * Supports:
 *   - Continuous trajectory checkpointing via DenseHermiteCheckpointTape.
 *   - Differential state (x) and algebraic variable (y) loss dependencies.
 *   - Automatic backward pull-back through algebraic BLT blocks.
 *   - Arbitrary parameter differentiation sets.
 */

import type { DAEBuilder } from "@modelscript/runtime";
import { Dual, evaluateArenaDualExpression } from "@modelscript/runtime";
import { luFactorFlat, luSolveFlat } from "@modelscript/runtime/wasm_gaussian.js";
import { rodas4p } from "../solvers/rodas4p.js";
import { autoCompositeSolve, rodas5p } from "../solvers/rodas5p.js";
import { tsit5 } from "../solvers/tsit5.js";
import { getSimulateWasmSync } from "../wasm/simulate-wasm.js";
import { DenseHermiteCheckpointTape } from "./dense-checkpoint-tape.js";
import type { ArenaSimulationResult } from "./simulate-arena.js";
import { ArenaSimulator, initializeArenaEnvironment } from "./simulate-arena.js";

export interface DaeStageLossEvaluation {
  loss: number;
  /** Gradient w.r.t differential states x: dL_stage/dx_i */
  gradState?: Map<string, number> | undefined;
  /** Gradient w.r.t algebraic variables y: dL_stage/dy_j */
  gradAlgebraic?: Map<string, number> | undefined;
  /** Direct gradient w.r.t parameters p: dL_stage/dp_k */
  gradParam?: Map<string, number> | undefined;
}

export interface DaeTerminalLossEvaluation {
  loss: number;
  /** Gradient w.r.t terminal differential states x(T): dPhi/dx_i */
  gradState?: Map<string, number> | undefined;
  /** Gradient w.r.t terminal algebraic variables y(T): dPhi/dy_j */
  gradAlgebraic?: Map<string, number> | undefined;
  /** Direct gradient w.r.t parameters p: dPhi/dp_k */
  gradParam?: Map<string, number> | undefined;
}

export type DaeAdjointProblem = DaeAdjointSolverOptions;

export interface DaeAdjointSolverOptions {
  /** Simulation start time (default: from experiment annotation or 0). */
  startTime?: number | undefined;
  /** Simulation stop time (default: from experiment annotation or 1). */
  stopTime?: number | undefined;
  /** Output communication step size. */
  step?: number | undefined;
  /** Number of output intervals. */
  numberOfIntervals?: number | undefined;
  /** Parameter overrides applied before simulation. */
  parameterOverrides?: Map<string, number> | undefined;
  /** Initial state overrides (name → value) applied at startTime. */
  initialStateOverrides?: Map<string, number> | undefined;
  /** Parameter names to compute sensitivities for. */
  parametersToDifferentiate: string[];
  /** Backward adjoint integration scheme (default: "auto", which uses implicit-trapezoidal for stiff systems). */
  adjointMethod?: "auto" | "implicit-trapezoidal" | "tr-bdf2" | "explicit-heun" | "quadrature" | "gauss" | undefined;
  /** Forward simulation integrator (default: "rk4"). Supports adaptive stiff/non-stiff integrators. */
  forwardIntegrator?: "rk4" | "tr-bdf2" | "tsit5" | "rodas4p" | "rodas5p" | "auto-composite" | undefined;
  /** Relative tolerance when using an adaptive forward integrator (default: 1e-6). */
  rtol?: number | undefined;
  /** Absolute tolerance when using an adaptive forward integrator (default: 1e-8). */
  atol?: number | undefined;
  /** Terminal cost Phi(x(T), y(T), p). */
  terminalLoss?:
    | ((
        states: Map<string, number>,
        algebraic: Map<string, number>,
        params: Map<string, number>,
      ) => DaeTerminalLossEvaluation)
    | undefined;
  /** Running stage cost L_stage(t, x(t), y(t), p). */
  stageLoss?:
    | ((
        t: number,
        states: Map<string, number>,
        algebraic: Map<string, number>,
        params: Map<string, number>,
      ) => DaeStageLossEvaluation)
    | undefined;
  /** Target trajectory for quadratic tracking loss. Supports both state and algebraic variables. */
  targetTrajectory?:
    | {
        names: string[];
        t?: number[] | undefined;
        y: number[][];
      }
    | undefined;
  /** Pre-existing checkpoint tape if re-using a forward trajectory. */
  checkpointTape?: DenseHermiteCheckpointTape | undefined;
  /** Optional Revolve-style maximum checkpoint segments kept in memory (0 = unbounded). */
  maxCheckpoints?: number | undefined;
  /** Cooperative cancellation signal. */
  signal?: AbortSignal | undefined;
}

export interface DaeAdjointSolverResult {
  /** Evaluated total scalar loss L. */
  loss: number;
  /** Exact parameter gradients dL/dp. */
  gradients: Map<string, number>;
  /** Forward simulation result. */
  trajectory: ArenaSimulationResult;
  /** Continuous Hermite checkpoint tape. */
  tape: DenseHermiteCheckpointTape;
  /** Adjoint states over time (lambda_i(t)). */
  adjointTrajectory: {
    t: number[];
    lambda: Map<string, number[]>;
  };
}

export class DaeAdjointSolver {
  private sim: ArenaSimulator;
  private stateNames: string[] = [];
  private stateNameIds: number[] = [];
  private derivNameIds: number[] = [];
  private algebraicNames: string[] = [];
  private algNameIds: number[] = [];

  constructor(public arena: DAEBuilder) {
    this.sim = new ArenaSimulator(arena);
    this.sim.prepare();
    this.discoverVariables();
  }

  private discoverVariables(): void {
    const stateVarSet = new Set(this.sim.stateVars);
    const algNames: string[] = [];
    const algIds: number[] = [];

    // All variables in execution blocks that are not states, derivatives, or parameters
    for (const block of this.sim.executionBlocks) {
      if (block.type === "single") {
        if (!stateVarSet.has(block.varIdx)) {
          const name = this.arena.getVarName(block.varIdx);
          if (!name.startsWith("der(") && !this.sim.parameters.has(name)) {
            algNames.push(name);
            algIds.push(this.arena.getVarNameId(block.varIdx));
          }
        }
      } else if (block.type === "system") {
        for (const vIdx of block.vars) {
          if (!stateVarSet.has(vIdx)) {
            const name = this.arena.getVarName(vIdx);
            if (!name.startsWith("der(") && !this.sim.parameters.has(name)) {
              algNames.push(name);
              algIds.push(this.arena.getVarNameId(vIdx));
            }
          }
        }
      }
    }

    this.algebraicNames = Array.from(new Set(algNames));
    this.algNameIds = this.algebraicNames.map((n) => this.arena.interner.intern(n));
  }

  /**
   * Computes the exact objective loss and parameter sensitivities (gradients)
   * using continuous Hermite checkpoint reconstruction and backward DAE adjoint integration.
   */
  public solve(options: DaeAdjointSolverOptions): DaeAdjointSolverResult {
    const exp = this.arena.experiment;
    const startTime = options.startTime ?? exp.startTime ?? 0;
    const stopTime = options.stopTime ?? exp.stopTime ?? 1;
    const step =
      options.step ??
      (options.numberOfIntervals
        ? (stopTime - startTime) / options.numberOfIntervals
        : (exp.interval ?? (stopTime - startTime) / 200));

    const paramsToDiff = options.parametersToDifferentiate;

    // Apply parameter overrides
    if (options.parameterOverrides) {
      for (const [name, val] of options.parameterOverrides) {
        this.sim.parameters.set(name, val);
      }
    }

    // ── Phase 1: Forward Simulation & Dense Hermite Checkpoint Recording ──
    const initRes = initializeArenaEnvironment(this.arena, this.sim, {
      startTime,
      parameterOverrides: this.sim.parameters,
      initialStateOverrides: options.initialStateOverrides,
    });

    this.stateNames = initRes.stateNames;
    this.stateNameIds = initRes.stateStringIds;
    this.derivNameIds = initRes.derivStringIds;
    const nStates = this.stateNames.length;
    const nAlg = this.algebraicNames.length;

    const valuesByStringId = new Float64Array(initRes.valuesByStringId);
    const timeId = this.arena.interner.intern("time");

    const tape =
      options.checkpointTape ??
      new DenseHermiteCheckpointTape(this.stateNames, this.algebraicNames, 256, options.maxCheckpoints ?? 0);

    const tValues: number[] = [];
    const yValues: number[][] = [];

    const steps = Math.max(Math.round((stopTime - startTime) / step), 1);
    let currentTime = startTime;

    valuesByStringId[timeId] = currentTime;
    this.sim.evaluateBlocks(valuesByStringId);
    this.sim.evaluateDerivativeEquations(valuesByStringId);

    // Initial state and derivative vectors
    const prevX = new Float64Array(nStates);
    const prevDx = new Float64Array(nStates);
    const prevY = new Float64Array(nAlg);
    const currX = new Float64Array(nStates);
    const currDx = new Float64Array(nStates);
    const currY = new Float64Array(nAlg);

    for (let i = 0; i < nStates; i++) {
      currX[i] = valuesByStringId[this.stateNameIds[i]!] ?? 0;
      currDx[i] = valuesByStringId[this.derivNameIds[i]!] ?? 0;
    }
    for (let i = 0; i < nAlg; i++) {
      currY[i] = valuesByStringId[this.algNameIds[i]!] ?? 0;
    }

    if (options.checkpointTape && options.checkpointTape.length > 0) {
      for (const seg of tape.getSegments()) {
        if (tValues.length === 0) {
          tValues.push(seg.t0);
          yValues.push(Array.from(seg.x0));
        }
        tValues.push(seg.t1);
        yValues.push(Array.from(seg.x1));
      }
    } else if (
      options.forwardIntegrator === "tsit5" ||
      options.forwardIntegrator === "rodas4p" ||
      options.forwardIntegrator === "rodas5p" ||
      options.forwardIntegrator === "auto-composite"
    ) {
      // Solver-agnostic adaptive forward integration with dense Hermite checkpoint tape recording
      const rhsFn = (tEval: number, yVec: number[]): number[] => {
        valuesByStringId[timeId] = tEval;
        for (let i = 0; i < nStates; i++) valuesByStringId[this.stateNameIds[i]!] = yVec[i] ?? 0;
        this.sim.evaluateBlocks(valuesByStringId);
        this.sim.evaluateDerivativeEquations(valuesByStringId);
        const dx = new Array<number>(nStates);
        for (let i = 0; i < nStates; i++) dx[i] = valuesByStringId[this.derivNameIds[i]!] ?? 0;
        return dx;
      };

      const y0Vec = Array.from(currX);
      const outGrid: number[] = [];
      for (let i = 0; i <= steps; i++) outGrid.push(startTime + ((stopTime - startTime) * i) / steps);
      const solverOpts = { rtol: options.rtol ?? 1e-7, atol: options.atol ?? 1e-9 };

      let trajT: number[];
      let trajY: number[][];
      if (options.forwardIntegrator === "tsit5") {
        const res = tsit5(rhsFn, startTime, y0Vec, stopTime, outGrid, solverOpts);
        trajT = res.times;
        trajY = res.states;
      } else if (options.forwardIntegrator === "rodas4p") {
        const res = rodas4p(rhsFn, startTime, y0Vec, stopTime, outGrid, solverOpts);
        trajT = res.times;
        trajY = res.states;
      } else if (options.forwardIntegrator === "rodas5p") {
        const res = rodas5p(rhsFn, startTime, y0Vec, stopTime, outGrid, solverOpts);
        trajT = res.t;
        trajY = res.y;
      } else {
        const res = autoCompositeSolve(rhsFn, startTime, y0Vec, stopTime, outGrid, solverOpts);
        trajT = res.t;
        trajY = res.y;
      }

      for (let idx = 0; idx < trajT.length; idx++) {
        const tk = trajT[idx]!;
        const xk = trajY[idx]!;
        valuesByStringId[timeId] = tk;
        for (let i = 0; i < nStates; i++) valuesByStringId[this.stateNameIds[i]!] = xk[i] ?? 0;
        this.sim.evaluateBlocks(valuesByStringId);
        this.sim.evaluateDerivativeEquations(valuesByStringId);

        if (idx > 0) {
          prevX.set(currX);
          prevDx.set(currDx);
          prevY.set(currY);
        }
        for (let i = 0; i < nStates; i++) {
          currX[i] = xk[i] ?? 0;
          currDx[i] = valuesByStringId[this.derivNameIds[i]!] ?? 0;
        }
        for (let i = 0; i < nAlg; i++) {
          currY[i] = valuesByStringId[this.algNameIds[i]!] ?? 0;
        }
        if (idx > 0 && tk > trajT[idx - 1]! + 1e-14) {
          tape.pushSegment(trajT[idx - 1]!, tk, prevX, currX, prevDx, currDx, prevY, currY);
        }
        tValues.push(tk);
        yValues.push(Array.from(currX));
      }
    } else {
      tValues.push(currentTime);
      yValues.push(Array.from(currX));

      // Forward integration loop
      for (let stepIdx = 0; stepIdx < steps; stepIdx++) {
        if (options.signal?.aborted) {
          throw new Error("DAE Adjoint integration aborted during forward pass.");
        }

        const h = Math.min(step, stopTime - currentTime);
        const tNext = currentTime + h;

        prevX.set(currX);
        prevDx.set(currDx);
        prevY.set(currY);

        // Perform forward step (TR-BDF2 for stiff systems, or RK4)
        if (options.forwardIntegrator === "tr-bdf2") {
          this.trbdf2Step(h, valuesByStringId, this.stateNameIds, this.derivNameIds, timeId, currentTime);
        } else {
          this.sim.rk4Step(h, valuesByStringId, this.stateNameIds, this.derivNameIds, timeId, currentTime);
        }

        currentTime = tNext;
        valuesByStringId[timeId] = currentTime;
        this.sim.evaluateBlocks(valuesByStringId);
        this.sim.evaluateDerivativeEquations(valuesByStringId);

        for (let i = 0; i < nStates; i++) {
          currX[i] = valuesByStringId[this.stateNameIds[i]!] ?? 0;
          currDx[i] = valuesByStringId[this.derivNameIds[i]!] ?? 0;
        }
        for (let i = 0; i < nAlg; i++) {
          currY[i] = valuesByStringId[this.algNameIds[i]!] ?? 0;
        }

        tape.pushSegment(currentTime - h, currentTime, prevX, currX, prevDx, currDx, prevY, currY);

        tValues.push(currentTime);
        yValues.push(Array.from(currX));
      }
    }

    const forwardTrajectory: ArenaSimulationResult = {
      t: tValues,
      y: yValues,
      states: this.stateNames,
    };

    // ── Phase 2: Terminal Loss & Terminal Adjoint State Initialization ──
    const currentParams = new Map(this.sim.parameters);
    const finalStateMap = tape.getStateMap(stopTime);
    const finalAlgMap = tape.getAlgebraicMap(stopTime);

    let totalLoss = 0;
    const lambda = new Map<string, number>();
    for (const name of this.stateNames) lambda.set(name, 0);

    const gradParams = new Map<string, number>();
    for (const p of paramsToDiff) gradParams.set(p, 0);

    // Terminal cost Phi(x(T), y(T), p)
    if (options.terminalLoss) {
      const termEval = options.terminalLoss(finalStateMap, finalAlgMap, currentParams);
      totalLoss += termEval.loss;

      if (termEval.gradState) {
        for (const [sName, g] of termEval.gradState) {
          lambda.set(sName, (lambda.get(sName) ?? 0) + g);
        }
      }

      // If terminal loss depends on algebraic variables y, propagate: dPhi/dx += (dPhi/dy) * (dy/dx)
      if (termEval.gradAlgebraic && termEval.gradAlgebraic.size > 0) {
        const seedVars = [...this.stateNames, ...paramsToDiff];
        const algSens = this.evaluateVariableSensitivities(
          stopTime,
          finalStateMap,
          Array.from(termEval.gradAlgebraic.keys()),
          seedVars,
        );

        for (const [algName, dPhi_dy] of termEval.gradAlgebraic) {
          const sensMap = algSens.get(algName);
          if (sensMap) {
            for (const sName of this.stateNames) {
              const dy_dx = sensMap.get(sName) ?? 0;
              lambda.set(sName, (lambda.get(sName) ?? 0) + dPhi_dy * dy_dx);
            }
            for (const pName of paramsToDiff) {
              const dy_dp = sensMap.get(pName) ?? 0;
              gradParams.set(pName, (gradParams.get(pName) ?? 0) + dPhi_dy * dy_dp);
            }
          }
        }
      }

      if (termEval.gradParam) {
        for (const [pName, g] of termEval.gradParam) {
          if (gradParams.has(pName)) {
            gradParams.set(pName, (gradParams.get(pName) ?? 0) + g);
          }
        }
      }
    }

    // Trajectory tracking MSE cost
    if (options.targetTrajectory) {
      const target = options.targetTrajectory;
      const targetTimes = target.t ?? tValues;
      const nTargetSteps = targetTimes.length;

      for (let k = 0; k < nTargetSteps; k++) {
        const tK = targetTimes[k]!;
        const sMap = tape.getStateMap(tK);
        const aMap = tape.getAlgebraicMap(tK);

        for (let nameIdx = 0; nameIdx < target.names.length; nameIdx++) {
          const varName = target.names[nameIdx]!;
          const actualVal = sMap.get(varName) ?? aMap.get(varName) ?? 0;
          const targetVal = target.y[nameIdx]?.[k] ?? target.y[k]?.[nameIdx] ?? 0;
          const diff = actualVal - targetVal;
          totalLoss += 0.5 * diff * diff;

          // If at terminal time, add to lambda(T)
          if (k === nTargetSteps - 1 && Math.abs(tK - stopTime) < 1e-8) {
            if (this.stateNames.includes(varName)) {
              lambda.set(varName, (lambda.get(varName) ?? 0) + diff);
            }
          }
        }
      }
    }

    // ── Phase 3: Continuous Backward Adjoint Integration via Hermite Tape ──
    const seedVars = [...this.stateNames, ...paramsToDiff];
    const adjointTrajectoryMap = new Map<string, number[]>();
    for (const name of this.stateNames) {
      adjointTrajectoryMap.set(name, [lambda.get(name) ?? 0]);
    }

    const wasm = getSimulateWasmSync();
    const nParams = paramsToDiff.length;
    const nSteps = tValues.length;
    const nSegs = tape.length;
    const useWasmPhase3 = wasm !== null && nStates > 0 && nSegs > 0 && nSteps >= 2;
    const stride = tape.getStride();

    const tapePtr = useWasmPhase3 ? wasm.alloc(nSegs * stride * 8) : 0;
    const interpXPtr = useWasmPhase3 ? wasm.alloc(nStates * 8) : 0;
    const interpAlgPtr = useWasmPhase3 && nAlg > 0 ? wasm.alloc(nAlg * 8) : 0;
    const lamPtr = useWasmPhase3 ? wasm.alloc(nStates * 8) : 0;
    const jyNextPtr = useWasmPhase3 ? wasm.alloc(nStates * nStates * 8) : 0;
    const jyMidPtr = useWasmPhase3 ? wasm.alloc(nStates * nStates * 8) : 0;
    const jyCurrPtr = useWasmPhase3 ? wasm.alloc(nStates * nStates * 8) : 0;
    const gyNextPtr = useWasmPhase3 ? wasm.alloc(nStates * 8) : 0;
    const gyMidPtr = useWasmPhase3 ? wasm.alloc(nStates * 8) : 0;
    const gyCurrPtr = useWasmPhase3 ? wasm.alloc(nStates * 8) : 0;
    const jpQ1Ptr = useWasmPhase3 && nParams > 0 ? wasm.alloc(nStates * nParams * 8) : 0;
    const jpQ2Ptr = useWasmPhase3 && nParams > 0 ? wasm.alloc(nStates * nParams * 8) : 0;
    const accumGradPPtr = useWasmPhase3 && nParams > 0 ? wasm.alloc(nParams * 8) : 0;

    // Packed trajectory buffers for batch quadrature (when trapezoidal rule is used)
    const timesPtr = useWasmPhase3 && nParams > 0 ? wasm.alloc(nSteps * 8) : 0;
    const lambdasPtr = useWasmPhase3 && nParams > 0 ? wasm.alloc(nSteps * nStates * 8) : 0;
    const jpsPtr = useWasmPhase3 && nParams > 0 ? wasm.alloc(nSteps * nStates * nParams * 8) : 0;
    const dgDpPtr = useWasmPhase3 && nParams > 0 ? wasm.alloc(nSteps * nParams * 8) : 0;
    const batchGradPPtr = useWasmPhase3 && nParams > 0 ? wasm.alloc(nParams * 8) : 0;

    let hintSegIdx = Math.max(0, nSegs - 1);
    const invSqrt3 = 1.0 / Math.sqrt(3.0);

    try {
      if (useWasmPhase3 && wasm) {
        new Float64Array(wasm.memory.buffer, tapePtr, nSegs * stride).set(
          tape.getFlatBuffer().subarray(0, nSegs * stride),
        );
        if (accumGradPPtr !== 0) {
          new Float64Array(wasm.memory.buffer, accumGradPPtr, nParams).fill(0.0);
        }
        if (timesPtr !== 0) {
          new Float64Array(wasm.memory.buffer, timesPtr, nSteps).set(tValues);
        }
      }

      const getTapeStateMap = (t: number): Map<string, number> => {
        if (useWasmPhase3 && wasm && tapePtr !== 0) {
          const segIdx = wasm.adjoint_hermite_interp(tapePtr, nSegs, nStates, nAlg, t, hintSegIdx, interpXPtr, 0, 0);
          if (segIdx >= 0) {
            hintSegIdx = segIdx;
            const arr = new Float64Array(wasm.memory.buffer, interpXPtr, nStates);
            const m = new Map<string, number>();
            for (let i = 0; i < nStates; i++) m.set(this.stateNames[i]!, arr[i]!);
            return m;
          }
        }
        return tape.getStateMap(t);
      };

      const getTapeAlgMap = (t: number): Map<string, number> => {
        if (useWasmPhase3 && wasm && tapePtr !== 0 && nAlg > 0 && interpAlgPtr !== 0) {
          const segIdx = wasm.adjoint_hermite_interp(tapePtr, nSegs, nStates, nAlg, t, hintSegIdx, 0, 0, interpAlgPtr);
          if (segIdx >= 0) {
            hintSegIdx = segIdx;
            const arr = new Float64Array(wasm.memory.buffer, interpAlgPtr, nAlg);
            const m = new Map<string, number>();
            for (let i = 0; i < nAlg; i++) m.set(this.algebraicNames[i]!, arr[i]!);
            return m;
          }
        }
        return tape.getAlgebraicMap(t);
      };

      const evalStageGradAt = (
        tEval: number,
        stateMap: Map<string, number>,
      ): { gradX: Map<string, number>; gradP: Map<string, number>; loss: number } => {
        let gradX = new Map<string, number>();
        let gradP = new Map<string, number>();
        let loss = 0;
        if (options.stageLoss) {
          const algMap = getTapeAlgMap(tEval);
          const evalRes = options.stageLoss(tEval, stateMap, algMap, currentParams);
          loss = evalRes.loss;
          gradX = evalRes.gradState ?? new Map();
          gradP = evalRes.gradParam ?? new Map();
          if (evalRes.gradAlgebraic && evalRes.gradAlgebraic.size > 0) {
            const algSens = this.evaluateVariableSensitivities(
              tEval,
              stateMap,
              Array.from(evalRes.gradAlgebraic.keys()),
              seedVars,
            );
            for (const [algName, dL_dy] of evalRes.gradAlgebraic) {
              const sens = algSens.get(algName);
              if (sens) {
                for (const sName of this.stateNames) {
                  gradX.set(sName, (gradX.get(sName) ?? 0) + dL_dy * (sens.get(sName) ?? 0));
                }
                for (const pName of paramsToDiff) {
                  gradP.set(pName, (gradP.get(pName) ?? 0) + dL_dy * (sens.get(pName) ?? 0));
                }
              }
            }
          }
        }
        return { gradX, gradP, loss };
      };

      const packStateJacobian = (jacMap: Map<string, Map<string, number>>, out: Float64Array): void => {
        for (let i = 0; i < nStates; i++) {
          const rowMap = jacMap.get(this.stateNames[i]!);
          const rowOff = i * nStates;
          for (let j = 0; j < nStates; j++) {
            out[rowOff + j] = rowMap?.get(this.stateNames[j]!) ?? 0;
          }
        }
      };

      const packParamJacobian = (jacMap: Map<string, Map<string, number>>, out: Float64Array, baseOffset = 0): void => {
        for (let i = 0; i < nStates; i++) {
          const rowMap = jacMap.get(this.stateNames[i]!);
          const rowOff = baseOffset + i * nParams;
          for (let p = 0; p < nParams; p++) {
            out[rowOff + p] = rowMap?.get(paramsToDiff[p]!) ?? 0;
          }
        }
      };

      const packStageGradX = (gMap: Map<string, number>, out: Float64Array): void => {
        for (let i = 0; i < nStates; i++) {
          out[i] = gMap.get(this.stateNames[i]!) ?? 0;
        }
      };

      let usedRk4Count = 0;
      let usedTrapCount = 0;
      const trapMixedIndices: number[] = [];

      const storeBatchNode = (
        stepIdx: number,
        lamMap: Map<string, number>,
        jacMap: Map<string, Map<string, number>>,
        stageGradP: Map<string, number>,
      ): void => {
        if (!useWasmPhase3 || !wasm || nParams <= 0 || lambdasPtr === 0) return;
        const lamView = new Float64Array(wasm.memory.buffer, lambdasPtr + stepIdx * nStates * 8, nStates);
        for (let i = 0; i < nStates; i++) lamView[i] = lamMap.get(this.stateNames[i]!) ?? 0;

        const jpView = new Float64Array(
          wasm.memory.buffer,
          jpsPtr + stepIdx * nStates * nParams * 8,
          nStates * nParams,
        );
        packParamJacobian(jacMap, jpView);

        const dgView = new Float64Array(wasm.memory.buffer, dgDpPtr + stepIdx * nParams * 8, nParams);
        for (let p = 0; p < nParams; p++) dgView[p] = stageGradP.get(paramsToDiff[p]!) ?? 0;
      };

      for (let k = nSteps - 2; k >= 0; k--) {
        if (options.signal?.aborted) {
          throw new Error("DAE Adjoint integration aborted during backward pass.");
        }

        const tNext = tValues[k + 1]!;
        const tCurr = tValues[k]!;
        const dt = tNext - tCurr;

        const stateNext = getTapeStateMap(tNext);
        const stateCurr = getTapeStateMap(tCurr);

        // Evaluate system Jacobians at tNext and tCurr
        const jacNext = this.sim.evaluateRHSWithJacobian(tNext, stateNext, undefined, seedVars);
        const jacCurr = this.sim.evaluateRHSWithJacobian(tCurr, stateCurr, undefined, seedVars);

        // Evaluate stage loss gradients at tNext and tCurr
        const stageNext = evalStageGradAt(tNext, stateNext);
        const stageCurr = evalStageGradAt(tCurr, stateCurr);
        if (options.stageLoss) {
          totalLoss += 0.5 * (stageNext.loss + stageCurr.loss) * dt;
        }
        const stageGradXNext = stageNext.gradX;
        const stageGradPNext = stageNext.gradP;
        const stageGradXCurr = stageCurr.gradX;
        const stageGradPCurr = stageCurr.gradP;

        // Trajectory tracking stage loss contribution
        if (options.targetTrajectory) {
          const target = options.targetTrajectory;
          const targetTimes = target.t ?? tValues;
          for (let nameIdx = 0; nameIdx < target.names.length; nameIdx++) {
            const varName = target.names[nameIdx]!;
            if (this.stateNames.includes(varName)) {
              const series =
                Array.isArray(target.y[nameIdx]) && (target.y[nameIdx] as number[]).length === targetTimes.length
                  ? (target.y[nameIdx] as number[])
                  : target.y.map((row) => row[nameIdx] ?? 0);

              const actualValNext = stateNext.get(varName) ?? 0;
              const targetValNext = target.t
                ? interpolateSeries(targetTimes, series, tNext)
                : (target.y[nameIdx]?.[k + 1] ?? target.y[k + 1]?.[nameIdx] ?? 0);
              const diffNext = actualValNext - targetValNext;
              stageGradXNext.set(varName, (stageGradXNext.get(varName) ?? 0) + diffNext);

              const actualValCurr = stateCurr.get(varName) ?? 0;
              const targetValCurr = target.t
                ? interpolateSeries(targetTimes, series, tCurr)
                : (target.y[nameIdx]?.[k] ?? target.y[k]?.[nameIdx] ?? 0);
              const diffCurr = actualValCurr - targetValCurr;
              stageGradXCurr.set(varName, (stageGradXCurr.get(varName) ?? 0) + diffCurr);
            }
          }
        }

        const lambdaNext = new Map(lambda);
        if (k === nSteps - 2 && useWasmPhase3 && nParams > 0) {
          storeBatchNode(k + 1, lambdaNext, jacNext.J, stageGradPNext);
        }

        // Estimate stiffness norm: ||J||_F and max diagonal entry of J
        let jNormSq = 0;
        let maxDiag = 0;
        for (let i = 0; i < nStates; i++) {
          const sNameI = this.stateNames[i]!;
          for (let j = 0; j < nStates; j++) {
            const sNameJ = this.stateNames[j]!;
            const df_dx = jacCurr.J.get(sNameI)?.get(sNameJ) ?? 0;
            jNormSq += df_dx * df_dx;
            if (i === j) {
              maxDiag = Math.max(maxDiag, Math.abs(df_dx));
            }
          }
        }
        const isStiff = dt * Math.sqrt(jNormSq) > 1.0 || dt * maxDiag > 1.5;
        const adjointScheme =
          options.adjointMethod && options.adjointMethod !== "auto"
            ? options.adjointMethod
            : isStiff
              ? "implicit-trapezoidal"
              : "explicit-heun";

        let stepHandledGradPWithRk4 = false;

        if (
          useWasmPhase3 &&
          wasm &&
          (!options.adjointMethod || options.adjointMethod === "auto") &&
          !isStiff &&
          dt >= 0
        ) {
          // Non-stiff auto path: 4th-order RK4 backward step + 2-point Gauss-Legendre quadrature in WASM
          const tMid = 0.5 * (tCurr + tNext);
          const stateMid = getTapeStateMap(tMid);
          const jacMid = this.sim.evaluateRHSWithJacobian(tMid, stateMid, undefined, seedVars);

          const lamView = new Float64Array(wasm.memory.buffer, lamPtr, nStates);
          for (let i = 0; i < nStates; i++) lamView[i] = lambdaNext.get(this.stateNames[i]!) ?? 0;
          packStateJacobian(jacNext.J, new Float64Array(wasm.memory.buffer, jyNextPtr, nStates * nStates));
          packStateJacobian(jacMid.J, new Float64Array(wasm.memory.buffer, jyMidPtr, nStates * nStates));
          packStateJacobian(jacCurr.J, new Float64Array(wasm.memory.buffer, jyCurrPtr, nStates * nStates));

          const hasStageX =
            stageGradXNext.size > 0 ||
            stageGradXCurr.size > 0 ||
            Boolean(options.stageLoss) ||
            Boolean(options.targetTrajectory);
          let effGyMidPtr = 0;
          if (hasStageX) {
            packStageGradX(stageGradXNext, new Float64Array(wasm.memory.buffer, gyNextPtr, nStates));
            packStageGradX(stageGradXCurr, new Float64Array(wasm.memory.buffer, gyCurrPtr, nStates));
            let stageGradXMid = evalStageGradAt(tMid, stateMid).gradX;
            if (options.targetTrajectory) {
              const target = options.targetTrajectory;
              const targetTimes = target.t ?? tValues;
              for (let nameIdx = 0; nameIdx < target.names.length; nameIdx++) {
                const varName = target.names[nameIdx]!;
                if (this.stateNames.includes(varName)) {
                  const series =
                    Array.isArray(target.y[nameIdx]) && (target.y[nameIdx] as number[]).length === targetTimes.length
                      ? (target.y[nameIdx] as number[])
                      : target.y.map((row) => row[nameIdx] ?? 0);
                  const targetValMid = interpolateSeries(targetTimes, series, tMid);
                  const diffMid = (stateMid.get(varName) ?? 0) - targetValMid;
                  stageGradXMid.set(varName, (stageGradXMid.get(varName) ?? 0) + diffMid);
                }
              }
            }
            packStageGradX(stageGradXMid, new Float64Array(wasm.memory.buffer, gyMidPtr, nStates));
            effGyMidPtr = gyMidPtr;
          }

          if (nParams > 0) {
            const offset = 0.5 * dt * invSqrt3;
            const tQ1 = tMid - offset;
            const tQ2 = tMid + offset;
            const stateQ1 = getTapeStateMap(tQ1);
            const stateQ2 = getTapeStateMap(tQ2);
            const jacQ1 = this.sim.evaluateRHSWithJacobian(tQ1, stateQ1, undefined, seedVars);
            const jacQ2 = this.sim.evaluateRHSWithJacobian(tQ2, stateQ2, undefined, seedVars);
            packParamJacobian(jacQ1.J, new Float64Array(wasm.memory.buffer, jpQ1Ptr, nStates * nParams));
            packParamJacobian(jacQ2.J, new Float64Array(wasm.memory.buffer, jpQ2Ptr, nStates * nParams));
          }

          const rkOk = wasm.adjoint_rk4_backward_step(
            nStates,
            nParams,
            dt,
            lamPtr,
            jyNextPtr,
            jyMidPtr,
            jyCurrPtr,
            hasStageX ? gyNextPtr : 0,
            effGyMidPtr,
            hasStageX ? gyCurrPtr : 0,
            jpQ1Ptr,
            jpQ2Ptr,
            lamPtr,
            accumGradPPtr,
          );

          if (rkOk === 1) {
            const outLam = new Float64Array(wasm.memory.buffer, lamPtr, nStates);
            for (let i = 0; i < nStates; i++) {
              const xName = this.stateNames[i]!;
              const updated = outLam[i]!;
              lambda.set(xName, updated);
              adjointTrajectoryMap.get(xName)?.push(updated);
            }
            for (const pName of paramsToDiff) {
              const directP = 0.5 * ((stageGradPNext.get(pName) ?? 0) + (stageGradPCurr.get(pName) ?? 0)) * dt;
              if (directP !== 0) {
                gradParams.set(pName, (gradParams.get(pName) ?? 0) + directP);
              }
            }
            stepHandledGradPWithRk4 = true;
            usedRk4Count++;
          }
        }

        if (!stepHandledGradPWithRk4) {
          if (
            (adjointScheme === "implicit-trapezoidal" || adjointScheme === "quadrature" || adjointScheme === "gauss") &&
            nStates > 0
          ) {
            // Unconditionally A-stable Implicit Trapezoidal (Crank-Nicolson) backward step:
            // (I - (dt/2) * J(tCurr)^T) * lambda(tCurr) = lambda(tNext) + (dt/2) * (J(tNext)^T * lambda(tNext) + g(tNext) + g(tCurr))
            const n = nStates;
            const M_flat = new Float64Array(n * n);
            const b = new Float64Array(n);

            // Compute vjpNext = J(tNext)^T * lambda(tNext)
            const vjpNext = new Float64Array(n);
            for (let i = 0; i < n; i++) {
              const xName = this.stateNames[i]!;
              let sum = 0;
              for (let j = 0; j < n; j++) {
                const fName = this.stateNames[j]!;
                const df_dx = jacNext.J.get(fName)?.get(xName) ?? 0;
                const lambda_f = lambdaNext.get(fName) ?? 0;
                sum += df_dx * lambda_f;
              }
              vjpNext[i] = sum;
            }

            // Construct RHS vector b and Matrix M = I - (dt/2) * J(tCurr)^T
            for (let i = 0; i < n; i++) {
              const xNameI = this.stateNames[i]!;
              const gNextI = stageGradXNext.get(xNameI) ?? 0;
              const gCurrI = stageGradXCurr.get(xNameI) ?? 0;
              const lamNextI = lambdaNext.get(xNameI) ?? 0;
              b[i] = lamNextI + 0.5 * dt * (vjpNext[i]! + gNextI + gCurrI);

              for (let j = 0; j < n; j++) {
                const xNameJ = this.stateNames[j]!;
                // J(tCurr)^T[i, j] = J(tCurr)[j, i] = d f_j / d x_i
                const df_dx = jacCurr.J.get(xNameJ)?.get(xNameI) ?? 0;
                const identity = i === j ? 1.0 : 0.0;
                M_flat[i * n + j] = identity - 0.5 * dt * df_dx;
              }
            }

            const fact = luFactorFlat(M_flat, n);
            const lambdaSol = new Float64Array(b);
            luSolveFlat(fact, lambdaSol);

            for (let i = 0; i < n; i++) {
              const xName = this.stateNames[i]!;
              const updated = lambdaSol[i]!;
              lambda.set(xName, updated);
              adjointTrajectoryMap.get(xName)?.push(updated);
            }
          } else if (adjointScheme === "tr-bdf2" && nStates > 0) {
            // L-stable TR-BDF2 backward step for ultra-stiff systems
            const n = nStates;
            const gamma = 2.0 - Math.SQRT2; // ≈ 0.585786
            const d = gamma / 2.0; // ≈ 0.292893
            const h1 = gamma * dt;
            const tMid = tNext - h1;

            const stateMid = getTapeStateMap(tMid);
            const jacMid = this.sim.evaluateRHSWithJacobian(tMid, stateMid, undefined, seedVars);

            let stageGradXMid = new Map<string, number>();
            if (options.stageLoss) {
              const algMid = getTapeAlgMap(tMid);
              const evalMid = options.stageLoss(tMid, stateMid, algMid, currentParams);
              stageGradXMid = evalMid.gradState ?? new Map();
            }

            // Stage 1: Trapezoidal half-step to tMid
            const M1_flat = new Float64Array(n * n);
            const b1 = new Float64Array(n);

            const vjpNext = new Float64Array(n);
            for (let i = 0; i < n; i++) {
              const xName = this.stateNames[i]!;
              let sum = 0;
              for (let j = 0; j < n; j++) {
                const fName = this.stateNames[j]!;
                const df_dx = jacNext.J.get(fName)?.get(xName) ?? 0;
                const lambda_f = lambdaNext.get(fName) ?? 0;
                sum += df_dx * lambda_f;
              }
              vjpNext[i] = sum;
            }

            for (let i = 0; i < n; i++) {
              const xNameI = this.stateNames[i]!;
              const gNextI = stageGradXNext.get(xNameI) ?? 0;
              const gMidI = stageGradXMid.get(xNameI) ?? 0;
              const lamNextI = lambdaNext.get(xNameI) ?? 0;
              b1[i] = lamNextI + 0.5 * h1 * (vjpNext[i]! + gNextI + gMidI);

              for (let j = 0; j < n; j++) {
                const xNameJ = this.stateNames[j]!;
                const df_dx = jacMid.J.get(xNameJ)?.get(xNameI) ?? 0;
                const identity = i === j ? 1.0 : 0.0;
                M1_flat[i * n + j] = identity - 0.5 * h1 * df_dx;
              }
            }

            const fact1 = luFactorFlat(M1_flat, n);
            const lambdaMid = new Float64Array(b1);
            luSolveFlat(fact1, lambdaMid);

            // Stage 2: BDF2 step to tCurr
            const w1 = 1.0 / (gamma * (2.0 - gamma));
            const w2 = Math.pow(1.0 - gamma, 2) / (gamma * (2.0 - gamma));

            const M2_flat = new Float64Array(n * n);
            const b2 = new Float64Array(n);

            for (let i = 0; i < n; i++) {
              const xNameI = this.stateNames[i]!;
              const gCurrI = stageGradXCurr.get(xNameI) ?? 0;
              const lamNextI = lambdaNext.get(xNameI) ?? 0;
              b2[i] = w1 * lambdaMid[i]! - w2 * lamNextI + d * dt * gCurrI;

              for (let j = 0; j < n; j++) {
                const xNameJ = this.stateNames[j]!;
                const df_dx = jacCurr.J.get(xNameJ)?.get(xNameI) ?? 0;
                const identity = i === j ? 1.0 : 0.0;
                M2_flat[i * n + j] = identity - d * dt * df_dx;
              }
            }

            const fact2 = luFactorFlat(M2_flat, n);
            const lambdaSol = new Float64Array(b2);
            luSolveFlat(fact2, lambdaSol);

            for (let i = 0; i < n; i++) {
              const xName = this.stateNames[i]!;
              const updated = lambdaSol[i]!;
              lambda.set(xName, updated);
              adjointTrajectoryMap.get(xName)?.push(updated);
            }
          } else {
            // Explicit Heun (RK2) backward step for lambda
            const k1 = new Map<string, number>();
            for (const xName of this.stateNames) {
              let vjpX = 0;
              for (const [fName, fJac] of jacNext.J) {
                const lambda_f = lambdaNext.get(fName) ?? 0;
                const df_dx = fJac.get(xName) ?? 0;
                vjpX += lambda_f * df_dx;
              }
              const gX = stageGradXNext.get(xName) ?? 0;
              k1.set(xName, -vjpX - gX);
            }

            const lambdaPred = new Map<string, number>();
            for (const xName of this.stateNames) {
              lambdaPred.set(xName, (lambdaNext.get(xName) ?? 0) - dt * (k1.get(xName) ?? 0));
            }

            const k2 = new Map<string, number>();
            for (const xName of this.stateNames) {
              let vjpX = 0;
              for (const [fName, fJac] of jacCurr.J) {
                const lambda_f = lambdaPred.get(fName) ?? 0;
                const df_dx = fJac.get(xName) ?? 0;
                vjpX += lambda_f * df_dx;
              }
              const gX = stageGradXCurr.get(xName) ?? 0;
              k2.set(xName, -vjpX - gX);
            }

            for (const xName of this.stateNames) {
              const nextVal = lambdaNext.get(xName) ?? 0;
              const slope = 0.5 * ((k1.get(xName) ?? 0) + (k2.get(xName) ?? 0));
              const updated = nextVal - slope * dt;
              lambda.set(xName, updated);
              adjointTrajectoryMap.get(xName)?.push(updated);
            }
          }

          // Accumulate parameter sensitivity integral over [tCurr, tNext]
          if (adjointScheme === "quadrature" || adjointScheme === "gauss") {
            // 2-point Gauss-Legendre quadrature (4th-order accurate per segment):
            // nodes t_{q1,2} = tMid ± dt / (2 * sqrt(3)), weights = dt / 2
            const tMid = 0.5 * (tCurr + tNext);
            const offset = 0.5 * dt * invSqrt3;
            const qNodes = [tMid - offset, tMid + offset];
            const qAlphas = [0.5 - 0.5 * invSqrt3, 0.5 + 0.5 * invSqrt3];
            for (let q = 0; q < 2; q++) {
              const tq = qNodes[q]!;
              const alpha = qAlphas[q]!;
              const stateQ = getTapeStateMap(tq);
              const jacQ = this.sim.evaluateRHSWithJacobian(tq, stateQ, undefined, seedVars);
              for (const pName of paramsToDiff) {
                let vjpPQ = 0;
                for (const [fName, fJac] of jacQ.J) {
                  const lamQ = (1 - alpha) * (lambda.get(fName) ?? 0) + alpha * (lambdaNext.get(fName) ?? 0);
                  vjpPQ += lamQ * (fJac.get(pName) ?? 0);
                }
                const stagePQ =
                  (1 - alpha) * (stageGradPCurr.get(pName) ?? 0) + alpha * (stageGradPNext.get(pName) ?? 0);
                gradParams.set(pName, (gradParams.get(pName) ?? 0) + 0.5 * dt * (vjpPQ + stagePQ));
              }
            }
          } else if (useWasmPhase3 && nParams > 0) {
            usedTrapCount++;
            trapMixedIndices.push(k);
          } else {
            for (const pName of paramsToDiff) {
              let vjpPNext = 0;
              for (const [fName, fJac] of jacNext.J) {
                const lambda_f = lambdaNext.get(fName) ?? 0;
                const df_dp = fJac.get(pName) ?? 0;
                vjpPNext += lambda_f * df_dp;
              }
              const contribNext = vjpPNext + (stageGradPNext.get(pName) ?? 0);

              let vjpPCurr = 0;
              for (const [fName, fJac] of jacCurr.J) {
                const lambda_f = lambda.get(fName) ?? 0;
                const df_dp = fJac.get(pName) ?? 0;
                vjpPCurr += lambda_f * df_dp;
              }
              const contribCurr = vjpPCurr + (stageGradPCurr.get(pName) ?? 0);

              const deltaP = 0.5 * (contribNext + contribCurr) * dt;
              gradParams.set(pName, (gradParams.get(pName) ?? 0) + deltaP);
            }
          }
        }

        if (useWasmPhase3 && nParams > 0) {
          storeBatchNode(k, lambda, jacCurr.J, stageGradPCurr);
        }
      }

      if (useWasmPhase3 && wasm && nParams > 0) {
        if (usedRk4Count > 0 && accumGradPPtr !== 0) {
          const rk4GradP = new Float64Array(wasm.memory.buffer, accumGradPPtr, nParams);
          for (let p = 0; p < nParams; p++) {
            const pName = paramsToDiff[p]!;
            gradParams.set(pName, (gradParams.get(pName) ?? 0) + rk4GradP[p]!);
          }
        }
        if (usedTrapCount > 0 && batchGradPPtr !== 0) {
          if (usedRk4Count === 0 && usedTrapCount === nSteps - 1) {
            // Single vectorized WASM batch quadrature pass across the entire trajectory
            const qOk = wasm.adjoint_batch_quadrature(
              nSteps,
              nStates,
              nParams,
              timesPtr,
              lambdasPtr,
              jpsPtr,
              dgDpPtr,
              0,
              batchGradPPtr,
            );
            if (qOk === 1) {
              const outGrad = new Float64Array(wasm.memory.buffer, batchGradPPtr, nParams);
              for (let p = 0; p < nParams; p++) {
                const pName = paramsToDiff[p]!;
                gradParams.set(pName, (gradParams.get(pName) ?? 0) + outGrad[p]!);
              }
            }
          } else {
            // Mixed auto trajectory: run batch quadrature on each contiguous non-RK4 segment
            for (const segStart of trapMixedIndices) {
              const tOff = segStart * 8;
              const lOff = segStart * nStates * 8;
              const jpOff = segStart * nStates * nParams * 8;
              const dgOff = segStart * nParams * 8;
              const qOk = wasm.adjoint_batch_quadrature(
                2,
                nStates,
                nParams,
                timesPtr + tOff,
                lambdasPtr + lOff,
                jpsPtr + jpOff,
                dgDpPtr + dgOff,
                0,
                batchGradPPtr,
              );
              if (qOk === 1) {
                const outGrad = new Float64Array(wasm.memory.buffer, batchGradPPtr, nParams);
                for (let p = 0; p < nParams; p++) {
                  const pName = paramsToDiff[p]!;
                  gradParams.set(pName, (gradParams.get(pName) ?? 0) + outGrad[p]!);
                }
              }
            }
          }
        }
      }
    } finally {
      if (useWasmPhase3 && wasm) {
        if (tapePtr) wasm.free(tapePtr);
        if (interpXPtr) wasm.free(interpXPtr);
        if (interpAlgPtr) wasm.free(interpAlgPtr);
        if (lamPtr) wasm.free(lamPtr);
        if (jyNextPtr) wasm.free(jyNextPtr);
        if (jyMidPtr) wasm.free(jyMidPtr);
        if (jyCurrPtr) wasm.free(jyCurrPtr);
        if (gyNextPtr) wasm.free(gyNextPtr);
        if (gyMidPtr) wasm.free(gyMidPtr);
        if (gyCurrPtr) wasm.free(gyCurrPtr);
        if (jpQ1Ptr) wasm.free(jpQ1Ptr);
        if (jpQ2Ptr) wasm.free(jpQ2Ptr);
        if (accumGradPPtr) wasm.free(accumGradPPtr);
        if (timesPtr) wasm.free(timesPtr);
        if (lambdasPtr) wasm.free(lambdasPtr);
        if (jpsPtr) wasm.free(jpsPtr);
        if (dgDpPtr) wasm.free(dgDpPtr);
        if (batchGradPPtr) wasm.free(batchGradPPtr);
      }
    }

    // Chronological ordering of adjoint trajectories
    for (const arr of adjointTrajectoryMap.values()) arr.reverse();

    return {
      loss: totalLoss,
      gradients: gradParams,
      trajectory: forwardTrajectory,
      tape,
      adjointTrajectory: {
        t: tValues,
        lambda: adjointTrajectoryMap,
      },
    };
  }

  /**
   * Computes sensitivities dy/dv for observed algebraic variables y w.r.t seed variables v.
   */
  private evaluateVariableSensitivities(
    time: number,
    stateValues: Map<string, number>,
    targetVars: string[],
    seedVars: string[],
  ): Map<string, Map<string, number>> {
    const envSize = Math.max(this.arena.interner.size + 256, 4096);
    const valuesByStringId = new Float64Array(envSize);

    for (const [name, val] of this.sim.parameters) {
      valuesByStringId[this.arena.interner.intern(name)] = val;
    }
    for (const [name, val] of stateValues) {
      valuesByStringId[this.arena.interner.intern(name)] = val;
    }
    const timeId = this.arena.interner.intern("time");
    valuesByStringId[timeId] = time;

    this.sim.evaluateBlocks(valuesByStringId);

    const result = new Map<string, Map<string, number>>();
    for (const tVar of targetVars) {
      result.set(tVar, new Map());
    }

    for (const seedVar of seedVars) {
      const dualEnv = new Array<Dual>(envSize);
      for (let sid = 0; sid < envSize; sid++) {
        dualEnv[sid] = Dual.constant(valuesByStringId[sid] ?? 0);
      }

      const seedNameId = this.arena.interner.intern(seedVar);
      if (seedNameId < envSize) {
        dualEnv[seedNameId] = new Dual(valuesByStringId[seedNameId] ?? 0, 1.0);
      }

      // Propagate dual numbers through execution blocks
      for (const block of this.sim.executionBlocks) {
        if (block.type === "single") {
          const val = evaluateArenaDualExpression(this.arena, block.exprId, dualEnv);
          if (val !== null) {
            const varNameId = this.arena.getVarNameId(block.varIdx);
            dualEnv[varNameId] = val;
          }
        } else if (block.type === "system") {
          this.sim.propagateSystemBlockDual(block, valuesByStringId, dualEnv);
        }
      }

      for (const tVar of targetVars) {
        const tId = this.arena.interner.intern(tVar);
        const dualVal = dualEnv[tId];
        result.get(tVar)!.set(seedVar, dualVal ? dualVal.dot : 0);
      }
    }

    return result;
  }

  /**
   * Performs an L-stable composite TR-BDF2 step for stiff forward DAE integration.
   */
  public trbdf2Step(
    h: number,
    vals: Float64Array,
    stateIds: number[],
    derivIds: number[],
    timeId: number,
    t: number,
  ): void {
    const n = stateIds.length;
    if (n === 0) return;

    const gamma = 2.0 - Math.SQRT2; // ≈ 0.585786
    const d = gamma / 2.0;

    // Save initial states y0 and derivatives f0
    const y0 = new Float64Array(n);
    const f0 = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      y0[i] = vals[stateIds[i]!] ?? 0;
      f0[i] = vals[derivIds[i]!] ?? 0;
    }

    const h1 = gamma * h;
    const tGamma = t + h1;

    // Helper to evaluate f(tEval, yEval) and state Jacobian J
    const evalAt = (tEval: number, yEval: Float64Array): { f: Float64Array; J: Float64Array } => {
      for (let i = 0; i < n; i++) vals[stateIds[i]!] = yEval[i]!;
      vals[timeId] = tEval;
      this.sim.evaluateBlocks(vals);
      this.sim.evaluateDerivativeEquations(vals);

      const fVec = new Float64Array(n);
      for (let i = 0; i < n; i++) fVec[i] = vals[derivIds[i]!] ?? 0;

      // Numerical finite difference Jacobian for states
      const J_flat = new Float64Array(n * n);
      const eps = 1e-7;
      const yPert = new Float64Array(yEval);
      for (let j = 0; j < n; j++) {
        const orig = yPert[j]!;
        const delta = Math.max(eps, eps * Math.abs(orig));
        yPert[j] = orig + delta;

        for (let i = 0; i < n; i++) vals[stateIds[i]!] = yPert[i]!;
        this.sim.evaluateBlocks(vals);
        this.sim.evaluateDerivativeEquations(vals);

        for (let i = 0; i < n; i++) {
          const fPert = vals[derivIds[i]!] ?? 0;
          J_flat[i * n + j] = (fPert - fVec[i]!) / delta;
        }

        yPert[j] = orig;
      }

      // Restore
      for (let i = 0; i < n; i++) vals[stateIds[i]!] = yEval[i]!;
      this.sim.evaluateBlocks(vals);
      this.sim.evaluateDerivativeEquations(vals);

      return { f: fVec, J: J_flat };
    };

    // Stage 1: Trapezoidal solve for yGamma
    // Residual: R1 = yGamma - y0 - 0.5 * h1 * (f0 + f(tGamma, yGamma)) = 0
    const yGamma = new Float64Array(y0);
    for (let i = 0; i < n; i++) yGamma[i] = yGamma[i]! + h1 * f0[i]!;

    for (let iter = 0; iter < 5; iter++) {
      const { f: fGamma, J: JGamma } = evalAt(tGamma, yGamma);
      const R1 = new Float64Array(n);
      let rNorm = 0;
      for (let i = 0; i < n; i++) {
        R1[i] = yGamma[i]! - y0[i]! - 0.5 * h1 * (f0[i]! + fGamma[i]!);
        rNorm += R1[i]! * R1[i]!;
      }
      if (Math.sqrt(rNorm) < 1e-11) break;

      // M1 = I - 0.5 * h1 * JGamma
      const M1 = new Float64Array(n * n);
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
          M1[i * n + j] = (i === j ? 1.0 : 0.0) - 0.5 * h1 * JGamma[i * n + j]!;
        }
      }

      const fact1 = luFactorFlat(M1, n);
      const deltaY = new Float64Array(R1);
      luSolveFlat(fact1, deltaY);

      for (let i = 0; i < n; i++) yGamma[i] = yGamma[i]! - deltaY[i]!;
    }

    // Stage 2: BDF2 solve for y1
    // y1 - w1 * yGamma + w2 * y0 - d * h * f(t + h, y1) = 0
    const w1 = 1.0 / (gamma * (2.0 - gamma));
    const w2 = Math.pow(1.0 - gamma, 2) / (gamma * (2.0 - gamma));
    const tNext = t + h;

    const y1 = new Float64Array(yGamma);
    for (let iter = 0; iter < 5; iter++) {
      const { f: f1, J: J1 } = evalAt(tNext, y1);
      const R2 = new Float64Array(n);
      let rNorm = 0;
      for (let i = 0; i < n; i++) {
        R2[i] = y1[i]! - w1 * yGamma[i]! + w2 * y0[i]! - d * h * f1[i]!;
        rNorm += R2[i]! * R2[i]!;
      }
      if (Math.sqrt(rNorm) < 1e-11) break;

      // M2 = I - d * h * J1
      const M2 = new Float64Array(n * n);
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
          M2[i * n + j] = (i === j ? 1.0 : 0.0) - d * h * J1[i * n + j]!;
        }
      }

      const fact2 = luFactorFlat(M2, n);
      const deltaY = new Float64Array(R2);
      luSolveFlat(fact2, deltaY);

      for (let i = 0; i < n; i++) y1[i] = y1[i]! - deltaY[i]!;
    }

    // Update vals with final state y1 at tNext
    for (let i = 0; i < n; i++) vals[stateIds[i]!] = y1[i]!;
    vals[timeId] = tNext;
    this.sim.evaluateBlocks(vals);
    this.sim.evaluateDerivativeEquations(vals);
  }
}

/**
 * Convenient entry point for solving DAE continuous adjoint sensitivities.
 */
export function solveDaeAdjoint(arena: DAEBuilder, options: DaeAdjointSolverOptions): DaeAdjointSolverResult {
  const solver = new DaeAdjointSolver(arena);
  return solver.solve(options);
}

function interpolateSeries(times: number[], values: number[], t: number): number {
  const n = times.length;
  if (n === 0) return 0;
  if (t <= times[0]!) return values[0] ?? 0;
  if (t >= times[n - 1]!) return values[n - 1] ?? 0;

  let lo = 0;
  let hi = n - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid]! <= t) lo = mid;
    else hi = mid;
  }

  const t0 = times[lo]!;
  const t1 = times[hi]!;
  const v0 = values[lo] ?? 0;
  const v1 = values[hi] ?? 0;
  if (t1 === t0) return v0;
  return v0 + ((t - t0) / (t1 - t0)) * (v1 - v0);
}

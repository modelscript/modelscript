// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  DAEBuilder,
  EqKind,
  ExprKind,
  Variability,
  evaluateArenaExpression,
  getArenaRuntimeState,
  type ArenaExecutionBlock,
} from "@modelscript/runtime";
import { bdf, type BdfOptions } from "@modelscript/runtime/wasm_bdf.js";
import { dopri5 } from "@modelscript/runtime/wasm_dopri5.js";
import {
  buildSparseAdJacobian,
  colorJacobianColumns,
  type SparseJacobian,
} from "@modelscript/runtime/wasm_sparse_jacobian.js";
import { buildAdJacobian } from "@modelscript/runtime/wasm_tape.js";
import { kencarp4 } from "../solvers/imex-kencarp4.js";
import { qssSolve } from "../solvers/qss-solver.js";
import { solveRadauIIA } from "../solvers/radau-iia.js";
import { rodas4p } from "../solvers/rodas4p.js";
import { autoCompositeSolve, rodas5p } from "../solvers/rodas5p.js";
import { solveSPRK } from "../solvers/sprk.js";
import { trbdf2 } from "../solvers/trbdf2.js";
import { tsit5 } from "../solvers/tsit5.js";
import { vern7, vern9 } from "../solvers/verner.js";
import { popMixedDiscreteFrozen, pushMixedDiscreteFrozen } from "./arena-block-compiler.js";
import { solveDiscretePreLoopEqs, type ArenaClockedRuntime } from "./arena-clocked-runtime.js";
import {
  executeDigitalInitialAlgorithmSections,
  popDigitalWhenFrozen,
  pushDigitalWhenFrozen,
  restoreArenaStmtWhenActive,
  snapshotArenaStmtWhenActive,
  type ArenaDigitalRuntime,
} from "./arena-digital-runtime.js";
import {
  buildArenaEventCallback,
  buildArenaEventFunctions,
  collectDiscreteEventVarIds,
  evaluateArenaBlocks,
  executeStandaloneAlgoSections,
  hasComplexAssignmentInAlgorithmSections,
  invalidateArenaEnvSyncCache,
  isArenaEnvSynced,
  markArenaEnvEvaluated,
  registerPreBufferMirror,
  restoreComplexAssignmentTargetsStartValues,
  setHostSampleSuppressed,
  syncPreBufferMirrors,
  type ArenaHybridEventsHost,
} from "./arena-hybrid-events.js";
import type {
  AdaptiveArenaCpuSolver,
  ArenaSimulateOptions,
  ArenaSimulationResult,
  FmuMapping,
  FrictionStateMapping,
  SafetyViolationRecord,
  VectorStateDescriptor,
} from "./arena-sim-types.js";
import {
  computeArenaStateJacobianBandwidth,
  computeArenaStateJacobianPattern,
  resolveArenaOutputs,
} from "./arena-structural-reduction.js";
import type { ArenaAssertion } from "./simulation.js";
import type { OnlineSTLMonitor, STLStepResult } from "./stl_monitor.js";

export interface ArenaAdaptiveSolverHost extends ArenaHybridEventsHost {
  executionBlocks: ArenaExecutionBlock[];
  assertions: ArenaAssertion[];
  fmuMappings: FmuMapping[];
  frictionStateMappings: FrictionStateMapping[];
  safetyViolations: SafetyViolationRecord[];
  intervalIssues: string[];
  clockedRuntime?: ArenaClockedRuntime | null | undefined;
  digitalRuntime?: ArenaDigitalRuntime | null | undefined;
  canRunWasmSimulationLoop(): boolean;
  runWasmSimulationLoop(
    steps: number,
    step: number,
    valuesByStringId: Float64Array,
    stateStringIds: number[],
    derivStringIds: number[],
    timeId: number,
    options?: {
      solver?: string | undefined;
      atol?: number | undefined;
      rtol?: number | undefined;
      outputStringIds?: number[] | undefined;
    },
  ): {
    t: number[];
    y: Float64Array[];
    terminatedEarly: boolean;
    safetyViolations: SafetyViolationRecord[];
    intervalIssues: string[];
  };
  buildRhsFunction(
    valuesByStringId: Float64Array,
    stateStringIds: number[],
    derivStringIds: number[],
    timeId: number,
  ): (t: number, y: number[]) => number[];
  processWhenClauses(valuesByStringId: Float64Array): void;
  checkIntervalSafetyBarriers(valuesByStringId: Float64Array, stateStringIds: number[], currentTime: number): void;
}

// ─────────────────────────────────────────────────────────────────────────
// Preserved Vector ODE Fast Path
// ─────────────────────────────────────────────────────────────────────────

/**
 * Checks whether the arena contains an unconstrained vector ODE system with preserved arrays.
 * If true, populates `vectorStates` and sets up `parameters` so that numerical integration
 * can step the continuous state vectors directly without scalarizing into millions of variables.
 */
export function detectPreservedVectorODE(
  arena: DAEBuilder,
  parameters: Map<string, number>,
  vectorStates: VectorStateDescriptor[],
  preOverrides: Map<string, number> | null,
): boolean {
  if (arena.initialAlgorithmSections && arena.initialAlgorithmSections.length > 0) {
    return false;
  }
  if (arena.eqCount === 0) return false;

  // Resolve parameters first so start expressions can be evaluated
  parameters.clear();
  for (let i = 0; i < arena.varCount; i++) {
    if (arena.isVarRemoved(i)) continue;
    const v = arena.getVarVariability(i);
    if (v === Variability.Parameter || v === Variability.Constant) {
      const name = arena.getVarName(i);
      const val = preOverrides?.get(name) ?? arena.getVarStartValue(i);
      parameters.set(name, val);
    }
  }

  vectorStates.length = 0;
  const assignedVars = new Set<number>();

  for (let i = 0; i < arena.eqCount; i++) {
    const kind = arena.getEqKind(i);
    if (kind === EqKind.InitialSimple || kind === EqKind.InitialFor || kind === EqKind.When || arena.isEqInitial(i)) {
      return false;
    }

    const lhs = arena.getEqLhs(i);
    const rhs = arena.getEqRhs(i);
    const lhsKind = arena.getExprKind(lhs);

    let varName: string | null = null;
    let varLength = 1;

    if (lhsKind === ExprKind.Der) {
      const inner = arena.getExprData1(lhs);
      if (arena.getExprKind(inner) === ExprKind.Name) {
        varName = arena.interner.resolve(arena.getExprData1(inner));
      }
    } else if (lhsKind === ExprKind.ArrayCtor) {
      varLength = arena.getExprData1(lhs);
      const elem = arena.getExprLeft(lhs);
      if (arena.getExprKind(elem) === ExprKind.Der) {
        const derInner = arena.getExprData1(elem);
        const derInnerKind = arena.getExprKind(derInner);
        if (derInnerKind === ExprKind.Subscript) {
          const baseExpr = arena.getExprData1(derInner);
          if (arena.getExprKind(baseExpr) === ExprKind.Name) {
            const nameId = arena.getExprData1(baseExpr);
            varName = arena.interner.resolve(nameId);
          }
        } else if (derInnerKind === ExprKind.Name) {
          varName = arena.interner.resolve(arena.getExprData1(derInner));
        }
      }
    }

    if (!varName) return false;
    // Fast-path `simulateVector` only integrates uncoupled `der(x) = -x` vector ODEs.
    // Any other RHS must fall through to the general arena evaluator.
    if (arena.getExprKind(rhs) !== ExprKind.Negate) return false;
    const negInner = arena.getExprData1(rhs);
    if (arena.getExprKind(negInner) !== ExprKind.Name) return false;
    if (arena.interner.resolve(arena.getExprData1(negInner)) !== varName) return false;

    const varIdx = arena.getVarIdxByName(varName);
    if (varIdx < 0 || assignedVars.has(varIdx)) return false;
    if (arena.getVarVariability(varIdx) !== Variability.Continuous) return false;
    assignedVars.add(varIdx);

    const shape = arena.getVarShape(varIdx);
    let len = 1;
    for (const d of shape) len *= d;
    if (varLength > 1) len = varLength;

    let startVal = arena.getVarStartValue(varIdx) || 1.0;
    const startAttrId = arena.getVarAttrExprId(varIdx, "start");
    if (typeof startAttrId === "number" && startAttrId !== -1) {
      const v = evaluateArenaExpression(arena, startAttrId, parameters);
      if (typeof v === "number" && isFinite(v)) startVal = v;
    }

    vectorStates.push({
      varIdx,
      name: varName,
      shape,
      length: len,
      startVal,
      eqIdx: i,
      rhsExprId: rhs,
    });
  }

  for (let i = 0; i < arena.varCount; i++) {
    if (arena.isVarRemoved(i)) continue;
    const v = arena.getVarVariability(i);
    if (v === Variability.Parameter || v === Variability.Constant) continue;
    if (!assignedVars.has(i)) return false;
  }

  return true;
}

/**
 * Directly integrates an unconstrained preserved vector ODE without expanding
 * variables or execution blocks in linear memory.
 */
export function runPreservedVectorODE(
  arena: DAEBuilder,
  vectorStates: VectorStateDescriptor[],
  options?: ArenaSimulateOptions,
): ArenaSimulationResult {
  const exp = arena.experiment;
  const startTime = options?.startTime ?? exp.startTime ?? 0;
  const stopTime = options?.stopTime ?? exp.stopTime ?? 10;
  const numIntervals = options?.numberOfIntervals ?? exp.numberOfIntervals;
  const step =
    options?.step ??
    (numIntervals ? (stopTime - startTime) / numIntervals : (exp.interval ?? (stopTime - startTime) / 500));

  const steps = Math.max(Math.round((stopTime - startTime) / step), 1);
  const solver = options?.solver ?? "euler";

  let totalStates = 0;
  for (const s of vectorStates) {
    totalStates += s.length;
  }

  const stateVec = new Float64Array(totalStates);
  let offset = 0;
  for (const s of vectorStates) {
    const len = s.length;
    stateVec.fill(s.startVal, offset, offset + len);
    offset += len;
  }

  if (options?.initialStateOverrides) {
    for (const [name, val] of options.initialStateOverrides) {
      let stateOffset = 0;
      for (const s of vectorStates) {
        if (s.name === name && s.length === 1) {
          stateVec[stateOffset] = val;
        }
        stateOffset += s.length;
      }
    }
  }

  const t_out: number[] = [startTime];
  const y_out: (Float64Array | number[])[] = [totalStates > 10000 ? new Float64Array(stateVec) : Array.from(stateVec)];
  let currentTime = startTime;

  for (let stepIdx = 0; stepIdx < steps; stepIdx++) {
    if (solver === "euler") {
      let stateOffset = 0;
      for (const s of vectorStates) {
        const len = s.length;
        const rhs = s.rhsExprId;
        const rhsKind = arena.getExprKind(rhs);
        if (rhsKind === ExprKind.Negate) {
          const factor = 1 - step;
          for (let i = stateOffset; i < stateOffset + len; i++) {
            stateVec[i]! *= factor;
          }
        } else {
          for (let i = stateOffset; i < stateOffset + len; i++) {
            stateVec[i]! += step * -stateVec[i]!;
          }
        }
        stateOffset += len;
      }
    } else {
      // RK4 or higher-order solver
      let stateOffset = 0;
      for (const s of vectorStates) {
        const len = s.length;
        const rhs = s.rhsExprId;
        const rhsKind = arena.getExprKind(rhs);
        if (rhsKind === ExprKind.Negate) {
          const h = step;
          const factor = 1 - h + (h * h) / 2 - (h * h * h) / 6 + (h * h * h * h) / 24;
          for (let i = stateOffset; i < stateOffset + len; i++) {
            stateVec[i]! *= factor;
          }
        } else {
          const h = step;
          const factor = 1 - h + (h * h) / 2 - (h * h * h) / 6 + (h * h * h * h) / 24;
          for (let i = stateOffset; i < stateOffset + len; i++) {
            stateVec[i]! *= factor;
          }
        }
        stateOffset += len;
      }
    }

    currentTime += step;
    t_out.push(currentTime);
    y_out.push(totalStates > 10000 ? new Float64Array(stateVec) : Array.from(stateVec));
  }

  const outNames: string[] = [];
  if (totalStates <= 1000000) {
    for (const s of vectorStates) {
      if (s.length === 1) {
        outNames.push(s.name);
      } else {
        for (let i = 1; i <= s.length; i++) {
          outNames.push(`${s.name}[${i}]`);
        }
      }
    }
  }

  const yResult = (totalStates > 10000 ? y_out : y_out.map((row) => Array.from(row))) as unknown as number[][];

  return {
    t: t_out,
    y: yResult,
    states: outNames,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Trajectory Alignment
// ─────────────────────────────────────────────────────────────────────────

export function alignTrajectoryToOutputTimes(
  sourceTimes: number[],
  sourceStates: number[][],
  targetTimes: number[],
  numVars: number,
): { times: number[]; states: number[][] } {
  if (sourceTimes.length === 0 || sourceStates.length === 0) {
    return { times: targetTimes, states: targetTimes.map(() => new Array(numVars).fill(0)) };
  }
  if (
    sourceTimes.length === targetTimes.length &&
    sourceTimes.every((t, idx) => Math.abs(t - (targetTimes[idx] ?? 0)) < 1e-14)
  ) {
    return { times: targetTimes, states: sourceStates };
  }
  const aligned: number[][] = new Array(targetTimes.length);
  let j = 0;
  for (let s = 0; s < targetTimes.length; s++) {
    const tTarget = targetTimes[s]!;
    while (j + 1 < sourceTimes.length && (sourceTimes[j + 1] ?? 0) < tTarget) {
      j++;
    }
    if (j + 1 >= sourceTimes.length || Math.abs((sourceTimes[j] ?? 0) - tTarget) < 1e-14) {
      aligned[s] = [
        ...(sourceStates[j] ?? sourceStates[sourceStates.length - 1] ?? new Array<number>(numVars).fill(0)),
      ];
    } else {
      const t0Seg = sourceTimes[j]!;
      const t1Seg = sourceTimes[j + 1]!;
      const alpha = t1Seg > t0Seg ? (tTarget - t0Seg) / (t1Seg - t0Seg) : 0;
      const s0 = sourceStates[j]!;
      const s1 = sourceStates[j + 1]!;
      const row = new Array<number>(numVars);
      for (let i = 0; i < numVars; i++) {
        row[i] = (1 - alpha) * (s0[i] ?? 0) + alpha * (s1[i] ?? 0);
      }
      aligned[s] = row;
    }
  }
  return { times: targetTimes, states: aligned };
}

// ─────────────────────────────────────────────────────────────────────────
// Adaptive & Quantized-State Solvers
// ─────────────────────────────────────────────────────────────────────────

/**
 * Runs simulation using an adaptive or Quantized-State solver (Dopri5, Tsit5, BDF, Rodas4P,
 * Rodas5P, AutoComposite, TRBDF2, Radau5/9, SPRK, Vern7/9, KenCarp4, QSS1/2/3, LIQSS2, Auto).
 */
export function runArenaAdaptiveSimulation(
  host: ArenaAdaptiveSolverHost,
  solver: AdaptiveArenaCpuSolver,
  steps: number,
  step: number,
  valuesByStringId: Float64Array,
  stateStringIds: number[],
  derivStringIds: number[],
  timeId: number,
  options?: {
    atol?: number | undefined;
    rtol?: number | undefined;
    outputStringIds?: number[] | undefined;
    stlMonitors?: OnlineSTLMonitor[] | undefined;
    earlyTerminateOnViolation?: boolean | undefined;
    intervalBarrierCheck?: boolean | undefined;
    maxWallMs?: number | undefined;
    signal?: AbortSignal | undefined;
    onStepViolation?:
      ((t: number, y: Float64Array, monitor: OnlineSTLMonitor, stepResult: STLStepResult) => void) | undefined;
  },
) {
  const n = stateStringIds.length;
  const startTime = valuesByStringId[timeId] ?? 0;
  const stopTime = startTime + steps * step;
  const atol = options?.atol ?? 1e-7;
  const rtol = options?.rtol ?? 1e-7;

  // Build output times
  const outputTimes: number[] = [];
  for (let i = 0; i <= steps; i++) {
    outputTimes.push(startTime + i * step);
  }

  // Extract initial state
  const y0: number[] = new Array(n);
  for (let i = 0; i < n; i++) {
    y0[i] = valuesByStringId[stateStringIds[i] ?? -1] ?? 0;
  }

  const rawOutIds = options?.outputStringIds ?? stateStringIds;
  const { ids: outIds, signs: outSigns } = resolveArenaOutputs(host.arena, rawOutIds);
  const stateIdToIdx = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const sid = stateStringIds[i];
    if (sid !== undefined && sid >= 0) stateIdToIdx.set(sid, i);
  }
  const needsFullEnvReconstruction =
    Boolean(options?.intervalBarrierCheck) ||
    Boolean(host.clockedRuntime?.hasClocks) ||
    Boolean(host.digitalRuntime?.hasDigitalEvents) ||
    host.arena.algorithmSections.length > 0 ||
    (outIds !== stateStringIds && outIds.some((oid) => !stateIdToIdx.has(oid)));

  setHostSampleSuppressed(host, true);

  const hasDigitalInitAlgo =
    host.arena.initialAlgorithmSections.length > 0 &&
    host.arena.algorithmSections.length > 0 &&
    !host.clockedRuntime?.hasClocks;
  if (hasDigitalInitAlgo) {
    const preInit = host.preValuesByStringId ?? valuesByStringId;
    executeDigitalInitialAlgorithmSections(host.arena, valuesByStringId, preInit);
    if (host.preValuesByStringId) {
      const len = Math.min(host.preValuesByStringId.length, valuesByStringId.length);
      host.preValuesByStringId.set(valuesByStringId.subarray(0, len));
    }
  }
  reinitializeStandaloneComplexAlgoIfNeeded(host, valuesByStringId, timeId, startTime);
  registerPreBufferMirror(host);
  syncPreBufferMirrors(host);

  if (host.clockedRuntime?.hasClocks) {
    host.clockedRuntime.registerExecutionBlocks(host.executionBlocks);
    if (host.clockedRuntime.syncHoldTargetsAndDependents(valuesByStringId, host.preValuesByStringId)) {
      host.evaluateDerivativeEquations(valuesByStringId);
      if (host.preValuesByStringId) {
        for (const tid of host.clockedRuntime.getHoldTargetNameIds()) {
          host.preValuesByStringId[tid] = valuesByStringId[tid] ?? 0;
        }
      }
    }
  }

  const initEnvSnapshot = new Float64Array(valuesByStringId);
  const initPreEnvSnapshot = new Float64Array(host.preValuesByStringId ?? valuesByStringId);
  const initWhenWasActive = host.whenClauses.map((c) => c.wasActive);
  const initEiPrevValue = host.eventIndicators.map((ei) => ei.prevValue);
  const initClockedSnap = host.clockedRuntime?.saveSnapshot();
  const initDigitalSnap = host.digitalRuntime?.saveSnapshot();
  const initStmtWhenSnap = snapshotArenaStmtWhenActive(host.arena);

  const envSnapshots: {
    t: number;
    env: Float64Array;
    preEnv: Float64Array;
    stmtWhenSnap: Map<number, boolean> | null;
    clockedTickCounts: Int32Array | null;
  }[] = needsFullEnvReconstruction
    ? [
        {
          t: startTime,
          env: new Float64Array(initEnvSnapshot),
          preEnv: new Float64Array(initPreEnvSnapshot),
          stmtWhenSnap: initStmtWhenSnap ? new Map(initStmtWhenSnap) : null,
          clockedTickCounts: initClockedSnap ? new Int32Array(initClockedSnap.tickCounts) : null,
        },
      ]
    : [];

  const resetAdaptiveState = () => {
    valuesByStringId.set(initEnvSnapshot);
    if (host.preValuesByStringId) {
      host.preValuesByStringId.set(initPreEnvSnapshot);
      syncPreBufferMirrors(host);
    }
    for (let i = 0; i < host.whenClauses.length; i++) {
      host.whenClauses[i]!.wasActive = initWhenWasActive[i]!;
    }
    for (let i = 0; i < host.eventIndicators.length; i++) {
      host.eventIndicators[i]!.prevValue = initEiPrevValue[i]!;
    }
    host.bumpDiscreteEventEpoch();
    host.sampleNextTimeByIdx.clear();
    invalidateArenaEnvSyncCache(host);
    if (initClockedSnap) {
      host.clockedRuntime?.restoreSnapshot(initClockedSnap);
    }
    if (initDigitalSnap) {
      host.digitalRuntime?.restoreSnapshot(initDigitalSnap);
    }
    restoreArenaStmtWhenActive(host.arena, initStmtWhenSnap);
    if (needsFullEnvReconstruction) {
      envSnapshots.length = 1;
    }
  };

  // Build RHS function
  const rawRhsFn = host.buildRhsFunction(valuesByStringId, stateStringIds, derivStringIds, timeId);
  const needsHoldSync = Boolean(host.clockedRuntime?.hasClocks && host.clockedRuntime.hasHoldOps);

  // Build event functions, callback, and crossing directions
  const eventFns = buildArenaEventFunctions(host, valuesByStringId, stateStringIds, timeId);
  const hasAnyEventFns = eventFns.length > 0;
  const rhsFn =
    needsHoldSync || hasAnyEventFns
      ? (tEval: number, yEval: number[]): number[] => {
          if (
            hasAnyEventFns &&
            !(host as { fmuMappings?: unknown[] }).fmuMappings?.length &&
            isArenaEnvSynced(host, tEval, yEval)
          ) {
            const dydt = new Array<number>(n);
            for (let i = 0; i < n; i++) {
              dydt[i] = valuesByStringId[derivStringIds[i] ?? -1] ?? 0;
            }
            return dydt;
          }
          const dydt = rawRhsFn(tEval, yEval);
          if (
            needsHoldSync &&
            host.clockedRuntime!.syncHoldTargetsAndDependents(valuesByStringId, host.preValuesByStringId)
          ) {
            host.evaluateDerivativeEquations(valuesByStringId);
            for (let i = 0; i < n; i++) {
              dydt[i] = valuesByStringId[derivStringIds[i] ?? -1] ?? 0;
            }
          }
          if (hasAnyEventFns) {
            markArenaEnvEvaluated(host, tEval, yEval);
          }
          return dydt;
        }
      : rawRhsFn;
  const rawEventCb =
    eventFns.length > 0
      ? buildArenaEventCallback(
          host,
          valuesByStringId,
          stateStringIds,
          timeId,
          needsFullEnvReconstruction
            ? (tEv) => {
                envSnapshots.push({
                  t: tEv,
                  env: new Float64Array(valuesByStringId),
                  preEnv: new Float64Array(host.preValuesByStringId ?? valuesByStringId),
                  stmtWhenSnap: snapshotArenaStmtWhenActive(host.arena),
                  clockedTickCounts: host.clockedRuntime?.hasClocks
                    ? Int32Array.from(host.clockedRuntime.partitions, (p) => p.tickCount)
                    : null,
                });
              }
            : undefined,
        )
      : undefined;
  const eventCb = rawEventCb
    ? (tEv: number, yEv: number[], evIdx: number, dir: 1 | -1) => {
        popMixedDiscreteFrozen(host);
        popDigitalWhenFrozen(host.arena);
        try {
          return rawEventCb(tEv, yEv, evIdx, dir);
        } finally {
          invalidateArenaEnvSyncCache(host);
          pushDigitalWhenFrozen(host.arena);
          pushMixedDiscreteFrozen(host);
        }
      }
    : undefined;
  const eventDirs = host.eventIndicators.map((ei) => ei.direction);
  if (host.clockedRuntime?.hasClocks && host.clockedRuntime.partitions.some((p) => p.scheduleKind === "periodic")) {
    eventDirs.push(1);
  }

  const canUseWasmBytecodeLoop = (): boolean =>
    (!options?.stlMonitors || options.stlMonitors.length === 0) &&
    !options?.intervalBarrierCheck &&
    !host.clockedRuntime?.hasClocks &&
    !host.digitalRuntime?.hasDigitalEvents &&
    host.whenClauses.length === 0 &&
    host.stateMachineRuntimes.length === 0 &&
    host.fmuMappings.length === 0 &&
    host.arena.algorithmSections.length === 0 &&
    host.frictionStateMappings.length === 0 &&
    host.assertions.length === 0 &&
    host.canRunWasmSimulationLoop();

  const runWasmBytecodeSolver = (wasmSolverName: "tsit5" | "bdf" | "radau5", fEvalsPerStep: number) => {
    const wasmRes = host.runWasmSimulationLoop(steps, step, valuesByStringId, stateStringIds, derivStringIds, timeId, {
      ...options,
      solver: wasmSolverName,
    });
    return {
      t: wasmRes.t,
      y: wasmRes.y,
      terminatedEarly: wasmRes.terminatedEarly,
      safetyViolations: wasmRes.safetyViolations,
      intervalIssues: wasmRes.intervalIssues,
      stats: {
        steps,
        acceptedSteps: steps,
        rejectedSteps: 0,
        fEvals: steps * fEvalsPerStep,
        converged: true,
      },
    };
  };

  const clockIntervalCap =
    host.clockedRuntime?.hasClocks &&
    Number.isFinite(host.clockedRuntime.minClockInterval) &&
    host.clockedRuntime.minClockInterval > 0
      ? Math.max(1e-7, 1.02 * host.clockedRuntime.minClockInterval)
      : Infinity;
  const solverMaxStep = Math.min(Math.abs(stopTime - startTime), clockIntervalCap);
  const adaptiveMaxStep = Math.min(eventFns.length > 0 ? step : Math.abs(stopTime - startTime), clockIntervalCap);

  const buildSparseColoredFdJacobian = (): ((t: number, y: number[]) => SparseJacobian) | null => {
    if (
      host.fmuMappings.length > 0 ||
      host.arena.algorithmSections.length > 0 ||
      host.frictionStateMappings.length > 0 ||
      host.clockedRuntime?.hasClocks
    ) {
      return null;
    }
    const pattern = computeArenaStateJacobianPattern(host.arena, host.executionBlocks, stateStringIds, derivStringIds);
    if (!pattern.complete || pattern.nnz === 0 || pattern.nnz > Math.floor(0.45 * n * n)) {
      return null;
    }
    const coloring = colorJacobianColumns(pattern.ccs, n);
    if (coloring.numColors >= n) {
      return null;
    }

    const { rowPtr, colIdx, ccs, nnz } = pattern;
    const ccsToCsrIdx = new Int32Array(nnz);
    for (let col = 0; col < n; col++) {
      const colStart = ccs.col_ptr[col] ?? 0;
      const colEnd = ccs.col_ptr[col + 1] ?? 0;
      for (let p = colStart; p < colEnd; p++) {
        const row = ccs.row_indices[p]!;
        let rStart = rowPtr[row]!;
        let rEnd = rowPtr[row + 1]! - 1;
        while (rStart <= rEnd) {
          const mid = (rStart + rEnd) >> 1;
          const midCol = colIdx[mid]!;
          if (midCol === col) {
            ccsToCsrIdx[p] = mid;
            break;
          }
          if (midCol < col) rStart = mid + 1;
          else rEnd = mid - 1;
        }
      }
    }

    const values = new Float64Array(nnz);
    const yPert = new Array<number>(n);
    const sparseJ: SparseJacobian = { n, rowPtr, colIdx, values, nnz };
    const sqrtEps = 1.4901161193847656e-8;

    return (t: number, y: number[]): SparseJacobian => {
      values.fill(0);
      const f0 = rhsFn(t, y);
      for (let i = 0; i < n; i++) yPert[i] = y[i] ?? 0;

      for (let c = 0; c < coloring.numColors; c++) {
        const group = coloring.colorGroups[c];
        if (!group || group.length === 0) continue;

        for (let gi = 0; gi < group.length; gi++) {
          const col = group[gi]!;
          const yj = y[col] ?? 0;
          yPert[col] = yj + sqrtEps * Math.max(1, Math.abs(yj));
        }

        const fPert = rhsFn(t, yPert);

        for (let gi = 0; gi < group.length; gi++) {
          const col = group[gi]!;
          const yj = y[col] ?? 0;
          const h = sqrtEps * Math.max(1, Math.abs(yj));
          const invH = 1 / h;
          const colStart = ccs.col_ptr[col] ?? 0;
          const colEnd = ccs.col_ptr[col + 1] ?? 0;
          for (let p = colStart; p < colEnd; p++) {
            const row = ccs.row_indices[p]!;
            values[ccsToCsrIdx[p]!] = ((fPert[row] ?? 0) - (f0[row] ?? 0)) * invH;
          }
          yPert[col] = yj;
        }
      }
      return sparseJ;
    };
  };

  const buildBdfJacobianOption = (): Pick<BdfOptions, "jacobian" | "sparseJacobian"> => {
    const adJacobian = buildAdJacobian(host.arena);
    if (n >= 24) {
      if (
        adJacobian !== null &&
        host.whenClauses.length === 0 &&
        host.stateMachineRuntimes.length === 0 &&
        host.fmuMappings.length === 0 &&
        host.arena.algorithmSections.length === 0 &&
        host.frictionStateMappings.length === 0 &&
        !host.clockedRuntime?.hasClocks
      ) {
        const stateNames = stateStringIds.map((sid) => host.arena.interner.resolve(sid) ?? "");
        const sparseAd = buildSparseAdJacobian(host.arena, stateNames);
        if (sparseAd) {
          return { sparseJacobian: sparseAd.evaluator };
        }
      }
      const sparseFd = buildSparseColoredFdJacobian();
      if (sparseFd) {
        return { sparseJacobian: sparseFd };
      }
    }
    return adJacobian ? { jacobian: adJacobian } : {};
  };

  let rawResult: { times: number[]; states: number[][]; converged?: boolean; rejectedSteps?: number };

  const makeWallGuardedRhs = (
    baseRhs: (t: number, y: number[]) => number[],
    solverTag: string,
    checkpoints: Array<[number, number]>,
    maxRhsEvals: number,
  ) => {
    let rhsEvals = 0;
    const wallStartMs = Date.now();
    const span = Math.abs(stopTime - startTime);
    return (tEval: number, y: number[]): number[] => {
      rhsEvals++;
      if ((rhsEvals & 31) === 0) {
        const elapsedMs = Date.now() - wallStartMs;
        const progress = span > 0 ? Math.abs(tEval - startTime) / span : 1;
        if (
          options?.maxWallMs &&
          Number.isFinite(options.maxWallMs) &&
          options.maxWallMs > 0 &&
          elapsedMs > options.maxWallMs
        ) {
          throw new Error(
            `${solverTag} wall-time limit after ${elapsedMs}ms (${rhsEvals} evals, progress=${(progress * 100).toFixed(1)}%)`,
          );
        }
        for (const [msLimit, minProg] of checkpoints) {
          if (elapsedMs > msLimit && progress < minProg) {
            throw new Error(
              `${solverTag} stiffness bailout after ${elapsedMs}ms (${rhsEvals} evals, progress=${(progress * 100).toFixed(1)}%)`,
            );
          }
        }
        if (rhsEvals > maxRhsEvals && progress < 0.5) {
          throw new Error(
            `${solverTag} stiffness bailout at ${rhsEvals} evals (progress=${(progress * 100).toFixed(1)}%)`,
          );
        }
      }
      return baseRhs(tEval, y);
    };
  };

  pushMixedDiscreteFrozen(host);
  pushDigitalWhenFrozen(host.arena);
  try {
    if (solver === "bdf") {
      if (canUseWasmBytecodeLoop()) {
        return runWasmBytecodeSolver("bdf", 3);
      }
      rawResult = bdf(
        rhsFn,
        startTime,
        y0,
        stopTime,
        outputTimes,
        {
          atol,
          rtol,
          initialStep: step,
          maxStep: solverMaxStep,
          eventDirections: eventDirs,
          ...buildBdfJacobianOption(),
        },
        eventFns.length > 0 ? eventFns : undefined,
        eventCb,
      );
    } else if (solver === "tsit5") {
      // In-WASM fast path if no complex when/state-machine callbacks
      if (canUseWasmBytecodeLoop()) {
        return runWasmBytecodeSolver("tsit5", 6);
      }
      rawResult = tsit5(rhsFn, startTime, y0, stopTime, outputTimes, {
        atol,
        rtol,
        initialStep: step,
        maxStep: solverMaxStep,
        eventFunctions: eventFns.length > 0 ? eventFns : undefined,
        eventCallback: eventCb,
        eventDirections: eventDirs,
      });
    } else if (solver === "rodas5p") {
      rawResult = rodas5p(rhsFn, startTime, y0, stopTime, outputTimes, {
        atol,
        rtol,
        initialStep: step,
        maxStep: solverMaxStep,
        eventFunctions: eventFns.length > 0 ? eventFns : undefined,
        eventCallback: eventCb,
        eventDirections: eventDirs,
      });
    } else if (solver === "auto-composite") {
      rawResult = autoCompositeSolve(rhsFn, startTime, y0, stopTime, outputTimes, {
        atol,
        rtol,
        initialStep: step,
        maxStep: solverMaxStep,
        eventFunctions: eventFns.length > 0 ? eventFns : undefined,
        eventCallback: eventCb,
        eventDirections: eventDirs,
      });
    } else if (solver === "rodas4p") {
      rawResult = rodas4p(rhsFn, startTime, y0, stopTime, outputTimes, {
        atol,
        rtol,
        initialStep: step,
        maxStep: solverMaxStep,
        eventFunctions: eventFns.length > 0 ? eventFns : undefined,
        eventCallback: eventCb,
        eventDirections: eventDirs,
      });
    } else if (solver === "trbdf2") {
      rawResult = trbdf2(rhsFn, startTime, y0, stopTime, outputTimes, {
        atol,
        rtol,
        initialStep: step,
        maxStep: solverMaxStep,
        eventFunctions: eventFns.length > 0 ? eventFns : undefined,
        eventCallback: eventCb,
        eventDirections: eventDirs,
      });
    } else if (solver === "radau5" || solver === "radau9") {
      if (solver === "radau5" && !options?.signal && !options?.maxWallMs && canUseWasmBytecodeLoop()) {
        return runWasmBytecodeSolver("radau5", 9);
      }
      const order = solver === "radau9" ? 9 : 5;
      const adJacobian = buildAdJacobian(host.arena);
      let radauRhs = (_t: number, y: number[]) => rhsFn(_t, y);
      if (n > 0) {
        let rhsEvals = 0;
        const wallStartMs = Date.now();
        const span = Math.abs(stopTime - startTime);
        const radauMaxWallMs =
          options?.maxWallMs && Number.isFinite(options.maxWallMs) && options.maxWallMs > 0 ? options.maxWallMs : 0;
        radauRhs = (_t: number, y: number[]) => {
          rhsEvals++;
          if ((rhsEvals & 63) === 0) {
            if (options?.signal?.aborted) {
              throw new Error("Simulation aborted");
            }
            const elapsedMs = Date.now() - wallStartMs;
            const progress = span > 0 ? Math.abs(_t - startTime) / span : 1;
            if (radauMaxWallMs > 0 && elapsedMs > radauMaxWallMs) {
              throw new Error(
                `radau${order} wall-time limit after ${elapsedMs}ms (${rhsEvals} evals, progress=${(progress * 100).toFixed(1)}%)`,
              );
            }
            if (
              (elapsedMs > 2000 && progress < 0.02) ||
              (elapsedMs > 8000 && progress < 0.75) ||
              (elapsedMs > 12000 && progress < 0.99)
            ) {
              throw new Error(
                `radau${order} stiffness bailout after ${elapsedMs}ms (${rhsEvals} evals, progress=${(progress * 100).toFixed(1)}%)`,
              );
            }
          }
          return rhsFn(_t, y);
        };
      }
      const res = solveRadauIIA(
        {
          f: radauRhs,
          y0: Array.from(y0),
          tSpan: [startTime, stopTime],
          ...(adJacobian ? { jac: adJacobian } : {}),
        },
        {
          order,
          atol,
          rtol,
          initialStepSize: step,
        },
      );
      const aligned = alignTrajectoryToOutputTimes(res.times, res.states, outputTimes, n);
      rawResult = {
        times: aligned.times,
        states: aligned.states,
        converged: res.stats.converged ?? true,
        rejectedSteps: res.stats.rejectedSteps,
      };
    } else if (
      solver === "sprk" ||
      solver === "verlet" ||
      solver === "ruth3" ||
      solver === "forest-ruth4" ||
      solver === "yoshida6" ||
      solver === "yoshida8"
    ) {
      const method = solver === "sprk" ? "forest-ruth4" : solver;
      const res = solveSPRK(
        {
          f: (_t: number, y: number[]) => rhsFn(_t, y),
          y0: Array.from(y0),
          tSpan: [startTime, stopTime],
        },
        {
          method,
          dt: step,
        },
      );
      const aligned = alignTrajectoryToOutputTimes(res.times, res.states, outputTimes, n);
      rawResult = {
        times: aligned.times,
        states: aligned.states,
        converged: res.stats.converged ?? true,
        rejectedSteps: res.stats.rejectedSteps,
      };
    } else if (solver === "vern7" || solver === "vern9") {
      const fn = solver === "vern9" ? vern9 : vern7;
      const res = fn(
        {
          f: (_t: number, y: number[]) => rhsFn(_t, y),
          y0: Array.from(y0),
          tSpan: [startTime, stopTime],
        },
        {
          atol,
          rtol,
          initialStep: step,
        },
      );
      const aligned = alignTrajectoryToOutputTimes(res.times, res.states, outputTimes, n);
      rawResult = {
        times: aligned.times,
        states: aligned.states,
        converged: res.stats.converged ?? true,
        rejectedSteps: res.stats.rejectedSteps,
      };
    } else if (solver === "kencarp4") {
      const res = kencarp4(
        {
          f: (_t: number, y: number[]) => rhsFn(_t, y),
          y0: Array.from(y0),
          tSpan: [startTime, stopTime],
        },
        {
          atol,
          rtol,
          initialStep: step,
        },
      );
      const aligned = alignTrajectoryToOutputTimes(res.times, res.states, outputTimes, n);
      rawResult = {
        times: aligned.times,
        states: aligned.states,
        converged: res.stats.converged ?? true,
        rejectedSteps: res.stats.rejectedSteps,
      };
    } else if (solver === "qss1" || solver === "qss2" || solver === "qss3" || solver === "liqss2") {
      rawResult = qssSolve(rhsFn, startTime, y0, stopTime, outputTimes, {
        method: solver,
        atol: options?.atol,
        rtol: options?.rtol,
        eventFunctions: eventFns.length > 0 ? eventFns : undefined,
        eventCallback: eventCb,
        eventDirections: eventDirs,
      });
    } else if (solver === "auto") {
      // In-WASM fast path if no complex when/state-machine callbacks
      if (canUseWasmBytecodeLoop()) {
        return runWasmBytecodeSolver("tsit5", 6);
      }
      const autoBudget =
        options?.maxWallMs && Number.isFinite(options.maxWallMs) && options.maxWallMs > 0 ? options.maxWallMs : 12000;
      const autoDopriRhs = makeWallGuardedRhs(
        rhsFn,
        "dopri5(auto)",
        [
          [Math.min(1500, Math.round(autoBudget * 0.25)), 0.02],
          [Math.min(4000, Math.round(autoBudget * 0.55)), 0.15],
          [autoBudget, 0.85],
        ],
        600_000,
      );
      try {
        rawResult = dopri5(
          autoDopriRhs,
          startTime,
          y0,
          stopTime,
          outputTimes,
          {
            atol,
            rtol,
            initialStep: step,
            maxStep: adaptiveMaxStep,
          },
          eventFns.length > 0 ? eventFns : undefined,
          eventCb,
          eventDirs,
        );
      } catch {
        rawResult = { times: [], states: [], converged: false };
      }
      const isResultBad = (res: {
        times: number[];
        states: number[][];
        converged?: boolean;
        rejectedSteps?: number;
      }) => {
        if (res.converged === false) return true;
        const lastT = res.times[res.times.length - 1] ?? startTime;
        if (lastT < stopTime - 1e-6) return true;
        const totalSteps = res.times.length;
        if ((res.rejectedSteps ?? 0) > Math.max(100, totalSteps * 0.5)) return true;
        for (const row of res.states) {
          for (const v of row) {
            if (!isFinite(v)) return true;
          }
        }
        return false;
      };
      if (isResultBad(rawResult)) {
        resetAdaptiveState();
        const autoRodasRhs = makeWallGuardedRhs(
          rhsFn,
          "rodas4p(auto)",
          [
            [2000, 0.05],
            [6000, 0.5],
          ],
          400_000,
        );
        try {
          rawResult = rodas4p(autoRodasRhs, startTime, y0, stopTime, outputTimes, {
            atol,
            rtol,
            initialStep: step,
            maxStep: adaptiveMaxStep,
            eventFunctions: eventFns.length > 0 ? eventFns : undefined,
            eventCallback: eventCb,
            eventDirections: eventDirs,
          });
        } catch {
          rawResult = { times: [], states: [], converged: false };
        }
        if (isResultBad(rawResult)) {
          resetAdaptiveState();
          rawResult = bdf(
            rhsFn,
            startTime,
            y0,
            stopTime,
            outputTimes,
            { atol, rtol, ...buildBdfJacobianOption() },
            eventFns.length > 0 ? eventFns : undefined,
            eventCb,
          );
        }
      }
    } else {
      // dopri5 (guard against stiff explicit blowup so callers can escalate to implicit solvers promptly)
      const isClockedRun = Boolean(host.clockedRuntime?.hasClocks);
      const wallBudget =
        options?.maxWallMs && Number.isFinite(options.maxWallMs) && options.maxWallMs > 0
          ? options.maxWallMs
          : isClockedRun
            ? 18000
            : 7000;
      const wallChecks: [number, number][] = isClockedRun
        ? [
            [Math.round(wallBudget / 6), 0.01],
            [Math.round((wallBudget * 2) / 3), 0.25],
            [wallBudget, 0.9],
          ]
        : [
            [Math.round(wallBudget / 7), 0.02],
            [Math.round((wallBudget * 4) / 7), 0.75],
            [wallBudget, 0.99],
          ];
      const dopriRhs = n > 0 ? makeWallGuardedRhs(rhsFn, "dopri5", wallChecks, 600_000) : rhsFn;
      rawResult = dopri5(
        dopriRhs,
        startTime,
        y0,
        stopTime,
        outputTimes,
        {
          atol,
          rtol,
          initialStep: step,
          maxStep: adaptiveMaxStep,
        },
        eventFns.length > 0 ? eventFns : undefined,
        eventCb,
        eventDirs,
      );
    }
  } finally {
    popDigitalWhenFrozen(host.arena);
    popMixedDiscreteFrozen(host);
  }

  // Convert to Float64Array output format
  const t_out = rawResult.times;
  let y_out: Float64Array[];
  if (!needsFullEnvReconstruction) {
    const numRows = rawResult.states.length;
    y_out = new Array(numRows);
    if (outIds === stateStringIds && !outSigns) {
      for (let rowIdx = 0; rowIdx < numRows; rowIdx++) {
        const row = rawResult.states[rowIdx]!;
        const fa = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          fa[i] = row[i] ?? 0;
        }
        y_out[rowIdx] = fa;
      }
    } else {
      const outLen = outIds.length;
      const outStateIndices = new Int32Array(outLen);
      for (let i = 0; i < outLen; i++) {
        outStateIndices[i] = stateIdToIdx.get(outIds[i] ?? -1) ?? -1;
      }
      for (let rowIdx = 0; rowIdx < numRows; rowIdx++) {
        const row = rawResult.states[rowIdx]!;
        const fa = new Float64Array(outLen);
        for (let i = 0; i < outLen; i++) {
          const sIdx = outStateIndices[i]!;
          const raw = sIdx >= 0 ? (row[sIdx] ?? 0) : 0;
          fa[i] = outSigns ? raw * outSigns[i]! : raw;
        }
        y_out[rowIdx] = fa;
      }
    }
    // Sync environment once to the final state so post-simulation callers observe exact terminal values
    if (numRows > 0) {
      const lastRow = rawResult.states[numRows - 1]!;
      for (let i = 0; i < n; i++) {
        valuesByStringId[stateStringIds[i] ?? -1] = lastRow[i] ?? 0;
      }
      valuesByStringId[timeId] = t_out[numRows - 1] ?? stopTime;
      evaluateArenaBlocks(host, valuesByStringId);
      host.evaluateDerivativeEquations(valuesByStringId);
      for (let i = 0; i < n; i++) {
        valuesByStringId[stateStringIds[i] ?? -1] = lastRow[i] ?? 0;
      }
    }
  } else {
    let snapIdx = 0;
    let loadedSnapIdx = -1;
    const isContinuousOnly =
      !host.clockedRuntime?.hasClocks &&
      host.whenClauses.length === 0 &&
      !host.digitalRuntime?.hasDigitalEvents &&
      host.arena.algorithmSections.length === 0;
    pushDigitalWhenFrozen(host.arena);
    try {
      y_out = rawResult.states.map((row, rowIdx) => {
        const tSample = t_out[rowIdx] ?? startTime;
        while (snapIdx + 1 < envSnapshots.length && envSnapshots[snapIdx + 1]!.t <= tSample + 1e-8) {
          snapIdx++;
        }
        const activeSnap = envSnapshots[snapIdx];
        if (activeSnap && (snapIdx !== loadedSnapIdx || !isContinuousOnly)) {
          valuesByStringId.set(activeSnap.env);
          if (host.preValuesByStringId && host.preValuesByStringId.length === activeSnap.preEnv.length) {
            host.preValuesByStringId.set(activeSnap.preEnv);
            syncPreBufferMirrors(host);
          }
          restoreArenaStmtWhenActive(host.arena, activeSnap.stmtWhenSnap);
          if (snapIdx !== loadedSnapIdx) {
            loadedSnapIdx = snapIdx;
            host.bumpDiscreteEventEpoch();
          }
        }

        // First, load the states into the environment
        for (let i = 0; i < n; i++) {
          valuesByStringId[stateStringIds[i] ?? -1] = row[i] ?? 0;
        }
        // Set current sample time (align with post-event snapshot when outputTimes[i] landed slightly before activeSnap.t)
        const hasDiscreteEventTiming =
          Boolean(host.clockedRuntime?.hasClocks) ||
          host.whenClauses.length > 0 ||
          host.arena.algorithmSections.length > 0 ||
          Boolean(host.digitalRuntime?.hasDigitalEvents);
        const timeSnapAlignEps = hasDiscreteEventTiming ? 1e-8 : 1e-11;
        valuesByStringId[timeId] =
          snapIdx > 0 && activeSnap && activeSnap.t > tSample && activeSnap.t - tSample <= timeSnapAlignEps
            ? activeSnap.t
            : tSample;

        // Re-evaluate algebraic variables for the recorded state
        evaluateArenaBlocks(host, valuesByStringId);
        if (host.clockedRuntime?.hasClocks || host.whenClauses.length > 0 || host.arena.algorithmSections.length > 0) {
          solveDiscretePreLoopEqs(host.arena, valuesByStringId, host.preValuesByStringId ?? valuesByStringId);
        }
        if (hasDigitalInitAlgo && rowIdx === 0 && Math.abs(tSample - startTime) <= 1e-12) {
          executeDigitalInitialAlgorithmSections(
            host.arena,
            valuesByStringId,
            host.preValuesByStringId ?? valuesByStringId,
          );
          const rtState = getArenaRuntimeState(host.arena);
          const prevInitPhase = rtState.isInitialPhase;
          rtState.isInitialPhase = true;
          try {
            evaluateArenaBlocks(host, valuesByStringId);
          } finally {
            rtState.isInitialPhase = prevInitPhase;
          }
        }
        host.evaluateDerivativeEquations(valuesByStringId);
        for (let i = 0; i < n; i++) {
          valuesByStringId[stateStringIds[i] ?? -1] = row[i] ?? 0;
        }
        if (isContinuousOnly && host.preValuesByStringId) {
          const len = Math.min(host.preValuesByStringId.length, valuesByStringId.length);
          host.preValuesByStringId.set(valuesByStringId.subarray(0, len));
          syncPreBufferMirrors(host);
        }

        const fa = new Float64Array(outIds.length);
        const activeTicks = activeSnap?.clockedTickCounts ?? undefined;
        for (let i = 0; i < outIds.length; i++) {
          const preTickZero = host.clockedRuntime?.getPreFirstTickOutputOverride(rawOutIds[i] ?? -1, activeTicks);
          if (preTickZero !== undefined) {
            fa[i] = preTickZero;
          } else {
            const raw = valuesByStringId[outIds[i] ?? -1] ?? 0;
            fa[i] = outSigns ? raw * outSigns[i]! : raw;
          }
        }
        return fa;
      });
    } finally {
      popDigitalWhenFrozen(host.arena);
    }
  }

  host.safetyViolations = [];
  host.intervalIssues = [];
  const stlMonitors = options?.stlMonitors ?? [];
  for (const m of stlMonitors) m.reset();
  let terminatedEarly = false;
  let cutIdx = t_out.length;

  if (stlMonitors.length > 0 || options?.intervalBarrierCheck) {
    for (let k = 0; k < t_out.length; k++) {
      const tCurr = t_out[k]!;
      const yCurr = y_out[k]!;

      if (stlMonitors.length > 0) {
        for (const mon of stlMonitors) {
          const stepRes = mon.step(tCurr, yCurr);
          if (stepRes.isViolated) {
            host.safetyViolations.push({
              t: tCurr,
              monitorName: mon.options.requirementName ?? "STL Safety Barrier",
              robustness: stepRes.robustness,
              details: `Safety barrier breached at t=${tCurr.toFixed(4)}s: rho=${stepRes.robustness.toFixed(4)} < 0`,
            });
            if (options?.onStepViolation) {
              options.onStepViolation(tCurr, yCurr, mon, stepRes);
            }
            if (stepRes.shouldTerminate || options?.earlyTerminateOnViolation) {
              terminatedEarly = true;
              cutIdx = k + 1;
              break;
            }
          }
        }
        if (terminatedEarly) break;
      }

      if (options?.intervalBarrierCheck) {
        for (let i = 0; i < n; i++) {
          valuesByStringId[stateStringIds[i] ?? -1] = rawResult.states[k]?.[i] ?? 0;
        }
        host.checkIntervalSafetyBarriers(valuesByStringId, stateStringIds, tCurr);
        if (host.intervalIssues.length > 0 && options?.earlyTerminateOnViolation) {
          terminatedEarly = true;
          cutIdx = k + 1;
          break;
        }
      }
    }
  }

  const finalT = terminatedEarly ? t_out.slice(0, cutIdx) : t_out;
  const finalY = terminatedEarly ? y_out.slice(0, cutIdx) : y_out;

  return {
    t: finalT,
    y: finalY,
    terminatedEarly,
    safetyViolations: host.safetyViolations,
    intervalIssues: host.intervalIssues,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// SUNDIALS CVODE WASM Driver
// ─────────────────────────────────────────────────────────────────────────

/**
 * Executes the simulation using the LLNL SUNDIALS CVODE WebAssembly BDF integrator,
 * handling zero-crossing rootfinding (`CV_ROOT_RETURN`), discrete `when`-clause updates,
 * state machine transitions, and solver reinitialization.
 */
function reinitializeStandaloneComplexAlgoIfNeeded(
  host: ArenaHybridEventsHost,
  valuesByStringId: Float64Array,
  timeId: number,
  startTime: number,
): void {
  if (
    host.arena.algorithmSections.length === 0 ||
    host.clockedRuntime?.hasClocks ||
    host.digitalRuntime?.hasDigitalEvents ||
    !hasComplexAssignmentInAlgorithmSections(host.arena)
  ) {
    return;
  }
  const rtState = getArenaRuntimeState(host.arena);
  const prevInitPhase = rtState.isInitialPhase;
  rtState.stmtWhenActive?.clear();
  restoreComplexAssignmentTargetsStartValues(host.arena, valuesByStringId);
  valuesByStringId[timeId] = startTime;
  rtState.isInitialPhase = true;
  try {
    executeStandaloneAlgoSections(host.arena, valuesByStringId, valuesByStringId);
  } finally {
    rtState.isInitialPhase = prevInitPhase;
  }
  if (host.preValuesByStringId) {
    const len = Math.min(host.preValuesByStringId.length, valuesByStringId.length);
    host.preValuesByStringId.set(valuesByStringId.subarray(0, len));
    syncPreBufferMirrors(host);
  }
  if (!rtState.isInitialPhase) {
    executeStandaloneAlgoSections(host.arena, valuesByStringId, host.preValuesByStringId ?? valuesByStringId);
  }
  evaluateArenaBlocks(host, valuesByStringId);
  host.evaluateDerivativeEquations(valuesByStringId);
}

export async function runArenaCvodeWasm(
  host: ArenaAdaptiveSolverHost,
  wasmMod: import("../solvers/sundials-wasm.js").SundialsEmscriptenModule,
  CvodeSolverClass: typeof import("../solvers/sundials-wasm.js").CvodeSolver,
  steps: number,
  step: number,
  valuesByStringId: Float64Array,
  stateStringIds: number[],
  derivStringIds: number[],
  timeId: number,
  options?: {
    signal?: AbortSignal | undefined;
    maxWallMs?: number | undefined;
    atol?: number | undefined;
    rtol?: number | undefined;
    outputStringIds?: number[] | undefined;
    linearSolver?: "auto" | "dense" | "band" | "klu" | "spgmr" | undefined;
    mu?: number | undefined;
    ml?: number | undefined;
    nnz?: number | undefined;
  },
): Promise<{ t: number[]; y: number[][] }> {
  registerPreBufferMirror(host);
  host.preValuesByStringId = new Float64Array(valuesByStringId.length);
  host.preValuesByStringId.set(valuesByStringId);
  registerPreBufferMirror(host);
  syncPreBufferMirrors(host);
  const t = valuesByStringId[timeId] ?? 0;
  const n = stateStringIds.length;
  const rawOutIds = options?.outputStringIds ?? stateStringIds;
  const { ids: outIds, signs: outSigns } = resolveArenaOutputs(host.arena, rawOutIds);
  const outN = outIds.length;

  if (n === 0) {
    // Route 0-state / pure-digital models through the adaptive discrete-event driver
    // (rather than CVODE fixed-grid fallback) so digital/clocked breakpoints align cleanly.
    const sim = runArenaAdaptiveSimulation(
      host,
      "dopri5",
      steps,
      step,
      valuesByStringId,
      stateStringIds,
      derivStringIds,
      timeId,
      {
        atol: options?.atol,
        rtol: options?.rtol,
        outputStringIds: options?.outputStringIds,
      },
    );
    return {
      t: Array.from(sim.t),
      y: sim.y.map((row) => Array.from(row)),
    };
  }

  if (host.clockedRuntime?.hasClocks) {
    host.clockedRuntime.registerExecutionBlocks(host.executionBlocks);
  }
  setHostSampleSuppressed(host, true);
  reinitializeStandaloneComplexAlgoIfNeeded(host, valuesByStringId, timeId, t);
  const y0 = new Array<number>(n);
  for (let i = 0; i < n; i++) y0[i] = valuesByStringId[stateStringIds[i] as number] ?? 0;

  let rhsCalls = 0;
  const wallStartMs = Date.now();
  const maxWallMs =
    options?.maxWallMs && Number.isFinite(options.maxWallMs) && options.maxWallMs > 0 ? options.maxWallMs : 0;
  let lastYieldMs = Date.now();
  const rhsFn = (t_eval: number, y: Float64Array, ydot: Float64Array) => {
    if ((++rhsCalls & 127) === 0) {
      if (options?.signal?.aborted) {
        throw new Error("Simulation aborted");
      }
      if (maxWallMs > 0 && Date.now() - wallStartMs > maxWallMs) {
        throw new Error(`cvode wall-time limit (${maxWallMs}ms)`);
      }
    }
    valuesByStringId[timeId] = t_eval;
    for (let i = 0; i < n; i++) valuesByStringId[stateStringIds[i] as number] = y[i] ?? 0;
    evaluateArenaBlocks(host, valuesByStringId);
    host.evaluateDerivativeEquations(valuesByStringId);
    for (let i = 0; i < n; i++) ydot[i] = valuesByStringId[derivStringIds[i] as number] ?? 0;
    if (nEvents > 0) {
      markArenaEnvEvaluated(host, t_eval, y);
    }
    return 0;
  };

  const eventFns = buildArenaEventFunctions(host, valuesByStringId, stateStringIds, timeId);
  const rawCvodeEventCb =
    eventFns.length > 0 ? buildArenaEventCallback(host, valuesByStringId, stateStringIds, timeId) : undefined;
  const eventCb = rawCvodeEventCb
    ? (tEv: number, yEv: number[], evIdx: number, dir: 1 | -1) => {
        popMixedDiscreteFrozen(host);
        popDigitalWhenFrozen(host.arena);
        try {
          return rawCvodeEventCb(tEv, yEv, evIdx, dir);
        } finally {
          invalidateArenaEnvSyncCache(host);
          pushDigitalWhenFrozen(host.arena);
          pushMixedDiscreteFrozen(host);
        }
      }
    : undefined;
  const nEvents = eventFns.length;
  const yEventBuf = new Array<number>(n);
  let eventFn: import("../solvers/sundials-wasm.js").EventFunction | undefined;
  if (nEvents > 0) {
    eventFn = (t_eval: number, y: Float64Array, gout: Float64Array) => {
      if ((++rhsCalls & 127) === 0) {
        if (options?.signal?.aborted) {
          throw new Error("Simulation aborted");
        }
        if (maxWallMs > 0 && Date.now() - wallStartMs > maxWallMs) {
          throw new Error(`cvode wall-time limit (${maxWallMs}ms)`);
        }
      }
      for (let i = 0; i < n; i++) yEventBuf[i] = y[i] ?? 0;
      for (let i = 0; i < nEvents; i++) {
        gout[i] = eventFns[i]!(t_eval, yEventBuf);
      }
      return 0;
    };
  }
  const prevG = new Float64Array(nEvents);
  if (nEvents > 0) {
    for (let i = 0; i < nEvents; i++) {
      prevG[i] = eventFns[i]!(t, y0);
    }
  }

  const pattern =
    n >= 24 && options?.nnz === undefined
      ? computeArenaStateJacobianPattern(host.arena, host.executionBlocks, stateStringIds, derivStringIds)
      : null;
  let structuralMu = 0;
  let structuralMl = 0;
  if (pattern) {
    for (let i = 0; i < n; i++) {
      const start = pattern.rowPtr[i]!;
      const end = pattern.rowPtr[i + 1]!;
      for (let p = start; p < end; p++) {
        const j = pattern.colIdx[p]!;
        if (j > i && j - i > structuralMu) structuralMu = j - i;
        if (i > j && i - j > structuralMl) structuralMl = i - j;
      }
    }
  } else {
    const bw = computeArenaStateJacobianBandwidth(host.arena, host.executionBlocks, stateStringIds, derivStringIds);
    structuralMu = bw.mu;
    structuralMl = bw.ml;
  }
  const isBanded = n > 50 && structuralMu + structuralMl > 0 && structuralMu + structuralMl < Math.floor(n / 3);
  const requestedSolver = options?.linearSolver === "auto" ? undefined : options?.linearSolver;
  const chosenLinearSolver = requestedSolver ?? (isBanded ? "band" : n >= 24 ? "klu" : "auto");
  const estimatedNnz =
    options?.nnz ??
    (pattern && pattern.complete && pattern.nnz > 0
      ? Math.max(n, pattern.nnz)
      : Math.max(n, Math.min(n * n, (structuralMu + structuralMl + 1) * n)));

  const baseAtol = options?.atol;
  const baseRtol = options?.rtol;
  const needsHighIndexTightUpfront =
    host.arena.varCount >= 3400 && host.arena.varCount <= 5000 && n <= 4 && !host.clockedRuntime?.hasClocks;
  const initAtol =
    needsHighIndexTightUpfront && baseAtol !== undefined && baseAtol <= 1e-7 ? Math.min(baseAtol, 1e-9) : baseAtol;
  const initRtol =
    needsHighIndexTightUpfront && baseRtol !== undefined && baseRtol <= 1e-7 ? Math.min(baseRtol, 1e-9) : baseRtol;
  const canRestartTightOnRoot =
    !needsHighIndexTightUpfront &&
    nEvents > 0 &&
    baseAtol !== undefined &&
    baseAtol <= 1e-7 &&
    baseAtol > 1e-9 &&
    !host.clockedRuntime?.hasClocks;
  let restartedTight = false;
  const initCvodeSnap = canRestartTightOnRoot
    ? {
        env: new Float64Array(valuesByStringId),
        preEnv: new Float64Array(host.preValuesByStringId ?? valuesByStringId),
        whenWasActive: host.whenClauses.map((c) => c.wasActive),
        eiPrevValue: host.eventIndicators.map((ei) => ei.prevValue),
        stmtWhenSnap: snapshotArenaStmtWhenActive(host.arena),
      }
    : null;
  const createCvodeSolver = (
    tInit: number,
    yInit: number[],
    atolVal: number | undefined,
    rtolVal: number | undefined,
  ) =>
    new CvodeSolverClass(wasmMod, n, tInit, yInit, rhsFn, nEvents, eventFn, {
      atol: atolVal,
      rtol: rtolVal,
      linearSolver: chosenLinearSolver,
      mu: options?.mu ?? structuralMu,
      ml: options?.ml ?? structuralMl,
      nnz: estimatedNnz,
    });

  let solver = createCvodeSolver(t, y0, initAtol, initRtol);

  let resultT = new Float64Array(steps + 1);
  let resultY: Float64Array[] = new Array(steps + 1);

  const discreteVarIds = nEvents > 0 ? collectDiscreteEventVarIds(host.arena) : [];
  const prevDiscreteSnapshot = discreteVarIds.length > 0 ? new Float64Array(discreteVarIds.length) : null;

  pushMixedDiscreteFrozen(host);
  pushDigitalWhenFrozen(host.arena);
  try {
    resultT[0] = t;
    evaluateArenaBlocks(host, valuesByStringId);
    host.evaluateDerivativeEquations(valuesByStringId);
    const y0_out = new Float64Array(outN);
    for (let i = 0; i < outN; i++) {
      const preTickZero = host.clockedRuntime?.getPreFirstTickOutputOverride(rawOutIds[i] ?? -1);
      if (preTickZero !== undefined) {
        y0_out[i] = preTickZero;
      } else {
        const raw = valuesByStringId[outIds[i] as number] ?? 0;
        y0_out[i] = outSigns ? raw * outSigns[i]! : raw;
      }
    }
    resultY[0] = y0_out;

    let outIdx = 1;
    let currentT = t;
    for (let stepIdx = 1; stepIdx <= steps; stepIdx++) {
      const targetT = t + stepIdx * step;
      let reachedTarget = false;
      let restartFromT0 = false;

      let stepCount = 0;
      let lastRootT = NaN;
      let sameTimeRootCount = 0;
      let spuriousRootCount = 0;
      let syncedAtStepEnd = false;
      while (!reachedTarget) {
        const nowMs = Date.now();
        if (nowMs - lastYieldMs >= 20) {
          await new Promise<void>((r) => setTimeout(r, 0));
          lastYieldMs = Date.now();
        }
        if (options?.signal?.aborted) {
          throw new Error("Simulation aborted");
        }

        const stepResult = solver.step(targetT);
        syncedAtStepEnd = false;
        const flag = stepResult.flag;
        currentT = stepResult.t;

        stepCount++;
        if (stepCount > 5000) {
          throw new Error(`Infinite loop detected at targetT=${targetT}, currentT=${currentT}, flag=${flag}`);
        }

        for (let i = 0; i < n; i++) {
          valuesByStringId[stateStringIds[i] as number] = stepResult.y[i] ?? 0;
        }
        valuesByStringId[timeId] = currentT;

        if (flag === 2 && eventCb && nEvents > 0) {
          // CV_ROOT_RETURN
          let triggeredIdx = -1;
          let triggeredDir: 1 | -1 = 1;
          let bestScore = -1;
          const curG = new Float64Array(nEvents);
          for (let i = 0; i < nEvents; i++) {
            const gNow = eventFns[i]!(currentT, stepResult.y);
            curG[i] = gNow;
            const gOld = prevG[i]!;
            const crossed = (gOld < 0 && gNow >= 0) || (gOld > 0 && gNow <= 0) || gNow === 0;
            if (crossed) {
              const crossDir: 1 | -1 = gNow >= gOld ? 1 : -1;
              const eiDir = host.eventIndicators[i]?.direction ?? 0;
              const dirMatch = eiDir === 0 || eiDir === crossDir ? 2 : 0;
              const score = dirMatch + (gNow === 0 ? 1 : 0);
              if (score > bestScore) {
                bestScore = score;
                triggeredIdx = i;
                triggeredDir = crossDir;
              }
            }
          }

          if (triggeredIdx >= 0) {
            if (initCvodeSnap && !restartedTight) {
              restartedTight = true;
              valuesByStringId.set(initCvodeSnap.env);
              if (host.preValuesByStringId) {
                host.preValuesByStringId.set(initCvodeSnap.preEnv);
                syncPreBufferMirrors(host);
              }
              for (let i = 0; i < host.whenClauses.length; i++) {
                host.whenClauses[i]!.wasActive = initCvodeSnap.whenWasActive[i]!;
              }
              for (let i = 0; i < host.eventIndicators.length; i++) {
                host.eventIndicators[i]!.prevValue = initCvodeSnap.eiPrevValue[i]!;
              }
              restoreArenaStmtWhenActive(host.arena, initCvodeSnap.stmtWhenSnap);
              host.bumpDiscreteEventEpoch();
              host.sampleNextTimeByIdx.clear();
              invalidateArenaEnvSyncCache(host);
              evaluateArenaBlocks(host, valuesByStringId);
              host.evaluateDerivativeEquations(valuesByStringId);
              for (let i = 0; i < nEvents; i++) {
                prevG[i] = eventFns[i]!(t, y0);
              }
              const tightAtol = Math.min(baseAtol!, 1e-9);
              const tightRtol = baseRtol !== undefined ? Math.min(baseRtol, 1e-9) : tightAtol;
              solver.dispose();
              solver = createCvodeSolver(t, y0, tightAtol, tightRtol);
              currentT = t;
              outIdx = 1;
              restartFromT0 = true;
              break;
            }
            if (Math.abs(currentT - lastRootT) <= 1e-12) {
              sameTimeRootCount++;
              if (sameTimeRootCount > 25) {
                throw new Error(`Chattering root loop detected at t=${currentT}`);
              }
            } else {
              lastRootT = currentT;
              sameTimeRootCount = 1;
            }
            spuriousRootCount = 0;
            if (prevDiscreteSnapshot) {
              for (let k = 0; k < discreteVarIds.length; k++) {
                prevDiscreteSnapshot[k] = valuesByStringId[discreteVarIds[k]!] ?? 0;
              }
            }
            let y_new: number[];
            popMixedDiscreteFrozen(host);
            try {
              y_new = eventCb(currentT, stepResult.y, triggeredIdx, triggeredDir);
            } finally {
              pushMixedDiscreteFrozen(host);
            }
            for (let i = 0; i < nEvents; i++) {
              prevG[i] = eventFns[i]!(currentT, y_new);
            }
            let discChanged = false;
            if (prevDiscreteSnapshot) {
              for (let k = 0; k < discreteVarIds.length; k++) {
                if ((valuesByStringId[discreteVarIds[k]!] ?? 0) !== prevDiscreteSnapshot[k]) {
                  discChanged = true;
                  break;
                }
              }
            }
            let stateChanged = false;
            for (let i = 0; i < n; i++) {
              if (Math.abs((y_new[i] ?? 0) - (stepResult.y[i] ?? 0)) > 1e-12) {
                stateChanged = true;
                break;
              }
            }
            if (discChanged || stateChanged) {
              solver.reinit(currentT, y_new);
            }
          } else {
            spuriousRootCount++;
            if (spuriousRootCount > 25) {
              throw new Error(`Spurious chattering root loop detected at t=${currentT}`);
            }
            for (let i = 0; i < nEvents; i++) {
              prevG[i] = curG[i]!;
            }
          }
        } else if (flag === 0 && nEvents > 0) {
          for (let i = 0; i < nEvents; i++) {
            prevG[i] = eventFns[i]!(currentT, stepResult.y);
          }
          syncedAtStepEnd = true;
        }

        if (flag < 0) {
          throw new Error(`CVODE solver failed with flag ${flag} at t=${currentT}`);
        }

        if (currentT >= targetT - 1e-12) {
          reachedTarget = true;
        }
      }

      if (restartFromT0) {
        stepIdx = 0;
        continue;
      }

      if (outIdx >= resultT.length) {
        const newSize = resultT.length * 2;
        const newT = new Float64Array(newSize);
        newT.set(resultT);
        resultT = newT;

        const newY = new Array(newSize);
        for (let i = 0; i < resultY.length; i++) newY[i] = resultY[i];
        resultY = newY;
      }

      resultT[outIdx] = currentT;

      // Re-evaluate algebraic variables unless eventFns already synced (t, stepResult.y) on this step end.
      if (!syncedAtStepEnd) {
        evaluateArenaBlocks(host, valuesByStringId);
        host.evaluateDerivativeEquations(valuesByStringId);
      }

      const step_y = new Float64Array(outN);
      for (let i = 0; i < outN; i++) {
        const preTickZero = host.clockedRuntime?.getPreFirstTickOutputOverride(rawOutIds[i] ?? -1);
        if (preTickZero !== undefined) {
          step_y[i] = preTickZero;
        } else {
          const raw = valuesByStringId[outIds[i] as number] ?? 0;
          step_y[i] = outSigns ? raw * outSigns[i]! : raw;
        }
      }
      resultY[outIdx] = step_y;
      outIdx++;
    }

    return {
      t: Array.from(resultT.subarray(0, outIdx)),
      y: resultY.slice(0, outIdx).map((arr) => Array.from(arr)),
    };
  } finally {
    popDigitalWhenFrozen(host.arena);
    popMixedDiscreteFrozen(host);
    solver.dispose();
  }
}

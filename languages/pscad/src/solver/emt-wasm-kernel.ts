// SPDX-License-Identifier: AGPL-3.0-or-later

import { getDefaultWasmExports } from "@modelscript/runtime";
import type { EmtNetlist } from "../types.js";
import type { CsmfControlEvaluator } from "./csmf-evaluator.js";
import { computeLineHistoryCurrents } from "./emt-line-history.js";
import type {
  BergeronLineState,
  BusInfo,
  CompanionBranch,
  ConverterBridgeRuntimeState,
  EmtSolverOptions,
  EmtSolverResult,
  EmtWasmExports,
  FmuState,
  IndMachineRuntimeState,
  OltcState,
  SatXfmrRuntimeState,
  SourceInfo,
  SurgeArresterState,
  SwitchState,
} from "./emt-solver-types.js";
import type { NConductorUlmData, UniversalLineModelData } from "./universal-line-model.js";

export interface EmtWasmKernelContext {
  readonly netlist: EmtNetlist;
  readonly options: EmtSolverOptions;
  readonly timeStepSec: number;
  readonly nSteps: number;
  readonly nBuses: number;
  readonly snapshotApplied: boolean;
  readonly time: Float64Array;
  readonly busList: readonly BusInfo[];
  readonly busIdxMap: ReadonlyMap<string, number>;
  readonly busSources: ReadonlyMap<number, readonly SourceInfo[]>;
  readonly companionBranches: readonly CompanionBranch[];
  readonly bergeronLines: readonly BergeronLineState[];
  readonly ulmLines: readonly UniversalLineModelData[];
  readonly nUlmLines: ReadonlyArray<{ model: NConductorUlmData }>;
  readonly oltcStates: readonly OltcState[];
  readonly bridgeRuntimeStates: readonly ConverterBridgeRuntimeState[];
  readonly switchStates: readonly SwitchState[];
  readonly fmuStates: readonly FmuState[];
  readonly surgeArresters: readonly SurgeArresterState[];
  readonly indMachineStates?: readonly IndMachineRuntimeState[] | undefined;
  readonly satXfmrStates?: readonly SatXfmrRuntimeState[] | undefined;
  readonly customBlockStates: ReadonlyArray<unknown>;
  readonly csmfEvaluator: CsmfControlEvaluator | null;
  readonly busVoltages: Map<string, Float64Array>;
  readonly busPhaseVoltages: Map<string, { a: Float64Array; b: Float64Array; c: Float64Array }>;
  readonly branchCurrents: Map<string, Float64Array>;
  readonly branchPhaseCurrents: Map<string, { a: Float64Array; b: Float64Array; c: Float64Array }>;
  readonly vA: Map<string, Float64Array>;
  readonly vB: Map<string, Float64Array>;
  readonly vC: Map<string, Float64Array>;
  readonly iA: Map<string, Float64Array>;
  readonly iB: Map<string, Float64Array>;
  readonly iC: Map<string, Float64Array>;
  readonly controlSignals: Map<string, Float64Array>;
  readonly vaStep: Float64Array;
  readonly vbStep: Float64Array;
  readonly vcStep: Float64Array;
}

/** Binary search for the first step index `k` with `time[k] >= targetSec` (returns `time.length` if none). */
function lowerBoundStep(time: Float64Array, targetSec: number): number {
  let lo = 0;
  let hi = time.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (time[mid]! < targetSec) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Binary search for the first step index `k >= startK` with `time[k] > targetSec` (returns `time.length` if none). */
function upperBoundStep(time: Float64Array, targetSec: number, startK: number): number {
  let lo = startK;
  let hi = time.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (time[mid]! <= targetSec) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Delegates simulation to the native WebAssembly EMT companion solver kernel in linear memory
 * when the circuit only uses features supported by the WASM fast-path.
 */
export function solveEmtWithWasm(ctx: EmtWasmKernelContext): EmtSolverResult | null {
  const wasm = getDefaultWasmExports() as Partial<EmtWasmExports> | null;
  if (
    !wasm ||
    typeof wasm.emt_create !== "function" ||
    typeof wasm.emt_add_branch !== "function" ||
    typeof wasm.emt_add_source !== "function" ||
    typeof wasm.emt_build_and_factorize !== "function" ||
    typeof wasm.emt_get_voltages_ptr !== "function" ||
    typeof wasm.emt_step !== "function" ||
    typeof wasm.emt_get_branch_current !== "function" ||
    !wasm.memory
  ) {
    return null;
  }

  const dt = ctx.timeStepSec;
  const simEndTime = ctx.nSteps > 0 ? (ctx.time[ctx.nSteps - 1] ?? (ctx.nSteps - 1) * dt) : 0;
  const enableCda = ctx.options.enableCda ?? true;
  const enableInterp = ctx.options.enableSwitchingInterpolation ?? true;
  const hasReactive =
    ctx.companionBranches.some((br) => br.lHenry > 0 || br.cFarad > 0) || ctx.bergeronLines.length > 0;
  const hasFaults = (ctx.netlist.faults?.length ?? 0) > 0;

  // Fall back to TS if features requiring coupled TS physics or unsupported WASM semantics are active:
  // - `br.shuntG > 0`, `windingConnection`, `tapRatio !== 1`: not modeled by `emt_add_branch`
  // - `gMut !== 0` without `r0Ohm`/`l0Henry` or missing `emt_add_zero_seq_branch`
  // - `bergeronLines` with `hasModal` or `isFdpm` (WASM FD-line uses a different rational Yc+H formulation than TS)
  // - `surgeArresters`: WASM MOV power-law lacks `rClampOhm` clamping branch & multi-port Thevenin NR parity
  // - `switchStates`: keep gated for diodes, waitForCurrentZero, per-pole times, reactive switching with CDA/interp,
  //   or rollback interpolation (`!enableCda && enableInterp`) where WASM post-solve logic differs from TS.
  // - `busSources` with `lSrc > 0`: WASM `emt_add_source` does not maintain inductive source history currents.
  // - `nBuses > 256` when `useWasm !== true`: TS sparse CCS LU is orders of magnitude faster than WASM dense LU.
  const canZeroSeq = typeof wasm.emt_add_zero_seq_branch === "function";
  if (
    ctx.companionBranches.some(
      (br) =>
        (Math.abs(br.gMut) > 1e-12 && (!canZeroSeq || br.r0Ohm === undefined || br.l0Henry === undefined)) ||
        br.windingConnection !== undefined ||
        (br.tapRatio !== undefined && Math.abs(br.tapRatio - 1.0) > 1e-9) ||
        br.shuntG > 0,
    ) ||
    ctx.switchStates.some((s) => {
      if (
        Boolean(s.sw.diode) ||
        Boolean(s.sw.waitForCurrentZero) ||
        s.sw.poleActionTimesSec !== undefined ||
        (s.sw as { poleCloseTimesSec?: unknown }).poleCloseTimesSec !== undefined
      ) {
        return true;
      }
      const togglesDuringSim = s.sw.actionTimeSec <= simEndTime;
      if (!togglesDuringSim) return false;
      if (hasFaults) return true;
      if (!enableCda && enableInterp) return true;
      if (hasReactive && (Boolean(s.sw.initialClosed) || enableCda || enableInterp)) return true;
      return false;
    }) ||
    (ctx.netlist.branches?.some(
      (b) => b.kind === "switch" && (b.poleCloseTimesSec !== undefined || b.poleOpenTimesSec !== undefined),
    ) ??
      false) ||
    (ctx.netlist.voltageDependentLoads?.length ?? 0) > 0 ||
    (ctx.netlist.protectionRelays && ctx.netlist.protectionRelays.length > 0) ||
    (ctx.netlist.converterBridges && ctx.netlist.converterBridges.length > 0) ||
    ctx.surgeArresters.length > 0 ||
    (ctx.indMachineStates?.length ?? 0) > 0 ||
    (ctx.netlist.inductionMachines?.length ?? 0) > 0 ||
    (ctx.satXfmrStates?.length ?? 0) > 0 ||
    (ctx.netlist.saturableTransformers?.length ?? 0) > 0 ||
    ctx.customBlockStates.length > 0 ||
    ctx.csmfEvaluator !== null ||
    ctx.ulmLines.length > 0 ||
    ctx.nUlmLines.length > 0 ||
    ctx.oltcStates.length > 0 ||
    ctx.bridgeRuntimeStates.length > 0 ||
    ctx.bergeronLines.some((b) => b.hasModal || b.isFdpm) ||
    ctx.bergeronLines.length * 3 > 64 ||
    ctx.switchStates.length * 3 > 64 ||
    (ctx.options.useWasm !== true && ctx.nBuses > 256) ||
    ctx.fmuStates.length > 0 ||
    Boolean(ctx.options?.boundaryFeeds?.length) ||
    Boolean(ctx.options?.initializeFromLoadFlow) ||
    Boolean(ctx.options?.initialSnapshot) ||
    ctx.snapshotApplied ||
    Array.from(ctx.busSources.values()).some((srcs) => srcs.some((s) => (s.lSrc ?? 0) > 0))
  ) {
    return null;
  }

  for (const b of ctx.busList) {
    if (!ctx.busPhaseVoltages.has(b.id)) return null;
  }

  let solverPtr = 0;
  try {
    const nNodes = ctx.nBuses * 3;
    const maxBranches = Math.max(32, (ctx.companionBranches.length + 5) * 3);
    let totalBusSources = 0;
    for (const srcList of ctx.busSources.values()) totalBusSources += srcList.length;
    const totalCurrentSources = ctx.netlist.currentSources?.length ?? 0;
    const maxSources = Math.max(16, (totalBusSources + totalCurrentSources + 5) * 3);

    solverPtr = wasm.emt_create(nNodes, maxBranches, maxSources, dt);
    if (!solverPtr) return null;

    if (typeof wasm.emt_set_solver_options === "function") {
      // Faults do not trigger CDA in TS; disable WASM CDA when faults are active so fault clearance matches TS.
      const wasmEnableCda = hasFaults ? false : enableCda;
      wasm.emt_set_solver_options(solverPtr, wasmEnableCda, false);
    }

    const branchIndices: { id: string; idxA: number; idxB: number; idxC: number }[] = [];
    for (const br of ctx.companionBranches) {
      const fromA = br.fromIdx >= 0 ? br.fromIdx * 3 + 0 : -1;
      const fromB = br.fromIdx >= 0 ? br.fromIdx * 3 + 1 : -1;
      const fromC = br.fromIdx >= 0 ? br.fromIdx * 3 + 2 : -1;

      const toA = br.toIdx >= 0 ? br.toIdx * 3 + 0 : -1;
      const toB = br.toIdx >= 0 ? br.toIdx * 3 + 1 : -1;
      const toC = br.toIdx >= 0 ? br.toIdx * 3 + 2 : -1;

      if (Math.abs(br.gMut) > 1e-12 && typeof wasm.emt_add_zero_seq_branch === "function") {
        const baseIdx = wasm.emt_add_zero_seq_branch(
          solverPtr,
          fromA,
          toA,
          fromB,
          toB,
          fromC,
          toC,
          br.rOhm,
          br.lHenry,
          br.cFarad,
          br.r0Ohm!,
          br.l0Henry!,
          br.c0Farad ?? br.cFarad,
        );
        if (baseIdx < 0) return null;
        branchIndices.push({ id: br.id, idxA: baseIdx + 0, idxB: baseIdx + 1, idxC: baseIdx + 2 });
      } else {
        const idxA = wasm.emt_add_branch(solverPtr, fromA, toA, br.rOhm, br.lHenry, br.cFarad);
        const idxB = wasm.emt_add_branch(solverPtr, fromB, toB, br.rOhm, br.lHenry, br.cFarad);
        const idxC = wasm.emt_add_branch(solverPtr, fromC, toC, br.rOhm, br.lHenry, br.cFarad);
        if (idxA < 0 || idxB < 0 || idxC < 0) return null;
        branchIndices.push({ id: br.id, idxA, idxB, idxC });
      }
    }

    if (ctx.bergeronLines.length > 0) {
      if (typeof wasm.emt_add_bergeron_line !== "function") return null;
      for (const bl of ctx.bergeronLines) {
        const tauSec = (bl.delaySteps + bl.fracDelay) * dt;
        const rQuarter = Math.max(0, 1.0 / bl.gBerg - bl.zChar);
        const rTotal = 4.0 * rQuarter;
        for (let p = 0; p < 3; p++) {
          const fromNode = bl.fromIdx >= 0 ? bl.fromIdx * 3 + p : -1;
          const toNode = bl.toIdx >= 0 ? bl.toIdx * 3 + p : -1;
          const lineIdx = wasm.emt_add_bergeron_line(solverPtr, fromNode, toNode, bl.zChar, tauSec, rTotal);
          if (lineIdx < 0) return null;
        }
      }
    }

    const breakerIndices: {
      swState: SwitchState;
      idxA: number;
      idxB: number;
      idxC: number;
      initClosed: boolean;
      kAction: number;
      gClosed: number;
      gOpen: number;
    }[] = [];
    if (ctx.switchStates.length > 0) {
      if (typeof wasm.emt_add_breaker !== "function") return null;
      for (const swState of ctx.switchStates) {
        const gClosed = 1.0 / Math.max(swState.sw.rClosedOhm || 1e-3, 1e-4);
        const gOpen = 1.0 / Math.max(swState.sw.rOpenOhm || 1e6, 1e3);
        let initClosed = Boolean(swState.sw.initialClosed);
        let openTime = 1e9;
        let closeTime = 1e9;
        const kAction = lowerBoundStep(ctx.time, swState.sw.actionTimeSec);
        if (kAction < ctx.nSteps) {
          if (initClosed) {
            if (kAction === 0) {
              initClosed = false;
            } else {
              // WASM evaluates breaker opening post-solve; schedule 1 step earlier so step kAction solves open.
              openTime = (kAction - 1.5) * dt;
            }
          } else {
            closeTime = kAction === 0 ? -0.5 * dt : (kAction - 0.5) * dt;
          }
        }
        const chopAmp = swState.sw.waitForCurrentZero ? 0.0 : 1e30;
        const poleIdxs: [number, number, number] = [-1, -1, -1];
        for (let p = 0; p < 3; p++) {
          const fromNode = swState.fromIdx >= 0 ? swState.fromIdx * 3 + p : -1;
          const toNode = swState.toIdx >= 0 ? swState.toIdx * 3 + p : -1;
          const bIdx = wasm.emt_add_breaker(
            solverPtr,
            fromNode,
            toNode,
            gClosed,
            gOpen,
            initClosed,
            openTime,
            closeTime,
            chopAmp,
          );
          if (bIdx < 0) return null;
          if (swState.sw.diode && typeof wasm.emt_set_breaker_diode === "function") {
            wasm.emt_set_breaker_diode(solverPtr, bIdx, true);
          }
          poleIdxs[p] = bIdx;
        }
        breakerIndices.push({
          swState,
          idxA: poleIdxs[0],
          idxB: poleIdxs[1],
          idxC: poleIdxs[2],
          initClosed: Boolean(swState.sw.initialClosed),
          kAction,
          gClosed,
          gOpen,
        });
      }
    }

    if (ctx.netlist.faults && ctx.netlist.faults.length > 0) {
      if (typeof wasm.emt_add_fault !== "function") return null;
      for (const flt of ctx.netlist.faults) {
        const kStart = lowerBoundStep(ctx.time, flt.startSec);
        const kEnd = upperBoundStep(ctx.time, flt.endSec, kStart);
        if (kStart >= ctx.nSteps || kEnd <= kStart) continue;
        const wStart = kStart === 0 ? -0.5 * dt : (kStart - 0.5) * dt;
        const wEnd = kEnd >= ctx.nSteps ? 1e9 : (kEnd - 0.5) * dt;
        const bIdx = ctx.busIdxMap.get(flt.bus) ?? 0;
        const rFlt = flt.rFaultOhm !== undefined && flt.rFaultOhm > 0 ? flt.rFaultOhm : 0.5;
        const gFlt = 1.0 / rFlt;
        const pA = 3 * bIdx + 0;
        const pB = 3 * bIdx + 1;
        const pC = 3 * bIdx + 2;
        if (flt.faultType === "3PH") {
          if (
            wasm.emt_add_fault(solverPtr, pA, -1, wStart, wEnd, gFlt) < 0 ||
            wasm.emt_add_fault(solverPtr, pB, -1, wStart, wEnd, gFlt) < 0 ||
            wasm.emt_add_fault(solverPtr, pC, -1, wStart, wEnd, gFlt) < 0
          ) {
            return null;
          }
        } else if (flt.faultType === "SLG") {
          if (wasm.emt_add_fault(solverPtr, pA, -1, wStart, wEnd, gFlt) < 0) return null;
        } else if (flt.faultType === "DLG") {
          if (
            wasm.emt_add_fault(solverPtr, pB, -1, wStart, wEnd, gFlt) < 0 ||
            wasm.emt_add_fault(solverPtr, pC, -1, wStart, wEnd, gFlt) < 0 ||
            wasm.emt_add_fault(solverPtr, pB, pC, wStart, wEnd, 0.5 * gFlt) < 0
          ) {
            return null;
          }
        } else {
          if (wasm.emt_add_fault(solverPtr, pB, pC, wStart, wEnd, gFlt) < 0) return null;
        }
      }
    }

    for (const [bIdx, srcList] of ctx.busSources) {
      for (const src of srcList) {
        const vPeakKv = src.vPeak / 1e3;
        if (src.isDc) {
          // Match TS evalBusSourceEmf DC convention: [+vPeak, -vPeak, 0.0] with EMT_SOURCE_TYPE_DC_VOLTAGE (2)
          if (
            wasm.emt_add_source(solverPtr, bIdx * 3 + 0, vPeakKv, 0, 0, src.gSrc, 2) < 0 ||
            wasm.emt_add_source(solverPtr, bIdx * 3 + 1, -vPeakKv, 0, 0, src.gSrc, 2) < 0 ||
            wasm.emt_add_source(solverPtr, bIdx * 3 + 2, 0, 0, 0, src.gSrc, 2) < 0
          ) {
            return null;
          }
        } else {
          const freqHz = src.freqRad / (2 * Math.PI);
          const phase = src.phaseRad;
          if (
            wasm.emt_add_source(solverPtr, bIdx * 3 + 0, vPeakKv, freqHz, phase, src.gSrc, 1) < 0 ||
            wasm.emt_add_source(solverPtr, bIdx * 3 + 1, vPeakKv, freqHz, phase - (2 * Math.PI) / 3, src.gSrc, 1) < 0 ||
            wasm.emt_add_source(solverPtr, bIdx * 3 + 2, vPeakKv, freqHz, phase + (2 * Math.PI) / 3, src.gSrc, 1) < 0
          ) {
            return null;
          }
        }
      }
    }

    for (const cs of ctx.netlist.currentSources ?? []) {
      const bIdx = ctx.busIdxMap.get(cs.bus);
      if (bIdx === undefined) continue;
      const freqHz = cs.frequencyHz || 60.0;
      const ph = cs.phaseRad || 0;
      // EMT_SOURCE_TYPE_AC_CURRENT (3) interprets magnitude directly in Amperes
      if (
        wasm.emt_add_source(solverPtr, bIdx * 3 + 0, cs.iPeakA, freqHz, ph, 0.0, 3) < 0 ||
        wasm.emt_add_source(solverPtr, bIdx * 3 + 1, cs.iPeakA, freqHz, ph - (2 * Math.PI) / 3, 0.0, 3) < 0 ||
        wasm.emt_add_source(solverPtr, bIdx * 3 + 2, cs.iPeakA, freqHz, ph + (2 * Math.PI) / 3, 0.0, 3) < 0
      ) {
        return null;
      }
    }

    const ok = wasm.emt_build_and_factorize(solverPtr);
    if (!ok) return null;
    let wasmLuCount = 1;
    const wasmSwitchingEvents = 0;

    const startTime = performance.now();
    const vVecPtr = wasm.emt_get_voltages_ptr(solverPtr);
    let vView = new Float64Array(wasm.memory.buffer, vVecPtr, ctx.nBuses * 3);

    for (const b of ctx.busList) {
      ctx.busVoltages.set(b.id, ctx.busPhaseVoltages.get(b.id)!.a);
    }

    const busPvs = ctx.busList.map((b) => ctx.busPhaseVoltages.get(b.id)!);
    const branchPbs = branchIndices.map((br) => ({
      pb: ctx.branchPhaseCurrents.get(br.id)!,
      idxA: br.idxA,
      idxB: br.idxB,
      idxC: br.idxC,
    }));

    // If no discrete branches require per-step current queries and no step callback is attached,
    // execute the entire stepping sequence in a single zero-overhead WebAssembly call via emt_run_steps.
    if (
      branchIndices.length === 0 &&
      ctx.bergeronLines.length === 0 &&
      ctx.switchStates.length === 0 &&
      !ctx.csmfEvaluator &&
      !ctx.options.onStep &&
      typeof wasm.emt_alloc_trajectory === "function" &&
      typeof wasm.emt_run_steps === "function" &&
      typeof wasm.emt_get_trajectory_ptr === "function"
    ) {
      const trajPtr = wasm.emt_alloc_trajectory(solverPtr, ctx.nSteps);
      if (trajPtr) {
        wasm.emt_run_steps(solverPtr, ctx.nSteps);
        const stride = 1 + ctx.nBuses * 3;
        const trajView = new Float64Array(wasm.memory.buffer, trajPtr, ctx.nSteps * stride);
        for (let k = 0; k < ctx.nSteps; k++) {
          const stepOffset = k * stride;
          for (let b = 0; b < ctx.nBuses; b++) {
            const base = stepOffset + 1 + b * 3;
            const pv = busPvs[b]!;
            pv.a[k] = trajView[base + 0]!;
            pv.b[k] = trajView[base + 1]!;
            pv.c[k] = trajView[base + 2]!;
          }
        }
      }
    } else {
      const hasGetBreakerCurrent = typeof wasm.emt_get_breaker_current === "function";
      for (let k = 0; k < ctx.nSteps; k++) {
        wasm.emt_step(solverPtr);
        if (vView.buffer !== wasm.memory.buffer) {
          vView = new Float64Array(wasm.memory.buffer, vVecPtr, ctx.nBuses * 3);
        }

        for (let b = 0; b < ctx.nBuses; b++) {
          const pv = busPvs[b]!;
          pv.a[k] = vView[b * 3 + 0]!;
          pv.b[k] = vView[b * 3 + 1]!;
          pv.c[k] = vView[b * 3 + 2]!;
        }

        for (let i = 0; i < branchPbs.length; i++) {
          const br = branchPbs[i]!;
          br.pb.a[k] = wasm.emt_get_branch_current(solverPtr, br.idxA);
          br.pb.b[k] = wasm.emt_get_branch_current(solverPtr, br.idxB);
          br.pb.c[k] = wasm.emt_get_branch_current(solverPtr, br.idxC);
        }

        for (let i = 0; i < breakerIndices.length; i++) {
          const brk = breakerIndices[i]!;
          const { swState, initClosed, kAction, gClosed, gOpen } = brk;
          if ((swState.sw.diode || swState.sw.waitForCurrentZero) && hasGetBreakerCurrent) {
            swState.ia[k] = wasm.emt_get_breaker_current!(solverPtr, brk.idxA);
            swState.ib[k] = wasm.emt_get_breaker_current!(solverPtr, brk.idxB);
            swState.ic[k] = wasm.emt_get_breaker_current!(solverPtr, brk.idxC);
          } else {
            const isClosed = k < kAction ? initClosed : !initClosed;
            const gSw = isClosed ? gClosed : gOpen;
            const vFrom = swState.fromIdx >= 0 ? busPvs[swState.fromIdx]! : null;
            const vTo = swState.toIdx >= 0 ? busPvs[swState.toIdx]! : null;
            swState.ia[k] = gSw * ((vFrom ? vFrom.a[k]! : 0) - (vTo ? vTo.a[k]! : 0));
            swState.ib[k] = gSw * ((vFrom ? vFrom.b[k]! : 0) - (vTo ? vTo.b[k]! : 0));
            swState.ic[k] = gSw * ((vFrom ? vFrom.c[k]! : 0) - (vTo ? vTo.c[k]! : 0));
          }
        }

        for (let i = 0; i < ctx.bergeronLines.length; i++) {
          const bl = ctx.bergeronLines[i]!;
          const { ptr, bufLen, gBerg } = bl;
          const { iHistKmA, iHistKmB, iHistKmC, iHistMkA, iHistMkB, iHistMkC } = computeLineHistoryCurrents(bl, true);
          const vkPv = bl.fromIdx >= 0 ? busPvs[bl.fromIdx]! : null;
          const vmPv = bl.toIdx >= 0 ? busPvs[bl.toIdx]! : null;
          const vkA = vkPv ? vkPv.a[k]! : 0.0;
          const vkB = vkPv ? vkPv.b[k]! : 0.0;
          const vkC = vkPv ? vkPv.c[k]! : 0.0;
          const vmA = vmPv ? vmPv.a[k]! : 0.0;
          const vmB = vmPv ? vmPv.b[k]! : 0.0;
          const vmC = vmPv ? vmPv.c[k]! : 0.0;
          const ikmA = gBerg * vkA + iHistKmA;
          const ikmB = gBerg * vkB + iHistKmB;
          const ikmC = gBerg * vkC + iHistKmC;
          const imkA = gBerg * vmA + iHistMkA;
          const imkB = gBerg * vmB + iHistMkB;
          const imkC = gBerg * vmC + iHistMkC;
          bl.vkBufA[ptr] = vkA;
          bl.vkBufB[ptr] = vkB;
          bl.vkBufC[ptr] = vkC;
          bl.vmBufA[ptr] = vmA;
          bl.vmBufB[ptr] = vmB;
          bl.vmBufC[ptr] = vmC;
          bl.ikmBufA[ptr] = ikmA;
          bl.ikmBufB[ptr] = ikmB;
          bl.ikmBufC[ptr] = ikmC;
          bl.imkBufA[ptr] = imkA;
          bl.imkBufB[ptr] = imkB;
          bl.imkBufC[ptr] = imkC;
          bl.ia[k] = ikmA;
          bl.ib[k] = ikmB;
          bl.ic[k] = ikmC;
          bl.ptr = (ptr + 1) % bufLen;
        }

        if (ctx.options.onStep) {
          const busMap = new Map<string, { a: number; b: number; c: number }>();
          for (let b = 0; b < ctx.nBuses; b++) {
            const pv = busPvs[b]!;
            busMap.set(ctx.busList[b]!.id, { a: pv.a[k]!, b: pv.b[k]!, c: pv.c[k]! });
          }
          ctx.options.onStep(ctx.time[k]!, k, busMap);
        }
      }
    }

    if (typeof wasm.emt_get_factorization_count === "function") {
      wasmLuCount = Math.max(1, wasm.emt_get_factorization_count(solverPtr));
    }

    const lastK = Math.max(0, ctx.nSteps - 1);
    for (let i = 0; i < ctx.nBuses; i++) {
      const pv = ctx.busPhaseVoltages.get(ctx.busList[i]!.id);
      if (pv) {
        ctx.vaStep[i] = pv.a[lastK] ?? 0;
        ctx.vbStep[i] = pv.b[lastK] ?? 0;
        ctx.vcStep[i] = pv.c[lastK] ?? 0;
      }
    }

    const executionTimeMs = performance.now() - startTime;
    return {
      time: ctx.time,
      busVoltages: ctx.busVoltages,
      busPhaseVoltages: ctx.busPhaseVoltages,
      branchCurrents: ctx.branchCurrents,
      branchPhaseCurrents: ctx.branchPhaseCurrents,
      vA: ctx.vA,
      vB: ctx.vB,
      vC: ctx.vC,
      iA: ctx.iA,
      iB: ctx.iB,
      iC: ctx.iC,
      controlSignals: ctx.controlSignals.size > 0 ? ctx.controlSignals : undefined,
      metrics: {
        totalSteps: ctx.nSteps,
        luFactorizations: wasmLuCount,
        switchingEvents: wasmSwitchingEvents,
        chatterDampedSteps: 0,
        executionTimeMs,
      },
    };
  } catch (err) {
    console.warn(
      "[EMT:wasm] Fast-path failed, falling back to TS solver:",
      err instanceof Error ? err.message : String(err),
    );
    return null;
  } finally {
    if (solverPtr !== 0) {
      wasm.emt_reset?.(solverPtr);
      wasm.atomicChunkFree?.(solverPtr);
    }
  }
}

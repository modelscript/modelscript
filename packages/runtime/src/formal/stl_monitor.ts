// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Signal Temporal Logic (STL) Quantitative Safety Barrier Monitor.
 *
 * Implements Fainekos-Pappas / Donzé-Maler quantitative robustness semantics for Signal
 * Temporal Logic formulas over continuous and discrete cyber-physical trajectories.
 *
 * Robustness Semantics:
 *   rho(g(x) >= c, w, t) = g(w(t)) - c
 *   rho(not phi, w, t) = -rho(phi, w, t)
 *   rho(phi1 and phi2, w, t) = min(rho(phi1, w, t), rho(phi2, w, t))
 *   rho(phi1 or phi2, w, t) = max(rho(phi1, w, t), rho(phi2, w, t))
 *   rho(Always[a, b] phi, w, t) = min_{tau in [t+a, t+b]} rho(phi, w, tau)
 *   rho(Eventually[a, b] phi, w, t) = max_{tau in [t+a, t+b]} rho(phi, w, tau)
 *
 * Property holds iff rho(phi, w, 0) >= 0.
 * If rho < 0, |rho| represents the critical margin of safety violation.
 *
 * Academic Citations:
 *   - Maler, O., & Nickovic, D. (2004). "Monitoring temporal properties of continuous signals."
 *     In Formal Techniques, Modelling and Analysis of Timed and Fault-Tolerant Systems
 *     (FORMATS 2004), LNCS 3253, pp. 152–166. Springer. DOI: 10.1007/978-3-540-30206-3_12.
 *   - Fainekos, G. E., & Pappas, G. J. (2009). "Robustness of temporal logic specifications
 *     for continuous-time signals." Theoretical Computer Science, 410(42), pp. 4262–4291.
 *     DOI: 10.1016/j.tcs.2009.06.021.
 *   - Donzé, A., & Maler, O. (2010). "Robust satisfaction of temporal logic specifications
 *     in Breach." In Computer Aided Verification (CAV 2010), LNCS 6174, pp. 683–689.
 *     Springer. DOI: 10.1007/978-3-642-14295-6_59.
 *
 * ModelScript Architectural Rationale:
 *   In continuous simulation and digital twin runtime monitoring, binary pass/fail verification
 *   is insufficient: engineers need to know not just whether a requirement was met, but how close
 *   the system came to violating safety margins. STL quantitative robustness provides a signed
 *   metric: rho > 0 measures the distance to violation (robustness margin), while rho < 0 quantifies
 *   the severity of the violation. In ModelScript, STL monitors guide adaptive falsification search,
 *   safety envelope certification, and real-time dashboard telemetry.
 *
 * Modifications:
 *   - Pure TypeScript zero-dependency implementation operating directly on `TrajectoryTrace` arrays.
 *   - Efficient sliding-window dynamic programming for bounded temporal operators (Always[a, b], Eventually[a, b]).
 *   - Computes both point robustness rho(0) and continuous robustness trajectories rho(t).
 *   - Pinpoints critical timestamps and time intervals of maximal safety margin violation.
 */

import { getDefaultWasmExports, type WasmRuntimeExports } from "../dae/wasm_loader.js";

export const STL_OP_PRED_LT = 1;
export const STL_OP_PRED_LTE = 2;
export const STL_OP_PRED_GT = 3;
export const STL_OP_PRED_GTE = 4;
export const STL_OP_PRED_ABS_DIFF_LTE = 5;
export const STL_OP_NOT = 6;
export const STL_OP_AND = 7;
export const STL_OP_OR = 8;
export const STL_OP_IMPLIES = 9;
export const STL_OP_ALWAYS = 10;
export const STL_OP_EVENTUALLY = 11;
export const STL_OP_UNTIL = 12;

export interface StlRpnProgram {
  ops: Int32Array;
  consts: Float64Array;
  signalNames: string[];
  maxStackDepth: number;
  hasStrictInequality: boolean;
  hasPositiveUntilOffset: boolean;
}

export interface StlRpnWasmExports extends WasmRuntimeExports {
  atomicChunkAlloc?: ((bytes: number) => number) | undefined;
  atomicChunkFree?: ((ptr: number, bytes?: number) => void) | undefined;
  __setArgumentsLength?: ((len: number) => void) | undefined;
  stl_eval_always?:
    ((timePtr: number, valPtr: number, n: number, a: number, b: number, outPtr: number) => void) | undefined;
  stl_eval_eventually?:
    ((timePtr: number, valPtr: number, n: number, a: number, b: number, outPtr: number) => void) | undefined;
  stl_eval_until?:
    | ((timePtr: number, lPtr: number, rPtr: number, n: number, a: number, b: number, outPtr: number) => void)
    | undefined;
  stl_eval_rpn_tree?:
    | ((
        timePtr: number,
        trajPtr: number,
        numSteps: number,
        numOuts: number,
        opsPtr: number,
        opsLen: number,
        constsPtr: number,
        scratchPtr: number,
        maxStackDepth: number,
        outSummaryPtr: number,
      ) => number)
    | undefined;
  stl_rpn_scratch_bytes?: ((numSteps: number, maxStackDepth: number) => number) | undefined;
}

export interface StlEvaluationSummary {
  robustness: number;
  isSatisfied: boolean;
  worstRobustness: number;
  timeOfWorstViolation: number;
  firstViolationTime?: number | undefined;
}

export interface StlEvaluateOptions {
  summaryOnly?: boolean | undefined;
  wasmExports?: StlRpnWasmExports | null | undefined;
}

/**
 * Serializes an `StlFormula` tree into flat Reverse Polish Notation (RPN) bytecode
 * compatible with WASM `stl_eval_rpn_tree` and `sim_runBytecodeAndScore`.
 */
export function serializeStlFormulaToRpn(
  formula: StlFormula,
  signalOrder?: readonly string[],
  traceDurationHint?: number,
): StlRpnProgram | null {
  const ops: number[] = [];
  const consts: number[] = [];
  const signalNames: string[] = signalOrder ? [...signalOrder] : [];
  const signalToIdx = new Map<string, number>();
  for (let i = 0; i < signalNames.length; i++) {
    signalToIdx.set(signalNames[i]!, i);
  }
  const fixedSignals = signalOrder !== undefined;

  let depth = 0;
  let maxStackDepth = 1;
  let hasStrictInequality = false;
  let hasPositiveUntilOffset = false;

  const pushConst = (val: number): number => {
    const idx = consts.length;
    consts.push(val);
    return idx;
  };

  const resolveBound = (b: number): number | null => {
    if (Number.isFinite(b)) return b;
    if (b === Infinity && traceDurationHint !== undefined && Number.isFinite(traceDurationHint)) {
      return traceDurationHint;
    }
    return null;
  };

  const emit = (node: StlFormula): boolean => {
    switch (node.kind) {
      case "predicate": {
        let sigIdx = signalToIdx.get(node.signal);
        if (sigIdx === undefined) {
          if (fixedSignals) return false;
          sigIdx = signalNames.length;
          signalNames.push(node.signal);
          signalToIdx.set(node.signal, sigIdx);
        }
        let opCode: number;
        switch (node.op) {
          case "<":
            opCode = STL_OP_PRED_LT;
            hasStrictInequality = true;
            break;
          case "<=":
            opCode = STL_OP_PRED_LTE;
            break;
          case ">":
            opCode = STL_OP_PRED_GT;
            hasStrictInequality = true;
            break;
          case ">=":
            opCode = STL_OP_PRED_GTE;
            break;
        }
        const thIdx = pushConst(node.threshold);
        ops.push(opCode, sigIdx, thIdx);
        depth++;
        if (depth > maxStackDepth) maxStackDepth = depth;
        return true;
      }
      case "not": {
        if (!emit(node.child)) return false;
        ops.push(STL_OP_NOT);
        return true;
      }
      case "and": {
        if (!emit(node.left) || !emit(node.right)) return false;
        ops.push(STL_OP_AND);
        if (depth > 0) depth--;
        return true;
      }
      case "or": {
        if (!emit(node.left) || !emit(node.right)) return false;
        ops.push(STL_OP_OR);
        if (depth > 0) depth--;
        return true;
      }
      case "implies": {
        if (!emit(node.antecedent) || !emit(node.consequent)) return false;
        ops.push(STL_OP_IMPLIES);
        if (depth > 0) depth--;
        return true;
      }
      case "always": {
        if (!emit(node.child)) return false;
        const a = resolveBound(node.interval[0]);
        const b = resolveBound(node.interval[1]);
        if (a === null || b === null) return false;
        const aIdx = pushConst(a);
        const bIdx = pushConst(b);
        ops.push(STL_OP_ALWAYS, aIdx, bIdx);
        if (depth + 1 > maxStackDepth) maxStackDepth = depth + 1;
        return true;
      }
      case "eventually": {
        if (!emit(node.child)) return false;
        const a = resolveBound(node.interval[0]);
        const b = resolveBound(node.interval[1]);
        if (a === null || b === null) return false;
        const aIdx = pushConst(a);
        const bIdx = pushConst(b);
        ops.push(STL_OP_EVENTUALLY, aIdx, bIdx);
        if (depth + 1 > maxStackDepth) maxStackDepth = depth + 1;
        return true;
      }
      case "until": {
        if (!emit(node.left) || !emit(node.right)) return false;
        const a = resolveBound(node.interval[0]);
        const b = resolveBound(node.interval[1]);
        if (a === null || b === null) return false;
        if (a > 0) hasPositiveUntilOffset = true;
        const aIdx = pushConst(a);
        const bIdx = pushConst(b);
        ops.push(STL_OP_UNTIL, aIdx, bIdx);
        if (depth + 1 > maxStackDepth) maxStackDepth = depth + 1;
        if (depth > 0) depth--;
        return true;
      }
    }
  };

  if (!emit(formula) || ops.length === 0 || signalNames.length === 0) {
    return null;
  }

  return {
    ops: new Int32Array(ops),
    consts: new Float64Array(consts),
    signalNames,
    maxStackDepth,
    hasStrictInequality,
    hasPositiveUntilOffset,
  };
}

export type StlFormula =
  | { kind: "predicate"; signal: string; op: ">=" | "<=" | ">" | "<"; threshold: number }
  | { kind: "not"; child: StlFormula }
  | { kind: "and"; left: StlFormula; right: StlFormula }
  | { kind: "or"; left: StlFormula; right: StlFormula }
  | { kind: "implies"; antecedent: StlFormula; consequent: StlFormula }
  | { kind: "always"; interval: [number, number]; child: StlFormula }
  | { kind: "eventually"; interval: [number, number]; child: StlFormula }
  | { kind: "until"; interval: [number, number]; left: StlFormula; right: StlFormula };

export interface TrajectoryTrace {
  time: Float64Array;
  signals: Record<string, Float64Array>;
}

export interface StlEvaluationResult {
  robustness: number; // rho at t = 0
  isSatisfied: boolean;
  worstRobustness: number;
  timeOfWorstViolation?: number | undefined;
  violationIntervals: [number, number][];
  robustnessTrajectory: Float64Array; // rho(t) for each time point
  diagnosticExplanation?: string | undefined;
}

export class StlMonitor {
  /**
   * Helper constructors for fluent STL formula construction.
   */
  public static predicate(signal: string, op: ">=" | "<=" | ">" | "<", threshold: number): StlFormula {
    return { kind: "predicate", signal, op, threshold };
  }

  public static not(child: StlFormula): StlFormula {
    return { kind: "not", child };
  }

  public static and(left: StlFormula, right: StlFormula): StlFormula {
    return { kind: "and", left, right };
  }

  public static or(left: StlFormula, right: StlFormula): StlFormula {
    return { kind: "or", left, right };
  }

  public static implies(antecedent: StlFormula, consequent: StlFormula): StlFormula {
    return { kind: "implies", antecedent, consequent };
  }

  public static always(interval: [number, number], child: StlFormula): StlFormula {
    return { kind: "always", interval, child };
  }

  public static eventually(interval: [number, number], child: StlFormula): StlFormula {
    return { kind: "eventually", interval, child };
  }

  /**
   * Fast in-WASM zero-copy evaluation of Always[a, b] directly in WebAssembly linear memory.
   */
  public static evaluateAlwaysWasm(
    wasmExports: {
      stl_eval_always?: (timePtr: number, valPtr: number, n: number, a: number, b: number, outPtr: number) => void;
    },
    timePtr: number,
    valPtr: number,
    n: number,
    a: number,
    b: number,
    outPtr: number,
  ): void {
    if (typeof wasmExports.stl_eval_always === "function") {
      wasmExports.stl_eval_always(timePtr, valPtr, n, a, b, outPtr);
    }
  }

  /**
   * Fast in-WASM zero-copy evaluation of Eventually[a, b] directly in WebAssembly linear memory.
   */
  public static evaluateEventuallyWasm(
    wasmExports: {
      stl_eval_eventually?: (timePtr: number, valPtr: number, n: number, a: number, b: number, outPtr: number) => void;
    },
    timePtr: number,
    valPtr: number,
    n: number,
    a: number,
    b: number,
    outPtr: number,
  ): void {
    if (typeof wasmExports.stl_eval_eventually === "function") {
      wasmExports.stl_eval_eventually(timePtr, valPtr, n, a, b, outPtr);
    }
  }

  /**
   * Fast in-WASM zero-copy evaluation of Until[a, b] directly in WebAssembly linear memory.
   */
  public static evaluateUntilWasm(
    wasmExports: {
      stl_eval_until?: (
        timePtr: number,
        lPtr: number,
        rPtr: number,
        n: number,
        a: number,
        b: number,
        outPtr: number,
      ) => void;
    },
    timePtr: number,
    lPtr: number,
    rPtr: number,
    n: number,
    a: number,
    b: number,
    outPtr: number,
  ): void {
    if (typeof wasmExports.stl_eval_until === "function") {
      wasmExports.stl_eval_until(timePtr, lPtr, rPtr, n, a, b, outPtr);
    }
  }

  /**
   * Serializes an `StlFormula` into RPN bytecode for `stl_eval_rpn_tree`.
   */
  public static serializeToRpn(
    formula: StlFormula,
    signalOrder?: readonly string[],
    traceDurationHint?: number,
  ): StlRpnProgram | null {
    return serializeStlFormulaToRpn(formula, signalOrder, traceDurationHint);
  }

  private static allocWasmBuffer(wasm: StlRpnWasmExports, bytes: number): { ptr: number; free: () => void } {
    const allocBytes = Math.max(bytes, 8);
    if (typeof wasm.atomicChunkAlloc === "function") {
      const p = wasm.atomicChunkAlloc(allocBytes) >>> 0;
      return {
        ptr: p,
        free: () => {
          if (p) wasm.atomicChunkFree?.(p);
        },
      };
    }
    if (typeof wasm.alloc === "function") {
      const p = wasm.alloc(allocBytes) >>> 0;
      return {
        ptr: p,
        free: () => {
          if (p) wasm.free?.(p);
        },
      };
    }
    return { ptr: 0, free: () => {} };
  }

  /**
   * Evaluates an `StlFormula` in WebAssembly linear memory using `stl_eval_rpn_tree`.
   * Returns `null` if `stl_eval_rpn_tree` is unavailable or the formula is unsupported
   * (e.g., strict inequality boundary semantics, positive-lower-bound `until` horizon clamping, or non-finite bounds).
   */
  public static evaluateWasmRpn(
    formula: StlFormula,
    trace: TrajectoryTrace,
    customWasm?: StlRpnWasmExports | null,
  ): StlEvaluationSummary | null {
    const N = trace.time.length;
    if (N === 0) {
      throw new Error("Cannot evaluate STL formula on empty trace");
    }

    const durationHint = trace.time[N - 1]! - trace.time[0]!;
    const rpn = serializeStlFormulaToRpn(formula, undefined, durationHint);
    if (!rpn) return null;

    // Validate all referenced signals exist before checking WASM availability so error behavior matches TS.
    const signals: Float64Array[] = new Array(rpn.signalNames.length);
    for (let s = 0; s < rpn.signalNames.length; s++) {
      const sigName = rpn.signalNames[s]!;
      const sig = trace.signals[sigName];
      if (!sig) {
        throw new Error(`Signal '${sigName}' not found in simulation trace`);
      }
      signals[s] = sig;
    }

    // Fall back to TS when `until` has a > 0 (WASM `stl_eval_until` returns -Infinity at trace horizon instead of clamping).
    if (rpn.hasPositiveUntilOffset) return null;

    const wasm = customWasm ?? (getDefaultWasmExports() as StlRpnWasmExports | null | undefined);
    if (
      !wasm ||
      typeof wasm.stl_eval_rpn_tree !== "function" ||
      !(wasm.memory instanceof WebAssembly.Memory) ||
      (typeof wasm.atomicChunkAlloc !== "function" && typeof wasm.alloc !== "function")
    ) {
      return null;
    }

    const numOuts = rpn.signalNames.length;
    const timeAlloc = this.allocWasmBuffer(wasm, N * 8);
    const trajAlloc = this.allocWasmBuffer(wasm, N * numOuts * 8);
    const opsAlloc = this.allocWasmBuffer(wasm, rpn.ops.byteLength);
    const constsAlloc = this.allocWasmBuffer(wasm, Math.max(rpn.consts.byteLength, 8));
    const summaryAlloc = this.allocWasmBuffer(wasm, 4 * 8);

    try {
      if (!timeAlloc.ptr || !trajAlloc.ptr || !opsAlloc.ptr || !constsAlloc.ptr || !summaryAlloc.ptr) {
        return null;
      }

      const mem = wasm.memory;
      new Float64Array(mem.buffer, timeAlloc.ptr, N).set(trace.time);
      const trajView = new Float64Array(mem.buffer, trajAlloc.ptr, N * numOuts);
      for (let c = 0; c < numOuts; c++) {
        const sig = signals[c]!;
        for (let i = 0; i < N; i++) {
          trajView[i * numOuts + c] = sig[i] ?? 0;
        }
      }
      new Int32Array(mem.buffer, opsAlloc.ptr, rpn.ops.length).set(rpn.ops);
      if (rpn.consts.length > 0) {
        new Float64Array(mem.buffer, constsAlloc.ptr, rpn.consts.length).set(rpn.consts);
      }

      wasm.__setArgumentsLength?.(10);
      wasm.stl_eval_rpn_tree(
        timeAlloc.ptr,
        trajAlloc.ptr,
        N,
        numOuts,
        opsAlloc.ptr,
        rpn.ops.length,
        constsAlloc.ptr,
        0,
        rpn.maxStackDepth,
        summaryAlloc.ptr,
      );

      const summary = new Float64Array(mem.buffer, summaryAlloc.ptr, 4);
      const rho0 = summary[0]!;
      const minRho = summary[1]!;
      const firstViolationTime = summary[2]!;
      const minRhoTime = summary[3]!;

      // Strict inequality `<` or `>` at exact zero boundary requires `-Number.MIN_VALUE` semantics handled by TS.
      if (rpn.hasStrictInequality && (rho0 === 0 || minRho === 0)) {
        return null;
      }

      return {
        robustness: rho0,
        isSatisfied: rpn.hasStrictInequality && formula.kind === "predicate" ? rho0 > 0 : rho0 >= 0,
        worstRobustness: minRho,
        timeOfWorstViolation: minRhoTime,
        firstViolationTime: firstViolationTime >= 0 ? firstViolationTime : undefined,
      };
    } finally {
      summaryAlloc.free();
      constsAlloc.free();
      opsAlloc.free();
      trajAlloc.free();
      timeAlloc.free();
    }
  }

  /**
   * Evaluates scalar STL summary metrics (`robustness`, `worstRobustness`, `timeOfWorstViolation`, `isSatisfied`),
   * accelerating via WASM `stl_eval_rpn_tree` when supported and falling back to TS otherwise.
   */
  public static evaluateSummary(
    formula: StlFormula,
    trace: TrajectoryTrace,
    customWasm?: StlRpnWasmExports | null,
  ): StlEvaluationSummary {
    const wasmSummary = this.evaluateWasmRpn(formula, trace, customWasm);
    if (wasmSummary) return wasmSummary;
    const full = this.evaluate(formula, trace);
    let firstViolationTime: number | undefined;
    if (full.violationIntervals.length > 0) {
      firstViolationTime = full.violationIntervals[0]![0];
    }
    return {
      robustness: full.robustness,
      isSatisfied: full.isSatisfied,
      worstRobustness: full.worstRobustness,
      timeOfWorstViolation: full.timeOfWorstViolation ?? trace.time[0]!,
      firstViolationTime,
    };
  }

  /**
   * Evaluates the quantitative robustness degree rho(phi, trace, t) across all time points.
   */
  public static evaluate(
    formula: StlFormula,
    trace: TrajectoryTrace,
    options?: StlEvaluateOptions,
  ): StlEvaluationResult {
    const N = trace.time.length;
    if (N === 0) {
      throw new Error("Cannot evaluate STL formula on empty trace");
    }

    if (options?.summaryOnly) {
      const wasmSummary = this.evaluateWasmRpn(formula, trace, options.wasmExports);
      if (wasmSummary) {
        const explanation = !wasmSummary.isSatisfied
          ? `STL Safety Constraint Violated: margin of safety is negative (${wasmSummary.robustness.toFixed(4)}), ` +
            `worst violation at t = ${wasmSummary.timeOfWorstViolation.toFixed(3)}s (robustness = ${wasmSummary.worstRobustness.toFixed(4)})`
          : undefined;
        return {
          robustness: wasmSummary.robustness,
          isSatisfied: wasmSummary.isSatisfied,
          worstRobustness: wasmSummary.worstRobustness,
          timeOfWorstViolation: wasmSummary.timeOfWorstViolation,
          violationIntervals:
            wasmSummary.firstViolationTime !== undefined ? [[wasmSummary.firstViolationTime, trace.time[N - 1]!]] : [],
          robustnessTrajectory: new Float64Array(0),
          diagnosticExplanation: explanation,
        };
      }
    }

    const rhoProfile = this.evalRobustnessProfile(formula, trace, options?.wasmExports);
    const initialRawRho = rhoProfile[0]!;
    const isSatisfied =
      formula.kind === "predicate" && (formula.op === ">" || formula.op === "<")
        ? initialRawRho > 0
        : initialRawRho >= 0;

    // Scan for minimum robustness and violation intervals
    let minRho = Infinity;
    let worstTime = trace.time[0]!;
    const violationIntervals: [number, number][] = [];
    let inViolation = false;
    let vStart = 0;

    for (let i = 0; i < N; i++) {
      const rawVal = rhoProfile[i]!;
      const violated = rawVal < 0;
      const val = Math.abs(rawVal) === Number.MIN_VALUE ? 0 : rawVal;
      rhoProfile[i] = val;
      const t = trace.time[i]!;

      if (val < minRho) {
        minRho = val;
        worstTime = t;
      }

      if (violated) {
        if (!inViolation) {
          inViolation = true;
          vStart = t;
        }
      } else {
        if (inViolation) {
          inViolation = false;
          violationIntervals.push([vStart, t]);
        }
      }
    }

    if (inViolation) {
      violationIntervals.push([vStart, trace.time[N - 1]!]);
    }

    const initialRho = rhoProfile[0]!;
    let explanation: string | undefined;
    if (!isSatisfied) {
      explanation =
        initialRho === 0
          ? `STL Safety Constraint Violated: strict inequality boundary violated (robustness = ${initialRho.toFixed(4)}), ` +
            `worst violation at t = ${worstTime.toFixed(3)}s (robustness = ${minRho.toFixed(4)})`
          : `STL Safety Constraint Violated: margin of safety is negative (${initialRho.toFixed(4)}), ` +
            `worst violation at t = ${worstTime.toFixed(3)}s (robustness = ${minRho.toFixed(4)})`;
    }

    return {
      robustness: initialRho,
      isSatisfied,
      worstRobustness: minRho,
      timeOfWorstViolation: worstTime,
      violationIntervals,
      robustnessTrajectory: rhoProfile,
      diagnosticExplanation: explanation,
    };
  }

  private static evalUnaryTemporalWasm(
    op: "always" | "eventually",
    time: Float64Array,
    childRho: Float64Array,
    a: number,
    b: number,
    customWasm?: StlRpnWasmExports | null,
  ): Float64Array | null {
    const N = time.length;
    if (N < 16 || !Number.isFinite(a) || !Number.isFinite(b)) return null;
    const wasm = customWasm ?? (getDefaultWasmExports() as StlRpnWasmExports | null | undefined);
    const fn = op === "always" ? wasm?.stl_eval_always : wasm?.stl_eval_eventually;
    if (
      !wasm ||
      typeof fn !== "function" ||
      !(wasm.memory instanceof WebAssembly.Memory) ||
      (typeof wasm.atomicChunkAlloc !== "function" && typeof wasm.alloc !== "function")
    ) {
      return null;
    }

    const bytes = N * 8;
    const timeAlloc = this.allocWasmBuffer(wasm, bytes);
    const valAlloc = this.allocWasmBuffer(wasm, bytes);
    const outAlloc = this.allocWasmBuffer(wasm, bytes);
    try {
      if (!timeAlloc.ptr || !valAlloc.ptr || !outAlloc.ptr) return null;
      const mem = wasm.memory;
      new Float64Array(mem.buffer, timeAlloc.ptr, N).set(time);
      new Float64Array(mem.buffer, valAlloc.ptr, N).set(childRho);
      fn(timeAlloc.ptr, valAlloc.ptr, N, a, b, outAlloc.ptr);
      return new Float64Array(mem.buffer, outAlloc.ptr, N).slice();
    } finally {
      outAlloc.free();
      valAlloc.free();
      timeAlloc.free();
    }
  }

  private static evalRobustnessProfile(
    formula: StlFormula,
    trace: TrajectoryTrace,
    customWasm?: StlRpnWasmExports | null,
  ): Float64Array {
    const N = trace.time.length;
    const time = trace.time;

    switch (formula.kind) {
      case "predicate": {
        const sig = trace.signals[formula.signal];
        if (!sig) {
          throw new Error(`Signal '${formula.signal}' not found in simulation trace`);
        }
        const rho = new Float64Array(N);
        const th = formula.threshold;
        const op = formula.op;

        for (let i = 0; i < N; i++) {
          const val = sig[i]!;
          if (op === ">=") {
            rho[i] = val - th;
          } else if (op === ">") {
            const diff = val - th;
            rho[i] = diff === 0 ? -Number.MIN_VALUE : diff;
          } else if (op === "<=") {
            rho[i] = th - val;
          } else {
            const diff = th - val;
            rho[i] = diff === 0 ? -Number.MIN_VALUE : diff;
          }
        }
        return rho;
      }

      case "not": {
        const childRho = this.evalRobustnessProfile(formula.child, trace, customWasm);
        const rho = new Float64Array(N);
        for (let i = 0; i < N; i++) {
          const c = childRho[i]!;
          if (c === -Number.MIN_VALUE) rho[i] = 0;
          else if (c === 0) rho[i] = -Number.MIN_VALUE;
          else rho[i] = -c;
        }
        return rho;
      }

      case "and": {
        const lRho = this.evalRobustnessProfile(formula.left, trace, customWasm);
        const rRho = this.evalRobustnessProfile(formula.right, trace, customWasm);
        const rho = new Float64Array(N);
        for (let i = 0; i < N; i++) rho[i] = Math.min(lRho[i]!, rRho[i]!);
        return rho;
      }

      case "or": {
        const lRho = this.evalRobustnessProfile(formula.left, trace, customWasm);
        const rRho = this.evalRobustnessProfile(formula.right, trace, customWasm);
        const rho = new Float64Array(N);
        for (let i = 0; i < N; i++) rho[i] = Math.max(lRho[i]!, rRho[i]!);
        return rho;
      }

      case "implies": {
        // A => B  <=>  (not A) or B
        const aRho = this.evalRobustnessProfile(formula.antecedent, trace, customWasm);
        const bRho = this.evalRobustnessProfile(formula.consequent, trace, customWasm);
        const rho = new Float64Array(N);
        for (let i = 0; i < N; i++) {
          const c = aRho[i]!;
          const notA = c === -Number.MIN_VALUE ? 0 : c === 0 ? -Number.MIN_VALUE : -c;
          rho[i] = Math.max(notA, bRho[i]!);
        }
        return rho;
      }

      case "always": {
        const childRho = this.evalRobustnessProfile(formula.child, trace, customWasm);
        const [a, b] = formula.interval;
        const wasmRes = this.evalUnaryTemporalWasm("always", time, childRho, a, b, customWasm);
        if (wasmRes) return wasmRes;
        const rho = new Float64Array(N);

        let right = 0;
        const deque = new Int32Array(N);
        let head = 0;
        let tail = 0;

        for (let i = 0; i < N; i++) {
          const t = time[i]!;
          const tMin = t + a;
          const tMax = t + b;

          while (right < N && time[right]! <= tMax) {
            const val = childRho[right]!;
            while (tail > head && childRho[deque[tail - 1]!]! >= val) {
              tail--;
            }
            deque[tail++] = right;
            right++;
          }

          while (head < tail && time[deque[head]!]! < tMin) {
            head++;
          }

          const fallbackIdx = right > 0 ? Math.min(right - 1, N - 1) : 0;
          rho[i] = head < tail ? childRho[deque[head]!]! : childRho[fallbackIdx]!;
        }
        return rho;
      }

      case "eventually": {
        const childRho = this.evalRobustnessProfile(formula.child, trace, customWasm);
        const [a, b] = formula.interval;
        const wasmRes = this.evalUnaryTemporalWasm("eventually", time, childRho, a, b, customWasm);
        if (wasmRes) return wasmRes;
        const rho = new Float64Array(N);

        let right = 0;
        const deque = new Int32Array(N);
        let head = 0;
        let tail = 0;

        for (let i = 0; i < N; i++) {
          const t = time[i]!;
          const tMin = t + a;
          const tMax = t + b;

          while (right < N && time[right]! <= tMax) {
            const val = childRho[right]!;
            while (tail > head && childRho[deque[tail - 1]!]! <= val) {
              tail--;
            }
            deque[tail++] = right;
            right++;
          }

          while (head < tail && time[deque[head]!]! < tMin) {
            head++;
          }

          const fallbackIdx = right > 0 ? Math.min(right - 1, N - 1) : 0;
          rho[i] = head < tail ? childRho[deque[head]!]! : childRho[fallbackIdx]!;
        }
        return rho;
      }

      case "until": {
        const lRho = this.evalRobustnessProfile(formula.left, trace, customWasm);
        const rRho = this.evalRobustnessProfile(formula.right, trace, customWasm);
        const [a, b] = formula.interval;
        const rho = new Float64Array(N);

        for (let i = 0; i < N; i++) {
          const t = time[i]!;
          const tMin = t + a;
          const tMax = t + b;
          let maxUntil = -Infinity;
          let minL = Infinity;

          let j = i;
          while (j < N && time[j]! < tMin) {
            if (lRho[j]! < minL) minL = lRho[j]!;
            j++;
          }

          while (j < N && time[j]! <= tMax) {
            if (lRho[j]! < minL) minL = lRho[j]!;
            const candidate = Math.min(rRho[j]!, minL);
            if (candidate > maxUntil) maxUntil = candidate;
            j++;
          }

          if (maxUntil === -Infinity) {
            const fallbackIdx = j > 0 ? Math.min(j - 1, N - 1) : 0;
            if (lRho[fallbackIdx]! < minL) minL = lRho[fallbackIdx]!;
            maxUntil = Math.min(rRho[fallbackIdx]!, minL);
          }

          rho[i] = maxUntil;
        }
        return rho;
      }
    }
  }
}

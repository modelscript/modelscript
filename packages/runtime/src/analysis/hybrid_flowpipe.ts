// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Validated Hybrid Automata Flowpipe Reachability Engine.
 *
 * Implements:
 *   - Continuous mode flowpipes with adaptive Taylor models & Householder QR preconditioning.
 *   - Guard crossing detection via polynomial evaluation on Taylor models.
 *   - Guaranteed crossing time interval refinement via Interval Newton root-finding.
 *   - Discrete mode jumps with continuous state reset maps: x^+ = R(x^-).
 *   - Mode invariant monitoring and comprehensive safety requirement verification.
 */

import { getDefaultWasmExports } from "../dae/wasm_loader.js";
import type { VerificationVerdict } from "../formal/verdict.js";
import { computeRotationMatrix, encloseRotatedBox } from "../solvers/wasm_qr.js";
import { ConstrainedZonotope } from "./wasm_constrained_zonotope.js";
import type { FlowpipeReachabilityResult, FlowpipeRequirement, FlowpipeStepResult } from "./wasm_taylor_model.js";
import { Interval, TaylorModel, TaylorModelFlowpipeSolver } from "./wasm_taylor_model.js";
import { Zonotope } from "./wasm_zonotope.js";
import { computeMatrixExponential } from "./wasm_zonotope_reach.js";

export interface HybridMode {
  id: string;
  name?: string | undefined;
  /** Continuous dynamics: dy/dt = f(t, y) returning an array of TaylorModels */
  dynamics: (t: TaylorModel, y: TaylorModel[]) => TaylorModel[];
  /** Optional linear dynamics A where dy/dt = A y for wrapping-free ConstrainedZonotope propagation */
  linearDynamics?: { A: number[][]; B?: number[][] | undefined } | undefined;
  /** Invariants: state bounds that must hold while active in this mode */
  invariants?: { stateIndex: number; min?: number | undefined; max?: number | undefined }[] | undefined;
}

export interface HybridTransition {
  id: string;
  sourceModeId: string;
  targetModeId: string;
  /**
   * Guard function: scalar function of state TaylorModels g(y).
   * A guard crossing occurs when g(y) crosses 0 or becomes <= 0.
   */
  guard: (y: TaylorModel[]) => TaylorModel;
  /** Optional linear guard hyperplane for exact CZ slicing: h^T x == gamma or h^T x <= gamma */
  linearGuard?: { normal: number[]; threshold: number; operator?: "==" | "<=" | undefined } | undefined;
  /** Optional affine reset map x^+ = matrix * x^- + offset for CZ guard-slice fast path */
  linearReset?: { matrix: number[][]; offset?: number[] | undefined } | undefined;
  /** Optional point evaluator for nominal trajectory checks: g(y) <= 0 */
  guardPoint?: ((y: number[]) => number) | undefined;
  /** State reset map: computes post-jump state enclosure from pre-jump enclosure */
  reset?: ((preState: Interval[]) => Interval[]) | undefined;
  /** Nominal state reset map */
  resetPoint?: ((prePoint: number[]) => number[]) | undefined;
  /** Transition description/label */
  label?: string | undefined;
}

export interface HybridAutomaton {
  modes: HybridMode[] | Map<string, HybridMode>;
  transitions: HybridTransition[];
}

export interface HybridJumpEvent {
  transitionId: string;
  sourceModeId: string;
  targetModeId: string;
  time: number;
  timeEnclosure: Interval;
  preJumpEnclosure: Interval[];
  postJumpEnclosure: Interval[];
  preJumpNominal: number[];
  postJumpNominal: number[];
}

export interface HybridFlowpipeModeSegment {
  modeId: string;
  modeName?: string | undefined;
  startTime: number;
  endTime: number;
  steps: FlowpipeStepResult[];
}

export interface HybridFlowpipeResult {
  /** True only when `verdict.kind === "proven"`. */
  isCertifiedSafe: boolean;
  /**
   * Sound verdict. Runs that take a discrete jump or the linear constrained-zonotope path are
   * `unknown(not-rigorous)`: guard-crossing and matrix-exponential steps are not yet enclosure-validated.
   */
  verdict: VerificationVerdict;
  segments: HybridFlowpipeModeSegment[];
  jumps: HybridJumpEvent[];
  violations: FlowpipeReachabilityResult["violations"];
  totalSteps: number;
  summary: string;
}

export interface HybridFlowpipeProblemOptions {
  automaton: HybridAutomaton;
  initialModeId: string;
  initialEnclosure: Interval[];
  nominalInitial: number[];
  tSpan: [number, number];
  dt: number;
  order?: number | undefined;
  minOrder?: number | undefined;
  maxOrder?: number | undefined;
  adaptive?: boolean | undefined;
  tol?: number | undefined;
  minDt?: number | undefined;
  maxDt?: number | undefined;
  useQrPreconditioning?: boolean | undefined;
  useConstrainedZonotopes?: boolean | undefined;
  maxConstrainedGenerators?: number | undefined;
  requirements?: FlowpipeRequirement[] | undefined;
  maxPicardIterations?: number | undefined;
  maxJumps?: number | undefined;
  enableSetBranching?: boolean | undefined;
  maxBranches?: number | undefined;
}

/**
 * Validated Interval Newton root finder for scalar guard crossing functions.
 * Solves g(t) = 0 on t in [tLo, tHi] with guaranteed enclosure.
 */
export class IntervalNewtonRootFinder {
  /**
   * Refines a guard crossing interval [tLo, tHi] using Interval Newton iterations.
   *
   * @param evalGuard Function that computes [g(t), g'(t)] for a given time interval.
   * @param initialInterval Initial search interval [tLo, tHi].
   * @param maxIter Maximum Newton iterations (default: 5).
   * @param tol Target time width tolerance (default: 1e-6).
   */
  static refineRoot(
    evalGuard: (t: Interval) => { value: Interval; deriv: Interval },
    initialInterval: Interval,
    maxIter = 5,
    tol = 1e-6,
  ): Interval {
    let current = new Interval(initialInterval.lo, initialInterval.hi);

    for (let iter = 0; iter < maxIter; iter++) {
      if (current.width <= tol) break;

      const mid = current.mid;
      const midInv = new Interval(mid, mid);
      const evalMid = evalGuard(midInv);
      const evalDomain = evalGuard(current);

      const deriv = evalDomain.deriv;
      // If derivative interval contains 0, perform sound interval bisection step
      if (deriv.lo <= 0 && deriv.hi >= 0) {
        const left = new Interval(current.lo, mid);
        const right = new Interval(mid, current.hi);
        const evalLeft = evalGuard(left);
        const evalRight = evalGuard(right);
        const leftHasRoot = evalLeft.value.lo <= 0 && evalLeft.value.hi >= 0;
        const rightHasRoot = evalRight.value.lo <= 0 && evalRight.value.hi >= 0;
        if (leftHasRoot && !rightHasRoot) {
          current = left;
        } else if (!leftHasRoot && rightHasRoot) {
          current = right;
        } else {
          // Cannot safely prune either half without risk of dropping a valid root
          break;
        }
        continue;
      }

      // Interval Newton Operator: N(I) = mid - g(mid) / g'(I)
      // Division by interval: [a, b] / [c, d]
      let quotLo: number;
      let quotHi: number;
      const valLo = evalMid.value.lo;
      const valHi = evalMid.value.hi;

      const p1 = valLo / deriv.lo;
      const p2 = valLo / deriv.hi;
      const p3 = valHi / deriv.lo;
      const p4 = valHi / deriv.hi;
      quotLo = Math.min(p1, p2, p3, p4);
      quotHi = Math.max(p1, p2, p3, p4);

      const newLo = mid - quotHi;
      const newHi = mid - quotLo;

      // Intersect with current interval: current \cap N(I)
      const intersectedLo = Math.max(current.lo, newLo);
      const intersectedHi = Math.min(current.hi, newHi);

      if (intersectedLo > intersectedHi) {
        // Empty intersection, fallback to midpoint bisection
        current = new Interval(Math.max(initialInterval.lo, current.lo), Math.min(initialInterval.hi, current.hi));
        break;
      }

      current = new Interval(intersectedLo, intersectedHi);
    }

    return current;
  }
}

interface HybridGuardSliceWasmExports {
  memory: { buffer: ArrayBuffer };
  alloc?: (size: number) => number;
  free?: (ptr: number) => void;
  atomicChunkAlloc?: (size: number) => number;
  atomicChunkFree?: (ptr: number) => void;
  cz_create?: (
    dim: number,
    numGens: number,
    numEq: number,
    numIneq: number,
    centerPtr: number,
    gensPtr: number,
    aPtr: number,
    bPtr: number,
    cPtr: number,
    dPtr: number,
  ) => number;
  cz_destroy?: (czPtr: number) => void;
  cz_dim?: (czPtr: number) => number;
  cz_num_gens?: (czPtr: number) => number;
  cz_num_eq?: (czPtr: number) => number;
  cz_num_ineq?: (czPtr: number) => number;
  cz_center_ptr?: (czPtr: number) => number;
  cz_gens_ptr?: (czPtr: number) => number;
  cz_a_ptr?: (czPtr: number) => number;
  cz_b_ptr?: (czPtr: number) => number;
  cz_c_ptr?: (czPtr: number) => number;
  cz_d_ptr?: (czPtr: number) => number;
  flowpipe_hybrid_guard_slice?: (
    czPtr: number,
    numGuards: number,
    guardsHPtr: number,
    guardsGammaPtr: number,
    guardOpsPtr: number,
    outDim: number,
    resetMatPtr: number,
    resetOffsetPtr: number,
    maxGenerators: number,
    outPreLoPtr: number,
    outPreHiPtr: number,
    outPostLoPtr: number,
    outPostHiPtr: number,
    outCzPtrPtr: number,
  ) => number;
}

function getHybridGuardWasmExports(): HybridGuardSliceWasmExports | null {
  try {
    return (getDefaultWasmExports() as HybridGuardSliceWasmExports | null) ?? null;
  } catch {
    return null;
  }
}

function getHybridGuardAllocator(
  wasm: HybridGuardSliceWasmExports,
): { alloc: (bytes: number) => number; free: (ptr: number) => void } | null {
  if (typeof wasm.atomicChunkAlloc === "function" && typeof wasm.atomicChunkFree === "function") {
    return { alloc: wasm.atomicChunkAlloc, free: wasm.atomicChunkFree };
  }
  if (typeof wasm.alloc === "function" && typeof wasm.free === "function") {
    return { alloc: wasm.alloc, free: wasm.free };
  }
  return null;
}

function readWasmCzHandle(wasm: HybridGuardSliceWasmExports, czPtr: number): ConstrainedZonotope | null {
  if (
    !czPtr ||
    typeof wasm.cz_dim !== "function" ||
    typeof wasm.cz_num_gens !== "function" ||
    typeof wasm.cz_num_eq !== "function" ||
    typeof wasm.cz_num_ineq !== "function" ||
    typeof wasm.cz_center_ptr !== "function" ||
    typeof wasm.cz_gens_ptr !== "function" ||
    typeof wasm.cz_a_ptr !== "function" ||
    typeof wasm.cz_b_ptr !== "function" ||
    typeof wasm.cz_c_ptr !== "function" ||
    typeof wasm.cz_d_ptr !== "function"
  ) {
    return null;
  }

  const n = wasm.cz_dim(czPtr);
  const p = wasm.cz_num_gens(czPtr);
  const me = wasm.cz_num_eq(czPtr);
  const mi = wasm.cz_num_ineq(czPtr);

  const buf = wasm.memory.buffer;
  const cPtr = wasm.cz_center_ptr(czPtr);
  const gPtr = wasm.cz_gens_ptr(czPtr);
  const aPtr = wasm.cz_a_ptr(czPtr);
  const bPtr = wasm.cz_b_ptr(czPtr);
  const cMatPtr = wasm.cz_c_ptr(czPtr);
  const dPtr = wasm.cz_d_ptr(czPtr);

  const center = n > 0 && cPtr ? Array.from(new Float64Array(buf, cPtr, n)) : new Array<number>(n).fill(0);
  const generators: number[][] = Array.from({ length: p }, () => new Array<number>(n).fill(0));
  if (n > 0 && p > 0 && gPtr) {
    const gv = new Float64Array(buf, gPtr, n * p);
    for (let j = 0; j < p; j++) {
      const col = generators[j]!;
      for (let i = 0; i < n; i++) {
        col[i] = gv[i * p + j]!;
      }
    }
  }

  const A: number[][] = [];
  if (me > 0) {
    const av = p > 0 && aPtr ? new Float64Array(buf, aPtr, me * p) : null;
    for (let r = 0; r < me; r++) {
      const row = new Array<number>(p).fill(0);
      if (av) {
        const off = r * p;
        for (let j = 0; j < p; j++) row[j] = av[off + j]!;
      }
      A.push(row);
    }
  }
  const b = me > 0 && bPtr ? Array.from(new Float64Array(buf, bPtr, me)) : new Array<number>(me).fill(0);

  const C: number[][] = [];
  if (mi > 0) {
    const cmv = p > 0 && cMatPtr ? new Float64Array(buf, cMatPtr, mi * p) : null;
    for (let r = 0; r < mi; r++) {
      const row = new Array<number>(p).fill(0);
      if (cmv) {
        const off = r * p;
        for (let j = 0; j < p; j++) row[j] = cmv[off + j]!;
      }
      C.push(row);
    }
  }
  const d = mi > 0 && dPtr ? Array.from(new Float64Array(buf, dPtr, mi)) : new Array<number>(mi).fill(0);

  return new ConstrainedZonotope(center, generators, A, b, C, d);
}

interface HybridGuardSliceResult {
  feasible: boolean;
  preIntervals: Interval[];
  postIntervals: Interval[];
  postCz: ConstrainedZonotope | null;
}

function sliceHybridGuardWasm(
  cz: ConstrainedZonotope,
  guards: ReadonlyArray<{ normal: number[]; threshold: number; operator?: "==" | "<=" | undefined }>,
  maxGenerators: number,
  linearReset?: { matrix: number[][]; offset?: number[] | undefined },
): HybridGuardSliceResult | null {
  const n = cz.dim;
  if (n <= 0) return null;

  const wasm = getHybridGuardWasmExports();
  const allocator =
    wasm && typeof wasm.flowpipe_hybrid_guard_slice === "function" ? getHybridGuardAllocator(wasm) : null;
  if (
    !wasm ||
    !allocator ||
    typeof wasm.flowpipe_hybrid_guard_slice !== "function" ||
    typeof wasm.cz_create !== "function" ||
    typeof wasm.cz_destroy !== "function"
  ) {
    return null;
  }

  const p = cz.numGenerators;
  const me = cz.A.length;
  const mi = cz.C.length;
  const numGuards = guards.length;
  const hasResetMat = Boolean(linearReset?.matrix && linearReset.matrix.length > 0);
  const outDim = hasResetMat ? linearReset!.matrix.length : n;
  const hasResetOffset = Boolean(linearReset?.offset && linearReset.offset.length >= outDim);

  let cPtr = 0;
  let gPtr = 0;
  let aPtr = 0;
  let bPtr = 0;
  let cMatPtr = 0;
  let dPtr = 0;
  let guardsHPtr = 0;
  let guardsGammaPtr = 0;
  let guardOpsPtr = 0;
  let resetMatPtr = 0;
  let resetOffsetPtr = 0;
  let outPreLoPtr = 0;
  let outPreHiPtr = 0;
  let outPostLoPtr = 0;
  let outPostHiPtr = 0;
  let outCzPtrPtr = 0;
  let czPtr = 0;
  let postCzPtr = 0;

  try {
    cPtr = allocator.alloc(n * 8);
    if (p > 0) gPtr = allocator.alloc(n * p * 8);
    if (me > 0 && p > 0) aPtr = allocator.alloc(me * p * 8);
    if (me > 0) bPtr = allocator.alloc(me * 8);
    if (mi > 0 && p > 0) cMatPtr = allocator.alloc(mi * p * 8);
    if (mi > 0) dPtr = allocator.alloc(mi * 8);

    if (numGuards > 0) {
      guardsHPtr = allocator.alloc(numGuards * n * 8);
      guardsGammaPtr = allocator.alloc(numGuards * 8);
      guardOpsPtr = allocator.alloc(numGuards);
    }
    if (hasResetMat) {
      resetMatPtr = allocator.alloc(outDim * n * 8);
    }
    if (hasResetOffset) {
      resetOffsetPtr = allocator.alloc(outDim * 8);
    }

    outPreLoPtr = allocator.alloc(n * 8);
    outPreHiPtr = allocator.alloc(n * 8);
    outPostLoPtr = allocator.alloc(outDim * 8);
    outPostHiPtr = allocator.alloc(outDim * 8);
    outCzPtrPtr = allocator.alloc(4);

    if (
      !cPtr ||
      !outPreLoPtr ||
      !outPreHiPtr ||
      !outPostLoPtr ||
      !outPostHiPtr ||
      !outCzPtrPtr ||
      (p > 0 && !gPtr) ||
      (me > 0 && p > 0 && !aPtr) ||
      (me > 0 && !bPtr) ||
      (mi > 0 && p > 0 && !cMatPtr) ||
      (mi > 0 && !dPtr) ||
      (numGuards > 0 && (!guardsHPtr || !guardsGammaPtr || !guardOpsPtr)) ||
      (hasResetMat && !resetMatPtr) ||
      (hasResetOffset && !resetOffsetPtr)
    ) {
      return null;
    }

    const buf = wasm.memory.buffer;
    const cView = new Float64Array(buf, cPtr, n);
    for (let i = 0; i < n; i++) cView[i] = cz.center[i] ?? 0;

    if (p > 0 && gPtr) {
      const gView = new Float64Array(buf, gPtr, n * p);
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < p; j++) {
          gView[i * p + j] = cz.generators[j]?.[i] ?? 0;
        }
      }
    }
    if (me > 0 && p > 0 && aPtr) {
      const aView = new Float64Array(buf, aPtr, me * p);
      for (let r = 0; r < me; r++) {
        const row = cz.A[r]!;
        const off = r * p;
        for (let j = 0; j < p; j++) aView[off + j] = row[j] ?? 0;
      }
    }
    if (me > 0 && bPtr) {
      const bView = new Float64Array(buf, bPtr, me);
      for (let r = 0; r < me; r++) bView[r] = cz.b[r] ?? 0;
    }
    if (mi > 0 && p > 0 && cMatPtr) {
      const cmView = new Float64Array(buf, cMatPtr, mi * p);
      for (let r = 0; r < mi; r++) {
        const row = cz.C[r]!;
        const off = r * p;
        for (let j = 0; j < p; j++) cmView[off + j] = row[j] ?? 0;
      }
    }
    if (mi > 0 && dPtr) {
      const dView = new Float64Array(buf, dPtr, mi);
      for (let r = 0; r < mi; r++) dView[r] = cz.d[r] ?? 0;
    }

    if (numGuards > 0) {
      const ghView = new Float64Array(buf, guardsHPtr, numGuards * n);
      const ggView = new Float64Array(buf, guardsGammaPtr, numGuards);
      const goView = new Uint8Array(buf, guardOpsPtr, numGuards);
      for (let k = 0; k < numGuards; k++) {
        const g = guards[k]!;
        const off = k * n;
        for (let i = 0; i < n; i++) ghView[off + i] = g.normal[i] ?? 0;
        ggView[k] = g.threshold;
        goView[k] = g.operator === "==" ? 1 : 0;
      }
    }

    if (hasResetMat && resetMatPtr && linearReset?.matrix) {
      const rmView = new Float64Array(buf, resetMatPtr, outDim * n);
      for (let i = 0; i < outDim; i++) {
        const row = linearReset.matrix[i]!;
        const off = i * n;
        for (let j = 0; j < n; j++) rmView[off + j] = row[j] ?? 0;
      }
    }
    if (hasResetOffset && resetOffsetPtr && linearReset?.offset) {
      const roView = new Float64Array(buf, resetOffsetPtr, outDim);
      for (let i = 0; i < outDim; i++) roView[i] = linearReset.offset[i] ?? 0;
    }

    czPtr = wasm.cz_create(n, p, me, mi, cPtr, gPtr, aPtr, bPtr, cMatPtr, dPtr);
    if (!czPtr) {
      return null;
    }

    const status = wasm.flowpipe_hybrid_guard_slice(
      czPtr,
      numGuards,
      guardsHPtr,
      guardsGammaPtr,
      guardOpsPtr,
      outDim,
      resetMatPtr,
      resetOffsetPtr,
      maxGenerators,
      outPreLoPtr,
      outPreHiPtr,
      outPostLoPtr,
      outPostHiPtr,
      outCzPtrPtr,
    );
    if (status < 0) {
      return null;
    }

    // Re-read views after WASM call (internal CZ operations may trigger memory.grow)
    const outBuf = wasm.memory.buffer;
    const outDv = new DataView(outBuf);
    postCzPtr = outDv.getUint32(outCzPtrPtr, true);

    if (status === 0) {
      return {
        feasible: false,
        preIntervals: [],
        postIntervals: [],
        postCz: null,
      };
    }

    const preLoView = new Float64Array(outBuf, outPreLoPtr, n);
    const preHiView = new Float64Array(outBuf, outPreHiPtr, n);
    const preIntervals: Interval[] = new Array(n);
    for (let i = 0; i < n; i++) {
      const lo = preLoView[i]!;
      const hi = preHiView[i]!;
      preIntervals[i] = new Interval(Math.min(lo, hi), Math.max(lo, hi));
    }

    const postLoView = new Float64Array(outBuf, outPostLoPtr, outDim);
    const postHiView = new Float64Array(outBuf, outPostHiPtr, outDim);
    const postIntervals: Interval[] = new Array(outDim);
    for (let i = 0; i < outDim; i++) {
      const lo = postLoView[i]!;
      const hi = postHiView[i]!;
      postIntervals[i] = new Interval(Math.min(lo, hi), Math.max(lo, hi));
    }

    const postCz = postCzPtr ? readWasmCzHandle(wasm, postCzPtr) : null;
    return {
      feasible: true,
      preIntervals,
      postIntervals,
      postCz,
    };
  } catch {
    return null;
  } finally {
    if (postCzPtr) wasm.cz_destroy(postCzPtr);
    if (czPtr) wasm.cz_destroy(czPtr);
    if (cPtr) allocator.free(cPtr);
    if (gPtr) allocator.free(gPtr);
    if (aPtr) allocator.free(aPtr);
    if (bPtr) allocator.free(bPtr);
    if (cMatPtr) allocator.free(cMatPtr);
    if (dPtr) allocator.free(dPtr);
    if (guardsHPtr) allocator.free(guardsHPtr);
    if (guardsGammaPtr) allocator.free(guardsGammaPtr);
    if (guardOpsPtr) allocator.free(guardOpsPtr);
    if (resetMatPtr) allocator.free(resetMatPtr);
    if (resetOffsetPtr) allocator.free(resetOffsetPtr);
    if (outPreLoPtr) allocator.free(outPreLoPtr);
    if (outPreHiPtr) allocator.free(outPreHiPtr);
    if (outPostLoPtr) allocator.free(outPostLoPtr);
    if (outPostHiPtr) allocator.free(outPostHiPtr);
    if (outCzPtrPtr) allocator.free(outCzPtrPtr);
  }
}

/**
 * Validated hybrid reachability engine integrating continuous Taylor models with discrete mode transitions.
 */
export class HybridFlowpipeSolver {
  /**
   * Computes guaranteed hybrid flowpipe reachability with guard crossings and state resets.
   */
  static solve(options: HybridFlowpipeProblemOptions): HybridFlowpipeResult {
    const {
      automaton,
      initialModeId,
      initialEnclosure,
      nominalInitial,
      tSpan,
      dt,
      order = 2,
      adaptive = true,
      tol = 1e-4,
      minDt = 1e-6,
      maxDt = 1.0,
      useQrPreconditioning = false,
      requirements = [],
      maxPicardIterations = 5,
      maxJumps = 16,
      enableSetBranching = false,
      maxBranches = 8,
    } = options;

    // Index modes by ID
    const modeMap = new Map<string, HybridMode>();
    if (Array.isArray(automaton.modes)) {
      for (const m of automaton.modes) modeMap.set(m.id, m);
    } else {
      for (const [k, v] of automaton.modes.entries()) modeMap.set(k, v);
    }

    // Index outgoing transitions by source mode ID
    const transitionsBySource = new Map<string, HybridTransition[]>();
    for (const t of automaton.transitions) {
      const list = transitionsBySource.get(t.sourceModeId) ?? [];
      list.push(t);
      transitionsBySource.set(t.sourceModeId, list);
    }

    const nStates = initialEnclosure.length;
    const [t0, tEnd] = tSpan;

    const segments: HybridFlowpipeModeSegment[] = [];
    const jumps: HybridJumpEvent[] = [];
    const violations: FlowpipeReachabilityResult["violations"] = [];

    let currentModeId = initialModeId;
    let currentEnclosure = initialEnclosure.map((inv) => new Interval(inv.lo, inv.hi));
    let currentNominal = [...nominalInitial];
    let currentTime = t0;
    let currentDt = dt;
    let currentOrder = order;
    const minOrder = options.minOrder ?? Math.max(1, order - 1);
    const maxOrder = options.maxOrder ?? Math.max(order, 6);
    const useConstrainedZonotopes = options.useConstrainedZonotopes ?? false;
    const maxConstrainedGenerators = options.maxConstrainedGenerators ?? 2 * nStates;
    let currentCZ: ConstrainedZonotope | null = useConstrainedZonotopes
      ? ConstrainedZonotope.fromZonotope(Zonotope.fromIntervals(initialEnclosure))
      : null;
    let totalSteps = 0;

    let currentSegmentSteps: FlowpipeStepResult[] = [];
    let currentSegmentStartTime = t0;

    // Record initial step
    currentSegmentSteps.push({
      stepIndex: 0,
      time: t0,
      tubes: currentEnclosure.map((inv) => new Interval(inv.lo, inv.hi)),
      nominal: [...currentNominal],
    });

    // Check initial requirements
    for (const req of requirements) {
      const tube = currentEnclosure[req.stateIndex]!;
      const check = HybridFlowpipeSolver.checkRequirement(tube, req);
      if (!check.holds) {
        violations.push({
          stepIndex: 0,
          time: t0,
          stateIndex: req.stateIndex,
          operator: req.operator,
          worstCaseValue: check.worstValue,
          limitValue: req.limitValue,
          reason: `Initial state in mode '${currentModeId}' violates requirement: ${check.worstValue} ${req.operator} ${req.limitValue}`,
        });
      }
    }

    const maxStepsGuard = 10000;
    let nonconvergent = false;
    let usedLinearCZ = false;
    let zenoDetected = false;
    let lastJumpTime = -Infinity;
    let rapidJumpStreak = 0;
    let branchBudgetExceeded = false;

    // Multi-branch worklist: preserves competing outgoing transitions, non-jumping trajectories
    // (when guardRange.hi > 0), and earliest crossing times (tLo instead of midpoint collapse).
    interface HybridBranch {
      modeId: string;
      time: number;
      enclosure: Interval[];
      nominal: number[];
      cz: ConstrainedZonotope | null;
      stepDt: number;
      segStartTime: number;
      segSteps: FlowpipeStepResult[];
    }
    const pendingBranches: HybridBranch[] = [];
    let branchesExplored = 1;
    const maxExploredBranches = Math.max(1, maxBranches * 4);

    const advanceOrPopBranch = (): boolean => {
      if (currentSegmentSteps.length > 0) {
        const modeObj = modeMap.get(currentModeId);
        segments.push({
          modeId: currentModeId,
          modeName: modeObj?.name,
          startTime: currentSegmentStartTime,
          endTime: currentTime,
          steps: currentSegmentSteps,
        });
      }
      const next = pendingBranches.shift();
      if (!next) return false;
      currentModeId = next.modeId;
      currentTime = next.time;
      currentEnclosure = next.enclosure;
      currentNominal = next.nominal;
      currentCZ = next.cz;
      currentDt = next.stepDt;
      currentSegmentStartTime = next.segStartTime;
      currentSegmentSteps = next.segSteps;
      return true;
    };

    while (totalSteps < maxStepsGuard) {
      if (currentTime >= tEnd - 1e-12) {
        if (!advanceOrPopBranch()) break;
        continue;
      }
      const mode = modeMap.get(currentModeId);
      if (!mode) {
        throw new Error(`HybridFlowpipeSolver: Mode '${currentModeId}' not found in automaton.`);
      }

      if (currentTime + currentDt > tEnd) {
        currentDt = tEnd - currentTime;
      }

      // 1. Optional Householder QR preconditioning
      let Q_matrix: Float64Array[] | null = null;
      if (useQrPreconditioning && nStates > 1) {
        const eps = 1e-5;
        const J: Float64Array[] = [];
        const tNomTM = TaylorModel.constant(currentTime, 1, [new Interval(0, 1)], 1);
        const yNomTMs = currentNominal.map((v) => TaylorModel.constant(v, 1, [new Interval(0, 1)], 1));
        const fNom = mode.dynamics(tNomTM, yNomTMs).map((tm) => tm.get([0]));

        for (let i = 0; i < nStates; i++) {
          const row = new Float64Array(nStates);
          for (let j = 0; j < nStates; j++) {
            const yPert = currentNominal.map((v, idx) =>
              TaylorModel.constant(idx === j ? v + eps : v, 1, [new Interval(0, 1)], 1),
            );
            const fPert = mode.dynamics(tNomTM, yPert)[i]!.get([0]);
            row[j] = (fPert - fNom[i]!) / eps;
          }
          J.push(row);
        }

        const Phi: Float64Array[] = [];
        for (let i = 0; i < nStates; i++) {
          const row = new Float64Array(nStates);
          for (let j = 0; j < nStates; j++) {
            row[j] = (i === j ? 1.0 : 0.0) + currentDt * J[i]![j]!;
          }
          Phi.push(row);
        }

        Q_matrix = computeRotationMatrix(Phi, nStates);
      }

      // 2. Domain for this step: v0 in [0, currentDt], v_j in [-halfWidth, halfWidth]
      const stepDomain: Interval[] = [new Interval(0, currentDt)];
      for (let j = 0; j < nStates; j++) {
        const halfWidth = 0.5 * currentEnclosure[j]!.width;
        stepDomain.push(new Interval(-halfWidth, halfWidth));
      }

      const timeTM = TaylorModel.variable(0, stepDomain, currentOrder, currentTime);
      const stateTMs: TaylorModel[] = [];
      for (let j = 0; j < nStates; j++) {
        const center = currentEnclosure[j]!.mid;
        stateTMs.push(TaylorModel.variable(j + 1, stepDomain, currentOrder, center));
      }

      // Validated Picard step (Schauder remainder check); halve the step when it cannot be validated.
      const validated = TaylorModelFlowpipeSolver.validatedPicardStep(
        mode.dynamics,
        timeTM,
        stateTMs,
        Math.max(maxPicardIterations, currentOrder + 1),
      );
      if (!validated) {
        if (currentDt > minDt * 1.01) {
          currentDt = Math.max(minDt, currentDt * 0.5);
          continue;
        }
        nonconvergent = true;
        break;
      }
      const picardTMs = validated;

      // Adaptive remainder check
      const maxRemWidth = Math.max(...picardTMs.map((tm) => tm.remainder.width));
      if (adaptive && maxRemWidth > tol) {
        if (currentDt <= minDt * 1.5 && currentOrder < maxOrder) {
          currentOrder++;
          continue;
        }
        if (currentDt > minDt * 1.01) {
          const shrink = Math.max(0.2, 0.8 * Math.pow(tol / Math.max(1e-15, maxRemWidth), 1 / (currentOrder + 1)));
          currentDt = Math.max(minDt, currentDt * shrink);
          continue;
        }
      }

      // 3. Check ALL outgoing discrete transitions (multi-branch, no greedy break)
      const outgoing = transitionsBySource.get(currentModeId) ?? [];
      const enabledTransitions: Array<{
        tr: HybridTransition;
        crossingTimeInterval: Interval;
        crossingDeltaInterval: Interval;
        mustJump: boolean;
      }> = [];

      for (const tr of outgoing) {
        const guardTM = tr.guard(picardTMs);
        const guardRange = guardTM.evaluateRange();

        let pointTriggered = false;
        if (tr.guardPoint) {
          const valNomStart = tr.guardPoint(currentNominal);
          const nominalEnd = picardTMs.map((tm) => tm.evaluateAt([currentDt, ...new Array(nStates).fill(0)]));
          const valNomEnd = tr.guardPoint(nominalEnd);
          if (valNomEnd <= 0 || (valNomStart > 0 && valNomEnd <= 0)) {
            pointTriggered = true;
          }
        }

        if (pointTriggered || (guardRange.lo <= 0 && guardRange.hi >= 0) || guardRange.hi <= 0) {
          const guardTMTimeDeriv = guardTM.differentiateVariable(0);
          const evalGuardAtDeltaT = (dtInv: Interval) => {
            const subDomain = [dtInv, ...stepDomain.slice(1)];
            const subTM = guardTM.withDomain(subDomain);
            const val = subTM.evaluateRange();
            const dSubTM = guardTMTimeDeriv.withDomain(subDomain);
            const deriv = dSubTM.evaluateRange();
            return {
              value: val,
              deriv: new Interval(deriv.lo - 1e-4, deriv.hi + 1e-4),
            };
          };

          const refinedLocalDt = IntervalNewtonRootFinder.refineRoot(
            evalGuardAtDeltaT,
            new Interval(0, currentDt),
            5,
            1e-5,
          );

          const endStepDomain = [new Interval(currentDt, currentDt), ...stepDomain.slice(1)];
          const endGuardRange = guardTM.withDomain(endStepDomain).evaluateRange();
          enabledTransitions.push({
            tr,
            crossingDeltaInterval: refinedLocalDt,
            crossingTimeInterval: new Interval(currentTime + refinedLocalDt.lo, currentTime + refinedLocalDt.hi),
            mustJump: guardRange.hi <= 0 || endGuardRange.hi <= 0,
          });
        }
      }

      // Queue any secondary/competing transitions as independent branches
      const primaryEnabled = enabledTransitions[0] ?? null;
      const triggeredTransition = primaryEnabled?.tr ?? null;
      const crossingTimeInterval = primaryEnabled?.crossingTimeInterval ?? null;
      const crossingDeltaInterval = primaryEnabled?.crossingDeltaInterval ?? null;
      const allTrajectoriesMustJump = enabledTransitions.some((e) => e.mustJump);

      if (enabledTransitions.length > 1) {
        for (let ti = 1; ti < enabledTransitions.length; ti++) {
          if (branchesExplored >= maxExploredBranches) {
            branchBudgetExceeded = true;
            break;
          }
          const alt = enabledTransitions[ti]!;
          const altDtLo = Math.max(0, alt.crossingDeltaInterval.lo);
          const altDtHi = Math.min(currentDt, alt.crossingDeltaInterval.hi);
          const altDomain = [new Interval(altDtLo, altDtHi), ...stepDomain.slice(1)];
          const altPre = picardTMs.map((tm) => tm.withDomain(altDomain).evaluateRange());
          const altPost = alt.tr.reset ? alt.tr.reset(altPre) : altPre.map((iv) => new Interval(iv.lo, iv.hi));
          const altNom = alt.tr.resetPoint
            ? alt.tr.resetPoint(altPre.map((iv) => iv.mid))
            : altPost.map((iv) => iv.mid);
          const altStartTime = currentTime + altDtLo;
          branchesExplored++;
          pendingBranches.push({
            modeId: alt.tr.targetModeId,
            time: altStartTime,
            enclosure: altPost,
            nominal: altNom,
            cz: useConstrainedZonotopes ? ConstrainedZonotope.fromZonotope(Zonotope.fromIntervals(altPost)) : null,
            stepDt: dt,
            segStartTime: altStartTime,
            segSteps: [
              {
                stepIndex: totalSteps,
                time: altStartTime,
                tubes: altPost.map((inv) => new Interval(inv.lo, inv.hi)),
                nominal: [...altNom],
              },
            ],
          });
        }
      }

      // Handle triggered discrete transition
      if (triggeredTransition && crossingTimeInterval) {
        if (jumps.length >= maxJumps) {
          zenoDetected = true;
          break;
        }
        totalSteps++;
        const crossingTime = crossingTimeInterval.mid;
        if (Math.abs(crossingTime - lastJumpTime) < 1e-7) {
          rapidJumpStreak++;
          if (rapidJumpStreak >= 5) {
            zenoDetected = true;
            break;
          }
        } else {
          rapidJumpStreak = 0;
        }
        lastJumpTime = crossingTime;

        const localDt = Math.max(0, Math.min(currentDt, crossingTime - currentTime));
        const dtCrossLo = crossingDeltaInterval ? Math.max(0, crossingDeltaInterval.lo) : localDt;
        const dtCrossHi = crossingDeltaInterval ? Math.min(currentDt, crossingDeltaInterval.hi) : localDt;

        // Evaluate pre-jump enclosure over the full validated crossing time interval
        const crossDomain = [new Interval(dtCrossLo, dtCrossHi), ...stepDomain.slice(1)];
        const preJumpEnclosure: Interval[] = [];
        for (let j = 0; j < nStates; j++) {
          const crossTM = picardTMs[j]!.withDomain(crossDomain);
          preJumpEnclosure.push(crossTM.evaluateRange());
        }

        const preJumpNominal = picardTMs.map((tm) => tm.evaluateAt([localDt, ...new Array(nStates).fill(0)]));

        // Check safety requirements on pre-jump enclosure
        for (const req of requirements) {
          const tube = preJumpEnclosure[req.stateIndex]!;
          const check = HybridFlowpipeSolver.checkRequirement(tube, req);
          if (!check.holds) {
            violations.push({
              stepIndex: totalSteps,
              time: crossingTime,
              stateIndex: req.stateIndex,
              operator: req.operator,
              worstCaseValue: check.worstValue,
              limitValue: req.limitValue,
              reason: `Pre-jump enclosure breach in mode '${currentModeId}' at t=${crossingTime.toFixed(3)}s: state[${req.stateIndex}] worst-case ${check.worstValue.toFixed(4)} violates ${req.operator} ${req.limitValue}`,
            });
          }
        }

        let wasmPostEnclosure: Interval[] | null = null;
        let wasmPostCz: ConstrainedZonotope | null = null;

        if (enableSetBranching) {
          const zCrossing = Zonotope.fromIntervals(preJumpEnclosure);
          const [z1, z2] = zCrossing.split();
          const clustered = Zonotope.enclose(z1, z2).reduce(maxBranches).toIntervals();
          preJumpEnclosure.splice(0, preJumpEnclosure.length, ...clustered);
        } else if (useConstrainedZonotopes && nStates > 1) {
          if (!currentCZ) {
            const baseZ = Zonotope.fromIntervals(preJumpEnclosure);
            currentCZ = ConstrainedZonotope.fromZonotope(baseZ);
          }

          const guards = triggeredTransition.linearGuard ? [triggeredTransition.linearGuard] : [];
          const linearReset = !triggeredTransition.reset ? triggeredTransition.linearReset : undefined;
          const wasmSlice = sliceHybridGuardWasm(currentCZ, guards, maxConstrainedGenerators, linearReset);

          if (wasmSlice) {
            if (wasmSlice.feasible) {
              for (let j = 0; j < nStates; j++) {
                const lo = Math.max(preJumpEnclosure[j]!.lo, wasmSlice.preIntervals[j]!.lo);
                const hi = Math.min(preJumpEnclosure[j]!.hi, wasmSlice.preIntervals[j]!.hi);
                if (lo <= hi) {
                  preJumpEnclosure[j] = new Interval(lo, hi);
                }
              }
              if (wasmSlice.postCz) {
                currentCZ = wasmSlice.postCz;
                wasmPostCz = wasmSlice.postCz;
              }
              if (linearReset) {
                wasmPostEnclosure = wasmSlice.postIntervals;
              }
            }
          } else {
            if (triggeredTransition.linearGuard) {
              const lg = triggeredTransition.linearGuard;
              if (lg.operator === "==") {
                currentCZ = currentCZ.intersectHyperplane(lg.normal, lg.threshold);
              } else {
                currentCZ = currentCZ.intersectHalfspace(lg.normal, lg.threshold);
              }
            }
            currentCZ = currentCZ.reduce(maxConstrainedGenerators);
            const reduced = currentCZ.toIntervals();
            for (let j = 0; j < nStates; j++) {
              const lo = Math.max(preJumpEnclosure[j]!.lo, reduced[j]!.lo);
              const hi = Math.min(preJumpEnclosure[j]!.hi, reduced[j]!.hi);
              if (lo <= hi) {
                preJumpEnclosure[j] = new Interval(lo, hi);
              }
            }
          }
        }

        // Record final step in current mode
        currentSegmentSteps.push({
          stepIndex: totalSteps,
          time: crossingTime,
          tubes: preJumpEnclosure,
          nominal: preJumpNominal,
        });

        // Close current mode segment
        segments.push({
          modeId: currentModeId,
          modeName: mode.name,
          startTime: currentSegmentStartTime,
          endTime: crossingTime,
          steps: currentSegmentSteps,
        });

        // Apply reset map
        let postJumpEnclosure = preJumpEnclosure.map((inv) => new Interval(inv.lo, inv.hi));
        if (triggeredTransition.reset) {
          postJumpEnclosure = triggeredTransition.reset(preJumpEnclosure);
        } else if (wasmPostEnclosure) {
          postJumpEnclosure = wasmPostEnclosure.map((inv) => new Interval(inv.lo, inv.hi));
        }

        let postJumpNominal = [...preJumpNominal];
        if (triggeredTransition.resetPoint) {
          postJumpNominal = triggeredTransition.resetPoint(preJumpNominal);
        } else if (triggeredTransition.reset) {
          postJumpNominal = postJumpEnclosure.map((inv) => inv.mid);
        } else if (triggeredTransition.linearReset) {
          const mat = triggeredTransition.linearReset.matrix;
          const off = triggeredTransition.linearReset.offset;
          postJumpNominal = mat.map((row, r) => {
            let sum = off?.[r] ?? 0;
            for (let c = 0; c < nStates; c++) sum += (row[c] ?? 0) * (preJumpNominal[c] ?? 0);
            return sum;
          });
        }

        // Check safety requirements on post-jump enclosure
        for (const req of requirements) {
          const tube = postJumpEnclosure[req.stateIndex]!;
          const check = HybridFlowpipeSolver.checkRequirement(tube, req);
          if (!check.holds) {
            violations.push({
              stepIndex: totalSteps,
              time: crossingTime,
              stateIndex: req.stateIndex,
              operator: req.operator,
              worstCaseValue: check.worstValue,
              limitValue: req.limitValue,
              reason: `Post-jump enclosure breach transitioning to mode '${triggeredTransition.targetModeId}' at t=${crossingTime.toFixed(3)}s: state[${req.stateIndex}] worst-case ${check.worstValue.toFixed(4)} violates ${req.operator} ${req.limitValue}`,
            });
          }
        }

        // Record jump event
        jumps.push({
          transitionId: triggeredTransition.id,
          sourceModeId: currentModeId,
          targetModeId: triggeredTransition.targetModeId,
          time: crossingTime,
          timeEnclosure: crossingTimeInterval,
          preJumpEnclosure,
          postJumpEnclosure,
          preJumpNominal,
          postJumpNominal,
        });

        // If some trajectories in the enclosure did NOT cross the guard (guardRange.hi > 0),
        // queue the non-jumping continuation in `currentModeId` so staying trajectories are also verified.
        if (!allTrajectoriesMustJump && currentTime + currentDt < tEnd - 1e-12) {
          if (branchesExplored < maxExploredBranches) {
            const stayDomain = [new Interval(currentDt, currentDt), ...stepDomain.slice(1)];
            const stayEnclosure = picardTMs.map((tm) => tm.withDomain(stayDomain).evaluateRange());
            const stayNominal = picardTMs.map((tm) => tm.evaluateAt([currentDt, ...new Array(nStates).fill(0)]));
            const stayTime = currentTime + currentDt;
            branchesExplored++;
            pendingBranches.push({
              modeId: currentModeId,
              time: stayTime,
              enclosure: stayEnclosure,
              nominal: stayNominal,
              cz: useConstrainedZonotopes
                ? ConstrainedZonotope.fromZonotope(Zonotope.fromIntervals(stayEnclosure))
                : null,
              stepDt: currentDt,
              segStartTime: stayTime,
              segSteps: [
                {
                  stepIndex: totalSteps,
                  time: stayTime,
                  tubes: stayEnclosure.map((inv) => new Interval(inv.lo, inv.hi)),
                  nominal: [...stayNominal],
                },
              ],
            });
          } else {
            branchBudgetExceeded = true;
          }
        }

        // Preserve earliest possible crossing time (tLo) so early-jumping trajectories
        // are verified all the way to tEnd (never collapse to midpoint).
        const nextBranchTime = Math.min(crossingTimeInterval.lo, crossingTime);

        // Switch to target mode
        currentModeId = triggeredTransition.targetModeId;
        currentEnclosure = postJumpEnclosure;
        if (useConstrainedZonotopes) {
          currentCZ = wasmPostCz ?? ConstrainedZonotope.fromZonotope(Zonotope.fromIntervals(postJumpEnclosure));
        }
        currentNominal = postJumpNominal;
        currentTime = nextBranchTime;

        // Initialize new mode segment
        currentSegmentStartTime = nextBranchTime;
        currentSegmentSteps = [
          {
            stepIndex: totalSteps,
            time: nextBranchTime,
            tubes: currentEnclosure.map((inv) => new Interval(inv.lo, inv.hi)),
            nominal: [...currentNominal],
          },
        ];

        // Reset step size for new mode
        currentDt = dt;
        continue;
      }

      // 4. Standard continuous step accepted without discrete transition
      totalSteps++;
      currentTime += currentDt;

      let nextTubes: Interval[] = [];
      for (let j = 0; j < nStates; j++) {
        nextTubes.push(picardTMs[j]!.evaluateRange());
      }

      const nominalPoint = [currentDt, ...new Array(nStates).fill(0)];
      const nextNominal: number[] = [];
      for (let j = 0; j < nStates; j++) {
        nextNominal.push(picardTMs[j]!.evaluateAt(nominalPoint));
      }

      if (Q_matrix) {
        const halfWidths = nextTubes.map((t) => 0.5 * t.width);
        const rotatedTubes = encloseRotatedBox(nextNominal, Q_matrix, halfWidths);
        const tightenedTubes: Interval[] = [];
        for (let j = 0; j < nStates; j++) {
          const direct = nextTubes[j]!;
          const rot = rotatedTubes[j]!;
          tightenedTubes.push(new Interval(Math.min(direct.lo, rot.lo), Math.max(direct.hi, rot.hi)));
        }
        nextTubes = tightenedTubes;
      }

      currentSegmentSteps.push({
        stepIndex: totalSteps,
        time: currentTime,
        tubes: nextTubes,
        nominal: nextNominal,
      });

      // Check requirements
      for (const req of requirements) {
        const tube = nextTubes[req.stateIndex]!;
        const check = HybridFlowpipeSolver.checkRequirement(tube, req);
        if (!check.holds) {
          violations.push({
            stepIndex: totalSteps,
            time: currentTime,
            stateIndex: req.stateIndex,
            operator: req.operator,
            worstCaseValue: check.worstValue,
            limitValue: req.limitValue,
            reason: `Hybrid flowpipe breach in mode '${currentModeId}' at t=${currentTime.toFixed(3)}s: state[${req.stateIndex}] worst-case ${check.worstValue.toFixed(4)} violates ${req.operator} ${req.limitValue}`,
          });
        }
      }

      // Enclosure at end of step
      if (mode.linearDynamics && useConstrainedZonotopes) {
        usedLinearCZ = true;
        if (!currentCZ) {
          currentCZ = ConstrainedZonotope.fromZonotope(Zonotope.fromIntervals(currentEnclosure));
        }
        const { expM } = computeMatrixExponential(mode.linearDynamics.A, currentDt);
        currentCZ = currentCZ.linearMap(expM);
        if (currentCZ.numGenerators > maxConstrainedGenerators) {
          currentCZ = currentCZ.reduce(maxConstrainedGenerators);
        }
        const czIntervals = currentCZ.toIntervals();
        currentEnclosure = czIntervals.map((inv) => new Interval(inv.lo, inv.hi));
      } else {
        const endDomain = [new Interval(currentDt, currentDt), ...stepDomain.slice(1)];
        currentEnclosure = [];
        for (let j = 0; j < nStates; j++) {
          const endTM = picardTMs[j]!.withDomain(endDomain);
          currentEnclosure.push(endTM.evaluateRange());
        }
        if (useConstrainedZonotopes) {
          currentCZ = ConstrainedZonotope.fromZonotope(Zonotope.fromIntervals(currentEnclosure));
        }
      }
      currentNominal = nextNominal;

      // Adapt step size & order
      if (adaptive) {
        if (maxRemWidth < tol * 1e-4 && currentOrder > minOrder && currentDt >= maxDt * 0.7) {
          currentOrder--;
        }
        const growth = Math.min(2.0, 0.9 * Math.pow(tol / Math.max(1e-15, maxRemWidth), 1 / (currentOrder + 1)));
        currentDt = Math.min(maxDt, Math.max(minDt, currentDt * growth));
      }
    }

    // Close final segment
    if (currentSegmentSteps.length > 0) {
      const mode = modeMap.get(currentModeId);
      segments.push({
        modeId: currentModeId,
        modeName: mode?.name,
        startTime: currentSegmentStartTime,
        endTime: currentTime,
        steps: currentSegmentSteps,
      });
    }

    const coveredHorizon = currentTime >= tEnd - 1e-12;
    let verdict: VerificationVerdict;
    if (nonconvergent) {
      verdict = { kind: "unknown", reason: "nonconvergent", detail: `Picard validation failed at t=${currentTime}.` };
    } else if (zenoDetected || branchBudgetExceeded) {
      verdict = {
        kind: "unknown",
        reason: "budget",
        detail: zenoDetected
          ? `Suspected Zeno execution or exceeded maximum discrete jump limit (${maxJumps}) at t=${currentTime}.`
          : `Hybrid branch budget (${maxExploredBranches}) exceeded while exploring competing/non-jumping trajectories.`,
      };
    } else if (!coveredHorizon) {
      verdict = { kind: "unknown", reason: "budget", detail: `Step budget exhausted at t=${currentTime}.` };
    } else if (violations.length > 0) {
      verdict = {
        kind: "unknown",
        reason: "inconclusive-enclosure",
        detail: `${violations.length} enclosure breach(es); no concrete witness.`,
      };
    } else if (usedLinearCZ) {
      verdict = {
        kind: "unknown",
        reason: "not-rigorous",
        rigor: "heuristic",
        detail: "Matrix-exponential steps with Constrained Zonotopes are not yet enclosure-validated.",
      };
    } else if (enableSetBranching) {
      verdict = {
        kind: "unknown",
        reason: "not-rigorous",
        rigor: "heuristic",
        detail: "Clustered set branching is heuristic.",
      };
    } else if (jumps.length > 0) {
      // Strict rigor contract: single-path guard crossing and midpoint crossing-time collapse
      // do not explore non-jumping or competing trajectories, so jumped runs are heuristic only.
      verdict = {
        kind: "unknown",
        reason: "not-rigorous",
        rigor: "heuristic",
        detail: `Hybrid run took ${jumps.length} discrete jump(s) using single-path guard crossing; non-jumping/competing branches are not exhaustively verified.`,
      };
    } else {
      verdict = {
        kind: "proven",
        rigor: "float-sound",
        detail: "No mode switch; validated continuous flowpipe.",
      };
    }
    const isCertifiedSafe = verdict.kind === "proven";
    const summary = isCertifiedSafe
      ? `Hybrid reachability proven across ${segments.length} mode segment(s) over ${totalSteps} steps (${jumps.length} validated discrete jump(s)).`
      : `Hybrid verification not proven (${verdict.kind === "unknown" ? verdict.reason : verdict.kind}); ${violations.length} enclosure breach(es), ${jumps.length} jump(s) over ${totalSteps} steps.`;

    return {
      isCertifiedSafe,
      verdict,
      segments,
      jumps,
      violations,
      totalSteps,
      summary,
    };
  }

  private static checkRequirement(tube: Interval, req: FlowpipeRequirement): { holds: boolean; worstValue: number } {
    if (req.operator === "<=" || req.operator === "<") {
      const worst = tube.hi;
      return { holds: req.operator === "<=" ? worst <= req.limitValue : worst < req.limitValue, worstValue: worst };
    }
    if (req.operator === ">=" || req.operator === ">") {
      const worst = tube.lo;
      return { holds: req.operator === ">=" ? worst >= req.limitValue : worst > req.limitValue, worstValue: worst };
    }
    return { holds: true, worstValue: tube.mid };
  }
}

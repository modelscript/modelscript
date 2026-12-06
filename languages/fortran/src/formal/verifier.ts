// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Formal Verification Engine for Fortran Subroutines & Numerical Kernels.
 *
 * Combines:
 *   1. Abstract Interpretation over Control Flow Graphs (`GenericCFG` + `FixpointSolver` +
 *      `ReducedProductState` coupling `NumericalInterval` and `OctagonDBM`) for division-by-zero,
 *      math domain (`sqrt`, `log`, `asin`, `acos`), and `STORF`/`STORI` array bounds verification.
 *   2. DAE Arena Lowering + Block Lower Triangular (`performBltTransformationArena`) +
 *      `DaeBltReachabilityEngine` for continuous state derivative (`SD(i)`) and algebraic
 *      equation reachability.
 */

import {
  AiCegarRefiner,
  ArraySegmentState,
  CFGEdgeKind,
  computeSourceFingerprint,
  CongruenceValue,
  DaeBltReachabilityEngine,
  FixpointSolver,
  FloatErrorDomain,
  FloatErrorEnv,
  FloatErrorValue,
  FunctionSummaryRegistry,
  GenericCFG,
  getSharedVerificationProofCache,
  MemoryStoreState,
  parseUnitDimension,
  ptrTo,
  ReducedProductDomain,
  ReducedProductState,
  verifyDimensionalConsistency,
  type AiCegarAlarmOutcome,
  type AiCfgAlarmSpec,
  type CFGEdge,
  type CFGInstruction,
  type ExternalRoutineContract,
  type FloatPrecision,
  type RelationalFunctionSummary,
  type RTECheckResult,
} from "@modelscript/formal";
import {
  DAEBuilder,
  NumericalInterval,
  performBltTransformationArena,
  type ExprNode,
  type NonlinearConstraint,
} from "@modelscript/runtime";
import {
  extractFortranSignature,
  parseFortranModule,
  parseFortranScript,
  type FortranExpr,
  type FortranModuleAst,
  type FortranRoutineSignature,
  type FortranStmt,
  type FortranSubscript,
  type FortranUnitAst,
} from "../ast.js";
import { lowerFortranToDae } from "../dae/lowering.js";
import { preprocessFortranSegment } from "../preprocessor.js";
import { verifyFortranArraysAndAliasing, type FortranArrayAliasingReport } from "./array-aliasing-verifier.js";
import {
  verifyFortranUdmSafety,
  type PscadStorageCapacities,
  type PsseStorageCapacities,
  type UdmFramework,
  type UdmSafetyReport,
} from "./udm-safety-verifier.js";

const productDomain = new ReducedProductDomain(32);

export interface FortranVerificationOptions {
  /** Custom interval bounds for input variables/ports */
  inputBounds?: Record<string, [number, number]> | undefined;
  /** Allocated STORF size (defaults to preprocessed #STORAGE REAL or 16) */
  numRealStates?: number | undefined;
  /** Allocated STORI size (defaults to preprocessed #STORAGE INTEGER or 16) */
  numIntStates?: number | undefined;
  /** Optional interprocedural function/subroutine summary registry for cross-file callees */
  summaries?: FunctionSummaryRegistry | undefined;
  /** Optional cross-file Fortran AST units keyed by uppercase routine name */
  externalUnits?: Map<string, FortranUnitAst> | undefined;
  /** Optional cross-file subroutine output-argument intervals (routineUpper -> argIndex -> interval) */
  subroutineOutputIntervals?: Map<string, Map<number, NumericalInterval>> | undefined;
  /** Optional extra module constants inherited from enclosing MODULE */
  moduleConstants?: Record<string, number> | undefined;
  /** Optional observer invoked at routine call sites with evaluated argument intervals */
  onCallSite?: ((calleeUpper: string, argIntervals: NumericalInterval[]) => void) | undefined;
  /** Enable AiCegarRefiner loop-bound refinement when potential_bug checks remain (default: true) */
  enableCegarRefinement?: boolean | undefined;
  /** Enable multi-D arbitrary-lower-bound / strided slice / COMMON-EQUIVALENCE verifier (default: true) */
  enableArrayAliasing?: boolean | undefined;
  /** Enable PSS/E & PSCAD UDM safety, re-entrancy, and REAL*4/REAL*8 audit (default: true) */
  enableUdmSafety?: boolean | undefined;
  /** Override UDM framework classification (`"auto"` detects from source) */
  udmKind?: "auto" | UdmFramework | undefined;
  /** Optional PSS/E storage array budgets (`CON`, `STATE`, `VAR`, `ICON`) */
  psseCapacities?: PsseStorageCapacities | undefined;
  /** Optional PSCAD storage array budgets (`STORF`, `STORI`, `NEXC`, `NCON`) */
  pscadCapacities?: PscadStorageCapacities | undefined;
  /** Relative error threshold for flagging potential floating-point cancellation */
  precisionLossRelThreshold?: number | undefined;
  /** Enable shared VerificationProofCache memoization on unchanged source buffers (default: true) */
  useProofCache?: boolean | undefined;
}

export interface FortranFloatErrorFinding {
  readonly code: "F_VERIFY_NAN_INF" | "F_VERIFY_FLOAT_PRECISION";
  readonly line: number;
  readonly variable: string;
  readonly verdict: "definite_bug" | "potential_bug";
  readonly maxAbsError: number;
  readonly maxRelError: number;
  readonly canBeNaN: boolean;
  readonly canBeInf: boolean;
  readonly message: string;
}

export interface FortranUnitMismatchFinding {
  readonly code: "F_VERIFY_UNIT_MISMATCH";
  readonly line: number;
  readonly target: string;
  readonly expected?: string | undefined;
  readonly actual?: string | undefined;
  readonly message: string;
}

export interface FortranVerificationReport {
  routineName: string;
  isCertifiedSafe: boolean;
  provenSafeCount: number;
  definiteBugCount: number;
  potentialBugCount: number;
  deadCodeBlockCount: number;
  checks: RTECheckResult[];
  variableIntervals: Record<string, { low: number; high: number }>;
  arraySummaries?:
    | Record<string, { dimensions: { low: number; high: number }[]; elementInterval: { low: number; high: number } }>
    | undefined;
  daeReachability?:
    | {
        equationCount: number;
        stateCount: number;
        isFullyCertified: boolean;
        algebraicLoopsCount: number;
        singularLoopsCount: number;
      }
    | undefined;
  arrayAliasing?: FortranArrayAliasingReport | undefined;
  udmSafety?: UdmSafetyReport | undefined;
  floatErrorFindings?: readonly FortranFloatErrorFinding[] | undefined;
  unitFindings?: readonly FortranUnitMismatchFinding[] | undefined;
  cegarRefinement?:
    | {
        dischargedCount: number;
        witnessedCount: number;
        secondAiPassTriggered: boolean;
        extractedThresholds: number[];
        outcomes?: readonly AiCegarAlarmOutcome[] | undefined;
      }
    | undefined;
  routineContract?: ExternalRoutineContract | undefined;
  relationalSummary?: RelationalFunctionSummary | undefined;
  /** True when the result was served from VerificationProofCache without recomputing */
  cacheHit?: boolean | undefined;
  formattedSummary: string;
}

function defaultInputInterval(name: string): NumericalInterval {
  const lower = name.toLowerCase();
  if (lower === "p_c" || lower.includes("press")) {
    return new NumericalInterval(1.0e5, 1.0e7);
  }
  if (lower === "a_t" || lower.includes("area")) {
    return new NumericalInterval(0.01, 1.0);
  }
  if (lower === "c_f" || lower.includes("coeff") || lower.includes("gain")) {
    return new NumericalInterval(1.0, 2.5);
  }
  return new NumericalInterval(1.0, 100.0);
}

function getStateInterval(state: ReducedProductState, name: string): NumericalInterval | undefined {
  const exact = state.intervals.get(name);
  if (!exact.isTop()) return exact;
  const lower = state.intervals.get(name.toLowerCase());
  if (!lower.isTop()) return lower;
  const upper = state.intervals.get(name.toUpperCase());
  if (!upper.isTop()) return upper;
  return undefined;
}

function setStateInterval(state: ReducedProductState, name: string, iv: NumericalInterval): ReducedProductState {
  const safeIv = iv.isBottom() ? NumericalInterval.TOP : iv;
  const nextIntervals = state.intervals.set(name, safeIv);
  return new ReducedProductState(
    nextIntervals,
    state.octagon.clone(),
    new Map(state.varIndices),
    new Map(state.arraySegments),
    state.isBottomState,
    state.tvpi.clone(),
    state.memory.clone(),
    state.knownBits.clone(),
    state.typestate.clone(),
    state.floatErrors.clone(),
    state.congruence.clone(),
  );
}

function setArraySegment(state: ReducedProductState, name: string, seg: ArraySegmentState): ReducedProductState {
  const nextSegments = new Map(state.arraySegments);
  nextSegments.set(name.toUpperCase(), seg);
  return new ReducedProductState(
    state.intervals,
    state.octagon.clone(),
    new Map(state.varIndices),
    nextSegments,
    state.isBottomState,
    state.tvpi.clone(),
    state.memory.clone(),
    state.knownBits.clone(),
    state.typestate.clone(),
    state.floatErrors.clone(),
    state.congruence.clone(),
  );
}

function seedArraysFromSignature(state: ReducedProductState, sig: FortranRoutineSignature): ReducedProductState {
  let next = state;
  if (!sig.arrays) return next;
  for (const [key, spec] of Object.entries(sig.arrays)) {
    const arrUpper = key.toUpperCase();
    if (spec.allocatable) {
      // Unallocated until ALLOCATE(...)
      const unallocDim = NumericalInterval.const(0);
      next = setArraySegment(
        next,
        arrUpper,
        new ArraySegmentState(
          unallocDim,
          NumericalInterval.BOTTOM,
          NumericalInterval.BOTTOM,
          NumericalInterval.BOTTOM,
          NumericalInterval.BOTTOM,
          spec.dims.map(() => unallocDim),
        ),
      );
    } else {
      const dimIvs = spec.dims.map((d) => {
        const len = Math.max(0, d.upper - d.lower + 1);
        return NumericalInterval.const(len);
      });
      const totalLen = dimIvs.reduce((acc, d) => acc * Math.max(1, d.high), 1);
      next = setArraySegment(
        next,
        arrUpper,
        new ArraySegmentState(
          NumericalInterval.const(totalLen),
          NumericalInterval.TOP,
          NumericalInterval.TOP,
          NumericalInterval.TOP,
          NumericalInterval.TOP,
          dimIvs,
        ),
      );
    }
  }
  return next;
}

interface VerificationContext {
  numRealStates: number;
  numIntStates: number;
  moduleAst?: FortranModuleAst | undefined;
  externalUnits?: Map<string, FortranUnitAst> | undefined;
  summaries?: FunctionSummaryRegistry | undefined;
  subroutineOutputIntervals?: Map<string, Map<number, NumericalInterval>> | undefined;
  onCallSite?: ((calleeUpper: string, argIntervals: NumericalInterval[]) => void) | undefined;
  arrayBounds?: Map<string, { lower: number; upper: number }[]> | undefined;
  callStack: Set<string>;
}

function extractAffineSubExpr(
  expr: FortranExpr,
): { varName: string; coeff: number; offset: number } | { constVal: number } | null {
  switch (expr.kind) {
    case "number":
      return Number.isInteger(expr.value) ? { constVal: Math.trunc(expr.value) } : null;
    case "var":
      return { varName: expr.name.toUpperCase(), coeff: 1, offset: 0 };
    case "unary": {
      const inner = extractAffineSubExpr(expr.expr);
      if (!inner) return null;
      if ("constVal" in inner) return { constVal: expr.op === "-" ? -inner.constVal : inner.constVal };
      return expr.op === "-" ? { varName: inner.varName, coeff: -inner.coeff, offset: -inner.offset } : inner;
    }
    case "binary": {
      const l = extractAffineSubExpr(expr.left);
      const r = extractAffineSubExpr(expr.right);
      if (!l || !r) return null;
      if ("constVal" in l && "constVal" in r) {
        if (expr.op === "+") return { constVal: l.constVal + r.constVal };
        if (expr.op === "-") return { constVal: l.constVal - r.constVal };
        if (expr.op === "*") return { constVal: l.constVal * r.constVal };
        return null;
      }
      if (!("constVal" in l) && "constVal" in r) {
        if (expr.op === "+") return { varName: l.varName, coeff: l.coeff, offset: l.offset + r.constVal };
        if (expr.op === "-") return { varName: l.varName, coeff: l.coeff, offset: l.offset - r.constVal };
        if (expr.op === "*") return { varName: l.varName, coeff: l.coeff * r.constVal, offset: l.offset * r.constVal };
        return null;
      }
      if ("constVal" in l && !("constVal" in r)) {
        if (expr.op === "+") return { varName: r.varName, coeff: r.coeff, offset: r.offset + l.constVal };
        if (expr.op === "-") return { varName: r.varName, coeff: -r.coeff, offset: l.constVal - r.offset };
        if (expr.op === "*") return { varName: r.varName, coeff: r.coeff * l.constVal, offset: r.offset * l.constVal };
        return null;
      }
      return null;
    }
    default:
      return null;
  }
}

function relationalProvesLeq(
  state: ReducedProductState,
  lhsVar: string,
  lhsOffset: number,
  rhsVar: string,
  rhsOffset: number,
): boolean {
  const lUp = lhsVar.toUpperCase();
  const rUp = rhsVar.toUpperCase();
  if (lUp === rUp) return lhsOffset <= rhsOffset;
  const lIdx = state.varIndices.get(lUp);
  const rIdx = state.varIndices.get(rUp);
  if (lIdx !== undefined && rIdx !== undefined) {
    if (state.octagon.checkDiff(lIdx, rIdx, rhsOffset - lhsOffset)) {
      return true;
    }
  }
  const { poly, swapped } = state.tvpi.getPolygon(lUp, rUp);
  if (!poly.isBottomState && poly.constraints.length > 0) {
    const dirA = swapped ? -1 : 1;
    const dirB = swapped ? 1 : -1;
    const maxDiff = poly.support(dirA, dirB);
    if (Number.isFinite(maxDiff) && maxDiff <= rhsOffset - lhsOffset + 1e-7) {
      return true;
    }
  }
  return false;
}

function verifyArraySubscripts(
  arrName: string,
  subscripts: FortranSubscript[],
  state: ReducedProductState,
  inst: CFGInstruction,
  collector: (check: RTECheckResult) => void,
  ctx: VerificationContext,
  accessMode: "read" | "write",
): ArraySegmentState | undefined {
  const arrUpper = arrName.toUpperCase();
  const seg = state.arraySegments.get(arrUpper);

  // Evaluate all subscript expressions first (so any inner math/div errors are checked)
  const subIntervals: {
    lowIv?: NumericalInterval | undefined;
    highIv?: NumericalInterval | undefined;
    isFullRange?: boolean | undefined;
    isEmptySlice?: boolean | undefined;
    rawExpr?: FortranExpr | undefined;
  }[] = [];
  for (const sub of subscripts) {
    if (sub.kind === "index") {
      const iv = evalAbstractExpr(sub.expr, state, inst, collector, ctx);
      subIntervals.push({ lowIv: iv, highIv: iv, rawExpr: sub.expr });
    } else {
      let lowIv = sub.start ? evalAbstractExpr(sub.start, state, inst, collector, ctx) : undefined;
      let highIv = sub.end ? evalAbstractExpr(sub.end, state, inst, collector, ctx) : undefined;
      const strideIv = sub.stride ? evalAbstractExpr(sub.stride, state, inst, collector, ctx) : undefined;
      if (strideIv && strideIv.isConstant() && strideIv.low === 0) {
        collector({
          instId: inst.id,
          category: "array_out_of_bounds",
          verdict: "definite_bug",
          description: `Array '${arrName}' slice has invalid zero stride (0).`,
          astNodeId: inst.astNodeId,
        });
      }
      if (
        lowIv &&
        highIv &&
        strideIv &&
        strideIv.isConstant() &&
        strideIv.low !== 0 &&
        Number.isInteger(strideIv.low)
      ) {
        const stride = Math.trunc(strideIv.low);
        if ((stride > 0 && highIv.high < lowIv.low) || (stride < 0 && lowIv.low > highIv.high)) {
          subIntervals.push({ isEmptySlice: true });
          continue;
        }
        const rawLo = stride > 0 ? lowIv.low : highIv.low;
        const rawHi = stride > 0 ? highIv.high : lowIv.high;
        if (lowIv.isConstant() && Number.isInteger(lowIv.low)) {
          const cong = CongruenceValue.from(Math.abs(stride), Math.trunc(lowIv.low));
          const tightened = cong.tightenInterval(rawLo, rawHi);
          if (!tightened.isBottom()) {
            lowIv = NumericalInterval.const(tightened.low);
            highIv = NumericalInterval.const(tightened.high);
          }
        }
      }
      subIntervals.push({ lowIv, highIv, isFullRange: !sub.start && !sub.end });
    }
  }

  if (!seg) return undefined;

  if (seg.length.high === 0) {
    collector({
      instId: inst.id,
      category: "array_out_of_bounds",
      verdict: "definite_bug",
      description: `Definite bounds error: ${accessMode} access to unallocated ALLOCATABLE array '${arrName}'.`,
      astNodeId: inst.astNodeId,
    });
    return seg;
  }

  for (let d = 0; d < subIntervals.length; d++) {
    const sub = subIntervals[d]!;
    if (sub.isEmptySlice) {
      collector({
        instId: inst.id,
        category: "array_out_of_bounds",
        verdict: "proven_safe",
        description: `Array '${arrName}' dimension ${d + 1} empty strided slice (0 trips) proven safe.`,
        astNodeId: inst.astNodeId,
      });
      continue;
    }
    if (sub.isFullRange) {
      collector({
        instId: inst.id,
        category: "array_out_of_bounds",
        verdict: "proven_safe",
        description: `Array '${arrName}' dimension ${d + 1} full slice (:) proven within [1, ${seg.dimensions?.[d]?.high ?? seg.length.high}].`,
        astNodeId: inst.astNodeId,
      });
      continue;
    }
    const combinedIv =
      sub.lowIv && sub.highIv
        ? new NumericalInterval(sub.lowIv.low, sub.highIv.high)
        : (sub.lowIv ?? sub.highIv ?? NumericalInterval.const(1));
    const lowerBound = ctx.arrayBounds?.get(arrUpper)?.[d]?.lower ?? 1;
    const shiftedIv =
      lowerBound !== 1
        ? new NumericalInterval(combinedIv.low + (1 - lowerBound), combinedIv.high + (1 - lowerBound))
        : combinedIv;
    const check = seg.checkInBounds(shiftedIv, d);
    const upperBound = lowerBound + check.validRange.high - 1;

    let finalInBounds = check.inBounds;
    let relationalReason = "";
    const loSym = `__ALLOC_${arrUpper}_LO_${d}`;
    const hiSym = `__ALLOC_${arrUpper}_HI_${d}`;
    if (sub.rawExpr && (state.varIndices.has(hiSym) || state.varIndices.has(loSym))) {
      const aff = extractAffineSubExpr(sub.rawExpr);
      if (aff && !("constVal" in aff) && aff.coeff === 1) {
        const lowerOk =
          combinedIv.low >= lowerBound ||
          (state.varIndices.has(loSym) && relationalProvesLeq(state, loSym, 0, aff.varName, aff.offset));
        const upperOk = state.varIndices.has(hiSym) && relationalProvesLeq(state, aff.varName, aff.offset, hiSym, 0);
        if (lowerOk && upperOk) {
          finalInBounds = "safe";
          relationalReason = " [OctagonDBM/ArraySegmentState proved relational bounds]";
        } else if (
          aff.offset > 0 &&
          state.varIndices.has(hiSym) &&
          relationalProvesLeq(state, aff.varName, 0, hiSym, 0)
        ) {
          // e.g. DO i = 1, n with a(i + 1) reaches n + 1 > n when n >= 1
          const hiIv = state.intervals.get(hiSym);
          if (!hiIv.isBottom() && hiIv.low >= 1 && combinedIv.low >= 1) {
            finalInBounds = "out_of_bounds";
            relationalReason = ` [OctagonDBM detected upper bound overrun +${aff.offset} past symbolic extent]`;
          }
        }
      }
    }

    if (finalInBounds === "out_of_bounds") {
      collector({
        instId: inst.id,
        category: "array_out_of_bounds",
        verdict: "definite_bug",
        description: `Array '${arrName}' dimension ${d + 1} ${accessMode} index [${combinedIv.low}, ${combinedIv.high}] is out of bounds [${lowerBound}, ${upperBound}].${relationalReason}`,
        astNodeId: inst.astNodeId,
      });
    } else if (finalInBounds === "potential_out_of_bounds") {
      collector({
        instId: inst.id,
        category: "array_out_of_bounds",
        verdict: "potential_bug",
        description: `Array '${arrName}' dimension ${d + 1} ${accessMode} index [${combinedIv.low}, ${combinedIv.high}] may exceed bounds [${lowerBound}, ${upperBound}].`,
        astNodeId: inst.astNodeId,
      });
    } else {
      collector({
        instId: inst.id,
        category: "array_out_of_bounds",
        verdict: "proven_safe",
        description: `Array '${arrName}' dimension ${d + 1} ${accessMode} index [${combinedIv.low}, ${combinedIv.high}] proven within [${lowerBound}, ${upperBound}].${relationalReason}`,
        astNodeId: inst.astNodeId,
      });
    }
  }

  return seg;
}

/**
 * Inter-procedurally analyzes a user-defined Fortran SUBROUTINE or FUNCTION unit.
 */
function verifyUserUnitCall(
  unit: FortranUnitAst,
  argExprs: FortranExpr[],
  callerState: ReducedProductState,
  inst: CFGInstruction,
  collector: (check: RTECheckResult) => void,
  ctx: VerificationContext,
): { exitState: ReducedProductState; returnInterval: NumericalInterval } {
  const unitUpper = unit.name.toUpperCase();
  if (ctx.callStack.has(unitUpper)) {
    return { exitState: callerState, returnInterval: new NumericalInterval(-1e6, 1e6) };
  }

  const nextStack = new Set(ctx.callStack);
  nextStack.add(unitUpper);
  const subArrayBounds = new Map<string, { lower: number; upper: number }[]>();
  if (unit.signature.arrays) {
    for (const [k, spec] of Object.entries(unit.signature.arrays)) {
      subArrayBounds.set(k.toUpperCase(), spec.dims);
    }
  }
  const subCtx: VerificationContext = {
    ...ctx,
    arrayBounds: subArrayBounds,
    callStack: nextStack,
  };

  let calleeInit = ReducedProductState.top(32);
  calleeInit = seedArraysFromSignature(calleeInit, unit.signature);

  for (const [k, v] of Object.entries(unit.signature.constants)) {
    calleeInit = setStateInterval(calleeInit, k, NumericalInterval.const(v));
  }

  // Bind caller argument intervals (and array segments) to callee formal parameters
  unit.signature.args.forEach((paramName, idx) => {
    const argExpr = argExprs[idx];
    if (!argExpr) return;
    if (argExpr.kind === "var") {
      const callerSeg = callerState.arraySegments.get(argExpr.name.toUpperCase());
      if (callerSeg) {
        calleeInit = setArraySegment(calleeInit, paramName, callerSeg.clone());
      }
    }
    const argIv = evalAbstractExpr(argExpr, callerState, inst, collector, ctx);
    calleeInit = setStateInterval(calleeInit, paramName, argIv);
  });

  const subCfg = buildFortranCFG(unit.stmts);
  const { transferFn, edgeTransferFn } = createFortranTransferFunctions(subCtx);
  const subSolver = new FixpointSolver(subCfg, transferFn, [-100, -1, 0, 1, 10, 100, 1000, 1e7], 16, edgeTransferFn);
  const subSummary = subSolver.solve(calleeInit);

  for (const chk of subSummary.checks) {
    collector(chk);
  }

  let joinedExit: ReducedProductState | undefined;
  for (const exitId of subCfg.exitBlockIds) {
    const ex = subSummary.blockExitStates.get(exitId);
    if (ex) {
      joinedExit = joinedExit ? productDomain.join(joinedExit, ex) : ex.clone();
    }
  }
  const finalCalleeState = joinedExit ?? calleeInit;
  const retVar = unit.returnVar ?? unit.name;
  const returnInterval = getStateInterval(finalCalleeState, retVar) ?? NumericalInterval.ZERO;

  return { exitState: finalCalleeState, returnInterval };
}

/**
 * Evaluates a FortranExpr over the abstract `ReducedProductState`, emitting RTE checks
 * for division by zero, math domain violations, and state/user array bounds.
 */
function evalAbstractExpr(
  expr: FortranExpr,
  state: ReducedProductState,
  inst: CFGInstruction,
  collector: (check: RTECheckResult) => void,
  ctx: VerificationContext,
): NumericalInterval {
  switch (expr.kind) {
    case "number":
      return NumericalInterval.const(expr.value);
    case "boolean":
      return NumericalInterval.const(expr.value ? 1 : 0);
    case "string":
      return NumericalInterval.ZERO;
    case "special": {
      if (expr.name === "TIME") return new NumericalInterval(0, 10);
      if (expr.name === "DELT") return new NumericalInterval(1e-4, 0.05);
      if (expr.name === "FIRSTSTEP") return new NumericalInterval(0, 1);
      return NumericalInterval.ZERO;
    }
    case "port": {
      const key = `$${expr.portName}`;
      const existing = getStateInterval(state, key) ?? getStateInterval(state, expr.portName);
      if (existing) return existing;
      return defaultInputInterval(expr.portName);
    }
    case "var": {
      return getStateInterval(state, expr.name) ?? NumericalInterval.TOP;
    }
    case "arrayConstructor": {
      let summary = NumericalInterval.BOTTOM;
      for (const item of expr.elements) {
        const iv = evalAbstractExpr(item, state, inst, collector, ctx);
        summary = summary.join(iv);
      }
      return summary.isBottom() ? NumericalInterval.ZERO : summary;
    }
    case "arrayAccess": {
      const upperName = expr.name.toUpperCase();
      // Check if this is a user-defined FUNCTION call first (same-file or cross-file)
      if (!state.arraySegments.has(upperName)) {
        const sameFileCallee = ctx.moduleAst?.units.get(upperName);
        const externalCallee = ctx.externalUnits?.get(upperName);
        const summary = ctx.summaries?.get(upperName) ?? ctx.summaries?.get(expr.name);
        if (sameFileCallee || externalCallee || summary) {
          const callArgs: FortranExpr[] = expr.subscripts.map((s) =>
            s.kind === "index" ? s.expr : (s.start ?? s.end ?? { kind: "number", value: 1 }),
          );
          if (ctx.onCallSite) {
            const argIvs = callArgs.map((a) => evalAbstractExpr(a, state, inst, () => {}, ctx));
            ctx.onCallSite(upperName, argIvs);
          }
          if (!sameFileCallee && summary?.returnInterval) {
            for (const a of callArgs) {
              evalAbstractExpr(a, state, inst, collector, ctx);
            }
            return summary.returnInterval;
          }
          const callee = sameFileCallee ?? externalCallee;
          if (callee) {
            const { returnInterval } = verifyUserUnitCall(callee, callArgs, state, inst, collector, ctx);
            return returnInterval;
          }
        }
      }

      const seg = verifyArraySubscripts(expr.name, expr.subscripts, state, inst, collector, ctx, "read");
      if (seg && !seg.universalSummary.isBottom() && !seg.universalSummary.isTop()) {
        return seg.universalSummary;
      }
      return new NumericalInterval(-1e6, 1e6);
    }
    case "state": {
      const idxIval = evalAbstractExpr(expr.indexExpr, state, inst, collector, ctx);
      const maxBound = expr.array === "storf" ? ctx.numRealStates : ctx.numIntStates;
      const arrLabel = expr.array.toUpperCase();
      if (!idxIval.isBottom()) {
        if (idxIval.low >= maxBound || idxIval.high < 0) {
          collector({
            instId: inst.id,
            category: "array_out_of_bounds",
            verdict: "definite_bug",
            description: `${arrLabel} index [${idxIval.low}, ${idxIval.high}] is out of bounds [0, ${maxBound - 1}].`,
            astNodeId: inst.astNodeId,
          });
        } else if (idxIval.low < 0 || idxIval.high >= maxBound) {
          collector({
            instId: inst.id,
            category: "array_out_of_bounds",
            verdict: "potential_bug",
            description: `${arrLabel} index [${idxIval.low}, ${idxIval.high}] may exceed bounds [0, ${maxBound - 1}].`,
            astNodeId: inst.astNodeId,
          });
        } else {
          collector({
            instId: inst.id,
            category: "array_out_of_bounds",
            verdict: "proven_safe",
            description: `${arrLabel} read index [${idxIval.low}, ${idxIval.high}] proven within [0, ${maxBound - 1}].`,
            astNodeId: inst.astNodeId,
          });
        }
      }
      return new NumericalInterval(-1e6, 1e6);
    }
    case "unary": {
      const inner = evalAbstractExpr(expr.expr, state, inst, collector, ctx);
      if (expr.op === "-") return inner.neg();
      return inner;
    }
    case "binary": {
      const left = evalAbstractExpr(expr.left, state, inst, collector, ctx);
      const right = evalAbstractExpr(expr.right, state, inst, collector, ctx);
      switch (expr.op) {
        case "+":
          return left.add(right);
        case "-":
          return left.sub(right);
        case "*":
          return left.mul(right);
        case "/": {
          const divRes = left.div(right);
          if (divRes.divisionByZero === "definite") {
            collector({
              instId: inst.id,
              category: "division_by_zero",
              verdict: "definite_bug",
              description: `Definite division by zero: divisor interval is [0, 0].`,
              astNodeId: inst.astNodeId,
            });
          } else if (divRes.divisionByZero === "possible") {
            collector({
              instId: inst.id,
              category: "division_by_zero",
              verdict: "potential_bug",
              description: `Potential division by zero: divisor interval [${right.low}, ${right.high}] straddles 0.`,
              astNodeId: inst.astNodeId,
            });
          } else {
            collector({
              instId: inst.id,
              category: "division_by_zero",
              verdict: "proven_safe",
              description: `Division proven safe: divisor interval [${right.low}, ${right.high}] excludes 0.`,
              astNodeId: inst.astNodeId,
            });
          }
          return divRes.result;
        }
        case "^": {
          if (right.isConstant() && right.low === 2) {
            return left.sqr();
          }
          if (
            !left.isBottom() &&
            !right.isBottom() &&
            Number.isFinite(left.low) &&
            Number.isFinite(left.high) &&
            right.isConstant()
          ) {
            const p1 = Math.pow(Math.max(0, left.low), right.low);
            const p2 = Math.pow(Math.max(0, left.high), right.low);
            return new NumericalInterval(Math.min(p1, p2), Math.max(p1, p2));
          }
          return new NumericalInterval(-1e6, 1e6);
        }
        default:
          return new NumericalInterval(0, 1);
      }
    }
    case "math": {
      // Handle array reduction intrinsics first
      if (
        expr.func === "sum" ||
        expr.func === "maxval" ||
        expr.func === "minval" ||
        expr.func === "size" ||
        expr.func === "dot_product" ||
        expr.func === "matmul"
      ) {
        const firstArg = expr.args[0];
        if (firstArg && firstArg.kind === "var") {
          const seg = state.arraySegments.get(firstArg.name.toUpperCase());
          if (seg) {
            if (seg.length.high === 0) {
              collector({
                instId: inst.id,
                category: "array_out_of_bounds",
                verdict: "definite_bug",
                description: `Intrinsic '${expr.func.toUpperCase()}' called on unallocated ALLOCATABLE array '${firstArg.name}'.`,
                astNodeId: inst.astNodeId,
              });
              return NumericalInterval.ZERO;
            }
            if (expr.func === "size") return seg.length;
            if (expr.func === "maxval" || expr.func === "minval") {
              return seg.universalSummary.isBottom() ? NumericalInterval.ZERO : seg.universalSummary;
            }
            if (expr.func === "sum") {
              const elemIv = seg.universalSummary.isBottom() ? NumericalInterval.ZERO : seg.universalSummary;
              return elemIv.mul(seg.length);
            }
          }
        }
        for (const a of expr.args) {
          evalAbstractExpr(a, state, inst, collector, ctx);
        }
        return new NumericalInterval(-1e6, 1e6);
      }

      const arg0 = expr.args[0] ? evalAbstractExpr(expr.args[0], state, inst, collector, ctx) : NumericalInterval.ZERO;
      switch (expr.func) {
        case "sqrt": {
          const res = arg0.sqrt();
          if (res.domainViolation === "definite") {
            collector({
              instId: inst.id,
              category: "math_domain",
              verdict: "definite_bug",
              description: `Definite domain error in SQRT: argument interval [${arg0.low}, ${arg0.high}] is strictly negative.`,
              astNodeId: inst.astNodeId,
            });
          } else if (res.domainViolation === "possible") {
            collector({
              instId: inst.id,
              category: "math_domain",
              verdict: "potential_bug",
              description: `Potential domain error in SQRT: argument interval [${arg0.low}, ${arg0.high}] includes negative values.`,
              astNodeId: inst.astNodeId,
            });
          } else {
            collector({
              instId: inst.id,
              category: "math_domain",
              verdict: "proven_safe",
              description: `SQRT domain proven safe: argument interval [${arg0.low}, ${arg0.high}] >= 0.`,
              astNodeId: inst.astNodeId,
            });
          }
          return res.result;
        }
        case "log":
        case "log10": {
          const res = arg0.log();
          if (res.domainViolation === "definite") {
            collector({
              instId: inst.id,
              category: "math_domain",
              verdict: "definite_bug",
              description: `Definite domain error in ${expr.func.toUpperCase()}: argument interval [${arg0.low}, ${arg0.high}] <= 0.`,
              astNodeId: inst.astNodeId,
            });
          } else if (res.domainViolation === "possible") {
            collector({
              instId: inst.id,
              category: "math_domain",
              verdict: "potential_bug",
              description: `Potential domain error in ${expr.func.toUpperCase()}: argument interval [${arg0.low}, ${arg0.high}] may be <= 0.`,
              astNodeId: inst.astNodeId,
            });
          } else {
            collector({
              instId: inst.id,
              category: "math_domain",
              verdict: "proven_safe",
              description: `${expr.func.toUpperCase()} domain proven safe: argument interval [${arg0.low}, ${arg0.high}] > 0.`,
              astNodeId: inst.astNodeId,
            });
          }
          return res.result;
        }
        case "asin":
        case "acos": {
          if (!arg0.isBottom()) {
            if (arg0.low > 1 || arg0.high < -1) {
              collector({
                instId: inst.id,
                category: "math_domain",
                verdict: "definite_bug",
                description: `Definite domain error in ${expr.func.toUpperCase()}: argument [${arg0.low}, ${arg0.high}] outside [-1, 1].`,
                astNodeId: inst.astNodeId,
              });
            } else if (arg0.low < -1 || arg0.high > 1) {
              collector({
                instId: inst.id,
                category: "math_domain",
                verdict: "potential_bug",
                description: `Potential domain error in ${expr.func.toUpperCase()}: argument [${arg0.low}, ${arg0.high}] may exceed [-1, 1].`,
                astNodeId: inst.astNodeId,
              });
            } else {
              collector({
                instId: inst.id,
                category: "math_domain",
                verdict: "proven_safe",
                description: `${expr.func.toUpperCase()} domain proven safe within [-1, 1].`,
                astNodeId: inst.astNodeId,
              });
            }
          }
          return new NumericalInterval(-Math.PI, Math.PI);
        }
        case "abs":
          return arg0.abs();
        case "exp":
          return arg0.exp();
        case "sin":
          return arg0.sin();
        case "cos":
          return arg0.cos();
        default:
          return arg0;
      }
    }
  }
}

/**
 * Lowers procedural Fortran AST statements into `@modelscript/runtime`'s `GenericCFG`.
 */
export function buildFortranCFG(stmts: FortranStmt[]): GenericCFG {
  const cfg = new GenericCFG();
  const entry = cfg.createBlock("entry");

  function lowerList(list: FortranStmt[], currentBlockId: number): number {
    let currId = currentBlockId;
    for (const stmt of list) {
      const block = cfg.getBlock(currId)!;
      if (stmt.kind === "assign") {
        const targetName =
          stmt.target.type === "var"
            ? stmt.target.name
            : stmt.target.type === "port"
              ? `$${stmt.target.portName}`
              : stmt.target.type === "array"
                ? stmt.target.name
                : `${stmt.target.array.toUpperCase()}`;
        block.addInstruction(
          cfg.createInstruction("assign", targetName, [stmt.expr, stmt.target], {
            astNodeId: stmt.line,
          }),
        );
      } else if (stmt.kind === "allocate") {
        block.addInstruction(
          cfg.createInstruction("allocate", undefined, stmt.items, {
            astNodeId: stmt.line,
          }),
        );
      } else if (stmt.kind === "deallocate") {
        block.addInstruction(
          cfg.createInstruction("deallocate", undefined, stmt.names, {
            astNodeId: stmt.line,
          }),
        );
      } else if (stmt.kind === "call") {
        block.addInstruction(
          cfg.createInstruction("call", stmt.subroutine, stmt.args, {
            astNodeId: stmt.line,
          }),
        );
      } else if (stmt.kind === "stateAdvance") {
        block.addInstruction(
          cfg.createInstruction("stateAdvance", stmt.array, [stmt.delta], {
            astNodeId: stmt.line,
          }),
        );
      } else if (stmt.kind === "if") {
        const thenBlock = cfg.createBlock("if_then");
        const elseBlock = cfg.createBlock("if_else");
        const joinBlock = cfg.createBlock("if_join");

        cfg.addEdge(currId, thenBlock.id, CFGEdgeKind.TrueBranch, stmt.condition);
        cfg.addEdge(currId, elseBlock.id, CFGEdgeKind.FalseBranch, stmt.condition);

        const thenExit = lowerList(stmt.thenBody, thenBlock.id);
        cfg.addEdge(thenExit, joinBlock.id, CFGEdgeKind.Normal);

        const elseExit = stmt.elseBody ? lowerList(stmt.elseBody, elseBlock.id) : elseBlock.id;
        cfg.addEdge(elseExit, joinBlock.id, CFGEdgeKind.Normal);

        currId = joinBlock.id;
      } else if (stmt.kind === "do") {
        // Initialize loop variable in current block
        block.addInstruction(
          cfg.createInstruction(
            "assign",
            stmt.loopVar,
            [
              { kind: "binary", op: "+", left: stmt.startExpr, right: { kind: "number", value: 0 } },
              { type: "var", name: stmt.loopVar },
            ],
            { astNodeId: stmt.line },
          ),
        );
        const headerBlock = cfg.createBlock("do_header");
        const bodyBlock = cfg.createBlock("do_body");
        const exitBlock = cfg.createBlock("do_exit");

        cfg.addEdge(currId, headerBlock.id, CFGEdgeKind.Normal);
        const condExpr: FortranExpr = {
          kind: "binary",
          op: "<=",
          left: { kind: "var", name: stmt.loopVar },
          right: stmt.endExpr,
        };
        cfg.addEdge(headerBlock.id, bodyBlock.id, CFGEdgeKind.TrueBranch, condExpr);
        cfg.addEdge(headerBlock.id, exitBlock.id, CFGEdgeKind.FalseBranch, condExpr);

        const bodyExit = lowerList(stmt.body, bodyBlock.id);
        const stepExpr: FortranExpr = stmt.stepExpr ?? { kind: "number", value: 1 };
        cfg.getBlock(bodyExit)!.addInstruction(
          cfg.createInstruction(
            "assign",
            stmt.loopVar,
            [
              {
                kind: "binary",
                op: "+",
                left: { kind: "var", name: stmt.loopVar },
                right: stepExpr,
              },
              { type: "var", name: stmt.loopVar },
            ],
            { astNodeId: stmt.line },
          ),
        );
        cfg.addEdge(bodyExit, headerBlock.id, CFGEdgeKind.Normal);
        currId = exitBlock.id;
      }
    }
    return currId;
  }

  const finalBlockId = lowerList(stmts, entry.id);
  cfg.exitBlockIds.add(finalBlockId);
  return cfg;
}

function createFortranTransferFunctions(ctx: VerificationContext) {
  const transferFn = (
    inst: CFGInstruction,
    inState: ReducedProductState,
    collector: (check: RTECheckResult) => void,
  ): ReducedProductState => {
    let next = inState.clone();

    if (inst.op === "allocate" && inst.operands) {
      const allocs = inst.operands as {
        name: string;
        dims: { lower?: FortranExpr | undefined; upper: FortranExpr }[];
      }[];
      for (const item of allocs) {
        const arrUpper = item.name.toUpperCase();
        const dimIvs: NumericalInterval[] = [];
        let totalLen = 1;
        for (let dIdx = 0; dIdx < item.dims.length; dIdx++) {
          const d = item.dims[dIdx]!;
          const lo = d.lower ? evalAbstractExpr(d.lower, next, inst, collector, ctx) : NumericalInterval.const(1);
          const hi = evalAbstractExpr(d.upper, next, inst, collector, ctx);
          const dimIv = hi.sub(lo).add(NumericalInterval.const(1));
          if (dimIv.high <= 0) {
            collector({
              instId: inst.id,
              category: "array_out_of_bounds",
              verdict: "definite_bug",
              description: `ALLOCATE for '${item.name}' specifies non-positive dimension [${dimIv.low}, ${dimIv.high}].`,
              astNodeId: inst.astNodeId,
            });
          }
          const safeHigh = Math.max(1, Number.isFinite(dimIv.high) ? Math.floor(dimIv.high) : 100);
          const safeLow = Math.max(1, Number.isFinite(dimIv.low) ? Math.floor(dimIv.low) : safeHigh);
          dimIvs.push(new NumericalInterval(safeLow, safeHigh));
          totalLen *= safeHigh;

          // Seed symbolic OctagonDBM + TvpiState bounds for dynamic ALLOCATE(arr(lo:hi))
          const loSym = `__ALLOC_${arrUpper}_LO_${dIdx}`;
          const hiSym = `__ALLOC_${arrUpper}_HI_${dIdx}`;
          next = setStateInterval(next, loSym, lo);
          next = setStateInterval(next, hiSym, hi);
          const loAff = d.lower ? extractAffineSubExpr(d.lower) : { constVal: 1 };
          if (loAff) {
            const loIdx = next.getVarIndex(loSym);
            if ("constVal" in loAff) {
              if (loIdx < next.octagon.numVars) {
                next.octagon.assumeInterval(loIdx, loAff.constVal, loAff.constVal);
              }
            } else {
              next.tvpi.addInequality(loSym, loAff.varName, 1, -loAff.coeff, loAff.offset);
              next.tvpi.addInequality(loSym, loAff.varName, -1, loAff.coeff, -loAff.offset);
              if (loAff.coeff === 1) {
                const vIdx = next.getVarIndex(loAff.varName);
                if (loIdx < next.octagon.numVars && vIdx < next.octagon.numVars) {
                  next.octagon.assumeDiff(loIdx, vIdx, loAff.offset);
                  next.octagon.assumeDiff(vIdx, loIdx, -loAff.offset);
                }
              }
            }
          }
          const hiAff = extractAffineSubExpr(d.upper);
          if (hiAff) {
            const hiIdx = next.getVarIndex(hiSym);
            if ("constVal" in hiAff) {
              if (hiIdx < next.octagon.numVars) {
                next.octagon.assumeInterval(hiIdx, hiAff.constVal, hiAff.constVal);
              }
            } else {
              next.tvpi.addInequality(hiSym, hiAff.varName, 1, -hiAff.coeff, hiAff.offset);
              next.tvpi.addInequality(hiSym, hiAff.varName, -1, hiAff.coeff, -hiAff.offset);
              if (hiAff.coeff === 1) {
                const vIdx = next.getVarIndex(hiAff.varName);
                if (hiIdx < next.octagon.numVars && vIdx < next.octagon.numVars) {
                  next.octagon.assumeDiff(hiIdx, vIdx, hiAff.offset);
                  next.octagon.assumeDiff(vIdx, hiIdx, -hiAff.offset);
                }
              }
            }
          }
        }
        next = setArraySegment(
          next,
          item.name,
          new ArraySegmentState(
            NumericalInterval.const(totalLen),
            NumericalInterval.ZERO,
            NumericalInterval.ZERO,
            NumericalInterval.ZERO,
            NumericalInterval.ZERO,
            dimIvs,
          ),
        );
      }
      return next;
    }

    if (inst.op === "deallocate" && inst.operands) {
      const names = inst.operands as string[];
      for (const name of names) {
        const arrUpper = name.toUpperCase();
        for (const [sym, idx] of next.varIndices.entries()) {
          if (sym.startsWith(`__ALLOC_${arrUpper}_`) && idx < next.octagon.numVars) {
            next.octagon.forget(idx);
          }
        }
        const unallocDim = NumericalInterval.const(0);
        next = setArraySegment(
          next,
          name,
          new ArraySegmentState(
            unallocDim,
            NumericalInterval.BOTTOM,
            NumericalInterval.BOTTOM,
            NumericalInterval.BOTTOM,
            NumericalInterval.BOTTOM,
            [unallocDim],
          ),
        );
      }
      return next;
    }

    if (inst.op === "assign" && inst.operands && inst.operands.length >= 2) {
      const expr = inst.operands[0] as FortranExpr;
      const target = inst.operands[1] as
        | { type: "var"; name: string }
        | { type: "port"; portName: string }
        | { type: "state"; array: "storf" | "stori"; indexExpr: FortranExpr }
        | { type: "array"; name: string; subscripts: FortranSubscript[] };

      if (target.type === "state") {
        const idxIval = evalAbstractExpr(target.indexExpr, next, inst, collector, ctx);
        const maxBound = target.array === "storf" ? ctx.numRealStates : ctx.numIntStates;
        const arrLabel = target.array.toUpperCase();
        if (!idxIval.isBottom()) {
          if (idxIval.low >= maxBound || idxIval.high < 0) {
            collector({
              instId: inst.id,
              category: "array_out_of_bounds",
              verdict: "definite_bug",
              description: `${arrLabel} write index [${idxIval.low}, ${idxIval.high}] is out of bounds [0, ${maxBound - 1}].`,
              astNodeId: inst.astNodeId,
            });
          } else if (idxIval.low < 0 || idxIval.high >= maxBound) {
            collector({
              instId: inst.id,
              category: "array_out_of_bounds",
              verdict: "potential_bug",
              description: `${arrLabel} write index [${idxIval.low}, ${idxIval.high}] may exceed [0, ${maxBound - 1}].`,
              astNodeId: inst.astNodeId,
            });
          } else {
            collector({
              instId: inst.id,
              category: "array_out_of_bounds",
              verdict: "proven_safe",
              description: `${arrLabel} write index [${idxIval.low}, ${idxIval.high}] proven within [0, ${maxBound - 1}].`,
              astNodeId: inst.astNodeId,
            });
          }
        }
        const valIval = evalAbstractExpr(expr, next, inst, collector, ctx);
        if (inst.targetVar) {
          const targetUpper = inst.targetVar.toUpperCase();
          const octIdx = next.varIndices.get(targetUpper);
          if (octIdx !== undefined && octIdx < next.octagon.numVars) {
            next.octagon.forget(octIdx);
          }
          for (const pairKey of Array.from(next.tvpi.pairs.keys())) {
            const [u, v] = pairKey.split("|");
            if (u === targetUpper || v === targetUpper) {
              next.tvpi.pairs.delete(pairKey);
            }
          }
          next = setStateInterval(next, inst.targetVar, valIval);
          const aff = extractAffineSubExpr(expr);
          if (aff && !("constVal" in aff) && aff.varName !== targetUpper && aff.coeff === 1) {
            const tIdx = next.getVarIndex(targetUpper);
            const sIdx = next.getVarIndex(aff.varName);
            if (tIdx < next.octagon.numVars && sIdx < next.octagon.numVars) {
              next.octagon.assumeDiff(tIdx, sIdx, aff.offset);
              next.octagon.assumeDiff(sIdx, tIdx, -aff.offset);
            }
            next.tvpi.addInequality(targetUpper, aff.varName, 1, -1, aff.offset);
            next.tvpi.addInequality(targetUpper, aff.varName, -1, 1, -aff.offset);
          }
        }
      } else if (target.type === "array") {
        const seg = verifyArraySubscripts(target.name, target.subscripts, next, inst, collector, ctx, "write");
        const valIval = evalAbstractExpr(expr, next, inst, collector, ctx);
        if (seg && seg.length.high > 0) {
          next = setArraySegment(next, target.name, seg.updateElement(valIval));
        }
      } else {
        const valIval = evalAbstractExpr(expr, next, inst, collector, ctx);
        // If RHS is an array constructor assigned to a whole array variable, update its ArraySegmentState
        if (expr.kind === "arrayConstructor" && target.type === "var") {
          const existingSeg = next.arraySegments.get(target.name.toUpperCase());
          const lenIv = existingSeg ? existingSeg.length : NumericalInterval.const(expr.elements.length);
          next = setArraySegment(
            next,
            target.name,
            new ArraySegmentState(lenIv, valIval, valIval, valIval, valIval, existingSeg?.dimensions ?? [lenIv]),
          );
        }
        if (inst.targetVar) {
          const targetUpper = inst.targetVar.toUpperCase();
          const octIdx = next.varIndices.get(targetUpper);
          if (octIdx !== undefined && octIdx < next.octagon.numVars) {
            next.octagon.forget(octIdx);
          }
          for (const pairKey of Array.from(next.tvpi.pairs.keys())) {
            const [u, v] = pairKey.split("|");
            if (u === targetUpper || v === targetUpper) {
              next.tvpi.pairs.delete(pairKey);
            }
          }
          next = setStateInterval(next, inst.targetVar, valIval);
          const aff = extractAffineSubExpr(expr);
          if (aff && !("constVal" in aff) && aff.varName !== targetUpper && aff.coeff === 1) {
            const tIdx = next.getVarIndex(targetUpper);
            const sIdx = next.getVarIndex(aff.varName);
            if (tIdx < next.octagon.numVars && sIdx < next.octagon.numVars) {
              next.octagon.assumeDiff(tIdx, sIdx, aff.offset);
              next.octagon.assumeDiff(sIdx, tIdx, -aff.offset);
            }
            next.tvpi.addInequality(targetUpper, aff.varName, 1, -1, aff.offset);
            next.tvpi.addInequality(targetUpper, aff.varName, -1, 1, -aff.offset);
          }
        }
      }
    } else if (inst.op === "call" && inst.operands) {
      const subUpper = (inst.targetVar ?? "").toUpperCase();
      const args = inst.operands as FortranExpr[];
      if (ctx.onCallSite) {
        const argIvs = args.map((a) => evalAbstractExpr(a, next, inst, () => {}, ctx));
        ctx.onCallSite(subUpper, argIvs);
      }
      const sameFileCallee = ctx.moduleAst?.units.get(subUpper);
      const extCallee = sameFileCallee ? undefined : ctx.externalUnits?.get(subUpper);
      const outMap = ctx.subroutineOutputIntervals?.get(subUpper);
      if (sameFileCallee) {
        const { exitState } = verifyUserUnitCall(sameFileCallee, args, next, inst, collector, ctx);
        // Copy back intent(out) / intent(inout) intervals and array segments to caller variables
        sameFileCallee.signature.args.forEach((paramName, idx) => {
          const argExpr = args[idx];
          if (!argExpr || argExpr.kind !== "var") return;
          const isOutputOrUnspecified =
            sameFileCallee.signature.outputs.some((o) => o.toLowerCase() === paramName.toLowerCase()) ||
            !sameFileCallee.signature.inputs.some((i) => i.toLowerCase() === paramName.toLowerCase());
          if (isOutputOrUnspecified) {
            const outIv = getStateInterval(exitState, paramName);
            if (outIv) {
              next = setStateInterval(next, argExpr.name, outIv);
            }
            const outSeg = exitState.arraySegments.get(paramName.toUpperCase());
            if (outSeg) {
              next = setArraySegment(next, argExpr.name, outSeg);
            }
          }
        });
      } else if (outMap) {
        for (const arg of args) {
          evalAbstractExpr(arg, next, inst, collector, ctx);
        }
        const sig = extCallee?.signature;
        args.forEach((argExpr, idx) => {
          if (argExpr.kind !== "var") return;
          const outIv = outMap.get(idx);
          if (!outIv || outIv.isBottom() || outIv.isTop()) return;
          if (sig) {
            const paramName = sig.args[idx];
            if (paramName) {
              const isOutputOrUnspecified =
                sig.outputs.some((o) => o.toLowerCase() === paramName.toLowerCase()) ||
                !sig.inputs.some((i) => i.toLowerCase() === paramName.toLowerCase());
              if (!isOutputOrUnspecified) return;
            }
          }
          next = setStateInterval(next, argExpr.name, outIv);
        });
      } else if (extCallee) {
        const { exitState } = verifyUserUnitCall(extCallee, args, next, inst, collector, ctx);
        extCallee.signature.args.forEach((paramName, idx) => {
          const argExpr = args[idx];
          if (!argExpr || argExpr.kind !== "var") return;
          const isOutputOrUnspecified =
            extCallee.signature.outputs.some((o) => o.toLowerCase() === paramName.toLowerCase()) ||
            !extCallee.signature.inputs.some((i) => i.toLowerCase() === paramName.toLowerCase());
          if (isOutputOrUnspecified) {
            const outIv = getStateInterval(exitState, paramName);
            if (outIv) {
              next = setStateInterval(next, argExpr.name, outIv);
            }
            const outSeg = exitState.arraySegments.get(paramName.toUpperCase());
            if (outSeg) {
              next = setArraySegment(next, argExpr.name, outSeg);
            }
          }
        });
      } else {
        for (const arg of args) {
          evalAbstractExpr(arg, next, inst, collector, ctx);
        }
        // For known EMTDC library blocks (HARDLIMIT, REALPOLE, etc.), bound the output variable
        if ((subUpper === "HARDLIMIT" || subUpper === "LIMITER" || subUpper === "LIMIT") && args.length >= 4) {
          const [minExpr, maxExpr, outExpr] =
            args.length >= 5 ? [args[2]!, args[3]!, args[4]!] : [args[1]!, args[2]!, args[3]!];
          const minIval = evalAbstractExpr(minExpr, next, inst, () => {}, ctx);
          const maxIval = evalAbstractExpr(maxExpr, next, inst, () => {}, ctx);
          if (outExpr.kind === "var" && !minIval.isBottom() && !maxIval.isBottom()) {
            next = setStateInterval(next, outExpr.name, new NumericalInterval(minIval.low, maxIval.high));
          }
        }
      }
    }
    return next;
  };

  const edgeTransferFn = (edge: CFGEdge, outState: ReducedProductState): ReducedProductState => {
    let refined = outState.clone();
    const cond = edge.conditionExpr as FortranExpr | undefined;
    if (!cond || cond.kind !== "binary") return refined;

    // Preserve existing key casing in `intervals` when refining
    const resolveIntervalKey = (upperName: string): string => {
      for (const k of refined.intervals.keys()) {
        if (k.toUpperCase() === upperName) return k;
      }
      return upperName;
    };

    // Interval branch refinement: var <= const, var < const, var > const, var >= const
    if (cond.left.kind === "var" && cond.right.kind === "number") {
      const vUpper = cond.left.name.toUpperCase();
      const vKey = resolveIntervalKey(vUpper);
      const cVal = cond.right.value;
      const cur = getStateInterval(refined, vUpper) ?? NumericalInterval.TOP;
      const isTrue = edge.kind === CFGEdgeKind.TrueBranch;
      let mask = NumericalInterval.TOP;
      if ((cond.op === "<=" && isTrue) || (cond.op === ">" && !isTrue)) {
        mask = new NumericalInterval(-Infinity, cVal);
      } else if ((cond.op === "<" && isTrue) || (cond.op === ">=" && !isTrue)) {
        mask = new NumericalInterval(-Infinity, cVal);
      } else if ((cond.op === ">=" && isTrue) || (cond.op === "<" && !isTrue)) {
        mask = new NumericalInterval(cVal, Infinity);
      } else if ((cond.op === ">" && isTrue) || (cond.op === "<=" && !isTrue)) {
        mask = new NumericalInterval(cVal, Infinity);
      }
      refined = setStateInterval(refined, vKey, cur.meet(mask));
      const vIdx = refined.getVarIndex(vUpper);
      if (vIdx < refined.octagon.numVars) {
        const met = getStateInterval(refined, vUpper) ?? NumericalInterval.TOP;
        const lo = Number.isFinite(met.low) ? Math.floor(met.low) : -1e6;
        const hi = Number.isFinite(met.high) ? Math.ceil(met.high) : 1e6;
        if (lo <= hi) refined.octagon.assumeInterval(vIdx, lo, hi);
      }
    } else if (cond.left.kind === "var") {
      // Symbolic loop/branch bound refinement (e.g. `I <= N` or `I <= N - 1` in `DO I = 1, N`)
      const lName = cond.left.name.toUpperCase();
      const lKey = resolveIntervalKey(lName);
      const rAff = extractAffineSubExpr(cond.right);
      if (rAff && !("constVal" in rAff) && rAff.coeff === 1) {
        const rName = rAff.varName;
        const off = rAff.offset;
        const lCur = getStateInterval(refined, lName) ?? NumericalInterval.TOP;
        const rCur = getStateInterval(refined, rName) ?? NumericalInterval.TOP;
        const isTrue = edge.kind === CFGEdgeKind.TrueBranch;
        const lIdx = refined.getVarIndex(lName);
        const rIdx = refined.getVarIndex(rName);
        if (lIdx < refined.octagon.numVars && Number.isFinite(lCur.low) && Number.isFinite(lCur.high)) {
          refined.octagon.assumeInterval(lIdx, Math.floor(lCur.low), Math.ceil(lCur.high));
        }
        if (rIdx < refined.octagon.numVars && Number.isFinite(rCur.low) && Number.isFinite(rCur.high)) {
          refined.octagon.assumeInterval(rIdx, Math.floor(rCur.low), Math.ceil(rCur.high));
        }
        if ((cond.op === "<=" && isTrue) || (cond.op === ">" && !isTrue)) {
          refined.tvpi.addInequality(lName, rName, 1, -1, off);
          if (lIdx < refined.octagon.numVars && rIdx < refined.octagon.numVars) {
            refined.octagon.assumeDiff(lIdx, rIdx, off);
          }
          if (Number.isFinite(rCur.high)) {
            refined = setStateInterval(refined, lKey, lCur.meet(new NumericalInterval(-Infinity, rCur.high + off)));
          }
        } else if ((cond.op === "<" && isTrue) || (cond.op === ">=" && !isTrue)) {
          refined.tvpi.addInequality(lName, rName, 1, -1, off - 1);
          if (lIdx < refined.octagon.numVars && rIdx < refined.octagon.numVars) {
            refined.octagon.assumeDiff(lIdx, rIdx, off - 1);
          }
          if (Number.isFinite(rCur.high)) {
            refined = setStateInterval(refined, lKey, lCur.meet(new NumericalInterval(-Infinity, rCur.high + off - 1)));
          }
        } else if ((cond.op === ">=" && isTrue) || (cond.op === "<" && !isTrue)) {
          refined.tvpi.addInequality(rName, lName, 1, -1, -off);
          if (lIdx < refined.octagon.numVars && rIdx < refined.octagon.numVars) {
            refined.octagon.assumeDiff(rIdx, lIdx, -off);
          }
          if (Number.isFinite(rCur.low)) {
            refined = setStateInterval(refined, lKey, lCur.meet(new NumericalInterval(rCur.low + off, Infinity)));
          }
        }
      }
    }
    return refined;
  };

  return { transferFn, edgeTransferFn };
}

function analyzeFortranFloatErrors(
  cleanSource: string,
  stmts: readonly FortranStmt[],
  sig: FortranRoutineSignature,
  options: FortranVerificationOptions,
): { findings: FortranFloatErrorFinding[]; checks: RTECheckResult[] } {
  const domain = new FloatErrorDomain("float64");
  const relThreshold = options.precisionLossRelThreshold ?? 1e-4;
  const varPrecisions = new Map<string, "float32" | "float64" | "integer">();
  let hasImplicitNone = false;

  const lines = cleanSource.split(/\r?\n/);
  const declaredInitVals = new Map<string, number>();

  for (const raw of lines) {
    const stripped = raw.replace(/!.*$/, "").trim();
    if (!stripped) continue;
    if (/^IMPLICIT\s+NONE\b/i.test(stripped)) {
      hasImplicitNone = true;
      continue;
    }
    const typeM =
      /^((?:REAL|DOUBLE\s+PRECISION|INTEGER|LOGICAL|COMPLEX)\b(?:\s*(?:\*\s*\d+|\([^)]*\)))?)(?=\s|,|:|$)(.*)$/i.exec(
        stripped,
      );
    if (typeM && !/^[A-Za-z_][A-Za-z0-9_]*\s*(?:\([^)]*\))?\s*=(?!=)/.test(stripped)) {
      const prefix = typeM[1]!.toUpperCase().replace(/\s+/g, " ").trim();
      let prec: "float32" | "float64" | "integer" | null = null;
      if (/^DOUBLE\s+PRECISION\b/.test(prefix)) prec = "float64";
      else {
        const starM = /^(REAL|INTEGER)\s*\*\s*(\d+)/.exec(prefix);
        const kindM = /^(REAL|INTEGER)\s*\(\s*(?:KIND\s*=\s*)?(\d+)\s*\)/.exec(prefix);
        if (starM) {
          prec = starM[1] === "INTEGER" ? "integer" : Number.parseInt(starM[2]!, 10) >= 8 ? "float64" : "float32";
        } else if (kindM) {
          prec = kindM[1] === "INTEGER" ? "integer" : Number.parseInt(kindM[2]!, 10) >= 8 ? "float64" : "float32";
        } else if (/^REAL\b/.test(prefix)) prec = "float32";
        else if (/^INTEGER\b/.test(prefix)) prec = "integer";
      }
      if (!prec) continue;
      const rest = typeM[2]!;
      const dcol = rest.indexOf("::");
      const declPart = dcol !== -1 ? rest.slice(dcol + 2) : rest;
      for (const item of declPart.split(",")) {
        const nm = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(item);
        if (!nm?.[1]) continue;
        const up = nm[1].toUpperCase();
        varPrecisions.set(up, prec);
        const eqIdx = item.indexOf("=");
        if (eqIdx !== -1 && item[eqIdx + 1] !== "=") {
          const valNum = Number(
            item
              .slice(eqIdx + 1)
              .trim()
              .replace(/[dD]/g, "e")
              .replace(/_[A-Za-z0-9_]+$/, ""),
          );
          if (Number.isFinite(valNum)) declaredInitVals.set(up, valNum);
        }
      }
    }
  }

  const getVarPrec = (up: string): "float32" | "float64" | "integer" => {
    const known = varPrecisions.get(up);
    if (known) return known;
    if (!hasImplicitNone) {
      const ch = up.charCodeAt(0);
      return ch >= 73 && ch <= 78 ? "integer" : "float32";
    }
    return "float64";
  };

  let env = FloatErrorEnv.top("float64");
  for (const [k, v] of Object.entries(sig.constants)) {
    const prec = getVarPrec(k.toUpperCase()) === "float32" ? "float32" : "float64";
    env = env.set(k.toUpperCase(), FloatErrorValue.const(v, prec));
  }
  for (const [k, v] of declaredInitVals.entries()) {
    const prec = getVarPrec(k) === "float32" ? "float32" : "float64";
    env = env.set(k, FloatErrorValue.const(v, prec));
  }
  for (const inp of sig.inputs) {
    const up = inp.toUpperCase();
    const prec = getVarPrec(up);
    if (prec === "integer") continue;
    const custom = options.inputBounds?.[inp] ?? options.inputBounds?.[inp.toLowerCase()] ?? options.inputBounds?.[up];
    const iv = custom ? new NumericalInterval(custom[0], custom[1]) : defaultInputInterval(inp);
    env = env.set(up, FloatErrorValue.interval(iv.low, iv.high, prec));
  }

  const evalExpr = (expr: FortranExpr, curEnv: FloatErrorEnv, targetPrec: FloatPrecision): FloatErrorValue => {
    switch (expr.kind) {
      case "number":
        return FloatErrorValue.const(expr.value, targetPrec);
      case "boolean":
        return FloatErrorValue.const(expr.value ? 1 : 0, targetPrec);
      case "special":
        return FloatErrorValue.interval(expr.name === "DELT" ? 1e-4 : 0, expr.name === "DELT" ? 0.05 : 10, "float64");
      case "state":
        return FloatErrorValue.interval(-1e3, 1e3, "float64");
      case "port": {
        const ex = curEnv.get(`$${expr.portName.toUpperCase()}`);
        if (!ex.isTop()) return ex;
        const iv = defaultInputInterval(expr.portName);
        return FloatErrorValue.interval(iv.low, iv.high, "float64");
      }
      case "var": {
        const up = expr.name.toUpperCase();
        const ex = curEnv.get(up);
        if (!ex.isTop()) return ex;
        const vp = getVarPrec(up);
        return FloatErrorValue.interval(1, 100, vp === "float32" ? "float32" : "float64");
      }
      case "arrayAccess": {
        const up = expr.name.toUpperCase();
        if (up === "REAL" || up === "DBLE" || up === "SNGL") {
          const a0 =
            expr.subscripts[0]?.kind === "index"
              ? evalExpr(expr.subscripts[0].expr, curEnv, targetPrec)
              : FloatErrorValue.const(1, "float64");
          if (up === "DBLE") return a0.castTo("float64");
          if (up === "SNGL") return a0.castTo("float32");
          const a1 = expr.subscripts[1]?.kind === "index" ? expr.subscripts[1].expr : undefined;
          const is8 = a1?.kind === "number" && Math.trunc(a1.value) >= 8;
          return a0.castTo(is8 ? "float64" : "float32");
        }
        const ex = curEnv.get(up);
        if (!ex.isTop()) return ex;
        const vp = getVarPrec(up);
        return FloatErrorValue.interval(-1e3, 1e3, vp === "float32" ? "float32" : "float64");
      }
      case "unary": {
        const inner = evalExpr(expr.expr, curEnv, targetPrec);
        return expr.op === "-" ? inner.neg() : inner;
      }
      case "binary": {
        const l = evalExpr(expr.left, curEnv, targetPrec);
        const r = evalExpr(expr.right, curEnv, targetPrec);
        const prec: FloatPrecision = l.precision === "float64" || r.precision === "float64" ? "float64" : "float32";
        const lc = l.castTo(prec);
        const rc = r.castTo(prec);
        if (expr.op === "+") return lc.add(rc);
        if (expr.op === "-") return lc.sub(rc);
        if (expr.op === "*") return lc.mul(rc);
        if (expr.op === "/") return lc.div(rc);
        if (expr.op === "^") {
          if (rc.isBottom() || lc.isBottom()) return FloatErrorValue.bottom(prec);
          if (!lc.hasFiniteRealRange() || !rc.hasFiniteRealRange()) {
            return new FloatErrorValue({
              precision: prec,
              realLo: Infinity,
              realHi: -Infinity,
              canBeNaN: lc.canBeNaN || rc.canBeNaN,
              canBeInf: lc.canBeInf || rc.canBeInf,
            });
          }
          if (rc.realLo === rc.realHi && Number.isInteger(rc.realLo)) {
            const exp = Math.trunc(rc.realLo);
            if (exp === 2) {
              const sq = lc.mul(lc);
              const absMin = lc.realLo <= 0 && lc.realHi >= 0 ? 0 : Math.min(Math.abs(lc.realLo), Math.abs(lc.realHi));
              const absMax = Math.max(Math.abs(lc.realLo), Math.abs(lc.realHi));
              return FloatErrorValue.interval(absMin * absMin, absMax * absMax, prec, sq.maxAbsError);
            }
            if (exp === 0) return FloatErrorValue.const(1, prec);
          }
          return FloatErrorValue.interval(-1e6, 1e6, prec);
        }
        return FloatErrorValue.interval(0, 1, prec);
      }
      case "math": {
        const fn = expr.func.toLowerCase();
        const a0 = expr.args[0] ? evalExpr(expr.args[0], curEnv, targetPrec) : FloatErrorValue.const(1, targetPrec);
        if (fn === "sqrt" || fn === "dsqrt") {
          return (fn === "dsqrt" ? a0.castTo("float64") : a0).sqrt();
        }
        if (fn === "abs" || fn === "dabs") {
          return (fn === "dabs" ? a0.castTo("float64") : a0).abs();
        }
        if (fn === "exp") {
          if (a0.canBeNaN) {
            return new FloatErrorValue({
              precision: a0.precision,
              realLo: Infinity,
              realHi: -Infinity,
              canBeNaN: true,
              canBeInf: a0.canBeInf,
            });
          }
          const limit = a0.precision === "float32" ? 88.72 : 709.78;
          if (!a0.hasFiniteRealRange() || a0.floatHi > limit) {
            return new FloatErrorValue({
              precision: a0.precision,
              realLo: Infinity,
              realHi: -Infinity,
              canBeNaN: a0.canBeNaN,
              canBeInf: true,
            });
          }
          const lo = Math.exp(Math.max(-500, a0.realLo));
          const hi = Math.exp(Math.min(limit, a0.realHi));
          return FloatErrorValue.interval(lo, hi, a0.precision, a0.maxAbsError * hi);
        }
        if (fn === "log" || fn === "log10") {
          if (a0.canBeNaN || !a0.hasFiniteRealRange() || a0.realHi <= 0) {
            return new FloatErrorValue({
              precision: a0.precision,
              realLo: Infinity,
              realHi: -Infinity,
              canBeNaN: true,
              canBeInf: true,
            });
          }
          const lo = a0.realLo > 0 ? Math.log(a0.realLo) : -Infinity;
          const hi = Math.log(a0.realHi);
          return FloatErrorValue.interval(lo, hi, a0.precision, a0.maxAbsError);
        }
        return FloatErrorValue.interval(-1, 1, a0.precision);
      }
      default:
        return FloatErrorValue.interval(-100, 100, targetPrec);
    }
  };

  const exprContainsVarWithNanOrInf = (expr: FortranExpr, curEnv: FloatErrorEnv): boolean => {
    switch (expr.kind) {
      case "var": {
        const v = curEnv.get(expr.name.toUpperCase());
        return !v.isTop() && (v.canBeNaN || v.canBeInf);
      }
      case "unary":
        return exprContainsVarWithNanOrInf(expr.expr, curEnv);
      case "binary":
        return exprContainsVarWithNanOrInf(expr.left, curEnv) || exprContainsVarWithNanOrInf(expr.right, curEnv);
      case "math":
        return expr.args.some((a) => exprContainsVarWithNanOrInf(a, curEnv));
      case "arrayAccess":
        return expr.subscripts.some((s) => s.kind === "index" && exprContainsVarWithNanOrInf(s.expr, curEnv));
      default:
        return false;
    }
  };

  const findings: FortranFloatErrorFinding[] = [];
  const checks: RTECheckResult[] = [];
  let nextInstId = 50000;
  const seenKeys = new Set<string>();

  const recordFinding = (f: FortranFloatErrorFinding): void => {
    const key = `${f.code}:${f.line}:${f.variable}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    findings.push(f);
    checks.push({
      instId: nextInstId++,
      category: "nan_propagation",
      verdict: f.verdict,
      description: `[${f.code}] ${f.message}`,
      astNodeId: f.line,
    });
  };

  const checkAssignedValue = (
    targetVar: string,
    targetPrec: FloatPrecision,
    val: FloatErrorValue,
    line: number,
    propagatedSpecial: boolean,
    stepBaseline?: { prevRealCenter: number; trips: number } | undefined,
  ): void => {
    const definiteSpecial = (val.canBeNaN || val.canBeInf) && !val.hasFiniteRealRange();
    if (definiteSpecial || (propagatedSpecial && (val.canBeNaN || val.canBeInf))) {
      const kindLabel = val.canBeNaN && val.canBeInf ? "NaN/±Inf" : val.canBeNaN ? "NaN" : "±Inf";
      recordFinding({
        code: "F_VERIFY_NAN_INF",
        line,
        variable: targetVar,
        verdict: definiteSpecial || propagatedSpecial ? "definite_bug" : "potential_bug",
        maxAbsError: val.maxAbsError,
        maxRelError: val.maxRelError,
        canBeNaN: val.canBeNaN,
        canBeInf: val.canBeInf,
        message: `Floating-point ${kindLabel} detected/propagated into '${targetVar}' on line ${line}.`,
      });
      return;
    }

    if (val.maxAbsError > 0 && Number.isFinite(val.maxAbsError) && val.hasFiniteRealRange()) {
      const resultScale =
        val.realLo <= 0 && val.realHi >= 0
          ? Math.max(Math.abs(val.realLo), Math.abs(val.realHi))
          : Math.min(Math.abs(val.realLo), Math.abs(val.realHi));
      const relErr = resultScale > 0 ? val.maxAbsError / resultScale : Infinity;

      const deltaMag = stepBaseline ? Math.abs(val.realCenter - stepBaseline.prevRealCenter) : 0;
      const accumRelDrift =
        targetPrec === "float32" && stepBaseline && stepBaseline.trips >= 10 && deltaMag > 0
          ? val.maxAbsError / deltaMag
          : 0;

      if ((relErr > relThreshold && (targetPrec === "float32" || relErr < 1e6)) || accumRelDrift > relThreshold) {
        const reportedRel = Math.max(Number.isFinite(relErr) ? relErr : 0, accumRelDrift);
        recordFinding({
          code: "F_VERIFY_FLOAT_PRECISION",
          line,
          variable: targetVar,
          verdict: "potential_bug",
          maxAbsError: val.maxAbsError,
          maxRelError: reportedRel,
          canBeNaN: val.canBeNaN,
          canBeInf: val.canBeInf,
          message: `Floating-point precision loss / cancellation in '${targetVar}' on line ${line} (${targetPrec}, maxAbsError=${val.maxAbsError.toExponential(2)}, relError=${reportedRel.toExponential(2)} > ${relThreshold}).`,
        });
      }
    }
  };

  const stepStmtList = (list: readonly FortranStmt[], inEnv: FloatErrorEnv, inLoopTrips = 1): FloatErrorEnv => {
    let cur = inEnv;
    for (const s of list) {
      if (s.kind === "assign") {
        const line = s.line ?? 1;
        const tName =
          s.target.type === "var"
            ? s.target.name.toUpperCase()
            : s.target.type === "array"
              ? s.target.name.toUpperCase()
              : s.target.type === "state"
                ? s.target.array.toUpperCase()
                : `$${s.target.portName.toUpperCase()}`;
        const vp = getVarPrec(tName);
        if (vp === "integer") continue;
        const tPrec: FloatPrecision = vp === "float32" ? "float32" : "float64";
        const propagated = exprContainsVarWithNanOrInf(s.expr, cur);
        const evaluated = evalExpr(s.expr, cur, tPrec).castTo(tPrec);
        cur = cur.set(tName, evaluated);
        checkAssignedValue(
          tName,
          tPrec,
          evaluated,
          line,
          propagated,
          inLoopTrips > 1 ? { prevRealCenter: evaluated.realCenter, trips: inLoopTrips } : undefined,
        );
      } else if (s.kind === "if") {
        const thenEnv = stepStmtList(s.thenBody, cur, inLoopTrips);
        const elseEnv = s.elseBody ? stepStmtList(s.elseBody, cur, inLoopTrips) : cur;
        cur = domain.join(thenEnv, elseEnv);
      } else if (s.kind === "do") {
        const lv = s.loopVar.toUpperCase();
        const sVal = evalExpr(s.startExpr, cur, "float64");
        const eVal = evalExpr(s.endExpr, cur, "float64");
        const stepVal = s.stepExpr ? evalExpr(s.stepExpr, cur, "float64") : FloatErrorValue.const(1, "float64");
        const stepNum = stepVal.realLo === stepVal.realHi && stepVal.realLo !== 0 ? stepVal.realLo : 1;
        let trips = 10;
        if (sVal.hasFiniteRealRange() && eVal.hasFiniteRealRange()) {
          trips = Math.max(0, Math.floor((eVal.realHi - sVal.realLo) / stepNum) + 1);
        }
        if (trips === 0) continue;

        if (trips <= 256) {
          let loopEnv = cur.clone();
          const beforeCenters = new Map<string, number>();
          for (const k of loopEnv.keys()) {
            beforeCenters.set(k, loopEnv.get(k).realCenter);
          }
          for (let iter = 0; iter < trips; iter++) {
            const iterVal = sVal.realLo + iter * stepNum;
            loopEnv = loopEnv.set(lv, FloatErrorValue.const(iterVal, "float64"));
            for (const bs of s.body) {
              if (bs.kind === "assign") {
                const tName =
                  bs.target.type === "var"
                    ? bs.target.name.toUpperCase()
                    : bs.target.type === "array"
                      ? bs.target.name.toUpperCase()
                      : bs.target.type === "state"
                        ? bs.target.array.toUpperCase()
                        : `$${bs.target.portName.toUpperCase()}`;
                const vp = getVarPrec(tName);
                if (vp === "integer") continue;
                const tPrec: FloatPrecision = vp === "float32" ? "float32" : "float64";
                const propagated = exprContainsVarWithNanOrInf(bs.expr, loopEnv);
                const ev = evalExpr(bs.expr, loopEnv, tPrec).castTo(tPrec);
                loopEnv = loopEnv.set(tName, ev);
                if (iter === trips - 1) {
                  checkAssignedValue(tName, tPrec, ev, bs.line ?? s.line ?? 1, propagated, {
                    prevRealCenter: beforeCenters.get(tName) ?? 0,
                    trips,
                  });
                }
              } else {
                loopEnv = stepStmtList([bs], loopEnv, trips);
              }
            }
          }
          cur = loopEnv;
        } else {
          // Sample 8 iterations to measure per-step error & real growth, then extrapolate `trips`
          const sampleN = 8;
          let sampleEnv = cur.clone();
          const initialVals = new Map<string, FloatErrorValue>();
          for (const k of sampleEnv.keys()) initialVals.set(k, sampleEnv.get(k));
          for (let iter = 0; iter < sampleN; iter++) {
            sampleEnv = sampleEnv.set(lv, FloatErrorValue.const(sVal.realLo + iter * stepNum, "float64"));
            sampleEnv = stepStmtList(s.body, sampleEnv, 1);
          }
          for (const bs of s.body) {
            if (bs.kind !== "assign" || bs.target.type !== "var") continue;
            const tName = bs.target.name.toUpperCase();
            const vp = getVarPrec(tName);
            if (vp === "integer") continue;
            const tPrec: FloatPrecision = vp === "float32" ? "float32" : "float64";
            const initV = initialVals.get(tName);
            const afterV = sampleEnv.get(tName);
            if (initV && initV.hasFiniteRealRange() && afterV.hasFiniteRealRange()) {
              const dErr = Math.max(0, afterV.maxAbsError - initV.maxAbsError) / sampleN;
              const dRealLo = (afterV.realLo - initV.realLo) / sampleN;
              const dRealHi = (afterV.realHi - initV.realHi) / sampleN;
              const projLo = initV.realLo + dRealLo * trips;
              const projHi = initV.realHi + dRealHi * trips;
              const projErr = initV.maxAbsError + dErr * trips;
              const projVal = FloatErrorValue.interval(
                Math.min(projLo, projHi),
                Math.max(projLo, projHi),
                tPrec,
                projErr,
              );
              sampleEnv = sampleEnv.set(tName, projVal);
              checkAssignedValue(tName, tPrec, projVal, bs.line ?? s.line ?? 1, false, {
                prevRealCenter: initV.realCenter,
                trips,
              });
            }
          }
          cur = sampleEnv;
        }
      }
    }
    return cur;
  };

  stepStmtList(stmts, env);
  return { findings, checks };
}

function analyzeFortranUnitAnnotations(
  source: string,
  stmts: readonly FortranStmt[],
): { findings: FortranUnitMismatchFinding[]; checks: RTECheckResult[] } {
  const unitDecls = new Map<string, string>();
  const rawLines = source.split(/\r?\n/);
  const findings: FortranUnitMismatchFinding[] = [];
  const checks: RTECheckResult[] = [];
  let nextInstId = 55000;

  for (let i = 0; i < rawLines.length; i++) {
    const lineText = rawLines[i] ?? "";
    const m = /!@\s*unit\s*\(([^)]+)\)\s*=\s*(.+)$/i.exec(lineText);
    if (!m?.[1] || !m[2]) continue;
    const unitSpec = m[2].trim();
    const parsed = parseUnitDimension(unitSpec);
    for (const rawVar of m[1].split(",")) {
      const vUpper = rawVar.trim().toUpperCase();
      if (!vUpper) continue;
      if (!parsed) {
        const msg = `Invalid unit specification '${unitSpec}' in !@ unit annotation for '${rawVar.trim()}' on line ${i + 1}.`;
        findings.push({ code: "F_VERIFY_UNIT_MISMATCH", line: i + 1, target: vUpper, message: msg });
        checks.push({
          instId: nextInstId++,
          category: "math_domain",
          verdict: "definite_bug",
          description: `[F_VERIFY_UNIT_MISMATCH] ${msg}`,
          astNodeId: i + 1,
        });
      } else {
        unitDecls.set(vUpper, unitSpec);
      }
    }
  }

  if (unitDecls.size === 0) {
    return { findings, checks };
  }

  const exprToUnitString = (expr: FortranExpr): { text: string; vars: string[] } | null => {
    switch (expr.kind) {
      case "number":
        return { text: String(expr.value), vars: [] };
      case "var":
        return { text: expr.name.toUpperCase(), vars: [expr.name.toUpperCase()] };
      case "unary": {
        const inner = exprToUnitString(expr.expr);
        if (!inner) return null;
        return { text: expr.op === "-" ? `(-(${inner.text}))` : inner.text, vars: inner.vars };
      }
      case "binary": {
        const l = exprToUnitString(expr.left);
        const r = exprToUnitString(expr.right);
        if (!l || !r) return null;
        if (expr.op !== "+" && expr.op !== "-" && expr.op !== "*" && expr.op !== "/" && expr.op !== "^") {
          return null;
        }
        return {
          text: `(${l.text} ${expr.op} ${r.text})`,
          vars: [...l.vars, ...r.vars],
        };
      }
      case "math": {
        const fn = expr.func.toLowerCase();
        if (expr.args.length === 1) {
          const a0 = exprToUnitString(expr.args[0]!);
          if (!a0) return null;
          return { text: `${fn}(${a0.text})`, vars: a0.vars };
        }
        return null;
      }
      default:
        return null;
    }
  };

  const equations: { target: string; expr: string; line: number }[] = [];
  const collectEqs = (list: readonly FortranStmt[]): void => {
    for (const s of list) {
      if (s.kind === "assign" && s.target.type === "var") {
        const tUpper = s.target.name.toUpperCase();
        const rhs = exprToUnitString(s.expr);
        if (rhs && (unitDecls.has(tUpper) || rhs.vars.some((v) => unitDecls.has(v)))) {
          if (rhs.vars.every((v) => unitDecls.has(v))) {
            equations.push({ target: tUpper, expr: rhs.text, line: s.line ?? 1 });
          }
        }
      } else if (s.kind === "if") {
        collectEqs(s.thenBody);
        if (s.elseBody) collectEqs(s.elseBody);
      } else if (s.kind === "do" || s.kind === "doWhile") {
        collectEqs(s.body);
      }
    }
  };
  collectEqs(stmts);

  if (equations.length === 0) {
    return { findings, checks };
  }

  const dimResult = verifyDimensionalConsistency(unitDecls, equations);
  for (const mm of dimResult.mismatches) {
    if (mm.code === "DIM_MISMATCH") {
      findings.push({
        code: "F_VERIFY_UNIT_MISMATCH",
        line: mm.line,
        target: mm.target,
        ...(mm.expected ? { expected: mm.expected } : {}),
        ...(mm.actual ? { actual: mm.actual } : {}),
        message: mm.message,
      });
      checks.push({
        instId: nextInstId++,
        category: "math_domain",
        verdict: "definite_bug",
        description: `[F_VERIFY_UNIT_MISMATCH] ${mm.message}`,
        astNodeId: mm.line,
      });
    }
  }

  return { findings, checks };
}
function toChcExprNode(expr: FortranExpr): ExprNode | null {
  switch (expr.kind) {
    case "number":
      return { kind: "const", value: expr.value };
    case "var":
      return { kind: "var", name: expr.name.toLowerCase() };
    case "unary": {
      const inner = toChcExprNode(expr.expr);
      return inner && expr.op === "-" ? { kind: "neg", child: inner } : inner;
    }
    case "binary": {
      const l = toChcExprNode(expr.left);
      const r = toChcExprNode(expr.right);
      if (!l || !r) return null;
      if (expr.op === "+") return { kind: "add", left: l, right: r };
      if (expr.op === "-") return { kind: "sub", left: l, right: r };
      if (expr.op === "*") return { kind: "mul", left: l, right: r };
      return null;
    }
    default:
      return null;
  }
}

interface LoopTransitionInfo {
  readonly loopVar: string;
  readonly vars: string[];
  readonly initScalars: ReadonlyMap<string, number>;
  readonly startVal?: number | undefined;
  readonly endVal?: number | undefined;
  readonly endVar?: string | undefined;
  readonly stepVal: number;
  readonly counters: Array<{ name: string; initVal?: number | undefined; delta: number; line: number }>;
  readonly boundInitConstraints: NonlinearConstraint[];
  readonly boundTransitionConstraints: NonlinearConstraint[];
  readonly startLine: number;
  readonly endLine: number;
}

function collectLoopTransitionInfos(
  stmts: readonly FortranStmt[],
  initialState: ReducedProductState,
): LoopTransitionInfo[] {
  const infos: LoopTransitionInfo[] = [];
  const initScalars = new Map<string, number>();

  for (const [k, iv] of initialState.intervals.entries()) {
    if (iv.isConstant() && Number.isFinite(iv.low)) {
      initScalars.set(k.toLowerCase(), iv.low);
    }
  }

  for (const stmt of stmts) {
    if (stmt.kind === "assign" && stmt.target.type === "var" && stmt.expr.kind === "number") {
      initScalars.set(stmt.target.name.toLowerCase(), stmt.expr.value);
      continue;
    }
    if (stmt.kind !== "do") continue;

    const lv = stmt.loopVar.toLowerCase();
    const vars = new Set<string>([lv]);
    const boundInitConstraints: NonlinearConstraint[] = [];
    const boundTransitionConstraints: NonlinearConstraint[] = [];

    const startVal =
      stmt.startExpr.kind === "number"
        ? stmt.startExpr.value
        : stmt.startExpr.kind === "var"
          ? initScalars.get(stmt.startExpr.name.toLowerCase())
          : undefined;
    const stepVal = stmt.stepExpr && stmt.stepExpr.kind === "number" ? stmt.stepExpr.value : 1;

    let endVal: number | undefined;
    let endVar: string | undefined;
    if (stmt.endExpr.kind === "number") {
      endVal = stmt.endExpr.value;
    } else if (stmt.endExpr.kind === "var") {
      endVar = stmt.endExpr.name.toLowerCase();
      vars.add(endVar);
      const boundConst = initScalars.get(endVar);
      if (boundConst !== undefined) {
        boundInitConstraints.push({ expr: { kind: "var", name: endVar }, rel: "==", rhs: boundConst });
      } else {
        const iv = getStateInterval(initialState, stmt.endExpr.name);
        if (iv && Number.isFinite(iv.low) && Number.isFinite(iv.high)) {
          boundInitConstraints.push({ expr: { kind: "var", name: endVar }, rel: ">=", rhs: iv.low });
          boundInitConstraints.push({ expr: { kind: "var", name: endVar }, rel: "<=", rhs: iv.high });
        }
      }
      boundTransitionConstraints.push({
        expr: { kind: "sub", left: { kind: "var", name: `${endVar}_prime` }, right: { kind: "var", name: endVar } },
        rel: "==",
        rhs: 0,
      });
    }

    const counters: Array<{ name: string; initVal?: number | undefined; delta: number; line: number }> = [];
    const bodyWriteCounts = new Map<string, number>();
    let maxBodyLine = stmt.line ?? 1;
    for (const bs of stmt.body) {
      if (bs.line && bs.line > maxBodyLine) maxBodyLine = bs.line;
      if (bs.kind === "assign" && bs.target.type === "var") {
        const tv = bs.target.name.toLowerCase();
        bodyWriteCounts.set(tv, (bodyWriteCounts.get(tv) ?? 0) + 1);
      }
    }
    for (const bs of stmt.body) {
      if (bs.kind !== "assign" || bs.target.type !== "var" || bs.expr.kind !== "binary") continue;
      const tv = bs.target.name.toLowerCase();
      if ((bodyWriteCounts.get(tv) ?? 0) !== 1) continue;
      if (
        (bs.expr.op === "+" || bs.expr.op === "-") &&
        bs.expr.left.kind === "var" &&
        bs.expr.left.name.toLowerCase() === tv &&
        bs.expr.right.kind === "number"
      ) {
        const delta = bs.expr.op === "+" ? bs.expr.right.value : -bs.expr.right.value;
        vars.add(tv);
        counters.push({ name: tv, initVal: initScalars.get(tv), delta, line: bs.line ?? stmt.line ?? 1 });
      }
    }

    infos.push({
      loopVar: lv,
      vars: Array.from(vars),
      initScalars: new Map(initScalars),
      startVal,
      endVal,
      endVar,
      stepVal,
      counters,
      boundInitConstraints,
      boundTransitionConstraints,
      startLine: stmt.line ?? 1,
      endLine: maxBodyLine,
    });
  }

  return infos;
}

function substituteCoupledVarsInExpr(
  expr: ExprNode,
  aliases: ReadonlyMap<string, { targetVar: string; offset: number }>,
): ExprNode {
  switch (expr.kind) {
    case "var": {
      const al = aliases.get(expr.name);
      if (!al) return expr;
      if (al.offset === 0) return { kind: "var", name: al.targetVar };
      return {
        kind: "add",
        left: { kind: "var", name: al.targetVar },
        right: { kind: "const", value: al.offset },
      };
    }
    case "const":
      return expr;
    case "neg":
    case "sqr":
    case "sqrt":
    case "sin":
    case "cos":
      return { kind: expr.kind, child: substituteCoupledVarsInExpr(expr.child, aliases) };
    case "add":
    case "sub":
    case "mul":
    case "div":
    case "pow":
      return {
        kind: expr.kind,
        left: substituteCoupledVarsInExpr(expr.left, aliases),
        right: substituteCoupledVarsInExpr(expr.right, aliases),
      };
    case "call":
      return {
        kind: "call",
        fn: expr.fn,
        args: expr.args.map((a) => substituteCoupledVarsInExpr(a, aliases)),
      };
    default:
      return expr;
  }
}

function buildLoopConstraintsForAlarm(
  loop: LoopTransitionInfo,
  alarmLine: number,
  rawSafety: readonly NonlinearConstraint[],
): {
  variables: string[];
  initConstraints: NonlinearConstraint[];
  transitionConstraints: NonlinearConstraint[];
  safetyCondition: NonlinearConstraint[];
} | null {
  if (loop.startVal === undefined) return null;
  const initConstraints: NonlinearConstraint[] = [...loop.boundInitConstraints];
  const transitionConstraints: NonlinearConstraint[] = [...loop.boundTransitionConstraints];
  const vars = new Set<string>([loop.loopVar]);
  if (loop.endVar) vars.add(loop.endVar);

  // If the alarm is inside the loop body, Inv models the state at the alarm line across iterations 1..N:
  //   - initial iteration: loopVar = startVal, and any counter updated *before* alarmLine has already stepped once.
  //   - transition from iteration i to i+1 only occurs while loopVar <= end - stepVal.
  // If the alarm is after the loop, Inv models pre-step states from 0 iterations to N iterations.
  const isInsideLoop = alarmLine >= loop.startLine && alarmLine <= loop.endLine;

  initConstraints.push({ expr: { kind: "var", name: loop.loopVar }, rel: "==", rhs: loop.startVal });
  transitionConstraints.push({
    expr: {
      kind: "sub",
      left: { kind: "var", name: `${loop.loopVar}_prime` },
      right: { kind: "var", name: loop.loopVar },
    },
    rel: "==",
    rhs: loop.stepVal,
  });

  const guardOffset = isInsideLoop ? -loop.stepVal : 0;
  if (loop.endVal !== undefined) {
    transitionConstraints.push({
      expr: { kind: "var", name: loop.loopVar },
      rel: "<=",
      rhs: loop.endVal + guardOffset,
    });
  } else if (loop.endVar !== undefined) {
    transitionConstraints.push({
      expr: {
        kind: "sub",
        left: { kind: "var", name: loop.loopVar },
        right: { kind: "var", name: loop.endVar },
      },
      rel: "<=",
      rhs: guardOffset,
    });
  }

  const aliases = new Map<string, { targetVar: string; offset: number }>();
  for (const c of loop.counters) {
    if (c.initVal !== undefined) {
      const firstVal = isInsideLoop && c.line < alarmLine ? c.initVal + c.delta : c.initVal;
      if (c.delta === loop.stepVal) {
        aliases.set(c.name, { targetVar: loop.loopVar, offset: firstVal - loop.startVal });
        continue;
      }
      vars.add(c.name);
      initConstraints.push({ expr: { kind: "var", name: c.name }, rel: "==", rhs: firstVal });
      transitionConstraints.push({
        expr: {
          kind: "sub",
          left: { kind: "var", name: `${c.name}_prime` },
          right: { kind: "var", name: c.name },
        },
        rel: "==",
        rhs: c.delta,
      });
    }
  }

  const safetyCondition: NonlinearConstraint[] = rawSafety.map((sc) => ({
    expr: substituteCoupledVarsInExpr(sc.expr, aliases),
    rel: sc.rel,
    rhs: sc.rhs,
  }));

  return {
    variables: Array.from(vars),
    initConstraints,
    transitionConstraints,
    safetyCondition,
  };
}

function findCheckExprOnLine(
  stmts: readonly FortranStmt[],
  line: number,
  category: RTECheckResult["category"],
  arrayBounds: ReadonlyMap<string, { lower: number; upper: number }[]>,
): NonlinearConstraint[] | null {
  const visitExpr = (expr: FortranExpr): NonlinearConstraint[] | null => {
    if (category === "array_out_of_bounds" && expr.kind === "arrayAccess") {
      const bounds = arrayBounds.get(expr.name.toUpperCase());
      const sub0 = expr.subscripts[0];
      if (bounds && bounds[0] && sub0?.kind === "index") {
        const node = toChcExprNode(sub0.expr);
        if (node) {
          return [
            { expr: node, rel: ">=", rhs: bounds[0].lower },
            { expr: node, rel: "<=", rhs: bounds[0].upper },
          ];
        }
      }
    }
    if (category === "division_by_zero" && expr.kind === "binary" && expr.op === "/") {
      const node = toChcExprNode(expr.right);
      if (node) {
        return [{ expr: node, rel: ">=", rhs: 1 }];
      }
    }
    if (category === "math_domain" && expr.kind === "math" && expr.func === "sqrt" && expr.args[0]) {
      const node = toChcExprNode(expr.args[0]);
      if (node) {
        return [{ expr: node, rel: ">=", rhs: 0 }];
      }
    }
    if (expr.kind === "unary") return visitExpr(expr.expr);
    if (expr.kind === "binary") return visitExpr(expr.left) ?? visitExpr(expr.right);
    if (expr.kind === "math") {
      for (const a of expr.args) {
        const r = visitExpr(a);
        if (r) return r;
      }
    }
    return null;
  };

  const visitList = (list: readonly FortranStmt[]): NonlinearConstraint[] | null => {
    for (const s of list) {
      if (s.line === line) {
        if (s.kind === "assign") {
          if (category === "array_out_of_bounds" && s.target.type === "array") {
            const bounds = arrayBounds.get(s.target.name.toUpperCase());
            const sub0 = s.target.subscripts[0];
            if (bounds && bounds[0] && sub0?.kind === "index") {
              const node = toChcExprNode(sub0.expr);
              if (node) {
                return [
                  { expr: node, rel: ">=", rhs: bounds[0].lower },
                  { expr: node, rel: "<=", rhs: bounds[0].upper },
                ];
              }
            }
          }
          const r = visitExpr(s.expr);
          if (r) return r;
        }
      }
      if (s.kind === "do") {
        const r = visitList(s.body);
        if (r) return r;
      } else if (s.kind === "if") {
        const r = visitList(s.thenBody) ?? (s.elseBody ? visitList(s.elseBody) : null);
        if (r) return r;
      }
    }
    return null;
  };

  return visitList(stmts);
}

const fortranReportMemoByFingerprint = new Map<string, FortranVerificationReport>();

function buildFortranCacheSalt(options: FortranVerificationOptions): string {
  return JSON.stringify({
    inputBounds: options.inputBounds ?? null,
    numRealStates: options.numRealStates ?? null,
    numIntStates: options.numIntStates ?? null,
    moduleConstants: options.moduleConstants ?? null,
    enableCegarRefinement: options.enableCegarRefinement ?? true,
    enableArrayAliasing: options.enableArrayAliasing ?? true,
    enableUdmSafety: options.enableUdmSafety ?? true,
    udmKind: options.udmKind ?? "auto",
    psseCapacities: options.psseCapacities ?? null,
    pscadCapacities: options.pscadCapacities ?? null,
    precisionLossRelThreshold: options.precisionLossRelThreshold ?? null,
  });
}

/**
 * Runs both Abstract Interpretation (`GenericCFG` + `FixpointSolver`) with `AiCegarRefiner`,
 * multi-D/strided/COMMON-EQUIVALENCE array aliasing verification, PSS/E & PSCAD UDM safety
 * auditing, and DAE BLT Reachability on a Fortran source file.
 * Memoizes unchanged source buffers via `computeSourceFingerprint` and `getSharedVerificationProofCache`
 * unless `options.useProofCache === false`.
 */
export function verifyFortranSource(
  source: string,
  options: FortranVerificationOptions = {},
): FortranVerificationReport {
  const canUseCache =
    options.useProofCache !== false &&
    options.onCallSite === undefined &&
    options.summaries === undefined &&
    options.externalUnits === undefined &&
    options.subroutineOutputIntervals === undefined;

  if (!canUseCache) {
    return verifyFortranSourceUncached(source, options);
  }

  const fingerprint = computeSourceFingerprint(source, buildFortranCacheSalt(options));
  const cache = getSharedVerificationProofCache();
  let computedFresh = false;
  let freshReport: FortranVerificationReport | undefined;

  cache.getOrCompute(fingerprint, "fortran_verify", () => {
    computedFresh = true;
    const report = verifyFortranSourceUncached(source, options);
    freshReport = report;
    fortranReportMemoByFingerprint.set(fingerprint, report);

    const enclosures: Record<string, { lo: number; hi: number; name: string }> = {};
    for (const [k, iv] of Object.entries(report.variableIntervals)) {
      if (Number.isFinite(iv.low) && Number.isFinite(iv.high)) {
        enclosures[k] = { lo: iv.low, hi: iv.high, name: k };
      }
    }

    return {
      status: report.isCertifiedSafe ? ("CERTIFIED_SAFE" as const) : ("FALSIFIED" as const),
      invariantOrCertificate: report.formattedSummary,
      intervalEnclosures: enclosures,
      rigor: "float-sound" as const,
      domain: "formal_proof" as const,
      identifier: `Fortran::${report.routineName}`,
    };
  });

  if (computedFresh && freshReport) {
    return { ...freshReport, cacheHit: false };
  }

  const memoized = fortranReportMemoByFingerprint.get(fingerprint);
  if (memoized) {
    return { ...memoized, cacheHit: true };
  }

  const recomputed = verifyFortranSourceUncached(source, options);
  fortranReportMemoByFingerprint.set(fingerprint, recomputed);
  return { ...recomputed, cacheHit: false };
}

function verifyFortranSourceUncached(
  source: string,
  options: FortranVerificationOptions = {},
): FortranVerificationReport {
  const prep = preprocessFortranSegment(source);
  const hasDirectives = /^\s*#/m.test(source) || /\$#DIM/i.test(source);
  const cleanSource = hasDirectives ? prep.lines.join("\n") : source;
  const moduleAst = parseFortranModule(cleanSource);
  const mainUnit = moduleAst.entryUnit;
  const sig = mainUnit ? mainUnit.signature : extractFortranSignature(source);
  const stmts = mainUnit && mainUnit.stmts.length > 0 ? mainUnit.stmts : parseFortranScript(cleanSource);

  const numRealStates = options.numRealStates ?? Math.max(prep.numRealStates, 16);
  const numIntStates = options.numIntStates ?? Math.max(prep.numIntStates, 16);

  const allConstants: Record<string, number> = {
    ...moduleAst.moduleConstants,
    ...sig.constants,
    ...(options.moduleConstants ?? {}),
  };

  // Run multi-D arbitrary-lower-bound, strided slice, and COMMON/EQUIVALENCE verifier
  const arrayAliasing =
    options.enableArrayAliasing !== false
      ? verifyFortranArraysAndAliasing(cleanSource, {
          inputBounds: options.inputBounds,
          moduleConstants: allConstants,
        })
      : undefined;

  const cfg = buildFortranCFG(stmts);
  let initialState = ReducedProductState.top(32);

  // Seed module constants & main signature constants
  if (options.moduleConstants) {
    for (const [k, v] of Object.entries(options.moduleConstants)) {
      initialState = setStateInterval(initialState, k, NumericalInterval.const(v));
    }
  }
  for (const [k, v] of Object.entries(moduleAst.moduleConstants)) {
    initialState = setStateInterval(initialState, k, NumericalInterval.const(v));
  }
  for (const [k, v] of Object.entries(sig.constants)) {
    initialState = setStateInterval(initialState, k, NumericalInterval.const(v));
  }

  // Seed array segments from unit declarations (preferring symbolic/arbitrary bounds when resolved)
  initialState = seedArraysFromSignature(initialState, sig);

  // Seed inputs (and any dummy args explicitly bounded by options.inputBounds)
  for (const inp of sig.inputs) {
    const custom =
      options.inputBounds?.[inp] ??
      options.inputBounds?.[inp.toLowerCase()] ??
      options.inputBounds?.[inp.toUpperCase()];
    if (custom) {
      initialState = setStateInterval(initialState, inp, new NumericalInterval(custom[0], custom[1]));
    } else {
      initialState = setStateInterval(initialState, inp, defaultInputInterval(inp));
    }
  }
  if (options.inputBounds) {
    for (const arg of sig.args) {
      if (sig.inputs.some((i) => i.toLowerCase() === arg.toLowerCase())) continue;
      const custom =
        options.inputBounds[arg] ?? options.inputBounds[arg.toLowerCase()] ?? options.inputBounds[arg.toUpperCase()];
      if (custom) {
        initialState = setStateInterval(initialState, arg, new NumericalInterval(custom[0], custom[1]));
      }
    }
  }

  // Seed referenced ports
  for (const port of prep.referencedPorts) {
    const custom = options.inputBounds?.[port] ?? options.inputBounds?.[`$${port}`];
    const iv = custom ? new NumericalInterval(custom[0], custom[1]) : defaultInputInterval(port);
    initialState = setStateInterval(initialState, `$${port}`, iv);
    initialState = setStateInterval(initialState, port, iv);
  }

  const arrayBounds = new Map<string, { lower: number; upper: number }[]>();
  if (sig.arrays) {
    for (const [k, spec] of Object.entries(sig.arrays)) {
      arrayBounds.set(k.toUpperCase(), spec.dims);
    }
  }

  // Override symbolic array bounds where ast.ts fell back to upper=1
  if (arrayAliasing) {
    const unitUpper = sig.name.toUpperCase();
    for (const arrDecl of arrayAliasing.arrays) {
      if (arrDecl.unitName.toUpperCase() !== unitUpper && arrDecl.unitName !== "main") continue;
      const hasSymbolicDim = arrDecl.dims.some(
        (d) =>
          (d.upperConst === undefined && d.upperExpr !== ":" && d.upperExpr !== "*") ||
          (d.lowerConst !== undefined && d.lowerConst !== 1),
      );
      if (hasSymbolicDim && !arrDecl.allocatable) {
        const resolvedDims = arrDecl.dims.map((d) => ({
          lower: Number.isFinite(d.lowerBound.low) ? Math.trunc(d.lowerBound.low) : 1,
          upper: Number.isFinite(d.upperBound.high) ? Math.trunc(d.upperBound.high) : 100,
        }));
        arrayBounds.set(arrDecl.upperName, resolvedDims);
        initialState = setArraySegment(initialState, arrDecl.upperName, arrDecl.segment.clone());
      }
    }
  }

  const ctx: VerificationContext = {
    numRealStates,
    numIntStates,
    moduleAst,
    externalUnits: options.externalUnits,
    summaries: options.summaries,
    subroutineOutputIntervals: options.subroutineOutputIntervals,
    onCallSite: options.onCallSite,
    arrayBounds,
    callStack: new Set([sig.name.toUpperCase()]),
  };

  const { transferFn, edgeTransferFn } = createFortranTransferFunctions(ctx);
  const baseThresholds = [-100, -1, 0, 1, 10, 100, 1000, 1e7];
  const solver = new FixpointSolver(cfg, transferFn, baseThresholds, 20, edgeTransferFn);
  let summary = solver.solve(initialState);

  // Stage 1a-refinement: AiCegarRefiner loop-bound refinement when potential_bug checks remain
  let cegarRefinement: FortranVerificationReport["cegarRefinement"];
  if (options.enableCegarRefinement !== false && summary.potentialBugCount > 0) {
    const loopInfos = collectLoopTransitionInfos(stmts, initialState);
    if (loopInfos.length > 0) {
      const maxLoopEnd = loopInfos.reduce(
        (mx, l) => Math.max(mx, l.endVal !== undefined && Number.isFinite(l.endVal) ? Math.abs(l.endVal) : 16),
        16,
      );
      const refiner = new AiCegarRefiner({
        maxCegarIterations: 6,
        maxFrames: Math.max(16, Math.min(128, Math.ceil(maxLoopEnd) + 8)),
        baseThresholds,
      });
      const cegarReport = refiner.refineWithThresholds(
        {
          cfg,
          transferFn,
          edgeTransferFn,
          initialState,
          thresholds: baseThresholds,
        },
        (check): AiCfgAlarmSpec | null => {
          if (check.verdict !== "potential_bug" || check.astNodeId === undefined) return null;
          const safety = findCheckExprOnLine(stmts, check.astNodeId, check.category, arrayBounds);
          if (!safety || safety.length === 0) return null;
          const loop = loopInfos.find((l) => l.startLine <= check.astNodeId!) ?? loopInfos[loopInfos.length - 1]!;
          const loopChc = buildLoopConstraintsForAlarm(loop, check.astNodeId, safety);
          if (!loopChc || loopChc.initConstraints.length === 0 || loopChc.transitionConstraints.length === 0)
            return null;
          return {
            id: `fortran_alarm_${check.instId}`,
            instId: check.instId,
            kind:
              check.category === "division_by_zero"
                ? "div_by_zero"
                : check.category === "array_out_of_bounds"
                  ? "array_oob"
                  : "assertion",
            nodeId: `line_${check.astNodeId}`,
            line: check.astNodeId,
            message: check.description,
            variables: loopChc.variables,
            initConstraints: loopChc.initConstraints,
            transitionConstraints: loopChc.transitionConstraints,
            safetyCondition: loopChc.safetyCondition,
          };
        },
      );

      if (cegarReport.outcomes.length > 0) {
        const outcomeByInstId = new Map<number, AiCegarAlarmOutcome>();
        const outcomeByLine = new Map<number, AiCegarAlarmOutcome>();
        for (const oc of cegarReport.outcomes) {
          if (oc.instId !== undefined) outcomeByInstId.set(oc.instId, oc);
          if (oc.alarmId.startsWith("line_")) {
            const ln = Number(oc.alarmId.slice(5));
            if (Number.isFinite(ln)) outcomeByLine.set(ln, oc);
          }
        }
        const refinedChecks = cegarReport.refinedChecks.map((chk) => {
          const oc =
            outcomeByInstId.get(chk.instId) ??
            (chk.astNodeId !== undefined ? outcomeByLine.get(chk.astNodeId) : undefined);
          if (oc?.counterexample && !chk.witnessValues) {
            const strWitness: Record<string, string> = {};
            for (const [k, v] of Object.entries(oc.counterexample)) {
              strWitness[k] = String(v);
            }
            return { ...chk, witnessValues: strWitness };
          }
          return chk;
        });
        let provenSafeCount = 0;
        let definiteBugCount = 0;
        let potentialBugCount = 0;
        for (const chk of refinedChecks) {
          if (chk.verdict === "proven_safe") provenSafeCount++;
          else if (chk.verdict === "definite_bug") definiteBugCount++;
          else if (chk.verdict === "potential_bug") potentialBugCount++;
        }
        summary = {
          ...(cegarReport.refinedSummary ?? summary),
          checks: refinedChecks,
          provenSafeCount,
          definiteBugCount,
          potentialBugCount,
        };
        cegarRefinement = {
          dischargedCount: cegarReport.dischargedCount,
          witnessedCount: cegarReport.witnessedCount,
          secondAiPassTriggered: cegarReport.secondAiPassTriggered,
          extractedThresholds: cegarReport.extractedThresholds,
          outcomes: cegarReport.outcomes,
        };
      }
    }
  }

  // Reconcile TVPI/Congruence array-aliasing proofs against any remaining FixpointSolver potential_bug checks
  if (arrayAliasing) {
    const safeLinesFromAliasing = new Set<number>();
    const bugLinesFromAliasing = new Set<number>();
    for (const ac of arrayAliasing.checks) {
      if (ac.astNodeId === undefined) continue;
      if (ac.verdict === "definite_bug" || ac.verdict === "potential_bug") {
        bugLinesFromAliasing.add(ac.astNodeId);
      } else if (ac.verdict === "proven_safe") {
        safeLinesFromAliasing.add(ac.astNodeId);
      }
    }
    const reconciledChecks = summary.checks.map((chk) => {
      if (
        chk.verdict === "potential_bug" &&
        chk.category === "array_out_of_bounds" &&
        chk.astNodeId !== undefined &&
        safeLinesFromAliasing.has(chk.astNodeId) &&
        !bugLinesFromAliasing.has(chk.astNodeId)
      ) {
        return {
          ...chk,
          verdict: "proven_safe" as const,
          description: `${chk.description} [TVPI/Congruence proved safe]`,
        };
      }
      return chk;
    });
    let provenSafeCount = 0;
    let definiteBugCount = 0;
    let potentialBugCount = 0;
    for (const chk of reconciledChecks) {
      if (chk.verdict === "proven_safe") provenSafeCount++;
      else if (chk.verdict === "definite_bug") definiteBugCount++;
      else if (chk.verdict === "potential_bug") potentialBugCount++;
    }
    summary = {
      ...summary,
      checks: reconciledChecks,
      provenSafeCount,
      definiteBugCount,
      potentialBugCount,
    };
  }

  // Extract exit variable intervals & array segment summaries
  const variableIntervals: Record<string, { low: number; high: number }> = {};
  const arraySummaries: Record<
    string,
    { dimensions: { low: number; high: number }[]; elementInterval: { low: number; high: number } }
  > = {};
  let convergedExitState: ReducedProductState | undefined;

  for (const exitId of cfg.exitBlockIds) {
    const exitState = summary.blockExitStates.get(exitId);
    if (exitState) {
      convergedExitState = convergedExitState ?? exitState;
      for (const [k, iv] of exitState.intervals.entries()) {
        if (!iv.isBottom() && !iv.isTop()) {
          variableIntervals[k] = { low: iv.low, high: iv.high };
        }
      }
      for (const [arrName, seg] of exitState.arraySegments.entries()) {
        const dims = (seg.dimensions ?? [seg.length]).map((d) => ({ low: d.low, high: d.high }));
        const elemIv = seg.universalSummary;
        arraySummaries[arrName.toLowerCase()] = {
          dimensions: dims,
          elementInterval: {
            low: elemIv.isBottom() ? 0 : elemIv.low,
            high: elemIv.isBottom() ? 0 : elemIv.high,
          },
        };
      }
    }
  }

  // Optional Stage 2: DAE Arena + BLT Reachability for equations / SD(i) derivatives
  let daeReachability: FortranVerificationReport["daeReachability"];
  try {
    const builder = new DAEBuilder();
    const lowered = lowerFortranToDae(builder, prep.lines, sig.name);
    if (lowered.equationCount > 0) {
      const blt = performBltTransformationArena(builder);
      const engine = new DaeBltReachabilityEngine(builder, {
        stateVars: new Set(lowered.stateVarIndices),
        timeHorizon: 1.0,
      });
      const reach = engine.verify(blt);
      daeReachability = {
        equationCount: lowered.equationCount,
        stateCount: lowered.stateVarIndices.length,
        isFullyCertified: reach.isFullyCertified,
        algebraicLoopsCount: reach.algebraicLoopsCount,
        singularLoopsCount: reach.singularLoopsCount,
      };
    }
  } catch {
    // Non-DAE procedural construct; skip DAE reachability summary
  }

  // Stage 1b: Fortran MemoryStoreState checks (ALLOCATABLE lifecycle, INTENT(INOUT) aliasing, implicit SAVE, INTENT(OUT))
  const memoryChecks = analyzeFortranMemoryAndContracts(source);

  // Stage 1c: PSS/E & PSCAD UDM safety audit + ExternalRoutineContract / RelationalFunctionSummary
  const udmSafety =
    options.enableUdmSafety !== false
      ? verifyFortranUdmSafety(cleanSource, {
          udmKind: options.udmKind,
          inputBounds: options.inputBounds,
          psseCapacities: options.psseCapacities,
          pscadCapacities: options.pscadCapacities,
          precisionLossRelThreshold: options.precisionLossRelThreshold,
          relationalState: convergedExitState,
        })
      : undefined;

  // Stage 1d: FloatErrorDomain rounding/NaN/Inf & !@ unit(...) dimensional consistency
  const floatAnalysis = analyzeFortranFloatErrors(cleanSource, stmts, sig, options);
  const unitAnalysis = analyzeFortranUnitAnnotations(source, stmts);

  // Merge non-duplicate checks from arrayAliasing, udmSafety, floatAnalysis, and unitAnalysis
  const seenCheckKey = new Set<string>(
    [...summary.checks, ...memoryChecks].map((c) => `${c.astNodeId ?? 0}:${c.category}`),
  );
  const extraExtensionChecks: RTECheckResult[] = [];
  const pushExtraCheck = (c: RTECheckResult) => {
    if (c.verdict !== "definite_bug" && c.verdict !== "potential_bug") return;
    const tagMatch = /^\[([A-Z0-9_]+)\]/.exec(c.description);
    const key = tagMatch?.[1] ? `${c.astNodeId ?? 0}:${tagMatch[1]}` : `${c.astNodeId ?? 0}:${c.category}`;
    if (c.category === "array_out_of_bounds" && seenCheckKey.has(key)) return;
    if (tagMatch?.[1] && seenCheckKey.has(key)) return;
    if (c.description.includes("implicit SAVE") && memoryChecks.some((m) => m.description.includes("Implicit SAVE"))) {
      return;
    }
    seenCheckKey.add(key);
    extraExtensionChecks.push(c);
  };

  if (arrayAliasing) {
    for (const c of arrayAliasing.checks) pushExtraCheck(c);
  }
  if (udmSafety) {
    for (const c of udmSafety.checks) pushExtraCheck(c);
  }
  for (const c of floatAnalysis.checks) pushExtraCheck(c);
  for (const c of unitAnalysis.checks) pushExtraCheck(c);

  const allChecks: RTECheckResult[] = [...summary.checks, ...memoryChecks, ...extraExtensionChecks];
  let extraDefinite = 0;
  let extraPotential = 0;
  for (const c of [...memoryChecks, ...extraExtensionChecks]) {
    if (c.verdict === "definite_bug") extraDefinite++;
    else if (c.verdict === "potential_bug") extraPotential++;
  }
  const definiteBugCount = summary.definiteBugCount + extraDefinite;
  const potentialBugCount = summary.potentialBugCount + extraPotential;

  const isCertifiedSafe =
    definiteBugCount === 0 &&
    potentialBugCount === 0 &&
    (daeReachability ? daeReachability.singularLoopsCount === 0 : true);

  const intervalLines = Object.entries(variableIntervals)
    .map(([k, v]) => `${k} ∈ [${Number(v.low.toPrecision(4))}, ${Number(v.high.toPrecision(4))}]`)
    .join(", ");

  const formattedSummary = [
    `Fortran Verification [${sig.name}]: ${isCertifiedSafe ? "CERTIFIED SAFE" : "ISSUES DETECTED"}`,
    `Checks: ${summary.provenSafeCount} proven safe, ${definiteBugCount} definite bugs, ${potentialBugCount} potential bugs`,
    intervalLines ? `Enclosures: ${intervalLines}` : "",
    daeReachability
      ? `DAE BLT: ${daeReachability.equationCount} eqs, ${daeReachability.stateCount} states, ${daeReachability.algebraicLoopsCount} loops`
      : "",
  ]
    .filter(Boolean)
    .join(" | ");

  return {
    routineName: sig.name,
    isCertifiedSafe,
    provenSafeCount: summary.provenSafeCount,
    definiteBugCount,
    potentialBugCount,
    deadCodeBlockCount: summary.deadCodeBlockCount,
    checks: allChecks,
    variableIntervals,
    arraySummaries,
    daeReachability,
    ...(arrayAliasing !== undefined ? { arrayAliasing } : {}),
    ...(udmSafety !== undefined ? { udmSafety } : {}),
    floatErrorFindings: floatAnalysis.findings,
    unitFindings: unitAnalysis.findings,
    ...(cegarRefinement !== undefined ? { cegarRefinement } : {}),
    ...(udmSafety !== undefined
      ? { routineContract: udmSafety.contract, relationalSummary: udmSafety.relationalSummary }
      : {}),
    formattedSummary,
  };
}

/**
 * Analyzes Fortran source using `MemoryStoreState` for:
 *   - `ALLOCATABLE` / `POINTER` use-before-allocate, use-after-deallocate, and double-deallocate
 *   - Illegal actual-argument aliasing in `CALL sub(x, x)` via `MemoryStoreState.findAliasOverlap`
 *   - Implicit `SAVE` hazard on initialized local variables (`REAL :: x = 0.0`)
 *   - Unassigned `INTENT(OUT)` dummy arguments
 */
export function analyzeFortranMemoryAndContracts(source: string): RTECheckResult[] {
  const checks: RTECheckResult[] = [];
  let nextInstId = 10000;

  const lines = source.split(/\r?\n/);

  // Pre-scan same-file subroutine/function parameter intents for alias & assignment precision
  const sameFileIntents = new Map<string, ("in" | "out" | "inout" | undefined)[]>();
  {
    let scanName: string | null = null;
    let scanParams: string[] = [];
    let scanMap = new Map<string, "in" | "out" | "inout">();
    for (const raw of lines) {
      const stripped = raw.replace(/!.*$/, "").trim();
      if (!stripped) continue;
      const hdr =
        /^\s*(?:(?:PURE|ELEMENTAL|RECURSIVE|REAL(?:\([^)]*\))?|INTEGER(?:\([^)]*\))?|DOUBLE\s+PRECISION|LOGICAL)\s+)*(?:SUBROUTINE|FUNCTION)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(([^)]*)\))?/i.exec(
          stripped,
        );
      if (hdr && !/^\s*END\b/i.test(stripped)) {
        scanName = hdr[1]!.toUpperCase();
        scanParams = (hdr[2] ?? "")
          .split(",")
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean);
        scanMap = new Map();
        continue;
      }
      if (/^\s*END(?:\s+(?:SUBROUTINE|FUNCTION))?\b/i.test(stripped)) {
        if (scanName) {
          sameFileIntents.set(
            scanName,
            scanParams.map((p) => scanMap.get(p)),
          );
          scanName = null;
        }
        continue;
      }
      if (scanName && /::/.test(stripped)) {
        const [attrPart, rhsPart] = stripped.split("::");
        let intent: "in" | "out" | "inout" | undefined;
        if (/\bINTENT\s*\(\s*IN\s*OUT\s*\)/i.test(attrPart ?? "")) intent = "inout";
        else if (/\bINTENT\s*\(\s*OUT\s*\)/i.test(attrPart ?? "")) intent = "out";
        else if (/\bINTENT\s*\(\s*IN\s*\)/i.test(attrPart ?? "")) intent = "in";
        if (intent && rhsPart) {
          for (const part of rhsPart.split(",")) {
            const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
            if (m) scanMap.set(m[1]!.toUpperCase(), intent);
          }
        }
      }
    }
  }

  let mem = MemoryStoreState.top();
  const allocatables = new Set<string>();
  const intentInVars = new Set<string>();
  const intentOutVars = new Set<string>();
  const assignedVars = new Set<string>();
  const implicitSaveCandidates: { name: string; line: number }[] = [];
  let insideRoutine = false;

  interface AllocIfFrame {
    guardVar?: string | undefined;
    negated: boolean;
    savedState: MemoryStoreState;
    thenExitState?: MemoryStoreState | undefined;
    inElse: boolean;
  }
  const ifStack: AllocIfFrame[] = [];

  const flushUnitChecks = (): void => {
    for (const cand of implicitSaveCandidates) {
      if (assignedVars.has(cand.name.toUpperCase())) {
        checks.push({
          instId: nextInstId++,
          category: "uninitialized_read",
          verdict: "potential_bug",
          description: `Implicit SAVE hazard on line ${cand.line}: local variable '${cand.name}' is initialized in its declaration and mutated, creating persistent non-reentrant SAVE state across calls.`,
        });
      }
    }
    for (const outVar of intentOutVars) {
      if (!assignedVars.has(outVar)) {
        checks.push({
          instId: nextInstId++,
          category: "uninitialized_read",
          verdict: "definite_bug",
          description: `INTENT(OUT) dummy argument '${outVar}' is never assigned in the subroutine.`,
        });
      }
    }
    mem = MemoryStoreState.top();
    allocatables.clear();
    intentInVars.clear();
    intentOutVars.clear();
    assignedVars.clear();
    implicitSaveCandidates.length = 0;
    ifStack.length = 0;
  };

  const processAllocStatement = (stmt: string, lineNo: number, tempAliveVar?: string): void => {
    const prevAlive = tempAliveVar ? mem.locations.get(`alloc:${tempAliveVar}`)?.liveness : undefined;
    if (tempAliveVar && allocatables.has(tempAliveVar)) {
      mem = mem.allocLocation(`alloc:${tempAliveVar}`, "heap", { liveness: "alive" });
    }

    const allocMatch = /^\s*ALLOCATE\s*\((.+)\)\s*$/i.exec(stmt);
    if (allocMatch) {
      let argList = allocMatch[1]!.trim();
      const dcol = argList.indexOf("::");
      if (dcol !== -1) argList = argList.slice(dcol + 2).trim();
      const parts: string[] = [];
      let cur = "";
      let depth = 0;
      for (let ci = 0; ci < argList.length; ci++) {
        const ch = argList[ci]!;
        if (ch === "(") depth++;
        else if (ch === ")") depth = Math.max(0, depth - 1);
        else if (ch === "," && depth === 0) {
          if (cur.trim()) parts.push(cur.trim());
          cur = "";
          continue;
        }
        cur += ch;
      }
      if (cur.trim()) parts.push(cur.trim());
      for (const part of parts) {
        if (/^(?:STAT|ERRMSG|SOURCE|MOLD)\s*=/i.test(part)) continue;
        const m = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
        if (!m?.[1]) continue;
        const v = m[1].toUpperCase();
        if (allocatables.has(v)) {
          mem = mem.allocLocation(`alloc:${v}`, "heap", { liveness: "alive" });
          assignedVars.add(v);
        }
      }
      return;
    }

    const deallocMatch = /^\s*DEALLOCATE\s*\((.+)\)\s*$/i.exec(stmt);
    if (deallocMatch) {
      const argList = deallocMatch[1]!;
      for (const part of argList.split(",")) {
        const nameMatch = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
        if (nameMatch) {
          const v = nameMatch[1]!.toUpperCase();
          if (allocatables.has(v)) {
            const loc = mem.locations.get(`alloc:${v}`);
            if (loc?.liveness === "unallocated" || loc?.liveness === "freed") {
              checks.push({
                instId: nextInstId++,
                category: "double_free",
                verdict: "definite_bug",
                description: `Invalid/double DEALLOCATE of '${v}' on line ${lineNo} (current state: ${loc.liveness}).`,
              });
            } else {
              const ptr = mem.readSlot(`stack:${v}`);
              mem = mem.freePointer(ptr).state;
            }
          }
        }
      }
      if (tempAliveVar && prevAlive && tempAliveVar !== deallocMatch[1]!.trim().toUpperCase()) {
        mem = mem.allocLocation(`alloc:${tempAliveVar}`, "heap", { liveness: prevAlive });
      }
      return;
    }

    const upperStmt = stmt.toUpperCase();
    const assignMatch = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\([^)]*\))?\s*=(?!=)/.exec(stmt);
    if (assignMatch) {
      assignedVars.add(assignMatch[1]!.toUpperCase());
    }

    const callMatch = /^\s*CALL\s+([A-Za-z_][A-Za-z0-9_]*)\s*\((.+)\)\s*$/i.exec(stmt);
    if (callMatch) {
      const callee = callMatch[1]!;
      const calleeUpper = callee.toUpperCase();
      const args = callMatch[2]!.split(",").map((a) => a.trim().toUpperCase());

      if (calleeUpper === "MOVE_ALLOC" && args.length >= 2) {
        const fromV = args[0]!;
        const toV = args[1]!;
        if (allocatables.has(fromV)) {
          const ptr = mem.readSlot(`stack:${fromV}`);
          mem = mem.freePointer(ptr).state;
        }
        if (allocatables.has(toV)) {
          mem = mem.allocLocation(`alloc:${toV}`, "heap", { liveness: "alive" });
        }
        assignedVars.add(toV);
        return;
      }

      const calleeParamIntents = sameFileIntents.get(calleeUpper);
      for (let idx = 0; idx < args.length; idx++) {
        const a = args[idx]!;
        if (/^[A-Z_][A-Z0-9_]*$/.test(a)) {
          const pIntent = calleeParamIntents?.[idx];
          if (pIntent !== "in") {
            assignedVars.add(a);
          }
        }
      }

      const argPtrs = args.map((a) => (/^[A-Z_][A-Z0-9_]*$/.test(a) ? ptrTo(`arg:${a}`) : null));
      for (let aIdx = 0; aIdx < argPtrs.length; aIdx++) {
        for (let bIdx = aIdx + 1; bIdx < argPtrs.length; bIdx++) {
          const argName = args[aIdx]!;
          const pA = argPtrs[aIdx];
          const pB = argPtrs[bIdx];
          if (!pA || !pB || mem.findAliasOverlap(pA, pB).length === 0) continue;
          // Legal in Fortran when actual arg is INTENT(IN) or both formal positions are INTENT(IN)
          if (intentInVars.has(argName)) continue;
          if (calleeParamIntents && calleeParamIntents[aIdx] === "in" && calleeParamIntents[bIdx] === "in") {
            continue;
          }
          checks.push({
            instId: nextInstId++,
            category: "alias_violation",
            verdict: "potential_bug",
            description: `Potential Fortran dummy-argument aliasing in CALL ${callee}(...) on line ${lineNo}: actual argument '${argName}' passed to multiple positions.`,
          });
        }
      }
      return;
    }

    // Strip inquiry intrinsics (ALLOCATED(v), SIZE(v), LBOUND(v), UBOUND(v), SHAPE(v)) before deref checks
    const strippedInquiries = upperStmt.replace(
      /\b(?:ALLOCATED|SIZE|LBOUND|UBOUND|SHAPE|ASSOCIATED)\s*\([^)]*\)/g,
      " ",
    );
    for (const v of allocatables) {
      const re = new RegExp(`\\b${v}\\b`, "i");
      if (re.test(strippedInquiries)) {
        const ptr = mem.readSlot(`stack:${v}`);
        const check = mem.derefRead(ptr);
        if (check.mayBeFreed || check.mayBeUnallocated) {
          checks.push({
            instId: nextInstId++,
            category: "use_after_free",
            verdict: "definite_bug",
            description: `Access to ${check.mayBeFreed ? "deallocated" : "unallocated"} ALLOCATABLE/POINTER '${v}' on line ${lineNo}.`,
          });
        }
      }
    }

    if (tempAliveVar && prevAlive && allocatables.has(tempAliveVar)) {
      const curLiveness = mem.locations.get(`alloc:${tempAliveVar}`)?.liveness;
      if (curLiveness === "alive") {
        mem = mem.allocLocation(`alloc:${tempAliveVar}`, "heap", { liveness: prevAlive });
      }
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const stripped = raw.replace(/!.*$/, "").trim();
    if (!stripped) continue;

    if (
      /^\s*(?:(?:PURE|ELEMENTAL|RECURSIVE|REAL(?:\([^)]*\))?|INTEGER(?:\([^)]*\))?|DOUBLE\s+PRECISION|LOGICAL)\s+)*(?:SUBROUTINE|FUNCTION|PROGRAM)\b/i.test(
        stripped,
      )
    ) {
      if (insideRoutine) flushUnitChecks();
      insideRoutine = true;
      continue;
    }
    if (/^\s*END\s*(?:SUBROUTINE|FUNCTION|PROGRAM)\b/i.test(stripped)) {
      flushUnitChecks();
      insideRoutine = false;
      continue;
    }
    if (/^\s*END\s+MODULE\b/i.test(stripped) || /^\s*CONTAINS\b/i.test(stripped)) {
      if (insideRoutine) flushUnitChecks();
      insideRoutine = false;
      continue;
    }

    // 1. Track ALLOCATABLE / POINTER declarations
    if (/::/.test(stripped) && /\b(?:ALLOCATABLE|POINTER)\b/i.test(stripped)) {
      const [attrPart, rhs = ""] = stripped.split("::");
      const isIntentOut = /\bINTENT\s*\(\s*OUT\s*\)/i.test(attrPart ?? "");
      const isIntentIn = /\bINTENT\s*\(\s*IN\s*\)/i.test(attrPart ?? "");
      for (const part of rhs.split(",")) {
        const nameMatch = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
        if (nameMatch) {
          const v = nameMatch[1]!.toUpperCase();
          allocatables.add(v);
          if (isIntentOut) intentOutVars.add(v);
          if (isIntentIn) intentInVars.add(v);
          mem = mem
            .allocLocation(`alloc:${v}`, "heap", { liveness: isIntentIn ? "alive" : "unallocated" })
            .writeSlot(`stack:${v}`, ptrTo(`alloc:${v}`, undefined, NumericalInterval.ZERO, false));
        }
      }
      continue;
    }

    // 2. Track INTENT(IN) / INTENT(OUT) / PARAMETER declarations
    if (/::/.test(stripped) && /\b(?:INTENT|PARAMETER)\b/i.test(stripped)) {
      const [attrPart = "", rhs = ""] = stripped.split("::");
      const isIntentOut = /\bINTENT\s*\(\s*OUT\s*\)/i.test(attrPart);
      const isIntentIn = /\bINTENT\s*\(\s*IN\s*\)/i.test(attrPart) || /\bPARAMETER\b/i.test(attrPart);
      if (isIntentOut || isIntentIn) {
        for (const part of rhs.split(",")) {
          const nameMatch = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
          if (nameMatch) {
            const v = nameMatch[1]!.toUpperCase();
            if (isIntentOut) intentOutVars.add(v);
            if (isIntentIn) intentInVars.add(v);
          }
        }
        continue;
      }
    }

    // 3. Implicit SAVE hazard: local variable initialized in declaration without PARAMETER or SAVE
    if (
      insideRoutine &&
      /::/.test(stripped) &&
      !/\b(?:PARAMETER|SAVE|INTENT)\b/i.test(stripped) &&
      /^\s*(?:REAL|DOUBLE\s+PRECISION|INTEGER|LOGICAL|COMPLEX|CHARACTER)\b/i.test(stripped)
    ) {
      const rhs = stripped.split("::")[1] ?? "";
      for (const initMatch of rhs.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)/g)) {
        implicitSaveCandidates.push({ name: initMatch[1]!, line: i + 1 });
      }
      continue;
    }

    // 4. Track IF (ALLOCATED(x)|ASSOCIATED(x)) / IF (.NOT. ALLOCATED(x)|ASSOCIATED(x)) block & inline guards
    const blockIfMatch = /^\s*IF\s*\((.*)\)\s*THEN\s*$/i.exec(stripped);
    if (blockIfMatch) {
      const cond = blockIfMatch[1]!;
      const notAlloc = /^\s*\.NOT\.\s*(?:ALLOCATED|ASSOCIATED)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*$/i.exec(cond);
      const posAlloc = /^\s*(?:ALLOCATED|ASSOCIATED)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*$/i.exec(cond);
      const savedState = mem;
      if (posAlloc) {
        const gv = posAlloc[1]!.toUpperCase();
        if (allocatables.has(gv)) {
          mem = mem.allocLocation(`alloc:${gv}`, "heap", { liveness: "alive" });
        }
        ifStack.push({ guardVar: gv, negated: false, savedState, inElse: false });
      } else if (notAlloc) {
        const gv = notAlloc[1]!.toUpperCase();
        if (allocatables.has(gv)) {
          mem = mem.allocLocation(`alloc:${gv}`, "heap", { liveness: "unallocated" });
        }
        ifStack.push({ guardVar: gv, negated: true, savedState, inElse: false });
      } else {
        ifStack.push({ negated: false, savedState, inElse: false });
      }
      continue;
    }

    if (/^\s*ELSE\b/i.test(stripped)) {
      const top = ifStack[ifStack.length - 1];
      if (top) {
        top.thenExitState = mem;
        top.inElse = true;
        mem = top.savedState;
        if (top.guardVar && allocatables.has(top.guardVar)) {
          mem = mem.allocLocation(`alloc:${top.guardVar}`, "heap", {
            liveness: top.negated ? "alive" : "unallocated",
          });
        }
      }
      continue;
    }

    if (/^\s*(?:END\s*IF|ENDIF)\b/i.test(stripped)) {
      const top = ifStack.pop();
      if (top) {
        const thenState = top.inElse ? (top.thenExitState ?? top.savedState) : mem;
        const elseState = top.inElse ? mem : top.savedState;
        // Merge liveness conservatively for guarded allocatables
        for (const v of allocatables) {
          const l1 = thenState.locations.get(`alloc:${v}`)?.liveness;
          const l2 = elseState.locations.get(`alloc:${v}`)?.liveness;
          if (l1 === "alive" || l2 === "alive") {
            mem = mem.allocLocation(`alloc:${v}`, "heap", { liveness: "alive" });
          }
        }
      }
      continue;
    }

    // Inline IF (ALLOCATED(x)|ASSOCIATED(x)) <stmt> or IF (.NOT. ALLOCATED(x)|ASSOCIATED(x)) <stmt>
    const inlineIfMatch = /^\s*IF\s*\(([^)]*(?:\([^)]*\)[^)]*)?)\)\s*(.+)$/i.exec(stripped);
    if (inlineIfMatch) {
      const cond = inlineIfMatch[1]!;
      const action = inlineIfMatch[2]!;
      const posAlloc = /^\s*(?:ALLOCATED|ASSOCIATED)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*$/i.exec(cond);
      const notAlloc = /^\s*\.NOT\.\s*(?:ALLOCATED|ASSOCIATED)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*$/i.exec(cond);
      if (posAlloc) {
        const gv = posAlloc[1]!.toUpperCase();
        processAllocStatement(action, i + 1, gv);
        continue;
      }
      if (notAlloc) {
        processAllocStatement(action, i + 1);
        continue;
      }
      processAllocStatement(action, i + 1);
      continue;
    }

    processAllocStatement(stripped, i + 1);
  }

  flushUnitChecks();
  return checks;
}

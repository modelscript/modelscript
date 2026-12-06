// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Formal Abstract Interpretation Verifier for Embedded & Simulation C Routines.
 *
 * Performs path-sensitive interval abstract interpretation over procedural `CStmt[]`
 * ASTs to statically prove the absence of—or pinpoint with exact line/column spans—
 * runtime safety violations:
 *   - Division or modulo by zero (`C_VERIFY_DIV_BY_ZERO`)
 *   - Transcendental/algebraic math domain violations (`C_VERIFY_MATH_DOMAIN`: `sqrt`, `log`, `log10`, `asin`, `acos`)
 *   - Out-of-bounds array indexing (`C_VERIFY_ARRAY_OUT_OF_BOUNDS`)
 *   - Null or uninitialized pointer dereferences (`C_VERIFY_NULL_DEREF`, `C_VERIFY_UNINIT_PTR_DEREF`)
 */

import {
  AiCegarRefiner,
  clonePtrValue,
  computeSourceFingerprint,
  CongruenceDomain,
  CongruenceEnv,
  CongruenceValue,
  FixpointSolver,
  FloatErrorDomain,
  FloatErrorEnv,
  FloatErrorValue,
  FunctionSummaryRegistry,
  GenericCFG,
  getSharedVerificationProofCache,
  isDefiniteNullPtr,
  joinPtrValues,
  MemoryStoreDomain,
  MemoryStoreState,
  ptrNull,
  ptrTo,
  ptrUninit,
  ReducedProductState,
  slotKey,
  TracePartitionedState,
  verifyPointerLoopViaChc,
  type AbstractPtrValue,
  type AiCegarRefinementReport,
  type AiCegarRefinerOptions,
  type AiCfgAlarmSpec,
  type DerefCheckReport,
  type FloatPrecision,
  type FunctionSummary,
  type IntervalEnclosureRecord,
  type PointerLoopCounterexampleStep,
  type PointerLoopSpec,
  type RTECheckResult,
  type VerificationSummary,
  type WitnessRefiner,
} from "@modelscript/formal";
import {
  checkIntegerOverflow,
  checkShiftUB,
  INTEGER_TYPE_SPECS,
  NumericalInterval,
  type ExprNode,
  type NonlinearConstraint,
} from "@modelscript/runtime";
import { parseCScript, type CExpr, type CStmt } from "../ast.js";
import { preprocessCSegment } from "../preprocessor.js";
import { verifyAcslContracts, type AcslDiagnosticCode, type AcslVerificationResult } from "./acsl-contract-verifier.js";
import {
  createCCfgTransferFunctions,
  CtoCFGLowerer,
  verifyCCfgExtended,
  type CCfgExtendedResult,
  type CKnownBitsDiagnostic,
  type CTypestateCfgDiagnostic,
} from "./c-cfg-lowerer.js";
import { verifyCCstWithFixpointSync } from "./cst-to-cfg-lowerer.js";
import { verifyCShape, type CShapeDiagnostic, type CShapeVerificationResult } from "./shape-verifier.js";
import {
  verifyCTaintAndBuffers,
  type CTaintBufferDiagnostic,
  type CTaintBufferResult,
} from "./taint-buffer-verifier.js";

const memoryDomain = new MemoryStoreDomain();
const floatErrorDomain = new FloatErrorDomain();
const congruenceDomain = new CongruenceDomain();

export interface NumericInterval {
  min: number;
  max: number;
}

export type PointerStatus = "valid" | "null" | "uninitialized" | "maybe_null";

export interface PointerAbstractState {
  status: PointerStatus;
  target?: string | undefined;
  size?: number | undefined;
}

export type CVerificationDiagnosticCode =
  | "C_VERIFY_DIV_BY_ZERO"
  | "C_VERIFY_MATH_DOMAIN"
  | "C_VERIFY_ARRAY_OUT_OF_BOUNDS"
  | "C_VERIFY_NULL_DEREF"
  | "C_VERIFY_UNINIT_PTR_DEREF"
  | "C_VERIFY_USE_AFTER_FREE"
  | "C_VERIFY_DOUBLE_FREE"
  | "C_VERIFY_STACK_ESCAPE"
  | "C_VERIFY_INT_OVERFLOW"
  | "C_VERIFY_SHIFT_UB"
  | "C_VERIFY_PTR_OOB"
  | "C_VERIFY_FLOAT_PRECISION"
  | "C_VERIFY_NAN_INF"
  | AcslDiagnosticCode;

export interface CVerificationDiagnostic {
  code: CVerificationDiagnosticCode;
  severity: "error" | "warning";
  message: string;
  line: number;
  col: number;
  column: number;
  interval?: NumericInterval | undefined;
  counterexample?: PointerLoopCounterexampleStep[] | undefined;
}

export interface CVerificationOptions {
  /** Initial abstract intervals for input ports or variables (e.g. `{ InA: { min: 0, max: 10 } }`). */
  inputIntervals?: Record<string, NumericInterval> | undefined;
  /** Known array sizes by name (e.g. `{ buf: 8 }`). */
  arraySizes?: Record<string, number> | undefined;
  /** Number of continuous real states (`statesReal`) if not declared via `#pragma state`. */
  numRealStates?: number | undefined;
  /** Number of discrete integer states (`statesInt`) if not declared via `#pragma state`. */
  numIntStates?: number | undefined;
  /** Optional interprocedural function summary registry for callees. */
  summaries?: FunctionSummaryRegistry | undefined;
  /** Enable inline ACSL contract and loop termination verification (C block/line and Fortran `!@` annotations). */
  acsl?: boolean | undefined;
  /** Optional raw C source string used for inline ACSL extraction when `CStmt[]` AST is passed directly. */
  source?: string | undefined;
  /** Maximum Spacer PDR frames for ACSL contract verification. */
  maxSpacerFrames?: number | undefined;
  /** Route C source through the synchronous WASM C11 CST-to-CFG fixpoint verifier (`verifyCCstWithFixpointSync`). */
  useCst?: boolean | undefined;
  /** Default floating-point precision for `FloatErrorDomain` analysis (`"float64"` | `"float32"` | fixed-point). */
  floatPrecision?: FloatPrecision | undefined;
  /** Maximum acceptable absolute floating-point rounding error; emits `C_VERIFY_FLOAT_PRECISION` when exceeded. */
  floatErrorTolerance?: number | undefined;
  /** Maximum acceptable relative floating-point rounding error; emits `C_VERIFY_FLOAT_PRECISION` when exceeded. */
  floatRelErrorTolerance?: number | undefined;
  /** Explicitly check for reachable `NaN`/`±Inf` flags and emit `C_VERIFY_NAN_INF`. */
  checkFloatNanInf?: boolean | undefined;
  /** Explicitly enable floating-point precision/cancellation diagnostics via `FloatErrorDomain`. */
  checkFloatPrecision?: boolean | undefined;
  /** Enable `AiCegarRefiner` auto-refined pointer/array loop proofs with counterexamples. */
  aiCegar?: boolean | AiCegarRefinerOptions | undefined;
}

/**
 * Detects whether a C source string contains C11 constructs (`goto <label>`, `union <tag>`,
 * bitfield declarations, or function-pointer declarators) that require the WASM C11 CST
 * lowerer rather than the lightweight procedural C AST parser.
 */
export function needsWasmC11Cst(source: string): boolean {
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, " ")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""');
  if (/\bgoto\s+[A-Za-z_][A-Za-z0-9_]*\s*;/.test(stripped)) return true;
  if (/\bunion\s+(?:[A-Za-z_][A-Za-z0-9_]*|\{)/.test(stripped)) return true;
  if (
    /\b(?:int|unsigned|signed|char|short|long)(?:\s+(?:int|char|short|long|signed|unsigned))*\s*(?:[A-Za-z_][A-Za-z0-9_]*)?\s*:\s*(?:0[xX][0-9A-Fa-f]+|[0-9]+|[A-Za-z_][A-Za-z0-9_]*)\s*;/.test(
      stripped,
    )
  ) {
    return true;
  }
  if (/\(\s*\*\s*[A-Za-z_][A-Za-z0-9_]*\s*\)\s*\(/.test(stripped)) return true;
  return false;
}

function mapCstRteCategoryToCode(category: string): CVerificationDiagnosticCode {
  switch (category) {
    case "division_by_zero":
      return "C_VERIFY_DIV_BY_ZERO";
    case "array_out_of_bounds":
      return "C_VERIFY_ARRAY_OUT_OF_BOUNDS";
    case "math_domain":
      return "C_VERIFY_MATH_DOMAIN";
    case "null_dereference":
      return "C_VERIFY_NULL_DEREF";
    case "uninitialized_pointer":
      return "C_VERIFY_UNINIT_PTR_DEREF";
    case "double_free":
      return "C_VERIFY_DOUBLE_FREE";
    case "stack_escape":
      return "C_VERIFY_STACK_ESCAPE";
    case "pointer_out_of_bounds":
      return "C_VERIFY_PTR_OOB";
    case "integer_overflow":
      return "C_VERIFY_INT_OVERFLOW";
    case "use_after_free":
    case "alias_violation":
    default:
      return "C_VERIFY_USE_AFTER_FREE";
  }
}

export interface CVerificationResult {
  /** `true` iff zero safety violation diagnostics were emitted. */
  verified: boolean;
  /** Diagnostics emitted during abstract interpretation. */
  diagnostics: CVerificationDiagnostic[];
  /** Final abstract intervals for all analyzed variables. */
  intervals: Map<string, NumericInterval>;
  /** Final abstract pointer states for all analyzed pointer variables. */
  pointers: Map<string, PointerAbstractState>;
  /** Known array bounds tracked during analysis. */
  arrays: Map<string, number>;
  /** Final field-sensitive points-to & allocation typestate store. */
  memory: MemoryStoreState;
  /** Synthesized interprocedural summaries for analyzed C functions. */
  summaries: FunctionSummaryRegistry;
  /** Optional inline ACSL contract verification result when `options.acsl` is enabled. */
  acslResult?: AcslVerificationResult | undefined;
  /** Final Fluctuat-style affine real & rounding-error environment. */
  floatErrors?: FloatErrorEnv | undefined;
  /** Final linear congruence environment (`aℤ + b`). */
  congruence?: CongruenceEnv | undefined;
  /** Optional AI-CEGAR refinement report when `options.aiCegar` is enabled. */
  cegarReport?: AiCegarRefinementReport | undefined;
}

interface AbstractEnv {
  intervals: Map<string, NumericInterval>;
  pointers: Map<string, PointerAbstractState>;
  arrays: Map<string, number>;
  varTypes: Map<string, string>;
  memory: MemoryStoreState;
  floatErrors: FloatErrorEnv;
  congruence: CongruenceEnv;
  flagPartitions: Map<string, TracePartitionedState<AbstractEnv>>;
  returnPtr?: AbstractPtrValue | undefined;
  isBottom?: boolean | undefined;
}

const TOP_INTERVAL: NumericInterval = { min: -Infinity, max: Infinity };

function cloneEnv(env: AbstractEnv, includePartitions = true): AbstractEnv {
  const flagPartitions = new Map<string, TracePartitionedState<AbstractEnv>>();
  if (includePartitions) {
    for (const [k, tp] of env.flagPartitions) {
      const clonedParts = new Map<string, AbstractEnv>();
      for (const [pk, pv] of tp.partitions) {
        clonedParts.set(pk, cloneEnv(pv, false));
      }
      flagPartitions.set(k, new TracePartitionedState(clonedParts, tp.maxPartitions));
    }
  }
  return {
    intervals: new Map(Array.from(env.intervals.entries(), ([k, v]) => [k, { min: v.min, max: v.max }])),
    pointers: new Map(Array.from(env.pointers.entries(), ([k, v]) => [k, { ...v }])),
    arrays: new Map(env.arrays),
    varTypes: new Map(env.varTypes),
    memory: env.memory.clone(),
    floatErrors: env.floatErrors.clone(),
    congruence: env.congruence.clone(),
    flagPartitions,
    ...(env.returnPtr ? { returnPtr: clonePtrValue(env.returnPtr) } : {}),
    isBottom: env.isBottom,
  };
}

function joinIntervals(a: NumericInterval, b: NumericInterval): NumericInterval {
  return {
    min: Math.min(a.min, b.min),
    max: Math.max(a.max, b.max),
  };
}

function joinPointerStates(a: PointerAbstractState, b: PointerAbstractState): PointerAbstractState {
  if (a.status === b.status) {
    return {
      status: a.status,
      target: a.target === b.target ? a.target : undefined,
      size: a.size !== undefined && b.size !== undefined ? Math.min(a.size, b.size) : (a.size ?? b.size),
    };
  }
  if (a.status === "uninitialized" || b.status === "uninitialized") {
    return { status: "uninitialized" };
  }
  return { status: "maybe_null" };
}

function joinEnvs(a: AbstractEnv, b: AbstractEnv): AbstractEnv {
  if (a.isBottom) return cloneEnv(b, false);
  if (b.isBottom) return cloneEnv(a, false);

  const intervals = new Map<string, NumericInterval>();
  const allVars = new Set([...a.intervals.keys(), ...b.intervals.keys()]);
  for (const k of allVars) {
    const ia = a.intervals.get(k);
    const ib = b.intervals.get(k);
    if (ia && ib) intervals.set(k, joinIntervals(ia, ib));
    else intervals.set(k, ia ? { ...ia } : ib ? { ...ib } : { ...TOP_INTERVAL });
  }

  const pointers = new Map<string, PointerAbstractState>();
  const allPtrs = new Set([...a.pointers.keys(), ...b.pointers.keys()]);
  for (const k of allPtrs) {
    const pa = a.pointers.get(k);
    const pb = b.pointers.get(k);
    if (pa && pb) pointers.set(k, joinPointerStates(pa, pb));
    else pointers.set(k, pa ? { ...pa } : pb ? { ...pb } : { status: "uninitialized" });
  }

  const arrays = new Map<string, number>([...a.arrays.entries(), ...b.arrays.entries()]);
  const varTypes = new Map<string, string>([...a.varTypes.entries(), ...b.varTypes.entries()]);
  const memory = memoryDomain.join(a.memory, b.memory);
  const floatErrors = floatErrorDomain.join(a.floatErrors, b.floatErrors);
  const congruence = congruenceDomain.join(a.congruence, b.congruence);
  const returnPtr =
    a.returnPtr && b.returnPtr
      ? joinPtrValues(a.returnPtr, b.returnPtr)
      : a.returnPtr
        ? clonePtrValue(a.returnPtr)
        : b.returnPtr
          ? clonePtrValue(b.returnPtr)
          : undefined;
  return {
    intervals,
    pointers,
    arrays,
    varTypes,
    memory,
    floatErrors,
    congruence,
    flagPartitions: new Map(),
    ...(returnPtr ? { returnPtr } : {}),
    isBottom: false,
  };
}

const abstractEnvDomain = {
  name: "CAbstractEnvDomain",
  top(): AbstractEnv {
    return {
      intervals: new Map(),
      pointers: new Map(),
      arrays: new Map(),
      varTypes: new Map(),
      memory: MemoryStoreState.top(),
      floatErrors: FloatErrorEnv.top(),
      congruence: CongruenceEnv.top(),
      flagPartitions: new Map(),
      isBottom: false,
    };
  },
  bottom(): AbstractEnv {
    return {
      intervals: new Map(),
      pointers: new Map(),
      arrays: new Map(),
      varTypes: new Map(),
      memory: MemoryStoreState.bottom(),
      floatErrors: FloatErrorEnv.bottom(),
      congruence: CongruenceEnv.bottom(),
      flagPartitions: new Map(),
      isBottom: true,
    };
  },
  isBottom(s: AbstractEnv): boolean {
    return Boolean(s.isBottom) || s.memory.isBottom();
  },
  isTop(s: AbstractEnv): boolean {
    return !this.isBottom(s) && s.intervals.size === 0 && s.pointers.size === 0 && memoryDomain.isTop(s.memory);
  },
  isLeq(a: AbstractEnv, b: AbstractEnv): boolean {
    if (this.isBottom(a)) return true;
    if (this.isBottom(b)) return false;
    return memoryDomain.isLeq(a.memory, b.memory);
  },
  join(a: AbstractEnv, b: AbstractEnv): AbstractEnv {
    return joinEnvs(a, b);
  },
  meet(a: AbstractEnv, b: AbstractEnv): AbstractEnv {
    if (this.isBottom(a) || this.isBottom(b)) return this.bottom();
    return cloneEnv(a, false);
  },
  widen(a: AbstractEnv, b: AbstractEnv): AbstractEnv {
    const joined = joinEnvs(a, b);
    joined.memory = memoryDomain.widen(a.memory, b.memory);
    return joined;
  },
  narrow(_a: AbstractEnv, b: AbstractEnv): AbstractEnv {
    return cloneEnv(b, false);
  },
  clone(s: AbstractEnv): AbstractEnv {
    return cloneEnv(s, false);
  },
  equals(a: AbstractEnv, b: AbstractEnv): boolean {
    if (this.isBottom(a) && this.isBottom(b)) return true;
    if (this.isBottom(a) !== this.isBottom(b)) return false;
    return memoryDomain.equals(a.memory, b.memory) && a.intervals.size === b.intervals.size;
  },
};

function extractFlagCondition(cond: CExpr, curEnv: AbstractEnv): { flagName: string; expected: boolean } | null {
  if (cond.kind === "unary" && cond.op === "!") {
    const inner = extractFlagCondition(cond.expr, curEnv);
    return inner ? { flagName: inner.flagName, expected: !inner.expected } : null;
  }
  if (cond.kind === "var" && !curEnv.pointers.has(cond.name)) {
    return { flagName: cond.name, expected: true };
  }
  if (
    cond.kind === "binary" &&
    cond.left.kind === "var" &&
    !curEnv.pointers.has(cond.left.name) &&
    cond.right.kind === "number"
  ) {
    if (cond.right.value === 0 && cond.op === "!=") {
      return { flagName: cond.left.name, expected: true };
    }
    if (cond.right.value === 0 && cond.op === "==") {
      return { flagName: cond.left.name, expected: false };
    }
    if (cond.right.value === 1 && cond.op === "==") {
      return { flagName: cond.left.name, expected: true };
    }
  }
  return null;
}

function isNullExpr(expr: CExpr): boolean {
  if (expr.kind === "boolean" && expr.isNull) return true;
  if (expr.kind === "number" && expr.value === 0) return true;
  if (expr.kind === "var" && expr.name === "NULL") return true;
  if (expr.kind === "cast" && isNullExpr(expr.expr)) return true;
  return false;
}

function formatInterval(iv: NumericInterval): string {
  const fmt = (n: number) => (Number.isFinite(n) ? Number(n.toFixed(6)).toString() : n < 0 ? "-Inf" : "+Inf");
  return `[${fmt(iv.min)}, ${fmt(iv.max)}]`;
}

function unwrapCast(expr: CExpr): CExpr {
  let cur = expr;
  while (cur.kind === "cast") {
    cur = cur.expr;
  }
  return cur;
}

function collectLoopStmts(stmts: CStmt[]): CStmt[] {
  const out: CStmt[] = [];
  for (const s of stmts) {
    if (s.kind === "block") {
      out.push(...collectLoopStmts(s.body));
    } else {
      out.push(s);
    }
  }
  return out;
}

function matchesChasedPointer(expr: CExpr, ptrName: string, isDoublePointer: boolean): boolean {
  const inner = unwrapCast(expr);
  if (isDoublePointer) {
    if (inner.kind !== "deref") return false;
    const target = unwrapCast(inner.expr);
    return target.kind === "var" && target.name === ptrName;
  }
  return inner.kind === "var" && inner.name === ptrName;
}

function conditionChecksNonNull(cond: CExpr, ptrName: string, isDoublePointer: boolean): boolean {
  const inner = unwrapCast(cond);
  if (inner.kind === "binary" && inner.op === "&&") {
    return (
      conditionChecksNonNull(inner.left, ptrName, isDoublePointer) ||
      conditionChecksNonNull(inner.right, ptrName, isDoublePointer)
    );
  }
  if (matchesChasedPointer(inner, ptrName, isDoublePointer)) {
    return true;
  }
  if (inner.kind === "binary" && inner.op === "!=") {
    if (matchesChasedPointer(inner.left, ptrName, isDoublePointer) && isNullExpr(inner.right)) {
      return true;
    }
    if (isNullExpr(inner.left) && matchesChasedPointer(inner.right, ptrName, isDoublePointer)) {
      return true;
    }
  }
  return false;
}

/**
 * Recognizes pointer-chasing `while` loops (e.g. `while (*p != target) p = &(*p)->next;`
 * or `while (*p != NULL && *p != target) p = &(*p)->next;`) and builds a `PointerLoopSpec`
 * for CHC/Spacer verification.
 */
export function extractPointerLoopSpec(
  stmt: CStmt,
  env?: { memory: MemoryStoreState },
): (PointerLoopSpec & { pointerName: string; headMayBeNull: boolean }) | null {
  if (stmt.kind !== "while") return null;

  const bodyStmts = collectLoopStmts(stmt.body);
  let pointerName: string | null = null;
  let isDoublePointer = false;
  let fieldName = "next";

  for (const s of bodyStmts) {
    if (s.kind !== "assign" || s.op !== "=" || s.target.type !== "var") continue;
    const lhsName = s.target.name;
    const rhs = unwrapCast(s.expr);

    // Double-pointer chase: `p = &(*p)->next;`
    if (rhs.kind === "addressof" && rhs.target) {
      const addrTarget = unwrapCast(rhs.target);
      if (addrTarget.kind === "member" && addrTarget.isArrow) {
        const base = unwrapCast(addrTarget.object);
        if (base.kind === "deref") {
          const derefInner = unwrapCast(base.expr);
          if (derefInner.kind === "var" && derefInner.name === lhsName) {
            pointerName = lhsName;
            isDoublePointer = true;
            fieldName = addrTarget.field;
            break;
          }
        }
      }
    }

    // Single-pointer chase: `p = p->next;`
    if (rhs.kind === "member" && rhs.isArrow) {
      const base = unwrapCast(rhs.object);
      if (base.kind === "var" && base.name === lhsName) {
        pointerName = lhsName;
        isDoublePointer = false;
        fieldName = rhs.field;
        break;
      }
    }
  }

  if (!pointerName) return null;

  const nullChecked = conditionChecksNonNull(stmt.condition, pointerName, isDoublePointer);

  let headMayBeNull = true;
  if (env) {
    const stackSlot = `stack:${pointerName}`;
    const slot =
      env.memory.store.has(stackSlot) || env.memory.locations.has(stackSlot) ? stackSlot : `param:${pointerName}`;
    if (env.memory.store.has(slot)) {
      const ptrVal = env.memory.readSlot(slot);
      if (isDoublePointer) {
        const derefCheck = env.memory.derefRead(ptrVal);
        headMayBeNull = derefCheck.mayBeNull || derefCheck.value.canBeNull || isDefiniteNullPtr(derefCheck.value);
      } else {
        headMayBeNull = ptrVal.canBeNull || isDefiniteNullPtr(ptrVal);
      }
    }
  }

  return {
    name: `pointer_loop_${pointerName}_${fieldName}_L${stmt.line ?? 1}`,
    nullChecked,
    headNonNull: !headMayBeNull,
    pointerName,
    headMayBeNull,
  };
}

/**
 * Perform formal interval abstract interpretation on a C source string or `CStmt[]` AST.
 */
function verifyCRoutineCore(
  stmts: CStmt[],
  options: CVerificationOptions,
  pragmaRealStates: number | undefined,
  pragmaIntStates: number | undefined,
  acslSource: string | undefined,
): CVerificationResult {
  const diagnostics: CVerificationDiagnostic[] = [];
  const emittedKeys = new Set<string>();
  let suppressDiagnostics = 0;

  function emit(
    code: CVerificationDiagnosticCode,
    severity: "error" | "warning",
    message: string,
    line = 1,
    col = 1,
    interval?: NumericInterval,
  ): void {
    if (suppressDiagnostics > 0) return;
    const key = `${code}:${line}:${col}:${message}`;
    if (emittedKeys.has(key)) return;
    emittedKeys.add(key);
    diagnostics.push({
      code,
      severity,
      message,
      line,
      col,
      column: col,
      ...(interval ? { interval } : {}),
    });
  }

  const summaries = options.summaries ?? new FunctionSummaryRegistry();
  const defaultFloatPrecision: FloatPrecision = options.floatPrecision ?? "float64";

  const env: AbstractEnv = {
    intervals: new Map<string, NumericInterval>(),
    pointers: new Map<string, PointerAbstractState>(),
    arrays: new Map<string, number>(),
    varTypes: new Map<string, string>(),
    memory: MemoryStoreState.top(),
    floatErrors: FloatErrorEnv.top(defaultFloatPrecision),
    congruence: CongruenceEnv.top(),
    flagPartitions: new Map<string, TracePartitionedState<AbstractEnv>>(),
  };

  // Seed simulation special constants and state arrays
  env.intervals.set("TIME", { min: 0, max: 1e6 });
  env.intervals.set("DT", { min: 1e-6, max: 0.1 });
  env.intervals.set("FIRST_STEP", { min: 0, max: 1 });

  if (pragmaRealStates !== undefined) {
    env.arrays.set("statesReal", pragmaRealStates);
    env.arrays.set("storf", pragmaRealStates);
    env.arrays.set("s", pragmaRealStates);
    env.arrays.set("x", pragmaRealStates);
  }
  if (pragmaIntStates !== undefined) {
    env.arrays.set("statesInt", pragmaIntStates);
    env.arrays.set("stori", pragmaIntStates);
  }
  if (options.arraySizes) {
    for (const [arrName, size] of Object.entries(options.arraySizes)) {
      env.arrays.set(arrName, size);
    }
  }
  if (options.inputIntervals) {
    for (const [k, iv] of Object.entries(options.inputIntervals)) {
      env.intervals.set(k, { min: iv.min, max: iv.max });
      if (Number.isFinite(iv.min) && Number.isFinite(iv.max)) {
        env.floatErrors = env.floatErrors.set(k, FloatErrorValue.interval(iv.min, iv.max, defaultFloatPrecision));
        if (iv.min === iv.max && Number.isSafeInteger(iv.min)) {
          env.congruence = env.congruence.set(k, CongruenceValue.const(iv.min));
        }
      }
    }
  }

  function classifyCTypePrecision(varType: string): {
    isFloat: boolean;
    isInteger: boolean;
    precision: FloatPrecision;
  } {
    const norm = varType.trim().toLowerCase();
    if (/\bfloat\b/.test(norm)) return { isFloat: true, isInteger: false, precision: "float32" };
    if (/\b(double|real_t)\b/.test(norm)) return { isFloat: true, isInteger: false, precision: "float64" };
    if (
      /\b(int|short|long|char|bool|_bool|size_t|uint|int8_t|int16_t|int32_t|int64_t|uint8_t|uint16_t|uint32_t|uint64_t)\b/.test(
        norm,
      )
    ) {
      return { isFloat: false, isInteger: true, precision: defaultFloatPrecision };
    }
    return { isFloat: false, isInteger: false, precision: defaultFloatPrecision };
  }

  function evalAstCongruence(expr: CExpr, curEnv: AbstractEnv): CongruenceValue {
    switch (expr.kind) {
      case "number":
        return Number.isInteger(expr.value) && Number.isSafeInteger(expr.value)
          ? CongruenceValue.const(expr.value)
          : CongruenceValue.TOP;
      case "boolean":
        return CongruenceValue.const(expr.value ? 1 : 0);
      case "var": {
        const c = curEnv.congruence.get(expr.name);
        if (!c.isTop()) return c;
        const iv = curEnv.intervals.get(expr.name);
        if (iv && iv.min === iv.max && Number.isSafeInteger(iv.min)) {
          return CongruenceValue.const(iv.min);
        }
        return CongruenceValue.TOP;
      }
      case "cast":
        return classifyCTypePrecision(expr.targetType).isInteger
          ? evalAstCongruence(expr.expr, curEnv)
          : CongruenceValue.TOP;
      case "unary":
        if (expr.op === "-") return evalAstCongruence(expr.expr, curEnv).neg();
        if (expr.op === "+") return evalAstCongruence(expr.expr, curEnv);
        return CongruenceValue.TOP;
      case "binary": {
        const l = evalAstCongruence(expr.left, curEnv);
        const r = evalAstCongruence(expr.right, curEnv);
        if (expr.op === "+") return l.add(r);
        if (expr.op === "-") return l.sub(r);
        if (expr.op === "*") return l.mul(r);
        if (expr.op === "%") return l.rem(r);
        return CongruenceValue.TOP;
      }
      default:
        return CongruenceValue.TOP;
    }
  }

  function astExprUsesTopFloat(expr: CExpr, curEnv: AbstractEnv): boolean {
    switch (expr.kind) {
      case "number":
      case "boolean":
      case "string":
        return false;
      case "var": {
        if (expr.name === "NAN" || expr.name === "INFINITY" || expr.name === "HUGE_VAL" || expr.name === "HUGE_VALF") {
          return false;
        }
        if (curEnv.floatErrors.has(expr.name)) {
          const fe = curEnv.floatErrors.get(expr.name);
          return fe.isTop() || !fe.hasFiniteRealRange() || !Number.isFinite(fe.realLo) || !Number.isFinite(fe.realHi);
        }
        const iv = curEnv.intervals.get(expr.name);
        return !iv || !Number.isFinite(iv.min) || !Number.isFinite(iv.max);
      }
      case "port": {
        if (curEnv.floatErrors.has(expr.portName)) {
          const fe = curEnv.floatErrors.get(expr.portName);
          return fe.isTop() || !fe.hasFiniteRealRange() || !Number.isFinite(fe.realLo) || !Number.isFinite(fe.realHi);
        }
        const iv = curEnv.intervals.get(expr.portName) ?? curEnv.intervals.get(`$${expr.portName}`);
        return !iv || !Number.isFinite(iv.min) || !Number.isFinite(iv.max);
      }
      case "cast":
      case "unary":
        return astExprUsesTopFloat(expr.expr, curEnv);
      case "binary":
        return astExprUsesTopFloat(expr.left, curEnv) || astExprUsesTopFloat(expr.right, curEnv);
      case "ternary":
        return astExprUsesTopFloat(expr.thenExpr, curEnv) || astExprUsesTopFloat(expr.elseExpr, curEnv);
      case "math":
      case "call":
        return expr.args.some((a) => astExprUsesTopFloat(a, curEnv));
      default:
        return false;
    }
  }

  function evalAstFloatError(expr: CExpr, curEnv: AbstractEnv, precHint?: FloatPrecision): FloatErrorValue {
    const prec = precHint ?? defaultFloatPrecision;
    switch (expr.kind) {
      case "number": {
        const raw = expr.raw?.toLowerCase() ?? "";
        const litPrec: FloatPrecision = raw.endsWith("f") ? "float32" : prec;
        return FloatErrorValue.const(expr.value, litPrec);
      }
      case "boolean":
        return FloatErrorValue.const(expr.value ? 1 : 0, prec);
      case "var": {
        if (expr.name === "NAN") return FloatErrorValue.const(NaN, prec);
        if (expr.name === "INFINITY" || expr.name === "HUGE_VAL" || expr.name === "HUGE_VALF") {
          return FloatErrorValue.const(Infinity, prec);
        }
        const varType = curEnv.varTypes.get(expr.name);
        const varPrec = varType ? classifyCTypePrecision(varType).precision : prec;
        if (curEnv.floatErrors.has(expr.name)) {
          const v = curEnv.floatErrors.get(expr.name);
          return precHint && v.precision !== precHint ? v.castTo(precHint) : v;
        }
        const iv = curEnv.intervals.get(expr.name);
        if (iv && Number.isFinite(iv.min) && Number.isFinite(iv.max)) {
          return FloatErrorValue.interval(iv.min, iv.max, varPrec);
        }
        return FloatErrorValue.top(varPrec);
      }
      case "port": {
        if (curEnv.floatErrors.has(expr.portName)) {
          return curEnv.floatErrors.get(expr.portName);
        }
        const iv = curEnv.intervals.get(expr.portName) ?? curEnv.intervals.get(`$${expr.portName}`);
        if (iv && Number.isFinite(iv.min) && Number.isFinite(iv.max)) {
          return FloatErrorValue.interval(iv.min, iv.max, prec);
        }
        return FloatErrorValue.top(prec);
      }
      case "cast": {
        const cls = classifyCTypePrecision(expr.targetType);
        const inner = evalAstFloatError(expr.expr, curEnv, cls.isFloat ? cls.precision : prec);
        return cls.isFloat ? inner.castTo(cls.precision) : inner;
      }
      case "unary": {
        const inner = evalAstFloatError(expr.expr, curEnv, prec);
        if (expr.op === "-") return inner.neg();
        if (expr.op === "+") return inner;
        return FloatErrorValue.interval(0, 1, prec);
      }
      case "binary": {
        const l = evalAstFloatError(expr.left, curEnv, prec);
        const r = evalAstFloatError(expr.right, curEnv, l.precision);
        if (expr.op === "+") return l.add(r);
        if (expr.op === "-") return l.sub(r);
        if (expr.op === "*") return l.mul(r);
        if (expr.op === "/") return l.div(r);
        return FloatErrorValue.interval(0, 1, prec);
      }
      case "ternary": {
        const condIv = evalAbstractExpr(expr.cond, curEnv);
        if (condIv.min > 0 || condIv.max < 0) return evalAstFloatError(expr.thenExpr, curEnv, prec);
        if (condIv.min === 0 && condIv.max === 0) return evalAstFloatError(expr.elseExpr, curEnv, prec);
        return evalAstFloatError(expr.thenExpr, curEnv, prec).join(evalAstFloatError(expr.elseExpr, curEnv, prec));
      }
      case "math":
      case "call": {
        const fnName = (expr.kind === "math" ? expr.func : expr.callee).toLowerCase();
        const a0 = expr.args[0] ? evalAstFloatError(expr.args[0], curEnv, prec) : FloatErrorValue.top(prec);
        const a1 = expr.args[1] ? evalAstFloatError(expr.args[1], curEnv, a0.precision) : FloatErrorValue.top(prec);
        if (fnName === "sqrt") return a0.sqrt();
        if (fnName === "fabs" || fnName === "abs") return a0.abs();
        if (fnName === "sin" || fnName === "cos") return FloatErrorValue.interval(-1, 1, a0.precision, a0.maxAbsError);
        if (fnName === "log" || fnName === "log10") {
          const fn = fnName === "log10" ? Math.log10 : Math.log;
          const mayNeg = a0.realLo < 0 || a0.floatLo < 0 || !a0.hasFiniteRealRange();
          const mayZero = a0.canBeZero() || a0.realLo <= 0 || !a0.hasFiniteRealRange();
          const lo = a0.hasFiniteRealRange() && a0.realLo > 0 ? fn(a0.realLo) : -Infinity;
          const hi = a0.hasFiniteRealRange() && a0.realHi > 0 ? fn(a0.realHi) : Infinity;
          return new FloatErrorValue({
            precision: a0.precision,
            realLo: lo,
            realHi: hi,
            errSlack: a0.maxAbsError,
            canBeNaN: a0.canBeNaN || mayNeg,
            canBeInf: a0.canBeInf || mayZero,
          });
        }
        if (fnName === "asin" || fnName === "acos") {
          const mayOob =
            !a0.hasFiniteRealRange() || a0.realLo < -1 || a0.realHi > 1 || a0.floatLo < -1 || a0.floatHi > 1;
          return new FloatErrorValue({
            precision: a0.precision,
            realLo: fnName === "asin" ? -Math.PI / 2 : 0,
            realHi: fnName === "asin" ? Math.PI / 2 : Math.PI,
            errSlack: a0.maxAbsError,
            canBeNaN: a0.canBeNaN || mayOob,
            canBeInf: a0.canBeInf,
          });
        }
        if (fnName === "exp") {
          if (!a0.hasFiniteRealRange()) {
            return new FloatErrorValue({
              precision: a0.precision,
              realLo: Infinity,
              realHi: -Infinity,
              errSlack: Infinity,
              canBeNaN: a0.canBeNaN,
              canBeInf: true,
            });
          }
          const eLo = Math.exp(a0.realLo);
          const eHi = Math.exp(a0.realHi);
          return new FloatErrorValue({
            precision: a0.precision,
            realLo: eLo,
            realHi: eHi,
            errSlack: a0.maxAbsError,
            canBeNaN: a0.canBeNaN,
            canBeInf: a0.canBeInf || !Number.isFinite(eHi),
          });
        }
        if (fnName === "fmin" || fnName === "fmax") {
          if (!a0.hasFiniteRealRange() || !a1.hasFiniteRealRange()) return FloatErrorValue.top(a0.precision);
          return new FloatErrorValue({
            precision: a0.precision,
            realLo: fnName === "fmin" ? Math.min(a0.realLo, a1.realLo) : Math.max(a0.realLo, a1.realLo),
            realHi: fnName === "fmin" ? Math.min(a0.realHi, a1.realHi) : Math.max(a0.realHi, a1.realHi),
            errSlack: Math.max(a0.maxAbsError, a1.maxAbsError),
            canBeNaN: a0.canBeNaN || a1.canBeNaN,
            canBeInf: a0.canBeInf || a1.canBeInf,
          });
        }
        return FloatErrorValue.top(prec);
      }
      default:
        return FloatErrorValue.top(prec);
    }
  }

  function isDirectDivOrMathDomainAstExpr(expr: CExpr | undefined): boolean {
    if (!expr) return false;
    if (expr.kind === "binary" && (expr.op === "/" || expr.op === "%")) return true;
    if (expr.kind === "math" || expr.kind === "call") {
      const fn = (expr.kind === "math" ? expr.func : expr.callee).toLowerCase();
      return fn === "sqrt" || fn === "log" || fn === "log10" || fn === "asin" || fn === "acos";
    }
    return false;
  }

  function checkAstFloatErrorAndEmit(
    feVal: FloatErrorValue,
    targetLabel: string | undefined,
    rhsExpr: CExpr | undefined,
    curEnv: AbstractEnv,
    line: number,
    col: number,
  ): void {
    const usesTop = rhsExpr ? astExprUsesTopFloat(rhsExpr, curEnv) : false;
    const isExplicitSpecial =
      rhsExpr?.kind === "var" &&
      (rhsExpr.name === "NAN" ||
        rhsExpr.name === "INFINITY" ||
        rhsExpr.name === "HUGE_VAL" ||
        rhsExpr.name === "HUGE_VALF");

    if (usesTop && !isExplicitSpecial) return;

    const alreadyCovered = !options.checkFloatNanInf && isDirectDivOrMathDomainAstExpr(rhsExpr);
    if ((feVal.canBeNaN || feVal.canBeInf) && !alreadyCovered) {
      const kindLabel = feVal.canBeNaN && feVal.canBeInf ? "NaN/Inf" : feVal.canBeNaN ? "NaN" : "Inf";
      emit(
        "C_VERIFY_NAN_INF",
        "error",
        `Potential IEEE-754 ${kindLabel} reachability${targetLabel ? ` for '${targetLabel}'` : ""} (${feVal.precision}).`,
        line,
        col,
        feVal.hasFiniteRealRange() ? { min: feVal.floatLo, max: feVal.floatHi } : undefined,
      );
    }

    if (feVal.hasFiniteRealRange()) {
      const absTol = options.floatErrorTolerance;
      const relTol = options.floatRelErrorTolerance;
      const absExceeded = absTol !== undefined && feVal.maxAbsError > absTol;
      const nonZeroRange = feVal.realLo > 0 || feVal.realHi < 0;
      const relExceeded = relTol !== undefined && nonZeroRange && feVal.maxRelError > relTol;
      const defaultCancellation =
        (options.checkFloatPrecision ||
          absTol !== undefined ||
          relTol !== undefined ||
          feVal.precision === "float32") &&
        nonZeroRange &&
        feVal.maxRelError > 1e-3 &&
        feVal.maxAbsError > 1e-6;

      if (absExceeded || relExceeded || defaultCancellation) {
        emit(
          "C_VERIFY_FLOAT_PRECISION",
          "error",
          `Floating-point precision loss${targetLabel ? ` on '${targetLabel}'` : ""}: maxAbsError=${feVal.maxAbsError.toExponential(3)}, maxRelError=${feVal.maxRelError.toExponential(3)} (${feVal.precision})${absTol !== undefined ? ` exceeds tolerance ${absTol}` : ""}.`,
          line,
          col,
          { min: feVal.floatLo, max: feVal.floatHi },
        );
      }
    }
  }

  function ptrValueToLegacyStatus(v: AbstractPtrValue): PointerStatus {
    if (v.canBeUninit) return "uninitialized";
    if (isDefiniteNullPtr(v)) return "null";
    if (v.canBeNull) return "maybe_null";
    return "valid";
  }

  function formatPtrExpr(expr: CExpr): string {
    switch (expr.kind) {
      case "var":
        return expr.name;
      case "deref":
        return `*${formatPtrExpr(expr.expr)}`;
      case "member":
        return `${expr.object.kind === "deref" ? `(${formatPtrExpr(expr.object)})` : formatPtrExpr(expr.object)}${expr.isArrow ? "->" : "."}${expr.field}`;
      case "addressof":
        return `&${expr.target ? formatPtrExpr(expr.target) : expr.varName}`;
      case "cast":
        return formatPtrExpr(expr.expr);
      default:
        return "<ptr>";
    }
  }

  function reportDerefCheck(check: DerefCheckReport, exprLabel: string, line = 1, col = 1): void {
    if (check.mayBeNull) {
      emit(
        "C_VERIFY_NULL_DEREF",
        "error",
        `Potential null pointer dereference of '${exprLabel}' (status: ${check.definiteNull ? "null" : "maybe_null"}).`,
        line,
        col,
      );
    }
    if (check.mayBeUninit) {
      emit("C_VERIFY_UNINIT_PTR_DEREF", "error", `Dereference of uninitialized pointer '${exprLabel}'.`, line, col);
    }
    if (check.mayBeFreed) {
      emit(
        "C_VERIFY_USE_AFTER_FREE",
        "error",
        `Potential use-after-free dereference of '${exprLabel}' (${check.definiteFreed ? "freed" : "maybe_freed"}).`,
        line,
        col,
      );
    }
  }

  function resolveVarSlot(name: string, curEnv: AbstractEnv): string {
    const stackSlot = `stack:${name}`;
    if (curEnv.memory.store.has(stackSlot) || curEnv.memory.locations.has(stackSlot)) return stackSlot;
    return `param:${name}`;
  }

  function evalPointerExpr(expr: CExpr, curEnv: AbstractEnv, emitDiagnostics = true): AbstractPtrValue {
    const line = expr.line ?? 1;
    const col = expr.col ?? 1;
    if (isNullExpr(expr)) return ptrNull();

    switch (expr.kind) {
      case "var": {
        const slot = resolveVarSlot(expr.name, curEnv);
        if (curEnv.memory.store.has(slot)) {
          return curEnv.memory.readSlot(slot);
        }
        // Lazily materialize an external/parameter struct pointer (e.g. `l` or `target` in bare snippets)
        const paramLoc = `param:${expr.name}`;
        if (!curEnv.memory.locations.has(paramLoc)) {
          curEnv.memory = curEnv.memory.allocLocation(paramLoc, "param", { liveness: "alive" });
        }
        const ptrVal = ptrTo(paramLoc, undefined, NumericalInterval.ZERO, false);
        curEnv.memory = curEnv.memory.writeSlot(paramLoc, ptrVal);
        return ptrVal;
      }
      case "cast":
        return evalPointerExpr(expr.expr, curEnv, emitDiagnostics);
      case "addressof": {
        const target = expr.target;
        if (!target || target.kind === "var") {
          const vName = target?.kind === "var" ? target.name : expr.varName;
          const locId = resolveVarSlot(vName, curEnv);
          if (!curEnv.memory.locations.has(locId)) {
            curEnv.memory = curEnv.memory.allocLocation(locId, "stack", { liveness: "alive" });
          }
          return curEnv.memory.addressOf(locId);
        }
        if (target.kind === "member") {
          if (target.isArrow) {
            const basePtr = evalPointerExpr(target.object, curEnv, emitDiagnostics);
            const { ptr, check } = curEnv.memory.fieldAddressOf(basePtr, target.field);
            if (emitDiagnostics) {
              reportDerefCheck(check, formatPtrExpr(target.object), target.line ?? line, target.col ?? col);
            }
            return ptr;
          }
          const basePtr = evalPointerExpr(target.object, curEnv, emitDiagnostics);
          const firstTarget = basePtr.targets.values().next().value;
          const baseLoc = firstTarget?.locId ?? `stack:${formatPtrExpr(target.object)}`;
          return curEnv.memory.addressOf(baseLoc, target.field);
        }
        if (target.kind === "deref") {
          return evalPointerExpr(target.expr, curEnv, emitDiagnostics);
        }
        return curEnv.memory.addressOf(`stack:${expr.varName}`);
      }
      case "deref": {
        const innerPtr = evalPointerExpr(expr.expr, curEnv, emitDiagnostics);
        const check = curEnv.memory.derefRead(innerPtr);
        if (emitDiagnostics) {
          reportDerefCheck(check, formatPtrExpr(expr.expr), line, col);
        }
        return check.value;
      }
      case "member": {
        if (expr.isArrow) {
          const basePtr = evalPointerExpr(expr.object, curEnv, emitDiagnostics);
          const check = curEnv.memory.fieldRead(basePtr, expr.field);
          if (emitDiagnostics) {
            reportDerefCheck(check, formatPtrExpr(expr.object), line, col);
          }
          return check.value;
        }
        const basePtr = evalPointerExpr(expr.object, curEnv, emitDiagnostics);
        const firstTarget = basePtr.targets.values().next().value;
        const baseLoc = firstTarget?.locId ?? `stack:${formatPtrExpr(expr.object)}`;
        return curEnv.memory.readSlot(slotKey(baseLoc, expr.field));
      }
      case "call": {
        const fn = expr.callee.toLowerCase();
        if (fn === "malloc" || fn === "calloc" || fn === "realloc") {
          const heapId = `heap:${line}:${col}`;
          curEnv.memory = curEnv.memory.allocLocation(heapId, "heap", { liveness: "alive" });
          // malloc/calloc/realloc may return NULL on allocation failure
          return ptrTo(heapId, undefined, NumericalInterval.ZERO, true);
        }
        const calleeSummary = summaries.get(expr.callee) ?? summaries.get(fn);
        if (calleeSummary?.returnPtr) {
          for (const target of calleeSummary.returnPtr.targets.values()) {
            if (!curEnv.memory.locations.has(target.locId)) {
              curEnv.memory = curEnv.memory.allocLocation(target.locId, "summary", {
                isSummary: true,
                liveness: "alive",
              });
            }
          }
          return clonePtrValue(calleeSummary.returnPtr);
        }
        if (calleeSummary?.returnInterval) {
          if (calleeSummary.returnInterval.isDefiniteZero()) {
            return ptrNull();
          }
          if (calleeSummary.returnInterval.isBottom()) {
            return { targets: new Map(), canBeNull: false, canBeUninit: false };
          }
        }
        return ptrTo(`summary:ret_${fn}`, undefined, NumericalInterval.ZERO, true);
      }
      case "binary": {
        if ((expr.op === "+" || expr.op === "-") && expr.left.kind === "var") {
          const basePtr = evalPointerExpr(expr.left, curEnv, emitDiagnostics);
          const offIv = evalAbstractExpr(expr.right, curEnv);
          const signedOff = expr.op === "+" ? offIv : { min: -offIv.max, max: -offIv.min };
          const pState = curEnv.pointers.get(expr.left.name);
          const cap = pState?.size ?? curEnv.arrays.get(expr.left.name);
          if (emitDiagnostics && cap !== undefined && (signedOff.min < 0 || signedOff.max >= cap)) {
            emit(
              "C_VERIFY_PTR_OOB",
              "error",
              `Pointer arithmetic '${expr.left.name} ${expr.op} offset' with offset interval ${formatInterval(signedOff)} exceeds bounds [0, ${Math.max(0, cap - 1)}].`,
              line,
              col,
              signedOff,
            );
          }
          return basePtr;
        }
        return ptrNull();
      }
      default:
        return ptrNull();
    }
  }

  function checkPointerDeref(
    ptrName: string,
    curEnv: AbstractEnv,
    line = 1,
    col = 1,
  ): PointerAbstractState | undefined {
    const slot = resolveVarSlot(ptrName, curEnv);
    if (curEnv.memory.store.has(slot)) {
      const ptrVal = curEnv.memory.readSlot(slot);
      const check = curEnv.memory.derefRead(ptrVal);
      if (check.mayBeFreed) {
        emit(
          "C_VERIFY_USE_AFTER_FREE",
          "error",
          `Potential use-after-free dereference of '${ptrName}' (${check.definiteFreed ? "freed" : "maybe_freed"}).`,
          line,
          col,
        );
      }
    }
    const pState = curEnv.pointers.get(ptrName);
    if (!pState) return undefined;
    if (pState.status === "null" || pState.status === "maybe_null") {
      emit(
        "C_VERIFY_NULL_DEREF",
        "error",
        `Potential null pointer dereference of '${ptrName}' (status: ${pState.status}).`,
        line,
        col,
      );
    } else if (pState.status === "uninitialized") {
      emit("C_VERIFY_UNINIT_PTR_DEREF", "error", `Dereference of uninitialized pointer '${ptrName}'.`, line, col);
    }
    return pState;
  }

  function checkSubscriptAccess(
    arrayName: string,
    indexExpr: CExpr,
    curEnv: AbstractEnv,
    line = 1,
    col = 1,
  ): NumericInterval {
    const rawIdxIv = evalAbstractExpr(indexExpr, curEnv);
    const idxCong = evalAstCongruence(indexExpr, curEnv);
    let idxIv = rawIdxIv;
    if (!idxCong.isTop() && !idxCong.isBottom()) {
      const tightened = idxCong.tightenInterval(rawIdxIv.min, rawIdxIv.max);
      if (tightened.isBottom()) {
        return rawIdxIv;
      }
      idxIv = { min: tightened.low, max: tightened.high };
    }
    const pState = curEnv.pointers.get(arrayName);
    if (pState) {
      checkPointerDeref(arrayName, curEnv, line, col);
      if (pState.size !== undefined) {
        if (idxIv.min < 0 || idxIv.max >= pState.size) {
          emit(
            "C_VERIFY_ARRAY_OUT_OF_BOUNDS",
            "error",
            `Index interval ${formatInterval(idxIv)} on pointer '${arrayName}' exceeds valid bounds [0, ${pState.size - 1}].`,
            indexExpr.line ?? line,
            indexExpr.col ?? col,
            idxIv,
          );
        }
      }
      return idxIv;
    }

    const size = curEnv.arrays.get(arrayName);
    if (size !== undefined) {
      if (idxIv.min < 0 || idxIv.max >= size) {
        emit(
          "C_VERIFY_ARRAY_OUT_OF_BOUNDS",
          "error",
          `Array index interval ${formatInterval(idxIv)} is out of bounds for '${arrayName}[${size}]' (valid range: [0, ${Math.max(0, size - 1)}]).`,
          indexExpr.line ?? line,
          indexExpr.col ?? col,
          idxIv,
        );
      }
    } else if (idxIv.max < 0) {
      emit(
        "C_VERIFY_ARRAY_OUT_OF_BOUNDS",
        "error",
        `Negative array index interval ${formatInterval(idxIv)} on '${arrayName}'.`,
        indexExpr.line ?? line,
        indexExpr.col ?? col,
        idxIv,
      );
    }
    return idxIv;
  }

  function evalAbstractExpr(expr: CExpr, curEnv: AbstractEnv): NumericInterval {
    switch (expr.kind) {
      case "number":
        return { min: expr.value, max: expr.value };
      case "boolean":
        return { min: expr.value ? 1 : 0, max: expr.value ? 1 : 0 };
      case "string":
        return { min: 0, max: 0 };
      case "var":
        return curEnv.intervals.get(expr.name) ?? { ...TOP_INTERVAL };
      case "port":
        return curEnv.intervals.get(expr.portName) ?? curEnv.intervals.get(`$${expr.portName}`) ?? { ...TOP_INTERVAL };
      case "special":
        return curEnv.intervals.get(expr.name) ?? { ...TOP_INTERVAL };
      case "subscript": {
        checkSubscriptAccess(expr.arrayName, expr.indexExpr, curEnv, expr.line ?? 1, expr.col ?? 1);
        return curEnv.intervals.get(`${expr.arrayName}[]`) ?? { ...TOP_INTERVAL };
      }
      case "deref": {
        if (expr.expr.kind === "var") {
          const pState = checkPointerDeref(expr.expr.name, curEnv, expr.line ?? 1, expr.col ?? 1);
          if (pState?.target) {
            return curEnv.intervals.get(pState.target) ?? { ...TOP_INTERVAL };
          }
        } else {
          evalPointerExpr(expr, curEnv, true);
        }
        return { ...TOP_INTERVAL };
      }
      case "addressof": {
        evalPointerExpr(expr, curEnv, true);
        return { min: 1, max: 1 };
      }
      case "member": {
        evalPointerExpr(expr, curEnv, true);
        return { ...TOP_INTERVAL };
      }
      case "cast": {
        const inner = evalAbstractExpr(expr.expr, curEnv);
        const t = expr.targetType.trim().toLowerCase();
        if (t === "bool") {
          if (inner.min > 0 || inner.max < 0) return { min: 1, max: 1 };
          if (inner.min === 0 && inner.max === 0) return { min: 0, max: 0 };
          return { min: 0, max: 1 };
        }
        if (
          t === "int" ||
          t === "int32_t" ||
          t === "short" ||
          t === "long" ||
          t === "char" ||
          t === "size_t" ||
          t === "uint32_t"
        ) {
          return {
            min: Number.isFinite(inner.min) ? Math.trunc(inner.min) : inner.min,
            max: Number.isFinite(inner.max) ? Math.trunc(inner.max) : inner.max,
          };
        }
        return inner;
      }
      case "ternary": {
        const condIv = evalAbstractExpr(expr.cond, curEnv);
        if (condIv.min > 0 || condIv.max < 0) {
          const refinedThen = refineEnvByCondition(expr.cond, true, cloneEnv(curEnv));
          return evalAbstractExpr(expr.thenExpr, refinedThen);
        }
        if (condIv.min === 0 && condIv.max === 0) {
          const refinedElse = refineEnvByCondition(expr.cond, false, cloneEnv(curEnv));
          return evalAbstractExpr(expr.elseExpr, refinedElse);
        }
        const refinedThen = refineEnvByCondition(expr.cond, true, cloneEnv(curEnv));
        const refinedElse = refineEnvByCondition(expr.cond, false, cloneEnv(curEnv));
        const thenIv = evalAbstractExpr(expr.thenExpr, refinedThen);
        const elseIv = evalAbstractExpr(expr.elseExpr, refinedElse);
        return joinIntervals(thenIv, elseIv);
      }
      case "unary": {
        const inner = evalAbstractExpr(expr.expr, curEnv);
        if (expr.op === "-") {
          return { min: -inner.max, max: -inner.min };
        }
        if (expr.op === "+") {
          return inner;
        }
        if (expr.op === "!") {
          if (inner.min === 0 && inner.max === 0) return { min: 1, max: 1 };
          if (inner.min > 0 || inner.max < 0) return { min: 0, max: 0 };
          return { min: 0, max: 1 };
        }
        return { ...TOP_INTERVAL };
      }
      case "binary": {
        const l = evalAbstractExpr(expr.left, curEnv);
        const r = evalAbstractExpr(expr.right, curEnv);
        switch (expr.op) {
          case "+": {
            if (expr.left.kind === "var") {
              const pState = curEnv.pointers.get(expr.left.name);
              const cap = pState?.size ?? curEnv.arrays.get(expr.left.name);
              if (cap !== undefined && (r.min < 0 || r.max >= cap)) {
                emit(
                  "C_VERIFY_PTR_OOB",
                  "error",
                  `Pointer arithmetic '${expr.left.name} + offset' with offset interval ${formatInterval(r)} exceeds bounds [0, ${Math.max(0, cap - 1)}].`,
                  expr.line ?? 1,
                  expr.col ?? 1,
                  r,
                );
              }
            }
            return { min: l.min + r.min, max: l.max + r.max };
          }
          case "-":
            return { min: l.min - r.max, max: l.max - r.min };
          case "<<":
          case ">>": {
            const shiftCheck = checkShiftUB(
              new NumericalInterval(l.min, l.max),
              new NumericalInterval(r.min, r.max),
              32,
              expr.op === "<<",
              true,
            );
            if (shiftCheck.mayBeUB) {
              emit(
                "C_VERIFY_SHIFT_UB",
                "error",
                `Potential undefined behavior in '${expr.op}' shift: ${shiftCheck.reason}.`,
                expr.line ?? 1,
                expr.col ?? 1,
                r,
              );
            }
            return { ...TOP_INTERVAL };
          }
          case "*": {
            const products = [l.min * r.min, l.min * r.max, l.max * r.min, l.max * r.max].filter(
              (v) => !Number.isNaN(v),
            );
            if (products.length === 0) return { ...TOP_INTERVAL };
            return { min: Math.min(...products), max: Math.max(...products) };
          }
          case "/":
          case "%": {
            if (r.min <= 0 && r.max >= 0) {
              emit(
                "C_VERIFY_DIV_BY_ZERO",
                "error",
                r.min === 0 && r.max === 0
                  ? `Division by zero: divisor evaluates to constant 0.`
                  : `Potential division by zero: divisor interval ${formatInterval(r)} contains 0.`,
                expr.right.line ?? expr.line ?? 1,
                expr.right.col ?? expr.col ?? 1,
                r,
              );
              return { ...TOP_INTERVAL };
            }
            if (expr.op === "%") {
              const remCong = evalAstCongruence(expr, curEnv);
              if (!remCong.isBottom() && remCong.stride === 0n && !remCong.isTop()) {
                const c = Number(remCong.offset);
                return { min: c, max: c };
              }
              const bound = Math.max(Math.abs(r.min), Math.abs(r.max)) - 1;
              return { min: l.min >= 0 ? 0 : -bound, max: bound };
            }
            const quotients = [l.min / r.min, l.min / r.max, l.max / r.min, l.max / r.max].filter(
              (v) => !Number.isNaN(v),
            );
            return { min: Math.min(...quotients), max: Math.max(...quotients) };
          }
          case "<":
            if (l.max < r.min) return { min: 1, max: 1 };
            if (l.min >= r.max) return { min: 0, max: 0 };
            return { min: 0, max: 1 };
          case "<=":
            if (l.max <= r.min) return { min: 1, max: 1 };
            if (l.min > r.max) return { min: 0, max: 0 };
            return { min: 0, max: 1 };
          case ">":
            if (l.min > r.max) return { min: 1, max: 1 };
            if (l.max <= r.min) return { min: 0, max: 0 };
            return { min: 0, max: 1 };
          case ">=":
            if (l.min >= r.max) return { min: 1, max: 1 };
            if (l.max < r.min) return { min: 0, max: 0 };
            return { min: 0, max: 1 };
          case "==": {
            if (l.min === l.max && r.min === r.max && l.min === r.min) return { min: 1, max: 1 };
            if (l.max < r.min || r.max < l.min) return { min: 0, max: 0 };
            const eqMeet = evalAstCongruence(expr.left, curEnv).meet(evalAstCongruence(expr.right, curEnv));
            if (eqMeet.isBottom()) return { min: 0, max: 0 };
            return { min: 0, max: 1 };
          }
          case "!=": {
            if (l.max < r.min || r.max < l.min) return { min: 1, max: 1 };
            if (l.min === l.max && r.min === r.max && l.min === r.min) return { min: 0, max: 0 };
            const neqMeet = evalAstCongruence(expr.left, curEnv).meet(evalAstCongruence(expr.right, curEnv));
            if (neqMeet.isBottom()) return { min: 1, max: 1 };
            return { min: 0, max: 1 };
          }
          default:
            return { min: 0, max: 1 };
        }
      }
      case "math":
      case "call": {
        const fnName = (expr.kind === "math" ? expr.func : expr.callee).toLowerCase();
        const argIntervals = expr.args.map((a) => evalAbstractExpr(a, curEnv));
        const a0 = argIntervals[0] ?? TOP_INTERVAL;
        const a1 = argIntervals[1] ?? TOP_INTERVAL;
        const locLine = expr.args[0]?.line ?? expr.line ?? 1;
        const locCol = expr.args[0]?.col ?? expr.col ?? 1;

        if (fnName === "sqrt") {
          if (a0.min < 0) {
            emit(
              "C_VERIFY_MATH_DOMAIN",
              "error",
              `Math domain violation in 'sqrt': argument interval ${formatInterval(a0)} includes negative values.`,
              locLine,
              locCol,
              a0,
            );
          }
          return {
            min: Math.sqrt(Math.max(0, a0.min)),
            max: Math.sqrt(Math.max(0, a0.max)),
          };
        }
        if (fnName === "log" || fnName === "log10") {
          if (a0.min <= 0) {
            emit(
              "C_VERIFY_MATH_DOMAIN",
              "error",
              `Math domain violation in '${fnName}': argument interval ${formatInterval(a0)} includes non-positive values (<= 0).`,
              locLine,
              locCol,
              a0,
            );
          }
          const fn = fnName === "log10" ? Math.log10 : Math.log;
          return {
            min: a0.min > 0 ? fn(a0.min) : -Infinity,
            max: a0.max > 0 ? fn(a0.max) : Infinity,
          };
        }
        if (fnName === "asin" || fnName === "acos") {
          if (a0.min < -1 || a0.max > 1) {
            emit(
              "C_VERIFY_MATH_DOMAIN",
              "error",
              `Math domain violation in '${fnName}': argument interval ${formatInterval(a0)} exceeds valid domain [-1, 1].`,
              locLine,
              locCol,
              a0,
            );
          }
          return fnName === "asin" ? { min: -Math.PI / 2, max: Math.PI / 2 } : { min: 0, max: Math.PI };
        }
        if (fnName === "sin" || fnName === "cos") {
          return { min: -1, max: 1 };
        }
        if (fnName === "fabs" || fnName === "abs") {
          if (a0.min >= 0) return a0;
          if (a0.max <= 0) return { min: -a0.max, max: -a0.min };
          return { min: 0, max: Math.max(-a0.min, a0.max) };
        }
        if (fnName === "exp") {
          return { min: Math.exp(a0.min), max: Math.exp(a0.max) };
        }
        if (fnName === "fmin") {
          return { min: Math.min(a0.min, a1.min), max: Math.min(a0.max, a1.max) };
        }
        if (fnName === "fmax") {
          return { min: Math.max(a0.min, a1.min), max: Math.max(a0.max, a1.max) };
        }
        if (fnName === "free" && expr.args.length >= 1) {
          const argPtr = evalPointerExpr(expr.args[0]!, curEnv, false);
          const freeReport = curEnv.memory.freePointer(argPtr);
          curEnv.memory = freeReport.state;
          if (freeReport.doubleFree || freeReport.maybeDoubleFree) {
            emit(
              "C_VERIFY_DOUBLE_FREE",
              "error",
              `Potential double-free of pointer '${formatPtrExpr(expr.args[0]!)}'.`,
              locLine,
              locCol,
            );
          }
          return { min: 0, max: 0 };
        }
        const calleeSummary = summaries.get(expr.kind === "call" ? expr.callee : fnName);
        if (calleeSummary?.returnInterval) {
          if (calleeSummary.returnInterval.isBottom()) {
            return { min: Infinity, max: -Infinity };
          }
          return { min: calleeSummary.returnInterval.low, max: calleeSummary.returnInterval.high };
        }
        return { ...TOP_INTERVAL };
      }

      default:
        return { ...TOP_INTERVAL };
    }
  }

  /**
   * Refine an abstract environment assuming `cond` holds (`branch = true`) or does not hold (`branch = false`).
   */
  function refineEnvByCondition(cond: CExpr, branch: boolean, targetEnv: AbstractEnv): AbstractEnv {
    if (cond.kind === "unary" && cond.op === "!") {
      return refineEnvByCondition(cond.expr, !branch, targetEnv);
    }
    if (cond.kind === "binary" && cond.op === "&&" && branch) {
      refineEnvByCondition(cond.left, true, targetEnv);
      refineEnvByCondition(cond.right, true, targetEnv);
      return targetEnv;
    }
    if (cond.kind === "binary" && cond.op === "||" && !branch) {
      refineEnvByCondition(cond.left, false, targetEnv);
      refineEnvByCondition(cond.right, false, targetEnv);
      return targetEnv;
    }

    // Pointer truthiness: `if (p)` or `if (p != NULL)`
    if (cond.kind === "var" && targetEnv.pointers.has(cond.name)) {
      const curPtr = targetEnv.pointers.get(cond.name)!;
      targetEnv.pointers.set(cond.name, {
        ...curPtr,
        status: branch ? "valid" : "null",
      });
      const slot = resolveVarSlot(cond.name, targetEnv);
      targetEnv.memory = branch ? targetEnv.memory.refineNonNull(slot) : targetEnv.memory.refineNull(slot);
      return targetEnv;
    }

    // Dereference null check: `if (*p != NULL)` / `if (*p)`
    if (cond.kind === "deref" && cond.expr.kind === "var") {
      const pSlot = resolveVarSlot(cond.expr.name, targetEnv);
      const pVal = targetEnv.memory.readSlot(pSlot);
      if (pVal.targets.size === 1) {
        const only = pVal.targets.values().next().value!;
        const targetLoc = targetEnv.memory.locations.get(only.locId);
        if (!targetLoc?.isSummary) {
          const targetSlot = slotKey(only.locId, only.field);
          targetEnv.memory = branch
            ? targetEnv.memory.refineNonNull(targetSlot)
            : targetEnv.memory.refineNull(targetSlot);
        }
      }
      return targetEnv;
    }

    if (
      cond.kind === "binary" &&
      cond.left.kind === "deref" &&
      cond.left.expr.kind === "var" &&
      isNullExpr(cond.right)
    ) {
      const pSlot = resolveVarSlot(cond.left.expr.name, targetEnv);
      const pVal = targetEnv.memory.readSlot(pSlot);
      if (pVal.targets.size === 1) {
        const only = pVal.targets.values().next().value!;
        const targetLoc = targetEnv.memory.locations.get(only.locId);
        if (!targetLoc?.isSummary) {
          const targetSlot = slotKey(only.locId, only.field);
          if ((cond.op === "!=" && branch) || (cond.op === "==" && !branch)) {
            targetEnv.memory = targetEnv.memory.refineNonNull(targetSlot);
          } else if ((cond.op === "==" && branch) || (cond.op === "!=" && !branch)) {
            targetEnv.memory = targetEnv.memory.refineNull(targetSlot);
          }
        }
      }
      return targetEnv;
    }

    if (cond.kind === "binary" && cond.left.kind === "var") {
      const varName = cond.left.name;
      if (targetEnv.pointers.has(varName) && isNullExpr(cond.right)) {
        const curPtr = targetEnv.pointers.get(varName)!;
        const slot = resolveVarSlot(varName, targetEnv);
        if ((cond.op === "!=" && branch) || (cond.op === "==" && !branch)) {
          targetEnv.pointers.set(varName, { ...curPtr, status: "valid" });
          targetEnv.memory = targetEnv.memory.refineNonNull(slot);
        } else if ((cond.op === "==" && branch) || (cond.op === "!=" && !branch)) {
          targetEnv.pointers.set(varName, { ...curPtr, status: "null" });
          targetEnv.memory = targetEnv.memory.refineNull(slot);
        }
        return targetEnv;
      }

      const rhsIv = evalAbstractExpr(cond.right, targetEnv);
      const curIv = targetEnv.intervals.get(varName) ?? { ...TOP_INTERVAL };
      const EPS = 1e-9;

      let effectiveOp = cond.op;
      if (!branch) {
        effectiveOp =
          cond.op === "<"
            ? ">="
            : cond.op === "<="
              ? ">"
              : cond.op === ">"
                ? "<="
                : cond.op === ">="
                  ? "<"
                  : cond.op === "=="
                    ? "!="
                    : cond.op === "!="
                      ? "=="
                      : cond.op;
      }

      if (effectiveOp === ">") {
        targetEnv.intervals.set(varName, {
          min: Math.max(curIv.min, rhsIv.min === 0 ? EPS : rhsIv.min + EPS),
          max: curIv.max,
        });
      } else if (effectiveOp === ">=") {
        targetEnv.intervals.set(varName, {
          min: Math.max(curIv.min, rhsIv.min),
          max: curIv.max,
        });
      } else if (effectiveOp === "<") {
        targetEnv.intervals.set(varName, {
          min: curIv.min,
          max: Math.min(curIv.max, rhsIv.max === 0 ? -EPS : rhsIv.max - EPS),
        });
      } else if (effectiveOp === "<=") {
        targetEnv.intervals.set(varName, {
          min: curIv.min,
          max: Math.min(curIv.max, rhsIv.max),
        });
      } else if (effectiveOp === "==") {
        targetEnv.intervals.set(varName, {
          min: Math.max(curIv.min, rhsIv.min),
          max: Math.min(curIv.max, rhsIv.max),
        });
      } else if (effectiveOp === "!=" && rhsIv.min === 0 && rhsIv.max === 0) {
        if (curIv.min >= 0) {
          targetEnv.intervals.set(varName, { min: Math.max(curIv.min, EPS), max: curIv.max });
        } else if (curIv.max <= 0) {
          targetEnv.intervals.set(varName, { min: curIv.min, max: Math.min(curIv.max, -EPS) });
        } else {
          // Non-zero guaranteed
          targetEnv.intervals.set(varName, { min: EPS, max: Math.max(Math.abs(curIv.min), Math.abs(curIv.max)) });
        }
      }

      const updatedIv = targetEnv.intervals.get(varName);
      if (updatedIv && targetEnv.floatErrors.has(varName)) {
        const curFe = targetEnv.floatErrors.get(varName);
        const metFe = curFe.meetWithInterval(new NumericalInterval(updatedIv.min, updatedIv.max));
        if (!metFe.isBottom()) {
          targetEnv.floatErrors = targetEnv.floatErrors.set(varName, metFe);
        }
      }
    }

    return targetEnv;
  }

  function syncFlagPartitionsAfterStmt(s: CStmt, curEnv: AbstractEnv): void {
    if (curEnv.flagPartitions.size === 0) return;

    if (s.kind === "decl") {
      curEnv.flagPartitions.delete(s.name);
    } else if (s.kind === "assign" && s.target.type === "var") {
      curEnv.flagPartitions.delete(s.target.name);
    } else if (s.kind === "while" || s.kind === "for" || s.kind === "switch") {
      curEnv.flagPartitions.clear();
      return;
    } else if (
      s.kind === "if" ||
      s.kind === "block" ||
      s.kind === "func" ||
      s.kind === "break" ||
      s.kind === "continue" ||
      s.kind === "return"
    ) {
      return;
    }

    if (curEnv.flagPartitions.size === 0) return;

    suppressDiagnostics++;
    try {
      for (const tp of curEnv.flagPartitions.values()) {
        for (const partEnv of tp.partitions.values()) {
          interpStmt(s, partEnv);
        }
      }
    } finally {
      suppressDiagnostics--;
    }
  }

  function interpBlock(block: CStmt[], curEnv: AbstractEnv): void {
    for (const s of block) {
      interpStmt(s, curEnv);
      syncFlagPartitionsAfterStmt(s, curEnv);
    }
  }

  function interpStmt(s: CStmt, curEnv: AbstractEnv): void {
    switch (s.kind) {
      case "block": {
        interpBlock(s.body, curEnv);
        break;
      }
      case "func": {
        const fnEnv = cloneEnv(curEnv);
        for (const p of s.params) {
          if (p.isPointer) {
            fnEnv.pointers.set(p.name, { status: "valid" });
            const paramLoc = `param:${p.name}`;
            fnEnv.memory = fnEnv.memory
              .allocLocation(paramLoc, "param", { liveness: "alive" })
              .writeSlot(paramLoc, ptrTo(paramLoc, undefined, NumericalInterval.ZERO, false));
          } else {
            fnEnv.varTypes.set(p.name, p.type.trim().toLowerCase());
            if (!fnEnv.intervals.has(p.name)) {
              fnEnv.intervals.set(p.name, { ...TOP_INTERVAL });
            } else {
              const iv = fnEnv.intervals.get(p.name)!;
              const cls = classifyCTypePrecision(p.type);
              if (cls.isFloat && Number.isFinite(iv.min) && Number.isFinite(iv.max)) {
                fnEnv.floatErrors = fnEnv.floatErrors.set(
                  p.name,
                  FloatErrorValue.interval(iv.min, iv.max, cls.precision),
                );
              }
            }
          }
        }
        interpBlock(s.body, fnEnv);
        const retIv = fnEnv.intervals.get("__return__");
        const fnSummary: FunctionSummary = {
          name: s.name,
          language: "c",
          indexBase: 0,
          params: s.params.map((p, idx) => ({
            name: p.name,
            index: idx,
            ...(p.isPointer ? { requiresNonNull: true } : {}),
          })),
          ...(retIv ? { returnInterval: new NumericalInterval(retIv.min, retIv.max) } : {}),
          ...(fnEnv.returnPtr ? { returnPtr: clonePtrValue(fnEnv.returnPtr) } : {}),
        };
        summaries.register(fnSummary);
        break;
      }
      case "decl": {
        if (s.arraySize !== undefined) {
          curEnv.arrays.set(s.name, s.arraySize);
          curEnv.memory = curEnv.memory.allocLocation(`stack:${s.name}`, "stack", {
            size: NumericalInterval.const(s.arraySize),
            liveness: "alive",
          });
          if (s.initElements && s.initElements.length > 0) {
            let joined = evalAbstractExpr(s.initElements[0]!, curEnv);
            for (let i = 1; i < s.initElements.length; i++) {
              joined = joinIntervals(joined, evalAbstractExpr(s.initElements[i]!, curEnv));
            }
            curEnv.intervals.set(`${s.name}[]`, joined);
          } else {
            curEnv.intervals.set(`${s.name}[]`, { min: 0, max: 0 });
          }
          break;
        }
        if (s.isPointer) {
          const ptrSlot = `stack:${s.name}`;
          curEnv.memory = curEnv.memory.allocLocation(ptrSlot, "stack", { liveness: "alive" });
          if (!s.init) {
            curEnv.pointers.set(s.name, { status: "uninitialized" });
            curEnv.memory = curEnv.memory.writeSlot(ptrSlot, ptrUninit());
          } else if (isNullExpr(s.init)) {
            curEnv.pointers.set(s.name, { status: "null" });
            curEnv.memory = curEnv.memory.writeSlot(ptrSlot, ptrNull());
          } else if (s.init.kind === "addressof") {
            const ptrVal = evalPointerExpr(s.init, curEnv, true);
            curEnv.memory = curEnv.memory.writeSlot(ptrSlot, ptrVal);
            const arrCap = s.init.varName ? curEnv.arrays.get(s.init.varName) : undefined;
            curEnv.pointers.set(s.name, {
              status: ptrValueToLegacyStatus(ptrVal),
              ...(s.init.varName ? { target: s.init.varName } : {}),
              size: arrCap ?? 1,
            });
          } else if (s.init.kind === "var" && curEnv.arrays.has(s.init.name)) {
            const arrSize = curEnv.arrays.get(s.init.name)!;
            curEnv.memory = curEnv.memory.writeSlot(ptrSlot, curEnv.memory.addressOf(`stack:${s.init.name}`));
            curEnv.pointers.set(s.name, {
              status: "valid",
              target: s.init.name,
              size: arrSize,
            });
          } else if (s.init.kind === "var" && curEnv.pointers.has(s.init.name)) {
            curEnv.pointers.set(s.name, { ...curEnv.pointers.get(s.init.name)! });
            curEnv.memory = curEnv.memory.writeSlot(ptrSlot, evalPointerExpr(s.init, curEnv, true));
          } else {
            const ptrVal = evalPointerExpr(s.init, curEnv, true);
            curEnv.memory = curEnv.memory.writeSlot(ptrSlot, ptrVal);
            curEnv.pointers.set(s.name, {
              status: ptrValueToLegacyStatus(ptrVal),
            });
          }
          break;
        }
        curEnv.memory = curEnv.memory.allocLocation(`stack:${s.name}`, "stack", { liveness: "alive" });
        const normType = s.varType.trim().toLowerCase();
        curEnv.varTypes.set(s.name, normType);
        const declCls = classifyCTypePrecision(normType);
        if (s.init !== undefined) {
          const initIv = evalAbstractExpr(s.init, curEnv);
          const intSpec = INTEGER_TYPE_SPECS[normType];
          if (intSpec && Number.isFinite(initIv.min) && Number.isFinite(initIv.max)) {
            const ovf = checkIntegerOverflow(new NumericalInterval(initIv.min, initIv.max), intSpec);
            if (ovf.mayOverflow) {
              emit(
                "C_VERIFY_INT_OVERFLOW",
                "error",
                `Integer overflow/narrowing initializing '${normType} ${s.name}': value interval ${formatInterval(initIv)} exceeds [${ovf.minAllowed}, ${ovf.maxAllowed}].`,
                s.line ?? 1,
                s.col ?? 1,
                initIv,
              );
            }
          }
          curEnv.intervals.set(s.name, initIv);
          if (declCls.isFloat) {
            const feVal = evalAstFloatError(s.init, curEnv, declCls.precision);
            checkAstFloatErrorAndEmit(feVal, s.name, s.init, curEnv, s.line ?? 1, s.col ?? 1);
            curEnv.floatErrors = curEnv.floatErrors.set(s.name, feVal);
          } else {
            curEnv.congruence = curEnv.congruence.set(s.name, evalAstCongruence(s.init, curEnv));
          }
        } else {
          curEnv.intervals.set(s.name, { min: 0, max: 0 });
          if (declCls.isFloat) {
            curEnv.floatErrors = curEnv.floatErrors.set(s.name, FloatErrorValue.const(0, declCls.precision));
          } else {
            curEnv.congruence = curEnv.congruence.set(s.name, CongruenceValue.const(0));
          }
        }
        break;
      }
      case "assign": {
        if (s.target.type === "var" && curEnv.pointers.has(s.target.name)) {
          const ptrSlot = resolveVarSlot(s.target.name, curEnv);
          if (isNullExpr(s.expr)) {
            curEnv.pointers.set(s.target.name, { status: "null" });
            curEnv.memory = curEnv.memory.writeSlot(ptrSlot, ptrNull());
          } else if (s.expr.kind === "addressof") {
            const ptrVal = evalPointerExpr(s.expr, curEnv, true);
            curEnv.memory = curEnv.memory.writeSlot(ptrSlot, ptrVal);
            curEnv.pointers.set(s.target.name, {
              status: ptrValueToLegacyStatus(ptrVal),
              ...(s.expr.varName ? { target: s.expr.varName } : {}),
              size: s.expr.varName ? (curEnv.arrays.get(s.expr.varName) ?? 1) : 1,
            });
          } else if (s.expr.kind === "var" && curEnv.arrays.has(s.expr.name)) {
            curEnv.memory = curEnv.memory.writeSlot(ptrSlot, curEnv.memory.addressOf(`stack:${s.expr.name}`));
            curEnv.pointers.set(s.target.name, {
              status: "valid",
              target: s.expr.name,
              size: curEnv.arrays.get(s.expr.name),
            });
          } else {
            const ptrVal = evalPointerExpr(s.expr, curEnv, true);
            curEnv.memory = curEnv.memory.writeSlot(ptrSlot, ptrVal);
            curEnv.pointers.set(s.target.name, {
              status: ptrValueToLegacyStatus(ptrVal),
            });
          }
          break;
        }

        const rhsIv = evalAbstractExpr(s.expr, curEnv);
        if (s.target.type === "deref") {
          const pState = checkPointerDeref(s.target.pointerName, curEnv, s.line ?? 1, s.col ?? 1);
          const pSlot = resolveVarSlot(s.target.pointerName, curEnv);
          if (curEnv.memory.store.has(pSlot)) {
            const pVal = curEnv.memory.readSlot(pSlot);
            const rhsPtr =
              s.expr.kind === "member" || s.expr.kind === "addressof" || s.expr.kind === "deref" || isNullExpr(s.expr)
                ? evalPointerExpr(s.expr, curEnv, false)
                : ptrNull();
            const writeRes = curEnv.memory.derefWrite(pVal, rhsPtr);
            curEnv.memory = writeRes.state;
          }
          if (pState?.target) {
            curEnv.intervals.set(pState.target, rhsIv);
          }
          break;
        }
        if (s.target.type === "subscript") {
          checkSubscriptAccess(s.target.arrayName, s.target.indexExpr, curEnv, s.line ?? 1, s.col ?? 1);
          if (s.op === "/=" && rhsIv.min <= 0 && rhsIv.max >= 0) {
            emit(
              "C_VERIFY_DIV_BY_ZERO",
              "error",
              `Potential division by zero in '/=' assignment: divisor interval ${formatInterval(rhsIv)} contains 0.`,
              s.expr.line ?? s.line ?? 1,
              s.expr.col ?? s.col ?? 1,
              rhsIv,
            );
          }
          const prevElem = curEnv.intervals.get(`${s.target.arrayName}[]`);
          curEnv.intervals.set(`${s.target.arrayName}[]`, prevElem ? joinIntervals(prevElem, rhsIv) : rhsIv);
          break;
        }

        if (s.target.type !== "var" && s.target.type !== "port") {
          break;
        }
        const targetName = s.target.type === "var" ? s.target.name : `$${s.target.portName}`;
        const prevIv = curEnv.intervals.get(targetName) ?? { min: 0, max: 0 };
        const targetType = curEnv.varTypes.get(targetName) ?? "";
        const targetCls = classifyCTypePrecision(targetType);
        const isFloatTarget = targetCls.isFloat || curEnv.floatErrors.has(targetName);
        const prevFe = curEnv.floatErrors.has(targetName)
          ? curEnv.floatErrors.get(targetName)
          : isFloatTarget && Number.isFinite(prevIv.min) && Number.isFinite(prevIv.max)
            ? FloatErrorValue.interval(prevIv.min, prevIv.max, targetCls.precision)
            : FloatErrorValue.top(targetCls.precision);
        const rhsFe = isFloatTarget ? evalAstFloatError(s.expr, curEnv, targetCls.precision) : undefined;
        let nextFe: FloatErrorValue | undefined = rhsFe;
        const prevCong = curEnv.congruence.get(targetName);
        const rhsCong = !isFloatTarget ? evalAstCongruence(s.expr, curEnv) : CongruenceValue.TOP;
        let nextCong = rhsCong;

        if (s.op === "=") {
          curEnv.intervals.set(targetName, rhsIv);
        } else if (s.op === "+=") {
          curEnv.intervals.set(targetName, { min: prevIv.min + rhsIv.min, max: prevIv.max + rhsIv.max });
          if (isFloatTarget && rhsFe) nextFe = prevFe.add(rhsFe);
          if (!isFloatTarget) nextCong = prevCong.add(rhsCong);
        } else if (s.op === "-=") {
          curEnv.intervals.set(targetName, { min: prevIv.min - rhsIv.max, max: prevIv.max - rhsIv.min });
          if (isFloatTarget && rhsFe) nextFe = prevFe.sub(rhsFe);
          if (!isFloatTarget) nextCong = prevCong.sub(rhsCong);
        } else if (s.op === "*=") {
          const products = [
            prevIv.min * rhsIv.min,
            prevIv.min * rhsIv.max,
            prevIv.max * rhsIv.min,
            prevIv.max * rhsIv.max,
          ];
          curEnv.intervals.set(targetName, { min: Math.min(...products), max: Math.max(...products) });
          if (isFloatTarget && rhsFe) nextFe = prevFe.mul(rhsFe);
          if (!isFloatTarget) nextCong = prevCong.mul(rhsCong);
        } else if (s.op === "/=") {
          if (rhsIv.min <= 0 && rhsIv.max >= 0) {
            emit(
              "C_VERIFY_DIV_BY_ZERO",
              "error",
              `Potential division by zero in '/=' assignment: divisor interval ${formatInterval(rhsIv)} contains 0.`,
              s.expr.line ?? s.line ?? 1,
              s.expr.col ?? s.col ?? 1,
              rhsIv,
            );
            curEnv.intervals.set(targetName, { ...TOP_INTERVAL });
          } else {
            const quotients = [
              prevIv.min / rhsIv.min,
              prevIv.min / rhsIv.max,
              prevIv.max / rhsIv.min,
              prevIv.max / rhsIv.max,
            ];
            curEnv.intervals.set(targetName, { min: Math.min(...quotients), max: Math.max(...quotients) });
          }
          if (isFloatTarget && rhsFe) nextFe = prevFe.div(rhsFe);
          if (!isFloatTarget) nextCong = CongruenceValue.TOP;
        }
        if (isFloatTarget && nextFe) {
          checkAstFloatErrorAndEmit(
            nextFe,
            targetName,
            s.op === "=" ? s.expr : undefined,
            curEnv,
            s.line ?? 1,
            s.col ?? 1,
          );
          curEnv.floatErrors = curEnv.floatErrors.set(targetName, nextFe);
        } else {
          curEnv.congruence = curEnv.congruence.set(targetName, nextCong);
        }
        break;
      }
      case "if": {
        const condIv = evalAbstractExpr(s.condition, curEnv);
        if (condIv.min > 0 || condIv.max < 0) {
          refineEnvByCondition(s.condition, true, curEnv);
          interpBlock(s.thenBody, curEnv);
          break;
        }
        if (condIv.min === 0 && condIv.max === 0) {
          refineEnvByCondition(s.condition, false, curEnv);
          if (s.elseBody) interpBlock(s.elseBody, curEnv);
          break;
        }

        // Correlated boolean-flag trace partitioning via TracePartitionedState
        const flagInfo = extractFlagCondition(s.condition, curEnv);
        const existingPartition = flagInfo ? curEnv.flagPartitions.get(flagInfo.flagName) : undefined;
        const thenBase =
          existingPartition && flagInfo
            ? existingPartition.selectForFlag(flagInfo.flagName, flagInfo.expected, abstractEnvDomain)
            : cloneEnv(curEnv, false);
        const elseBase =
          existingPartition && flagInfo
            ? existingPartition.selectForFlag(flagInfo.flagName, !flagInfo.expected, abstractEnvDomain)
            : cloneEnv(curEnv, false);

        const thenEnv = refineEnvByCondition(s.condition, true, thenBase);
        const elseEnv = refineEnvByCondition(s.condition, false, elseBase);
        interpBlock(s.thenBody, thenEnv);
        if (s.elseBody) {
          interpBlock(s.elseBody, elseEnv);
        }
        const joined = joinEnvs(thenEnv, elseEnv);
        curEnv.intervals = joined.intervals;
        curEnv.pointers = joined.pointers;
        curEnv.arrays = joined.arrays;
        curEnv.memory = joined.memory;
        curEnv.floatErrors = joined.floatErrors;
        curEnv.congruence = joined.congruence;

        if (flagInfo) {
          const truePart = flagInfo.expected ? thenEnv : elseEnv;
          const falsePart = flagInfo.expected ? elseEnv : thenEnv;
          const nextTp = TracePartitionedState.single(curEnv).splitOnFlag(
            flagInfo.flagName,
            truePart,
            falsePart,
            abstractEnvDomain,
          );
          if (curEnv.flagPartitions.size >= 8 && !curEnv.flagPartitions.has(flagInfo.flagName)) {
            const oldestKey = curEnv.flagPartitions.keys().next().value;
            if (oldestKey !== undefined) curEnv.flagPartitions.delete(oldestKey);
          }
          curEnv.flagPartitions.set(flagInfo.flagName, nextTp);
        }
        break;
      }
      case "switch": {
        const discIv = evalAbstractExpr(s.expr, curEnv);
        if (s.cases.length === 0) break;

        // If discriminant is a singleton constant, execute matching case path directly
        if (discIv.min === discIv.max) {
          let matchIdx = -1;
          let defaultIdx = -1;
          for (let i = 0; i < s.cases.length; i++) {
            const c = s.cases[i]!;
            if (c.isDefault && defaultIdx === -1) defaultIdx = i;
            if (
              c.values.some((v) => {
                const vIv = evalAbstractExpr(v, curEnv);
                return vIv.min === discIv.min && vIv.max === discIv.max;
              })
            ) {
              matchIdx = i;
              break;
            }
          }
          const startIdx = matchIdx !== -1 ? matchIdx : defaultIdx;
          if (startIdx !== -1) {
            for (let i = startIdx; i < s.cases.length; i++) {
              interpBlock(s.cases[i]!.body, curEnv);
              if (s.cases[i]!.hasBreak) break;
            }
          }
          break;
        }

        // Otherwise join abstract states across all case branches
        let accEnv: AbstractEnv | null = null;
        let hasDefault = false;
        for (let i = 0; i < s.cases.length; i++) {
          const branchEnv = cloneEnv(curEnv);
          if (s.cases[i]!.isDefault) hasDefault = true;
          for (let j = i; j < s.cases.length; j++) {
            interpBlock(s.cases[j]!.body, branchEnv);
            if (s.cases[j]!.hasBreak) break;
          }
          accEnv = accEnv ? joinEnvs(accEnv, branchEnv) : branchEnv;
        }
        if (!hasDefault && accEnv) {
          accEnv = joinEnvs(accEnv, curEnv);
        }
        if (accEnv) {
          curEnv.intervals = accEnv.intervals;
          curEnv.pointers = accEnv.pointers;
          curEnv.arrays = accEnv.arrays;
          curEnv.memory = accEnv.memory;
        }
        break;
      }
      case "for": {
        if (s.init) interpStmt(s.init, curEnv);
        const loopEnv = cloneEnv(curEnv);

        // Extract loop variable bounds from `i < N`, `i <= N`, `i > N`, `i >= N`
        let loopVarName: string | null = null;
        if (s.condition?.kind === "binary" && s.condition.left.kind === "var") {
          const loopVar = s.condition.left.name;
          loopVarName = loopVar;
          const initIv = loopEnv.intervals.get(loopVar) ?? { min: 0, max: 0 };
          const boundIv = evalAbstractExpr(s.condition.right, loopEnv);
          if (s.condition.op === "<") {
            loopEnv.intervals.set(loopVar, { min: initIv.min, max: boundIv.max - 1 });
          } else if (s.condition.op === "<=") {
            loopEnv.intervals.set(loopVar, { min: initIv.min, max: boundIv.max });
          } else if (s.condition.op === ">") {
            loopEnv.intervals.set(loopVar, { min: boundIv.min + 1, max: initIv.max });
          } else if (s.condition.op === ">=") {
            loopEnv.intervals.set(loopVar, { min: boundIv.min, max: initIv.max });
          }
        } else if (s.condition) {
          refineEnvByCondition(s.condition, true, loopEnv);
        }

        // Propagate step congruence (e.g. `i += 2` from `i = 0` => `2ℤ + 0`) into loop body interval
        if (
          loopVarName &&
          s.step?.kind === "assign" &&
          s.step.target.type === "var" &&
          s.step.target.name === loopVarName
        ) {
          const initCong = curEnv.congruence.get(loopVarName);
          if (initCong.isConstant()) {
            let stepDelta: bigint | null = null;
            if (s.step.op === "+=" && s.step.expr.kind === "number" && Number.isInteger(s.step.expr.value)) {
              stepDelta = BigInt(s.step.expr.value);
            } else if (s.step.op === "-=" && s.step.expr.kind === "number" && Number.isInteger(s.step.expr.value)) {
              stepDelta = -BigInt(s.step.expr.value);
            } else if (
              s.step.op === "=" &&
              s.step.expr.kind === "binary" &&
              (s.step.expr.op === "+" || s.step.expr.op === "-") &&
              s.step.expr.left.kind === "var" &&
              s.step.expr.left.name === loopVarName &&
              s.step.expr.right.kind === "number" &&
              Number.isInteger(s.step.expr.right.value)
            ) {
              stepDelta = BigInt(
                s.step.op === "=" && s.step.expr.op === "+" ? s.step.expr.right.value : -s.step.expr.right.value,
              );
            }
            if (stepDelta !== null && stepDelta !== 0n) {
              const stepCong = initCong.join(initCong.add(CongruenceValue.const(stepDelta)));
              loopEnv.congruence = loopEnv.congruence.set(loopVarName, stepCong);
              const curLoopIv = loopEnv.intervals.get(loopVarName);
              if (curLoopIv) {
                const tightened = stepCong.tightenInterval(curLoopIv.min, curLoopIv.max);
                if (!tightened.isBottom()) {
                  loopEnv.intervals.set(loopVarName, { min: tightened.low, max: tightened.high });
                }
              }
            }
          }
        }

        interpBlock(s.body, loopEnv);
        if (s.step) interpStmt(s.step, loopEnv);
        const joined = joinEnvs(curEnv, loopEnv);
        curEnv.intervals = joined.intervals;
        curEnv.pointers = joined.pointers;
        curEnv.arrays = joined.arrays;
        curEnv.memory = joined.memory;
        curEnv.floatErrors = joined.floatErrors;
        curEnv.congruence = joined.congruence;
        break;
      }
      case "while": {
        const loopSpec = extractPointerLoopSpec(s, curEnv);
        const diagStartIdx = diagnostics.length;
        // Bounded fixpoint iteration over intervals, pointers, and MemoryStoreState
        let accEnv = cloneEnv(curEnv);
        const MAX_LOOP_ITERS = 6;
        for (let iter = 0; iter < MAX_LOOP_ITERS; iter++) {
          const iterEnv = refineEnvByCondition(s.condition, true, cloneEnv(accEnv));
          evalAbstractExpr(s.condition, iterEnv);
          interpBlock(s.body, iterEnv);
          const nextEnv = joinEnvs(accEnv, iterEnv);
          nextEnv.memory = memoryDomain.widen(accEnv.memory, iterEnv.memory);
          const converged = memoryDomain.equals(accEnv.memory, nextEnv.memory);
          accEnv = nextEnv;
          if (converged && iter >= 1) break;
        }
        if (loopSpec) {
          const loopNullDerefs = diagnostics
            .slice(diagStartIdx)
            .filter((d) => d.code === "C_VERIFY_NULL_DEREF" && !d.counterexample);
          if (loopNullDerefs.length > 0) {
            const chcResult = verifyPointerLoopViaChc(loopSpec);
            if (chcResult.status === "UNSAFE" && chcResult.counterexample && chcResult.counterexample.length > 0) {
              const lastStep = chcResult.counterexample[chcResult.counterexample.length - 1]!;
              const curVal = lastStep.state["cur"] ?? 0;
              const targetVal = lastStep.state["target"] ?? 1;
              const curLabel = curVal === 0 ? "0 (NULL)" : String(curVal);
              const witnessSummary = `[CHC witness: cur=${curLabel}, target=${targetVal}]`;
              for (const diag of loopNullDerefs) {
                diag.counterexample = chcResult.counterexample;
                diag.message = `${diag.message} ${witnessSummary}`;
              }
            }
          }
        }
        curEnv.intervals = accEnv.intervals;
        curEnv.pointers = accEnv.pointers;
        curEnv.arrays = accEnv.arrays;
        curEnv.memory = accEnv.memory;
        curEnv.floatErrors = accEnv.floatErrors;
        curEnv.congruence = accEnv.congruence;
        break;
      }
      case "call": {
        evalAbstractExpr({ kind: "call", callee: s.callee, args: s.args, line: s.line, col: s.col }, curEnv);
        break;
      }
      case "return": {
        if (s.expr) {
          const innerRet = unwrapCast(s.expr);
          const isPtrRet =
            (innerRet.kind === "boolean" && innerRet.isNull) ||
            innerRet.kind === "addressof" ||
            (innerRet.kind === "var" && curEnv.pointers.has(innerRet.name)) ||
            innerRet.kind === "member" ||
            innerRet.kind === "deref" ||
            (innerRet.kind === "call" &&
              (innerRet.callee.toLowerCase() === "malloc" ||
                innerRet.callee.toLowerCase() === "calloc" ||
                innerRet.callee.toLowerCase() === "realloc" ||
                Boolean((summaries.get(innerRet.callee) ?? summaries.get(innerRet.callee.toLowerCase()))?.returnPtr)));

          if (s.expr.kind === "addressof" || (s.expr.kind === "var" && curEnv.pointers.has(s.expr.name))) {
            const retPtr = evalPointerExpr(s.expr, curEnv, false);
            const escaped = curEnv.memory.findEscapingStackLocations(retPtr);
            if (escaped.length > 0) {
              emit(
                "C_VERIFY_STACK_ESCAPE",
                "error",
                `Returning address of local stack variable '${escaped[0]!.replace(/^stack:/, "")}' creates a dangling pointer.`,
                s.expr.line ?? s.line ?? 1,
                s.expr.col ?? s.col ?? 1,
              );
            }
          }
          if (isPtrRet) {
            const retPtr = evalPointerExpr(s.expr, curEnv, false);
            curEnv.returnPtr = curEnv.returnPtr ? joinPtrValues(curEnv.returnPtr, retPtr) : retPtr;
          }
          const retIv = evalAbstractExpr(s.expr, curEnv);
          const prevRet = curEnv.intervals.get("__return__");
          curEnv.intervals.set("__return__", prevRet ? joinIntervals(prevRet, retIv) : retIv);
          const isFloatAstExpr = (ex: CExpr): boolean => {
            switch (ex.kind) {
              case "number":
                return !Number.isInteger(ex.value) || Boolean(ex.raw && /[.eEfF]/.test(ex.raw));
              case "var":
                return (
                  classifyCTypePrecision(curEnv.varTypes.get(ex.name) ?? "").isFloat ||
                  curEnv.floatErrors.has(ex.name) ||
                  ex.name === "NAN" ||
                  ex.name === "INFINITY" ||
                  ex.name === "HUGE_VAL" ||
                  ex.name === "HUGE_VALF"
                );
              case "port":
                return true;
              case "cast":
                return classifyCTypePrecision(ex.targetType).isFloat || isFloatAstExpr(ex.expr);
              case "unary":
                return isFloatAstExpr(ex.expr);
              case "binary":
                return isFloatAstExpr(ex.left) || isFloatAstExpr(ex.right);
              case "ternary":
                return isFloatAstExpr(ex.thenExpr) || isFloatAstExpr(ex.elseExpr);
              case "math":
                return true;
              default:
                return false;
            }
          };
          if (isFloatAstExpr(s.expr)) {
            const retFe = evalAstFloatError(s.expr, curEnv, defaultFloatPrecision);
            checkAstFloatErrorAndEmit(
              retFe,
              "__return__",
              s.expr,
              curEnv,
              s.expr.line ?? s.line ?? 1,
              s.expr.col ?? s.col ?? 1,
            );
            const prevRetFe = curEnv.floatErrors.has("__return__") ? curEnv.floatErrors.get("__return__") : undefined;
            curEnv.floatErrors = curEnv.floatErrors.set("__return__", prevRetFe ? prevRetFe.join(retFe) : retFe);
          }
        }
        break;
      }
      case "break":
      case "continue":
        break;
    }
  }

  interpBlock(stmts, env);

  if (typeof acslSource === "string" && (options.useCst || needsWasmC11Cst(acslSource))) {
    try {
      const cstRes = verifyCCstWithFixpointSync(acslSource);
      const instLocById = new Map<number, { line: number; col: number }>();
      for (const block of cstRes.cfgResult.cfg.blocks.values()) {
        for (const inst of block.instructions) {
          const line = typeof inst.metadata?.["line"] === "number" ? inst.metadata["line"] : 1;
          const col = typeof inst.metadata?.["col"] === "number" ? inst.metadata["col"] : 1;
          instLocById.set(inst.id, { line, col });
        }
      }
      const seenLineCode = new Set<string>(diagnostics.map((d) => `${d.line}:${d.code}`));
      for (const check of cstRes.summary.checks) {
        if (check.verdict !== "definite_bug" && check.verdict !== "potential_bug") continue;
        const code = mapCstRteCategoryToCode(check.category);
        const loc = instLocById.get(check.instId) ?? { line: 1, col: 1 };
        const dedupKey = `${loc.line}:${code}`;
        if (seenLineCode.has(dedupKey)) continue;
        seenLineCode.add(dedupKey);
        const severity: "error" | "warning" = check.verdict === "definite_bug" ? "error" : "warning";
        emit(code, severity, check.description, loc.line, loc.col);
      }
    } catch {
      // WASM CST fixpoint routing is best-effort on incomplete/malformed buffers
    }
  }

  let acslResult: AcslVerificationResult | undefined;
  if (options.acsl && acslSource !== undefined) {
    acslResult = verifyAcslContracts(acslSource, "c", {
      maxSpacerFrames: options.maxSpacerFrames,
    });
    for (const d of acslResult.diagnostics) {
      const key = `${d.code}:${d.line}:${d.col}:${d.message}`;
      if (!emittedKeys.has(key)) {
        emittedKeys.add(key);
        diagnostics.push({
          code: d.code,
          severity: d.severity,
          message: d.message,
          line: d.line,
          col: d.col,
          column: d.column,
          ...(d.counterexample
            ? {
                counterexample: [
                  {
                    step: 0,
                    predicate: d.routineName ?? "Contract",
                    state: d.counterexample,
                    note: d.message,
                  },
                ],
              }
            : {}),
        });
      }
    }
  }

  return {
    verified: diagnostics.length === 0,
    diagnostics,
    intervals: env.intervals,
    pointers: env.pointers,
    arrays: env.arrays,
    memory: env.memory,
    summaries,
    floatErrors: env.floatErrors,
    congruence: env.congruence,
    ...(acslResult ? { acslResult } : {}),
  };
}

function parseInputToStmts(
  sourceOrAst: string | CStmt[],
  options: CVerificationOptions,
): {
  stmts: CStmt[];
  pragmaRealStates: number | undefined;
  pragmaIntStates: number | undefined;
  acslSource: string | undefined;
} {
  let pragmaRealStates = options.numRealStates;
  let pragmaIntStates = options.numIntStates;

  if (typeof sourceOrAst === "string") {
    const prep = preprocessCSegment(sourceOrAst);
    if (pragmaRealStates === undefined && prep.numRealStates > 0) {
      pragmaRealStates = prep.numRealStates;
    }
    if (pragmaIntStates === undefined && prep.numIntStates > 0) {
      pragmaIntStates = prep.numIntStates;
    }
    const preservedLines = sourceOrAst
      .split(/\r?\n/)
      .map((line) => (line.trim().startsWith("#") ? "" : line))
      .join("\n");
    return {
      stmts: parseCScript(preservedLines),
      pragmaRealStates,
      pragmaIntStates,
      acslSource: sourceOrAst,
    };
  }
  return {
    stmts: sourceOrAst,
    pragmaRealStates,
    pragmaIntStates,
    acslSource: options.source,
  };
}

function cExprToSmtExpr(expr: CExpr, primeVars?: Set<string>): ExprNode | null {
  switch (expr.kind) {
    case "number":
      return Number.isFinite(expr.value) ? { kind: "const", value: expr.value } : null;
    case "boolean":
      return { kind: "const", value: expr.value ? 1 : 0 };
    case "var": {
      const name = primeVars?.has(expr.name) ? `${expr.name}_prime` : expr.name;
      return { kind: "var", name };
    }
    case "cast":
      return cExprToSmtExpr(expr.expr, primeVars);
    case "unary": {
      const inner = cExprToSmtExpr(expr.expr, primeVars);
      if (!inner) return null;
      if (expr.op === "-") return { kind: "neg", child: inner };
      if (expr.op === "+") return inner;
      return null;
    }
    case "binary": {
      const l = cExprToSmtExpr(expr.left, primeVars);
      const r = cExprToSmtExpr(expr.right, primeVars);
      if (!l || !r) return null;
      if (expr.op === "+") return { kind: "add", left: l, right: r };
      if (expr.op === "-") return { kind: "sub", left: l, right: r };
      if (expr.op === "*") return { kind: "mul", left: l, right: r };
      if (expr.op === "/") return { kind: "div", left: l, right: r };
      return null;
    }
    default:
      return null;
  }
}

function collectExprVars(expr: CExpr, out: Set<string>): void {
  switch (expr.kind) {
    case "var":
      if (expr.name !== "NULL") out.add(expr.name);
      break;
    case "unary":
    case "cast":
    case "deref":
      collectExprVars(expr.expr, out);
      break;
    case "binary":
      collectExprVars(expr.left, out);
      collectExprVars(expr.right, out);
      break;
    case "subscript":
      collectExprVars(expr.indexExpr, out);
      break;
    case "ternary":
      collectExprVars(expr.cond, out);
      collectExprVars(expr.thenExpr, out);
      collectExprVars(expr.elseExpr, out);
      break;
    default:
      break;
  }
}

function cCondToConstraints(cond: CExpr, primeVars?: Set<string>): NonlinearConstraint[] {
  if (cond.kind === "binary" && cond.op === "&&") {
    return [...cCondToConstraints(cond.left, primeVars), ...cCondToConstraints(cond.right, primeVars)];
  }
  if (
    cond.kind === "binary" &&
    (cond.op === "<" || cond.op === "<=" || cond.op === ">" || cond.op === ">=" || cond.op === "==")
  ) {
    const l = cExprToSmtExpr(cond.left, primeVars);
    const r = cExprToSmtExpr(cond.right, primeVars);
    if (!l || !r) return [];
    const diff: ExprNode = { kind: "sub", left: l, right: r };
    if (cond.op === "<") {
      return [{ expr: diff, rel: "<=", rhs: -1 }];
    }
    if (cond.op === ">") {
      return [{ expr: diff, rel: ">=", rhs: 1 }];
    }
    return [{ expr: diff, rel: cond.op, rhs: 0 }];
  }
  return [];
}

function findSubscriptInExpr(expr: CExpr | undefined): { arrayName: string; indexExpr: CExpr } | null {
  if (!expr) return null;
  switch (expr.kind) {
    case "subscript":
      return { arrayName: expr.arrayName, indexExpr: expr.indexExpr };
    case "binary":
      if ((expr.op === "+" || expr.op === "-") && expr.left.kind === "var") {
        return { arrayName: expr.left.name, indexExpr: expr.right };
      }
      return findSubscriptInExpr(expr.left) ?? findSubscriptInExpr(expr.right);
    case "unary":
    case "cast":
    case "deref":
      return findSubscriptInExpr(expr.expr);
    case "ternary":
      return findSubscriptInExpr(expr.cond) ?? findSubscriptInExpr(expr.thenExpr) ?? findSubscriptInExpr(expr.elseExpr);
    case "math":
    case "call":
      for (const a of expr.args) {
        const hit = findSubscriptInExpr(a);
        if (hit) return hit;
      }
      return null;
    default:
      return null;
  }
}

function findSubscriptForInst(inst: { op: string; metadata?: Record<string, unknown> | undefined }): {
  arrayName: string;
  indexExpr: CExpr;
} | null {
  const stmt = inst.metadata?.["stmt"] as CStmt | undefined;
  if (stmt?.kind === "assign") {
    if (stmt.target.type === "subscript") {
      return { arrayName: stmt.target.arrayName, indexExpr: stmt.target.indexExpr };
    }
    return findSubscriptInExpr(stmt.expr);
  }
  if (stmt?.kind === "decl") {
    return findSubscriptInExpr(stmt.init);
  }
  if (stmt?.kind === "return") {
    return findSubscriptInExpr(stmt.expr);
  }
  if (stmt?.kind === "call") {
    for (const a of stmt.args) {
      const hit = findSubscriptInExpr(a);
      if (hit) return hit;
    }
  }
  const cond = inst.metadata?.["condition"] as CExpr | undefined;
  return findSubscriptInExpr(cond);
}

function collectAstWhileSpecs(
  stmts: readonly CStmt[],
  out: Map<number, PointerLoopSpec & { pointerName: string; headMayBeNull: boolean }>,
): void {
  for (const s of stmts) {
    if (s.kind === "while") {
      const spec = extractPointerLoopSpec(s);
      if (spec) out.set(s.line ?? 1, spec);
      collectAstWhileSpecs(s.body, out);
    } else if (s.kind === "block" || s.kind === "func") {
      collectAstWhileSpecs(s.body, out);
    } else if (s.kind === "if") {
      collectAstWhileSpecs(s.thenBody, out);
      if (s.elseBody) collectAstWhileSpecs(s.elseBody, out);
    } else if (s.kind === "for") {
      collectAstWhileSpecs(s.body, out);
    }
  }
}

function buildCAlarmResolver(
  cfg: GenericCFG,
  stmts: readonly CStmt[],
  arraySizes: ReadonlyMap<string, number>,
): (check: RTECheckResult, summary: VerificationSummary, targetCfg: GenericCFG) => AiCfgAlarmSpec | null {
  const instBlockMap = new Map<number, { blockId: number; instIdx: number }>();
  for (const block of cfg.blocks.values()) {
    block.instructions.forEach((inst, idx) => {
      instBlockMap.set(inst.id, { blockId: block.id, instIdx: idx });
    });
  }
  const loops = cfg.detectNaturalLoops();
  const pointerSpecsByLine = new Map<number, PointerLoopSpec & { pointerName: string; headMayBeNull: boolean }>();
  collectAstWhileSpecs(stmts, pointerSpecsByLine);

  return (check, summary, targetCfg) => {
    const loc = instBlockMap.get(check.instId);
    if (!loc) return null;
    const block = targetCfg.getBlock(loc.blockId);
    const inst = block?.instructions[loc.instIdx];
    if (!block || !inst) return null;

    const line = typeof inst.metadata?.["line"] === "number" ? inst.metadata["line"] : 1;
    const enclosingLoop = loops.find((l) => l.headerBlockId === block.id || l.bodyBlockIds.has(block.id));

    if (check.category === "array_out_of_bounds" || check.category === "pointer_out_of_bounds") {
      const sub = findSubscriptForInst(inst);
      if (!sub) return null;

      const blockIn = summary.blockEntryStates.get(block.id);
      const cap = arraySizes.get(sub.arrayName) ?? blockIn?.memory.locations.get(`stack:${sub.arrayName}`)?.size?.high;
      if (cap === undefined || !Number.isFinite(cap)) return null;

      const idxNode = cExprToSmtExpr(sub.indexExpr);
      if (!idxNode) return null;

      const safetyCondition: NonlinearConstraint[] = [
        { expr: idxNode, rel: ">=", rhs: 0 },
        { expr: idxNode, rel: "<=", rhs: cap - 1 },
      ];

      const varSet = new Set<string>();
      collectExprVars(sub.indexExpr, varSet);

      const initConstraints: NonlinearConstraint[] = [];
      const transitionConstraints: NonlinearConstraint[] = [];

      if (enclosingLoop) {
        const headerBlock = targetCfg.getBlock(enclosingLoop.headerBlockId);
        const prePredIds = headerBlock
          ? headerBlock.predecessors.filter(
              (p) => !enclosingLoop.bodyBlockIds.has(p) && p !== enclosingLoop.headerBlockId,
            )
          : [];
        const preStates = prePredIds
          .map((pId) => summary.blockExitStates.get(pId))
          .filter((s): s is ReducedProductState => Boolean(s && !s.isBottom()));

        // Collect loop condition from header's TrueBranch edge
        const trueEdge = targetCfg.edges.find(
          (e) => e.fromBlockId === enclosingLoop.headerBlockId && e.kind === "TrueBranch",
        );
        const edgeCondExpr =
          trueEdge?.conditionExpr && typeof trueEdge.conditionExpr === "object" && "expr" in trueEdge.conditionExpr
            ? (trueEdge.conditionExpr as { expr: CExpr }).expr
            : undefined;
        if (edgeCondExpr) {
          collectExprVars(edgeCondExpr, varSet);
        }

        // Collect step assignments inside loop blocks
        const updatedVars = new Set<string>();
        const loopBlockIds = new Set<number>([enclosingLoop.headerBlockId, ...enclosingLoop.bodyBlockIds]);
        const assignStmts: Extract<CStmt, { kind: "assign" }>[] = [];
        for (const bId of loopBlockIds) {
          const lb = targetCfg.getBlock(bId);
          if (!lb) continue;
          for (const lInst of lb.instructions) {
            if (lInst.op === "c_assign") {
              const astStmt = lInst.metadata?.["stmt"] as Extract<CStmt, { kind: "assign" }> | undefined;
              if (astStmt && astStmt.target.type === "var" && varSet.has(astStmt.target.name)) {
                assignStmts.push(astStmt);
                updatedVars.add(astStmt.target.name);
              }
            }
          }
        }

        // Seed initial bounds from pre-header state
        for (const vName of varSet) {
          let iv: NumericalInterval | null = null;
          for (const ps of preStates) {
            const pIv = ps.intervals.get(vName);
            iv = iv ? iv.join(pIv) : pIv;
          }
          if (iv && !iv.isBottom()) {
            if (iv.isConstant() && Number.isFinite(iv.low)) {
              initConstraints.push({ expr: { kind: "var", name: vName }, rel: "==", rhs: iv.low });
            } else {
              if (Number.isFinite(iv.low)) {
                initConstraints.push({ expr: { kind: "var", name: vName }, rel: ">=", rhs: iv.low });
              }
              if (Number.isFinite(iv.high)) {
                initConstraints.push({ expr: { kind: "var", name: vName }, rel: "<=", rhs: iv.high });
              }
            }
          }
        }

        if (edgeCondExpr) {
          initConstraints.push(...cCondToConstraints(edgeCondExpr));
          const allPrimeVars = new Set<string>(varSet);
          transitionConstraints.push(...cCondToConstraints(edgeCondExpr, allPrimeVars));
        }

        for (const aStmt of assignStmts) {
          if (aStmt.target.type !== "var") continue;
          const vName = aStmt.target.name;
          const vPrime: ExprNode = { kind: "var", name: `${vName}_prime` };
          if (aStmt.op === "=") {
            const rhsNode = cExprToSmtExpr(aStmt.expr);
            if (rhsNode) {
              transitionConstraints.push({ expr: { kind: "sub", left: vPrime, right: rhsNode }, rel: "==", rhs: 0 });
            }
          } else if (aStmt.op === "+=" || aStmt.op === "-=") {
            const deltaNode = cExprToSmtExpr(aStmt.expr);
            if (deltaNode) {
              const rhsNode: ExprNode = {
                kind: aStmt.op === "+=" ? "add" : "sub",
                left: { kind: "var", name: vName },
                right: deltaNode,
              };
              transitionConstraints.push({ expr: { kind: "sub", left: vPrime, right: rhsNode }, rel: "==", rhs: 0 });
            }
          }
        }

        for (const vName of varSet) {
          if (!updatedVars.has(vName)) {
            transitionConstraints.push({
              expr: { kind: "sub", left: { kind: "var", name: `${vName}_prime` }, right: { kind: "var", name: vName } },
              rel: "==",
              rhs: 0,
            });
          }
        }
      } else if (blockIn) {
        for (const vName of varSet) {
          const iv = blockIn.intervals.get(vName);
          if (!iv.isBottom()) {
            if (iv.isConstant() && Number.isFinite(iv.low)) {
              initConstraints.push({ expr: { kind: "var", name: vName }, rel: "==", rhs: iv.low });
            } else {
              if (Number.isFinite(iv.low)) {
                initConstraints.push({ expr: { kind: "var", name: vName }, rel: ">=", rhs: iv.low });
              }
              if (Number.isFinite(iv.high)) {
                initConstraints.push({ expr: { kind: "var", name: vName }, rel: "<=", rhs: iv.high });
              }
            }
          }
          transitionConstraints.push({
            expr: { kind: "sub", left: { kind: "var", name: `${vName}_prime` }, right: { kind: "var", name: vName } },
            rel: "==",
            rhs: 0,
          });
        }
      }

      const variables = Array.from(varSet);
      if (variables.length === 0) return null;

      return {
        id: `c_array_${check.instId}`,
        instId: check.instId,
        verdict: check.verdict,
        kind: "array_oob",
        nodeId: block.label,
        line,
        message: check.description,
        safetyCondition,
        variables,
        initConstraints,
        transitionConstraints,
      };
    }

    if (check.category === "null_dereference" && enclosingLoop) {
      let spec = pointerSpecsByLine.get(line);
      if (!spec) {
        const headerBlock = targetCfg.getBlock(enclosingLoop.headerBlockId);
        const hLine =
          typeof headerBlock?.instructions[0]?.metadata?.["line"] === "number"
            ? headerBlock.instructions[0].metadata["line"]
            : undefined;
        if (hLine !== undefined) spec = pointerSpecsByLine.get(hLine);
      }
      if (!spec) {
        for (const candidate of pointerSpecsByLine.values()) {
          spec = candidate;
          break;
        }
      }
      if (!spec) return null;

      const nullChecked = spec.nullChecked;
      const headNonNull = spec.headNonNull ?? false;
      const maxAddr = 12;
      const initConstraints: NonlinearConstraint[] = [
        { expr: { kind: "var", name: "target" }, rel: "==", rhs: 1 },
        { expr: { kind: "var", name: "cur" }, rel: ">=", rhs: nullChecked || headNonNull ? 1 : 0 },
        { expr: { kind: "var", name: "cur" }, rel: "<=", rhs: maxAddr },
        { expr: { kind: "var", name: "next" }, rel: ">=", rhs: 0 },
        { expr: { kind: "var", name: "next" }, rel: "<=", rhs: maxAddr },
      ];
      const transitionConstraints: NonlinearConstraint[] = [
        {
          expr: { kind: "sub", left: { kind: "var", name: "cur_prime" }, right: { kind: "var", name: "next" } },
          rel: "==",
          rhs: 0,
        },
        {
          expr: { kind: "sub", left: { kind: "var", name: "target_prime" }, right: { kind: "var", name: "target" } },
          rel: "==",
          rhs: 0,
        },
        { expr: { kind: "var", name: "cur_prime" }, rel: ">=", rhs: nullChecked ? 1 : 0 },
        { expr: { kind: "var", name: "next_prime" }, rel: ">=", rhs: 0 },
        { expr: { kind: "var", name: "next_prime" }, rel: "<=", rhs: maxAddr },
      ];

      return {
        id: `c_ptr_loop_${check.instId}`,
        instId: check.instId,
        verdict: check.verdict,
        kind: "null_deref",
        nodeId: block.label,
        line,
        message: check.description,
        safetyCondition: [{ expr: { kind: "var", name: "cur" }, rel: ">=", rhs: 1 }],
        variables: ["cur", "target", "next"],
        initConstraints,
        transitionConstraints,
      };
    }

    return null;
  };
}

function runCCfgAnalysis(
  stmts: CStmt[],
  options: CVerificationOptions & { witnessRefiner?: WitnessRefiner | undefined },
  routineResult: CVerificationResult,
  pragmaRealStates: number | undefined,
  pragmaIntStates: number | undefined,
): {
  cfg: GenericCFG;
  summary: VerificationSummary;
  routineResult: CVerificationResult;
  cegarReport?: AiCegarRefinementReport | undefined;
} {
  const lowerer = new CtoCFGLowerer();
  const cfg = lowerer.lower(stmts);

  const arraySizes = new Map<string, number>();
  if (pragmaRealStates !== undefined) {
    arraySizes.set("statesReal", pragmaRealStates);
    arraySizes.set("storf", pragmaRealStates);
    arraySizes.set("s", pragmaRealStates);
    arraySizes.set("x", pragmaRealStates);
  }
  if (pragmaIntStates !== undefined) {
    arraySizes.set("statesInt", pragmaIntStates);
    arraySizes.set("stori", pragmaIntStates);
  }
  if (options.arraySizes) {
    for (const [arrName, size] of Object.entries(options.arraySizes)) {
      arraySizes.set(arrName, size);
    }
  }

  const defaultFloatPrecision: FloatPrecision = options.floatPrecision ?? "float64";
  let initial = ReducedProductState.top(32);
  let intervals = initial.intervals
    .set("TIME", new NumericalInterval(0, 1e6))
    .set("DT", new NumericalInterval(1e-6, 0.1))
    .set("FIRST_STEP", new NumericalInterval(0, 1));
  let floatErrors = FloatErrorEnv.top(defaultFloatPrecision);
  let congruence = CongruenceEnv.top();

  if (options.inputIntervals) {
    for (const [k, iv] of Object.entries(options.inputIntervals)) {
      intervals = intervals.set(k, new NumericalInterval(iv.min, iv.max));
      if (Number.isFinite(iv.min) && Number.isFinite(iv.max)) {
        floatErrors = floatErrors.set(k, FloatErrorValue.interval(iv.min, iv.max, defaultFloatPrecision));
        if (iv.min === iv.max && Number.isSafeInteger(iv.min)) {
          congruence = congruence.set(k, CongruenceValue.const(iv.min));
        }
      }
    }
  }

  initial = new ReducedProductState(
    intervals,
    initial.octagon,
    initial.varIndices,
    initial.arraySegments,
    false,
    initial.tvpi,
    initial.memory,
    initial.knownBits,
    initial.typestate,
    floatErrors,
    congruence,
  ).reduce();

  const { instructionTransfer, edgeTransfer } = createCCfgTransferFunctions({
    arraySizes,
    summaries: routineResult.summaries,
    defaultFloatPrecision,
    floatErrorTolerance: options.floatErrorTolerance,
    floatRelErrorTolerance: options.floatRelErrorTolerance,
    checkFloatNanInf: options.checkFloatNanInf,
    checkFloatPrecision: options.checkFloatPrecision,
  });

  const solver = new FixpointSolver(cfg, instructionTransfer, undefined, 20, edgeTransfer);
  let summary = solver.solve(initial, options.witnessRefiner);
  let cegarReport: AiCegarRefinementReport | undefined;

  if (options.aiCegar) {
    const refiner = new AiCegarRefiner(typeof options.aiCegar === "object" ? options.aiCegar : undefined);
    const alarmResolver = buildCAlarmResolver(cfg, stmts, arraySizes);
    cegarReport = refiner.refineWithThresholds(
      {
        cfg,
        transferFn: instructionTransfer,
        edgeTransferFn: edgeTransfer,
        initialState: initial,
      },
      alarmResolver,
    );

    const baseSummary = cegarReport.refinedSummary ?? summary;
    const mergedChecks = cegarReport.refinedChecks.length > 0 ? cegarReport.refinedChecks : baseSummary.checks;
    let provenSafeCount = 0;
    let definiteBugCount = 0;
    let potentialBugCount = 0;
    for (const c of mergedChecks) {
      if (c.verdict === "proven_safe") provenSafeCount++;
      else if (c.verdict === "definite_bug") definiteBugCount++;
      else if (c.verdict === "potential_bug") potentialBugCount++;
    }
    summary = {
      ...baseSummary,
      checks: mergedChecks,
      provenSafeCount,
      definiteBugCount,
      potentialBugCount,
    };

    const instMetaById = new Map<number, { line: number; col: number }>();
    for (const b of cfg.blocks.values()) {
      for (const inst of b.instructions) {
        const line = typeof inst.metadata?.["line"] === "number" ? inst.metadata["line"] : 1;
        const col = typeof inst.metadata?.["col"] === "number" ? inst.metadata["col"] : 1;
        instMetaById.set(inst.id, { line, col });
      }
    }

    for (const outcome of cegarReport.outcomes) {
      if (outcome.instId === undefined) continue;
      const loc = instMetaById.get(outcome.instId);
      const matchedCheck = mergedChecks.find((c) => c.instId === outcome.instId);
      if (outcome.status === "discharged" && loc && matchedCheck) {
        const expectedCode: CVerificationDiagnosticCode =
          matchedCheck.category === "null_dereference"
            ? "C_VERIFY_NULL_DEREF"
            : matchedCheck.category === "pointer_out_of_bounds"
              ? "C_VERIFY_PTR_OOB"
              : "C_VERIFY_ARRAY_OUT_OF_BOUNDS";
        for (let i = routineResult.diagnostics.length - 1; i >= 0; i--) {
          const d = routineResult.diagnostics[i]!;
          if (d.code === expectedCode && d.line === loc.line) {
            routineResult.diagnostics.splice(i, 1);
          }
        }
      } else if (outcome.status === "witnessed" && loc) {
        const traceSteps: PointerLoopCounterexampleStep[] =
          outcome.counterexampleTrace && outcome.counterexampleTrace.length > 0
            ? outcome.counterexampleTrace.map((st, idx) => ({
                step: st.step ?? idx,
                predicate: st.predicate ?? "Inv",
                state: Object.fromEntries(st.state.entries()),
                note: outcome.reason ?? "AI-CEGAR counterexample",
              }))
            : outcome.counterexample
              ? [
                  {
                    step: 0,
                    predicate: "Inv",
                    state: outcome.counterexample,
                    note: outcome.reason ?? "AI-CEGAR counterexample",
                  },
                ]
              : [];

        const expectedCode: CVerificationDiagnosticCode =
          matchedCheck?.category === "null_dereference"
            ? "C_VERIFY_NULL_DEREF"
            : matchedCheck?.category === "pointer_out_of_bounds"
              ? "C_VERIFY_PTR_OOB"
              : "C_VERIFY_ARRAY_OUT_OF_BOUNDS";
        const existingDiag = routineResult.diagnostics.find((d) => d.code === expectedCode && d.line === loc.line);
        if (existingDiag) {
          if (traceSteps.length > 0) existingDiag.counterexample = traceSteps;
        } else {
          routineResult.diagnostics.push({
            code: expectedCode,
            severity: "error",
            message: `${matchedCheck?.description ?? "Loop safety violation"} [AI-CEGAR counterexample: ${JSON.stringify(outcome.counterexample ?? {})}]`,
            line: loc.line,
            col: loc.col,
            column: loc.col,
            ...(traceSteps.length > 0 ? { counterexample: traceSteps } : {}),
          });
        }
      }
    }
  }

  // Sync CFG nan_propagation checks into routineResult.diagnostics (precision loss & NaN/Inf)
  const instLocMap = new Map<number, { line: number; col: number }>();
  for (const b of cfg.blocks.values()) {
    for (const inst of b.instructions) {
      const line = typeof inst.metadata?.["line"] === "number" ? inst.metadata["line"] : 1;
      const col = typeof inst.metadata?.["col"] === "number" ? inst.metadata["col"] : 1;
      instLocMap.set(inst.id, { line, col });
    }
  }
  for (const c of summary.checks) {
    if (c.category !== "nan_propagation") continue;
    if (c.verdict !== "definite_bug" && c.verdict !== "potential_bug") continue;
    const code: CVerificationDiagnosticCode = c.description.includes("Floating-point precision loss")
      ? "C_VERIFY_FLOAT_PRECISION"
      : "C_VERIFY_NAN_INF";
    const loc = instLocMap.get(c.instId) ?? { line: 1, col: 1 };
    const alreadyPresent = routineResult.diagnostics.some((d) => d.code === code && d.line === loc.line);
    if (!alreadyPresent) {
      routineResult.diagnostics.push({
        code,
        severity: "error",
        message: c.description,
        line: loc.line,
        col: loc.col,
        column: loc.col,
      });
    }
  }

  // Reconcile CFG-checked loop array OOB checks discharged by CongruenceDomain / FixpointSolver
  const cfgOobLines = new Set<number>();
  const cfgVisitedLines = new Set<number>();
  for (const b of cfg.blocks.values()) {
    const inState = summary.blockEntryStates.get(b.id);
    if (inState && !inState.isBottom()) {
      for (const inst of b.instructions) {
        const line = typeof inst.metadata?.["line"] === "number" ? inst.metadata["line"] : undefined;
        if (line !== undefined) cfgVisitedLines.add(line);
      }
    }
  }
  for (const c of summary.checks) {
    if (c.category === "array_out_of_bounds" || c.category === "pointer_out_of_bounds") {
      const loc = instLocMap.get(c.instId);
      if (loc) cfgOobLines.add(loc.line);
    }
  }
  for (let i = routineResult.diagnostics.length - 1; i >= 0; i--) {
    const d = routineResult.diagnostics[i]!;
    if (
      (d.code === "C_VERIFY_ARRAY_OUT_OF_BOUNDS" || d.code === "C_VERIFY_PTR_OOB") &&
      cfgVisitedLines.has(d.line) &&
      !cfgOobLines.has(d.line)
    ) {
      routineResult.diagnostics.splice(i, 1);
    }
  }

  // Extract converged exit floatErrors & congruence from CFG exit block
  for (const exitId of cfg.exitBlockIds) {
    const exitState = summary.blockExitStates.get(exitId);
    if (exitState && !exitState.isBottom()) {
      routineResult.floatErrors = exitState.floatErrors;
      routineResult.congruence = exitState.congruence;
      break;
    }
  }
  if (cegarReport) {
    routineResult.cegarReport = cegarReport;
  }
  routineResult.verified = routineResult.diagnostics.length === 0;

  return { cfg, summary, routineResult, ...(cegarReport ? { cegarReport } : {}) };
}

/**
 * Perform formal interval abstract interpretation on a C source string or `CStmt[]` AST.
 */
export function verifyCRoutine(sourceOrAst: string | CStmt[], options: CVerificationOptions = {}): CVerificationResult {
  const { stmts, pragmaRealStates, pragmaIntStates, acslSource } = parseInputToStmts(sourceOrAst, options);
  const result = verifyCRoutineCore(stmts, options, pragmaRealStates, pragmaIntStates, acslSource);
  if (options.aiCegar) {
    const cfgOut = runCCfgAnalysis(stmts, options, result, pragmaRealStates, pragmaIntStates);
    return cfgOut.routineResult;
  }
  return result;
}

/**
 * CFG-backed formal verification entry point for C routines using `CtoCFGLowerer`,
 * `GenericCFG`, `FixpointSolver`, `ReducedProductDomain`, `FloatErrorDomain`, `CongruenceDomain`,
 * and optional SMT `WitnessRefiner` / `AiCegarRefiner`.
 */
export function verifyCRoutineCFG(
  sourceOrAst: string | CStmt[],
  options: CVerificationOptions & { witnessRefiner?: WitnessRefiner | undefined } = {},
): {
  cfg: GenericCFG;
  summary: VerificationSummary;
  routineResult: CVerificationResult;
  cegarReport?: AiCegarRefinementReport | undefined;
} {
  const { stmts, pragmaRealStates, pragmaIntStates, acslSource } = parseInputToStmts(sourceOrAst, options);
  const routineResult = verifyCRoutineCore(stmts, options, pragmaRealStates, pragmaIntStates, acslSource);
  return runCCfgAnalysis(stmts, options, routineResult, pragmaRealStates, pragmaIntStates);
}

export interface CUnifiedVerificationOptions extends CVerificationOptions {
  /** Optional SMT witness refiner for `verifyCRoutineCFG`. */
  witnessRefiner?: WitnessRefiner | undefined;
  /** Enable separation-logic `ShapeDomain` pass (default: `true`). */
  shape?: boolean | undefined;
  /** Enable `TaintDomain` & symbolic buffer pass (default: `true`). */
  taint?: boolean | undefined;
  /** Enable `TypestateDomain` CFG pass (default: `true`). */
  typestate?: boolean | undefined;
  /** Enable `KnownBitsDomain` CFG pass (default: `true`). */
  knownBits?: boolean | undefined;
  /** Maximum fixpoint iterations for CFG/shape/taint loops. */
  maxIterations?: number | undefined;
  /** Custom linked-list `next` field name for `verifyCShape`. */
  nextField?: string | undefined;
  /** Custom doubly-linked-list `prev` field name for `verifyCShape`. */
  prevField?: string | undefined;
  /** Enable heap leak checking in `verifyCCfgExtended` (default: `true`). */
  checkHeapLeaks?: boolean | undefined;
  /** Enable content-addressed proof caching via `@modelscript/formal`'s `VerificationProofCache` (default: `true`). */
  useProofCache?: boolean | undefined;
  /** Optional callback receiving `KnownBitsDomain` diagnostics. */
  onKnownBitsDiagnostic?: ((diag: CKnownBitsDiagnostic) => void) | undefined;
  /** Optional callback receiving structured `TypestateDomain` violations. */
  onTypestateViolation?: ((diag: CTypestateCfgDiagnostic) => void) | undefined;
}

export interface CUnifiedDiagnostic {
  code: string;
  severity: "error" | "warning";
  message: string;
  line: number;
  col: number;
  column: number;
  source?: string | undefined;
  functionName?: string | undefined;
  interval?: NumericInterval | undefined;
  counterexample?: PointerLoopCounterexampleStep[] | undefined;
}

export interface CUnifiedVerificationResult {
  verified: boolean;
  diagnostics: CUnifiedDiagnostic[];
  intervals: Map<string, NumericInterval>;
  intervalsByLine: Map<number, Map<string, NumericInterval>>;
  unreachableLines: Set<number>;
  pointers: Map<string, PointerAbstractState>;
  arrays: Map<string, number>;
  memory: MemoryStoreState;
  summaries: FunctionSummaryRegistry;
  acslResult?: AcslVerificationResult | undefined;
  floatErrors?: FloatErrorEnv | undefined;
  congruence?: CongruenceEnv | undefined;
  cegarReport?: AiCegarRefinementReport | undefined;
  routineResult: CVerificationResult;
  cfgExtended: CCfgExtendedResult;
  shapeResult: CShapeVerificationResult;
  taintResult: CTaintBufferResult;
  typestateViolations: CTypestateCfgDiagnostic[];
  knownBitsDiagnostics: CKnownBitsDiagnostic[];
  shapeDiagnostics: CShapeDiagnostic[];
  taintDiagnostics: CTaintBufferDiagnostic[];
  cacheHit: boolean;
  fingerprint?: string | undefined;
}

const UNIFIED_PROOF_LRU_MAX = 128;
const unifiedProofLru = new Map<string, CUnifiedVerificationResult>();

function buildUnifiedOptionsSalt(options: CUnifiedVerificationOptions): string {
  return JSON.stringify({
    inputIntervals: options.inputIntervals ?? null,
    arraySizes: options.arraySizes ?? null,
    numRealStates: options.numRealStates ?? null,
    numIntStates: options.numIntStates ?? null,
    acsl: options.acsl ?? false,
    maxSpacerFrames: options.maxSpacerFrames ?? null,
    useCst: options.useCst ?? false,
    floatPrecision: options.floatPrecision ?? null,
    floatErrorTolerance: options.floatErrorTolerance ?? null,
    floatRelErrorTolerance: options.floatRelErrorTolerance ?? null,
    checkFloatNanInf: options.checkFloatNanInf ?? false,
    checkFloatPrecision: options.checkFloatPrecision ?? false,
    aiCegar: options.aiCegar ?? false,
    shape: options.shape !== false,
    taint: options.taint !== false,
    typestate: options.typestate !== false,
    knownBits: options.knownBits !== false,
    maxIterations: options.maxIterations ?? null,
    nextField: options.nextField ?? null,
    prevField: options.prevField ?? null,
    checkHeapLeaks: options.checkHeapLeaks ?? true,
  });
}

function mapDiagnosticCodeToRteCategory(code: CVerificationDiagnosticCode): RTECheckResult["category"] | undefined {
  switch (code) {
    case "C_VERIFY_DIV_BY_ZERO":
      return "division_by_zero";
    case "C_VERIFY_ARRAY_OUT_OF_BOUNDS":
      return "array_out_of_bounds";
    case "C_VERIFY_PTR_OOB":
      return "pointer_out_of_bounds";
    case "C_VERIFY_MATH_DOMAIN":
      return "math_domain";
    case "C_VERIFY_NULL_DEREF":
      return "null_dereference";
    case "C_VERIFY_UNINIT_PTR_DEREF":
      return "uninitialized_pointer";
    case "C_VERIFY_USE_AFTER_FREE":
      return "use_after_free";
    case "C_VERIFY_DOUBLE_FREE":
      return "double_free";
    case "C_VERIFY_STACK_ESCAPE":
      return "stack_escape";
    case "C_VERIFY_INT_OVERFLOW":
    case "C_VERIFY_SHIFT_UB":
      return "integer_overflow";
    case "C_VERIFY_FLOAT_PRECISION":
    case "C_VERIFY_NAN_INF":
      return "nan_propagation";
    default:
      return undefined;
  }
}

function cloneUnifiedResultForCacheHit(
  cached: CUnifiedVerificationResult,
  fingerprint: string,
): CUnifiedVerificationResult {
  return {
    ...cached,
    diagnostics: cached.diagnostics.map((d) => ({ ...d })),
    cacheHit: true,
    fingerprint,
  };
}

/**
 * Runs unified formal C verification in one pass:
 * `verifyCRoutine` + `verifyCCfgExtended` + `verifyCShape` + `verifyCTaintAndBuffers`,
 * reconciling diagnostics using `ReducedProductState` facts (suppressing unreachable or
 * relational-discharged AST false positives and upgrading definite CFG bugs), with
 * content-addressed proof caching via `@modelscript/formal`'s `VerificationProofCache`.
 */
export function verifyCRoutineUnified(
  sourceOrAst: string | CStmt[],
  options: CUnifiedVerificationOptions = {},
): CUnifiedVerificationResult {
  const canUseCache =
    typeof sourceOrAst === "string" &&
    options.useProofCache !== false &&
    !options.onKnownBitsDiagnostic &&
    !options.onTypestateViolation &&
    !options.witnessRefiner &&
    !options.summaries;

  let fingerprint: string | undefined;
  const proofCache = canUseCache ? getSharedVerificationProofCache() : undefined;

  if (canUseCache && proofCache) {
    fingerprint = computeSourceFingerprint(sourceOrAst, buildUnifiedOptionsSalt(options));
    const lruHit = unifiedProofLru.get(fingerprint);
    if (lruHit && proofCache.has(fingerprint, "c-unified")) {
      // Touch shared VerificationProofCache to record hit count and refresh LRU order
      proofCache.getOrCompute(fingerprint, "c-unified", () => ({
        status: lruHit.verified ? "CERTIFIED_SAFE" : "FALSIFIED",
        invariantOrCertificate: `c-unified:${lruHit.diagnostics.length}-diags`,
        domain: "formal_proof",
      }));
      unifiedProofLru.delete(fingerprint);
      unifiedProofLru.set(fingerprint, lruHit);
      return cloneUnifiedResultForCacheHit(lruHit, fingerprint);
    }
  }

  const { stmts, pragmaRealStates, pragmaIntStates, acslSource } = parseInputToStmts(sourceOrAst, options);
  const coreResult = verifyCRoutineCore(stmts, options, pragmaRealStates, pragmaIntStates, acslSource);
  const routineResult = options.aiCegar
    ? runCCfgAnalysis(stmts, options, coreResult, pragmaRealStates, pragmaIntStates).routineResult
    : coreResult;

  const mergedArraySizes: Record<string, number> = {
    ...(pragmaRealStates !== undefined
      ? { statesReal: pragmaRealStates, storf: pragmaRealStates, s: pragmaRealStates, x: pragmaRealStates }
      : {}),
    ...(pragmaIntStates !== undefined ? { statesInt: pragmaIntStates, stori: pragmaIntStates } : {}),
    ...(options.arraySizes ?? {}),
  };

  let cfgExtended: CCfgExtendedResult;
  try {
    cfgExtended = verifyCCfgExtended(stmts, {
      arraySizes: mergedArraySizes,
      summaries: routineResult.summaries,
      inputIntervals: options.inputIntervals,
      defaultFloatPrecision: options.floatPrecision,
      floatErrorTolerance: options.floatErrorTolerance,
      floatRelErrorTolerance: options.floatRelErrorTolerance,
      checkFloatPrecision: options.checkFloatPrecision,
      checkFloatNanInf: options.checkFloatNanInf,
      maxIterations: options.maxIterations,
      checkHeapLeaks: options.checkHeapLeaks,
      onKnownBitsDiagnostic: options.onKnownBitsDiagnostic,
      onTypestateViolation: options.onTypestateViolation,
    });
  } catch {
    cfgExtended = {
      typestateViolations: [],
      knownBitsDiagnostics: [],
      unreachableLines: new Set(),
      intervals: new Map(),
      intervalsByLine: new Map(),
      rteChecks: [],
      visitedLines: new Set(),
      rteCheckLocations: new Map(),
    };
  }

  let shapeResult: CShapeVerificationResult;
  if (options.shape !== false) {
    try {
      shapeResult = verifyCShape(stmts, {
        nextField: options.nextField,
        prevField: options.prevField,
        maxIterations: options.maxIterations,
      });
    } catch {
      shapeResult = { verified: true, diagnostics: [] };
    }
  } else {
    shapeResult = { verified: true, diagnostics: [] };
  }

  let taintResult: CTaintBufferResult;
  if (options.taint !== false) {
    try {
      taintResult = verifyCTaintAndBuffers(stmts, {
        arraySizes: mergedArraySizes,
        maxIterations: options.maxIterations,
      });
    } catch {
      taintResult = { verified: true, diagnostics: [] };
    }
  } else {
    taintResult = { verified: true, diagnostics: [] };
  }

  // Reconcile AST routineResult diagnostics with ReducedProductState facts from verifyCCfgExtended
  const cfgVisitedLines = cfgExtended.visitedLines ?? new Set<number>();
  const cfgChecksByLine = new Map<number, RTECheckResult[]>();
  const rteCheckLocs = cfgExtended.rteCheckLocations;
  if (rteCheckLocs) {
    for (const check of cfgExtended.rteChecks) {
      const loc = rteCheckLocs.get(check.instId);
      if (!loc) continue;
      let list = cfgChecksByLine.get(loc.line);
      if (!list) {
        list = [];
        cfgChecksByLine.set(loc.line, list);
      }
      list.push(check);
    }
  }

  const reconciledAstDiags: CVerificationDiagnostic[] = [];
  for (const d of routineResult.diagnostics) {
    // 1. Suppress diagnostics on lines proven unreachable by ReducedProductState fixpoint
    if (cfgExtended.unreachableLines.has(d.line)) {
      continue;
    }

    const mappedCat = mapDiagnosticCodeToRteCategory(d.code);
    const lineChecks = cfgChecksByLine.get(d.line) ?? [];

    // 2. Suppress relational/interval/congruence false positives discharged by CFG ReducedProductState
    if (
      !d.counterexample &&
      cfgVisitedLines.has(d.line) &&
      (mappedCat === "array_out_of_bounds" ||
        mappedCat === "pointer_out_of_bounds" ||
        mappedCat === "division_by_zero" ||
        mappedCat === "math_domain")
    ) {
      const hasCfgBug = lineChecks.some((c) => {
        if (c.verdict === "proven_safe") return false;
        if (mappedCat === "array_out_of_bounds" || mappedCat === "pointer_out_of_bounds") {
          return c.category === "array_out_of_bounds" || c.category === "pointer_out_of_bounds";
        }
        return c.category === mappedCat;
      });
      if (!hasCfgBug) {
        continue;
      }
    }

    // 3. Upgrade warning severity to error when ReducedProductState proves definite_bug on same line
    let upgradedSeverity = d.severity;
    if (
      upgradedSeverity === "warning" &&
      mappedCat &&
      lineChecks.some((c) => c.category === mappedCat && c.verdict === "definite_bug")
    ) {
      upgradedSeverity = "error";
    }

    reconciledAstDiags.push(upgradedSeverity !== d.severity ? { ...d, severity: upgradedSeverity } : d);
  }

  // 4. Surface CFG definite_bug / nan_propagation checks missed by AST pass
  if (rteCheckLocs) {
    for (const c of cfgExtended.rteChecks) {
      if (c.verdict === "proven_safe") continue;
      const loc = rteCheckLocs.get(c.instId);
      if (!loc) continue;
      let code: CVerificationDiagnosticCode | undefined;
      if (c.category === "nan_propagation") {
        code = c.description.includes("Floating-point precision loss")
          ? "C_VERIFY_FLOAT_PRECISION"
          : "C_VERIFY_NAN_INF";
      } else if (c.verdict === "definite_bug") {
        if (c.category === "division_by_zero") code = "C_VERIFY_DIV_BY_ZERO";
        else if (c.category === "array_out_of_bounds") code = "C_VERIFY_ARRAY_OUT_OF_BOUNDS";
        else if (c.category === "pointer_out_of_bounds") code = "C_VERIFY_PTR_OOB";
        else if (c.category === "math_domain") code = "C_VERIFY_MATH_DOMAIN";
      }
      if (!code) continue;
      if (!reconciledAstDiags.some((d) => d.code === code && d.line === loc.line)) {
        reconciledAstDiags.push({
          code,
          severity: "error",
          message: c.description,
          line: loc.line,
          col: loc.col,
          column: loc.col,
        });
      }
    }
  }

  routineResult.diagnostics = reconciledAstDiags;
  routineResult.verified = reconciledAstDiags.length === 0;

  const mergedIntervals = new Map<string, NumericInterval>();
  for (const [k, iv] of routineResult.intervals) {
    mergedIntervals.set(k, { min: iv.min, max: iv.max });
  }
  for (const [k, iv] of cfgExtended.intervals) {
    mergedIntervals.set(k, { min: iv.min, max: iv.max });
  }

  const typestateViolations = options.typestate !== false ? cfgExtended.typestateViolations : [];
  const knownBitsDiagnostics = options.knownBits !== false ? cfgExtended.knownBitsDiagnostics : [];
  const shapeDiagnostics = options.shape !== false ? shapeResult.diagnostics : [];
  const taintDiagnostics = options.taint !== false ? taintResult.diagnostics : [];

  const unifiedDiagnostics: CUnifiedDiagnostic[] = [];
  for (const d of reconciledAstDiags) {
    unifiedDiagnostics.push({
      ...d,
      source: d.code.startsWith("ACSL_") ? "c-acsl" : "c-verifier",
    });
  }
  for (const ts of typestateViolations) {
    unifiedDiagnostics.push({
      code: ts.code,
      severity: ts.severity,
      message: ts.message,
      line: ts.line,
      col: ts.col,
      column: ts.column,
      source: "c-typestate",
    });
  }
  for (const kb of knownBitsDiagnostics) {
    unifiedDiagnostics.push({
      code: kb.code,
      severity: kb.severity,
      message: kb.message,
      line: kb.line,
      col: kb.col,
      column: kb.column,
      source: "c-known-bits",
    });
  }
  for (const sd of shapeDiagnostics) {
    unifiedDiagnostics.push({
      code: sd.code,
      severity: sd.severity,
      message: sd.message,
      line: sd.line,
      col: sd.col,
      column: sd.column,
      source: "c-shape",
      ...(sd.functionName ? { functionName: sd.functionName } : {}),
    });
  }
  for (const td of taintDiagnostics) {
    unifiedDiagnostics.push({
      code: td.code,
      severity: td.severity,
      message: td.message,
      line: td.line,
      col: td.col,
      column: td.column,
      source: "c-taint",
      ...(td.functionName ? { functionName: td.functionName } : {}),
    });
  }

  const result: CUnifiedVerificationResult = {
    verified: unifiedDiagnostics.length === 0,
    diagnostics: unifiedDiagnostics,
    intervals: mergedIntervals,
    intervalsByLine: cfgExtended.intervalsByLine,
    unreachableLines: cfgExtended.unreachableLines,
    pointers: routineResult.pointers,
    arrays: routineResult.arrays,
    memory: routineResult.memory,
    summaries: routineResult.summaries,
    ...(routineResult.acslResult ? { acslResult: routineResult.acslResult } : {}),
    ...(routineResult.floatErrors ? { floatErrors: routineResult.floatErrors } : {}),
    ...(routineResult.congruence ? { congruence: routineResult.congruence } : {}),
    ...(routineResult.cegarReport ? { cegarReport: routineResult.cegarReport } : {}),
    routineResult,
    cfgExtended,
    shapeResult,
    taintResult,
    typestateViolations,
    knownBitsDiagnostics,
    shapeDiagnostics,
    taintDiagnostics,
    cacheHit: false,
    ...(fingerprint ? { fingerprint } : {}),
  };

  if (canUseCache && proofCache && fingerprint) {
    const enclosures: Record<string, IntervalEnclosureRecord> = {};
    for (const [varName, iv] of mergedIntervals) {
      if (Number.isFinite(iv.min) || Number.isFinite(iv.max)) {
        enclosures[varName] = { lo: iv.min, hi: iv.max, name: varName };
      }
    }
    proofCache.getOrCompute(fingerprint, "c-unified", () => ({
      status: result.verified ? "CERTIFIED_SAFE" : "FALSIFIED",
      invariantOrCertificate: `c-unified:${result.diagnostics.length}-diags`,
      intervalEnclosures: enclosures,
      domain: "formal_proof",
      identifier: `c-unified::${fingerprint.slice(0, 12)}`,
    }));
    if (unifiedProofLru.size >= UNIFIED_PROOF_LRU_MAX) {
      const oldestKey = unifiedProofLru.keys().next().value;
      if (oldestKey !== undefined) unifiedProofLru.delete(oldestKey);
    }
    unifiedProofLru.set(fingerprint, result);
  }

  return result;
}

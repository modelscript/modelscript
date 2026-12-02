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
  checkIntegerOverflow,
  checkShiftUB,
  clonePtrValue,
  FixpointSolver,
  FunctionSummaryRegistry,
  GenericCFG,
  INTEGER_TYPE_SPECS,
  isDefiniteNullPtr,
  joinPtrValues,
  MemoryStoreDomain,
  MemoryStoreState,
  NumericalInterval,
  ptrNull,
  ptrTo,
  ptrUninit,
  ReducedProductState,
  slotKey,
  TracePartitionedState,
  verifyPointerLoopViaChc,
  type AbstractPtrValue,
  type DerefCheckReport,
  type FunctionSummary,
  type PointerLoopCounterexampleStep,
  type PointerLoopSpec,
  type VerificationSummary,
  type WitnessRefiner,
} from "@modelscript/runtime";
import { parseCScript, type CExpr, type CStmt } from "../ast.js";
import { preprocessCSegment } from "../preprocessor.js";
import { verifyAcslContracts, type AcslDiagnosticCode, type AcslVerificationResult } from "./acsl-contract-verifier.js";
import { createCCfgTransferFunctions, CtoCFGLowerer } from "./c-cfg-lowerer.js";
import { verifyCCstWithFixpointSync } from "./cst-to-cfg-lowerer.js";

const memoryDomain = new MemoryStoreDomain();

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
}

interface AbstractEnv {
  intervals: Map<string, NumericInterval>;
  pointers: Map<string, PointerAbstractState>;
  arrays: Map<string, number>;
  varTypes: Map<string, string>;
  memory: MemoryStoreState;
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
export function verifyCRoutine(sourceOrAst: string | CStmt[], options: CVerificationOptions = {}): CVerificationResult {
  let stmts: CStmt[];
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
    // Parse original source lines (replacing non-blank preprocessor directive lines with empty lines
    // so 1-indexed line numbers match the original source text)
    const preservedLines = sourceOrAst
      .split(/\r?\n/)
      .map((line) => (line.trim().startsWith("#") ? "" : line))
      .join("\n");
    stmts = parseCScript(preservedLines);
  } else {
    stmts = sourceOrAst;
  }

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

  const env: AbstractEnv = {
    intervals: new Map<string, NumericInterval>(),
    pointers: new Map<string, PointerAbstractState>(),
    arrays: new Map<string, number>(),
    varTypes: new Map<string, string>(),
    memory: MemoryStoreState.top(),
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
    const idxIv = evalAbstractExpr(indexExpr, curEnv);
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
          case "==":
            if (l.min === l.max && r.min === r.max && l.min === r.min) return { min: 1, max: 1 };
            if (l.max < r.min || r.max < l.min) return { min: 0, max: 0 };
            return { min: 0, max: 1 };
          case "!=":
            if (l.max < r.min || r.max < l.min) return { min: 1, max: 1 };
            if (l.min === l.max && r.min === r.max && l.min === r.min) return { min: 0, max: 0 };
            return { min: 0, max: 1 };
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
          } else if (!fnEnv.intervals.has(p.name)) {
            fnEnv.intervals.set(p.name, { ...TOP_INTERVAL });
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
        } else {
          curEnv.intervals.set(s.name, { min: 0, max: 0 });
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

        const targetName = s.target.type === "var" ? s.target.name : `$${s.target.portName}`;
        const prevIv = curEnv.intervals.get(targetName) ?? { min: 0, max: 0 };
        if (s.op === "=") {
          curEnv.intervals.set(targetName, rhsIv);
        } else if (s.op === "+=") {
          curEnv.intervals.set(targetName, { min: prevIv.min + rhsIv.min, max: prevIv.max + rhsIv.max });
        } else if (s.op === "-=") {
          curEnv.intervals.set(targetName, { min: prevIv.min - rhsIv.max, max: prevIv.max - rhsIv.min });
        } else if (s.op === "*=") {
          const products = [
            prevIv.min * rhsIv.min,
            prevIv.min * rhsIv.max,
            prevIv.max * rhsIv.min,
            prevIv.max * rhsIv.max,
          ];
          curEnv.intervals.set(targetName, { min: Math.min(...products), max: Math.max(...products) });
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
        if (s.condition?.kind === "binary" && s.condition.left.kind === "var") {
          const loopVar = s.condition.left.name;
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

        interpBlock(s.body, loopEnv);
        if (s.step) interpStmt(s.step, loopEnv);
        const joined = joinEnvs(curEnv, loopEnv);
        curEnv.intervals = joined.intervals;
        curEnv.pointers = joined.pointers;
        curEnv.arrays = joined.arrays;
        curEnv.memory = joined.memory;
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
        }
        break;
      }
      case "break":
      case "continue":
        break;
    }
  }

  interpBlock(stmts, env);

  if (typeof sourceOrAst === "string" && (options.useCst || needsWasmC11Cst(sourceOrAst))) {
    try {
      const cstRes = verifyCCstWithFixpointSync(sourceOrAst);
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
  const acslSource = typeof sourceOrAst === "string" ? sourceOrAst : options.source;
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
    ...(acslResult ? { acslResult } : {}),
  };
}

/**
 * CFG-backed formal verification entry point for C routines using `CtoCFGLowerer`,
 * `GenericCFG`, `FixpointSolver`, `ReducedProductDomain`, and optional SMT `WitnessRefiner`.
 */
export function verifyCRoutineCFG(
  sourceOrAst: string | CStmt[],
  options: CVerificationOptions & { witnessRefiner?: WitnessRefiner | undefined } = {},
): { cfg: GenericCFG; summary: VerificationSummary; routineResult: CVerificationResult } {
  let stmts: CStmt[];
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
    stmts = parseCScript(preservedLines);
  } else {
    stmts = sourceOrAst;
  }

  const routineResult = verifyCRoutine(stmts, {
    ...options,
    source: typeof sourceOrAst === "string" ? sourceOrAst : options.source,
    numRealStates: pragmaRealStates,
    numIntStates: pragmaIntStates,
  });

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

  let initial = ReducedProductState.top(32);
  let intervals = initial.intervals
    .set("TIME", new NumericalInterval(0, 1e6))
    .set("DT", new NumericalInterval(1e-6, 0.1))
    .set("FIRST_STEP", new NumericalInterval(0, 1));

  if (options.inputIntervals) {
    for (const [k, iv] of Object.entries(options.inputIntervals)) {
      intervals = intervals.set(k, new NumericalInterval(iv.min, iv.max));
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
  ).reduce();

  const { instructionTransfer, edgeTransfer } = createCCfgTransferFunctions({
    arraySizes,
    summaries: routineResult.summaries,
  });

  const solver = new FixpointSolver(cfg, instructionTransfer, undefined, 20, edgeTransfer);
  const summary = solver.solve(initial, options.witnessRefiner);
  return { cfg, summary, routineResult };
}

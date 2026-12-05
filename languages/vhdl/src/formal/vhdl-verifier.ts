// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Formal Abstract Interpretation Verifier for IEEE 1076 VHDL RTL Architectures.
 *
 * Reuses `@modelscript/runtime` abstract domains (`NumericalInterval`, `checkIntegerOverflow`)
 * alongside an IEEE 1164 `std_logic` 5-state powerset lattice (`'U' | 'X' | '0' | '1' | 'Z'`):
 *   1. IEEE 1164 `std_logic` propagation detecting uninitialized `'U'`, unknown `'X'`, or
 *      high-impedance `'Z'` driving output ports or `if`/`case` branch conditions
 *      (`VHDL_UNINIT_OR_X_PROPAGATION`).
 *   2. Definite-assignment path analysis over combinational `process(...)` blocks detecting
 *      unintended latch inference (missing `else` branch or `case` without `when others`)
 *      (`VHDL_INFERRED_LATCH`), excluding clocked `rising_edge`/`falling_edge` sequential processes.
 *   3. Interval abstract interpretation with `checkIntegerOverflow` from `@modelscript/runtime`
 *      detecting bit-width truncation on `std_logic_vector(N downto 0)` / `unsigned` / `signed`
 *      assignments (`VHDL_BITWIDTH_TRUNCATION`).
 */

import {
  KnownBitsDomain,
  KnownBitsEnv,
  KnownBitsValue,
  runCegarRefinement,
  TypestateDomain,
  TypestateState,
  type CegarRefinementOutcome,
  type CfgAlarmSpec,
  type TypestateProtocol,
} from "@modelscript/formal";
import {
  checkIntegerOverflow,
  NumericalInterval,
  type ExprNode,
  type IntegerBitWidthSpec,
  type IntegerOverflowCheck,
  type NonlinearConstraint,
} from "@modelscript/runtime";
import { computeRangeWidth, parseVhdl } from "../parser/index.js";
import type { VhdlArchitecture, VhdlEntity, VhdlExpr, VhdlSeqStmt, VhdlSpan, VhdlTypeRef } from "../types.js";

// =============================================================================
// Public Types
// =============================================================================

export type VhdlLogicVal = "U" | "X" | "0" | "1" | "Z";

export type VhdlVerificationCode =
  | "VHDL_UNINIT_OR_X_PROPAGATION"
  | "VHDL_INFERRED_LATCH"
  | "VHDL_BITWIDTH_TRUNCATION"
  | "VHDL_PROTOCOL_VIOLATION"
  | "VHDL_COUNTER_OVERFLOW";

export interface VhdlVerificationDiagnostic {
  code: VhdlVerificationCode;
  severity: "error" | "warning";
  message: string;
  architectureName: string;
  entityName: string;
  signalName?: string | undefined;
  line: number;
  column: number;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  counterexample?: Record<string, number> | undefined;
}

export interface VhdlVerificationOptions {
  /** Override initial IEEE 1164 logic states for ports/signals (keyed case-insensitively). */
  inputLogic?: Record<string, VhdlLogicVal[]> | undefined;
  /** Override initial numerical intervals for ports/signals (keyed case-insensitively). */
  inputIntervals?: Record<string, { low: number; high: number }> | undefined;
}

export interface VhdlVerificationResult {
  /** `true` iff zero verification diagnostics were emitted. */
  verified: boolean;
  /** Names of all verified VHDL architectures. */
  architectureNames: string[];
  /** Formal verification diagnostics emitted across all architectures. */
  diagnostics: VhdlVerificationDiagnostic[];
  /** Final inferred numerical intervals for signals (lowercased signal names). */
  signalIntervals: Map<string, NumericalInterval>;
  /** Final inferred IEEE 1164 logic lattice states for signals (lowercased signal names). */
  signalLogic: Map<string, Set<VhdlLogicVal>>;
  /** Final KnownBits abstract values inferred for signals (lowercased signal names). */
  knownBits?: Map<string, KnownBitsValue> | undefined;
  /** Level 2 CHC CEGAR refinement outcomes for bounded clocked counters. */
  cegarOutcomes?: CegarRefinementOutcome[] | undefined;
}

// =============================================================================
// IEEE 1164 5-Value Logic Powerset Lattice over {'U', 'X', '0', '1', 'Z'}
// =============================================================================

export class StdLogicLattice {
  public readonly values: ReadonlySet<VhdlLogicVal>;

  constructor(values: Iterable<VhdlLogicVal>) {
    this.values = new Set(values);
  }

  public static readonly BOTTOM = new StdLogicLattice([]);
  public static readonly U = new StdLogicLattice(["U"]);
  public static readonly X = new StdLogicLattice(["X"]);
  public static readonly ZERO = new StdLogicLattice(["0"]);
  public static readonly ONE = new StdLogicLattice(["1"]);
  public static readonly Z = new StdLogicLattice(["Z"]);
  public static readonly BINARY = new StdLogicLattice(["0", "1"]);
  public static readonly TOP = new StdLogicLattice(["U", "X", "0", "1", "Z"]);

  public isBottom(): boolean {
    return this.values.size === 0;
  }

  public containsU(): boolean {
    return this.values.has("U");
  }

  public containsX(): boolean {
    return this.values.has("X");
  }

  public containsZ(): boolean {
    return this.values.has("Z");
  }

  public containsUninitOrUnknown(): boolean {
    return this.values.has("U") || this.values.has("X") || this.values.has("Z");
  }

  public offendingStates(): VhdlLogicVal[] {
    const out: VhdlLogicVal[] = [];
    if (this.values.has("U")) out.push("U");
    if (this.values.has("X")) out.push("X");
    if (this.values.has("Z")) out.push("Z");
    return out;
  }

  public join(other: StdLogicLattice): StdLogicLattice {
    if (this.isBottom()) return other;
    if (other.isBottom()) return this;
    const merged = new Set<VhdlLogicVal>(this.values);
    for (const v of other.values) merged.add(v);
    return new StdLogicLattice(merged);
  }

  public equals(other: StdLogicLattice): boolean {
    if (this.values.size !== other.values.size) return false;
    for (const v of this.values) {
      if (!other.values.has(v)) return false;
    }
    return true;
  }

  public format(): string {
    return `{${[...this.values].map((v) => `'${v}'`).join(", ")}}`;
  }
}

function normalizeStdLogicChar(ch: string): VhdlLogicVal {
  switch (ch.toUpperCase()) {
    case "0":
    case "L":
      return "0";
    case "1":
    case "H":
      return "1";
    case "U":
      return "U";
    case "Z":
      return "Z";
    default:
      return "X";
  }
}

function logicNot(a: StdLogicLattice): StdLogicLattice {
  if (a.isBottom()) return StdLogicLattice.BOTTOM;
  const out = new Set<VhdlLogicVal>();
  for (const v of a.values) {
    if (v === "0") out.add("1");
    else if (v === "1") out.add("0");
    else if (v === "U") out.add("U");
    else out.add("X");
  }
  return new StdLogicLattice(out);
}

function logicAnd(a: StdLogicLattice, b: StdLogicLattice): StdLogicLattice {
  if (a.isBottom() || b.isBottom()) return StdLogicLattice.BOTTOM;
  const out = new Set<VhdlLogicVal>();
  for (const va of a.values) {
    for (const vb of b.values) {
      if (va === "0" || vb === "0") out.add("0");
      else if (va === "1" && vb === "1") out.add("1");
      else if (va === "U" || vb === "U") out.add("U");
      else out.add("X");
    }
  }
  return new StdLogicLattice(out);
}

function logicOr(a: StdLogicLattice, b: StdLogicLattice): StdLogicLattice {
  if (a.isBottom() || b.isBottom()) return StdLogicLattice.BOTTOM;
  const out = new Set<VhdlLogicVal>();
  for (const va of a.values) {
    for (const vb of b.values) {
      if (va === "1" || vb === "1") out.add("1");
      else if (va === "0" && vb === "0") out.add("0");
      else if (va === "U" || vb === "U") out.add("U");
      else out.add("X");
    }
  }
  return new StdLogicLattice(out);
}

function logicXor(a: StdLogicLattice, b: StdLogicLattice): StdLogicLattice {
  if (a.isBottom() || b.isBottom()) return StdLogicLattice.BOTTOM;
  const out = new Set<VhdlLogicVal>();
  for (const va of a.values) {
    for (const vb of b.values) {
      if (va === "U" || vb === "U") out.add("U");
      else if (va === "X" || vb === "X" || va === "Z" || vb === "Z") out.add("X");
      else out.add(va === vb ? "0" : "1");
    }
  }
  return new StdLogicLattice(out);
}

function logicPropagateBinary(a: StdLogicLattice, b: StdLogicLattice): StdLogicLattice {
  if (a.isBottom() || b.isBottom()) return StdLogicLattice.BOTTOM;
  const out = new Set<VhdlLogicVal>();
  if (a.containsU() || b.containsU()) out.add("U");
  if (a.containsX() || b.containsX() || a.containsZ() || b.containsZ()) out.add("X");
  if (out.size === 0) return StdLogicLattice.BINARY;
  return new StdLogicLattice(out);
}

// =============================================================================
// Signal Metadata & Bit-Width Helpers
// =============================================================================

interface VhdlBitWidthSpec {
  readonly bits: number;
  readonly signed: boolean;
}

interface SignalMeta {
  name: string;
  lowerName: string;
  kind: "port_in" | "port_out" | "port_inout" | "port_buffer" | "signal" | "variable" | "constant";
  typeRef: VhdlTypeRef;
  bitSpec?: VhdlBitWidthSpec | undefined;
  isVectorType: boolean;
  defaultValue?: VhdlExpr | undefined;
  span: VhdlSpan;
}

function isFixedVectorType(typeName: string): boolean {
  const lower = typeName.toLowerCase();
  return (
    lower === "std_logic_vector" ||
    lower === "std_ulogic_vector" ||
    lower === "unsigned" ||
    lower === "signed" ||
    lower === "bit_vector"
  );
}

function isStandardIntWidth(bits: number): bits is IntegerBitWidthSpec["bits"] {
  return bits === 8 || bits === 16 || bits === 32 || bits === 64;
}

function vhdlBoundsForSpec(spec: VhdlBitWidthSpec): { min: number; max: number } {
  if (spec.bits >= 53) {
    return spec.signed
      ? { min: -Number.MAX_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER }
      : { min: 0, max: Number.MAX_SAFE_INTEGER };
  }
  if (spec.signed) {
    const half = 2 ** (spec.bits - 1);
    return { min: -half, max: half - 1 };
  }
  return { min: 0, max: 2 ** spec.bits - 1 };
}

function checkVhdlBitWidthOverflow(interval: NumericalInterval, spec: VhdlBitWidthSpec): IntegerOverflowCheck {
  if (isStandardIntWidth(spec.bits)) {
    return checkIntegerOverflow(interval, { bits: spec.bits, signed: spec.signed });
  }
  const { min: minAllowed, max: maxAllowed } = vhdlBoundsForSpec(spec);
  if (interval.isBottom()) {
    return { mayOverflow: false, definiteOverflow: false, minAllowed, maxAllowed, clamped: NumericalInterval.BOTTOM };
  }
  const mayOverflow = interval.low < minAllowed || interval.high > maxAllowed;
  const definiteOverflow = interval.high < minAllowed || interval.low > maxAllowed;
  const clamped = mayOverflow
    ? new NumericalInterval(minAllowed, maxAllowed)
    : new NumericalInterval(Math.max(minAllowed, interval.low), Math.min(maxAllowed, interval.high));
  return { mayOverflow, definiteOverflow, minAllowed, maxAllowed, clamped };
}

function resolveBitWidthSpec(typeRef: VhdlTypeRef): VhdlBitWidthSpec | undefined {
  const lower = typeRef.name.toLowerCase();
  const width = typeRef.width ?? (typeRef.range ? computeRangeWidth(typeRef.range) : undefined);

  if (lower === "std_logic" || lower === "std_ulogic" || lower === "bit") {
    return { bits: 1, signed: false };
  }
  if (lower === "signed") {
    if (width !== undefined && width > 0) {
      return { bits: Math.min(width, 64), signed: true };
    }
    return undefined;
  }
  if (lower === "std_logic_vector" || lower === "std_ulogic_vector" || lower === "unsigned" || lower === "bit_vector") {
    if (width !== undefined && width > 0) {
      return { bits: Math.min(width, 64), signed: false };
    }
    return undefined;
  }
  if (lower === "integer") {
    return { bits: 32, signed: true };
  }
  if (lower === "natural" || lower === "positive") {
    return { bits: 32, signed: false };
  }
  return undefined;
}

function defaultIntervalForSpec(spec: VhdlBitWidthSpec | undefined, typeName: string): NumericalInterval {
  if (!spec) return NumericalInterval.TOP;
  const bounds = vhdlBoundsForSpec(spec);
  if (typeName.toLowerCase() === "positive") {
    return new NumericalInterval(1, bounds.max);
  }
  return new NumericalInterval(bounds.min, bounds.max);
}

function parseBitStringToInterval(
  value: string,
  base?: "B" | "O" | "X",
): {
  interval: NumericalInterval;
  logic: StdLogicLattice;
  width: number;
} {
  const cleaned = value.replace(/_/g, "");
  const logicVals = new Set<VhdlLogicVal>();
  let hasMeta = false;

  if (base === "X") {
    const width = cleaned.length * 4;
    for (const ch of cleaned) {
      const upper = ch.toUpperCase();
      if (upper === "U") {
        logicVals.add("U");
        hasMeta = true;
      } else if (upper === "X" || upper === "W" || upper === "-") {
        logicVals.add("X");
        hasMeta = true;
      } else if (upper === "Z") {
        logicVals.add("Z");
        hasMeta = true;
      } else {
        logicVals.add("0");
        logicVals.add("1");
      }
    }
    if (!hasMeta && cleaned.length > 0) {
      const parsed = Number.parseInt(cleaned, 16);
      if (Number.isFinite(parsed)) {
        const hasZero = parsed < 2 ** Math.min(width, 52) - 1 || parsed === 0;
        const hasOne = parsed > 0;
        const exactLogic = new Set<VhdlLogicVal>();
        if (hasZero) exactLogic.add("0");
        if (hasOne) exactLogic.add("1");
        return {
          interval: NumericalInterval.const(parsed),
          logic: exactLogic.size > 0 ? new StdLogicLattice(exactLogic) : StdLogicLattice.ZERO,
          width,
        };
      }
    }
    const maxVal = width <= 52 ? 2 ** width - 1 : Number.MAX_SAFE_INTEGER;
    return {
      interval: new NumericalInterval(0, maxVal),
      logic: logicVals.size > 0 ? new StdLogicLattice(logicVals) : StdLogicLattice.BINARY,
      width,
    };
  }

  if (base === "O") {
    const width = cleaned.length * 3;
    for (const ch of cleaned) {
      const upper = ch.toUpperCase();
      if (upper === "U") {
        logicVals.add("U");
        hasMeta = true;
      } else if (upper === "X" || upper === "W" || upper === "-") {
        logicVals.add("X");
        hasMeta = true;
      } else if (upper === "Z") {
        logicVals.add("Z");
        hasMeta = true;
      } else {
        logicVals.add("0");
        logicVals.add("1");
      }
    }
    if (!hasMeta && cleaned.length > 0) {
      const parsed = Number.parseInt(cleaned, 8);
      if (Number.isFinite(parsed)) {
        return {
          interval: NumericalInterval.const(parsed),
          logic: parsed === 0 ? StdLogicLattice.ZERO : StdLogicLattice.BINARY,
          width,
        };
      }
    }
    const maxVal = width <= 52 ? 2 ** width - 1 : Number.MAX_SAFE_INTEGER;
    return {
      interval: new NumericalInterval(0, maxVal),
      logic: logicVals.size > 0 ? new StdLogicLattice(logicVals) : StdLogicLattice.BINARY,
      width,
    };
  }

  // Binary (default)
  const width = cleaned.length;
  for (const ch of cleaned) {
    const norm = normalizeStdLogicChar(ch);
    logicVals.add(norm);
    if (norm === "U" || norm === "X" || norm === "Z") {
      hasMeta = true;
    }
  }
  if (!hasMeta && cleaned.length > 0) {
    const parsed = Number.parseInt(cleaned, 2);
    if (Number.isFinite(parsed)) {
      return {
        interval: NumericalInterval.const(parsed),
        logic: logicVals.size > 0 ? new StdLogicLattice(logicVals) : StdLogicLattice.ZERO,
        width,
      };
    }
  }
  const maxVal = width <= 52 ? 2 ** width - 1 : Number.MAX_SAFE_INTEGER;
  return {
    interval: new NumericalInterval(0, maxVal),
    logic: logicVals.size > 0 ? new StdLogicLattice(logicVals) : StdLogicLattice.BINARY,
    width,
  };
}

// =============================================================================
// Expression Abstract Evaluators (Logic + Interval)
// =============================================================================

function evalExprLogic(expr: VhdlExpr, env: Map<string, StdLogicLattice>): StdLogicLattice {
  switch (expr.kind) {
    case "ident": {
      const lower = expr.name.toLowerCase();
      return env.get(lower) ?? StdLogicLattice.U;
    }
    case "charLiteral": {
      const val = normalizeStdLogicChar(expr.value);
      return new StdLogicLattice([val]);
    }
    case "bitString": {
      return parseBitStringToInterval(expr.value, expr.base).logic;
    }
    case "intLiteral":
    case "realLiteral":
    case "boolLiteral":
    case "stringLiteral":
      return StdLogicLattice.BINARY;
    case "others":
      return evalExprLogic(expr.value, env);
    case "aggregate": {
      let acc = StdLogicLattice.BOTTOM;
      for (const elem of expr.elements) {
        acc = acc.join(evalExprLogic(elem.value, env));
      }
      return acc.isBottom() ? StdLogicLattice.BINARY : acc;
    }
    case "index":
    case "slice": {
      const base = env.get(expr.target.toLowerCase()) ?? StdLogicLattice.U;
      return base;
    }
    case "attribute": {
      const attrLower = expr.attr.toLowerCase();
      if (attrLower === "event" || attrLower === "length" || attrLower === "left" || attrLower === "right") {
        return StdLogicLattice.BINARY;
      }
      return env.get(expr.target.toLowerCase()) ?? StdLogicLattice.BINARY;
    }
    case "unary": {
      const inner = evalExprLogic(expr.operand, env);
      if (expr.op === "not") return logicNot(inner);
      return inner;
    }
    case "binary": {
      const l = evalExprLogic(expr.left, env);
      const r = evalExprLogic(expr.right, env);
      switch (expr.op) {
        case "and":
          return logicAnd(l, r);
        case "nand":
          return logicNot(logicAnd(l, r));
        case "or":
          return logicOr(l, r);
        case "nor":
          return logicNot(logicOr(l, r));
        case "xor":
          return logicXor(l, r);
        case "xnor":
          return logicNot(logicXor(l, r));
        case "&":
          return l.join(r);
        default:
          return logicPropagateBinary(l, r);
      }
    }
    case "call": {
      const fn = expr.name.toLowerCase();
      if (fn === "rising_edge" || fn === "falling_edge") {
        return StdLogicLattice.BINARY;
      }
      if (fn === "to_unsigned" || fn === "to_signed") {
        return expr.args[0] ? evalExprLogic(expr.args[0], env) : StdLogicLattice.BINARY;
      }
      if (
        fn === "unsigned" ||
        fn === "signed" ||
        fn === "std_logic_vector" ||
        fn === "std_ulogic_vector" ||
        fn === "to_integer" ||
        fn === "resize"
      ) {
        return expr.args[0] ? evalExprLogic(expr.args[0], env) : StdLogicLattice.BINARY;
      }
      let acc = StdLogicLattice.BOTTOM;
      for (const arg of expr.args) {
        acc = acc.join(evalExprLogic(arg, env));
      }
      return acc.isBottom() ? StdLogicLattice.BINARY : acc;
    }
  }
}

function evalStaticInt(expr: VhdlExpr): number | undefined {
  if (expr.kind === "intLiteral") return expr.value;
  if (expr.kind === "unary" && expr.op === "-") {
    const v = evalStaticInt(expr.operand);
    return v !== undefined ? -v : undefined;
  }
  if (expr.kind === "binary") {
    const l = evalStaticInt(expr.left);
    const r = evalStaticInt(expr.right);
    if (l === undefined || r === undefined) return undefined;
    switch (expr.op) {
      case "+":
        return l + r;
      case "-":
        return l - r;
      case "*":
        return l * r;
      default:
        return undefined;
    }
  }
  return undefined;
}

function estimateExprWidth(expr: VhdlExpr, metas: Map<string, SignalMeta>): number | undefined {
  switch (expr.kind) {
    case "ident":
      return metas.get(expr.name.toLowerCase())?.bitSpec?.bits;
    case "charLiteral":
      return 1;
    case "bitString":
      return parseBitStringToInterval(expr.value, expr.base).width;
    case "slice":
      return computeRangeWidth(expr.range);
    case "index":
      return 1;
    case "binary":
      if (expr.op === "&") {
        const lw = estimateExprWidth(expr.left, metas);
        const rw = estimateExprWidth(expr.right, metas);
        return lw !== undefined && rw !== undefined ? lw + rw : undefined;
      }
      return undefined;
    case "call": {
      const fn = expr.name.toLowerCase();
      if ((fn === "to_unsigned" || fn === "to_signed" || fn === "resize") && expr.args[1]) {
        return evalStaticInt(expr.args[1]);
      }
      if ((fn === "unsigned" || fn === "signed" || fn === "std_logic_vector") && expr.args[0]) {
        return estimateExprWidth(expr.args[0], metas);
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

function evalExprInterval(
  expr: VhdlExpr,
  intervals: Map<string, NumericalInterval>,
  metas: Map<string, SignalMeta>,
  targetSpec?: VhdlBitWidthSpec,
): NumericalInterval {
  switch (expr.kind) {
    case "intLiteral":
      return NumericalInterval.const(expr.value);
    case "realLiteral":
      return NumericalInterval.const(expr.value);
    case "charLiteral": {
      const norm = normalizeStdLogicChar(expr.value);
      if (norm === "0") return NumericalInterval.const(0);
      if (norm === "1") return NumericalInterval.const(1);
      return new NumericalInterval(0, 1);
    }
    case "bitString":
      return parseBitStringToInterval(expr.value, expr.base).interval;
    case "boolLiteral":
      return NumericalInterval.const(expr.value ? 1 : 0);
    case "stringLiteral":
      return NumericalInterval.TOP;
    case "ident": {
      const lower = expr.name.toLowerCase();
      return intervals.get(lower) ?? NumericalInterval.TOP;
    }
    case "index":
      return new NumericalInterval(0, 1);
    case "slice": {
      const w = computeRangeWidth(expr.range);
      if (w !== undefined && w > 0) {
        const maxVal = w <= 52 ? 2 ** w - 1 : Number.MAX_SAFE_INTEGER;
        return new NumericalInterval(0, maxVal);
      }
      return NumericalInterval.TOP;
    }
    case "others": {
      const inner = evalExprInterval(expr.value, intervals, metas);
      if (inner.low === 0 && inner.high === 0) return NumericalInterval.const(0);
      if (inner.low === 1 && inner.high === 1 && targetSpec) {
        const bounds = vhdlBoundsForSpec(targetSpec);
        return targetSpec.signed ? NumericalInterval.const(-1) : NumericalInterval.const(bounds.max);
      }
      return targetSpec ? defaultIntervalForSpec(targetSpec, "") : new NumericalInterval(0, 1);
    }
    case "aggregate": {
      if (expr.elements.length === 1 && expr.elements[0]!.choice?.toLowerCase() === "others") {
        return evalExprInterval({ kind: "others", value: expr.elements[0]!.value }, intervals, metas, targetSpec);
      }
      return targetSpec ? defaultIntervalForSpec(targetSpec, "") : NumericalInterval.TOP;
    }
    case "attribute":
      return NumericalInterval.TOP;
    case "unary": {
      const op = evalExprInterval(expr.operand, intervals, metas);
      if (expr.op === "-") return op.neg();
      if (expr.op === "+") return op;
      if (expr.op === "abs") {
        if (op.isBottom()) return NumericalInterval.BOTTOM;
        if (op.low >= 0) return op;
        if (op.high <= 0) return op.neg();
        return new NumericalInterval(0, Math.max(-op.low, op.high));
      }
      if (expr.op === "not") {
        const w = estimateExprWidth(expr.operand, metas);
        if (w !== undefined && w > 0) {
          const maxVal = w <= 52 ? 2 ** w - 1 : Number.MAX_SAFE_INTEGER;
          return new NumericalInterval(0, maxVal);
        }
        return op;
      }
      return op;
    }
    case "binary": {
      const l = evalExprInterval(expr.left, intervals, metas);
      const r = evalExprInterval(expr.right, intervals, metas);
      switch (expr.op) {
        case "+":
          return l.add(r);
        case "-":
          return l.sub(r);
        case "*":
          return l.mul(r);
        case "/":
          return l.div(r).result;
        case "and":
        case "or":
        case "nand":
        case "nor":
        case "xor":
        case "xnor": {
          // Bitwise ops stay within the operand bit-width bounds
          const lo = Math.min(0, l.low, r.low);
          const hi = Math.max(l.high, r.high);
          return new NumericalInterval(lo, hi);
        }
        case "srl": {
          if (
            Number.isFinite(l.low) &&
            Number.isFinite(l.high) &&
            Number.isFinite(r.low) &&
            Number.isFinite(r.high) &&
            r.low >= 0 &&
            r.high < 31
          ) {
            const vals = [
              Math.floor(Math.max(0, l.low) / 2 ** r.low),
              Math.floor(Math.max(0, l.low) / 2 ** r.high),
              Math.floor(Math.max(0, l.high) / 2 ** r.low),
              Math.floor(Math.max(0, l.high) / 2 ** r.high),
            ];
            return new NumericalInterval(Math.min(...vals), Math.max(...vals));
          }
          return NumericalInterval.TOP;
        }
        case "sll": {
          if (
            Number.isFinite(l.low) &&
            Number.isFinite(l.high) &&
            Number.isFinite(r.low) &&
            Number.isFinite(r.high) &&
            r.low >= 0 &&
            r.high < 31
          ) {
            const vals = [l.low * 2 ** r.low, l.low * 2 ** r.high, l.high * 2 ** r.low, l.high * 2 ** r.high];
            return new NumericalInterval(Math.min(...vals), Math.max(...vals));
          }
          return NumericalInterval.TOP;
        }
        case "&": {
          const rw = estimateExprWidth(expr.right, metas);
          if (rw !== undefined && rw > 0 && rw <= 52) {
            const factor = NumericalInterval.const(2 ** rw);
            return l.mul(factor).add(r);
          }
          return NumericalInterval.TOP;
        }
        case "=":
        case "/=":
        case "<":
        case "<=":
        case ">":
        case ">=":
          return new NumericalInterval(0, 1);
        default:
          return NumericalInterval.TOP;
      }
    }
    case "call": {
      const fn = expr.name.toLowerCase();
      if ((fn === "to_unsigned" || fn === "to_signed") && expr.args[0]) {
        return evalExprInterval(expr.args[0], intervals, metas);
      }
      if (fn === "resize" && expr.args[0]) {
        return evalExprInterval(expr.args[0], intervals, metas);
      }
      if (fn === "shift_right" && expr.args[0] && expr.args[1]) {
        const l = evalExprInterval(expr.args[0], intervals, metas);
        const r = evalExprInterval(expr.args[1], intervals, metas);
        if (
          Number.isFinite(l.low) &&
          Number.isFinite(l.high) &&
          Number.isFinite(r.low) &&
          Number.isFinite(r.high) &&
          r.low >= 0 &&
          r.high < 31
        ) {
          const vals = [
            Math.floor(Math.max(0, l.low) / 2 ** r.low),
            Math.floor(Math.max(0, l.low) / 2 ** r.high),
            Math.floor(Math.max(0, l.high) / 2 ** r.low),
            Math.floor(Math.max(0, l.high) / 2 ** r.high),
          ];
          return new NumericalInterval(Math.min(...vals), Math.max(...vals));
        }
        return NumericalInterval.TOP;
      }
      if (fn === "shift_left" && expr.args[0] && expr.args[1]) {
        const l = evalExprInterval(expr.args[0], intervals, metas);
        const r = evalExprInterval(expr.args[1], intervals, metas);
        if (
          Number.isFinite(l.low) &&
          Number.isFinite(l.high) &&
          Number.isFinite(r.low) &&
          Number.isFinite(r.high) &&
          r.low >= 0 &&
          r.high < 31
        ) {
          const vals = [l.low * 2 ** r.low, l.low * 2 ** r.high, l.high * 2 ** r.low, l.high * 2 ** r.high];
          return new NumericalInterval(Math.min(...vals), Math.max(...vals));
        }
        return NumericalInterval.TOP;
      }
      if (
        (fn === "unsigned" ||
          fn === "signed" ||
          fn === "std_logic_vector" ||
          fn === "std_ulogic_vector" ||
          fn === "to_integer") &&
        expr.args[0]
      ) {
        return evalExprInterval(expr.args[0], intervals, metas);
      }
      return NumericalInterval.TOP;
    }
  }
}

// =============================================================================
// KnownBitsDomain Exact Bit-Mask / Shift / Slice Evaluators
// =============================================================================

function knownBitsFromVhdlBitString(value: string, base?: "B" | "O" | "X"): KnownBitsValue {
  const cleaned = value.replace(/_/g, "");
  if (cleaned.length === 0) return KnownBitsValue.top(1);
  if (base === "X") {
    const w = Math.max(1, Math.min(64, cleaned.length * 4));
    let kz = 0n;
    let ko = 0n;
    for (let idx = 0; idx < cleaned.length; idx++) {
      const ch = cleaned[cleaned.length - 1 - idx]?.toUpperCase() ?? "";
      const nibbleShift = BigInt(idx * 4);
      if (nibbleShift >= 64n) continue;
      if (/^[0-9A-F]$/.test(ch)) {
        const val = BigInt(Number.parseInt(ch, 16));
        kz |= (~val & 0xfn) << nibbleShift;
        ko |= val << nibbleShift;
      }
    }
    return KnownBitsValue.fromBits(kz, ko, w);
  }
  if (base === "O") {
    const w = Math.max(1, Math.min(64, cleaned.length * 3));
    let kz = 0n;
    let ko = 0n;
    for (let idx = 0; idx < cleaned.length; idx++) {
      const ch = cleaned[cleaned.length - 1 - idx] ?? "";
      const shift = BigInt(idx * 3);
      if (shift >= 64n) continue;
      if (/^[0-7]$/.test(ch)) {
        const val = BigInt(Number.parseInt(ch, 8));
        kz |= (~val & 0x7n) << shift;
        ko |= val << shift;
      }
    }
    return KnownBitsValue.fromBits(kz, ko, w);
  }
  const w = Math.max(1, Math.min(64, cleaned.length));
  let kz = 0n;
  let ko = 0n;
  for (let idx = 0; idx < cleaned.length; idx++) {
    const ch = cleaned[cleaned.length - 1 - idx]?.toUpperCase() ?? "";
    if (idx >= w) continue;
    const bitMask = 1n << BigInt(idx);
    if (ch === "0" || ch === "L") kz |= bitMask;
    else if (ch === "1" || ch === "H") ko |= bitMask;
  }
  return KnownBitsValue.fromBits(kz, ko, w);
}

function evalVhdlKnownBits(
  expr: VhdlExpr,
  kbEnv: KnownBitsEnv,
  intervals: Map<string, NumericalInterval>,
  metas: Map<string, SignalMeta>,
  targetSpec?: VhdlBitWidthSpec,
): KnownBitsValue {
  switch (expr.kind) {
    case "intLiteral": {
      const v = Math.trunc(expr.value);
      const w = targetSpec ? Math.max(1, Math.min(64, targetSpec.bits)) : 32;
      if (v >= 0) {
        return KnownBitsValue.const(BigInt(v), Math.max(w, v > 0 ? Math.floor(Math.log2(v)) + 1 : 1));
      }
      return KnownBitsValue.const(BigInt(v), 32);
    }
    case "realLiteral":
    case "stringLiteral":
      return KnownBitsValue.top(32);
    case "boolLiteral":
      return KnownBitsValue.const(expr.value ? 1n : 0n, 1);
    case "charLiteral": {
      const norm = normalizeStdLogicChar(expr.value);
      if (norm === "0") return KnownBitsValue.const(0n, 1);
      if (norm === "1") return KnownBitsValue.const(1n, 1);
      return KnownBitsValue.top(1);
    }
    case "bitString":
      return knownBitsFromVhdlBitString(expr.value, expr.base);
    case "ident": {
      const lower = expr.name.toLowerCase();
      const meta = metas.get(lower);
      const w = Math.max(1, Math.min(64, meta?.bitSpec?.bits ?? 32));
      let kb = kbEnv.get(lower).zeroExtend(w);
      const iv = intervals.get(lower);
      if (iv && !iv.isTop() && !iv.isBottom() && Number.isFinite(iv.low) && Number.isFinite(iv.high)) {
        const narrowed = kb.meetWithInterval(iv, meta?.bitSpec?.signed ?? false);
        if (!narrowed.isBottom()) kb = narrowed;
      }
      return kb;
    }
    case "index":
      return KnownBitsValue.top(1);
    case "slice": {
      const sw = computeRangeWidth(expr.range);
      const targetLower = expr.target.toLowerCase();
      const meta = metas.get(targetLower);
      const targetW = Math.max(1, Math.min(64, meta?.bitSpec?.bits ?? 32));
      const tKb = kbEnv.get(targetLower).zeroExtend(targetW);
      const l = evalStaticInt(expr.range.left);
      const r = evalStaticInt(expr.range.right);
      if (sw !== undefined && sw > 0 && l !== undefined && r !== undefined) {
        const lo = Math.max(0, Math.min(l, r));
        return tKb.lshr(lo).zeroExtend(Math.min(64, sw));
      }
      return sw !== undefined && sw > 0 ? KnownBitsValue.top(Math.min(64, sw)) : KnownBitsValue.top(32);
    }
    case "others": {
      const inner = evalVhdlKnownBits(expr.value, kbEnv, intervals, metas);
      const w = targetSpec ? Math.max(1, Math.min(64, targetSpec.bits)) : 32;
      if (inner.constantValue() === 0n) return KnownBitsValue.const(0n, w);
      if (inner.constantValue() === 1n) {
        const allOnes = w === 64 ? (1n << 64n) - 1n : (1n << BigInt(w)) - 1n;
        return KnownBitsValue.const(allOnes, w);
      }
      return KnownBitsValue.top(w);
    }
    case "aggregate": {
      const firstEl = expr.elements[0];
      if (expr.elements.length === 1 && firstEl?.choice?.toLowerCase() === "others") {
        return evalVhdlKnownBits({ kind: "others", value: firstEl.value }, kbEnv, intervals, metas, targetSpec);
      }
      return targetSpec ? KnownBitsValue.top(Math.max(1, Math.min(64, targetSpec.bits))) : KnownBitsValue.top(32);
    }
    case "attribute":
      return KnownBitsValue.top(32);
    case "unary": {
      const inner = evalVhdlKnownBits(expr.operand, kbEnv, intervals, metas, targetSpec);
      if (expr.op === "not") return inner.not();
      if (expr.op === "-") return inner.neg();
      return inner;
    }
    case "binary": {
      if (
        expr.op === "=" ||
        expr.op === "/=" ||
        expr.op === "<" ||
        expr.op === "<=" ||
        expr.op === ">" ||
        expr.op === ">="
      ) {
        return KnownBitsValue.top(1);
      }
      const l = evalVhdlKnownBits(expr.left, kbEnv, intervals, metas);
      const r = evalVhdlKnownBits(expr.right, kbEnv, intervals, metas);
      switch (expr.op) {
        case "and":
          return l.and(r);
        case "nand":
          return l.and(r).not();
        case "or":
          return l.or(r);
        case "nor":
          return l.or(r).not();
        case "xor":
          return l.xor(r);
        case "xnor":
          return l.xor(r).not();
        case "srl":
          return l.lshr(r);
        case "sll":
          return l.shl(r);
        case "+": {
          const w = Math.min(64, Math.max(l.width, r.width) + 1);
          return l.zeroExtend(w).add(r.zeroExtend(w));
        }
        case "-": {
          const w = Math.min(64, Math.max(l.width, r.width) + 1);
          return l.zeroExtend(w).sub(r.zeroExtend(w));
        }
        case "&": {
          const rw = Math.min(64, r.width);
          const totalW = Math.min(64, l.width + rw);
          const shiftedKz = (l.knownZero << BigInt(rw)) | r.knownZero;
          const shiftedKo = (l.knownOne << BigInt(rw)) | r.knownOne;
          return KnownBitsValue.fromBits(shiftedKz, shiftedKo, totalW);
        }
        default:
          return KnownBitsValue.top(Math.max(l.width, r.width));
      }
    }
    case "call": {
      const fn = expr.name.toLowerCase();
      const arg0 = expr.args[0];
      const arg1 = expr.args[1];
      if ((fn === "to_unsigned" || fn === "to_signed" || fn === "resize") && arg0 && arg1) {
        const w = evalStaticInt(arg1);
        const inner = evalVhdlKnownBits(arg0, kbEnv, intervals, metas);
        if (w !== undefined && w > 0 && w <= 64) {
          return inner.zeroExtend(w);
        }
        return inner;
      }
      if (fn === "shift_right" && arg0 && arg1) {
        const l = evalVhdlKnownBits(arg0, kbEnv, intervals, metas);
        const r = evalVhdlKnownBits(arg1, kbEnv, intervals, metas);
        return l.lshr(r);
      }
      if (fn === "shift_left" && arg0 && arg1) {
        const l = evalVhdlKnownBits(arg0, kbEnv, intervals, metas);
        const r = evalVhdlKnownBits(arg1, kbEnv, intervals, metas);
        return l.shl(r);
      }
      if (
        (fn === "unsigned" ||
          fn === "signed" ||
          fn === "std_logic_vector" ||
          fn === "std_ulogic_vector" ||
          fn === "to_integer") &&
        arg0
      ) {
        return evalVhdlKnownBits(arg0, kbEnv, intervals, metas, targetSpec);
      }
      return KnownBitsValue.top(32);
    }
  }
}

function knownBitsFitsTarget(kb: KnownBitsValue, targetWidth: number, targetSigned: boolean): boolean {
  if (kb.isBottom()) return true;
  const clampedTarget = Math.max(1, Math.min(64, targetWidth));
  const aligned = kb.width < clampedTarget ? kb.zeroExtend(clampedTarget) : kb;
  const w = aligned.width;
  const effectiveBits = targetSigned ? Math.max(0, clampedTarget - 1) : clampedTarget;
  if (w <= effectiveBits) return true;
  const allMask = (1n << BigInt(w)) - 1n;
  const lowMask = effectiveBits === 0 ? 0n : (1n << BigInt(effectiveBits)) - 1n;
  const upperMask = allMask ^ lowMask;
  return (aligned.knownZero & upperMask) === upperMask;
}

// =============================================================================
// TypestateDomain Hardware Bus / FIFO / Reset Protocol (`HDL_BUS_PROTOCOL`)
// =============================================================================

export const HDL_BUS_PROTOCOL: TypestateProtocol = {
  name: "HDL_BUS_PROTOCOL",
  states: ["reset", "fifo_empty", "fifo_mid", "fifo_full", "bus_idle", "bus_ready", "bus_stalled"],
  initialState: "fifo_empty",
  terminalStates: new Set(["reset", "fifo_empty", "fifo_mid", "fifo_full", "bus_idle", "bus_ready", "bus_stalled"]),
  transitions: new Map([
    ["fifo_push", [{ from: new Set(["fifo_empty", "fifo_mid"]), op: "fifo_push", to: ["fifo_mid", "fifo_full"] }]],
    ["fifo_pop", [{ from: new Set(["fifo_mid", "fifo_full"]), op: "fifo_pop", to: ["fifo_empty", "fifo_mid"] }]],
    ["axi_assert_valid", [{ from: new Set(["bus_ready"]), op: "axi_assert_valid", to: "bus_ready" }]],
    [
      "axi_deassert_valid",
      [
        {
          from: new Set(["reset", "bus_idle", "bus_ready", "bus_stalled"]),
          op: "axi_deassert_valid",
          to: "bus_idle",
        },
      ],
    ],
  ]),
  leakRule: "HDL-BUS-01",
  leakMessage: (resourceId, activeStates) =>
    `Hardware bus/FIFO resource '${resourceId}' left in unexpected state(s): ${activeStates.join(", ")}`,
  invalidOpDiagnostic: (_resourceId, fromState, op) => {
    if (op === "fifo_push" && fromState === "fifo_full") {
      return {
        rule: "HDL-FIFO-OVERFLOW",
        message: (id) => `FIFO write/push on '${id}' when 'full' is not guarded false (overflow hazard)`,
      };
    }
    if (op === "fifo_pop" && fromState === "fifo_empty") {
      return {
        rule: "HDL-FIFO-UNDERFLOW",
        message: (id) => `FIFO read/pop on '${id}' when 'empty' is not guarded false (underflow hazard)`,
      };
    }
    if (op === "axi_assert_valid") {
      if (fromState === "reset") {
        return {
          rule: "HDL-AXI-RESET-VIOLATION",
          message: (id) => `AXI/stream 'valid' asserted on '${id}' while reset is active`,
        };
      }
      return {
        rule: "HDL-AXI-VALID-UNGUARDED",
        message: (id) =>
          `AXI/stream 'valid' asserted on '${id}' without 'ready' or 'reset' gating (active state '${fromState}')`,
      };
    }
    return {
      rule: "HDL-BUS-01",
      message: (id, st) => `Invalid hardware protocol operation '${op}' on '${id}' in state '${st}'`,
    };
  },
};

interface VhdlFifoChannel {
  resourceId: string;
  wrEn?: string | undefined;
  rdEn?: string | undefined;
  full?: string | undefined;
  empty?: string | undefined;
}

interface VhdlAxiChannel {
  resourceId: string;
  valid: string;
  ready: string;
}

function isVhdlActiveLowReset(lowerName: string): boolean {
  return (
    lowerName === "rst_n" ||
    lowerName === "reset_n" ||
    lowerName === "aresetn" ||
    lowerName === "rstn" ||
    lowerName === "nreset" ||
    lowerName.endsWith("_rst_n") ||
    lowerName.endsWith("_reset_n") ||
    lowerName.endsWith("_aresetn")
  );
}

function isVhdlResetName(lowerName: string): boolean {
  return (
    lowerName === "rst" ||
    lowerName === "reset" ||
    lowerName === "srst" ||
    lowerName === "arst" ||
    isVhdlActiveLowReset(lowerName) ||
    lowerName.endsWith("_rst") ||
    lowerName.endsWith("_reset")
  );
}

function discoverVhdlBusChannels(metas: Map<string, SignalMeta>): {
  fifos: VhdlFifoChannel[];
  axis: VhdlAxiChannel[];
  resetSignals: string[];
} {
  const lowers = Array.from(metas.keys());
  const resetSignals = lowers.filter(isVhdlResetName);

  const fifoPrefixes = new Map<string, VhdlFifoChannel>();
  const ensureFifo = (prefix: string): VhdlFifoChannel => {
    const existing = fifoPrefixes.get(prefix);
    if (existing) return existing;
    const created: VhdlFifoChannel = { resourceId: prefix ? `${prefix}_fifo` : "fifo" };
    fifoPrefixes.set(prefix, created);
    return created;
  };

  for (const l of lowers) {
    if (l === "full" || l.endsWith("_full")) {
      const pfx = l === "full" ? "" : l.slice(0, -"_full".length);
      ensureFifo(pfx).full = l;
    } else if (l === "empty" || l.endsWith("_empty")) {
      const pfx = l === "empty" ? "" : l.slice(0, -"_empty".length);
      ensureFifo(pfx).empty = l;
    } else if (l === "wr_en" || l === "wen" || l === "write_en" || l === "push" || l === "wr_req") {
      ensureFifo("").wrEn = l;
    } else if (l.endsWith("_wr_en") || l.endsWith("_wen") || l.endsWith("_push")) {
      const pfx = l.replace(/_(?:wr_en|wen|push)$/, "");
      ensureFifo(pfx).wrEn = l;
    } else if (l === "rd_en" || l === "ren" || l === "read_en" || l === "pop" || l === "rd_req") {
      ensureFifo("").rdEn = l;
    } else if (l.endsWith("_rd_en") || l.endsWith("_ren") || l.endsWith("_pop")) {
      const pfx = l.replace(/_(?:rd_en|ren|pop)$/, "");
      ensureFifo(pfx).rdEn = l;
    }
  }

  const fifos: VhdlFifoChannel[] = [];
  for (const ch of fifoPrefixes.values()) {
    if ((ch.wrEn && ch.full) || (ch.rdEn && ch.empty)) {
      fifos.push(ch);
    }
  }

  const axis: VhdlAxiChannel[] = [];
  for (const l of lowers) {
    if (l === "valid" && metas.has("ready")) {
      axis.push({ resourceId: "axis", valid: l, ready: "ready" });
    } else if (l === "tvalid" && metas.has("tready")) {
      axis.push({ resourceId: "axis", valid: l, ready: "tready" });
    } else if (l.endsWith("_tvalid")) {
      const pfx = l.slice(0, -"_tvalid".length);
      const r = `${pfx}_tready`;
      if (metas.has(r)) axis.push({ resourceId: pfx, valid: l, ready: r });
    } else if (l.endsWith("_valid")) {
      const pfx = l.slice(0, -"_valid".length);
      const r = `${pfx}_ready`;
      if (metas.has(r)) axis.push({ resourceId: pfx, valid: l, ready: r });
    }
  }

  return { fifos, axis, resetSignals };
}

function vhdlExprIsConstZero(expr: VhdlExpr): boolean {
  if (expr.kind === "charLiteral") return expr.value === "0";
  if (expr.kind === "intLiteral") return expr.value === 0;
  if (expr.kind === "boolLiteral") return expr.value === false;
  if (expr.kind === "bitString") return /^[0]+$/.test(expr.value.replace(/_/g, ""));
  return false;
}

function vhdlLiteralBitVal(expr: VhdlExpr): 0 | 1 | undefined {
  if (expr.kind === "charLiteral") {
    if (expr.value === "0") return 0;
    if (expr.value === "1") return 1;
  }
  if (expr.kind === "intLiteral") {
    if (expr.value === 0) return 0;
    if (expr.value === 1) return 1;
  }
  if (expr.kind === "boolLiteral") {
    return expr.value ? 1 : 0;
  }
  return undefined;
}

function extractVhdlSignalConstraints(
  expr: VhdlExpr,
  negated: boolean,
): Array<{ signal: string; expectedZero: boolean }> {
  if (expr.kind === "ident") {
    return [{ signal: expr.name.toLowerCase(), expectedZero: negated }];
  }
  if (expr.kind === "unary" && expr.op === "not") {
    return extractVhdlSignalConstraints(expr.operand, !negated);
  }
  if (expr.kind === "binary") {
    if (!negated && expr.op === "and") {
      return [...extractVhdlSignalConstraints(expr.left, false), ...extractVhdlSignalConstraints(expr.right, false)];
    }
    if (negated && expr.op === "or") {
      return [...extractVhdlSignalConstraints(expr.left, true), ...extractVhdlSignalConstraints(expr.right, true)];
    }
    if (expr.op === "=" || expr.op === "/=") {
      const isEq = expr.op === "=";
      const effectiveEq = negated ? !isEq : isEq;
      if (expr.left.kind === "ident") {
        const bit = vhdlLiteralBitVal(expr.right);
        if (bit === 0) return [{ signal: expr.left.name.toLowerCase(), expectedZero: effectiveEq }];
        if (bit === 1) return [{ signal: expr.left.name.toLowerCase(), expectedZero: !effectiveEq }];
      }
      if (expr.right.kind === "ident") {
        const bit = vhdlLiteralBitVal(expr.left);
        if (bit === 0) return [{ signal: expr.right.name.toLowerCase(), expectedZero: effectiveEq }];
        if (bit === 1) return [{ signal: expr.right.name.toLowerCase(), expectedZero: !effectiveEq }];
      }
    }
  }
  return [];
}

function vhdlCondHasHandshakeOr(expr: VhdlExpr, validLower: string, readyLower: string): boolean {
  if (expr.kind === "binary" && expr.op === "or") {
    const l = extractVhdlSignalConstraints(expr.left, false);
    const r = extractVhdlSignalConstraints(expr.right, false);
    const hasNotValid =
      l.some((c) => c.signal === validLower && c.expectedZero) ||
      r.some((c) => c.signal === validLower && c.expectedZero);
    const hasReady =
      l.some((c) => c.signal === readyLower && !c.expectedZero) ||
      r.some((c) => c.signal === readyLower && !c.expectedZero);
    return hasNotValid && hasReady;
  }
  if (expr.kind === "binary" && expr.op === "and") {
    return (
      vhdlCondHasHandshakeOr(expr.left, validLower, readyLower) ||
      vhdlCondHasHandshakeOr(expr.right, validLower, readyLower)
    );
  }
  return false;
}

interface VhdlBusContext {
  state: TypestateState;
  resetInactive: boolean;
  inActiveReset: boolean;
}

function applyVhdlConditionToBusContext(
  expr: VhdlExpr,
  negated: boolean,
  ctx: VhdlBusContext,
  domain: TypestateDomain,
  fifos: VhdlFifoChannel[],
  axis: VhdlAxiChannel[],
  resetSignals: string[],
): VhdlBusContext {
  let nextState = ctx.state;
  let resetInactive = ctx.resetInactive;
  let inActiveReset = ctx.inActiveReset;

  const constraints = extractVhdlSignalConstraints(expr, negated);
  for (const c of constraints) {
    for (const fifo of fifos) {
      if (fifo.full === c.signal) {
        nextState = domain.assumeResourceStates(
          nextState,
          fifo.resourceId,
          HDL_BUS_PROTOCOL,
          c.expectedZero ? ["fifo_empty", "fifo_mid"] : ["fifo_full"],
        );
      }
      if (fifo.empty === c.signal) {
        nextState = domain.assumeResourceStates(
          nextState,
          fifo.resourceId,
          HDL_BUS_PROTOCOL,
          c.expectedZero ? ["fifo_mid", "fifo_full"] : ["fifo_empty"],
        );
      }
    }
    for (const rst of resetSignals) {
      if (rst === c.signal) {
        const activeLow = isVhdlActiveLowReset(rst);
        const rstIsActive = activeLow ? c.expectedZero : !c.expectedZero;
        if (rstIsActive) {
          inActiveReset = true;
          resetInactive = false;
          for (const ax of axis) {
            nextState = domain.assumeResourceStates(nextState, ax.resourceId, HDL_BUS_PROTOCOL, ["reset"]);
          }
        } else {
          resetInactive = true;
          inActiveReset = false;
        }
      }
    }
    for (const ax of axis) {
      if (ax.ready === c.signal) {
        nextState = domain.assumeResourceStates(
          nextState,
          ax.resourceId,
          HDL_BUS_PROTOCOL,
          c.expectedZero ? ["bus_stalled"] : ["bus_ready"],
        );
      }
    }
  }

  if (!negated) {
    for (const ax of axis) {
      if (vhdlCondHasHandshakeOr(expr, ax.valid, ax.ready)) {
        nextState = domain.assumeResourceStates(nextState, ax.resourceId, HDL_BUS_PROTOCOL, ["bus_ready"]);
      }
    }
  }

  return { state: nextState, resetInactive, inActiveReset };
}

function verifyVhdlBusProtocols(
  arch: VhdlArchitecture,
  metas: Map<string, SignalMeta>,
  drivenSignals: Set<string>,
  diags: VhdlVerificationDiagnostic[],
  emittedKeys: Set<string>,
): void {
  const { fifos, axis, resetSignals } = discoverVhdlBusChannels(metas);
  if (fifos.length === 0 && axis.length === 0) return;

  const domain = new TypestateDomain([HDL_BUS_PROTOCOL]);
  let baseTs = domain.empty();
  for (const fifo of fifos) {
    baseTs = domain.initResource(baseTs, fifo.resourceId, HDL_BUS_PROTOCOL, ["fifo_empty", "fifo_mid", "fifo_full"]);
  }
  for (const ax of axis) {
    baseTs = domain.initResource(baseTs, ax.resourceId, HDL_BUS_PROTOCOL, ["bus_idle", "bus_stalled"]);
  }

  const hasReset = resetSignals.length > 0;

  const emitViolations = (violations: readonly { message: string }[], signalLower: string, span: VhdlSpan): void => {
    const displaySig = metas.get(signalLower)?.name ?? signalLower;
    for (const v of violations) {
      const key = `proto:${span.line}:${span.column}:${signalLower}:${v.message}`;
      if (emittedKeys.has(key)) continue;
      emittedKeys.add(key);
      diags.push({
        code: "VHDL_PROTOCOL_VIOLATION",
        severity: "error",
        message: `${v.message} in architecture '${arch.name}'.`,
        architectureName: arch.name,
        entityName: arch.entityName,
        signalName: displaySig,
        line: span.line,
        column: span.column,
        startOffset: span.startOffset,
        endOffset: span.endOffset,
      });
    }
  };

  const checkAssign = (targetLower: string, rhs: VhdlExpr, span: VhdlSpan, ctx: VhdlBusContext): VhdlBusContext => {
    let nextCtx = ctx;
    const effCtx = applyVhdlConditionToBusContext(rhs, false, ctx, domain, fifos, axis, resetSignals);

    for (const fifo of fifos) {
      if (fifo.wrEn === targetLower && fifo.full && !vhdlExprIsConstZero(rhs)) {
        const res = domain.transition(effCtx.state, fifo.resourceId, HDL_BUS_PROTOCOL, "fifo_push");
        emitViolations(res.violations, targetLower, span);
        nextCtx = { ...nextCtx, state: res.state };
      }
      if (fifo.rdEn === targetLower && fifo.empty && !vhdlExprIsConstZero(rhs)) {
        const res = domain.transition(effCtx.state, fifo.resourceId, HDL_BUS_PROTOCOL, "fifo_pop");
        emitViolations(res.violations, targetLower, span);
        nextCtx = { ...nextCtx, state: res.state };
      }
    }

    for (const ax of axis) {
      if (ax.valid === targetLower) {
        if (vhdlExprIsConstZero(rhs)) {
          const res = domain.transition(effCtx.state, ax.resourceId, HDL_BUS_PROTOCOL, "axi_deassert_valid");
          nextCtx = { ...nextCtx, state: res.state };
        } else {
          let checkState = effCtx.state;
          if (hasReset && !effCtx.resetInactive && !effCtx.inActiveReset) {
            const cur = checkState.getResource(ax.resourceId)?.states ?? new Set(["bus_idle"]);
            checkState = checkState.withResource(ax.resourceId, HDL_BUS_PROTOCOL, [...cur, "bus_stalled"]);
          }
          const res = domain.transition(checkState, ax.resourceId, HDL_BUS_PROTOCOL, "axi_assert_valid");
          emitViolations(res.violations, targetLower, span);
          nextCtx = { ...nextCtx, state: res.state };
        }
      }
    }
    return nextCtx;
  };

  const walkSeq = (stmts: VhdlSeqStmt[], ctx: VhdlBusContext): VhdlBusContext => {
    let cur = ctx;
    for (const s of stmts) {
      if (s.kind === "signalAssign" || s.kind === "varAssign") {
        cur = checkAssign(s.target.name.toLowerCase(), s.value, s.span, cur);
      } else if (s.kind === "if") {
        if (exprIsClockEdge(s.condition)) {
          const thenOut = walkSeq(s.thenBranch, cur);
          let merged = thenOut;
          for (const ei of s.elsifs) {
            const eiOut = exprIsClockEdge(ei.condition)
              ? walkSeq(ei.body, cur)
              : walkSeq(
                  ei.body,
                  applyVhdlConditionToBusContext(ei.condition, false, cur, domain, fifos, axis, resetSignals),
                );
            merged = {
              state: domain.join(merged.state, eiOut.state),
              resetInactive: merged.resetInactive && eiOut.resetInactive,
              inActiveReset: merged.inActiveReset && eiOut.inActiveReset,
            };
          }
          if (s.elseBranch) {
            const elseOut = walkSeq(s.elseBranch, cur);
            merged = {
              state: domain.join(merged.state, elseOut.state),
              resetInactive: merged.resetInactive && elseOut.resetInactive,
              inActiveReset: merged.inActiveReset && elseOut.inActiveReset,
            };
          }
          cur = merged;
          continue;
        }

        const thenCtx = applyVhdlConditionToBusContext(s.condition, false, cur, domain, fifos, axis, resetSignals);
        const condConstraints = extractVhdlSignalConstraints(s.condition, false);
        for (const fifo of fifos) {
          if (
            fifo.wrEn &&
            fifo.full &&
            !drivenSignals.has(fifo.wrEn) &&
            condConstraints.some((c) => c.signal === fifo.wrEn && !c.expectedZero) &&
            s.thenBranch.some((b) => b.kind === "signalAssign" || b.kind === "varAssign")
          ) {
            const res = domain.transition(thenCtx.state, fifo.resourceId, HDL_BUS_PROTOCOL, "fifo_push");
            emitViolations(res.violations, fifo.wrEn, s.span);
          }
          if (
            fifo.rdEn &&
            fifo.empty &&
            !drivenSignals.has(fifo.rdEn) &&
            condConstraints.some((c) => c.signal === fifo.rdEn && !c.expectedZero) &&
            s.thenBranch.some((b) => b.kind === "signalAssign" || b.kind === "varAssign")
          ) {
            const res = domain.transition(thenCtx.state, fifo.resourceId, HDL_BUS_PROTOCOL, "fifo_pop");
            emitViolations(res.violations, fifo.rdEn, s.span);
          }
        }

        const branchOuts: VhdlBusContext[] = [walkSeq(s.thenBranch, thenCtx)];
        let negCtx = applyVhdlConditionToBusContext(s.condition, true, cur, domain, fifos, axis, resetSignals);
        for (const ei of s.elsifs) {
          const eiCtx = applyVhdlConditionToBusContext(ei.condition, false, negCtx, domain, fifos, axis, resetSignals);
          branchOuts.push(walkSeq(ei.body, eiCtx));
          negCtx = applyVhdlConditionToBusContext(ei.condition, true, negCtx, domain, fifos, axis, resetSignals);
        }
        if (s.elseBranch) {
          branchOuts.push(walkSeq(s.elseBranch, negCtx));
        } else {
          branchOuts.push(negCtx);
        }

        let joined = branchOuts[0]?.state ?? cur.state;
        let allResetInactive = branchOuts[0]?.resetInactive ?? cur.resetInactive;
        let allInActiveReset = branchOuts[0]?.inActiveReset ?? cur.inActiveReset;
        for (let idx = 1; idx < branchOuts.length; idx++) {
          const b = branchOuts[idx];
          if (!b) continue;
          joined = domain.join(joined, b.state);
          allResetInactive = allResetInactive && b.resetInactive;
          allInActiveReset = allInActiveReset && b.inActiveReset;
        }
        cur = { state: joined, resetInactive: allResetInactive, inActiveReset: allInActiveReset };
      } else if (s.kind === "case") {
        let joined = domain.bottom();
        for (const alt of s.alternatives) {
          const armOut = walkSeq(alt.body, cur);
          joined = domain.join(joined, armOut.state);
        }
        cur = {
          state: domain.isBottom(joined) ? cur.state : joined,
          resetInactive: cur.resetInactive,
          inActiveReset: cur.inActiveReset,
        };
      } else if (s.kind === "forLoop") {
        cur = walkSeq(s.body, cur);
      }
    }
    return cur;
  };

  for (const stmt of arch.statements) {
    const initialCtx: VhdlBusContext = { state: baseTs, resetInactive: !hasReset, inActiveReset: false };
    if (stmt.kind === "condSignalAssign") {
      const targetLower = stmt.target.name.toLowerCase();
      let negCtx = initialCtx;
      for (const br of stmt.branches) {
        const brCtx = br.condition
          ? applyVhdlConditionToBusContext(br.condition, false, negCtx, domain, fifos, axis, resetSignals)
          : negCtx;
        checkAssign(targetLower, br.value, stmt.span, brCtx);
        if (br.condition) {
          negCtx = applyVhdlConditionToBusContext(br.condition, true, negCtx, domain, fifos, axis, resetSignals);
        }
      }
    } else if (stmt.kind === "selectedSignalAssign") {
      const targetLower = stmt.target.name.toLowerCase();
      for (const alt of stmt.alternatives) {
        checkAssign(targetLower, alt.value, stmt.span, initialCtx);
      }
    } else if (stmt.kind === "process") {
      walkSeq(stmt.body, initialCtx);
    }
  }
}

// =============================================================================
// Level 2 Counter/FSM CHC CEGAR (`runCegarRefinement`)
// =============================================================================

interface VhdlCounterUpdate {
  varLower: string;
  displayName: string;
  delta: number;
  guards: Array<{ expr: VhdlExpr; negated: boolean }>;
  span: VhdlSpan;
}

function unwrapVhdlConvExpr(expr: VhdlExpr): VhdlExpr {
  if (expr.kind === "call") {
    const fn = expr.name.toLowerCase();
    const arg0 = expr.args[0];
    if (
      arg0 &&
      (fn === "std_logic_vector" ||
        fn === "std_ulogic_vector" ||
        fn === "unsigned" ||
        fn === "signed" ||
        fn === "to_integer" ||
        fn === "resize")
    ) {
      return unwrapVhdlConvExpr(arg0);
    }
  }
  return expr;
}

function evalVhdlConstNumber(expr: VhdlExpr, intervals: Map<string, NumericalInterval>): number | undefined {
  if (expr.kind === "intLiteral") return Math.trunc(expr.value);
  if (expr.kind === "bitString") {
    const iv = parseBitStringToInterval(expr.value, expr.base).interval;
    if (iv.low === iv.high && Number.isFinite(iv.low)) return Math.trunc(iv.low);
  }
  if (expr.kind === "charLiteral") {
    if (expr.value === "0") return 0;
    if (expr.value === "1") return 1;
  }
  if (expr.kind === "others") {
    const inner = evalVhdlConstNumber(expr.value, intervals);
    if (inner === 0) return 0;
  }
  if (expr.kind === "aggregate" && expr.elements.length === 1 && expr.elements[0]?.choice?.toLowerCase() === "others") {
    return evalVhdlConstNumber(expr.elements[0].value, intervals);
  }
  if (expr.kind === "ident") {
    const iv = intervals.get(expr.name.toLowerCase());
    if (iv && !iv.isTop() && !iv.isBottom() && iv.low === iv.high && Number.isFinite(iv.low)) {
      return Math.trunc(iv.low);
    }
  }
  if (expr.kind === "call") {
    const fn = expr.name.toLowerCase();
    const arg0 = expr.args[0];
    if (
      arg0 &&
      (fn === "to_unsigned" || fn === "to_signed" || fn === "unsigned" || fn === "signed" || fn === "std_logic_vector")
    ) {
      return evalVhdlConstNumber(arg0, intervals);
    }
  }
  if (expr.kind === "unary" && expr.op === "-") {
    const v = evalVhdlConstNumber(expr.operand, intervals);
    return v !== undefined ? -v : undefined;
  }
  if (expr.kind === "binary") {
    const l = evalVhdlConstNumber(expr.left, intervals);
    const r = evalVhdlConstNumber(expr.right, intervals);
    if (l === undefined || r === undefined) return undefined;
    if (expr.op === "+") return l + r;
    if (expr.op === "-") return l - r;
    if (expr.op === "*") return l * r;
  }
  return undefined;
}

function matchVhdlCounterUpdate(
  targetLower: string,
  rhs: VhdlExpr,
  intervals: Map<string, NumericalInterval>,
): number | undefined {
  const unwrapped = unwrapVhdlConvExpr(rhs);
  if (unwrapped.kind !== "binary") return undefined;
  const left = unwrapVhdlConvExpr(unwrapped.left);
  const right = unwrapVhdlConvExpr(unwrapped.right);
  if (unwrapped.op === "+") {
    if (left.kind === "ident" && left.name.toLowerCase() === targetLower) {
      const k = evalVhdlConstNumber(right, intervals);
      return k !== undefined && k > 0 ? k : undefined;
    }
    if (right.kind === "ident" && right.name.toLowerCase() === targetLower) {
      const k = evalVhdlConstNumber(left, intervals);
      return k !== undefined && k > 0 ? k : undefined;
    }
  } else if (unwrapped.op === "-") {
    if (left.kind === "ident" && left.name.toLowerCase() === targetLower) {
      const k = evalVhdlConstNumber(right, intervals);
      return k !== undefined && k > 0 ? -k : undefined;
    }
  }
  return undefined;
}

function collectVhdlArrayIndexBounds(
  arch: VhdlArchitecture,
  metas: Map<string, SignalMeta>,
): Map<string, Array<{ arrayName: string; min: number; max: number }>> {
  const arrayTypeRanges = new Map<string, { min: number; max: number }>();
  for (const td of arch.types) {
    if (td.kind === "array" && td.arrayRange) {
      const l = evalStaticInt(td.arrayRange.left);
      const r = evalStaticInt(td.arrayRange.right);
      if (l !== undefined && r !== undefined) {
        arrayTypeRanges.set(td.name.toLowerCase(), { min: Math.min(l, r), max: Math.max(l, r) });
      }
    }
  }

  const arraySignalBounds = new Map<string, { min: number; max: number }>();
  for (const [lower, meta] of metas.entries()) {
    const typeLower = meta.typeRef.name.toLowerCase();
    const tdBounds = arrayTypeRanges.get(typeLower);
    if (tdBounds) {
      arraySignalBounds.set(lower, tdBounds);
    } else if (meta.isVectorType && meta.typeRef.range) {
      const l = evalStaticInt(meta.typeRef.range.left);
      const r = evalStaticInt(meta.typeRef.range.right);
      if (l !== undefined && r !== undefined) {
        arraySignalBounds.set(lower, { min: Math.min(l, r), max: Math.max(l, r) });
      }
    }
  }

  const usage = new Map<string, Array<{ arrayName: string; min: number; max: number }>>();
  if (arraySignalBounds.size === 0) return usage;

  const scanExpr = (expr: VhdlExpr): void => {
    switch (expr.kind) {
      case "index": {
        const arrLower = expr.target.toLowerCase();
        const bounds = arraySignalBounds.get(arrLower);
        const idxUnwrapped = unwrapVhdlConvExpr(expr.index);
        if (bounds && idxUnwrapped.kind === "ident") {
          const idxLower = idxUnwrapped.name.toLowerCase();
          const list = usage.get(idxLower) ?? [];
          list.push({ arrayName: expr.target, min: bounds.min, max: bounds.max });
          usage.set(idxLower, list);
        }
        scanExpr(expr.index);
        break;
      }
      case "unary":
        scanExpr(expr.operand);
        break;
      case "binary":
        scanExpr(expr.left);
        scanExpr(expr.right);
        break;
      case "call":
        for (const a of expr.args) scanExpr(a);
        break;
      case "others":
        scanExpr(expr.value);
        break;
      case "aggregate":
        for (const el of expr.elements) scanExpr(el.value);
        break;
      default:
        break;
    }
  };

  const scanSeq = (stmts: VhdlSeqStmt[]): void => {
    for (const s of stmts) {
      if (s.kind === "signalAssign" || s.kind === "varAssign") {
        if (s.target.index) {
          const arrLower = s.target.name.toLowerCase();
          const bounds = arraySignalBounds.get(arrLower);
          const idxUnwrapped = unwrapVhdlConvExpr(s.target.index);
          if (bounds && idxUnwrapped.kind === "ident") {
            const idxLower = idxUnwrapped.name.toLowerCase();
            const list = usage.get(idxLower) ?? [];
            list.push({ arrayName: s.target.name, min: bounds.min, max: bounds.max });
            usage.set(idxLower, list);
          }
          scanExpr(s.target.index);
        }
        scanExpr(s.value);
      } else if (s.kind === "if") {
        scanExpr(s.condition);
        scanSeq(s.thenBranch);
        for (const ei of s.elsifs) {
          scanExpr(ei.condition);
          scanSeq(ei.body);
        }
        if (s.elseBranch) scanSeq(s.elseBranch);
      } else if (s.kind === "case") {
        scanExpr(s.expr);
        for (const alt of s.alternatives) scanSeq(alt.body);
      } else if (s.kind === "forLoop") {
        scanSeq(s.body);
      }
    }
  };

  for (const stmt of arch.statements) {
    if (stmt.kind === "condSignalAssign") {
      for (const b of stmt.branches) {
        if (b.condition) scanExpr(b.condition);
        scanExpr(b.value);
      }
    } else if (stmt.kind === "selectedSignalAssign") {
      scanExpr(stmt.selector);
      for (const alt of stmt.alternatives) scanExpr(alt.value);
    } else if (stmt.kind === "process") {
      scanSeq(stmt.body);
    }
  }

  return usage;
}

function extractVhdlCounterGuardConstraints(
  guards: Array<{ expr: VhdlExpr; negated: boolean }>,
  varLower: string,
  delta: number,
  initVal: number | undefined,
  intervals: Map<string, NumericalInterval>,
): { constraints: NonlinearConstraint[]; hasBoundCheck: boolean } {
  const constraints: NonlinearConstraint[] = [];
  let hasBoundCheck = false;
  const vNode: ExprNode = { kind: "var", name: varLower };

  const visitCond = (expr: VhdlExpr, negated: boolean): void => {
    if (expr.kind === "unary" && expr.op === "not") {
      visitCond(expr.operand, !negated);
      return;
    }
    if (expr.kind !== "binary") return;
    if (!negated && expr.op === "and") {
      visitCond(expr.left, false);
      visitCond(expr.right, false);
      return;
    }
    if (negated && expr.op === "or") {
      visitCond(expr.left, true);
      visitCond(expr.right, true);
      return;
    }

    let op = expr.op;
    let rhsNum: number | undefined;
    const leftUnwrapped = unwrapVhdlConvExpr(expr.left);
    const rightUnwrapped = unwrapVhdlConvExpr(expr.right);
    if (leftUnwrapped.kind === "ident" && leftUnwrapped.name.toLowerCase() === varLower) {
      rhsNum = evalVhdlConstNumber(rightUnwrapped, intervals);
    } else if (rightUnwrapped.kind === "ident" && rightUnwrapped.name.toLowerCase() === varLower) {
      rhsNum = evalVhdlConstNumber(leftUnwrapped, intervals);
      if (op === "<") op = ">";
      else if (op === "<=") op = ">=";
      else if (op === ">") op = "<";
      else if (op === ">=") op = "<=";
    }
    if (rhsNum === undefined) return;

    if (!negated) {
      if (op === "<") {
        constraints.push({ expr: vNode, rel: "<=", rhs: rhsNum - 1 });
        hasBoundCheck = true;
      } else if (op === "<=") {
        constraints.push({ expr: vNode, rel: "<=", rhs: rhsNum });
        hasBoundCheck = true;
      } else if (op === ">") {
        constraints.push({ expr: vNode, rel: ">=", rhs: rhsNum + 1 });
        hasBoundCheck = true;
      } else if (op === ">=") {
        constraints.push({ expr: vNode, rel: ">=", rhs: rhsNum });
        hasBoundCheck = true;
      } else if (op === "/=") {
        if (delta === 1 && initVal !== undefined && initVal <= rhsNum) {
          constraints.push({ expr: vNode, rel: "<=", rhs: rhsNum - 1 });
          hasBoundCheck = true;
        } else if (delta === -1 && initVal !== undefined && initVal >= rhsNum) {
          constraints.push({ expr: vNode, rel: ">=", rhs: rhsNum + 1 });
          hasBoundCheck = true;
        }
      }
    } else {
      if (op === ">=") {
        constraints.push({ expr: vNode, rel: "<=", rhs: rhsNum - 1 });
        hasBoundCheck = true;
      } else if (op === ">") {
        constraints.push({ expr: vNode, rel: "<=", rhs: rhsNum });
        hasBoundCheck = true;
      } else if (op === "<=") {
        constraints.push({ expr: vNode, rel: ">=", rhs: rhsNum + 1 });
        hasBoundCheck = true;
      } else if (op === "<") {
        constraints.push({ expr: vNode, rel: ">=", rhs: rhsNum });
        hasBoundCheck = true;
      } else if (op === "=") {
        if (delta === 1 && initVal !== undefined && initVal <= rhsNum) {
          constraints.push({ expr: vNode, rel: "<=", rhs: rhsNum - 1 });
          hasBoundCheck = true;
        } else if (delta === -1 && initVal !== undefined && initVal >= rhsNum) {
          constraints.push({ expr: vNode, rel: ">=", rhs: rhsNum + 1 });
          hasBoundCheck = true;
        }
      }
    }
  };

  for (const g of guards) {
    visitCond(g.expr, g.negated);
  }
  return { constraints, hasBoundCheck };
}

function resolveVhdlScalarBounds(typeRef: VhdlTypeRef): { min: number; max: number } | undefined {
  const lower = typeRef.name.toLowerCase();
  if ((lower === "integer" || lower === "natural" || lower === "positive") && typeRef.range) {
    const l = evalStaticInt(typeRef.range.left);
    const r = evalStaticInt(typeRef.range.right);
    if (l !== undefined && r !== undefined) {
      return { min: Math.min(l, r), max: Math.max(l, r) };
    }
  }
  return undefined;
}

function verifyVhdlCountersCegar(
  arch: VhdlArchitecture,
  metas: Map<string, SignalMeta>,
  intervals: Map<string, NumericalInterval>,
  diags: VhdlVerificationDiagnostic[],
  emittedKeys: Set<string>,
): {
  outcomes: CegarRefinementOutcome[];
  checkedLines: Set<string>;
} {
  const outcomes: CegarRefinementOutcome[] = [];
  const checkedLines = new Set<string>();
  const arrayUsages = collectVhdlArrayIndexBounds(arch, metas);

  const initValues = new Map<string, number>();
  for (const [lower, meta] of metas.entries()) {
    if (meta.defaultValue) {
      const val = evalVhdlConstNumber(meta.defaultValue, intervals);
      if (val !== undefined) initValues.set(lower, val);
    }
  }

  const updates: VhdlCounterUpdate[] = [];
  const collectSeq = (stmts: VhdlSeqStmt[], guards: Array<{ expr: VhdlExpr; negated: boolean }>): void => {
    for (const s of stmts) {
      if (s.kind === "signalAssign" || s.kind === "varAssign") {
        if (s.target.index || s.target.slice) continue;
        const targetLower = s.target.name.toLowerCase();
        const delta = matchVhdlCounterUpdate(targetLower, s.value, intervals);
        if (delta !== undefined) {
          updates.push({
            varLower: targetLower,
            displayName: metas.get(targetLower)?.name ?? s.target.name,
            delta,
            guards: [...guards],
            span: s.span,
          });
        } else {
          const constVal = evalVhdlConstNumber(s.value, intervals);
          if (constVal !== undefined && !initValues.has(targetLower)) {
            initValues.set(targetLower, constVal);
          }
        }
      } else if (s.kind === "if") {
        if (exprIsClockEdge(s.condition)) {
          collectSeq(s.thenBranch, guards);
          for (const ei of s.elsifs) {
            if (exprIsClockEdge(ei.condition)) collectSeq(ei.body, guards);
            else collectSeq(ei.body, [...guards, { expr: ei.condition, negated: false }]);
          }
          if (s.elseBranch) collectSeq(s.elseBranch, guards);
        } else {
          collectSeq(s.thenBranch, [...guards, { expr: s.condition, negated: false }]);
          const negGuards: Array<{ expr: VhdlExpr; negated: boolean }> = [
            ...guards,
            { expr: s.condition, negated: true },
          ];
          for (const ei of s.elsifs) {
            collectSeq(ei.body, [...negGuards, { expr: ei.condition, negated: false }]);
            negGuards.push({ expr: ei.condition, negated: true });
          }
          if (s.elseBranch) {
            collectSeq(s.elseBranch, negGuards);
          }
        }
      } else if (s.kind === "case") {
        for (const alt of s.alternatives) {
          collectSeq(alt.body, guards);
        }
      }
    }
  };

  for (const stmt of arch.statements) {
    if (stmt.kind === "process" && isClockedProcess(stmt.body)) {
      collectSeq(stmt.body, []);
    }
  }

  if (updates.length === 0) {
    return { outcomes, checkedLines };
  }

  const alarms: CfgAlarmSpec[] = [];
  const alarmMeta: Array<{
    update: VhdlCounterUpdate;
    minAllowed: number;
    maxAllowed: number;
    arrayName?: string | undefined;
    neededFrames: number;
  }> = [];

  for (const upd of updates) {
    const meta = metas.get(upd.varLower);
    if (!meta) continue;
    const scalarBounds = resolveVhdlScalarBounds(meta.typeRef);
    const bitBounds = meta.bitSpec ? vhdlBoundsForSpec(meta.bitSpec) : undefined;
    let minAllowed = scalarBounds ? scalarBounds.min : bitBounds ? bitBounds.min : 0;
    let maxAllowed = scalarBounds ? scalarBounds.max : bitBounds ? bitBounds.max : 2147483647;
    let arrayName: string | undefined;

    const arrList = arrayUsages.get(upd.varLower);
    if (arrList && arrList.length > 0) {
      for (const arr of arrList) {
        if (arr.min > minAllowed) minAllowed = arr.min;
        if (arr.max < maxAllowed) {
          maxAllowed = arr.max;
          arrayName = arr.arrayName;
        }
      }
    }

    const initVal = initValues.get(upd.varLower);
    const { constraints: guardConstraints, hasBoundCheck } = extractVhdlCounterGuardConstraints(
      upd.guards,
      upd.varLower,
      upd.delta,
      initVal,
      intervals,
    );

    if (!hasBoundCheck && !arrayName) continue;

    const vCnt: ExprNode = { kind: "var", name: upd.varLower };
    const vCntPrime: ExprNode = { kind: "var", name: `${upd.varLower}_prime` };
    const initConstraints: NonlinearConstraint[] =
      initVal !== undefined
        ? [{ expr: vCnt, rel: "==", rhs: initVal }]
        : [
            { expr: vCnt, rel: ">=", rhs: minAllowed },
            { expr: vCnt, rel: "<=", rhs: maxAllowed },
          ];

    const stepAbs = Math.abs(upd.delta);
    const spanDistance = initVal !== undefined ? Math.max(1, maxAllowed - initVal + 1) : maxAllowed - minAllowed + 1;
    const neededFrames = Math.min(64, Math.max(20, Math.ceil(spanDistance / Math.max(1, stepAbs)) + 3));

    alarms.push({
      id: `vhdl_counter_${arch.name}_${upd.varLower}_${upd.span.line}`,
      kind: arrayName ? "array_oob" : "int_overflow",
      nodeId: `process_${upd.span.line}_${upd.span.column}`,
      line: upd.span.line,
      message: arrayName
        ? `Clocked counter '${upd.displayName}' indexing array '${arrayName}' [${minAllowed}..${maxAllowed}]`
        : `Clocked counter '${upd.displayName}' within [${minAllowed}..${maxAllowed}]`,
      variables: [upd.varLower],
      initConstraints,
      transitionConstraints: [
        ...guardConstraints,
        { expr: { kind: "sub", left: vCntPrime, right: vCnt }, rel: "==", rhs: upd.delta },
      ],
      safetyCondition: [
        { expr: vCnt, rel: ">=", rhs: minAllowed },
        { expr: vCnt, rel: "<=", rhs: maxAllowed },
      ],
    });
    alarmMeta.push({ update: upd, minAllowed, maxAllowed, arrayName, neededFrames });
  }

  if (alarms.length === 0) {
    return { outcomes, checkedLines };
  }

  const maxFrames = alarmMeta.reduce((acc, m) => Math.max(acc, m.neededFrames), 20);
  const report = runCegarRefinement(alarms, { maxFrames, maxIterations: 8 });

  for (let i = 0; i < report.outcomes.length; i++) {
    const outcome = report.outcomes[i];
    const metaInfo = alarmMeta[i];
    if (!outcome || !metaInfo) continue;
    outcomes.push(outcome);

    const { update, minAllowed, maxAllowed, arrayName } = metaInfo;
    checkedLines.add(`${update.span.line}:${update.varLower}`);

    if (outcome.classification === "red") {
      const witnessVal = outcome.counterexample?.[update.varLower];
      const witnessDesc = witnessVal !== undefined ? `${update.displayName}=${witnessVal}` : "overflow reachable";
      const targetCtx = arrayName ? `array '${arrayName}' index range` : `declared range`;
      const key = `cegar:${update.span.line}:${update.varLower}`;
      if (!emittedKeys.has(key)) {
        emittedKeys.add(key);
        diags.push({
          code: "VHDL_COUNTER_OVERFLOW",
          severity: "error",
          message: `Counter '${update.displayName}' in architecture '${arch.name}' can overflow ${targetCtx} [${minAllowed}, ${maxAllowed}] (CEGAR witness: ${witnessDesc}).`,
          architectureName: arch.name,
          entityName: arch.entityName,
          signalName: update.displayName,
          line: update.span.line,
          column: update.span.column,
          startOffset: update.span.startOffset,
          endOffset: update.span.endOffset,
          counterexample: outcome.counterexample,
        });
      }
    }
  }

  return { outcomes, checkedLines };
}

// =============================================================================
// Process Classification & Latch Inference Analysis
// =============================================================================

function exprIsClockEdge(expr: VhdlExpr): boolean {
  if (expr.kind === "call") {
    const fn = expr.name.toLowerCase();
    return fn === "rising_edge" || fn === "falling_edge";
  }
  if (expr.kind === "attribute" && expr.attr.toLowerCase() === "event") {
    return true;
  }
  if (expr.kind === "binary") {
    return exprIsClockEdge(expr.left) || exprIsClockEdge(expr.right);
  }
  if (expr.kind === "unary") {
    return exprIsClockEdge(expr.operand);
  }
  return false;
}

function isClockedProcess(stmts: VhdlSeqStmt[]): boolean {
  for (const stmt of stmts) {
    if (stmt.kind === "if") {
      if (exprIsClockEdge(stmt.condition)) return true;
      for (const ei of stmt.elsifs) {
        if (exprIsClockEdge(ei.condition)) return true;
      }
      if (isClockedProcess(stmt.thenBranch)) return true;
      if (stmt.elseBranch && isClockedProcess(stmt.elseBranch)) return true;
    }
  }
  return false;
}

function collectMayAssigned(stmts: VhdlSeqStmt[], out: Map<string, VhdlSpan>): void {
  for (const stmt of stmts) {
    switch (stmt.kind) {
      case "signalAssign":
      case "varAssign": {
        const key = stmt.target.name.toLowerCase();
        if (!out.has(key)) out.set(key, stmt.span);
        break;
      }
      case "if":
        collectMayAssigned(stmt.thenBranch, out);
        for (const ei of stmt.elsifs) collectMayAssigned(ei.body, out);
        if (stmt.elseBranch) collectMayAssigned(stmt.elseBranch, out);
        break;
      case "case":
        for (const alt of stmt.alternatives) collectMayAssigned(alt.body, out);
        break;
      case "forLoop":
        collectMayAssigned(stmt.body, out);
        break;
      default:
        break;
    }
  }
}

function intersectSets(sets: Set<string>[]): Set<string> {
  if (sets.length === 0) return new Set();
  const first = sets[0]!;
  const result = new Set<string>();
  for (const item of first) {
    if (sets.every((s) => s.has(item))) {
      result.add(item);
    }
  }
  return result;
}

function computeMustAssigned(stmts: VhdlSeqStmt[]): Set<string> {
  const must = new Set<string>();
  for (const stmt of stmts) {
    switch (stmt.kind) {
      case "signalAssign":
      case "varAssign":
        must.add(stmt.target.name.toLowerCase());
        break;
      case "if": {
        if (stmt.elseBranch && stmt.elseBranch.length > 0) {
          const branchSets = [
            computeMustAssigned(stmt.thenBranch),
            ...stmt.elsifs.map((ei) => computeMustAssigned(ei.body)),
            computeMustAssigned(stmt.elseBranch),
          ];
          for (const v of intersectSets(branchSets)) {
            must.add(v);
          }
        }
        break;
      }
      case "case": {
        const hasOthers = stmt.alternatives.some((alt) => alt.choices.some((c) => c.trim().toLowerCase() === "others"));
        if (hasOthers && stmt.alternatives.length > 0) {
          const altSets = stmt.alternatives.map((alt) => computeMustAssigned(alt.body));
          for (const v of intersectSets(altSets)) {
            must.add(v);
          }
        }
        break;
      }
      case "forLoop":
        // Conservative: loop might execute 0 times unless range is statically non-empty
        break;
      default:
        break;
    }
  }
  return must;
}

function findLatchCauseSpan(stmts: VhdlSeqStmt[], targetLower: string): { span: VhdlSpan; reason: string } | undefined {
  for (const stmt of stmts) {
    if (stmt.kind === "if") {
      const assignedInside = new Map<string, VhdlSpan>();
      collectMayAssigned(stmt.thenBranch, assignedInside);
      for (const ei of stmt.elsifs) collectMayAssigned(ei.body, assignedInside);
      if (stmt.elseBranch) collectMayAssigned(stmt.elseBranch, assignedInside);

      if (assignedInside.has(targetLower)) {
        if (!stmt.elseBranch || stmt.elseBranch.length === 0) {
          return { span: stmt.span, reason: "missing 'else' branch in combinational 'if' statement" };
        }
        const nested =
          findLatchCauseSpan(stmt.thenBranch, targetLower) ??
          stmt.elsifs.map((ei) => findLatchCauseSpan(ei.body, targetLower)).find(Boolean) ??
          findLatchCauseSpan(stmt.elseBranch, targetLower);
        if (nested) return nested;
        return { span: stmt.span, reason: "not assigned on all branches of combinational 'if' statement" };
      }
    } else if (stmt.kind === "case") {
      const assignedInside = new Map<string, VhdlSpan>();
      for (const alt of stmt.alternatives) collectMayAssigned(alt.body, assignedInside);
      if (assignedInside.has(targetLower)) {
        const hasOthers = stmt.alternatives.some((alt) => alt.choices.some((c) => c.trim().toLowerCase() === "others"));
        if (!hasOthers) {
          return { span: stmt.span, reason: "'case' statement missing 'when others' alternative" };
        }
        for (const alt of stmt.alternatives) {
          const nested = findLatchCauseSpan(alt.body, targetLower);
          if (nested) return nested;
        }
        return { span: stmt.span, reason: "not assigned in all 'case' alternatives" };
      }
    }
  }
  return undefined;
}

function collectDrivenSignals(arch: VhdlArchitecture): Set<string> {
  const driven = new Set<string>();
  const scanSeq = (stmts: VhdlSeqStmt[]): void => {
    for (const s of stmts) {
      if (s.kind === "signalAssign" || s.kind === "varAssign") {
        driven.add(s.target.name.toLowerCase());
      } else if (s.kind === "if") {
        scanSeq(s.thenBranch);
        for (const ei of s.elsifs) scanSeq(ei.body);
        if (s.elseBranch) scanSeq(s.elseBranch);
      } else if (s.kind === "case") {
        for (const alt of s.alternatives) scanSeq(alt.body);
      } else if (s.kind === "forLoop") {
        scanSeq(s.body);
      }
    }
  };

  for (const stmt of arch.statements) {
    if (stmt.kind === "condSignalAssign" || stmt.kind === "selectedSignalAssign") {
      driven.add(stmt.target.name.toLowerCase());
    } else if (stmt.kind === "process") {
      scanSeq(stmt.body);
    }
  }
  return driven;
}

// =============================================================================
// Bit-Width Truncation Checker (reusing @modelscript/runtime checkIntegerOverflow)
// =============================================================================

function checkCallBitWidthTruncation(
  expr: VhdlExpr,
  intervals: Map<string, NumericalInterval>,
  kbEnv: KnownBitsEnv,
  metas: Map<string, SignalMeta>,
  archName: string,
  entityName: string,
  span: VhdlSpan,
  diags: VhdlVerificationDiagnostic[],
  emittedKeys: Set<string>,
  targetSignalName?: string,
): void {
  if (expr.kind === "call") {
    const fn = expr.name.toLowerCase();
    const arg0 = expr.args[0];
    const arg1 = expr.args[1];
    if ((fn === "to_unsigned" || fn === "to_signed" || fn === "resize") && arg0 && arg1) {
      const widthVal = evalStaticInt(arg1);
      if (widthVal !== undefined && widthVal > 0 && widthVal <= 64) {
        const signed = fn === "to_signed";
        const spec: VhdlBitWidthSpec = { bits: widthVal, signed };
        const valKb = evalVhdlKnownBits(arg0, kbEnv, intervals, metas, spec);
        if (!knownBitsFitsTarget(valKb, widthVal, signed)) {
          let valIv = evalExprInterval(arg0, intervals, metas);
          if (!valKb.isBottom()) {
            const kbIv = valKb.toNumericalInterval(signed);
            if (!kbIv.isBottom()) {
              const met = valIv.meet(kbIv);
              if (!met.isBottom()) valIv = met;
            }
          }
          const overflow = checkVhdlBitWidthOverflow(valIv, spec);
          if (overflow.mayOverflow) {
            const key = `trunc:${span.line}:${span.column}:${targetSignalName ?? fn}:${widthVal}`;
            if (!emittedKeys.has(key)) {
              emittedKeys.add(key);
              diags.push({
                code: "VHDL_BITWIDTH_TRUNCATION",
                severity: overflow.definiteOverflow ? "error" : "warning",
                message:
                  `Bit-width truncation in '${fn}(..., ${widthVal})'` +
                  (targetSignalName ? ` assigning '${targetSignalName}'` : "") +
                  `: value interval [${valIv.low}, ${valIv.high}] exceeds ${widthVal}-bit ${signed ? "signed" : "unsigned"} range [${overflow.minAllowed}, ${overflow.maxAllowed}].`,
                architectureName: archName,
                entityName,
                signalName: targetSignalName,
                line: span.line,
                column: span.column,
                startOffset: span.startOffset,
                endOffset: span.endOffset,
              });
            }
          }
        }
      }
    }
    for (const arg of expr.args) {
      checkCallBitWidthTruncation(
        arg,
        intervals,
        kbEnv,
        metas,
        archName,
        entityName,
        span,
        diags,
        emittedKeys,
        targetSignalName,
      );
    }
  } else if (expr.kind === "binary") {
    checkCallBitWidthTruncation(
      expr.left,
      intervals,
      kbEnv,
      metas,
      archName,
      entityName,
      span,
      diags,
      emittedKeys,
      targetSignalName,
    );
    checkCallBitWidthTruncation(
      expr.right,
      intervals,
      kbEnv,
      metas,
      archName,
      entityName,
      span,
      diags,
      emittedKeys,
      targetSignalName,
    );
  } else if (expr.kind === "unary") {
    checkCallBitWidthTruncation(
      expr.operand,
      intervals,
      kbEnv,
      metas,
      archName,
      entityName,
      span,
      diags,
      emittedKeys,
      targetSignalName,
    );
  }
}

function checkAssignmentBitWidth(
  targetName: string,
  rhs: VhdlExpr,
  intervals: Map<string, NumericalInterval>,
  kbEnv: KnownBitsEnv,
  metas: Map<string, SignalMeta>,
  archName: string,
  entityName: string,
  span: VhdlSpan,
  diags: VhdlVerificationDiagnostic[],
  emittedKeys: Set<string>,
  cegarCheckedLines: Set<string>,
): NumericalInterval {
  const targetLower = targetName.toLowerCase();
  if (cegarCheckedLines.has(`${span.line}:${targetLower}`)) {
    return evalExprInterval(rhs, intervals, metas, metas.get(targetLower)?.bitSpec);
  }

  const meta = metas.get(targetLower);
  const spec = meta?.bitSpec;
  let rhsIv = evalExprInterval(rhs, intervals, metas, spec);
  const rhsKb = evalVhdlKnownBits(rhs, kbEnv, intervals, metas, spec);

  // Check explicit conversion calls (to_unsigned, to_signed, resize)
  checkCallBitWidthTruncation(rhs, intervals, kbEnv, metas, archName, entityName, span, diags, emittedKeys, targetName);

  // KnownBits exact proof: if all bits >= target width are provably 0, suppress false-positive truncation
  if (spec && knownBitsFitsTarget(rhsKb, spec.bits, spec.signed)) {
    const kbIv = rhsKb.toNumericalInterval(spec.signed);
    if (!kbIv.isBottom()) {
      const met = rhsIv.meet(kbIv);
      return met.isBottom() ? kbIv : met;
    }
    return rhsIv;
  }

  if (spec && !rhsKb.isBottom()) {
    const kbIv = rhsKb.toNumericalInterval(spec.signed);
    if (!kbIv.isBottom() && !rhsIv.isBottom()) {
      const met = rhsIv.meet(kbIv);
      if (!met.isBottom()) rhsIv = met;
    } else if (rhsIv.isTop() && !kbIv.isBottom()) {
      rhsIv = kbIv;
    }
  }

  // Check target vector bit-width overflow using @modelscript/runtime checkIntegerOverflow
  if (
    meta &&
    meta.isVectorType &&
    spec &&
    !rhsIv.isBottom() &&
    Number.isFinite(rhsIv.low) &&
    Number.isFinite(rhsIv.high)
  ) {
    const overflow = checkVhdlBitWidthOverflow(rhsIv, spec);
    if (overflow.mayOverflow) {
      const key = `trunc:${span.line}:${span.column}:${targetLower}:${spec.bits}`;
      if (!emittedKeys.has(key)) {
        emittedKeys.add(key);
        diags.push({
          code: "VHDL_BITWIDTH_TRUNCATION",
          severity: overflow.definiteOverflow ? "error" : "warning",
          message:
            `Bit-width truncation on assignment to '${meta.name}' (${meta.typeRef.name}, ${spec.bits}-bit ${spec.signed ? "signed" : "unsigned"}): ` +
            `RHS interval [${rhsIv.low}, ${rhsIv.high}] exceeds allowed range [${overflow.minAllowed}, ${overflow.maxAllowed}].`,
          architectureName: archName,
          entityName,
          signalName: meta.name,
          line: span.line,
          column: span.column,
          startOffset: span.startOffset,
          endOffset: span.endOffset,
        });
      }
      return overflow.clamped;
    }
  }
  return rhsIv;
}

// =============================================================================
// Core Architecture Verifier
// =============================================================================

function verifySingleArchitecture(
  arch: VhdlArchitecture,
  entity: VhdlEntity | undefined,
  options: VhdlVerificationOptions | undefined,
  diags: VhdlVerificationDiagnostic[],
  globalIntervals: Map<string, NumericalInterval>,
  globalLogic: Map<string, Set<VhdlLogicVal>>,
  globalKnownBits: Map<string, KnownBitsValue>,
  globalCegarOutcomes: CegarRefinementOutcome[],
): void {
  const metas = new Map<string, SignalMeta>();
  const logicEnv = new Map<string, StdLogicLattice>();
  const intervalEnv = new Map<string, NumericalInterval>();
  const kbDomain = new KnownBitsDomain(64);
  let kbEnv = kbDomain.top();
  const emittedKeys = new Set<string>();

  const drivenSignals = collectDrivenSignals(arch);

  const seedKnownBitsFromInterval = (
    lower: string,
    spec: VhdlBitWidthSpec | undefined,
    iv: NumericalInterval,
  ): void => {
    const w = Math.max(1, Math.min(64, spec?.bits ?? 32));
    let kb = KnownBitsValue.top(w);
    if (!iv.isTop() && !iv.isBottom() && Number.isFinite(iv.low) && Number.isFinite(iv.high)) {
      const narrowed = kb.meetWithInterval(iv, spec?.signed ?? false);
      if (!narrowed.isBottom()) kb = narrowed;
    }
    kbEnv = kbEnv.set(lower, kb);
  };

  // 1. Register entity ports
  if (entity) {
    for (const port of entity.ports) {
      const lower = port.name.toLowerCase();
      const bitSpec = resolveBitWidthSpec(port.type);
      const kind: SignalMeta["kind"] =
        port.direction === "in"
          ? "port_in"
          : port.direction === "out"
            ? "port_out"
            : port.direction === "inout"
              ? "port_inout"
              : "port_buffer";

      metas.set(lower, {
        name: port.name,
        lowerName: lower,
        kind,
        typeRef: port.type,
        bitSpec,
        isVectorType: isFixedVectorType(port.type.name),
        defaultValue: port.defaultValue,
        span: port.span,
      });

      const overrideLogic = options?.inputLogic?.[port.name] ?? options?.inputLogic?.[lower];
      if (overrideLogic) {
        logicEnv.set(lower, new StdLogicLattice(overrideLogic));
      } else if (port.direction === "in" || port.direction === "inout") {
        logicEnv.set(lower, StdLogicLattice.BINARY);
      } else if (port.defaultValue) {
        logicEnv.set(lower, evalExprLogic(port.defaultValue, logicEnv));
      } else if (drivenSignals.has(lower)) {
        logicEnv.set(lower, StdLogicLattice.BOTTOM);
      } else {
        logicEnv.set(lower, StdLogicLattice.U);
      }

      const overrideIv = options?.inputIntervals?.[port.name] ?? options?.inputIntervals?.[lower];
      let initIv: NumericalInterval;
      if (overrideIv) {
        initIv = new NumericalInterval(overrideIv.low, overrideIv.high);
      } else if (port.direction === "in" || port.direction === "inout") {
        const scalarBounds = resolveVhdlScalarBounds(port.type);
        initIv = scalarBounds
          ? new NumericalInterval(scalarBounds.min, scalarBounds.max)
          : defaultIntervalForSpec(bitSpec, port.type.name);
      } else if (port.defaultValue) {
        initIv = evalExprInterval(port.defaultValue, intervalEnv, metas, bitSpec);
      } else {
        initIv = NumericalInterval.BOTTOM;
      }
      intervalEnv.set(lower, initIv);
      seedKnownBitsFromInterval(lower, bitSpec, initIv);
    }
  }

  // 2. Register architecture constants
  for (const c of arch.constants) {
    const lower = c.name.toLowerCase();
    const bitSpec = resolveBitWidthSpec(c.type);
    metas.set(lower, {
      name: c.name,
      lowerName: lower,
      kind: "constant",
      typeRef: c.type,
      bitSpec,
      isVectorType: isFixedVectorType(c.type.name),
      defaultValue: c.value,
      span: c.span,
    });
    logicEnv.set(lower, evalExprLogic(c.value, logicEnv));
    const initIv = evalExprInterval(c.value, intervalEnv, metas, bitSpec);
    intervalEnv.set(lower, initIv);
    const kb = evalVhdlKnownBits(c.value, kbEnv, intervalEnv, metas, bitSpec);
    kbEnv = kbEnv.set(lower, kb);
  }

  // 3. Register architecture signals
  for (const sig of arch.signals) {
    const lower = sig.name.toLowerCase();
    const bitSpec = resolveBitWidthSpec(sig.type);
    metas.set(lower, {
      name: sig.name,
      lowerName: lower,
      kind: "signal",
      typeRef: sig.type,
      bitSpec,
      isVectorType: isFixedVectorType(sig.type.name),
      defaultValue: sig.defaultValue,
      span: sig.span,
    });

    const overrideLogic = options?.inputLogic?.[sig.name] ?? options?.inputLogic?.[lower];
    if (overrideLogic) {
      logicEnv.set(lower, new StdLogicLattice(overrideLogic));
    } else if (sig.defaultValue) {
      logicEnv.set(lower, evalExprLogic(sig.defaultValue, logicEnv));
    } else if (drivenSignals.has(lower)) {
      logicEnv.set(lower, StdLogicLattice.BOTTOM);
    } else {
      // Uninitialized & undriven internal signal starts at IEEE 1164 'U'
      logicEnv.set(lower, StdLogicLattice.U);
    }

    const overrideIv = options?.inputIntervals?.[sig.name] ?? options?.inputIntervals?.[lower];
    let initIv: NumericalInterval;
    if (overrideIv) {
      initIv = new NumericalInterval(overrideIv.low, overrideIv.high);
    } else if (sig.defaultValue) {
      initIv = evalExprInterval(sig.defaultValue, intervalEnv, metas, bitSpec);
    } else if (drivenSignals.has(lower)) {
      initIv = NumericalInterval.BOTTOM;
    } else {
      const scalarBounds = resolveVhdlScalarBounds(sig.type);
      initIv = scalarBounds
        ? new NumericalInterval(scalarBounds.min, scalarBounds.max)
        : defaultIntervalForSpec(bitSpec, sig.type.name);
    }
    intervalEnv.set(lower, initIv);
    if (sig.defaultValue) {
      kbEnv = kbEnv.set(lower, evalVhdlKnownBits(sig.defaultValue, kbEnv, intervalEnv, metas, bitSpec));
    } else {
      seedKnownBitsFromInterval(lower, bitSpec, initIv);
    }
  }

  // 4. Register process-local variables & constants
  for (const stmt of arch.statements) {
    if (stmt.kind === "process") {
      for (const c of stmt.constants) {
        const lower = c.name.toLowerCase();
        const bitSpec = resolveBitWidthSpec(c.type);
        metas.set(lower, {
          name: c.name,
          lowerName: lower,
          kind: "constant",
          typeRef: c.type,
          bitSpec,
          isVectorType: isFixedVectorType(c.type.name),
          defaultValue: c.value,
          span: c.span,
        });
        logicEnv.set(lower, evalExprLogic(c.value, logicEnv));
        const initIv = evalExprInterval(c.value, intervalEnv, metas, bitSpec);
        intervalEnv.set(lower, initIv);
        kbEnv = kbEnv.set(lower, evalVhdlKnownBits(c.value, kbEnv, intervalEnv, metas, bitSpec));
      }
      for (const v of stmt.variables) {
        const lower = v.name.toLowerCase();
        const bitSpec = resolveBitWidthSpec(v.type);
        metas.set(lower, {
          name: v.name,
          lowerName: lower,
          kind: "variable",
          typeRef: v.type,
          bitSpec,
          isVectorType: isFixedVectorType(v.type.name),
          defaultValue: v.defaultValue,
          span: v.span,
        });
        if (v.defaultValue) {
          logicEnv.set(lower, evalExprLogic(v.defaultValue, logicEnv));
          const initIv = evalExprInterval(v.defaultValue, intervalEnv, metas, bitSpec);
          intervalEnv.set(lower, initIv);
          kbEnv = kbEnv.set(lower, evalVhdlKnownBits(v.defaultValue, kbEnv, intervalEnv, metas, bitSpec));
        } else {
          logicEnv.set(lower, StdLogicLattice.U);
          const scalarBounds = resolveVhdlScalarBounds(v.type);
          const initIv = scalarBounds
            ? new NumericalInterval(scalarBounds.min, scalarBounds.max)
            : defaultIntervalForSpec(bitSpec, v.type.name);
          intervalEnv.set(lower, initIv);
          seedKnownBitsFromInterval(lower, bitSpec, initIv);
        }
      }
    }
  }

  // 5. Latch inference check on combinational processes
  for (const stmt of arch.statements) {
    if (stmt.kind !== "process") continue;
    if (isClockedProcess(stmt.body)) continue;

    const mayAssigned = new Map<string, VhdlSpan>();
    collectMayAssigned(stmt.body, mayAssigned);
    const mustAssigned = computeMustAssigned(stmt.body);

    for (const [targetLower, assignSpan] of mayAssigned.entries()) {
      if (!mustAssigned.has(targetLower)) {
        const meta = metas.get(targetLower);
        const displayName = meta?.name ?? targetLower;
        const cause = findLatchCauseSpan(stmt.body, targetLower);
        const span = cause?.span ?? assignSpan;
        const reason = cause?.reason ?? "signal not assigned on all combinational paths";
        const key = `latch:${span.line}:${span.column}:${targetLower}`;
        if (!emittedKeys.has(key)) {
          emittedKeys.add(key);
          diags.push({
            code: "VHDL_INFERRED_LATCH",
            severity: "warning",
            message: `Unintended latch inferred for '${displayName}' in combinational process: ${reason}.`,
            architectureName: arch.name,
            entityName: arch.entityName,
            signalName: displayName,
            line: span.line,
            column: span.column,
            startOffset: span.startOffset,
            endOffset: span.endOffset,
          });
        }
      }
    }
  }

  // 5b. Level 2 Counter/FSM CHC CEGAR verification (`runCegarRefinement`)
  const cegarResult = verifyVhdlCountersCegar(arch, metas, intervalEnv, diags, emittedKeys);
  for (const o of cegarResult.outcomes) {
    globalCegarOutcomes.push(o);
  }

  // 5c. Hardware Bus / FIFO / Reset Typestate Protocol checking (`HDL_BUS_PROTOCOL`)
  verifyVhdlBusProtocols(arch, metas, drivenSignals, diags, emittedKeys);

  // 6. Fixpoint propagation of IEEE 1164 std_logic, KnownBits & numerical intervals across concurrent statements
  const seenAssignedKb = new Set<string>();
  const updateSignal = (
    targetLower: string,
    newLogic: StdLogicLattice,
    newIv: NumericalInterval,
    newKb: KnownBitsValue,
  ): boolean => {
    let changed = false;
    const prevLogic = logicEnv.get(targetLower) ?? StdLogicLattice.BOTTOM;
    const joinedLogic = prevLogic.join(newLogic);
    if (!joinedLogic.equals(prevLogic)) {
      logicEnv.set(targetLower, joinedLogic);
      changed = true;
    }
    const prevIv = intervalEnv.get(targetLower) ?? NumericalInterval.BOTTOM;
    const joinedIv = prevIv.join(newIv);
    if (!joinedIv.equals(prevIv)) {
      intervalEnv.set(targetLower, joinedIv);
      changed = true;
    }
    const targetMeta = metas.get(targetLower);
    const targetW = Math.max(1, Math.min(64, targetMeta?.bitSpec?.bits ?? 32));
    const alignedNewKb = newKb.zeroExtend(targetW);
    if (!seenAssignedKb.has(targetLower) && !targetMeta?.defaultValue) {
      seenAssignedKb.add(targetLower);
      kbEnv = kbEnv.set(targetLower, alignedNewKb);
      changed = true;
    } else {
      const prevKb = kbEnv.get(targetLower).zeroExtend(targetW);
      const joinedKb = prevKb.join(alignedNewKb);
      if (!joinedKb.equals(prevKb)) {
        kbEnv = kbEnv.set(targetLower, joinedKb);
        changed = true;
      }
    }
    return changed;
  };

  const propagateSeqStmts = (stmts: VhdlSeqStmt[]): boolean => {
    let changed = false;
    for (const s of stmts) {
      switch (s.kind) {
        case "signalAssign":
        case "varAssign": {
          const targetLower = s.target.name.toLowerCase();
          const targetMeta = metas.get(targetLower);
          const rhsLogic = evalExprLogic(s.value, logicEnv);
          const rhsIv = evalExprInterval(s.value, intervalEnv, metas, targetMeta?.bitSpec);
          const rhsKb = evalVhdlKnownBits(s.value, kbEnv, intervalEnv, metas, targetMeta?.bitSpec);
          if (updateSignal(targetLower, rhsLogic, rhsIv, rhsKb)) {
            changed = true;
          }
          break;
        }
        case "if":
          if (propagateSeqStmts(s.thenBranch)) changed = true;
          for (const ei of s.elsifs) {
            if (propagateSeqStmts(ei.body)) changed = true;
          }
          if (s.elseBranch && propagateSeqStmts(s.elseBranch)) changed = true;
          break;
        case "case":
          for (const alt of s.alternatives) {
            if (propagateSeqStmts(alt.body)) changed = true;
          }
          break;
        case "forLoop":
          if (propagateSeqStmts(s.body)) changed = true;
          break;
        default:
          break;
      }
    }
    return changed;
  };

  const MAX_FIXPOINT_ITERS = 16;
  for (let iter = 0; iter < MAX_FIXPOINT_ITERS; iter++) {
    let changed = false;
    for (const stmt of arch.statements) {
      if (stmt.kind === "condSignalAssign") {
        const targetLower = stmt.target.name.toLowerCase();
        const targetMeta = metas.get(targetLower);
        for (const branch of stmt.branches) {
          const rhsLogic = evalExprLogic(branch.value, logicEnv);
          const rhsIv = evalExprInterval(branch.value, intervalEnv, metas, targetMeta?.bitSpec);
          const rhsKb = evalVhdlKnownBits(branch.value, kbEnv, intervalEnv, metas, targetMeta?.bitSpec);
          if (updateSignal(targetLower, rhsLogic, rhsIv, rhsKb)) changed = true;
        }
      } else if (stmt.kind === "selectedSignalAssign") {
        const targetLower = stmt.target.name.toLowerCase();
        const targetMeta = metas.get(targetLower);
        for (const alt of stmt.alternatives) {
          const rhsLogic = evalExprLogic(alt.value, logicEnv);
          const rhsIv = evalExprInterval(alt.value, intervalEnv, metas, targetMeta?.bitSpec);
          const rhsKb = evalVhdlKnownBits(alt.value, kbEnv, intervalEnv, metas, targetMeta?.bitSpec);
          if (updateSignal(targetLower, rhsLogic, rhsIv, rhsKb)) changed = true;
        }
      } else if (stmt.kind === "process") {
        if (propagateSeqStmts(stmt.body)) changed = true;
      }
    }
    if (!changed) break;
  }

  // Any driven signal that remained BOTTOM (e.g. cyclic self-reference without init) becomes 'U'
  for (const [lower, val] of logicEnv.entries()) {
    if (val.isBottom()) {
      logicEnv.set(lower, StdLogicLattice.U);
    }
  }

  // 7. Emit VHDL_UNINIT_OR_X_PROPAGATION & VHDL_BITWIDTH_TRUNCATION diagnostics
  const emitConditionUninit = (cond: VhdlExpr, kindLabel: string, span: VhdlSpan): void => {
    const condLogic = evalExprLogic(cond, logicEnv);
    if (condLogic.containsUninitOrUnknown()) {
      const states = condLogic
        .offendingStates()
        .map((s) => `'${s}'`)
        .join("/");
      const key = `uninit-cond:${span.line}:${span.column}:${kindLabel}`;
      if (!emittedKeys.has(key)) {
        emittedKeys.add(key);
        diags.push({
          code: "VHDL_UNINIT_OR_X_PROPAGATION",
          severity: "error",
          message: `IEEE 1164 ${states} state propagates into '${kindLabel}' condition (abstract state ${condLogic.format()}).`,
          architectureName: arch.name,
          entityName: arch.entityName,
          line: span.line,
          column: span.column,
          startOffset: span.startOffset,
          endOffset: span.endOffset,
        });
      }
    }
  };

  const checkSeqDiagnostics = (stmts: VhdlSeqStmt[]): void => {
    for (const s of stmts) {
      switch (s.kind) {
        case "signalAssign":
        case "varAssign":
          checkAssignmentBitWidth(
            s.target.name,
            s.value,
            intervalEnv,
            kbEnv,
            metas,
            arch.name,
            arch.entityName,
            s.span,
            diags,
            emittedKeys,
            cegarResult.checkedLines,
          );
          break;
        case "if":
          if (!exprIsClockEdge(s.condition)) {
            emitConditionUninit(s.condition, "if", s.span);
          }
          checkSeqDiagnostics(s.thenBranch);
          for (const ei of s.elsifs) {
            if (!exprIsClockEdge(ei.condition)) {
              emitConditionUninit(ei.condition, "elsif", s.span);
            }
            checkSeqDiagnostics(ei.body);
          }
          if (s.elseBranch) checkSeqDiagnostics(s.elseBranch);
          break;
        case "case":
          emitConditionUninit(s.expr, "case", s.span);
          for (const alt of s.alternatives) {
            checkSeqDiagnostics(alt.body);
          }
          break;
        case "forLoop":
          checkSeqDiagnostics(s.body);
          break;
        default:
          break;
      }
    }
  };

  for (const stmt of arch.statements) {
    if (stmt.kind === "condSignalAssign") {
      for (const branch of stmt.branches) {
        if (branch.condition) {
          emitConditionUninit(branch.condition, "when", stmt.span);
        }
        checkAssignmentBitWidth(
          stmt.target.name,
          branch.value,
          intervalEnv,
          kbEnv,
          metas,
          arch.name,
          arch.entityName,
          stmt.span,
          diags,
          emittedKeys,
          cegarResult.checkedLines,
        );
      }
    } else if (stmt.kind === "selectedSignalAssign") {
      emitConditionUninit(stmt.selector, "with-select", stmt.span);
      for (const alt of stmt.alternatives) {
        checkAssignmentBitWidth(
          stmt.target.name,
          alt.value,
          intervalEnv,
          kbEnv,
          metas,
          arch.name,
          arch.entityName,
          stmt.span,
          diags,
          emittedKeys,
          cegarResult.checkedLines,
        );
      }
    } else if (stmt.kind === "process") {
      checkSeqDiagnostics(stmt.body);
    }
  }

  // Check output ports for propagated 'U' / 'X' / 'Z'
  for (const meta of metas.values()) {
    if (meta.kind === "port_out" || meta.kind === "port_buffer") {
      const portLogic = logicEnv.get(meta.lowerName) ?? StdLogicLattice.U;
      if (portLogic.containsUninitOrUnknown()) {
        const states = portLogic
          .offendingStates()
          .map((s) => `'${s}'`)
          .join("/");
        const key = `uninit-out:${meta.lowerName}`;
        if (!emittedKeys.has(key)) {
          emittedKeys.add(key);
          diags.push({
            code: "VHDL_UNINIT_OR_X_PROPAGATION",
            severity: "error",
            message: `IEEE 1164 ${states} state drives output port '${meta.name}' (abstract state ${portLogic.format()}).`,
            architectureName: arch.name,
            entityName: arch.entityName,
            signalName: meta.name,
            line: meta.span.line,
            column: meta.span.column,
            startOffset: meta.span.startOffset,
            endOffset: meta.span.endOffset,
          });
        }
      }
    }
  }

  // Export final maps
  for (const [k, v] of intervalEnv.entries()) {
    globalIntervals.set(k, v);
  }
  for (const [k, v] of logicEnv.entries()) {
    globalLogic.set(k, new Set(v.values));
  }
  for (const lower of metas.keys()) {
    globalKnownBits.set(lower, kbEnv.get(lower));
  }
}

// =============================================================================
// Public Entry Point
// =============================================================================

/**
 * Verifies all VHDL architectures in `source` using IEEE 1164 `std_logic` abstract
 * propagation, combinational latch-inference analysis, KnownBits width proofs,
 * Typestate bus/reset protocol checks, and Level 2 Counter/FSM CHC CEGAR.
 */
export function verifyVhdlArchitecture(source: string, options?: VhdlVerificationOptions): VhdlVerificationResult {
  const ast = parseVhdl(source);
  const entityMap = new Map<string, VhdlEntity>();
  for (const ent of ast.entities) {
    entityMap.set(ent.name.toLowerCase(), ent);
  }

  const diagnostics: VhdlVerificationDiagnostic[] = [];
  const architectureNames: string[] = [];
  const signalIntervals = new Map<string, NumericalInterval>();
  const signalLogic = new Map<string, Set<VhdlLogicVal>>();
  const knownBits = new Map<string, KnownBitsValue>();
  const cegarOutcomes: CegarRefinementOutcome[] = [];

  for (const arch of ast.architectures) {
    architectureNames.push(arch.name);
    const entity = entityMap.get(arch.entityName.toLowerCase());
    verifySingleArchitecture(
      arch,
      entity,
      options,
      diagnostics,
      signalIntervals,
      signalLogic,
      knownBits,
      cegarOutcomes,
    );
  }

  return {
    verified: diagnostics.length === 0,
    architectureNames,
    diagnostics,
    signalIntervals,
    signalLogic,
    knownBits,
    cegarOutcomes,
  };
}

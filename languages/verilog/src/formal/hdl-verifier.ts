// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Formal Abstract Interpretation Verifier for IEEE 1364 Verilog / SystemVerilog RTL.
 *
 * Combines:
 *   1. 4-Value Logic Lattice (`"0" | "1" | "X" | "Z"`) abstract propagation detecting
 *      `X`/`Z` propagation into module outputs or control-flow branch conditions
 *      (`HDL_X_PROPAGATION`).
 *   2. Definite-assignment path analysis over combinational `always_comb` / `always @(*)`
 *      blocks to detect unintended latch inference when an assigned signal is omitted on
 *      an `else` branch or in a `case` statement lacking a `default` arm (`HDL_INFERRED_LATCH`).
 *   3. CFG-based interval abstract interpretation (`GenericCFG` + `FixpointSolver` +
 *      `NumericalInterval` + `checkIntegerOverflow` + `checkShiftUB`) for bit-width
 *      truncation (`HDL_BITWIDTH_TRUNCATION`) and shift undefined behavior (`HDL_SHIFT_UB`).
 */

import {
  CFGEdgeKind,
  FixpointSolver,
  GenericCFG,
  KnownBitsDomain,
  KnownBitsEnv,
  KnownBitsValue,
  ReducedProductDomain,
  ReducedProductState,
  runCegarRefinement,
  TypestateDomain,
  TypestateState,
  type CegarRefinementOutcome,
  type CfgAlarmSpec,
  type CFGEdge,
  type CFGInstruction,
  type RTECheckResult,
  type TypestateProtocol,
} from "@modelscript/formal";
import {
  checkIntegerOverflow,
  checkShiftUB,
  IntervalEnvironment,
  NumericalInterval,
  type ExprNode,
  type IntegerBitWidthSpec,
  type NonlinearConstraint,
} from "@modelscript/runtime";
import { parseVerilog } from "../parser/index.js";
import type {
  BitRange,
  LogicVal,
  SourceSpan,
  VerilogAlwaysItem,
  VerilogDesign,
  VerilogExpr,
  VerilogModule,
  VerilogStmt,
} from "../types.js";

// =============================================================================
// Public Types
// =============================================================================

export type HdlVerificationCode =
  | "HDL_X_PROPAGATION"
  | "HDL_INFERRED_LATCH"
  | "HDL_BITWIDTH_TRUNCATION"
  | "HDL_SHIFT_UB"
  | "HDL_PROTOCOL_VIOLATION"
  | "HDL_COUNTER_OVERFLOW";

export interface HdlVerificationDiagnostic {
  code: HdlVerificationCode;
  severity: "error" | "warning";
  message: string;
  moduleName: string;
  signalName?: string | undefined;
  line: number;
  column: number;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  counterexample?: Record<string, number> | undefined;
}

export interface HdlVerificationOptions {
  /** Override initial 4-value logic states for module inputs/signals. */
  inputLogic?: Record<string, LogicVal[]> | undefined;
  /** Override initial numerical intervals for module inputs/signals. */
  inputIntervals?: Record<string, { low: number; high: number }> | undefined;
  /** Optional pre-parsed Verilog design to avoid redundant parsing. */
  design?: VerilogDesign | undefined;
  /** Wall-clock verification time budget in milliseconds (default: 350ms). */
  timeBudgetMs?: number | undefined;
  /** Maximum procedural statements per always/initial block for full CFG/4-val fixpoint (default: 150). */
  maxAlwaysStatements?: number | undefined;
  /** Maximum CFG blocks per procedural block before skipping fixpoint solving (default: 120). */
  maxAlwaysCfgBlocks?: number | undefined;
}

export interface HdlVerificationResult {
  /** `true` iff zero verification diagnostics were emitted. */
  verified: boolean;
  /** Names of all verified Verilog modules. */
  moduleNames: string[];
  /** Formal verification diagnostics emitted across all modules. */
  diagnostics: HdlVerificationDiagnostic[];
  /** Final numerical intervals inferred for signals. */
  signalIntervals: Map<string, NumericalInterval>;
  /** Final 4-value logic lattice states inferred for signals. */
  signalLogic: Map<string, Set<LogicVal>>;
  /** Final KnownBits abstract values inferred for signals. */
  knownBits?: Map<string, KnownBitsValue> | undefined;
  /** Level 2 CHC CEGAR refinement outcomes for bounded clocked counters. */
  cegarOutcomes?: CegarRefinementOutcome[] | undefined;
  /** Summary of constructed CFG blocks/edges across procedural blocks. */
  cfgSummary: {
    blockCount: number;
    edgeCount: number;
  };
}

// =============================================================================
// 4-Value Logic Powerset Lattice over {"0", "1", "X", "Z"}
// =============================================================================

export class FourValLattice {
  public readonly values: ReadonlySet<LogicVal>;

  constructor(values: Iterable<LogicVal>) {
    this.values = new Set(values);
  }

  public static readonly BOTTOM = new FourValLattice([]);
  public static readonly ZERO = new FourValLattice(["0"]);
  public static readonly ONE = new FourValLattice(["1"]);
  public static readonly X = new FourValLattice(["X"]);
  public static readonly Z = new FourValLattice(["Z"]);
  public static readonly BINARY = new FourValLattice(["0", "1"]);
  public static readonly TOP = new FourValLattice(["0", "1", "X", "Z"]);

  public isBottom(): boolean {
    return this.values.size === 0;
  }

  public containsX(): boolean {
    return this.values.has("X");
  }

  public containsZ(): boolean {
    return this.values.has("Z");
  }

  public containsXZ(): boolean {
    return this.values.has("X") || this.values.has("Z");
  }

  public isDefinitelyZero(): boolean {
    return this.values.size === 1 && this.values.has("0");
  }

  public isDefinitelyOne(): boolean {
    return this.values.size === 1 && this.values.has("1");
  }

  public equals(other: FourValLattice): boolean {
    if (this.values.size !== other.values.size) return false;
    for (const v of this.values) {
      if (!other.values.has(v)) return false;
    }
    return true;
  }

  public join(other: FourValLattice): FourValLattice {
    const out = new Set<LogicVal>(this.values);
    for (const v of other.values) out.add(v);
    return new FourValLattice(out);
  }

  public toString(): string {
    if (this.values.size === 0) return "⊥";
    return `{${Array.from(this.values).sort().join(",")}}`;
  }

  /** IEEE 1364 4-value bitwise/logical NOT (~ / !) */
  public static not(a: FourValLattice): FourValLattice {
    const out = new Set<LogicVal>();
    for (const v of a.values) {
      if (v === "0") out.add("1");
      else if (v === "1") out.add("0");
      else out.add("X");
    }
    return new FourValLattice(out);
  }

  /** IEEE 1364 4-value AND (& / &&): 0 dominates X/Z */
  public static and(a: FourValLattice, b: FourValLattice): FourValLattice {
    const out = new Set<LogicVal>();
    for (const va of a.values) {
      for (const vb of b.values) {
        if (va === "0" || vb === "0") out.add("0");
        else if (va === "1" && vb === "1") out.add("1");
        else out.add("X");
      }
    }
    return new FourValLattice(out);
  }

  /** IEEE 1364 4-value OR (| / ||): 1 dominates X/Z */
  public static or(a: FourValLattice, b: FourValLattice): FourValLattice {
    const out = new Set<LogicVal>();
    for (const va of a.values) {
      for (const vb of b.values) {
        if (va === "1" || vb === "1") out.add("1");
        else if (va === "0" && vb === "0") out.add("0");
        else out.add("X");
      }
    }
    return new FourValLattice(out);
  }

  /** IEEE 1364 4-value XOR (^): any X/Z produces X */
  public static xor(a: FourValLattice, b: FourValLattice): FourValLattice {
    const out = new Set<LogicVal>();
    for (const va of a.values) {
      for (const vb of b.values) {
        if (va === "X" || va === "Z" || vb === "X" || vb === "Z") {
          out.add("X");
        } else {
          out.add(va === vb ? "0" : "1");
        }
      }
    }
    return new FourValLattice(out);
  }

  /** Parse a Verilog numeric literal's digits/raw text into a 4-value lattice element. */
  public static fromLiteral(digits: string, raw: string, numericValue?: number): FourValLattice {
    const clean = digits.replace(/_/g, "").toLowerCase();
    const out = new Set<LogicVal>();
    let hasX = false;
    let hasZ = false;
    for (const ch of clean) {
      if (ch === "x") hasX = true;
      else if (ch === "z" || ch === "?") hasZ = true;
    }
    if (hasX) out.add("X");
    if (hasZ) out.add("Z");
    if (!hasX && !hasZ) {
      if (numericValue !== undefined && Number.isFinite(numericValue)) {
        if (numericValue === 0) out.add("0");
        else if (numericValue === 1) out.add("1");
        else {
          out.add("0");
          out.add("1");
        }
      } else if (raw === "0" || /^0+$/.test(clean)) {
        out.add("0");
      } else if (raw === "1" || /^0*1$/.test(clean)) {
        out.add("1");
      } else {
        out.add("0");
        out.add("1");
      }
    }
    return new FourValLattice(out);
  }
}

// =============================================================================
// Signal Metadata Helpers
// =============================================================================

interface SignalInfo {
  name: string;
  width: number;
  signed: boolean;
  isOutput: boolean;
  isInput: boolean;
  isReg: boolean;
  isWire: boolean;
  isParam: boolean;
  hasInitialValue: boolean;
}

function rangeWidth(range: BitRange | undefined): number {
  if (!range) return 1;
  return Math.abs(range.msb - range.lsb) + 1;
}

function bitWidthSpec(width: number, signed: boolean): IntegerBitWidthSpec {
  const clampedBits = width >= 64 ? 64 : Math.max(1, width);
  return {
    bits: clampedBits as IntegerBitWidthSpec["bits"],
    signed,
  };
}

function signalDomainInterval(width: number, signed: boolean): NumericalInterval {
  if (width >= 53) {
    return signed
      ? new NumericalInterval(-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
      : new NumericalInterval(0, Number.MAX_SAFE_INTEGER);
  }
  if (signed) {
    const half = 2 ** (width - 1);
    return new NumericalInterval(-half, half - 1);
  }
  return new NumericalInterval(0, 2 ** width - 1);
}

function extractTargetName(expr: VerilogExpr): string | undefined {
  if (expr.kind === "identifier") return expr.name;
  if (expr.kind === "index" || expr.kind === "slice") return extractTargetName(expr.target);
  return undefined;
}

function collectAssignedTargets(stmt: VerilogStmt, out: Map<string, SourceSpan>): void {
  switch (stmt.kind) {
    case "blocking_assign":
    case "nonblocking_assign": {
      const name = extractTargetName(stmt.lhs);
      if (name && !out.has(name)) {
        out.set(name, stmt.span);
      }
      break;
    }
    case "block":
      for (const s of stmt.statements) collectAssignedTargets(s, out);
      break;
    case "if":
      collectAssignedTargets(stmt.consequent, out);
      if (stmt.alternate) collectAssignedTargets(stmt.alternate, out);
      break;
    case "case":
      for (const item of stmt.items) collectAssignedTargets(item.statement, out);
      break;
    case "for":
      collectAssignedTargets(stmt.body, out);
      break;
    case "empty":
      break;
  }
}

/**
 * Computes the set of signals that are *definitely assigned on every control-flow path*
 * through a combinational statement.
 */
function computeMustAssigned(stmt: VerilogStmt): Set<string> {
  switch (stmt.kind) {
    case "blocking_assign":
    case "nonblocking_assign": {
      const name = extractTargetName(stmt.lhs);
      return name ? new Set([name]) : new Set();
    }
    case "block": {
      const acc = new Set<string>();
      for (const s of stmt.statements) {
        for (const name of computeMustAssigned(s)) {
          acc.add(name);
        }
      }
      return acc;
    }
    case "if": {
      if (!stmt.alternate) {
        // Missing else branch: signals assigned only in consequent are not must-assigned.
        return new Set();
      }
      const thenSet = computeMustAssigned(stmt.consequent);
      const elseSet = computeMustAssigned(stmt.alternate);
      const inter = new Set<string>();
      for (const name of thenSet) {
        if (elseSet.has(name)) inter.add(name);
      }
      return inter;
    }
    case "case": {
      const hasDefault = stmt.items.some((item) => item.isDefault);
      if (!hasDefault || stmt.items.length === 0) {
        // Case without default arm does not guarantee coverage across all 4-state combinations.
        return new Set();
      }
      let inter: Set<string> | undefined;
      for (const item of stmt.items) {
        const armSet = computeMustAssigned(item.statement);
        if (inter === undefined) {
          inter = new Set(armSet);
        } else {
          for (const name of Array.from(inter)) {
            if (!armSet.has(name)) inter.delete(name);
          }
        }
      }
      return inter ?? new Set();
    }
    case "for":
    case "empty":
      return new Set();
  }
}

function isCombinationalAlways(item: VerilogAlwaysItem, source: string): boolean {
  // Exclude SystemVerilog `always_latch` (intentional latch)
  const headerSlice = source.slice(item.span.startOffset, Math.min(source.length, item.span.startOffset + 16));
  if (/^\s*always_latch\b/.test(headerSlice)) return false;

  if (item.sensitivity.length === 0) return false;
  for (const sens of item.sensitivity) {
    if (sens.kind === "posedge" || sens.kind === "negedge") return false;
  }
  return true;
}

// =============================================================================
// Expression Evaluators (NumericalInterval + 4-Value Logic)
// =============================================================================

function inferExprBitWidth(expr: VerilogExpr, signals: Map<string, SignalInfo>): { width: number; signed: boolean } {
  switch (expr.kind) {
    case "number":
      return { width: expr.width ?? 32, signed: expr.signed ?? false };
    case "identifier": {
      const info = signals.get(expr.name);
      return info ? { width: info.width, signed: info.signed } : { width: 32, signed: false };
    }
    case "index":
      return { width: 1, signed: false };
    case "slice": {
      const msb = expr.msb.kind === "number" ? expr.msb.numericValue : undefined;
      const lsb = expr.lsb.kind === "number" ? expr.lsb.numericValue : undefined;
      if (msb !== undefined && lsb !== undefined) {
        return { width: Math.abs(msb - lsb) + 1, signed: false };
      }
      return { width: 32, signed: false };
    }
    case "unary":
      return inferExprBitWidth(expr.operand, signals);
    case "binary": {
      const l = inferExprBitWidth(expr.left, signals);
      if (expr.op === "<<" || expr.op === ">>" || expr.op === "<<<" || expr.op === ">>>") {
        return l;
      }
      const r = inferExprBitWidth(expr.right, signals);
      return { width: Math.max(l.width, r.width), signed: l.signed && r.signed };
    }
    case "ternary": {
      const c = inferExprBitWidth(expr.consequent, signals);
      const a = inferExprBitWidth(expr.alternate, signals);
      return { width: Math.max(c.width, a.width), signed: c.signed && a.signed };
    }
    default:
      return { width: 32, signed: false };
  }
}

function evalExprInterval(
  expr: VerilogExpr,
  state: ReducedProductState,
  signals: Map<string, SignalInfo>,
  onShiftCheck?: (
    span: SourceSpan,
    lhsIv: NumericalInterval,
    rhsIv: NumericalInterval,
    width: number,
    isLeft: boolean,
    signed: boolean,
  ) => void,
): NumericalInterval {
  switch (expr.kind) {
    case "number": {
      if (expr.numericValue !== undefined && Number.isFinite(expr.numericValue)) {
        return NumericalInterval.const(expr.numericValue);
      }
      const width = expr.width ?? 32;
      return signalDomainInterval(width, expr.signed ?? false);
    }
    case "identifier": {
      const iv = state.intervals.get(expr.name);
      if (!iv.isTop()) return iv;
      const info = signals.get(expr.name);
      return info ? signalDomainInterval(info.width, info.signed) : NumericalInterval.TOP;
    }
    case "index":
      return new NumericalInterval(0, 1);
    case "slice": {
      const bw = inferExprBitWidth(expr, signals);
      return signalDomainInterval(bw.width, false);
    }
    case "unary": {
      const opIv = evalExprInterval(expr.operand, state, signals, onShiftCheck);
      if (expr.op === "-") return opIv.neg();
      if (expr.op === "+") return opIv;
      if (expr.op === "!") return new NumericalInterval(0, 1);
      if (expr.op === "~") {
        const bw = inferExprBitWidth(expr.operand, signals);
        if (opIv.low === opIv.high && Number.isFinite(opIv.low) && bw.width <= 31) {
          const mask = (1 << bw.width) - 1;
          return NumericalInterval.const(~opIv.low & mask);
        }
        return signalDomainInterval(bw.width, false);
      }
      return new NumericalInterval(0, 1);
    }
    case "binary": {
      const l = evalExprInterval(expr.left, state, signals, onShiftCheck);
      const r = evalExprInterval(expr.right, state, signals, onShiftCheck);
      switch (expr.op) {
        case "+":
          return l.add(r);
        case "-":
          return l.sub(r);
        case "*":
          return l.mul(r);
        case "/":
          return l.div(r).result;
        case "%": {
          if (r.high > 0 && Number.isFinite(r.high)) {
            return new NumericalInterval(0, Math.max(0, r.high - 1));
          }
          return NumericalInterval.TOP;
        }
        case "<<":
        case "<<<": {
          const bw = inferExprBitWidth(expr.left, signals);
          onShiftCheck?.(expr.span, l, r, bw.width, true, bw.signed);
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
        case ">>":
        case ">>>": {
          const bw = inferExprBitWidth(expr.left, signals);
          onShiftCheck?.(expr.span, l, r, bw.width, false, bw.signed);
          if (
            Number.isFinite(l.low) &&
            Number.isFinite(l.high) &&
            Number.isFinite(r.low) &&
            Number.isFinite(r.high) &&
            r.low >= 0 &&
            r.high < 31
          ) {
            const vals = [
              Math.floor(l.low / 2 ** r.low),
              Math.floor(l.low / 2 ** r.high),
              Math.floor(l.high / 2 ** r.low),
              Math.floor(l.high / 2 ** r.high),
            ];
            return new NumericalInterval(Math.min(...vals), Math.max(...vals));
          }
          return NumericalInterval.TOP;
        }
        case "&": {
          if (l.low === l.high && r.low === r.high && Number.isFinite(l.low) && Number.isFinite(r.low)) {
            return NumericalInterval.const((l.low & r.low) >>> 0);
          }
          const maxBound = Math.min(Math.max(0, l.high), Math.max(0, r.high));
          return new NumericalInterval(0, Number.isFinite(maxBound) ? maxBound : Infinity);
        }
        case "|": {
          if (l.low === l.high && r.low === r.high && Number.isFinite(l.low) && Number.isFinite(r.low)) {
            return NumericalInterval.const((l.low | r.low) >>> 0);
          }
          const bw = inferExprBitWidth(expr, signals);
          return signalDomainInterval(bw.width, false);
        }
        case "^":
        case "~^":
        case "^~": {
          if (l.low === l.high && r.low === r.high && Number.isFinite(l.low) && Number.isFinite(r.low)) {
            return NumericalInterval.const((l.low ^ r.low) >>> 0);
          }
          const bw = inferExprBitWidth(expr, signals);
          return signalDomainInterval(bw.width, false);
        }
        case "==":
        case "!=":
        case "===":
        case "!==":
        case "<":
        case "<=":
        case ">":
        case ">=":
        case "&&":
        case "||":
          return new NumericalInterval(0, 1);
      }
      return NumericalInterval.TOP;
    }
    case "ternary": {
      const c = evalExprInterval(expr.consequent, state, signals, onShiftCheck);
      const a = evalExprInterval(expr.alternate, state, signals, onShiftCheck);
      return c.join(a);
    }
    default:
      return NumericalInterval.TOP;
  }
}

function evalExprFourVal(
  expr: VerilogExpr,
  logicEnv: Map<string, FourValLattice>,
  onBranchXZ?: (span: SourceSpan, desc: string) => void,
): FourValLattice {
  switch (expr.kind) {
    case "number":
      return FourValLattice.fromLiteral(expr.digits, expr.raw, expr.numericValue);
    case "identifier":
      return logicEnv.get(expr.name) ?? FourValLattice.X;
    case "index":
    case "slice":
      return evalExprFourVal(expr.target, logicEnv, onBranchXZ);
    case "unary": {
      const opVal = evalExprFourVal(expr.operand, logicEnv, onBranchXZ);
      if (expr.op === "!" || expr.op === "~") return FourValLattice.not(opVal);
      if (expr.op === "+" || expr.op === "-") {
        return opVal.containsXZ() ? FourValLattice.X : FourValLattice.BINARY;
      }
      // Reduction operators
      return opVal.containsXZ() ? FourValLattice.X : FourValLattice.BINARY;
    }
    case "binary": {
      const l = evalExprFourVal(expr.left, logicEnv, onBranchXZ);
      const r = evalExprFourVal(expr.right, logicEnv, onBranchXZ);
      switch (expr.op) {
        case "&":
        case "&&":
          return FourValLattice.and(l, r);
        case "|":
        case "||":
          return FourValLattice.or(l, r);
        case "^":
        case "~^":
        case "^~":
          return FourValLattice.xor(l, r);
        case "===":
        case "!==":
          // Case equality compares X/Z explicitly and always yields 0 or 1.
          return FourValLattice.BINARY;
        default: {
          if (l.containsXZ() || r.containsXZ()) {
            return FourValLattice.X;
          }
          return FourValLattice.BINARY;
        }
      }
    }
    case "ternary": {
      const cond = evalExprFourVal(expr.condition, logicEnv, onBranchXZ);
      if (cond.containsXZ()) {
        onBranchXZ?.(expr.condition.span, `ternary condition may evaluate to X/Z (${cond.toString()})`);
      }
      const c = evalExprFourVal(expr.consequent, logicEnv, onBranchXZ);
      const a = evalExprFourVal(expr.alternate, logicEnv, onBranchXZ);
      if (cond.isDefinitelyOne()) return c;
      if (cond.isDefinitelyZero()) return a;
      const merged = c.join(a);
      if (cond.containsXZ() && !c.equals(a)) {
        return merged.join(FourValLattice.X);
      }
      return merged;
    }
    case "concat":
    case "replicate": {
      let acc = FourValLattice.BOTTOM;
      for (const el of expr.elements) {
        acc = acc.join(evalExprFourVal(el, logicEnv, onBranchXZ));
      }
      return acc.isBottom() ? FourValLattice.ZERO : acc;
    }
    default:
      return FourValLattice.BINARY;
  }
}

// =============================================================================
// KnownBitsDomain Exact Bit-Mask / Shift / Slice Evaluators
// =============================================================================

function knownBitsFromVerilogNumber(expr: Extract<VerilogExpr, { kind: "number" }>): KnownBitsValue {
  const width = Math.max(1, Math.min(64, expr.width ?? 32));
  if (expr.numericValue !== undefined && Number.isFinite(expr.numericValue)) {
    return KnownBitsValue.const(BigInt(Math.trunc(expr.numericValue)), width);
  }
  const clean = expr.digits.replace(/_/g, "").toLowerCase();
  if (expr.base === "b" && clean.length > 0) {
    let kz = 0n;
    let ko = 0n;
    const len = clean.length;
    for (let idx = 0; idx < len; idx++) {
      const bitPos = len - 1 - idx;
      if (bitPos >= width) continue;
      const ch = clean[idx];
      const bitMask = 1n << BigInt(bitPos);
      if (ch === "0") kz |= bitMask;
      else if (ch === "1") ko |= bitMask;
    }
    return KnownBitsValue.fromBits(kz, ko, width);
  }
  return KnownBitsValue.top(width);
}

function evalExprKnownBits(
  expr: VerilogExpr,
  kbEnv: KnownBitsEnv,
  intervals: IntervalEnvironment,
  signals: Map<string, SignalInfo>,
): KnownBitsValue {
  switch (expr.kind) {
    case "number":
      return knownBitsFromVerilogNumber(expr);
    case "identifier": {
      const info = signals.get(expr.name);
      const w = Math.max(1, Math.min(64, info ? info.width : 32));
      let kb = kbEnv.get(expr.name).zeroExtend(w);
      const iv = intervals.get(expr.name);
      if (!iv.isTop() && !iv.isBottom() && Number.isFinite(iv.low) && Number.isFinite(iv.high)) {
        const narrowed = kb.meetWithInterval(iv, info?.signed ?? false);
        if (!narrowed.isBottom()) {
          kb = narrowed;
        }
      }
      return kb;
    }
    case "index":
      return KnownBitsValue.top(1);
    case "slice": {
      const tKb = evalExprKnownBits(expr.target, kbEnv, intervals, signals);
      const msb = expr.msb.kind === "number" ? expr.msb.numericValue : undefined;
      const lsb = expr.lsb.kind === "number" ? expr.lsb.numericValue : undefined;
      if (msb !== undefined && lsb !== undefined && Number.isFinite(msb) && Number.isFinite(lsb)) {
        const lo = Math.max(0, Math.min(msb, lsb));
        const sw = Math.max(1, Math.min(64, Math.abs(msb - lsb) + 1));
        return tKb.lshr(lo).zeroExtend(sw);
      }
      return KnownBitsValue.top(32);
    }
    case "unary": {
      const inner = evalExprKnownBits(expr.operand, kbEnv, intervals, signals);
      if (expr.op === "~") return inner.not();
      if (expr.op === "-") return inner.neg();
      if (expr.op === "+") return inner;
      return KnownBitsValue.top(1);
    }
    case "binary": {
      if (
        expr.op === "==" ||
        expr.op === "!=" ||
        expr.op === "===" ||
        expr.op === "!==" ||
        expr.op === "<" ||
        expr.op === "<=" ||
        expr.op === ">" ||
        expr.op === ">=" ||
        expr.op === "&&" ||
        expr.op === "||"
      ) {
        return KnownBitsValue.top(1);
      }
      const l = evalExprKnownBits(expr.left, kbEnv, intervals, signals);
      const r = evalExprKnownBits(expr.right, kbEnv, intervals, signals);
      switch (expr.op) {
        case "&":
          return l.and(r);
        case "|":
          return l.or(r);
        case "^":
          return l.xor(r);
        case "~^":
        case "^~":
          return l.xor(r).not();
        case "<<":
        case "<<<":
          return l.shl(r);
        case ">>":
          return l.lshr(r);
        case ">>>": {
          const lInfo = inferExprBitWidth(expr.left, signals);
          return lInfo.signed ? l.ashr(r) : l.lshr(r);
        }
        case "+": {
          const w = Math.min(64, Math.max(l.width, r.width) + 1);
          return l.zeroExtend(w).add(r.zeroExtend(w));
        }
        case "-": {
          const w = Math.min(64, Math.max(l.width, r.width) + 1);
          return l.zeroExtend(w).sub(r.zeroExtend(w));
        }
        default:
          return KnownBitsValue.top(Math.max(l.width, r.width));
      }
    }
    case "ternary": {
      const c = evalExprKnownBits(expr.consequent, kbEnv, intervals, signals);
      const a = evalExprKnownBits(expr.alternate, kbEnv, intervals, signals);
      return c.join(a);
    }
    case "concat": {
      let accKz = 0n;
      let accKo = 0n;
      let totalW = 0;
      for (const el of expr.elements) {
        const elKb = evalExprKnownBits(el, kbEnv, intervals, signals);
        const shift = BigInt(elKb.width);
        accKz = (accKz << shift) | elKb.knownZero;
        accKo = (accKo << shift) | elKb.knownOne;
        totalW += elKb.width;
      }
      if (totalW <= 0) return KnownBitsValue.top(1);
      const clampedW = Math.min(64, totalW);
      return KnownBitsValue.fromBits(accKz, accKo, clampedW);
    }
    case "replicate": {
      const count = expr.count.kind === "number" ? expr.count.numericValue : undefined;
      if (count !== undefined && count > 0 && count <= 64) {
        let accKz = 0n;
        let accKo = 0n;
        let totalW = 0;
        const innerKbs = expr.elements.map((el) => evalExprKnownBits(el, kbEnv, intervals, signals));
        for (let i = 0; i < count && totalW < 64; i++) {
          for (const elKb of innerKbs) {
            const shift = BigInt(elKb.width);
            accKz = (accKz << shift) | elKb.knownZero;
            accKo = (accKo << shift) | elKb.knownOne;
            totalW += elKb.width;
          }
        }
        if (totalW > 0) {
          return KnownBitsValue.fromBits(accKz, accKo, Math.min(64, totalW));
        }
      }
      return KnownBitsValue.top(32);
    }
    default:
      return KnownBitsValue.top(32);
  }
}

/**
 * Returns `true` iff `KnownBitsValue` proves that every bit at index `>= targetWidth`
 * (or `>= targetWidth - 1` when `targetSigned` is true) is known `0`.
 */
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

interface FifoChannel {
  resourceId: string;
  wrEn?: string | undefined;
  rdEn?: string | undefined;
  full?: string | undefined;
  empty?: string | undefined;
}

interface AxiChannel {
  resourceId: string;
  valid: string;
  ready: string;
}

function isActiveLowResetName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower === "rst_n" ||
    lower === "reset_n" ||
    lower === "aresetn" ||
    lower === "rstn" ||
    lower === "nreset" ||
    lower.endsWith("_rst_n") ||
    lower.endsWith("_reset_n") ||
    lower.endsWith("_aresetn")
  );
}

function isResetSignalName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower === "rst" ||
    lower === "reset" ||
    lower === "srst" ||
    lower === "arst" ||
    isActiveLowResetName(name) ||
    lower.endsWith("_rst") ||
    lower.endsWith("_reset")
  );
}

function discoverVerilogBusChannels(signals: Map<string, SignalInfo>): {
  fifos: FifoChannel[];
  axis: AxiChannel[];
  resetSignals: string[];
} {
  const names = Array.from(signals.keys());
  const byLower = new Map<string, string>();
  for (const n of names) byLower.set(n.toLowerCase(), n);

  const resetSignals = names.filter(isResetSignalName);

  const fifoPrefixes = new Map<string, FifoChannel>();
  const ensureFifo = (prefix: string): FifoChannel => {
    const existing = fifoPrefixes.get(prefix);
    if (existing) return existing;
    const created: FifoChannel = { resourceId: prefix ? `${prefix}_fifo` : "fifo" };
    fifoPrefixes.set(prefix, created);
    return created;
  };

  for (const n of names) {
    const l = n.toLowerCase();
    if (l === "full" || l.endsWith("_full")) {
      const pfx = l === "full" ? "" : l.slice(0, -"_full".length);
      ensureFifo(pfx).full = n;
    } else if (l === "empty" || l.endsWith("_empty")) {
      const pfx = l === "empty" ? "" : l.slice(0, -"_empty".length);
      ensureFifo(pfx).empty = n;
    } else if (l === "wr_en" || l === "wen" || l === "write_en" || l === "push" || l === "wr_req") {
      ensureFifo("").wrEn = n;
    } else if (l.endsWith("_wr_en") || l.endsWith("_wen") || l.endsWith("_push")) {
      const pfx = l.replace(/_(?:wr_en|wen|push)$/, "");
      ensureFifo(pfx).wrEn = n;
    } else if (l === "rd_en" || l === "ren" || l === "read_en" || l === "pop" || l === "rd_req") {
      ensureFifo("").rdEn = n;
    } else if (l.endsWith("_rd_en") || l.endsWith("_ren") || l.endsWith("_pop")) {
      const pfx = l.replace(/_(?:rd_en|ren|pop)$/, "");
      ensureFifo(pfx).rdEn = n;
    }
  }

  const fifos: FifoChannel[] = [];
  for (const ch of fifoPrefixes.values()) {
    if ((ch.wrEn && ch.full) || (ch.rdEn && ch.empty)) {
      fifos.push(ch);
    }
  }

  const axis: AxiChannel[] = [];
  for (const n of names) {
    const l = n.toLowerCase();
    if (l === "valid") {
      const r = byLower.get("ready");
      if (r) axis.push({ resourceId: "axis", valid: n, ready: r });
    } else if (l === "tvalid") {
      const r = byLower.get("tready");
      if (r) axis.push({ resourceId: "axis", valid: n, ready: r });
    } else if (l.endsWith("_tvalid")) {
      const pfx = l.slice(0, -"_tvalid".length);
      const r = byLower.get(`${pfx}_tready`);
      if (r) axis.push({ resourceId: pfx, valid: n, ready: r });
    } else if (l.endsWith("_valid")) {
      const pfx = l.slice(0, -"_valid".length);
      const r = byLower.get(`${pfx}_ready`);
      if (r) axis.push({ resourceId: pfx, valid: n, ready: r });
    }
  }

  return { fifos, axis, resetSignals };
}

function verilogExprIsConstZero(expr: VerilogExpr): boolean {
  return expr.kind === "number" && expr.numericValue === 0;
}

function extractVerilogSignalConstraint(
  expr: VerilogExpr,
  negated: boolean,
): Array<{ signal: string; expectedZero: boolean }> {
  if (expr.kind === "identifier") {
    return [{ signal: expr.name, expectedZero: negated }];
  }
  if (expr.kind === "unary" && (expr.op === "!" || expr.op === "~")) {
    return extractVerilogSignalConstraint(expr.operand, !negated);
  }
  if (expr.kind === "binary") {
    if (!negated && expr.op === "&&") {
      return [
        ...extractVerilogSignalConstraint(expr.left, false),
        ...extractVerilogSignalConstraint(expr.right, false),
      ];
    }
    if (!negated && expr.op === "&") {
      return [
        ...extractVerilogSignalConstraint(expr.left, false),
        ...extractVerilogSignalConstraint(expr.right, false),
      ];
    }
    if (negated && (expr.op === "||" || expr.op === "|")) {
      return [...extractVerilogSignalConstraint(expr.left, true), ...extractVerilogSignalConstraint(expr.right, true)];
    }
    if (expr.op === "==" || expr.op === "===" || expr.op === "!=" || expr.op === "!==") {
      const isEq = expr.op === "==" || expr.op === "===";
      const effectiveEq = negated ? !isEq : isEq;
      if (expr.left.kind === "identifier" && expr.right.kind === "number" && expr.right.numericValue !== undefined) {
        if (expr.right.numericValue === 0) {
          return [{ signal: expr.left.name, expectedZero: effectiveEq }];
        }
        if (expr.right.numericValue === 1) {
          return [{ signal: expr.left.name, expectedZero: !effectiveEq }];
        }
      }
      if (expr.right.kind === "identifier" && expr.left.kind === "number" && expr.left.numericValue !== undefined) {
        if (expr.left.numericValue === 0) {
          return [{ signal: expr.right.name, expectedZero: effectiveEq }];
        }
        if (expr.left.numericValue === 1) {
          return [{ signal: expr.right.name, expectedZero: !effectiveEq }];
        }
      }
    }
  }
  return [];
}

function verilogCondHasHandshakeOr(expr: VerilogExpr, validSig: string, readySig: string): boolean {
  if (expr.kind === "binary" && (expr.op === "||" || expr.op === "|")) {
    const l = extractVerilogSignalConstraint(expr.left, false);
    const r = extractVerilogSignalConstraint(expr.right, false);
    const hasNotValid =
      l.some((c) => c.signal === validSig && c.expectedZero) || r.some((c) => c.signal === validSig && c.expectedZero);
    const hasReady =
      l.some((c) => c.signal === readySig && !c.expectedZero) ||
      r.some((c) => c.signal === readySig && !c.expectedZero);
    return hasNotValid && hasReady;
  }
  if (expr.kind === "binary" && (expr.op === "&&" || expr.op === "&")) {
    return (
      verilogCondHasHandshakeOr(expr.left, validSig, readySig) ||
      verilogCondHasHandshakeOr(expr.right, validSig, readySig)
    );
  }
  return false;
}

interface BusCheckContext {
  state: TypestateState;
  resetInactive: boolean;
  inActiveReset: boolean;
}

function applyVerilogConditionToBusContext(
  expr: VerilogExpr,
  negated: boolean,
  ctx: BusCheckContext,
  domain: TypestateDomain,
  fifos: FifoChannel[],
  axis: AxiChannel[],
  resetSignals: string[],
): BusCheckContext {
  let nextState = ctx.state;
  let resetInactive = ctx.resetInactive;
  let inActiveReset = ctx.inActiveReset;

  const constraints = extractVerilogSignalConstraint(expr, negated);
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
        const activeLow = isActiveLowResetName(rst);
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
      if (verilogCondHasHandshakeOr(expr, ax.valid, ax.ready)) {
        nextState = domain.assumeResourceStates(nextState, ax.resourceId, HDL_BUS_PROTOCOL, ["bus_ready"]);
      }
    }
  }

  return { state: nextState, resetInactive, inActiveReset };
}

function stmtContainsAssignment(stmt: VerilogStmt): boolean {
  switch (stmt.kind) {
    case "blocking_assign":
    case "nonblocking_assign":
      return true;
    case "block":
      return stmt.statements.some(stmtContainsAssignment);
    case "if":
      return (
        stmtContainsAssignment(stmt.consequent) || (stmt.alternate ? stmtContainsAssignment(stmt.alternate) : false)
      );
    case "case":
      return stmt.items.some((it) => stmtContainsAssignment(it.statement));
    case "for":
      return stmtContainsAssignment(stmt.body);
    default:
      return false;
  }
}

function verifyVerilogBusProtocols(
  mod: VerilogModule,
  signals: Map<string, SignalInfo>,
  drivenSignals: Set<string>,
  emit: (diag: HdlVerificationDiagnostic) => void,
): void {
  const { fifos, axis, resetSignals } = discoverVerilogBusChannels(signals);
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

  const emitViolations = (violations: readonly { message: string }[], signalName: string, span: SourceSpan): void => {
    for (const v of violations) {
      emit({
        code: "HDL_PROTOCOL_VIOLATION",
        severity: "error",
        message: `${v.message} in module '${mod.name}'.`,
        moduleName: mod.name,
        signalName,
        line: span.line,
        column: span.column,
        startOffset: span.startOffset,
        endOffset: span.endOffset,
      });
    }
  };

  const checkAssign = (
    targetName: string,
    rhs: VerilogExpr,
    span: SourceSpan,
    ctx: BusCheckContext,
  ): BusCheckContext => {
    let nextCtx = ctx;
    const effCtx = applyVerilogConditionToBusContext(rhs, false, ctx, domain, fifos, axis, resetSignals);

    for (const fifo of fifos) {
      if (fifo.wrEn === targetName && fifo.full && !verilogExprIsConstZero(rhs)) {
        const res = domain.transition(effCtx.state, fifo.resourceId, HDL_BUS_PROTOCOL, "fifo_push");
        emitViolations(res.violations, targetName, span);
        nextCtx = { ...nextCtx, state: res.state };
      }
      if (fifo.rdEn === targetName && fifo.empty && !verilogExprIsConstZero(rhs)) {
        const res = domain.transition(effCtx.state, fifo.resourceId, HDL_BUS_PROTOCOL, "fifo_pop");
        emitViolations(res.violations, targetName, span);
        nextCtx = { ...nextCtx, state: res.state };
      }
    }

    for (const ax of axis) {
      if (ax.valid === targetName) {
        if (verilogExprIsConstZero(rhs)) {
          const res = domain.transition(effCtx.state, ax.resourceId, HDL_BUS_PROTOCOL, "axi_deassert_valid");
          nextCtx = { ...nextCtx, state: res.state };
        } else {
          let checkState = effCtx.state;
          if (hasReset && !effCtx.resetInactive && !effCtx.inActiveReset) {
            // Reset signal exists in module, but this path never gated reset inactive
            const cur = checkState.getResource(ax.resourceId)?.states ?? new Set(["bus_idle"]);
            checkState = checkState.withResource(ax.resourceId, HDL_BUS_PROTOCOL, [...cur, "bus_stalled"]);
          }
          const res = domain.transition(checkState, ax.resourceId, HDL_BUS_PROTOCOL, "axi_assert_valid");
          emitViolations(res.violations, targetName, span);
          nextCtx = { ...nextCtx, state: res.state };
        }
      }
    }
    return nextCtx;
  };

  const walkStmt = (stmt: VerilogStmt, ctx: BusCheckContext): BusCheckContext => {
    switch (stmt.kind) {
      case "blocking_assign":
      case "nonblocking_assign": {
        const target = extractTargetName(stmt.lhs);
        return target ? checkAssign(target, stmt.rhs, stmt.span, ctx) : ctx;
      }
      case "block": {
        let cur = ctx;
        for (const s of stmt.statements) {
          cur = walkStmt(s, cur);
        }
        return cur;
      }
      case "if": {
        const thenCtx = applyVerilogConditionToBusContext(
          stmt.condition,
          false,
          ctx,
          domain,
          fifos,
          axis,
          resetSignals,
        );
        // Check input wr_en / rd_en gated blocks when wr_en/rd_en is an input and full/empty is present
        const condConstraints = extractVerilogSignalConstraint(stmt.condition, false);
        for (const fifo of fifos) {
          if (
            fifo.wrEn &&
            fifo.full &&
            !drivenSignals.has(fifo.wrEn) &&
            condConstraints.some((c) => c.signal === fifo.wrEn && !c.expectedZero) &&
            stmtContainsAssignment(stmt.consequent)
          ) {
            const res = domain.transition(thenCtx.state, fifo.resourceId, HDL_BUS_PROTOCOL, "fifo_push");
            emitViolations(res.violations, fifo.wrEn, stmt.condition.span);
          }
          if (
            fifo.rdEn &&
            fifo.empty &&
            !drivenSignals.has(fifo.rdEn) &&
            condConstraints.some((c) => c.signal === fifo.rdEn && !c.expectedZero) &&
            stmtContainsAssignment(stmt.consequent)
          ) {
            const res = domain.transition(thenCtx.state, fifo.resourceId, HDL_BUS_PROTOCOL, "fifo_pop");
            emitViolations(res.violations, fifo.rdEn, stmt.condition.span);
          }
        }
        const thenOut = walkStmt(stmt.consequent, thenCtx);
        if (stmt.alternate) {
          const elseCtx = applyVerilogConditionToBusContext(
            stmt.condition,
            true,
            ctx,
            domain,
            fifos,
            axis,
            resetSignals,
          );
          const elseOut = walkStmt(stmt.alternate, elseCtx);
          return {
            state: domain.join(thenOut.state, elseOut.state),
            resetInactive: thenOut.resetInactive && elseOut.resetInactive,
            inActiveReset: thenOut.inActiveReset && elseOut.inActiveReset,
          };
        }
        return {
          state: domain.join(thenOut.state, ctx.state),
          resetInactive: thenOut.resetInactive && ctx.resetInactive,
          inActiveReset: thenOut.inActiveReset && ctx.inActiveReset,
        };
      }
      case "case": {
        let joined = domain.bottom();
        for (const item of stmt.items) {
          const armOut = walkStmt(item.statement, ctx);
          joined = domain.join(joined, armOut.state);
        }
        return {
          state: domain.isBottom(joined) ? ctx.state : joined,
          resetInactive: ctx.resetInactive,
          inActiveReset: ctx.inActiveReset,
        };
      }
      case "for":
        return walkStmt(stmt.body, ctx);
      case "empty":
        return ctx;
    }
  };

  for (const item of mod.items) {
    const initialCtx: BusCheckContext = { state: baseTs, resetInactive: !hasReset, inActiveReset: false };
    if (item.kind === "assign") {
      const target = extractTargetName(item.lhs);
      if (target) {
        checkAssign(target, item.rhs, item.span, initialCtx);
      }
    } else if (item.kind === "always" || item.kind === "initial") {
      walkStmt(item.body, initialCtx);
    }
  }
}

// =============================================================================
// Level 2 Counter/FSM CHC CEGAR (`runCegarRefinement`)
// =============================================================================

interface VerilogCounterUpdate {
  varName: string;
  delta: number;
  guards: Array<{ expr: VerilogExpr; negated: boolean }>;
  span: SourceSpan;
}

function evalVerilogConstNumber(expr: VerilogExpr, baseState: ReducedProductState): number | undefined {
  if (expr.kind === "number" && expr.numericValue !== undefined && Number.isFinite(expr.numericValue)) {
    return Math.trunc(expr.numericValue);
  }
  if (expr.kind === "identifier") {
    const iv = baseState.intervals.get(expr.name);
    if (!iv.isTop() && !iv.isBottom() && iv.low === iv.high && Number.isFinite(iv.low)) {
      return Math.trunc(iv.low);
    }
  }
  if (expr.kind === "unary" && expr.op === "-") {
    const v = evalVerilogConstNumber(expr.operand, baseState);
    return v !== undefined ? -v : undefined;
  }
  if (expr.kind === "binary") {
    const l = evalVerilogConstNumber(expr.left, baseState);
    const r = evalVerilogConstNumber(expr.right, baseState);
    if (l === undefined || r === undefined) return undefined;
    if (expr.op === "+") return l + r;
    if (expr.op === "-") return l - r;
    if (expr.op === "*") return l * r;
  }
  return undefined;
}

function matchVerilogCounterUpdate(
  targetName: string,
  rhs: VerilogExpr,
  baseState: ReducedProductState,
): number | undefined {
  if (rhs.kind !== "binary") return undefined;
  if (rhs.op === "+") {
    if (rhs.left.kind === "identifier" && rhs.left.name === targetName) {
      const k = evalVerilogConstNumber(rhs.right, baseState);
      return k !== undefined && k > 0 ? k : undefined;
    }
    if (rhs.right.kind === "identifier" && rhs.right.name === targetName) {
      const k = evalVerilogConstNumber(rhs.left, baseState);
      return k !== undefined && k > 0 ? k : undefined;
    }
  } else if (rhs.op === "-") {
    if (rhs.left.kind === "identifier" && rhs.left.name === targetName) {
      const k = evalVerilogConstNumber(rhs.right, baseState);
      return k !== undefined && k > 0 ? -k : undefined;
    }
  }
  return undefined;
}

function collectVerilogArrayIndexBounds(
  mod: VerilogModule,
): Map<string, Array<{ arrayName: string; min: number; max: number }>> {
  const arrayDims = new Map<string, { min: number; max: number }>();
  for (const net of mod.nets.values()) {
    if (net.arraySize) {
      arrayDims.set(net.name, {
        min: Math.min(net.arraySize.msb, net.arraySize.lsb),
        max: Math.max(net.arraySize.msb, net.arraySize.lsb),
      });
    }
  }
  const usage = new Map<string, Array<{ arrayName: string; min: number; max: number }>>();
  if (arrayDims.size === 0) return usage;

  const scanExpr = (expr: VerilogExpr): void => {
    switch (expr.kind) {
      case "index": {
        if (expr.target.kind === "identifier" && expr.index.kind === "identifier") {
          const dims = arrayDims.get(expr.target.name);
          if (dims) {
            const list = usage.get(expr.index.name) ?? [];
            list.push({ arrayName: expr.target.name, min: dims.min, max: dims.max });
            usage.set(expr.index.name, list);
          }
        }
        scanExpr(expr.target);
        scanExpr(expr.index);
        break;
      }
      case "slice":
        scanExpr(expr.target);
        scanExpr(expr.msb);
        scanExpr(expr.lsb);
        break;
      case "unary":
        scanExpr(expr.operand);
        break;
      case "binary":
        scanExpr(expr.left);
        scanExpr(expr.right);
        break;
      case "ternary":
        scanExpr(expr.condition);
        scanExpr(expr.consequent);
        scanExpr(expr.alternate);
        break;
      case "concat":
      case "replicate":
        for (const el of expr.elements) scanExpr(el);
        break;
      case "call":
        for (const arg of expr.args) scanExpr(arg);
        break;
      default:
        break;
    }
  };

  const scanStmt = (stmt: VerilogStmt): void => {
    switch (stmt.kind) {
      case "blocking_assign":
      case "nonblocking_assign":
        scanExpr(stmt.lhs);
        scanExpr(stmt.rhs);
        break;
      case "block":
        for (const s of stmt.statements) scanStmt(s);
        break;
      case "if":
        scanExpr(stmt.condition);
        scanStmt(stmt.consequent);
        if (stmt.alternate) scanStmt(stmt.alternate);
        break;
      case "case":
        scanExpr(stmt.expression);
        for (const it of stmt.items) scanStmt(it.statement);
        break;
      case "for":
        scanStmt(stmt.init);
        scanExpr(stmt.condition);
        scanStmt(stmt.update);
        scanStmt(stmt.body);
        break;
      default:
        break;
    }
  };

  for (const item of mod.items) {
    if (item.kind === "assign") {
      scanExpr(item.lhs);
      scanExpr(item.rhs);
    } else if (item.kind === "always" || item.kind === "initial") {
      scanStmt(item.body);
    }
  }
  return usage;
}

function extractVerilogCounterGuardConstraints(
  guards: Array<{ expr: VerilogExpr; negated: boolean }>,
  varName: string,
  delta: number,
  initVal: number | undefined,
  baseState: ReducedProductState,
): { constraints: NonlinearConstraint[]; hasBoundCheck: boolean } {
  const constraints: NonlinearConstraint[] = [];
  let hasBoundCheck = false;
  const vNode: ExprNode = { kind: "var", name: varName };

  const visitCond = (expr: VerilogExpr, negated: boolean): void => {
    if (expr.kind === "unary" && (expr.op === "!" || expr.op === "~")) {
      visitCond(expr.operand, !negated);
      return;
    }
    if (expr.kind !== "binary") return;
    if (!negated && (expr.op === "&&" || expr.op === "&")) {
      visitCond(expr.left, false);
      visitCond(expr.right, false);
      return;
    }
    if (negated && (expr.op === "||" || expr.op === "|")) {
      visitCond(expr.left, true);
      visitCond(expr.right, true);
      return;
    }

    let op = expr.op;
    let rhsNum: number | undefined;
    if (expr.left.kind === "identifier" && expr.left.name === varName) {
      rhsNum = evalVerilogConstNumber(expr.right, baseState);
    } else if (expr.right.kind === "identifier" && expr.right.name === varName) {
      rhsNum = evalVerilogConstNumber(expr.left, baseState);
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
      } else if (op === "!=" || op === "!==") {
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
      } else if (op === "==" || op === "===") {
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

function verifyVerilogCountersCegar(
  mod: VerilogModule,
  source: string,
  signals: Map<string, SignalInfo>,
  baseState: ReducedProductState,
  emit: (diag: HdlVerificationDiagnostic) => void,
): {
  outcomes: CegarRefinementOutcome[];
  checkedLines: Set<string>;
} {
  const outcomes: CegarRefinementOutcome[] = [];
  const checkedLines = new Set<string>();
  const arrayUsages = collectVerilogArrayIndexBounds(mod);

  // Gather known reset/initial values from net initializers and clocked reset branches
  const initValues = new Map<string, number>();
  for (const net of mod.nets.values()) {
    if (net.initialValue) {
      const val = evalVerilogConstNumber(net.initialValue, baseState);
      if (val !== undefined) initValues.set(net.name, val);
    }
  }

  const updates: VerilogCounterUpdate[] = [];
  const collectUpdates = (stmt: VerilogStmt, guards: Array<{ expr: VerilogExpr; negated: boolean }>): void => {
    switch (stmt.kind) {
      case "blocking_assign":
      case "nonblocking_assign": {
        if (stmt.lhs.kind !== "identifier") return;
        const target = stmt.lhs.name;
        const delta = matchVerilogCounterUpdate(target, stmt.rhs, baseState);
        if (delta !== undefined) {
          updates.push({ varName: target, delta, guards: [...guards], span: stmt.span });
        } else {
          const constVal = evalVerilogConstNumber(stmt.rhs, baseState);
          if (constVal !== undefined && !initValues.has(target)) {
            initValues.set(target, constVal);
          }
        }
        break;
      }
      case "block":
        for (const s of stmt.statements) collectUpdates(s, guards);
        break;
      case "if":
        collectUpdates(stmt.consequent, [...guards, { expr: stmt.condition, negated: false }]);
        if (stmt.alternate) {
          collectUpdates(stmt.alternate, [...guards, { expr: stmt.condition, negated: true }]);
        }
        break;
      case "case":
        for (const item of stmt.items) {
          collectUpdates(item.statement, guards);
        }
        break;
      default:
        break;
    }
  };

  for (const item of mod.items) {
    if (item.kind === "always" && !isCombinationalAlways(item, source)) {
      collectUpdates(item.body, []);
    }
  }

  if (updates.length === 0) {
    return { outcomes, checkedLines };
  }

  const alarms: CfgAlarmSpec[] = [];
  const alarmMeta: Array<{
    update: VerilogCounterUpdate;
    minAllowed: number;
    maxAllowed: number;
    arrayName?: string | undefined;
    neededFrames: number;
  }> = [];

  for (const upd of updates) {
    const info = signals.get(upd.varName);
    if (!info) continue;
    const domIv = signalDomainInterval(info.width, info.signed);
    let minAllowed = domIv.low;
    let maxAllowed = domIv.high;
    let arrayName: string | undefined;

    const arrList = arrayUsages.get(upd.varName);
    if (arrList && arrList.length > 0) {
      for (const arr of arrList) {
        if (arr.min > minAllowed) minAllowed = arr.min;
        if (arr.max < maxAllowed) {
          maxAllowed = arr.max;
          arrayName = arr.arrayName;
        }
      }
    }

    const initVal = initValues.get(upd.varName);
    const { constraints: guardConstraints, hasBoundCheck } = extractVerilogCounterGuardConstraints(
      upd.guards,
      upd.varName,
      upd.delta,
      initVal,
      baseState,
    );

    if (!hasBoundCheck && !arrayName) continue;

    const vCnt: ExprNode = { kind: "var", name: upd.varName };
    const vCntPrime: ExprNode = { kind: "var", name: `${upd.varName}_prime` };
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
      id: `hdl_counter_${mod.name}_${upd.varName}_${upd.span.line}`,
      kind: arrayName ? "array_oob" : "int_overflow",
      nodeId: `always_${upd.span.line}_${upd.span.column}`,
      line: upd.span.line,
      message: arrayName
        ? `Clocked counter '${upd.varName}' indexing array '${arrayName}' [${minAllowed}..${maxAllowed}]`
        : `Clocked counter '${upd.varName}' within [${minAllowed}..${maxAllowed}]`,
      variables: [upd.varName],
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
    const meta = alarmMeta[i];
    if (!outcome || !meta) continue;
    outcomes.push(outcome);

    const { update, minAllowed, maxAllowed, arrayName } = meta;
    checkedLines.add(`${update.span.line}:${update.varName}`);

    if (outcome.classification === "red") {
      const witnessVal = outcome.counterexample?.[update.varName];
      const witnessDesc = witnessVal !== undefined ? `${update.varName}=${witnessVal}` : "overflow reachable";
      const targetCtx = arrayName
        ? `array '${arrayName}' index range`
        : `${signals.get(update.varName)?.width ?? 32}-bit bound`;
      emit({
        code: "HDL_COUNTER_OVERFLOW",
        severity: "error",
        message: `Counter '${update.varName}' in module '${mod.name}' can overflow ${targetCtx} [${minAllowed}, ${maxAllowed}] (CEGAR witness: ${witnessDesc}).`,
        moduleName: mod.name,
        signalName: update.varName,
        line: update.span.line,
        column: update.span.column,
        startOffset: update.span.startOffset,
        endOffset: update.span.endOffset,
        counterexample: outcome.counterexample,
      });
    }
  }

  return { outcomes, checkedLines };
}

// =============================================================================
// CFG Construction for Procedural Blocks (using GenericCFG + FixpointSolver)
// =============================================================================

interface HdlAssignMeta {
  kind: "assign";
  targetName: string;
  rhs: VerilogExpr;
  span: SourceSpan;
}

interface HdlCondMeta {
  kind: "cond";
  expr: VerilogExpr;
  span: SourceSpan;
}

function lowerStmtToCfg(cfg: GenericCFG, stmt: VerilogStmt, currentBlockId: number): number {
  const block = cfg.getBlock(currentBlockId)!;
  switch (stmt.kind) {
    case "blocking_assign":
    case "nonblocking_assign": {
      const targetName = extractTargetName(stmt.lhs);
      if (targetName) {
        const meta: HdlAssignMeta = {
          kind: "assign",
          targetName,
          rhs: stmt.rhs,
          span: stmt.span,
        };
        block.addInstruction(
          cfg.createInstruction("assign", targetName, [stmt.rhs], {
            startOffset: stmt.span.startOffset,
            endOffset: stmt.span.endOffset,
            hdlMeta: meta,
          }),
        );
      }
      return currentBlockId;
    }
    case "block": {
      let cur = currentBlockId;
      for (const s of stmt.statements) {
        cur = lowerStmtToCfg(cfg, s, cur);
      }
      return cur;
    }
    case "if": {
      const condMeta: HdlCondMeta = { kind: "cond", expr: stmt.condition, span: stmt.condition.span };
      block.addInstruction(
        cfg.createInstruction("branch", undefined, [stmt.condition], {
          startOffset: stmt.condition.span.startOffset,
          endOffset: stmt.condition.span.endOffset,
          hdlMeta: condMeta,
        }),
      );
      const thenBlock = cfg.createBlock("if_then");
      const elseBlock = cfg.createBlock("if_else");
      const mergeBlock = cfg.createBlock("if_merge");

      cfg.addEdge(currentBlockId, thenBlock.id, CFGEdgeKind.TrueBranch, stmt.condition);
      cfg.addEdge(currentBlockId, elseBlock.id, CFGEdgeKind.FalseBranch, stmt.condition);

      const thenEnd = lowerStmtToCfg(cfg, stmt.consequent, thenBlock.id);
      cfg.addEdge(thenEnd, mergeBlock.id, CFGEdgeKind.Normal);

      if (stmt.alternate) {
        const elseEnd = lowerStmtToCfg(cfg, stmt.alternate, elseBlock.id);
        cfg.addEdge(elseEnd, mergeBlock.id, CFGEdgeKind.Normal);
      } else {
        cfg.addEdge(elseBlock.id, mergeBlock.id, CFGEdgeKind.Normal);
      }
      return mergeBlock.id;
    }
    case "case": {
      const condMeta: HdlCondMeta = { kind: "cond", expr: stmt.expression, span: stmt.expression.span };
      block.addInstruction(
        cfg.createInstruction("case", undefined, [stmt.expression], {
          startOffset: stmt.expression.span.startOffset,
          endOffset: stmt.expression.span.endOffset,
          hdlMeta: condMeta,
        }),
      );
      const mergeBlock = cfg.createBlock("case_merge");
      let hasDefault = false;
      for (let i = 0; i < stmt.items.length; i++) {
        const item = stmt.items[i]!;
        if (item.isDefault) hasDefault = true;
        const armBlock = cfg.createBlock(`case_arm_${i}`);
        cfg.addEdge(currentBlockId, armBlock.id, CFGEdgeKind.Normal);
        const armEnd = lowerStmtToCfg(cfg, item.statement, armBlock.id);
        cfg.addEdge(armEnd, mergeBlock.id, CFGEdgeKind.Normal);
      }
      if (!hasDefault) {
        cfg.addEdge(currentBlockId, mergeBlock.id, CFGEdgeKind.Normal);
      }
      return mergeBlock.id;
    }
    case "for": {
      const afterInit = lowerStmtToCfg(cfg, stmt.init, currentBlockId);
      const header = cfg.createBlock("for_header");
      const body = cfg.createBlock("for_body");
      const exit = cfg.createBlock("for_exit");

      cfg.addEdge(afterInit, header.id, CFGEdgeKind.Normal);
      cfg.addEdge(header.id, body.id, CFGEdgeKind.TrueBranch, stmt.condition);
      cfg.addEdge(header.id, exit.id, CFGEdgeKind.FalseBranch, stmt.condition);

      const bodyEnd = lowerStmtToCfg(cfg, stmt.body, body.id);
      const updateEnd = lowerStmtToCfg(cfg, stmt.update, bodyEnd);
      cfg.addEdge(updateEnd, header.id, CFGEdgeKind.Normal);
      return exit.id;
    }
    case "empty":
      return currentBlockId;
  }
}

// =============================================================================
// 4-Value Procedural Propagation
// =============================================================================

function cloneLogicEnv(env: Map<string, FourValLattice>): Map<string, FourValLattice> {
  return new Map(env);
}

function joinLogicEnvs(a: Map<string, FourValLattice>, b: Map<string, FourValLattice>): Map<string, FourValLattice> {
  const out = new Map<string, FourValLattice>();
  const keys = new Set([...a.keys(), ...b.keys()]);
  for (const k of keys) {
    const va = a.get(k);
    const vb = b.get(k);
    if (va && vb) out.set(k, va.join(vb));
    else out.set(k, va ?? vb ?? FourValLattice.X);
  }
  return out;
}

function propagateFourValStmt(
  stmt: VerilogStmt,
  env: Map<string, FourValLattice>,
  onBranchXZ: (span: SourceSpan, desc: string) => void,
  onAssignXZ: (targetName: string, val: FourValLattice, span: SourceSpan) => void,
): Map<string, FourValLattice> {
  switch (stmt.kind) {
    case "blocking_assign":
    case "nonblocking_assign": {
      const next = cloneLogicEnv(env);
      const val = evalExprFourVal(stmt.rhs, env, onBranchXZ);
      const targetName = extractTargetName(stmt.lhs);
      if (targetName) {
        next.set(targetName, val);
        if (val.containsXZ()) {
          onAssignXZ(targetName, val, stmt.span);
        }
      }
      return next;
    }
    case "block": {
      let cur = env;
      for (const s of stmt.statements) {
        cur = propagateFourValStmt(s, cur, onBranchXZ, onAssignXZ);
      }
      return cur;
    }
    case "if": {
      const condVal = evalExprFourVal(stmt.condition, env, onBranchXZ);
      if (condVal.containsXZ()) {
        onBranchXZ(stmt.condition.span, `if condition may evaluate to X/Z (${condVal.toString()})`);
      }
      const thenEnv = propagateFourValStmt(stmt.consequent, env, onBranchXZ, onAssignXZ);
      const elseEnv = stmt.alternate ? propagateFourValStmt(stmt.alternate, env, onBranchXZ, onAssignXZ) : env;
      return joinLogicEnvs(thenEnv, elseEnv);
    }
    case "case": {
      const selVal = evalExprFourVal(stmt.expression, env, onBranchXZ);
      if (selVal.containsXZ()) {
        onBranchXZ(stmt.expression.span, `case selector may evaluate to X/Z (${selVal.toString()})`);
      }
      let merged: Map<string, FourValLattice> | undefined;
      for (const item of stmt.items) {
        const armEnv = propagateFourValStmt(item.statement, env, onBranchXZ, onAssignXZ);
        merged = merged ? joinLogicEnvs(merged, armEnv) : armEnv;
      }
      const hasDefault = stmt.items.some((item) => item.isDefault);
      if (!hasDefault) {
        merged = merged ? joinLogicEnvs(merged, env) : env;
      }
      return merged ?? env;
    }
    case "for": {
      const afterInit = propagateFourValStmt(stmt.init, env, onBranchXZ, onAssignXZ);
      const condVal = evalExprFourVal(stmt.condition, afterInit, onBranchXZ);
      if (condVal.containsXZ()) {
        onBranchXZ(stmt.condition.span, `for condition may evaluate to X/Z (${condVal.toString()})`);
      }
      const afterBody = propagateFourValStmt(stmt.body, afterInit, onBranchXZ, onAssignXZ);
      return joinLogicEnvs(afterInit, afterBody);
    }
    case "empty":
      return env;
  }
}

// =============================================================================
// Module Verifier Entry Point
// =============================================================================

const productDomain = new ReducedProductDomain(32);

function updateProductState(
  state: ReducedProductState,
  name: string,
  iv: NumericalInterval,
  kb?: KnownBitsValue,
): ReducedProductState {
  const nextIntervals = state.intervals.set(name, iv.isBottom() ? NumericalInterval.TOP : iv);
  const nextKnownBits = kb && !kb.isBottom() ? state.knownBits.set(name, kb) : state.knownBits;
  return new ReducedProductState(
    nextIntervals,
    state.octagon.clone(),
    new Map(state.varIndices),
    new Map(state.arraySegments),
    state.isBottomState,
    state.tvpi.clone(),
    state.memory.clone(),
    nextKnownBits,
    state.typestate.clone(),
  );
}

function countVerilogStmts(stmt: VerilogStmt, limit: number): number {
  let count = 1;
  if (count >= limit) return count;
  switch (stmt.kind) {
    case "block":
      for (const s of stmt.statements) {
        count += countVerilogStmts(s, limit - count);
        if (count >= limit) return count;
      }
      return count;
    case "if":
      count += countVerilogStmts(stmt.consequent, limit - count);
      if (count < limit && stmt.alternate) {
        count += countVerilogStmts(stmt.alternate, limit - count);
      }
      return count;
    case "case":
      for (const item of stmt.items) {
        count += countVerilogStmts(item.statement, limit - count);
        if (count >= limit) return count;
      }
      return count;
    case "for":
      count += countVerilogStmts(stmt.body, limit - count);
      return count;
    default:
      return count;
  }
}

/**
 * Verifies one or more Verilog / SystemVerilog modules in `source` using abstract interpretation.
 */
export function verifyVerilogModule(source: string, options?: HdlVerificationOptions): HdlVerificationResult {
  const timeBudgetMs = options?.timeBudgetMs ?? 350;
  const deadlineMs = Date.now() + Math.max(10, timeBudgetMs);
  const design = options?.design ?? parseVerilog(source);
  const diagnostics: HdlVerificationDiagnostic[] = [];
  const emittedKeys = new Set<string>();
  const finalIntervals = new Map<string, NumericalInterval>();
  const finalLogic = new Map<string, Set<LogicVal>>();
  const finalKnownBits = new Map<string, KnownBitsValue>();
  const allCegarOutcomes: CegarRefinementOutcome[] = [];
  let totalBlocks = 0;
  let totalEdges = 0;

  const emit = (diag: HdlVerificationDiagnostic): void => {
    const key = `${diag.code}:${diag.moduleName}:${diag.signalName ?? ""}:${diag.line}:${diag.message}`;
    if (emittedKeys.has(key)) return;
    emittedKeys.add(key);
    diagnostics.push(diag);
  };

  for (const mod of design.modules) {
    if (Date.now() >= deadlineMs) break;
    const { blockCount, edgeCount, intervals, logicEnv, knownBits, cegarOutcomes } = verifySingleModule(
      mod,
      source,
      options,
      deadlineMs,
      emit,
    );
    totalBlocks += blockCount;
    totalEdges += edgeCount;
    for (const [k, v] of intervals.entries()) {
      finalIntervals.set(k, v);
    }
    for (const [k, v] of logicEnv.entries()) {
      finalLogic.set(k, new Set(v.values));
    }
    for (const [k, v] of knownBits.entries()) {
      finalKnownBits.set(k, v);
    }
    allCegarOutcomes.push(...cegarOutcomes);
  }

  return {
    verified: diagnostics.length === 0,
    moduleNames: design.modules.map((m) => m.name),
    diagnostics,
    signalIntervals: finalIntervals,
    signalLogic: finalLogic,
    knownBits: finalKnownBits,
    cegarOutcomes: allCegarOutcomes,
    cfgSummary: {
      blockCount: totalBlocks,
      edgeCount: totalEdges,
    },
  };
}

function verifySingleModule(
  mod: VerilogModule,
  source: string,
  options: HdlVerificationOptions | undefined,
  deadlineMs: number,
  emit: (diag: HdlVerificationDiagnostic) => void,
): {
  blockCount: number;
  edgeCount: number;
  intervals: Map<string, NumericalInterval>;
  logicEnv: Map<string, FourValLattice>;
  knownBits: Map<string, KnownBitsValue>;
  cegarOutcomes: CegarRefinementOutcome[];
} {
  const signals = new Map<string, SignalInfo>();

  // 1. Collect signal declarations (ports, nets, parameters)
  for (const port of mod.ports.values()) {
    const isReg = port.netKind === "reg";
    signals.set(port.name, {
      name: port.name,
      width: rangeWidth(port.range),
      signed: port.signed ?? false,
      isOutput: port.direction === "output" || port.direction === "inout",
      isInput: port.direction === "input" || port.direction === "inout",
      isReg,
      isWire: !isReg,
      isParam: false,
      hasInitialValue: false,
    });
  }

  for (const net of mod.nets.values()) {
    const existing = signals.get(net.name);
    const width = net.kind === "integer" ? 32 : rangeWidth(net.range);
    const signed = net.signed ?? net.kind === "integer";
    signals.set(net.name, {
      name: net.name,
      width: existing && !net.range && net.kind !== "integer" ? existing.width : width,
      signed: existing ? existing.signed || signed : signed,
      isOutput: existing?.isOutput ?? false,
      isInput: existing?.isInput ?? false,
      isReg: net.kind === "reg" || net.kind === "integer",
      isWire: net.kind === "wire" || net.kind === "tri",
      isParam: net.kind === "parameter" || net.kind === "localparam",
      hasInitialValue: net.initialValue !== undefined,
    });
  }

  for (const param of mod.parameters.values()) {
    signals.set(param.name, {
      name: param.name,
      width: param.range ? rangeWidth(param.range) : 32,
      signed: false,
      isOutput: false,
      isInput: false,
      isReg: false,
      isWire: false,
      isParam: true,
      hasInitialValue: true,
    });
  }

  // Track which signals are driven anywhere in the module
  const drivenSignals = new Set<string>();
  for (const item of mod.items) {
    if (item.kind === "assign") {
      const target = extractTargetName(item.lhs);
      if (target) drivenSignals.add(target);
    } else if (item.kind === "always" || item.kind === "initial") {
      const assigned = new Map<string, SourceSpan>();
      collectAssignedTargets(item.body, assigned);
      for (const name of assigned.keys()) drivenSignals.add(name);
    } else if (item.kind === "gate" && item.ports.length > 0) {
      const target = extractTargetName(item.ports[0]!);
      if (target) drivenSignals.add(target);
    }
  }

  // 2. Initialize abstract states (4-value lattice, interval environment, KnownBitsEnv)
  let logicEnv = new Map<string, FourValLattice>();
  let baseIntervals = new IntervalEnvironment();
  const kbDomain = new KnownBitsDomain(64);
  let baseKnownBits = kbDomain.top();

  for (const info of signals.values()) {
    // 4-value logic initialization
    if (options?.inputLogic?.[info.name]) {
      logicEnv.set(info.name, new FourValLattice(options.inputLogic[info.name]!));
    } else if (info.isInput || info.isParam) {
      logicEnv.set(info.name, FourValLattice.BINARY);
    } else if (info.isWire) {
      // Undriven wire floats at Z; driven wire starts as BINARY until continuous assign evaluates
      logicEnv.set(info.name, drivenSignals.has(info.name) ? FourValLattice.BINARY : FourValLattice.Z);
    } else if (info.isReg) {
      // Uninitialized reg with no driver starts as X; driven sequential reg starts as BINARY
      // unless explicitly assigned X/Z or never assigned before read.
      logicEnv.set(info.name, info.hasInitialValue ? FourValLattice.BINARY : FourValLattice.X);
    } else {
      logicEnv.set(info.name, FourValLattice.BINARY);
    }

    // Interval & KnownBits initialization
    const w = Math.max(1, Math.min(64, info.width));
    if (options?.inputIntervals?.[info.name]) {
      const b = options.inputIntervals[info.name]!;
      const iv = new NumericalInterval(b.low, b.high);
      baseIntervals = baseIntervals.set(info.name, iv);
      const narrowed = KnownBitsValue.top(w).meetWithInterval(iv, info.signed);
      baseKnownBits = baseKnownBits.set(info.name, narrowed.isBottom() ? KnownBitsValue.top(w) : narrowed);
    } else {
      baseIntervals = baseIntervals.set(info.name, signalDomainInterval(info.width, info.signed));
      baseKnownBits = baseKnownBits.set(info.name, KnownBitsValue.top(w));
    }
  }

  // Evaluate parameter values & net initializers
  let baseState = new ReducedProductState(
    baseIntervals,
    productDomain.top().octagon,
    new Map(),
    new Map(),
    false,
    productDomain.top().tvpi,
    productDomain.top().memory,
    baseKnownBits,
    TypestateState.top(),
  );

  const checkShiftCallback = (
    span: SourceSpan,
    lhsIv: NumericalInterval,
    rhsIv: NumericalInterval,
    width: number,
    isLeft: boolean,
    signed: boolean,
  ): void => {
    const res = checkShiftUB(lhsIv, rhsIv, width, isLeft, signed);
    if (res.mayBeUB) {
      emit({
        code: "HDL_SHIFT_UB",
        severity: "error",
        message: `Shift undefined behavior in module '${mod.name}': ${res.reason ?? "invalid shift count"}.`,
        moduleName: mod.name,
        line: span.line,
        column: span.column,
        startOffset: span.startOffset,
        endOffset: span.endOffset,
      });
    }
  };

  let cegarCheckedLines = new Set<string>();

  const checkWidthTruncation = (
    targetName: string,
    rhsIv: NumericalInterval,
    rhsKb: KnownBitsValue | undefined,
    span: SourceSpan,
  ): void => {
    if (cegarCheckedLines.has(`${span.line}:${targetName}`)) return;
    const info = signals.get(targetName);
    if (!info || info.isParam) return;
    if (rhsKb && knownBitsFitsTarget(rhsKb, info.width, info.signed)) {
      return;
    }
    let effectiveIv = rhsIv;
    if (rhsKb && !rhsKb.isBottom()) {
      const kbIv = rhsKb.toNumericalInterval(info.signed);
      if (!kbIv.isBottom() && !effectiveIv.isBottom()) {
        const met = effectiveIv.meet(kbIv);
        if (!met.isBottom()) {
          effectiveIv = met;
        }
      } else if (effectiveIv.isTop() && !kbIv.isBottom()) {
        effectiveIv = kbIv;
      }
    }
    const spec = bitWidthSpec(info.width, info.signed);
    const ov = checkIntegerOverflow(effectiveIv, spec);
    if (ov.mayOverflow) {
      emit({
        code: "HDL_BITWIDTH_TRUNCATION",
        severity: ov.definiteOverflow ? "error" : "warning",
        message: `Bit-width truncation assigning interval [${effectiveIv.low}, ${effectiveIv.high}] to ${info.width}-bit ${info.signed ? "signed" : "unsigned"} signal '${targetName}' (representable range [${ov.minAllowed}, ${ov.maxAllowed}]).`,
        moduleName: mod.name,
        signalName: targetName,
        line: span.line,
        column: span.column,
        startOffset: span.startOffset,
        endOffset: span.endOffset,
      });
    }
  };

  const onBranchXZ = (span: SourceSpan, desc: string): void => {
    emit({
      code: "HDL_X_PROPAGATION",
      severity: "error",
      message: `4-value X/Z propagation into branch condition in module '${mod.name}': ${desc}.`,
      moduleName: mod.name,
      line: span.line,
      column: span.column,
      startOffset: span.startOffset,
      endOffset: span.endOffset,
    });
  };

  const onAssignXZ = (targetName: string, val: FourValLattice, span: SourceSpan): void => {
    const info = signals.get(targetName);
    if (info?.isOutput) {
      emit({
        code: "HDL_X_PROPAGATION",
        severity: "error",
        message: `4-value X/Z propagation into output port '${targetName}' in module '${mod.name}' (abstract state ${val.toString()}).`,
        moduleName: mod.name,
        signalName: targetName,
        line: span.line,
        column: span.column,
        startOffset: span.startOffset,
        endOffset: span.endOffset,
      });
    }
  };

  for (const param of mod.parameters.values()) {
    const iv = evalExprInterval(param.value, baseState, signals, checkShiftCallback);
    const kb = evalExprKnownBits(param.value, baseState.knownBits, baseState.intervals, signals);
    baseState = updateProductState(baseState, param.name, iv, kb);
    logicEnv.set(param.name, evalExprFourVal(param.value, logicEnv, onBranchXZ));
  }

  for (const net of mod.nets.values()) {
    if (net.initialValue) {
      const iv = evalExprInterval(net.initialValue, baseState, signals, checkShiftCallback);
      const kb = evalExprKnownBits(net.initialValue, baseState.knownBits, baseState.intervals, signals);
      checkWidthTruncation(net.name, iv, kb, net.span);
      baseState = updateProductState(baseState, net.name, iv, kb);
      const lv = evalExprFourVal(net.initialValue, logicEnv, onBranchXZ);
      logicEnv.set(net.name, lv);
      if (lv.containsXZ()) onAssignXZ(net.name, lv, net.span);
    }
  }

  // For sequential always blocks (posedge/negedge), pre-seed registers driven by sequential
  // blocks as BINARY unless they are explicitly assigned X/Z, so normal DFFs don't false-positive.
  for (const item of mod.items) {
    if (item.kind === "always" && !isCombinationalAlways(item, source)) {
      const assigned = new Map<string, SourceSpan>();
      collectAssignedTargets(item.body, assigned);
      for (const name of assigned.keys()) {
        const info = signals.get(name);
        if (info?.isReg && !options?.inputLogic?.[name]) {
          logicEnv.set(name, FourValLattice.BINARY);
        }
      }
    }
  }

  const isExpired = (): boolean => Date.now() >= deadlineMs;
  const maxAlwaysStmts = options?.maxAlwaysStatements ?? 150;
  const maxAlwaysCfgBlocks = options?.maxAlwaysCfgBlocks ?? 120;

  // 3. Evaluate continuous assignments (`assign`) and gate primitives (fixed-point 2 passes for dependencies)
  for (let pass = 0; pass < 2; pass++) {
    if (isExpired()) break;
    let itemIdx = 0;
    for (const item of mod.items) {
      if ((itemIdx++ & 31) === 0 && isExpired()) break;
      if (item.kind === "assign") {
        const targetName = extractTargetName(item.lhs);
        const rhsIv = evalExprInterval(item.rhs, baseState, signals, pass === 0 ? checkShiftCallback : undefined);
        const rhsKb = evalExprKnownBits(item.rhs, baseState.knownBits, baseState.intervals, signals);
        if (targetName) {
          if (pass === 1) checkWidthTruncation(targetName, rhsIv, rhsKb, item.span);
          const info = signals.get(targetName);
          const targetW = Math.max(1, Math.min(64, info ? info.width : 32));
          const storedKb = rhsKb.zeroExtend(targetW);
          baseState = updateProductState(baseState, targetName, rhsIv, storedKb);
          const rhsLogic = evalExprFourVal(item.rhs, logicEnv, pass === 1 ? onBranchXZ : undefined);
          logicEnv.set(targetName, rhsLogic);
          if (pass === 1 && rhsLogic.containsXZ()) {
            onAssignXZ(targetName, rhsLogic, item.span);
          }
        }
      } else if (item.kind === "gate" && item.ports.length >= 2) {
        const targetName = extractTargetName(item.ports[0]!);
        if (targetName) {
          let acc = evalExprFourVal(item.ports[1]!, logicEnv);
          for (let p = 2; p < item.ports.length; p++) {
            const nextVal = evalExprFourVal(item.ports[p]!, logicEnv);
            if (item.gateType === "and" || item.gateType === "nand") acc = FourValLattice.and(acc, nextVal);
            else if (item.gateType === "or" || item.gateType === "nor") acc = FourValLattice.or(acc, nextVal);
            else if (item.gateType === "xor" || item.gateType === "xnor") acc = FourValLattice.xor(acc, nextVal);
            else acc = acc.join(nextVal);
          }
          if (
            item.gateType === "not" ||
            item.gateType === "nand" ||
            item.gateType === "nor" ||
            item.gateType === "xnor"
          ) {
            acc = FourValLattice.not(acc);
          }
          logicEnv.set(targetName, acc);
          if (pass === 1 && acc.containsXZ()) {
            onAssignXZ(targetName, acc, item.span);
          }
        }
      }
    }
  }

  // 3b. Level 2 Counter/FSM CHC CEGAR verification (`runCegarRefinement`)
  const cegarResult =
    !isExpired() && signals.size <= 128
      ? verifyVerilogCountersCegar(mod, source, signals, baseState, emit)
      : { outcomes: [], checkedLines: new Set<string>() };
  cegarCheckedLines = cegarResult.checkedLines;

  // 3c. Hardware Bus / FIFO / Reset Typestate Protocol checking (`HDL_BUS_PROTOCOL`)
  if (!isExpired()) {
    verifyVerilogBusProtocols(mod, signals, drivenSignals, emit);
  }

  // 4. Analyze procedural `always` and `initial` blocks
  let blockCount = 0;
  let edgeCount = 0;

  for (const item of mod.items) {
    if (item.kind !== "always" && item.kind !== "initial") continue;
    if (isExpired()) break;

    // 4a. Unintended Latch Inference Check for combinational always blocks
    if (item.kind === "always" && isCombinationalAlways(item, source)) {
      const allAssigned = new Map<string, SourceSpan>();
      collectAssignedTargets(item.body, allAssigned);
      const mustAssigned = computeMustAssigned(item.body);

      for (const [sigName, span] of allAssigned.entries()) {
        if (!mustAssigned.has(sigName)) {
          emit({
            code: "HDL_INFERRED_LATCH",
            severity: "warning",
            message: `Unintended latch inferred for signal '${sigName}' in combinational always block of module '${mod.name}': signal is not assigned on all control-flow paths (missing else branch or case default).`,
            moduleName: mod.name,
            signalName: sigName,
            line: span.line,
            column: span.column,
            startOffset: span.startOffset,
            endOffset: span.endOffset,
          });
        }
      }
    }

    const stmtCount = countVerilogStmts(item.body, maxAlwaysStmts + 1);
    if (stmtCount > maxAlwaysStmts || isExpired()) {
      continue;
    }

    // 4b. CFG-based Interval + KnownBits Abstract Interpretation via GenericCFG + FixpointSolver
    const cfg = new GenericCFG();
    const entry = cfg.createBlock("proc_entry");
    const exitId = lowerStmtToCfg(cfg, item.body, entry.id);
    cfg.exitBlockIds.add(exitId);
    blockCount += cfg.blocks.size;
    edgeCount += cfg.edges.length;

    if (cfg.blocks.size <= maxAlwaysCfgBlocks && !isExpired()) {
      const transferFn = (
        inst: CFGInstruction,
        inState: ReducedProductState,
        _collector: (check: RTECheckResult) => void,
      ): ReducedProductState => {
        if (isExpired()) return inState;
        const hdlMeta = inst.metadata?.["hdlMeta"] as HdlAssignMeta | HdlCondMeta | undefined;
        if (!hdlMeta) return inState;
        if (hdlMeta.kind === "assign") {
          const rhsIv = evalExprInterval(hdlMeta.rhs, inState, signals, checkShiftCallback);
          const rhsKb = evalExprKnownBits(hdlMeta.rhs, inState.knownBits, inState.intervals, signals);
          checkWidthTruncation(hdlMeta.targetName, rhsIv, rhsKb, hdlMeta.span);
          const info = signals.get(hdlMeta.targetName);
          const storedIv = info ? checkIntegerOverflow(rhsIv, bitWidthSpec(info.width, info.signed)).clamped : rhsIv;
          const targetW = Math.max(1, Math.min(64, info ? info.width : 32));
          const storedKb = rhsKb.zeroExtend(targetW);
          return updateProductState(inState, hdlMeta.targetName, storedIv, storedKb);
        }
        if (hdlMeta.kind === "cond") {
          evalExprInterval(hdlMeta.expr, inState, signals, checkShiftCallback);
        }
        return inState;
      };

      const edgeTransferFn = (_edge: CFGEdge, outState: ReducedProductState): ReducedProductState => outState;

      const solver = new FixpointSolver(
        cfg,
        transferFn,
        [-1, 0, 1, 7, 8, 15, 16, 31, 32, 255, 256],
        10,
        edgeTransferFn,
      );
      const summary = solver.solve(baseState);
      const exitState = summary.blockExitStates.get(exitId);
      if (exitState && !exitState.isBottom()) {
        baseState = exitState;
      }
    }

    // 4c. 4-Value Logic Lattice Propagation through procedural body
    if (!isExpired()) {
      logicEnv = propagateFourValStmt(item.body, logicEnv, onBranchXZ, onAssignXZ);
    }
  }

  // 5. Re-propagate continuous assignments that read outputs of procedural blocks
  if (!isExpired()) {
    let reIdx = 0;
    for (const item of mod.items) {
      if ((reIdx++ & 31) === 0 && isExpired()) break;
      if (item.kind === "assign") {
        const targetName = extractTargetName(item.lhs);
        if (targetName) {
          const rhsLogic = evalExprFourVal(item.rhs, logicEnv, onBranchXZ);
          logicEnv.set(targetName, rhsLogic);
          if (rhsLogic.containsXZ()) {
            onAssignXZ(targetName, rhsLogic, item.span);
          }
        }
      }
    }
  }

  // Export final intervals & KnownBits maps
  const finalIntervals = new Map<string, NumericalInterval>();
  const finalKnownBits = new Map<string, KnownBitsValue>();
  for (const name of signals.keys()) {
    finalIntervals.set(name, baseState.intervals.get(name));
    finalKnownBits.set(name, baseState.knownBits.get(name));
  }

  return {
    blockCount,
    edgeCount,
    intervals: finalIntervals,
    logicEnv,
    knownBits: finalKnownBits,
    cegarOutcomes: cegarResult.outcomes,
  };
}

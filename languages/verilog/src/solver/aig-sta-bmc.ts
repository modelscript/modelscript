// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Structurally-Hashed And-Inverter Graph (AIG), Static Timing Analysis (STA),
 * Tseitin CNF + DPLL SAT Equivalence Checking, and Bounded Model Checking (BMC)
 * for IEEE 1364 Verilog designs.
 */

import type {
  VerilogAlwaysItem,
  VerilogDesign,
  VerilogExpr,
  VerilogGateItem,
  VerilogModule,
  VerilogStmt,
} from "../types.js";
import { LogicVector } from "./logic4.js";

// ── AIG Core Types ─────────────────────────────────────────────────────────

/** Constant-0 AIG literal (`(0 << 1) | 0`). */
export const AIG_CONST_0 = 0;
/** Constant-1 AIG literal (`(0 << 1) | 1`). */
export const AIG_CONST_1 = 1;

export type AigNodeKind = "const0" | "pi" | "latch" | "and";

export interface AigNode {
  id: number;
  kind: AigNodeKind;
  /** Optional debug/signal name for PIs, latches, and named AND nodes. */
  name?: string | undefined;
  /** Left AIG literal (`(nodeId << 1) | inverted`) for `"and"` nodes. */
  fanin0?: number | undefined;
  /** Right AIG literal (`(nodeId << 1) | inverted`) for `"and"` nodes. */
  fanin1?: number | undefined;
}

export interface AigPortVector {
  name: string;
  width: number;
  lsbOffset: number;
  lits: number[];
}

export interface AigLatch {
  name: string;
  signalName: string;
  bitIndex: number;
  /** Latch output AIG literal (`(qNodeId << 1) | 0`). */
  q: number;
  /** Next-state AIG literal driving the D input. */
  d: number;
  /** Clock AIG literal (primary input or net). */
  clk: number;
  /** Optional reset AIG literal if detected in sensitivity or `if (rst)`. */
  rst: number | undefined;
  /** Clock edge polarity. */
  edge: "posedge" | "negedge";
  /** Initial 2-state bit value (`0` or `1`). */
  init: 0 | 1;
}

export interface VerilogAig {
  topModuleName: string;
  nodes: AigNode[];
  primaryInputs: AigPortVector[];
  primaryOutputs: AigPortVector[];
  latches: AigLatch[];
  /** Bit-vectors `[bit0, bit1, ...]` of AIG literals for every flattened signal. */
  signals: Map<string, number[]>;
  /** Signal LSB offsets by flattened signal name. */
  lsbOffsets: Map<string, number>;
  /** Signal widths by flattened signal name. */
  signalWidths: Map<string, number>;
  /** Map from AIG node ID to signal names associated with that node. */
  nodeSignalNames: Map<number, string[]>;
  andCount: number;
  piCount: number;
  poCount: number;
  latchCount: number;
}

export interface VerilogAigOptions {
  topModule?: string | undefined;
}

// ── STA Types ──────────────────────────────────────────────────────────────

export interface VerilogStaOptions {
  topModule?: string | undefined;
  gateDelayPs?: number | undefined;
  wireDelayPs?: number | undefined;
  clockPeriodPs?: number | undefined;
  setupTimePs?: number | undefined;
  /** SDF-lite back-annotated interconnect delays (ps) keyed by signal/net name. */
  netDelaysPs?: Record<string, number> | undefined;
}

export interface VerilogStaResult {
  topModuleName: string;
  clockPeriodPs: number;
  setupTimePs: number;
  gateDelayPs: number;
  wireDelayPs: number;
  /** Arrival time (ps) per timing endpoint / signal name. */
  arrivalPs: Record<string, number>;
  /** Required time (ps) per timing endpoint / signal name. */
  requiredPs: Record<string, number>;
  /** Slack (`requiredPs - arrivalPs`) per timing endpoint / signal name. */
  slackPs: Record<string, number>;
  /** Worst slack across all endpoints (negative if violated, >= 0 if met). */
  worstSlackPs: number;
  /** Worst negative slack (`min(0, worstSlackPs)`). */
  worstNegativeSlackPs: number;
  /** Sum of all negative endpoint slacks (`<= 0`). */
  totalNegativeSlackPs: number;
  /** Maximum arrival time (ps) across all timing endpoints. */
  maxArrivalPs: number;
  /** True iff `worstSlackPs >= 0` (`maxArrivalPs <= clockPeriodPs - setupTimePs`). */
  timingMet: boolean;
  /** Ordered list of signal/node names along the worst-arrival path. */
  criticalPath: string[];
}

// ── Equivalence & BMC Types ────────────────────────────────────────────────

export interface VerilogEquivalenceOptions {
  topModuleA?: string | undefined;
  topModuleB?: string | undefined;
}

export interface EquivalenceResult {
  equivalent: boolean;
  counterexample?: Record<string, number> | undefined;
}

export interface VerilogBmcOptions {
  topModule?: string | undefined;
  maxCycles?: number | undefined;
  /** Signal expected to remain non-zero / `1` on every cycle. */
  propertySignal?: string | undefined;
  /** Signal expected to remain `0` on every cycle. */
  forbiddenSignal?: string | undefined;
  /** Optional constant input assumptions applied on every unrolled cycle. */
  assumptions?: Record<string, number> | undefined;
}

export interface BmcResult {
  holds: boolean;
  depthChecked: number;
  counterexampleTrace?: Array<Record<string, number>> | undefined;
}

// ── AIG Builder with Structural Hashing (Strashing) ────────────────────────

export function aigNot(lit: number): number {
  return lit ^ 1;
}

export function aigIsInv(lit: number): boolean {
  return (lit & 1) === 1;
}

export function aigNodeId(lit: number): number {
  return lit >>> 1;
}

class AigGraphBuilder {
  readonly nodes: AigNode[] = [{ id: 0, kind: "const0", name: "1'b0" }];
  private readonly strashTable = new Map<string, number>();
  readonly nodeSignalNames = new Map<number, string[]>();
  andCount = 0;
  piCount = 0;
  latchCount = 0;

  createPi(name: string): number {
    const id = this.nodes.length;
    this.nodes.push({ id, kind: "pi", name });
    this.piCount += 1;
    this.tagNode(id, name);
    return id << 1;
  }

  createLatchNode(name: string): number {
    const id = this.nodes.length;
    this.nodes.push({ id, kind: "latch", name });
    this.latchCount += 1;
    this.tagNode(id, name);
    return id << 1;
  }

  tagNode(nodeId: number, signalName: string): void {
    if (nodeId === 0) return;
    let list = this.nodeSignalNames.get(nodeId);
    if (!list) {
      list = [];
      this.nodeSignalNames.set(nodeId, list);
    }
    if (!list.includes(signalName)) {
      list.push(signalName);
    }
  }

  tagVector(lits: number[], signalName: string): void {
    for (const lit of lits) {
      this.tagNode(aigNodeId(lit), signalName);
    }
  }

  and(a: number, b: number): number {
    if (a === AIG_CONST_0 || b === AIG_CONST_0) return AIG_CONST_0;
    if (a === AIG_CONST_1) return b;
    if (b === AIG_CONST_1) return a;
    if (a === b) return a;
    if (a === aigNot(b)) return AIG_CONST_0;

    const f0 = a < b ? a : b;
    const f1 = a < b ? b : a;
    const key = `${f0}:${f1}`;
    const cached = this.strashTable.get(key);
    if (cached !== undefined) return cached;

    const id = this.nodes.length;
    this.nodes.push({ id, kind: "and", fanin0: f0, fanin1: f1 });
    this.andCount += 1;
    const lit = id << 1;
    this.strashTable.set(key, lit);
    return lit;
  }

  or(a: number, b: number): number {
    return aigNot(this.and(aigNot(a), aigNot(b)));
  }

  xor(a: number, b: number): number {
    const aNotB = this.and(a, aigNot(b));
    const notAB = this.and(aigNot(a), b);
    return this.or(aNotB, notAB);
  }

  xnor(a: number, b: number): number {
    return aigNot(this.xor(a, b));
  }

  mux(sel: number, tVal: number, fVal: number): number {
    if (sel === AIG_CONST_1) return tVal;
    if (sel === AIG_CONST_0) return fVal;
    if (tVal === fVal) return tVal;
    const tBranch = this.and(sel, tVal);
    const fBranch = this.and(aigNot(sel), fVal);
    return this.or(tBranch, fBranch);
  }

  // Vector operations (LSB-first bit arrays)

  constVector(val: number, width: number): number[] {
    const out: number[] = new Array<number>(width);
    const big = BigInt(Math.trunc(val));
    for (let i = 0; i < width; i++) {
      out[i] = ((big >> BigInt(i)) & 1n) === 1n ? AIG_CONST_1 : AIG_CONST_0;
    }
    return out;
  }

  logicVectorToAig(vec: LogicVector): number[] {
    return vec.bits.map((b) => (b === "1" ? AIG_CONST_1 : AIG_CONST_0));
  }

  resize(bits: number[], width: number): number[] {
    if (bits.length === width) return [...bits];
    const out: number[] = new Array<number>(width);
    for (let i = 0; i < width; i++) {
      out[i] = i < bits.length ? bits[i]! : AIG_CONST_0;
    }
    return out;
  }

  vecNot(bits: number[]): number[] {
    return bits.map(aigNot);
  }

  orReduce(bits: number[]): number {
    let acc = AIG_CONST_0;
    for (const b of bits) acc = this.or(acc, b);
    return acc;
  }

  andReduce(bits: number[]): number {
    let acc = AIG_CONST_1;
    for (const b of bits) acc = this.and(acc, b);
    return acc;
  }

  xorReduce(bits: number[]): number {
    let acc = AIG_CONST_0;
    for (const b of bits) acc = this.xor(acc, b);
    return acc;
  }

  vecBitwise(op: "&" | "|" | "^" | "~^" | "^~", a: number[], b: number[]): number[] {
    const w = Math.max(a.length, b.length);
    const la = this.resize(a, w);
    const lb = this.resize(b, w);
    const out: number[] = new Array<number>(w);
    for (let i = 0; i < w; i++) {
      const ba = la[i]!;
      const bb = lb[i]!;
      if (op === "&") out[i] = this.and(ba, bb);
      else if (op === "|") out[i] = this.or(ba, bb);
      else if (op === "^") out[i] = this.xor(ba, bb);
      else out[i] = this.xnor(ba, bb);
    }
    return out;
  }

  vecAdd(a: number[], b: number[], cinInit: number = AIG_CONST_0): number[] {
    const w = Math.max(a.length, b.length);
    const la = this.resize(a, w);
    const lb = this.resize(b, w);
    const out: number[] = new Array<number>(w);
    let cin = cinInit;
    for (let i = 0; i < w; i++) {
      const ba = la[i]!;
      const bb = lb[i]!;
      const axb = this.xor(ba, bb);
      out[i] = this.xor(axb, cin);
      cin = this.or(this.and(ba, bb), this.and(cin, axb));
    }
    return out;
  }

  vecSub(a: number[], b: number[]): number[] {
    const w = Math.max(a.length, b.length);
    const la = this.resize(a, w);
    const lb = this.vecNot(this.resize(b, w));
    return this.vecAdd(la, lb, AIG_CONST_1);
  }

  vecNeg(a: number[]): number[] {
    return this.vecAdd(this.vecNot(a), this.constVector(1, a.length), AIG_CONST_0);
  }

  vecMul(a: number[], b: number[]): number[] {
    const w = Math.max(a.length, b.length);
    const la = this.resize(a, w);
    const lb = this.resize(b, w);
    let acc = this.constVector(0, w);
    for (let i = 0; i < w; i++) {
      const bi = lb[i]!;
      if (bi === AIG_CONST_0) continue;
      const partial: number[] = new Array<number>(w);
      for (let k = 0; k < w; k++) {
        partial[k] = k >= i ? this.and(la[k - i]!, bi) : AIG_CONST_0;
      }
      acc = this.vecAdd(acc, partial);
    }
    return acc;
  }

  vecEqual(a: number[], b: number[]): number {
    const w = Math.max(a.length, b.length);
    const la = this.resize(a, w);
    const lb = this.resize(b, w);
    let eq = AIG_CONST_1;
    for (let i = 0; i < w; i++) {
      eq = this.and(eq, this.xnor(la[i]!, lb[i]!));
    }
    return eq;
  }

  /** Unsigned `a < b` via ripple borrow-out of `a - b`. */
  vecLessThan(a: number[], b: number[]): number {
    const w = Math.max(a.length, b.length);
    const la = this.resize(a, w);
    const lb = this.resize(b, w);
    let borrow = AIG_CONST_0;
    for (let i = 0; i < w; i++) {
      const ba = la[i]!;
      const bb = lb[i]!;
      // borrow_out = (~a & b) | ((~a | b) & borrow_in)
      const notA = aigNot(ba);
      borrow = this.or(this.and(notA, bb), this.and(this.or(notA, bb), borrow));
    }
    return borrow;
  }

  vecShiftLeft(a: number[], sh: number[]): number[] {
    const w = a.length;
    let cur = [...a];
    const maxShiftBits = Math.min(sh.length, 6);
    for (let bitIdx = 0; bitIdx < maxShiftBits; bitIdx++) {
      const sBit = sh[bitIdx]!;
      if (sBit === AIG_CONST_0) continue;
      const shiftAmt = 1 << bitIdx;
      const shifted: number[] = new Array<number>(w);
      for (let i = 0; i < w; i++) {
        shifted[i] = i >= shiftAmt ? cur[i - shiftAmt]! : AIG_CONST_0;
      }
      cur = this.vecMux(sBit, shifted, cur);
    }
    // If any upper shift bit above 2^maxShiftBits is 1, or shift >= w, result is 0
    if (sh.length > maxShiftBits) {
      let overflow = AIG_CONST_0;
      for (let j = maxShiftBits; j < sh.length; j++) {
        overflow = this.or(overflow, sh[j]!);
      }
      cur = this.vecMux(overflow, this.constVector(0, w), cur);
    }
    return cur;
  }

  vecShiftRight(a: number[], sh: number[]): number[] {
    const w = a.length;
    let cur = [...a];
    const maxShiftBits = Math.min(sh.length, 6);
    for (let bitIdx = 0; bitIdx < maxShiftBits; bitIdx++) {
      const sBit = sh[bitIdx]!;
      if (sBit === AIG_CONST_0) continue;
      const shiftAmt = 1 << bitIdx;
      const shifted: number[] = new Array<number>(w);
      for (let i = 0; i < w; i++) {
        shifted[i] = i + shiftAmt < w ? cur[i + shiftAmt]! : AIG_CONST_0;
      }
      cur = this.vecMux(sBit, shifted, cur);
    }
    if (sh.length > maxShiftBits) {
      let overflow = AIG_CONST_0;
      for (let j = maxShiftBits; j < sh.length; j++) {
        overflow = this.or(overflow, sh[j]!);
      }
      cur = this.vecMux(overflow, this.constVector(0, w), cur);
    }
    return cur;
  }

  vecMux(sel: number, tVec: number[], fVec: number[]): number[] {
    const w = Math.max(tVec.length, fVec.length);
    const lt = this.resize(tVec, w);
    const lf = this.resize(fVec, w);
    const out: number[] = new Array<number>(w);
    for (let i = 0; i < w; i++) {
      out[i] = this.mux(sel, lt[i]!, lf[i]!);
    }
    return out;
  }

  /** Mux tree to read `vec[idxBits]` dynamically. */
  vecDynamicIndex(vec: number[], idxBits: number[], lsbOffset: number): number {
    const constIdx = this.tryConstInt(idxBits);
    if (constIdx !== null) {
      const pos = constIdx - lsbOffset;
      return pos >= 0 && pos < vec.length ? vec[pos]! : AIG_CONST_0;
    }
    // Build mux tree over bit positions 0..vec.length-1
    let res = AIG_CONST_0;
    for (let i = 0; i < vec.length; i++) {
      const targetIdxVec = this.constVector(i + lsbOffset, Math.max(idxBits.length, 1));
      const match = this.vecEqual(idxBits, targetIdxVec);
      res = this.mux(match, vec[i]!, res);
    }
    return res;
  }

  tryConstInt(bits: number[]): number | null {
    let val = 0;
    for (let i = bits.length - 1; i >= 0; i--) {
      const b = bits[i]!;
      if (b !== AIG_CONST_0 && b !== AIG_CONST_1) return null;
      val = (val << 1) | (b === AIG_CONST_1 ? 1 : 0);
    }
    return val >>> 0;
  }
}

// ── Design Flattening & AIG Lowering ───────────────────────────────────────

interface AigScope {
  prefix: string;
  mod: VerilogModule;
  signalNames: Map<string, string>; // localName -> fullName
  params: Map<string, LogicVector>;
}

type FlatCombItem =
  | { kind: "assign"; scope: AigScope; lhs: VerilogExpr; rhs: VerilogExpr; reads: Set<string>; writes: Set<string> }
  | { kind: "gate"; scope: AigScope; item: VerilogGateItem; reads: Set<string>; writes: Set<string> }
  | { kind: "always_comb"; scope: AigScope; item: VerilogAlwaysItem; reads: Set<string>; writes: Set<string> }
  | {
      kind: "port_in";
      parentScope: AigScope;
      childFullName: string;
      parentExpr: VerilogExpr;
      reads: Set<string>;
      writes: Set<string>;
    }
  | {
      kind: "port_out";
      parentScope: AigScope;
      parentLhs: VerilogExpr;
      childFullName: string;
      reads: Set<string>;
      writes: Set<string>;
    };

interface FlatSeqItem {
  scope: AigScope;
  item: VerilogAlwaysItem;
}

function evalConstExprStatic(expr: VerilogExpr, params: Map<string, LogicVector>): LogicVector | null {
  switch (expr.kind) {
    case "number":
      return LogicVector.fromSizedLiteral(expr.base ?? "d", expr.digits, expr.width);
    case "identifier":
      return params.get(expr.name) ?? null;
    case "unary": {
      const v = evalConstExprStatic(expr.operand, params);
      if (!v) return null;
      const n = v.toUnsignedInt();
      if (n === undefined) return null;
      if (expr.op === "+") return v;
      if (expr.op === "-") return LogicVector.fromInt(-n, v.width);
      if (expr.op === "~") return LogicVector.fromInt(~n, v.width);
      return null;
    }
    case "binary": {
      const l = evalConstExprStatic(expr.left, params);
      const r = evalConstExprStatic(expr.right, params);
      if (!l || !r) return null;
      const lv = l.toUnsignedInt();
      const rv = r.toUnsignedInt();
      if (lv === undefined || rv === undefined) return null;
      const w = Math.max(l.width, r.width);
      switch (expr.op) {
        case "+":
          return LogicVector.fromInt(lv + rv, w);
        case "-":
          return LogicVector.fromInt(lv - rv, w);
        case "*":
          return LogicVector.fromInt(lv * rv, w);
        case "/":
          return rv === 0 ? LogicVector.fromInt(0, w) : LogicVector.fromInt(Math.trunc(lv / rv), w);
        case "%":
          return rv === 0 ? LogicVector.fromInt(0, w) : LogicVector.fromInt(lv % rv, w);
        case "&":
          return LogicVector.fromInt(lv & rv, w);
        case "|":
          return LogicVector.fromInt(lv | rv, w);
        case "^":
          return LogicVector.fromInt(lv ^ rv, w);
        case "<<":
        case "<<<":
          return LogicVector.fromInt(lv << rv, l.width);
        case ">>":
        case ">>>":
          return LogicVector.fromInt(lv >>> rv, l.width);
        default:
          return null;
      }
    }
    default:
      return null;
  }
}

function collectExprSignalReads(expr: VerilogExpr, scope: AigScope, out: Set<string>): void {
  switch (expr.kind) {
    case "number":
      return;
    case "identifier": {
      if (scope.params.has(expr.name)) return;
      const full = scope.signalNames.get(expr.name);
      if (full !== undefined) out.add(full);
      return;
    }
    case "index":
      collectExprSignalReads(expr.target, scope, out);
      collectExprSignalReads(expr.index, scope, out);
      return;
    case "slice":
      collectExprSignalReads(expr.target, scope, out);
      collectExprSignalReads(expr.msb, scope, out);
      collectExprSignalReads(expr.lsb, scope, out);
      return;
    case "unary":
      collectExprSignalReads(expr.operand, scope, out);
      return;
    case "binary":
      collectExprSignalReads(expr.left, scope, out);
      collectExprSignalReads(expr.right, scope, out);
      return;
    case "ternary":
      collectExprSignalReads(expr.condition, scope, out);
      collectExprSignalReads(expr.consequent, scope, out);
      collectExprSignalReads(expr.alternate, scope, out);
      return;
    case "concat":
      for (const el of expr.elements) collectExprSignalReads(el, scope, out);
      return;
    case "replicate":
      collectExprSignalReads(expr.count, scope, out);
      for (const el of expr.elements) collectExprSignalReads(el, scope, out);
      return;
    case "call":
      for (const a of expr.args) collectExprSignalReads(a, scope, out);
      return;
    case "member":
      collectExprSignalReads(expr.target, scope, out);
      return;
  }
}

function collectLValueSignalWrites(lhs: VerilogExpr, scope: AigScope, writes: Set<string>, reads: Set<string>): void {
  switch (lhs.kind) {
    case "identifier": {
      const full = scope.signalNames.get(lhs.name);
      if (full !== undefined) writes.add(full);
      return;
    }
    case "index":
      if (lhs.target.kind === "identifier") {
        const full = scope.signalNames.get(lhs.target.name);
        if (full !== undefined) writes.add(full);
      }
      collectExprSignalReads(lhs.index, scope, reads);
      return;
    case "slice":
      if (lhs.target.kind === "identifier") {
        const full = scope.signalNames.get(lhs.target.name);
        if (full !== undefined) writes.add(full);
      }
      collectExprSignalReads(lhs.msb, scope, reads);
      collectExprSignalReads(lhs.lsb, scope, reads);
      return;
    case "concat":
      for (const el of lhs.elements) collectLValueSignalWrites(el, scope, writes, reads);
      return;
    default:
      return;
  }
}

function collectStmtSignalDeps(stmt: VerilogStmt, scope: AigScope, reads: Set<string>, writes: Set<string>): void {
  switch (stmt.kind) {
    case "empty":
      return;
    case "block":
      for (const s of stmt.statements) collectStmtSignalDeps(s, scope, reads, writes);
      return;
    case "blocking_assign":
    case "nonblocking_assign":
      collectExprSignalReads(stmt.rhs, scope, reads);
      collectLValueSignalWrites(stmt.lhs, scope, writes, reads);
      return;
    case "if":
      collectExprSignalReads(stmt.condition, scope, reads);
      collectStmtSignalDeps(stmt.consequent, scope, reads, writes);
      if (stmt.alternate) collectStmtSignalDeps(stmt.alternate, scope, reads, writes);
      return;
    case "case":
      collectExprSignalReads(stmt.expression, scope, reads);
      for (const ci of stmt.items) {
        for (const p of ci.patterns) collectExprSignalReads(p, scope, reads);
        collectStmtSignalDeps(ci.statement, scope, reads, writes);
      }
      return;
    case "for":
      collectStmtSignalDeps(stmt.init, scope, reads, writes);
      collectExprSignalReads(stmt.condition, scope, reads);
      collectStmtSignalDeps(stmt.update, scope, reads, writes);
      collectStmtSignalDeps(stmt.body, scope, reads, writes);
      return;
  }
}

function evalExprToAig(
  expr: VerilogExpr,
  scope: AigScope,
  builder: AigGraphBuilder,
  env: Map<string, number[]>,
  lsbOffsets: Map<string, number>,
): number[] {
  switch (expr.kind) {
    case "number": {
      const vec = LogicVector.fromSizedLiteral(expr.base ?? "d", expr.digits, expr.width);
      return builder.logicVectorToAig(vec);
    }
    case "identifier": {
      const param = scope.params.get(expr.name);
      if (param) return builder.logicVectorToAig(param);
      const full = scope.signalNames.get(expr.name);
      if (full !== undefined) {
        return env.get(full) ?? [AIG_CONST_0];
      }
      return [AIG_CONST_0];
    }
    case "index": {
      const target = evalExprToAig(expr.target, scope, builder, env, lsbOffsets);
      const idx = evalExprToAig(expr.index, scope, builder, env, lsbOffsets);
      const full = expr.target.kind === "identifier" ? scope.signalNames.get(expr.target.name) : undefined;
      const baseLsb = full !== undefined ? (lsbOffsets.get(full) ?? 0) : 0;
      return [builder.vecDynamicIndex(target, idx, baseLsb)];
    }
    case "slice": {
      const target = evalExprToAig(expr.target, scope, builder, env, lsbOffsets);
      const msbVec = evalExprToAig(expr.msb, scope, builder, env, lsbOffsets);
      const lsbVec = evalExprToAig(expr.lsb, scope, builder, env, lsbOffsets);
      const msb = builder.tryConstInt(msbVec) ?? 0;
      const lsbVal = builder.tryConstInt(lsbVec) ?? 0;
      const full = expr.target.kind === "identifier" ? scope.signalNames.get(expr.target.name) : undefined;
      const baseLsb = full !== undefined ? (lsbOffsets.get(full) ?? 0) : 0;
      const hi = Math.max(msb, lsbVal) - baseLsb;
      const lo = Math.min(msb, lsbVal) - baseLsb;
      const out: number[] = [];
      for (let i = lo; i <= hi; i++) {
        out.push(i >= 0 && i < target.length ? target[i]! : AIG_CONST_0);
      }
      return out.length > 0 ? out : [AIG_CONST_0];
    }
    case "unary": {
      const v = evalExprToAig(expr.operand, scope, builder, env, lsbOffsets);
      switch (expr.op) {
        case "+":
          return v;
        case "~":
          return builder.vecNot(v);
        case "-":
          return builder.vecNeg(v);
        case "!":
          return [aigNot(builder.orReduce(v))];
        case "&":
          return [builder.andReduce(v)];
        case "~&":
          return [aigNot(builder.andReduce(v))];
        case "|":
          return [builder.orReduce(v)];
        case "~|":
          return [aigNot(builder.orReduce(v))];
        case "^":
          return [builder.xorReduce(v)];
        case "~^":
        case "^~":
          return [aigNot(builder.xorReduce(v))];
      }
      return v;
    }
    case "binary": {
      const l = evalExprToAig(expr.left, scope, builder, env, lsbOffsets);
      const r = evalExprToAig(expr.right, scope, builder, env, lsbOffsets);
      switch (expr.op) {
        case "+":
          return builder.vecAdd(l, r);
        case "-":
          return builder.vecSub(l, r);
        case "*":
          return builder.vecMul(l, r);
        case "&":
        case "|":
        case "^":
        case "~^":
        case "^~":
          return builder.vecBitwise(expr.op, l, r);
        case "&&":
          return [builder.and(builder.orReduce(l), builder.orReduce(r))];
        case "||":
          return [builder.or(builder.orReduce(l), builder.orReduce(r))];
        case "==":
        case "===":
          return [builder.vecEqual(l, r)];
        case "!=":
        case "!==":
          return [aigNot(builder.vecEqual(l, r))];
        case "<":
          return [builder.vecLessThan(l, r)];
        case ">":
          return [builder.vecLessThan(r, l)];
        case "<=":
          return [aigNot(builder.vecLessThan(r, l))];
        case ">=":
          return [aigNot(builder.vecLessThan(l, r))];
        case "<<":
        case "<<<":
          return builder.vecShiftLeft(l, r);
        case ">>":
        case ">>>":
          return builder.vecShiftRight(l, r);
        case "/":
        case "%": {
          // Constant folding fallback for division/modulo
          const lc = builder.tryConstInt(l);
          const rc = builder.tryConstInt(r);
          const w = Math.max(l.length, r.length);
          if (lc !== null && rc !== null && rc !== 0) {
            return builder.constVector(expr.op === "/" ? Math.trunc(lc / rc) : lc % rc, w);
          }
          return builder.constVector(0, w);
        }
      }
      return l;
    }
    case "ternary": {
      const c = evalExprToAig(expr.condition, scope, builder, env, lsbOffsets);
      const t = evalExprToAig(expr.consequent, scope, builder, env, lsbOffsets);
      const f = evalExprToAig(expr.alternate, scope, builder, env, lsbOffsets);
      return builder.vecMux(builder.orReduce(c), t, f);
    }
    case "concat": {
      const out: number[] = [];
      for (let i = expr.elements.length - 1; i >= 0; i--) {
        const bits = evalExprToAig(expr.elements[i]!, scope, builder, env, lsbOffsets);
        for (const b of bits) out.push(b);
      }
      return out.length > 0 ? out : [AIG_CONST_0];
    }
    case "replicate": {
      const cBits = evalExprToAig(expr.count, scope, builder, env, lsbOffsets);
      const count = builder.tryConstInt(cBits) ?? 0;
      const inner: number[] = [];
      for (let i = expr.elements.length - 1; i >= 0; i--) {
        const bits = evalExprToAig(expr.elements[i]!, scope, builder, env, lsbOffsets);
        for (const b of bits) inner.push(b);
      }
      const out: number[] = [];
      for (let k = 0; k < count; k++) {
        for (const b of inner) out.push(b);
      }
      return out.length > 0 ? out : [AIG_CONST_0];
    }
    case "member":
      return evalExprToAig(expr.target, scope, builder, env, lsbOffsets);
    case "call":
      return [AIG_CONST_0];
  }
}

function getLValueBitWidth(
  lhs: VerilogExpr,
  scope: AigScope,
  builder: AigGraphBuilder,
  env: Map<string, number[]>,
  signalWidths: Map<string, number>,
): number {
  if (lhs.kind === "identifier") {
    const full = scope.signalNames.get(lhs.name);
    return full !== undefined ? (signalWidths.get(full) ?? 1) : 1;
  }
  if (lhs.kind === "index") return 1;
  if (lhs.kind === "slice") {
    const msb = builder.tryConstInt(evalExprToAig(lhs.msb, scope, builder, env, new Map())) ?? 0;
    const lsb = builder.tryConstInt(evalExprToAig(lhs.lsb, scope, builder, env, new Map())) ?? 0;
    return Math.abs(msb - lsb) + 1;
  }
  if (lhs.kind === "concat") {
    return lhs.elements.reduce((acc, el) => acc + getLValueBitWidth(el, scope, builder, env, signalWidths), 0);
  }
  return 1;
}

function assignLValueToAigMap(
  lhs: VerilogExpr,
  rhsBits: number[],
  scope: AigScope,
  builder: AigGraphBuilder,
  targetMap: Map<string, number[]>,
  signalWidths: Map<string, number>,
  lsbOffsets: Map<string, number>,
): void {
  if (lhs.kind === "identifier") {
    const full = scope.signalNames.get(lhs.name);
    if (full === undefined) return;
    const w = signalWidths.get(full) ?? rhsBits.length;
    const resized = builder.resize(rhsBits, w);
    builder.tagVector(resized, full);
    targetMap.set(full, resized);
    return;
  }

  if (lhs.kind === "index" && lhs.target.kind === "identifier") {
    const full = scope.signalNames.get(lhs.target.name);
    if (full === undefined) return;
    const cur = targetMap.get(full);
    if (!cur) return;
    const idxBits = evalExprToAig(lhs.index, scope, builder, targetMap, lsbOffsets);
    const constIdx = builder.tryConstInt(idxBits);
    const baseLsb = lsbOffsets.get(full) ?? 0;
    const newBit = rhsBits[0] ?? AIG_CONST_0;
    const next = [...cur];
    if (constIdx !== null) {
      const bitPos = constIdx - baseLsb;
      if (bitPos >= 0 && bitPos < next.length) {
        next[bitPos] = newBit;
      }
    } else {
      for (let i = 0; i < next.length; i++) {
        const match = builder.vecEqual(idxBits, builder.constVector(i + baseLsb, Math.max(idxBits.length, 1)));
        next[i] = builder.mux(match, newBit, next[i]!);
      }
    }
    builder.tagVector(next, full);
    targetMap.set(full, next);
    return;
  }

  if (lhs.kind === "slice" && lhs.target.kind === "identifier") {
    const full = scope.signalNames.get(lhs.target.name);
    if (full === undefined) return;
    const cur = targetMap.get(full);
    if (!cur) return;
    const msb = builder.tryConstInt(evalExprToAig(lhs.msb, scope, builder, targetMap, lsbOffsets)) ?? 0;
    const lsbVal = builder.tryConstInt(evalExprToAig(lhs.lsb, scope, builder, targetMap, lsbOffsets)) ?? 0;
    const baseLsb = lsbOffsets.get(full) ?? 0;
    const hi = Math.max(msb, lsbVal) - baseLsb;
    const lo = Math.min(msb, lsbVal) - baseLsb;
    const next = [...cur];
    for (let i = lo; i <= hi; i++) {
      if (i >= 0 && i < next.length) {
        next[i] = rhsBits[i - lo] ?? AIG_CONST_0;
      }
    }
    builder.tagVector(next, full);
    targetMap.set(full, next);
    return;
  }

  if (lhs.kind === "concat") {
    let offset = 0;
    for (let i = lhs.elements.length - 1; i >= 0; i--) {
      const el = lhs.elements[i]!;
      const elW = getLValueBitWidth(el, scope, builder, targetMap, signalWidths);
      const sliceBits: number[] = [];
      for (let k = 0; k < elW; k++) {
        sliceBits.push(rhsBits[offset + k] ?? AIG_CONST_0);
      }
      offset += elW;
      assignLValueToAigMap(el, sliceBits, scope, builder, targetMap, signalWidths, lsbOffsets);
    }
  }
}

function cloneSignalMap(src: Map<string, number[]>): Map<string, number[]> {
  const copy = new Map<string, number[]>();
  for (const [k, v] of src) copy.set(k, [...v]);
  return copy;
}

function execStmtSymbolic(
  stmt: VerilogStmt,
  scope: AigScope,
  builder: AigGraphBuilder,
  blockingMap: Map<string, number[]>,
  nbaMap: Map<string, number[]>,
  signalWidths: Map<string, number>,
  lsbOffsets: Map<string, number>,
): void {
  switch (stmt.kind) {
    case "empty":
      return;
    case "block":
      for (const s of stmt.statements) {
        execStmtSymbolic(s, scope, builder, blockingMap, nbaMap, signalWidths, lsbOffsets);
      }
      return;
    case "blocking_assign": {
      const rhs = evalExprToAig(stmt.rhs, scope, builder, blockingMap, lsbOffsets);
      assignLValueToAigMap(stmt.lhs, rhs, scope, builder, blockingMap, signalWidths, lsbOffsets);
      return;
    }
    case "nonblocking_assign": {
      const rhs = evalExprToAig(stmt.rhs, scope, builder, blockingMap, lsbOffsets);
      assignLValueToAigMap(stmt.lhs, rhs, scope, builder, nbaMap, signalWidths, lsbOffsets);
      return;
    }
    case "if": {
      const condBits = evalExprToAig(stmt.condition, scope, builder, blockingMap, lsbOffsets);
      const condLit = builder.orReduce(condBits);

      const thenBlocking = cloneSignalMap(blockingMap);
      const thenNba = cloneSignalMap(nbaMap);
      execStmtSymbolic(stmt.consequent, scope, builder, thenBlocking, thenNba, signalWidths, lsbOffsets);

      const elseBlocking = cloneSignalMap(blockingMap);
      const elseNba = cloneSignalMap(nbaMap);
      if (stmt.alternate) {
        execStmtSymbolic(stmt.alternate, scope, builder, elseBlocking, elseNba, signalWidths, lsbOffsets);
      }

      for (const [k, thenVec] of thenBlocking) {
        const elseVec = elseBlocking.get(k) ?? thenVec;
        const merged = builder.vecMux(condLit, thenVec, elseVec);
        builder.tagVector(merged, k);
        blockingMap.set(k, merged);
      }
      for (const [k, thenVec] of thenNba) {
        const elseVec = elseNba.get(k) ?? nbaMap.get(k) ?? blockingMap.get(k) ?? thenVec;
        const merged = builder.vecMux(condLit, thenVec, elseVec);
        builder.tagVector(merged, k);
        nbaMap.set(k, merged);
      }
      for (const [k, elseVec] of elseNba) {
        if (!thenNba.has(k)) {
          const thenVec = nbaMap.get(k) ?? blockingMap.get(k) ?? elseVec;
          const merged = builder.vecMux(condLit, thenVec, elseVec);
          builder.tagVector(merged, k);
          nbaMap.set(k, merged);
        }
      }
      return;
    }
    case "case": {
      const sel = evalExprToAig(stmt.expression, scope, builder, blockingMap, lsbOffsets);
      let defaultStmt: VerilogStmt | undefined;
      const branches: Array<{ cond: number; statement: VerilogStmt }> = [];
      for (const ci of stmt.items) {
        if (ci.isDefault) {
          defaultStmt = ci.statement;
          continue;
        }
        let match = AIG_CONST_0;
        for (const p of ci.patterns) {
          const pBits = evalExprToAig(p, scope, builder, blockingMap, lsbOffsets);
          match = builder.or(match, builder.vecEqual(sel, pBits));
        }
        branches.push({ cond: match, statement: ci.statement });
      }

      const foldBranches = (idx: number, bMap: Map<string, number[]>, nMap: Map<string, number[]>): void => {
        if (idx >= branches.length) {
          if (defaultStmt) {
            execStmtSymbolic(defaultStmt, scope, builder, bMap, nMap, signalWidths, lsbOffsets);
          }
          return;
        }
        const br = branches[idx]!;
        const thenB = cloneSignalMap(bMap);
        const thenN = cloneSignalMap(nMap);
        execStmtSymbolic(br.statement, scope, builder, thenB, thenN, signalWidths, lsbOffsets);

        const elseB = cloneSignalMap(bMap);
        const elseN = cloneSignalMap(nMap);
        foldBranches(idx + 1, elseB, elseN);

        for (const [k, tVec] of thenB) {
          const eVec = elseB.get(k) ?? tVec;
          const merged = builder.vecMux(br.cond, tVec, eVec);
          builder.tagVector(merged, k);
          bMap.set(k, merged);
        }
        for (const [k, tVec] of thenN) {
          const eVec = elseN.get(k) ?? nMap.get(k) ?? bMap.get(k) ?? tVec;
          const merged = builder.vecMux(br.cond, tVec, eVec);
          builder.tagVector(merged, k);
          nMap.set(k, merged);
        }
        for (const [k, eVec] of elseN) {
          if (!thenN.has(k)) {
            const tVec = nMap.get(k) ?? bMap.get(k) ?? eVec;
            const merged = builder.vecMux(br.cond, tVec, eVec);
            builder.tagVector(merged, k);
            nMap.set(k, merged);
          }
        }
      };

      foldBranches(0, blockingMap, nbaMap);
      return;
    }
    case "for":
      return;
  }
}

function evalGateItemToAig(
  item: VerilogGateItem,
  scope: AigScope,
  builder: AigGraphBuilder,
  env: Map<string, number[]>,
  signalWidths: Map<string, number>,
  lsbOffsets: Map<string, number>,
): void {
  const outExpr = item.ports[0];
  if (!outExpr) return;
  const inBits = item.ports.slice(1).map((p) => evalExprToAig(p, scope, builder, env, lsbOffsets)[0] ?? AIG_CONST_0);
  let res = AIG_CONST_0;
  switch (item.gateType) {
    case "and":
      res = inBits.reduce((acc, b) => builder.and(acc, b), AIG_CONST_1);
      break;
    case "nand":
      res = aigNot(inBits.reduce((acc, b) => builder.and(acc, b), AIG_CONST_1));
      break;
    case "or":
      res = inBits.reduce((acc, b) => builder.or(acc, b), AIG_CONST_0);
      break;
    case "nor":
      res = aigNot(inBits.reduce((acc, b) => builder.or(acc, b), AIG_CONST_0));
      break;
    case "xor":
      res = inBits.reduce((acc, b) => builder.xor(acc, b), AIG_CONST_0);
      break;
    case "xnor":
      res = aigNot(inBits.reduce((acc, b) => builder.xor(acc, b), AIG_CONST_0));
      break;
    case "buf":
      res = inBits[0] ?? AIG_CONST_0;
      break;
    case "not":
      res = aigNot(inBits[0] ?? AIG_CONST_0);
      break;
    case "bufif1":
      res = builder.and(inBits[0] ?? AIG_CONST_0, inBits[1] ?? AIG_CONST_0);
      break;
    case "bufif0":
      res = builder.and(inBits[0] ?? AIG_CONST_0, aigNot(inBits[1] ?? AIG_CONST_0));
      break;
    case "notif1":
      res = builder.and(aigNot(inBits[0] ?? AIG_CONST_0), inBits[1] ?? AIG_CONST_0);
      break;
    case "notif0":
      res = builder.and(aigNot(inBits[0] ?? AIG_CONST_0), aigNot(inBits[1] ?? AIG_CONST_0));
      break;
  }
  assignLValueToAigMap(outExpr, [res], scope, builder, env, signalWidths, lsbOffsets);
}

function evalInitialInitBits(
  stmt: VerilogStmt,
  scope: AigScope,
  initBitsBySignal: Map<string, (0 | 1)[]>,
  signalWidths: Map<string, number>,
): void {
  switch (stmt.kind) {
    case "empty":
      return;
    case "block":
      for (const s of stmt.statements) evalInitialInitBits(s, scope, initBitsBySignal, signalWidths);
      return;
    case "blocking_assign":
    case "nonblocking_assign": {
      if (stmt.lhs.kind === "identifier") {
        const full = scope.signalNames.get(stmt.lhs.name);
        if (full === undefined) return;
        const val = evalConstExprStatic(stmt.rhs, scope.params);
        if (!val) return;
        const w = signalWidths.get(full) ?? val.width;
        const resized = val.resize(w);
        initBitsBySignal.set(
          full,
          resized.bits.map((b) => (b === "1" ? 1 : 0)),
        );
      }
      return;
    }
    case "if":
    case "case":
    case "for":
      return;
  }
}

/**
 * Compiles a parsed `VerilogDesign` into a canonical structurally-hashed
 * And-Inverter Graph (AIG) with primary inputs, primary outputs, DFF latches,
 * and 2-input AND nodes with complemented edge flags.
 */
export function buildVerilogAig(design: VerilogDesign, options?: VerilogAigOptions): VerilogAig {
  const modulesByName = new Map<string, VerilogModule>();
  for (const m of design.modules) {
    modulesByName.set(m.name, m);
  }
  const topName = options?.topModule ?? design.modules[design.modules.length - 1]?.name;
  const topMod = topName ? modulesByName.get(topName) : undefined;
  if (!topMod) {
    throw new Error(`Top module '${topName ?? "(none)"}' not found in Verilog design.`);
  }

  const builder = new AigGraphBuilder();
  const signals = new Map<string, number[]>();
  const lsbOffsets = new Map<string, number>();
  const signalWidths = new Map<string, number>();
  const initBitsBySignal = new Map<string, (0 | 1)[]>();

  const primaryInputs: AigPortVector[] = [];
  const primaryOutputs: AigPortVector[] = [];
  const seqWrittenSignals = new Set<string>();
  const combItems: FlatCombItem[] = [];
  const seqItems: FlatSeqItem[] = [];
  const initStatements: Array<{ scope: AigScope; stmt: VerilogStmt }> = [];

  const flattenModule = (
    mod: VerilogModule,
    prefix: string,
    isTop: boolean,
    paramOverrides?: Map<string, LogicVector>,
  ): AigScope => {
    const signalNames = new Map<string, string>();
    const params = new Map<string, LogicVector>();

    for (const [pName, pDecl] of mod.parameters) {
      const ov = paramOverrides?.get(pName);
      if (ov) {
        params.set(pName, ov);
      } else {
        const val = evalConstExprStatic(pDecl.value, params);
        if (val) params.set(pName, val);
      }
    }

    const ensureSignal = (localName: string, width: number, lsb: number): string => {
      const existing = signalNames.get(localName);
      if (existing !== undefined) return existing;
      const fullName = prefix ? `${prefix}.${localName}` : localName;
      signalNames.set(localName, fullName);
      signalWidths.set(fullName, width);
      lsbOffsets.set(fullName, lsb);
      signals.set(fullName, builder.constVector(0, width));
      return fullName;
    };

    for (const [pName, pDecl] of mod.ports) {
      const w = pDecl.range ? Math.abs(pDecl.range.msb - pDecl.range.lsb) + 1 : 1;
      const lsb = pDecl.range ? Math.min(pDecl.range.msb, pDecl.range.lsb) : 0;
      const fullName = ensureSignal(pName, w, lsb);
      if (isTop && (pDecl.direction === "input" || pDecl.direction === "inout")) {
        const piLits: number[] = [];
        for (let b = 0; b < w; b++) {
          const label = w === 1 ? fullName : `${fullName}[${b + lsb}]`;
          piLits.push(builder.createPi(label));
        }
        signals.set(fullName, piLits);
        primaryInputs.push({ name: fullName, width: w, lsbOffset: lsb, lits: piLits });
      }
    }

    for (const [nName, nDecl] of mod.nets) {
      const w = nDecl.range ? Math.abs(nDecl.range.msb - nDecl.range.lsb) + 1 : nDecl.kind === "integer" ? 32 : 1;
      const lsb = nDecl.range ? Math.min(nDecl.range.msb, nDecl.range.lsb) : 0;
      const fullName = ensureSignal(nName, w, lsb);
      if (nDecl.initialValue) {
        const cv = evalConstExprStatic(nDecl.initialValue, params);
        if (cv) {
          const bits = cv.resize(w).bits.map((b) => (b === "1" ? 1 : 0) as 0 | 1);
          initBitsBySignal.set(fullName, bits);
          signals.set(
            fullName,
            bits.map((b) => (b === 1 ? AIG_CONST_1 : AIG_CONST_0)),
          );
        }
      }
    }

    const scope: AigScope = { prefix, mod, signalNames, params };

    for (const item of mod.items) {
      if (item.kind === "initial") {
        initStatements.push({ scope, stmt: item.body });
      } else if (item.kind === "assign") {
        const reads = new Set<string>();
        const writes = new Set<string>();
        collectExprSignalReads(item.rhs, scope, reads);
        collectLValueSignalWrites(item.lhs, scope, writes, reads);
        combItems.push({ kind: "assign", scope, lhs: item.lhs, rhs: item.rhs, reads, writes });
      } else if (item.kind === "gate") {
        const outExpr = item.ports[0];
        if (!outExpr) continue;
        const reads = new Set<string>();
        const writes = new Set<string>();
        for (let i = 1; i < item.ports.length; i++) {
          collectExprSignalReads(item.ports[i]!, scope, reads);
        }
        collectLValueSignalWrites(outExpr, scope, writes, reads);
        combItems.push({ kind: "gate", scope, item, reads, writes });
      } else if (item.kind === "always") {
        const isSeq = item.sensitivity.some((s) => s.kind === "posedge" || s.kind === "negedge");
        if (isSeq) {
          const reads = new Set<string>();
          const writes = new Set<string>();
          collectStmtSignalDeps(item.body, scope, reads, writes);
          for (const w of writes) seqWrittenSignals.add(w);
          seqItems.push({ scope, item });
        } else {
          const reads = new Set<string>();
          const writes = new Set<string>();
          collectStmtSignalDeps(item.body, scope, reads, writes);
          combItems.push({ kind: "always_comb", scope, item, reads, writes });
        }
      } else if (item.kind === "instantiation") {
        const childMod = modulesByName.get(item.moduleType);
        if (!childMod) continue;
        const childParams = new Map<string, LogicVector>();
        const childParamNames = Array.from(childMod.parameters.keys());
        for (let idx = 0; idx < item.paramOverrides.length; idx++) {
          const ov = item.paramOverrides[idx]!;
          const pName = ov.name ?? childParamNames[idx];
          if (pName) {
            const val = evalConstExprStatic(ov.expr, params);
            if (val) childParams.set(pName, val);
          }
        }
        const childPrefix = prefix ? `${prefix}.${item.instanceName}` : item.instanceName;
        const childScope = flattenModule(childMod, childPrefix, false, childParams);
        for (let idx = 0; idx < item.connections.length; idx++) {
          const conn = item.connections[idx]!;
          const childPort = conn.portName ?? childMod.portOrder[idx];
          if (!childPort) continue;
          const pDecl = childMod.ports.get(childPort);
          const dir = pDecl?.direction ?? "input";
          const childFull = childScope.signalNames.get(childPort);
          if (childFull === undefined) continue;
          if (dir === "input" || dir === "inout") {
            const reads = new Set<string>();
            collectExprSignalReads(conn.expr, scope, reads);
            combItems.push({
              kind: "port_in",
              parentScope: scope,
              childFullName: childFull,
              parentExpr: conn.expr,
              reads,
              writes: new Set([childFull]),
            });
          }
          if (dir === "output" || dir === "inout") {
            const reads = new Set<string>([childFull]);
            const writes = new Set<string>();
            collectLValueSignalWrites(conn.expr, scope, writes, reads);
            combItems.push({
              kind: "port_out",
              parentScope: scope,
              parentLhs: conn.expr,
              childFullName: childFull,
              reads,
              writes,
            });
          }
        }
      }
    }

    return scope;
  };

  flattenModule(topMod, "", true);

  for (const init of initStatements) {
    evalInitialInitBits(init.stmt, init.scope, initBitsBySignal, signalWidths);
  }

  // Allocate DFF latch Q nodes for every sequential-written signal before combinational lowering
  const latchMetaBySignal = new Map<
    string,
    { qLits: number[]; clkLit: number; rstLit: number | undefined; edge: "posedge" | "negedge"; initBits: (0 | 1)[] }
  >();

  for (const seq of seqItems) {
    const writes = new Set<string>();
    const reads = new Set<string>();
    collectStmtSignalDeps(seq.item.body, seq.scope, reads, writes);

    let clkLit = AIG_CONST_0;
    let rstLit: number | undefined;
    let edge: "posedge" | "negedge" = "posedge";
    for (const sens of seq.item.sensitivity) {
      if (sens.kind === "posedge" || sens.kind === "negedge") {
        const full = seq.scope.signalNames.get(sens.signal);
        const lit = full !== undefined ? (signals.get(full)?.[0] ?? AIG_CONST_0) : AIG_CONST_0;
        if (clkLit === AIG_CONST_0) {
          clkLit = lit;
          edge = sens.kind;
        } else if (rstLit === undefined) {
          rstLit = lit;
        }
      }
    }
    if (rstLit === undefined && seq.item.body.kind === "if" && seq.item.body.condition.kind === "identifier") {
      const condFull = seq.scope.signalNames.get(seq.item.body.condition.name);
      if (condFull !== undefined) {
        rstLit = signals.get(condFull)?.[0];
      }
    }

    for (const sigFull of writes) {
      if (latchMetaBySignal.has(sigFull)) continue;
      const w = signalWidths.get(sigFull) ?? 1;
      const lsb = lsbOffsets.get(sigFull) ?? 0;
      const initArr = initBitsBySignal.get(sigFull) ?? Array.from({ length: w }, () => 0 as 0 | 1);
      const qLits: number[] = [];
      for (let b = 0; b < w; b++) {
        const label = w === 1 ? sigFull : `${sigFull}[${b + lsb}]`;
        qLits.push(builder.createLatchNode(label));
      }
      signals.set(sigFull, qLits);
      latchMetaBySignal.set(sigFull, { qLits, clkLit, rstLit, edge, initBits: initArr });
    }
  }

  // Topologically sort combinational items
  const nComb = combItems.length;
  const writersOf = new Map<string, number[]>();
  for (let i = 0; i < nComb; i++) {
    for (const w of combItems[i]!.writes) {
      let arr = writersOf.get(w);
      if (!arr) {
        arr = [];
        writersOf.set(w, arr);
      }
      arr.push(i);
    }
  }
  const adj: Set<number>[] = Array.from({ length: nComb }, () => new Set<number>());
  const inDeg = new Int32Array(nComb);
  for (let b = 0; b < nComb; b++) {
    for (const r of combItems[b]!.reads) {
      const writers = writersOf.get(r);
      if (!writers) continue;
      for (const a of writers) {
        if (a !== b && !adj[a]!.has(b)) {
          adj[a]!.add(b);
          inDeg[b]! += 1;
        }
      }
    }
  }
  const combOrder: number[] = [];
  const visited = new Uint8Array(nComb);
  const queue: number[] = [];
  for (let i = 0; i < nComb; i++) {
    if (inDeg[i] === 0) queue.push(i);
  }
  while (queue.length > 0) {
    const u = queue.shift()!;
    visited[u] = 1;
    combOrder.push(u);
    for (const v of adj[u]!) {
      inDeg[v]! -= 1;
      if (inDeg[v] === 0) queue.push(v);
    }
  }
  for (let i = 0; i < nComb; i++) {
    if (!visited[i]) combOrder.push(i);
  }

  const evalCombPass = (): void => {
    for (const idx of combOrder) {
      const item = combItems[idx]!;
      if (item.kind === "assign") {
        const rhs = evalExprToAig(item.rhs, item.scope, builder, signals, lsbOffsets);
        assignLValueToAigMap(item.lhs, rhs, item.scope, builder, signals, signalWidths, lsbOffsets);
      } else if (item.kind === "gate") {
        evalGateItemToAig(item.item, item.scope, builder, signals, signalWidths, lsbOffsets);
      } else if (item.kind === "always_comb") {
        const blockingMap = cloneSignalMap(signals);
        const nbaMap = new Map<string, number[]>();
        execStmtSymbolic(item.item.body, item.scope, builder, blockingMap, nbaMap, signalWidths, lsbOffsets);
        for (const w of item.writes) {
          const updated = nbaMap.get(w) ?? blockingMap.get(w);
          if (updated) {
            builder.tagVector(updated, w);
            signals.set(w, updated);
          }
        }
      } else if (item.kind === "port_in") {
        const rhs = evalExprToAig(item.parentExpr, item.parentScope, builder, signals, lsbOffsets);
        const w = signalWidths.get(item.childFullName) ?? rhs.length;
        const resized = builder.resize(rhs, w);
        builder.tagVector(resized, item.childFullName);
        signals.set(item.childFullName, resized);
      } else if (item.kind === "port_out") {
        const childBits = signals.get(item.childFullName) ?? [AIG_CONST_0];
        assignLValueToAigMap(item.parentLhs, childBits, item.parentScope, builder, signals, signalWidths, lsbOffsets);
      }
    }
  };

  // Run combinational lowering (two passes if any cyclic combinational paths exist)
  evalCombPass();
  if (combOrder.length > 0 && visited.some((v) => v === 0)) {
    evalCombPass();
  }

  // Evaluate sequential always blocks to compute DFF next-state `d` cones
  const latches: AigLatch[] = [];
  const nextStateBySignal = cloneSignalMap(signals);
  for (const seq of seqItems) {
    const blockingMap = cloneSignalMap(signals);
    const nbaMap = new Map<string, number[]>();
    execStmtSymbolic(seq.item.body, seq.scope, builder, blockingMap, nbaMap, signalWidths, lsbOffsets);
    for (const [k, v] of nbaMap) {
      nextStateBySignal.set(k, v);
    }
    // Also capture blocking assignments in sequential blocks if no NBA was issued for that signal
    const writes = new Set<string>();
    const reads = new Set<string>();
    collectStmtSignalDeps(seq.item.body, seq.scope, reads, writes);
    for (const w of writes) {
      if (!nbaMap.has(w)) {
        const bVal = blockingMap.get(w);
        if (bVal) nextStateBySignal.set(w, bVal);
      }
    }
  }

  for (const [sigFull, meta] of latchMetaBySignal) {
    const dLits = nextStateBySignal.get(sigFull) ?? meta.qLits;
    const lsb = lsbOffsets.get(sigFull) ?? 0;
    for (let b = 0; b < meta.qLits.length; b++) {
      const label = meta.qLits.length === 1 ? sigFull : `${sigFull}[${b + lsb}]`;
      latches.push({
        name: label,
        signalName: sigFull,
        bitIndex: b,
        q: meta.qLits[b]!,
        d: dLits[b] ?? AIG_CONST_0,
        clk: meta.clkLit,
        rst: meta.rstLit,
        edge: meta.edge,
        init: meta.initBits[b] ?? 0,
      });
    }
  }

  // Collect primary outputs from top module
  let poCount = 0;
  for (const [pName, pDecl] of topMod.ports) {
    if (pDecl.direction === "output" || pDecl.direction === "inout") {
      const w = pDecl.range ? Math.abs(pDecl.range.msb - pDecl.range.lsb) + 1 : 1;
      const lsb = pDecl.range ? Math.min(pDecl.range.msb, pDecl.range.lsb) : 0;
      const lits = builder.resize(signals.get(pName) ?? builder.constVector(0, w), w);
      primaryOutputs.push({ name: pName, width: w, lsbOffset: lsb, lits });
      poCount += w;
    }
  }

  return {
    topModuleName: topMod.name,
    nodes: builder.nodes,
    primaryInputs,
    primaryOutputs,
    latches,
    signals,
    lsbOffsets,
    signalWidths,
    nodeSignalNames: builder.nodeSignalNames,
    andCount: builder.andCount,
    piCount: builder.piCount,
    poCount,
    latchCount: builder.latchCount,
  };
}

// ── Static Timing Analysis (STA) ───────────────────────────────────────────

/**
 * Performs AIG-based Static Timing Analysis with forward arrival-time propagation,
 * backward required-time propagation, SDF-lite `netDelaysPs` back-annotation,
 * slack calculation, and critical-path extraction.
 */
export function runVerilogSta(design: VerilogDesign, options?: VerilogStaOptions): VerilogStaResult {
  const aig = buildVerilogAig(design, { topModule: options?.topModule });
  const gateDelayPs = options?.gateDelayPs ?? 25;
  const wireDelayPs = options?.wireDelayPs ?? 5;
  const clockPeriodPs = options?.clockPeriodPs ?? 1000;
  const setupTimePs = options?.setupTimePs ?? 20;
  const netDelays = options?.netDelaysPs ?? {};

  const nNodes = aig.nodes.length;
  const nodeArrival = new Float64Array(nNodes);
  const nodeWireAppliedSignal = new Map<number, string>();
  const nodeCritPred = new Int32Array(nNodes).fill(-1);

  const getNetDelay = (sigName: string): number | undefined => {
    const direct = netDelays[sigName];
    if (direct !== undefined) return direct;
    // Strip bit suffix like "w[0]" if caller annotated bus name "w"
    const bracket = sigName.indexOf("[");
    if (bracket > 0) {
      return netDelays[sigName.slice(0, bracket)];
    }
    return undefined;
  };

  // Launch arrivals for PIs and latch Qs
  for (const pi of aig.primaryInputs) {
    const piNetDelay = getNetDelay(pi.name) ?? 0;
    for (const lit of pi.lits) {
      nodeArrival[aigNodeId(lit)] = piNetDelay;
    }
  }
  for (const latch of aig.latches) {
    const qDelay = getNetDelay(latch.signalName) ?? 0;
    nodeArrival[aigNodeId(latch.q)] = qDelay;
  }

  // Forward propagation through AND nodes (nodes are already in topological order)
  const nodeOwnDelay = new Float64Array(nNodes);
  for (let id = 1; id < nNodes; id++) {
    const node = aig.nodes[id]!;
    if (node.kind !== "and") continue;
    const f0Id = aigNodeId(node.fanin0!);
    const f1Id = aigNodeId(node.fanin1!);
    const a0 = nodeArrival[f0Id]!;
    const a1 = nodeArrival[f1Id]!;
    const maxIn = a0 >= a1 ? a0 : a1;
    nodeCritPred[id] = a0 >= a1 ? f0Id : f1Id;

    // Determine back-annotated wire delay if any associated signal is in netDelaysPs
    const sigNames = aig.nodeSignalNames.get(id) ?? [];
    let annotatedDelay: number | undefined;
    let annotatedName: string | undefined;
    for (const sn of sigNames) {
      const d = getNetDelay(sn);
      if (d !== undefined && (annotatedDelay === undefined || d > annotatedDelay)) {
        annotatedDelay = d;
        annotatedName = sn;
      }
    }
    if (annotatedName !== undefined) {
      nodeWireAppliedSignal.set(id, annotatedName);
    }
    const wDelay = annotatedDelay ?? wireDelayPs;
    const stageDelay = gateDelayPs + wDelay;
    nodeOwnDelay[id] = stageDelay;
    nodeArrival[id] = maxIn + stageDelay;
  }

  // Collect timing endpoints: primary outputs + DFF D inputs
  interface EndpointInfo {
    label: string;
    signalName: string;
    lit: number;
    nodeId: number;
    extraPostDelay: number;
    arrival: number;
  }

  const endpoints: EndpointInfo[] = [];
  const registerEndpoint = (label: string, signalName: string, lit: number): void => {
    const nId = aigNodeId(lit);
    const node = aig.nodes[nId]!;
    // Apply PO/endpoint netDelay if it was not already applied at the driving AND node
    const sigDelay = getNetDelay(signalName);
    const appliedAtNode = nodeWireAppliedSignal.get(nId);
    let extra = 0;
    if (sigDelay !== undefined && appliedAtNode !== signalName) {
      extra += sigDelay;
    } else if (node.kind !== "and" && aigIsInv(lit) && nId !== 0) {
      // Pure inverter path from PI/latch Q to output
      extra += gateDelayPs + wireDelayPs;
    }
    const arrival = nodeArrival[nId]! + extra;
    endpoints.push({ label, signalName, lit, nodeId: nId, extraPostDelay: extra, arrival });
  };

  for (const po of aig.primaryOutputs) {
    for (let b = 0; b < po.lits.length; b++) {
      const label = po.width === 1 ? po.name : `${po.name}[${b + po.lsbOffset}]`;
      registerEndpoint(label, po.name, po.lits[b]!);
    }
  }
  for (const latch of aig.latches) {
    registerEndpoint(`${latch.name}.D`, latch.signalName, latch.d);
  }

  // Backward required-time propagation
  const baseRequired = clockPeriodPs - setupTimePs;
  const nodeRequired = new Float64Array(nNodes).fill(Number.POSITIVE_INFINITY);
  for (const ep of endpoints) {
    const reqAtNode = baseRequired - ep.extraPostDelay;
    if (reqAtNode < nodeRequired[ep.nodeId]!) {
      nodeRequired[ep.nodeId] = reqAtNode;
    }
  }
  for (let id = nNodes - 1; id >= 1; id--) {
    const node = aig.nodes[id]!;
    if (node.kind !== "and") continue;
    const req = nodeRequired[id]!;
    if (!Number.isFinite(req)) continue;
    const parentReq = req - nodeOwnDelay[id]!;
    const f0Id = aigNodeId(node.fanin0!);
    const f1Id = aigNodeId(node.fanin1!);
    if (parentReq < nodeRequired[f0Id]!) nodeRequired[f0Id] = parentReq;
    if (parentReq < nodeRequired[f1Id]!) nodeRequired[f1Id] = parentReq;
  }

  // Aggregate per-signal arrival, required, and slack
  const arrivalPs: Record<string, number> = {};
  const requiredPs: Record<string, number> = {};
  const slackPs: Record<string, number> = {};

  let maxArrivalPs = 0;
  let worstSlackPs = endpoints.length > 0 ? Number.POSITIVE_INFINITY : baseRequired;
  let totalNegativeSlackPs = 0;
  let worstEndpoint: EndpointInfo | undefined;

  for (const ep of endpoints) {
    const epReq = baseRequired;
    const epSlack = epReq - ep.arrival;
    if (ep.arrival > maxArrivalPs) {
      maxArrivalPs = ep.arrival;
    }
    if (epSlack < worstSlackPs) {
      worstSlackPs = epSlack;
      worstEndpoint = ep;
    }
    if (epSlack < 0) {
      totalNegativeSlackPs += epSlack;
    }

    const prevArr = arrivalPs[ep.signalName];
    if (prevArr === undefined || ep.arrival > prevArr) {
      arrivalPs[ep.signalName] = ep.arrival;
    }
    const prevReq = requiredPs[ep.signalName];
    if (prevReq === undefined || epReq < prevReq) {
      requiredPs[ep.signalName] = epReq;
    }
    const prevSlack = slackPs[ep.signalName];
    if (prevSlack === undefined || epSlack < prevSlack) {
      slackPs[ep.signalName] = epSlack;
    }
  }

  // Reconstruct critical path from worst endpoint back to launch PI / Latch Q
  const criticalPath: string[] = [];
  if (worstEndpoint) {
    const revNodes: string[] = [];
    revNodes.push(worstEndpoint.signalName);
    let curId = worstEndpoint.nodeId;
    const seen = new Set<number>();
    while (curId > 0 && !seen.has(curId)) {
      seen.add(curId);
      const node = aig.nodes[curId]!;
      const names = aig.nodeSignalNames.get(curId);
      const label = names?.[0] ?? node.name;
      if (label !== undefined) {
        revNodes.push(label);
      }
      if (node.kind !== "and") break;
      const pred = nodeCritPred[curId]!;
      if (pred <= 0) break;
      curId = pred;
    }
    revNodes.reverse();
    for (const item of revNodes) {
      if (criticalPath[criticalPath.length - 1] !== item) {
        criticalPath.push(item);
      }
    }
  }

  const worstNegativeSlackPs = Math.min(0, worstSlackPs);
  const timingMet = worstSlackPs >= 0;

  return {
    topModuleName: aig.topModuleName,
    clockPeriodPs,
    setupTimePs,
    gateDelayPs,
    wireDelayPs,
    arrivalPs,
    requiredPs,
    slackPs,
    worstSlackPs,
    worstNegativeSlackPs,
    totalNegativeSlackPs,
    maxArrivalPs,
    timingMet,
    criticalPath,
  };
}

// ── Tseitin CNF & DPLL SAT Solver ──────────────────────────────────────────

interface SatResult {
  sat: boolean;
  /** 1-based variable assignment (`true` / `false`), indexed by CNF var ID. */
  model: boolean[];
}

class DpllSatSolver {
  private readonly numVars: number;
  private readonly clauses: number[][] = [];
  /** Positive & negative occurrence lists mapping lit -> clause indices. */
  private readonly posOcc: number[][];
  private readonly negOcc: number[][];
  private readonly varScore: Int32Array;

  constructor(numVars: number) {
    this.numVars = numVars;
    this.posOcc = Array.from({ length: numVars + 1 }, () => []);
    this.negOcc = Array.from({ length: numVars + 1 }, () => []);
    this.varScore = new Int32Array(numVars + 1);
  }

  addClause(lits: number[]): void {
    const cIdx = this.clauses.length;
    this.clauses.push(lits);
    for (const lit of lits) {
      const v = Math.abs(lit);
      this.varScore[v]! += 1;
      if (lit > 0) this.posOcc[v]!.push(cIdx);
      else this.negOcc[v]!.push(cIdx);
    }
  }

  solve(): SatResult {
    // assign[v]: 0 = unassigned, 1 = true, -1 = false
    const assign = new Int8Array(this.numVars + 1);
    const trail: number[] = [];

    const litValue = (lit: number): number => {
      const v = Math.abs(lit);
      const a = assign[v]!;
      if (a === 0) return 0;
      return lit > 0 ? a : -a;
    };

    const setLit = (lit: number): void => {
      const v = Math.abs(lit);
      assign[v] = lit > 0 ? 1 : -1;
      trail.push(v);
    };

    const rollbackTo = (mark: number): void => {
      while (trail.length > mark) {
        const v = trail.pop()!;
        assign[v] = 0;
      }
    };

    // Initial unit clauses queue
    const propQueue: number[] = [];
    for (const cl of this.clauses) {
      if (cl.length === 0) return { sat: false, model: [] };
      if (cl.length === 1) {
        const u = cl[0]!;
        const val = litValue(u);
        if (val === -1) return { sat: false, model: [] };
        if (val === 0) {
          setLit(u);
          propQueue.push(u);
        }
      }
    }

    const propagate = (): boolean => {
      let head = 0;
      while (head < propQueue.length) {
        const trueLit = propQueue[head++]!;
        const v = Math.abs(trueLit);
        // Clauses containing the negated literal became shorter
        const falsifiedOcc = trueLit > 0 ? this.negOcc[v]! : this.posOcc[v]!;
        for (const cIdx of falsifiedOcc) {
          const cl = this.clauses[cIdx]!;
          let satisfied = false;
          let unassignedCount = 0;
          let lastUnassigned = 0;
          for (let i = 0; i < cl.length; i++) {
            const l = cl[i]!;
            const lv = litValue(l);
            if (lv === 1) {
              satisfied = true;
              break;
            }
            if (lv === 0) {
              unassignedCount += 1;
              lastUnassigned = l;
              if (unassignedCount > 1) break;
            }
          }
          if (satisfied) continue;
          if (unassignedCount === 0) {
            propQueue.length = 0;
            return false;
          }
          if (unassignedCount === 1) {
            setLit(lastUnassigned);
            propQueue.push(lastUnassigned);
          }
        }
      }
      propQueue.length = 0;
      return true;
    };

    if (!propagate()) return { sat: false, model: [] };

    const pickUnassignedVar = (): number => {
      let bestVar = 0;
      let bestScore = -1;
      for (let v = 1; v <= this.numVars; v++) {
        if (assign[v] === 0 && this.varScore[v]! > bestScore) {
          bestScore = this.varScore[v]!;
          bestVar = v;
        }
      }
      return bestVar;
    };

    const dpll = (): boolean => {
      const v = pickUnassignedVar();
      if (v === 0) return true;

      for (const polarity of [1, -1] as const) {
        const mark = trail.length;
        const decisionLit = polarity > 0 ? v : -v;
        setLit(decisionLit);
        propQueue.length = 0;
        propQueue.push(decisionLit);
        if (propagate() && dpll()) {
          return true;
        }
        rollbackTo(mark);
      }
      return false;
    };

    const ok = dpll();
    if (!ok) return { sat: false, model: [] };

    const model = new Array<boolean>(this.numVars + 1).fill(false);
    for (let v = 1; v <= this.numVars; v++) {
      model[v] = assign[v] === 1;
    }
    return { sat: true, model };
  }
}

function solveAigConeSat(
  nodes: AigNode[],
  targetLit: number,
  extraAsserts: number[] = [],
): { sat: boolean; nodeVarMap: Map<number, number>; model: boolean[] } {
  if (targetLit === AIG_CONST_0) {
    return { sat: false, nodeVarMap: new Map(), model: [] };
  }

  // Collect reachable nodes from targetLit and extraAsserts
  const reachable = new Set<number>();
  const stack: number[] = [aigNodeId(targetLit)];
  for (const a of extraAsserts) {
    if (a === AIG_CONST_0) return { sat: false, nodeVarMap: new Map(), model: [] };
    stack.push(aigNodeId(a));
  }
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (reachable.has(id)) continue;
    reachable.add(id);
    const node = nodes[id]!;
    if (node.kind === "and") {
      stack.push(aigNodeId(node.fanin0!));
      stack.push(aigNodeId(node.fanin1!));
    }
  }

  const nodeVarMap = new Map<number, number>();
  let nextVar = 1;
  for (const id of reachable) {
    nodeVarMap.set(id, nextVar++);
  }

  const litToCnf = (aigLit: number): number => {
    const v = nodeVarMap.get(aigNodeId(aigLit))!;
    return aigIsInv(aigLit) ? -v : v;
  };

  const solver = new DpllSatSolver(nextVar - 1);

  for (const id of reachable) {
    const node = nodes[id]!;
    const v = nodeVarMap.get(id)!;
    if (node.kind === "const0") {
      solver.addClause([-v]);
    } else if (node.kind === "and") {
      const la = litToCnf(node.fanin0!);
      const lb = litToCnf(node.fanin1!);
      // v <=> (la & lb)
      solver.addClause([-la, -lb, v]);
      solver.addClause([la, -v]);
      solver.addClause([lb, -v]);
    }
  }

  solver.addClause([litToCnf(targetLit)]);
  for (const a of extraAsserts) {
    solver.addClause([litToCnf(a)]);
  }

  const res = solver.solve();
  return { sat: res.sat, nodeVarMap, model: res.model };
}

function evalAigLiteralFromModel(lit: number, nodeVarMap: Map<number, number>, model: boolean[]): 0 | 1 {
  const id = aigNodeId(lit);
  if (id === 0) return aigIsInv(lit) ? 1 : 0;
  const v = nodeVarMap.get(id);
  const val = v !== undefined ? (model[v] ? 1 : 0) : 0;
  return aigIsInv(lit) ? (val === 1 ? 0 : 1) : val;
}

// ── Combinational / Next-State Equivalence Checking ────────────────────────

/**
 * Checks functional equivalence between two Verilog designs by constructing a
 * miter AIG (`OR` of `poA[i] ^ poB[i]` across matching outputs) and solving
 * with Tseitin CNF + DPLL SAT.
 */
export function checkVerilogEquivalence(
  designA: VerilogDesign,
  designB: VerilogDesign,
  options?: VerilogEquivalenceOptions,
): EquivalenceResult {
  const aigA = buildVerilogAig(designA, { topModule: options?.topModuleA });
  const aigB = buildVerilogAig(designB, { topModule: options?.topModuleB });

  const miter = new AigGraphBuilder();

  const piVecByName = new Map<string, number[]>();
  const allocMatchedInputs = (portsA: AigPortVector[], portsB: AigPortVector[]): void => {
    const allNames = new Map<string, number>();
    for (const p of portsA) allNames.set(p.name, p.width);
    for (const p of portsB) {
      const prevW = allNames.get(p.name) ?? 0;
      allNames.set(p.name, Math.max(prevW, p.width));
    }
    for (const [name, w] of allNames) {
      const lits: number[] = [];
      for (let i = 0; i < w; i++) {
        lits.push(miter.createPi(w === 1 ? name : `${name}[${i}]`));
      }
      piVecByName.set(name, lits);
    }
  };

  allocMatchedInputs(aigA.primaryInputs, aigB.primaryInputs);

  // Also map matching latch Q outputs as aligned pseudo-PIs
  const latchQMapA = new Map<number, number>();
  const latchQMapB = new Map<number, number>();
  const latchPseudoPis = new Map<string, number>();
  for (const la of aigA.latches) {
    const qLit = miter.createPi(`latch:${la.name}`);
    latchPseudoPis.set(la.name, qLit);
    latchQMapA.set(aigNodeId(la.q), qLit);
  }
  for (const lb of aigB.latches) {
    const qLit = latchPseudoPis.get(lb.name) ?? miter.createPi(`latch:${lb.name}`);
    latchQMapB.set(aigNodeId(lb.q), qLit);
  }

  const copyAigIntoMiter = (
    src: VerilogAig,
    latchMap: Map<number, number>,
  ): { poByName: Map<string, number[]>; latchDByName: Map<string, number> } => {
    const nodeRemap = new Int32Array(src.nodes.length);
    nodeRemap[0] = AIG_CONST_0;
    for (const pi of src.primaryInputs) {
      const miterLits = piVecByName.get(pi.name)!;
      for (let b = 0; b < pi.lits.length; b++) {
        nodeRemap[aigNodeId(pi.lits[b]!)] = miterLits[b]!;
      }
    }
    for (const [qId, mLit] of latchMap) {
      nodeRemap[qId] = mLit;
    }

    const remapLit = (lit: number): number => {
      const mapped = nodeRemap[aigNodeId(lit)]!;
      return aigIsInv(lit) ? aigNot(mapped) : mapped;
    };

    for (let id = 1; id < src.nodes.length; id++) {
      const node = src.nodes[id]!;
      if (node.kind === "and") {
        nodeRemap[id] = miter.and(remapLit(node.fanin0!), remapLit(node.fanin1!));
      }
    }

    const poByName = new Map<string, number[]>();
    for (const po of src.primaryOutputs) {
      poByName.set(
        po.name,
        po.lits.map((l) => remapLit(l)),
      );
    }
    const latchDByName = new Map<string, number>();
    for (const l of src.latches) {
      latchDByName.set(l.name, remapLit(l.d));
    }
    return { poByName, latchDByName };
  };

  const mappedA = copyAigIntoMiter(aigA, latchQMapA);
  const mappedB = copyAigIntoMiter(aigB, latchQMapB);

  let miterOut = AIG_CONST_0;
  let comparedAny = false;

  for (const [poName, bitsA] of mappedA.poByName) {
    const bitsB = mappedB.poByName.get(poName);
    if (!bitsB) continue;
    comparedAny = true;
    const w = Math.max(bitsA.length, bitsB.length);
    const la = miter.resize(bitsA, w);
    const lb = miter.resize(bitsB, w);
    for (let i = 0; i < w; i++) {
      miterOut = miter.or(miterOut, miter.xor(la[i]!, lb[i]!));
    }
  }

  for (const [lName, dA] of mappedA.latchDByName) {
    const dB = mappedB.latchDByName.get(lName);
    if (dB === undefined) continue;
    comparedAny = true;
    miterOut = miter.or(miterOut, miter.xor(dA, dB));
  }

  if (!comparedAny) {
    throw new Error("No matching primary outputs found between the two Verilog designs.");
  }

  if (miterOut === AIG_CONST_0) {
    return { equivalent: true };
  }

  const satRes = solveAigConeSat(miter.nodes, miterOut);
  if (!satRes.sat) {
    return { equivalent: true };
  }

  const counterexample: Record<string, number> = {};
  for (const [name, lits] of piVecByName) {
    let val = 0;
    for (let b = 0; b < lits.length; b++) {
      const bit = evalAigLiteralFromModel(lits[b]!, satRes.nodeVarMap, satRes.model);
      if (bit === 1) val = (val | (1 << b)) >>> 0;
    }
    counterexample[name] = val;
  }

  return { equivalent: false, counterexample };
}

// ── Bounded Model Checking (BMC) ───────────────────────────────────────────

/**
 * Unrolls a sequential Verilog AIG for `k = 0..maxCycles` starting from initial
 * state (`0` or `initial`-block constant) and checks a safety property
 * (`propertySignal` expected `1`, or `forbiddenSignal` expected `0`) via DPLL SAT.
 */
export function runVerilogBmc(design: VerilogDesign, options: VerilogBmcOptions): BmcResult {
  const aig = buildVerilogAig(design, { topModule: options.topModule });
  const maxCycles = options.maxCycles ?? 8;

  if (!options.propertySignal && !options.forbiddenSignal) {
    throw new Error("runVerilogBmc requires either 'propertySignal' or 'forbiddenSignal'.");
  }
  if (options.propertySignal && !aig.signals.has(options.propertySignal)) {
    throw new Error(`Property signal '${options.propertySignal}' not found in module '${aig.topModuleName}'.`);
  }
  if (options.forbiddenSignal && !aig.signals.has(options.forbiddenSignal)) {
    throw new Error(`Forbidden signal '${options.forbiddenSignal}' not found in module '${aig.topModuleName}'.`);
  }

  const unroll = new AigGraphBuilder();
  let stateLits: number[] = aig.latches.map((l) => (l.init === 1 ? AIG_CONST_1 : AIG_CONST_0));

  const cyclePiSnapshots: Array<Map<string, number[]>> = [];
  const cycleSignalSnapshots: Array<Map<string, number[]>> = [];
  const assumptionsAll: number[] = [];

  for (let k = 0; k <= maxCycles; k++) {
    const nodeRemap = new Int32Array(aig.nodes.length);
    nodeRemap[0] = AIG_CONST_0;

    const cyclePis = new Map<string, number[]>();
    for (const pi of aig.primaryInputs) {
      const assumed = options.assumptions?.[pi.name];
      const lits: number[] = [];
      for (let b = 0; b < pi.lits.length; b++) {
        let lit: number;
        if (assumed !== undefined) {
          lit = ((assumed >>> b) & 1) === 1 ? AIG_CONST_1 : AIG_CONST_0;
        } else {
          lit = unroll.createPi(`${pi.name}@${k}[${b}]`);
        }
        lits.push(lit);
        nodeRemap[aigNodeId(pi.lits[b]!)] = lit;
      }
      cyclePis.set(pi.name, lits);
    }
    cyclePiSnapshots.push(cyclePis);

    for (let i = 0; i < aig.latches.length; i++) {
      nodeRemap[aigNodeId(aig.latches[i]!.q)] = stateLits[i]!;
    }

    const remapLit = (lit: number): number => {
      const mapped = nodeRemap[aigNodeId(lit)]!;
      return aigIsInv(lit) ? aigNot(mapped) : mapped;
    };

    for (let id = 1; id < aig.nodes.length; id++) {
      const node = aig.nodes[id]!;
      if (node.kind === "and") {
        nodeRemap[id] = unroll.and(remapLit(node.fanin0!), remapLit(node.fanin1!));
      }
    }

    const cycleSigs = new Map<string, number[]>();
    for (const [sigName, lits] of aig.signals) {
      cycleSigs.set(
        sigName,
        lits.map((l) => remapLit(l)),
      );
    }
    cycleSignalSnapshots.push(cycleSigs);

    let badLit = AIG_CONST_0;
    if (options.propertySignal) {
      const propBits = cycleSigs.get(options.propertySignal)!;
      badLit = unroll.or(badLit, aigNot(unroll.orReduce(propBits)));
    }
    if (options.forbiddenSignal) {
      const forbBits = cycleSigs.get(options.forbiddenSignal)!;
      badLit = unroll.or(badLit, unroll.orReduce(forbBits));
    }

    if (badLit !== AIG_CONST_0) {
      const satRes = solveAigConeSat(unroll.nodes, badLit, assumptionsAll);
      if (satRes.sat) {
        // Evaluate every unrolled node concretely under the SAT model so outputs & latches are populated
        const concrete = new Uint8Array(unroll.nodes.length);
        for (let id = 0; id < unroll.nodes.length; id++) {
          const node = unroll.nodes[id]!;
          if (node.kind === "const0") {
            concrete[id] = 0;
          } else if (node.kind === "pi") {
            const v = satRes.nodeVarMap.get(id);
            concrete[id] = v !== undefined && satRes.model[v] ? 1 : 0;
          } else if (node.kind === "and") {
            const evalF = (l: number): number => {
              const b = concrete[aigNodeId(l)]!;
              return aigIsInv(l) ? b ^ 1 : b;
            };
            concrete[id] = evalF(node.fanin0!) & evalF(node.fanin1!);
          }
        }

        const evalConcreteVec = (lits: number[]): number => {
          let val = 0;
          for (let b = 0; b < lits.length; b++) {
            const l = lits[b]!;
            const bit = concrete[aigNodeId(l)]! ^ (aigIsInv(l) ? 1 : 0);
            if (bit === 1) val = (val | (1 << b)) >>> 0;
          }
          return val;
        };

        const trace: Array<Record<string, number>> = [];
        for (let t = 0; t <= k; t++) {
          const row: Record<string, number> = {};
          const sigsT = cycleSignalSnapshots[t]!;
          for (const [sName, lits] of sigsT) {
            row[sName] = evalConcreteVec(lits);
          }
          const pisT = cyclePiSnapshots[t]!;
          for (const [pName, lits] of pisT) {
            row[pName] = evalConcreteVec(lits);
          }
          trace.push(row);
        }

        return {
          holds: false,
          depthChecked: k + 1,
          counterexampleTrace: trace,
        };
      }
    }

    // Advance state latches to cycle k + 1
    stateLits = aig.latches.map((l) => remapLit(l.d));
  }

  return {
    holds: true,
    depthChecked: maxCycles,
  };
}

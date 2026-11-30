// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Levelized-IR Compiled/JIT Simulator & 32-Lane Bit-Parallel Simulator for IEEE 1364 Verilog.
 *
 * Features:
 * 1. Flat indexed signal table backed by `Uint32Array` dual-bit 4-state buffers:
 *    - `xz=0, val=0` => `'0'`
 *    - `xz=0, val=1` => `'1'`
 *    - `xz=1, val=0` => `'X'`
 *    - `xz=1, val=1` => `'Z'`
 * 2. Topological levelization of combinational nodes (`assign`, gate primitives, comb `always`,
 *    and hierarchical port bindings) with cycle convergence up to `maxDeltaCycles`.
 * 3. JIT-compiled JS evaluation kernels (`evalComb`, `evalSeq`) generated via `new Function(...)`
 *    operating directly on `Uint32Array` buffers.
 * 4. Clean fallback to `VerilogSimulator` for >32-bit signals or unsupported constructs.
 * 5. `simulateVerilogBatch32`: 32-lane bit-sliced 2-state parallel simulator packing up to
 *    32 independent stimulus lanes into `Uint32Array` bit-slice words.
 */

import type {
  LogicVal,
  VerilogAlwaysItem,
  VerilogDesign,
  VerilogExpr,
  VerilogGateItem,
  VerilogGateType,
  VerilogModule,
  VerilogStmt,
} from "../types.js";
import { LogicVector } from "./logic4.js";
import {
  type SimulationOptions,
  type SimulationSnapshot,
  type SimulationStepStimulus,
  type StimulusValue,
  VerilogSimulator,
} from "./simulator.js";

export interface CompiledSimulationOptions extends SimulationOptions {
  /** Force fallback to interpreted `VerilogSimulator` (for testing/comparison). */
  preferFallback?: boolean | undefined;
}

export interface CompiledSignalDescriptor {
  id: number;
  name: string;
  width: number;
  lsbOffset: number;
  mask: number;
  initVal: number;
  initXz: number;
  topLevel: boolean;
}

export type CompiledEvalCombFn = (val: Uint32Array, xz: Uint32Array) => number;

export type CompiledEvalSeqFn = (
  val: Uint32Array,
  xz: Uint32Array,
  prevVal: Uint32Array,
  prevXz: Uint32Array,
  nextVal: Uint32Array,
  nextXz: Uint32Array,
) => void;

export type CompiledRunInitialFn = (val: Uint32Array, xz: Uint32Array) => void;

export interface CompiledVerilogKernel {
  topModuleName: string;
  isFallback: boolean;
  fallbackReason?: string | undefined;
  signalCount: number;
  signals: CompiledSignalDescriptor[];
  signalIndexByName: Map<string, number>;
  val: Uint32Array;
  xz: Uint32Array;
  prevVal: Uint32Array;
  prevXz: Uint32Array;
  nextVal: Uint32Array;
  nextXz: Uint32Array;
  combLevels: number[][];
  hasCombCycle: boolean;
  maxDeltaCycles: number;
  evalComb: CompiledEvalCombFn;
  evalSeq: CompiledEvalSeqFn;
  runInitial: CompiledRunInitialFn;
  resetBuffers: () => void;
}

export interface Batch32Result {
  laneCount: number;
  stepCount: number;
  signalNames: string[];
  signalWidths: Record<string, number>;
  signalBitOffsets: Record<string, number>;
  totalBits: number;
  bits: Uint32Array;
  stepBitBuffers: Uint32Array[];
  lanes: SimulationSnapshot[][];
  getLaneSignal: (lane: number, name: string, stepIndex?: number) => number;
}

// ── Internal Flattening & IR Structures ────────────────────────────────────

interface ConstVal {
  val: number;
  xz: number;
  width: number;
}

interface FlatScope {
  prefix: string;
  mod: VerilogModule;
  signalByName: Map<string, number>;
  paramByName: Map<string, ConstVal>;
}

type CombNodeIR =
  | { kind: "assign"; scope: FlatScope; lhs: VerilogExpr; rhs: VerilogExpr; reads: Set<number>; writes: Set<number> }
  | { kind: "gate"; scope: FlatScope; item: VerilogGateItem; reads: Set<number>; writes: Set<number> }
  | { kind: "always_comb"; scope: FlatScope; item: VerilogAlwaysItem; reads: Set<number>; writes: Set<number> }
  | {
      kind: "port_in";
      parentScope: FlatScope;
      childSigId: number;
      parentExpr: VerilogExpr;
      reads: Set<number>;
      writes: Set<number>;
    }
  | {
      kind: "port_out";
      parentScope: FlatScope;
      parentLhs: VerilogExpr;
      childSigId: number;
      reads: Set<number>;
      writes: Set<number>;
    };

interface SeqNodeIR {
  scope: FlatScope;
  item: VerilogAlwaysItem;
}

interface InitNodeIR {
  scope: FlatScope;
  stmt: VerilogStmt;
}

interface FlattenedDesignIR {
  topModuleName: string;
  signals: CompiledSignalDescriptor[];
  signalIndexByName: Map<string, number>;
  combNodes: CombNodeIR[];
  combLevels: number[][];
  combCyclicNodes: number[];
  hasCombCycle: boolean;
  seqNodes: SeqNodeIR[];
  initNodes: InitNodeIR[];
  maxDeltaCycles: number;
}

function widthMask(w: number): number {
  if (w >= 32) return 0xffffffff >>> 0;
  if (w <= 0) return 0;
  return ((1 << w) - 1) >>> 0;
}

function logicVectorToDualBits(vec: LogicVector, targetWidth?: number): ConstVal {
  const w = targetWidth !== undefined ? targetWidth : vec.width;
  let val = 0;
  let xz = 0;
  const limit = Math.min(w, 32);
  for (let i = 0; i < limit; i++) {
    const bit = vec.bitAt(i);
    const bitMask = (1 << i) >>> 0;
    if (bit === "1") {
      val = (val | bitMask) >>> 0;
    } else if (bit === "X") {
      xz = (xz | bitMask) >>> 0;
    } else if (bit === "Z") {
      val = (val | bitMask) >>> 0;
      xz = (xz | bitMask) >>> 0;
    }
  }
  return { val: val >>> 0, xz: xz >>> 0, width: w };
}

function dualBitsToLogicVector(val: number, xz: number, width: number): LogicVector {
  const bits: LogicVal[] = new Array<LogicVal>(width);
  for (let i = 0; i < width; i++) {
    const vBit = (val >>> i) & 1;
    const xBit = (xz >>> i) & 1;
    if (xBit === 0) {
      bits[i] = vBit === 1 ? "1" : "0";
    } else {
      bits[i] = vBit === 1 ? "Z" : "X";
    }
  }
  return new LogicVector(bits);
}

function dualBitsToBitString(val: number, xz: number, width: number): string {
  let out = "";
  for (let i = width - 1; i >= 0; i--) {
    const vBit = (val >>> i) & 1;
    const xBit = (xz >>> i) & 1;
    if (xBit === 0) out += vBit === 1 ? "1" : "0";
    else out += vBit === 1 ? "Z" : "X";
  }
  return out;
}

function evalStaticConstExpr(expr: VerilogExpr, params: Map<string, ConstVal>): ConstVal | null {
  switch (expr.kind) {
    case "number": {
      const vec = LogicVector.fromSizedLiteral(expr.base ?? "d", expr.digits, expr.width);
      if (vec.width > 32) return null;
      return logicVectorToDualBits(vec);
    }
    case "identifier": {
      return params.get(expr.name) ?? null;
    }
    case "unary": {
      const opVal = evalStaticConstExpr(expr.operand, params);
      if (!opVal) return null;
      const mask = widthMask(opVal.width);
      if (expr.op === "+") return opVal;
      if (expr.op === "-") {
        if ((opVal.xz & mask) !== 0) return { val: 0, xz: mask, width: opVal.width };
        return { val: (-opVal.val & mask) >>> 0, xz: 0, width: opVal.width };
      }
      if (expr.op === "~") {
        return {
          val: (~opVal.val & ~opVal.xz & mask) >>> 0,
          xz: (opVal.xz & mask) >>> 0,
          width: opVal.width,
        };
      }
      return null;
    }
    case "binary": {
      const l = evalStaticConstExpr(expr.left, params);
      const r = evalStaticConstExpr(expr.right, params);
      if (!l || !r) return null;
      const w = Math.max(l.width, r.width);
      if (w > 32) return null;
      const mask = widthMask(w);
      if (l.xz !== 0 || r.xz !== 0) {
        return { val: 0, xz: mask, width: w };
      }
      const lv = l.val >>> 0;
      const rv = r.val >>> 0;
      let res = 0;
      switch (expr.op) {
        case "+":
          res = (lv + rv) & mask;
          break;
        case "-":
          res = (lv - rv) & mask;
          break;
        case "*":
          res = Math.imul(lv, rv) & mask;
          break;
        case "/":
          if (rv === 0) return { val: 0, xz: mask, width: w };
          res = Math.trunc(lv / rv) & mask;
          break;
        case "%":
          if (rv === 0) return { val: 0, xz: mask, width: w };
          res = (lv % rv) & mask;
          break;
        case "&":
          res = lv & rv & mask;
          break;
        case "|":
          res = (lv | rv) & mask;
          break;
        case "^":
          res = (lv ^ rv) & mask;
          break;
        case "<<":
        case "<<<":
          res = rv >= l.width ? 0 : (lv << rv) & widthMask(l.width);
          return { val: res >>> 0, xz: 0, width: l.width };
        case ">>":
        case ">>>":
          res = rv >= l.width ? 0 : (lv >>> rv) & widthMask(l.width);
          return { val: res >>> 0, xz: 0, width: l.width };
        default:
          return null;
      }
      return { val: res >>> 0, xz: 0, width: w };
    }
    default:
      return null;
  }
}

function tryEvalConstInt(expr: VerilogExpr, scope: FlatScope): number | null {
  const c = evalStaticConstExpr(expr, scope.paramByName);
  if (!c || (c.xz & widthMask(c.width)) !== 0) return null;
  return c.val >>> 0;
}

function collectExprReads(expr: VerilogExpr, scope: FlatScope, out: Set<number>): void {
  switch (expr.kind) {
    case "number":
      return;
    case "identifier": {
      if (scope.paramByName.has(expr.name)) return;
      const sigId = scope.signalByName.get(expr.name);
      if (sigId !== undefined) out.add(sigId);
      return;
    }
    case "index":
      collectExprReads(expr.target, scope, out);
      collectExprReads(expr.index, scope, out);
      return;
    case "slice":
      collectExprReads(expr.target, scope, out);
      collectExprReads(expr.msb, scope, out);
      collectExprReads(expr.lsb, scope, out);
      return;
    case "unary":
      collectExprReads(expr.operand, scope, out);
      return;
    case "binary":
      collectExprReads(expr.left, scope, out);
      collectExprReads(expr.right, scope, out);
      return;
    case "ternary":
      collectExprReads(expr.condition, scope, out);
      collectExprReads(expr.consequent, scope, out);
      collectExprReads(expr.alternate, scope, out);
      return;
    case "concat":
      for (const el of expr.elements) collectExprReads(el, scope, out);
      return;
    case "replicate":
      collectExprReads(expr.count, scope, out);
      for (const el of expr.elements) collectExprReads(el, scope, out);
      return;
    case "call":
      for (const a of expr.args) collectExprReads(a, scope, out);
      return;
    case "member":
      collectExprReads(expr.target, scope, out);
      return;
  }
}

function collectLValueWritesAndIndexReads(
  lhs: VerilogExpr,
  scope: FlatScope,
  writes: Set<number>,
  reads: Set<number>,
): void {
  switch (lhs.kind) {
    case "identifier": {
      const sigId = scope.signalByName.get(lhs.name);
      if (sigId !== undefined) writes.add(sigId);
      return;
    }
    case "index":
      if (lhs.target.kind === "identifier") {
        const sigId = scope.signalByName.get(lhs.target.name);
        if (sigId !== undefined) writes.add(sigId);
      }
      collectExprReads(lhs.index, scope, reads);
      return;
    case "slice":
      if (lhs.target.kind === "identifier") {
        const sigId = scope.signalByName.get(lhs.target.name);
        if (sigId !== undefined) writes.add(sigId);
      }
      collectExprReads(lhs.msb, scope, reads);
      collectExprReads(lhs.lsb, scope, reads);
      return;
    case "concat":
      for (const el of lhs.elements) {
        collectLValueWritesAndIndexReads(el, scope, writes, reads);
      }
      return;
    default:
      return;
  }
}

function collectStmtDeps(stmt: VerilogStmt, scope: FlatScope, reads: Set<number>, writes: Set<number>): void {
  switch (stmt.kind) {
    case "empty":
      return;
    case "block":
      for (const s of stmt.statements) collectStmtDeps(s, scope, reads, writes);
      return;
    case "blocking_assign":
    case "nonblocking_assign":
      collectExprReads(stmt.rhs, scope, reads);
      collectLValueWritesAndIndexReads(stmt.lhs, scope, writes, reads);
      return;
    case "if":
      collectExprReads(stmt.condition, scope, reads);
      collectStmtDeps(stmt.consequent, scope, reads, writes);
      if (stmt.alternate) collectStmtDeps(stmt.alternate, scope, reads, writes);
      return;
    case "case":
      collectExprReads(stmt.expression, scope, reads);
      for (const ci of stmt.items) {
        for (const p of ci.patterns) collectExprReads(p, scope, reads);
        collectStmtDeps(ci.statement, scope, reads, writes);
      }
      return;
    case "for":
      collectStmtDeps(stmt.init, scope, reads, writes);
      collectExprReads(stmt.condition, scope, reads);
      collectStmtDeps(stmt.update, scope, reads, writes);
      collectStmtDeps(stmt.body, scope, reads, writes);
      return;
  }
}

function validateAndGetExprWidth(expr: VerilogExpr, scope: FlatScope): number | null {
  switch (expr.kind) {
    case "number": {
      const vec = LogicVector.fromSizedLiteral(expr.base ?? "d", expr.digits, expr.width);
      return vec.width <= 32 ? vec.width : null;
    }
    case "identifier": {
      const p = scope.paramByName.get(expr.name);
      if (p) return p.width <= 32 ? p.width : null;
      const sigId = scope.signalByName.get(expr.name);
      if (sigId === undefined) return 1;
      return null; // resolved via signals array at caller if needed
    }
    default:
      return null;
  }
}

function flattenDesign(design: VerilogDesign, options?: CompiledSimulationOptions): FlattenedDesignIR | string {
  const modulesByName = new Map<string, VerilogModule>();
  for (const m of design.modules) {
    modulesByName.set(m.name, m);
  }
  const topName = options?.topModule ?? design.modules[design.modules.length - 1]?.name;
  const topMod = topName ? modulesByName.get(topName) : undefined;
  if (!topMod) {
    throw new Error(`Top module '${topName ?? "(none)"}' not found in Verilog design.`);
  }

  const signals: CompiledSignalDescriptor[] = [];
  const signalIndexByName = new Map<string, number>();
  const combNodes: CombNodeIR[] = [];
  const seqNodes: SeqNodeIR[] = [];
  const initNodes: InitNodeIR[] = [];

  let fallbackError: string | null = null;

  const instantiate = (
    mod: VerilogModule,
    prefix: string,
    isTop: boolean,
    paramOverrides?: Map<string, ConstVal>,
  ): FlatScope | null => {
    const signalByName = new Map<string, number>();
    const paramByName = new Map<string, ConstVal>();

    for (const [pName, pDecl] of mod.parameters) {
      const ov = paramOverrides?.get(pName);
      if (ov) {
        paramByName.set(pName, ov);
      } else {
        const evaluated = evalStaticConstExpr(pDecl.value, paramByName);
        if (!evaluated) {
          fallbackError = `Non-static or >32-bit parameter '${pName}' in module '${mod.name}'`;
          return null;
        }
        paramByName.set(pName, evaluated);
      }
    }

    const addSignal = (
      localName: string,
      width: number,
      lsbOffset: number,
      initVal: number,
      initXz: number,
    ): number => {
      const fullName = prefix ? `${prefix}.${localName}` : localName;
      const existing = signalByName.get(localName);
      if (existing !== undefined) return existing;
      const id = signals.length;
      signals.push({
        id,
        name: fullName,
        width,
        lsbOffset,
        mask: widthMask(width),
        initVal: initVal >>> 0,
        initXz: initXz >>> 0,
        topLevel: isTop,
      });
      signalByName.set(localName, id);
      signalIndexByName.set(fullName, id);
      return id;
    };

    for (const [pName, pDecl] of mod.ports) {
      const w = pDecl.range ? Math.abs(pDecl.range.msb - pDecl.range.lsb) + 1 : 1;
      if (w > 32) {
        fallbackError = `Port '${pName}' width ${w} > 32 bits`;
        return null;
      }
      const lsb = pDecl.range ? Math.min(pDecl.range.msb, pDecl.range.lsb) : 0;
      const isX = pDecl.netKind === "reg" || pDecl.direction === "input";
      const mask = widthMask(w);
      // X => xz=1, val=0; Z => xz=1, val=1
      addSignal(pName, w, lsb, isX ? 0 : mask, mask);
    }

    for (const [nName, nDecl] of mod.nets) {
      if (nDecl.arraySize) {
        fallbackError = `Unpacked array net '${nName}' requires fallback`;
        return null;
      }
      if (signalByName.has(nName) && !nDecl.initialValue) continue;
      const w = nDecl.range ? Math.abs(nDecl.range.msb - nDecl.range.lsb) + 1 : nDecl.kind === "integer" ? 32 : 1;
      if (w > 32) {
        fallbackError = `Net '${nName}' width ${w} > 32 bits`;
        return null;
      }
      const lsb = nDecl.range ? Math.min(nDecl.range.msb, nDecl.range.lsb) : 0;
      const mask = widthMask(w);
      let initV = 0;
      let initX = mask;
      if (nDecl.initialValue) {
        const cv = evalStaticConstExpr(nDecl.initialValue, paramByName);
        if (!cv) {
          fallbackError = `Non-static net initial value for '${nName}'`;
          return null;
        }
        initV = cv.val & mask;
        initX = cv.xz & mask;
      } else if (nDecl.kind !== "reg" && nDecl.kind !== "integer") {
        // Z => xz=1, val=1
        initV = mask;
        initX = mask;
      }
      const existingId = signalByName.get(nName);
      if (existingId !== undefined) {
        if (nDecl.initialValue) {
          const desc = signals[existingId]!;
          desc.initVal = initV >>> 0;
          desc.initXz = initX >>> 0;
        }
      } else {
        addSignal(nName, w, lsb, initV, initX);
      }
    }

    const scope: FlatScope = { prefix, mod, signalByName, paramByName };

    for (const item of mod.items) {
      if (item.kind === "generate" || item.kind === "function") {
        fallbackError = `Module item '${item.kind}' requires fallback`;
        return null;
      }
      if (item.kind === "typedef") continue;

      if (item.kind === "initial") {
        initNodes.push({ scope, stmt: item.body });
      } else if (item.kind === "assign") {
        const reads = new Set<number>();
        const writes = new Set<number>();
        collectExprReads(item.rhs, scope, reads);
        collectLValueWritesAndIndexReads(item.lhs, scope, writes, reads);
        combNodes.push({ kind: "assign", scope, lhs: item.lhs, rhs: item.rhs, reads, writes });
      } else if (item.kind === "gate") {
        const outExpr = item.ports[0];
        if (!outExpr) continue;
        const reads = new Set<number>();
        const writes = new Set<number>();
        for (let i = 1; i < item.ports.length; i++) {
          collectExprReads(item.ports[i]!, scope, reads);
        }
        collectLValueWritesAndIndexReads(outExpr, scope, writes, reads);
        combNodes.push({ kind: "gate", scope, item, reads, writes });
      } else if (item.kind === "always") {
        const isSeq = item.sensitivity.some((s) => s.kind === "posedge" || s.kind === "negedge");
        if (isSeq) {
          seqNodes.push({ scope, item });
        } else {
          const reads = new Set<number>();
          const writes = new Set<number>();
          collectStmtDeps(item.body, scope, reads, writes);
          combNodes.push({ kind: "always_comb", scope, item, reads, writes });
        }
      } else if (item.kind === "instantiation") {
        const childMod = modulesByName.get(item.moduleType);
        if (!childMod) continue;
        const childParams = new Map<string, ConstVal>();
        const childParamNames = Array.from(childMod.parameters.keys());
        for (let idx = 0; idx < item.paramOverrides.length; idx++) {
          const ov = item.paramOverrides[idx]!;
          const name = ov.name ?? childParamNames[idx];
          if (name) {
            const cv = evalStaticConstExpr(ov.expr, paramByName);
            if (!cv) {
              fallbackError = `Non-static parameter override '${name}' on instance '${item.instanceName}'`;
              return null;
            }
            childParams.set(name, cv);
          }
        }
        const childPrefix = prefix ? `${prefix}.${item.instanceName}` : item.instanceName;
        const childScope = instantiate(childMod, childPrefix, false, childParams);
        if (!childScope) return null;

        for (let idx = 0; idx < item.connections.length; idx++) {
          const conn = item.connections[idx]!;
          const childPort = conn.portName ?? childMod.portOrder[idx];
          if (!childPort) continue;
          const pDecl = childMod.ports.get(childPort);
          const dir = pDecl?.direction ?? "input";
          const childSigId = childScope.signalByName.get(childPort);
          if (childSigId === undefined) continue;

          if (dir === "input" || dir === "inout") {
            const reads = new Set<number>();
            collectExprReads(conn.expr, scope, reads);
            combNodes.push({
              kind: "port_in",
              parentScope: scope,
              childSigId,
              parentExpr: conn.expr,
              reads,
              writes: new Set([childSigId]),
            });
          }
          if (dir === "output" || dir === "inout") {
            const reads = new Set<number>([childSigId]);
            const writes = new Set<number>();
            collectLValueWritesAndIndexReads(conn.expr, scope, writes, reads);
            combNodes.push({
              kind: "port_out",
              parentScope: scope,
              parentLhs: conn.expr,
              childSigId,
              reads,
              writes,
            });
          }
        }
      }
    }

    return scope;
  };

  const rootScope = instantiate(topMod, "", true);
  if (!rootScope) {
    return fallbackError ?? "Unsupported construct for compiled simulator";
  }

  // Validate all expressions/statements in nodes fit within 32-bit compiled semantics
  const checkStmtSupported = (stmt: VerilogStmt, scope: FlatScope): boolean => {
    switch (stmt.kind) {
      case "empty":
        return true;
      case "block":
        return stmt.statements.every((s) => checkStmtSupported(s, scope));
      case "blocking_assign":
      case "nonblocking_assign":
        return checkExprSupported(stmt.rhs, scope) !== null && checkLValueSupported(stmt.lhs, scope);
      case "if":
        return (
          checkExprSupported(stmt.condition, scope) !== null &&
          checkStmtSupported(stmt.consequent, scope) &&
          (!stmt.alternate || checkStmtSupported(stmt.alternate, scope))
        );
      case "case":
        if (checkExprSupported(stmt.expression, scope) === null) return false;
        for (const ci of stmt.items) {
          for (const p of ci.patterns) {
            if (checkExprSupported(p, scope) === null) return false;
          }
          if (!checkStmtSupported(ci.statement, scope)) return false;
        }
        return true;
      case "for":
        return false;
    }
  };

  const checkLValueSupported = (lhs: VerilogExpr, scope: FlatScope): boolean => {
    switch (lhs.kind) {
      case "identifier":
        return true;
      case "index":
        return lhs.target.kind === "identifier" && checkExprSupported(lhs.index, scope) !== null;
      case "slice":
        return (
          lhs.target.kind === "identifier" &&
          tryEvalConstInt(lhs.msb, scope) !== null &&
          tryEvalConstInt(lhs.lsb, scope) !== null
        );
      case "concat":
        return lhs.elements.every((el) => checkLValueSupported(el, scope));
      default:
        return false;
    }
  };

  const checkExprSupported = (expr: VerilogExpr, scope: FlatScope): number | null => {
    switch (expr.kind) {
      case "number": {
        const w = validateAndGetExprWidth(expr, scope);
        return w;
      }
      case "identifier": {
        const p = scope.paramByName.get(expr.name);
        if (p) return p.width <= 32 ? p.width : null;
        const id = scope.signalByName.get(expr.name);
        if (id !== undefined) return signals[id]!.width;
        return 1;
      }
      case "index": {
        const tw = checkExprSupported(expr.target, scope);
        const iw = checkExprSupported(expr.index, scope);
        return tw !== null && iw !== null ? 1 : null;
      }
      case "slice": {
        const tw = checkExprSupported(expr.target, scope);
        const m = tryEvalConstInt(expr.msb, scope);
        const l = tryEvalConstInt(expr.lsb, scope);
        if (tw === null || m === null || l === null) return null;
        const w = Math.abs(m - l) + 1;
        return w <= 32 ? w : null;
      }
      case "unary": {
        const ow = checkExprSupported(expr.operand, scope);
        if (ow === null) return null;
        return expr.op === "+" || expr.op === "-" || expr.op === "~" ? ow : 1;
      }
      case "binary": {
        const lw = checkExprSupported(expr.left, scope);
        const rw = checkExprSupported(expr.right, scope);
        if (lw === null || rw === null) return null;
        switch (expr.op) {
          case "&&":
          case "||":
          case "==":
          case "!=":
          case "===":
          case "!==":
          case "<":
          case "<=":
          case ">":
          case ">=":
            return 1;
          case "<<":
          case "<<<":
          case ">>":
          case ">>>":
            return lw;
          default: {
            const w = Math.max(lw, rw);
            return w <= 32 ? w : null;
          }
        }
      }
      case "ternary": {
        const cw = checkExprSupported(expr.condition, scope);
        const tw = checkExprSupported(expr.consequent, scope);
        const aw = checkExprSupported(expr.alternate, scope);
        if (cw === null || tw === null || aw === null) return null;
        const w = Math.max(tw, aw);
        return w <= 32 ? w : null;
      }
      case "concat": {
        let total = 0;
        for (const el of expr.elements) {
          const ew = checkExprSupported(el, scope);
          if (ew === null) return null;
          total += ew;
        }
        return total > 0 && total <= 32 ? total : null;
      }
      case "replicate": {
        const count = tryEvalConstInt(expr.count, scope);
        if (count === null) return null;
        let inner = 0;
        for (const el of expr.elements) {
          const ew = checkExprSupported(el, scope);
          if (ew === null) return null;
          inner += ew;
        }
        const total = count === 0 ? 1 : count * inner;
        return total <= 32 ? total : null;
      }
      case "call":
        return null;
      case "member":
        return checkExprSupported(expr.target, scope);
    }
  };

  for (const init of initNodes) {
    if (!checkStmtSupported(init.stmt, init.scope)) {
      return `Unsupported initial statement in module '${init.scope.mod.name}'`;
    }
  }
  for (const seq of seqNodes) {
    if (!checkStmtSupported(seq.item.body, seq.scope)) {
      return `Unsupported sequential statement in module '${seq.scope.mod.name}'`;
    }
  }
  for (const cn of combNodes) {
    if (cn.kind === "assign") {
      if (checkExprSupported(cn.rhs, cn.scope) === null || !checkLValueSupported(cn.lhs, cn.scope)) {
        return `Unsupported continuous assign in module '${cn.scope.mod.name}'`;
      }
    } else if (cn.kind === "gate") {
      for (const p of cn.item.ports) {
        if (checkExprSupported(p, cn.scope) === null) {
          return `Unsupported gate port expression in module '${cn.scope.mod.name}'`;
        }
      }
      if (cn.item.ports[0] && !checkLValueSupported(cn.item.ports[0], cn.scope)) {
        return `Unsupported gate output lvalue in module '${cn.scope.mod.name}'`;
      }
    } else if (cn.kind === "always_comb") {
      if (!checkStmtSupported(cn.item.body, cn.scope)) {
        return `Unsupported combinational always statement in module '${cn.scope.mod.name}'`;
      }
    } else if (cn.kind === "port_in") {
      if (checkExprSupported(cn.parentExpr, cn.parentScope) === null) {
        return `Unsupported child input port expression`;
      }
    } else if (cn.kind === "port_out") {
      if (!checkLValueSupported(cn.parentLhs, cn.parentScope)) {
        return `Unsupported child output port lvalue`;
      }
    }
  }

  // Topological levelization (Kahn's algorithm)
  const nComb = combNodes.length;
  const writersOf = new Map<number, number[]>();
  for (let i = 0; i < nComb; i++) {
    for (const wSig of combNodes[i]!.writes) {
      let arr = writersOf.get(wSig);
      if (!arr) {
        arr = [];
        writersOf.set(wSig, arr);
      }
      arr.push(i);
    }
  }

  const adj: Set<number>[] = Array.from({ length: nComb }, () => new Set<number>());
  const inDeg = new Int32Array(nComb);
  const selfCycleNodes = new Set<number>();

  for (let b = 0; b < nComb; b++) {
    for (const rSig of combNodes[b]!.reads) {
      const writers = writersOf.get(rSig);
      if (!writers) continue;
      for (const a of writers) {
        if (a === b) {
          selfCycleNodes.add(a);
          continue;
        }
        if (!adj[a]!.has(b)) {
          adj[a]!.add(b);
          inDeg[b]! += 1;
        }
      }
    }
  }

  // Multiple writers to the same signal (e.g. tri-state or sequential evaluation) may require convergence
  let multiDriverSignal = false;
  for (const writers of writersOf.values()) {
    if (writers.length > 1) {
      multiDriverSignal = true;
      break;
    }
  }

  const combLevels: number[][] = [];
  const visited = new Uint8Array(nComb);
  let frontier: number[] = [];
  for (let i = 0; i < nComb; i++) {
    if (inDeg[i] === 0 && !selfCycleNodes.has(i)) {
      frontier.push(i);
    }
  }

  while (frontier.length > 0) {
    combLevels.push(frontier);
    const nextFrontier: number[] = [];
    for (const u of frontier) {
      visited[u] = 1;
      for (const v of adj[u]!) {
        inDeg[v]! -= 1;
        if (inDeg[v] === 0 && !selfCycleNodes.has(v)) {
          nextFrontier.push(v);
        }
      }
    }
    frontier = nextFrontier;
  }

  const combCyclicNodes: number[] = [];
  for (let i = 0; i < nComb; i++) {
    if (!visited[i]) combCyclicNodes.push(i);
  }

  return {
    topModuleName: topMod.name,
    signals,
    signalIndexByName,
    combNodes,
    combLevels,
    combCyclicNodes,
    hasCombCycle: combCyclicNodes.length > 0 || multiDriverSignal,
    seqNodes,
    initNodes,
    maxDeltaCycles: options?.maxDeltaCycles ?? 64,
  };
}

// ── JS JIT Code Generation for 4-State Uint32Array Kernels ─────────────────

class JsCodegenContext {
  private tempCounter = 0;
  readonly lines: string[] = [];
  private readonly signals: CompiledSignalDescriptor[];

  constructor(signals: CompiledSignalDescriptor[]) {
    this.signals = signals;
  }

  fresh(prefix: string): string {
    this.tempCounter += 1;
    return `${prefix}${this.tempCounter}`;
  }

  emit(line: string): void {
    this.lines.push(line);
  }

  getExprWidth(expr: VerilogExpr, scope: FlatScope): number {
    switch (expr.kind) {
      case "number":
        return LogicVector.fromSizedLiteral(expr.base ?? "d", expr.digits, expr.width).width;
      case "identifier": {
        const p = scope.paramByName.get(expr.name);
        if (p) return p.width;
        const id = scope.signalByName.get(expr.name);
        return id !== undefined ? this.signals[id]!.width : 1;
      }
      case "index":
        return 1;
      case "slice": {
        const m = tryEvalConstInt(expr.msb, scope) ?? 0;
        const l = tryEvalConstInt(expr.lsb, scope) ?? 0;
        return Math.abs(m - l) + 1;
      }
      case "unary":
        return expr.op === "+" || expr.op === "-" || expr.op === "~" ? this.getExprWidth(expr.operand, scope) : 1;
      case "binary":
        switch (expr.op) {
          case "&&":
          case "||":
          case "==":
          case "!=":
          case "===":
          case "!==":
          case "<":
          case "<=":
          case ">":
          case ">=":
            return 1;
          case "<<":
          case "<<<":
          case ">>":
          case ">>>":
            return this.getExprWidth(expr.left, scope);
          default:
            return Math.max(this.getExprWidth(expr.left, scope), this.getExprWidth(expr.right, scope));
        }
      case "ternary":
        return Math.max(this.getExprWidth(expr.consequent, scope), this.getExprWidth(expr.alternate, scope));
      case "concat":
        return expr.elements.reduce((acc, el) => acc + this.getExprWidth(el, scope), 0);
      case "replicate": {
        const count = tryEvalConstInt(expr.count, scope) ?? 0;
        if (count === 0) return 1;
        const inner = expr.elements.reduce((acc, el) => acc + this.getExprWidth(el, scope), 0);
        return count * inner;
      }
      case "member":
        return this.getExprWidth(expr.target, scope);
      case "call":
        return 1;
    }
  }

  getLValueWidth(lhs: VerilogExpr, scope: FlatScope): number {
    switch (lhs.kind) {
      case "identifier": {
        const id = scope.signalByName.get(lhs.name);
        return id !== undefined ? this.signals[id]!.width : 1;
      }
      case "index":
        return 1;
      case "slice": {
        const m = tryEvalConstInt(lhs.msb, scope) ?? 0;
        const l = tryEvalConstInt(lhs.lsb, scope) ?? 0;
        return Math.abs(m - l) + 1;
      }
      case "concat":
        return lhs.elements.reduce((acc, el) => acc + this.getLValueWidth(el, scope), 0);
      default:
        return 1;
    }
  }

  emitExpr(
    expr: VerilogExpr,
    scope: FlatScope,
    valArr: string,
    xzArr: string,
  ): { v: string; x: string; w: number; mask: number } {
    const vOut = this.fresh("v");
    const xOut = this.fresh("x");

    switch (expr.kind) {
      case "number": {
        const vec = LogicVector.fromSizedLiteral(expr.base ?? "d", expr.digits, expr.width);
        const cv = logicVectorToDualBits(vec);
        const mask = widthMask(cv.width);
        this.emit(`const ${vOut} = ${cv.val >>> 0}, ${xOut} = ${cv.xz >>> 0};`);
        return { v: vOut, x: xOut, w: cv.width, mask };
      }

      case "identifier": {
        const p = scope.paramByName.get(expr.name);
        if (p) {
          const mask = widthMask(p.width);
          this.emit(`const ${vOut} = ${p.val >>> 0}, ${xOut} = ${p.xz >>> 0};`);
          return { v: vOut, x: xOut, w: p.width, mask };
        }
        const id = scope.signalByName.get(expr.name);
        if (id !== undefined) {
          const sig = this.signals[id]!;
          this.emit(`const ${vOut} = ${valArr}[${id}] >>> 0, ${xOut} = ${xzArr}[${id}] >>> 0;`);
          return { v: vOut, x: xOut, w: sig.width, mask: sig.mask };
        }
        // Undeclared identifier defaults to 1'bX
        this.emit(`const ${vOut} = 0, ${xOut} = 1;`);
        return { v: vOut, x: xOut, w: 1, mask: 1 };
      }

      case "index": {
        const t = this.emitExpr(expr.target, scope, valArr, xzArr);
        const idx = this.emitExpr(expr.index, scope, valArr, xzArr);
        let baseLsb = 0;
        if (expr.target.kind === "identifier") {
          const id = scope.signalByName.get(expr.target.name);
          if (id !== undefined) baseLsb = this.signals[id]!.lsbOffset;
        }
        this.emit(`let ${vOut} = 0, ${xOut} = 1;`);
        this.emit(`if ((${idx.x} & ${idx.mask}) === 0) {`);
        this.emit(`  const bp = (${idx.v} >>> 0) - (${baseLsb});`);
        this.emit(`  if (bp >= 0 && bp < ${t.w}) { ${vOut} = (${t.v} >>> bp) & 1; ${xOut} = (${t.x} >>> bp) & 1; }`);
        this.emit(`}`);
        return { v: vOut, x: xOut, w: 1, mask: 1 };
      }

      case "slice": {
        const t = this.emitExpr(expr.target, scope, valArr, xzArr);
        const m = tryEvalConstInt(expr.msb, scope) ?? 0;
        const l = tryEvalConstInt(expr.lsb, scope) ?? 0;
        let baseLsb = 0;
        if (expr.target.kind === "identifier") {
          const id = scope.signalByName.get(expr.target.name);
          if (id !== undefined) baseLsb = this.signals[id]!.lsbOffset;
        }
        const hi = Math.max(m, l) - baseLsb;
        const lo = Math.min(m, l) - baseLsb;
        const w = hi - lo + 1;
        const mask = widthMask(w);
        if (lo >= 0 && hi < t.w) {
          this.emit(`const ${vOut} = ((${t.v} >>> ${lo}) & ${mask}) >>> 0;`);
          this.emit(`const ${xOut} = ((${t.x} >>> ${lo}) & ${mask}) >>> 0;`);
        } else {
          this.emit(`let ${vOut} = 0, ${xOut} = 0;`);
          for (let k = 0; k < w; k++) {
            const srcBit = lo + k;
            const dstBitMask = (1 << k) >>> 0;
            if (srcBit < 0 || srcBit >= t.w) {
              this.emit(`${xOut} = (${xOut} | ${dstBitMask}) >>> 0;`);
            } else {
              this.emit(`if ((${t.v} >>> ${srcBit}) & 1) ${vOut} = (${vOut} | ${dstBitMask}) >>> 0;`);
              this.emit(`if ((${t.x} >>> ${srcBit}) & 1) ${xOut} = (${xOut} | ${dstBitMask}) >>> 0;`);
            }
          }
        }
        return { v: vOut, x: xOut, w, mask };
      }

      case "unary": {
        const o = this.emitExpr(expr.operand, scope, valArr, xzArr);
        switch (expr.op) {
          case "+":
            return o;
          case "-":
            this.emit(`let ${vOut} = 0, ${xOut} = ${o.mask};`);
            this.emit(
              `if ((${o.x} & ${o.mask}) === 0) { ${vOut} = ((-(${o.v} >>> 0)) & ${o.mask}) >>> 0; ${xOut} = 0; }`,
            );
            return { v: vOut, x: xOut, w: o.w, mask: o.mask };
          case "~":
            this.emit(`const ${vOut} = ((~${o.v} & ~${o.x}) & ${o.mask}) >>> 0;`);
            this.emit(`const ${xOut} = (${o.x} & ${o.mask}) >>> 0;`);
            return { v: vOut, x: xOut, w: o.w, mask: o.mask };
          case "!":
            this.emit(`let ${vOut} = 0, ${xOut} = 0;`);
            this.emit(`if (((${o.v} & ~${o.x}) & ${o.mask}) !== 0) { ${vOut} = 0; ${xOut} = 0; }`);
            this.emit(`else if ((${o.x} & ${o.mask}) !== 0) { ${vOut} = 0; ${xOut} = 1; }`);
            this.emit(`else { ${vOut} = 1; ${xOut} = 0; }`);
            return { v: vOut, x: xOut, w: 1, mask: 1 };
          case "&":
          case "~&": {
            this.emit(`let ${vOut} = 1, ${xOut} = 0;`);
            this.emit(`if (((~${o.v} & ~${o.x}) & ${o.mask}) !== 0) { ${vOut} = 0; ${xOut} = 0; }`);
            this.emit(`else if ((${o.x} & ${o.mask}) !== 0) { ${vOut} = 0; ${xOut} = 1; }`);
            if (expr.op === "~&") {
              this.emit(`if (${xOut} === 0) ${vOut} ^= 1;`);
            }
            return { v: vOut, x: xOut, w: 1, mask: 1 };
          }
          case "|":
          case "~|": {
            this.emit(`let ${vOut} = 0, ${xOut} = 0;`);
            this.emit(`if (((${o.v} & ~${o.x}) & ${o.mask}) !== 0) { ${vOut} = 1; ${xOut} = 0; }`);
            this.emit(`else if ((${o.x} & ${o.mask}) !== 0) { ${vOut} = 0; ${xOut} = 1; }`);
            if (expr.op === "~|") {
              this.emit(`if (${xOut} === 0) ${vOut} ^= 1;`);
            }
            return { v: vOut, x: xOut, w: 1, mask: 1 };
          }
          case "^":
          case "~^":
          case "^~": {
            const p = this.fresh("p");
            this.emit(`let ${vOut} = 0, ${xOut} = 0;`);
            this.emit(`if ((${o.x} & ${o.mask}) !== 0) { ${xOut} = 1; } else {`);
            this.emit(`  let ${p} = (${o.v} & ${o.mask}) >>> 0;`);
            this.emit(`  ${p} ^= ${p} >>> 16; ${p} ^= ${p} >>> 8; ${p} ^= ${p} >>> 4; ${p} &= 0xf;`);
            this.emit(`  ${vOut} = (0x6996 >>> ${p}) & 1;`);
            if (expr.op !== "^") this.emit(`  ${vOut} ^= 1;`);
            this.emit(`}`);
            return { v: vOut, x: xOut, w: 1, mask: 1 };
          }
        }
        return o;
      }

      case "binary": {
        const l = this.emitExpr(expr.left, scope, valArr, xzArr);
        const r = this.emitExpr(expr.right, scope, valArr, xzArr);
        const wMax = Math.max(l.w, r.w);
        const maskMax = widthMask(wMax);

        switch (expr.op) {
          case "+":
          case "-":
          case "*": {
            this.emit(`let ${vOut} = 0, ${xOut} = ${maskMax};`);
            this.emit(`if (((${l.x} & ${l.mask}) | (${r.x} & ${r.mask})) === 0) {`);
            this.emit(`  ${xOut} = 0;`);
            if (expr.op === "+") {
              this.emit(`  ${vOut} = (((${l.v} >>> 0) + (${r.v} >>> 0)) & ${maskMax}) >>> 0;`);
            } else if (expr.op === "-") {
              this.emit(`  ${vOut} = (((${l.v} >>> 0) - (${r.v} >>> 0)) & ${maskMax}) >>> 0;`);
            } else {
              this.emit(`  ${vOut} = (Math.imul(${l.v}, ${r.v}) & ${maskMax}) >>> 0;`);
            }
            this.emit(`}`);
            return { v: vOut, x: xOut, w: wMax, mask: maskMax };
          }

          case "/":
          case "%": {
            this.emit(`let ${vOut} = 0, ${xOut} = ${maskMax};`);
            this.emit(`if (((${l.x} & ${l.mask}) | (${r.x} & ${r.mask})) === 0 && (${r.v} >>> 0) !== 0) {`);
            this.emit(`  ${xOut} = 0;`);
            if (expr.op === "/") {
              this.emit(`  ${vOut} = (Math.trunc((${l.v} >>> 0) / (${r.v} >>> 0)) & ${maskMax}) >>> 0;`);
            } else {
              this.emit(`  ${vOut} = (((${l.v} >>> 0) % (${r.v} >>> 0)) & ${maskMax}) >>> 0;`);
            }
            this.emit(`}`);
            return { v: vOut, x: xOut, w: wMax, mask: maskMax };
          }

          case "&": {
            const isZero = this.fresh("z");
            this.emit(`const ${vOut} = ((${l.v} & ~${l.x}) & (${r.v} & ~${r.x}) & ${maskMax}) >>> 0;`);
            this.emit(`const ${isZero} = (((~${l.v} & ~${l.x}) | (~${r.v} & ~${r.x})) & ${maskMax}) >>> 0;`);
            this.emit(`const ${xOut} = ((~${isZero} & ~${vOut}) & ${maskMax}) >>> 0;`);
            return { v: vOut, x: xOut, w: wMax, mask: maskMax };
          }

          case "|": {
            const isZero = this.fresh("z");
            this.emit(`const ${vOut} = (((${l.v} & ~${l.x}) | (${r.v} & ~${r.x})) & ${maskMax}) >>> 0;`);
            this.emit(`const ${isZero} = (((~${l.v} & ~${l.x}) & (~${r.v} & ~${r.x})) & ${maskMax}) >>> 0;`);
            this.emit(`const ${xOut} = ((~${isZero} & ~${vOut}) & ${maskMax}) >>> 0;`);
            return { v: vOut, x: xOut, w: wMax, mask: maskMax };
          }

          case "^": {
            this.emit(`const ${xOut} = ((${l.x} | ${r.x}) & ${maskMax}) >>> 0;`);
            this.emit(`const ${vOut} = (((${l.v} ^ ${r.v}) & ~${xOut}) & ${maskMax}) >>> 0;`);
            return { v: vOut, x: xOut, w: wMax, mask: maskMax };
          }

          case "~^":
          case "^~": {
            this.emit(`const ${xOut} = ((${l.x} | ${r.x}) & ${maskMax}) >>> 0;`);
            this.emit(`const ${vOut} = ((~(${l.v} ^ ${r.v}) & ~${xOut}) & ${maskMax}) >>> 0;`);
            return { v: vOut, x: xOut, w: wMax, mask: maskMax };
          }

          case "&&":
          case "||": {
            const lb = this.fresh("lb");
            const rb = this.fresh("rb");
            // Encode single bit: 0 => 0, 1 => 1, 2 => X
            this.emit(
              `const ${lb} = ((${l.v} & ~${l.x}) & ${l.mask}) !== 0 ? 1 : ((${l.x} & ${l.mask}) !== 0 ? 2 : 0);`,
            );
            this.emit(
              `const ${rb} = ((${r.v} & ~${r.x}) & ${r.mask}) !== 0 ? 1 : ((${r.x} & ${r.mask}) !== 0 ? 2 : 0);`,
            );
            this.emit(`let ${vOut} = 0, ${xOut} = 0;`);
            if (expr.op === "&&") {
              this.emit(`if (${lb} === 0 || ${rb} === 0) { ${vOut} = 0; ${xOut} = 0; }`);
              this.emit(`else if (${lb} === 1 && ${rb} === 1) { ${vOut} = 1; ${xOut} = 0; }`);
              this.emit(`else { ${vOut} = 0; ${xOut} = 1; }`);
            } else {
              this.emit(`if (${lb} === 1 || ${rb} === 1) { ${vOut} = 1; ${xOut} = 0; }`);
              this.emit(`else if (${lb} === 0 && ${rb} === 0) { ${vOut} = 0; ${xOut} = 0; }`);
              this.emit(`else { ${vOut} = 0; ${xOut} = 1; }`);
            }
            return { v: vOut, x: xOut, w: 1, mask: 1 };
          }

          case "==":
          case "!=": {
            this.emit(`let ${vOut} = 0, ${xOut} = 0;`);
            this.emit(
              `if ((((${l.v} ^ ${r.v}) & ~(${l.x} | ${r.x})) & ${maskMax}) !== 0) { ${vOut} = ${expr.op === "==" ? 0 : 1}; }`,
            );
            this.emit(`else if (((${l.x} | ${r.x}) & ${maskMax}) !== 0) { ${xOut} = 1; }`);
            this.emit(`else { ${vOut} = ${expr.op === "==" ? 1 : 0}; }`);
            return { v: vOut, x: xOut, w: 1, mask: 1 };
          }

          case "===":
          case "!==": {
            const isEq = expr.op === "===";
            this.emit(
              `const ${vOut} = ((((${l.v} ^ ${r.v}) | (${l.x} ^ ${r.x})) & ${maskMax}) === 0) ? ${isEq ? 1 : 0} : ${isEq ? 0 : 1};`,
            );
            this.emit(`const ${xOut} = 0;`);
            return { v: vOut, x: xOut, w: 1, mask: 1 };
          }

          case "<":
          case "<=":
          case ">":
          case ">=": {
            this.emit(`let ${vOut} = 0, ${xOut} = 1;`);
            this.emit(`if (((${l.x} & ${l.mask}) | (${r.x} & ${r.mask})) === 0) {`);
            this.emit(`  ${xOut} = 0;`);
            this.emit(`  ${vOut} = ((${l.v} >>> 0) ${expr.op} (${r.v} >>> 0)) ? 1 : 0;`);
            this.emit(`}`);
            return { v: vOut, x: xOut, w: 1, mask: 1 };
          }

          case "<<":
          case "<<<": {
            const s = this.fresh("sh");
            this.emit(`let ${vOut} = 0, ${xOut} = ${l.mask};`);
            this.emit(`if ((${r.x} & ${r.mask}) === 0) {`);
            this.emit(`  const ${s} = ${r.v} >>> 0;`);
            this.emit(`  if (${s} >= ${l.w}) { ${vOut} = 0; ${xOut} = 0; }`);
            this.emit(
              `  else { ${vOut} = ((${l.v} << ${s}) & ${l.mask}) >>> 0; ${xOut} = ((${l.x} << ${s}) & ${l.mask}) >>> 0; }`,
            );
            this.emit(`}`);
            return { v: vOut, x: xOut, w: l.w, mask: l.mask };
          }

          case ">>":
          case ">>>": {
            const s = this.fresh("sh");
            this.emit(`let ${vOut} = 0, ${xOut} = ${l.mask};`);
            this.emit(`if ((${r.x} & ${r.mask}) === 0) {`);
            this.emit(`  const ${s} = ${r.v} >>> 0;`);
            this.emit(`  if (${s} >= ${l.w}) { ${vOut} = 0; ${xOut} = 0; }`);
            this.emit(
              `  else { ${vOut} = ((${l.v} >>> ${s}) & ${l.mask}) >>> 0; ${xOut} = ((${l.x} >>> ${s}) & ${l.mask}) >>> 0; }`,
            );
            this.emit(`}`);
            return { v: vOut, x: xOut, w: l.w, mask: l.mask };
          }
        }
        return l;
      }

      case "ternary": {
        const c = this.emitExpr(expr.condition, scope, valArr, xzArr);
        const wMax = Math.max(this.getExprWidth(expr.consequent, scope), this.getExprWidth(expr.alternate, scope));
        const maskMax = widthMask(wMax);
        this.emit(`let ${vOut} = 0, ${xOut} = 0;`);
        this.emit(`if (((${c.v} & ~${c.x}) & ${c.mask}) !== 0) {`);
        const t = this.emitExpr(expr.consequent, scope, valArr, xzArr);
        this.emit(`  ${vOut} = ${t.v}; ${xOut} = ${t.x};`);
        this.emit(`} else if ((${c.x} & ${c.mask}) === 0) {`);
        const f = this.emitExpr(expr.alternate, scope, valArr, xzArr);
        this.emit(`  ${vOut} = ${f.v}; ${xOut} = ${f.x};`);
        this.emit(`} else {`);
        const t2 = this.emitExpr(expr.consequent, scope, valArr, xzArr);
        const f2 = this.emitExpr(expr.alternate, scope, valArr, xzArr);
        const diff = this.fresh("df");
        this.emit(`  const ${diff} = ((${t2.v} ^ ${f2.v}) | (${t2.x} ^ ${f2.x})) & ${maskMax};`);
        this.emit(`  ${xOut} = ((${t2.x} | ${diff}) & ${maskMax}) >>> 0;`);
        this.emit(`  ${vOut} = ((${t2.v} & ~${diff}) & ${maskMax}) >>> 0;`);
        this.emit(`}`);
        return { v: vOut, x: xOut, w: wMax, mask: maskMax };
      }

      case "concat": {
        const parts = expr.elements.map((el) => this.emitExpr(el, scope, valArr, xzArr));
        let offset = 0;
        let totalW = 0;
        this.emit(`let ${vOut} = 0, ${xOut} = 0;`);
        for (let i = parts.length - 1; i >= 0; i--) {
          const p = parts[i]!;
          this.emit(`${vOut} = (${vOut} | ((${p.v} & ${p.mask}) << ${offset})) >>> 0;`);
          this.emit(`${xOut} = (${xOut} | ((${p.x} & ${p.mask}) << ${offset})) >>> 0;`);
          offset += p.w;
          totalW += p.w;
        }
        const mask = widthMask(totalW);
        return { v: vOut, x: xOut, w: Math.max(1, totalW), mask };
      }

      case "replicate": {
        const count = tryEvalConstInt(expr.count, scope) ?? 0;
        if (count === 0) {
          this.emit(`const ${vOut} = 0, ${xOut} = 0;`);
          return { v: vOut, x: xOut, w: 1, mask: 1 };
        }
        const parts = expr.elements.map((el) => this.emitExpr(el, scope, valArr, xzArr));
        let innerV = this.fresh("rv");
        let innerX = this.fresh("rx");
        let innerW = 0;
        this.emit(`let ${innerV} = 0, ${innerX} = 0;`);
        for (let i = parts.length - 1; i >= 0; i--) {
          const p = parts[i]!;
          this.emit(`${innerV} = (${innerV} | ((${p.v} & ${p.mask}) << ${innerW})) >>> 0;`);
          this.emit(`${innerX} = (${innerX} | ((${p.x} & ${p.mask}) << ${innerW})) >>> 0;`);
          innerW += p.w;
        }
        const totalW = count * innerW;
        const mask = widthMask(totalW);
        this.emit(`let ${vOut} = 0, ${xOut} = 0;`);
        for (let k = 0; k < count; k++) {
          this.emit(`${vOut} = (${vOut} | (${innerV} << ${k * innerW})) >>> 0;`);
          this.emit(`${xOut} = (${xOut} | (${innerX} << ${k * innerW})) >>> 0;`);
        }
        return { v: vOut, x: xOut, w: Math.max(1, totalW), mask };
      }

      case "member":
        return this.emitExpr(expr.target, scope, valArr, xzArr);

      case "call":
        this.emit(`const ${vOut} = 0, ${xOut} = 0;`);
        return { v: vOut, x: xOut, w: 1, mask: 1 };
    }
  }

  emitAssignLValue(
    lhs: VerilogExpr,
    rhsV: string,
    rhsX: string,
    scope: FlatScope,
    dstValArr: string,
    dstXzArr: string,
    exprValArr: string,
    exprXzArr: string,
    trackChangedVar?: string,
    alsoMirrorToArr?: { val: string; xz: string },
  ): void {
    switch (lhs.kind) {
      case "identifier": {
        const id = scope.signalByName.get(lhs.name);
        if (id === undefined) return;
        const sig = this.signals[id]!;
        const nv = this.fresh("nv");
        const nx = this.fresh("nx");
        this.emit(`const ${nv} = (${rhsV} & ${sig.mask}) >>> 0, ${nx} = (${rhsX} & ${sig.mask}) >>> 0;`);
        if (trackChangedVar) {
          this.emit(`if (${dstValArr}[${id}] !== ${nv} || ${dstXzArr}[${id}] !== ${nx}) ${trackChangedVar} = true;`);
        }
        this.emit(`${dstValArr}[${id}] = ${nv}; ${dstXzArr}[${id}] = ${nx};`);
        if (alsoMirrorToArr) {
          this.emit(`${alsoMirrorToArr.val}[${id}] = ${nv}; ${alsoMirrorToArr.xz}[${id}] = ${nx};`);
        }
        return;
      }

      case "index": {
        if (lhs.target.kind !== "identifier") return;
        const id = scope.signalByName.get(lhs.target.name);
        if (id === undefined) return;
        const sig = this.signals[id]!;
        const idx = this.emitExpr(lhs.index, scope, exprValArr, exprXzArr);
        const bp = this.fresh("bp");
        const bm = this.fresh("bm");
        const nv = this.fresh("nv");
        const nx = this.fresh("nx");
        this.emit(`if ((${idx.x} & ${idx.mask}) === 0) {`);
        this.emit(`  const ${bp} = (${idx.v} >>> 0) - (${sig.lsbOffset});`);
        this.emit(`  if (${bp} >= 0 && ${bp} < ${sig.width}) {`);
        this.emit(`    const ${bm} = (1 << ${bp}) >>> 0;`);
        this.emit(
          `    const ${nv} = (((${dstValArr}[${id}] & ~${bm}) | ((${rhsV} & 1) << ${bp})) & ${sig.mask}) >>> 0;`,
        );
        this.emit(
          `    const ${nx} = (((${dstXzArr}[${id}] & ~${bm}) | ((${rhsX} & 1) << ${bp})) & ${sig.mask}) >>> 0;`,
        );
        if (trackChangedVar) {
          this.emit(
            `    if (${dstValArr}[${id}] !== ${nv} || ${dstXzArr}[${id}] !== ${nx}) ${trackChangedVar} = true;`,
          );
        }
        this.emit(`    ${dstValArr}[${id}] = ${nv}; ${dstXzArr}[${id}] = ${nx};`);
        if (alsoMirrorToArr) {
          this.emit(`    ${alsoMirrorToArr.val}[${id}] = ${nv}; ${alsoMirrorToArr.xz}[${id}] = ${nx};`);
        }
        this.emit(`  }`);
        this.emit(`}`);
        return;
      }

      case "slice": {
        if (lhs.target.kind !== "identifier") return;
        const id = scope.signalByName.get(lhs.target.name);
        if (id === undefined) return;
        const sig = this.signals[id]!;
        const m = tryEvalConstInt(lhs.msb, scope) ?? 0;
        const l = tryEvalConstInt(lhs.lsb, scope) ?? 0;
        const hi = Math.max(m, l) - sig.lsbOffset;
        const lo = Math.min(m, l) - sig.lsbOffset;
        const clampedLo = Math.max(0, lo);
        const clampedHi = Math.min(sig.width - 1, hi);
        if (clampedLo > clampedHi) return;
        const sliceW = clampedHi - clampedLo + 1;
        const sliceShift = clampedLo - lo;
        const sliceFieldMask = (widthMask(sliceW) << clampedLo) >>> 0;
        const nv = this.fresh("nv");
        const nx = this.fresh("nx");
        this.emit(
          `const ${nv} = (((${dstValArr}[${id}] & ~${sliceFieldMask}) | (((${rhsV} >>> ${sliceShift}) << ${clampedLo}) & ${sliceFieldMask})) & ${sig.mask}) >>> 0;`,
        );
        this.emit(
          `const ${nx} = (((${dstXzArr}[${id}] & ~${sliceFieldMask}) | (((${rhsX} >>> ${sliceShift}) << ${clampedLo}) & ${sliceFieldMask})) & ${sig.mask}) >>> 0;`,
        );
        if (trackChangedVar) {
          this.emit(`if (${dstValArr}[${id}] !== ${nv} || ${dstXzArr}[${id}] !== ${nx}) ${trackChangedVar} = true;`);
        }
        this.emit(`${dstValArr}[${id}] = ${nv}; ${dstXzArr}[${id}] = ${nx};`);
        if (alsoMirrorToArr) {
          this.emit(`${alsoMirrorToArr.val}[${id}] = ${nv}; ${alsoMirrorToArr.xz}[${id}] = ${nx};`);
        }
        return;
      }

      case "concat": {
        let bitOffset = 0;
        for (let i = lhs.elements.length - 1; i >= 0; i--) {
          const el = lhs.elements[i]!;
          const elW = this.getLValueWidth(el, scope);
          const sv = this.fresh("sv");
          const sx = this.fresh("sx");
          const elMask = widthMask(elW);
          this.emit(`const ${sv} = ((${rhsV} >>> ${bitOffset}) & ${elMask}) >>> 0;`);
          this.emit(`const ${sx} = ((${rhsX} >>> ${bitOffset}) & ${elMask}) >>> 0;`);
          this.emitAssignLValue(
            el,
            sv,
            sx,
            scope,
            dstValArr,
            dstXzArr,
            exprValArr,
            exprXzArr,
            trackChangedVar,
            alsoMirrorToArr,
          );
          bitOffset += elW;
        }
        return;
      }
    }
  }

  emitStmt(
    stmt: VerilogStmt,
    scope: FlatScope,
    readValArr: string,
    readXzArr: string,
    nbaValArr: string,
    nbaXzArr: string,
    trackChangedVar?: string,
    isSequentialBlock: boolean = false,
  ): void {
    switch (stmt.kind) {
      case "empty":
        return;
      case "block":
        for (const s of stmt.statements) {
          this.emitStmt(s, scope, readValArr, readXzArr, nbaValArr, nbaXzArr, trackChangedVar, isSequentialBlock);
        }
        return;
      case "blocking_assign": {
        const rhs = this.emitExpr(stmt.rhs, scope, readValArr, readXzArr);
        this.emitAssignLValue(
          stmt.lhs,
          rhs.v,
          rhs.x,
          scope,
          readValArr,
          readXzArr,
          readValArr,
          readXzArr,
          trackChangedVar,
          isSequentialBlock ? { val: nbaValArr, xz: nbaXzArr } : undefined,
        );
        return;
      }
      case "nonblocking_assign": {
        const rhs = this.emitExpr(stmt.rhs, scope, readValArr, readXzArr);
        this.emitAssignLValue(
          stmt.lhs,
          rhs.v,
          rhs.x,
          scope,
          nbaValArr,
          nbaXzArr,
          readValArr,
          readXzArr,
          trackChangedVar,
        );
        return;
      }
      case "if": {
        const cond = this.emitExpr(stmt.condition, scope, readValArr, readXzArr);
        this.emit(`if (((${cond.v} & ~${cond.x}) & ${cond.mask}) !== 0) {`);
        this.emitStmt(
          stmt.consequent,
          scope,
          readValArr,
          readXzArr,
          nbaValArr,
          nbaXzArr,
          trackChangedVar,
          isSequentialBlock,
        );
        if (stmt.alternate) {
          this.emit(`} else {`);
          this.emitStmt(
            stmt.alternate,
            scope,
            readValArr,
            readXzArr,
            nbaValArr,
            nbaXzArr,
            trackChangedVar,
            isSequentialBlock,
          );
        }
        this.emit(`}`);
        return;
      }
      case "case": {
        const sel = this.emitExpr(stmt.expression, scope, readValArr, readXzArr);
        const caseEq = stmt.variant === "case";
        const matched = this.fresh("matched");
        this.emit(`let ${matched} = false;`);
        let defaultItem: (typeof stmt.items)[number] | undefined;
        for (const ci of stmt.items) {
          if (ci.isDefault) {
            defaultItem = ci;
            continue;
          }
          const condParts: string[] = [];
          for (const pat of ci.patterns) {
            const pv = this.emitExpr(pat, scope, readValArr, readXzArr);
            const wMax = Math.max(sel.w, pv.w);
            const maskMax = widthMask(wMax);
            if (caseEq) {
              condParts.push(`((((${sel.v} ^ ${pv.v}) | (${sel.x} ^ ${pv.x})) & ${maskMax}) === 0)`);
            } else {
              // Matches VerilogSimulator: vecEqual(sel, pVal, false).bitAt(0) === "1"
              condParts.push(
                `((((${sel.x} | ${pv.x}) & ${maskMax}) === 0) && (((${sel.v} ^ ${pv.v}) & ${maskMax}) === 0))`,
              );
            }
          }
          if (condParts.length > 0) {
            this.emit(`if (!${matched} && (${condParts.join(" || ")})) {`);
            this.emit(`  ${matched} = true;`);
            this.emitStmt(
              ci.statement,
              scope,
              readValArr,
              readXzArr,
              nbaValArr,
              nbaXzArr,
              trackChangedVar,
              isSequentialBlock,
            );
            this.emit(`}`);
          }
        }
        if (defaultItem) {
          this.emit(`if (!${matched}) {`);
          this.emitStmt(
            defaultItem.statement,
            scope,
            readValArr,
            readXzArr,
            nbaValArr,
            nbaXzArr,
            trackChangedVar,
            isSequentialBlock,
          );
          this.emit(`}`);
        }
        return;
      }
    }
  }

  emitGatePrimitive(gateType: VerilogGateType, inputs: Array<{ v: string; x: string }>): { v: string; x: string } {
    const vOut = this.fresh("gv");
    const xOut = this.fresh("gx");
    if (inputs.length === 0) {
      this.emit(`const ${vOut} = 0, ${xOut} = 1;`);
      return { v: vOut, x: xOut };
    }

    const emitBitNot = (iv: string, ix: string): { v: string; x: string } => {
      const nv = this.fresh("gnv");
      const nx = this.fresh("gnx");
      this.emit(`const ${nv} = (~${iv} & ~${ix}) & 1, ${nx} = ${ix} & 1;`);
      return { v: nv, x: nx };
    };

    const emitBitBuf = (iv: string, ix: string): { v: string; x: string } => {
      const bv = this.fresh("gbv");
      const bx = this.fresh("gbx");
      this.emit(`const ${bv} = (${iv} & ~${ix}) & 1, ${bx} = ${ix} & 1;`);
      return { v: bv, x: bx };
    };

    if (gateType === "buf") return emitBitBuf(inputs[0]!.v, inputs[0]!.x);
    if (gateType === "not") return emitBitNot(inputs[0]!.v, inputs[0]!.x);

    if (gateType === "bufif0" || gateType === "bufif1" || gateType === "notif0" || gateType === "notif1") {
      const d = inputs[0]!;
      const c = inputs[1] ?? { v: "0", x: "1" };
      const activeCtrl = gateType === "bufif1" || gateType === "notif1" ? 1 : 0;
      const disableCtrl = activeCtrl === 1 ? 0 : 1;
      const invert = gateType === "notif0" || gateType === "notif1";
      this.emit(`let ${vOut} = 0, ${xOut} = 1;`);
      this.emit(`if ((${c.x} & 1) === 0) {`);
      this.emit(`  if ((${c.v} & 1) === ${disableCtrl}) { ${vOut} = 1; ${xOut} = 1; }`);
      this.emit(`  else if ((${c.v} & 1) === ${activeCtrl}) {`);
      if (invert) {
        this.emit(`    ${vOut} = (~${d.v} & ~${d.x}) & 1; ${xOut} = ${d.x} & 1;`);
      } else {
        this.emit(`    ${vOut} = (${d.v} & ~${d.x}) & 1; ${xOut} = ${d.x} & 1;`);
      }
      this.emit(`  }`);
      this.emit(`}`);
      return { v: vOut, x: xOut };
    }

    // Multi-input and / nand / or / nor / xor / xnor
    const isAnd = gateType === "and" || gateType === "nand";
    const isOr = gateType === "or" || gateType === "nor";
    const isInvert = gateType === "nand" || gateType === "nor" || gateType === "xnor";

    let accV = this.fresh("av");
    let accX = this.fresh("ax");
    if (isAnd) {
      this.emit(`let ${accV} = 1, ${accX} = 0;`);
    } else {
      this.emit(`let ${accV} = 0, ${accX} = 0;`);
    }

    for (const inp of inputs) {
      const iv = `(${inp.v} & 1)`;
      const ix = `(${inp.x} & 1)`;
      if (isAnd) {
        const z = this.fresh("z");
        const nv = this.fresh("nv");
        this.emit(`const ${nv} = (${accV} & ~${accX}) & (${iv} & ~${ix});`);
        this.emit(`const ${z} = (~${accV} & ~${accX}) | (~${iv} & ~${ix});`);
        this.emit(`${accV} = ${nv}; ${accX} = (~${z} & ~${nv}) & 1;`);
      } else if (isOr) {
        const z = this.fresh("z");
        const nv = this.fresh("nv");
        this.emit(`const ${nv} = (${accV} & ~${accX}) | (${iv} & ~${ix});`);
        this.emit(`const ${z} = (~${accV} & ~${accX}) & (~${iv} & ~${ix});`);
        this.emit(`${accV} = ${nv}; ${accX} = (~${z} & ~${nv}) & 1;`);
      } else {
        // xor / xnor
        this.emit(`${accX} = (${accX} | ${ix}) & 1;`);
        this.emit(`${accV} = ((${accV} ^ ${iv}) & ~${accX}) & 1;`);
      }
    }

    if (isInvert) {
      return emitBitNot(accV, accX);
    }
    return { v: accV, x: accX };
  }

  emitCombNode(node: CombNodeIR, trackChangedVar?: string): void {
    switch (node.kind) {
      case "assign": {
        const rhs = this.emitExpr(node.rhs, node.scope, "val", "xz");
        this.emitAssignLValue(node.lhs, rhs.v, rhs.x, node.scope, "val", "xz", "val", "xz", trackChangedVar);
        return;
      }
      case "gate": {
        const outExpr = node.item.ports[0];
        if (!outExpr) return;
        const inVals = node.item.ports.slice(1).map((p) => this.emitExpr(p, node.scope, "val", "xz"));
        const res = this.emitGatePrimitive(node.item.gateType, inVals);
        this.emitAssignLValue(outExpr, res.v, res.x, node.scope, "val", "xz", "val", "xz", trackChangedVar);
        return;
      }
      case "always_comb": {
        this.emitStmt(node.item.body, node.scope, "val", "xz", "val", "xz", trackChangedVar, false);
        return;
      }
      case "port_in": {
        const rhs = this.emitExpr(node.parentExpr, node.parentScope, "val", "xz");
        const sig = this.signals[node.childSigId]!;
        const nv = this.fresh("pv");
        const nx = this.fresh("px");
        this.emit(`const ${nv} = (${rhs.v} & ${sig.mask}) >>> 0, ${nx} = (${rhs.x} & ${sig.mask}) >>> 0;`);
        if (trackChangedVar) {
          this.emit(`if (val[${sig.id}] !== ${nv} || xz[${sig.id}] !== ${nx}) ${trackChangedVar} = true;`);
        }
        this.emit(`val[${sig.id}] = ${nv}; xz[${sig.id}] = ${nx};`);
        return;
      }
      case "port_out": {
        const sig = this.signals[node.childSigId]!;
        const cv = this.fresh("cv");
        const cx = this.fresh("cx");
        this.emit(`const ${cv} = val[${sig.id}] >>> 0, ${cx} = xz[${sig.id}] >>> 0;`);
        this.emitAssignLValue(node.parentLhs, cv, cx, node.parentScope, "val", "xz", "val", "xz", trackChangedVar);
        return;
      }
    }
  }
}

function compileJitFunctions(ir: FlattenedDesignIR): {
  evalComb: CompiledEvalCombFn;
  evalSeq: CompiledEvalSeqFn;
  runInitial: CompiledRunInitialFn;
} {
  // 1. runInitial(val, xz)
  const initCg = new JsCodegenContext(ir.signals);
  for (const init of ir.initNodes) {
    initCg.emitStmt(init.stmt, init.scope, "val", "xz", "val", "xz", undefined, false);
  }
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const runInitial = new Function("val", "xz", initCg.lines.join("\n")) as CompiledRunInitialFn;

  // 2. evalComb(val, xz)
  const combCg = new JsCodegenContext(ir.signals);
  combCg.emit(`let iters = 0;`);
  for (const level of ir.combLevels) {
    for (const nodeIdx of level) {
      combCg.emitCombNode(ir.combNodes[nodeIdx]!, undefined);
    }
  }
  if (ir.combCyclicNodes.length > 0 || ir.hasCombCycle) {
    const nodesToIterate = ir.combCyclicNodes.length > 0 ? ir.combCyclicNodes : ir.combNodes.map((_, idx) => idx);
    combCg.emit(`for (let delta = 0; delta < ${ir.maxDeltaCycles}; delta++) {`);
    combCg.emit(`  iters = delta + 1;`);
    combCg.emit(`  let changed = false;`);
    for (const nodeIdx of nodesToIterate) {
      combCg.emitCombNode(ir.combNodes[nodeIdx]!, "changed");
    }
    combCg.emit(`  if (!changed) break;`);
    combCg.emit(`}`);
  } else {
    combCg.emit(`iters = 1;`);
  }
  combCg.emit(`return iters;`);
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const evalComb = new Function("val", "xz", combCg.lines.join("\n")) as CompiledEvalCombFn;

  // 3. evalSeq(val, xz, prevVal, prevXz, nextVal, nextXz)
  const seqCg = new JsCodegenContext(ir.signals);
  seqCg.emit(`nextVal.set(val);`);
  seqCg.emit(`nextXz.set(xz);`);
  for (const seq of ir.seqNodes) {
    const edgeConds: string[] = [];
    for (const sens of seq.item.sensitivity) {
      if (sens.kind !== "posedge" && sens.kind !== "negedge") continue;
      const sigId = seq.scope.signalByName.get(sens.signal);
      if (sigId === undefined) continue;
      if (sens.kind === "posedge") {
        // prev === '0' (xz=0, val=0) && curr === '1' (xz=0, val=1)
        edgeConds.push(
          `(((prevXz[${sigId}] & 1) === 0 && (prevVal[${sigId}] & 1) === 0) && ((xz[${sigId}] & 1) === 0 && (val[${sigId}] & 1) === 1))`,
        );
      } else {
        // prev === '1' (xz=0, val=1) && curr === '0' (xz=0, val=0)
        edgeConds.push(
          `(((prevXz[${sigId}] & 1) === 0 && (prevVal[${sigId}] & 1) === 1) && ((xz[${sigId}] & 1) === 0 && (val[${sigId}] & 1) === 0))`,
        );
      }
    }
    if (edgeConds.length > 0) {
      seqCg.emit(`if (${edgeConds.join(" || ")}) {`);
      seqCg.emitStmt(seq.item.body, seq.scope, "val", "xz", "nextVal", "nextXz", undefined, true);
      seqCg.emit(`}`);
    }
  }
  seqCg.emit(`val.set(nextVal);`);
  seqCg.emit(`xz.set(nextXz);`);
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const evalSeq = new Function(
    "val",
    "xz",
    "prevVal",
    "prevXz",
    "nextVal",
    "nextXz",
    seqCg.lines.join("\n"),
  ) as CompiledEvalSeqFn;

  return { evalComb, evalSeq, runInitial };
}

/**
 * Compiles a `VerilogDesign` into a levelized-IR `CompiledVerilogKernel` backed by
 * `Uint32Array` dual-bit buffers and JIT-compiled JS evaluation functions.
 */
export function compileVerilogDesign(
  design: VerilogDesign,
  options?: CompiledSimulationOptions,
): CompiledVerilogKernel {
  const maxDeltaCycles = options?.maxDeltaCycles ?? 64;
  const flattened = options?.preferFallback ? "Fallback forced by options" : flattenDesign(design, options);

  if (typeof flattened === "string") {
    const topName = options?.topModule ?? design.modules[design.modules.length - 1]?.name ?? "top";
    const empty = new Uint32Array(0);
    return {
      topModuleName: topName,
      isFallback: true,
      fallbackReason: flattened,
      signalCount: 0,
      signals: [],
      signalIndexByName: new Map(),
      val: empty,
      xz: empty,
      prevVal: empty,
      prevXz: empty,
      nextVal: empty,
      nextXz: empty,
      combLevels: [],
      hasCombCycle: false,
      maxDeltaCycles,
      evalComb: () => 0,
      evalSeq: () => {},
      runInitial: () => {},
      resetBuffers: () => {},
    };
  }

  const n = flattened.signals.length;
  const val = new Uint32Array(n);
  const xz = new Uint32Array(n);
  const prevVal = new Uint32Array(n);
  const prevXz = new Uint32Array(n);
  const nextVal = new Uint32Array(n);
  const nextXz = new Uint32Array(n);

  const { evalComb, evalSeq, runInitial } = compileJitFunctions(flattened);

  const resetBuffers = (): void => {
    for (let i = 0; i < n; i++) {
      const s = flattened.signals[i]!;
      val[i] = s.initVal;
      xz[i] = s.initXz;
    }
    prevVal.set(val);
    prevXz.set(xz);
    nextVal.set(val);
    nextXz.set(xz);
    runInitial(val, xz);
    evalComb(val, xz);
    prevVal.set(val);
    prevXz.set(xz);
  };

  resetBuffers();

  return {
    topModuleName: flattened.topModuleName,
    isFallback: false,
    signalCount: n,
    signals: flattened.signals,
    signalIndexByName: flattened.signalIndexByName,
    val,
    xz,
    prevVal,
    prevXz,
    nextVal,
    nextXz,
    combLevels: flattened.combLevels,
    hasCombCycle: flattened.hasCombCycle,
    maxDeltaCycles,
    evalComb,
    evalSeq,
    runInitial,
    resetBuffers,
  };
}

/**
 * High-performance Levelized-IR JIT Verilog Simulator with 1:1 `VerilogSimulator` parity.
 */
export class CompiledVerilogSimulator {
  readonly kernel: CompiledVerilogKernel;
  private readonly design: VerilogDesign;
  private readonly options: CompiledSimulationOptions | undefined;
  private fallbackSim: VerilogSimulator | undefined;
  private currentTime = 0;
  private stepCount = 0;
  private readonly trace: SimulationSnapshot[] = [];

  constructor(design: VerilogDesign, options?: CompiledSimulationOptions) {
    this.design = design;
    this.options = options;
    this.kernel = compileVerilogDesign(design, options);
    if (this.kernel.isFallback) {
      this.fallbackSim = new VerilogSimulator(design, options);
    }
  }

  get isFallback(): boolean {
    return this.fallbackSim !== undefined;
  }

  reset(): void {
    this.currentTime = 0;
    this.stepCount = 0;
    this.trace.length = 0;
    if (this.fallbackSim) {
      this.fallbackSim = new VerilogSimulator(this.design, this.options);
    } else {
      this.kernel.resetBuffers();
    }
  }

  setInput(name: string, value: StimulusValue): void {
    if (this.fallbackSim) {
      this.fallbackSim.setInput(name, value);
      return;
    }
    const id = this.kernel.signalIndexByName.get(name);
    if (id === undefined) return;
    const sig = this.kernel.signals[id]!;
    const vec =
      value instanceof LogicVector
        ? value.resize(sig.width)
        : typeof value === "number"
          ? LogicVector.fromInt(value, sig.width)
          : LogicVector.fromBitString(value, sig.width);
    const dual = logicVectorToDualBits(vec, sig.width);
    this.kernel.val[id] = dual.val & sig.mask;
    this.kernel.xz[id] = dual.xz & sig.mask;
  }

  getSignal(name: string): LogicVector {
    if (this.fallbackSim) {
      return this.fallbackSim.getSignal(name);
    }
    const id = this.kernel.signalIndexByName.get(name);
    if (id === undefined) return LogicVector.filled(1, "X");
    const sig = this.kernel.signals[id]!;
    return dualBitsToLogicVector(this.kernel.val[id]!, this.kernel.xz[id]!, sig.width);
  }

  getSignalNumber(name: string): number | undefined {
    if (this.fallbackSim) {
      return this.fallbackSim.getInt(name);
    }
    const id = this.kernel.signalIndexByName.get(name);
    if (id === undefined) return undefined;
    const sig = this.kernel.signals[id]!;
    if ((this.kernel.xz[id]! & sig.mask) !== 0) return undefined;
    return (this.kernel.val[id]! & sig.mask) >>> 0;
  }

  getInt(name: string): number | undefined {
    return this.getSignalNumber(name);
  }

  getSignalNames(): string[] {
    return this.kernel.signals.filter((s) => s.topLevel).map((s) => s.name);
  }

  step(
    inputsOrStimulus: Record<string, StimulusValue> | SimulationStepStimulus = {},
    time?: number,
  ): SimulationSnapshot {
    let inputs: Record<string, StimulusValue>;
    let resolvedTime = time;

    if (
      !this.kernel.signalIndexByName.has("inputs") &&
      "inputs" in inputsOrStimulus &&
      typeof inputsOrStimulus.inputs === "object" &&
      inputsOrStimulus.inputs !== null &&
      !(inputsOrStimulus.inputs instanceof LogicVector)
    ) {
      const stim = inputsOrStimulus as SimulationStepStimulus;
      inputs = stim.inputs;
      if (resolvedTime === undefined) resolvedTime = stim.time;
    } else {
      inputs = inputsOrStimulus as Record<string, StimulusValue>;
    }

    if (this.fallbackSim) {
      const snap = this.fallbackSim.step(inputs, resolvedTime);
      this.currentTime = snap.time;
      this.stepCount = snap.step;
      this.trace.push(snap);
      return snap;
    }

    const { val, xz, prevVal, prevXz, nextVal, nextXz, signals } = this.kernel;
    prevVal.set(val);
    prevXz.set(xz);

    for (const [name, stimVal] of Object.entries(inputs)) {
      this.setInput(name, stimVal);
    }

    this.currentTime = resolvedTime ?? this.currentTime + 1;
    this.stepCount += 1;

    this.kernel.evalSeq(val, xz, prevVal, prevXz, nextVal, nextXz);
    this.kernel.evalComb(val, xz);

    const signalsOut: Record<string, string> = {};
    const valuesOut: Record<string, number | undefined> = {};
    for (let i = 0; i < signals.length; i++) {
      const s = signals[i]!;
      if (!s.topLevel) continue;
      const v = val[i]!;
      const x = xz[i]!;
      signalsOut[s.name] = dualBitsToBitString(v, x, s.width);
      valuesOut[s.name] = (x & s.mask) !== 0 ? undefined : (v & s.mask) >>> 0;
    }

    const snap: SimulationSnapshot = {
      step: this.stepCount,
      time: this.currentTime,
      signals: signalsOut,
      values: valuesOut,
    };
    this.trace.push(snap);
    return snap;
  }

  run(steps: SimulationStepStimulus[]): SimulationSnapshot[] {
    const out: SimulationSnapshot[] = [];
    for (const s of steps) {
      out.push(this.step(s.inputs, s.time));
    }
    return out;
  }

  getTrace(): readonly SimulationSnapshot[] {
    return this.trace;
  }
}

// ── 32-Lane Bit-Parallel 2-State Simulator ─────────────────────────────────

class Batch32Codegen {
  private tempCounter = 0;
  readonly lines: string[] = [];
  private readonly signals: CompiledSignalDescriptor[];
  private readonly bitOffsets: number[];

  constructor(signals: CompiledSignalDescriptor[], bitOffsets: number[]) {
    this.signals = signals;
    this.bitOffsets = bitOffsets;
  }

  fresh(prefix: string): string {
    this.tempCounter += 1;
    return `${prefix}${this.tempCounter}`;
  }

  emit(line: string): void {
    this.lines.push(line);
  }

  private allocSlice(w: number, initExprs?: string[]): string[] {
    const vars: string[] = [];
    for (let b = 0; b < w; b++) {
      const name = this.fresh("b");
      vars.push(name);
      this.emit(`let ${name} = ${initExprs?.[b] ?? "0"};`);
    }
    return vars;
  }

  private resizeSlice(src: string[], targetW: number): string[] {
    const out: string[] = [];
    for (let b = 0; b < targetW; b++) {
      out.push(b < src.length ? src[b]! : "0");
    }
    return out;
  }

  getExprWidth(expr: VerilogExpr, scope: FlatScope): number {
    switch (expr.kind) {
      case "number":
        return LogicVector.fromSizedLiteral(expr.base ?? "d", expr.digits, expr.width).width;
      case "identifier": {
        const p = scope.paramByName.get(expr.name);
        if (p) return p.width;
        const id = scope.signalByName.get(expr.name);
        return id !== undefined ? this.signals[id]!.width : 1;
      }
      case "index":
        return 1;
      case "slice": {
        const m = tryEvalConstInt(expr.msb, scope) ?? 0;
        const l = tryEvalConstInt(expr.lsb, scope) ?? 0;
        return Math.abs(m - l) + 1;
      }
      case "unary":
        return expr.op === "+" || expr.op === "-" || expr.op === "~" ? this.getExprWidth(expr.operand, scope) : 1;
      case "binary":
        switch (expr.op) {
          case "&&":
          case "||":
          case "==":
          case "!=":
          case "===":
          case "!==":
          case "<":
          case "<=":
          case ">":
          case ">=":
            return 1;
          case "<<":
          case "<<<":
          case ">>":
          case ">>>":
            return this.getExprWidth(expr.left, scope);
          default:
            return Math.max(this.getExprWidth(expr.left, scope), this.getExprWidth(expr.right, scope));
        }
      case "ternary":
        return Math.max(this.getExprWidth(expr.consequent, scope), this.getExprWidth(expr.alternate, scope));
      case "concat":
        return expr.elements.reduce((acc, el) => acc + this.getExprWidth(el, scope), 0);
      case "replicate": {
        const count = tryEvalConstInt(expr.count, scope) ?? 0;
        if (count === 0) return 1;
        return count * expr.elements.reduce((acc, el) => acc + this.getExprWidth(el, scope), 0);
      }
      case "member":
        return this.getExprWidth(expr.target, scope);
      case "call":
        return 1;
    }
  }

  getLValueWidth(lhs: VerilogExpr, scope: FlatScope): number {
    switch (lhs.kind) {
      case "identifier": {
        const id = scope.signalByName.get(lhs.name);
        return id !== undefined ? this.signals[id]!.width : 1;
      }
      case "index":
        return 1;
      case "slice": {
        const m = tryEvalConstInt(lhs.msb, scope) ?? 0;
        const l = tryEvalConstInt(lhs.lsb, scope) ?? 0;
        return Math.abs(m - l) + 1;
      }
      case "concat":
        return lhs.elements.reduce((acc, el) => acc + this.getLValueWidth(el, scope), 0);
      default:
        return 1;
    }
  }

  emitTruthyMask(slice: string[]): string {
    const m = this.fresh("tm");
    if (slice.length === 1) {
      this.emit(`const ${m} = (${slice[0]!} >>> 0);`);
      return m;
    }
    this.emit(`const ${m} = (${slice.join(" | ")}) >>> 0;`);
    return m;
  }

  private emitEqMask(a: string[], b: string[]): string {
    const w = Math.max(a.length, b.length);
    const la = this.resizeSlice(a, w);
    const lb = this.resizeSlice(b, w);
    const diff = this.fresh("df");
    const terms: string[] = [];
    for (let i = 0; i < w; i++) {
      terms.push(`(${la[i]!} ^ ${lb[i]!})`);
    }
    this.emit(`const ${diff} = (${terms.join(" | ")}) >>> 0;`);
    const eq = this.fresh("eq");
    this.emit(`const ${eq} = (~${diff}) >>> 0;`);
    return eq;
  }

  private emitAddSlices(a: string[], b: string[], w: number, subtract: boolean): { bits: string[]; carryOut: string } {
    const la = this.resizeSlice(a, w);
    const lb = this.resizeSlice(b, w);
    const out: string[] = [];
    const carry = this.fresh("c");
    this.emit(`let ${carry} = ${subtract ? "0xffffffff" : "0"};`);
    for (let i = 0; i < w; i++) {
      const av = la[i]!;
      const bv = subtract ? `(~${lb[i]!})` : lb[i]!;
      const sum = this.fresh("s");
      const xb = this.fresh("xb");
      this.emit(`const ${xb} = (${av} ^ ${bv}) >>> 0;`);
      this.emit(`const ${sum} = (${xb} ^ ${carry}) >>> 0;`);
      this.emit(`${carry} = ((${av} & ${bv}) | (${carry} & ${xb})) >>> 0;`);
      out.push(sum);
    }
    return { bits: out, carryOut: carry };
  }

  emitExpr(expr: VerilogExpr, scope: FlatScope, bufName: string): string[] {
    switch (expr.kind) {
      case "number": {
        const vec = LogicVector.fromSizedLiteral(expr.base ?? "d", expr.digits, expr.width);
        const out: string[] = [];
        for (let b = 0; b < vec.width; b++) {
          const isOne = vec.bitAt(b) === "1";
          const name = this.fresh("k");
          this.emit(`const ${name} = ${isOne ? "0xffffffff" : "0"};`);
          out.push(name);
        }
        return out;
      }

      case "identifier": {
        const p = scope.paramByName.get(expr.name);
        if (p) {
          const out: string[] = [];
          for (let b = 0; b < p.width; b++) {
            const isOne = ((p.val >>> b) & 1) === 1;
            const name = this.fresh("pk");
            this.emit(`const ${name} = ${isOne ? "0xffffffff" : "0"};`);
            out.push(name);
          }
          return out;
        }
        const id = scope.signalByName.get(expr.name);
        if (id === undefined) {
          const name = this.fresh("u");
          this.emit(`const ${name} = 0;`);
          return [name];
        }
        const sig = this.signals[id]!;
        const off = this.bitOffsets[id]!;
        const out: string[] = [];
        for (let b = 0; b < sig.width; b++) {
          const name = this.fresh("r");
          this.emit(`const ${name} = ${bufName}[${off + b}] >>> 0;`);
          out.push(name);
        }
        return out;
      }

      case "index": {
        const t = this.emitExpr(expr.target, scope, bufName);
        let baseLsb = 0;
        if (expr.target.kind === "identifier") {
          const id = scope.signalByName.get(expr.target.name);
          if (id !== undefined) baseLsb = this.signals[id]!.lsbOffset;
        }
        const constIdx = tryEvalConstInt(expr.index, scope);
        if (constIdx !== null) {
          const bp = constIdx - baseLsb;
          const name = this.fresh("idx");
          if (bp >= 0 && bp < t.length) {
            this.emit(`const ${name} = ${t[bp]!} >>> 0;`);
          } else {
            this.emit(`const ${name} = 0;`);
          }
          return [name];
        }
        const idxSlice = this.emitExpr(expr.index, scope, bufName);
        const out = this.fresh("didx");
        this.emit(`let ${out} = 0;`);
        for (let b = 0; b < t.length; b++) {
          const idxNum = b + baseLsb;
          const constPat = this.allocSlice(idxSlice.length);
          for (let k = 0; k < idxSlice.length; k++) {
            this.emit(`${constPat[k]!} = ${((idxNum >>> k) & 1) === 1 ? "0xffffffff" : "0"};`);
          }
          const eq = this.emitEqMask(idxSlice, constPat);
          this.emit(`${out} = (${out} | (${t[b]!} & ${eq})) >>> 0;`);
        }
        return [out];
      }

      case "slice": {
        const t = this.emitExpr(expr.target, scope, bufName);
        const m = tryEvalConstInt(expr.msb, scope) ?? 0;
        const l = tryEvalConstInt(expr.lsb, scope) ?? 0;
        let baseLsb = 0;
        if (expr.target.kind === "identifier") {
          const id = scope.signalByName.get(expr.target.name);
          if (id !== undefined) baseLsb = this.signals[id]!.lsbOffset;
        }
        const hi = Math.max(m, l) - baseLsb;
        const lo = Math.min(m, l) - baseLsb;
        const out: string[] = [];
        for (let i = lo; i <= hi; i++) {
          if (i >= 0 && i < t.length) {
            out.push(t[i]!);
          } else {
            const z = this.fresh("z");
            this.emit(`const ${z} = 0;`);
            out.push(z);
          }
        }
        return out.length > 0 ? out : this.allocSlice(1);
      }

      case "unary": {
        const o = this.emitExpr(expr.operand, scope, bufName);
        switch (expr.op) {
          case "+":
            return o;
          case "-":
            return this.emitAddSlices(this.allocSlice(o.length), o, o.length, true).bits;
          case "~":
            return o.map((b) => {
              const nv = this.fresh("n");
              this.emit(`const ${nv} = (~${b}) >>> 0;`);
              return nv;
            });
          case "!": {
            const tm = this.emitTruthyMask(o);
            const nv = this.fresh("ln");
            this.emit(`const ${nv} = (~${tm}) >>> 0;`);
            return [nv];
          }
          case "&":
          case "~&": {
            const rv = this.fresh("ra");
            this.emit(`const ${rv} = (${expr.op === "&" ? "" : "~"}(${o.join(" & ")})) >>> 0;`);
            return [rv];
          }
          case "|":
          case "~|": {
            const rv = this.fresh("ro");
            this.emit(`const ${rv} = (${expr.op === "|" ? "" : "~"}(${o.join(" | ")})) >>> 0;`);
            return [rv];
          }
          case "^":
          case "~^":
          case "^~": {
            const rv = this.fresh("rx");
            this.emit(`const ${rv} = (${expr.op === "^" ? "" : "~"}(${o.join(" ^ ")})) >>> 0;`);
            return [rv];
          }
        }
        return o;
      }

      case "binary": {
        const l = this.emitExpr(expr.left, scope, bufName);
        const r = this.emitExpr(expr.right, scope, bufName);
        const wMax = Math.max(l.length, r.length);
        switch (expr.op) {
          case "+":
            return this.emitAddSlices(l, r, wMax, false).bits;
          case "-":
            return this.emitAddSlices(l, r, wMax, true).bits;
          case "*": {
            const la = this.resizeSlice(l, wMax);
            const rb = this.resizeSlice(r, wMax);
            let acc = this.allocSlice(wMax);
            for (let j = 0; j < wMax; j++) {
              const partial: string[] = [];
              for (let k = 0; k < wMax; k++) {
                if (k < j) {
                  partial.push("0");
                } else {
                  const pBit = this.fresh("mp");
                  this.emit(`const ${pBit} = (${la[k - j]!} & ${rb[j]!}) >>> 0;`);
                  partial.push(pBit);
                }
              }
              acc = this.emitAddSlices(acc, partial, wMax, false).bits;
            }
            return acc;
          }
          case "&":
          case "|":
          case "^":
          case "~^":
          case "^~": {
            const la = this.resizeSlice(l, wMax);
            const rb = this.resizeSlice(r, wMax);
            const out: string[] = [];
            for (let b = 0; b < wMax; b++) {
              const v = this.fresh("bw");
              if (expr.op === "&") this.emit(`const ${v} = (${la[b]!} & ${rb[b]!}) >>> 0;`);
              else if (expr.op === "|") this.emit(`const ${v} = (${la[b]!} | ${rb[b]!}) >>> 0;`);
              else if (expr.op === "^") this.emit(`const ${v} = (${la[b]!} ^ ${rb[b]!}) >>> 0;`);
              else this.emit(`const ${v} = (~(${la[b]!} ^ ${rb[b]!})) >>> 0;`);
              out.push(v);
            }
            return out;
          }
          case "&&":
          case "||": {
            const lt = this.emitTruthyMask(l);
            const rt = this.emitTruthyMask(r);
            const v = this.fresh("lg");
            this.emit(`const ${v} = (${lt} ${expr.op === "&&" ? "&" : "|"} ${rt}) >>> 0;`);
            return [v];
          }
          case "==":
          case "===": {
            return [this.emitEqMask(l, r)];
          }
          case "!=":
          case "!==": {
            const eq = this.emitEqMask(l, r);
            const neq = this.fresh("nq");
            this.emit(`const ${neq} = (~${eq}) >>> 0;`);
            return [neq];
          }
          case "<": {
            const sub = this.emitAddSlices(l, r, wMax, true);
            const res = this.fresh("lt");
            this.emit(`const ${res} = (~${sub.carryOut}) >>> 0;`);
            return [res];
          }
          case ">=": {
            const sub = this.emitAddSlices(l, r, wMax, true);
            return [sub.carryOut];
          }
          case ">": {
            const sub = this.emitAddSlices(r, l, wMax, true);
            const res = this.fresh("gt");
            this.emit(`const ${res} = (~${sub.carryOut}) >>> 0;`);
            return [res];
          }
          case "<=": {
            const sub = this.emitAddSlices(r, l, wMax, true);
            return [sub.carryOut];
          }
          case "<<":
          case "<<<":
          case ">>":
          case ">>>": {
            const isLeft = expr.op === "<<" || expr.op === "<<<";
            const constShift = tryEvalConstInt(expr.right, scope);
            if (constShift !== null) {
              const out: string[] = [];
              for (let b = 0; b < l.length; b++) {
                const src = isLeft ? b - constShift : b + constShift;
                if (src >= 0 && src < l.length) out.push(l[src]!);
                else out.push("0");
              }
              return out;
            }
            // Barrel shifter for dynamic shift amount
            let cur = [...l];
            const maxStages = Math.min(r.length, 6);
            for (let stage = 0; stage < maxStages; stage++) {
              const shiftAmt = 1 << stage;
              const sMask = r[stage]!;
              const next: string[] = [];
              for (let b = 0; b < l.length; b++) {
                const srcIdx = isLeft ? b - shiftAmt : b + shiftAmt;
                const shiftedVal = srcIdx >= 0 && srcIdx < l.length ? cur[srcIdx]! : "0";
                const nv = this.fresh("bs");
                this.emit(`const ${nv} = ((${cur[b]!} & ~${sMask}) | (${shiftedVal} & ${sMask})) >>> 0;`);
                next.push(nv);
              }
              cur = next;
            }
            if (r.length > maxStages) {
              const overflowTerms = r.slice(maxStages).join(" | ");
              const zeroOut = this.fresh("zo");
              this.emit(`const ${zeroOut} = (${overflowTerms}) >>> 0;`);
              cur = cur.map((bitVar) => {
                const zv = this.fresh("bz");
                this.emit(`const ${zv} = (${bitVar} & ~${zeroOut}) >>> 0;`);
                return zv;
              });
            }
            return cur;
          }
          case "/":
          case "%": {
            // Lane-wise unsigned divide/modulo in JS for exact 2-state parity
            const out = this.allocSlice(wMax);
            const laneVar = this.fresh("ln");
            const la = this.resizeSlice(l, wMax);
            const rb = this.resizeSlice(r, wMax);
            this.emit(`for (let ${laneVar} = 0; ${laneVar} < 32; ${laneVar}++) {`);
            this.emit(`  let av = 0, bv = 0;`);
            for (let b = 0; b < wMax; b++) {
              this.emit(`  if ((${la[b]!} >>> ${laneVar}) & 1) av |= ${1 << b};`);
              this.emit(`  if ((${rb[b]!} >>> ${laneVar}) & 1) bv |= ${1 << b};`);
            }
            this.emit(`  av = av >>> 0; bv = bv >>> 0;`);
            this.emit(`  const rv = bv === 0 ? 0 : ${expr.op === "/" ? "Math.trunc(av / bv)" : "(av % bv)"} >>> 0;`);
            this.emit(`  const lm = (1 << ${laneVar}) >>> 0;`);
            for (let b = 0; b < wMax; b++) {
              this.emit(`  if ((rv >>> ${b}) & 1) ${out[b]!} = (${out[b]!} | lm) >>> 0;`);
            }
            this.emit(`}`);
            return out;
          }
        }
        return l;
      }

      case "ternary": {
        const cm = this.emitTruthyMask(this.emitExpr(expr.condition, scope, bufName));
        const t = this.emitExpr(expr.consequent, scope, bufName);
        const f = this.emitExpr(expr.alternate, scope, bufName);
        const w = Math.max(t.length, f.length);
        const lt = this.resizeSlice(t, w);
        const lf = this.resizeSlice(f, w);
        return lt.map((tv, b) => {
          const mv = this.fresh("mx");
          this.emit(`const ${mv} = ((${tv} & ${cm}) | (${lf[b]!} & ~${cm})) >>> 0;`);
          return mv;
        });
      }

      case "concat": {
        const parts = expr.elements.map((el) => this.emitExpr(el, scope, bufName));
        const out: string[] = [];
        for (let i = parts.length - 1; i >= 0; i--) {
          out.push(...parts[i]!);
        }
        return out;
      }

      case "replicate": {
        const count = tryEvalConstInt(expr.count, scope) ?? 0;
        if (count === 0) return this.allocSlice(1);
        const parts = expr.elements.map((el) => this.emitExpr(el, scope, bufName));
        const inner: string[] = [];
        for (let i = parts.length - 1; i >= 0; i--) {
          inner.push(...parts[i]!);
        }
        const out: string[] = [];
        for (let k = 0; k < count; k++) out.push(...inner);
        return out;
      }

      case "member":
        return this.emitExpr(expr.target, scope, bufName);

      case "call":
        return this.allocSlice(1);
    }
  }

  emitAssignLValue(
    lhs: VerilogExpr,
    rhs: string[],
    scope: FlatScope,
    dstBuf: string,
    readBuf: string,
    activeMaskVar: string,
    trackChangedVar?: string,
    alsoMirrorBuf?: string,
  ): void {
    switch (lhs.kind) {
      case "identifier": {
        const id = scope.signalByName.get(lhs.name);
        if (id === undefined) return;
        const sig = this.signals[id]!;
        const off = this.bitOffsets[id]!;
        const resized = this.resizeSlice(rhs, sig.width);
        for (let b = 0; b < sig.width; b++) {
          const nv = this.fresh("nv");
          this.emit(
            `const ${nv} = ((${dstBuf}[${off + b}] & ~${activeMaskVar}) | (${resized[b]!} & ${activeMaskVar})) >>> 0;`,
          );
          if (trackChangedVar) {
            this.emit(`if (${dstBuf}[${off + b}] !== ${nv}) ${trackChangedVar} = true;`);
          }
          this.emit(`${dstBuf}[${off + b}] = ${nv};`);
          if (alsoMirrorBuf) this.emit(`${alsoMirrorBuf}[${off + b}] = ${nv};`);
        }
        return;
      }

      case "index": {
        if (lhs.target.kind !== "identifier") return;
        const id = scope.signalByName.get(lhs.target.name);
        if (id === undefined) return;
        const sig = this.signals[id]!;
        const off = this.bitOffsets[id]!;
        const rBit = rhs[0] ?? "0";
        const constIdx = tryEvalConstInt(lhs.index, scope);
        if (constIdx !== null) {
          const bp = constIdx - sig.lsbOffset;
          if (bp < 0 || bp >= sig.width) return;
          const nv = this.fresh("nv");
          this.emit(
            `const ${nv} = ((${dstBuf}[${off + bp}] & ~${activeMaskVar}) | (${rBit} & ${activeMaskVar})) >>> 0;`,
          );
          if (trackChangedVar) {
            this.emit(`if (${dstBuf}[${off + bp}] !== ${nv}) ${trackChangedVar} = true;`);
          }
          this.emit(`${dstBuf}[${off + bp}] = ${nv};`);
          if (alsoMirrorBuf) this.emit(`${alsoMirrorBuf}[${off + bp}] = ${nv};`);
          return;
        }
        const idxSlice = this.emitExpr(lhs.index, scope, readBuf);
        for (let b = 0; b < sig.width; b++) {
          const idxNum = b + sig.lsbOffset;
          const pat = this.allocSlice(idxSlice.length);
          for (let k = 0; k < idxSlice.length; k++) {
            this.emit(`${pat[k]!} = ${((idxNum >>> k) & 1) === 1 ? "0xffffffff" : "0"};`);
          }
          const eq = this.emitEqMask(idxSlice, pat);
          const bm = this.fresh("bm");
          const nv = this.fresh("nv");
          this.emit(`const ${bm} = (${activeMaskVar} & ${eq}) >>> 0;`);
          this.emit(`const ${nv} = ((${dstBuf}[${off + b}] & ~${bm}) | (${rBit} & ${bm})) >>> 0;`);
          if (trackChangedVar) {
            this.emit(`if (${dstBuf}[${off + b}] !== ${nv}) ${trackChangedVar} = true;`);
          }
          this.emit(`${dstBuf}[${off + b}] = ${nv};`);
          if (alsoMirrorBuf) this.emit(`${alsoMirrorBuf}[${off + b}] = ${nv};`);
        }
        return;
      }

      case "slice": {
        if (lhs.target.kind !== "identifier") return;
        const id = scope.signalByName.get(lhs.target.name);
        if (id === undefined) return;
        const sig = this.signals[id]!;
        const off = this.bitOffsets[id]!;
        const m = tryEvalConstInt(lhs.msb, scope) ?? 0;
        const l = tryEvalConstInt(lhs.lsb, scope) ?? 0;
        const hi = Math.max(m, l) - sig.lsbOffset;
        const lo = Math.min(m, l) - sig.lsbOffset;
        for (let i = lo; i <= hi; i++) {
          if (i < 0 || i >= sig.width) continue;
          const rBit = rhs[i - lo] ?? "0";
          const nv = this.fresh("nv");
          this.emit(
            `const ${nv} = ((${dstBuf}[${off + i}] & ~${activeMaskVar}) | (${rBit} & ${activeMaskVar})) >>> 0;`,
          );
          if (trackChangedVar) {
            this.emit(`if (${dstBuf}[${off + i}] !== ${nv}) ${trackChangedVar} = true;`);
          }
          this.emit(`${dstBuf}[${off + i}] = ${nv};`);
          if (alsoMirrorBuf) this.emit(`${alsoMirrorBuf}[${off + i}] = ${nv};`);
        }
        return;
      }

      case "concat": {
        let bitOffset = 0;
        for (let i = lhs.elements.length - 1; i >= 0; i--) {
          const el = lhs.elements[i]!;
          const elW = this.getLValueWidth(el, scope);
          const slice = rhs.slice(bitOffset, bitOffset + elW);
          this.emitAssignLValue(
            el,
            this.resizeSlice(slice, elW),
            scope,
            dstBuf,
            readBuf,
            activeMaskVar,
            trackChangedVar,
            alsoMirrorBuf,
          );
          bitOffset += elW;
        }
        return;
      }
    }
  }

  emitStmt(
    stmt: VerilogStmt,
    scope: FlatScope,
    readBuf: string,
    nbaBuf: string,
    activeMaskVar: string,
    trackChangedVar?: string,
    isSequentialBlock: boolean = false,
  ): void {
    switch (stmt.kind) {
      case "empty":
        return;
      case "block":
        for (const s of stmt.statements) {
          this.emitStmt(s, scope, readBuf, nbaBuf, activeMaskVar, trackChangedVar, isSequentialBlock);
        }
        return;
      case "blocking_assign": {
        const rhs = this.emitExpr(stmt.rhs, scope, readBuf);
        this.emitAssignLValue(
          stmt.lhs,
          rhs,
          scope,
          readBuf,
          readBuf,
          activeMaskVar,
          trackChangedVar,
          isSequentialBlock ? nbaBuf : undefined,
        );
        return;
      }
      case "nonblocking_assign": {
        const rhs = this.emitExpr(stmt.rhs, scope, readBuf);
        this.emitAssignLValue(stmt.lhs, rhs, scope, nbaBuf, readBuf, activeMaskVar, trackChangedVar);
        return;
      }
      case "if": {
        const cm = this.emitTruthyMask(this.emitExpr(stmt.condition, scope, readBuf));
        const thenM = this.fresh("thm");
        this.emit(`const ${thenM} = (${activeMaskVar} & ${cm}) >>> 0;`);
        this.emit(`if (${thenM} !== 0) {`);
        this.emitStmt(stmt.consequent, scope, readBuf, nbaBuf, thenM, trackChangedVar, isSequentialBlock);
        this.emit(`}`);
        if (stmt.alternate) {
          const elseM = this.fresh("elm");
          this.emit(`const ${elseM} = (${activeMaskVar} & ~${cm}) >>> 0;`);
          this.emit(`if (${elseM} !== 0) {`);
          this.emitStmt(stmt.alternate, scope, readBuf, nbaBuf, elseM, trackChangedVar, isSequentialBlock);
          this.emit(`}`);
        }
        return;
      }
      case "case": {
        const sel = this.emitExpr(stmt.expression, scope, readBuf);
        const rem = this.fresh("rem");
        this.emit(`let ${rem} = ${activeMaskVar};`);
        let defaultItem: (typeof stmt.items)[number] | undefined;
        for (const ci of stmt.items) {
          if (ci.isDefault) {
            defaultItem = ci;
            continue;
          }
          const matchMasks: string[] = [];
          for (const pat of ci.patterns) {
            const pv = this.emitExpr(pat, scope, readBuf);
            matchMasks.push(this.emitEqMask(sel, pv));
          }
          if (matchMasks.length > 0) {
            const mm = this.fresh("mm");
            const im = this.fresh("im");
            this.emit(`const ${mm} = (${matchMasks.join(" | ")}) >>> 0;`);
            this.emit(`const ${im} = (${rem} & ${mm}) >>> 0;`);
            this.emit(`if (${im} !== 0) {`);
            this.emitStmt(ci.statement, scope, readBuf, nbaBuf, im, trackChangedVar, isSequentialBlock);
            this.emit(`}`);
            this.emit(`${rem} = (${rem} & ~${mm}) >>> 0;`);
          }
        }
        if (defaultItem) {
          this.emit(`if (${rem} !== 0) {`);
          this.emitStmt(defaultItem.statement, scope, readBuf, nbaBuf, rem, trackChangedVar, isSequentialBlock);
          this.emit(`}`);
        }
        return;
      }
    }
  }

  emitGate(item: VerilogGateItem, scope: FlatScope, bufName: string, trackChangedVar?: string): void {
    const outExpr = item.ports[0];
    if (!outExpr) return;
    const inBits = item.ports.slice(1).map((p) => this.emitExpr(p, scope, bufName)[0] ?? "0");
    let resExpr = "0";
    if (inBits.length > 0) {
      switch (item.gateType) {
        case "and":
          resExpr = `(${inBits.join(" & ")}) >>> 0`;
          break;
        case "nand":
          resExpr = `(~(${inBits.join(" & ")})) >>> 0`;
          break;
        case "or":
          resExpr = `(${inBits.join(" | ")}) >>> 0`;
          break;
        case "nor":
          resExpr = `(~(${inBits.join(" | ")})) >>> 0`;
          break;
        case "xor":
          resExpr = `(${inBits.join(" ^ ")}) >>> 0`;
          break;
        case "xnor":
          resExpr = `(~(${inBits.join(" ^ ")})) >>> 0`;
          break;
        case "buf":
          resExpr = `(${inBits[0]!}) >>> 0`;
          break;
        case "not":
          resExpr = `(~${inBits[0]!}) >>> 0`;
          break;
        case "bufif0":
        case "bufif1":
        case "notif0":
        case "notif1": {
          const d = inBits[0]!;
          const c = inBits[1] ?? "0";
          const dataExpr = item.gateType.startsWith("not") ? `(~${d})` : d;
          const activeMask = item.gateType.endsWith("1") ? c : `(~${c})`;
          resExpr = `(${dataExpr} & ${activeMask}) >>> 0`;
          break;
        }
      }
    }
    const gv = this.fresh("g");
    this.emit(`const ${gv} = ${resExpr};`);
    const allMask = this.fresh("am");
    this.emit(`const ${allMask} = 0xffffffff;`);
    this.emitAssignLValue(outExpr, [gv], scope, bufName, bufName, allMask, trackChangedVar);
  }

  emitCombNode(node: CombNodeIR, bufName: string, trackChangedVar?: string): void {
    const allMask = this.fresh("am");
    this.emit(`const ${allMask} = 0xffffffff;`);
    switch (node.kind) {
      case "assign": {
        const rhs = this.emitExpr(node.rhs, node.scope, bufName);
        this.emitAssignLValue(node.lhs, rhs, node.scope, bufName, bufName, allMask, trackChangedVar);
        return;
      }
      case "gate": {
        this.emitGate(node.item, node.scope, bufName, trackChangedVar);
        return;
      }
      case "always_comb": {
        this.emitStmt(node.item.body, node.scope, bufName, bufName, allMask, trackChangedVar, false);
        return;
      }
      case "port_in": {
        const rhs = this.emitExpr(node.parentExpr, node.parentScope, bufName);
        const sig = this.signals[node.childSigId]!;
        const off = this.bitOffsets[sig.id]!;
        const resized = this.resizeSlice(rhs, sig.width);
        for (let b = 0; b < sig.width; b++) {
          if (trackChangedVar) {
            this.emit(`if (${bufName}[${off + b}] !== ${resized[b]!}) ${trackChangedVar} = true;`);
          }
          this.emit(`${bufName}[${off + b}] = ${resized[b]!};`);
        }
        return;
      }
      case "port_out": {
        const sig = this.signals[node.childSigId]!;
        const off = this.bitOffsets[sig.id]!;
        const childSlice: string[] = [];
        for (let b = 0; b < sig.width; b++) {
          const cv = this.fresh("cv");
          this.emit(`const ${cv} = ${bufName}[${off + b}] >>> 0;`);
          childSlice.push(cv);
        }
        this.emitAssignLValue(node.parentLhs, childSlice, node.parentScope, bufName, bufName, allMask, trackChangedVar);
        return;
      }
    }
  }
}

function packStimulusValueBits(val: StimulusValue, width: number): number {
  if (val instanceof LogicVector) {
    return logicVectorToDualBits(val.resize(width), width).val;
  }
  if (typeof val === "number") {
    return logicVectorToDualBits(LogicVector.fromInt(val, width), width).val;
  }
  return logicVectorToDualBits(LogicVector.fromBitString(val, width), width).val;
}

/**
 * Evaluates up to 32 independent stimulus sequences simultaneously in 2-state bit-parallel
 * `Uint32Array` words (bit-sliced across lanes `0..31` for every bit `0..W-1` of every signal).
 */
export function simulateVerilogBatch32(
  design: VerilogDesign,
  laneStimuli: SimulationStepStimulus[][],
  options?: CompiledSimulationOptions,
): Batch32Result {
  const laneCount = laneStimuli.length;
  const maxSteps = laneStimuli.reduce((m, seq) => Math.max(m, seq.length), 0);
  const flattened = flattenDesign(design, options);

  // If >32 lanes or design requires fallback, process via CompiledVerilogSimulator per lane and pack buffers
  if (typeof flattened === "string" || laneCount > 32 || options?.preferFallback) {
    const tempSim = new CompiledVerilogSimulator(design, options);
    const sigNames = tempSim.getSignalNames();
    const signalWidths: Record<string, number> = {};
    const signalBitOffsets: Record<string, number> = {};
    let totalBits = 0;
    for (const sName of sigNames) {
      const w = tempSim.getSignal(sName).width;
      signalWidths[sName] = w;
      signalBitOffsets[sName] = totalBits;
      totalBits += w;
    }

    const lanes: SimulationSnapshot[][] = [];
    const stepBitBuffers: Uint32Array[] = Array.from({ length: maxSteps }, () => new Uint32Array(totalBits));

    for (let lane = 0; lane < laneCount; lane++) {
      const sim = new CompiledVerilogSimulator(design, options);
      const snaps = sim.run(laneStimuli[lane] ?? []);
      lanes.push(snaps);
      if (lane < 32) {
        const laneBit = (1 << lane) >>> 0;
        for (let stepIdx = 0; stepIdx < snaps.length; stepIdx++) {
          const snap = snaps[stepIdx]!;
          const buf = stepBitBuffers[stepIdx]!;
          for (const sName of sigNames) {
            const w = signalWidths[sName]!;
            const off = signalBitOffsets[sName]!;
            const num = snap.values[sName] ?? 0;
            for (let b = 0; b < w; b++) {
              if (((num >>> b) & 1) === 1) {
                buf[off + b] = (buf[off + b]! | laneBit) >>> 0;
              }
            }
          }
        }
      }
    }

    const finalBits = stepBitBuffers[stepBitBuffers.length - 1] ?? new Uint32Array(totalBits);
    return {
      laneCount,
      stepCount: maxSteps,
      signalNames: sigNames,
      signalWidths,
      signalBitOffsets,
      totalBits,
      bits: finalBits,
      stepBitBuffers,
      lanes,
      getLaneSignal(lane: number, name: string, stepIndex?: number): number {
        const idx = stepIndex ?? Math.max(0, (lanes[lane]?.length ?? 1) - 1);
        return lanes[lane]?.[idx]?.values[name] ?? 0;
      },
    };
  }

  // Fast 32-lane bit-sliced JIT kernel
  const bitOffsets: number[] = [];
  let totalBits = 0;
  for (const s of flattened.signals) {
    bitOffsets.push(totalBits);
    totalBits += s.width;
  }

  const bits = new Uint32Array(totalBits);
  const prevBits = new Uint32Array(totalBits);
  const nextBits = new Uint32Array(totalBits);

  // Initialize 2-state buffers (0 for X/Z, literal bits for explicit initial values)
  for (let i = 0; i < flattened.signals.length; i++) {
    const sig = flattened.signals[i]!;
    const off = bitOffsets[i]!;
    const initKnown = sig.initVal & ~sig.initXz;
    for (let b = 0; b < sig.width; b++) {
      bits[off + b] = ((initKnown >>> b) & 1) === 1 ? 0xffffffff : 0;
    }
  }

  // Compile initial, comb, and seq 32-lane kernels
  const initCg = new Batch32Codegen(flattened.signals, bitOffsets);
  initCg.emit(`const allM = 0xffffffff;`);
  for (const init of flattened.initNodes) {
    initCg.emitStmt(init.stmt, init.scope, "bits", "bits", "allM", undefined, false);
  }
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const runBatchInit = new Function("bits", initCg.lines.join("\n")) as (bits: Uint32Array) => void;

  const combCg = new Batch32Codegen(flattened.signals, bitOffsets);
  for (const level of flattened.combLevels) {
    for (const nodeIdx of level) {
      combCg.emitCombNode(flattened.combNodes[nodeIdx]!, "bits");
    }
  }
  if (flattened.combCyclicNodes.length > 0 || flattened.hasCombCycle) {
    const nodesToIterate =
      flattened.combCyclicNodes.length > 0 ? flattened.combCyclicNodes : flattened.combNodes.map((_, idx) => idx);
    combCg.emit(`for (let delta = 0; delta < ${flattened.maxDeltaCycles}; delta++) {`);
    combCg.emit(`  let changed = false;`);
    for (const nodeIdx of nodesToIterate) {
      combCg.emitCombNode(flattened.combNodes[nodeIdx]!, "bits", "changed");
    }
    combCg.emit(`  if (!changed) break;`);
    combCg.emit(`}`);
  }
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const runBatchComb = new Function("bits", combCg.lines.join("\n")) as (bits: Uint32Array) => void;

  const seqCg = new Batch32Codegen(flattened.signals, bitOffsets);
  seqCg.emit(`nextBits.set(bits);`);
  for (const seq of flattened.seqNodes) {
    const edgeTerms: string[] = [];
    for (const sens of seq.item.sensitivity) {
      if (sens.kind !== "posedge" && sens.kind !== "negedge") continue;
      const sigId = seq.scope.signalByName.get(sens.signal);
      if (sigId === undefined) continue;
      const off = bitOffsets[sigId]!;
      if (sens.kind === "posedge") {
        edgeTerms.push(`((~prevBits[${off}] & bits[${off}]) >>> 0)`);
      } else {
        edgeTerms.push(`((prevBits[${off}] & ~bits[${off}]) >>> 0)`);
      }
    }
    if (edgeTerms.length > 0) {
      const trigM = seqCg.fresh("trig");
      seqCg.emit(`const ${trigM} = (${edgeTerms.join(" | ")}) >>> 0;`);
      seqCg.emit(`if (${trigM} !== 0) {`);
      seqCg.emitStmt(seq.item.body, seq.scope, "bits", "nextBits", trigM, undefined, true);
      seqCg.emit(`}`);
    }
  }
  seqCg.emit(`bits.set(nextBits);`);
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const runBatchSeq = new Function("bits", "prevBits", "nextBits", seqCg.lines.join("\n")) as (
    bits: Uint32Array,
    prevBits: Uint32Array,
    nextBits: Uint32Array,
  ) => void;

  runBatchInit(bits);
  runBatchComb(bits);
  prevBits.set(bits);

  const topSignals = flattened.signals.filter((s) => s.topLevel);
  const signalNames = topSignals.map((s) => s.name);
  const signalWidths: Record<string, number> = {};
  const signalBitOffsets: Record<string, number> = {};
  for (const s of topSignals) {
    signalWidths[s.name] = s.width;
    signalBitOffsets[s.name] = bitOffsets[s.id]!;
  }

  const lanes: SimulationSnapshot[][] = Array.from({ length: laneCount }, () => []);
  const laneTimes = new Float64Array(laneCount);
  const stepBitBuffers: Uint32Array[] = [];

  for (let stepIdx = 0; stepIdx < maxSteps; stepIdx++) {
    prevBits.set(bits);

    for (let lane = 0; lane < laneCount; lane++) {
      const stim = laneStimuli[lane]?.[stepIdx];
      if (!stim) continue;
      const laneMask = (1 << lane) >>> 0;
      const invLaneMask = ~laneMask >>> 0;
      laneTimes[lane] = stim.time ?? laneTimes[lane]! + 1;

      for (const [name, stimVal] of Object.entries(stim.inputs)) {
        const sigId = flattened.signalIndexByName.get(name);
        if (sigId === undefined) continue;
        const sig = flattened.signals[sigId]!;
        const off = bitOffsets[sigId]!;
        const packed = packStimulusValueBits(stimVal, sig.width);
        for (let b = 0; b < sig.width; b++) {
          if (((packed >>> b) & 1) === 1) {
            bits[off + b] = (bits[off + b]! | laneMask) >>> 0;
          } else {
            bits[off + b] = (bits[off + b]! & invLaneMask) >>> 0;
          }
        }
      }
    }

    runBatchSeq(bits, prevBits, nextBits);
    runBatchComb(bits);

    const stepCopy = new Uint32Array(bits);
    stepBitBuffers.push(stepCopy);

    for (let lane = 0; lane < laneCount; lane++) {
      const laneSeq = laneStimuli[lane];
      if (!laneSeq || stepIdx >= laneSeq.length) continue;

      const signalsOut: Record<string, string> = {};
      const valuesOut: Record<string, number | undefined> = {};
      for (const s of topSignals) {
        const off = bitOffsets[s.id]!;
        let num = 0;
        let bitStr = "";
        for (let b = s.width - 1; b >= 0; b--) {
          const bit = (stepCopy[off + b]! >>> lane) & 1;
          bitStr += bit === 1 ? "1" : "0";
          if (bit === 1) num = (num | ((1 << b) >>> 0)) >>> 0;
        }
        signalsOut[s.name] = bitStr;
        valuesOut[s.name] = num >>> 0;
      }

      lanes[lane]!.push({
        step: stepIdx + 1,
        time: laneTimes[lane]!,
        signals: signalsOut,
        values: valuesOut,
      });
    }
  }

  return {
    laneCount,
    stepCount: maxSteps,
    signalNames,
    signalWidths,
    signalBitOffsets,
    totalBits,
    bits,
    stepBitBuffers,
    lanes,
    getLaneSignal(lane: number, name: string, stepIndex?: number): number {
      const sigId = flattened.signalIndexByName.get(name);
      if (sigId === undefined || lane < 0 || lane >= laneCount) return 0;
      const sig = flattened.signals[sigId]!;
      const off = bitOffsets[sigId]!;
      const buf = stepIndex !== undefined ? (stepBitBuffers[stepIndex] ?? bits) : bits;
      let acc = 0;
      for (let b = 0; b < sig.width; b++) {
        if (((buf[off + b]! >>> lane) & 1) === 1) {
          acc = (acc | ((1 << b) >>> 0)) >>> 0;
        }
      }
      return acc >>> 0;
    },
  };
}

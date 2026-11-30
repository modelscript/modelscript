// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct WebAssembly 1.0 Binary Emitter & WGSL Compute Shader Emitter
 * for 2-State Levelized Combinational & Sequential Verilog Kernels.
 *
 * Emits raw WebAssembly 1.0 bytecode (`\0asm\1\0\0\0` + Type, Function,
 * Memory, Export, Code sections with LEB128 encoding) operating directly
 * over linear `WebAssembly.Memory`, and WebGPU WGSL `@compute` shaders
 * for parallel multi-lane simulation.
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

// ── Public Types ───────────────────────────────────────────────────────────

export interface WasmCodegenOptions {
  topModule?: string | undefined;
}

export interface WasmEmitResult {
  wasmBytes: Uint8Array;
  /** Maps flattened signal name -> byte offset in linear `WebAssembly.Memory`. */
  signalMap: Map<string, number>;
  /** Maps flattened signal name -> bit width (`1..32`). */
  signalWidths: Map<string, number>;
}

export interface WasmVerilogInstance {
  topModuleName: string;
  wasmBytes: Uint8Array;
  memory: WebAssembly.Memory;
  signalMap: Map<string, number>;
  signalWidths: Map<string, number>;
  step: (inputs?: Record<string, number>) => Record<string, number>;
  getSignal: (name: string) => number;
  reset: () => void;
}

export interface WgslCodegenOptions {
  topModule?: string | undefined;
  workgroupSize?: number | undefined;
}

// ── Internal Flattened 2-State IR ──────────────────────────────────────────

interface FlatSignal {
  id: number;
  name: string;
  width: number;
  lsbOffset: number;
  mask: number;
  initVal: number;
  isTop: boolean;
}

interface FlatScope {
  prefix: string;
  mod: VerilogModule;
  signalByName: Map<string, number>;
  params: Map<string, number>;
}

type CombNode =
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

interface SeqNode {
  scope: FlatScope;
  item: VerilogAlwaysItem;
  writes: Set<number>;
}

interface InitNode {
  scope: FlatScope;
  stmt: VerilogStmt;
}

interface FlattenedKernelIR {
  topModuleName: string;
  signals: FlatSignal[];
  signalIndexByName: Map<string, number>;
  combNodes: CombNode[];
  combLevels: number[][];
  hasCombCycle: boolean;
  seqNodes: SeqNode[];
  initNodes: InitNode[];
}

function widthMask(w: number): number {
  if (w >= 32) return 0xffffffff >>> 0;
  if (w <= 0) return 0;
  return ((1 << w) - 1) >>> 0;
}

function evalStaticInt(expr: VerilogExpr, params: Map<string, number>): number | null {
  switch (expr.kind) {
    case "number": {
      const v = LogicVector.fromSizedLiteral(expr.base ?? "d", expr.digits, expr.width);
      return (v.toUnsignedInt() ?? 0) >>> 0;
    }
    case "identifier":
      return params.get(expr.name) ?? null;
    case "unary": {
      const v = evalStaticInt(expr.operand, params);
      if (v === null) return null;
      if (expr.op === "+") return v >>> 0;
      if (expr.op === "-") return -v >>> 0;
      if (expr.op === "~") return ~v >>> 0;
      return null;
    }
    case "binary": {
      const l = evalStaticInt(expr.left, params);
      const r = evalStaticInt(expr.right, params);
      if (l === null || r === null) return null;
      switch (expr.op) {
        case "+":
          return (l + r) >>> 0;
        case "-":
          return (l - r) >>> 0;
        case "*":
          return Math.imul(l, r) >>> 0;
        case "/":
          return r === 0 ? 0 : Math.trunc(l / r) >>> 0;
        case "%":
          return r === 0 ? 0 : (l % r) >>> 0;
        case "&":
          return (l & r) >>> 0;
        case "|":
          return (l | r) >>> 0;
        case "^":
          return (l ^ r) >>> 0;
        case "<<":
        case "<<<":
          return (l << r) >>> 0;
        case ">>":
        case ">>>":
          return (l >>> r) >>> 0;
        default:
          return null;
      }
    }
    default:
      return null;
  }
}

function collectReads(expr: VerilogExpr, scope: FlatScope, out: Set<number>): void {
  switch (expr.kind) {
    case "number":
      return;
    case "identifier": {
      if (scope.params.has(expr.name)) return;
      const id = scope.signalByName.get(expr.name);
      if (id !== undefined) out.add(id);
      return;
    }
    case "index":
      collectReads(expr.target, scope, out);
      collectReads(expr.index, scope, out);
      return;
    case "slice":
      collectReads(expr.target, scope, out);
      collectReads(expr.msb, scope, out);
      collectReads(expr.lsb, scope, out);
      return;
    case "unary":
      collectReads(expr.operand, scope, out);
      return;
    case "binary":
      collectReads(expr.left, scope, out);
      collectReads(expr.right, scope, out);
      return;
    case "ternary":
      collectReads(expr.condition, scope, out);
      collectReads(expr.consequent, scope, out);
      collectReads(expr.alternate, scope, out);
      return;
    case "concat":
      for (const el of expr.elements) collectReads(el, scope, out);
      return;
    case "replicate":
      collectReads(expr.count, scope, out);
      for (const el of expr.elements) collectReads(el, scope, out);
      return;
    case "call":
      for (const a of expr.args) collectReads(a, scope, out);
      return;
    case "member":
      collectReads(expr.target, scope, out);
      return;
  }
}

function collectLValueWrites(lhs: VerilogExpr, scope: FlatScope, writes: Set<number>, reads: Set<number>): void {
  switch (lhs.kind) {
    case "identifier": {
      const id = scope.signalByName.get(lhs.name);
      if (id !== undefined) writes.add(id);
      return;
    }
    case "index":
      if (lhs.target.kind === "identifier") {
        const id = scope.signalByName.get(lhs.target.name);
        if (id !== undefined) writes.add(id);
      }
      collectReads(lhs.index, scope, reads);
      return;
    case "slice":
      if (lhs.target.kind === "identifier") {
        const id = scope.signalByName.get(lhs.target.name);
        if (id !== undefined) writes.add(id);
      }
      collectReads(lhs.msb, scope, reads);
      collectReads(lhs.lsb, scope, reads);
      return;
    case "concat":
      for (const el of lhs.elements) collectLValueWrites(el, scope, writes, reads);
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
      collectReads(stmt.rhs, scope, reads);
      collectLValueWrites(stmt.lhs, scope, writes, reads);
      return;
    case "if":
      collectReads(stmt.condition, scope, reads);
      collectStmtDeps(stmt.consequent, scope, reads, writes);
      if (stmt.alternate) collectStmtDeps(stmt.alternate, scope, reads, writes);
      return;
    case "case":
      collectReads(stmt.expression, scope, reads);
      for (const ci of stmt.items) {
        for (const p of ci.patterns) collectReads(p, scope, reads);
        collectStmtDeps(ci.statement, scope, reads, writes);
      }
      return;
    case "for":
      collectStmtDeps(stmt.init, scope, reads, writes);
      collectReads(stmt.condition, scope, reads);
      collectStmtDeps(stmt.update, scope, reads, writes);
      collectStmtDeps(stmt.body, scope, reads, writes);
      return;
  }
}

function getExprWidth(expr: VerilogExpr, scope: FlatScope, signals: FlatSignal[]): number {
  switch (expr.kind) {
    case "number":
      return Math.min(32, LogicVector.fromSizedLiteral(expr.base ?? "d", expr.digits, expr.width).width);
    case "identifier": {
      if (scope.params.has(expr.name)) return 32;
      const id = scope.signalByName.get(expr.name);
      return id !== undefined ? signals[id]!.width : 1;
    }
    case "index":
      return 1;
    case "slice": {
      const m = evalStaticInt(expr.msb, scope.params) ?? 0;
      const l = evalStaticInt(expr.lsb, scope.params) ?? 0;
      return Math.min(32, Math.abs(m - l) + 1);
    }
    case "unary":
      return expr.op === "+" || expr.op === "-" || expr.op === "~" ? getExprWidth(expr.operand, scope, signals) : 1;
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
          return getExprWidth(expr.left, scope, signals);
        default:
          return Math.max(getExprWidth(expr.left, scope, signals), getExprWidth(expr.right, scope, signals));
      }
    case "ternary":
      return Math.max(getExprWidth(expr.consequent, scope, signals), getExprWidth(expr.alternate, scope, signals));
    case "concat":
      return Math.min(
        32,
        expr.elements.reduce((acc, el) => acc + getExprWidth(el, scope, signals), 0),
      );
    case "replicate": {
      const count = evalStaticInt(expr.count, scope.params) ?? 0;
      const inner = expr.elements.reduce((acc, el) => acc + getExprWidth(el, scope, signals), 0);
      return Math.min(32, Math.max(1, count * inner));
    }
    case "member":
      return getExprWidth(expr.target, scope, signals);
    case "call":
      return 1;
  }
}

function getLValueWidth(lhs: VerilogExpr, scope: FlatScope, signals: FlatSignal[]): number {
  switch (lhs.kind) {
    case "identifier": {
      const id = scope.signalByName.get(lhs.name);
      return id !== undefined ? signals[id]!.width : 1;
    }
    case "index":
      return 1;
    case "slice": {
      const m = evalStaticInt(lhs.msb, scope.params) ?? 0;
      const l = evalStaticInt(lhs.lsb, scope.params) ?? 0;
      return Math.min(32, Math.abs(m - l) + 1);
    }
    case "concat":
      return Math.min(
        32,
        lhs.elements.reduce((acc, el) => acc + getLValueWidth(el, scope, signals), 0),
      );
    default:
      return 1;
  }
}

function flattenForCodegen(design: VerilogDesign, topModule?: string): FlattenedKernelIR {
  const modulesByName = new Map<string, VerilogModule>();
  for (const m of design.modules) modulesByName.set(m.name, m);

  const topName = topModule ?? design.modules[design.modules.length - 1]?.name;
  const topMod = topName ? modulesByName.get(topName) : undefined;
  if (!topMod) {
    throw new Error(`Top module '${topName ?? "(none)"}' not found in Verilog design.`);
  }

  const signals: FlatSignal[] = [];
  const signalIndexByName = new Map<string, number>();
  const combNodes: CombNode[] = [];
  const seqNodes: SeqNode[] = [];
  const initNodes: InitNode[] = [];

  const instantiate = (
    mod: VerilogModule,
    prefix: string,
    isTop: boolean,
    paramOverrides?: Map<string, number>,
  ): FlatScope => {
    const signalByName = new Map<string, number>();
    const params = new Map<string, number>();

    for (const [pName, pDecl] of mod.parameters) {
      const ov = paramOverrides?.get(pName);
      if (ov !== undefined) {
        params.set(pName, ov);
      } else {
        const val = evalStaticInt(pDecl.value, params);
        params.set(pName, val ?? 0);
      }
    }

    const addSignal = (localName: string, width: number, lsbOffset: number, initVal: number): number => {
      const existing = signalByName.get(localName);
      if (existing !== undefined) return existing;
      const clampedW = Math.min(32, Math.max(1, width));
      const fullName = prefix ? `${prefix}.${localName}` : localName;
      const id = signals.length;
      const mask = widthMask(clampedW);
      signals.push({
        id,
        name: fullName,
        width: clampedW,
        lsbOffset,
        mask,
        initVal: (initVal & mask) >>> 0,
        isTop,
      });
      signalByName.set(localName, id);
      signalIndexByName.set(fullName, id);
      return id;
    };

    for (const [pName, pDecl] of mod.ports) {
      const w = pDecl.range ? Math.abs(pDecl.range.msb - pDecl.range.lsb) + 1 : 1;
      const lsb = pDecl.range ? Math.min(pDecl.range.msb, pDecl.range.lsb) : 0;
      addSignal(pName, w, lsb, 0);
    }

    for (const [nName, nDecl] of mod.nets) {
      const w = nDecl.range ? Math.abs(nDecl.range.msb - nDecl.range.lsb) + 1 : nDecl.kind === "integer" ? 32 : 1;
      const lsb = nDecl.range ? Math.min(nDecl.range.msb, nDecl.range.lsb) : 0;
      const initV = nDecl.initialValue ? (evalStaticInt(nDecl.initialValue, params) ?? 0) : 0;
      const existing = signalByName.get(nName);
      if (existing !== undefined) {
        if (nDecl.initialValue) {
          const sig = signals[existing]!;
          sig.initVal = (initV & sig.mask) >>> 0;
        }
      } else {
        addSignal(nName, w, lsb, initV);
      }
    }

    const scope: FlatScope = { prefix, mod, signalByName, params };

    for (const item of mod.items) {
      if (item.kind === "initial") {
        initNodes.push({ scope, stmt: item.body });
      } else if (item.kind === "assign") {
        const reads = new Set<number>();
        const writes = new Set<number>();
        collectReads(item.rhs, scope, reads);
        collectLValueWrites(item.lhs, scope, writes, reads);
        combNodes.push({ kind: "assign", scope, lhs: item.lhs, rhs: item.rhs, reads, writes });
      } else if (item.kind === "gate") {
        const outExpr = item.ports[0];
        if (!outExpr) continue;
        const reads = new Set<number>();
        const writes = new Set<number>();
        for (let i = 1; i < item.ports.length; i++) {
          collectReads(item.ports[i]!, scope, reads);
        }
        collectLValueWrites(outExpr, scope, writes, reads);
        combNodes.push({ kind: "gate", scope, item, reads, writes });
      } else if (item.kind === "always") {
        const isSeq = item.sensitivity.some((s) => s.kind === "posedge" || s.kind === "negedge");
        if (isSeq) {
          const reads = new Set<number>();
          const writes = new Set<number>();
          collectStmtDeps(item.body, scope, reads, writes);
          seqNodes.push({ scope, item, writes });
        } else {
          const reads = new Set<number>();
          const writes = new Set<number>();
          collectStmtDeps(item.body, scope, reads, writes);
          combNodes.push({ kind: "always_comb", scope, item, reads, writes });
        }
      } else if (item.kind === "instantiation") {
        const childMod = modulesByName.get(item.moduleType);
        if (!childMod) continue;
        const childParams = new Map<string, number>();
        const childParamNames = Array.from(childMod.parameters.keys());
        for (let idx = 0; idx < item.paramOverrides.length; idx++) {
          const ov = item.paramOverrides[idx]!;
          const pName = ov.name ?? childParamNames[idx];
          if (pName) {
            childParams.set(pName, evalStaticInt(ov.expr, params) ?? 0);
          }
        }
        const childPrefix = prefix ? `${prefix}.${item.instanceName}` : item.instanceName;
        const childScope = instantiate(childMod, childPrefix, false, childParams);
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
            collectReads(conn.expr, scope, reads);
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
            collectLValueWrites(conn.expr, scope, writes, reads);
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

  instantiate(topMod, "", true);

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
  const selfCycle = new Set<number>();
  for (let b = 0; b < nComb; b++) {
    for (const rSig of combNodes[b]!.reads) {
      const writers = writersOf.get(rSig);
      if (!writers) continue;
      for (const a of writers) {
        if (a === b) {
          selfCycle.add(a);
          continue;
        }
        if (!adj[a]!.has(b)) {
          adj[a]!.add(b);
          inDeg[b]! += 1;
        }
      }
    }
  }

  let multiDriver = false;
  for (const w of writersOf.values()) {
    if (w.length > 1) {
      multiDriver = true;
      break;
    }
  }

  const combLevels: number[][] = [];
  const visited = new Uint8Array(nComb);
  let frontier: number[] = [];
  for (let i = 0; i < nComb; i++) {
    if (inDeg[i] === 0 && !selfCycle.has(i)) frontier.push(i);
  }
  while (frontier.length > 0) {
    combLevels.push(frontier);
    const nextFrontier: number[] = [];
    for (const u of frontier) {
      visited[u] = 1;
      for (const v of adj[u]!) {
        inDeg[v]! -= 1;
        if (inDeg[v] === 0 && !selfCycle.has(v)) nextFrontier.push(v);
      }
    }
    frontier = nextFrontier;
  }

  const cyclicNodes: number[] = [];
  for (let i = 0; i < nComb; i++) {
    if (!visited[i]) cyclicNodes.push(i);
  }
  if (cyclicNodes.length > 0) {
    combLevels.push(cyclicNodes);
  }

  return {
    topModuleName: topMod.name,
    signals,
    signalIndexByName,
    combNodes,
    combLevels,
    hasCombCycle: cyclicNodes.length > 0 || multiDriver,
    seqNodes,
    initNodes,
  };
}

// ── WebAssembly 1.0 Binary Encoder ─────────────────────────────────────────

function pushULEB128(out: number[], value: number): void {
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
}

function pushSLEB128(out: number[], value: number): void {
  let v = value | 0;
  for (;;) {
    const byte = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0)) {
      out.push(byte);
      break;
    }
    out.push(byte | 0x80);
  }
}

function pushAscii(out: number[], text: string): void {
  const bytes = new TextEncoder().encode(text);
  pushULEB128(out, bytes.length);
  for (const b of bytes) out.push(b);
}

function makeSection(id: number, payload: number[]): number[] {
  const sec: number[] = [id];
  pushULEB128(sec, payload.length);
  for (const b of payload) sec.push(b);
  return sec;
}

class WasmFuncEmitter {
  readonly code: number[] = [];
  private localCount = 0;

  allocLocal(): number {
    const idx = this.localCount;
    this.localCount += 1;
    return idx;
  }

  op(opcode: number): void {
    this.code.push(opcode);
  }

  i32Const(val: number): void {
    this.code.push(0x41);
    pushSLEB128(this.code, val | 0);
  }

  localGet(idx: number): void {
    this.code.push(0x20);
    pushULEB128(this.code, idx);
  }

  localSet(idx: number): void {
    this.code.push(0x21);
    pushULEB128(this.code, idx);
  }

  localTee(idx: number): void {
    this.code.push(0x22);
    pushULEB128(this.code, idx);
  }

  i32Load(offset: number = 0): void {
    this.code.push(0x28, 0x02); // align=2 (4 bytes)
    pushULEB128(this.code, offset);
  }

  i32Store(offset: number = 0): void {
    this.code.push(0x36, 0x02); // align=2 (4 bytes)
    pushULEB128(this.code, offset);
  }

  call(funcIdx: number): void {
    this.code.push(0x10);
    pushULEB128(this.code, funcIdx);
  }

  br(depth: number): void {
    this.code.push(0x0c);
    pushULEB128(this.code, depth);
  }

  brIf(depth: number): void {
    this.code.push(0x0d);
    pushULEB128(this.code, depth);
  }

  blockVoid(): void {
    this.code.push(0x02, 0x40);
  }

  loopVoid(): void {
    this.code.push(0x03, 0x40);
  }

  ifVoid(): void {
    this.code.push(0x04, 0x40);
  }

  ifI32(): void {
    this.code.push(0x04, 0x7f);
  }

  elseOp(): void {
    this.code.push(0x05);
  }

  end(): void {
    this.code.push(0x0b);
  }

  finalize(): number[] {
    const body: number[] = [];
    if (this.localCount > 0) {
      pushULEB128(body, 1); // 1 local declaration group
      pushULEB128(body, this.localCount);
      body.push(0x7f); // i32
    } else {
      pushULEB128(body, 0);
    }
    for (const b of this.code) body.push(b);
    body.push(0x0b); // function end

    const framed: number[] = [];
    pushULEB128(framed, body.length);
    for (const b of body) framed.push(b);
    return framed;
  }
}

// WASM 1.0 Opcodes
const OP_SELECT = 0x1b;
const OP_I32_EQZ = 0x45;
const OP_I32_EQ = 0x46;
const OP_I32_NE = 0x47;
const OP_I32_LT_U = 0x49;
const OP_I32_GT_U = 0x4b;
const OP_I32_LE_U = 0x4d;
const OP_I32_GE_U = 0x4f;
const OP_I32_ADD = 0x6a;
const OP_I32_SUB = 0x6b;
const OP_I32_MUL = 0x6c;
const OP_I32_DIV_U = 0x6e;
const OP_I32_REM_U = 0x70;
const OP_I32_AND = 0x71;
const OP_I32_OR = 0x72;
const OP_I32_XOR = 0x73;
const OP_I32_SHL = 0x74;
const OP_I32_SHR_U = 0x76;

class WasmKernelCompiler {
  private readonly ir: FlattenedKernelIR;
  private readonly currBase = 0;
  private readonly prevBase: number;
  private readonly nextBase: number;

  constructor(ir: FlattenedKernelIR) {
    this.ir = ir;
    const n = ir.signals.length;
    this.prevBase = n * 4;
    this.nextBase = n * 8;
  }

  private sigCurrAddr(sigId: number): number {
    return this.currBase + sigId * 4;
  }

  private sigPrevAddr(sigId: number): number {
    return this.prevBase + sigId * 4;
  }

  private sigNextAddr(sigId: number): number {
    return this.nextBase + sigId * 4;
  }

  private emitMask(em: WasmFuncEmitter, mask: number): void {
    if (mask >>> 0 !== 0xffffffff) {
      em.i32Const(mask);
      em.op(OP_I32_AND);
    }
  }

  private emitExpr(em: WasmFuncEmitter, expr: VerilogExpr, scope: FlatScope): number {
    switch (expr.kind) {
      case "number": {
        const vec = LogicVector.fromSizedLiteral(expr.base ?? "d", expr.digits, expr.width);
        const w = Math.min(32, vec.width);
        let val = 0;
        for (let i = 0; i < w; i++) {
          if (vec.bitAt(i) === "1") val = (val | (1 << i)) >>> 0;
        }
        em.i32Const(val);
        return w;
      }

      case "identifier": {
        const p = scope.params.get(expr.name);
        if (p !== undefined) {
          em.i32Const(p);
          return 32;
        }
        const id = scope.signalByName.get(expr.name);
        if (id !== undefined) {
          const sig = this.ir.signals[id]!;
          em.i32Const(this.sigCurrAddr(id));
          em.i32Load();
          this.emitMask(em, sig.mask);
          return sig.width;
        }
        em.i32Const(0);
        return 1;
      }

      case "index": {
        const tw = this.emitExpr(em, expr.target, scope);
        const lTgt = em.allocLocal();
        em.localSet(lTgt);

        this.emitExpr(em, expr.index, scope);
        const lsb =
          expr.target.kind === "identifier"
            ? (this.ir.signals[scope.signalByName.get(expr.target.name) ?? -1]?.lsbOffset ?? 0)
            : 0;
        if (lsb !== 0) {
          em.i32Const(lsb);
          em.op(OP_I32_SUB);
        }
        const lIdx = em.allocLocal();
        em.localSet(lIdx);

        // select((tgt >>> idx) & 1, 0, idx < tw)
        em.localGet(lTgt);
        em.localGet(lIdx);
        em.op(OP_I32_SHR_U);
        em.i32Const(1);
        em.op(OP_I32_AND);
        em.i32Const(0);
        em.localGet(lIdx);
        em.i32Const(tw);
        em.op(OP_I32_LT_U);
        em.op(OP_SELECT);
        return 1;
      }

      case "slice": {
        this.emitExpr(em, expr.target, scope);
        const m = evalStaticInt(expr.msb, scope.params) ?? 0;
        const l = evalStaticInt(expr.lsb, scope.params) ?? 0;
        const baseLsb =
          expr.target.kind === "identifier"
            ? (this.ir.signals[scope.signalByName.get(expr.target.name) ?? -1]?.lsbOffset ?? 0)
            : 0;
        const lo = Math.min(m, l) - baseLsb;
        const hi = Math.max(m, l) - baseLsb;
        const w = Math.min(32, hi - lo + 1);
        if (lo > 0) {
          em.i32Const(lo);
          em.op(OP_I32_SHR_U);
        }
        this.emitMask(em, widthMask(w));
        return w;
      }

      case "unary": {
        const w = this.emitExpr(em, expr.operand, scope);
        const mask = widthMask(w);
        switch (expr.op) {
          case "+":
            return w;
          case "-": {
            const lTmp = em.allocLocal();
            em.localSet(lTmp);
            em.i32Const(0);
            em.localGet(lTmp);
            em.op(OP_I32_SUB);
            this.emitMask(em, mask);
            return w;
          }
          case "~":
            em.i32Const(-1);
            em.op(OP_I32_XOR);
            this.emitMask(em, mask);
            return w;
          case "!":
            em.op(OP_I32_EQZ);
            return 1;
          case "&":
            em.i32Const(mask);
            em.op(OP_I32_EQ);
            return 1;
          case "~&":
            em.i32Const(mask);
            em.op(OP_I32_NE);
            return 1;
          case "|":
            em.i32Const(0);
            em.op(OP_I32_NE);
            return 1;
          case "~|":
            em.op(OP_I32_EQZ);
            return 1;
          case "^":
          case "~^":
          case "^~": {
            const lx = em.allocLocal();
            em.localSet(lx);
            for (const sh of [16, 8, 4, 2, 1]) {
              em.localGet(lx);
              em.localGet(lx);
              em.i32Const(sh);
              em.op(OP_I32_SHR_U);
              em.op(OP_I32_XOR);
              em.localSet(lx);
            }
            em.localGet(lx);
            em.i32Const(1);
            em.op(OP_I32_AND);
            if (expr.op !== "^") {
              em.i32Const(1);
              em.op(OP_I32_XOR);
            }
            return 1;
          }
        }
        return w;
      }

      case "binary": {
        const lw = getExprWidth(expr.left, scope, this.ir.signals);
        const rw = getExprWidth(expr.right, scope, this.ir.signals);
        const w = Math.max(lw, rw);
        const mask = widthMask(w);

        switch (expr.op) {
          case "&":
            this.emitExpr(em, expr.left, scope);
            this.emitExpr(em, expr.right, scope);
            em.op(OP_I32_AND);
            this.emitMask(em, mask);
            return w;
          case "|":
            this.emitExpr(em, expr.left, scope);
            this.emitExpr(em, expr.right, scope);
            em.op(OP_I32_OR);
            this.emitMask(em, mask);
            return w;
          case "^":
            this.emitExpr(em, expr.left, scope);
            this.emitExpr(em, expr.right, scope);
            em.op(OP_I32_XOR);
            this.emitMask(em, mask);
            return w;
          case "~^":
          case "^~":
            this.emitExpr(em, expr.left, scope);
            this.emitExpr(em, expr.right, scope);
            em.op(OP_I32_XOR);
            em.i32Const(mask);
            em.op(OP_I32_XOR);
            return w;
          case "+":
            this.emitExpr(em, expr.left, scope);
            this.emitExpr(em, expr.right, scope);
            em.op(OP_I32_ADD);
            this.emitMask(em, mask);
            return w;
          case "-":
            this.emitExpr(em, expr.left, scope);
            this.emitExpr(em, expr.right, scope);
            em.op(OP_I32_SUB);
            this.emitMask(em, mask);
            return w;
          case "*":
            this.emitExpr(em, expr.left, scope);
            this.emitExpr(em, expr.right, scope);
            em.op(OP_I32_MUL);
            this.emitMask(em, mask);
            return w;
          case "/":
          case "%": {
            const ll = em.allocLocal();
            const lr = em.allocLocal();
            this.emitExpr(em, expr.left, scope);
            em.localSet(ll);
            this.emitExpr(em, expr.right, scope);
            em.localSet(lr);
            em.localGet(lr);
            em.i32Const(0);
            em.op(OP_I32_NE);
            em.ifI32();
            em.localGet(ll);
            em.localGet(lr);
            em.op(expr.op === "/" ? OP_I32_DIV_U : OP_I32_REM_U);
            em.elseOp();
            em.i32Const(0);
            em.end();
            this.emitMask(em, mask);
            return w;
          }
          case "&&":
            this.emitExpr(em, expr.left, scope);
            em.i32Const(0);
            em.op(OP_I32_NE);
            this.emitExpr(em, expr.right, scope);
            em.i32Const(0);
            em.op(OP_I32_NE);
            em.op(OP_I32_AND);
            return 1;
          case "||":
            this.emitExpr(em, expr.left, scope);
            this.emitExpr(em, expr.right, scope);
            em.op(OP_I32_OR);
            em.i32Const(0);
            em.op(OP_I32_NE);
            return 1;
          case "==":
          case "===":
            this.emitExpr(em, expr.left, scope);
            this.emitExpr(em, expr.right, scope);
            em.op(OP_I32_EQ);
            return 1;
          case "!=":
          case "!==":
            this.emitExpr(em, expr.left, scope);
            this.emitExpr(em, expr.right, scope);
            em.op(OP_I32_NE);
            return 1;
          case "<":
            this.emitExpr(em, expr.left, scope);
            this.emitExpr(em, expr.right, scope);
            em.op(OP_I32_LT_U);
            return 1;
          case "<=":
            this.emitExpr(em, expr.left, scope);
            this.emitExpr(em, expr.right, scope);
            em.op(OP_I32_LE_U);
            return 1;
          case ">":
            this.emitExpr(em, expr.left, scope);
            this.emitExpr(em, expr.right, scope);
            em.op(OP_I32_GT_U);
            return 1;
          case ">=":
            this.emitExpr(em, expr.left, scope);
            this.emitExpr(em, expr.right, scope);
            em.op(OP_I32_GE_U);
            return 1;
          case "<<":
          case "<<<":
          case ">>":
          case ">>>": {
            const ll = em.allocLocal();
            const lr = em.allocLocal();
            const actLw = this.emitExpr(em, expr.left, scope);
            em.localSet(ll);
            this.emitExpr(em, expr.right, scope);
            em.localSet(lr);
            em.localGet(ll);
            em.localGet(lr);
            em.op(expr.op === "<<" || expr.op === "<<<" ? OP_I32_SHL : OP_I32_SHR_U);
            this.emitMask(em, widthMask(actLw));
            em.i32Const(0);
            em.localGet(lr);
            em.i32Const(actLw);
            em.op(OP_I32_LT_U);
            em.op(OP_SELECT);
            return actLw;
          }
        }
        return w;
      }

      case "ternary": {
        const w = Math.max(
          getExprWidth(expr.consequent, scope, this.ir.signals),
          getExprWidth(expr.alternate, scope, this.ir.signals),
        );
        const mask = widthMask(w);
        this.emitExpr(em, expr.consequent, scope);
        this.emitMask(em, mask);
        this.emitExpr(em, expr.alternate, scope);
        this.emitMask(em, mask);
        this.emitExpr(em, expr.condition, scope);
        em.i32Const(0);
        em.op(OP_I32_NE);
        em.op(OP_SELECT);
        return w;
      }

      case "concat": {
        let totalW = 0;
        em.i32Const(0);
        for (const el of expr.elements) {
          const elVal = em.allocLocal();
          const elW = this.emitExpr(em, el, scope);
          this.emitMask(em, widthMask(elW));
          em.localSet(elVal);
          em.i32Const(elW);
          em.op(OP_I32_SHL);
          em.localGet(elVal);
          em.op(OP_I32_OR);
          totalW = Math.min(32, totalW + elW);
        }
        this.emitMask(em, widthMask(totalW));
        return Math.max(1, totalW);
      }

      case "replicate": {
        const count = evalStaticInt(expr.count, scope.params) ?? 0;
        if (count === 0) {
          em.i32Const(0);
          return 1;
        }
        let innerW = 0;
        const innerLocal = em.allocLocal();
        em.i32Const(0);
        for (const el of expr.elements) {
          const elVal = em.allocLocal();
          const elW = this.emitExpr(em, el, scope);
          this.emitMask(em, widthMask(elW));
          em.localSet(elVal);
          em.i32Const(elW);
          em.op(OP_I32_SHL);
          em.localGet(elVal);
          em.op(OP_I32_OR);
          innerW = Math.min(32, innerW + elW);
        }
        em.localSet(innerLocal);
        em.i32Const(0);
        for (let i = 0; i < count; i++) {
          if (innerW > 0) {
            em.i32Const(innerW);
            em.op(OP_I32_SHL);
          }
          em.localGet(innerLocal);
          em.op(OP_I32_OR);
        }
        const totalW = Math.min(32, Math.max(1, count * innerW));
        this.emitMask(em, widthMask(totalW));
        return totalW;
      }

      case "member":
        return this.emitExpr(em, expr.target, scope);

      case "call":
        em.i32Const(0);
        return 1;
    }
  }

  private emitStoreLValueFromLocal(
    em: WasmFuncEmitter,
    lhs: VerilogExpr,
    valLocal: number,
    scope: FlatScope,
    useNextBuffer: boolean,
  ): void {
    const addrOf = (sigId: number): number => (useNextBuffer ? this.sigNextAddr(sigId) : this.sigCurrAddr(sigId));

    if (lhs.kind === "identifier") {
      const id = scope.signalByName.get(lhs.name);
      if (id === undefined) return;
      const sig = this.ir.signals[id]!;
      em.i32Const(addrOf(id));
      em.localGet(valLocal);
      this.emitMask(em, sig.mask);
      em.i32Store();
      return;
    }

    if (lhs.kind === "index" && lhs.target.kind === "identifier") {
      const id = scope.signalByName.get(lhs.target.name);
      if (id === undefined) return;
      const sig = this.ir.signals[id]!;
      const idxLocal = em.allocLocal();
      this.emitExpr(em, lhs.index, scope);
      if (sig.lsbOffset !== 0) {
        em.i32Const(sig.lsbOffset);
        em.op(OP_I32_SUB);
      }
      em.localSet(idxLocal);

      em.localGet(idxLocal);
      em.i32Const(sig.width);
      em.op(OP_I32_LT_U);
      em.ifVoid();

      em.i32Const(addrOf(id));
      // old & ~(1 << idx)
      em.i32Const(addrOf(id));
      em.i32Load();
      em.i32Const(1);
      em.localGet(idxLocal);
      em.op(OP_I32_SHL);
      em.i32Const(-1);
      em.op(OP_I32_XOR);
      em.op(OP_I32_AND);
      // | ((val & 1) << idx)
      em.localGet(valLocal);
      em.i32Const(1);
      em.op(OP_I32_AND);
      em.localGet(idxLocal);
      em.op(OP_I32_SHL);
      em.op(OP_I32_OR);
      this.emitMask(em, sig.mask);
      em.i32Store();

      em.end();
      return;
    }

    if (lhs.kind === "slice" && lhs.target.kind === "identifier") {
      const id = scope.signalByName.get(lhs.target.name);
      if (id === undefined) return;
      const sig = this.ir.signals[id]!;
      const m = evalStaticInt(lhs.msb, scope.params) ?? 0;
      const l = evalStaticInt(lhs.lsb, scope.params) ?? 0;
      const lo = Math.min(m, l) - sig.lsbOffset;
      const hi = Math.max(m, l) - sig.lsbOffset;
      const sliceW = Math.max(1, hi - lo + 1);
      const sliceMask = widthMask(sliceW);
      const shiftedClear = ~((sliceMask << lo) >>> 0) >>> 0;

      em.i32Const(addrOf(id));
      em.i32Const(addrOf(id));
      em.i32Load();
      em.i32Const(shiftedClear);
      em.op(OP_I32_AND);
      em.localGet(valLocal);
      this.emitMask(em, sliceMask);
      if (lo > 0) {
        em.i32Const(lo);
        em.op(OP_I32_SHL);
      }
      em.op(OP_I32_OR);
      this.emitMask(em, sig.mask);
      em.i32Store();
      return;
    }

    if (lhs.kind === "concat") {
      let bitOff = 0;
      for (let i = lhs.elements.length - 1; i >= 0; i--) {
        const el = lhs.elements[i]!;
        const elW = getLValueWidth(el, scope, this.ir.signals);
        const subLocal = em.allocLocal();
        em.localGet(valLocal);
        if (bitOff > 0) {
          em.i32Const(bitOff);
          em.op(OP_I32_SHR_U);
        }
        this.emitMask(em, widthMask(elW));
        em.localSet(subLocal);
        this.emitStoreLValueFromLocal(em, el, subLocal, scope, useNextBuffer);
        bitOff += elW;
      }
    }
  }

  private emitStmt(em: WasmFuncEmitter, stmt: VerilogStmt, scope: FlatScope, inSequential: boolean): void {
    switch (stmt.kind) {
      case "empty":
        return;
      case "block":
        for (const s of stmt.statements) this.emitStmt(em, s, scope, inSequential);
        return;
      case "blocking_assign": {
        const lVal = em.allocLocal();
        this.emitExpr(em, stmt.rhs, scope);
        em.localSet(lVal);
        this.emitStoreLValueFromLocal(em, stmt.lhs, lVal, scope, false);
        if (inSequential) {
          this.emitStoreLValueFromLocal(em, stmt.lhs, lVal, scope, true);
        }
        return;
      }
      case "nonblocking_assign": {
        const lVal = em.allocLocal();
        this.emitExpr(em, stmt.rhs, scope);
        em.localSet(lVal);
        this.emitStoreLValueFromLocal(em, stmt.lhs, lVal, scope, inSequential);
        return;
      }
      case "if": {
        this.emitExpr(em, stmt.condition, scope);
        em.i32Const(0);
        em.op(OP_I32_NE);
        em.ifVoid();
        this.emitStmt(em, stmt.consequent, scope, inSequential);
        if (stmt.alternate) {
          em.elseOp();
          this.emitStmt(em, stmt.alternate, scope, inSequential);
        }
        em.end();
        return;
      }
      case "case": {
        const lSel = em.allocLocal();
        this.emitExpr(em, stmt.expression, scope);
        em.localSet(lSel);

        let defaultItem: (typeof stmt.items)[number] | undefined;
        const branches: Array<(typeof stmt.items)[number]> = [];
        for (const ci of stmt.items) {
          if (ci.isDefault) defaultItem = ci;
          else branches.push(ci);
        }

        const emitCaseChain = (idx: number): void => {
          if (idx >= branches.length) {
            if (defaultItem) this.emitStmt(em, defaultItem.statement, scope, inSequential);
            return;
          }
          const br = branches[idx]!;
          if (br.patterns.length === 0) {
            emitCaseChain(idx + 1);
            return;
          }
          for (let pIdx = 0; pIdx < br.patterns.length; pIdx++) {
            em.localGet(lSel);
            this.emitExpr(em, br.patterns[pIdx]!, scope);
            em.op(OP_I32_EQ);
            if (pIdx > 0) em.op(OP_I32_OR);
          }
          em.ifVoid();
          this.emitStmt(em, br.statement, scope, inSequential);
          em.elseOp();
          emitCaseChain(idx + 1);
          em.end();
        };

        emitCaseChain(0);
        return;
      }
      case "for":
        return;
    }
  }

  private emitCombNode(em: WasmFuncEmitter, node: CombNode): void {
    switch (node.kind) {
      case "assign": {
        const lVal = em.allocLocal();
        this.emitExpr(em, node.rhs, node.scope);
        em.localSet(lVal);
        this.emitStoreLValueFromLocal(em, node.lhs, lVal, node.scope, false);
        return;
      }
      case "gate": {
        const outExpr = node.item.ports[0];
        if (!outExpr) return;
        const inputs = node.item.ports.slice(1);
        const lVal = em.allocLocal();
        const emitIn1 = (idx: number): void => {
          const p = inputs[idx];
          if (p) {
            this.emitExpr(em, p, node.scope);
            em.i32Const(1);
            em.op(OP_I32_AND);
          } else {
            em.i32Const(0);
          }
        };
        const gt = node.item.gateType;
        if (gt === "buf") {
          emitIn1(0);
        } else if (gt === "not") {
          emitIn1(0);
          em.i32Const(1);
          em.op(OP_I32_XOR);
        } else if (gt === "bufif1" || gt === "bufif0" || gt === "notif1" || gt === "notif0") {
          emitIn1(0);
          if (gt === "notif1" || gt === "notif0") {
            em.i32Const(1);
            em.op(OP_I32_XOR);
          }
          em.i32Const(0);
          emitIn1(1);
          if (gt === "bufif0" || gt === "notif0") {
            em.op(OP_I32_EQZ);
          }
          em.op(OP_SELECT);
        } else {
          emitIn1(0);
          for (let i = 1; i < inputs.length; i++) {
            emitIn1(i);
            if (gt === "and" || gt === "nand") em.op(OP_I32_AND);
            else if (gt === "or" || gt === "nor") em.op(OP_I32_OR);
            else em.op(OP_I32_XOR);
          }
          if (gt === "nand" || gt === "nor" || gt === "xnor") {
            em.i32Const(1);
            em.op(OP_I32_XOR);
          }
        }
        em.localSet(lVal);
        this.emitStoreLValueFromLocal(em, outExpr, lVal, node.scope, false);
        return;
      }
      case "always_comb":
        this.emitStmt(em, node.item.body, node.scope, false);
        return;
      case "port_in": {
        const sig = this.ir.signals[node.childSigId]!;
        em.i32Const(this.sigCurrAddr(node.childSigId));
        this.emitExpr(em, node.parentExpr, node.parentScope);
        this.emitMask(em, sig.mask);
        em.i32Store();
        return;
      }
      case "port_out": {
        const lVal = em.allocLocal();
        const childSig = this.ir.signals[node.childSigId]!;
        em.i32Const(this.sigCurrAddr(node.childSigId));
        em.i32Load();
        this.emitMask(em, childSig.mask);
        em.localSet(lVal);
        this.emitStoreLValueFromLocal(em, node.parentLhs, lVal, node.parentScope, false);
        return;
      }
    }
  }

  compile(): Uint8Array {
    // Function 0: reset()
    const resetFn = new WasmFuncEmitter();
    for (const sig of this.ir.signals) {
      resetFn.i32Const(this.sigCurrAddr(sig.id));
      resetFn.i32Const(sig.initVal);
      resetFn.i32Store();
      resetFn.i32Const(this.sigPrevAddr(sig.id));
      resetFn.i32Const(sig.initVal);
      resetFn.i32Store();
      resetFn.i32Const(this.sigNextAddr(sig.id));
      resetFn.i32Const(sig.initVal);
      resetFn.i32Store();
    }
    for (const init of this.ir.initNodes) {
      this.emitStmt(resetFn, init.stmt, init.scope, false);
    }
    // Sync prev with curr after initial blocks
    for (const sig of this.ir.signals) {
      resetFn.i32Const(this.sigPrevAddr(sig.id));
      resetFn.i32Const(this.sigCurrAddr(sig.id));
      resetFn.i32Load();
      resetFn.i32Store();
    }
    resetFn.call(2); // eval_comb()

    // Function 1: snapshot_prev()
    const snapFn = new WasmFuncEmitter();
    for (const sig of this.ir.signals) {
      snapFn.i32Const(this.sigPrevAddr(sig.id));
      snapFn.i32Const(this.sigCurrAddr(sig.id));
      snapFn.i32Load();
      snapFn.i32Store();
    }

    // Function 2: eval_comb()
    const combFn = new WasmFuncEmitter();
    if (!this.ir.hasCombCycle) {
      for (const level of this.ir.combLevels) {
        for (const nIdx of level) {
          this.emitCombNode(combFn, this.ir.combNodes[nIdx]!);
        }
      }
    } else {
      const lIter = combFn.allocLocal();
      const lChanged = combFn.allocLocal();
      const oldLocals = this.ir.signals.map(() => combFn.allocLocal());

      combFn.i32Const(0);
      combFn.localSet(lIter);
      combFn.blockVoid();
      combFn.loopVoid();

      for (const sig of this.ir.signals) {
        combFn.i32Const(this.sigCurrAddr(sig.id));
        combFn.i32Load();
        combFn.localSet(oldLocals[sig.id]!);
      }

      for (const level of this.ir.combLevels) {
        for (const nIdx of level) {
          this.emitCombNode(combFn, this.ir.combNodes[nIdx]!);
        }
      }

      combFn.i32Const(0);
      combFn.localSet(lChanged);
      for (const sig of this.ir.signals) {
        combFn.localGet(lChanged);
        combFn.i32Const(this.sigCurrAddr(sig.id));
        combFn.i32Load();
        combFn.localGet(oldLocals[sig.id]!);
        combFn.op(OP_I32_NE);
        combFn.op(OP_I32_OR);
        combFn.localSet(lChanged);
      }

      combFn.localGet(lIter);
      combFn.i32Const(1);
      combFn.op(OP_I32_ADD);
      combFn.localTee(lIter);
      combFn.i32Const(64);
      combFn.op(OP_I32_LT_U);
      combFn.localGet(lChanged);
      combFn.op(OP_I32_AND);
      combFn.brIf(0);

      combFn.end(); // loop
      combFn.end(); // block
    }

    // Function 3: eval_seq()
    const seqFn = new WasmFuncEmitter();
    if (this.ir.seqNodes.length > 0) {
      const allSeqWrites = new Set<number>();
      for (const sn of this.ir.seqNodes) {
        for (const w of sn.writes) allSeqWrites.add(w);
      }
      // Copy curr -> next for all seq-written signals
      for (const wId of allSeqWrites) {
        seqFn.i32Const(this.sigNextAddr(wId));
        seqFn.i32Const(this.sigCurrAddr(wId));
        seqFn.i32Load();
        seqFn.i32Store();
      }

      for (const sn of this.ir.seqNodes) {
        const edgeSens = sn.item.sensitivity.filter((s) => s.kind === "posedge" || s.kind === "negedge");
        if (edgeSens.length === 0) continue;

        let condCount = 0;
        for (const sens of edgeSens) {
          const sigId = sn.scope.signalByName.get(sens.signal);
          if (sigId === undefined) continue;
          // prevBit == 0 && currBit == 1 (posedge) OR prevBit == 1 && currBit == 0 (negedge)
          seqFn.i32Const(this.sigPrevAddr(sigId));
          seqFn.i32Load();
          seqFn.i32Const(1);
          seqFn.op(OP_I32_AND);
          seqFn.i32Const(sens.kind === "posedge" ? 0 : 1);
          seqFn.op(OP_I32_EQ);

          seqFn.i32Const(this.sigCurrAddr(sigId));
          seqFn.i32Load();
          seqFn.i32Const(1);
          seqFn.op(OP_I32_AND);
          seqFn.i32Const(sens.kind === "posedge" ? 1 : 0);
          seqFn.op(OP_I32_EQ);

          seqFn.op(OP_I32_AND);
          if (condCount > 0) seqFn.op(OP_I32_OR);
          condCount += 1;
        }
        if (condCount === 0) continue;

        seqFn.ifVoid();
        this.emitStmt(seqFn, sn.item.body, sn.scope, true);
        seqFn.end();
      }

      // Commit NBA staging buffer next -> curr
      for (const wId of allSeqWrites) {
        seqFn.i32Const(this.sigCurrAddr(wId));
        seqFn.i32Const(this.sigNextAddr(wId));
        seqFn.i32Load();
        seqFn.i32Store();
      }
    }

    // Function 4: step() -> eval_seq(); eval_comb();
    const stepFn = new WasmFuncEmitter();
    stepFn.call(3);
    stepFn.call(2);

    // Build WebAssembly 1.0 module binary
    const bytes: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

    // Section 1: Type (1 type: () -> ())
    const typePayload: number[] = [];
    pushULEB128(typePayload, 1);
    typePayload.push(0x60, 0x00, 0x00);
    bytes.push(...makeSection(1, typePayload));

    // Section 3: Function (5 functions, all type 0)
    const funcPayload: number[] = [];
    pushULEB128(funcPayload, 5);
    funcPayload.push(0, 0, 0, 0, 0);
    bytes.push(...makeSection(3, funcPayload));

    // Section 5: Memory (1 memory, initial pages)
    const pages = Math.max(1, Math.ceil((Math.max(1, this.ir.signals.length) * 12) / 65536));
    const memPayload: number[] = [];
    pushULEB128(memPayload, 1);
    memPayload.push(0x00); // min only
    pushULEB128(memPayload, pages);
    bytes.push(...makeSection(5, memPayload));

    // Section 7: Export
    const exportsList: Array<{ name: string; kind: number; index: number }> = [
      { name: "memory", kind: 0x02, index: 0 },
      { name: "reset", kind: 0x00, index: 0 },
      { name: "snapshot_prev", kind: 0x00, index: 1 },
      { name: "eval_comb", kind: 0x00, index: 2 },
      { name: "eval_seq", kind: 0x00, index: 3 },
      { name: "step", kind: 0x00, index: 4 },
    ];
    const exportPayload: number[] = [];
    pushULEB128(exportPayload, exportsList.length);
    for (const ex of exportsList) {
      pushAscii(exportPayload, ex.name);
      exportPayload.push(ex.kind);
      pushULEB128(exportPayload, ex.index);
    }
    bytes.push(...makeSection(7, exportPayload));

    // Section 10: Code
    const bodies = [resetFn.finalize(), snapFn.finalize(), combFn.finalize(), seqFn.finalize(), stepFn.finalize()];
    const codePayload: number[] = [];
    pushULEB128(codePayload, bodies.length);
    for (const b of bodies) {
      for (const byte of b) codePayload.push(byte);
    }
    bytes.push(...makeSection(10, codePayload));

    return new Uint8Array(bytes);
  }
}

/**
 * Directly emits a valid WebAssembly 1.0 binary for 2-state levelized
 * combinational + sequential Verilog simulation over linear memory.
 */
export function emitVerilogWasmBytes(design: VerilogDesign, options?: WasmCodegenOptions): WasmEmitResult {
  const ir = flattenForCodegen(design, options?.topModule);
  const compiler = new WasmKernelCompiler(ir);
  const wasmBytes = compiler.compile();

  const signalMap = new Map<string, number>();
  const signalWidths = new Map<string, number>();
  for (const sig of ir.signals) {
    signalMap.set(sig.name, sig.id * 4);
    signalWidths.set(sig.name, sig.width);
  }
  return { wasmBytes, signalMap, signalWidths };
}

interface WasmExports {
  memory: WebAssembly.Memory;
  reset: () => void;
  snapshot_prev: () => void;
  eval_comb: () => void;
  eval_seq: () => void;
  step: () => void;
}

/**
 * Emits WebAssembly 1.0 bytecode for the design, instantiates it via
 * `WebAssembly.instantiate`, and returns a live `WasmVerilogInstance`.
 */
export async function compileVerilogToWasm(
  design: VerilogDesign,
  options?: WasmCodegenOptions,
): Promise<WasmVerilogInstance> {
  const ir = flattenForCodegen(design, options?.topModule);
  const compiler = new WasmKernelCompiler(ir);
  const wasmBytes = compiler.compile();

  const signalMap = new Map<string, number>();
  const signalWidths = new Map<string, number>();
  for (const sig of ir.signals) {
    signalMap.set(sig.name, sig.id * 4);
    signalWidths.set(sig.name, sig.width);
  }

  const wasmBuffer = new Uint8Array(wasmBytes);
  const instantiated = await WebAssembly.instantiate(wasmBuffer);
  const exports = instantiated.instance.exports as unknown as WasmExports;

  const readSlot = (byteOffset: number): number => {
    const view = new Uint32Array(exports.memory.buffer);
    return (view[byteOffset >>> 2] ?? 0) >>> 0;
  };

  const writeSlot = (byteOffset: number, value: number, width: number): void => {
    const view = new Uint32Array(exports.memory.buffer);
    view[byteOffset >>> 2] = (value & widthMask(width)) >>> 0;
  };

  exports.reset();

  return {
    topModuleName: ir.topModuleName,
    wasmBytes,
    memory: exports.memory,
    signalMap,
    signalWidths,
    step(inputs: Record<string, number> = {}): Record<string, number> {
      exports.snapshot_prev();
      for (const [name, val] of Object.entries(inputs)) {
        const offset = signalMap.get(name);
        if (offset !== undefined) {
          const w = signalWidths.get(name) ?? 32;
          writeSlot(offset, val, w);
        }
      }
      exports.step();
      const out: Record<string, number> = {};
      for (const sig of ir.signals) {
        if (sig.isTop) {
          out[sig.name] = readSlot(sig.id * 4);
        }
      }
      return out;
    },
    getSignal(name: string): number {
      const offset = signalMap.get(name);
      if (offset === undefined) return 0;
      return readSlot(offset);
    },
    reset(): void {
      exports.reset();
    },
  };
}

// ── WGSL Compute Shader Codegen ────────────────────────────────────────────

class WgslEmitter {
  private readonly ir: FlattenedKernelIR;
  private tempCounter = 0;

  constructor(ir: FlattenedKernelIR) {
    this.ir = ir;
  }

  private fresh(prefix: string): string {
    this.tempCounter += 1;
    return `${prefix}_${this.tempCounter}`;
  }

  private maskExpr(exprStr: string, width: number): string {
    if (width >= 32) return exprStr;
    return `((${exprStr}) & ${widthMask(width)}u)`;
  }

  private emitExpr(expr: VerilogExpr, scope: FlatScope): { code: string; width: number } {
    switch (expr.kind) {
      case "number": {
        const vec = LogicVector.fromSizedLiteral(expr.base ?? "d", expr.digits, expr.width);
        const w = Math.min(32, vec.width);
        let val = 0;
        for (let i = 0; i < w; i++) {
          if (vec.bitAt(i) === "1") val = (val | (1 << i)) >>> 0;
        }
        return { code: `${val}u`, width: w };
      }
      case "identifier": {
        const p = scope.params.get(expr.name);
        if (p !== undefined) return { code: `${p >>> 0}u`, width: 32 };
        const id = scope.signalByName.get(expr.name);
        if (id !== undefined) {
          const sig = this.ir.signals[id]!;
          return { code: this.maskExpr(`sig[${id}u]`, sig.width), width: sig.width };
        }
        return { code: "0u", width: 1 };
      }
      case "index": {
        const tgt = this.emitExpr(expr.target, scope);
        const idx = this.emitExpr(expr.index, scope);
        const lsb =
          expr.target.kind === "identifier"
            ? (this.ir.signals[scope.signalByName.get(expr.target.name) ?? -1]?.lsbOffset ?? 0)
            : 0;
        const idxAdj = lsb === 0 ? idx.code : `(${idx.code} - ${lsb}u)`;
        return {
          code: `select(0u, ((${tgt.code} >> ${idxAdj}) & 1u), ${idxAdj} < ${tgt.width}u)`,
          width: 1,
        };
      }
      case "slice": {
        const tgt = this.emitExpr(expr.target, scope);
        const m = evalStaticInt(expr.msb, scope.params) ?? 0;
        const l = evalStaticInt(expr.lsb, scope.params) ?? 0;
        const baseLsb =
          expr.target.kind === "identifier"
            ? (this.ir.signals[scope.signalByName.get(expr.target.name) ?? -1]?.lsbOffset ?? 0)
            : 0;
        const lo = Math.min(m, l) - baseLsb;
        const hi = Math.max(m, l) - baseLsb;
        const w = Math.min(32, hi - lo + 1);
        const shifted = lo > 0 ? `(${tgt.code} >> ${lo}u)` : tgt.code;
        return { code: this.maskExpr(shifted, w), width: w };
      }
      case "unary": {
        const op = this.emitExpr(expr.operand, scope);
        const mask = widthMask(op.width);
        switch (expr.op) {
          case "+":
            return op;
          case "-":
            return { code: this.maskExpr(`(0u - ${op.code})`, op.width), width: op.width };
          case "~":
            return { code: this.maskExpr(`(~(${op.code}))`, op.width), width: op.width };
          case "!":
            return { code: `select(0u, 1u, (${op.code}) == 0u)`, width: 1 };
          case "&":
            return { code: `select(0u, 1u, (${op.code}) == ${mask}u)`, width: 1 };
          case "~&":
            return { code: `select(0u, 1u, (${op.code}) != ${mask}u)`, width: 1 };
          case "|":
            return { code: `select(0u, 1u, (${op.code}) != 0u)`, width: 1 };
          case "~|":
            return { code: `select(0u, 1u, (${op.code}) == 0u)`, width: 1 };
          case "^":
            return { code: `(countOneBits(${op.code}) & 1u)`, width: 1 };
          case "~^":
          case "^~":
            return { code: `((countOneBits(${op.code}) & 1u) ^ 1u)`, width: 1 };
        }
        return op;
      }
      case "binary": {
        const l = this.emitExpr(expr.left, scope);
        const r = this.emitExpr(expr.right, scope);
        const w = Math.max(l.width, r.width);
        switch (expr.op) {
          case "&":
          case "|":
          case "^":
            return { code: this.maskExpr(`(${l.code} ${expr.op} ${r.code})`, w), width: w };
          case "~^":
          case "^~":
            return { code: this.maskExpr(`(~(${l.code} ^ ${r.code}))`, w), width: w };
          case "+":
          case "-":
          case "*":
            return { code: this.maskExpr(`(${l.code} ${expr.op} ${r.code})`, w), width: w };
          case "/":
          case "%":
            return {
              code: this.maskExpr(`select(0u, (${l.code} ${expr.op} max(${r.code}, 1u)), ${r.code} != 0u)`, w),
              width: w,
            };
          case "&&":
            return { code: `select(0u, 1u, (${l.code} != 0u) && (${r.code} != 0u))`, width: 1 };
          case "||":
            return { code: `select(0u, 1u, (${l.code} != 0u) || (${r.code} != 0u))`, width: 1 };
          case "==":
          case "===":
            return { code: `select(0u, 1u, ${l.code} == ${r.code})`, width: 1 };
          case "!=":
          case "!==":
            return { code: `select(0u, 1u, ${l.code} != ${r.code})`, width: 1 };
          case "<":
          case "<=":
          case ">":
          case ">=":
            return { code: `select(0u, 1u, ${l.code} ${expr.op} ${r.code})`, width: 1 };
          case "<<":
          case "<<<":
            return {
              code: this.maskExpr(`select(0u, (${l.code} << min(${r.code}, 31u)), ${r.code} < ${l.width}u)`, l.width),
              width: l.width,
            };
          case ">>":
          case ">>>":
            return {
              code: this.maskExpr(`select(0u, (${l.code} >> min(${r.code}, 31u)), ${r.code} < ${l.width}u)`, l.width),
              width: l.width,
            };
        }
        return l;
      }
      case "ternary": {
        const c = this.emitExpr(expr.condition, scope);
        const t = this.emitExpr(expr.consequent, scope);
        const f = this.emitExpr(expr.alternate, scope);
        const w = Math.max(t.width, f.width);
        return {
          code: this.maskExpr(`select(${f.code}, ${t.code}, (${c.code}) != 0u)`, w),
          width: w,
        };
      }
      case "concat": {
        let totalW = 0;
        let acc = "0u";
        for (const el of expr.elements) {
          const ev = this.emitExpr(el, scope);
          acc = `((${acc} << ${ev.width}u) | ${this.maskExpr(ev.code, ev.width)})`;
          totalW = Math.min(32, totalW + ev.width);
        }
        return { code: this.maskExpr(acc, Math.max(1, totalW)), width: Math.max(1, totalW) };
      }
      case "replicate": {
        const count = evalStaticInt(expr.count, scope.params) ?? 0;
        if (count === 0) return { code: "0u", width: 1 };
        let innerW = 0;
        let inner = "0u";
        for (const el of expr.elements) {
          const ev = this.emitExpr(el, scope);
          inner = `((${inner} << ${ev.width}u) | ${this.maskExpr(ev.code, ev.width)})`;
          innerW = Math.min(32, innerW + ev.width);
        }
        let acc = "0u";
        for (let i = 0; i < count; i++) {
          acc = `((${acc} << ${innerW}u) | ${inner})`;
        }
        const totalW = Math.min(32, Math.max(1, count * innerW));
        return { code: this.maskExpr(acc, totalW), width: totalW };
      }
      case "member":
        return this.emitExpr(expr.target, scope);
      case "call":
        return { code: "0u", width: 1 };
    }
  }

  private emitAssignLValue(
    lines: string[],
    indent: string,
    lhs: VerilogExpr,
    valExpr: string,
    scope: FlatScope,
    targetArr: "sig" | "next_sig",
  ): void {
    if (lhs.kind === "identifier") {
      const id = scope.signalByName.get(lhs.name);
      if (id === undefined) return;
      const sig = this.ir.signals[id]!;
      lines.push(`${indent}${targetArr}[${id}u] = ${this.maskExpr(valExpr, sig.width)};`);
      return;
    }
    if (lhs.kind === "index" && lhs.target.kind === "identifier") {
      const id = scope.signalByName.get(lhs.target.name);
      if (id === undefined) return;
      const sig = this.ir.signals[id]!;
      const idx = this.emitExpr(lhs.index, scope);
      const pos = sig.lsbOffset === 0 ? idx.code : `(${idx.code} - ${sig.lsbOffset}u)`;
      const posVar = this.fresh("pos");
      lines.push(`${indent}let ${posVar} : u32 = ${pos};`);
      lines.push(`${indent}if (${posVar} < ${sig.width}u) {`);
      lines.push(
        `${indent}  ${targetArr}[${id}u] = ${this.maskExpr(
          `(${targetArr}[${id}u] & ~(1u << ${posVar})) | (((${valExpr}) & 1u) << ${posVar})`,
          sig.width,
        )};`,
      );
      lines.push(`${indent}}`);
      return;
    }
    if (lhs.kind === "slice" && lhs.target.kind === "identifier") {
      const id = scope.signalByName.get(lhs.target.name);
      if (id === undefined) return;
      const sig = this.ir.signals[id]!;
      const m = evalStaticInt(lhs.msb, scope.params) ?? 0;
      const l = evalStaticInt(lhs.lsb, scope.params) ?? 0;
      const lo = Math.min(m, l) - sig.lsbOffset;
      const hi = Math.max(m, l) - sig.lsbOffset;
      const sliceW = Math.max(1, hi - lo + 1);
      const sliceMask = widthMask(sliceW);
      const clearMask = ~((sliceMask << lo) >>> 0) >>> 0;
      lines.push(
        `${indent}${targetArr}[${id}u] = ${this.maskExpr(
          `(${targetArr}[${id}u] & ${clearMask}u) | (((${valExpr}) & ${sliceMask}u) << ${lo}u)`,
          sig.width,
        )};`,
      );
      return;
    }
    if (lhs.kind === "concat") {
      const tmp = this.fresh("cat");
      lines.push(`${indent}let ${tmp} : u32 = ${valExpr};`);
      let bitOff = 0;
      for (let i = lhs.elements.length - 1; i >= 0; i--) {
        const el = lhs.elements[i]!;
        const elW = getLValueWidth(el, scope, this.ir.signals);
        const slice = bitOff > 0 ? `((${tmp} >> ${bitOff}u) & ${widthMask(elW)}u)` : `(${tmp} & ${widthMask(elW)}u)`;
        this.emitAssignLValue(lines, indent, el, slice, scope, targetArr);
        bitOff += elW;
      }
    }
  }

  private emitStmt(lines: string[], indent: string, stmt: VerilogStmt, scope: FlatScope, inSequential: boolean): void {
    switch (stmt.kind) {
      case "empty":
        return;
      case "block":
        for (const s of stmt.statements) this.emitStmt(lines, indent, s, scope, inSequential);
        return;
      case "blocking_assign": {
        const rhs = this.emitExpr(stmt.rhs, scope);
        const tmp = this.fresh("blk");
        lines.push(`${indent}let ${tmp} : u32 = ${rhs.code};`);
        this.emitAssignLValue(lines, indent, stmt.lhs, tmp, scope, "sig");
        if (inSequential) {
          this.emitAssignLValue(lines, indent, stmt.lhs, tmp, scope, "next_sig");
        }
        return;
      }
      case "nonblocking_assign": {
        const rhs = this.emitExpr(stmt.rhs, scope);
        this.emitAssignLValue(lines, indent, stmt.lhs, rhs.code, scope, inSequential ? "next_sig" : "sig");
        return;
      }
      case "if": {
        const cond = this.emitExpr(stmt.condition, scope);
        lines.push(`${indent}if ((${cond.code}) != 0u) {`);
        this.emitStmt(lines, `${indent}  `, stmt.consequent, scope, inSequential);
        if (stmt.alternate) {
          lines.push(`${indent}} else {`);
          this.emitStmt(lines, `${indent}  `, stmt.alternate, scope, inSequential);
        }
        lines.push(`${indent}}`);
        return;
      }
      case "case": {
        const sel = this.emitExpr(stmt.expression, scope);
        const selVar = this.fresh("cs");
        lines.push(`${indent}let ${selVar} : u32 = ${sel.code};`);
        let defaultItem: (typeof stmt.items)[number] | undefined;
        let first = true;
        for (const ci of stmt.items) {
          if (ci.isDefault) {
            defaultItem = ci;
            continue;
          }
          if (ci.patterns.length === 0) continue;
          const conds = ci.patterns.map((p) => `(${selVar} == ${this.emitExpr(p, scope).code})`).join(" || ");
          lines.push(`${indent}${first ? "if" : "} else if"} (${conds}) {`);
          first = false;
          this.emitStmt(lines, `${indent}  `, ci.statement, scope, inSequential);
        }
        if (defaultItem) {
          if (!first) {
            lines.push(`${indent}} else {`);
            this.emitStmt(lines, `${indent}  `, defaultItem.statement, scope, inSequential);
            lines.push(`${indent}}`);
          } else {
            this.emitStmt(lines, indent, defaultItem.statement, scope, inSequential);
          }
        } else if (!first) {
          lines.push(`${indent}}`);
        }
        return;
      }
      case "for":
        return;
    }
  }

  private emitCombNode(lines: string[], indent: string, node: CombNode): void {
    switch (node.kind) {
      case "assign": {
        const rhs = this.emitExpr(node.rhs, node.scope);
        this.emitAssignLValue(lines, indent, node.lhs, rhs.code, node.scope, "sig");
        return;
      }
      case "gate": {
        const outExpr = node.item.ports[0];
        if (!outExpr) return;
        const ins = node.item.ports.slice(1).map((p) => `(${this.emitExpr(p, node.scope).code} & 1u)`);
        const gt = node.item.gateType;
        let res = "0u";
        if (gt === "buf") res = ins[0] ?? "0u";
        else if (gt === "not") res = `((${ins[0] ?? "0u"}) ^ 1u)`;
        else if (gt === "bufif1") res = `select(0u, ${ins[0] ?? "0u"}, (${ins[1] ?? "0u"}) != 0u)`;
        else if (gt === "bufif0") res = `select(0u, ${ins[0] ?? "0u"}, (${ins[1] ?? "0u"}) == 0u)`;
        else if (gt === "notif1") res = `select(0u, ((${ins[0] ?? "0u"}) ^ 1u), (${ins[1] ?? "0u"}) != 0u)`;
        else if (gt === "notif0") res = `select(0u, ((${ins[0] ?? "0u"}) ^ 1u), (${ins[1] ?? "0u"}) == 0u)`;
        else {
          const op = gt === "and" || gt === "nand" ? "&" : gt === "or" || gt === "nor" ? "|" : "^";
          const combined = ins.length > 0 ? `(${ins.join(` ${op} `)})` : "0u";
          res = gt === "nand" || gt === "nor" || gt === "xnor" ? `(${combined} ^ 1u)` : combined;
        }
        this.emitAssignLValue(lines, indent, outExpr, res, node.scope, "sig");
        return;
      }
      case "always_comb":
        this.emitStmt(lines, indent, node.item.body, node.scope, false);
        return;
      case "port_in": {
        const rhs = this.emitExpr(node.parentExpr, node.parentScope);
        const sig = this.ir.signals[node.childSigId]!;
        lines.push(`${indent}sig[${node.childSigId}u] = ${this.maskExpr(rhs.code, sig.width)};`);
        return;
      }
      case "port_out": {
        const childSig = this.ir.signals[node.childSigId]!;
        const exprCode = this.maskExpr(`sig[${node.childSigId}u]`, childSig.width);
        this.emitAssignLValue(lines, indent, node.parentLhs, exprCode, node.parentScope, "sig");
        return;
      }
    }
  }

  emit(workgroupSize: number): string {
    const n = Math.max(1, this.ir.signals.length);
    const lines: string[] = [
      `// Generated WGSL 2-State Verilog Kernel for module '${this.ir.topModuleName}'`,
      `struct SimParams {`,
      `  lane_count : u32,`,
      `  signal_count : u32,`,
      `};`,
      ``,
      `@group(0) @binding(0) var<uniform> params : SimParams;`,
      `@group(0) @binding(1) var<storage, read_write> state : array<u32>;`,
      `@group(0) @binding(2) var<storage, read> prev_state : array<u32>;`,
      ``,
      `// Signal slot table (${this.ir.signals.length} signals):`,
    ];

    for (const sig of this.ir.signals) {
      lines.push(`//   slot ${sig.id}: ${sig.name} (width=${sig.width})`);
    }

    lines.push(
      ``,
      `@compute @workgroup_size(${workgroupSize})`,
      `fn main(@builtin(global_invocation_id) gid : vec3<u32>) {`,
      `  let lane : u32 = gid.x;`,
      `  if (lane >= params.lane_count) {`,
      `    return;`,
      `  }`,
      `  let base : u32 = lane * ${n}u;`,
      `  var sig : array<u32, ${n}>;`,
      `  var prev_sig : array<u32, ${n}>;`,
      `  var next_sig : array<u32, ${n}>;`,
      `  for (var i : u32 = 0u; i < ${n}u; i = i + 1u) {`,
      `    sig[i] = state[base + i];`,
      `    prev_sig[i] = prev_state[base + i];`,
      `    next_sig[i] = sig[i];`,
      `  }`,
    );

    if (this.ir.seqNodes.length > 0) {
      const allSeqWrites = new Set<number>();
      for (const sn of this.ir.seqNodes) {
        for (const w of sn.writes) allSeqWrites.add(w);
        const edgeSens = sn.item.sensitivity.filter((s) => s.kind === "posedge" || s.kind === "negedge");
        const edgeConds: string[] = [];
        for (const sens of edgeSens) {
          const sigId = sn.scope.signalByName.get(sens.signal);
          if (sigId === undefined) continue;
          if (sens.kind === "posedge") {
            edgeConds.push(`(((prev_sig[${sigId}u] & 1u) == 0u) && ((sig[${sigId}u] & 1u) == 1u))`);
          } else {
            edgeConds.push(`(((prev_sig[${sigId}u] & 1u) == 1u) && ((sig[${sigId}u] & 1u) == 0u))`);
          }
        }
        if (edgeConds.length > 0) {
          lines.push(`  if (${edgeConds.join(" || ")}) {`);
          this.emitStmt(lines, "    ", sn.item.body, sn.scope, true);
          lines.push(`  }`);
        }
      }
      for (const wId of allSeqWrites) {
        lines.push(`  sig[${wId}u] = next_sig[${wId}u];`);
      }
    }

    if (this.ir.combLevels.length > 0) {
      if (this.ir.hasCombCycle) {
        lines.push(`  for (var iter : u32 = 0u; iter < 64u; iter = iter + 1u) {`);
        lines.push(`    var prev_iter : array<u32, ${n}> = sig;`);
        for (const level of this.ir.combLevels) {
          for (const nIdx of level) {
            this.emitCombNode(lines, "    ", this.ir.combNodes[nIdx]!);
          }
        }
        lines.push(`    var changed : bool = false;`);
        lines.push(`    for (var j : u32 = 0u; j < ${n}u; j = j + 1u) {`);
        lines.push(`      if (sig[j] != prev_iter[j]) { changed = true; break; }`);
        lines.push(`    }`);
        lines.push(`    if (!changed) { break; }`);
        lines.push(`  }`);
      } else {
        for (const level of this.ir.combLevels) {
          for (const nIdx of level) {
            this.emitCombNode(lines, "  ", this.ir.combNodes[nIdx]!);
          }
        }
      }
    }

    lines.push(`  for (var i : u32 = 0u; i < ${n}u; i = i + 1u) {`, `    state[base + i] = sig[i];`, `  }`, `}`);

    return lines.join("\n");
  }
}

/**
 * Emits a WebGPU WGSL `@compute` shader evaluating the levelized 2-state
 * Verilog kernel across parallel thread invocations.
 */
export function emitVerilogWgslShader(design: VerilogDesign, options?: WgslCodegenOptions): string {
  const ir = flattenForCodegen(design, options?.topModule);
  const workgroupSize = Math.max(1, Math.trunc(options?.workgroupSize ?? 64));
  return new WgslEmitter(ir).emit(workgroupSize);
}

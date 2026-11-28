// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  parseVerilog,
  type BitRange,
  type VerilogDesign,
  type VerilogExpr,
  type VerilogModule,
  type VerilogStmt,
} from "@modelscript/verilog";
import { vhdlToVerilog, type VhdlDesignFile } from "@modelscript/vhdl";
import { AIG_FALSE, AIG_TRUE, AigGraph, aigIsInverted, aigNodeId, type AigLit } from "./aig.js";

export type StdCellKind =
  | "INV_X1"
  | "BUF_X1"
  | "AND2_X1"
  | "NAND2_X1"
  | "OR2_X1"
  | "NOR2_X1"
  | "XOR2_X1"
  | "MUX2_X1"
  | "DFF_X1"
  | "DFFR_X1"
  | "TIEHI"
  | "TIELO";

export interface MappedGateCell {
  id: string;
  cellType: StdCellKind;
  inputs: Record<string, string>;
  outputs: Record<string, string>;
}

export interface MappedGateNetlist {
  moduleName: string;
  inputs: string[];
  outputs: string[];
  clockNet?: string | undefined;
  resetNet?: string | undefined;
  cells: MappedGateCell[];
  nets: string[];
  gateCount: number;
  cellAreaUm2: number;
  logicDepth: number;
}

export interface SynthesisResult {
  aig: AigGraph;
  netlist: MappedGateNetlist;
}

export interface SynthesisOptions {
  /** Optional explicit top module name when synthesizing multi-module or multi-file designs. */
  topModule?: string | undefined;
  /** Additional Verilog or VHDL source strings concatenated into the module registry. */
  extraSources?: readonly string[] | undefined;
}

const CELL_AREA_UM2: Record<StdCellKind, number> = {
  TIEHI: 0.448,
  TIELO: 0.448,
  INV_X1: 1.12,
  BUF_X1: 1.568,
  NAND2_X1: 1.568,
  NOR2_X1: 1.568,
  AND2_X1: 2.016,
  OR2_X1: 2.016,
  XOR2_X1: 3.136,
  MUX2_X1: 3.136,
  DFF_X1: 5.376,
  DFFR_X1: 6.272,
};

function rangeWidth(range?: BitRange): number {
  if (!range) return 1;
  return Math.max(1, Math.abs(range.msb - range.lsb) + 1);
}

function bitName(base: string, bitIdx: number, width: number): string {
  return width <= 1 ? base : `${base}[${bitIdx}]`;
}

function parseVerilogNumberBits(raw: string, targetWidth?: number): AigLit[] {
  const m = /^(\d+)?'([bBoOdDhH])([0-9a-fA-F_xXzZ]+)$/.exec(raw.trim());
  let val = 0n;
  let explicitW = targetWidth ?? 32;
  if (m) {
    if (m[1]) explicitW = Number.parseInt(m[1], 10);
    const baseChar = m[2]!.toLowerCase();
    const digits = m[3]!.replace(/_/g, "").replace(/[xzXZ]/g, "0");
    if (baseChar === "b") val = digits ? BigInt(`0b${digits}`) : 0n;
    else if (baseChar === "o") val = digits ? BigInt(`0o${digits}`) : 0n;
    else if (baseChar === "h") val = digits ? BigInt(`0x${digits}`) : 0n;
    else val = digits ? BigInt(digits) : 0n;
  } else {
    const clean = raw.trim().replace(/_/g, "");
    const parsed = Number.parseInt(clean, 10);
    val = BigInt(Number.isFinite(parsed) ? parsed : 0);
    explicitW = targetWidth ?? 32;
  }
  const bits: AigLit[] = new Array(Math.max(1, explicitW));
  for (let i = 0; i < bits.length; i++) {
    bits[i] = ((val >> BigInt(i)) & 1n) === 1n ? AIG_TRUE : AIG_FALSE;
  }
  return bits;
}

function evalConstNumber(expr: VerilogExpr, params: ReadonlyMap<string, number>): number {
  if (expr.kind === "number") {
    if (expr.numericValue !== undefined) return expr.numericValue;
    const bits = parseVerilogNumberBits(expr.raw, 32);
    let v = 0;
    for (let i = 0; i < Math.min(31, bits.length); i++) {
      if (bits[i] === AIG_TRUE) v |= 1 << i;
    }
    return v;
  }
  if (expr.kind === "identifier") return params.get(expr.name) ?? 0;
  if (expr.kind === "binary") {
    const l = evalConstNumber(expr.left, params);
    const r = evalConstNumber(expr.right, params);
    if (expr.op === "+") return l + r;
    if (expr.op === "-") return l - r;
    if (expr.op === "*") return l * r;
  }
  return 0;
}

function resizeBits(bits: readonly AigLit[], width: number): AigLit[] {
  const out: AigLit[] = new Array(width);
  for (let i = 0; i < width; i++) {
    out[i] = bits[i] ?? AIG_FALSE;
  }
  return out;
}

interface ElaborateContext {
  aig: AigGraph;
  moduleRegistry: ReadonlyMap<string, VerilogModule>;
  prefix: string;
  boundInputs?: ReadonlyMap<string, AigLit[]> | undefined;
  paramOverrideValues?: ReadonlyMap<string, number> | undefined;
  visited: ReadonlySet<string>;
}

function elaborateModule(
  mod: VerilogModule,
  context?: ElaborateContext,
): {
  aig: AigGraph;
  clockNet?: string | undefined;
  resetNet?: string | undefined;
  outputOrder: string[];
  outputPortBits: Map<string, AigLit[]>;
} {
  const aig = context?.aig ?? new AigGraph();
  const moduleRegistry = context?.moduleRegistry ?? new Map<string, VerilogModule>([[mod.name, mod]]);
  const prefix = context?.prefix ?? "";
  const isTop = prefix.length === 0;
  const visited = context?.visited ?? new Set<string>([mod.name]);

  const params = new Map<string, number>();
  for (const [k, p] of mod.parameters) {
    params.set(k, context?.paramOverrideValues?.get(k) ?? evalConstNumber(p.value, params));
  }
  if (context?.paramOverrideValues) {
    for (const [k, v] of context.paramOverrideValues) {
      params.set(k, v);
    }
  }

  const signalWidth = new Map<string, number>();
  const signalBits = new Map<string, AigLit[]>();
  const outputOrder: string[] = [];

  for (const pName of mod.portOrder) {
    const p = mod.ports.get(pName);
    if (!p) continue;
    const w = rangeWidth(p.range);
    signalWidth.set(p.name, w);
    const bits: AigLit[] = [];
    if (p.direction === "input") {
      if (isTop) {
        for (let i = 0; i < w; i++) {
          bits.push(aig.addPrimaryInput(bitName(p.name, i, w), false));
        }
      } else {
        const bound = context?.boundInputs?.get(p.name) ?? [];
        for (let i = 0; i < w; i++) {
          bits.push(bound[i] ?? AIG_FALSE);
        }
      }
    } else {
      for (let i = 0; i < w; i++) {
        bits.push(AIG_FALSE);
        if (isTop) {
          outputOrder.push(bitName(p.name, i, w));
        }
      }
    }
    signalBits.set(p.name, bits);
  }

  for (const [name, net] of mod.nets) {
    if (signalWidth.has(name)) continue;
    const w = rangeWidth(net.range);
    signalWidth.set(name, w);
    const bits: AigLit[] = [];
    for (let i = 0; i < w; i++) {
      bits.push(AIG_FALSE);
    }
    signalBits.set(name, bits);
  }

  // Register clocked flip-flop Q outputs as AIG pseudo-primary inputs first
  let detectedClockNet: string | undefined;
  let detectedResetNet: string | undefined;
  const latchedSignals = new Map<string, { clockNet: string; resetNet?: string | undefined }>();

  for (const item of mod.items) {
    if (item.kind !== "always") continue;
    const edge = item.sensitivity.find((s) => s.kind === "posedge" || s.kind === "negedge");
    if (!edge || (edge.kind !== "posedge" && edge.kind !== "negedge")) continue;
    detectedClockNet = detectedClockNet ?? edge.signal;

    const collectWrites = (st: VerilogStmt): void => {
      if (st.kind === "block") st.statements.forEach(collectWrites);
      else if (st.kind === "if") {
        collectWrites(st.consequent);
        if (st.alternate) collectWrites(st.alternate);
      } else if (st.kind === "case") {
        st.items.forEach((it) => collectWrites(it.statement));
      } else if (st.kind === "nonblocking_assign" || st.kind === "blocking_assign") {
        if (st.lhs.kind === "identifier") {
          const rstEdge = item.sensitivity.find(
            (s) => (s.kind === "posedge" || s.kind === "negedge") && s.signal !== edge.signal,
          );
          const rst =
            rstEdge && (rstEdge.kind === "posedge" || rstEdge.kind === "negedge") ? rstEdge.signal : undefined;
          latchedSignals.set(st.lhs.name, { clockNet: edge.signal, resetNet: rst });
        }
      }
    };
    collectWrites(item.body);
  }

  for (const [sigName] of latchedSignals) {
    const w = signalWidth.get(sigName) ?? 1;
    const qBits: AigLit[] = [];
    for (let i = 0; i < w; i++) {
      qBits.push(aig.addPrimaryInput(`${prefix}${bitName(sigName, i, w)}`, true));
    }
    signalBits.set(sigName, qBits);
  }

  const evalExpr = (expr: VerilogExpr, env: ReadonlyMap<string, AigLit[]>, hintW?: number): AigLit[] => {
    switch (expr.kind) {
      case "number":
        return parseVerilogNumberBits(expr.raw, hintW);
      case "identifier": {
        if (params.has(expr.name)) {
          return parseVerilogNumberBits(String(params.get(expr.name)!), hintW ?? 4);
        }
        return env.get(expr.name) ?? [AIG_FALSE];
      }
      case "index": {
        if (expr.target.kind === "identifier") {
          const arr = env.get(expr.target.name) ?? [AIG_FALSE];
          const idx = evalConstNumber(expr.index, params);
          return [arr[idx] ?? AIG_FALSE];
        }
        return [AIG_FALSE];
      }
      case "slice": {
        if (expr.target.kind === "identifier") {
          const arr = env.get(expr.target.name) ?? [AIG_FALSE];
          const msb = evalConstNumber(expr.msb, params);
          const lsb = evalConstNumber(expr.lsb, params);
          const lo = Math.min(msb, lsb);
          const hi = Math.max(msb, lsb);
          const out: AigLit[] = [];
          for (let i = lo; i <= hi; i++) out.push(arr[i] ?? AIG_FALSE);
          return out.length > 0 ? out : [AIG_FALSE];
        }
        return [AIG_FALSE];
      }
      case "unary": {
        const opBits = evalExpr(expr.operand, env, hintW);
        if (expr.op === "~") return opBits.map((b) => aig.not(b));
        if (expr.op === "!") {
          let anyOne = AIG_FALSE;
          for (const b of opBits) anyOne = aig.or(anyOne, b);
          return [aig.not(anyOne)];
        }
        if (expr.op === "&") {
          let acc = AIG_TRUE;
          for (const b of opBits) acc = aig.and(acc, b);
          return [acc];
        }
        if (expr.op === "|") {
          let acc = AIG_FALSE;
          for (const b of opBits) acc = aig.or(acc, b);
          return [acc];
        }
        if (expr.op === "^") {
          let acc = AIG_FALSE;
          for (const b of opBits) acc = aig.xor(acc, b);
          return [acc];
        }
        return opBits;
      }
      case "binary": {
        const lRaw = evalExpr(expr.left, env, hintW);
        const rRaw = evalExpr(expr.right, env, hintW);
        const w = hintW ?? Math.max(lRaw.length, rRaw.length);
        const l = resizeBits(lRaw, w);
        const r = resizeBits(rRaw, w);

        switch (expr.op) {
          case "&":
            return l.map((b, i) => aig.and(b, r[i]!));
          case "|":
            return l.map((b, i) => aig.or(b, r[i]!));
          case "^":
            return l.map((b, i) => aig.xor(b, r[i]!));
          case "~^":
          case "^~":
            return l.map((b, i) => aig.xnor(b, r[i]!));
          case "&&": {
            const la = l.reduce((acc, b) => aig.or(acc, b), AIG_FALSE);
            const ra = r.reduce((acc, b) => aig.or(acc, b), AIG_FALSE);
            return [aig.and(la, ra)];
          }
          case "||": {
            const la = l.reduce((acc, b) => aig.or(acc, b), AIG_FALSE);
            const ra = r.reduce((acc, b) => aig.or(acc, b), AIG_FALSE);
            return [aig.or(la, ra)];
          }
          case "==":
          case "===":
            return [aig.eq(lRaw, rRaw)];
          case "!=":
          case "!==":
            return [aig.not(aig.eq(lRaw, rRaw))];
          case "+":
            return aig.add(l, r);
          case "-":
            return aig.sub(l, r);
          default:
            return l;
        }
      }
      case "ternary": {
        const condBits = evalExpr(expr.condition, env);
        const sel = condBits.reduce((acc, b) => aig.or(acc, b), AIG_FALSE);
        const tBits = evalExpr(expr.consequent, env, hintW);
        const fBits = evalExpr(expr.alternate, env, hintW);
        const w = hintW ?? Math.max(tBits.length, fBits.length);
        const out: AigLit[] = new Array(w);
        for (let i = 0; i < w; i++) {
          out[i] = aig.mux(sel, tBits[i] ?? AIG_FALSE, fBits[i] ?? AIG_FALSE);
        }
        return out;
      }
      case "concat": {
        // Verilog {msb, ..., lsb} -> reverse to LSB-first
        const out: AigLit[] = [];
        for (let i = expr.elements.length - 1; i >= 0; i--) {
          out.push(...evalExpr(expr.elements[i]!, env));
        }
        return out.length > 0 ? out : [AIG_FALSE];
      }
      case "replicate": {
        const cnt = Math.max(1, evalConstNumber(expr.count, params));
        const inner: AigLit[] = [];
        for (let i = expr.elements.length - 1; i >= 0; i--) {
          inner.push(...evalExpr(expr.elements[i]!, env));
        }
        const out: AigLit[] = [];
        for (let c = 0; c < cnt; c++) out.push(...inner);
        return out.length > 0 ? out : [AIG_FALSE];
      }
    }
  };

  const assignTarget = (lhs: VerilogExpr, val: AigLit[], env: Map<string, AigLit[]>): void => {
    if (lhs.kind === "identifier") {
      const w = signalWidth.get(lhs.name) ?? val.length;
      env.set(lhs.name, resizeBits(val, w));
    } else if (lhs.kind === "index" && lhs.target.kind === "identifier") {
      const idx = evalConstNumber(lhs.index, params);
      const cur = [...(env.get(lhs.target.name) ?? [AIG_FALSE])];
      if (idx >= 0 && idx < cur.length) cur[idx] = val[0] ?? AIG_FALSE;
      env.set(lhs.target.name, cur);
    }
  };

  const execStmt = (stmt: VerilogStmt, env: Map<string, AigLit[]>): void => {
    switch (stmt.kind) {
      case "block":
        for (const s of stmt.statements) execStmt(s, env);
        return;
      case "blocking_assign":
      case "nonblocking_assign": {
        const targetW = stmt.lhs.kind === "identifier" ? (signalWidth.get(stmt.lhs.name) ?? 1) : 1;
        assignTarget(stmt.lhs, evalExpr(stmt.rhs, env, targetW), env);
        return;
      }
      case "if": {
        const cond = evalExpr(stmt.condition, env).reduce((acc, b) => aig.or(acc, b), AIG_FALSE);
        const thenEnv = new Map(env);
        const elseEnv = new Map(env);
        execStmt(stmt.consequent, thenEnv);
        if (stmt.alternate) execStmt(stmt.alternate, elseEnv);
        for (const key of new Set([...thenEnv.keys(), ...elseEnv.keys()])) {
          const tArr = thenEnv.get(key);
          const eArr = elseEnv.get(key);
          if (!tArr || !eArr) continue;
          const w = Math.max(tArr.length, eArr.length);
          let changed = false;
          const merged: AigLit[] = new Array(w);
          for (let i = 0; i < w; i++) {
            const tv = tArr[i] ?? AIG_FALSE;
            const ev = eArr[i] ?? AIG_FALSE;
            if (tv !== ev) changed = true;
            merged[i] = tv === ev ? tv : aig.mux(cond, tv, ev);
          }
          if (changed) env.set(key, merged);
        }
        return;
      }
      case "case": {
        const selBits = evalExpr(stmt.expression, env);
        const defaultItem = stmt.items.find((it) => it.isDefault);
        let curEnv = new Map(env);
        if (defaultItem) execStmt(defaultItem.statement, curEnv);

        for (let i = stmt.items.length - 1; i >= 0; i--) {
          const item = stmt.items[i]!;
          if (item.isDefault) continue;
          let match = AIG_FALSE;
          for (const pat of item.patterns) {
            const patBits = evalExpr(pat, env, selBits.length);
            match = aig.or(match, aig.eq(selBits, patBits));
          }
          const branchEnv = new Map(env);
          execStmt(item.statement, branchEnv);
          const mergedEnv = new Map(curEnv);
          for (const key of new Set([...branchEnv.keys(), ...curEnv.keys()])) {
            const bArr = branchEnv.get(key);
            const cArr = curEnv.get(key);
            if (!bArr || !cArr) continue;
            const w = Math.max(bArr.length, cArr.length);
            const merged: AigLit[] = new Array(w);
            for (let k = 0; k < w; k++) {
              const bv = bArr[k] ?? AIG_FALSE;
              const cv = cArr[k] ?? AIG_FALSE;
              merged[k] = bv === cv ? bv : aig.mux(match, bv, cv);
            }
            mergedEnv.set(key, merged);
          }
          curEnv = mergedEnv;
        }
        for (const [k, v] of curEnv) env.set(k, v);
        return;
      }
      case "empty":
        return;
    }
  };

  // Evaluate continuous assign, gate primitives, combinational always blocks, and submodule instances
  for (let pass = 0; pass < 2; pass++) {
    for (const item of mod.items) {
      if (item.kind === "assign") {
        const w = item.lhs.kind === "identifier" ? (signalWidth.get(item.lhs.name) ?? 1) : 1;
        assignTarget(item.lhs, evalExpr(item.rhs, signalBits, w), signalBits);
      } else if (item.kind === "gate") {
        const outExpr = item.ports[0];
        const inExprs = item.ports.slice(1);
        if (!outExpr || inExprs.length === 0) continue;
        const ins = inExprs.map((e) => evalExpr(e, signalBits, 1)[0] ?? AIG_FALSE);
        let res = ins[0]!;
        if (item.gateType === "not") res = aig.not(res);
        else if (item.gateType === "and" || item.gateType === "nand") {
          for (let i = 1; i < ins.length; i++) res = aig.and(res, ins[i]!);
          if (item.gateType === "nand") res = aig.not(res);
        } else if (item.gateType === "or" || item.gateType === "nor") {
          for (let i = 1; i < ins.length; i++) res = aig.or(res, ins[i]!);
          if (item.gateType === "nor") res = aig.not(res);
        } else if (item.gateType === "xor" || item.gateType === "xnor") {
          for (let i = 1; i < ins.length; i++) res = aig.xor(res, ins[i]!);
          if (item.gateType === "xnor") res = aig.not(res);
        }
        assignTarget(outExpr, [res], signalBits);
      } else if (item.kind === "always") {
        const isClocked = item.sensitivity.some((s) => s.kind === "posedge" || s.kind === "negedge");
        if (!isClocked) {
          execStmt(item.body, signalBits);
        }
      } else if (item.kind === "instantiation") {
        const subMod = moduleRegistry.get(item.moduleType);
        if (!subMod || visited.has(subMod.name) || visited.size >= 16) continue;

        const subParamNames = [...subMod.parameters.keys()];
        const subParamOverrides = new Map<string, number>();
        item.paramOverrides.forEach((ov, idx) => {
          const pName = ov.name ?? subParamNames[idx];
          if (pName) subParamOverrides.set(pName, evalConstNumber(ov.expr, params));
        });

        const subBoundInputs = new Map<string, AigLit[]>();
        const outputBindings: Array<{ portName: string; expr: VerilogExpr }> = [];
        item.connections.forEach((conn, idx) => {
          const portName = conn.portName ?? subMod.portOrder[idx];
          if (!portName) return;
          const subPort = subMod.ports.get(portName);
          if (!subPort) return;
          const pw = rangeWidth(subPort.range);
          if (subPort.direction === "input") {
            subBoundInputs.set(portName, evalExpr(conn.expr, signalBits, pw));
          } else {
            outputBindings.push({ portName, expr: conn.expr });
          }
        });

        const subPrefix = `${prefix}${item.instanceName}.`;
        const nextVisited = new Set(visited);
        nextVisited.add(subMod.name);
        const subRes = elaborateModule(subMod, {
          aig,
          moduleRegistry,
          prefix: subPrefix,
          boundInputs: subBoundInputs,
          paramOverrideValues: subParamOverrides,
          visited: nextVisited,
        });
        detectedClockNet = detectedClockNet ?? subRes.clockNet;
        detectedResetNet = detectedResetNet ?? subRes.resetNet;

        for (const outBind of outputBindings) {
          const outBits = subRes.outputPortBits.get(outBind.portName);
          if (outBits) {
            assignTarget(outBind.expr, outBits, signalBits);
          }
        }
      }
    }
  }

  // Elaborate clocked always blocks into AIG latches (DFF / DFFR)
  for (const item of mod.items) {
    if (item.kind !== "always") continue;
    const edge = item.sensitivity.find((s) => s.kind === "posedge" || s.kind === "negedge");
    if (!edge || (edge.kind !== "posedge" && edge.kind !== "negedge")) continue;

    // Extract synchronous/asynchronous reset if top-level if (rst) ... else ...
    const nextEnv = new Map(signalBits);
    let bodyToExec: VerilogStmt = item.body;
    let resetSig: string | undefined;
    let resetEnv: Map<string, AigLit[]> | undefined;

    const unwrapSingleBlock = (st: VerilogStmt): VerilogStmt =>
      st.kind === "block" && st.statements.length === 1 ? st.statements[0]! : st;
    const inner = unwrapSingleBlock(item.body);
    if (inner.kind === "if" && inner.alternate) {
      if (inner.condition.kind === "identifier") {
        resetSig = inner.condition.name;
      } else if (inner.condition.kind === "unary" && inner.condition.operand.kind === "identifier") {
        resetSig = inner.condition.operand.name;
      }
      if (resetSig) {
        detectedResetNet = detectedResetNet ?? resetSig;
        resetEnv = new Map(signalBits);
        execStmt(inner.consequent, resetEnv);
        bodyToExec = inner.alternate;
      }
    }

    execStmt(bodyToExec, nextEnv);

    for (const [sigName, meta] of latchedSignals) {
      const w = signalWidth.get(sigName) ?? 1;
      const qArr = signalBits.get(sigName) ?? [];
      const dArr = nextEnv.get(sigName) ?? qArr;
      const rArr = resetEnv?.get(sigName);
      for (let i = 0; i < w; i++) {
        const bName = `${prefix}${bitName(sigName, i, w)}`;
        const qLit = qArr[i]!;
        const dLit = dArr[i] ?? qLit;
        const rLit = rArr?.[i];
        const rstVal: 0 | 1 | undefined = rLit === AIG_TRUE ? 1 : rLit === AIG_FALSE ? 0 : undefined;
        aig.addLatch({
          name: bName,
          qLit,
          dLit,
          clockNet: meta.clockNet,
          resetNet: resetSig ?? meta.resetNet,
          resetVal: rstVal,
        });
      }
    }
  }

  // Register outputs (only top-level registers AIG primary outputs; submodules return outputPortBits)
  const outputPortBits = new Map<string, AigLit[]>();
  for (const pName of mod.portOrder) {
    const p = mod.ports.get(pName);
    if (!p || p.direction === "input") continue;
    const w = rangeWidth(p.range);
    const bits = resizeBits(signalBits.get(p.name) ?? [], w);
    outputPortBits.set(p.name, bits);
    if (isTop) {
      for (let i = 0; i < w; i++) {
        aig.addOutput(bitName(p.name, i, w), bits[i] ?? AIG_FALSE);
      }
    }
  }

  return { aig, clockNet: detectedClockNet, resetNet: detectedResetNet, outputOrder, outputPortBits };
}

function technologyMapAig(moduleName: string, aig: AigGraph, clockNet?: string, resetNet?: string): MappedGateNetlist {
  const cells: MappedGateCell[] = [];
  const allNets = new Set<string>();
  const inputs: string[] = [];
  const outputs: string[] = [];

  for (const [piName, lit] of aig.primaryInputs) {
    const node = aig.nodes[aigNodeId(lit)];
    allNets.add(piName);
    if (node?.kind === "pi" && !node.isLatchQ) {
      inputs.push(piName);
    }
  }

  const posNetByNode = new Map<number, string>();
  const invNetByNode = new Map<number, string>();
  let cellIdx = 0;

  let tieLoNet: string | undefined;
  let tieHiNet: string | undefined;

  const getTieLo = (): string => {
    if (!tieLoNet) {
      tieLoNet = "__const_0";
      allNets.add(tieLoNet);
      cells.push({ id: `g_${cellIdx++}`, cellType: "TIELO", inputs: {}, outputs: { Y: tieLoNet } });
    }
    return tieLoNet;
  };

  const getTieHi = (): string => {
    if (!tieHiNet) {
      tieHiNet = "__const_1";
      allNets.add(tieHiNet);
      cells.push({ id: `g_${cellIdx++}`, cellType: "TIEHI", inputs: {}, outputs: { Y: tieHiNet } });
    }
    return tieHiNet;
  };

  const resolveLitNet = (lit: AigLit): string => {
    if (lit === AIG_FALSE) return getTieLo();
    if (lit === AIG_TRUE) return getTieHi();
    const id = aigNodeId(lit);
    const inv = aigIsInverted(lit);
    const node = aig.nodes[id]!;
    if (node.kind === "pi") {
      if (!inv) return node.name;
      let invNet = invNetByNode.get(id);
      if (!invNet) {
        invNet = `${node.name}__n`;
        invNetByNode.set(id, invNet);
        allNets.add(invNet);
        cells.push({ id: `g_${cellIdx++}`, cellType: "INV_X1", inputs: { A: node.name }, outputs: { Y: invNet } });
      }
      return invNet;
    }

    // Ensure positive node net exists
    let posNet = posNetByNode.get(id);
    if (!posNet && node.kind === "and") {
      const aNet = resolveLitNet(node.left);
      const bNet = resolveLitNet(node.right);
      posNet = `__n${id}`;
      posNetByNode.set(id, posNet);
      allNets.add(posNet);
      cells.push({
        id: `g_${cellIdx++}`,
        cellType: "AND2_X1",
        inputs: { A: aNet, B: bNet },
        outputs: { Y: posNet },
      });
    }
    posNet = posNet ?? getTieLo();
    if (!inv) return posNet;

    let invNet = invNetByNode.get(id);
    if (!invNet) {
      invNet = `__n${id}_b`;
      invNetByNode.set(id, invNet);
      allNets.add(invNet);
      cells.push({ id: `g_${cellIdx++}`, cellType: "INV_X1", inputs: { A: posNet }, outputs: { Y: invNet } });
    }
    return invNet;
  };

  // Map flip-flops
  for (const latch of aig.latches) {
    const dNet = resolveLitNet(latch.dLit);
    const dWire = dNet === latch.name ? `${latch.name}__d` : dNet;
    allNets.add(latch.name);
    allNets.add(latch.clockNet);
    if (latch.resetNet) {
      allNets.add(latch.resetNet);
      cells.push({
        id: `g_${cellIdx++}`,
        cellType: "DFFR_X1",
        inputs: { D: dWire, CLK: latch.clockNet, RST: latch.resetNet },
        outputs: { Q: latch.name },
      });
    } else {
      cells.push({
        id: `g_${cellIdx++}`,
        cellType: "DFF_X1",
        inputs: { D: dWire, CLK: latch.clockNet },
        outputs: { Q: latch.name },
      });
    }
  }

  // Map primary outputs via buffers when needed so output port names are clean drivers
  for (const out of aig.outputs) {
    outputs.push(out.name);
    allNets.add(out.name);
    const srcNet = resolveLitNet(out.lit);
    if (srcNet !== out.name) {
      cells.push({
        id: `g_${cellIdx++}`,
        cellType: "BUF_X1",
        inputs: { A: srcNet },
        outputs: { Y: out.name },
      });
    }
  }

  // Compute topological logic depth and cell area
  const netDepth = new Map<string, number>();
  for (const inp of inputs) netDepth.set(inp, 0);
  let cellAreaUm2 = 0;
  let logicDepth = 0;
  for (const c of cells) {
    cellAreaUm2 += CELL_AREA_UM2[c.cellType];
    if (c.cellType === "DFF_X1" || c.cellType === "DFFR_X1") {
      for (const qNet of Object.values(c.outputs)) netDepth.set(qNet, 0);
      continue;
    }
    let maxIn = 0;
    for (const iNet of Object.values(c.inputs)) {
      maxIn = Math.max(maxIn, netDepth.get(iNet) ?? 0);
    }
    const d = maxIn + 1;
    logicDepth = Math.max(logicDepth, d);
    for (const oNet of Object.values(c.outputs)) netDepth.set(oNet, d);
  }

  return {
    moduleName,
    inputs,
    outputs,
    clockNet,
    resetNet,
    cells,
    nets: [...allNets],
    gateCount: cells.length,
    cellAreaUm2: Number(cellAreaUm2.toFixed(3)),
    logicDepth,
  };
}

function buildModuleRegistry(
  primaryDesign: VerilogDesign,
  extraSources?: readonly string[],
): { modules: VerilogModule[]; byName: Map<string, VerilogModule> } {
  const byName = new Map<string, VerilogModule>();
  const modules: VerilogModule[] = [];

  const registerDesign = (design: VerilogDesign) => {
    for (const m of design.modules) {
      if (!byName.has(m.name)) modules.push(m);
      byName.set(m.name, m);
    }
  };

  if (extraSources) {
    for (const src of extraSources) {
      if (!src.trim()) continue;
      try {
        const asVerilog = detectRtlLanguage(src) === "vhdl" ? vhdlToVerilog(src) : src;
        registerDesign(parseVerilog(asVerilog));
      } catch {
        // Ignore unparseable sibling buffers when building multi-file registry
      }
    }
  }
  registerDesign(primaryDesign);
  return { modules, byName };
}

function selectTopModule(
  modules: readonly VerilogModule[],
  byName: ReadonlyMap<string, VerilogModule>,
  requestedTop?: string,
): VerilogModule | undefined {
  if (requestedTop && byName.has(requestedTop)) {
    return byName.get(requestedTop);
  }
  const referenced = new Set<string>();
  for (const m of modules) {
    for (const item of m.items) {
      if (item.kind === "instantiation") {
        referenced.add(item.moduleType);
      }
    }
  }
  for (let i = modules.length - 1; i >= 0; i--) {
    const m = modules[i]!;
    if (!referenced.has(m.name)) return m;
  }
  return modules[modules.length - 1];
}

/**
 * Synthesizes behavioral, structural, or multi-module/multi-file hierarchical Verilog RTL
 * into an AIG and mapped CMOS standard-cell netlist.
 */
export function synthesizeVerilogToGateNetlist(
  input: string | VerilogDesign,
  options?: SynthesisOptions,
): SynthesisResult {
  const design = typeof input === "string" ? parseVerilog(input) : input;
  const { modules, byName } = buildModuleRegistry(design, options?.extraSources);
  const mod = selectTopModule(modules, byName, options?.topModule);
  if (!mod) {
    const emptyAig = new AigGraph();
    return {
      aig: emptyAig,
      netlist: {
        moduleName: "EMPTY",
        inputs: [],
        outputs: [],
        cells: [],
        nets: [],
        gateCount: 0,
        cellAreaUm2: 0,
        logicDepth: 0,
      },
    };
  }

  const sharedAig = new AigGraph();
  const { aig, clockNet, resetNet } = elaborateModule(mod, {
    aig: sharedAig,
    moduleRegistry: byName,
    prefix: "",
    visited: new Set<string>([mod.name]),
  });
  const netlist = technologyMapAig(mod.name, aig, clockNet, resetNet);
  return { aig, netlist };
}

/**
 * Heuristically detects whether an RTL source string is IEEE 1076 VHDL or IEEE 1364 Verilog.
 */
export function detectRtlLanguage(source: string): "verilog" | "vhdl" {
  const withoutComments = source
    .replace(/--[^\n]*/g, "")
    .replace(/\/\/[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  if (/\b(?:entity\s+[A-Za-z_]\w*\s+is|architecture\s+[A-Za-z_]\w*\s+of|library\s+ieee\s*;)\b/i.test(withoutComments)) {
    return "vhdl";
  }
  return "verilog";
}

/**
 * Synthesizes IEEE 1076 VHDL RTL into an AIG and mapped CMOS standard-cell netlist
 * by lowering through ModelScript's VHDL-to-Verilog projection and AIG technology mapper.
 */
export function synthesizeVhdlToGateNetlist(
  input: string | VhdlDesignFile,
  entityName?: string,
  options?: SynthesisOptions,
): SynthesisResult {
  const verilogSource = vhdlToVerilog(input, entityName);
  return synthesizeVerilogToGateNetlist(verilogSource, options);
}

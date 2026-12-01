// SPDX-License-Identifier: AGPL-3.0-or-later

import type { BitRange, VerilogExpr, VerilogGenerateNode, VerilogModuleItem, VerilogStmt } from "@modelscript/verilog";
import { AIG_FALSE, AIG_TRUE, type AigLit } from "../aig.js";

export const MAX_STATIC_LOOP_ITERS = 512;

export function rangeWidth(range?: BitRange): number {
  if (!range) return 1;
  return Math.max(1, Math.abs(range.msb - range.lsb) + 1);
}

export function bitName(base: string, bitIdx: number, width: number): string {
  return width <= 1 ? base : `${base}[${bitIdx}]`;
}

export function parseVerilogNumberBits(raw: string, targetWidth?: number): AigLit[] {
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

export function parseVerilogPatternMask(
  raw: string,
  variant: "case" | "casex" | "casez",
  targetWidth?: number,
): Array<0 | 1 | null> {
  const m = /^(\d+)?'([bBoOdDhH])([0-9a-fA-F_xXzZ?]+)$/.exec(raw.trim());
  if (!m || variant === "case") {
    return parseVerilogNumberBits(raw, targetWidth).map((b) => (b === AIG_TRUE ? 1 : 0));
  }
  const baseChar = m[2]!.toLowerCase();
  const digits = m[3]!.replace(/_/g, "");
  const explicitW = m[1] ? Number.parseInt(m[1], 10) : (targetWidth ?? 32);
  const w = Math.max(1, explicitW);
  const isWildcardChar = (ch: string): boolean =>
    ch === "?" || ch === "z" || ch === "Z" || (variant === "casex" && (ch === "x" || ch === "X"));

  if (baseChar === "d") {
    if (isWildcardChar(digits)) return new Array<0 | 1 | null>(w).fill(null);
    return parseVerilogNumberBits(raw, w).map((b) => (b === AIG_TRUE ? 1 : 0));
  }

  const bitsPerDigit = baseChar === "b" ? 1 : baseChar === "o" ? 3 : 4;
  const bits: Array<0 | 1 | null> = [];
  for (let i = digits.length - 1; i >= 0; i--) {
    const ch = digits[i]!;
    if (isWildcardChar(ch)) {
      for (let b = 0; b < bitsPerDigit; b++) bits.push(null);
    } else {
      const val = Number.parseInt(ch.replace(/[xzXZ?]/g, "0"), baseChar === "b" ? 2 : baseChar === "o" ? 8 : 16);
      const digitVal = Number.isFinite(val) ? val : 0;
      for (let b = 0; b < bitsPerDigit; b++) {
        bits.push(((digitVal >> b) & 1) === 1 ? 1 : 0);
      }
    }
  }
  const out = new Array<0 | 1 | null>(w);
  for (let i = 0; i < w; i++) {
    out[i] = i < bits.length ? bits[i]! : 0;
  }
  return out;
}

export function evalConstNumber(expr: VerilogExpr, params: ReadonlyMap<string, number>): number {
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
  if (expr.kind === "unary") {
    const v = evalConstNumber(expr.operand, params);
    if (expr.op === "-") return -v;
    if (expr.op === "~") return ~v;
    if (expr.op === "!") return v === 0 ? 1 : 0;
    return v;
  }
  if (expr.kind === "binary") {
    const l = evalConstNumber(expr.left, params);
    const r = evalConstNumber(expr.right, params);
    if (expr.op === "+") return l + r;
    if (expr.op === "-") return l - r;
    if (expr.op === "*") return l * r;
    if (expr.op === "/") return r !== 0 ? Math.trunc(l / r) : 0;
    if (expr.op === "%") return r !== 0 ? l % r : 0;
    if (expr.op === "<<" || expr.op === "<<<") return l << r;
    if (expr.op === ">>") return l >>> r;
    if (expr.op === ">>>") return l >> r;
    if (expr.op === "&") return l & r;
    if (expr.op === "|") return l | r;
    if (expr.op === "^") return l ^ r;
    if (expr.op === "~^" || expr.op === "^~") return ~(l ^ r);
    if (expr.op === "&&") return l !== 0 && r !== 0 ? 1 : 0;
    if (expr.op === "||") return l !== 0 || r !== 0 ? 1 : 0;
    if (expr.op === "==" || expr.op === "===") return l === r ? 1 : 0;
    if (expr.op === "!=" || expr.op === "!==") return l !== r ? 1 : 0;
    if (expr.op === "<") return l < r ? 1 : 0;
    if (expr.op === "<=") return l <= r ? 1 : 0;
    if (expr.op === ">") return l > r ? 1 : 0;
    if (expr.op === ">=") return l >= r ? 1 : 0;
  }
  if (expr.kind === "ternary") {
    return evalConstNumber(expr.condition, params) !== 0
      ? evalConstNumber(expr.consequent, params)
      : evalConstNumber(expr.alternate, params);
  }
  if (expr.kind === "call" && (expr.name === "$clog2" || expr.name === "clog2")) {
    const v = expr.args[0] ? evalConstNumber(expr.args[0], params) : 0;
    return v <= 1 ? 0 : Math.ceil(Math.log2(v));
  }
  return 0;
}

export function substExprConst(expr: VerilogExpr, subst: ReadonlyMap<string, number>): VerilogExpr {
  if (subst.size === 0) return expr;
  switch (expr.kind) {
    case "number":
      return expr;
    case "identifier": {
      const val = subst.get(expr.name);
      if (val === undefined) return expr;
      return {
        kind: "number",
        raw: String(val),
        width: 32,
        base: "d",
        digits: String(Math.abs(val)),
        numericValue: val,
        span: expr.span,
      };
    }
    case "index":
      return { ...expr, target: substExprConst(expr.target, subst), index: substExprConst(expr.index, subst) };
    case "slice":
      return {
        ...expr,
        target: substExprConst(expr.target, subst),
        msb: substExprConst(expr.msb, subst),
        lsb: substExprConst(expr.lsb, subst),
      };
    case "unary":
      return { ...expr, operand: substExprConst(expr.operand, subst) };
    case "binary":
      return { ...expr, left: substExprConst(expr.left, subst), right: substExprConst(expr.right, subst) };
    case "ternary":
      return {
        ...expr,
        condition: substExprConst(expr.condition, subst),
        consequent: substExprConst(expr.consequent, subst),
        alternate: substExprConst(expr.alternate, subst),
      };
    case "concat":
      return { ...expr, elements: expr.elements.map((el) => substExprConst(el, subst)) };
    case "replicate":
      return {
        ...expr,
        count: substExprConst(expr.count, subst),
        elements: expr.elements.map((el) => substExprConst(el, subst)),
      };
    case "call":
      return { ...expr, args: expr.args.map((a) => substExprConst(a, subst)) };
    case "member":
      return { ...expr, target: substExprConst(expr.target, subst) };
  }
}

export function substLhsConst(lhs: VerilogExpr, subst: ReadonlyMap<string, number>): VerilogExpr {
  if (subst.size === 0) return lhs;
  switch (lhs.kind) {
    case "identifier":
      return lhs;
    case "index":
      return { ...lhs, target: substLhsConst(lhs.target, subst), index: substExprConst(lhs.index, subst) };
    case "slice":
      return {
        ...lhs,
        target: substLhsConst(lhs.target, subst),
        msb: substExprConst(lhs.msb, subst),
        lsb: substExprConst(lhs.lsb, subst),
      };
    case "concat":
      return { ...lhs, elements: lhs.elements.map((el) => substLhsConst(el, subst)) };
    case "member":
      return { ...lhs, target: substLhsConst(lhs.target, subst) };
    default:
      return substExprConst(lhs, subst);
  }
}

export function substStmtConst(stmt: VerilogStmt, subst: ReadonlyMap<string, number>): VerilogStmt {
  if (subst.size === 0) return stmt;
  switch (stmt.kind) {
    case "empty":
      return stmt;
    case "block":
      return { ...stmt, statements: stmt.statements.map((s) => substStmtConst(s, subst)) };
    case "blocking_assign":
    case "nonblocking_assign":
      return { ...stmt, lhs: substLhsConst(stmt.lhs, subst), rhs: substExprConst(stmt.rhs, subst) };
    case "if":
      return {
        ...stmt,
        condition: substExprConst(stmt.condition, subst),
        consequent: substStmtConst(stmt.consequent, subst),
        alternate: stmt.alternate ? substStmtConst(stmt.alternate, subst) : undefined,
      };
    case "case":
      return {
        ...stmt,
        expression: substExprConst(stmt.expression, subst),
        items: stmt.items.map((it) => ({
          ...it,
          patterns: it.patterns.map((p) => substExprConst(p, subst)),
          statement: substStmtConst(it.statement, subst),
        })),
      };
    case "for": {
      const innerSubst = new Map(subst);
      if (
        (stmt.init.kind === "blocking_assign" || stmt.init.kind === "nonblocking_assign") &&
        stmt.init.lhs.kind === "identifier"
      ) {
        innerSubst.delete(stmt.init.lhs.name);
      }
      return {
        ...stmt,
        init: substStmtConst(stmt.init, innerSubst),
        condition: substExprConst(stmt.condition, innerSubst),
        update: substStmtConst(stmt.update, innerSubst),
        body: substStmtConst(stmt.body, innerSubst),
      };
    }
  }
}

export function substModuleItemConst(
  item: VerilogModuleItem,
  subst: ReadonlyMap<string, number>,
  instSuffix: string,
): VerilogModuleItem {
  if (subst.size === 0 && !instSuffix) return item;
  switch (item.kind) {
    case "assign":
      return { ...item, lhs: substLhsConst(item.lhs, subst), rhs: substExprConst(item.rhs, subst) };
    case "always":
      return { ...item, body: substStmtConst(item.body, subst) };
    case "initial":
      return { ...item, body: substStmtConst(item.body, subst) };
    case "gate":
      return {
        ...item,
        instanceName: item.instanceName ? `${item.instanceName}${instSuffix}` : item.instanceName,
        ports: item.ports.map((p, idx) => (idx === 0 ? substLhsConst(p, subst) : substExprConst(p, subst))),
      };
    case "instantiation":
      return {
        ...item,
        instanceName: `${item.instanceName}${instSuffix}`,
        paramOverrides: item.paramOverrides.map((ov) => ({ ...ov, expr: substExprConst(ov.expr, subst) })),
        connections: item.connections.map((c) => ({ ...c, expr: substExprConst(c.expr, subst) })),
      };
    default:
      return item;
  }
}

export function expandGenerateNodes(
  nodes: readonly VerilogGenerateNode[],
  params: ReadonlyMap<string, number>,
  subst: ReadonlyMap<string, number>,
  instSuffix: string,
  emitDiag: (
    code: string,
    severity: "warning" | "error",
    message: string,
    span?: { line: number; column: number },
  ) => void,
  outItems: VerilogModuleItem[],
): void {
  for (const node of nodes) {
    if (node.kind === "items") {
      for (const item of node.moduleItems) {
        if (item.kind === "generate") {
          expandGenerateNodes(item.body, params, subst, instSuffix, emitDiag, outItems);
        } else {
          outItems.push(substModuleItemConst(item, subst, instSuffix));
        }
      }
      continue;
    }

    if (node.kind === "if") {
      const condVal = evalConstNumber(substExprConst(node.condition, subst), params);
      if (condVal !== 0) {
        expandGenerateNodes(node.consequent, params, subst, instSuffix, emitDiag, outItems);
      } else if (node.alternate) {
        expandGenerateNodes(node.alternate, params, subst, instSuffix, emitDiag, outItems);
      }
      continue;
    }

    if (node.kind === "case") {
      const selVal = evalConstNumber(substExprConst(node.expression, subst), params);
      let matched = false;
      for (const ci of node.items) {
        if (ci.isDefault) continue;
        if (ci.patterns.some((p) => evalConstNumber(substExprConst(p, subst), params) === selVal)) {
          expandGenerateNodes(ci.nodes, params, subst, instSuffix, emitDiag, outItems);
          matched = true;
          break;
        }
      }
      if (!matched) {
        const def = node.items.find((ci) => ci.isDefault);
        if (def) {
          expandGenerateNodes(def.nodes, params, subst, instSuffix, emitDiag, outItems);
        }
      }
      continue;
    }

    if (node.kind === "for") {
      const localParams = new Map(params);
      const localSubst = new Map(subst);
      let iterVal = evalConstNumber(substExprConst(node.initExpr, subst), localParams);
      localParams.set(node.loopVar, iterVal);
      localSubst.set(node.loopVar, iterVal);

      let iterCount = 0;
      while (evalConstNumber(substExprConst(node.condExpr, localSubst), localParams) !== 0) {
        if (iterCount >= MAX_STATIC_LOOP_ITERS) {
          emitDiag(
            "SYNTH_GENERATE_LIMIT",
            "warning",
            `Generate 'for' loop exceeded ${MAX_STATIC_LOOP_ITERS} iterations and was truncated.`,
            node.span,
          );
          break;
        }
        const iterSuffix = `${instSuffix}_${node.label ?? "gen"}_${iterVal}`;
        for (const item of node.moduleItems) {
          if (item.kind === "generate") {
            expandGenerateNodes(item.body, localParams, localSubst, iterSuffix, emitDiag, outItems);
          } else {
            outItems.push(substModuleItemConst(item, localSubst, iterSuffix));
          }
        }
        if (node.items.length > 0) {
          expandGenerateNodes(node.items, localParams, localSubst, iterSuffix, emitDiag, outItems);
        }
        iterVal = evalConstNumber(substExprConst(node.updateExpr, localSubst), localParams);
        localParams.set(node.loopVar, iterVal);
        localSubst.set(node.loopVar, iterVal);
        iterCount++;
      }
    }
  }
}

export function resizeBits(bits: readonly AigLit[], width: number, signExtend = false): AigLit[] {
  const out: AigLit[] = new Array(width);
  const fill = signExtend && bits.length > 0 ? bits[bits.length - 1]! : AIG_FALSE;
  for (let i = 0; i < width; i++) {
    out[i] = i < bits.length ? bits[i]! : fill;
  }
  return out;
}

export function parseConstantBitsValue(bits: readonly AigLit[]): bigint | null {
  let val = 0n;
  for (let i = 0; i < bits.length; i++) {
    const b = bits[i]!;
    if (b === AIG_TRUE) val |= 1n << BigInt(i);
    else if (b !== AIG_FALSE) return null;
  }
  return val;
}

export function hasTristateZLiteral(raw: string): boolean {
  return /^\d*'[bBoOdDhH][0-9a-fA-F_xXzZ?]*[zZ][0-9a-fA-F_xXzZ?]*$/.test(raw.trim());
}

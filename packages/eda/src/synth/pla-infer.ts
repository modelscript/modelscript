// SPDX-License-Identifier: AGPL-3.0-or-later

import type { VerilogExpr, VerilogModule, VerilogModuleItem, VerilogStmt } from "@modelscript/verilog";

export interface PlaProductTerm {
  /** Bitmask of care bits (1 = bit must match `value`, 0 = don't-care). */
  mask: number;
  /** Required bit values on care bits (`(inVal & mask) === (value & mask)`). */
  value: number;
  /** Output bit index -> assigned bit value (0 or 1) when this term matches. */
  outputs: Array<{ outIdx: number; bitVal: 0 | 1 }>;
}

export interface PlaTruthTable {
  inputWidth: number;
  outputCount: number;
  /** Number of distinct clock-enable pins (`1` -> `EN`, `>1` -> `EN[0..enableCount-1]`). */
  enableCount?: number | undefined;
  /** Per-output-bit index into `enableExprs` / `EN[*]`. */
  outEnableIdx?: number[] | undefined;
  defaultBits: Array<0 | 1>;
  terms: PlaProductTerm[];
}

export interface InferredPlaSpec {
  instanceId: string;
  macroName: string;
  selectorSig: string;
  inputWidth: number;
  clockNet: string;
  enableExpr: VerilogExpr | null;
  /** Distinct enable guard expressions when multiple decode blocks share one AND-plane. */
  enableExprs: Array<VerilogExpr | null>;
  /** Output signals driven by this PLA (with their bit widths and enable-group indices). */
  outputSignals: Array<{ name: string; width: number; enableIdx: number }>;
  totalOutputBits: number;
  table: PlaTruthTable;
  sourceItems: Set<VerilogModuleItem>;
}

function unwrapSingleBlock(stmt: VerilogStmt): VerilogStmt {
  let cur = stmt;
  while (cur.kind === "block" && cur.statements.length === 1) {
    cur = cur.statements[0]!;
  }
  return cur;
}

function serializeExprKey(expr: VerilogExpr | null): string {
  if (!expr) return "<always>";
  switch (expr.kind) {
    case "identifier":
      return `id:${expr.name}`;
    case "number":
      return `num:${expr.raw}`;
    case "unary":
      return `u:${expr.op}(${serializeExprKey(expr.operand)})`;
    case "binary":
      return `b:${expr.op}(${serializeExprKey(expr.left)},${serializeExprKey(expr.right)})`;
    case "ternary":
      return `t:(${serializeExprKey(expr.condition)}?${serializeExprKey(expr.consequent)}:${serializeExprKey(expr.alternate)})`;
    case "index":
      return `idx:${serializeExprKey(expr.target)}[${serializeExprKey(expr.index)}]`;
    case "slice":
      return `sl:${serializeExprKey(expr.target)}[${serializeExprKey(expr.msb)}:${serializeExprKey(expr.lsb)}]`;
    case "concat":
      return `cat:{${expr.elements.map(serializeExprKey).join(",")}}`;
    default:
      return `other:${expr.kind}`;
  }
}

function evalConstInt(expr: VerilogExpr, params: ReadonlyMap<string, number>): number | null {
  switch (expr.kind) {
    case "number": {
      const raw = expr.raw.replace(/_/g, "").trim();
      if (/[xz?]/i.test(raw)) return null;
      const tick = raw.indexOf("'");
      if (tick >= 0) {
        const rest = raw.slice(tick + 1).toLowerCase();
        const base = rest[0] === "s" ? rest[1] : rest[0];
        const digits = rest[0] === "s" ? rest.slice(2) : rest.slice(1);
        const radix = base === "b" ? 2 : base === "o" ? 8 : base === "h" ? 16 : 10;
        const parsed = parseInt(digits, radix);
        return Number.isFinite(parsed) ? parsed : null;
      }
      const parsed = parseInt(raw, 10);
      return Number.isFinite(parsed) ? parsed : null;
    }
    case "identifier": {
      const p = params.get(expr.name);
      return p !== undefined ? p : null;
    }
    case "unary": {
      const v = evalConstInt(expr.operand, params);
      if (v === null) return null;
      if (expr.op === "+") return v;
      if (expr.op === "-") return -v;
      if (expr.op === "~") return ~v;
      if (expr.op === "!") return v === 0 ? 1 : 0;
      return null;
    }
    case "binary": {
      const l = evalConstInt(expr.left, params);
      const r = evalConstInt(expr.right, params);
      if (l === null || r === null) return null;
      switch (expr.op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "|":
          return l | r;
        case "&":
          return l & r;
        case "^":
          return l ^ r;
        case "<<":
          return l << r;
        case ">>":
          return l >>> r;
        default:
          return null;
      }
    }
    default:
      return null;
  }
}

function parseWildcardPattern(
  expr: VerilogExpr,
  width: number,
  params: ReadonlyMap<string, number>,
): { mask: number; value: number } | null {
  const fullMask = width >= 31 ? 0x7fffffff : (1 << width) - 1;
  if (expr.kind === "identifier") {
    const p = params.get(expr.name);
    if (p === undefined) return null;
    return { mask: fullMask, value: p & fullMask };
  }
  if (expr.kind !== "number") return null;

  const raw = expr.raw.replace(/_/g, "").trim();
  const tick = raw.indexOf("'");
  if (tick < 0) {
    const v = parseInt(raw, 10);
    if (!Number.isFinite(v)) return null;
    return { mask: fullMask, value: v & fullMask };
  }

  const rest = raw.slice(tick + 1).toLowerCase();
  const base = rest[0] === "s" ? rest[1] : rest[0];
  const digits = rest[0] === "s" ? rest.slice(2) : rest.slice(1);
  if (base === "b") {
    let mask = 0;
    let value = 0;
    for (let i = 0; i < width; i++) {
      const ch = i < digits.length ? digits[digits.length - 1 - i]! : "0";
      if (ch === "0") {
        mask |= 1 << i;
      } else if (ch === "1") {
        mask |= 1 << i;
        value |= 1 << i;
      } else if (ch === "x" || ch === "z" || ch === "?") {
        // Don't-care bit
      } else {
        return null;
      }
    }
    return { mask: mask & fullMask, value: value & fullMask };
  }
  if (base === "h") {
    let mask = 0;
    let value = 0;
    for (let d = 0; d * 4 < width; d++) {
      const ch = d < digits.length ? digits[digits.length - 1 - d]! : "0";
      if (ch === "x" || ch === "z" || ch === "?") continue;
      const nibble = parseInt(ch, 16);
      if (!Number.isFinite(nibble)) return null;
      for (let b = 0; b < 4 && d * 4 + b < width; b++) {
        const bitIdx = d * 4 + b;
        mask |= 1 << bitIdx;
        if (((nibble >>> b) & 1) !== 0) value |= 1 << bitIdx;
      }
    }
    return { mask: mask & fullMask, value: value & fullMask };
  }
  if (base === "d" || base === "o") {
    if (/[xz?]/i.test(digits)) return null;
    const v = parseInt(digits, base === "o" ? 8 : 10);
    if (!Number.isFinite(v)) return null;
    return { mask: fullMask, value: v & fullMask };
  }
  return null;
}

function collectWrittenSignals(stmt: VerilogStmt | undefined, out: Set<string>): void {
  if (!stmt) return;
  switch (stmt.kind) {
    case "block":
      for (const s of stmt.statements) collectWrittenSignals(s, out);
      return;
    case "blocking_assign":
    case "nonblocking_assign":
      if (stmt.lhs.kind === "identifier") out.add(stmt.lhs.name);
      else if ((stmt.lhs.kind === "index" || stmt.lhs.kind === "slice") && stmt.lhs.target.kind === "identifier") {
        out.add(stmt.lhs.target.name);
      }
      return;
    case "if":
      collectWrittenSignals(stmt.consequent, out);
      collectWrittenSignals(stmt.alternate, out);
      return;
    case "case":
      for (const it of stmt.items) collectWrittenSignals(it.statement, out);
      return;
    case "for":
      collectWrittenSignals(stmt.body, out);
      return;
    case "empty":
      return;
  }
}

interface CandidateDecodeBlock {
  item: VerilogModuleItem;
  clockNet: string;
  enableExpr: VerilogExpr | null;
  enableKey: string;
  selectorSig: string;
  targetSig: string;
  defaultVal: number | null;
  entries: Array<{ mask: number; value: number; assignVal: number }>;
}

/**
 * Infers registered decode PLA ROM hard macros (`PLA_ROM`) from groups of
 * `always @(posedge clk) if (enable) casex(selector) ...` constant-output decode tables
 * (e.g. microprocessor instruction decoders such as the MOS 6502 `IR` PLA).
 */
export function detectBehavioralPlas(
  mod: VerilogModule,
  params: ReadonlyMap<string, number>,
  signalWidth: ReadonlyMap<string, number>,
  excludedItems?: ReadonlySet<VerilogModuleItem>,
): InferredPlaSpec[] {
  // Count how many module items write each signal so we never hijack a register
  // that is also modified by another always/assign block.
  const writeCount = new Map<string, number>();
  const bumpWrite = (sig: string) => writeCount.set(sig, (writeCount.get(sig) ?? 0) + 1);
  for (const item of mod.items) {
    if (excludedItems?.has(item)) continue;
    if (item.kind === "assign") {
      if (item.lhs.kind === "identifier") bumpWrite(item.lhs.name);
    } else if (item.kind === "always") {
      const written = new Set<string>();
      collectWrittenSignals(item.body, written);
      for (const s of written) bumpWrite(s);
    } else if (item.kind === "instantiation") {
      for (const conn of item.connections) {
        if (conn.expr && conn.expr.kind === "identifier") bumpWrite(conn.expr.name);
      }
    }
  }

  const candidates: CandidateDecodeBlock[] = [];

  for (const item of mod.items) {
    if (excludedItems?.has(item)) continue;
    if (item.kind !== "always") continue;
    if (item.sensitivity.length !== 1) continue;
    const edge = item.sensitivity[0]!;
    if (edge.kind !== "posedge") continue;
    const clockNet = edge.signal;

    let body = unwrapSingleBlock(item.body);
    let enableExpr: VerilogExpr | null = null;
    if (body.kind === "if") {
      if (body.alternate) continue;
      enableExpr = body.condition;
      body = unwrapSingleBlock(body.consequent);
    }
    if (body.kind !== "case") continue;
    if (body.expression.kind !== "identifier") continue;
    const selectorSig = body.expression.name;
    const selWidth = signalWidth.get(selectorSig) ?? 1;
    if (selWidth < 4 || selWidth > 12) continue;

    let targetSig: string | null = null;
    let defaultVal: number | null = null;
    let valid = true;
    const entries: Array<{ mask: number; value: number; assignVal: number }> = [];

    for (const ci of body.items) {
      const st = unwrapSingleBlock(ci.statement);
      if (st.kind !== "nonblocking_assign" && st.kind !== "blocking_assign") {
        valid = false;
        break;
      }
      if (st.lhs.kind !== "identifier") {
        valid = false;
        break;
      }
      if (targetSig === null) targetSig = st.lhs.name;
      else if (targetSig !== st.lhs.name) {
        valid = false;
        break;
      }
      const assignVal = evalConstInt(st.rhs, params);
      if (assignVal === null) {
        valid = false;
        break;
      }
      if (ci.isDefault) {
        defaultVal = assignVal;
        continue;
      }
      for (const pat of ci.patterns) {
        const parsed = parseWildcardPattern(pat, selWidth, params);
        if (!parsed) {
          valid = false;
          break;
        }
        entries.push({ mask: parsed.mask, value: parsed.value, assignVal });
      }
      if (!valid) break;
    }

    if (!valid || !targetSig || entries.length === 0) continue;
    // Must be the sole writer of `targetSig` (and not a primary port to keep top-level port semantics simple)
    if ((writeCount.get(targetSig) ?? 0) !== 1) continue;
    if (mod.ports.has(targetSig)) continue;
    // Require explicit default so unassigned opcodes have deterministic PLA output values
    if (defaultVal === null) continue;

    candidates.push({
      item,
      clockNet,
      enableExpr,
      enableKey: serializeExprKey(enableExpr),
      selectorSig,
      targetSig,
      defaultVal,
      entries,
    });
  }

  // Group candidates by (clockNet, selectorSig) so multiple decode blocks with different
  // enable guards (e.g. `state == DECODE && RDY` vs `(state == DECODE || state == BRK0) && RDY`)
  // share a single unified top-of-die AND-plane with per-output enable gating.
  const groups = new Map<string, CandidateDecodeBlock[]>();
  for (const c of candidates) {
    const key = `${c.clockNet}::${c.selectorSig}`;
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push(c);
  }

  const results: InferredPlaSpec[] = [];
  let plaIndex = 0;

  for (const group of groups.values()) {
    const totalEntries = group.reduce((acc, g) => acc + g.entries.length, 0);
    if (group.length < 3 && totalEntries < 8) continue;

    const first = group[0]!;
    const inputWidth = signalWidth.get(first.selectorSig) ?? 8;
    const outputSignals: Array<{ name: string; width: number; enableIdx: number }> = [];
    const defaultBits: Array<0 | 1> = [];
    const outEnableIdx: number[] = [];
    const enableKeyToIdx = new Map<string, number>();
    const enableExprs: Array<VerilogExpr | null> = [];
    const sigOutOffset = new Map<string, number>();

    for (const blk of group) {
      let enIdx = enableKeyToIdx.get(blk.enableKey);
      if (enIdx === undefined) {
        enIdx = enableExprs.length;
        enableKeyToIdx.set(blk.enableKey, enIdx);
        enableExprs.push(blk.enableExpr);
      }
      const w = signalWidth.get(blk.targetSig) ?? 1;
      sigOutOffset.set(blk.targetSig, defaultBits.length);
      outputSignals.push({ name: blk.targetSig, width: w, enableIdx: enIdx });
      const def = blk.defaultVal ?? 0;
      for (let b = 0; b < w; b++) {
        defaultBits.push(((def >>> b) & 1) !== 0 ? 1 : 0);
        outEnableIdx.push(enIdx);
      }
    }

    // Merge identical (mask, value) product terms across decoded outputs while preserving
    // first-match priority order.
    const termIndexByKey = new Map<string, number>();
    const terms: PlaProductTerm[] = [];

    for (const blk of group) {
      const w = signalWidth.get(blk.targetSig) ?? 1;
      const baseOut = sigOutOffset.get(blk.targetSig)!;
      for (const entry of blk.entries) {
        const key = `${entry.mask}:${entry.value}`;
        let tidx = termIndexByKey.get(key);
        if (tidx === undefined) {
          tidx = terms.length;
          termIndexByKey.set(key, tidx);
          terms.push({ mask: entry.mask, value: entry.value, outputs: [] });
        }
        const term = terms[tidx]!;
        for (let b = 0; b < w; b++) {
          const outIdx = baseOut + b;
          const bitVal: 0 | 1 = ((entry.assignVal >>> b) & 1) !== 0 ? 1 : 0;
          if (!term.outputs.some((o) => o.outIdx === outIdx)) {
            term.outputs.push({ outIdx, bitVal });
          }
        }
      }
    }

    const totalOutputBits = defaultBits.length;
    const macroName = `PLA_ROM_${inputWidth}x${terms.length}x${totalOutputBits}`;
    const instanceId = `u_pla_${first.selectorSig.toLowerCase()}_${plaIndex++}`;
    const sourceItems = new Set<VerilogModuleItem>(group.map((g) => g.item));

    results.push({
      instanceId,
      macroName,
      selectorSig: first.selectorSig,
      inputWidth,
      clockNet: first.clockNet,
      enableExpr: enableExprs[0] ?? null,
      enableExprs,
      outputSignals,
      totalOutputBits,
      table: {
        inputWidth,
        outputCount: totalOutputBits,
        enableCount: enableExprs.length,
        outEnableIdx,
        defaultBits,
        terms,
      },
      sourceItems,
    });
  }

  return results;
}

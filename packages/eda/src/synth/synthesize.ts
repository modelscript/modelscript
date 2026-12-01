// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  parseVerilog,
  type BitRange,
  type VerilogDesign,
  type VerilogExpr,
  type VerilogFunctionDeclItem,
  type VerilogGenerateNode,
  type VerilogModule,
  type VerilogModuleItem,
  type VerilogStmt,
  type VerilogTypedefItem,
} from "@modelscript/verilog";
import { vhdlToVerilog, type VhdlDesignFile } from "@modelscript/vhdl";
import { buildPlaHardMacro, buildSramHardMacro } from "../pnr/stdcells.js";
import { AIG_FALSE, AIG_TRUE, AigGraph, aigIsInverted, aigNodeId, type AigLit } from "./aig.js";
import { detectBehavioralPlas, type InferredPlaSpec, type PlaTruthTable } from "./pla-infer.js";
import { detectBehavioralSrams } from "./sram-infer.js";
import { technologyMapAigWithCuts, type ExtraRootBinding } from "./techmap.js";
import { preprocessVerilog } from "./verilog-preprocess.js";

export type StdCellKind =
  | "INV_X1"
  | "INV_X2"
  | "BUF_X1"
  | "BUF_X2"
  | "BUF_X4"
  | "AND2_X1"
  | "NAND2_X1"
  | "OR2_X1"
  | "NOR2_X1"
  | "AND3_X1"
  | "NAND3_X1"
  | "OR3_X1"
  | "NOR3_X1"
  | "XOR2_X1"
  | "XNOR2_X1"
  | "MUX2_X1"
  | "AOI21_X1"
  | "OAI21_X1"
  | "DFF_X1"
  | "DFFR_X1"
  | "SRAM_1RW"
  | "PLA_ROM"
  | "TIEHI"
  | "TIELO";

export interface MappedGateCell {
  id: string;
  cellType: StdCellKind;
  macroName?: string | undefined;
  /** Functional floorplan group inferred from RTL hierarchy / signal provenance (e.g. "pla", "control", "datapath", "alu"). */
  regionGroup?: string | undefined;
  /** Bit-slice lane index for vector datapath flip-flops and combinational cones (e.g. 0..7 or 0..15). */
  bitSlice?: number | undefined;
  inputs: Record<string, string>;
  outputs: Record<string, string>;
}

export interface CustomMacroSpec {
  widthDb: number;
  heightDb: number;
  areaUm2: number;
  pins: Record<string, { xDb: number; yDb: number; layer: number }>;
  addrBits?: number | undefined;
  dataWidth?: number | undefined;
  plaInputs?: number | undefined;
  plaOutputs?: number | undefined;
  plaTerms?: number | undefined;
  plaTable?: PlaTruthTable | undefined;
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
  customMacros?: Record<string, CustomMacroSpec> | undefined;
}

export interface SynthesisDiagnostic {
  code: string;
  severity: "warning" | "error";
  message: string;
  moduleName: string;
  line?: number | undefined;
  column?: number | undefined;
}

export interface SynthesisResult {
  aig: AigGraph;
  netlist: MappedGateNetlist;
  diagnostics: SynthesisDiagnostic[];
}

export interface SynthesisOptions {
  /** Optional explicit top module name when synthesizing multi-module or multi-file designs. */
  topModule?: string | undefined;
  /** Additional Verilog or VHDL source strings concatenated into the module registry. */
  extraSources?: readonly string[] | undefined;
  /** Whether to use the `@modelscript/runtime` WASM AIG kernel when available (default: `true`). */
  useWasmAig?: boolean | undefined;
  /** Whether to optimize/sweep the AIG before technology mapping (default: `true`). */
  optimizeAig?: boolean | undefined;
  /** Optional cache of parsed `VerilogModule` ASTs keyed by module name. */
  moduleAstCache?: Map<string, VerilogModule> | undefined;
  /** Preprocessor macro definitions (`\`define`) injected prior to parsing. */
  defines?: Record<string, string> | undefined;
  /** Virtual `\`include` file contents keyed by path or basename. */
  includeFiles?: Record<string, string> | undefined;
  /** Technology mapper strategy: k-cut supergate mapper (default: `"cuts"`) or direct 2-input AIG mapper (`"direct"`). */
  techMapMode?: "cuts" | "direct" | undefined;
  /** Enable automatic behavioral `SRAM_1RW` hard-macro inference (default: `true`). */
  inferSram?: boolean | undefined;
  /** Minimum array capacity in bits for `SRAM_1RW` inference (default: `256`). */
  inferSramThresholdBits?: number | undefined;
  /** Enable automatic behavioral `PLA_ROM` decode-table hard-macro inference (default: `true`). */
  inferPla?: boolean | undefined;
}

const CELL_AREA_UM2: Record<StdCellKind, number> = {
  TIEHI: 0.448,
  TIELO: 0.448,
  INV_X1: 1.12,
  INV_X2: 1.568,
  BUF_X1: 1.568,
  BUF_X2: 2.24,
  BUF_X4: 3.584,
  NAND2_X1: 1.568,
  NOR2_X1: 1.568,
  AND2_X1: 2.016,
  OR2_X1: 2.016,
  NAND3_X1: 2.016,
  NOR3_X1: 2.016,
  AND3_X1: 2.464,
  OR3_X1: 2.464,
  XOR2_X1: 3.136,
  XNOR2_X1: 3.136,
  MUX2_X1: 3.136,
  AOI21_X1: 2.24,
  OAI21_X1: 2.24,
  DFF_X1: 5.376,
  DFFR_X1: 6.272,
  SRAM_1RW: 64.0,
  PLA_ROM: 96.0,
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

function parseVerilogPatternMask(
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

const MAX_STATIC_LOOP_ITERS = 512;

function substExprConst(expr: VerilogExpr, subst: ReadonlyMap<string, number>): VerilogExpr {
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

function substLhsConst(lhs: VerilogExpr, subst: ReadonlyMap<string, number>): VerilogExpr {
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

function substStmtConst(stmt: VerilogStmt, subst: ReadonlyMap<string, number>): VerilogStmt {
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

function substModuleItemConst(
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

function expandGenerateNodes(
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

function resizeBits(bits: readonly AigLit[], width: number, signExtend = false): AigLit[] {
  const out: AigLit[] = new Array(width);
  const fill = signExtend && bits.length > 0 ? bits[bits.length - 1]! : AIG_FALSE;
  for (let i = 0; i < width; i++) {
    out[i] = i < bits.length ? bits[i]! : fill;
  }
  return out;
}

function parseConstantBitsValue(bits: readonly AigLit[]): bigint | null {
  let val = 0n;
  for (let i = 0; i < bits.length; i++) {
    const b = bits[i]!;
    if (b === AIG_TRUE) val |= 1n << BigInt(i);
    else if (b !== AIG_FALSE) return null;
  }
  return val;
}

function hasTristateZLiteral(raw: string): boolean {
  return /^\d*'[bBoOdDhH][0-9a-fA-F_xXzZ?]*[zZ][0-9a-fA-F_xXzZ?]*$/.test(raw.trim());
}

interface ElaborateContext {
  aig: AigGraph;
  moduleRegistry: ReadonlyMap<string, VerilogModule>;
  prefix: string;
  boundInputs?: ReadonlyMap<string, AigLit[]> | undefined;
  paramOverrideValues?: ReadonlyMap<string, number> | undefined;
  visited: ReadonlySet<string>;
  diagnostics: SynthesisDiagnostic[];
  emittedDiagKeys: Set<string>;
  inferSram?: boolean | undefined;
  inferSramThresholdBits?: number | undefined;
  inferPla?: boolean | undefined;
  preEmittedCells?: MappedGateCell[] | undefined;
  extraRootBindings?: ExtraRootBinding[] | undefined;
  customMacros?: Record<string, CustomMacroSpec> | undefined;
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
  preEmittedCells: MappedGateCell[];
  extraRootBindings: ExtraRootBinding[];
  customMacros?: Record<string, CustomMacroSpec> | undefined;
} {
  const aig = context?.aig ?? new AigGraph();
  const moduleRegistry = context?.moduleRegistry ?? new Map<string, VerilogModule>([[mod.name, mod]]);
  const prefix = context?.prefix ?? "";
  const isTop = prefix.length === 0;
  const visited = context?.visited ?? new Set<string>([mod.name]);
  const diagnostics = context?.diagnostics ?? [];
  const emittedDiagKeys = context?.emittedDiagKeys ?? new Set<string>();

  const emitDiag = (
    code: string,
    severity: "warning" | "error",
    message: string,
    span?: { line: number; column: number },
  ): void => {
    const key = `${mod.name}:${code}:${span?.line ?? 0}:${span?.column ?? 0}:${message}`;
    if (emittedDiagKeys.has(key)) return;
    emittedDiagKeys.add(key);
    diagnostics.push({
      code,
      severity,
      message,
      moduleName: mod.name,
      line: span?.line,
      column: span?.column,
    });
  };

  const params = new Map<string, number>();
  const structLayouts = new Map<
    string,
    Map<string, { lo: number; hi: number; width: number; signed?: boolean | undefined; typeName?: string | undefined }>
  >();
  const registerTypedefItem = (td: VerilogTypedefItem): void => {
    if (td.typedefKind === "enum") {
      let nextVal = 0;
      for (const m of td.enumMembers ?? []) {
        const val = m.value ? evalConstNumber(m.value, params) : nextVal;
        params.set(m.name, val);
        nextVal = val + 1;
      }
      return;
    }
    if (td.typedefKind === "struct") {
      const layout = new Map<
        string,
        { lo: number; hi: number; width: number; signed?: boolean | undefined; typeName?: string | undefined }
      >();
      const fields = td.structFields ?? [];
      let bitPos = 0;
      for (let i = fields.length - 1; i >= 0; i--) {
        const f = fields[i]!;
        let w = f.range ? rangeWidth(f.range) : 1;
        if (!f.range && f.typeName && structLayouts.has(f.typeName)) {
          let nestedMax = 0;
          for (const nf of structLayouts.get(f.typeName)!.values()) {
            nestedMax = Math.max(nestedMax, nf.hi + 1);
          }
          if (nestedMax > 0) w = nestedMax;
        }
        layout.set(f.name, {
          lo: bitPos,
          hi: bitPos + w - 1,
          width: w,
          signed: f.signed,
          typeName: f.typeName,
        });
        bitPos += w;
      }
      structLayouts.set(td.name, layout);
    }
  };

  for (const item of mod.items) {
    if (item.kind === "typedef") registerTypedefItem(item);
  }
  for (const [k, p] of mod.parameters) {
    params.set(k, context?.paramOverrideValues?.get(k) ?? evalConstNumber(p.value, params));
  }
  if (context?.paramOverrideValues) {
    for (const [k, v] of context.paramOverrideValues) {
      params.set(k, v);
    }
  }

  const effectiveItems: VerilogModuleItem[] = [];
  for (const item of mod.items) {
    if (item.kind === "generate") {
      expandGenerateNodes(item.body, params, new Map<string, number>(), "", emitDiag, effectiveItems);
    } else {
      effectiveItems.push(item);
    }
  }

  const functions = new Map<string, VerilogFunctionDeclItem>();
  for (const item of effectiveItems) {
    if (item.kind === "typedef") registerTypedefItem(item);
    else if (item.kind === "function") functions.set(item.name, item);
  }

  const structTotalWidth = (tdName: string | undefined): number | undefined => {
    if (!tdName) return undefined;
    const layout = structLayouts.get(tdName);
    if (!layout || layout.size === 0) return undefined;
    let total = 0;
    for (const f of layout.values()) total = Math.max(total, f.hi + 1);
    return total > 0 ? total : undefined;
  };

  const preEmittedCells = context?.preEmittedCells ?? [];
  const extraRootBindings = context?.extraRootBindings ?? [];
  const customMacros = context?.customMacros ?? {};

  const inferredSrams =
    isTop && context?.inferSram !== false
      ? detectBehavioralSrams({ ...mod, items: effectiveItems }, params, context?.inferSramThresholdBits ?? 256)
      : new Map();
  const sramArrays = new Set<string>();
  const sramSourceItems = new Set<VerilogModuleItem>();
  for (const sram of inferredSrams.values()) {
    sramArrays.add(sram.arrayName);
    for (const srcItem of sram.sourceItems) sramSourceItems.add(srcItem);
  }

  const signalWidth = new Map<string, number>();
  const signalBits = new Map<string, AigLit[]>();
  const signalTypedef = new Map<string, string>();
  const signedSignals = new Set<string>();
  const outputOrder: string[] = [];

  for (const pName of mod.portOrder) {
    const p = mod.ports.get(pName);
    if (!p) continue;
    if (p.typedefName) signalTypedef.set(p.name, p.typedefName);
    const w = p.range ? rangeWidth(p.range) : (structTotalWidth(p.typedefName) ?? 1);
    signalWidth.set(p.name, w);
    if (p.signed) signedSignals.add(p.name);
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

  const arrayDecls = new Map<string, { lo: number; hi: number; elemWidth: number }>();
  const arrElemName = (arrName: string, idx: number): string => `${arrName}__arr_${idx}`;

  for (const [name, net] of mod.nets) {
    if (sramArrays.has(name)) continue;
    if (net.typedefName) signalTypedef.set(name, net.typedefName);
    if (net.signed || net.kind === "integer") signedSignals.add(name);
    if (net.arraySize) {
      const lo = Math.min(net.arraySize.msb, net.arraySize.lsb);
      const hi = Math.max(net.arraySize.msb, net.arraySize.lsb);
      const count = hi - lo + 1;
      if (count > 0 && count <= 64) {
        const elemW = net.range ? rangeWidth(net.range) : (structTotalWidth(net.typedefName) ?? 1);
        arrayDecls.set(name, { lo, hi, elemWidth: elemW });
        for (let idx = lo; idx <= hi; idx++) {
          const elemKey = arrElemName(name, idx);
          if (!signalWidth.has(elemKey)) {
            signalWidth.set(elemKey, elemW);
            if (net.signed || net.kind === "integer") signedSignals.add(elemKey);
            signalBits.set(elemKey, new Array<AigLit>(elemW).fill(AIG_FALSE));
          }
        }
        continue;
      }
    }
    if (signalWidth.has(name)) continue;
    const w = net.range ? rangeWidth(net.range) : (structTotalWidth(net.typedefName) ?? 1);
    signalWidth.set(name, w);
    const bits: AigLit[] = [];
    for (let i = 0; i < w; i++) {
      bits.push(AIG_FALSE);
    }
    signalBits.set(name, bits);
  }

  const resolveMemberAccess = (
    expr: Extract<VerilogExpr, { kind: "member" }>,
  ): { rootSig: string; lo: number; hi: number; width: number; signed: boolean } | null => {
    const chain: string[] = [expr.field];
    let cur: VerilogExpr = expr.target;
    while (cur.kind === "member") {
      chain.unshift(cur.field);
      cur = cur.target;
    }
    if (cur.kind !== "identifier") return null;
    let tdName = signalTypedef.get(cur.name);
    let lo = 0;
    let width = signalWidth.get(cur.name) ?? 1;
    let signed = signedSignals.has(cur.name);
    for (const fieldName of chain) {
      if (!tdName) return null;
      const layout = structLayouts.get(tdName);
      const f = layout?.get(fieldName);
      if (!f) return null;
      lo += f.lo;
      width = f.width;
      signed = Boolean(f.signed);
      tdName = f.typeName;
    }
    return { rootSig: cur.name, lo, hi: lo + width - 1, width, signed };
  };

  const unrollForStmt = (
    stmt: Extract<VerilogStmt, { kind: "for" }>,
    onIteration: (substitutedBody: VerilogStmt) => void,
  ): void => {
    let loopVar: string | undefined;
    let initVal = 0;
    if (stmt.init.kind === "blocking_assign" || stmt.init.kind === "nonblocking_assign") {
      if (stmt.init.lhs.kind === "identifier") loopVar = stmt.init.lhs.name;
      initVal = evalConstNumber(stmt.init.rhs, params);
    }
    if (!loopVar) {
      emitDiag("SYNTH_UNSUPPORTED_OP", "warning", "Unsupported 'for' loop initializer; loop skipped.", stmt.span);
      return;
    }
    const prevParam = params.get(loopVar);
    try {
      let curVal = initVal;
      params.set(loopVar, curVal);
      let iters = 0;
      while (evalConstNumber(stmt.condition, params) !== 0) {
        if (iters >= MAX_STATIC_LOOP_ITERS) {
          emitDiag(
            "SYNTH_UNSUPPORTED_OP",
            "warning",
            `Procedural 'for' loop for '${loopVar}' exceeded ${MAX_STATIC_LOOP_ITERS} iterations and was truncated.`,
            stmt.span,
          );
          break;
        }
        const subst = new Map<string, number>([[loopVar, curVal]]);
        onIteration(substStmtConst(stmt.body, subst));
        if (stmt.update.kind === "blocking_assign" || stmt.update.kind === "nonblocking_assign") {
          curVal = evalConstNumber(stmt.update.rhs, params);
        } else {
          curVal += 1;
        }
        params.set(loopVar, curVal);
        iters++;
      }
    } finally {
      if (prevParam !== undefined) params.set(loopVar, prevParam);
      else params.delete(loopVar);
    }
  };

  const inferredPlas: InferredPlaSpec[] =
    isTop && context?.inferPla !== false
      ? detectBehavioralPlas({ ...mod, items: effectiveItems }, params, signalWidth, sramSourceItems)
      : [];
  const plaSourceItems = new Set<VerilogModuleItem>();
  for (const pla of inferredPlas) {
    for (const srcItem of pla.sourceItems) plaSourceItems.add(srcItem);
  }

  // Register clocked flip-flop Q outputs as AIG pseudo-primary inputs first
  let detectedClockNet: string | undefined;
  let detectedResetNet: string | undefined;
  const distinctClockNets = new Set<string>();
  const latchedSignals = new Map<string, { clockNet: string; resetNet?: string | undefined }>();
  const alwaysWrites = new Map<object, Set<string>>();

  for (const item of effectiveItems) {
    if (sramSourceItems.has(item) || plaSourceItems.has(item)) continue;
    if (item.kind !== "always") continue;
    const edge = item.sensitivity.find((s) => s.kind === "posedge" || s.kind === "negedge");
    if (!edge || (edge.kind !== "posedge" && edge.kind !== "negedge")) continue;
    if (distinctClockNets.size > 0 && !distinctClockNets.has(edge.signal)) {
      emitDiag(
        "SYNTH_MULTI_CLOCK",
        "warning",
        `Module '${mod.name}' has multiple clock domains ('${detectedClockNet}' and '${edge.signal}').`,
        edge.span,
      );
    }
    distinctClockNets.add(edge.signal);
    detectedClockNet = detectedClockNet ?? edge.signal;
    const rstEdge = item.sensitivity.find(
      (s) => (s.kind === "posedge" || s.kind === "negedge") && s.signal !== edge.signal,
    );
    const rst = rstEdge && (rstEdge.kind === "posedge" || rstEdge.kind === "negedge") ? rstEdge.signal : undefined;
    const written = new Set<string>();
    alwaysWrites.set(item, written);

    const recordTarget = (lhs: VerilogExpr): void => {
      if (lhs.kind === "identifier") {
        if (signalWidth.has(lhs.name)) {
          written.add(lhs.name);
          latchedSignals.set(lhs.name, { clockNet: edge.signal, resetNet: rst });
        }
      } else if (lhs.kind === "index" && lhs.target.kind === "identifier") {
        const arrMeta = arrayDecls.get(lhs.target.name);
        if (arrMeta) {
          if (lhs.index.kind === "number" || (lhs.index.kind === "identifier" && params.has(lhs.index.name))) {
            const idx = evalConstNumber(lhs.index, params);
            if (idx >= arrMeta.lo && idx <= arrMeta.hi) {
              const eName = arrElemName(lhs.target.name, idx);
              written.add(eName);
              latchedSignals.set(eName, { clockNet: edge.signal, resetNet: rst });
            }
          } else {
            for (let idx = arrMeta.lo; idx <= arrMeta.hi; idx++) {
              const eName = arrElemName(lhs.target.name, idx);
              written.add(eName);
              latchedSignals.set(eName, { clockNet: edge.signal, resetNet: rst });
            }
          }
        } else if (signalWidth.has(lhs.target.name)) {
          written.add(lhs.target.name);
          latchedSignals.set(lhs.target.name, { clockNet: edge.signal, resetNet: rst });
        }
      } else if (lhs.kind === "slice" && lhs.target.kind === "identifier") {
        if (signalWidth.has(lhs.target.name)) {
          written.add(lhs.target.name);
          latchedSignals.set(lhs.target.name, { clockNet: edge.signal, resetNet: rst });
        }
      } else if (lhs.kind === "member") {
        const mem = resolveMemberAccess(lhs);
        if (mem && signalWidth.has(mem.rootSig)) {
          written.add(mem.rootSig);
          latchedSignals.set(mem.rootSig, { clockNet: edge.signal, resetNet: rst });
        }
      } else if (lhs.kind === "concat") {
        for (const el of lhs.elements) recordTarget(el);
      }
    };

    const collectWrites = (st: VerilogStmt): void => {
      if (st.kind === "block") st.statements.forEach(collectWrites);
      else if (st.kind === "if") {
        collectWrites(st.consequent);
        if (st.alternate) collectWrites(st.alternate);
      } else if (st.kind === "case") {
        st.items.forEach((it) => collectWrites(it.statement));
      } else if (st.kind === "for") {
        unrollForStmt(st, collectWrites);
      } else if (st.kind === "nonblocking_assign" || st.kind === "blocking_assign") {
        recordTarget(st.lhs);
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

  // Register inferred SRAM_1RW hard macros & expose RDATA[*] as AIG latch-Q boundaries
  const sramDeferredEval: Array<{
    instanceId: string;
    sram: typeof inferredSrams extends Map<string, infer V> ? V : never;
  }> = [];
  for (const sram of inferredSrams.values()) {
    detectedClockNet = detectedClockNet ?? sram.clockNet;
    const macroName = `SRAM_1RW_${sram.depth}x${sram.dataWidth}`;
    const macro = buildSramHardMacro(macroName, sram.addrBits, sram.dataWidth);
    customMacros[macroName] = {
      widthDb: macro.widthDb,
      heightDb: macro.heightDb,
      areaUm2: macro.areaUm2,
      pins: macro.pins,
      addrBits: sram.addrBits,
      dataWidth: sram.dataWidth,
    };

    const readSigW = signalWidth.get(sram.readTargetSig) ?? sram.dataWidth;
    const rdataBits: AigLit[] = [];
    const outputs: Record<string, string> = {};
    for (let i = 0; i < sram.dataWidth; i++) {
      const rName = `${prefix}${bitName(sram.readTargetSig, i, readSigW)}`;
      rdataBits.push(aig.addPrimaryInput(rName, true));
      const rPin = sram.dataWidth === 1 ? "RDATA" : `RDATA[${i}]`;
      outputs[rPin] = rName;
    }
    signalBits.set(sram.readTargetSig, resizeBits(rdataBits, readSigW));
    preEmittedCells.push({
      id: sram.instanceId,
      cellType: "SRAM_1RW",
      macroName,
      inputs: { CLK: sram.clockNet },
      outputs,
    });
    sramDeferredEval.push({ instanceId: sram.instanceId, sram });
  }

  // Register inferred PLA_ROM decode hard macros & expose decoded outputs as AIG latch-Q boundaries
  const plaDeferredEval: Array<{ instanceId: string; pla: InferredPlaSpec }> = [];
  for (const pla of inferredPlas) {
    detectedClockNet = detectedClockNet ?? pla.clockNet;
    const macro = buildPlaHardMacro(
      pla.macroName,
      pla.inputWidth,
      pla.totalOutputBits,
      pla.table.terms.length,
      pla.table,
    );
    customMacros[pla.macroName] = {
      widthDb: macro.widthDb,
      heightDb: macro.heightDb,
      areaUm2: macro.areaUm2,
      pins: macro.pins,
      plaInputs: pla.inputWidth,
      plaOutputs: pla.totalOutputBits,
      plaTerms: pla.table.terms.length,
      plaTable: pla.table,
    };

    const outputs: Record<string, string> = {};
    let outIdx = 0;
    for (const sig of pla.outputSignals) {
      const qBits: AigLit[] = [];
      for (let b = 0; b < sig.width; b++) {
        const outNet = `${prefix}${bitName(sig.name, b, sig.width)}`;
        qBits.push(aig.addPrimaryInput(outNet, true));
        const pinName = pla.totalOutputBits === 1 ? "OUT" : `OUT[${outIdx}]`;
        outputs[pinName] = outNet;
        outIdx++;
      }
      signalBits.set(sig.name, qBits);
    }

    preEmittedCells.push({
      id: pla.instanceId,
      cellType: "PLA_ROM",
      macroName: pla.macroName,
      regionGroup: "pla",
      inputs: { CLK: pla.clockNet },
      outputs,
    });
    plaDeferredEval.push({ instanceId: pla.instanceId, pla });
  }

  const isExprSigned = (expr: VerilogExpr): boolean => {
    switch (expr.kind) {
      case "identifier":
        return signedSignals.has(expr.name);
      case "number":
        return Boolean(expr.signed);
      case "member": {
        const mem = resolveMemberAccess(expr);
        return mem ? mem.signed : false;
      }
      case "call": {
        const fn = functions.get(expr.name);
        return Boolean(fn?.signed);
      }
      case "unary":
        return expr.op === "+" || expr.op === "-" || expr.op === "~" ? isExprSigned(expr.operand) : false;
      case "binary":
        if (expr.op === "<<" || expr.op === ">>" || expr.op === "<<<" || expr.op === ">>>") {
          return isExprSigned(expr.left);
        }
        if (
          expr.op === "&&" ||
          expr.op === "||" ||
          expr.op === "==" ||
          expr.op === "===" ||
          expr.op === "!=" ||
          expr.op === "!==" ||
          expr.op === "<" ||
          expr.op === "<=" ||
          expr.op === ">" ||
          expr.op === ">="
        ) {
          return false;
        }
        return isExprSigned(expr.left) && isExprSigned(expr.right);
      case "ternary":
        return isExprSigned(expr.consequent) && isExprSigned(expr.alternate);
      default:
        return false;
    }
  };

  const inferExprWidth = (expr: VerilogExpr): number | undefined => {
    switch (expr.kind) {
      case "identifier":
        return signalWidth.get(expr.name);
      case "number": {
        const m = /^(\d+)'/.exec(expr.raw.trim());
        return m ? Math.max(1, Number.parseInt(m[1]!, 10)) : expr.width;
      }
      case "index":
        if (expr.target.kind === "identifier") {
          const arrMeta = arrayDecls.get(expr.target.name);
          return arrMeta ? arrMeta.elemWidth : 1;
        }
        return 1;
      case "slice":
        if (expr.target.kind === "identifier") {
          const msb = evalConstNumber(expr.msb, params);
          const lsb = evalConstNumber(expr.lsb, params);
          return Math.max(1, Math.abs(msb - lsb) + 1);
        }
        return 1;
      case "concat": {
        let total = 0;
        for (const el of expr.elements) total += inferExprWidth(el) ?? 1;
        return Math.max(1, total);
      }
      case "replicate": {
        const cnt = Math.max(1, evalConstNumber(expr.count, params));
        let total = 0;
        for (const el of expr.elements) total += inferExprWidth(el) ?? 1;
        return Math.max(1, cnt * total);
      }
      case "unary":
        if (
          expr.op === "!" ||
          expr.op === "&" ||
          expr.op === "~&" ||
          expr.op === "|" ||
          expr.op === "~|" ||
          expr.op === "^" ||
          expr.op === "~^" ||
          expr.op === "^~"
        ) {
          return 1;
        }
        return inferExprWidth(expr.operand);
      case "binary": {
        if (
          expr.op === "&&" ||
          expr.op === "||" ||
          expr.op === "==" ||
          expr.op === "===" ||
          expr.op === "!=" ||
          expr.op === "!==" ||
          expr.op === "<" ||
          expr.op === "<=" ||
          expr.op === ">" ||
          expr.op === ">="
        ) {
          return 1;
        }
        if (expr.op === "<<" || expr.op === ">>" || expr.op === "<<<" || expr.op === ">>>") {
          return inferExprWidth(expr.left);
        }
        const lw = inferExprWidth(expr.left);
        const rw = inferExprWidth(expr.right);
        return lw !== undefined || rw !== undefined ? Math.max(lw ?? 0, rw ?? 0) : undefined;
      }
      case "ternary": {
        const tw = inferExprWidth(expr.consequent);
        const aw = inferExprWidth(expr.alternate);
        return tw !== undefined || aw !== undefined ? Math.max(tw ?? 0, aw ?? 0) : undefined;
      }
      case "call": {
        if (expr.name === "$clog2" || expr.name === "clog2") return 32;
        const fn = functions.get(expr.name);
        return fn ? (fn.returnRange ? rangeWidth(fn.returnRange) : 32) : 32;
      }
      case "member": {
        const mem = resolveMemberAccess(expr);
        return mem ? mem.width : 1;
      }
    }
  };

  const activeFunctions = new Set<string>();

  const evalExpr = (expr: VerilogExpr, env: ReadonlyMap<string, AigLit[]>, hintW?: number): AigLit[] => {
    switch (expr.kind) {
      case "number":
        if (hasTristateZLiteral(expr.raw)) {
          emitDiag(
            "SYNTH_TRISTATE",
            "warning",
            `Tri-state literal '${expr.raw}' in RHS expression lowered to 0 in 2-state synthesis.`,
            expr.span,
          );
        }
        return parseVerilogNumberBits(expr.raw, hintW);
      case "identifier": {
        if (params.has(expr.name)) {
          return parseVerilogNumberBits(String(params.get(expr.name)!), hintW ?? 4);
        }
        return env.get(expr.name) ?? [AIG_FALSE];
      }
      case "index": {
        if (expr.target.kind === "identifier") {
          const arrMeta = arrayDecls.get(expr.target.name);
          if (arrMeta) {
            if (expr.index.kind === "number" || (expr.index.kind === "identifier" && params.has(expr.index.name))) {
              const idx = evalConstNumber(expr.index, params);
              if (idx >= arrMeta.lo && idx <= arrMeta.hi) {
                return (
                  env.get(arrElemName(expr.target.name, idx)) ?? new Array<AigLit>(arrMeta.elemWidth).fill(AIG_FALSE)
                );
              }
              return new Array<AigLit>(arrMeta.elemWidth).fill(AIG_FALSE);
            }
            const idxBits = evalExpr(expr.index, env);
            let out =
              env.get(arrElemName(expr.target.name, arrMeta.lo)) ??
              new Array<AigLit>(arrMeta.elemWidth).fill(AIG_FALSE);
            for (let idx = arrMeta.lo + 1; idx <= arrMeta.hi; idx++) {
              const elemBits =
                env.get(arrElemName(expr.target.name, idx)) ?? new Array<AigLit>(arrMeta.elemWidth).fill(AIG_FALSE);
              const idxConst = parseVerilogNumberBits(String(idx), idxBits.length);
              const hit = aig.eq(idxBits, idxConst);
              out = out.map((b, k) => aig.mux(hit, elemBits[k] ?? AIG_FALSE, b));
            }
            return out;
          }
          const arr = env.get(expr.target.name) ?? [AIG_FALSE];
          if (expr.index.kind === "number" || (expr.index.kind === "identifier" && params.has(expr.index.name))) {
            const idx = evalConstNumber(expr.index, params);
            return [arr[idx] ?? AIG_FALSE];
          }
          const idxBits = evalExpr(expr.index, env);
          let bitOut = arr[0] ?? AIG_FALSE;
          for (let i = 1; i < arr.length; i++) {
            const idxConst = parseVerilogNumberBits(String(i), idxBits.length);
            bitOut = aig.mux(aig.eq(idxBits, idxConst), arr[i] ?? AIG_FALSE, bitOut);
          }
          return [bitOut];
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
        const unaryOp: string = expr.op;
        const unarySpan = expr.span;
        const isReductionOrLogical =
          expr.op === "!" ||
          expr.op === "&" ||
          expr.op === "~&" ||
          expr.op === "|" ||
          expr.op === "~|" ||
          expr.op === "^" ||
          expr.op === "~^" ||
          expr.op === "^~";
        const opHint = isReductionOrLogical ? inferExprWidth(expr.operand) : hintW;
        const opBits = evalExpr(expr.operand, env, opHint);
        switch (expr.op) {
          case "+":
            return opBits;
          case "-":
            return aig.neg(opBits);
          case "~":
            return opBits.map((b) => aig.not(b));
          case "!": {
            let anyOne = AIG_FALSE;
            for (const b of opBits) anyOne = aig.or(anyOne, b);
            return [aig.not(anyOne)];
          }
          case "&": {
            let acc = AIG_TRUE;
            for (const b of opBits) acc = aig.and(acc, b);
            return [acc];
          }
          case "~&": {
            let acc = AIG_TRUE;
            for (const b of opBits) acc = aig.and(acc, b);
            return [aig.not(acc)];
          }
          case "|": {
            let acc = AIG_FALSE;
            for (const b of opBits) acc = aig.or(acc, b);
            return [acc];
          }
          case "~|": {
            let acc = AIG_FALSE;
            for (const b of opBits) acc = aig.or(acc, b);
            return [aig.not(acc)];
          }
          case "^": {
            let acc = AIG_FALSE;
            for (const b of opBits) acc = aig.xor(acc, b);
            return [acc];
          }
          case "~^":
          case "^~": {
            let acc = AIG_FALSE;
            for (const b of opBits) acc = aig.xor(acc, b);
            return [aig.not(acc)];
          }
          default: {
            emitDiag(
              "SYNTH_UNSUPPORTED_OP",
              "warning",
              `Unsupported unary operator '${unaryOp}'; tied to constant 0.`,
              unarySpan,
            );
            return new Array<AigLit>(opBits.length).fill(AIG_FALSE);
          }
        }
      }
      case "binary": {
        const lKnown = inferExprWidth(expr.left);
        const rKnown = inferExprWidth(expr.right);

        if (
          expr.op === "&&" ||
          expr.op === "||" ||
          expr.op === "==" ||
          expr.op === "===" ||
          expr.op === "!=" ||
          expr.op === "!==" ||
          expr.op === "<" ||
          expr.op === "<=" ||
          expr.op === ">" ||
          expr.op === ">="
        ) {
          const lRaw = evalExpr(expr.left, env, lKnown ?? rKnown);
          const rRaw = evalExpr(expr.right, env, rKnown ?? lRaw.length);
          const cmpW = Math.max(lRaw.length, rRaw.length);
          const bothSigned = isExprSigned(expr.left) && isExprSigned(expr.right);
          const lCmp = resizeBits(lRaw, cmpW, bothSigned);
          const rCmp = resizeBits(rRaw, cmpW, bothSigned);

          switch (expr.op) {
            case "&&": {
              const la = lRaw.reduce((acc, b) => aig.or(acc, b), AIG_FALSE);
              const ra = rRaw.reduce((acc, b) => aig.or(acc, b), AIG_FALSE);
              return [aig.and(la, ra)];
            }
            case "||": {
              const la = lRaw.reduce((acc, b) => aig.or(acc, b), AIG_FALSE);
              const ra = rRaw.reduce((acc, b) => aig.or(acc, b), AIG_FALSE);
              return [aig.or(la, ra)];
            }
            case "==":
            case "===":
              return [aig.eq(lCmp, rCmp)];
            case "!=":
            case "!==":
              return [aig.not(aig.eq(lCmp, rCmp))];
            case "<":
              return [aig.lt(lCmp, rCmp, bothSigned)];
            case ">":
              return [aig.lt(rCmp, lCmp, bothSigned)];
            case "<=":
              return [aig.not(aig.lt(rCmp, lCmp, bothSigned))];
            case ">=":
              return [aig.not(aig.lt(lCmp, rCmp, bothSigned))];
          }
        }

        if (expr.op === "<<" || expr.op === ">>" || expr.op === "<<<" || expr.op === ">>>") {
          const lRaw = evalExpr(expr.left, env, hintW ?? lKnown);
          const rRaw = evalExpr(expr.right, env, rKnown);
          const w = hintW ?? lRaw.length;
          const lhsSigned = isExprSigned(expr.left);
          if (expr.op === "<<" || expr.op === "<<<") {
            const lShifted = resizeBits(lRaw, w, lhsSigned);
            return aig.shl(lShifted, rRaw);
          }
          const arith = expr.op === ">>>" && lhsSigned;
          const shiftW = Math.max(lRaw.length, w);
          const lShifted = resizeBits(lRaw, shiftW, arith);
          const res = aig.shr(lShifted, rRaw, arith);
          return resizeBits(res, w, arith);
        }

        const lRaw = evalExpr(expr.left, env, hintW ?? rKnown);
        const rRaw = evalExpr(expr.right, env, hintW ?? lKnown);
        const w = hintW ?? Math.max(lRaw.length, rRaw.length);
        const bothSigned = isExprSigned(expr.left) && isExprSigned(expr.right);
        const l = resizeBits(lRaw, w, bothSigned);
        const r = resizeBits(rRaw, w, bothSigned);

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
          case "+":
            return aig.add(l, r);
          case "-":
            return aig.sub(l, r);
          case "*": {
            if (w > 32) {
              emitDiag(
                "SYNTH_UNSUPPORTED_OP",
                "warning",
                `Multiplication width ${w} exceeds 32-bit AIG synthesis limit; clamping multiplier to 32 bits.`,
                expr.span,
              );
              const clamped = aig.mul(l.slice(0, 32), r.slice(0, 32));
              return resizeBits(clamped, w, false);
            }
            return aig.mul(l, r);
          }
          case "/":
          case "%": {
            const rConst = parseConstantBitsValue(rRaw);
            const rNeg = bothSigned && rRaw.length > 0 && rRaw[rRaw.length - 1] === AIG_TRUE;
            if (rConst !== null && !rNeg) {
              if (rConst === 0n) {
                return new Array<AigLit>(w).fill(AIG_FALSE);
              }
              if ((rConst & (rConst - 1n)) === 0n) {
                let shiftK = 0;
                let tmp = rConst;
                while (tmp > 1n) {
                  tmp >>= 1n;
                  shiftK++;
                }
                if (shiftK === 0) {
                  return expr.op === "/" ? l : new Array<AigLit>(w).fill(AIG_FALSE);
                }
                if (!bothSigned) {
                  if (expr.op === "/") {
                    return aig.shr(l, parseVerilogNumberBits(String(shiftK), 16), false);
                  }
                  const remOut = new Array<AigLit>(w).fill(AIG_FALSE);
                  const limit = Math.min(shiftK, w);
                  for (let i = 0; i < limit; i++) remOut[i] = l[i]!;
                  return remOut;
                }
                if (shiftK < w) {
                  const sign = l[w - 1]!;
                  const bias = (1n << BigInt(shiftK)) - 1n;
                  const biasBits: AigLit[] = new Array(w);
                  for (let i = 0; i < w; i++) {
                    biasBits[i] = ((bias >> BigInt(i)) & 1n) === 1n ? AIG_TRUE : AIG_FALSE;
                  }
                  const biased = aig.add(l, biasBits);
                  const numer = l.map((b, i) => aig.mux(sign, biased[i]!, b));
                  const shiftAmtBits = parseVerilogNumberBits(String(shiftK), 16);
                  const quot = aig.shr(numer, shiftAmtBits, true);
                  if (expr.op === "/") return quot;
                  return aig.sub(l, aig.shl(quot, shiftAmtBits));
                }
              }
            }
            if (w <= 16) {
              const { quot, rem } = aig.divMod(l, r, bothSigned);
              return expr.op === "/" ? quot : rem;
            }
            emitDiag(
              "SYNTH_UNSUPPORTED_OP",
              "warning",
              `Operator '${expr.op}' at width ${w} exceeds 16-bit restoring divider limit; tied to constant 0.`,
              expr.span,
            );
            return new Array<AigLit>(w).fill(AIG_FALSE);
          }
          default: {
            const badOp: string = expr.op;
            emitDiag(
              "SYNTH_UNSUPPORTED_OP",
              "warning",
              `Unsupported binary operator '${badOp}'; tied to constant 0.`,
              expr.span,
            );
            return new Array<AigLit>(w).fill(AIG_FALSE);
          }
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
      case "member": {
        const mem = resolveMemberAccess(expr);
        if (!mem) return [AIG_FALSE];
        const bits = env.get(mem.rootSig) ?? [AIG_FALSE];
        const out: AigLit[] = new Array(mem.width);
        for (let i = 0; i < mem.width; i++) {
          out[i] = bits[mem.lo + i] ?? AIG_FALSE;
        }
        return out;
      }
      case "call": {
        if (expr.name === "$clog2" || expr.name === "clog2") {
          const argVal = expr.args[0] ? evalConstNumber(expr.args[0], params) : 0;
          const v = argVal <= 1 ? 0 : Math.ceil(Math.log2(argVal));
          return parseVerilogNumberBits(String(v), hintW ?? 32);
        }
        const fn = functions.get(expr.name);
        if (!fn || activeFunctions.has(expr.name)) {
          emitDiag(
            "SYNTH_UNSUPPORTED_OP",
            "warning",
            activeFunctions.has(expr.name)
              ? `Recursive function call '${expr.name}' is not synthesizable; tied to constant 0.`
              : `Unsupported function call '${expr.name}'; tied to constant 0.`,
            expr.span,
          );
          return new Array<AigLit>(hintW ?? 1).fill(AIG_FALSE);
        }
        const retW = fn.returnRange ? rangeWidth(fn.returnRange) : (hintW ?? 32);
        const fnEnv = new Map(env);
        const savedWidths = new Map<string, number | undefined>();
        const savedTypedefs = new Map<string, string | undefined>();
        const saveScopeVar = (name: string, width: number, typedefName?: string): void => {
          if (!savedWidths.has(name)) savedWidths.set(name, signalWidth.get(name));
          if (!savedTypedefs.has(name)) savedTypedefs.set(name, signalTypedef.get(name));
          signalWidth.set(name, width);
          if (typedefName) signalTypedef.set(name, typedefName);
        };

        activeFunctions.add(expr.name);
        try {
          saveScopeVar(fn.name, retW);
          fnEnv.set(fn.name, new Array<AigLit>(retW).fill(AIG_FALSE));
          fn.inputs.forEach((inp, idx) => {
            const inpW = inp.range ? rangeWidth(inp.range) : (structTotalWidth(inp.typedefName) ?? 1);
            saveScopeVar(inp.name, inpW, inp.typedefName);
            const argExpr = expr.args[idx];
            const argBits = argExpr ? evalExpr(argExpr, env, inpW) : [AIG_FALSE];
            fnEnv.set(inp.name, resizeBits(argBits, inpW, Boolean(inp.signed)));
          });
          for (const loc of fn.locals) {
            const locW = loc.range ? rangeWidth(loc.range) : (structTotalWidth(loc.typedefName) ?? 1);
            saveScopeVar(loc.name, locW, loc.typedefName);
            const initBits = loc.initialValue
              ? evalExpr(loc.initialValue, fnEnv, locW)
              : new Array<AigLit>(locW).fill(AIG_FALSE);
            fnEnv.set(loc.name, resizeBits(initBits, locW, Boolean(loc.signed)));
          }
          execStmt(fn.body, fnEnv);
          return resizeBits(fnEnv.get(fn.name) ?? [AIG_FALSE], retW, Boolean(fn.signed));
        } finally {
          activeFunctions.delete(expr.name);
          for (const [k, oldW] of savedWidths) {
            if (oldW !== undefined) signalWidth.set(k, oldW);
            else signalWidth.delete(k);
          }
          for (const [k, oldTd] of savedTypedefs) {
            if (oldTd !== undefined) signalTypedef.set(k, oldTd);
            else signalTypedef.delete(k);
          }
        }
      }
    }
  };

  const exprBitWidth = (expr: VerilogExpr): number => {
    return inferExprWidth(expr) ?? 1;
  };

  const assignTarget = (lhs: VerilogExpr, val: AigLit[], env: Map<string, AigLit[]>): void => {
    if (lhs.kind === "identifier") {
      const w = signalWidth.get(lhs.name) ?? val.length;
      env.set(lhs.name, resizeBits(val, w));
    } else if (lhs.kind === "index" && lhs.target.kind === "identifier") {
      const arrMeta = arrayDecls.get(lhs.target.name);
      if (arrMeta) {
        if (lhs.index.kind === "number" || (lhs.index.kind === "identifier" && params.has(lhs.index.name))) {
          const idx = evalConstNumber(lhs.index, params);
          if (idx >= arrMeta.lo && idx <= arrMeta.hi) {
            env.set(arrElemName(lhs.target.name, idx), resizeBits(val, arrMeta.elemWidth));
          }
          return;
        }
        const idxBits = evalExpr(lhs.index, env);
        const resized = resizeBits(val, arrMeta.elemWidth);
        for (let idx = arrMeta.lo; idx <= arrMeta.hi; idx++) {
          const key = arrElemName(lhs.target.name, idx);
          const cur = env.get(key) ?? new Array<AigLit>(arrMeta.elemWidth).fill(AIG_FALSE);
          const hit = aig.eq(idxBits, parseVerilogNumberBits(String(idx), idxBits.length));
          env.set(
            key,
            cur.map((b, k) => aig.mux(hit, resized[k] ?? AIG_FALSE, b)),
          );
        }
        return;
      }
      const idx = evalConstNumber(lhs.index, params);
      const cur = [...(env.get(lhs.target.name) ?? [AIG_FALSE])];
      if (idx >= 0 && idx < cur.length) cur[idx] = val[0] ?? AIG_FALSE;
      env.set(lhs.target.name, cur);
    } else if (lhs.kind === "slice" && lhs.target.kind === "identifier") {
      const msb = evalConstNumber(lhs.msb, params);
      const lsb = evalConstNumber(lhs.lsb, params);
      const lo = Math.min(msb, lsb);
      const hi = Math.max(msb, lsb);
      const cur = [...(env.get(lhs.target.name) ?? [AIG_FALSE])];
      for (let i = lo; i <= hi; i++) {
        if (i >= 0 && i < cur.length) cur[i] = val[i - lo] ?? AIG_FALSE;
      }
      env.set(lhs.target.name, cur);
    } else if (lhs.kind === "member") {
      const mem = resolveMemberAccess(lhs);
      if (mem) {
        const totalW = signalWidth.get(mem.rootSig) ?? mem.hi + 1;
        const cur = resizeBits(env.get(mem.rootSig) ?? [], totalW);
        for (let i = mem.lo; i <= mem.hi; i++) {
          if (i >= 0 && i < cur.length) cur[i] = val[i - mem.lo] ?? AIG_FALSE;
        }
        env.set(mem.rootSig, cur);
      }
    } else if (lhs.kind === "concat") {
      let offset = 0;
      for (let i = lhs.elements.length - 1; i >= 0; i--) {
        const el = lhs.elements[i]!;
        const ew = exprBitWidth(el);
        assignTarget(el, val.slice(offset, offset + ew), env);
        offset += ew;
      }
    }
  };

  const matchCasePattern = (
    selBits: readonly AigLit[],
    pat: VerilogExpr,
    variant: "case" | "casex" | "casez",
    env: ReadonlyMap<string, AigLit[]>,
  ): AigLit => {
    if (variant !== "case") {
      const buildPatternMask = (expr: VerilogExpr, patHintW: number): Array<0 | 1 | null> | null => {
        if (expr.kind === "number") return parseVerilogPatternMask(expr.raw, variant, patHintW);
        if (expr.kind === "concat") {
          const out: Array<0 | 1 | null> = [];
          for (let i = expr.elements.length - 1; i >= 0; i--) {
            const sub = buildPatternMask(expr.elements[i]!, 1);
            if (!sub) return null;
            out.push(...sub);
          }
          return out;
        }
        return null;
      };
      const mask = buildPatternMask(pat, selBits.length);
      if (mask) {
        let m = AIG_TRUE;
        for (let k = 0; k < selBits.length; k++) {
          const expected = k < mask.length ? mask[k]! : 0;
          if (expected === null) continue;
          const bit = selBits[k] ?? AIG_FALSE;
          m = aig.and(m, expected === 1 ? bit : aig.not(bit));
        }
        return m;
      }
    }
    const patBits = evalExpr(pat, env, selBits.length);
    return aig.eq(selBits, patBits);
  };

  const execStmt = (stmt: VerilogStmt, env: Map<string, AigLit[]>): void => {
    switch (stmt.kind) {
      case "block":
        for (const s of stmt.statements) execStmt(s, env);
        return;
      case "blocking_assign":
      case "nonblocking_assign": {
        const targetW = exprBitWidth(stmt.lhs);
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
            match = aig.or(match, matchCasePattern(selBits, pat, stmt.variant, env));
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
      case "for":
        unrollForStmt(stmt, (body) => execStmt(body, env));
        return;
      case "empty":
        return;
    }
  };

  // Topological dependency ordering (Tarjan SCC) for combinational items + cycle detection
  interface SignalSliceRef {
    name: string;
    lo: number;
    hi: number;
    seqBoundary?: boolean | undefined;
  }
  interface CombUnit {
    kind: "wireInit" | "assign" | "gate" | "combAlways" | "instantiation";
    reads: SignalSliceRef[];
    writes: SignalSliceRef[];
    span: { line: number; column: number };
    run: () => void;
  }

  const slicesOverlap = (a: SignalSliceRef, b: SignalSliceRef): boolean =>
    a.name === b.name && a.lo <= b.hi && b.lo <= a.hi;

  const collectExprReads = (expr: VerilogExpr, reads: SignalSliceRef[], ignoreAssigned?: ReadonlySet<string>): void => {
    switch (expr.kind) {
      case "number":
        return;
      case "identifier":
        if (
          !params.has(expr.name) &&
          signalWidth.has(expr.name) &&
          !latchedSignals.has(expr.name) &&
          !ignoreAssigned?.has(expr.name)
        ) {
          reads.push({ name: expr.name, lo: 0, hi: Math.max(0, (signalWidth.get(expr.name) ?? 1) - 1) });
        }
        return;
      case "index":
        if (expr.target.kind === "identifier") {
          const arrMeta = arrayDecls.get(expr.target.name);
          if (arrMeta) {
            if (expr.index.kind === "number" || (expr.index.kind === "identifier" && params.has(expr.index.name))) {
              const idx = evalConstNumber(expr.index, params);
              if (idx >= arrMeta.lo && idx <= arrMeta.hi) {
                const eName = arrElemName(expr.target.name, idx);
                if (!latchedSignals.has(eName) && !ignoreAssigned?.has(eName)) {
                  reads.push({ name: eName, lo: 0, hi: Math.max(0, arrMeta.elemWidth - 1) });
                }
              }
            } else {
              for (let idx = arrMeta.lo; idx <= arrMeta.hi; idx++) {
                const eName = arrElemName(expr.target.name, idx);
                if (!latchedSignals.has(eName) && !ignoreAssigned?.has(eName)) {
                  reads.push({ name: eName, lo: 0, hi: Math.max(0, arrMeta.elemWidth - 1) });
                }
              }
              collectExprReads(expr.index, reads, ignoreAssigned);
            }
            return;
          }
          if (
            signalWidth.has(expr.target.name) &&
            !latchedSignals.has(expr.target.name) &&
            !ignoreAssigned?.has(expr.target.name)
          ) {
            if (expr.index.kind === "number" || (expr.index.kind === "identifier" && params.has(expr.index.name))) {
              const idx = evalConstNumber(expr.index, params);
              reads.push({ name: expr.target.name, lo: idx, hi: idx });
            } else {
              reads.push({
                name: expr.target.name,
                lo: 0,
                hi: Math.max(0, (signalWidth.get(expr.target.name) ?? 1) - 1),
              });
              collectExprReads(expr.index, reads, ignoreAssigned);
            }
            return;
          }
        }
        collectExprReads(expr.target, reads, ignoreAssigned);
        collectExprReads(expr.index, reads, ignoreAssigned);
        return;
      case "slice":
        if (expr.target.kind === "identifier" && signalWidth.has(expr.target.name)) {
          if (!latchedSignals.has(expr.target.name) && !ignoreAssigned?.has(expr.target.name)) {
            const msb = evalConstNumber(expr.msb, params);
            const lsb = evalConstNumber(expr.lsb, params);
            reads.push({ name: expr.target.name, lo: Math.min(msb, lsb), hi: Math.max(msb, lsb) });
          }
          return;
        }
        collectExprReads(expr.target, reads, ignoreAssigned);
        return;
      case "unary":
        collectExprReads(expr.operand, reads, ignoreAssigned);
        return;
      case "binary":
        collectExprReads(expr.left, reads, ignoreAssigned);
        collectExprReads(expr.right, reads, ignoreAssigned);
        return;
      case "ternary":
        collectExprReads(expr.condition, reads, ignoreAssigned);
        collectExprReads(expr.consequent, reads, ignoreAssigned);
        collectExprReads(expr.alternate, reads, ignoreAssigned);
        return;
      case "concat":
        for (const el of expr.elements) collectExprReads(el, reads, ignoreAssigned);
        return;
      case "replicate":
        for (const el of expr.elements) collectExprReads(el, reads, ignoreAssigned);
        return;
      case "call":
        for (const arg of expr.args) collectExprReads(arg, reads, ignoreAssigned);
        return;
      case "member": {
        const mem = resolveMemberAccess(expr);
        if (mem && signalWidth.has(mem.rootSig)) {
          if (!latchedSignals.has(mem.rootSig) && !ignoreAssigned?.has(mem.rootSig)) {
            reads.push({ name: mem.rootSig, lo: mem.lo, hi: mem.hi });
          }
          return;
        }
        collectExprReads(expr.target, reads, ignoreAssigned);
        return;
      }
    }
  };

  const collectLhsWrites = (
    lhs: VerilogExpr,
    writes: SignalSliceRef[],
    indexReads: SignalSliceRef[],
    seqBoundary = false,
  ): void => {
    if (lhs.kind === "identifier") {
      if (signalWidth.has(lhs.name)) {
        writes.push({
          name: lhs.name,
          lo: 0,
          hi: Math.max(0, (signalWidth.get(lhs.name) ?? 1) - 1),
          seqBoundary,
        });
      }
    } else if (lhs.kind === "index" && lhs.target.kind === "identifier") {
      const arrMeta = arrayDecls.get(lhs.target.name);
      if (arrMeta) {
        if (lhs.index.kind === "number" || (lhs.index.kind === "identifier" && params.has(lhs.index.name))) {
          const idx = evalConstNumber(lhs.index, params);
          if (idx >= arrMeta.lo && idx <= arrMeta.hi) {
            writes.push({
              name: arrElemName(lhs.target.name, idx),
              lo: 0,
              hi: Math.max(0, arrMeta.elemWidth - 1),
              seqBoundary,
            });
          }
        } else {
          for (let idx = arrMeta.lo; idx <= arrMeta.hi; idx++) {
            writes.push({
              name: arrElemName(lhs.target.name, idx),
              lo: 0,
              hi: Math.max(0, arrMeta.elemWidth - 1),
              seqBoundary,
            });
          }
          collectExprReads(lhs.index, indexReads);
        }
      } else if (signalWidth.has(lhs.target.name)) {
        if (lhs.index.kind === "number" || (lhs.index.kind === "identifier" && params.has(lhs.index.name))) {
          const idx = evalConstNumber(lhs.index, params);
          writes.push({ name: lhs.target.name, lo: idx, hi: idx, seqBoundary });
        } else {
          writes.push({
            name: lhs.target.name,
            lo: 0,
            hi: Math.max(0, (signalWidth.get(lhs.target.name) ?? 1) - 1),
            seqBoundary,
          });
          collectExprReads(lhs.index, indexReads);
        }
      }
    } else if (lhs.kind === "slice" && lhs.target.kind === "identifier") {
      if (signalWidth.has(lhs.target.name)) {
        const msb = evalConstNumber(lhs.msb, params);
        const lsb = evalConstNumber(lhs.lsb, params);
        writes.push({
          name: lhs.target.name,
          lo: Math.min(msb, lsb),
          hi: Math.max(msb, lsb),
          seqBoundary,
        });
      }
    } else if (lhs.kind === "member") {
      const mem = resolveMemberAccess(lhs);
      if (mem && signalWidth.has(mem.rootSig)) {
        writes.push({ name: mem.rootSig, lo: mem.lo, hi: mem.hi, seqBoundary });
      }
    } else if (lhs.kind === "concat") {
      for (const el of lhs.elements) collectLhsWrites(el, writes, indexReads, seqBoundary);
    }
  };

  const collectCombAlwaysIo = (
    stmt: VerilogStmt,
    reads: SignalSliceRef[],
    writes: SignalSliceRef[],
    assignedBefore: Set<string>,
  ): void => {
    switch (stmt.kind) {
      case "block":
        for (const s of stmt.statements) collectCombAlwaysIo(s, reads, writes, assignedBefore);
        return;
      case "blocking_assign":
      case "nonblocking_assign": {
        collectExprReads(stmt.rhs, reads, assignedBefore);
        const localWrites: SignalSliceRef[] = [];
        collectLhsWrites(stmt.lhs, localWrites, reads);
        for (const w of localWrites) {
          writes.push(w);
          const fullW = signalWidth.get(w.name) ?? 1;
          if (w.lo === 0 && w.hi >= fullW - 1) assignedBefore.add(w.name);
        }
        return;
      }
      case "if": {
        collectExprReads(stmt.condition, reads, assignedBefore);
        const thenAssigned = new Set(assignedBefore);
        const elseAssigned = new Set(assignedBefore);
        collectCombAlwaysIo(stmt.consequent, reads, writes, thenAssigned);
        if (stmt.alternate) collectCombAlwaysIo(stmt.alternate, reads, writes, elseAssigned);
        for (const k of thenAssigned) {
          if (elseAssigned.has(k)) assignedBefore.add(k);
        }
        return;
      }
      case "case": {
        collectExprReads(stmt.expression, reads, assignedBefore);
        for (const it of stmt.items) {
          for (const pat of it.patterns) {
            if (stmt.variant === "case") collectExprReads(pat, reads, assignedBefore);
          }
          collectCombAlwaysIo(it.statement, reads, writes, new Set(assignedBefore));
        }
        return;
      }
      case "for":
        unrollForStmt(stmt, (body) => collectCombAlwaysIo(body, reads, writes, assignedBefore));
        return;
      case "empty":
        return;
    }
  };

  const getSubmodRegisteredPorts = (subMod: VerilogModule): Set<string> => {
    const seqDriven = new Set<string>();
    const combDriven = new Set<string>();
    const collectTargetNames = (lhs: VerilogExpr, out: Set<string>): void => {
      if (lhs.kind === "identifier") out.add(lhs.name);
      else if ((lhs.kind === "index" || lhs.kind === "slice") && lhs.target.kind === "identifier") {
        out.add(lhs.target.name);
      } else if (lhs.kind === "member") {
        let cur: VerilogExpr = lhs.target;
        while (cur.kind === "member") cur = cur.target;
        if (cur.kind === "identifier") out.add(cur.name);
      } else if (lhs.kind === "concat") {
        for (const el of lhs.elements) collectTargetNames(el, out);
      }
    };
    const collectStmtNames = (st: VerilogStmt, out: Set<string>): void => {
      if (st.kind === "block") st.statements.forEach((s) => collectStmtNames(s, out));
      else if (st.kind === "if") {
        collectStmtNames(st.consequent, out);
        if (st.alternate) collectStmtNames(st.alternate, out);
      } else if (st.kind === "case") st.items.forEach((it) => collectStmtNames(it.statement, out));
      else if (st.kind === "for") collectStmtNames(st.body, out);
      else if (st.kind === "blocking_assign" || st.kind === "nonblocking_assign") collectTargetNames(st.lhs, out);
    };
    for (const [, net] of subMod.nets) {
      if (net.kind === "wire" && net.initialValue && !net.arraySize) combDriven.add(net.name);
    }
    for (const subItem of subMod.items) {
      if (subItem.kind === "assign") collectTargetNames(subItem.lhs, combDriven);
      else if (subItem.kind === "gate" && subItem.ports[0]) collectTargetNames(subItem.ports[0], combDriven);
      else if (subItem.kind === "instantiation") {
        for (const conn of subItem.connections) collectTargetNames(conn.expr, combDriven);
      } else if (subItem.kind === "always") {
        const clocked = subItem.sensitivity.some((s) => s.kind === "posedge" || s.kind === "negedge");
        collectStmtNames(subItem.body, clocked ? seqDriven : combDriven);
      }
    }
    const pureReg = new Set<string>();
    for (const s of seqDriven) {
      if (!combDriven.has(s)) pureReg.add(s);
    }
    return pureReg;
  };

  const combUnits: CombUnit[] = [];

  for (const [name, net] of mod.nets) {
    if (net.kind === "wire" && net.initialValue && !net.arraySize) {
      const reads: SignalSliceRef[] = [];
      collectExprReads(net.initialValue, reads);
      const writes: SignalSliceRef[] = [{ name, lo: 0, hi: Math.max(0, (signalWidth.get(name) ?? 1) - 1) }];
      const initExpr = net.initialValue;
      combUnits.push({
        kind: "wireInit",
        reads,
        writes,
        span: net.span,
        run: () => {
          const w = signalWidth.get(name) ?? 1;
          assignTarget({ kind: "identifier", name, span: net.span }, evalExpr(initExpr, signalBits, w), signalBits);
        },
      });
    }
  }

  for (const item of effectiveItems) {
    if (sramSourceItems.has(item)) continue;
    if (item.kind === "assign") {
      const reads: SignalSliceRef[] = [];
      const writes: SignalSliceRef[] = [];
      collectExprReads(item.rhs, reads);
      collectLhsWrites(item.lhs, writes, reads);
      combUnits.push({
        kind: "assign",
        reads,
        writes,
        span: item.span,
        run: () => {
          const w = exprBitWidth(item.lhs);
          assignTarget(item.lhs, evalExpr(item.rhs, signalBits, w), signalBits);
        },
      });
    } else if (item.kind === "gate") {
      const outExpr = item.ports[0];
      const inExprs = item.ports.slice(1);
      if (!outExpr || inExprs.length === 0) continue;
      if (
        item.gateType === "bufif0" ||
        item.gateType === "bufif1" ||
        item.gateType === "notif0" ||
        item.gateType === "notif1"
      ) {
        emitDiag(
          "SYNTH_TRISTATE",
          "warning",
          `Tri-state gate primitive '${item.gateType}' lowered to 2-state logic.`,
          item.span,
        );
      }
      const reads: SignalSliceRef[] = [];
      const writes: SignalSliceRef[] = [];
      for (const e of inExprs) collectExprReads(e, reads);
      collectLhsWrites(outExpr, writes, reads);
      combUnits.push({
        kind: "gate",
        reads,
        writes,
        span: item.span,
        run: () => {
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
          } else if (item.gateType === "notif0" || item.gateType === "notif1") {
            res = aig.not(res);
          }
          assignTarget(outExpr, [res], signalBits);
        },
      });
    } else if (item.kind === "always") {
      const isClocked = item.sensitivity.some((s) => s.kind === "posedge" || s.kind === "negedge");
      if (!isClocked) {
        const reads: SignalSliceRef[] = [];
        const writes: SignalSliceRef[] = [];
        collectCombAlwaysIo(item.body, reads, writes, new Set<string>());
        combUnits.push({
          kind: "combAlways",
          reads,
          writes,
          span: item.span,
          run: () => {
            execStmt(item.body, signalBits);
          },
        });
      }
    } else if (item.kind === "instantiation") {
      const subMod = moduleRegistry.get(item.moduleType);
      if (!subMod || visited.has(subMod.name) || visited.size >= 16) continue;
      const pureRegOutputs = getSubmodRegisteredPorts(subMod);
      const reads: SignalSliceRef[] = [];
      const writes: SignalSliceRef[] = [];
      item.connections.forEach((conn, idx) => {
        const portName = conn.portName ?? subMod.portOrder[idx];
        if (!portName) return;
        const subPort = subMod.ports.get(portName);
        if (!subPort) return;
        if (subPort.direction === "input") {
          collectExprReads(conn.expr, reads);
        } else {
          collectLhsWrites(conn.expr, writes, reads, pureRegOutputs.has(portName));
        }
      });
      combUnits.push({
        kind: "instantiation",
        reads,
        writes,
        span: item.span,
        run: () => {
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
            diagnostics,
            emittedDiagKeys,
            inferSram: false,
            preEmittedCells,
            extraRootBindings,
            customMacros,
          });
          detectedClockNet = detectedClockNet ?? subRes.clockNet;
          detectedResetNet = detectedResetNet ?? subRes.resetNet;

          for (const outBind of outputBindings) {
            const outBits = subRes.outputPortBits.get(outBind.portName);
            if (outBits) {
              assignTarget(outBind.expr, outBits, signalBits);
            }
          }
        },
      });
    }
  }

  // Build dependency adjacency list: edge u -> v means unit u reads a slice written by unit v (so v must run before u)
  const writersBySignal = new Map<string, Array<{ unitIdx: number; slice: SignalSliceRef }>>();
  for (let i = 0; i < combUnits.length; i++) {
    for (const w of combUnits[i]!.writes) {
      let arr = writersBySignal.get(w.name);
      if (!arr) {
        arr = [];
        writersBySignal.set(w.name, arr);
      }
      arr.push({ unitIdx: i, slice: w });
    }
  }

  const deps: number[][] = Array.from({ length: combUnits.length }, () => []);
  const combDeps: number[][] = Array.from({ length: combUnits.length }, () => []);
  const selfLoop = new Uint8Array(combUnits.length);

  for (let u = 0; u < combUnits.length; u++) {
    const unit = combUnits[u]!;
    const seenDep = new Set<number>();
    const seenCombDep = new Set<number>();
    for (const r of unit.reads) {
      const candidates = writersBySignal.get(r.name);
      if (!candidates) continue;
      for (const cand of candidates) {
        if (!slicesOverlap(r, cand.slice)) continue;
        if (cand.unitIdx === u) {
          selfLoop[u] = 1;
          continue;
        }
        if (!seenDep.has(cand.unitIdx)) {
          seenDep.add(cand.unitIdx);
          deps[u]!.push(cand.unitIdx);
        }
        if (!cand.slice.seqBoundary && !seenCombDep.has(cand.unitIdx)) {
          seenCombDep.add(cand.unitIdx);
          combDeps[u]!.push(cand.unitIdx);
        }
      }
    }
  }

  // Tarjan SCC on `deps` emits SCCs in topological dependency order (dependencies first)
  const nUnits = combUnits.length;
  const tarjanIndex = new Int32Array(nUnits).fill(-1);
  const tarjanLow = new Int32Array(nUnits);
  const onStack = new Uint8Array(nUnits);
  const sccStack: number[] = [];
  const topoSccs: number[][] = [];
  let curIndex = 0;

  const strongConnect = (v: number): void => {
    tarjanIndex[v] = curIndex;
    tarjanLow[v] = curIndex;
    curIndex++;
    sccStack.push(v);
    onStack[v] = 1;

    for (const w of deps[v]!) {
      if (tarjanIndex[w] === -1) {
        strongConnect(w);
        if (tarjanLow[w]! < tarjanLow[v]!) tarjanLow[v] = tarjanLow[w]!;
      } else if (onStack[w]) {
        if (tarjanIndex[w]! < tarjanLow[v]!) tarjanLow[v] = tarjanIndex[w]!;
      }
    }

    if (tarjanLow[v] === tarjanIndex[v]) {
      const scc: number[] = [];
      while (true) {
        const w = sccStack.pop()!;
        onStack[w] = 0;
        scc.push(w);
        if (w === v) break;
      }
      topoSccs.push(scc);
    }
  };

  for (let i = 0; i < nUnits; i++) {
    if (tarjanIndex[i] === -1) strongConnect(i);
  }

  const sccHasPureCombCycle = (scc: number[]): boolean => {
    if (scc.length === 1) return selfLoop[scc[0]!] === 1;
    const members = new Set(scc);
    const localIdx = new Int32Array(nUnits).fill(-1);
    const localLow = new Int32Array(nUnits);
    const localOn = new Uint8Array(nUnits);
    const localStack: number[] = [];
    let lc = 0;
    let foundCycle = false;
    const dfs = (u: number): void => {
      localIdx[u] = lc;
      localLow[u] = lc;
      lc++;
      localStack.push(u);
      localOn[u] = 1;
      for (const w of combDeps[u]!) {
        if (!members.has(w)) continue;
        if (localIdx[w] === -1) {
          dfs(w);
          if (localLow[w]! < localLow[u]!) localLow[u] = localLow[w]!;
        } else if (localOn[w]) {
          if (localIdx[w]! < localLow[u]!) localLow[u] = localIdx[w]!;
        }
      }
      if (localLow[u] === localIdx[u]) {
        let count = 0;
        while (true) {
          const x = localStack.pop()!;
          localOn[x] = 0;
          count++;
          if (x === u) break;
        }
        if (count > 1 || selfLoop[u] === 1) foundCycle = true;
      }
    };
    for (const u of scc) {
      if (localIdx[u] === -1) dfs(u);
    }
    return foundCycle;
  };

  for (const scc of topoSccs) {
    if (scc.length === 1 && !selfLoop[scc[0]!]) {
      combUnits[scc[0]!]!.run();
    } else {
      // Preserve source order inside SCC and break cycle cleanly
      const ordered = [...scc].sort((a, b) => a - b);
      if (sccHasPureCombCycle(ordered)) {
        const sigs = Array.from(new Set(ordered.flatMap((idx) => combUnits[idx]!.writes.map((w) => w.name))));
        emitDiag(
          "SYNTH_COMB_CYCLE",
          "warning",
          `Combinational dependency cycle detected involving signal(s): ${sigs.join(", ")}; breaking loop cleanly.`,
          combUnits[ordered[0]!]!.span,
        );
      }
      for (let pass = 0; pass < 2; pass++) {
        for (const idx of ordered) {
          combUnits[idx]!.run();
        }
      }
    }
  }

  // Evaluate inferred SRAM_1RW address, data & write-enable cones after combinational units settle
  for (const { instanceId, sram } of sramDeferredEval) {
    const weLit = sram.weExpr
      ? evalExpr(sram.weExpr, signalBits).reduce((acc, b) => aig.or(acc, b), AIG_FALSE)
      : AIG_TRUE;
    extraRootBindings.push({ targetCellId: instanceId, pin: "WE", lit: weLit });

    const waddrBits = resizeBits(evalExpr(sram.waddrExpr, signalBits, sram.addrBits), sram.addrBits);
    const wdataBits = resizeBits(evalExpr(sram.wdataExpr, signalBits, sram.dataWidth), sram.dataWidth);
    const raddrBits = resizeBits(evalExpr(sram.raddrExpr, signalBits, sram.addrBits), sram.addrBits);
    for (let i = 0; i < sram.addrBits; i++) {
      extraRootBindings.push({
        targetCellId: instanceId,
        pin: sram.addrBits === 1 ? "WADDR" : `WADDR[${i}]`,
        lit: waddrBits[i] ?? AIG_FALSE,
      });
      extraRootBindings.push({
        targetCellId: instanceId,
        pin: sram.addrBits === 1 ? "RADDR" : `RADDR[${i}]`,
        lit: raddrBits[i] ?? AIG_FALSE,
      });
    }
    for (let i = 0; i < sram.dataWidth; i++) {
      extraRootBindings.push({
        targetCellId: instanceId,
        pin: sram.dataWidth === 1 ? "WDATA" : `WDATA[${i}]`,
        lit: wdataBits[i] ?? AIG_FALSE,
      });
    }
  }

  // Evaluate inferred PLA_ROM enable & selector input cones after combinational units settle
  for (const { instanceId, pla } of plaDeferredEval) {
    const enLit = pla.enableExpr
      ? evalExpr(pla.enableExpr, signalBits).reduce((acc, b) => aig.or(acc, b), AIG_FALSE)
      : AIG_TRUE;
    extraRootBindings.push({ targetCellId: instanceId, pin: "EN", lit: enLit });

    const selBits = resizeBits(signalBits.get(pla.selectorSig) ?? [], pla.inputWidth);
    for (let i = 0; i < pla.inputWidth; i++) {
      extraRootBindings.push({
        targetCellId: instanceId,
        pin: pla.inputWidth === 1 ? "IN" : `IN[${i}]`,
        lit: selBits[i] ?? AIG_FALSE,
      });
    }
  }

  // Elaborate clocked always blocks into AIG latches (DFF / DFFR)
  for (const item of effectiveItems) {
    if (sramSourceItems.has(item) || plaSourceItems.has(item)) continue;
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

    const writtenInThisBlock = alwaysWrites.get(item);
    for (const [sigName, meta] of latchedSignals) {
      if (writtenInThisBlock && !writtenInThisBlock.has(sigName)) continue;
      const w = signalWidth.get(sigName) ?? 1;
      const qArr = signalBits.get(sigName) ?? [];
      const dArr = nextEnv.get(sigName) ?? qArr;
      const rArr = resetEnv?.get(sigName);
      for (let i = 0; i < w; i++) {
        const bName = `${prefix}${bitName(sigName, i, w)}`;
        const qLit = qArr[i]!;
        let dLit = dArr[i] ?? qLit;
        const rLit = rArr?.[i];
        const rstVal: 0 | 1 | undefined = rLit === AIG_TRUE ? 1 : rLit === AIG_FALSE ? 0 : undefined;
        // Never attach resetSig to registers that were not actually assigned in the reset branch (e.g. IRHOLD)
        let latchResetNet = rstVal !== undefined ? (resetSig ?? meta.resetNet) : meta.resetNet;
        let latchResetVal: 0 | 1 | undefined = latchResetNet ? rstVal : undefined;
        // For synchronous-only always @(posedge clk) blocks resetting a bit to 1, fold reset into D mux
        if (!meta.resetNet && resetSig && rstVal === 1 && inner.kind === "if") {
          const rstCondBits = evalExpr(inner.condition, signalBits);
          const rstLit = rstCondBits.reduce((acc, b) => aig.or(acc, b), AIG_FALSE);
          const posRstLit =
            inner.condition.kind === "unary" && inner.condition.operand.kind === "identifier"
              ? aig.not(rstLit)
              : rstLit;
          dLit = aig.mux(posRstLit, AIG_TRUE, dLit);
          latchResetNet = undefined;
          latchResetVal = undefined;
        }
        aig.addLatch({
          name: bName,
          qLit,
          dLit,
          clockNet: meta.clockNet,
          resetNet: latchResetNet,
          resetVal: latchResetVal,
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

  return {
    aig,
    clockNet: detectedClockNet,
    resetNet: detectedResetNet,
    outputOrder,
    outputPortBits,
    preEmittedCells,
    extraRootBindings,
    customMacros: Object.keys(customMacros).length > 0 ? customMacros : undefined,
  };
}

function sanitizeCellIdPart(name: string): string {
  return name.replace(/\[(\d+)\]/g, "_$1").replace(/[^A-Za-z0-9_]/g, "_");
}

function technologyMapAig(
  moduleName: string,
  aig: AigGraph,
  clockNet?: string,
  resetNet?: string,
  extra?: {
    preEmittedCells?: readonly MappedGateCell[] | undefined;
    extraRootBindings?: readonly ExtraRootBinding[] | undefined;
    customMacros?: Record<string, CustomMacroSpec> | undefined;
  },
): MappedGateNetlist {
  const extraBindings = extra?.extraRootBindings;
  const extraRoots = extraBindings?.map((b) => b.lit);
  const sweep = aig.sweepAndLevelize(extraRoots);
  const cells: MappedGateCell[] = [];
  const allNets = new Set<string>();
  const inputs: string[] = [];
  const outputs: string[] = [];

  for (const [piName, lit] of aig.primaryInputs) {
    const id = aigNodeId(lit);
    const node = aig.nodes[id];
    allNets.add(piName);
    if (node?.kind === "pi" && !node.isLatchQ) {
      inputs.push(piName);
    }
  }

  const posNetByNode = new Map<number, string>();
  const invNetByNode = new Map<number, string>();
  const usedCellIds = new Set<string>();
  const sinkLocalCounters = new Map<string, number>();
  let activeSinkSanitized = "top";

  const allocCellId = (baseId: string): string => {
    if (!usedCellIds.has(baseId)) {
      usedCellIds.add(baseId);
      return baseId;
    }
    let suffix = 2;
    while (usedCellIds.has(`${baseId}__${suffix}`)) suffix++;
    const unique = `${baseId}__${suffix}`;
    usedCellIds.add(unique);
    return unique;
  };

  const preEmittedById = new Map<string, MappedGateCell>();
  if (extra?.preEmittedCells) {
    for (const rawCell of extra.preEmittedCells) {
      const clonedInputs: Record<string, string> = { ...rawCell.inputs };
      const clonedOutputs: Record<string, string> = { ...rawCell.outputs };
      for (const n of Object.values(clonedInputs)) allNets.add(n);
      for (const n of Object.values(clonedOutputs)) allNets.add(n);
      const emittedCell: MappedGateCell = {
        id: allocCellId(rawCell.id),
        cellType: rawCell.cellType,
        ...(rawCell.macroName ? { macroName: rawCell.macroName } : {}),
        inputs: clonedInputs,
        outputs: clonedOutputs,
      };
      preEmittedById.set(rawCell.id, emittedCell);
      cells.push(emittedCell);
    }
  }

  const nextConeCellId = (): string => {
    const idx = sinkLocalCounters.get(activeSinkSanitized) ?? 0;
    sinkLocalCounters.set(activeSinkSanitized, idx + 1);
    return allocCellId(`c__${activeSinkSanitized}__${idx}`);
  };

  let tieLoNet: string | undefined;
  let tieHiNet: string | undefined;

  const getTieLo = (): string => {
    if (!tieLoNet) {
      tieLoNet = "__const_0";
      allNets.add(tieLoNet);
      cells.push({ id: allocCellId("tie__const_0"), cellType: "TIELO", inputs: {}, outputs: { Y: tieLoNet } });
    }
    return tieLoNet;
  };

  const getTieHi = (): string => {
    if (!tieHiNet) {
      tieHiNet = "__const_1";
      allNets.add(tieHiNet);
      cells.push({ id: allocCellId("tie__const_1"), cellType: "TIEHI", inputs: {}, outputs: { Y: tieHiNet } });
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
        cells.push({ id: nextConeCellId(), cellType: "INV_X1", inputs: { A: node.name }, outputs: { Y: invNet } });
      }
      return invNet;
    }

    // Ensure positive node net exists
    let posNet = posNetByNode.get(id);
    if (!posNet && node.kind === "and") {
      if (sweep.liveMask[id] !== 1) {
        throw new Error(`AIG sweep inconsistency: reachable node ${id} missing from liveMask`);
      }
      const aNet = resolveLitNet(node.left);
      const bNet = resolveLitNet(node.right);
      posNet = `__n${id}`;
      posNetByNode.set(id, posNet);
      allNets.add(posNet);
      cells.push({
        id: nextConeCellId(),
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
      cells.push({ id: nextConeCellId(), cellType: "INV_X1", inputs: { A: posNet }, outputs: { Y: invNet } });
    }
    return invNet;
  };

  // Map flip-flops
  for (const latch of aig.latches) {
    activeSinkSanitized = sanitizeCellIdPart(latch.name);
    const dNet = resolveLitNet(latch.dLit);
    const dWire = dNet === latch.name ? `${latch.name}__d` : dNet;
    allNets.add(latch.name);
    allNets.add(latch.clockNet);
    const dffId = allocCellId(`dff__${activeSinkSanitized}`);
    if (latch.resetNet && latch.resetVal === 1) {
      allNets.add(latch.resetNet);
      const dBarNet = `${latch.name}__d_n`;
      const qBarNet = `${latch.name}__q_n`;
      allNets.add(dBarNet);
      allNets.add(qBarNet);
      cells.push({
        id: allocCellId(`inv_d_${activeSinkSanitized}`),
        cellType: "INV_X1",
        inputs: { A: dWire },
        outputs: { Y: dBarNet },
      });
      cells.push({
        id: dffId,
        cellType: "DFFR_X1",
        inputs: { D: dBarNet, CLK: latch.clockNet, RST: latch.resetNet },
        outputs: { Q: qBarNet },
      });
      cells.push({
        id: allocCellId(`inv_q_${activeSinkSanitized}`),
        cellType: "INV_X1",
        inputs: { A: qBarNet },
        outputs: { Y: latch.name },
      });
    } else if (latch.resetNet) {
      allNets.add(latch.resetNet);
      cells.push({
        id: dffId,
        cellType: "DFFR_X1",
        inputs: { D: dWire, CLK: latch.clockNet, RST: latch.resetNet },
        outputs: { Q: latch.name },
      });
    } else {
      cells.push({
        id: dffId,
        cellType: "DFF_X1",
        inputs: { D: dWire, CLK: latch.clockNet },
        outputs: { Q: latch.name },
      });
    }
  }

  // Bind extra pin cones for pre-emitted macros (e.g., inferred SRAM_1RW control/address/data inputs)
  if (extraBindings) {
    for (const b of extraBindings) {
      activeSinkSanitized = sanitizeCellIdPart(`${b.targetCellId}_${b.pin}`);
      const srcNet = resolveLitNet(b.lit);
      allNets.add(srcNet);
      const targetCell = preEmittedById.get(b.targetCellId);
      if (targetCell) {
        targetCell.inputs[b.pin] = srcNet;
      }
    }
  }

  // Map primary outputs via buffers when needed so output port names are clean drivers
  for (const out of aig.outputs) {
    activeSinkSanitized = sanitizeCellIdPart(out.name);
    outputs.push(out.name);
    allNets.add(out.name);
    const srcNet = resolveLitNet(out.lit);
    if (srcNet !== out.name) {
      cells.push({
        id: nextConeCellId(),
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
    cellAreaUm2 +=
      c.macroName && extra?.customMacros?.[c.macroName]
        ? extra.customMacros[c.macroName]!.areaUm2
        : CELL_AREA_UM2[c.cellType];
    if (c.cellType === "DFF_X1" || c.cellType === "DFFR_X1" || c.cellType === "SRAM_1RW" || c.cellType === "PLA_ROM") {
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
    ...(extra?.customMacros ? { customMacros: extra.customMacros } : {}),
  };
}

function buildModuleRegistry(
  primaryDesign: VerilogDesign | null,
  extraSources?: readonly string[],
  moduleAstCache?: Map<string, VerilogModule>,
  preprocessOpts?: {
    defines?: Record<string, string> | undefined;
    includeFiles?: Record<string, string> | undefined;
    topModule?: string | undefined;
  },
  outDiagnostics?: SynthesisDiagnostic[],
): { modules: VerilogModule[]; byName: Map<string, VerilogModule> } {
  const byName = new Map<string, VerilogModule>();
  const modules: VerilogModule[] = [];

  const registerModule = (m: VerilogModule, updateCache: boolean) => {
    const existingIdx = modules.findIndex((existing) => existing.name === m.name);
    if (existingIdx >= 0) modules[existingIdx] = m;
    else modules.push(m);
    byName.set(m.name, m);
    if (updateCache) moduleAstCache?.set(m.name, m);
  };

  const registerDesign = (design: VerilogDesign) => {
    for (const m of design.modules) {
      registerModule(m, true);
    }
  };

  if (moduleAstCache) {
    for (const m of moduleAstCache.values()) {
      registerModule(m, false);
    }
  }

  if (extraSources) {
    for (const src of extraSources) {
      if (!src.trim()) continue;
      try {
        const isVhdl = detectRtlLanguage(src) === "vhdl";
        const asVerilog = isVhdl
          ? vhdlToVerilog(src)
          : (() => {
              const pp = preprocessVerilog(src, {
                defines: preprocessOpts?.defines,
                includeFiles: preprocessOpts?.includeFiles,
                moduleName: preprocessOpts?.topModule,
              });
              if (outDiagnostics) {
                for (const d of pp.diagnostics) {
                  outDiagnostics.push({
                    code: d.code,
                    severity: d.severity,
                    message: d.message,
                    moduleName: d.moduleName || preprocessOpts?.topModule || "TOP",
                    line: d.line,
                  });
                }
              }
              return pp.source;
            })();
        registerDesign(parseVerilog(asVerilog));
      } catch {
        // Ignore unparseable sibling buffers when building multi-file registry
      }
    }
  }
  if (primaryDesign) {
    registerDesign(primaryDesign);
  }
  return { modules, byName };
}

function collectInstantiatedModules(items: readonly VerilogModuleItem[], referenced: Set<string>): void {
  const walkGen = (nodes: readonly VerilogGenerateNode[]): void => {
    for (const n of nodes) {
      if (n.kind === "items") collectInstantiatedModules(n.moduleItems, referenced);
      else if (n.kind === "for") {
        collectInstantiatedModules(n.moduleItems, referenced);
        walkGen(n.items);
      } else if (n.kind === "if") {
        walkGen(n.consequent);
        if (n.alternate) walkGen(n.alternate);
      } else if (n.kind === "case") {
        for (const ci of n.items) walkGen(ci.nodes);
      }
    }
  };
  for (const item of items) {
    if (item.kind === "instantiation") referenced.add(item.moduleType);
    else if (item.kind === "generate") walkGen(item.body);
  }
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
    collectInstantiatedModules(m.items, referenced);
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
  const preDiagnostics: SynthesisDiagnostic[] = [];
  let primaryDesign: VerilogDesign | null = null;
  if (typeof input === "string") {
    if (input.trim().length > 0) {
      const pp = preprocessVerilog(input, {
        defines: options?.defines,
        includeFiles: options?.includeFiles,
        moduleName: options?.topModule,
      });
      for (const d of pp.diagnostics) {
        preDiagnostics.push({
          code: d.code,
          severity: d.severity,
          message: d.message,
          moduleName: d.moduleName || options?.topModule || "TOP",
          line: d.line,
        });
      }
      primaryDesign = parseVerilog(pp.source);
    }
  } else {
    primaryDesign = input;
  }

  const { modules, byName } = buildModuleRegistry(
    primaryDesign,
    options?.extraSources,
    options?.moduleAstCache,
    { defines: options?.defines, includeFiles: options?.includeFiles, topModule: options?.topModule },
    preDiagnostics,
  );
  const mod = selectTopModule(modules, byName, options?.topModule);
  if (!mod) {
    const emptyAig = new AigGraph({ useWasm: options?.useWasmAig });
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
      diagnostics: preDiagnostics,
    };
  }

  const diagnostics: SynthesisDiagnostic[] = [...preDiagnostics];
  const sharedAig = new AigGraph({ useWasm: options?.useWasmAig });
  const {
    aig: rawAig,
    clockNet,
    resetNet,
    preEmittedCells,
    extraRootBindings,
    customMacros,
  } = elaborateModule(mod, {
    aig: sharedAig,
    moduleRegistry: byName,
    prefix: "",
    visited: new Set<string>([mod.name]),
    diagnostics,
    emittedDiagKeys: new Set<string>(),
    inferSram: options?.inferSram,
    inferSramThresholdBits: options?.inferSramThresholdBits,
    inferPla: options?.inferPla,
  });
  let aig = rawAig;
  const extraRootLits = extraRootBindings.map((b) => b.lit);
  if (options?.optimizeAig ?? true) {
    aig = rawAig.optimize(extraRootLits);
    rawAig.dispose();
    for (let i = 0; i < extraRootBindings.length; i++) {
      extraRootBindings[i]!.lit = extraRootLits[i]!;
    }
  }
  const netlist =
    options?.techMapMode === "direct"
      ? technologyMapAig(mod.name, aig, clockNet, resetNet, {
          preEmittedCells,
          extraRootBindings,
          customMacros,
        })
      : technologyMapAigWithCuts(mod.name, aig, {
          clockNet,
          resetNet,
          preEmittedCells,
          extraRootBindings,
          customMacros,
        });
  annotateCellProvenance(netlist);
  return { aig, netlist, diagnostics };
}

/**
 * Classifies synthesized cells into architectural floorplan groups (`pla`, `alu`, `datapath`, `control`)
 * and datapath bit-slice indices (`0..N-1`) using hierarchical signal naming and reverse cone propagation.
 */
function annotateCellProvenance(netlist: MappedGateNetlist): void {
  const cells = netlist.cells;
  if (cells.length === 0) return;

  // Compute bit-width of each vector signal prefix from DFF Q outputs and primary ports
  const vectorMaxBit = new Map<string, number>();
  const registerVectorName = (sig: string): void => {
    const m = /^(.+)\[(\d+)\]$/.exec(sig);
    if (!m) return;
    const base = m[1]!;
    const bit = Number(m[2]);
    const prev = vectorMaxBit.get(base);
    if (prev === undefined || bit > prev) vectorMaxBit.set(base, bit);
  };
  for (const inp of netlist.inputs) registerVectorName(inp);
  for (const out of netlist.outputs) registerVectorName(out);
  for (const c of cells) {
    for (const outNet of Object.values(c.outputs)) registerVectorName(outNet);
  }

  const classifySignal = (sig: string): { group?: string | undefined; bitSlice?: number | undefined } => {
    const m = /^(.+)\[(\d+)\]$/.exec(sig);
    const base = m ? m[1]! : sig;
    const bit = m ? Number(m[2]) : undefined;
    const maxBit = vectorMaxBit.get(base) ?? 0;

    // Submodule instance prefix (e.g. `ALU.OUT[3]`, `u_alu__sum[2]`)
    const lowerBase = base.toLowerCase();
    if (
      lowerBase.includes("alu.") ||
      lowerBase.startsWith("alu_") ||
      lowerBase === "ai" ||
      lowerBase === "bi" ||
      lowerBase === "add" ||
      lowerBase === "bcd" ||
      lowerBase.includes("adc_bcd") ||
      lowerBase.includes("adj_bcd") ||
      lowerBase === "hc" ||
      lowerBase === "co" ||
      lowerBase === "ci" ||
      lowerBase === "az" ||
      lowerBase === "av" ||
      lowerBase === "an"
    ) {
      return { group: "alu", bitSlice: bit !== undefined && maxBit >= 3 ? bit : undefined };
    }

    // Wide vector registers / buses (>= 4 bits) -> datapath (excluding FSM state vectors)
    if (bit !== undefined && maxBit >= 3 && !/(?:^|\.)state$/i.test(base)) {
      return { group: "datapath", bitSlice: bit };
    }

    return { group: "control" };
  };

  // Build net -> driver cell index for reverse cone propagation
  const driverOfNet = new Map<string, number>();
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i]!;
    for (const outNet of Object.values(c.outputs)) {
      driverOfNet.set(outNet, i);
    }
  }

  // Seed provenance on hard macros, flip-flops, and primary-output drivers
  const queue: number[] = [];
  const visited = new Uint8Array(cells.length);
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i]!;
    if (c.cellType === "PLA_ROM") {
      c.regionGroup = "pla";
      visited[i] = 1;
      continue;
    }
    if (c.cellType === "SRAM_1RW") {
      c.regionGroup = "sram";
      visited[i] = 1;
      continue;
    }
    if (c.cellType === "DFF_X1" || c.cellType === "DFFR_X1") {
      const qNet = c.outputs["Q"];
      if (qNet) {
        const cls = classifySignal(qNet);
        if (cls.group) c.regionGroup = cls.group;
        if (cls.bitSlice !== undefined) c.bitSlice = cls.bitSlice;
      }
      visited[i] = 1;
      queue.push(i);
    }
  }

  const outSet = new Set(netlist.outputs);
  for (let i = 0; i < cells.length; i++) {
    if (visited[i]) continue;
    const c = cells[i]!;
    for (const outNet of Object.values(c.outputs)) {
      if (outSet.has(outNet)) {
        const cls = classifySignal(outNet);
        if (cls.group) c.regionGroup = cls.group;
        if (cls.bitSlice !== undefined) c.bitSlice = cls.bitSlice;
        visited[i] = 1;
        queue.push(i);
        break;
      }
    }
  }

  // Reverse BFS through combinational fanin cones so each gate inherits its sink's region & bit-slice
  let qHead = 0;
  while (qHead < queue.length) {
    const sinkIdx = queue[qHead++]!;
    const sink = cells[sinkIdx]!;
    for (const [pin, inNet] of Object.entries(sink.inputs)) {
      if (pin === "CLK" || pin === "RST" || pin === "R") continue;
      const drvIdx = driverOfNet.get(inNet);
      if (drvIdx === undefined || visited[drvIdx]) continue;
      const drv = cells[drvIdx]!;
      if (
        drv.cellType === "DFF_X1" ||
        drv.cellType === "DFFR_X1" ||
        drv.cellType === "SRAM_1RW" ||
        drv.cellType === "PLA_ROM"
      ) {
        continue;
      }
      drv.regionGroup = sink.regionGroup;
      drv.bitSlice = sink.bitSlice;
      visited[drvIdx] = 1;
      queue.push(drvIdx);
    }
  }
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

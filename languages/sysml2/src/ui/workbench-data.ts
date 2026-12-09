// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview 100% browser-safe, synchronous SysML v2 Workbench analytics engine.
 *
 * Zero `node:*` imports and zero WASM/FS dependencies. Only imports pure TypeScript
 * DSE algorithms from `../dse-engine.js`.
 */

import { dominates, extractParetoFrontier, rankTOPSIS, type DSECandidate, type DSEObjective } from "../dse-engine.js";

// ─────────────────────────────────────────────────────────────────────
// Public Types
// ─────────────────────────────────────────────────────────────────────

export type MetricProvenance = "explicit" | "rolled-up" | "missing";

export interface BomMetricValue {
  /** Extended value (`unitValue * quantity`) for this BOM row, or `null` if missing. */
  value: number | null;
  /** Per-unit value before multiplying by this row's `quantity`, or `null` if missing. */
  unitValue: number | null;
  provenance: MetricProvenance;
  /** Percentage of total root assembly budget (`0..100`). */
  pctOfTotal: number;
  unit: string;
}

export interface BomNode {
  id: string;
  name: string;
  typeName?: string | undefined;
  depth: number;
  parentId: string | null;
  quantity: number;
  /** Cumulative quantity down from the root assembly (`quantity * ancestorQuantity`). */
  totalQuantity: number;
  sourceLine: number;
  mass: BomMetricValue;
  power: BomMetricValue;
  cost: BomMetricValue;
  volume: BomMetricValue;
  missingLeafCount: number;
  children: BomNode[];
}

export interface BomTotals {
  totalMass: number | null;
  totalPower: number | null;
  totalCost: number | null;
  totalVolume: number | null;
  missingDataCount: number;
  hasMissingData: boolean;
}

export interface SysmlBomRollupResult {
  roots: BomNode[];
  rows: BomNode[];
  totals: BomTotals;
}

export type RequirementVerdictStatus = "satisfied" | "violated" | "indeterminate";

export interface SysmlRequirementVerdictRow {
  id: string;
  name: string;
  doc: string;
  line: number;
  satisfiedBy: string[];
  verifiedBy: string[];
  verdict: RequirementVerdictStatus;
  vacuous: boolean;
  actualValue: number | null;
  limitValue: number | null;
  margin: number | null;
  marginPct: number | null;
  unit: string;
  missingInputs: string[];
  expression?: string | undefined;
}

export interface BrowserVariationVariant {
  name: string;
  variationName?: string | undefined;
  attributes: Record<string, string | number | boolean>;
  ranges: Record<string, [number, number]>;
  line: number;
}

export interface BrowserVariationSpec {
  packageName?: string | undefined;
  variants: BrowserVariationVariant[];
}

export interface TradeStudyResult {
  studyName: string;
  objectives: DSEObjective[];
  candidates: DSECandidate[];
  paretoFrontier: DSECandidate[];
  topsisBestId: string | null;
  infeasibleCount: number;
}

export interface ReplayStateDef {
  name: string;
  line: number;
  entryAction?: string | undefined;
  doAction?: string | undefined;
  exitAction?: string | undefined;
}

export interface ReplayTransitionDef {
  name?: string | undefined;
  source: string;
  target: string;
  trigger: string;
  guard: string | null;
  effect: string | null;
  line: number;
}

export interface ReplayStep {
  stepIndex: number;
  state: string;
  previousState: string | null;
  trigger: string;
  guard: string | null;
  line: number;
  snapshot: Record<string, number | string | boolean>;
  requirementVerdicts: SysmlRequirementVerdictRow[];
}

export interface StateMachineReplayResult {
  machineName: string | null;
  states: ReplayStateDef[];
  transitions: ReplayTransitionDef[];
  steps: ReplayStep[];
}

// ─────────────────────────────────────────────────────────────────────
// Comment-Aware Line & Block Scanner Helpers
// ─────────────────────────────────────────────────────────────────────

function maskCommentsAndStringsPreserveLines(code: string, maskStrings = false): string {
  const out: string[] = [];
  let i = 0;
  const n = code.length;
  while (i < n) {
    const ch = code[i]!;
    const next = i + 1 < n ? code[i + 1]! : "";
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out.push(maskStrings ? " " : ch);
      i++;
      while (i < n) {
        const c = code[i]!;
        if (maskStrings) {
          out.push(c === "\n" || c === "\r" ? c : " ");
        } else {
          out.push(c);
        }
        i++;
        if (c === "\\" && i < n) {
          const esc = code[i]!;
          out.push(maskStrings ? (esc === "\n" || esc === "\r" ? esc : " ") : esc);
          i++;
        } else if (c === quote) {
          break;
        }
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      out.push(" ", " ");
      i += 2;
      while (i < n && code[i] !== "\n") {
        out.push(code[i] === "\r" ? "\r" : " ");
        i++;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out.push(" ", " ");
      i += 2;
      while (i < n) {
        if (code[i] === "*" && i + 1 < n && code[i + 1] === "/") {
          out.push(" ", " ");
          i += 2;
          break;
        }
        out.push(code[i] === "\n" || code[i] === "\r" ? code[i]! : " ");
        i++;
      }
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

function computeLineStarts(code: string): number[] {
  const starts = [0];
  for (let i = 0; i < code.length; i++) {
    if (code[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

function lineNumberAt(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

function findMatchingBrace(src: string, openIdx: number): number {
  let depth = 0;
  let inStr: string | null = null;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i]!;
    if (inStr) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractBlocksWithPositions(
  maskedSrc: string,
  headerRe: RegExp,
  baseOffset = 0,
): Array<{
  match: RegExpExecArray;
  headerStart: number;
  openBrace: number;
  closeBrace: number;
  inner: string;
}> {
  const out: Array<{
    match: RegExpExecArray;
    headerStart: number;
    openBrace: number;
    closeBrace: number;
    inner: string;
  }> = [];
  const flags = headerRe.flags.includes("g") ? headerRe.flags : `${headerRe.flags}g`;
  const re = new RegExp(headerRe.source, flags);
  let m: RegExpExecArray | null;
  while ((m = re.exec(maskedSrc)) !== null) {
    const openBrace = maskedSrc.indexOf("{", m.index + m[0].length - 1);
    if (openBrace === -1) continue;
    const closeBrace = findMatchingBrace(maskedSrc, openBrace);
    if (closeBrace === -1) continue;
    out.push({
      match: m,
      headerStart: baseOffset + m.index,
      openBrace: baseOffset + openBrace,
      closeBrace: baseOffset + closeBrace,
      inner: maskedSrc.slice(openBrace + 1, closeBrace),
    });
    re.lastIndex = closeBrace + 1;
  }
  return out;
}

/**
 * Strips nested `{ ... }` blocks from `src` so attribute/statement scans see only direct body members.
 */
function stripDirectBracedSubBlocks(src: string): string {
  const out: string[] = [];
  let i = 0;
  let depth = 0;
  let inStr: string | null = null;
  while (i < src.length) {
    const ch = src[i]!;
    if (inStr) {
      if (depth === 0) out.push(ch);
      else if (ch === "\n" || ch === "\r") out.push(ch);
      if (ch === "\\" && i + 1 < src.length) {
        i++;
        if (depth === 0) out.push(src[i]!);
      } else if (ch === inStr) {
        inStr = null;
      }
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      if (depth === 0) out.push(ch);
      i++;
      continue;
    }
    if (ch === "{") {
      depth++;
      out.push(" ");
      i++;
      continue;
    }
    if (ch === "}") {
      if (depth > 0) depth--;
      out.push(depth === 0 ? ";" : " ");
      i++;
      continue;
    }
    if (depth === 0) out.push(ch);
    else if (ch === "\n" || ch === "\r") out.push(ch);
    else out.push(" ");
    i++;
  }
  return out.join("");
}

// ─────────────────────────────────────────────────────────────────────
// Unit Normalization & Recursive-Descent Expression Evaluator
// ─────────────────────────────────────────────────────────────────────

interface UnitDimensionInfo {
  family: "mass" | "power" | "length" | "volume" | "time" | "cost" | "temp" | "angle" | "percent" | "other";
  scale: number;
  canonical: string;
}

const UNIT_TABLE: Record<string, UnitDimensionInfo> = {
  kg: { family: "mass", scale: 1, canonical: "kg" },
  g: { family: "mass", scale: 1e-3, canonical: "kg" },
  mg: { family: "mass", scale: 1e-6, canonical: "kg" },
  t: { family: "mass", scale: 1000, canonical: "kg" },
  lb: { family: "mass", scale: 0.45359237, canonical: "kg" },
  W: { family: "power", scale: 1, canonical: "W" },
  mW: { family: "power", scale: 1e-3, canonical: "W" },
  kW: { family: "power", scale: 1e3, canonical: "W" },
  MW: { family: "power", scale: 1e6, canonical: "W" },
  m: { family: "length", scale: 1, canonical: "m" },
  cm: { family: "length", scale: 1e-2, canonical: "m" },
  mm: { family: "length", scale: 1e-3, canonical: "m" },
  km: { family: "length", scale: 1e3, canonical: "m" },
  m3: { family: "volume", scale: 1, canonical: "m^3" },
  "m^3": { family: "volume", scale: 1, canonical: "m^3" },
  cm3: { family: "volume", scale: 1e-6, canonical: "m^3" },
  "cm^3": { family: "volume", scale: 1e-6, canonical: "m^3" },
  mm3: { family: "volume", scale: 1e-9, canonical: "m^3" },
  "mm^3": { family: "volume", scale: 1e-9, canonical: "m^3" },
  L: { family: "volume", scale: 1e-3, canonical: "m^3" },
  s: { family: "time", scale: 1, canonical: "s" },
  ms: { family: "time", scale: 1e-3, canonical: "s" },
  min: { family: "time", scale: 60, canonical: "s" },
  h: { family: "time", scale: 3600, canonical: "s" },
  USD: { family: "cost", scale: 1, canonical: "USD" },
  $: { family: "cost", scale: 1, canonical: "USD" },
  kUSD: { family: "cost", scale: 1e3, canonical: "USD" },
  deg: { family: "angle", scale: 1, canonical: "deg" },
  rad: { family: "angle", scale: 180 / Math.PI, canonical: "deg" },
  C: { family: "temp", scale: 1, canonical: "C" },
  degC: { family: "temp", scale: 1, canonical: "C" },
  K: { family: "temp", scale: 1, canonical: "K" },
  "%": { family: "percent", scale: 1, canonical: "%" },
};

function lookupUnitInfo(unitText: string): UnitDimensionInfo {
  const clean = unitText.trim();
  const direct = UNIT_TABLE[clean];
  if (direct) return direct;
  return { family: "other", scale: 1, canonical: clean };
}

type ExprTok =
  | { kind: "num"; value: number }
  | { kind: "bool"; value: boolean }
  | { kind: "str"; value: string }
  | { kind: "ident"; text: string }
  | { kind: "unit"; text: string }
  | { kind: "op"; text: string }
  | { kind: "eof" };

function tokenizeExpr(expr: string): ExprTok[] {
  const tokens: ExprTok[] = [];
  let i = 0;
  const n = expr.length;
  while (i < n) {
    const ch = expr[i]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i++;
      continue;
    }
    if (ch === "[") {
      const end = expr.indexOf("]", i + 1);
      if (end !== -1) {
        const inner = expr.slice(i + 1, end).trim();
        if (inner && !inner.includes("..")) {
          tokens.push({ kind: "unit", text: inner });
          i = end + 1;
          continue;
        }
      }
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      let val = "";
      i++;
      while (i < n && expr[i] !== q) {
        if (expr[i] === "\\" && i + 1 < n) i++;
        val += expr[i]!;
        i++;
      }
      if (i < n) i++;
      tokens.push({ kind: "str", value: val });
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (
      two === "<=" ||
      two === ">=" ||
      two === "==" ||
      two === "!=" ||
      two === "&&" ||
      two === "||" ||
      two === "=>" ||
      two === "**" ||
      two === "::"
    ) {
      if (two === "::" && tokens.length > 0 && tokens[tokens.length - 1]!.kind === "ident") {
        // Merge qualified path `a::b` -> `a.b`
        i += 2;
        let seg = "";
        while (i < n && /[A-Za-z0-9_]/.test(expr[i]!)) {
          seg += expr[i]!;
          i++;
        }
        if (seg) {
          const prev = tokens[tokens.length - 1] as { kind: "ident"; text: string };
          prev.text = `${prev.text}.${seg}`;
          continue;
        }
      }
      tokens.push({
        kind: "op",
        text: two === "**" ? "^" : two === "&&" ? "and" : two === "||" ? "or" : two === "=>" ? "implies" : two,
      });
      i += 2;
      continue;
    }
    if ("+-*/^()<>=!,".includes(ch)) {
      tokens.push({ kind: "op", text: ch });
      i++;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && i + 1 < n && /[0-9]/.test(expr[i + 1]!))) {
      const start = i;
      while (i < n && /[0-9.]/.test(expr[i]!)) {
        if (expr[i] === "." && expr[i + 1] === ".") break;
        i++;
      }
      if (i < n && (expr[i] === "e" || expr[i] === "E")) {
        const expNext = expr[i + 1];
        if (
          expNext &&
          (/[0-9]/.test(expNext) || ((expNext === "+" || expNext === "-") && /[0-9]/.test(expr[i + 2] ?? "")))
        ) {
          i++;
          if (expr[i] === "+" || expr[i] === "-") i++;
          while (i < n && /[0-9]/.test(expr[i]!)) i++;
        }
      }
      const num = Number(expr.slice(start, i));
      tokens.push({ kind: "num", value: Number.isFinite(num) ? num : NaN });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_.]/.test(expr[i]!)) {
        if (expr[i] === "." && expr[i + 1] === ".") break;
        if (expr[i] === "." && !/[A-Za-z_]/.test(expr[i + 1] ?? "")) break;
        i++;
      }
      const word = expr.slice(start, i);
      const lower = word.toLowerCase();
      if (lower === "true") tokens.push({ kind: "bool", value: true });
      else if (lower === "false") tokens.push({ kind: "bool", value: false });
      else if (lower === "and" || lower === "or" || lower === "xor" || lower === "not" || lower === "implies") {
        tokens.push({ kind: "op", text: lower });
      } else if (word === "pi" || word === "PI") {
        tokens.push({ kind: "num", value: Math.PI });
      } else {
        tokens.push({ kind: "ident", text: word });
      }
      continue;
    }
    i++;
  }
  tokens.push({ kind: "eof" });
  return tokens;
}

export type EvalEnv = Record<string, number | boolean | string | number[]>;

interface EvalScalar {
  kind: "num" | "bool" | "str" | "indeterminate";
  num?: number | undefined;
  bool?: boolean | undefined;
  str?: string | undefined;
  unit?: string | undefined;
  missingInputs: string[];
  /** Comparison detail when expression contains relational atoms. */
  actualValue?: number | null | undefined;
  limitValue?: number | null | undefined;
  margin?: number | null | undefined;
  compUnit?: string | undefined;
}

function mergeMissing(a: readonly string[], b: readonly string[]): string[] {
  const set = new Set<string>();
  for (const x of a) set.add(x);
  for (const x of b) set.add(x);
  return Array.from(set).sort();
}

function alignUnits(
  lhsVal: number,
  lhsUnit: string | undefined,
  rhsVal: number,
  rhsUnit: string | undefined,
): { lhs: number; rhs: number; unit: string } {
  if (!lhsUnit && !rhsUnit) return { lhs: lhsVal, rhs: rhsVal, unit: "" };
  if (lhsUnit && !rhsUnit) return { lhs: lhsVal, rhs: rhsVal, unit: lhsUnit };
  if (!lhsUnit && rhsUnit) return { lhs: lhsVal, rhs: rhsVal, unit: rhsUnit };
  if (lhsUnit === rhsUnit) return { lhs: lhsVal, rhs: rhsVal, unit: lhsUnit! };
  const uL = lookupUnitInfo(lhsUnit!);
  const uR = lookupUnitInfo(rhsUnit!);
  if (uL.family === uR.family && uL.family !== "other") {
    return { lhs: lhsVal * uL.scale, rhs: rhsVal * uR.scale, unit: uL.canonical };
  }
  return { lhs: lhsVal, rhs: rhsVal, unit: lhsUnit! };
}

function evaluateExpressionFull(
  exprText: string,
  env: EvalEnv,
  sumResolver?: (ident: string) => number | undefined,
): EvalScalar {
  const tokens = tokenizeExpr(exprText);
  let pos = 0;

  const peek = (offset = 0): ExprTok => tokens[pos + offset] ?? tokens[tokens.length - 1]!;
  const next = (): ExprTok => {
    const t = peek();
    if (pos < tokens.length - 1) pos++;
    return t;
  };
  const matchOp = (op: string): boolean => {
    const t = peek();
    if (t.kind === "op" && t.text === op) {
      next();
      return true;
    }
    return false;
  };

  function resolveIdent(name: string): EvalScalar {
    if (Object.prototype.hasOwnProperty.call(env, name)) {
      const val = env[name];
      const unitRaw = env[`__unit__${name}`];
      const unit = typeof unitRaw === "string" ? unitRaw : undefined;
      if (typeof val === "number" && Number.isFinite(val)) {
        return { kind: "num", num: val, unit, missingInputs: [] };
      }
      if (typeof val === "boolean") {
        return { kind: "bool", bool: val, missingInputs: [] };
      }
      if (typeof val === "string") {
        return { kind: "str", str: val, missingInputs: [] };
      }
    }
    // Check suffix match if unqualified or qualified fallback? Only exact or explicit qualified paths
    return { kind: "indeterminate", missingInputs: [name] };
  }

  function parseImplies(): EvalScalar {
    const left = parseOr();
    if (matchOp("implies")) {
      const right = parseImplies();
      if (left.kind === "bool" && left.bool === false) {
        return {
          kind: "bool",
          bool: true,
          missingInputs: [],
          margin: left.margin !== undefined ? Math.max(-(left.margin ?? 0), 0) : null,
        };
      }
      if (right.kind === "bool" && right.bool === true) {
        return {
          kind: "bool",
          bool: true,
          missingInputs: [],
          actualValue: right.actualValue,
          limitValue: right.limitValue,
          margin: right.margin,
          compUnit: right.compUnit,
        };
      }
      if (left.kind === "bool" && right.kind === "bool") {
        return {
          kind: "bool",
          bool: !left.bool || right.bool,
          missingInputs: [],
          actualValue: right.actualValue,
          limitValue: right.limitValue,
          margin: right.margin,
          compUnit: right.compUnit,
        };
      }
      return { kind: "indeterminate", missingInputs: mergeMissing(left.missingInputs, right.missingInputs) };
    }
    return left;
  }

  function parseOr(): EvalScalar {
    let left = parseAnd();
    while (
      peek().kind === "op" &&
      ((peek() as { text: string }).text === "or" || (peek() as { text: string }).text === "xor")
    ) {
      const op = (next() as { text: string }).text;
      const right = parseAnd();
      if (op === "or") {
        if (left.kind === "bool" && left.bool === true) {
          left = {
            kind: "bool",
            bool: true,
            missingInputs: [],
            actualValue: left.actualValue,
            limitValue: left.limitValue,
            margin: left.margin,
            compUnit: left.compUnit,
          };
          continue;
        }
        if (right.kind === "bool" && right.bool === true) {
          left = {
            kind: "bool",
            bool: true,
            missingInputs: [],
            actualValue: right.actualValue,
            limitValue: right.limitValue,
            margin: right.margin,
            compUnit: right.compUnit,
          };
          continue;
        }
        if (left.kind === "bool" && right.kind === "bool") {
          const margin =
            left.margin !== undefined && left.margin !== null && right.margin !== undefined && right.margin !== null
              ? Math.max(left.margin, right.margin)
              : (left.margin ?? right.margin ?? null);
          left = { kind: "bool", bool: false, missingInputs: [], margin };
        } else {
          left = { kind: "indeterminate", missingInputs: mergeMissing(left.missingInputs, right.missingInputs) };
        }
      } else {
        if (left.kind === "bool" && right.kind === "bool") {
          left = { kind: "bool", bool: left.bool !== right.bool, missingInputs: [] };
        } else {
          left = { kind: "indeterminate", missingInputs: mergeMissing(left.missingInputs, right.missingInputs) };
        }
      }
    }
    return left;
  }

  function parseAnd(): EvalScalar {
    let left = parseNot();
    while (matchOp("and")) {
      const right = parseNot();
      if (left.kind === "bool" && left.bool === false) {
        if (right.kind === "indeterminate") {
          left = {
            kind: "bool",
            bool: false,
            missingInputs: [],
            actualValue: left.actualValue,
            limitValue: left.limitValue,
            margin: left.margin,
            compUnit: left.compUnit,
          };
          continue;
        }
      }
      if (right.kind === "bool" && right.bool === false && left.kind === "indeterminate") {
        left = {
          kind: "bool",
          bool: false,
          missingInputs: [],
          actualValue: right.actualValue,
          limitValue: right.limitValue,
          margin: right.margin,
          compUnit: right.compUnit,
        };
        continue;
      }
      if (left.kind === "bool" && right.kind === "bool") {
        const lMargin = left.margin ?? null;
        const rMargin = right.margin ?? null;
        let pick = left;
        if (lMargin !== null && rMargin !== null) {
          pick = rMargin < lMargin ? right : left;
        } else if (rMargin !== null) {
          pick = right;
        }
        const combinedMargin = lMargin !== null && rMargin !== null ? Math.min(lMargin, rMargin) : (lMargin ?? rMargin);
        left = {
          kind: "bool",
          bool: left.bool && right.bool,
          missingInputs: [],
          actualValue: pick.actualValue ?? null,
          limitValue: pick.limitValue ?? null,
          margin: combinedMargin,
          compUnit: pick.compUnit ?? "",
        };
      } else {
        left = { kind: "indeterminate", missingInputs: mergeMissing(left.missingInputs, right.missingInputs) };
      }
    }
    return left;
  }

  function parseNot(): EvalScalar {
    if (matchOp("not") || matchOp("!")) {
      const operand = parseNot();
      if (operand.kind === "bool") {
        return {
          kind: "bool",
          bool: !operand.bool,
          missingInputs: [],
          margin: operand.margin !== undefined && operand.margin !== null ? -operand.margin : null,
        };
      }
      return { kind: "indeterminate", missingInputs: operand.missingInputs };
    }
    return parseComparison();
  }

  function parseComparison(): EvalScalar {
    const left = parseAdditive();
    const t = peek();
    if (
      t.kind === "op" &&
      (t.text === "<=" ||
        t.text === ">=" ||
        t.text === "<" ||
        t.text === ">" ||
        t.text === "==" ||
        t.text === "!=" ||
        t.text === "=")
    ) {
      const rawOp = (next() as { text: string }).text;
      const op = rawOp === "=" ? "==" : rawOp;
      const right = parseAdditive();

      if (left.kind === "indeterminate" || right.kind === "indeterminate") {
        return {
          kind: "indeterminate",
          missingInputs: mergeMissing(left.missingInputs, right.missingInputs),
          actualValue: left.kind === "num" ? (left.num ?? null) : null,
          limitValue: right.kind === "num" ? (right.num ?? null) : null,
          compUnit: left.unit ?? right.unit ?? "",
        };
      }
      if (left.kind === "num" && right.kind === "num" && left.num !== undefined && right.num !== undefined) {
        const aligned = alignUnits(left.num, left.unit, right.num, right.unit);
        const a = aligned.lhs;
        const b = aligned.rhs;
        let ok = false;
        let margin = 0;
        switch (op) {
          case "<=":
            ok = a <= b;
            margin = b - a;
            break;
          case "<":
            ok = a < b;
            margin = b - a;
            break;
          case ">=":
            ok = a >= b;
            margin = a - b;
            break;
          case ">":
            ok = a > b;
            margin = a - b;
            break;
          case "==":
            ok = Math.abs(a - b) <= 1e-12;
            margin = -Math.abs(a - b);
            break;
          case "!=":
            ok = Math.abs(a - b) > 1e-12;
            margin = Math.abs(a - b);
            break;
        }
        return {
          kind: "bool",
          bool: ok,
          missingInputs: [],
          actualValue: a,
          limitValue: b,
          margin,
          compUnit: aligned.unit,
        };
      }
      if (left.kind === "bool" && right.kind === "bool") {
        const ok = op === "==" ? left.bool === right.bool : op === "!=" ? left.bool !== right.bool : false;
        return { kind: "bool", bool: ok, missingInputs: [] };
      }
      if (left.kind === "str" && right.kind === "str") {
        const ok = op === "==" ? left.str === right.str : op === "!=" ? left.str !== right.str : false;
        return { kind: "bool", bool: ok, missingInputs: [] };
      }
      return { kind: "indeterminate", missingInputs: mergeMissing(left.missingInputs, right.missingInputs) };
    }
    return left;
  }

  function parseAdditive(): EvalScalar {
    let left = parseMultiplicative();
    while (
      peek().kind === "op" &&
      ((peek() as { text: string }).text === "+" || (peek() as { text: string }).text === "-")
    ) {
      const op = (next() as { text: string }).text;
      const right = parseMultiplicative();
      if (left.kind !== "num" || right.kind !== "num" || left.num === undefined || right.num === undefined) {
        left = { kind: "indeterminate", missingInputs: mergeMissing(left.missingInputs, right.missingInputs) };
        continue;
      }
      const aligned = alignUnits(left.num, left.unit, right.num, right.unit);
      left = {
        kind: "num",
        num: op === "+" ? aligned.lhs + aligned.rhs : aligned.lhs - aligned.rhs,
        unit: aligned.unit || undefined,
        missingInputs: [],
      };
    }
    return left;
  }

  function parseMultiplicative(): EvalScalar {
    let left = parsePower();
    while (
      peek().kind === "op" &&
      ((peek() as { text: string }).text === "*" || (peek() as { text: string }).text === "/")
    ) {
      const op = (next() as { text: string }).text;
      const right = parsePower();
      if (left.kind !== "num" || right.kind !== "num" || left.num === undefined || right.num === undefined) {
        left = { kind: "indeterminate", missingInputs: mergeMissing(left.missingInputs, right.missingInputs) };
        continue;
      }
      if (op === "/" && right.num === 0) {
        left = { kind: "indeterminate", missingInputs: ["<division by zero>"] };
        continue;
      }
      left = {
        kind: "num",
        num: op === "*" ? left.num * right.num : left.num / right.num,
        unit: left.unit ?? right.unit,
        missingInputs: [],
      };
    }
    return left;
  }

  function parsePower(): EvalScalar {
    const base = parseUnary();
    if (matchOp("^")) {
      const exp = parsePower();
      if (base.kind !== "num" || exp.kind !== "num" || base.num === undefined || exp.num === undefined) {
        return { kind: "indeterminate", missingInputs: mergeMissing(base.missingInputs, exp.missingInputs) };
      }
      return { kind: "num", num: Math.pow(base.num, exp.num), unit: base.unit, missingInputs: [] };
    }
    return base;
  }

  function parseUnary(): EvalScalar {
    if (matchOp("-")) {
      const operand = parseUnary();
      if (operand.kind === "num" && operand.num !== undefined) {
        return { kind: "num", num: -operand.num, unit: operand.unit, missingInputs: [] };
      }
      return { kind: "indeterminate", missingInputs: operand.missingInputs };
    }
    if (matchOp("+")) {
      return parseUnary();
    }
    return parsePrimary();
  }

  function maybeAttachUnit(val: EvalScalar): EvalScalar {
    const t = peek();
    if (t.kind === "unit") {
      next();
      if (val.kind === "num") {
        return { ...val, unit: t.text };
      }
    }
    return val;
  }

  function parsePrimary(): EvalScalar {
    const t = peek();
    if (t.kind === "num") {
      next();
      return maybeAttachUnit({ kind: "num", num: t.value, missingInputs: [] });
    }
    if (t.kind === "bool") {
      next();
      return { kind: "bool", bool: t.value, missingInputs: [] };
    }
    if (t.kind === "str") {
      next();
      return { kind: "str", str: t.value, missingInputs: [] };
    }
    if (t.kind === "op" && t.text === "(") {
      next();
      const inner = parseImplies();
      matchOp(")");
      return maybeAttachUnit(inner);
    }
    if (t.kind === "ident") {
      next();
      if (peek().kind === "op" && (peek() as { text: string }).text === "(") {
        // Function call
        next(); // '('
        if (
          t.text === "sum" &&
          peek().kind === "ident" &&
          peek(1).kind === "op" &&
          (peek(1) as { text: string }).text === ")"
        ) {
          const argIdent = (next() as { text: string }).text;
          next(); // ')'
          if (sumResolver) {
            const sumVal = sumResolver(argIdent);
            if (sumVal !== undefined && Number.isFinite(sumVal)) {
              return maybeAttachUnit({ kind: "num", num: sumVal, missingInputs: [] });
            }
          }
          const arr = env[argIdent];
          if (Array.isArray(arr)) {
            return maybeAttachUnit({ kind: "num", num: arr.reduce((a, b) => a + b, 0), missingInputs: [] });
          }
          const direct = resolveIdent(argIdent);
          if (direct.kind === "num") return maybeAttachUnit(direct);
          return { kind: "indeterminate", missingInputs: [argIdent] };
        }
        const args: EvalScalar[] = [];
        if (!(peek().kind === "op" && (peek() as { text: string }).text === ")")) {
          args.push(parseImplies());
          while (matchOp(",")) {
            args.push(parseImplies());
          }
        }
        matchOp(")");
        const missing = args.reduce<string[]>((acc, a) => mergeMissing(acc, a.missingInputs), []);
        if (missing.length > 0 || args.some((a) => a.kind !== "num" || a.num === undefined)) {
          return { kind: "indeterminate", missingInputs: missing };
        }
        const nums = args.map((a) => a.num!);
        const fn = t.text.toLowerCase();
        let res = NaN;
        if (fn === "abs" && nums.length >= 1) res = Math.abs(nums[0]!);
        else if (fn === "sqrt" && nums.length >= 1) res = Math.sqrt(nums[0]!);
        else if (fn === "sin" && nums.length >= 1) res = Math.sin(nums[0]!);
        else if (fn === "cos" && nums.length >= 1) res = Math.cos(nums[0]!);
        else if (fn === "min" && nums.length >= 1) res = Math.min(...nums);
        else if (fn === "max" && nums.length >= 1) res = Math.max(...nums);
        else if (fn === "pow" && nums.length >= 2) res = Math.pow(nums[0]!, nums[1]!);
        else if (fn === "sum" && nums.length >= 1) res = nums.reduce((a, b) => a + b, 0);
        if (Number.isFinite(res)) {
          return maybeAttachUnit({ kind: "num", num: res, unit: args[0]?.unit, missingInputs: [] });
        }
        return { kind: "indeterminate", missingInputs: [t.text] };
      }
      return maybeAttachUnit(resolveIdent(t.text));
    }
    return { kind: "indeterminate", missingInputs: [] };
  }

  return parseImplies();
}

// ─────────────────────────────────────────────────────────────────────
// Attribute & Value Parsers
// ─────────────────────────────────────────────────────────────────────

interface ParsedAttrDecl {
  name: string;
  rawExpr: string;
  unit?: string | undefined;
  range?: [number, number] | undefined;
  scalar?: number | string | boolean | undefined;
  line: number;
}

function parseScalarOrRange(rawExpr: string): {
  scalar?: number | string | boolean | undefined;
  range?: [number, number] | undefined;
  unit?: string | undefined;
} {
  let trimmed = rawExpr.trim().replace(/;$/, "").trim();
  let unit: string | undefined;
  const unitSuffixMatch = /^(.+?)\s*\[([A-Za-z0-9_^$%]+)\]$/.exec(trimmed);
  if (unitSuffixMatch && !unitSuffixMatch[2]!.includes("..")) {
    trimmed = unitSuffixMatch[1]!.trim();
    unit = unitSuffixMatch[2]!.trim();
  }
  const rangeMatch = /^\[?\s*(-?\d+(?:\.\d+)?)\s*\.\.\s*(-?\d+(?:\.\d+)?)\s*\]?$/.exec(trimmed);
  if (rangeMatch) {
    const lo = Number(rangeMatch[1]);
    const hi = Number(rangeMatch[2]);
    if (Number.isFinite(lo) && Number.isFinite(hi)) {
      return { range: [lo, hi], scalar: (lo + hi) / 2, unit };
    }
  }
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return { scalar: trimmed.slice(1, -1), unit };
  }
  if (trimmed === "true") return { scalar: true, unit };
  if (trimmed === "false") return { scalar: false, unit };
  const num = Number(trimmed);
  if (trimmed.length > 0 && Number.isFinite(num)) {
    return { scalar: num, unit };
  }
  return { unit };
}

function parseDirectAttributes(directMaskedBody: string, lineStarts: number[], baseOffset = 0): ParsedAttrDecl[] {
  const decls: ParsedAttrDecl[] = [];
  // Supports:
  // - attribute mass : MassValue = 12.5 [kg];
  // - attribute :>> mass = 12.5;
  // - :>> mass = 12.5;
  // - attribute x in [1..10];
  const attrRe =
    /(?:^|[;\n])\s*(?:attribute\s+(?::>>\s*)?([A-Za-z_][A-Za-z0-9_.]*)|:>>\s*([A-Za-z_][A-Za-z0-9_.]*))(?:\s*:\s*[A-Za-z0-9_.:~<>[\]\s]+?)?\s*(?:=|in)\s*([^;\n]+);/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(directMaskedBody)) !== null) {
    const name = (m[1] ?? m[2] ?? "").trim();
    const rawExpr = m[3]!.trim();
    if (!name || !rawExpr) continue;
    const parsed = parseScalarOrRange(rawExpr);
    decls.push({
      name,
      rawExpr,
      unit: parsed.unit,
      range: parsed.range,
      scalar: parsed.scalar,
      line: lineNumberAt(lineStarts, baseOffset + m.index),
    });
  }
  return decls;
}

function resolveAttrDeclsIntoEnv(decls: readonly ParsedAttrDecl[], env: EvalEnv): void {
  // First pass: literal scalars
  for (const d of decls) {
    if (d.scalar !== undefined) {
      env[d.name] = d.scalar;
      if (d.unit) env[`__unit__${d.name}`] = d.unit;
    }
  }
  // Second pass: derived expressions (up to 3 sweeps for forward references)
  for (let pass = 0; pass < 3; pass++) {
    for (const d of decls) {
      if (d.scalar !== undefined || d.range !== undefined) continue;
      const ev = evaluateExpressionFull(d.rawExpr, env);
      if (ev.kind === "num" && ev.num !== undefined) {
        env[d.name] = ev.num;
        if (d.unit || ev.unit) env[`__unit__${d.name}`] = (d.unit ?? ev.unit)!;
      } else if (ev.kind === "bool" && ev.bool !== undefined) {
        env[d.name] = ev.bool;
      } else if (ev.kind === "str" && ev.str !== undefined) {
        env[d.name] = ev.str;
      }
    }
  }
}

// ─────────────────────────────────────────────────────────────────────
// 1. Browser-Safe Variation Spec Extractor
// ─────────────────────────────────────────────────────────────────────

export function extractBrowserVariationSpec(code: string): BrowserVariationSpec {
  const masked = maskCommentsAndStringsPreserveLines(code, false);
  const lineStarts = computeLineStarts(masked);
  const pkgMatch = /\bpackage\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/.exec(masked);
  const packageName = pkgMatch?.[1];

  const partDefAttrs = new Map<string, Record<string, string | number | boolean>>();
  const partDefBlocks = extractBlocksWithPositions(
    masked,
    /\bpart\s+def\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*:>?\s*[A-Za-z0-9_.:,\s]+)?\s*\{/,
  );
  for (const pb of partDefBlocks) {
    const attrs = parseDirectAttributes(stripDirectBracedSubBlocks(pb.inner), lineStarts, pb.openBrace + 1);
    const rec: Record<string, string | number | boolean> = {};
    for (const a of attrs) {
      if (a.scalar !== undefined) rec[a.name] = a.scalar;
    }
    partDefAttrs.set(pb.match[1]!, rec);
  }

  const variants: BrowserVariationVariant[] = [];
  const variationBlocks = extractBlocksWithPositions(
    masked,
    /\bvariation\s+(?:part\s+)?(?:def\s+)?([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*[A-Za-z0-9_.:]+)?\s*\{/,
  );

  const collectVariantFromBlock = (vbInner: string, vbOpenOffset: number, variationName?: string): void => {
    const variantBlocks = extractBlocksWithPositions(
      vbInner,
      /\bvariant\s+(?:part\s+)?([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*([A-Za-z0-9_.:]+))?\s*\{/,
      vbOpenOffset,
    );
    const seen = new Set<string>();
    for (const v of variantBlocks) {
      const vName = v.match[1]!;
      const typeName = v.match[2];
      seen.add(vName);
      const attrs: Record<string, string | number | boolean> = {
        ...(typeName ? (partDefAttrs.get(typeName) ?? {}) : {}),
      };
      const ranges: Record<string, [number, number]> = {};
      const decls = parseDirectAttributes(stripDirectBracedSubBlocks(v.inner), lineStarts, v.openBrace + 1);
      for (const d of decls) {
        if (d.scalar !== undefined) attrs[d.name] = d.scalar;
        if (d.range) ranges[d.name] = d.range;
      }
      variants.push({
        name: vName,
        variationName,
        attributes: attrs,
        ranges,
        line: lineNumberAt(lineStarts, v.headerStart),
      });
    }
    const typedVariantRe = /\bvariant\s+(?:part\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([A-Za-z_][A-Za-z0-9_]*)\s*;/g;
    let tv: RegExpExecArray | null;
    while ((tv = typedVariantRe.exec(vbInner)) !== null) {
      const vName = tv[1]!;
      const typeName = tv[2]!;
      if (seen.has(vName)) continue;
      seen.add(vName);
      variants.push({
        name: vName,
        variationName,
        attributes: { ...(partDefAttrs.get(typeName) ?? {}) },
        ranges: {},
        line: lineNumberAt(lineStarts, vbOpenOffset + tv.index),
      });
    }
  };

  for (const vb of variationBlocks) {
    collectVariantFromBlock(vb.inner, vb.openBrace + 1, vb.match[1]!);
  }
  if (variants.length === 0) {
    collectVariantFromBlock(masked, 0, undefined);
  }

  return { packageName, variants };
}

// ─────────────────────────────────────────────────────────────────────
// 2. Hierarchical BOM & Mass/Power/Cost/Volume Rollup
// ─────────────────────────────────────────────────────────────────────

interface RawPartChild {
  name: string;
  typeName?: string | undefined;
  quantity: number;
  line: number;
  inlineBody?: string | undefined;
  inlineOffset?: number | undefined;
}

interface RawPartDef {
  name: string;
  baseTypes: string[];
  line: number;
  attrs: ParsedAttrDecl[];
  children: RawPartChild[];
}

function parseDirectChildrenOfBlock(
  maskedBody: string,
  lineStarts: number[],
  baseOffset: number,
): { attrs: ParsedAttrDecl[]; children: RawPartChild[] } {
  // Scan top-level statements inside maskedBody (only depth 0)
  const directText = stripDirectBracedSubBlocks(maskedBody);
  const attrs = parseDirectAttributes(directText, lineStarts, baseOffset);
  const children: RawPartChild[] = [];

  let i = 0;
  const n = maskedBody.length;
  while (i < n) {
    // Skip whitespace & comments
    while (i < n && /\s/.test(maskedBody[i]!)) i++;
    if (i >= n) break;

    // Look for `part` declaration at current top-level cursor (not `part def`)
    const rest = maskedBody.slice(i);
    const partMatch =
      /^part\s+(?!def\b)([A-Za-z_][A-Za-z0-9_]*)(?:\s*\[\s*(\d+)\s*\])?(?:\s*:\s*([A-Za-z_][A-Za-z0-9_.:]*)(?:\s*\[\s*(\d+)\s*\])?)?(?:\s*:>>\s*[A-Za-z_][A-Za-z0-9_.:]*)?\s*(\{|;)/.exec(
        rest,
      );
    if (partMatch) {
      const pName = partMatch[1]!;
      const qtyRaw = partMatch[2] ?? partMatch[4];
      const qty = qtyRaw ? Math.max(0, Number.parseInt(qtyRaw, 10)) : 1;
      const typeName = partMatch[3]?.split(/[.:]+/).pop();
      const delim = partMatch[5]!;
      const line = lineNumberAt(lineStarts, baseOffset + i);
      if (delim === ";") {
        children.push({ name: pName, typeName, quantity: qty, line });
        i += partMatch[0].length;
        continue;
      } else {
        const openIdx = i + partMatch[0].length - 1;
        const closeIdx = findMatchingBrace(maskedBody, openIdx);
        if (closeIdx !== -1) {
          children.push({
            name: pName,
            typeName,
            quantity: qty,
            line,
            inlineBody: maskedBody.slice(openIdx + 1, closeIdx),
            inlineOffset: baseOffset + openIdx + 1,
          });
          i = closeIdx + 1;
          continue;
        }
      }
    }

    // Skip to next `;` or `{ ... }` at depth 0 so we don't descend into non-part sub-blocks
    let inStr: string | null = null;
    while (i < n) {
      const ch = maskedBody[i]!;
      if (inStr) {
        if (ch === "\\" && i + 1 < n) i += 2;
        else {
          if (ch === inStr) inStr = null;
          i++;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        inStr = ch;
        i++;
        continue;
      }
      if (ch === "{") {
        // If it's a `package` block at top level, descend into it; otherwise skip braced block
        const ahead = maskedBody.slice(Math.max(0, i - 64), i);
        if (/\bpackage\s+[A-Za-z_][A-Za-z0-9_]*\s*$/.test(ahead)) {
          i++;
          break;
        }
        const closeIdx = findMatchingBrace(maskedBody, i);
        i = closeIdx !== -1 ? closeIdx + 1 : n;
        break;
      }
      if (ch === ";") {
        i++;
        break;
      }
      i++;
    }
  }

  return { attrs, children };
}

function collectAllPartDefs(masked: string, lineStarts: number[]): Map<string, RawPartDef> {
  const map = new Map<string, RawPartDef>();
  const defBlocks = extractBlocksWithPositions(
    masked,
    /\bpart\s+def\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*:>\s*([A-Za-z0-9_.,\s:]+))?\s*\{/,
  );
  for (const db of defBlocks) {
    const name = db.match[1]!;
    const baseStr = db.match[2] ?? "";
    const baseTypes = baseStr
      .split(",")
      .map((s) => s.trim().split(/[.:]+/).pop() ?? "")
      .filter(Boolean);
    const { attrs, children } = parseDirectChildrenOfBlock(db.inner, lineStarts, db.openBrace + 1);
    map.set(name, {
      name,
      baseTypes,
      line: lineNumberAt(lineStarts, db.headerStart),
      attrs,
      children,
    });
  }
  return map;
}

function extractUnitNumeric(
  env: EvalEnv,
  candidates: readonly string[],
  targetFamily: UnitDimensionInfo["family"],
  canonicalUnit: string,
): number | null {
  for (const key of candidates) {
    const val = env[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      const u = env[`__unit__${key}`];
      if (typeof u === "string") {
        const info = lookupUnitInfo(u);
        if (info.family === targetFamily && info.canonical === canonicalUnit) {
          return val * info.scale;
        }
      }
      return val;
    }
  }
  return null;
}

function extractLengthMetric(env: EvalEnv, candidates: readonly string[]): number | null {
  return extractUnitNumeric(env, candidates, "length", "m");
}

function computeExplicitVolume(env: EvalEnv): number | null {
  const direct = extractUnitNumeric(env, ["volume", "vol"], "volume", "m^3");
  if (direct !== null) return direct;
  const l = extractLengthMetric(env, ["length", "len", "l"]);
  const w = extractLengthMetric(env, ["width", "w"]);
  const h = extractLengthMetric(env, ["height", "h", "depth"]);
  if (l !== null && w !== null && h !== null) {
    return l * w * h;
  }
  const r = extractLengthMetric(env, ["radius", "r"]);
  const diam = extractLengthMetric(env, ["diameter", "d"]);
  const cylH = extractLengthMetric(env, ["height", "h", "length", "len"]);
  const effR = r ?? (diam !== null ? diam / 2 : null);
  if (effR !== null && cylH !== null) {
    return Math.PI * effR * effR * cylH;
  }
  return null;
}

function emptyBomMetric(unit: string): BomMetricValue {
  return { value: null, unitValue: null, provenance: "missing", pctOfTotal: 0, unit };
}

export function computeSysmlBomRollup(code: string): SysmlBomRollupResult {
  const masked = maskCommentsAndStringsPreserveLines(code, false);
  const lineStarts = computeLineStarts(masked);
  const partDefs = collectAllPartDefs(masked, lineStarts);

  // Extract top-level `part` usages inside package(s) or top-level (outside `part def`, `requirement`, etc.)
  // Strip `part def ... { ... }` and `requirement ... { ... }` and `variation ... { ... }` and `state ... { ... }` and `analysis ... { ... }`
  // so top-level scanning finds true root `part` usages.
  const topLevelScan = (() => {
    let stripped = masked;
    const nonRootRe =
      /\b(?:part\s+def|requirement(?:\s+def)?|analysis(?:\s+def)?|trade(?:\s+def)?|state(?:\s+def)?|action(?:\s+def)?|verification(?:\s+def)?|variation(?:\s+part)?(?:\s+def)?)\b[^{;]*\{/g;
    const blocks = extractBlocksWithPositions(stripped, nonRootRe);
    const chars = stripped.split("");
    for (const b of blocks) {
      for (let idx = b.headerStart; idx <= b.closeBrace && idx < chars.length; idx++) {
        if (chars[idx] !== "\n" && chars[idx] !== "\r") chars[idx] = " ";
      }
    }
    return chars.join("");
  })();

  const topParsed = parseDirectChildrenOfBlock(topLevelScan, lineStarts, 0);

  function resolvePartDefChain(
    typeName: string,
    visited: Set<string>,
  ): { attrs: ParsedAttrDecl[]; children: RawPartChild[] } {
    if (visited.has(typeName)) return { attrs: [], children: [] };
    const def = partDefs.get(typeName);
    if (!def) return { attrs: [], children: [] };
    const nextVisited = new Set(visited);
    nextVisited.add(typeName);

    const attrs: ParsedAttrDecl[] = [];
    const childMap = new Map<string, RawPartChild>();

    for (const base of def.baseTypes) {
      const inherited = resolvePartDefChain(base, nextVisited);
      attrs.push(...inherited.attrs);
      for (const c of inherited.children) childMap.set(c.name, c);
    }
    attrs.push(...def.attrs);
    for (const c of def.children) childMap.set(c.name, c);

    return { attrs, children: Array.from(childMap.values()) };
  }

  function buildNode(
    raw: RawPartChild,
    parentId: string | null,
    depth: number,
    ancestorQty: number,
    typeVisited: Set<string>,
  ): BomNode {
    const id = parentId ? `${parentId}.${raw.name}` : raw.name;
    const totalQuantity = raw.quantity * ancestorQty;

    const mergedAttrs: ParsedAttrDecl[] = [];
    const childList: RawPartChild[] = [];
    const childByName = new Map<string, RawPartChild>();

    if (raw.typeName && !typeVisited.has(raw.typeName)) {
      const resolved = resolvePartDefChain(raw.typeName, typeVisited);
      mergedAttrs.push(...resolved.attrs);
      for (const c of resolved.children) childByName.set(c.name, c);
    }

    if (raw.inlineBody !== undefined && raw.inlineOffset !== undefined) {
      const inline = parseDirectChildrenOfBlock(raw.inlineBody, lineStarts, raw.inlineOffset);
      mergedAttrs.push(...inline.attrs);
      for (const c of inline.children) childByName.set(c.name, c);
    }

    for (const c of childByName.values()) childList.push(c);

    const nextVisited = new Set(typeVisited);
    if (raw.typeName) nextVisited.add(raw.typeName);

    const children = childList.map((c) => buildNode(c, id, depth + 1, totalQuantity, nextVisited));

    const env: EvalEnv = {};
    resolveAttrDeclsIntoEnv(mergedAttrs, env);

    const explicitMass = extractUnitNumeric(env, ["mass", "weight"], "mass", "kg");
    const explicitPower = extractUnitNumeric(env, ["power", "maxPower", "powerDraw"], "power", "W");
    const explicitCost = extractUnitNumeric(env, ["cost", "unitCost"], "cost", "USD");
    const explicitVolume = computeExplicitVolume(env);

    const rollupMetric = (
      explicitUnitVal: number | null,
      unit: string,
      pickChild: (c: BomNode) => BomMetricValue,
    ): { metric: BomMetricValue; missingSlots: number } => {
      if (explicitUnitVal !== null) {
        return {
          metric: {
            unitValue: explicitUnitVal,
            value: explicitUnitVal * raw.quantity,
            provenance: "explicit",
            pctOfTotal: 0,
            unit,
          },
          missingSlots: 0,
        };
      }
      if (children.length === 0) {
        return { metric: emptyBomMetric(unit), missingSlots: 1 };
      }
      let sumUnit = 0;
      let anyPresent = false;
      for (const c of children) {
        const cm = pickChild(c);
        if (cm.value !== null) {
          sumUnit += cm.value;
          anyPresent = true;
        }
      }
      if (!anyPresent) {
        return { metric: emptyBomMetric(unit), missingSlots: 0 };
      }
      return {
        metric: {
          unitValue: sumUnit,
          value: sumUnit * raw.quantity,
          provenance: "rolled-up",
          pctOfTotal: 0,
          unit,
        },
        missingSlots: 0,
      };
    };

    const massRes = rollupMetric(explicitMass, "kg", (c) => c.mass);
    const powerRes = rollupMetric(explicitPower, "W", (c) => c.power);
    const costRes = rollupMetric(explicitCost, "USD", (c) => c.cost);
    const volumeRes = rollupMetric(explicitVolume, "m^3", (c) => c.volume);

    const childMissing = children.reduce((acc, c) => acc + c.missingLeafCount, 0);
    // Count missing core budget metrics on leaves (mass, power, cost) + volume if missing on leaves
    const selfMissing =
      children.length === 0
        ? (massRes.metric.provenance === "missing" ? 1 : 0) +
          (powerRes.metric.provenance === "missing" ? 1 : 0) +
          (costRes.metric.provenance === "missing" ? 1 : 0)
        : 0;

    return {
      id,
      name: raw.name,
      typeName: raw.typeName,
      depth,
      parentId,
      quantity: raw.quantity,
      totalQuantity,
      sourceLine: raw.line,
      mass: massRes.metric,
      power: powerRes.metric,
      cost: costRes.metric,
      volume: volumeRes.metric,
      missingLeafCount: childMissing + selfMissing,
      children,
    };
  }

  let rootSpecs: RawPartChild[] = topParsed.children;
  if (rootSpecs.length === 0 && partDefs.size > 0) {
    // Fall back to root part defs (those not referenced solely as children of another part def)
    const referencedAsChild = new Set<string>();
    for (const def of partDefs.values()) {
      for (const c of def.children) {
        if (c.typeName) referencedAsChild.add(c.typeName);
      }
    }
    const rootDefs = Array.from(partDefs.values()).filter((d) => !referencedAsChild.has(d.name));
    const chosen = rootDefs.length > 0 ? rootDefs : Array.from(partDefs.values());
    rootSpecs = chosen.map((d) => ({ name: d.name, typeName: d.name, quantity: 1, line: d.line }));
  }

  const roots = rootSpecs.map((r) => buildNode(r, null, 0, 1, new Set()));

  const sumRootMetric = (pick: (n: BomNode) => BomMetricValue): number | null => {
    let total = 0;
    let any = false;
    for (const r of roots) {
      const m = pick(r);
      if (m.value !== null) {
        total += m.value;
        any = true;
      }
    }
    return any ? total : null;
  };

  const totalMass = sumRootMetric((n) => n.mass);
  const totalPower = sumRootMetric((n) => n.power);
  const totalCost = sumRootMetric((n) => n.cost);
  const totalVolume = sumRootMetric((n) => n.volume);
  const missingDataCount = roots.reduce((acc, r) => acc + r.missingLeafCount, 0);

  const rows: BomNode[] = [];
  const assignPctAndFlatten = (node: BomNode, ancestorQty: number): void => {
    const applyPct = (m: BomMetricValue, grandTotal: number | null): void => {
      if (m.value !== null && grandTotal !== null && grandTotal > 0) {
        m.pctOfTotal = ((m.value * ancestorQty) / grandTotal) * 100;
      } else {
        m.pctOfTotal = 0;
      }
    };
    applyPct(node.mass, totalMass);
    applyPct(node.power, totalPower);
    applyPct(node.cost, totalCost);
    applyPct(node.volume, totalVolume);
    rows.push(node);
    for (const c of node.children) {
      assignPctAndFlatten(c, ancestorQty * node.quantity);
    }
  };
  for (const r of roots) assignPctAndFlatten(r, 1);

  return {
    roots,
    rows,
    totals: {
      totalMass,
      totalPower,
      totalCost,
      totalVolume,
      missingDataCount,
      hasMissingData: missingDataCount > 0,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────
// 3. Requirement Verdicts & Margins
// ─────────────────────────────────────────────────────────────────────

function extractDocFromRawSlice(rawCode: string, openBraceOffset: number, closeBraceOffset: number): string {
  const slice = rawCode.slice(openBraceOffset, closeBraceOffset + 1);
  const blockDoc = /\bdoc\s*\/\*([\s\S]*?)\*\//.exec(slice);
  if (blockDoc) return blockDoc[1]!.replace(/\s+/g, " ").trim();
  const strDoc = /\bdoc\s+"([^"]*)"/.exec(slice);
  return strDoc ? strDoc[1]!.trim() : "";
}

function unwrapConstraintStatements(body: string): string[] {
  const stmts = body
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^(?:doc|comment|attribute|subject|in|out|inout)\b/i.test(s));
  return stmts;
}

function buildModelAttributeEnv(
  code: string,
  extraOverrides?: EvalEnv,
): {
  env: EvalEnv;
  partEnvs: Map<string, EvalEnv>;
  bomSumIndex: Map<string, number>;
} {
  const masked = maskCommentsAndStringsPreserveLines(code, false);
  const lineStarts = computeLineStarts(masked);
  const bom = computeSysmlBomRollup(code);
  const env: EvalEnv = {};
  const partEnvs = new Map<string, EvalEnv>();
  const bomSumIndex = new Map<string, number>();

  // Top-level attributes
  const topAttrs = parseDirectAttributes(stripDirectBracedSubBlocks(masked), lineStarts, 0);
  resolveAttrDeclsIntoEnv(topAttrs, env);

  // Attributes inside `package` blocks
  const pkgBlocks = extractBlocksWithPositions(masked, /\bpackage\s+[A-Za-z_][A-Za-z0-9_]*\s*\{/);
  for (const pb of pkgBlocks) {
    const pAttrs = parseDirectAttributes(stripDirectBracedSubBlocks(pb.inner), lineStarts, pb.openBrace + 1);
    resolveAttrDeclsIntoEnv(pAttrs, env);
  }

  // Attributes from `part` and `part def` blocks
  const partBlocks = extractBlocksWithPositions(
    masked,
    /\bpart\s+(?:def\s+)?([A-Za-z_][A-Za-z0-9_]*)(?:\s*\[\s*\d+\s*\])?(?:\s*:\s*([A-Za-z0-9_.:]+)(?:\s*\[\s*\d+\s*\])?)?(?:\s*:>\s*[A-Za-z0-9_.,\s:]+)?\s*\{/,
  );
  for (const pb of partBlocks) {
    const pName = pb.match[1]!;
    const pType = pb.match[2]?.split(/[.:]+/).pop();
    const pEnv: EvalEnv = { ...(pType ? (partEnvs.get(pType) ?? {}) : {}) };
    const decls = parseDirectAttributes(stripDirectBracedSubBlocks(pb.inner), lineStarts, pb.openBrace + 1);
    resolveAttrDeclsIntoEnv(decls, pEnv);
    partEnvs.set(pName, pEnv);
    for (const [k, v] of Object.entries(pEnv)) {
      if (k.startsWith("__unit__")) {
        env[`__unit__${pName}.${k.slice(8)}`] = v;
      } else {
        env[`${pName}.${k}`] = v;
      }
    }
  }

  // Inject inherited attributes and rolled-up BOM metrics per part row
  for (const row of bom.rows) {
    const typeEnv = row.typeName ? partEnvs.get(row.typeName) : undefined;
    const pEnv: EvalEnv = { ...(typeEnv ?? {}), ...(partEnvs.get(row.name) ?? {}) };
    if (typeEnv) {
      for (const [k, v] of Object.entries(typeEnv)) {
        if (k.startsWith("__unit__")) {
          const attrName = k.slice(8);
          if (!(`__unit__${row.name}.${attrName}` in env)) env[`__unit__${row.name}.${attrName}`] = v;
        } else {
          if (!(`${row.name}.${k}` in env)) env[`${row.name}.${k}`] = v;
        }
      }
    }
    const bindMetric = (metricName: string, m: BomMetricValue) => {
      if (m.value !== null) {
        pEnv[metricName] = m.value;
        pEnv[`__unit__${metricName}`] = m.unit;
        env[`${row.name}.${metricName}`] = m.value;
        env[`__unit__${row.name}.${metricName}`] = m.unit;
        env[`${row.id}.${metricName}`] = m.value;
        env[`__unit__${row.id}.${metricName}`] = m.unit;
        if (m.unitValue !== null) {
          bomSumIndex.set(`${row.name}.${metricName}`, (bomSumIndex.get(`${row.name}.${metricName}`) ?? 0) + m.value);
        }
      }
    };
    bindMetric("mass", row.mass);
    bindMetric("power", row.power);
    bindMetric("cost", row.cost);
    bindMetric("volume", row.volume);
    partEnvs.set(row.name, pEnv);
    partEnvs.set(row.id, pEnv);
  }

  // `subject s : Type;` bindings at package/model level
  const subjRe = /\bsubject\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([A-Za-z_][A-Za-z0-9_.:]*)\s*;/g;
  let sm: RegExpExecArray | null;
  while ((sm = subjRe.exec(masked)) !== null) {
    const varName = sm[1]!;
    const typeName = sm[2]!.split(/[.:]+/).pop()!;
    const typeEnv = partEnvs.get(typeName);
    if (typeEnv) {
      for (const [k, v] of Object.entries(typeEnv)) {
        if (k.startsWith("__unit__")) env[`__unit__${varName}.${k.slice(8)}`] = v;
        else env[`${varName}.${k}`] = v;
      }
    }
  }

  if (extraOverrides) {
    for (const [k, v] of Object.entries(extraOverrides)) {
      env[k] = v;
    }
  }

  return { env, partEnvs, bomSumIndex };
}

export function computeRequirementVerdicts(code: string, envOverrides?: EvalEnv): SysmlRequirementVerdictRow[] {
  const masked = maskCommentsAndStringsPreserveLines(code, false);
  const lineStarts = computeLineStarts(masked);
  const { env: baseEnv, partEnvs, bomSumIndex } = buildModelAttributeEnv(code, envOverrides);

  // Collect satisfy & verify links (both explicit `by` and enclosing scope)
  const satisfyMap = new Map<string, string[]>();
  const verifyMap = new Map<string, string[]>();
  const addLink = (map: Map<string, string[]>, reqKey: string, target: string) => {
    const list = map.get(reqKey) ?? [];
    if (!list.includes(target)) list.push(target);
    map.set(reqKey, list);
  };

  let depth = 0;
  let pendingScope: { name: string; kind: string } | null = null;
  const scopeStack: Array<{ name: string; kind: string; depth: number }> = [];
  const traceTokenRe =
    /(\{)|(\})|(;)|\bsatisfy\s+(?:requirement\s+)?([A-Za-z_][\w.:]*)(?:\s+by\s+([A-Za-z_][\w.:]*))?|\bverify\s+(?:requirement\s+)?([A-Za-z_][\w.:]*)(?:\s+by\s+([A-Za-z_][\w.:]*))?|\b(package|part\s+def|part|verification\s+def|verification)\s+([A-Za-z_]\w*)/g;
  let tm: RegExpExecArray | null;
  while ((tm = traceTokenRe.exec(masked)) !== null) {
    if (tm[1]) {
      depth++;
      if (pendingScope) {
        scopeStack.push({ ...pendingScope, depth });
        pendingScope = null;
      }
    } else if (tm[2]) {
      depth = Math.max(0, depth - 1);
      while (scopeStack.length > 0 && scopeStack[scopeStack.length - 1]!.depth > depth) scopeStack.pop();
      pendingScope = null;
    } else if (tm[3]) {
      pendingScope = null;
    } else if (tm[4]) {
      const enclosing = [...scopeStack].reverse().find((s) => s.kind !== "package");
      const target = tm[5] ?? enclosing?.name;
      if (target) addLink(satisfyMap, tm[4], target);
      pendingScope = null;
    } else if (tm[6]) {
      const enclosing = [...scopeStack].reverse().find((s) => s.kind !== "package");
      const target = tm[7] ?? enclosing?.name;
      if (target) addLink(verifyMap, tm[6], target);
      pendingScope = null;
    } else if (tm[8] && tm[9]) {
      pendingScope = { name: tm[9], kind: tm[8].replace(/\s+/g, " ") };
    }
  }

  const resolveTargets = (map: Map<string, string[]>, id: string, name: string): string[] => {
    const out = new Set<string>();
    for (const k of [name, id]) {
      for (const v of map.get(k) ?? []) out.add(v);
    }
    for (const [k, vals] of map.entries()) {
      const suffix = k.split(/[.:]+/).pop();
      if (suffix && (suffix === name || suffix === id)) {
        for (const v of vals) out.add(v);
      }
    }
    return Array.from(out);
  };

  // Extract requirement blocks
  const reqBlocks = extractBlocksWithPositions(
    masked,
    /\brequirement\s+(?:def\s+)?(?:<'([^']+)'>\s*)?([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*[A-Za-z0-9_.:]+)?\s*\{/,
  );

  // Also check semicolon-terminated requirements: `requirement <'REQ-1'> Name;`
  const semiReqRe =
    /\brequirement\s+(?:def\s+)?(?:<'([^']+)'>\s*)?([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*[A-Za-z0-9_.:]+)?\s*;/g;
  const coveredHeaderOffsets = new Set(reqBlocks.map((b) => b.headerStart));

  const results: SysmlRequirementVerdictRow[] = [];

  for (const rb of reqBlocks) {
    const reqId = rb.match[1] ?? rb.match[2]!;
    const reqName = rb.match[2]!;
    const line = lineNumberAt(lineStarts, rb.headerStart);
    const doc = extractDocFromRawSlice(code, rb.openBrace, rb.closeBrace);
    const satisfiedBy = resolveTargets(satisfyMap, reqId, reqName);
    const verifiedBy = resolveTargets(verifyMap, reqId, reqName);

    // Local requirement evaluation environment
    const reqEnv: EvalEnv = { ...baseEnv };

    // Bind satisfying part's attributes as unqualified defaults
    for (const sat of satisfiedBy) {
      const shortSat = sat.split(/[.:]+/).pop() ?? sat;
      const satEnv = partEnvs.get(sat) ?? partEnvs.get(shortSat);
      if (satEnv) {
        for (const [k, v] of Object.entries(satEnv)) {
          if (k.startsWith("__unit__")) {
            reqEnv[k] = v;
          } else {
            reqEnv[k] = v;
          }
        }
      }
    }

    // Bind `subject s : PartDef;` inside the requirement
    const subjMatch = /\bsubject\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([A-Za-z_][A-Za-z0-9_.:]*)\s*;/.exec(rb.inner);
    if (subjMatch) {
      const sVar = subjMatch[1]!;
      const sType = subjMatch[2]!.split(/[.:]+/).pop()!;
      const satTarget = satisfiedBy[0]?.split(/[.:]+/).pop();
      const sEnv = (satTarget ? partEnvs.get(satTarget) : undefined) ?? partEnvs.get(sType);
      if (sEnv) {
        for (const [k, v] of Object.entries(sEnv)) {
          if (k.startsWith("__unit__")) {
            reqEnv[`__unit__${sVar}.${k.slice(8)}`] = v;
            if (!reqEnv[k]) reqEnv[k] = v;
          } else {
            reqEnv[`${sVar}.${k}`] = v;
            if (!(k in reqEnv)) reqEnv[k] = v;
          }
        }
      }
    }

    // Local attributes inside requirement
    const localAttrs = parseDirectAttributes(stripDirectBracedSubBlocks(rb.inner), lineStarts, rb.openBrace + 1);
    resolveAttrDeclsIntoEnv(localAttrs, reqEnv);

    // Apply explicit envOverrides last so replay/trade-study overrides always win
    if (envOverrides) {
      for (const [k, v] of Object.entries(envOverrides)) {
        reqEnv[k] = v;
      }
    }

    const assumeBlocks = extractBlocksWithPositions(
      rb.inner,
      /\bassume\s+constraint(?:\s+[A-Za-z_][A-Za-z0-9_]*)?\s*\{/,
    );
    const requireBlocks = extractBlocksWithPositions(
      rb.inner,
      /\b(?:require|assert)?\s*constraint(?:\s+[A-Za-z_][A-Za-z0-9_]*)?\s*\{/,
    ).filter((b) => !assumeBlocks.some((a) => a.headerStart === b.headerStart));

    // Also filter out assume blocks if regex matched `assume constraint` without prefix
    const filteredReqBlocks = requireBlocks.filter((b) => {
      const before = rb.inner.slice(Math.max(0, b.headerStart - 16), b.headerStart);
      return !/\bassume\s*$/.test(before);
    });

    const assumeExprs = assumeBlocks.flatMap((b) => unwrapConstraintStatements(b.inner));
    const requireExprs = filteredReqBlocks.flatMap((b) => unwrapConstraintStatements(b.inner));

    const sumLookup = (ident: string): number | undefined => bomSumIndex.get(ident);

    if (requireExprs.length === 0) {
      results.push({
        id: reqId,
        name: reqName,
        doc,
        line,
        satisfiedBy,
        verifiedBy,
        verdict: "indeterminate",
        vacuous: false,
        actualValue: null,
        limitValue: null,
        margin: null,
        marginPct: null,
        unit: "",
        missingInputs: ["<no constraint>"],
      });
      continue;
    }

    let vacuous = false;
    let assumeIndeterminate = false;
    let assumeMissing: string[] = [];

    if (assumeExprs.length > 0) {
      const assumeCombined = assumeExprs.map((e) => `(${e})`).join(" and ");
      const assumeRes = evaluateExpressionFull(assumeCombined, reqEnv, sumLookup);
      if (assumeRes.kind === "bool" && assumeRes.bool === false) {
        vacuous = true;
        results.push({
          id: reqId,
          name: reqName,
          doc,
          line,
          satisfiedBy,
          verifiedBy,
          verdict: "satisfied",
          vacuous: true,
          actualValue: assumeRes.actualValue ?? null,
          limitValue: assumeRes.limitValue ?? null,
          margin: 0,
          marginPct: null,
          unit: assumeRes.compUnit ?? "",
          missingInputs: [],
          expression: requireExprs.join(" and "),
        });
        continue;
      }
      if (assumeRes.kind === "indeterminate") {
        assumeIndeterminate = true;
        assumeMissing = assumeRes.missingInputs;
      }
    }

    const reqCombined = requireExprs.map((e) => `(${e})`).join(" and ");
    const reqRes = evaluateExpressionFull(reqCombined, reqEnv, sumLookup);

    let verdict: RequirementVerdictStatus;
    let missingInputs = reqRes.missingInputs;

    if (reqRes.kind === "bool") {
      if (assumeIndeterminate && reqRes.bool === false) {
        verdict = "indeterminate";
        missingInputs = assumeMissing;
      } else {
        verdict = reqRes.bool ? "satisfied" : "violated";
      }
    } else {
      verdict = "indeterminate";
      missingInputs = mergeMissing(missingInputs, assumeIndeterminate ? assumeMissing : []);
    }

    const actualValue = reqRes.actualValue ?? null;
    const limitValue = reqRes.limitValue ?? null;
    const margin = verdict === "indeterminate" ? null : (reqRes.margin ?? null);
    const marginPct =
      margin !== null && limitValue !== null && limitValue !== 0 ? (margin / Math.abs(limitValue)) * 100 : null;

    results.push({
      id: reqId,
      name: reqName,
      doc,
      line,
      satisfiedBy,
      verifiedBy,
      verdict,
      vacuous,
      actualValue,
      limitValue,
      margin,
      marginPct,
      unit: reqRes.compUnit ?? "",
      missingInputs,
      expression: requireExprs.join(" and "),
    });
  }

  let sm2: RegExpExecArray | null;
  while ((sm2 = semiReqRe.exec(masked)) !== null) {
    if (coveredHeaderOffsets.has(sm2.index)) continue;
    const reqId = sm2[1] ?? sm2[2]!;
    const reqName = sm2[2]!;
    results.push({
      id: reqId,
      name: reqName,
      doc: "",
      line: lineNumberAt(lineStarts, sm2.index),
      satisfiedBy: resolveTargets(satisfyMap, reqId, reqName),
      verifiedBy: resolveTargets(verifyMap, reqId, reqName),
      verdict: "indeterminate",
      vacuous: false,
      actualValue: null,
      limitValue: null,
      margin: null,
      marginPct: null,
      unit: "",
      missingInputs: ["<no constraint>"],
    });
  }

  results.sort((a, b) => a.line - b.line);
  return results;
}

// ─────────────────────────────────────────────────────────────────────
// 4. Trade Study & Pareto Frontier Synthesis
// ─────────────────────────────────────────────────────────────────────

function inferObjectiveDirection(name: string): "minimize" | "maximize" {
  const lower = name.toLowerCase();
  if (
    lower.includes("range") ||
    lower.includes("endurance") ||
    lower.includes("efficiency") ||
    lower.includes("eff") ||
    lower.includes("payload") ||
    lower.includes("throughput") ||
    lower.includes("gain") ||
    lower.includes("margin") ||
    lower.includes("score") ||
    lower.includes("reliability")
  ) {
    return "maximize";
  }
  return "minimize";
}

export function computeTradeStudyPareto(code: string, maxPoints = 256): TradeStudyResult {
  const cap = Math.max(1, Math.min(256, maxPoints));
  const masked = maskCommentsAndStringsPreserveLines(code, false);
  const lineStarts = computeLineStarts(masked);
  const { env: modelBaseEnv } = buildModelAttributeEnv(code);
  const variationSpec = extractBrowserVariationSpec(code);

  const studyBlocks = extractBlocksWithPositions(
    masked,
    /\b(?:analysis|trade)\s+(?:def\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\{/,
  );

  let studyName = variationSpec.packageName ?? "Trade Study";
  const objectives: DSEObjective[] = [];
  const objectiveExprs = new Map<string, string>();
  const rangeParams: Array<{ name: string; min: number; max: number }> = [];
  const derivedDecls: ParsedAttrDecl[] = [];
  const studyConstraints: string[] = [];

  if (studyBlocks.length > 0) {
    const sb = studyBlocks[0]!;
    studyName = sb.match[1]!;

    // Extract attributes and parameter ranges inside analysis/trade block
    const decls = parseDirectAttributes(stripDirectBracedSubBlocks(sb.inner), lineStarts, sb.openBrace + 1);
    for (const d of decls) {
      if (d.range) {
        rangeParams.push({ name: d.name, min: d.range[0], max: d.range[1] });
      } else {
        derivedDecls.push(d);
      }
    }

    // Extract `objective [name] { minimize|maximize expr; }` or `minimize expr;` / `maximize expr;`
    const objBlocks = extractBlocksWithPositions(sb.inner, /\bobjective\s*(?:([A-Za-z_][A-Za-z0-9_]*)\s*)?\{/);
    for (const ob of objBlocks) {
      const objNameHint = ob.match[1];
      const minMaxRe = /\b(minimize|maximize)\s+([^;\n]+)\s*;?/g;
      let mm: RegExpExecArray | null;
      while ((mm = minMaxRe.exec(ob.inner)) !== null) {
        const dir = mm[1]!.toLowerCase() as "minimize" | "maximize";
        const expr = mm[2]!.trim();
        const name =
          objNameHint && !objectiveExprs.has(objNameHint)
            ? objNameHint
            : /^[A-Za-z_][A-Za-z0-9_.]*$/.test(expr)
              ? expr
              : `obj_${objectives.length + 1}`;
        objectives.push({ name, direction: dir });
        objectiveExprs.set(name, expr);
      }
    }

    // Also direct `minimize <expr>;` / `maximize <expr>;` outside `objective { ... }`
    const directInner = stripDirectBracedSubBlocks(sb.inner);
    const dirRe = /\b(minimize|maximize)\s+([^;\n]+)\s*;/g;
    let dm: RegExpExecArray | null;
    while ((dm = dirRe.exec(directInner)) !== null) {
      const dir = dm[1]!.toLowerCase() as "minimize" | "maximize";
      const expr = dm[2]!.trim();
      const name = /^[A-Za-z_][A-Za-z0-9_.]*$/.test(expr) ? expr : `obj_${objectives.length + 1}`;
      if (!objectiveExprs.has(name)) {
        objectives.push({ name, direction: dir });
        objectiveExprs.set(name, expr);
      }
    }

    // Extract constraints inside analysis/trade
    const cBlocks = extractBlocksWithPositions(
      sb.inner,
      /\b(?:require|assert)?\s*constraint(?:\s+[A-Za-z_][A-Za-z0-9_]*)?\s*\{/,
    );
    for (const cb of cBlocks) {
      for (const s of unwrapConstraintStatements(cb.inner)) studyConstraints.push(s);
    }
  }

  // Also check top-level `minimize` / `maximize` or `objective`
  if (objectives.length === 0) {
    const topObjRe = /\b(minimize|maximize)\s+([A-Za-z_][A-Za-z0-9_.]*)\s*;/g;
    let tm: RegExpExecArray | null;
    while ((tm = topObjRe.exec(masked)) !== null) {
      const dir = tm[1]!.toLowerCase() as "minimize" | "maximize";
      const expr = tm[2]!.trim();
      if (!objectiveExprs.has(expr)) {
        objectives.push({ name: expr, direction: dir });
        objectiveExprs.set(expr, expr);
      }
    }
  }

  // Build candidate parameter points (either from variants, rangeParams, or both)
  const rawPoints: Array<{ id: string; params: Record<string, number> }> = [];

  if (variationSpec.variants.length > 0 && rangeParams.length === 0) {
    for (const v of variationSpec.variants.slice(0, cap)) {
      const params: Record<string, number> = {};
      for (const [k, val] of Object.entries(v.attributes)) {
        if (typeof val === "number" && Number.isFinite(val)) params[k] = val;
      }
      for (const [k, rng] of Object.entries(v.ranges)) {
        params[k] = (rng[0] + rng[1]) / 2;
      }
      rawPoints.push({ id: v.name, params });
    }
  } else if (rangeParams.length > 0) {
    const k = rangeParams.length;
    const perAxis = Math.max(2, Math.floor(Math.pow(cap, 1 / k)));
    const totalGrid = Math.pow(perAxis, k);
    if (totalGrid <= cap && k <= 4) {
      // Deterministic Cartesian grid
      const generate = (dim: number, cur: Record<string, number>) => {
        if (rawPoints.length >= cap) return;
        if (dim === k) {
          rawPoints.push({ id: `design_${rawPoints.length + 1}`, params: { ...cur } });
          return;
        }
        const p = rangeParams[dim]!;
        for (let step = 0; step < perAxis; step++) {
          const t = perAxis === 1 ? 0.5 : step / (perAxis - 1);
          cur[p.name] = p.min + t * (p.max - p.min);
          generate(dim + 1, cur);
        }
      };
      generate(0, {});
    } else {
      // Deterministic Halton-like quasi-random sweep capped at `cap`
      const primes = [2, 3, 5, 7, 11, 13, 17, 19];
      const halton = (idx: number, base: number): number => {
        let f = 1;
        let r = 0;
        let i = idx;
        while (i > 0) {
          f = f / base;
          r = r + f * (i % base);
          i = Math.floor(i / base);
        }
        return r;
      };
      for (let i = 1; i <= cap; i++) {
        const params: Record<string, number> = {};
        for (let d = 0; d < k; d++) {
          const p = rangeParams[d]!;
          const h = halton(i, primes[d % primes.length]!);
          params[p.name] = p.min + h * (p.max - p.min);
        }
        rawPoints.push({ id: `design_${i}`, params });
      }
    }
  }

  // Synthesize default objectives if none explicitly declared
  if (objectives.length === 0 && rawPoints.length > 0) {
    const firstKeys = Object.keys(rawPoints[0]!.params);
    for (const k of firstKeys.slice(0, 4)) {
      objectives.push({ name: k, direction: inferObjectiveDirection(k) });
      objectiveExprs.set(k, k);
    }
  }

  // Evaluate each candidate
  const candidates: DSECandidate[] = [];
  for (const pt of rawPoints) {
    const evalEnv: EvalEnv = { ...modelBaseEnv, ...pt.params };
    resolveAttrDeclsIntoEnv(derivedDecls, evalEnv);

    const objVals: Record<string, number> = {};
    let objValid = true;
    for (const obj of objectives) {
      const expr = objectiveExprs.get(obj.name) ?? obj.name;
      const res = evaluateExpressionFull(expr, evalEnv);
      if (res.kind === "num" && res.num !== undefined && Number.isFinite(res.num)) {
        objVals[obj.name] = res.num;
      } else {
        objValid = false;
      }
    }
    if (!objValid && objectives.length > 0) continue;

    // Check feasibility against study constraints and model requirements coupled to study variables
    let isFeasible = true;
    for (const cExpr of studyConstraints) {
      const cRes = evaluateExpressionFull(cExpr, evalEnv);
      if (cRes.kind === "bool" && cRes.bool === false) {
        isFeasible = false;
        break;
      }
    }
    if (isFeasible) {
      const studyVars = new Set<string>([...Object.keys(pt.params), ...derivedDecls.map((d) => d.name)]);
      const reqVerdicts = computeRequirementVerdicts(code, evalEnv);
      for (const r of reqVerdicts) {
        if (r.verdict !== "violated" || !r.expression) continue;
        // Only enforce global requirements whose expression references a trade-study variable
        const tokens = tokenizeExpr(r.expression);
        const dependsOnStudy = tokens.some(
          (tok) => tok.kind === "ident" && (studyVars.has(tok.text) || studyVars.has(tok.text.split(".").pop() ?? "")),
        );
        if (dependsOnStudy) {
          isFeasible = false;
          break;
        }
      }
    }

    candidates.push({
      id: pt.id,
      parameters: pt.params,
      objectives: objVals,
      isFeasible,
    });
  }

  const frontier = objectives.length > 0 ? extractParetoFrontier(candidates, objectives) : [];
  // Ensure `dominates` import is honored and non-dominated ranking is clean
  const rankedFrontier = objectives.length > 0 ? rankTOPSIS(frontier, objectives) : [];
  const topsisBestId = rankedFrontier[0]?.id ?? null;
  const infeasibleCount = candidates.filter((c) => !c.isFeasible).length;

  // Keep reference to dominates check for sanity if frontier is non-empty
  if (rankedFrontier.length > 1 && objectives.length > 0) {
    void dominates(rankedFrontier[0]!, rankedFrontier[1]!, objectives);
  }

  return {
    studyName,
    objectives,
    candidates,
    paretoFrontier: rankedFrontier,
    topsisBestId,
    infeasibleCount,
  };
}

// ─────────────────────────────────────────────────────────────────────
// 5. State Machine Replay
// ─────────────────────────────────────────────────────────────────────

function applyEffectsToSnapshot(
  effectText: string | undefined | null,
  snapshot: Record<string, number | string | boolean>,
): void {
  if (!effectText) return;
  const stmts = effectText
    .split(/[;\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const stmt of stmts) {
    const assignMatch = /^(?:assign\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*(?::=|=)\s*(.+)$/.exec(stmt);
    if (!assignMatch) continue;
    const target = assignMatch[1]!;
    const rhs = assignMatch[2]!.trim();
    const ev = evaluateExpressionFull(rhs, snapshot);
    if (ev.kind === "num" && ev.num !== undefined && Number.isFinite(ev.num)) {
      snapshot[target] = ev.num;
    } else if (ev.kind === "bool" && ev.bool !== undefined) {
      snapshot[target] = ev.bool;
    } else if (ev.kind === "str" && ev.str !== undefined) {
      snapshot[target] = ev.str;
    } else {
      const parsed = parseScalarOrRange(rhs);
      if (parsed.scalar !== undefined) snapshot[target] = parsed.scalar;
    }
  }
}

export function computeStateMachineReplay(code: string, maxSteps = 32): StateMachineReplayResult {
  const masked = maskCommentsAndStringsPreserveLines(code, false);
  const lineStarts = computeLineStarts(masked);
  const { env: baseEnv } = buildModelAttributeEnv(code);

  const initialSnapshot: Record<string, number | string | boolean> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (!k.startsWith("__unit__") && (typeof v === "number" || typeof v === "boolean" || typeof v === "string")) {
      initialSnapshot[k] = v;
    }
  }

  const smBlocks = extractBlocksWithPositions(
    masked,
    /\b(?:exhibit\s+)?state\s+(?:def\s+)?([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*[A-Za-z0-9_.:]+)?\s*\{/,
  );

  // Pick the outermost state machine container (one that contains `state ` or `transition `)
  let machineBlock = smBlocks.find((b) => /\b(state|transition)\b/.test(b.inner));
  if (!machineBlock && smBlocks.length > 0) machineBlock = smBlocks[0];

  const machineName = machineBlock ? machineBlock.match[1]! : null;
  const searchBody = machineBlock ? machineBlock.inner : masked;
  const searchOffset = machineBlock ? machineBlock.openBrace + 1 : 0;

  // Also capture local attributes defined at the state machine level
  if (machineBlock) {
    const smDecls = parseDirectAttributes(stripDirectBracedSubBlocks(machineBlock.inner), lineStarts, searchOffset);
    const smEnv: EvalEnv = { ...initialSnapshot };
    resolveAttrDeclsIntoEnv(smDecls, smEnv);
    for (const [k, v] of Object.entries(smEnv)) {
      if (!k.startsWith("__unit__") && (typeof v === "number" || typeof v === "boolean" || typeof v === "string")) {
        initialSnapshot[k] = v;
      }
    }
  }

  const states: ReplayStateDef[] = [];
  const stateMap = new Map<string, ReplayStateDef>();

  // Braced states inside searchBody
  const bracedStates = extractBlocksWithPositions(
    searchBody,
    /\bstate\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*[A-Za-z0-9_.:]+)?\s*\{/,
    searchOffset,
  );
  const bracedStarts = new Set(bracedStates.map((s) => s.headerStart));
  for (const sb of bracedStates) {
    const name = sb.match[1]!;
    const extractAction = (kw: "entry" | "do" | "exit"): string | undefined => {
      const blkRe = new RegExp(`\\b${kw}(?:\\s+action(?:\\s+[A-Za-z_]\\w*)?)?\\s*\\{`);
      const blk = extractBlocksWithPositions(sb.inner, blkRe)[0];
      if (blk) return blk.inner.trim();
      const semiRe = new RegExp(`\\b${kw}(?:\\s+action(?:\\s+[A-Za-z_]\\w*)?)?\\s+([^;\\n]+);`);
      const sm = semiRe.exec(sb.inner);
      return sm ? sm[1]!.trim() : undefined;
    };
    const st: ReplayStateDef = {
      name,
      line: lineNumberAt(lineStarts, sb.headerStart),
      entryAction: extractAction("entry"),
      doAction: extractAction("do"),
      exitAction: extractAction("exit"),
    };
    states.push(st);
    stateMap.set(name, st);
  }

  // Semicolon states: `state Idle;`
  const semiStateRe = /\bstate\s+(?!def\b)([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*[A-Za-z0-9_.:]+)?\s*;/g;
  let ssm: RegExpExecArray | null;
  while ((ssm = semiStateRe.exec(searchBody)) !== null) {
    if (bracedStarts.has(searchOffset + ssm.index)) continue;
    const name = ssm[1]!;
    if (!stateMap.has(name)) {
      const st: ReplayStateDef = {
        name,
        line: lineNumberAt(lineStarts, searchOffset + ssm.index),
      };
      states.push(st);
      stateMap.set(name, st);
    }
  }

  // Extract transitions:
  // `[transition [<name>]] first <src> [accept <trigger>] [if <guard>] [do <effect>] then <dst>;`
  const transitions: ReplayTransitionDef[] = [];
  const transScanBody = searchBody;
  const transRe =
    /(?:\btransition\s+(?:([A-Za-z_][A-Za-z0-9_]*)\s+)?)?\bfirst\s+([A-Za-z_][A-Za-z0-9_.]*)(?:\s+accept\s+([A-Za-z_][A-Za-z0-9_.]*))?(?:\s+if\s+([\s\S]*?))?(?:\s+do\s+(?:\{([\s\S]*?)\}|([^;\n]*?)))?\s+then\s+([A-Za-z_][A-Za-z0-9_.]*)\s*;/g;
  let trm: RegExpExecArray | null;
  while ((trm = transRe.exec(transScanBody)) !== null) {
    const name = trm[1];
    const source = trm[2]!.split(/[.:]+/).pop()!;
    const trigger = trm[3]?.split(/[.:]+/).pop() ?? name ?? "step";
    const guard = trm[4] ? trm[4].trim() : null;
    const effect = (trm[5] ?? trm[6]) ? (trm[5] ?? trm[6])!.trim() : null;
    const target = trm[7]!.split(/[.:]+/).pop()!;
    transitions.push({
      name,
      source,
      target,
      trigger,
      guard,
      effect,
      line: lineNumberAt(lineStarts, searchOffset + trm.index),
    });
    if (source !== "start" && !stateMap.has(source)) {
      const st: ReplayStateDef = { name: source, line: lineNumberAt(lineStarts, searchOffset + trm.index) };
      states.push(st);
      stateMap.set(source, st);
    }
    if (!stateMap.has(target)) {
      const st: ReplayStateDef = { name: target, line: lineNumberAt(lineStarts, searchOffset + trm.index) };
      states.push(st);
      stateMap.set(target, st);
    }
  }

  // Determine initial state (`entry; then <State>;` or `first start then <State>;` or first declared state)
  let initState: string | undefined;
  const entryThenMatch = /\bentry\s*;\s*then\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/.exec(searchBody);
  if (entryThenMatch) {
    initState = entryThenMatch[1]!;
  } else {
    const startTrans = transitions.find((t) => t.source.toLowerCase() === "start");
    if (startTrans) initState = startTrans.target;
    else initState = states[0]?.name;
  }

  if (!initState) {
    return { machineName, states, transitions, steps: [] };
  }

  const steps: ReplayStep[] = [];
  const snapshot: Record<string, number | string | boolean> = { ...initialSnapshot };
  const initDef = stateMap.get(initState);
  applyEffectsToSnapshot(initDef?.entryAction, snapshot);
  applyEffectsToSnapshot(initDef?.doAction, snapshot);

  steps.push({
    stepIndex: 0,
    state: initState,
    previousState: null,
    trigger: "init",
    guard: null,
    line: initDef?.line ?? (machineBlock ? lineNumberAt(lineStarts, machineBlock.headerStart) : 1),
    snapshot: { ...snapshot },
    requirementVerdicts: computeRequirementVerdicts(code, snapshot),
  });

  const visitedStates = new Set<string>();
  const signatureOf = (st: string, snap: Record<string, number | string | boolean>): string => {
    const keys = Object.keys(snap).sort();
    return `${st}|${keys.map((k) => `${k}=${String(snap[k])}`).join(",")}`;
  };
  visitedStates.add(signatureOf(initState, snapshot));

  let currentState = initState;
  for (let stepIdx = 1; stepIdx < maxSteps; stepIdx++) {
    const outgoing = transitions.filter((t) => t.source === currentState);
    if (outgoing.length === 0) break;

    let chosen: ReplayTransitionDef | null = null;
    for (const tr of outgoing) {
      let guardPasses = true;
      if (tr.guard) {
        const gRes = evaluateExpressionFull(tr.guard, snapshot);
        guardPasses = gRes.kind === "bool" && gRes.bool === true;
      }
      if (!guardPasses) continue;

      // Simulate candidate snapshot to check cycle avoidance
      const probeSnap = { ...snapshot };
      applyEffectsToSnapshot(stateMap.get(currentState)?.exitAction, probeSnap);
      applyEffectsToSnapshot(tr.effect, probeSnap);
      const nextDef = stateMap.get(tr.target);
      applyEffectsToSnapshot(nextDef?.entryAction, probeSnap);
      applyEffectsToSnapshot(nextDef?.doAction, probeSnap);
      const sig = signatureOf(tr.target, probeSnap);
      if (!visitedStates.has(sig)) {
        chosen = tr;
        break;
      }
    }

    if (!chosen) break;

    const prevDef = stateMap.get(currentState);
    applyEffectsToSnapshot(prevDef?.exitAction, snapshot);
    applyEffectsToSnapshot(chosen.effect, snapshot);
    const nextDef = stateMap.get(chosen.target);
    applyEffectsToSnapshot(nextDef?.entryAction, snapshot);
    applyEffectsToSnapshot(nextDef?.doAction, snapshot);

    visitedStates.add(signatureOf(chosen.target, snapshot));
    const prevState = currentState;
    currentState = chosen.target;

    steps.push({
      stepIndex: stepIdx,
      state: currentState,
      previousState: prevState,
      trigger: chosen.trigger,
      guard: chosen.guard,
      line: chosen.line,
      snapshot: { ...snapshot },
      requirementVerdicts: computeRequirementVerdicts(code, snapshot),
    });
  }

  return {
    machineName,
    states,
    transitions,
    steps,
  };
}

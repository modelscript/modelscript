// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/fortran — Multi-Dimensional Arbitrary-Lower-Bound Array, Strided Slice,
 * and COMMON / EQUIVALENCE Storage Aliasing Verifier.
 *
 * Uses `@modelscript/runtime` abstract domains:
 *   - `ArraySegmentState` (array segmentation domain) for per-dimension & linearized bounds
 *   - `TvpiState` / `TvpiDomain` (Two-Variables-Per-Inequality) for relational symbolic
 *     loop & dimension bounds (e.g., `REAL A(-5:10, 0:N)` with `DO I = 0, N`)
 *   - `CongruenceDomain` / `CongruenceEnv` / `CongruenceValue` (`aℤ + b`) for strided
 *     array slices (`A(1:N:2)`), loop-step congruences, and disjoint-slice aliasing proofs
 */

import {
  analyzeMultiDimAffineDependence,
  ArraySegmentState,
  CongruenceDomain,
  CongruenceEnv,
  CongruenceValue,
  TvpiState,
  type MultiDimAffineExpr,
  type MultiDimAffineSubscript,
  type MultiDimAffineTerm,
  type RTECheckResult,
} from "@modelscript/formal";
import { NumericalInterval } from "@modelscript/runtime";
import { parseFortranScript, type FortranExpr, type FortranStmt, type FortranSubscript } from "../ast.js";

export interface FortranArrayDimSpec {
  readonly lowerExpr: string;
  readonly upperExpr: string;
  readonly lowerConst?: number | undefined;
  readonly upperConst?: number | undefined;
  readonly lowerBound: NumericalInterval;
  readonly upperBound: NumericalInterval;
  readonly extent: NumericalInterval;
}

export interface FortranArrayDeclaration {
  readonly unitName: string;
  readonly name: string;
  readonly upperName: string;
  readonly rank: number;
  readonly elemType: string;
  readonly elemBytes: number;
  readonly allocatable: boolean;
  readonly dims: FortranArrayDimSpec[];
  readonly segment: ArraySegmentState;
  readonly commonBlock?: string | undefined;
  readonly line: number;
}

export interface FortranCommonMember {
  readonly name: string;
  readonly upperName: string;
  readonly byteOffset: number;
  readonly byteSize: number | null;
  readonly elemBytes: number;
  readonly elemCount: number | null;
  readonly baseType: string;
  readonly dims: FortranArrayDimSpec[];
  readonly line: number;
}

export interface FortranCommonBlockSpec {
  readonly blockName: string;
  readonly unitName: string;
  readonly totalBytes: number | null;
  readonly members: FortranCommonMember[];
  readonly byteSegment: ArraySegmentState;
  readonly line: number;
}

export interface FortranCommonLayoutOverlap {
  readonly blockName: string;
  readonly unitA: string;
  readonly unitB: string;
  readonly memberA: string;
  readonly memberB: string;
  readonly overlapStartByte: number;
  readonly overlapEndByte: number;
  readonly reason: string;
  readonly line: number;
}

export interface FortranEquivalenceOverlap {
  readonly unitName: string;
  readonly groupVars: string[];
  readonly varA: string;
  readonly varB: string;
  readonly overlapStartByte: number;
  readonly overlapEndByte: number;
  readonly typeMismatch: boolean;
  readonly partialOffsetMismatch: boolean;
  readonly extendsBeforeCommon: boolean;
  readonly extendsPastCommon: boolean;
  readonly line: number;
  readonly description: string;
}

export interface FortranStridedSliceCheck {
  readonly unitName: string;
  readonly arrayName: string;
  readonly dimension: number;
  readonly start: NumericalInterval;
  readonly end: NumericalInterval;
  readonly stride: number | null;
  readonly congruence: string;
  readonly tightenedRange: [number, number];
  readonly validRange: [number, number];
  readonly verdict: "proven_safe" | "potential_bug" | "definite_bug";
  readonly line: number;
  readonly description: string;
}

export interface FortranArrayAliasingOptions {
  /** Optional interval bounds for symbolic variables / dummy parameters. */
  readonly inputBounds?: Record<string, [number, number]> | undefined;
  /** Optional module-level scalar constants. */
  readonly moduleConstants?: Record<string, number> | undefined;
  /** Optional starting RTE instruction ID (default: 30000). */
  readonly startInstId?: number | undefined;
}

export interface FortranArrayAliasingReport {
  readonly arrays: FortranArrayDeclaration[];
  readonly commonBlocks: FortranCommonBlockSpec[];
  readonly commonOverlaps: FortranCommonLayoutOverlap[];
  readonly equivalenceOverlaps: FortranEquivalenceOverlap[];
  readonly sliceChecks: FortranStridedSliceCheck[];
  readonly tvpiConstraintsCount: number;
  readonly congruenceVarsCount: number;
  readonly checks: RTECheckResult[];
  readonly isCertifiedSafe: boolean;
}

interface ParsedTypeInfo {
  readonly baseType: string;
  readonly elemBytes: number;
}

interface EquivalenceItemRef {
  readonly varName: string;
  readonly upperName: string;
  readonly subscripts: number[];
}

interface RawLine {
  readonly text: string;
  readonly line: number;
}

interface ParsedUnitBlock {
  readonly name: string;
  readonly upperName: string;
  readonly kind: "SUBROUTINE" | "FUNCTION" | "PROGRAM" | "MODULE" | "SCRIPT";
  readonly params: string[];
  readonly lines: RawLine[];
  readonly startLine: number;
}

interface UnitAnalysisEnv {
  readonly unit: ParsedUnitBlock;
  readonly constants: Record<string, number>;
  readonly varTypes: Map<string, ParsedTypeInfo>;
  readonly arrays: Map<string, FortranArrayDeclaration>;
  readonly commonMembersByVar: Map<string, { blockName: string; offset: number; totalBytes: number | null }>;
  readonly equivalenceGroups: Map<string, { groupId: number; byteOffset: number; byteEnd: number; vars: string[] }>;
  readonly intervals: Map<string, NumericalInterval>;
  tvpi: TvpiState;
  congruence: CongruenceEnv;
}

const congruenceDomain = new CongruenceDomain();

function splitTopLevelCommas(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
    } else if (ch === "(" || ch === "[") {
      depth++;
      cur += ch;
    } else if (ch === ")" || ch === "]") {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === "," && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function splitTopLevelColons(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    else if (ch === ":" && depth === 0) {
      out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  out.push(cur.trim());
  return out;
}

function stripInlineComment(raw: string): string {
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] ?? "";
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "!") {
      return raw.slice(0, i);
    }
  }
  return raw;
}

function mergeFortranLines(source: string): RawLine[] {
  const rawLines = source.split(/\r?\n/);
  const isFixedForm = rawLines.some((l) => /^[cC*]\s/.test(l) || (l.length >= 6 && /^ {5}[^\s0]/.test(l)));
  const logicalLines: RawLine[] = [];

  let pendingText = "";
  let pendingLine = 1;
  let inContinuation = false;

  for (let idx = 0; idx < rawLines.length; idx++) {
    const lineNo = idx + 1;
    let line = rawLines[idx] ?? "";
    if (isFixedForm && /^[cC*]/.test(line)) {
      continue;
    }
    line = stripInlineComment(line);
    if (!line.trim()) {
      if (!inContinuation) continue;
    }

    if (isFixedForm && line.length >= 6 && /^ {5}[^\s0]/.test(line)) {
      const contContent = line.slice(6).trim();
      if (logicalLines.length > 0 && !inContinuation) {
        const prev = logicalLines.pop()!;
        pendingText = `${prev.text} ${contContent}`.trim();
        pendingLine = prev.line;
      } else {
        pendingText = `${pendingText} ${contContent}`.trim();
      }
      logicalLines.push({ text: pendingText, line: pendingLine });
      pendingText = "";
      inContinuation = false;
      continue;
    }

    const trimmedEnd = line.trimEnd();
    const hasFreeCont = trimmedEnd.endsWith("&");
    let segment = hasFreeCont ? trimmedEnd.slice(0, -1).trimEnd() : trimmedEnd;
    if (inContinuation && segment.trimStart().startsWith("&")) {
      segment = segment.trimStart().slice(1);
    }

    if (!inContinuation) {
      pendingLine = lineNo;
      pendingText = segment.trim();
    } else {
      pendingText = `${pendingText} ${segment.trim()}`.trim();
    }

    if (hasFreeCont) {
      inContinuation = true;
    } else {
      if (pendingText) {
        logicalLines.push({ text: pendingText, line: pendingLine });
      }
      pendingText = "";
      inContinuation = false;
    }
  }
  if (pendingText) {
    logicalLines.push({ text: pendingText, line: pendingLine });
  }
  return logicalLines;
}

function parseProgramUnits(lines: readonly RawLine[]): ParsedUnitBlock[] {
  const units: ParsedUnitBlock[] = [];
  let current: {
    name: string;
    upperName: string;
    kind: ParsedUnitBlock["kind"];
    params: string[];
    lines: RawLine[];
    startLine: number;
  } | null = null;
  const topLines: RawLine[] = [];

  for (const entry of lines) {
    const t = entry.text.trim();
    if (!t) continue;

    const endUnitM = /^END\s*(SUBROUTINE|FUNCTION|PROGRAM|MODULE)\b/i.exec(t);
    if (endUnitM) {
      if (current) {
        units.push(current);
        current = null;
      }
      continue;
    }

    if (/^CONTAINS\b/i.test(t)) {
      if (current && current.kind === "MODULE") {
        units.push(current);
        current = null;
      }
      continue;
    }

    const headerM =
      /^(?:(?:PURE|ELEMENTAL|RECURSIVE|REAL(?:\s*(?:\*\s*\d+|\([^)]*\)))?|INTEGER(?:\s*(?:\*\s*\d+|\([^)]*\)))?|DOUBLE\s+PRECISION|LOGICAL|COMPLEX(?:\s*(?:\*\s*\d+|\([^)]*\)))?|CHARACTER(?:\s*(?:\*\s*\d+|\([^)]*\)))?)\s+)*(SUBROUTINE|FUNCTION|PROGRAM|MODULE)\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*\(([^)]*)\))?/i.exec(
        t,
      );
    if (headerM && !/^END\b/i.test(t) && !/^MODULE\s+PROCEDURE\b/i.test(t)) {
      if (current) {
        units.push(current);
      }
      const kind = headerM[1]!.toUpperCase() as ParsedUnitBlock["kind"];
      const name = headerM[2]!;
      const params = headerM[3]
        ? splitTopLevelCommas(headerM[3])
            .map((p) => p.trim().toUpperCase())
            .filter(Boolean)
        : [];
      current = {
        name,
        upperName: name.toUpperCase(),
        kind,
        params,
        lines: [entry],
        startLine: entry.line,
      };
      continue;
    }

    if (current) {
      current.lines.push(entry);
    } else {
      topLines.push(entry);
    }
  }

  if (current) {
    units.push(current);
  }
  if (topLines.length > 0 && units.length === 0) {
    units.push({
      name: "main",
      upperName: "MAIN",
      kind: "SCRIPT",
      params: [],
      lines: topLines,
      startLine: topLines[0]?.line ?? 1,
    });
  }
  return units;
}

function parseTypeSpecPrefix(prefix: string): ParsedTypeInfo | null {
  const up = prefix.toUpperCase().replace(/\s+/g, " ").trim();
  if (/^DOUBLE\s+PRECISION\b/.test(up)) {
    return { baseType: "REAL", elemBytes: 8 };
  }
  if (/^DOUBLE\s+COMPLEX\b/.test(up)) {
    return { baseType: "COMPLEX", elemBytes: 16 };
  }
  const starM = /^(REAL|INTEGER|LOGICAL|COMPLEX|CHARACTER)\s*\*\s*(\d+)/.exec(up);
  if (starM) {
    const base = starM[1]!;
    const bytes = Number.parseInt(starM[2]!, 10);
    return { baseType: base, elemBytes: Number.isFinite(bytes) && bytes > 0 ? bytes : 4 };
  }
  const kindM = /^(REAL|INTEGER|LOGICAL|COMPLEX|CHARACTER)\s*\(\s*(?:(?:KIND|LEN)\s*=\s*)?(\d+)\s*\)/.exec(up);
  if (kindM) {
    const base = kindM[1]!;
    const kv = Number.parseInt(kindM[2]!, 10);
    if (base === "CHARACTER") {
      return { baseType: base, elemBytes: Math.max(1, kv) };
    }
    if (base === "COMPLEX") {
      return { baseType: base, elemBytes: kv === 8 ? 16 : kv === 4 ? 8 : kv };
    }
    return { baseType: base, elemBytes: kv === 2 || kv === 4 || kv === 8 || kv === 16 ? kv : 4 };
  }
  const plainM = /^(REAL|INTEGER|LOGICAL|COMPLEX|CHARACTER)\b/.exec(up);
  if (plainM) {
    const base = plainM[1]!;
    const elemBytes = base === "COMPLEX" ? 8 : base === "CHARACTER" ? 1 : 4;
    return { baseType: base, elemBytes };
  }
  return null;
}

function defaultImplicitType(varUpper: string): ParsedTypeInfo {
  const ch = varUpper.charCodeAt(0);
  if (ch >= 73 && ch <= 78) {
    return { baseType: "INTEGER", elemBytes: 4 };
  }
  return { baseType: "REAL", elemBytes: 4 };
}

function evalConstExprString(exprText: string, constants: Record<string, number>): number | undefined {
  const trimmed = exprText.trim();
  if (!trimmed) return undefined;
  const directNum = Number(trimmed.replace(/[dD]/g, "e").replace(/_[A-Za-z0-9_]+$/, ""));
  if (!Number.isNaN(directNum) && /^-?\d+(?:\.\d+)?(?:[eEdD][+-]?\d+)?(?:_[A-Za-z0-9_]+)?$/.test(trimmed)) {
    return Math.trunc(directNum);
  }
  const upper = trimmed.toUpperCase();
  if (constants[upper] !== undefined) return Math.trunc(constants[upper]!);
  if (constants[trimmed] !== undefined) return Math.trunc(constants[trimmed]!);
  try {
    const parsed = parseFortranScript(`__e__ = ${trimmed}`);
    const first = parsed[0];
    if (first?.kind === "assign") {
      const iv = evalExprInterval(first.expr, constants, new Map());
      if (iv.isConstant() && Number.isFinite(iv.low)) {
        return Math.trunc(iv.low);
      }
    }
  } catch {
    // Fallback
  }
  return undefined;
}

function evalExprInterval(
  expr: FortranExpr,
  constants: Record<string, number>,
  intervals: ReadonlyMap<string, NumericalInterval>,
): NumericalInterval {
  switch (expr.kind) {
    case "number":
      return NumericalInterval.const(expr.value);
    case "boolean":
      return NumericalInterval.const(expr.value ? 1 : 0);
    case "var": {
      const upper = expr.name.toUpperCase();
      if (constants[upper] !== undefined) return NumericalInterval.const(constants[upper]!);
      if (constants[expr.name] !== undefined) return NumericalInterval.const(constants[expr.name]!);
      return intervals.get(upper) ?? new NumericalInterval(1, 100);
    }
    case "unary": {
      const inner = evalExprInterval(expr.expr, constants, intervals);
      return expr.op === "-" ? inner.neg() : inner;
    }
    case "binary": {
      const l = evalExprInterval(expr.left, constants, intervals);
      const r = evalExprInterval(expr.right, constants, intervals);
      switch (expr.op) {
        case "+":
          return l.add(r);
        case "-":
          return l.sub(r);
        case "*":
          return l.mul(r);
        case "/":
          return l.div(r).result;
        default:
          return NumericalInterval.TOP;
      }
    }
    default:
      return NumericalInterval.TOP;
  }
}

function evalExprCongruence(expr: FortranExpr, env: CongruenceEnv, constants: Record<string, number>): CongruenceValue {
  switch (expr.kind) {
    case "number":
      return Number.isInteger(expr.value) ? CongruenceValue.const(Math.trunc(expr.value)) : CongruenceValue.TOP;
    case "var": {
      const up = expr.name.toUpperCase();
      if (constants[up] !== undefined && Number.isInteger(constants[up]!)) {
        return CongruenceValue.const(Math.trunc(constants[up]!));
      }
      return env.get(up);
    }
    case "unary": {
      const inner = evalExprCongruence(expr.expr, env, constants);
      return expr.op === "-" ? inner.neg() : inner;
    }
    case "binary": {
      const l = evalExprCongruence(expr.left, env, constants);
      const r = evalExprCongruence(expr.right, env, constants);
      switch (expr.op) {
        case "+":
          return l.add(r);
        case "-":
          return l.sub(r);
        case "*":
          return l.mul(r);
        default:
          return CongruenceValue.TOP;
      }
    }
    default:
      return CongruenceValue.TOP;
  }
}

/**
 * Extracts linear form `coeff * baseVar + offset` from an integer expression when possible.
 */
function extractAffineVarForm(
  expr: FortranExpr,
  constants: Record<string, number>,
): { varName: string; coeff: number; offset: number } | { constVal: number } | null {
  switch (expr.kind) {
    case "number":
      return Number.isInteger(expr.value) ? { constVal: Math.trunc(expr.value) } : null;
    case "var": {
      const up = expr.name.toUpperCase();
      if (constants[up] !== undefined) return { constVal: Math.trunc(constants[up]!) };
      return { varName: up, coeff: 1, offset: 0 };
    }
    case "unary": {
      const inner = extractAffineVarForm(expr.expr, constants);
      if (!inner) return null;
      if ("constVal" in inner) return { constVal: expr.op === "-" ? -inner.constVal : inner.constVal };
      return expr.op === "-" ? { varName: inner.varName, coeff: -inner.coeff, offset: -inner.offset } : inner;
    }
    case "binary": {
      const l = extractAffineVarForm(expr.left, constants);
      const r = extractAffineVarForm(expr.right, constants);
      if (!l || !r) return null;
      if ("constVal" in l && "constVal" in r) {
        if (expr.op === "+") return { constVal: l.constVal + r.constVal };
        if (expr.op === "-") return { constVal: l.constVal - r.constVal };
        if (expr.op === "*") return { constVal: l.constVal * r.constVal };
        return null;
      }
      if (!("constVal" in l) && "constVal" in r) {
        if (expr.op === "+") return { varName: l.varName, coeff: l.coeff, offset: l.offset + r.constVal };
        if (expr.op === "-") return { varName: l.varName, coeff: l.coeff, offset: l.offset - r.constVal };
        if (expr.op === "*") return { varName: l.varName, coeff: l.coeff * r.constVal, offset: l.offset * r.constVal };
        return null;
      }
      if ("constVal" in l && !("constVal" in r)) {
        if (expr.op === "+") return { varName: r.varName, coeff: r.coeff, offset: r.offset + l.constVal };
        if (expr.op === "-") return { varName: r.varName, coeff: -r.coeff, offset: l.constVal - r.offset };
        if (expr.op === "*") return { varName: r.varName, coeff: r.coeff * l.constVal, offset: r.offset * l.constVal };
        return null;
      }
      return null;
    }
    default:
      return null;
  }
}

function parseDimListString(
  dimBody: string,
  constants: Record<string, number>,
  intervals: ReadonlyMap<string, NumericalInterval>,
): { dims: FortranArrayDimSpec[]; deferred: boolean } {
  const parts = splitTopLevelCommas(dimBody);
  const dims: FortranArrayDimSpec[] = [];
  let deferred = false;

  for (const rawDim of parts) {
    const colonParts = splitTopLevelColons(rawDim);
    if (colonParts.length === 1) {
      const hiText = colonParts[0]!;
      if (hiText === "*" || hiText === ":") {
        deferred = true;
        dims.push({
          lowerExpr: "1",
          upperExpr: hiText,
          lowerConst: 1,
          lowerBound: NumericalInterval.const(1),
          upperBound: new NumericalInterval(1, Infinity),
          extent: new NumericalInterval(1, Infinity),
        });
      } else {
        const hiConst = evalConstExprString(hiText, constants);
        const hiBound =
          hiConst !== undefined
            ? NumericalInterval.const(hiConst)
            : evalExprInterval(parseExprText(hiText), constants, intervals);
        const loBound = NumericalInterval.const(1);
        const ext = hiBound.sub(loBound).add(NumericalInterval.const(1));
        dims.push({
          lowerExpr: "1",
          upperExpr: hiText,
          lowerConst: 1,
          ...(hiConst !== undefined ? { upperConst: hiConst } : {}),
          lowerBound: loBound,
          upperBound: hiBound,
          extent: new NumericalInterval(Math.max(0, ext.low), Math.max(0, ext.high)),
        });
      }
    } else {
      const loText = colonParts[0] || "1";
      const hiText = colonParts[1] || ":";
      if (!colonParts[0] && (hiText === ":" || !colonParts[1])) {
        deferred = true;
        dims.push({
          lowerExpr: "1",
          upperExpr: ":",
          lowerConst: 1,
          lowerBound: NumericalInterval.const(1),
          upperBound: new NumericalInterval(1, Infinity),
          extent: new NumericalInterval(0, Infinity),
        });
        continue;
      }
      if (hiText === "*" || hiText === ":") {
        deferred = true;
        const loConst = evalConstExprString(loText, constants);
        const loBound =
          loConst !== undefined
            ? NumericalInterval.const(loConst)
            : evalExprInterval(parseExprText(loText), constants, intervals);
        dims.push({
          lowerExpr: loText,
          upperExpr: hiText,
          ...(loConst !== undefined ? { lowerConst: loConst } : {}),
          lowerBound: loBound,
          upperBound: new NumericalInterval(loBound.low, Infinity),
          extent: new NumericalInterval(1, Infinity),
        });
        continue;
      }
      const loConst = evalConstExprString(loText, constants);
      const hiConst = evalConstExprString(hiText, constants);
      const loBound =
        loConst !== undefined
          ? NumericalInterval.const(loConst)
          : evalExprInterval(parseExprText(loText), constants, intervals);
      const hiBound =
        hiConst !== undefined
          ? NumericalInterval.const(hiConst)
          : evalExprInterval(parseExprText(hiText), constants, intervals);
      const ext = hiBound.sub(loBound).add(NumericalInterval.const(1));
      dims.push({
        lowerExpr: loText,
        upperExpr: hiText,
        ...(loConst !== undefined ? { lowerConst: loConst } : {}),
        ...(hiConst !== undefined ? { upperConst: hiConst } : {}),
        lowerBound: loBound,
        upperBound: hiBound,
        extent: new NumericalInterval(Math.max(0, ext.low), Math.max(0, ext.high)),
      });
    }
  }
  return { dims, deferred };
}

function parseExprText(text: string): FortranExpr {
  const trimmed = text.trim();
  const numM = /^(-?\d+(?:\.\d+)?(?:[eEdD][+-]?\d+)?)(?:_[A-Za-z0-9_]+)?$/.exec(trimmed);
  if (numM) {
    return { kind: "number", value: Number(numM[1]!.replace(/[dD]/g, "e")) };
  }
  try {
    const parsed = parseFortranScript(`__e__ = ${trimmed}`);
    const first = parsed[0];
    if (first?.kind === "assign") return first.expr;
  } catch {
    // fallback
  }
  return { kind: "var", name: trimmed };
}

function buildArraySegment(dims: readonly FortranArrayDimSpec[], allocatable: boolean): ArraySegmentState {
  if (allocatable) {
    const z = NumericalInterval.const(0);
    return new ArraySegmentState(
      z,
      NumericalInterval.BOTTOM,
      NumericalInterval.BOTTOM,
      NumericalInterval.BOTTOM,
      NumericalInterval.BOTTOM,
      dims.map(() => z),
    );
  }
  const dimIvs = dims.map((d) => new NumericalInterval(Math.max(0, d.extent.low), Math.max(0, d.extent.high)));
  let totalLow = 1;
  let totalHigh = 1;
  for (const d of dimIvs) {
    totalLow *= Math.max(0, d.low);
    totalHigh = Number.isFinite(d.high) ? totalHigh * Math.max(1, d.high) : Infinity;
  }
  return new ArraySegmentState(
    new NumericalInterval(totalLow, totalHigh),
    NumericalInterval.TOP,
    NumericalInterval.TOP,
    NumericalInterval.TOP,
    NumericalInterval.TOP,
    dimIvs,
  );
}

function seedTvpiForArray(
  tvpi: TvpiState,
  arrUpper: string,
  dims: readonly FortranArrayDimSpec[],
  constants: Record<string, number>,
): void {
  dims.forEach((d, idx) => {
    const loSym = `__ARR_${arrUpper}_LO_${idx}`;
    const hiSym = `__ARR_${arrUpper}_HI_${idx}`;
    const loForm = extractAffineVarForm(parseExprText(d.lowerExpr), constants);
    if (loForm && !("constVal" in loForm)) {
      // loSym == coeff * var + offset
      tvpi.addInequality(loSym, loForm.varName, 1, -loForm.coeff, loForm.offset);
      tvpi.addInequality(loSym, loForm.varName, -1, loForm.coeff, -loForm.offset);
    }
    const hiForm = extractAffineVarForm(parseExprText(d.upperExpr), constants);
    if (hiForm && !("constVal" in hiForm)) {
      // hiSym == coeff * var + offset
      tvpi.addInequality(hiSym, hiForm.varName, 1, -hiForm.coeff, hiForm.offset);
      tvpi.addInequality(hiSym, hiForm.varName, -1, hiForm.coeff, -hiForm.offset);
    }
  });
}

/**
 * Checks whether `TvpiState` proves `lhsExpr <= rhsExpr` (by checking `support(1*lhs - 1*rhs) <= 0`).
 */
function tvpiProvesLeq(tvpi: TvpiState, lhsVar: string, lhsOffset: number, rhsVar: string, rhsOffset: number): boolean {
  if (lhsVar === rhsVar) {
    return lhsOffset <= rhsOffset;
  }
  const { poly, swapped } = tvpi.getPolygon(lhsVar, rhsVar);
  if (poly.isBottomState) return true;
  if (poly.constraints.length === 0) return false;
  // Query max(lhsVar - rhsVar)
  const dirA = swapped ? -1 : 1;
  const dirB = swapped ? 1 : -1;
  const maxDiff = poly.support(dirA, dirB);
  if (!Number.isFinite(maxDiff)) return false;
  // lhsVar + lhsOffset <= rhsVar + rhsOffset  <=>  lhsVar - rhsVar <= rhsOffset - lhsOffset
  return maxDiff <= rhsOffset - lhsOffset + 1e-7;
}

function parseDeclaratorNameAndDims(item: string): { name: string; dimText?: string; initText?: string } | null {
  let depth = 0;
  let quote: string | null = null;
  let firstParen = -1;
  let matchParen = -1;
  let eqIdx = -1;
  for (let i = 0; i < item.length; i++) {
    const ch = item[i] ?? "";
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(") {
      if (depth === 0 && firstParen === -1) firstParen = i;
      depth++;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
      if (depth === 0 && firstParen !== -1 && matchParen === -1) matchParen = i;
    } else if (ch === "=" && depth === 0 && item[i + 1] !== "=" && item[i + 1] !== ">") {
      eqIdx = i;
      break;
    }
  }
  const head = (firstParen !== -1 ? item.slice(0, firstParen) : eqIdx !== -1 ? item.slice(0, eqIdx) : item).trim();
  const nameM = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(head);
  if (!nameM) return null;
  const dimText =
    firstParen !== -1 && matchParen > firstParen && (eqIdx === -1 || firstParen < eqIdx)
      ? item.slice(firstParen + 1, matchParen)
      : undefined;
  const initText = eqIdx !== -1 ? item.slice(eqIdx + 1).trim() : undefined;
  return {
    name: nameM[1]!,
    ...(dimText !== undefined ? { dimText } : {}),
    ...(initText !== undefined ? { initText } : {}),
  };
}

function parseEquivalenceItem(raw: string, constants: Record<string, number>): EquivalenceItemRef | null {
  const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(([^)]*)\))?\s*$/.exec(raw);
  if (!m) return null;
  const varName = m[1]!;
  const subs: number[] = [];
  if (m[2]) {
    for (const part of splitTopLevelCommas(m[2])) {
      const val = evalConstExprString(part, constants);
      subs.push(val ?? 1);
    }
  }
  return { varName, upperName: varName.toUpperCase(), subscripts: subs };
}

function computeLinearElemOffset(subscripts: readonly number[], dims: readonly FortranArrayDimSpec[]): number {
  if (subscripts.length === 0 || dims.length === 0) return 0;
  let offset = 0;
  let stride = 1;
  for (let d = 0; d < Math.min(subscripts.length, dims.length); d++) {
    const lo = dims[d]!.lowerConst ?? 1;
    const ext = dims[d]!.extent.isConstant() ? Math.max(1, dims[d]!.extent.low) : 1;
    offset += (subscripts[d]! - lo) * stride;
    stride *= ext;
  }
  return offset;
}

function getArrayTotalByteSize(
  varUpper: string,
  env: UnitAnalysisEnv,
): {
  byteSize: number | null;
  elemBytes: number;
  elemCount: number | null;
  baseType: string;
  dims: FortranArrayDimSpec[];
} {
  const arr = env.arrays.get(varUpper);
  const typeInfo = env.varTypes.get(varUpper) ?? defaultImplicitType(varUpper);
  if (!arr) {
    return {
      byteSize: typeInfo.elemBytes,
      elemBytes: typeInfo.elemBytes,
      elemCount: 1,
      baseType: typeInfo.baseType,
      dims: [],
    };
  }
  let count = 1;
  let allConst = arr.dims.length > 0;
  for (const d of arr.dims) {
    if (d.extent.isConstant() && Number.isFinite(d.extent.low)) {
      count *= Math.max(0, d.extent.low);
    } else {
      allConst = false;
    }
  }
  return {
    byteSize: allConst ? count * arr.elemBytes : null,
    elemBytes: arr.elemBytes,
    elemCount: allConst ? count : null,
    baseType: arr.elemType,
    dims: arr.dims,
  };
}

function splitCommonSegments(body: string): Array<{ blockName: string; varsRaw: string }> {
  const segments: Array<{ blockName: string; varsRaw: string }> = [];
  let i = 0;
  const n = body.length;
  let currentBlock = "BLANK_COMMON";

  while (i < n) {
    while (i < n && /[\s,]/.test(body[i]!)) i++;
    if (i >= n) break;

    if (body[i] === "/") {
      const endSlash = body.indexOf("/", i + 1);
      if (endSlash === -1) break;
      const rawName = body.slice(i + 1, endSlash).trim();
      currentBlock = rawName ? rawName.toUpperCase() : "BLANK_COMMON";
      i = endSlash + 1;
    }

    // Collect variable list until next top-level `/`
    let depth = 0;
    const start = i;
    while (i < n) {
      const ch = body[i]!;
      if (ch === "(") depth++;
      else if (ch === ")") depth = Math.max(0, depth - 1);
      else if (ch === "/" && depth === 0) break;
      i++;
    }
    const varsRaw = body.slice(start, i).trim().replace(/,+$/, "");
    if (varsRaw) {
      segments.push({ blockName: currentBlock, varsRaw });
    }
  }
  return segments;
}

/**
 * Verifies multi-dimensional arbitrary-lower-bound Fortran arrays, strided array slices,
 * and `COMMON` / `EQUIVALENCE` storage overlap using `ArraySegmentState`, `TvpiState`,
 * and `CongruenceDomain`.
 */
export function verifyFortranArraysAndAliasing(
  source: string,
  options: FortranArrayAliasingOptions = {},
): FortranArrayAliasingReport {
  let nextInstId = options.startInstId ?? 30000;
  const checks: RTECheckResult[] = [];
  const allArrays: FortranArrayDeclaration[] = [];
  const allCommonBlocks: FortranCommonBlockSpec[] = [];
  const commonOverlaps: FortranCommonLayoutOverlap[] = [];
  const equivalenceOverlaps: FortranEquivalenceOverlap[] = [];
  const sliceChecks: FortranStridedSliceCheck[] = [];

  const mergedLines = mergeFortranLines(source);
  const units = parseProgramUnits(mergedLines);

  let moduleConstants: Record<string, number> = { ...(options.moduleConstants ?? {}) };
  let totalTvpiConstraints = 0;
  let totalCongruenceVars = 0;

  const commonSpecsByName = new Map<string, FortranCommonBlockSpec[]>();

  for (const unit of units) {
    const constants: Record<string, number> = { ...moduleConstants };
    const intervals = new Map<string, NumericalInterval>();
    if (options.inputBounds) {
      for (const [k, [lo, hi]] of Object.entries(options.inputBounds)) {
        intervals.set(k.toUpperCase(), new NumericalInterval(lo, hi));
      }
    }

    const env: UnitAnalysisEnv = {
      unit,
      constants,
      varTypes: new Map(),
      arrays: new Map(),
      commonMembersByVar: new Map(),
      equivalenceGroups: new Map(),
      intervals,
      tvpi: TvpiState.top(),
      congruence: CongruenceEnv.top(),
    };

    const rawEquivalenceSets: Array<{ items: EquivalenceItemRef[]; line: number }> = [];
    const rawCommonLines: Array<{ body: string; line: number }> = [];

    // Pass 1: Declarations (PARAMETER, types, DIMENSION, COMMON, EQUIVALENCE)
    for (const raw of unit.lines) {
      const t = raw.text.trim();
      const upper = t.toUpperCase();

      // PARAMETER (N = 10, M = 20)
      const paramStmtM = /^PARAMETER\s*\((.+)\)$/i.exec(t);
      if (paramStmtM) {
        for (const item of splitTopLevelCommas(paramStmtM[1]!)) {
          const eq = item.indexOf("=");
          if (eq !== -1) {
            const name = item.slice(0, eq).trim().toUpperCase();
            const val = evalConstExprString(item.slice(eq + 1), constants);
            if (name && val !== undefined) {
              constants[name] = val;
              intervals.set(name, NumericalInterval.const(val));
              env.congruence = congruenceDomain.assignConst(env.congruence, name, val);
            }
          }
        }
        continue;
      }

      // DIMENSION A(-5:10, 0:N), B(4)
      const dimStmtM = /^DIMENSION\s+(?:::\s*)?(.+)$/i.exec(t);
      if (dimStmtM) {
        for (const item of splitTopLevelCommas(dimStmtM[1]!)) {
          const decl = parseDeclaratorNameAndDims(item);
          if (!decl || !decl.dimText) continue;
          const upName = decl.name.toUpperCase();
          const typeInfo = env.varTypes.get(upName) ?? defaultImplicitType(upName);
          const { dims, deferred } = parseDimListString(decl.dimText, constants, intervals);
          const seg = buildArraySegment(dims, deferred);
          seedTvpiForArray(env.tvpi, upName, dims, constants);
          const arrDecl: FortranArrayDeclaration = {
            unitName: unit.name,
            name: decl.name,
            upperName: upName,
            rank: dims.length,
            elemType: typeInfo.baseType,
            elemBytes: typeInfo.elemBytes,
            allocatable: deferred,
            dims,
            segment: seg,
            line: raw.line,
          };
          env.arrays.set(upName, arrDecl);
        }
        continue;
      }

      // COMMON /BLK/ A(10), B
      const commonM = /^COMMON\s*(.+)$/i.exec(t);
      if (commonM && !/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(t)) {
        rawCommonLines.push({ body: commonM[1]!, line: raw.line });
        continue;
      }

      // EQUIVALENCE (A, B), (C(2), D(1))
      const equivM = /^EQUIVALENCE\s+(.+)$/i.exec(t);
      if (equivM) {
        const groupMatches = equivM[1]!.match(/\([^()]*(?:\([^()]*\)[^()]*)*\)/g) ?? [];
        for (const grp of groupMatches) {
          const inner = grp.slice(1, -1);
          const items: EquivalenceItemRef[] = [];
          for (const part of splitTopLevelCommas(inner)) {
            const ref = parseEquivalenceItem(part, constants);
            if (ref) items.push(ref);
          }
          if (items.length >= 2) {
            rawEquivalenceSets.push({ items, line: raw.line });
          }
        }
        continue;
      }

      // Type Declaration Statements (free-form `::` or F77 style without `::`)
      const typePrefixM =
        /^((?:REAL|INTEGER|DOUBLE\s+PRECISION|DOUBLE\s+COMPLEX|LOGICAL|COMPLEX|CHARACTER)\b(?:\s*(?:\*\s*\d+|\([^)]*\)))?)(?=\s|,|:|$)(.*)$/i.exec(
          t,
        );
      if (typePrefixM && !/\b(?:SUBROUTINE|FUNCTION|PROGRAM|MODULE)\b/i.test(upper)) {
        const typeInfo = parseTypeSpecPrefix(typePrefixM[1]!);
        const rest = typePrefixM[2]!.trim();
        if (typeInfo && rest && !rest.startsWith("=")) {
          let attrDimText: string | undefined;
          let isParam = false;
          let isAlloc = false;
          let declListRaw = rest;

          const dcol = rest.indexOf("::");
          if (dcol !== -1) {
            const attrStr = rest.slice(0, dcol);
            declListRaw = rest.slice(dcol + 2);
            isParam = /\bPARAMETER\b/i.test(attrStr);
            isAlloc = /\bALLOCATABLE\b/i.test(attrStr);
            const dimAttrM = /\bDIMENSION\s*\(([^)]+)\)/i.exec(attrStr);
            if (dimAttrM) attrDimText = dimAttrM[1];
          } else if (rest.startsWith(",")) {
            // Invalid without ::, skip
            declListRaw = "";
          }

          for (const item of splitTopLevelCommas(declListRaw)) {
            const decl = parseDeclaratorNameAndDims(item);
            if (!decl) continue;
            const upName = decl.name.toUpperCase();
            env.varTypes.set(upName, typeInfo);

            if (isParam && decl.initText) {
              const cVal = evalConstExprString(decl.initText, constants);
              if (cVal !== undefined) {
                constants[upName] = cVal;
                intervals.set(upName, NumericalInterval.const(cVal));
                env.congruence = congruenceDomain.assignConst(env.congruence, upName, cVal);
              }
            }

            const dimText = decl.dimText ?? attrDimText;
            if (dimText) {
              const { dims, deferred } = parseDimListString(dimText, constants, intervals);
              const alloc = isAlloc || deferred;
              const seg = buildArraySegment(dims, alloc);
              seedTvpiForArray(env.tvpi, upName, dims, constants);
              env.arrays.set(upName, {
                unitName: unit.name,
                name: decl.name,
                upperName: upName,
                rank: dims.length,
                elemType: typeInfo.baseType,
                elemBytes: typeInfo.elemBytes,
                allocatable: alloc,
                dims,
                segment: seg,
                line: raw.line,
              });
            }
          }
        }
      }
    }

    if (unit.kind === "MODULE") {
      moduleConstants = { ...moduleConstants, ...constants };
    }

    // Resolve COMMON blocks in this unit
    const commonBlocksInUnit = new Map<
      string,
      { members: FortranCommonMember[]; offset: number | null; line: number }
    >();
    for (const rc of rawCommonLines) {
      for (const seg of splitCommonSegments(rc.body)) {
        let entry = commonBlocksInUnit.get(seg.blockName);
        if (!entry) {
          entry = { members: [], offset: 0, line: rc.line };
          commonBlocksInUnit.set(seg.blockName, entry);
        }
        for (const item of splitTopLevelCommas(seg.varsRaw)) {
          const decl = parseDeclaratorNameAndDims(item);
          if (!decl) continue;
          const upName = decl.name.toUpperCase();
          const typeInfo = env.varTypes.get(upName) ?? defaultImplicitType(upName);
          if (decl.dimText && !env.arrays.has(upName)) {
            const { dims, deferred } = parseDimListString(decl.dimText, constants, intervals);
            const arrSeg = buildArraySegment(dims, deferred);
            seedTvpiForArray(env.tvpi, upName, dims, constants);
            env.arrays.set(upName, {
              unitName: unit.name,
              name: decl.name,
              upperName: upName,
              rank: dims.length,
              elemType: typeInfo.baseType,
              elemBytes: typeInfo.elemBytes,
              allocatable: deferred,
              dims,
              segment: arrSeg,
              commonBlock: seg.blockName,
              line: rc.line,
            });
          } else if (env.arrays.has(upName)) {
            const existing = env.arrays.get(upName)!;
            env.arrays.set(upName, { ...existing, commonBlock: seg.blockName });
          }

          const sizeInfo = getArrayTotalByteSize(upName, env);
          const curOffset = entry.offset ?? 0;
          entry.members.push({
            name: decl.name,
            upperName: upName,
            byteOffset: curOffset,
            byteSize: sizeInfo.byteSize,
            elemBytes: sizeInfo.elemBytes,
            elemCount: sizeInfo.elemCount,
            baseType: sizeInfo.baseType,
            dims: sizeInfo.dims,
            line: rc.line,
          });
          env.commonMembersByVar.set(upName, {
            blockName: seg.blockName,
            offset: curOffset,
            totalBytes: null,
          });
          if (entry.offset !== null && sizeInfo.byteSize !== null) {
            entry.offset += sizeInfo.byteSize;
          } else {
            entry.offset = null;
          }
        }
      }
    }

    for (const [blockName, cb] of commonBlocksInUnit.entries()) {
      for (const m of cb.members) {
        const cm = env.commonMembersByVar.get(m.upperName);
        if (cm) {
          env.commonMembersByVar.set(m.upperName, { ...cm, totalBytes: cb.offset });
        }
      }
      const totalIv = cb.offset !== null ? NumericalInterval.const(cb.offset) : new NumericalInterval(1, Infinity);
      const spec: FortranCommonBlockSpec = {
        blockName,
        unitName: unit.name,
        totalBytes: cb.offset,
        members: cb.members,
        byteSegment: new ArraySegmentState(totalIv),
        line: cb.line,
      };
      allCommonBlocks.push(spec);
      const list = commonSpecsByName.get(blockName) ?? [];
      list.push(spec);
      commonSpecsByName.set(blockName, list);
    }

    for (const arr of env.arrays.values()) {
      allArrays.push(arr);
    }

    // Resolve EQUIVALENCE groups via BFS over alias equations
    if (rawEquivalenceSets.length > 0) {
      interface EquivEdge {
        readonly to: string;
        readonly deltaBytes: number; // offset(to) = offset(from) + deltaBytes
        readonly line: number;
      }
      const adj = new Map<string, EquivEdge[]>();
      const addEdge = (from: string, to: string, delta: number, line: number) => {
        const list = adj.get(from) ?? [];
        list.push({ to, deltaBytes: delta, line });
        adj.set(from, list);
      };

      for (const eqSet of rawEquivalenceSets) {
        const anchor = eqSet.items[0]!;
        const anchorSize = getArrayTotalByteSize(anchor.upperName, env);
        const anchorSubOff = computeLinearElemOffset(anchor.subscripts, anchorSize.dims) * anchorSize.elemBytes;
        for (let k = 1; k < eqSet.items.length; k++) {
          const other = eqSet.items[k]!;
          const otherSize = getArrayTotalByteSize(other.upperName, env);
          const otherSubOff = computeLinearElemOffset(other.subscripts, otherSize.dims) * otherSize.elemBytes;
          // start(anchor) + anchorSubOff == start(other) + otherSubOff
          // => start(other) - start(anchor) = anchorSubOff - otherSubOff
          const delta = anchorSubOff - otherSubOff;
          addEdge(anchor.upperName, other.upperName, delta, eqSet.line);
          addEdge(other.upperName, anchor.upperName, -delta, eqSet.line);
        }
      }

      const visited = new Set<string>();
      let groupId = 1;
      for (const startVar of adj.keys()) {
        if (visited.has(startVar)) continue;
        const relOffsets = new Map<string, number>();
        const queue: string[] = [startVar];
        relOffsets.set(startVar, 0);
        visited.add(startVar);
        let groupLine = 1;
        let inconsistencyDetected = false;

        while (queue.length > 0) {
          const u = queue.shift()!;
          const uOff = relOffsets.get(u)!;
          for (const e of adj.get(u) ?? []) {
            groupLine = e.line;
            const expected = uOff + e.deltaBytes;
            if (!visited.has(e.to)) {
              visited.add(e.to);
              relOffsets.set(e.to, expected);
              queue.push(e.to);
            } else if (relOffsets.get(e.to) !== expected) {
              inconsistencyDetected = true;
            }
          }
        }

        if (inconsistencyDetected) {
          checks.push({
            instId: nextInstId++,
            category: "alias_violation",
            verdict: "definite_bug",
            description: `Inconsistent EQUIVALENCE storage equation in '${unit.name}' near line ${groupLine}.`,
            astNodeId: groupLine,
          });
          continue;
        }

        const minOff = Math.min(...relOffsets.values());
        const members = Array.from(relOffsets.keys());
        const byteRanges = members.map((v) => {
          const start = relOffsets.get(v)! - minOff;
          const sz = getArrayTotalByteSize(v, env);
          const end = start + (sz.byteSize ?? sz.elemBytes) - 1;
          return { varName: v, start, end, ...sz };
        });

        for (const r of byteRanges) {
          env.equivalenceGroups.set(r.varName, {
            groupId,
            byteOffset: r.start,
            byteEnd: r.end,
            vars: members,
          });
        }

        // Check COMMON interactions inside equivalence group
        const commonVars = byteRanges.filter((r) => env.commonMembersByVar.has(r.varName));
        if (commonVars.length > 1) {
          const desc = `EQUIVALENCE in '${unit.name}' illegally associates multiple COMMON variables (${commonVars.map((c) => c.varName).join(", ")}).`;
          checks.push({
            instId: nextInstId++,
            category: "alias_violation",
            verdict: "definite_bug",
            description: desc,
            astNodeId: groupLine,
          });
        }

        if (commonVars.length >= 1) {
          const cv = commonVars[0]!;
          const cMeta = env.commonMembersByVar.get(cv.varName)!;
          const commonShift = cMeta.offset - cv.start;
          for (const r of byteRanges) {
            const absStart = r.start + commonShift;
            const absEnd = r.end + commonShift;
            if (absStart < 0) {
              const desc = `EQUIVALENCE extends COMMON '/${cMeta.blockName}/' backwards before byte 0 via '${r.varName}' (offset ${absStart}).`;
              equivalenceOverlaps.push({
                unitName: unit.name,
                groupVars: members,
                varA: cv.varName,
                varB: r.varName,
                overlapStartByte: absStart,
                overlapEndByte: absEnd,
                typeMismatch: cv.baseType !== r.baseType || cv.elemBytes !== r.elemBytes,
                partialOffsetMismatch: true,
                extendsBeforeCommon: true,
                extendsPastCommon: false,
                line: groupLine,
                description: desc,
              });
              checks.push({
                instId: nextInstId++,
                category: "array_out_of_bounds",
                verdict: "definite_bug",
                description: desc,
                astNodeId: groupLine,
              });
            } else if (cMeta.totalBytes !== null && absEnd >= cMeta.totalBytes) {
              const desc = `EQUIVALENCE extends COMMON '/${cMeta.blockName}/' past declared size (${cMeta.totalBytes} bytes) via '${r.varName}' (end byte ${absEnd}).`;
              equivalenceOverlaps.push({
                unitName: unit.name,
                groupVars: members,
                varA: cv.varName,
                varB: r.varName,
                overlapStartByte: absStart,
                overlapEndByte: absEnd,
                typeMismatch: cv.baseType !== r.baseType || cv.elemBytes !== r.elemBytes,
                partialOffsetMismatch: true,
                extendsBeforeCommon: false,
                extendsPastCommon: true,
                line: groupLine,
                description: desc,
              });
              checks.push({
                instId: nextInstId++,
                category: "array_out_of_bounds",
                verdict: "definite_bug",
                description: desc,
                astNodeId: groupLine,
              });
            }
          }
        }

        // Check pairwise storage overlap within equivalence group
        for (let a = 0; a < byteRanges.length; a++) {
          for (let b = a + 1; b < byteRanges.length; b++) {
            const rA = byteRanges[a]!;
            const rB = byteRanges[b]!;
            const ovLo = Math.max(rA.start, rB.start);
            const ovHi = Math.min(rA.end, rB.end);
            if (ovLo <= ovHi) {
              const typeMismatch = rA.baseType !== rB.baseType || rA.elemBytes !== rB.elemBytes;
              const partialOffsetMismatch = rA.start !== rB.start || rA.end !== rB.end;
              const desc = typeMismatch
                ? `EQUIVALENCE storage overlap in '${unit.name}': '${rA.varName}' (${rA.baseType}*${rA.elemBytes}) aliases '${rB.varName}' (${rB.baseType}*${rB.elemBytes}) over bytes [${ovLo}, ${ovHi}].`
                : `EQUIVALENCE storage overlap in '${unit.name}': '${rA.varName}' [${rA.start}..${rA.end}] overlaps '${rB.varName}' [${rB.start}..${rB.end}] over bytes [${ovLo}, ${ovHi}].`;
              equivalenceOverlaps.push({
                unitName: unit.name,
                groupVars: members,
                varA: rA.varName,
                varB: rB.varName,
                overlapStartByte: ovLo,
                overlapEndByte: ovHi,
                typeMismatch,
                partialOffsetMismatch,
                extendsBeforeCommon: false,
                extendsPastCommon: false,
                line: groupLine,
                description: desc,
              });
              checks.push({
                instId: nextInstId++,
                category: "alias_violation",
                verdict: typeMismatch ? "definite_bug" : "potential_bug",
                description: desc,
                astNodeId: groupLine,
              });
            }
          }
        }
        groupId++;
      }
    }

    // Pass 2: Executable statement walk using TvpiState + CongruenceEnv + ArraySegmentState
    function walkUnitStatements(): void {
      interface SavedBranch {
        readonly intervals: Map<string, NumericalInterval>;
        readonly tvpi: TvpiState;
        readonly congruence: CongruenceEnv;
      }
      const stack: Array<
        | { kind: "do"; loopVar: string; saved: SavedBranch }
        | { kind: "if"; saved: SavedBranch; condText: string; inElse: boolean }
      > = [];

      const snapshotEnv = (): SavedBranch => ({
        intervals: new Map(env.intervals),
        tvpi: env.tvpi.clone(),
        congruence: env.congruence.clone(),
      });

      const restoreEnv = (snap: SavedBranch): void => {
        env.intervals.clear();
        for (const [k, v] of snap.intervals) env.intervals.set(k, v);
        env.tvpi = snap.tvpi.clone();
        env.congruence = snap.congruence.clone();
      };

      const checkSubscriptsInExpr = (
        arrName: string,
        subscripts: FortranSubscript[],
        lineNo: number,
        mode: "read" | "write",
      ): void => {
        const arrUpper = arrName.toUpperCase();
        const arrDecl = env.arrays.get(arrUpper);
        if (!arrDecl) return;

        if (arrDecl.segment.length.high === 0) {
          checks.push({
            instId: nextInstId++,
            category: "array_out_of_bounds",
            verdict: "definite_bug",
            description: `Access (${mode}) to unallocated ALLOCATABLE array '${arrName}' on line ${lineNo}.`,
            astNodeId: lineNo,
          });
          return;
        }

        const evalSingleSubscript = (subExpr: FortranExpr): { iv: NumericalInterval; cong: CongruenceValue } => {
          const rawIv = evalExprInterval(subExpr, env.constants, env.intervals);
          const cong = evalExprCongruence(subExpr, env.congruence, env.constants);
          const tightIv = cong.tightenInterval(rawIv.low, rawIv.high);
          return { iv: tightIv.isBottom() ? rawIv : tightIv, cong };
        };

        for (let d = 0; d < subscripts.length && d < arrDecl.dims.length; d++) {
          const sub = subscripts[d]!;
          const dimSpec = arrDecl.dims[d]!;
          const loConst = dimSpec.lowerConst;
          const hiConst = dimSpec.upperConst;

          if (sub.kind === "index") {
            const { iv } = evalSingleSubscript(sub.expr);
            const affineIdx = extractAffineVarForm(sub.expr, env.constants);
            const loSym = `__ARR_${arrUpper}_LO_${d}`;
            const hiSym = `__ARR_${arrUpper}_HI_${d}`;

            // 1. Try TVPI relational proof for symbolic arbitrary-lower/upper bounds
            let tvpiSafe = false;
            if (affineIdx && !("constVal" in affineIdx) && affineIdx.coeff === 1) {
              const lowerOk =
                loConst !== undefined
                  ? iv.low >= loConst
                  : tvpiProvesLeq(env.tvpi, loSym, 0, affineIdx.varName, affineIdx.offset);
              const upperOk =
                hiConst !== undefined
                  ? iv.high <= hiConst
                  : tvpiProvesLeq(env.tvpi, affineIdx.varName, affineIdx.offset, hiSym, 0);
              if (lowerOk && upperOk) {
                tvpiSafe = true;
              }
            }

            if (tvpiSafe) {
              checks.push({
                instId: nextInstId++,
                category: "array_out_of_bounds",
                verdict: "proven_safe",
                description: `TVPI proved '${arrName}' dim ${d + 1} (${dimSpec.lowerExpr}:${dimSpec.upperExpr}) index [${iv.low}, ${iv.high}] within symbolic bounds.`,
                astNodeId: lineNo,
              });
              continue;
            }

            // 2. Shift arbitrary lower bound into ArraySegmentState 1-based frame
            const baseLo = loConst ?? dimSpec.lowerBound.low;
            const baseHi = hiConst ?? dimSpec.upperBound.high;
            const shifted = new NumericalInterval(iv.low + (1 - baseLo), iv.high + (1 - baseLo));
            const res = arrDecl.segment.checkInBounds(shifted, d);
            if (res.inBounds === "out_of_bounds") {
              checks.push({
                instId: nextInstId++,
                category: "array_out_of_bounds",
                verdict: "definite_bug",
                description: `Array '${arrName}' dim ${d + 1} ${mode} index [${iv.low}, ${iv.high}] is out of bounds [${baseLo}, ${baseHi}].`,
                astNodeId: lineNo,
              });
            } else if (res.inBounds === "potential_out_of_bounds") {
              checks.push({
                instId: nextInstId++,
                category: "array_out_of_bounds",
                verdict: "potential_bug",
                description: `Array '${arrName}' dim ${d + 1} ${mode} index [${iv.low}, ${iv.high}] may exceed bounds [${baseLo}, ${baseHi}].`,
                astNodeId: lineNo,
              });
            } else {
              checks.push({
                instId: nextInstId++,
                category: "array_out_of_bounds",
                verdict: "proven_safe",
                description: `Array '${arrName}' dim ${d + 1} ${mode} index [${iv.low}, ${iv.high}] proven within [${baseLo}, ${baseHi}].`,
                astNodeId: lineNo,
              });
            }
          } else {
            // Strided slice: start:end:stride
            const startRes = sub.start
              ? evalSingleSubscript(sub.start)
              : {
                  iv: dimSpec.lowerBound,
                  cong: loConst !== undefined ? CongruenceValue.const(loConst) : CongruenceValue.TOP,
                };
            const endRes = sub.end
              ? evalSingleSubscript(sub.end)
              : {
                  iv: dimSpec.upperBound,
                  cong: hiConst !== undefined ? CongruenceValue.const(hiConst) : CongruenceValue.TOP,
                };
            const strideIv = sub.stride
              ? evalExprInterval(sub.stride, env.constants, env.intervals)
              : NumericalInterval.const(1);

            const strideVal = strideIv.isConstant() && Number.isInteger(strideIv.low) ? Math.trunc(strideIv.low) : null;
            if (strideVal === 0) {
              const desc = `Zero stride (0) in slice of '${arrName}' dim ${d + 1} on line ${lineNo}.`;
              sliceChecks.push({
                unitName: unit.name,
                arrayName: arrName,
                dimension: d + 1,
                start: startRes.iv,
                end: endRes.iv,
                stride: 0,
                congruence: "⊥",
                tightenedRange: [startRes.iv.low, endRes.iv.high],
                validRange: [dimSpec.lowerBound.low, dimSpec.upperBound.high],
                verdict: "definite_bug",
                line: lineNo,
                description: desc,
              });
              checks.push({
                instId: nextInstId++,
                category: "array_out_of_bounds",
                verdict: "definite_bug",
                description: desc,
                astNodeId: lineNo,
              });
              continue;
            }

            const absStride = strideVal !== null ? Math.abs(strideVal) : 1;
            const startConst =
              startRes.iv.isConstant() && Number.isInteger(startRes.iv.low) ? Math.trunc(startRes.iv.low) : null;
            const sliceCong =
              startConst !== null
                ? CongruenceValue.from(absStride, startConst)
                : absStride > 1 && startRes.cong.stride % BigInt(absStride) === 0n
                  ? CongruenceValue.from(absStride, startRes.cong.offset)
                  : CongruenceValue.TOP;

            const emptyTrip =
              strideVal !== null &&
              ((strideVal > 0 && endRes.iv.high < startRes.iv.low) ||
                (strideVal < 0 && endRes.iv.low > startRes.iv.high));

            if (emptyTrip) {
              const desc = `Empty strided slice of '${arrName}' dim ${d + 1} (0 trips) is safe on line ${lineNo}.`;
              sliceChecks.push({
                unitName: unit.name,
                arrayName: arrName,
                dimension: d + 1,
                start: startRes.iv,
                end: endRes.iv,
                stride: strideVal,
                congruence: sliceCong.toString(),
                tightenedRange: [1, 0],
                validRange: [dimSpec.lowerBound.low, dimSpec.upperBound.high],
                verdict: "proven_safe",
                line: lineNo,
                description: desc,
              });
              checks.push({
                instId: nextInstId++,
                category: "array_out_of_bounds",
                verdict: "proven_safe",
                description: desc,
                astNodeId: lineNo,
              });
              continue;
            }

            const rawSpanLo = strideVal !== null && strideVal < 0 ? endRes.iv.low : startRes.iv.low;
            const rawSpanHi = strideVal !== null && strideVal < 0 ? startRes.iv.high : endRes.iv.high;
            const tightened = sliceCong.tightenInterval(rawSpanLo, rawSpanHi);
            const effSlice = tightened.isBottom() ? new NumericalInterval(rawSpanLo, rawSpanHi) : tightened;

            // Check symbolic TVPI containment for slices like A(1:N:2) on A(0:N) or A(1:N)
            const hiSym = `__ARR_${arrUpper}_HI_${d}`;
            const loSym = `__ARR_${arrUpper}_LO_${d}`;
            const startAffine = sub.start ? extractAffineVarForm(sub.start, env.constants) : null;
            const endAffine = sub.end ? extractAffineVarForm(sub.end, env.constants) : null;

            let tvpiSliceSafe = false;
            if ((strideVal === null || strideVal > 0) && (!sub.start || startRes.iv.low >= dimSpec.lowerBound.low)) {
              const loOk =
                !sub.start ||
                (loConst !== undefined && effSlice.low >= loConst) ||
                (startAffine &&
                  !("constVal" in startAffine) &&
                  startAffine.coeff === 1 &&
                  tvpiProvesLeq(env.tvpi, loSym, 0, startAffine.varName, startAffine.offset));
              const hiOk =
                !sub.end ||
                (hiConst !== undefined && effSlice.high <= hiConst) ||
                (endAffine &&
                  !("constVal" in endAffine) &&
                  endAffine.coeff === 1 &&
                  tvpiProvesLeq(env.tvpi, endAffine.varName, endAffine.offset, hiSym, 0));
              if (loOk && hiOk) {
                tvpiSliceSafe = true;
              }
            }

            const baseLo = loConst ?? dimSpec.lowerBound.low;
            const baseHi = hiConst ?? dimSpec.upperBound.high;
            let verdict: "proven_safe" | "potential_bug" | "definite_bug";
            if (tvpiSliceSafe) {
              verdict = "proven_safe";
            } else {
              const shifted = new NumericalInterval(effSlice.low + (1 - baseLo), effSlice.high + (1 - baseLo));
              const res = arrDecl.segment.checkInBounds(shifted, d);
              if (res.inBounds === "out_of_bounds") {
                verdict = "definite_bug";
              } else if (res.inBounds === "safe") {
                verdict = "proven_safe";
              } else if (
                hiConst !== undefined &&
                effSlice.high > hiConst &&
                startRes.iv.isConstant() &&
                endRes.iv.isConstant()
              ) {
                // Concrete strided slice definitely hits effSlice.high > hiConst
                verdict = "definite_bug";
              } else if (
                loConst !== undefined &&
                effSlice.low < loConst &&
                startRes.iv.isConstant() &&
                endRes.iv.isConstant()
              ) {
                verdict = "definite_bug";
              } else {
                verdict = "potential_bug";
              }
            }

            const desc =
              verdict === "proven_safe"
                ? `Strided slice '${arrName}' dim ${d + 1} (${sliceCong.toString()}) tightened to [${effSlice.low}, ${effSlice.high}] within [${baseLo}, ${baseHi}].`
                : verdict === "definite_bug"
                  ? `Strided slice '${arrName}' dim ${d + 1} (${sliceCong.toString()}) reaches [${effSlice.low}, ${effSlice.high}] outside [${baseLo}, ${baseHi}].`
                  : `Strided slice '${arrName}' dim ${d + 1} (${sliceCong.toString()}) [${effSlice.low}, ${effSlice.high}] may exceed [${baseLo}, ${baseHi}].`;

            sliceChecks.push({
              unitName: unit.name,
              arrayName: arrName,
              dimension: d + 1,
              start: startRes.iv,
              end: endRes.iv,
              stride: strideVal,
              congruence: sliceCong.toString(),
              tightenedRange: [effSlice.low, effSlice.high],
              validRange: [baseLo, baseHi],
              verdict,
              line: lineNo,
              description: desc,
            });
            checks.push({
              instId: nextInstId++,
              category: "array_out_of_bounds",
              verdict,
              description: desc,
              astNodeId: lineNo,
            });
          }
        }
      };

      const visitExprSubscripts = (expr: FortranExpr, lineNo: number): void => {
        switch (expr.kind) {
          case "arrayAccess":
            checkSubscriptsInExpr(expr.name, expr.subscripts, lineNo, "read");
            for (const s of expr.subscripts) {
              if (s.kind === "index") visitExprSubscripts(s.expr, lineNo);
              else {
                if (s.start) visitExprSubscripts(s.start, lineNo);
                if (s.end) visitExprSubscripts(s.end, lineNo);
                if (s.stride) visitExprSubscripts(s.stride, lineNo);
              }
            }
            break;
          case "unary":
            visitExprSubscripts(expr.expr, lineNo);
            break;
          case "binary":
            visitExprSubscripts(expr.left, lineNo);
            visitExprSubscripts(expr.right, lineNo);
            break;
          case "math":
            for (const a of expr.args) visitExprSubscripts(a, lineNo);
            break;
          case "arrayConstructor":
            for (const el of expr.elements) visitExprSubscripts(el, lineNo);
            break;
          default:
            break;
        }
      };

      const checkCallSliceAndEquivAliasing = (callArgs: FortranExpr[], lineNo: number, calleeName: string): void => {
        interface ArgSliceInfo {
          readonly arrUpper: string;
          readonly equivGroupId?: number | undefined;
          readonly byteOffset?: number | undefined;
          readonly byteEnd?: number | undefined;
          readonly dimSlices: Array<{ range: NumericalInterval; cong: CongruenceValue }>;
        }
        const argInfos: ArgSliceInfo[] = [];

        for (const arg of callArgs) {
          if (arg.kind === "var") {
            const up = arg.name.toUpperCase();
            const eq = env.equivalenceGroups.get(up);
            argInfos.push({
              arrUpper: up,
              ...(eq ? { equivGroupId: eq.groupId, byteOffset: eq.byteOffset, byteEnd: eq.byteEnd } : {}),
              dimSlices: [],
            });
          } else if (arg.kind === "arrayAccess") {
            const up = arg.name.toUpperCase();
            const arrDecl = env.arrays.get(up);
            const dimSlices: Array<{ range: NumericalInterval; cong: CongruenceValue }> = [];
            if (arrDecl) {
              for (let d = 0; d < arg.subscripts.length && d < arrDecl.dims.length; d++) {
                const sub = arg.subscripts[d]!;
                const dimSpec = arrDecl.dims[d]!;
                if (sub.kind === "index") {
                  const iv = evalExprInterval(sub.expr, env.constants, env.intervals);
                  const cong = evalExprCongruence(sub.expr, env.congruence, env.constants);
                  dimSlices.push({ range: iv, cong });
                } else {
                  const sIv = sub.start
                    ? evalExprInterval(sub.start, env.constants, env.intervals)
                    : dimSpec.lowerBound;
                  const eIv = sub.end ? evalExprInterval(sub.end, env.constants, env.intervals) : dimSpec.upperBound;
                  const stIv = sub.stride
                    ? evalExprInterval(sub.stride, env.constants, env.intervals)
                    : NumericalInterval.const(1);
                  const st = stIv.isConstant() ? Math.abs(Math.trunc(stIv.low)) : 1;
                  const cong = sIv.isConstant() ? CongruenceValue.from(st, Math.trunc(sIv.low)) : CongruenceValue.TOP;
                  const tight = cong.tightenInterval(Math.min(sIv.low, eIv.low), Math.max(sIv.high, eIv.high));
                  dimSlices.push({ range: tight.isBottom() ? NumericalInterval.BOTTOM : tight, cong });
                }
              }
            }
            argInfos.push({ arrUpper: up, dimSlices });
          }
        }

        for (let i = 0; i < argInfos.length; i++) {
          for (let j = i + 1; j < argInfos.length; j++) {
            const a = argInfos[i]!;
            const b = argInfos[j]!;
            if (
              a.equivGroupId !== undefined &&
              a.equivGroupId === b.equivGroupId &&
              a.byteOffset !== undefined &&
              a.byteEnd !== undefined &&
              b.byteOffset !== undefined &&
              b.byteEnd !== undefined &&
              Math.max(a.byteOffset, b.byteOffset) <= Math.min(a.byteEnd, b.byteEnd)
            ) {
              checks.push({
                instId: nextInstId++,
                category: "alias_violation",
                verdict: "potential_bug",
                description: `EQUIVALENCE-aliased arguments '${a.arrUpper}' and '${b.arrUpper}' passed together to CALL ${calleeName} on line ${lineNo}.`,
                astNodeId: lineNo,
              });
              continue;
            }
            if (a.arrUpper === b.arrUpper && a.dimSlices.length > 0 && b.dimSlices.length > 0) {
              let allDimsOverlap = true;
              for (let d = 0; d < Math.min(a.dimSlices.length, b.dimSlices.length); d++) {
                const da = a.dimSlices[d]!;
                const db = b.dimSlices[d]!;
                const metCong = da.cong.meet(db.cong);
                const metRange = da.range.meet(db.range);
                if (metCong.isBottom() || metRange.isBottom()) {
                  allDimsOverlap = false;
                  break;
                }
                const tight = metCong.tightenInterval(metRange.low, metRange.high);
                if (tight.isBottom()) {
                  allDimsOverlap = false;
                  break;
                }
              }
              if (allDimsOverlap) {
                checks.push({
                  instId: nextInstId++,
                  category: "alias_violation",
                  verdict: "potential_bug",
                  description: `Overlapping array slices of '${a.arrUpper}' passed to CALL ${calleeName} on line ${lineNo}.`,
                  astNodeId: lineNo,
                });
              }
            }
          }
        }
      };

      for (const raw of unit.lines) {
        const t = raw.text.trim();
        if (!t) continue;
        const upper = t.toUpperCase();

        // Skip declarative lines already handled in Pass 1
        if (
          /^(?:SUBROUTINE|FUNCTION|PROGRAM|MODULE|IMPLICIT|USE|PARAMETER|DIMENSION|COMMON|EQUIVALENCE|SAVE|DATA)\b/i.test(
            upper,
          ) &&
          !/^[A-Za-z_][A-Za-z0-9_]*\s*(?:\([^)]*\))?\s*=(?!=)/.test(t)
        ) {
          continue;
        }
        if (
          /::/.test(t) &&
          /^(?:REAL|INTEGER|DOUBLE\s+PRECISION|DOUBLE\s+COMPLEX|LOGICAL|COMPLEX|CHARACTER)\b/i.test(upper)
        ) {
          continue;
        }

        // END DO
        if (/^END\s*DO\b/i.test(upper)) {
          const top = stack[stack.length - 1];
          if (top?.kind === "do") {
            stack.pop();
            restoreEnv(top.saved);
          }
          continue;
        }

        // ELSE / END IF
        if (/^ELSE\b/i.test(upper) && !/^ELSE\s*IF\b/i.test(upper)) {
          const top = stack[stack.length - 1];
          if (top?.kind === "if") {
            restoreEnv(top.saved);
            top.inElse = true;
          }
          continue;
        }
        if (/^END\s*IF\b/i.test(upper)) {
          const top = stack[stack.length - 1];
          if (top?.kind === "if") {
            stack.pop();
            restoreEnv(top.saved);
          }
          continue;
        }

        // DO loopVar = start, end [, step]
        const doM = /^DO\s+(?:\d+\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/i.exec(t);
        if (doM) {
          const loopVar = doM[1]!.toUpperCase();
          const bounds = splitTopLevelCommas(doM[2]!);
          const startExpr = parseExprText(bounds[0] ?? "1");
          const endExpr = parseExprText(bounds[1] ?? "1");
          const stepExpr = bounds[2] ? parseExprText(bounds[2]) : ({ kind: "number", value: 1 } as FortranExpr);

          const saved = snapshotEnv();
          stack.push({ kind: "do", loopVar, saved });

          const startIv = evalExprInterval(startExpr, env.constants, env.intervals);
          const endIv = evalExprInterval(endExpr, env.constants, env.intervals);
          const stepIv = evalExprInterval(stepExpr, env.constants, env.intervals);
          const stepVal = stepIv.isConstant() && Number.isInteger(stepIv.low) ? Math.trunc(stepIv.low) : 1;

          const lo = stepVal >= 0 ? startIv.low : endIv.low;
          const hi = stepVal >= 0 ? endIv.high : startIv.high;
          if (Number.isFinite(lo) && Number.isFinite(hi) && lo <= hi) {
            env.intervals.set(loopVar, new NumericalInterval(lo, hi));
          } else {
            env.intervals.set(loopVar, new NumericalInterval(lo, hi));
          }

          if (startIv.isConstant() && Number.isInteger(startIv.low) && stepVal !== 0) {
            env.congruence = congruenceDomain.assignCongruence(
              env.congruence,
              loopVar,
              Math.abs(stepVal),
              Math.trunc(startIv.low),
            );
          }

          // Add TVPI bounds for loopVar relative to startExpr and endExpr
          const startAff = extractAffineVarForm(startExpr, env.constants);
          if (startAff && !("constVal" in startAff) && startAff.coeff === 1 && stepVal > 0) {
            // loopVar >= startVar + offset  <=>  startVar - loopVar <= -offset
            env.tvpi.addInequality(startAff.varName, loopVar, 1, -1, -startAff.offset);
          } else if (startAff && "constVal" in startAff && stepVal > 0) {
            env.tvpi.addInequality(loopVar, "__ZERO", -1, 0, -startAff.constVal);
          }

          const endAff = extractAffineVarForm(endExpr, env.constants);
          if (endAff && !("constVal" in endAff) && endAff.coeff === 1 && stepVal > 0) {
            // loopVar <= endVar + offset  <=>  loopVar - endVar <= offset
            env.tvpi.addInequality(loopVar, endAff.varName, 1, -1, endAff.offset);
          } else if (endAff && "constVal" in endAff && stepVal > 0) {
            env.tvpi.addInequality(loopVar, "__ZERO", 1, 0, endAff.constVal);
          }
          continue;
        }

        // Block IF (cond) THEN
        const ifThenM = /^IF\s*\((.+)\)\s*THEN\b/i.exec(t);
        if (ifThenM) {
          const saved = snapshotEnv();
          const condText = ifThenM[1]!;
          stack.push({ kind: "if", saved, condText, inElse: false });
          try {
            const condExpr = parseExprText(condText);
            if (condExpr.kind === "binary") {
              const lAff = extractAffineVarForm(condExpr.left, env.constants);
              const rAff = extractAffineVarForm(condExpr.right, env.constants);
              if (
                lAff &&
                rAff &&
                !("constVal" in lAff) &&
                !("constVal" in rAff) &&
                lAff.coeff === 1 &&
                rAff.coeff === 1
              ) {
                if (condExpr.op === "<=") {
                  env.tvpi.addInequality(lAff.varName, rAff.varName, 1, -1, rAff.offset - lAff.offset);
                } else if (condExpr.op === "<") {
                  env.tvpi.addInequality(lAff.varName, rAff.varName, 1, -1, rAff.offset - lAff.offset - 1);
                } else if (condExpr.op === ">=") {
                  env.tvpi.addInequality(rAff.varName, lAff.varName, 1, -1, lAff.offset - rAff.offset);
                } else if (condExpr.op === ">") {
                  env.tvpi.addInequality(rAff.varName, lAff.varName, 1, -1, lAff.offset - rAff.offset - 1);
                }
              }
            }
          } catch {
            // ignore complex conditions
          }
          continue;
        }

        // Parse executable statement via parseFortranScript
        let parsedStmts: FortranStmt[] = [];
        try {
          parsedStmts = parseFortranScript(t);
        } catch {
          parsedStmts = [];
        }

        for (const s of parsedStmts) {
          if (s.kind === "allocate") {
            for (const item of s.items) {
              const up = item.name.toUpperCase();
              const existing = env.arrays.get(up);
              if (existing) {
                const newDims: FortranArrayDimSpec[] = item.dims.map((d) => {
                  const loIv = d.lower
                    ? evalExprInterval(d.lower, env.constants, env.intervals)
                    : NumericalInterval.const(1);
                  const hiIv = evalExprInterval(d.upper, env.constants, env.intervals);
                  const ext = hiIv.sub(loIv).add(NumericalInterval.const(1));
                  return {
                    lowerExpr: loIv.isConstant() ? String(loIv.low) : "1",
                    upperExpr: hiIv.isConstant() ? String(hiIv.high) : "N",
                    ...(loIv.isConstant() ? { lowerConst: Math.trunc(loIv.low) } : {}),
                    ...(hiIv.isConstant() ? { upperConst: Math.trunc(hiIv.high) } : {}),
                    lowerBound: loIv,
                    upperBound: hiIv,
                    extent: new NumericalInterval(Math.max(1, ext.low), Math.max(1, ext.high)),
                  };
                });
                const updated: FortranArrayDeclaration = {
                  ...existing,
                  dims: newDims,
                  segment: buildArraySegment(newDims, false),
                };
                env.arrays.set(up, updated);
              }
            }
          } else if (s.kind === "deallocate") {
            for (const name of s.names) {
              const up = name.toUpperCase();
              const existing = env.arrays.get(up);
              if (existing) {
                env.arrays.set(up, { ...existing, segment: buildArraySegment(existing.dims, true) });
              }
            }
          } else if (s.kind === "assign") {
            visitExprSubscripts(s.expr, raw.line);
            if (s.target.type === "array") {
              checkSubscriptsInExpr(s.target.name, s.target.subscripts, raw.line, "write");
              // Check slice-to-slice trip-count conformance when RHS is a slice
              if (s.expr.kind === "arrayAccess") {
                const lhsSlice = s.target.subscripts.find((sub) => sub.kind === "slice");
                const rhsSlice = s.expr.subscripts.find((sub) => sub.kind === "slice");
                if (lhsSlice && lhsSlice.kind === "slice" && rhsSlice && rhsSlice.kind === "slice") {
                  const tripCount = (sub: Extract<FortranSubscript, { kind: "slice" }>): number | null => {
                    if (!sub.start || !sub.end) return null;
                    const sIv = evalExprInterval(sub.start, env.constants, env.intervals);
                    const eIv = evalExprInterval(sub.end, env.constants, env.intervals);
                    const stIv = sub.stride
                      ? evalExprInterval(sub.stride, env.constants, env.intervals)
                      : NumericalInterval.const(1);
                    if (!sIv.isConstant() || !eIv.isConstant() || !stIv.isConstant() || stIv.low === 0) return null;
                    const st = Math.trunc(stIv.low);
                    const diff = Math.trunc(eIv.low) - Math.trunc(sIv.low);
                    if ((st > 0 && diff < 0) || (st < 0 && diff > 0)) return 0;
                    return Math.floor(diff / st) + 1;
                  };
                  const tcL = tripCount(lhsSlice);
                  const tcR = tripCount(rhsSlice);
                  if (tcL !== null && tcR !== null && tcL !== tcR) {
                    checks.push({
                      instId: nextInstId++,
                      category: "array_out_of_bounds",
                      verdict: "definite_bug",
                      description: `Array slice shape mismatch on line ${raw.line}: LHS '${s.target.name}' has ${tcL} element(s), RHS '${s.expr.name}' has ${tcR} element(s).`,
                      astNodeId: raw.line,
                    });
                  }
                }
              }
            } else if (s.target.type === "var") {
              const targetUpper = s.target.name.toUpperCase();
              const rhsIv = evalExprInterval(s.expr, env.constants, env.intervals);
              const rhsCong = evalExprCongruence(s.expr, env.congruence, env.constants);
              const tight = rhsCong.tightenInterval(rhsIv.low, rhsIv.high);
              env.intervals.set(targetUpper, tight.isBottom() ? rhsIv : tight);
              env.congruence = env.congruence.set(targetUpper, rhsCong);

              const aff = extractAffineVarForm(s.expr, env.constants);
              if (aff && !("constVal" in aff) && aff.varName !== targetUpper) {
                env.tvpi.addInequality(targetUpper, aff.varName, 1, -aff.coeff, aff.offset);
                env.tvpi.addInequality(targetUpper, aff.varName, -1, aff.coeff, -aff.offset);
              }
            }
          } else if (s.kind === "call") {
            for (const arg of s.args) visitExprSubscripts(arg, raw.line);
            checkCallSliceAndEquivAliasing(s.args, raw.line, s.subroutine);
          }
        }
      }
    }

    walkUnitStatements();
    totalTvpiConstraints += Array.from(env.tvpi.pairs.values()).reduce((sum, p) => sum + p.constraints.length, 0);
    totalCongruenceVars += Array.from(env.congruence.keys()).length;
  }

  // Pass 3: Cross-unit COMMON block layout and byte-overlap verification
  for (const [blockName, specs] of commonSpecsByName.entries()) {
    if (specs.length < 2) continue;
    const first = specs[0]!;
    for (let i = 1; i < specs.length; i++) {
      const cur = specs[i]!;
      if (first.totalBytes !== null && cur.totalBytes !== null && first.totalBytes !== cur.totalBytes) {
        const reason = `total size ${cur.totalBytes} bytes in '${cur.unitName}' differs from ${first.totalBytes} bytes in '${first.unitName}'`;
        commonOverlaps.push({
          blockName,
          unitA: first.unitName,
          unitB: cur.unitName,
          memberA: first.members.map((m) => m.name).join(","),
          memberB: cur.members.map((m) => m.name).join(","),
          overlapStartByte: 0,
          overlapEndByte: Math.max(first.totalBytes, cur.totalBytes) - 1,
          reason,
          line: cur.line,
        });
        checks.push({
          instId: nextInstId++,
          category: "alias_violation",
          verdict: "definite_bug",
          description: `COMMON '/${blockName}/' layout mismatch: ${reason}.`,
          astNodeId: cur.line,
        });
      }

      for (const mA of first.members) {
        const endA = mA.byteOffset + (mA.byteSize ?? mA.elemBytes) - 1;
        for (const mB of cur.members) {
          const endB = mB.byteOffset + (mB.byteSize ?? mB.elemBytes) - 1;
          const ovLo = Math.max(mA.byteOffset, mB.byteOffset);
          const ovHi = Math.min(endA, endB);
          if (ovLo <= ovHi && (mA.baseType !== mB.baseType || mA.elemBytes !== mB.elemBytes)) {
            const reason = `byte overlap [${ovLo}, ${ovHi}] aliases '${first.unitName}.${mA.name}' (${mA.baseType}*${mA.elemBytes}) with '${cur.unitName}.${mB.name}' (${mB.baseType}*${mB.elemBytes})`;
            commonOverlaps.push({
              blockName,
              unitA: first.unitName,
              unitB: cur.unitName,
              memberA: mA.name,
              memberB: mB.name,
              overlapStartByte: ovLo,
              overlapEndByte: ovHi,
              reason,
              line: cur.line,
            });
            checks.push({
              instId: nextInstId++,
              category: "alias_violation",
              verdict: "definite_bug",
              description: `COMMON '/${blockName}/' type/storage overlap: ${reason}.`,
              astNodeId: cur.line,
            });
          }
        }
      }
    }
  }

  const hasBug = checks.some((c) => c.verdict === "definite_bug" || c.verdict === "potential_bug");

  return {
    arrays: allArrays,
    commonBlocks: allCommonBlocks,
    commonOverlaps,
    equivalenceOverlaps,
    sliceChecks,
    tvpiConstraintsCount: totalTvpiConstraints,
    congruenceVarsCount: totalCongruenceVars,
    checks,
    isCertifiedSafe: !hasBug,
  };
}

// =============================================================================
// Affine Loop-Carried Dependence & Parallel Loop Race Verifier
// =============================================================================

export interface FortranLoopRaceDiagnostic {
  readonly code: "F_VERIFY_LOOP_RACE";
  readonly unitName: string;
  readonly arrayName: string;
  readonly loopKind: "do_concurrent" | "omp_parallel_do";
  readonly loopVar: string;
  readonly line: number;
  readonly writeLine: number;
  readonly otherLine: number;
  readonly accessKind: "RAW" | "WAR" | "WAW";
  readonly witness?: { readonly i: number; readonly j: number } | undefined;
  readonly multiDimWitness?: Readonly<Record<string, { readonly i: number; readonly j: number }>> | undefined;
  readonly message: string;
}

export interface FortranLoopParallelSafetyReport {
  readonly parallelLoopsAnalyzed: number;
  readonly provenRaceFreeLoops: number;
  readonly diagnostics: FortranLoopRaceDiagnostic[];
  readonly checks: RTECheckResult[];
  readonly isCertifiedSafe: boolean;
}

interface LoopIndexSpec {
  readonly loopVar: string;
  readonly startExprText: string;
  readonly endExprText: string;
  readonly stepExprText?: string | undefined;
}

interface ParallelLoopBlock {
  readonly unitName: string;
  readonly loopKind: "do_concurrent" | "omp_parallel_do";
  readonly loopVar: string;
  readonly indices: LoopIndexSpec[];
  readonly collapseCount: number;
  readonly privateVars: Set<string>;
  readonly reductionVars: Set<string>;
  readonly headerLine: number;
  readonly bodyLines: RawLine[];
}

interface ActiveLoopVarInfo {
  readonly loopVar: string;
  readonly bounds: NumericalInterval;
  readonly rawLow: number;
  readonly step: number;
  readonly isNormalized: boolean;
  readonly isParallel: boolean;
}

interface RecordedArrayAccess {
  readonly arrayUpper: string;
  readonly subscripts: FortranSubscript[];
  readonly mode: "read" | "write";
  readonly line: number;
  readonly activeLoops: ReadonlyMap<string, ActiveLoopVarInfo>;
}

function parseClauseVarLists(clauseText: string, privateVars: Set<string>, reductionVars: Set<string>): void {
  const privRe = /\b(?:PRIVATE|FIRSTPRIVATE|LASTPRIVATE|LOCAL|LOCAL_INIT)\s*\(([^)]*)\)/gi;
  let m: RegExpExecArray | null;
  while ((m = privRe.exec(clauseText)) !== null) {
    for (const part of splitTopLevelCommas(m[1] ?? "")) {
      const id = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(part.trim());
      if (id?.[1]) privateVars.add(id[1].toUpperCase());
    }
  }
  const redRe = /\b(?:REDUCTION|REDUCE)\s*\(([^)]*)\)/gi;
  while ((m = redRe.exec(clauseText)) !== null) {
    const inner = m[1] ?? "";
    const colonIdx = inner.indexOf(":");
    const varsPart = colonIdx !== -1 ? inner.slice(colonIdx + 1) : inner;
    for (const part of splitTopLevelCommas(varsPart)) {
      const id = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(part.trim());
      if (id?.[1]) reductionVars.add(id[1].toUpperCase());
    }
  }
}

function parseCollapseClause(clauseText: string): number {
  const m = /\bCOLLAPSE\s*\(\s*(\d+)\s*\)/i.exec(clauseText);
  if (m?.[1]) {
    const n = Number.parseInt(m[1], 10);
    if (Number.isFinite(n) && n >= 1) return n;
  }
  return 1;
}

function splitBalancedParen(text: string, openIdx: number): { inner: string; rest: string } | null {
  if (text[openIdx] !== "(") return null;
  let depth = 1;
  let i = openIdx + 1;
  while (i < text.length && depth > 0) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") depth--;
    i++;
  }
  if (depth !== 0) return null;
  return {
    inner: text.slice(openIdx + 1, i - 1),
    rest: text.slice(i).trim(),
  };
}

function parseDoConcurrentIndices(headerInner: string): LoopIndexSpec[] {
  let body = headerInner.trim();
  const dcolIdx = body.indexOf("::");
  if (dcolIdx !== -1) body = body.slice(dcolIdx + 2).trim();
  const indices: LoopIndexSpec[] = [];
  for (const spec of splitTopLevelCommas(body)) {
    const eqIdx = spec.indexOf("=");
    if (eqIdx === -1) continue;
    const loopVar = spec.slice(0, eqIdx).trim().toUpperCase();
    if (!/^[A-Z_][A-Z0-9_]*$/.test(loopVar)) continue;
    const rangeParts = splitTopLevelColons(spec.slice(eqIdx + 1));
    indices.push({
      loopVar,
      startExprText: rangeParts[0] || "1",
      endExprText: rangeParts[1] || "100",
      stepExprText: rangeParts[2],
    });
  }
  return indices;
}

function extractMultiDimAffineRaw(
  expr: FortranExpr,
  constants: Record<string, number>,
): { coeffs: Map<string, number>; offset: number } | null {
  switch (expr.kind) {
    case "number":
      return Number.isInteger(expr.value) ? { coeffs: new Map(), offset: Math.trunc(expr.value) } : null;
    case "var": {
      const up = expr.name.toUpperCase();
      if (constants[up] !== undefined) {
        return { coeffs: new Map(), offset: Math.trunc(constants[up]!) };
      }
      return { coeffs: new Map([[up, 1]]), offset: 0 };
    }
    case "unary": {
      const inner = extractMultiDimAffineRaw(expr.expr, constants);
      if (!inner) return null;
      if (expr.op !== "-") return inner;
      const negated = new Map<string, number>();
      for (const [k, v] of inner.coeffs) negated.set(k, -v);
      return { coeffs: negated, offset: -inner.offset };
    }
    case "binary": {
      const l = extractMultiDimAffineRaw(expr.left, constants);
      const r = extractMultiDimAffineRaw(expr.right, constants);
      if (!l || !r) return null;
      if (expr.op === "+" || expr.op === "-") {
        const sign = expr.op === "+" ? 1 : -1;
        const coeffs = new Map(l.coeffs);
        for (const [k, v] of r.coeffs) {
          const next = (coeffs.get(k) ?? 0) + sign * v;
          if (next === 0) coeffs.delete(k);
          else coeffs.set(k, next);
        }
        return { coeffs, offset: l.offset + sign * r.offset };
      }
      if (expr.op === "*") {
        if (l.coeffs.size === 0) {
          const coeffs = new Map<string, number>();
          for (const [k, v] of r.coeffs) coeffs.set(k, v * l.offset);
          return { coeffs, offset: r.offset * l.offset };
        }
        if (r.coeffs.size === 0) {
          const coeffs = new Map<string, number>();
          for (const [k, v] of l.coeffs) coeffs.set(k, v * r.offset);
          return { coeffs, offset: l.offset * r.offset };
        }
        return null;
      }
      return null;
    }
    default:
      return null;
  }
}

/**
 * Verifies single- and multi-dimensional `DO CONCURRENT` and nested `!$OMP PARALLEL DO` loops
 * for loop-carried array data races using `analyzeMultiDimAffineDependence` from `@modelscript/formal`
 * (separable GCD + Banerjee interval bounds + witness search).
 */
export function verifyFortranLoopParallelSafety(
  source: string,
  options: FortranArrayAliasingOptions = {},
): FortranLoopParallelSafetyReport {
  const rawLines = source.split(/\r?\n/);
  const constants: Record<string, number> = { ...(options.moduleConstants ?? {}) };
  const intervals = new Map<string, NumericalInterval>();
  if (options.inputBounds) {
    for (const [k, [lo, hi]] of Object.entries(options.inputBounds)) {
      intervals.set(k.toUpperCase(), new NumericalInterval(lo, hi));
    }
  }

  // Merge physical lines while keeping !$OMP directives intact
  const logicalLines: RawLine[] = [];
  let pending = "";
  let pendingLine = 1;
  let inCont = false;
  for (let i = 0; i < rawLines.length; i++) {
    const lineNo = i + 1;
    const raw = rawLines[i] ?? "";
    const trimmedStart = raw.trimStart();
    if (/^!\$OMP\b/i.test(trimmedStart)) {
      if (pending) {
        logicalLines.push({ text: pending, line: pendingLine });
        pending = "";
        inCont = false;
      }
      if (/^!\$OMP&/i.test(trimmedStart) && logicalLines.length > 0) {
        const prev = logicalLines.pop()!;
        const extra = trimmedStart.slice(6).trim();
        logicalLines.push({ text: `${prev.text} ${extra}`.trim(), line: prev.line });
      } else {
        const cleanOmp = trimmedStart.replace(/&\s*$/, "").trim();
        logicalLines.push({ text: cleanOmp, line: lineNo });
      }
      continue;
    }
    const stripped = stripInlineComment(raw).trimEnd();
    if (!stripped.trim()) {
      if (!inCont) continue;
    }
    const hasCont = stripped.endsWith("&");
    let seg = hasCont ? stripped.slice(0, -1).trimEnd() : stripped;
    if (inCont && seg.trimStart().startsWith("&")) seg = seg.trimStart().slice(1);
    if (!inCont) {
      pendingLine = lineNo;
      pending = seg.trim();
    } else {
      pending = `${pending} ${seg.trim()}`.trim();
    }
    if (hasCont) {
      inCont = true;
    } else {
      if (pending) logicalLines.push({ text: pending, line: pendingLine });
      pending = "";
      inCont = false;
    }
  }
  if (pending) logicalLines.push({ text: pending, line: pendingLine });

  // Collect constants and parallel loops per unit
  const loops: ParallelLoopBlock[] = [];
  let currentUnit = "main";
  let pendingOmpClauses: { privateVars: Set<string>; reductionVars: Set<string>; collapseCount: number } | null = null;

  for (let idx = 0; idx < logicalLines.length; idx++) {
    const entry = logicalLines[idx]!;
    const t = entry.text.trim();
    const upper = t.toUpperCase();

    const unitM =
      /^(?:(?:PURE|ELEMENTAL|RECURSIVE|REAL(?:\s*(?:\*\s*\d+|\([^)]*\)))?|INTEGER(?:\s*(?:\*\s*\d+|\([^)]*\)))?|DOUBLE\s+PRECISION|LOGICAL)\s+)*(?:SUBROUTINE|FUNCTION|PROGRAM|MODULE)\s+([A-Za-z_][A-Za-z0-9_]*)/i.exec(
        t,
      );
    if (unitM && !/^END\b/i.test(upper)) {
      currentUnit = unitM[1]!;
      pendingOmpClauses = null;
      continue;
    }
    if (/^END\s*(?:SUBROUTINE|FUNCTION|PROGRAM|MODULE)\b/i.test(upper)) {
      pendingOmpClauses = null;
      continue;
    }

    // Track PARAMETER constants
    if (/^PARAMETER\s*\(/i.test(upper)) {
      const m = /^PARAMETER\s*\((.+)\)$/i.exec(t);
      if (m?.[1]) {
        for (const p of splitTopLevelCommas(m[1])) {
          const eq = p.indexOf("=");
          if (eq !== -1) {
            const nm = p.slice(0, eq).trim().toUpperCase();
            const val = evalConstExprString(p.slice(eq + 1), constants);
            if (nm && val !== undefined) constants[nm] = val;
          }
        }
      }
      continue;
    }
    if (/::/.test(t) && /\bPARAMETER\b/i.test(t)) {
      const dcol = t.indexOf("::");
      for (const item of splitTopLevelCommas(t.slice(dcol + 2))) {
        const parsed = parseDeclaratorNameAndDims(item);
        if (parsed?.initText) {
          const val = evalConstExprString(parsed.initText, constants);
          if (val !== undefined) constants[parsed.name.toUpperCase()] = val;
        }
      }
      continue;
    }

    // !$OMP PARALLEL DO [...]
    if (/^!\$OMP\s+PARALLEL\s+DO\b/i.test(t)) {
      const priv = new Set<string>();
      const red = new Set<string>();
      parseClauseVarLists(t, priv, red);
      const collapseCount = parseCollapseClause(t);
      pendingOmpClauses = { privateVars: priv, reductionVars: red, collapseCount };
      continue;
    }
    if (/^!\$OMP\b/i.test(t)) {
      continue;
    }

    // DO CONCURRENT (...)
    const doConcM = /^DO\s+CONCURRENT\s*\(/i.exec(t);
    if (doConcM) {
      const openIdx = t.indexOf("(");
      const splitP = splitBalancedParen(t, openIdx);
      if (splitP) {
        const indices = parseDoConcurrentIndices(splitP.inner);
        if (indices.length > 0) {
          const privateVars = new Set<string>();
          const reductionVars = new Set<string>();
          parseClauseVarLists(splitP.rest, privateVars, reductionVars);

          const bodyLines: RawLine[] = [];
          let depth = 1;
          let j = idx + 1;
          while (j < logicalLines.length && depth > 0) {
            const innerEntry = logicalLines[j]!;
            const innerT = innerEntry.text.trim();
            if (/^DO\b/i.test(innerT)) depth++;
            else if (/^END\s*DO\b/i.test(innerT)) {
              depth--;
              if (depth === 0) break;
            }
            bodyLines.push(innerEntry);
            j++;
          }
          loops.push({
            unitName: currentUnit,
            loopKind: "do_concurrent",
            loopVar: indices[0]!.loopVar,
            indices,
            collapseCount: indices.length,
            privateVars,
            reductionVars,
            headerLine: entry.line,
            bodyLines,
          });
          idx = j;
          pendingOmpClauses = null;
          continue;
        }
      }
    }

    // !$OMP PARALLEL DO followed by DO var = start, end [, step]
    if (pendingOmpClauses) {
      const doM = /^DO\s+(?:\d+\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/i.exec(t);
      if (doM?.[1] && doM[2]) {
        const loopVar = doM[1].toUpperCase();
        const boundsParts = splitTopLevelCommas(doM[2]);
        const spec: LoopIndexSpec = {
          loopVar,
          startExprText: boundsParts[0] ?? "1",
          endExprText: boundsParts[1] ?? "100",
          stepExprText: boundsParts[2],
        };
        const bodyLines: RawLine[] = [];
        let depth = 1;
        let j = idx + 1;
        while (j < logicalLines.length && depth > 0) {
          const innerEntry = logicalLines[j]!;
          const innerT = innerEntry.text.trim();
          if (/^DO\b/i.test(innerT)) depth++;
          else if (/^END\s*DO\b/i.test(innerT)) {
            depth--;
            if (depth === 0) break;
          }
          bodyLines.push(innerEntry);
          j++;
        }
        loops.push({
          unitName: currentUnit,
          loopKind: "omp_parallel_do",
          loopVar,
          indices: [spec],
          collapseCount: pendingOmpClauses.collapseCount,
          privateVars: pendingOmpClauses.privateVars,
          reductionVars: pendingOmpClauses.reductionVars,
          headerLine: entry.line,
          bodyLines,
        });
        idx = j;
      }
      pendingOmpClauses = null;
    }
  }

  const buildLoopVarInfo = (spec: LoopIndexSpec, isParallel: boolean): ActiveLoopVarInfo => {
    const startIv = evalExprInterval(parseExprText(spec.startExprText), constants, intervals);
    const endIv = evalExprInterval(parseExprText(spec.endExprText), constants, intervals);
    const stepConst = spec.stepExprText ? evalConstExprString(spec.stepExprText, constants) : 1;
    const step = stepConst !== undefined && stepConst !== 0 ? stepConst : 1;

    const rawLow = Number.isFinite(startIv.low) ? Math.trunc(startIv.low) : 1;
    const rawHigh = Number.isFinite(endIv.high) ? Math.trunc(endIv.high) : 100;
    const isNormalized = step !== 1;
    const bounds = isNormalized
      ? step > 0
        ? new NumericalInterval(0, Math.floor((rawHigh - rawLow) / step))
        : new NumericalInterval(0, Math.floor((rawLow - rawHigh) / -step))
      : new NumericalInterval(rawLow, rawHigh);
    return {
      loopVar: spec.loopVar,
      bounds,
      rawLow,
      step,
      isNormalized,
      isParallel,
    };
  };

  const diagnostics: FortranLoopRaceDiagnostic[] = [];
  const checks: RTECheckResult[] = [];
  let nextInstId = options.startInstId ?? 35000;
  let provenRaceFreeLoops = 0;

  const collectReads = (
    expr: FortranExpr,
    line: number,
    activeLoops: ReadonlyMap<string, ActiveLoopVarInfo>,
    out: RecordedArrayAccess[],
  ): void => {
    switch (expr.kind) {
      case "arrayAccess": {
        const up = expr.name.toUpperCase();
        out.push({ arrayUpper: up, subscripts: expr.subscripts, mode: "read", line, activeLoops });
        for (const s of expr.subscripts) {
          if (s.kind === "index") collectReads(s.expr, line, activeLoops, out);
          else {
            if (s.start) collectReads(s.start, line, activeLoops, out);
            if (s.end) collectReads(s.end, line, activeLoops, out);
            if (s.stride) collectReads(s.stride, line, activeLoops, out);
          }
        }
        return;
      }
      case "unary":
        collectReads(expr.expr, line, activeLoops, out);
        return;
      case "binary":
        collectReads(expr.left, line, activeLoops, out);
        collectReads(expr.right, line, activeLoops, out);
        return;
      case "math":
        for (const a of expr.args) collectReads(a, line, activeLoops, out);
        return;
      case "arrayConstructor":
        for (const el of expr.elements) collectReads(el, line, activeLoops, out);
        return;
      default:
        return;
    }
  };

  const collectStmtAccesses = (
    stmts: readonly FortranStmt[],
    line: number,
    activeLoops: ReadonlyMap<string, ActiveLoopVarInfo>,
    out: RecordedArrayAccess[],
  ): void => {
    for (const st of stmts) {
      if (st.kind === "assign") {
        collectReads(st.expr, line, activeLoops, out);
        if (st.target.type === "array") {
          for (const sub of st.target.subscripts) {
            if (sub.kind === "index") collectReads(sub.expr, line, activeLoops, out);
          }
          out.push({
            arrayUpper: st.target.name.toUpperCase(),
            subscripts: st.target.subscripts,
            mode: "write",
            line,
            activeLoops,
          });
        }
      } else if (st.kind === "call") {
        for (const a of st.args) collectReads(a, line, activeLoops, out);
      } else if (st.kind === "if") {
        collectReads(st.condition, line, activeLoops, out);
        collectStmtAccesses(st.thenBody, line, activeLoops, out);
        if (st.elseBody) collectStmtAccesses(st.elseBody, line, activeLoops, out);
      }
    }
  };

  for (const loop of loops) {
    const loopStack: ActiveLoopVarInfo[] = loop.indices.map((spec) => buildLoopVarInfo(spec, true));
    const snapshotActiveLoops = (): Map<string, ActiveLoopVarInfo> => {
      const m = new Map<string, ActiveLoopVarInfo>();
      for (const info of loopStack) {
        m.set(info.loopVar, info);
      }
      return m;
    };

    const accesses: RecordedArrayAccess[] = [];
    const nestedKindStack: ("do" | "do_concurrent")[] = [];

    for (const bodyEntry of loop.bodyLines) {
      const bt = bodyEntry.text.trim();
      if (!bt || /^!\$OMP\b/i.test(bt)) continue;

      const innerDoConcM = /^DO\s+CONCURRENT\s*\(/i.exec(bt);
      if (innerDoConcM) {
        const openIdx = bt.indexOf("(");
        const splitP = splitBalancedParen(bt, openIdx);
        const innerIndices = splitP ? parseDoConcurrentIndices(splitP.inner) : [];
        for (const sp of innerIndices) {
          loopStack.push(buildLoopVarInfo(sp, true));
        }
        nestedKindStack.push("do_concurrent");
        continue;
      }

      const innerDoM = /^DO\s+(?:\d+\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/i.exec(bt);
      if (innerDoM?.[1] && innerDoM[2]) {
        const innerVar = innerDoM[1].toUpperCase();
        const parts = splitTopLevelCommas(innerDoM[2]);
        const isParallelInner = loop.loopKind === "omp_parallel_do" && loopStack.length < loop.collapseCount;
        loopStack.push(
          buildLoopVarInfo(
            {
              loopVar: innerVar,
              startExprText: parts[0] ?? "1",
              endExprText: parts[1] ?? "100",
              stepExprText: parts[2],
            },
            isParallelInner,
          ),
        );
        nestedKindStack.push("do");
        continue;
      }

      if (/^END\s*DO\b/i.test(bt)) {
        const poppedKind = nestedKindStack.pop();
        if (poppedKind && loopStack.length > loop.indices.length) {
          loopStack.pop();
        }
        continue;
      }

      let parsed: FortranStmt[] = [];
      try {
        parsed = parseFortranScript(bt);
      } catch {
        parsed = [];
      }
      if (parsed.length > 0) {
        collectStmtAccesses(parsed, bodyEntry.line, snapshotActiveLoops(), accesses);
      }
    }

    const toMultiDimAffineSubscript = (
      subscripts: readonly FortranSubscript[],
      activeLoops: ReadonlyMap<string, ActiveLoopVarInfo>,
    ): MultiDimAffineSubscript | null => {
      const dims: MultiDimAffineExpr[] = [];
      for (const sub of subscripts) {
        if (sub.kind !== "index") return null;
        const raw = extractMultiDimAffineRaw(sub.expr, constants);
        if (!raw) return null;
        const terms: MultiDimAffineTerm[] = [];
        let offset = raw.offset;
        for (const [varUpper, coeff] of raw.coeffs) {
          const info = activeLoops.get(varUpper);
          if (!info) return null;
          if (info.isNormalized) {
            terms.push({ coeff: coeff * info.step, loopVar: varUpper });
            offset += coeff * info.rawLow;
          } else {
            terms.push({ coeff, loopVar: varUpper });
          }
        }
        dims.push({ terms, offset });
      }
      return dims;
    };

    let loopHasRace = false;
    const seenPairs = new Set<string>();

    for (let wIdx = 0; wIdx < accesses.length; wIdx++) {
      const w = accesses[wIdx]!;
      if (w.mode !== "write") continue;
      if (loop.privateVars.has(w.arrayUpper) || loop.reductionVars.has(w.arrayUpper)) continue;

      const wSub = toMultiDimAffineSubscript(w.subscripts, w.activeLoops);
      if (!wSub || wSub.length === 0) continue;

      for (let oIdx = 0; oIdx < accesses.length; oIdx++) {
        const o = accesses[oIdx]!;
        if (o.arrayUpper !== w.arrayUpper) continue;
        if (o.mode === "write" && oIdx < wIdx) continue;
        if (w.subscripts.length !== o.subscripts.length || w.subscripts.length === 0) continue;

        const pairKey = `${w.arrayUpper}:${w.line}:${o.line}:${wIdx === oIdx ? "self" : o.mode}`;
        if (seenPairs.has(pairKey)) continue;

        const oSub = toMultiDimAffineSubscript(o.subscripts, o.activeLoops);
        if (!oSub || oSub.length !== wSub.length) continue;

        const boundsByVar = new Map<string, NumericalInterval>();
        const combinedLoops = new Map<string, ActiveLoopVarInfo>();
        for (const [k, info] of w.activeLoops) {
          boundsByVar.set(k.toLowerCase(), info.bounds);
          combinedLoops.set(k, info);
        }
        for (const [k, info] of o.activeLoops) {
          if (!boundsByVar.has(k.toLowerCase())) {
            boundsByVar.set(k.toLowerCase(), info.bounds);
            combinedLoops.set(k, info);
          }
        }

        const dep = analyzeMultiDimAffineDependence(wSub, oSub, boundsByVar);
        if (!dep.dependent) continue;

        const mappedMultiWitness: Record<string, { readonly i: number; readonly j: number }> = {};
        if (dep.witness) {
          for (const [varLower, wPair] of Object.entries(dep.witness)) {
            const info = combinedLoops.get(varLower.toUpperCase());
            if (info && info.isNormalized) {
              mappedMultiWitness[varLower] = {
                i: info.rawLow + wPair.i * info.step,
                j: info.rawLow + wPair.j * info.step,
              };
            } else {
              mappedMultiWitness[varLower] = wPair;
            }
          }
        }

        // For nested loops where only outer loop(s) are parallel (e.g. !$OMP PARALLEL DO without COLLAPSE),
        // if every parallel loop variable is forced identical (i === j), distinct threads cannot collide.
        const parallelInfos = Array.from(combinedLoops.values()).filter((info) => info.isParallel);
        if (parallelInfos.length > 0) {
          const allParallelForcedSame = parallelInfos.every((info) => {
            const wv = mappedMultiWitness[info.loopVar.toLowerCase()];
            return wv !== undefined && wv.i === wv.j;
          });
          if (allParallelForcedSame) continue;
        }

        // Choose primary witness preferring a parallel loop variable with i !== j
        let primaryWitness: { readonly i: number; readonly j: number } | undefined;
        let primaryLoopVar = loop.loopVar;
        for (const info of parallelInfos) {
          const wv = mappedMultiWitness[info.loopVar.toLowerCase()];
          if (wv && wv.i !== wv.j) {
            primaryWitness = wv;
            primaryLoopVar = info.loopVar;
            break;
          }
        }
        if (!primaryWitness) {
          for (const [varLower, wv] of Object.entries(mappedMultiWitness)) {
            if (wv.i !== wv.j) {
              primaryWitness = wv;
              primaryLoopVar = varLower.toUpperCase();
              break;
            }
          }
        }
        if (!primaryWitness && Object.keys(mappedMultiWitness).length > 0) {
          const firstEntry = Object.entries(mappedMultiWitness)[0]!;
          primaryWitness = firstEntry[1];
          primaryLoopVar = firstEntry[0].toUpperCase();
        }

        seenPairs.add(pairKey);
        loopHasRace = true;
        const accessKind: "RAW" | "WAR" | "WAW" = o.mode === "write" ? "WAW" : w.line <= o.line ? "RAW" : "WAR";
        const witnessStr = primaryWitness ? ` at iterations (i=${primaryWitness.i}, j=${primaryWitness.j})` : "";
        const loopHeaderVars = loop.indices.map((ind) => ind.loopVar).join(", ");
        const msg = `Loop-carried ${accessKind} data race on '${w.arrayUpper}' in ${loop.loopKind === "do_concurrent" ? "DO CONCURRENT" : "!$OMP PARALLEL DO"} (${loopHeaderVars})${witnessStr} between lines ${w.line} and ${o.line}.`;

        diagnostics.push({
          code: "F_VERIFY_LOOP_RACE",
          unitName: loop.unitName,
          arrayName: w.arrayUpper,
          loopKind: loop.loopKind,
          loopVar: primaryLoopVar,
          line: w.line,
          writeLine: w.line,
          otherLine: o.line,
          accessKind,
          ...(primaryWitness ? { witness: primaryWitness } : {}),
          ...(Object.keys(mappedMultiWitness).length > 0 ? { multiDimWitness: mappedMultiWitness } : {}),
          message: msg,
        });
        checks.push({
          instId: nextInstId++,
          category: "alias_violation",
          verdict: "definite_bug",
          description: `[F_VERIFY_LOOP_RACE] ${msg}`,
          astNodeId: w.line,
          ...(primaryWitness ? { witnessValues: { i: String(primaryWitness.i), j: String(primaryWitness.j) } } : {}),
        });
      }
    }

    if (!loopHasRace) {
      provenRaceFreeLoops++;
      checks.push({
        instId: nextInstId++,
        category: "alias_violation",
        verdict: "proven_safe",
        description: `Parallel loop (${loop.loopKind === "do_concurrent" ? "DO CONCURRENT" : "!$OMP PARALLEL DO"} ${loop.indices.map((ind) => ind.loopVar).join(", ")}) on line ${loop.headerLine} proven race-free.`,
        astNodeId: loop.headerLine,
      });
    }
  }

  return {
    parallelLoopsAnalyzed: loops.length,
    provenRaceFreeLoops,
    diagnostics,
    checks,
    isCertifiedSafe: diagnostics.length === 0,
  };
}

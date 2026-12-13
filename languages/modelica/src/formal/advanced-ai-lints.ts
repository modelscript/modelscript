// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @module formal/advanced-ai-lints
 *
 * Advanced Abstract Interpretation & Structural/Numerical Formal Lints (`M7810`–`M7817`)
 * backed by `@modelscript/formal` engines:
 *
 *   - `M7810` (`FORMAL_FLOAT_PRECISION_HAZARD`): `FloatErrorDomain` (Fluctuat-style affine rounding error & cancellation)
 *   - `M7811` (`FORMAL_FLOAT_SPECIAL_VALUE`): `FloatErrorDomain` (`canBeNaN`, `canBeInf`, `canBeSubnormal`)
 *   - `M7812` (`FORMAL_PARAMETER_UNIDENTIFIABLE`): `analyzeIdentifiability` (trajectory sensitivity SVD & FIM collinearity)
 *   - `M7813` (`FORMAL_EXTERNAL_OBJECT_TYPESTATE`): `TypestateDomain` (`ExternalObject` lifecycle protocol over CFG)
 *   - `M7814` (`FORMAL_EXTERNAL_TAINT_OVERFLOW`): `TaintDomain` + `verifyBindCBoundary` / `verifyFfiBoundaryContract`
 *   - `M7815` (`FORMAL_ARRAY_SEGMENT_GAP`): `ArraySegmentState` (symbolic/concrete array slice gaps & overlaps)
 *   - `M7816` (`FORMAL_LOOP_STRIDE_CONGRUENCE`): `CongruenceDomain` (`aℤ + b` stride alignment & unreachable guards)
 *   - `M7817` (`FORMAL_TVPI_INVARIANT_VIOLATION`): `TvpiDomain` (two-variable-per-inequality closure & invariant checking)
 */

import type { Range } from "@modelscript/dsl/utils";
import {
  analyzeIdentifiability,
  ArraySegmentState,
  type BindCParamSpec,
  type BindCRoutineSpec,
  CongruenceDomain,
  CongruenceEnv,
  CongruenceValue,
  type CParamSpec,
  type CPrototypeSpec,
  type FfiCallArgInfo,
  FloatErrorDomain,
  FloatErrorEnv,
  FloatErrorValue,
  type FloatPrecision,
  FunctionSummaryRegistry,
  type IdentifiabilityInput,
  TaintDomain,
  TaintEnv,
  TaintValue,
  TvpiDomain,
  TvpiPlanarPolygon,
  TvpiState,
  TypestateDomain,
  type TypestateProtocol,
  TypestateState,
  verifyBindCBoundary,
  verifyFfiBoundaryContract,
} from "@modelscript/formal";
import {
  BinOp,
  Causality,
  DAEBuilder,
  ExprKind,
  NumericalInterval,
  UnifiedWorkspace,
  Variability,
  VarType,
} from "@modelscript/runtime";
import { computeLineStarts, maskModelicaCommentsAndStrings, offsetToPosition } from "../diagram/scanner.js";
import { type ErrorCodeDef, makeDiagnostic, type ModelicaDiagnostic, ModelicaErrorCode } from "../errors.js";
import {
  type CfgCstNodeLike,
  findCstNodesByType,
  ModelicaCFGLowerer,
  type ModelicaStatement,
} from "./modelica-cfg-lowerer.js";

// =============================================================================
// Shared Offset / Range / Diagnostics Utilities
// =============================================================================

function offsetToRange(lineStarts: number[], startOffset: number, endOffset: number): Range {
  const s = Math.max(0, startOffset);
  const e = Math.max(s, endOffset);
  const sp = offsetToPosition(lineStarts, s);
  const ep = offsetToPosition(lineStarts, e);
  return {
    startIndex: s,
    endIndex: e,
    startPosition: { row: sp.line, column: sp.character },
    endPosition: { row: ep.line, column: ep.character },
  };
}

function emitDiag(def: ErrorCodeDef, range: Range | null, args: readonly string[]): ModelicaDiagnostic {
  return makeDiagnostic(def, range ?? undefined, ...args);
}

function isWordCharCode(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95;
}

function findWordOffset(masked: string, word: string, from: number, endLimit: number): number {
  let pos = from;
  while (pos <= endLimit - word.length) {
    const idx = masked.indexOf(word, pos);
    if (idx < 0 || idx + word.length > endLimit) return -1;
    const prevOk = idx === 0 || !isWordCharCode(masked.charCodeAt(idx - 1));
    const afterIdx = idx + word.length;
    const nextOk = afterIdx >= masked.length || !isWordCharCode(masked.charCodeAt(afterIdx));
    if (prevOk && nextOk) return idx;
    pos = idx + 1;
  }
  return -1;
}

function tryParseModelicaCst(source: string): CfgCstNodeLike | null {
  const parser = UnifiedWorkspace.getGlobalParser(".mo") as
    { parse?: (src: string) => { rootNode?: CfgCstNodeLike } | null | undefined } | undefined;
  if (!parser || typeof parser.parse !== "function") return null;
  try {
    return parser.parse(source)?.rootNode ?? null;
  } catch {
    return null;
  }
}

// =============================================================================
// Lightweight Recursive-Descent Modelica Expression Parser
// =============================================================================

type ExprAst =
  | { kind: "num"; value: number; raw: string }
  | { kind: "bool"; value: boolean }
  | { kind: "var"; name: string }
  | { kind: "unary"; op: "+" | "-" | "not"; arg: ExprAst }
  | { kind: "binary"; op: string; left: ExprAst; right: ExprAst }
  | { kind: "call"; fn: string; args: ExprAst[] }
  | { kind: "subscript"; base: string; indices: ExprAst[] }
  | { kind: "range"; start: ExprAst; step?: ExprAst | undefined; end: ExprAst }
  | { kind: "ifElse"; cond: ExprAst; thenExpr: ExprAst; elseExpr: ExprAst };

interface ExprToken {
  type: "num" | "ident" | "op" | "punct";
  value: string;
}

function tokenizeExpr(input: string): ExprToken[] {
  const tokens: ExprToken[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i++;
      continue;
    }
    // String or comment skip
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < input.length) {
        if (input[i] === "\\" && i + 1 < input.length) {
          i += 2;
          continue;
        }
        if (input[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    // Number literal
    if (
      (ch >= "0" && ch <= "9") ||
      (ch === "." && i + 1 < input.length && input[i + 1]! >= "0" && input[i + 1]! <= "9")
    ) {
      const start = i;
      while (i < input.length && input[i]! >= "0" && input[i]! <= "9") i++;
      if (i < input.length && input[i] === ".") {
        i++;
        while (i < input.length && input[i]! >= "0" && input[i]! <= "9") i++;
      }
      if (i < input.length && (input[i] === "e" || input[i] === "E")) {
        let j = i + 1;
        if (j < input.length && (input[j] === "+" || input[j] === "-")) j++;
        if (j < input.length && input[j]! >= "0" && input[j]! <= "9") {
          i = j;
          while (i < input.length && input[i]! >= "0" && input[i]! <= "9") i++;
        }
      }
      tokens.push({ type: "num", value: input.slice(start, i) });
      continue;
    }
    // Identifier (including dotted names like `a.b` or `Modelica.Math.sin`)
    if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_") {
      const start = i;
      while (i < input.length && isWordCharCode(input.charCodeAt(i))) i++;
      while (
        i + 1 < input.length &&
        input[i] === "." &&
        ((input[i + 1]! >= "a" && input[i + 1]! <= "z") ||
          (input[i + 1]! >= "A" && input[i + 1]! <= "Z") ||
          input[i + 1] === "_")
      ) {
        i++;
        while (i < input.length && isWordCharCode(input.charCodeAt(i))) i++;
      }
      const word = input.slice(start, i);
      if (word === "and" || word === "or" || word === "not") {
        tokens.push({ type: "op", value: word });
      } else {
        tokens.push({ type: "ident", value: word });
      }
      continue;
    }
    // Multi-char operators
    const two = input.slice(i, i + 2);
    if (
      two === "<=" ||
      two === ">=" ||
      two === "==" ||
      two === "<>" ||
      two === ":=" ||
      two === ".+" ||
      two === ".-" ||
      two === ".*" ||
      two === "./" ||
      two === ".^"
    ) {
      tokens.push({ type: "op", value: two });
      i += 2;
      continue;
    }
    if (
      ch === "+" ||
      ch === "-" ||
      ch === "*" ||
      ch === "/" ||
      ch === "^" ||
      ch === "<" ||
      ch === ">" ||
      ch === "=" ||
      ch === ":"
    ) {
      tokens.push({ type: "op", value: ch });
      i++;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === "[" || ch === "]" || ch === "{" || ch === "}" || ch === ",") {
      tokens.push({ type: "punct", value: ch });
      i++;
      continue;
    }
    i++;
  }
  return tokens;
}

function parseExpressionAst(text: string): ExprAst | null {
  const tokens = tokenizeExpr(text);
  if (tokens.length === 0) return null;
  let pos = 0;

  const peek = (): ExprToken | undefined => tokens[pos];
  const consume = (): ExprToken | undefined => tokens[pos++];

  const parseIfExpr = (): ExprAst | null => {
    const t = peek();
    if (t?.type === "ident" && t.value === "if") {
      consume();
      const cond = parseOr();
      if (!cond) return null;
      const thenKw = peek();
      if (thenKw?.type === "ident" && thenKw.value === "then") consume();
      const thenExpr = parseIfExpr();
      if (!thenExpr) return null;
      const elseKw = peek();
      if (elseKw?.type === "ident" && elseKw.value === "else") {
        consume();
        const elseExpr = parseIfExpr();
        if (!elseExpr) return null;
        return { kind: "ifElse", cond, thenExpr, elseExpr };
      }
      return thenExpr;
    }
    return parseRange();
  };

  const parseRange = (): ExprAst | null => {
    const first = parseOr();
    if (!first) return null;
    if (peek()?.type === "op" && peek()!.value === ":") {
      consume();
      const second = parseOr();
      if (!second) return null;
      if (peek()?.type === "op" && peek()!.value === ":") {
        consume();
        const third = parseOr();
        if (!third) return null;
        return { kind: "range", start: first, step: second, end: third };
      }
      return { kind: "range", start: first, end: second };
    }
    return first;
  };

  const parseOr = (): ExprAst | null => {
    let left = parseAnd();
    if (!left) return null;
    while (peek()?.type === "op" && peek()!.value === "or") {
      consume();
      const right = parseAnd();
      if (!right) return null;
      left = { kind: "binary", op: "or", left, right };
    }
    return left;
  };

  const parseAnd = (): ExprAst | null => {
    let left = parseRel();
    if (!left) return null;
    while (peek()?.type === "op" && peek()!.value === "and") {
      consume();
      const right = parseRel();
      if (!right) return null;
      left = { kind: "binary", op: "and", left, right };
    }
    return left;
  };

  const parseRel = (): ExprAst | null => {
    let left = parseAdd();
    if (!left) return null;
    while (
      peek()?.type === "op" &&
      (peek()!.value === "<" ||
        peek()!.value === "<=" ||
        peek()!.value === ">" ||
        peek()!.value === ">=" ||
        peek()!.value === "==" ||
        peek()!.value === "<>")
    ) {
      const op = consume()!.value;
      const right = parseAdd();
      if (!right) return null;
      left = { kind: "binary", op, left, right };
    }
    return left;
  };

  const parseAdd = (): ExprAst | null => {
    let left = parseMul();
    if (!left) return null;
    while (
      peek()?.type === "op" &&
      (peek()!.value === "+" || peek()!.value === "-" || peek()!.value === ".+" || peek()!.value === ".-")
    ) {
      const op = consume()!.value.replace(".", "");
      const right = parseMul();
      if (!right) return null;
      left = { kind: "binary", op, left, right };
    }
    return left;
  };

  const parseMul = (): ExprAst | null => {
    let left = parseUnary();
    if (!left) return null;
    while (
      peek()?.type === "op" &&
      (peek()!.value === "*" || peek()!.value === "/" || peek()!.value === ".*" || peek()!.value === "./")
    ) {
      const op = consume()!.value.replace(".", "");
      const right = parseUnary();
      if (!right) return null;
      left = { kind: "binary", op, left, right };
    }
    return left;
  };

  const parseUnary = (): ExprAst | null => {
    const t = peek();
    if (t?.type === "op" && (t.value === "-" || t.value === "+" || t.value === "not")) {
      consume();
      const arg = parseUnary();
      if (!arg) return null;
      if (t.value === "+") return arg;
      return { kind: "unary", op: t.value, arg };
    }
    return parsePow();
  };

  const parsePow = (): ExprAst | null => {
    const base = parsePrimary();
    if (!base) return null;
    if (peek()?.type === "op" && (peek()!.value === "^" || peek()!.value === ".^")) {
      consume();
      const exp = parseUnary();
      if (!exp) return null;
      return { kind: "binary", op: "^", left: base, right: exp };
    }
    return base;
  };

  const parsePrimary = (): ExprAst | null => {
    const t = peek();
    if (!t) return null;
    if (t.type === "num") {
      consume();
      return { kind: "num", value: Number(t.value), raw: t.value };
    }
    if (t.type === "punct" && t.value === "(") {
      consume();
      const inner = parseIfExpr();
      if (peek()?.type === "punct" && peek()!.value === ")") consume();
      return inner;
    }
    if (t.type === "ident") {
      consume();
      if (t.value === "true") return { kind: "bool", value: true };
      if (t.value === "false") return { kind: "bool", value: false };
      if (t.value === "NaN") return { kind: "num", value: NaN, raw: "NaN" };
      if (t.value === "Inf" || t.value === "Infinity") return { kind: "num", value: Infinity, raw: t.value };

      // Call `fn(...)`
      if (peek()?.type === "punct" && peek()!.value === "(") {
        consume();
        const args: ExprAst[] = [];
        if (!(peek()?.type === "punct" && peek()!.value === ")")) {
          while (pos < tokens.length) {
            const arg = parseIfExpr();
            if (arg) args.push(arg);
            if (peek()?.type === "punct" && peek()!.value === ",") {
              consume();
              continue;
            }
            break;
          }
        }
        if (peek()?.type === "punct" && peek()!.value === ")") consume();
        return { kind: "call", fn: t.value, args };
      }

      // Subscript `arr[...]`
      if (peek()?.type === "punct" && peek()!.value === "[") {
        consume();
        const indices: ExprAst[] = [];
        if (!(peek()?.type === "punct" && peek()!.value === "]")) {
          while (pos < tokens.length) {
            const idx = parseIfExpr();
            if (idx) indices.push(idx);
            if (peek()?.type === "punct" && peek()!.value === ",") {
              consume();
              continue;
            }
            break;
          }
        }
        if (peek()?.type === "punct" && peek()!.value === "]") consume();
        return { kind: "subscript", base: t.value, indices };
      }

      return { kind: "var", name: t.value };
    }
    return null;
  };

  return parseIfExpr();
}

function collectAstVars(ast: ExprAst | null, out: Set<string>): void {
  if (!ast) return;
  switch (ast.kind) {
    case "var":
      out.add(ast.name);
      return;
    case "unary":
      collectAstVars(ast.arg, out);
      return;
    case "binary":
      collectAstVars(ast.left, out);
      collectAstVars(ast.right, out);
      return;
    case "call":
      for (const a of ast.args) collectAstVars(a, out);
      return;
    case "subscript":
      out.add(ast.base);
      for (const idx of ast.indices) collectAstVars(idx, out);
      return;
    case "range":
      collectAstVars(ast.start, out);
      if (ast.step) collectAstVars(ast.step, out);
      collectAstVars(ast.end, out);
      return;
    case "ifElse":
      collectAstVars(ast.cond, out);
      collectAstVars(ast.thenExpr, out);
      collectAstVars(ast.elseExpr, out);
      return;
  }
}

// =============================================================================
// Class, Section, Declaration, and Statement Extraction
// =============================================================================

interface SectionSpan {
  kind: "equation" | "algorithm" | "initial_equation" | "initial_algorithm";
  startOffset: number;
  endOffset: number;
  headerEndOffset: number;
  cstNode?: CfgCstNodeLike | undefined;
}

interface ParsedVarDecl {
  name: string;
  typeName: string;
  isReal: boolean;
  isInteger: boolean;
  isBoolean: boolean;
  isParameter: boolean;
  isConstant: boolean;
  isDiscrete: boolean;
  isInput: boolean;
  isOutput: boolean;
  fixed?: boolean | undefined;
  min?: number | undefined;
  max?: number | undefined;
  start?: number | undefined;
  bindingNum?: number | undefined;
  bindingExpr?: string | undefined;
  arrayDims: string[];
  precision?: FloatPrecision | undefined;
  isExternalObject: boolean;
  startOffset: number;
  endOffset: number;
}

interface ParsedExternalClause {
  language: string;
  lhs?: string | undefined;
  callee: string;
  args: string[];
  rawText: string;
  startOffset: number;
  endOffset: number;
}

interface ParsedClassInfo {
  kind: string;
  name: string;
  extendsNames: string[];
  isExternalObjectClass: boolean;
  startOffset: number;
  endOffset: number;
  bodyStartOffset: number;
  bodyEndOffset: number;
  cstNode?: CfgCstNodeLike | undefined;
  precision: FloatPrecision;
  vars: ParsedVarDecl[];
  varMap: Map<string, ParsedVarDecl>;
  equationSections: SectionSpan[];
  algorithmSections: SectionSpan[];
  externalClauses: ParsedExternalClause[];
}

interface StatementSlice {
  text: string;
  masked: string;
  startOffset: number;
  endOffset: number;
}

function parsePrecisionAnnotation(rawText: string): FloatPrecision | undefined {
  if (/float32/i.test(rawText)) return "float32";
  if (/float64/i.test(rawText)) return "float64";
  const qMatch =
    /\bQ\s*\(\s*(\d+)\s*,\s*(\d+)\s*\)/.exec(rawText) ?? /\bfixed\s*\(\s*(\d+)\s*,\s*(\d+)\s*\)/i.exec(rawText);
  if (qMatch) {
    return {
      kind: "fixed",
      intBits: parseInt(qMatch[1]!, 10),
      fracBits: parseInt(qMatch[2]!, 10),
    };
  }
  return undefined;
}

function splitTopLevelStatements(
  source: string,
  masked: string,
  startOffset: number,
  endOffset: number,
): StatementSlice[] {
  const out: StatementSlice[] = [];
  let depth = 0;
  let blockDepth = 0;
  let stmtStart = startOffset;
  let i = startOffset;

  while (i < endOffset) {
    const ch = masked[i]!;
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
      i++;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      if (depth > 0) depth--;
      i++;
      continue;
    }
    if (depth === 0 && ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_")) {
      const ws = i;
      while (i < endOffset && isWordCharCode(masked.charCodeAt(i))) i++;
      const word = masked.slice(ws, i);
      if (word === "for" || word === "if" || word === "when" || word === "while") {
        const prev = masked.slice(Math.max(startOffset, ws - 8), ws).trimEnd();
        if (/\bend$/.test(prev)) {
          if (blockDepth > 0) blockDepth--;
        } else {
          blockDepth++;
        }
      }
      continue;
    }
    if (ch === ";" && depth === 0 && blockDepth === 0) {
      const rawSlice = source.slice(stmtStart, i);
      const leadWs = rawSlice.length - rawSlice.trimStart().length;
      const trailWs = rawSlice.length - rawSlice.trimEnd().length;
      const sOff = stmtStart + leadWs;
      const eOff = Math.max(sOff, i - trailWs);
      if (eOff > sOff) {
        out.push({
          text: source.slice(sOff, eOff),
          masked: masked.slice(sOff, eOff),
          startOffset: sOff,
          endOffset: eOff,
        });
      }
      stmtStart = i + 1;
    }
    i++;
  }
  return out;
}

function findMatchingDelim(
  text: string,
  openIdx: number,
  openCh: string,
  closeCh: string,
  limit = text.length,
): number {
  let depth = 0;
  for (let i = openIdx; i < limit; i++) {
    const ch = text[i]!;
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth > 0) depth--;
    } else if (ch === "," && depth === 0) {
      const part = text.slice(start, i).trim();
      if (part.length > 0) parts.push(part);
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

function findTopLevelEquals(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth > 0) depth--;
    } else if (ch === "=" && depth === 0) {
      const prev = i > 0 ? text[i - 1] : "";
      const next = i + 1 < text.length ? text[i + 1] : "";
      if (prev !== ":" && prev !== "<" && prev !== ">" && prev !== "=" && next !== "=") {
        return i;
      }
    }
  }
  return -1;
}

function extractSections(
  masked: string,
  bodyStart: number,
  bodyEnd: number,
): { equationSections: SectionSpan[]; algorithmSections: SectionSpan[]; externalOffset: number } {
  const markers: Array<{ kind: SectionSpan["kind"]; start: number; headerEnd: number; isStop?: boolean }> = [];
  let pos = bodyStart;
  let externalOffset = -1;

  while (pos < bodyEnd) {
    const eqIdx = findWordOffset(masked, "equation", pos, bodyEnd);
    const algIdx = findWordOffset(masked, "algorithm", pos, bodyEnd);
    const extIdx = findWordOffset(masked, "external", pos, bodyEnd);
    let nextIdx = -1;
    let nextWord = "";
    if (eqIdx !== -1) {
      nextIdx = eqIdx;
      nextWord = "equation";
    }
    if (algIdx !== -1 && (nextIdx === -1 || algIdx < nextIdx)) {
      nextIdx = algIdx;
      nextWord = "algorithm";
    }
    if (extIdx !== -1 && (nextIdx === -1 || extIdx < nextIdx)) {
      nextIdx = extIdx;
      nextWord = "external";
    }
    if (nextIdx === -1) break;

    const beforeSlice = masked.slice(Math.max(bodyStart, nextIdx - 14), nextIdx).trimEnd();
    if (/\bend$/.test(beforeSlice)) {
      pos = nextIdx + nextWord.length;
      continue;
    }

    if (nextWord === "external") {
      if (externalOffset === -1) externalOffset = nextIdx;
      markers.push({ kind: "algorithm", start: nextIdx, headerEnd: nextIdx + 8, isStop: true });
      pos = nextIdx + 8;
      continue;
    }

    const isInitial = /\binitial$/.test(beforeSlice);
    let startOff = nextIdx;
    if (isInitial) {
      const initIdx = masked.lastIndexOf("initial", nextIdx);
      if (initIdx >= bodyStart) startOff = initIdx;
    }
    const kind: SectionSpan["kind"] =
      nextWord === "equation"
        ? isInitial
          ? "initial_equation"
          : "equation"
        : isInitial
          ? "initial_algorithm"
          : "algorithm";
    const headerEnd = nextIdx + nextWord.length;
    markers.push({ kind, start: startOff, headerEnd });
    pos = headerEnd;
  }

  const equationSections: SectionSpan[] = [];
  const algorithmSections: SectionSpan[] = [];

  for (let i = 0; i < markers.length; i++) {
    const cur = markers[i]!;
    if (cur.isStop) continue;
    let secEnd = i + 1 < markers.length ? markers[i + 1]!.start : bodyEnd;
    for (const stopKw of ["public", "protected"]) {
      const stopIdx = findWordOffset(masked, stopKw, cur.headerEnd, secEnd);
      if (stopIdx !== -1 && stopIdx < secEnd) secEnd = stopIdx;
    }
    const span: SectionSpan = {
      kind: cur.kind,
      startOffset: cur.start,
      endOffset: secEnd,
      headerEndOffset: cur.headerEnd,
    };
    if (cur.kind === "equation" || cur.kind === "initial_equation") {
      equationSections.push(span);
    } else {
      algorithmSections.push(span);
    }
  }

  return { equationSections, algorithmSections, externalOffset };
}

function parseNumConst(text: string): number | undefined {
  const t = text.trim();
  if (/^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/.test(t)) {
    const v = Number(t);
    return Number.isNaN(v) ? undefined : v;
  }
  return undefined;
}

function parseDeclarationsFromSpan(
  source: string,
  masked: string,
  declStart: number,
  declEnd: number,
  externalObjectTypes: ReadonlySet<string>,
  defaultPrecision: FloatPrecision,
): ParsedVarDecl[] {
  const vars: ParsedVarDecl[] = [];
  const stmts = splitTopLevelStatements(source, masked, declStart, declEnd);
  const nonDeclKeywords = new Set([
    "import",
    "extends",
    "within",
    "annotation",
    "public",
    "protected",
    "equation",
    "algorithm",
    "initial",
    "external",
    "end",
    "model",
    "function",
    "block",
    "class",
    "record",
    "connector",
    "package",
    "type",
    "redeclare",
  ]);

  for (const st of stmts) {
    const mTrim = st.masked.trim();
    if (!mTrim) continue;

    // Skip `extends ...`, `import ...`, `annotation(...)`
    if (/^(?:extends|import|annotation|within|public|protected)\b/.test(mTrim)) continue;

    // Strip leading qualifiers
    let rest = st.text.trim();
    let restMasked = st.masked.trim();
    let isParameter = false;
    let isConstant = false;
    let isDiscrete = false;
    let isInput = false;
    let isOutput = false;

    const qualifierRe =
      /^(replaceable|final|inner|outer|flow|stream|discrete|parameter|constant|input|output|public|protected|redeclare)\b\s*/;
    let qm: RegExpExecArray | null;
    while ((qm = qualifierRe.exec(restMasked)) !== null) {
      const kw = qm[1]!;
      if (kw === "parameter") isParameter = true;
      else if (kw === "constant") isConstant = true;
      else if (kw === "discrete") isDiscrete = true;
      else if (kw === "input") isInput = true;
      else if (kw === "output") isOutput = true;
      rest = rest.slice(qm[0].length);
      restMasked = restMasked.slice(qm[0].length);
    }

    const typeMatch = /^([A-Za-z_][\w.]*)\s*/.exec(restMasked);
    if (!typeMatch) continue;
    const typeName = typeMatch[1]!;
    if (nonDeclKeywords.has(typeName)) continue;

    let afterType = rest.slice(typeMatch[0].length);
    let afterTypeMasked = restMasked.slice(typeMatch[0].length);

    // Optional type-level array subscripts `Real[10] x`
    const typeDims: string[] = [];
    if (afterTypeMasked.startsWith("[")) {
      const closeIdx = findMatchingDelim(afterTypeMasked, 0, "[", "]");
      if (closeIdx > 0) {
        typeDims.push(...splitTopLevelCommas(afterTypeMasked.slice(1, closeIdx)));
        afterType = afterType.slice(closeIdx + 1).trimStart();
        afterTypeMasked = afterTypeMasked.slice(closeIdx + 1).trimStart();
      }
    }

    // Parse comma-separated component declarators
    const declParts = splitTopLevelCommas(afterType);
    const declMaskedParts = splitTopLevelCommas(afterTypeMasked);

    for (let idx = 0; idx < declParts.length; idx++) {
      const dRaw = declParts[idx]!;
      const dMasked = declMaskedParts[idx] ?? dRaw;
      const nameMatch = /^([A-Za-z_]\w*)/.exec(dMasked.trim());
      if (!nameMatch) continue;
      const name = nameMatch[1]!;
      if (nonDeclKeywords.has(name)) continue;

      let tail = dRaw.slice(dRaw.indexOf(name) + name.length).trimStart();
      let tailMasked = dMasked.slice(dMasked.indexOf(name) + name.length).trimStart();

      const arrayDims = [...typeDims];
      if (tailMasked.startsWith("[")) {
        const closeIdx = findMatchingDelim(tailMasked, 0, "[", "]");
        if (closeIdx > 0) {
          arrayDims.push(...splitTopLevelCommas(tailMasked.slice(1, closeIdx)));
          tail = tail.slice(closeIdx + 1).trimStart();
          tailMasked = tailMasked.slice(closeIdx + 1).trimStart();
        }
      }

      let modText = "";
      if (tailMasked.startsWith("(")) {
        const closeIdx = findMatchingDelim(tailMasked, 0, "(", ")");
        if (closeIdx > 0) {
          modText = tailMasked.slice(1, closeIdx);
          tail = tail.slice(closeIdx + 1).trimStart();
          tailMasked = tailMasked.slice(closeIdx + 1).trimStart();
        }
      }

      let bindingExpr: string | undefined;
      let bindingNum: number | undefined;
      const eqIdx = findTopLevelEquals(tailMasked);
      if (eqIdx >= 0) {
        let rhs = tail.slice(eqIdx + 1).trim();
        const annIdx = rhs.search(/\bannotation\s*\(/);
        if (annIdx >= 0) rhs = rhs.slice(0, annIdx).trim();
        // Strip trailing string comment `"description"`
        rhs = rhs.replace(/\s+"[^"]*"\s*$/, "").trim();
        if (rhs.length > 0) {
          bindingExpr = rhs;
          bindingNum = parseNumConst(rhs);
        }
      }

      const minM = /\bmin\s*=\s*([+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)/.exec(modText);
      const maxM = /\bmax\s*=\s*([+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)/.exec(modText);
      const startM = /\bstart\s*=\s*([+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)/.exec(modText);
      const fixedM = /\bfixed\s*=\s*(true|false)\b/.exec(modText);

      const precision = parsePrecisionAnnotation(st.text) ?? defaultPrecision;
      const baseType = typeName.split(".").pop() ?? typeName;

      vars.push({
        name,
        typeName,
        isReal: baseType === "Real",
        isInteger: baseType === "Integer",
        isBoolean: baseType === "Boolean",
        isParameter,
        isConstant,
        isDiscrete,
        isInput,
        isOutput,
        fixed: fixedM ? fixedM[1] === "true" : undefined,
        min: minM ? Number(minM[1]) : undefined,
        max: maxM ? Number(maxM[1]) : undefined,
        start: startM ? Number(startM[1]) : undefined,
        bindingNum,
        bindingExpr,
        arrayDims,
        precision,
        isExternalObject:
          externalObjectTypes.has(typeName) ||
          externalObjectTypes.has(baseType) ||
          baseType === "ExternalObject" ||
          /ExternalObject/i.test(typeName),
        startOffset: st.startOffset,
        endOffset: st.endOffset,
      });
    }
  }

  return vars;
}

function parseExternalClausesFromSpan(
  source: string,
  masked: string,
  startOffset: number,
  endOffset: number,
): ParsedExternalClause[] {
  const clauses: ParsedExternalClause[] = [];
  const slice = source.slice(startOffset, endOffset);
  const maskedSlice = masked.slice(startOffset, endOffset);
  const extRe = /\bexternal\s*(?:"([^"]*)"\s*)?(?:([A-Za-z_]\w*)\s*=\s*)?([A-Za-z_][\w.]*)\s*\(([^)]*)\)/g;
  let m: RegExpExecArray | null;
  while ((m = extRe.exec(maskedSlice)) !== null) {
    // Also extract string literal language from unmasked slice
    const rawSeg = slice.slice(m.index, m.index + m[0].length);
    const langM = /\bexternal\s*"([^"]+)"/.exec(rawSeg);
    const language = langM?.[1] ?? m[1] ?? "C";
    const lhs = m[2];
    const callee = m[3]!;
    const argsRaw = m[4] ?? "";
    const args = splitTopLevelCommas(argsRaw);
    clauses.push({
      language,
      lhs,
      callee,
      args,
      rawText: rawSeg,
      startOffset: startOffset + m.index,
      endOffset: startOffset + m.index + m[0].length,
    });
  }
  return clauses;
}

function extractClassesFromSource(
  source: string,
  targetClassName?: string,
): {
  lineStarts: number[];
  masked: string;
  classes: ParsedClassInfo[];
  externalObjectTypes: Set<string>;
} {
  const lineStarts = computeLineStarts(source);
  const masked = maskModelicaCommentsAndStrings(source);
  const cstRoot = tryParseModelicaCst(source);

  const rawClasses: Array<{
    kind: string;
    name: string;
    startOffset: number;
    endOffset: number;
    bodyStartOffset: number;
    bodyEndOffset: number;
    cstNode?: CfgCstNodeLike | undefined;
  }> = [];

  if (cstRoot) {
    const clsNodes = findCstNodesByType(cstRoot, "class_definition");
    for (const cn of clsNodes) {
      const s = Math.max(0, cn.startIndex ?? cn.startOffset ?? 0);
      const e = Math.min(source.length, cn.endIndex ?? cn.endOffset ?? source.length);
      const txt = masked.slice(s, e);
      const headM =
        /^\s*(?:(?:encapsulated|partial|expandable|impure|pure)\s+)*(function|model|block|class|record|connector|package|type)\s+([A-Za-z_]\w*)/.exec(
          txt,
        );
      if (!headM) continue;
      const bodyStart = s + headM[0].length;
      const endRe = new RegExp(`\\bend\\s+${headM[2]}\\s*;`);
      const endM = endRe.exec(masked.slice(bodyStart, e));
      const bodyEnd = endM ? bodyStart + endM.index : e;
      rawClasses.push({
        kind: headM[1]!,
        name: headM[2]!,
        startOffset: s,
        endOffset: e,
        bodyStartOffset: bodyStart,
        bodyEndOffset: bodyEnd,
        cstNode: cn,
      });
    }
  }

  if (rawClasses.length === 0) {
    const clsRe = /\b(function|model|block|class|record|connector|package|type)\s+([A-Za-z_]\w*)\b/g;
    let m: RegExpExecArray | null;
    while ((m = clsRe.exec(masked)) !== null) {
      const kind = m[1]!;
      const name = m[2]!;
      const startOffset = m.index;
      const afterName = startOffset + m[0].length;
      let k = afterName;
      while (k < masked.length && masked[k]! <= " ") k++;
      if (masked[k] === "=") continue;

      const endRe = new RegExp(`\\bend\\s+${name}\\s*;`);
      const endM = endRe.exec(masked.slice(afterName));
      if (!endM) continue;
      const bodyEnd = afterName + endM.index;
      const endOffset = bodyEnd + endM[0].length;
      rawClasses.push({
        kind,
        name,
        startOffset,
        endOffset,
        bodyStartOffset: afterName,
        bodyEndOffset: bodyEnd,
      });
    }
  }

  // First pass: detect ExternalObject types
  const externalObjectTypes = new Set<string>();
  const prelim = rawClasses.map((rc) => {
    const bodyMasked = masked.slice(rc.bodyStartOffset, rc.bodyEndOffset);
    const extendsNames: string[] = [];
    const extRe = /\bextends\s+([A-Za-z_][\w.]*)/g;
    let em: RegExpExecArray | null;
    while ((em = extRe.exec(bodyMasked)) !== null) {
      extendsNames.push(em[1]!);
    }
    const isExtObj = extendsNames.some((e) => e === "ExternalObject" || e.endsWith(".ExternalObject"));
    if (isExtObj) externalObjectTypes.add(rc.name);
    return { rc, extendsNames, isExtObj };
  });

  // Also detect implicit ExternalObject types referenced via `Type.constructor(...)` / `Type.destructor(...)`
  for (const m of masked.matchAll(/\b([A-Za-z_]\w*)\.(?:constructor|destructor)\s*\(/g)) {
    externalObjectTypes.add(m[1]!);
  }

  const classes: ParsedClassInfo[] = [];
  for (const { rc, extendsNames, isExtObj } of prelim) {
    // Compute inner nested class spans so outer declarations don't accidentally swallow inner class lines
    const innerSpans = prelim
      .filter(
        (other) =>
          other.rc !== rc && other.rc.startOffset >= rc.bodyStartOffset && other.rc.endOffset <= rc.bodyEndOffset,
      )
      .map((o) => [o.rc.startOffset, o.rc.endOffset] as const)
      .sort((a, b) => a[0] - b[0]);

    // Extract sections ignoring inner class bodies
    let maskedWithoutInner = masked;
    if (innerSpans.length > 0) {
      const chars = masked.split("");
      for (const [is, ie] of innerSpans) {
        for (let idx = is; idx < ie; idx++) chars[idx] = " ";
      }
      maskedWithoutInner = chars.join("");
    }

    const { equationSections, algorithmSections, externalOffset } = extractSections(
      maskedWithoutInner,
      rc.bodyStartOffset,
      rc.bodyEndOffset,
    );

    let firstSectionStart = rc.bodyEndOffset;
    for (const s of equationSections) firstSectionStart = Math.min(firstSectionStart, s.startOffset);
    for (const s of algorithmSections) firstSectionStart = Math.min(firstSectionStart, s.startOffset);
    if (externalOffset !== -1) firstSectionStart = Math.min(firstSectionStart, externalOffset);

    const classRaw = source.slice(rc.startOffset, rc.endOffset);
    const classPrecision = parsePrecisionAnnotation(classRaw) ?? "float64";

    const vars = parseDeclarationsFromSpan(
      source,
      maskedWithoutInner,
      rc.bodyStartOffset,
      firstSectionStart,
      externalObjectTypes,
      classPrecision,
    );

    const varMap = new Map<string, ParsedVarDecl>();
    for (const v of vars) varMap.set(v.name, v);

    const externalClauses =
      externalOffset !== -1
        ? parseExternalClausesFromSpan(source, maskedWithoutInner, externalOffset, rc.bodyEndOffset)
        : [];

    classes.push({
      kind: rc.kind,
      name: rc.name,
      extendsNames,
      isExternalObjectClass: isExtObj,
      startOffset: rc.startOffset,
      endOffset: rc.endOffset,
      bodyStartOffset: rc.bodyStartOffset,
      bodyEndOffset: rc.bodyEndOffset,
      cstNode: rc.cstNode,
      precision: classPrecision,
      vars,
      varMap,
      equationSections,
      algorithmSections,
      externalClauses,
    });
  }

  const filtered =
    targetClassName !== undefined
      ? classes.filter((c) => c.name === targetClassName || c.name.endsWith(`.${targetClassName}`))
      : classes;

  return { lineStarts, masked, classes: filtered, externalObjectTypes };
}

function splitEquationPair(stmtText: string, stmtMasked: string): { lhs: string; rhs: string } | null {
  const eqIdx = findTopLevelEquals(stmtMasked);
  if (eqIdx < 0) return null;
  return {
    lhs: stmtText.slice(0, eqIdx).trim(),
    rhs: stmtText.slice(eqIdx + 1).trim(),
  };
}

function seedVarFloatError(v: ParsedVarDecl, defaultPrec: FloatPrecision): FloatErrorValue | null {
  const prec = v.precision ?? defaultPrec;
  if (v.bindingNum !== undefined) {
    return FloatErrorValue.const(v.bindingNum, prec);
  }
  if (v.min !== undefined && v.max !== undefined) {
    return FloatErrorValue.interval(v.min, v.max, prec);
  }
  if (v.start !== undefined && v.fixed === true) {
    return FloatErrorValue.const(v.start, prec);
  }
  if (v.isParameter && v.start !== undefined) {
    return FloatErrorValue.const(v.start, prec);
  }
  return null;
}

function getArenaNumericAttr(arena: DAEBuilder, varIdx: number, attrName: string): number | undefined {
  const exprId = arena.getVarAttrExprId?.(varIdx, attrName);
  if (exprId === undefined || exprId < 0) return undefined;
  const k = arena.getExprKind(exprId);
  if (k === ExprKind.RealLiteral) return arena.getExprRealValue(exprId);
  if (k === ExprKind.IntLiteral) return arena.getExprData1(exprId);
  if (k === ExprKind.Negate) {
    const inner = arena.getExprLeft(exprId);
    if (inner >= 0) {
      const ik = arena.getExprKind(inner);
      if (ik === ExprKind.RealLiteral) return -arena.getExprRealValue(inner);
      if (ik === ExprKind.IntLiteral) return -arena.getExprData1(inner);
    }
  }
  return undefined;
}

function seedFromArena(
  arena: DAEBuilder | null | undefined,
  env: FloatErrorEnv,
  defaultPrec: FloatPrecision,
): { env: FloatErrorEnv; seededNames: Set<string> } {
  const seededNames = new Set<string>();
  if (!arena) return { env, seededNames };
  let cur = env;
  const count = arena.varCount ?? 0;
  for (let i = 0; i < count; i++) {
    const name = arena.getVarName(i);
    if (!name) continue;
    const vType = arena.getVarType(i);
    if (vType !== VarType.Real && vType !== VarType.Integer) continue;
    const variability = arena.getVarVariability(i);
    const minVal = getArenaNumericAttr(arena, i, "min");
    const maxVal = getArenaNumericAttr(arena, i, "max");
    const startVal = arena.getVarStartValue(i);
    const hasMin = minVal !== undefined && Number.isFinite(minVal) && minVal > -1e300;
    const hasMax = maxVal !== undefined && Number.isFinite(maxVal) && maxVal < 1e300;

    if ((variability === Variability.Parameter || variability === Variability.Constant) && Number.isFinite(startVal)) {
      cur = cur.set(name, FloatErrorValue.const(startVal, defaultPrec));
      seededNames.add(name);
    } else if (hasMin && hasMax && minVal <= maxVal) {
      cur = cur.set(name, FloatErrorValue.interval(minVal, maxVal, defaultPrec));
      seededNames.add(name);
    }
  }
  return { env: cur, seededNames };
}

// =============================================================================
// M7810 & M7811: FloatErrorDomain — Precision/Cancellation & IEEE-754 Special Values
// =============================================================================

interface FloatEvalContext {
  domain: FloatErrorDomain;
  env: FloatErrorEnv;
  seededNames: Set<string>;
  precision: FloatPrecision;
  precisionFindings: Array<{ exprText: string; detail: string; range: Range | null }>;
  specialFindings: Array<{ exprText: string; detail: string; range: Range | null }>;
}

function getSubnormalThreshold(prec: FloatPrecision): number {
  if (prec === "float64") return 2 ** -1022;
  if (prec === "float32") return 2 ** -126;
  return 0;
}

function isNonZeroSubnormalRisk(val: FloatErrorValue): boolean {
  if (val.isBottom() || !val.canBeSubnormal || !val.hasFiniteRealRange()) return false;
  const minNormal = getSubnormalThreshold(val.precision);
  if (minNormal <= 0) return false;
  if (val.isDefiniteZero()) return false;
  // Interval straddling 0 like [-1, 1] is NOT a subnormal hazard unless max magnitude is near/below minNormal
  const maxMag = Math.max(Math.abs(val.realLo), Math.abs(val.realHi));
  const minAbsStrictlyPos = val.realLo > 0 ? val.realLo : val.realHi < 0 ? -val.realHi : maxMag;
  return maxMag > 0 && (maxMag < minNormal || (minAbsStrictlyPos > 0 && minAbsStrictlyPos < minNormal));
}

function evalFloatAst(
  ast: ExprAst,
  rawText: string,
  range: Range | null,
  ctx: FloatEvalContext,
): FloatErrorValue | null {
  switch (ast.kind) {
    case "num": {
      if (Number.isNaN(ast.value)) {
        ctx.specialFindings.push({
          exprText: rawText,
          detail: "literal or constant evaluates to NaN",
          range,
        });
        return FloatErrorValue.const(NaN, ctx.precision);
      }
      if (!Number.isFinite(ast.value)) {
        ctx.specialFindings.push({
          exprText: rawText,
          detail: "literal or constant evaluates to Infinity",
          range,
        });
        return FloatErrorValue.const(ast.value, ctx.precision);
      }
      const val = FloatErrorValue.const(ast.value, ctx.precision);
      if (ast.value !== 0 && isNonZeroSubnormalRisk(val)) {
        ctx.specialFindings.push({
          exprText: rawText,
          detail: `value ${ast.raw} falls into IEEE-754 subnormal range (< ${getSubnormalThreshold(ctx.precision).toExponential(2)}) with flush-to-zero risk`,
          range,
        });
      }
      return val;
    }
    case "bool":
      return null;
    case "var": {
      if (!ctx.seededNames.has(ast.name)) return null;
      return ctx.env.get(ast.name);
    }
    case "unary": {
      const inner = evalFloatAst(ast.arg, rawText, range, ctx);
      if (!inner) return null;
      if (ast.op === "-") return inner.neg();
      return inner;
    }
    case "binary": {
      const l = evalFloatAst(ast.left, rawText, range, ctx);
      const r = evalFloatAst(ast.right, rawText, range, ctx);
      if (!l || !r) {
        // Still catch explicit `/ 0` even when numerator is unseeded
        if (ast.op === "/" && r && r.hasFiniteRealRange() && r.canBeZero()) {
          ctx.specialFindings.push({
            exprText: rawText,
            detail: `division by zero or interval [${r.floatLo}, ${r.floatHi}] containing 0 yields Inf/NaN`,
            range,
          });
        }
        return null;
      }

      const targetPrec = l.precision !== "float64" ? l.precision : r.precision;
      const la = l.precision === targetPrec ? l : l.castTo(targetPrec);
      const rb = r.precision === targetPrec ? r : r.castTo(targetPrec);

      let res: FloatErrorValue;
      if (ast.op === "+") {
        res = la.add(rb);
      } else if (ast.op === "-") {
        res = la.sub(rb);
      } else if (ast.op === "*") {
        res = la.mul(rb);
      } else if (ast.op === "/") {
        res = la.div(rb);
      } else if (ast.op === "^") {
        if (rb.hasFiniteRealRange() && rb.realLo === rb.realHi && Number.isInteger(rb.realLo)) {
          const exp = rb.realLo;
          if (exp === 0) return FloatErrorValue.const(1, targetPrec);
          if (exp === 1) return la;
          if (exp === 2) res = la.mul(la);
          else if (exp === 3) res = la.mul(la).mul(la);
          else if (exp === -1) res = FloatErrorValue.const(1, targetPrec).div(la);
          else return null;
        } else {
          return null;
        }
      } else {
        return null;
      }

      // Check M7811 special values (NaN / Inf / subnormal) arising from finite operands
      if (res.canBeNaN && !la.canBeNaN && !rb.canBeNaN) {
        ctx.specialFindings.push({
          exprText: rawText,
          detail: `operation '${ast.op}' produces NaN (indeterminate 0/0 or Inf - Inf)`,
          range,
        });
      } else if (res.canBeInf && !la.canBeInf && !rb.canBeInf) {
        ctx.specialFindings.push({
          exprText: rawText,
          detail:
            ast.op === "/"
              ? `division by interval [${rb.floatLo}, ${rb.floatHi}] containing 0 produces Inf`
              : `arithmetic overflow in '${ast.op}' exceeds ${typeof targetPrec === "string" ? targetPrec : `Q(${targetPrec.intBits},${targetPrec.fracBits})`} finite range`,
          range,
        });
      } else if (isNonZeroSubnormalRisk(res) && !isNonZeroSubnormalRisk(la) && !isNonZeroSubnormalRisk(rb)) {
        ctx.specialFindings.push({
          exprText: rawText,
          detail: `operation '${ast.op}' underflows into subnormal range [${res.floatLo.toExponential(2)}, ${res.floatHi.toExponential(2)}]`,
          range,
        });
      }

      // Check M7810 catastrophic cancellation / excessive relative rounding error
      const isCancelOp =
        ast.op === "-" || (ast.op === "+" && ((la.realHi > 0 && rb.realLo < 0) || (rb.realHi > 0 && la.realLo < 0)));
      if (isCancelOp && la.hasFiniteRealRange() && rb.hasFiniteRealRange() && res.hasFiniteRealRange()) {
        const effB = ast.op === "-" ? rb : rb.neg();
        const overlap = Math.max(la.realLo, effB.realLo) <= Math.min(la.realHi, effB.realHi);
        const maxOpMag = Math.max(
          Math.abs(la.realLo),
          Math.abs(la.realHi),
          Math.abs(effB.realLo),
          Math.abs(effB.realHi),
        );
        const resWidth = Math.max(0, res.realHi - res.realLo);
        const minResAbs = res.realLo <= 0 && res.realHi >= 0 ? 0 : Math.min(Math.abs(res.realLo), Math.abs(res.realHi));
        const relThresh = targetPrec === "float64" ? 1e-4 : 1e-3;

        if (minResAbs > 0 && res.hasPotentialCancellation(relThresh)) {
          ctx.precisionFindings.push({
            exprText: rawText,
            detail: `catastrophic cancellation / rounding amplification (maxRelError = ${res.maxRelError.toExponential(2)}, maxAbsError = ${res.maxAbsError.toExponential(2)})`,
            range,
          });
        } else if (overlap && maxOpMag >= 1e4 && maxOpMag > 1e3 * Math.max(1e-9, resWidth)) {
          ctx.precisionFindings.push({
            exprText: rawText,
            detail: `overlapping large-magnitude subtraction (operand magnitude ~${maxOpMag.toExponential(2)}, result range [${res.realLo.toExponential(2)}, ${res.realHi.toExponential(2)}]) loses significant digits`,
            range,
          });
        }
      } else if (res.hasFiniteRealRange() && (res.realLo > 0 || res.realHi < 0)) {
        const relThresh = targetPrec === "float64" ? 1e-3 : 1e-2;
        if (res.hasPotentialCancellation(relThresh)) {
          ctx.precisionFindings.push({
            exprText: rawText,
            detail: `excessive relative rounding error (maxRelError = ${res.maxRelError.toExponential(2)})`,
            range,
          });
        }
      }

      return res;
    }
    case "call": {
      const fnName = ast.fn.split(".").pop() ?? ast.fn;
      if (fnName === "sqrt" && ast.args.length === 1) {
        const arg = evalFloatAst(ast.args[0]!, rawText, range, ctx);
        if (!arg) return null;
        const res = arg.sqrt();
        if (res.canBeNaN && !arg.canBeNaN) {
          ctx.specialFindings.push({
            exprText: rawText,
            detail: `sqrt() argument range [${arg.floatLo}, ${arg.floatHi}] includes negative values (produces NaN)`,
            range,
          });
        }
        return res;
      }
      if (fnName === "abs" && ast.args.length === 1) {
        const arg = evalFloatAst(ast.args[0]!, rawText, range, ctx);
        return arg ? arg.abs() : null;
      }
      if ((fnName === "log" || fnName === "log10") && ast.args.length === 1) {
        const arg = evalFloatAst(ast.args[0]!, rawText, range, ctx);
        if (!arg) return null;
        if (arg.hasFiniteRealRange() && (arg.floatLo <= 0 || arg.realLo <= 0)) {
          ctx.specialFindings.push({
            exprText: rawText,
            detail: `${fnName}() argument range [${arg.floatLo}, ${arg.floatHi}] includes non-positive values (produces -Inf/NaN)`,
            range,
          });
        }
        return null;
      }
      if ((fnName === "min" || fnName === "max") && ast.args.length === 2) {
        const a = evalFloatAst(ast.args[0]!, rawText, range, ctx);
        const b = evalFloatAst(ast.args[1]!, rawText, range, ctx);
        if (!a || !b || !a.hasFiniteRealRange() || !b.hasFiniteRealRange()) return null;
        return fnName === "min"
          ? FloatErrorValue.interval(Math.min(a.realLo, b.realLo), Math.min(a.realHi, b.realHi), ctx.precision)
          : FloatErrorValue.interval(Math.max(a.realLo, b.realLo), Math.max(a.realHi, b.realHi), ctx.precision);
      }
      return null;
    }
    case "ifElse": {
      const t = evalFloatAst(ast.thenExpr, rawText, range, ctx);
      const e = evalFloatAst(ast.elseExpr, rawText, range, ctx);
      if (t && e) return t.join(e);
      return t ?? e;
    }
    default:
      return null;
  }
}

function evalArenaFloatExpr(
  arena: DAEBuilder,
  exprId: number,
  env: FloatErrorEnv,
  seededNames: Set<string>,
  defaultPrec: FloatPrecision,
  precisionFindings: FloatEvalContext["precisionFindings"],
  specialFindings: FloatEvalContext["specialFindings"],
): FloatErrorValue | null {
  if (exprId < 0) return null;
  const kind = arena.getExprKind(exprId);
  if (kind === ExprKind.IntLiteral) {
    return FloatErrorValue.const(arena.getExprData1(exprId), defaultPrec);
  }
  if (kind === ExprKind.RealLiteral) {
    const val = arena.getExprRealValue?.(exprId) ?? 0;
    return FloatErrorValue.const(val, defaultPrec);
  }
  if (kind === ExprKind.Name) {
    const name = arena.interner.resolve(arena.getExprData1(exprId));
    if (!name || !seededNames.has(name)) return null;
    return env.get(name);
  }
  if (kind === ExprKind.Negate) {
    const inner = evalArenaFloatExpr(
      arena,
      arena.getExprLeft(exprId),
      env,
      seededNames,
      defaultPrec,
      precisionFindings,
      specialFindings,
    );
    return inner ? inner.neg() : null;
  }
  if (kind === ExprKind.Binary) {
    const op = arena.getExprData1(exprId);
    const l = evalArenaFloatExpr(
      arena,
      arena.getExprLeft(exprId),
      env,
      seededNames,
      defaultPrec,
      precisionFindings,
      specialFindings,
    );
    const r = evalArenaFloatExpr(
      arena,
      arena.getExprRight(exprId),
      env,
      seededNames,
      defaultPrec,
      precisionFindings,
      specialFindings,
    );
    if (!l || !r) {
      if (op === BinOp.Div && r && r.hasFiniteRealRange() && r.canBeZero()) {
        specialFindings.push({
          exprText: `expr#${exprId}`,
          detail: `division by interval [${r.floatLo}, ${r.floatHi}] containing 0 yields Inf/NaN`,
          range: null,
        });
      }
      return null;
    }
    let res: FloatErrorValue;
    if (op === BinOp.Add || op === BinOp.ElemAdd) res = l.add(r);
    else if (op === BinOp.Sub || op === BinOp.ElemSub) res = l.sub(r);
    else if (op === BinOp.Mul || op === BinOp.ElemMul) res = l.mul(r);
    else if (op === BinOp.Div || op === BinOp.ElemDiv) res = l.div(r);
    else return null;

    if (res.canBeNaN && !l.canBeNaN && !r.canBeNaN) {
      specialFindings.push({ exprText: `expr#${exprId}`, detail: "binary operation produces NaN", range: null });
    } else if (res.canBeInf && !l.canBeInf && !r.canBeInf) {
      specialFindings.push({
        exprText: `expr#${exprId}`,
        detail: "binary operation overflows or divides by 0 to Inf",
        range: null,
      });
    }
    if ((op === BinOp.Sub || op === BinOp.ElemSub) && res.hasFiniteRealRange()) {
      const minAbs = res.realLo <= 0 && res.realHi >= 0 ? 0 : Math.min(Math.abs(res.realLo), Math.abs(res.realHi));
      const maxOpMag = Math.max(Math.abs(l.realLo), Math.abs(l.realHi), Math.abs(r.realLo), Math.abs(r.realHi));
      const overlap = Math.max(l.realLo, r.realLo) <= Math.min(l.realHi, r.realHi);
      if (
        (minAbs > 0 && res.hasPotentialCancellation(1e-4)) ||
        (overlap && maxOpMag >= 1e4 && maxOpMag > 1e3 * Math.max(1e-9, res.realHi - res.realLo))
      ) {
        precisionFindings.push({
          exprText: `expr#${exprId}`,
          detail: `catastrophic cancellation in DAE equation expression (maxRelError = ${res.maxRelError.toExponential(2)})`,
          range: null,
        });
      }
    }
    return res;
  }
  return null;
}

function analyzeFloatDomainForSource(
  source: string,
  arena?: DAEBuilder | null,
  className?: string,
): { precisionDiags: ModelicaDiagnostic[]; specialDiags: ModelicaDiagnostic[] } {
  const { lineStarts, masked, classes } = extractClassesFromSource(source, className);
  const precisionDiags: ModelicaDiagnostic[] = [];
  const specialDiags: ModelicaDiagnostic[] = [];

  const evalStatementsFloat = (stmts: readonly ModelicaStatement[], ctx: FloatEvalContext): void => {
    for (const st of stmts) {
      const range =
        st.startOffset !== undefined && st.endOffset !== undefined
          ? offsetToRange(lineStarts, st.startOffset, st.endOffset)
          : null;
      if (st.kind === "assignment" && st.targetVar && st.valExpr) {
        const ast = parseExpressionAst(st.valExpr);
        if (ast) {
          const val = evalFloatAst(ast, st.valExpr.trim(), range, ctx);
          if (val) {
            ctx.env = ctx.env.set(st.targetVar.trim(), val);
            ctx.seededNames.add(st.targetVar.trim());
          }
        }
      } else if (st.kind === "if") {
        const baseEnv = ctx.env.clone();
        const baseSeeded = new Set(ctx.seededNames);
        evalStatementsFloat(st.thenStmts ?? [], ctx);
        let joinedEnv = ctx.env;
        for (const ei of st.elseIfs ?? []) {
          ctx.env = baseEnv.clone();
          ctx.seededNames = new Set(baseSeeded);
          evalStatementsFloat(ei.stmts, ctx);
          joinedEnv = ctx.domain.join(joinedEnv, ctx.env);
        }
        if (st.elseStmts) {
          ctx.env = baseEnv.clone();
          ctx.seededNames = new Set(baseSeeded);
          evalStatementsFloat(st.elseStmts, ctx);
          joinedEnv = ctx.domain.join(joinedEnv, ctx.env);
        } else {
          joinedEnv = ctx.domain.join(joinedEnv, baseEnv);
        }
        ctx.env = joinedEnv;
      } else if (st.kind === "for") {
        // Evaluate loop body twice and join with pre-loop state
        const preEnv = ctx.env.clone();
        evalStatementsFloat(st.loopBody ?? [], ctx);
        ctx.env = ctx.domain.join(preEnv, ctx.env);
      } else if (st.kind === "while") {
        const preEnv = ctx.env.clone();
        evalStatementsFloat(st.whileBody ?? [], ctx);
        ctx.env = ctx.domain.widen(preEnv, ctx.env);
      }
    }
  };

  for (const cls of classes) {
    const domain = new FloatErrorDomain(cls.precision);
    let env = FloatErrorEnv.top(cls.precision);
    const seededNames = new Set<string>();

    for (const v of cls.vars) {
      const seeded = seedVarFloatError(v, cls.precision);
      if (seeded) {
        env = env.set(v.name, seeded);
        seededNames.add(v.name);
      }
    }
    if (arena) {
      const fromArena = seedFromArena(arena, env, cls.precision);
      env = fromArena.env;
      for (const n of fromArena.seededNames) seededNames.add(n);
    }

    const ctx: FloatEvalContext = {
      domain,
      env,
      seededNames,
      precision: cls.precision,
      precisionFindings: [],
      specialFindings: [],
    };

    // Evaluate non-numeric parameter/variable bindings in declaration order
    for (const v of cls.vars) {
      if (v.bindingNum === undefined && v.bindingExpr) {
        const ast = parseExpressionAst(v.bindingExpr);
        if (ast) {
          const val = evalFloatAst(ast, v.bindingExpr, offsetToRange(lineStarts, v.startOffset, v.endOffset), ctx);
          if (val) {
            ctx.env = ctx.env.set(v.name, val);
            ctx.seededNames.add(v.name);
          }
        }
      }
    }

    // Evaluate equation sections
    for (const sec of cls.equationSections) {
      const stmts = splitTopLevelStatements(source, masked, sec.headerEndOffset, sec.endOffset);
      for (const st of stmts) {
        const eq = splitEquationPair(st.text, st.masked);
        if (!eq) continue;
        const range = offsetToRange(lineStarts, st.startOffset, st.endOffset);
        const rhsAst = parseExpressionAst(eq.rhs);
        const lhsAst = parseExpressionAst(eq.lhs);
        if (rhsAst) {
          const rhsVal = evalFloatAst(rhsAst, eq.rhs, range, ctx);
          if (
            rhsVal &&
            lhsAst?.kind === "var" &&
            !cls.varMap.get(lhsAst.name)?.min &&
            !cls.varMap.get(lhsAst.name)?.max
          ) {
            ctx.env = ctx.env.set(lhsAst.name, rhsVal);
            ctx.seededNames.add(lhsAst.name);
          }
        }
        if (lhsAst && lhsAst.kind !== "var") {
          evalFloatAst(lhsAst, eq.lhs, range, ctx);
        }
      }
    }

    // Evaluate algorithm sections
    for (const sec of cls.algorithmSections) {
      const parsedStmts = sec.cstNode
        ? ModelicaCFGLowerer.extractStatementsFromCst(sec.cstNode, sec.startOffset)
        : ModelicaCFGLowerer.parseStatements(masked.slice(sec.startOffset, sec.endOffset), sec.startOffset);
      evalStatementsFloat(parsedStmts, ctx);
    }

    const seenP = new Set<string>();
    for (const f of ctx.precisionFindings) {
      const key = `${f.exprText}|${f.detail}`;
      if (seenP.has(key)) continue;
      seenP.add(key);
      precisionDiags.push(emitDiag(ModelicaErrorCode.FORMAL_FLOAT_PRECISION_HAZARD, f.range, [f.exprText, f.detail]));
    }
    const seenS = new Set<string>();
    for (const f of ctx.specialFindings) {
      const key = `${f.exprText}|${f.detail}`;
      if (seenS.has(key)) continue;
      seenS.add(key);
      specialDiags.push(emitDiag(ModelicaErrorCode.FORMAL_FLOAT_SPECIAL_VALUE, f.range, [f.exprText, f.detail]));
    }
  }

  // Direct arena fallback when no source classes were parsed
  if (classes.length === 0 && arena) {
    let env = FloatErrorEnv.top("float64");
    const seeded = seedFromArena(arena, env, "float64");
    env = seeded.env;
    const pFindings: FloatEvalContext["precisionFindings"] = [];
    const sFindings: FloatEvalContext["specialFindings"] = [];
    for (let i = 0; i < (arena.eqCount ?? 0); i++) {
      if (arena.isEqRemoved?.(i)) continue;
      evalArenaFloatExpr(arena, arena.getEqLhs(i), env, seeded.seededNames, "float64", pFindings, sFindings);
      evalArenaFloatExpr(arena, arena.getEqRhs(i), env, seeded.seededNames, "float64", pFindings, sFindings);
    }
    for (const f of pFindings) {
      precisionDiags.push(emitDiag(ModelicaErrorCode.FORMAL_FLOAT_PRECISION_HAZARD, f.range, [f.exprText, f.detail]));
    }
    for (const f of sFindings) {
      specialDiags.push(emitDiag(ModelicaErrorCode.FORMAL_FLOAT_SPECIAL_VALUE, f.range, [f.exprText, f.detail]));
    }
  }

  return { precisionDiags, specialDiags };
}

/**
 * M7810: Uses `FloatErrorDomain` over `equation`/`algorithm`/`function` expressions to detect
 * catastrophic cancellation (`a - b` with large overlapping intervals) and excessive `maxRelError`.
 */
export function verifyModelicaFloatPrecision(
  source: string,
  arena?: DAEBuilder | null,
  className?: string,
): ModelicaDiagnostic[] {
  return analyzeFloatDomainForSource(source, arena, className).precisionDiags;
}

/**
 * M7811: Uses `FloatErrorDomain` to detect `canBeNaN`, `canBeInf`, or subnormal flush risk (`canBeSubnormal`).
 */
export function verifyModelicaFloatSpecialValues(
  source: string,
  arena?: DAEBuilder | null,
  className?: string,
): ModelicaDiagnostic[] {
  return analyzeFloatDomainForSource(source, arena, className).specialDiags;
}

// =============================================================================
// M7812: analyzeIdentifiability — Structural & Local Parameter Identifiability
// =============================================================================

function evalNumericAst(ast: ExprAst, env: ReadonlyMap<string, number>): number {
  switch (ast.kind) {
    case "num":
      return ast.value;
    case "bool":
      return ast.value ? 1 : 0;
    case "var":
      return env.get(ast.name) ?? 0;
    case "unary": {
      const v = evalNumericAst(ast.arg, env);
      return ast.op === "-" ? -v : ast.op === "not" ? (v === 0 ? 1 : 0) : v;
    }
    case "binary": {
      const l = evalNumericAst(ast.left, env);
      const r = evalNumericAst(ast.right, env);
      switch (ast.op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          return r === 0 ? NaN : l / r;
        case "^":
          return l ** r;
        default:
          return 0;
      }
    }
    case "call": {
      const fn = ast.fn.split(".").pop() ?? ast.fn;
      const a0 = ast.args[0] ? evalNumericAst(ast.args[0], env) : 0;
      const a1 = ast.args[1] ? evalNumericAst(ast.args[1], env) : 0;
      switch (fn) {
        case "sin":
          return Math.sin(a0);
        case "cos":
          return Math.cos(a0);
        case "tan":
          return Math.tan(a0);
        case "exp":
          return Math.exp(a0);
        case "log":
          return Math.log(a0);
        case "log10":
          return Math.log10(a0);
        case "sqrt":
          return Math.sqrt(a0);
        case "abs":
          return Math.abs(a0);
        case "min":
          return Math.min(a0, a1);
        case "max":
          return Math.max(a0, a1);
        default:
          return 0;
      }
    }
    case "ifElse":
      return evalNumericAst(ast.cond, env) !== 0
        ? evalNumericAst(ast.thenExpr, env)
        : evalNumericAst(ast.elseExpr, env);
    default:
      return 0;
  }
}

function collectDerVars(ast: ExprAst | null, out: Set<string>): void {
  if (!ast) return;
  if (ast.kind === "call" && ast.fn === "der" && ast.args[0]?.kind === "var") {
    out.add(ast.args[0].name);
    return;
  }
  switch (ast.kind) {
    case "unary":
      collectDerVars(ast.arg, out);
      break;
    case "binary":
      collectDerVars(ast.left, out);
      collectDerVars(ast.right, out);
      break;
    case "call":
      for (const a of ast.args) collectDerVars(a, out);
      break;
    case "ifElse":
      collectDerVars(ast.cond, out);
      collectDerVars(ast.thenExpr, out);
      collectDerVars(ast.elseExpr, out);
      break;
  }
}

/**
 * M7812: Uses `analyzeIdentifiability` on ODE/DAE systems with free/calibration parameters
 * (`fixed=false` or `parameter`s) and declared outputs to detect unidentifiable/collinear parameters.
 */
export function verifyModelicaParameterIdentifiability(
  source: string,
  arena?: DAEBuilder | null,
  className?: string,
): ModelicaDiagnostic[] {
  const { lineStarts, masked, classes } = extractClassesFromSource(source, className);
  const diags: ModelicaDiagnostic[] = [];

  for (const cls of classes) {
    if (cls.kind === "function" || cls.kind === "record" || cls.kind === "package") continue;
    if (cls.equationSections.length === 0) continue;

    // Candidate parameters: Real parameters (`fixed = false` or `parameter Real`)
    const candidateParams = cls.vars.filter((v) => v.isParameter && v.isReal);
    if (candidateParams.length === 0) continue;

    const hasExplicitFreeParam = candidateParams.some((p) => p.fixed === false);
    const outputVars = cls.vars.filter((v) => v.isOutput && v.isReal);
    // Only analyze systems with declared outputs or explicit `fixed = false` calibration parameters
    if (outputVars.length === 0 && !hasExplicitFreeParam) continue;

    const stmts: StatementSlice[] = [];
    for (const sec of cls.equationSections) {
      if (sec.kind === "initial_equation") continue;
      stmts.push(...splitTopLevelStatements(source, masked, sec.headerEndOffset, sec.endOffset));
    }
    if (stmts.length === 0) continue;

    const stateSet = new Set<string>();
    const derEqs = new Map<string, ExprAst>();
    const algEqs = new Map<string, ExprAst>();
    const algOrder: string[] = [];

    for (const st of stmts) {
      const pair = splitEquationPair(st.text, st.masked);
      if (!pair) continue;
      const lhsAst = parseExpressionAst(pair.lhs);
      const rhsAst = parseExpressionAst(pair.rhs);
      if (!lhsAst || !rhsAst) continue;

      collectDerVars(lhsAst, stateSet);
      collectDerVars(rhsAst, stateSet);

      if (lhsAst.kind === "call" && lhsAst.fn === "der" && lhsAst.args[0]?.kind === "var") {
        derEqs.set(lhsAst.args[0].name, rhsAst);
      } else if (rhsAst.kind === "call" && rhsAst.fn === "der" && rhsAst.args[0]?.kind === "var") {
        derEqs.set(rhsAst.args[0].name, lhsAst);
      } else if (lhsAst.kind === "var" && !cls.varMap.get(lhsAst.name)?.isInput) {
        algEqs.set(lhsAst.name, rhsAst);
        algOrder.push(lhsAst.name);
      } else if (rhsAst.kind === "var" && !cls.varMap.get(rhsAst.name)?.isInput) {
        algEqs.set(rhsAst.name, lhsAst);
        algOrder.push(rhsAst.name);
      }
    }

    const stateNames = Array.from(stateSet);
    const useDummyTime = stateNames.length === 0;
    const observedNames =
      outputVars.length > 0
        ? outputVars.map((v) => v.name)
        : stateNames.length > 0
          ? stateNames
          : Array.from(algEqs.keys());

    if (observedNames.length === 0) continue;

    // Initial state values
    const x0 = useDummyTime
      ? [0.0]
      : stateNames.map((s) => {
          const decl = cls.varMap.get(s);
          if (decl?.start !== undefined) return decl.start;
          if (decl?.min !== undefined && decl?.max !== undefined) return 0.5 * (decl.min + decl.max);
          return 1.0;
        });

    // Nominal parameter vector
    const paramNames = candidateParams.map((p) => p.name);
    const p0 = candidateParams.map((p, idx) => {
      if (p.bindingNum !== undefined && p.bindingNum !== 0) return p.bindingNum;
      if (p.start !== undefined && p.start !== 0) return p.start;
      if (p.min !== undefined && p.max !== undefined) {
        const mid = 0.5 * (p.min + p.max);
        return mid !== 0 ? mid : 1.0 + 0.1 * idx;
      }
      return 1.0 + 0.1 * idx;
    });

    const inputNames = cls.vars.filter((v) => v.isInput).map((v) => v.name);

    const buildEnv = (t: number, x: readonly number[], p: readonly number[]): Map<string, number> => {
      const env = new Map<string, number>();
      env.set("time", t);
      for (let i = 0; i < paramNames.length; i++) env.set(paramNames[i]!, p[i]!);
      if (!useDummyTime) {
        for (let i = 0; i < stateNames.length; i++) env.set(stateNames[i]!, x[i]!);
      }
      for (let i = 0; i < inputNames.length; i++) {
        env.set(inputNames[i]!, 1.0 + 0.5 * Math.sin((i + 1) * t + 0.3));
      }
      for (const v of cls.vars) {
        if (!env.has(v.name) && v.bindingNum !== undefined) env.set(v.name, v.bindingNum);
      }
      // Two passes over algebraic equations to resolve chained dependencies
      for (let pass = 0; pass < 2; pass++) {
        for (const algName of algOrder) {
          const expr = algEqs.get(algName);
          if (expr) env.set(algName, evalNumericAst(expr, env));
        }
      }
      return env;
    };

    const f = (t: number, x: readonly number[], p: readonly number[]): number[] => {
      if (useDummyTime) return [1.0];
      const env = buildEnv(t, x, p);
      return stateNames.map((s) => {
        const rhs = derEqs.get(s);
        return rhs ? evalNumericAst(rhs, env) : 0.0;
      });
    };

    const outputFn = (x: readonly number[], p: readonly number[]): number[] => {
      const t = useDummyTime ? (x[0] ?? 0) : 0;
      const env = buildEnv(t, x, p);
      return observedNames.map((name) => env.get(name) ?? 0.0);
    };

    const input: IdentifiabilityInput = {
      f,
      outputFn,
      x0,
      p0,
      paramNames,
      tEnd: 2.0,
      numSamples: 25,
      rankTol: 1e-6,
    };

    const res = analyzeIdentifiability(input);
    if (!res.isStructurallyIdentifiable) {
      const targets = res.unidentifiableParams.length > 0 ? res.unidentifiableParams : paramNames;
      const colStr = Number.isFinite(res.collinearityIndex) ? res.collinearityIndex.toFixed(2) : "∞";
      for (const pName of targets) {
        const decl = cls.varMap.get(pName);
        const range = decl
          ? offsetToRange(lineStarts, decl.startOffset, decl.endOffset)
          : offsetToRange(lineStarts, cls.startOffset, cls.endOffset);
        diags.push(
          emitDiag(ModelicaErrorCode.FORMAL_PARAMETER_UNIDENTIFIABLE, range, [
            pName,
            `sensitivity matrix rank ${res.numericalRank}/${res.numParameters}, collinearity index ${colStr}`,
          ]),
        );
      }
    }
  }

  // Optional arena-only fallback when source is empty
  if (classes.length === 0 && arena) {
    const paramNames: string[] = [];
    const p0: number[] = [];
    const outputNames: string[] = [];
    for (let i = 0; i < (arena.varCount ?? 0); i++) {
      const name = arena.getVarName(i);
      if (arena.getVarVariability(i) === Variability.Parameter && arena.getVarType(i) === VarType.Real) {
        paramNames.push(name);
        const sv = arena.getVarStartValue(i);
        p0.push(Number.isFinite(sv) && sv !== 0 ? sv : 1.0);
      } else if (arena.getVarCausality(i) === Causality.Output && arena.getVarType(i) === VarType.Real) {
        outputNames.push(name);
      }
    }
    if (paramNames.length >= 2 && outputNames.length > 0) {
      // Check unused parameters directly via identifiability matrix
      const referenced = new Set<string>();
      const scanExpr = (id: number): void => {
        if (id < 0) return;
        const k = arena.getExprKind(id);
        if (k === ExprKind.Name) {
          const n = arena.interner.resolve(arena.getExprData1(id));
          if (n) referenced.add(n);
        } else if (k === ExprKind.Binary) {
          scanExpr(arena.getExprLeft(id));
          scanExpr(arena.getExprRight(id));
        } else if (k === ExprKind.Negate || k === ExprKind.Unary) {
          scanExpr(arena.getExprLeft(id));
        } else if (k === ExprKind.Der || k === ExprKind.Pre) {
          scanExpr(arena.getExprData1(id));
        }
      };
      for (let eq = 0; eq < (arena.eqCount ?? 0); eq++) {
        scanExpr(arena.getEqLhs(eq));
        scanExpr(arena.getEqRhs(eq));
      }
      for (const pName of paramNames) {
        if (!referenced.has(pName)) {
          diags.push(
            emitDiag(ModelicaErrorCode.FORMAL_PARAMETER_UNIDENTIFIABLE, null, [
              pName,
              "parameter does not influence any observed output in flattened DAE",
            ]),
          );
        }
      }
    }
  }

  return diags;
}

// =============================================================================
// M7813: TypestateDomain — ExternalObject Lifecycle Verification
// =============================================================================

const EXTERNAL_OBJECT_PROTOCOL: TypestateProtocol = {
  name: "EXTERNAL_OBJECT_PROTOCOL",
  states: ["Uninitialized", "Constructed", "Destroyed"],
  initialState: "Uninitialized",
  terminalStates: new Set(["Uninitialized", "Destroyed"]),
  transitions: new Map([
    ["construct", [{ from: new Set(["Uninitialized", "Destroyed"]), op: "construct", to: "Constructed" }]],
    ["use", [{ from: new Set(["Constructed"]), op: "use", to: "Constructed" }]],
    ["destroy", [{ from: new Set(["Constructed"]), op: "destroy", to: "Destroyed" }]],
    ["return_handle", [{ from: new Set(["Constructed"]), op: "return_handle", to: "Destroyed" }]],
  ]),
  leakRule: "M7813",
  leakMessage: (resourceId, activeStates) =>
    `handle '${resourceId}' may leak on scope exit without destructor call (states: ${activeStates.join(", ")})`,
  invalidOpDiagnostic: (_resourceId, fromState, op) => {
    if (op === "use" && fromState === "Uninitialized") {
      return {
        rule: "M7813",
        message: (id) => `use-before-construct: handle '${id}' used before constructor invocation`,
      };
    }
    if (op === "use" && fromState === "Destroyed") {
      return {
        rule: "M7813",
        message: (id) => `use-after-destroy: handle '${id}' used after destructor invocation`,
      };
    }
    if (op === "destroy" && fromState === "Destroyed") {
      return {
        rule: "M7813",
        message: (id) => `double-destroy: destructor called twice on handle '${id}'`,
      };
    }
    if (op === "destroy" && fromState === "Uninitialized") {
      return {
        rule: "M7813",
        message: (id) => `destroy-before-construct: destructor called on uninitialized handle '${id}'`,
      };
    }
    if (op === "construct" && fromState === "Constructed") {
      return {
        rule: "M7813",
        message: (id) => `re-construction of already-constructed handle '${id}' leaks previous resource`,
      };
    }
    return {
      rule: "M7813",
      message: (id, st) => `invalid ExternalObject operation '${op}' on '${id}' in state '${st}'`,
    };
  },
};

function extractCallExprsFromText(text: string): Array<{ fn: string; args: string[] }> {
  const calls: Array<{ fn: string; args: string[] }> = [];
  const callRe = /([A-Za-z_][\w.]*)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = callRe.exec(text)) !== null) {
    const fn = m[1]!;
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingDelim(text, openIdx, "(", ")");
    if (closeIdx > openIdx) {
      calls.push({ fn, args: splitTopLevelCommas(text.slice(openIdx + 1, closeIdx)) });
    }
  }
  return calls;
}

function parseAlgStatementsPreservingDottedCalls(
  maskedSectionText: string,
  sectionStartOffset: number,
  cstNode?: CfgCstNodeLike,
): ModelicaStatement[] {
  if (cstNode) {
    return ModelicaCFGLowerer.extractStatementsFromCst(cstNode, sectionStartOffset);
  }
  // `ModelicaCFGLowerer.parseStatements` drops standalone dotted procedure calls like `MyHandle.destructor(h);`
  // when no WASM parser is registered because `isAsciiIdentifier("MyHandle.destructor")` is false.
  // Replace dotted callees with safe placeholder tokens or supplement directly from top-level statements.
  const dotPlaceholders = new Map<string, string>();
  let idx = 0;
  const sanitizedText = maskedSectionText.replace(
    /(^|[\s;])([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+)(\s*\()/gm,
    (_full, pre: string, dotted: string, paren: string) => {
      const token = `__DOTCALL_${idx++}__`;
      dotPlaceholders.set(token, dotted);
      return `${pre}${token}${paren}`;
    },
  );
  const stmts = ModelicaCFGLowerer.parseStatements(sanitizedText, sectionStartOffset);
  const restore = (list: ModelicaStatement[]): ModelicaStatement[] =>
    list.map((s) => ({
      ...s,
      callFn: s.callFn && dotPlaceholders.has(s.callFn) ? dotPlaceholders.get(s.callFn) : s.callFn,
      valExpr:
        s.valExpr && dotPlaceholders.size > 0
          ? s.valExpr.replace(/__DOTCALL_\d+__/g, (m) => dotPlaceholders.get(m) ?? m)
          : s.valExpr,
      thenStmts: s.thenStmts ? restore(s.thenStmts) : undefined,
      elseStmts: s.elseStmts ? restore(s.elseStmts) : undefined,
      elseIfs: s.elseIfs?.map((ei) => ({ ...ei, stmts: restore(ei.stmts) })),
      loopBody: s.loopBody ? restore(s.loopBody) : undefined,
      whileBody: s.whileBody ? restore(s.whileBody) : undefined,
      whenBody: s.whenBody ? restore(s.whenBody) : undefined,
    }));
  return restore(stmts);
}

/**
 * M7813: Uses `TypestateDomain` over `algorithm`/`function` CFGs (and model declarations)
 * to track `ExternalObject` handles (`Uninitialized -> Constructed -> Destroyed`).
 */
export function verifyModelicaExternalObjectTypestate(
  source: string,
  _arena?: DAEBuilder | null,
  className?: string,
): ModelicaDiagnostic[] {
  const { lineStarts, masked, classes, externalObjectTypes } = extractClassesFromSource(source, className);
  const diags: ModelicaDiagnostic[] = [];
  const domain = new TypestateDomain([EXTERNAL_OBJECT_PROTOCOL]);

  for (const cls of classes) {
    // Skip internal constructor/destructor methods of the ExternalObject definition itself
    if (cls.isExternalObjectClass) continue;

    // Identify ExternalObject handle variables in this class
    const handleVars = new Map<string, ParsedVarDecl>();
    for (const v of cls.vars) {
      if (v.isExternalObject || externalObjectTypes.has(v.typeName)) {
        handleVars.set(v.name, v);
      }
    }

    // Also infer handle variables if `.destructor(h)` or `.constructor(...)` is called on a variable
    const clsBody = masked.slice(cls.bodyStartOffset, cls.bodyEndOffset);
    for (const dm of clsBody.matchAll(/([A-Za-z_]\w*)\.destructor\s*\(\s*([A-Za-z_]\w*)\s*\)/g)) {
      const varName = dm[2]!;
      const decl = cls.varMap.get(varName);
      if (decl && !handleVars.has(varName)) handleVars.set(varName, decl);
    }

    if (handleVars.size === 0) continue;

    const getRangeForVar = (varName: string, offStart?: number, offEnd?: number): Range => {
      if (offStart !== undefined && offEnd !== undefined) {
        return offsetToRange(lineStarts, offStart, offEnd);
      }
      const d = handleVars.get(varName);
      if (d) return offsetToRange(lineStarts, d.startOffset, d.endOffset);
      return offsetToRange(lineStarts, cls.startOffset, cls.endOffset);
    };

    const isConstructorCall = (fnName: string, handleType?: string): boolean => {
      const base = fnName.split(".").pop() ?? fnName;
      if (base === "constructor") return true;
      if (handleType && (fnName === handleType || base === handleType.split(".").pop())) return true;
      return externalObjectTypes.has(fnName) || externalObjectTypes.has(base);
    };

    const isDestructorCall = (fnName: string): boolean => {
      const base = fnName.split(".").pop() ?? fnName;
      return base === "destructor";
    };

    // Analyze algorithm sections over GenericCFG using TypestateDomain fixpoint
    if (cls.algorithmSections.length > 0) {
      const stmts: ModelicaStatement[] = [];
      for (const sec of cls.algorithmSections) {
        stmts.push(
          ...parseAlgStatementsPreservingDottedCalls(
            masked.slice(sec.startOffset, sec.endOffset),
            sec.startOffset,
            sec.cstNode,
          ),
        );
      }

      const lowerer = new ModelicaCFGLowerer();
      const cfg = lowerer.lower(stmts);

      let entryState = domain.empty();
      for (const [hName, decl] of handleVars) {
        // Input handles enter already Constructed; local/output handles enter Uninitialized (unless initialized at decl)
        const initSt =
          decl.isInput ||
          (decl.bindingExpr && isConstructorCall(decl.bindingExpr.split("(")[0]?.trim() ?? "", decl.typeName))
            ? "Constructed"
            : "Uninitialized";
        entryState = domain.initResource(entryState, hName, EXTERNAL_OBJECT_PROTOCOL, [initSt]);
      }

      const inStates = new Map<number, TypestateState>();
      const outStates = new Map<number, TypestateState>();
      const rpo = cfg.computeRPO();
      for (const bId of rpo) {
        inStates.set(bId, bId === cfg.entryBlockId ? entryState : domain.bottom());
        outStates.set(bId, domain.bottom());
      }

      const recordedKeys = new Set<string>();
      const recordDiag = (varName: string, detail: string, range: Range): void => {
        const key = `${varName}|${detail}|${range.startPosition.row}`;
        if (recordedKeys.has(key)) return;
        recordedKeys.add(key);
        diags.push(emitDiag(ModelicaErrorCode.FORMAL_EXTERNAL_OBJECT_TYPESTATE, range, [varName, detail]));
      };

      const applyInstruction = (
        state: TypestateState,
        op: string,
        rawText: string,
        targetVar: string | undefined,
        operands: readonly unknown[] | undefined,
        startOff: number | undefined,
        endOff: number | undefined,
        collect: boolean,
      ): TypestateState => {
        let cur = state;
        const range = getRangeForVar(targetVar ?? "", startOff, endOff);
        const exprText = op === "ASSIGN" ? (typeof operands?.[0] === "string" ? operands[0] : undefined) : undefined;
        const callFn = op === "CALL" ? targetVar : undefined;
        const callArgs = op === "CALL" ? (operands ?? []).map((o) => String(o)) : undefined;

        // 1. Check calls in expression/statement
        const calls = callFn
          ? [{ fn: callFn, args: [...(callArgs ?? [])] }]
          : extractCallExprsFromText(exprText ?? rawText);

        for (const c of calls) {
          if (isDestructorCall(c.fn)) {
            for (const a of c.args) {
              const argId = a.trim();
              if (handleVars.has(argId)) {
                const tr = domain.transition(cur, argId, EXTERNAL_OBJECT_PROTOCOL, "destroy");
                cur = tr.state;
                if (collect) {
                  for (const v of tr.violations)
                    recordDiag(v.resourceId, v.message, getRangeForVar(v.resourceId, startOff, endOff));
                }
              }
            }
          } else if (isConstructorCall(c.fn, targetVar ? handleVars.get(targetVar)?.typeName : undefined)) {
            if (targetVar && handleVars.has(targetVar)) {
              const tr = domain.transition(cur, targetVar, EXTERNAL_OBJECT_PROTOCOL, "construct");
              cur = tr.state;
              if (collect) {
                for (const v of tr.violations)
                  recordDiag(v.resourceId, v.message, getRangeForVar(v.resourceId, startOff, endOff));
              }
            }
          } else {
            // Regular call using a handle argument -> "use" transition
            for (const a of c.args) {
              const argId = a.trim();
              if (handleVars.has(argId)) {
                const tr = domain.transition(cur, argId, EXTERNAL_OBJECT_PROTOCOL, "use");
                cur = tr.state;
                if (collect) {
                  for (const v of tr.violations)
                    recordDiag(v.resourceId, v.message, getRangeForVar(v.resourceId, startOff, endOff));
                }
              }
            }
          }
        }

        // 2. Also check direct identifier reads of handleVars in RHS when not a constructor/destructor call
        if (!callFn && exprText) {
          const ast = parseExpressionAst(exprText);
          if (ast && ast.kind !== "call") {
            const used = new Set<string>();
            collectAstVars(ast, used);
            for (const u of used) {
              if (handleVars.has(u)) {
                const tr = domain.transition(cur, u, EXTERNAL_OBJECT_PROTOCOL, "use");
                cur = tr.state;
                if (collect) {
                  for (const v of tr.violations) recordDiag(v.resourceId, v.message, range);
                }
              }
            }
          }
        }

        return cur;
      };

      // Worklist fixpoint over CFG
      let changed = true;
      let iter = 0;
      while (changed && iter++ < cfg.blocks.size * 4 + 4) {
        changed = false;
        for (const bId of rpo) {
          const block = cfg.getBlock(bId);
          if (!block) continue;
          let s = bId === cfg.entryBlockId ? entryState : domain.bottom();
          for (const predId of block.predecessors) {
            const pOut = outStates.get(predId);
            if (pOut) s = domain.join(s, pOut);
          }
          inStates.set(bId, s);

          let cur = s;
          if (!domain.isBottom(cur)) {
            for (const inst of block.instructions) {
              cur = applyInstruction(
                cur,
                inst.op,
                typeof inst.metadata?.["rawText"] === "string" ? inst.metadata["rawText"] : "",
                inst.targetVar,
                inst.operands,
                inst.startOffset,
                inst.endOffset,
                false,
              );
            }
          }
          const prevOut = outStates.get(bId)!;
          if (!domain.equals(cur, prevOut)) {
            outStates.set(bId, cur);
            changed = true;
          }
        }
      }

      // Final diagnostic collection pass at fixpoint
      for (const bId of rpo) {
        const block = cfg.getBlock(bId);
        if (!block) continue;
        let cur = inStates.get(bId) ?? domain.bottom();
        if (domain.isBottom(cur)) continue;
        for (const inst of block.instructions) {
          cur = applyInstruction(
            cur,
            inst.op,
            typeof inst.metadata?.["rawText"] === "string" ? inst.metadata["rawText"] : "",
            inst.targetVar,
            inst.operands,
            inst.startOffset,
            inst.endOffset,
            true,
          );
        }
      }

      // Check scope exit leaks (excluding `output` handles returned to caller and `input` handles owned by caller)
      for (const exitId of cfg.exitBlockIds) {
        const exitIn = inStates.get(exitId);
        if (!exitIn || domain.isBottom(exitIn)) continue;
        let checkState = exitIn;
        for (const [hName, decl] of handleVars) {
          if (decl.isOutput || decl.isInput) {
            const res = checkState.getResource(hName);
            if (res && res.states.has("Constructed")) {
              checkState = domain.transition(checkState, hName, EXTERNAL_OBJECT_PROTOCOL, "return_handle").state;
            }
          }
        }
        const leaks = domain.checkScopeExit(checkState);
        for (const leak of leaks) {
          recordDiag(leak.resourceId, leak.message, getRangeForVar(leak.resourceId));
        }
      }
    } else {
      // Model/block without algorithm section: check declaration construction + `when terminal()` destructor
      let state = domain.empty();
      for (const [hName, decl] of handleVars) {
        const hasCtor = Boolean(
          decl.bindingExpr && isConstructorCall(decl.bindingExpr.split("(")[0]?.trim() ?? "", decl.typeName),
        );
        state = domain.initResource(state, hName, EXTERNAL_OBJECT_PROTOCOL, [
          hasCtor ? "Constructed" : "Uninitialized",
        ]);
      }
      for (const sec of cls.equationSections) {
        const secText = masked.slice(sec.headerEndOffset, sec.endOffset);
        const calls = extractCallExprsFromText(secText);
        for (const c of calls) {
          if (isDestructorCall(c.fn)) {
            for (const a of c.args) {
              const argId = a.trim();
              if (handleVars.has(argId)) {
                const tr = domain.transition(state, argId, EXTERNAL_OBJECT_PROTOCOL, "destroy");
                state = tr.state;
                for (const v of tr.violations) {
                  diags.push(
                    emitDiag(ModelicaErrorCode.FORMAL_EXTERNAL_OBJECT_TYPESTATE, getRangeForVar(v.resourceId), [
                      v.resourceId,
                      v.message,
                    ]),
                  );
                }
              }
            }
          } else if (!isConstructorCall(c.fn)) {
            for (const a of c.args) {
              const argId = a.trim();
              if (handleVars.has(argId)) {
                const tr = domain.transition(state, argId, EXTERNAL_OBJECT_PROTOCOL, "use");
                state = tr.state;
                for (const v of tr.violations) {
                  diags.push(
                    emitDiag(ModelicaErrorCode.FORMAL_EXTERNAL_OBJECT_TYPESTATE, getRangeForVar(v.resourceId), [
                      v.resourceId,
                      v.message,
                    ]),
                  );
                }
              }
            }
          }
        }
      }
      const leaks = domain.checkScopeExit(state);
      for (const leak of leaks) {
        const decl = handleVars.get(leak.resourceId);
        if (decl?.isInput || decl?.isOutput) continue;
        diags.push(
          emitDiag(ModelicaErrorCode.FORMAL_EXTERNAL_OBJECT_TYPESTATE, getRangeForVar(leak.resourceId), [
            leak.resourceId,
            leak.message,
          ]),
        );
      }
    }
  }

  return diags;
}

// =============================================================================
// M7814: TaintDomain + BindCVerifier — Untrusted Input to Array / External "C"
// =============================================================================

function evalExprTaint(ast: ExprAst, env: TaintEnv, domain: TaintDomain): TaintValue {
  switch (ast.kind) {
    case "num":
    case "bool":
      return TaintValue.CLEAN;
    case "var":
      return env.get(ast.name);
    case "unary":
      return evalExprTaint(ast.arg, env, domain);
    case "binary":
      return domain.propagate([evalExprTaint(ast.left, env, domain), evalExprTaint(ast.right, env, domain)]);
    case "call": {
      const fn = ast.fn.split(".").pop() ?? ast.fn;
      // Intrinsic `size(arr, dim)` returns the declared array dimension, not untrusted scalar input
      if (fn === "size") {
        return TaintValue.CLEAN;
      }
      // Clamping/sanitizing pattern: min(max(x, lo), hi) or max(lo, min(x, hi)) or clamp(x, lo, hi)
      if (fn === "clamp" && ast.args.length >= 3) {
        return TaintValue.CLEAN;
      }
      if ((fn === "min" || fn === "max") && ast.args.length === 2) {
        const innerCall = ast.args.find(
          (a) => a.kind === "call" && ((a.fn === "min" && fn === "max") || (a.fn === "max" && fn === "min")),
        );
        if (innerCall) return TaintValue.CLEAN;
      }
      return domain.propagate(ast.args.map((a) => evalExprTaint(a, env, domain)));
    }
    case "subscript":
      return domain.propagate([env.get(ast.base), ...ast.indices.map((idx) => evalExprTaint(idx, env, domain))]);
    case "ifElse":
      return domain.propagate([evalExprTaint(ast.thenExpr, env, domain), evalExprTaint(ast.elseExpr, env, domain)]);
    default:
      return TaintValue.CLEAN;
  }
}

function collectBoundsSanitizedVars(condExpr: string): Set<string> {
  const sanitized = new Set<string>();
  // Match two-sided bounds check: `x >= lo and x <= hi` or `lo <= x and x <= hi` or `x >= lo and hi >= x`
  const varsInCond = new Set<string>();
  const ast = parseExpressionAst(condExpr);
  collectAstVars(ast, varsInCond);
  for (const v of varsInCond) {
    const hasLower =
      new RegExp(`\\b${v}\\s*(?:>=|>)\\s*[^\\s)]+`).test(condExpr) ||
      new RegExp(`[^\\s(]+\\s*(?:<=|<)\\s*${v}\\b`).test(condExpr);
    const hasUpper =
      new RegExp(`\\b${v}\\s*(?:<=|<)\\s*[^\\s)]+`).test(condExpr) ||
      new RegExp(`[^\\s(]+\\s*(?:>=|>)\\s*${v}\\b`).test(condExpr);
    if (hasLower && hasUpper) {
      sanitized.add(v);
    }
  }
  return sanitized;
}

function collectSubscriptsFromAst(ast: ExprAst | null, out: Array<{ base: string; indices: ExprAst[] }>): void {
  if (!ast) return;
  if (ast.kind === "subscript") {
    out.push({ base: ast.base, indices: ast.indices });
  }
  switch (ast.kind) {
    case "unary":
      collectSubscriptsFromAst(ast.arg, out);
      break;
    case "binary":
      collectSubscriptsFromAst(ast.left, out);
      collectSubscriptsFromAst(ast.right, out);
      break;
    case "call":
      for (const a of ast.args) collectSubscriptsFromAst(a, out);
      break;
    case "subscript":
      for (const idx of ast.indices) collectSubscriptsFromAst(idx, out);
      break;
    case "ifElse":
      collectSubscriptsFromAst(ast.cond, out);
      collectSubscriptsFromAst(ast.thenExpr, out);
      collectSubscriptsFromAst(ast.elseExpr, out);
      break;
  }
}

/**
 * M7814: Uses `TaintDomain` + `verifyBindCBoundary` / `verifyFfiBoundaryContract` to detect
 * untrusted `input` values flowing into array subscripts or `external "C"` pointer/size arguments
 * without bounds clamping.
 */
export function verifyModelicaExternalTaintOverflow(
  source: string,
  _arena?: DAEBuilder | null,
  className?: string,
): ModelicaDiagnostic[] {
  const { lineStarts, masked, classes } = extractClassesFromSource(source, className);
  const diags: ModelicaDiagnostic[] = [];
  const domain = new TaintDomain();

  // Index external "C" wrapper functions in the file for interprocedural call checking
  const externalFunctions = new Map<string, ParsedClassInfo>();
  for (const c of classes) {
    if (c.externalClauses.some((e) => /^\s*c\s*$/i.test(e.language))) {
      externalFunctions.set(c.name, c);
    }
  }

  for (const cls of classes) {
    const inputVars = cls.vars.filter((v) => v.isInput);
    if (inputVars.length === 0 && cls.externalClauses.length === 0) continue;

    let initEnv = TaintEnv.empty();
    for (const inp of inputVars) {
      const hasExplicitBounds = inp.min !== undefined && inp.max !== undefined;
      const isFixedSizeArray = inp.arrayDims.length > 0 && inp.arrayDims.every((d) => d.trim() !== ":");
      if (!hasExplicitBounds && !isFixedSizeArray) {
        initEnv = domain.taint(initEnv, inp.name, `input:${inp.name}`);
      }
    }

    const seenFindings = new Set<string>();
    const emitTaintDiag = (targetName: string, detail: string, range: Range | null): void => {
      const key = `${targetName}|${detail}|${range?.startPosition.row ?? -1}`;
      if (seenFindings.has(key)) return;
      seenFindings.add(key);
      diags.push(emitDiag(ModelicaErrorCode.FORMAL_EXTERNAL_TAINT_OVERFLOW, range, [targetName, detail]));
    };

    const checkExternalCallArgs = (
      calleeName: string,
      callArgs: readonly string[],
      argDecls: readonly (ParsedVarDecl | undefined)[],
      env: TaintEnv,
      range: Range | null,
    ): void => {
      const hasArrayOrPointerOrSize = argDecls.some((d, idx) => {
        const raw = callArgs[idx] ?? "";
        const isArr = Boolean(d && d.arrayDims.length > 0);
        const isIntSize = Boolean(d?.isInteger) || /(?:size|len|count|ptr|buf|idx|n)\b/i.test(raw);
        return isArr || isIntSize;
      });
      if (!hasArrayOrPointerOrSize) return;

      for (let i = 0; i < callArgs.length; i++) {
        const rawArg = callArgs[i]!;
        const argAst = parseExpressionAst(rawArg);
        const tVal = argAst ? evalExprTaint(argAst, env, domain) : TaintValue.CLEAN;
        const decl = argDecls[i];
        const isPtrOrSize =
          Boolean(decl && decl.arrayDims.length > 0) ||
          Boolean(decl?.isInteger) ||
          /(?:size|len|count|ptr|buf|idx|n)\b/i.test(rawArg);
        if (tVal.isTainted() && isPtrOrSize) {
          const sources = Array.from(tVal.sources).join(", ");
          emitTaintDiag(
            calleeName,
            `tainted argument '${rawArg.trim()}' (source: ${sources}) passed to external "C" pointer/size parameter without bounds clamping`,
            range,
          );
        }
      }
    };

    const checkSubscriptsInExpr = (exprText: string, env: TaintEnv, range: Range | null): void => {
      const ast = parseExpressionAst(exprText);
      const subs: Array<{ base: string; indices: ExprAst[] }> = [];
      collectSubscriptsFromAst(ast, subs);
      for (const s of subs) {
        for (const idxAst of s.indices) {
          const tVal = evalExprTaint(idxAst, env, domain);
          if (tVal.isTainted()) {
            const sources = Array.from(tVal.sources).join(", ");
            emitTaintDiag(
              s.base,
              `unclamped tainted value from '${sources}' flows into array subscript '${s.base}[...]'`,
              range,
            );
          }
        }
      }

      // Check calls to external "C" wrapper functions inside expression
      for (const c of extractCallExprsFromText(exprText)) {
        const extTarget = externalFunctions.get(c.fn);
        if (extTarget) {
          const targetInputs = extTarget.vars.filter((v) => v.isInput);
          const argDecls = c.args.map((_, idx) => targetInputs[idx]);
          checkExternalCallArgs(c.fn, c.args, argDecls, env, range);
        }
      }
    };

    // Walk algorithm statements with TaintDomain
    const walkStmts = (stmts: readonly ModelicaStatement[], env: TaintEnv): TaintEnv => {
      let cur = env;
      for (const st of stmts) {
        const range =
          st.startOffset !== undefined && st.endOffset !== undefined
            ? offsetToRange(lineStarts, st.startOffset, st.endOffset)
            : null;

        if (st.kind === "assignment") {
          const target = st.targetVar?.trim() ?? "";
          if (target.includes("[")) {
            checkSubscriptsInExpr(target, cur, range);
          }
          if (st.valExpr) {
            checkSubscriptsInExpr(st.valExpr, cur, range);
            const valAst = parseExpressionAst(st.valExpr);
            const tVal = valAst ? evalExprTaint(valAst, cur, domain) : TaintValue.CLEAN;
            const baseTarget = target.split("[")[0]!.trim();
            if (baseTarget) {
              cur = cur.set(baseTarget, tVal);
            }
          }
        } else if (st.kind === "call") {
          const fn = st.callFn?.split(".").pop() ?? st.callFn ?? "";
          if (fn === "assert" && st.callArgs?.[0]) {
            for (const sVar of collectBoundsSanitizedVars(st.callArgs[0])) {
              cur = domain.sanitize(cur, sVar);
            }
          }
          for (const arg of st.callArgs ?? []) {
            checkSubscriptsInExpr(arg, cur, range);
          }
          const extTarget = st.callFn ? externalFunctions.get(st.callFn) : undefined;
          if (extTarget && st.callArgs) {
            const targetInputs = extTarget.vars.filter((v) => v.isInput);
            checkExternalCallArgs(
              st.callFn!,
              st.callArgs,
              st.callArgs.map((_, i) => targetInputs[i]),
              cur,
              range,
            );
          }
        } else if (st.kind === "if") {
          const sanitized = st.condExpr ? collectBoundsSanitizedVars(st.condExpr) : new Set<string>();
          let thenEnv = cur.clone();
          for (const sv of sanitized) thenEnv = domain.sanitize(thenEnv, sv);
          thenEnv = walkStmts(st.thenStmts ?? [], thenEnv);

          let joined = thenEnv;
          for (const ei of st.elseIfs ?? []) {
            let eiEnv = cur.clone();
            for (const sv of collectBoundsSanitizedVars(ei.condExpr)) eiEnv = domain.sanitize(eiEnv, sv);
            eiEnv = walkStmts(ei.stmts, eiEnv);
            joined = domain.join(joined, eiEnv);
          }
          if (st.elseStmts) {
            const elseEnv = walkStmts(st.elseStmts, cur.clone());
            joined = domain.join(joined, elseEnv);
          } else {
            joined = domain.join(joined, cur);
          }
          cur = joined;
        } else if (st.kind === "for") {
          let bodyEnv = cur.clone();
          if (st.loopVar && st.rangeExpr) {
            const rAst = parseExpressionAst(st.rangeExpr);
            const rTaint = rAst ? evalExprTaint(rAst, cur, domain) : TaintValue.CLEAN;
            bodyEnv = bodyEnv.set(st.loopVar, rTaint);
          }
          bodyEnv = walkStmts(st.loopBody ?? [], bodyEnv);
          cur = domain.join(cur, bodyEnv);
        } else if (st.kind === "while") {
          let bodyEnv = cur.clone();
          const sanitized = st.condExpr ? collectBoundsSanitizedVars(st.condExpr) : new Set<string>();
          for (const sv of sanitized) bodyEnv = domain.sanitize(bodyEnv, sv);
          bodyEnv = walkStmts(st.whileBody ?? [], bodyEnv);
          cur = domain.widen(cur, bodyEnv);
        }
      }
      return cur;
    };

    let finalEnv = initEnv;
    for (const sec of cls.algorithmSections) {
      const stmts = sec.cstNode
        ? ModelicaCFGLowerer.extractStatementsFromCst(sec.cstNode, sec.startOffset)
        : ModelicaCFGLowerer.parseStatements(masked.slice(sec.startOffset, sec.endOffset), sec.startOffset);
      finalEnv = walkStmts(stmts, finalEnv);
    }

    // Check equation sections for tainted array subscripts (e.g., `y = table[idx];`)
    for (const sec of cls.equationSections) {
      const stmts = splitTopLevelStatements(source, masked, sec.headerEndOffset, sec.endOffset);
      for (const st of stmts) {
        const range = offsetToRange(lineStarts, st.startOffset, st.endOffset);
        checkSubscriptsInExpr(st.text, finalEnv, range);
      }
    }

    // Check `external "C"` boundaries using TaintDomain + BindCVerifier / FFI boundary verifier
    for (const ext of cls.externalClauses) {
      if (!/^\s*c\s*$/i.test(ext.language)) continue;
      const range = offsetToRange(lineStarts, ext.startOffset, ext.endOffset);

      const fParams: BindCParamSpec[] = [];
      const cParams: CParamSpec[] = [];
      const callerSummaryParams = [];
      const cCalleeSummaryParams = [];
      const callerCallArgs: FfiCallArgInfo[] = [];

      let hasArrayOrPointerOrSize = false;
      for (const rawArg of ext.args) {
        const trimmedRaw = rawArg.trim();
        const isSizeCall = /^size\s*\(/.test(trimmedRaw);
        const argName = trimmedRaw.replace(/\bsize\s*\(\s*([A-Za-z_]\w*)\s*,\s*\d+\s*\)/, "$1").trim();
        const decl = cls.varMap.get(argName);
        const isArr = !isSizeCall && Boolean(decl && decl.arrayDims.length > 0);
        const isSizeOrLenArg =
          !isSizeCall &&
          Boolean(decl?.isInteger) &&
          (/(?:size|len|count|num|idx|index|n)\b/i.test(argName) ||
            ext.args.some((oa) => {
              const od = cls.varMap.get(oa.trim());
              return Boolean(od && od.arrayDims.length > 0);
            }));
        if (isArr || isSizeOrLenArg) hasArrayOrPointerOrSize = true;

        const isInt = isSizeCall || Boolean(decl?.isInteger);
        fParams.push({
          name: argName,
          fortranType: isInt ? "INTEGER(C_INT)" : "REAL(C_DOUBLE)",
          isValue: !isArr,
          rank: isArr ? decl!.arrayDims.length : 0,
        });
        cParams.push({
          name: argName,
          cType: isArr ? (isInt ? "int *" : "double *") : isInt ? "int" : "double",
          isPointer: isArr,
          rank: isArr ? decl!.arrayDims.length : 0,
        });

        const dimNum = decl?.arrayDims[0] ? parseNumConst(decl.arrayDims[0]) : undefined;
        const argIv = isSizeCall
          ? new NumericalInterval(0, dimNum ?? 1e6)
          : decl && (decl.min !== undefined || decl.max !== undefined)
            ? new NumericalInterval(decl.min ?? -Infinity, decl.max ?? Infinity)
            : NumericalInterval.TOP;

        callerSummaryParams.push({
          name: argName,
          index: callerSummaryParams.length,
          requiresNonNull: true,
          requiredInterval: argIv,
          requiredMinArraySize: dimNum,
        });
        cCalleeSummaryParams.push({
          name: argName,
          index: cCalleeSummaryParams.length,
          requiresNonNull: isArr,
          requiredInterval: isSizeOrLenArg ? new NumericalInterval(0, 1e6) : undefined,
          requiredMinArraySize: isArr ? 1 : undefined,
        });
        callerCallArgs.push({
          interval: argIv,
          canBeNull: false,
          arraySize: dimNum,
        });
      }

      const routineSpec: BindCRoutineSpec = {
        fortranName: cls.name,
        bindCName: ext.callee,
        isFunction: Boolean(ext.lhs),
        returnType: ext.lhs ? "REAL(C_DOUBLE)" : undefined,
        params: fParams,
      };
      const cProtoSpec: CPrototypeSpec = {
        name: ext.callee,
        returnType: ext.lhs ? "double" : "void",
        params: cParams,
      };
      const fReg = new FunctionSummaryRegistry();
      fReg.register({
        name: cls.name,
        language: "fortran",
        params: callerSummaryParams,
      });
      const cReg = new FunctionSummaryRegistry();
      cReg.register({
        name: ext.callee,
        language: "c",
        params: cCalleeSummaryParams,
      });

      const bindDiags = verifyBindCBoundary([routineSpec], [cProtoSpec], {
        fortranSummaries: fReg,
        cSummaries: cReg,
      });
      const ffiSummary = cReg.get(ext.callee);
      const ffiViolations = ffiSummary ? verifyFfiBoundaryContract("modelica", ffiSummary, callerCallArgs) : [];

      for (const bd of bindDiags) {
        if (
          bd.code === "BIND_C_SUMMARY_INTERVAL_VIOLATION" ||
          bd.code === "BIND_C_SUMMARY_ARRAY_SIZE_VIOLATION" ||
          bd.code === "BIND_C_ARRAY_LAYOUT_HAZARD"
        ) {
          emitTaintDiag(ext.callee, bd.message.replace(/\.$/, ""), range);
        }
      }
      for (const fv of ffiViolations) {
        if (fv.code !== "FFI_INDEX_BASE_HAZARD") {
          emitTaintDiag(ext.callee, fv.message.replace(/\.$/, ""), range);
        }
      }

      if (hasArrayOrPointerOrSize) {
        const argDecls = ext.args.map((a) => cls.varMap.get(a.trim()));
        checkExternalCallArgs(ext.callee, ext.args, argDecls, finalEnv, range);
      }
    }
  }

  return diags;
}

// =============================================================================
// M7815: ArraySegmentState — Symbolic & Concrete Array Slice Coverage
// =============================================================================

interface SymbolicEndpoint {
  base: string; // "" for pure constant, otherwise parameter name e.g. "k", "n", "m"
  offset: number;
}

function exprAstToSymbolicEndpoint(ast: ExprAst, paramConsts: ReadonlyMap<string, number>): SymbolicEndpoint | null {
  if (ast.kind === "num" && Number.isInteger(ast.value)) {
    return { base: "", offset: ast.value };
  }
  if (ast.kind === "unary" && ast.op === "-" && ast.arg.kind === "num" && Number.isInteger(ast.arg.value)) {
    return { base: "", offset: -ast.arg.value };
  }
  if (ast.kind === "var") {
    const pv = paramConsts.get(ast.name);
    if (pv !== undefined && Number.isInteger(pv)) return { base: "", offset: pv };
    return { base: ast.name, offset: 0 };
  }
  if (ast.kind === "binary" && (ast.op === "+" || ast.op === "-")) {
    const l = parseSymbolicEndpointRaw(ast.left);
    const r = parseSymbolicEndpointRaw(ast.right);
    if (l && r) {
      if (l.base === "" && r.base === "") {
        return { base: "", offset: ast.op === "+" ? l.offset + r.offset : l.offset - r.offset };
      }
      if (r.base === "" && l.base !== "") {
        const pv = paramConsts.get(l.base);
        const off = ast.op === "+" ? l.offset + r.offset : l.offset - r.offset;
        return pv !== undefined ? { base: "", offset: pv + off } : { base: l.base, offset: off };
      }
      if (l.base === "" && r.base !== "" && ast.op === "+") {
        const pv = paramConsts.get(r.base);
        const off = l.offset + r.offset;
        return pv !== undefined ? { base: "", offset: pv + off } : { base: r.base, offset: off };
      }
    }
  }
  return null;
}

function parseSymbolicEndpoint(expr: string, paramConsts: ReadonlyMap<string, number>): SymbolicEndpoint | null {
  const ast = parseExpressionAst(expr);
  if (!ast) return null;
  return exprAstToSymbolicEndpoint(ast, paramConsts);
}

function parseSymbolicEndpointRaw(ast: ExprAst): SymbolicEndpoint | null {
  if (ast.kind === "num" && Number.isInteger(ast.value)) return { base: "", offset: ast.value };
  if (ast.kind === "var") return { base: ast.name, offset: 0 };
  return null;
}

function formatEndpoint(ep: SymbolicEndpoint): string {
  if (ep.base === "") return String(ep.offset);
  if (ep.offset === 0) return ep.base;
  return ep.offset > 0 ? `${ep.base}+${ep.offset}` : `${ep.base}${ep.offset}`;
}

interface ArraySliceRecord {
  arrayName: string;
  start: SymbolicEndpoint;
  end: SymbolicEndpoint;
  range: Range | null;
}

/**
 * M7815: Uses `ArraySegmentState` on `for`-loop and slice array assignments/equations
 * (`x[1:k]`, `x[k+1:n]`, `x[1:m]`) to detect uninitialized array gaps or overlapping double-definitions.
 */
export function verifyModelicaArraySegmentCoverage(
  source: string,
  arena?: DAEBuilder | null,
  className?: string,
): ModelicaDiagnostic[] {
  const { lineStarts, masked, classes } = extractClassesFromSource(source, className);
  const diags: ModelicaDiagnostic[] = [];

  for (const cls of classes) {
    const paramConsts = new Map<string, number>();
    for (const v of cls.vars) {
      if (
        (v.isParameter || v.isConstant) &&
        v.isInteger &&
        v.bindingNum !== undefined &&
        Number.isInteger(v.bindingNum)
      ) {
        paramConsts.set(v.name, v.bindingNum);
      }
    }
    if (arena) {
      for (let i = 0; i < (arena.varCount ?? 0); i++) {
        const vn = arena.getVarName(i);
        const vv = arena.getVarVariability(i);
        const sv = arena.getVarStartValue(i);
        if ((vv === Variability.Parameter || vv === Variability.Constant) && Number.isInteger(sv)) {
          if (!paramConsts.has(vn)) paramConsts.set(vn, sv);
        }
      }
    }

    const arrays = new Map<string, { dimExpr: string; dimEnd: SymbolicEndpoint; segmentState: ArraySegmentState }>();
    for (const v of cls.vars) {
      if (v.arrayDims.length === 1) {
        const dimExpr = v.arrayDims[0]!;
        const ep = parseSymbolicEndpoint(dimExpr, paramConsts);
        if (ep) {
          const lenIv =
            ep.base === "" ? new NumericalInterval(ep.offset, ep.offset) : new NumericalInterval(1, Infinity);
          arrays.set(v.name, {
            dimExpr,
            dimEnd: ep,
            segmentState: new ArraySegmentState(lenIv),
          });
        }
      }
    }
    if (arrays.size === 0) continue;

    const slicesByArray = new Map<string, ArraySliceRecord[]>();
    const addSlice = (arrName: string, start: SymbolicEndpoint, end: SymbolicEndpoint, range: Range | null): void => {
      if (!arrays.has(arrName)) return;
      let list = slicesByArray.get(arrName);
      if (!list) {
        list = [];
        slicesByArray.set(arrName, list);
      }
      list.push({ arrayName: arrName, start, end, range });
    };

    const collectSlicesFromText = (
      lhsText: string,
      range: Range | null,
      loopMap: Map<string, { start: SymbolicEndpoint; end: SymbolicEndpoint }>,
    ): void => {
      const ast = parseExpressionAst(lhsText);
      if (!ast || ast.kind !== "subscript" || ast.indices.length !== 1) return;
      const idxAst = ast.indices[0]!;
      if (idxAst.kind === "range") {
        const start = exprAstToSymbolicEndpoint(idxAst.start, paramConsts);
        const end = exprAstToSymbolicEndpoint(idxAst.end, paramConsts);
        if (start && end) addSlice(ast.base, start, end, range);
      } else if (idxAst.kind === "var") {
        const loopBounds = loopMap.get(idxAst.name);
        if (loopBounds) {
          addSlice(ast.base, loopBounds.start, loopBounds.end, range);
        } else {
          const ep = parseSymbolicEndpoint(idxAst.name, paramConsts);
          if (ep) addSlice(ast.base, ep, ep, range);
        }
      } else if (idxAst.kind === "num" && Number.isInteger(idxAst.value)) {
        const ep: SymbolicEndpoint = { base: "", offset: idxAst.value };
        addSlice(ast.base, ep, ep, range);
      } else if (idxAst.kind === "binary" && (idxAst.op === "+" || idxAst.op === "-")) {
        // e.g. x[i + 1] inside `for i in lo:hi`
        const sign = idxAst.op === "+" ? 1 : -1;
        if (idxAst.left.kind === "var" && idxAst.right.kind === "num" && Number.isInteger(idxAst.right.value)) {
          const lb = loopMap.get(idxAst.left.name);
          if (lb) {
            const delta = sign * idxAst.right.value;
            addSlice(
              ast.base,
              { base: lb.start.base, offset: lb.start.offset + delta },
              { base: lb.end.base, offset: lb.end.offset + delta },
              range,
            );
          }
        }
      }
    };

    // Scan equation sections (including `for` equations and slice equations `x[1:k] = ...`)
    const scanEquationBlock = (
      text: string,
      maskedText: string,
      baseOffset: number,
      loopMap: Map<string, { start: SymbolicEndpoint; end: SymbolicEndpoint }>,
    ): void => {
      const stmts = splitTopLevelStatements(text, maskedText, 0, text.length);
      for (const st of stmts) {
        const range = offsetToRange(lineStarts, baseOffset + st.startOffset, baseOffset + st.endOffset);
        const forM = /^\s*for\s+([A-Za-z_]\w*)\s+in\s+([^\n]+?)\s+loop\b/.exec(st.masked);
        if (forM) {
          const loopVar = forM[1]!;
          const rangeParts = forM[2]!.split(":");
          const bodyStart = forM[0].length;
          const endForIdx = st.masked.lastIndexOf("end");
          const bodyEnd = endForIdx > bodyStart ? endForIdx : st.text.length;
          if (rangeParts.length === 2) {
            const sEp = parseSymbolicEndpoint(rangeParts[0]!, paramConsts);
            const eEp = parseSymbolicEndpoint(rangeParts[1]!, paramConsts);
            if (sEp && eEp) {
              const nextMap = new Map(loopMap);
              nextMap.set(loopVar, { start: sEp, end: eEp });
              scanEquationBlock(
                st.text.slice(bodyStart, bodyEnd),
                st.masked.slice(bodyStart, bodyEnd),
                baseOffset + st.startOffset + bodyStart,
                nextMap,
              );
            }
          }
          continue;
        }
        const pair = splitEquationPair(st.text, st.masked);
        if (pair) {
          collectSlicesFromText(pair.lhs, range, loopMap);
        }
      }
    };

    for (const sec of cls.equationSections) {
      if (sec.kind === "initial_equation") continue;
      scanEquationBlock(
        source.slice(sec.headerEndOffset, sec.endOffset),
        masked.slice(sec.headerEndOffset, sec.endOffset),
        sec.headerEndOffset,
        new Map(),
      );
    }

    // Scan algorithm sections
    const scanAlgStmts = (
      stmts: readonly ModelicaStatement[],
      loopMap: Map<string, { start: SymbolicEndpoint; end: SymbolicEndpoint }>,
    ): void => {
      for (const st of stmts) {
        const range =
          st.startOffset !== undefined && st.endOffset !== undefined
            ? offsetToRange(lineStarts, st.startOffset, st.endOffset)
            : null;
        if (st.kind === "assignment" && st.targetVar) {
          collectSlicesFromText(st.targetVar, range, loopMap);
        } else if (st.kind === "for" && st.loopVar && st.rangeExpr) {
          const parts = st.rangeExpr.split(":");
          if (parts.length === 2) {
            const sEp = parseSymbolicEndpoint(parts[0]!, paramConsts);
            const eEp = parseSymbolicEndpoint(parts[1]!, paramConsts);
            if (sEp && eEp) {
              const nextMap = new Map(loopMap);
              nextMap.set(st.loopVar, { start: sEp, end: eEp });
              scanAlgStmts(st.loopBody ?? [], nextMap);
              continue;
            }
          }
          scanAlgStmts(st.loopBody ?? [], loopMap);
        } else if (st.kind === "if") {
          scanAlgStmts(st.thenStmts ?? [], loopMap);
          for (const ei of st.elseIfs ?? []) scanAlgStmts(ei.stmts, loopMap);
          if (st.elseStmts) scanAlgStmts(st.elseStmts, loopMap);
        }
      }
    };

    for (const sec of cls.algorithmSections) {
      const stmts = sec.cstNode
        ? ModelicaCFGLowerer.extractStatementsFromCst(sec.cstNode, sec.startOffset)
        : ModelicaCFGLowerer.parseStatements(masked.slice(sec.startOffset, sec.endOffset), sec.startOffset);
      scanAlgStmts(stmts, new Map());
    }

    // Verify each array that received slice/loop assignments using ArraySegmentState
    for (const [arrName, slices] of slicesByArray) {
      const arrInfo = arrays.get(arrName)!;
      let segState = arrInfo.segmentState;

      // Exercise ArraySegmentState bounds checking & segment partitioning
      for (const sl of slices) {
        if (sl.start.base === "" && sl.end.base === "") {
          const iv = new NumericalInterval(sl.start.offset, sl.end.offset);
          const chk = segState.checkInBounds(iv);
          segState = segState.updateElement(iv);
          if (chk.inBounds === "out_of_bounds") {
            diags.push(
              emitDiag(ModelicaErrorCode.FORMAL_ARRAY_SEGMENT_GAP, sl.range, [
                arrName,
                `array slice ${arrName}[${formatEndpoint(sl.start)}:${formatEndpoint(sl.end)}] exceeds declared bounds [1:${arrInfo.dimExpr}]`,
              ]),
            );
          }
        }
      }

      // Check concrete segments if all endpoints & array dimension are concrete integers
      const allConcrete = arrInfo.dimEnd.base === "" && slices.every((s) => s.start.base === "" && s.end.base === "");

      if (allConcrete) {
        const N = arrInfo.dimEnd.offset;
        const intervals = slices
          .map((s) => ({ lo: s.start.offset, hi: s.end.offset, sl: s }))
          .filter((x) => x.lo <= x.hi)
          .sort((a, b) => a.lo - b.lo || a.hi - b.hi);

        // 1. Overlapping double-definitions
        for (let i = 0; i < intervals.length; i++) {
          for (let j = i + 1; j < intervals.length; j++) {
            const a = intervals[i]!;
            const b = intervals[j]!;
            const inter = new NumericalInterval(a.lo, a.hi).meet(new NumericalInterval(b.lo, b.hi));
            if (!inter.isBottom()) {
              diags.push(
                emitDiag(ModelicaErrorCode.FORMAL_ARRAY_SEGMENT_GAP, b.sl.range, [
                  arrName,
                  `overlapping double-definition across segments [${a.lo}:${a.hi}] and [${b.lo}:${b.hi}] on indices [${inter.low}:${inter.high}]`,
                ]),
              );
            }
          }
        }

        // 2. Uninitialized gaps in [1, N]
        let coveredUpTo = 0;
        const gaps: string[] = [];
        for (const iv of intervals) {
          if (iv.lo > coveredUpTo + 1) {
            const gLo = Math.max(1, coveredUpTo + 1);
            const gHi = Math.min(N, iv.lo - 1);
            if (gLo <= gHi) gaps.push(gLo === gHi ? `${gLo}` : `${gLo}:${gHi}`);
          }
          coveredUpTo = Math.max(coveredUpTo, iv.hi);
        }
        if (coveredUpTo < N) {
          const gLo = Math.max(1, coveredUpTo + 1);
          gaps.push(gLo === N ? `${gLo}` : `${gLo}:${N}`);
        }
        if (gaps.length > 0) {
          const decl = cls.varMap.get(arrName);
          const declRange = decl ? offsetToRange(lineStarts, decl.startOffset, decl.endOffset) : null;
          diags.push(
            emitDiag(ModelicaErrorCode.FORMAL_ARRAY_SEGMENT_GAP, declRange, [
              arrName,
              `uninitialized array segment gap at index range [${gaps.join(", ")}] out of [1:${N}]`,
            ]),
          );
        }
      } else {
        // Symbolic segment partition verification (e.g., `x[1:k]` + `x[k+1:n]` vs `x[1:k]` + `x[k:n]` or `x[1:m]`)
        // Check symbolic overlaps and gaps
        const sorted = [...slices].sort((a, b) => {
          if (a.start.base === b.start.base) return a.start.offset - b.start.offset;
          if (a.start.base === "") return -1;
          if (b.start.base === "") return 1;
          return a.start.base.localeCompare(b.start.base);
        });

        for (let i = 0; i < sorted.length - 1; i++) {
          const cur = sorted[i]!;
          const nxt = sorted[i + 1]!;
          if (cur.end.base === nxt.start.base) {
            const diff = nxt.start.offset - cur.end.offset;
            if (diff <= 0) {
              diags.push(
                emitDiag(ModelicaErrorCode.FORMAL_ARRAY_SEGMENT_GAP, nxt.range, [
                  arrName,
                  `overlapping symbolic segments [${formatEndpoint(cur.start)}:${formatEndpoint(cur.end)}] and [${formatEndpoint(nxt.start)}:${formatEndpoint(nxt.end)}]`,
                ]),
              );
            } else if (diff > 1) {
              diags.push(
                emitDiag(ModelicaErrorCode.FORMAL_ARRAY_SEGMENT_GAP, nxt.range, [
                  arrName,
                  `uninitialized symbolic gap between [${formatEndpoint(cur.start)}:${formatEndpoint(cur.end)}] and [${formatEndpoint(nxt.start)}:${formatEndpoint(nxt.end)}]`,
                ]),
              );
            }
          }
        }

        // Check head (starts at 1) and tail (ends at dimEnd)
        if (sorted.length > 0) {
          const first = sorted[0]!;
          if (first.start.base !== "" || first.start.offset > 1) {
            diags.push(
              emitDiag(ModelicaErrorCode.FORMAL_ARRAY_SEGMENT_GAP, first.range, [
                arrName,
                `uninitialized prefix before [${formatEndpoint(first.start)}:${formatEndpoint(first.end)}] (expected start at 1)`,
              ]),
            );
          }
          const last = sorted[sorted.length - 1]!;
          const tailMatches = last.end.base === arrInfo.dimEnd.base && last.end.offset >= arrInfo.dimEnd.offset;
          if (!tailMatches) {
            diags.push(
              emitDiag(ModelicaErrorCode.FORMAL_ARRAY_SEGMENT_GAP, last.range, [
                arrName,
                `symbolic slice [${formatEndpoint(last.start)}:${formatEndpoint(last.end)}] leaves uninitialized tail up to '${arrInfo.dimExpr}'`,
              ]),
            );
          }
        }
      }
    }
  }

  return diags;
}

// =============================================================================
// M7816: CongruenceDomain — Strided Loop Alignment & Unreachable Index Guards
// =============================================================================

function evalCongruenceAst(ast: ExprAst, env: CongruenceEnv, domain: CongruenceDomain): CongruenceValue {
  switch (ast.kind) {
    case "num":
      return Number.isInteger(ast.value) ? CongruenceValue.const(ast.value) : CongruenceValue.TOP;
    case "var":
      return env.get(ast.name);
    case "unary": {
      const v = evalCongruenceAst(ast.arg, env, domain);
      return ast.op === "-" ? v.neg() : v;
    }
    case "binary": {
      const l = evalCongruenceAst(ast.left, env, domain);
      const r = evalCongruenceAst(ast.right, env, domain);
      if (ast.op === "+") return l.add(r);
      if (ast.op === "-") return l.sub(r);
      if (ast.op === "*") return l.mul(r);
      return CongruenceValue.TOP;
    }
    case "call": {
      const fn = ast.fn.split(".").pop() ?? ast.fn;
      if ((fn === "mod" || fn === "rem") && ast.args.length === 2) {
        const l = evalCongruenceAst(ast.args[0]!, env, domain);
        const r = evalCongruenceAst(ast.args[1]!, env, domain);
        return l.rem(r);
      }
      return CongruenceValue.TOP;
    }
    default:
      return CongruenceValue.TOP;
  }
}

function checkCongruenceGuardSatisfiability(
  condText: string,
  env: CongruenceEnv,
  domain: CongruenceDomain,
): string | null {
  const ast = parseExpressionAst(condText);
  if (!ast) return null;

  const checkEqNode = (node: ExprAst): string | null => {
    if (node.kind === "binary" && node.op === "and") {
      return checkEqNode(node.left) ?? checkEqNode(node.right);
    }
    if (node.kind === "binary" && node.op === "==") {
      const lv = evalCongruenceAst(node.left, env, domain);
      const rv = evalCongruenceAst(node.right, env, domain);
      const met = lv.meet(rv);
      if (met.isBottom()) {
        return `index guard '${condText.trim()}' is unreachable (${lv.toString()} ⊓ ${rv.toString()} = ⊥)`;
      }
      // Also check CongruenceDomain.assumeEqualConst when one side is var and other is constant
      if (node.left.kind === "var" && node.right.kind === "num" && Number.isInteger(node.right.value)) {
        const assumed = domain.assumeEqualConst(env, node.left.name, node.right.value);
        if (domain.isBottom(assumed)) {
          return `index guard '${condText.trim()}' is unreachable under congruence ${env.get(node.left.name).toString()}`;
        }
      }
    }
    return null;
  };

  return checkEqNode(ast);
}

/**
 * M7816: Uses `CongruenceDomain` on strided `for i in a:step:b` loops to detect
 * unreachable index guards (`if i == target`) or stride-misaligned boundaries.
 */
export function verifyModelicaLoopStrideCongruence(
  source: string,
  _arena?: DAEBuilder | null,
  className?: string,
): ModelicaDiagnostic[] {
  const { lineStarts, masked, classes } = extractClassesFromSource(source, className);
  const diags: ModelicaDiagnostic[] = [];
  const domain = new CongruenceDomain();

  for (const cls of classes) {
    const paramConsts = new Map<string, number>();
    let baseEnv = domain.top();
    for (const v of cls.vars) {
      if (
        (v.isParameter || v.isConstant) &&
        v.isInteger &&
        v.bindingNum !== undefined &&
        Number.isInteger(v.bindingNum)
      ) {
        paramConsts.set(v.name, v.bindingNum);
        baseEnv = domain.assignConst(baseEnv, v.name, v.bindingNum);
      }
    }

    const evalIntExpr = (expr: string): number | undefined => {
      const ast = parseExpressionAst(expr);
      if (!ast) return undefined;
      const v = evalNumericAst(ast, paramConsts);
      return Number.isFinite(v) && Number.isInteger(v) ? v : undefined;
    };

    const analyzeForLoop = (
      loopVar: string,
      rangeExpr: string,
      bodyStmts: readonly ModelicaStatement[],
      env: CongruenceEnv,
      range: Range | null,
    ): void => {
      const parts = rangeExpr.split(":").map((p) => p.trim());
      let loopEnv = env;

      if (parts.length === 3) {
        const startVal = evalIntExpr(parts[0]!);
        const stepVal = evalIntExpr(parts[1]!);
        const endVal = evalIntExpr(parts[2]!);
        if (startVal !== undefined && stepVal !== undefined && stepVal !== 0) {
          const absStep = Math.abs(stepVal);
          loopEnv = domain.assignCongruence(loopEnv, loopVar, absStep, startVal);
          const congVal = loopEnv.get(loopVar);

          if (absStep > 1 && endVal !== undefined) {
            if (!congVal.contains(endVal) || congVal.tightenInterval(endVal, endVal).isBottom()) {
              diags.push(
                emitDiag(ModelicaErrorCode.FORMAL_LOOP_STRIDE_CONGRUENCE, range, [
                  loopVar,
                  `loop upper bound ${endVal} is stride-misaligned with range ${parts[0]}:${parts[1]}:${parts[2]} (congruence ${congVal.toString()})`,
                ]),
              );
            }
          }
        }
      }

      const walkBody = (stmts: readonly ModelicaStatement[], curEnv: CongruenceEnv): CongruenceEnv => {
        let e = curEnv;
        for (const st of stmts) {
          const sRange =
            st.startOffset !== undefined && st.endOffset !== undefined
              ? offsetToRange(lineStarts, st.startOffset, st.endOffset)
              : range;
          if (st.kind === "assignment" && st.targetVar && st.valExpr) {
            const ast = parseExpressionAst(st.valExpr);
            if (ast) {
              const cv = evalCongruenceAst(ast, e, domain);
              e = e.set(st.targetVar.trim(), cv);
            }
          } else if (st.kind === "if") {
            if (st.condExpr) {
              const reason = checkCongruenceGuardSatisfiability(st.condExpr, e, domain);
              if (reason) {
                diags.push(emitDiag(ModelicaErrorCode.FORMAL_LOOP_STRIDE_CONGRUENCE, sRange, [loopVar, reason]));
              }
            }
            const thenOut = walkBody(st.thenStmts ?? [], e);
            let joined = thenOut;
            for (const ei of st.elseIfs ?? []) {
              const reason = checkCongruenceGuardSatisfiability(ei.condExpr, e, domain);
              if (reason) {
                diags.push(emitDiag(ModelicaErrorCode.FORMAL_LOOP_STRIDE_CONGRUENCE, sRange, [loopVar, reason]));
              }
              joined = domain.join(joined, walkBody(ei.stmts, e));
            }
            if (st.elseStmts) {
              joined = domain.join(joined, walkBody(st.elseStmts, e));
            } else {
              joined = domain.join(joined, e);
            }
            e = joined;
          } else if (st.kind === "for" && st.loopVar && st.rangeExpr) {
            analyzeForLoop(st.loopVar, st.rangeExpr, st.loopBody ?? [], e, sRange);
          }
        }
        return e;
      };

      walkBody(bodyStmts, loopEnv);
    };

    const scanStmts = (stmts: readonly ModelicaStatement[], env: CongruenceEnv): void => {
      let cur = env;
      for (const st of stmts) {
        const range =
          st.startOffset !== undefined && st.endOffset !== undefined
            ? offsetToRange(lineStarts, st.startOffset, st.endOffset)
            : null;
        if (st.kind === "for" && st.loopVar && st.rangeExpr) {
          analyzeForLoop(st.loopVar, st.rangeExpr, st.loopBody ?? [], cur, range);
        } else if (st.kind === "assignment" && st.targetVar && st.valExpr) {
          const ast = parseExpressionAst(st.valExpr);
          if (ast) cur = cur.set(st.targetVar.trim(), evalCongruenceAst(ast, cur, domain));
        } else if (st.kind === "if") {
          scanStmts(st.thenStmts ?? [], cur);
          for (const ei of st.elseIfs ?? []) scanStmts(ei.stmts, cur);
          if (st.elseStmts) scanStmts(st.elseStmts, cur);
        }
      }
    };

    for (const sec of cls.algorithmSections) {
      const stmts = sec.cstNode
        ? ModelicaCFGLowerer.extractStatementsFromCst(sec.cstNode, sec.startOffset)
        : ModelicaCFGLowerer.parseStatements(masked.slice(sec.startOffset, sec.endOffset), sec.startOffset);
      scanStmts(stmts, baseEnv);
    }

    // Also scan strided `for` in equation sections (including `if i == target then ...`)
    const scanEqSection = (text: string, maskedText: string, baseOffset: number): void => {
      const stmts = splitTopLevelStatements(text, maskedText, 0, text.length);
      for (const st of stmts) {
        const forM = /^\s*for\s+([A-Za-z_]\w*)\s+in\s+([^\n]+?)\s+loop\b/.exec(st.masked);
        if (forM) {
          const loopVar = forM[1]!;
          const rangeExpr = forM[2]!;
          const range = offsetToRange(lineStarts, baseOffset + st.startOffset, baseOffset + st.endOffset);
          const bodyStart = forM[0].length;
          const endForIdx = st.masked.lastIndexOf("end");
          const bodyEnd = endForIdx > bodyStart ? endForIdx : st.text.length;
          const bodyText = st.masked.slice(bodyStart, bodyEnd);
          const parsedBody = ModelicaCFGLowerer.parseStatements(bodyText, baseOffset + st.startOffset + bodyStart);
          analyzeForLoop(loopVar, rangeExpr, parsedBody, baseEnv, range);
        }
      }
    };

    for (const sec of cls.equationSections) {
      scanEqSection(
        source.slice(sec.headerEndOffset, sec.endOffset),
        masked.slice(sec.headerEndOffset, sec.endOffset),
        sec.headerEndOffset,
      );
    }
  }

  return diags;
}

// =============================================================================
// M7817: TvpiDomain — Weighted Two-Variable Linear Relation Invariants
// =============================================================================

const TVPI_ZERO_ANCHOR = "__TVPI_ZERO";

interface LinearForm {
  coeffs: Map<string, number>;
  constant: number;
}

function extractLinearForm(ast: ExprAst): LinearForm | null {
  switch (ast.kind) {
    case "num":
      return Number.isFinite(ast.value) ? { coeffs: new Map(), constant: ast.value } : null;
    case "var":
      return { coeffs: new Map([[ast.name, 1]]), constant: 0 };
    case "unary": {
      if (ast.op === "not") return null;
      const inner = extractLinearForm(ast.arg);
      if (!inner) return null;
      if (ast.op === "+") return inner;
      const coeffs = new Map<string, number>();
      for (const [k, v] of inner.coeffs) coeffs.set(k, -v);
      return { coeffs, constant: -inner.constant };
    }
    case "binary": {
      const l = extractLinearForm(ast.left);
      const r = extractLinearForm(ast.right);
      if (!l || !r) return null;
      if (ast.op === "+" || ast.op === "-") {
        const sign = ast.op === "+" ? 1 : -1;
        const coeffs = new Map(l.coeffs);
        for (const [k, v] of r.coeffs) {
          const next = (coeffs.get(k) ?? 0) + sign * v;
          if (Math.abs(next) < 1e-12) coeffs.delete(k);
          else coeffs.set(k, next);
        }
        return { coeffs, constant: l.constant + sign * r.constant };
      }
      if (ast.op === "*") {
        if (l.coeffs.size === 0) {
          const coeffs = new Map<string, number>();
          for (const [k, v] of r.coeffs) coeffs.set(k, l.constant * v);
          return { coeffs, constant: l.constant * r.constant };
        }
        if (r.coeffs.size === 0) {
          const coeffs = new Map<string, number>();
          for (const [k, v] of l.coeffs) coeffs.set(k, v * r.constant);
          return { coeffs, constant: l.constant * r.constant };
        }
        return null;
      }
      if (ast.op === "/" && r.coeffs.size === 0 && r.constant !== 0) {
        const coeffs = new Map<string, number>();
        for (const [k, v] of l.coeffs) coeffs.set(k, v / r.constant);
        return { coeffs, constant: l.constant / r.constant };
      }
      return null;
    }
    default:
      return null;
  }
}

function addLinearEqualityToTvpi(state: TvpiState, lhs: LinearForm, rhs: LinearForm): boolean {
  // Build lhs - rhs = 0  =>  sum(c_i * v_i) = c_rhs - c_lhs
  const diff = new Map<string, number>();
  for (const [k, v] of lhs.coeffs) diff.set(k, v);
  for (const [k, v] of rhs.coeffs) {
    const next = (diff.get(k) ?? 0) - v;
    if (Math.abs(next) < 1e-12) diff.delete(k);
    else diff.set(k, next);
  }
  const c = rhs.constant - lhs.constant;

  if (diff.size === 0) {
    return Math.abs(c) <= 1e-9;
  }
  if (diff.size === 1) {
    const first = Array.from(diff.entries())[0];
    if (!first) return true;
    const [v, a] = first;
    const ok1 = state.addInequality(v, TVPI_ZERO_ANCHOR, a, 0, c);
    const ok2 = ok1 && state.addInequality(v, TVPI_ZERO_ANCHOR, -a, 0, -c);
    return ok2;
  }
  if (diff.size === 2) {
    const entries = Array.from(diff.entries());
    const e1 = entries[0];
    const e2 = entries[1];
    if (!e1 || !e2) return true;
    const [v1, a] = e1;
    const [v2, b] = e2;
    const ok1 = state.addInequality(v1, v2, a, b, c);
    const ok2 = ok1 && state.addInequality(v1, v2, -a, -b, -c);
    return ok2;
  }
  return true;
}

function getTvpiPairWithUnaryBounds(
  state: TvpiState,
  v1: string,
  v2: string,
): { poly: TvpiPlanarPolygon; swapped: boolean } {
  const { poly, swapped } = state.getPolygon(v1, v2);
  const cloned = poly.clone();

  const injectUnary = (vName: string, isFirstInPair: boolean): void => {
    const { poly: uPoly, swapped: uSwap } = state.getPolygon(vName, TVPI_ZERO_ANCHOR);
    for (const con of uPoly.constraints) {
      const coeff = uSwap ? con.b : con.a;
      const otherCoeff = uSwap ? con.a : con.b;
      if (Math.abs(otherCoeff) > 1e-9 || Math.abs(coeff) < 1e-9) continue;
      if (isFirstInPair) cloned.addConstraint(coeff, 0, con.c);
      else cloned.addConstraint(0, coeff, con.c);
    }
  };

  injectUnary(v1, !swapped);
  injectUnary(v2, swapped);
  return { poly: cloned, swapped };
}

function getTvpiVarBounds(state: TvpiState, varName: string): { lo: number; hi: number } {
  const { poly, swapped } = state.getPolygon(varName, TVPI_ZERO_ANCHOR);
  const hi = poly.support(swapped ? 0 : 1, swapped ? 1 : 0);
  const negLo = poly.support(swapped ? 0 : -1, swapped ? -1 : 0);
  const lo = Number.isFinite(negLo) ? -negLo : -Infinity;
  return { lo, hi };
}

function evaluateLinearSupportOnTvpi(state: TvpiState, form: LinearForm): number {
  if (state.isBottomState) return -Infinity;
  if (form.coeffs.size === 0) return form.constant;
  if (form.coeffs.size === 1) {
    const first = Array.from(form.coeffs.entries())[0];
    if (!first) return form.constant;
    const [v, a] = first;
    const { poly, swapped } = state.getPolygon(v, TVPI_ZERO_ANCHOR);
    const sup = poly.support(swapped ? 0 : a, swapped ? a : 0);
    return Number.isFinite(sup) ? sup + form.constant : Infinity;
  }
  if (form.coeffs.size === 2) {
    const entries = Array.from(form.coeffs.entries());
    const e1 = entries[0];
    const e2 = entries[1];
    if (!e1 || !e2) return Infinity;
    const [v1, a] = e1;
    const [v2, b] = e2;
    const { poly, swapped } = getTvpiPairWithUnaryBounds(state, v1, v2);
    const sup = poly.support(swapped ? b : a, swapped ? a : b);
    return Number.isFinite(sup) ? sup + form.constant : Infinity;
  }
  return Infinity;
}

/**
 * M7817: Uses `TvpiDomain` to propagate weighted two-variable linear relations (`a*x + b*y <= c`)
 * across parameters/equations and flag violations against `assert` / `min`/`max` invariants.
 */
export function verifyModelicaTvpiInvariants(
  source: string,
  arena?: DAEBuilder | null,
  className?: string,
): ModelicaDiagnostic[] {
  const { lineStarts, masked, classes } = extractClassesFromSource(source, className);
  const diags: ModelicaDiagnostic[] = [];
  const tvpi = new TvpiDomain();

  for (const cls of classes) {
    if (cls.kind === "function" || cls.kind === "record" || cls.kind === "package") continue;

    // 1. Seed parameter & input bounds (and `min`/`max` on variables NOT defined by algebraic equations)
    let state = tvpi.top();
    const eqDefinedVars = new Set<string>();
    const eqList: Array<{ lhs: LinearForm; rhs: LinearForm; lhsName?: string; range: Range | null }> = [];
    const assertList: Array<{ condText: string; range: Range | null }> = [];

    for (const sec of cls.equationSections) {
      if (sec.kind === "initial_equation") continue;
      const stmts = splitTopLevelStatements(source, masked, sec.headerEndOffset, sec.endOffset);
      for (const st of stmts) {
        const range = offsetToRange(lineStarts, st.startOffset, st.endOffset);
        const assertM = /^\s*assert\s*\(([\s\S]+)\)\s*$/.exec(st.text);
        if (assertM) {
          const args = splitTopLevelCommas(assertM[1]!);
          if (args[0]) assertList.push({ condText: args[0], range });
          continue;
        }
        const pair = splitEquationPair(st.text, st.masked);
        if (!pair) continue;
        // Skip differential equations (`der(...)`)
        if (/\bder\s*\(/.test(pair.lhs) || /\bder\s*\(/.test(pair.rhs)) continue;
        const lAst = parseExpressionAst(pair.lhs);
        const rAst = parseExpressionAst(pair.rhs);
        if (!lAst || !rAst) continue;
        const lf = extractLinearForm(lAst);
        const rf = extractLinearForm(rAst);
        if (lf && rf) {
          const lhsName = lAst.kind === "var" ? lAst.name : undefined;
          if (lhsName) eqDefinedVars.add(lhsName);
          eqList.push({ lhs: lf, rhs: rf, ...(lhsName !== undefined ? { lhsName } : {}), range });
        }
      }
    }

    // Also scan `algorithm` sections for `assert(...)` and linear SSA assignments
    const ssaVersion = new Map<string, number>();
    const curSsaName = (v: string): string => {
      const ver = ssaVersion.get(v) ?? 0;
      return ver === 0 ? v : `${v}__ssa${ver}`;
    };
    const remapFormSsa = (f: LinearForm): LinearForm => {
      const coeffs = new Map<string, number>();
      for (const [k, val] of f.coeffs) coeffs.set(curSsaName(k), val);
      return { coeffs, constant: f.constant };
    };

    for (const sec of cls.algorithmSections) {
      const stmts = sec.cstNode
        ? ModelicaCFGLowerer.extractStatementsFromCst(sec.cstNode, sec.startOffset)
        : ModelicaCFGLowerer.parseStatements(masked.slice(sec.startOffset, sec.endOffset), sec.startOffset);
      for (const st of stmts) {
        const range =
          st.startOffset !== undefined && st.endOffset !== undefined
            ? offsetToRange(lineStarts, st.startOffset, st.endOffset)
            : null;
        if (st.kind === "call" && st.callFn?.split(".").pop() === "assert" && st.callArgs?.[0]) {
          assertList.push({ condText: st.callArgs[0], range });
        } else if (st.kind === "assignment" && st.targetVar && st.valExpr) {
          const rAst = parseExpressionAst(st.valExpr);
          const rf = rAst ? extractLinearForm(rAst) : null;
          if (rf) {
            const rhsSsa = remapFormSsa(rf);
            const tVar = st.targetVar.trim();
            ssaVersion.set(tVar, (ssaVersion.get(tVar) ?? 0) + 1);
            const lhsSsa: LinearForm = { coeffs: new Map([[curSsaName(tVar), 1]]), constant: 0 };
            eqList.push({ lhs: lhsSsa, rhs: rhsSsa, lhsName: tVar, range });
            eqDefinedVars.add(tVar);
          }
        }
      }
    }

    // Seed variable bounds into TVPI state
    for (const v of cls.vars) {
      if (!v.isReal && !v.isInteger) continue;
      if (v.bindingNum !== undefined) {
        state.addInequality(v.name, TVPI_ZERO_ANCHOR, 1, 0, v.bindingNum);
        state.addInequality(v.name, TVPI_ZERO_ANCHOR, -1, 0, -v.bindingNum);
      } else if (!eqDefinedVars.has(v.name)) {
        if (v.max !== undefined) state.addInequality(v.name, TVPI_ZERO_ANCHOR, 1, 0, v.max);
        if (v.min !== undefined) state.addInequality(v.name, TVPI_ZERO_ANCHOR, -1, 0, -v.min);
      }
    }
    if (arena) {
      for (let i = 0; i < (arena.varCount ?? 0); i++) {
        const vn = arena.getVarName(i);
        if (!vn || eqDefinedVars.has(vn)) continue;
        const vv = arena.getVarVariability(i);
        const sv = arena.getVarStartValue(i);
        if ((vv === Variability.Parameter || vv === Variability.Constant) && Number.isFinite(sv)) {
          state.addInequality(vn, TVPI_ZERO_ANCHOR, 1, 0, sv);
          state.addInequality(vn, TVPI_ZERO_ANCHOR, -1, 0, -sv);
        } else {
          const mn = getArenaNumericAttr(arena, i, "min");
          const mx = getArenaNumericAttr(arena, i, "max");
          if (mx !== undefined && Number.isFinite(mx) && mx < 1e300) {
            state.addInequality(vn, TVPI_ZERO_ANCHOR, 1, 0, mx);
          }
          if (mn !== undefined && Number.isFinite(mn) && mn > -1e300) {
            state.addInequality(vn, TVPI_ZERO_ANCHOR, -1, 0, -mn);
          }
        }
      }
    }

    // Propagate equations in TVPI network
    for (const eq of eqList) {
      const ok = addLinearEqualityToTvpi(state, eq.lhs, eq.rhs);
      if (!ok || tvpi.isBottom(state)) {
        diags.push(
          emitDiag(ModelicaErrorCode.FORMAL_TVPI_INVARIANT_VIOLATION, eq.range, [
            cls.name,
            "two-variable linear relation system became infeasible (⊥)",
          ]),
        );
        break;
      }
    }

    if (tvpi.isBottom(state)) continue;

    // 2. Check declared `min`/`max` invariants on algebraically defined variables
    for (const v of cls.vars) {
      if (!eqDefinedVars.has(v.name)) continue;
      if (v.min === undefined && v.max === undefined) continue;
      const { lo, hi } = getTvpiVarBounds(state, curSsaName(v.name));
      if (v.max !== undefined && Number.isFinite(hi) && hi > v.max + 1e-7) {
        diags.push(
          emitDiag(
            ModelicaErrorCode.FORMAL_TVPI_INVARIANT_VIOLATION,
            offsetToRange(lineStarts, v.startOffset, v.endOffset),
            [v.name, `TVPI-derived upper bound ${hi.toFixed(4)} exceeds declared max = ${v.max}`],
          ),
        );
      }
      if (v.min !== undefined && Number.isFinite(lo) && lo < v.min - 1e-7) {
        diags.push(
          emitDiag(
            ModelicaErrorCode.FORMAL_TVPI_INVARIANT_VIOLATION,
            offsetToRange(lineStarts, v.startOffset, v.endOffset),
            [v.name, `TVPI-derived lower bound ${lo.toFixed(4)} violates declared min = ${v.min}`],
          ),
        );
      }
    }

    // 3. Check `assert(a*x + b*y <= c, ...)` relational invariants against TVPI closure
    for (const aStmt of assertList) {
      const condAst = parseExpressionAst(aStmt.condText);
      if (!condAst || condAst.kind !== "binary") continue;
      const op = condAst.op;
      if (op !== "<=" && op !== "<" && op !== ">=" && op !== ">") continue;

      const lf = extractLinearForm(condAst.left);
      const rf = extractLinearForm(condAst.right);
      if (!lf || !rf) continue;

      // Normalize to `expr <= 0` (or `< 0`)
      const isUpper = op === "<=" || op === "<";
      const isStrict = op === "<" || op === ">";
      const diffCoeffs = new Map<string, number>();
      const sign = isUpper ? 1 : -1;
      for (const [k, v] of lf.coeffs) {
        const sName = curSsaName(k);
        diffCoeffs.set(sName, (diffCoeffs.get(sName) ?? 0) + sign * v);
      }
      for (const [k, v] of rf.coeffs) {
        const sName = curSsaName(k);
        const next = (diffCoeffs.get(sName) ?? 0) - sign * v;
        if (Math.abs(next) < 1e-12) diffCoeffs.delete(sName);
        else diffCoeffs.set(sName, next);
      }
      const diffConst = sign * (lf.constant - rf.constant);
      const form: LinearForm = { coeffs: diffCoeffs, constant: diffConst };

      // Skip if any variable in the assertion is completely unconstrained in TVPI
      let allConstrained = form.coeffs.size <= 2;
      for (const vName of form.coeffs.keys()) {
        const { lo, hi } = getTvpiVarBounds(state, vName);
        if (!Number.isFinite(lo) && !Number.isFinite(hi)) {
          allConstrained = false;
          break;
        }
      }
      if (!allConstrained) continue;

      const maxVal = evaluateLinearSupportOnTvpi(state, form);
      if (!Number.isFinite(maxVal)) continue;

      const violated = isStrict ? maxVal >= -1e-7 : maxVal > 1e-7;
      if (violated) {
        diags.push(
          emitDiag(ModelicaErrorCode.FORMAL_TVPI_INVARIANT_VIOLATION, aStmt.range, [
            cls.name,
            `assertion '${aStmt.condText.trim()}' can be violated (TVPI support excess = ${maxVal.toFixed(4)})`,
          ]),
        );
      }
    }
  }

  return diags;
}

// =============================================================================
// Unified Entrypoint (M7810–M7817)
// =============================================================================

/**
 * Runs all Modelica Advanced Abstract Interpretation & Structural/Numerical Formal Lints (`M7810`–`M7817`).
 * Works both standalone from Modelica `source` and when invoked from `formal-verifier.ts` with a flattened `DAEBuilder` `arena`.
 */
export function verifyModelicaAdvancedAiLints(
  source: string,
  arena?: DAEBuilder | null,
  className?: string,
): ModelicaDiagnostic[] {
  return [
    ...verifyModelicaFloatPrecision(source, arena, className),
    ...verifyModelicaFloatSpecialValues(source, arena, className),
    ...verifyModelicaParameterIdentifiability(source, arena, className),
    ...verifyModelicaExternalObjectTypestate(source, arena, className),
    ...verifyModelicaExternalTaintOverflow(source, arena, className),
    ...verifyModelicaArraySegmentCoverage(source, arena, className),
    ...verifyModelicaLoopStrideCongruence(source, arena, className),
    ...verifyModelicaTvpiInvariants(source, arena, className),
  ];
}

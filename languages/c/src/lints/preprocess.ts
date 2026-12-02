// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Zero-regex C11 Preprocessor & Standard Header Registry.
 *
 * Supports:
 *  - Conditional compilation: #if, #elif, #else, #endif, #ifdef, #ifndef, defined(...)
 *  - Object-like and function-like macros (#define F(x) ...), including variadic (__VA_ARGS__)
 *  - Stringification (#param) and token pasting (a ## b)
 *  - Multi-line macro invocations and `\` line continuations while preserving 1-based line numbers
 *  - Standard C11 headers (<stdio.h>, <stdlib.h>, <string.h>, <math.h>, <stdint.h>, <stdbool.h>, <stddef.h>)
 *
 * CRITICAL: Zero regex literals and zero RegExp in this file.
 */

import { C_STD_LIB_HEADERS } from "../stdlib/c-std-lib-data.js";

export interface CFuncMacroDef {
  params: string[];
  isVariadic: boolean;
  body: string;
}

export interface ParsedNumber {
  valid: boolean;
  value: number;
  isFloat: boolean;
  isUnsigned: boolean;
  isLong: boolean;
}

export interface PreprocessResult {
  blanked: string;
  macros: Set<string>;
  macroValues: Map<string, string>;
  funcMacros: Map<string, CFuncMacroDef>;
  includedStdHeaders: Set<string>;
}

export const STANDARD_C_HEADERS = new Set<string>(Object.keys(C_STD_LIB_HEADERS));

// ---------------------------------------------------------------------------
// Pure char-code helpers (zero regex)
// ---------------------------------------------------------------------------

export function isSpaceOrTab(ch: number): boolean {
  return ch === 32 || ch === 9;
}

export function isWhitespace(ch: number): boolean {
  return ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 11 || ch === 12;
}

export function isDigit(ch: number): boolean {
  return ch >= 48 && ch <= 57;
}

export function isHexDigit(ch: number): boolean {
  return (ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 70) || (ch >= 97 && ch <= 102);
}

export function isOctDigit(ch: number): boolean {
  return ch >= 48 && ch <= 55;
}

export function isBinDigit(ch: number): boolean {
  return ch === 48 || ch === 49;
}

export function isIdentStart(ch: number): boolean {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95;
}

export function isIdentPart(ch: number): boolean {
  return isIdentStart(ch) || isDigit(ch);
}

export function isValidIdentifier(text: string): boolean {
  if (text.length === 0 || !isIdentStart(text.charCodeAt(0))) return false;
  for (let i = 1; i < text.length; i++) {
    if (!isIdentPart(text.charCodeAt(i))) return false;
  }
  return true;
}

export function splitWhitespace(text: string): string[] {
  const parts: string[] = [];
  let start = -1;
  for (let i = 0; i < text.length; i++) {
    if (isWhitespace(text.charCodeAt(i))) {
      if (start !== -1) {
        parts.push(text.slice(start, i));
        start = -1;
      }
    } else if (start === -1) {
      start = i;
    }
  }
  if (start !== -1) parts.push(text.slice(start));
  return parts;
}

export function parseNumberLiteral(raw: string): ParsedNumber {
  const s = raw.trim();
  if (s.length === 0) return { valid: false, value: 0, isFloat: false, isUnsigned: false, isLong: false };

  let end = s.length;
  let isFloatSuffix = false;
  let isUnsigned = false;
  let isLong = false;
  while (end > 0) {
    const ch = s.charCodeAt(end - 1);
    if (ch === 102 || ch === 70) {
      if (s.length >= 2 && s.charCodeAt(0) === 48 && (s.charCodeAt(1) === 120 || s.charCodeAt(1) === 88)) {
        break;
      }
      isFloatSuffix = true;
      end--;
    } else if (ch === 117 || ch === 85) {
      isUnsigned = true;
      end--;
    } else if (ch === 108 || ch === 76) {
      isLong = true;
      end--;
    } else {
      break;
    }
  }

  const core = s.slice(0, end);
  if (core.length === 0) return { valid: false, value: 0, isFloat: false, isUnsigned: false, isLong: false };

  // Hex
  if (core.length >= 2 && core.charCodeAt(0) === 48 && (core.charCodeAt(1) === 120 || core.charCodeAt(1) === 88)) {
    const body = core.slice(2);
    let hasDotOrP = false;
    for (let i = 0; i < body.length; i++) {
      const c = body.charCodeAt(i);
      if (c === 46 || c === 112 || c === 80) {
        hasDotOrP = true;
        break;
      }
    }
    if (hasDotOrP) {
      return { valid: true, value: Number.NaN, isFloat: true, isUnsigned: false, isLong };
    }
    for (let i = 0; i < body.length; i++) {
      if (!isHexDigit(body.charCodeAt(i))) {
        return { valid: false, value: 0, isFloat: false, isUnsigned, isLong };
      }
    }
    const val = Number.parseInt(body, 16);
    return { valid: !Number.isNaN(val), value: val, isFloat: false, isUnsigned, isLong };
  }

  // Binary 0b...
  if (core.length >= 2 && core.charCodeAt(0) === 48 && (core.charCodeAt(1) === 98 || core.charCodeAt(1) === 66)) {
    const body = core.slice(2);
    if (body.length === 0) return { valid: false, value: 0, isFloat: false, isUnsigned, isLong };
    for (let i = 0; i < body.length; i++) {
      if (!isBinDigit(body.charCodeAt(i))) {
        return { valid: false, value: 0, isFloat: false, isUnsigned, isLong };
      }
    }
    const val = Number.parseInt(body, 2);
    return { valid: !Number.isNaN(val), value: val, isFloat: false, isUnsigned, isLong };
  }

  let hasDot = false;
  let hasExp = false;
  for (let i = 0; i < core.length; i++) {
    const c = core.charCodeAt(i);
    if (c === 46) hasDot = true;
    else if (c === 101 || c === 69) hasExp = true;
  }

  if (hasDot || hasExp || isFloatSuffix) {
    const val = Number.parseFloat(core);
    return { valid: !Number.isNaN(val), value: val, isFloat: true, isUnsigned: false, isLong };
  }

  // Octal if leading 0 and len > 1
  if (core.length > 1 && core.charCodeAt(0) === 48) {
    for (let i = 1; i < core.length; i++) {
      if (!isOctDigit(core.charCodeAt(i))) {
        return { valid: false, value: 0, isFloat: false, isUnsigned, isLong };
      }
    }
    const val = Number.parseInt(core, 8);
    return { valid: !Number.isNaN(val), value: val, isFloat: false, isUnsigned, isLong };
  }

  // Decimal
  for (let i = 0; i < core.length; i++) {
    if (!isDigit(core.charCodeAt(i))) {
      return { valid: false, value: 0, isFloat: false, isUnsigned, isLong };
    }
  }
  const val = Number.parseInt(core, 10);
  return { valid: !Number.isNaN(val), value: val, isFloat: false, isUnsigned, isLong };
}

function stripCommentsFromDirective(raw: string): string {
  let out = "";
  let i = 0;
  let quote = 0;
  while (i < raw.length) {
    const ch = raw.charCodeAt(i);
    const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
    if (quote !== 0) {
      out += raw[i]!;
      if (ch === 92 && i + 1 < raw.length) {
        out += raw[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === quote) quote = 0;
      i++;
    } else if (ch === 34 || ch === 39) {
      quote = ch;
      out += raw[i]!;
      i++;
    } else if (ch === 47 && next === 47) {
      break;
    } else if (ch === 47 && next === 42) {
      i += 2;
      while (i < raw.length) {
        if (raw.charCodeAt(i) === 42 && i + 1 < raw.length && raw.charCodeAt(i + 1) === 47) {
          i += 2;
          break;
        }
        i++;
      }
      out += " ";
    } else {
      out += raw[i]!;
      i++;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Preprocessor #if Expression Evaluator (zero regex)
// ---------------------------------------------------------------------------

type MacroToken =
  { kind: "num"; value: number; isFloat: boolean; isUnsigned: boolean; isLong: boolean } | { kind: "op"; text: string };

function tokenizeMacroExpr(
  expr: string,
  macros: Set<string>,
  macroValues: Map<string, string>,
  supportDefined: boolean,
  visiting: Set<string>,
): MacroToken[] | null {
  const tokens: MacroToken[] = [];
  let i = 0;
  const len = expr.length;

  while (i < len) {
    const ch = expr.charCodeAt(i);
    if (isWhitespace(ch)) {
      i++;
      continue;
    }

    if (i + 1 < len) {
      const two = expr.slice(i, i + 2);
      if (
        two === "==" ||
        two === "!=" ||
        two === "<=" ||
        two === ">=" ||
        two === "&&" ||
        two === "||" ||
        two === "<<" ||
        two === ">>"
      ) {
        tokens.push({ kind: "op", text: two });
        i += 2;
        continue;
      }
    }

    // Character literal
    if (ch === 39) {
      let j = i + 1;
      if (j < len && expr.charCodeAt(j) === 92 && j + 1 < len) j += 2;
      else j++;
      if (j < len && expr.charCodeAt(j) === 39) {
        const inner = expr.slice(i + 1, j);
        let code = 0;
        if (inner.length === 1) code = inner.charCodeAt(0);
        else if (inner === "\\0") code = 0;
        else if (inner === "\\n") code = 10;
        else if (inner === "\\t") code = 9;
        else if (inner === "\\r") code = 13;
        else if (inner.length >= 2 && inner.charCodeAt(0) === 92) code = inner.charCodeAt(1);
        tokens.push({ kind: "num", value: code, isFloat: false, isUnsigned: false, isLong: false });
        i = j + 1;
        continue;
      }
      return null;
    }

    // Number literal (digit or .digit)
    if (isDigit(ch) || (ch === 46 && i + 1 < len && isDigit(expr.charCodeAt(i + 1)))) {
      const start = i;
      while (i < len) {
        const c = expr.charCodeAt(i);
        if ((c === 101 || c === 69 || c === 112 || c === 80) && i + 1 < len) {
          const nx = expr.charCodeAt(i + 1);
          if (nx === 43 || nx === 45) {
            i += 2;
            continue;
          }
        }
        if (isIdentPart(c) || c === 46) {
          i++;
        } else {
          break;
        }
      }
      const parsed = parseNumberLiteral(expr.slice(start, i));
      if (!parsed.valid || Number.isNaN(parsed.value)) return null;
      tokens.push({
        kind: "num",
        value: parsed.value,
        isFloat: parsed.isFloat,
        isUnsigned: parsed.isUnsigned,
        isLong: parsed.isLong,
      });
      continue;
    }

    // Identifier / defined(...)
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(expr.charCodeAt(i))) i++;
      const ident = expr.slice(start, i);

      if (supportDefined && ident === "defined") {
        while (i < len && isWhitespace(expr.charCodeAt(i))) i++;
        let hasParen = false;
        if (i < len && expr.charCodeAt(i) === 40) {
          hasParen = true;
          i++;
          while (i < len && isWhitespace(expr.charCodeAt(i))) i++;
        }
        const mStart = i;
        if (i < len && isIdentStart(expr.charCodeAt(i))) {
          i++;
          while (i < len && isIdentPart(expr.charCodeAt(i))) i++;
        }
        const mName = expr.slice(mStart, i);
        if (hasParen) {
          while (i < len && isWhitespace(expr.charCodeAt(i))) i++;
          if (i < len && expr.charCodeAt(i) === 41) i++;
        }
        tokens.push({
          kind: "num",
          value: mName.length > 0 && macros.has(mName) ? 1 : 0,
          isFloat: false,
          isUnsigned: false,
          isLong: false,
        });
        continue;
      }

      if (ident === "true") {
        tokens.push({ kind: "num", value: 1, isFloat: false, isUnsigned: false, isLong: false });
        continue;
      }
      if (ident === "false") {
        tokens.push({ kind: "num", value: 0, isFloat: false, isUnsigned: false, isLong: false });
        continue;
      }

      const rawMacroBody = macroValues.get(ident);
      if (rawMacroBody !== undefined && rawMacroBody.trim().length > 0 && !visiting.has(ident)) {
        const nextVisiting = new Set(visiting);
        nextVisiting.add(ident);
        const sub = evalMacroStringExpr(rawMacroBody, macros, macroValues, false, nextVisiting);
        if (sub.valid) {
          tokens.push({
            kind: "num",
            value: sub.value,
            isFloat: sub.isFloat,
            isUnsigned: sub.isUnsigned,
            isLong: sub.isLong,
          });
          continue;
        }
      }

      if (supportDefined) {
        tokens.push({ kind: "num", value: 0, isFloat: false, isUnsigned: false, isLong: false });
        continue;
      }
      return null;
    }

    if (
      ch === 43 ||
      ch === 45 ||
      ch === 42 ||
      ch === 47 ||
      ch === 37 ||
      ch === 33 ||
      ch === 126 ||
      ch === 38 ||
      ch === 124 ||
      ch === 94 ||
      ch === 60 ||
      ch === 62 ||
      ch === 40 ||
      ch === 41 ||
      ch === 63 ||
      ch === 58
    ) {
      tokens.push({ kind: "op", text: expr[i]! });
      i++;
      continue;
    }

    return null;
  }

  return tokens;
}

export function evalMacroStringExpr(
  expr: string,
  macros: Set<string>,
  macroValues: Map<string, string>,
  supportDefined: boolean,
  visiting: Set<string> = new Set(),
): ParsedNumber {
  const invalid: ParsedNumber = { valid: false, value: 0, isFloat: false, isUnsigned: false, isLong: false };
  const trimmed = expr.trim();
  if (!trimmed) return invalid;

  const tokens = tokenizeMacroExpr(trimmed, macros, macroValues, supportDefined, visiting);
  if (!tokens || tokens.length === 0) return invalid;

  let pos = 0;
  let anyFloat = false;
  let anyUnsigned = false;
  let anyLong = false;

  function peek(): MacroToken | undefined {
    return tokens![pos];
  }
  function isOp(t: MacroToken | undefined, op: string): boolean {
    return t?.kind === "op" && t.text === op;
  }

  function parseTernary(): number | null {
    const cond = parseLogOr();
    if (cond === null) return null;
    if (isOp(peek(), "?")) {
      pos++;
      const tBranch = parseTernary();
      if (tBranch === null || !isOp(peek(), ":")) return null;
      pos++;
      const fBranch = parseTernary();
      if (fBranch === null) return null;
      return cond !== 0 ? tBranch : fBranch;
    }
    return cond;
  }

  function parseLogOr(): number | null {
    let l = parseLogAnd();
    if (l === null) return null;
    while (isOp(peek(), "||")) {
      pos++;
      const r = parseLogAnd();
      if (r === null) return null;
      l = l !== 0 || r !== 0 ? 1 : 0;
    }
    return l;
  }

  function parseLogAnd(): number | null {
    let l = parseBitOr();
    if (l === null) return null;
    while (isOp(peek(), "&&")) {
      pos++;
      const r = parseBitOr();
      if (r === null) return null;
      l = l !== 0 && r !== 0 ? 1 : 0;
    }
    return l;
  }

  function parseBitOr(): number | null {
    let l = parseBitXor();
    if (l === null) return null;
    while (isOp(peek(), "|")) {
      pos++;
      const r = parseBitXor();
      if (r === null) return null;
      l = Math.trunc(l) | Math.trunc(r);
    }
    return l;
  }

  function parseBitXor(): number | null {
    let l = parseBitAnd();
    if (l === null) return null;
    while (isOp(peek(), "^")) {
      pos++;
      const r = parseBitAnd();
      if (r === null) return null;
      l = Math.trunc(l) ^ Math.trunc(r);
    }
    return l;
  }

  function parseBitAnd(): number | null {
    let l = parseEq();
    if (l === null) return null;
    while (isOp(peek(), "&")) {
      pos++;
      const r = parseEq();
      if (r === null) return null;
      l = Math.trunc(l) & Math.trunc(r);
    }
    return l;
  }

  function parseEq(): number | null {
    let l = parseRel();
    if (l === null) return null;
    while (isOp(peek(), "==") || isOp(peek(), "!=")) {
      const op = (tokens![pos++] as { kind: "op"; text: string }).text;
      const r = parseRel();
      if (r === null) return null;
      l = (op === "==" ? l === r : l !== r) ? 1 : 0;
    }
    return l;
  }

  function parseRel(): number | null {
    let l = parseShift();
    if (l === null) return null;
    while (isOp(peek(), "<") || isOp(peek(), "<=") || isOp(peek(), ">") || isOp(peek(), ">=")) {
      const op = (tokens![pos++] as { kind: "op"; text: string }).text;
      const r = parseShift();
      if (r === null) return null;
      if (op === "<") l = l < r ? 1 : 0;
      else if (op === "<=") l = l <= r ? 1 : 0;
      else if (op === ">") l = l > r ? 1 : 0;
      else l = l >= r ? 1 : 0;
    }
    return l;
  }

  function parseShift(): number | null {
    let l = parseAdd();
    if (l === null) return null;
    while (isOp(peek(), "<<") || isOp(peek(), ">>")) {
      const op = (tokens![pos++] as { kind: "op"; text: string }).text;
      const r = parseAdd();
      if (r === null) return null;
      l = op === "<<" ? Math.trunc(l) << Math.trunc(r) : Math.trunc(l) >> Math.trunc(r);
    }
    return l;
  }

  function parseAdd(): number | null {
    let l = parseMul();
    if (l === null) return null;
    while (isOp(peek(), "+") || isOp(peek(), "-")) {
      const op = (tokens![pos++] as { kind: "op"; text: string }).text;
      const r = parseMul();
      if (r === null) return null;
      l = op === "+" ? l + r : l - r;
    }
    return l;
  }

  function parseMul(): number | null {
    let l = parseUnary();
    if (l === null) return null;
    while (isOp(peek(), "*") || isOp(peek(), "/") || isOp(peek(), "%")) {
      const op = (tokens![pos++] as { kind: "op"; text: string }).text;
      const r = parseUnary();
      if (r === null) return null;
      if (op === "*") l = l * r;
      else if (op === "/") {
        if (r === 0) return null;
        l = anyFloat ? l / r : Math.trunc(l / r);
      } else {
        if (r === 0) return null;
        l = Math.trunc(l) % Math.trunc(r);
      }
    }
    return l;
  }

  function parseUnary(): number | null {
    const t = peek();
    if (isOp(t, "+") || isOp(t, "-") || isOp(t, "!") || isOp(t, "~")) {
      const op = (tokens![pos++] as { kind: "op"; text: string }).text;
      const v = parseUnary();
      if (v === null) return null;
      if (op === "-") return -v;
      if (op === "+") return v;
      if (op === "!") return v === 0 ? 1 : 0;
      return ~Math.trunc(v);
    }
    return parsePrimary();
  }

  function parsePrimary(): number | null {
    const t = peek();
    if (!t) return null;
    if (t.kind === "num") {
      pos++;
      if (t.isFloat) anyFloat = true;
      if (t.isUnsigned) anyUnsigned = true;
      if (t.isLong) anyLong = true;
      return t.value;
    }
    if (isOp(t, "(")) {
      pos++;
      const v = parseTernary();
      if (v === null || !isOp(peek(), ")")) return null;
      pos++;
      return v;
    }
    return null;
  }

  const val = parseTernary();
  if (val === null || pos !== tokens.length) return invalid;
  return { valid: true, value: val, isFloat: anyFloat, isUnsigned: anyUnsigned, isLong: anyLong };
}

// ---------------------------------------------------------------------------
// Token-level Function-like & Object-like Macro Expander (zero regex)
// ---------------------------------------------------------------------------

interface PPToken {
  kind: "ws" | "ident" | "number" | "string" | "char" | "op" | "empty";
  text: string;
}

const THREE_CHAR_OPS = new Set(["...", "<<=", ">>="]);
const TWO_CHAR_OPS = new Set([
  "##",
  "->",
  "++",
  "--",
  "<<",
  ">>",
  "<=",
  ">=",
  "==",
  "!=",
  "&&",
  "||",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "^=",
  "|=",
]);

function tokenizeMacroBody(text: string): PPToken[] {
  const tokens: PPToken[] = [];
  const len = text.length;
  let i = 0;

  while (i < len) {
    const ch = text.charCodeAt(i);
    if (isWhitespace(ch)) {
      const start = i;
      i++;
      while (i < len && isWhitespace(text.charCodeAt(i))) i++;
      tokens.push({ kind: "ws", text: text.slice(start, i) });
      continue;
    }

    // String or char literal
    if (ch === 34 || ch === 39) {
      const quote = ch;
      const start = i;
      i++;
      while (i < len) {
        const c = text.charCodeAt(i);
        if (c === 92 && i + 1 < len) {
          i += 2;
        } else if (c === quote) {
          i++;
          break;
        } else {
          i++;
        }
      }
      tokens.push({ kind: quote === 34 ? "string" : "char", text: text.slice(start, i) });
      continue;
    }

    // Identifier
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(text.charCodeAt(i))) i++;
      tokens.push({ kind: "ident", text: text.slice(start, i) });
      continue;
    }

    // Number literal
    if (isDigit(ch) || (ch === 46 && i + 1 < len && isDigit(text.charCodeAt(i + 1)))) {
      const start = i;
      i++;
      while (i < len) {
        const c = text.charCodeAt(i);
        if ((c === 101 || c === 69 || c === 112 || c === 80) && i + 1 < len) {
          const nx = text.charCodeAt(i + 1);
          if (nx === 43 || nx === 45) {
            i += 2;
            continue;
          }
        }
        if (isIdentPart(c) || c === 46) {
          i++;
        } else {
          break;
        }
      }
      tokens.push({ kind: "number", text: text.slice(start, i) });
      continue;
    }

    // Multi-char operators
    if (i + 3 <= len && THREE_CHAR_OPS.has(text.slice(i, i + 3))) {
      tokens.push({ kind: "op", text: text.slice(i, i + 3) });
      i += 3;
      continue;
    }
    if (i + 2 <= len && TWO_CHAR_OPS.has(text.slice(i, i + 2))) {
      tokens.push({ kind: "op", text: text.slice(i, i + 2) });
      i += 2;
      continue;
    }

    tokens.push({ kind: "op", text: text[i]! });
    i++;
  }

  return tokens;
}

function classifyPastedToken(combined: string): PPToken {
  if (combined.length === 0) return { kind: "empty", text: "" };
  if (isValidIdentifier(combined)) return { kind: "ident", text: combined };
  const first = combined.charCodeAt(0);
  if (isDigit(first)) return { kind: "number", text: combined };
  if (first === 34) return { kind: "string", text: combined };
  if (first === 39) return { kind: "char", text: combined };
  return { kind: "op", text: combined };
}

function stringifyMacroArg(rawArg: string): string {
  const trimmed = rawArg.trim();
  let out = '"';
  let i = 0;
  let pendingSpace = false;

  while (i < trimmed.length) {
    const ch = trimmed.charCodeAt(i);
    if (isWhitespace(ch)) {
      while (i < trimmed.length && isWhitespace(trimmed.charCodeAt(i))) i++;
      if (out.length > 1) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      out += " ";
      pendingSpace = false;
    }
    if (ch === 34 || ch === 39) {
      const quote = ch;
      out += quote === 34 ? '\\"' : "'";
      i++;
      while (i < trimmed.length) {
        const c = trimmed.charCodeAt(i);
        if (c === 92) {
          out += "\\\\";
          i++;
          if (i < trimmed.length) {
            const next = trimmed.charCodeAt(i);
            if (next === 34) out += '\\"';
            else if (next === 92) out += "\\\\";
            else out += trimmed[i]!;
            i++;
          }
        } else if (c === quote) {
          out += quote === 34 ? '\\"' : "'";
          i++;
          break;
        } else {
          out += trimmed[i]!;
          i++;
        }
      }
      continue;
    }
    out += trimmed[i]!;
    i++;
  }

  out += '"';
  return out;
}

function splitMacroCallArgs(rawArgs: string): string[] {
  const args: string[] = [];
  let cur = "";
  let depth = 0;
  let quote = 0;
  let i = 0;
  const len = rawArgs.length;

  while (i < len) {
    const ch = rawArgs.charCodeAt(i);
    const next = i + 1 < len ? rawArgs.charCodeAt(i + 1) : 0;
    if (quote !== 0) {
      cur += rawArgs[i]!;
      if (ch === 92 && i + 1 < len) {
        cur += rawArgs[++i]!;
      } else if (ch === quote) {
        quote = 0;
      }
      i++;
      continue;
    }
    if (ch === 47 && next === 47) {
      while (i < len && rawArgs.charCodeAt(i) !== 10) i++;
      cur += " ";
      continue;
    }
    if (ch === 47 && next === 42) {
      i += 2;
      while (i < len) {
        if (rawArgs.charCodeAt(i) === 42 && i + 1 < len && rawArgs.charCodeAt(i + 1) === 47) {
          i += 2;
          break;
        }
        i++;
      }
      cur += " ";
      continue;
    }
    if (ch === 34 || ch === 39) {
      quote = ch;
      cur += rawArgs[i]!;
      i++;
      continue;
    }
    if (ch === 40) {
      depth++;
      cur += "(";
    } else if (ch === 41) {
      if (depth > 0) depth--;
      cur += ")";
    } else if (ch === 44 && depth === 0) {
      args.push(cur.trim());
      cur = "";
    } else {
      cur += rawArgs[i]!;
    }
    i++;
  }

  if (cur.trim().length > 0 || args.length > 0) {
    args.push(cur.trim());
  }
  return args;
}

function expandFunctionMacroBody(
  macroName: string,
  macro: CFuncMacroDef,
  actualArgs: string[],
  objectMacros: Map<string, string>,
  funcMacros: Map<string, CFuncMacroDef>,
  activeMacros: Set<string>,
  depth: number,
): string {
  const paramMap = new Map<string, string>();
  for (let pi = 0; pi < macro.params.length; pi++) {
    paramMap.set(macro.params[pi]!, actualArgs[pi] ?? "");
  }
  if (macro.isVariadic) {
    paramMap.set("__VA_ARGS__", actualArgs.slice(macro.params.length).join(", "));
  }

  const rawTokens = tokenizeMacroBody(macro.body);

  // Step 1: Stringification `# param`
  const afterStringify: PPToken[] = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const t = rawTokens[i]!;
    if (t.kind === "op" && t.text === "#") {
      let j = i + 1;
      while (j < rawTokens.length && rawTokens[j]!.kind === "ws") j++;
      if (j < rawTokens.length && rawTokens[j]!.kind === "ident" && paramMap.has(rawTokens[j]!.text)) {
        const argVal = paramMap.get(rawTokens[j]!.text)!;
        afterStringify.push({ kind: "string", text: stringifyMacroArg(argVal) });
        i = j;
        continue;
      }
    }
    afterStringify.push(t);
  }

  // Step 2: Parameter substitution (unexpanded if adjacent to `##`, macro-expanded otherwise)
  const isPrevPaste = (idx: number): boolean => {
    let k = idx - 1;
    while (k >= 0 && afterStringify[k]!.kind === "ws") k--;
    return k >= 0 && afterStringify[k]!.kind === "op" && afterStringify[k]!.text === "##";
  };
  const isNextPaste = (idx: number): boolean => {
    let k = idx + 1;
    while (k < afterStringify.length && afterStringify[k]!.kind === "ws") k++;
    return k < afterStringify.length && afterStringify[k]!.kind === "op" && afterStringify[k]!.text === "##";
  };

  const afterSubst: PPToken[] = [];
  for (let i = 0; i < afterStringify.length; i++) {
    const t = afterStringify[i]!;
    if (t.kind === "ident" && paramMap.has(t.text)) {
      const rawVal = paramMap.get(t.text)!;
      const adjPaste = isPrevPaste(i) || isNextPaste(i);
      const valText = adjPaste
        ? rawVal.trim()
        : expandMacroString(rawVal, objectMacros, funcMacros, activeMacros, depth + 1);
      const valTokens = tokenizeMacroBody(valText);
      if (valTokens.length === 0) {
        if (adjPaste) afterSubst.push({ kind: "empty", text: "" });
      } else {
        for (const vt of valTokens) afterSubst.push(vt);
      }
      continue;
    }
    afterSubst.push(t);
  }

  // Step 3: Token pasting `##`
  const afterPaste: PPToken[] = [];
  for (let i = 0; i < afterSubst.length; i++) {
    const t = afterSubst[i]!;
    if (t.kind === "op" && t.text === "##") {
      while (afterPaste.length > 0 && afterPaste[afterPaste.length - 1]!.kind === "ws") {
        afterPaste.pop();
      }
      const left = afterPaste.pop();
      let j = i + 1;
      while (j < afterSubst.length && afterSubst[j]!.kind === "ws") j++;
      const right = j < afterSubst.length ? afterSubst[j]! : undefined;
      i = j;

      const leftText = left && left.kind !== "empty" ? left.text : "";
      const rightText = right && right.kind !== "empty" ? right.text : "";
      const combined = leftText + rightText;
      if (combined.length > 0) {
        afterPaste.push(classifyPastedToken(combined));
      } else {
        afterPaste.push({ kind: "empty", text: "" });
      }
      continue;
    }
    afterPaste.push(t);
  }

  let joined = "";
  for (const t of afterPaste) {
    if (t.kind !== "empty") joined += t.text;
  }

  const nextActive = new Set(activeMacros);
  nextActive.add(macroName);
  return expandMacroString(joined, objectMacros, funcMacros, nextActive, depth + 1);
}

/**
 * Scans forward from `openParenScanStart` (right after macro identifier) for `( ... )`,
 * respecting nested parens, strings, chars, and comments. Returns null if no `(` follows
 * or if EOF is reached before closing `)`.
 */
function scanMacroInvocationArgs(
  source: string,
  afterIdentPos: number,
  allowNewlinesBetweenNameAndParen: boolean,
): { rawArgs: string; endPos: number; newlinesConsumed: number } | null {
  const len = source.length;
  let p = afterIdentPos;
  let nlBeforeParen = 0;

  while (p < len) {
    const ch = source.charCodeAt(p);
    const next = p + 1 < len ? source.charCodeAt(p + 1) : 0;
    if (ch === 10) {
      if (!allowNewlinesBetweenNameAndParen) return null;
      nlBeforeParen++;
      p++;
      continue;
    }
    if (isWhitespace(ch)) {
      p++;
      continue;
    }
    if (ch === 47 && next === 42) {
      p += 2;
      while (p < len) {
        if (source.charCodeAt(p) === 10) {
          if (!allowNewlinesBetweenNameAndParen) return null;
          nlBeforeParen++;
        }
        if (source.charCodeAt(p) === 42 && p + 1 < len && source.charCodeAt(p + 1) === 47) {
          p += 2;
          break;
        }
        p++;
      }
      continue;
    }
    if (ch === 47 && next === 47) {
      if (!allowNewlinesBetweenNameAndParen) return null;
      while (p < len && source.charCodeAt(p) !== 10) p++;
      continue;
    }
    break;
  }

  if (p >= len || source.charCodeAt(p) !== 40) return null; // '('

  const argsStart = p + 1;
  p++;
  let depth = 1;
  let quote = 0;
  let nlInside = 0;

  while (p < len && depth > 0) {
    const c = source.charCodeAt(p);
    const nx = p + 1 < len ? source.charCodeAt(p + 1) : 0;
    if (quote !== 0) {
      if (c === 10) nlInside++;
      if (c === 92 && p + 1 < len) {
        if (nx === 10) nlInside++;
        p += 2;
        continue;
      }
      if (c === quote) quote = 0;
      p++;
      continue;
    }
    if (c === 47 && nx === 47) {
      while (p < len && source.charCodeAt(p) !== 10) p++;
      continue;
    }
    if (c === 47 && nx === 42) {
      p += 2;
      while (p < len) {
        if (source.charCodeAt(p) === 10) nlInside++;
        if (source.charCodeAt(p) === 42 && p + 1 < len && source.charCodeAt(p + 1) === 47) {
          p += 2;
          break;
        }
        p++;
      }
      continue;
    }
    if (c === 34 || c === 39) {
      quote = c;
      p++;
      continue;
    }
    if (c === 10) nlInside++;
    else if (c === 40) depth++;
    else if (c === 41) depth--;
    p++;
  }

  if (depth !== 0) return null;

  return {
    rawArgs: source.slice(argsStart, p - 1),
    endPos: p,
    newlinesConsumed: nlBeforeParen + nlInside,
  };
}

function expandMacroString(
  text: string,
  objectMacros: Map<string, string>,
  funcMacros: Map<string, CFuncMacroDef>,
  activeMacros: Set<string>,
  depth = 0,
): string {
  if (depth > 32) return text;
  if (objectMacros.size === 0 && funcMacros.size === 0) return text;

  let out = "";
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text.charCodeAt(i);
    const next = i + 1 < len ? text.charCodeAt(i + 1) : 0;

    if (ch === 34 || ch === 39) {
      const quote = ch;
      const start = i;
      i++;
      while (i < len) {
        const c = text.charCodeAt(i);
        if (c === 92 && i + 1 < len) i += 2;
        else if (c === quote) {
          i++;
          break;
        } else i++;
      }
      out += text.slice(start, i);
      continue;
    }

    if (ch === 47 && next === 47) {
      const start = i;
      while (i < len && text.charCodeAt(i) !== 10) i++;
      out += text.slice(start, i);
      continue;
    }

    if (ch === 47 && next === 42) {
      const start = i;
      i += 2;
      while (i < len) {
        if (text.charCodeAt(i) === 42 && i + 1 < len && text.charCodeAt(i + 1) === 47) {
          i += 2;
          break;
        }
        i++;
      }
      out += text.slice(start, i);
      continue;
    }

    if (isDigit(ch)) {
      const start = i;
      i++;
      while (i < len) {
        const c = text.charCodeAt(i);
        if ((c === 101 || c === 69 || c === 112 || c === 80) && i + 1 < len) {
          const nx = text.charCodeAt(i + 1);
          if (nx === 43 || nx === 45) {
            i += 2;
            continue;
          }
        }
        if (isIdentPart(c) || c === 46) i++;
        else break;
      }
      out += text.slice(start, i);
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(text.charCodeAt(i))) i++;
      const ident = text.slice(start, i);

      if (!activeMacros.has(ident)) {
        const fMacro = funcMacros.get(ident);
        if (fMacro) {
          const inv = scanMacroInvocationArgs(text, i, true);
          if (inv) {
            const actuals = splitMacroCallArgs(inv.rawArgs);
            const expanded = expandFunctionMacroBody(
              ident,
              fMacro,
              actuals,
              objectMacros,
              funcMacros,
              activeMacros,
              depth,
            );
            out += expanded;
            for (let nl = 0; nl < inv.newlinesConsumed; nl++) out += "\n";
            i = inv.endPos;
            continue;
          }
        }

        const objVal = objectMacros.get(ident);
        if (objVal !== undefined) {
          const nextActive = new Set(activeMacros);
          nextActive.add(ident);
          const expandedObj = expandMacroString(objVal, objectMacros, funcMacros, nextActive, depth + 1);
          const trimmedObj = expandedObj.trim();
          if (trimmedObj.length > 0 && !nextActive.has(trimmedObj) && funcMacros.has(trimmedObj)) {
            const inv = scanMacroInvocationArgs(text, i, true);
            if (inv) {
              const actuals = splitMacroCallArgs(inv.rawArgs);
              const fDef = funcMacros.get(trimmedObj)!;
              const expandedCall = expandFunctionMacroBody(
                trimmedObj,
                fDef,
                actuals,
                objectMacros,
                funcMacros,
                nextActive,
                depth + 1,
              );
              out += expandedCall;
              for (let nl = 0; nl < inv.newlinesConsumed; nl++) out += "\n";
              i = inv.endPos;
              continue;
            }
          }
          out += expandedObj;
          continue;
        }
      }

      out += ident;
      continue;
    }

    out += text[i]!;
    i++;
  }

  return out;
}

// ---------------------------------------------------------------------------
// Standard Header Macro Registration
// ---------------------------------------------------------------------------

interface CachedStdHeaderMacros {
  macros: Set<string>;
  macroValues: Map<string, string>;
  funcMacros: Map<string, CFuncMacroDef>;
}

const stdHeaderMacroCache = new Map<string, CachedStdHeaderMacros>();
const stdHeaderBuilding = new Set<string>();

function getStdHeaderMacroData(headerName: string): CachedStdHeaderMacros | undefined {
  const cached = stdHeaderMacroCache.get(headerName);
  if (cached) return cached;
  const headerSource = C_STD_LIB_HEADERS[headerName];
  if (headerSource === undefined || stdHeaderBuilding.has(headerName)) return undefined;

  stdHeaderBuilding.add(headerName);
  try {
    const initial = new Map<string, string>([["__MODELSCRIPT__", "1"]]);
    const res = preprocessCSource(headerSource, initial);
    const filteredMacros = new Set<string>();
    const filteredValues = new Map<string, string>();
    const filteredFuncs = new Map<string, CFuncMacroDef>();

    for (const m of res.macros) {
      if (m === "__MODELSCRIPT__" || m.startsWith("_MODELSCRIPT_")) continue;
      filteredMacros.add(m);
      const val = res.macroValues.get(m);
      if (val !== undefined) filteredValues.set(m, val);
    }
    for (const [k, def] of res.funcMacros.entries()) {
      if (k === "assert") {
        filteredFuncs.set(k, { ...def, params: [...def.params] });
      }
    }
    if (headerName === "stdio.h") {
      filteredMacros.add("stdin");
      filteredMacros.add("stdout");
      filteredMacros.add("stderr");
    }

    const entry: CachedStdHeaderMacros = {
      macros: filteredMacros,
      macroValues: filteredValues,
      funcMacros: filteredFuncs,
    };
    stdHeaderMacroCache.set(headerName, entry);
    return entry;
  } finally {
    stdHeaderBuilding.delete(headerName);
  }
}

function registerStdHeaderMacros(
  headerName: string,
  macros: Set<string>,
  macroValues: Map<string, string>,
  funcMacros?: Map<string, CFuncMacroDef>,
): void {
  const data = getStdHeaderMacroData(headerName);
  if (!data) return;

  for (const m of data.macros) {
    macros.add(m);
  }
  for (const [k, v] of data.macroValues.entries()) {
    if (!macroValues.has(k)) {
      macroValues.set(k, v);
    }
  }
  if (funcMacros) {
    if (headerName === "assert.h") {
      if (macros.has("NDEBUG")) {
        funcMacros.set("assert", { params: ["expr"], isVariadic: false, body: "((void)0)" });
      } else {
        const assertDef = data.funcMacros.get("assert");
        if (assertDef) funcMacros.set("assert", { ...assertDef, params: [...assertDef.params] });
      }
    } else {
      for (const [k, def] of data.funcMacros.entries()) {
        if (!funcMacros.has(k)) {
          funcMacros.set(k, { ...def, params: [...def.params] });
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Main Preprocessor Pass (blanking directives + macro expansion + header detection)
// ---------------------------------------------------------------------------

/**
 * Replaces C preprocessor directive lines (including `\` line continuations) and
 * inactive `#if` / `#ifdef` / `#ifndef` / `#elif` / `#else` branches with spaces,
 * expands object-like and function-like macros (supporting `#` and `##`), and
 * detects standard `#include <...>` headers while preserving exact 1-based line numbers.
 */
export function preprocessCSource(
  source: string,
  initialMacros?: Map<string, string>,
  initialFuncMacros?: Map<string, CFuncMacroDef>,
  initialStdHeaders?: Set<string>,
): PreprocessResult {
  const macros = new Set<string>();
  const macroValues = new Map<string, string>();
  const objectMacros = new Map<string, string>();
  const funcMacros = new Map<string, CFuncMacroDef>();
  const includedStdHeaders = new Set<string>(initialStdHeaders ?? []);

  for (const h of includedStdHeaders) {
    registerStdHeaderMacros(h, macros, macroValues, funcMacros);
    if (h === "complex.h") {
      objectMacros.set("complex", "_Complex");
      objectMacros.set("_Complex_I", "1.0");
      objectMacros.set("I", "1.0");
    }
  }

  if (initialMacros) {
    for (const [k, v] of initialMacros.entries()) {
      macros.add(k);
      if (v.length > 0) {
        macroValues.set(k, v);
        objectMacros.set(k, v);
      }
    }
  }
  if (initialFuncMacros) {
    for (const [k, def] of initialFuncMacros.entries()) {
      macros.add(k);
      funcMacros.set(k, { ...def, params: [...def.params] });
    }
  }

  const out: string[] = [];
  const len = source.length;
  let i = 0;
  let inBlockComment = false;
  let directiveContinuation = false;
  let directiveBuf = "";
  let atLineStart = true;
  const condStack: { parentActive: boolean; active: boolean; matched: boolean }[] = [];

  const isActive = (): boolean => condStack.length === 0 || condStack[condStack.length - 1]!.active;

  const processDirective = (rawDirective: string): void => {
    const clean = stripCommentsFromDirective(rawDirective);
    let p = 0;
    while (p < clean.length && isWhitespace(clean.charCodeAt(p))) p++;
    if (p < clean.length && clean.charCodeAt(p) === 35) p++;
    while (p < clean.length && isSpaceOrTab(clean.charCodeAt(p))) p++;
    const kwStart = p;
    while (p < clean.length && isIdentPart(clean.charCodeAt(p))) p++;
    const kw = clean.slice(kwStart, p);
    const rest = clean.slice(p);

    if (kw === "ifdef" || kw === "ifndef") {
      let rp = 0;
      while (rp < rest.length && isWhitespace(rest.charCodeAt(rp))) rp++;
      const nStart = rp;
      while (rp < rest.length && isIdentPart(rest.charCodeAt(rp))) rp++;
      const name = rest.slice(nStart, rp);
      const parentActive = isActive();
      const cond = parentActive && (kw === "ifdef" ? macros.has(name) : !macros.has(name));
      condStack.push({ parentActive, active: cond, matched: cond });
      return;
    }

    if (kw === "if") {
      const parentActive = isActive();
      const evalRes = parentActive ? evalMacroStringExpr(rest, macros, macroValues, true) : null;
      const cond = parentActive && Boolean(evalRes?.valid && evalRes.value !== 0);
      condStack.push({ parentActive, active: cond, matched: cond });
      return;
    }

    if (kw === "elif") {
      if (condStack.length > 0) {
        const top = condStack[condStack.length - 1]!;
        if (!top.parentActive || top.matched) {
          top.active = false;
        } else {
          const evalRes = evalMacroStringExpr(rest, macros, macroValues, true);
          const cond = Boolean(evalRes.valid && evalRes.value !== 0);
          top.active = cond;
          if (cond) top.matched = true;
        }
      }
      return;
    }

    if (kw === "else") {
      if (condStack.length > 0) {
        const top = condStack[condStack.length - 1]!;
        top.active = top.parentActive && !top.matched;
        top.matched = true;
      }
      return;
    }

    if (kw === "endif") {
      if (condStack.length > 0) condStack.pop();
      return;
    }

    if (!isActive()) return;

    if (kw === "include") {
      let trimmedRest = rest.trim();
      if (!trimmedRest.startsWith("<") && !trimmedRest.startsWith('"')) {
        trimmedRest = expandMacroString(trimmedRest, objectMacros, funcMacros, new Set<string>(), 0).trim();
      }
      if (trimmedRest.startsWith("<")) {
        const closeIdx = trimmedRest.indexOf(">", 1);
        if (closeIdx > 1) {
          const headerName = trimmedRest.slice(1, closeIdx).trim();
          if (STANDARD_C_HEADERS.has(headerName)) {
            includedStdHeaders.add(headerName);
            registerStdHeaderMacros(headerName, macros, macroValues, funcMacros);
            if (headerName === "complex.h") {
              objectMacros.set("complex", "_Complex");
              objectMacros.set("_Complex_I", "1.0");
              objectMacros.set("I", "1.0");
            }
          }
        }
      }
      return;
    }

    if (kw === "define") {
      let rp = 0;
      while (rp < rest.length && isSpaceOrTab(rest.charCodeAt(rp))) rp++;
      const nameStart = rp;
      while (rp < rest.length && isIdentPart(rest.charCodeAt(rp))) rp++;
      if (rp > nameStart) {
        const name = rest.slice(nameStart, rp);
        macros.add(name);
        if (rp < rest.length && rest.charCodeAt(rp) === 40) {
          // Function-like macro `#define F(a, b) ...` (no whitespace before '(')
          const closeIdx = rest.indexOf(")", rp + 1);
          if (closeIdx !== -1) {
            const rawParams = rest.slice(rp + 1, closeIdx);
            const rawParts = rawParams.split(",");
            const params: string[] = [];
            let isVariadic = false;
            for (const part of rawParts) {
              const pTrim = part.trim();
              if (!pTrim) continue;
              if (pTrim === "...") {
                isVariadic = true;
              } else {
                params.push(pTrim);
              }
            }
            const body = rest.slice(closeIdx + 1).trim();
            funcMacros.set(name, { params, isVariadic, body });
            objectMacros.delete(name);
            macroValues.delete(name);
          }
        } else {
          const body = rest.slice(rp).trim();
          funcMacros.delete(name);
          macroValues.set(name, body);
          objectMacros.set(name, body);
        }
      }
    } else if (kw === "undef") {
      let rp = 0;
      while (rp < rest.length && isSpaceOrTab(rest.charCodeAt(rp))) rp++;
      const nameStart = rp;
      while (rp < rest.length && isIdentPart(rest.charCodeAt(rp))) rp++;
      if (rp > nameStart) {
        const name = rest.slice(nameStart, rp);
        macros.delete(name);
        macroValues.delete(name);
        objectMacros.delete(name);
        funcMacros.delete(name);
      }
    }
  };

  while (i < len) {
    if (atLineStart) {
      let lineEnd = i;
      while (lineEnd < len && source.charCodeAt(lineEnd) !== 10) {
        lineEnd++;
      }
      const hasNewline = lineEnd < len && source.charCodeAt(lineEnd) === 10;
      const contentEnd = lineEnd > i && source.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;

      let firstNonWs = i;
      while (firstNonWs < contentEnd && isSpaceOrTab(source.charCodeAt(firstNonWs))) {
        firstNonWs++;
      }

      const startsDirective = !inBlockComment && firstNonWs < contentEnd && source.charCodeAt(firstNonWs) === 35;

      if (directiveContinuation || startsDirective) {
        let lastNonWs = contentEnd - 1;
        while (lastNonWs >= i && isSpaceOrTab(source.charCodeAt(lastNonWs))) {
          lastNonWs--;
        }
        const hasCont = lastNonWs >= i && source.charCodeAt(lastNonWs) === 92;
        const pieceEnd = hasCont ? lastNonWs : contentEnd;
        directiveBuf += (directiveBuf.length > 0 ? " " : "") + source.slice(i, pieceEnd);
        directiveContinuation = hasCont;

        if (!directiveContinuation) {
          processDirective(directiveBuf);
          directiveBuf = "";
        }

        for (let k = i; k < contentEnd; k++) out.push(" ");
        for (let k = contentEnd; k < lineEnd; k++) out.push(source[k]!);
        if (hasNewline) out.push("\n");
        i = lineEnd + (hasNewline ? 1 : 0);
        atLineStart = true;
        continue;
      }

      if (!isActive()) {
        for (let k = i; k < contentEnd; k++) out.push(" ");
        for (let k = contentEnd; k < lineEnd; k++) out.push(source[k]!);
        if (hasNewline) out.push("\n");
        i = lineEnd + (hasNewline ? 1 : 0);
        atLineStart = true;
        continue;
      }

      atLineStart = false;
    }

    // Active code character-by-character scan until newline
    const ch = source.charCodeAt(i);
    const next = i + 1 < len ? source.charCodeAt(i + 1) : 0;

    if (ch === 10) {
      out.push("\n");
      i++;
      atLineStart = true;
      continue;
    }
    if (ch === 13) {
      out.push("\r");
      i++;
      continue;
    }

    if (inBlockComment) {
      if (ch === 42 && next === 47) {
        out.push("*/");
        inBlockComment = false;
        i += 2;
      } else {
        out.push(source[i]!);
        i++;
      }
      continue;
    }

    if (ch === 34 || ch === 39) {
      const quote = ch;
      const start = i;
      i++;
      while (i < len) {
        const c = source.charCodeAt(i);
        if (c === 10) break;
        if (c === 92 && i + 1 < len) {
          if (source.charCodeAt(i + 1) === 10) break;
          i += 2;
        } else if (c === quote) {
          i++;
          break;
        } else {
          i++;
        }
      }
      out.push(source.slice(start, i));
      continue;
    }

    if (ch === 47 && next === 47) {
      const start = i;
      while (i < len && source.charCodeAt(i) !== 10 && source.charCodeAt(i) !== 13) i++;
      out.push(source.slice(start, i));
      continue;
    }

    if (ch === 47 && next === 42) {
      out.push("/*");
      inBlockComment = true;
      i += 2;
      continue;
    }

    if (isDigit(ch)) {
      const start = i;
      i++;
      while (i < len) {
        const c = source.charCodeAt(i);
        if ((c === 101 || c === 69 || c === 112 || c === 80) && i + 1 < len) {
          const nx = source.charCodeAt(i + 1);
          if (nx === 43 || nx === 45) {
            i += 2;
            continue;
          }
        }
        if (isIdentPart(c) || c === 46) i++;
        else break;
      }
      out.push(source.slice(start, i));
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(source.charCodeAt(i))) i++;
      const ident = source.slice(start, i);

      if (ident === "_Pragma") {
        const inv = scanMacroInvocationArgs(source, i, true);
        if (inv) {
          out.push(" ");
          for (let nl = 0; nl < inv.newlinesConsumed; nl++) out.push("\n");
          i = inv.endPos;
          continue;
        }
      }

      const fMacro = funcMacros.get(ident);
      if (fMacro) {
        const inv = scanMacroInvocationArgs(source, i, true);
        if (inv) {
          const actuals = splitMacroCallArgs(inv.rawArgs);
          const expanded = expandFunctionMacroBody(
            ident,
            fMacro,
            actuals,
            objectMacros,
            funcMacros,
            new Set<string>(),
            0,
          );
          out.push(expanded);
          for (let nl = 0; nl < inv.newlinesConsumed; nl++) out.push("\n");
          i = inv.endPos;
          continue;
        }
      }

      const objVal = objectMacros.get(ident);
      if (objVal !== undefined) {
        const activeSet = new Set<string>([ident]);
        const expandedObj = expandMacroString(objVal, objectMacros, funcMacros, activeSet, 1);
        const trimmedObj = expandedObj.trim();
        if (trimmedObj.length > 0 && !activeSet.has(trimmedObj) && funcMacros.has(trimmedObj)) {
          const inv = scanMacroInvocationArgs(source, i, true);
          if (inv) {
            const actuals = splitMacroCallArgs(inv.rawArgs);
            const fDef = funcMacros.get(trimmedObj)!;
            const expandedCall = expandFunctionMacroBody(
              trimmedObj,
              fDef,
              actuals,
              objectMacros,
              funcMacros,
              activeSet,
              1,
            );
            out.push(expandedCall);
            for (let nl = 0; nl < inv.newlinesConsumed; nl++) out.push("\n");
            i = inv.endPos;
            continue;
          }
        }
        out.push(expandedObj);
        continue;
      }

      out.push(ident);
      continue;
    }

    out.push(source[i]!);
    i++;
  }

  if (directiveBuf.length > 0) {
    processDirective(directiveBuf);
  }

  return {
    blanked: out.join(""),
    macros,
    macroValues,
    funcMacros,
    includedStdHeaders,
  };
}

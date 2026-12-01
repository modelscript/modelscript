// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Evaluates PSCAD SVG <cond> expressions against component parameters.
 * Supports relational comparisons (==, !=, <, <=, >, >=), logic (&&, ||, !),
 * parentheses, and case-insensitive parameter lookup with fallback to 0.
 */
export function evalPscadCond(expr: string, params: Record<string, unknown> | Map<string, unknown>): boolean {
  const trimmed = expr.trim();
  if (!trimmed || trimmed === "true" || trimmed === "1") return true;
  if (trimmed === "false" || trimmed === "0") return false;

  // Build lowercase lookup table for case-insensitive parameter matching
  const lowerMap = new Map<string, unknown>();
  if (params instanceof Map) {
    for (const [k, v] of params.entries()) {
      lowerMap.set(k.toLowerCase(), v);
    }
  } else if (params) {
    for (const [k, v] of Object.entries(params)) {
      lowerMap.set(k.toLowerCase(), v);
    }
  }

  // Tokenize: operators, parens, numbers (including negative), strings, identifiers
  const tokens: string[] = [];
  const tokenRegex = /\s*(==|!=|<=|>=|&&|\|\||[()!<>]|-?\d+(?:\.\d+)?|"[^"]*"|'[^']*'|[A-Za-z_][A-Za-z0-9_]*)\s*/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(trimmed)) !== null) {
    if (match[1]) tokens.push(match[1]);
  }
  if (tokens.length === 0) return true;

  let pos = 0;
  function peek(): string | undefined {
    return tokens[pos];
  }
  function consume(_expected?: string): string {
    const t = tokens[pos++];
    return t ?? "";
  }

  function parseOr(): boolean {
    let left = parseAnd();
    while (peek() === "||") {
      consume();
      const right = parseAnd();
      left = left || right;
    }
    return left;
  }

  function parseAnd(): boolean {
    let left = parseNot();
    while (peek() === "&&") {
      consume();
      const right = parseNot();
      left = left && right;
    }
    return left;
  }

  function parseNot(): boolean {
    if (peek() === "!") {
      consume();
      return !parseNot();
    }
    return parseRel();
  }

  function parseRel(): boolean {
    const leftVal = parseAtom();
    const op = peek();
    if (op === "==" || op === "!=" || op === "<" || op === "<=" || op === ">" || op === ">=") {
      consume();
      const rightVal = parseAtom();
      const numL = Number(leftVal);
      const numR = Number(rightVal);
      const isNum = !isNaN(numL) && !isNaN(numR);
      switch (op) {
        case "==":
          return isNum ? numL === numR : String(leftVal) === String(rightVal);
        case "!=":
          return isNum ? numL !== numR : String(leftVal) !== String(rightVal);
        case "<":
          return numL < numR;
        case "<=":
          return numL <= numR;
        case ">":
          return numL > numR;
        case ">=":
          return numL >= numR;
      }
    }
    if (typeof leftVal === "boolean") return leftVal;
    if (typeof leftVal === "number") return leftVal !== 0;
    if (typeof leftVal === "string") {
      if (leftVal.toLowerCase() === "true") return true;
      if (leftVal.toLowerCase() === "false") return false;
      const n = Number(leftVal);
      return !isNaN(n) ? n !== 0 : Boolean(leftVal);
    }
    return Boolean(leftVal);
  }

  function parseAtom(): unknown {
    const t = peek();
    if (!t) return 0;
    if (t === "(") {
      consume("(");
      const res = parseOr();
      if (peek() === ")") consume(")");
      return res;
    }
    consume();
    if (t === "true") return true;
    if (t === "false") return false;
    if (t.startsWith('"') || t.startsWith("'")) {
      return t.slice(1, -1);
    }
    if (t.trim() !== "") {
      const parsedNum = Number(t);
      if (!Number.isNaN(parsedNum)) {
        return parsedNum;
      }
    }
    let val = lowerMap.get(t.toLowerCase());
    if (val === undefined) {
      let endIdx = t.length;
      while (endIdx > 0 && t.charCodeAt(endIdx - 1) >= 48 && t.charCodeAt(endIdx - 1) <= 57) {
        endIdx--;
      }
      if (endIdx > 0 && endIdx < t.length) {
        val = lowerMap.get(t.slice(0, endIdx).toLowerCase());
      }
    }
    if (val !== undefined && val !== null) {
      if (typeof val === "boolean" || typeof val === "number") return val;
      const num = Number(val);
      return !isNaN(num) ? num : val;
    }
    return 0;
  }

  try {
    return parseOr();
  } catch {
    return true;
  }
}

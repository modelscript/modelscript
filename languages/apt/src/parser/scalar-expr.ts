// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared APT Scalar Arithmetic Expression Tokenizer, Validator, and Evaluator.
 *
 * Supports integer and floating-point literals (including leading-dot decimals
 * such as `.75` and `-.03`), scalar variable references, `+`, `-`, `*`, `/`, `**`,
 * parenthesized sub-expressions, and standard APT math functions (`SINF`, `COSF`,
 * `TANF`, `ATANF`, `ATAN2F`, `SQRTF`, `ABSF`, `EXPF`, `LOGF`).
 */

type ExprToken =
  | { kind: "num"; value: number }
  | { kind: "id"; value: string }
  | { kind: "op"; value: "+" | "-" | "*" | "/" | "**" }
  | { kind: "lparen" }
  | { kind: "rparen" }
  | { kind: "comma" };

const APT_MATH_FUNCTIONS = new Set<string>([
  "SINF",
  "COSF",
  "TANF",
  "ATANF",
  "ATAN2F",
  "SQRTF",
  "ABSF",
  "EXPF",
  "LOGF",
  "SIN",
  "COS",
  "TAN",
  "ATAN",
  "ATAN2",
  "SQRT",
  "ABS",
  "EXP",
  "LOG",
  "INT",
  "ANINT",
]);

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

/**
 * Tokenizes an APT scalar arithmetic expression, or returns `null` if invalid characters are present.
 */
export function tokenizeScalarExpr(expr: string): ExprToken[] | null {
  const tokens: ExprToken[] = [];
  let i = 0;
  const n = expr.length;

  while (i < n) {
    const ch = expr[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Number literal: digits with optional decimal, or leading dot `.digits`, with optional exponent
    if ((ch >= "0" && ch <= "9") || (ch === "." && i + 1 < n && expr[i + 1]! >= "0" && expr[i + 1]! <= "9")) {
      const rest = expr.slice(i);
      const m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest);
      if (!m) return null;
      const num = Number(m[0]);
      if (!Number.isFinite(num)) return null;
      tokens.push({ kind: "num", value: num });
      i += m[0].length;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      const rest = expr.slice(i);
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
      if (!m) return null;
      tokens.push({ kind: "id", value: m[0].toUpperCase() });
      i += m[0].length;
      continue;
    }

    if (ch === "*" && expr[i + 1] === "*") {
      tokens.push({ kind: "op", value: "**" });
      i += 2;
      continue;
    }
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/") {
      tokens.push({ kind: "op", value: ch });
      i++;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen" });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen" });
      i++;
      continue;
    }
    if (ch === ",") {
      tokens.push({ kind: "comma" });
      i++;
      continue;
    }

    return null;
  }

  return tokens;
}

/**
 * Extracts all scalar variable identifiers referenced in an arithmetic expression.
 */
export function extractScalarIdentifiers(expr: string): string[] {
  const tokens = tokenizeScalarExpr(expr);
  if (!tokens) return [];
  const refs: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind === "id") {
      const next = tokens[i + 1];
      if (next?.kind === "lparen" && APT_MATH_FUNCTIONS.has(tok.value)) {
        continue;
      }
      if (tok.value === "PI") continue;
      refs.push(tok.value);
    }
  }
  return refs;
}

class ExprParser {
  private pos = 0;

  constructor(
    private readonly tokens: ExprToken[],
    private readonly resolveId: (name: string) => number | null,
  ) {}

  parse(): number | null {
    if (this.tokens.length === 0) return null;
    const val = this.parseAddSub();
    if (val === null || this.pos !== this.tokens.length) return null;
    return Number.isFinite(val) ? val : null;
  }

  private peek(): ExprToken | undefined {
    return this.tokens[this.pos];
  }

  private consume(): ExprToken | undefined {
    return this.tokens[this.pos++];
  }

  private parseAddSub(): number | null {
    let left = this.parseMulDiv();
    if (left === null) return null;
    while (true) {
      const tok = this.peek();
      if (tok?.kind === "op" && (tok.value === "+" || tok.value === "-")) {
        this.consume();
        const right = this.parseMulDiv();
        if (right === null) return null;
        left = tok.value === "+" ? left + right : left - right;
      } else {
        break;
      }
    }
    return left;
  }

  private parseMulDiv(): number | null {
    let left = this.parsePower();
    if (left === null) return null;
    while (true) {
      const tok = this.peek();
      if (tok?.kind === "op" && (tok.value === "*" || tok.value === "/")) {
        this.consume();
        const right = this.parsePower();
        if (right === null) return null;
        if (tok.value === "/") {
          if (Math.abs(right) < 1e-15) return null;
          left = left / right;
        } else {
          left = left * right;
        }
      } else {
        break;
      }
    }
    return left;
  }

  private parsePower(): number | null {
    const base = this.parseUnary();
    if (base === null) return null;
    const tok = this.peek();
    if (tok?.kind === "op" && tok.value === "**") {
      this.consume();
      const exp = this.parsePower();
      if (exp === null) return null;
      return Math.pow(base, exp);
    }
    return base;
  }

  private parseUnary(): number | null {
    const tok = this.peek();
    if (tok?.kind === "op" && (tok.value === "+" || tok.value === "-")) {
      this.consume();
      const inner = this.parseUnary();
      if (inner === null) return null;
      return tok.value === "-" ? -inner : inner;
    }
    return this.parsePrimary();
  }

  private parsePrimary(): number | null {
    const tok = this.consume();
    if (!tok) return null;

    if (tok.kind === "num") {
      return tok.value;
    }

    if (tok.kind === "lparen") {
      const inner = this.parseAddSub();
      const close = this.consume();
      if (inner === null || close?.kind !== "rparen") return null;
      return inner;
    }

    if (tok.kind === "id") {
      if (this.peek()?.kind === "lparen") {
        this.consume(); // '('
        const args: number[] = [];
        if (this.peek()?.kind !== "rparen") {
          while (true) {
            const argVal = this.parseAddSub();
            if (argVal === null) return null;
            args.push(argVal);
            if (this.peek()?.kind === "comma") {
              this.consume();
              continue;
            }
            break;
          }
        }
        const close = this.consume();
        if (close?.kind !== "rparen") return null;
        return evalMathFunction(tok.value, args);
      }
      if (tok.value === "PI") return Math.PI;
      return this.resolveId(tok.value);
    }

    return null;
  }
}

function evalMathFunction(fn: string, args: number[]): number | null {
  if (args.length === 0) return null;
  const a = args[0]!;
  switch (fn) {
    case "SINF":
    case "SIN":
      return Math.sin(a * DEG_TO_RAD);
    case "COSF":
    case "COS":
      return Math.cos(a * DEG_TO_RAD);
    case "TANF":
    case "TAN":
      return Math.tan(a * DEG_TO_RAD);
    case "ATANF":
    case "ATAN":
      return Math.atan(a) * RAD_TO_DEG;
    case "ATAN2F":
    case "ATAN2":
      if (args.length < 2) return null;
      return Math.atan2(a, args[1]!) * RAD_TO_DEG;
    case "SQRTF":
    case "SQRT":
      return a >= 0 ? Math.sqrt(a) : null;
    case "ABSF":
    case "ABS":
      return Math.abs(a);
    case "EXPF":
    case "EXP":
      return Math.exp(a);
    case "LOGF":
    case "LOG":
      return a > 0 ? Math.log(a) : null;
    case "INT":
      return Math.trunc(a);
    case "ANINT":
      return Math.round(a);
    default:
      return null;
  }
}

/**
 * Checks whether a string is syntactically a valid APT scalar arithmetic expression
 * (treating all identifier references as `1.0`).
 */
export function isValidScalarExprSyntax(expr: string): boolean {
  const tokens = tokenizeScalarExpr(expr);
  if (!tokens || tokens.length === 0) return false;
  // Top-level commas are not valid in scalar expressions (only inside function calls)
  const parser = new ExprParser(tokens, () => 1.0);
  return parser.parse() !== null;
}

/**
 * Evaluates an APT scalar arithmetic expression against a map of scalar variables.
 * Returns `null` if the expression is invalid, references an undefined scalar, or produces a non-finite value.
 */
export function evalScalarExpr(expr: string | undefined, scalars: ReadonlyMap<string, number>): number | null {
  if (expr === undefined) return null;
  const trimmed = expr.trim();
  if (!trimmed) return null;
  const tokens = tokenizeScalarExpr(trimmed);
  if (!tokens) return null;
  const parser = new ExprParser(tokens, (name) => scalars.get(name) ?? null);
  return parser.parse();
}

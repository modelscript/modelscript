// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom Tokenizer & Recursive-Descent Parser for LISP 1.5 (1958) and Macsyma (1968).
 *
 * Supports:
 * - LISP 1.5 S-expressions: `(DEFUN ...)`, `(SETQ ...)`, `(LAMBDA ...)`, `(COND ...)`, `(LET ...)`,
 *   `(QUOTE ...)`, quoted forms `'x` / `'(...)`, prefix arithmetic/relational/logical forms, and `;` line comments.
 * - Macsyma computer algebra: infix `:` and `:=` assignments, `lhs = rhs` equations, `diff(...)`,
 *   `integrate(...)`, `solve(...)`, `ode2(...)`, `'diff(...)` noun forms, `;` / `$` terminators, and slash-star block comments.
 */

import { LispErrorCode } from "../errors.js";
import type {
  LispBinaryOp,
  LispComment,
  LispCondClause,
  LispDefunDecl,
  LispDialect,
  LispEquationStmt,
  LispExpr,
  LispLetBinding,
  LispParseError,
  LispProgram,
  LispSetqStmt,
  LispSpan,
  LispStatement,
} from "../types.js";

type TokenKind =
  | "lparen"
  | "rparen"
  | "lbracket"
  | "rbracket"
  | "comma"
  | "quote"
  | "semi"
  | "dollar"
  | "op"
  | "number"
  | "string"
  | "ident"
  | "eof";

interface Token {
  kind: TokenKind;
  text: string;
  isInteger?: boolean | undefined;
  span: LispSpan;
}

interface LexResult {
  tokens: Token[];
  comments: LispComment[];
  errors: LispParseError[];
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isAlpha(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z");
}

function isIdentStart(ch: string): boolean {
  return isAlpha(ch) || ch === "_" || ch === "%";
}

function isIdentPart(ch: string): boolean {
  return isAlpha(ch) || isDigit(ch) || ch === "_" || ch === "?" || ch === "!";
}

function deriveProgramName(uri: string, functions: LispDefunDecl[]): string {
  const clean = uri.replace(/\\/g, "/");
  const base = clean.split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  if (stem && stem !== "sample" && stem !== "untitled") {
    return stem;
  }
  const firstFn = functions[0];
  if (firstFn) return firstFn.name;
  return stem || "lisp_program";
}

function makeSpan(
  startOffset: number,
  endOffset: number,
  line: number,
  col: number,
  endLine?: number,
  endCol?: number,
): LispSpan {
  return {
    startOffset,
    endOffset,
    line,
    col,
    ...(endLine !== undefined ? { endLine } : {}),
    ...(endCol !== undefined ? { endCol } : {}),
  };
}

function lexLisp(text: string, uri: string): LexResult {
  const lowerUri = uri.toLowerCase();
  const forceMacsymaSemi = lowerUri.endsWith(".mac") || lowerUri.endsWith(".max");

  const tokens: Token[] = [];
  const comments: LispComment[] = [];
  const errors: LispParseError[] = [];

  let pos = 0;
  let line = 1;
  let col = 1;
  let parenDepth = 0;
  let inMacsymaStmt = false;

  const peek = (offset: number = 0): string => text[pos + offset] ?? "";

  const advance = (): string => {
    const ch = text[pos] ?? "";
    pos++;
    if (ch === "\n") {
      line++;
      col = 1;
    } else {
      col++;
    }
    return ch;
  };

  while (pos < text.length) {
    const ch = peek();

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      advance();
      continue;
    }

    // Block comment /* ... */
    if (ch === "/" && peek(1) === "*") {
      const startOffset = pos;
      const startLine = line;
      const startCol = col;
      advance();
      advance();
      let closed = false;
      const bodyStart = pos;
      let bodyEnd = pos;
      while (pos < text.length) {
        if (peek() === "*" && peek(1) === "/") {
          bodyEnd = pos;
          advance();
          advance();
          closed = true;
          break;
        }
        advance();
      }
      if (!closed) {
        errors.push({
          code: LispErrorCode.UNTERMINATED_COMMENT.code,
          id: LispErrorCode.UNTERMINATED_COMMENT.id,
          rule: LispErrorCode.UNTERMINATED_COMMENT.rule,
          message: LispErrorCode.UNTERMINATED_COMMENT.message(),
          span: makeSpan(startOffset, pos, startLine, startCol, line, col),
        });
      } else {
        comments.push({
          text: text.slice(bodyStart, bodyEnd).trim(),
          style: "block",
          span: makeSpan(startOffset, pos, startLine, startCol, line, col),
        });
      }
      continue;
    }

    // Semicolon: Macsyma statement terminator vs LISP line comment
    if (ch === ";") {
      const treatAsTerminator = forceMacsymaSemi || (parenDepth === 0 && inMacsymaStmt);
      const startOffset = pos;
      const startLine = line;
      const startCol = col;
      if (treatAsTerminator) {
        advance();
        tokens.push({
          kind: "semi",
          text: ";",
          span: makeSpan(startOffset, pos, startLine, startCol, line, col),
        });
        inMacsymaStmt = false;
      } else {
        advance();
        const bodyStart = pos;
        while (pos < text.length && peek() !== "\n" && peek() !== "\r") {
          advance();
        }
        comments.push({
          text: text.slice(bodyStart, pos).trim(),
          style: "semicolon",
          span: makeSpan(startOffset, pos, startLine, startCol, line, col),
        });
      }
      continue;
    }

    // Double-quoted string literal
    if (ch === '"') {
      const startOffset = pos;
      const startLine = line;
      const startCol = col;
      advance();
      let value = "";
      let closed = false;
      while (pos < text.length) {
        const cur = advance();
        if (cur === "\\") {
          if (pos < text.length) {
            value += advance();
          }
        } else if (cur === '"') {
          closed = true;
          break;
        } else {
          value += cur;
        }
      }
      if (!closed) {
        errors.push({
          code: LispErrorCode.SYNTAX_ERROR.code,
          id: LispErrorCode.SYNTAX_ERROR.id,
          rule: LispErrorCode.SYNTAX_ERROR.rule,
          message: LispErrorCode.SYNTAX_ERROR.message("Unterminated string literal"),
          span: makeSpan(startOffset, pos, startLine, startCol, line, col),
        });
      }
      tokens.push({
        kind: "string",
        text: value,
        span: makeSpan(startOffset, pos, startLine, startCol, line, col),
      });
      continue;
    }

    const startOffset = pos;
    const startLine = line;
    const startCol = col;

    if (ch === "(") {
      advance();
      parenDepth++;
      tokens.push({
        kind: "lparen",
        text: "(",
        span: makeSpan(startOffset, pos, startLine, startCol, line, col),
      });
      continue;
    }

    if (ch === ")") {
      advance();
      if (parenDepth > 0) parenDepth--;
      tokens.push({
        kind: "rparen",
        text: ")",
        span: makeSpan(startOffset, pos, startLine, startCol, line, col),
      });
      continue;
    }

    if (ch === "[") {
      advance();
      if (parenDepth === 0) inMacsymaStmt = true;
      tokens.push({
        kind: "lbracket",
        text: "[",
        span: makeSpan(startOffset, pos, startLine, startCol, line, col),
      });
      continue;
    }

    if (ch === "]") {
      advance();
      tokens.push({
        kind: "rbracket",
        text: "]",
        span: makeSpan(startOffset, pos, startLine, startCol, line, col),
      });
      continue;
    }

    if (ch === ",") {
      advance();
      if (parenDepth === 0) inMacsymaStmt = true;
      tokens.push({
        kind: "comma",
        text: ",",
        span: makeSpan(startOffset, pos, startLine, startCol, line, col),
      });
      continue;
    }

    if (ch === "'") {
      advance();
      tokens.push({
        kind: "quote",
        text: "'",
        span: makeSpan(startOffset, pos, startLine, startCol, line, col),
      });
      continue;
    }

    if (ch === "$") {
      advance();
      inMacsymaStmt = false;
      tokens.push({
        kind: "dollar",
        text: "$",
        span: makeSpan(startOffset, pos, startLine, startCol, line, col),
      });
      continue;
    }

    // Signed negative number literal when '-' is immediately followed by digit or '.digit'
    // and not preceded by a value token in infix position
    const prevTok = tokens[tokens.length - 1];
    const prevIsValue =
      prevTok !== undefined &&
      (prevTok.kind === "number" ||
        prevTok.kind === "ident" ||
        prevTok.kind === "rparen" ||
        prevTok.kind === "rbracket");
    const startsNegNumber =
      ch === "-" && (parenDepth > 0 || !prevIsValue) && (isDigit(peek(1)) || (peek(1) === "." && isDigit(peek(2))));

    if (isDigit(ch) || (ch === "." && isDigit(peek(1))) || startsNegNumber) {
      let raw = "";
      if (ch === "-") {
        raw += advance();
      }
      let hasDot = false;
      let hasExp = false;
      while (pos < text.length && isDigit(peek())) {
        raw += advance();
      }
      if (peek() === "." && (isDigit(peek(1)) || raw.length > 0)) {
        hasDot = true;
        raw += advance();
        while (pos < text.length && isDigit(peek())) {
          raw += advance();
        }
      }
      const expChar = peek();
      if (
        (expChar === "e" || expChar === "E" || expChar === "d" || expChar === "D") &&
        (isDigit(peek(1)) || ((peek(1) === "+" || peek(1) === "-") && isDigit(peek(2))))
      ) {
        hasExp = true;
        raw += advance();
        if (peek() === "+" || peek() === "-") {
          raw += advance();
        }
        while (pos < text.length && isDigit(peek())) {
          raw += advance();
        }
      }
      const numVal = Number(raw.replace(/[dD]/, "e"));
      if (parenDepth === 0) inMacsymaStmt = true;
      tokens.push({
        kind: "number",
        text: raw,
        isInteger: !hasDot && !hasExp,
        span: makeSpan(startOffset, pos, startLine, startCol, line, col),
      });
      if (Number.isNaN(numVal)) {
        errors.push({
          code: LispErrorCode.SYNTAX_ERROR.code,
          id: LispErrorCode.SYNTAX_ERROR.id,
          rule: LispErrorCode.SYNTAX_ERROR.rule,
          message: LispErrorCode.SYNTAX_ERROR.message(`Invalid numeric literal '${raw}'`),
          span: makeSpan(startOffset, pos, startLine, startCol, line, col),
        });
      }
      continue;
    }

    // Multi-character operators
    const two = ch + peek(1);
    if (two === ":=" || two === "<=" || two === ">=" || two === "/=" || two === "!=" || two === "**") {
      advance();
      advance();
      if (parenDepth === 0) inMacsymaStmt = true;
      tokens.push({
        kind: "op",
        text: two,
        span: makeSpan(startOffset, pos, startLine, startCol, line, col),
      });
      continue;
    }

    // Single-character operators
    if (
      ch === ":" ||
      ch === "=" ||
      ch === "<" ||
      ch === ">" ||
      ch === "+" ||
      ch === "-" ||
      ch === "*" ||
      ch === "/" ||
      ch === "^" ||
      ch === "#"
    ) {
      advance();
      if (parenDepth === 0) inMacsymaStmt = true;
      tokens.push({
        kind: "op",
        text: ch,
        span: makeSpan(startOffset, pos, startLine, startCol, line, col),
      });
      continue;
    }

    // Identifiers / Symbols (allow hyphenated LISP symbols inside S-expressions or when quoted)
    if (isIdentStart(ch)) {
      let ident = advance();
      const allowHyphens = parenDepth > 0 || !inMacsymaStmt;
      while (pos < text.length) {
        const next = peek();
        if (isIdentPart(next)) {
          ident += advance();
        } else if (allowHyphens && next === "-" && isIdentStart(peek(1))) {
          ident += advance();
        } else {
          break;
        }
      }
      if (parenDepth === 0) inMacsymaStmt = true;
      tokens.push({
        kind: "ident",
        text: ident,
        span: makeSpan(startOffset, pos, startLine, startCol, line, col),
      });
      continue;
    }

    // Unexpected character
    const bad = advance();
    errors.push({
      code: LispErrorCode.SYNTAX_ERROR.code,
      id: LispErrorCode.SYNTAX_ERROR.id,
      rule: LispErrorCode.SYNTAX_ERROR.rule,
      message: LispErrorCode.SYNTAX_ERROR.message(`Unexpected character '${bad}'`),
      span: makeSpan(startOffset, pos, startLine, startCol, line, col),
    });
  }

  tokens.push({
    kind: "eof",
    text: "",
    span: makeSpan(pos, pos, line, col, line, col),
  });

  return { tokens, comments, errors };
}

function mergeSpans(a: LispSpan, b: LispSpan): LispSpan {
  return {
    startOffset: a.startOffset,
    endOffset: b.endOffset,
    line: a.line,
    col: a.col,
    ...(b.endLine !== undefined ? { endLine: b.endLine } : {}),
    ...(b.endCol !== undefined ? { endCol: b.endCol } : {}),
  };
}

function exprSpan(expr: LispExpr, fallback: LispSpan): LispSpan {
  return expr.span ?? fallback;
}

function isSexprBinaryOp(name: string): LispBinaryOp | null {
  switch (name.toUpperCase()) {
    case "+":
    case "-":
    case "*":
    case "/":
    case "^":
    case "**":
    case "=":
    case "<":
    case "<=":
    case ">":
    case ">=":
    case "/=":
    case "!=":
      return name as LispBinaryOp;
    case "EXPT":
      return "^";
    case "AND":
      return "and";
    case "OR":
      return "or";
    default:
      return null;
  }
}

function foldBinaryExpr(op: LispBinaryOp, args: LispExpr[], span: LispSpan): LispExpr {
  if (args.length === 0) {
    return {
      kind: "number",
      value: op === "*" ? 1 : 0,
      isInteger: true,
      raw: op === "*" ? "1" : "0",
      span,
    };
  }
  if (args.length === 1) {
    const only = args[0]!;
    if (op === "-") {
      return { kind: "unary", op: "-", operand: only, span };
    }
    if (op === "+") {
      return { kind: "unary", op: "+", operand: only, span };
    }
    return only;
  }
  let acc = args[0]!;
  for (let i = 1; i < args.length; i++) {
    const rhs = args[i]!;
    acc = {
      kind: "binary",
      op,
      left: acc,
      right: rhs,
      span,
    };
  }
  return acc;
}

/**
 * Parses a LISP 1.5 or Macsyma source string into a `LispProgram`.
 */
export function parseLisp(text: string, uri: string = "sample.lsp"): LispProgram {
  const lex = lexLisp(text, uri);
  const tokens = lex.tokens;
  const parseDiagnostics: LispParseError[] = [...lex.errors];

  const functions: LispDefunDecl[] = [];
  const assignments: LispSetqStmt[] = [];
  const equations: LispEquationStmt[] = [];
  const statements: LispStatement[] = [];

  let cursor = 0;
  let sawLisp = false;
  let sawMacsyma = false;

  const peek = (offset: number = 0): Token => {
    const t = tokens[cursor + offset];
    if (t) return t;
    return tokens[tokens.length - 1]!;
  };

  const advance = (): Token => {
    const t = peek();
    if (cursor < tokens.length - 1) {
      cursor++;
    }
    return t;
  };

  const pushSyntaxError = (message: string, span: LispSpan): void => {
    parseDiagnostics.push({
      code: LispErrorCode.SYNTAX_ERROR.code,
      id: LispErrorCode.SYNTAX_ERROR.id,
      rule: LispErrorCode.SYNTAX_ERROR.rule,
      message: LispErrorCode.SYNTAX_ERROR.message(message),
      span,
    });
  };

  const pushParenError = (detail: string, span: LispSpan): void => {
    parseDiagnostics.push({
      code: LispErrorCode.UNBALANCED_PARENS.code,
      id: LispErrorCode.UNBALANCED_PARENS.id,
      rule: LispErrorCode.UNBALANCED_PARENS.rule,
      message: LispErrorCode.UNBALANCED_PARENS.message(detail),
      span,
    });
  };

  function makeSpecialCallExpr(
    callee: string,
    args: LispExpr[],
    style: "sexpr" | "infix",
    span: LispSpan,
    quoted?: boolean,
  ): LispExpr {
    const lower = callee.toLowerCase();
    if (lower === "diff" && (args.length === 2 || args.length === 3)) {
      const targetExpr = args[0]!;
      const varArg = args[1]!;
      const variable = varArg.kind === "symbol" ? varArg.name : "t";
      let order = 1;
      if (args.length === 3) {
        const orderArg = args[2]!;
        if (orderArg.kind === "number" && Number.isFinite(orderArg.value)) {
          order = Math.max(1, Math.trunc(orderArg.value));
        }
      }
      return {
        kind: "diff",
        expr: targetExpr,
        variable,
        order,
        ...(quoted ? { quoted: true } : {}),
        span,
      };
    }
    if (lower === "integrate" && args.length >= 2 && args.length <= 4) {
      const integrand = args[0]!;
      const varArg = args[1]!;
      const variable = varArg.kind === "symbol" ? varArg.name : "x";
      const lowerBound = args[2];
      const upperBound = args[3];
      return {
        kind: "integrate",
        expr: integrand,
        variable,
        ...(lowerBound !== undefined ? { lower: lowerBound } : {}),
        ...(upperBound !== undefined ? { upper: upperBound } : {}),
        ...(quoted ? { quoted: true } : {}),
        span,
      };
    }
    if (lower === "solve" && args.length === 2) {
      const eqExpr = args[0]!;
      const varArg = args[1]!;
      const variable = varArg.kind === "symbol" ? varArg.name : "x";
      return {
        kind: "solve",
        equation: eqExpr,
        variable,
        span,
      };
    }
    return {
      kind: "call",
      callee,
      args,
      style,
      ...(quoted ? { quoted: true } : {}),
      span,
    };
  }

  function applyQuote(expr: LispExpr, quoteSpan: LispSpan): LispExpr {
    const span = mergeSpans(quoteSpan, exprSpan(expr, quoteSpan));
    switch (expr.kind) {
      case "symbol":
        return { ...expr, quoted: true, span };
      case "call":
        return { ...expr, quoted: true, span };
      case "diff":
        return { ...expr, quoted: true, span };
      case "integrate":
        return { ...expr, quoted: true, span };
      case "list":
        return { ...expr, quoted: true, span };
      default:
        return { ...expr, span };
    }
  }

  function parseRawListExpr(parseElem: () => LispExpr = parseSExpr): LispExpr {
    if (peek().kind !== "lparen") {
      return parseSExpr();
    }
    const openTok = advance();
    const elements: LispExpr[] = [];
    let closed = false;
    while (peek().kind !== "eof") {
      if (peek().kind === "rparen") {
        const closeTok = advance();
        closed = true;
        return {
          kind: "list",
          elements,
          span: mergeSpans(openTok.span, closeTok.span),
        };
      }
      elements.push(parseElem());
    }
    if (!closed) {
      pushParenError("Unclosed '(' in S-expression", openTok.span);
    }
    const lastSpan = elements.length > 0 ? exprSpan(elements[elements.length - 1]!, openTok.span) : openTok.span;
    return {
      kind: "list",
      elements,
      span: mergeSpans(openTok.span, lastSpan),
    };
  }

  function parseSExpr(): LispExpr {
    const tok = peek();

    if (tok.kind === "quote") {
      const qTok = advance();
      if (peek().kind === "eof" || peek().kind === "rparen") {
        pushSyntaxError("Expected expression after quote", qTok.span);
        return { kind: "symbol", name: "NIL", quoted: true, span: qTok.span };
      }
      const inner = parseSExpr();
      return applyQuote(inner, qTok.span);
    }

    if (tok.kind === "number") {
      advance();
      return {
        kind: "number",
        value: Number(tok.text.replace(/[dD]/, "e")),
        isInteger: tok.isInteger ?? true,
        raw: tok.text,
        span: tok.span,
      };
    }

    if (tok.kind === "string") {
      advance();
      return {
        kind: "string",
        value: tok.text,
        span: tok.span,
      };
    }

    if (tok.kind === "ident") {
      advance();
      const upper = tok.text.toUpperCase();
      if (upper === "T" || upper === "TRUE") {
        return { kind: "boolean", value: true, raw: tok.text, span: tok.span };
      }
      if (upper === "NIL" || upper === "FALSE") {
        return { kind: "boolean", value: false, raw: tok.text, span: tok.span };
      }
      return { kind: "symbol", name: tok.text, span: tok.span };
    }

    if (tok.kind === "op") {
      advance();
      return { kind: "symbol", name: tok.text, span: tok.span };
    }

    if (tok.kind === "lparen") {
      const openTok = advance();
      if (peek().kind === "rparen") {
        const closeTok = advance();
        return {
          kind: "list",
          elements: [],
          span: mergeSpans(openTok.span, closeTok.span),
        };
      }

      const items: LispExpr[] = [];
      let closed = false;
      const head = parseSExpr();
      items.push(head);
      const headUpper = head.kind === "symbol" ? head.name.toUpperCase() : "";
      while (peek().kind !== "eof") {
        if (peek().kind === "rparen") {
          const closeTok = advance();
          closed = true;
          const span = mergeSpans(openTok.span, closeTok.span);
          return buildListOrForm(items, span);
        }
        if (headUpper === "DEFUN" && items.length === 2) {
          items.push(parseRawListExpr());
        } else if (headUpper === "LAMBDA" && items.length === 1) {
          items.push(parseRawListExpr());
        } else if (headUpper === "COND") {
          items.push(parseRawListExpr());
        } else if (headUpper === "LET" && items.length === 1) {
          items.push(parseRawListExpr(() => parseRawListExpr()));
        } else {
          items.push(parseSExpr());
        }
      }
      if (!closed) {
        pushParenError("Unclosed '(' in S-expression", openTok.span);
      }
      const lastSpan = items.length > 0 ? exprSpan(items[items.length - 1]!, openTok.span) : openTok.span;
      return buildListOrForm(items, mergeSpans(openTok.span, lastSpan));
    }

    advance();
    pushSyntaxError(`Unexpected token '${tok.text || tok.kind}' in S-expression`, tok.span);
    return { kind: "symbol", name: "NIL", span: tok.span };
  }

  function buildListOrForm(items: LispExpr[], span: LispSpan): LispExpr {
    if (items.length === 0) {
      return { kind: "list", elements: [], span };
    }

    const head = items[0]!;
    if (head.kind !== "symbol" && head.kind !== "boolean") {
      return { kind: "list", elements: items, span };
    }

    const headName = head.kind === "boolean" ? head.raw : head.name;
    const upper = headName.toUpperCase();
    const args = items.slice(1);

    if (upper === "QUOTE" && args.length === 1) {
      return applyQuote(args[0]!, span);
    }

    if (upper === "NOT") {
      if (args.length === 1) {
        return { kind: "unary", op: "not", operand: args[0]!, span };
      }
      return { kind: "call", callee: headName, args, style: "sexpr", span };
    }

    if (upper === "LAMBDA") {
      if (args.length >= 2 && args[0]!.kind === "list") {
        const paramList = args[0]!;
        const validParams = paramList.elements.every((e) => e.kind === "symbol");
        if (validParams) {
          const params = paramList.elements.map((e) => (e.kind === "symbol" ? e.name : ""));
          return {
            kind: "lambda",
            params,
            body: args.slice(1),
            span,
          };
        }
      }
      return { kind: "call", callee: headName, args, style: "sexpr", span };
    }

    if (upper === "COND") {
      if (args.length > 0 && args.every((c) => c.kind === "list" && c.elements.length >= 2)) {
        const clauses: LispCondClause[] = args.map((c) => {
          const list = c as Extract<LispExpr, { kind: "list" }>;
          return {
            test: list.elements[0]!,
            result: list.elements[list.elements.length - 1]!,
            ...(list.span ? { span: list.span } : {}),
          };
        });
        return { kind: "cond", clauses, span };
      }
      return { kind: "call", callee: headName, args, style: "sexpr", span };
    }

    if (upper === "LET") {
      if (
        args.length >= 2 &&
        args[0]!.kind === "list" &&
        args[0]!.elements.every((b) => b.kind === "list" && b.elements.length === 2 && b.elements[0]!.kind === "symbol")
      ) {
        const bindings: LispLetBinding[] = args[0]!.elements.map((b) => {
          const pair = b as Extract<LispExpr, { kind: "list" }>;
          const nameSym = pair.elements[0]! as Extract<LispExpr, { kind: "symbol" }>;
          return {
            name: nameSym.name,
            value: pair.elements[1]!,
            span: pair.span ?? span,
          };
        });
        return { kind: "let", bindings, body: args.slice(1), span };
      }
      return { kind: "call", callee: headName, args, style: "sexpr", span };
    }

    const binOp = isSexprBinaryOp(upper);
    if (binOp !== null) {
      if (upper === "EXPT" && args.length !== 2) {
        return { kind: "call", callee: headName, args, style: "sexpr", span };
      }
      return foldBinaryExpr(binOp, args, span);
    }

    return makeSpecialCallExpr(headName, args, "sexpr", span);
  }

  function parseTopLevelSExpr(): void {
    sawLisp = true;
    const tok = peek();
    if (tok.kind === "quote") {
      const qTok = advance();
      const inner = parseSExpr();
      const quoted = applyQuote(inner, qTok.span);
      const span = exprSpan(quoted, qTok.span);
      statements.push({ kind: "expr", expr: quoted, dialect: "lisp", span });
      return;
    }

    const expr = parseSExpr();
    const span = exprSpan(expr, tok.span);

    if (expr.kind === "call" && expr.style === "sexpr") {
      const upper = expr.callee.toUpperCase();
      if (upper === "DEFUN" && expr.args.length >= 3) {
        const nameExpr = expr.args[0]!;
        const paramListExpr = expr.args[1]!;
        if (
          nameExpr.kind === "symbol" &&
          paramListExpr.kind === "list" &&
          paramListExpr.elements.every((p) => p.kind === "symbol")
        ) {
          const params = paramListExpr.elements.map((p) => (p.kind === "symbol" ? p.name : ""));
          const decl: LispDefunDecl = {
            kind: "defun",
            name: nameExpr.name,
            params,
            body: expr.args.slice(2),
            dialect: "lisp",
            span,
          };
          functions.push(decl);
          statements.push(decl);
          return;
        }
      }

      if (upper === "SETQ" && expr.args.length >= 2 && expr.args.length % 2 === 0) {
        let allValid = true;
        for (let i = 0; i < expr.args.length; i += 2) {
          if (expr.args[i]!.kind !== "symbol") {
            allValid = false;
            break;
          }
        }
        if (allValid) {
          for (let i = 0; i < expr.args.length; i += 2) {
            const sym = expr.args[i]! as Extract<LispExpr, { kind: "symbol" }>;
            const val = expr.args[i + 1]!;
            const rawValue = text.slice(exprSpan(val, span).startOffset, exprSpan(val, span).endOffset);
            const stmt: LispSetqStmt = {
              kind: "setq",
              target: sym.name,
              value: val,
              rawValue,
              dialect: "lisp",
              span,
            };
            assignments.push(stmt);
            statements.push(stmt);
          }
          return;
        }
      }
    }

    statements.push({ kind: "expr", expr, dialect: "lisp", span });
  }

  // ── Macsyma Infix Expression Parser ──

  function parseMacsymaExpr(): LispExpr {
    return parseMacsymaEq();
  }

  function parseMacsymaEq(): LispExpr {
    let left = parseMacsymaOr();
    if (peek().kind === "op" && peek().text === "=") {
      advance();
      const right = parseMacsymaOr();
      left = {
        kind: "binary",
        op: "=",
        left,
        right,
        span: mergeSpans(exprSpan(left, peek().span), exprSpan(right, peek().span)),
      };
    }
    return left;
  }

  function parseMacsymaOr(): LispExpr {
    let left = parseMacsymaAnd();
    while (peek().kind === "ident" && peek().text.toLowerCase() === "or") {
      advance();
      const right = parseMacsymaAnd();
      left = {
        kind: "binary",
        op: "or",
        left,
        right,
        span: mergeSpans(exprSpan(left, peek().span), exprSpan(right, peek().span)),
      };
    }
    return left;
  }

  function parseMacsymaAnd(): LispExpr {
    let left = parseMacsymaRel();
    while (peek().kind === "ident" && peek().text.toLowerCase() === "and") {
      advance();
      const right = parseMacsymaRel();
      left = {
        kind: "binary",
        op: "and",
        left,
        right,
        span: mergeSpans(exprSpan(left, peek().span), exprSpan(right, peek().span)),
      };
    }
    return left;
  }

  function parseMacsymaRel(): LispExpr {
    let left = parseMacsymaAdd();
    while (
      peek().kind === "op" &&
      (peek().text === "<" ||
        peek().text === "<=" ||
        peek().text === ">" ||
        peek().text === ">=" ||
        peek().text === "#" ||
        peek().text === "!=")
    ) {
      const opTok = advance();
      const right = parseMacsymaAdd();
      const op: LispBinaryOp = opTok.text === "#" ? "!=" : (opTok.text as LispBinaryOp);
      left = {
        kind: "binary",
        op,
        left,
        right,
        span: mergeSpans(exprSpan(left, opTok.span), exprSpan(right, opTok.span)),
      };
    }
    return left;
  }

  function parseMacsymaAdd(): LispExpr {
    let left = parseMacsymaMul();
    while (peek().kind === "op" && (peek().text === "+" || peek().text === "-")) {
      const opTok = advance();
      const right = parseMacsymaMul();
      left = {
        kind: "binary",
        op: opTok.text as "+" | "-",
        left,
        right,
        span: mergeSpans(exprSpan(left, opTok.span), exprSpan(right, opTok.span)),
      };
    }
    return left;
  }

  function parseMacsymaMul(): LispExpr {
    let left = parseMacsymaPow();
    while (peek().kind === "op" && (peek().text === "*" || peek().text === "/")) {
      const opTok = advance();
      const right = parseMacsymaPow();
      left = {
        kind: "binary",
        op: opTok.text as "*" | "/",
        left,
        right,
        span: mergeSpans(exprSpan(left, opTok.span), exprSpan(right, opTok.span)),
      };
    }
    return left;
  }

  function parseMacsymaPow(): LispExpr {
    const base = parseMacsymaUnary();
    if (peek().kind === "op" && (peek().text === "^" || peek().text === "**")) {
      const opTok = advance();
      const exp = parseMacsymaPow();
      return {
        kind: "binary",
        op: opTok.text as "^" | "**",
        left: base,
        right: exp,
        span: mergeSpans(exprSpan(base, opTok.span), exprSpan(exp, opTok.span)),
      };
    }
    return base;
  }

  function parseMacsymaUnary(): LispExpr {
    const tok = peek();
    if (tok.kind === "quote") {
      const qTok = advance();
      const inner = parseMacsymaUnary();
      return applyQuote(inner, qTok.span);
    }
    if (tok.kind === "op" && (tok.text === "+" || tok.text === "-")) {
      advance();
      const operand = parseMacsymaUnary();
      return {
        kind: "unary",
        op: tok.text as "+" | "-",
        operand,
        span: mergeSpans(tok.span, exprSpan(operand, tok.span)),
      };
    }
    if (tok.kind === "ident" && tok.text.toLowerCase() === "not") {
      advance();
      const operand = parseMacsymaUnary();
      return {
        kind: "unary",
        op: "not",
        operand,
        span: mergeSpans(tok.span, exprSpan(operand, tok.span)),
      };
    }
    return parseMacsymaPrimary();
  }

  function parseMacsymaPrimary(): LispExpr {
    const tok = peek();

    if (tok.kind === "number") {
      advance();
      return {
        kind: "number",
        value: Number(tok.text.replace(/[dD]/, "e")),
        isInteger: tok.isInteger ?? true,
        raw: tok.text,
        span: tok.span,
      };
    }

    if (tok.kind === "string") {
      advance();
      return { kind: "string", value: tok.text, span: tok.span };
    }

    if (tok.kind === "ident") {
      const idTok = advance();
      if (peek().kind === "lparen") {
        advance();
        const args: LispExpr[] = [];
        if (peek().kind !== "rparen") {
          args.push(parseMacsymaExpr());
          while (peek().kind === "comma") {
            advance();
            args.push(parseMacsymaExpr());
          }
        }
        let endSpan = idTok.span;
        if (peek().kind === "rparen") {
          endSpan = advance().span;
        } else {
          pushParenError(`Missing ')' in call to '${idTok.text}'`, idTok.span);
        }
        return makeSpecialCallExpr(idTok.text, args, "infix", mergeSpans(idTok.span, endSpan));
      }
      const lower = idTok.text.toLowerCase();
      if (lower === "true") {
        return { kind: "boolean", value: true, raw: idTok.text, span: idTok.span };
      }
      if (lower === "false") {
        return { kind: "boolean", value: false, raw: idTok.text, span: idTok.span };
      }
      return { kind: "symbol", name: idTok.text, span: idTok.span };
    }

    if (tok.kind === "lparen") {
      const openTok = advance();
      const inner = parseMacsymaExpr();
      if (peek().kind === "rparen") {
        const closeTok = advance();
        return { ...inner, span: mergeSpans(openTok.span, closeTok.span) };
      }
      pushParenError("Missing ')' in Macsyma expression", openTok.span);
      return inner;
    }

    if (tok.kind === "lbracket") {
      const openTok = advance();
      const elements: LispExpr[] = [];
      if (peek().kind !== "rbracket") {
        elements.push(parseMacsymaExpr());
        while (peek().kind === "comma") {
          advance();
          elements.push(parseMacsymaExpr());
        }
      }
      let endSpan = openTok.span;
      if (peek().kind === "rbracket") {
        endSpan = advance().span;
      } else {
        pushSyntaxError("Expected ']' to close Macsyma list", openTok.span);
      }
      return { kind: "list", elements, span: mergeSpans(openTok.span, endSpan) };
    }

    advance();
    pushSyntaxError(`Expected expression, found '${tok.text || tok.kind}'`, tok.span);
    return { kind: "number", value: 0, isInteger: true, raw: "0", span: tok.span };
  }

  function consumeMacsymaTerminator(): Token | null {
    if (peek().kind === "semi" || peek().kind === "dollar") {
      return advance();
    }
    return null;
  }

  function parseMacsymaTopStmt(): void {
    sawMacsyma = true;
    const startTok = peek();

    // Check function definition: name(p1, p2) := expr;
    if (startTok.kind === "ident" && peek(1).kind === "lparen") {
      const savedCursor = cursor;
      const fnTok = advance();
      advance(); // (
      const params: string[] = [];
      let validHeader = true;
      if (peek().kind !== "rparen") {
        if (peek().kind === "ident") {
          params.push(advance().text);
          while (peek().kind === "comma") {
            advance();
            if (peek().kind === "ident") {
              params.push(advance().text);
            } else {
              validHeader = false;
              break;
            }
          }
        } else {
          validHeader = false;
        }
      }
      if (validHeader && peek().kind === "rparen" && peek(1).kind === "op" && peek(1).text === ":=") {
        advance(); // )
        advance(); // :=
        const bodyExpr = parseMacsymaExpr();
        const term = consumeMacsymaTerminator();
        const endSpan = term ? term.span : exprSpan(bodyExpr, fnTok.span);
        const decl: LispDefunDecl = {
          kind: "defun",
          name: fnTok.text,
          params,
          body: [bodyExpr],
          dialect: "macsyma",
          span: mergeSpans(fnTok.span, endSpan),
        };
        functions.push(decl);
        statements.push(decl);
        return;
      }
      cursor = savedCursor;
    }

    // Check variable binding: name : expr;
    if (startTok.kind === "ident" && peek(1).kind === "op" && peek(1).text === ":") {
      const nameTok = advance();
      advance(); // :
      const valExpr = parseMacsymaExpr();
      const term = consumeMacsymaTerminator();
      const valSpan = exprSpan(valExpr, nameTok.span);
      const stmtSpan = mergeSpans(nameTok.span, term ? term.span : valSpan);
      const rawValue = text.slice(valSpan.startOffset, valSpan.endOffset).trim();

      const setq: LispSetqStmt = {
        kind: "setq",
        target: nameTok.text,
        value: valExpr,
        rawValue,
        dialect: "macsyma",
        span: stmtSpan,
      };
      assignments.push(setq);
      statements.push(setq);

      if (valExpr.kind === "binary" && valExpr.op === "=") {
        const eqStmt: LispEquationStmt = {
          kind: "equation",
          name: nameTok.text,
          lhs: valExpr.left,
          rhs: valExpr.right,
          rawText: rawValue,
          span: stmtSpan,
        };
        equations.push(eqStmt);
      }
      return;
    }

    const expr = parseMacsymaExpr();
    const term = consumeMacsymaTerminator();
    const eSpan = exprSpan(expr, startTok.span);
    const stmtSpan = mergeSpans(startTok.span, term ? term.span : eSpan);

    if (expr.kind === "binary" && expr.op === "=") {
      const eqStmt: LispEquationStmt = {
        kind: "equation",
        lhs: expr.left,
        rhs: expr.right,
        rawText: text.slice(eSpan.startOffset, eSpan.endOffset).trim(),
        span: stmtSpan,
      };
      equations.push(eqStmt);
      statements.push(eqStmt);
      return;
    }

    statements.push({
      kind: "expr",
      expr,
      dialect: "macsyma",
      span: stmtSpan,
    });
  }

  while (peek().kind !== "eof") {
    const tok = peek();
    if (tok.kind === "semi" || tok.kind === "dollar") {
      advance();
      continue;
    }
    if (tok.kind === "rparen") {
      advance();
      pushParenError("Unexpected closing ')'", tok.span);
      continue;
    }
    if (tok.kind === "lparen") {
      parseTopLevelSExpr();
      continue;
    }
    if (tok.kind === "quote") {
      // Distinguish LISP quoted atom/list '(...) vs Macsyma 'diff(...) + ...
      if (peek(1).kind === "ident" && peek(2).kind === "lparen") {
        parseMacsymaTopStmt();
      } else {
        parseTopLevelSExpr();
      }
      continue;
    }
    parseMacsymaTopStmt();
  }

  const dialect: LispDialect = sawLisp && sawMacsyma ? "mixed" : sawMacsyma ? "macsyma" : "lisp";

  const lines = text.split(/\r?\n/);
  const endLine = Math.max(1, lines.length);
  const endCol = (lines[endLine - 1] ?? "").length + 1;

  return {
    name: deriveProgramName(uri, functions),
    uri,
    dialect,
    functions,
    assignments,
    equations,
    statements,
    comments: lex.comments,
    parseDiagnostics,
    span: makeSpan(0, text.length, 1, 1, endLine, endCol),
  };
}

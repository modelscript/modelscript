// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom recursive-descent parser for OMOLA (Lund University, 1989).
 *
 * Supports:
 * - `%` line comments
 * - `[CLASS] <Name> ISA <Base>; ... END [<Name>];`
 * - `PARAMETER`, `VARIABLE`, `TERMINAL`, `COMPONENT` / `SUBMODEL`
 * - `EQUATION` blocks with derivative prime notation (`x'`, `x''`) and `der(x)`
 * - `EVENT` and `AT` discrete-event clauses
 */

import type {
  OmolaBinaryOp,
  OmolaClassDecl,
  OmolaComment,
  OmolaEquation,
  OmolaEventAssignment,
  OmolaEventDecl,
  OmolaExpr,
  OmolaParseDiagnostic,
  OmolaProgram,
  OmolaSpan,
} from "../types.js";

type TokenKind = "ident" | "keyword" | "number" | "string" | "prime" | "op" | "punct" | "eof";

interface Token {
  kind: TokenKind;
  value: string;
  upper: string;
  span: OmolaSpan;
}

const OMOLA_KEYWORDS = new Set<string>([
  "CLASS",
  "ISA",
  "TERMINAL",
  "VARIABLE",
  "PARAMETER",
  "EQUATION",
  "AT",
  "EVENT",
  "DO",
  "END",
  "COMPONENT",
  "SUBMODEL",
  "DISCRETE",
  "AND",
  "OR",
  "NOT",
  "TRUE",
  "FALSE",
]);

function makeSpan(startOffset: number, endOffset: number, line: number, col: number): OmolaSpan {
  return { startOffset, endOffset, line, col };
}

function mergeSpan(a: OmolaSpan, b: OmolaSpan): OmolaSpan {
  return {
    startOffset: a.startOffset,
    endOffset: Math.max(a.endOffset, b.endOffset),
    line: a.line,
    col: a.col,
  };
}

function isIdentStart(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_";
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function tokenizeOmola(text: string): {
  tokens: Token[];
  comments: OmolaComment[];
  diagnostics: OmolaParseDiagnostic[];
} {
  const tokens: Token[] = [];
  const comments: OmolaComment[] = [];
  const diagnostics: OmolaParseDiagnostic[] = [];

  let i = 0;
  let line = 1;
  let col = 1;
  const n = text.length;

  const advance = (count: number = 1): void => {
    for (let k = 0; k < count && i < n; k++) {
      const ch = text[i] ?? "";
      i++;
      if (ch === "\n") {
        line++;
        col = 1;
      } else {
        col++;
      }
    }
  };

  while (i < n) {
    const ch = text[i] ?? "";

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      advance(1);
      continue;
    }

    // % single-line comment
    if (ch === "%") {
      const startOffset = i;
      const startLine = line;
      const startCol = col;
      while (i < n && text[i] !== "\n" && text[i] !== "\r") {
        advance(1);
      }
      const commentText = text.slice(startOffset, i);
      comments.push({
        text: commentText,
        span: makeSpan(startOffset, i, startLine, startCol),
      });
      continue;
    }

    const startOffset = i;
    const startLine = line;
    const startCol = col;

    // Double-quoted string literal (single quotes are reserved exclusively for prime derivatives)
    if (ch === '"') {
      advance(1);
      let raw = "";
      let closed = false;
      while (i < n) {
        const c = text[i] ?? "";
        if (c === "\\" && i + 1 < n) {
          raw += text[i + 1] ?? "";
          advance(2);
          continue;
        }
        if (c === '"') {
          advance(1);
          closed = true;
          break;
        }
        if (c === "\n" || c === "\r") {
          break;
        }
        raw += c;
        advance(1);
      }
      const span = makeSpan(startOffset, i, startLine, startCol);
      if (!closed) {
        diagnostics.push({
          code: "OML1001",
          message: "Unterminated string literal",
          span,
        });
      }
      tokens.push({ kind: "string", value: raw, upper: raw, span });
      continue;
    }

    // Prime derivative operator: ' or ''
    if (ch === "'") {
      let primes = "";
      while (i < n && text[i] === "'") {
        primes += "'";
        advance(1);
      }
      tokens.push({
        kind: "prime",
        value: primes,
        upper: primes,
        span: makeSpan(startOffset, i, startLine, startCol),
      });
      continue;
    }

    // Number literal
    if (isDigit(ch) || (ch === "." && isDigit(text[i + 1] ?? ""))) {
      while (i < n && isDigit(text[i] ?? "")) {
        advance(1);
      }
      if (i < n && text[i] === "." && isDigit(text[i + 1] ?? "")) {
        advance(1);
        while (i < n && isDigit(text[i] ?? "")) {
          advance(1);
        }
      } else if (i < n && text[i] === "." && !isIdentStart(text[i + 1] ?? "")) {
        advance(1);
      }
      if (i < n && (text[i] === "e" || text[i] === "E" || text[i] === "d" || text[i] === "D")) {
        const expNext = text[i + 1] ?? "";
        const expNext2 = text[i + 2] ?? "";
        if (isDigit(expNext) || ((expNext === "+" || expNext === "-") && isDigit(expNext2))) {
          advance(1);
          if (text[i] === "+" || text[i] === "-") advance(1);
          while (i < n && isDigit(text[i] ?? "")) {
            advance(1);
          }
        }
      }
      const raw = text.slice(startOffset, i);
      tokens.push({
        kind: "number",
        value: raw,
        upper: raw,
        span: makeSpan(startOffset, i, startLine, startCol),
      });
      continue;
    }

    // Identifier / Keyword
    if (isIdentStart(ch)) {
      while (i < n && isIdentPart(text[i] ?? "")) {
        advance(1);
      }
      const raw = text.slice(startOffset, i);
      const upper = raw.toUpperCase();
      tokens.push({
        kind: OMOLA_KEYWORDS.has(upper) ? "keyword" : "ident",
        value: raw,
        upper,
        span: makeSpan(startOffset, i, startLine, startCol),
      });
      continue;
    }

    // Two-character operators
    const two = text.slice(i, i + 2);
    if (two === ":=" || two === "<>" || two === "<=" || two === ">=") {
      advance(2);
      tokens.push({
        kind: "op",
        value: two,
        upper: two,
        span: makeSpan(startOffset, i, startLine, startCol),
      });
      continue;
    }

    // Single-character operators
    if (ch === "=" || ch === "<" || ch === ">" || ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "^") {
      advance(1);
      tokens.push({
        kind: "op",
        value: ch,
        upper: ch,
        span: makeSpan(startOffset, i, startLine, startCol),
      });
      continue;
    }

    // Punctuation
    if (ch === ";" || ch === "," || ch === ":" || ch === "." || ch === "(" || ch === ")") {
      advance(1);
      tokens.push({
        kind: "punct",
        value: ch,
        upper: ch,
        span: makeSpan(startOffset, i, startLine, startCol),
      });
      continue;
    }

    // Unrecognized character
    advance(1);
    const span = makeSpan(startOffset, i, startLine, startCol);
    diagnostics.push({
      code: "OML1001",
      message: `Unexpected character '${ch}'`,
      span,
    });
  }

  tokens.push({
    kind: "eof",
    value: "",
    upper: "",
    span: makeSpan(n, n, line, col),
  });

  return { tokens, comments, diagnostics };
}

function evalLiteralExpr(expr: OmolaExpr | undefined): number | undefined {
  if (!expr) return undefined;
  switch (expr.kind) {
    case "number":
      return expr.value;
    case "unary": {
      const inner = evalLiteralExpr(expr.operand);
      if (inner === undefined) return undefined;
      if (expr.op === "-") return -inner;
      if (expr.op === "+") return inner;
      return undefined;
    }
    case "binary": {
      const l = evalLiteralExpr(expr.left);
      const r = evalLiteralExpr(expr.right);
      if (l === undefined || r === undefined) return undefined;
      switch (expr.op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          return r !== 0 ? l / r : undefined;
        case "^":
          return Math.pow(l, r);
        default:
          return undefined;
      }
    }
    default:
      return undefined;
  }
}

function exprHasDerivative(expr: OmolaExpr): boolean {
  switch (expr.kind) {
    case "der":
      return true;
    case "unary":
      return exprHasDerivative(expr.operand);
    case "binary":
      return exprHasDerivative(expr.left) || exprHasDerivative(expr.right);
    case "call":
      return expr.callee.toUpperCase() === "DER" || expr.args.some(exprHasDerivative);
    default:
      return false;
  }
}

class OmolaParser {
  private readonly tokens: Token[];
  private readonly text: string;
  private readonly diagnostics: OmolaParseDiagnostic[];
  private pos = 0;

  constructor(text: string, tokens: Token[], diagnostics: OmolaParseDiagnostic[]) {
    this.text = text;
    this.tokens = tokens;
    this.diagnostics = diagnostics;
  }

  private peek(offset: number = 0): Token {
    const idx = Math.min(this.pos + offset, this.tokens.length - 1);
    return this.tokens[idx]!;
  }

  private advance(): Token {
    const tok = this.peek(0);
    if (tok.kind !== "eof") {
      this.pos++;
    }
    return tok;
  }

  private isKeyword(kw: string, offset: number = 0): boolean {
    const tok = this.peek(offset);
    return tok.kind === "keyword" && tok.upper === kw;
  }

  private isPunct(p: string, offset: number = 0): boolean {
    const tok = this.peek(offset);
    return tok.kind === "punct" && tok.value === p;
  }

  private isOp(op: string, offset: number = 0): boolean {
    const tok = this.peek(offset);
    return tok.kind === "op" && tok.value === op;
  }

  private matchKeyword(kw: string): Token | undefined {
    if (this.isKeyword(kw)) return this.advance();
    return undefined;
  }

  private matchPunct(p: string): Token | undefined {
    if (this.isPunct(p)) return this.advance();
    return undefined;
  }

  private matchOp(op: string): Token | undefined {
    if (this.isOp(op)) return this.advance();
    return undefined;
  }

  private expectSemicolon(context: string): void {
    if (!this.matchPunct(";")) {
      const tok = this.peek();
      this.diagnostics.push({
        code: "OML1001",
        message: `Expected ';' after ${context}`,
        span: tok.span,
      });
    }
  }

  private syncToStatementEnd(): void {
    while (this.peek().kind !== "eof") {
      if (this.isPunct(";")) {
        this.advance();
        return;
      }
      if (
        this.isKeyword("END") ||
        this.isKeyword("PARAMETER") ||
        this.isKeyword("VARIABLE") ||
        this.isKeyword("TERMINAL") ||
        this.isKeyword("EQUATION") ||
        this.isKeyword("EVENT") ||
        this.isKeyword("AT") ||
        this.isKeyword("CLASS")
      ) {
        return;
      }
      this.advance();
    }
  }

  parseClasses(): OmolaClassDecl[] {
    const classes: OmolaClassDecl[] = [];
    let implicitClass: OmolaClassDecl | undefined;

    const ensureImplicitClass = (startSpan: OmolaSpan): OmolaClassDecl => {
      if (!implicitClass) {
        implicitClass = {
          name: "OmolaModel",
          hasClassKeyword: false,
          closed: true,
          parameters: [],
          variables: [],
          terminals: [],
          components: [],
          equations: [],
          events: [],
          span: startSpan,
        };
        classes.push(implicitClass);
      }
      return implicitClass;
    };

    while (this.peek().kind !== "eof") {
      if (this.isKeyword("CLASS") || (this.peek().kind === "ident" && this.isKeyword("ISA", 1))) {
        classes.push(this.parseClassDecl());
        continue;
      }

      if (
        this.isKeyword("PARAMETER") ||
        this.isKeyword("VARIABLE") ||
        this.isKeyword("DISCRETE") ||
        this.isKeyword("TERMINAL") ||
        this.isKeyword("EQUATION") ||
        this.isKeyword("EVENT") ||
        this.isKeyword("AT") ||
        this.isKeyword("COMPONENT") ||
        this.isKeyword("SUBMODEL")
      ) {
        const cls = ensureImplicitClass(this.peek().span);
        this.parseClassBodySection(cls, { inEquation: false });
        cls.span = mergeSpan(cls.span, this.peek().span);
        continue;
      }

      const tok = this.peek();
      this.diagnostics.push({
        code: "OML1001",
        message: `Unexpected top-level token '${tok.value || "EOF"}'`,
        span: tok.span,
      });
      this.syncToStatementEnd();
    }

    return classes;
  }

  private parseClassDecl(): OmolaClassDecl {
    const startTok = this.peek();
    const hasClassKeyword = Boolean(this.matchKeyword("CLASS"));

    let name = "UnnamedClass";
    let endSpan = startTok.span;
    if (this.peek().kind === "ident") {
      const nameTok = this.advance();
      name = nameTok.value;
      endSpan = nameTok.span;
    } else {
      this.diagnostics.push({
        code: "OML1001",
        message: "Expected class identifier",
        span: this.peek().span,
      });
    }

    let superClass: string | undefined;
    if (this.matchKeyword("ISA")) {
      if (this.peek().kind === "ident") {
        const baseTok = this.advance();
        superClass = baseTok.value;
        endSpan = baseTok.span;
      } else {
        this.diagnostics.push({
          code: "OML1001",
          message: "Expected base class name after ISA",
          span: this.peek().span,
        });
      }
    }

    this.matchPunct(";");

    const cls: OmolaClassDecl = {
      name,
      ...(superClass !== undefined ? { superClass } : {}),
      hasClassKeyword,
      closed: false,
      parameters: [],
      variables: [],
      terminals: [],
      components: [],
      equations: [],
      events: [],
      span: mergeSpan(startTok.span, endSpan),
    };

    const state = { inEquation: false };
    while (this.peek().kind !== "eof") {
      if (this.isKeyword("END")) {
        const endKw = this.advance();
        let endName: string | undefined;
        let closeSpan = endKw.span;
        if (this.peek().kind === "ident" && !this.isKeyword("ISA", 1)) {
          const endId = this.advance();
          endName = endId.value;
          closeSpan = endId.span;
        }
        const semi = this.matchPunct(";");
        if (semi) {
          closeSpan = semi.span;
        }
        cls.closed = true;
        if (endName !== undefined) {
          cls.endName = endName;
        }
        cls.span = mergeSpan(cls.span, closeSpan);
        return cls;
      }

      if (this.isKeyword("CLASS")) {
        break;
      }

      this.parseClassBodySection(cls, state);
    }

    cls.span = mergeSpan(cls.span, this.peek().span);
    return cls;
  }

  private parseClassBodySection(cls: OmolaClassDecl, state: { inEquation: boolean }): void {
    if (this.matchKeyword("PARAMETER")) {
      state.inEquation = false;
      this.parseParameterList(cls);
      return;
    }

    if (this.isKeyword("VARIABLE") || (this.isKeyword("DISCRETE") && this.isKeyword("VARIABLE", 1))) {
      state.inEquation = false;
      this.parseVariableList(cls);
      return;
    }

    if (this.matchKeyword("TERMINAL")) {
      state.inEquation = false;
      this.parseTerminalList(cls);
      return;
    }

    if (this.matchKeyword("COMPONENT") || this.matchKeyword("SUBMODEL")) {
      state.inEquation = false;
      this.parseComponentDecl(cls);
      return;
    }

    if (this.matchKeyword("EQUATION")) {
      state.inEquation = true;
      return;
    }

    if (this.isKeyword("EVENT") || this.isKeyword("AT")) {
      state.inEquation = false;
      const evt = this.parseEventDecl();
      if (evt) cls.events.push(evt);
      return;
    }

    if (!state.inEquation && this.peek().kind === "ident" && this.isKeyword("ISA", 1)) {
      this.parseComponentDecl(cls);
      return;
    }

    if (state.inEquation) {
      const eq = this.parseEquation();
      if (eq) cls.equations.push(eq);
      return;
    }

    const tok = this.peek();
    if (this.isPunct(";")) {
      this.advance();
      return;
    }

    this.diagnostics.push({
      code: "OML1001",
      message: `Unexpected token '${tok.value || "EOF"}' in class '${cls.name}'`,
      span: tok.span,
    });
    this.syncToStatementEnd();
  }

  private parseParameterList(cls: OmolaClassDecl): void {
    do {
      if (this.peek().kind !== "ident") {
        this.diagnostics.push({
          code: "OML1001",
          message: "Expected parameter identifier",
          span: this.peek().span,
        });
        this.syncToStatementEnd();
        return;
      }
      const nameTok = this.advance();
      let span = nameTok.span;
      let baseType: string | undefined;
      let expr: OmolaExpr | undefined;

      if (this.matchKeyword("ISA")) {
        if (this.peek().kind === "ident") {
          const typeTok = this.advance();
          baseType = typeTok.value;
          span = mergeSpan(span, typeTok.span);
        } else {
          this.diagnostics.push({
            code: "OML1001",
            message: `Expected type after ISA in PARAMETER '${nameTok.value}'`,
            span: this.peek().span,
          });
        }
      }

      if (this.matchOp("=")) {
        expr = this.parseExpression();
        span = mergeSpan(span, expr.span);
      }

      const numericVal = evalLiteralExpr(expr);
      cls.parameters.push({
        name: nameTok.value,
        ...(baseType !== undefined ? { baseType } : {}),
        ...(numericVal !== undefined ? { value: numericVal } : {}),
        ...(expr !== undefined ? { expr } : {}),
        span,
      });
    } while (this.matchPunct(","));

    this.expectSemicolon("PARAMETER declaration");
  }

  private parseVariableList(cls: OmolaClassDecl): void {
    const isDiscretePrefix = Boolean(this.matchKeyword("DISCRETE"));
    this.matchKeyword("VARIABLE");

    do {
      const itemDiscrete = Boolean(this.matchKeyword("DISCRETE"));
      if (this.peek().kind !== "ident") {
        this.diagnostics.push({
          code: "OML1001",
          message: "Expected variable identifier",
          span: this.peek().span,
        });
        this.syncToStatementEnd();
        return;
      }
      const nameTok = this.advance();
      let span = nameTok.span;
      let baseType: string | undefined;
      let expr: OmolaExpr | undefined;

      if (this.matchKeyword("ISA")) {
        if (this.peek().kind === "ident") {
          const typeTok = this.advance();
          baseType = typeTok.value;
          span = mergeSpan(span, typeTok.span);
        } else {
          this.diagnostics.push({
            code: "OML1001",
            message: `Expected type after ISA in VARIABLE '${nameTok.value}'`,
            span: this.peek().span,
          });
        }
      }

      if (this.matchOp("=")) {
        expr = this.parseExpression();
        span = mergeSpan(span, expr.span);
      }

      const startValue = evalLiteralExpr(expr);
      cls.variables.push({
        name: nameTok.value,
        variability: isDiscretePrefix || itemDiscrete ? "discrete" : "continuous",
        ...(baseType !== undefined ? { baseType } : {}),
        ...(startValue !== undefined ? { startValue } : {}),
        ...(expr !== undefined ? { expr } : {}),
        span,
      });
    } while (this.matchPunct(","));

    this.expectSemicolon("VARIABLE declaration");
  }

  private parseTerminalList(cls: OmolaClassDecl): void {
    do {
      if (this.peek().kind !== "ident") {
        this.diagnostics.push({
          code: "OML1001",
          message: "Expected terminal identifier",
          span: this.peek().span,
        });
        this.syncToStatementEnd();
        return;
      }
      const nameTok = this.advance();
      let span = nameTok.span;
      let baseType: string | undefined;
      let expr: OmolaExpr | undefined;

      if (this.matchKeyword("ISA")) {
        if (this.peek().kind === "ident") {
          const typeTok = this.advance();
          baseType = typeTok.value;
          span = mergeSpan(span, typeTok.span);
        } else {
          this.diagnostics.push({
            code: "OML1001",
            message: `Expected terminal type after ISA for '${nameTok.value}'`,
            span: this.peek().span,
          });
        }
      }

      if (this.matchOp("=")) {
        expr = this.parseExpression();
        span = mergeSpan(span, expr.span);
      }

      const lowerType = baseType?.toLowerCase();
      const causality: "input" | "output" | "local" =
        lowerType === "input" ? "input" : lowerType === "output" ? "output" : "local";

      cls.terminals.push({
        name: nameTok.value,
        causality,
        ...(baseType !== undefined ? { baseType } : {}),
        ...(expr !== undefined ? { expr } : {}),
        span,
      });
    } while (this.matchPunct(","));

    this.expectSemicolon("TERMINAL declaration");
  }

  private parseComponentDecl(cls: OmolaClassDecl): void {
    if (this.peek().kind !== "ident") {
      this.diagnostics.push({
        code: "OML1001",
        message: "Expected component identifier",
        span: this.peek().span,
      });
      this.syncToStatementEnd();
      return;
    }
    const nameTok = this.advance();
    let span = nameTok.span;
    let typeName = "Model";

    if (this.matchKeyword("ISA")) {
      if (this.peek().kind === "ident") {
        const typeTok = this.advance();
        typeName = typeTok.value;
        span = mergeSpan(span, typeTok.span);
      } else {
        this.diagnostics.push({
          code: "OML1001",
          message: `Expected component type after ISA for '${nameTok.value}'`,
          span: this.peek().span,
        });
      }
    }

    this.expectSemicolon("component declaration");
    cls.components.push({
      name: nameTok.value,
      typeName,
      span,
    });
  }

  private parseEquation(): OmolaEquation | undefined {
    const startTok = this.peek();
    const lhs = this.parseAdditiveExpr();

    if (!this.matchOp("=")) {
      this.diagnostics.push({
        code: "OML1001",
        message: "Expected '=' in equation",
        span: this.peek().span,
      });
      this.syncToStatementEnd();
      return undefined;
    }

    const rhs = this.parseExpression();
    const endSpan = rhs.span;
    this.expectSemicolon("equation");

    const rawLhs = this.text.slice(lhs.span.startOffset, lhs.span.endOffset).trim();
    const rawRhs = this.text.slice(rhs.span.startOffset, rhs.span.endOffset).trim();

    return {
      lhs,
      rhs,
      rawLhs,
      rawRhs,
      isDifferential: exprHasDerivative(lhs) || exprHasDerivative(rhs),
      span: mergeSpan(startTok.span, endSpan),
    };
  }

  private parseEventDecl(): OmolaEventDecl | undefined {
    const startTok = this.peek();
    let name: string | undefined;

    if (this.matchKeyword("EVENT")) {
      if (this.peek().kind === "ident") {
        name = this.advance().value;
      }
      if (!this.matchKeyword("AT")) {
        this.diagnostics.push({
          code: "OML1001",
          message: "Expected AT condition in EVENT declaration",
          span: this.peek().span,
        });
        this.syncToStatementEnd();
        return undefined;
      }
    } else {
      this.matchKeyword("AT");
    }

    const condition = this.parseExpression();
    const rawCondition = this.text.slice(condition.span.startOffset, condition.span.endOffset).trim();
    const assignments: OmolaEventAssignment[] = [];
    let endSpan = condition.span;

    if (this.matchPunct(":")) {
      const assign = this.parseEventAssignment();
      if (assign) {
        assignments.push(assign);
        endSpan = assign.span;
      }
    } else {
      this.matchKeyword("DO");
      while (this.peek().kind !== "eof" && !this.isKeyword("END")) {
        const assign = this.parseEventAssignment();
        if (assign) {
          assignments.push(assign);
          endSpan = assign.span;
        } else {
          break;
        }
      }
      const endKw = this.matchKeyword("END");
      if (endKw) {
        endSpan = endKw.span;
        const semi = this.matchPunct(";");
        if (semi) endSpan = semi.span;
      } else {
        this.diagnostics.push({
          code: "OML1001",
          message: "Expected END closing EVENT/AT block",
          span: this.peek().span,
        });
      }
    }

    return {
      ...(name !== undefined ? { name } : {}),
      condition,
      rawCondition,
      assignments,
      span: mergeSpan(startTok.span, endSpan),
    };
  }

  private parseEventAssignment(): OmolaEventAssignment | undefined {
    if (this.peek().kind !== "ident") {
      this.diagnostics.push({
        code: "OML1001",
        message: "Expected target variable identifier in event assignment",
        span: this.peek().span,
      });
      this.syncToStatementEnd();
      return undefined;
    }

    const targetTok = this.advance();
    if (!this.matchOp(":=") && !this.matchOp("=")) {
      this.diagnostics.push({
        code: "OML1001",
        message: `Expected ':=' or '=' after '${targetTok.value}'`,
        span: this.peek().span,
      });
      this.syncToStatementEnd();
      return undefined;
    }

    const expr = this.parseExpression();
    this.expectSemicolon("event assignment");
    return {
      target: targetTok.value,
      expr,
      span: mergeSpan(targetTok.span, expr.span),
    };
  }

  private parseExpression(): OmolaExpr {
    return this.parseOrExpr();
  }

  private parseOrExpr(): OmolaExpr {
    let left = this.parseAndExpr();
    while (this.matchKeyword("OR")) {
      const right = this.parseAndExpr();
      left = {
        kind: "binary",
        op: "OR",
        left,
        right,
        span: mergeSpan(left.span, right.span),
      };
    }
    return left;
  }

  private parseAndExpr(): OmolaExpr {
    let left = this.parseRelExpr();
    while (this.matchKeyword("AND")) {
      const right = this.parseRelExpr();
      left = {
        kind: "binary",
        op: "AND",
        left,
        right,
        span: mergeSpan(left.span, right.span),
      };
    }
    return left;
  }

  private parseRelExpr(): OmolaExpr {
    let left = this.parseAdditiveExpr();
    const tok = this.peek();
    if (
      tok.kind === "op" &&
      (tok.value === "=" ||
        tok.value === "<>" ||
        tok.value === "<" ||
        tok.value === "<=" ||
        tok.value === ">" ||
        tok.value === ">=")
    ) {
      const opTok = this.advance();
      const right = this.parseAdditiveExpr();
      left = {
        kind: "binary",
        op: opTok.value as OmolaBinaryOp,
        left,
        right,
        span: mergeSpan(left.span, right.span),
      };
    }
    return left;
  }

  private parseAdditiveExpr(): OmolaExpr {
    let left = this.parseMultiplicativeExpr();
    while (this.isOp("+") || this.isOp("-")) {
      const opTok = this.advance();
      const right = this.parseMultiplicativeExpr();
      left = {
        kind: "binary",
        op: opTok.value as OmolaBinaryOp,
        left,
        right,
        span: mergeSpan(left.span, right.span),
      };
    }
    return left;
  }

  private parseMultiplicativeExpr(): OmolaExpr {
    let left = this.parseUnaryExpr();
    while (this.isOp("*") || this.isOp("/")) {
      const opTok = this.advance();
      const right = this.parseUnaryExpr();
      left = {
        kind: "binary",
        op: opTok.value as OmolaBinaryOp,
        left,
        right,
        span: mergeSpan(left.span, right.span),
      };
    }
    return left;
  }

  private parseUnaryExpr(): OmolaExpr {
    if (this.isOp("+") || this.isOp("-")) {
      const opTok = this.advance();
      const operand = this.parseUnaryExpr();
      return {
        kind: "unary",
        op: opTok.value as "+" | "-",
        operand,
        span: mergeSpan(opTok.span, operand.span),
      };
    }
    if (this.isKeyword("NOT")) {
      const opTok = this.advance();
      const operand = this.parseUnaryExpr();
      return {
        kind: "unary",
        op: "NOT",
        operand,
        span: mergeSpan(opTok.span, operand.span),
      };
    }
    return this.parsePowExpr();
  }

  private parsePowExpr(): OmolaExpr {
    const base = this.parsePostfixExpr();
    if (this.matchOp("^")) {
      const exp = this.parseUnaryExpr();
      return {
        kind: "binary",
        op: "^",
        left: base,
        right: exp,
        span: mergeSpan(base.span, exp.span),
      };
    }
    return base;
  }

  private parsePostfixExpr(): OmolaExpr {
    const primary = this.parsePrimaryExpr();

    if (primary.kind === "ident") {
      // Prime derivative notation: x' or x''
      if (this.peek().kind === "prime") {
        const primeTok = this.advance();
        return {
          kind: "der",
          varName: primary.name,
          order: primeTok.value.length,
          span: mergeSpan(primary.span, primeTok.span),
        };
      }

      // Function call: f(arg1, arg2)
      if (this.matchPunct("(")) {
        const args: OmolaExpr[] = [];
        if (!this.isPunct(")")) {
          do {
            args.push(this.parseExpression());
          } while (this.matchPunct(","));
        }
        const closeTok = this.matchPunct(")");
        if (!closeTok) {
          this.diagnostics.push({
            code: "OML1001",
            message: `Unclosed argument list for '${primary.name}'`,
            span: this.peek().span,
          });
        }
        const endSpan = closeTok ? closeTok.span : this.peek().span;
        const firstArg = args[0];
        if (primary.name.toUpperCase() === "DER" && args.length === 1 && firstArg && firstArg.kind === "ident") {
          return {
            kind: "der",
            varName: firstArg.name,
            order: 1,
            span: mergeSpan(primary.span, endSpan),
          };
        }
        return {
          kind: "call",
          callee: primary.name,
          args,
          span: mergeSpan(primary.span, endSpan),
        };
      }

      // Dotted member access: comp.port
      if (this.matchPunct(".")) {
        if (this.peek().kind === "ident") {
          const memberTok = this.advance();
          return {
            kind: "member",
            object: primary.name,
            member: memberTok.value,
            span: mergeSpan(primary.span, memberTok.span),
          };
        }
        this.diagnostics.push({
          code: "OML1001",
          message: `Expected member identifier after '${primary.name}.'`,
          span: this.peek().span,
        });
      }
    }

    return primary;
  }

  private parsePrimaryExpr(): OmolaExpr {
    const tok = this.peek();

    if (tok.kind === "number") {
      this.advance();
      const normalized = tok.value.replace(/[dD]/g, "e");
      return {
        kind: "number",
        value: Number(normalized),
        raw: tok.value,
        span: tok.span,
      };
    }

    if (tok.kind === "string") {
      this.advance();
      return {
        kind: "string",
        value: tok.value,
        span: tok.span,
      };
    }

    if (tok.kind === "keyword" && (tok.upper === "TRUE" || tok.upper === "FALSE")) {
      this.advance();
      return {
        kind: "boolean",
        value: tok.upper === "TRUE",
        span: tok.span,
      };
    }

    if (tok.kind === "ident") {
      this.advance();
      return {
        kind: "ident",
        name: tok.value,
        span: tok.span,
      };
    }

    if (this.matchPunct("(")) {
      const inner = this.parseExpression();
      const closeTok = this.matchPunct(")");
      if (!closeTok) {
        this.diagnostics.push({
          code: "OML1001",
          message: "Missing closing ')' in expression",
          span: this.peek().span,
        });
      }
      return inner;
    }

    this.diagnostics.push({
      code: "OML1001",
      message: `Unexpected token '${tok.value || "EOF"}' in expression`,
      span: tok.span,
    });
    if (tok.kind !== "eof") {
      this.advance();
    }
    return {
      kind: "number",
      value: 0,
      raw: "0",
      span: tok.span,
    };
  }
}

/**
 * Parses an OMOLA source string into an {@link OmolaProgram} IR.
 */
export function parseOmola(text: string, uri: string = "sample.om"): OmolaProgram {
  const { tokens, comments, diagnostics } = tokenizeOmola(text);
  const parser = new OmolaParser(text, tokens, diagnostics);
  const classes = parser.parseClasses();
  const primaryClass = classes[0];

  return {
    uri,
    classes,
    ...(primaryClass !== undefined ? { primaryClass } : {}),
    comments,
    parseDiagnostics: diagnostics,
  };
}

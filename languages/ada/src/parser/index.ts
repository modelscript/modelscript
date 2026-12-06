// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom recursive-descent parser for Ada 83 / Ada 95 (MIL-STD-1815A / ISO 8652:1995).
 */

import { AdaErrorCode } from "../errors.js";
import type {
  AdaBinaryOp,
  AdaComment,
  AdaContextClause,
  AdaElsifBranch,
  AdaExpr,
  AdaPackageUnit,
  AdaParamDecl,
  AdaParamMode,
  AdaParseDiagnostic,
  AdaProgram,
  AdaSpan,
  AdaStatement,
  AdaSubprogram,
  AdaTaskOrProtected,
  AdaTypeDecl,
  AdaUnaryOp,
  AdaVarDecl,
} from "../types.js";

type TokenKind = "ident" | "number" | "string" | "char" | "symbol" | "eof";

interface Token {
  kind: TokenKind;
  text: string;
  lower: string;
  span: AdaSpan;
}

const TWO_CHAR_SYMBOLS = new Set([":=", "..", "=>", "/=", "<=", ">=", "**", "<<", ">>", "<>"]);

function isIdentStart(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z");
}

function isIdentContinue(ch: string): boolean {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9") || ch === "_";
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isHexDigit(ch: string): boolean {
  return isDigit(ch) || (ch >= "a" && ch <= "f") || (ch >= "A" && ch <= "F");
}

function spanBetween(start: AdaSpan, end: AdaSpan): AdaSpan {
  return {
    startOffset: start.startOffset,
    endOffset: end.endOffset,
    line: start.line,
    col: start.col,
  };
}

function tokenizeAda(text: string): { tokens: Token[]; comments: AdaComment[] } {
  const tokens: Token[] = [];
  const comments: AdaComment[] = [];
  let i = 0;
  let line = 1;
  let col = 1;
  const n = text.length;

  const advance = (count = 1): void => {
    for (let k = 0; k < count && i < n; k++) {
      if (text[i] === "\n") {
        line++;
        col = 1;
      } else {
        col++;
      }
      i++;
    }
  };

  while (i < n) {
    const ch = text[i] ?? "";

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      advance(1);
      continue;
    }

    // Line comment: -- ...
    if (ch === "-" && text[i + 1] === "-") {
      const startOffset = i;
      const startLine = line;
      const startCol = col;
      advance(2);
      while (i < n && text[i] !== "\n" && text[i] !== "\r") {
        advance(1);
      }
      comments.push({
        text: text.slice(startOffset, i),
        span: { startOffset, endOffset: i, line: startLine, col: startCol },
      });
      continue;
    }

    // String literal "..." (with "" escape)
    if (ch === '"') {
      const startOffset = i;
      const startLine = line;
      const startCol = col;
      advance(1);
      while (i < n) {
        if (text[i] === '"') {
          advance(1);
          if (text[i] === '"') {
            advance(1);
            continue;
          }
          break;
        }
        if (text[i] === "\n" || text[i] === "\r") {
          break;
        }
        advance(1);
      }
      const raw = text.slice(startOffset, i);
      tokens.push({
        kind: "string",
        text: raw,
        lower: raw,
        span: { startOffset, endOffset: i, line: startLine, col: startCol },
      });
      continue;
    }

    // Character literal 'x' vs attribute tick 'First
    if (ch === "'") {
      const prev = tokens[tokens.length - 1];
      const looksLikeAttr = prev !== undefined && (prev.kind === "ident" || prev.text === ")");
      if (!looksLikeAttr && i + 2 < n && text[i + 2] === "'" && text[i + 1] !== "\n" && text[i + 1] !== "\r") {
        const startOffset = i;
        const startLine = line;
        const startCol = col;
        advance(3);
        const raw = text.slice(startOffset, i);
        tokens.push({
          kind: "char",
          text: raw,
          lower: raw,
          span: { startOffset, endOffset: i, line: startLine, col: startCol },
        });
        continue;
      }
    }

    // Identifier / keyword
    if (isIdentStart(ch)) {
      const startOffset = i;
      const startLine = line;
      const startCol = col;
      advance(1);
      while (i < n && isIdentContinue(text[i] ?? "")) {
        advance(1);
      }
      const word = text.slice(startOffset, i);
      tokens.push({
        kind: "ident",
        text: word,
        lower: word.toLowerCase(),
        span: { startOffset, endOffset: i, line: startLine, col: startCol },
      });
      continue;
    }

    // Numeric literal (decimal, float, exponent, or based literal like 16#FF#)
    if (isDigit(ch)) {
      const startOffset = i;
      const startLine = line;
      const startCol = col;
      while (i < n && (isDigit(text[i] ?? "") || text[i] === "_")) {
        advance(1);
      }
      if (text[i] === "#") {
        advance(1);
        while (i < n && (isHexDigit(text[i] ?? "") || text[i] === "_" || text[i] === ".")) {
          advance(1);
        }
        if (text[i] === "#") {
          advance(1);
        }
      } else if (text[i] === "." && text[i + 1] !== ".") {
        advance(1);
        while (i < n && (isDigit(text[i] ?? "") || text[i] === "_")) {
          advance(1);
        }
      }
      if (text[i] === "e" || text[i] === "E") {
        const nextChar = text[i + 1] ?? "";
        if (isDigit(nextChar) || nextChar === "+" || nextChar === "-") {
          advance(1);
          if (text[i] === "+" || text[i] === "-") {
            advance(1);
          }
          while (i < n && (isDigit(text[i] ?? "") || text[i] === "_")) {
            advance(1);
          }
        }
      }
      const raw = text.slice(startOffset, i);
      tokens.push({
        kind: "number",
        text: raw,
        lower: raw.toLowerCase(),
        span: { startOffset, endOffset: i, line: startLine, col: startCol },
      });
      continue;
    }

    // Two-character symbols
    const startOffset = i;
    const startLine = line;
    const startCol = col;
    const pair = text.slice(i, i + 2);
    if (TWO_CHAR_SYMBOLS.has(pair)) {
      advance(2);
      tokens.push({
        kind: "symbol",
        text: pair,
        lower: pair,
        span: { startOffset, endOffset: i, line: startLine, col: startCol },
      });
      continue;
    }

    // Single-character symbol
    advance(1);
    tokens.push({
      kind: "symbol",
      text: ch,
      lower: ch,
      span: { startOffset, endOffset: i, line: startLine, col: startCol },
    });
  }

  tokens.push({
    kind: "eof",
    text: "",
    lower: "",
    span: { startOffset: n, endOffset: n, line, col },
  });

  return { tokens, comments };
}

function parseNumericLiteral(raw: string): { value: number; isReal: boolean } {
  const cleaned = raw.replace(/_/g, "");
  const hashIdx = cleaned.indexOf("#");
  if (hashIdx > 0) {
    const baseStr = cleaned.slice(0, hashIdx);
    const rest = cleaned.slice(hashIdx + 1);
    const secondHash = rest.indexOf("#");
    const digits = secondHash >= 0 ? rest.slice(0, secondHash) : rest;
    const base = Number.parseInt(baseStr, 10);
    if (Number.isFinite(base) && base >= 2 && base <= 16 && !digits.includes(".")) {
      const parsed = Number.parseInt(digits, base);
      return { value: Number.isFinite(parsed) ? parsed : 0, isReal: false };
    }
  }
  const isReal = cleaned.includes(".") || cleaned.includes("e") || cleaned.includes("E");
  const value = Number.parseFloat(cleaned);
  return { value: Number.isFinite(value) ? value : 0, isReal };
}

function evaluateStaticExpr(expr: AdaExpr): number | boolean | undefined {
  switch (expr.kind) {
    case "number":
      return expr.value;
    case "boolean":
      return expr.value;
    case "unary": {
      const inner = evaluateStaticExpr(expr.operand);
      if (typeof inner === "number") {
        if (expr.op === "-") return -inner;
        if (expr.op === "+") return inner;
        if (expr.op === "abs") return Math.abs(inner);
      }
      if (typeof inner === "boolean" && expr.op === "not") {
        return !inner;
      }
      return undefined;
    }
    case "binary": {
      const l = evaluateStaticExpr(expr.left);
      const r = evaluateStaticExpr(expr.right);
      if (typeof l === "number" && typeof r === "number") {
        switch (expr.op) {
          case "+":
            return l + r;
          case "-":
            return l - r;
          case "*":
            return l * r;
          case "/":
            return r !== 0 ? l / r : undefined;
          case "**":
            return Math.pow(l, r);
          default:
            return undefined;
        }
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

class AdaParser {
  private readonly tokens: Token[];
  private readonly diagnostics: AdaParseDiagnostic[] = [];
  private readonly eofToken: Token;
  private pos = 0;

  constructor(tokens: Token[]) {
    this.tokens = tokens;
    this.eofToken = tokens[tokens.length - 1] ?? {
      kind: "eof",
      text: "",
      lower: "",
      span: { startOffset: 0, endOffset: 0, line: 1, col: 1 },
    };
  }

  private peek(offset = 0): Token {
    return this.tokens[this.pos + offset] ?? this.eofToken;
  }

  private advance(): Token {
    const tok = this.peek();
    if (tok.kind !== "eof") {
      this.pos++;
    }
    return tok;
  }

  private isKeyword(kw: string, offset = 0): boolean {
    const tok = this.peek(offset);
    return tok.kind === "ident" && tok.lower === kw;
  }

  private isSymbol(sym: string, offset = 0): boolean {
    const tok = this.peek(offset);
    return tok.kind === "symbol" && tok.text === sym;
  }

  private matchKeyword(kw: string): boolean {
    if (this.isKeyword(kw)) {
      this.advance();
      return true;
    }
    return false;
  }

  private matchSymbol(sym: string): boolean {
    if (this.isSymbol(sym)) {
      this.advance();
      return true;
    }
    return false;
  }

  private addSyntaxError(detail: string, span: AdaSpan): void {
    this.diagnostics.push({
      code: AdaErrorCode.SYNTAX_ERROR.code,
      id: AdaErrorCode.SYNTAX_ERROR.id,
      rule: AdaErrorCode.SYNTAX_ERROR.rule,
      severity: AdaErrorCode.SYNTAX_ERROR.severity,
      message: AdaErrorCode.SYNTAX_ERROR.message(detail),
      span,
    });
  }

  private expectSemicolon(context: string): void {
    if (this.matchSymbol(";")) {
      return;
    }
    const tok = this.peek();
    this.diagnostics.push({
      code: AdaErrorCode.MISSING_SEMICOLON.code,
      id: AdaErrorCode.MISSING_SEMICOLON.id,
      rule: AdaErrorCode.MISSING_SEMICOLON.rule,
      severity: AdaErrorCode.MISSING_SEMICOLON.severity,
      message: AdaErrorCode.MISSING_SEMICOLON.message(context),
      span: tok.span,
    });
  }

  private skipToSemicolon(): void {
    while (this.peek().kind !== "eof" && !this.isSymbol(";")) {
      this.advance();
    }
    this.matchSymbol(";");
  }

  private parseQualifiedName(): { name: string; span: AdaSpan } {
    const first = this.peek();
    if (first.kind !== "ident") {
      this.addSyntaxError(`expected identifier, found '${first.text || "EOF"}'`, first.span);
      if (first.kind !== "eof") this.advance();
      return { name: first.text || "<missing>", span: first.span };
    }
    this.advance();
    let name = first.text;
    let endSpan = first.span;
    while (this.isSymbol(".") && this.peek(1).kind === "ident") {
      this.advance();
      const seg = this.advance();
      name += `.${seg.text}`;
      endSpan = seg.span;
    }
    return { name, span: spanBetween(first.span, endSpan) };
  }

  private checkEndLabel(expectedName: string): string | undefined {
    if (this.peek().kind !== "ident") {
      return undefined;
    }
    const labelTok = this.advance();
    let fullLabel = labelTok.text;
    while (this.isSymbol(".") && this.peek(1).kind === "ident") {
      this.advance();
      fullLabel += `.${this.advance().text}`;
    }
    if (fullLabel.toLowerCase() !== expectedName.toLowerCase()) {
      this.diagnostics.push({
        code: AdaErrorCode.MISMATCHED_END_LABEL.code,
        id: AdaErrorCode.MISMATCHED_END_LABEL.id,
        rule: AdaErrorCode.MISMATCHED_END_LABEL.rule,
        severity: AdaErrorCode.MISMATCHED_END_LABEL.severity,
        message: AdaErrorCode.MISMATCHED_END_LABEL.message(expectedName, fullLabel),
        span: labelTok.span,
      });
    }
    return fullLabel;
  }

  public parseProgram(uri: string, comments: AdaComment[]): AdaProgram {
    const contextClauses: AdaContextClause[] = [];
    const packages: AdaPackageUnit[] = [];
    const subprograms: AdaSubprogram[] = [];
    const tasks: AdaTaskOrProtected[] = [];
    const typeDecls: AdaTypeDecl[] = [];
    const declarations: AdaVarDecl[] = [];
    const statements: AdaStatement[] = [];

    while (this.peek().kind !== "eof") {
      if (this.isKeyword("with") || this.isKeyword("use")) {
        contextClauses.push(this.parseContextClause());
      } else if (this.isKeyword("package")) {
        packages.push(this.parsePackageUnit());
      } else if (this.isKeyword("procedure") || this.isKeyword("function")) {
        subprograms.push(this.parseSubprogram());
      } else if (this.isKeyword("task") || this.isKeyword("protected")) {
        tasks.push(this.parseTaskOrProtected());
      } else if (this.isKeyword("type") || this.isKeyword("subtype")) {
        typeDecls.push(this.parseTypeDecl());
      } else if (this.isKeyword("pragma")) {
        this.skipToSemicolon();
      } else if (this.isObjectDeclStart()) {
        declarations.push(...this.parseObjectDecls());
      } else {
        const stmt = this.parseStatement();
        if (stmt !== null) {
          statements.push(stmt);
        }
      }
    }

    let unitName = uri.replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "") || "Ada_Unit";
    let unitKind: AdaProgram["unitKind"] = "script";
    const firstPkg = packages[0];
    const firstSub = subprograms[0];
    if (firstPkg !== undefined) {
      unitName = firstPkg.name;
      unitKind = firstPkg.isBody ? "package_body" : "package_spec";
    } else if (firstSub !== undefined) {
      unitName = firstSub.name;
      unitKind = firstSub.kind;
    }

    return {
      uri,
      unitName,
      unitKind,
      contextClauses,
      packages,
      subprograms,
      tasks,
      typeDecls,
      declarations,
      statements,
      comments,
      parseDiagnostics: this.diagnostics,
    };
  }

  private parseContextClause(): AdaContextClause {
    const kwTok = this.advance();
    const kind: "with" | "use" = kwTok.lower === "with" ? "with" : "use";
    if (kind === "use" && this.isKeyword("type")) {
      this.advance();
    }
    const units: string[] = [];
    const first = this.parseQualifiedName();
    units.push(first.name);
    while (this.matchSymbol(",")) {
      units.push(this.parseQualifiedName().name);
    }
    const endSpan = this.peek().span;
    this.expectSemicolon(`'${kind}' clause`);
    return { kind, units, span: spanBetween(kwTok.span, endSpan) };
  }

  private parsePackageUnit(): AdaPackageUnit {
    const startTok = this.advance(); // package
    const isBody = this.matchKeyword("body");
    const nameInfo = this.parseQualifiedName();

    if (!this.matchKeyword("is")) {
      this.addSyntaxError(`expected 'is' in package '${nameInfo.name}'`, this.peek().span);
    }

    const typeDecls: AdaTypeDecl[] = [];
    const declarations: AdaVarDecl[] = [];
    const subprograms: AdaSubprogram[] = [];
    const tasks: AdaTaskOrProtected[] = [];
    const statements: AdaStatement[] = [];

    // Handle `package X is new Y (...);` generic instantiation cleanly
    if (this.isKeyword("new")) {
      this.skipToSemicolon();
      return {
        name: nameInfo.name,
        isBody,
        typeDecls,
        declarations,
        subprograms,
        tasks,
        statements,
        span: spanBetween(startTok.span, this.peek().span),
      };
    }

    while (this.peek().kind !== "eof" && !this.isKeyword("begin") && !this.isKeyword("end")) {
      if (this.isKeyword("private")) {
        this.advance();
        continue;
      }
      if (this.isKeyword("use")) {
        this.parseContextClause();
      } else if (this.isKeyword("type") || this.isKeyword("subtype")) {
        typeDecls.push(this.parseTypeDecl());
      } else if (this.isKeyword("procedure") || this.isKeyword("function")) {
        subprograms.push(this.parseSubprogram());
      } else if (this.isKeyword("task") || this.isKeyword("protected")) {
        tasks.push(this.parseTaskOrProtected());
      } else if (this.isKeyword("pragma")) {
        this.skipToSemicolon();
      } else if (this.isObjectDeclStart()) {
        declarations.push(...this.parseObjectDecls());
      } else {
        const bad = this.advance();
        this.addSyntaxError(`unexpected token '${bad.text}' in package '${nameInfo.name}'`, bad.span);
        if (!this.isSymbol(";")) {
          this.skipToSemicolon();
        }
      }
    }

    if (this.matchKeyword("begin")) {
      while (this.peek().kind !== "eof" && !this.isKeyword("end")) {
        if (this.isKeyword("exception")) {
          while (this.peek().kind !== "eof" && !this.isKeyword("end")) {
            this.advance();
          }
          break;
        }
        const stmt = this.parseStatement();
        if (stmt !== null) {
          statements.push(stmt);
        }
      }
    }

    let endLabel: string | undefined;
    let endSpan = this.peek().span;
    if (this.matchKeyword("end")) {
      endLabel = this.checkEndLabel(nameInfo.name);
      endSpan = this.peek().span;
      this.expectSemicolon(`package '${nameInfo.name}'`);
    } else {
      this.addSyntaxError(`missing 'end ${nameInfo.name};'`, this.peek().span);
    }

    return {
      name: nameInfo.name,
      isBody,
      typeDecls,
      declarations,
      subprograms,
      tasks,
      statements,
      ...(endLabel !== undefined ? { endLabel } : {}),
      span: spanBetween(startTok.span, endSpan),
    };
  }

  private parseSubprogram(): AdaSubprogram {
    const kwTok = this.advance();
    const kind: "procedure" | "function" = kwTok.lower === "function" ? "function" : "procedure";
    let nameInfo: { name: string; span: AdaSpan };
    if (this.peek().kind === "string") {
      const opTok = this.advance();
      nameInfo = { name: opTok.text, span: opTok.span };
    } else {
      nameInfo = this.parseQualifiedName();
    }

    const params = this.isSymbol("(") ? this.parseParamList() : [];
    let returnType: string | undefined;
    if (this.matchKeyword("return")) {
      returnType = this.parseQualifiedName().name;
    }

    if (this.matchSymbol(";")) {
      return {
        kind,
        name: nameInfo.name,
        params,
        ...(returnType !== undefined ? { returnType } : {}),
        isSpecOnly: true,
        typeDecls: [],
        declarations: [],
        statements: [],
        span: spanBetween(kwTok.span, this.peek().span),
      };
    }

    if (!this.matchKeyword("is")) {
      this.addSyntaxError(`expected 'is' or ';' in ${kind} '${nameInfo.name}'`, this.peek().span);
    }

    if (this.isKeyword("new") || this.isKeyword("abstract") || this.isKeyword("separate")) {
      this.skipToSemicolon();
      return {
        kind,
        name: nameInfo.name,
        params,
        ...(returnType !== undefined ? { returnType } : {}),
        isSpecOnly: true,
        typeDecls: [],
        declarations: [],
        statements: [],
        span: spanBetween(kwTok.span, this.peek().span),
      };
    }

    const typeDecls: AdaTypeDecl[] = [];
    const declarations: AdaVarDecl[] = [];
    const statements: AdaStatement[] = [];

    while (this.peek().kind !== "eof" && !this.isKeyword("begin") && !this.isKeyword("end")) {
      if (this.isKeyword("use")) {
        this.parseContextClause();
      } else if (this.isKeyword("type") || this.isKeyword("subtype")) {
        typeDecls.push(this.parseTypeDecl());
      } else if (this.isKeyword("procedure") || this.isKeyword("function")) {
        // Nested helper subprogram: parse and skip into statements/decls
        this.parseSubprogram();
      } else if (this.isKeyword("pragma")) {
        this.skipToSemicolon();
      } else if (this.isObjectDeclStart()) {
        declarations.push(...this.parseObjectDecls());
      } else {
        const bad = this.advance();
        this.addSyntaxError(`unexpected token '${bad.text}' in declarative part of '${nameInfo.name}'`, bad.span);
        this.skipToSemicolon();
      }
    }

    if (this.matchKeyword("begin")) {
      while (this.peek().kind !== "eof" && !this.isKeyword("end")) {
        if (this.isKeyword("exception")) {
          while (this.peek().kind !== "eof" && !this.isKeyword("end")) {
            this.advance();
          }
          break;
        }
        const stmt = this.parseStatement();
        if (stmt !== null) {
          statements.push(stmt);
        }
      }
    } else {
      this.addSyntaxError(`expected 'begin' in ${kind} '${nameInfo.name}'`, this.peek().span);
    }

    let endLabel: string | undefined;
    let endSpan = this.peek().span;
    if (this.matchKeyword("end")) {
      endLabel = this.checkEndLabel(nameInfo.name);
      endSpan = this.peek().span;
      this.expectSemicolon(`${kind} '${nameInfo.name}'`);
    } else {
      this.addSyntaxError(`missing 'end ${nameInfo.name};'`, this.peek().span);
    }

    return {
      kind,
      name: nameInfo.name,
      params,
      ...(returnType !== undefined ? { returnType } : {}),
      isSpecOnly: false,
      typeDecls,
      declarations,
      statements,
      ...(endLabel !== undefined ? { endLabel } : {}),
      span: spanBetween(kwTok.span, endSpan),
    };
  }

  private parseParamList(): AdaParamDecl[] {
    const params: AdaParamDecl[] = [];
    if (!this.matchSymbol("(")) return params;

    while (this.peek().kind !== "eof" && !this.isSymbol(")")) {
      const groupNames: Array<{ name: string; span: AdaSpan }> = [];
      const first = this.peek();
      if (first.kind !== "ident") {
        this.addSyntaxError(`expected parameter name, found '${first.text}'`, first.span);
        break;
      }
      this.advance();
      groupNames.push({ name: first.text, span: first.span });
      while (this.matchSymbol(",")) {
        const nextTok = this.peek();
        if (nextTok.kind !== "ident") break;
        this.advance();
        groupNames.push({ name: nextTok.text, span: nextTok.span });
      }

      if (!this.matchSymbol(":")) {
        this.addSyntaxError("expected ':' in parameter declaration", this.peek().span);
        break;
      }

      let mode: AdaParamMode = "in";
      if (this.matchKeyword("in")) {
        mode = this.matchKeyword("out") ? "in out" : "in";
      } else if (this.matchKeyword("out")) {
        mode = "out";
      } else if (this.matchKeyword("access")) {
        mode = "in out";
      }

      const typeName = this.parseQualifiedName().name;
      let defaultExpr: AdaExpr | undefined;
      if (this.matchSymbol(":=")) {
        defaultExpr = this.parseExpr();
      }

      for (const item of groupNames) {
        params.push({
          name: item.name,
          mode,
          typeName,
          ...(defaultExpr !== undefined ? { defaultExpr } : {}),
          span: item.span,
        });
      }

      if (!this.matchSymbol(";")) {
        break;
      }
    }

    if (!this.matchSymbol(")")) {
      this.addSyntaxError("expected ')' closing parameter list", this.peek().span);
    }
    return params;
  }

  private parseTaskOrProtected(): AdaTaskOrProtected {
    const kwTok = this.advance();
    const kind: "task" | "protected" = kwTok.lower === "protected" ? "protected" : "task";
    const isBody = this.matchKeyword("body");
    if (!isBody) {
      this.matchKeyword("type");
    }
    const nameInfo = this.parseQualifiedName();

    const typeDecls: AdaTypeDecl[] = [];
    const declarations: AdaVarDecl[] = [];
    const subprograms: AdaSubprogram[] = [];
    const statements: AdaStatement[] = [];

    if (this.matchSymbol(";")) {
      return {
        kind,
        isBody,
        name: nameInfo.name,
        typeDecls,
        declarations,
        subprograms,
        statements,
        span: spanBetween(kwTok.span, this.peek().span),
      };
    }

    if (this.matchKeyword("is")) {
      while (this.peek().kind !== "eof" && !this.isKeyword("begin") && !this.isKeyword("end")) {
        if (this.isKeyword("private")) {
          this.advance();
          continue;
        }
        if (this.isKeyword("entry")) {
          this.advance();
          const entryName = this.parseQualifiedName();
          const entryParams = this.isSymbol("(") ? this.parseParamList() : [];
          if (this.matchKeyword("when")) {
            this.parseExpr();
          }
          if (this.matchKeyword("is")) {
            while (this.peek().kind !== "eof" && !this.isKeyword("begin") && !this.isKeyword("end")) {
              if (this.isObjectDeclStart()) {
                declarations.push(...this.parseObjectDecls());
              } else {
                this.advance();
              }
            }
            if (this.matchKeyword("begin")) {
              while (this.peek().kind !== "eof" && !this.isKeyword("end")) {
                const stmt = this.parseStatement();
                if (stmt !== null) statements.push(stmt);
              }
            }
            if (this.matchKeyword("end")) {
              this.checkEndLabel(entryName.name);
              this.expectSemicolon(`entry '${entryName.name}'`);
            }
          } else {
            this.expectSemicolon(`entry '${entryName.name}'`);
          }
          subprograms.push({
            kind: "procedure",
            name: entryName.name,
            params: entryParams,
            isSpecOnly: !isBody,
            typeDecls: [],
            declarations: [],
            statements: [],
            span: entryName.span,
          });
        } else if (this.isKeyword("procedure") || this.isKeyword("function")) {
          subprograms.push(this.parseSubprogram());
        } else if (this.isKeyword("type") || this.isKeyword("subtype")) {
          typeDecls.push(this.parseTypeDecl());
        } else if (this.isObjectDeclStart()) {
          declarations.push(...this.parseObjectDecls());
        } else {
          this.advance();
        }
      }

      if (this.matchKeyword("begin")) {
        while (this.peek().kind !== "eof" && !this.isKeyword("end")) {
          const stmt = this.parseStatement();
          if (stmt !== null) statements.push(stmt);
        }
      }

      let endLabel: string | undefined;
      if (this.matchKeyword("end")) {
        endLabel = this.checkEndLabel(nameInfo.name);
        this.expectSemicolon(`${kind} '${nameInfo.name}'`);
      }

      return {
        kind,
        isBody,
        name: nameInfo.name,
        typeDecls,
        declarations,
        subprograms,
        statements,
        ...(endLabel !== undefined ? { endLabel } : {}),
        span: spanBetween(kwTok.span, this.peek().span),
      };
    }

    this.skipToSemicolon();
    return {
      kind,
      isBody,
      name: nameInfo.name,
      typeDecls,
      declarations,
      subprograms,
      statements,
      span: spanBetween(kwTok.span, this.peek().span),
    };
  }

  private parseTypeDecl(): AdaTypeDecl {
    const kwTok = this.advance();
    const kind: "type" | "subtype" = kwTok.lower === "subtype" ? "subtype" : "type";
    const nameTok = this.peek();
    const typeName = nameTok.kind === "ident" ? this.advance().text : "<missing>";
    if (nameTok.kind !== "ident") {
      this.addSyntaxError("expected type identifier", nameTok.span);
    }

    let baseType: string | undefined;
    let digits: number | undefined;
    let delta: number | undefined;
    let rangeLow: number | undefined;
    let rangeHigh: number | undefined;
    let enumLiterals: string[] | undefined;

    if (!this.matchKeyword("is")) {
      if (this.matchSymbol(";")) {
        return { kind, name: typeName, span: spanBetween(kwTok.span, this.peek().span) };
      }
      this.addSyntaxError(`expected 'is' in ${kind} '${typeName}'`, this.peek().span);
    }

    if (kind === "subtype") {
      baseType = this.parseQualifiedName().name;
    }

    if (this.matchKeyword("digits")) {
      const val = evaluateStaticExpr(this.parseExpr());
      if (typeof val === "number") digits = val;
    } else if (this.matchKeyword("delta")) {
      const val = evaluateStaticExpr(this.parseExpr());
      if (typeof val === "number") delta = val;
    } else if (kind === "type" && this.matchSymbol("(")) {
      const literals: string[] = [];
      while (this.peek().kind !== "eof" && !this.isSymbol(")")) {
        if (this.peek().kind === "ident" || this.peek().kind === "char") {
          literals.push(this.advance().text);
        } else {
          this.advance();
        }
        if (!this.matchSymbol(",")) break;
      }
      this.matchSymbol(")");
      enumLiterals = literals;
    }

    if (this.matchKeyword("range")) {
      const loExpr = this.parseSimpleExpr();
      const loVal = evaluateStaticExpr(loExpr);
      if (typeof loVal === "number") rangeLow = loVal;
      if (this.matchSymbol("..")) {
        const hiExpr = this.parseSimpleExpr();
        const hiVal = evaluateStaticExpr(hiExpr);
        if (typeof hiVal === "number") rangeHigh = hiVal;
      }
    }

    // Consume any remaining clauses on complex Ada record/array type declarations before ';'
    while (this.peek().kind !== "eof" && !this.isSymbol(";")) {
      if (this.isKeyword("record")) {
        while (this.peek().kind !== "eof" && !this.isKeyword("end")) {
          this.advance();
        }
        this.matchKeyword("end");
        this.matchKeyword("record");
      } else {
        if (baseType === undefined && this.peek().kind === "ident") {
          baseType = this.advance().text;
        } else {
          this.advance();
        }
      }
    }

    const endSpan = this.peek().span;
    this.expectSemicolon(`${kind} '${typeName}'`);

    return {
      kind,
      name: typeName,
      ...(baseType !== undefined ? { baseType } : {}),
      ...(digits !== undefined ? { digits } : {}),
      ...(delta !== undefined ? { delta } : {}),
      ...(rangeLow !== undefined ? { rangeLow } : {}),
      ...(rangeHigh !== undefined ? { rangeHigh } : {}),
      ...(enumLiterals !== undefined ? { enumLiterals } : {}),
      span: spanBetween(kwTok.span, endSpan),
    };
  }

  private isObjectDeclStart(): boolean {
    if (this.peek().kind !== "ident") return false;
    let lookahead = 1;
    while (this.isSymbol(",", lookahead) && this.peek(lookahead + 1).kind === "ident") {
      lookahead += 2;
    }
    return this.isSymbol(":", lookahead);
  }

  private parseObjectDecls(): AdaVarDecl[] {
    const names: Array<{ name: string; span: AdaSpan }> = [];
    const first = this.advance();
    names.push({ name: first.text, span: first.span });
    while (this.matchSymbol(",")) {
      const next = this.peek();
      if (next.kind !== "ident") {
        this.addSyntaxError("expected identifier in declaration list", next.span);
        break;
      }
      this.advance();
      names.push({ name: next.text, span: next.span });
    }

    if (!this.matchSymbol(":")) {
      this.addSyntaxError("expected ':' in object declaration", this.peek().span);
      this.skipToSemicolon();
      return [];
    }

    this.matchKeyword("aliased");
    const isConstant = this.matchKeyword("constant");
    const typeName = this.parseQualifiedName().name;

    // Optional subtype constraint on object declaration (e.g., `range 0 .. 10` or `(1 .. 4)`)
    if (this.matchKeyword("range")) {
      this.parseSimpleExpr();
      if (this.matchSymbol("..")) {
        this.parseSimpleExpr();
      }
    } else if (this.isSymbol("(")) {
      let depth = 0;
      do {
        if (this.isSymbol("(")) depth++;
        else if (this.isSymbol(")")) depth--;
        this.advance();
      } while (depth > 0 && this.peek().kind !== "eof");
    }

    let initialExpr: AdaExpr | undefined;
    let initialValue: number | boolean | undefined;
    if (this.matchSymbol(":=")) {
      initialExpr = this.parseExpr();
      initialValue = evaluateStaticExpr(initialExpr);
    }

    const endSpan = this.peek().span;
    this.expectSemicolon(`declaration of '${first.text}'`);

    return names.map((item) => ({
      name: item.name,
      typeName,
      isConstant,
      ...(initialExpr !== undefined ? { initialExpr } : {}),
      ...(initialValue !== undefined ? { initialValue } : {}),
      span: spanBetween(item.span, endSpan),
    }));
  }

  private parseStatement(): AdaStatement | null {
    const tok = this.peek();
    if (tok.kind === "eof") return null;

    if (this.matchKeyword("null")) {
      this.expectSemicolon("'null' statement");
      return { kind: "null", span: tok.span };
    }

    if (this.matchKeyword("return")) {
      let expr: AdaExpr | undefined;
      if (!this.isSymbol(";")) {
        expr = this.parseExpr();
      }
      this.expectSemicolon("'return' statement");
      return {
        kind: "return",
        ...(expr !== undefined ? { expr } : {}),
        span: tok.span,
      };
    }

    if (this.isKeyword("if")) {
      return this.parseIfStmt();
    }

    if (this.isKeyword("for") || this.isKeyword("while") || this.isKeyword("loop")) {
      return this.parseLoopStmt();
    }

    if (tok.kind === "ident") {
      const targetInfo = this.parseQualifiedName();
      if (this.matchSymbol(":=")) {
        const expr = this.parseExpr();
        const endSpan = this.peek().span;
        this.expectSemicolon(`assignment to '${targetInfo.name}'`);
        return {
          kind: "assignment",
          target: targetInfo.name,
          expr,
          span: spanBetween(targetInfo.span, endSpan),
        };
      }

      const args: AdaExpr[] = [];
      if (this.matchSymbol("(")) {
        if (!this.isSymbol(")")) {
          args.push(this.parseArgExpr());
          while (this.matchSymbol(",")) {
            args.push(this.parseArgExpr());
          }
        }
        if (!this.matchSymbol(")")) {
          this.addSyntaxError(`expected ')' in call to '${targetInfo.name}'`, this.peek().span);
        }
      }
      const endSpan = this.peek().span;
      this.expectSemicolon(`call to '${targetInfo.name}'`);
      return {
        kind: "call",
        callee: targetInfo.name,
        args,
        span: spanBetween(targetInfo.span, endSpan),
      };
    }

    const bad = this.advance();
    this.addSyntaxError(`unexpected token '${bad.text}' in statement`, bad.span);
    this.skipToSemicolon();
    return null;
  }

  private parseIfStmt(): AdaStatement {
    const startTok = this.advance(); // if
    const condition = this.parseExpr();
    if (!this.matchKeyword("then")) {
      this.addSyntaxError("expected 'then' after 'if' condition", this.peek().span);
    }

    const thenBranch: AdaStatement[] = [];
    while (
      this.peek().kind !== "eof" &&
      !this.isKeyword("elsif") &&
      !this.isKeyword("else") &&
      !this.isKeyword("end")
    ) {
      const stmt = this.parseStatement();
      if (stmt !== null) thenBranch.push(stmt);
    }

    const elsifBranches: AdaElsifBranch[] = [];
    while (this.matchKeyword("elsif")) {
      const elsifCond = this.parseExpr();
      if (!this.matchKeyword("then")) {
        this.addSyntaxError("expected 'then' after 'elsif' condition", this.peek().span);
      }
      const body: AdaStatement[] = [];
      while (
        this.peek().kind !== "eof" &&
        !this.isKeyword("elsif") &&
        !this.isKeyword("else") &&
        !this.isKeyword("end")
      ) {
        const stmt = this.parseStatement();
        if (stmt !== null) body.push(stmt);
      }
      elsifBranches.push({ condition: elsifCond, body });
    }

    const elseBranch: AdaStatement[] = [];
    if (this.matchKeyword("else")) {
      while (this.peek().kind !== "eof" && !this.isKeyword("end")) {
        const stmt = this.parseStatement();
        if (stmt !== null) elseBranch.push(stmt);
      }
    }

    let endSpan = this.peek().span;
    if (this.matchKeyword("end")) {
      if (!this.matchKeyword("if")) {
        this.addSyntaxError("expected 'end if;'", this.peek().span);
      }
      endSpan = this.peek().span;
      this.expectSemicolon("'end if'");
    } else {
      this.addSyntaxError("missing 'end if;'", this.peek().span);
    }

    return {
      kind: "if",
      condition,
      thenBranch,
      elsifBranches,
      elseBranch,
      span: spanBetween(startTok.span, endSpan),
    };
  }

  private parseLoopStmt(): AdaStatement {
    const startTok = this.advance();
    let loopVar: string | undefined;
    let rangeLow: AdaExpr | undefined;
    let rangeHigh: AdaExpr | undefined;
    let condition: AdaExpr | undefined;

    if (startTok.lower === "for") {
      if (this.peek().kind === "ident") {
        loopVar = this.advance().text;
      }
      this.matchKeyword("in");
      this.matchKeyword("reverse");
      rangeLow = this.parseSimpleExpr();
      if (this.matchSymbol("..")) {
        rangeHigh = this.parseSimpleExpr();
      }
      if (!this.matchKeyword("loop")) {
        this.addSyntaxError("expected 'loop' in 'for' statement", this.peek().span);
      }
    } else if (startTok.lower === "while") {
      condition = this.parseExpr();
      if (!this.matchKeyword("loop")) {
        this.addSyntaxError("expected 'loop' in 'while' statement", this.peek().span);
      }
    }

    const body: AdaStatement[] = [];
    while (this.peek().kind !== "eof" && !this.isKeyword("end")) {
      const stmt = this.parseStatement();
      if (stmt !== null) body.push(stmt);
    }

    let endSpan = this.peek().span;
    if (this.matchKeyword("end")) {
      if (!this.matchKeyword("loop")) {
        this.addSyntaxError("expected 'end loop;'", this.peek().span);
      }
      endSpan = this.peek().span;
      this.expectSemicolon("'end loop'");
    } else {
      this.addSyntaxError("missing 'end loop;'", this.peek().span);
    }

    return {
      kind: "loop",
      ...(loopVar !== undefined ? { loopVar } : {}),
      ...(rangeLow !== undefined ? { rangeLow } : {}),
      ...(rangeHigh !== undefined ? { rangeHigh } : {}),
      ...(condition !== undefined ? { condition } : {}),
      body,
      span: spanBetween(startTok.span, endSpan),
    };
  }

  private parseArgExpr(): AdaExpr {
    // Support named parameter association `Param => Expr`
    if (this.peek().kind === "ident" && this.isSymbol("=>", 1)) {
      this.advance();
      this.advance();
    }
    return this.parseExpr();
  }

  private parseExpr(): AdaExpr {
    let left = this.parseRelationalExpr();
    while (this.isKeyword("and") || this.isKeyword("or") || this.isKeyword("xor")) {
      const opTok = this.advance();
      if (opTok.lower === "and") {
        this.matchKeyword("then");
      } else if (opTok.lower === "or") {
        this.matchKeyword("else");
      }
      const right = this.parseRelationalExpr();
      left = {
        kind: "binary",
        op: opTok.lower as AdaBinaryOp,
        left,
        right,
        span: spanBetween(left.span, right.span),
      };
    }
    return left;
  }

  private parseRelationalExpr(): AdaExpr {
    const left = this.parseSimpleExpr();
    if (
      this.isSymbol("=") ||
      this.isSymbol("/=") ||
      this.isSymbol("<") ||
      this.isSymbol("<=") ||
      this.isSymbol(">") ||
      this.isSymbol(">=")
    ) {
      const opTok = this.advance();
      const right = this.parseSimpleExpr();
      return {
        kind: "binary",
        op: opTok.text as AdaBinaryOp,
        left,
        right,
        span: spanBetween(left.span, right.span),
      };
    }
    return left;
  }

  private parseSimpleExpr(): AdaExpr {
    let left = this.parseTerm();
    while (this.isSymbol("+") || this.isSymbol("-") || this.isSymbol("&")) {
      const opTok = this.advance();
      const right = this.parseTerm();
      left = {
        kind: "binary",
        op: opTok.text as AdaBinaryOp,
        left,
        right,
        span: spanBetween(left.span, right.span),
      };
    }
    return left;
  }

  private parseTerm(): AdaExpr {
    let left = this.parseFactor();
    while (this.isSymbol("*") || this.isSymbol("/") || this.isKeyword("mod") || this.isKeyword("rem")) {
      const opTok = this.advance();
      const op = (opTok.kind === "ident" ? opTok.lower : opTok.text) as AdaBinaryOp;
      const right = this.parseFactor();
      left = {
        kind: "binary",
        op,
        left,
        right,
        span: spanBetween(left.span, right.span),
      };
    }
    return left;
  }

  private parseFactor(): AdaExpr {
    if (this.isSymbol("+") || this.isSymbol("-") || this.isKeyword("not") || this.isKeyword("abs")) {
      const opTok = this.advance();
      const op = (opTok.kind === "ident" ? opTok.lower : opTok.text) as AdaUnaryOp;
      const operand = this.parseFactor();
      return {
        kind: "unary",
        op,
        operand,
        span: spanBetween(opTok.span, operand.span),
      };
    }
    const base = this.parsePrimary();
    if (this.matchSymbol("**")) {
      const exp = this.parseFactor();
      return {
        kind: "binary",
        op: "**",
        left: base,
        right: exp,
        span: spanBetween(base.span, exp.span),
      };
    }
    return base;
  }

  private parsePrimary(): AdaExpr {
    const tok = this.peek();

    if (tok.kind === "number") {
      this.advance();
      const { value, isReal } = parseNumericLiteral(tok.text);
      return { kind: "number", value, isReal, raw: tok.text, span: tok.span };
    }

    if (tok.kind === "string") {
      this.advance();
      return { kind: "string", value: tok.text.slice(1, -1), span: tok.span };
    }

    if (tok.kind === "char") {
      this.advance();
      return { kind: "string", value: tok.text.slice(1, -1), span: tok.span };
    }

    if (this.matchSymbol("(")) {
      const inner = this.parseExpr();
      if (!this.matchSymbol(")")) {
        this.addSyntaxError("expected ')' closing parenthesized expression", this.peek().span);
      }
      return inner;
    }

    if (tok.kind === "ident") {
      const nameInfo = this.parseQualifiedName();
      const lower = nameInfo.name.toLowerCase();
      if (lower === "true" || lower === "false") {
        return { kind: "boolean", value: lower === "true", span: nameInfo.span };
      }

      // Attribute tick: X'First, X'Range
      if (this.isSymbol("'") && this.peek(1).kind === "ident") {
        this.advance();
        const attrTok = this.advance();
        return {
          kind: "attribute",
          prefix: nameInfo.name,
          attribute: attrTok.text,
          span: spanBetween(nameInfo.span, attrTok.span),
        };
      }

      // Call or subscript expression: F(x, y)
      if (this.matchSymbol("(")) {
        const args: AdaExpr[] = [];
        if (!this.isSymbol(")")) {
          args.push(this.parseArgExpr());
          while (this.matchSymbol(",")) {
            args.push(this.parseArgExpr());
          }
        }
        const closeSpan = this.peek().span;
        if (!this.matchSymbol(")")) {
          this.addSyntaxError(`expected ')' in call to '${nameInfo.name}'`, closeSpan);
        }
        return {
          kind: "call",
          callee: nameInfo.name,
          args,
          span: spanBetween(nameInfo.span, closeSpan),
        };
      }

      return { kind: "ident", name: nameInfo.name, span: nameInfo.span };
    }

    this.addSyntaxError(`unexpected token '${tok.text || "EOF"}' in expression`, tok.span);
    if (tok.kind !== "eof") this.advance();
    return { kind: "number", value: 0, isReal: true, raw: "0.0", span: tok.span };
  }
}

/**
 * Parses Ada 83 / Ada 95 source text into an {@link AdaProgram} domain IR.
 */
export function parseAda(text: string, uri = "sample.adb"): AdaProgram {
  const { tokens, comments } = tokenizeAda(text);
  const parser = new AdaParser(tokens);
  return parser.parseProgram(uri, comments);
}

// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom Recursive-Descent Parser for ALGOL 60 (1960 / 1963 Revised Report).
 *
 * Supports `begin ... end` lexical blocks, `comment ... ;`, `real`/`integer`/`Boolean`
 * scalars and `array` bounds, `procedure` declarations with `value` and parameter
 * type specifications, `for ... := ... step ... until ... do` loops, `if ... then ... else`
 * statements and expressions, `goto`/`go to`, labels, and full arithmetic/Boolean expressions.
 */

import { Algol60ErrorCode } from "../errors.js";
import type {
  Algol60ArrayBound,
  Algol60ArrayDecl,
  Algol60AssignmentStmt,
  Algol60BinaryOp,
  Algol60BlockStmt,
  Algol60Comment,
  Algol60Declaration,
  Algol60Expr,
  Algol60ForStmt,
  Algol60IfStmt,
  Algol60ParseError,
  Algol60ProcedureDecl,
  Algol60ProcedureSpec,
  Algol60Program,
  Algol60Span,
  Algol60Statement,
  Algol60Type,
  Algol60VarDecl,
} from "../types.js";

type TokenKind = "keyword" | "ident" | "number" | "string" | "assign" | "op" | "punct" | "eof";

interface Token {
  kind: TokenKind;
  text: string;
  isInteger?: boolean | undefined;
  span: Algol60Span;
}

const KEYWORDS = new Set<string>([
  "begin",
  "end",
  "real",
  "integer",
  "Boolean",
  "boolean",
  "array",
  "own",
  "procedure",
  "value",
  "for",
  "step",
  "until",
  "while",
  "do",
  "if",
  "then",
  "else",
  "goto",
  "go",
  "to",
  "comment",
  "true",
  "false",
  "and",
  "or",
  "not",
  "div",
  "label",
  "string",
  "switch",
]);

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isAlpha(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z");
}

function isIdentChar(ch: string): boolean {
  return isAlpha(ch) || isDigit(ch) || ch === "_";
}

function normalizeTypeKeyword(word: string): Algol60Type | null {
  if (word === "real") return "real";
  if (word === "integer") return "integer";
  if (word === "Boolean" || word === "boolean") return "Boolean";
  return null;
}

function deriveProgramName(uri: string, procedures: Algol60ProcedureDecl[]): string {
  const clean = uri.replace(/\\/g, "/");
  const base = clean.split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  if (stem && stem !== "sample" && stem !== "untitled") {
    return stem;
  }
  const firstProc = procedures[0];
  if (firstProc) return firstProc.name;
  return stem || "algol60_program";
}

interface LexResult {
  tokens: Token[];
  comments: Algol60Comment[];
  errors: Algol60ParseError[];
}

function tokenizeAlgol60(source: string): LexResult {
  const tokens: Token[] = [];
  const comments: Algol60Comment[] = [];
  const errors: Algol60ParseError[] = [];

  const n = source.length;
  let i = 0;
  let line = 1;
  let col = 1;

  function advanceChar(): string {
    const ch = source[i] ?? "";
    i++;
    if (ch === "\n") {
      line++;
      col = 1;
    } else {
      col++;
    }
    return ch;
  }

  function makeSpan(
    startOffset: number,
    startLine: number,
    startCol: number,
    endOffset: number,
    endLine: number,
    endCol: number,
  ): Algol60Span {
    return { startOffset, endOffset, line: startLine, col: startCol, endLine, endCol };
  }

  while (i < n) {
    const ch = source[i] ?? "";

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      advanceChar();
      continue;
    }

    const startOffset = i;
    const startLine = line;
    const startCol = col;

    // String literals '...' or "..."
    if (ch === "'" || ch === '"') {
      const quote = advanceChar();
      let value = "";
      let closed = false;
      while (i < n) {
        const cur = advanceChar();
        if (cur === quote) {
          closed = true;
          break;
        }
        value += cur;
      }
      const span = makeSpan(startOffset, startLine, startCol, i, line, col);
      if (!closed) {
        errors.push({
          code: Algol60ErrorCode.SYNTAX_ERROR.code,
          id: Algol60ErrorCode.SYNTAX_ERROR.id,
          rule: Algol60ErrorCode.SYNTAX_ERROR.rule,
          message: Algol60ErrorCode.SYNTAX_ERROR.message("unterminated string literal"),
          span,
        });
      }
      tokens.push({ kind: "string", text: value, span });
      continue;
    }

    // Numeric literals: integer or real (with . or e/E exponent)
    if (isDigit(ch) || (ch === "." && i + 1 < n && isDigit(source[i + 1] ?? ""))) {
      let isInteger = ch !== ".";
      while (i < n && isDigit(source[i] ?? "")) {
        advanceChar();
      }
      if (i < n && source[i] === ".") {
        isInteger = false;
        advanceChar();
        while (i < n && isDigit(source[i] ?? "")) {
          advanceChar();
        }
      }
      if (i < n && (source[i] === "e" || source[i] === "E")) {
        const nextCh = source[i + 1] ?? "";
        const nextNextCh = source[i + 2] ?? "";
        if (isDigit(nextCh) || ((nextCh === "+" || nextCh === "-") && isDigit(nextNextCh))) {
          isInteger = false;
          advanceChar(); // e/E
          if (source[i] === "+" || source[i] === "-") {
            advanceChar();
          }
          while (i < n && isDigit(source[i] ?? "")) {
            advanceChar();
          }
        }
      }
      const raw = source.slice(startOffset, i);
      tokens.push({
        kind: "number",
        text: raw,
        isInteger,
        span: makeSpan(startOffset, startLine, startCol, i, line, col),
      });
      continue;
    }

    // Identifiers and keywords (including `comment ... ;`)
    if (isAlpha(ch)) {
      while (i < n && isIdentChar(source[i] ?? "")) {
        advanceChar();
      }
      const word = source.slice(startOffset, i);

      // ALGOL 60 `comment ... ;` directive
      if (word === "comment") {
        const bodyStart = i;
        while (i < n && source[i] !== ";") {
          advanceChar();
        }
        const commentText = source.slice(bodyStart, i).trim();
        if (i < n && source[i] === ";") {
          advanceChar();
        }
        comments.push({
          text: commentText,
          span: makeSpan(startOffset, startLine, startCol, i, line, col),
        });
        continue;
      }

      const span = makeSpan(startOffset, startLine, startCol, i, line, col);
      if (KEYWORDS.has(word)) {
        tokens.push({ kind: "keyword", text: word, span });
      } else {
        tokens.push({ kind: "ident", text: word, span });
      }
      continue;
    }

    // Two-character operators
    const two = source.slice(i, i + 2);
    if (two === ":=") {
      advanceChar();
      advanceChar();
      tokens.push({
        kind: "assign",
        text: ":=",
        span: makeSpan(startOffset, startLine, startCol, i, line, col),
      });
      continue;
    }
    if (two === "//" || two === "**" || two === "<=" || two === ">=" || two === "<>" || two === "!=") {
      advanceChar();
      advanceChar();
      tokens.push({
        kind: "op",
        text: two,
        span: makeSpan(startOffset, startLine, startCol, i, line, col),
      });
      continue;
    }

    // Single-character operators and punctuation
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "^" || ch === "<" || ch === ">" || ch === "=") {
      advanceChar();
      tokens.push({
        kind: "op",
        text: ch,
        span: makeSpan(startOffset, startLine, startCol, i, line, col),
      });
      continue;
    }

    if (ch === "(" || ch === ")" || ch === "[" || ch === "]" || ch === "," || ch === ";" || ch === ":") {
      advanceChar();
      tokens.push({
        kind: "punct",
        text: ch,
        span: makeSpan(startOffset, startLine, startCol, i, line, col),
      });
      continue;
    }

    // Unknown character
    advanceChar();
    const badSpan = makeSpan(startOffset, startLine, startCol, i, line, col);
    errors.push({
      code: Algol60ErrorCode.SYNTAX_ERROR.code,
      id: Algol60ErrorCode.SYNTAX_ERROR.id,
      rule: Algol60ErrorCode.SYNTAX_ERROR.rule,
      message: Algol60ErrorCode.SYNTAX_ERROR.message(`unexpected character '${ch}'`),
      span: badSpan,
    });
  }

  const eofSpan = makeSpan(i, line, col, i, line, col);
  tokens.push({ kind: "eof", text: "", span: eofSpan });
  return { tokens, comments, errors };
}

class Algol60Parser {
  private readonly tokens: Token[];
  private readonly source: string;
  private readonly diagnostics: Algol60ParseError[];
  private readonly allAssignments: Algol60AssignmentStmt[] = [];
  private readonly allProcedures: Algol60ProcedureDecl[] = [];
  private pos = 0;
  private loopDepth = 0;
  private procDepth = 0;

  constructor(source: string, tokens: Token[], diagnostics: Algol60ParseError[]) {
    this.source = source;
    this.tokens = tokens;
    this.diagnostics = diagnostics;
  }

  private peek(offset = 0): Token {
    const idx = this.pos + offset;
    if (idx < 0) return this.tokens[0]!;
    if (idx >= this.tokens.length) return this.tokens[this.tokens.length - 1]!;
    return this.tokens[idx]!;
  }

  private advance(): Token {
    const cur = this.peek(0);
    if (cur.kind !== "eof") {
      this.pos++;
    }
    return cur;
  }

  private isKeyword(kw: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.kind === "keyword" && t.text === kw;
  }

  private isPunct(p: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.kind === "punct" && t.text === p;
  }

  private isOp(op: string, offset = 0): boolean {
    const t = this.peek(offset);
    return (t.kind === "op" || t.kind === "keyword") && t.text === op;
  }

  private mergeSpan(start: Algol60Span, end: Algol60Span): Algol60Span {
    return {
      startOffset: start.startOffset,
      endOffset: end.endOffset,
      line: start.line,
      col: start.col,
      endLine: end.endLine ?? end.line,
      endCol: end.endCol ?? end.col,
    };
  }

  private reportSyntax(message: string, span?: Algol60Span): void {
    const targetSpan = span ?? this.peek(0).span;
    this.diagnostics.push({
      code: Algol60ErrorCode.SYNTAX_ERROR.code,
      id: Algol60ErrorCode.SYNTAX_ERROR.id,
      rule: Algol60ErrorCode.SYNTAX_ERROR.rule,
      message: Algol60ErrorCode.SYNTAX_ERROR.message(message),
      span: targetSpan,
    });
  }

  private reportUnbalanced(message: string, span?: Algol60Span): void {
    const targetSpan = span ?? this.peek(0).span;
    this.diagnostics.push({
      code: Algol60ErrorCode.UNBALANCED_BLOCK.code,
      id: Algol60ErrorCode.UNBALANCED_BLOCK.id,
      rule: Algol60ErrorCode.UNBALANCED_BLOCK.rule,
      message: Algol60ErrorCode.UNBALANCED_BLOCK.message(message),
      span: targetSpan,
    });
  }

  private recoverToSeparator(): void {
    while (this.peek().kind !== "eof") {
      if (this.isPunct(";") || this.isKeyword("end") || this.isKeyword("else")) {
        break;
      }
      this.advance();
    }
  }

  private startsDeclaration(): boolean {
    const t0 = this.peek(0);
    if (t0.kind !== "keyword") return false;
    if (
      t0.text === "own" ||
      t0.text === "real" ||
      t0.text === "integer" ||
      t0.text === "Boolean" ||
      t0.text === "boolean" ||
      t0.text === "array" ||
      t0.text === "procedure" ||
      t0.text === "switch" ||
      t0.text === "label" ||
      t0.text === "string"
    ) {
      return true;
    }
    return false;
  }

  parseProgram(): {
    hasProgramBlock: boolean;
    declarations: Algol60Declaration[];
    statements: Algol60Statement[];
    assignments: Algol60AssignmentStmt[];
    procedures: Algol60ProcedureDecl[];
  } {
    const declarations: Algol60Declaration[] = [];
    const statements: Algol60Statement[] = [];
    let hasProgramBlock = false;

    while (this.isPunct(";")) {
      this.advance();
    }

    if (this.isKeyword("begin")) {
      hasProgramBlock = true;
      const block = this.parseBlock();
      declarations.push(...block.declarations);
      statements.push(...block.statements);
      while (this.isPunct(";")) {
        this.advance();
      }
      if (this.peek().kind !== "eof") {
        if (this.isKeyword("end")) {
          this.reportUnbalanced("unexpected 'end' after program block", this.peek().span);
        } else {
          this.reportSyntax(`unexpected trailing token '${this.peek().text}' after program block`, this.peek().span);
        }
      }
    } else if (this.peek().kind !== "eof") {
      while (this.peek().kind !== "eof") {
        if (this.isPunct(";")) {
          this.advance();
          continue;
        }
        if (this.isKeyword("end")) {
          this.reportUnbalanced("unexpected 'end' without matching 'begin'", this.peek().span);
          this.advance();
          continue;
        }
        if (this.startsDeclaration()) {
          declarations.push(...this.parseDeclaration());
        } else {
          statements.push(this.parseStatement());
        }
        if (this.isPunct(";")) {
          this.advance();
        }
      }
    }

    return {
      hasProgramBlock,
      declarations,
      statements,
      assignments: this.allAssignments,
      procedures: this.allProcedures,
    };
  }

  private parseBlock(): Algol60BlockStmt {
    const beginTok = this.advance(); // 'begin'
    const declarations: Algol60Declaration[] = [];
    const statements: Algol60Statement[] = [];

    while (this.peek().kind !== "eof" && !this.isKeyword("end")) {
      if (this.isPunct(";")) {
        this.advance();
        continue;
      }

      if (this.startsDeclaration()) {
        declarations.push(...this.parseDeclaration());
        if (this.isPunct(";")) {
          this.advance();
        }
      } else {
        const stmt = this.parseStatement();
        statements.push(stmt);
        if (this.isPunct(";")) {
          this.advance();
        } else if (!this.isKeyword("end") && this.peek().kind !== "eof") {
          this.reportSyntax(`expected ';' or 'end' after statement, found '${this.peek().text}'`, this.peek().span);
          this.recoverToSeparator();
          if (this.isPunct(";")) {
            this.advance();
          }
        }
      }
    }

    let endSpan = this.peek().span;
    if (this.isKeyword("end")) {
      endSpan = this.advance().span;
      // Optional ALGOL 60 end-comment: any non-keyword/non-separator text right after `end` is skipped if semicolon follows,
      // though standard structured inputs end cleanly with `;` or EOF or `else`.
    } else {
      this.reportUnbalanced("missing closing 'end' for 'begin' block", beginTok.span);
    }

    return {
      kind: "block",
      declarations,
      statements,
      span: this.mergeSpan(beginTok.span, endSpan),
    };
  }

  private parseDeclaration(): Algol60Declaration[] {
    const startTok = this.peek();
    let own = false;
    if (this.isKeyword("own")) {
      own = true;
      this.advance();
    }

    let declaredType: Algol60Type | undefined;
    const typeCandidate = normalizeTypeKeyword(this.peek().text);
    if (this.peek().kind === "keyword" && typeCandidate !== null) {
      declaredType = typeCandidate;
      this.advance();
    }

    if (this.isKeyword("procedure")) {
      return [this.parseProcedureDeclaration(startTok.span, declaredType)];
    }

    if (this.isKeyword("array")) {
      return this.parseArrayDeclarations(startTok.span, declaredType ?? "real", own);
    }

    if (declaredType !== undefined) {
      return this.parseScalarVarDeclarations(startTok.span, declaredType, own);
    }

    // switch / label / string fallback declaration
    if (this.isKeyword("switch") || this.isKeyword("label") || this.isKeyword("string")) {
      this.advance();
      this.recoverToSeparator();
      return [];
    }

    this.reportSyntax(`unexpected declaration starting with '${this.peek().text}'`, this.peek().span);
    this.recoverToSeparator();
    return [];
  }

  private parseScalarVarDeclarations(startSpan: Algol60Span, varType: Algol60Type, own: boolean): Algol60VarDecl[] {
    const decls: Algol60VarDecl[] = [];
    while (this.peek().kind !== "eof") {
      const tok = this.peek();
      if (tok.kind !== "ident") {
        this.reportSyntax(`expected identifier in '${varType}' declaration, found '${tok.text}'`, tok.span);
        this.recoverToSeparator();
        break;
      }
      this.advance();
      decls.push({
        kind: "var",
        name: tok.text,
        varType,
        own,
        span: this.mergeSpan(startSpan, tok.span),
      });
      if (this.isPunct(",")) {
        this.advance();
        continue;
      }
      break;
    }

    if (!this.isPunct(";")) {
      this.reportSyntax(`expected ';' after '${varType}' declaration`, this.peek().span);
      this.recoverToSeparator();
    }
    return decls;
  }

  private parseArrayDeclarations(startSpan: Algol60Span, elementType: Algol60Type, own: boolean): Algol60ArrayDecl[] {
    this.advance(); // 'array'
    const decls: Algol60ArrayDecl[] = [];
    const pendingNames: { name: string; span: Algol60Span }[] = [];

    while (this.peek().kind !== "eof") {
      const nameTok = this.peek();
      if (nameTok.kind !== "ident") {
        this.reportSyntax(`expected array identifier, found '${nameTok.text}'`, nameTok.span);
        this.recoverToSeparator();
        break;
      }
      this.advance();
      pendingNames.push({ name: nameTok.text, span: nameTok.span });

      if (this.isPunct(",")) {
        this.advance();
        continue;
      }

      if (this.isPunct("[")) {
        this.advance(); // '['
        const bounds: Algol60ArrayBound[] = [];
        while (this.peek().kind !== "eof" && !this.isPunct("]")) {
          const lower = this.parseExpression();
          if (this.isPunct(":")) {
            this.advance();
          } else {
            this.reportSyntax("expected ':' in array bound pair", this.peek().span);
          }
          const upper = this.parseExpression();
          bounds.push({ lower, upper });
          if (this.isPunct(",")) {
            this.advance();
            continue;
          }
          break;
        }
        const closeSpan = this.isPunct("]") ? this.advance().span : this.peek().span;
        for (const item of pendingNames) {
          decls.push({
            kind: "array",
            name: item.name,
            elementType,
            own,
            bounds,
            span: this.mergeSpan(startSpan, closeSpan),
          });
        }
        pendingNames.length = 0;

        if (this.isPunct(",")) {
          this.advance();
          continue;
        }
      }
      break;
    }

    for (const item of pendingNames) {
      this.reportSyntax(`expected '[' array bounds for '${item.name}'`, item.span);
      decls.push({
        kind: "array",
        name: item.name,
        elementType,
        own,
        bounds: [],
        span: this.mergeSpan(startSpan, item.span),
      });
    }

    if (!this.isPunct(";")) {
      this.reportSyntax("expected ';' after array declaration", this.peek().span);
      this.recoverToSeparator();
    }
    return decls;
  }

  private parseProcedureDeclaration(startSpan: Algol60Span, returnType?: Algol60Type): Algol60ProcedureDecl {
    this.advance(); // 'procedure'
    const nameTok = this.peek();
    let procName = "anonymous_procedure";
    if (nameTok.kind === "ident") {
      procName = nameTok.text;
      this.advance();
    } else {
      this.reportSyntax(`expected procedure name, found '${nameTok.text}'`, nameTok.span);
    }

    const params: string[] = [];
    if (this.isPunct("(")) {
      this.advance(); // '('
      while (this.peek().kind !== "eof" && !this.isPunct(")")) {
        const pTok = this.peek();
        if (pTok.kind === "ident") {
          params.push(pTok.text);
          this.advance();
        } else {
          this.reportSyntax(`expected formal parameter name, found '${pTok.text}'`, pTok.span);
          this.advance();
        }
        if (this.isPunct(",")) {
          this.advance();
        } else if (!this.isPunct(")")) {
          break;
        }
      }
      if (this.isPunct(")")) {
        this.advance();
      } else {
        this.reportSyntax(`expected ')' closing parameter list of '${procName}'`, this.peek().span);
      }
    }

    if (this.isPunct(";")) {
      this.advance();
    } else {
      this.reportSyntax(`expected ';' after procedure heading of '${procName}'`, this.peek().span);
    }

    const specs: Algol60ProcedureSpec[] = [];
    const valueParams: string[] = [];
    const paramTypes: Record<string, Algol60Type> = {};

    // Parse optional `value` specification and parameter type specifications
    while (this.peek().kind === "keyword") {
      const specStart = this.peek().span;
      if (this.isKeyword("value")) {
        this.advance();
        const names = this.parseIdentifierList();
        valueParams.push(...names);
        const endSpan = this.isPunct(";") ? this.advance().span : this.peek().span;
        specs.push({
          kind: "value",
          names,
          span: this.mergeSpan(specStart, endSpan),
        });
        continue;
      }

      const specType = normalizeTypeKeyword(this.peek().text);
      if (specType !== null) {
        this.advance();
        let isArray = false;
        let isProcedure = false;
        if (this.isKeyword("array")) {
          isArray = true;
          this.advance();
        } else if (this.isKeyword("procedure")) {
          isProcedure = true;
          this.advance();
        }
        const names = this.parseIdentifierList();
        for (const n of names) {
          paramTypes[n] = specType;
        }
        const endSpan = this.isPunct(";") ? this.advance().span : this.peek().span;
        specs.push({
          kind: "type",
          names,
          specType,
          isArray: isArray || undefined,
          isProcedure: isProcedure || undefined,
          span: this.mergeSpan(specStart, endSpan),
        });
        continue;
      }

      if (
        this.isKeyword("array") ||
        this.isKeyword("procedure") ||
        this.isKeyword("label") ||
        this.isKeyword("string")
      ) {
        const isArr = this.isKeyword("array");
        const isProc = this.isKeyword("procedure");
        this.advance();
        const names = this.parseIdentifierList();
        const endSpan = this.isPunct(";") ? this.advance().span : this.peek().span;
        specs.push({
          kind: "type",
          names,
          isArray: isArr || undefined,
          isProcedure: isProc || undefined,
          span: this.mergeSpan(specStart, endSpan),
        });
        continue;
      }

      break;
    }

    this.procDepth++;
    const bodyStmt = this.parseStatement();
    this.procDepth--;

    const declarations = bodyStmt.kind === "block" ? bodyStmt.declarations : [];
    const body = bodyStmt.kind === "block" ? bodyStmt.statements : [bodyStmt];

    const proc: Algol60ProcedureDecl = {
      kind: "procedure",
      name: procName,
      returnType,
      params,
      valueParams,
      paramTypes,
      specs,
      declarations,
      body,
      span: this.mergeSpan(startSpan, bodyStmt.span),
    };
    this.allProcedures.push(proc);
    return proc;
  }

  private parseIdentifierList(): string[] {
    const names: string[] = [];
    while (this.peek().kind !== "eof") {
      const tok = this.peek();
      if (tok.kind !== "ident") {
        this.reportSyntax(`expected identifier in list, found '${tok.text}'`, tok.span);
        this.recoverToSeparator();
        break;
      }
      names.push(tok.text);
      this.advance();
      if (this.isPunct(",")) {
        this.advance();
        continue;
      }
      break;
    }
    return names;
  }

  private parseStatement(): Algol60Statement {
    const tok = this.peek();

    if (this.isKeyword("begin")) {
      return this.parseBlock();
    }

    if (this.isKeyword("for")) {
      return this.parseForStatement();
    }

    if (this.isKeyword("if")) {
      return this.parseIfStatement();
    }

    if (this.isKeyword("goto") || (this.isKeyword("go") && this.isKeyword("to", 1))) {
      const startSpan = this.advance().span;
      if (tok.text === "go") {
        this.advance(); // 'to'
      }
      const target = this.peek();
      let label = "";
      let endSpan = startSpan;
      if (target.kind === "ident" || target.kind === "number") {
        label = target.text;
        endSpan = this.advance().span;
      } else {
        this.reportSyntax(`expected label after goto, found '${target.text}'`, target.span);
      }
      return {
        kind: "goto",
        label,
        span: this.mergeSpan(startSpan, endSpan),
      };
    }

    if (this.isPunct(";") || this.isKeyword("end") || this.isKeyword("else")) {
      return { kind: "empty", span: tok.span };
    }

    if (tok.kind === "ident") {
      // Label statement: `L: stmt`
      if (this.isPunct(":", 1)) {
        const labelTok = this.advance();
        this.advance(); // ':'
        const inner =
          this.isPunct(";") || this.isKeyword("end") || this.isKeyword("else") ? undefined : this.parseStatement();
        return {
          kind: "label",
          label: labelTok.text,
          statement: inner,
          span: this.mergeSpan(labelTok.span, inner?.span ?? labelTok.span),
        };
      }

      return this.parseAssignOrCallStatement();
    }

    this.reportSyntax(`unexpected token '${tok.text}' at start of statement`, tok.span);
    this.advance();
    return { kind: "empty", span: tok.span };
  }

  private parseForStatement(): Algol60ForStmt {
    const forTok = this.advance(); // 'for'
    const varTok = this.peek();
    let variable = "i";
    if (varTok.kind === "ident") {
      variable = varTok.text;
      this.advance();
    } else {
      this.reportSyntax(`expected loop variable after 'for', found '${varTok.text}'`, varTok.span);
    }

    if (this.peek().kind === "assign") {
      this.advance();
    } else {
      this.reportSyntax(`expected ':=' in 'for' statement`, this.peek().span);
    }

    const startExpr = this.parseExpression();
    let stepExpr: Algol60Expr | undefined;
    let untilExpr: Algol60Expr | undefined;
    let whileExpr: Algol60Expr | undefined;

    if (this.isKeyword("step")) {
      this.advance();
      stepExpr = this.parseExpression();
      if (this.isKeyword("until")) {
        this.advance();
        untilExpr = this.parseExpression();
      } else {
        this.reportSyntax("expected 'until' after 'step' expression in 'for' loop", this.peek().span);
      }
    } else if (this.isKeyword("until")) {
      this.advance();
      untilExpr = this.parseExpression();
    } else if (this.isKeyword("while")) {
      this.advance();
      whileExpr = this.parseExpression();
    }

    // Consume additional comma-separated for-list elements if present
    while (this.isPunct(",")) {
      this.advance();
      this.parseExpression();
      if (this.isKeyword("step")) {
        this.advance();
        this.parseExpression();
        if (this.isKeyword("until")) {
          this.advance();
          this.parseExpression();
        }
      } else if (this.isKeyword("until") || this.isKeyword("while")) {
        this.advance();
        this.parseExpression();
      }
    }

    if (this.isKeyword("do")) {
      this.advance();
    } else {
      this.reportSyntax("expected 'do' in 'for' statement", this.peek().span);
    }

    this.loopDepth++;
    const body = this.parseStatement();
    this.loopDepth--;

    return {
      kind: "for",
      variable,
      startExpr,
      stepExpr,
      untilExpr,
      whileExpr,
      body,
      span: this.mergeSpan(forTok.span, body.span),
    };
  }

  private parseIfStatement(): Algol60IfStmt {
    const ifTok = this.advance(); // 'if'
    const condition = this.parseExpression();

    if (this.isKeyword("then")) {
      this.advance();
    } else {
      this.reportSyntax("expected 'then' after 'if' condition", this.peek().span);
    }

    const thenBranch = this.parseStatement();
    let elseBranch: Algol60Statement | undefined;
    if (this.isKeyword("else")) {
      this.advance();
      elseBranch = this.parseStatement();
    }

    return {
      kind: "if",
      condition,
      thenBranch,
      elseBranch,
      span: this.mergeSpan(ifTok.span, elseBranch?.span ?? thenBranch.span),
    };
  }

  private parseAssignOrCallStatement(): Algol60Statement {
    const identTok = this.advance();
    let indices: Algol60Expr[] | undefined;

    if (this.isPunct("[")) {
      this.advance();
      indices = [];
      while (this.peek().kind !== "eof" && !this.isPunct("]")) {
        indices.push(this.parseExpression());
        if (this.isPunct(",")) {
          this.advance();
          continue;
        }
        break;
      }
      if (this.isPunct("]")) {
        this.advance();
      } else {
        this.reportSyntax(`expected ']' after subscript of '${identTok.text}'`, this.peek().span);
      }
    }

    if (this.peek().kind === "assign") {
      this.advance(); // ':='
      const exprStartOffset = this.peek().span.startOffset;
      const expr = this.parseExpression();
      const exprEndOffset = expr.span?.endOffset ?? this.peek().span.startOffset;
      const rawExpr = this.source.slice(exprStartOffset, Math.max(exprStartOffset, exprEndOffset)).trim();
      const assignSpan = this.mergeSpan(identTok.span, expr.span ?? identTok.span);
      const stmt: Algol60AssignmentStmt = {
        kind: "assign",
        target: identTok.text,
        indices,
        expr,
        rawExpr,
        inLoop: this.loopDepth > 0,
        inProcedure: this.procDepth > 0,
        span: assignSpan,
      };
      this.allAssignments.push(stmt);
      return stmt;
    }

    if (indices !== undefined) {
      this.reportSyntax(`expected ':=' after array element '${identTok.text}[...]'`, this.peek().span);
      return { kind: "call", callee: identTok.text, args: indices, span: identTok.span };
    }

    if (this.isPunct("(")) {
      this.advance(); // '('
      const args: Algol60Expr[] = [];
      while (this.peek().kind !== "eof" && !this.isPunct(")")) {
        args.push(this.parseExpression());
        if (this.isPunct(",")) {
          this.advance();
          continue;
        }
        break;
      }
      const endSpan = this.isPunct(")") ? this.advance().span : this.peek().span;
      return {
        kind: "call",
        callee: identTok.text,
        args,
        span: this.mergeSpan(identTok.span, endSpan),
      };
    }

    // Parameterless procedure call statement
    return {
      kind: "call",
      callee: identTok.text,
      args: [],
      span: identTok.span,
    };
  }

  private parseExpression(): Algol60Expr {
    if (this.isKeyword("if")) {
      const ifTok = this.advance();
      const condition = this.parseExpression();
      if (this.isKeyword("then")) {
        this.advance();
      } else {
        this.reportSyntax("expected 'then' in conditional expression", this.peek().span);
      }
      const thenExpr = this.parseExpression();
      if (this.isKeyword("else")) {
        this.advance();
      } else {
        this.reportSyntax("expected 'else' in conditional expression", this.peek().span);
      }
      const elseExpr = this.parseExpression();
      return {
        kind: "conditional",
        condition,
        thenExpr,
        elseExpr,
        span: this.mergeSpan(ifTok.span, elseExpr.span ?? thenExpr.span ?? ifTok.span),
      };
    }

    return this.parseOrExpr();
  }

  private parseOrExpr(): Algol60Expr {
    let left = this.parseAndExpr();
    while (this.isOp("or")) {
      this.advance();
      const right = this.parseAndExpr();
      left = {
        kind: "binary",
        op: "or",
        left,
        right,
        span: left.span && right.span ? this.mergeSpan(left.span, right.span) : left.span,
      };
    }
    return left;
  }

  private parseAndExpr(): Algol60Expr {
    let left = this.parseRelExpr();
    while (this.isOp("and")) {
      this.advance();
      const right = this.parseRelExpr();
      left = {
        kind: "binary",
        op: "and",
        left,
        right,
        span: left.span && right.span ? this.mergeSpan(left.span, right.span) : left.span,
      };
    }
    return left;
  }

  private parseRelExpr(): Algol60Expr {
    const left = this.parseAddExpr();
    const t = this.peek();
    if (
      t.kind === "op" &&
      (t.text === "<" ||
        t.text === "<=" ||
        t.text === "=" ||
        t.text === ">=" ||
        t.text === ">" ||
        t.text === "<>" ||
        t.text === "!=")
    ) {
      const op = t.text as Algol60BinaryOp;
      this.advance();
      const right = this.parseAddExpr();
      return {
        kind: "binary",
        op,
        left,
        right,
        span: left.span && right.span ? this.mergeSpan(left.span, right.span) : left.span,
      };
    }
    return left;
  }

  private parseAddExpr(): Algol60Expr {
    let left = this.parseMulExpr();
    while (this.isOp("+") || this.isOp("-")) {
      const op = this.advance().text as "+" | "-";
      const right = this.parseMulExpr();
      left = {
        kind: "binary",
        op,
        left,
        right,
        span: left.span && right.span ? this.mergeSpan(left.span, right.span) : left.span,
      };
    }
    return left;
  }

  private parseMulExpr(): Algol60Expr {
    let left = this.parsePowExpr();
    while (this.isOp("*") || this.isOp("/") || this.isOp("//") || this.isOp("div")) {
      const op = this.advance().text as Algol60BinaryOp;
      const right = this.parsePowExpr();
      left = {
        kind: "binary",
        op,
        left,
        right,
        span: left.span && right.span ? this.mergeSpan(left.span, right.span) : left.span,
      };
    }
    return left;
  }

  private parsePowExpr(): Algol60Expr {
    const base = this.parseUnaryExpr();
    if (this.isOp("^") || this.isOp("**")) {
      const op = this.advance().text as "^" | "**";
      const exponent = this.parsePowExpr();
      return {
        kind: "binary",
        op,
        left: base,
        right: exponent,
        span: base.span && exponent.span ? this.mergeSpan(base.span, exponent.span) : base.span,
      };
    }
    return base;
  }

  private parseUnaryExpr(): Algol60Expr {
    if (this.isOp("+") || this.isOp("-") || this.isOp("not")) {
      const opTok = this.advance();
      const operand = this.parseUnaryExpr();
      return {
        kind: "unary",
        op: opTok.text as "+" | "-" | "not",
        operand,
        span: operand.span ? this.mergeSpan(opTok.span, operand.span) : opTok.span,
      };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): Algol60Expr {
    const tok = this.peek();

    if (tok.kind === "number") {
      this.advance();
      return {
        kind: "number",
        value: Number(tok.text),
        isInteger: Boolean(tok.isInteger),
        raw: tok.text,
        span: tok.span,
      };
    }

    if (tok.kind === "keyword" && (tok.text === "true" || tok.text === "false")) {
      this.advance();
      return {
        kind: "boolean",
        value: tok.text === "true",
        span: tok.span,
      };
    }

    if (tok.kind === "string") {
      this.advance();
      return {
        kind: "string",
        value: tok.text,
        span: tok.span,
      };
    }

    if (this.isPunct("(")) {
      const openTok = this.advance();
      const inner = this.parseExpression();
      const closeSpan = this.isPunct(")") ? this.advance().span : this.peek().span;
      if (!inner.span) {
        return { ...inner, span: this.mergeSpan(openTok.span, closeSpan) };
      }
      return inner;
    }

    if (tok.kind === "ident") {
      this.advance();
      if (this.isPunct("(")) {
        this.advance(); // '('
        const args: Algol60Expr[] = [];
        while (this.peek().kind !== "eof" && !this.isPunct(")")) {
          args.push(this.parseExpression());
          if (this.isPunct(",")) {
            this.advance();
            continue;
          }
          break;
        }
        const closeSpan = this.isPunct(")") ? this.advance().span : this.peek().span;
        return {
          kind: "call",
          callee: tok.text,
          args,
          span: this.mergeSpan(tok.span, closeSpan),
        };
      }

      if (this.isPunct("[")) {
        this.advance(); // '['
        const indices: Algol60Expr[] = [];
        while (this.peek().kind !== "eof" && !this.isPunct("]")) {
          indices.push(this.parseExpression());
          if (this.isPunct(",")) {
            this.advance();
            continue;
          }
          break;
        }
        const closeSpan = this.isPunct("]") ? this.advance().span : this.peek().span;
        return {
          kind: "subscript",
          target: tok.text,
          indices,
          span: this.mergeSpan(tok.span, closeSpan),
        };
      }

      return {
        kind: "ident",
        name: tok.text,
        span: tok.span,
      };
    }

    this.reportSyntax(`expected expression, found '${tok.text || "<eof>"}'`, tok.span);
    if (tok.kind !== "eof" && !this.isPunct(";") && !this.isKeyword("end")) {
      this.advance();
    }
    return {
      kind: "number",
      value: 0,
      isInteger: true,
      raw: "0",
      span: tok.span,
    };
  }
}

/**
 * Parses ALGOL 60 source code into an `Algol60Program` IR with diagnostics.
 */
export function parseAlgol60(text: string, uri: string = "sample.alg"): Algol60Program {
  const { tokens, comments, errors } = tokenizeAlgol60(text);
  const parser = new Algol60Parser(text, tokens, errors);
  const parsed = parser.parseProgram();
  const lines = text.split(/\r?\n/);
  const endLine = Math.max(1, lines.length);
  const endCol = (lines[endLine - 1] ?? "").length + 1;

  return {
    name: deriveProgramName(uri, parsed.procedures),
    uri,
    hasProgramBlock: parsed.hasProgramBlock,
    declarations: parsed.declarations,
    statements: parsed.statements,
    assignments: parsed.assignments,
    procedures: parsed.procedures,
    comments,
    parseDiagnostics: errors,
    span: {
      startOffset: 0,
      endOffset: text.length,
      line: 1,
      col: 1,
      endLine,
      endCol,
    },
  };
}

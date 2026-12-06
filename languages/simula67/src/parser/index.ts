// SPDX-License-Identifier: AGPL-3.0-or-later

import { Simula67ErrorCode } from "../errors.js";
import type {
  Simula67ClassDecl,
  Simula67Expr,
  Simula67ParseDiagnostic,
  Simula67ProcedureDecl,
  Simula67Program,
  Simula67Span,
  Simula67Statement,
  Simula67VarDecl,
  Simula67VarType,
} from "../types.js";

type TokenKind = "ident" | "number" | "string" | "op" | "punct" | "eof";

interface Token {
  kind: TokenKind;
  value: string;
  upper: string;
  span: Simula67Span;
}

const STATEMENT_START_KEYWORDS = new Set([
  "BEGIN",
  "END",
  "CLASS",
  "PROCESS",
  "PROCEDURE",
  "REAL",
  "INTEGER",
  "BOOLEAN",
  "TEXT",
  "CHARACTER",
  "REF",
  "HOLD",
  "ACTIVATE",
  "REACTIVATE",
  "PASSIVATE",
  "INSPECT",
  "IF",
  "WHILE",
  "FOR",
  "OTHERWISE",
]);

function makeSpan(
  startOffset: number,
  endOffset: number,
  line: number,
  col: number,
  endLine?: number,
  endCol?: number,
): Simula67Span {
  const span: Simula67Span = { startOffset, endOffset, line, col };
  if (endLine !== undefined) span.endLine = endLine;
  if (endCol !== undefined) span.endCol = endCol;
  return span;
}

function mergeSpans(start: Simula67Span, end: Simula67Span): Simula67Span {
  return makeSpan(
    start.startOffset,
    end.endOffset,
    start.line,
    start.col,
    end.endLine ?? end.line,
    end.endCol ?? end.col,
  );
}

interface TokenizeResult {
  tokens: Token[];
  comments: Array<{ text: string; span: Simula67Span }>;
  diagnostics: Simula67ParseDiagnostic[];
}

function tokenizeSimula67(text: string): TokenizeResult {
  const tokens: Token[] = [];
  const comments: Array<{ text: string; span: Simula67Span }> = [];
  const diagnostics: Simula67ParseDiagnostic[] = [];

  let pos = 0;
  let line = 1;
  let col = 1;
  const len = text.length;

  const advance = (count: number = 1): void => {
    for (let i = 0; i < count && pos < len; i++) {
      if (text.charAt(pos) === "\n") {
        line++;
        col = 1;
      } else {
        col++;
      }
      pos++;
    }
  };

  while (pos < len) {
    const ch = text.charAt(pos);

    if (/\s/.test(ch)) {
      advance(1);
      continue;
    }

    // Short comment: `!- ...` (until newline or `;`) or `! ... ;`
    if (ch === "!") {
      const startOffset = pos;
      const startLine = line;
      const startCol = col;
      const isLineComment = text.charAt(pos + 1) === "-";
      advance(isLineComment ? 2 : 1);
      while (pos < len) {
        const cur = text.charAt(pos);
        if (cur === ";") {
          advance(1);
          break;
        }
        if (isLineComment && (cur === "\n" || cur === "\r")) {
          break;
        }
        advance(1);
      }
      const commentText = text.slice(startOffset, pos);
      comments.push({
        text: commentText,
        span: makeSpan(startOffset, pos, startLine, startCol, line, col),
      });
      continue;
    }

    // String or character literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const startOffset = pos;
      const startLine = line;
      const startCol = col;
      advance(1);
      let closed = false;
      while (pos < len) {
        const cur = text.charAt(pos);
        if (cur === quote) {
          advance(1);
          closed = true;
          break;
        }
        advance(1);
      }
      const raw = text.slice(startOffset, pos);
      const span = makeSpan(startOffset, pos, startLine, startCol, line, col);
      if (!closed) {
        diagnostics.push({
          code: Simula67ErrorCode.SYNTAX_ERROR.id,
          severity: "error",
          message: Simula67ErrorCode.SYNTAX_ERROR.message("Unterminated string literal"),
          span,
        });
      }
      tokens.push({ kind: "string", value: raw, upper: raw, span });
      continue;
    }

    // Numeric literal (digits, optional decimal, optional e/E/& exponent)
    if (/[0-9]/.test(ch) || (ch === "." && pos + 1 < len && /[0-9]/.test(text.charAt(pos + 1)))) {
      const startOffset = pos;
      const startLine = line;
      const startCol = col;
      while (pos < len && /[0-9]/.test(text.charAt(pos))) advance(1);
      if (pos < len && text.charAt(pos) === "." && pos + 1 < len && /[0-9]/.test(text.charAt(pos + 1))) {
        advance(1);
        while (pos < len && /[0-9]/.test(text.charAt(pos))) advance(1);
      }
      if (pos < len && /[eE&]/.test(text.charAt(pos))) {
        const nextCh = text.charAt(pos + 1);
        if (/[0-9]/.test(nextCh) || ((nextCh === "+" || nextCh === "-") && /[0-9]/.test(text.charAt(pos + 2)))) {
          advance(1);
          if (text.charAt(pos) === "+" || text.charAt(pos) === "-") advance(1);
          while (pos < len && /[0-9]/.test(text.charAt(pos))) advance(1);
        }
      }
      const raw = text.slice(startOffset, pos);
      tokens.push({
        kind: "number",
        value: raw,
        upper: raw.toUpperCase(),
        span: makeSpan(startOffset, pos, startLine, startCol, line, col),
      });
      continue;
    }

    // Identifier or keyword (including COMMENT ... ;)
    if (/[A-Za-z_]/.test(ch)) {
      const startOffset = pos;
      const startLine = line;
      const startCol = col;
      while (pos < len && /[A-Za-z0-9_]/.test(text.charAt(pos))) advance(1);
      const raw = text.slice(startOffset, pos);
      const upper = raw.toUpperCase();
      if (upper === "COMMENT") {
        while (pos < len && text.charAt(pos) !== ";") {
          advance(1);
        }
        if (pos < len && text.charAt(pos) === ";") {
          advance(1);
        }
        comments.push({
          text: text.slice(startOffset, pos),
          span: makeSpan(startOffset, pos, startLine, startCol, line, col),
        });
        continue;
      }
      tokens.push({
        kind: "ident",
        value: raw,
        upper,
        span: makeSpan(startOffset, pos, startLine, startCol, line, col),
      });
      continue;
    }

    // Multi-character operators
    const two = text.slice(pos, pos + 2);
    const three = text.slice(pos, pos + 3);
    if (three === "=/=") {
      const startOffset = pos;
      const startLine = line;
      const startCol = col;
      advance(3);
      tokens.push({
        kind: "op",
        value: three,
        upper: three,
        span: makeSpan(startOffset, pos, startLine, startCol, line, col),
      });
      continue;
    }
    if (two === ":=" || two === ":-" || two === "//" || two === "**" || two === "<>" || two === "<=" || two === ">=") {
      const startOffset = pos;
      const startLine = line;
      const startCol = col;
      advance(2);
      tokens.push({
        kind: "op",
        value: two,
        upper: two,
        span: makeSpan(startOffset, pos, startLine, startCol, line, col),
      });
      continue;
    }

    if ("+-*/=<>".includes(ch)) {
      const startOffset = pos;
      const startLine = line;
      const startCol = col;
      advance(1);
      tokens.push({
        kind: "op",
        value: ch,
        upper: ch,
        span: makeSpan(startOffset, pos, startLine, startCol, line, col),
      });
      continue;
    }

    if ("(),;.:".includes(ch)) {
      const startOffset = pos;
      const startLine = line;
      const startCol = col;
      advance(1);
      tokens.push({
        kind: "punct",
        value: ch,
        upper: ch,
        span: makeSpan(startOffset, pos, startLine, startCol, line, col),
      });
      continue;
    }

    // Unknown character
    const startOffset = pos;
    const startLine = line;
    const startCol = col;
    advance(1);
    diagnostics.push({
      code: Simula67ErrorCode.SYNTAX_ERROR.id,
      severity: "error",
      message: Simula67ErrorCode.SYNTAX_ERROR.message(`Unexpected character '${ch}'`),
      span: makeSpan(startOffset, pos, startLine, startCol, line, col),
    });
  }

  const eofSpan = makeSpan(len, len, line, col, line, col);
  tokens.push({ kind: "eof", value: "", upper: "", span: eofSpan });
  return { tokens, comments, diagnostics };
}

function isTypeKeyword(upper: string): boolean {
  return (
    upper === "REAL" ||
    upper === "INTEGER" ||
    upper === "BOOLEAN" ||
    upper === "TEXT" ||
    upper === "CHARACTER" ||
    upper === "REF"
  );
}

function deriveProgramName(uri: string): string {
  const base = uri.split(/[\\/]/).pop() ?? "simula67_model";
  const dotIdx = base.lastIndexOf(".");
  const stem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
  return stem || "simula67_model";
}

class Simula67Parser {
  private readonly tokens: Token[];
  private readonly text: string;
  private readonly diagnostics: Simula67ParseDiagnostic[];
  private pos = 0;
  public readonly holdStatements: Array<Extract<Simula67Statement, { kind: "hold" }>> = [];

  constructor(text: string, tokens: Token[], diagnostics: Simula67ParseDiagnostic[]) {
    this.text = text;
    this.tokens = tokens;
    this.diagnostics = diagnostics;
  }

  private peek(offset: number = 0): Token {
    const idx = this.pos + offset;
    if (idx >= 0 && idx < this.tokens.length) {
      return this.tokens[idx]!;
    }
    return this.tokens[this.tokens.length - 1]!;
  }

  private advance(): Token {
    const cur = this.peek(0);
    if (cur.kind !== "eof") {
      this.pos++;
    }
    return cur;
  }

  private matchValue(upper: string): boolean {
    if (this.peek(0).upper === upper) {
      this.advance();
      return true;
    }
    return false;
  }

  private addError(code: string, message: string, span: Simula67Span): void {
    this.diagnostics.push({ code, message, severity: "error", span });
  }

  private consumeSemicolons(): void {
    while (this.peek(0).value === ";") {
      this.advance();
    }
  }

  private synchronizeToStatementEnd(): void {
    while (this.peek(0).kind !== "eof") {
      const tok = this.peek(0);
      if (tok.value === ";") {
        this.advance();
        return;
      }
      if (tok.upper === "END") {
        return;
      }
      this.advance();
    }
  }

  public parseProgram(uri: string, comments: Array<{ text: string; span: Simula67Span }>): Simula67Program {
    const classes: Simula67ClassDecl[] = [];
    const procedures: Simula67ProcedureDecl[] = [];
    const declarations: Simula67VarDecl[] = [];
    const statements: Simula67Statement[] = [];
    let isSimulationBlock = false;

    this.consumeSemicolons();

    if (this.matchValue("SIMULATION")) {
      isSimulationBlock = true;
    }

    if (this.peek(0).upper === "BEGIN") {
      this.parseBlockContents("MAIN", classes, procedures, declarations, statements, true);
    } else {
      while (this.peek(0).kind !== "eof") {
        this.consumeSemicolons();
        if (this.peek(0).kind === "eof") break;
        if (this.peek(0).upper === "END") {
          const endTok = this.advance();
          this.addError(
            Simula67ErrorCode.UNBALANCED_BLOCK.id,
            Simula67ErrorCode.UNBALANCED_BLOCK.message("Unexpected END without matching BEGIN"),
            endTok.span,
          );
          this.consumeSemicolons();
          continue;
        }
        this.parseItem("MAIN", classes, procedures, declarations, statements);
      }
    }

    this.consumeSemicolons();
    if (this.peek(0).kind !== "eof") {
      const extra = this.peek(0);
      this.addError(
        Simula67ErrorCode.SYNTAX_ERROR.id,
        Simula67ErrorCode.SYNTAX_ERROR.message(`Unexpected trailing token '${extra.value}'`),
        extra.span,
      );
    }

    return {
      name: deriveProgramName(uri),
      uri,
      isSimulationBlock,
      classes,
      procedures,
      declarations,
      statements,
      holdStatements: this.holdStatements,
      comments,
      parseDiagnostics: this.diagnostics,
    };
  }

  private parseBlockContents(
    scope: string,
    classes: Simula67ClassDecl[],
    procedures: Simula67ProcedureDecl[],
    declarations: Simula67VarDecl[],
    statements: Simula67Statement[],
    isOuterBlock: boolean,
  ): Simula67Span {
    const beginTok = this.advance(); // BEGIN
    while (this.peek(0).kind !== "eof" && this.peek(0).upper !== "END") {
      this.consumeSemicolons();
      if (this.peek(0).kind === "eof" || this.peek(0).upper === "END") break;
      this.parseItem(scope, classes, procedures, declarations, statements);
    }

    if (this.peek(0).upper === "END") {
      const endTok = this.advance();
      this.consumeSemicolons();
      return mergeSpans(beginTok.span, endTok.span);
    }

    this.addError(
      Simula67ErrorCode.UNBALANCED_BLOCK.id,
      Simula67ErrorCode.UNBALANCED_BLOCK.message(
        isOuterBlock ? "Missing closing END for main BEGIN block" : `Missing closing END in scope '${scope}'`,
      ),
      beginTok.span,
    );
    return beginTok.span;
  }

  private parseItem(
    scope: string,
    classes: Simula67ClassDecl[],
    procedures: Simula67ProcedureDecl[],
    declarations: Simula67VarDecl[],
    statements: Simula67Statement[],
  ): void {
    const tok = this.peek(0);

    // Prefixed or plain CLASS: `PROCESS CLASS Name`, `Base CLASS Name`, or `CLASS Name`
    if (tok.upper === "CLASS" || (tok.kind === "ident" && this.peek(1).upper === "CLASS")) {
      classes.push(this.parseClassDecl());
      return;
    }

    // Typed or untyped PROCEDURE
    if (tok.upper === "PROCEDURE" || this.isTypedProcedureStart()) {
      procedures.push(this.parseProcedureDecl(scope));
      return;
    }

    // Variable declaration
    if (isTypeKeyword(tok.upper)) {
      const decls = this.parseVarDecl(scope);
      for (const d of decls) {
        declarations.push(d);
      }
      return;
    }

    const stmt = this.parseStatement(scope);
    if (stmt) {
      statements.push(stmt);
    }
  }

  private isTypedProcedureStart(): boolean {
    if (!isTypeKeyword(this.peek(0).upper)) return false;
    if (this.peek(0).upper === "REF") {
      // REF ( Ident ) PROCEDURE
      return (
        this.peek(1).value === "(" &&
        this.peek(2).kind === "ident" &&
        this.peek(3).value === ")" &&
        this.peek(4).upper === "PROCEDURE"
      );
    }
    return this.peek(1).upper === "PROCEDURE";
  }

  private parseTypeSpec(): { varType: Simula67VarType; refTarget?: string | undefined; span: Simula67Span } {
    const typeTok = this.advance();
    const upper = typeTok.upper;
    if (upper === "REF") {
      let refTarget: string | undefined;
      let endSpan = typeTok.span;
      if (this.matchValue("(")) {
        if (this.peek(0).kind === "ident") {
          const clsTok = this.advance();
          refTarget = clsTok.value;
          endSpan = clsTok.span;
        } else {
          this.addError(
            Simula67ErrorCode.SYNTAX_ERROR.id,
            Simula67ErrorCode.SYNTAX_ERROR.message("Expected class name inside REF(...)"),
            this.peek(0).span,
          );
        }
        if (this.peek(0).value === ")") {
          endSpan = this.advance().span;
        }
      }
      const res: { varType: Simula67VarType; refTarget?: string | undefined; span: Simula67Span } = {
        varType: "REF",
        span: mergeSpans(typeTok.span, endSpan),
      };
      if (refTarget !== undefined) res.refTarget = refTarget;
      return res;
    }

    const varType: Simula67VarType =
      upper === "INTEGER" || upper === "BOOLEAN" || upper === "TEXT" || upper === "CHARACTER" ? upper : "REAL";
    return { varType, span: typeTok.span };
  }

  private parseVarDecl(scope: string): Simula67VarDecl[] {
    const spec = this.parseTypeSpec();
    const decls: Simula67VarDecl[] = [];

    while (this.peek(0).kind === "ident") {
      const nameTok = this.advance();
      const decl: Simula67VarDecl = {
        name: nameTok.value,
        varType: spec.varType,
        scope,
        span: mergeSpans(spec.span, nameTok.span),
      };
      if (spec.refTarget !== undefined) {
        decl.refTarget = spec.refTarget;
      }
      decls.push(decl);
      if (!this.matchValue(",")) {
        break;
      }
    }

    if (decls.length === 0) {
      this.addError(
        Simula67ErrorCode.SYNTAX_ERROR.id,
        Simula67ErrorCode.SYNTAX_ERROR.message(`Expected identifier in ${spec.varType} declaration`),
        spec.span,
      );
      this.synchronizeToStatementEnd();
    } else if (this.peek(0).value === ";") {
      this.advance();
    }

    return decls;
  }

  private parseParamNameList(): string[] {
    const names: string[] = [];
    if (!this.matchValue("(")) return names;
    while (this.peek(0).kind === "ident") {
      names.push(this.advance().value);
      if (!this.matchValue(",")) break;
    }
    if (this.peek(0).value === ")") {
      this.advance();
    } else {
      this.addError(
        Simula67ErrorCode.SYNTAX_ERROR.id,
        Simula67ErrorCode.SYNTAX_ERROR.message("Expected ')' after formal parameter list"),
        this.peek(0).span,
      );
    }
    return names;
  }

  private parseClassDecl(): Simula67ClassDecl {
    let superClass: string | undefined;
    let isProcess = false;
    const firstTok = this.peek(0);

    if (firstTok.upper !== "CLASS") {
      const prefixTok = this.advance();
      superClass = prefixTok.value;
      isProcess = prefixTok.upper === "PROCESS";
    }

    const classTok = this.advance(); // CLASS
    let name = "<anonymous>";
    let headerEndSpan = classTok.span;
    if (this.peek(0).kind === "ident") {
      const nameTok = this.advance();
      name = nameTok.value;
      headerEndSpan = nameTok.span;
    } else {
      this.addError(
        Simula67ErrorCode.SYNTAX_ERROR.id,
        Simula67ErrorCode.SYNTAX_ERROR.message("Expected class identifier after CLASS"),
        classTok.span,
      );
    }

    const paramNames = this.parseParamNameList();
    if (this.peek(0).value === ";") {
      headerEndSpan = this.advance().span;
    }

    const params: Simula67VarDecl[] = paramNames.map((pName) => ({
      name: pName,
      varType: "REAL",
      scope: name,
      span: headerEndSpan,
    }));

    const declarations: Simula67VarDecl[] = [];
    const procedures: Simula67ProcedureDecl[] = [];
    const statements: Simula67Statement[] = [];
    const nestedClasses: Simula67ClassDecl[] = [];

    // Optional SIMULA 67 formal parameter type specifications before BEGIN
    while (isTypeKeyword(this.peek(0).upper) && this.peek(0).upper !== "BEGIN") {
      const specDecls = this.parseVarDecl(name);
      for (const sd of specDecls) {
        const paramMatch = params.find((p) => p.name.toLowerCase() === sd.name.toLowerCase());
        if (paramMatch) {
          paramMatch.varType = sd.varType;
          if (sd.refTarget !== undefined) paramMatch.refTarget = sd.refTarget;
          paramMatch.span = sd.span;
        } else {
          declarations.push(sd);
        }
      }
      this.consumeSemicolons();
    }

    let bodyEndSpan = headerEndSpan;
    if (this.peek(0).upper === "BEGIN") {
      bodyEndSpan = this.parseBlockContents(name, nestedClasses, procedures, declarations, statements, false);
    } else if (this.peek(0).kind !== "eof" && this.peek(0).upper !== "END") {
      // Allow single-statement class body if not empty
      const nextUpper = this.peek(0).upper;
      if (nextUpper === "HOLD" || nextUpper === "ACTIVATE" || nextUpper === "PASSIVATE" || nextUpper === "INSPECT") {
        const single = this.parseStatement(name);
        if (single) {
          statements.push(single);
          bodyEndSpan = single.span;
        }
      }
    }

    const decl: Simula67ClassDecl = {
      name,
      isProcess,
      params,
      declarations,
      procedures,
      statements,
      span: mergeSpans(firstTok.span, bodyEndSpan),
    };
    if (superClass !== undefined) decl.superClass = superClass;
    return decl;
  }

  private parseProcedureDecl(parentScope: string): Simula67ProcedureDecl {
    const startTok = this.peek(0);
    let returnType: Simula67VarType | undefined;
    if (isTypeKeyword(this.peek(0).upper)) {
      returnType = this.parseTypeSpec().varType;
    }

    const procTok = this.advance(); // PROCEDURE
    let name = "<procedure>";
    let headerEndSpan = procTok.span;
    if (this.peek(0).kind === "ident") {
      const nameTok = this.advance();
      name = nameTok.value;
      headerEndSpan = nameTok.span;
    } else {
      this.addError(
        Simula67ErrorCode.SYNTAX_ERROR.id,
        Simula67ErrorCode.SYNTAX_ERROR.message("Expected procedure identifier after PROCEDURE"),
        procTok.span,
      );
    }

    const paramNames = this.parseParamNameList();
    if (this.peek(0).value === ";") {
      headerEndSpan = this.advance().span;
    }

    const params: Simula67VarDecl[] = paramNames.map((pName) => ({
      name: pName,
      varType: "REAL",
      scope: name,
      span: headerEndSpan,
    }));

    const declarations: Simula67VarDecl[] = [];
    const statements: Simula67Statement[] = [];
    const nestedClasses: Simula67ClassDecl[] = [];
    const nestedProcs: Simula67ProcedureDecl[] = [];

    while (isTypeKeyword(this.peek(0).upper)) {
      const specDecls = this.parseVarDecl(name);
      for (const sd of specDecls) {
        const paramMatch = params.find((p) => p.name.toLowerCase() === sd.name.toLowerCase());
        if (paramMatch) {
          paramMatch.varType = sd.varType;
          if (sd.refTarget !== undefined) paramMatch.refTarget = sd.refTarget;
          paramMatch.span = sd.span;
        } else {
          declarations.push(sd);
        }
      }
      this.consumeSemicolons();
    }

    let bodyEndSpan = headerEndSpan;
    if (this.peek(0).upper === "BEGIN") {
      bodyEndSpan = this.parseBlockContents(name, nestedClasses, nestedProcs, declarations, statements, false);
    } else {
      const stmt = this.parseStatement(name);
      if (stmt) {
        statements.push(stmt);
        bodyEndSpan = stmt.span;
      }
    }

    const proc: Simula67ProcedureDecl = {
      name,
      params,
      declarations,
      statements,
      scope: parentScope,
      span: mergeSpans(startTok.span, bodyEndSpan),
    };
    if (returnType !== undefined) proc.returnType = returnType;
    return proc;
  }

  private parseStatement(scope: string): Simula67Statement | null {
    const tok = this.peek(0);
    if (tok.kind === "eof" || tok.upper === "END") {
      return null;
    }

    if (tok.upper === "BEGIN") {
      const nestedClasses: Simula67ClassDecl[] = [];
      const nestedProcs: Simula67ProcedureDecl[] = [];
      const nestedDecls: Simula67VarDecl[] = [];
      const nestedStmts: Simula67Statement[] = [];
      const span = this.parseBlockContents(scope, nestedClasses, nestedProcs, nestedDecls, nestedStmts, false);
      return { kind: "block", statements: nestedStmts, scope, span };
    }

    if (tok.upper === "HOLD") {
      return this.parseHoldStmt(scope);
    }
    if (tok.upper === "ACTIVATE" || tok.upper === "REACTIVATE") {
      return this.parseActivateStmt(scope);
    }
    if (tok.upper === "PASSIVATE") {
      this.advance();
      this.consumeSemicolons();
      return { kind: "passivate", scope, span: tok.span };
    }
    if (tok.upper === "INSPECT") {
      return this.parseInspectStmt(scope);
    }
    if (tok.upper === "IF") {
      return this.parseIfStmt(scope);
    }
    if (tok.upper === "WHILE") {
      return this.parseWhileStmt(scope);
    }
    if (tok.upper === "FOR") {
      return this.parseForStmt(scope);
    }

    if (tok.kind === "ident") {
      // Check assignment: `ident ('.' ident)* (':=' | ':-') expr`
      if (this.looksLikeAssignment()) {
        return this.parseAssignmentStmt(scope);
      }
      // Check procedure call: `ident '(' args ')'` or bare procedure statement
      return this.parseCallStmt(scope);
    }

    this.addError(
      Simula67ErrorCode.SYNTAX_ERROR.id,
      Simula67ErrorCode.SYNTAX_ERROR.message(`Unexpected token '${tok.value}' in statement`),
      tok.span,
    );
    this.advance();
    this.synchronizeToStatementEnd();
    return null;
  }

  private looksLikeAssignment(): boolean {
    let offset = 1;
    while (this.peek(offset).value === "." && this.peek(offset + 1).kind === "ident") {
      offset += 2;
    }
    const op = this.peek(offset).value;
    return op === ":=" || op === ":-";
  }

  private parseAssignmentStmt(scope: string): Simula67Statement {
    const firstTok = this.advance();
    let target = firstTok.value;
    let objectRef: string | undefined;

    if (this.peek(0).value === "." && this.peek(1).kind === "ident") {
      this.advance(); // .
      objectRef = firstTok.value;
      target = this.advance().value;
      while (this.peek(0).value === "." && this.peek(1).kind === "ident") {
        this.advance();
        objectRef = `${objectRef}.${target}`;
        target = this.advance().value;
      }
    }

    const opTok = this.advance(); // := or :-
    const isRefAssign = opTok.value === ":-";
    const exprStartOffset = this.peek(0).span.startOffset;
    const expr = this.parseExpr();
    const exprEndOffset = expr.span.endOffset;
    const rawExpr = this.text.slice(exprStartOffset, exprEndOffset).trim();

    if (this.peek(0).value === ";") {
      this.advance();
    }

    const stmt: Extract<Simula67Statement, { kind: "assign" }> = {
      kind: "assign",
      target,
      isRefAssign,
      expr,
      rawExpr,
      scope,
      span: mergeSpans(firstTok.span, expr.span),
    };
    if (objectRef !== undefined) {
      stmt.objectRef = objectRef;
    }
    return stmt;
  }

  private parseHoldStmt(scope: string): Extract<Simula67Statement, { kind: "hold" }> {
    const holdTok = this.advance();
    let endSpan = holdTok.span;
    let durationExpr: Simula67Expr = { kind: "number", value: 0, isInteger: false, span: holdTok.span };
    let rawDuration = "0";

    if (this.matchValue("(")) {
      const startOff = this.peek(0).span.startOffset;
      durationExpr = this.parseExpr();
      rawDuration = this.text.slice(startOff, durationExpr.span.endOffset).trim();
      endSpan = durationExpr.span;
      if (this.peek(0).value === ")") {
        endSpan = this.advance().span;
      } else {
        this.addError(
          Simula67ErrorCode.SYNTAX_ERROR.id,
          Simula67ErrorCode.SYNTAX_ERROR.message("Expected ')' after HOLD duration"),
          this.peek(0).span,
        );
      }
    } else {
      this.addError(
        Simula67ErrorCode.SYNTAX_ERROR.id,
        Simula67ErrorCode.SYNTAX_ERROR.message("Expected '(' after HOLD"),
        this.peek(0).span,
      );
    }

    if (this.peek(0).value === ";") {
      this.advance();
    }

    const stmt: Extract<Simula67Statement, { kind: "hold" }> = {
      kind: "hold",
      durationExpr,
      rawDuration,
      scope,
      span: mergeSpans(holdTok.span, endSpan),
    };
    this.holdStatements.push(stmt);
    return stmt;
  }

  private parseActivateStmt(scope: string): Extract<Simula67Statement, { kind: "activate" }> {
    const startTok = this.advance();
    const isReactivate = startTok.upper === "REACTIVATE";
    const isNew = this.matchValue("NEW");

    let target = "<unknown>";
    let endSpan = startTok.span;
    if (this.peek(0).kind === "ident") {
      const tTok = this.advance();
      target = tTok.value;
      endSpan = tTok.span;
    } else {
      this.addError(
        Simula67ErrorCode.SYNTAX_ERROR.id,
        Simula67ErrorCode.SYNTAX_ERROR.message(`Expected target after ${startTok.upper}`),
        this.peek(0).span,
      );
    }

    if (this.matchValue("(")) {
      while (this.peek(0).kind !== "eof" && this.peek(0).value !== ")" && this.peek(0).value !== ";") {
        this.parseExpr();
        if (!this.matchValue(",")) break;
      }
      if (this.peek(0).value === ")") {
        endSpan = this.advance().span;
      }
    }

    let atTimeExpr: Simula67Expr | undefined;
    let delayExpr: Simula67Expr | undefined;
    if (this.matchValue("AT")) {
      atTimeExpr = this.parseExpr();
      endSpan = atTimeExpr.span;
    } else if (this.matchValue("DELAY")) {
      delayExpr = this.parseExpr();
      endSpan = delayExpr.span;
    }

    if (this.matchValue("PRIOR")) {
      endSpan = this.peek(-1).span;
    }

    if (this.peek(0).value === ";") {
      this.advance();
    }

    const stmt: Extract<Simula67Statement, { kind: "activate" }> = {
      kind: "activate",
      target,
      isNew,
      isReactivate,
      scope,
      span: mergeSpans(startTok.span, endSpan),
    };
    if (atTimeExpr !== undefined) stmt.atTimeExpr = atTimeExpr;
    if (delayExpr !== undefined) stmt.delayExpr = delayExpr;
    return stmt;
  }

  private parseInspectStmt(scope: string): Extract<Simula67Statement, { kind: "inspect" }> {
    const startTok = this.advance(); // INSPECT
    let target = "<unknown>";
    let endSpan = startTok.span;
    if (this.peek(0).kind === "ident") {
      const tTok = this.advance();
      target = tTok.value;
      endSpan = tTok.span;
    }

    const body: Simula67Statement[] = [];
    let otherwise: Simula67Statement[] | undefined;

    while (this.matchValue("WHEN")) {
      if (this.peek(0).kind === "ident") this.advance();
      if (this.matchValue("DO")) {
        const s = this.parseStatement(scope);
        if (s) {
          body.push(s);
          endSpan = s.span;
        }
      }
    }

    if (this.matchValue("DO")) {
      const s = this.parseStatement(scope);
      if (s) {
        body.push(s);
        endSpan = s.span;
      }
    }

    if (this.matchValue("OTHERWISE")) {
      const s = this.parseStatement(scope);
      if (s) {
        otherwise = [s];
        endSpan = s.span;
      }
    }

    const stmt: Extract<Simula67Statement, { kind: "inspect" }> = {
      kind: "inspect",
      target,
      body,
      scope,
      span: mergeSpans(startTok.span, endSpan),
    };
    if (otherwise !== undefined) stmt.otherwise = otherwise;
    return stmt;
  }

  private parseIfStmt(scope: string): Extract<Simula67Statement, { kind: "if" }> {
    const startTok = this.advance(); // IF
    const condition = this.parseExpr();
    let endSpan = condition.span;
    const thenBranch: Simula67Statement[] = [];
    const elseBranch: Simula67Statement[] = [];

    if (this.matchValue("THEN")) {
      const thenStmt = this.parseStatement(scope);
      if (thenStmt) {
        thenBranch.push(thenStmt);
        endSpan = thenStmt.span;
      }
    }
    if (this.matchValue("ELSE")) {
      const elseStmt = this.parseStatement(scope);
      if (elseStmt) {
        elseBranch.push(elseStmt);
        endSpan = elseStmt.span;
      }
    }

    return {
      kind: "if",
      condition,
      thenBranch,
      elseBranch,
      scope,
      span: mergeSpans(startTok.span, endSpan),
    };
  }

  private parseWhileStmt(scope: string): Extract<Simula67Statement, { kind: "while" }> {
    const startTok = this.advance(); // WHILE
    const condition = this.parseExpr();
    let endSpan = condition.span;
    const body: Simula67Statement[] = [];
    if (this.matchValue("DO")) {
      const s = this.parseStatement(scope);
      if (s) {
        body.push(s);
        endSpan = s.span;
      }
    }
    return {
      kind: "while",
      condition,
      body,
      scope,
      span: mergeSpans(startTok.span, endSpan),
    };
  }

  private parseForStmt(scope: string): Extract<Simula67Statement, { kind: "for" }> {
    const startTok = this.advance(); // FOR
    let variable = "i";
    if (this.peek(0).kind === "ident") {
      variable = this.advance().value;
    }
    while (this.peek(0).kind !== "eof" && this.peek(0).upper !== "DO" && this.peek(0).value !== ";") {
      this.advance();
    }
    let endSpan = startTok.span;
    const body: Simula67Statement[] = [];
    if (this.matchValue("DO")) {
      const s = this.parseStatement(scope);
      if (s) {
        body.push(s);
        endSpan = s.span;
      }
    }
    return {
      kind: "for",
      variable,
      body,
      scope,
      span: mergeSpans(startTok.span, endSpan),
    };
  }

  private parseCallStmt(scope: string): Extract<Simula67Statement, { kind: "call" }> {
    const idTok = this.advance();
    let endSpan = idTok.span;
    const args: Simula67Expr[] = [];
    if (this.matchValue("(")) {
      if (this.peek(0).value !== ")") {
        while (this.peek(0).kind !== "eof") {
          args.push(this.parseExpr());
          if (!this.matchValue(",")) break;
        }
      }
      if (this.peek(0).value === ")") {
        endSpan = this.advance().span;
      }
    }
    if (this.peek(0).value === ";") {
      this.advance();
    }
    return {
      kind: "call",
      callee: idTok.value,
      args,
      scope,
      span: mergeSpans(idTok.span, endSpan),
    };
  }

  private parseExpr(): Simula67Expr {
    return this.parseOrExpr();
  }

  private parseOrExpr(): Simula67Expr {
    let left = this.parseAndExpr();
    while (this.peek(0).upper === "OR") {
      this.advance();
      const right = this.parseAndExpr();
      left = { kind: "binary", op: "OR", left, right, span: mergeSpans(left.span, right.span) };
    }
    return left;
  }

  private parseAndExpr(): Simula67Expr {
    let left = this.parseRelExpr();
    while (this.peek(0).upper === "AND") {
      this.advance();
      const right = this.parseRelExpr();
      left = { kind: "binary", op: "AND", left, right, span: mergeSpans(left.span, right.span) };
    }
    return left;
  }

  private parseRelExpr(): Simula67Expr {
    const left = this.parseAddExpr();
    const opVal = this.peek(0).value;
    if (
      opVal === "=" ||
      opVal === "<>" ||
      opVal === "=/=" ||
      opVal === "<" ||
      opVal === "<=" ||
      opVal === ">" ||
      opVal === ">="
    ) {
      this.advance();
      const right = this.parseAddExpr();
      const op = opVal === "=/=" ? "<>" : opVal;
      return { kind: "binary", op, left, right, span: mergeSpans(left.span, right.span) };
    }
    return left;
  }

  private parseAddExpr(): Simula67Expr {
    let left = this.parseMulExpr();
    while (this.peek(0).value === "+" || this.peek(0).value === "-") {
      const op = this.advance().value as "+" | "-";
      const right = this.parseMulExpr();
      left = { kind: "binary", op, left, right, span: mergeSpans(left.span, right.span) };
    }
    return left;
  }

  private parseMulExpr(): Simula67Expr {
    let left = this.parsePowExpr();
    while (this.peek(0).value === "*" || this.peek(0).value === "/" || this.peek(0).value === "//") {
      const op = this.advance().value as "*" | "/" | "//";
      const right = this.parsePowExpr();
      left = { kind: "binary", op, left, right, span: mergeSpans(left.span, right.span) };
    }
    return left;
  }

  private parsePowExpr(): Simula67Expr {
    const base = this.parseUnaryExpr();
    if (this.peek(0).value === "**") {
      this.advance();
      const exp = this.parsePowExpr();
      return { kind: "binary", op: "**", left: base, right: exp, span: mergeSpans(base.span, exp.span) };
    }
    return base;
  }

  private parseUnaryExpr(): Simula67Expr {
    const tok = this.peek(0);
    if (tok.value === "+" || tok.value === "-" || tok.upper === "NOT") {
      this.advance();
      const operand = this.parseUnaryExpr();
      const op: "+" | "-" | "NOT" = tok.upper === "NOT" ? "NOT" : (tok.value as "+" | "-");
      return { kind: "unary", op, operand, span: mergeSpans(tok.span, operand.span) };
    }
    return this.parsePrimaryExpr();
  }

  private parsePrimaryExpr(): Simula67Expr {
    const tok = this.peek(0);

    if (tok.kind === "number") {
      this.advance();
      const normalized = tok.value.replace(/&/g, "e");
      const numVal = Number(normalized);
      const isInteger = !/[.eE&]/.test(tok.value);
      return { kind: "number", value: Number.isFinite(numVal) ? numVal : 0, isInteger, span: tok.span };
    }

    if (tok.kind === "string") {
      this.advance();
      return { kind: "string", value: tok.value.slice(1, -1), span: tok.span };
    }

    if (tok.upper === "TRUE" || tok.upper === "FALSE") {
      this.advance();
      return { kind: "boolean", value: tok.upper === "TRUE", span: tok.span };
    }

    if (tok.upper === "NONE") {
      this.advance();
      return { kind: "ident", name: "NONE", span: tok.span };
    }

    if (tok.upper === "NEW") {
      this.advance();
      let className = "<unknown>";
      let endSpan = tok.span;
      if (this.peek(0).kind === "ident") {
        const clsTok = this.advance();
        className = clsTok.value;
        endSpan = clsTok.span;
      }
      const args: Simula67Expr[] = [];
      if (this.matchValue("(")) {
        if (this.peek(0).value !== ")") {
          while (this.peek(0).kind !== "eof") {
            args.push(this.parseExpr());
            if (!this.matchValue(",")) break;
          }
        }
        if (this.peek(0).value === ")") {
          endSpan = this.advance().span;
        }
      }
      return { kind: "new", className, args, span: mergeSpans(tok.span, endSpan) };
    }

    if (tok.value === "(") {
      this.advance();
      const inner = this.parseExpr();
      if (this.peek(0).value === ")") {
        this.advance();
      }
      return inner;
    }

    if (tok.kind === "ident" && !STATEMENT_START_KEYWORDS.has(tok.upper)) {
      this.advance();
      if (this.matchValue("(")) {
        const args: Simula67Expr[] = [];
        let endSpan = tok.span;
        if (this.peek(0).value !== ")") {
          while (this.peek(0).kind !== "eof") {
            args.push(this.parseExpr());
            if (!this.matchValue(",")) break;
          }
        }
        if (this.peek(0).value === ")") {
          endSpan = this.advance().span;
        }
        return { kind: "call", callee: tok.value, args, span: mergeSpans(tok.span, endSpan) };
      }
      if (this.peek(0).value === "." && this.peek(1).kind === "ident") {
        this.advance(); // .
        const memTok = this.advance();
        return { kind: "member", object: tok.value, member: memTok.value, span: mergeSpans(tok.span, memTok.span) };
      }
      return { kind: "ident", name: tok.value, span: tok.span };
    }

    this.addError(
      Simula67ErrorCode.SYNTAX_ERROR.id,
      Simula67ErrorCode.SYNTAX_ERROR.message(`Expected expression, found '${tok.value || "EOF"}'`),
      tok.span,
    );
    if (tok.kind !== "eof" && tok.value !== ";" && tok.upper !== "END") {
      this.advance();
    }
    return { kind: "number", value: 0, isInteger: false, span: tok.span };
  }
}

/**
 * Cleanroom recursive-descent parser for SIMULA 67 source files (`.sim67`, `.sim`).
 */
export function parseSimula67(text: string, uri: string = "sample.sim67"): Simula67Program {
  const { tokens, comments, diagnostics } = tokenizeSimula67(text);
  const parser = new Simula67Parser(text, tokens, diagnostics);
  return parser.parseProgram(uri, comments);
}

// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom Recursive-Descent Parser for Classic MATLAB M-Files (1984).
 *
 * Supports `function` headers (with optional `end`), `for`, `while`,
 * `if`/`elseif`/`else`/`end`, `return`, `break`, `global`, rectangular matrix
 * literals `[1 2; 3 4]`, conjugate `'` and non-conjugate `.'` transpose vs
 * single-quoted string literals `'...'`, `%` comments, `...` continuations,
 * and `ode23`/`ode45` solver call extraction.
 */

import { MatlabErrorCode } from "../errors.js";
import type {
  MatlabBinaryOp,
  MatlabComment,
  MatlabElseIfBranch,
  MatlabExpr,
  MatlabForStmt,
  MatlabFunctionDecl,
  MatlabGlobalStmt,
  MatlabIfStmt,
  MatlabOdeCall,
  MatlabParseDiagnostic,
  MatlabProgram,
  MatlabSpan,
  MatlabStatement,
  MatlabWhileStmt,
} from "../types.js";

type TokenKind =
  | "ident"
  | "keyword"
  | "number"
  | "string"
  | "op"
  | "lparen"
  | "rparen"
  | "lbracket"
  | "rbracket"
  | "comma"
  | "semi"
  | "eq"
  | "at"
  | "newline"
  | "eof";

interface Token {
  kind: TokenKind;
  value: string;
  span: MatlabSpan;
  leadingSpace: boolean;
  trailingSpace: boolean;
}

const KEYWORDS = new Set<string>([
  "function",
  "for",
  "while",
  "if",
  "elseif",
  "else",
  "end",
  "return",
  "break",
  "global",
]);

function makeSpan(startOffset: number, endOffset: number, line: number, col: number): MatlabSpan {
  return { startOffset, endOffset, line, col };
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

function canPrecedeTranspose(prevKind: TokenKind | null): boolean {
  return (
    prevKind === "ident" ||
    prevKind === "number" ||
    prevKind === "rparen" ||
    prevKind === "rbracket" ||
    prevKind === "op" // consecutive transposes like A'' (only when prev op is ' or .')
  );
}

interface LexResult {
  tokens: Token[];
  comments: MatlabComment[];
  diagnostics: MatlabParseDiagnostic[];
}

function tokenizeMatlab(text: string): LexResult {
  const tokens: Token[] = [];
  const comments: MatlabComment[] = [];
  const diagnostics: MatlabParseDiagnostic[] = [];

  let i = 0;
  let line = 1;
  let col = 1;
  let prevToken: Token | null = null;
  let pendingSpace = false;

  const len = text.length;

  const pushToken = (
    kind: TokenKind,
    value: string,
    startOffset: number,
    startLine: number,
    startCol: number,
  ): void => {
    const endOffset = i;
    const nextChar = i < len ? text[i]! : "";
    const trailingSpace = nextChar === " " || nextChar === "\t" || nextChar === "\r" || nextChar === "\n";
    const tok: Token = {
      kind,
      value,
      span: makeSpan(startOffset, endOffset, startLine, startCol),
      leadingSpace: pendingSpace,
      trailingSpace,
    };
    tokens.push(tok);
    prevToken = tok;
    pendingSpace = false;
  };

  while (i < len) {
    const ch = text[i]!;

    // Whitespace (spaces & tabs)
    if (ch === " " || ch === "\t") {
      pendingSpace = true;
      i++;
      col++;
      continue;
    }

    // Newline (\r\n or \n or \r)
    if (ch === "\r" || ch === "\n") {
      const startOffset = i;
      const startLine = line;
      const startCol = col;
      if (ch === "\r" && i + 1 < len && text[i + 1] === "\n") {
        i += 2;
      } else {
        i += 1;
      }
      line++;
      col = 1;
      if (prevToken && prevToken.kind !== "newline") {
        const tok: Token = {
          kind: "newline",
          value: "\n",
          span: makeSpan(startOffset, i, startLine, startCol),
          leadingSpace: pendingSpace,
          trailingSpace: true,
        };
        tokens.push(tok);
        prevToken = tok;
      }
      pendingSpace = false;
      continue;
    }

    // Line continuation `...`
    if (ch === "." && i + 2 < len && text[i + 1] === "." && text[i + 2] === ".") {
      i += 3;
      col += 3;
      while (i < len && text[i] !== "\n" && text[i] !== "\r") {
        i++;
        col++;
      }
      if (i < len && (text[i] === "\r" || text[i] === "\n")) {
        if (text[i] === "\r" && i + 1 < len && text[i + 1] === "\n") {
          i += 2;
        } else {
          i += 1;
        }
        line++;
        col = 1;
      }
      pendingSpace = true;
      continue;
    }

    // Comments (`%` line comment or `%{ ... %}` block comment)
    if (ch === "%") {
      const startOffset = i;
      const startLine = line;
      const startCol = col;
      if (
        i + 1 < len &&
        text[i + 1] === "{" &&
        (i + 2 >= len || text[i + 2] === "\n" || text[i + 2] === "\r" || text[i + 2] === " " || text[i + 2] === "\t")
      ) {
        i += 2;
        col += 2;
        const bodyStart = i;
        while (i < len) {
          if (text[i] === "%" && i + 1 < len && text[i + 1] === "}") {
            const rawComment = text.slice(bodyStart, i).trim();
            i += 2;
            col += 2;
            comments.push({
              text: rawComment,
              span: makeSpan(startOffset, i, startLine, startCol),
            });
            break;
          }
          if (text[i] === "\r" || text[i] === "\n") {
            if (text[i] === "\r" && i + 1 < len && text[i + 1] === "\n") {
              i += 2;
            } else {
              i += 1;
            }
            line++;
            col = 1;
          } else {
            i++;
            col++;
          }
        }
        pendingSpace = true;
        continue;
      }

      i++;
      col++;
      const textStart = i;
      while (i < len && text[i] !== "\n" && text[i] !== "\r") {
        i++;
        col++;
      }
      comments.push({
        text: text.slice(textStart, i).trim(),
        span: makeSpan(startOffset, i, startLine, startCol),
      });
      pendingSpace = true;
      continue;
    }

    // Quote `'` — transpose vs single-quoted string literal
    if (ch === "'") {
      const isTranspose =
        prevToken !== null &&
        canPrecedeTranspose(prevToken.kind) &&
        (prevToken.kind !== "op" || prevToken.value === "'" || prevToken.value === ".'") &&
        !pendingSpace;

      if (isTranspose) {
        const startOffset = i;
        const startLine = line;
        const startCol = col;
        i++;
        col++;
        pushToken("op", "'", startOffset, startLine, startCol);
        continue;
      }

      // Single-quoted string literal `'...'` with `''` escaping
      const startOffset = i;
      const startLine = line;
      const startCol = col;
      i++;
      col++;
      let strVal = "";
      let closed = false;
      while (i < len && text[i] !== "\n" && text[i] !== "\r") {
        const c = text[i]!;
        if (c === "'") {
          if (i + 1 < len && text[i + 1] === "'") {
            strVal += "'";
            i += 2;
            col += 2;
            continue;
          }
          i++;
          col++;
          closed = true;
          break;
        }
        strVal += c;
        i++;
        col++;
      }
      if (!closed) {
        diagnostics.push({
          id: MatlabErrorCode.SYNTAX_ERROR.id,
          code: MatlabErrorCode.SYNTAX_ERROR.code,
          rule: MatlabErrorCode.SYNTAX_ERROR.rule,
          severity: MatlabErrorCode.SYNTAX_ERROR.severity,
          message: MatlabErrorCode.SYNTAX_ERROR.message("unterminated string literal"),
          span: makeSpan(startOffset, i, startLine, startCol),
        });
      }
      pushToken("string", strVal, startOffset, startLine, startCol);
      continue;
    }

    // Number literal
    if (isDigit(ch) || (ch === "." && i + 1 < len && isDigit(text[i + 1]!))) {
      const startOffset = i;
      const startLine = line;
      const startCol = col;
      while (i < len && isDigit(text[i]!)) {
        i++;
        col++;
      }
      if (
        i < len &&
        text[i] === "." &&
        !(
          i + 1 < len &&
          (text[i + 1] === "*" ||
            text[i + 1] === "/" ||
            text[i + 1] === "\\" ||
            text[i + 1] === "^" ||
            text[i + 1] === "'")
        )
      ) {
        i++;
        col++;
        while (i < len && isDigit(text[i]!)) {
          i++;
          col++;
        }
      }
      if (i < len && (text[i] === "e" || text[i] === "E" || text[i] === "d" || text[i] === "D")) {
        const expNext = i + 1 < len ? text[i + 1]! : "";
        const expNext2 = i + 2 < len ? text[i + 2]! : "";
        if (isDigit(expNext) || ((expNext === "+" || expNext === "-") && isDigit(expNext2))) {
          i++;
          col++;
          if (text[i] === "+" || text[i] === "-") {
            i++;
            col++;
          }
          while (i < len && isDigit(text[i]!)) {
            i++;
            col++;
          }
        }
      }
      // Optional imaginary unit `i` or `j`
      if (i < len && (text[i] === "i" || text[i] === "j") && (i + 1 >= len || !isIdentPart(text[i + 1]!))) {
        i++;
        col++;
      }
      const raw = text.slice(startOffset, i);
      pushToken("number", raw, startOffset, startLine, startCol);
      continue;
    }

    // Identifier or keyword
    if (isIdentStart(ch)) {
      const startOffset = i;
      const startLine = line;
      const startCol = col;
      i++;
      col++;
      while (i < len && isIdentPart(text[i]!)) {
        i++;
        col++;
      }
      const word = text.slice(startOffset, i);
      const kind: TokenKind = KEYWORDS.has(word) ? "keyword" : "ident";
      pushToken(kind, word, startOffset, startLine, startCol);
      continue;
    }

    // Multi-character operators
    const startOffset = i;
    const startLine = line;
    const startCol = col;
    const two = i + 1 < len ? text.slice(i, i + 2) : "";

    if (
      two === ".*" ||
      two === "./" ||
      two === ".\\" ||
      two === ".^" ||
      two === ".'" ||
      two === "==" ||
      two === "~=" ||
      two === "<=" ||
      two === ">=" ||
      two === "&&" ||
      two === "||"
    ) {
      i += 2;
      col += 2;
      pushToken("op", two, startOffset, startLine, startCol);
      continue;
    }

    // Single-character delimiters & operators
    if (ch === "(") {
      i++;
      col++;
      pushToken("lparen", "(", startOffset, startLine, startCol);
      continue;
    }
    if (ch === ")") {
      i++;
      col++;
      pushToken("rparen", ")", startOffset, startLine, startCol);
      continue;
    }
    if (ch === "[") {
      i++;
      col++;
      pushToken("lbracket", "[", startOffset, startLine, startCol);
      continue;
    }
    if (ch === "]") {
      i++;
      col++;
      pushToken("rbracket", "]", startOffset, startLine, startCol);
      continue;
    }
    if (ch === ",") {
      i++;
      col++;
      pushToken("comma", ",", startOffset, startLine, startCol);
      continue;
    }
    if (ch === ";") {
      i++;
      col++;
      pushToken("semi", ";", startOffset, startLine, startCol);
      continue;
    }
    if (ch === "=") {
      i++;
      col++;
      pushToken("eq", "=", startOffset, startLine, startCol);
      continue;
    }
    if (ch === "@") {
      i++;
      col++;
      pushToken("at", "@", startOffset, startLine, startCol);
      continue;
    }
    if (
      ch === "+" ||
      ch === "-" ||
      ch === "*" ||
      ch === "/" ||
      ch === "\\" ||
      ch === "^" ||
      ch === ":" ||
      ch === "<" ||
      ch === ">" ||
      ch === "&" ||
      ch === "|" ||
      ch === "~"
    ) {
      i++;
      col++;
      pushToken("op", ch, startOffset, startLine, startCol);
      continue;
    }

    // Unknown character
    i++;
    col++;
    diagnostics.push({
      id: MatlabErrorCode.SYNTAX_ERROR.id,
      code: MatlabErrorCode.SYNTAX_ERROR.code,
      rule: MatlabErrorCode.SYNTAX_ERROR.rule,
      severity: MatlabErrorCode.SYNTAX_ERROR.severity,
      message: MatlabErrorCode.SYNTAX_ERROR.message(`unexpected character '${ch}'`),
      span: makeSpan(startOffset, i, startLine, startCol),
    });
    pendingSpace = false;
  }

  const eofSpan = makeSpan(len, len, line, col);
  tokens.push({
    kind: "eof",
    value: "",
    span: eofSpan,
    leadingSpace: pendingSpace,
    trailingSpace: true,
  });

  return { tokens, comments, diagnostics };
}

class MatlabParser {
  private readonly tokens: Token[];
  private readonly diagnostics: MatlabParseDiagnostic[];
  private pos = 0;

  constructor(tokens: Token[], diagnostics: MatlabParseDiagnostic[]) {
    this.tokens = tokens;
    this.diagnostics = diagnostics;
  }

  private peek(offset = 0): Token {
    const idx = Math.min(this.pos + offset, this.tokens.length - 1);
    return this.tokens[idx]!;
  }

  private advance(): Token {
    const tok = this.peek();
    if (this.pos < this.tokens.length - 1) {
      this.pos++;
    }
    return tok;
  }

  private skipSeparators(): void {
    while (true) {
      const t = this.peek();
      if (t.kind === "newline" || t.kind === "semi" || t.kind === "comma") {
        this.advance();
      } else {
        break;
      }
    }
  }

  private skipNewlines(): void {
    while (this.peek().kind === "newline") {
      this.advance();
    }
  }

  private consumeStatementTerminator(): boolean {
    let suppressed = false;
    while (true) {
      const t = this.peek();
      if (t.kind === "semi") {
        suppressed = true;
        this.advance();
      } else if (t.kind === "comma" || t.kind === "newline") {
        this.advance();
      } else {
        break;
      }
    }
    return suppressed;
  }

  private reportError(
    codeEntry: (typeof MatlabErrorCode)[keyof typeof MatlabErrorCode],
    message: string,
    span: MatlabSpan,
  ): void {
    this.diagnostics.push({
      id: codeEntry.id,
      code: codeEntry.code,
      rule: codeEntry.rule,
      severity: codeEntry.severity,
      message,
      span,
    });
  }

  private spanFrom(start: MatlabSpan, end: MatlabSpan): MatlabSpan {
    return {
      startOffset: start.startOffset,
      endOffset: end.endOffset,
      line: start.line,
      col: start.col,
    };
  }

  public parseProgram(comments: MatlabComment[]): {
    functions: MatlabFunctionDecl[];
    statements: MatlabStatement[];
  } {
    const functions: MatlabFunctionDecl[] = [];
    const statements: MatlabStatement[] = [];

    this.skipSeparators();
    while (this.peek().kind !== "eof") {
      const tok = this.peek();
      if (tok.kind === "keyword" && tok.value === "function") {
        functions.push(this.parseFunctionDecl(comments));
      } else if (tok.kind === "keyword" && tok.value === "end") {
        const endTok = this.advance();
        this.reportError(MatlabErrorCode.UNMATCHED_END, MatlabErrorCode.UNMATCHED_END.message(), endTok.span);
        this.consumeStatementTerminator();
      } else {
        const stmt = this.parseStatement();
        if (stmt) {
          statements.push(stmt);
        } else {
          this.advance();
        }
      }
      this.skipSeparators();
    }

    return { functions, statements };
  }

  private parseFunctionDecl(comments: MatlabComment[]): MatlabFunctionDecl {
    const fnTok = this.advance(); // 'function'
    const outputs: string[] = [];
    const inputs: string[] = [];
    let name = "anonymous";

    const first = this.peek();
    if (first.kind === "lbracket") {
      this.advance(); // '['
      while (this.peek().kind !== "rbracket" && this.peek().kind !== "eof" && this.peek().kind !== "newline") {
        const outTok = this.peek();
        if (outTok.kind === "ident") {
          outputs.push(this.advance().value);
        } else if (outTok.kind === "comma") {
          this.advance();
        } else {
          this.reportError(
            MatlabErrorCode.SYNTAX_ERROR,
            MatlabErrorCode.SYNTAX_ERROR.message(`unexpected token '${outTok.value}' in function output list`),
            outTok.span,
          );
          this.advance();
        }
      }
      if (this.peek().kind === "rbracket") {
        this.advance();
      } else {
        this.reportError(MatlabErrorCode.UNCLOSED_BRACKET, MatlabErrorCode.UNCLOSED_BRACKET.message("["), first.span);
      }
      if (this.peek().kind === "eq") {
        this.advance();
      } else {
        this.reportError(
          MatlabErrorCode.SYNTAX_ERROR,
          MatlabErrorCode.SYNTAX_ERROR.message("expected '=' after function output list"),
          this.peek().span,
        );
      }
      if (this.peek().kind === "ident") {
        name = this.advance().value;
      }
    } else if (first.kind === "ident") {
      const idTok = this.advance();
      if (this.peek().kind === "eq") {
        this.advance();
        outputs.push(idTok.value);
        if (this.peek().kind === "ident") {
          name = this.advance().value;
        } else {
          this.reportError(
            MatlabErrorCode.SYNTAX_ERROR,
            MatlabErrorCode.SYNTAX_ERROR.message("expected function name after '='"),
            this.peek().span,
          );
        }
      } else {
        name = idTok.value;
      }
    } else {
      this.reportError(
        MatlabErrorCode.SYNTAX_ERROR,
        MatlabErrorCode.SYNTAX_ERROR.message("expected function name or output declaration after 'function'"),
        first.span,
      );
    }

    if (this.peek().kind === "lparen") {
      const lp = this.advance();
      while (this.peek().kind !== "rparen" && this.peek().kind !== "eof" && this.peek().kind !== "newline") {
        const argTok = this.peek();
        if (argTok.kind === "ident") {
          inputs.push(this.advance().value);
        } else if (argTok.kind === "comma") {
          this.advance();
        } else {
          this.reportError(
            MatlabErrorCode.SYNTAX_ERROR,
            MatlabErrorCode.SYNTAX_ERROR.message(`unexpected token '${argTok.value}' in parameter list`),
            argTok.span,
          );
          this.advance();
        }
      }
      if (this.peek().kind === "rparen") {
        this.advance();
      } else {
        this.reportError(MatlabErrorCode.UNCLOSED_BRACKET, MatlabErrorCode.UNCLOSED_BRACKET.message("("), lp.span);
      }
    }

    this.consumeStatementTerminator();

    // Find docComment immediately following header line if present
    let docComment: string | undefined;
    for (const c of comments) {
      if (c.span.line === fnTok.span.line + 1) {
        docComment = c.text;
        break;
      }
    }

    const body: MatlabStatement[] = [];
    let hasExplicitEnd = false;
    let endSpan: MatlabSpan | undefined;

    this.skipSeparators();
    while (this.peek().kind !== "eof") {
      const t = this.peek();
      if (t.kind === "keyword" && t.value === "end") {
        const endTok = this.advance();
        hasExplicitEnd = true;
        endSpan = endTok.span;
        this.consumeStatementTerminator();
        break;
      }
      if (t.kind === "keyword" && t.value === "function") {
        // Next top-level classic function starts without explicit `end`
        break;
      }
      const stmt = this.parseStatement();
      if (stmt) {
        body.push(stmt);
      } else {
        this.advance();
      }
      this.skipSeparators();
    }

    const lastSpan = endSpan ?? body[body.length - 1]?.span ?? fnTok.span;
    return {
      name,
      outputs,
      inputs,
      body,
      docComment,
      span: this.spanFrom(fnTok.span, lastSpan),
      endSpan,
      hasExplicitEnd,
    };
  }

  private parseBlockBody(stopKeywords: readonly string[]): {
    statements: MatlabStatement[];
    stopToken: Token | null;
  } {
    const statements: MatlabStatement[] = [];
    this.skipSeparators();
    while (this.peek().kind !== "eof") {
      const t = this.peek();
      if (t.kind === "keyword" && stopKeywords.includes(t.value)) {
        return { statements, stopToken: t };
      }
      if (t.kind === "keyword" && t.value === "function") {
        return { statements, stopToken: null };
      }
      const stmt = this.parseStatement();
      if (stmt) {
        statements.push(stmt);
      } else {
        this.advance();
      }
      this.skipSeparators();
    }
    return { statements, stopToken: null };
  }

  private parseStatement(): MatlabStatement | null {
    this.skipSeparators();
    const tok = this.peek();
    if (tok.kind === "eof") return null;

    if (tok.kind === "keyword") {
      switch (tok.value) {
        case "for":
          return this.parseForStmt();
        case "while":
          return this.parseWhileStmt();
        case "if":
          return this.parseIfStmt();
        case "return": {
          const retTok = this.advance();
          this.consumeStatementTerminator();
          return { kind: "return", span: retTok.span };
        }
        case "break": {
          const brkTok = this.advance();
          this.consumeStatementTerminator();
          return { kind: "break", span: brkTok.span };
        }
        case "global":
          return this.parseGlobalStmt();
        case "end":
        case "elseif":
        case "else":
          return null;
      }
    }

    // Multi-output assignment `[a, b] = expr`
    if (tok.kind === "lbracket" && this.looksLikeMultiAssign()) {
      return this.parseMultiAssignStmt();
    }

    // Simple or indexed assignment `x = expr` or `x(i) = expr`
    if (tok.kind === "ident") {
      const assignInfo = this.looksLikeAssign();
      if (assignInfo) {
        return this.parseAssignStmt();
      }
    }

    // Expression or command-style call statement
    const expr = this.parseExpr();
    if (!expr) return null;
    const suppressed = this.consumeStatementTerminator();
    if (expr.kind === "call") {
      return {
        kind: "call",
        name: expr.callee,
        args: expr.args,
        suppressed,
        span: expr.span,
      };
    }
    return {
      kind: "expr",
      expr,
      suppressed,
      span: expr.span,
    };
  }

  private looksLikeMultiAssign(): boolean {
    let offset = 1;
    let depth = 1;
    while (this.peek(offset).kind !== "eof") {
      const t = this.peek(offset);
      if (t.kind === "lbracket") depth++;
      else if (t.kind === "rbracket") {
        depth--;
        if (depth === 0) {
          return this.peek(offset + 1).kind === "eq";
        }
      } else if (t.kind === "newline") {
        return false;
      }
      offset++;
    }
    return false;
  }

  private looksLikeAssign(): boolean {
    const next = this.peek(1);
    if (next.kind === "eq") return true;
    if (next.kind !== "lparen") return false;
    let offset = 2;
    let depth = 1;
    while (this.peek(offset).kind !== "eof") {
      const t = this.peek(offset);
      if (t.kind === "lparen") depth++;
      else if (t.kind === "rparen") {
        depth--;
        if (depth === 0) {
          return this.peek(offset + 1).kind === "eq";
        }
      } else if (t.kind === "newline") {
        return false;
      }
      offset++;
    }
    return false;
  }

  private parseAssignStmt(): MatlabStatement {
    const targetTok = this.advance();
    let indices: MatlabExpr[] | undefined;
    if (this.peek().kind === "lparen") {
      this.advance(); // '('
      indices = [];
      while (this.peek().kind !== "rparen" && this.peek().kind !== "eof" && this.peek().kind !== "newline") {
        const arg = this.parseExpr();
        if (arg) indices.push(arg);
        if (this.peek().kind === "comma") this.advance();
        else break;
      }
      if (this.peek().kind === "rparen") {
        this.advance();
      }
    }
    if (this.peek().kind === "eq") {
      this.advance();
    }
    const rhs = this.parseExpr() ?? {
      kind: "number",
      value: 0,
      raw: "0",
      span: targetTok.span,
    };
    const suppressed = this.consumeStatementTerminator();
    return {
      kind: "assign",
      target: targetTok.value,
      indices,
      expr: rhs,
      suppressed,
      span: this.spanFrom(targetTok.span, rhs.span),
    };
  }

  private parseMultiAssignStmt(): MatlabStatement {
    const startTok = this.advance(); // '['
    const targets: string[] = [];
    while (this.peek().kind !== "rbracket" && this.peek().kind !== "eof" && this.peek().kind !== "newline") {
      const t = this.peek();
      if (t.kind === "ident") {
        targets.push(this.advance().value);
      } else if (t.kind === "comma") {
        this.advance();
      } else {
        this.advance();
      }
    }
    if (this.peek().kind === "rbracket") {
      this.advance();
    }
    if (this.peek().kind === "eq") {
      this.advance();
    }
    const rhs = this.parseExpr() ?? {
      kind: "number",
      value: 0,
      raw: "0",
      span: startTok.span,
    };
    const suppressed = this.consumeStatementTerminator();
    return {
      kind: "assign",
      target: targets[0] ?? "_",
      targets,
      expr: rhs,
      suppressed,
      span: this.spanFrom(startTok.span, rhs.span),
    };
  }

  private parseForStmt(): MatlabForStmt {
    const forTok = this.advance();
    let iterator = "_";
    if (this.peek().kind === "ident") {
      iterator = this.advance().value;
    } else {
      this.reportError(
        MatlabErrorCode.SYNTAX_ERROR,
        MatlabErrorCode.SYNTAX_ERROR.message("expected loop variable name after 'for'"),
        this.peek().span,
      );
    }
    if (this.peek().kind === "eq") {
      this.advance();
    } else {
      this.reportError(
        MatlabErrorCode.SYNTAX_ERROR,
        MatlabErrorCode.SYNTAX_ERROR.message("expected '=' in 'for' loop header"),
        this.peek().span,
      );
    }
    const rangeExpr = this.parseExpr() ?? {
      kind: "number",
      value: 1,
      raw: "1",
      span: forTok.span,
    };
    this.consumeStatementTerminator();

    const { statements: body, stopToken } = this.parseBlockBody(["end"]);
    let endSpan: MatlabSpan | undefined;
    if (stopToken && stopToken.value === "end") {
      endSpan = this.advance().span;
      this.consumeStatementTerminator();
    } else {
      this.reportError(MatlabErrorCode.UNCLOSED_BLOCK, MatlabErrorCode.UNCLOSED_BLOCK.message("for"), forTok.span);
    }

    const lastSpan = endSpan ?? body[body.length - 1]?.span ?? rangeExpr.span;
    return {
      kind: "for",
      iterator,
      rangeExpr,
      body,
      span: this.spanFrom(forTok.span, lastSpan),
      endSpan,
    };
  }

  private parseWhileStmt(): MatlabWhileStmt {
    const whileTok = this.advance();
    const condition = this.parseExpr() ?? {
      kind: "number",
      value: 0,
      raw: "0",
      span: whileTok.span,
    };
    this.consumeStatementTerminator();

    const { statements: body, stopToken } = this.parseBlockBody(["end"]);
    let endSpan: MatlabSpan | undefined;
    if (stopToken && stopToken.value === "end") {
      endSpan = this.advance().span;
      this.consumeStatementTerminator();
    } else {
      this.reportError(MatlabErrorCode.UNCLOSED_BLOCK, MatlabErrorCode.UNCLOSED_BLOCK.message("while"), whileTok.span);
    }

    const lastSpan = endSpan ?? body[body.length - 1]?.span ?? condition.span;
    return {
      kind: "while",
      condition,
      body,
      span: this.spanFrom(whileTok.span, lastSpan),
      endSpan,
    };
  }

  private parseIfStmt(): MatlabIfStmt {
    const ifTok = this.advance();
    const condition = this.parseExpr() ?? {
      kind: "number",
      value: 0,
      raw: "0",
      span: ifTok.span,
    };
    this.consumeStatementTerminator();

    const firstBlock = this.parseBlockBody(["elseif", "else", "end"]);
    const thenBody = firstBlock.statements;
    let stopToken = firstBlock.stopToken;

    const elseIfBranches: MatlabElseIfBranch[] = [];
    while (stopToken && stopToken.value === "elseif") {
      const eiTok = this.advance();
      const eiCond = this.parseExpr() ?? {
        kind: "number",
        value: 0,
        raw: "0",
        span: eiTok.span,
      };
      this.consumeStatementTerminator();
      const eiBlock = this.parseBlockBody(["elseif", "else", "end"]);
      elseIfBranches.push({
        condition: eiCond,
        body: eiBlock.statements,
        span: eiTok.span,
      });
      stopToken = eiBlock.stopToken;
    }

    let elseBody: MatlabStatement[] = [];
    if (stopToken && stopToken.value === "else") {
      this.advance();
      this.consumeStatementTerminator();
      const elseBlock = this.parseBlockBody(["end"]);
      elseBody = elseBlock.statements;
      stopToken = elseBlock.stopToken;
    }

    let endSpan: MatlabSpan | undefined;
    if (stopToken && stopToken.value === "end") {
      endSpan = this.advance().span;
      this.consumeStatementTerminator();
    } else {
      this.reportError(MatlabErrorCode.UNCLOSED_BLOCK, MatlabErrorCode.UNCLOSED_BLOCK.message("if"), ifTok.span);
    }

    const lastSpan =
      endSpan ?? elseBody[elseBody.length - 1]?.span ?? thenBody[thenBody.length - 1]?.span ?? condition.span;
    return {
      kind: "if",
      condition,
      thenBody,
      elseIfBranches,
      elseBody,
      span: this.spanFrom(ifTok.span, lastSpan),
      endSpan,
    };
  }

  private parseGlobalStmt(): MatlabGlobalStmt {
    const globalTok = this.advance();
    const names: string[] = [];
    while (
      this.peek().kind !== "eof" &&
      this.peek().kind !== "newline" &&
      this.peek().kind !== "semi" &&
      this.peek().kind !== "comma"
    ) {
      if (this.peek().kind === "ident") {
        names.push(this.advance().value);
      } else {
        this.advance();
      }
    }
    this.consumeStatementTerminator();
    return {
      kind: "global",
      names,
      span: globalTok.span,
    };
  }

  private parseExpr(inMatrixRow = false): MatlabExpr | null {
    return this.parseLogicalOr(inMatrixRow);
  }

  private parseLogicalOr(inMatrixRow: boolean): MatlabExpr | null {
    let left = this.parseLogicalAnd(inMatrixRow);
    if (!left) return null;
    while (this.peek().kind === "op" && (this.peek().value === "||" || this.peek().value === "|")) {
      const op = this.advance().value as MatlabBinaryOp;
      const right = this.parseLogicalAnd(inMatrixRow);
      if (!right) break;
      left = {
        kind: "binary",
        op,
        left,
        right,
        span: this.spanFrom(left.span, right.span),
      };
    }
    return left;
  }

  private parseLogicalAnd(inMatrixRow: boolean): MatlabExpr | null {
    let left = this.parseRelational(inMatrixRow);
    if (!left) return null;
    while (this.peek().kind === "op" && (this.peek().value === "&&" || this.peek().value === "&")) {
      const op = this.advance().value as MatlabBinaryOp;
      const right = this.parseRelational(inMatrixRow);
      if (!right) break;
      left = {
        kind: "binary",
        op,
        left,
        right,
        span: this.spanFrom(left.span, right.span),
      };
    }
    return left;
  }

  private parseRelational(inMatrixRow: boolean): MatlabExpr | null {
    let left = this.parseColon(inMatrixRow);
    if (!left) return null;
    while (
      this.peek().kind === "op" &&
      (this.peek().value === "==" ||
        this.peek().value === "~=" ||
        this.peek().value === "<" ||
        this.peek().value === "<=" ||
        this.peek().value === ">" ||
        this.peek().value === ">=")
    ) {
      const op = this.advance().value as MatlabBinaryOp;
      const right = this.parseColon(inMatrixRow);
      if (!right) break;
      left = {
        kind: "binary",
        op,
        left,
        right,
        span: this.spanFrom(left.span, right.span),
      };
    }
    return left;
  }

  private parseColon(inMatrixRow: boolean): MatlabExpr | null {
    let left = this.parseAdditive(inMatrixRow);
    if (!left) return null;
    while (this.peek().kind === "op" && this.peek().value === ":") {
      this.advance();
      const right = this.parseAdditive(inMatrixRow);
      if (!right) break;
      left = {
        kind: "binary",
        op: ":",
        left,
        right,
        span: this.spanFrom(left.span, right.span),
      };
    }
    return left;
  }

  private parseAdditive(inMatrixRow: boolean): MatlabExpr | null {
    let left = this.parseMultiplicative(inMatrixRow);
    if (!left) return null;
    while (this.peek().kind === "op" && (this.peek().value === "+" || this.peek().value === "-")) {
      const opTok = this.peek();
      // In MATLAB matrix literals `[1 -2]`, leading space + no trailing space indicates unary element
      if (inMatrixRow && opTok.leadingSpace && !opTok.trailingSpace) {
        break;
      }
      const op = this.advance().value as MatlabBinaryOp;
      const right = this.parseMultiplicative(inMatrixRow);
      if (!right) break;
      left = {
        kind: "binary",
        op,
        left,
        right,
        span: this.spanFrom(left.span, right.span),
      };
    }
    return left;
  }

  private parseMultiplicative(inMatrixRow: boolean): MatlabExpr | null {
    let left = this.parseUnary(inMatrixRow);
    if (!left) return null;
    while (
      this.peek().kind === "op" &&
      (this.peek().value === "*" ||
        this.peek().value === "/" ||
        this.peek().value === "\\" ||
        this.peek().value === ".*" ||
        this.peek().value === "./" ||
        this.peek().value === ".\\")
    ) {
      const op = this.advance().value as MatlabBinaryOp;
      const right = this.parseUnary(inMatrixRow);
      if (!right) break;
      left = {
        kind: "binary",
        op,
        left,
        right,
        span: this.spanFrom(left.span, right.span),
      };
    }
    return left;
  }

  private parseUnary(inMatrixRow: boolean): MatlabExpr | null {
    const tok = this.peek();
    if (tok.kind === "op" && (tok.value === "+" || tok.value === "-" || tok.value === "~")) {
      const opTok = this.advance();
      const operand = this.parseUnary(inMatrixRow);
      if (!operand) return null;
      return {
        kind: "unary",
        op: opTok.value as "+" | "-" | "~",
        operand,
        span: this.spanFrom(opTok.span, operand.span),
      };
    }
    return this.parsePower(inMatrixRow);
  }

  private parsePower(inMatrixRow: boolean): MatlabExpr | null {
    const left = this.parsePostfix(inMatrixRow);
    if (!left) return null;
    if (this.peek().kind === "op" && (this.peek().value === "^" || this.peek().value === ".^")) {
      const op = this.advance().value as MatlabBinaryOp;
      const right = this.parseUnary(inMatrixRow);
      if (!right) return left;
      return {
        kind: "binary",
        op,
        left,
        right,
        span: this.spanFrom(left.span, right.span),
      };
    }
    return left;
  }

  private parsePostfix(_inMatrixRow: boolean): MatlabExpr | null {
    let expr = this.parsePrimary();
    if (!expr) return null;
    while (this.peek().kind === "op" && (this.peek().value === "'" || this.peek().value === ".'")) {
      const opTok = this.advance();
      expr = {
        kind: "transpose",
        op: opTok.value as "'" | ".'",
        operand: expr,
        span: this.spanFrom(expr.span, opTok.span),
      };
    }
    return expr;
  }

  private parsePrimary(): MatlabExpr | null {
    const tok = this.peek();

    if (tok.kind === "number") {
      this.advance();
      const clean = tok.value.replace(/[dD]/g, "e").replace(/[ij]$/i, "");
      const parsed = Number.parseFloat(clean);
      return {
        kind: "number",
        value: Number.isFinite(parsed) ? parsed : 0,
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

    if (tok.kind === "at") {
      const atTok = this.advance();
      if (this.peek().kind === "ident") {
        const fnTok = this.advance();
        return {
          kind: "string",
          value: fnTok.value,
          span: this.spanFrom(atTok.span, fnTok.span),
        };
      }
      return null;
    }

    if (tok.kind === "ident") {
      const idTok = this.advance();
      if (this.peek().kind === "lparen") {
        const lp = this.advance();
        const args: MatlabExpr[] = [];
        while (this.peek().kind !== "rparen" && this.peek().kind !== "eof") {
          const arg = this.parseExpr();
          if (arg) args.push(arg);
          if (this.peek().kind === "comma") {
            this.advance();
          } else {
            break;
          }
        }
        let endSpan = args[args.length - 1]?.span ?? lp.span;
        if (this.peek().kind === "rparen") {
          endSpan = this.advance().span;
        } else {
          this.reportError(MatlabErrorCode.UNCLOSED_BRACKET, MatlabErrorCode.UNCLOSED_BRACKET.message("("), lp.span);
        }
        return {
          kind: "call",
          callee: idTok.value,
          args,
          span: this.spanFrom(idTok.span, endSpan),
        };
      }
      return {
        kind: "ident",
        name: idTok.value,
        span: idTok.span,
      };
    }

    if (tok.kind === "op" && tok.value === ":") {
      this.advance();
      return {
        kind: "ident",
        name: ":",
        span: tok.span,
      };
    }

    if (tok.kind === "keyword" && tok.value === "end") {
      this.advance();
      return {
        kind: "ident",
        name: "end",
        span: tok.span,
      };
    }

    if (tok.kind === "lparen") {
      const lp = this.advance();
      const inner = this.parseExpr() ?? {
        kind: "number",
        value: 0,
        raw: "0",
        span: lp.span,
      };
      let endSpan = inner.span;
      if (this.peek().kind === "rparen") {
        endSpan = this.advance().span;
      } else {
        this.reportError(MatlabErrorCode.UNCLOSED_BRACKET, MatlabErrorCode.UNCLOSED_BRACKET.message("("), lp.span);
      }
      return {
        kind: "parens",
        inner,
        span: this.spanFrom(lp.span, endSpan),
      };
    }

    if (tok.kind === "lbracket") {
      return this.parseMatrixLiteral();
    }

    return null;
  }

  private parseMatrixLiteral(): MatlabExpr {
    const lb = this.advance(); // '['
    const rows: MatlabExpr[][] = [];
    let currentRow: MatlabExpr[] = [];

    this.skipNewlines();
    while (this.peek().kind !== "rbracket" && this.peek().kind !== "eof") {
      const t = this.peek();
      if (t.kind === "semi" || t.kind === "newline") {
        this.advance();
        if (currentRow.length > 0) {
          rows.push(currentRow);
          currentRow = [];
        }
        this.skipNewlines();
        continue;
      }
      if (t.kind === "comma") {
        this.advance();
        continue;
      }
      const elem = this.parseExpr(true);
      if (elem) {
        currentRow.push(elem);
      } else {
        this.reportError(
          MatlabErrorCode.SYNTAX_ERROR,
          MatlabErrorCode.SYNTAX_ERROR.message(`unexpected token '${t.value}' in matrix literal`),
          t.span,
        );
        this.advance();
      }
    }
    if (currentRow.length > 0) {
      rows.push(currentRow);
    }

    let endSpan = lb.span;
    if (this.peek().kind === "rbracket") {
      endSpan = this.advance().span;
    } else {
      this.reportError(MatlabErrorCode.UNCLOSED_BRACKET, MatlabErrorCode.UNCLOSED_BRACKET.message("["), lb.span);
    }

    return {
      kind: "matrix",
      rows,
      span: this.spanFrom(lb.span, endSpan),
    };
  }
}

function isSimpleScalarNumericExpr(expr: MatlabExpr): boolean {
  if (expr.kind === "number") return true;
  if (expr.kind === "unary") return isSimpleScalarNumericExpr(expr.operand);
  if (expr.kind === "parens") return isSimpleScalarNumericExpr(expr.inner);
  return false;
}

function extractOdeCallFromExpr(
  expr: MatlabExpr,
  target: string | undefined,
  targets: string[] | undefined,
): MatlabOdeCall | null {
  if (expr.kind !== "call") return null;
  const solverLower = expr.callee.toLowerCase();
  if (solverLower !== "ode23" && solverLower !== "ode45") return null;

  const arg0 = expr.args[0];
  let rhsName = "";
  if (arg0) {
    if (arg0.kind === "string") rhsName = arg0.value;
    else if (arg0.kind === "ident") rhsName = arg0.name;
  }

  return {
    solver: solverLower,
    rhsName,
    tspan: expr.args[1],
    y0: expr.args[2],
    target,
    targets,
    span: expr.span,
  };
}

function collectProgramMetadata(
  statements: MatlabStatement[],
  variablesSet: Set<string>,
  assignCounts: Map<string, number>,
  constantScalarAssigns: Set<string>,
  loopTargets: Set<string>,
  odeCalls: MatlabOdeCall[],
  inLoop: boolean,
): void {
  for (const stmt of statements) {
    switch (stmt.kind) {
      case "assign": {
        const names = stmt.targets && stmt.targets.length > 0 ? stmt.targets : [stmt.target];
        for (const name of names) {
          variablesSet.add(name);
          assignCounts.set(name, (assignCounts.get(name) ?? 0) + 1);
          if (inLoop) loopTargets.add(name);
          if (
            !inLoop &&
            !stmt.indices &&
            (!stmt.targets || stmt.targets.length <= 1) &&
            isSimpleScalarNumericExpr(stmt.expr)
          ) {
            constantScalarAssigns.add(name);
          }
        }
        const ode = extractOdeCallFromExpr(stmt.expr, stmt.target, stmt.targets);
        if (ode) odeCalls.push(ode);
        break;
      }
      case "call": {
        const solverLower = stmt.name.toLowerCase();
        if (solverLower === "ode23" || solverLower === "ode45") {
          const arg0 = stmt.args[0];
          let rhsName = "";
          if (arg0) {
            if (arg0.kind === "string") rhsName = arg0.value;
            else if (arg0.kind === "ident") rhsName = arg0.name;
          }
          odeCalls.push({
            solver: solverLower,
            rhsName,
            tspan: stmt.args[1],
            y0: stmt.args[2],
            span: stmt.span,
          });
        }
        break;
      }
      case "expr": {
        const ode = extractOdeCallFromExpr(stmt.expr, undefined, undefined);
        if (ode) odeCalls.push(ode);
        break;
      }
      case "for": {
        variablesSet.add(stmt.iterator);
        loopTargets.add(stmt.iterator);
        collectProgramMetadata(
          stmt.body,
          variablesSet,
          assignCounts,
          constantScalarAssigns,
          loopTargets,
          odeCalls,
          true,
        );
        break;
      }
      case "while": {
        collectProgramMetadata(
          stmt.body,
          variablesSet,
          assignCounts,
          constantScalarAssigns,
          loopTargets,
          odeCalls,
          true,
        );
        break;
      }
      case "if": {
        collectProgramMetadata(
          stmt.thenBody,
          variablesSet,
          assignCounts,
          constantScalarAssigns,
          loopTargets,
          odeCalls,
          inLoop,
        );
        for (const branch of stmt.elseIfBranches) {
          collectProgramMetadata(
            branch.body,
            variablesSet,
            assignCounts,
            constantScalarAssigns,
            loopTargets,
            odeCalls,
            inLoop,
          );
        }
        collectProgramMetadata(
          stmt.elseBody,
          variablesSet,
          assignCounts,
          constantScalarAssigns,
          loopTargets,
          odeCalls,
          inLoop,
        );
        break;
      }
      case "global": {
        for (const g of stmt.names) {
          variablesSet.add(g);
        }
        break;
      }
      case "return":
      case "break":
        break;
    }
  }
}

/**
 * Parses Classic MATLAB M-file source text into a structured `MatlabProgram` IR.
 */
export function parseMatlab(text: string, uri = "sample.m"): MatlabProgram {
  const { tokens, comments, diagnostics } = tokenizeMatlab(text);
  const parser = new MatlabParser(tokens, diagnostics);
  const { functions, statements } = parser.parseProgram(comments);

  const variablesSet = new Set<string>();
  const assignCounts = new Map<string, number>();
  const constantScalarAssigns = new Set<string>();
  const loopTargets = new Set<string>();
  const odeCalls: MatlabOdeCall[] = [];

  for (const fn of functions) {
    for (const inp of fn.inputs) variablesSet.add(inp);
    for (const out of fn.outputs) variablesSet.add(out);
    collectProgramMetadata(fn.body, variablesSet, assignCounts, constantScalarAssigns, loopTargets, odeCalls, false);
  }

  collectProgramMetadata(statements, variablesSet, assignCounts, constantScalarAssigns, loopTargets, odeCalls, false);

  const parameters: string[] = [];
  for (const name of constantScalarAssigns) {
    if ((assignCounts.get(name) ?? 0) === 1 && !loopTargets.has(name)) {
      parameters.push(name);
    }
  }

  return {
    uri,
    isFunctionFile: functions.length > 0 && statements.length === 0,
    functions,
    statements,
    comments,
    variables: Array.from(variablesSet),
    parameters,
    odeCalls,
    parseDiagnostics: diagnostics,
  };
}

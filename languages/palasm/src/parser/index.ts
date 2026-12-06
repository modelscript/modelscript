// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom recursive-descent parser for PALASM / ABEL / CUPL
 * programmable logic device (PLD) specifications.
 */

import { PalasmErrorCode } from "../errors.js";
import type {
  PalasmBoolExpr,
  PalasmDialect,
  PalasmEquation,
  PalasmParseDiagnostic,
  PalasmPinDecl,
  PalasmPinDirection,
  PalasmPinMode,
  PalasmProgram,
  PalasmSpan,
  PalasmStateMachine,
} from "../types.js";

type TokenKind = "ident" | "number" | "string" | "op" | "punct" | "semi";

interface Token {
  kind: TokenKind;
  value: string;
  span: PalasmSpan;
}

function makeSpan(startOffset: number, endOffset: number, line: number, col: number): PalasmSpan {
  return { startOffset, endOffset, line, col };
}

function isIdentStart(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_";
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function restOfLineLooksLikePalasmComment(rest: string): boolean {
  const trimmed = rest.trim();
  if (trimmed.length === 0) return false;
  // If another statement follows on the same line, it would contain '=' or ':=' or a terminator ';'
  // or a known ABEL/CUPL declaration keyword followed by ';'.
  if (trimmed.includes(":=") || trimmed.includes("=") || trimmed.includes(";")) {
    return false;
  }
  return true;
}

function tokenizePalasm(text: string, uriHint: string): { tokens: Token[]; diagnostics: PalasmParseDiagnostic[] } {
  const tokens: Token[] = [];
  const diagnostics: PalasmParseDiagnostic[] = [];
  const len = text.length;
  let i = 0;
  let line = 1;
  let col = 1;
  let atLineStart = true;
  const isPalHint = uriHint.toLowerCase().endsWith(".pal");

  while (i < len) {
    const ch = text.charAt(i);

    if (ch === "\r") {
      if (i + 1 < len && text.charAt(i + 1) === "\n") {
        i += 2;
      } else {
        i += 1;
      }
      line += 1;
      col = 1;
      atLineStart = true;
      continue;
    }

    if (ch === "\n") {
      i += 1;
      line += 1;
      col = 1;
      atLineStart = true;
      continue;
    }

    if (ch === " " || ch === "\t") {
      i += 1;
      col += 1;
      continue;
    }

    // PALASM line comments (leading ';', or inline ';' followed by non-statement text)
    if (ch === ";") {
      const eolIdx = text.indexOf("\n", i + 1);
      const lineEnd = eolIdx === -1 ? len : eolIdx;
      const afterSemi = text.slice(i + 1, lineEnd).replace(/\r$/, "");
      if (atLineStart || (isPalHint && afterSemi.trim().length > 0) || restOfLineLooksLikePalasmComment(afterSemi)) {
        col += lineEnd - i;
        i = lineEnd;
        continue;
      }
      tokens.push({
        kind: "semi",
        value: ";",
        span: makeSpan(i, i + 1, line, col),
      });
      i += 1;
      col += 1;
      atLineStart = false;
      continue;
    }

    // ABEL double-quoted comments: " ... " or " ... EOL
    if (ch === '"') {
      i += 1;
      col += 1;
      while (i < len) {
        const c = text.charAt(i);
        if (c === "\n" || c === "\r") break;
        i += 1;
        col += 1;
        if (c === '"') break;
      }
      continue;
    }

    // C-style // line comments
    if (ch === "/" && i + 1 < len && text.charAt(i + 1) === "/") {
      const eolIdx = text.indexOf("\n", i + 2);
      i = eolIdx === -1 ? len : eolIdx;
      continue;
    }

    // CUPL /* ... */ block comments
    if (ch === "/" && i + 1 < len && text.charAt(i + 1) === "*") {
      const startLine = line;
      const startCol = col;
      const startOffset = i;
      i += 2;
      col += 2;
      let closed = false;
      while (i < len) {
        const c = text.charAt(i);
        if (c === "*" && i + 1 < len && text.charAt(i + 1) === "/") {
          i += 2;
          col += 2;
          closed = true;
          break;
        }
        if (c === "\n") {
          i += 1;
          line += 1;
          col = 1;
          atLineStart = true;
        } else {
          i += 1;
          col += 1;
        }
      }
      if (!closed) {
        diagnostics.push({
          code: PalasmErrorCode.SYNTAX_ERROR.code,
          id: PalasmErrorCode.SYNTAX_ERROR.id,
          rule: PalasmErrorCode.SYNTAX_ERROR.rule,
          severity: PalasmErrorCode.SYNTAX_ERROR.severity,
          message: PalasmErrorCode.SYNTAX_ERROR.message("unterminated block comment '/*'"),
          span: makeSpan(startOffset, len, startLine, startCol),
        });
      }
      continue;
    }

    // Single-quoted string literals (ABEL TITLE / ISTYPE / DEVICE)
    if (ch === "'") {
      const startOffset = i;
      const startCol = col;
      i += 1;
      col += 1;
      let value = "";
      let closed = false;
      while (i < len) {
        const c = text.charAt(i);
        if (c === "\n" || c === "\r") break;
        if (c === "'") {
          i += 1;
          col += 1;
          closed = true;
          break;
        }
        value += c;
        i += 1;
        col += 1;
      }
      if (!closed) {
        diagnostics.push({
          code: PalasmErrorCode.SYNTAX_ERROR.code,
          id: PalasmErrorCode.SYNTAX_ERROR.id,
          rule: PalasmErrorCode.SYNTAX_ERROR.rule,
          severity: PalasmErrorCode.SYNTAX_ERROR.severity,
          message: PalasmErrorCode.SYNTAX_ERROR.message("unterminated string literal"),
          span: makeSpan(startOffset, i, line, startCol),
        });
      }
      tokens.push({
        kind: "string",
        value,
        span: makeSpan(startOffset, i, line, startCol),
      });
      atLineStart = false;
      continue;
    }

    // Multi-character operators: :+:, :$:, :=
    if (ch === ":" && i + 2 < len && text.charAt(i + 1) === "+" && text.charAt(i + 2) === ":") {
      tokens.push({ kind: "op", value: ":+:", span: makeSpan(i, i + 3, line, col) });
      i += 3;
      col += 3;
      atLineStart = false;
      continue;
    }
    if (ch === ":" && i + 2 < len && text.charAt(i + 1) === "$" && text.charAt(i + 2) === ":") {
      tokens.push({ kind: "op", value: ":$:", span: makeSpan(i, i + 3, line, col) });
      i += 3;
      col += 3;
      atLineStart = false;
      continue;
    }
    if (ch === ":" && i + 1 < len && text.charAt(i + 1) === "=") {
      tokens.push({ kind: "op", value: ":=", span: makeSpan(i, i + 2, line, col) });
      i += 2;
      col += 2;
      atLineStart = false;
      continue;
    }

    // Signed negative integer literal (e.g. invalid pin number -1)
    if (ch === "-" && i + 1 < len && isDigit(text.charAt(i + 1))) {
      const startOffset = i;
      const startCol = col;
      i += 1;
      col += 1;
      while (i < len && isDigit(text.charAt(i))) {
        i += 1;
        col += 1;
      }
      tokens.push({
        kind: "number",
        value: text.slice(startOffset, i),
        span: makeSpan(startOffset, i, line, startCol),
      });
      atLineStart = false;
      continue;
    }

    // Unsigned integer literal
    if (isDigit(ch)) {
      const startOffset = i;
      const startCol = col;
      while (i < len && isDigit(text.charAt(i))) {
        i += 1;
        col += 1;
      }
      tokens.push({
        kind: "number",
        value: text.slice(startOffset, i),
        span: makeSpan(startOffset, i, line, startCol),
      });
      atLineStart = false;
      continue;
    }

    // Identifiers & keywords
    if (isIdentStart(ch)) {
      const startOffset = i;
      const startCol = col;
      while (i < len && isIdentPart(text.charAt(i))) {
        i += 1;
        col += 1;
      }
      tokens.push({
        kind: "ident",
        value: text.slice(startOffset, i),
        span: makeSpan(startOffset, i, line, startCol),
      });
      atLineStart = false;
      continue;
    }

    // Single-char operators
    if (ch === "=" || ch === "/" || ch === "!" || ch === "*" || ch === "&" || ch === "+" || ch === "#" || ch === "$") {
      tokens.push({ kind: "op", value: ch, span: makeSpan(i, i + 1, line, col) });
      i += 1;
      col += 1;
      atLineStart = false;
      continue;
    }

    // Punctuation
    if (ch === "," || ch === "." || ch === ":" || ch === "(" || ch === ")" || ch === "[" || ch === "]") {
      tokens.push({ kind: "punct", value: ch, span: makeSpan(i, i + 1, line, col) });
      i += 1;
      col += 1;
      atLineStart = false;
      continue;
    }

    diagnostics.push({
      code: PalasmErrorCode.SYNTAX_ERROR.code,
      id: PalasmErrorCode.SYNTAX_ERROR.id,
      rule: PalasmErrorCode.SYNTAX_ERROR.rule,
      severity: PalasmErrorCode.SYNTAX_ERROR.severity,
      message: PalasmErrorCode.SYNTAX_ERROR.message(`unexpected character '${ch}'`),
      span: makeSpan(i, i + 1, line, col),
    });
    i += 1;
    col += 1;
    atLineStart = false;
  }

  return { tokens, diagnostics };
}

class TokenCursor {
  public pos = 0;

  constructor(
    public readonly tokens: Token[],
    public readonly diagnostics: PalasmParseDiagnostic[],
  ) {}

  peek(offset = 0): Token | undefined {
    return this.tokens[this.pos + offset];
  }

  advance(): Token | undefined {
    const tok = this.tokens[this.pos];
    if (tok !== undefined) this.pos += 1;
    return tok;
  }

  eof(): boolean {
    return this.pos >= this.tokens.length;
  }

  lastSpan(): PalasmSpan {
    const prev = this.tokens[this.pos - 1] ?? this.tokens[this.tokens.length - 1];
    if (prev) return prev.span;
    return makeSpan(0, 0, 1, 1);
  }

  addSyntaxError(detail: string, span?: PalasmSpan): void {
    const s = span ?? this.peek()?.span ?? this.lastSpan();
    this.diagnostics.push({
      code: PalasmErrorCode.SYNTAX_ERROR.code,
      id: PalasmErrorCode.SYNTAX_ERROR.id,
      rule: PalasmErrorCode.SYNTAX_ERROR.rule,
      severity: PalasmErrorCode.SYNTAX_ERROR.severity,
      message: PalasmErrorCode.SYNTAX_ERROR.message(detail),
      span: s,
    });
  }

  skipOptionalSemi(): void {
    while (this.peek()?.kind === "semi") {
      this.advance();
    }
  }

  recoverToNextStatement(startLine: number): void {
    while (!this.eof()) {
      const tok = this.peek()!;
      if (tok.kind === "semi") {
        this.advance();
        return;
      }
      if (tok.span.line > startLine) {
        return;
      }
      this.advance();
    }
  }
}

function mergeSpans(a: PalasmSpan, b: PalasmSpan): PalasmSpan {
  return {
    startOffset: a.startOffset,
    endOffset: b.endOffset,
    line: a.line,
    col: a.col,
  };
}

function parseBoolExpr(cursor: TokenCursor): PalasmBoolExpr {
  return parseOrExpr(cursor);
}

function parseOrExpr(cursor: TokenCursor): PalasmBoolExpr {
  let left = parseXorExpr(cursor);
  while (true) {
    const tok = cursor.peek();
    if (!tok || tok.kind !== "op" || (tok.value !== "+" && tok.value !== "#")) break;
    cursor.advance();
    const right = parseXorExpr(cursor);
    left = {
      kind: "binary",
      op: "or",
      left,
      right,
      span: mergeSpans(left.span, right.span),
    };
  }
  return left;
}

function parseXorExpr(cursor: TokenCursor): PalasmBoolExpr {
  let left = parseAndExpr(cursor);
  while (true) {
    const tok = cursor.peek();
    if (!tok || tok.kind !== "op" || (tok.value !== ":+:" && tok.value !== "$" && tok.value !== ":$:")) break;
    const isXnor = tok.value === ":$:";
    cursor.advance();
    const right = parseAndExpr(cursor);
    left = {
      kind: "binary",
      op: isXnor ? "xnor" : "xor",
      left,
      right,
      span: mergeSpans(left.span, right.span),
    };
  }
  return left;
}

function parseAndExpr(cursor: TokenCursor): PalasmBoolExpr {
  let left = parseUnaryExpr(cursor);
  while (true) {
    const tok = cursor.peek();
    if (!tok || tok.kind !== "op" || (tok.value !== "*" && tok.value !== "&")) break;
    cursor.advance();
    const right = parseUnaryExpr(cursor);
    left = {
      kind: "binary",
      op: "and",
      left,
      right,
      span: mergeSpans(left.span, right.span),
    };
  }
  return left;
}

function parseUnaryExpr(cursor: TokenCursor): PalasmBoolExpr {
  const tok = cursor.peek();
  if (tok && tok.kind === "op" && (tok.value === "/" || tok.value === "!")) {
    cursor.advance();
    const operand = parseUnaryExpr(cursor);
    return {
      kind: "not",
      operand,
      span: mergeSpans(tok.span, operand.span),
    };
  }
  return parsePrimaryExpr(cursor);
}

function parsePrimaryExpr(cursor: TokenCursor): PalasmBoolExpr {
  const tok = cursor.peek();
  if (!tok) {
    cursor.addSyntaxError("unexpected end of input in Boolean expression");
    return { kind: "literal", value: false, span: cursor.lastSpan() };
  }

  if (tok.kind === "punct" && tok.value === "(") {
    cursor.advance();
    const inner = parseBoolExpr(cursor);
    const closeTok = cursor.peek();
    if (closeTok && closeTok.kind === "punct" && closeTok.value === ")") {
      cursor.advance();
      return { ...inner, span: mergeSpans(tok.span, closeTok.span) };
    }
    cursor.addSyntaxError("expected closing ')' in Boolean expression", tok.span);
    return inner;
  }

  if (tok.kind === "number") {
    cursor.advance();
    const numVal = Number.parseInt(tok.value, 10);
    return {
      kind: "literal",
      value: numVal !== 0,
      span: tok.span,
    };
  }

  if (tok.kind === "ident") {
    cursor.advance();
    const upper = tok.value.toUpperCase();
    if (upper === "VCC" || upper === "HIGH" || upper === "TRUE") {
      return { kind: "literal", value: true, span: tok.span };
    }
    if (upper === "GND" || upper === "LOW" || upper === "FALSE") {
      return { kind: "literal", value: false, span: tok.span };
    }
    let extension: string | undefined;
    let endSpan = tok.span;
    const dotTok = cursor.peek();
    if (dotTok && dotTok.kind === "punct" && dotTok.value === ".") {
      const extTok = cursor.peek(1);
      if (extTok && extTok.kind === "ident") {
        cursor.advance();
        cursor.advance();
        extension = extTok.value;
        endSpan = extTok.span;
      }
    }
    return {
      kind: "signal",
      name: tok.value,
      extension,
      span: mergeSpans(tok.span, endSpan),
    };
  }

  cursor.addSyntaxError(`expected signal or expression, found '${tok.value}'`, tok.span);
  cursor.advance();
  return { kind: "literal", value: false, span: tok.span };
}

function lookaheadIsAbelPinOrNodeDecl(cursor: TokenCursor): boolean {
  let idx = 0;
  let count = 0;
  while (true) {
    const t0 = cursor.peek(idx);
    if (!t0) return false;
    if (t0.kind === "op" && (t0.value === "/" || t0.value === "!")) {
      idx += 1;
    }
    const idTok = cursor.peek(idx);
    if (!idTok || idTok.kind !== "ident") return false;
    idx += 1;
    count += 1;
    const sep = cursor.peek(idx);
    if (!sep) return false;
    if (sep.kind === "punct" && sep.value === ",") {
      idx += 1;
      continue;
    }
    if (sep.kind === "ident") {
      const kw = sep.value.toUpperCase();
      return count > 0 && (kw === "PIN" || kw === "NODE");
    }
    return false;
  }
}

function lookaheadIsEquation(cursor: TokenCursor): boolean {
  let idx = 0;
  const t0 = cursor.peek(idx);
  if (!t0) return false;
  if (t0.kind === "op" && (t0.value === "/" || t0.value === "!")) {
    idx += 1;
  }
  const idTok = cursor.peek(idx);
  if (!idTok || idTok.kind !== "ident") return false;
  idx += 1;
  const next = cursor.peek(idx);
  if (!next) return false;
  if (next.kind === "punct" && next.value === ".") {
    const ext = cursor.peek(idx + 1);
    const eqOp = cursor.peek(idx + 2);
    return Boolean(
      ext && ext.kind === "ident" && eqOp && eqOp.kind === "op" && (eqOp.value === "=" || eqOp.value === ":="),
    );
  }
  return next.kind === "op" && (next.value === "=" || next.value === ":=");
}

function parseIstypeAttrs(raw: string): string[] {
  return raw
    .split(/[,\s]+/)
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);
}

/**
 * Parses a PALASM / ABEL / CUPL source file into a structured {@link PalasmProgram}.
 */
export function parsePalasm(text: string, uri = "sample.pal"): PalasmProgram {
  const { tokens, diagnostics } = tokenizePalasm(text, uri);
  const cursor = new TokenCursor(tokens, diagnostics);

  const lowerUri = uri.toLowerCase();
  let dialect: PalasmDialect = lowerUri.endsWith(".abl") ? "abel" : lowerUri.endsWith(".cupl") ? "cupl" : "palasm";
  let moduleName = "unnamed";
  let device: string | undefined;
  let title: string | undefined;
  let hasEquationsSection = false;
  let hasEnd = false;

  const pins: PalasmPinDecl[] = [];
  const equations: PalasmEquation[] = [];
  const stateMachines: PalasmStateMachine[] = [];

  let activeStateMachine: PalasmStateMachine | null = null;
  let activeState: string | null = null;
  let inNonEquationTableSection = false;

  while (!cursor.eof()) {
    cursor.skipOptionalSemi();
    const tok = cursor.peek();
    if (!tok) break;

    if (tok.kind === "ident") {
      const upper = tok.value.toUpperCase();

      // Section headers terminate table skipping
      if (
        upper === "EQUATIONS" ||
        upper === "STATE_DIAGRAM" ||
        upper === "END" ||
        upper === "CHIP" ||
        upper === "MODULE"
      ) {
        inNonEquationTableSection = false;
      }

      if (inNonEquationTableSection) {
        cursor.advance();
        continue;
      }

      if (upper === "CHIP") {
        cursor.advance();
        dialect = "palasm";
        const nameTok = cursor.peek();
        if (nameTok && nameTok.kind === "ident") {
          cursor.advance();
          moduleName = nameTok.value;
          const devTok = cursor.peek();
          if (devTok && devTok.kind === "ident" && devTok.span.line === tok.span.line) {
            cursor.advance();
            device = devTok.value;
          }
        } else {
          cursor.addSyntaxError("expected chip module name after CHIP", tok.span);
        }
        cursor.skipOptionalSemi();
        continue;
      }

      if (upper === "MODULE") {
        cursor.advance();
        dialect = "abel";
        const nameTok = cursor.peek();
        if (nameTok && nameTok.kind === "ident") {
          cursor.advance();
          moduleName = nameTok.value;
        } else {
          cursor.addSyntaxError("expected module identifier after MODULE", tok.span);
        }
        cursor.skipOptionalSemi();
        continue;
      }

      if (upper === "NAME" || upper === "PARTNO" || upper === "DEVICE") {
        cursor.advance();
        if (upper === "NAME" || upper === "PARTNO") {
          if (dialect === "palasm" && !lowerUri.endsWith(".pal")) {
            dialect = "cupl";
          }
        }
        const valTok = cursor.peek();
        if (valTok && (valTok.kind === "ident" || valTok.kind === "string")) {
          cursor.advance();
          if (upper === "NAME") {
            moduleName = valTok.value;
          } else if (upper === "DEVICE") {
            device = valTok.value;
          } else if (!device) {
            device = valTok.value;
          }
        } else {
          cursor.addSyntaxError(`expected identifier or string after ${upper}`, tok.span);
        }
        cursor.skipOptionalSemi();
        continue;
      }

      if (upper === "TITLE") {
        cursor.advance();
        const nextTok = cursor.peek();
        if (nextTok && nextTok.kind === "string" && nextTok.span.line === tok.span.line) {
          cursor.advance();
          title = nextTok.value;
        } else {
          const lineStart = tok.span.endOffset;
          const nlIdx = text.indexOf("\n", lineStart);
          const lineEnd = nlIdx === -1 ? text.length : nlIdx;
          title = text.slice(lineStart, lineEnd).replace(/\r$/, "").replace(/;\s*$/, "").trim();
          while (!cursor.eof() && cursor.peek()!.span.line === tok.span.line) {
            cursor.advance();
          }
        }
        cursor.skipOptionalSemi();
        continue;
      }

      if (upper === "EQUATIONS") {
        cursor.advance();
        hasEquationsSection = true;
        activeStateMachine = null;
        activeState = null;
        cursor.skipOptionalSemi();
        continue;
      }

      if (upper === "TRUTH_TABLE" || upper === "TEST_VECTORS") {
        cursor.advance();
        inNonEquationTableSection = true;
        activeStateMachine = null;
        activeState = null;
        continue;
      }

      if (upper === "STATE_DIAGRAM") {
        cursor.advance();
        const varTok = cursor.peek();
        if (varTok && varTok.kind === "ident") {
          cursor.advance();
          const sm: PalasmStateMachine = {
            stateVar: varTok.value,
            states: [],
            transitions: [],
            span: mergeSpans(tok.span, varTok.span),
          };
          stateMachines.push(sm);
          activeStateMachine = sm;
          activeState = null;
        } else {
          cursor.addSyntaxError("expected state variable identifier after STATE_DIAGRAM", tok.span);
        }
        cursor.skipOptionalSemi();
        continue;
      }

      if (upper === "STATE" && activeStateMachine !== null) {
        cursor.advance();
        const stateTok = cursor.peek();
        if (stateTok && stateTok.kind === "ident") {
          cursor.advance();
          activeState = stateTok.value;
          if (!activeStateMachine.states.includes(activeState)) {
            activeStateMachine.states.push(activeState);
          }
          const colonTok = cursor.peek();
          if (colonTok && colonTok.kind === "punct" && colonTok.value === ":") {
            cursor.advance();
          }
        } else {
          cursor.addSyntaxError("expected state identifier after STATE", tok.span);
        }
        continue;
      }

      if (upper === "IF" && activeStateMachine !== null) {
        cursor.advance();
        const cond = parseBoolExpr(cursor);
        const thenTok = cursor.peek();
        if (thenTok && thenTok.kind === "ident" && thenTok.value.toUpperCase() === "THEN") {
          cursor.advance();
          const targetTok = cursor.peek();
          if (targetTok && targetTok.kind === "ident") {
            cursor.advance();
            const fromState = activeState ?? activeStateMachine.states[0] ?? "INIT";
            activeStateMachine.transitions.push({
              fromState,
              toState: targetTok.value,
              condition: cond,
              span: mergeSpans(tok.span, targetTok.span),
            });
            const elseTok = cursor.peek();
            if (elseTok && elseTok.kind === "ident" && elseTok.value.toUpperCase() === "ELSE") {
              cursor.advance();
              const altTok = cursor.peek();
              if (altTok && altTok.kind === "ident") {
                cursor.advance();
                activeStateMachine.transitions.push({
                  fromState,
                  toState: altTok.value,
                  condition: { kind: "not", operand: cond, span: cond.span },
                  span: mergeSpans(tok.span, altTok.span),
                });
              }
            }
          } else {
            cursor.addSyntaxError("expected target state after THEN", thenTok.span);
          }
        } else {
          cursor.addSyntaxError("expected THEN in STATE_DIAGRAM IF branch", tok.span);
          cursor.recoverToNextStatement(tok.span.line);
        }
        cursor.skipOptionalSemi();
        continue;
      }

      if (upper === "GOTO" && activeStateMachine !== null) {
        cursor.advance();
        const targetTok = cursor.peek();
        if (targetTok && targetTok.kind === "ident") {
          cursor.advance();
          const fromState = activeState ?? activeStateMachine.states[0] ?? "INIT";
          activeStateMachine.transitions.push({
            fromState,
            toState: targetTok.value,
            span: mergeSpans(tok.span, targetTok.span),
          });
        } else {
          cursor.addSyntaxError("expected target state after GOTO", tok.span);
        }
        cursor.skipOptionalSemi();
        continue;
      }

      if (upper === "END") {
        cursor.advance();
        hasEnd = true;
        activeStateMachine = null;
        activeState = null;
        const nextTok = cursor.peek();
        if (nextTok && nextTok.kind === "ident" && nextTok.span.line === tok.span.line) {
          cursor.advance();
        }
        cursor.skipOptionalSemi();
        continue;
      }

      // PALASM2 or CUPL pin declaration: PIN <num> [=] [/|!]<name> [COMBINATORIAL|REGISTERED]
      if (upper === "PIN") {
        cursor.advance();
        const numTok = cursor.peek();
        if (!numTok || numTok.kind !== "number") {
          cursor.addSyntaxError("expected pin number after PIN", tok.span);
          cursor.recoverToNextStatement(tok.span.line);
          continue;
        }
        cursor.advance();
        const pinNumber = Number.parseInt(numTok.value, 10);

        const eqTok = cursor.peek();
        if (eqTok && eqTok.kind === "op" && eqTok.value === "=") {
          cursor.advance();
          if (dialect === "palasm" && !lowerUri.endsWith(".pal")) {
            dialect = "cupl";
          }
        }

        let activeLow = false;
        const polTok = cursor.peek();
        if (polTok && polTok.kind === "op" && (polTok.value === "/" || polTok.value === "!")) {
          activeLow = true;
          cursor.advance();
        }

        const sigTok = cursor.peek();
        if (!sigTok || sigTok.kind !== "ident") {
          cursor.addSyntaxError("expected signal name in PIN declaration", tok.span);
          cursor.recoverToNextStatement(tok.span.line);
          continue;
        }
        cursor.advance();

        let explicitMode: PalasmPinMode | undefined;
        let endSpan = sigTok.span;
        const modeTok = cursor.peek();
        if (modeTok && modeTok.kind === "ident" && modeTok.span.line === tok.span.line) {
          const modeUpper = modeTok.value.toUpperCase();
          if (modeUpper === "REGISTERED") {
            explicitMode = "registered";
            cursor.advance();
            endSpan = modeTok.span;
          } else if (modeUpper === "COMBINATORIAL") {
            explicitMode = "combinatorial";
            cursor.advance();
            endSpan = modeTok.span;
          }
        }

        pins.push({
          name: sigTok.value,
          pinNumber,
          activeLow,
          direction: explicitMode === "registered" ? "output" : "input",
          mode: explicitMode ?? "combinatorial",
          explicitMode,
          isNode: false,
          attributes: explicitMode ? [explicitMode] : [],
          span: mergeSpans(tok.span, endSpan),
        });
        cursor.skipOptionalSemi();
        continue;
      }

      // ABEL pin/node declaration: sig1, sig2 PIN|NODE 1, 2 [ISTYPE 'reg'];
      if (lookaheadIsAbelPinOrNodeDecl(cursor)) {
        const declStart = tok.span;
        const sigEntries: Array<{ name: string; activeLow: boolean; span: PalasmSpan }> = [];
        while (!cursor.eof()) {
          let activeLow = false;
          const polTok = cursor.peek();
          if (polTok && polTok.kind === "op" && (polTok.value === "/" || polTok.value === "!")) {
            activeLow = true;
            cursor.advance();
          }
          const sigTok = cursor.advance();
          if (!sigTok || sigTok.kind !== "ident") break;
          sigEntries.push({
            name: sigTok.value,
            activeLow,
            span: polTok && activeLow ? mergeSpans(polTok.span, sigTok.span) : sigTok.span,
          });
          const commaTok = cursor.peek();
          if (commaTok && commaTok.kind === "punct" && commaTok.value === ",") {
            cursor.advance();
            continue;
          }
          break;
        }

        const kwTok = cursor.advance();
        const isNode = kwTok?.value.toUpperCase() === "NODE";
        const pinNums: number[] = [];
        let endSpan = kwTok?.span ?? declStart;

        while (!cursor.eof()) {
          const numTok = cursor.peek();
          if (!numTok || numTok.kind !== "number") break;
          cursor.advance();
          pinNums.push(Number.parseInt(numTok.value, 10));
          endSpan = numTok.span;
          const commaTok = cursor.peek();
          if (commaTok && commaTok.kind === "punct" && commaTok.value === ",") {
            cursor.advance();
            continue;
          }
          break;
        }

        let attributes: string[] = [];
        let explicitMode: PalasmPinMode | undefined;
        const istypeTok = cursor.peek();
        if (istypeTok && istypeTok.kind === "ident" && istypeTok.value.toUpperCase() === "ISTYPE") {
          cursor.advance();
          const attrTok = cursor.peek();
          if (attrTok && attrTok.kind === "string") {
            cursor.advance();
            attributes = parseIstypeAttrs(attrTok.value);
            endSpan = attrTok.span;
            if (attributes.some((a) => a === "reg" || a.startsWith("reg_"))) {
              explicitMode = "registered";
            } else if (attributes.includes("com")) {
              explicitMode = "combinatorial";
            }
          } else {
            cursor.addSyntaxError("expected attribute string after ISTYPE", istypeTok.span);
          }
        }

        for (let idx = 0; idx < sigEntries.length; idx++) {
          const entry = sigEntries[idx]!;
          const pinNum = pinNums[idx];
          const direction: PalasmPinDirection = isNode ? "node" : explicitMode !== undefined ? "output" : "input";
          pins.push({
            name: entry.name,
            pinNumber: pinNum,
            activeLow: entry.activeLow,
            direction,
            mode: explicitMode ?? "combinatorial",
            explicitMode,
            isNode,
            attributes,
            span: mergeSpans(entry.span, endSpan),
          });
        }
        cursor.skipOptionalSemi();
        continue;
      }
    }

    // Equation statement: [/|!]<target>[.<ext>] (= | :=) <BoolExpr> [;]
    if (lookaheadIsEquation(cursor)) {
      const startSpan = tok.span;
      let targetInverted = false;
      if (tok.kind === "op" && (tok.value === "/" || tok.value === "!")) {
        targetInverted = true;
        cursor.advance();
      }
      const targetTok = cursor.advance()!;
      let targetExtension: string | undefined;
      if (cursor.peek()?.kind === "punct" && cursor.peek()?.value === ".") {
        cursor.advance();
        const extTok = cursor.advance();
        if (extTok && extTok.kind === "ident") {
          targetExtension = extTok.value;
        }
      }
      const assignTok = cursor.advance()!;
      const registered =
        assignTok.value === ":=" || (targetExtension !== undefined && targetExtension.toUpperCase() === "D");

      const rhsExpr = parseBoolExpr(cursor);
      const semiTok = cursor.peek();
      const endSpan = semiTok && semiTok.kind === "semi" ? semiTok.span : rhsExpr.span;
      cursor.skipOptionalSemi();

      equations.push({
        target: targetTok.value,
        targetInverted,
        targetExtension,
        registered,
        expr: rhsExpr,
        span: mergeSpans(startSpan, endSpan),
      });
      continue;
    }

    // Fallback: unexpected token
    cursor.addSyntaxError(`unexpected token '${tok.value}'`, tok.span);
    cursor.recoverToNextStatement(tok.span.line);
  }

  // Post-parse pin direction and mode inference from equations
  const pinByName = new Map<string, PalasmPinDecl>();
  for (const pin of pins) {
    if (!pinByName.has(pin.name)) {
      pinByName.set(pin.name, pin);
    }
  }

  for (const eq of equations) {
    const pin = pinByName.get(eq.target);
    if (pin) {
      if (!pin.isNode) {
        pin.direction = "output";
      }
      if (eq.registered && pin.explicitMode === undefined) {
        pin.mode = "registered";
      }
    }
  }

  const endOffset = text.length;
  const lineCount = text.length === 0 ? 1 : text.split(/\r?\n/).length;
  return {
    uri,
    dialect,
    moduleName,
    device,
    title,
    pins,
    equations,
    stateMachines,
    hasEquationsSection,
    hasEnd,
    parseDiagnostics: diagnostics,
    span: makeSpan(0, endOffset, 1, Math.max(1, lineCount)),
  };
}

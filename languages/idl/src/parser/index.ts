// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom recursive-descent & block-structured parser for `@modelscript/idl`
 * (IDL — Interactive Data Language, 1977).
 */

import { IdlErrorCode } from "../errors.js";
import type {
  IdlArrayAllocation,
  IdlArrayElementType,
  IdlAssignmentInfo,
  IdlComment,
  IdlCommonDecl,
  IdlExpr,
  IdlKeywordArg,
  IdlParseDiagnostic,
  IdlProgram,
  IdlRoutineDef,
  IdlRoutineKind,
  IdlSpan,
  IdlStatement,
  IdlValueKind,
} from "../types.js";

interface Token {
  kind: "ident" | "number" | "string" | "op" | "punct" | "eof";
  text: string;
  upper: string;
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
}

interface LogicalSegment {
  text: string;
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
}

const ARRAY_CONSTRUCTOR_TYPES = new Map<string, IdlArrayElementType>([
  ["FINDGEN", "float"],
  ["FLTARR", "float"],
  ["DBLARR", "double"],
  ["DINDGEN", "double"],
  ["INDGEN", "int"],
  ["INTARR", "int"],
  ["LINDGEN", "long"],
  ["LONARR", "long"],
  ["BYTARR", "byte"],
]);

const RELATIONAL_KEYWORDS = new Set<string>(["EQ", "NE", "LT", "LE", "GT", "GE"]);
const LOGICAL_KEYWORDS = new Set<string>(["AND", "OR", "XOR"]);

function makeSpan(startOffset: number, endOffset: number, line: number, col: number): IdlSpan {
  return {
    startOffset,
    endOffset: Math.max(startOffset + 1, endOffset),
    line,
    col,
  };
}

function stripCommentFromLine(raw: string): { code: string; comment: string | null; commentCol: number } {
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote !== null) {
      if (ch === quote) {
        if (raw[i + 1] === quote) {
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ";") {
      return {
        code: raw.slice(0, i),
        comment: raw.slice(i),
        commentCol: i + 1,
      };
    }
  }
  return { code: raw, comment: null, commentCol: 0 };
}

function splitTopLevelAmpersands(code: string, baseOffset: number, line: number, baseCol: number): LogicalSegment[] {
  const segments: LogicalSegment[] = [];
  let quote: string | null = null;
  let segStart = 0;

  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!;
    if (quote !== null) {
      if (ch === quote) {
        if (code[i + 1] === quote) {
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "&") {
      const part = code.slice(segStart, i);
      const leadWs = part.search(/\S/);
      if (leadWs >= 0) {
        const trimmed = part.trimEnd();
        const startIdx = segStart + leadWs;
        segments.push({
          text: part.slice(leadWs, trimmed.length),
          startOffset: baseOffset + startIdx,
          endOffset: baseOffset + segStart + trimmed.length,
          line,
          col: baseCol + startIdx,
        });
      }
      segStart = i + 1;
    }
  }

  const tail = code.slice(segStart);
  const leadWs = tail.search(/\S/);
  if (leadWs >= 0) {
    const trimmed = tail.trimEnd();
    const startIdx = segStart + leadWs;
    segments.push({
      text: tail.slice(leadWs, trimmed.length),
      startOffset: baseOffset + startIdx,
      endOffset: baseOffset + segStart + trimmed.length,
      line,
      col: baseCol + startIdx,
    });
  }
  return segments;
}

function splitLogicalSegments(
  text: string,
  comments: IdlComment[],
  diagnostics: IdlParseDiagnostic[],
): LogicalSegment[] {
  const segments: LogicalSegment[] = [];
  const rawLines = text.split(/\r?\n/);

  let offset = 0;
  let pendingText = "";
  let pendingStartOffset = 0;
  let pendingEndOffset = 0;
  let pendingLine = 1;
  let pendingCol = 1;
  let continuing = false;

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i] ?? "";
    const lineNum = i + 1;
    const lineStartOffset = offset;
    const { code, comment, commentCol } = stripCommentFromLine(raw);

    if (comment !== null) {
      const cOffset = lineStartOffset + (commentCol - 1);
      comments.push({
        text: comment.slice(1).trim(),
        span: makeSpan(cOffset, lineStartOffset + raw.length, lineNum, commentCol),
      });
    }

    // Detect unclosed string literal on line
    let quote: string | null = null;
    for (let k = 0; k < code.length; k++) {
      const ch = code[k]!;
      if (quote !== null) {
        if (ch === quote) {
          if (code[k + 1] === quote) {
            k++;
          } else {
            quote = null;
          }
        }
      } else if (ch === "'" || ch === '"') {
        quote = ch;
      }
    }
    if (quote !== null) {
      diagnostics.push({
        code: IdlErrorCode.SYNTAX_ERROR.id,
        message: IdlErrorCode.SYNTAX_ERROR.message("unterminated string literal"),
        span: makeSpan(lineStartOffset, lineStartOffset + code.length, lineNum, 1),
      });
    }

    const trimmedRight = code.trimEnd();
    const hasContinuation = trimmedRight.endsWith("$") && quote === null;
    const effectiveCode = hasContinuation ? trimmedRight.slice(0, -1) : code;

    if (!continuing) {
      const leadWs = effectiveCode.search(/\S/);
      if (leadWs >= 0 || hasContinuation) {
        const startIdx = leadWs >= 0 ? leadWs : 0;
        pendingText = effectiveCode.slice(startIdx);
        pendingStartOffset = lineStartOffset + startIdx;
        pendingEndOffset = lineStartOffset + effectiveCode.length;
        pendingLine = lineNum;
        pendingCol = startIdx + 1;
        continuing = hasContinuation;
      }
    } else {
      pendingText += " " + effectiveCode.trimStart();
      pendingEndOffset = lineStartOffset + effectiveCode.length;
      continuing = hasContinuation;
    }

    if (!continuing && pendingText.length > 0) {
      if (pendingLine === lineNum) {
        for (const seg of splitTopLevelAmpersands(pendingText, pendingStartOffset, pendingLine, pendingCol)) {
          segments.push(seg);
        }
      } else {
        segments.push({
          text: pendingText.trim(),
          startOffset: pendingStartOffset,
          endOffset: pendingEndOffset,
          line: pendingLine,
          col: pendingCol,
        });
      }
      pendingText = "";
    }

    // Account for newline length (\r\n or \n)
    const afterLine = lineStartOffset + raw.length;
    if (text[afterLine] === "\r" && text[afterLine + 1] === "\n") {
      offset = afterLine + 2;
    } else if (text[afterLine] === "\n" || text[afterLine] === "\r") {
      offset = afterLine + 1;
    } else {
      offset = afterLine;
    }
  }

  if (pendingText.trim().length > 0) {
    segments.push({
      text: pendingText.trim(),
      startOffset: pendingStartOffset,
      endOffset: pendingEndOffset,
      line: pendingLine,
      col: pendingCol,
    });
  }

  return segments;
}

function tokenizeSegment(seg: LogicalSegment): Token[] {
  const tokens: Token[] = [];
  const src = seg.text;
  let i = 0;

  while (i < src.length) {
    const ch = src[i]!;
    if (ch === " " || ch === "\t") {
      i++;
      continue;
    }

    const startOffset = seg.startOffset + i;
    const col = seg.col + i;

    if (ch === "'" || ch === '"') {
      const q = ch;
      let j = i + 1;
      let value = "";
      while (j < src.length) {
        const c = src[j]!;
        if (c === q) {
          if (src[j + 1] === q) {
            value += q;
            j += 2;
            continue;
          }
          j++;
          break;
        }
        value += c;
        j++;
      }
      tokens.push({
        kind: "string",
        text: value,
        upper: value.toUpperCase(),
        startOffset,
        endOffset: seg.startOffset + j,
        line: seg.line,
        col,
      });
      i = j;
      continue;
    }

    if (/[0-9]/.test(ch) || (ch === "." && i + 1 < src.length && /[0-9]/.test(src[i + 1]!))) {
      const rest = src.slice(i);
      const numMatch = rest.match(/^(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/);
      if (numMatch) {
        const rawNum = numMatch[0];
        tokens.push({
          kind: "number",
          text: rawNum,
          upper: rawNum.toUpperCase(),
          startOffset,
          endOffset: startOffset + rawNum.length,
          line: seg.line,
          col,
        });
        i += rawNum.length;
        continue;
      }
    }

    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < src.length && /[A-Za-z0-9_$]/.test(src[j]!)) {
        j++;
      }
      const word = src.slice(i, j);
      tokens.push({
        kind: "ident",
        text: word,
        upper: word.toUpperCase(),
        startOffset,
        endOffset: seg.startOffset + j,
        line: seg.line,
        col,
      });
      i = j;
      continue;
    }

    if (ch === "#" && src[i + 1] === "#") {
      tokens.push({
        kind: "op",
        text: "##",
        upper: "##",
        startOffset,
        endOffset: startOffset + 2,
        line: seg.line,
        col,
      });
      i += 2;
      continue;
    }

    if (
      ch === "+" ||
      ch === "-" ||
      ch === "*" ||
      ch === "/" ||
      ch === "^" ||
      ch === "#" ||
      ch === "~" ||
      ch === "<" ||
      ch === ">" ||
      ch === "="
    ) {
      tokens.push({
        kind: "op",
        text: ch,
        upper: ch,
        startOffset,
        endOffset: startOffset + 1,
        line: seg.line,
        col,
      });
      i++;
      continue;
    }

    if (ch === "(" || ch === ")" || ch === "[" || ch === "]" || ch === "," || ch === ":" || ch === ".") {
      tokens.push({
        kind: "punct",
        text: ch,
        upper: ch,
        startOffset,
        endOffset: startOffset + 1,
        line: seg.line,
        col,
      });
      i++;
      continue;
    }

    tokens.push({
      kind: "punct",
      text: ch,
      upper: ch,
      startOffset,
      endOffset: startOffset + 1,
      line: seg.line,
      col,
    });
    i++;
  }

  tokens.push({
    kind: "eof",
    text: "",
    upper: "",
    startOffset: seg.endOffset,
    endOffset: seg.endOffset,
    line: seg.line,
    col: seg.col + seg.text.length,
  });

  return tokens;
}

class TokenCursor {
  private readonly tokens: Token[];
  private pos = 0;

  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  peek(offset = 0): Token {
    const idx = Math.min(this.pos + offset, this.tokens.length - 1);
    return this.tokens[idx]!;
  }

  advance(): Token {
    const cur = this.peek();
    if (this.pos < this.tokens.length - 1) {
      this.pos++;
    }
    return cur;
  }

  atEnd(): boolean {
    return this.peek().kind === "eof";
  }

  matchPunct(ch: string): boolean {
    const tok = this.peek();
    if (tok.kind === "punct" && tok.text === ch) {
      this.advance();
      return true;
    }
    return false;
  }

  matchOp(op: string): boolean {
    const tok = this.peek();
    if (tok.kind === "op" && tok.upper === op) {
      this.advance();
      return true;
    }
    return false;
  }

  matchKeyword(kw: string): boolean {
    const tok = this.peek();
    if (tok.kind === "ident" && tok.upper === kw) {
      this.advance();
      return true;
    }
    return false;
  }

  remainingText(): string {
    const rest = this.tokens.slice(this.pos, -1);
    return rest.map((t) => t.text).join(" ");
  }
}

function parseNumberToken(tok: Token): { value: number; isInt: boolean } {
  const normalized = tok.text.replace(/[dD]/g, "e");
  const value = Number(normalized);
  const isInt = !/[.eEdD]/.test(tok.text) && Number.isInteger(value);
  return { value: Number.isFinite(value) ? value : 0, isInt };
}

function parseExprFromCursor(cursor: TokenCursor, diagnostics: IdlParseDiagnostic[]): IdlExpr {
  return parseLogical(cursor, diagnostics);
}

function parseLogical(cursor: TokenCursor, diagnostics: IdlParseDiagnostic[]): IdlExpr {
  let left = parseRelational(cursor, diagnostics);
  while (cursor.peek().kind === "ident" && LOGICAL_KEYWORDS.has(cursor.peek().upper)) {
    const opTok = cursor.advance();
    const right = parseRelational(cursor, diagnostics);
    left = {
      kind: "binary",
      op: opTok.upper,
      left,
      right,
      span: makeSpan(
        left.span?.startOffset ?? opTok.startOffset,
        right.span?.endOffset ?? opTok.endOffset,
        opTok.line,
        opTok.col,
      ),
    };
  }
  return left;
}

function parseRelational(cursor: TokenCursor, diagnostics: IdlParseDiagnostic[]): IdlExpr {
  let left = parseAdditive(cursor, diagnostics);
  while (cursor.peek().kind === "ident" && RELATIONAL_KEYWORDS.has(cursor.peek().upper)) {
    const opTok = cursor.advance();
    const right = parseAdditive(cursor, diagnostics);
    left = {
      kind: "binary",
      op: opTok.upper,
      left,
      right,
      span: makeSpan(
        left.span?.startOffset ?? opTok.startOffset,
        right.span?.endOffset ?? opTok.endOffset,
        opTok.line,
        opTok.col,
      ),
    };
  }
  return left;
}

function parseAdditive(cursor: TokenCursor, diagnostics: IdlParseDiagnostic[]): IdlExpr {
  let left = parseMultiplicative(cursor, diagnostics);
  while (
    cursor.peek().kind === "op" &&
    (cursor.peek().text === "+" ||
      cursor.peek().text === "-" ||
      cursor.peek().text === "<" ||
      cursor.peek().text === ">")
  ) {
    const opTok = cursor.advance();
    const right = parseMultiplicative(cursor, diagnostics);
    left = {
      kind: "binary",
      op: opTok.text,
      left,
      right,
      span: makeSpan(
        left.span?.startOffset ?? opTok.startOffset,
        right.span?.endOffset ?? opTok.endOffset,
        opTok.line,
        opTok.col,
      ),
    };
  }
  return left;
}

function parseMultiplicative(cursor: TokenCursor, diagnostics: IdlParseDiagnostic[]): IdlExpr {
  let left = parseUnary(cursor, diagnostics);
  while (
    (cursor.peek().kind === "op" &&
      (cursor.peek().text === "*" ||
        cursor.peek().text === "/" ||
        cursor.peek().text === "#" ||
        cursor.peek().text === "##")) ||
    (cursor.peek().kind === "ident" && cursor.peek().upper === "MOD")
  ) {
    const opTok = cursor.advance();
    const right = parseUnary(cursor, diagnostics);
    left = {
      kind: "binary",
      op: opTok.upper,
      left,
      right,
      span: makeSpan(
        left.span?.startOffset ?? opTok.startOffset,
        right.span?.endOffset ?? opTok.endOffset,
        opTok.line,
        opTok.col,
      ),
    };
  }
  return left;
}

function parseUnary(cursor: TokenCursor, diagnostics: IdlParseDiagnostic[]): IdlExpr {
  const tok = cursor.peek();
  if (tok.kind === "op" && (tok.text === "+" || tok.text === "-" || tok.text === "~")) {
    cursor.advance();
    const operand = parseUnary(cursor, diagnostics);
    return {
      kind: "unary",
      op: tok.text,
      operand,
      span: makeSpan(tok.startOffset, operand.span?.endOffset ?? tok.endOffset, tok.line, tok.col),
    };
  }
  if (tok.kind === "ident" && tok.upper === "NOT") {
    cursor.advance();
    const operand = parseUnary(cursor, diagnostics);
    return {
      kind: "unary",
      op: "NOT",
      operand,
      span: makeSpan(tok.startOffset, operand.span?.endOffset ?? tok.endOffset, tok.line, tok.col),
    };
  }
  return parsePower(cursor, diagnostics);
}

function parsePower(cursor: TokenCursor, diagnostics: IdlParseDiagnostic[]): IdlExpr {
  const base = parsePostfix(cursor, diagnostics);
  if (cursor.peek().kind === "op" && cursor.peek().text === "^") {
    const opTok = cursor.advance();
    const exponent = parseUnary(cursor, diagnostics);
    return {
      kind: "binary",
      op: "^",
      left: base,
      right: exponent,
      span: makeSpan(
        base.span?.startOffset ?? opTok.startOffset,
        exponent.span?.endOffset ?? opTok.endOffset,
        opTok.line,
        opTok.col,
      ),
    };
  }
  return base;
}

function parseArgAndKeywordList(
  cursor: TokenCursor,
  diagnostics: IdlParseDiagnostic[],
  endPunct?: string,
): { args: IdlExpr[]; keywords: IdlKeywordArg[] } {
  const args: IdlExpr[] = [];
  const keywords: IdlKeywordArg[] = [];

  const isStop = (): boolean => {
    if (cursor.atEnd()) return true;
    if (endPunct !== undefined && cursor.peek().kind === "punct" && cursor.peek().text === endPunct) {
      return true;
    }
    return false;
  };

  while (!isStop()) {
    const cur = cursor.peek();
    // /FLAG keyword
    if (cur.kind === "op" && cur.text === "/" && cursor.peek(1).kind === "ident") {
      cursor.advance();
      const kwTok = cursor.advance();
      keywords.push({
        name: kwTok.text,
        span: makeSpan(cur.startOffset, kwTok.endOffset, cur.line, cur.col),
      });
    } else if (cur.kind === "ident" && cursor.peek(1).kind === "op" && cursor.peek(1).text === "=") {
      // KEY = expr
      const kwTok = cursor.advance();
      cursor.advance();
      const val = parseExprFromCursor(cursor, diagnostics);
      keywords.push({
        name: kwTok.text,
        value: val,
        span: makeSpan(kwTok.startOffset, val.span?.endOffset ?? kwTok.endOffset, kwTok.line, kwTok.col),
      });
    } else {
      args.push(parseExprFromCursor(cursor, diagnostics));
    }

    if (!cursor.matchPunct(",")) {
      break;
    }
  }

  return { args, keywords };
}

function parsePostfix(cursor: TokenCursor, diagnostics: IdlParseDiagnostic[]): IdlExpr {
  let expr = parsePrimary(cursor, diagnostics);

  while (!cursor.atEnd()) {
    if (cursor.peek().kind === "punct" && cursor.peek().text === "[") {
      const openTok = cursor.advance();
      const indices: IdlExpr[] = [];
      if (!cursor.matchPunct("]")) {
        while (!cursor.atEnd()) {
          if (cursor.peek().kind === "op" && cursor.peek().text === "*") {
            const starTok = cursor.advance();
            indices.push({
              kind: "ident",
              name: "*",
              span: makeSpan(starTok.startOffset, starTok.endOffset, starTok.line, starTok.col),
            });
          } else {
            indices.push(parseExprFromCursor(cursor, diagnostics));
          }
          if (!cursor.matchPunct(",")) break;
        }
        cursor.matchPunct("]");
      }
      expr = {
        kind: "index",
        target: expr,
        indices,
        span: makeSpan(
          expr.span?.startOffset ?? openTok.startOffset,
          cursor.peek().startOffset,
          openTok.line,
          openTok.col,
        ),
      };
      continue;
    }
    break;
  }

  return expr;
}

function parsePrimary(cursor: TokenCursor, diagnostics: IdlParseDiagnostic[]): IdlExpr {
  const tok = cursor.peek();

  if (tok.kind === "number") {
    cursor.advance();
    const { value, isInt } = parseNumberToken(tok);
    return {
      kind: "number",
      value,
      isInt,
      span: makeSpan(tok.startOffset, tok.endOffset, tok.line, tok.col),
    };
  }

  if (tok.kind === "string") {
    cursor.advance();
    return {
      kind: "string",
      value: tok.text,
      span: makeSpan(tok.startOffset, tok.endOffset, tok.line, tok.col),
    };
  }

  if (tok.kind === "punct" && tok.text === "(") {
    const open = cursor.advance();
    const inner = parseExprFromCursor(cursor, diagnostics);
    const closed = cursor.matchPunct(")");
    if (!closed) {
      diagnostics.push({
        code: IdlErrorCode.SYNTAX_ERROR.id,
        message: IdlErrorCode.SYNTAX_ERROR.message("expected closing ')' in expression"),
        span: makeSpan(open.startOffset, cursor.peek().endOffset, open.line, open.col),
      });
    }
    return {
      kind: "paren",
      expr: inner,
      span: makeSpan(open.startOffset, cursor.peek().startOffset, open.line, open.col),
    };
  }

  if (tok.kind === "punct" && tok.text === "[") {
    const open = cursor.advance();
    const elements: IdlExpr[] = [];
    if (!cursor.matchPunct("]")) {
      while (!cursor.atEnd()) {
        elements.push(parseExprFromCursor(cursor, diagnostics));
        if (!cursor.matchPunct(",")) break;
      }
      if (!cursor.matchPunct("]")) {
        diagnostics.push({
          code: IdlErrorCode.SYNTAX_ERROR.id,
          message: IdlErrorCode.SYNTAX_ERROR.message("expected closing ']' in array constructor"),
          span: makeSpan(open.startOffset, cursor.peek().endOffset, open.line, open.col),
        });
      }
    }
    return {
      kind: "array",
      elements,
      span: makeSpan(open.startOffset, cursor.peek().startOffset, open.line, open.col),
    };
  }

  if (tok.kind === "ident") {
    cursor.advance();
    if (cursor.peek().kind === "punct" && cursor.peek().text === "(") {
      cursor.advance();
      const { args, keywords } = parseArgAndKeywordList(cursor, diagnostics, ")");
      const closed = cursor.matchPunct(")");
      if (!closed) {
        diagnostics.push({
          code: IdlErrorCode.SYNTAX_ERROR.id,
          message: IdlErrorCode.SYNTAX_ERROR.message(`missing closing ')' in call to '${tok.text}'`),
          span: makeSpan(tok.startOffset, cursor.peek().endOffset, tok.line, tok.col),
        });
      }
      return {
        kind: "call",
        callee: tok.text,
        args,
        keywords,
        span: makeSpan(tok.startOffset, cursor.peek().startOffset, tok.line, tok.col),
      };
    }
    return {
      kind: "ident",
      name: tok.text,
      span: makeSpan(tok.startOffset, tok.endOffset, tok.line, tok.col),
    };
  }

  diagnostics.push({
    code: IdlErrorCode.SYNTAX_ERROR.id,
    message: IdlErrorCode.SYNTAX_ERROR.message(
      tok.kind === "eof" ? "unexpected end of expression" : `unexpected token '${tok.text}'`,
    ),
    span: makeSpan(tok.startOffset, tok.endOffset, tok.line, tok.col),
  });
  if (!cursor.atEnd()) {
    cursor.advance();
  }
  return {
    kind: "number",
    value: 0,
    isInt: false,
    span: makeSpan(tok.startOffset, tok.endOffset, tok.line, tok.col),
  };
}

function evalStaticDim(expr: IdlExpr): number | undefined {
  if (expr.kind === "number") return Math.trunc(expr.value);
  if (expr.kind === "paren") return evalStaticDim(expr.expr);
  if (expr.kind === "unary" && expr.op === "-") {
    const v = evalStaticDim(expr.operand);
    return v !== undefined ? -v : undefined;
  }
  return undefined;
}

function inferExprMeta(expr: IdlExpr): {
  valueKind: IdlValueKind;
  numericValue?: number | undefined;
  arrayDims?: number[] | undefined;
} {
  if (expr.kind === "number") {
    return { valueKind: expr.isInt ? "integer" : "real", numericValue: expr.value };
  }
  if (expr.kind === "string") {
    return { valueKind: "string" };
  }
  if (expr.kind === "array") {
    return { valueKind: "array", arrayDims: [expr.elements.length] };
  }
  if (expr.kind === "paren") {
    return inferExprMeta(expr.expr);
  }
  if (expr.kind === "unary" && expr.op === "-" && expr.operand.kind === "number") {
    return {
      valueKind: expr.operand.isInt ? "integer" : "real",
      numericValue: -expr.operand.value,
    };
  }
  if (expr.kind === "call") {
    const upper = expr.callee.toUpperCase();
    if (ARRAY_CONSTRUCTOR_TYPES.has(upper)) {
      const dims: number[] = [];
      for (const arg of expr.args) {
        const d = evalStaticDim(arg);
        if (d !== undefined) dims.push(d);
      }
      return { valueKind: "array", arrayDims: dims };
    }
  }
  return { valueKind: "real" };
}

interface OpenBlock {
  kind: "for" | "while" | "if-then" | "if-else";
  stmt: IdlStatement;
}

function parseSingleStatement(
  seg: LogicalSegment,
  diagnostics: IdlParseDiagnostic[],
): {
  stmt: IdlStatement | null;
  opensBlock?: "for" | "while" | "if-then" | undefined;
  isElse?: boolean | undefined;
  closesKind?: "for" | "while" | "if" | "any" | undefined;
} {
  const tokens = tokenizeSegment(seg);
  const cursor = new TokenCursor(tokens);
  const first = cursor.peek();

  if (first.kind === "eof") {
    return { stmt: null };
  }

  if (first.kind === "ident") {
    if (first.upper === "END") {
      return { stmt: null, closesKind: "any" };
    }
    if (first.upper === "ENDFOR") {
      return { stmt: null, closesKind: "for" };
    }
    if (first.upper === "ENDWHILE") {
      return { stmt: null, closesKind: "while" };
    }
    if (first.upper === "ENDIF" || first.upper === "ENDELSE") {
      return { stmt: null, closesKind: "if" };
    }
    if (first.upper === "ELSE") {
      cursor.advance();
      if (cursor.matchKeyword("BEGIN")) {
        return { stmt: null, isElse: true };
      }
      // Single-line ELSE stmt
      return { stmt: null, isElse: true };
    }

    if (first.upper === "COMMON") {
      cursor.advance();
      const blockTok = cursor.peek();
      if (blockTok.kind !== "ident") {
        diagnostics.push({
          code: IdlErrorCode.SYNTAX_ERROR.id,
          message: IdlErrorCode.SYNTAX_ERROR.message("expected COMMON block name"),
          span: makeSpan(seg.startOffset, seg.endOffset, seg.line, seg.col),
        });
        return { stmt: null };
      }
      cursor.advance();
      const vars: string[] = [];
      while (cursor.matchPunct(",")) {
        const v = cursor.peek();
        if (v.kind === "ident") {
          vars.push(v.text);
          cursor.advance();
        } else {
          break;
        }
      }
      return {
        stmt: {
          kind: "common",
          blockName: blockTok.text,
          variables: vars,
          span: makeSpan(seg.startOffset, seg.endOffset, seg.line, seg.col),
        },
      };
    }

    if (first.upper === "RETURN") {
      cursor.advance();
      let expr: IdlExpr | undefined;
      if (cursor.matchPunct(",")) {
        if (!cursor.atEnd()) {
          expr = parseExprFromCursor(cursor, diagnostics);
        }
      } else if (!cursor.atEnd()) {
        expr = parseExprFromCursor(cursor, diagnostics);
      }
      return {
        stmt: {
          kind: "return",
          expr,
          span: makeSpan(seg.startOffset, seg.endOffset, seg.line, seg.col),
        },
      };
    }

    if (first.upper === "FOR") {
      cursor.advance();
      const varTok = cursor.peek();
      if (varTok.kind !== "ident") {
        diagnostics.push({
          code: IdlErrorCode.SYNTAX_ERROR.id,
          message: IdlErrorCode.SYNTAX_ERROR.message("expected loop variable after FOR"),
          span: makeSpan(seg.startOffset, seg.endOffset, seg.line, seg.col),
        });
        return { stmt: null };
      }
      cursor.advance();
      if (!cursor.matchOp("=")) {
        diagnostics.push({
          code: IdlErrorCode.SYNTAX_ERROR.id,
          message: IdlErrorCode.SYNTAX_ERROR.message(`expected '=' after FOR variable '${varTok.text}'`),
          span: makeSpan(seg.startOffset, seg.endOffset, seg.line, seg.col),
        });
        return { stmt: null };
      }
      const startExpr = parseExprFromCursor(cursor, diagnostics);
      cursor.matchPunct(",");
      const endExpr = parseExprFromCursor(cursor, diagnostics);
      let stepExpr: IdlExpr | undefined;
      if (cursor.matchPunct(",")) {
        stepExpr = parseExprFromCursor(cursor, diagnostics);
      }
      cursor.matchKeyword("DO");
      const isBegin = cursor.matchKeyword("BEGIN");
      const body: IdlStatement[] = [];
      const closed = !isBegin;
      if (!isBegin && !cursor.atEnd()) {
        const inlineStart = cursor.peek().startOffset;
        const inlineSeg: LogicalSegment = {
          text: seg.text.slice(Math.max(0, inlineStart - seg.startOffset)),
          startOffset: inlineStart,
          endOffset: seg.endOffset,
          line: seg.line,
          col: cursor.peek().col,
        };
        const inlineParsed = parseSingleStatement(inlineSeg, diagnostics);
        if (inlineParsed.stmt) {
          body.push(inlineParsed.stmt);
        }
      }
      const forStmt: IdlStatement = {
        kind: "for",
        variable: varTok.text,
        start: startExpr,
        end: endExpr,
        step: stepExpr,
        body,
        closed,
        span: makeSpan(seg.startOffset, seg.endOffset, seg.line, seg.col),
      };
      return { stmt: forStmt, opensBlock: isBegin ? "for" : undefined };
    }

    if (first.upper === "WHILE") {
      cursor.advance();
      const cond = parseExprFromCursor(cursor, diagnostics);
      cursor.matchKeyword("DO");
      const isBegin = cursor.matchKeyword("BEGIN");
      const body: IdlStatement[] = [];
      const closed = !isBegin;
      if (!isBegin && !cursor.atEnd()) {
        const inlineStart = cursor.peek().startOffset;
        const inlineSeg: LogicalSegment = {
          text: seg.text.slice(Math.max(0, inlineStart - seg.startOffset)),
          startOffset: inlineStart,
          endOffset: seg.endOffset,
          line: seg.line,
          col: cursor.peek().col,
        };
        const inlineParsed = parseSingleStatement(inlineSeg, diagnostics);
        if (inlineParsed.stmt) {
          body.push(inlineParsed.stmt);
        }
      }
      return {
        stmt: {
          kind: "while",
          condition: cond,
          body,
          closed,
          span: makeSpan(seg.startOffset, seg.endOffset, seg.line, seg.col),
        },
        opensBlock: isBegin ? "while" : undefined,
      };
    }

    if (first.upper === "IF") {
      cursor.advance();
      const cond = parseExprFromCursor(cursor, diagnostics);
      cursor.matchKeyword("THEN");
      const isBegin = cursor.matchKeyword("BEGIN");
      const thenBody: IdlStatement[] = [];
      const elseBody: IdlStatement[] = [];
      if (!isBegin && !cursor.atEnd()) {
        const inlineStart = cursor.peek().startOffset;
        const inlineText = seg.text.slice(Math.max(0, inlineStart - seg.startOffset));
        // Split inline THEN ... ELSE ... if present at top level
        const elseMatch = inlineText.match(/\bELSE\b/i);
        if (elseMatch && elseMatch.index !== undefined) {
          const thenPart = inlineText.slice(0, elseMatch.index).trim();
          const elsePart = inlineText.slice(elseMatch.index + 4).trim();
          if (thenPart.length > 0) {
            const p1 = parseSingleStatement(
              {
                text: thenPart,
                startOffset: inlineStart,
                endOffset: inlineStart + thenPart.length,
                line: seg.line,
                col: cursor.peek().col,
              },
              diagnostics,
            );
            if (p1.stmt) thenBody.push(p1.stmt);
          }
          if (elsePart.length > 0) {
            const p2 = parseSingleStatement(
              {
                text: elsePart,
                startOffset: inlineStart + elseMatch.index + 4,
                endOffset: seg.endOffset,
                line: seg.line,
                col: cursor.peek().col + elseMatch.index + 4,
              },
              diagnostics,
            );
            if (p2.stmt) elseBody.push(p2.stmt);
          }
        } else {
          const p1 = parseSingleStatement(
            {
              text: inlineText,
              startOffset: inlineStart,
              endOffset: seg.endOffset,
              line: seg.line,
              col: cursor.peek().col,
            },
            diagnostics,
          );
          if (p1.stmt) thenBody.push(p1.stmt);
        }
      }
      return {
        stmt: {
          kind: "if",
          condition: cond,
          thenBody,
          elseBody,
          closed: !isBegin,
          span: makeSpan(seg.startOffset, seg.endOffset, seg.line, seg.col),
        },
        opensBlock: isBegin ? "if-then" : undefined,
      };
    }

    // Check assignment: ident [indices] = expr
    const lookahead1 = cursor.peek(1);
    if (lookahead1.kind === "op" && lookahead1.text === "=") {
      const targetTok = cursor.advance();
      cursor.advance(); // '='
      const eqIdx = seg.text.indexOf("=");
      const rawExpr = eqIdx >= 0 ? seg.text.slice(eqIdx + 1).trim() : cursor.remainingText();
      const expr = parseExprFromCursor(cursor, diagnostics);
      return {
        stmt: {
          kind: "assign",
          target: targetTok.text,
          rawTarget: targetTok.text,
          expr,
          rawExpr,
          span: makeSpan(seg.startOffset, seg.endOffset, seg.line, seg.col),
        },
      };
    }

    if (lookahead1.kind === "punct" && lookahead1.text === "[") {
      // Potentially indexed assignment: arr[i, j] = expr
      const targetTok = cursor.advance();
      cursor.advance(); // '['
      const indices: IdlExpr[] = [];
      if (!cursor.matchPunct("]")) {
        while (!cursor.atEnd()) {
          if (cursor.peek().kind === "op" && cursor.peek().text === "*") {
            const st = cursor.advance();
            indices.push({ kind: "ident", name: "*", span: makeSpan(st.startOffset, st.endOffset, st.line, st.col) });
          } else {
            indices.push(parseExprFromCursor(cursor, diagnostics));
          }
          if (!cursor.matchPunct(",")) break;
        }
        cursor.matchPunct("]");
      }
      if (cursor.matchOp("=")) {
        const eqIdx = seg.text.indexOf("=");
        const rawExpr = eqIdx >= 0 ? seg.text.slice(eqIdx + 1).trim() : cursor.remainingText();
        const expr = parseExprFromCursor(cursor, diagnostics);
        return {
          stmt: {
            kind: "assign",
            target: targetTok.text,
            rawTarget: seg.text.slice(0, Math.max(0, eqIdx)).trim(),
            indices,
            expr,
            rawExpr,
            span: makeSpan(seg.startOffset, seg.endOffset, seg.line, seg.col),
          },
        };
      }
      diagnostics.push({
        code: IdlErrorCode.SYNTAX_ERROR.id,
        message: IdlErrorCode.SYNTAX_ERROR.message(`expected '=' after indexed target '${targetTok.text}'`),
        span: makeSpan(seg.startOffset, seg.endOffset, seg.line, seg.col),
      });
      return { stmt: null };
    }

    // Procedure call: PROC_NAME [, arg1, arg2, /KW, KW=val]
    const calleeTok = cursor.advance();
    if (cursor.matchPunct(",") || cursor.atEnd()) {
      const { args, keywords } = cursor.atEnd()
        ? { args: [] as IdlExpr[], keywords: [] as IdlKeywordArg[] }
        : parseArgAndKeywordList(cursor, diagnostics);
      return {
        stmt: {
          kind: "proCall",
          callee: calleeTok.text,
          args,
          keywords,
          span: makeSpan(seg.startOffset, seg.endOffset, seg.line, seg.col),
        },
      };
    }
  }

  diagnostics.push({
    code: IdlErrorCode.SYNTAX_ERROR.id,
    message: IdlErrorCode.SYNTAX_ERROR.message(`unrecognized IDL statement '${seg.text}'`),
    span: makeSpan(seg.startOffset, seg.endOffset, seg.line, seg.col),
  });
  return { stmt: null };
}

function parseRoutineHeader(
  seg: LogicalSegment,
  kind: IdlRoutineKind,
  diagnostics: IdlParseDiagnostic[],
): IdlRoutineDef | null {
  const tokens = tokenizeSegment(seg);
  const cursor = new TokenCursor(tokens);
  cursor.advance(); // PRO or FUNCTION

  const nameTok = cursor.peek();
  if (nameTok.kind !== "ident") {
    diagnostics.push({
      code: IdlErrorCode.SYNTAX_ERROR.id,
      message: IdlErrorCode.SYNTAX_ERROR.message(`expected routine name after ${kind.toUpperCase()}`),
      span: makeSpan(seg.startOffset, seg.endOffset, seg.line, seg.col),
    });
    return null;
  }
  cursor.advance();

  const params: string[] = [];
  const keywords: string[] = [];

  while (cursor.matchPunct(",")) {
    const pTok = cursor.peek();
    if (pTok.kind !== "ident") break;
    cursor.advance();
    if (cursor.matchOp("=")) {
      keywords.push(pTok.text);
      const valTok = cursor.peek();
      if (valTok.kind === "ident") {
        params.push(valTok.text);
        cursor.advance();
      }
    } else {
      params.push(pTok.text);
    }
  }

  return {
    kind,
    name: nameTok.text,
    params,
    keywords,
    commons: [],
    body: [],
    closed: false,
    span: makeSpan(seg.startOffset, seg.endOffset, seg.line, seg.col),
  };
}

function recordStatementArtifacts(
  stmt: IdlStatement,
  variables: Map<string, IdlAssignmentInfo>,
  varKeyLookup: Map<string, string>,
  arrays: Map<string, IdlArrayAllocation>,
  commons: IdlCommonDecl[],
  routineCommons?: IdlCommonDecl[],
): void {
  if (stmt.kind === "common") {
    const decl: IdlCommonDecl = { blockName: stmt.blockName, variables: stmt.variables, span: stmt.span };
    commons.push(decl);
    if (routineCommons) routineCommons.push(decl);
    return;
  }

  if (stmt.kind === "assign") {
    const meta = inferExprMeta(stmt.expr);
    const lowerTarget = stmt.target.toLowerCase();
    const canonicalName = varKeyLookup.get(lowerTarget) ?? stmt.target;
    varKeyLookup.set(lowerTarget, canonicalName);

    variables.set(canonicalName, {
      name: canonicalName,
      expr: stmt.expr,
      rawExpr: stmt.rawExpr,
      valueKind: meta.valueKind,
      numericValue: meta.numericValue,
      arrayDims: meta.arrayDims,
      span: stmt.span,
    });

    if (stmt.expr.kind === "call") {
      const ctorUpper = stmt.expr.callee.toUpperCase();
      const elType = ARRAY_CONSTRUCTOR_TYPES.get(ctorUpper);
      if (elType !== undefined) {
        arrays.set(canonicalName, {
          name: canonicalName,
          dims: meta.arrayDims ?? [],
          elementType: elType,
          constructorName: ctorUpper,
          span: stmt.span,
        });
      }
    }
    return;
  }

  if (stmt.kind === "for" || stmt.kind === "while") {
    for (const child of stmt.body) {
      recordStatementArtifacts(child, variables, varKeyLookup, arrays, commons, routineCommons);
    }
    return;
  }

  if (stmt.kind === "if") {
    for (const child of stmt.thenBody) {
      recordStatementArtifacts(child, variables, varKeyLookup, arrays, commons, routineCommons);
    }
    for (const child of stmt.elseBody) {
      recordStatementArtifacts(child, variables, varKeyLookup, arrays, commons, routineCommons);
    }
  }
}

function appendStmtToScope(stmt: IdlStatement, blockStack: OpenBlock[], fallback: IdlStatement[]): void {
  const top = blockStack[blockStack.length - 1];
  if (!top) {
    fallback.push(stmt);
    return;
  }
  if ((top.kind === "for" && top.stmt.kind === "for") || (top.kind === "while" && top.stmt.kind === "while")) {
    top.stmt.body.push(stmt);
    return;
  }
  if (top.kind === "if-then" && top.stmt.kind === "if") {
    top.stmt.thenBody.push(stmt);
    return;
  }
  if (top.kind === "if-else" && top.stmt.kind === "if") {
    top.stmt.elseBody.push(stmt);
    return;
  }
  fallback.push(stmt);
}

/**
 * Parses an IDL (Interactive Data Language) `.pro` or `.idl` source buffer into an `IdlProgram`.
 */
export function parseIdl(text: string, uri: string = "sample.pro"): IdlProgram {
  const comments: IdlComment[] = [];
  const parseDiagnostics: IdlParseDiagnostic[] = [];
  const routines = new Map<string, IdlRoutineDef>();
  const routineOrder: IdlRoutineDef[] = [];
  const commons: IdlCommonDecl[] = [];
  const variables = new Map<string, IdlAssignmentInfo>();
  const varKeyLookup = new Map<string, string>();
  const arrays = new Map<string, IdlArrayAllocation>();
  const statements: IdlStatement[] = [];

  const segments = splitLogicalSegments(text, comments, parseDiagnostics);
  let activeRoutine: IdlRoutineDef | null = null;
  const blockStack: OpenBlock[] = [];
  let hasMainEnd = false;

  for (const seg of segments) {
    const headerMatch = seg.text.match(/^(PRO|FUNCTION)\b/i);
    if (headerMatch && headerMatch[1]) {
      const kind: IdlRoutineKind = headerMatch[1].toUpperCase() === "PRO" ? "pro" : "function";
      if (activeRoutine !== null) {
        parseDiagnostics.push({
          code: IdlErrorCode.UNCLOSED_BLOCK.id,
          message: IdlErrorCode.UNCLOSED_BLOCK.message(activeRoutine.kind.toUpperCase(), activeRoutine.name),
          span: activeRoutine.span,
        });
      }
      blockStack.length = 0;
      const routine = parseRoutineHeader(seg, kind, parseDiagnostics);
      if (routine) {
        routineOrder.push(routine);
        const key = routine.name.toLowerCase();
        if (!routines.has(key)) {
          routines.set(key, routine);
        }
        activeRoutine = routine;
      }
      continue;
    }

    const parsed = parseSingleStatement(seg, parseDiagnostics);

    if (parsed.isElse) {
      const top = blockStack[blockStack.length - 1];
      if (top && top.kind === "if-then") {
        top.kind = "if-else";
      }
      // Handle single-line `ELSE stmt` after `ENDIF ELSE stmt`
      const tokens = tokenizeSegment(seg);
      const elseIdx = tokens.findIndex((t) => t.kind === "ident" && t.upper === "ELSE");
      if (elseIdx >= 0 && tokens[elseIdx + 1]?.upper !== "BEGIN" && tokens[elseIdx + 1]?.kind !== "eof") {
        const afterElseStart = tokens[elseIdx + 1]!.startOffset;
        const inlineSeg: LogicalSegment = {
          text: seg.text.slice(Math.max(0, afterElseStart - seg.startOffset)),
          startOffset: afterElseStart,
          endOffset: seg.endOffset,
          line: seg.line,
          col: tokens[elseIdx + 1]!.col,
        };
        const inlineParsed = parseSingleStatement(inlineSeg, parseDiagnostics);
        if (inlineParsed.stmt) {
          const targetList = activeRoutine ? activeRoutine.body : statements;
          appendStmtToScope(inlineParsed.stmt, blockStack, targetList);
          recordStatementArtifacts(inlineParsed.stmt, variables, varKeyLookup, arrays, commons, activeRoutine?.commons);
        }
      }
      continue;
    }

    if (parsed.closesKind !== undefined) {
      const endSpan = makeSpan(seg.startOffset, seg.endOffset, seg.line, seg.col);
      if (blockStack.length > 0) {
        const top = blockStack[blockStack.length - 1]!;
        const matches =
          parsed.closesKind === "any" ||
          (parsed.closesKind === "for" && top.kind === "for") ||
          (parsed.closesKind === "while" && top.kind === "while") ||
          (parsed.closesKind === "if" && (top.kind === "if-then" || top.kind === "if-else"));
        if (matches) {
          blockStack.pop();
          if (top.stmt.kind === "for" || top.stmt.kind === "while" || top.stmt.kind === "if") {
            top.stmt.closed = true;
            top.stmt.endSpan = endSpan;
          }
          // Check for `ENDIF ELSE ...` on the same segment
          const elseMatch = seg.text.match(/\bENDIF\s+ELSE\b/i);
          if (elseMatch && elseMatch.index !== undefined && top.stmt.kind === "if") {
            const afterElse = seg.text.slice(elseMatch.index + elseMatch[0].length).trim();
            if (/^BEGIN\b/i.test(afterElse)) {
              blockStack.push({ kind: "if-else", stmt: top.stmt });
            } else if (afterElse.length > 0) {
              const inlineParsed = parseSingleStatement(
                {
                  text: afterElse,
                  startOffset: seg.startOffset + elseMatch.index + elseMatch[0].length,
                  endOffset: seg.endOffset,
                  line: seg.line,
                  col: seg.col + elseMatch.index + elseMatch[0].length,
                },
                parseDiagnostics,
              );
              if (inlineParsed.stmt) {
                top.stmt.elseBody.push(inlineParsed.stmt);
                recordStatementArtifacts(
                  inlineParsed.stmt,
                  variables,
                  varKeyLookup,
                  arrays,
                  commons,
                  activeRoutine?.commons,
                );
              }
            }
          }
          continue;
        }
      }

      if (parsed.closesKind === "any" && activeRoutine !== null) {
        activeRoutine.closed = true;
        activeRoutine.endSpan = endSpan;
        activeRoutine = null;
        continue;
      }

      if (parsed.closesKind === "any" && activeRoutine === null) {
        hasMainEnd = true;
        continue;
      }

      parseDiagnostics.push({
        code: IdlErrorCode.SYNTAX_ERROR.id,
        message: IdlErrorCode.SYNTAX_ERROR.message(`unexpected '${seg.text.trim()}' without matching opening block`),
        span: endSpan,
      });
      continue;
    }

    if (parsed.stmt !== null) {
      const targetList = activeRoutine ? activeRoutine.body : statements;
      appendStmtToScope(parsed.stmt, blockStack, targetList);
      recordStatementArtifacts(parsed.stmt, variables, varKeyLookup, arrays, commons, activeRoutine?.commons);
      if (parsed.opensBlock !== undefined) {
        blockStack.push({ kind: parsed.opensBlock, stmt: parsed.stmt });
      }
    }
  }

  for (const open of blockStack) {
    const label = open.kind === "for" ? "FOR" : open.kind === "while" ? "WHILE" : "IF";
    parseDiagnostics.push({
      code: IdlErrorCode.UNCLOSED_BLOCK.id,
      message: IdlErrorCode.UNCLOSED_BLOCK.message(label, label),
      span: open.stmt.span,
    });
  }

  if (activeRoutine !== null) {
    parseDiagnostics.push({
      code: IdlErrorCode.UNCLOSED_BLOCK.id,
      message: IdlErrorCode.UNCLOSED_BLOCK.message(activeRoutine.kind.toUpperCase(), activeRoutine.name),
      span: activeRoutine.span,
    });
  }

  const firstComment = comments.find((c) => c.text.length > 0)?.text;
  const firstRoutine = routineOrder[0]?.name;
  const baseFile = uri.split(/[\\/]/).pop() ?? "IDL Program";
  const title = firstComment ?? (firstRoutine !== undefined ? `IDL ${firstRoutine}` : baseFile);

  return {
    uri,
    title,
    routines,
    routineOrder,
    commons,
    variables,
    arrays,
    statements,
    comments,
    parseDiagnostics,
    hasMainEnd,
  };
}

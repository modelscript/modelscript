// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom recursive-descent & card-deck parser for GASP IV (Pritsker, 1974).
 */

import type {
  Gasp4Assignment,
  Gasp4BinaryOp,
  Gasp4CallStmt,
  Gasp4Comment,
  Gasp4Directive,
  Gasp4DirectiveKind,
  Gasp4Expr,
  Gasp4IfStmt,
  Gasp4ParameterDecl,
  Gasp4ParseDiagnostic,
  Gasp4Program,
  Gasp4Span,
  Gasp4StateArrayKind,
  Gasp4Subroutine,
  Gasp4SubroutineKind,
} from "../types.js";

interface ExprToken {
  kind: "number" | "ident" | "op" | "dotop" | "lparen" | "rparen" | "comma";
  value: string;
  offset: number;
  endOffset: number;
}

const STATE_ARRAYS = new Set<string>(["SS", "DD", "ATRIB", "SSL", "DDL"]);

function makeSpan(
  startOffset: number,
  endOffset: number,
  line: number,
  col: number,
  endLine: number = line,
  endCol?: number | undefined,
): Gasp4Span {
  const computedEndCol = endCol ?? col + Math.max(0, endOffset - startOffset);
  return {
    startOffset,
    endOffset,
    line,
    col,
    endLine,
    endCol: computedEndCol,
  };
}

function splitTopLevelComma(input: string, baseOffset: number): Array<{ text: string; offset: number }> {
  const parts: Array<{ text: string; offset: number }> = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (ch === "," && depth === 0) {
      parts.push({ text: input.slice(start, i), offset: baseOffset + start });
      start = i + 1;
    }
  }
  parts.push({ text: input.slice(start), offset: baseOffset + start });
  return parts;
}

function tokenizeExpr(
  text: string,
  baseOffset: number,
  line: number,
  baseCol: number,
  diagnostics: Gasp4ParseDiagnostic[],
): ExprToken[] {
  const tokens: ExprToken[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === " " || ch === "\t" || ch === "\r") {
      i++;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen", value: "(", offset: baseOffset + i, endOffset: baseOffset + i + 1 });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen", value: ")", offset: baseOffset + i, endOffset: baseOffset + i + 1 });
      i++;
      continue;
    }
    if (ch === ",") {
      tokens.push({ kind: "comma", value: ",", offset: baseOffset + i, endOffset: baseOffset + i + 1 });
      i++;
      continue;
    }
    if (ch === "*" && text[i + 1] === "*") {
      tokens.push({ kind: "op", value: "**", offset: baseOffset + i, endOffset: baseOffset + i + 2 });
      i += 2;
      continue;
    }
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/") {
      tokens.push({ kind: "op", value: ch, offset: baseOffset + i, endOffset: baseOffset + i + 1 });
      i++;
      continue;
    }
    if (ch === ".") {
      const rest = text.slice(i);
      const dotMatch = /^\.(EQ|NE|LT|LE|GT|GE|AND|OR|NOT)\./i.exec(rest);
      if (dotMatch) {
        const raw = dotMatch[0].toUpperCase();
        tokens.push({ kind: "dotop", value: raw, offset: baseOffset + i, endOffset: baseOffset + i + raw.length });
        i += raw.length;
        continue;
      }
      // Might be a leading-dot floating-point literal such as .5
      const numMatch = /^\.\d+(?:[eEdD][+-]?\d+)?/.exec(rest);
      if (numMatch) {
        const raw = numMatch[0];
        tokens.push({ kind: "number", value: raw, offset: baseOffset + i, endOffset: baseOffset + i + raw.length });
        i += raw.length;
        continue;
      }
      const col = baseCol + i;
      diagnostics.push({
        message: `Unexpected token '${ch}' in expression`,
        span: makeSpan(baseOffset + i, baseOffset + i + 1, line, col),
      });
      i++;
      continue;
    }
    if (ch >= "0" && ch <= "9") {
      const numMatch = /^(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/.exec(text.slice(i));
      if (numMatch) {
        const raw = numMatch[0];
        tokens.push({ kind: "number", value: raw, offset: baseOffset + i, endOffset: baseOffset + i + raw.length });
        i += raw.length;
        continue;
      }
    }
    if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_") {
      const idMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i));
      if (idMatch) {
        const raw = idMatch[0].toUpperCase();
        tokens.push({ kind: "ident", value: raw, offset: baseOffset + i, endOffset: baseOffset + i + raw.length });
        i += raw.length;
        continue;
      }
    }
    const col = baseCol + i;
    diagnostics.push({
      message: `Unexpected character '${ch}' in expression`,
      span: makeSpan(baseOffset + i, baseOffset + i + 1, line, col),
    });
    i++;
  }
  return tokens;
}

class ExprParser {
  private pos = 0;

  constructor(
    private readonly tokens: ExprToken[],
    private readonly line: number,
    private readonly lineStartOffset: number,
    private readonly diagnostics: Gasp4ParseDiagnostic[],
    private readonly fallbackSpan: Gasp4Span,
  ) {}

  private peek(): ExprToken | undefined {
    return this.tokens[this.pos];
  }

  private consume(): ExprToken | undefined {
    const tok = this.tokens[this.pos];
    if (tok) this.pos++;
    return tok;
  }

  private tokenSpan(tok: ExprToken): Gasp4Span {
    const col = tok.offset - this.lineStartOffset + 1;
    const endCol = tok.endOffset - this.lineStartOffset + 1;
    return makeSpan(tok.offset, tok.endOffset, this.line, col, this.line, endCol);
  }

  private spanFrom(startSpan: Gasp4Span, endSpan: Gasp4Span): Gasp4Span {
    return makeSpan(
      startSpan.startOffset,
      endSpan.endOffset,
      startSpan.line,
      startSpan.col,
      endSpan.endLine ?? endSpan.line,
      endSpan.endCol,
    );
  }

  parse(): Gasp4Expr {
    if (this.tokens.length === 0) {
      this.diagnostics.push({
        message: "Expected expression",
        span: this.fallbackSpan,
      });
      return { kind: "number", value: 0, span: this.fallbackSpan };
    }
    const expr = this.parseOr();
    const extra = this.peek();
    if (extra) {
      this.diagnostics.push({
        message: `Unexpected trailing token '${extra.value}' in expression`,
        span: this.tokenSpan(extra),
      });
    }
    return expr;
  }

  private parseOr(): Gasp4Expr {
    let left = this.parseAnd();
    while (this.peek()?.kind === "dotop" && this.peek()?.value === ".OR.") {
      this.consume();
      const right = this.parseAnd();
      left = { kind: "binary", op: ".OR.", left, right, span: this.spanFrom(left.span, right.span) };
    }
    return left;
  }

  private parseAnd(): Gasp4Expr {
    let left = this.parseNot();
    while (this.peek()?.kind === "dotop" && this.peek()?.value === ".AND.") {
      this.consume();
      const right = this.parseNot();
      left = { kind: "binary", op: ".AND.", left, right, span: this.spanFrom(left.span, right.span) };
    }
    return left;
  }

  private parseNot(): Gasp4Expr {
    const tok = this.peek();
    if (tok && tok.kind === "dotop" && tok.value === ".NOT.") {
      this.consume();
      const operand = this.parseNot();
      return {
        kind: "unary",
        op: ".NOT.",
        operand,
        span: this.spanFrom(this.tokenSpan(tok), operand.span),
      };
    }
    return this.parseRelational();
  }

  private parseRelational(): Gasp4Expr {
    let left = this.parseAddSub();
    const tok = this.peek();
    if (
      tok &&
      tok.kind === "dotop" &&
      (tok.value === ".EQ." ||
        tok.value === ".NE." ||
        tok.value === ".LT." ||
        tok.value === ".LE." ||
        tok.value === ".GT." ||
        tok.value === ".GE.")
    ) {
      this.consume();
      const right = this.parseAddSub();
      left = {
        kind: "binary",
        op: tok.value as Gasp4BinaryOp,
        left,
        right,
        span: this.spanFrom(left.span, right.span),
      };
    }
    return left;
  }

  private parseAddSub(): Gasp4Expr {
    let left = this.parseMulDiv();
    while (this.peek()?.kind === "op" && (this.peek()?.value === "+" || this.peek()?.value === "-")) {
      const opTok = this.consume()!;
      const right = this.parseMulDiv();
      left = {
        kind: "binary",
        op: opTok.value as "+" | "-",
        left,
        right,
        span: this.spanFrom(left.span, right.span),
      };
    }
    return left;
  }

  private parseMulDiv(): Gasp4Expr {
    let left = this.parseUnary();
    while (this.peek()?.kind === "op" && (this.peek()?.value === "*" || this.peek()?.value === "/")) {
      const opTok = this.consume()!;
      const right = this.parseUnary();
      left = {
        kind: "binary",
        op: opTok.value as "*" | "/",
        left,
        right,
        span: this.spanFrom(left.span, right.span),
      };
    }
    return left;
  }

  private parseUnary(): Gasp4Expr {
    const tok = this.peek();
    if (tok && tok.kind === "op" && (tok.value === "+" || tok.value === "-")) {
      this.consume();
      const operand = this.parseUnary();
      return {
        kind: "unary",
        op: tok.value,
        operand,
        span: this.spanFrom(this.tokenSpan(tok), operand.span),
      };
    }
    return this.parsePower();
  }

  private parsePower(): Gasp4Expr {
    const base = this.parsePrimary();
    if (this.peek()?.kind === "op" && this.peek()?.value === "**") {
      this.consume();
      const exponent = this.parseUnary();
      return {
        kind: "binary",
        op: "**",
        left: base,
        right: exponent,
        span: this.spanFrom(base.span, exponent.span),
      };
    }
    return base;
  }

  private parsePrimary(): Gasp4Expr {
    const tok = this.peek();
    if (!tok) {
      this.diagnostics.push({
        message: "Unexpected end of expression",
        span: this.fallbackSpan,
      });
      return { kind: "number", value: 0, span: this.fallbackSpan };
    }

    if (tok.kind === "number") {
      this.consume();
      const normalized = tok.value.replace(/[dD]/g, "e");
      const val = Number.parseFloat(normalized);
      return {
        kind: "number",
        value: Number.isFinite(val) ? val : 0,
        span: this.tokenSpan(tok),
      };
    }

    if (tok.kind === "lparen") {
      this.consume();
      const inner = this.parseOr();
      const close = this.peek();
      if (close?.kind === "rparen") {
        this.consume();
        return {
          ...inner,
          span: this.spanFrom(this.tokenSpan(tok), this.tokenSpan(close)),
        };
      }
      this.diagnostics.push({
        message: "Unclosed '(' in expression",
        span: this.tokenSpan(tok),
      });
      return inner;
    }

    if (tok.kind === "ident") {
      this.consume();
      const startSpan = this.tokenSpan(tok);
      if (this.peek()?.kind === "lparen") {
        this.consume();
        const args: Gasp4Expr[] = [];
        if (this.peek()?.kind !== "rparen") {
          while (this.pos < this.tokens.length) {
            args.push(this.parseOr());
            if (this.peek()?.kind === "comma") {
              this.consume();
              continue;
            }
            break;
          }
        }
        const close = this.peek();
        let endSpan = args.length > 0 ? args[args.length - 1]!.span : startSpan;
        if (close?.kind === "rparen") {
          this.consume();
          endSpan = this.tokenSpan(close);
        } else {
          this.diagnostics.push({
            message: `Missing closing ')' in call to '${tok.value}'`,
            span: startSpan,
          });
        }
        const fullSpan = this.spanFrom(startSpan, endSpan);
        if (STATE_ARRAYS.has(tok.value)) {
          if (args.length === 1 && args[0]!.kind === "number") {
            return {
              kind: "stateRef",
              array: tok.value as Gasp4StateArrayKind,
              index: args[0]!.value,
              span: fullSpan,
            };
          }
          if (
            args.length === 1 &&
            args[0]!.kind === "unary" &&
            args[0]!.op === "-" &&
            args[0]!.operand.kind === "number"
          ) {
            return {
              kind: "stateRef",
              array: tok.value as Gasp4StateArrayKind,
              index: -args[0]!.operand.value,
              span: fullSpan,
            };
          }
          this.diagnostics.push({
            message: `State array '${tok.value}' expects a single integer index`,
            span: fullSpan,
          });
        }
        return {
          kind: "call",
          callee: tok.value,
          args,
          span: fullSpan,
        };
      }
      return { kind: "ident", name: tok.value, span: startSpan };
    }

    this.consume();
    const span = this.tokenSpan(tok);
    this.diagnostics.push({
      message: `Unexpected token '${tok.value}' in expression`,
      span,
    });
    return { kind: "number", value: 0, span };
  }
}

function parseExpression(
  text: string,
  baseOffset: number,
  line: number,
  lineStartOffset: number,
  diagnostics: Gasp4ParseDiagnostic[],
): Gasp4Expr {
  const leadingSpaces = text.length - text.trimStart().length;
  const trimmed = text.trim();
  const startOffset = baseOffset + leadingSpaces;
  const endOffset = startOffset + trimmed.length;
  const col = startOffset - lineStartOffset + 1;
  const fallbackSpan = makeSpan(startOffset, endOffset, line, col);
  const tokens = tokenizeExpr(trimmed, startOffset, line, col, diagnostics);
  const parser = new ExprParser(tokens, line, lineStartOffset, diagnostics, fallbackSpan);
  return parser.parse();
}

function findTopLevelEquals(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (ch === "=" && depth === 0) return i;
  }
  return -1;
}

function findMatchingParen(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function classifySubroutine(name: string): Gasp4SubroutineKind {
  const upper = name.toUpperCase();
  if (upper === "STATE" || upper === "EVNTS" || upper === "SCOND") {
    return upper;
  }
  return "USER";
}

function parseCallStatement(
  body: string,
  baseOffset: number,
  line: number,
  lineStartOffset: number,
  subroutine: string | undefined,
  diagnostics: Gasp4ParseDiagnostic[],
): Gasp4CallStmt | null {
  const callMatch = /^CALL\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*\((.*)\))?$/i.exec(body);
  if (!callMatch) return null;
  const callee = callMatch[1]!.toUpperCase();
  const argsText = callMatch[2];
  const args: Gasp4Expr[] = [];
  if (argsText !== undefined && argsText.trim().length > 0) {
    const openPos = body.indexOf("(");
    const argParts = splitTopLevelComma(argsText, baseOffset + openPos + 1);
    for (const part of argParts) {
      if (part.text.trim().length > 0) {
        args.push(parseExpression(part.text, part.offset, line, lineStartOffset, diagnostics));
      }
    }
  }
  const col = baseOffset - lineStartOffset + 1;
  return {
    kind: "call",
    callee,
    args,
    subroutine,
    span: makeSpan(baseOffset, baseOffset + body.length, line, col),
  };
}

function parseAssignmentStatement(
  body: string,
  baseOffset: number,
  line: number,
  lineStartOffset: number,
  subroutine: string | undefined,
  diagnostics: Gasp4ParseDiagnostic[],
): Gasp4Assignment | null {
  const eqIdx = findTopLevelEquals(body);
  if (eqIdx === -1) return null;
  const lhsRaw = body.slice(0, eqIdx).trim();
  const rhsRaw = body.slice(eqIdx + 1);
  const rhsOffset = baseOffset + eqIdx + 1;
  const col = baseOffset - lineStartOffset + 1;
  const span = makeSpan(baseOffset, baseOffset + body.length, line, col);

  const stateMatch = /^(SS|DD|ATRIB|SSL|DDL)\s*\(\s*([+-]?\d+)\s*\)$/i.exec(lhsRaw);
  if (stateMatch) {
    const arrayKind = stateMatch[1]!.toUpperCase() as Gasp4StateArrayKind;
    const index = Number.parseInt(stateMatch[2]!, 10);
    const expr = parseExpression(rhsRaw, rhsOffset, line, lineStartOffset, diagnostics);
    return {
      kind: "assignment",
      targetKind: arrayKind,
      targetName: `${arrayKind}_${index}`,
      stateIndex: index,
      expr,
      subroutine,
      span,
    };
  }

  const varMatch = /^[A-Za-z_][A-Za-z0-9_]*$/.exec(lhsRaw);
  if (varMatch) {
    const expr = parseExpression(rhsRaw, rhsOffset, line, lineStartOffset, diagnostics);
    return {
      kind: "assignment",
      targetKind: "VAR",
      targetName: lhsRaw.toUpperCase(),
      expr,
      subroutine,
      span,
    };
  }

  diagnostics.push({
    message: `Invalid assignment target '${lhsRaw}'`,
    span,
  });
  return null;
}

/**
 * Parses a GASP IV simulation source deck into a typed `Gasp4Program` IR.
 */
export function parseGasp4(text: string, uri: string = "sample.gasp"): Gasp4Program {
  const subroutines: Gasp4Subroutine[] = [];
  const parameters = new Map<string, Gasp4ParameterDecl>();
  const parameterList: Gasp4ParameterDecl[] = [];
  const assignments: Gasp4Assignment[] = [];
  const directives: Gasp4Directive[] = [];
  const comments: Gasp4Comment[] = [];
  const parseDiagnostics: Gasp4ParseDiagnostic[] = [];
  let hasFin = false;
  let title: string | undefined;

  let currentSub: Gasp4Subroutine | null = null;

  const lines = text.split(/\r?\n/);
  let offset = 0;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const rawLine = lines[lineIdx]!;
    const lineNum = lineIdx + 1;
    const lineStartOffset = offset;
    // Advance offset across line + newline sequence in original text
    const afterLineOffset = offset + rawLine.length;
    let newlineLen = 0;
    if (afterLineOffset < text.length) {
      newlineLen = text[afterLineOffset] === "\r" && text[afterLineOffset + 1] === "\n" ? 2 : 1;
    }
    offset = afterLineOffset + newlineLen;

    // 1. Fixed-format column-1 'C' card comment or '*' / '!' comment
    const isCardComment = /^[cC](?:[ \t].*)?$/.test(rawLine);
    const trimmedStart = rawLine.trimStart();
    const leadingSpaces = rawLine.length - trimmedStart.length;
    const trimmed = trimmedStart.trimEnd();

    if (trimmed.length === 0) {
      continue;
    }

    if (isCardComment || trimmed.startsWith("*") || trimmed.startsWith("!")) {
      const commentStart = isCardComment ? lineStartOffset : lineStartOffset + leadingSpaces;
      const commentText = isCardComment ? rawLine.slice(1).trim() : trimmed.slice(1).trim();
      const span = makeSpan(
        commentStart,
        lineStartOffset + rawLine.length,
        lineNum,
        commentStart - lineStartOffset + 1,
      );
      comments.push({ text: commentText, span });
      if (title === undefined && commentText.length > 0) {
        title = commentText;
      }
      continue;
    }

    // Strip trailing inline '!' comments if present
    const bangIdx = trimmed.indexOf("!");
    const stmtRaw = (bangIdx >= 0 ? trimmed.slice(0, bangIdx) : trimmed).trimEnd();
    if (bangIdx >= 0) {
      const bangOffset = lineStartOffset + leadingSpaces + bangIdx;
      comments.push({
        text: trimmed.slice(bangIdx + 1).trim(),
        span: makeSpan(
          bangOffset,
          lineStartOffset + leadingSpaces + trimmed.length,
          lineNum,
          leadingSpaces + bangIdx + 1,
        ),
      });
    }

    if (stmtRaw.length === 0) continue;

    const stmtOffset = lineStartOffset + leadingSpaces;
    const stmtCol = leadingSpaces + 1;
    const stmtSpan = makeSpan(stmtOffset, stmtOffset + stmtRaw.length, lineNum, stmtCol);

    // 2. SUBROUTINE header
    const subMatch = /^SUBROUTINE\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*\(([^)]*)\))?\s*$/i.exec(stmtRaw);
    if (subMatch) {
      if (currentSub) {
        subroutines.push(currentSub);
      }
      const subName = subMatch[1]!.toUpperCase();
      const args =
        subMatch[2] !== undefined && subMatch[2].trim().length > 0
          ? subMatch[2]
              .split(",")
              .map((a) => a.trim().toUpperCase())
              .filter((a) => a.length > 0)
          : [];
      currentSub = {
        name: subName,
        kind: classifySubroutine(subName),
        args,
        statements: [],
        hasReturn: false,
        hasEnd: false,
        span: stmtSpan,
      };
      continue;
    }

    // 3. RETURN / END
    if (/^RETURN$/i.test(stmtRaw)) {
      const ctrl = { kind: "return" as const, subroutine: currentSub?.name, span: stmtSpan };
      if (currentSub) {
        currentSub.hasReturn = true;
        currentSub.statements.push(ctrl);
      }
      continue;
    }

    if (/^END$/i.test(stmtRaw)) {
      const ctrl = { kind: "end" as const, subroutine: currentSub?.name, span: stmtSpan };
      if (currentSub) {
        currentSub.hasEnd = true;
        currentSub.statements.push(ctrl);
        currentSub.span = makeSpan(
          currentSub.span.startOffset,
          stmtSpan.endOffset,
          currentSub.span.line,
          currentSub.span.col,
          stmtSpan.line,
          stmtSpan.endCol,
        );
        subroutines.push(currentSub);
        currentSub = null;
      } else {
        parseDiagnostics.push({
          message: "Unexpected END without an open SUBROUTINE",
          span: stmtSpan,
        });
      }
      continue;
    }

    // 4. FIN card
    if (/^FIN(?:\s*;)?$/i.test(stmtRaw)) {
      hasFin = true;
      directives.push({
        kind: "FIN",
        args: [],
        raw: stmtRaw,
        subroutine: currentSub?.name,
        span: stmtSpan,
      });
      continue;
    }

    // 5. PARAM declarations: PARAM TA = 1800.0, KHEAT = 0.08
    const paramMatch = /^(PARAM|PARAMETER)\b(.*)$/i.exec(stmtRaw);
    if (paramMatch) {
      const bodyOffset = stmtOffset + paramMatch[1]!.length;
      const body = paramMatch[2]!.trim();
      if (body.length === 0) {
        parseDiagnostics.push({
          message: "PARAM declaration requires at least one 'NAME = VALUE' item",
          span: stmtSpan,
        });
        continue;
      }
      const leadingBodySpaces = paramMatch[2]!.length - paramMatch[2]!.trimStart().length;
      const items = splitTopLevelComma(body, bodyOffset + leadingBodySpaces);
      for (const item of items) {
        const trimmedItem = item.text.trim();
        const itemLead = item.text.length - item.text.trimStart().length;
        const itemOffset = item.offset + itemLead;
        const itemCol = itemOffset - lineStartOffset + 1;
        const itemSpan = makeSpan(itemOffset, itemOffset + trimmedItem.length, lineNum, itemCol);
        const kv = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?)$/.exec(trimmedItem);
        if (!kv) {
          parseDiagnostics.push({
            message: `Malformed PARAM entry '${trimmedItem}'; expected 'NAME = NUMBER'`,
            span: itemSpan,
          });
          continue;
        }
        const name = kv[1]!.toUpperCase();
        const value = Number.parseFloat(kv[2]!.replace(/[dD]/g, "e"));
        const decl: Gasp4ParameterDecl = {
          name,
          value: Number.isFinite(value) ? value : 0,
          span: itemSpan,
          duplicate: parameters.has(name),
        };
        parameterList.push(decl);
        if (!parameters.has(name)) {
          parameters.set(name, decl);
        }
      }
      continue;
    }

    // 6. Control & statistical directives: GEN, STAT, HIST, TIMST
    const dirMatch = /^(GEN|STAT|HIST|TIMST)\b(.*)$/i.exec(stmtRaw);
    if (dirMatch) {
      const dirKind = dirMatch[1]!.toUpperCase() as Gasp4DirectiveKind;
      const rest = dirMatch[2]!.replace(/^[\s,]+/, "").trim();
      const args =
        rest.length > 0
          ? rest
              .split(",")
              .map((s) => s.trim())
              .filter((s) => s.length > 0)
          : [];
      const dir: Gasp4Directive = {
        kind: dirKind,
        args,
        raw: stmtRaw,
        subroutine: currentSub?.name,
        span: stmtSpan,
      };
      directives.push(dir);
      if (currentSub) {
        currentSub.statements.push(dir);
      }
      continue;
    }

    // 7. IF (<cond>) <action>
    if (/^IF\b/i.test(stmtRaw)) {
      const openIdx = stmtRaw.indexOf("(");
      if (openIdx === -1) {
        parseDiagnostics.push({
          message: "IF statement missing '(' around condition",
          span: stmtSpan,
        });
        continue;
      }
      const closeIdx = findMatchingParen(stmtRaw, openIdx);
      if (closeIdx === -1) {
        parseDiagnostics.push({
          message: "IF statement missing closing ')'",
          span: stmtSpan,
        });
        continue;
      }
      const condText = stmtRaw.slice(openIdx + 1, closeIdx);
      const condition = parseExpression(condText, stmtOffset + openIdx + 1, lineNum, lineStartOffset, parseDiagnostics);
      const afterRaw = stmtRaw.slice(closeIdx + 1);
      const afterLead = afterRaw.length - afterRaw.trimStart().length;
      const afterTrimmed = afterRaw.trim();
      const afterOffset = stmtOffset + closeIdx + 1 + afterLead;
      let thenAction: Gasp4CallStmt | Gasp4Assignment | null = null;
      if (afterTrimmed.length > 0) {
        if (/^CALL\b/i.test(afterTrimmed)) {
          thenAction = parseCallStatement(
            afterTrimmed,
            afterOffset,
            lineNum,
            lineStartOffset,
            currentSub?.name,
            parseDiagnostics,
          );
          if (!thenAction) {
            parseDiagnostics.push({
              message: `Malformed CALL action '${afterTrimmed}' in IF statement`,
              span: makeSpan(
                afterOffset,
                afterOffset + afterTrimmed.length,
                lineNum,
                afterOffset - lineStartOffset + 1,
              ),
            });
          }
        } else if (findTopLevelEquals(afterTrimmed) >= 0) {
          thenAction = parseAssignmentStatement(
            afterTrimmed,
            afterOffset,
            lineNum,
            lineStartOffset,
            currentSub?.name,
            parseDiagnostics,
          );
        } else {
          parseDiagnostics.push({
            message: `Unsupported action '${afterTrimmed}' in IF statement`,
            span: makeSpan(afterOffset, afterOffset + afterTrimmed.length, lineNum, afterOffset - lineStartOffset + 1),
          });
        }
      }
      const ifStmt: Gasp4IfStmt = {
        kind: "if",
        condition,
        thenAction,
        subroutine: currentSub?.name,
        span: stmtSpan,
      };
      if (currentSub) {
        currentSub.statements.push(ifStmt);
      }
      continue;
    }

    // 8. CALL statement
    if (/^CALL\b/i.test(stmtRaw)) {
      const callStmt = parseCallStatement(
        stmtRaw,
        stmtOffset,
        lineNum,
        lineStartOffset,
        currentSub?.name,
        parseDiagnostics,
      );
      if (callStmt) {
        if (currentSub) {
          currentSub.statements.push(callStmt);
        }
      } else {
        parseDiagnostics.push({
          message: `Malformed CALL statement '${stmtRaw}'`,
          span: stmtSpan,
        });
      }
      continue;
    }

    // 9. Assignment statement: SS(1) = ..., DD(1) = ..., VAR = ...
    if (findTopLevelEquals(stmtRaw) >= 0) {
      const assignStmt = parseAssignmentStatement(
        stmtRaw,
        stmtOffset,
        lineNum,
        lineStartOffset,
        currentSub?.name,
        parseDiagnostics,
      );
      if (assignStmt) {
        assignments.push(assignStmt);
        if (currentSub) {
          currentSub.statements.push(assignStmt);
        }
      }
      continue;
    }

    parseDiagnostics.push({
      message: `Unrecognized GASP IV statement '${stmtRaw}'`,
      span: stmtSpan,
    });
  }

  if (currentSub) {
    subroutines.push(currentSub);
  }

  return {
    uri,
    title,
    subroutines,
    parameters,
    parameterList,
    assignments,
    directives,
    comments,
    hasFin,
    parseDiagnostics,
  };
}

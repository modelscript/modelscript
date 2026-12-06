// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom Recursive-Descent Parser for Konrad Zuse's Plankalkul (1942-1945)
 * in linearized notation.
 *
 * Supports `P1 name(V0[:S1.16], ...) => R0[:S1.16] ... Fin` plan definitions,
 * `V`/`Z`/`R` variable roles, `S0`/`S1.n` type annotations, `=>` left-to-right
 * assignments, `(cond) -> stmt` guarded conditionals, `W` / `W(n) [ ... ]`
 * repetition constructs, and `#` / `;` comments.
 */

import path from "node:path";
import { PlankalkulErrorCode } from "../errors.js";
import type {
  PlankalkulAssignmentStmt,
  PlankalkulBinaryOp,
  PlankalkulBlockStmt,
  PlankalkulComment,
  PlankalkulExpr,
  PlankalkulFinStmt,
  PlankalkulGuardedStmt,
  PlankalkulLoopStmt,
  PlankalkulParseError,
  PlankalkulPlanDecl,
  PlankalkulProgram,
  PlankalkulSpan,
  PlankalkulStatement,
  PlankalkulType,
  PlankalkulUnaryOp,
  PlankalkulVarDecl,
  PlankalkulVarRole,
} from "../types.js";

type TokenKind = "planId" | "keyword" | "ident" | "number" | "assign" | "guard" | "op" | "punct" | "eof";

interface Token {
  kind: TokenKind;
  text: string;
  isInteger?: boolean | undefined;
  span: PlankalkulSpan;
}

const KEYWORDS = new Set<string>(["Fin", "W", "W0", "W1", "W2", "W3", "W4", "W5", "W6", "true", "false"]);

const WORD_OPS = new Set<string>(["and", "or", "xor", "not"]);

function makeSpan(
  startOffset: number,
  endOffset: number,
  line: number,
  col: number,
  endLine?: number,
  endCol?: number,
): PlankalkulSpan {
  return {
    startOffset,
    endOffset,
    line,
    col,
    endLine: endLine ?? line,
    endCol: endCol ?? col + Math.max(1, endOffset - startOffset),
  };
}

function mergeSpan(a: PlankalkulSpan, b: PlankalkulSpan): PlankalkulSpan {
  return {
    startOffset: a.startOffset,
    endOffset: b.endOffset,
    line: a.line,
    col: a.col,
    endLine: b.endLine ?? b.line,
    endCol: b.endCol ?? b.col,
  };
}

function classifyVarRole(name: string): { role: PlankalkulVarRole | "other"; index: number } {
  const m = /^([VZR])(\d+)(?:_\d+)?$/.exec(name);
  if (m && m[1] && m[2]) {
    return {
      role: m[1] as PlankalkulVarRole,
      index: Number.parseInt(m[2], 10),
    };
  }
  return { role: "other", index: -1 };
}

function parseTypeString(raw: string, span: PlankalkulSpan): PlankalkulType {
  const trimmed = raw.trim();
  if (trimmed === "S0") {
    return { kind: "bit", raw: trimmed, bitWidth: 1, span };
  }
  const sWord = /^S(\d+)\.(\d+)$/.exec(trimmed);
  if (sWord && sWord[1] && sWord[2]) {
    const bitWidth = Number.parseInt(sWord[2], 10);
    return { kind: "word", raw: trimmed, bitWidth, span };
  }
  const sSimple = /^S(\d+)$/.exec(trimmed);
  if (sSimple && sSimple[1]) {
    const dim = Number.parseInt(sSimple[1], 10);
    return { kind: dim === 0 ? "bit" : "word", raw: trimmed, bitWidth: dim === 0 ? 1 : dim, span };
  }
  const arrMatch = /^(\d+)\s*x\s*(.+)$/.exec(trimmed);
  if (arrMatch && arrMatch[1]) {
    return {
      kind: "array",
      raw: trimmed,
      elementCount: Number.parseInt(arrMatch[1], 10),
      span,
    };
  }
  if (/^(?:F|Real|real)$/.test(trimmed)) {
    return { kind: "real", raw: trimmed, span };
  }
  return { kind: "unknown", raw: trimmed, span };
}

function tokenize(source: string, comments: PlankalkulComment[], diagnostics: PlankalkulParseError[]): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  let col = 1;
  let bracketDepth = 0;
  let lineHasNonWsBeforeCursor = false;

  const advance = (count: number): void => {
    for (let k = 0; k < count && i < source.length; k++) {
      const ch = source[i];
      i++;
      if (ch === "\n") {
        line++;
        col = 1;
        lineHasNonWsBeforeCursor = false;
      } else {
        col++;
      }
    }
  };

  while (i < source.length) {
    const ch = source[i] ?? "";

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      advance(1);
      continue;
    }

    // `#` line comment
    if (ch === "#") {
      const startOffset = i;
      const startLine = line;
      const startCol = col;
      advance(1); // skip '#'
      const textStart = i;
      while (i < source.length && source[i] !== "\n" && source[i] !== "\r") {
        advance(1);
      }
      const commentText = source.slice(textStart, i).trim();
      comments.push({
        text: commentText,
        span: makeSpan(startOffset, i, startLine, startCol, line, col),
      });
      lineHasNonWsBeforeCursor = true;
      continue;
    }

    // `;` — statement separator inside `[ ... ]` or when followed by another statement,
    // otherwise line comment outside `[ ... ]`.
    if (ch === ";") {
      const restOfLineEnd = source.indexOf("\n", i + 1);
      const restOfLine = source.slice(i + 1, restOfLineEnd === -1 ? source.length : restOfLineEnd);
      const looksLikeStatement = /(?:=>|->|\bFin\b|\bP\d+(?:\.\d+)?\b)/.test(restOfLine);
      if (bracketDepth === 0 && (!lineHasNonWsBeforeCursor || !looksLikeStatement)) {
        const startOffset = i;
        const startLine = line;
        const startCol = col;
        advance(1);
        const textStart = i;
        while (i < source.length && source[i] !== "\n" && source[i] !== "\r") {
          advance(1);
        }
        const commentText = source.slice(textStart, i).trim();
        comments.push({
          text: commentText,
          span: makeSpan(startOffset, i, startLine, startCol, line, col),
        });
        lineHasNonWsBeforeCursor = true;
        continue;
      }
      const startOffset = i;
      const startLine = line;
      const startCol = col;
      advance(1);
      tokens.push({
        kind: "punct",
        text: ";",
        span: makeSpan(startOffset, i, startLine, startCol, line, col),
      });
      lineHasNonWsBeforeCursor = true;
      continue;
    }

    lineHasNonWsBeforeCursor = true;
    const startOffset = i;
    const startLine = line;
    const startCol = col;
    const two = source.slice(i, i + 2);

    if (two === "=>") {
      advance(2);
      tokens.push({
        kind: "assign",
        text: "=>",
        span: makeSpan(startOffset, i, startLine, startCol, line, col),
      });
      continue;
    }
    if (two === "->") {
      advance(2);
      tokens.push({
        kind: "guard",
        text: "->",
        span: makeSpan(startOffset, i, startLine, startCol, line, col),
      });
      continue;
    }
    if (
      two === "<=" ||
      two === ">=" ||
      two === "<>" ||
      two === "/=" ||
      two === "==" ||
      two === "!=" ||
      two === "**" ||
      two === "&&" ||
      two === "||"
    ) {
      advance(2);
      tokens.push({
        kind: "op",
        text: two,
        span: makeSpan(startOffset, i, startLine, startCol, line, col),
      });
      continue;
    }

    // Single-char operators
    if (
      ch === "+" ||
      ch === "-" ||
      ch === "*" ||
      ch === "/" ||
      ch === "%" ||
      ch === "^" ||
      ch === "<" ||
      ch === ">" ||
      ch === "=" ||
      ch === "&" ||
      ch === "|" ||
      ch === "!" ||
      ch === "~"
    ) {
      advance(1);
      tokens.push({
        kind: "op",
        text: ch,
        span: makeSpan(startOffset, i, startLine, startCol, line, col),
      });
      continue;
    }

    // Punctuation
    if (ch === "(" || ch === ")" || ch === "[" || ch === "]" || ch === "," || ch === ":" || ch === ".") {
      if (ch === "[") bracketDepth++;
      if (ch === "]" && bracketDepth > 0) bracketDepth--;
      advance(1);
      tokens.push({
        kind: "punct",
        text: ch,
        span: makeSpan(startOffset, i, startLine, startCol, line, col),
      });
      continue;
    }

    // Number literal
    if (/[0-9]/.test(ch)) {
      let isInteger = true;
      while (i < source.length && /[0-9]/.test(source[i] ?? "")) {
        advance(1);
      }
      if (source[i] === "." && /[0-9]/.test(source[i + 1] ?? "")) {
        isInteger = false;
        advance(1);
        while (i < source.length && /[0-9]/.test(source[i] ?? "")) {
          advance(1);
        }
      }
      if ((source[i] === "e" || source[i] === "E") && /[0-9+-]/.test(source[i + 1] ?? "")) {
        isInteger = false;
        advance(1);
        if (source[i] === "+" || source[i] === "-") {
          advance(1);
        }
        while (i < source.length && /[0-9]/.test(source[i] ?? "")) {
          advance(1);
        }
      }
      const raw = source.slice(startOffset, i);
      tokens.push({
        kind: "number",
        text: raw,
        isInteger,
        span: makeSpan(startOffset, i, startLine, startCol, line, col),
      });
      continue;
    }

    // Identifier / PlanId / Keyword
    if (/[A-Za-z_]/.test(ch)) {
      while (i < source.length && /[A-Za-z0-9_]/.test(source[i] ?? "")) {
        advance(1);
      }
      // Check PlanId with optional `.digits` (e.g. P1 or P1.2)
      let raw = source.slice(startOffset, i);
      if (/^P\d+$/.test(raw) && source[i] === "." && /[0-9]/.test(source[i + 1] ?? "")) {
        advance(1);
        while (i < source.length && /[0-9]/.test(source[i] ?? "")) {
          advance(1);
        }
        raw = source.slice(startOffset, i);
      }

      if (/^P\d+(?:\.\d+)?$/.test(raw)) {
        tokens.push({
          kind: "planId",
          text: raw,
          span: makeSpan(startOffset, i, startLine, startCol, line, col),
        });
      } else if (KEYWORDS.has(raw)) {
        tokens.push({
          kind: "keyword",
          text: raw,
          span: makeSpan(startOffset, i, startLine, startCol, line, col),
        });
      } else if (WORD_OPS.has(raw)) {
        tokens.push({
          kind: "op",
          text: raw,
          span: makeSpan(startOffset, i, startLine, startCol, line, col),
        });
      } else {
        tokens.push({
          kind: "ident",
          text: raw,
          span: makeSpan(startOffset, i, startLine, startCol, line, col),
        });
      }
      continue;
    }

    // Unrecognized character
    advance(1);
    const badSpan = makeSpan(startOffset, i, startLine, startCol, line, col);
    diagnostics.push({
      code: PlankalkulErrorCode.SYNTAX_ERROR.code,
      id: PlankalkulErrorCode.SYNTAX_ERROR.id,
      rule: PlankalkulErrorCode.SYNTAX_ERROR.rule,
      message: PlankalkulErrorCode.SYNTAX_ERROR.message(`unexpected character '${ch}'`),
      span: badSpan,
    });
  }

  tokens.push({
    kind: "eof",
    text: "",
    span: makeSpan(source.length, source.length, line, col, line, col),
  });
  return tokens;
}

class PlankalkulParser {
  private readonly source: string;
  private readonly tokens: Token[];
  private readonly diagnostics: PlankalkulParseError[];
  private pos = 0;

  constructor(source: string, tokens: Token[], diagnostics: PlankalkulParseError[]) {
    this.source = source;
    this.tokens = tokens;
    this.diagnostics = diagnostics;
  }

  private peek(offset = 0): Token {
    const idx = Math.min(this.pos + offset, this.tokens.length - 1);
    return this.tokens[idx] ?? this.tokens[this.tokens.length - 1]!;
  }

  private advance(): Token {
    const tok = this.peek();
    if (this.pos < this.tokens.length - 1) {
      this.pos++;
    }
    return tok;
  }

  private match(kind: TokenKind, text?: string): Token | null {
    const tok = this.peek();
    if (tok.kind !== kind) return null;
    if (text !== undefined && tok.text !== text) return null;
    return this.advance();
  }

  private addSyntaxError(detail: string, span: PlankalkulSpan): void {
    this.diagnostics.push({
      code: PlankalkulErrorCode.SYNTAX_ERROR.code,
      id: PlankalkulErrorCode.SYNTAX_ERROR.id,
      rule: PlankalkulErrorCode.SYNTAX_ERROR.rule,
      message: PlankalkulErrorCode.SYNTAX_ERROR.message(detail),
      span,
    });
  }

  parseProgram(uri: string): Omit<PlankalkulProgram, "comments" | "parseDiagnostics"> {
    const plans: PlankalkulPlanDecl[] = [];
    const looseStatements: PlankalkulStatement[] = [];
    const looseAssignments: PlankalkulAssignmentStmt[] = [];
    const looseLocals = new Map<string, PlankalkulVarDecl>();

    while (this.peek().kind !== "eof") {
      if (this.match("punct", ";")) {
        continue;
      }
      if (this.peek().kind === "planId") {
        plans.push(this.parsePlan());
      } else {
        const before = this.pos;
        const stmt = this.parseStatement(false, looseAssignments, looseLocals);
        if (stmt) {
          looseStatements.push(stmt);
        }
        if (this.pos === before && this.peek().kind !== "eof") {
          const stray = this.advance();
          this.addSyntaxError(`unexpected token '${stray.text}'`, stray.span);
        }
      }
    }

    if (looseStatements.length > 0 && plans.length === 0) {
      const firstSpan = looseStatements[0]!.span;
      const lastSpan = looseStatements[looseStatements.length - 1]!.span;
      plans.push({
        planId: "P1",
        name: deriveProgramName(uri),
        inputs: [],
        outputs: [],
        locals: Array.from(looseLocals.values()),
        statements: looseStatements,
        assignments: looseAssignments,
        hasFin: false,
        span: mergeSpan(firstSpan, lastSpan),
      });
    }

    const variables: PlankalkulVarDecl[] = [];
    const assignments: PlankalkulAssignmentStmt[] = [];
    for (const plan of plans) {
      variables.push(...plan.inputs, ...plan.outputs, ...plan.locals);
      assignments.push(...plan.assignments);
    }

    const programName = plans[0]?.name ?? deriveProgramName(uri);
    const totalSpan = makeSpan(0, this.source.length, 1, 1);

    return {
      name: programName,
      uri,
      plans,
      variables,
      assignments,
      span: totalSpan,
    };
  }

  private parsePlan(): PlankalkulPlanDecl {
    const planTok = this.advance();
    const planId = planTok.text;

    let name = planId;
    if (this.peek().kind === "ident") {
      name = this.advance().text;
    }

    const inputs: PlankalkulVarDecl[] = [];
    const outputs: PlankalkulVarDecl[] = [];
    const localsMap = new Map<string, PlankalkulVarDecl>();
    const statements: PlankalkulStatement[] = [];
    const assignments: PlankalkulAssignmentStmt[] = [];

    if (this.match("punct", "(")) {
      if (!this.match("punct", ")")) {
        while (this.peek().kind !== "eof" && this.peek().text !== ")") {
          const decl = this.parseTypedVar(true, false);
          if (decl) {
            inputs.push(decl);
          } else {
            const bad = this.advance();
            this.addSyntaxError(`expected parameter declaration, got '${bad.text}'`, bad.span);
          }
          if (!this.match("punct", ",")) {
            break;
          }
        }
        if (!this.match("punct", ")")) {
          this.addSyntaxError(`expected closing ')' in parameter list of '${name}'`, this.peek().span);
        }
      }
    } else {
      this.addSyntaxError(`expected '(' after plan '${name}'`, this.peek().span);
    }

    if (this.match("assign", "=>")) {
      if (this.match("punct", "(")) {
        while (this.peek().kind !== "eof" && this.peek().text !== ")") {
          const decl = this.parseTypedVar(false, true);
          if (decl) {
            outputs.push(decl);
          } else {
            const bad = this.advance();
            this.addSyntaxError(`expected result variable declaration, got '${bad.text}'`, bad.span);
          }
          if (!this.match("punct", ",")) {
            break;
          }
        }
        if (!this.match("punct", ")")) {
          this.addSyntaxError(`expected closing ')' in result list of '${name}'`, this.peek().span);
        }
      } else {
        const decl = this.parseTypedVar(false, true);
        if (decl) {
          outputs.push(decl);
        } else {
          this.addSyntaxError(`expected result variable after '=>' in '${name}'`, this.peek().span);
        }
      }
    }

    let hasFin = false;
    let endSpan = planTok.span;

    while (this.peek().kind !== "eof") {
      if (this.match("punct", ";")) {
        continue;
      }
      if (this.peek().kind === "keyword" && this.peek().text === "Fin") {
        const finTok = this.advance();
        hasFin = true;
        endSpan = finTok.span;
        break;
      }
      if (this.peek().kind === "planId") {
        break;
      }
      const before = this.pos;
      const stmt = this.parseStatement(false, assignments, localsMap);
      if (stmt) {
        statements.push(stmt);
        endSpan = stmt.span;
      }
      if (this.pos === before && this.peek().kind !== "eof") {
        const stray = this.advance();
        this.addSyntaxError(`unexpected token '${stray.text}' in plan '${name}'`, stray.span);
        endSpan = stray.span;
      }
    }

    if (!hasFin) {
      this.diagnostics.push({
        code: PlankalkulErrorCode.UNCLOSED_PLAN.code,
        id: PlankalkulErrorCode.UNCLOSED_PLAN.id,
        rule: PlankalkulErrorCode.UNCLOSED_PLAN.rule,
        message: PlankalkulErrorCode.UNCLOSED_PLAN.message(name),
        span: planTok.span,
      });
    }

    // Ensure outputs don't duplicate in localsMap; keep explicitly declared inputs/outputs separate
    for (const inp of inputs) localsMap.delete(inp.name);
    for (const out of outputs) localsMap.delete(out.name);

    return {
      planId,
      name,
      inputs,
      outputs,
      locals: Array.from(localsMap.values()),
      statements,
      assignments,
      hasFin,
      span: mergeSpan(planTok.span, endSpan),
    };
  }

  private parseTypedVar(isParameter: boolean, isResult: boolean): PlankalkulVarDecl | null {
    const tok = this.peek();
    if (tok.kind !== "ident") return null;
    this.advance();

    const { role, index } = classifyVarRole(tok.text);
    const resolvedRole: PlankalkulVarRole = role === "other" ? (isResult ? "R" : "V") : role;
    let typeAnnotation: PlankalkulType | undefined;
    let endSpan = tok.span;

    if (this.match("punct", "[")) {
      this.match("punct", ":");
      const typeStart = this.peek().span;
      const parts: string[] = [];
      while (this.peek().kind !== "eof" && this.peek().text !== "]") {
        const t = this.advance();
        parts.push(t.text);
        endSpan = t.span;
      }
      const closeBracket = this.match("punct", "]");
      if (closeBracket) {
        endSpan = closeBracket.span;
      } else {
        this.addSyntaxError(`unclosed type annotation '[' on '${tok.text}'`, this.peek().span);
      }
      const rawType = parts.join("");
      typeAnnotation = parseTypeString(rawType, mergeSpan(typeStart, endSpan));
    } else if (this.match("punct", ":")) {
      const typeStart = this.peek().span;
      const parts: string[] = [];
      if (this.peek().kind === "ident" || this.peek().kind === "number") {
        const t1 = this.advance();
        parts.push(t1.text);
        endSpan = t1.span;
        if (this.match("punct", ".") && this.peek().kind === "number") {
          const t2 = this.advance();
          parts.push(".", t2.text);
          endSpan = t2.span;
        }
      }
      const rawType = parts.join("");
      typeAnnotation = parseTypeString(rawType, mergeSpan(typeStart, endSpan));
    }

    return {
      name: tok.text,
      role: resolvedRole,
      index,
      typeAnnotation,
      isParameter,
      isResult,
      span: mergeSpan(tok.span, endSpan),
    };
  }

  private parseStatement(
    inLoop: boolean,
    assignments: PlankalkulAssignmentStmt[],
    localsMap: Map<string, PlankalkulVarDecl>,
    guard?: PlankalkulExpr,
  ): PlankalkulStatement | null {
    const tok = this.peek();
    if (tok.kind === "eof" || tok.text === "]" || tok.text === ";") {
      return null;
    }

    if (tok.kind === "keyword" && tok.text === "Fin") {
      const finTok = this.advance();
      const stmt: PlankalkulFinStmt = { kind: "fin", span: finTok.span };
      return stmt;
    }

    if (tok.kind === "keyword" && /^W[0-6]?$/.test(tok.text)) {
      return this.parseLoopStmt(assignments, localsMap);
    }

    if (tok.kind === "punct" && tok.text === "[") {
      return this.parseBlockStmt(inLoop, assignments, localsMap, guard);
    }

    const exprStartOffset = tok.span.startOffset;
    const expr = this.parseExpr();
    if (!expr) {
      return null;
    }

    if (this.match("guard", "->")) {
      const bodyStmt = this.parseStatement(inLoop, assignments, localsMap, expr);
      if (!bodyStmt) {
        this.addSyntaxError("expected statement after '->' guard", this.peek().span);
        return null;
      }
      const guarded: PlankalkulGuardedStmt = {
        kind: "guarded",
        condition: expr,
        body: bodyStmt,
        span: mergeSpan(tok.span, bodyStmt.span),
      };
      return guarded;
    }

    if (this.match("assign", "=>")) {
      const assignPrevOffset = this.tokens[this.pos - 1]!.span.startOffset;
      const rawExpr = this.source.slice(exprStartOffset, assignPrevOffset).trim();
      const targetTok = this.peek();
      if (targetTok.kind !== "ident") {
        this.addSyntaxError(`expected target variable after '=>', got '${targetTok.text}'`, targetTok.span);
        return null;
      }
      this.advance();

      let indices: PlankalkulExpr[] | undefined;
      let endSpan = targetTok.span;
      if (this.match("punct", "[")) {
        indices = [];
        while (this.peek().kind !== "eof" && this.peek().text !== "]") {
          const idxExpr = this.parseExpr();
          if (idxExpr) {
            indices.push(idxExpr);
          } else {
            break;
          }
          if (!this.match("punct", ",")) break;
        }
        const closeTok = this.match("punct", "]");
        if (closeTok) {
          endSpan = closeTok.span;
        } else {
          this.addSyntaxError(`expected closing ']' in subscript on '${targetTok.text}'`, this.peek().span);
        }
      }

      const { role, index } = classifyVarRole(targetTok.text);
      if (role === "Z" && !localsMap.has(targetTok.text)) {
        localsMap.set(targetTok.text, {
          name: targetTok.text,
          role: "Z",
          index,
          isParameter: false,
          isResult: false,
          span: targetTok.span,
        });
      }

      const assignStmt: PlankalkulAssignmentStmt = {
        kind: "assign",
        expr,
        rawExpr,
        target: targetTok.text,
        targetRole: role,
        indices,
        guard,
        inLoop,
        span: mergeSpan(tok.span, endSpan),
      };
      assignments.push(assignStmt);
      return assignStmt;
    }

    this.addSyntaxError("expected '=>' assignment or '->' guard after expression", this.peek().span);
    return null;
  }

  private parseLoopStmt(
    assignments: PlankalkulAssignmentStmt[],
    localsMap: Map<string, PlankalkulVarDecl>,
  ): PlankalkulLoopStmt {
    const wTok = this.advance();
    let countExpr: PlankalkulExpr | undefined;
    let endSpan = wTok.span;
    const body: PlankalkulStatement[] = [];

    // Only treat `(` as loop count `W(count)` when `(` is on the same line as `W`,
    // so bare `W` followed on the next line by `(cond) -> ...` stays unambiguous.
    if (this.peek().text === "(" && this.peek().span.line === wTok.span.line) {
      this.advance();
      const parsedCount = this.parseExpr();
      if (parsedCount) {
        countExpr = parsedCount;
      } else {
        this.addSyntaxError(`expected iteration bound inside '${wTok.text}(...)'`, this.peek().span);
      }
      const closeParen = this.match("punct", ")");
      if (closeParen) {
        endSpan = closeParen.span;
      } else {
        this.addSyntaxError(`expected ')' after '${wTok.text}' count`, this.peek().span);
      }
    }

    if (this.peek().text === "[") {
      const block = this.parseBlockStmt(true, assignments, localsMap);
      body.push(...block.statements);
      endSpan = block.span;
    } else if (
      countExpr !== undefined &&
      this.peek().kind !== "eof" &&
      this.peek().text !== "Fin" &&
      this.peek().span.line === wTok.span.line
    ) {
      const inlineStmt = this.parseStatement(true, assignments, localsMap);
      if (inlineStmt) {
        body.push(inlineStmt);
        endSpan = inlineStmt.span;
      }
    }

    return {
      kind: "loop",
      operator: wTok.text,
      countExpr,
      body,
      span: mergeSpan(wTok.span, endSpan),
    };
  }

  private parseBlockStmt(
    inLoop: boolean,
    assignments: PlankalkulAssignmentStmt[],
    localsMap: Map<string, PlankalkulVarDecl>,
    guard?: PlankalkulExpr,
  ): PlankalkulBlockStmt {
    const openTok = this.advance(); // '['
    const statements: PlankalkulStatement[] = [];
    let endSpan = openTok.span;

    while (this.peek().kind !== "eof" && this.peek().text !== "]") {
      if (this.match("punct", ";")) {
        continue;
      }
      const before = this.pos;
      const stmt = this.parseStatement(inLoop, assignments, localsMap, guard);
      if (stmt) {
        statements.push(stmt);
        endSpan = stmt.span;
      }
      if (this.pos === before && this.peek().kind !== "eof" && this.peek().text !== "]") {
        const stray = this.advance();
        this.addSyntaxError(`unexpected token '${stray.text}' inside block`, stray.span);
        endSpan = stray.span;
      }
    }

    const closeTok = this.match("punct", "]");
    if (closeTok) {
      endSpan = closeTok.span;
    } else {
      this.addSyntaxError("unclosed '[' block", this.peek().span);
    }

    return {
      kind: "block",
      statements,
      span: mergeSpan(openTok.span, endSpan),
    };
  }

  private parseExpr(): PlankalkulExpr | null {
    return this.parseOrExpr();
  }

  private parseOrExpr(): PlankalkulExpr | null {
    let left = this.parseAndExpr();
    if (!left) return null;

    while (
      this.peek().kind === "op" &&
      (this.peek().text === "|" || this.peek().text === "||" || this.peek().text === "or" || this.peek().text === "xor")
    ) {
      const opTok = this.advance();
      const right = this.parseAndExpr();
      if (!right) {
        this.addSyntaxError(`expected right operand after '${opTok.text}'`, opTok.span);
        break;
      }
      left = {
        kind: "binary",
        op: opTok.text as PlankalkulBinaryOp,
        left,
        right,
        span: mergeSpan(left.span ?? opTok.span, right.span ?? opTok.span),
      };
    }
    return left;
  }

  private parseAndExpr(): PlankalkulExpr | null {
    let left = this.parseRelExpr();
    if (!left) return null;

    while (
      this.peek().kind === "op" &&
      (this.peek().text === "&" || this.peek().text === "&&" || this.peek().text === "and")
    ) {
      const opTok = this.advance();
      const right = this.parseRelExpr();
      if (!right) {
        this.addSyntaxError(`expected right operand after '${opTok.text}'`, opTok.span);
        break;
      }
      left = {
        kind: "binary",
        op: opTok.text as PlankalkulBinaryOp,
        left,
        right,
        span: mergeSpan(left.span ?? opTok.span, right.span ?? opTok.span),
      };
    }
    return left;
  }

  private parseRelExpr(): PlankalkulExpr | null {
    let left = this.parseAddExpr();
    if (!left) return null;

    while (
      this.peek().kind === "op" &&
      (this.peek().text === "=" ||
        this.peek().text === "==" ||
        this.peek().text === "!=" ||
        this.peek().text === "<>" ||
        this.peek().text === "/=" ||
        this.peek().text === "<" ||
        this.peek().text === "<=" ||
        this.peek().text === ">" ||
        this.peek().text === ">=")
    ) {
      const opTok = this.advance();
      const right = this.parseAddExpr();
      if (!right) {
        this.addSyntaxError(`expected right operand after '${opTok.text}'`, opTok.span);
        break;
      }
      left = {
        kind: "binary",
        op: opTok.text as PlankalkulBinaryOp,
        left,
        right,
        span: mergeSpan(left.span ?? opTok.span, right.span ?? opTok.span),
      };
    }
    return left;
  }

  private parseAddExpr(): PlankalkulExpr | null {
    let left = this.parseMulExpr();
    if (!left) return null;

    while (this.peek().kind === "op" && (this.peek().text === "+" || this.peek().text === "-")) {
      const opTok = this.advance();
      const right = this.parseMulExpr();
      if (!right) {
        this.addSyntaxError(`expected right operand after '${opTok.text}'`, opTok.span);
        break;
      }
      left = {
        kind: "binary",
        op: opTok.text as PlankalkulBinaryOp,
        left,
        right,
        span: mergeSpan(left.span ?? opTok.span, right.span ?? opTok.span),
      };
    }
    return left;
  }

  private parseMulExpr(): PlankalkulExpr | null {
    let left = this.parsePowExpr();
    if (!left) return null;

    while (
      this.peek().kind === "op" &&
      (this.peek().text === "*" || this.peek().text === "/" || this.peek().text === "%")
    ) {
      const opTok = this.advance();
      const right = this.parsePowExpr();
      if (!right) {
        this.addSyntaxError(`expected right operand after '${opTok.text}'`, opTok.span);
        break;
      }
      left = {
        kind: "binary",
        op: opTok.text as PlankalkulBinaryOp,
        left,
        right,
        span: mergeSpan(left.span ?? opTok.span, right.span ?? opTok.span),
      };
    }
    return left;
  }

  private parsePowExpr(): PlankalkulExpr | null {
    const base = this.parseUnaryExpr();
    if (!base) return null;

    if (this.peek().kind === "op" && (this.peek().text === "^" || this.peek().text === "**")) {
      const opTok = this.advance();
      const exponent = this.parsePowExpr();
      if (!exponent) {
        this.addSyntaxError(`expected exponent after '${opTok.text}'`, opTok.span);
        return base;
      }
      return {
        kind: "binary",
        op: opTok.text as PlankalkulBinaryOp,
        left: base,
        right: exponent,
        span: mergeSpan(base.span ?? opTok.span, exponent.span ?? opTok.span),
      };
    }
    return base;
  }

  private parseUnaryExpr(): PlankalkulExpr | null {
    const tok = this.peek();
    if (
      tok.kind === "op" &&
      (tok.text === "+" || tok.text === "-" || tok.text === "!" || tok.text === "~" || tok.text === "not")
    ) {
      const opTok = this.advance();
      const operand = this.parseUnaryExpr();
      if (!operand) {
        this.addSyntaxError(`expected operand after unary '${opTok.text}'`, opTok.span);
        return null;
      }
      return {
        kind: "unary",
        op: opTok.text as PlankalkulUnaryOp,
        operand,
        span: mergeSpan(opTok.span, operand.span ?? opTok.span),
      };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): PlankalkulExpr | null {
    const tok = this.peek();

    if (tok.kind === "number") {
      this.advance();
      return {
        kind: "number",
        value: Number(tok.text),
        isInteger: tok.isInteger ?? true,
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

    if (tok.kind === "ident" || tok.kind === "planId") {
      this.advance();
      if (this.match("punct", "(")) {
        const args: PlankalkulExpr[] = [];
        let endSpan = tok.span;
        if (!this.match("punct", ")")) {
          while (this.peek().kind !== "eof" && this.peek().text !== ")") {
            const arg = this.parseExpr();
            if (arg) {
              args.push(arg);
            } else {
              break;
            }
            if (!this.match("punct", ",")) break;
          }
          const closeParen = this.match("punct", ")");
          if (closeParen) {
            endSpan = closeParen.span;
          } else {
            this.addSyntaxError(`expected ')' in call to '${tok.text}'`, this.peek().span);
          }
        }
        return {
          kind: "call",
          callee: tok.text,
          args,
          span: mergeSpan(tok.span, endSpan),
        };
      }

      if (this.match("punct", "[")) {
        const indices: PlankalkulExpr[] = [];
        let endSpan = tok.span;
        while (this.peek().kind !== "eof" && this.peek().text !== "]") {
          const idx = this.parseExpr();
          if (idx) {
            indices.push(idx);
          } else {
            break;
          }
          if (!this.match("punct", ",")) break;
        }
        const closeBracket = this.match("punct", "]");
        if (closeBracket) {
          endSpan = closeBracket.span;
        } else {
          this.addSyntaxError(`expected ']' after subscript on '${tok.text}'`, this.peek().span);
        }
        return {
          kind: "subscript",
          target: tok.text,
          indices,
          span: mergeSpan(tok.span, endSpan),
        };
      }

      return {
        kind: "ident",
        name: tok.text,
        span: tok.span,
      };
    }

    if (this.match("punct", "(")) {
      const inner = this.parseExpr();
      const closeParen = this.match("punct", ")");
      if (!closeParen) {
        this.addSyntaxError("expected closing ')' in parenthesized expression", this.peek().span);
      }
      if (inner) {
        return {
          ...inner,
          span: mergeSpan(tok.span, closeParen?.span ?? inner.span ?? tok.span),
        };
      }
      return null;
    }

    return null;
  }
}

function deriveProgramName(uri: string): string {
  const base = path.basename(uri || "sample.pk");
  const dotIdx = base.lastIndexOf(".");
  return dotIdx > 0 ? base.slice(0, dotIdx) : base;
}

/**
 * Parses linearized Plankalkul source text into a structured `PlankalkulProgram`.
 */
export function parsePlankalkul(text: string, uri: string = "sample.pk"): PlankalkulProgram {
  const comments: PlankalkulComment[] = [];
  const parseDiagnostics: PlankalkulParseError[] = [];
  const tokens = tokenize(text, comments, parseDiagnostics);
  const parser = new PlankalkulParser(text, tokens, parseDiagnostics);
  const base = parser.parseProgram(uri);

  return {
    ...base,
    comments,
    parseDiagnostics,
  };
}

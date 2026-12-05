// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Inline ACSL Contract & Termination Verifier for C and Fortran Routines.
 *
 * Extracts inline ACSL specification blocks from:
 *   - C block and line comments (`/*@ ... * /` and `//@ ...`)
 *   - Fortran directive comments (`!@ ...`)
 *
 * Supports:
 *   - `requires <expr>;`
 *   - `ensures <expr>;` (with `\result` and `\old(var)`)
 *   - `loop invariant <expr>;`
 *   - `assigns <var1>, <var2> | \nothing;`
 *   - `decreases <expr>;`
 *
 * Verifies:
 *   1. Frame conditions (`ACSL_ASSIGNS_VIOLATION`)
 *   2. Functional preconditions/postconditions & loop invariants via
 *      `ChcSystem`, `SpacerEngine`, `DpllTSolver`, and `CraigInterpolator`
 *      (`ACSL_ENSURES_VIOLATION`, `ACSL_LOOP_INVARIANT_VIOLATION`)
 *   3. Loop termination via ranking function non-negativity and strict decrease
 *      (`ACSL_TERMINATION_VIOLATION`)
 */

import {
  ChcSystem,
  CraigInterpolator,
  DpllTSolver,
  SpacerEngine,
  type LinearConstraint,
  type SmtProblem,
} from "@modelscript/formal";
import { Interval, type ExprNode, type NonlinearConstraint } from "@modelscript/runtime";
import { parseCScript, tokenizeC, type CExpr, type CStmt, type CToken } from "../ast.js";

// =============================================================================
// Public Types
// =============================================================================

export type AcslLanguage = "c" | "fortran";

export type AcslDiagnosticCode =
  | "ACSL_PARSE_ERROR"
  | "ACSL_ASSIGNS_VIOLATION"
  | "ACSL_ENSURES_VIOLATION"
  | "ACSL_LOOP_INVARIANT_VIOLATION"
  | "ACSL_TERMINATION_VIOLATION";

export interface AcslDiagnostic {
  code: AcslDiagnosticCode;
  severity: "error" | "warning";
  message: string;
  line: number;
  col: number;
  column: number;
  routineName?: string | undefined;
  counterexample?: Record<string, number> | undefined;
}

export interface AcslClause {
  raw: string;
  line: number;
  expr?: AcslBoolExpr | undefined;
  term?: AcslTerm | undefined;
}

export interface AcslAssignsClause {
  raw: string;
  line: number;
  isNothing: boolean;
  targets: string[];
}

export interface ParsedAcslContract {
  id: string;
  language: AcslLanguage;
  targetKind: "function" | "subroutine" | "loop" | "unknown";
  targetName: string;
  routineName?: string | undefined;
  line: number;
  endLine: number;
  targetLine: number;
  raw: string;
  requires: AcslClause[];
  ensures: AcslClause[];
  loopInvariants: AcslClause[];
  assigns: AcslAssignsClause[];
  decreases: AcslClause[];
  parseErrors: { message: string; line: number }[];
}

export interface AcslVerificationOptions {
  /** Maximum Spacer PDR frames / unrolling depth (default: 15). */
  maxSpacerFrames?: number | undefined;
}

export interface AcslVerificationResult {
  verified: boolean;
  contractsChecked: number;
  contracts: ParsedAcslContract[];
  diagnostics: AcslDiagnostic[];
}

// =============================================================================
// ACSL Expression AST & Parser
// =============================================================================

export type AcslTerm =
  | { kind: "number"; value: number }
  | { kind: "var"; name: string }
  | { kind: "result" }
  | { kind: "old"; varName: string }
  | { kind: "deref"; name: string }
  | { kind: "subscript"; array: string; index: AcslTerm }
  | { kind: "member"; object: string; field: string }
  | { kind: "neg"; child: AcslTerm }
  | { kind: "bin"; op: "+" | "-" | "*" | "/" | "%" | "^"; left: AcslTerm; right: AcslTerm }
  | { kind: "call"; fn: string; args: AcslTerm[] };

export type AcslBoolExpr =
  | { kind: "bool"; value: boolean }
  | { kind: "rel"; op: "==" | "!=" | "<" | "<=" | ">" | ">="; left: AcslTerm; right: AcslTerm }
  | { kind: "not"; child: AcslBoolExpr }
  | { kind: "and"; left: AcslBoolExpr; right: AcslBoolExpr }
  | { kind: "or"; left: AcslBoolExpr; right: AcslBoolExpr }
  | { kind: "implies"; left: AcslBoolExpr; right: AcslBoolExpr }
  | { kind: "iff"; left: AcslBoolExpr; right: AcslBoolExpr };

type AcslExprTokKind = "num" | "ident" | "special" | "op" | "lparen" | "rparen" | "lbrack" | "rbrack" | "comma" | "eof";

interface AcslExprTok {
  kind: AcslExprTokKind;
  text: string;
  numVal?: number;
}

function tokenizeAcslExpr(input: string): AcslExprTok[] {
  const toks: AcslExprTok[] = [];
  let i = 0;
  const n = input.length;

  while (i < n) {
    const ch = input[i] ?? "";
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }

    // Backslash ACSL specials: \result, \old, \true, \false, \nothing
    if (ch === "\\") {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(input[j] ?? "")) j++;
      toks.push({ kind: "special", text: input.slice(i, j) });
      i = j;
      continue;
    }

    // Fortran dotted logical/relational operators and booleans
    if (ch === ".") {
      const rest = input.slice(i);
      const dotMatch = rest.match(/^\.(TRUE|FALSE|EQ|NE|LT|LE|GT|GE|AND|OR|NOT)\./i);
      if (dotMatch) {
        const kw = (dotMatch[1] ?? "").toUpperCase();
        const opMap: Record<string, string> = {
          TRUE: "\\true",
          FALSE: "\\false",
          EQ: "==",
          NE: "!=",
          LT: "<",
          LE: "<=",
          GT: ">",
          GE: ">=",
          AND: "&&",
          OR: "||",
          NOT: "!",
        };
        const mapped = opMap[kw] ?? kw;
        if (kw === "TRUE" || kw === "FALSE") {
          toks.push({ kind: "special", text: mapped });
        } else {
          toks.push({ kind: "op", text: mapped });
        }
        i += (dotMatch[0] ?? "").length;
        continue;
      }
    }

    // Numbers
    if (/[0-9]/.test(ch) || (ch === "." && i + 1 < n && /[0-9]/.test(input[i + 1] ?? ""))) {
      const m = input.slice(i).match(/^(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/);
      if (m) {
        const raw = m[0];
        toks.push({ kind: "num", text: raw, numVal: Number(raw.replace(/[dD]/, "e")) });
        i += raw.length;
        continue;
      }
    }

    // Identifiers
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(input[j] ?? "")) j++;
      const ident = input.slice(i, j);
      if (ident === "true") {
        toks.push({ kind: "special", text: "\\true" });
      } else if (ident === "false") {
        toks.push({ kind: "special", text: "\\false" });
      } else {
        toks.push({ kind: "ident", text: ident });
      }
      i = j;
      continue;
    }

    if (ch === "(") {
      toks.push({ kind: "lparen", text: "(" });
      i++;
      continue;
    }
    if (ch === ")") {
      toks.push({ kind: "rparen", text: ")" });
      i++;
      continue;
    }
    if (ch === "[") {
      toks.push({ kind: "lbrack", text: "[" });
      i++;
      continue;
    }
    if (ch === "]") {
      toks.push({ kind: "rbrack", text: "]" });
      i++;
      continue;
    }
    if (ch === ",") {
      toks.push({ kind: "comma", text: "," });
      i++;
      continue;
    }

    // Multi-char operators
    const four = input.slice(i, i + 4);
    if (four === "<==>") {
      toks.push({ kind: "op", text: "<==>" });
      i += 4;
      continue;
    }
    const three = input.slice(i, i + 3);
    if (three === "==>") {
      toks.push({ kind: "op", text: "==>" });
      i += 3;
      continue;
    }
    const two = input.slice(i, i + 2);
    if (["==", "!=", "/=", "<=", ">=", "&&", "||", "**", "->"].includes(two)) {
      toks.push({ kind: "op", text: two === "/=" ? "!=" : two === "**" ? "^" : two });
      i += 2;
      continue;
    }

    if (["+", "-", "*", "/", "%", "^", "<", ">", "!", "."].includes(ch)) {
      toks.push({ kind: "op", text: ch });
      i++;
      continue;
    }

    // Unknown char
    throw new Error(`Unexpected character '${ch}' in ACSL expression`);
  }

  toks.push({ kind: "eof", text: "" });
  return toks;
}

class AcslExprParser {
  private pos = 0;
  private readonly toks: AcslExprTok[];
  private readonly normalizeCase: boolean;

  constructor(input: string, normalizeCase: boolean) {
    this.toks = tokenizeAcslExpr(input);
    this.normalizeCase = normalizeCase;
  }

  private normIdent(name: string): string {
    return this.normalizeCase ? name.toLowerCase() : name;
  }

  private peek(offset = 0): AcslExprTok {
    return this.toks[this.pos + offset] ?? { kind: "eof", text: "" };
  }

  private consume(): AcslExprTok {
    const t = this.peek();
    if (this.pos < this.toks.length - 1) this.pos++;
    return t;
  }

  parseBool(): AcslBoolExpr {
    const expr = this.parseIff();
    if (this.peek().kind !== "eof") {
      throw new Error(`Unexpected token '${this.peek().text}' in ACSL predicate`);
    }
    return expr;
  }

  parseTermOnly(): AcslTerm {
    const t = this.parseAdditive();
    if (this.peek().kind !== "eof") {
      throw new Error(`Unexpected token '${this.peek().text}' in ACSL term`);
    }
    return t;
  }

  private parseIff(): AcslBoolExpr {
    let left = this.parseImplies();
    while (this.peek().kind === "op" && this.peek().text === "<==>") {
      this.consume();
      const right = this.parseImplies();
      left = { kind: "iff", left, right };
    }
    return left;
  }

  private parseImplies(): AcslBoolExpr {
    const left = this.parseOr();
    if (this.peek().kind === "op" && this.peek().text === "==>") {
      this.consume();
      const right = this.parseImplies();
      return { kind: "implies", left, right };
    }
    return left;
  }

  private parseOr(): AcslBoolExpr {
    let left = this.parseAnd();
    while (this.peek().kind === "op" && this.peek().text === "||") {
      this.consume();
      const right = this.parseAnd();
      left = { kind: "or", left, right };
    }
    return left;
  }

  private parseAnd(): AcslBoolExpr {
    let left = this.parseNot();
    while (this.peek().kind === "op" && this.peek().text === "&&") {
      this.consume();
      const right = this.parseNot();
      left = { kind: "and", left, right };
    }
    return left;
  }

  private parseNot(): AcslBoolExpr {
    if (this.peek().kind === "op" && this.peek().text === "!") {
      this.consume();
      return { kind: "not", child: this.parseNot() };
    }
    return this.parsePrimaryBool();
  }

  private parsePrimaryBool(): AcslBoolExpr {
    const tok = this.peek();
    if (tok.kind === "special" && (tok.text === "\\true" || tok.text === "\\false")) {
      this.consume();
      return { kind: "bool", value: tok.text === "\\true" };
    }

    // Check if parenthesized boolean expression (look ahead or try boolean parse)
    if (tok.kind === "lparen") {
      const saved = this.pos;
      try {
        this.consume(); // '('
        const inner = this.parseIff();
        if (this.peek().kind === "rparen") {
          this.consume();
          const next = this.peek();
          // If followed by binary logical op or EOF or rparen, it was a parenthesized bool
          if (
            next.kind === "eof" ||
            next.kind === "rparen" ||
            (next.kind === "op" && ["&&", "||", "==>", "<==>"].includes(next.text))
          ) {
            return inner;
          }
        }
      } catch {
        // Fall through to relational term parsing
      }
      this.pos = saved;
    }

    const first = this.parseAdditive();
    const relOps = new Set(["==", "!=", "<", "<=", ">", ">="]);
    if (this.peek().kind === "op" && relOps.has(this.peek().text)) {
      const firstOp = this.consume().text as "==" | "!=" | "<" | "<=" | ">" | ">=";
      let prevTerm = this.parseAdditive();
      let acc: AcslBoolExpr = { kind: "rel", op: firstOp, left: first, right: prevTerm };
      // Support chained comparisons: e.g. 0 <= i <= n
      while (this.peek().kind === "op" && relOps.has(this.peek().text)) {
        const nextOp = this.consume().text as "==" | "!=" | "<" | "<=" | ">" | ">=";
        const nextTerm = this.parseAdditive();
        acc = { kind: "and", left: acc, right: { kind: "rel", op: nextOp, left: prevTerm, right: nextTerm } };
        prevTerm = nextTerm;
      }
      return acc;
    }

    // Bare arithmetic term in boolean position means `term != 0`
    return { kind: "rel", op: "!=", left: first, right: { kind: "number", value: 0 } };
  }

  private parseAdditive(): AcslTerm {
    let left = this.parseMultiplicative();
    while (this.peek().kind === "op" && (this.peek().text === "+" || this.peek().text === "-")) {
      const op = this.consume().text as "+" | "-";
      const right = this.parseMultiplicative();
      left = { kind: "bin", op, left, right };
    }
    return left;
  }

  private parseMultiplicative(): AcslTerm {
    let left = this.parseUnary();
    while (
      this.peek().kind === "op" &&
      (this.peek().text === "*" || this.peek().text === "/" || this.peek().text === "%")
    ) {
      const op = this.consume().text as "*" | "/" | "%";
      const right = this.parseUnary();
      left = { kind: "bin", op, left, right };
    }
    return left;
  }

  private parseUnary(): AcslTerm {
    const tok = this.peek();
    if (tok.kind === "op" && tok.text === "-") {
      this.consume();
      const child = this.parseUnary();
      if (child.kind === "number") return { kind: "number", value: -child.value };
      return { kind: "neg", child };
    }
    if (tok.kind === "op" && tok.text === "+") {
      this.consume();
      return this.parseUnary();
    }
    if (tok.kind === "op" && tok.text === "*") {
      this.consume();
      const inner = this.parseUnary();
      if (inner.kind === "var") {
        return { kind: "deref", name: inner.name };
      }
      return inner;
    }
    return this.parsePower();
  }

  private parsePower(): AcslTerm {
    const left = this.parsePostfix();
    if (this.peek().kind === "op" && this.peek().text === "^") {
      this.consume();
      const right = this.parseUnary();
      return { kind: "bin", op: "^", left, right };
    }
    return left;
  }

  private parsePostfix(): AcslTerm {
    let base = this.parsePrimaryTerm();
    while (true) {
      if (this.peek().kind === "lbrack" && base.kind === "var") {
        this.consume();
        const index = this.parseAdditive();
        if (this.peek().kind === "rbrack") this.consume();
        base = { kind: "subscript", array: base.name, index };
        continue;
      }
      if (this.peek().kind === "op" && (this.peek().text === "." || this.peek().text === "->") && base.kind === "var") {
        this.consume();
        const fieldTok = this.peek();
        if (fieldTok.kind === "ident") {
          this.consume();
          base = { kind: "member", object: base.name, field: this.normIdent(fieldTok.text) };
          continue;
        }
      }
      break;
    }
    return base;
  }

  private parsePrimaryTerm(): AcslTerm {
    const tok = this.peek();
    if (tok.kind === "num") {
      this.consume();
      return { kind: "number", value: tok.numVal ?? 0 };
    }
    if (tok.kind === "special") {
      this.consume();
      if (tok.text === "\\result") {
        return { kind: "result" };
      }
      if (tok.text === "\\old") {
        if (this.peek().kind === "lparen") this.consume();
        const inner = this.parseAdditive();
        if (this.peek().kind === "rparen") this.consume();
        if (inner.kind === "var") {
          return { kind: "old", varName: inner.name };
        }
        return inner;
      }
      if (tok.text === "\\true") return { kind: "number", value: 1 };
      if (tok.text === "\\false") return { kind: "number", value: 0 };
      throw new Error(`Unsupported ACSL special term '${tok.text}'`);
    }
    if (tok.kind === "lparen") {
      this.consume();
      const inner = this.parseAdditive();
      if (this.peek().kind !== "rparen") {
        throw new Error("Missing closing ')' in ACSL term");
      }
      this.consume();
      return inner;
    }
    if (tok.kind === "ident") {
      this.consume();
      const name = this.normIdent(tok.text);
      if (this.peek().kind === "lparen") {
        this.consume();
        const args: AcslTerm[] = [];
        if (this.peek().kind !== "rparen" && this.peek().kind !== "eof") {
          args.push(this.parseAdditive());
          while (this.peek().kind === "comma") {
            this.consume();
            args.push(this.parseAdditive());
          }
        }
        if (this.peek().kind === "rparen") this.consume();
        return { kind: "call", fn: name, args };
      }
      return { kind: "var", name };
    }
    throw new Error(`Expected ACSL term, found '${tok.text || "EOF"}'`);
  }
}

// =============================================================================
// Comment Extraction & Target Association
// =============================================================================

interface RawCommentBlock {
  startLine: number;
  endLine: number;
  endOffset: number;
  lines: { text: string; line: number }[];
  raw: string;
}

interface TargetAnchor {
  kind: "function" | "subroutine" | "loop";
  name: string;
  line: number;
  routineName?: string | undefined;
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") count++;
  }
  return count;
}

function extractCCommentBlocks(source: string): RawCommentBlock[] {
  const blocks: RawCommentBlock[] = [];
  let i = 0;
  const n = source.length;
  let line = 1;

  while (i < n) {
    const ch = source[i] ?? "";
    if (ch === "\n") {
      line++;
      i++;
      continue;
    }

    // Skip string and char literals
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < n && source[i] !== q) {
        if (source[i] === "\\") i++;
        if (source[i] === "\n") line++;
        i++;
      }
      i++;
      continue;
    }

    // Block comment /* ... */
    if (ch === "/" && source[i + 1] === "*") {
      const startLine = line;
      const isAcsl = source[i + 2] === "@";
      const contentStart = i + (isAcsl ? 3 : 2);
      i += 2;
      while (i + 1 < n && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") line++;
        i++;
      }
      const contentEnd = i;
      if (i + 1 < n) i += 2;
      const endLine = line;

      if (isAcsl) {
        const inner = source.slice(contentStart, contentEnd);
        const rawLines = inner.split(/\r?\n/);
        const lines: { text: string; line: number }[] = rawLines.map((rl, idx) => ({
          text: idx === 0 ? rl.trim() : rl.replace(/^\s*(?:\*|@)(?=\s|$)/, "").trim(),
          line: startLine + idx,
        }));
        blocks.push({
          startLine,
          endLine,
          endOffset: i,
          lines,
          raw: source.slice(Math.max(0, contentStart - 3), i),
        });
      }
      continue;
    }

    // Line comment // ... (merge consecutive //@ lines)
    if (ch === "/" && source[i + 1] === "/") {
      if (source[i + 2] === "@") {
        const startLine = line;
        const lines: { text: string; line: number }[] = [];
        const rawParts: string[] = [];
        let endOffset = i;
        let endLine = line;

        while (i < n) {
          // Consume leading whitespace on continuation lines
          const lineCheckStart = i;
          let ws = i;
          while (ws < n && (source[ws] === " " || source[ws] === "\t")) ws++;
          if (source[ws] === "/" && source[ws + 1] === "/" && source[ws + 2] === "@") {
            let j = ws + 3;
            while (j < n && source[j] !== "\n") j++;
            const rawLine = source.slice(ws, j);
            const inner = source.slice(ws + 3, j).trim();
            lines.push({ text: inner, line });
            rawParts.push(rawLine);
            endLine = line;
            endOffset = j;
            i = j;
            if (i < n && source[i] === "\n") {
              line++;
              i++;
            }
          } else {
            i = lineCheckStart;
            break;
          }
        }

        blocks.push({
          startLine,
          endLine,
          endOffset,
          lines,
          raw: rawParts.join("\n"),
        });
        continue;
      }

      while (i < n && source[i] !== "\n") i++;
      continue;
    }

    i++;
  }

  return blocks;
}

function extractFortranCommentBlocks(source: string): RawCommentBlock[] {
  const blocks: RawCommentBlock[] = [];
  const lines = source.split(/\r?\n/);
  let offset = 0;

  let idx = 0;
  while (idx < lines.length) {
    const lineText = lines[idx] ?? "";
    const match = lineText.match(/^\s*!@(.*)$/);
    if (match) {
      const startLine = idx + 1;
      const blockLines: { text: string; line: number }[] = [];
      const rawParts: string[] = [];
      let endLine = startLine;
      let endOffset = offset + lineText.length;

      while (idx < lines.length) {
        const curText = lines[idx] ?? "";
        const m = curText.match(/^\s*!@(.*)$/);
        if (!m) break;
        blockLines.push({ text: (m[1] ?? "").trim(), line: idx + 1 });
        rawParts.push(curText);
        endLine = idx + 1;
        endOffset = offset + curText.length;
        offset += curText.length + 1;
        idx++;
      }

      blocks.push({
        startLine,
        endLine,
        endOffset,
        lines: blockLines,
        raw: rawParts.join("\n"),
      });
      continue;
    }

    offset += lineText.length + 1;
    idx++;
  }

  return blocks;
}

const CLAUSE_KEYWORD_RE = /^(?:requires|ensures|loop\s+invariant|loop\s+variant|loop\s+assigns|assigns|decreases)\b/i;

function splitBlockIntoClauses(lines: { text: string; line: number }[]): { text: string; line: number }[] {
  const clauses: { text: string; line: number }[] = [];
  let buf = "";
  let bufLine = lines[0]?.line ?? 1;

  const flush = () => {
    const trimmed = buf.trim();
    if (trimmed.length > 0) {
      clauses.push({ text: trimmed, line: bufLine });
    }
    buf = "";
  };

  for (const entry of lines) {
    const trimmedLine = entry.text.trim();
    if (!trimmedLine) continue;

    // If previous buffer has content without trailing semicolon and this line starts a new clause keyword, flush first
    if (buf.trim().length > 0 && !buf.trim().endsWith(";") && CLAUSE_KEYWORD_RE.test(trimmedLine)) {
      flush();
      bufLine = entry.line;
    }

    if (buf.trim().length === 0) {
      bufLine = entry.line;
    }

    // Split on semicolons inside this line
    let start = 0;
    for (let i = 0; i < entry.text.length; i++) {
      if (entry.text[i] === ";") {
        buf += " " + entry.text.slice(start, i);
        flush();
        start = i + 1;
        bufLine = entry.line;
      }
    }
    const rem = entry.text.slice(start).trim();
    if (rem.length > 0) {
      if (buf.trim().length === 0) bufLine = entry.line;
      buf += (buf.length > 0 ? " " : "") + rem;
    }
  }
  flush();

  return clauses;
}

function parseAcslBlockClauses(
  block: RawCommentBlock,
  normalizeCase: boolean,
): {
  requires: AcslClause[];
  ensures: AcslClause[];
  loopInvariants: AcslClause[];
  assigns: AcslAssignsClause[];
  decreases: AcslClause[];
  parseErrors: { message: string; line: number }[];
} {
  const requires: AcslClause[] = [];
  const ensures: AcslClause[] = [];
  const loopInvariants: AcslClause[] = [];
  const assigns: AcslAssignsClause[] = [];
  const decreases: AcslClause[] = [];
  const parseErrors: { message: string; line: number }[] = [];

  const rawClauses = splitBlockIntoClauses(block.lines);
  for (const rc of rawClauses) {
    const raw = rc.text;
    const line = rc.line;

    try {
      const reqMatch = raw.match(/^requires\s+([\s\S]+)$/i);
      if (reqMatch) {
        const body = (reqMatch[1] ?? "").trim();
        const expr = new AcslExprParser(body, normalizeCase).parseBool();
        requires.push({ raw, line, expr });
        continue;
      }

      const ensMatch = raw.match(/^ensures\s+([\s\S]+)$/i);
      if (ensMatch) {
        const body = (ensMatch[1] ?? "").trim();
        const expr = new AcslExprParser(body, normalizeCase).parseBool();
        ensures.push({ raw, line, expr });
        continue;
      }

      const invMatch = raw.match(/^loop\s+invariant\s+([\s\S]+)$/i);
      if (invMatch) {
        const body = (invMatch[1] ?? "").trim();
        const expr = new AcslExprParser(body, normalizeCase).parseBool();
        loopInvariants.push({ raw, line, expr });
        continue;
      }

      const assignsMatch = raw.match(/^(?:loop\s+)?assigns\s+([\s\S]+)$/i);
      if (assignsMatch) {
        const body = (assignsMatch[1] ?? "").trim();
        if (body === "\\nothing") {
          assigns.push({ raw, line, isNothing: true, targets: [] });
        } else {
          const targets = body
            .split(",")
            .map((t) => t.trim())
            .filter((t) => t.length > 0 && t !== "\\nothing")
            .map((t) => (normalizeCase ? t.toLowerCase() : t));
          assigns.push({ raw, line, isNothing: targets.length === 0, targets });
        }
        continue;
      }

      const decMatch = raw.match(/^(?:decreases|loop\s+variant)\s+([\s\S]+)$/i);
      if (decMatch) {
        const body = (decMatch[1] ?? "").trim();
        const term = new AcslExprParser(body, normalizeCase).parseTermOnly();
        decreases.push({ raw, line, term });
        continue;
      }

      parseErrors.push({ message: `Unrecognized ACSL clause: '${raw}'.`, line });
    } catch (err) {
      parseErrors.push({
        message: err instanceof Error ? err.message : `Failed to parse ACSL clause '${raw}'.`,
        line,
      });
    }
  }

  return { requires, ensures, loopInvariants, assigns, decreases, parseErrors };
}

function findNextCTarget(
  source: string,
  afterOffset: number,
  startLineHint: number,
  enclosingRoutine?: string,
): TargetAnchor {
  let i = afterOffset;
  const n = source.length;
  let line = startLineHint;

  // Skip whitespace, preprocessor lines, and non-ACSL comments
  while (i < n) {
    const ch = source[i] ?? "";
    if (ch === "\n") {
      line++;
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "#") {
      while (i < n && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      while (i < n && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i + 1 < n && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") line++;
        i++;
      }
      i += 2;
      continue;
    }
    break;
  }

  const tail = source.slice(i);
  const loopMatch = tail.match(/^(while|for|do)\b/);
  if (loopMatch) {
    const kw = loopMatch[1] ?? "while";
    return {
      kind: "loop",
      name: `${kw}@L${line}`,
      line,
      routineName: enclosingRoutine,
    };
  }

  // Match C function header: `<retType> <name>(...) {`
  const fnMatch = tail.match(/^(?:[A-Za-z_][\w\s*]*?)\b([A-Za-z_]\w*)\s*\([^;{}]*\)\s*\{/);
  if (fnMatch && fnMatch[1] && fnMatch[1] !== "if" && fnMatch[1] !== "switch") {
    const fnName = fnMatch[1];
    return {
      kind: "function",
      name: fnName,
      line,
      routineName: fnName,
    };
  }

  return {
    kind: "loop",
    name: `block@L${line}`,
    line,
    routineName: enclosingRoutine,
  };
}

function findNextFortranTarget(
  source: string,
  afterOffset: number,
  startLineHint: number,
  enclosingRoutine?: string,
): TargetAnchor {
  let i = afterOffset;
  const n = source.length;
  let line = startLineHint;

  while (i < n) {
    const ch = source[i] ?? "";
    if (ch === "\n") {
      line++;
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "!") {
      while (i < n && source[i] !== "\n") i++;
      continue;
    }
    break;
  }

  const lineEnd = source.indexOf("\n", i);
  const nextLine = (lineEnd === -1 ? source.slice(i) : source.slice(i, lineEnd)).trim();

  const loopMatch = nextLine.match(/^(?:[A-Za-z_]\w*\s*:\s*)?DO\b/i);
  if (loopMatch) {
    return {
      kind: "loop",
      name: `do@L${line}`,
      line,
      routineName: enclosingRoutine,
    };
  }

  const routineMatch = nextLine.match(
    /^(?:(?:RECURSIVE|PURE|ELEMENTAL|INTEGER|REAL|DOUBLE\s+PRECISION|LOGICAL|CHARACTER(?:\s*\([^)]*\))?)\s+)*(SUBROUTINE|FUNCTION|PROGRAM)\s+([A-Za-z_]\w*)/i,
  );
  if (routineMatch) {
    const kindWord = (routineMatch[1] ?? "subroutine").toLowerCase();
    const rName = (routineMatch[2] ?? "unknown").toLowerCase();
    return {
      kind: kindWord === "function" ? "function" : "subroutine",
      name: rName,
      line,
      routineName: rName,
    };
  }

  return {
    kind: "subroutine",
    name: enclosingRoutine ?? `unit@L${line}`,
    line,
    routineName: enclosingRoutine,
  };
}

// =============================================================================
// Unified Routine & Statement IR for C and Fortran
// =============================================================================

interface RoutineParam {
  name: string;
  isInt: boolean;
  isPointer: boolean;
}

type IRStmt =
  | {
      kind: "decl";
      name: string;
      isInt: boolean;
      isPointer: boolean;
      init?: IRExpr | undefined;
      aliasOf?: string | undefined;
      line: number;
    }
  | { kind: "assign"; target: string; op: "=" | "+=" | "-=" | "*=" | "/="; expr: IRExpr; line: number; col: number }
  | { kind: "nonlocal_write"; target: string; line: number; col: number }
  | { kind: "if"; cond: IRExpr; thenBody: IRStmt[]; elseBody: IRStmt[]; line: number }
  | { kind: "while"; cond: IRExpr; body: IRStmt[]; line: number }
  | {
      kind: "for";
      init?: IRStmt | undefined;
      cond?: IRExpr | undefined;
      step?: IRStmt | undefined;
      body: IRStmt[];
      line: number;
    }
  | { kind: "return"; expr?: IRExpr | undefined; line: number };

type IRExpr =
  | { kind: "number"; value: number }
  | { kind: "boolean"; value: boolean }
  | { kind: "var"; name: string }
  | { kind: "neg"; child: IRExpr }
  | { kind: "not"; child: IRExpr }
  | { kind: "bin"; op: string; left: IRExpr; right: IRExpr }
  | { kind: "call"; fn: string; args: IRExpr[] }
  | { kind: "unknown" };

interface IRRoutine {
  name: string;
  kind: "function" | "subroutine";
  params: RoutineParam[];
  returnIsInt: boolean;
  returnVar?: string | undefined;
  startLine: number;
  endLine: number;
  body: IRStmt[];
  globals: Set<string>;
}

const C_INT_TYPES = new Set([
  "int",
  "short",
  "long",
  "char",
  "signed",
  "unsigned",
  "bool",
  "size_t",
  "uint8_t",
  "uint16_t",
  "uint32_t",
  "int8_t",
  "int16_t",
  "int32_t",
]);

function isCIntType(typeStr: string): boolean {
  const parts = typeStr.trim().toLowerCase().split(/\s+/);
  return parts.some((p) => C_INT_TYPES.has(p));
}

function cExprToIR(expr: CExpr): IRExpr {
  switch (expr.kind) {
    case "number":
      return { kind: "number", value: expr.value };
    case "boolean":
      return { kind: "boolean", value: expr.value };
    case "var":
      return { kind: "var", name: expr.name };
    case "unary":
      if (expr.op === "-") return { kind: "neg", child: cExprToIR(expr.expr) };
      if (expr.op === "!") return { kind: "not", child: cExprToIR(expr.expr) };
      if (expr.op === "+") return cExprToIR(expr.expr);
      return { kind: "unknown" };
    case "cast":
      return cExprToIR(expr.expr);
    case "binary":
      return { kind: "bin", op: expr.op, left: cExprToIR(expr.left), right: cExprToIR(expr.right) };
    case "math":
      return { kind: "call", fn: expr.func, args: expr.args.map(cExprToIR) };
    case "call":
      return { kind: "call", fn: expr.callee, args: expr.args.map(cExprToIR) };
    default:
      return { kind: "unknown" };
  }
}

function cStmtsToIR(stmts: CStmt[]): IRStmt[] {
  const out: IRStmt[] = [];
  for (const s of stmts) {
    switch (s.kind) {
      case "block":
        out.push(...cStmtsToIR(s.body));
        break;
      case "decl": {
        const aliasOf = s.isPointer && s.init?.kind === "var" ? s.init.name : undefined;
        out.push({
          kind: "decl",
          name: s.name,
          isInt: !s.isPointer && isCIntType(s.varType),
          isPointer: Boolean(s.isPointer),
          init: s.init ? cExprToIR(s.init) : undefined,
          aliasOf,
          line: s.line ?? 1,
        });
        break;
      }
      case "assign": {
        if (s.target.type === "var") {
          out.push({
            kind: "assign",
            target: s.target.name,
            op: s.op,
            expr: cExprToIR(s.expr),
            line: s.line ?? 1,
            col: s.col ?? 1,
          });
        } else if (s.target.type === "deref") {
          out.push({
            kind: "nonlocal_write",
            target: `*${s.target.pointerName}`,
            line: s.line ?? 1,
            col: s.col ?? 1,
          });
        } else if (s.target.type === "subscript") {
          out.push({
            kind: "nonlocal_write",
            target: `${s.target.arrayName}[]`,
            line: s.line ?? 1,
            col: s.col ?? 1,
          });
        } else if (s.target.type === "port") {
          out.push({
            kind: "nonlocal_write",
            target: `$${s.target.portName}`,
            line: s.line ?? 1,
            col: s.col ?? 1,
          });
        }
        break;
      }
      case "if":
        out.push({
          kind: "if",
          cond: cExprToIR(s.condition),
          thenBody: cStmtsToIR(s.thenBody),
          elseBody: s.elseBody ? cStmtsToIR(s.elseBody) : [],
          line: s.line ?? 1,
        });
        break;
      case "while":
        out.push({
          kind: "while",
          cond: cExprToIR(s.condition),
          body: cStmtsToIR(s.body),
          line: s.line ?? 1,
        });
        break;
      case "for": {
        const initIR = s.init ? cStmtsToIR([s.init])[0] : undefined;
        const stepIR = s.step ? cStmtsToIR([s.step])[0] : undefined;
        out.push({
          kind: "for",
          init: initIR,
          cond: s.condition ? cExprToIR(s.condition) : undefined,
          step: stepIR,
          body: cStmtsToIR(s.body),
          line: s.line ?? 1,
        });
        break;
      }
      case "return":
        out.push({
          kind: "return",
          expr: s.expr ? cExprToIR(s.expr) : undefined,
          line: s.line ?? 1,
        });
        break;
    }
  }
  return out;
}

function scanCMemberAndDerefMutations(
  source: string,
  startLine: number,
  endLine: number,
): { target: string; line: number; col: number }[] {
  const toks: CToken[] = tokenizeC(source);
  const extra: { target: string; line: number; col: number }[] = [];

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (!t || t.line < startLine || t.line > endLine) continue;

    // p->field = ... or obj.field = ...
    if (
      t.type === "IDENT" &&
      toks[i + 1]?.type === "OP" &&
      (toks[i + 1]?.value === "->" || toks[i + 1]?.value === ".") &&
      toks[i + 2]?.type === "IDENT" &&
      toks[i + 3]?.type === "ASSIGN_OP"
    ) {
      extra.push({
        target: `${t.value}${toks[i + 1]?.value ?? "."}${toks[i + 2]?.value ?? ""}`,
        line: t.line,
        col: t.col,
      });
    }

    // (*p) = ...
    if (
      t.type === "LPAREN" &&
      toks[i + 1]?.type === "OP" &&
      toks[i + 1]?.value === "*" &&
      toks[i + 2]?.type === "IDENT" &&
      toks[i + 3]?.type === "RPAREN" &&
      toks[i + 4]?.type === "ASSIGN_OP"
    ) {
      extra.push({
        target: `*${toks[i + 2]?.value ?? ""}`,
        line: t.line,
        col: t.col,
      });
    }
  }
  return extra;
}

function computeBraceEndLine(source: string, headerLine: number): number {
  const lines = source.split(/\r?\n/);
  let depth = 0;
  let opened = false;
  for (let l = headerLine - 1; l < lines.length; l++) {
    const text = lines[l] ?? "";
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === "{") {
        depth++;
        opened = true;
      } else if (ch === "}") {
        depth--;
        if (opened && depth <= 0) return l + 1;
      }
    }
  }
  return lines.length;
}

function parseCRoutines(source: string): IRRoutine[] {
  const preservedLines = source
    .split(/\r?\n/)
    .map((line) => (line.trim().startsWith("#") ? "" : line))
    .join("\n");
  const stmts = parseCScript(preservedLines);
  const globals = new Set<string>();
  const routines: IRRoutine[] = [];

  for (const s of stmts) {
    if (s.kind === "decl") {
      globals.add(s.name);
    }
  }

  for (const s of stmts) {
    if (s.kind === "func") {
      const startLine = s.line ?? 1;
      const endLine = computeBraceEndLine(source, startLine);
      const body = cStmtsToIR(s.body);
      const extraWrites = scanCMemberAndDerefMutations(source, startLine, endLine);
      for (const ew of extraWrites) {
        body.push({ kind: "nonlocal_write", target: ew.target, line: ew.line, col: ew.col });
      }
      routines.push({
        name: s.name,
        kind: "function",
        params: s.params.map((p) => ({
          name: p.name,
          isInt: !p.isPointer && isCIntType(p.type),
          isPointer: Boolean(p.isPointer),
        })),
        returnIsInt: isCIntType(s.returnType),
        startLine,
        endLine,
        body,
        globals: new Set(globals),
      });
    }
  }

  // If bare statements / loops exist without a function wrapper, create a synthetic routine
  if (routines.length === 0 && stmts.length > 0) {
    routines.push({
      name: "__script__",
      kind: "function",
      params: [],
      returnIsInt: true,
      startLine: 1,
      endLine: countNewlines(source) + 1,
      body: cStmtsToIR(stmts),
      globals,
    });
  }

  return routines;
}

// Lightweight Fortran expression & routine parser
function parseFortranExprText(raw: string): IRExpr {
  try {
    const boolExpr = new AcslExprParser(raw, true).parseBool();
    return acslBoolOrTermToIR(boolExpr);
  } catch {
    return { kind: "unknown" };
  }
}

function parseFortranTermText(raw: string): IRExpr {
  try {
    const term = new AcslExprParser(raw, true).parseTermOnly();
    return acslTermToIR(term);
  } catch {
    return { kind: "unknown" };
  }
}

function acslTermToIR(t: AcslTerm): IRExpr {
  switch (t.kind) {
    case "number":
      return { kind: "number", value: t.value };
    case "var":
      return { kind: "var", name: t.name };
    case "neg":
      return { kind: "neg", child: acslTermToIR(t.child) };
    case "bin":
      return { kind: "bin", op: t.op, left: acslTermToIR(t.left), right: acslTermToIR(t.right) };
    case "call":
      return { kind: "call", fn: t.fn, args: t.args.map(acslTermToIR) };
    default:
      return { kind: "unknown" };
  }
}

function acslBoolOrTermToIR(b: AcslBoolExpr): IRExpr {
  switch (b.kind) {
    case "bool":
      return { kind: "boolean", value: b.value };
    case "rel":
      return { kind: "bin", op: b.op, left: acslTermToIR(b.left), right: acslTermToIR(b.right) };
    case "not":
      return { kind: "not", child: acslBoolOrTermToIR(b.child) };
    case "and":
      return { kind: "bin", op: "&&", left: acslBoolOrTermToIR(b.left), right: acslBoolOrTermToIR(b.right) };
    case "or":
      return { kind: "bin", op: "||", left: acslBoolOrTermToIR(b.left), right: acslBoolOrTermToIR(b.right) };
    default:
      return { kind: "unknown" };
  }
}

function stripFortranInlineComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "!" && !inSingle && !inDouble) {
      return line.slice(0, i).trim();
    }
  }
  return line.trim();
}

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

function parseFortranRoutines(source: string): IRRoutine[] {
  const lines = source.split(/\r?\n/);
  const routines: IRRoutine[] = [];
  const moduleGlobals = new Set<string>();

  let idx = 0;
  while (idx < lines.length) {
    const rawLine = lines[idx] ?? "";
    const code = stripFortranInlineComment(rawLine);
    if (!code) {
      idx++;
      continue;
    }

    // Check module-level declarations before routines
    const modDecl = code.match(/^(INTEGER|REAL|DOUBLE\s+PRECISION|LOGICAL)\b[^:]*::\s*(.+)$/i);
    if (modDecl) {
      for (const item of splitTopLevelCommas(modDecl[2] ?? "")) {
        const vName = item.split("=")[0]?.split("(")[0]?.trim().toLowerCase();
        if (vName) moduleGlobals.add(vName);
      }
      idx++;
      continue;
    }

    const headerMatch = code.match(
      /^(?:(?:RECURSIVE|PURE|ELEMENTAL)\s+)*(?:(INTEGER|REAL|DOUBLE\s+PRECISION|LOGICAL|CHARACTER(?:\s*\([^)]*\))?)\s+)?(SUBROUTINE|FUNCTION|PROGRAM)\s+([A-Za-z_]\w*)(?:\s*\(([^)]*)\))?(?:\s*RESULT\s*\(\s*([A-Za-z_]\w*)\s*\))?/i,
    );

    if (!headerMatch) {
      idx++;
      continue;
    }

    const startLine = idx + 1;
    const retTypeStr = (headerMatch[1] ?? "").toLowerCase();
    const unitKind = (headerMatch[2] ?? "subroutine").toLowerCase();
    const routineName = (headerMatch[3] ?? "routine").toLowerCase();
    const paramNames = (headerMatch[4] ?? "")
      .split(",")
      .map((p) => p.trim().toLowerCase())
      .filter((p) => p.length > 0);
    const resultVar = headerMatch[5] ? headerMatch[5].toLowerCase() : unitKind === "function" ? routineName : undefined;

    const paramIntMap = new Map<string, boolean>();
    for (const p of paramNames) paramIntMap.set(p, true);
    let returnIsInt = retTypeStr.includes("integer") || retTypeStr.includes("logical") || retTypeStr === "";

    const bodyLines: { text: string; line: number }[] = [];
    idx++;
    let endLine = startLine;
    while (idx < lines.length) {
      const c = stripFortranInlineComment(lines[idx] ?? "");
      if (/^END(?:\s+(?:SUBROUTINE|FUNCTION|PROGRAM)(?:\s+[A-Za-z_]\w*)?)?$/i.test(c)) {
        endLine = idx + 1;
        idx++;
        break;
      }
      if (c) bodyLines.push({ text: c, line: idx + 1 });
      endLine = idx + 1;
      idx++;
    }

    let cursor = 0;
    const parseBlock = (stopRe?: RegExp): IRStmt[] => {
      const out: IRStmt[] = [];
      while (cursor < bodyLines.length) {
        const entry = bodyLines[cursor];
        if (!entry) break;
        const t = entry.text;
        const line = entry.line;

        if (stopRe && stopRe.test(t)) {
          break;
        }

        // Type declaration
        const declMatch = t.match(/^(INTEGER|REAL|DOUBLE\s+PRECISION|LOGICAL)\b(.*?)::\s*(.+)$/i);
        if (declMatch) {
          const isInt = /^(?:integer|logical)$/i.test(declMatch[1] ?? "");
          const items = splitTopLevelCommas(declMatch[3] ?? "");
          for (const item of items) {
            const eqIdx = item.indexOf("=");
            const lhsPart = (eqIdx === -1 ? item : item.slice(0, eqIdx)).trim();
            const vName = lhsPart.split("(")[0]?.trim().toLowerCase() ?? "";
            if (!vName) continue;
            if (paramIntMap.has(vName)) {
              paramIntMap.set(vName, isInt);
            } else if (vName === resultVar) {
              returnIsInt = isInt;
            } else {
              const initExpr = eqIdx === -1 ? undefined : parseFortranTermText(item.slice(eqIdx + 1).trim());
              out.push({ kind: "decl", name: vName, isInt, isPointer: false, init: initExpr, line });
            }
          }
          cursor++;
          continue;
        }

        // DO WHILE (cond)
        const doWhileMatch = t.match(/^(?:[A-Za-z_]\w*\s*:\s*)?DO\s+WHILE\s*\((.+)\)$/i);
        if (doWhileMatch) {
          cursor++;
          const loopBody = parseBlock(/^END\s*DO\b/i);
          if (cursor < bodyLines.length && /^END\s*DO\b/i.test(bodyLines[cursor]?.text ?? "")) {
            cursor++;
          }
          out.push({
            kind: "while",
            cond: parseFortranExprText(doWhileMatch[1] ?? "0"),
            body: loopBody,
            line,
          });
          continue;
        }

        // Counted DO var = start, end [, step]
        const doCountMatch = t.match(/^(?:[A-Za-z_]\w*\s*:\s*)?DO\s+([A-Za-z_]\w*)\s*=\s*(.+)$/i);
        if (doCountMatch) {
          const loopVar = (doCountMatch[1] ?? "i").toLowerCase();
          const bounds = splitTopLevelCommas(doCountMatch[2] ?? "");
          const startExpr = parseFortranTermText(bounds[0] ?? "1");
          const endExpr = parseFortranTermText(bounds[1] ?? "0");
          const stepExpr = bounds[2] ? parseFortranTermText(bounds[2]) : ({ kind: "number", value: 1 } as IRExpr);
          cursor++;
          const loopBody = parseBlock(/^END\s*DO\b/i);
          if (cursor < bodyLines.length && /^END\s*DO\b/i.test(bodyLines[cursor]?.text ?? "")) {
            cursor++;
          }
          out.push({
            kind: "for",
            init: { kind: "assign", target: loopVar, op: "=", expr: startExpr, line, col: 1 },
            cond: { kind: "bin", op: "<=", left: { kind: "var", name: loopVar }, right: endExpr },
            step: { kind: "assign", target: loopVar, op: "+=", expr: stepExpr, line, col: 1 },
            body: loopBody,
            line,
          });
          continue;
        }

        // IF (cond) THEN ... [ELSE ...] END IF
        const ifThenMatch = t.match(/^IF\s*\((.+)\)\s*THEN$/i);
        if (ifThenMatch) {
          cursor++;
          const thenBody = parseBlock(/^(?:ELSE(?:\s*IF)?|END\s*IF)\b/i);
          let elseBody: IRStmt[] = [];
          const nextT = bodyLines[cursor]?.text ?? "";
          if (/^ELSE\s+IF\s*\(/i.test(nextT)) {
            // Rewrite ELSE IF as nested IF in elseBody
            const synthetic = nextT.replace(/^ELSE\s+/i, "");
            bodyLines[cursor] = { text: synthetic, line: bodyLines[cursor]?.line ?? line };
            elseBody = parseBlock(/^END\s*IF\b/i);
          } else if (/^ELSE\b/i.test(nextT)) {
            cursor++;
            elseBody = parseBlock(/^END\s*IF\b/i);
          }
          if (cursor < bodyLines.length && /^END\s*IF\b/i.test(bodyLines[cursor]?.text ?? "")) {
            cursor++;
          }
          out.push({
            kind: "if",
            cond: parseFortranExprText(ifThenMatch[1] ?? "0"),
            thenBody,
            elseBody,
            line,
          });
          continue;
        }

        // Single-line IF (cond) stmt
        const inlineIfMatch = t.match(/^IF\s*\((.+?)\)\s+(.+)$/i);
        if (inlineIfMatch && !/\bTHEN$/i.test(t)) {
          const condExpr = parseFortranExprText(inlineIfMatch[1] ?? "0");
          const innerText = (inlineIfMatch[2] ?? "").trim();
          const assignInner = innerText.match(/^([A-Za-z_]\w*)\s*=\s*(.+)$/);
          const thenStmts: IRStmt[] = [];
          if (assignInner) {
            thenStmts.push({
              kind: "assign",
              target: (assignInner[1] ?? "").toLowerCase(),
              op: "=",
              expr: parseFortranTermText(assignInner[2] ?? "0"),
              line,
              col: 1,
            });
          } else if (/^RETURN\b/i.test(innerText)) {
            thenStmts.push({ kind: "return", line });
          }
          out.push({ kind: "if", cond: condExpr, thenBody: thenStmts, elseBody: [], line });
          cursor++;
          continue;
        }

        // RETURN [expr]
        const retMatch = t.match(/^RETURN(?:\s+(.+))?$/i);
        if (retMatch) {
          out.push({
            kind: "return",
            expr: retMatch[1] ? parseFortranTermText(retMatch[1]) : undefined,
            line,
          });
          cursor++;
          continue;
        }

        // Assignment: lhs = rhs (or arr(idx) = rhs)
        const arrAssignMatch = t.match(/^([A-Za-z_]\w*)\s*\(([^)]+)\)\s*=\s*(.+)$/);
        if (arrAssignMatch) {
          out.push({
            kind: "nonlocal_write",
            target: `${(arrAssignMatch[1] ?? "").toLowerCase()}[]`,
            line,
            col: 1,
          });
          cursor++;
          continue;
        }

        const assignMatch = t.match(/^([A-Za-z_]\w*)\s*=\s*(.+)$/);
        if (assignMatch) {
          out.push({
            kind: "assign",
            target: (assignMatch[1] ?? "").toLowerCase(),
            op: "=",
            expr: parseFortranTermText(assignMatch[2] ?? "0"),
            line,
            col: 1,
          });
          cursor++;
          continue;
        }

        cursor++;
      }
      return out;
    };

    const parsedBody = parseBlock();
    routines.push({
      name: routineName,
      kind: unitKind === "function" ? "function" : "subroutine",
      params: paramNames.map((p) => ({ name: p, isInt: paramIntMap.get(p) ?? true, isPointer: false })),
      returnIsInt,
      returnVar: resultVar,
      startLine,
      endLine,
      body: parsedBody,
      globals: new Set(moduleGlobals),
    });
  }

  return routines;
}

// =============================================================================
// Public Extraction API
// =============================================================================

export function extractAcslContracts(source: string, language: AcslLanguage): ParsedAcslContract[] {
  const normalizeCase = language === "fortran";
  const blocks = language === "c" ? extractCCommentBlocks(source) : extractFortranCommentBlocks(source);
  const routines = language === "c" ? parseCRoutines(source) : parseFortranRoutines(source);

  const findEnclosingRoutine = (line: number): IRRoutine | undefined => {
    for (const r of routines) {
      if (line >= r.startLine && line <= r.endLine && r.name !== "__script__") {
        return r;
      }
    }
    return undefined;
  };

  const contracts: ParsedAcslContract[] = [];
  for (let idx = 0; idx < blocks.length; idx++) {
    const b = blocks[idx];
    if (!b) continue;
    const enclosing = findEnclosingRoutine(b.startLine);
    const anchor =
      language === "c"
        ? findNextCTarget(source, b.endOffset, b.endLine, enclosing?.name)
        : findNextFortranTarget(source, b.endOffset, b.endLine, enclosing?.name);
    const parsed = parseAcslBlockClauses(b, normalizeCase);

    const hasLoopOnlyClauses =
      (parsed.loopInvariants.length > 0 || parsed.decreases.length > 0) &&
      parsed.requires.length === 0 &&
      parsed.ensures.length === 0;

    const targetKind = anchor.kind === "loop" || hasLoopOnlyClauses ? "loop" : anchor.kind;

    contracts.push({
      id: `acsl_${idx + 1}_L${b.startLine}`,
      language,
      targetKind,
      targetName: anchor.name,
      routineName: anchor.routineName ?? enclosing?.name,
      line: b.startLine,
      endLine: b.endLine,
      targetLine: anchor.line,
      raw: b.raw,
      requires: parsed.requires,
      ensures: parsed.ensures,
      loopInvariants: parsed.loopInvariants,
      assigns: parsed.assigns,
      decreases: parsed.decreases,
      parseErrors: parsed.parseErrors,
    });
  }

  return contracts;
}

// =============================================================================
// Constraint Lowering, Integer Tightening, and SMT / CHC Verification Helpers
// =============================================================================

function exprNodeIsPureInt(node: ExprNode, intVars: Set<string>): boolean {
  switch (node.kind) {
    case "const":
      return Number.isInteger(node.value);
    case "var":
      return intVars.has(node.name);
    case "neg":
      return exprNodeIsPureInt(node.child, intVars);
    case "add":
    case "sub":
    case "mul":
      return exprNodeIsPureInt(node.left, intVars) && exprNodeIsPureInt(node.right, intVars);
    default:
      return false;
  }
}

function makeConstraint(
  left: ExprNode,
  rel: "<=" | ">=" | "==" | "<" | ">" | "!=",
  right: ExprNode,
  intVars: Set<string>,
): NonlinearConstraint {
  let expr: ExprNode;
  let rhs = 0;
  if (right.kind === "const") {
    expr = left;
    rhs = right.value;
  } else if (left.kind === "const") {
    expr = right;
    rhs = left.value;
    const flip: Record<string, "<=" | ">=" | "==" | "<" | ">" | "!="> = {
      "<=": ">=",
      ">=": "<=",
      "<": ">",
      ">": "<",
      "==": "==",
      "!=": "!=",
    };
    rel = flip[rel] ?? rel;
  } else {
    expr = { kind: "sub", left, right };
  }

  // Integer tightening: strict `<` and `>` over pure integer expressions
  if ((rel === "<" || rel === ">") && Number.isInteger(rhs) && exprNodeIsPureInt(expr, intVars)) {
    if (rel === "<") {
      rel = "<=";
      rhs -= 1;
    } else {
      rel = ">=";
      rhs += 1;
    }
  }

  return { expr, rel, rhs };
}

function negateRelOp(rel: "<=" | ">=" | "==" | "<" | ">" | "!="): "<=" | ">=" | "==" | "<" | ">" | "!=" {
  switch (rel) {
    case "<=":
      return ">";
    case ">=":
      return "<";
    case "<":
      return ">=";
    case ">":
      return "<=";
    case "==":
      return "!=";
    case "!=":
      return "==";
  }
}

function negateBoolExpr(b: AcslBoolExpr): AcslBoolExpr {
  switch (b.kind) {
    case "bool":
      return { kind: "bool", value: !b.value };
    case "not":
      return b.child;
    case "rel":
      return { kind: "rel", op: negateRelOp(b.op), left: b.left, right: b.right };
    case "and":
      return { kind: "or", left: negateBoolExpr(b.left), right: negateBoolExpr(b.right) };
    case "or":
      return { kind: "and", left: negateBoolExpr(b.left), right: negateBoolExpr(b.right) };
    case "implies":
      return { kind: "and", left: b.left, right: negateBoolExpr(b.right) };
    case "iff":
      return {
        kind: "or",
        left: { kind: "and", left: b.left, right: negateBoolExpr(b.right) },
        right: { kind: "and", left: negateBoolExpr(b.left), right: b.right },
      };
  }
}

function acslTermToExprNode(term: AcslTerm, env: Map<string, ExprNode>): ExprNode {
  switch (term.kind) {
    case "number":
      return { kind: "const", value: term.value };
    case "var":
      return env.get(term.name) ?? { kind: "var", name: term.name };
    case "result":
      return env.get("__result") ?? { kind: "var", name: "__result" };
    case "old":
      return { kind: "var", name: `__old_${term.varName}` };
    case "deref":
      return env.get(`*${term.name}`) ?? { kind: "var", name: `__deref_${term.name}` };
    case "subscript":
      return { kind: "var", name: `__arr_${term.array}` };
    case "member":
      return { kind: "var", name: `__mem_${term.object}_${term.field}` };
    case "neg":
      return { kind: "neg", child: acslTermToExprNode(term.child, env) };
    case "bin": {
      const l = acslTermToExprNode(term.left, env);
      const r = acslTermToExprNode(term.right, env);
      switch (term.op) {
        case "+":
          return { kind: "add", left: l, right: r };
        case "-":
          return { kind: "sub", left: l, right: r };
        case "*":
          return { kind: "mul", left: l, right: r };
        case "/":
          return { kind: "div", left: l, right: r };
        case "^":
          return { kind: "pow", left: l, right: r };
        case "%":
          return { kind: "call", fn: "mod", args: [l, r] };
      }
      break;
    }
    case "call":
      return { kind: "call", fn: term.fn, args: term.args.map((a) => acslTermToExprNode(a, env)) };
  }
}

function boolExprToDnfConstraints(
  b: AcslBoolExpr,
  env: Map<string, ExprNode>,
  intVars: Set<string>,
): NonlinearConstraint[][] {
  switch (b.kind) {
    case "bool":
      return b.value ? [[]] : [];
    case "not":
      return boolExprToDnfConstraints(negateBoolExpr(b.child), env, intVars);
    case "rel": {
      const l = acslTermToExprNode(b.left, env);
      const r = acslTermToExprNode(b.right, env);
      if (b.op === "!=") {
        // Split != into < OR > for clean linear/CAD reasoning
        return [[makeConstraint(l, "<", r, intVars)], [makeConstraint(l, ">", r, intVars)]];
      }
      return [[makeConstraint(l, b.op, r, intVars)]];
    }
    case "and": {
      const leftDnf = boolExprToDnfConstraints(b.left, env, intVars);
      const rightDnf = boolExprToDnfConstraints(b.right, env, intVars);
      const merged: NonlinearConstraint[][] = [];
      for (const l of leftDnf) {
        for (const r of rightDnf) {
          merged.push([...l, ...r]);
        }
      }
      return merged;
    }
    case "or": {
      return [...boolExprToDnfConstraints(b.left, env, intVars), ...boolExprToDnfConstraints(b.right, env, intVars)];
    }
    case "implies":
      return boolExprToDnfConstraints({ kind: "or", left: negateBoolExpr(b.left), right: b.right }, env, intVars);
    case "iff":
      return boolExprToDnfConstraints(
        {
          kind: "or",
          left: { kind: "and", left: b.left, right: b.right },
          right: { kind: "and", left: negateBoolExpr(b.left), right: negateBoolExpr(b.right) },
        },
        env,
        intVars,
      );
  }
}

function irExprToExprNode(expr: IRExpr, env: Map<string, ExprNode>): ExprNode | null {
  switch (expr.kind) {
    case "number":
      return { kind: "const", value: expr.value };
    case "boolean":
      return { kind: "const", value: expr.value ? 1 : 0 };
    case "var":
      return env.get(expr.name) ?? { kind: "var", name: expr.name };
    case "neg": {
      const c = irExprToExprNode(expr.child, env);
      return c ? { kind: "neg", child: c } : null;
    }
    case "bin": {
      const l = irExprToExprNode(expr.left, env);
      const r = irExprToExprNode(expr.right, env);
      if (!l || !r) return null;
      switch (expr.op) {
        case "+":
          return { kind: "add", left: l, right: r };
        case "-":
          return { kind: "sub", left: l, right: r };
        case "*":
          return { kind: "mul", left: l, right: r };
        case "/":
          return { kind: "div", left: l, right: r };
        case "^":
          return { kind: "pow", left: l, right: r };
        default:
          return null;
      }
    }
    case "call": {
      const args: ExprNode[] = [];
      for (const a of expr.args) {
        const na = irExprToExprNode(a, env);
        if (!na) return null;
        args.push(na);
      }
      return { kind: "call", fn: expr.fn, args };
    }
    default:
      return null;
  }
}

function irCondToDnfConstraints(
  cond: IRExpr,
  positive: boolean,
  env: Map<string, ExprNode>,
  intVars: Set<string>,
): NonlinearConstraint[][] {
  if (!positive) {
    if (cond.kind === "not") return irCondToDnfConstraints(cond.child, true, env, intVars);
    if (cond.kind === "boolean") return cond.value ? [] : [[]];
    if (cond.kind === "bin" && cond.op === "&&") {
      return [
        ...irCondToDnfConstraints(cond.left, false, env, intVars),
        ...irCondToDnfConstraints(cond.right, false, env, intVars),
      ];
    }
    if (cond.kind === "bin" && cond.op === "||") {
      const l = irCondToDnfConstraints(cond.left, false, env, intVars);
      const r = irCondToDnfConstraints(cond.right, false, env, intVars);
      const out: NonlinearConstraint[][] = [];
      for (const a of l) for (const b of r) out.push([...a, ...b]);
      return out;
    }
    if (cond.kind === "bin" && ["==", "!=", "<", "<=", ">", ">="].includes(cond.op)) {
      const negOp = negateRelOp(cond.op as "<=" | ">=" | "==" | "<" | ">" | "!=");
      return irCondToDnfConstraints({ kind: "bin", op: negOp, left: cond.left, right: cond.right }, true, env, intVars);
    }
    return [[]];
  }

  if (cond.kind === "boolean") return cond.value ? [[]] : [];
  if (cond.kind === "not") return irCondToDnfConstraints(cond.child, false, env, intVars);
  if (cond.kind === "bin" && cond.op === "&&") {
    const l = irCondToDnfConstraints(cond.left, true, env, intVars);
    const r = irCondToDnfConstraints(cond.right, true, env, intVars);
    const out: NonlinearConstraint[][] = [];
    for (const a of l) for (const b of r) out.push([...a, ...b]);
    return out;
  }
  if (cond.kind === "bin" && cond.op === "||") {
    return [
      ...irCondToDnfConstraints(cond.left, true, env, intVars),
      ...irCondToDnfConstraints(cond.right, true, env, intVars),
    ];
  }
  if (cond.kind === "bin" && ["==", "!=", "<", "<=", ">", ">="].includes(cond.op)) {
    const l = irExprToExprNode(cond.left, env);
    const r = irExprToExprNode(cond.right, env);
    if (!l || !r) return [[]];
    if (cond.op === "!=") {
      return [[makeConstraint(l, "<", r, intVars)], [makeConstraint(l, ">", r, intVars)]];
    }
    return [[makeConstraint(l, cond.op as "<=" | ">=" | "==" | "<" | ">", r, intVars)]];
  }

  const node = irExprToExprNode(cond, env);
  if (!node) return [[]];
  return [
    [makeConstraint(node, "<", { kind: "const", value: 0 }, intVars)],
    [makeConstraint(node, ">", { kind: "const", value: 0 }, intVars)],
  ];
}

function collectExprNodeVars(node: ExprNode, out: Set<string>): void {
  switch (node.kind) {
    case "var":
      out.add(node.name);
      break;
    case "const":
      break;
    case "neg":
    case "sqr":
    case "sqrt":
    case "sin":
    case "cos":
      collectExprNodeVars(node.child, out);
      break;
    case "add":
    case "sub":
    case "mul":
    case "div":
    case "pow":
      collectExprNodeVars(node.left, out);
      collectExprNodeVars(node.right, out);
      break;
    case "call":
      for (const a of node.args) collectExprNodeVars(a, out);
      break;
  }
}

function evalExprNodeConcrete(node: ExprNode, values: Map<string, number>): number | null {
  switch (node.kind) {
    case "const":
      return node.value;
    case "var":
      return values.get(node.name) ?? null;
    case "neg": {
      const c = evalExprNodeConcrete(node.child, values);
      return c === null ? null : -c;
    }
    case "add": {
      const l = evalExprNodeConcrete(node.left, values);
      const r = evalExprNodeConcrete(node.right, values);
      return l === null || r === null ? null : l + r;
    }
    case "sub": {
      const l = evalExprNodeConcrete(node.left, values);
      const r = evalExprNodeConcrete(node.right, values);
      return l === null || r === null ? null : l - r;
    }
    case "mul": {
      const l = evalExprNodeConcrete(node.left, values);
      const r = evalExprNodeConcrete(node.right, values);
      return l === null || r === null ? null : l * r;
    }
    case "div": {
      const l = evalExprNodeConcrete(node.left, values);
      const r = evalExprNodeConcrete(node.right, values);
      if (l === null || r === null || r === 0) return null;
      return l / r;
    }
    case "pow": {
      const l = evalExprNodeConcrete(node.left, values);
      const r = evalExprNodeConcrete(node.right, values);
      return l === null || r === null ? null : Math.pow(l, r);
    }
    case "sqr": {
      const c = evalExprNodeConcrete(node.child, values);
      return c === null ? null : c * c;
    }
    case "sqrt": {
      const c = evalExprNodeConcrete(node.child, values);
      return c === null || c < 0 ? null : Math.sqrt(c);
    }
    case "sin": {
      const c = evalExprNodeConcrete(node.child, values);
      return c === null ? null : Math.sin(c);
    }
    case "cos": {
      const c = evalExprNodeConcrete(node.child, values);
      return c === null ? null : Math.cos(c);
    }
    case "call": {
      const fn = node.fn.toLowerCase();
      if (fn === "abs" && node.args[0]) {
        const a = evalExprNodeConcrete(node.args[0], values);
        return a === null ? null : Math.abs(a);
      }
      return null;
    }
  }
}

function evalConstraintConcrete(c: NonlinearConstraint, values: Map<string, number>): boolean | null {
  const lhs = evalExprNodeConcrete(c.expr, values);
  if (lhs === null) return null;
  const eps = 1e-7;
  switch (c.rel) {
    case "<=":
      return lhs <= c.rhs + eps;
    case ">=":
      return lhs >= c.rhs - eps;
    case "<":
      return lhs < c.rhs - eps;
    case ">":
      return lhs > c.rhs + eps;
    case "==":
      return Math.abs(lhs - c.rhs) <= eps;
    case "!=":
      return Math.abs(lhs - c.rhs) > eps;
  }
}

function refineModelForIntegers(
  constraints: NonlinearConstraint[],
  rawModel: Map<string, number>,
  intVars: Set<string>,
): Map<string, number> {
  const rounded = new Map(rawModel);
  const floatInts: string[] = [];
  for (const [k, v] of rounded.entries()) {
    if (intVars.has(k) && !Number.isInteger(v)) {
      rounded.set(k, Math.round(v));
      floatInts.push(k);
    }
  }
  const allSatisfied = (m: Map<string, number>) => constraints.every((c) => evalConstraintConcrete(c, m) !== false);

  if (allSatisfied(rounded)) return rounded;

  // Try floor/ceil around non-integer coordinates (up to 4 variables)
  const limited = floatInts.slice(0, 4);
  if (limited.length > 0) {
    const numCombos = 1 << limited.length;
    for (let mask = 0; mask < numCombos; mask++) {
      const cand = new Map(rounded);
      for (let bit = 0; bit < limited.length; bit++) {
        const k = limited[bit];
        if (!k) continue;
        const orig = rawModel.get(k) ?? 0;
        cand.set(k, (mask & (1 << bit)) === 0 ? Math.floor(orig) : Math.ceil(orig));
      }
      if (allSatisfied(cand)) return cand;
    }
  }
  return rawModel;
}

function checkConstraintsSat(
  constraints: NonlinearConstraint[],
  intVars: Set<string>,
  _useChc = true,
  _maxSpacerFrames = 15,
): { isSat: boolean; model?: Record<string, number> | undefined } {
  // 1. Gaussian substitution of simple affine equalities `v == expr` (or `v - expr == rhs`)
  // so coupled linear systems solve cleanly in NlsatSolver / DpllTSolver.
  let active = [...constraints];
  const eliminated = new Map<string, ExprNode>();
  const maxPasses = active.length;
  for (let pass = 0; pass < maxPasses; pass++) {
    let didEliminate = false;
    for (let idx = 0; idx < active.length; idx++) {
      const c = active[idx];
      if (!c || c.rel !== "==") continue;
      const lin = CraigInterpolator.toLinearConstraints(c);
      if (!lin || lin.length === 0 || !lin[0]) continue;
      const coeffs = lin[0].coeffs;
      const rhs = lin[0].rhs;
      // Pick a variable with non-zero coefficient to eliminate (prefer non-int or SSA vars first)
      let pivotVar: string | undefined;
      let pivotCoeff = 0;
      for (const [v, coeff] of coeffs.entries()) {
        if (Math.abs(coeff) > 1e-12) {
          if (!pivotVar || v.includes("__") || (!intVars.has(v) && intVars.has(pivotVar))) {
            pivotVar = v;
            pivotCoeff = coeff;
          }
        }
      }
      if (!pivotVar) continue;

      // Express pivotVar = (rhs - sum_{u != pivot} coeffs[u] * u) / pivotCoeff
      let expr: ExprNode = { kind: "const", value: rhs / pivotCoeff };
      for (const [u, coeff] of coeffs.entries()) {
        if (u === pivotVar || Math.abs(coeff) <= 1e-12) continue;
        const factor = coeff / pivotCoeff;
        const term: ExprNode =
          factor === 1
            ? { kind: "var", name: u }
            : { kind: "mul", left: { kind: "const", value: factor }, right: { kind: "var", name: u } };
        expr = { kind: "sub", left: expr, right: term };
      }

      // Only eliminate if integer-preserving when pivotVar is an integer variable
      if (intVars.has(pivotVar) && !exprNodeIsPureInt(expr, intVars)) {
        continue;
      }

      eliminated.set(pivotVar, expr);
      const nextActive: NonlinearConstraint[] = [];
      for (let j = 0; j < active.length; j++) {
        if (j === idx) continue;
        const cj = active[j];
        if (!cj) continue;
        nextActive.push({
          expr: substExprNode(cj.expr, pivotVar, expr),
          rel: cj.rel,
          rhs: cj.rhs,
        });
      }
      active = nextActive;
      didEliminate = true;
      break;
    }
    if (!didEliminate) break;
  }

  // 2. Evaluate pure constant constraints immediately (DpllTSolver skips theory check if box.size === 0)
  const nonConst: NonlinearConstraint[] = [];
  const emptyValues = new Map<string, number>();
  for (const c of active) {
    const vars = new Set<string>();
    collectExprNodeVars(c.expr, vars);
    if (vars.size === 0) {
      const ok = evalConstraintConcrete(c, emptyValues);
      if (ok === false) return { isSat: false };
    } else {
      nonConst.push(c);
    }
  }

  const reconstructModel = (baseMap: Map<string, number>): Record<string, number> => {
    const full = new Map(baseMap);
    // Reconstruct eliminated variables in reverse order
    const entries = Array.from(eliminated.entries()).reverse();
    for (const [v, expr] of entries) {
      const val = evalExprNodeConcrete(expr, full);
      if (val !== null) full.set(v, val);
    }
    return formatCounterexampleMap(full);
  };

  if (nonConst.length === 0) {
    return { isSat: true, model: reconstructModel(new Map()) };
  }

  const vars = Array.from(
    nonConst.reduce((acc, c) => {
      collectExprNodeVars(c.expr, acc);
      return acc;
    }, new Set<string>()),
  );

  // 3. Solve with DpllTSolver (NLSAT CAD + HC4)
  const theoryLiterals = new Map<number, NonlinearConstraint>();
  const clauses: number[][] = [];
  const box = new Map<string, Interval>();
  for (const v of vars) box.set(v, new Interval(-1e5, 1e5));

  for (let i = 0; i < nonConst.length; i++) {
    const c = nonConst[i];
    if (!c) continue;
    theoryLiterals.set(i + 1, c);
    clauses.push([i + 1]);
  }
  const problem: SmtProblem = { clauses, theoryLiterals, initialBox: box, useNlsat: true };
  const smtRes = new DpllTSolver(problem).solve(box);
  if (smtRes.status === "UNSAT") {
    return { isSat: false };
  }
  const modelMap = new Map<string, number>();
  if (smtRes.solutionBox) {
    for (const [k, iv] of smtRes.solutionBox.entries()) {
      modelMap.set(k, iv.mid);
    }
  }
  const refined = refineModelForIntegers(nonConst, modelMap, intVars);
  return { isSat: true, model: reconstructModel(refined) };
}

function substExprNode(node: ExprNode, targetVar: string, replacement: ExprNode): ExprNode {
  switch (node.kind) {
    case "var":
      return node.name === targetVar ? replacement : node;
    case "const":
      return node;
    case "neg":
    case "sqr":
    case "sqrt":
    case "sin":
    case "cos":
      return { kind: node.kind, child: substExprNode(node.child, targetVar, replacement) };
    case "add":
    case "sub":
    case "mul":
    case "div":
    case "pow":
      return {
        kind: node.kind,
        left: substExprNode(node.left, targetVar, replacement),
        right: substExprNode(node.right, targetVar, replacement),
      };
    case "call":
      return {
        kind: "call",
        fn: node.fn,
        args: node.args.map((a) => substExprNode(a, targetVar, replacement)),
      };
  }
}

function formatCounterexampleMap(m: Map<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of m.entries()) {
    if (k.includes("__ssa_")) continue;
    const displayKey = k === "__result" ? "\\result" : k.startsWith("__old_") ? `\\old(${k.slice(6)})` : k;
    out[displayKey] = Number.isFinite(v) ? Number(v.toFixed(6)) : v;
  }
  return out;
}

// =============================================================================
// Assigns Frame Condition Verification
// =============================================================================

function collectMutations(
  stmts: IRStmt[],
  locals: Set<string>,
  aliasMap: Map<string, string>,
  routine: IRRoutine,
): { target: string; line: number; col: number }[] {
  const writes: { target: string; line: number; col: number }[] = [];

  for (const s of stmts) {
    switch (s.kind) {
      case "decl":
        locals.add(s.name);
        if (s.aliasOf) aliasMap.set(s.name, s.aliasOf);
        break;
      case "assign": {
        // Return variable assignment in Fortran function is not an external state mutation
        if (routine.returnVar && s.target === routine.returnVar) {
          break;
        }
        const isParam = routine.params.some((p) => p.name === s.target);
        const isGlobal = routine.globals.has(s.target);
        const isLocal = locals.has(s.target);
        if (isParam || isGlobal || (routine.kind === "function" && !isLocal && routine.globals.size === 0)) {
          // Note: for C, any variable not in `locals` (or any parameter) is non-local state
          if (isParam || isGlobal || !isLocal) {
            writes.push({ target: s.target, line: s.line, col: s.col });
          }
        }
        break;
      }
      case "nonlocal_write": {
        // Resolve local pointer alias if e.g. `*q = ...` where `int *q = p;`
        let resolvedTarget = s.target;
        if (s.target.startsWith("*")) {
          const ptr = s.target.slice(1);
          const aliased = aliasMap.get(ptr);
          if (aliased) resolvedTarget = `*${aliased}`;
        }
        // Ignore writes to local arrays declared inside the routine
        if (resolvedTarget.endsWith("[]")) {
          const arrName = resolvedTarget.slice(0, -2);
          if (locals.has(arrName) && !routine.params.some((p) => p.name === arrName)) {
            break;
          }
        }
        writes.push({ target: resolvedTarget, line: s.line, col: s.col });
        break;
      }
      case "if":
        writes.push(...collectMutations(s.thenBody, new Set(locals), new Map(aliasMap), routine));
        writes.push(...collectMutations(s.elseBody, new Set(locals), new Map(aliasMap), routine));
        break;
      case "while":
        writes.push(...collectMutations(s.body, new Set(locals), new Map(aliasMap), routine));
        break;
      case "for": {
        const innerLocals = new Set(locals);
        const innerAliases = new Map(aliasMap);
        if (s.init) writes.push(...collectMutations([s.init], innerLocals, innerAliases, routine));
        writes.push(...collectMutations(s.body, innerLocals, innerAliases, routine));
        if (s.step) writes.push(...collectMutations([s.step], innerLocals, innerAliases, routine));
        break;
      }
      case "return":
        break;
    }
  }

  return writes;
}

function isTargetAllowedByAssigns(target: string, allowedTargets: Set<string>): boolean {
  if (allowedTargets.has(target)) return true;
  // e.g. `*p` allowed if `*p` or `p[..]` or `p` is in allowedTargets
  if (target.startsWith("*")) {
    const base = target.slice(1);
    if (allowedTargets.has(`*${base}`) || allowedTargets.has(`${base}[..]`) || allowedTargets.has(base)) {
      return true;
    }
  }
  if (target.endsWith("[]")) {
    const base = target.slice(0, -2);
    if (allowedTargets.has(base) || allowedTargets.has(`${base}[..]`) || allowedTargets.has(`*${base}`)) {
      return true;
    }
  }
  const arrowIdx = target.indexOf("->");
  if (arrowIdx !== -1) {
    const base = target.slice(0, arrowIdx);
    if (allowedTargets.has(`*${base}`) || allowedTargets.has(base)) return true;
  }
  const dotIdx = target.indexOf(".");
  if (dotIdx !== -1) {
    const base = target.slice(0, dotIdx);
    if (allowedTargets.has(base)) return true;
  }
  return false;
}

function verifyAssignsClauses(contract: ParsedAcslContract, routine: IRRoutine, diagnostics: AcslDiagnostic[]): void {
  if (contract.assigns.length === 0) return;

  const allowedTargets = new Set<string>();
  let explicitNothing = false;
  for (const ac of contract.assigns) {
    if (ac.isNothing) explicitNothing = true;
    for (const t of ac.targets) {
      allowedTargets.add(t.replace(/\s+/g, ""));
    }
  }

  const locals = new Set<string>();
  const aliasMap = new Map<string, string>();
  const writes = collectMutations(routine.body, locals, aliasMap, routine);

  // Deduplicate identical line+target violations
  const seen = new Set<string>();
  for (const w of writes) {
    if (isTargetAllowedByAssigns(w.target, allowedTargets)) continue;
    const key = `${w.line}:${w.target}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const clauseDesc =
      explicitNothing && allowedTargets.size === 0
        ? "assigns \\nothing"
        : `assigns ${Array.from(allowedTargets).join(", ")}`;
    diagnostics.push({
      code: "ACSL_ASSIGNS_VIOLATION",
      severity: "error",
      message: `Frame condition violation in '${routine.name}': modification of '${w.target}' violates '${clauseDesc}'.`,
      line: w.line,
      col: w.col,
      column: w.col,
      routineName: routine.name,
    });
  }
}

// =============================================================================
// Symbolic Path Execution, Loop Verification, and Termination Checking
// =============================================================================

interface SymPath {
  constraints: NonlinearConstraint[];
  env: Map<string, ExprNode>;
  returned: boolean;
  intVars: Set<string>;
}

function collectModifiedVarsInStmts(stmts: IRStmt[], out: Set<string>): void {
  for (const s of stmts) {
    if (s.kind === "assign") out.add(s.target);
    else if (s.kind === "if") {
      collectModifiedVarsInStmts(s.thenBody, out);
      collectModifiedVarsInStmts(s.elseBody, out);
    } else if (s.kind === "while") {
      collectModifiedVarsInStmts(s.body, out);
    } else if (s.kind === "for") {
      if (s.init) collectModifiedVarsInStmts([s.init], out);
      collectModifiedVarsInStmts(s.body, out);
      if (s.step) collectModifiedVarsInStmts([s.step], out);
    }
  }
}

function applyAssignToPath(
  path: SymPath,
  target: string,
  op: "=" | "+=" | "-=" | "*=" | "/=",
  rhsIr: IRExpr,
  ssaCounter: { count: number },
  routineReturnVar?: string,
): void {
  const rhsNode = irExprToExprNode(rhsIr, path.env);
  if (!rhsNode) {
    const fresh = `${target}__ssa_${++ssaCounter.count}`;
    if (path.intVars.has(target)) path.intVars.add(fresh);
    path.env.set(target, { kind: "var", name: fresh });
    return;
  }

  let combined: ExprNode = rhsNode;
  if (op !== "=") {
    const prev = path.env.get(target) ?? { kind: "var", name: target };
    const binKind = op === "+=" ? "add" : op === "-=" ? "sub" : op === "*=" ? "mul" : "div";
    combined = { kind: binKind, left: prev, right: rhsNode };
  }

  const fresh = `${target}__ssa_${++ssaCounter.count}`;
  if (path.intVars.has(target)) path.intVars.add(fresh);
  path.constraints.push(makeConstraint({ kind: "var", name: fresh }, "==", combined, path.intVars));
  path.env.set(target, { kind: "var", name: fresh });

  if (routineReturnVar && target === routineReturnVar) {
    path.env.set("__result", { kind: "var", name: fresh });
    path.constraints.push(
      makeConstraint({ kind: "var", name: "__result" }, "==", { kind: "var", name: fresh }, path.intVars),
    );
  }
}

function executeStraightPaths(
  stmts: IRStmt[],
  initialPaths: SymPath[],
  ssaCounter: { count: number },
  loopContractsByLine: Map<number, ParsedAcslContract>,
  routine: IRRoutine,
  diagnostics: AcslDiagnostic[],
  maxSpacerFrames: number,
  maxPaths = 32,
): SymPath[] {
  let paths = initialPaths;

  for (const s of stmts) {
    if (paths.length === 0) break;

    if (s.kind === "decl") {
      for (const p of paths) {
        if (p.returned) continue;
        if (s.isInt) p.intVars.add(s.name);
        if (s.init) {
          applyAssignToPath(p, s.name, "=", s.init, ssaCounter, routine.returnVar);
        } else {
          p.env.set(s.name, { kind: "var", name: s.name });
        }
      }
      continue;
    }

    if (s.kind === "assign") {
      for (const p of paths) {
        if (p.returned) continue;
        applyAssignToPath(p, s.target, s.op, s.expr, ssaCounter, routine.returnVar);
      }
      continue;
    }

    if (s.kind === "return") {
      for (const p of paths) {
        if (p.returned) continue;
        if (s.expr) {
          const retNode = irExprToExprNode(s.expr, p.env);
          if (retNode) {
            p.constraints.push(makeConstraint({ kind: "var", name: "__result" }, "==", retNode, p.intVars));
            p.env.set("__result", retNode);
          }
        }
        p.returned = true;
      }
      continue;
    }

    if (s.kind === "if") {
      const nextPaths: SymPath[] = [];
      for (const p of paths) {
        if (p.returned) {
          nextPaths.push(p);
          continue;
        }
        if (nextPaths.length >= maxPaths) {
          nextPaths.push(p);
          continue;
        }

        const thenBranches = irCondToDnfConstraints(s.cond, true, p.env, p.intVars);
        for (const br of thenBranches) {
          const thenPath: SymPath = {
            constraints: [...p.constraints, ...br],
            env: new Map(p.env),
            returned: false,
            intVars: new Set(p.intVars),
          };
          const satCheck = checkConstraintsSat(thenPath.constraints, thenPath.intVars, false, maxSpacerFrames);
          if (satCheck.isSat) {
            const executed = executeStraightPaths(
              s.thenBody,
              [thenPath],
              ssaCounter,
              loopContractsByLine,
              routine,
              diagnostics,
              maxSpacerFrames,
              maxPaths,
            );
            nextPaths.push(...executed);
          }
        }

        const elseBranches = irCondToDnfConstraints(s.cond, false, p.env, p.intVars);
        for (const br of elseBranches) {
          const elsePath: SymPath = {
            constraints: [...p.constraints, ...br],
            env: new Map(p.env),
            returned: false,
            intVars: new Set(p.intVars),
          };
          const satCheck = checkConstraintsSat(elsePath.constraints, elsePath.intVars, false, maxSpacerFrames);
          if (satCheck.isSat) {
            const executed = executeStraightPaths(
              s.elseBody,
              [elsePath],
              ssaCounter,
              loopContractsByLine,
              routine,
              diagnostics,
              maxSpacerFrames,
              maxPaths,
            );
            nextPaths.push(...executed);
          }
        }
      }
      paths = nextPaths;
      continue;
    }

    if (s.kind === "while" || s.kind === "for") {
      const loopContract = loopContractsByLine.get(s.line);
      if (s.kind === "for" && s.init) {
        paths = executeStraightPaths(
          [s.init],
          paths,
          ssaCounter,
          loopContractsByLine,
          routine,
          diagnostics,
          maxSpacerFrames,
          maxPaths,
        );
      }

      const guardIr: IRExpr = s.cond ?? { kind: "boolean", value: true };
      const bodyWithStep: IRStmt[] = s.kind === "for" && s.step ? [...s.body, s.step] : s.body;

      paths = verifyAndSummarizeLoop(
        s.line,
        guardIr,
        bodyWithStep,
        paths,
        loopContract,
        ssaCounter,
        routine,
        diagnostics,
        maxSpacerFrames,
      );
      continue;
    }
  }

  return paths;
}

function verifyAndSummarizeLoop(
  loopLine: number,
  guardIr: IRExpr,
  bodyStmts: IRStmt[],
  entryPaths: SymPath[],
  loopContract: ParsedAcslContract | undefined,
  ssaCounter: { count: number },
  routine: IRRoutine,
  diagnostics: AcslDiagnostic[],
  maxSpacerFrames: number,
): SymPath[] {
  const modifiedVars = new Set<string>();
  collectModifiedVarsInStmts(bodyStmts, modifiedVars);

  // Build symbolic loop state variables (current-state varNames = original variable names)
  const sampleIntVars = new Set<string>(entryPaths[0]?.intVars ?? []);
  for (const mv of modifiedVars) {
    if (!sampleIntVars.has(mv) && routine.params.some((p) => p.name === mv && p.isInt)) {
      sampleIntVars.add(mv);
    }
  }

  const loopVars = Array.from(
    new Set([...modifiedVars, ...routine.params.map((p) => p.name), ...Array.from(sampleIntVars)]),
  );

  // Symbolic environment representing arbitrary state at loop head
  const headEnv = new Map<string, ExprNode>();
  for (const v of loopVars) {
    headEnv.set(v, { kind: "var", name: v });
  }

  // Execute one symbolic iteration of loop body from headEnv -> nextEnv
  const guardDnf = irCondToDnfConstraints(guardIr, true, headEnv, sampleIntVars);
  const bodyInitialPaths: SymPath[] = guardDnf.map((gc) => ({
    constraints: [...gc],
    env: new Map(headEnv),
    returned: false,
    intVars: new Set(sampleIntVars),
  }));

  const emptyLoopMap = new Map<number, ParsedAcslContract>();
  const bodyExitPaths = executeStraightPaths(
    bodyStmts,
    bodyInitialPaths,
    ssaCounter,
    emptyLoopMap,
    routine,
    diagnostics,
    maxSpacerFrames,
    16,
  );

  // Build primed transition constraints for each body path: v_prime == nextEnv(v)
  const transitionPaths: {
    constraints: NonlinearConstraint[];
    nextEnv: Map<string, ExprNode>;
    intVars: Set<string>;
  }[] = bodyExitPaths.map((bp) => {
    const nextEnv = new Map<string, ExprNode>();
    const transConstraints = [...bp.constraints];
    const stepIntVars = new Set(bp.intVars);
    for (const v of loopVars) {
      const primed = `${v}_prime`;
      if (stepIntVars.has(v)) stepIntVars.add(primed);
      const postVal = bp.env.get(v) ?? { kind: "var", name: v };
      transConstraints.push(makeConstraint({ kind: "var", name: primed }, "==", postVal, stepIntVars));
      nextEnv.set(v, { kind: "var", name: primed });
    }
    return { constraints: transConstraints, nextEnv, intVars: stepIntVars };
  });

  // 1. Verify explicit loop invariants (Initiation + Consecution)
  const verifiedInvConstraints: NonlinearConstraint[] = [];
  if (loopContract && loopContract.loopInvariants.length > 0) {
    for (const invClause of loopContract.loopInvariants) {
      if (!invClause.expr) continue;

      // 1a. Initiation: entryPath => inv(entryPath.env)
      let initFailed = false;
      for (const ep of entryPaths) {
        const negInvDnf = boolExprToDnfConstraints(negateBoolExpr(invClause.expr), ep.env, ep.intVars);
        for (const negBranch of negInvDnf) {
          const check = checkConstraintsSat([...ep.constraints, ...negBranch], ep.intVars, true, maxSpacerFrames);
          if (check.isSat) {
            diagnostics.push({
              code: "ACSL_LOOP_INVARIANT_VIOLATION",
              severity: "error",
              message: `Loop invariant '${invClause.raw}' fails initiation before loop at line ${loopLine}.`,
              line: invClause.line,
              col: 1,
              column: 1,
              routineName: routine.name,
              counterexample: check.model,
            });
            initFailed = true;
            break;
          }
        }
        if (initFailed) break;
      }

      // 1b. Consecution: Inv(vars) & Guard(vars) & Step(vars, vars') => Inv(vars')
      if (!initFailed) {
        const invDnf = boolExprToDnfConstraints(invClause.expr, headEnv, sampleIntVars);
        const unmodifiedEntryConstraints: NonlinearConstraint[] = [];
        // Constraints from entryPaths that mention only unmodified variables hold across every iteration
        for (const c of entryPaths[0]?.constraints ?? []) {
          const cv = new Set<string>();
          collectExprNodeVars(c.expr, cv);
          if (Array.from(cv).every((v) => !modifiedVars.has(v) && !v.includes("__ssa_"))) {
            unmodifiedEntryConstraints.push(c);
          }
        }

        let consFailed = false;
        let lastCti: Record<string, number> | undefined;
        for (const invBranch of invDnf) {
          for (const tp of transitionPaths) {
            const negNextInvDnf = boolExprToDnfConstraints(negateBoolExpr(invClause.expr), tp.nextEnv, tp.intVars);
            for (const negNext of negNextInvDnf) {
              const check = checkConstraintsSat(
                [...unmodifiedEntryConstraints, ...invBranch, ...tp.constraints, ...negNext],
                tp.intVars,
                false,
                maxSpacerFrames,
              );
              if (check.isSat) {
                // Attempt Craig Interpolation strengthening from entry state vs !Inv'
                const linA: LinearConstraint[] = [];
                for (const c of entryPaths[0]?.constraints ?? []) {
                  const lc = CraigInterpolator.toLinearConstraints(c);
                  if (lc) linA.push(...lc);
                }
                const linB: LinearConstraint[] = [];
                for (const c of [...tp.constraints, ...negNext]) {
                  const lc = CraigInterpolator.toLinearConstraints(c);
                  if (lc) linB.push(...lc);
                }
                let strengthened = false;
                if (linA.length > 0 && linB.length > 0) {
                  const interp = CraigInterpolator.interpolateLRA(linA, linB);
                  if (interp.status === "INTERPOLANT_FOUND" && interp.interpolant) {
                    const checkWithInterp = checkConstraintsSat(
                      [...unmodifiedEntryConstraints, ...invBranch, interp.interpolant, ...tp.constraints, ...negNext],
                      tp.intVars,
                      false,
                      maxSpacerFrames,
                    );
                    if (!checkWithInterp.isSat) {
                      strengthened = true;
                    }
                  }
                }
                if (!strengthened) {
                  consFailed = true;
                  lastCti = check.model;
                  break;
                }
              }
            }
            if (consFailed) break;
          }
          if (consFailed) break;
        }

        if (consFailed) {
          diagnostics.push({
            code: "ACSL_LOOP_INVARIANT_VIOLATION",
            severity: "error",
            message: `Loop invariant '${invClause.raw}' is not preserved across loop iteration at line ${loopLine}.`,
            line: invClause.line,
            col: 1,
            column: 1,
            routineName: routine.name,
            counterexample: lastCti,
          });
        } else {
          for (const invBranch of invDnf) {
            verifiedInvConstraints.push(...invBranch);
          }
        }
      }
    }
  }

  // 2. Verify `decreases <rankExpr>;` termination conditions
  if (loopContract && loopContract.decreases.length > 0) {
    // Collect unmodified entry constraints
    const unmodifiedEntryConstraints: NonlinearConstraint[] = [];
    for (const c of entryPaths[0]?.constraints ?? []) {
      const cv = new Set<string>();
      collectExprNodeVars(c.expr, cv);
      if (Array.from(cv).every((v) => !modifiedVars.has(v) && !v.includes("__ssa_"))) {
        unmodifiedEntryConstraints.push(c);
      }
    }
    const loopAssumptions = [...unmodifiedEntryConstraints, ...verifiedInvConstraints];

    for (const decClause of loopContract.decreases) {
      if (!decClause.term) continue;
      const rankHead = acslTermToExprNode(decClause.term, headEnv);

      // 2a. Non-negativity: under Guard (& Inv), rank >= 0
      const negRank = makeConstraint(rankHead, "<", { kind: "const", value: 0 }, sampleIntVars);
      let nonNegFailed = false;
      let nonNegModel: Record<string, number> | undefined;

      for (const gc of guardDnf) {
        const directCheck = checkConstraintsSat(
          [...loopAssumptions, ...gc, negRank],
          sampleIntVars,
          false,
          maxSpacerFrames,
        );
        if (directCheck.isSat) {
          // If no explicit loop invariant was given, check reachability via CHC/SpacerEngine from entryPaths
          let provenByChc = false;
          if (verifiedInvConstraints.length === 0 && entryPaths.length > 0) {
            const ep = entryPaths[0];
            if (ep) {
              const initConstraints = [...ep.constraints];
              for (const v of loopVars) {
                const initVal = ep.env.get(v) ?? { kind: "var", name: v };
                initConstraints.push(makeConstraint({ kind: "var", name: v }, "==", initVal, ep.intVars));
              }
              const chc = new ChcSystem();
              const primedVars = loopVars.map((v) => `${v}_prime`);
              chc.addPredicate({
                name: "LoopInv",
                arity: loopVars.length,
                varNames: loopVars,
                types: loopVars.map((v) => (sampleIntVars.has(v) ? "int" : "real")),
              });
              chc.addFact("LoopInv", loopVars, initConstraints);
              for (const tp of transitionPaths) {
                chc.addRule(
                  { name: "LoopInv", args: primedVars },
                  [{ name: "LoopInv", args: loopVars }],
                  tp.constraints,
                  "LoopStep",
                );
              }
              chc.addQuery([{ name: "LoopInv", args: loopVars }], [negRank], "Query_RankNonNeg");
              const spacerRes = new SpacerEngine(chc, { maxDepth: maxSpacerFrames }).check();
              if (spacerRes.status === "SAFE") {
                provenByChc = true;
              } else if (spacerRes.status === "UNSAFE" && spacerRes.counterexample?.[0]) {
                nonNegModel = formatCounterexampleMap(spacerRes.counterexample[0].state);
              }
            }
          }
          if (!provenByChc) {
            nonNegFailed = true;
            nonNegModel = nonNegModel ?? directCheck.model;
            break;
          }
        }
      }

      if (nonNegFailed) {
        diagnostics.push({
          code: "ACSL_TERMINATION_VIOLATION",
          severity: "error",
          message: `Termination ranking expression in '${decClause.raw}' may become negative while loop guard holds at line ${loopLine}.`,
          line: decClause.line,
          col: 1,
          column: 1,
          routineName: routine.name,
          counterexample: nonNegModel,
        });
      }

      // 2b. Strict decrease: under Guard (& Inv) & Step, rank' < rank (i.e. rank' >= rank must be UNSAT)
      let decFailed = false;
      let decModel: Record<string, number> | undefined;
      for (const tp of transitionPaths) {
        const rankNext = acslTermToExprNode(decClause.term, tp.nextEnv);
        const notDecreasing = makeConstraint(rankNext, ">=", rankHead, tp.intVars);
        const decCheck = checkConstraintsSat(
          [...loopAssumptions, ...tp.constraints, notDecreasing],
          tp.intVars,
          true,
          maxSpacerFrames,
        );
        if (decCheck.isSat) {
          decFailed = true;
          decModel = decCheck.model;
          break;
        }
      }

      if (decFailed) {
        diagnostics.push({
          code: "ACSL_TERMINATION_VIOLATION",
          severity: "error",
          message: `Termination violation: ranking expression in '${decClause.raw}' does not strictly decrease across loop body at line ${loopLine}.`,
          line: decClause.line,
          col: 1,
          column: 1,
          routineName: routine.name,
          counterexample: decModel,
        });
      }
    }
  }

  // 3. Summarize post-loop paths
  const postPaths: SymPath[] = [];
  for (const ep of entryPaths) {
    if (ep.returned) {
      postPaths.push(ep);
      continue;
    }

    const postEnv = new Map(ep.env);
    const postConstraints = [...ep.constraints];
    const postIntVars = new Set(ep.intVars);

    // Havoc variables modified by the loop
    const substEnv = new Map<string, ExprNode>();
    for (const v of loopVars) {
      if (modifiedVars.has(v)) {
        const fresh = `${v}__ssa_${++ssaCounter.count}`;
        if (postIntVars.has(v)) postIntVars.add(fresh);
        postEnv.set(v, { kind: "var", name: fresh });
        substEnv.set(v, { kind: "var", name: fresh });
      } else {
        substEnv.set(v, postEnv.get(v) ?? { kind: "var", name: v });
      }
    }

    // Assert loop invariants at loop exit
    if (loopContract) {
      for (const invClause of loopContract.loopInvariants) {
        if (!invClause.expr) continue;
        const invExitDnf = boolExprToDnfConstraints(invClause.expr, substEnv, postIntVars);
        if (invExitDnf[0]) {
          postConstraints.push(...invExitDnf[0]);
        }
      }
    }

    // Assert negated loop guard at loop exit
    const exitGuardDnf = irCondToDnfConstraints(guardIr, false, substEnv, postIntVars);
    for (const eg of exitGuardDnf) {
      postPaths.push({
        constraints: [...postConstraints, ...eg],
        env: new Map(postEnv),
        returned: false,
        intVars: new Set(postIntVars),
      });
    }
  }

  return postPaths;
}

function verifyRoutineContract(
  contract: ParsedAcslContract,
  routine: IRRoutine,
  loopContractsByLine: Map<number, ParsedAcslContract>,
  diagnostics: AcslDiagnostic[],
  maxSpacerFrames: number,
): void {
  // 1. Frame condition check
  verifyAssignsClauses(contract, routine, diagnostics);

  if (contract.ensures.length === 0 && contract.requires.length === 0) {
    return;
  }

  // 2. Build entry symbolic state
  const initEnv = new Map<string, ExprNode>();
  const intVars = new Set<string>();
  for (const p of routine.params) {
    initEnv.set(p.name, { kind: "var", name: p.name });
    if (p.isInt) intVars.add(p.name);
  }
  if (routine.returnIsInt) {
    intVars.add("__result");
  }
  if (routine.returnVar) {
    initEnv.set(routine.returnVar, { kind: "var", name: "__result" });
  }

  // Encode `requires` preconditions into DNF entry paths
  let entryPaths: SymPath[] = [
    {
      constraints: [],
      env: initEnv,
      returned: false,
      intVars,
    },
  ];

  // Bind \old(p) == p
  for (const p of routine.params) {
    const oldName = `__old_${p.name}`;
    if (p.isInt) intVars.add(oldName);
    entryPaths[0]?.constraints.push(
      makeConstraint({ kind: "var", name: oldName }, "==", { kind: "var", name: p.name }, intVars),
    );
  }

  for (const req of contract.requires) {
    if (!req.expr) continue;
    const reqDnf = boolExprToDnfConstraints(req.expr, initEnv, intVars);
    const nextEntry: SymPath[] = [];
    for (const ep of entryPaths) {
      for (const reqBranch of reqDnf) {
        nextEntry.push({
          constraints: [...ep.constraints, ...reqBranch],
          env: new Map(ep.env),
          returned: false,
          intVars: new Set(ep.intVars),
        });
      }
    }
    entryPaths = nextEntry;
  }

  // 3. Execute routine body symbolically (handling branches & nested loop contracts)
  const ssaCounter = { count: 0 };
  const exitPaths = executeStraightPaths(
    routine.body,
    entryPaths,
    ssaCounter,
    loopContractsByLine,
    routine,
    diagnostics,
    maxSpacerFrames,
  );

  // 4. Verify each `ensures` postcondition across all feasible exit paths
  for (const ens of contract.ensures) {
    if (!ens.expr) continue;
    let violated = false;
    for (const ep of exitPaths) {
      const negEnsDnf = boolExprToDnfConstraints(negateBoolExpr(ens.expr), ep.env, ep.intVars);
      for (const negBranch of negEnsDnf) {
        const res = checkConstraintsSat([...ep.constraints, ...negBranch], ep.intVars, true, maxSpacerFrames);
        if (res.isSat) {
          const witnessStr =
            res.model && Object.keys(res.model).length > 0
              ? ` Counterexample: ${Object.entries(res.model)
                  .map(([k, v]) => `${k}=${v}`)
                  .join(", ")}.`
              : "";
          diagnostics.push({
            code: "ACSL_ENSURES_VIOLATION",
            severity: "error",
            message: `Postcondition '${ens.raw}' in '${routine.name}' can be violated.${witnessStr}`,
            line: ens.line,
            col: 1,
            column: 1,
            routineName: routine.name,
            counterexample: res.model,
          });
          violated = true;
          break;
        }
      }
      if (violated) break;
    }
  }
}

function findStmtLoopAtLine(stmts: IRStmt[], targetLine: number): Extract<IRStmt, { kind: "while" | "for" }> | null {
  for (const s of stmts) {
    if ((s.kind === "while" || s.kind === "for") && s.line === targetLine) {
      return s;
    }
    if (s.kind === "if") {
      const t = findStmtLoopAtLine(s.thenBody, targetLine);
      if (t) return t;
      const e = findStmtLoopAtLine(s.elseBody, targetLine);
      if (e) return e;
    }
    if (s.kind === "while" || s.kind === "for") {
      const inner = findStmtLoopAtLine(s.body, targetLine);
      if (inner) return inner;
    }
  }
  return null;
}

// =============================================================================
// Public Verification Entrypoint
// =============================================================================

export function verifyAcslContracts(
  source: string,
  language: AcslLanguage,
  options?: AcslVerificationOptions,
): AcslVerificationResult {
  const maxSpacerFrames = options?.maxSpacerFrames ?? 15;
  const contracts = extractAcslContracts(source, language);
  const routines = language === "c" ? parseCRoutines(source) : parseFortranRoutines(source);
  const diagnostics: AcslDiagnostic[] = [];

  for (const c of contracts) {
    for (const err of c.parseErrors) {
      diagnostics.push({
        code: "ACSL_PARSE_ERROR",
        severity: "error",
        message: err.message,
        line: err.line,
        col: 1,
        column: 1,
        routineName: c.routineName,
      });
    }
  }

  const routinesByName = new Map<string, IRRoutine>();
  for (const r of routines) {
    routinesByName.set(r.name, r);
  }

  const loopContractsByRoutine = new Map<string, Map<number, ParsedAcslContract>>();
  const handledLoops = new Set<string>();

  for (const c of contracts) {
    if (c.targetKind === "loop") {
      const rName = c.routineName ?? "__script__";
      let m = loopContractsByRoutine.get(rName);
      if (!m) {
        m = new Map<number, ParsedAcslContract>();
        loopContractsByRoutine.set(rName, m);
      }
      m.set(c.targetLine, c);
    }
  }

  for (const c of contracts) {
    if (c.targetKind === "function" || c.targetKind === "subroutine") {
      const routine = routinesByName.get(c.targetName);
      if (!routine) continue;
      const loopMap = loopContractsByRoutine.get(routine.name) ?? new Map<number, ParsedAcslContract>();
      for (const lineKey of loopMap.keys()) {
        handledLoops.add(`${routine.name}:${lineKey}`);
      }
      verifyRoutineContract(c, routine, loopMap, diagnostics, maxSpacerFrames);
    }
  }

  // Verify any standalone loop contracts (whose enclosing routine did not have a routine-level ACSL contract)
  for (const c of contracts) {
    if (c.targetKind !== "loop") continue;
    const rName = c.routineName ?? "__script__";
    if (handledLoops.has(`${rName}:${c.targetLine}`)) continue;

    const routine = routinesByName.get(rName) ?? routines[0];
    if (!routine) continue;
    const loopStmt = findStmtLoopAtLine(routine.body, c.targetLine);
    if (!loopStmt) continue;

    const intVars = new Set<string>();
    const headEnv = new Map<string, ExprNode>();
    for (const p of routine.params) {
      headEnv.set(p.name, { kind: "var", name: p.name });
      if (p.isInt) intVars.add(p.name);
    }
    const ssaCounter = { count: 0 };
    const initStmt = loopStmt.kind === "for" && loopStmt.init ? [loopStmt.init] : [];
    const entryPaths = executeStraightPaths(
      initStmt,
      [{ constraints: [], env: headEnv, returned: false, intVars }],
      ssaCounter,
      new Map(),
      routine,
      diagnostics,
      maxSpacerFrames,
    );
    const guardIr: IRExpr = loopStmt.cond ?? { kind: "boolean", value: true };
    const bodyWithStep: IRStmt[] =
      loopStmt.kind === "for" && loopStmt.step ? [...loopStmt.body, loopStmt.step] : loopStmt.body;

    verifyAndSummarizeLoop(
      loopStmt.line,
      guardIr,
      bodyWithStep,
      entryPaths,
      c,
      ssaCounter,
      routine,
      diagnostics,
      maxSpacerFrames,
    );
  }

  return {
    verified: diagnostics.length === 0,
    contractsChecked: contracts.length,
    contracts,
    diagnostics,
  };
}

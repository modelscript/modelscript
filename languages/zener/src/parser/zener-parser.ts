// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/zener — Indentation-Aware Starlark (`.zen`) Parser.
 *
 * Uses the native WebAssembly GLR parser for tokenization/line recovery, then
 * builds a complete Starlark statement & expression AST supporting multi-line
 * expressions, `load()`, `def`, `for`, `if/elif/else`, list comprehensions,
 * dicts, tuples, and keyword-argument component calls.
 */

import type { ZenerDiagnostic, ZenerExpr, ZenerFileAst, ZenerParamDef, ZenerStmt } from "../types.js";
import { parseZenerLinesViaWasm } from "./wasm-loader.js";

type TokKind = "number" | "string" | "ident" | "op" | "punct" | "eof";

interface Tok {
  kind: TokKind;
  value: string;
  line: number;
  col: number;
}

interface LogicalLine {
  indent: number;
  line: number;
  tokens: Tok[];
}

const TWO_CHAR_OPS = new Set(["==", "!=", "<=", ">=", "//", "+=", "-=", "*="]);
const SINGLE_OPS = new Set(["+", "-", "*", "/", "%", "<", ">", "="]);
const PUNCT_CHARS = new Set(["(", ")", "[", "]", "{", "}", ",", ":", "."]);

function unescapeString(raw: string, quoteLen: number): string {
  const inner = raw.slice(quoteLen, raw.length - quoteLen);
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === "\\" && i + 1 < inner.length) {
      const next = inner[i + 1]!;
      if (next === "n") out += "\n";
      else if (next === "t") out += "\t";
      else if (next === "r") out += "\r";
      else if (next === "\\" || next === '"' || next === "'") out += next;
      else out += next;
      i++;
    } else {
      out += ch;
    }
  }
  return out;
}

function tokenizeLogicalLines(source: string): { lines: LogicalLine[]; diagnostics: ZenerDiagnostic[] } {
  const lines: LogicalLine[] = [];
  const diagnostics: ZenerDiagnostic[] = [];

  let i = 0;
  let line = 1;
  let col = 0;
  let bracketDepth = 0;
  let currentTokens: Tok[] = [];
  let currentIndent = 0;
  let currentLineNum = 1;
  let atLineStart = true;
  let indentSpaces = 0;

  const flushLine = () => {
    if (currentTokens.length > 0) {
      lines.push({ indent: currentIndent, line: currentLineNum, tokens: currentTokens });
      currentTokens = [];
    }
    atLineStart = true;
    indentSpaces = 0;
  };

  while (i < source.length) {
    const ch = source[i]!;

    if (ch === "\r") {
      i++;
      continue;
    }

    if (ch === "\n") {
      line++;
      col = 0;
      i++;
      if (bracketDepth === 0) {
        flushLine();
      }
      continue;
    }

    if (ch === " " || ch === "\t") {
      if (atLineStart && bracketDepth === 0 && currentTokens.length === 0) {
        indentSpaces += ch === "\t" ? 4 : 1;
      }
      col++;
      i++;
      continue;
    }

    if (ch === "#") {
      while (i < source.length && source[i] !== "\n") {
        i++;
        col++;
      }
      continue;
    }

    // Line continuation backslash
    if (ch === "\\" && (source[i + 1] === "\n" || (source[i + 1] === "\r" && source[i + 2] === "\n"))) {
      i += source[i + 1] === "\r" ? 3 : 2;
      line++;
      col = 0;
      continue;
    }

    if (atLineStart && currentTokens.length === 0) {
      currentIndent = indentSpaces;
      currentLineNum = line;
      atLineStart = false;
    }

    // String literal (including triple-quoted)
    if (ch === '"' || ch === "'") {
      const startLine = line;
      const startCol = col;
      const isTriple = source.slice(i, i + 3) === ch.repeat(3);
      const quoteLen = isTriple ? 3 : 1;
      const delim = ch.repeat(quoteLen);
      let j = i + quoteLen;
      let closed = false;
      while (j < source.length) {
        if (source[j] === "\\") {
          j += 2;
          continue;
        }
        if (source.slice(j, j + quoteLen) === delim) {
          j += quoteLen;
          closed = true;
          break;
        }
        if (source[j] === "\n") {
          if (!isTriple) break;
          line++;
          col = 0;
        }
        j++;
      }
      if (!closed) {
        diagnostics.push({
          code: "Z1001",
          severity: "error",
          message: `Unterminated string literal at line ${startLine}.`,
          span: { startOffset: i, endOffset: j, line: startLine },
        });
      }
      const raw = source.slice(i, j);
      currentTokens.push({
        kind: "string",
        value: closed ? unescapeString(raw, quoteLen) : raw.slice(quoteLen),
        line: startLine,
        col: startCol,
      });
      i = j;
      col += raw.length;
      continue;
    }

    // Number literal
    if (/[0-9]/.test(ch) || (ch === "." && i + 1 < source.length && /[0-9]/.test(source[i + 1]!))) {
      const startCol = col;
      let j = i;
      if (source.slice(i, i + 2).toLowerCase() === "0x") {
        j += 2;
        while (j < source.length && /[0-9a-fA-F_]/.test(source[j]!)) j++;
      } else {
        while (j < source.length && /[0-9_]/.test(source[j]!)) j++;
        if (source[j] === "." && j + 1 < source.length && /[0-9]/.test(source[j + 1]!)) {
          j++;
          while (j < source.length && /[0-9_]/.test(source[j]!)) j++;
        }
        if (source[j] === "e" || source[j] === "E") {
          j++;
          if (source[j] === "+" || source[j] === "-") j++;
          while (j < source.length && /[0-9_]/.test(source[j]!)) j++;
        }
      }
      const raw = source.slice(i, j);
      currentTokens.push({ kind: "number", value: raw.replace(/_/g, ""), line, col: startCol });
      col += j - i;
      i = j;
      continue;
    }

    // Identifier / keyword
    if (/[A-Za-z_]/.test(ch)) {
      const startCol = col;
      let j = i + 1;
      while (j < source.length && /[A-Za-z0-9_]/.test(source[j]!)) j++;
      const word = source.slice(i, j);
      currentTokens.push({ kind: "ident", value: word, line, col: startCol });
      col += j - i;
      i = j;
      continue;
    }

    // Two-character operator
    const two = source.slice(i, i + 2);
    if (TWO_CHAR_OPS.has(two)) {
      currentTokens.push({ kind: "op", value: two, line, col });
      i += 2;
      col += 2;
      continue;
    }

    if (PUNCT_CHARS.has(ch)) {
      if (ch === "(" || ch === "[" || ch === "{") bracketDepth++;
      else if (ch === ")" || ch === "]" || ch === "}") bracketDepth = Math.max(0, bracketDepth - 1);
      currentTokens.push({ kind: "punct", value: ch, line, col });
      i++;
      col++;
      continue;
    }

    if (SINGLE_OPS.has(ch)) {
      currentTokens.push({ kind: "op", value: ch, line, col });
      i++;
      col++;
      continue;
    }

    diagnostics.push({
      code: "Z1001",
      severity: "error",
      message: `Unexpected character '${ch}' at line ${line}.`,
      span: { startOffset: i, endOffset: i + 1, line },
    });
    i++;
    col++;
  }

  flushLine();
  return { lines, diagnostics };
}

class ExprParser {
  private pos = 0;

  constructor(private readonly tokens: Tok[]) {}

  peek(offset = 0): Tok {
    return this.tokens[this.pos + offset] ?? { kind: "eof", value: "", line: 0, col: 0 };
  }

  consume(): Tok {
    const tok = this.peek();
    if (this.pos < this.tokens.length) this.pos++;
    return tok;
  }

  match(kind: TokKind, value?: string): boolean {
    const t = this.peek();
    if (t.kind !== kind) return false;
    if (value !== undefined && t.value !== value) return false;
    this.pos++;
    return true;
  }

  expect(kind: TokKind, value?: string): Tok {
    const t = this.peek();
    if (t.kind !== kind || (value !== undefined && t.value !== value)) {
      throw new Error(`Expected '${value ?? kind}' but got '${t.value || "EOF"}' at line ${t.line}`);
    }
    return this.consume();
  }

  isAtEnd(): boolean {
    return this.pos >= this.tokens.length;
  }

  parseExpr(): ZenerExpr {
    const expr = this.parseOr();
    if (this.peek().kind === "ident" && this.peek().value === "if") {
      const ifLine = this.consume().line;
      const cond = this.parseOr();
      this.expect("ident", "else");
      const elseBody = this.parseExpr();
      return { kind: "ifexpr", body: expr, cond, elseBody, line: ifLine };
    }
    return expr;
  }

  private parseOr(): ZenerExpr {
    let left = this.parseAnd();
    while (this.peek().kind === "ident" && this.peek().value === "or") {
      const tok = this.consume();
      left = { kind: "binary", op: "or", left, right: this.parseAnd(), line: tok.line };
    }
    return left;
  }

  private parseAnd(): ZenerExpr {
    let left = this.parseNot();
    while (this.peek().kind === "ident" && this.peek().value === "and") {
      const tok = this.consume();
      left = { kind: "binary", op: "and", left, right: this.parseNot(), line: tok.line };
    }
    return left;
  }

  private parseNot(): ZenerExpr {
    if (this.peek().kind === "ident" && this.peek().value === "not") {
      const tok = this.consume();
      return { kind: "unary", op: "not", operand: this.parseNot(), line: tok.line };
    }
    return this.parseComparison();
  }

  private parseComparison(): ZenerExpr {
    let left = this.parseAdditive();
    while (true) {
      const t = this.peek();
      if (
        t.kind === "op" &&
        (t.value === "==" ||
          t.value === "!=" ||
          t.value === "<" ||
          t.value === ">" ||
          t.value === "<=" ||
          t.value === ">=")
      ) {
        this.consume();
        left = { kind: "binary", op: t.value, left, right: this.parseAdditive(), line: t.line };
        continue;
      }
      if (t.kind === "ident" && t.value === "in") {
        this.consume();
        left = { kind: "binary", op: "in", left, right: this.parseAdditive(), line: t.line };
        continue;
      }
      if (t.kind === "ident" && t.value === "not" && this.peek(1).kind === "ident" && this.peek(1).value === "in") {
        this.consume();
        this.consume();
        left = { kind: "binary", op: "not in", left, right: this.parseAdditive(), line: t.line };
        continue;
      }
      break;
    }
    return left;
  }

  private parseAdditive(): ZenerExpr {
    let left = this.parseMultiplicative();
    while (this.peek().kind === "op" && (this.peek().value === "+" || this.peek().value === "-")) {
      const tok = this.consume();
      left = { kind: "binary", op: tok.value, left, right: this.parseMultiplicative(), line: tok.line };
    }
    return left;
  }

  private parseMultiplicative(): ZenerExpr {
    let left = this.parseUnary();
    while (
      this.peek().kind === "op" &&
      (this.peek().value === "*" ||
        this.peek().value === "/" ||
        this.peek().value === "//" ||
        this.peek().value === "%")
    ) {
      const tok = this.consume();
      left = { kind: "binary", op: tok.value, left, right: this.parseUnary(), line: tok.line };
    }
    return left;
  }

  private parseUnary(): ZenerExpr {
    if (this.peek().kind === "op" && (this.peek().value === "-" || this.peek().value === "+")) {
      const tok = this.consume();
      return { kind: "unary", op: tok.value as "-" | "+", operand: this.parseUnary(), line: tok.line };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): ZenerExpr {
    let expr = this.parsePrimary();
    while (true) {
      const t = this.peek();
      if (t.kind === "punct" && t.value === ".") {
        this.consume();
        const attrTok = this.expect("ident");
        expr = { kind: "attr", object: expr, attr: attrTok.value, line: t.line };
        continue;
      }
      if (t.kind === "punct" && t.value === "[") {
        this.consume();
        const idx = this.parseExpr();
        this.expect("punct", "]");
        expr = { kind: "index", object: expr, index: idx, line: t.line };
        continue;
      }
      if (t.kind === "punct" && t.value === "(") {
        this.consume();
        const args: Array<{ name?: string | undefined; value: ZenerExpr }> = [];
        while (!(this.peek().kind === "punct" && this.peek().value === ")") && !this.isAtEnd()) {
          if (this.peek().kind === "ident" && this.peek(1).kind === "op" && this.peek(1).value === "=") {
            const kw = this.consume();
            this.consume(); // =
            args.push({ name: kw.value, value: this.parseExpr() });
          } else {
            args.push({ value: this.parseExpr() });
          }
          if (!this.match("punct", ",")) break;
        }
        this.expect("punct", ")");
        expr = { kind: "call", callee: expr, args, line: t.line };
        continue;
      }
      break;
    }
    return expr;
  }

  private parsePrimary(): ZenerExpr {
    const t = this.peek();
    if (t.kind === "number") {
      this.consume();
      return { kind: "number", value: Number(t.value), line: t.line };
    }
    if (t.kind === "string") {
      this.consume();
      return { kind: "string", value: t.value, line: t.line };
    }
    if (t.kind === "ident") {
      this.consume();
      if (t.value === "True") return { kind: "boolean", value: true, line: t.line };
      if (t.value === "False") return { kind: "boolean", value: false, line: t.line };
      if (t.value === "None") return { kind: "none", line: t.line };
      return { kind: "ident", name: t.value, line: t.line };
    }
    if (t.kind === "punct" && t.value === "(") {
      this.consume();
      if (this.match("punct", ")")) {
        return { kind: "tuple", elements: [], line: t.line };
      }
      const first = this.parseExpr();
      if (this.match("punct", ",")) {
        const elements = [first];
        while (!(this.peek().kind === "punct" && this.peek().value === ")") && !this.isAtEnd()) {
          elements.push(this.parseExpr());
          if (!this.match("punct", ",")) break;
        }
        this.expect("punct", ")");
        return { kind: "tuple", elements, line: t.line };
      }
      this.expect("punct", ")");
      return first;
    }
    if (t.kind === "punct" && t.value === "[") {
      this.consume();
      if (this.match("punct", "]")) {
        return { kind: "list", elements: [], line: t.line };
      }
      const first = this.parseExpr();
      if (this.peek().kind === "ident" && this.peek().value === "for") {
        this.consume();
        const varTok = this.expect("ident");
        this.expect("ident", "in");
        const iter = this.parseOr();
        let cond: ZenerExpr | undefined;
        if (this.peek().kind === "ident" && this.peek().value === "if") {
          this.consume();
          cond = this.parseExpr();
        }
        this.expect("punct", "]");
        return {
          kind: "listcomp",
          expr: first,
          varName: varTok.value,
          iter,
          ...(cond !== undefined ? { cond } : {}),
          line: t.line,
        };
      }
      const elements = [first];
      while (this.match("punct", ",")) {
        if (this.peek().kind === "punct" && this.peek().value === "]") break;
        elements.push(this.parseExpr());
      }
      this.expect("punct", "]");
      return { kind: "list", elements, line: t.line };
    }
    if (t.kind === "punct" && t.value === "{") {
      this.consume();
      const entries: Array<{ key: ZenerExpr; value: ZenerExpr }> = [];
      while (!(this.peek().kind === "punct" && this.peek().value === "}") && !this.isAtEnd()) {
        const key = this.parseExpr();
        this.expect("punct", ":");
        const value = this.parseExpr();
        entries.push({ key, value });
        if (!this.match("punct", ",")) break;
      }
      this.expect("punct", "}");
      return { kind: "dict", entries, line: t.line };
    }
    throw new Error(`Unexpected token '${t.value || "EOF"}' at line ${t.line}`);
  }
}

function splitTopLevelCommas(tokens: Tok[]): Tok[][] {
  const parts: Tok[][] = [];
  let cur: Tok[] = [];
  let depth = 0;
  for (const t of tokens) {
    if (t.kind === "punct" && (t.value === "(" || t.value === "[" || t.value === "{")) depth++;
    else if (t.kind === "punct" && (t.value === ")" || t.value === "]" || t.value === "}"))
      depth = Math.max(0, depth - 1);
    if (depth === 0 && t.kind === "punct" && t.value === ",") {
      parts.push(cur);
      cur = [];
    } else {
      cur.push(t);
    }
  }
  if (cur.length > 0) parts.push(cur);
  return parts;
}

function findTopLevelAssignOp(tokens: Tok[]): { idx: number; op: "=" | "+=" | "-=" | "*=" } | null {
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind === "punct" && (t.value === "(" || t.value === "[" || t.value === "{")) depth++;
    else if (t.kind === "punct" && (t.value === ")" || t.value === "]" || t.value === "}"))
      depth = Math.max(0, depth - 1);
    if (
      depth === 0 &&
      t.kind === "op" &&
      (t.value === "=" || t.value === "+=" || t.value === "-=" || t.value === "*=")
    ) {
      return { idx: i, op: t.value };
    }
  }
  return null;
}

function parseBlock(
  lines: LogicalLine[],
  startIdx: number,
  minIndent: number,
  diagnostics: ZenerDiagnostic[],
): { stmts: ZenerStmt[]; nextIdx: number } {
  const stmts: ZenerStmt[] = [];
  let idx = startIdx;

  while (idx < lines.length) {
    const ln = lines[idx]!;
    if (ln.indent < minIndent) break;

    const toks = ln.tokens;
    const first = toks[0]!;

    try {
      // pass
      if (first.kind === "ident" && first.value === "pass" && toks.length === 1) {
        stmts.push({ kind: "pass", line: ln.line });
        idx++;
        continue;
      }

      // return
      if (first.kind === "ident" && first.value === "return") {
        const rest = toks.slice(1);
        const value = rest.length > 0 ? new ExprParser(rest).parseExpr() : undefined;
        stmts.push({ kind: "return", ...(value !== undefined ? { value } : {}), line: ln.line });
        idx++;
        continue;
      }

      // load(...)
      if (first.kind === "ident" && first.value === "load" && toks[1]?.kind === "punct" && toks[1]?.value === "(") {
        const closeIdx = toks.length - 1;
        if (toks[closeIdx]?.kind !== "punct" || toks[closeIdx]?.value !== ")") {
          throw new Error(`Malformed load() statement at line ${ln.line}`);
        }
        const inner = toks.slice(2, closeIdx);
        const parts = splitTopLevelCommas(inner).filter((p) => p.length > 0);
        if (parts.length === 0 || parts[0]![0]?.kind !== "string") {
          throw new Error(`load() requires module path string at line ${ln.line}`);
        }
        const modPath = parts[0]![0]!.value;
        const bindings: Array<{ exported: string; local: string }> = [];
        for (let p = 1; p < parts.length; p++) {
          const part = parts[p]!;
          if (part.length === 1 && part[0]?.kind === "string") {
            bindings.push({ exported: part[0].value, local: part[0].value });
          } else if (
            part.length === 3 &&
            part[0]?.kind === "ident" &&
            part[1]?.kind === "op" &&
            part[1]?.value === "=" &&
            part[2]?.kind === "string"
          ) {
            bindings.push({ exported: part[2].value, local: part[0].value });
          } else {
            throw new Error(`Invalid load() binding at line ${ln.line}`);
          }
        }
        stmts.push({ kind: "load", path: modPath, bindings, line: ln.line });
        idx++;
        continue;
      }

      // def name(params):
      if (first.kind === "ident" && first.value === "def") {
        const nameTok = toks[1];
        if (!nameTok || nameTok.kind !== "ident") {
          throw new Error(`Expected function name after 'def' at line ${ln.line}`);
        }
        const colonTok = toks[toks.length - 1];
        const closeParenIdx = toks.length - 2;
        if (colonTok?.value !== ":" || toks[2]?.value !== "(" || toks[closeParenIdx]?.value !== ")") {
          throw new Error(`Malformed 'def' header at line ${ln.line}`);
        }
        const paramTokens = toks.slice(3, closeParenIdx);
        const paramParts = splitTopLevelCommas(paramTokens).filter((p) => p.length > 0);
        const params: ZenerParamDef[] = paramParts.map((part) => {
          const pName = part[0]?.value ?? "";
          if (part.length >= 3 && part[1]?.kind === "op" && part[1]?.value === "=") {
            return { name: pName, defaultValue: new ExprParser(part.slice(2)).parseExpr() };
          }
          return { name: pName };
        });
        idx++;
        const childIndent = idx < lines.length && lines[idx]!.indent > ln.indent ? lines[idx]!.indent : ln.indent + 4;
        const bodyRes = parseBlock(lines, idx, childIndent, diagnostics);
        idx = bodyRes.nextIdx;
        stmts.push({ kind: "def", name: nameTok.value, params, body: bodyRes.stmts, line: ln.line });
        continue;
      }

      // for x in iter:
      if (first.kind === "ident" && first.value === "for") {
        const colonTok = toks[toks.length - 1];
        if (colonTok?.value !== ":") {
          throw new Error(`Expected ':' at end of 'for' header at line ${ln.line}`);
        }
        const inIdx = toks.findIndex((t) => t.kind === "ident" && t.value === "in");
        if (inIdx < 2) {
          throw new Error(`Expected 'in' in 'for' loop at line ${ln.line}`);
        }
        const targets = toks
          .slice(1, inIdx)
          .filter((t) => t.kind === "ident")
          .map((t) => t.value);
        const iter = new ExprParser(toks.slice(inIdx + 1, toks.length - 1)).parseExpr();
        idx++;
        const childIndent = idx < lines.length && lines[idx]!.indent > ln.indent ? lines[idx]!.indent : ln.indent + 4;
        const bodyRes = parseBlock(lines, idx, childIndent, diagnostics);
        idx = bodyRes.nextIdx;
        stmts.push({ kind: "for", targets, iter, body: bodyRes.stmts, line: ln.line });
        continue;
      }

      // if ... : (and chained elif / else at same indent)
      if (first.kind === "ident" && first.value === "if") {
        const colonTok = toks[toks.length - 1];
        if (colonTok?.value !== ":") {
          throw new Error(`Expected ':' at end of 'if' header at line ${ln.line}`);
        }
        const cond = new ExprParser(toks.slice(1, toks.length - 1)).parseExpr();
        idx++;
        const childIndent = idx < lines.length && lines[idx]!.indent > ln.indent ? lines[idx]!.indent : ln.indent + 4;
        const firstBody = parseBlock(lines, idx, childIndent, diagnostics);
        idx = firstBody.nextIdx;
        const branches: Array<{ cond?: ZenerExpr | undefined; body: ZenerStmt[]; line: number }> = [
          { cond, body: firstBody.stmts, line: ln.line },
        ];

        while (idx < lines.length && lines[idx]!.indent === ln.indent) {
          const nextLn = lines[idx]!;
          const nextFirst = nextLn.tokens[0];
          if (nextFirst?.kind === "ident" && nextFirst.value === "elif") {
            const elifColon = nextLn.tokens[nextLn.tokens.length - 1];
            if (elifColon?.value !== ":") throw new Error(`Expected ':' after 'elif' at line ${nextLn.line}`);
            const elifCond = new ExprParser(nextLn.tokens.slice(1, nextLn.tokens.length - 1)).parseExpr();
            idx++;
            const bIndent = idx < lines.length && lines[idx]!.indent > ln.indent ? lines[idx]!.indent : ln.indent + 4;
            const bRes = parseBlock(lines, idx, bIndent, diagnostics);
            idx = bRes.nextIdx;
            branches.push({ cond: elifCond, body: bRes.stmts, line: nextLn.line });
            continue;
          }
          if (nextFirst?.kind === "ident" && nextFirst.value === "else") {
            if (nextLn.tokens[nextLn.tokens.length - 1]?.value !== ":") {
              throw new Error(`Expected ':' after 'else' at line ${nextLn.line}`);
            }
            idx++;
            const bIndent = idx < lines.length && lines[idx]!.indent > ln.indent ? lines[idx]!.indent : ln.indent + 4;
            const bRes = parseBlock(lines, idx, bIndent, diagnostics);
            idx = bRes.nextIdx;
            branches.push({ body: bRes.stmts, line: nextLn.line });
            break;
          }
          break;
        }
        stmts.push({ kind: "if", branches, line: ln.line });
        continue;
      }

      // Assignment vs expression statement
      const assignOp = findTopLevelAssignOp(toks);
      if (assignOp) {
        const targetExpr = new ExprParser(toks.slice(0, assignOp.idx)).parseExpr();
        const valueExpr = new ExprParser(toks.slice(assignOp.idx + 1)).parseExpr();
        stmts.push({ kind: "assign", target: targetExpr, op: assignOp.op, value: valueExpr, line: ln.line });
        idx++;
        continue;
      }

      const expr = new ExprParser(toks).parseExpr();
      stmts.push({ kind: "expr", expr, line: ln.line });
      idx++;
    } catch (err) {
      diagnostics.push({
        code: "Z1001",
        severity: "error",
        message: err instanceof Error ? err.message : String(err),
        span: { startOffset: 0, endOffset: 0, line: ln.line },
      });
      idx++;
    }
  }

  return { stmts, nextIdx: idx };
}

/**
 * Parses Diode Zener (`.zen` Starlark) source into a structured AST, running
 * the native WebAssembly GLR parser when available and recovering cleanly.
 */
export function parseZener(source: string): ZenerFileAst {
  const diagnostics: ZenerDiagnostic[] = [];
  let lineCount = source.split(/\r?\n/).length;

  try {
    const wasmRes = parseZenerLinesViaWasm(source);
    if (wasmRes.lines.length > 0) {
      lineCount = Math.max(lineCount, wasmRes.lines.length);
    }
    diagnostics.push(...wasmRes.diagnostics);
  } catch {
    // Graceful fallback when parser tables are not yet built or preloaded
  }

  const tokenized = tokenizeLogicalLines(source);
  diagnostics.push(...tokenized.diagnostics);

  const parsed = parseBlock(tokenized.lines, 0, 0, diagnostics);
  return {
    statements: parsed.stmts,
    diagnostics,
    lineCount,
  };
}

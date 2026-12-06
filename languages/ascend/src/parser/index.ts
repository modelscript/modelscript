// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom recursive-descent parser for ASCEND (`.a4c`, `.a4l`, `.asc`).
 */

import { AscendErrorCode } from "../errors.js";
import type {
  AscendBinaryOp,
  AscendComment,
  AscendExpr,
  AscendMethod,
  AscendModel,
  AscendParseDiagnostic,
  AscendProgram,
  AscendRelationOp,
  AscendRequire,
  AscendSpan,
} from "../types.js";

interface LineIndex {
  lineStarts: number[];
}

function buildLineIndex(text: string): LineIndex {
  const lineStarts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      lineStarts.push(i + 1);
    }
  }
  return { lineStarts };
}

function offsetToLineCol(index: LineIndex, offset: number): { line: number; col: number } {
  const starts = index.lineStarts;
  let lo = 0;
  let hi = starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const val = starts[mid] ?? 0;
    if (val <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const lineIdx = Math.max(0, hi);
  const lineStart = starts[lineIdx] ?? 0;
  return {
    line: lineIdx + 1,
    col: offset - lineStart + 1,
  };
}

function makeSpan(index: LineIndex, startOffset: number, endOffset: number): AscendSpan {
  const lc = offsetToLineCol(index, startOffset);
  return {
    startOffset,
    endOffset,
    line: lc.line,
    col: lc.col,
  };
}

interface StripResult {
  cleaned: string;
  comments: AscendComment[];
  diagnostics: AscendParseDiagnostic[];
}

function stripAscendComments(text: string, lineIndex: LineIndex): StripResult {
  const chars = text.split("");
  const comments: AscendComment[] = [];
  const diagnostics: AscendParseDiagnostic[] = [];
  let i = 0;
  let inSingle = false;
  let inDouble = false;

  while (i < text.length) {
    const ch = text[i] ?? "";
    const next = text[i + 1] ?? "";

    if (inSingle) {
      if (ch === "'" && text[i - 1] !== "\\") inSingle = false;
      i++;
      continue;
    }
    if (inDouble) {
      if (ch === '"' && text[i - 1] !== "\\") inDouble = false;
      i++;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      i++;
      continue;
    }

    if (ch === "(" && next === "*") {
      const start = i;
      i += 2;
      let closed = false;
      while (i < text.length) {
        if (text[i] === "*" && text[i + 1] === ")") {
          i += 2;
          closed = true;
          break;
        }
        i++;
      }
      const end = i;
      const commentText = text.slice(start, end);
      const span = makeSpan(lineIndex, start, end);
      comments.push({ text: commentText, span });
      for (let k = start; k < end; k++) {
        if (chars[k] !== "\n" && chars[k] !== "\r") {
          chars[k] = " ";
        }
      }
      if (!closed) {
        diagnostics.push({
          id: AscendErrorCode.UNCLOSED_COMMENT.id,
          code: AscendErrorCode.UNCLOSED_COMMENT.code,
          rule: AscendErrorCode.UNCLOSED_COMMENT.rule,
          severity: AscendErrorCode.UNCLOSED_COMMENT.severity,
          message: AscendErrorCode.UNCLOSED_COMMENT.message(),
          span,
        });
      }
      continue;
    }

    i++;
  }

  return { cleaned: chars.join(""), comments, diagnostics };
}

interface RawStatement {
  text: string;
  startOffset: number;
  endOffset: number;
  hasSemicolon: boolean;
}

function splitStatements(cleaned: string): RawStatement[] {
  const stmts: RawStatement[] = [];
  let start = 0;
  let i = 0;
  let inSingle = false;
  let inDouble = false;

  while (i < cleaned.length) {
    const ch = cleaned[i] ?? "";
    if (inSingle) {
      if (ch === "'" && cleaned[i - 1] !== "\\") inSingle = false;
      i++;
      continue;
    }
    if (inDouble) {
      if (ch === '"' && cleaned[i - 1] !== "\\") inDouble = false;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      i++;
      continue;
    }

    if (ch === ";") {
      const slice = cleaned.slice(start, i);
      const lead = slice.search(/\S/);
      if (lead >= 0) {
        const trimmed = slice.trim();
        const stmtStart = start + lead;
        stmts.push({
          text: trimmed,
          startOffset: stmtStart,
          endOffset: i + 1,
          hasSemicolon: true,
        });
      }
      start = i + 1;
    }
    i++;
  }

  const tail = cleaned.slice(start);
  const tailLead = tail.search(/\S/);
  if (tailLead >= 0) {
    const trimmed = tail.trim();
    const stmtStart = start + tailLead;
    stmts.push({
      text: trimmed,
      startOffset: stmtStart,
      endOffset: stmtStart + trimmed.length,
      hasSemicolon: false,
    });
  }

  return stmts;
}

// ── Expression Tokenizer & Recursive-Descent Parser ──

type ExprTokenKind = "number" | "string" | "ident" | "op" | "lparen" | "rparen" | "lbrack" | "rbrack" | "comma" | "dot";

interface ExprToken {
  kind: ExprTokenKind;
  value: string;
  start: number;
  end: number;
}

function tokenizeExpr(raw: string): ExprToken[] {
  const tokens: ExprToken[] = [];
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i] ?? "";
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen", value: "(", start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen", value: ")", start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === "[") {
      tokens.push({ kind: "lbrack", value: "[", start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === "]") {
      tokens.push({ kind: "rbrack", value: "]", start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === ",") {
      tokens.push({ kind: "comma", value: ",", start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === ".") {
      if (/\d/.test(raw[i + 1] ?? "")) {
        const sub = raw.slice(i);
        const m = /^\.\d+(?:[eEdD][+-]?\d+)?/.exec(sub);
        if (m) {
          tokens.push({ kind: "number", value: m[0], start: i, end: i + m[0].length });
          i += m[0].length;
          continue;
        }
      }
      tokens.push({ kind: "dot", value: ".", start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i++;
      while (i < raw.length && raw[i] !== quote) {
        if (raw[i] === "\\") i++;
        i++;
      }
      if (i < raw.length) i++;
      tokens.push({ kind: "string", value: raw.slice(start + 1, Math.max(start + 1, i - 1)), start, end: i });
      continue;
    }
    if (/\d/.test(ch)) {
      const m = /^(?:\d+(?:\.\d+)?|\.\d+)(?:[eEdD][+-]?\d+)?/.exec(raw.slice(i));
      if (m) {
        tokens.push({ kind: "number", value: m[0], start: i, end: i + m[0].length });
        i += m[0].length;
        continue;
      }
    }
    if (/[A-Za-z_]/.test(ch)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(raw.slice(i));
      if (m) {
        const upper = m[0].toUpperCase();
        if (upper === "AND" || upper === "OR" || upper === "NOT") {
          tokens.push({ kind: "op", value: upper, start: i, end: i + m[0].length });
        } else {
          tokens.push({ kind: "ident", value: m[0], start: i, end: i + m[0].length });
        }
        i += m[0].length;
        continue;
      }
    }
    const two = raw.slice(i, i + 2);
    if (two === "**" || two === "<=" || two === ">=" || two === "==" || two === "!=" || two === "<>") {
      tokens.push({ kind: "op", value: two === "<>" ? "!=" : two, start: i, end: i + 2 });
      i += 2;
      continue;
    }
    if ("+-*/^=<>".includes(ch)) {
      tokens.push({ kind: "op", value: ch, start: i, end: i + 1 });
      i++;
      continue;
    }
    i++;
  }
  return tokens;
}

class ExprParser {
  private pos = 0;

  constructor(
    private readonly tokens: ExprToken[],
    private readonly baseOffset: number,
    private readonly lineIndex: LineIndex,
  ) {}

  private peek(): ExprToken | undefined {
    return this.tokens[this.pos];
  }

  private consume(): ExprToken | undefined {
    const t = this.tokens[this.pos];
    this.pos++;
    return t;
  }

  private spanFor(startRel: number, endRel: number): AscendSpan {
    return makeSpan(this.lineIndex, this.baseOffset + startRel, this.baseOffset + endRel);
  }

  parse(): AscendExpr {
    if (this.tokens.length === 0) {
      return { kind: "number", value: 0, raw: "0", span: this.spanFor(0, 0) };
    }
    return this.parseOr();
  }

  private parseOr(): AscendExpr {
    let left = this.parseAnd();
    while (this.peek()?.kind === "op" && this.peek()?.value === "OR") {
      this.consume();
      const right = this.parseAnd();
      left = {
        kind: "binary",
        op: "OR",
        left,
        right,
        span: makeSpan(this.lineIndex, left.span.startOffset, right.span.endOffset),
      };
    }
    return left;
  }

  private parseAnd(): AscendExpr {
    let left = this.parseComparison();
    while (this.peek()?.kind === "op" && this.peek()?.value === "AND") {
      this.consume();
      const right = this.parseComparison();
      left = {
        kind: "binary",
        op: "AND",
        left,
        right,
        span: makeSpan(this.lineIndex, left.span.startOffset, right.span.endOffset),
      };
    }
    return left;
  }

  private parseComparison(): AscendExpr {
    let left = this.parseAdditive();
    const cmpOps = new Set(["=", "<=", ">=", "<", ">", "==", "!="]);
    while (this.peek()?.kind === "op" && cmpOps.has(this.peek()!.value)) {
      const opTok = this.consume()!;
      const right = this.parseAdditive();
      left = {
        kind: "binary",
        op: opTok.value as AscendBinaryOp,
        left,
        right,
        span: makeSpan(this.lineIndex, left.span.startOffset, right.span.endOffset),
      };
    }
    return left;
  }

  private parseAdditive(): AscendExpr {
    let left = this.parseMultiplicative();
    while (this.peek()?.kind === "op" && (this.peek()?.value === "+" || this.peek()?.value === "-")) {
      const opTok = this.consume()!;
      const right = this.parseMultiplicative();
      left = {
        kind: "binary",
        op: opTok.value as "+" | "-",
        left,
        right,
        span: makeSpan(this.lineIndex, left.span.startOffset, right.span.endOffset),
      };
    }
    return left;
  }

  private parseMultiplicative(): AscendExpr {
    let left = this.parsePower();
    while (this.peek()?.kind === "op" && (this.peek()?.value === "*" || this.peek()?.value === "/")) {
      const opTok = this.consume()!;
      const right = this.parsePower();
      left = {
        kind: "binary",
        op: opTok.value as "*" | "/",
        left,
        right,
        span: makeSpan(this.lineIndex, left.span.startOffset, right.span.endOffset),
      };
    }
    return left;
  }

  private parsePower(): AscendExpr {
    const base = this.parseUnary();
    if (this.peek()?.kind === "op" && (this.peek()?.value === "^" || this.peek()?.value === "**")) {
      const opTok = this.consume()!;
      const exp = this.parsePower();
      return {
        kind: "binary",
        op: opTok.value as "^" | "**",
        left: base,
        right: exp,
        span: makeSpan(this.lineIndex, base.span.startOffset, exp.span.endOffset),
      };
    }
    return base;
  }

  private parseUnary(): AscendExpr {
    const tok = this.peek();
    if (tok?.kind === "op" && (tok.value === "+" || tok.value === "-" || tok.value === "NOT")) {
      this.consume();
      const operand = this.parseUnary();
      return {
        kind: "unary",
        op: tok.value,
        operand,
        span: makeSpan(this.lineIndex, this.baseOffset + tok.start, operand.span.endOffset),
      };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): AscendExpr {
    let expr = this.parsePrimary();
    while (true) {
      const next = this.peek();
      if (next?.kind === "dot") {
        this.consume();
        const member = this.peek();
        if (member?.kind === "ident") {
          this.consume();
          if (expr.kind === "ident") {
            expr = {
              kind: "ident",
              name: `${expr.name}.${member.value}`,
              span: makeSpan(this.lineIndex, expr.span.startOffset, this.baseOffset + member.end),
            };
          }
          continue;
        }
      }
      if (next?.kind === "lparen" && expr.kind === "ident") {
        this.consume();
        const args: AscendExpr[] = [];
        while (this.peek() && this.peek()?.kind !== "rparen") {
          args.push(this.parseOr());
          if (this.peek()?.kind === "comma") {
            this.consume();
          } else {
            break;
          }
        }
        const close = this.peek()?.kind === "rparen" ? this.consume()! : undefined;
        const endOffset = close ? this.baseOffset + close.end : expr.span.endOffset;
        expr = {
          kind: "call",
          callee: expr.name,
          args,
          span: makeSpan(this.lineIndex, expr.span.startOffset, endOffset),
        };
        continue;
      }
      if (next?.kind === "lbrack") {
        this.consume();
        const indices: AscendExpr[] = [];
        while (this.peek() && this.peek()?.kind !== "rbrack") {
          indices.push(this.parseOr());
          if (this.peek()?.kind === "comma") {
            this.consume();
          } else {
            break;
          }
        }
        const close = this.peek()?.kind === "rbrack" ? this.consume()! : undefined;
        const endOffset = close ? this.baseOffset + close.end : expr.span.endOffset;
        expr = {
          kind: "subscript",
          target: expr,
          indices,
          span: makeSpan(this.lineIndex, expr.span.startOffset, endOffset),
        };
        continue;
      }
      break;
    }
    return expr;
  }

  private parsePrimary(): AscendExpr {
    const tok = this.peek();
    if (!tok) {
      return { kind: "number", value: 0, raw: "0", span: this.spanFor(0, 0) };
    }
    if (tok.kind === "number") {
      this.consume();
      const normalized = tok.value.replace(/[dD]/g, "e");
      const val = Number.parseFloat(normalized);
      return {
        kind: "number",
        value: Number.isFinite(val) ? val : 0,
        raw: tok.value,
        span: this.spanFor(tok.start, tok.end),
      };
    }
    if (tok.kind === "string") {
      this.consume();
      return {
        kind: "string",
        value: tok.value,
        span: this.spanFor(tok.start, tok.end),
      };
    }
    if (tok.kind === "ident") {
      this.consume();
      const upper = tok.value.toUpperCase();
      if (upper === "TRUE" || upper === "FALSE") {
        return {
          kind: "boolean",
          value: upper === "TRUE",
          span: this.spanFor(tok.start, tok.end),
        };
      }
      return {
        kind: "ident",
        name: tok.value,
        span: this.spanFor(tok.start, tok.end),
      };
    }
    if (tok.kind === "lparen") {
      this.consume();
      const inner = this.parseOr();
      if (this.peek()?.kind === "rparen") {
        this.consume();
      }
      return inner;
    }
    this.consume();
    return { kind: "ident", name: tok.value, span: this.spanFor(tok.start, tok.end) };
  }
}

export function parseAscendExpr(raw: string, baseOffset: number, lineIndex: LineIndex): AscendExpr {
  const tokens = tokenizeExpr(raw);
  return new ExprParser(tokens, baseOffset, lineIndex).parse();
}

export function evalAscendConstant(expr: AscendExpr): number | undefined {
  switch (expr.kind) {
    case "number":
      return expr.value;
    case "boolean":
      return expr.value ? 1 : 0;
    case "unary": {
      const inner = evalAscendConstant(expr.operand);
      if (inner === undefined) return undefined;
      if (expr.op === "-") return -inner;
      if (expr.op === "+") return inner;
      return inner === 0 ? 1 : 0;
    }
    case "binary": {
      const l = evalAscendConstant(expr.left);
      const r = evalAscendConstant(expr.right);
      if (l === undefined || r === undefined) return undefined;
      switch (expr.op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          return r !== 0 ? l / r : undefined;
        case "^":
        case "**":
          return Math.pow(l, r);
        default:
          return undefined;
      }
    }
    default:
      return undefined;
  }
}

function collectDerStateVars(expr: AscendExpr, out: string[]): void {
  switch (expr.kind) {
    case "call":
      if (expr.callee.toLowerCase() === "der" && expr.args.length === 1) {
        const arg = expr.args[0];
        if (arg?.kind === "ident" && !out.includes(arg.name)) {
          out.push(arg.name);
        }
      }
      for (const a of expr.args) {
        collectDerStateVars(a, out);
      }
      break;
    case "unary":
      collectDerStateVars(expr.operand, out);
      break;
    case "binary":
      collectDerStateVars(expr.left, out);
      collectDerStateVars(expr.right, out);
      break;
    case "subscript":
      collectDerStateVars(expr.target, out);
      for (const idx of expr.indices) {
        collectDerStateVars(idx, out);
      }
      break;
    default:
      break;
  }
}

function findTopLevelRelation(raw: string): { op: AscendRelationOp; index: number } | null {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] ?? "";
    if (inSingle) {
      if (ch === "'" && raw[i - 1] !== "\\") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"' && raw[i - 1] !== "\\") inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "(" || ch === "[") {
      depth++;
      continue;
    }
    if (ch === ")" || ch === "]") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0) {
      const two = raw.slice(i, i + 2);
      if (two === "<=" || two === ">=") {
        return { op: two, index: i };
      }
      if (two === ":=" || two === "==" || two === "!=") {
        i++;
        continue;
      }
      if (ch === "=") {
        return { op: "=", index: i };
      }
    }
  }
  return null;
}

function splitLabelPrefix(raw: string): { label?: string | undefined; body: string; bodyOffset: number } {
  let depth = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] ?? "";
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    else if (ch === ":" && raw[i + 1] !== "=" && depth === 0) {
      const candidate = raw.slice(0, i).trim();
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(candidate)) {
        const rest = raw.slice(i + 1);
        const lead = rest.search(/\S/);
        const offset = lead >= 0 ? i + 1 + lead : i + 1;
        return { label: candidate, body: rest.trim(), bodyOffset: offset };
      }
      break;
    }
  }
  return { body: raw, bodyOffset: 0 };
}

function parseNameList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) =>
      s
        .trim()
        .replace(/\[[^\]]*\]$/, "")
        .trim(),
    )
    .filter((s) => s.length > 0);
}

/**
 * Parses an ASCEND (`.a4c`, `.a4l`, `.asc`) source text into an {@link AscendProgram} IR.
 */
export function parseAscend(text: string, uri: string = "sample.a4c"): AscendProgram {
  const lineIndex = buildLineIndex(text);
  const { cleaned, comments, diagnostics } = stripAscendComments(text, lineIndex);
  const rawStatements = splitStatements(cleaned);

  const requires: AscendRequire[] = [];
  const models: AscendModel[] = [];

  let currentModel: AscendModel | null = null;
  let inMethodsSection = false;
  let currentMethod: AscendMethod | null = null;

  for (const rawStmt of rawStatements) {
    let body = rawStmt.text;
    let bodyStart = rawStmt.startOffset;

    if (!rawStmt.hasSemicolon) {
      diagnostics.push({
        id: AscendErrorCode.SYNTAX_ERROR.id,
        code: AscendErrorCode.SYNTAX_ERROR.code,
        rule: AscendErrorCode.SYNTAX_ERROR.rule,
        severity: AscendErrorCode.SYNTAX_ERROR.severity,
        message: AscendErrorCode.SYNTAX_ERROR.message(`missing ';' after '${body.slice(0, 40)}'`),
        span: makeSpan(lineIndex, rawStmt.startOffset, rawStmt.endOffset),
      });
    }

    // Handle optional un-semicoloned `METHODS` header preceding `METHOD ...;`
    if (currentModel && !currentMethod) {
      const methodsPrefix = /^METHODS\b\s*([\s\S]*)$/i.exec(body);
      if (methodsPrefix) {
        inMethodsSection = true;
        const remainder = (methodsPrefix[1] ?? "").trim();
        if (!remainder) {
          continue;
        }
        const delta = body.indexOf(remainder);
        body = remainder;
        bodyStart += Math.max(0, delta);
      }
    }

    const span = makeSpan(lineIndex, bodyStart, rawStmt.endOffset);

    // 1. REQUIRE "file.a4l";
    const reqMatch = /^REQUIRE\s+["']([^"']+)["']$/i.exec(body);
    if (reqMatch) {
      requires.push({ path: reqMatch[1] ?? "", span });
      continue;
    }

    // 2. MODEL / ATOM header
    const headerMatch =
      /^(MODEL|ATOM)\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+REFINES\s+([A-Za-z_][A-Za-z0-9_]*))?(?:\s+DEFAULT\s+(.+))?$/i.exec(
        body,
      );
    if (headerMatch) {
      const kind = (headerMatch[1] ?? "MODEL").toUpperCase() as "MODEL" | "ATOM";
      const name = headerMatch[2] ?? "unnamed";
      const refines = headerMatch[3];
      const model: AscendModel = {
        kind,
        name,
        ...(refines ? { refines } : {}),
        declarations: [],
        equations: [],
        methods: [],
        fixedVars: new Set<string>(),
        freeVars: new Set<string>(),
        initialValues: new Map<string, number>(),
        span,
      };
      if (headerMatch[4]) {
        const defVal = evalAscendConstant(parseAscendExpr(headerMatch[4], bodyStart, lineIndex));
        if (defVal !== undefined) {
          model.initialValues.set(name, defVal);
        }
      }
      models.push(model);
      currentModel = model;
      inMethodsSection = false;
      currentMethod = null;
      continue;
    }

    // 3. METHOD header inside MODEL
    const methodMatch = /^METHOD\s+([A-Za-z_][A-Za-z0-9_]*)$/i.exec(body);
    if (methodMatch && currentModel) {
      inMethodsSection = true;
      currentMethod = {
        name: methodMatch[1] ?? "method",
        statements: [],
        span,
      };
      currentModel.methods.push(currentMethod);
      continue;
    }

    // 4. END [name];
    const endMatch = /^END(?:\s+([A-Za-z_][A-Za-z0-9_]*))?$/i.exec(body);
    if (endMatch) {
      const endName = endMatch[1];
      if (currentMethod) {
        currentMethod.endName = endName;
        currentMethod.span = makeSpan(lineIndex, currentMethod.span.startOffset, rawStmt.endOffset);
        if (endName && endName !== currentMethod.name) {
          diagnostics.push({
            id: AscendErrorCode.MISMATCHED_END.id,
            code: AscendErrorCode.MISMATCHED_END.code,
            rule: AscendErrorCode.MISMATCHED_END.rule,
            severity: AscendErrorCode.MISMATCHED_END.severity,
            message: AscendErrorCode.MISMATCHED_END.message(currentMethod.name, endName),
            span,
          });
        }
        currentMethod = null;
      } else if (currentModel) {
        currentModel.endName = endName;
        currentModel.span = makeSpan(lineIndex, currentModel.span.startOffset, rawStmt.endOffset);
        if (endName && endName !== currentModel.name) {
          diagnostics.push({
            id: AscendErrorCode.MISMATCHED_END.id,
            code: AscendErrorCode.MISMATCHED_END.code,
            rule: AscendErrorCode.MISMATCHED_END.rule,
            severity: AscendErrorCode.MISMATCHED_END.severity,
            message: AscendErrorCode.MISMATCHED_END.message(currentModel.name, endName),
            span,
          });
        }
        currentModel = null;
        inMethodsSection = false;
      } else {
        diagnostics.push({
          id: AscendErrorCode.SYNTAX_ERROR.id,
          code: AscendErrorCode.SYNTAX_ERROR.code,
          rule: AscendErrorCode.SYNTAX_ERROR.rule,
          severity: AscendErrorCode.SYNTAX_ERROR.severity,
          message: AscendErrorCode.SYNTAX_ERROR.message("unexpected END outside MODEL or METHOD"),
          span,
        });
      }
      continue;
    }

    // 5. Inside METHOD body
    if (currentModel && currentMethod) {
      const fixMatch = /^FIX\s+(.+)$/i.exec(body);
      if (fixMatch) {
        const targets = parseNameList(fixMatch[1] ?? "");
        for (const t of targets) {
          currentModel.fixedVars.add(t);
          currentModel.freeVars.delete(t);
        }
        currentMethod.statements.push({ kind: "FIX", targets, raw: body, span });
        continue;
      }

      const freeMatch = /^FREE\s+(.+)$/i.exec(body);
      if (freeMatch) {
        const targets = parseNameList(freeMatch[1] ?? "");
        for (const t of targets) {
          currentModel.freeVars.add(t);
          currentModel.fixedVars.delete(t);
        }
        currentMethod.statements.push({ kind: "FREE", targets, raw: body, span });
        continue;
      }

      const runMatch = /^RUN\s+([A-Za-z_][A-Za-z0-9_.]*)$/i.exec(body);
      if (runMatch) {
        currentMethod.statements.push({
          kind: "RUN",
          targets: [runMatch[1] ?? ""],
          raw: body,
          span,
        });
        continue;
      }

      const solveMatch = /^SOLVE(?:\s+([A-Za-z_][A-Za-z0-9_.]*))?$/i.exec(body);
      if (solveMatch) {
        currentMethod.statements.push({
          kind: "SOLVE",
          targets: solveMatch[1] ? [solveMatch[1]] : [],
          raw: body,
          span,
        });
        continue;
      }

      const assignMatch = /^([A-Za-z_][A-Za-z0-9_.[\]]*)\s*:=\s*([\s\S]+)$/.exec(body);
      if (assignMatch) {
        const target = (assignMatch[1] ?? "").trim();
        const rawVal = (assignMatch[2] ?? "").trim();
        const valOffset = bodyStart + Math.max(0, body.indexOf(rawVal));
        const valueExpr = parseAscendExpr(rawVal, valOffset, lineIndex);
        const evaluated = evalAscendConstant(valueExpr);
        if (evaluated !== undefined) {
          currentModel.initialValues.set(target, evaluated);
        }
        currentMethod.statements.push({
          kind: "ASSIGN",
          targets: [target],
          valueExpr,
          rawValue: rawVal,
          raw: body,
          span,
        });
        continue;
      }

      currentMethod.statements.push({
        kind: "OTHER",
        targets: [],
        raw: body,
        span,
      });
      continue;
    }

    // 6. Inside MODEL / ATOM declarative body
    if (currentModel && !inMethodsSection) {
      // CONSTANT name IS_A type [:= val]
      const constMatch =
        /^CONSTANT\s+([A-Za-z_][A-Za-z0-9_]*)\s+IS_A\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*:=\s*([\s\S]+))?$/i.exec(body);
      if (constMatch) {
        const name = constMatch[1] ?? "";
        const typeName = constMatch[2] ?? "real";
        let defaultValue: number | undefined;
        if (constMatch[3]) {
          defaultValue = evalAscendConstant(parseAscendExpr(constMatch[3], bodyStart, lineIndex));
          if (defaultValue !== undefined) {
            currentModel.initialValues.set(name, defaultValue);
          }
        }
        currentModel.declarations.push({
          names: [name],
          typeName,
          kind: "CONSTANT",
          isConstant: true,
          ...(defaultValue !== undefined ? { defaultValue } : {}),
          span,
        });
        continue;
      }

      // v1, v2 IS_A|WILL_BE type [DEFAULT expr]
      const declMatch = /^(.+?)\s+(IS_A|WILL_BE)\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+DEFAULT\s+([\s\S]+))?$/i.exec(body);
      if (declMatch) {
        const names = parseNameList(declMatch[1] ?? "");
        const kw = (declMatch[2] ?? "IS_A").toUpperCase() as "IS_A" | "WILL_BE";
        const typeName = declMatch[3] ?? "real";
        let defaultValue: number | undefined;
        if (declMatch[4]) {
          defaultValue = evalAscendConstant(parseAscendExpr(declMatch[4], bodyStart, lineIndex));
          if (defaultValue !== undefined) {
            for (const n of names) {
              currentModel.initialValues.set(n, defaultValue);
            }
          }
        }
        currentModel.declarations.push({
          names,
          typeName,
          kind: kw,
          isConstant: false,
          ...(defaultValue !== undefined ? { defaultValue } : {}),
          span,
        });
        continue;
      }

      // a ALIASES b
      const aliasMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s+ALIASES\s+([A-Za-z_][A-Za-z0-9_.[\]]*)$/i.exec(body);
      if (aliasMatch) {
        const aliasName = aliasMatch[1] ?? "";
        const targetAlias = aliasMatch[2] ?? "";
        currentModel.declarations.push({
          names: [aliasName],
          typeName: "alias",
          kind: "ALIASES",
          isConstant: false,
          targetAlias,
          span,
        });
        continue;
      }

      // [label:] lhs (= | <= | >=) rhs
      const { label, body: eqBody, bodyOffset } = splitLabelPrefix(body);
      const rel = findTopLevelRelation(eqBody);
      if (rel) {
        const rawLhs = eqBody.slice(0, rel.index).trim();
        const rawRhs = eqBody.slice(rel.index + rel.op.length).trim();
        if (!rawLhs || !rawRhs) {
          diagnostics.push({
            id: AscendErrorCode.SYNTAX_ERROR.id,
            code: AscendErrorCode.SYNTAX_ERROR.code,
            rule: AscendErrorCode.SYNTAX_ERROR.rule,
            severity: AscendErrorCode.SYNTAX_ERROR.severity,
            message: AscendErrorCode.SYNTAX_ERROR.message(`incomplete equation '${body}'`),
            span,
          });
          continue;
        }
        const lhsOffset = bodyStart + bodyOffset;
        const rhsOffset = bodyStart + bodyOffset + rel.index + rel.op.length;
        const lhs = parseAscendExpr(rawLhs, lhsOffset, lineIndex);
        const rhs = parseAscendExpr(rawRhs, rhsOffset, lineIndex);
        const stateVars: string[] = [];
        collectDerStateVars(lhs, stateVars);
        collectDerStateVars(rhs, stateVars);
        currentModel.equations.push({
          ...(label ? { label } : {}),
          lhs,
          rhs,
          rawLhs,
          rawRhs,
          relationOp: rel.op,
          isDifferential: stateVars.length > 0,
          stateVars,
          span,
        });
        continue;
      }
    }

    // Unrecognized statement
    diagnostics.push({
      id: AscendErrorCode.SYNTAX_ERROR.id,
      code: AscendErrorCode.SYNTAX_ERROR.code,
      rule: AscendErrorCode.SYNTAX_ERROR.rule,
      severity: AscendErrorCode.SYNTAX_ERROR.severity,
      message: AscendErrorCode.SYNTAX_ERROR.message(`unrecognized statement '${body.slice(0, 60)}'`),
      span,
    });
  }

  if (currentMethod) {
    diagnostics.push({
      id: AscendErrorCode.MISMATCHED_END.id,
      code: AscendErrorCode.MISMATCHED_END.code,
      rule: AscendErrorCode.MISMATCHED_END.rule,
      severity: AscendErrorCode.MISMATCHED_END.severity,
      message: AscendErrorCode.MISMATCHED_END.message(currentMethod.name, ""),
      span: currentMethod.span,
    });
  }

  if (currentModel) {
    diagnostics.push({
      id: AscendErrorCode.MISMATCHED_END.id,
      code: AscendErrorCode.MISMATCHED_END.code,
      rule: AscendErrorCode.MISMATCHED_END.rule,
      severity: AscendErrorCode.MISMATCHED_END.severity,
      message: AscendErrorCode.MISMATCHED_END.message(currentModel.name, ""),
      span: currentModel.span,
    });
  }

  return {
    uri,
    requires,
    models,
    parseDiagnostics: diagnostics,
    comments,
  };
}

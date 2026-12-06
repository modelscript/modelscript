// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom Csound / MUSIC-N parser for `.orc`, `.sco`, and `.csd` sources.
 */

import { CsoundErrorCode } from "../errors.js";
import type {
  CsoundComment,
  CsoundExpr,
  CsoundHeaderAssignment,
  CsoundInstrument,
  CsoundOpcodeStmt,
  CsoundParseDiagnostic,
  CsoundProgram,
  CsoundScoreEventKind,
  CsoundScoreStatement,
  CsoundSpan,
  CsoundStatement,
} from "../types.js";

const HEADER_NAMES = new Set(["sr", "kr", "ksmps", "nchnls", "0dbfs"]);
const ZERO_OUTPUT_OPCODES = new Set([
  "out",
  "outs",
  "outq",
  "outh",
  "outo",
  "outx",
  "print",
  "prints",
  "printk",
  "printk2",
  "display",
  "dispfft",
]);
const SCORE_EVENT_KINDS = new Set<string>(["f", "i", "t", "e", "s", "a"]);

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLineCol(lineStarts: number[], offset: number): { line: number; col: number } {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const start = lineStarts[mid] ?? 0;
    if (start <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const lineIdx = Math.max(0, lo - 1);
  const lineStart = lineStarts[lineIdx] ?? 0;
  return {
    line: lineIdx + 1,
    col: offset - lineStart + 1,
  };
}

function makeSpan(lineStarts: number[], startOffset: number, endOffset: number): CsoundSpan {
  const safeStart = Math.max(0, startOffset);
  const safeEnd = Math.max(safeStart, endOffset);
  const pos = offsetToLineCol(lineStarts, safeStart);
  return {
    startOffset: safeStart,
    endOffset: safeEnd,
    line: pos.line,
    col: pos.col,
  };
}

interface ExprToken {
  kind: "number" | "ident" | "op" | "lparen" | "rparen" | "comma";
  text: string;
  start: number;
  end: number;
}

function tokenizeExpr(raw: string, baseOffset: number): ExprToken[] {
  const tokens: ExprToken[] = [];
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen", text: "(", start: baseOffset + i, end: baseOffset + i + 1 });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen", text: ")", start: baseOffset + i, end: baseOffset + i + 1 });
      i++;
      continue;
    }
    if (ch === ",") {
      tokens.push({ kind: "comma", text: ",", start: baseOffset + i, end: baseOffset + i + 1 });
      i++;
      continue;
    }
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "%" || ch === "^") {
      tokens.push({ kind: "op", text: ch, start: baseOffset + i, end: baseOffset + i + 1 });
      i++;
      continue;
    }
    const numMatch = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(raw.slice(i));
    if (numMatch) {
      const text = numMatch[0];
      tokens.push({ kind: "number", text, start: baseOffset + i, end: baseOffset + i + text.length });
      i += text.length;
      continue;
    }
    const idMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(raw.slice(i));
    if (idMatch) {
      const text = idMatch[0];
      tokens.push({ kind: "ident", text, start: baseOffset + i, end: baseOffset + i + text.length });
      i += text.length;
      continue;
    }
    tokens.push({ kind: "op", text: ch, start: baseOffset + i, end: baseOffset + i + 1 });
    i++;
  }
  return tokens;
}

function parseExpressionText(
  raw: string,
  baseOffset: number,
  lineStarts: number[],
  diagnostics: CsoundParseDiagnostic[],
): CsoundExpr {
  const tokens = tokenizeExpr(raw, baseOffset);
  let pos = 0;

  function peek(): ExprToken | undefined {
    return tokens[pos];
  }

  function consume(): ExprToken | undefined {
    const tok = tokens[pos];
    pos++;
    return tok;
  }

  function parseAddSub(): CsoundExpr {
    let left = parseMulDiv();
    while (true) {
      const tok = peek();
      if (!tok || tok.kind !== "op" || (tok.text !== "+" && tok.text !== "-")) break;
      consume();
      const right = parseMulDiv();
      left = {
        kind: "binary",
        op: tok.text,
        left,
        right,
        span: makeSpan(lineStarts, left.span.startOffset, right.span.endOffset),
      };
    }
    return left;
  }

  function parseMulDiv(): CsoundExpr {
    let left = parsePow();
    while (true) {
      const tok = peek();
      if (!tok || tok.kind !== "op" || (tok.text !== "*" && tok.text !== "/" && tok.text !== "%")) break;
      consume();
      const right = parsePow();
      left = {
        kind: "binary",
        op: tok.text,
        left,
        right,
        span: makeSpan(lineStarts, left.span.startOffset, right.span.endOffset),
      };
    }
    return left;
  }

  function parsePow(): CsoundExpr {
    const base = parseUnary();
    const tok = peek();
    if (tok && tok.kind === "op" && tok.text === "^") {
      consume();
      const exp = parseUnary();
      return {
        kind: "binary",
        op: "^",
        left: base,
        right: exp,
        span: makeSpan(lineStarts, base.span.startOffset, exp.span.endOffset),
      };
    }
    return base;
  }

  function parseUnary(): CsoundExpr {
    const tok = peek();
    if (tok && tok.kind === "op" && (tok.text === "+" || tok.text === "-")) {
      consume();
      const operand = parseUnary();
      return {
        kind: "unary",
        op: tok.text,
        operand,
        span: makeSpan(lineStarts, tok.start, operand.span.endOffset),
      };
    }
    return parsePrimary();
  }

  function parsePrimary(): CsoundExpr {
    const tok = peek();
    if (!tok) {
      const fallbackSpan = makeSpan(lineStarts, baseOffset, baseOffset + raw.length);
      diagnostics.push({
        code: CsoundErrorCode.SYNTAX_ERROR.id,
        rule: CsoundErrorCode.SYNTAX_ERROR.rule,
        severity: CsoundErrorCode.SYNTAX_ERROR.severity,
        message: CsoundErrorCode.SYNTAX_ERROR.message("expected expression"),
        span: fallbackSpan,
      });
      return { kind: "number", value: 0, span: fallbackSpan };
    }

    if (tok.kind === "number") {
      consume();
      return {
        kind: "number",
        value: Number(tok.text),
        span: makeSpan(lineStarts, tok.start, tok.end),
      };
    }

    if (tok.kind === "ident") {
      consume();
      const next = peek();
      if (next && next.kind === "lparen") {
        consume();
        const args: CsoundExpr[] = [];
        const afterOpen = peek();
        if (afterOpen && afterOpen.kind !== "rparen") {
          args.push(parseAddSub());
          while (true) {
            const comma = peek();
            if (!comma || comma.kind !== "comma") break;
            consume();
            args.push(parseAddSub());
          }
        }
        const closeTok = peek();
        let endOffset = next.end;
        if (closeTok && closeTok.kind === "rparen") {
          consume();
          endOffset = closeTok.end;
        } else {
          diagnostics.push({
            code: CsoundErrorCode.SYNTAX_ERROR.id,
            rule: CsoundErrorCode.SYNTAX_ERROR.rule,
            severity: CsoundErrorCode.SYNTAX_ERROR.severity,
            message: CsoundErrorCode.SYNTAX_ERROR.message(`unclosed call '${tok.text}(...)'`),
            span: makeSpan(lineStarts, tok.start, baseOffset + raw.length),
          });
        }
        return {
          kind: "call",
          callee: tok.text,
          args,
          span: makeSpan(lineStarts, tok.start, endOffset),
        };
      }
      return {
        kind: "ident",
        name: tok.text,
        span: makeSpan(lineStarts, tok.start, tok.end),
      };
    }

    if (tok.kind === "lparen") {
      consume();
      const inner = parseAddSub();
      const closeTok = peek();
      if (closeTok && closeTok.kind === "rparen") {
        consume();
        return {
          ...inner,
          span: makeSpan(lineStarts, tok.start, closeTok.end),
        };
      }
      diagnostics.push({
        code: CsoundErrorCode.SYNTAX_ERROR.id,
        rule: CsoundErrorCode.SYNTAX_ERROR.rule,
        severity: CsoundErrorCode.SYNTAX_ERROR.severity,
        message: CsoundErrorCode.SYNTAX_ERROR.message("missing closing ')'"),
        span: makeSpan(lineStarts, tok.start, baseOffset + raw.length),
      });
      return inner;
    }

    consume();
    const errSpan = makeSpan(lineStarts, tok.start, tok.end);
    diagnostics.push({
      code: CsoundErrorCode.SYNTAX_ERROR.id,
      rule: CsoundErrorCode.SYNTAX_ERROR.rule,
      severity: CsoundErrorCode.SYNTAX_ERROR.severity,
      message: CsoundErrorCode.SYNTAX_ERROR.message(`unexpected token '${tok.text}'`),
      span: errSpan,
    });
    return { kind: "number", value: 0, span: errSpan };
  }

  const expr = parseAddSub();
  if (pos < tokens.length) {
    const leftover = tokens[pos]!;
    diagnostics.push({
      code: CsoundErrorCode.SYNTAX_ERROR.id,
      rule: CsoundErrorCode.SYNTAX_ERROR.rule,
      severity: CsoundErrorCode.SYNTAX_ERROR.severity,
      message: CsoundErrorCode.SYNTAX_ERROR.message(`unexpected trailing token '${leftover.text}'`),
      span: makeSpan(lineStarts, leftover.start, tokens[tokens.length - 1]!.end),
    });
  }
  return expr;
}

function evalConstExpr(expr: CsoundExpr, env: Map<string, number>): number {
  switch (expr.kind) {
    case "number":
      return expr.value;
    case "ident":
      return env.get(expr.name.toLowerCase()) ?? 0;
    case "unary": {
      const val = evalConstExpr(expr.operand, env);
      return expr.op === "-" ? -val : val;
    }
    case "binary": {
      const l = evalConstExpr(expr.left, env);
      const r = evalConstExpr(expr.right, env);
      switch (expr.op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          return r !== 0 ? l / r : 0;
        case "%":
          return r !== 0 ? l % r : 0;
        case "^":
          return Math.pow(l, r);
        default:
          return 0;
      }
    }
    case "call":
      return 0;
  }
}

function splitTopLevelCommas(raw: string, baseOffset: number): Array<{ text: string; offset: number }> {
  const parts: Array<{ text: string; offset: number }> = [];
  let depth = 0;
  let segStart = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (ch === "," && depth === 0) {
      parts.push({ text: raw.slice(segStart, i), offset: baseOffset + segStart });
      segStart = i + 1;
    }
  }
  parts.push({ text: raw.slice(segStart), offset: baseOffset + segStart });
  return parts;
}

function findTopLevelEquals(raw: string): number {
  let depth = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (ch === "=" && depth === 0) {
      if (raw[i + 1] !== "=" && raw[i - 1] !== "!" && raw[i - 1] !== "<" && raw[i - 1] !== ">") {
        return i;
      }
    }
  }
  return -1;
}

function deriveTitle(uri: string, comments: CsoundComment[]): string {
  const base = uri.split(/[\\/]/).pop() ?? uri;
  const stem = base.replace(/\.(orc|sco|csd)$/i, "");
  if (stem.length > 0 && stem !== "sample") return stem;
  const firstComment = comments[0]?.text.replace(/^;+\s*/, "").trim();
  return firstComment && firstComment.length > 0 ? firstComment : "CsoundProgram";
}

function detectFormat(text: string, uri?: string): "orc" | "sco" | "csd" {
  if (uri !== undefined) {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".csd")) return "csd";
    if (lower.endsWith(".sco")) return "sco";
    if (lower.endsWith(".orc")) return "orc";
  }
  if (/<CsoundSynthesizer>/i.test(text) || /<CsInstruments>/i.test(text) || /<CsScore>/i.test(text)) {
    return "csd";
  }
  if (/\binstr\b/i.test(text) || /\b(sr|kr|ksmps|nchnls|0dbfs)\s*=/i.test(text)) {
    return "orc";
  }
  return "sco";
}

function parseScoreLine(
  trimmed: string,
  lineStartOffset: number,
  lineEndOffset: number,
  lineStarts: number[],
  diagnostics: CsoundParseDiagnostic[],
): CsoundScoreStatement | null {
  const firstChar = trimmed[0]?.toLowerCase() ?? "";
  if (!SCORE_EVENT_KINDS.has(firstChar)) {
    return null;
  }
  if (trimmed.length > 1 && !/\s/.test(trimmed[1]!)) {
    return null;
  }
  const opcode = firstChar as CsoundScoreEventKind;
  const rest = trimmed.slice(1).trim();
  const pfields: number[] = [];
  if (rest.length > 0) {
    const parts = rest.split(/\s+/);
    for (const part of parts) {
      const val = Number(part);
      if (Number.isNaN(val)) {
        diagnostics.push({
          code: CsoundErrorCode.SYNTAX_ERROR.id,
          rule: CsoundErrorCode.SYNTAX_ERROR.rule,
          severity: CsoundErrorCode.SYNTAX_ERROR.severity,
          message: CsoundErrorCode.SYNTAX_ERROR.message(`invalid score p-field '${part}'`),
          span: makeSpan(lineStarts, lineStartOffset, lineEndOffset),
        });
      } else {
        pfields.push(val);
      }
    }
  }
  return {
    opcode,
    pfields,
    raw: trimmed,
    span: makeSpan(lineStarts, lineStartOffset, lineEndOffset),
  };
}

/**
 * Parses a Csound / MUSIC-N source string (`.orc`, `.sco`, or `.csd`) into a `CsoundProgram`.
 */
export function parseCsound(text: string, uri?: string): CsoundProgram {
  const resolvedUri = uri ?? "sample.orc";
  const lineStarts = buildLineStarts(text);
  const format = detectFormat(text, uri);

  const headers: CsoundHeaderAssignment[] = [];
  const instruments: CsoundInstrument[] = [];
  const globalStatements: CsoundStatement[] = [];
  const scoreStatements: CsoundScoreStatement[] = [];
  const comments: CsoundComment[] = [];
  const parseDiagnostics: CsoundParseDiagnostic[] = [];
  const headerEnv = new Map<string, number>();

  let hasCsoundSynthesizerTag = false;
  let hasCsInstrumentsTag = false;
  let hasCsScoreTag = false;

  let section: "orc" | "sco" | "options" = format === "sco" ? "sco" : "orc";
  let currentInstr: CsoundInstrument | null = null;
  let inBlockComment = false;

  const lines = text.split(/\r?\n/);
  let cursor = 0;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const rawLine = lines[lineIdx]!;
    const lineOffset = lineStarts[lineIdx] ?? cursor;
    cursor = lineOffset + rawLine.length + 1;

    let codeLine = rawLine;
    // Handle block comments /* ... */
    if (inBlockComment) {
      const endBlock = codeLine.indexOf("*/");
      if (endBlock === -1) {
        comments.push({
          text: codeLine.trim(),
          span: makeSpan(lineStarts, lineOffset, lineOffset + rawLine.length),
        });
        continue;
      }
      codeLine = " ".repeat(endBlock + 2) + codeLine.slice(endBlock + 2);
      inBlockComment = false;
    }

    const startBlock = codeLine.indexOf("/*");
    if (startBlock !== -1) {
      const endBlock = codeLine.indexOf("*/", startBlock + 2);
      if (endBlock === -1) {
        comments.push({
          text: codeLine.slice(startBlock).trim(),
          span: makeSpan(lineStarts, lineOffset + startBlock, lineOffset + rawLine.length),
        });
        codeLine = codeLine.slice(0, startBlock);
        inBlockComment = true;
      } else {
        codeLine = codeLine.slice(0, startBlock) + " ".repeat(endBlock + 2 - startBlock) + codeLine.slice(endBlock + 2);
      }
    }

    // Strip ; comments (and // comments)
    const semiIdx = codeLine.indexOf(";");
    const slashIdx = codeLine.indexOf("//");
    let commentIdx = -1;
    if (semiIdx !== -1 && slashIdx !== -1) {
      commentIdx = Math.min(semiIdx, slashIdx);
    } else {
      commentIdx = semiIdx !== -1 ? semiIdx : slashIdx;
    }

    if (commentIdx !== -1) {
      const commentText = codeLine.slice(commentIdx).trim();
      comments.push({
        text: commentText,
        span: makeSpan(lineStarts, lineOffset + commentIdx, lineOffset + rawLine.length),
      });
      codeLine = codeLine.slice(0, commentIdx);
    }

    const leadWs = codeLine.length - codeLine.trimStart().length;
    const trimmed = codeLine.trim();
    if (trimmed.length === 0) continue;

    const stmtStart = lineOffset + leadWs;
    const stmtEnd = stmtStart + trimmed.length;
    const stmtSpan = makeSpan(lineStarts, stmtStart, stmtEnd);

    // Check XML CSD tags
    const tagMatch = /^<\/?(Cs[A-Za-z]+)>$/i.exec(trimmed);
    if (tagMatch) {
      const tagName = tagMatch[1]!.toLowerCase();
      const isClosing = trimmed.startsWith("</");
      if (tagName === "csoundsynthesizer") {
        hasCsoundSynthesizerTag = true;
      } else if (tagName === "csinstruments") {
        hasCsInstrumentsTag = true;
        section = isClosing ? "orc" : "orc";
      } else if (tagName === "csscore") {
        hasCsScoreTag = true;
        section = isClosing ? "orc" : "sco";
      } else if (tagName === "csoptions") {
        section = isClosing ? "orc" : "options";
      }
      continue;
    }

    if (section === "options") {
      continue;
    }

    // Score section or score-like lines outside instruments
    if (section === "sco" && currentInstr === null) {
      const scoStmt = parseScoreLine(trimmed, stmtStart, stmtEnd, lineStarts, parseDiagnostics);
      if (scoStmt) {
        scoreStatements.push(scoStmt);
      } else {
        parseDiagnostics.push({
          code: CsoundErrorCode.SYNTAX_ERROR.id,
          rule: CsoundErrorCode.SYNTAX_ERROR.rule,
          severity: CsoundErrorCode.SYNTAX_ERROR.severity,
          message: CsoundErrorCode.SYNTAX_ERROR.message(`unrecognized score statement '${trimmed}'`),
          span: stmtSpan,
        });
      }
      continue;
    }

    // Orchestra: instr <id>
    const instrMatch = /^instr\b(.*)$/i.exec(trimmed);
    if (instrMatch) {
      if (currentInstr !== null) {
        parseDiagnostics.push({
          code: CsoundErrorCode.UNCLOSED_INSTR.id,
          rule: CsoundErrorCode.UNCLOSED_INSTR.rule,
          severity: CsoundErrorCode.UNCLOSED_INSTR.severity,
          message: CsoundErrorCode.UNCLOSED_INSTR.message(`nested 'instr' before closing 'instr ${currentInstr.id}'`),
          span: stmtSpan,
        });
        instruments.push(currentInstr);
      }
      const idRaw = instrMatch[1]!.trim();
      if (idRaw.length === 0) {
        parseDiagnostics.push({
          code: CsoundErrorCode.SYNTAX_ERROR.id,
          rule: CsoundErrorCode.SYNTAX_ERROR.rule,
          severity: CsoundErrorCode.SYNTAX_ERROR.severity,
          message: CsoundErrorCode.SYNTAX_ERROR.message("missing instrument number or name after 'instr'"),
          span: stmtSpan,
        });
      }
      const idToken = idRaw.split(/[\s,]+/)[0] ?? "";
      const parsedNum = Number(idToken);
      const numericId = idToken.length > 0 && !Number.isNaN(parsedNum) ? parsedNum : undefined;
      currentInstr = {
        id: idToken || "0",
        numericId,
        statements: [],
        span: stmtSpan,
        headerSpan: stmtSpan,
      };
      continue;
    }

    // Orchestra: endin
    if (/^endin\b/i.test(trimmed)) {
      if (currentInstr === null) {
        parseDiagnostics.push({
          code: CsoundErrorCode.UNCLOSED_INSTR.id,
          rule: CsoundErrorCode.UNCLOSED_INSTR.rule,
          severity: CsoundErrorCode.UNCLOSED_INSTR.severity,
          message: CsoundErrorCode.UNCLOSED_INSTR.message("'endin' found without matching 'instr'"),
          span: stmtSpan,
        });
      } else {
        currentInstr.span = makeSpan(lineStarts, currentInstr.span.startOffset, stmtEnd);
        instruments.push(currentInstr);
        currentInstr = null;
      }
      continue;
    }

    // Assignment statement: <target> = <expr>
    const eqPos = findTopLevelEquals(trimmed);
    if (eqPos !== -1) {
      const lhsRaw = trimmed.slice(0, eqPos).trim();
      const rhsRawWithLead = trimmed.slice(eqPos + 1);
      const rhsLeadWs = rhsRawWithLead.length - rhsRawWithLead.trimStart().length;
      const rhsRaw = rhsRawWithLead.trim();
      const rhsBaseOffset = stmtStart + eqPos + 1 + rhsLeadWs;

      if (!/^(?:0dbfs|[A-Za-z_][A-Za-z0-9_]*)$/i.test(lhsRaw)) {
        parseDiagnostics.push({
          code: CsoundErrorCode.SYNTAX_ERROR.id,
          rule: CsoundErrorCode.SYNTAX_ERROR.rule,
          severity: CsoundErrorCode.SYNTAX_ERROR.severity,
          message: CsoundErrorCode.SYNTAX_ERROR.message(`invalid assignment target '${lhsRaw}'`),
          span: makeSpan(lineStarts, stmtStart, stmtStart + eqPos),
        });
        continue;
      }

      const expr = parseExpressionText(rhsRaw, rhsBaseOffset, lineStarts, parseDiagnostics);
      const targetSpan = makeSpan(lineStarts, stmtStart, stmtStart + lhsRaw.length);

      if (currentInstr === null && HEADER_NAMES.has(lhsRaw.toLowerCase())) {
        const val = evalConstExpr(expr, headerEnv);
        headerEnv.set(lhsRaw.toLowerCase(), val);
        headers.push({
          name: lhsRaw.toLowerCase(),
          value: val,
          expr,
          span: stmtSpan,
          nameSpan: targetSpan,
        });
      } else {
        const assignStmt: CsoundStatement = {
          kind: "assignment",
          target: lhsRaw,
          expr,
          span: stmtSpan,
          targetSpan,
        };
        if (currentInstr !== null) {
          currentInstr.statements.push(assignStmt);
        } else {
          globalStatements.push(assignStmt);
        }
      }
      continue;
    }

    // Score fallback if top-level .orc contains score lines? No, only if format === "sco"
    // Otherwise parse opcode statement:
    // Form A: <zero-output-opcode> <arg1>, <arg2>, ...
    // Form B: <target1>[, <target2>...] <opcode> [<arg1>, ...]
    const firstTokenMatch = /^([A-Za-z_][A-Za-z0-9_]*)(.*)$/.exec(trimmed);
    if (!firstTokenMatch) {
      parseDiagnostics.push({
        code: CsoundErrorCode.SYNTAX_ERROR.id,
        rule: CsoundErrorCode.SYNTAX_ERROR.rule,
        severity: CsoundErrorCode.SYNTAX_ERROR.severity,
        message: CsoundErrorCode.SYNTAX_ERROR.message(`unrecognized statement '${trimmed}'`),
        span: stmtSpan,
      });
      continue;
    }

    const firstToken = firstTokenMatch[1]!;
    const afterFirst = firstTokenMatch[2]!;
    const lowerFirst = firstToken.toLowerCase();

    if (ZERO_OUTPUT_OPCODES.has(lowerFirst)) {
      const argLead = afterFirst.length - afterFirst.trimStart().length;
      const argsStr = afterFirst.trim();
      const argsBase = stmtStart + firstToken.length + argLead;
      const args: CsoundExpr[] = [];
      if (argsStr.length > 0) {
        for (const seg of splitTopLevelCommas(argsStr, argsBase)) {
          const segLead = seg.text.length - seg.text.trimStart().length;
          const segTrimmed = seg.text.trim();
          if (segTrimmed.length > 0) {
            args.push(parseExpressionText(segTrimmed, seg.offset + segLead, lineStarts, parseDiagnostics));
          }
        }
      }
      const opcodeStmt: CsoundOpcodeStmt = {
        kind: "opcode",
        targets: [],
        opcode: firstToken,
        args,
        span: stmtSpan,
        opcodeSpan: makeSpan(lineStarts, stmtStart, stmtStart + firstToken.length),
      };
      if (currentInstr !== null) {
        currentInstr.statements.push(opcodeStmt);
      } else {
        globalStatements.push(opcodeStmt);
      }
      continue;
    }

    // Form B: parse comma-separated targets followed by whitespace and opcode name
    const targetListMatch =
      /^([A-Za-z_][A-Za-z0-9_]*(?:\s*,\s*[A-Za-z_][A-Za-z0-9_]*)*)\s+([A-Za-z_][A-Za-z0-9_]*)(.*)$/.exec(trimmed);
    if (!targetListMatch) {
      parseDiagnostics.push({
        code: CsoundErrorCode.SYNTAX_ERROR.id,
        rule: CsoundErrorCode.SYNTAX_ERROR.rule,
        severity: CsoundErrorCode.SYNTAX_ERROR.severity,
        message: CsoundErrorCode.SYNTAX_ERROR.message(`malformed unit-generator statement '${trimmed}'`),
        span: stmtSpan,
      });
      continue;
    }

    const targetsRaw = targetListMatch[1]!;
    const opcodeName = targetListMatch[2]!;
    const restArgs = targetListMatch[3]!;
    const targets = targetsRaw.split(",").map((t) => t.trim());

    const opcodeOffsetInTrimmed = trimmed.indexOf(opcodeName, targetsRaw.length);
    const opcodeStart = stmtStart + opcodeOffsetInTrimmed;
    const opcodeSpan = makeSpan(lineStarts, opcodeStart, opcodeStart + opcodeName.length);

    const argLead = restArgs.length - restArgs.trimStart().length;
    const argsStr = restArgs.trim();
    const argsBase = opcodeStart + opcodeName.length + argLead;
    const args: CsoundExpr[] = [];
    if (argsStr.length > 0) {
      for (const seg of splitTopLevelCommas(argsStr, argsBase)) {
        const segLead = seg.text.length - seg.text.trimStart().length;
        const segTrimmed = seg.text.trim();
        if (segTrimmed.length > 0) {
          args.push(parseExpressionText(segTrimmed, seg.offset + segLead, lineStarts, parseDiagnostics));
        }
      }
    }

    const opcodeStmt: CsoundOpcodeStmt = {
      kind: "opcode",
      targets,
      opcode: opcodeName,
      args,
      span: stmtSpan,
      opcodeSpan,
    };
    if (currentInstr !== null) {
      currentInstr.statements.push(opcodeStmt);
    } else {
      globalStatements.push(opcodeStmt);
    }
  }

  if (currentInstr !== null) {
    parseDiagnostics.push({
      code: CsoundErrorCode.UNCLOSED_INSTR.id,
      rule: CsoundErrorCode.UNCLOSED_INSTR.rule,
      severity: CsoundErrorCode.UNCLOSED_INSTR.severity,
      message: CsoundErrorCode.UNCLOSED_INSTR.message(`'instr ${currentInstr.id}' is missing closing 'endin'`),
      span: currentInstr.headerSpan,
    });
    instruments.push(currentInstr);
  }

  return {
    uri: resolvedUri,
    title: deriveTitle(resolvedUri, comments),
    format,
    headers,
    instruments,
    globalStatements,
    scoreStatements,
    comments,
    parseDiagnostics,
    hasCsoundSynthesizerTag,
    hasCsInstrumentsTag,
    hasCsScoreTag,
  };
}

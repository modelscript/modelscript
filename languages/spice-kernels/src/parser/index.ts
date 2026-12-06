// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom parser for NASA JPL SPICE Text Kernels (.tf, .tpc, .tls, .tm, .ti, .tsc).
 *
 * Parses KPL/<TYPE> headers, descriptive text sections, \begindata / \begintext
 * blocks, scalar and parenthesized vector assignments (= and +=), Fortran D/E
 * real literals, single-quoted strings, and @-prefixed epoch literals.
 */

import { SpiceKernelsErrorCode } from "../errors.js";
import type {
  SpiceAssignment,
  SpiceAssignmentOp,
  SpiceDataBlock,
  SpiceKernelKind,
  SpiceKernelsProgram,
  SpiceKernelsSpan,
  SpiceKernelsVariable,
  SpiceParseDiagnostic,
  SpiceTextSection,
  SpiceValue,
  SpiceVariableDataType,
} from "../types.js";

function computeLineStarts(text: string): number[] {
  const starts: number[] = [0];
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
  const lineIdx = Math.max(0, hi);
  const lineStart = lineStarts[lineIdx] ?? 0;
  return {
    line: lineIdx + 1,
    col: Math.max(1, offset - lineStart + 1),
  };
}

function makeSpan(lineStarts: number[], startOffset: number, endOffset: number): SpiceKernelsSpan {
  const pos = offsetToLineCol(lineStarts, startOffset);
  return {
    startOffset,
    endOffset,
    line: pos.line,
    col: pos.col,
  };
}

function inferKernelKind(header: string | undefined, uri: string): SpiceKernelKind {
  if (header) {
    const slashIdx = header.indexOf("/");
    const suffix = (slashIdx >= 0 ? header.slice(slashIdx + 1) : header).toUpperCase();
    if (suffix === "FK") return "FK";
    if (suffix === "PCK") return "PCK";
    if (suffix === "LSK") return "LSK";
    if (suffix === "MK") return "MK";
    if (suffix === "IK") return "IK";
    if (suffix === "SCLK") return "SCLK";
    if (suffix === "EK") return "EK";
  }
  const lower = uri.toLowerCase();
  if (lower.endsWith(".tf")) return "FK";
  if (lower.endsWith(".tpc")) return "PCK";
  if (lower.endsWith(".tls")) return "LSK";
  if (lower.endsWith(".tm")) return "MK";
  if (lower.endsWith(".ti")) return "IK";
  if (lower.endsWith(".tsc")) return "SCLK";
  return "UNKNOWN";
}

function inferDataType(values: SpiceValue[]): SpiceVariableDataType {
  if (values.length === 0) return "empty";
  let hasNum = false;
  let hasStr = false;
  let hasEpoch = false;
  for (const v of values) {
    if (v.kind === "number") hasNum = true;
    else if (v.kind === "epoch") hasEpoch = true;
    else hasStr = true;
  }
  const kindsCount = (hasNum ? 1 : 0) + (hasStr ? 1 : 0) + (hasEpoch ? 1 : 0);
  if (kindsCount > 1) return "mixed";
  if (hasNum) return "number";
  if (hasEpoch) return "epoch";
  return "string";
}

function fileBasename(uri: string): string {
  const normalized = uri.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

type DataTokenKind =
  | "BEGINDATA"
  | "BEGINTEXT"
  | "OP_ASSIGN"
  | "OP_APPEND"
  | "LPAREN"
  | "RPAREN"
  | "COMMA"
  | "STRING"
  | "EPOCH"
  | "NUMBER"
  | "IDENT";

interface DataToken {
  kind: DataTokenKind;
  raw: string;
  value?: number | string | undefined;
  span: SpiceKernelsSpan;
}

function isIdentStart(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_";
}

function isIdentCont(ch: string): boolean {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9") || ch === "." || ch === ":" || ch === "/" || ch === "-";
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/;

function tokenizeDataSection(
  text: string,
  startOffset: number,
  lineStarts: number[],
  diagnostics: SpiceParseDiagnostic[],
): { tokens: DataToken[]; nextOffset: number; endSpan: SpiceKernelsSpan | undefined; closed: boolean } {
  const tokens: DataToken[] = [];
  let pos = startOffset;
  let closed = false;
  let endSpan: SpiceKernelsSpan | undefined;

  while (pos < text.length) {
    const ch = text[pos] ?? "";

    // Skip whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      pos++;
      continue;
    }

    // Check section markers \begintext or \begindata
    if (ch === "\\") {
      if (text.startsWith("\\begintext", pos)) {
        const after = text[pos + 10] ?? "";
        if (after === "" || after === " " || after === "\t" || after === "\r" || after === "\n") {
          endSpan = makeSpan(lineStarts, pos, pos + 10);
          pos += 10;
          closed = true;
          break;
        }
      }
      if (text.startsWith("\\begindata", pos)) {
        const after = text[pos + 10] ?? "";
        if (after === "" || after === " " || after === "\t" || after === "\r" || after === "\n") {
          const span = makeSpan(lineStarts, pos, pos + 10);
          tokens.push({ kind: "BEGINDATA", raw: "\\begindata", span });
          pos += 10;
          continue;
        }
      }
      const errSpan = makeSpan(lineStarts, pos, pos + 1);
      diagnostics.push({
        code: SpiceKernelsErrorCode.SYNTAX_ERROR.id,
        numericCode: SpiceKernelsErrorCode.SYNTAX_ERROR.code,
        rule: SpiceKernelsErrorCode.SYNTAX_ERROR.rule,
        severity: SpiceKernelsErrorCode.SYNTAX_ERROR.severity,
        message: SpiceKernelsErrorCode.SYNTAX_ERROR.message("unexpected '\\' inside \\begindata section"),
        span: errSpan,
      });
      pos++;
      continue;
    }

    if (ch === "(") {
      tokens.push({ kind: "LPAREN", raw: "(", span: makeSpan(lineStarts, pos, pos + 1) });
      pos++;
      continue;
    }

    if (ch === ")") {
      tokens.push({ kind: "RPAREN", raw: ")", span: makeSpan(lineStarts, pos, pos + 1) });
      pos++;
      continue;
    }

    if (ch === ",") {
      tokens.push({ kind: "COMMA", raw: ",", span: makeSpan(lineStarts, pos, pos + 1) });
      pos++;
      continue;
    }

    if (ch === "+" && text[pos + 1] === "=") {
      tokens.push({ kind: "OP_APPEND", raw: "+=", span: makeSpan(lineStarts, pos, pos + 2) });
      pos += 2;
      continue;
    }

    if (ch === "=") {
      tokens.push({ kind: "OP_ASSIGN", raw: "=", span: makeSpan(lineStarts, pos, pos + 1) });
      pos++;
      continue;
    }

    // Single-quoted string literal (with '' escape)
    if (ch === "'") {
      const strStart = pos;
      pos++;
      let unescaped = "";
      let terminated = false;
      while (pos < text.length) {
        const c = text[pos] ?? "";
        if (c === "\n" || c === "\r") {
          break;
        }
        if (c === "'") {
          if (text[pos + 1] === "'") {
            unescaped += "'";
            pos += 2;
            continue;
          }
          terminated = true;
          pos++;
          break;
        }
        unescaped += c;
        pos++;
      }
      const span = makeSpan(lineStarts, strStart, pos);
      if (!terminated) {
        diagnostics.push({
          code: SpiceKernelsErrorCode.UNTERMINATED_STRING.id,
          numericCode: SpiceKernelsErrorCode.UNTERMINATED_STRING.code,
          rule: SpiceKernelsErrorCode.UNTERMINATED_STRING.rule,
          severity: SpiceKernelsErrorCode.UNTERMINATED_STRING.severity,
          message: SpiceKernelsErrorCode.UNTERMINATED_STRING.message("missing closing single quote '''"),
          span,
        });
      }
      tokens.push({
        kind: "STRING",
        raw: text.slice(strStart, pos),
        value: unescaped,
        span,
      });
      continue;
    }

    // Epoch literal (@...)
    if (ch === "@") {
      const epochStart = pos;
      pos++;
      while (pos < text.length) {
        const c = text[pos] ?? "";
        if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === ")" || c === ",") {
          break;
        }
        pos++;
      }
      const raw = text.slice(epochStart, pos);
      const span = makeSpan(lineStarts, epochStart, pos);
      if (raw.length === 1) {
        diagnostics.push({
          code: SpiceKernelsErrorCode.SYNTAX_ERROR.id,
          numericCode: SpiceKernelsErrorCode.SYNTAX_ERROR.code,
          rule: SpiceKernelsErrorCode.SYNTAX_ERROR.rule,
          severity: SpiceKernelsErrorCode.SYNTAX_ERROR.severity,
          message: SpiceKernelsErrorCode.SYNTAX_ERROR.message("empty '@' epoch literal"),
          span,
        });
      }
      tokens.push({
        kind: "EPOCH",
        raw,
        value: raw.slice(1),
        span,
      });
      continue;
    }

    // Numeric literal (including Fortran D exponent)
    if (isDigit(ch) || ((ch === "+" || ch === "-" || ch === ".") && NUMBER_RE.test(text.slice(pos, pos + 40)))) {
      const slice = text.slice(pos);
      const match = NUMBER_RE.exec(slice);
      if (match && match[0]) {
        const raw = match[0];
        const nextCh = text[pos + raw.length] ?? "";
        const nextIsDelimiter =
          nextCh === "" ||
          nextCh === " " ||
          nextCh === "\t" ||
          nextCh === "\r" ||
          nextCh === "\n" ||
          nextCh === ")" ||
          nextCh === "," ||
          nextCh === "=";
        if (nextIsDelimiter) {
          const normalized = raw.replace(/[dD]/g, "e");
          const numVal = Number(normalized);
          const span = makeSpan(lineStarts, pos, pos + raw.length);
          tokens.push({
            kind: "NUMBER",
            raw,
            value: Number.isFinite(numVal) ? numVal : 0,
            span,
          });
          pos += raw.length;
          continue;
        }
      }
    }

    // Identifier / Kernel variable name
    if (isIdentStart(ch)) {
      const idStart = pos;
      pos++;
      while (pos < text.length && isIdentCont(text[pos] ?? "")) {
        pos++;
      }
      const raw = text.slice(idStart, pos);
      tokens.push({
        kind: "IDENT",
        raw,
        value: raw,
        span: makeSpan(lineStarts, idStart, pos),
      });
      continue;
    }

    // Unexpected character
    const badSpan = makeSpan(lineStarts, pos, pos + 1);
    diagnostics.push({
      code: SpiceKernelsErrorCode.SYNTAX_ERROR.id,
      numericCode: SpiceKernelsErrorCode.SYNTAX_ERROR.code,
      rule: SpiceKernelsErrorCode.SYNTAX_ERROR.rule,
      severity: SpiceKernelsErrorCode.SYNTAX_ERROR.severity,
      message: SpiceKernelsErrorCode.SYNTAX_ERROR.message(`unexpected token '${ch}'`),
      span: badSpan,
    });
    pos++;
  }

  return { tokens, nextOffset: pos, endSpan, closed };
}

function tokenToValue(tok: DataToken): SpiceValue | null {
  switch (tok.kind) {
    case "NUMBER":
      return { kind: "number", value: typeof tok.value === "number" ? tok.value : 0, raw: tok.raw, span: tok.span };
    case "STRING":
      return { kind: "string", value: typeof tok.value === "string" ? tok.value : "", raw: tok.raw, span: tok.span };
    case "EPOCH":
      return {
        kind: "epoch",
        value: typeof tok.value === "string" ? tok.value : tok.raw,
        raw: tok.raw,
        span: tok.span,
      };
    case "IDENT":
      return { kind: "identifier", value: tok.raw, raw: tok.raw, span: tok.span };
    default:
      return null;
  }
}

function parseTokensIntoAssignments(
  tokens: DataToken[],
  lineStarts: number[],
  diagnostics: SpiceParseDiagnostic[],
): SpiceAssignment[] {
  const assignments: SpiceAssignment[] = [];
  let idx = 0;

  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (tok.kind === "BEGINDATA") {
      diagnostics.push({
        code: SpiceKernelsErrorCode.SYNTAX_ERROR.id,
        numericCode: SpiceKernelsErrorCode.SYNTAX_ERROR.code,
        rule: SpiceKernelsErrorCode.SYNTAX_ERROR.rule,
        severity: SpiceKernelsErrorCode.SYNTAX_ERROR.severity,
        message: SpiceKernelsErrorCode.SYNTAX_ERROR.message("nested \\begindata inside active data block"),
        span: tok.span,
      });
      idx++;
      continue;
    }

    if (tok.kind !== "IDENT") {
      diagnostics.push({
        code: SpiceKernelsErrorCode.SYNTAX_ERROR.id,
        numericCode: SpiceKernelsErrorCode.SYNTAX_ERROR.code,
        rule: SpiceKernelsErrorCode.SYNTAX_ERROR.rule,
        severity: SpiceKernelsErrorCode.SYNTAX_ERROR.severity,
        message: SpiceKernelsErrorCode.SYNTAX_ERROR.message(`expected kernel variable name before '${tok.raw}'`),
        span: tok.span,
      });
      idx++;
      continue;
    }

    const opTok = tokens[idx + 1];
    if (!opTok || (opTok.kind !== "OP_ASSIGN" && opTok.kind !== "OP_APPEND")) {
      diagnostics.push({
        code: SpiceKernelsErrorCode.SYNTAX_ERROR.id,
        numericCode: SpiceKernelsErrorCode.SYNTAX_ERROR.code,
        rule: SpiceKernelsErrorCode.SYNTAX_ERROR.rule,
        severity: SpiceKernelsErrorCode.SYNTAX_ERROR.severity,
        message: SpiceKernelsErrorCode.SYNTAX_ERROR.message(`expected '=' or '+=' after '${tok.raw}'`),
        span: opTok ? opTok.span : tok.span,
      });
      idx++;
      continue;
    }

    const operator: SpiceAssignmentOp = opTok.kind === "OP_APPEND" ? "+=" : "=";
    const valStartTok = tokens[idx + 2];
    if (!valStartTok) {
      diagnostics.push({
        code: SpiceKernelsErrorCode.SYNTAX_ERROR.id,
        numericCode: SpiceKernelsErrorCode.SYNTAX_ERROR.code,
        rule: SpiceKernelsErrorCode.SYNTAX_ERROR.rule,
        severity: SpiceKernelsErrorCode.SYNTAX_ERROR.severity,
        message: SpiceKernelsErrorCode.SYNTAX_ERROR.message(`missing value after '${tok.raw} ${operator}'`),
        span: opTok.span,
      });
      break;
    }

    if (valStartTok.kind === "LPAREN") {
      const values: SpiceValue[] = [];
      let cur = idx + 3;
      let closedParen = false;
      let endOffset = valStartTok.span.endOffset;

      while (cur < tokens.length) {
        const item = tokens[cur]!;
        if (item.kind === "RPAREN") {
          closedParen = true;
          endOffset = item.span.endOffset;
          cur++;
          break;
        }
        if (item.kind === "COMMA") {
          cur++;
          continue;
        }
        // Recover if a new assignment begins without closing ')'
        const nextItem = tokens[cur + 1];
        if (item.kind === "IDENT" && nextItem && (nextItem.kind === "OP_ASSIGN" || nextItem.kind === "OP_APPEND")) {
          break;
        }
        const val = tokenToValue(item);
        if (val) {
          values.push(val);
          endOffset = item.span.endOffset;
        } else {
          diagnostics.push({
            code: SpiceKernelsErrorCode.SYNTAX_ERROR.id,
            numericCode: SpiceKernelsErrorCode.SYNTAX_ERROR.code,
            rule: SpiceKernelsErrorCode.SYNTAX_ERROR.rule,
            severity: SpiceKernelsErrorCode.SYNTAX_ERROR.severity,
            message: SpiceKernelsErrorCode.SYNTAX_ERROR.message(`unexpected token '${item.raw}' inside vector value`),
            span: item.span,
          });
        }
        cur++;
      }

      if (!closedParen) {
        diagnostics.push({
          code: SpiceKernelsErrorCode.UNCLOSED_VECTOR.id,
          numericCode: SpiceKernelsErrorCode.UNCLOSED_VECTOR.code,
          rule: SpiceKernelsErrorCode.UNCLOSED_VECTOR.rule,
          severity: SpiceKernelsErrorCode.UNCLOSED_VECTOR.severity,
          message: SpiceKernelsErrorCode.UNCLOSED_VECTOR.message(tok.raw),
          span: valStartTok.span,
        });
      }

      assignments.push({
        key: tok.raw,
        operator,
        values,
        isVector: true,
        inDataBlock: true,
        span: makeSpan(lineStarts, tok.span.startOffset, endOffset),
        keySpan: tok.span,
      });
      idx = cur;
      continue;
    }

    const scalar = tokenToValue(valStartTok);
    if (!scalar) {
      diagnostics.push({
        code: SpiceKernelsErrorCode.SYNTAX_ERROR.id,
        numericCode: SpiceKernelsErrorCode.SYNTAX_ERROR.code,
        rule: SpiceKernelsErrorCode.SYNTAX_ERROR.rule,
        severity: SpiceKernelsErrorCode.SYNTAX_ERROR.severity,
        message: SpiceKernelsErrorCode.SYNTAX_ERROR.message(`invalid value '${valStartTok.raw}' for '${tok.raw}'`),
        span: valStartTok.span,
      });
      idx += 3;
      continue;
    }

    assignments.push({
      key: tok.raw,
      operator,
      values: [scalar],
      isVector: false,
      inDataBlock: true,
      span: makeSpan(lineStarts, tok.span.startOffset, valStartTok.span.endOffset),
      keySpan: tok.span,
    });
    idx += 3;
  }

  return assignments;
}

/**
 * Parses a NASA JPL SPICE Text Kernel source string into a structured `SpiceKernelsProgram`.
 */
export function parseSpiceKernels(text: string, uri: string = "kernel.tf"): SpiceKernelsProgram {
  const lineStarts = computeLineStarts(text);
  const parseDiagnostics: SpiceParseDiagnostic[] = [];
  const dataBlocks: SpiceDataBlock[] = [];
  const assignments: SpiceAssignment[] = [];
  const textSections: SpiceTextSection[] = [];
  const variables = new Map<string, SpiceKernelsVariable>();

  let header: string | undefined;
  let headerSpan: SpiceKernelsSpan | undefined;
  let titleCandidate: string | undefined;

  let pos = 0;
  let textRunStart = 0;
  let sawFirstNonEmptyLine = false;

  while (pos < text.length) {
    const nlIdx = text.indexOf("\n", pos);
    const rawLineEnd = nlIdx >= 0 ? nlIdx : text.length;
    const lineWithoutCr =
      rawLineEnd > pos && text[rawLineEnd - 1] === "\r" ? text.slice(pos, rawLineEnd - 1) : text.slice(pos, rawLineEnd);
    const trimmed = lineWithoutCr.trim();

    if (!sawFirstNonEmptyLine && trimmed.length > 0) {
      sawFirstNonEmptyLine = true;
      const kplMatch = /^KPL\/([A-Za-z0-9_-]+)/.exec(trimmed);
      if (kplMatch) {
        const leadWs = lineWithoutCr.search(/\S/);
        const hStart = pos + Math.max(0, leadWs);
        const hEnd = hStart + trimmed.length;
        header = kplMatch[0];
        headerSpan = makeSpan(lineStarts, hStart, hEnd);
      } else if (trimmed !== "\\begindata" && trimmed !== "\\begintext") {
        titleCandidate = trimmed;
      }
    } else if (
      sawFirstNonEmptyLine &&
      !titleCandidate &&
      trimmed.length > 0 &&
      trimmed !== "\\begindata" &&
      trimmed !== "\\begintext"
    ) {
      titleCandidate = trimmed;
    }

    if (trimmed === "\\begindata") {
      // Flush preceding text section
      if (pos > textRunStart) {
        const secText = text.slice(textRunStart, pos);
        if (secText.trim().length > 0) {
          textSections.push({
            text: secText,
            span: makeSpan(lineStarts, textRunStart, pos),
          });
        }
      }

      const leadWs = lineWithoutCr.search(/\S/);
      const markerStart = pos + Math.max(0, leadWs);
      const markerEnd = markerStart + "\\begindata".length;
      const startSpan = makeSpan(lineStarts, markerStart, markerEnd);

      const dataBodyStart = nlIdx >= 0 ? nlIdx + 1 : text.length;
      const { tokens, nextOffset, endSpan, closed } = tokenizeDataSection(
        text,
        dataBodyStart,
        lineStarts,
        parseDiagnostics,
      );
      const blockAssignments = parseTokensIntoAssignments(tokens, lineStarts, parseDiagnostics);

      dataBlocks.push({
        startLine: startSpan.line,
        endLine: endSpan?.line,
        closed,
        startSpan,
        endSpan,
        assignments: blockAssignments,
      });

      for (const a of blockAssignments) {
        assignments.push(a);
      }

      // Advance to end of the line containing \begintext (or EOF)
      if (closed && nextOffset <= text.length) {
        const endNl = text.indexOf("\n", nextOffset);
        pos = endNl >= 0 ? endNl + 1 : text.length;
      } else {
        pos = nextOffset;
      }
      textRunStart = pos;
      continue;
    }

    pos = nlIdx >= 0 ? nlIdx + 1 : text.length;
  }

  if (text.length > textRunStart) {
    const trailing = text.slice(textRunStart);
    if (trailing.trim().length > 0) {
      textSections.push({
        text: trailing,
        span: makeSpan(lineStarts, textRunStart, text.length),
      });
    }
  }

  // Materialize kernel pool variables (= replaces, += appends)
  for (const a of assignments) {
    if (a.operator === "+=") {
      const existing = variables.get(a.key);
      if (existing) {
        const merged = [...existing.values, ...a.values];
        variables.set(a.key, {
          key: a.key,
          values: merged,
          dataType: inferDataType(merged),
          isVector: true,
          span: a.span,
        });
        continue;
      }
    }
    variables.set(a.key, {
      key: a.key,
      values: [...a.values],
      dataType: inferDataType(a.values),
      isVector: a.isVector || a.values.length > 1,
      span: a.span,
    });
  }

  const kernelKind = inferKernelKind(header, uri);
  const title = titleCandidate ?? header ?? (fileBasename(uri) || "SPICE Text Kernel");

  return {
    uri,
    header,
    headerSpan,
    kernelKind,
    title,
    dataBlocks,
    assignments,
    variables,
    textSections,
    parseDiagnostics,
  };
}

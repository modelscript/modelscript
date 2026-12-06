// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom right-to-left parser for APL (Iverson, 1962/1966).
 *
 * Parses comments (`⍝`), numeric strands (including high-minus `¯`), string literals,
 * dfns (`{ ... }`), traditional `∇ ... ∇` functions, derived operators (`+/`, `×/`, `∘.op`, `f.g`),
 * diamond (`⋄`) statement separators, and monadic/dyadic right-to-left expressions.
 */

import { AplErrorCode } from "../errors.js";
import type {
  AplAssignmentInfo,
  AplComment,
  AplDfnDef,
  AplExpr,
  AplParseDiagnostic,
  AplProgram,
  AplSpan,
  AplStatement,
  AplTradfnDef,
  AplValueKind,
} from "../types.js";

interface SourceLine {
  lineNum: number;
  raw: string;
  startOffset: number;
  endOffset: number;
}

interface StatementSegment {
  text: string;
  line: number;
  col: number;
  startOffset: number;
  endOffset: number;
}

type ExprTokenKind =
  | "number"
  | "string"
  | "ident"
  | "quad"
  | "op"
  | "reduce"
  | "outer"
  | "inner"
  | "assign"
  | "lparen"
  | "rparen"
  | "lbrack"
  | "rbrack"
  | "lbrace"
  | "rbrace"
  | "semi"
  | "diamond";

interface ExprToken {
  kind: ExprTokenKind;
  text: string;
  op?: string | undefined;
  rightOp?: string | undefined;
  numValue?: number | undefined;
  isInt?: boolean | undefined;
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
}

const PRIMITIVE_OPS = new Set<string>([
  "+",
  "-",
  "×",
  "÷",
  "⋆",
  "⍟",
  "○",
  "⍴",
  "⍳",
  "⌈",
  "⌊",
  "⌽",
  "⊖",
  "⍉",
  "∼",
  "~",
  "|",
  "!",
  "?",
  ",",
  "⍪",
  "↑",
  "↓",
  "∈",
  "⍸",
  "⊥",
  "⊤",
  "⌹",
  "⊂",
  "⊃",
  "∩",
  "∪",
  "=",
  "≠",
  "<",
  "≤",
  ">",
  "≥",
  "∧",
  "∨",
  "⍲",
  "⍱",
]);

const REDUCE_GLYPHS = new Set<string>(["/", "\\", "⌿", "⍀"]);

function isIdentStart(ch: string): boolean {
  return (
    (ch >= "A" && ch <= "Z") ||
    (ch >= "a" && ch <= "z") ||
    ch === "_" ||
    ch === "∆" ||
    ch === "⍙" ||
    ch === "⍺" ||
    ch === "⍵"
  );
}

function isIdentCont(ch: string): boolean {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function splitLines(text: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let offset = 0;
  let lineNum = 1;
  while (offset <= text.length) {
    const nlIdx = text.indexOf("\n", offset);
    if (nlIdx === -1) {
      const raw = text.slice(offset).replace(/\r$/, "");
      lines.push({ lineNum, raw, startOffset: offset, endOffset: offset + raw.length });
      break;
    }
    const rawWithCr = text.slice(offset, nlIdx);
    const raw = rawWithCr.replace(/\r$/, "");
    lines.push({ lineNum, raw, startOffset: offset, endOffset: offset + raw.length });
    offset = nlIdx + 1;
    lineNum++;
  }
  return lines;
}

function stripCommentAndSplitDiamonds(
  line: SourceLine,
  comments: AplComment[],
  diagnostics: AplParseDiagnostic[],
): StatementSegment[] {
  const raw = line.raw;
  let codeEnd = raw.length;
  let inString = false;
  let braceDepth = 0;
  let parenDepth = 0;
  let brackDepth = 0;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inString) {
      if (ch === "'") {
        if (i + 1 < raw.length && raw[i + 1] === "'") {
          i++;
        } else {
          inString = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      inString = true;
      continue;
    }
    if (ch === "⍝") {
      codeEnd = i;
      const commentText = raw.slice(i + 1).trim();
      comments.push({
        text: commentText,
        span: {
          line: line.lineNum,
          col: i + 1,
          startOffset: line.startOffset + i,
          endOffset: line.endOffset,
        },
      });
      break;
    }
  }

  if (inString) {
    diagnostics.push({
      code: AplErrorCode.SYNTAX_ERROR.id,
      message: AplErrorCode.SYNTAX_ERROR.message("unterminated string literal"),
      span: {
        line: line.lineNum,
        col: 1,
        startOffset: line.startOffset,
        endOffset: line.startOffset + codeEnd,
      },
    });
  }

  const codePart = raw.slice(0, codeEnd);
  const segments: StatementSegment[] = [];
  let segStart = 0;
  inString = false;

  for (let i = 0; i < codePart.length; i++) {
    const ch = codePart[i]!;
    if (inString) {
      if (ch === "'") {
        if (i + 1 < codePart.length && codePart[i + 1] === "'") {
          i++;
        } else {
          inString = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      inString = true;
      continue;
    }
    if (ch === "{") braceDepth++;
    else if (ch === "}" && braceDepth > 0) braceDepth--;
    else if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (ch === "[") brackDepth++;
    else if (ch === "]" && brackDepth > 0) brackDepth--;
    else if (ch === "⋄" && braceDepth === 0 && parenDepth === 0 && brackDepth === 0) {
      pushTrimmedSegment(codePart, segStart, i, line, segments);
      segStart = i + 1;
    }
  }
  pushTrimmedSegment(codePart, segStart, codePart.length, line, segments);
  return segments;
}

function pushTrimmedSegment(
  codePart: string,
  from: number,
  to: number,
  line: SourceLine,
  out: StatementSegment[],
): void {
  let s = from;
  let e = to;
  while (s < e && (codePart[s] === " " || codePart[s] === "\t")) s++;
  while (e > s && (codePart[e - 1] === " " || codePart[e - 1] === "\t")) e--;
  if (e > s) {
    out.push({
      text: codePart.slice(s, e),
      line: line.lineNum,
      col: s + 1,
      startOffset: line.startOffset + s,
      endOffset: line.startOffset + e,
    });
  }
}

function tokenizeSegment(
  text: string,
  baseOffset: number,
  line: number,
  baseCol: number,
  diagnostics: AplParseDiagnostic[],
): ExprToken[] {
  const tokens: ExprToken[] = [];
  let i = 0;
  const n = text.length;

  while (i < n) {
    const ch = text[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }

    const tokOffset = baseOffset + i;
    const tokCol = baseCol + i;

    if (ch === "←") {
      tokens.push({
        kind: "assign",
        text: "←",
        startOffset: tokOffset,
        endOffset: tokOffset + 1,
        line,
        col: tokCol,
      });
      i++;
      continue;
    }

    if (ch === "(") {
      tokens.push({ kind: "lparen", text: "(", startOffset: tokOffset, endOffset: tokOffset + 1, line, col: tokCol });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen", text: ")", startOffset: tokOffset, endOffset: tokOffset + 1, line, col: tokCol });
      i++;
      continue;
    }
    if (ch === "[") {
      tokens.push({ kind: "lbrack", text: "[", startOffset: tokOffset, endOffset: tokOffset + 1, line, col: tokCol });
      i++;
      continue;
    }
    if (ch === "]") {
      tokens.push({ kind: "rbrack", text: "]", startOffset: tokOffset, endOffset: tokOffset + 1, line, col: tokCol });
      i++;
      continue;
    }
    if (ch === "{") {
      tokens.push({ kind: "lbrace", text: "{", startOffset: tokOffset, endOffset: tokOffset + 1, line, col: tokCol });
      i++;
      continue;
    }
    if (ch === "}") {
      tokens.push({ kind: "rbrace", text: "}", startOffset: tokOffset, endOffset: tokOffset + 1, line, col: tokCol });
      i++;
      continue;
    }
    if (ch === ";") {
      tokens.push({ kind: "semi", text: ";", startOffset: tokOffset, endOffset: tokOffset + 1, line, col: tokCol });
      i++;
      continue;
    }
    if (ch === "⋄") {
      tokens.push({ kind: "diamond", text: "⋄", startOffset: tokOffset, endOffset: tokOffset + 1, line, col: tokCol });
      i++;
      continue;
    }

    // String literal '...'
    if (ch === "'") {
      const start = i;
      i++;
      let val = "";
      while (i < n) {
        if (text[i] === "'") {
          if (i + 1 < n && text[i + 1] === "'") {
            val += "'";
            i += 2;
            continue;
          }
          i++;
          break;
        }
        val += text[i]!;
        i++;
      }
      tokens.push({
        kind: "string",
        text: val,
        startOffset: tokOffset,
        endOffset: baseOffset + i,
        line,
        col: tokCol,
      });
      if (i > n || (i === n && text[n - 1] !== "'" && start === n - 1)) {
        diagnostics.push({
          code: AplErrorCode.SYNTAX_ERROR.id,
          message: AplErrorCode.SYNTAX_ERROR.message("unterminated string literal"),
          span: { line, col: tokCol, startOffset: tokOffset, endOffset: baseOffset + i },
        });
      }
      continue;
    }

    // Number literal (supports high-minus ¯, decimals, and scientific notation 1E¯3)
    const startsNumber =
      isDigit(ch) ||
      (ch === "." && i + 1 < n && isDigit(text[i + 1]!)) ||
      (ch === "¯" &&
        i + 1 < n &&
        (isDigit(text[i + 1]!) || (text[i + 1] === "." && i + 2 < n && isDigit(text[i + 2]!))));

    if (startsNumber) {
      const start = i;
      if (text[i] === "¯") i++;
      while (i < n && isDigit(text[i]!)) i++;
      let hasDot = false;
      if (i < n && text[i] === "." && i + 1 < n && isDigit(text[i + 1]!)) {
        hasDot = true;
        i++;
        while (i < n && isDigit(text[i]!)) i++;
      }
      let hasExp = false;
      if (i < n && (text[i] === "e" || text[i] === "E")) {
        const expSave = i;
        i++;
        if (i < n && (text[i] === "¯" || text[i] === "+" || text[i] === "-")) i++;
        const expDigits = i;
        while (i < n && isDigit(text[i]!)) i++;
        if (i === expDigits) {
          i = expSave;
        } else {
          hasExp = true;
        }
      }
      const rawNum = text.slice(start, i);
      const normalized = rawNum.replace(/¯/g, "-");
      const parsed = Number(normalized);
      tokens.push({
        kind: "number",
        text: rawNum,
        numValue: parsed,
        isInt: !hasDot && !hasExp && Number.isInteger(parsed),
        startOffset: tokOffset,
        endOffset: baseOffset + i,
        line,
        col: tokCol,
      });
      continue;
    }

    // Quad system name ⎕, ⎕IO, ...
    if (ch === "⎕") {
      const start = i;
      i++;
      while (i < n && isIdentCont(text[i]!)) i++;
      tokens.push({
        kind: "quad",
        text: text.slice(start, i),
        startOffset: tokOffset,
        endOffset: baseOffset + i,
        line,
        col: tokCol,
      });
      continue;
    }

    // Identifier
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < n && isIdentCont(text[i]!)) i++;
      tokens.push({
        kind: "ident",
        text: text.slice(start, i),
        startOffset: tokOffset,
        endOffset: baseOffset + i,
        line,
        col: tokCol,
      });
      continue;
    }

    // Outer product ∘.op
    if (ch === "∘" && i + 2 < n && text[i + 1] === "." && PRIMITIVE_OPS.has(text[i + 2]!)) {
      const opChar = text[i + 2]!;
      tokens.push({
        kind: "outer",
        text: `∘.${opChar}`,
        op: opChar,
        startOffset: tokOffset,
        endOffset: tokOffset + 3,
        line,
        col: tokCol,
      });
      i += 3;
      continue;
    }

    // Primitive operators, reductions (f/), and inner products (f.g)
    if (PRIMITIVE_OPS.has(ch)) {
      if (i + 1 < n && REDUCE_GLYPHS.has(text[i + 1]!)) {
        const glyph = text[i + 1]!;
        tokens.push({
          kind: "reduce",
          text: `${ch}${glyph}`,
          op: ch,
          startOffset: tokOffset,
          endOffset: tokOffset + 2,
          line,
          col: tokCol,
        });
        i += 2;
        continue;
      }
      if (i + 2 < n && text[i + 1] === "." && PRIMITIVE_OPS.has(text[i + 2]!)) {
        const rightOp = text[i + 2]!;
        tokens.push({
          kind: "inner",
          text: `${ch}.${rightOp}`,
          op: ch,
          rightOp,
          startOffset: tokOffset,
          endOffset: tokOffset + 3,
          line,
          col: tokCol,
        });
        i += 3;
        continue;
      }
      tokens.push({
        kind: "op",
        text: ch,
        op: ch,
        startOffset: tokOffset,
        endOffset: tokOffset + 1,
        line,
        col: tokCol,
      });
      i++;
      continue;
    }

    // Unknown character: report syntax diagnostic and skip
    diagnostics.push({
      code: AplErrorCode.SYNTAX_ERROR.id,
      message: AplErrorCode.SYNTAX_ERROR.message(`unexpected token '${ch}'`),
      span: { line, col: tokCol, startOffset: tokOffset, endOffset: tokOffset + 1 },
    });
    i++;
  }

  return tokens;
}

function makeTokSpan(first: ExprToken, last: ExprToken): AplSpan {
  return {
    line: first.line,
    col: first.col,
    startOffset: first.startOffset,
    endOffset: last.endOffset,
  };
}

function parseTokensToExpr(
  tokens: ExprToken[],
  knownFunctions: Set<string>,
  diagnostics: AplParseDiagnostic[],
  fallbackSpan: AplSpan,
): AplExpr {
  if (tokens.length === 0) {
    diagnostics.push({
      code: AplErrorCode.SYNTAX_ERROR.id,
      message: AplErrorCode.SYNTAX_ERROR.message("expected expression"),
      span: fallbackSpan,
    });
    return { kind: "number", value: 0, isInt: true, span: fallbackSpan };
  }

  function findMatchingClose(startIdx: number, openKind: ExprTokenKind, closeKind: ExprTokenKind): number {
    let depth = 0;
    for (let k = startIdx; k < tokens.length; k++) {
      const knd = tokens[k]!.kind;
      if (knd === openKind) depth++;
      else if (knd === closeKind) {
        depth--;
        if (depth === 0) return k;
      }
    }
    return -1;
  }

  function parsePrimary(pos: number): { expr: AplExpr; nextPos: number } {
    const tok = tokens[pos]!;

    // Numeric literal or numeric strand vector
    if (tok.kind === "number") {
      const nums: number[] = [tok.numValue ?? 0];
      let endPos = pos + 1;
      let allInt = tok.isInt ?? false;
      while (endPos < tokens.length && tokens[endPos]!.kind === "number") {
        const nextTok = tokens[endPos]!;
        nums.push(nextTok.numValue ?? 0);
        if (!nextTok.isInt) allInt = false;
        endPos++;
      }
      const span = makeTokSpan(tok, tokens[endPos - 1]!);
      let base: AplExpr =
        nums.length === 1
          ? { kind: "number", value: nums[0]!, isInt: allInt, span }
          : { kind: "vector", elements: nums, span };
      return parsePostfixIndex(base, endPos);
    }

    if (tok.kind === "string") {
      const span = makeTokSpan(tok, tok);
      return parsePostfixIndex({ kind: "string", value: tok.text, span }, pos + 1);
    }

    if (tok.kind === "quad") {
      const span = makeTokSpan(tok, tok);
      return parsePostfixIndex({ kind: "quad", name: tok.text, span }, pos + 1);
    }

    if (tok.kind === "ident") {
      const span = makeTokSpan(tok, tok);
      return parsePostfixIndex({ kind: "ident", name: tok.text, span }, pos + 1);
    }

    if (tok.kind === "lparen") {
      const closeIdx = findMatchingClose(pos, "lparen", "rparen");
      if (closeIdx === -1) {
        diagnostics.push({
          code: AplErrorCode.SYNTAX_ERROR.id,
          message: AplErrorCode.SYNTAX_ERROR.message("unbalanced '('"),
          span: makeTokSpan(tok, tok),
        });
        const inner = parseTokensToExpr(tokens.slice(pos + 1), knownFunctions, diagnostics, fallbackSpan);
        return {
          expr: { kind: "paren", expr: inner, span: makeTokSpan(tok, tokens[tokens.length - 1]!) },
          nextPos: tokens.length,
        };
      }
      const innerSlice = tokens.slice(pos + 1, closeIdx);
      const innerSpan = makeTokSpan(tok, tokens[closeIdx]!);
      if (innerSlice.length === 0) {
        diagnostics.push({
          code: AplErrorCode.SYNTAX_ERROR.id,
          message: AplErrorCode.SYNTAX_ERROR.message("empty parenthesized expression '()'"),
          span: innerSpan,
        });
        return parsePostfixIndex({ kind: "number", value: 0, isInt: true, span: innerSpan }, closeIdx + 1);
      }
      const inner = parseTokensToExpr(innerSlice, knownFunctions, diagnostics, innerSpan);
      return parsePostfixIndex({ kind: "paren", expr: inner, span: innerSpan }, closeIdx + 1);
    }

    if (tok.kind === "lbrace") {
      const closeIdx = findMatchingClose(pos, "lbrace", "rbrace");
      if (closeIdx === -1) {
        diagnostics.push({
          code: AplErrorCode.SYNTAX_ERROR.id,
          message: AplErrorCode.SYNTAX_ERROR.message("unclosed dfn '{'"),
          span: makeTokSpan(tok, tok),
        });
        return {
          expr: { kind: "dfn", body: [], rawBody: "", span: makeTokSpan(tok, tokens[tokens.length - 1]!) },
          nextPos: tokens.length,
        };
      }
      const dfnSpan = makeTokSpan(tok, tokens[closeIdx]!);
      const innerTokens = tokens.slice(pos + 1, closeIdx);
      const bodyStmts = parseDfnTokenStatements(innerTokens, knownFunctions, diagnostics, dfnSpan);
      const rawBody = innerTokens.map((t) => t.text).join(" ");
      return parsePostfixIndex({ kind: "dfn", body: bodyStmts, rawBody, span: dfnSpan }, closeIdx + 1);
    }

    diagnostics.push({
      code: AplErrorCode.SYNTAX_ERROR.id,
      message: AplErrorCode.SYNTAX_ERROR.message(`unexpected token '${tok.text}' in expression`),
      span: makeTokSpan(tok, tok),
    });
    return { expr: { kind: "number", value: 0, isInt: true, span: makeTokSpan(tok, tok) }, nextPos: pos + 1 };
  }

  function parsePostfixIndex(base: AplExpr, pos: number): { expr: AplExpr; nextPos: number } {
    let curr = base;
    let currPos = pos;
    while (currPos < tokens.length && tokens[currPos]!.kind === "lbrack") {
      const openTok = tokens[currPos]!;
      const closeIdx = findMatchingClose(currPos, "lbrack", "rbrack");
      if (closeIdx === -1) {
        diagnostics.push({
          code: AplErrorCode.SYNTAX_ERROR.id,
          message: AplErrorCode.SYNTAX_ERROR.message("unclosed bracket index '['"),
          span: makeTokSpan(openTok, openTok),
        });
        return { expr: curr, nextPos: tokens.length };
      }
      const inner = tokens.slice(currPos + 1, closeIdx);
      const indices: AplExpr[] = [];
      let segStart = 0;
      let depth = 0;
      for (let k = 0; k <= inner.length; k++) {
        const atEnd = k === inner.length;
        const t = atEnd ? undefined : inner[k]!;
        if (!atEnd && t) {
          if (t.kind === "lparen" || t.kind === "lbrack" || t.kind === "lbrace") depth++;
          else if ((t.kind === "rparen" || t.kind === "rbrack" || t.kind === "rbrace") && depth > 0) depth--;
        }
        if (atEnd || (depth === 0 && t?.kind === "semi")) {
          const slice = inner.slice(segStart, k);
          if (slice.length > 0) {
            indices.push(
              parseTokensToExpr(slice, knownFunctions, diagnostics, makeTokSpan(openTok, tokens[closeIdx]!)),
            );
          }
          segStart = k + 1;
        }
      }
      curr = {
        kind: "index",
        target: curr,
        indices,
        span: makeTokSpan(openTok, tokens[closeIdx]!),
      };
      currPos = closeIdx + 1;
    }
    return { expr: curr, nextPos: currPos };
  }

  function parseRightToLeft(pos: number): { expr: AplExpr; nextPos: number } {
    if (pos >= tokens.length) {
      return { expr: { kind: "number", value: 0, isInt: true, span: fallbackSpan }, nextPos: pos };
    }
    const tok = tokens[pos]!;

    // Reduction / scan operator in prefix position: +/X, ×/X
    if (tok.kind === "reduce") {
      if (pos + 1 >= tokens.length) {
        diagnostics.push({
          code: AplErrorCode.SYNTAX_ERROR.id,
          message: AplErrorCode.SYNTAX_ERROR.message(`reduction '${tok.text}' is missing its right operand`),
          span: makeTokSpan(tok, tok),
        });
        return {
          expr: {
            kind: "reduce",
            op: tok.op ?? "+",
            operand: { kind: "number", value: 0, isInt: true },
            span: makeTokSpan(tok, tok),
          },
          nextPos: pos + 1,
        };
      }
      const right = parseRightToLeft(pos + 1);
      return {
        expr: {
          kind: "reduce",
          op: tok.op ?? "+",
          operand: right.expr,
          span: makeTokSpan(tok, tokens[right.nextPos - 1] ?? tok),
        },
        nextPos: right.nextPos,
      };
    }

    // Monadic primitive operator: ⍴X, ⍳N, -X, ⋆X
    if (tok.kind === "op") {
      if (pos + 1 >= tokens.length) {
        diagnostics.push({
          code: AplErrorCode.SYNTAX_ERROR.id,
          message: AplErrorCode.SYNTAX_ERROR.message(`monadic operator '${tok.text}' is missing its operand`),
          span: makeTokSpan(tok, tok),
        });
        return {
          expr: {
            kind: "monadic",
            op: tok.text,
            operand: { kind: "number", value: 0, isInt: true },
            span: makeTokSpan(tok, tok),
          },
          nextPos: pos + 1,
        };
      }
      const right = parseRightToLeft(pos + 1);
      return {
        expr: {
          kind: "monadic",
          op: tok.text,
          operand: right.expr,
          span: makeTokSpan(tok, tokens[right.nextPos - 1] ?? tok),
        },
        nextPos: right.nextPos,
      };
    }

    // Monadic user-defined function call: FN X
    if (tok.kind === "ident" && knownFunctions.has(tok.text) && pos + 1 < tokens.length) {
      const nextTok = tokens[pos + 1]!;
      if (nextTok.kind !== "op" && nextTok.kind !== "outer" && nextTok.kind !== "inner" && nextTok.kind !== "assign") {
        const right = parseRightToLeft(pos + 1);
        return {
          expr: {
            kind: "call",
            callee: tok.text,
            rightArg: right.expr,
            span: makeTokSpan(tok, tokens[right.nextPos - 1] ?? tok),
          },
          nextPos: right.nextPos,
        };
      }
    }

    // Primary value on the left, optionally followed by a dyadic operator/function
    const left = parsePrimary(pos);
    if (left.nextPos >= tokens.length) {
      return left;
    }

    const opTok = tokens[left.nextPos]!;
    if (opTok.kind === "outer") {
      if (left.nextPos + 1 >= tokens.length) {
        diagnostics.push({
          code: AplErrorCode.SYNTAX_ERROR.id,
          message: AplErrorCode.SYNTAX_ERROR.message(`outer product '${opTok.text}' is missing its right operand`),
          span: makeTokSpan(opTok, opTok),
        });
        return left;
      }
      const right = parseRightToLeft(left.nextPos + 1);
      return {
        expr: {
          kind: "outerProduct",
          op: opTok.op ?? "×",
          left: left.expr,
          right: right.expr,
          span: makeTokSpan(tok, tokens[right.nextPos - 1] ?? opTok),
        },
        nextPos: right.nextPos,
      };
    }

    if (opTok.kind === "inner") {
      if (left.nextPos + 1 >= tokens.length) {
        diagnostics.push({
          code: AplErrorCode.SYNTAX_ERROR.id,
          message: AplErrorCode.SYNTAX_ERROR.message(`inner product '${opTok.text}' is missing its right operand`),
          span: makeTokSpan(opTok, opTok),
        });
        return left;
      }
      const right = parseRightToLeft(left.nextPos + 1);
      return {
        expr: {
          kind: "innerProduct",
          leftOp: opTok.op ?? "+",
          rightOp: opTok.rightOp ?? "×",
          left: left.expr,
          right: right.expr,
          span: makeTokSpan(tok, tokens[right.nextPos - 1] ?? opTok),
        },
        nextPos: right.nextPos,
      };
    }

    if (opTok.kind === "op") {
      if (left.nextPos + 1 >= tokens.length) {
        diagnostics.push({
          code: AplErrorCode.SYNTAX_ERROR.id,
          message: AplErrorCode.SYNTAX_ERROR.message(`dyadic operator '${opTok.text}' is missing its right operand`),
          span: makeTokSpan(opTok, opTok),
        });
        return left;
      }
      const right = parseRightToLeft(left.nextPos + 1);
      return {
        expr: {
          kind: "dyadic",
          op: opTok.text,
          left: left.expr,
          right: right.expr,
          span: makeTokSpan(tok, tokens[right.nextPos - 1] ?? opTok),
        },
        nextPos: right.nextPos,
      };
    }

    // Dyadic user-defined function call: A FN B
    if (opTok.kind === "ident" && knownFunctions.has(opTok.text) && left.nextPos + 1 < tokens.length) {
      const right = parseRightToLeft(left.nextPos + 1);
      return {
        expr: {
          kind: "call",
          callee: opTok.text,
          leftArg: left.expr,
          rightArg: right.expr,
          span: makeTokSpan(tok, tokens[right.nextPos - 1] ?? opTok),
        },
        nextPos: right.nextPos,
      };
    }

    // Trailing unexpected tokens
    if (opTok.kind === "rparen" || opTok.kind === "rbrack" || opTok.kind === "rbrace") {
      diagnostics.push({
        code: AplErrorCode.SYNTAX_ERROR.id,
        message: AplErrorCode.SYNTAX_ERROR.message(`unexpected closing delimiter '${opTok.text}'`),
        span: makeTokSpan(opTok, opTok),
      });
    } else {
      diagnostics.push({
        code: AplErrorCode.SYNTAX_ERROR.id,
        message: AplErrorCode.SYNTAX_ERROR.message(`unexpected token '${opTok.text}' after expression`),
        span: makeTokSpan(opTok, opTok),
      });
    }
    return { expr: left.expr, nextPos: tokens.length };
  }

  return parseRightToLeft(0).expr;
}

function parseDfnTokenStatements(
  tokens: ExprToken[],
  knownFunctions: Set<string>,
  diagnostics: AplParseDiagnostic[],
  span: AplSpan,
): AplStatement[] {
  if (tokens.length === 0) return [];
  const stmts: AplStatement[] = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i <= tokens.length; i++) {
    const atEnd = i === tokens.length;
    const tok = atEnd ? undefined : tokens[i]!;
    if (!atEnd && tok) {
      if (tok.kind === "lparen" || tok.kind === "lbrack" || tok.kind === "lbrace") depth++;
      else if ((tok.kind === "rparen" || tok.kind === "rbrack" || tok.kind === "rbrace") && depth > 0) depth--;
    }
    if (atEnd || (depth === 0 && tok?.kind === "diamond")) {
      const slice = tokens.slice(start, i);
      if (slice.length > 0) {
        stmts.push(parseTokenStatement(slice, slice.map((t) => t.text).join(" "), knownFunctions, diagnostics, span));
      }
      start = i + 1;
    }
  }
  return stmts;
}

function parseTokenStatement(
  tokens: ExprToken[],
  rawText: string,
  knownFunctions: Set<string>,
  diagnostics: AplParseDiagnostic[],
  span: AplSpan,
): AplStatement {
  if (
    tokens.length >= 2 &&
    (tokens[0]!.kind === "ident" || tokens[0]!.kind === "quad") &&
    tokens[1]!.kind === "assign"
  ) {
    const targetTok = tokens[0]!;
    const rhsTokens = tokens.slice(2);
    const arrowPos = rawText.indexOf("←");
    const rawExpr = arrowPos >= 0 ? rawText.slice(arrowPos + 1).trim() : rhsTokens.map((t) => t.text).join(" ");
    const expr = parseTokensToExpr(rhsTokens, knownFunctions, diagnostics, span);
    if (targetTok.kind === "quad" && targetTok.text === "⎕") {
      return { kind: "output", expr, rawExpr, span };
    }
    return {
      kind: "assign",
      target: targetTok.text,
      expr,
      rawExpr,
      isQuadOutput: targetTok.kind === "quad",
      span,
    };
  }
  const expr = parseTokensToExpr(tokens, knownFunctions, diagnostics, span);
  return { kind: "expr", expr, rawExpr: rawText, span };
}

function classifyExprValue(expr: AplExpr): {
  isVector: boolean;
  vectorLength?: number | undefined;
  valueKind: AplValueKind;
  numericValue?: number | undefined;
  vectorValues?: number[] | undefined;
} {
  if (expr.kind === "number") {
    return {
      isVector: false,
      valueKind: expr.isInt ? "integer" : "real",
      numericValue: expr.value,
    };
  }
  if (expr.kind === "vector") {
    return {
      isVector: true,
      vectorLength: expr.elements.length,
      valueKind: "vector",
      vectorValues: [...expr.elements],
    };
  }
  if (expr.kind === "dfn") {
    return { isVector: false, valueKind: "dfn" };
  }
  if (expr.kind === "paren") {
    return classifyExprValue(expr.expr);
  }
  if (
    expr.kind === "monadic" &&
    expr.op === "⍳" &&
    expr.operand.kind === "number" &&
    expr.operand.isInt &&
    expr.operand.value >= 0
  ) {
    return { isVector: true, vectorLength: expr.operand.value, valueKind: "vector" };
  }
  return { isVector: false, valueKind: "real" };
}

function parseTradfnHeader(
  headerText: string,
  span: AplSpan,
  diagnostics: AplParseDiagnostic[],
): {
  name: string;
  resultVar?: string | undefined;
  leftArg?: string | undefined;
  rightArg?: string | undefined;
  locals: string[];
} {
  const semiParts = headerText.split(";").map((p) => p.trim());
  const sigPart = semiParts[0] ?? "";
  const locals = semiParts.slice(1).filter((s) => s.length > 0);

  let resultVar: string | undefined;
  let headBody = sigPart;
  const arrowIdx = sigPart.indexOf("←");
  if (arrowIdx >= 0) {
    resultVar = sigPart.slice(0, arrowIdx).trim();
    headBody = sigPart.slice(arrowIdx + 1).trim();
    if (!resultVar) {
      diagnostics.push({
        code: AplErrorCode.SYNTAX_ERROR.id,
        message: AplErrorCode.SYNTAX_ERROR.message("missing result variable before '←' in '∇' header"),
        span,
      });
    }
  }

  const words = headBody.split(/\s+/).filter((w) => w.length > 0);
  if (words.length === 0) {
    diagnostics.push({
      code: AplErrorCode.DOMAIN_ERROR.id,
      message: AplErrorCode.DOMAIN_ERROR.message("traditional function '∇' header is missing a function name"),
      span,
    });
    return { name: "__anon_tradfn", resultVar, locals };
  }
  if (words.length === 1) {
    return { name: words[0]!, resultVar, locals };
  }
  if (words.length === 2) {
    return { name: words[0]!, rightArg: words[1]!, resultVar, locals };
  }
  return { leftArg: words[0]!, name: words[1]!, rightArg: words[2]!, resultVar, locals };
}

function exprContainsIdent(expr: AplExpr, target: string): boolean {
  switch (expr.kind) {
    case "ident":
      return expr.name === target;
    case "monadic":
    case "reduce":
      return exprContainsIdent(expr.operand, target);
    case "dyadic":
    case "outerProduct":
    case "innerProduct":
      return exprContainsIdent(expr.left, target) || exprContainsIdent(expr.right, target);
    case "call":
      return (
        (expr.leftArg ? exprContainsIdent(expr.leftArg, target) : false) || exprContainsIdent(expr.rightArg, target)
      );
    case "index":
      return exprContainsIdent(expr.target, target) || expr.indices.some((idx) => exprContainsIdent(idx, target));
    case "paren":
      return exprContainsIdent(expr.expr, target);
    case "dfn":
      return expr.body.some((s) => exprContainsIdent(s.expr, target));
    case "number":
    case "vector":
    case "string":
    case "quad":
      return false;
  }
}

function deriveTitle(uri: string, comments: AplComment[]): string {
  if (comments.length > 0 && comments[0]!.text.length > 0) {
    return comments[0]!.text;
  }
  const base = uri.split(/[\\/]/).pop() ?? uri;
  return base || "APL Program";
}

/**
 * Parses an APL source program (`.apl`, `.aplf`, `.dyalog`) into an `AplProgram` IR.
 */
export function parseApl(text: string, uri: string = "sample.apl"): AplProgram {
  const lines = splitLines(text);
  const comments: AplComment[] = [];
  const parseDiagnostics: AplParseDiagnostic[] = [];
  const assignments: AplAssignmentInfo[] = [];
  const variables = new Map<string, AplAssignmentInfo>();
  const tradfns = new Map<string, AplTradfnDef>();
  const dfns = new Map<string, AplDfnDef>();
  const statements: AplStatement[] = [];
  const knownFunctions = new Set<string>();

  const segments: StatementSegment[] = [];
  for (const line of lines) {
    const lineSegs = stripCommentAndSplitDiamonds(line, comments, parseDiagnostics);
    for (const seg of lineSegs) segments.push(seg);
  }

  let activeTradfn: AplTradfnDef | null = null;

  for (const seg of segments) {
    const segSpan: AplSpan = {
      line: seg.line,
      col: seg.col,
      startOffset: seg.startOffset,
      endOffset: seg.endOffset,
    };

    if (seg.text.startsWith("∇")) {
      if (activeTradfn) {
        if (seg.text.slice(1).trim().length === 0) {
          activeTradfn.closed = true;
          activeTradfn.endSpan = segSpan;
          activeTradfn.span = {
            ...activeTradfn.span,
            endOffset: segSpan.endOffset,
          };
          activeTradfn = null;
          continue;
        }
        parseDiagnostics.push({
          code: AplErrorCode.UNCLOSED_TRADFN.id,
          message: AplErrorCode.UNCLOSED_TRADFN.message(activeTradfn.name),
          span: activeTradfn.span,
        });
        activeTradfn = null;
      }
      {
        let headerRaw = seg.text.slice(1).trim();
        let closedInline = false;
        if (headerRaw.endsWith("∇") && headerRaw.length > 0) {
          headerRaw = headerRaw.slice(0, -1).trim();
          closedInline = true;
        }
        const parsedHdr = parseTradfnHeader(headerRaw, segSpan, parseDiagnostics);
        if (tradfns.has(parsedHdr.name)) {
          parseDiagnostics.push({
            code: AplErrorCode.DUPLICATE_TRADFN.id,
            message: AplErrorCode.DUPLICATE_TRADFN.message(parsedHdr.name),
            span: segSpan,
          });
        }
        const def: AplTradfnDef = {
          name: parsedHdr.name,
          resultVar: parsedHdr.resultVar,
          leftArg: parsedHdr.leftArg,
          rightArg: parsedHdr.rightArg,
          locals: parsedHdr.locals,
          body: [],
          closed: closedInline,
          span: segSpan,
          ...(closedInline ? { endSpan: segSpan } : {}),
        };
        knownFunctions.add(def.name);
        if (!tradfns.has(def.name)) {
          tradfns.set(def.name, def);
        }
        if (!closedInline) {
          activeTradfn = def;
        }
      }
      continue;
    }

    if (activeTradfn && seg.text.endsWith("∇")) {
      const beforeClose = seg.text.slice(0, -1).trim();
      if (beforeClose.length > 0) {
        const toks = tokenizeSegment(beforeClose, seg.startOffset, seg.line, seg.col, parseDiagnostics);
        if (toks.length > 0) {
          activeTradfn.body.push(parseTokenStatement(toks, beforeClose, knownFunctions, parseDiagnostics, segSpan));
        }
      }
      activeTradfn.closed = true;
      activeTradfn.endSpan = segSpan;
      activeTradfn.span = {
        ...activeTradfn.span,
        endOffset: segSpan.endOffset,
      };
      activeTradfn = null;
      continue;
    }

    const toks = tokenizeSegment(seg.text, seg.startOffset, seg.line, seg.col, parseDiagnostics);
    if (toks.length === 0) continue;

    const stmt = parseTokenStatement(toks, seg.text, knownFunctions, parseDiagnostics, segSpan);

    if (activeTradfn) {
      activeTradfn.body.push(stmt);
      continue;
    }

    statements.push(stmt);
    if (stmt.kind === "assign" && !stmt.isQuadOutput) {
      if (stmt.expr.kind === "dfn") {
        knownFunctions.add(stmt.target);
        const dfnDef: AplDfnDef = {
          name: stmt.target,
          body: stmt.expr.body,
          rawBody: stmt.expr.rawBody,
          usesAlpha: exprContainsIdent(stmt.expr, "⍺"),
          usesOmega: exprContainsIdent(stmt.expr, "⍵"),
          span: stmt.span,
        };
        dfns.set(stmt.target, dfnDef);
      }
      const cls = classifyExprValue(stmt.expr);
      const info: AplAssignmentInfo = {
        name: stmt.target,
        expr: stmt.expr,
        rawExpr: stmt.rawExpr,
        isVector: cls.isVector,
        vectorLength: cls.vectorLength,
        valueKind: cls.valueKind,
        numericValue: cls.numericValue,
        vectorValues: cls.vectorValues,
        span: stmt.span,
      };
      assignments.push(info);
      variables.set(stmt.target, info);
    }
  }

  if (activeTradfn) {
    parseDiagnostics.push({
      code: AplErrorCode.UNCLOSED_TRADFN.id,
      message: AplErrorCode.UNCLOSED_TRADFN.message(activeTradfn.name),
      span: activeTradfn.span,
    });
  }

  return {
    uri,
    title: deriveTitle(uri, comments),
    assignments,
    variables,
    tradfns,
    dfns,
    statements,
    comments,
    parseDiagnostics,
  };
}

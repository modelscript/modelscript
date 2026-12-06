// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom parser for NASA PDS3 ODL (Planetary Data System Object Description
 * Language, 1990, NASA Jet Propulsion Laboratory).
 *
 * Parses `PDS_VERSION_ID = PDS3`, `OBJECT = ... / END_OBJECT`,
 * `GROUP = ... / END_GROUP`, `KEY = value <unit>`, `^POINTER` references,
 * `/* ... * /` comments, and terminating `END` statements with exact spans.
 */

import { Pds3ErrorCode } from "../errors.js";
import type {
  Pds3Attribute,
  Pds3Block,
  Pds3Comment,
  Pds3ParseDiagnostic,
  Pds3Program,
  Pds3Span,
  Pds3Statement,
  Pds3Value,
} from "../types.js";

type TokenKind =
  | "ident"
  | "number"
  | "string"
  | "symbol"
  | "datetime"
  | "unit"
  | "caret"
  | "eq"
  | "comma"
  | "lparen"
  | "rparen"
  | "lbrace"
  | "rbrace"
  | "unknown"
  | "eof";

interface Token {
  kind: TokenKind;
  text: string;
  span: Pds3Span;
  isInteger?: boolean | undefined;
  numericValue?: number | undefined;
  unclosed?: boolean | undefined;
}

function buildLineStarts(text: string): number[] {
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
    const midStart = lineStarts[mid] ?? 0;
    if (midStart <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const lineIdx = Math.max(0, hi);
  const lineStart = lineStarts[lineIdx] ?? 0;
  return {
    line: lineIdx + 1,
    col: offset - lineStart + 1,
  };
}

function makeSpan(lineStarts: number[], startOffset: number, endOffset: number): Pds3Span {
  const lc = offsetToLineCol(lineStarts, startOffset);
  return {
    startOffset,
    endOffset,
    line: lc.line,
    col: lc.col,
  };
}

function parseBasedInteger(raw: string): number | null {
  const match = /^([+-]?)(\d+)#([0-9A-Za-z]+)#$/.exec(raw);
  if (!match) return null;
  const sign = match[1] === "-" ? -1 : 1;
  const radix = Number.parseInt(match[2] ?? "10", 10);
  const digits = match[3] ?? "";
  if (Number.isNaN(radix) || radix < 2 || radix > 36 || digits.length === 0) {
    return null;
  }
  const parsed = Number.parseInt(digits, radix);
  if (Number.isNaN(parsed)) return null;
  return sign * parsed;
}

function tokenizePds3(
  text: string,
  lineStarts: number[],
  comments: Pds3Comment[],
  diagnostics: Pds3ParseDiagnostic[],
): Token[] {
  const tokens: Token[] = [];
  const len = text.length;
  let pos = 0;

  while (pos < len) {
    const ch = text[pos] ?? "";

    // Skip whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      pos++;
      continue;
    }

    // Block comment /* ... */
    if (ch === "/" && text[pos + 1] === "*") {
      const start = pos;
      const closeIdx = text.indexOf("*/", pos + 2);
      if (closeIdx === -1) {
        const span = makeSpan(lineStarts, start, len);
        comments.push({ text: text.slice(start), span });
        diagnostics.push({
          code: Pds3ErrorCode.SYNTAX_ERROR.id,
          rule: Pds3ErrorCode.SYNTAX_ERROR.rule,
          severity: Pds3ErrorCode.SYNTAX_ERROR.severity,
          message: Pds3ErrorCode.SYNTAX_ERROR.message("unterminated /* ... */ comment"),
          span,
        });
        pos = len;
        break;
      }
      const end = closeIdx + 2;
      comments.push({
        text: text.slice(start, end),
        span: makeSpan(lineStarts, start, end),
      });
      pos = end;
      continue;
    }

    // Single-character punctuation
    if (ch === "^") {
      tokens.push({ kind: "caret", text: ch, span: makeSpan(lineStarts, pos, pos + 1) });
      pos++;
      continue;
    }
    if (ch === "=") {
      tokens.push({ kind: "eq", text: ch, span: makeSpan(lineStarts, pos, pos + 1) });
      pos++;
      continue;
    }
    if (ch === ",") {
      tokens.push({ kind: "comma", text: ch, span: makeSpan(lineStarts, pos, pos + 1) });
      pos++;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen", text: ch, span: makeSpan(lineStarts, pos, pos + 1) });
      pos++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen", text: ch, span: makeSpan(lineStarts, pos, pos + 1) });
      pos++;
      continue;
    }
    if (ch === "{") {
      tokens.push({ kind: "lbrace", text: ch, span: makeSpan(lineStarts, pos, pos + 1) });
      pos++;
      continue;
    }
    if (ch === "}") {
      tokens.push({ kind: "rbrace", text: ch, span: makeSpan(lineStarts, pos, pos + 1) });
      pos++;
      continue;
    }

    // Unit expression <...>
    if (ch === "<") {
      const start = pos;
      let end = pos + 1;
      let closed = false;
      while (end < len) {
        const c = text[end] ?? "";
        if (c === ">") {
          end++;
          closed = true;
          break;
        }
        if (c === "\r" || c === "\n") {
          break;
        }
        end++;
      }
      const raw = text.slice(start, end);
      const span = makeSpan(lineStarts, start, end);
      if (!closed) {
        diagnostics.push({
          code: Pds3ErrorCode.SYNTAX_ERROR.id,
          rule: Pds3ErrorCode.SYNTAX_ERROR.rule,
          severity: Pds3ErrorCode.SYNTAX_ERROR.severity,
          message: Pds3ErrorCode.SYNTAX_ERROR.message("unclosed unit annotation '<'"),
          span,
        });
      }
      tokens.push({ kind: "unit", text: raw, span, unclosed: !closed });
      pos = end;
      continue;
    }

    // Quoted string "..." or symbol '...'
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = pos;
      let end = pos + 1;
      let closed = false;
      while (end < len) {
        const c = text[end] ?? "";
        if (c === quote) {
          // ODL escapes embedded double quotes by doubling "" inside strings
          if (text[end + 1] === quote) {
            end += 2;
            continue;
          }
          end++;
          closed = true;
          break;
        }
        end++;
      }
      const span = makeSpan(lineStarts, start, end);
      if (!closed) {
        diagnostics.push({
          code: Pds3ErrorCode.SYNTAX_ERROR.id,
          rule: Pds3ErrorCode.SYNTAX_ERROR.rule,
          severity: Pds3ErrorCode.SYNTAX_ERROR.severity,
          message: Pds3ErrorCode.SYNTAX_ERROR.message(`unterminated ${quote === '"' ? "string" : "symbol"} literal`),
          span,
        });
      }
      tokens.push({
        kind: quote === '"' ? "string" : "symbol",
        text: text.slice(start, end),
        span,
        unclosed: !closed,
      });
      pos = end;
      continue;
    }

    // DateTime literal (YYYY-MM-DD...)
    const dtSlice = text.slice(pos, pos + 36);
    const dtMatch = /^(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?)/.exec(dtSlice);
    if (dtMatch) {
      const matched = dtMatch[1] ?? "";
      const end = pos + matched.length;
      tokens.push({
        kind: "datetime",
        text: matched,
        span: makeSpan(lineStarts, pos, end),
      });
      pos = end;
      continue;
    }

    // Based integer literal e.g. 16#FF# or +2#1010#
    const basedSlice = text.slice(pos, pos + 64);
    const basedMatch = /^([+-]?\d+#[0-9A-Za-z]+#)/.exec(basedSlice);
    if (basedMatch) {
      const matched = basedMatch[1] ?? "";
      const val = parseBasedInteger(matched);
      const end = pos + matched.length;
      if (val !== null) {
        tokens.push({
          kind: "number",
          text: matched,
          span: makeSpan(lineStarts, pos, end),
          isInteger: true,
          numericValue: val,
        });
        pos = end;
        continue;
      }
    }

    // Standard decimal or scientific number
    const numSlice = text.slice(pos, pos + 64);
    const numMatch = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(numSlice);
    if (numMatch) {
      const matched = numMatch[1] ?? "";
      const nextChar = text[pos + matched.length] ?? "";
      // Avoid splitting e.g. 1990A identifier if alphanumeric immediately follows without exponent
      if (matched.length > 0 && !/[A-Za-z_]/.test(nextChar)) {
        const end = pos + matched.length;
        const isInt = !matched.includes(".") && !/[eE]/.test(matched);
        const parsed = Number(matched);
        tokens.push({
          kind: "number",
          text: matched,
          span: makeSpan(lineStarts, pos, end),
          isInteger: isInt,
          numericValue: Number.isNaN(parsed) ? 0 : parsed,
        });
        pos = end;
        continue;
      }
    }

    // Identifier / Keyword
    if (/[A-Za-z_]/.test(ch)) {
      const start = pos;
      let end = pos + 1;
      while (end < len) {
        const c = text[end] ?? "";
        if (/[A-Za-z0-9_.:-]/.test(c)) {
          end++;
        } else {
          break;
        }
      }
      tokens.push({
        kind: "ident",
        text: text.slice(start, end),
        span: makeSpan(lineStarts, start, end),
      });
      pos = end;
      continue;
    }

    // Unexpected character
    tokens.push({
      kind: "unknown",
      text: ch,
      span: makeSpan(lineStarts, pos, pos + 1),
    });
    pos++;
  }

  tokens.push({
    kind: "eof",
    text: "",
    span: makeSpan(lineStarts, len, len),
  });
  return tokens;
}

function unquoteLiteral(raw: string, quoteChar: '"' | "'"): string {
  let inner = raw.startsWith(quoteChar) ? raw.slice(1) : raw;
  if (inner.endsWith(quoteChar)) {
    inner = inner.slice(0, -1);
  }
  const doubled = quoteChar + quoteChar;
  return inner.split(doubled).join(quoteChar);
}

function parseUnitToken(tok: Token): string {
  let inner = tok.text;
  if (inner.startsWith("<")) inner = inner.slice(1);
  if (inner.endsWith(">")) inner = inner.slice(0, -1);
  return inner.trim();
}

/**
 * Parses a NASA PDS3 ODL label document into a structured `Pds3Program` IR.
 */
export function parsePds3(text: string, uri: string = "sample.lbl"): Pds3Program {
  const lineStarts = buildLineStarts(text);
  const comments: Pds3Comment[] = [];
  const parseDiagnostics: Pds3ParseDiagnostic[] = [];
  const tokens = tokenizePds3(text, lineStarts, comments, parseDiagnostics);

  const attributes: Pds3Attribute[] = [];
  const blocks: Pds3Block[] = [];
  const statements: Pds3Statement[] = [];
  const allAttributes: Pds3Attribute[] = [];
  const allBlocks: Pds3Block[] = [];
  const blockStack: Pds3Block[] = [];

  let cursor = 0;
  let hasEnd = false;
  let endSpan: Pds3Span | undefined = undefined;
  let pdsVersionId: string | undefined = undefined;

  function peek(offset = 0): Token {
    const idx = cursor + offset;
    const tok = tokens[idx];
    if (tok !== undefined) return tok;
    const last = tokens[tokens.length - 1];
    return last ?? { kind: "eof", text: "", span: makeSpan(lineStarts, text.length, text.length) };
  }

  function advance(): Token {
    const tok = peek();
    if (tok.kind !== "eof") {
      cursor++;
    }
    return tok;
  }

  function currentScopePath(name: string): string {
    if (blockStack.length === 0) return name;
    const prefix = blockStack.map((b) => b.name).join(".");
    return `${prefix}.${name}`;
  }

  function pushAttribute(attr: Pds3Attribute): void {
    allAttributes.push(attr);
    const parent = blockStack[blockStack.length - 1];
    if (parent) {
      parent.attributes.push(attr);
      parent.statements.push(attr);
    } else {
      attributes.push(attr);
      statements.push(attr);
    }
    if (attr.key === "PDS_VERSION_ID" && !attr.isPointer && attr.value.kind !== "sequence") {
      pdsVersionId = String(attr.value.value).trim();
    }
  }

  function pushBlock(block: Pds3Block): void {
    allBlocks.push(block);
    const parent = blockStack[blockStack.length - 1];
    if (parent) {
      parent.children.push(block);
      parent.statements.push(block);
    } else {
      blocks.push(block);
      statements.push(block);
    }
    blockStack.push(block);
  }

  function parseValue(): Pds3Value | null {
    const tok = peek();
    if (tok.kind === "eof") return null;

    if (tok.kind === "lparen" || tok.kind === "lbrace") {
      const openTok = advance();
      const delimiter: "(" | "{" = openTok.kind === "lparen" ? "(" : "{";
      const closeKind: TokenKind = delimiter === "(" ? "rparen" : "rbrace";
      const items: Pds3Value[] = [];

      while (peek().kind !== "eof" && peek().kind !== closeKind) {
        const item = parseValue();
        if (item) {
          items.push(item);
        } else {
          // Recover inside sequence
          const bad = advance();
          parseDiagnostics.push({
            code: Pds3ErrorCode.SYNTAX_ERROR.id,
            rule: Pds3ErrorCode.SYNTAX_ERROR.rule,
            severity: Pds3ErrorCode.SYNTAX_ERROR.severity,
            message: Pds3ErrorCode.SYNTAX_ERROR.message(
              `unexpected token '${bad.text}' in ${delimiter}...${delimiter === "(" ? ")" : "}"}`,
            ),
            span: bad.span,
          });
        }
        if (peek().kind === "comma") {
          advance();
        } else if (peek().kind !== closeKind && peek().kind !== "eof") {
          // Allow space-separated items only with warning/error if not closed
          break;
        }
      }

      let endOffset = peek().span.endOffset;
      if (peek().kind === closeKind) {
        const closeTok = advance();
        endOffset = closeTok.span.endOffset;
      } else {
        parseDiagnostics.push({
          code: Pds3ErrorCode.SYNTAX_ERROR.id,
          rule: Pds3ErrorCode.SYNTAX_ERROR.rule,
          severity: Pds3ErrorCode.SYNTAX_ERROR.severity,
          message: Pds3ErrorCode.SYNTAX_ERROR.message(
            `unclosed '${delimiter}' value list; expected '${delimiter === "(" ? ")" : "}"}'`,
          ),
          span: openTok.span,
        });
      }

      return {
        kind: "sequence",
        items,
        delimiter,
        span: makeSpan(lineStarts, openTok.span.startOffset, endOffset),
      };
    }

    if (tok.kind === "number") {
      const numTok = advance();
      let unit: string | undefined = undefined;
      let endOffset = numTok.span.endOffset;
      if (peek().kind === "unit") {
        const unitTok = advance();
        unit = parseUnitToken(unitTok);
        endOffset = unitTok.span.endOffset;
      }
      return {
        kind: "number",
        value: numTok.numericValue ?? 0,
        raw: numTok.text,
        isInteger: numTok.isInteger ?? false,
        unit,
        span: makeSpan(lineStarts, numTok.span.startOffset, endOffset),
      };
    }

    if (tok.kind === "datetime") {
      const dtTok = advance();
      return {
        kind: "datetime",
        value: dtTok.text,
        span: dtTok.span,
      };
    }

    if (tok.kind === "string" || tok.kind === "symbol") {
      const strTok = advance();
      const quoteChar: '"' | "'" = strTok.kind === "string" ? '"' : "'";
      let unit: string | undefined = undefined;
      let endOffset = strTok.span.endOffset;
      if (peek().kind === "unit") {
        const unitTok = advance();
        unit = parseUnitToken(unitTok);
        endOffset = unitTok.span.endOffset;
      }
      return {
        kind: "string",
        value: unquoteLiteral(strTok.text, quoteChar),
        quoted: true,
        quoteChar,
        unit,
        span: makeSpan(lineStarts, strTok.span.startOffset, endOffset),
      };
    }

    if (tok.kind === "ident") {
      const idTok = advance();
      let unit: string | undefined = undefined;
      let endOffset = idTok.span.endOffset;
      if (peek().kind === "unit") {
        const unitTok = advance();
        unit = parseUnitToken(unitTok);
        endOffset = unitTok.span.endOffset;
      }
      return {
        kind: "identifier",
        value: idTok.text,
        unit,
        span: makeSpan(lineStarts, idTok.span.startOffset, endOffset),
      };
    }

    return null;
  }

  while (peek().kind !== "eof") {
    const first = peek();

    // Pointer attribute: ^KEY = VALUE
    if (first.kind === "caret") {
      const caretTok = advance();
      const keyTok = peek();
      if (keyTok.kind !== "ident") {
        parseDiagnostics.push({
          code: Pds3ErrorCode.SYNTAX_ERROR.id,
          rule: Pds3ErrorCode.SYNTAX_ERROR.rule,
          severity: Pds3ErrorCode.SYNTAX_ERROR.severity,
          message: Pds3ErrorCode.SYNTAX_ERROR.message("expected identifier after '^' pointer prefix"),
          span: caretTok.span,
        });
        if (keyTok.kind !== "eof") advance();
        continue;
      }
      advance();
      const eqTok = peek();
      if (eqTok.kind !== "eq") {
        parseDiagnostics.push({
          code: Pds3ErrorCode.SYNTAX_ERROR.id,
          rule: Pds3ErrorCode.SYNTAX_ERROR.rule,
          severity: Pds3ErrorCode.SYNTAX_ERROR.severity,
          message: Pds3ErrorCode.SYNTAX_ERROR.message(`expected '=' after pointer '^${keyTok.text}'`),
          span: keyTok.span,
        });
        continue;
      }
      advance();
      const val = parseValue();
      if (!val) {
        parseDiagnostics.push({
          code: Pds3ErrorCode.SYNTAX_ERROR.id,
          rule: Pds3ErrorCode.SYNTAX_ERROR.rule,
          severity: Pds3ErrorCode.SYNTAX_ERROR.severity,
          message: Pds3ErrorCode.SYNTAX_ERROR.message(`expected value for pointer '^${keyTok.text}'`),
          span: eqTok.span,
        });
        continue;
      }
      const keyUpper = keyTok.text.toUpperCase();
      const unit = "unit" in val ? val.unit : undefined;
      pushAttribute({
        kind: "attribute",
        key: keyUpper,
        isPointer: true,
        value: val,
        unit,
        path: currentScopePath(`^${keyUpper}`),
        span: makeSpan(lineStarts, caretTok.span.startOffset, val.span.endOffset),
        keySpan: makeSpan(lineStarts, caretTok.span.startOffset, keyTok.span.endOffset),
      });
      continue;
    }

    if (first.kind === "ident") {
      const upper = first.text.toUpperCase();

      // Terminating END statement (when not followed by '=')
      if (upper === "END" && peek(1).kind !== "eq") {
        const endTok = advance();
        hasEnd = true;
        endSpan = endTok.span;
        // In PDS3 labels, attached binary payload may follow END; stop ODL label parsing here.
        break;
      }

      // OBJECT = NAME | GROUP = NAME
      if ((upper === "OBJECT" || upper === "GROUP") && peek(1).kind === "eq") {
        const kwTok = advance();
        advance(); // '='
        const nameTok = peek();
        if (nameTok.kind !== "ident" && nameTok.kind !== "string" && nameTok.kind !== "symbol") {
          parseDiagnostics.push({
            code: Pds3ErrorCode.SYNTAX_ERROR.id,
            rule: Pds3ErrorCode.SYNTAX_ERROR.rule,
            severity: Pds3ErrorCode.SYNTAX_ERROR.severity,
            message: Pds3ErrorCode.SYNTAX_ERROR.message(`expected ${upper} name after '='`),
            span: kwTok.span,
          });
          continue;
        }
        advance();
        const blockName =
          nameTok.kind === "ident" ? nameTok.text : unquoteLiteral(nameTok.text, nameTok.kind === "string" ? '"' : "'");
        const blockKind: "object" | "group" = upper === "OBJECT" ? "object" : "group";
        pushBlock({
          kind: blockKind,
          name: blockName,
          closed: false,
          path: currentScopePath(blockName),
          attributes: [],
          children: [],
          statements: [],
          span: makeSpan(lineStarts, kwTok.span.startOffset, nameTok.span.endOffset),
          nameSpan: nameTok.span,
        });
        continue;
      }

      // END_OBJECT [= NAME] | END_GROUP [= NAME]
      if (upper === "END_OBJECT" || upper === "END_GROUP") {
        const endKwTok = advance();
        const actualKind: "object" | "group" = upper === "END_OBJECT" ? "object" : "group";
        let endName: string | undefined = undefined;
        let closeEndOffset = endKwTok.span.endOffset;

        if (peek().kind === "eq") {
          advance();
          const nameTok = peek();
          if (nameTok.kind === "ident" || nameTok.kind === "string" || nameTok.kind === "symbol") {
            advance();
            endName =
              nameTok.kind === "ident"
                ? nameTok.text
                : unquoteLiteral(nameTok.text, nameTok.kind === "string" ? '"' : "'");
            closeEndOffset = nameTok.span.endOffset;
          } else {
            parseDiagnostics.push({
              code: Pds3ErrorCode.SYNTAX_ERROR.id,
              rule: Pds3ErrorCode.SYNTAX_ERROR.rule,
              severity: Pds3ErrorCode.SYNTAX_ERROR.severity,
              message: Pds3ErrorCode.SYNTAX_ERROR.message(`expected block name after '${upper} ='`),
              span: endKwTok.span,
            });
          }
        }

        const closeSpan = makeSpan(lineStarts, endKwTok.span.startOffset, closeEndOffset);
        const top = blockStack[blockStack.length - 1];
        if (!top) {
          parseDiagnostics.push({
            code: Pds3ErrorCode.UNEXPECTED_END_BLOCK.id,
            rule: Pds3ErrorCode.UNEXPECTED_END_BLOCK.rule,
            severity: Pds3ErrorCode.UNEXPECTED_END_BLOCK.severity,
            message: Pds3ErrorCode.UNEXPECTED_END_BLOCK.message(endName ? `${upper} = ${endName}` : upper),
            span: closeSpan,
          });
          continue;
        }

        const kindMismatch = top.kind !== actualKind;
        const nameMismatch = endName !== undefined && endName.toUpperCase() !== top.name.toUpperCase();
        if (kindMismatch || nameMismatch) {
          parseDiagnostics.push({
            code: Pds3ErrorCode.MISMATCHED_BLOCK_END.id,
            rule: Pds3ErrorCode.MISMATCHED_BLOCK_END.rule,
            severity: Pds3ErrorCode.MISMATCHED_BLOCK_END.severity,
            message: Pds3ErrorCode.MISMATCHED_BLOCK_END.message(
              top.kind,
              top.name,
              endName ? `${upper} = ${endName}` : upper,
            ),
            span: closeSpan,
          });
        }

        blockStack.pop();
        top.closed = true;
        top.endName = endName;
        top.endSpan = closeSpan;
        top.span = makeSpan(lineStarts, top.span.startOffset, closeEndOffset);
        continue;
      }

      // Standard attribute assignment: KEY = VALUE [<UNIT>]
      const keyTok = advance();
      if (peek().kind !== "eq") {
        parseDiagnostics.push({
          code: Pds3ErrorCode.SYNTAX_ERROR.id,
          rule: Pds3ErrorCode.SYNTAX_ERROR.rule,
          severity: Pds3ErrorCode.SYNTAX_ERROR.severity,
          message: Pds3ErrorCode.SYNTAX_ERROR.message(`expected '=' after keyword '${keyTok.text}'`),
          span: keyTok.span,
        });
        continue;
      }
      const eqTok = advance();
      const val = parseValue();
      if (!val) {
        parseDiagnostics.push({
          code: Pds3ErrorCode.SYNTAX_ERROR.id,
          rule: Pds3ErrorCode.SYNTAX_ERROR.rule,
          severity: Pds3ErrorCode.SYNTAX_ERROR.severity,
          message: Pds3ErrorCode.SYNTAX_ERROR.message(`expected value after '${keyTok.text} ='`),
          span: eqTok.span,
        });
        continue;
      }
      const keyUpper = keyTok.text.toUpperCase();
      const unit = "unit" in val ? val.unit : undefined;
      pushAttribute({
        kind: "attribute",
        key: keyUpper,
        isPointer: false,
        value: val,
        unit,
        path: currentScopePath(keyUpper),
        span: makeSpan(lineStarts, keyTok.span.startOffset, val.span.endOffset),
        keySpan: keyTok.span,
      });
      continue;
    }

    // Unexpected non-identifier token at statement level
    const badTok = advance();
    parseDiagnostics.push({
      code: Pds3ErrorCode.SYNTAX_ERROR.id,
      rule: Pds3ErrorCode.SYNTAX_ERROR.rule,
      severity: Pds3ErrorCode.SYNTAX_ERROR.severity,
      message: Pds3ErrorCode.SYNTAX_ERROR.message(`unexpected token '${badTok.text}' at statement start`),
      span: badTok.span,
    });
  }

  // Report any unclosed OBJECT or GROUP blocks still on the stack
  for (let i = blockStack.length - 1; i >= 0; i--) {
    const unclosed = blockStack[i];
    if (!unclosed) continue;
    parseDiagnostics.push({
      code: Pds3ErrorCode.UNCLOSED_BLOCK.id,
      rule: Pds3ErrorCode.UNCLOSED_BLOCK.rule,
      severity: Pds3ErrorCode.UNCLOSED_BLOCK.severity,
      message: Pds3ErrorCode.UNCLOSED_BLOCK.message(unclosed.kind, unclosed.name),
      span: unclosed.span,
    });
  }

  return {
    uri,
    pdsVersionId,
    hasEnd,
    endSpan,
    attributes,
    blocks,
    statements,
    allAttributes,
    allBlocks,
    comments,
    parseDiagnostics,
  };
}

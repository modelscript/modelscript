// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  parseVerilog,
  type SourceSpan,
  type VerilogDesign,
  type VerilogDiagnostic,
  type VerilogModule,
  type VerilogModuleItem,
} from "@modelscript/verilog";
import { Hasher64, hashString64 } from "./hash.js";

export interface VerilogModuleSlice {
  name: string;
  sliceText: string;
  moduleHash64: string;
  startOffset: number;
  endOffset: number;
  startLine: number;
}

export interface CachedItemSlice {
  sliceHash64: string;
  item: VerilogModuleItem;
  itemIndex: number;
}

export interface CachedVerilogModuleSlice {
  moduleHash64: string;
  module: VerilogModule;
  itemHashes: Map<string, string>;
  preambleHash64?: string | undefined;
  preambleTypedefs?: string | undefined;
  preambleParams?: string | undefined;
  typedefCount?: number | undefined;
  itemSlices?: CachedItemSlice[] | undefined;
}

export interface IncrementalParseResult {
  design: VerilogDesign;
  moduleHashes: Map<string, string>;
  astCache: Map<string, VerilogModule>;
  cacheHits: number;
  reparsedModules: number;
  itemCacheHits?: number | undefined;
  reparsedItems?: number | undefined;
}

export interface VerilogWasmCstHandle {
  parseIncremental?:
    | ((source: string, prevTree?: unknown, editStart?: number, editOldEnd?: number, editNewEnd?: number) => unknown)
    | undefined;
  parse?: ((source: string) => unknown) | undefined;
  dispose?: (() => void) | undefined;
}

interface RawItemSlice {
  text: string;
  sliceHash64: string;
  startOffsetInMod: number;
  startLineInMod: number;
}

interface ModuleBodyScan {
  preambleHash64: string;
  preambleTypedefs: string;
  preambleParams: string;
  typedefCount: number;
  itemSlices: RawItemSlice[];
}

const utf8Encoder = new TextEncoder();

const PREAMBLE_KEYWORDS = new Set<string>([
  "input",
  "output",
  "inout",
  "wire",
  "reg",
  "logic",
  "tri",
  "integer",
  "int",
  "bit",
  "genvar",
  "parameter",
  "localparam",
]);

function isIdentStart(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_";
}

function isIdentChar(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch === "_" || ch === "$";
}

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") count++;
  }
  return count;
}

/**
 * Skips whitespace, `//` line comments, and `/* ... *\/` block comments starting at `pos`,
 * returning the updated cursor index and line count.
 */
function skipTrivia(source: string, pos: number, line: number): { pos: number; line: number } {
  const n = source.length;
  let i = pos;
  let curLine = line;
  while (i < n) {
    const ch = source[i]!;
    if (isWhitespace(ch)) {
      if (ch === "\n") curLine++;
      i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < n) {
        if (source[i] === "*" && source[i + 1] === "/") {
          i += 2;
          break;
        }
        if (source[i] === "\n") curLine++;
        i++;
      }
      continue;
    }
    break;
  }
  return { pos: i, line: curLine };
}

/**
 * Skips a single non-trivia token (string, escaped ident, directive, identifier, number, or char)
 * and returns the updated cursor position and line number.
 */
function advanceRawToken(
  source: string,
  pos: number,
  line: number,
): { word: string; start: number; end: number; line: number } {
  const n = source.length;
  if (pos >= n) return { word: "", start: n, end: n, line };
  const ch = source[pos]!;
  let i = pos;
  let curLine = line;

  if (ch === '"') {
    i++;
    while (i < n && source[i] !== '"') {
      if (source[i] === "\\" && i + 1 < n) {
        if (source[i + 1] === "\n") curLine++;
        i += 2;
      } else {
        if (source[i] === "\n") curLine++;
        i++;
      }
    }
    if (i < n && source[i] === '"') i++;
    return { word: source.slice(pos, i), start: pos, end: i, line: curLine };
  }

  if (ch === "\\") {
    i++;
    while (i < n && !isWhitespace(source[i]!)) i++;
    return { word: source.slice(pos, i), start: pos, end: i, line: curLine };
  }

  if (ch === "`") {
    i++;
    while (i < n && isIdentChar(source[i]!)) i++;
    return { word: source.slice(pos, i), start: pos, end: i, line: curLine };
  }

  if (isIdentStart(ch) || ch === "$") {
    i++;
    while (i < n && isIdentChar(source[i]!)) i++;
    return { word: source.slice(pos, i), start: pos, end: i, line: curLine };
  }

  if (ch >= "0" && ch <= "9") {
    while (i < n && (isIdentChar(source[i]!) || source[i] === "'" || source[i] === "?")) i++;
    return { word: source.slice(pos, i), start: pos, end: i, line: curLine };
  }

  return { word: ch, start: pos, end: pos + 1, line: curLine };
}

function scanBalancedParens(source: string, openPos: number, line: number): { pos: number; line: number } {
  const n = source.length;
  let i = openPos + 1;
  let curLine = line;
  let depth = 1;
  while (i < n && depth > 0) {
    const t = skipTrivia(source, i, curLine);
    i = t.pos;
    curLine = t.line;
    if (i >= n) break;
    const tok = advanceRawToken(source, i, curLine);
    i = tok.end;
    curLine = tok.line;
    if (tok.word === "(") depth++;
    else if (tok.word === ")") depth--;
  }
  return { pos: i, line: curLine };
}

function scanToBalancedSemicolon(
  source: string,
  pos: number,
  line: number,
): { pos: number; line: number; lastIdentBeforeSemi: string } {
  const n = source.length;
  let i = pos;
  let curLine = line;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let lastIdentBeforeSemi = "";

  while (i < n) {
    const t = skipTrivia(source, i, curLine);
    i = t.pos;
    curLine = t.line;
    if (i >= n) break;
    const tok = advanceRawToken(source, i, curLine);
    i = tok.end;
    curLine = tok.line;
    if (tok.word === "(") parenDepth++;
    else if (tok.word === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (tok.word === "[") bracketDepth++;
    else if (tok.word === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (tok.word === "{") braceDepth++;
    else if (tok.word === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (tok.word === ";" && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      return { pos: i, line: curLine, lastIdentBeforeSemi };
    } else if (tok.word.length > 0 && isIdentStart(tok.word[0]!)) {
      lastIdentBeforeSemi = tok.word;
    }
  }
  return { pos: n, line: curLine, lastIdentBeforeSemi };
}

function scanToMatchingKeyword(
  source: string,
  pos: number,
  line: number,
  openKeywords: ReadonlySet<string>,
  closeKeyword: string,
): { pos: number; line: number } {
  const n = source.length;
  let i = pos;
  let curLine = line;
  let depth = 1;
  while (i < n && depth > 0) {
    const t = skipTrivia(source, i, curLine);
    i = t.pos;
    curLine = t.line;
    if (i >= n) break;
    const tok = advanceRawToken(source, i, curLine);
    i = tok.end;
    curLine = tok.line;
    if (openKeywords.has(tok.word)) depth++;
    else if (tok.word === closeKeyword) depth--;
  }
  return { pos: i, line: curLine };
}

const BEGIN_SET = new Set<string>(["begin"]);
const CASE_SET = new Set<string>(["case", "casex", "casez"]);
const GEN_SET = new Set<string>(["generate"]);

function scanStatementEnd(source: string, pos: number, line: number): { pos: number; line: number } {
  const t0 = skipTrivia(source, pos, line);
  const n = source.length;
  if (t0.pos >= n) return { pos: n, line: t0.line };
  const tok = advanceRawToken(source, t0.pos, t0.line);

  if (tok.word === ";") {
    return { pos: tok.end, line: tok.line };
  }
  if (tok.word === "begin") {
    return scanToMatchingKeyword(source, tok.end, tok.line, BEGIN_SET, "end");
  }
  if (CASE_SET.has(tok.word)) {
    return scanToMatchingKeyword(source, tok.end, tok.line, CASE_SET, "endcase");
  }
  if (tok.word === "if") {
    const afterCond = skipTrivia(source, tok.end, tok.line);
    let cur = afterCond;
    if (source[cur.pos] === "(") {
      cur = scanBalancedParens(source, cur.pos, cur.line);
    }
    const thenEnd = scanStatementEnd(source, cur.pos, cur.line);
    const maybeElse = skipTrivia(source, thenEnd.pos, thenEnd.line);
    if (maybeElse.pos < n) {
      const nextTok = advanceRawToken(source, maybeElse.pos, maybeElse.line);
      if (nextTok.word === "else") {
        return scanStatementEnd(source, nextTok.end, nextTok.line);
      }
    }
    return thenEnd;
  }
  if (tok.word === "for") {
    const afterHdr = skipTrivia(source, tok.end, tok.line);
    let cur = afterHdr;
    if (source[cur.pos] === "(") {
      cur = scanBalancedParens(source, cur.pos, cur.line);
    }
    return scanStatementEnd(source, cur.pos, cur.line);
  }

  return scanToBalancedSemicolon(source, tok.end, tok.line);
}

function scanGenerateBranchEnd(source: string, pos: number, line: number): { pos: number; line: number } {
  const t0 = skipTrivia(source, pos, line);
  if (t0.pos >= source.length) return t0;
  const tok = advanceRawToken(source, t0.pos, t0.line);
  if (tok.word === "begin") {
    return scanToMatchingKeyword(source, tok.end, tok.line, BEGIN_SET, "end");
  }
  if (tok.word === "for" || tok.word === "if" || CASE_SET.has(tok.word)) {
    return scanGenerateConstructEnd(source, t0.pos, t0.line);
  }
  if (tok.word === "always" || tok.word === "always_comb" || tok.word === "always_ff" || tok.word === "always_latch") {
    return scanAlwaysEnd(source, tok);
  }
  if (tok.word === "initial") {
    return scanStatementEnd(source, tok.end, tok.line);
  }
  return scanToBalancedSemicolon(source, tok.end, tok.line);
}

function scanGenerateConstructEnd(source: string, pos: number, line: number): { pos: number; line: number } {
  const t0 = skipTrivia(source, pos, line);
  const tok = advanceRawToken(source, t0.pos, t0.line);
  if (tok.word === "for") {
    const afterFor = skipTrivia(source, tok.end, tok.line);
    const cur = source[afterFor.pos] === "(" ? scanBalancedParens(source, afterFor.pos, afterFor.line) : afterFor;
    return scanGenerateBranchEnd(source, cur.pos, cur.line);
  }
  if (tok.word === "if") {
    const afterIf = skipTrivia(source, tok.end, tok.line);
    const cur = source[afterIf.pos] === "(" ? scanBalancedParens(source, afterIf.pos, afterIf.line) : afterIf;
    const thenEnd = scanGenerateBranchEnd(source, cur.pos, cur.line);
    const maybeElse = skipTrivia(source, thenEnd.pos, thenEnd.line);
    if (maybeElse.pos < source.length) {
      const nextTok = advanceRawToken(source, maybeElse.pos, maybeElse.line);
      if (nextTok.word === "else") {
        return scanGenerateBranchEnd(source, nextTok.end, nextTok.line);
      }
    }
    return thenEnd;
  }
  return scanToMatchingKeyword(source, tok.end, tok.line, CASE_SET, "endcase");
}

function scanAlwaysEnd(
  source: string,
  startTok: { word: string; end: number; line: number },
): { pos: number; line: number } {
  let cur = skipTrivia(source, startTok.end, startTok.line);
  if (source[cur.pos] === "@") {
    cur = skipTrivia(source, cur.pos + 1, cur.line);
    if (source[cur.pos] === "*") {
      cur = { pos: cur.pos + 1, line: cur.line };
    } else if (source[cur.pos] === "(") {
      cur = scanBalancedParens(source, cur.pos, cur.line);
    }
  }
  return scanStatementEnd(source, cur.pos, cur.line);
}

/**
 * Splits a single `module ... endmodule` slice into a preamble hash (header + port/net/param/typedef/function
 * declarations) and ordered behavioral/structural item slices (`assign`, `always*`, `initial`, `generate`,
 * `gate`, `instantiation`).
 */
function scanModuleBodySlices(sliceText: string): ModuleBodyScan | null {
  const n = sliceText.length;
  let cur = skipTrivia(sliceText, 0, 1);
  const modKw = advanceRawToken(sliceText, cur.pos, cur.line);
  if (modKw.word !== "module" && modKw.word !== "macromodule") return null;

  // Scan past module header up to header ';'
  const headerEnd = scanToBalancedSemicolon(sliceText, modKw.end, modKw.line);
  const preambleHash = new Hasher64();
  preambleHash.mixString(sliceText.slice(0, headerEnd.pos));

  let preambleTypedefs = "";
  let preambleParams = "";
  let typedefCount = 0;
  const knownTypedefs = new Set<string>();
  const itemSlices: RawItemSlice[] = [];

  cur = { pos: headerEnd.pos, line: headerEnd.line };
  while (cur.pos < n) {
    const t = skipTrivia(sliceText, cur.pos, cur.line);
    if (t.pos >= n) break;
    const tokStart = t.pos;
    const tokLine = t.line;
    const tok = advanceRawToken(sliceText, tokStart, tokLine);

    if (tok.word === "endmodule") {
      break;
    }
    if (tok.word === ";") {
      cur = { pos: tok.end, line: tok.line };
      continue;
    }

    // Compiler directive inside module body
    if (tok.word.startsWith("`")) {
      let i = tok.end;
      let l = tok.line;
      if (
        tok.word === "`define" ||
        tok.word === "`undef" ||
        tok.word === "`ifdef" ||
        tok.word === "`ifndef" ||
        tok.word === "`elsif" ||
        tok.word === "`else" ||
        tok.word === "`endif" ||
        tok.word === "`timescale" ||
        tok.word === "`include"
      ) {
        while (i < n && sliceText[i] !== "\n") i++;
      }
      cur = { pos: i, line: l };
      continue;
    }

    if (PREAMBLE_KEYWORDS.has(tok.word)) {
      const end = scanToBalancedSemicolon(sliceText, tok.end, tok.line);
      const text = sliceText.slice(tokStart, end.pos);
      preambleHash.mixString(text);
      if (tok.word === "parameter" || tok.word === "localparam") {
        preambleParams += text + "\n";
      }
      cur = { pos: end.pos, line: end.line };
      continue;
    }

    if (tok.word === "typedef") {
      const end = scanToBalancedSemicolon(sliceText, tok.end, tok.line);
      const text = sliceText.slice(tokStart, end.pos);
      preambleHash.mixString(text);
      preambleTypedefs += text + "\n";
      typedefCount++;
      if (end.lastIdentBeforeSemi) {
        knownTypedefs.add(end.lastIdentBeforeSemi);
      }
      cur = { pos: end.pos, line: end.line };
      continue;
    }

    if (tok.word === "function") {
      const end = scanToMatchingKeyword(sliceText, tok.end, tok.line, new Set(["function"]), "endfunction");
      let finalPos = end.pos;
      let finalLine = end.line;
      const afterFn = skipTrivia(sliceText, finalPos, finalLine);
      if (sliceText[afterFn.pos] === ":") {
        const afterColon = skipTrivia(sliceText, afterFn.pos + 1, afterFn.line);
        const labelTok = advanceRawToken(sliceText, afterColon.pos, afterColon.line);
        finalPos = labelTok.end;
        finalLine = labelTok.line;
      }
      preambleHash.mixString(sliceText.slice(tokStart, finalPos));
      cur = { pos: finalPos, line: finalLine };
      continue;
    }

    // Typedef-typed net declaration vs module instantiation
    if (knownTypedefs.has(tok.word)) {
      const afterType = skipTrivia(sliceText, tok.end, tok.line);
      const nextTok = advanceRawToken(sliceText, afterType.pos, afterType.line);
      let isInst = nextTok.word === "#";
      if (!isInst && nextTok.word.length > 0 && isIdentStart(nextTok.word[0]!)) {
        const afterName = skipTrivia(sliceText, nextTok.end, nextTok.line);
        if (sliceText[afterName.pos] === "(") isInst = true;
      }
      if (!isInst) {
        const end = scanToBalancedSemicolon(sliceText, tok.end, tok.line);
        preambleHash.mixString(sliceText.slice(tokStart, end.pos));
        cur = { pos: end.pos, line: end.line };
        continue;
      }
    }

    // Behavioral / structural item slice
    let itemEnd: { pos: number; line: number };
    if (
      tok.word === "always" ||
      tok.word === "always_comb" ||
      tok.word === "always_ff" ||
      tok.word === "always_latch"
    ) {
      itemEnd = scanAlwaysEnd(sliceText, tok);
    } else if (tok.word === "initial") {
      itemEnd = scanStatementEnd(sliceText, tok.end, tok.line);
    } else if (tok.word === "generate") {
      itemEnd = scanToMatchingKeyword(sliceText, tok.end, tok.line, GEN_SET, "endgenerate");
    } else if (tok.word === "for" || tok.word === "if" || CASE_SET.has(tok.word)) {
      itemEnd = scanGenerateConstructEnd(sliceText, tokStart, tokLine);
    } else {
      itemEnd = scanToBalancedSemicolon(sliceText, tok.end, tok.line);
    }

    const itemText = sliceText.slice(tokStart, itemEnd.pos);
    itemSlices.push({
      text: itemText,
      sliceHash64: hashString64(itemText),
      startOffsetInMod: tokStart,
      startLineInMod: tokLine,
    });
    cur = { pos: itemEnd.pos, line: itemEnd.line };
  }

  return {
    preambleHash64: preambleHash.digestHex(),
    preambleTypedefs,
    preambleParams,
    typedefCount,
    itemSlices,
  };
}

function shiftSpan(span: SourceSpan, lineDelta: number, offsetDelta: number): void {
  span.line += lineDelta;
  span.startOffset += offsetDelta;
  span.endOffset += offsetDelta;
}

function shiftSpansInValue(val: unknown, lineDelta: number, offsetDelta: number): void {
  if (!val || typeof val !== "object") return;
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      shiftSpansInValue(val[i], lineDelta, offsetDelta);
    }
    return;
  }
  const obj = val as Record<string, unknown>;
  for (const [k, v] of Object.entries(obj)) {
    if (k === "span" && v && typeof v === "object") {
      shiftSpan(v as SourceSpan, lineDelta, offsetDelta);
    } else if (v && typeof v === "object") {
      shiftSpansInValue(v, lineDelta, offsetDelta);
    }
  }
}

function computeUtf8EditRange(
  prevSource: string,
  nextSource: string,
): { editStart: number; editOldEnd: number; editNewEnd: number } {
  const prevLen = prevSource.length;
  const nextLen = nextSource.length;
  const minLen = Math.min(prevLen, nextLen);
  let prefix = 0;
  while (prefix < minLen && prevSource.charCodeAt(prefix) === nextSource.charCodeAt(prefix)) {
    prefix++;
  }
  if (prefix > 0) {
    const code = prevSource.charCodeAt(prefix - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      prefix--;
    }
  }
  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix &&
    prevSource.charCodeAt(prevLen - 1 - suffix) === nextSource.charCodeAt(nextLen - 1 - suffix)
  ) {
    suffix++;
  }
  if (suffix > 0) {
    const prevCode = prevSource.charCodeAt(prevLen - suffix);
    if (prevCode >= 0xdc00 && prevCode <= 0xdfff) {
      suffix--;
    }
  }
  const editStart = utf8Encoder.encode(nextSource.slice(0, prefix)).byteLength;
  const editOldEnd = utf8Encoder.encode(prevSource.slice(0, prevLen - suffix)).byteLength;
  const editNewEnd = utf8Encoder.encode(nextSource.slice(0, nextLen - suffix)).byteLength;
  return { editStart, editOldEnd, editNewEnd };
}

/**
 * Synchronous comment-, string-, and directive-aware Verilog module boundary scanner.
 * Extracts `(name, sliceText, moduleHash64)` for every `module ... endmodule` block.
 */
export function splitVerilogModules(source: string): VerilogModuleSlice[] {
  const slices: VerilogModuleSlice[] = [];
  const n = source.length;
  let i = 0;
  let line = 1;

  let inModule = false;
  let modStart = 0;
  let modStartLine = 1;
  let modName = "";

  while (i < n) {
    const ch = source[i]!;

    // Whitespace
    if (isWhitespace(ch)) {
      if (ch === "\n") line++;
      i++;
      continue;
    }

    // Line comment
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i++;
      continue;
    }

    // Block comment
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < n) {
        if (source[i] === "*" && source[i + 1] === "/") {
          i += 2;
          break;
        }
        if (source[i] === "\n") line++;
        i++;
      }
      continue;
    }

    // String literal
    if (ch === '"') {
      i++;
      while (i < n && source[i] !== '"') {
        if (source[i] === "\\" && i + 1 < n) {
          if (source[i + 1] === "\n") line++;
          i += 2;
        } else {
          if (source[i] === "\n") line++;
          i++;
        }
      }
      if (i < n && source[i] === '"') i++;
      continue;
    }

    // Escaped identifier (\ident<ws>)
    if (ch === "\\") {
      i++;
      while (i < n && !isWhitespace(source[i]!)) i++;
      continue;
    }

    // Compiler directive / macro invocation (`timescale, `define, `ifdef, `MACRO)
    if (ch === "`") {
      const dirStart = i + 1;
      i++;
      while (i < n && isIdentChar(source[i]!)) i++;
      const dirName = source.slice(dirStart, i);
      if (
        !inModule &&
        (dirName === "define" ||
          dirName === "timescale" ||
          dirName === "include" ||
          dirName === "undef" ||
          dirName === "default_nettype")
      ) {
        while (i < n) {
          if (source[i] === "\\" && source[i + 1] === "\n") {
            line++;
            i += 2;
            continue;
          }
          if (source[i] === "\\" && source[i + 1] === "\r" && source[i + 2] === "\n") {
            line++;
            i += 3;
            continue;
          }
          if (source[i] === "\n") break;
          i++;
        }
      }
      continue;
    }

    // Identifier / keyword
    if (isIdentStart(ch)) {
      const tokStart = i;
      const tokLine = line;
      i++;
      while (i < n && isIdentChar(source[i]!)) i++;
      const word = source.slice(tokStart, i);

      if (!inModule && (word === "module" || word === "macromodule")) {
        const afterMod = skipTrivia(source, i, line);
        let namePos = afterMod.pos;
        const curLine = afterMod.line;
        let parsedName = "";
        if (namePos < n && source[namePos] === "\\") {
          namePos++;
          const escStart = namePos;
          while (namePos < n && !isWhitespace(source[namePos]!)) namePos++;
          parsedName = source.slice(escStart, namePos);
        } else if (namePos < n && isIdentStart(source[namePos]!)) {
          const idStart = namePos;
          namePos++;
          while (namePos < n && isIdentChar(source[namePos]!)) namePos++;
          parsedName = source.slice(idStart, namePos);
        }
        if (parsedName) {
          inModule = true;
          modStart = tokStart;
          modStartLine = tokLine;
          modName = parsedName;
          i = namePos;
          line = curLine;
        }
        continue;
      }

      if (inModule && word === "endmodule") {
        const sliceText = source.slice(modStart, i);
        slices.push({
          name: modName,
          sliceText,
          moduleHash64: hashString64(sliceText),
          startOffset: modStart,
          endOffset: i,
          startLine: modStartLine,
        });
        inModule = false;
        modName = "";
        continue;
      }

      continue;
    }

    // Sized numeric literals (avoid mistaking 'b/'h etc.) or punctuation
    i++;
  }

  if (inModule) {
    const sliceText = source.slice(modStart, n);
    slices.push({
      name: modName,
      sliceText,
      moduleHash64: hashString64(sliceText),
      startOffset: modStart,
      endOffset: n,
      startLine: modStartLine,
    });
  }

  return slices;
}

function hashModuleItems(mod: VerilogModule): Map<string, string> {
  const itemHashes = new Map<string, string>();
  for (let idx = 0; idx < mod.items.length; idx++) {
    const item = mod.items[idx]!;
    const key =
      item.kind === "instantiation"
        ? `${idx}:instantiation:${item.moduleType}:${item.instanceName}`
        : `${idx}:${item.kind}`;
    const h = new Hasher64();
    h.mixString(JSON.stringify(item, (prop, value) => (prop === "span" ? undefined : value)));
    itemHashes.set(key, h.digestHex());
  }
  return itemHashes;
}

function buildCachedItemSlices(mod: VerilogModule, scan: ModuleBodyScan | null): CachedItemSlice[] | undefined {
  if (!scan) return undefined;
  const behavioralIndices: number[] = [];
  for (let i = 0; i < mod.items.length; i++) {
    const kind = mod.items[i]!.kind;
    if (kind !== "typedef" && kind !== "function") {
      behavioralIndices.push(i);
    }
  }
  if (behavioralIndices.length !== scan.itemSlices.length) {
    return undefined;
  }
  return scan.itemSlices.map((raw, k) => {
    const itemIndex = behavioralIndices[k]!;
    return {
      sliceHash64: raw.sliceHash64,
      item: mod.items[itemIndex]!,
      itemIndex,
    };
  });
}

/**
 * Incremental Verilog CST/AST slicer that caches parsed `VerilogModule` objects by
 * 64-bit module content hash (`moduleHash64`) and intra-module item hashes so untouched
 * modules and untouched behavioral/structural items inside an edited module are reused
 * without re-parsing.
 */
export class VerilogIncrementalSlicer {
  private readonly moduleCache = new Map<string, CachedVerilogModuleSlice>();
  private wasmHandle: VerilogWasmCstHandle | null = null;
  private wasmCstTrees = new Map<string, unknown>();
  private prevSources = new Map<string, string>();

  /** Returns the per-module slice cache (`moduleName -> { moduleHash64, module, itemHashes }`). */
  public getCachedSlices(): ReadonlyMap<string, CachedVerilogModuleSlice> {
    return this.moduleCache;
  }

  /** Returns whether an optional `@modelscript/verilog/wasm-parser` CST handle is attached. */
  public hasWasmCstHandle(): boolean {
    return this.wasmHandle !== null;
  }

  /**
   * Attempts to initialize an optional `@modelscript/verilog/wasm-parser` incremental CST handle.
   * Safe no-op returning `false` when the WASM parser subpath is unavailable in the environment.
   */
  public async initWasmParser(): Promise<boolean> {
    if (this.wasmHandle) return true;
    try {
      const moduleSpecifier = "@modelscript/verilog/wasm-parser";
      const mod = (await import(/* @vite-ignore */ moduleSpecifier)) as Record<string, unknown>;
      if (typeof mod["createWasmParser"] === "function") {
        const created = await (mod["createWasmParser"] as () => Promise<unknown>)();
        if (created && typeof created === "object") {
          const obj = created as Record<string, unknown>;
          const parserCandidate = (obj["parser"] ?? created) as VerilogWasmCstHandle;
          this.wasmHandle = parserCandidate;
          return true;
        }
      }
    } catch {
      // Optional WASM CST handle unavailable; synchronous JS slicer + recursive-descent parser remains active.
    }
    return false;
  }

  /** Attaches an externally created `@modelscript/verilog/wasm-parser` handle. */
  public setWasmCstHandle(handle: VerilogWasmCstHandle | null): void {
    this.wasmHandle = handle;
  }

  /** Exposes `splitVerilogModules` on the slicer instance. */
  public splitModules(source: string): VerilogModuleSlice[] {
    return splitVerilogModules(source);
  }

  private tryIncrementalItemReparse(
    slice: VerilogModuleSlice,
    cached: CachedVerilogModuleSlice,
    syntaxErrors: VerilogDiagnostic[],
  ): {
    module: VerilogModule;
    cachedEntry: CachedVerilogModuleSlice;
    hits: number;
    reparsed: number;
  } | null {
    if (!cached.preambleHash64 || !cached.itemSlices) return null;
    const scan = scanModuleBodySlices(slice.sliceText);
    if (!scan) return null;
    if (scan.preambleHash64 !== cached.preambleHash64) return null;
    if (scan.itemSlices.length !== cached.itemSlices.length) return null;

    const newItems = [...cached.module.items];
    const newCachedItemSlices: CachedItemSlice[] = [];
    const stubPrefix = `module __msx_item_slice__;\n${scan.preambleTypedefs}${scan.preambleParams}`;
    const stubPrefixLen = stubPrefix.length;
    const stubPrefixLines = countNewlines(stubPrefix);

    let hits = 0;
    let reparsed = 0;
    const itemErrors: VerilogDiagnostic[] = [];

    for (let k = 0; k < scan.itemSlices.length; k++) {
      const prevItemSlice = cached.itemSlices[k]!;
      const nextRawSlice = scan.itemSlices[k]!;

      if (prevItemSlice.sliceHash64 === nextRawSlice.sliceHash64) {
        newCachedItemSlices.push(prevItemSlice);
        hits++;
        continue;
      }

      const stubSource = `${stubPrefix}${nextRawSlice.text}\nendmodule`;
      const parsedStub = parseVerilog(stubSource);
      const stubMod = parsedStub.modules[0];
      if (!stubMod || parsedStub.syntaxErrors.length > 0) {
        // Fall back to full module reparse on syntax error so line/column errors are exact
        return null;
      }
      const parsedBehavioral = stubMod.items.slice(scan.typedefCount);
      if (parsedBehavioral.length !== 1) {
        return null;
      }

      const reparsedItem = parsedBehavioral[0]!;
      const lineDelta = slice.startLine + nextRawSlice.startLineInMod - 1 - (stubPrefixLines + 1);
      const offsetDelta = slice.startOffset + nextRawSlice.startOffsetInMod - stubPrefixLen;
      shiftSpansInValue(reparsedItem, lineDelta, offsetDelta);

      newItems[prevItemSlice.itemIndex] = reparsedItem;
      newCachedItemSlices.push({
        sliceHash64: nextRawSlice.sliceHash64,
        item: reparsedItem,
        itemIndex: prevItemSlice.itemIndex,
      });
      reparsed++;
    }

    syntaxErrors.push(...itemErrors);

    const updatedModule: VerilogModule = {
      ...cached.module,
      items: newItems,
      span: {
        ...cached.module.span,
        line: slice.startLine,
        startOffset: slice.startOffset,
        endOffset: slice.endOffset,
      },
    };
    const cachedEntry: CachedVerilogModuleSlice = {
      moduleHash64: slice.moduleHash64,
      module: updatedModule,
      itemHashes: hashModuleItems(updatedModule),
      preambleHash64: scan.preambleHash64,
      preambleTypedefs: scan.preambleTypedefs,
      preambleParams: scan.preambleParams,
      typedefCount: scan.typedefCount,
      itemSlices: newCachedItemSlices,
    };
    return { module: updatedModule, cachedEntry, hits, reparsed };
  }

  /**
   * Parses one or more Verilog source buffers incrementally. Only modules whose
   * `moduleHash64` is absent or changed from the cache are re-parsed; within a
   * modified module whose preamble is unchanged, only changed behavioral/structural
   * items are re-parsed and spliced into the shallow-cloned `VerilogModule`.
   */
  public parseDesignIncremental(sources: readonly string[]): IncrementalParseResult {
    const modules: VerilogModule[] = [];
    const syntaxErrors: VerilogDiagnostic[] = [];
    const moduleHashes = new Map<string, string>();
    const astCache = new Map<string, VerilogModule>();
    let cacheHits = 0;
    let reparsedModules = 0;
    let itemCacheHits = 0;
    let reparsedItems = 0;

    for (let srcIdx = 0; srcIdx < sources.length; srcIdx++) {
      const source = sources[srcIdx]!;
      if (!source.trim()) continue;

      if (this.wasmHandle) {
        const treeKey = `src:${srcIdx}`;
        const prevTree = this.wasmCstTrees.get(treeKey);
        const prevSource = this.prevSources.get(treeKey);
        try {
          if (typeof this.wasmHandle.parseIncremental === "function") {
            let nextTree: unknown;
            if (prevTree !== undefined && prevSource !== undefined) {
              const { editStart, editOldEnd, editNewEnd } = computeUtf8EditRange(prevSource, source);
              try {
                nextTree = this.wasmHandle.parseIncremental(source, prevTree, editStart, editOldEnd, editNewEnd);
              } catch {
                nextTree = this.wasmHandle.parseIncremental(source, prevTree);
              }
            } else {
              nextTree = this.wasmHandle.parseIncremental(source, prevTree);
            }
            this.wasmCstTrees.set(treeKey, nextTree);
          } else if (typeof this.wasmHandle.parse === "function") {
            this.wasmCstTrees.set(treeKey, this.wasmHandle.parse(source));
          }
        } catch {
          // Ignore optional CST handle failures; AST slicing proceeds deterministically.
        }
        this.prevSources.set(treeKey, source);
      }

      const slices = splitVerilogModules(source);
      if (slices.length === 0) {
        const fallback = parseVerilog(source);
        syntaxErrors.push(...fallback.syntaxErrors);
        const fallbackHash = hashString64(source);
        for (const mod of fallback.modules) {
          modules.push(mod);
          moduleHashes.set(mod.name, fallbackHash);
          astCache.set(mod.name, mod);
          this.moduleCache.set(mod.name, {
            moduleHash64: fallbackHash,
            module: mod,
            itemHashes: hashModuleItems(mod),
          });
          reparsedModules += 1;
        }
        continue;
      }

      for (const slice of slices) {
        const cached = this.moduleCache.get(slice.name);
        if (cached && cached.moduleHash64 === slice.moduleHash64) {
          modules.push(cached.module);
          moduleHashes.set(slice.name, slice.moduleHash64);
          astCache.set(slice.name, cached.module);
          cacheHits += 1;
          continue;
        }

        if (cached) {
          const itemSpliced = this.tryIncrementalItemReparse(slice, cached, syntaxErrors);
          if (itemSpliced) {
            this.moduleCache.set(slice.name, itemSpliced.cachedEntry);
            modules.push(itemSpliced.module);
            moduleHashes.set(slice.name, slice.moduleHash64);
            astCache.set(slice.name, itemSpliced.module);
            itemCacheHits += itemSpliced.hits;
            reparsedItems += itemSpliced.reparsed;
            continue;
          }
        }

        const parsed = parseVerilog(slice.sliceText);
        for (const err of parsed.syntaxErrors) {
          syntaxErrors.push({
            ...err,
            line: err.line + slice.startLine - 1,
            startOffset: err.startOffset !== undefined ? err.startOffset + slice.startOffset : undefined,
            endOffset: err.endOffset !== undefined ? err.endOffset + slice.startOffset : undefined,
          });
        }

        if (parsed.modules.length > 0) {
          const bodyScan = parsed.modules.length === 1 ? scanModuleBodySlices(slice.sliceText) : null;
          for (const mod of parsed.modules) {
            if (slice.startOffset > 0 || slice.startLine > 1) {
              shiftSpansInValue(mod, slice.startLine - 1, slice.startOffset);
            }
            const itemHashes = hashModuleItems(mod);
            const itemSlices = buildCachedItemSlices(mod, bodyScan);
            this.moduleCache.set(mod.name, {
              moduleHash64: slice.moduleHash64,
              module: mod,
              itemHashes,
              preambleHash64: bodyScan?.preambleHash64,
              preambleTypedefs: bodyScan?.preambleTypedefs,
              preambleParams: bodyScan?.preambleParams,
              typedefCount: bodyScan?.typedefCount,
              itemSlices,
            });
            modules.push(mod);
            moduleHashes.set(mod.name, slice.moduleHash64);
            astCache.set(mod.name, mod);
            reparsedModules += 1;
          }
        }
      }
    }

    return {
      design: {
        modules,
        syntaxErrors,
        sourceText: sources.join("\n"),
      },
      moduleHashes,
      astCache,
      cacheHits,
      reparsedModules,
      itemCacheHits,
      reparsedItems,
    };
  }

  /** Clears all cached module slices and CST handles. */
  public clear(): void {
    this.moduleCache.clear();
    this.wasmCstTrees.clear();
    this.prevSources.clear();
  }

  /** Disposes optional WASM CST resources and clears cached slices. */
  public dispose(): void {
    this.clear();
    if (this.wasmHandle && typeof this.wasmHandle.dispose === "function") {
      try {
        this.wasmHandle.dispose();
      } catch {
        // Ignore cleanup errors
      }
    }
    this.wasmHandle = null;
  }
}

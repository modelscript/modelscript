// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared LRU parse cache, CST coordinate/range mapping, and bus target resolution helpers for PSS/E LSP.
 */

import {
  extractFieldsFromCstTokens,
  getCstFieldIndexAtColumn,
  parsePsseCstDocument,
  type PsseCstDocument,
  type PsseCstLine,
} from "../parser/cst-tokens.js";
import { parseRaw } from "../parser/raw-parser.js";
import type { PsseCase, SourceSpan } from "../types.js";
import { DEFAULT_RANGE, type LspPosition, type LspRange } from "./types.js";

interface PsseLspParseCacheEntry {
  content: string;
  cstDoc: PsseCstDocument;
  psseCase?: PsseCase | undefined;
}

const MAX_PSSE_LSP_PARSE_CACHE = 8;
const psseLspParseCache = new Map<string, PsseLspParseCacheEntry>();

export function getCachedCstDoc(
  content: string,
  uri: string = "model.raw",
  precomputedTree?: unknown,
): PsseCstDocument {
  const existing = psseLspParseCache.get(uri);
  if (existing && existing.content === content && !precomputedTree) {
    psseLspParseCache.delete(uri);
    psseLspParseCache.set(uri, existing);
    return existing.cstDoc;
  }
  const cstDoc = parsePsseCstDocument(content, precomputedTree as { rootNode?: unknown } | null | undefined);
  if (psseLspParseCache.has(uri)) psseLspParseCache.delete(uri);
  psseLspParseCache.set(uri, { content, cstDoc });
  if (psseLspParseCache.size > MAX_PSSE_LSP_PARSE_CACHE) {
    const oldestKey = psseLspParseCache.keys().next().value;
    if (oldestKey !== undefined) psseLspParseCache.delete(oldestKey);
  }
  return cstDoc;
}

export function getCachedRawParse(
  content: string,
  uri: string = "model.raw",
  precomputedTree?: unknown,
): { cstDoc: PsseCstDocument; psseCase: PsseCase } {
  const existing = psseLspParseCache.get(uri);
  if (existing && existing.content === content && !precomputedTree && existing.psseCase) {
    psseLspParseCache.delete(uri);
    psseLspParseCache.set(uri, existing);
    return { cstDoc: existing.cstDoc, psseCase: existing.psseCase };
  }
  const cstDoc = getCachedCstDoc(content, uri, precomputedTree);
  const psseCase = parseRaw(content, cstDoc);
  const entry = psseLspParseCache.get(uri);
  if (entry && entry.content === content) {
    entry.psseCase = psseCase;
  }
  return { cstDoc, psseCase };
}

export function offsetToLspPosition(cstDoc: PsseCstDocument, content: string, offset: number): LspPosition {
  const clamped = Math.max(0, Math.min(offset, content.length));
  const lines = cstDoc.lines;
  let lo = 0;
  let hi = lines.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const l = lines[mid]!;
    if (clamped < l.startOffset) hi = mid - 1;
    else if (clamped > l.endOffset) lo = mid + 1;
    else return { line: l.row, character: clamped - l.startOffset };
  }
  const last = lines[Math.max(0, lines.length - 1)];
  if (!last) return { line: 0, character: 0 };
  if (clamped >= last.endOffset) return { line: last.row, character: last.line.length };
  return { line: 0, character: 0 };
}

export function toLatin1Bytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    bytes[i] = text.charCodeAt(i) & 0xff;
  }
  return bytes;
}

export function cstLineLength(cstDoc: PsseCstDocument, row0: number): number {
  return cstDoc.byRow.get(row0)?.line.length ?? 1;
}

export function fullCstDocRange(cstDoc: PsseCstDocument): LspRange {
  const last = cstDoc.lines[cstDoc.lines.length - 1];
  if (!last) return DEFAULT_RANGE;
  return {
    start: { line: 0, character: 0 },
    end: { line: last.row, character: last.line.length },
  };
}

export function spanToRange(span: SourceSpan | undefined, cstDoc: PsseCstDocument, extraLines = 0): LspRange {
  if (!span) return DEFAULT_RANGE;
  const startLine = Math.max(0, span.line - 1);
  const maxRow = cstDoc.lines[cstDoc.lines.length - 1]?.row ?? 0;
  const endLine = Math.min(maxRow, startLine + extraLines);
  const startCol = Math.max(0, span.column - 1);
  const endCol =
    extraLines === 0 && span.endOffset > span.startOffset
      ? startCol + (span.endOffset - span.startOffset)
      : Math.max(startCol + 1, cstLineLength(cstDoc, endLine));
  return {
    start: { line: startLine, character: startCol },
    end: { line: endLine, character: endCol },
  };
}

export function firstTokenRange(cstDoc: PsseCstDocument): LspRange {
  for (const entry of cstDoc.lines) {
    const firstTok = entry.tokens.find((t) => (t.text ?? "").trim().length > 0);
    if (firstTok) {
      const line = firstTok.startPosition?.row ?? entry.row;
      const col = firstTok.startPosition?.column ?? 0;
      return {
        start: { line, character: col },
        end: { line, character: col + (firstTok.text?.length ?? 1) },
      };
    }
  }
  return DEFAULT_RANGE;
}

export function findSeqRecordRange(cstDoc: PsseCstDocument, source: string, busNum: number): LspRange {
  for (const entry of cstDoc.lines) {
    if (entry.isCommentOrBlank) continue;
    const fields = extractFieldsFromCstTokens(entry.tokens, source, "delimited");
    if (fields[0] && Number.parseInt(fields[0].value, 10) === busNum) {
      return {
        start: { line: fields[0].line0, character: fields[0].startCol0 },
        end: { line: fields[0].line0, character: Math.max(fields[0].startCol0 + 1, fields[0].endCol0) },
      };
    }
  }
  return firstTokenRange(cstDoc);
}

export function countLinesFast(content: string): number {
  let count = 1;
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) count++;
  }
  return count;
}

export function buildLineStartOffsetsFast(content: string): number[] {
  const starts = [0];
  let pos = 0;
  for (;;) {
    const nl = content.indexOf("\n", pos);
    if (nl === -1) break;
    starts.push(nl + 1);
    pos = nl + 1;
  }
  return starts;
}

export function getLineLengthFromOffsets(content: string, lineStarts: number[], line0: number): number {
  if (line0 < 0 || line0 >= lineStarts.length) return 1;
  const start = lineStarts[line0]!;
  let end = line0 + 1 < lineStarts.length ? lineStarts[line0 + 1]! - 1 : content.length;
  if (end > start && content.charCodeAt(end - 1) === 13) end--;
  return Math.max(1, end - start);
}

export function getColumnIndexAtCursor(cstLine: PsseCstLine | undefined, source: string, character: number): number {
  if (!cstLine) return 0;
  return getCstFieldIndexAtColumn(cstLine.tokens, source, character);
}

export function getSpaceSeparatedTokenIndexAtCursor(
  cstLine: PsseCstLine | undefined,
  source: string,
  character: number,
): number {
  if (!cstLine) return 0;
  const fields = extractFieldsFromCstTokens(cstLine.tokens, source, "whitespace");
  for (let i = 0; i < fields.length; i++) {
    if (character <= fields[i]!.endCol0) return i;
  }
  return Math.max(0, fields.length - 1);
}

/**
 * Helper that resolves which bus number is referenced at `(line, character)` in a `.raw` file via WASM CST.
 */
export function resolveTargetBusAtPosition(
  psseCase: PsseCase,
  cstDoc: PsseCstDocument,
  source: string,
  position: LspPosition,
): number | undefined {
  const targetLine1 = position.line + 1;
  const colIdx = getColumnIndexAtCursor(cstDoc.byRow.get(position.line), source, position.character);

  for (const [busNum, bus] of psseCase.buses) {
    if (bus.span?.line === targetLine1) return busNum;
  }
  for (const load of psseCase.loads) {
    if (load.span?.line === targetLine1) return load.i;
  }
  for (const shunt of psseCase.fixedShunts) {
    if (shunt.span?.line === targetLine1) return shunt.i;
  }
  for (const gen of psseCase.generators) {
    if (gen.span?.line === targetLine1) {
      if (colIdx === 7 && gen.ireg > 0) return gen.ireg;
      return gen.i;
    }
  }
  for (const br of psseCase.branches) {
    if (br.span?.line === targetLine1) {
      return colIdx === 1 ? Math.abs(br.j) : br.i;
    }
  }
  for (const xf of psseCase.transformers) {
    const nLines = xf.k !== 0 ? 5 : 4;
    if (xf.span && targetLine1 >= xf.span.line && targetLine1 < xf.span.line + nLines) {
      if (targetLine1 === xf.span.line) {
        if (colIdx === 1) return xf.j;
        if (colIdx === 2 && xf.k !== 0) return xf.k;
      }
      return xf.i;
    }
  }
  for (const sw of psseCase.switchedShunts) {
    if (sw.span?.line === targetLine1) return sw.i;
  }
  return undefined;
}

export function psseOffsetToPosition(text: string, offset: number): LspPosition {
  const clamped = Math.max(0, Math.min(text.length, offset));
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, character: clamped - lineStart };
}

export function applyOffsetPatches(
  source: string,
  patches: Array<{ startOffset: number; endOffset: number; newText: string }>,
): string {
  const sorted = [...patches].sort((a, b) => b.startOffset - a.startOffset);
  let out = source;
  for (const p of sorted) {
    if (p.endOffset >= p.startOffset && p.startOffset >= 0 && p.endOffset <= out.length) {
      out = out.slice(0, p.startOffset) + p.newText + out.slice(p.endOffset);
    }
  }
  return out;
}

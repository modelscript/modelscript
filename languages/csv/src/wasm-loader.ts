// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  createLinearCstView,
  getLinearCharSpan,
  getLinearNodeText,
  rawToCharOffset,
  readLinearFirstChild,
  visitVisibleChildren,
  type LinearCstView,
} from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../src-gen/bindings.js";

type CsvWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

export interface WasmCsvCell {
  text: string;
  rawText: string;
  startOffset: number;
  endOffset: number;
  unclosedQuote?: boolean | undefined;
}

export interface WasmCsvRow {
  rowIndex: number;
  startOffset: number;
  endOffset: number;
  cells: WasmCsvCell[];
}

export interface WasmCsvTable {
  rows: WasmCsvRow[];
  delimiter: string;
  lineStarts: number[];
}

export interface WasmCsvExtractOptions {
  delimiter?: string | undefined;
  skipComments?: boolean | undefined;
  trim?: boolean | undefined;
}

/** Resolves the filesystem path or URL to `@modelscript/csv/parser.wasm`. */
export function getCsvWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "csv");
}

/** Instantiates the native `csv` WebAssembly GLR parser asynchronously. */
export async function createCsvWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getCsvWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("csv", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated CSV WebAssembly GLR parser. */
export function setCsvWasmParser(parser: CsvWasmParser | null | undefined): void {
  registerPreloadedWasmParser("csv", parser as never);
}

/** Returns the cached or pre-loaded CSV WebAssembly GLR parser. */
export function getCsvWasmParser(): CsvWasmParser {
  return getOrLoadLanguageWasmParser("csv", import.meta.url, createWasmParserSync);
}

interface CstLeafSpan {
  startOffset: number;
  endOffset: number;
  text: string;
  typeName: string;
}

function collectNodeLeaves(
  view: LinearCstView,
  ptr: number,
  rawOffset: number,
  typeName: string,
  out: CstLeafSpan[],
): void {
  const firstChild = readLinearFirstChild(view.mem32, ptr);
  if (firstChild === 0) {
    const [startOffset, endOffset] = getLinearCharSpan(view, ptr, rawOffset);
    out.push({
      startOffset,
      endOffset,
      text: getLinearNodeText(view, ptr, rawOffset),
      typeName,
    });
    return;
  }
  visitVisibleChildren(view, ptr, rawOffset, (cp, coff, childType) => {
    collectNodeLeaves(view, cp, coff, childType, out);
    return true;
  });
}

function detectPrimaryDelimiter(leaves: readonly CstLeafSpan[]): string {
  let tabs = 0;
  let semis = 0;
  let commas = 0;
  for (const leaf of leaves) {
    if (leaf.typeName === "Cell" || leaf.typeName === '/[ ]*"([^"]|"")*"/' || leaf.text.length !== 1) {
      continue;
    }
    if (leaf.text === "\t") tabs++;
    else if (leaf.text === ";") semis++;
    else if (leaf.text === ",") commas++;
  }
  if (tabs >= semis && tabs >= commas && tabs > 0) return "\t";
  if (semis >= commas && semis > 0) return ";";
  return ",";
}

function countQuotes(str: string): number {
  let count = 0;
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) === 34) count++;
  }
  return count;
}

/**
 * Parses CSV text strictly via `parser.wasm` and zero-allocation linear CST,
 * returning delimiter, WASM line offsets, and located rows/cells.
 */
export function parseCsvTableViaWasm(text: string, options?: WasmCsvExtractOptions): WasmCsvTable {
  const skipComments = options?.skipComments ?? true;
  const trim = options?.trim ?? true;
  const fallbackDelim = options?.delimiter ?? ",";

  if (!text || text.length === 0) {
    return { rows: [], delimiter: fallbackDelim, lineStarts: [0] };
  }

  const parser = getCsvWasmParser();
  const tree = parser.parse(text);
  const view = createLinearCstView(tree);
  if (!view) {
    return { rows: [], delimiter: fallbackDelim, lineStarts: [0] };
  }

  const lineStarts: number[] = [];
  for (const lineStart of view.lineStarts) {
    lineStarts.push(rawToCharOffset(view, lineStart));
  }

  interface RawGroup {
    startOffset: number;
    endOffset: number;
    leaves: CstLeafSpan[];
    isComment: boolean;
  }

  const groups: RawGroup[] = [];
  let currentLeaves: CstLeafSpan[] = [];
  let groupStart = -1;
  let groupEnd = -1;
  let groupCommentOnly = false;

  const flushGroup = () => {
    if (currentLeaves.length === 0 || groupStart < 0) return;
    const rawGroupText = view.sourceCode.slice(groupStart, groupEnd);
    const trimmed = rawGroupText.trim();
    if (trimmed.length > 0) {
      const isComment = groupCommentOnly || trimmed.startsWith("#");
      groups.push({
        startOffset: groupStart,
        endOffset: groupEnd,
        leaves: currentLeaves,
        isComment,
      });
    }
    currentLeaves = [];
    groupStart = -1;
    groupEnd = -1;
    groupCommentOnly = false;
  };

  visitVisibleChildren(view, view.rootPtr, 0, (cp, coff, typeName) => {
    if (typeName === "/[\\r\\n]+/") {
      flushGroup();
      return true;
    }

    const [cs, ce] = getLinearCharSpan(view, cp, coff);
    if (typeName === "/#[^\\r\\n]*/") {
      flushGroup();
      currentLeaves.push({
        startOffset: cs,
        endOffset: ce,
        text: getLinearNodeText(view, cp, coff),
        typeName,
      });
      groupStart = cs;
      groupEnd = ce;
      groupCommentOnly = true;
      flushGroup();
      return true;
    }

    if (groupStart === -1) {
      groupStart = cs;
      groupEnd = ce;
    } else {
      groupEnd = Math.max(groupEnd, ce);
    }
    groupCommentOnly = false;
    collectNodeLeaves(view, cp, coff, typeName, currentLeaves);
    return true;
  });
  flushGroup();

  const candidateGroups = skipComments ? groups.filter((g) => !g.isComment) : groups;
  const firstRow = candidateGroups[0];
  const delimiter = options?.delimiter ?? (firstRow ? detectPrimaryDelimiter(firstRow.leaves) : fallbackDelim);

  const rows: WasmCsvRow[] = [];
  let rowIndex = 0;

  for (const group of candidateGroups) {
    const splitPositions: number[] = [];
    for (const leaf of group.leaves) {
      // Split only on delimiter leaves (exclude quoted Cell / regex strings starting with '"')
      if (
        leaf.text === delimiter &&
        leaf.endOffset - leaf.startOffset === delimiter.length &&
        view.sourceCode.charCodeAt(leaf.startOffset) !== 34 &&
        leaf.typeName !== "Cell" &&
        !leaf.typeName.startsWith("/")
      ) {
        // Avoid duplicate positions emitted at zero-width recovery boundaries
        if (splitPositions.length === 0 || splitPositions[splitPositions.length - 1] !== leaf.startOffset) {
          splitPositions.push(leaf.startOffset);
        }
      }
    }

    const cells: WasmCsvCell[] = [];
    const totalCols = splitPositions.length + 1;
    let segStart = group.startOffset;

    for (let colIdx = 0; colIdx < totalCols; colIdx++) {
      const isLast = colIdx === totalCols - 1;
      const segEnd = isLast ? group.endOffset : (splitPositions[colIdx] ?? group.endOffset);
      const rawSlice = view.sourceCode.slice(segStart, segEnd);
      const trimmedSlice = rawSlice.trim();

      let unclosedQuote = false;
      for (const leaf of group.leaves) {
        if (
          leaf.typeName === "ERROR" &&
          leaf.endOffset > segStart &&
          leaf.startOffset < segEnd &&
          leaf.text.includes('"')
        ) {
          unclosedQuote = true;
          break;
        }
      }
      if (!unclosedQuote && trimmedSlice.startsWith('"') && countQuotes(trimmedSlice) % 2 === 1) {
        unclosedQuote = true;
      }

      let cellText: string;
      if (!unclosedQuote && trimmedSlice.length >= 2 && trimmedSlice.startsWith('"') && trimmedSlice.endsWith('"')) {
        const inner = trimmedSlice.slice(1, -1).replace(/""/g, '"');
        cellText = trim ? inner.trim() : inner;
      } else if (unclosedQuote && trimmedSlice.startsWith('"')) {
        const inner = trimmedSlice.slice(1).replace(/""/g, '"');
        cellText = trim ? inner.trim() : inner;
      } else {
        cellText = trim ? rawSlice.trim() : rawSlice;
      }

      const leadWs = rawSlice.length - rawSlice.trimStart().length;
      const trailWs = rawSlice.length - rawSlice.trimEnd().length;
      const startOffset =
        trimmedSlice.length > 0 ? segStart + leadWs : isLast ? Math.max(group.startOffset, segStart - 1) : segStart;
      const endOffset =
        trimmedSlice.length > 0
          ? segEnd - trailWs
          : Math.min(text.length, isLast ? Math.max(startOffset + 1, segEnd) : segStart + 1);

      cells.push({
        text: cellText,
        rawText: rawSlice,
        startOffset,
        endOffset,
        ...(unclosedQuote ? { unclosedQuote: true } : {}),
      });

      segStart = segEnd + delimiter.length;
    }

    rows.push({
      rowIndex: rowIndex++,
      startOffset: group.startOffset,
      endOffset: group.endOffset,
      cells,
    });
  }

  return { rows, delimiter, lineStarts };
}

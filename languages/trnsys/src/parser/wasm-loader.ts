// SPDX-License-Identifier: AGPL-3.0-or-later

import { collectLinearLines, createLinearCstView, rawToCharOffset, type LinearCstToken } from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";
import type { TrnsysSourceSpan } from "../types.js";

type TrnsysWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

export interface TrnsysLinearLine {
  lineNum: number;
  lineStart: number;
  lineEnd: number;
  cleaned: string;
  lineSpan: TrnsysSourceSpan;
  tokens: LinearCstToken[];
}

/** Resolves the filesystem path or URL to `@modelscript/trnsys/parser.wasm`. */
export function getTrnsysWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "trnsys");
}

/** Instantiates the native `trnsys` WebAssembly GLR parser asynchronously. */
export async function createTrnsysWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getTrnsysWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("trnsys", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated TRNSYS WebAssembly GLR parser. */
export function setTrnsysWasmParser(parser: TrnsysWasmParser | null | undefined): void {
  registerPreloadedWasmParser("trnsys", parser as never);
}

/** Returns the cached or pre-loaded TRNSYS WebAssembly GLR parser. */
export function getTrnsysWasmParser(): TrnsysWasmParser {
  return getOrLoadLanguageWasmParser("trnsys", import.meta.url, createWasmParserSync);
}

/**
 * Parses a TRNSYS deck strictly via `parser.wasm` and zero-allocation linear CST,
 * returning logical lines with comment tokens stripped and exact UTF-16 source spans.
 */
export function parseTrnsysLinearLines(source: string): TrnsysLinearLine[] {
  const parser = getTrnsysWasmParser();
  const tree = parser.parse(source);
  const view = createLinearCstView(tree);
  if (!view) return [];

  const linearLines = collectLinearLines(tree);
  const result: TrnsysLinearLine[] = [];

  for (const line of linearLines) {
    const activeTokens: LinearCstToken[] = [];
    for (const tok of line.tokens) {
      if (tok.text.startsWith("!")) break;
      activeTokens.push(tok);
    }
    if (activeTokens.length === 0) continue;
    if (activeTokens[0]!.text.startsWith("*")) continue;

    const lineNum = line.row + 1;
    const lineStart = rawToCharOffset(view, view.lineStarts[line.row] ?? 0);
    const nextRaw = view.lineStarts[line.row + 1];
    let lineEnd =
      nextRaw !== undefined ? Math.max(lineStart, rawToCharOffset(view, nextRaw) - 1) : view.sourceCode.length;
    if (lineEnd > lineStart && view.sourceCode.charCodeAt(lineEnd - 1) === 13) {
      lineEnd--;
    }

    const startOffset = activeTokens[0]!.startOffset;
    const endOffset = activeTokens[activeTokens.length - 1]!.endOffset;
    const cleaned = view.sourceCode.slice(startOffset, endOffset).trim();
    if (!cleaned) continue;

    const column = Math.max(1, startOffset - lineStart + 1);
    const endColumn = Math.max(column + 1, endOffset - lineStart + 1);

    result.push({
      lineNum,
      lineStart,
      lineEnd,
      cleaned,
      lineSpan: {
        line: lineNum,
        column,
        endLine: lineNum,
        endColumn,
        startOffset,
        endOffset,
      },
      tokens: activeTokens,
    });
  }

  return result;
}

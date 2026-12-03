// SPDX-License-Identifier: AGPL-3.0-or-later

import { createLinearCstView, rawToCharOffset } from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type IgesWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

export interface IgesSourceLine {
  lineNumber: number;
  raw: string;
  startOffset: number;
  endOffset: number;
}

/** Resolves the filesystem path or URL to `@modelscript/iges/parser.wasm`. */
export function getIgesWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "iges");
}

/** Instantiates the native `iges` WebAssembly GLR parser asynchronously. */
export async function createIgesWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getIgesWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("iges", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated IGES WebAssembly GLR parser. */
export function setIgesWasmParser(parser: IgesWasmParser | null | undefined): void {
  registerPreloadedWasmParser("iges", parser as never);
}

/** Returns the cached or pre-loaded IGES WebAssembly GLR parser. */
export function getIgesWasmParser(): IgesWasmParser {
  return getOrLoadLanguageWasmParser("iges", import.meta.url, createWasmParserSync);
}

/**
 * Parses an IGES 5.3 ASCII text string strictly via `parser.wasm` and zero-allocation
 * linear CST, extracting fixed 80-column card lines using WASM `lineStarts`.
 */
export function extractIgesLinesViaWasm(source: string): IgesSourceLine[] {
  const parser = getIgesWasmParser();
  const tree = parser.parse(source);
  const view = createLinearCstView(tree);
  if (!view || source.length === 0) return [];

  const lineStarts = view.lineStarts;
  const lines: IgesSourceLine[] = [];

  for (let row = 0; row < lineStarts.length; row++) {
    const startOffset = rawToCharOffset(view, lineStarts[row] ?? 0);
    let endOffset =
      row + 1 < lineStarts.length
        ? Math.max(startOffset, rawToCharOffset(view, lineStarts[row + 1]!) - 1)
        : view.sourceCode.length;
    if (endOffset > startOffset && view.sourceCode.charCodeAt(endOffset - 1) === 13) {
      endOffset--;
    }
    // Drop a single trailing empty line caused by final newline
    if (row === lineStarts.length - 1 && startOffset === endOffset) {
      break;
    }
    lines.push({
      lineNumber: row + 1,
      raw: view.sourceCode.slice(startOffset, endOffset),
      startOffset,
      endOffset,
    });
  }

  return lines;
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import { createLinearCstView, rawToCharOffset } from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type Hec1WasmParser = ReturnType<typeof createWasmParserSync>["parser"];

export interface Hec1SourceLine {
  lineNum: number;
  raw: string;
  startOffset: number;
  endOffset: number;
}

/** Resolves the filesystem path or URL to `@modelscript/hec1/parser.wasm`. */
export function getHec1WasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "hec1");
}

/** Instantiates the native `hec1` WebAssembly GLR parser asynchronously. */
export async function createHec1WasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getHec1WasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("hec1", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated HEC-1 WebAssembly GLR parser. */
export function setHec1WasmParser(parser: Hec1WasmParser | null | undefined): void {
  registerPreloadedWasmParser("hec1", parser as never);
}

/** Returns the cached or pre-loaded HEC-1 WebAssembly GLR parser. */
export function getHec1WasmParser(): Hec1WasmParser {
  return getOrLoadLanguageWasmParser("hec1", import.meta.url, createWasmParserSync);
}

/**
 * Parses an HEC-1 card deck strictly via `parser.wasm` and zero-allocation linear CST
 * and extracts physical 80-column card lines using WASM `lineStarts`.
 */
export function extractHec1LinesViaWasm(source: string): Hec1SourceLine[] {
  const parser = getHec1WasmParser();
  const tree = parser.parse(source);
  const view = createLinearCstView(tree);
  if (!view) return [];

  const lineStarts = view.lineStarts;
  const lines: Hec1SourceLine[] = [];

  for (let row = 0; row < lineStarts.length; row++) {
    const startOffset = rawToCharOffset(view, lineStarts[row] ?? 0);
    let endOffset =
      row + 1 < lineStarts.length
        ? Math.max(startOffset, rawToCharOffset(view, lineStarts[row + 1]!) - 1)
        : view.sourceCode.length;
    if (endOffset > startOffset && view.sourceCode.charCodeAt(endOffset - 1) === 13) {
      endOffset--;
    }
    lines.push({
      lineNum: row + 1,
      raw: view.sourceCode.slice(startOffset, endOffset),
      startOffset,
      endOffset,
    });
  }

  return lines;
}

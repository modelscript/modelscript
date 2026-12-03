// SPDX-License-Identifier: AGPL-3.0-or-later

import { createLinearCstView, rawToCharOffset } from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type Hec2WasmParser = ReturnType<typeof createWasmParserSync>["parser"];

export interface Hec2SourceLine {
  lineNum: number;
  rawLine: string;
}

/** Resolves the filesystem path or URL to `@modelscript/hec2/parser.wasm`. */
export function getHec2WasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "hec2");
}

/** Instantiates the native `hec2` WebAssembly GLR parser asynchronously. */
export async function createHec2WasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getHec2WasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("hec2", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated HEC-2 WebAssembly GLR parser. */
export function setHec2WasmParser(parser: Hec2WasmParser | null | undefined): void {
  registerPreloadedWasmParser("hec2", parser as never);
}

/** Returns the cached or pre-loaded HEC-2 WebAssembly GLR parser. */
export function getHec2WasmParser(): Hec2WasmParser {
  return getOrLoadLanguageWasmParser("hec2", import.meta.url, createWasmParserSync);
}

/**
 * Parses an HEC-2 card deck strictly via `parser.wasm` and zero-allocation linear CST
 * and extracts physical 80-column card lines using WASM `lineStarts`.
 */
export function extractHec2LinesViaWasm(text: string): Hec2SourceLine[] {
  const parser = getHec2WasmParser();
  const tree = parser.parse(text);
  const view = createLinearCstView(tree);
  if (!view) return [];

  const lineStarts = view.lineStarts;
  const lines: Hec2SourceLine[] = [];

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
      rawLine: view.sourceCode.slice(startOffset, endOffset),
    });
  }

  return lines;
}

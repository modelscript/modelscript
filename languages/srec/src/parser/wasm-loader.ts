// SPDX-License-Identifier: AGPL-3.0-or-later

import { createLinearCstView, rawToCharOffset } from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type SrecWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

export interface SrecSourceLine {
  lineNum: number;
  rawLine: string;
  startOffset: number;
  endOffset: number;
}

/** Resolves the filesystem path or URL to `@modelscript/srec/parser.wasm`. */
export function getSrecWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "srec");
}

/** Instantiates the native `srec` WebAssembly GLR parser asynchronously. */
export async function createSrecWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getSrecWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("srec", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated Motorola SREC WebAssembly GLR parser. */
export function setSrecWasmParser(parser: SrecWasmParser | null | undefined): void {
  registerPreloadedWasmParser("srec", parser as never);
}

/** Returns the cached or pre-loaded Motorola SREC WebAssembly GLR parser. */
export function getSrecWasmParser(): SrecWasmParser {
  return getOrLoadLanguageWasmParser("srec", import.meta.url, createWasmParserSync);
}

/**
 * Parses Motorola S-Record text strictly via `parser.wasm` and zero-allocation
 * linear CST, extracting physical lines with exact UTF-16 source spans.
 */
export function extractSrecLinesViaWasm(text: string): SrecSourceLine[] {
  const parser = getSrecWasmParser();
  const tree = parser.parse(text);
  const view = createLinearCstView(tree);
  if (!view) return [];

  const lineStarts = view.lineStarts;
  const lines: SrecSourceLine[] = [];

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
      startOffset,
      endOffset,
    });
  }

  return lines;
}

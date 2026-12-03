// SPDX-License-Identifier: AGPL-3.0-or-later

import { createLinearCstView, rawToCharOffset } from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type Irig106WasmParser = ReturnType<typeof createWasmParserSync>["parser"];

export interface Irig106SourceLine {
  lineNum: number;
  rawLine: string;
  lineStart: number;
  lineEnd: number;
}

/** Resolves the filesystem path or URL to `@modelscript/irig106/parser.wasm`. */
export function getIrig106WasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "irig106");
}

/** Instantiates the native `irig106` WebAssembly GLR parser asynchronously. */
export async function createIrig106WasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getIrig106WasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("irig106", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated IRIG 106 TMATS WebAssembly GLR parser. */
export function setIrig106WasmParser(parser: Irig106WasmParser | null | undefined): void {
  registerPreloadedWasmParser("irig106", parser as never);
}

/** Returns the cached or pre-loaded IRIG 106 TMATS WebAssembly GLR parser. */
export function getIrig106WasmParser(): Irig106WasmParser {
  return getOrLoadLanguageWasmParser("irig106", import.meta.url, createWasmParserSync);
}

/**
 * Parses an IRIG 106 TMATS document strictly via `parser.wasm` and zero-allocation
 * linear CST, extracting physical lines with exact UTF-16 source spans.
 */
export function extractIrig106LinesViaWasm(source: string): Irig106SourceLine[] {
  const parser = getIrig106WasmParser();
  const tree = parser.parse(source);
  const view = createLinearCstView(tree);
  if (!view) return [];

  const lineStarts = view.lineStarts;
  const lines: Irig106SourceLine[] = [];

  for (let row = 0; row < lineStarts.length; row++) {
    const lineStart = rawToCharOffset(view, lineStarts[row] ?? 0);
    let lineEnd =
      row + 1 < lineStarts.length
        ? Math.max(lineStart, rawToCharOffset(view, lineStarts[row + 1]!) - 1)
        : view.sourceCode.length;
    if (lineEnd > lineStart && view.sourceCode.charCodeAt(lineEnd - 1) === 13) {
      lineEnd--;
    }
    lines.push({
      lineNum: row + 1,
      rawLine: view.sourceCode.slice(lineStart, lineEnd),
      lineStart,
      lineEnd,
    });
  }

  return lines;
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import { createLinearCstView, rawToCharOffset } from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type IhexWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

export interface IhexSourceLine {
  lineNumber: number;
  rawLine: string;
  lineStart: number;
  lineEnd: number;
}

/** Resolves the filesystem path or URL to `@modelscript/ihex/parser.wasm`. */
export function getIhexWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "ihex");
}

/** Instantiates the native `ihex` WebAssembly GLR parser asynchronously. */
export async function createIhexWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getIhexWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("ihex", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated Intel HEX WebAssembly GLR parser. */
export function setIhexWasmParser(parser: IhexWasmParser | null | undefined): void {
  registerPreloadedWasmParser("ihex", parser as never);
}

/** Returns the cached or pre-loaded Intel HEX WebAssembly GLR parser. */
export function getIhexWasmParser(): IhexWasmParser {
  return getOrLoadLanguageWasmParser("ihex", import.meta.url, createWasmParserSync);
}

/**
 * Parses an Intel HEX text image strictly via `parser.wasm` and zero-allocation
 * linear CST, extracting record lines with exact UTF-16 source spans.
 */
export function extractIhexLinesViaWasm(text: string): IhexSourceLine[] {
  const parser = getIhexWasmParser();
  const tree = parser.parse(text);
  const view = createLinearCstView(tree);
  if (!view) return [];

  const lineStarts = view.lineStarts;
  const lines: IhexSourceLine[] = [];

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
      lineNumber: row + 1,
      rawLine: view.sourceCode.slice(lineStart, lineEnd),
      lineStart,
      lineEnd,
    });
  }

  return lines;
}

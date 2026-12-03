// SPDX-License-Identifier: AGPL-3.0-or-later

import { createLinearCstView, rawToCharOffset } from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type PowerFactoryWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/** Resolves the filesystem path or URL to `@modelscript/powerfactory/parser.wasm`. */
export function getPowerFactoryWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "powerfactory");
}

/** Instantiates the native `powerfactory` WebAssembly GLR parser asynchronously. */
export async function createPowerFactoryWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getPowerFactoryWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("powerfactory", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated PowerFactory WebAssembly GLR parser. */
export function setPowerFactoryWasmParser(parser: PowerFactoryWasmParser | null | undefined): void {
  registerPreloadedWasmParser("powerfactory", parser as never);
}

/** Returns the cached or pre-loaded PowerFactory WebAssembly GLR parser. */
export function getPowerFactoryWasmParser(): PowerFactoryWasmParser {
  return getOrLoadLanguageWasmParser("powerfactory", import.meta.url, createWasmParserSync);
}

/**
 * Extracts physical source lines strictly via `parser.wasm` and zero-allocation
 * linear CST `lineStarts` (avoiding JS `.split(/\r?\n/)`).
 */
export function extractPowerFactoryLinesViaWasm(text: string): string[] {
  const parser = getPowerFactoryWasmParser();
  const tree = parser.parse(text);
  const view = createLinearCstView(tree);
  if (!view) return [];

  const lineStarts = view.lineStarts;
  const lines: string[] = [];

  for (let row = 0; row < lineStarts.length; row++) {
    const startOffset = rawToCharOffset(view, lineStarts[row] ?? 0);
    let endOffset =
      row + 1 < lineStarts.length
        ? Math.max(startOffset, rawToCharOffset(view, lineStarts[row + 1]!) - 1)
        : view.sourceCode.length;
    if (endOffset > startOffset && view.sourceCode.charCodeAt(endOffset - 1) === 13) {
      endOffset--;
    }
    lines.push(view.sourceCode.slice(startOffset, endOffset));
  }

  return lines;
}

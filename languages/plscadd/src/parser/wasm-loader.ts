// SPDX-License-Identifier: AGPL-3.0-or-later

import { collectLinearLines, type LinearCstLine } from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type PlsCaddWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/** Resolves the filesystem path or URL to `@modelscript/plscadd/parser.wasm`. */
export function getPlsCaddWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "plscadd");
}

/** Instantiates the native `plscadd` WebAssembly GLR parser asynchronously. */
export async function createPlsCaddWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getPlsCaddWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("plscadd", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated PLS-CADD WebAssembly GLR parser. */
export function setPlsCaddWasmParser(parser: PlsCaddWasmParser | null | undefined): void {
  registerPreloadedWasmParser("plscadd", parser as never);
}

/** Returns the cached or pre-loaded PLS-CADD WebAssembly GLR parser. */
export function getPlsCaddWasmParser(): PlsCaddWasmParser {
  return getOrLoadLanguageWasmParser("plscadd", import.meta.url, createWasmParserSync);
}

/** Parses PLS-CADD text lines via `parser.wasm` and zero-allocation linear CST. */
export function parsePlsCaddLinearLines(source: string): LinearCstLine[] {
  const tree = getPlsCaddWasmParser().parse(source);
  return collectLinearLines(tree);
}

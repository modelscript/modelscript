// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

export type CobraWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/**
 * Resolves the filesystem path or URL to `@modelscript/cobra/parser.tables.bin`.
 */
export function getCobraWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "cobra");
}

/**
 * Instantiates the native COBRA/Escher JSON WebAssembly GLR parser asynchronously.
 */
export async function createCobraWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getCobraWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("cobra", res.parser as never, res.facade as never);
  return res;
}

/**
 * Instantiates the native COBRA/Escher JSON WebAssembly GLR parser synchronously in Node.js.
 */
export function createCobraWasmParserSync(wasmPathOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmPathOrBytes ?? getCobraWasmPath();
  const res = createWasmParserSync(target);
  registerPreloadedWasmParser("cobra", res.parser as never, res.facade as never);
  return res;
}

/**
 * Registers a pre-instantiated COBRA WebAssembly GLR parser.
 */
export function setCobraWasmParser(parser: CobraWasmParser | null | undefined): void {
  registerPreloadedWasmParser("cobra", parser as never);
}

/**
 * Returns the cached or pre-loaded COBRA WebAssembly GLR parser.
 */
export function getCobraWasmParser(): CobraWasmParser {
  return getOrLoadLanguageWasmParser("cobra", import.meta.url, createCobraWasmParserSync);
}

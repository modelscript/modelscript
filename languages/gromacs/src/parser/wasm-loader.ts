// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

export type GromacsWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/**
 * Resolves the filesystem path or URL to `@modelscript/gromacs/parser.tables.bin`.
 */
export function getGromacsWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "gromacs");
}

/**
 * Instantiates the native GROMACS WebAssembly GLR parser asynchronously.
 */
export async function createGromacsWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getGromacsWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("gromacs", res.parser as never, res.facade as never);
  return res;
}

/**
 * Instantiates the native GROMACS WebAssembly GLR parser synchronously in Node.js.
 */
export function createGromacsWasmParserSync(wasmPathOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmPathOrBytes ?? getGromacsWasmPath();
  const res = createWasmParserSync(target);
  registerPreloadedWasmParser("gromacs", res.parser as never, res.facade as never);
  return res;
}

/**
 * Registers a pre-instantiated GROMACS WebAssembly GLR parser.
 */
export function setGromacsWasmParser(parser: GromacsWasmParser | null | undefined): void {
  registerPreloadedWasmParser("gromacs", parser as never);
}

/**
 * Returns the cached or pre-loaded GROMACS WebAssembly GLR parser.
 */
export function getGromacsWasmParser(): GromacsWasmParser {
  return getOrLoadLanguageWasmParser("gromacs", import.meta.url, createGromacsWasmParserSync);
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

export type InchiWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/**
 * Resolves the filesystem path or URL to `@modelscript/inchi/parser.tables.bin`.
 */
export function getInchiWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "inchi");
}

/**
 * Instantiates the native InChI/SMARTS/SMIRKS WebAssembly GLR parser asynchronously.
 */
export async function createInchiWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getInchiWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("inchi", res.parser as never, res.facade as never);
  return res;
}

/**
 * Instantiates the native InChI/SMARTS/SMIRKS WebAssembly GLR parser synchronously in Node.js.
 */
export function createInchiWasmParserSync(wasmPathOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmPathOrBytes ?? getInchiWasmPath();
  const res = createWasmParserSync(target);
  registerPreloadedWasmParser("inchi", res.parser as never, res.facade as never);
  return res;
}

/**
 * Registers a pre-instantiated InChI WebAssembly GLR parser.
 */
export function setInchiWasmParser(parser: InchiWasmParser | null | undefined): void {
  registerPreloadedWasmParser("inchi", parser as never);
}

/**
 * Returns the cached or pre-loaded InChI WebAssembly GLR parser.
 */
export function getInchiWasmParser(): InchiWasmParser {
  return getOrLoadLanguageWasmParser("inchi", import.meta.url, createWasmParserSync);
}

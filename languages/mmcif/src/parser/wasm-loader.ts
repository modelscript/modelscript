// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

export type MmcifWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/**
 * Resolves the filesystem path or URL to `@modelscript/mmcif/parser.tables.bin`.
 */
export function getMmcifWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "mmcif");
}

/**
 * Instantiates the native mmCIF WebAssembly GLR parser asynchronously.
 */
export async function createMmcifWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getMmcifWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("mmcif", res.parser as never, res.facade as never);
  return res;
}

/**
 * Instantiates the native mmCIF WebAssembly GLR parser synchronously in Node.js.
 */
export function createMmcifWasmParserSync(wasmPathOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmPathOrBytes ?? getMmcifWasmPath();
  const res = createWasmParserSync(target);
  registerPreloadedWasmParser("mmcif", res.parser as never, res.facade as never);
  return res;
}

/**
 * Registers a pre-instantiated mmCIF WebAssembly GLR parser.
 */
export function setMmcifWasmParser(parser: MmcifWasmParser | null | undefined): void {
  registerPreloadedWasmParser("mmcif", parser as never);
}

/**
 * Returns the cached or pre-loaded mmCIF WebAssembly GLR parser.
 */
export function getMmcifWasmParser(): MmcifWasmParser {
  return getOrLoadLanguageWasmParser("mmcif", import.meta.url, createMmcifWasmParserSync);
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

export type KappaWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/**
 * Resolves the filesystem path or URL to `@modelscript/kappa/parser.tables.bin`.
 */
export function getKappaWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "kappa");
}

/**
 * Instantiates the native Kappa WebAssembly GLR parser asynchronously.
 */
export async function createKappaWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getKappaWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("kappa", res.parser as never, res.facade as never);
  return res;
}

/**
 * Instantiates the native Kappa WebAssembly GLR parser synchronously in Node.js.
 */
export function createKappaWasmParserSync(wasmPathOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmPathOrBytes ?? getKappaWasmPath();
  const res = createWasmParserSync(target);
  registerPreloadedWasmParser("kappa", res.parser as never, res.facade as never);
  return res;
}

/**
 * Registers a pre-instantiated Kappa WebAssembly GLR parser.
 */
export function setKappaWasmParser(parser: KappaWasmParser | null | undefined): void {
  registerPreloadedWasmParser("kappa", parser as never);
}

/**
 * Returns the cached or pre-loaded Kappa WebAssembly GLR parser.
 */
export function getKappaWasmParser(): KappaWasmParser {
  return getOrLoadLanguageWasmParser("kappa", import.meta.url, createWasmParserSync);
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

export type AutoprotocolWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/**
 * Resolves the filesystem path or URL to `@modelscript/autoprotocol/parser.tables.bin`.
 */
export function getAutoprotocolWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "autoprotocol");
}

/**
 * Instantiates the native Autoprotocol WebAssembly GLR parser asynchronously.
 */
export async function createAutoprotocolWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getAutoprotocolWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("autoprotocol", res.parser as never, res.facade as never);
  return res;
}

/**
 * Instantiates the native Autoprotocol WebAssembly GLR parser synchronously in Node.js.
 */
export function createAutoprotocolWasmParserSync(wasmPathOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmPathOrBytes ?? getAutoprotocolWasmPath();
  const res = createWasmParserSync(target);
  registerPreloadedWasmParser("autoprotocol", res.parser as never, res.facade as never);
  return res;
}

/**
 * Registers a pre-instantiated Autoprotocol WebAssembly GLR parser.
 */
export function setAutoprotocolWasmParser(parser: AutoprotocolWasmParser | null | undefined): void {
  registerPreloadedWasmParser("autoprotocol", parser as never);
}

/**
 * Returns the cached or pre-loaded Autoprotocol WebAssembly GLR parser.
 */
export function getAutoprotocolWasmParser(): AutoprotocolWasmParser {
  return getOrLoadLanguageWasmParser("autoprotocol", import.meta.url, createWasmParserSync);
}

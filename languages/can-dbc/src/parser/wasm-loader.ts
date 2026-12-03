// SPDX-License-Identifier: AGPL-3.0-or-later

import { collectLinearLines, type LinearCstLine } from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type CanDbcWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/** Resolves the filesystem path or URL to `@modelscript/can-dbc/parser.wasm`. */
export function getCanDbcWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "can-dbc");
}

/** Instantiates the native `can-dbc` WebAssembly GLR parser asynchronously. */
export async function createCanDbcWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getCanDbcWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("can-dbc", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated CAN-DBC WebAssembly GLR parser. */
export function setCanDbcWasmParser(parser: CanDbcWasmParser | null | undefined): void {
  registerPreloadedWasmParser("can-dbc", parser as never);
}

/** Returns the cached or pre-loaded CAN-DBC WebAssembly GLR parser. */
export function getCanDbcWasmParser(): CanDbcWasmParser {
  return getOrLoadLanguageWasmParser("can-dbc", import.meta.url, createWasmParserSync);
}

/** Parses CAN-DBC lines via `parser.wasm` and zero-allocation linear CST. */
export function parseCanDbcLinearLines(source: string): LinearCstLine[] {
  const tree = getCanDbcWasmParser().parse(source);
  return collectLinearLines(tree);
}

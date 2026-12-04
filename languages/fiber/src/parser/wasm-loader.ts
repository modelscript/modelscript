// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseJsonFromLinearCst } from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type FiberWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/** Resolves the filesystem path or URL to `@modelscript/fiber/parser.wasm`. */
export function getFiberWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "fiber");
}

/** Instantiates the native `fiber` WebAssembly GLR parser asynchronously. */
export async function createFiberWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getFiberWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("fiber", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated Fiber WebAssembly GLR parser. */
export function setFiberWasmParser(parser: FiberWasmParser | null | undefined): void {
  registerPreloadedWasmParser("fiber", parser as never);
}

/** Returns the cached or pre-loaded Fiber WebAssembly GLR parser. */
export function getFiberWasmParser(): FiberWasmParser {
  return getOrLoadLanguageWasmParser("fiber", import.meta.url, createWasmParserSync);
}

/** Parses Fiber GeoJSON via the native `fiber` WebAssembly GLR parser without `JSON.parse` or `SyntaxNode`. */
export function parseFiberJsonValue(jsonText: string): Record<string, unknown> {
  const parser = getFiberWasmParser();
  const tree = parser.parse(jsonText);
  if (!tree || tree.rootNode?.hasError) {
    throw new SyntaxError("Invalid Fiber GeoJSON/OSP JSON syntax.");
  }
  const { value } = parseJsonFromLinearCst(tree);
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

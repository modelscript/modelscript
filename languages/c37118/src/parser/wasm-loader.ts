// SPDX-License-Identifier: AGPL-3.0-or-later

import { collectLinearLines, parseJsonFromLinearCst, type LinearCstLine } from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type C37118WasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/** Resolves the filesystem path or URL to `@modelscript/c37118/parser.wasm`. */
export function getC37118WasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "c37118");
}

/** Instantiates the native `c37118` WebAssembly GLR parser asynchronously. */
export async function createC37118WasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getC37118WasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("c37118", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated C37.118 WebAssembly GLR parser. */
export function setC37118WasmParser(parser: C37118WasmParser | null | undefined): void {
  registerPreloadedWasmParser("c37118", parser as never);
}

/** Returns the cached or pre-loaded C37.118 WebAssembly GLR parser. */
export function getC37118WasmParser(): C37118WasmParser {
  return getOrLoadLanguageWasmParser("c37118", import.meta.url, createWasmParserSync);
}

/** Parses C37.118 JSON configuration via `parser.wasm` without `JSON.parse` or `SyntaxNode`. */
export function parseC37118JsonValue(jsonText: string): Record<string, unknown> {
  const tree = getC37118WasmParser().parse(jsonText);
  const { value } = parseJsonFromLinearCst(tree);
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Parses C37.118 text lines via `parser.wasm` and zero-allocation linear CST. */
export function parseC37118LinearLines(source: string): LinearCstLine[] {
  const tree = getC37118WasmParser().parse(source);
  return collectLinearLines(tree);
}

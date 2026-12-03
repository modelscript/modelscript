// SPDX-License-Identifier: AGPL-3.0-or-later

import { collectLinearLines, parseJsonFromLinearCst, type LinearCstLine } from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type PypsaWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/** Resolves the filesystem path or URL to `@modelscript/pypsa/parser.wasm`. */
export function getPypsaWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "pypsa");
}

/** Instantiates the native `pypsa` WebAssembly GLR parser asynchronously. */
export async function createPypsaWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getPypsaWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("pypsa", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated PyPSA WebAssembly GLR parser. */
export function setPypsaWasmParser(parser: PypsaWasmParser | null | undefined): void {
  registerPreloadedWasmParser("pypsa", parser as never);
}

/** Returns the cached or pre-loaded PyPSA WebAssembly GLR parser. */
export function getPypsaWasmParser(): PypsaWasmParser {
  return getOrLoadLanguageWasmParser("pypsa", import.meta.url, createWasmParserSync);
}

/** Parses PyPSA JSON via `parser.wasm` without `JSON.parse` or `SyntaxNode`. */
export function parsePypsaJsonValue(jsonText: string): Record<string, unknown> {
  const tree = getPypsaWasmParser().parse(jsonText);
  const { value } = parseJsonFromLinearCst(tree);
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Parses PyPSA text lines via `parser.wasm` and zero-allocation linear CST. */
export function parsePypsaLinearLines(source: string): LinearCstLine[] {
  const tree = getPypsaWasmParser().parse(source);
  return collectLinearLines(tree);
}

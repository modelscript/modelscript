// SPDX-License-Identifier: AGPL-3.0-or-later

import { collectLinearLines, parseJsonFromLinearCst, type LinearCstLine } from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type OneLinerWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/** Resolves the filesystem path or URL to `@modelscript/oneliner/parser.wasm`. */
export function getOneLinerWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "oneliner");
}

/** Instantiates the native `oneliner` WebAssembly GLR parser asynchronously. */
export async function createOneLinerWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getOneLinerWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("oneliner", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated OneLiner WebAssembly GLR parser. */
export function setOneLinerWasmParser(parser: OneLinerWasmParser | null | undefined): void {
  registerPreloadedWasmParser("oneliner", parser as never);
}

/** Returns the cached or pre-loaded OneLiner WebAssembly GLR parser. */
export function getOneLinerWasmParser(): OneLinerWasmParser {
  return getOrLoadLanguageWasmParser("oneliner", import.meta.url, createWasmParserSync);
}

/** Parses OneLiner JSON via `parser.wasm` without `JSON.parse` or `SyntaxNode`. */
export function parseOneLinerJsonValue(jsonText: string): Record<string, unknown> {
  const tree = getOneLinerWasmParser().parse(jsonText);
  const { value } = parseJsonFromLinearCst(tree);
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Parses OneLiner DXT lines via `parser.wasm` and zero-allocation linear CST. */
export function parseOneLinerLinearLines(source: string): LinearCstLine[] {
  const tree = getOneLinerWasmParser().parse(source);
  return collectLinearLines(tree);
}

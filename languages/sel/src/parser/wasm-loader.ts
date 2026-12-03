// SPDX-License-Identifier: AGPL-3.0-or-later

import { collectLinearLines, parseJsonFromLinearCst, type LinearCstLine } from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type SelWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/** Resolves the filesystem path or URL to `@modelscript/sel/parser.wasm`. */
export function getSelWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "sel");
}

/** Instantiates the native `sel` WebAssembly GLR parser asynchronously. */
export async function createSelWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getSelWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("sel", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated SEL WebAssembly GLR parser. */
export function setSelWasmParser(parser: SelWasmParser | null | undefined): void {
  registerPreloadedWasmParser("sel", parser as never);
}

/** Returns the cached or pre-loaded SEL WebAssembly GLR parser. */
export function getSelWasmParser(): SelWasmParser {
  return getOrLoadLanguageWasmParser("sel", import.meta.url, createWasmParserSync);
}

/** Parses SEL JSON database via `parser.wasm` without `JSON.parse` or `SyntaxNode`. */
export function parseSelJsonValue(jsonText: string): Record<string, unknown> {
  const tree = getSelWasmParser().parse(jsonText);
  const { value, errors } = parseJsonFromLinearCst(tree);
  if (errors.length > 0 && value === undefined) {
    throw new Error(errors[0]?.message ?? "Invalid SEL JSON");
  }
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Parses SEL ASCII lines via `parser.wasm` and zero-allocation linear CST. */
export function parseSelLinearLines(source: string): LinearCstLine[] {
  const tree = getSelWasmParser().parse(source);
  return collectLinearLines(tree);
}

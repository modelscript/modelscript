// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseJsonFromLinearCst } from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type AllotropeWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/**
 * Resolves the filesystem path or URL to `@modelscript/allotrope/parser.wasm`.
 */
export function getAllotropeWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "allotrope");
}

/**
 * Instantiates the native `allotrope` WebAssembly GLR parser asynchronously.
 */
export async function createAllotropeWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getAllotropeWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("allotrope", res.parser as never, res.facade as never);
  return res;
}

/**
 * Registers a pre-instantiated Allotrope WebAssembly GLR parser.
 */
export function setAllotropeWasmParser(parser: AllotropeWasmParser | null | undefined): void {
  registerPreloadedWasmParser("allotrope", parser as never);
}

/**
 * Returns the cached or pre-loaded Allotrope WebAssembly GLR parser.
 */
export function getAllotropeWasmParser(): AllotropeWasmParser {
  return getOrLoadLanguageWasmParser("allotrope", import.meta.url, createWasmParserSync);
}

/**
 * Parses Allotrope Simple Model (ASM) JSON via the native `allotrope` WASM GLR parser
 * and zero-allocation linear CST evaluation.
 */
export function parseAllotropeJsonValue(
  jsonText: string,
  existingTree?: unknown,
): { value: Record<string, unknown>; errors: string[] } {
  const tree = existingTree ?? getAllotropeWasmParser().parse(jsonText);
  const { value, errors } = parseJsonFromLinearCst(tree);
  const errorMessages = errors.map((e) => e.message);
  if (errorMessages.length > 0 && value === undefined) {
    throw new Error(errorMessages[0] ?? "Invalid Allotrope ASM JSON syntax.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid Allotrope ASM JSON: root value must be a JSON object.");
  }
  return {
    value: value as Record<string, unknown>,
    errors: errorMessages,
  };
}

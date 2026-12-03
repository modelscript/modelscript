// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseJsonFromLinearCst } from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type OpticalWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/** Resolves the filesystem path or URL to `@modelscript/optical/parser.wasm`. */
export function getOpticalWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "optical");
}

/** Instantiates the native `optical` WebAssembly GLR parser asynchronously. */
export async function createOpticalWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getOpticalWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("optical", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated Optical WebAssembly GLR parser. */
export function setOpticalWasmParser(parser: OpticalWasmParser | null | undefined): void {
  registerPreloadedWasmParser("optical", parser as never);
}

/** Returns the cached or pre-loaded Optical WebAssembly GLR parser. */
export function getOpticalWasmParser(): OpticalWasmParser {
  return getOrLoadLanguageWasmParser("optical", import.meta.url, createWasmParserSync);
}

/** Parses OpenROADM / GNPy JSON via the native `optical` WebAssembly GLR parser without `JSON.parse` or `SyntaxNode`. */
export function parseOpticalJsonValue(jsonText: string): Record<string, unknown> {
  const parser = getOpticalWasmParser();
  const tree = parser.parse(jsonText);
  const { value } = parseJsonFromLinearCst(tree);
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

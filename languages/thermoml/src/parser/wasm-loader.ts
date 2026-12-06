// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { parseXmlWithWasmParser, type XmlDocument } from "@modelscript/dsl/xml";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type ThermoMLWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/**
 * Resolves the filesystem path or URL to `@modelscript/thermoml/parser.wasm`.
 */
export function getThermoMLWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "thermoml");
}

/**
 * Instantiates the native `thermoml` WASM GLR parser asynchronously (browser or Node.js).
 */
export async function createThermoMLWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getThermoMLWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("thermoml", res.parser as never, res.facade as never);
  return res;
}

/**
 * Registers a pre-instantiated ThermoML WebAssembly GLR parser.
 */
export function setThermoMLWasmParser(parser: ThermoMLWasmParser | null | undefined): void {
  registerPreloadedWasmParser("thermoml", parser as never);
}

/**
 * Returns the cached or pre-loaded ThermoML WebAssembly GLR parser, lazily loading `parser.wasm` in Node.js.
 */
export function getThermoMLWasmParser(): ThermoMLWasmParser {
  return getOrLoadLanguageWasmParser("thermoml", import.meta.url, createWasmParserSync);
}

/**
 * Parses ThermoML XML via the native WASM GLR parser (`<= 2 MB`),
 * falling back to `parseXmlSync` for > 2 MB files or detailed tag-mismatch diagnostics.
 */
export function parseThermoMLXmlDocument(
  xmlContent: string,
  existingTree?: { rootNode?: unknown } | null,
): XmlDocument {
  let parser: ThermoMLWasmParser | null = null;
  try {
    parser = getThermoMLWasmParser();
  } catch {
    parser = null;
  }
  return parseXmlWithWasmParser(xmlContent, parser as never, existingTree as never);
}

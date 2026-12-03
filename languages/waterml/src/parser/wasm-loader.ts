// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseJsonFromLinearCst } from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { parseXmlWithWasmParser, type XmlDocument } from "@modelscript/dsl/xml";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type WaterMlWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/** Resolves the filesystem path or URL to `@modelscript/waterml/parser.wasm`. */
export function getWaterMlWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "waterml");
}

/** Instantiates the native `waterml` WebAssembly GLR parser asynchronously. */
export async function createWaterMlWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getWaterMlWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("waterml", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated WaterML WebAssembly GLR parser. */
export function setWaterMlWasmParser(parser: WaterMlWasmParser | null | undefined): void {
  registerPreloadedWasmParser("waterml", parser as never);
}

/** Returns the cached or pre-loaded WaterML WebAssembly GLR parser. */
export function getWaterMlWasmParser(): WaterMlWasmParser {
  return getOrLoadLanguageWasmParser("waterml", import.meta.url, createWasmParserSync);
}

/** Parses WaterML 2.0 XML via the native `waterml` WebAssembly GLR parser. */
export function parseWaterMlXmlDocument(xmlContent: string): XmlDocument {
  let parser: WaterMlWasmParser | null = null;
  try {
    parser = getWaterMlWasmParser();
  } catch {
    parser = null;
  }
  return parseXmlWithWasmParser(xmlContent, parser as never);
}

/** Parses WaterML / USGS NWIS JSON via the native `waterml` WebAssembly GLR parser. */
export function parseWaterMlJsonValue(jsonText: string): Record<string, unknown> {
  const parser = getWaterMlWasmParser();
  const tree = parser.parse(jsonText);
  const { value } = parseJsonFromLinearCst(tree);
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseJsonFromLinearCst } from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { parseXmlWithWasmParser, type XmlDocument } from "@modelscript/dsl/xml";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type Dnp3WasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/** Resolves the filesystem path or URL to `@modelscript/dnp3/parser.wasm`. */
export function getDnp3WasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "dnp3");
}

/** Instantiates the native `dnp3` WebAssembly GLR parser asynchronously. */
export async function createDnp3WasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getDnp3WasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("dnp3", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated DNP3 WebAssembly GLR parser. */
export function setDnp3WasmParser(parser: Dnp3WasmParser | null | undefined): void {
  registerPreloadedWasmParser("dnp3", parser as never);
}

/** Returns the cached or pre-loaded DNP3 WebAssembly GLR parser. */
export function getDnp3WasmParser(): Dnp3WasmParser {
  return getOrLoadLanguageWasmParser("dnp3", import.meta.url, createWasmParserSync);
}

/** Parses DNP3 XML Device Profile via the native `dnp3` WebAssembly GLR parser. */
export function parseDnp3XmlDocument(xmlContent: string): XmlDocument {
  let parser: Dnp3WasmParser | null = null;
  try {
    parser = getDnp3WasmParser();
  } catch {
    parser = null;
  }
  return parseXmlWithWasmParser(xmlContent, parser as never);
}

/** Parses DNP3 JSON point configuration via the native `dnp3` WebAssembly GLR parser. */
export function parseDnp3JsonValue(jsonText: string): Record<string, unknown> {
  const parser = getDnp3WasmParser();
  const tree = parser.parse(jsonText);
  const { value } = parseJsonFromLinearCst(tree);
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

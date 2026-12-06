// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { parseXmlWithWasmParser, type XmlDocument } from "@modelscript/dsl/xml";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type PharmmlWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/**
 * Resolves the filesystem path or URL to `@modelscript/pharmml/parser.tables.bin`.
 */
export function getPharmmlWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "pharmml");
}

/**
 * Instantiates the native PharmML WebAssembly GLR parser asynchronously.
 */
export async function createPharmmlWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getPharmmlWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("pharmml", res.parser as never, res.facade as never);
  return res;
}

/**
 * Registers a pre-instantiated PharmML WebAssembly GLR parser.
 */
export function setPharmmlWasmParser(parser: PharmmlWasmParser | null | undefined): void {
  registerPreloadedWasmParser("pharmml", parser as never);
}

/**
 * Returns the cached or pre-loaded PharmML WebAssembly GLR parser.
 */
export function getPharmmlWasmParser(): PharmmlWasmParser {
  return getOrLoadLanguageWasmParser("pharmml", import.meta.url, createWasmParserSync);
}

/**
 * Parses PharmML XML via the native WebAssembly GLR parser, with XmlDocument fallback.
 */
export function parsePharmmlXmlDocument(xmlContent: string, existingTree?: { rootNode?: unknown } | null): XmlDocument {
  let parser: PharmmlWasmParser | null = null;
  try {
    parser = getPharmmlWasmParser();
  } catch {
    parser = null;
  }
  return parseXmlWithWasmParser(xmlContent, parser as never, existingTree as never);
}

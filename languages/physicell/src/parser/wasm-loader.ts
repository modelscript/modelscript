// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { parseXmlWithWasmParser, type XmlDocument } from "@modelscript/dsl/xml";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type PhysiCellWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/**
 * Resolves the filesystem path or URL to `@modelscript/physicell/parser.wasm`.
 */
export function getPhysicellWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "physicell");
}

/**
 * Instantiates the native `physicell` WebAssembly GLR parser asynchronously.
 */
export async function createPhysicellWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getPhysicellWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("physicell", res.parser as never, res.facade as never);
  return res;
}

/**
 * Registers a pre-instantiated PhysiCell WebAssembly GLR parser.
 */
export function setPhysicellWasmParser(parser: PhysiCellWasmParser | null | undefined): void {
  registerPreloadedWasmParser("physicell", parser as never);
}

/**
 * Returns the cached or pre-loaded PhysiCell WebAssembly GLR parser.
 */
export function getPhysicellWasmParser(): PhysiCellWasmParser {
  return getOrLoadLanguageWasmParser("physicell", import.meta.url, createWasmParserSync);
}

/**
 * Parses PhysiCell / MultiCellDS XML via the native WASM GLR parser, with `parseXmlSync` fallback.
 */
export function parsePhysicellXmlDocument(
  xmlContent: string,
  existingTree?: { rootNode?: unknown } | null,
): XmlDocument {
  let parser: PhysiCellWasmParser | null = null;
  try {
    parser = getPhysicellWasmParser();
  } catch {
    parser = null;
  }
  return parseXmlWithWasmParser(xmlContent, parser as never, existingTree as never);
}

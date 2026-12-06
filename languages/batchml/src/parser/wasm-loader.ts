// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { parseXmlWithWasmParser, type XmlDocument } from "@modelscript/dsl/xml";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type BatchmlWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/**
 * Resolves the filesystem path or URL to `@modelscript/batchml/parser.wasm`.
 */
export function getBatchmlWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "batchml");
}

/**
 * Instantiates the native `batchml` WASM GLR parser asynchronously (browser or Node.js).
 */
export async function createBatchmlWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getBatchmlWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("batchml", res.parser as never, res.facade as never);
  return res;
}

/**
 * Registers a pre-instantiated BatchML WebAssembly GLR parser.
 */
export function setBatchmlWasmParser(parser: BatchmlWasmParser | null | undefined): void {
  registerPreloadedWasmParser("batchml", parser as never);
}

/**
 * Returns the cached or pre-loaded BatchML WebAssembly GLR parser, lazily loading `parser.wasm` in Node.js.
 */
export function getBatchmlWasmParser(): BatchmlWasmParser {
  return getOrLoadLanguageWasmParser("batchml", import.meta.url, createWasmParserSync);
}

/**
 * Parses BatchML XML via the native WASM GLR parser (`<= 2 MB`),
 * falling back to `parseXmlSync` for > 2 MB files or detailed tag-mismatch diagnostics.
 */
export function parseBatchmlXmlDocument(xmlContent: string, existingTree?: { rootNode?: unknown } | null): XmlDocument {
  let parser: BatchmlWasmParser | null = null;
  try {
    parser = getBatchmlWasmParser();
  } catch {
    parser = null;
  }
  return parseXmlWithWasmParser(xmlContent, parser as never, existingTree as never);
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { parseXmlWithWasmParser, type XmlDocument } from "@modelscript/dsl/xml";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type DexpiWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/**
 * Resolves the filesystem path or URL to `@modelscript/dexpi/parser.wasm`.
 */
export function getDexpiWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "dexpi");
}

/**
 * Instantiates the native `dexpi` WASM GLR parser asynchronously (browser or Node.js).
 */
export async function createDexpiWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getDexpiWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("dexpi", res.parser as never, res.facade as never);
  return res;
}

/**
 * Registers a pre-instantiated DEXPI WebAssembly GLR parser.
 */
export function setDexpiWasmParser(parser: DexpiWasmParser | null | undefined): void {
  registerPreloadedWasmParser("dexpi", parser as never);
}

/**
 * Returns the cached or pre-loaded DEXPI WebAssembly GLR parser, lazily loading `parser.wasm` in Node.js.
 */
export function getDexpiWasmParser(): DexpiWasmParser {
  return getOrLoadLanguageWasmParser("dexpi", import.meta.url, createWasmParserSync);
}

/**
 * Parses DEXPI / Proteus XML via the native WASM GLR parser (`<= 2 MB`),
 * falling back to `parseXmlSync` for > 2 MB files or detailed tag-mismatch diagnostics.
 */
export function parseDexpiXmlDocument(xmlContent: string, existingTree?: { rootNode?: unknown } | null): XmlDocument {
  let parser: DexpiWasmParser | null = null;
  try {
    parser = getDexpiWasmParser();
  } catch {
    parser = null;
  }
  return parseXmlWithWasmParser(xmlContent, parser as never, existingTree as never);
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { parseXmlWithWasmParser, type XmlDocument } from "@modelscript/dsl/xml";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type SclWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/** Resolves the filesystem path or URL to `@modelscript/scl/parser.wasm`. */
export function getSclWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "scl");
}

/** Instantiates the native `scl` WebAssembly GLR parser asynchronously. */
export async function createSclWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getSclWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("scl", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated SCL WebAssembly GLR parser. */
export function setSclWasmParser(parser: SclWasmParser | null | undefined): void {
  registerPreloadedWasmParser("scl", parser as never);
}

/** Returns the cached or pre-loaded SCL WebAssembly GLR parser. */
export function getSclWasmParser(): SclWasmParser {
  return getOrLoadLanguageWasmParser("scl", import.meta.url, createWasmParserSync);
}

/** Parses IEC 61850 SCL XML via the native `scl` WebAssembly GLR parser. */
export function parseSclXmlDocument(xmlContent: string): XmlDocument {
  let parser: SclWasmParser | null = null;
  try {
    parser = getSclWasmParser();
  } catch {
    parser = null;
  }
  return parseXmlWithWasmParser(xmlContent, parser as never);
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { parseXmlWithWasmParser, type XmlDocument } from "@modelscript/dsl/xml";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type CgmesWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/** Resolves the filesystem path or URL to `@modelscript/cgmes/parser.wasm`. */
export function getCgmesWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "cgmes");
}

/** Instantiates the native `cgmes` WebAssembly GLR parser asynchronously. */
export async function createCgmesWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getCgmesWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("cgmes", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated CGMES WebAssembly GLR parser. */
export function setCgmesWasmParser(parser: CgmesWasmParser | null | undefined): void {
  registerPreloadedWasmParser("cgmes", parser as never);
}

/** Returns the cached or pre-loaded CGMES WebAssembly GLR parser. */
export function getCgmesWasmParser(): CgmesWasmParser {
  return getOrLoadLanguageWasmParser("cgmes", import.meta.url, createWasmParserSync);
}

/** Parses CGMES RDF/XML via the native `cgmes` WebAssembly GLR parser. */
export function parseCgmesXmlDocument(xmlContent: string): XmlDocument {
  let parser: CgmesWasmParser | null = null;
  try {
    parser = getCgmesWasmParser();
  } catch {
    parser = null;
  }
  return parseXmlWithWasmParser(xmlContent, parser as never);
}

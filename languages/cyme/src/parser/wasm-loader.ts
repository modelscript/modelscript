// SPDX-License-Identifier: AGPL-3.0-or-later

import { collectLinearLines, type LinearCstLine } from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { parseXmlWithWasmParser, type XmlDocument } from "@modelscript/dsl/xml";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type CymeWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/** Resolves the filesystem path or URL to `@modelscript/cyme/parser.wasm`. */
export function getCymeWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "cyme");
}

/** Instantiates the native `cyme` WebAssembly GLR parser asynchronously. */
export async function createCymeWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getCymeWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("cyme", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated CYME WebAssembly GLR parser. */
export function setCymeWasmParser(parser: CymeWasmParser | null | undefined): void {
  registerPreloadedWasmParser("cyme", parser as never);
}

/** Returns the cached or pre-loaded CYME WebAssembly GLR parser. */
export function getCymeWasmParser(): CymeWasmParser {
  return getOrLoadLanguageWasmParser("cyme", import.meta.url, createWasmParserSync);
}

/** Parses CYME `.sxst` XML via the native `cyme` WebAssembly GLR parser. */
export function parseCymeXmlDocument(xmlContent: string): XmlDocument {
  let parser: CymeWasmParser | null = null;
  try {
    parser = getCymeWasmParser();
  } catch {
    parser = null;
  }
  return parseXmlWithWasmParser(xmlContent, parser as never);
}

/** Parses CYME ASCII lines via `parser.wasm` and zero-allocation linear CST. */
export function parseCymeLinearLines(source: string): LinearCstLine[] {
  const tree = getCymeWasmParser().parse(source);
  return collectLinearLines(tree);
}

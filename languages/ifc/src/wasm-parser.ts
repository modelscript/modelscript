// SPDX-License-Identifier: AGPL-3.0-or-later

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { createWasmParserSync, type SyntaxNode, type Tree } from "@modelscript/ifc/parser";

export type IfcWasmParser = ReturnType<typeof createWasmParserSync>["parser"];
export type { Tree as IfcParseTree, SyntaxNode as IfcSyntaxNode };

/**
 * Returns the cached synchronous `@modelscript/ifc` WebAssembly GLR parser.
 */
export function getIfcWasmParser(): IfcWasmParser {
  return getOrLoadLanguageWasmParser("ifc", import.meta.url, createWasmParserSync);
}

/**
 * Parses an ISO 10303-21 IFC SPF string into a native WASM GLR concrete syntax tree (`Tree`).
 */
export function parseIfcCst(text: string): Tree | null {
  return getIfcWasmParser().parse(text);
}

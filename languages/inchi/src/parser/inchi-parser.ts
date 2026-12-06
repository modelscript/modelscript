// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/inchi — IUPAC InChI, SMARTS, and Reaction SMIRKS Parser.
 */

import type { InchiDocument } from "../types.js";
import { parseInchiText } from "./inchi-core.js";
import { getInchiWasmParser } from "./wasm-loader.js";

export * from "./inchi-core.js";

export function parseInchi(source: string, sourceFile?: string): InchiDocument {
  // Parse with native WASM GLR parser to validate CST availability
  try {
    const parser = getInchiWasmParser();
    const tree = parser.parse(source);
    if (tree && typeof (tree as { delete?: () => void }).delete === "function") {
      (tree as { delete: () => void }).delete();
    }
  } catch {
    // Allow fallback parsing if WASM tables are not loaded in an isolated context
  }

  return parseInchiText(source, sourceFile);
}

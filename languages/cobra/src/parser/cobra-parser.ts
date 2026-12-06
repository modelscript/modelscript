// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cobra — COBRA JSON & Escher Genome-Scale Metabolic Model Parser.
 */

import type { CobraDocument } from "../types.js";
import { parseCobraText } from "./cobra-core.js";
import { getCobraWasmParser } from "./wasm-loader.js";

export * from "./cobra-core.js";

export function parseCobra(source: string, sourceFile?: string): CobraDocument {
  // Parse with the native WASM GLR JSON parser to validate concrete syntax tree availability
  try {
    const parser = getCobraWasmParser();
    const tree = parser.parse(source);
    if (tree && typeof (tree as { delete?: () => void }).delete === "function") {
      (tree as { delete: () => void }).delete();
    }
  } catch {
    // Allow fallback parsing if WASM tables are not loaded in an isolated context
  }

  return parseCobraText(source, sourceFile);
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  collectLinearSyntaxErrors,
  createLinearCstView,
  forEachLinearLeaf,
  rawToCharOffset,
  readLinearFlags,
} from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";
import type { Doe2ParseError, Doe2Range } from "../types.js";

type Doe2WasmParser = ReturnType<typeof createWasmParserSync>["parser"];

const AST_FLAG_HAS_ERROR = 128;

export type BdlWasmTokenKind = "STRING" | "NUMBER" | "IDENT" | "EQ" | "LPAREN" | "RPAREN" | "COMMA" | "DOTDOT";

export interface BdlWasmToken {
  kind: BdlWasmTokenKind;
  value: string;
  line: number;
  col: number;
  startOffset: number;
  endOffset: number;
}

/** Resolves the filesystem path or URL to `@modelscript/doe2/parser.wasm`. */
export function getDoe2WasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "doe2");
}

/** Instantiates the native `doe2` WebAssembly GLR parser asynchronously. */
export async function createDoe2WasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getDoe2WasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("doe2", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated DOE-2 WebAssembly GLR parser. */
export function setDoe2WasmParser(parser: Doe2WasmParser | null | undefined): void {
  registerPreloadedWasmParser("doe2", parser as never);
}

/** Returns the cached or pre-loaded DOE-2 WebAssembly GLR parser. */
export function getDoe2WasmParser(): Doe2WasmParser {
  return getOrLoadLanguageWasmParser("doe2", import.meta.url, createWasmParserSync);
}

/**
 * Tokenizes DOE-2 BDL source strictly via `parser.wasm` and zero-allocation linear CST.
 */
export function tokenizeBdlViaWasm(text: string, parseErrors: Doe2ParseError[]): BdlWasmToken[] {
  const parser = getDoe2WasmParser();
  const tree = parser.parse(text);
  const view = createLinearCstView(tree);
  if (!view) return [];

  const tokens: BdlWasmToken[] = [];
  const lineStarts = view.lineStarts;

  forEachLinearLeaf(view, (_ptr, startOffset, endOffset, row, _typeName, rawText) => {
    const lineStartChar = rawToCharOffset(view, lineStarts[row] ?? 0);
    const col = Math.max(1, startOffset - lineStartChar + 1);

    let kind: BdlWasmTokenKind = "IDENT";
    let value = rawText;

    if (rawText === "..") kind = "DOTDOT";
    else if (rawText === "=") kind = "EQ";
    else if (rawText === "(") kind = "LPAREN";
    else if (rawText === ")") kind = "RPAREN";
    else if (rawText === ",") kind = "COMMA";
    else if (
      rawText.length >= 2 &&
      ((rawText.startsWith('"') && rawText.endsWith('"')) || (rawText.startsWith("'") && rawText.endsWith("'")))
    ) {
      kind = "STRING";
      value = rawText.slice(1, -1);
    } else if (/^[-+]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][-+]?[0-9]+)?$/.test(rawText)) {
      kind = "NUMBER";
    }

    tokens.push({ kind, value, line: row + 1, col, startOffset, endOffset });
  });

  const syntaxErrors = collectLinearSyntaxErrors(tree, 25);
  for (const e of syntaxErrors) {
    const range: Doe2Range = {
      startLine: e.startLine,
      startColumn: e.startColumn,
      endLine: e.endLine,
      endColumn: e.endColumn,
      startOffset: e.startOffset,
      endOffset: e.endOffset,
    };
    parseErrors.push({
      code: "DOE1001",
      message: `BDL syntax error: ${e.message}`,
      range,
    });
  }

  if (syntaxErrors.length === 0 && (readLinearFlags(view.mem32, view.rootPtr) & AST_FLAG_HAS_ERROR) !== 0) {
    parseErrors.push({
      code: "DOE1001",
      message: "BDL syntax error detected by WASM GLR parser.",
      range: {
        startLine: 1,
        startColumn: 1,
        endLine: 1,
        endColumn: Math.max(2, text.length + 1),
        startOffset: 0,
        endOffset: text.length,
      },
    });
  }

  return tokens;
}

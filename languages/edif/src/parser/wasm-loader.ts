// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  collectLinearSyntaxErrors,
  createLinearCstView,
  forEachLinearLeaf,
  rawOffsetToRow,
  rawToCharOffset,
  readLinearFlags,
} from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";
import type { EdifSpan, EdifSyntaxError } from "../types.js";
import type { EdifToken, EdifTokenKind } from "./edif-parser.js";

type EdifWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

const AST_FLAG_HAS_ERROR = 128;

/** Resolves the filesystem path or URL to `@modelscript/edif/parser.wasm`. */
export function getEdifWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "edif");
}

/** Instantiates the native `edif` WebAssembly GLR parser asynchronously. */
export async function createEdifWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getEdifWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("edif", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated EDIF WebAssembly GLR parser. */
export function setEdifWasmParser(parser: EdifWasmParser | null | undefined): void {
  registerPreloadedWasmParser("edif", parser as never);
}

/** Returns the cached or pre-loaded EDIF WebAssembly GLR parser. */
export function getEdifWasmParser(): EdifWasmParser {
  return getOrLoadLanguageWasmParser("edif", import.meta.url, createWasmParserSync);
}

function unescapeEdifString(raw: string): string {
  if (raw.length < 2 || raw[0] !== '"') return raw;
  const inner = raw.slice(1, -1);
  if (!inner.includes("\\")) return inner;
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]!;
    if (c === "\\" && i + 1 < inner.length) {
      out += inner[i + 1]!;
      i++;
    } else {
      out += c;
    }
  }
  return out;
}

/**
 * Tokenizes EDIF 2.0.0 input strictly via `parser.wasm` and zero-allocation linear CST.
 */
export function tokenizeEdifViaWasm(source: string): { tokens: EdifToken[]; errors: EdifSyntaxError[] } {
  const parser = getEdifWasmParser();
  const tree = parser.parse(source);
  const view = createLinearCstView(tree);
  if (!view) return { tokens: [], errors: [] };

  const tokens: EdifToken[] = [];
  const lineStarts = view.lineStarts;

  forEachLinearLeaf(view, (_ptr, startOffset, endOffset, row, _typeName, rawText) => {
    const lineStartChar = rawToCharOffset(view, lineStarts[row] ?? 0);
    const col = Math.max(1, startOffset - lineStartChar + 1);
    const endRaw = endOffset * view.encMult;
    const endRow = rawOffsetToRow(view, endRaw);
    const endLineStartChar = rawToCharOffset(view, lineStarts[endRow] ?? 0);
    const endCol = Math.max(col + 1, endOffset - endLineStartChar + 1);
    const span: EdifSpan = {
      startOffset,
      endOffset,
      line: row + 1,
      column: col,
      endLine: endRow + 1,
      endColumn: endCol,
    };

    let kind: EdifTokenKind = "ident";
    let value = rawText;

    if (rawText === "(") {
      kind = "lparen";
    } else if (rawText === ")") {
      kind = "rparen";
    } else if (rawText.startsWith('"') && rawText.endsWith('"') && rawText.length >= 2) {
      kind = "string";
      value = unescapeEdifString(rawText);
    } else if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(rawText)) {
      kind = "number";
    }

    tokens.push({ kind, value, span });
  });

  const errors: EdifSyntaxError[] = collectLinearSyntaxErrors(tree, 25).map((e) => ({
    message: e.message,
    span: {
      startOffset: e.startOffset,
      endOffset: e.endOffset,
      line: e.startLine,
      column: e.startColumn,
      endLine: e.endLine,
      endColumn: e.endColumn,
    },
  }));

  if (errors.length === 0 && (readLinearFlags(view.mem32, view.rootPtr) & AST_FLAG_HAS_ERROR) !== 0) {
    errors.push({
      message: "EDIF syntax error detected by WASM GLR parser.",
      span: {
        startOffset: 0,
        endOffset: source.length,
        line: 1,
        column: 1,
        endLine: 1,
        endColumn: Math.max(2, source.length + 1),
      },
    });
  }

  return { tokens, errors };
}

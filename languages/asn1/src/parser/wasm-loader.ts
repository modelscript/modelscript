// SPDX-License-Identifier: AGPL-3.0-or-later

import { createLinearCstView, forEachLinearLeaf, rawToCharOffset } from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type Asn1WasmParser = ReturnType<typeof createWasmParserSync>["parser"];

export type Asn1WasmTokenKind =
  | "IDENT"
  | "NUMBER"
  | "STRING"
  | "ASSIGN"
  | "RANGE"
  | "ELLIPSIS"
  | "LBRACE"
  | "RBRACE"
  | "LBRACKET"
  | "RBRACKET"
  | "LPAREN"
  | "RPAREN"
  | "COMMA"
  | "SEMI"
  | "EOF";

export interface Asn1WasmToken {
  kind: Asn1WasmTokenKind;
  text: string;
  line: number;
  column: number;
  offset: number;
  endOffset: number;
}

const SINGLE_PUNCT_MAP: Record<string, Asn1WasmTokenKind> = {
  "{": "LBRACE",
  "}": "RBRACE",
  "[": "LBRACKET",
  "]": "RBRACKET",
  "(": "LPAREN",
  ")": "RPAREN",
  ",": "COMMA",
  ";": "SEMI",
};

/** Resolves the filesystem path or URL to `@modelscript/asn1/parser.wasm`. */
export function getAsn1WasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "asn1");
}

/** Instantiates the native `asn1` WebAssembly GLR parser asynchronously. */
export async function createAsn1WasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getAsn1WasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("asn1", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated ASN.1 WebAssembly GLR parser. */
export function setAsn1WasmParser(parser: Asn1WasmParser | null | undefined): void {
  registerPreloadedWasmParser("asn1", parser as never);
}

/** Returns the cached or pre-loaded ASN.1 WebAssembly GLR parser. */
export function getAsn1WasmParser(): Asn1WasmParser {
  return getOrLoadLanguageWasmParser("asn1", import.meta.url, createWasmParserSync);
}

/**
 * Tokenizes an ASN.1 source module strictly via `parser.wasm` and zero-allocation
 * linear CST traversal (`forEachLinearLeaf`), preserving exact line/column/byte spans.
 */
export function tokenizeAsn1ViaWasm(source: string): { tokens: Asn1WasmToken[]; comments: string[] } {
  const parser = getAsn1WasmParser();
  const tree = parser.parse(source);
  const view = createLinearCstView(tree);

  const tokens: Asn1WasmToken[] = [];
  const comments: string[] = [];

  if (view) {
    const lineStarts = view.lineStarts;
    forEachLinearLeaf(view, (_ptr, startOffset, endOffset, row, _typeName, text) => {
      if (text.length === 0) return;
      if (text.startsWith("--") || text.startsWith("/*")) {
        comments.push(text);
        return;
      }

      const lineStartChar = rawToCharOffset(view, lineStarts[row] ?? 0);
      const line = row + 1;
      const column = Math.max(1, startOffset - lineStartChar + 1);

      let kind: Asn1WasmTokenKind | undefined;
      if (text === "::=") kind = "ASSIGN";
      else if (text === "...") kind = "ELLIPSIS";
      else if (text === "..") kind = "RANGE";
      else if (text.length === 1 && SINGLE_PUNCT_MAP[text] !== undefined) {
        kind = SINGLE_PUNCT_MAP[text];
      } else if (text.startsWith('"') || text.startsWith("'")) {
        kind = "STRING";
      } else if (/^-?\d/.test(text)) {
        kind = "NUMBER";
      } else if (/^[A-Za-z_]/.test(text)) {
        kind = "IDENT";
      }

      if (kind) {
        tokens.push({
          kind,
          text,
          line,
          column,
          offset: startOffset,
          endOffset,
        });
      }
    });

    const lastRow = Math.max(0, lineStarts.length - 1);
    const lastLineStart = rawToCharOffset(view, lineStarts[lastRow] ?? 0);
    const eofCol = Math.max(1, source.length - lastLineStart + 1);
    tokens.push({
      kind: "EOF",
      text: "",
      line: lastRow + 1,
      column: eofCol,
      offset: source.length,
      endOffset: source.length,
    });
  } else {
    tokens.push({ kind: "EOF", text: "", line: 1, column: 1, offset: 0, endOffset: 0 });
  }

  return { tokens, comments };
}

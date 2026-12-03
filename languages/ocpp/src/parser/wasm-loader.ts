// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  createLinearCstView,
  forEachLinearLeaf,
  parseJsonFromLinearCst,
  rawOffsetToRow,
  rawToCharOffset,
  type LinearJsonValue,
} from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type OcppWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/** Resolves the filesystem path or URL to `@modelscript/ocpp/parser.wasm`. */
export function getOcppWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "ocpp");
}

/** Instantiates the native `ocpp` WebAssembly GLR parser asynchronously. */
export async function createOcppWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getOcppWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("ocpp", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated OCPP WebAssembly GLR parser. */
export function setOcppWasmParser(parser: OcppWasmParser | null | undefined): void {
  registerPreloadedWasmParser("ocpp", parser as never);
}

/** Returns the cached or pre-loaded OCPP WebAssembly GLR parser. */
export function getOcppWasmParser(): OcppWasmParser {
  return getOrLoadLanguageWasmParser("ocpp", import.meta.url, createWasmParserSync);
}

/** Parses OCPP JSON via the native `ocpp` WebAssembly GLR parser without `JSON.parse` or `SyntaxNode`. */
export function parseOcppJsonValue(jsonText: string): LinearJsonValue | undefined {
  const parser = getOcppWasmParser();
  const tree = parser.parse(jsonText);
  const { value, errors } = parseJsonFromLinearCst(tree);
  if (errors.length > 0 && value === undefined) {
    throw new Error(errors[0]?.message ?? "Invalid OCPP JSON");
  }
  return value;
}

export interface WasmOcppLeafToken {
  kind: "ident" | "string" | "number" | "punct";
  value: string;
  line: number;
  col: number;
  endLine: number;
  endCol: number;
}

function unescapeQuotedString(raw: string): string {
  const inner = raw.slice(1, -1);
  if (!inner.includes("\\")) return inner;
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === "\\" && i + 1 < inner.length) {
      out += inner[i + 1]!;
      i++;
    } else {
      out += ch;
    }
  }
  return out;
}

/** Tokenizes declarative OCPP syntax via the native `ocpp` WASM parser and zero-allocation linear CST. */
export function tokenizeOcppViaWasm(text: string): WasmOcppLeafToken[] {
  const parser = getOcppWasmParser();
  const tree = parser.parse(text);
  const view = createLinearCstView(tree);
  if (!view) return [];

  const tokens: WasmOcppLeafToken[] = [];
  const lineStarts = view.lineStarts;

  forEachLinearLeaf(view, (_ptr, startOffset, endOffset, row, _typeName, rawText) => {
    const lineStartChar = rawToCharOffset(view, lineStarts[row] ?? 0);
    const col = Math.max(1, startOffset - lineStartChar + 1);
    const endRaw = endOffset * view.encMult;
    const endRow = rawOffsetToRow(view, endRaw);
    const endLineStartChar = rawToCharOffset(view, lineStarts[endRow] ?? 0);
    const endCol = Math.max(col + 1, endOffset - endLineStartChar + 1);

    let kind: WasmOcppLeafToken["kind"] = "ident";
    let value = rawText;

    if ((rawText.startsWith('"') && rawText.endsWith('"')) || (rawText.startsWith("'") && rawText.endsWith("'"))) {
      kind = "string";
      value = unescapeQuotedString(rawText);
    } else if (rawText.length === 1 && "{}[]:=,;".includes(rawText)) {
      kind = "punct";
    } else if (/^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(rawText)) {
      kind = "number";
    }

    tokens.push({
      kind,
      value,
      line: row + 1,
      col,
      endLine: endRow + 1,
      endCol,
    });
  });

  return tokens;
}

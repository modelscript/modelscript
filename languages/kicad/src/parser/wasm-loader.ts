// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  collectLinearSyntaxErrors,
  createLinearCstView,
  parseSExprFromLinearCst,
  readLinearFlags,
  type LinearSExprItem,
} from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";
import type { KiCadDiagnostic, SExprAtom, SExprList, SExprNode } from "../types.js";

type KiCadWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

const AST_FLAG_HAS_ERROR = 128;

/** Resolves the filesystem path or URL to `@modelscript/kicad/parser.wasm`. */
export function getKiCadWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "kicad");
}

/** Instantiates the native `kicad` WebAssembly GLR parser asynchronously. */
export async function createKiCadWasmParser(
  wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer,
  options?: { tablesBlob?: string | Uint8Array | ArrayBuffer },
) {
  const target = wasmUrlOrBytes ?? getKiCadWasmPath();
  const res = await createWasmParser(
    target as Parameters<typeof createWasmParser>[0],
    options as Parameters<typeof createWasmParser>[1],
  );
  registerPreloadedWasmParser("kicad", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated KiCad WebAssembly GLR parser. */
export function setKiCadWasmParser(parser: KiCadWasmParser | null | undefined): void {
  registerPreloadedWasmParser("kicad", parser as never);
}

/** Returns the cached or pre-loaded KiCad WebAssembly GLR parser. */
export function getKiCadWasmParser(): KiCadWasmParser {
  return getOrLoadLanguageWasmParser("kicad", import.meta.url, createWasmParserSync);
}

function unescapeKiCadString(raw: string): string {
  if (raw.length < 2 || raw[0] !== '"') return raw;
  const inner = raw.slice(1, -1);
  if (!inner.includes("\\")) return inner;
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]!;
    if (c === "\\" && i + 1 < inner.length) {
      const next = inner[i + 1]!;
      if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else out += next;
      i++;
    } else {
      out += c;
    }
  }
  return out;
}

function convertLinearSExprItem(item: LinearSExprItem): SExprNode {
  if (item.kind === "list") {
    return {
      kind: "list",
      head: item.head,
      items: item.items.map(convertLinearSExprItem),
      span: { startOffset: item.startOffset, endOffset: item.endOffset },
    };
  }
  const isQuoted =
    item.tokenType === "StringLiteral" ||
    (item.rawText.length >= 2 && item.rawText.startsWith('"') && item.rawText.endsWith('"'));
  const atom: SExprAtom = {
    kind: "atom",
    value: isQuoted ? unescapeKiCadString(item.rawText) : item.rawText,
    quoted: isQuoted,
    span: { startOffset: item.startOffset, endOffset: item.endOffset },
  };
  return atom;
}

function findFallbackSExprErrorSpan(source: string): { startOffset: number; endOffset: number } {
  const openParens: number[] = [];
  let inString = false;
  let stringStart = -1;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (inString) {
      if (ch === "\\") {
        i++;
      } else if (ch === '"') {
        inString = false;
        stringStart = -1;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      stringStart = i;
    } else if (ch === "(") {
      openParens.push(i);
    } else if (ch === ")") {
      if (openParens.length === 0) {
        return { startOffset: i, endOffset: Math.min(source.length, i + 1) };
      }
      openParens.pop();
    }
  }

  if (inString && stringStart >= 0) {
    return { startOffset: stringStart, endOffset: Math.min(source.length, stringStart + 1) };
  }

  if (openParens.length > 0) {
    const firstUnclosed = openParens[0]!;
    return { startOffset: firstUnclosed, endOffset: Math.min(source.length, firstUnclosed + 1) };
  }

  let endNonWs = source.length - 1;
  while (endNonWs >= 0 && /\s/.test(source[endNonWs]!)) endNonWs--;
  if (endNonWs >= 0) {
    const prevNl = source.lastIndexOf("\n", endNonWs);
    let lineStart = prevNl + 1;
    while (lineStart <= endNonWs && (source[lineStart] === " " || source[lineStart] === "\t")) {
      lineStart++;
    }
    return { startOffset: lineStart, endOffset: endNonWs + 1 };
  }

  return { startOffset: 0, endOffset: Math.min(1, source.length) };
}

/**
 * Parses KiCad S-expressions strictly via `parser.wasm` and zero-allocation linear memory CST.
 */
export function parseKiCadSExprViaWasm(source: string): { roots: SExprList[]; diagnostics: KiCadDiagnostic[] } {
  const parser = getKiCadWasmParser();
  const tree = parser.parse(source);
  const { roots: rawRoots, errors } = parseSExprFromLinearCst(tree);

  const diagnostics: KiCadDiagnostic[] = errors.map((e) => ({
    code: "K1001",
    severity: "error",
    message: e.message,
    span: { startOffset: e.startOffset, endOffset: e.endOffset },
  }));

  if (diagnostics.length === 0) {
    const view = createLinearCstView(tree);
    if (view && (readLinearFlags(view.mem32, view.rootPtr) & AST_FLAG_HAS_ERROR) !== 0) {
      const syntaxErrors = collectLinearSyntaxErrors(tree, 25);
      if (syntaxErrors.length > 0) {
        for (const e of syntaxErrors) {
          diagnostics.push({
            code: "K1001",
            severity: "error",
            message: e.message,
            span: { startOffset: e.startOffset, endOffset: e.endOffset },
          });
        }
      } else {
        diagnostics.push({
          code: "K1001",
          severity: "error",
          message: "Syntax error in KiCad S-expression.",
          span: findFallbackSExprErrorSpan(source),
        });
      }
    }
  }

  const roots: SExprList[] = [];
  for (const r of rawRoots) {
    if (r.kind === "list") {
      roots.push(convertLinearSExprItem(r) as SExprList);
    }
  }
  return { roots, diagnostics };
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  collectLinearLines,
  collectLinearSyntaxErrors,
  createLinearCstView,
  rawToCharOffset,
  type LinearCstLine,
} from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";
import type { AtoDiagnostic } from "../types.js";

type AtopileWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

export interface AtopileWasmLine {
  line: LinearCstLine;
  lineStart: number;
  lineEnd: number;
  indent: number;
}

/** Resolves the filesystem path or URL to `@modelscript/atopile/parser.wasm`. */
export function getAtopileWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "atopile");
}

/** Instantiates the native `atopile` WebAssembly GLR parser asynchronously. */
export async function createAtopileWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getAtopileWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("atopile", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated Atopile WebAssembly GLR parser. */
export function setAtopileWasmParser(parser: AtopileWasmParser | null | undefined): void {
  registerPreloadedWasmParser("atopile", parser as never);
}

/** Returns the cached or pre-loaded Atopile WebAssembly GLR parser. */
export function getAtopileWasmParser(): AtopileWasmParser {
  return getOrLoadLanguageWasmParser("atopile", import.meta.url, createWasmParserSync);
}

/**
 * Parses `.ato` source via `parser.wasm` and zero-allocation linear CST,
 * returning non-empty lines with exact character indentation and line spans.
 */
export function parseAtopileLinesViaWasm(source: string): {
  lines: AtopileWasmLine[];
  diagnostics: AtoDiagnostic[];
} {
  const parser = getAtopileWasmParser();
  const tree = parser.parse(source);
  const view = createLinearCstView(tree);
  if (!view) return { lines: [], diagnostics: [] };

  const rawLines = collectLinearLines(tree);
  const lines: AtopileWasmLine[] = [];
  for (const line of rawLines) {
    if (line.tokens.length === 0) continue;
    const lineStart = rawToCharOffset(view, view.lineStarts[line.row] ?? 0);
    const firstTok = line.tokens[0]!;
    const lastTok = line.tokens[line.tokens.length - 1]!;
    lines.push({
      line,
      lineStart,
      lineEnd: lastTok.endOffset,
      indent: Math.max(0, firstTok.startOffset - lineStart),
    });
  }

  const diagnostics: AtoDiagnostic[] = collectLinearSyntaxErrors(tree, 25).map((e) => ({
    code: "A1001",
    severity: "error",
    message: e.message,
    span: { startOffset: e.startOffset, endOffset: e.endOffset, line: e.startLine },
  }));

  return { lines, diagnostics };
}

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
import { createRequire } from "node:module";
import type {
  createWasmParser as CreateWasmParserFn,
  createWasmParserSync as CreateWasmParserSyncFn,
} from "../../src-gen/bindings.js";
import type { ZenerDiagnostic } from "../types.js";

type ZenerWasmParser = ReturnType<typeof CreateWasmParserSyncFn>["parser"];

const require = createRequire(import.meta.url);

function loadSyncBindings(): { createWasmParserSync: typeof CreateWasmParserSyncFn } {
  return require("../../src-gen/bindings.js") as { createWasmParserSync: typeof CreateWasmParserSyncFn };
}

export interface ZenerWasmLine {
  line: LinearCstLine;
  lineStart: number;
  lineEnd: number;
  indent: number;
}

/** Resolves the filesystem path or URL to `@modelscript/zener/parser.wasm`. */
export function getZenerWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "zener");
}

/** Instantiates the native `zener` WebAssembly GLR parser asynchronously. */
export async function createZenerWasmParser(
  wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer,
): ReturnType<typeof CreateWasmParserFn> {
  const { createWasmParser } = (await import("../../src-gen/bindings.js")) as {
    createWasmParser: typeof CreateWasmParserFn;
  };
  const target = wasmUrlOrBytes ?? getZenerWasmPath();
  const res = await createWasmParser(target as Parameters<typeof CreateWasmParserFn>[0]);
  registerPreloadedWasmParser("zener", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated Zener WebAssembly GLR parser. */
export function setZenerWasmParser(parser: ZenerWasmParser | null | undefined): void {
  registerPreloadedWasmParser("zener", parser as never);
}

/** Returns the cached or pre-loaded Zener WebAssembly GLR parser. */
export function getZenerWasmParser(): ZenerWasmParser {
  const { createWasmParserSync } = loadSyncBindings();
  return getOrLoadLanguageWasmParser("zener", import.meta.url, createWasmParserSync);
}

/**
 * Parses `.zen` source via `parser.wasm` and zero-allocation linear CST,
 * returning non-empty lines with exact character indentation and line spans.
 */
export function parseZenerLinesViaWasm(source: string): {
  lines: ZenerWasmLine[];
  diagnostics: ZenerDiagnostic[];
} {
  const parser = getZenerWasmParser();
  const tree = parser.parse(source);
  const view = createLinearCstView(tree);
  if (!view) return { lines: [], diagnostics: [] };

  const rawLines = collectLinearLines(tree);
  const lines: ZenerWasmLine[] = [];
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

  const diagnostics: ZenerDiagnostic[] = collectLinearSyntaxErrors(tree, 25).map((e) => ({
    code: "Z1001",
    severity: "error",
    message: e.message,
    span: { startOffset: e.startOffset, endOffset: e.endOffset, line: e.startLine },
  }));

  return { lines, diagnostics };
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import { createLinearCstView, rawToCharOffset } from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type Nmea0183WasmParser = ReturnType<typeof createWasmParserSync>["parser"];

export interface Nmea0183SourceLine {
  lineNum: number;
  rawLine: string;
  lineStart: number;
  lineEnd: number;
}

/** Resolves the filesystem path or URL to `@modelscript/nmea0183/parser.wasm`. */
export function getNmea0183WasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "nmea0183");
}

/** Instantiates the native `nmea0183` WebAssembly GLR parser asynchronously. */
export async function createNmea0183WasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getNmea0183WasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("nmea0183", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated NMEA 0183 WebAssembly GLR parser. */
export function setNmea0183WasmParser(parser: Nmea0183WasmParser | null | undefined): void {
  registerPreloadedWasmParser("nmea0183", parser as never);
}

/** Returns the cached or pre-loaded NMEA 0183 WebAssembly GLR parser. */
export function getNmea0183WasmParser(): Nmea0183WasmParser {
  return getOrLoadLanguageWasmParser("nmea0183", import.meta.url, createWasmParserSync);
}

/**
 * Parses an NMEA 0183 telemetry stream strictly via `parser.wasm` and zero-allocation
 * linear CST, extracting physical lines with exact UTF-16 source spans.
 */
export function extractNmea0183LinesViaWasm(source: string): Nmea0183SourceLine[] {
  const parser = getNmea0183WasmParser();
  const tree = parser.parse(source);
  const view = createLinearCstView(tree);
  if (!view) return [];

  const lineStarts = view.lineStarts;
  const lines: Nmea0183SourceLine[] = [];

  for (let row = 0; row < lineStarts.length; row++) {
    const lineStart = rawToCharOffset(view, lineStarts[row] ?? 0);
    let lineEnd =
      row + 1 < lineStarts.length
        ? Math.max(lineStart, rawToCharOffset(view, lineStarts[row + 1]!) - 1)
        : view.sourceCode.length;
    if (lineEnd > lineStart && view.sourceCode.charCodeAt(lineEnd - 1) === 13) {
      lineEnd--;
    }
    lines.push({
      lineNum: row + 1,
      rawLine: view.sourceCode.slice(lineStart, lineEnd),
      lineStart,
      lineEnd,
    });
  }

  return lines;
}

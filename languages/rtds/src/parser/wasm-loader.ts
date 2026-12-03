// SPDX-License-Identifier: AGPL-3.0-or-later

import { collectLinearLines, type LinearCstLine } from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

type RtdsWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/** Resolves the filesystem path or URL to `@modelscript/rtds/parser.wasm`. */
export function getRtdsWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "rtds");
}

/** Instantiates the native `rtds` WebAssembly GLR parser asynchronously. */
export async function createRtdsWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getRtdsWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("rtds", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated RTDS WebAssembly GLR parser. */
export function setRtdsWasmParser(parser: RtdsWasmParser | null | undefined): void {
  registerPreloadedWasmParser("rtds", parser as never);
}

/** Returns the cached or pre-loaded RTDS WebAssembly GLR parser. */
export function getRtdsWasmParser(): RtdsWasmParser {
  return getOrLoadLanguageWasmParser("rtds", import.meta.url, createWasmParserSync);
}

/** Parses RTDS draft lines via `parser.wasm` and zero-allocation linear CST. */
export function parseRtdsLinearLines(source: string): LinearCstLine[] {
  const tree = getRtdsWasmParser().parse(source);
  return collectLinearLines(tree);
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";

export type LammpsWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/**
 * Resolves the filesystem path or URL to `@modelscript/lammps/parser.tables.bin`.
 */
export function getLammpsWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "lammps");
}

/**
 * Instantiates the native LAMMPS WebAssembly GLR parser asynchronously.
 */
export async function createLammpsWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getLammpsWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("lammps", res.parser as never, res.facade as never);
  return res;
}

/**
 * Instantiates the native LAMMPS WebAssembly GLR parser synchronously in Node.js.
 */
export function createLammpsWasmParserSync(wasmPathOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmPathOrBytes ?? getLammpsWasmPath();
  const res = createWasmParserSync(target);
  registerPreloadedWasmParser("lammps", res.parser as never, res.facade as never);
  return res;
}

/**
 * Registers a pre-instantiated LAMMPS WebAssembly GLR parser.
 */
export function setLammpsWasmParser(parser: LammpsWasmParser | null | undefined): void {
  registerPreloadedWasmParser("lammps", parser as never);
}

/**
 * Returns the cached or pre-loaded LAMMPS WebAssembly GLR parser.
 */
export function getLammpsWasmParser(): LammpsWasmParser {
  return getOrLoadLanguageWasmParser("lammps", import.meta.url, createWasmParserSync);
}

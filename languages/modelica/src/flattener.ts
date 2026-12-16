// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Modelica Query Flattener (TypeScript Arena Flattener).
 *
 * Coordinates Salsa QueryDB / SymbolIndex resolution with direct linear-memory
 * `DAEBuilder` lowering (`ts` canonical pipeline; legacy `wasm`/`hybrid`/`diff`
 * backend flags route cleanly to TS, and opt-in `msx` CLI uses `@modelscript/compiler`).
 */

export { ModelicaFlattener as ArenaQueryFlattener } from "./flattener/class-flattener.js";
export * from "./flattener/index.js";

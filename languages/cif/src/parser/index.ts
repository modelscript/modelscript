// SPDX-License-Identifier: AGPL-3.0-or-later

export { parseCif } from "./cif-parser.js";
export {
  createCifWasmParser,
  getCifWasmParser,
  getCifWasmPath,
  parseCifViaWasm,
  setCifWasmParser,
} from "./wasm-loader.js";

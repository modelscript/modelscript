// SPDX-License-Identifier: AGPL-3.0-or-later

export { parseHec1Deck, type ParseHec1Options } from "./deck-parser.js";
export {
  createHec1WasmParser,
  extractHec1LinesViaWasm,
  getHec1WasmParser,
  getHec1WasmPath,
  setHec1WasmParser,
} from "./wasm-loader.js";

// SPDX-License-Identifier: AGPL-3.0-or-later

export {
  buildIgesFile,
  formatHollerith,
  formatIgesLine,
  parseHollerith,
  parseIges,
  parseIgesInt,
  parseIgesNumber,
  splitIgesRecordFields,
  type IgesBuildOptions,
  type IgesBuilderEntityInput,
} from "./iges-parser.js";
export {
  createIgesWasmParser,
  extractIgesLinesViaWasm,
  getIgesWasmParser,
  getIgesWasmPath,
  setIgesWasmParser,
} from "./wasm-loader.js";

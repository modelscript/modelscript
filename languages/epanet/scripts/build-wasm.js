// SPDX-License-Identifier: AGPL-3.0-or-later

import { fileURLToPath } from "node:url";
import { runLanguageWasmBuild } from "../../../scripts/build/build-language-wasm.js";

runLanguageWasmBuild({
  langName: "epanet",
  dir: fileURLToPath(new URL("..", import.meta.url)),
  entryFile: "assembly/ggm_kernel.ts",
  outWasmFile: "dist/ggm_kernel.wasm",
  binaryTsFile: "src/solver/wasm-binary.ts",
  base64ConstName: "EPANET_GGM_WASM_BASE64",
  binaryGetterName: "getEpanetGgmWasmBinary",
  description: "Pre-compiled WebAssembly binary payload for EPANET Sparse LDL^T GGM Kernel.",
});

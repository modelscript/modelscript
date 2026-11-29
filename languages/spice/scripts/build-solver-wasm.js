// SPDX-License-Identifier: AGPL-3.0-or-later

import { fileURLToPath } from "node:url";
import { runLanguageWasmBuild } from "../../../scripts/build/build-language-wasm.js";

const spiceDir = fileURLToPath(new URL("..", import.meta.url));

runLanguageWasmBuild({
  langName: "spice-solver",
  dir: spiceDir,
  entryFile: "assembly/spice_mna.ts",
  outWasmFile: "dist/spice-solver.wasm",
  binaryTsFile: "src/solvers/spice-solver-wasm-binary.ts",
  base64ConstName: "SPICE_SOLVER_WASM_BASE64",
  binaryGetterName: "getSpiceSolverWasmBinary",
  description: "Pre-compiled WebAssembly binary payload for SPICE MNA + .OP/.AC/.TRAN Solver Kernel.",
});

// SPDX-License-Identifier: AGPL-3.0-or-later

import { fileURLToPath } from "node:url";
import { runLanguageWasmBuild } from "../../../scripts/build/build-language-wasm.js";

const cDir = fileURLToPath(new URL("..", import.meta.url));

runLanguageWasmBuild({
  langName: "c",
  dir: cDir,
  entryFile: "assembly/c-vm.ts",
  outWasmFile: "dist/c-vm.wasm",
  binaryTsFile: "src/codegen/c-vm-binary.ts",
  base64ConstName: "C_VM_WASM_BASE64",
  binaryGetterName: "getCVmWasmBytes",
  description: "Pre-compiled WebAssembly C11 Linear-Memory Virtual Machine Kernel (c-vm.wasm).",
});

// SPDX-License-Identifier: AGPL-3.0-or-later

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  findNativeWasmOpt,
  getAscOptFlags,
  getWasmOptFlag,
  resolveOptProfile,
} from "../../../scripts/build/build-language-parser.js";
import { generateCoreRuntimeFiles } from "../dist/codegen/parser/core-runtime.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pkgDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(pkgDir, "../..");

const outWasm = path.join(pkgDir, "dist", "core-runtime.wasm");
const stagingDir = path.join(pkgDir, "build", "core-runtime");

fs.rmSync(stagingDir, { recursive: true, force: true });
fs.mkdirSync(stagingDir, { recursive: true });
fs.mkdirSync(path.dirname(outWasm), { recursive: true });

const files = generateCoreRuntimeFiles();
for (const file of files) {
  const dest = path.join(stagingDir, file.filename);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, file.content, "utf-8");
}

const optProfile = resolveOptProfile(process.argv, process.env);
const ascPath = path.resolve(repoRoot, "node_modules/.bin", process.platform === "win32" ? "asc.cmd" : "asc");
const nativeWasmOpt = findNativeWasmOpt(process.env);
const wasmOptFlag = getWasmOptFlag(optProfile);
const entryTs = path.join(stagingDir, "core-entry.ts");

const args = [
  entryTs,
  "-o",
  outWasm,
  "--exportRuntime",
  "--enable",
  "threads",
  "--enable",
  "simd",
  "--runtime",
  "stub",
  ...(nativeWasmOpt && wasmOptFlag ? [] : getAscOptFlags(optProfile)),
];

const t0 = Date.now();
execFileSync(ascPath, args, { stdio: "inherit" });
if (nativeWasmOpt && wasmOptFlag) {
  const optArgs = ["--enable-threads", "--enable-simd", wasmOptFlag, outWasm, "-o", outWasm];
  const res = spawnSync(nativeWasmOpt, optArgs, { stdio: "inherit" });
  if (res.status !== 0) {
    throw new Error(`wasm-opt failed with exit code ${res.status}`);
  }
}

const bytes = fs.statSync(outWasm).size;
console.log(
  `[dsl] Built core-runtime.wasm (${(bytes / 1024).toFixed(1)} KB, opt=${optProfile}) in ${((Date.now() - t0) / 1000).toFixed(2)}s`,
);

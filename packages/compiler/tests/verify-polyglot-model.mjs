// SPDX-License-Identifier: AGPL-3.0-or-later
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

const pkgDir = path.resolve(import.meta.dirname, "..");
const srcPath = path.join(pkgDir, "tests", "polyglot-model-test.ms");
const outWasm = path.join(pkgDir, "dist", "polyglot-model-test.wasm");

execFileSync(
  "node",
  [
    path.join(pkgDir, "host", "run-wasm.mjs"),
    path.join(pkgDir, "dist", "msx.wasm"),
    srcPath,
    "--lib",
    "-o",
    outWasm,
  ],
  { stdio: "inherit" },
);

const bytes = fs.readFileSync(outWasm);
const mod = await WebAssembly.compile(bytes);
const noop = () => 0;
const instance = await WebAssembly.instantiate(mod, {
  env: {
    host_print: noop,
    host_eprint: noop,
    host_read_file: () => -1,
    host_write_file: () => 0,
    host_arg_count: () => 0,
    host_arg_get: () => 0,
    host_list_dir: () => -1,
    host_exec: () => -1,
    host_exit: noop,
  },
});

const ex = instance.exports;
assert.equal(ex.test_polyglot_composition(), 0, "MsModel + Modelica Plant polyglot composition & solve");
assert.equal(ex.test_array_preserving_hil(), 0, "Array-preserving simplify & C99 HIL codegen");

console.log("OK: MsModel + Modelica polyglot composition & array-preserving HIL verified!");

// SPDX-License-Identifier: AGPL-3.0-or-later
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

const pkgDir = path.resolve(import.meta.dirname, "..");
const srcPath = path.join(pkgDir, "tests", "dae-advanced-test.ms");
const outWasm = path.join(pkgDir, "dist", "dae-advanced-test.wasm");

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
assert.equal(ex.test_eval_hc4_stl(), 0);
assert.equal(ex.test_radau_mor_twin_uq_pi(), 0);

console.log("OK: all 8 advanced modules (eval-fn, hc4, stl, rodas4p, mor, ukf, uq, buckingham-pi) verified!");

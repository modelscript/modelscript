// SPDX-License-Identifier: AGPL-3.0-or-later
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

const pkgDir = path.resolve(import.meta.dirname, "..");
const srcPath = path.join(pkgDir, "tests", "modelica-bench-test.ms");
const outWasm = path.join(pkgDir, "dist", "modelica-bench-test.wasm");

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
assert.equal(ex.test_extended_modelica(), 0, "extended Modelica (import/short-type/inner-outer/stream/algorithm)");

const t0 = performance.now();
const nVars = ex.test_archetype_cache_ladder();
const elapsedMs = performance.now() - t0;
assert.ok(nVars >= 192 && nVars < 10000, `expected >= 192 vars from 64-cell ladder, got ${nVars}`);

console.log(
  `OK: Modelica extended features & archetype cache ladder verified (${nVars} vars flattened in ${elapsedMs.toFixed(2)} ms)`,
);

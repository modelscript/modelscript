// SPDX-License-Identifier: AGPL-3.0-or-later
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

const pkgDir = path.resolve(import.meta.dirname, "..");
const srcPath = path.join(pkgDir, "tests", "modelica-flattener-test.ms");
const outWasm = path.join(pkgDir, "dist", "modelica-flattener-test.wasm");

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
assert.equal(ex.test_modelica_rc_circuit(), 0, "RC circuit flatten + connect + simulate");
assert.equal(ex.test_redeclare_and_evaluate(), 0, "redeclare/replaceable + Evaluate=true");
assert.equal(ex.test_array_modes(), 0, "array-preserving vs scalarize modes");
assert.equal(ex.test_incremental_fmu_hil(), 0, "incremental Salsa + dbComposeInto + FMU + HIL");

console.log("OK: all Modelica flattener tests passed (RC circuit sim, redeclare+Evaluate, array preserve/scalarize, incremental+FMU+HIL)!");

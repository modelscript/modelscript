// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");
const outWasm = path.join(pkgDir, "dist/tmp_scicomp_ml_nn.wasm");

execFileSync("./dist/ms", ["tests/scicomp-ml-nn.ms", "-o", outWasm], {
  cwd: pkgDir,
  stdio: "inherit",
});

const mod = await WebAssembly.compile(fs.readFileSync(outWasm));
const inst = await WebAssembly.instantiate(mod, {
  env: {
    host_print() {},
    host_eprint() {},
    host_read_file() { return -1; },
    host_write_file() { return 0; },
    host_arg_count() { return 0; },
    host_arg_get() { return 0; },
    host_exit() {},
  },
});

const rc = inst.exports.runSciCompMlTest();
fs.unlinkSync(outWasm);
assert.equal(rc, 0, `runSciCompMlTest failed with code ${rc}`);
console.log("OK: all SciComp / ML / NN / TensorGraph / CSV stdlib tests passed (rc=0)");

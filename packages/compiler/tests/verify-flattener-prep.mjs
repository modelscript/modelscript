// SPDX-License-Identifier: AGPL-3.0-or-later
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

const pkgDir = path.resolve(import.meta.dirname, "..");
const srcPath = path.join(pkgDir, "tests", "flattener-prep-test.ms");
const outWasm = path.join(pkgDir, "dist", "flattener-prep-test.wasm");

execFileSync(
  "node",
  [
    path.join(pkgDir, "host", "run-wasm.mjs"),
    path.join(pkgDir, "dist", "msx.wasm"),
    srcPath,
    "--import-memory",
    "--lib",
    "--heap-base=0x40000",
    "-o",
    outWasm,
  ],
  { stdio: "inherit" },
);

const bytes = fs.readFileSync(outWasm);
const mod = await WebAssembly.compile(bytes);

// Verify custom "name" section exists and contains our exported function names
const nameSections = WebAssembly.Module.customSections(mod, "name");
assert.equal(nameSections.length, 1, "expected 1 WASM 'name' custom section");
const nameBytes = Buffer.from(nameSections[0]);
assert.ok(nameBytes.includes(Buffer.from("test_hashmap_u64")), "name section missing test_hashmap_u64");
assert.ok(nameBytes.includes(Buffer.from("test_chunked_vec")), "name section missing test_chunked_vec");
assert.ok(nameBytes.includes(Buffer.from("test_interner_and_bulk_mem")), "name section missing test_interner_and_bulk_mem");

// Verify --lib --import-memory: imports env.memory, does not export memory
const imports = WebAssembly.Module.imports(mod);
assert.ok(
  imports.some((im) => im.module === "env" && im.name === "memory" && im.kind === "memory"),
  "expected env.memory import",
);
const exports = WebAssembly.Module.exports(mod);
assert.ok(!exports.some((ex) => ex.kind === "memory"), "did not expect memory export in --lib --import-memory mode");

// Instantiate with an unshared host WebAssembly.Memory (e.g. DAEBuilder's memory)
const hostMem = new WebAssembly.Memory({ initial: 32 });
const dv = new DataView(hostMem.buffer);
dv.setInt32(0x2000, 100, true); // Host data below --heap-base=0x40000

const noop = () => 0;
const instance = await WebAssembly.instantiate(mod, {
  env: {
    memory: hostMem,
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
assert.equal(ex.test_shared_host_mem(0x2000), 142);
assert.equal(new DataView(hostMem.buffer).getInt32(0x2004, true), 142);
assert.equal(ex.test_hashmap_u64(), 0);
assert.equal(ex.test_chunked_vec(), 0);
assert.equal(ex.test_interner_and_bulk_mem(), 0);
assert.equal(ex.test_diag_and_arena(), 0);
// Verify host memory below 0x40000 was untouched by arena allocations
assert.equal(new DataView(hostMem.buffer).getInt32(0x2000, true), 100);

console.log("OK: all flattener-prep features verified (import-memory, lib, heap-base, name section, bulk-mem, HashMapU64, SetU64, ChunkedVecU32, StringInterner, DiagBuf, arena stats)");

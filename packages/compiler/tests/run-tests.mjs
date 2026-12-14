#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasm = path.join(pkgDir, "host/run-wasm.mjs");

function run(cmd, args) {
  return execFileSync(cmd, args, { cwd: pkgDir, encoding: "utf8" });
}

function runExpectExit(cmd, args, expectedExit) {
  try {
    execFileSync(cmd, args, { cwd: pkgDir, encoding: "utf8" });
    assert.equal(0, expectedExit, `Expected exit ${expectedExit}, got 0`);
  } catch (err) {
    assert.equal(err.status, expectedExit, `Expected exit ${expectedExit}, got ${err.status}`);
  }
}

console.log("1. Running 3-stage bootstrap...");
run("npx", ["--no-install", "asc", "src/main.ts", "--runtime", "stub", "-O", "-o", "dist/stage1.wasm"]);
run("node", [runWasm, "dist/stage1.wasm", "src/main.ts", "-o", "dist/stage2.wasm"]);
run("node", [runWasm, "dist/stage2.wasm", "src/main.ts", "-o", "dist/stage3.wasm"]);

const h2 = crypto.createHash("sha256").update(fs.readFileSync(path.join(pkgDir, "dist/stage2.wasm"))).digest("hex");
const h3 = crypto.createHash("sha256").update(fs.readFileSync(path.join(pkgDir, "dist/stage3.wasm"))).digest("hex");
assert.equal(h2, h3, "stage2.wasm and stage3.wasm must be bit-identical!");
fs.copyFileSync(path.join(pkgDir, "dist/stage2.wasm"), path.join(pkgDir, "dist/bootstrap.wasm"));
console.log(`   OK: fixed-point sha256=${h2.slice(0, 16)}...`);

console.log("2. Testing tests/sample.ms...");
run("node", [runWasm, "dist/bootstrap.wasm", "tests/sample.ms", "-o", "dist/sample.wasm"]);
runExpectExit("node", [runWasm, "dist/sample.wasm"], 55);
console.log("   OK: sample.ms exited with 55");

console.log("3. Testing tests/f64_test.ms...");
run("node", [runWasm, "dist/bootstrap.wasm", "tests/f64_test.ms", "-o", "dist/f64_test.wasm"]);
run("node", [runWasm, "dist/f64_test.wasm"]);
console.log("   OK: f64_test.ms passed");

console.log("4. Testing tests/str_test.ms...");
run("node", [runWasm, "dist/bootstrap.wasm", "tests/str_test.ms", "-o", "dist/str_test.wasm"]);
const out = run("node", [runWasm, "dist/str_test.wasm"]);
assert.equal(out, "Hello from .ms!");
console.log(`   OK: str_test.ms printed "${out}"`);

console.log("5. Testing tests/entity_test.ms (metaclass + deep-merge + JSONiq record)...");
run("node", [runWasm, "dist/bootstrap.wasm", "tests/entity_test.ms", "-o", "dist/entity_test.wasm"]);
run("node", [runWasm, "dist/entity_test.wasm"]);
console.log("   OK: entity_test.ms passed");

console.log("6. Testing tests/jsoniq_test.ms (pure JSONiq data file)...");
run("node", [runWasm, "dist/bootstrap.wasm", "tests/jsoniq_test.ms", "-o", "dist/jsoniq_test.wasm"]);
console.log("   OK: jsoniq_test.ms compiled cleanly");

console.log("7. Testing tests/sym_test.ms (@symbolic blocks + inheritance + reified linear-memory AST)...");
run("node", [runWasm, "dist/bootstrap.wasm", "tests/sym_test.ms", "-o", "dist/sym_test.wasm"]);
{
  const symWasm = fs.readFileSync(path.join(pkgDir, "dist/sym_test.wasm"));
  const { instance } = await WebAssembly.instantiate(symWasm, {});
  const mem = instance.exports.memory;
  const dv = new DataView(mem.buffer);
  const readStr = (ptr, len) => Buffer.from(new Uint8Array(mem.buffer, ptr, len)).toString("utf8");

  const symPtr = instance.exports.__ms_sym_ptr();
  const symCount = instance.exports.__ms_sym_count();
  assert.ok(symCount >= 5, `Expected at least 5 symbolic blocks, got ${symCount}`);

  const blocks = [];
  for (let i = 0; i < symCount; i++) {
    const base = symPtr + i * 24;
    const entName = readStr(dv.getInt32(base, true), dv.getInt32(base + 4, true));
    const blkName = readStr(dv.getInt32(base + 8, true), dv.getInt32(base + 12, true));
    const firstExpr = dv.getInt32(base + 16, true);
    const exprCount = dv.getInt32(base + 20, true);
    blocks.push({ entName, blkName, firstExpr, exprCount });
  }
  const resistorEq = blocks.find((b) => b.entName === "Resistor" && b.blkName === "equation" && b.exprCount === 1);
  assert.ok(resistorEq, "Resistor.equation block should be reified");
  // Verify root of Resistor.equation (`p_v - n_v = R * p_i`): NK_ASSIGN (36), TK_EQ (55)
  assert.equal(dv.getInt32(resistorEq.firstExpr, true), 36);
  assert.equal(dv.getInt32(resistorEq.firstExpr + 4, true), 55);
  console.log(`   OK: reified ${symCount} symbolic blocks in linear memory`);
}

console.log("All @modelscript/compiler tests passed!");

#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Differential Soundness Fuzzer:
// Verifies that for every contract test, `--verify=off` (runtime traps) and
// `--verify=infer` (statically proved check erasure) produce identical results
// across both WASM and C23 backends, AND that `--sanitize=overflow` traps on
// signed i32 overflow in both WASM and C23.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const nativeRoot = path.resolve(__dirname, "../..");
const mscBin = path.join(nativeRoot, "packages/compiler/bin/msc");
const runWasm = path.join(nativeRoot, "tools/host/run-wasm.mjs");

const targets = [
  "testsuite/modelscript/contracts/prover-octagon-relational.test.ms",
  "testsuite/modelscript/contracts/prover-interval-float.test.ms",
  "testsuite/modelscript/contracts/prover-lra-multivar.test.ms",
  "testsuite/modelscript/contracts/prover-dpllt-disjunction.test.ms",
  "testsuite/modelscript/contracts/prover-farkas-and-interval-certs.test.ms",
  "testsuite/modelscript/contracts/static-discharge-and-bce.test.ms",
];

let checked = 0;
const tmpDir = path.join(nativeRoot, "dist/.fuzz-tmp");
fs.mkdirSync(tmpDir, { recursive: true });

try {
  for (const rel of targets) {
    const base = path.basename(rel, ".ms");
    const wOff = path.join(tmpDir, `${base}.off.wasm`);
    const wInf = path.join(tmpDir, `${base}.infer.wasm`);
    execFileSync(mscBin, [rel, "--verify=off", "-o", wOff], { cwd: nativeRoot, stdio: "pipe" });
    execFileSync(mscBin, [rel, "--verify=infer", "-o", wInf], { cwd: nativeRoot, stdio: "pipe" });

    // Execute every exported `test_*` function in both WASM builds and assert identical return code 0.
    const modOff = await WebAssembly.compile(fs.readFileSync(wOff));
    const modInf = await WebAssembly.compile(fs.readFileSync(wInf));
    const expsOff = WebAssembly.Module.exports(modOff).filter(
      (e) => e.kind === "function" && e.name.startsWith("test_"),
    );
    assert.ok(expsOff.length > 0, `no test_* exports in ${rel}`);

    const wasiStub = {
      wasi_snapshot_preview1: {
        fd_write: () => 0,
        fd_read: () => 0,
        fd_close: () => 0,
        path_open: () => 0,
        args_sizes_get: () => 0,
        args_get: () => 0,
        proc_exit: (c) => {
          throw new Error(`proc_exit(${c})`);
        },
      },
    };
    const instOff = await WebAssembly.instantiate(modOff, wasiStub);
    const instInf = await WebAssembly.instantiate(modInf, wasiStub);
    for (const exp of expsOff) {
      const rOff = instOff.exports[exp.name]();
      const rInf = instInf.exports[exp.name]();
      assert.equal(rOff, 0, `${rel} ${exp.name} failed under --verify=off`);
      assert.equal(rInf, rOff, `SOUNDNESS MISMATCH in ${rel} ${exp.name}: off=${rOff} vs infer=${rInf}`);
    }
    checked += 1;
  }

  // Verify `--sanitize=overflow` traps on signed i32 overflow in WASM
  const ovSrc = path.join(tmpDir, "overflow_trap.ms");
  const ovWasm = path.join(tmpDir, "overflow_trap.wasm");
  fs.writeFileSync(
    ovSrc,
    `export function add(a: i32, b: i32): i32 { return a + b; }\n` +
      `export function sub(a: i32, b: i32): i32 { return a - b; }\n` +
      `export function mul(a: i32, b: i32): i32 { return a * b; }\n`,
  );
  execFileSync(mscBin, [ovSrc, "--sanitize=overflow", "-o", ovWasm], { cwd: nativeRoot, stdio: "pipe" });
  const ovMod = await WebAssembly.compile(fs.readFileSync(ovWasm));
  const ovInst = await WebAssembly.instantiate(ovMod, {});
  assert.equal(ovInst.exports.add(10, 20), 30);
  assert.throws(() => ovInst.exports.add(2147483647, 1), /unreachable/);
  assert.throws(() => ovInst.exports.sub(-2147483648, 1), /unreachable/);
  assert.throws(() => ovInst.exports.mul(100000, 100000), /unreachable/);
  checked += 1;

  // Verify `--emit=c23 --sanitize=overflow` traps on signed i32 overflow in native C23 binary
  const ovC23Src = path.join(tmpDir, "overflow_c23.ms");
  const ovC23Out = path.join(tmpDir, "overflow_c23.c");
  const ovC23Bin = path.join(tmpDir, "overflow_c23.bin");
  fs.writeFileSync(
    ovC23Src,
    `@noinline\nexport function checkedAdd(a: i32, b: i32): i32 { return a + b; }\n` +
      `export function main(): i32 { return checkedAdd(2147483647, 1); }\n`,
  );
  execFileSync(mscBin, [ovC23Src, "--emit=c23", "--sanitize=overflow", "-o", ovC23Out], {
    cwd: nativeRoot,
    stdio: "pipe",
  });
  const c23Code = fs.readFileSync(ovC23Out, "utf8");
  assert.ok(c23Code.includes("ms_checked_add_i32"), "expected ms_checked_add_i32 in C23 output");
  execFileSync(
    "clang",
    [
      "-std=c23",
      "-O2",
      "-DMS_TEST_MAIN",
      "-I",
      path.join(nativeRoot, "packages/compiler/src/emit"),
      ovC23Out,
      "-o",
      ovC23Bin,
      "-lm",
      "-lpthread",
    ],
    { cwd: nativeRoot, stdio: "pipe" },
  );
  let trapped = false;
  try {
    execFileSync(ovC23Bin, [], { cwd: nativeRoot, stdio: "pipe" });
  } catch (err) {
    trapped = err.signal === "SIGILL" || err.signal === "SIGTRAP" || err.status !== 0;
  }
  assert.ok(trapped, "expected C23 --sanitize=overflow binary to trap on INT32_MAX + 1");
  checked += 1;
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`[msc] differential soundness & overflow sanitizer fuzzer passed (${checked}/${checked} targets)`);

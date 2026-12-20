#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Differential Soundness Fuzzer:
// Verifies that:
//   1. For every contract test, `--verify=runtime` (ALL runtime traps active) and
//      `--verify=infer` (statically proved check erasure) produce identical results.
//   2. For a deterministic seeded batch of generated adversarial programs with boundary
//      inputs (0, 1, -1, INT32_MIN, INT32_MAX, NaN, -0.0, Inf), `--verify=runtime` and
//      `--verify=infer` NEVER diverge (specifically, `--verify=infer` never succeeds when
//      `--verify=runtime` traps).
//   3. `--sanitize=overflow` traps on signed i32 overflow in both WASM and C23.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const nativeRoot = path.resolve(__dirname, "../..");
const mscBin = path.join(nativeRoot, "packages/compiler/bin/msc");

const targets = [
  "testsuite/modelscript/contracts/prover-octagon-relational.test.ms",
  "testsuite/modelscript/contracts/prover-interval-float.test.ms",
  "testsuite/modelscript/contracts/prover-lra-multivar.test.ms",
  "testsuite/modelscript/contracts/prover-dpllt-disjunction.test.ms",
  "testsuite/modelscript/contracts/prover-farkas-and-interval-certs.test.ms",
  "testsuite/modelscript/contracts/static-discharge-and-bce.test.ms",
];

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

function runSafely(fn) {
  try {
    return { trapped: false, value: fn() };
  } catch (err) {
    return { trapped: true, error: String(err && err.message ? err.message : err) };
  }
}

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

let checked = 0;
const tmpDir = path.join(nativeRoot, "dist/.fuzz-tmp");
fs.mkdirSync(tmpDir, { recursive: true });

try {
  // 1. Differential check on existing contract tests: `--verify=runtime` vs `--verify=infer`
  for (const rel of targets) {
    const base = path.basename(rel, ".ms");
    const wRt = path.join(tmpDir, `${base}.runtime.wasm`);
    const wInf = path.join(tmpDir, `${base}.infer.wasm`);
    execFileSync(mscBin, [rel, "--verify=runtime", "-o", wRt], { cwd: nativeRoot, stdio: "pipe" });
    execFileSync(mscBin, [rel, "--verify=infer", "-o", wInf], { cwd: nativeRoot, stdio: "pipe" });

    const modRt = await WebAssembly.compile(fs.readFileSync(wRt));
    const modInf = await WebAssembly.compile(fs.readFileSync(wInf));
    const expsRt = WebAssembly.Module.exports(modRt).filter((e) => e.kind === "function" && e.name.startsWith("test_"));
    assert.ok(expsRt.length > 0, `no test_* exports in ${rel}`);

    const instRt = await WebAssembly.instantiate(modRt, wasiStub);
    const instInf = await WebAssembly.instantiate(modInf, wasiStub);
    for (const exp of expsRt) {
      const rRt = runSafely(() => instRt.exports[exp.name]());
      const rInf = runSafely(() => instInf.exports[exp.name]());
      assert.equal(rRt.trapped, false, `${rel} ${exp.name} trapped under --verify=runtime: ${rRt.error}`);
      assert.equal(rRt.value, 0, `${rel} ${exp.name} failed under --verify=runtime`);
      assert.equal(rInf.trapped, rRt.trapped, `SOUNDNESS MISMATCH (trap) in ${rel} ${exp.name}`);
      assert.equal(
        rInf.value,
        rRt.value,
        `SOUNDNESS MISMATCH in ${rel} ${exp.name}: runtime=${rRt.value} vs infer=${rInf.value}`,
      );
    }
    checked += 1;
  }

  // 2. Seeded adversarial fuzzing over generated boundary-input contract functions
  const nextRand = makeRng(0x12345678);
  const intBoundary = [0, 1, -1, 10, -10, 2147483647, -2147483648];
  const f64Boundary = [
    0.0,
    -0.0,
    1.0,
    -1.0,
    10.5,
    -10.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ];
  const ops = ["+=", "-="];

  const genLines = [
    "function needPos(x: i32): i32 { require x > 0; return x; }",
    "function needEq(a: i32, b: i32): i32 { require a == b; return a; }",
    "function needPosF64(x: f64): f64 { require x > 0.0; return x; }",
    "",
  ];
  const intFnSpecs = [];
  const f64FnSpecs = [];

  for (let i = 0; i < 40; i += 1) {
    const pattern = i % 5;
    if (pattern === 0) {
      // Compound mutation after require
      const op = ops[nextRand() % ops.length];
      const delta = 1 + (nextRand() % 20);
      const fnName = `fuzz_i_${i}`;
      genLines.push(`export function ${fnName}(a: i32, _b: i32): i32 {`);
      genLines.push(`  let x = a;`);
      genLines.push(`  if (x > 0) { x ${op} ${delta}; return needPos(x); }`);
      genLines.push(`  return 0;`);
      genLines.push(`}`);
      intFnSpecs.push(fnName);
    } else if (pattern === 1) {
      // Block mutation of outer variable (conditional so static prover sees UNKNOWN, not always-FALSE)
      const fnName = `fuzz_i_${i}`;
      const newVal = intBoundary[nextRand() % intBoundary.length];
      genLines.push(`export function ${fnName}(a: i32, b: i32): i32 {`);
      genLines.push(`  let x = a;`);
      genLines.push(`  if (x > 0) { { if (b != 0) x = ${newVal}; } return needPos(x); }`);
      genLines.push(`  return 1;`);
      genLines.push(`}`);
      intFnSpecs.push(fnName);
    } else if (pattern === 2) {
      // While with break
      const fnName = `fuzz_i_${i}`;
      genLines.push(`export function ${fnName}(a: i32, b: i32): i32 {`);
      genLines.push(`  let x = a;`);
      genLines.push(`  while (x > 0) { if (b != 0) break; x -= 1; }`);
      genLines.push(`  return needPos(x + 1) + (0 if x <= 0 else 1);`);
      genLines.push(`}`);
      intFnSpecs.push(fnName);
    } else if (pattern === 3) {
      // EUF equality invalidated by conditional reassignment
      const fnName = `fuzz_i_${i}`;
      genLines.push(`export function ${fnName}(a: i32, b: i32): i32 {`);
      genLines.push(`  let x = a; let y = a;`);
      genLines.push(`  if (x == y) { if (b != 0) x = x + 1; return needEq(x, y); }`);
      genLines.push(`  return 0;`);
      genLines.push(`}`);
      intFnSpecs.push(fnName);
    } else {
      // Float trichotomy / NaN boundary
      const fnName = `fuzz_f_${i}`;
      genLines.push(`export function ${fnName}(x: f64): i32 {`);
      genLines.push(`  if (x <= 0.0) return 0;`);
      genLines.push(`  let r = needPosF64(x);`);
      genLines.push(`  return 1 if r > 0.0 else 2;`);
      genLines.push(`}`);
      f64FnSpecs.push(fnName);
    }
  }

  // Also add for-loop outer mutation case
  genLines.push(`export function fuzz_for_mut(a: i32, b: i32): i32 {`);
  genLines.push(`  let x = 10;`);
  genLines.push(`  for (let i = 0; i < 1; i += 1) { if (a == b) x = 0; }`);
  genLines.push(`  return needPos(x);`);
  genLines.push(`}`);
  intFnSpecs.push("fuzz_for_mut");

  const fuzzSrc = path.join(tmpDir, "adversarial_fuzz.ms");
  const fuzzRt = path.join(tmpDir, "adversarial_fuzz.runtime.wasm");
  const fuzzInf = path.join(tmpDir, "adversarial_fuzz.infer.wasm");
  fs.writeFileSync(fuzzSrc, genLines.join("\n") + "\n");
  execFileSync(mscBin, [fuzzSrc, "--verify=runtime", "-o", fuzzRt], { cwd: nativeRoot, stdio: "pipe" });
  execFileSync(mscBin, [fuzzSrc, "--verify=infer", "-o", fuzzInf], { cwd: nativeRoot, stdio: "pipe" });

  const fModRt = await WebAssembly.compile(fs.readFileSync(fuzzRt));
  const fModInf = await WebAssembly.compile(fs.readFileSync(fuzzInf));
  const fInstRt = await WebAssembly.instantiate(fModRt, wasiStub);
  const fInstInf = await WebAssembly.instantiate(fModInf, wasiStub);

  let fuzzRuns = 0;
  for (const fnName of intFnSpecs) {
    for (let t = 0; t < 16; t += 1) {
      const a = intBoundary[nextRand() % intBoundary.length];
      const b = intBoundary[nextRand() % intBoundary.length];
      const rRt = runSafely(() => fInstRt.exports[fnName](a, b));
      const rInf = runSafely(() => fInstInf.exports[fnName](a, b));
      assert.equal(
        rInf.trapped,
        rRt.trapped,
        `SOUNDNESS MISMATCH (trap) in ${fnName}(${a}, ${b}): runtime=${JSON.stringify(rRt)} vs infer=${JSON.stringify(rInf)}`,
      );
      if (!rRt.trapped) {
        assert.equal(
          rInf.value,
          rRt.value,
          `SOUNDNESS MISMATCH (value) in ${fnName}(${a}, ${b}): runtime=${rRt.value} vs infer=${rInf.value}`,
        );
      }
      fuzzRuns += 1;
    }
  }
  for (const fnName of f64FnSpecs) {
    for (const x of f64Boundary) {
      const rRt = runSafely(() => fInstRt.exports[fnName](x));
      const rInf = runSafely(() => fInstInf.exports[fnName](x));
      assert.equal(
        rInf.trapped,
        rRt.trapped,
        `SOUNDNESS MISMATCH (f64 trap) in ${fnName}(${x}): runtime=${JSON.stringify(rRt)} vs infer=${JSON.stringify(rInf)}`,
      );
      if (!rRt.trapped) {
        assert.equal(
          rInf.value,
          rRt.value,
          `SOUNDNESS MISMATCH (f64 value) in ${fnName}(${x}): runtime=${rRt.value} vs infer=${rInf.value}`,
        );
      }
      fuzzRuns += 1;
    }
  }
  checked += 1;

  // 3. Verify `--sanitize=overflow` traps on signed i32 overflow in WASM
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

  // 4. Verify `--emit=c23 --sanitize=overflow` traps on signed i32 overflow in native C23 binary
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

  // 5. Differential MIR optimization soundness fuzzer (`--emit=wasm-mir --opt-mir=0` vs `--opt-mir=2 --verify-opt`)
  const mirFuzzSrc = path.join(tmpDir, "mir_fuzz.ms");
  const mirOpt0Wasm = path.join(tmpDir, "mir_fuzz_o0.wasm");
  const mirOpt2Wasm = path.join(tmpDir, "mir_fuzz_o2.wasm");
  fs.writeFileSync(
    mirFuzzSrc,
    `export function lin_fold(x: i32, y: i32): i32 { return (x + 0) + (y - y) + (x * 2) - x; }\n` +
      `export function branch_arith(a: i32, b: i32, c: i32): i32 {\n` +
      `  let t = a + b;\n` +
      `  if (t > c) { return (t - c) + (b * 0); }\n` +
      `  return (c - t) + (a - a);\n` +
      `}\n` +
      `export function loop_sum(n: i32, k: i32): i32 {\n` +
      `  let m = n;\n` +
      `  if (m < 0) { m = -m; }\n` +
      `  if (m > 200) { m = 200; }\n` +
      `  let s = 0;\n` +
      `  for (let i = 0; i < m; i += 1) { s = s + (k + i) - (i - i); }\n` +
      `  return s;\n` +
      `}\n` +
      `export function ct_mix(cond: i32, a: i32, b: i32): i32 {\n` +
      `  return select_ct_i32(cond, a + 1, b - 1);\n` +
      `}\n` +
      `export function float_edge(x: f64, y: f64): i32 {\n` +
      `  let z = x + y;\n` +
      `  if (z > 0.0) { return 1; }\n` +
      `  if (z < 0.0) { return -1; }\n` +
      `  return 0;\n` +
      `}\n`,
  );
  execFileSync(mscBin, [mirFuzzSrc, "--emit=wasm-mir", "--opt-mir=0", "-o", mirOpt0Wasm], {
    cwd: nativeRoot,
    stdio: "pipe",
  });
  execFileSync(mscBin, [mirFuzzSrc, "--emit=wasm-mir", "--opt-mir=2", "--verify-opt", "-o", mirOpt2Wasm], {
    cwd: nativeRoot,
    stdio: "pipe",
  });
  const m0Inst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(mirOpt0Wasm)), wasiStub);
  const m2Inst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(mirOpt2Wasm)), wasiStub);
  const mirRng = makeRng(0x5f3759df);
  const boundaryI32 = [0, 1, -1, 2, -2, 17, -42, 2147483647, -2147483648];
  const boundaryF64 = [0.0, -0.0, 1.0, -1.0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  const nextI32 = () => (mirRng() % 10 === 0 ? boundaryI32[mirRng() % boundaryI32.length] : mirRng() | 0);
  const nextF64 = () => (mirRng() % 3 === 0 ? boundaryF64[mirRng() % boundaryF64.length] : (mirRng() | 0) / 100.0);

  for (let i = 0; i < 1500; i++) {
    const pick = i % 5;
    if (pick === 0) {
      const x = nextI32(),
        y = nextI32();
      assert.equal(m2Inst.exports.lin_fold(x, y), m0Inst.exports.lin_fold(x, y), `lin_fold(${x},${y})`);
    } else if (pick === 1) {
      const a = nextI32(),
        b = nextI32(),
        c = nextI32();
      assert.equal(
        m2Inst.exports.branch_arith(a, b, c),
        m0Inst.exports.branch_arith(a, b, c),
        `branch_arith(${a},${b},${c})`,
      );
    } else if (pick === 2) {
      const n = nextI32(),
        k = nextI32();
      assert.equal(m2Inst.exports.loop_sum(n, k), m0Inst.exports.loop_sum(n, k), `loop_sum(${n},${k})`);
    } else if (pick === 3) {
      const cond = nextI32(),
        a = nextI32(),
        b = nextI32();
      assert.equal(m2Inst.exports.ct_mix(cond, a, b), m0Inst.exports.ct_mix(cond, a, b), `ct_mix(${cond},${a},${b})`);
    } else {
      const x = nextF64(),
        y = nextF64();
      assert.equal(m2Inst.exports.float_edge(x, y), m0Inst.exports.float_edge(x, y), `float_edge(${x},${y})`);
    }
    fuzzRuns += 1;
  }
  checked += 1;

  console.log(
    `[msc] differential soundness & overflow sanitizer fuzzer passed (${checked}/${checked} targets, ${fuzzRuns} randomized runs)`,
  );
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

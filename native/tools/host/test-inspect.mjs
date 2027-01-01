#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end host test for `msc inspect` (Track F unified introspector).
// Tests human-readable output, --json parsing, --fn=<name> filtering,
// --mir, --x64, --wgsl, --lean, and invalid-path / missing-path error exit codes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { cleanupDir, makeTempDir, nativeRoot } from "./lib/harness.mjs";

const mscWasm = process.env.MSC_WASM || path.join(nativeRoot, "dist/msc.wasm");
const runWasmScript = path.join(nativeRoot, "tools/host/run-wasm.mjs");
let tmpDir = "";

function runInspect(args, opts = {}) {
  if (process.env.MSC_BIN) {
    return spawnSync(process.env.MSC_BIN, ["inspect", ...args], {
      cwd: opts.cwd || nativeRoot,
      encoding: "utf8",
      timeout: opts.timeout || 60000,
      maxBuffer: 16 * 1024 * 1024,
    });
  }
  return spawnSync(process.execPath, [runWasmScript, mscWasm, "inspect", ...args], {
    cwd: opts.cwd || nativeRoot,
    encoding: "utf8",
    timeout: opts.timeout || 60000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function writeFixture() {
  const srcPath = path.join(tmpDir, "inspect_sample.ms");
  const src = [
    '@unit("m")',
    "export newtype Meters = f64;",
    "",
    "export struct Vec2 {",
    "  x: f64;",
    "  y: f64;",
    "}",
    "",
    "export function clamp(x: i32, lo: i32, hi: i32): i32 {",
    "  require lo <= hi;",
    "  ensure result >= lo;",
    "  if (x < lo) {",
    "    return lo;",
    "  }",
    "  if (x > hi) {",
    "    return hi;",
    "  }",
    "  return x;",
    "}",
    "",
    "export function sumLoop(n: i32): i32 {",
    "  require n >= 0;",
    "  let acc: i32 = 0;",
    "  let i: i32 = 0;",
    "  while (i < n) {",
    "    acc = acc + i;",
    "    i = i + 1;",
    "  }",
    "  return acc;",
    "}",
    "",
    "export function dotLeaf(a: i32, b: i32): i32 {",
    "  return a * b + 1;",
    "}",
    "",
    "export function main(): i32 {",
    "  let s = sumLoop(10);",
    "  let c = clamp(s, 0, 100);",
    "  return c + dotLeaf(2, 3);",
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(srcPath, src, "utf8");
  return path.relative(nativeRoot, srcPath);
}

function testHumanReadable(srcRel) {
  const res = runInspect([srcRel]);
  assert.equal(res.status, 0, `inspect failed (${res.status}):\n${res.stderr}\n${res.stdout}`);
  const out = res.stdout;
  assert.ok(out.includes("=== msc inspect:"), `missing header:\n${out}`);
  assert.ok(out.includes("[1] 6-Rung Memory Placement"), `missing memory section:\n${out}`);
  assert.ok(out.includes("Rung1(SROA/Stack)="), `missing rung totals:\n${out}`);
  assert.ok(out.includes("clamp"), `missing clamp fn:\n${out}`);
  assert.ok(out.includes("sumLoop"), `missing sumLoop fn:\n${out}`);
  assert.ok(out.includes("[2] Loop, Fusion & SIMD Remarks"), `missing remarks section:\n${out}`);
  assert.ok(out.includes("[blocker]") || out.includes("[inline]"), `expected at least one loop/inline remark:\n${out}`);
  assert.ok(out.includes("[3] Units & Contract Proofs"), `missing units/proofs section:\n${out}`);
  assert.ok(out.includes('@unit("m")'), `missing @unit("m"):\n${out}`);
  assert.ok(out.includes("Meters"), `missing Meters unit decl:\n${out}`);
  assert.ok(out.includes("req=1"), `missing require count for clamp/sumLoop:\n${out}`);
  console.log("ok: human-readable inspect output");
}

function testJsonMode(srcRel) {
  const res = runInspect([srcRel, "--json"]);
  assert.equal(res.status, 0, `inspect --json failed (${res.status}):\n${res.stderr}\n${res.stdout}`);
  const data = JSON.parse(res.stdout);
  assert.equal(data.file, srcRel);
  assert.ok(data.memory && data.memory.rungs, "missing memory.rungs");
  assert.ok(typeof data.memory.rungs.rung1_sroa_stack === "number", "rung1_sroa_stack should be number");
  assert.ok(Array.isArray(data.memory.functions) && data.memory.functions.length >= 3, "expected >=3 memory.functions");
  assert.ok(Array.isArray(data.remarks) && data.remarks.length > 0, "expected remarks array");
  assert.ok(Array.isArray(data.loops) && data.loops.length >= 3, "expected loops array");
  assert.ok(Array.isArray(data.units), "expected units array");
  assert.ok(
    data.units.some((u) => u.unit === "m"),
    `expected unit 'm' in ${JSON.stringify(data.units)}`,
  );
  assert.ok(Array.isArray(data.contracts), "expected contracts array");
  assert.ok(Array.isArray(data.proofs) && data.proofs.length >= 3, "expected proofs array");
  assert.ok(
    data.proofs.some((p) => p.requires >= 1),
    "expected contract require count in proofs",
  );
  assert.ok(data.dumps && typeof data.dumps === "object", "expected dumps object");
  console.log(
    `ok: --json schema (${data.memory.functions.length} fns, ${data.remarks.length} remarks, ${data.units.length} units)`,
  );
}

function testFnFilter(srcRel) {
  const res = runInspect([srcRel, "--fn=dotLeaf", "--json"]);
  assert.equal(res.status, 0, `inspect --fn=dotLeaf --json failed (${res.status}):\n${res.stderr}\n${res.stdout}`);
  const data = JSON.parse(res.stdout);
  assert.equal(data.fn, "dotLeaf");
  assert.ok(data.memory.functions.length === 1, `expected 1 function, got ${data.memory.functions.length}`);
  assert.ok(data.memory.functions[0].name.includes("dotLeaf"), `wrong fn: ${data.memory.functions[0].name}`);
  assert.ok(data.loops.length === 1 && data.loops[0].fn.includes("dotLeaf"), "loops not filtered");
  assert.ok(data.proofs.length === 1 && data.proofs[0].name.includes("dotLeaf"), "proofs not filtered");
  assert.ok(
    data.remarks.every((r) => r.fn.includes("dotLeaf")),
    "remarks not filtered",
  );
  console.log("ok: --fn=<name> filtering");
}

function testMirDump(srcRel) {
  const res = runInspect([srcRel, "--fn=dotLeaf", "--mir"]);
  assert.equal(res.status, 0, `inspect --mir failed (${res.status}):\n${res.stderr}\n${res.stdout}`);
  assert.ok(res.stdout.includes("[4] Lowered MIR (--mir)"), `missing MIR section:\n${res.stdout}`);
  assert.ok(res.stdout.includes('fn @"'), `missing fn header:\n${res.stdout}`);
  assert.ok(res.stdout.includes("dotLeaf"), `missing dotLeaf in MIR:\n${res.stdout}`);
  assert.ok(!res.stdout.includes('fn @"sumLoop"'), `sumLoop leaked into filtered MIR:\n${res.stdout}`);
  console.log("ok: --mir dump (filtered)");
}

function testX64Dump(srcRel) {
  const res = runInspect([srcRel, "--fn=dotLeaf", "--x64", "--json"]);
  assert.equal(res.status, 0, `inspect --x64 --json failed (${res.status}):\n${res.stderr}\n${res.stdout}`);
  const data = JSON.parse(res.stdout);
  assert.ok(
    typeof data.dumps.x64Bytes === "number" && data.dumps.x64Bytes > 0,
    `expected x64Bytes > 0, got ${data.dumps.x64Bytes}`,
  );
  assert.ok(
    typeof data.dumps.x64Preview === "string" && data.dumps.x64Preview.length > 0,
    "expected non-empty x64Preview",
  );
  console.log(`ok: --x64 dump (${data.dumps.x64Bytes} bytes)`);
}

function testWgslDump(srcRel) {
  const res = runInspect([srcRel, "--wgsl"]);
  assert.equal(res.status, 0, `inspect --wgsl failed (${res.status}):\n${res.stderr}\n${res.stdout}`);
  assert.ok(res.stdout.includes("[4] WGSL Output (--wgsl)"), `missing WGSL section:\n${res.stdout}`);
  assert.ok(
    res.stdout.includes("No GPU kernel function found."),
    `expected graceful non-kernel WGSL message:\n${res.stdout}`,
  );
  console.log("ok: --wgsl dump (non-kernel module)");
}

function testLeanDump() {
  const leanPath = path.join(tmpDir, "inspect_lean.ms");
  const leanSrc = [
    "export function clamp(x: i32, lo: i32, hi: i32): i32 {",
    "  require lo <= hi;",
    "  ensure result >= lo;",
    "  if (x < lo) { return lo; }",
    "  if (x > hi) { return hi; }",
    "  return x;",
    "}",
    "export function dotLeaf(a: i32, b: i32): i32 {",
    "  return a * b + 1;",
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(leanPath, leanSrc, "utf8");
  const leanRel = path.relative(nativeRoot, leanPath);
  const res = runInspect([leanRel, "--lean"]);
  assert.equal(res.status, 0, `inspect --lean failed (${res.status}):\n${res.stderr}\n${res.stdout}`);
  assert.ok(res.stdout.includes("[4] Lean 4 Output (--lean)"), `missing Lean section:\n${res.stdout}`);
  assert.ok(res.stdout.includes("namespace ModelScript"), `missing Lean namespace:\n${res.stdout}`);
  assert.ok(res.stdout.includes("end ModelScript"), `missing Lean end namespace:\n${res.stdout}`);
  console.log("ok: --lean dump");
}

function testErrors() {
  const missingArg = runInspect([]);
  assert.equal(missingArg.status, 1, `expected exit 1 for missing file arg, got ${missingArg.status}`);

  const badPath = runInspect(["does_not_exist_track_f.ms"]);
  assert.notEqual(badPath.status, 0, `expected non-zero exit for invalid path, got ${badPath.status}`);
  console.log(`ok: error exit codes (missing=1, invalid=${badPath.status})`);
}

function main() {
  tmpDir = makeTempDir("test-inspect");
  try {
    const srcRel = writeFixture();
    testHumanReadable(srcRel);
    testJsonMode(srcRel);
    testFnFilter(srcRel);
    testMirDump(srcRel);
    testX64Dump(srcRel);
    testWgslDump(srcRel);
    testLeanDump();
    testErrors();
    console.log("PASS: test-inspect.mjs");
  } finally {
    cleanupDir(tmpDir);
  }
}

main();

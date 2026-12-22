#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Smoke & benchmark verifier for `msc test --format=json`, default fast `elf-x64`
// backend vs opt-in `--backend=c23`, `--format=text` compatibility, and rich
// assertion diffs from `@modelscript/std/test/assert`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { nativeRoot } from "./run-wasm.mjs";

const args = process.argv.slice(2);
const compilerArg = args.find((a) => a.startsWith("--compiler="));
const compilerBin = compilerArg
  ? path.resolve(nativeRoot, compilerArg.slice("--compiler=".length))
  : path.join(nativeRoot, "dist", "msc_native");

if (!fs.existsSync(compilerBin)) {
  console.error(`Missing compiler binary: ${compilerBin}`);
  process.exit(1);
}

const sampleTests = [
  "testsuite/modelscript/operators/bin-expr-prec.test.ms",
  "testsuite/modelscript/operators/bitwise-ops.test.ms",
  "testsuite/modelscript/operators/casts.test.ms",
];

function runMscTest(extraArgs, label) {
  const t0 = performance.now();
  const res = spawnSync(compilerBin, ["test", ...extraArgs], {
    cwd: nativeRoot,
    encoding: "utf8",
    timeout: 120000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const wallMs = performance.now() - t0;
  if (res.error) {
    throw new Error(`${label} failed to spawn: ${res.error.message}`);
  }
  return { status: res.status ?? -1, stdout: res.stdout || "", stderr: res.stderr || "", wallMs };
}

function validateJsonReport(stdout, expectedPassed, expectedFailed, label) {
  let report;
  try {
    report = JSON.parse(stdout);
  } catch (err) {
    throw new Error(`${label} did not emit valid JSON: ${err.message}\nstdout:\n${stdout}`);
  }
  assert.ok(report && typeof report === "object", `${label}: root must be object`);
  assert.ok(report.summary && typeof report.summary === "object", `${label}: missing summary`);
  assert.equal(typeof report.summary.passed, "number", `${label}: summary.passed must be number`);
  assert.equal(typeof report.summary.failed, "number", `${label}: summary.failed must be number`);
  assert.equal(typeof report.summary.durationMs, "number", `${label}: summary.durationMs must be number`);
  assert.equal(report.summary.passed, expectedPassed, `${label}: summary.passed mismatch`);
  assert.equal(report.summary.failed, expectedFailed, `${label}: summary.failed mismatch`);
  assert.ok(report.summary.durationMs >= 0, `${label}: summary.durationMs must be >= 0`);

  assert.ok(Array.isArray(report.tests), `${label}: tests must be array`);
  assert.equal(report.tests.length, expectedPassed + expectedFailed, `${label}: tests.length mismatch`);
  for (const t of report.tests) {
    assert.equal(typeof t.file, "string", `${label}: test.file must be string`);
    assert.equal(typeof t.name, "string", `${label}: test.name must be string`);
    assert.equal(typeof t.passed, "boolean", `${label}: test.passed must be boolean`);
    assert.equal(typeof t.durationMs, "number", `${label}: test.durationMs must be number`);
    assert.equal(typeof t.exitCode, "number", `${label}: test.exitCode must be number`);
    assert.equal(typeof t.output, "string", `${label}: test.output must be string`);
    assert.ok(t.name.length > 0, `${label}: test.name must be non-empty`);
    assert.ok(t.durationMs >= 0, `${label}: test.durationMs must be >= 0`);
  }
  return report;
}

const tmpDir = path.join(nativeRoot, "dist", `.w12d-json-assert-${process.pid}`);
try {
  // 1. Default fast elf-x64 backend with --format=json
  const elfRes = runMscTest(["--format=json", ...sampleTests], "elf-x64 json");
  assert.equal(elfRes.status, 0, `elf-x64 json exited ${elfRes.status}\n${elfRes.stderr}\n${elfRes.stdout}`);
  const elfReport = validateJsonReport(elfRes.stdout, sampleTests.length, 0, "elf-x64 json");
  for (const t of elfReport.tests) {
    assert.equal(t.passed, true);
    assert.equal(t.exitCode, 0);
  }
  console.log(
    `PASS elf-x64 --format=json: ${elfReport.summary.passed}/${sampleTests.length} in ${elfReport.summary.durationMs}ms (wall ${elfRes.wallMs.toFixed(1)}ms)`,
  );

  // 2. Opt-in --backend=c23 with --format=json
  const c23Res = runMscTest(["--backend=c23", "--format=json", ...sampleTests], "c23 json");
  assert.equal(c23Res.status, 0, `c23 json exited ${c23Res.status}\n${c23Res.stderr}\n${c23Res.stdout}`);
  const c23Report = validateJsonReport(c23Res.stdout, sampleTests.length, 0, "c23 json");
  for (const t of c23Report.tests) {
    assert.equal(t.passed, true);
    assert.equal(t.exitCode, 0);
  }
  const speedup = c23Res.wallMs / Math.max(elfRes.wallMs, 1);
  console.log(
    `PASS c23 --format=json: ${c23Report.summary.passed}/${sampleTests.length} in ${c23Report.summary.durationMs}ms (wall ${c23Res.wallMs.toFixed(1)}ms, elf-x64 speedup ${speedup.toFixed(2)}x)`,
  );

  // 3. Default --format=text backward compatibility
  const textRes = runMscTest([sampleTests[0]], "text default");
  assert.equal(textRes.status, 0, `text default exited ${textRes.status}\n${textRes.stderr}`);
  assert.match(textRes.stdout, /\[msc test\] 1 passed, 0 failed, 0 skipped across 1 file\(s\)/);
  console.log(`PASS default --format=text: ${textRes.stdout.trim()}`);

  // 4. Invalid flag validation
  const badBackend = runMscTest(["--backend=bogus", sampleTests[0]], "bad backend");
  assert.notEqual(badBackend.status, 0, "expected non-zero exit for invalid --backend");
  const badFormat = runMscTest(["--format=bogus", sampleTests[0]], "bad format");
  assert.notEqual(badFormat.status, 0, "expected non-zero exit for invalid --format");
  console.log("PASS invalid --backend / --format rejected");

  // 5. Rich assertion diff capture via JSON output on a failing test
  fs.mkdirSync(tmpDir, { recursive: true });
  const failTestAbs = path.join(tmpDir, "assert-diff-fail.test.ms");
  const failTestRel = path.relative(nativeRoot, failTestAbs);
  fs.writeFileSync(
    failTestAbs,
    [
      "// SPDX-License-Identifier: AGPL-3.0-or-later",
      'import { arenaInit } from "@modelscript/std/mem/arena";',
      'import { String } from "@modelscript/std/text/string";',
      "import {",
      "  assertEqualBool,",
      "  assertEqualF64,",
      "  assertEqualI32,",
      "  assertEqualI64,",
      "  assertEqualString,",
      "  assertFalse,",
      "  assertNearF64,",
      "  assertTrue,",
      '} from "@modelscript/std/test/assert";',
      "",
      "export function test_rich_diffs(): i32 {",
      "  arenaInit(4);",
      "  let rc = 0;",
      "  if (assertTrue(false) != 0) rc = 1;",
      "  if (assertFalse(true) != 0) rc = 1;",
      "  if (assertEqualI32(7, 42) != 0) rc = 1;",
      "  if (assertEqualI64(-3 as i64, 99 as i64) != 0) rc = 1;",
      "  if (assertEqualF64(1.25, 2.5) != 0) rc = 1;",
      "  if (assertNearF64(1.0, 2.0, 0.1) != 0) rc = 1;",
      "  if (assertEqualBool(false, true) != 0) rc = 1;",
      '  if (assertEqualString(String.fromCString("got" as usize), String.fromCString("want" as usize)) != 0) rc = 1;',
      "  return rc;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );

  const failRes = runMscTest(["--format=json", failTestRel], "failing assert diffs");
  assert.equal(failRes.status, 1, `expected exit=1 for failing test, got ${failRes.status}`);
  const failReport = validateJsonReport(failRes.stdout, 0, 1, "failing assert diffs");
  const ft = failReport.tests[0];
  assert.equal(ft.passed, false);
  assert.equal(ft.exitCode, 1);
  assert.equal(ft.name, "assert-diff-fail");
  for (const needle of [
    "FAIL assertTrue: expected: true, actual: false",
    "FAIL assertFalse: expected: false, actual: true",
    "FAIL assertEqualI32: expected: 42, actual: 7",
    "FAIL assertEqualI64: expected: 99, actual: -3",
    "FAIL assertEqualF64: expected: 2.500000, actual: 1.250000",
    "FAIL assertNearF64: expected: 2.000000 (tol: 0.100000), actual: 1.000000, diff: 1.000000",
    "FAIL assertEqualBool: expected: true, actual: false",
    'FAIL assertEqualString: expected: "want", actual: "got"',
  ]) {
    assert.ok(ft.output.includes(needle), `Missing diff line ${JSON.stringify(needle)} in output:\n${ft.output}`);
  }
  console.log("PASS rich assertion diffs captured in JSON output");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

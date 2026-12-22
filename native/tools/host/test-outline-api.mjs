#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end host test for Wave 14B zero-drift CLI commands:
//   `msc outline <file.ms>`
//   `msc api list`
//   `msc api math`
//   `msc api @modelscript/std/coll`
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const nativeRoot = path.resolve(here, "../..");
const mscBin = process.env.MSC_BIN || path.join(nativeRoot, "dist/msc_native");
const tmpDir = path.join(nativeRoot, "dist/.tmp-outline-api-test");

function runMsc(args, opts = {}) {
  return spawnSync(mscBin, args, {
    cwd: opts.cwd || nativeRoot,
    input: opts.input,
    encoding: "utf8",
    timeout: opts.timeout || 60000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function testOutline() {
  const srcPath = path.join(tmpDir, "sample.ms");
  const srcRel = path.relative(nativeRoot, srcPath);

  const src = [
    "/// Physical length in meters.",
    "/// Second doc line should be omitted in compact outline.",
    '@unit("m")',
    "export newtype Meters = f64;",
    "",
    "/// 2D point record with invariant.",
    "export struct Point {",
    "  x: f64;",
    "  y: f64;",
    "  private secretTag: i32;",
    "",
    "  /// Computes squared norm.",
    "  normSq(): f64 {",
    "    let sx = this.x * this.x;",
    "    let sy = this.y * this.y;",
    "    let SECRET_BODY_MARKER_NORM = sx + sy;",
    "    return SECRET_BODY_MARKER_NORM;",
    "  }",
    "}",
    "",
    "/// Clamps a value into `[lo, hi]`.",
    "/// Extra detail line that outline strips.",
    "export function clamp(x: i32, lo: i32, hi: i32): i32 {",
    "  require lo <= hi;",
    "  ensure result >= lo;",
    "  let SECRET_BODY_MARKER_CLAMP = x;",
    "  if (SECRET_BODY_MARKER_CLAMP < lo) {",
    "    return lo;",
    "  }",
    "  if (SECRET_BODY_MARKER_CLAMP > hi) {",
    "    return hi;",
    "  }",
    "  return SECRET_BODY_MARKER_CLAMP;",
    "}",
    "",
    "export function parsePositive(raw: i32): i32 throws i32 {",
    "  let SECRET_BODY_MARKER_PARSE = raw * 2;",
    "  if (SECRET_BODY_MARKER_PARSE <= 0) {",
    "    throw 1;",
    "  }",
    "  return SECRET_BODY_MARKER_PARSE;",
    "}",
    "",
    "export enum Color { Red, Green, Blue }",
    "",
    "export interface Measurable {",
    "  measure(): f64;",
    "}",
    "",
    "function privateHelper(a: i32, b: i32): i32 {",
    "  let SECRET_HELPER_MARKER = a + b + 12345;",
    "  return SECRET_HELPER_MARKER * 2;",
    "}",
    "",
  ].join("\n");

  fs.writeFileSync(srcPath, src, "utf8");
  const rawBytes = Buffer.byteLength(src, "utf8");

  const res = runMsc(["outline", srcRel]);
  assert.equal(res.status, 0, `msc outline failed (${res.status}):\n${res.stderr}`);
  const out = res.stdout;
  const outBytes = Buffer.byteLength(out, "utf8");

  // Exported declarations, methods, doc first line, unit, throws, and contracts must appear.
  assert.ok(out.includes("export newtype Meters = f64"), `missing Meters:\n${out}`);
  assert.ok(out.includes('@unit("m")'), `missing @unit("m"):\n${out}`);
  assert.ok(out.includes("Physical length in meters."), `missing first doc line:\n${out}`);
  assert.ok(!out.includes("Second doc line"), `second doc line should be stripped:\n${out}`);
  assert.ok(out.includes("export struct Point"), `missing Point:\n${out}`);
  assert.ok(out.includes("normSq(): f64"), `missing normSq method:\n${out}`);
  assert.ok(!out.includes("secretTag"), `private field should be omitted:\n${out}`);
  assert.ok(out.includes("export function clamp(x: i32, lo: i32, hi: i32): i32"), `missing clamp:\n${out}`);
  assert.ok(out.includes("require lo <= hi"), `missing require contract:\n${out}`);
  assert.ok(out.includes("ensure result >= lo"), `missing ensure contract:\n${out}`);
  assert.ok(out.includes("throws i32"), `missing throws clause:\n${out}`);
  assert.ok(out.includes("export enum Color"), `missing enum Color:\n${out}`);
  assert.ok(out.includes("export interface Measurable"), `missing interface Measurable:\n${out}`);

  // Function bodies and non-exported helpers must be stripped.
  assert.ok(!out.includes("SECRET_BODY_MARKER_NORM"), `normSq body leaked:\n${out}`);
  assert.ok(!out.includes("SECRET_BODY_MARKER_CLAMP"), `clamp body leaked:\n${out}`);
  assert.ok(!out.includes("SECRET_BODY_MARKER_PARSE"), `parsePositive body leaked:\n${out}`);
  assert.ok(!out.includes("privateHelper"), `non-exported helper leaked:\n${out}`);
  assert.ok(!out.includes("SECRET_HELPER_MARKER"), `private helper body leaked:\n${out}`);

  const reductionPct = ((rawBytes - outBytes) / rawBytes) * 100;
  console.log(`ok: msc outline (${rawBytes}B -> ${outBytes}B, ${reductionPct.toFixed(1)}% smaller)`);
  assert.ok(
    outBytes <= rawBytes * 0.5,
    `expected >= 50% byte reduction for outline (got ${reductionPct.toFixed(1)}%, ${rawBytes}B -> ${outBytes}B)`,
  );
}

function testApiList() {
  const res = runMsc(["api", "list"]);
  assert.equal(res.status, 0, `msc api list failed (${res.status}):\n${res.stderr}`);
  const out = res.stdout;
  for (const ns of [
    "@modelscript/std/core",
    "@modelscript/std/coll",
    "@modelscript/std/math",
    "@modelscript/std/dae",
    "@modelscript/std/text",
    "@modelscript/std/domain/power",
  ]) {
    assert.ok(out.includes(ns), `missing namespace '${ns}' in api list:\n${out}`);
  }
  const count = out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("@modelscript/std/")).length;
  console.log(`ok: msc api list (${count} namespaces)`);
  assert.ok(count >= 40, `expected >= 40 std namespaces, got ${count}`);
}

function testApiMath() {
  const res = runMsc(["api", "math"]);
  assert.equal(res.status, 0, `msc api math failed (${res.status}):\n${res.stderr}`);
  const out = res.stdout;
  for (const sym of ["Complex", "Vec3", "Mat4", "sin", "cos", "sqrt"]) {
    assert.ok(out.includes(sym), `missing symbol '${sym}' in msc api math:\n${out.slice(0, 1200)}`);
  }
  assert.ok(!out.includes("return "), `msc api math must strip function bodies`);
  console.log(`ok: msc api math (${Buffer.byteLength(out, "utf8")}B)`);
}

function testApiColl() {
  const res = runMsc(["api", "@modelscript/std/coll"]);
  assert.equal(res.status, 0, `msc api @modelscript/std/coll failed (${res.status}):\n${res.stderr}`);
  const out = res.stdout;
  for (const sym of ["Vector", "HashMap", "Deque", "HashSet"]) {
    assert.ok(out.includes(sym), `missing symbol '${sym}' in msc api @modelscript/std/coll:\n${out.slice(0, 1200)}`);
  }
  assert.ok(!out.includes("return "), `msc api coll must strip function bodies`);
  console.log(`ok: msc api @modelscript/std/coll (${Buffer.byteLength(out, "utf8")}B)`);
}

function main() {
  assert.ok(fs.existsSync(mscBin), `missing msc binary: ${mscBin}`);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    testOutline();
    testApiList();
    testApiMath();
    testApiColl();
    console.log("ALL WAVE 14B OUTLINE & API TESTS PASSED");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();

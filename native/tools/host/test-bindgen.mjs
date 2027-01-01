#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end test for `msc bindgen` CLI.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const nativeRoot = path.resolve(__dirname, "../..");
const msc = path.join(nativeRoot, "packages/compiler/bin/msc");
const fixture = path.join(nativeRoot, "testsuite/modelscript/c-parity/bindgen-fixture.h");
const outMs = path.join(nativeRoot, "dist/tmp_bindgen_out.ms");
const useMs = path.join(nativeRoot, "dist/tmp_bindgen_use.ms");
const outC = path.join(nativeRoot, "dist/tmp_bindgen_use.c");
const outCElf = path.join(nativeRoot, "dist/tmp_bindgen_use_c");
const outX64 = path.join(nativeRoot, "dist/tmp_bindgen_use_x64");

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd: nativeRoot, encoding: "utf8", ...opts });
  return r;
}

try {
  // 1. --help
  const helpRes = run(msc, ["bindgen", "--help"]);
  assert.equal(helpRes.status, 0, `bindgen --help failed: ${helpRes.stderr}`);
  assert.match(helpRes.stdout, /msc bindgen/);

  // 2. Generate bindings
  const genRes = run(msc, ["bindgen", fixture, "--lib=fixture", "-o", outMs]);
  assert.equal(genRes.status, 0, `bindgen failed: ${genRes.stderr}`);
  const ms = fs.readFileSync(outMs, "utf8");

  // 3. Assert expected constructs
  assert.match(ms, /export const FIXTURE_MAGIC: i32 = 42;/);
  assert.match(ms, /export const FIXTURE_MASK: i32 = 0xFF;/);
  assert.match(ms, /export const FIXTURE_BIG: i64 = 0x100000000i64;/);
  assert.match(ms, /export const FIXTURE_NONE: i32 = 0;/);
  assert.match(ms, /export const FIXTURE_BIN: i32 = 4;/);
  assert.match(ms, /@repr\(C\)\nexport struct HeaderBits/);
  assert.match(ms, /flags: u32\[0\.\.3\];/);
  assert.match(ms, /kind: u32\[3\.\.8\];/);
  assert.match(ms, /reserved: u32\[8\.\.32\];/);
  assert.match(ms, /@repr\(C\)\nexport struct Packet/);
  assert.match(ms, /data: u8\[\.\.\.\];/);
  assert.match(ms, /@repr\(C\)\nexport union WordBox/);
  assert.match(ms, /@repr\(C\)\nexport struct Point2D/);
  assert.match(ms, /export type fixture_u32 = u32;/);
  assert.match(ms, /@noalias out: u8\*/);
  assert.match(ms, /readonly u8\*/);
  assert.match(ms, /\.\.\.\): i32;/);
  assert.match(ms, /i128/);
  assert.match(ms, /f16/);

  // 4. msc check generated bindings
  const chkRes = run(msc, ["check", outMs]);
  assert.equal(chkRes.status, 0, `msc check failed:\n${chkRes.stdout}\n${chkRes.stderr}\n--- generated ---\n${ms}`);

  // 5. Consumer program exercising generated types & constants across WASM, C23, and x64
  fs.writeFileSync(
    useMs,
    `// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { FIXTURE_MAGIC, FIXTURE_MASK, FIXTURE_BIG, FIXTURE_BIN, HeaderBits, WordBox, Point2D } from "./tmp_bindgen_out";

export function test_bindgen_use(): i32 {
  arenaInit(4);
  if (FIXTURE_MAGIC != 42) return 1;
  if (FIXTURE_MASK != 255) return 2;
  if (FIXTURE_BIG != 4294967296i64) return 3;
  if (FIXTURE_BIN != 4) return 4;
  if (sizeof(HeaderBits) != 4) return 5;
  if (sizeof(WordBox) != 4) return 6;
  if (sizeof(Point2D) != 8) return 7;
  unsafe {
    let hb = alloc(sizeof(HeaderBits)) as HeaderBits*;
    hb.setflags(5u32);
    hb.setkind(17u32);
    if (hb.flags() != 5u32 || hb.kind() != 17u32) return 8;
    let wb = alloc(sizeof(WordBox)) as WordBox*;
    wb.i = 0x3f800000;
    if (wb.f != 1.0f32) return 9;
  }
  return 0;
}
`,
    "utf8",
  );

  // WASM
  const wasmRes = run("node", ["tools/host/test-runner.mjs", useMs]);
  assert.equal(wasmRes.status, 0, `WASM consumer failed:\n${wasmRes.stdout}\n${wasmRes.stderr}`);

  // C23
  const cGen = run(msc, ["--no-cache", "--emit=c23", useMs, "-o", outC]);
  assert.equal(cGen.status, 0, `C23 emit failed: ${cGen.stderr}`);
  const ccRes = run("cc", ["-std=c23", "-DMS_TEST_MAIN", "-O2", "-pthread", outC, "-o", outCElf]);
  assert.equal(ccRes.status, 0, `cc failed: ${ccRes.stderr}`);
  const cRun = run(outCElf, []);
  assert.equal(cRun.status, 0, `C23 run failed: ${cRun.status} ${cRun.stderr}`);

  // Direct x86-64 ELF64
  const x64Gen = run(msc, ["--no-cache", "--emit=elf-x64", useMs, "-o", outX64]);
  assert.equal(x64Gen.status, 0, `x64 emit failed: ${x64Gen.stderr}`);
  fs.chmodSync(outX64, 0o755);
  const x64Run = run(outX64, []);
  assert.equal(x64Run.status, 0, `x64 run failed: ${x64Run.status} ${x64Run.stderr}`);

  console.log("PASS test-bindgen (help, generate, assertions, msc check, WASM, C23, x64)");
} finally {
  for (const f of [outMs, useMs, outC, outCElf, outX64]) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
}

#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end host test for `msc lint`, `--dry-run`, `--fix`, `--rule=<id>`, and `--disable-rule=<id>`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const nativeRoot = path.resolve(here, "../..");
const mscBin = process.env.MSC_BIN || path.join(nativeRoot, "packages/compiler/bin/msc");
const tmpDir = path.join(nativeRoot, "dist/.tmp-lint-fix-test");

function runMsc(args, cwd = nativeRoot) {
  return spawnSync(mscBin, args, {
    cwd,
    encoding: "utf8",
    timeout: 60000,
  });
}

function runWasmMain(wasmPath) {
  const runWasm = path.join(nativeRoot, "tools/host/run-wasm.mjs");
  return spawnSync(process.execPath, [runWasm, wasmPath], {
    cwd: nativeRoot,
    encoding: "utf8",
    timeout: 60000,
  });
}

function main() {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  const samplePath = path.join(tmpDir, "sample.ms");
  const outWasm = path.join(tmpDir, "sample.wasm");
  const sampleRel = path.relative(nativeRoot, samplePath);

  const original = [
    `import { ByteBuffer } from "@modelscript/std/text/byte-buffer";`,
    ``,
    `export function main(): i32 {`,
    `  let neverMut = 7;`,
    `  let x = neverMut as i32;`,
    `  x = x;`,
    `  x += 1;`,
    `  let flag = true;`,
    `  let shadowed = 1;`,
    `  {`,
    `    let shadowed = 2;`,
    `    flag = shadowed == 2;`,
    `  }`,
    `  if (flag == true && !!flag) {`,
    `    return (x - 8) + (shadowed - 1);`,
    `  }`,
    `  return 1;`,
    `}`,
    ``,
  ].join("\n");

  try {
    fs.writeFileSync(samplePath, original, "utf8");

    // 1. Plain `msc lint` reports expected warnings.
    const lintRes = runMsc(["lint", sampleRel]);
    assert.equal(lintRes.status, 0, `msc lint failed: ${lintRes.stderr}`);
    assert.match(lintRes.stderr, /\[MSW001\]/, `expected MSW001 in:\n${lintRes.stderr}`);
    assert.match(lintRes.stderr, /\[MSW005\]/, `expected MSW005 in:\n${lintRes.stderr}`);
    assert.match(lintRes.stderr, /\[MSW006\]/, `expected MSW006 in:\n${lintRes.stderr}`);
    assert.match(lintRes.stderr, /\[MSW008\]/, `expected MSW008 in:\n${lintRes.stderr}`);
    assert.match(lintRes.stderr, /\[MSW009\]/, `expected MSW009 in:\n${lintRes.stderr}`);
    assert.match(lintRes.stderr, /\[MSW012\]/, `expected MSW012 in:\n${lintRes.stderr}`);

    // 2. `--rule=MSW005` only emits MSW005.
    const onlyRes = runMsc(["lint", "--rule=MSW005", sampleRel]);
    assert.equal(onlyRes.status, 0, `msc lint --rule=MSW005 failed: ${onlyRes.stderr}`);
    assert.match(onlyRes.stderr, /\[MSW005\]/, `expected MSW005 in:\n${onlyRes.stderr}`);
    assert.doesNotMatch(onlyRes.stderr, /\[MSW001\]/, `did not expect MSW001 in:\n${onlyRes.stderr}`);
    assert.doesNotMatch(onlyRes.stderr, /\[MSW008\]/, `did not expect MSW008 in:\n${onlyRes.stderr}`);

    // 3. `--disable-rule=MSW008` suppresses MSW008 while keeping other warnings.
    const disableRes = runMsc(["lint", "--disable-rule=MSW008", sampleRel]);
    assert.equal(disableRes.status, 0, `msc lint --disable-rule=MSW008 failed: ${disableRes.stderr}`);
    assert.doesNotMatch(disableRes.stderr, /\[MSW008\]/, `did not expect MSW008 in:\n${disableRes.stderr}`);
    assert.match(disableRes.stderr, /\[MSW005\]/, `expected MSW005 in:\n${disableRes.stderr}`);

    // 4. `--dry-run` prints preview and leaves disk completely untouched.
    const dryRes = runMsc(["lint", "--dry-run", sampleRel]);
    assert.equal(dryRes.status, 0, `msc lint --dry-run failed: ${dryRes.stderr}`);
    assert.match(dryRes.stdout, /would fix \[MSW005\]/, `expected MSW005 preview in:\n${dryRes.stdout}`);
    assert.equal(fs.readFileSync(samplePath, "utf8"), original, "--dry-run must not modify file");

    // 5. `--fix` rewrites file; rewritten file compiles, runs with exit 0, and has 0 fixable warnings left.
    const fixRes = runMsc(["lint", "--fix", sampleRel]);
    assert.equal(fixRes.status, 0, `msc lint --fix failed: ${fixRes.stderr}`);
    const fixed = fs.readFileSync(samplePath, "utf8");
    assert.notEqual(fixed, original, "--fix must modify file");
    assert.doesNotMatch(fixed, /ByteBuffer/, `unused import should be removed:\n${fixed}`);
    assert.match(fixed, /const neverMut = 7;/, `MSW005 should convert let->const:\n${fixed}`);
    assert.doesNotMatch(fixed, /as i32/, `MSW006 should remove redundant cast:\n${fixed}`);
    assert.doesNotMatch(fixed, /x = x;/, `MSW009 should remove self-assignment:\n${fixed}`);
    assert.doesNotMatch(fixed, /== true/, `MSW012 should simplify == true:\n${fixed}`);
    assert.doesNotMatch(fixed, /!!flag/, `MSW012 should simplify !!flag:\n${fixed}`);

    // Compile and execute fixed file.
    const compRes = runMsc([sampleRel, "-o", path.relative(nativeRoot, outWasm)]);
    assert.equal(compRes.status, 0, `fixed file compile failed:\n${compRes.stderr}\n${fixed}`);
    const runRes = runWasmMain(outWasm);
    assert.equal(runRes.status, 0, `fixed file execution failed (status ${runRes.status}): ${runRes.stderr}`);

    // Second `msc lint` should report 0 auto-fixable warnings.
    const postLint = runMsc(["lint", "--dry-run", sampleRel]);
    assert.equal(postLint.status, 0, `post-fix lint failed: ${postLint.stderr}`);
    assert.match(postLint.stdout, /0 auto-fixable/, `expected 0 auto-fixable warnings, got:\n${postLint.stdout}`);

    // 6. Verify MSW014 (`a & b == 0`) via `msc lint` and `--warn-strict` MSW016.
    const precPath = path.join(tmpDir, "prec.ms");
    const precRel = path.relative(nativeRoot, precPath);
    fs.writeFileSync(
      precPath,
      [
        `export function check(a: i32, b: i32, v: i64): i32 {`,
        `  if (a & b == 0) return v as i32;`,
        `  return 0;`,
        `}`,
        ``,
      ].join("\n"),
      "utf8",
    );
    const precRes = runMsc(["lint", "--warn-strict", precRel]);
    assert.equal(precRes.status, 0, `msc lint prec.ms failed: ${precRes.stderr}`);
    assert.match(precRes.stderr, /\[MSW014\]/, `expected MSW014 in:\n${precRes.stderr}`);
    assert.match(precRes.stderr, /\[MSW016\]/, `expected MSW016 in:\n${precRes.stderr}`);

    // 7. Verify clean code emits 0 lint warnings.
    const cleanPath = path.join(tmpDir, "clean.ms");
    const cleanRel = path.relative(nativeRoot, cleanPath);
    fs.writeFileSync(
      cleanPath,
      [
        `export function main(): i32 {`,
        `  const a = 3;`,
        `  const b = 5;`,
        `  if ((a & b) == 1) {`,
        `    return 0;`,
        `  }`,
        `  return 1;`,
        `}`,
        ``,
      ].join("\n"),
      "utf8",
    );
    const cleanRes = runMsc(["lint", "--warn-strict", cleanRel]);
    assert.equal(cleanRes.status, 0, `msc lint clean.ms failed: ${cleanRes.stderr}`);
    assert.doesNotMatch(
      cleanRes.stderr,
      /\[MSW\d+\]/,
      `expected 0 MSW warnings on clean code, got:\n${cleanRes.stderr}`,
    );

    console.log("PASS tools/host/test-lint-fix.mjs");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();

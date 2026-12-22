#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end host test for Wave 12C Cargo-grade CLI commands:
//   `msc --help` (grouped sections)
//   `msc init app|lib|sim|dsl <dir>`
//   `msc fmt --check` & `msc fmt`
//   `msc doc <file.ms> [-o <out.md>]`
//   `msc run <file.ms> [-- args...]` (exit code + arg forwarding)
//   `msc repl` (piped stdin session + :quit)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const nativeRoot = path.resolve(here, "../..");
const mscBin = process.env.MSC_BIN || path.join(nativeRoot, "dist/msc_native");
const tmpDir = path.join(nativeRoot, "dist/.tmp-cli-dx-test");

function runMsc(args, opts = {}) {
  return spawnSync(mscBin, args, {
    cwd: opts.cwd || nativeRoot,
    input: opts.input,
    encoding: "utf8",
    timeout: opts.timeout || 60000,
  });
}

function testGroupedHelp() {
  const res = runMsc(["--help"]);
  assert.equal(res.status, 0, `--help failed (${res.status}): ${res.stderr}`);
  for (const section of [
    "Core Commands:",
    "Verification & Safety:",
    "Backends:",
    "Editor & Agent Servers:",
    "Diagnostics:",
  ]) {
    assert.ok(res.stdout.includes(section), `missing help section '${section}' in:\n${res.stdout}`);
  }
  for (const cmd of ["run ", "fmt ", "init ", "doc ", "repl"]) {
    assert.ok(res.stdout.includes(cmd), `missing command '${cmd.trim()}' in --help:\n${res.stdout}`);
  }
  console.log("ok: msc --help (grouped sections)");
}

function testInitTemplates() {
  for (const tmpl of ["app", "lib", "sim", "dsl"]) {
    const projDir = path.join(tmpDir, `proj-${tmpl}`);
    const relDir = path.relative(nativeRoot, projDir);
    const res = runMsc(["init", tmpl, relDir]);
    assert.equal(res.status, 0, `msc init ${tmpl} failed: ${res.stderr}`);

    for (const relFile of ["src/main.ms", "tests/main.test.ms", "package.json", "AGENTS.md"]) {
      const full = path.join(projDir, relFile);
      assert.ok(fs.existsSync(full), `missing ${relFile} for template '${tmpl}'`);
      assert.ok(fs.statSync(full).size > 0, `empty ${relFile} for template '${tmpl}'`);
    }

    const pkg = JSON.parse(fs.readFileSync(path.join(projDir, "package.json"), "utf8"));
    assert.equal(pkg.modelscript.template, tmpl, `package.json template mismatch for '${tmpl}'`);

    const checkRes = runMsc(["check", path.relative(nativeRoot, path.join(projDir, "src/main.ms"))]);
    assert.equal(checkRes.status, 0, `generated ${tmpl}/src/main.ms failed 'msc check':\n${checkRes.stderr}`);
  }
  console.log("ok: msc init app/lib/sim/dsl");
}

function testFmt() {
  const messyPath = path.join(tmpDir, "messy.ms");
  const messyRel = path.relative(nativeRoot, messyPath);
  const messy = [
    "export function add(a: i32, b: i32): i32 {",
    "let c = a + b;",
    "    if (c > 0) {",
    "return c;",
    "    }",
    "  return 0;",
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(messyPath, messy, "utf8");

  const checkFail = runMsc(["fmt", "--check", messyRel]);
  assert.equal(checkFail.status, 1, `expected fmt --check exit 1, got ${checkFail.status}\n${checkFail.stderr}`);
  assert.match(checkFail.stderr, /would format:/, `expected 'would format:' in:\n${checkFail.stderr}`);
  assert.equal(fs.readFileSync(messyPath, "utf8"), messy, "fmt --check must not modify file");

  const fixRes = runMsc(["fmt", messyRel]);
  assert.equal(fixRes.status, 0, `msc fmt failed: ${fixRes.stderr}`);
  const formatted = fs.readFileSync(messyPath, "utf8");
  assert.notEqual(formatted, messy, "msc fmt should reformat messy.ms");
  assert.match(formatted, /\n  let c = a \+ b;\n/, `expected indented body in:\n${formatted}`);
  assert.match(formatted, /\n    return c;\n/, `expected indented return in:\n${formatted}`);

  const checkOk = runMsc(["fmt", "--check", messyRel]);
  assert.equal(checkOk.status, 0, `expected fmt --check exit 0 after formatting:\n${checkOk.stderr}`);
  console.log("ok: msc fmt --check & msc fmt");
}

function testDoc() {
  const docSrcPath = path.join(tmpDir, "documented.ms");
  const docOutPath = path.join(tmpDir, "documented.md");
  const docSrcRel = path.relative(nativeRoot, docSrcPath);
  const docOutRel = path.relative(nativeRoot, docOutPath);

  const src = [
    "/// Distance value in meters.",
    '@unit("m")',
    "export newtype Meters = f64;",
    "",
    "/// Clamps a value into `[lo, hi]`.",
    "export function clamp(x: i32, lo: i32, hi: i32): i32 {",
    "  require lo <= hi;",
    "  ensure {",
    "    result >= lo;",
    "    result <= hi;",
    "  }",
    "  if (x < lo) return lo;",
    "  if (x > hi) return hi;",
    "  return x;",
    "}",
    "",
    "function internalHelper(): i32 { return 1; }",
    "",
  ].join("\n");
  fs.writeFileSync(docSrcPath, src, "utf8");

  const stdoutRes = runMsc(["doc", docSrcRel]);
  assert.equal(stdoutRes.status, 0, `msc doc (stdout) failed: ${stdoutRes.stderr}`);
  const md = stdoutRes.stdout;
  assert.ok(md.includes("Meters"), `expected Meters in doc output:\n${md}`);
  assert.ok(md.includes("m"), `expected unit 'm' in doc output:\n${md}`);
  assert.ok(md.includes("Distance value in meters."), `expected doc comment in:\n${md}`);
  assert.ok(md.includes("clamp"), `expected clamp in doc output:\n${md}`);
  assert.ok(md.includes("Clamps a value"), `expected clamp doc comment in:\n${md}`);
  assert.ok(md.includes("require"), `expected require contract in:\n${md}`);
  assert.ok(md.includes("ensure"), `expected ensure contract in:\n${md}`);
  assert.ok(!md.includes("internalHelper"), `non-exported helper should be omitted:\n${md}`);

  const fileRes = runMsc(["doc", docSrcRel, "-o", docOutRel]);
  assert.equal(fileRes.status, 0, `msc doc -o failed: ${fileRes.stderr}`);
  assert.equal(fs.readFileSync(docOutPath, "utf8"), md, "doc -o output should match stdout");
  console.log("ok: msc doc (stdout & -o)");
}

function testRun() {
  const runSrcPath = path.join(tmpDir, "run_args.ms");
  const runSrcRel = path.relative(nativeRoot, runSrcPath);
  const src = [
    'import { argumentCount, getArgument } from "@modelscript/std/sys/bootstrap/sys";',
    'import { printLine } from "@modelscript/std/sys/bootstrap/io";',
    'import { alloc } from "@modelscript/std/mem/arena";',
    'import { String } from "@modelscript/std/text/string";',
    "",
    "export function main(): i32 {",
    "  let argc = argumentCount();",
    "  for (let i = 0; i < argc; i += 1) {",
    "    let buf = alloc(128);",
    "    let n = getArgument(i, buf, 128);",
    "    printLine(String.new(buf, n));",
    "  }",
    "  return 7;",
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(runSrcPath, src, "utf8");

  const res = runMsc(["run", runSrcRel, "--", "alpha", "beta"]);
  assert.equal(res.status, 7, `expected exit code 7, got ${res.status}\nstderr: ${res.stderr}`);
  assert.ok(res.stdout.includes("alpha"), `expected forwarded arg 'alpha' in:\n${res.stdout}`);
  assert.ok(res.stdout.includes("beta"), `expected forwarded arg 'beta' in:\n${res.stdout}`);
  console.log("ok: msc run (args + exit code)");
}

function testRepl() {
  const res = runMsc(["repl"], {
    input: "let x = 21;\nreturn x * 2;\n:quit\n",
  });
  assert.equal(res.status, 0, `msc repl failed (${res.status}):\nstderr: ${res.stderr}\nstdout: ${res.stdout}`);
  assert.ok(res.stdout.includes("ms> "), `expected 'ms> ' prompt in:\n${res.stdout}`);
  assert.ok(res.stdout.includes("=> 42"), `expected '=> 42' in:\n${res.stdout}`);
  console.log("ok: msc repl");
}

function main() {
  assert.ok(fs.existsSync(mscBin), `missing msc binary: ${mscBin}`);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    testGroupedHelp();
    testInitTemplates();
    testFmt();
    testDoc();
    testRun();
    testRepl();
    console.log("ALL WAVE 12C CLI DX TESTS PASSED");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();

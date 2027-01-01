#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// E2E host test for Track C: persistent hot-reload REPL (`msc repl [--cold]`).
// Tests:
//   - Session persistence across turns (fast-path scalar bindings + arithmetic/bool)
//   - Multi-line function definition & hot-reload redefinition (`--emit=shared` `.so`)
//   - `:help`, `:vars`, `:type`, `:time`, `:inspect`, `:reset`, `:quit`
//   - Interactive `:load <file.ms>` -> modify file on disk -> `:reload` hot-swap
//   - `--cold` fallback compatibility
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { cleanupDir, makeTempDir, nativeRoot, runMsc as runMscCmd } from "./lib/harness.mjs";

const mscBin = process.env.MSC_BIN ? path.resolve(process.env.MSC_BIN) : path.join(nativeRoot, "dist/msc_native");
let tmpDir = "";

function runMsc(args, opts = {}) {
  return runMscCmd(args, {
    compilerBin: mscBin,
    cwd: opts.cwd || nativeRoot,
    input: opts.input,
    timeout: opts.timeout || 120000,
  });
}

function createInteractiveRepl(args = [], cwd = nativeRoot) {
  const child = spawn(mscBin, ["repl", ...args], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let cursor = 0;
  const waiters = [];

  function notify() {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i];
      const idx = stdout.indexOf(w.needle, cursor);
      if (idx !== -1) {
        waiters.splice(i, 1);
        clearTimeout(w.timer);
        const chunk = stdout.slice(cursor, idx + w.needle.length);
        cursor = idx + w.needle.length;
        w.resolve(chunk);
      }
    }
  }

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (d) => {
    stdout += d;
    notify();
  });
  child.stderr.on("data", (d) => {
    stderr += d;
  });

  function waitForPrompt(needle = "ms> ", timeoutMs = 45000) {
    const idx = stdout.indexOf(needle, cursor);
    if (idx !== -1) {
      const chunk = stdout.slice(cursor, idx + needle.length);
      cursor = idx + needle.length;
      return Promise.resolve(chunk);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pos = waiters.indexOf(entry);
        if (pos !== -1) waiters.splice(pos, 1);
        reject(new Error(`Timed out waiting for '${needle}'.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }, timeoutMs);
      const entry = { needle, timer, resolve };
      waiters.push(entry);
    });
  }

  async function send(line, prompt = "ms> ") {
    child.stdin.write(line + "\n");
    return waitForPrompt(prompt);
  }

  async function finish() {
    child.stdin.write(":quit\n");
    child.stdin.end();
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`REPL did not exit after :quit.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }, 15000);
      child.on("close", (c) => {
        clearTimeout(timer);
        resolve(c);
      });
    });
    return { code, stdout, stderr };
  }

  return { waitForPrompt, send, finish, getStdout: () => stdout, getStderr: () => stderr };
}

function testHelpAndColdMode() {
  const res = runMsc(["repl", "--cold"], {
    input: ":help\nlet x = 21;\nreturn x * 2;\n:quit\n",
  });
  assert.equal(
    res.status,
    0,
    `msc repl --cold failed (${res.status}):\nstderr:\n${res.stderr}\nstdout:\n${res.stdout}`,
  );
  assert.ok(res.stdout.includes("(cold)"), `expected '(cold)' mode banner in:\n${res.stdout}`);
  for (const cmd of [":help", ":load", ":reload", ":type", ":time", ":inspect", ":vars", ":reset", ":quit"]) {
    assert.ok(res.stdout.includes(cmd), `missing command '${cmd}' in :help:\n${res.stdout}`);
  }
  assert.ok(res.stdout.includes("ms> "), `expected 'ms> ' prompt in:\n${res.stdout}`);
  assert.ok(res.stdout.includes("=> 42"), `expected '=> 42' in:\n${res.stdout}`);
  console.log("ok: msc repl --cold + :help");
}

function testPersistFastAndHotReload() {
  const script = [
    "let x = 21;",
    "x * 2",
    "let y = x + 9;",
    "y",
    "x > 10 && y == 30",
    ":type x",
    ":type x > 10",
    ':type "hello"',
    ":time x + 1",
    "function add(a: i32, b: i32): i32 {",
    "  return a + b;",
    "}",
    "add(x, y)",
    ":type add(1, 2)",
    ":inspect add",
    ":time add(3, 4)",
    "function add(a: i32, b: i32): i32 { return a * b; }",
    "add(6, 7)",
    ":vars",
    ":reset",
    ":vars",
    "let z = 7;",
    "z * 6",
    ":quit",
    "",
  ].join("\n");

  const res = runMsc(["repl"], { input: script, cwd: tmpDir });
  assert.equal(
    res.status,
    0,
    `msc repl persist failed (${res.status}):\nstderr:\n${res.stderr}\nstdout:\n${res.stdout}`,
  );
  const out = res.stdout;

  assert.ok(out.includes("(persist)"), `expected '(persist)' banner in:\n${out}`);
  assert.ok(out.includes("=> 42"), `expected '=> 42' for x * 2 in:\n${out}`);
  assert.ok(out.includes("=> 30"), `expected '=> 30' for y in:\n${out}`);
  assert.ok(out.includes("=> true"), `expected '=> true' for bool expr in:\n${out}`);
  assert.ok(out.includes("x : i32"), `expected 'x : i32' in:\n${out}`);
  assert.ok(out.includes("x > 10 : bool"), `expected 'x > 10 : bool' in:\n${out}`);
  assert.ok(out.includes('"hello" : String'), `expected '"hello" : String' in:\n${out}`);
  assert.ok(out.includes("[fast]"), `expected '[fast]' backend tag in :time output:\n${out}`);
  assert.ok(out.includes("=> 51"), `expected '=> 51' for add(x, y) in:\n${out}`);
  assert.ok(out.includes("=> 7"), `expected '=> 7' for :time add(3, 4) in:\n${out}`);
  assert.ok(out.includes("ok (typechecks cleanly)"), `expected typecheck probe ok in:\n${out}`);
  assert.ok(out.includes("inspect: add"), `expected 'inspect: add' in:\n${out}`);
  assert.ok(out.includes("mode: persist"), `expected 'mode: persist' in :vars:\n${out}`);
  assert.ok(out.includes("let x : i32 = 21"), `expected persisted x in :vars:\n${out}`);
  assert.ok(out.includes("fn add"), `expected fn add in :vars:\n${out}`);
  assert.ok(out.includes("session reset"), `expected 'session reset' in:\n${out}`);
  assert.ok(out.includes("turn: 0 | files: 0 | defs: 0 | syms: 0"), `expected zeroed stats after :reset:\n${out}`);

  const replCacheDir = path.join(tmpDir, ".msc-cache", "repl");
  const soFiles = fs.existsSync(replCacheDir) ? fs.readdirSync(replCacheDir).filter((f) => f.endsWith(".so")) : [];
  assert.ok(soFiles.length > 0, `expected hot-reload turn_*.so artifacts in ${replCacheDir}`);
  console.log(`ok: msc repl persist (fast + hot-so [${soFiles.length} .so], :type, :time, :inspect, :vars, :reset)`);
}

async function testLoadAndReload() {
  const helperPath = path.join(tmpDir, "helper.ms");
  fs.writeFileSync(helperPath, "export function scale(n: i32): i32 {\n  return n * 2;\n}\n", "utf8");

  const repl = createInteractiveRepl([], tmpDir);
  await repl.waitForPrompt("ms> ");

  const loadOut = await repl.send(`:load ${helperPath}`);
  assert.ok(loadOut.includes("loaded "), `expected 'loaded ' confirmation:\n${loadOut}`);

  const firstEval = await repl.send("scale(21)");
  assert.ok(firstEval.includes("=> 42"), `expected '=> 42' after initial :load:\n${firstEval}`);

  // Edit tracked file on disk and trigger :reload hot-swap.
  fs.writeFileSync(helperPath, "export function scale(n: i32): i32 {\n  return n * 3;\n}\n", "utf8");
  const reloadOut = await repl.send(":reload");
  assert.ok(reloadOut.includes("reloaded 1 file(s)"), `expected 'reloaded 1 file(s)':\n${reloadOut}`);

  const secondEval = await repl.send("scale(14)");
  assert.ok(secondEval.includes("=> 42"), `expected '=> 42' after :reload (14 * 3):\n${secondEval}`);

  const thirdEval = await repl.send("scale(10)");
  assert.ok(thirdEval.includes("=> 30"), `expected '=> 30' after :reload (10 * 3):\n${thirdEval}`);

  const varsOut = await repl.send(":vars");
  assert.ok(varsOut.includes("file: "), `expected tracked file in :vars:\n${varsOut}`);
  assert.ok(varsOut.includes("fn scale"), `expected 'fn scale' in :vars:\n${varsOut}`);

  const done = await repl.finish();
  assert.equal(done.code, 0, `interactive REPL exited ${done.code}:\nstderr:\n${done.stderr}`);
  console.log("ok: msc repl :load / modify / :reload hot-swap");
}

async function main() {
  assert.ok(fs.existsSync(mscBin), `missing msc binary: ${mscBin}`);
  tmpDir = makeTempDir("repl-persist-test");
  try {
    testHelpAndColdMode();
    testPersistFastAndHotReload();
    await testLoadAndReload();
    console.log("ALL PERSISTENT HOT-RELOAD REPL TESTS PASSED");
  } finally {
    cleanupDir(tmpDir);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

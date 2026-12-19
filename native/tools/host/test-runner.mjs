#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Fast in-process ModelScript-native test runner.
// Compiles *.test.ms in-memory via a single WebAssembly.Module of msc.wasm (or bootstrap.wasm with --stage0)
// and executes exported test_*() functions (or main()) directly in-process.
import fs from "node:fs";
import path from "node:path";
import { createHostImports, createImportedMemory, nativeRoot } from "./run-wasm.mjs";

const args = process.argv.slice(2);
const useStage0 = args.includes("--stage0");
const compilerArg = args.find((a) => a.startsWith("--compiler="));
const globalMscFlags = args.filter((a) => a.startsWith("--msc-flag=")).map((a) => a.slice("--msc-flag=".length));
const targets = args.filter((a) => !a.startsWith("--"));

const compilerWasmPath = compilerArg
  ? path.resolve(nativeRoot, compilerArg.slice("--compiler=".length))
  : path.join(nativeRoot, "dist", useStage0 ? "bootstrap.wasm" : "msc.wasm");
if (!fs.existsSync(compilerWasmPath)) {
  console.error(`Missing ${compilerWasmPath}. Run 'pnpm run bootstrap' first.`);
  process.exit(1);
}

const compilerModule = await WebAssembly.compile(fs.readFileSync(compilerWasmPath));

class HostExit extends Error {
  constructor(code) {
    super(`exit(${code})`);
    this.code = code;
  }
}

class ExitZeroError extends Error {
  constructor() {
    super("exit(0)");
  }
}

function discoverTests(entryPaths) {
  const files = [];
  const walk = (p) => {
    const stat = fs.statSync(p);
    if (stat.isDirectory()) {
      for (const e of fs.readdirSync(p, { withFileTypes: true })) walk(path.join(p, e.name));
    } else if (p.endsWith(".test.ms")) {
      files.push(p);
    }
  };
  for (const t of entryPaths) walk(path.resolve(nativeRoot, t));
  return files.sort();
}

function compileInProcess(srcFile, extraFlags = []) {
  let mem = null;
  let emittedBytes = null;
  let exitCode = 0;
  const stderrChunks = [];

  const imports = createHostImports(() => mem, [srcFile, "-o", "__mem__.wasm", ...extraFlags], {
    onPrint() {},
    onEprint(s) {
      stderrChunks.push(s);
    },
    onWriteFile(_p, buf) {
      emittedBytes = buf;
      return 0;
    },
    onExit(code) {
      throw new HostExit(code);
    },
  });

  const instance = new WebAssembly.Instance(compilerModule, imports);
  mem = instance.exports.memory;
  try {
    exitCode = instance.exports.main() | 0;
  } catch (e) {
    if (e instanceof HostExit) exitCode = e.code;
    else {
      stderrChunks.push(String(e));
      exitCode = 1;
    }
  }
  return { exitCode, emittedBytes, stderr: stderrChunks.join("") };
}

function defaultTargets() {
  const roots = [];
  if (fs.existsSync(path.join(nativeRoot, "tools", "bootstrap", "tests"))) roots.push("tools/bootstrap/tests");
  const pkgsDir = path.join(nativeRoot, "packages");
  if (fs.existsSync(pkgsDir)) {
    for (const e of fs.readdirSync(pkgsDir, { withFileTypes: true })) {
      if (e.isDirectory() && fs.existsSync(path.join(pkgsDir, e.name, "tests"))) {
        roots.push(path.join("packages", e.name, "tests"));
      }
    }
  }
  if (fs.existsSync(path.join(nativeRoot, "testsuite"))) roots.push("testsuite");
  return roots;
}

const tStart = performance.now();
const testFiles = discoverTests(targets.length > 0 ? targets : defaultTargets());
let passedCases = 0;
let failedCases = 0;

for (const file of testFiles) {
  const rel = path.relative(nativeRoot, file);
  const src = fs.readFileSync(file, "utf8");
  const expectErrMatch = src.match(/^\s*\/\/\s*expect-error(?::\s*(.+))?$/m);
  const expectError = expectErrMatch !== null;
  const expectErrSubstr = expectErrMatch && expectErrMatch[1] ? expectErrMatch[1].trim() : null;
  const expectTrap = /^\s*\/\/\s*expect-trap\b/m.test(src);
  const expectStderrList = [...src.matchAll(/^\s*\/\/\s*expect-stderr:\s*(.+)$/gm)].map((m) => m[1].trim());
  const flagsMatch = src.match(/^\s*\/\/\s*msc-flags:\s*(.+)$/m);
  const fileFlags = flagsMatch ? flagsMatch[1].trim().split(/\s+/).filter(Boolean) : [];
  const extraFlags = [...globalMscFlags, ...fileFlags];

  const t0 = performance.now();
  const { exitCode, emittedBytes, stderr } = compileInProcess(file, extraFlags);

  if (expectError) {
    if (exitCode !== 0 || !emittedBytes) {
      if (expectErrSubstr && !stderr.includes(expectErrSubstr)) {
        failedCases += 1;
        console.error(
          `  FAIL ${rel}: expected diagnostic containing ${JSON.stringify(expectErrSubstr)}, got ${JSON.stringify(stderr.trim())}`,
        );
      } else {
        passedCases += 1;
        console.log(`  PASS ${rel} (expect-error, ${(performance.now() - t0).toFixed(1)}ms)`);
      }
    } else {
      failedCases += 1;
      console.error(`  FAIL ${rel}: expected compilation error, but succeeded`);
    }
    continue;
  }

  if (exitCode !== 0 || !emittedBytes) {
    failedCases += 1;
    console.error(`  FAIL ${rel}: compile failed (exit ${exitCode}) ${stderr.trim()}`);
    continue;
  }

  const missingStderr = expectStderrList.find((sub) => !stderr.includes(sub));
  if (missingStderr) {
    failedCases += 1;
    console.error(
      `  FAIL ${rel}: expected stderr containing ${JSON.stringify(missingStderr)}, got ${JSON.stringify(stderr.trim())}`,
    );
    continue;
  }

  let mod;
  try {
    mod = new WebAssembly.Module(emittedBytes);
  } catch (err) {
    failedCases += 1;
    console.error(`  FAIL ${rel}: compile module failed: ${err.message}`);
    continue;
  }

  const exportedFns = WebAssembly.Module.exports(mod)
    .filter((e) => e.kind === "function")
    .map((e) => e.name);
  const testFns = exportedFns.filter((k) => k.startsWith("test_")).sort();
  const fnsToRun = testFns.length > 0 ? testFns : exportedFns.includes("main") ? ["main"] : [];

  if (fnsToRun.length === 0) {
    failedCases += 1;
    console.error(`  FAIL ${rel}: no exported test_*() or main() function found`);
    continue;
  }

  let fileFailed = 0;
  for (const fn of fnsToRun) {
    let testMem = null;
    const workers = [];
    let instance;
    try {
      const sharedMem = createImportedMemory(emittedBytes, mod);
      testMem = sharedMem;
      const imports = createHostImports(() => testMem, [], {
        sharedMemory: sharedMem,
        wasmModule: mod,
        workers,
        onExit(code) {
          if (code === 0) throw new ExitZeroError();
          throw new Error(`exit(${code})`);
        },
      });
      instance = new WebAssembly.Instance(mod, imports);
      testMem = sharedMem || instance.exports.memory;
    } catch (err) {
      for (const w of workers) w.terminate();
      failedCases += 1;
      fileFailed += 1;
      console.error(`  FAIL ${rel} :: ${fn}() instantiate failed: ${err.message}`);
      continue;
    }

    try {
      const rc = instance.exports[fn]() | 0;
      if (expectTrap) {
        failedCases += 1;
        fileFailed += 1;
        console.error(`  FAIL ${rel} :: ${fn}() expected trap, but returned ${rc}`);
      } else if (rc === 0) {
        passedCases += 1;
      } else {
        failedCases += 1;
        fileFailed += 1;
        console.error(`  FAIL ${rel} :: ${fn}() returned ${rc}`);
      }
    } catch (err) {
      if (err instanceof ExitZeroError) {
        if (expectTrap) {
          failedCases += 1;
          fileFailed += 1;
          console.error(`  FAIL ${rel} :: ${fn}() expected trap, but exited with 0`);
        } else {
          passedCases += 1;
        }
      } else if (expectTrap && err instanceof WebAssembly.RuntimeError) {
        passedCases += 1;
      } else {
        failedCases += 1;
        fileFailed += 1;
        console.error(`  FAIL ${rel} :: ${fn}() threw: ${err.message}`);
      }
    } finally {
      for (const w of workers) w.terminate();
    }
  }
  if (fileFailed === 0) {
    console.log(
      `  PASS ${rel} (${fnsToRun.length} case${fnsToRun.length === 1 ? "" : "s"}, ${(performance.now() - t0).toFixed(1)}ms)`,
    );
  }
}

const totalMs = (performance.now() - tStart).toFixed(1);
console.log(
  `\n[${useStage0 ? "stage0" : "msc"}] ${passedCases} passed, ${failedCases} failed across ${testFiles.length} file(s) in ${totalMs}ms`,
);
if (failedCases > 0) process.exit(1);

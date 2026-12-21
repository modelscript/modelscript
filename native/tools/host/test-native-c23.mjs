#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Native C23 backend test runner.
// Compiles *.test.ms via `--emit=c23`, builds with clang -std=c23 -O2 -DMS_TEST_MAIN,
// runs the native binary, and optionally verifies -DMS_FREESTANDING -ffreestanding -nostdlib compilation.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHostImports, nativeRoot } from "./run-wasm.mjs";

const args = process.argv.slice(2);
const compilerArg = args.find((a) => a.startsWith("--compiler="));
const jobsArg = args.find((a) => a.startsWith("--jobs="));
const verifyArg = args.find((a) => a.startsWith("--verify="));
const forceFreestanding = args.includes("--freestanding");
const releaseMode = args.includes("--release");
const targets = args.filter((a) => !a.startsWith("--"));

const defaultJobs = Math.max(1, Math.min(os.cpus().length, 8));
let jobs = defaultJobs;
if (jobsArg) {
  const rawJobs = jobsArg.slice("--jobs=".length);
  const parsedJobs = Number(rawJobs);
  if (!Number.isInteger(parsedJobs) || parsedJobs < 1) {
    console.error(`Invalid --jobs value: ${rawJobs}`);
    process.exit(1);
  }
  jobs = parsedJobs;
}

const compilerWasmPath = compilerArg
  ? path.resolve(nativeRoot, compilerArg.slice("--compiler=".length))
  : path.join(nativeRoot, "dist", "msc.wasm");

if (!fs.existsSync(compilerWasmPath)) {
  console.error(`Missing compiler WASM: ${compilerWasmPath}`);
  process.exit(1);
}

const compilerModule = await WebAssembly.compile(fs.readFileSync(compilerWasmPath));
const tmpDir = path.join(nativeRoot, "dist", `.c23-tmp-${process.pid}`);
const runRootDir = path.join(tmpDir, "run");
fs.mkdirSync(runRootDir, { recursive: true });

class HostExit extends Error {
  constructor(code) {
    super(`exit(${code})`);
    this.code = code;
  }
}

function defaultTargets() {
  const candidates = [
    "testsuite/modelscript/operators",
    "testsuite/modelscript/control-flow",
    "testsuite/modelscript/functions",
    "testsuite/modelscript/generics",
    "testsuite/modelscript/syntax",
    "testsuite/modelscript/simd",
    "testsuite/modelscript/memory",
    "testsuite/modelscript/pointers",
    "testsuite/modelscript/types",
    "testsuite/modelscript/contracts",
    "testsuite/modelscript/baremetal",
    "packages/std/tests",
    "tools/bootstrap/tests",
  ];
  return candidates.filter((rel) => fs.existsSync(path.join(nativeRoot, rel)));
}

function discoverTests(entryPaths) {
  const files = [];
  const walk = (p) => {
    if (!fs.existsSync(p)) return;
    const stat = fs.statSync(p);
    if (stat.isDirectory()) {
      for (const e of fs.readdirSync(p, { withFileTypes: true })) {
        walk(path.join(p, e.name));
      }
    } else if (p.endsWith(".test.ms")) {
      files.push(p);
    }
  };
  for (const t of entryPaths) walk(path.resolve(nativeRoot, t));
  return files.sort();
}

function compileToC23(srcFile, extraFlags = []) {
  let mem = null;
  let emittedBytes = null;
  let exitCode = 0;
  const stderrChunks = [];

  const filteredFlags = extraFlags.filter((f) => !f.startsWith("--emit="));
  const imports = createHostImports(() => mem, [srcFile, "--emit=c23", "-o", "__mem__.c", ...filteredFlags], {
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

function runProcess(cmd, spawnArgs, opts = {}) {
  const { cwd, timeoutMs = 0 } = opts;
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let timer = null;
    let killTimer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve(result);
    };

    const child = spawn(cmd, spawnArgs, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Process may have already exited.
          }
        }, 2000);
        killTimer.unref?.();
      }, timeoutMs);
      timer.unref?.();
    }

    child.on("error", (error) => {
      finish({ status: null, signal: null, stdout, stderr, error, timedOut });
    });

    child.on("close", (status, signal) => {
      finish({ status, signal, stdout, stderr, error: null, timedOut });
    });
  });
}

async function runSingleTest(file, index) {
  const rel = path.relative(nativeRoot, file);
  const src = fs.readFileSync(file, "utf8");
  const expectErrorMatch = src.match(/^\s*\/\/\s*expect-error(?::\s*(.+))?$/m);
  const expectTrap = /^\s*\/\/\s*expect-trap\b/m.test(src);
  const flagsMatch = src.match(/^\s*\/\/\s*msc-flags:\s*(.+)$/m);
  const extraFlags = flagsMatch ? flagsMatch[1].trim().split(/\s+/).filter(Boolean) : [];
  if (verifyArg && !extraFlags.some((f) => f.startsWith("--verify="))) {
    extraFlags.push(verifyArg);
  }
  if (expectErrorMatch) {
    if (verifyArg === "--verify=off") {
      return { status: "skipped", rel };
    }
    const { exitCode, stderr } = compileToC23(file, extraFlags);
    if (exitCode === 0) {
      return {
        status: "failed",
        rel,
        error: `FAIL [expect-error] ${rel}: expected compile error, got exit=0`,
      };
    }
    const expected = expectErrorMatch[1] ? expectErrorMatch[1].trim() : "";
    if (expected && !stderr.includes(expected)) {
      return {
        status: "failed",
        rel,
        error: `FAIL [expect-error] ${rel}: expected "${expected}" in stderr:\n${stderr.trim()}`,
      };
    }
    return { status: "passed", rel };
  }
  const isBaremetal = rel.includes(path.join("testsuite", "modelscript", "baremetal")) || forceFreestanding;

  const { exitCode, emittedBytes, stderr } = compileToC23(file, extraFlags);
  if (exitCode !== 0 || !emittedBytes) {
    return {
      status: "failed",
      rel,
      error: `FAIL [emit] ${rel} (exit=${exitCode})\n${stderr.trim()}`,
    };
  }

  const base = `${index}_${path.basename(file, ".test.ms").replace(/[^A-Za-z0-9_]/g, "_")}`;
  const cPath = path.join(tmpDir, `${base}.c`);
  const binPath = path.join(tmpDir, base);
  const objPath = path.join(tmpDir, `${base}.o`);
  const testRunDir = path.join(runRootDir, String(index));
  fs.writeFileSync(cPath, emittedBytes);

  if (isBaremetal) {
    const fsCompile = await runProcess("clang", [
      "-std=c23",
      "-O2",
      "-ffreestanding",
      "-nostdlib",
      "-fno-builtin",
      "-DMS_FREESTANDING",
      "-c",
      cPath,
      "-o",
      objPath,
    ]);
    if (fsCompile.error || fsCompile.status !== 0) {
      const detail = fsCompile.error ? fsCompile.error.message : (fsCompile.stderr || fsCompile.stdout || "").trim();
      return {
        status: "failed",
        rel,
        error: `FAIL [freestanding] ${rel}\n${detail}`,
      };
    }
  }

  const optFlags = releaseMode ? ["-O3", "-march=native", "-flto"] : ["-O2"];
  const cc = await runProcess("clang", [
    "-std=c23",
    ...optFlags,
    "-pthread",
    "-DMS_TEST_MAIN",
    cPath,
    "-lm",
    "-o",
    binPath,
  ]);
  if (cc.error || cc.status !== 0) {
    const detail = cc.error ? cc.error.message : (cc.stderr || cc.stdout || "").trim();
    return {
      status: "failed",
      rel,
      error: `FAIL [clang] ${rel}\n${detail}`,
    };
  }

  fs.mkdirSync(path.join(testRunDir, "dist"), { recursive: true });
  const tblbSrc = path.join(nativeRoot, "packages", "compiler", "gen", "modelscript.tblb");
  const tblbDstDir = path.join(testRunDir, "packages", "compiler", "gen");
  const tblbDst = path.join(tblbDstDir, "modelscript.tblb");
  if (fs.existsSync(tblbSrc) && !fs.existsSync(tblbDst)) {
    fs.mkdirSync(tblbDstDir, { recursive: true });
    fs.symlinkSync(tblbSrc, tblbDst);
  }
  const exec = await runProcess(binPath, [], { cwd: testRunDir, timeoutMs: 30000 });
  const execOk =
    !exec.error && !exec.timedOut && (expectTrap ? exec.status !== 0 || exec.signal !== null : exec.status === 0);
  if (!execOk) {
    const parts = [];
    if (exec.timedOut) parts.push("timed out after 30000 ms");
    if (exec.error) parts.push(exec.error.message);
    const output = (exec.stderr || exec.stdout || "").trim();
    if (output) parts.push(output);
    const msg = parts.join("\n");
    return {
      status: "failed",
      rel,
      error: `FAIL [run] ${rel} (status=${exec.status}, signal=${exec.signal}, expectTrap=${expectTrap})${msg ? `\n${msg}` : ""}`,
    };
  }

  return { status: "passed", rel };
}

async function run() {
  const testFiles = discoverTests(targets.length > 0 ? targets : defaultTargets());
  const results = new Array(testFiles.length);
  const workerCount = Math.min(jobs, Math.max(1, testFiles.length));
  const tStart = performance.now();

  let nextIndex = 0;
  const worker = async () => {
    while (true) {
      const i = nextIndex++;
      if (i >= testFiles.length) return;
      try {
        results[i] = await runSingleTest(testFiles[i], i);
      } catch (err) {
        const rel = path.relative(nativeRoot, testFiles[i]);
        results[i] = {
          status: "failed",
          rel,
          error: `FAIL [harness] ${rel}\n${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const r of results) {
    if (r.status === "passed") {
      passed++;
    } else if (r.status === "skipped") {
      skipped++;
    } else {
      failed++;
      console.error(r.error);
    }
  }

  const ms = (performance.now() - tStart).toFixed(0);
  console.log(`C23 tests: ${passed} passed, ${failed} failed, ${skipped} skipped (${ms} ms)`);
  if (failed > 0) process.exitCode = 1;
}

try {
  await run();
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

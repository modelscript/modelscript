#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { NeedsSubprocessError, runWasmSync } from "../host/run-wasm.mjs";
import { lowerWasmToDae } from "../host/dae-lowerer.mjs";
import { initBltWasm } from "../../runtime/dist/analysis/wasm_blt.js";
import { simulateArenaAsync } from "../../simulate/dist/core/simulate-arena.js";
import { runBootstrapCoreSuite } from "./suites/bootstrap-core.mjs";
import { runCpuBackendsSuite } from "./suites/cpu-backends.mjs";
import { runCpu6502Suite } from "./suites/cpu-6502.mjs";
import { runDslAndGpuSuite } from "./suites/dsl-and-gpu.mjs";
import { runExtraSuites } from "./suites/dsl-gpu-extra.mjs";
import { runStdAndPassesSuite } from "./suites/dsl-std-extra.mjs";
import { runZeroCostStdlibDaeSuite } from "./suites/zero-cost-stdlib-dae.mjs";
import { runRtosKernelSuite } from "./suites/rtos-kernel.mjs";
import { runPortedStdlibParitySuite } from "./suites/ported-stdlib-parity.mjs";
import { runMicrokernelSuite } from "./suites/microkernel.mjs";
import { runPowerLanguagesSuite } from "./suites/power-languages.mjs";
import { runSysml2Suite } from "./suites/sysml2.mjs";
import { runPolyglotImportSuite } from "./suites/polyglot-import.mjs";
import { runSyntaxMigrationSuite } from "./suites/syntax-migration.mjs";

const realPkgDir = path.resolve(import.meta.dirname, "..");
const runWasm = path.join(realPkgDir, "host/run-wasm.mjs");

let onlyStage = null;
let fromStage = 1;
let skipBootstrap = false;
let showTiming = false;
let jobs = Math.min(9, Math.max(1, os.availableParallelism()));
let workerGroup = null;
let workerDir = null;
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith("--only=")) onlyStage = Number(arg.slice("--only=".length));
  else if (arg.startsWith("--from=")) fromStage = Number(arg.slice("--from=".length));
  else if (arg === "--skip-bootstrap") skipBootstrap = true;
  else if (arg === "--timing") showTiming = true;
  else if (arg.startsWith("--jobs=")) jobs = Math.max(1, Number(arg.slice("--jobs=".length)) || 1);
  else if (arg.startsWith("--worker-group=")) workerGroup = arg.slice("--worker-group=".length);
  else if (arg.startsWith("--worker-dir=")) workerDir = path.resolve(arg.slice("--worker-dir=".length));
}

const pkgDir = workerDir || realPkgDir;

function shouldRun(n) {
  if (skipBootstrap && n === 1 && fs.existsSync(path.join(pkgDir, "dist/msx.wasm"))) {
    return false;
  }
  if (onlyStage !== null) return n === onlyStage;
  return n >= fromStage;
}

const MS_TARGET_WASM = {
  x86_64: "dist/arch_x86_64.wasm",
  "x86_64-baremetal": "dist/arch_x86_64_baremetal.wasm",
  "x86_64-win64": "dist/arch_x86_64_pe64.wasm",
  "x86_64-uefi": "dist/arch_x86_64_uefi64.wasm",
  "aarch64-linux": "dist/arch_aarch64_elf64.wasm",
  "aarch64-baremetal": "dist/arch_aarch64_baremetal.wasm",
  "aarch64-uefi": "dist/arch_aarch64_uefi64.wasm",
  "riscv32-baremetal": "dist/arch_riscv32_baremetal.wasm",
  "riscv32-elf": "dist/arch_riscv32_elf32.wasm",
  "uno-r4": "dist/arch_thumbv7em.wasm",
  "6502-sim": "dist/arch_6502.wasm",
  c64: "dist/arch_6502.wasm",
  nes: "dist/arch_6502.wasm",
  "6502-rom": "dist/arch_6502.wasm",
  spirv: "dist/arch_spirv.wasm",
  amdgpu: "dist/arch_amdgpu.wasm",
  "intel-xe": "dist/arch_intel_xe.wasm",
  wgsl: "dist/arch_wgsl.wasm",
  c99: "dist/c_emitter.wasm",
  interp: "dist/interp.wasm",
};

function tryResolveMsFastWasm(msArgs) {
  if (msArgs.length === 0) return null;
  const sub = msArgs[0];
  if (sub === "fmt") return { wasm: "dist/dsl_unparser.wasm", cliArgs: msArgs.slice(1), chmod755: null };
  if (sub === "diff") return { wasm: "dist/dsl_diff.wasm", cliArgs: msArgs.slice(1), chmod755: null };
  if (sub === "sim") return { wasm: "dist/dae_sim_cli.wasm", cliArgs: msArgs.slice(1), chmod755: null };

  const knownSubcmds = new Set([
    "dev", "login", "install", "add", "publish", "node", "build", "lsp",
    "build-lang", "lsp-lang", "lsp-sysml", "mcp", "psse", "sysml-sync",
    "verify", "omc", "modelica", "serve", "svd2ms", "flash",
  ]);
  if (knownSubcmds.has(sub)) return null;

  let target = null;
  let inputPath = null;
  let outPath = null;
  const extraFlags = [];
  for (let i = 0; i < msArgs.length; i++) {
    const a = msArgs[i];
    if (a.startsWith("--target=")) target = a.slice("--target=".length);
    else if (a === "-o" && i + 1 < msArgs.length) outPath = msArgs[++i];
    else if (a.startsWith("-")) extraFlags.push(a);
    else inputPath = a;
  }
  if (!target || !inputPath || !MS_TARGET_WASM[target]) return null;
  const wasm = MS_TARGET_WASM[target];
  if (!fs.existsSync(path.join(pkgDir, wasm))) return null;

  const cliArgs = [inputPath];
  if (target === "uno-r4" && !extraFlags.includes("--ra4m1")) cliArgs.push("--ra4m1");
  if (
    (target === "6502-sim" || target === "c64" || target === "nes" || target === "6502-rom") &&
    !extraFlags.some((f) => f.startsWith("--target="))
  ) {
    cliArgs.push(`--target=${target}`);
  }
  if (outPath && target !== "interp") cliArgs.push("-o", outPath);
  cliArgs.push(...extraFlags);
  return {
    wasm,
    cliArgs,
    chmod755: target === "x86_64" && outPath ? path.resolve(pkgDir, outPath) : null,
  };
}

const stats = { inProcessWasm: 0, subprocess: 0, inProcessMs: 0, compileCacheHit: 0, slowCalls: [] };
const t0All = performance.now();
const compileCache = new Map();

function tryRunCachedCompile(wasmRel, cliArgs) {
  // Match `[compilerWasm, inputMs, "-o", outPath, ...flags]` for static repo sources (backends/, dsl/, domains/, std/, src/)
  if (cliArgs.length < 3) return null;
  const outIdx = cliArgs.indexOf("-o");
  if (outIdx < 1 || outIdx + 1 >= cliArgs.length) return null;
  const inputRel = cliArgs[0];
  if (inputRel.startsWith("-")) return null;
  const normInput = inputRel.replace(/\\/g, "/");
  if (
    !normInput.startsWith("backends/") &&
    !normInput.startsWith("dsl/") &&
    !normInput.startsWith("domains/") &&
    !normInput.startsWith("std/") &&
    !normInput.startsWith("src/")
  ) {
    return null;
  }
  const compilerPath = path.resolve(pkgDir, wasmRel);
  const inputPath = path.resolve(pkgDir, inputRel);
  const outPath = path.resolve(pkgDir, cliArgs[outIdx + 1]);
  if (!fs.existsSync(compilerPath) || !fs.existsSync(inputPath)) return null;

  const compilerSt = fs.statSync(compilerPath);
  const inputSt = fs.statSync(inputPath);
  const extra = cliArgs.filter((_, idx) => idx !== 0 && idx !== outIdx && idx !== outIdx + 1);
  const key = `${compilerPath}|${compilerSt.mtimeMs}|${compilerSt.size}|${inputPath}|${inputSt.mtimeMs}|${inputSt.size}|${extra.join(" ")}`;

  const hit = compileCache.get(key);
  if (hit) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, hit.outBytes);
    stats.compileCacheHit++;
    return { status: 0, stdout: hit.stdout, stderr: "" };
  }

  const res = runWasmSync(wasmRel, cliArgs, { cwd: pkgDir, captureStdout: true, captureStderr: false });
  stats.inProcessWasm++;
  if (res.status === 0 && fs.existsSync(outPath)) {
    compileCache.set(key, { outBytes: fs.readFileSync(outPath), stdout: res.stdout });
  }
  return res;
}

function execInProcessOrSubprocess(cmd, args, opts = {}) {
  const start = showTiming ? performance.now() : 0;
  let result;
  try {
    if (cmd === "node" && args.length >= 2 && path.resolve(pkgDir, args[0]) === runWasm) {
      try {
        const cachedRes = tryRunCachedCompile(args[1], args.slice(2));
        if (cachedRes) {
          result = cachedRes;
        } else {
          const res = runWasmSync(args[1], args.slice(2), {
            cwd: pkgDir,
            captureStdout: true,
            captureStderr: opts.captureStderr ?? false,
          });
          stats.inProcessWasm++;
          result = res;
        }
      } catch (err) {
        if (!(err instanceof NeedsSubprocessError)) throw err;
        stats.subprocess++;
        try {
          const stdout = execFileSync(cmd, args, { cwd: pkgDir, encoding: "utf8" });
          result = { status: 0, stdout, stderr: "" };
        } catch (subErr) {
          result = { status: subErr.status ?? 1, stdout: subErr.stdout ?? "", stderr: subErr.stderr ?? "" };
        }
      }
    } else if (cmd === "node" && args.length >= 2 && args[0] === "host/ms.mjs") {
      const fast = tryResolveMsFastWasm(args.slice(1));
      if (fast) {
        try {
          const res = runWasmSync(fast.wasm, fast.cliArgs, {
            cwd: pkgDir,
            captureStdout: true,
            captureStderr: opts.captureStderr ?? false,
          });
          if (res.status === 0 && fast.chmod755 && fs.existsSync(fast.chmod755)) {
            fs.chmodSync(fast.chmod755, 0o755);
          }
          stats.inProcessMs++;
          result = res;
        } catch (err) {
          if (!(err instanceof NeedsSubprocessError)) throw err;
          stats.subprocess++;
          try {
            const stdout = execFileSync(cmd, args, { cwd: pkgDir, encoding: "utf8" });
            result = { status: 0, stdout, stderr: "" };
          } catch (subErr) {
            result = { status: subErr.status ?? 1, stdout: subErr.stdout ?? "", stderr: subErr.stderr ?? "" };
          }
        }
      } else {
        stats.subprocess++;
        try {
          const stdout = execFileSync(cmd, args, { cwd: pkgDir, encoding: "utf8" });
          result = { status: 0, stdout, stderr: "" };
        } catch (subErr) {
          result = { status: subErr.status ?? 1, stdout: subErr.stdout ?? "", stderr: subErr.stderr ?? "" };
        }
      }
    } else {
      stats.subprocess++;
      try {
        const stdout = execFileSync(cmd, args, { cwd: pkgDir, encoding: "utf8" });
        result = { status: 0, stdout, stderr: "" };
      } catch (subErr) {
        result = { status: subErr.status ?? 1, stdout: subErr.stdout ?? "", stderr: subErr.stderr ?? "" };
      }
    }
  } finally {
    if (showTiming) {
      const ms = performance.now() - start;
      if (ms > 50) {
        stats.slowCalls.push({ ms, label: `${cmd} ${args.slice(0, 3).join(" ")}` });
      }
    }
  }
  return result;
}

function run(cmd, args, opts) {
  const res = execInProcessOrSubprocess(cmd, args, { captureStderr: opts?.stdio === "pipe" });
  if (res.status !== 0) {
    const err = new Error(`Command failed with exit ${res.status}: ${cmd} ${args.join(" ")}`);
    err.status = res.status;
    err.stdout = res.stdout;
    err.stderr = res.stderr;
    throw err;
  }
  return res.stdout;
}

function runExpectExit(cmd, args, expectedExit) {
  const res = execInProcessOrSubprocess(cmd, args, { captureStderr: true });
  assert.equal(res.status, expectedExit, `Expected exit ${expectedExit}, got ${res.status}`);
}

const isFiltered = onlyStage !== null || fromStage > 1;
const ctx = {
  pkgDir,
  run,
  runExpectExit,
  runWasm,
  shouldRun,
  isFiltered,
  lowerWasmToDae,
  initBltWasm,
  simulateArenaAsync,
};

const SUITE_GROUPS = {
  "cpu-backends": async () => {
    await runCpuBackendsSuite(ctx);
  },
  "dsl-std-extra": async () => {
    await runStdAndPassesSuite(ctx);
  },
  "rtos-kernel": async () => {
    await runRtosKernelSuite(ctx);
  },
  "zero-cost-dae": async () => {
    await runZeroCostStdlibDaeSuite(ctx);
  },
  "microkernel": async () => {
    await runMicrokernelSuite(ctx);
  },
  "ported-parity": async () => {
    await runPortedStdlibParitySuite(ctx);
  },
  "dsl-gpu": async () => {
    await runDslAndGpuSuite(ctx);
    await runExtraSuites(ctx);
  },
  "misc-suites": async () => {
    await runCpu6502Suite(ctx);
    await runPowerLanguagesSuite(ctx);
    await runSysml2Suite(ctx);
    await runPolyglotImportSuite(ctx);
    if (!(await runSyntaxMigrationSuite())) process.exit(1);
  },
  "extra-scripts": async () => {
    run("node", ["tests/test-gfx.mjs"]);
    run("node", ["tests/test-scicomp-ml-nn.mjs"]);
    run("node", ["tests/test-autodiff-pass.mjs"]);
    run("node", ["tests/test-ml-phase1.mjs"]);
    run("node", ["tests/test-ml-phase2.mjs"]);
    run("node", ["tests/test-ml-phase3.mjs"]);
    run("node", ["tests/test-ml-phase5.mjs"]);
    run("node", ["tests/test-ml-phase6.mjs"]);
    run("node", ["tests/test-ml-phase7.mjs"]);
    run("node", ["tests/test-ml-phase8.mjs"]);
    run("node", ["tests/test-lsp-projection.mjs"]);
  },
};

function createWorkerDir(groupName) {
  const baseTmp = fs.existsSync("/dev/shm") ? "/dev/shm" : os.tmpdir();
  const root = fs.mkdtempSync(path.join(baseTmp, `msx-test-${groupName}-`));
  const realLangs = path.resolve(realPkgDir, "../../languages");
  if (fs.existsSync(realLangs)) {
    fs.symlinkSync(realLangs, path.join(root, "languages"));
  }
  const dir = path.join(root, "packages", "compiler");
  fs.mkdirSync(dir, { recursive: true });
  for (const entry of fs.readdirSync(realPkgDir)) {
    if (entry === "dist" || entry === ".cache") continue;
    fs.symlinkSync(path.join(realPkgDir, entry), path.join(dir, entry));
  }
  const realDist = path.join(realPkgDir, "dist");
  const workDist = path.join(dir, "dist");
  fs.mkdirSync(workDist, { recursive: true });
  for (const name of fs.readdirSync(realDist)) {
    if (name.startsWith("tmp_") || name === "msx-lsp-tblb.wasm") continue;
    const src = path.join(realDist, name);
    if (fs.statSync(src).isFile()) {
      fs.copyFileSync(src, path.join(workDist, name));
    }
  }
  return dir;
}

function runWorkerGroupSubprocess(groupName, wDir) {
  return new Promise((resolve, reject) => {
    const selfScript = path.join(realPkgDir, "tests/run-tests.mjs");
    const args = [selfScript, `--worker-group=${groupName}`, `--worker-dir=${wDir}`];
    if (showTiming) args.push("--timing");
    const child = spawn("node", args, {
      cwd: wDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let errOut = "";
    child.stdout.on("data", (d) => {
      out += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      errOut += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ groupName, out, errOut });
      } else {
        const e = new Error(`Suite group '${groupName}' failed with exit code ${code}\n${out}\n${errOut}`);
        reject(e);
      }
    });
  });
}

if (workerGroup) {
  const fn = SUITE_GROUPS[workerGroup];
  if (!fn) {
    console.error(`Unknown --worker-group=${workerGroup}`);
    process.exit(1);
  }
  await fn();
} else if (!isFiltered && jobs > 1) {
  await runBootstrapCoreSuite(ctx);
  const groupNames = Object.keys(SUITE_GROUPS);
  const workerDirs = [];
  let nextIdx = 0;
  let firstErr = null;

  async function workerLoop() {
    while (nextIdx < groupNames.length && !firstErr) {
      const name = groupNames[nextIdx++];
      const wDir = createWorkerDir(name);
      workerDirs.push(wDir);
      try {
        const res = await runWorkerGroupSubprocess(name, wDir);
        if (res.out) process.stdout.write(res.out);
        if (res.errOut) process.stderr.write(res.errOut);
      } catch (err) {
        if (!firstErr) firstErr = err;
      }
    }
  }

  try {
    const poolSize = Math.min(jobs, groupNames.length);
    await Promise.all(Array.from({ length: poolSize }, () => workerLoop()));
    if (firstErr) throw firstErr;
  } finally {
    for (const d of workerDirs) {
      fs.rmSync(path.resolve(d, "../.."), { recursive: true, force: true });
    }
  }
} else {
  await runBootstrapCoreSuite(ctx);
  await runCpuBackendsSuite(ctx);
  await runCpu6502Suite(ctx);
  await runDslAndGpuSuite(ctx);
  await runExtraSuites(ctx);
  await runStdAndPassesSuite(ctx);
  await runZeroCostStdlibDaeSuite(ctx);
  await runRtosKernelSuite(ctx);
  await runPortedStdlibParitySuite(ctx);
  await runMicrokernelSuite(ctx);
  await runPowerLanguagesSuite(ctx);
  await runSysml2Suite(ctx);
  await runPolyglotImportSuite(ctx);
  if (!isFiltered || onlyStage === 993) {
    if (!(await runSyntaxMigrationSuite())) process.exit(1);
  }
  if (!isFiltered || onlyStage === 997) {
    run("node", ["tests/test-gfx.mjs"]);
  }
  if (!isFiltered || onlyStage === 998) {
    run("node", ["tests/test-scicomp-ml-nn.mjs"]);
    run("node", ["tests/test-autodiff-pass.mjs"]);
    run("node", ["tests/test-ml-phase1.mjs"]);
    run("node", ["tests/test-ml-phase2.mjs"]);
    run("node", ["tests/test-ml-phase3.mjs"]);
    run("node", ["tests/test-ml-phase5.mjs"]);
    run("node", ["tests/test-ml-phase6.mjs"]);
    run("node", ["tests/test-ml-phase7.mjs"]);
    run("node", ["tests/test-ml-phase8.mjs"]);
  }
  if (!isFiltered || onlyStage === 999) {
    run("node", ["tests/test-lsp-projection.mjs"]);
  }
}

if (showTiming) {
  const totalSec = ((performance.now() - t0All) / 1000).toFixed(2);
  console.log(
    `\n[timing] total=${totalSec}s inProcessWasm=${stats.inProcessWasm} inProcessMs=${stats.inProcessMs} compileCacheHit=${stats.compileCacheHit} subprocess=${stats.subprocess}`,
  );
  stats.slowCalls.sort((a, b) => b.ms - a.ms);
  for (const item of stats.slowCalls.slice(0, 15)) {
    console.log(`  ${item.ms.toFixed(0)}ms  ${item.label}`);
  }
}
console.log("All @modelscript/compiler tests passed!");

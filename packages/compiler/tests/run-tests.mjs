#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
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

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasm = path.join(pkgDir, "host/run-wasm.mjs");

let onlyStage = null;
let fromStage = 1;
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith("--only=")) onlyStage = Number(arg.slice("--only=".length));
  else if (arg.startsWith("--from=")) fromStage = Number(arg.slice("--from=".length));
}

function shouldRun(n) {
  if (onlyStage !== null) return n === onlyStage;
  return n >= fromStage;
}

function run(cmd, args) {
  return execFileSync(cmd, args, { cwd: pkgDir, encoding: "utf8" });
}

function runExpectExit(cmd, args, expectedExit) {
  try {
    execFileSync(cmd, args, { cwd: pkgDir, encoding: "utf8" });
    assert.equal(0, expectedExit, `Expected exit ${expectedExit}, got 0`);
  } catch (err) {
    assert.equal(err.status, expectedExit, `Expected exit ${expectedExit}, got ${err.status}`);
  }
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
if (!isFiltered || onlyStage === 997) {
  run("node", ["tests/test-gfx.mjs"]);
}
if (!isFiltered || onlyStage === 998) {
  run("node", ["tests/test-scicomp-ml-nn.mjs"]);
  run("node", ["tests/test-autodiff-pass.mjs"]);
}
if (!isFiltered || onlyStage === 999) {
  run("node", ["tests/test-lsp-projection.mjs"]);
}

console.log("All @modelscript/compiler tests passed!");

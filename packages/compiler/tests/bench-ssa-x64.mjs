#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasm = path.join(pkgDir, "host/run-wasm.mjs");
const benchSrc = "tests/ssa-opt-bench.ms";

function compileStep(cmd, args) {
  execFileSync(cmd, args, { cwd: pkgDir, stdio: "inherit" });
}

function runBestOfN(cmd, args, runs = 3) {
  let bestMs = Infinity;
  let exitCode = -1;
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    const res = spawnSync(cmd, args, { cwd: pkgDir, stdio: "inherit" });
    const dt = performance.now() - t0;
    if (res.error) throw res.error;
    assert.equal(
      res.status,
      42,
      `Target "${cmd} ${args.join(" ")}" exited with ${res.status}, expected 42`,
    );
    exitCode = res.status;
    if (dt < bestMs) bestMs = dt;
  }
  return { exitCode, bestMs };
}

console.log("Compiling tests/ssa-opt-bench.ms across targets...");

const ssaElf = path.join(pkgDir, "dist/bench_ssa_x64.elf");
compileStep("node", [runWasm, "dist/arch_x86_64.wasm", benchSrc, "-o", "dist/bench_ssa_x64.elf"]);
fs.chmodSync(ssaElf, 0o755);

const legacyElf = path.join(pkgDir, "dist/bench_legacy_x64.elf");
compileStep("node", [runWasm, "dist/arch_x86_64.wasm", benchSrc, "--no-ssa", "-o", "dist/bench_legacy_x64.elf"]);
fs.chmodSync(legacyElf, 0o755);

compileStep("node", [runWasm, "dist/arch_wasm.wasm", benchSrc, "-o", "dist/bench_wasm.wasm"]);

const cEmitterPath = path.join(pkgDir, "dist/c_emitter.wasm");
const hasCEmitter = fs.existsSync(cEmitterPath);
if (hasCEmitter) {
  compileStep("node", [runWasm, "dist/c_emitter.wasm", benchSrc, "-o", "dist/bench_c99.c"]);
  compileStep("cc", ["-O3", "dist/bench_c99.c", "-o", "dist/bench_c99.bin"]);
} else {
  console.log("Skipping C99 (-O3): dist/c_emitter.wasm not built.");
}

console.log("Benchmarking (best of 3 runs, asserting exit code 42)...");

const ssaRes = runBestOfN(ssaElf, []);
const legacyRes = runBestOfN(legacyElf, []);
const wasmRes = runBestOfN("node", [runWasm, "dist/bench_wasm.wasm"]);
const results = [
  { target: "x86_64 ELF64 (SSA)", ...ssaRes },
  { target: "x86_64 ELF64 (--no-ssa)", ...legacyRes },
  { target: "WASM32 (run-wasm)", ...wasmRes },
];

if (hasCEmitter) {
  const c99Res = runBestOfN(path.join(pkgDir, "dist/bench_c99.bin"), []);
  results.push({ target: "C99 (cc -O3)", ...c99Res });
}

const baselineMs = legacyRes.bestMs;
const wTarget = 24;
const wExit = 4;
const wTime = 10;
const wSpeed = 17;

console.log("");
console.log(
  `${"Target".padEnd(wTarget)} | ${"Exit".padStart(wExit)} | ${"Time (ms)".padStart(wTime)} | ${"Speedup vs Legacy".padStart(wSpeed)}`,
);
console.log(
  `${"-".repeat(wTarget)}-+-${"-".repeat(wExit)}-+-${"-".repeat(wTime)}-+-${"-".repeat(wSpeed)}`,
);
for (const row of results) {
  const speedup = baselineMs / row.bestMs;
  console.log(
    `${row.target.padEnd(wTarget)} | ${String(row.exitCode).padStart(wExit)} | ${row.bestMs.toFixed(2).padStart(wTime)} | ${(speedup.toFixed(2) + "x").padStart(wSpeed)}`,
  );
}
console.log("");

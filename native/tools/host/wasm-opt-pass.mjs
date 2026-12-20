#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Optional Binaryen `wasm-opt -O3` release post-pass for ModelScript WASM artifacts.
//
// Usage:
//   node tools/host/wasm-opt-pass.mjs <input.wasm> [output.wasm] [--level=-O3]
//   node tools/host/wasm-opt-pass.mjs dist/msc.wasm dist/msc.opt.wasm
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const levelArg = args.find((a) => a.startsWith("--level="));
const optLevel = levelArg ? levelArg.slice("--level=".length) : "-O3";
const positional = args.filter((a) => !a.startsWith("--"));

if (positional.length === 0) {
  console.error("Usage: node tools/host/wasm-opt-pass.mjs <input.wasm> [output.wasm] [--level=-O3]");
  process.exit(1);
}

const inputPath = path.resolve(positional[0]);
const outputPath = positional[1] ? path.resolve(positional[1]) : inputPath;

if (!fs.existsSync(inputPath)) {
  console.error(`Missing input WASM: ${inputPath}`);
  process.exit(1);
}

const whichRes = spawnSync("wasm-opt", ["--version"], { encoding: "utf8" });
if (whichRes.error || whichRes.status !== 0) {
  console.log(
    "wasm-opt not found on PATH; skipping Binaryen post-pass (install binaryen to enable -O3 WASM optimization).",
  );
  if (outputPath !== inputPath) {
    fs.copyFileSync(inputPath, outputPath);
  }
  process.exit(0);
}

const beforeBytes = fs.statSync(inputPath).size;
const flags = [
  optLevel,
  "--enable-simd",
  "--enable-bulk-memory",
  "--enable-sign-ext",
  "--enable-nontrapping-float-to-int",
  "--enable-mutable-globals",
  "--enable-threads",
  "--enable-tail-call",
  "--enable-gc",
  "--enable-reference-types",
  inputPath,
  "-o",
  outputPath,
];

const res = spawnSync("wasm-opt", flags, { encoding: "utf8", stdio: "inherit" });
if (res.status !== 0) {
  process.exit(res.status ?? 1);
}

const afterBytes = fs.statSync(outputPath).size;
const deltaPct = beforeBytes > 0 ? (((afterBytes - beforeBytes) / beforeBytes) * 100).toFixed(1) : "0.0";
console.log(`wasm-opt ${optLevel}: ${beforeBytes} B -> ${afterBytes} B (${deltaPct}%)`);

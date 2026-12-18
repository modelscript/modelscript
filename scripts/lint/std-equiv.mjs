#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * std-equiv.mjs — Compile a fixed corpus with dist/msx.wasm and record/verify SHA-256 hashes.
 *
 * Usage:
 *   node scripts/lint/std-equiv.mjs --record
 *   node scripts/lint/std-equiv.mjs --check
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const compilerDir = path.join(repoRoot, "packages/compiler");
const cacheDir = path.join(compilerDir, ".cache");
const baselinePath = path.join(cacheDir, "std-equiv-baseline.json");
const runWasm = path.join(compilerDir, "host/run-wasm.mjs");
const msxWasm = path.join(compilerDir, "dist/msx.wasm");

const CORPUS = [
  "src/main-full.ms",
  "backends/x86_64/elf64.ms",
  "backends/wasm/wasm.ms",
  "tests/core-packages-test.ms",
  "tests/dae-stdlib-test.ms",
];

function compileAndHash(entry) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const outName = entry.replace(/[/\\]/g, "_") + ".wasm";
  const outPath = path.join(cacheDir, outName);
  execFileSync("node", [runWasm, msxWasm, entry, "-o", outPath], {
    cwd: compilerDir,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const bytes = fs.readFileSync(outPath);
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  return { size: bytes.length, sha256 };
}

const args = new Set(process.argv.slice(2));
const mode = args.has("--record") ? "record" : "check";

const results = {};
for (const entry of CORPUS) {
  results[entry] = compileAndHash(entry);
}

if (mode === "record") {
  fs.writeFileSync(baselinePath, JSON.stringify({ recordedAt: new Date().toISOString(), results }, null, 2) + "\n");
  console.log(`std-equiv: recorded baseline to ${path.relative(repoRoot, baselinePath)}`);
  for (const [k, v] of Object.entries(results)) {
    console.log(`  ${k}: ${v.size} B (${v.sha256.slice(0, 12)})`);
  }
} else {
  if (!fs.existsSync(baselinePath)) {
    console.error(`std-equiv: no baseline found at ${baselinePath}; run with --record first`);
    process.exit(1);
  }
  const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8")).results;
  let diffs = 0;
  for (const [k, v] of Object.entries(results)) {
    const prev = baseline[k];
    if (!prev) {
      console.log(`  [NEW] ${k}: ${v.size} B (${v.sha256.slice(0, 12)})`);
      continue;
    }
    if (prev.sha256 !== v.sha256) {
      diffs++;
      console.log(
        `  [DIFF] ${k}: ${prev.size} B (${prev.sha256.slice(0, 12)}) -> ${v.size} B (${v.sha256.slice(0, 12)})`,
      );
    } else {
      console.log(`  [OK] ${k}: ${v.size} B (${v.sha256.slice(0, 12)})`);
    }
  }
  if (diffs > 0) {
    console.log(`std-equiv: ${diffs} corpus target(s) changed`);
    process.exit(1);
  }
  console.log(`std-equiv: all ${Object.keys(results).length} targets match baseline`);
}

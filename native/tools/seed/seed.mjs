#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Seed chain tooling for the self-hosted compiler.
//
//   node tools/seed/seed.mjs build      seed -> gen1 -> gen2 -> gen3 (gen2 == gen3), installs dist/msc.wasm
//   node tools/seed/seed.mjs verify     also builds the cold-start chain (asc -> stage0 -> current sources)
//                                       and requires its fixed point to equal the seed chain's
//   node tools/seed/seed.mjs update     promotes dist/msc.wasm to tools/seed/msc.wasm (after a verified build)
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const nativeRoot = path.resolve(import.meta.dirname, "..", "..");
const dist = path.join(nativeRoot, "dist");
const seedWasm = path.join(nativeRoot, "tools", "seed", "msc.wasm");
const runWasm = path.join(nativeRoot, "tools", "host", "run-wasm.mjs");

const sh = (cmd, args) => execFileSync(cmd, args, { cwd: nativeRoot, stdio: "inherit" });
const compile = (compilerWasm, entry, out) => sh("node", [runWasm, compilerWasm, entry, "-o", out]);
const same = (a, b) => Buffer.compare(fs.readFileSync(a), fs.readFileSync(b)) === 0;
const rel = (p) => path.relative(nativeRoot, p);

function fixedPoint(start, tag) {
  fs.mkdirSync(dist, { recursive: true });
  const entry = "packages/compiler/src/main.ms";
  let prev = start;
  const gens = [];
  for (let i = 1; i <= 3; i++) {
    const out = path.join(dist, `${tag}_gen${i}.wasm`);
    compile(prev, entry, out);
    gens.push(out);
    prev = out;
  }
  if (!same(gens[1], gens[2])) throw new Error(`${tag}: gen2 != gen3 (no fixed point)`);
  return gens[2];
}

function build() {
  if (!fs.existsSync(seedWasm))
    throw new Error(`Missing ${rel(seedWasm)}; run 'seed:update' once a verified build exists.`);
  const out = fixedPoint(seedWasm, "seed");
  fs.copyFileSync(out, path.join(dist, "msc.wasm"));
  console.log(`[seed] built dist/msc.wasm from ${rel(seedWasm)}`);
  return out;
}

function coldStart() {
  // asc -> stage0 fixed point (same as `pnpm run bootstrap` up to bootstrap.wasm).
  sh("node", [path.join(nativeRoot, "tools", "bootstrap", "prep.mjs")]);
  const asc = path.join(nativeRoot, "..", "node_modules", ".bin", "asc");
  sh(asc, ["dist/tools/bootstrap/main.ts", "--runtime", "stub", "-O", "-o", "dist/cold_stage1.wasm"]);
  compile("dist/cold_stage1.wasm", "tools/bootstrap/main.ms", "dist/cold_stage2.wasm");
  compile("dist/cold_stage2.wasm", "tools/bootstrap/main.ms", "dist/cold_stage3.wasm");
  if (!same(path.join(dist, "cold_stage2.wasm"), path.join(dist, "cold_stage3.wasm"))) {
    throw new Error("cold start: stage2 != stage3");
  }
  // stage0 compiles the current compiler sources directly, then converges to a fixed point.
  compile("dist/cold_stage2.wasm", "packages/compiler/src/main.ms", "dist/cold_msc0.wasm");
  return fixedPoint(path.join(dist, "cold_msc0.wasm"), "cold");
}

function verify() {
  const viaSeed = build();
  const viaCold = coldStart();
  if (!same(viaSeed, viaCold)) {
    throw new Error(
      "seed chain and cold-start chain produced different compilers (seed drift or non-reproducible build)",
    );
  }
  console.log("[seed] verified: seed chain == cold-start chain");
}

function update() {
  const msc = path.join(dist, "msc.wasm");
  if (!fs.existsSync(msc)) throw new Error("dist/msc.wasm missing; run a verified build first");
  fs.mkdirSync(path.dirname(seedWasm), { recursive: true });
  fs.copyFileSync(msc, seedWasm);
  console.log(`[seed] ${rel(seedWasm)} updated (${fs.statSync(seedWasm).size} bytes)`);
}

const commands = { build, verify, update };
const cmd = process.argv[2];
if (!commands[cmd]) {
  console.error("Usage: node tools/seed/seed.mjs <build|verify|update>");
  process.exit(1);
}
commands[cmd]();

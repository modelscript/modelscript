#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-C direct x86-64 self-hosting fixed-point verification harness.
//
// Stages:
//   1. gen1: compile packages/compiler/src/main.ms with seed msc (--emit=elf-x64)
//   2. gen2: run gen1 main.ms --emit=elf-x64 -o gen2 (ZERO gcc/clang/libc/Node!)
//   3. gen3: run gen2 main.ms --emit=elf-x64 -o gen3 (ZERO gcc/clang/libc/Node!)
//   4. Assert gen2 == gen3 byte-for-byte (SHA-256 + Buffer.equals).
//   5. Optional parity check: run gen2 main.ms -o msc_from_x64.wasm and compare
//      against dist/msc.wasm (or --compare-wasm=<path>).
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createHostImports, nativeRoot } from "./run-wasm.mjs";

const args = process.argv.slice(2);
const compilerArg = args.find((a) => a.startsWith("--compiler="));
const workDirArg = args.find((a) => a.startsWith("--work-dir="));
const compareWasmArg = args.find((a) => a.startsWith("--compare-wasm="));
const entryArg = args.find((a) => a.startsWith("--entry="));
const keep = args.includes("--keep");
const skipWasmCheck = args.includes("--skip-wasm-check");

const seedPath = compilerArg
  ? path.resolve(nativeRoot, compilerArg.slice("--compiler=".length))
  : process.env.MSC
    ? path.resolve(nativeRoot, process.env.MSC)
    : path.join(nativeRoot, "dist", "msc.wasm");

const compareWasmPath = compareWasmArg
  ? path.resolve(nativeRoot, compareWasmArg.slice("--compare-wasm=".length))
  : path.join(nativeRoot, "dist", "msc.wasm");

const workDir = workDirArg
  ? path.resolve(nativeRoot, workDirArg.slice("--work-dir=".length))
  : path.join(nativeRoot, "dist", `.x64-selfhost-${process.pid}`);

const mainMs = entryArg
  ? path.resolve(nativeRoot, entryArg.slice("--entry=".length))
  : path.join(nativeRoot, "packages", "compiler", "src", "main.ms");

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function isElfBinary(p) {
  try {
    const fd = fs.openSync(p, "r");
    const hdr = Buffer.alloc(4);
    fs.readSync(fd, hdr, 0, 4, 0);
    fs.closeSync(fd);
    return hdr[0] === 0x7f && hdr[1] === 0x45 && hdr[2] === 0x4c && hdr[3] === 0x46;
  } catch {
    return false;
  }
}

class HostExit extends Error {
  constructor(code) {
    super(`exit(${code})`);
    this.code = code;
  }
}

async function compileWithWasm(wasmPath, cliArgs, outFile) {
  const mod = await WebAssembly.compile(fs.readFileSync(wasmPath));
  let mem = null;
  let emitted = null;
  let stderr = "";
  const t0 = performance.now();
  const imports = createHostImports(() => mem, cliArgs, {
    onPrint() {},
    onEprint(s) {
      stderr += s;
    },
    onWriteFile(_p, buf) {
      emitted = buf;
      return 0;
    },
    onExit(code) {
      throw new HostExit(code);
    },
  });
  const inst = new WebAssembly.Instance(mod, imports);
  mem = inst.exports.memory;
  let exitCode = 0;
  try {
    exitCode = inst.exports.main() | 0;
  } catch (e) {
    if (e instanceof HostExit) exitCode = e.code;
    else {
      stderr += String(e);
      exitCode = 1;
    }
  }
  const ms = performance.now() - t0;
  if (exitCode !== 0 || !emitted) {
    throw new Error(`WASM compile failed (exit=${exitCode}): ${stderr.trim()}`);
  }
  fs.writeFileSync(outFile, emitted);
  return { ms, bytes: emitted };
}

function runNative(binPath, cliArgs, label) {
  const t0 = performance.now();
  const res = spawnSync(binPath, cliArgs, {
    cwd: nativeRoot,
    encoding: "utf8",
    timeout: 900000,
  });
  const ms = performance.now() - t0;
  if (res.status !== 0) {
    const detail = [
      `exit=${res.status}`,
      res.signal ? `signal=${res.signal}` : "",
      res.stderr ? `stderr=${res.stderr.trim()}` : "",
      res.stdout ? `stdout=${res.stdout.trim()}` : "",
    ]
      .filter(Boolean)
      .join(" ");
    throw new Error(`${label} failed: ${detail}`);
  }
  return ms;
}

async function main() {
  if (!fs.existsSync(seedPath)) {
    console.error(`Missing seed compiler: ${seedPath}`);
    process.exit(1);
  }
  fs.mkdirSync(workDir, { recursive: true });

  const gen1Path = path.join(workDir, "msc_gen1_x64");
  const gen2Path = path.join(workDir, "msc_gen2_x64");
  const gen3Path = path.join(workDir, "msc_gen3_x64");
  const wasmOutPath = path.join(workDir, "msc_from_x64.wasm");

  try {
    console.log(`Seed compiler: ${path.relative(nativeRoot, seedPath)}`);
    console.log(`Work dir:      ${path.relative(nativeRoot, workDir)}`);

    let gen1Ms;
    if (isElfBinary(seedPath)) {
      gen1Ms = runNative(seedPath, ["--no-cache", mainMs, "--emit=elf-x64", "-o", gen1Path], "gen1 (native seed)");
    } else {
      const r = await compileWithWasm(
        seedPath,
        ["--no-cache", mainMs, "--emit=elf-x64", "-o", "__mem__.elf"],
        gen1Path,
      );
      gen1Ms = r.ms;
    }
    fs.chmodSync(gen1Path, 0o755);
    const gen1Buf = fs.readFileSync(gen1Path);
    console.log(`gen1: ${gen1Buf.length} bytes | sha256=${sha256(gen1Buf).slice(0, 16)} | ${gen1Ms.toFixed(1)} ms`);

    const gen2Ms = runNative(gen1Path, ["--no-cache", mainMs, "--emit=elf-x64", "-o", gen2Path], "gen2 (gen1 -> x64)");
    fs.chmodSync(gen2Path, 0o755);
    const gen2Buf = fs.readFileSync(gen2Path);
    console.log(`gen2: ${gen2Buf.length} bytes | sha256=${sha256(gen2Buf).slice(0, 16)} | ${gen2Ms.toFixed(1)} ms`);

    const gen3Ms = runNative(gen2Path, ["--no-cache", mainMs, "--emit=elf-x64", "-o", gen3Path], "gen3 (gen2 -> x64)");
    fs.chmodSync(gen3Path, 0o755);
    const gen3Buf = fs.readFileSync(gen3Path);
    console.log(`gen3: ${gen3Buf.length} bytes | sha256=${sha256(gen3Buf).slice(0, 16)} | ${gen3Ms.toFixed(1)} ms`);

    const sameX64 = gen2Buf.equals(gen3Buf);
    if (!sameX64) {
      console.error(`FAIL: gen2 (${gen2Buf.length}B) != gen3 (${gen3Buf.length}B)`);
      process.exitCode = 1;
      return;
    }
    console.log(`FIXED-POINT PASS: gen2 == gen3 (${gen2Buf.length} bytes, zero gcc/clang calls!)`);

    if (!skipWasmCheck && fs.existsSync(compareWasmPath)) {
      const wasmMs = runNative(gen2Path, ["--no-cache", mainMs, "-o", wasmOutPath], "wasm parity (gen2 -> wasm)");
      const gotWasm = fs.readFileSync(wasmOutPath);
      const refWasm = fs.readFileSync(compareWasmPath);
      const wasmMatch = gotWasm.equals(refWasm);
      console.log(
        `wasm: got=${gotWasm.length}B (${sha256(gotWasm).slice(0, 16)}) ` +
          `ref=${refWasm.length}B (${sha256(refWasm).slice(0, 16)}) | ${wasmMs.toFixed(1)} ms | ` +
          (wasmMatch ? "EXACT MATCH" : "DIFFERS"),
      );
    }
  } finally {
    if (!keep) {
      try {
        fs.rmSync(workDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

await main();

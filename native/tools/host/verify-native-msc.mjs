#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Self-hosted native compiler verification harness (`msc_native`).
// Emits C23 for the full compiler, compiles with clang/gcc, verifies:
//   1. Byte-for-byte WASM identity: msc_native(main.ms) == msc_wasm(main.ms) (and == dist/msc.wasm when using default).
//   2. C23 self-hosting fixed point: c23_gen1 == msc_native(main.ms --emit=c23).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { nativeRoot } from "./run-wasm.mjs";

const args = process.argv.slice(2);
const compilerArg = args.find((a) => a.startsWith("--compiler="));
const optArg = args.find((a) => a.startsWith("--opt="));
const keepNative = args.includes("--keep");

const optFlag = optArg ? optArg.slice("--opt=".length) : "-O2";
if (!/^-O(?:[0-3sgz]|fast)?$/.test(optFlag)) {
  console.error(
    `Invalid --opt flag: ${optFlag || "(empty)"} (expected e.g. -O0, -O1, -O2, -O3, -Os, -Oz, -Og, -Ofast)`,
  );
  process.exit(1);
}
const defaultCompilerWasm = path.join(nativeRoot, "dist", "msc.wasm");
let compilerPath = defaultCompilerWasm;
if (compilerArg) {
  const rawCompiler = compilerArg.slice("--compiler=".length);
  if (!rawCompiler) {
    console.error("Invalid --compiler value: (empty)");
    process.exit(1);
  }
  compilerPath = path.resolve(nativeRoot, rawCompiler);
}
const isDefaultCompiler = path.resolve(compilerPath) === path.resolve(defaultCompilerWasm);

if (!fs.existsSync(compilerPath)) {
  console.error(`Missing compiler: ${compilerPath}`);
  process.exit(1);
}

const distDir = path.join(nativeRoot, "dist");
fs.mkdirSync(distDir, { recursive: true });

const mainEntry = "packages/compiler/src/main.ms";
const cGen1Path = path.join(distDir, "msc_native.c");
const cGen2Path = path.join(distDir, "msc_native_gen2.c");
const nativeBinPath = path.join(distDir, "msc_native");
const wasmFromNativePath = path.join(distDir, "msc_from_native.wasm");
const wasmFromWasmPath = path.join(distDir, "msc_from_wasm.wasm");
const runWasmScript = path.join(nativeRoot, "tools", "host", "run-wasm.mjs");

function runRefCompiler(cliArgs, label) {
  const isWasm = compilerPath.endsWith(".wasm");
  const cmd = isWasm ? process.execPath : compilerPath;
  const fullArgs = isWasm ? [runWasmScript, compilerPath, ...cliArgs] : cliArgs;
  const t0 = performance.now();
  const res = spawnSync(cmd, fullArgs, {
    cwd: nativeRoot,
    encoding: "utf8",
    timeout: 180000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const ms = performance.now() - t0;
  if (res.error) {
    throw new Error(`${label} failed to spawn: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const out = (res.stderr || res.stdout || "").trim();
    throw new Error(`${label} exited with status ${res.status}${res.signal ? ` (signal ${res.signal})` : ""}\n${out}`);
  }
  return { ms, stderr: (res.stderr || "").trim() };
}

function runNativeCompiler(cliArgs, label) {
  const t0 = performance.now();
  const res = spawnSync(nativeBinPath, cliArgs, {
    cwd: nativeRoot,
    encoding: "utf8",
    timeout: 180000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const ms = performance.now() - t0;
  if (res.error) {
    throw new Error(`${label} failed to spawn: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const out = (res.stderr || res.stdout || "").trim();
    throw new Error(`${label} exited with status ${res.status}${res.signal ? ` (signal ${res.signal})` : ""}\n${out}`);
  }
  return { ms, stderr: (res.stderr || "").trim() };
}

function pickCCompiler() {
  for (const cc of ["clang", "gcc"]) {
    const probe = spawnSync(cc, ["--version"], { encoding: "utf8" });
    if (!probe.error && probe.status === 0) return cc;
  }
  throw new Error("Neither clang nor gcc is available in PATH.");
}

function findFirstDiff(a, b) {
  const minLen = Math.min(a.length, b.length);
  for (let i = 0; i < minLen; i++) {
    if (a[i] !== b[i]) return i;
  }
  return a.length === b.length ? -1 : minLen;
}

function compareFiles(pathA, pathB) {
  const a = fs.readFileSync(pathA);
  const b = fs.readFileSync(pathB);
  const diffOffset = findFirstDiff(a, b);
  return {
    equal: diffOffset === -1,
    sizeA: a.length,
    sizeB: b.length,
    diffOffset,
    byteA: diffOffset >= 0 && diffOffset < a.length ? a[diffOffset] : null,
    byteB: diffOffset >= 0 && diffOffset < b.length ? b[diffOffset] : null,
  };
}

function fmtBytes(n) {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MiB (${n} B)`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB (${n} B)`;
  return `${n} B`;
}

function cleanup() {
  const resolvedCompiler = path.resolve(compilerPath);
  const toRemove = [cGen1Path, cGen2Path, wasmFromNativePath, wasmFromWasmPath];
  if (!keepNative) toRemove.push(nativeBinPath);
  for (const f of toRemove) {
    if (path.resolve(f) === resolvedCompiler) continue;
    fs.rmSync(f, { force: true });
  }
}

function assertExists(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`${label} did not produce expected output: ${path.relative(nativeRoot, filePath)}`);
  }
}

function main() {
  const relCompiler = path.relative(nativeRoot, compilerPath);
  console.log(`Verifying self-hosted native compiler (ref=${relCompiler}, opt=${optFlag}, keep=${keepNative})`);

  // 1. Emit C23 for the full compiler
  console.log("[1/6] Emitting C23 (gen1)...");
  const compilerSize = fs.statSync(compilerPath).size;
  const emitGen1 = runRefCompiler([mainEntry, "--emit=c23", "-o", "dist/msc_native.c"], "emit-c23-gen1");
  assertExists(cGen1Path, "emit-c23-gen1");
  const cGen1Size = fs.statSync(cGen1Path).size;

  // 2. Compile dist/msc_native.c with clang (or gcc fallback)
  const cc = pickCCompiler();
  console.log(`[2/6] Compiling dist/msc_native.c with ${cc} -std=c23 ${optFlag}...`);
  const ccArgs = ["-std=c23", optFlag, "-pthread", "-DMS_TEST_MAIN", cGen1Path, "-lm", "-o", nativeBinPath];
  const tCc0 = performance.now();
  const ccRes = spawnSync(cc, ccArgs, {
    cwd: nativeRoot,
    encoding: "utf8",
    timeout: 180000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const ccMs = performance.now() - tCc0;
  if (ccRes.error) {
    throw new Error(`${cc} failed to spawn: ${ccRes.error.message}`);
  }
  if (ccRes.status !== 0) {
    const out = (ccRes.stderr || ccRes.stdout || "").trim();
    throw new Error(`${cc} failed (status=${ccRes.status})\n${out}`);
  }
  assertExists(nativeBinPath, cc);
  const ccWarnings = (ccRes.stderr || "").trim();
  const nativeBinSize = fs.statSync(nativeBinPath).size;

  // 3. Run dist/msc_native to compile main.ms -> dist/msc_from_native.wasm
  console.log("[3/6] Running dist/msc_native -> dist/msc_from_native.wasm...");
  const nativeWasmBuild = runNativeCompiler([mainEntry, "-o", "dist/msc_from_native.wasm"], "msc_native-wasm");
  assertExists(wasmFromNativePath, "msc_native-wasm");

  // 4. Run reference WASM compiler to compile main.ms -> dist/msc_from_wasm.wasm
  console.log("[4/6] Running reference compiler -> dist/msc_from_wasm.wasm...");
  const refWasmBuild = runRefCompiler([mainEntry, "-o", "dist/msc_from_wasm.wasm"], "ref-wasm");
  assertExists(wasmFromWasmPath, "ref-wasm");

  // 5. Verify byte-for-byte WASM identity
  console.log("[5/6] Checking WASM byte-for-byte identity...");
  const wasmCmp = compareFiles(wasmFromNativePath, wasmFromWasmPath);
  let defaultCmp = null;
  if (isDefaultCompiler) {
    defaultCmp = compareFiles(wasmFromNativePath, defaultCompilerWasm);
  }

  // 6. Emit C23 gen2 with dist/msc_native and check fixed point
  console.log("[6/6] Running dist/msc_native --emit=c23 (gen2) & checking fixed point...");
  const emitGen2 = runNativeCompiler([mainEntry, "--emit=c23", "-o", "dist/msc_native_gen2.c"], "msc_native-c23-gen2");
  assertExists(cGen2Path, "msc_native-c23-gen2");
  const c23Cmp = compareFiles(cGen1Path, cGen2Path);

  const speedup = nativeWasmBuild.ms > 0 ? refWasmBuild.ms / nativeWasmBuild.ms : Infinity;
  const c23Speedup = emitGen2.ms > 0 ? emitGen1.ms / emitGen2.ms : Infinity;
  const wasmOk = wasmCmp.equal && (defaultCmp === null || defaultCmp.equal);
  const c23Ok = c23Cmp.equal;

  console.log("");
  console.log("| Metric | Value |");
  console.log("| --- | --- |");
  console.log(`| Reference compiler | \`${relCompiler}\` (${fmtBytes(compilerSize)}) |`);
  console.log(`| C compiler | \`${cc} -std=c23 ${optFlag}\` (${ccMs.toFixed(0)} ms) |`);
  console.log(`| Emitted C23 (gen1) | ${fmtBytes(cGen1Size)} |`);
  console.log(`| Native binary (\`msc_native\`) | ${fmtBytes(nativeBinSize)} |`);
  console.log(`| WASM output (\`msc_from_native.wasm\`) | ${fmtBytes(wasmCmp.sizeA)} |`);
  console.log(`| WASM output (\`msc_from_wasm.wasm\`) | ${fmtBytes(wasmCmp.sizeB)} |`);
  console.log(`| Ref WASM self-compile time | ${refWasmBuild.ms.toFixed(0)} ms |`);
  console.log(`| Native \`msc_native\` self-compile time | ${nativeWasmBuild.ms.toFixed(0)} ms |`);
  console.log(`| Self-compile speedup (WASM / Native) | ${speedup.toFixed(2)}x |`);
  console.log(`| Ref C23 emit time (gen1) | ${emitGen1.ms.toFixed(0)} ms |`);
  console.log(`| Native C23 emit time (gen2) | ${emitGen2.ms.toFixed(0)} ms |`);
  console.log(`| C23 emit speedup (WASM / Native) | ${c23Speedup.toFixed(2)}x |`);
  console.log(
    `| WASM byte-identity (\`native == wasm\`) | ${wasmCmp.equal ? "PASS" : `FAIL (offset ${wasmCmp.diffOffset}: ${wasmCmp.byteA} vs ${wasmCmp.byteB})`} |`,
  );
  if (defaultCmp !== null) {
    console.log(
      `| WASM byte-identity (\`native == dist/msc.wasm\`) | ${defaultCmp.equal ? "PASS" : `FAIL (offset ${defaultCmp.diffOffset}: ${defaultCmp.byteA} vs ${defaultCmp.byteB})`} |`,
    );
  }
  console.log(
    `| C23 fixed-point (\`c23_gen1 == c23_gen2\`) | ${c23Ok ? "PASS" : `FAIL (offset ${c23Cmp.diffOffset}: ${c23Cmp.byteA} vs ${c23Cmp.byteB})`} |`,
  );
  console.log("");

  if (ccWarnings.length > 0) {
    console.log(`C compiler warnings:\n${ccWarnings}\n`);
  }

  if (!wasmOk || !c23Ok) {
    console.error("FAIL: self-hosted native compiler verification failed.");
    process.exitCode = 1;
  } else {
    console.log("PASS: WASM byte-identity and C23 self-hosting fixed point verified.");
  }
}

try {
  main();
} catch (err) {
  console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  cleanup();
}

#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Parallel incremental `c23-split` native build driver for ModelScript (`msc`).
// Usage:
//   node tools/host/msc-build.mjs <input.ms> [-o <outBin>] [--cache-dir=<dir>]
//     [--jobs=N] [--opt=-O2] [--msc=<path>] [--release] [--keep] [--verbose]
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const nativeRoot = path.resolve(__dirname, "..", "..");

function printUsage(exitCode = 0) {
  const text = [
    "Usage: msc build [input.ms] [-o <outBin>] [options]",
    "       node tools/host/msc-build.mjs [input.ms] [-o <outBin>] [options]",
    "Default input when omitted: ./src/main.ms, ./main.ms, or ./packages/compiler/src/main.ms",
    "Options:",
    "  -o, --output <path>  Output native binary path",
    "  --cache-dir=<dir>    Cache directory for split C units and .o objects (default: .msc-cache)",
    "  --jobs=N             Max parallel clang jobs (default: min(cpus, 8))",
    "  --opt=<flag>         C optimization flag (default: -O2, or -O3 with --release)",
    "  --msc=<path>         Path to msc binary or .wasm compiler",
    "  --release            Build with -O3 -DNDEBUG",
    "  --keep               Keep split C directory after build",
    "  --verbose            Print detailed compiler/clang commands",
    "  -h, --help           Show this help message and exit",
  ].join("\n");
  if (exitCode === 0) console.log(text);
  else console.error(text);
  process.exit(exitCode);
}

function readFlagValue(argv, i, arg) {
  if (i + 1 >= argv.length) {
    console.error(`Missing value after ${arg}`);
    process.exit(1);
  }
  return argv[i + 1];
}

function parseArgs(argv) {
  let inputFile = null;
  let outBin = null;
  let cacheDir = null;
  let jobs = Math.max(1, Math.min(os.cpus().length, 8));
  let optFlag = null;
  let mscPath = null;
  let release = false;
  let keep = false;
  let verbose = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      printUsage(0);
    } else if (arg === "-o" || arg === "--output") {
      outBin = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg.startsWith("-o=")) {
      outBin = arg.slice(3);
    } else if (arg.startsWith("--output=")) {
      outBin = arg.slice("--output=".length);
    } else if (arg.startsWith("-o") && arg.length > 2) {
      outBin = arg.slice(2);
    } else if (arg === "--cache-dir") {
      cacheDir = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg.startsWith("--cache-dir=")) {
      cacheDir = arg.slice("--cache-dir=".length);
    } else if (arg === "--jobs") {
      const val = readFlagValue(argv, i, arg);
      i += 1;
      const n = Number(val);
      if (!Number.isInteger(n) || n < 1) {
        console.error(`Invalid --jobs value: ${val}`);
        process.exit(1);
      }
      jobs = n;
    } else if (arg.startsWith("--jobs=")) {
      const n = Number(arg.slice("--jobs=".length));
      if (!Number.isInteger(n) || n < 1) {
        console.error(`Invalid --jobs value: ${arg}`);
        process.exit(1);
      }
      jobs = n;
    } else if (arg === "--opt") {
      optFlag = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg.startsWith("--opt=")) {
      optFlag = arg.slice("--opt=".length);
    } else if (arg === "--msc") {
      mscPath = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg.startsWith("--msc=")) {
      mscPath = arg.slice("--msc=".length);
    } else if (arg === "--release") {
      release = true;
    } else if (arg === "--keep") {
      keep = true;
    } else if (arg === "--verbose") {
      verbose = true;
    } else if (arg.startsWith("-")) {
      console.error(`Unknown option: ${arg}`);
      process.exit(1);
    } else if (!inputFile) {
      inputFile = arg;
    } else {
      console.error(`Unexpected positional argument: ${arg}`);
      process.exit(1);
    }
  }

  let defaultCompilerOut = false;
  if (!inputFile) {
    const candidates = [
      path.resolve(process.cwd(), "src", "main.ms"),
      path.resolve(process.cwd(), "main.ms"),
      path.resolve(process.cwd(), "packages", "compiler", "src", "main.ms"),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) {
        inputFile = c;
        if (c.endsWith(path.join("packages", "compiler", "src", "main.ms"))) {
          defaultCompilerOut = true;
        }
        break;
      }
    }
  }
  if (!inputFile) printUsage(1);
  if (!optFlag) optFlag = release ? "-O3" : "-O2";
  const absInput = path.resolve(inputFile);
  if (!outBin) {
    if (defaultCompilerOut) {
      outBin = path.resolve(process.cwd(), "dist", "msc_native");
    } else {
      const base = path.basename(absInput).replace(/\.ms$/i, "");
      outBin = path.resolve(path.dirname(absInput), base);
    }
  } else {
    outBin = path.resolve(outBin);
  }
  const absCache = cacheDir ? path.resolve(cacheDir) : path.resolve(process.cwd(), ".msc-cache");

  return { inputFile: absInput, outBin, cacheDir: absCache, jobs, optFlag, mscPath, release, keep, verbose };
}

function sha256Hex(chunks) {
  const h = crypto.createHash("sha256");
  for (const c of chunks) h.update(c);
  return h.digest("hex");
}

function resolveMscInvocation(explicitPath) {
  if (explicitPath) {
    const resolved = path.resolve(explicitPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Specified --msc path does not exist: ${resolved}`);
    }
    if (resolved.endsWith(".wasm")) {
      return {
        cmd: process.execPath,
        prefixArgs: [path.join(nativeRoot, "tools", "host", "run-wasm.mjs"), resolved],
        label: resolved,
      };
    }
    return { cmd: resolved, prefixArgs: [], label: resolved };
  }

  const useWasm = Boolean(process.env.MSC_USE_WASM);
  const nativeBin = path.join(nativeRoot, "dist", "msc_native");
  const wasmPath = path.join(nativeRoot, "dist", "msc.wasm");
  const nativeFresh =
    !useWasm &&
    fs.existsSync(nativeBin) &&
    (!fs.existsSync(wasmPath) || fs.statSync(nativeBin).mtimeMs >= fs.statSync(wasmPath).mtimeMs);
  if (nativeFresh) {
    return { cmd: nativeBin, prefixArgs: [], label: nativeBin };
  }
  if (fs.existsSync(wasmPath)) {
    return {
      cmd: process.execPath,
      prefixArgs: [path.join(nativeRoot, "tools", "host", "run-wasm.mjs"), wasmPath],
      label: wasmPath,
    };
  }
  const pkgBin = path.join(nativeRoot, "packages", "compiler", "bin", "msc");
  if (fs.existsSync(pkgBin)) {
    return { cmd: pkgBin, prefixArgs: [], label: pkgBin };
  }
  throw new Error("Could not find msc compiler (checked dist/msc_native, packages/compiler/bin/msc, dist/msc.wasm).");
}

function runCommand(cmd, args, verbose) {
  if (verbose) {
    console.error(`[exec] ${cmd} ${args.join(" ")}`);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    const err = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

async function runPool(items, concurrency, fn) {
  if (items.length === 0) return [];
  const results = new Array(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(concurrency, items.length);
  const workers = [];
  for (let w = 0; w < workerCount; w += 1) {
    workers.push(
      (async () => {
        while (true) {
          const idx = nextIdx;
          nextIdx += 1;
          if (idx >= items.length) break;
          results[idx] = await fn(items[idx], idx);
        }
      })(),
    );
  }
  await Promise.all(workers);
  return results;
}

async function main() {
  const tStart = performance.now();
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(opts.inputFile)) {
    console.error(`Input file not found: ${opts.inputFile}`);
    process.exit(1);
  }

  const msc = resolveMscInvocation(opts.mscPath);
  const inputKey = sha256Hex([opts.inputFile, "\0", opts.release ? "rel" : "dbg", "\0", opts.optFlag]).slice(0, 16);
  const splitDir = path.join(opts.cacheDir, "split", inputKey);
  const objDir = path.join(opts.cacheDir, "obj");

  fs.mkdirSync(splitDir, { recursive: true });
  fs.mkdirSync(objDir, { recursive: true });
  fs.mkdirSync(path.dirname(opts.outBin), { recursive: true });

  // Clean stale unit_*.c files before emitting so removed buckets are never linked.
  for (const entry of fs.readdirSync(splitDir)) {
    if (entry.endsWith(".c") || entry === "ms_common.h" || entry === "manifest.txt") {
      fs.unlinkSync(path.join(splitDir, entry));
    }
  }

  // 1. Emit c23-split units
  const tEmitStart = performance.now();
  const emitArgs = [
    ...msc.prefixArgs,
    "--emit=c23-split",
    opts.inputFile,
    "-o",
    splitDir,
    `--cache-dir=${opts.cacheDir}`,
  ];
  const emitRes = await runCommand(msc.cmd, emitArgs, opts.verbose);
  const emitMs = performance.now() - tEmitStart;
  if (emitRes.code !== 0) {
    if (emitRes.stdout) process.stdout.write(emitRes.stdout);
    if (emitRes.stderr) process.stderr.write(emitRes.stderr);
    process.exit(emitRes.code || 1);
  }

  // 2. Discover ms_common.h + unit_runtime.c + unit_<N>.c
  const hdrPath = path.join(splitDir, "ms_common.h");
  if (!fs.existsSync(hdrPath)) {
    console.error(`Missing ms_common.h in ${splitDir}`);
    process.exit(1);
  }
  const hdrBytes = fs.readFileSync(hdrPath);
  const unitFiles = fs
    .readdirSync(splitDir)
    .filter((f) => f === "unit_runtime.c" || /^unit_\d+\.c$/.test(f))
    .sort((a, b) => {
      if (a === "unit_runtime.c") return -1;
      if (b === "unit_runtime.c") return 1;
      return Number(a.slice(5, -2)) - Number(b.slice(5, -2));
    });

  if (unitFiles.length === 0) {
    console.error(`No C units emitted in ${splitDir}`);
    process.exit(1);
  }

  // 3. Hash (ms_common.h + flags + unit.c) and compile only uncached objects in parallel
  const ccFlags = ["-std=c23", opts.optFlag, "-pthread", "-DMS_TEST_MAIN"];
  if (opts.release) ccFlags.push("-DNDEBUG");
  const flagsKey = ccFlags.join(" ");

  const units = unitFiles.map((name) => {
    const srcPath = path.join(splitDir, name);
    const srcBytes = fs.readFileSync(srcPath);
    const hash = sha256Hex([flagsKey, "\0", name, "\0", hdrBytes, "\0", srcBytes]);
    const objPath = path.join(objDir, `${hash}.o`);
    const cached = fs.existsSync(objPath);
    return { name, srcPath, objPath, hash, cached };
  });

  const toCompile = units.filter((u) => !u.cached);
  const cachedCount = units.length - toCompile.length;

  const tCcStart = performance.now();
  let compileFailed = null;
  await runPool(toCompile, opts.jobs, async (unit) => {
    if (compileFailed) return;
    const tmpObj = `${unit.objPath}.tmp.${process.pid}.${Math.floor(Math.random() * 1e6)}`;
    const ccArgs = [...ccFlags, `-I${splitDir}`, "-c", unit.srcPath, "-o", tmpObj];
    const res = await runCommand("clang", ccArgs, opts.verbose);
    if (res.code !== 0) {
      try {
        if (fs.existsSync(tmpObj)) fs.unlinkSync(tmpObj);
      } catch {}
      compileFailed = { unit: unit.name, stderr: res.stderr, stdout: res.stdout, code: res.code };
      return;
    }
    fs.renameSync(tmpObj, unit.objPath);
  });
  const ccMs = performance.now() - tCcStart;

  if (compileFailed) {
    console.error(`clang failed on ${compileFailed.unit}:`);
    if (compileFailed.stdout) process.stdout.write(compileFailed.stdout);
    if (compileFailed.stderr) process.stderr.write(compileFailed.stderr);
    process.exit(compileFailed.code || 1);
  }

  // Query optional native link flags (`nativeDeps` / `-l...`) from the resolved compiler.
  const extraLinkFlags = [];
  try {
    const lfRes = await runCommand(msc.cmd, [...msc.prefixArgs, "--print-link-flags", opts.inputFile], opts.verbose);
    if (lfRes.code === 0 && lfRes.stdout) {
      for (const rawLine of lfRes.stdout.split(/\r?\n/)) {
        const flag = rawLine.trim();
        if (flag && !extraLinkFlags.includes(flag)) {
          extraLinkFlags.push(flag);
        }
      }
    }
  } catch {
    // Non-fatal if the compiler binary does not support --print-link-flags.
  }

  // 4. Link native binary
  const tLinkStart = performance.now();
  const linkArgs = [
    "-std=c23",
    opts.optFlag,
    "-pthread",
    ...units.map((u) => u.objPath),
    "-lm",
    ...extraLinkFlags,
    "-o",
    opts.outBin,
  ];
  const linkRes = await runCommand("clang", linkArgs, opts.verbose);
  const linkMs = performance.now() - tLinkStart;
  if (linkRes.code !== 0) {
    if (linkRes.stdout) process.stdout.write(linkRes.stdout);
    if (linkRes.stderr) process.stderr.write(linkRes.stderr);
    process.exit(linkRes.code || 1);
  }

  if (!opts.keep) {
    try {
      fs.rmSync(splitDir, { recursive: true, force: true });
    } catch {}
  }

  const totalMs = performance.now() - tStart;
  console.log(
    `units=${units.length}, cached=${cachedCount}, compiled=${toCompile.length}, emit=${emitMs.toFixed(0)}ms, cc=${ccMs.toFixed(0)}ms, link=${linkMs.toFixed(0)}ms, total=${totalMs.toFixed(0)}ms`,
  );
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});

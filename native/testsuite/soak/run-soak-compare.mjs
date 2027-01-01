#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Batch 3 Track 3D: Dual-runtime (auto default vs --test-force-rung6 GC) C23 soak comparison driver.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const soakDir = path.dirname(fileURLToPath(import.meta.url));
const nativeRoot = path.resolve(soakDir, "..", "..");
const srcPath = path.join(soakDir, "baytalmal-fullstack-soak.test.ms");
const mscNative = path.join(nativeRoot, "dist", "msc_native");
const mscWasm = path.join(nativeRoot, "dist", "msc.wasm");
const runWasmScript = path.join(nativeRoot, "tools", "host", "run-wasm.mjs");

const modes = [
  { id: "auto", label: "auto (default)", flags: [] },
  { id: "rung6", label: "--test-force-rung6 (GC)", flags: ["--test-force-rung6"] },
];
const createdFiles = [];

function msSince(t0) {
  return Number(process.hrtime.bigint() - t0) / 1e6;
}

function compileToC23(mode, outCPath) {
  const relSrc = path.relative(nativeRoot, srcPath);
  const relOut = path.relative(nativeRoot, outCPath);
  const t0 = process.hrtime.bigint();
  let res;
  if (fs.existsSync(mscNative)) {
    res = spawnSync(mscNative, [relSrc, "--emit=c23", ...mode.flags, "-o", relOut], {
      cwd: nativeRoot,
      encoding: "utf8",
      timeout: 120_000,
    });
  } else {
    res = spawnSync(process.execPath, [runWasmScript, mscWasm, relSrc, "--emit=c23", ...mode.flags, "-o", relOut], {
      cwd: nativeRoot,
      encoding: "utf8",
      timeout: 120_000,
    });
  }
  const elapsedMs = msSince(t0);
  return {
    ok: res.status === 0 && fs.existsSync(outCPath),
    status: res.status ?? -1,
    elapsedMs,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim(),
    error: res.error ? String(res.error) : "",
    compiler: fs.existsSync(mscNative) ? "dist/msc_native" : "dist/msc.wasm",
  };
}

function buildBinary(cPath, binPath) {
  const t0 = process.hrtime.bigint();
  const res = spawnSync("clang", ["-std=c23", "-O2", cPath, "-o", binPath, "-pthread", "-ldl", "-lm"], {
    cwd: nativeRoot,
    encoding: "utf8",
    timeout: 120_000,
  });
  const elapsedMs = msSince(t0);
  return {
    ok: res.status === 0 && fs.existsSync(binPath),
    status: res.status ?? -1,
    elapsedMs,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim(),
    error: res.error ? String(res.error) : "",
  };
}

function runMeasured(binPath) {
  const pyHelper = [
    "import json, resource, subprocess, sys, time",
    "t0 = time.monotonic()",
    "p = subprocess.run([sys.argv[1]], capture_output=True, text=True)",
    "dt_ms = (time.monotonic() - t0) * 1000.0",
    "ru = resource.getrusage(resource.RUSAGE_CHILDREN)",
    "print(json.dumps({'exitCode': p.returncode, 'wallMs': dt_ms, 'maxRssKb': ru.ru_maxrss, 'stdout': p.stdout.strip(), 'stderr': p.stderr.strip()}))",
  ].join("\n");

  const hasPython = spawnSync("python3", ["--version"], { encoding: "utf8" }).status === 0;
  if (hasPython) {
    const res = spawnSync("python3", ["-c", pyHelper, binPath], {
      cwd: nativeRoot,
      encoding: "utf8",
      timeout: 120_000,
    });
    if (res.status === 0 && res.stdout.trim()) {
      return JSON.parse(res.stdout.trim());
    }
  }

  const t0 = process.hrtime.bigint();
  const res = spawnSync(binPath, [], {
    cwd: nativeRoot,
    encoding: "utf8",
    timeout: 120_000,
  });
  return {
    exitCode: res.status ?? -1,
    wallMs: msSince(t0),
    maxRssKb: null,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim(),
  };
}

function fmtRss(kb) {
  if (kb == null) return "n/a";
  return `${kb} KB (${(kb / 1024).toFixed(2)} MB)`;
}

let allOk = true;
const results = [];

try {
  for (const mode of modes) {
    const cPath = path.join(soakDir, `.soak-${mode.id}.tmp.c`);
    const binPath = path.join(soakDir, `.soak-${mode.id}.tmp.bin`);
    createdFiles.push(cPath, binPath);

    console.log(`\n=== ${mode.label} ===`);
    const em = compileToC23(mode, cPath);
    console.log(`[emit] compiler=${em.compiler} status=${em.status} time=${em.elapsedMs.toFixed(1)}ms`);
    if (!em.ok) {
      allOk = false;
      console.error(`[emit ERROR] ${em.error}`);
      if (em.stdout) console.error(`[emit stdout]\n${em.stdout}`);
      if (em.stderr) console.error(`[emit stderr]\n${em.stderr}`);
      results.push({ mode: mode.label, stage: "emit", exitCode: em.status, wallMs: null, maxRssKb: null });
      continue;
    }

    const bd = buildBinary(cPath, binPath);
    console.log(`[clang] status=${bd.status} time=${bd.elapsedMs.toFixed(1)}ms`);
    if (!bd.ok) {
      allOk = false;
      console.error(`[clang ERROR] ${bd.error}`);
      if (bd.stdout) console.error(`[clang stdout]\n${bd.stdout}`);
      if (bd.stderr) console.error(`[clang stderr]\n${bd.stderr}`);
      results.push({ mode: mode.label, stage: "clang", exitCode: bd.status, wallMs: null, maxRssKb: null });
      continue;
    }

    const run = runMeasured(binPath);
    console.log(`[run] exit=${run.exitCode} wall=${run.wallMs.toFixed(1)}ms maxRSS=${fmtRss(run.maxRssKb)}`);
    if (run.stdout) console.log(`[stdout] ${run.stdout}`);
    if (run.stderr) console.error(`[stderr] ${run.stderr}`);
    if (run.exitCode !== 0) allOk = false;

    results.push({
      mode: mode.label,
      stage: "run",
      exitCode: run.exitCode,
      wallMs: run.wallMs,
      maxRssKb: run.maxRssKb,
      stdout: run.stdout,
    });
  }

  console.log("\n=== Summary ===");
  for (const r of results) {
    const wall = r.wallMs == null ? "n/a" : `${r.wallMs.toFixed(1)} ms`;
    console.log(
      `${r.mode.padEnd(25)} | stage=${r.stage.padEnd(5)} | exit=${String(r.exitCode).padEnd(3)} | wall=${wall.padEnd(10)} | maxRSS=${fmtRss(r.maxRssKb)}`,
    );
  }
} finally {
  for (const f of createdFiles) {
    try {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    } catch (_err) {
      // ignore cleanup errors
    }
  }
}

if (!allOk) {
  process.exit(1);
}

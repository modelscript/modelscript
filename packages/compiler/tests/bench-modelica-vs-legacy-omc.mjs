#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Reproducible Benchmark: ModelScript (C99 -O2 & WASM) vs Legacy TS vs OpenModelica (omc)
 *
 * Measures wall time (ms), CPU time (user+sys ms), and peak RSS (MB) for flattening and
 * simulation across standalone Modelica benchmarks (BouncingBall, Circle, Bug3817,
 * AIMC_DOLTotal) and MSL 4.0.0 examples (ChuaCircuit, Rectifier), plus warm steady-state
 * per-iteration throughput.
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

const testsDir = import.meta.dirname;
const pkgDir = path.resolve(testsDir, "..");
const repoRoot = path.resolve(pkgDir, "../..");

const MODELICA_DIR = path.join(repoRoot, "languages", "modelica");
const MSL_DIR = path.join(repoRoot, "data", "libraries", "Modelica", "4.0.0", "extracted", "Modelica");
const MSL_INDEX_CACHE = path.join(repoRoot, ".cache", "msl-4.0.0-symbol-index.json");

const MODELS = [
  {
    id: "BouncingBall",
    kind: "file",
    file: path.join(MODELICA_DIR, "testsuite/OpenModelica/flattening/modelica/equations/BouncingBall.mo"),
    className: "BouncingBall",
    simulate: true,
    stopTime: 1.0,
    steps: 200,
    warmId: 0,
  },
  {
    id: "Circle",
    kind: "file",
    file: path.join(MODELICA_DIR, "testsuite/OpenModelica/flattening/modelica/equations/Circle.mo"),
    className: "Circle",
    simulate: true,
    stopTime: 1.0,
    steps: 200,
    warmId: 1,
  },
  {
    id: "Bug3817",
    kind: "file",
    file: path.join(MODELICA_DIR, "testsuite/OpenModelica/flattening/modelica/modification/Bug3817.mo"),
    className: "SM_ctrlAv_total",
    simulate: false,
  },
  {
    id: "AIMC_DOLTotal",
    kind: "file",
    file: path.join(MODELICA_DIR, "testsuite/OpenModelica/flattening/modelica/mosfiles/AIMC_DOLTotal.mo"),
    className: "Modelica_Electrical_Machines_Examples_AIMC_DOL",
    simulate: false,
  },
  ...(fs.existsSync(path.join(MSL_DIR, "package.mo"))
    ? [
        {
          id: "MSL ChuaCircuit",
          kind: "msl",
          mslDir: MSL_DIR,
          className: "Modelica.Electrical.Analog.Examples.ChuaCircuit",
          simulate: true,
          stopTime: 1.0,
          steps: 200,
        },
        {
          id: "MSL Rectifier",
          kind: "msl",
          mslDir: MSL_DIR,
          className: "Modelica.Electrical.Analog.Examples.Rectifier",
          simulate: false,
        },
      ]
    : []),
];

// ── Legacy TS Worker Modes ──────────────────────────────────────────────────

async function initLegacyRuntime() {
  const { createWasmParser } = await import(path.join(MODELICA_DIR, "dist/src-gen/bindings.js"));
  const { Context } = await import(path.join(MODELICA_DIR, "dist/src/context.js"));
  const { ArenaDAEPrinter, initBltWasm } = await import(path.join(repoRoot, "packages/runtime/dist/index.js"));
  const { StringWriter } = await import(path.join(repoRoot, "packages/dsl/dist/utils/index.js"));
  const { simulateArena } = await import(path.join(repoRoot, "packages/simulate/dist/index.js"));

  class NodeFS {
    basename(p) { return path.basename(p); }
    extname(p) { return path.extname(p); }
    join(...ps) { return path.join(...ps); }
    read(p) { return fs.readFileSync(p, "utf8"); }
    readBinary(p) { return fs.readFileSync(p); }
    readdir(p) { return fs.readdirSync(p, { withFileTypes: true }); }
    resolve(...ps) { return path.resolve(...ps); }
    get sep() { return path.sep; }
    stat(p) { return fs.statSync(p, { throwIfNoEntry: false }) ?? null; }
  }

  const parserPath = path.join(MODELICA_DIR, "dist/parser.tables.bin");
  const { parser } = await createWasmParser(parserPath);
  Context.registerParser(".mo", parser);
  const bltPath = path.join(repoRoot, "packages/runtime/build/release.wasm");
  await initBltWasm(fs.existsSync(bltPath) ? bltPath : undefined);

  return { Context, NodeFS, ArenaDAEPrinter, StringWriter, simulateArena };
}

async function createMslLegacyContext({ Context, NodeFS }) {
  const context = new Context(new NodeFS());
  if (fs.existsSync(MSL_INDEX_CACHE)) {
    const rawIndex = JSON.parse(fs.readFileSync(MSL_INDEX_CACHE, "utf8"));
    const symbolIndex = {
      symbols: new Map(rawIndex.symbols),
      byName: new Map(rawIndex.byName),
      childrenOf: new Map(rawIndex.childrenOf),
    };
    context.setSymbolIndex(symbolIndex);
    await context.addLibrary(MSL_DIR, { skipIndex: true });
  } else {
    await context.addLibrary(MSL_DIR);
  }
  return context;
}

if (process.argv[2] === "--legacy-cold") {
  const [, , , mode, targetPath, className, stopStr, stepsStr] = process.argv;
  const stopTime = Number(stopStr || "1.0");
  const steps = Number(stepsStr || "200");
  const isMsl = fs.statSync(targetPath).isDirectory();
  const rt = await initLegacyRuntime();

  const t0 = performance.now();
  let dae;
  if (isMsl) {
    const ctx = await createMslLegacyContext(rt);
    dae = ctx.flattenArena(className, undefined, undefined, { omcCompatibility: true, backend: "ts" });
  } else {
    const src = fs.readFileSync(targetPath, "utf8");
    const ctx = new rt.Context(new rt.NodeFS(), undefined, undefined, { loadStdlib: false });
    ctx.load(src, targetPath);
    dae = ctx.flattenArena(className, undefined, undefined, { omcCompatibility: true, backend: "ts" });
  }

  let lines = 0;
  let simOk = false;
  if (mode === "flatten") {
    const out = new rt.StringWriter();
    new rt.ArenaDAEPrinter(out, dae, true).printDAE(dae);
    lines = out.toString().split("\n").length;
  } else if (mode === "sim") {
    const res = rt.simulateArena(dae, {
      startTime: 0,
      stopTime,
      stepSize: stopTime / steps,
      method: "euler",
    });
    simOk = !res.failed;
  }
  const elapsedMs = performance.now() - t0;
  process.stdout.write(JSON.stringify({ ok: Boolean(dae), lines, simOk, elapsedMs }) + "\n");
  process.exit(0);
}

if (process.argv[2] === "--legacy-warm") {
  const rt = await initLegacyRuntime();
  const results = {};

  // Warmup JIT on Circle once
  {
    const c = MODELS[1];
    const src = fs.readFileSync(c.file, "utf8");
    const ctx = new rt.Context(new rt.NodeFS(), undefined, undefined, { loadStdlib: false });
    ctx.load(src, c.file);
    const dae = ctx.flattenArena(c.className, undefined, undefined, { omcCompatibility: true, backend: "ts" });
    rt.simulateArena(dae, { startTime: 0, stopTime: 1.0, stepSize: 0.005, method: "euler" });
  }

  let mslCtx = null;
  for (const m of MODELS) {
    const itersFlat = m.id === "BouncingBall" || m.id === "Circle" ? 20 : 3;
    let src = null;
    if (m.kind === "file") {
      src = fs.readFileSync(m.file, "utf8");
    } else if (!mslCtx) {
      mslCtx = await createMslLegacyContext(rt);
    }

    const c0 = process.cpuUsage();
    const t0 = performance.now();
    let lastDae = null;
    for (let i = 0; i < itersFlat; i++) {
      if (m.kind === "file") {
        const ctx = new rt.Context(new rt.NodeFS(), undefined, undefined, { loadStdlib: false });
        ctx.load(src, m.file);
        lastDae = ctx.flattenArena(m.className, undefined, undefined, { omcCompatibility: true, backend: "ts" });
      } else {
        lastDae = mslCtx.flattenArena(m.className, undefined, undefined, { omcCompatibility: true, backend: "ts" });
      }
      const out = new rt.StringWriter();
      new rt.ArenaDAEPrinter(out, lastDae, true).printDAE(lastDae);
    }
    const wallFlat = (performance.now() - t0) / itersFlat;
    const cpuFlatDelta = process.cpuUsage(c0);
    const cpuFlat = (cpuFlatDelta.user + cpuFlatDelta.system) / 1000 / itersFlat;
    results[`${m.id}:flatten`] = { wallMs: wallFlat, cpuMs: cpuFlat, iters: itersFlat };

    if (m.simulate && lastDae) {
      const itersSim = m.kind === "msl" ? 5 : 20;
      const sc0 = process.cpuUsage();
      const st0 = performance.now();
      for (let i = 0; i < itersSim; i++) {
        rt.simulateArena(lastDae, {
          startTime: 0,
          stopTime: m.stopTime,
          stepSize: m.stopTime / m.steps,
          method: "euler",
        });
      }
      const wallSim = (performance.now() - st0) / itersSim;
      const cpuSimDelta = process.cpuUsage(sc0);
      const cpuSim = (cpuSimDelta.user + cpuSimDelta.system) / 1000 / itersSim;
      results[`${m.id}:sim`] = { wallMs: wallSim, cpuMs: cpuSim, iters: itersSim };
    }
  }

  process.stdout.write(JSON.stringify(results) + "\n");
  process.exit(0);
}

// ── Isolated Subprocess Timing Helper (wall, user+sys CPU, peak RSS via wait4) ──

const PY_WAIT4_RUNNER = [
  "import json, os, signal, sys, time",
  "timeout_s = int(sys.argv[1])",
  "cwd = sys.argv[2]",
  "cmd = sys.argv[3:]",
  "r_fd, w_fd = os.pipe()",
  "pid = os.fork()",
  "if pid == 0:",
  "  os.close(r_fd)",
  "  if cwd: os.chdir(cwd)",
  "  os.dup2(w_fd, 1)",
  "  os.dup2(w_fd, 2)",
  "  os.close(w_fd)",
  "  os.execvp(cmd[0], cmd)",
  "os.close(w_fd)",
  "def on_alarm(sig, frm):",
  "  os.kill(pid, signal.SIGKILL)",
  "  raise TimeoutError('child timed out')",
  "signal.signal(signal.SIGALRM, on_alarm)",
  "signal.alarm(timeout_s)",
  "t0 = time.perf_counter()",
  "chunks = []",
  "while True:",
  "  b = os.read(r_fd, 65536)",
  "  if not b: break",
  "  chunks.append(b)",
  "os.close(r_fd)",
  "_, status, ru = os.wait4(pid, 0)",
  "signal.alarm(0)",
  "wall_ms = (time.perf_counter() - t0) * 1000.0",
  "cpu_ms = (ru.ru_utime + ru.ru_stime) * 1000.0",
  "rss_mb = ru.ru_maxrss / 1024.0",
  "rc = os.waitstatus_to_exitcode(status) if os.WIFEXITED(status) else -os.WTERMSIG(status)",
  "out = b''.join(chunks).decode('utf-8', 'replace')",
  "print(json.dumps({'rc': rc, 'wallMs': wall_ms, 'cpuMs': cpu_ms, 'rssMb': rss_mb, 'out': out}))",
].join("\n");

function runIsolated(cmd, { cwd = repoRoot, timeoutSec = 45 } = {}) {
  const res = spawnSync("python3", ["-c", PY_WAIT4_RUNNER, String(timeoutSec), cwd, ...cmd], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.status !== 0) {
    return { ok: false, rc: res.status ?? 1, wallMs: NaN, cpuMs: NaN, rssMb: NaN, out: res.stderr || res.stdout || "" };
  }
  const parsed = JSON.parse(res.stdout.trim());
  return { ...parsed, ok: parsed.rc === 0 };
}

// ── Engine Helpers ──────────────────────────────────────────────────────────

const runWasmScript = path.join(pkgDir, "host", "run-wasm.mjs");
const msScript = path.join(pkgDir, "host", "ms.mjs");
const msxWasm = path.join(pkgDir, "dist", "msx.wasm");
const cliMs = path.join(pkgDir, "languages", "modelica", "cli.ms");
const cliWasm = path.join(pkgDir, "dist", "modelica_cli.wasm");
const prebuiltC99 = path.join(pkgDir, "dist", "modelica_cli_c99");
const selfPath = path.join(testsDir, "bench-modelica-vs-legacy-omc.mjs");

const workDir = path.join(pkgDir, "dist", `_bench_work_${process.pid}`);
const omcWorkDir = path.join(workDir, "omc");
const warmMsSrcPath = path.join(testsDir, `_bench_warm_${process.pid}.ms`);

function checkNonEmptyModelicaFlat(output) {
  const lines = output.trim().split("\n").filter(Boolean);
  // Empty stub output is just `class Name` + `end Name;` (<= 2 lines)
  const nonShell = lines.filter((l) => !/^\s*(class|model|end)\s+/.test(l));
  return { lines: lines.length, nonEmpty: nonShell.length > 0 };
}

function buildWarmMsDriverSource() {
  const bbSrc = fs.readFileSync(MODELS[0].file, "utf8");
  const ciSrc = fs.readFileSync(MODELS[1].file, "utf8");
  const esc = (s) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, "\\n");
  return `// Auto-generated warm benchmark micro-harness
import {
  arenaInit,
  arenaMark,
  arenaReset,
  host_arg_count,
  host_arg_get,
  host_print,
  scratchAlloc,
} from "../stage0/arena";
import { stdAlloc } from "../std/alloc/arena";
import { stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufStr } from "../std/text/buf";
import { daeBuilderToModel, DaeBuilder } from "../std/dae/dae-builder";
import { daeSolve, daeStructuralSimplify } from "../std/dae/dae-model";
import { daePrintFlatMo } from "../std/dae/dae-printer";
import { dbSimplify } from "../std/dae/simplify";
import { moFlattenClass } from "../languages/modelica/flattener/flattener";
import { MO_ARRAY_SCALARIZE } from "../languages/modelica/flattener/state";

fn cstrLen(p: usize): i32 {
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != (0 as u8)) n += 1;
  return n;
}

fn parseIntArg(p: usize, len: i32, fb: i32): i32 {
  let v: i32 = 0;
  let any: bool = false;
  for (let i: i32 = 0; i < len; i += 1) {
    let c: i32 = load<u8>(p + (i as usize)) as i32;
    if (c >= 48 && c <= 57) {
      v = v * 10 + (c - 48);
      any = true;
    }
  }
  return any ? v : fb;
}

export fn run_bench(modelId: i32, doSim: i32, iters: i32): i32 {
  arenaInit(64);
  let srcPtr: usize = (modelId == 0
    ? "${esc(bbSrc)}"
    : "${esc(ciSrc)}") as usize;
  let clsPtr: usize = (modelId == 0 ? "BouncingBall" : "Circle") as usize;
  let srcLen: i32 = cstrLen(srcPtr);
  let clsLen: i32 = cstrLen(clsPtr);

  // One warmup iteration to populate static GLR tables before arenaMark
  let wbp: usize = moFlattenClass(srcPtr, srcLen, clsPtr, clsLen, MO_ARRAY_SCALARIZE);
  dbSimplify(wbp);
  if (doSim != 0) {
    let wm: usize = daeBuilderToModel(wbp);
    daeStructuralSimplify(wm);
    let ws: ptr<f64> = stdAlloc(201 * 16 * 8) as ptr<f64>;
    daeSolve(wm, 1.0, 200, ws);
  }

  let mark: usize = arenaMark();
  let acc: i32 = 0;
  for (let i: i32 = 0; i < iters; i += 1) {
    let bp: usize = moFlattenClass(srcPtr, srcLen, clsPtr, clsLen, MO_ARRAY_SCALARIZE);
    dbSimplify(bp);
    if (doSim != 0) {
      let mPtr: usize = daeBuilderToModel(bp);
      daeStructuralSimplify(mPtr);
      let outS: ptr<f64> = stdAlloc(201 * 16 * 8) as ptr<f64>;
      acc += daeSolve(mPtr, 1.0, 200, outS);
    } else {
      let flatBuf: usize = daePrintFlatMo(bp);
      acc += stdBufLen(flatBuf);
    }
    arenaReset(mark);
  }
  return acc;
}

@unsafe
export fn main(): i32 {
  arenaInit(64);
  let argc: i32 = host_arg_count();
  if (argc < 3) return 1;
  let b0: usize = scratchAlloc(16);
  let b1: usize = scratchAlloc(16);
  let b2: usize = scratchAlloc(16);
  let l0: i32 = host_arg_get(0, b0, 16);
  let l1: i32 = host_arg_get(1, b1, 16);
  let l2: i32 = host_arg_get(2, b2, 16);
  let res: i32 = run_bench(parseIntArg(b0, l0, 0), parseIntArg(b1, l1, 0), parseIntArg(b2, l2, 1));
  let ob: usize = stdBufNew(32);
  stdBufStr(ob, "ACC=" as ptr<u8>);
  stdBufI32(ob, res);
  stdBufStr(ob, "\\n" as ptr<u8>);
  host_print(stdBufDataPtr(ob), stdBufLen(ob));
  return 0;
}
`;
}

// ── Formatting Helpers ──────────────────────────────────────────────────────

function fmtMs(v) {
  return Number.isFinite(v) ? `${v.toFixed(1)}ms` : "ERR";
}
function fmtRss(v) {
  return Number.isFinite(v) ? `${v.toFixed(1)}MB` : "-";
}
function fmtRatio(base, target) {
  if (!Number.isFinite(base) || !Number.isFinite(target) || target <= 0) return "-";
  const r = base / target;
  return r < 0.1 ? `${r.toFixed(2)}x` : `${r.toFixed(1)}x`;
}

function padCell(s, w, right = true) {
  const str = String(s);
  return right ? str.padStart(w) : str.padEnd(w);
}

// ── Main Benchmark Runner ───────────────────────────────────────────────────

async function main() {
  fs.mkdirSync(omcWorkDir, { recursive: true });
  let c99Bin = prebuiltC99;
  let builtTempC99 = false;

  try {
    if (!fs.existsSync(c99Bin)) {
      const tmpC = path.join(workDir, "cli.c");
      c99Bin = path.join(workDir, "cli_c99");
      execFileSync("node", [msScript, cliMs, "--target=c99", "-o", tmpC], { cwd: repoRoot, stdio: "inherit" });
      execFileSync("cc", ["-O2", tmpC, "-o", c99Bin, "-lm", "-lpthread"], { cwd: repoRoot, stdio: "inherit" });
      builtTempC99 = true;
    }

    if (!fs.existsSync(cliWasm)) {
      execFileSync("node", [runWasmScript, msxWasm, cliMs, "-o", cliWasm], { cwd: repoRoot, stdio: "inherit" });
    }

    const archX64Wasm = path.join(pkgDir, "dist", "arch_x86_64.wasm");
    const cliX64Bin = path.join(workDir, "cli_x64_ssa");
    execFileSync("node", [runWasmScript, archX64Wasm, cliMs, "-o", cliX64Bin], { cwd: pkgDir, stdio: "inherit" });
    fs.chmodSync(cliX64Bin, 0o755);

    console.log("========================================================================================================================");
    console.log(" Modelica Compiler & Simulator Benchmark: ModelScript (ELF64 SSA & C99 -O2 & WASM) vs Legacy TS vs OpenModelica (omc)");
    console.log("========================================================================================================================\n");

    const coldFlatRows = [];
    const coldSimRows = [];

    for (const m of MODELS) {
      const targetArg = m.kind === "msl" ? m.mslDir : m.file;

      // ── 1. FLATTEN ──
      // 1x. MS Bare-Metal ELF64 (SSA)
      const x64Flat = runIsolated([cliX64Bin, "flatten", targetArg, m.className]);
      const x64FlatInfo = checkNonEmptyModelicaFlat(x64Flat.out);
      const x64FlatOk = x64Flat.ok && x64FlatInfo.nonEmpty;

      // 1a. MS Native C99 -O2
      const c99Flat = runIsolated([c99Bin, "flatten", targetArg, m.className]);
      const c99FlatInfo = checkNonEmptyModelicaFlat(c99Flat.out);
      const c99FlatOk = c99Flat.ok && c99FlatInfo.nonEmpty;

      // 1b. MS WASM via run-wasm.mjs
      const wasmFlat = runIsolated(["node", runWasmScript, cliWasm, "flatten", targetArg, m.className]);
      const wasmFlatInfo = checkNonEmptyModelicaFlat(wasmFlat.out);
      const wasmFlatOk = wasmFlat.ok && wasmFlatInfo.nonEmpty;

      // 1c. Legacy TS
      const legFlat = runIsolated(["node", selfPath, "--legacy-cold", "flatten", targetArg, m.className]);
      let legFlatParsed = null;
      if (legFlat.ok) {
        try {
          legFlatParsed = JSON.parse(legFlat.out.trim().split("\n").pop());
        } catch {}
      }
      const legFlatOk = Boolean(legFlat.ok && legFlatParsed?.ok && legFlatParsed.lines > 2);

      // 1d. OpenModelica (omc)
      const omcFlatFile = m.kind === "msl" ? path.join(m.mslDir, "package.mo") : m.file;
      const omcFlatMos = [
        `loadFile("${omcFlatFile.replace(/\\/g, "/")}");`,
        `res := instantiateModel(${m.className});`,
        `err := getErrorString();`,
        `print("__OMC_RES_BEGIN__\\n" + res + "\\n__OMC_RES_END__\\n");`,
        `if err <> "" then print("__OMC_ERR__:" + err + "\\n"); end if;`,
      ].join("\n");
      fs.writeFileSync(path.join(omcWorkDir, "flat.mos"), omcFlatMos, "utf8");
      const omcFlat = runIsolated(["omc", "flat.mos"], { cwd: omcWorkDir });
      const resMatch = omcFlat.out.match(/__OMC_RES_BEGIN__\r?\n([\s\S]*?)\r?\n__OMC_RES_END__/);
      const omcBody = resMatch ? resMatch[1] : "";
      const omcBodyInfo = checkNonEmptyModelicaFlat(omcBody);
      const omcHasClass = /^\s*(?:class|model|block|record|function|connector)\s+[A-Za-z_]/m.test(omcBody);
      const omcHasErr = /\bError:/i.test(omcFlat.out);
      const omcFlatOk = omcFlat.ok && !omcHasErr && omcHasClass && omcBodyInfo.nonEmpty;

      coldFlatRows.push({
        model: m.id,
        x64: { ...x64Flat, ok: x64FlatOk, note: x64FlatOk ? `${x64FlatInfo.lines}L` : "ERR" },
        c99: { ...c99Flat, ok: c99FlatOk, note: c99FlatOk ? `${c99FlatInfo.lines}L` : "ERR" },
        wasm: { ...wasmFlat, ok: wasmFlatOk, note: wasmFlatOk ? `${wasmFlatInfo.lines}L` : "0-var" },
        legacy: { ...legFlat, ok: legFlatOk, note: legFlatOk ? `${legFlatParsed.lines}L` : "ERR" },
        omc: { ...omcFlat, ok: omcFlatOk, note: omcFlatOk ? `${omcBodyInfo.lines}L` : "XFAIL" },
      });

      // ── 2. SIMULATE (if applicable) ──
      if (m.simulate) {
        const stopFlag = `--stop=${m.stopTime}`;
        const stepsFlag = `--steps=${m.steps}`;

        const x64Sim = runIsolated([cliX64Bin, "sim", targetArg, m.className, stopFlag, stepsFlag]);
        const x64SimOk = x64Sim.ok && x64Sim.out.includes("OK solved=");

        const c99Sim = runIsolated([c99Bin, "sim", targetArg, m.className, stopFlag, stepsFlag]);
        const c99SimOk = c99Sim.ok && c99Sim.out.includes("OK solved=");

        const wasmSim = runIsolated(["node", runWasmScript, cliWasm, "sim", targetArg, m.className, stopFlag, stepsFlag]);
        const wasmSolvedMatch = wasmSim.out.match(/OK solved=(\d+)/);
        const wasmSimOk = wasmSim.ok && wasmSolvedMatch && Number(wasmSolvedMatch[1]) > 0;

        const legSim = runIsolated(["node", selfPath, "--legacy-cold", "sim", targetArg, m.className, String(m.stopTime), String(m.steps)]);
        let legSimParsed = null;
        if (legSim.ok) {
          try {
            legSimParsed = JSON.parse(legSim.out.trim().split("\n").pop());
          } catch {}
        }
        const legSimOk = Boolean(legSim.ok && legSimParsed?.ok && legSimParsed?.simOk);

        // Clean omc dir before simulation
        for (const f of fs.readdirSync(omcWorkDir)) {
          fs.rmSync(path.join(omcWorkDir, f), { recursive: true, force: true });
        }
        const omcSimMos = [
          `loadFile("${omcFlatFile.replace(/\\/g, "/")}");`,
          `simRes := simulate(${m.className}, startTime=0.0, stopTime=${m.stopTime}, numberOfIntervals=${m.steps}, outputFormat="csv", fileNamePrefix="bench_sim");`,
          `err := getErrorString();`,
        ].join("\n");
        fs.writeFileSync(path.join(omcWorkDir, "sim.mos"), omcSimMos, "utf8");
        const omcSim = runIsolated(["omc", "sim.mos"], { cwd: omcWorkDir });
        const omcCsvExists = fs.existsSync(path.join(omcWorkDir, "bench_sim_res.csv"));
        const omcSimOk = omcSim.ok && omcCsvExists;

        coldSimRows.push({
          model: m.id,
          x64: { ...x64Sim, ok: x64SimOk },
          c99: { ...c99Sim, ok: c99SimOk },
          wasm: { ...wasmSim, ok: wasmSimOk, note: wasmSimOk ? "OK" : "0-var" },
          legacy: { ...legSim, ok: legSimOk },
          omc: { ...omcSim, ok: omcSimOk },
        });
      }
    }

    // ── Print Cold Tables ──
    console.log("--- PART A: COLD END-TO-END PROCESS BENCHMARKS (Single-Run Wall / CPU / Peak RSS) ---\n");
    console.log("1) FLATTENING (Cold Process)");
    console.log(
      [
        padCell("Model", 16, false),
        padCell("MS ELF64 SSA (Wall/CPU/RSS)", 29),
        padCell("MS C99 -O2 (Wall/CPU/RSS)", 27),
        padCell("MS WASM (Wall/CPU/RSS)", 26),
        padCell("Legacy TS (Wall/CPU/RSS)", 26),
        padCell("OMC (Wall/CPU/RSS)", 26),
        padCell("ELF/C99", 7),
        padCell("ELF/TS", 7),
        padCell("ELF/OMC", 8),
      ].join(" | "),
    );
    console.log("-".repeat(194));
    for (const r of coldFlatRows) {
      const fmtTriple = (e, showNoteIfFail = true) => {
        if (!e.ok && showNoteIfFail) return `${e.note}(${fmtMs(e.wallMs)})`;
        return `${fmtMs(e.wallMs)}/${fmtMs(e.cpuMs)}/${fmtRss(e.rssMb)}`;
      };
      console.log(
        [
          padCell(r.model, 16, false),
          padCell(fmtTriple(r.x64), 29),
          padCell(fmtTriple(r.c99), 27),
          padCell(fmtTriple(r.wasm), 26),
          padCell(fmtTriple(r.legacy), 26),
          padCell(fmtTriple(r.omc), 26),
          padCell(r.x64.ok && r.c99.ok ? fmtRatio(r.c99.wallMs, r.x64.wallMs) : "-", 7),
          padCell(r.x64.ok && r.legacy.ok ? fmtRatio(r.legacy.wallMs, r.x64.wallMs) : "-", 7),
          padCell(r.x64.ok && r.omc.ok ? fmtRatio(r.omc.wallMs, r.x64.wallMs) : "-", 8),
        ].join(" | "),
      );
    }

    console.log("\n2) SIMULATION (Cold Process, t=[0, 1.0], 200 steps)");
    console.log(
      [
        padCell("Model", 16, false),
        padCell("MS ELF64 SSA (Wall/CPU/RSS)", 29),
        padCell("MS C99 -O2 (Wall/CPU/RSS)", 27),
        padCell("MS WASM (Wall/CPU/RSS)", 26),
        padCell("Legacy TS (Wall/CPU/RSS)", 26),
        padCell("OMC (Wall/CPU/RSS)", 26),
        padCell("ELF/C99", 7),
        padCell("ELF/TS", 7),
        padCell("ELF/OMC", 8),
      ].join(" | "),
    );
    console.log("-".repeat(194));
    for (const r of coldSimRows) {
      const fmtTriple = (e) => (!e.ok ? `${e.note || "ERR"}(${fmtMs(e.wallMs)})` : `${fmtMs(e.wallMs)}/${fmtMs(e.cpuMs)}/${fmtRss(e.rssMb)}`);
      console.log(
        [
          padCell(r.model, 16, false),
          padCell(fmtTriple(r.x64), 29),
          padCell(fmtTriple(r.c99), 27),
          padCell(fmtTriple(r.wasm), 26),
          padCell(fmtTriple(r.legacy), 26),
          padCell(fmtTriple(r.omc), 26),
          padCell(r.x64.ok && r.c99.ok ? fmtRatio(r.c99.wallMs, r.x64.wallMs) : "-", 7),
          padCell(r.x64.ok && r.legacy.ok ? fmtRatio(r.legacy.wallMs, r.x64.wallMs) : "-", 7),
          padCell(r.x64.ok && r.omc.ok ? fmtRatio(r.omc.wallMs, r.x64.wallMs) : "-", 8),
        ].join(" | "),
      );
    }

    // ── PART B: Warm Steady-State Multi-Iteration Benchmarks ──
    console.log("\n--- PART B: WARM STEADY-STATE PER-ITERATION BENCHMARKS (Excludes Startup / Hydration) ---\n");

    const warmMsWasmPath = path.join(workDir, "warm_ms.wasm");
    const warmMsCPath = path.join(workDir, "warm_ms.c");
    const warmMsC99Bin = path.join(workDir, "warm_ms_c99");
    fs.writeFileSync(warmMsSrcPath, buildWarmMsDriverSource(), "utf8");

    execFileSync("node", [runWasmScript, msxWasm, warmMsSrcPath, "--lib", "-o", warmMsWasmPath], {
      cwd: repoRoot,
      stdio: "pipe",
    });
    execFileSync("node", [msScript, warmMsSrcPath, "--target=c99", "-o", warmMsCPath], {
      cwd: repoRoot,
      stdio: "pipe",
    });
    execFileSync("cc", ["-O2", warmMsCPath, "-o", warmMsC99Bin, "-lm", "-lpthread"], {
      cwd: repoRoot,
      stdio: "pipe",
    });

    // Instantiate warm WASM module once in-process
    const warmBytes = fs.readFileSync(warmMsWasmPath);
    const warmMod = await WebAssembly.compile(warmBytes);
    const noop = () => 0;
    const warmInst = await WebAssembly.instantiate(warmMod, {
      env: {
        host_print: noop,
        host_eprint: noop,
        host_read_file: () => -1,
        host_write_file: () => 0,
        host_arg_count: () => 0,
        host_arg_get: () => -1,
        host_list_dir: () => -1,
        host_exec: () => -1,
        host_exit: noop,
      },
    });
    const runWarmWasm = warmInst.exports.run_bench;

    // Run Legacy TS warm worker
    const legWarmProc = spawnSync("node", [selfPath, "--legacy-warm"], { cwd: repoRoot, encoding: "utf8" });
    const legWarm = legWarmProc.status === 0 ? JSON.parse(legWarmProc.stdout.trim()) : {};

    const warmRows = [];
    for (const m of MODELS.slice(0, 2)) {
      for (const doSim of [0, 1]) {
        const taskLabel = `${m.id} (${doSim ? "sim" : "flatten"})`;
        const wasmIters = 50;
        // 1 warmup call on WASM export
        runWarmWasm(m.warmId, doSim, 1);
        const wc0 = process.cpuUsage();
        const wt0 = performance.now();
        runWarmWasm(m.warmId, doSim, wasmIters);
        const wasmWarmMs = (performance.now() - wt0) / wasmIters;
        const wcDelta = process.cpuUsage(wc0);
        const wasmWarmCpu = (wcDelta.user + wcDelta.system) / 1000 / wasmIters;

        // C99 steady-state delta: (T(201) - T(1)) / 200
        const cIters = 200;
        const cBase = runIsolated([warmMsC99Bin, String(m.warmId), String(doSim), "1"]);
        const cBulk = runIsolated([warmMsC99Bin, String(m.warmId), String(doSim), String(1 + cIters)]);
        const c99WarmMs = Math.max(0.001, (cBulk.wallMs - cBase.wallMs) / cIters);
        const c99WarmCpu = Math.max(0.001, (cBulk.cpuMs - cBase.cpuMs) / cIters);

        // Legacy TS warm
        const legEntry = legWarm[`${m.id}:${doSim ? "sim" : "flatten"}`];

        // OMC warm flatten delta via repeated instantiateModel in .mos (for flatten only; sim triggers gcc each time)
        let omcWarmMs = NaN;
        let omcWarmCpu = NaN;
        if (!doSim) {
          const omcN = 20;
          const makeMos = (k) => {
            const lines = [`loadFile("${m.file.replace(/\\/g, "/")}");`];
            for (let i = 0; i < k; i++) lines.push(`instantiateModel(${m.className});`);
            return lines.join("\n");
          };
          fs.writeFileSync(path.join(omcWorkDir, "w1.mos"), makeMos(1), "utf8");
          fs.writeFileSync(path.join(omcWorkDir, "wN.mos"), makeMos(1 + omcN), "utf8");
          const o1 = runIsolated(["omc", "w1.mos"], { cwd: omcWorkDir });
          const oN = runIsolated(["omc", "wN.mos"], { cwd: omcWorkDir });
          if (o1.ok && oN.ok) {
            omcWarmMs = Math.max(0.01, (oN.wallMs - o1.wallMs) / omcN);
            omcWarmCpu = Math.max(0.01, (oN.cpuMs - o1.cpuMs) / omcN);
          }
        }

        warmRows.push({
          task: taskLabel,
          c99Ms: c99WarmMs,
          c99Cpu: c99WarmCpu,
          wasmMs: wasmWarmMs,
          wasmCpu: wasmWarmCpu,
          legMs: legEntry?.wallMs ?? NaN,
          legCpu: legEntry?.cpuMs ?? NaN,
          omcMs: omcWarmMs,
          omcCpu: omcWarmCpu,
        });
      }
    }

    console.log(
      [
        padCell("Task", 24, false),
        padCell("MS C99 -O2 (Wall/CPU)", 22),
        padCell("MS WASM (Wall/CPU)", 22),
        padCell("Legacy TS (Wall/CPU)", 22),
        padCell("OMC (Wall/CPU)", 22),
        padCell("C99/TS", 8),
        padCell("C99/OMC", 8),
        padCell("C99/WASM", 8),
      ].join(" | "),
    );
    console.log("-".repeat(150));
    const fmtPair = (w, c) => (Number.isFinite(w) ? `${w.toFixed(3)}ms/${c.toFixed(3)}ms` : "n/a");
    for (const r of warmRows) {
      console.log(
        [
          padCell(r.task, 24, false),
          padCell(fmtPair(r.c99Ms, r.c99Cpu), 22),
          padCell(fmtPair(r.wasmMs, r.wasmCpu), 22),
          padCell(fmtPair(r.legMs, r.legCpu), 22),
          padCell(fmtPair(r.omcMs, r.omcCpu), 22),
          padCell(fmtRatio(r.legMs, r.c99Ms), 8),
          padCell(fmtRatio(r.omcMs, r.c99Ms), 8),
          padCell(fmtRatio(r.wasmMs, r.c99Ms), 8),
        ].join(" | "),
      );
    }

    // Also print Legacy TS warm for large models (Bug3817, AIMC_DOLTotal, MSL ChuaCircuit, MSL Rectifier)
    console.log("\nLegacy TS Warm In-Process (Large Models, post-JIT / post-MSL hydration):");
    for (const m of MODELS.slice(2)) {
      const f = legWarm[`${m.id}:flatten`];
      const s = legWarm[`${m.id}:sim`];
      console.log(
        `  ${padCell(m.id, 18, false)} flatten=${f ? `${f.wallMs.toFixed(1)}ms (cpu ${f.cpuMs.toFixed(1)}ms, ${f.iters} iters)` : "n/a"}${
          s ? ` | sim=${s.wallMs.toFixed(1)}ms (cpu ${s.cpuMs.toFixed(1)}ms, ${s.iters} iters)` : ""
        }`,
      );
    }

    if (builtTempC99) {
      console.log("\nNote: Built temporary C99 binary from cli.ms (dist/modelica_cli_c99 was absent).");
    }
    console.log("\nBenchmark complete.");
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(warmMsSrcPath, { force: true });
  }
}

await main();

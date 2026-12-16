#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Automated MSL & Standalone Numerical Simulation Trajectory Parity Verifier
// Compares ModelScript (`modelica_cli_c99` / `modelica_cli.wasm`) against OpenModelica (`omc`).

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const testsDir = import.meta.dirname;
const pkgDir = path.resolve(testsDir, "..");
const repoRoot = path.resolve(pkgDir, "../..");

const MODELICA_TESTSUITE_DIR = path.join(repoRoot, "languages", "modelica", "testsuite", "OpenModelica");
const MSL_DIR = path.join(repoRoot, "data", "libraries", "Modelica", "4.0.0", "extracted", "Modelica");
const RUN_WASM_SCRIPT = path.join(pkgDir, "host", "run-wasm.mjs");
const MS_SCRIPT = path.join(pkgDir, "host", "ms.mjs");
const CLI_MS = path.join(pkgDir, "languages", "modelica", "cli.ms");
const DEFAULT_C99_BIN = path.join(pkgDir, "dist", "modelica_cli_c99");
const DEFAULT_WASM_BIN = path.join(pkgDir, "dist", "modelica_cli.wasm");

const DEFAULT_CASES = [
  {
    id: "BouncingBall",
    kind: "file",
    file: path.join(MODELICA_TESTSUITE_DIR, "flattening/modelica/equations/BouncingBall.mo"),
    className: "BouncingBall",
    stopTime: 1.0,
    steps: 200,
    vars: [{ ms: "height", omc: "height" }, { ms: "velocity", omc: "velocity" }],
  },
  {
    id: "Circle",
    kind: "file",
    file: path.join(MODELICA_TESTSUITE_DIR, "flattening/modelica/equations/Circle.mo"),
    className: "Circle",
    stopTime: 1.0,
    steps: 200,
    vars: [
      { ms: "x", omc: "x", fallbackMs: "x_out" },
      { ms: "y", omc: "y", fallbackMs: "y_out" },
    ],
  },
  {
    id: "MSL ChuaCircuit",
    kind: "msl",
    mslDir: MSL_DIR,
    className: "Modelica.Electrical.Analog.Examples.ChuaCircuit",
    stopTime: 20.0,
    steps: 400,
    vars: [
      { ms: "L.i", omc: "L.i", fallbackMs: "L.p.i" },
      { ms: "C1.v", omc: "C1.v" },
      { ms: "C2.v", omc: "C2.v" },
    ],
  },
  {
    id: "MSL TwoMasses",
    kind: "msl",
    mslDir: MSL_DIR,
    className: "Modelica.Thermal.HeatTransfer.Examples.TwoMasses",
    stopTime: 1.0,
    steps: 200,
    vars: [
      { ms: "mass1.T", omc: "mass1.T" },
      { ms: "mass2.T", omc: "mass2.T" },
      { ms: "Tsensor1.T", omc: "Tsensor1.T" },
      { ms: "Tsensor2.T", omc: "Tsensor2.T" },
    ],
  },
  {
    id: "MSL CauerLowPassAnalog",
    kind: "msl",
    mslDir: MSL_DIR,
    className: "Modelica.Electrical.Analog.Examples.CauerLowPassAnalog",
    stopTime: 10.0,
    steps: 400,
    vars: [
      { ms: "C1.v", omc: "C1.v" },
      { ms: "C3.v", omc: "C3.v" },
      { ms: "C5.v", omc: "C5.v" },
    ],
  },
  {
    id: "MSL First",
    kind: "msl",
    mslDir: MSL_DIR,
    className: "Modelica.Mechanics.Rotational.Examples.First",
    stopTime: 1.0,
    steps: 200,
    vars: [
      { ms: "inertia1.phi", omc: "inertia1.phi" },
      { ms: "inertia1.w", omc: "inertia1.w" },
      { ms: "inertia2.phi", omc: "inertia2.phi" },
      { ms: "inertia2.w", omc: "inertia2.w" },
      { ms: "inertia3.w", omc: "inertia3.w" },
    ],
  },
  {
    id: "MSL RollingWheel",
    kind: "msl",
    mslDir: MSL_DIR,
    className: "Modelica.Mechanics.Rotational.Examples.RollingWheel",
    stopTime: 5.0,
    steps: 200,
    vars: [
      { ms: "inertia.phi", omc: "inertia.phi" },
      { ms: "inertia.w", omc: "inertia.w" },
      { ms: "mass.s", omc: "mass.s" },
      { ms: "mass.v", omc: "mass.v" },
    ],
  },
  {
    id: "MSL Accelerate",
    kind: "msl",
    mslDir: MSL_DIR,
    className: "Modelica.Mechanics.Translational.Examples.Accelerate",
    stopTime: 1.0,
    steps: 200,
    vars: [
      { ms: "mass.s", omc: "mass.s" },
      { ms: "mass.v", omc: "mass.v" },
      { ms: "accelerate.s", omc: "accelerate.s" },
    ],
  },
  {
    id: "MSL Damper",
    kind: "msl",
    mslDir: MSL_DIR,
    className: "Modelica.Mechanics.Translational.Examples.Damper",
    stopTime: 1.0,
    steps: 200,
    vars: [
      { ms: "mass1.s", omc: "mass1.s" },
      { ms: "mass1.v", omc: "mass1.v" },
      { ms: "mass2.s", omc: "mass2.s" },
      { ms: "mass2.v", omc: "mass2.v" },
    ],
  },
  {
    id: "MSL SeriesResonance",
    kind: "msl",
    mslDir: MSL_DIR,
    className: "Modelica.Electrical.Analog.Examples.SeriesResonance",
    stopTime: 1.0,
    steps: 200,
    vars: [
      { ms: "inductor1.i", omc: "inductor1.i" },
      { ms: "capacitor1.v", omc: "capacitor1.v" },
      { ms: "inductor2.i", omc: "inductor2.i" },
      { ms: "capacitor2.v", omc: "capacitor2.v" },
    ],
  },
];

function parseArgs(argv) {
  const opts = {
    bin: null,
    useWasm: false,
    buildTmp: false,
    tol: 1e-2,
    modelFilter: null,
    verbose: false,
    stepsOverride: null,
  };
  for (const a of argv) {
    if (a.startsWith("--bin=")) opts.bin = path.resolve(repoRoot, a.slice(6));
    else if (a === "--wasm") opts.useWasm = true;
    else if (a === "--build-tmp") opts.buildTmp = true;
    else if (a.startsWith("--tol=")) opts.tol = Number(a.slice(6));
    else if (a.startsWith("--model=")) opts.modelFilter = a.slice(8);
    else if (a.startsWith("--steps=")) opts.stepsOverride = Number(a.slice(8));
    else if (a === "--verbose" || a === "-v") opts.verbose = true;
  }
  return opts;
}

function parseCsvText(csvText) {
  const lines = csvText.trim().split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return null;
  const header = lines[0].split(",").map((s) => s.trim().replace(/^"|"$/g, ""));
  const cols = new Map();
  for (let i = 0; i < header.length; i++) {
    // Keep first occurrence if duplicate _dummy columns exist
    if (!cols.has(header[i])) cols.set(header[i], []);
  }
  const colArrays = header.map((h) => cols.get(h));
  const rowCount = lines.length - 1;
  for (let r = 1; r < lines.length; r++) {
    const parts = lines[r].split(",");
    for (let c = 0; c < header.length; c++) {
      // Only push into first matching column index to avoid double-pushing duplicate _dummy headers
      if (cols.get(header[c]) === colArrays[c] && colArrays[c].length < r) {
        colArrays[c].push(Number(parts[c]));
      }
    }
  }
  return { header, cols, rowCount };
}

function interpolateOmc(omcTimes, omcVals, t, msVal) {
  const n = omcTimes.length;
  if (n === 0) return NaN;
  if (t <= omcTimes[0] + 1e-12) return omcVals[0];
  if (t >= omcTimes[n - 1] - 1e-12) return omcVals[n - 1];

  // Binary search for exact or duplicate-timestamp event rows within 1e-6s
  let lo = 0;
  let hi = n - 1;
  let exactIdx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (Math.abs(omcTimes[mid] - t) < 1e-6) {
      exactIdx = mid;
      break;
    }
    if (omcTimes[mid] < t) lo = mid + 1;
    else hi = mid - 1;
  }
  if (exactIdx !== -1) {
    let s = exactIdx;
    while (s > 0 && Math.abs(omcTimes[s - 1] - t) < 1e-6) s--;
    let e = exactIdx;
    while (e < n - 1 && Math.abs(omcTimes[e + 1] - t) < 1e-6) e++;
    if (s < e && Number.isFinite(msVal)) {
      let best = omcVals[s];
      let bestDiff = Math.abs(msVal - best);
      for (let k = s + 1; k <= e; k++) {
        const d = Math.abs(msVal - omcVals[k]);
        if (d < bestDiff) {
          bestDiff = d;
          best = omcVals[k];
        }
      }
      return best;
    }
    if (Math.abs(omcTimes[exactIdx] - t) < 1e-9) {
      return omcVals[exactIdx];
    }
  }

  // Linear interpolation in [omcTimes[mid], omcTimes[mid + 1]]
  lo = 0;
  hi = n - 2;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (omcTimes[mid] <= t && t <= omcTimes[mid + 1]) {
      const dt = omcTimes[mid + 1] - omcTimes[mid];
      if (dt === 0) {
        if (Number.isFinite(msVal)) {
          return Math.abs(msVal - omcVals[mid]) <= Math.abs(msVal - omcVals[mid + 1]) ? omcVals[mid] : omcVals[mid + 1];
        }
        return omcVals[mid + 1];
      }
      const frac = (t - omcTimes[mid]) / dt;
      return omcVals[mid] + frac * (omcVals[mid + 1] - omcVals[mid]);
    }
    if (omcTimes[mid] < t) lo = mid + 1;
    else hi = mid - 1;
  }
  return omcVals[n - 1];
}

function runModelScriptSim(runner, c, stopTime, steps) {
  const targetArg = c.kind === "msl" ? c.mslDir : c.file;
  const args = [
    ...(runner.prefixArgs || []),
    "sim",
    targetArg,
    c.className,
    "--csv",
    `--stop=${stopTime}`,
    `--steps=${steps}`,
  ];
  const res = spawnSync(runner.cmd, args, {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 60000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`ModelScript failed (rc=${res.status}): ${(res.stderr || res.stdout || "").slice(0, 400)}`);
  }
  const parsed = parseCsvText(res.stdout);
  if (!parsed) throw new Error(`ModelScript produced empty CSV`);
  return parsed;
}

function runOmcSim(omcWorkDir, c, stopTime, steps) {
  fs.rmSync(omcWorkDir, { recursive: true, force: true });
  fs.mkdirSync(omcWorkDir, { recursive: true });
  const loadTarget = c.kind === "msl" ? path.join(c.mslDir, "package.mo") : c.file;
  const mos = [
    `loadFile("${loadTarget.replace(/\\/g, "/")}");`,
    `simRes := simulate(${c.className}, startTime=0.0, stopTime=${stopTime}, numberOfIntervals=${steps}, outputFormat="csv", fileNamePrefix="omc_sim");`,
    `err := getErrorString();`,
    `if err <> "" then print("__OMC_MSG__:" + err + "\\n"); end if;`,
  ].join("\n");
  fs.writeFileSync(path.join(omcWorkDir, "sim.mos"), mos, "utf8");
  const res = spawnSync("omc", ["sim.mos"], {
    cwd: omcWorkDir,
    encoding: "utf8",
    timeout: 60000,
    maxBuffer: 32 * 1024 * 1024,
  });
  const csvPath = path.join(omcWorkDir, "omc_sim_res.csv");
  if (res.status !== 0 || !fs.existsSync(csvPath)) {
    throw new Error(`omc failed (rc=${res.status}): ${(res.stdout + "\n" + res.stderr).slice(0, 400)}`);
  }
  const parsed = parseCsvText(fs.readFileSync(csvPath, "utf8"));
  if (!parsed) throw new Error("omc produced empty CSV");
  return parsed;
}

function compareVar(msCsv, omcCsv, spec) {
  let msName = spec.ms;
  let msVals = msCsv.cols.get(msName);
  if (!msVals && spec.fallbackMs && msCsv.cols.has(spec.fallbackMs)) {
    msName = spec.fallbackMs;
    msVals = msCsv.cols.get(msName);
  }
  const omcVals = omcCsv.cols.get(spec.omc);
  if (!msVals) {
    return { ok: false, varLabel: `${spec.ms}`, error: `Missing in MS CSV (have: ${msCsv.header.slice(0, 12).join(",")})` };
  }
  if (!omcVals) {
    return { ok: false, varLabel: `${spec.omc}`, error: `Missing in OMC CSV` };
  }

  const msTimes = msCsv.cols.get("time");
  const omcTimes = omcCsv.cols.get("time");
  if (!msTimes || !omcTimes) {
    return { ok: false, varLabel: spec.omc, error: "Missing time column" };
  }

  let maxAbsOmc = 0;
  let minOmc = Infinity;
  let maxOmc = -Infinity;
  for (let i = 0; i < omcVals.length; i++) {
    const v = omcVals[i];
    if (Number.isFinite(v)) {
      const av = Math.abs(v);
      if (av > maxAbsOmc) maxAbsOmc = av;
      if (v < minOmc) minOmc = v;
      if (v > maxOmc) maxOmc = v;
    }
  }
  const normScale = maxAbsOmc > 1e-9 ? maxAbsOmc : 1.0;

  let sumSq = 0;
  let maxAbsErr = 0;
  let maxRelErr = 0;
  let worstT = 0;
  let worstMs = 0;
  let worstOmc = 0;
  const n = msTimes.length;

  for (let i = 0; i < n; i++) {
    const t = msTimes[i];
    const msV = msVals[i];
    const omcV = interpolateOmc(omcTimes, omcVals, t, msV);
    if (!Number.isFinite(msV) || !Number.isFinite(omcV)) {
      return { ok: false, varLabel: msName, rmse: Infinity, maxRelErr: Infinity, error: `Non-finite value at t=${t}` };
    }
    const err = Math.abs(msV - omcV);
    const rel = err / normScale;
    sumSq += err * err;
    if (err > maxAbsErr) maxAbsErr = err;
    if (rel > maxRelErr) {
      maxRelErr = rel;
      worstT = t;
      worstMs = msV;
      worstOmc = omcV;
    }
  }

  const rmse = Math.sqrt(sumSq / n);
  return {
    ok: true,
    varLabel: msName === spec.omc ? msName : `${msName} (vs ${spec.omc})`,
    nPts: n,
    rmse,
    maxAbsErr,
    maxRelErr,
    normScale,
    worstT,
    worstMs,
    worstOmc,
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const workDir = path.join(pkgDir, "dist", `tmp_w3_sim_parity_${process.pid}`);
  const omcWorkDir = path.join(workDir, "omc");
  fs.mkdirSync(workDir, { recursive: true });

  try {
    let runner;
    if (opts.buildTmp) {
      const tmpC = path.join(workDir, "cli.c");
      const tmpBin = path.join(workDir, "cli_c99");
      execFileSync("node", [MS_SCRIPT, CLI_MS, "--target=c99", "-o", tmpC], { cwd: repoRoot, stdio: "inherit" });
      execFileSync("cc", ["-O2", tmpC, "-o", tmpBin, "-lm", "-lpthread"], { cwd: repoRoot, stdio: "inherit" });
      runner = { label: "tmp_c99", cmd: tmpBin, prefixArgs: [] };
    } else if (opts.bin) {
      if (opts.bin.endsWith(".wasm")) {
        runner = { label: path.basename(opts.bin), cmd: "node", prefixArgs: [RUN_WASM_SCRIPT, opts.bin] };
      } else {
        runner = { label: path.basename(opts.bin), cmd: opts.bin, prefixArgs: [] };
      }
    } else if (opts.useWasm) {
      runner = { label: "modelica_cli.wasm", cmd: "node", prefixArgs: [RUN_WASM_SCRIPT, DEFAULT_WASM_BIN] };
    } else {
      runner = { label: "modelica_cli_c99", cmd: DEFAULT_C99_BIN, prefixArgs: [] };
    }

    const cases = DEFAULT_CASES.filter((c) => !opts.modelFilter || c.id.includes(opts.modelFilter) || c.className.includes(opts.modelFilter));
    if (cases.length === 0) {
      throw new Error(`No cases matched --model=${opts.modelFilter}`);
    }

    console.log(`MSL & Standalone Simulation Trajectory Parity Verifier (runner=${runner.label}, tol=${opts.tol})`);
    console.log("=".repeat(118));
    console.log(
      [
        "Model".padEnd(24),
        "Variable".padEnd(22),
        "Pts".padStart(5),
        "RMSE".padStart(12),
        "MaxAbsErr".padStart(12),
        "MaxRelErr".padStart(12),
        "Status".padStart(8),
      ].join(" | "),
    );
    console.log("-".repeat(118));

    let allPass = true;
    for (const c of cases) {
      const steps = opts.stepsOverride ?? c.steps;
      const msCsv = runModelScriptSim(runner, c, c.stopTime, steps);
      const omcCsv = runOmcSim(omcWorkDir, c, c.stopTime, steps);

      for (const vSpec of c.vars) {
        const res = compareVar(msCsv, omcCsv, vSpec);
        if (!res.ok) {
          allPass = false;
          console.log(
            [
              c.id.padEnd(24),
              res.varLabel.padEnd(22),
              "-".padStart(5),
              "-".padStart(12),
              "-".padStart(12),
              "-".padStart(12),
              "FAIL".padStart(8),
            ].join(" | ") + `  (${res.error})`,
          );
        } else {
          const pass = res.maxRelErr <= opts.tol;
          if (!pass) allPass = false;
          console.log(
            [
              c.id.padEnd(24),
              res.varLabel.padEnd(22),
              String(res.nPts).padStart(5),
              res.rmse.toExponential(3).padStart(12),
              res.maxAbsErr.toExponential(3).padStart(12),
              res.maxRelErr.toExponential(3).padStart(12),
              (pass ? "PASS" : "FAIL").padStart(8),
            ].join(" | "),
          );
          if (opts.verbose || !pass) {
            console.log(
              `    worst @ t=${res.worstT.toFixed(4)}: MS=${res.worstMs.toFixed(6)}, OMC=${res.worstOmc.toFixed(6)} (scale=${res.normScale.toExponential(3)})`,
            );
          }
        }
      }
    }
    console.log("=".repeat(118));
    if (!allPass) {
      process.exitCode = 1;
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main();

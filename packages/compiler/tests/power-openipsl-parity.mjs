#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Real OpenIPSL 3.1.0 + OpenModelica (`omc`) Cross-Validation Benchmark:
// Compares OpenModelica (`omc` + OpenIPSL 3.1.0) vs ModelScript (`dist/psse-native`)
// on IEEE 9-Bus (`OpenIPSL.Examples.IEEE9.IEEE_9_Buses`) and
// Kundur 2-Area (`OpenIPSL.Examples.TwoAreas.Two_Areas_PSSE_AVR`).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const WORK_DIR = path.join(__dirname, ".omc_work");

const OMC_BIN = "/usr/bin/omc";
const OPENIPSL_PKG = "/home/omar/.openmodelica/libraries/OpenIPSL 3.1.0/package.mo";
const PSSE_NATIVE = path.join(REPO_ROOT, "packages/compiler/dist/psse-native");
const IEEE9_RAW = path.join(REPO_ROOT, "languages/psse/examples/03-ieee9-dynamics/ieee9.raw");
const IEEE9_DYR = path.join(REPO_ROOT, "languages/psse/examples/03-ieee9-dynamics/ieee9.dyr");

// Kundur 2-Area (4 generators, 11 buses) PSS/E v33 .raw + .dyr matching OpenIPSL TwoAreas topology
const KUNDUR_RAW = `0, 100.00, 33, 0, 0, 60.00 / PSS/E-33.0 KUNDUR TWO-AREA 11-BUS TEST CASE
KUNDUR TWO-AREA 4-MACHINE SYSTEM
INTER-AREA OSCILLATION BENCHMARK
1, 'GEN1        ', 20.0000, 2, 1, 1, 1, 1.0300, 20.2000
2, 'GEN2        ', 20.0000, 2, 1, 1, 1, 1.0100, 10.5000
3, 'GEN3        ', 20.0000, 3, 2, 1, 1, 1.0300, -6.8000
4, 'GEN4        ', 20.0000, 2, 2, 1, 1, 1.0100, -17.0000
5, 'BUS 5       ', 230.0000, 1, 1, 1, 1, 1.0000, 13.0000
6, 'BUS 6       ', 230.0000, 1, 1, 1, 1, 0.9800, 3.0000
7, 'BUS 7       ', 230.0000, 1, 1, 1, 1, 0.9600, -5.0000
8, 'BUS 8       ', 230.0000, 1, 1, 1, 1, 0.9500, -18.0000
9, 'BUS 9       ', 230.0000, 1, 2, 1, 1, 0.9700, -32.0000
10, 'BUS 10      ', 230.0000, 1, 2, 1, 1, 0.9800, -23.0000
11, 'BUS 11      ', 230.0000, 1, 2, 1, 1, 1.0000, -13.0000
0 / END OF BUS DATA
7, '1 ', 1, 1, 1, 967.000, 100.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 1
9, '1 ', 1, 2, 1, 1767.000, 100.000, 0.0, 0.0, 0.0, 0.0, 2, 1, 1
0 / END OF LOAD DATA
7, '1 ', 1, 0.0, 200.0
9, '1 ', 1, 0.0, 350.0
0 / END OF FIXED SHUNT DATA
1, '1 ', 700.000, 185.000, 500.000, -300.000, 1.0300, 0, 900.00, 0.00000, 0.25000, 0.0, 0.0, 1.0, 1, 100.0, 900.0, 0.0
2, '1 ', 700.000, 235.000, 500.000, -300.000, 1.0100, 0, 900.00, 0.00000, 0.25000, 0.0, 0.0, 1.0, 1, 100.0, 900.0, 0.0
3, '1 ', 719.000, 176.000, 500.000, -300.000, 1.0300, 0, 900.00, 0.00000, 0.25000, 0.0, 0.0, 1.0, 1, 100.0, 900.0, 0.0
4, '1 ', 700.000, 202.000, 500.000, -300.000, 1.0100, 0, 900.00, 0.00000, 0.25000, 0.0, 0.0, 1.0, 1, 100.0, 900.0, 0.0
0 / END OF GENERATOR DATA
5, 6, '1 ', 0.00250, 0.02500, 0.04375, 1000.0, 1000.0, 1000.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 25.0
6, 7, '1 ', 0.00100, 0.01000, 0.01750, 1000.0, 1000.0, 1000.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 10.0
7, 8, '1 ', 0.01100, 0.11000, 0.19250, 600.0, 600.0, 600.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 110.0
7, 8, '2 ', 0.01100, 0.11000, 0.19250, 600.0, 600.0, 600.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 110.0
8, 9, '1 ', 0.01100, 0.11000, 0.19250, 600.0, 600.0, 600.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 110.0
8, 9, '2 ', 0.01100, 0.11000, 0.19250, 600.0, 600.0, 600.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 110.0
9, 10, '1 ', 0.00100, 0.01000, 0.01750, 1000.0, 1000.0, 1000.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 10.0
10, 11, '1 ', 0.00250, 0.02500, 0.04375, 1000.0, 1000.0, 1000.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 25.0
0 / END OF BRANCH DATA
1, 5, 0, '1 ', 1, 1, 1, 0.0, 0.0, 2, 'T1_5        ', 1, 1, 1.0
0.0000, 0.0167, 100.0
1.0, 20.0, 0.0, 900.0, 900.0, 900.0, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0.0, 0.0, 0.0
1.0, 230.0
2, 6, 0, '1 ', 1, 1, 1, 0.0, 0.0, 2, 'T2_6        ', 1, 1, 1.0
0.0000, 0.0167, 100.0
1.0, 20.0, 0.0, 900.0, 900.0, 900.0, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0.0, 0.0, 0.0
1.0, 230.0
3, 11, 0, '1 ', 1, 1, 1, 0.0, 0.0, 2, 'T3_11       ', 1, 1, 1.0
0.0000, 0.0167, 100.0
1.0, 20.0, 0.0, 900.0, 900.0, 900.0, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0.0, 0.0, 0.0
1.0, 230.0
4, 10, 0, '1 ', 1, 1, 1, 0.0, 0.0, 2, 'T4_10       ', 1, 1, 1.0
0.0000, 0.0167, 100.0
1.0, 20.0, 0.0, 900.0, 900.0, 900.0, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0.0, 0.0, 0.0
1.0, 230.0
0 / END OF TRANSFORMER DATA
0 / END OF AREA DATA
0 / END OF TWO-TERMINAL DC DATA
0 / END OF VSC DC DATA
0 / END OF SWITCHED SHUNT DATA
Q
`;

const KUNDUR_DYR = `1 'GENROU' 1 8.0 0.03 0.4 0.05 6.5 0.0 1.8 1.7 0.3 0.55 0.25 0.2 0.03 0.1 /
1 'SEXS' 1 0.1 10.0 200.0 0.05 -5.0 5.0 /
2 'GENROU' 1 8.0 0.03 0.4 0.05 6.5 0.0 1.8 1.7 0.3 0.55 0.25 0.2 0.03 0.1 /
2 'SEXS' 1 0.1 10.0 200.0 0.05 -5.0 5.0 /
3 'GENROU' 1 8.0 0.03 0.4 0.05 6.175 0.0 1.8 1.7 0.3 0.55 0.25 0.2 0.03 0.1 /
3 'SEXS' 1 0.1 10.0 200.0 0.05 -5.0 5.0 /
4 'GENROU' 1 8.0 0.03 0.4 0.05 6.175 0.0 1.8 1.7 0.3 0.55 0.25 0.2 0.03 0.1 /
4 'SEXS' 1 0.1 10.0 200.0 0.05 -5.0 5.0 /
`;

function runMeasured(cmd, args, cwd = REPO_ROOT, timeoutMs = 120000) {
  const py =
    "import subprocess,resource,time,sys,json; t0=time.perf_counter(); p=subprocess.run(sys.argv[1:], capture_output=True, text=True); dt=(time.perf_counter()-t0)*1000.0; rss=resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss; print(json.dumps({'rc':p.returncode,'ms':dt,'rssKb':rss,'stdout':p.stdout,'stderr':p.stderr}))";
  const raw = execFileSync("python3", ["-c", py, cmd, ...args], {
    cwd,
    encoding: "utf-8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs,
  });
  return JSON.parse(raw);
}

function parseCsvRows(csvText) {
  const lines = csvText
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  assert.ok(lines.length >= 2, "CSV has fewer than 2 lines");
  const headers = lines[0].split(",").map((h) => h.replace(/^"|"$/g, ""));
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].split(",");
    if (parts.length !== headers.length) continue;
    const obj = {};
    for (let c = 0; c < headers.length; c++) {
      obj[headers[c]] = Number(parts[c]);
    }
    rows.push(obj);
  }
  return { headers, rows };
}

function parseOmcTimings(stdout) {
  const keys = [
    "timeFrontend",
    "timeBackend",
    "timeSimCode",
    "timeTemplates",
    "timeCompile",
    "timeSimulation",
    "timeTotal",
  ];
  const out = {};
  for (const k of keys) {
    const m = stdout.match(new RegExp(`${k}\\s*=\\s*([0-9.eE+-]+)`));
    if (m) out[k] = Number(m[1]) * 1000.0; // convert s -> ms
  }
  return out;
}

function summarizeVoltageSeries(rows, timeCol, vCol, tFault, tClear, tEnd) {
  assert.ok(rows.length > 0, `Empty rows for ${vCol}`);
  const preRows = rows.filter((r) => r[timeCol] < tFault - 1e-9);
  const faultRows = rows.filter((r) => r[timeCol] >= tFault - 1e-9 && r[timeCol] <= tClear + 1e-9);
  const tailStart = Math.max(tClear + 0.5, tEnd - 2.0);
  const tailRows = rows.filter((r) => r[timeCol] >= tailStart - 1e-9);

  assert.ok(preRows.length > 0, `No pre-fault rows for ${vCol}`);
  assert.ok(faultRows.length > 0, `No fault rows for ${vCol}`);
  assert.ok(tailRows.length > 0, `No post-fault tail rows for ${vCol}`);

  const v0 = preRows[0][vCol];
  const vPreEnd = preRows[preRows.length - 1][vCol];
  let maxPreDrift = 0;
  for (const r of preRows) {
    const d = Math.abs(r[vCol] - v0);
    if (d > maxPreDrift) maxPreDrift = d;
  }

  let vFaultMin = Infinity;
  for (const r of faultRows) {
    if (r[vCol] < vFaultMin) vFaultMin = r[vCol];
  }

  const vEnd = rows[rows.length - 1][vCol];
  let tailSum = 0;
  let tailMin = Infinity;
  let tailMax = -Infinity;
  for (const r of tailRows) {
    const v = r[vCol];
    tailSum += v;
    if (v < tailMin) tailMin = v;
    if (v > tailMax) tailMax = v;
  }
  const vTailMean = tailSum / tailRows.length;

  return {
    v0,
    vPreEnd,
    maxPreDrift,
    vFaultMin,
    vEnd,
    vTailMean,
    tailSpread: tailMax - tailMin,
  };
}

function runOmcBenchmark({ name, modelFqn, stopTime, variableFilter, workSubdir }) {
  fs.mkdirSync(workSubdir, { recursive: true });
  const mosPath = path.join(workSubdir, "run.mos");
  const mos = [
    `ok := loadFile("${OPENIPSL_PKG}");`,
    `if not ok then exit(2); end if;`,
    `getErrorString();`,
    `simulate(${modelFqn}, stopTime=${stopTime}, outputFormat="csv", variableFilter="${variableFilter}");`,
    `getErrorString();`,
  ].join("\n");
  fs.writeFileSync(mosPath, mos + "\n", "utf-8");

  const run = runMeasured(OMC_BIN, ["run.mos"], workSubdir, 120000);
  assert.equal(run.rc, 0, `${name} omc failed (rc=${run.rc}):\n${run.stdout}\n${run.stderr}`);
  assert.ok(
    run.stdout.includes("The simulation finished successfully"),
    `${name} omc did not report simulation success:\n${run.stdout}`,
  );

  const csvPath = path.join(workSubdir, `${modelFqn}_res.csv`);
  assert.ok(fs.existsSync(csvPath), `${name} missing omc CSV at ${csvPath}`);
  const parsed = parseCsvRows(fs.readFileSync(csvPath, "utf-8"));
  const timingsMs = parseOmcTimings(run.stdout);

  return {
    wallMs: run.ms,
    rssKb: run.rssKb,
    rssMb: run.rssKb / 1024.0,
    timingsMs,
    csvRows: parsed.rows,
  };
}

function runPsseNativeBenchmark({ name, rawPath, dyrPath, faultBus, probeBus, tFault, tClear, tEnd, dt = 0.01 }) {
  const args = [
    rawPath,
    dyrPath,
    "--sim",
    `--fault-bus=${faultBus}`,
    ...(probeBus != null ? [`--bus=${probeBus}`] : []),
    `--t-fault=${tFault}`,
    `--t-clear=${tClear}`,
    `--t-end=${tEnd}`,
    `--dt=${dt}`,
    "--csv",
  ];
  const run = runMeasured(PSSE_NATIVE, args, REPO_ROOT, 45000);
  assert.equal(run.rc, 0, `${name} psse-native failed (rc=${run.rc}): ${run.stderr}`);
  const parsed = parseCsvRows(run.stdout);
  return {
    wallMs: run.ms,
    rssKb: run.rssKb,
    rssMb: run.rssKb / 1024.0,
    csvRows: parsed.rows,
  };
}

function fmt(val, digits = 2) {
  return Number.isFinite(val) ? val.toFixed(digits) : "N/A";
}

function printComparisonTable(title, rows) {
  console.log(`\n=== ${title} ===`);
  const colWidths = [30, 26, 26, 18];
  const pad = (s, w) => String(s).padEnd(w);
  const header =
    pad("Metric", colWidths[0]) +
    pad("omc + OpenIPSL 3.1.0", colWidths[1]) +
    pad("ModelScript psse-native", colWidths[2]) +
    pad("Ratio / Delta", colWidths[3]);
  console.log(header);
  console.log("-".repeat(colWidths.reduce((a, b) => a + b, 0)));
  for (const r of rows) {
    console.log(
      pad(r.metric, colWidths[0]) +
        pad(r.omc, colWidths[1]) +
        pad(r.native, colWidths[2]) +
        pad(r.delta, colWidths[3]),
    );
  }
}

async function main() {
  assert.ok(fs.existsSync(OMC_BIN), `Missing OpenModelica compiler at ${OMC_BIN}`);
  assert.ok(fs.existsSync(OPENIPSL_PKG), `Missing OpenIPSL 3.1.0 package.mo at ${OPENIPSL_PKG}`);
  assert.ok(fs.existsSync(PSSE_NATIVE), `Missing psse-native binary at ${PSSE_NATIVE}`);
  assert.ok(fs.existsSync(IEEE9_RAW), `Missing IEEE9 raw file at ${IEEE9_RAW}`);
  assert.ok(fs.existsSync(IEEE9_DYR), `Missing IEEE9 dyr file at ${IEEE9_DYR}`);

  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  fs.mkdirSync(WORK_DIR, { recursive: true });

  const report = {};

  try {
    // ------------------------------------------------------------------------
    // 1. IEEE 9-Bus Benchmark:
    //    OpenIPSL.Examples.IEEE9.IEEE_9_Buses
    //    - Fault at Bus 9 (`pwFault2`: R=0.01, X=0.01, t1=3.0s, t2=3.1s), stopTime=20s
    //    ModelScript dist/psse-native
    //    - `ieee9.raw` + `ieee9.dyr` (`--fault-bus=9 --t-fault=3.0 --t-clear=3.1 --t-end=20.0 --dt=0.01`)
    // ------------------------------------------------------------------------
    const ieee9Omc = runOmcBenchmark({
      name: "IEEE9-omc",
      modelFqn: "OpenIPSL.Examples.IEEE9.IEEE_9_Buses",
      stopTime: 20.0,
      variableFilter: "time|B1\\\\.v|B5\\\\.v|B9\\\\.v|gen1\\\\.gen\\\\.delta|gen2\\\\.gen\\\\.delta|gen3\\\\.gen\\\\.delta",
      workSubdir: path.join(WORK_DIR, "ieee9"),
    });

    const ieee9Native = runPsseNativeBenchmark({
      name: "IEEE9-native",
      rawPath: IEEE9_RAW,
      dyrPath: IEEE9_DYR,
      faultBus: 9,
      tFault: 3.0,
      tClear: 3.1,
      tEnd: 20.0,
      dt: 0.01,
    });
    const ieee9NativeB9 = runPsseNativeBenchmark({
      name: "IEEE9-native-B9",
      rawPath: IEEE9_RAW,
      dyrPath: IEEE9_DYR,
      faultBus: 9,
      probeBus: 9,
      tFault: 3.0,
      tClear: 3.1,
      tEnd: 20.0,
      dt: 0.01,
    });

    const i9OmcB1 = summarizeVoltageSeries(ieee9Omc.csvRows, "time", "B1.v", 3.0, 3.1, 20.0);
    const i9OmcB9 = summarizeVoltageSeries(ieee9Omc.csvRows, "time", "B9.v", 3.0, 3.1, 20.0);
    const i9NatB1 = summarizeVoltageSeries(ieee9Native.csvRows, "t", "vm0_pu", 3.0, 3.1, 20.0);
    const i9NatB9 = summarizeVoltageSeries(ieee9NativeB9.csvRows, "t", "vm0_pu", 3.0, 3.1, 20.0);

    // Physical sanity assertions
    assert.ok(Math.abs(i9OmcB1.v0 - 1.04) < 1e-3, `omc IEEE9 B1 t=0 expected ~1.04, got ${i9OmcB1.v0}`);
    assert.ok(Math.abs(i9NatB1.v0 - 1.04) < 1e-4, `native IEEE9 B1 t=0 expected 1.04, got ${i9NatB1.v0}`);
    assert.ok(i9NatB1.maxPreDrift < 1e-5, `native IEEE9 pre-fault drift too high: ${i9NatB1.maxPreDrift}`);
    assert.ok(i9OmcB9.vFaultMin < 0.25, `omc IEEE9 fault bus B9 did not dip as expected: ${i9OmcB9.vFaultMin}`);
    assert.ok(i9NatB1.vFaultMin < 0.9, `native IEEE9 B1 did not dip during fault: ${i9NatB1.vFaultMin}`);
    assert.ok(Math.abs(i9OmcB1.vEnd - 1.04) < 0.05, `omc IEEE9 B1 did not recover post-fault: ${i9OmcB1.vEnd}`);
    assert.ok(Math.abs(i9NatB1.vEnd - 1.04) < 0.02, `native IEEE9 B1 did not recover post-fault: ${i9NatB1.vEnd}`);
    assert.ok(ieee9Native.wallMs < ieee9Omc.wallMs, "Expected psse-native to be faster than omc");
    assert.ok(ieee9Native.rssKb < ieee9Omc.rssKb, "Expected psse-native to use less Peak RSS than omc");

    const i9Speedup = ieee9Omc.wallMs / ieee9Native.wallMs;
    const i9MemRatio = ieee9Omc.rssKb / ieee9Native.rssKb;
    const i9MemReductionPct = ((ieee9Omc.rssKb - ieee9Native.rssKb) / ieee9Omc.rssKb) * 100.0;

    printComparisonTable("IEEE 9-Bus Benchmark (Fault @ Bus 9, t=3.0..3.1s, StopTime=20s)", [
      {
        metric: "Wall Time (end-to-end)",
        omc: `${fmt(ieee9Omc.wallMs, 1)} ms (${fmt(ieee9Omc.wallMs / 1000, 2)} s)`,
        native: `${fmt(ieee9Native.wallMs, 2)} ms`,
        delta: `${fmt(i9Speedup, 1)}x speedup`,
      },
      {
        metric: "Peak RSS",
        omc: `${fmt(ieee9Omc.rssMb, 2)} MB (${ieee9Omc.rssKb} KB)`,
        native: `${fmt(ieee9Native.rssMb, 2)} MB (${ieee9Native.rssKb} KB)`,
        delta: `${fmt(i9MemReductionPct, 1)}% (${fmt(i9MemRatio, 1)}x)`,
      },
      {
        metric: "Pre-fault V (B1, t=0)",
        omc: `${fmt(i9OmcB1.v0, 5)} pu`,
        native: `${fmt(i9NatB1.v0, 5)} pu`,
        delta: `diff=${fmt(Math.abs(i9OmcB1.v0 - i9NatB1.v0), 5)}`,
      },
      {
        metric: "Pre-fault Drift (B1, t<3s)",
        omc: `${fmt(i9OmcB1.maxPreDrift, 5)} pu`,
        native: `${fmt(i9NatB1.maxPreDrift, 6)} pu`,
        delta: "flatness",
      },
      {
        metric: "Fault Dip Min V (B1)",
        omc: `${fmt(i9OmcB1.vFaultMin, 5)} pu`,
        native: `${fmt(i9NatB1.vFaultMin, 5)} pu`,
        delta: "diff Z_f/model",
      },
      {
        metric: "Fault Dip Min V (B9 faulted)",
        omc: `${fmt(i9OmcB9.vFaultMin, 5)} pu`,
        native: `${fmt(i9NatB9.vFaultMin, 5)} pu`,
        delta: `diff=${fmt(Math.abs(i9OmcB9.vFaultMin - i9NatB9.vFaultMin), 5)}`,
      },
      {
        metric: "Post-fault Settled V (B1,20s)",
        omc: `${fmt(i9OmcB1.vEnd, 5)} pu`,
        native: `${fmt(i9NatB1.vEnd, 5)} pu`,
        delta: `diff=${fmt(Math.abs(i9OmcB1.vEnd - i9NatB1.vEnd), 5)}`,
      },
    ]);

    report.ieee9 = {
      omcModel: "OpenIPSL.Examples.IEEE9.IEEE_9_Buses",
      modelNotes:
        "OpenIPSL IEEE_9_Buses uses PSAT.Order4 + PSAT.AVR.AVRTypeII with pwFault2 (R=0.01, X=0.01 pu) on B9; " +
        "ModelScript ieee9.raw/.dyr uses GENROU + SEXS + TGOV1 with psse-native bolted fault (rFault=1e-4, xFault=1e-4 pu) on Bus 9 and CSV reporting vm0_pu (Bus 1).",
      omc: {
        wallMs: Number(ieee9Omc.wallMs.toFixed(2)),
        peakRssKb: ieee9Omc.rssKb,
        peakRssMb: Number(ieee9Omc.rssMb.toFixed(2)),
        timingsMs: ieee9Omc.timingsMs,
        csvPoints: ieee9Omc.csvRows.length,
        b1: i9OmcB1,
        b9: i9OmcB9,
      },
      psseNative: {
        wallMs: Number(ieee9Native.wallMs.toFixed(2)),
        peakRssKb: ieee9Native.rssKb,
        peakRssMb: Number(ieee9Native.rssMb.toFixed(2)),
        csvPoints: ieee9Native.csvRows.length,
        b1: i9NatB1,
      },
      speedup: Number(i9Speedup.toFixed(2)),
      memoryReductionPct: Number(i9MemReductionPct.toFixed(2)),
    };

    // ------------------------------------------------------------------------
    // 2. Kundur 2-Area Benchmark (PSS/E GENROU + Exciter):
    //    OpenIPSL.Examples.TwoAreas.Two_Areas_PSSE_AVR
    //    - Fault at Bus 8 (`pwFault`: R=0, X=1e-5, t1=3.0s, t2=3.2s), stopTime=10s
    //    ModelScript dist/psse-native
    //    - Kundur 2-Area (`GENROU + SEXS`, `--fault-bus=8 --t-fault=3.0 --t-clear=3.2 --t-end=10.0 --dt=0.01`)
    // ------------------------------------------------------------------------
    const kundurDir = path.join(WORK_DIR, "kundur");
    fs.mkdirSync(kundurDir, { recursive: true });
    const kRawPath = path.join(kundurDir, "kundur2area.raw");
    const kDyrPath = path.join(kundurDir, "kundur2area.dyr");
    fs.writeFileSync(kRawPath, KUNDUR_RAW, "utf-8");
    fs.writeFileSync(kDyrPath, KUNDUR_DYR, "utf-8");

    const kundurOmc = runOmcBenchmark({
      name: "TwoAreas-omc",
      modelFqn: "OpenIPSL.Examples.TwoAreas.Two_Areas_PSSE_AVR",
      stopTime: 10.0,
      variableFilter: "time|bus1\\\\.v|bus7\\\\.v|bus8\\\\.v|bus9\\\\.v|g1\\\\.g1\\\\.SPEED|g3\\\\.g3\\\\.SPEED",
      workSubdir: kundurDir,
    });

    const kundurNative = runPsseNativeBenchmark({
      name: "TwoAreas-native",
      rawPath: kRawPath,
      dyrPath: kDyrPath,
      faultBus: 8,
      tFault: 3.0,
      tClear: 3.2,
      tEnd: 10.0,
      dt: 0.01,
    });
    const kundurNativeB8 = runPsseNativeBenchmark({
      name: "TwoAreas-native-B8",
      rawPath: kRawPath,
      dyrPath: kDyrPath,
      faultBus: 8,
      probeBus: 8,
      tFault: 3.0,
      tClear: 3.2,
      tEnd: 10.0,
      dt: 0.01,
    });

    const kOmcB1 = summarizeVoltageSeries(kundurOmc.csvRows, "time", "bus1.v", 3.0, 3.2, 10.0);
    const kOmcB8 = summarizeVoltageSeries(kundurOmc.csvRows, "time", "bus8.v", 3.0, 3.2, 10.0);
    const kNatB1 = summarizeVoltageSeries(kundurNative.csvRows, "t", "vm0_pu", 3.0, 3.2, 10.0);
    const kNatB8 = summarizeVoltageSeries(kundurNativeB8.csvRows, "t", "vm0_pu", 3.0, 3.2, 10.0);

    assert.ok(Math.abs(kOmcB1.v0 - 1.03) < 1e-3, `omc TwoAreas bus1 t=0 expected ~1.03, got ${kOmcB1.v0}`);
    assert.ok(Math.abs(kNatB1.v0 - 1.03) < 1e-4, `native Kundur bus1 t=0 expected 1.03, got ${kNatB1.v0}`);
    assert.ok(kNatB1.maxPreDrift < 1e-5, `native Kundur pre-fault drift too high: ${kNatB1.maxPreDrift}`);
    assert.ok(kOmcB8.vFaultMin < 0.01, `omc TwoAreas fault bus8 did not dip near zero: ${kOmcB8.vFaultMin}`);
    assert.ok(kOmcB1.vFaultMin < 0.95 && kNatB1.vFaultMin < 0.95, "Expected bus1 voltage dip during Bus 8 fault");
    assert.ok(Math.abs(kOmcB1.vEnd - 1.03) < 0.06 && Math.abs(kNatB1.vEnd - 1.03) < 0.06, "Expected bus1 post-fault recovery");
    assert.ok(kundurNative.wallMs < kundurOmc.wallMs, "Expected psse-native to be faster than omc on Kundur 2-Area");
    assert.ok(kundurNative.rssKb < kundurOmc.rssKb, "Expected psse-native to use less Peak RSS than omc on Kundur 2-Area");

    const kSpeedup = kundurOmc.wallMs / kundurNative.wallMs;
    const kMemRatio = kundurOmc.rssKb / kundurNative.rssKb;
    const kMemReductionPct = ((kundurOmc.rssKb - kundurNative.rssKb) / kundurOmc.rssKb) * 100.0;

    printComparisonTable("Kundur 2-Area Benchmark (Fault @ Bus 8, t=3.0..3.2s, StopTime=10s)", [
      {
        metric: "Wall Time (end-to-end)",
        omc: `${fmt(kundurOmc.wallMs, 1)} ms (${fmt(kundurOmc.wallMs / 1000, 2)} s)`,
        native: `${fmt(kundurNative.wallMs, 2)} ms`,
        delta: `${fmt(kSpeedup, 1)}x speedup`,
      },
      {
        metric: "Peak RSS",
        omc: `${fmt(kundurOmc.rssMb, 2)} MB (${kundurOmc.rssKb} KB)`,
        native: `${fmt(kundurNative.rssMb, 2)} MB (${kundurNative.rssKb} KB)`,
        delta: `${fmt(kMemReductionPct, 1)}% (${fmt(kMemRatio, 1)}x)`,
      },
      {
        metric: "Pre-fault V (Bus 1, t=0)",
        omc: `${fmt(kOmcB1.v0, 5)} pu`,
        native: `${fmt(kNatB1.v0, 5)} pu`,
        delta: `diff=${fmt(Math.abs(kOmcB1.v0 - kNatB1.v0), 5)}`,
      },
      {
        metric: "Pre-fault Drift (B1, t<3s)",
        omc: `${fmt(kOmcB1.maxPreDrift, 5)} pu`,
        native: `${fmt(kNatB1.maxPreDrift, 6)} pu`,
        delta: "flatness",
      },
      {
        metric: "Fault Dip Min V (Bus 1)",
        omc: `${fmt(kOmcB1.vFaultMin, 5)} pu`,
        native: `${fmt(kNatB1.vFaultMin, 5)} pu`,
        delta: `diff=${fmt(Math.abs(kOmcB1.vFaultMin - kNatB1.vFaultMin), 5)}`,
      },
      {
        metric: "Fault Dip Min V (Bus 8)",
        omc: `${fmt(kOmcB8.vFaultMin, 5)} pu`,
        native: `${fmt(kNatB8.vFaultMin, 5)} pu`,
        delta: `diff=${fmt(Math.abs(kOmcB8.vFaultMin - kNatB8.vFaultMin), 5)}`,
      },
      {
        metric: "Post-fault Settled V (B1,10s)",
        omc: `${fmt(kOmcB1.vEnd, 5)} pu`,
        native: `${fmt(kNatB1.vEnd, 5)} pu`,
        delta: `diff=${fmt(Math.abs(kOmcB1.vEnd - kNatB1.vEnd), 5)}`,
      },
    ]);

    report.kundur2area = {
      omcModel: "OpenIPSL.Examples.TwoAreas.Two_Areas_PSSE_AVR",
      modelNotes:
        "OpenIPSL Two_Areas_PSSE_AVR uses PSSE.GENROU with SEXS (G1,G3) and ESDC1A (G2,G4), fault at bus8 (R=0, X=1e-5 pu); " +
        "ModelScript Kundur case uses GENROU + SEXS on all 4 generators with psse-native bolted fault (rFault=1e-4, xFault=1e-4 pu) at Bus 8.",
      omc: {
        wallMs: Number(kundurOmc.wallMs.toFixed(2)),
        peakRssKb: kundurOmc.rssKb,
        peakRssMb: Number(kundurOmc.rssMb.toFixed(2)),
        timingsMs: kundurOmc.timingsMs,
        csvPoints: kundurOmc.csvRows.length,
        bus1: kOmcB1,
        bus8: kOmcB8,
      },
      psseNative: {
        wallMs: Number(kundurNative.wallMs.toFixed(2)),
        peakRssKb: kundurNative.rssKb,
        peakRssMb: Number(kundurNative.rssMb.toFixed(2)),
        csvPoints: kundurNative.csvRows.length,
        bus1: kNatB1,
      },
      speedup: Number(kSpeedup.toFixed(2)),
      memoryReductionPct: Number(kMemReductionPct.toFixed(2)),
    };

    console.log("\n=== OpenIPSL 3.1.0 + OpenModelica Cross-Validation JSON ===");
    console.log(JSON.stringify(report, null, 2));
  } finally {
    fs.rmSync(WORK_DIR, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

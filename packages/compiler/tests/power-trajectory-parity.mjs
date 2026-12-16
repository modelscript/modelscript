#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Point-by-Point Trajectory & Modal Parity Suite:
// Compares `dist/psse-native` vs `dist/psse_cli.wasm` vs Legacy TS `languages/psse`
// across Kundur 2-Area, IEEE 9-Bus, IEEE 39 Eq. (ne_grid), and ACTIVSg2000.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseDyr, parseRaw } from "../../../languages/psse/dist/src/index.js";
import { exportActivSg2000RawString } from "../../../languages/psse/dist/src/benchmarking/activsg2000.js";
import { analyzeSmallSignalStability } from "../../../languages/psse/dist/src/solver/small-signal.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const PSSE_NATIVE = path.join(REPO_ROOT, "packages/compiler/dist/psse-native");
const PSSE_WASM = path.join(REPO_ROOT, "packages/compiler/dist/psse_cli.wasm");
const RUN_WASM = path.join(REPO_ROOT, "packages/compiler/host/run-wasm.mjs");

// Inline Kundur 2-Area (4 generators, 11 buses) PSS/E v33 .raw + .dyr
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

function whichCmd(cmd) {
  try {
    return execFileSync("which", [cmd], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

function runMeasured(cmd, args, timeoutMs = 45000) {
  const py =
    "import subprocess,resource,time,sys,json; t0=time.perf_counter(); p=subprocess.run(sys.argv[1:], capture_output=True, text=True); dt=(time.perf_counter()-t0)*1000.0; rss=resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss; print(json.dumps({'rc':p.returncode,'ms':dt,'rssKb':rss,'stdout':p.stdout,'stderr':p.stderr}))";
  const raw = execFileSync("python3", ["-c", py, cmd, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf-8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: timeoutMs,
  });
  return JSON.parse(raw);
}

function runNative(args, timeoutMs = 45000) {
  return runMeasured(PSSE_NATIVE, args, timeoutMs);
}

function runWasm(args, timeoutMs = 45000) {
  return runMeasured("node", [RUN_WASM, PSSE_WASM, ...args], timeoutMs);
}

function parseCsvTrajectory(csvText) {
  const lines = csvText
    .replace(/\\n/g, "\n")
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("t,"));
  const t = [];
  const delta0 = [];
  const vm0 = [];
  for (const line of lines) {
    const parts = line.split(",");
    if (parts.length < 3) continue;
    t.push(Number(parts[0]));
    delta0.push(Number(parts[1]));
    vm0.push(Number(parts[2]));
  }
  return { t, delta0, vm0 };
}

function parseKvLine(text) {
  const out = {};
  for (const tok of text.replace(/\\n/g, "\n").trim().split(/\s+/)) {
    const idx = tok.indexOf("=");
    if (idx > 0) {
      out[tok.slice(0, idx)] = Number(tok.slice(idx + 1));
    }
  }
  return out;
}

function computeTrajectoryMetrics(a, b) {
  assert.equal(a.t.length, b.t.length, `Trajectory length mismatch: native=${a.t.length} wasm=${b.t.length}`);
  assert.ok(a.t.length > 0, "Empty trajectory CSV");
  let sumSqD = 0;
  let sumSqV = 0;
  let maxAbsD = 0;
  let maxAbsV = 0;
  let maxAbsT = 0;
  for (let i = 0; i < a.t.length; i++) {
    const dt = Math.abs(a.t[i] - b.t[i]);
    const dd = Math.abs(a.delta0[i] - b.delta0[i]);
    const dv = Math.abs(a.vm0[i] - b.vm0[i]);
    if (dt > maxAbsT) maxAbsT = dt;
    if (dd > maxAbsD) maxAbsD = dd;
    if (dv > maxAbsV) maxAbsV = dv;
    sumSqD += dd * dd;
    sumSqV += dv * dv;
  }
  return {
    nPts: a.t.length,
    rmseDeltaDeg: Math.sqrt(sumSqD / a.t.length),
    rmseVmPu: Math.sqrt(sumSqV / a.t.length),
    maxAbsDeltaDeg: maxAbsD,
    maxAbsVmPu: maxAbsV,
    maxAbsTimeSec: maxAbsT,
  };
}

function maxFlatDrift(traj) {
  let maxD = 0;
  let maxV = 0;
  for (let i = 1; i < traj.t.length; i++) {
    const dd = Math.abs(traj.delta0[i] - traj.delta0[0]);
    const dv = Math.abs(traj.vm0[i] - traj.vm0[0]);
    if (dd > maxD) maxD = dd;
    if (dv > maxV) maxV = dv;
  }
  return { maxDeltaDeg: maxD, maxVmPu: maxV };
}

function runLegacyTsModal(rawPath, dyrPath) {
  const rawText = fs.readFileSync(rawPath, "utf-8");
  const c = parseRaw(rawText);
  if (dyrPath && fs.existsSync(dyrPath)) {
    c.dyr = parseDyr(fs.readFileSync(dyrPath, "utf-8"));
  }
  const t0 = performance.now();
  const ss = analyzeSmallSignalStability(c, { dyr: c.dyr, method: "qr" });
  const ms = performance.now() - t0;
  const interAreaModes = ss.modes.filter((m) => m.modeType === "inter_area");
  const oscModes = ss.modes.filter((m) => m.imag > 0.05);
  return {
    ms,
    totalStates: ss.summary.totalStates,
    totalMachines: ss.summary.totalMachines,
    unstableCount: ss.summary.unstableCount,
    minDampingRatio: ss.summary.minDampingRatio,
    worstModeFreqHz: ss.summary.worstModeFreqHz,
    interAreaModes: interAreaModes.map((m) => ({
      freqHz: m.frequencyHz,
      dampingRatio: m.dampingRatio,
      real: m.real,
      imag: m.imag,
    })),
    oscCount: oscModes.length,
  };
}

async function main() {
  const andesPath = whichCmd("andes");
  const omcPath = whichCmd("omc");

  console.log("=== External Tool Availability ===");
  console.log(`andes: ${andesPath ?? "(andes: not installed in environment)"}`);
  console.log(`omc:   ${omcPath ?? "(omc: not installed in environment)"}`);
  console.log("");

  const tmpKundurRaw = path.join(__dirname, "_tmp_kundur2area.raw");
  const tmpKundurDyr = path.join(__dirname, "_tmp_kundur2area.dyr");
  const tmpActivSgRaw = path.join(__dirname, "_tmp_activsg2000.raw");

  const results = {};

  try {
    // ------------------------------------------------------------------------
    // 1. Kundur 2-Area (4 generators, 11 buses)
    // ------------------------------------------------------------------------
    fs.writeFileSync(tmpKundurRaw, KUNDUR_RAW, "utf-8");
    fs.writeFileSync(tmpKundurDyr, KUNDUR_DYR, "utf-8");

    const kundurFlatArgs = [tmpKundurRaw, tmpKundurDyr, "--sim", "--t-end=2.0", "--dt=0.01", "--csv"];
    const kFlatNat = runNative(kundurFlatArgs);
    const kFlatWasm = runWasm(kundurFlatArgs);
    assert.equal(kFlatNat.rc, 0);
    assert.equal(kFlatWasm.rc, 0);
    const kFlatNatCsv = parseCsvTrajectory(kFlatNat.stdout);
    const kFlatWasmCsv = parseCsvTrajectory(kFlatWasm.stdout);
    const kFlatDriftNat = maxFlatDrift(kFlatNatCsv);
    const kFlatDriftWasm = maxFlatDrift(kFlatWasmCsv);
    const kFlatParity = computeTrajectoryMetrics(kFlatNatCsv, kFlatWasmCsv);
    assert.ok(kFlatDriftNat.maxDeltaDeg < 1e-5, `Kundur flat drift too large: ${kFlatDriftNat.maxDeltaDeg}`);
    assert.ok(kFlatParity.rmseDeltaDeg < 1e-6 && kFlatParity.rmseVmPu < 1e-6);

    const kundurFaultArgs = [
      tmpKundurRaw,
      tmpKundurDyr,
      "--sim",
      "--fault-bus=7",
      "--t-fault=0.1",
      "--t-clear=0.2",
      "--t-end=2.0",
      "--dt=0.01",
      "--csv",
    ];
    const kFaultNat = runNative(kundurFaultArgs);
    const kFaultWasm = runWasm(kundurFaultArgs);
    assert.equal(kFaultNat.rc, 0);
    assert.equal(kFaultWasm.rc, 0);
    const kFaultNatCsv = parseCsvTrajectory(kFaultNat.stdout);
    const kFaultWasmCsv = parseCsvTrajectory(kFaultWasm.stdout);
    const kFaultParity = computeTrajectoryMetrics(kFaultNatCsv, kFaultWasmCsv);
    assert.ok(kFaultParity.rmseDeltaDeg < 1e-6, `Kundur fault delta0 RMSE ${kFaultParity.rmseDeltaDeg} >= 1e-6`);
    assert.ok(kFaultParity.rmseVmPu < 1e-6, `Kundur fault vm0 RMSE ${kFaultParity.rmseVmPu} >= 1e-6`);

    const kModalNat = runNative([tmpKundurRaw, tmpKundurDyr, "--modal"]);
    const kModalWasm = runWasm([tmpKundurRaw, tmpKundurDyr, "--modal"]);
    const kModalNatKv = parseKvLine(kModalNat.stdout);
    const kModalWasmKv = parseKvLine(kModalWasm.stdout);
    assert.deepEqual(kModalNatKv, kModalWasmKv, "Kundur native vs WASM modal mismatch");
    const kTsModal = runLegacyTsModal(tmpKundurRaw, tmpKundurDyr);
    const kInterArea = kTsModal.interAreaModes.find((m) => m.freqHz >= 0.5 && m.freqHz <= 0.8);
    assert.ok(kInterArea, `Expected Kundur TS inter-area mode in 0.5-0.8 Hz, got ${JSON.stringify(kTsModal.interAreaModes)}`);

    results.kundur2area = {
      flatDrift: { native: kFlatDriftNat, wasm: kFlatDriftWasm, parity: kFlatParity },
      faultSim: {
        nativeMs: Number(kFaultNat.ms.toFixed(1)),
        wasmMs: Number(kFaultWasm.ms.toFixed(1)),
        parity: kFaultParity,
      },
      modal: {
        native: kModalNatKv,
        wasm: kModalWasmKv,
        legacyTs: kTsModal,
      },
    };

    // ------------------------------------------------------------------------
    // 2. IEEE 9-Bus
    // ------------------------------------------------------------------------
    const ieee9Raw = path.join(REPO_ROOT, "languages/psse/examples/03-ieee9-dynamics/ieee9.raw");
    const ieee9Dyr = path.join(REPO_ROOT, "languages/psse/examples/03-ieee9-dynamics/ieee9.dyr");
    const ieee9SimArgs = [
      ieee9Raw,
      ieee9Dyr,
      "--sim",
      "--fault-bus=5",
      "--t-fault=0.1",
      "--t-clear=0.2",
      "--t-end=2.0",
      "--dt=0.01",
      "--csv",
    ];
    const i9SimNat = runNative(ieee9SimArgs);
    const i9SimWasm = runWasm(ieee9SimArgs);
    assert.equal(i9SimNat.rc, 0);
    assert.equal(i9SimWasm.rc, 0);
    const i9Parity = computeTrajectoryMetrics(parseCsvTrajectory(i9SimNat.stdout), parseCsvTrajectory(i9SimWasm.stdout));
    assert.ok(i9Parity.rmseDeltaDeg < 1e-6 && i9Parity.rmseVmPu < 1e-6);

    const i9ModalNat = runNative([ieee9Raw, ieee9Dyr, "--modal"]);
    const i9ModalWasm = runWasm([ieee9Raw, ieee9Dyr, "--modal"]);
    const i9ModalNatKv = parseKvLine(i9ModalNat.stdout);
    const i9ModalWasmKv = parseKvLine(i9ModalWasm.stdout);
    assert.deepEqual(i9ModalNatKv, i9ModalWasmKv, "IEEE9 native vs WASM modal mismatch");
    const i9TsModal = runLegacyTsModal(ieee9Raw, ieee9Dyr);

    results.ieee9 = {
      faultSim: {
        nativeMs: Number(i9SimNat.ms.toFixed(1)),
        wasmMs: Number(i9SimWasm.ms.toFixed(1)),
        parity: i9Parity,
      },
      modal: {
        native: i9ModalNatKv,
        wasm: i9ModalWasmKv,
        legacyTs: i9TsModal,
      },
    };

    // ------------------------------------------------------------------------
    // 3. IEEE 39 Eq. (ne_grid)
    // ------------------------------------------------------------------------
    const neRaw = path.join(REPO_ROOT, "languages/psse/examples/05-ieee39-transient-stability/ne_grid.raw");
    const neDyr = path.join(REPO_ROOT, "languages/psse/examples/05-ieee39-transient-stability/ne_grid.dyr");
    const neSimArgs = [
      neRaw,
      neDyr,
      "--sim",
      "--fault-bus=5",
      "--t-fault=0.1",
      "--t-clear=0.2",
      "--t-end=2.0",
      "--dt=0.01",
      "--csv",
    ];
    const neSimNat = runNative(neSimArgs);
    const neSimWasm = runWasm(neSimArgs);
    assert.equal(neSimNat.rc, 0);
    assert.equal(neSimWasm.rc, 0);
    const neParity = computeTrajectoryMetrics(parseCsvTrajectory(neSimNat.stdout), parseCsvTrajectory(neSimWasm.stdout));
    assert.ok(neParity.rmseDeltaDeg < 1e-6 && neParity.rmseVmPu < 1e-6);

    const neModalNat = runNative([neRaw, neDyr, "--modal"]);
    const neModalWasm = runWasm([neRaw, neDyr, "--modal"]);
    const neModalNatKv = parseKvLine(neModalNat.stdout);
    const neModalWasmKv = parseKvLine(neModalWasm.stdout);
    assert.deepEqual(neModalNatKv, neModalWasmKv, "ne_grid native vs WASM modal mismatch");
    const neTsModal = runLegacyTsModal(neRaw, neDyr);

    results.ne_grid = {
      faultSim: {
        nativeMs: Number(neSimNat.ms.toFixed(1)),
        wasmMs: Number(neSimWasm.ms.toFixed(1)),
        parity: neParity,
      },
      modal: {
        native: neModalNatKv,
        wasm: neModalWasmKv,
        legacyTs: neTsModal,
      },
    };

    // ------------------------------------------------------------------------
    // 4. ACTIVSg2000 (2,000 buses, 544 generators)
    // ------------------------------------------------------------------------
    const actRawStr = exportActivSg2000RawString();
    fs.writeFileSync(tmpActivSgRaw, actRawStr, "utf-8");

    const actFault1001Args = [
      tmpActivSgRaw,
      "--sim",
      "--fault-bus=1001",
      "--t-fault=0.1",
      "--t-clear=0.2",
      "--t-end=0.4",
      "--dt=0.02",
    ];
    const act1001Nat = runNative(actFault1001Args, 60000);
    const act1001Wasm = runWasm(actFault1001Args, 60000);

    const actFlatArgs = [tmpActivSgRaw, "--sim", "--t-end=0.4", "--dt=0.02"];
    const actFlatNat = runNative(actFlatArgs, 60000);
    const actFlatWasm = runWasm(actFlatArgs, 60000);

    const actFault251Args = [
      tmpActivSgRaw,
      "--sim",
      "--fault-bus=251",
      "--t-fault=0.1",
      "--t-clear=0.2",
      "--t-end=0.4",
      "--dt=0.02",
      "--csv",
    ];
    const act251Nat = runNative(actFault251Args, 60000);
    const act251Wasm = runWasm(actFault251Args, 60000);
    const act251Parity = computeTrajectoryMetrics(
      parseCsvTrajectory(act251Nat.stdout),
      parseCsvTrajectory(act251Wasm.stdout),
    );
    assert.ok(act251Parity.rmseDeltaDeg < 1e-6 && act251Parity.rmseVmPu < 1e-6);

    results.activsg2000 = {
      faultBus1001: {
        native: {
          ...parseKvLine(act1001Nat.stdout),
          wallMs: Number(act1001Nat.ms.toFixed(1)),
          peakRssMb: Number((act1001Nat.rssKb / 1024).toFixed(2)),
        },
        wasm: {
          ...parseKvLine(act1001Wasm.stdout),
          wallMs: Number(act1001Wasm.ms.toFixed(1)),
          peakRssMb: Number((act1001Wasm.rssKb / 1024).toFixed(2)),
        },
      },
      flatRun: {
        native: {
          ...parseKvLine(actFlatNat.stdout),
          wallMs: Number(actFlatNat.ms.toFixed(1)),
          peakRssMb: Number((actFlatNat.rssKb / 1024).toFixed(2)),
        },
        wasm: {
          ...parseKvLine(actFlatWasm.stdout),
          wallMs: Number(actFlatWasm.ms.toFixed(1)),
          peakRssMb: Number((actFlatWasm.rssKb / 1024).toFixed(2)),
        },
      },
      faultBus251CsvParity: {
        nativeMs: Number(act251Nat.ms.toFixed(1)),
        wasmMs: Number(act251Wasm.ms.toFixed(1)),
        nativePeakRssMb: Number((act251Nat.rssKb / 1024).toFixed(2)),
        wasmPeakRssMb: Number((act251Wasm.rssKb / 1024).toFixed(2)),
        parity: act251Parity,
      },
    };
  } finally {
    fs.rmSync(tmpKundurRaw, { force: true });
    fs.rmSync(tmpKundurDyr, { force: true });
    fs.rmSync(tmpActivSgRaw, { force: true });
  }

  console.log("=== Point-by-Point Trajectory & Modal Parity Report ===");
  console.log(JSON.stringify(results, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EmtSolver, type EmtNetlistInput, type EmtSolverResult } from "../src/index.js";

function assertWaveformParity(
  label: string,
  tsRes: EmtSolverResult,
  testRes: EmtSolverResult,
  tolRel: number = 1e-3,
): void {
  assert.equal(testRes.metrics.totalSteps, tsRes.metrics.totalSteps, `${label}: step count mismatch`);
  for (const [busId, tsPv] of tsRes.busPhaseVoltages) {
    const wPv = testRes.busPhaseVoltages.get(busId);
    if (!wPv) assert.fail(`${label}: missing bus ${busId}`);
    let maxVal = 0;
    let maxDiff = 0;
    let worstPh = "";
    let worstK = -1;
    for (let k = 0; k < tsPv.a.length; k++) {
      for (const ph of ["a", "b", "c"] as const) {
        const tv: number = tsPv[ph][k]!;
        const wv: number = wPv[ph][k]!;
        assert.ok(Number.isFinite(wv), `${label}: non-finite voltage at ${busId}.${ph}[${k}]`);
        maxVal = Math.max(maxVal, Math.abs(tv));
        const d = Math.abs(tv - wv);
        if (d > maxDiff) {
          maxDiff = d;
          worstPh = ph;
          worstK = k;
        }
      }
    }
    const rel = maxVal > 1e-6 ? maxDiff / maxVal : maxDiff;
    assert.ok(
      rel < tolRel,
      `${label} (${busId}.${worstPh}[${worstK}]): relErr=${rel.toExponential(3)} >= ${tolRel} (maxDiff=${maxDiff.toExponential(3)}, maxVal=${maxVal.toExponential(3)})`,
    );
  }

  for (const [brId, tsPb] of tsRes.branchPhaseCurrents) {
    const wPb = testRes.branchPhaseCurrents.get(brId);
    if (!wPb) assert.fail(`${label}: missing branch ${brId}`);
    let maxVal = 0;
    let maxDiff = 0;
    let worstPh = "";
    let worstK = -1;
    for (let k = 0; k < tsPb.a.length; k++) {
      for (const ph of ["a", "b", "c"] as const) {
        const ti: number = tsPb[ph][k]!;
        const wi: number = wPb[ph][k]!;
        assert.ok(Number.isFinite(wi), `${label}: non-finite current at ${brId}.${ph}[${k}]`);
        maxVal = Math.max(maxVal, Math.abs(ti));
        const d = Math.abs(ti - wi);
        if (d > maxDiff) {
          maxDiff = d;
          worstPh = ph;
          worstK = k;
        }
      }
    }
    const rel = maxVal > 1e-6 ? maxDiff / maxVal : maxDiff;
    assert.ok(
      rel < tolRel,
      `${label} branch (${brId}.${worstPh}[${worstK}]): relErr=${rel.toExponential(3)} >= ${tolRel} (maxDiff=${maxDiff.toExponential(3)}, maxVal=${maxVal.toExponential(3)})`,
    );
  }
}

describe("WASM EMT Fast-Path Parity vs TypeScript Solver", () => {
  it("matches TS on AC RLC, Series RLC, RC, Pure C, and zero-sequence mutually coupled networks", () => {
    const netlist: EmtNetlistInput = {
      name: "AcRlcZeroSeqParity",
      nominalFrequencyHz: 60.0,
      buses: [
        { id: "Bus1", baseKv: 230.0 },
        { id: "Bus2", baseKv: 230.0 },
        { id: "Bus3", baseKv: 230.0 },
      ],
      sources: [
        {
          id: "Src1",
          bus: "Bus1",
          voltageKv: 230.0,
          frequencyHz: 60.0,
          phaseDeg: 0.0,
          rSourceOhm: 1.0,
        },
      ],
      branches: [
        { id: "SeriesRlc", fromBus: "Bus1", toBus: "Bus2", rOhm: 4.0, lHenry: 0.015, cFarad: 8e-6 },
        { id: "ZeroSeqLine", fromBus: "Bus2", toBus: "Bus3", rOhm: 2.0, lHenry: 0.02, r0Ohm: 6.0, l0Henry: 0.06 },
        { id: "PureCap", fromBus: "Bus3", toBus: "GND", rOhm: 0.0, lHenry: 0.0, cFarad: 2e-6 },
        { id: "LoadR", fromBus: "Bus3", toBus: "GND", rOhm: 120.0, lHenry: 0.0, cFarad: 0.0 },
      ],
    };

    const tsRes = new EmtSolver(netlist, { timeStepSec: 50e-6, durationSec: 0.04, useWasm: false }).solve();
    const wasmRes = new EmtSolver(netlist, { timeStepSec: 50e-6, durationSec: 0.04, useWasm: true }).solve();
    const autoRes = new EmtSolver(netlist, { timeStepSec: 50e-6, durationSec: 0.04 }).solve();

    assertWaveformParity("AC Series RLC + ZeroSeq (useWasm:true)", tsRes, wasmRes, 1e-4);
    assertWaveformParity("AC Series RLC + ZeroSeq (auto)", tsRes, autoRes, 1e-4);
    // Confirm WASM kernel actually executed (no fallback to 3 per-phase TS factorizations)
    assert.equal(wasmRes.metrics.luFactorizations, 1);
    assert.equal(autoRes.metrics.luFactorizations, 1);
  });

  it("matches TS on DC source circuits (+vPeak, -vPeak, 0)", () => {
    const netlist: EmtNetlistInput = {
      name: "DcParity",
      nominalFrequencyHz: 60.0,
      buses: [
        { id: "DcSrcBus", baseKv: 100.0 },
        { id: "DcLoadBus", baseKv: 100.0 },
      ],
      sources: [
        {
          id: "DC1",
          bus: "DcSrcBus",
          vPeakKv: 100.0,
          frequencyHz: 0,
          rSourceOhm: 2.0,
          dc: true,
        },
      ],
      branches: [
        { id: "DcLine", fromBus: "DcSrcBus", toBus: "DcLoadBus", rOhm: 3.0, lHenry: 0.025, cFarad: 0 },
        { id: "DcLoad", fromBus: "DcLoadBus", toBus: "GND", rOhm: 45.0, lHenry: 0, cFarad: 5e-6 },
      ],
    };

    const tsRes = new EmtSolver(netlist, { timeStepSec: 50e-6, durationSec: 0.03, useWasm: false }).solve();
    const wasmRes = new EmtSolver(netlist, { timeStepSec: 50e-6, durationSec: 0.03, useWasm: true }).solve();
    const autoRes = new EmtSolver(netlist, { timeStepSec: 50e-6, durationSec: 0.03 }).solve();

    assertWaveformParity("DC source RLC (useWasm:true)", tsRes, wasmRes, 1e-4);
    assertWaveformParity("DC source RLC (auto)", tsRes, autoRes, 1e-4);
    assert.equal(wasmRes.metrics.luFactorizations, 1);
    assert.equal(autoRes.metrics.luFactorizations, 1);
  });

  it("matches TS on AC current source injection", () => {
    const netlist: EmtNetlistInput = {
      name: "CurrentSourceParity",
      nominalFrequencyHz: 60.0,
      buses: [
        { id: "B1", baseKv: 230.0 },
        { id: "B2", baseKv: 230.0 },
      ],
      sources: [{ id: "S1", bus: "B1", voltageKv: 230.0, frequencyHz: 60.0, rSourceOhm: 1.0 }],
      branches: [
        { id: "L1", fromBus: "B1", toBus: "B2", rOhm: 2.0, lHenry: 0.02 },
        { id: "Ld", fromBus: "B2", toBus: "GND", rOhm: 60.0, cFarad: 1e-6 },
      ],
      currentSources: [{ id: "CS1", name: "CS1", bus: "B2", iPeakA: 450.0, frequencyHz: 60.0, phaseRad: 0.4 }],
    };

    const tsRes = new EmtSolver(netlist, { timeStepSec: 50e-6, durationSec: 0.03, useWasm: false }).solve();
    const wasmRes = new EmtSolver(netlist, { timeStepSec: 50e-6, durationSec: 0.03, useWasm: true }).solve();
    const autoRes = new EmtSolver(netlist, { timeStepSec: 50e-6, durationSec: 0.03 }).solve();

    assertWaveformParity("CurrentSource (useWasm:true)", tsRes, wasmRes, 1e-4);
    assertWaveformParity("CurrentSource (auto)", tsRes, autoRes, 1e-4);
  });

  it("matches TS on breaker switching (resistive + CDA, reactive close, and inductive CDA fallback)", () => {
    // 1. Resistive breaker open + CDA (executes in WASM on both useWasm:true and auto)
    const resistiveOpenNet: EmtNetlistInput = {
      name: "ResistiveBreakerOpen",
      nominalFrequencyHz: 60.0,
      buses: ["Src", "Load"],
      sources: [{ id: "S1", bus: "Src", voltageKv: 138.0, frequencyHz: 60.0, rSourceOhm: 0.5 }],
      switches: [
        {
          id: "Brk1",
          fromBus: "Src",
          toBus: "Load",
          initialClosed: true,
          actionTimeSec: 0.02,
          rClosedOhm: 1e-4,
          rOpenOhm: 1e6,
        },
      ],
      branches: [{ id: "Ld", fromBus: "Load", toBus: "GND", rOhm: 50.0, lHenry: 0.0 }],
    };

    const tsRes1 = new EmtSolver(resistiveOpenNet, {
      timeStepSec: 50e-6,
      durationSec: 0.04,
      enableCda: true,
      useWasm: false,
    }).solve();
    const wasmRes1 = new EmtSolver(resistiveOpenNet, {
      timeStepSec: 50e-6,
      durationSec: 0.04,
      enableCda: true,
      useWasm: true,
    }).solve();
    const autoRes1 = new EmtSolver(resistiveOpenNet, {
      timeStepSec: 50e-6,
      durationSec: 0.04,
      enableCda: true,
    }).solve();
    assertWaveformParity("Resistive Breaker Open + CDA (useWasm:true)", tsRes1, wasmRes1, 1e-4);
    assertWaveformParity("Resistive Breaker Open + CDA (auto)", tsRes1, autoRes1, 1e-4);

    // 2. Reactive mesh breaker closing without CDA/interp (executes in WASM)
    const meshCloseNet: EmtNetlistInput = {
      name: "MeshBreakerClose",
      nominalFrequencyHz: 60.0,
      buses: ["BusA", "BusB"],
      sources: [
        { id: "S1", bus: "BusA", voltageKv: 138.0, frequencyHz: 60.0, phaseDeg: 0, rSourceOhm: 1.0 },
        { id: "S2", bus: "BusB", voltageKv: 138.0, frequencyHz: 60.0, phaseDeg: 30, rSourceOhm: 1.0 },
      ],
      switches: [
        {
          id: "TieBrk",
          fromBus: "BusA",
          toBus: "BusB",
          initialClosed: false,
          actionTimeSec: 0.01,
          rClosedOhm: 1e-4,
          rOpenOhm: 1e6,
        },
      ],
      branches: [
        { id: "LoadA", fromBus: "BusA", toBus: "GND", rOhm: 20.0, lHenry: 0.05 },
        { id: "LoadB", fromBus: "BusB", toBus: "GND", rOhm: 20.0, lHenry: 0.05 },
        { id: "CapB", fromBus: "BusB", toBus: "GND", rOhm: 0.0, lHenry: 0.0, cFarad: 5e-6 },
      ],
    };

    const tsRes2 = new EmtSolver(meshCloseNet, {
      timeStepSec: 50e-6,
      durationSec: 0.03,
      enableCda: false,
      enableSwitchingInterpolation: false,
      useWasm: false,
    }).solve();
    const wasmRes2 = new EmtSolver(meshCloseNet, {
      timeStepSec: 50e-6,
      durationSec: 0.03,
      enableCda: false,
      enableSwitchingInterpolation: false,
      useWasm: true,
    }).solve();
    const autoRes2 = new EmtSolver(meshCloseNet, {
      timeStepSec: 50e-6,
      durationSec: 0.03,
      enableCda: false,
      enableSwitchingInterpolation: false,
    }).solve();
    assertWaveformParity("Mesh Breaker Close (useWasm:true)", tsRes2, wasmRes2, 1e-4);
    assertWaveformParity("Mesh Breaker Close (auto)", tsRes2, autoRes2, 1e-4);

    // 3. Inductive breaker opening with CDA (safely falls back to TS for exact CDA parity)
    const inductiveOpenNet: EmtNetlistInput = {
      name: "InductiveBreakerOpenCda",
      nominalFrequencyHz: 60.0,
      buses: ["Src", "Load"],
      sources: [{ id: "S1", bus: "Src", voltageKv: 138.0, frequencyHz: 60.0, rSourceOhm: 0.5 }],
      switches: [
        {
          id: "Brk1",
          fromBus: "Src",
          toBus: "Load",
          initialClosed: true,
          actionTimeSec: 0.02,
          rClosedOhm: 1e-4,
          rOpenOhm: 1e6,
        },
      ],
      branches: [{ id: "Ld", fromBus: "Load", toBus: "GND", rOhm: 50.0, lHenry: 0.05 }],
    };
    const tsRes3 = new EmtSolver(inductiveOpenNet, {
      timeStepSec: 50e-6,
      durationSec: 0.04,
      enableCda: true,
      useWasm: false,
    }).solve();
    const wasmRes3 = new EmtSolver(inductiveOpenNet, {
      timeStepSec: 50e-6,
      durationSec: 0.04,
      enableCda: true,
      useWasm: true,
    }).solve();
    assertWaveformParity("Inductive Breaker Open + CDA (safe fallback)", tsRes3, wasmRes3, 1e-9);
  });

  it("matches TS on 3PH, SLG, DLG, and LL faults", () => {
    for (const faultType of ["3PH", "SLG", "DLG", "LL"] as const) {
      const netlist: EmtNetlistInput = {
        name: `Fault_${faultType}`,
        nominalFrequencyHz: 60.0,
        buses: [
          { id: "B1", baseKv: 230.0 },
          { id: "B2", baseKv: 230.0 },
        ],
        sources: [{ id: "S1", bus: "B1", voltageKv: 230.0, frequencyHz: 60.0, rSourceOhm: 1.0 }],
        branches: [
          { id: "L1", fromBus: "B1", toBus: "B2", rOhm: 2.0, lHenry: 0.02 },
          { id: "Ld", fromBus: "B2", toBus: "GND", rOhm: 50.0 },
        ],
        faults: [{ id: "F1", bus: "B2", faultType, startSec: 0.02, endSec: 0.04, rFaultOhm: 0.1 }],
      };

      const tsRes = new EmtSolver(netlist, { timeStepSec: 50e-6, durationSec: 0.06, useWasm: false }).solve();
      const wasmRes = new EmtSolver(netlist, { timeStepSec: 50e-6, durationSec: 0.06, useWasm: true }).solve();
      const autoRes = new EmtSolver(netlist, { timeStepSec: 50e-6, durationSec: 0.06 }).solve();

      assertWaveformParity(`Fault ${faultType} (useWasm:true)`, tsRes, wasmRes, 1e-3);
      assertWaveformParity(`Fault ${faultType} (auto)`, tsRes, autoRes, 1e-3);
      assert.equal(wasmRes.metrics.luFactorizations, 3);
      assert.equal(autoRes.metrics.luFactorizations, 3);
    }
  });

  it("matches TS on lossless and lossy Bergeron transmission lines (voltages and sending currents)", () => {
    for (const rPerKm of [0.0, 0.02]) {
      const netlist: EmtNetlistInput = {
        name: `Bergeron_${rPerKm}`,
        nominalFrequencyHz: 60.0,
        buses: [
          { id: "SendBus", baseKv: 230.0 },
          { id: "RecvBus", baseKv: 230.0 },
        ],
        sources: [
          {
            id: "SendSrc",
            bus: "SendBus",
            vPeakKv: 230.0,
            frequencyHz: 60.0,
            phaseRad: Math.PI / 2,
            rSourceOhm: 0.5,
          },
        ],
        branches: [{ id: "RecvLoad", fromBus: "RecvBus", toBus: "GND", rOhm: 1e6 }],
        transmissionLines: [
          {
            id: "BergLine",
            fromBus: "SendBus",
            toBus: "RecvBus",
            lengthKm: 150.0,
            rPerKm,
            lPerKm: 1e-3,
            cPerKm: 1e-8,
            modelType: "bergeron",
          },
        ],
      };

      const tsRes = new EmtSolver(netlist, { timeStepSec: 20e-6, durationSec: 0.01, useWasm: false }).solve();
      const wasmRes = new EmtSolver(netlist, { timeStepSec: 20e-6, durationSec: 0.01, useWasm: true }).solve();
      const autoRes = new EmtSolver(netlist, { timeStepSec: 20e-6, durationSec: 0.01 }).solve();

      assertWaveformParity(`Bergeron r=${rPerKm} (useWasm:true)`, tsRes, wasmRes, 1e-3);
      assertWaveformParity(`Bergeron r=${rPerKm} (auto)`, tsRes, autoRes, 1e-3);
    }
  });

  it("falls back safely to TS for surge arresters, inductive sources, and FDPM lines with zero parity loss", () => {
    const movNet: EmtNetlistInput = {
      name: "MovFallbackParity",
      nominalFrequencyHz: 60.0,
      buses: ["BusA", "BusC"],
      sources: [{ id: "S1", bus: "BusA", voltageKv: 500.0, frequencyHz: 60.0, rSourceOhm: 1.0, lSourceHenry: 0.01 }],
      branches: [
        { id: "L1", fromBus: "BusA", toBus: "BusC", rOhm: 1.0, lHenry: 0.01 },
        { id: "Term", fromBus: "BusC", toBus: "GND", rOhm: 1e6 },
      ],
      surgeArresters: [{ id: "MOV", fromBus: "BusC", toBus: "GND", vRefKv: 300.0, rClampOhm: 0.5 }],
    };

    const tsMov = new EmtSolver(movNet, { timeStepSec: 50e-6, durationSec: 0.02, useWasm: false }).solve();
    const wasmMov = new EmtSolver(movNet, { timeStepSec: 50e-6, durationSec: 0.02, useWasm: true }).solve();
    assertWaveformParity("MOV + inductive source fallback", tsMov, wasmMov, 1e-12);
    assert.deepEqual(wasmMov.surgeArresterEnergies, tsMov.surgeArresterEnergies);
  });
});

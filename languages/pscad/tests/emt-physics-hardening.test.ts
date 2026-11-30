// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractEmtNetlist } from "../src/netlist/emt-netlist.js";
import { evalParamExpr, evalParamExprInUnit } from "../src/netlist/param-eval.js";
import { parsePscx } from "../src/parser/pscx-parser.js";
import type { CompanionBranch, SourceInfo } from "../src/solver/emt-solver-types.js";
import { EmtSolver, type EmtNetlistInput } from "../src/solver/emt-solver.js";
import { solveEmtWithWasm, type EmtWasmKernelContext } from "../src/solver/emt-wasm-kernel.js";
import { createNConductorUlm } from "../src/solver/universal-line-model.js";

function wrapPscx(body: string, freqHz = 60): string {
  return `<project name="PhysicsHardening" version="4.6">
  <settings>
    <time_step>50.0</time_step>
    <finish_time>0.1</finish_time>
    <frequency>${freqHz}</frequency>
  </settings>
  <schematic>
    ${body}
  </schematic>
</project>`;
}

describe("Track 2: PSCAD parameter unit-scaling fixes", () => {
  it("skips all whitespace (tabs, newlines) in evalParamExpr", () => {
    const scope = new Map([
      ["Vb", 10],
      ["k", 3],
    ]);
    assert.equal(evalParamExpr("Vb\t*\nk\r+ 1", scope), 31);
    assert.equal(evalParamExpr("(\tVb\n+\r2 ) / k", scope), 4);
  });

  it("evaluates target-unit expressions without 1e3x-1e6x explosion and preserves unitless inputs", () => {
    const scope = new Map([["Vb", 115]]);
    assert.equal(evalParamExprInUnit("230.0 [kV]", scope, "kV"), 230.0);
    assert.equal(evalParamExprInUnit("230000 [V]", scope, "kV"), 230.0);
    assert.equal(evalParamExprInUnit("100.0 [MVA]", scope, "MVA"), 100.0);
    assert.equal(evalParamExprInUnit("50.0 [MW]", scope, "MW"), 50.0);
    assert.equal(evalParamExprInUnit("50000 [kW]", scope, "MW"), 50.0);
    assert.equal(evalParamExprInUnit("25.0 [MVAR]", scope, "MVAR"), 25.0);
    assert.equal(evalParamExprInUnit("1.5 [kA]", scope, "kA"), 1.5);
    assert.equal(evalParamExprInUnit("1500 [A]", scope, "kA"), 1.5);
    assert.equal(evalParamExprInUnit("Vb * 2 [kV]", scope, "kV"), 230.0);

    // Unitless expressions remain unchanged for backwards compatibility
    assert.equal(evalParamExprInUnit("230.0", scope, "kV"), 230.0);
    assert.equal(evalParamExprInUnit("Vb * 2", scope, "kV"), 230.0);
    assert.equal(evalParamExprInUnit(138, scope, "kV"), 138);
  });

  it("lowers xfmr-3p2w Tmva/V1/V2, fixed_load PO/QO/VBO, source V/MVA, src_ccin_1 Vm, and arrester Vref in target units", () => {
    const xml = wrapPscx(`
      <User classid="UserCmp" name="master:source_3" id="SRC1" x="100" y="100">
        <paramlist>
          <param name="V" value="230.0 [kV]" />
          <param name="MVA" value="500.0 [MVA]" />
          <param name="f" value="60 [Hz]" />
          <param name="R" value="0.5 [ohm]" />
          <param name="L" value="0.01 [H]" />
        </paramlist>
        <port name="N" pos="0,0" kind="electrical" dim="3" />
      </User>
      <User classid="UserCmp" name="master:xfmr-3p2w" id="TX1" x="200" y="100">
        <paramlist>
          <param name="Tmva" value="280.0 [MVA]" />
          <param name="V1" value="230.0 [kV]" />
          <param name="V2" value="18.0 [kV]" />
          <param name="Xl" value="0.105 [pu]" />
        </paramlist>
        <port name="P1" pos="-18,0" kind="electrical" dim="3" />
        <port name="P2" pos="18,0" kind="electrical" dim="3" />
      </User>
      <User classid="UserCmp" name="master:fixed_load" id="LD1" x="300" y="100">
        <paramlist>
          <param name="PO" value="50.0 [MW]" />
          <param name="QO" value="20.0 [MVAR]" />
          <param name="VBO" value="18.0 [kV]" />
          <param name="FR" value="60 [Hz]" />
          <param name="NP" value="1.0" />
        </paramlist>
        <port name="N" pos="0,0" kind="electrical" dim="3" />
      </User>
      <User classid="UserCmp" name="master:src_ccin_1" id="CS1" x="400" y="100">
        <paramlist>
          <param name="Vm" value="2.5 [kA]" />
          <param name="f" value="60 [Hz]" />
        </paramlist>
        <port name="N" pos="0,0" kind="electrical" dim="1" />
      </User>
      <User classid="UserCmp" name="master:arrester" id="MOV1" x="500" y="100">
        <paramlist>
          <param name="Vref" value="192.0 [kV]" />
        </paramlist>
        <port name="N1" pos="0,0" kind="electrical" dim="3" />
      </User>
    `);

    const net = extractEmtNetlist(parsePscx(xml));
    assert.ok(Math.abs(net.sources[0]!.vPeakKv - (230.0 * Math.SQRT2) / Math.sqrt(3.0)) < 1e-6);
    assert.equal(net.sources[0]!.mvaRating, 500.0);
    assert.equal(net.transformers[0]!.mvaRating, 280.0);
    assert.equal(net.transformers[0]!.primaryKv, 230.0);
    assert.equal(net.transformers[0]!.secondaryKv, 18.0);
    assert.equal(net.transformers[0]!.leakageReactancePu, 0.105);
    assert.equal(net.voltageDependentLoads![0]!.p0Mw, 50.0);
    assert.equal(net.voltageDependentLoads![0]!.q0Mvar, 20.0);
    assert.equal(net.voltageDependentLoads![0]!.v0KvLL, 18.0);
    assert.equal(net.currentSources![0]!.iPeakA, 2500.0);
    assert.equal(net.surgeArresters![0]!.vRefKv, 192.0);
  });
});

describe("Track 2: Dynamic trapezoidal RL companion & DC voltage sources", () => {
  it("stamps DC sources as (+vPeak, -vPeak, 0) instead of sin(0)=0 and resolves RL charging dynamics", () => {
    const rSrc = 1.0;
    const lSrc = 0.05;
    const rLoad = 9.0;
    const vDcKv = 100.0;
    const dt = 50e-6;
    const netlist: EmtNetlistInput = {
      name: "DcSourceRlTest",
      nominalFrequencyHz: 60.0,
      buses: ["B1"],
      sources: [
        {
          id: "DC1",
          bus: "B1",
          vPeakKv: vDcKv,
          frequencyHz: 0,
          rSourceOhm: rSrc,
          lSourceH: lSrc,
          dc: true,
        },
      ],
      branches: [
        {
          id: "Rload",
          fromBus: "B1",
          toBus: "GND",
          rOhm: rLoad,
          lHenry: 0,
        },
      ],
    };

    const res = new EmtSolver(netlist, { timeStepSec: dt, durationSec: 0.04 }).solve();
    const va = res.vA.get("B1")!;
    const vb = res.vB.get("B1")!;
    const vc = res.vC.get("B1")!;
    const vSteadyExpected = vDcKv * 1e3 * (rLoad / (rSrc + rLoad)); // 90,000 V
    const tau = lSrc / (rSrc + rLoad); // 0.005 s

    // At t = 2 ms (before steady state), matches analytical RL step response
    const k2ms = Math.round(0.002 / dt);
    const t2ms = res.time[k2ms]!;
    const v2msAnalytic = vSteadyExpected * (1 - Math.exp(-t2ms / tau));
    assert.ok(
      Math.abs(va[k2ms]! - v2msAnalytic) / vSteadyExpected < 0.01,
      `Expected RL charging va(${t2ms})=${va[k2ms]} within 1% of ${v2msAnalytic}`,
    );

    // At t = 39.95 ms (8 tau), settles to +90 kV on Phase A, -90 kV on Phase B, 0 on Phase C
    const last = va.length - 1;
    assert.ok(Math.abs(va[last]! - vSteadyExpected) < 50.0, `Expected +90 kV, got ${va[last]}`);
    assert.ok(Math.abs(vb[last]! + vSteadyExpected) < 50.0, `Expected -90 kV, got ${vb[last]}`);
    assert.ok(Math.abs(vc[last]!) < 1e-6, `Expected 0 V on Phase C, got ${vc[last]}`);
  });

  it("models AC source inductance with exact trapezoidal RL companion amplitude, phase lag, and fault DC offset", () => {
    const fHz = 60.0;
    const omega = 2 * Math.PI * fHz;
    const lSrc = 0.05; // X_L = 18.8496 Ohm
    const rLoad = 50.0;
    const vBaseKv = 230.0;
    const ePeak = (vBaseKv * 1e3 * Math.SQRT2) / Math.sqrt(3.0);
    const dt = 50e-6;

    // 1. Steady-state phasor divider: pure inductance (rSourceOhm = 0) + resistive load
    const netlistSs: EmtNetlistInput = {
      name: "AcInductiveSource",
      nominalFrequencyHz: fHz,
      buses: [{ id: "B1", baseKv: vBaseKv }],
      sources: [
        {
          id: "S1",
          bus: "B1",
          voltageKv: vBaseKv,
          frequencyHz: fHz,
          rSourceOhm: 0.0,
          lSourceH: lSrc,
        },
      ],
      branches: [{ id: "Load", fromBus: "B1", toBus: "GND", rOhm: rLoad, lHenry: 0 }],
    };

    const resSs = new EmtSolver(netlistSs, {
      timeStepSec: dt,
      durationSec: 0.05,
      initializeFromLoadFlow: true,
    }).solve();

    const va = resSs.vA.get("B1")!;
    const xL = omega * lSrc;
    const expectedMag = ePeak * (rLoad / Math.hypot(rLoad, xL));
    const expectedLagRad = Math.atan2(xL, rLoad);

    // Measure peak voltage over the last cycle
    const startIdx = va.length - Math.round(1 / (fHz * dt));
    let maxV = 0;
    for (let k = startIdx; k < va.length; k++) {
      maxV = Math.max(maxV, Math.abs(va[k]!));
    }
    assert.ok(
      Math.abs(maxV - expectedMag) / expectedMag < 0.005,
      `Expected steady-state amplitude ${expectedMag.toFixed(1)} V, got ${maxV.toFixed(1)} V`,
    );

    // Check phase lag at t = 0 (since e_a(0) = 0, v_a(0) should be negative: -expectedMag * sin(expectedLagRad))
    const expectedV0 = -expectedMag * Math.sin(expectedLagRad);
    assert.ok(
      Math.abs(va[0]! - expectedV0) / expectedMag < 0.01,
      `Expected inductive phase lag v_a(0)=${expectedV0.toFixed(1)} V, got ${va[0]!.toFixed(1)} V`,
    );

    // 2. Asymmetrical fault DC offset test: fault at voltage zero crossing (t = 1/60 s)
    const netlistFlt: EmtNetlistInput = {
      name: "AcFaultDcOffset",
      nominalFrequencyHz: fHz,
      buses: [{ id: "B1", baseKv: vBaseKv }],
      sources: [
        {
          id: "S1",
          bus: "B1",
          voltageKv: vBaseKv,
          frequencyHz: fHz,
          rSourceOhm: 0.5,
          lSourceH: 0.05,
        },
      ],
      branches: [{ id: "Load", fromBus: "B1", toBus: "GND", rOhm: 1000.0 }],
      faults: [{ id: "F1", bus: "B1", faultType: "3PH", startSec: 1 / fHz, endSec: 0.1, rFaultOhm: 0.1 }],
    };

    const resFlt = new EmtSolver(netlistFlt, {
      timeStepSec: dt,
      durationSec: 0.06,
      initializeFromLoadFlow: true,
    }).solve();

    // Measure current into Load + Fault via bus voltage / R_fault during first half-cycle after fault vs AC steady fault
    const vaFlt = resFlt.vA.get("B1")!;
    const kFault = Math.round(1 / fHz / dt);
    const iSteadyFaultPeak = ePeak / Math.hypot(0.6, omega * 0.05);
    let maxAsymCurrent = 0;
    for (let k = kFault; k < kFault + Math.round(0.015 / dt); k++) {
      // During bolted fault (0.1 Ohm), source current ~ vA / 0.1
      const iFlt = Math.abs(vaFlt[k]! / 0.1);
      if (iFlt > maxAsymCurrent) maxAsymCurrent = iFlt;
    }
    assert.ok(
      maxAsymCurrent > 1.4 * iSteadyFaultPeak,
      `Expected asymmetrical DC offset fault peak > 1.4x steady (${iSteadyFaultPeak.toFixed(0)} A), got ${maxAsymCurrent.toFixed(0)} A`,
    );
  });
});

describe("Track 2: Steady-state N-conductor ULM & WASM fallback guards", () => {
  it("converges N-conductor ULM steady-state without duplicate history injection", () => {
    const dt = 50e-6;
    const gEqBase = new Float64Array([0.003, 0, 0, 0, 0.003, 0, 0, 0, 0.003]);
    const d0 = new Float64Array([0.98, 0, 0, 0, 0.98, 0, 0, 0, 0.98]);
    const nUlmData = createNConductorUlm({
      id: "LineN",
      nCond: 3,
      dtSec: dt,
      gEq: gEqBase,
      modes: [{ tauSec: 200e-6, d0 }],
    });
    const netlist: EmtNetlistInput = {
      name: "NUlmSteadyState",
      nominalFrequencyHz: 60.0,
      buses: [
        { id: "Send", baseKv: 230.0 },
        { id: "Recv", baseKv: 230.0 },
      ],
      sources: [{ id: "Src", bus: "Send", voltageKv: 230.0, frequencyHz: 60.0, rSourceOhm: 1.0 }],
      branches: [{ id: "Load", fromBus: "Recv", toBus: "GND", rOhm: 1000.0 }],
      transmissionLines: [
        {
          id: "LineN",
          fromBus: "Send",
          toBus: "Recv",
          lengthKm: 60.0,
          modelType: "ulm",
          nUlmData,
        },
      ],
    };

    const res = new EmtSolver(netlist, {
      timeStepSec: dt,
      durationSec: 0.04,
      initializeFromLoadFlow: true,
    }).solve();

    const vRecv = res.vA.get("Recv")!;
    assert.ok(vRecv.every((v) => Number.isFinite(v)));
    const vExpected = (230e3 * Math.SQRT2) / Math.sqrt(3);
    const peakRecv = Math.max(...Array.from(vRecv).map(Math.abs));
    assert.ok(
      peakRecv > 0.75 * vExpected && peakRecv < 1.25 * vExpected,
      `Expected energized Recv bus ~${(vExpected / 1e3).toFixed(1)} kV, got ${(peakRecv / 1e3).toFixed(1)} kV`,
    );
  });

  it("falls back from WASM to TS for induction machines, saturable xfmrs, off-nominal taps/shunts, 3-pole switching, and DC sources", () => {
    const baseCtx = (): EmtWasmKernelContext => ({
      netlist: {
        buses: new Map([["B1", { id: "B1", name: "B1", baseKv: 230, phaseCount: 3, connectedBranchIds: [] }]]),
        branches: [],
        transformers: [],
        transmissionLines: [],
        fmuInstances: [],
        sources: [],
        nominalFrequencyHz: 60.0,
      },
      options: { timeStepSec: 50e-6, durationSec: 0.01, useWasm: true },
      timeStepSec: 50e-6,
      nSteps: 200,
      nBuses: 1,
      snapshotApplied: false,
      time: new Float64Array(200),
      busList: [{ id: "B1", baseKv: 230, vPeak: 230e3 }],
      busIdxMap: new Map([["B1", 0]]),
      busSources: new Map<number, SourceInfo[]>(),
      companionBranches: [],
      bergeronLines: [],
      ulmLines: [],
      nUlmLines: [],
      oltcStates: [],
      bridgeRuntimeStates: [],
      switchStates: [],
      fmuStates: [],
      surgeArresters: [],
      indMachineStates: [],
      satXfmrStates: [],
      customBlockStates: [],
      csmfEvaluator: null,
      busVoltages: new Map(),
      busPhaseVoltages: new Map(),
      branchCurrents: new Map(),
      branchPhaseCurrents: new Map(),
      vA: new Map(),
      vB: new Map(),
      vC: new Map(),
      iA: new Map(),
      iB: new Map(),
      iC: new Map(),
      controlSignals: new Map(),
      vaStep: new Float64Array(1),
      vbStep: new Float64Array(1),
      vcStep: new Float64Array(1),
    });

    // 1. indMachineStates > 0
    const ctxInd = baseCtx();
    (ctxInd.indMachineStates as unknown[]).push({ id: "IM1" });
    assert.equal(solveEmtWithWasm(ctxInd), null);

    // 2. satXfmrStates > 0
    const ctxSat = baseCtx();
    (ctxSat.satXfmrStates as unknown[]).push({ id: "TX_SAT" });
    assert.equal(solveEmtWithWasm(ctxSat), null);

    // 3. tapRatio !== 1.0
    const ctxTap = baseCtx();
    (ctxTap.companionBranches as CompanionBranch[]).push({
      id: "BR_TAP",
      fromIdx: 0,
      toIdx: -1,
      rOhm: 1,
      lHenry: 0,
      cFarad: 0,
      gEq: 1,
      gMut: 0,
      alphaHist: 0,
      alphaMutHist: 0,
      vCoeffHist: 1,
      shuntG: 0,
      tapRatio: 1.05,
      alphaBe: 0,
      iHistA: 0,
      iHistB: 0,
      iHistC: 0,
      ia: new Float64Array(200),
      ib: new Float64Array(200),
      ic: new Float64Array(200),
    });
    assert.equal(solveEmtWithWasm(ctxTap), null);

    // 4. shuntG > 0
    const ctxShunt = baseCtx();
    (ctxShunt.companionBranches as CompanionBranch[]).push({
      id: "BR_SHUNT",
      fromIdx: 0,
      toIdx: -1,
      rOhm: 1,
      lHenry: 0,
      cFarad: 0,
      gEq: 1,
      gMut: 0,
      alphaHist: 0,
      alphaMutHist: 0,
      vCoeffHist: 1,
      shuntG: 0.01,
      alphaBe: 0,
      iHistA: 0,
      iHistB: 0,
      iHistC: 0,
      ia: new Float64Array(200),
      ib: new Float64Array(200),
      ic: new Float64Array(200),
    });
    assert.equal(solveEmtWithWasm(ctxShunt), null);

    // 5. 3-pole switch poleCloseTimesSec
    const ctxPole = baseCtx();
    ctxPole.netlist.branches.push({
      id: "SW1",
      kind: "switch",
      fromBus: "B1",
      toBus: "GND",
      resistanceOhm: 0.001,
      inductanceH: 0,
      capacitanceF: 0,
      status: "open",
      poleCloseTimesSec: { a: 0.002, b: 0.004, c: 0.006 },
    });
    assert.equal(solveEmtWithWasm(ctxPole), null);

    // 6. Source with isDc = true
    const ctxDc = baseCtx();
    (ctxDc.busSources as Map<number, SourceInfo[]>).set(0, [
      { vPeak: 100e3, freqRad: 0, phaseRad: 0, gSrc: 1, isDc: true },
    ]);
    assert.equal(solveEmtWithWasm(ctxDc), null);

    // 7. 100-bus linear circuit without explicit useWasm=true runs in WASM (limit raised from 50 to 256)
    const nBuses = 100;
    const busList = Array.from({ length: nBuses }, (_, idx) => ({ id: `B${idx}`, baseKv: 230, vPeak: 230e3 }));
    const busIdxMap = new Map(busList.map((b, idx) => [b.id, idx]));
    const busPhaseVoltages = new Map(
      busList.map((b) => [b.id, { a: new Float64Array(10), b: new Float64Array(10), c: new Float64Array(10) }]),
    );
    const ctx100: EmtWasmKernelContext = {
      ...baseCtx(),
      options: { timeStepSec: 50e-6, durationSec: 0.0005 },
      nSteps: 10,
      nBuses,
      time: new Float64Array(10),
      busList,
      busIdxMap,
      busSources: new Map([[0, [{ vPeak: 187.8e3, freqRad: 2 * Math.PI * 60, phaseRad: 0, gSrc: 1.0 }]]]),
      companionBranches: Array.from({ length: nBuses }, (_, idx) => ({
        id: `R${idx}`,
        fromIdx: idx,
        toIdx: idx + 1 < nBuses ? idx + 1 : -1,
        rOhm: 10,
        lHenry: 0,
        cFarad: 0,
        gEq: 0.1,
        gMut: 0,
        alphaHist: 0,
        alphaMutHist: 0,
        vCoeffHist: 1,
        shuntG: 0,
        alphaBe: 0,
        iHistA: 0,
        iHistB: 0,
        iHistC: 0,
        ia: new Float64Array(10),
        ib: new Float64Array(10),
        ic: new Float64Array(10),
      })),
      busPhaseVoltages,
      branchPhaseCurrents: new Map(
        Array.from({ length: nBuses }, (_, idx) => [
          `R${idx}`,
          { a: new Float64Array(10), b: new Float64Array(10), c: new Float64Array(10) },
        ]),
      ),
      vaStep: new Float64Array(nBuses),
      vbStep: new Float64Array(nBuses),
      vcStep: new Float64Array(nBuses),
    };
    const res100 = solveEmtWithWasm(ctx100);
    assert.ok(res100, "Expected 100-bus linear RLC circuit to execute on WASM kernel without explicit useWasm=true");
    assert.ok(Math.abs(res100.busPhaseVoltages.get("B0")!.a[4]!) > 1e3);
  });
});

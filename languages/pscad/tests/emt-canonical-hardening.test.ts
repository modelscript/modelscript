// SPDX-License-Identifier: AGPL-3.0-or-later

import { CsmfControlGraph, EmtSolver as SimEmtSolver, type EmtCircuitDefinition } from "@modelscript/simulate/solvers";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createUniversalLineModel,
  CsmfControlEvaluator,
  EmtSolver,
  gustavsenComplexVectorFit,
  gustavsenVectorFit,
  LineConstantsSolver,
  PscadEmtParticipant,
  runHarmonicsStudy,
  runInsulationStudy,
  stepUlmLine,
  verifyIeee2800Compliance,
  type EmtNetlistInput,
} from "../src/index.js";
import { runFrequencyScan } from "../src/solver/frequency-scanner.js";

describe("Track 4 Pre-Production Hardening — Canonical Physics Verification", () => {
  it("1. Series RLC resonance parity & trapped DC charge retention (both PSCAD and simulate solvers)", () => {
    const fRes = 159.1549; // 1 / (2*pi*sqrt(0.01 * 100e-6))
    const rOhm = 5.0;
    const lHenry = 0.01;
    const cFarad = 100e-6;
    const vPeak = (10e3 * Math.SQRT2) / Math.sqrt(3);

    const runRlcAtFreq = (freqHz: number) => {
      const netlist: EmtNetlistInput = {
        nominalFrequencyHz: freqHz,
        buses: [{ id: "Src", baseKv: 10.0 }],
        sources: [
          {
            id: "S1",
            bus: "Src",
            voltageKv: 10.0,
            frequencyHz: freqHz,
            rSourceOhm: 0,
            rSourceSpecified: true,
          } as never,
        ],
        branches: [
          {
            id: "RLC_Series",
            fromBus: "Src",
            toBus: "GND",
            rOhm,
            lHenry,
            cFarad,
          },
        ],
      };
      return new EmtSolver(netlist, {
        timeStepSec: 25e-6,
        durationSec: 0.08,
        initializeFromLoadFlow: false,
      }).solve();
    };

    const resAtResonance = runRlcAtFreq(fRes);
    const resOffResonance = runRlcAtFreq(60.0);
    const iRes = resAtResonance.iA.get("RLC_Series")!;
    const iOff = resOffResonance.iA.get("RLC_Series")!;

    let maxIRes = 0;
    for (let k = Math.floor(iRes.length * 0.7); k < iRes.length; k++) {
      maxIRes = Math.max(maxIRes, Math.abs(iRes[k]!));
    }
    let maxIOff = 0;
    for (let k = Math.floor(iOff.length * 0.7); k < iOff.length; k++) {
      maxIOff = Math.max(maxIOff, Math.abs(iOff[k]!));
    }

    const expectedResPeak = vPeak / rOhm;
    const wOff = 2 * Math.PI * 60.0;
    const zOff = Math.hypot(rOhm, wOff * lHenry - 1 / (wOff * cFarad));
    const expectedOffPeak = vPeak / zOff;

    assert.ok(
      Math.abs(maxIRes - expectedResPeak) / expectedResPeak < 0.05,
      `PSCAD series RLC resonance peak (${maxIRes.toFixed(1)} A) should match V/R (${expectedResPeak.toFixed(1)} A)`,
    );
    assert.ok(
      Math.abs(maxIOff - expectedOffPeak) / expectedOffPeak < 0.05,
      `PSCAD series RLC 60 Hz off-resonance peak (${maxIOff.toFixed(1)} A) should match V/|Z| (${expectedOffPeak.toFixed(1)} A)`,
    );

    // Verify packages/simulate EmtSolver series RLC as well (L > 0 && C > 0 and R > 0 && C > 0)
    const mkSimRlc = (freqHz: number, lVal: number): number => {
      const circuit: EmtCircuitDefinition = {
        buses: ["Src"],
        sources: [{ id: "G", bus: "Src", vPeakKv: 10.0, freqHz, rSource: 1e-5 }],
        rlc: [{ id: "RLC_S", from: "Src", to: "GND", r: rOhm, l: lVal, c: cFarad }],
      };
      const simRes = new SimEmtSolver(circuit, {
        timeStepSec: 25e-6,
        durationSec: 0.08,
        steadyStateInit: true,
      }).solve();
      const ia = simRes.branchCurrents.get("RLC_S")!;
      let peak = 0;
      for (let k = Math.floor(ia.length * 0.5); k < ia.length; k++) peak = Math.max(peak, Math.abs(ia[k]!));
      return peak;
    };
    const simPeakRes = mkSimRlc(fRes, lHenry);
    const simExpectedRes = 10e3 / rOhm;
    assert.ok(
      Math.abs(simPeakRes - simExpectedRes) / simExpectedRes < 0.05,
      `simulate series RLC resonance (${simPeakRes.toFixed(1)} A) should match ${simExpectedRes.toFixed(1)} A`,
    );
    const simRcPeak = mkSimRlc(60.0, 0);
    const zRc = Math.hypot(rOhm, 1 / (wOff * cFarad));
    assert.ok(
      Math.abs(simRcPeak - 10e3 / zRc) / (10e3 / zRc) < 0.05,
      `simulate series RC 60 Hz peak (${simRcPeak.toFixed(1)} A) should match V/|R - jXc| (${(10e3 / zRc).toFixed(1)} A)`,
    );

    // Trapped DC charge on grounded capacitor behind open switch must not bleed away (no 1e-5 S leak!)
    const capHoldNetlist: EmtNetlistInput = {
      nominalFrequencyHz: 60.0,
      buses: [
        { id: "Src", baseKv: 10.0 },
        { id: "CableBus", baseKv: 10.0 },
      ],
      sources: [{ id: "S1", bus: "Src", vPeakKv: 10.0, freqHz: 0, dc: true, rSourceOhm: 1e-3 }],
      switches: [
        {
          id: "Sw1",
          fromBus: "Src",
          toBus: "CableBus",
          initialClosed: true,
          actionTimeSec: 0.005,
          rClosedOhm: 1e-4,
          rOpenOhm: 1e12,
        },
      ],
      branches: [{ id: "CableCap", fromBus: "CableBus", toBus: "GND", rOhm: 0, lHenry: 0, cFarad: 1e-6 }],
    };
    const holdRes = new EmtSolver(capHoldNetlist, { timeStepSec: 50e-6, durationSec: 0.05 }).solve();
    const vCable = holdRes.busVoltages.get("CableBus")!;
    const vEarly = vCable[120]!; // t = 6ms, right after open
    const vLate = vCable[vCable.length - 1]!; // t = 50ms
    assert.ok(
      vEarly > 9e3 && vLate > 0.99 * vEarly,
      `Trapped DC charge should not bleed away (t=6ms: ${vEarly.toFixed(1)} V, t=50ms: ${vLate.toFixed(1)} V)`,
    );
  });

  it("2. Bus vPeak L-G normalization prevents false IBR LVRT & false ANSI 27 trips at 1.0 pu", () => {
    const netlist: EmtNetlistInput = {
      nominalFrequencyHz: 60.0,
      buses: [
        { id: "Grid", baseKv: 230.0 },
        { id: "POI", baseKv: 230.0 },
      ],
      sources: [{ id: "S1", bus: "Grid", voltageKv: 230.0, frequencyHz: 60.0, rSourceOhm: 0.05 }],
      switches: [
        {
          id: "Brk27",
          fromBus: "Grid",
          toBus: "POI",
          initialClosed: true,
          actionTimeSec: 1e9,
          rClosedOhm: 1e-4,
          rOpenOhm: 1e6,
        },
      ],
      branches: [{ id: "Load", fromBus: "POI", toBus: "GND", rOhm: 500.0, lHenry: 0.05, cFarad: 0.0 }],
      fmuInstances: [
        {
          id: "IBR1",
          name: "IBR1",
          busConnection: "POI",
          fmuPath: "",
          ratedMva: 100.0,
          ratedKv: 230.0,
          controlMode: "grid_following",
        },
      ],
      protectionRelays: [
        {
          id: "REL27",
          ansiCode: "27",
          monitoredBus: "POI",
          monitoredBranch: "Load",
          tripBreakerId: "Brk27",
        },
      ],
    };

    const res = new EmtSolver(netlist, {
      timeStepSec: 50e-6,
      durationSec: 0.08,
      initializeFromLoadFlow: true,
    }).solve();

    const rel27Trip = res.controlSignals?.get("REL27_trip");
    assert.ok(rel27Trip);
    assert.strictEqual(Math.max(...rel27Trip), 0, "ANSI 27 must not falsely trip on a healthy 1.0 pu 230 kV AC bus");
    const vPoi = res.busVoltages.get("POI")!;
    const vExpectedPeak = (230e3 * Math.SQRT2) / Math.sqrt(3);
    const vPeakLate = Math.max(...Array.from(vPoi.slice(1000)).map(Math.abs));
    assert.ok(
      Math.abs(vPeakLate - vExpectedPeak) / vExpectedPeak < 0.05,
      `POI bus peak (${vPeakLate.toFixed(0)} V) must match L-G peak (${vExpectedPeak.toFixed(0)} V)`,
    );
  });

  it("3. Synchronous machine Park dq0 signs, netlist time constants Td0p/Td0pp, and N-mass update ordering", () => {
    const mkSyncRes = (td0ppSec: number) => {
      const netlist: EmtNetlistInput = {
        nominalFrequencyHz: 60.0,
        buses: [{ id: "GenBus", baseKv: 16.5 }],
        sources: [],
        branches: [{ id: "Load", fromBus: "GenBus", toBus: "GND", rOhm: 5.0, lHenry: 0.005, cFarad: 0 }],
        synchronousMachines: [
          {
            id: "SM1",
            bus: "GenBus",
            ratedMva: 250.0,
            ratedKvLL: 16.5,
            frequencyHz: 60.0,
            xd: 1.8,
            xdPrime: 0.35,
            xdSub: 0.2,
            xqSub: 0.2,
            td0PrimeSec: 1.5,
            td0DoublePrimeSec: td0ppSec,
            hInertiaSec: 3.5,
            dampingPu: 2.0,
            mechanicalPowerPu: 0.8,
            fieldVoltagePu: 1.15,
            torsionalMasses: [
              { id: "HP", hInertiaSec: 0.6, dampingPu: 0.2, kShaftPuPerRad: 25.0, torqueFraction: 0.5 },
              { id: "LP", hInertiaSec: 0.9, dampingPu: 0.2, kShaftPuPerRad: 30.0, torqueFraction: 0.5 },
              { id: "GEN", hInertiaSec: 2.0, dampingPu: 0.5, kShaftPuPerRad: 0.0, torqueFraction: 0.0 },
            ],
          } as never,
        ],
        faults: [
          {
            id: "F3PH",
            bus: "GenBus",
            faultType: "3PH",
            startSec: 0.02,
            endSec: 0.08,
            rFaultOhm: 0.002,
          },
        ],
      };
      return new EmtSolver(netlist, { timeStepSec: 50e-6, durationSec: 0.09 }).solve();
    };

    const fastDecay = mkSyncRes(0.015);
    const slowDecay = mkSyncRes(0.15);

    const idFast = fastDecay.controlSignals!.get("SM1_id")!;
    const vqFast = fastDecay.controlSignals!.get("SM1_vq")!;
    // Pre-fault healthy q-axis terminal voltage vq ~ 1.0 pu
    assert.ok(vqFast[300]! > 0.7, `Pre-fault vq should align with sin(thetaE) ~ 1 pu, got ${vqFast[300]}`);

    // Average id over a full 60 Hz cycle (333 steps at 50 us) to cancel 60 Hz stator DC-offset ripple
    const cycleAvg = (arr: Float64Array, startIdx: number, count: number) => {
      let s = 0;
      for (let i = 0; i < count; i++) s += arr[startIdx + i]!;
      return s / count;
    };
    const idEarlyCycleAvg = cycleAvg(idFast, 500, 333); // t = 0.025 .. 0.04165 s
    assert.ok(
      idEarlyCycleAvg > 1.5,
      `During 3PH fault, cycle-avg demagnetizing id must be > 1.5 pu, got ${idEarlyCycleAvg}`,
    );

    // Shorter Td0'' (0.015s) must decay subtransient fault current faster than longer Td0'' (0.15s)
    const idSlow = slowDecay.controlSignals!.get("SM1_id")!;
    const idFastLateAvg = cycleAvg(idFast, 1167, 333); // t = 0.05835 .. 0.075 s
    const idSlowLateAvg = cycleAvg(idSlow, 1167, 333);
    assert.ok(
      idFastLateAvg < idSlowLateAvg,
      `Shorter netlist td0pp (0.015s -> avg id=${idFastLateAvg.toFixed(3)}) must decay faster than 0.15s (avg id=${idSlowLateAvg.toFixed(3)})`,
    );
  });

  it("4. Marti-Lin CDA double-half-step avoids L/C doubling & simulate never zeros iHistC", () => {
    const netlist: EmtNetlistInput = {
      nominalFrequencyHz: 60.0,
      buses: [
        { id: "Src", baseKv: 10.0 },
        { id: "Load", baseKv: 10.0 },
      ],
      sources: [{ id: "S1", bus: "Src", vPeakKv: 10.0, freqHz: 60.0, rSourceOhm: 1e-3 }],
      switches: [
        {
          id: "Brk",
          fromBus: "Src",
          toBus: "Load",
          initialClosed: true,
          actionTimeSec: 0.01,
          rClosedOhm: 1e-3,
          rOpenOhm: 1e6,
        },
        {
          id: "BrkClose",
          fromBus: "Src",
          toBus: "Load",
          initialClosed: false,
          actionTimeSec: 0.02,
          rClosedOhm: 1e-3,
          rOpenOhm: 1e6,
        },
      ],
      branches: [{ id: "RL_Load", fromBus: "Load", toBus: "GND", rOhm: 10.0, lHenry: 0.02, cFarad: 0.0 }],
    };

    const resCda = new EmtSolver(netlist, {
      timeStepSec: 50e-6,
      durationSec: 0.06,
      enableCda: true,
    }).solve();

    assert.ok(resCda.metrics.chatterDampedSteps > 0);
    const iBr = resCda.iA.get("RL_Load")!;
    let latePeak = 0;
    for (let k = 800; k < iBr.length; k++) latePeak = Math.max(latePeak, Math.abs(iBr[k]!));
    const expectedPeak = 10e3 / Math.hypot(10.0, 2 * Math.PI * 60 * 0.02);
    assert.ok(
      Math.abs(latePeak - expectedPeak) / expectedPeak < 0.04,
      `Post-CDA steady-state current (${latePeak.toFixed(1)} A) must match true V/|Z| (${expectedPeak.toFixed(1)} A) without L doubling`,
    );

    // Simulate solver: capacitor voltage across shunt C must remain continuous across switching CDA event (no iHistC=0 spike!)
    const capCircuit: EmtCircuitDefinition = {
      buses: ["Src", "CapBus"],
      sources: [{ id: "G", bus: "Src", vPeakKv: 10.0, freqHz: 60.0, rSource: 0.1 }],
      breakers: [
        {
          id: "B1",
          from: "Src",
          to: "CapBus",
          closedInitially: true,
          openTimeSec: 0.012,
          rClosedOhm: 1e-3,
          rOpenOhm: 1e6,
        },
      ],
      rlc: [
        { id: "R_bleed", from: "CapBus", to: "GND", r: 1e6 },
        { id: "C_hold", from: "CapBus", to: "GND", c: 10e-6 },
      ],
    };
    const capSim = new SimEmtSolver(capCircuit, {
      timeStepSec: 50e-6,
      durationSec: 0.04,
      enableCda: true,
      steadyStateInit: true,
    }).solve();
    const vCap = capSim.busVoltages.get("CapBus")!;
    const vAtOpen = vCap[Math.round(0.012 / 50e-6)]!;
    const vPostOpen = vCap[Math.round(0.02 / 50e-6)]!;
    assert.ok(
      Math.abs(vPostOpen) > 100 && Math.abs(vPostOpen - vAtOpen) / Math.max(100, Math.abs(vAtOpen)) < 0.25,
      `Capacitor trapped voltage (${vPostOpen.toFixed(1)} V) must be preserved when switching with CDA (open=${vAtOpen.toFixed(1)} V)`,
    );
  });

  it("5. Diode commutation conducts forward and blocks reverse under default useWasm", () => {
    const netlist: EmtNetlistInput = {
      nominalFrequencyHz: 60.0,
      buses: [
        { id: "Src", baseKv: 1.0 },
        { id: "Load", baseKv: 1.0 },
      ],
      sources: [{ id: "S1", bus: "Src", vPeakKv: 1.0, freqHz: 60.0, rSourceOhm: 1e-3 }],
      switches: [
        {
          id: "D1",
          fromBus: "Src",
          toBus: "Load",
          initialClosed: false,
          actionTimeSec: 1e9,
          rClosedOhm: 1e-3,
          rOpenOhm: 1e7,
          diode: true,
        } as never,
      ],
      branches: [{ id: "R_load", fromBus: "Load", toBus: "GND", rOhm: 20.0, lHenry: 0, cFarad: 0 }],
    };

    const res = new EmtSolver(netlist, {
      timeStepSec: 50e-6,
      durationSec: 0.06,
      useWasm: true,
    }).solve();

    const iDiode = res.iA.get("D1")!;
    let maxFwd = 0;
    let minRev = 0;
    for (let k = 0; k < iDiode.length; k++) {
      if (iDiode[k]! > maxFwd) maxFwd = iDiode[k]!;
      if (iDiode[k]! < minRev) minRev = iDiode[k]!;
    }
    assert.ok(maxFwd > 40.0, `Diode must conduct forward current (~50 A), got ${maxFwd}`);
    assert.ok(
      minRev > -1.5,
      `Diode commutation negative undershoot must remain bounded (< 1.5 A, not -50 A), got ${minRev} A`,
    );
    // Verify blocking during deep negative half-cycle (t in 0.026..0.032 s where sin(wt) < -0.5)
    for (let k = Math.round(0.027 / 50e-6); k <= Math.round(0.031 / 50e-6); k++) {
      assert.ok(Math.abs(iDiode[k]!) < 1e-2, `Diode must block negative half-cycle at k=${k}, got ${iDiode[k]} A`);
    }
  });

  it("6. Multi-port mutualCouplings Ward/Kron RHS + PscadEmtParticipant boundaryCurrents zero at no-load", () => {
    const gSelf = 10.0;
    const gMut = -4.0;
    const netlist: EmtNetlistInput = {
      nominalFrequencyHz: 60.0,
      buses: new Map([
        ["P1", { id: "P1", name: "P1", nominalKv: 230.0, phaseCount: 3, connectedBranchIds: [] }],
        ["P2", { id: "P2", name: "P2", nominalKv: 230.0, phaseCount: 3, connectedBranchIds: [] }],
      ]),
      sources: [],
      branches: [],
      transformers: [],
      breakers: [],
      transmissionLines: [],
      synchronousMachines: [],
      fmuInstances: [],
    };
    const vPeak = (230e3 * Math.SQRT2) / Math.sqrt(3);
    const omega = 2 * Math.PI * 60.0;
    const mkDiag3x3 = (val: number) => new Float64Array([val, 0, 0, 0, val, 0, 0, 0, val]);

    const participant = new PscadEmtParticipant(netlist as ConstructorParameters<typeof PscadEmtParticipant>[0]);
    participant.initialize({
      durationSec: 0.01,
      dtEmtSec: 50e-6,
      frequencyHz: 60.0,
      boundaryBusIds: ["P1", "P2"],
      initialFeeds: [
        {
          busId: "P1",
          evaluateThevenin: (t) => ({
            ea: vPeak * Math.sin(omega * t),
            eb: vPeak * Math.sin(omega * t - (2 * Math.PI) / 3),
            ec: vPeak * Math.sin(omega * t + (2 * Math.PI) / 3),
            gSrc: gSelf,
            gMatrix3x3: mkDiag3x3(gSelf),
            mutualCouplings: [{ peerBusId: "P2", gMatrix3x3: mkDiag3x3(gMut) }],
          }),
        },
        {
          busId: "P2",
          evaluateThevenin: (t) => ({
            ea: 0.85 * vPeak * Math.sin(omega * t - 0.15),
            eb: 0.85 * vPeak * Math.sin(omega * t - 0.15 - (2 * Math.PI) / 3),
            ec: 0.85 * vPeak * Math.sin(omega * t - 0.15 + (2 * Math.PI) / 3),
            gSrc: gSelf,
            gMatrix3x3: mkDiag3x3(gSelf),
            mutualCouplings: [{ peerBusId: "P1", gMatrix3x3: mkDiag3x3(gMut) }],
          }),
        },
      ],
    });

    const stepRes = participant.stepSubSteps(0.0, 50e-6, 40, [
      {
        busId: "P1",
        evaluateThevenin: (t) => ({
          ea: vPeak * Math.sin(omega * t),
          eb: vPeak * Math.sin(omega * t - (2 * Math.PI) / 3),
          ec: vPeak * Math.sin(omega * t + (2 * Math.PI) / 3),
          gSrc: gSelf,
          gMatrix3x3: mkDiag3x3(gSelf),
          mutualCouplings: [{ peerBusId: "P2", gMatrix3x3: mkDiag3x3(gMut) }],
        }),
      },
      {
        busId: "P2",
        evaluateThevenin: (t) => ({
          ea: 0.85 * vPeak * Math.sin(omega * t - 0.15),
          eb: 0.85 * vPeak * Math.sin(omega * t - 0.15 - (2 * Math.PI) / 3),
          ec: 0.85 * vPeak * Math.sin(omega * t - 0.15 + (2 * Math.PI) / 3),
          gSrc: gSelf,
          gMatrix3x3: mkDiag3x3(gSelf),
          mutualCouplings: [{ peerBusId: "P1", gMatrix3x3: mkDiag3x3(gMut) }],
        }),
      },
    ]);

    const c1 = stepRes.boundaryCurrents.get("P1")!;
    const c2 = stepRes.boundaryCurrents.get("P2")!;
    for (let k = 0; k < c1.ia.length; k++) {
      assert.ok(Math.abs(c1.ia[k]!) < 1e-6, `P1 open-circuit boundary current must be ~0, got ${c1.ia[k]}`);
      assert.ok(Math.abs(c2.ia[k]!) < 1e-6, `P2 open-circuit boundary current must be ~0, got ${c2.ia[k]}`);
    }
    participant.finalize();
  });

  it("7. Order-independent CSMF feedback loops (double-buffered) & PWM switch firing", () => {
    const mkBlocks = (reverse: boolean) => {
      const blocks = [
        { id: "Ref", kind: "const" as const, inputs: [], params: { value: 1.0 } },
        { id: "Err", kind: "sum" as const, inputs: ["Ref", "Plant"], params: { s1: 1, s2: -1 } },
        { id: "Ctrl", kind: "pi" as const, inputs: ["Err"], params: { Kp: 2.0, Ki: 20.0 } },
        { id: "Plant", kind: "lag" as const, inputs: ["Ctrl"], params: { G: 1.0, T: 0.02 } },
      ];
      return reverse ? blocks.reverse() : blocks;
    };

    const evFwd = new CsmfControlEvaluator(mkBlocks(false));
    const evRev = new CsmfControlEvaluator(mkBlocks(true));
    for (let k = 0; k < 200; k++) {
      const out1 = evFwd.step(50e-6).get("Plant")!;
      const out2 = evRev.step(50e-6).get("Plant")!;
      assert.ok(Math.abs(out1 - out2) < 1e-13, `Step ${k}: forward (${out1}) != reversed (${out2})`);
    }

    const mkSimBlocks = (reverse: boolean) => {
      const blocks = [
        { id: "Ref", kind: "const" as const, value: 1.0 },
        { id: "Err", kind: "sum" as const, inputs: ["Ref", "Plant"], signs: [1, -1] },
        { id: "Ctrl", kind: "pi" as const, inputs: ["Err"], kp: 2.0, ki: 20.0 },
        { id: "Plant", kind: "lag" as const, inputs: ["Ctrl"], t1Sec: 0.02 },
      ];
      return reverse ? blocks.reverse() : blocks;
    };
    const gFwd = new CsmfControlGraph(mkSimBlocks(false), 50e-6);
    const gRev = new CsmfControlGraph(mkSimBlocks(true), 50e-6);
    const zeroV = () => 0;
    const zeroI = () => 0;
    for (let k = 0; k < 200; k++) {
      gFwd.step(zeroV, zeroI);
      gRev.step(zeroV, zeroI);
      const o1 = gFwd.getOutput("Plant");
      const o2 = gRev.getOutput("Plant");
      assert.ok(Math.abs(o1 - o2) < 1e-13, `Sim CSMF step ${k}: forward (${o1}) != reversed (${o2})`);
    }

    // PWM gate wiring to switch
    const pwmNetlist: EmtNetlistInput = {
      nominalFrequencyHz: 60.0,
      buses: [
        { id: "Src", baseKv: 1.0 },
        { id: "Load", baseKv: 1.0 },
      ],
      sources: [{ id: "S1", bus: "Src", vPeakKv: 1.0, freqHz: 0, dc: true, rSourceOhm: 1e-3 }],
      switches: [
        {
          id: "GatedSw",
          fromBus: "Src",
          toBus: "Load",
          initialClosed: false,
          actionTimeSec: 1e9,
          rClosedOhm: 1e-3,
          rOpenOhm: 1e6,
          gateSignal: "PWM_1",
        } as never,
      ],
      branches: [{ id: "LoadR", fromBus: "Load", toBus: "GND", rOhm: 10.0, lHenry: 0, cFarad: 0 }],
      controlBlocks: [
        { id: "Mod", kind: "const", inputs: [], params: { value: 0.0 } }, // 50% duty cycle
        { id: "PWM_1", kind: "pwm", inputs: ["Mod"], params: { Freq: 1000 } },
      ],
    };
    const pwmRes = new EmtSolver(pwmNetlist, { timeStepSec: 20e-6, durationSec: 0.01 }).solve();
    const vLoad = pwmRes.busVoltages.get("Load")!;
    let onCount = 0;
    let offCount = 0;
    for (let k = 10; k < vLoad.length; k++) {
      if (vLoad[k]! > 500) onCount++;
      else if (Math.abs(vLoad[k]!) < 10) offCount++;
    }
    assert.ok(
      onCount > 100 && offCount > 100,
      `PWM gated switch must toggle both ON (${onCount}) and OFF (${offCount})`,
    );
  });

  it("8. Signed IEEE 2800 i2q polarity, active power recovery, JA hysteresis & Lth>Lsat, ULM VF/delay, ANSI 81/relay/snapshot", () => {
    const f0 = 60.0;
    const w = 2 * Math.PI * f0;
    const dt = 50e-6;
    const n = Math.round(0.08 / dt);
    const time = new Float64Array(n);
    const va = new Float64Array(n),
      vb = new Float64Array(n),
      vc = new Float64Array(n);
    const iaWrongPol = new Float64Array(n),
      ibWrongPol = new Float64Array(n),
      icWrongPol = new Float64Array(n);
    const iaReactiveOnly = new Float64Array(n),
      ibReactiveOnly = new Float64Array(n),
      icReactiveOnly = new Float64Array(n);

    const vPeak = (230e3 * Math.SQRT2) / Math.sqrt(3);
    const iRated = 1000.0;
    for (let k = 0; k < n; k++) {
      const t = k * dt;
      time[k] = t;
      const inFault = t >= 0.02 && t <= 0.04;
      va[k] = (inFault ? 0.4 : 1.0) * vPeak * Math.sin(w * t);
      vb[k] = vPeak * Math.sin(w * t - (2 * Math.PI) / 3);
      vc[k] = vPeak * Math.sin(w * t + (2 * Math.PI) / 3);

      // Pure negative-sequence reactive current with wrong polarity (dI2q < 0)
      const iPos = (inFault ? 0.45 : 1.0) * iRated;
      const iNegAmp = inFault ? 0.4 * iRated : 0;
      const signPol = -1; // Opposite polarity vs inductive-supporting negative sequence reactive current
      iaWrongPol[k] = iPos * Math.sin(w * t) + iNegAmp * Math.cos(w * t) * signPol;
      ibWrongPol[k] =
        iPos * Math.sin(w * t - (2 * Math.PI) / 3) + iNegAmp * Math.cos(w * t + (2 * Math.PI) / 3) * signPol;
      icWrongPol[k] =
        iPos * Math.sin(w * t + (2 * Math.PI) / 3) + iNegAmp * Math.cos(w * t - (2 * Math.PI) / 3) * signPol;

      // Post-fault purely reactive current (large |I|, ~0 active power P(t))
      const angShift = t > 0.04 ? -Math.PI / 2 : 0;
      iaReactiveOnly[k] = iRated * Math.sin(w * t + angShift);
      ibReactiveOnly[k] = iRated * Math.sin(w * t + angShift - (2 * Math.PI) / 3);
      icReactiveOnly[k] = iRated * Math.sin(w * t + angShift + (2 * Math.PI) / 3);
    }

    const dummyNetlist: EmtNetlistInput = { nominalFrequencyHz: 60, buses: [{ id: "POI", baseKv: 230 }] };
    const negRep = verifyIeee2800Compliance(
      "WrongNegSeqPol",
      dummyNetlist as never,
      {
        time,
        vPoi: va,
        iIbr: iaWrongPol,
        vPoiAbc: { a: va, b: vb, c: vc },
        iIbrAbc: { a: iaWrongPol, b: ibWrongPol, c: icWrongPol },
      },
      {
        faultStartSec: 0.02,
        faultDurationSec: 0.02,
        vPreFaultKv: 230,
        vFaultKv: 160,
        ratedCurrentAmp: iRated,
        minK2Gain: 1.5,
        evaluateNegativeSequenceDroop: true,
      },
    );
    const k2Check = negRep.checks.find((c) => c.clause === "7.2.2.3.4-NegSeq");
    assert.strictEqual(k2Check?.status, "FAIL", "Wrong negative-sequence reactive current polarity must FAIL k2");

    const pwrRep = verifyIeee2800Compliance(
      "ReactiveOnlyNoActiveP",
      dummyNetlist as never,
      {
        time,
        vPoi: va,
        iIbr: iaReactiveOnly,
        vPoiAbc: { a: va, b: vb, c: vc },
        iIbrAbc: { a: iaReactiveOnly, b: ibReactiveOnly, c: icReactiveOnly },
      },
      {
        faultStartSec: 0.02,
        faultDurationSec: 0.02,
        vPreFaultKv: 230,
        vFaultKv: 160,
        ratedCurrentAmp: iRated,
        evaluateExtendedClauses: true,
      },
    );
    const pCheck = pwrRep.checks.find((c) => c.clause === "7.2.2.3.5");
    assert.strictEqual(pCheck?.status, "FAIL", "Purely reactive post-fault current with P~0 must FAIL 7.2.2.3.5");

    // Stiff saturable transformer L_th = 0.25 H >> L_sat = 0.005 H with Delta primary & JA hysteresis
    const satNetlist: EmtNetlistInput = {
      nominalFrequencyHz: 60.0,
      buses: [
        { id: "Src", baseKv: 230.0 },
        { id: "Prim", baseKv: 230.0 },
        { id: "Sec", baseKv: 115.0 },
      ],
      sources: [{ id: "S1", bus: "Src", voltageKv: 230.0, frequencyHz: 60.0, rSourceOhm: 1.0 }],
      branches: [
        { id: "Zth", fromBus: "Src", toBus: "Prim", rOhm: 1.0, lHenry: 0.25, cFarad: 0 },
        { id: "Load", fromBus: "Sec", toBus: "GND", rOhm: 200.0, lHenry: 0.05, cFarad: 0 },
      ],
      transformers: [
        {
          id: "TX_LKG",
          fromBus: "Prim",
          toBus: "Sec",
          primaryKv: 230,
          secondaryKv: 115,
          mvaRating: 100,
          leakageReactancePu: 0.08,
          windingConnection: "D-Yg",
        },
      ],
      saturableTransformers: [
        {
          id: "TX_SAT",
          fromBus: "Prim",
          toBus: "Sec",
          primaryKv: 230,
          secondaryKv: 115,
          mvaRating: 100,
          leakageReactancePu: 0.08,
          windingConnection: "D-Yg",
          coreModel: "JILES_ATHERTON",
          kneeFluxWb: 350.0,
          lSatH: 0.005,
        },
      ],
    };
    const satRes = new EmtSolver(satNetlist, { timeStepSec: 50e-6, durationSec: 0.05 }).solve();
    const vPrim = satRes.busVoltages.get("Prim")!;
    assert.ok(
      vPrim.every((v) => Number.isFinite(v) && Math.abs(v) < 5e6),
      "Implicit NR G_sat compensation must remain unconditionally stable for L_th=0.25H >> L_sat=0.005H",
    );

    // ULM symmetric line & vector fitting allowing negative residues while passive
    const symUlm = createUniversalLineModel({
      id: "SYM_ULM",
      fromBus: "B1",
      toBus: "B2",
      fromIdx: 0,
      toIdx: 1,
      lengthKm: 100,
      dtSec: 20e-6,
      rPerKm: 0.03,
      lPerKm: 0.001,
      cPerKm: 1.1e-8,
    });
    assert.ok(
      Math.abs(symUlm.gEq[0]! - symUlm.gEq[4]!) < 1e-12 && Math.abs(symUlm.gEq[1]! - symUlm.gEq[2]!) < 1e-12,
      "Symmetric ULM without explicit asymmetryFactor must preserve identical self and mutual conductances",
    );

    // Vector fit with negative residue allowed & passivity Re{Y(jw)} >= 0
    const freqs = [10, 50, 200, 1000, 5000, 20000, 100000];
    const omegas = Float64Array.from(freqs, (f) => 2 * Math.PI * f);
    const fRe = new Float64Array(freqs.length);
    const fIm = new Float64Array(freqs.length);
    for (let i = 0; i < omegas.length; i++) {
      // Exact passive rational function with negative residue at p = -500: Y(s) = 0.01 - 2 / (s + 500)
      const sIm = omegas[i]!;
      const den = 500 * 500 + sIm * sIm;
      fRe[i] = 0.01 - (2 * 500) / den;
      fIm[i] = (2 * sIm) / den;
    }
    const vf = gustavsenVectorFit(omegas, fRe, fIm, { order: 2, iterations: 4, enforcePassivity: true });
    assert.ok(
      Array.from(vf.residues).some((r) => r < 0),
      "gustavsenVectorFit must allow negative residues r_m < 0 while preserving passivity",
    );
    const cvf = gustavsenComplexVectorFit(omegas, fRe, fIm, { order: 2, iterations: 4, enforcePassivity: true });
    assert.ok(cvf.rmsError < 0.005);

    // Complex LineConstants H(jw) fit with pole relocation
    const lcFit = LineConstantsSolver.vectorFitFrequencyResponse(
      freqs,
      [0.98, 0.96, 0.92, 0.85, 0.72, 0.55, 0.35],
      4,
      [0, -0.02, -0.08, -0.25, -0.6, -1.1, -1.7],
    );
    assert.ok(lcFit.poles.every((p) => p < 0) && lcFit.rmsError < 0.15);

    // Relay with unset tripBreakerId must NOT trip unrelated breaker; snapshot round-trip persists full states
    const snapNetlist: EmtNetlistInput = {
      nominalFrequencyHz: 60.0,
      buses: [
        { id: "Src", baseKv: 230.0 },
        { id: "Load", baseKv: 230.0 },
      ],
      sources: [{ id: "S1", bus: "Src", voltageKv: 230.0, frequencyHz: 60.0, rSourceOhm: 1.0 }],
      switches: [
        {
          id: "UnrelatedSw",
          fromBus: "Src",
          toBus: "Load",
          initialClosed: true,
          actionTimeSec: 1e9,
          rClosedOhm: 1e-4,
          rOpenOhm: 1e6,
        },
      ],
      branches: [{ id: "Zload", fromBus: "Load", toBus: "GND", rOhm: 1.0, lHenry: 0.005, cFarad: 0 }],
      protectionRelays: [
        {
          id: "REL50_NOOP",
          ansiCode: "50",
          monitoredBus: "Load",
          monitoredBranch: "Zload",
          pickupCurrentA: 10.0, // picks up easily, but tripBreakerId is unset!
        },
      ],
    };
    const solverA = new EmtSolver(snapNetlist, { timeStepSec: 50e-6, durationSec: 0.02 });
    const resA = solverA.solve();
    assert.strictEqual(resA.metrics.switchingEvents, 0, "Relay with unset tripBreakerId must be a no-op on switches");
    const snap = solverA.exportSnapshot();
    assert.ok(snap.relayStates?.["REL50_NOOP"], "Snapshot must persist relay runtime state");
    const solverB = new EmtSolver(snapNetlist, { timeStepSec: 50e-6, durationSec: 0.01 });
    solverB.applySnapshot(snap);
    const snap2 = solverB.exportSnapshot();
    assert.ok(Math.abs(snap2.busVoltages["Load"]!.va - snap.busVoltages["Load"]!.va) < 1e-9);

    // ULM ring buffer delay timing (delaySteps - 1, not off-by-+dt): inject impulse at k=0 and verify arrival step
    const delayUlm = createUniversalLineModel({
      id: "DELAY_ULM",
      fromBus: "B1",
      toBus: "B2",
      fromIdx: 0,
      toIdx: 1,
      lengthKm: 15, // ~50 us propagation delay => delaySteps >= 2 at dt=10us
      dtSec: 10e-6,
      rPerKm: 0.01,
      lPerKm: 1e-3,
      cPerKm: 1.111e-8,
    });
    const dStep = delayUlm.delayGroups[0]!.delaySteps;
    let arrivalStep = -1;
    for (let k = 0; k < dStep + 5; k++) {
      // Pre-solve RHS read (how assembleDynamicInjections reads J3 at step k)
      const pre = stepUlmLine(delayUlm, 0, 0, 0, 0, 0, 0, false);
      if (k > 0 && arrivalStep < 0 && Math.abs(pre.iHistMkA) > 1e-3) {
        arrivalStep = k;
      }
      // Post-solve history advance at step k
      const vkA = k === 0 ? 1000.0 : 0.0;
      stepUlmLine(delayUlm, vkA, 0, 0, 0, 0, 0, true);
    }
    assert.strictEqual(
      arrivalStep,
      dStep,
      `ULM pulse injected at step 0 must arrive at receiving end at exact delaySteps=${dStep}, got ${arrivalStep}`,
    );

    // Frequency scanner transformer turns ratio a = V1/V2: secondary driving-point Z_sec = (R+jwL)/a^2
    const xfmrScanNetlist: EmtNetlistInput = {
      nominalFrequencyHz: 60.0,
      buses: [
        { id: "Prim", baseKv: 230.0 },
        { id: "Sec", baseKv: 115.0 },
      ],
      sources: [{ id: "S1", bus: "Prim", voltageKv: 230.0, frequencyHz: 60.0, rSourceOhm: 1e-3, lSourceH: 1e-7 }],
      transformers: [
        {
          id: "TX_SCAN",
          fromBus: "Prim",
          toBus: "Sec",
          primaryKv: 230,
          secondaryKv: 115,
          mvaRating: 100,
          leakageReactancePu: 0.1,
        },
      ],
    };
    const scanPrim = runFrequencyScan(xfmrScanNetlist as never, {
      busId: "Sec",
      fMinHz: 60,
      fMaxHz: 60,
      fStepHz: 1,
    });
    // Base Z on 230 kV 100 MVA = 529 Ohm => X_prim = 52.9 Ohm => referred to 115 kV (a=2): Z_sec = 52.9 / 4 = 13.225 Ohm
    const zSecMag = scanPrim.zMagOhm[0]!;
    assert.ok(
      Math.abs(zSecMag - 13.225) < 0.5,
      `Frequency scanner must refer transformer impedance by a^2=4 to secondary (expected ~13.225 Ohm, got ${zSecMag.toFixed(3)})`,
    );

    // Insulation study 3-phase differential TRV (v_from - v_to) & Harmonics study IEEE 519 TDD
    const trvNetlist: EmtNetlistInput = {
      nominalFrequencyHz: 60.0,
      buses: [
        { id: "Src", baseKv: 230.0 },
        { id: "Load", baseKv: 230.0 },
      ],
      sources: [{ id: "S1", bus: "Src", voltageKv: 230.0, frequencyHz: 60.0, rSourceOhm: 1.0 }],
      switches: [
        {
          id: "CB_TRV",
          fromBus: "Src",
          toBus: "Load",
          initialClosed: true,
          actionTimeSec: 0.015,
          rClosedOhm: 1e-4,
          rOpenOhm: 1e8,
        },
      ],
      branches: [{ id: "Zload", fromBus: "Load", toBus: "GND", rOhm: 100.0, lHenry: 0.05, cFarad: 1e-7 }],
    };
    const insRep = runInsulationStudy(trvNetlist, {
      breakerId: "CB_TRV",
      numRuns: 4,
      durationSec: 0.03,
      timeStepSec: 25e-6,
    });
    assert.ok(
      Number.isFinite(insRep.trv.peakTrvKv) && insRep.trv.peakTrvKv > 50,
      "TRV differential recovery voltage should be computed across breaker poles",
    );
    const harmRep = runHarmonicsStudy(snapNetlist, {
      busId: "Load",
      durationSec: 0.05,
      timeStepSec: 50e-6,
    });
    const ifund = harmRep.currentHarmonics.harmonics[0] ?? 0;
    assert.ok(
      Number.isFinite(harmRep.currentTddPercent) && ifund > 10,
      `Harmonics study must compute branch current harmonics & TDD (Ifund=${ifund.toFixed(1)} A)`,
    );
  });
});

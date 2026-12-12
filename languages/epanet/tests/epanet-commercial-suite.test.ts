// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  allocateCustomerDemands,
  arenaToEpanetNetwork,
  calibrateNetwork,
  parseInpToArena,
  planUnidirectionalFlushing,
  runScadaDigitalTwinStep,
  skeletonizeNetwork,
  solveHydraulics,
  solveMsxWaterQuality,
  solveNetworkWaterHammerMoc,
  WasmSparseLdltSession,
} from "../src/index.js";

describe("EPANET Commercial Physics, Utility Workflows & WASM Kernels", () => {
  it("runs WASM MOC interior kernel and network surge protection", () => {
    const deck = `[RESERVOIRS]
R1 80.0
[JUNCTIONS]
J1 10.0 10.0
J2 10.0 15.0
[PIPES]
P1 R1 J1 300 250 130 0 OPEN
P2 J1 J2 300 200 130 0 OPEN
`;
    const net = arenaToEpanetNetwork(parseInpToArena(deck));
    const unprotected = solveNetworkWaterHammerMoc(net, {
      simulationDurationSeconds: 1.5,
      closureDurationSeconds: 0.05,
      targetLinkId: "P2",
      useWasm: true,
    });
    const protectedRes = solveNetworkWaterHammerMoc(net, {
      simulationDurationSeconds: 1.5,
      closureDurationSeconds: 0.05,
      targetLinkId: "P2",
      useWasm: true,
      surgeProtection: {
        J2: { type: "RELIEF_VALVE", setPressureHeadM: 85.0, dischargeCoeff: 0.5 },
      },
    });
    assert(protectedRes.peakSystemHeadM <= unprotected.peakSystemHeadM);

    // Also verify WASM WQ decay kernel directly
    const conc = new Float64Array([2.0, 1.0]);
    const k = new Float64Array([-0.001, -0.002]);
    assert.strictEqual(WasmSparseLdltSession.runWqDecay(conc, k, 100.0), true);
    assert(Math.abs(conc[0]! - 2.0 * Math.exp(-0.1)) < 1e-9);
  });

  it("solves coupled EPANET-MSX multi-species reaction kinetics", () => {
    const deck = `[RESERVOIRS]
R1 90.0
[JUNCTIONS]
J1 20.0 15.0
J2 20.0 10.0
[PIPES]
P1 R1 J1 400 250 130 0 OPEN
P2 J1 J2 400 200 130 0 OPEN
[TIMES]
DURATION 4:00
`;
    const net = arenaToEpanetNetwork(parseInpToArena(deck));
    const res = solveMsxWaterQuality(
      net,
      {
        species: [
          { id: "CL2", type: "BULK", units: "MG", initialConcentration: 1.0, sourceConcentration: 2.0 },
          { id: "TTHM", type: "BULK", units: "UG", initialConcentration: 10.0, sourceConcentration: 10.0 },
        ],
        coefficients: { kb: -1e-4, yDbp: 5.0 },
        rateFn: (c, k) => ({
          CL2: k["kb"]! * (c["CL2"] ?? 0),
          TTHM: -k["yDbp"]! * k["kb"]! * (c["CL2"] ?? 0),
        }),
      },
      { durationHours: 4, timeStepMinutes: 30 },
    );
    const j2Cl2 = res.nodeSeries.get("J2")!["CL2"]!;
    const j2Tthm = res.nodeSeries.get("J2")!["TTHM"]!;
    assert(j2Cl2[j2Cl2.length - 1]! < 2.0);
    assert(j2Tthm[j2Tthm.length - 1]! > 10.0);
  });

  it("plans Unidirectional Flushing (UDF) sequences", () => {
    const deck = `[RESERVOIRS]
R1 100.0
[JUNCTIONS]
J1 20.0 5.0
J2 20.0 5.0
[PIPES]
P1 R1 J1 300 200 130 0 OPEN
P2 J1 J2 300 150 130 0 OPEN
`;
    const net = arenaToEpanetNetwork(parseInpToArena(deck));
    const udf = planUnidirectionalFlushing(net, { targetScourVelocityMps: 1.5 });
    assert.strictEqual(udf.steps.length, 2);
    assert(udf.compliantCount >= 1);
  });

  it("skeletonizes dead-end branches, series pipes, and parallel pipes", () => {
    const deck = `[RESERVOIRS]
R1 100.0
[JUNCTIONS]
J1 20.0 0.0
J2 20.0 10.0
J_DEAD 20.0 5.0
[PIPES]
P1 R1 J1 300 200 120 0 OPEN
P2 J1 J2 300 200 120 0 OPEN
P3 R1 J2 600 200 120 0 OPEN
P_DEAD J2 J_DEAD 150 150 120 0 OPEN
`;
    const net = arenaToEpanetNetwork(parseInpToArena(deck));
    const skel = skeletonizeNetwork(net);
    assert.strictEqual(skel.deadEndsTrimmed, 1);
    assert.strictEqual(skel.seriesMerged, 1);
    assert.strictEqual(skel.parallelMerged, 1);
    assert.strictEqual(skel.network.pipes.length, 1);
    assert.strictEqual(skel.network.junctions.find((j) => j.id === "J2")?.demand, 15.0);
  });

  it("calibrates pipe roughness against SCADA observations", () => {
    const trueDeck = `[RESERVOIRS]
R1 100.0
[JUNCTIONS]
J1 20.0 30.0
[PIPES]
P1 R1 J1 1000 200 90 0 OPEN
`;
    const trueNet = arenaToEpanetNetwork(parseInpToArena(trueDeck));
    const trueHyd = solveHydraulics(trueNet);
    const pObs = trueHyd.nodePressures.get("J1")!;

    const uncalibrated = arenaToEpanetNetwork(parseInpToArena(trueDeck.replace(" 90 ", " 120 ")));
    const cal = calibrateNetwork(uncalibrated, [{ kind: "PRESSURE", targetId: "J1", observedValue: pObs }]);
    assert(cal.finalRmse < cal.initialRmse);
    assert(Math.abs(cal.roughnessMultiplier - 0.75) < 0.05);
  });

  it("allocates customer meter demands spatially and detects SCADA burst anomalies", () => {
    const deck = `[RESERVOIRS]
R1 100.0
[JUNCTIONS]
J1 20.0 10.0
J2 20.0 10.0
[PIPES]
P1 R1 J1 400 250 130 0 OPEN
P2 J1 J2 400 200 130 0 OPEN
[COORDINATES]
R1 0 0
J1 400 0
J2 800 0
`;
    const net = arenaToEpanetNetwork(parseInpToArena(deck));
    const alloc = allocateCustomerDemands(net, [
      { meterId: "M1", x: 410, y: 5, demandLps: 2.5 },
      { meterId: "M2", x: 790, y: -5, demandLps: 3.5 },
    ]);
    assert.strictEqual(alloc.allocatedMeters, 2);
    assert.strictEqual(alloc.network.junctions[0]?.demand, 12.5);
    assert.strictEqual(alloc.network.junctions[1]?.demand, 13.5);

    const arena = parseInpToArena(deck);
    const twin = runScadaDigitalTwinStep(arena, [
      { sensorId: "S_J2", kind: "PRESSURE", targetId: "J2", measuredValue: 55.0 },
    ]);
    assert.strictEqual(twin.converged, true);
    assert.strictEqual(twin.burstSuspected, true);
    assert.strictEqual(twin.alerts.length, 1);
  });
});

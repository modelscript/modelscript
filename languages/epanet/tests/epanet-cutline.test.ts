// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  analyzeIsolationCriticality,
  arenaToEpanetNetwork,
  parseInpToArena,
  solveExtendedPeriod,
  solveFireFlowAnalysis,
  solveHydraulics,
  solveHydraulicsFromArena,
  solveNetworkWaterHammerMoc,
  solveWaterQuality,
} from "../src/index.js";

describe("EPANET Cut-Line Suite (Phase A + Phase B)", () => {
  it("Phase A1/A4: decodes ENERGY, REACTIONS, SOURCES, QUALITY, MIXING and runs EPS-coupled Water Quality", () => {
    const deck = `[RESERVOIRS]
R1 100.0
[TANKS]
T1 50.0 5.0 1.0 10.0 15.0 0.0
[JUNCTIONS]
J1 20.0 15.0 PAT1
J2 18.0 10.0 PAT1
[PIPES]
P1 R1 J1 400 250 130 0 OPEN
P2 J1 T1 300 200 130 0 OPEN
P3 J1 J2 500 200 130 0 OPEN
[PATTERNS]
PAT1 0.8 1.2 1.0 0.9
[ENERGY]
GLOBAL EFFICIENCY 80
GLOBAL PRICE 0.12
[REACTIONS]
BULK P1 -0.8
WALL P3 -0.1
[SOURCES]
R1 CONCEN 2.5
[QUALITY]
J1 1.5
[MIXING]
T1 2COMP 0.3
[TIMES]
DURATION 6:00
HYDRAULIC TIMESTEP 1:00
`;
    const arena = parseInpToArena(deck);
    const net = arenaToEpanetNetwork(arena);
    assert.strictEqual(net.energy?.globalEfficiency, 80);
    assert.strictEqual(net.reactions?.length, 2);
    assert.strictEqual(net.sources?.[0]?.strength, 2.5);
    assert.strictEqual(net.initialQuality?.[0]?.initialQuality, 1.5);
    assert.strictEqual(net.mixing?.[0]?.model, "2COMP");

    const wq = solveWaterQuality(net, { parameter: "CHLORINE", durationHours: 6, timeStepMinutes: 30 });
    assert.strictEqual(wq.nodeProfiles.get("J1")?.concentrations[0], 1.5);
    assert((wq.nodeProfiles.get("J2")?.averageValue ?? 0) > 0.2);
  });

  it("Phase A2/A3: runs exact Colebrook-White D-W and event-driven EPS tank sub-stepping", () => {
    const deck = `[RESERVOIRS]
R1 80.0
[TANKS]
T1 50.0 1.5 1.0 5.0 2.0 0.0
[JUNCTIONS]
J1 10.0 25.0
[PIPES]
P1 R1 J1 500 250 0.045 0 OPEN
P2 T1 J1 200 200 0.045 0 OPEN
[OPTIONS]
HEADLOSS D-W
[TIMES]
DURATION 4:00
HYDRAULIC TIMESTEP 1:00
`;
    const net = arenaToEpanetNetwork(parseInpToArena(deck));
    const hyd = solveHydraulics(net);
    assert.strictEqual(hyd.converged, true);

    const eps = solveExtendedPeriod(net, { eventSubstepping: true });
    // Small tank hits minLevel mid-step, producing > 4 event-driven sub-steps
    assert(eps.steps.length >= 4, `Expected >= 4 EPS steps, got ${eps.steps.length}`);
  });

  it("Phase B1: computes Automated Fire Flow available discharge and limiting constraints", () => {
    const deck = `[RESERVOIRS]
R1 90.0
[JUNCTIONS]
J1 20.0 10.0
J2 25.0 10.0
[PIPES]
P1 R1 J1 400 250 130 0 OPEN
P2 J1 J2 400 200 130 0 OPEN
`;
    const net = arenaToEpanetNetwork(parseInpToArena(deck));
    const ff = solveFireFlowAnalysis(net, {
      neededFireFlowLps: 50.0,
      minResidualPressureM: 14.0,
      minSystemPressureM: 14.0,
      maxPipeVelocityMps: 4.0,
    });
    assert.strictEqual(ff.hydrants.length, 2);
    assert(ff.hydrants[0]!.availableFireFlowLps > ff.hydrants[1]!.availableFireFlowLps);
    assert.strictEqual(ff.criticalHydrantId, "J2");
  });

  it("Phase B2: partitions network into valve segments and ranks isolation criticality", () => {
    const deck = `[RESERVOIRS]
R1 90.0
[JUNCTIONS]
J1 20.0 15.0
J2 20.0 25.0
[PIPES]
P1 R1 J1 400 250 130 0 OPEN
P2 J1 J2 400 200 130 0 OPEN
`;
    const net = arenaToEpanetNetwork(parseInpToArena(deck));
    const crit = analyzeIsolationCriticality(net, [
      { id: "IV1", pipeId: "P1" },
      { id: "IV2", pipeId: "P2" },
    ]);
    assert(crit.segments.length >= 2);
    assert(crit.maxUnservedDemandPct > 50.0);
    assert(crit.outages.length > 0);
  });

  it("Phase B3: solves multi-pipe network MOC water hammer surge", () => {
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
    const moc = solveNetworkWaterHammerMoc(net, {
      simulationDurationSeconds: 2.0,
      closureDurationSeconds: 0.1,
      targetLinkId: "P2",
    });
    assert(moc.peakSystemHeadM > 80.0, `Expected surge head > 80m, got ${moc.peakSystemHeadM}`);
    assert(moc.dtSeconds > 0 && moc.timeSeconds.length > 10);
  });

  it("Phase B4: forks TableArena scenarios copy-on-write without modifying base scenario", () => {
    const deck = `[RESERVOIRS]
R1 100.0
[JUNCTIONS]
J1 20.0 10.0
[PIPES]
P1 R1 J1 400 250 130 0 OPEN
`;
    const baseArena = parseInpToArena(deck);
    const peakScenario = baseArena.fork({
      f64: [{ section: "JUNCTIONS", column: "demand", rowIndex: 0, value: 45.0 }],
    });

    const baseRes = solveHydraulicsFromArena(baseArena);
    const peakRes = solveHydraulicsFromArena(peakScenario);

    assert(Math.abs((baseRes.linkFlows.get("P1") ?? 0) - 10.0) < 0.1);
    assert(Math.abs((peakRes.linkFlows.get("P1") ?? 0) - 45.0) < 0.1);
  });
});

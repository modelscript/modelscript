// SPDX-License-Identifier: AGPL-3.0-or-later
import { verifyDispatchPhysicsSafety, type OptimizationDispatchEnvelope } from "@modelscript/formal";
import { PBox } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  certifyMultibusPowerFlowSolvability,
  exportPssePlantReachabilityEnvelope,
  generatePsseProofManifest,
  parseDyr,
  parseRaw,
  pruneContingenciesCertified,
  solvePowerFlow,
  verifyRelayCoordinationIc3Stl,
  verifyTransientCctSosBarrier,
} from "../src/index.js";

const MESHED_4BUS_RAW = `0, 100.00, 33, 0, 1, 60.00 / PSS/E-33.0
4-BUS MESHED GRID
WAVE 1 TRACK L5
1, 'SLACK_G1', 230.0000, 3, 1, 1, 1, 1.02000, 0.0000
2, 'IBR_GEN2', 230.0000, 2, 1, 1, 1, 1.01000, -1.0000
3, 'LOAD_B3 ', 230.0000, 1, 1, 1, 1, 0.99500, -2.5000
4, 'LOAD_B4 ', 230.0000, 1, 1, 1, 1, 0.99000, -3.0000
0 / END OF BUS DATA, BEGIN LOAD DATA
3, '1 ', 1, 1, 1, 60.000, 15.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
4, '1 ', 1, 1, 1, 50.000, 12.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
0 / END OF LOAD DATA, BEGIN FIXED SHUNT DATA
0 / END OF FIXED SHUNT DATA, BEGIN GENERATOR DATA
1, '1 ', 70.0, 0.0, 150.0, -80.0, 1.02, 0, 100.0, 0.0, 0.20, 0.0, 0.0, 1.0, 1, 100.0, 150.0, 0.0
2, '1 ', 42.0, 0.0, 100.0, -50.0, 1.01, 0, 100.0, 0.0, 0.25, 0.0, 0.0, 1.0, 1, 100.0, 100.0, 0.0
0 / END OF GENERATOR DATA, BEGIN BRANCH DATA
1, 2, '1 ', 0.00400, 0.04000, 0.02000, 200.0, 220.0, 240.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 10.0
1, 3, '1 ', 0.00600, 0.05000, 0.02000, 180.0, 200.0, 220.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 10.0
2, 4, '1 ', 0.00600, 0.05000, 0.02000, 180.0, 200.0, 220.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 10.0
3, 4, '1 ', 0.00500, 0.04500, 0.01500, 160.0, 180.0, 200.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 10.0
1, 4, '1 ', 0.00800, 0.06000, 0.01500, 160.0, 180.0, 200.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 10.0
0 / END OF BRANCH DATA, BEGIN TRANSFORMER DATA
0 / END OF TRANSFORMER DATA
Q
`;

const COORDINATED_DYR = `
1 'GENROU' 1 0.03 5.5 0.5 0.05 4.5 1.5 1.7 1.6 0.22 0.35 0.16 0.10 0.08 0.25 /
1 'SEXS'   1 0.1 10.0 50.0 0.05 -5.0 5.0 /
1 'TGOV1'  1 0.05 0.3 1.05 0.0 1.0 3.0 0.0 /
2 'GENCLS' 1 4.0 2.0 /
1 3 '1' 'DISTRL' 1 0.035 0.0 0.075 0.35 0.120 1.00 0.05 /
3 'LDSHBL' 1 59.3 0.15 0.05 0.10 58.9 0.15 0.05 0.10 58.5 0.15 0.05 0.10 /
4 'LVSHBL' 1 0.88 1.50 0.05 0.10 0.85 0.80 0.05 0.10 0.80 0.30 0.05 0.10 /
`;

describe("PSS/E Wave 1 Track L5 Formal Extensions (P8020-P8023 & PlantReachabilityEnvelope)", () => {
  it("P8020 certifies multi-bus AC solvability under PBox + ConstrainedZonotope uncertainty and detects insolvable overload", () => {
    const grid = parseRaw(MESHED_4BUS_RAW);
    const busPBoxes = new Map([
      [3, { pMw: PBox.fromInterval(-63.0, -57.0), qMvar: PBox.fromInterval(-16.0, -14.0) }],
      [4, { pMw: PBox.fromInterval(-52.5, -47.5), qMvar: PBox.fromInterval(-13.0, -11.0) }],
    ]);

    const cert = certifyMultibusPowerFlowSolvability(grid, {
      busPBoxes,
      loadUncertaintyFraction: 0.05,
      renewableUncertaintyFraction: 0.08,
      maxAggregateDeltaMw: 15.0,
      voltageBoundsPu: [0.9, 1.1],
    });

    assert.equal(cert.busCount, 4);
    assert.equal(cert.nominalConverged, true);
    assert.equal(cert.krawczykContracted, true);
    assert.ok(cert.krawczykContractionRatio < 1.0, `Expected contraction < 1, got ${cert.krawczykContractionRatio}`);
    assert.equal(cert.certifiedSolvable, true);
    assert.equal(cert.status, "CERTIFIED_SOLVABLE");
    assert.equal(cert.diagnostics.length, 0);
    assert.ok(cert.voltageEnclosures[3]!.vmLo >= 0.9 && cert.voltageEnclosures[3]!.vmHi <= 1.1);
    assert.ok(cert.sdpStatus === "OPTIMAL" || cert.sdpStatus === "FEASIBLE");

    // Overloaded multi-bus case beyond nose point -> P8020 failure
    const overloadedRaw = MESHED_4BUS_RAW.replace("60.000, 15.000", "2400.000, 900.000");
    const overloadedGrid = parseRaw(overloadedRaw);
    const failCert = certifyMultibusPowerFlowSolvability(overloadedGrid);
    assert.equal(failCert.certifiedSolvable, false);
    assert.equal(failCert.status, "CERTIFIED_INSOLVABLE");
    assert.ok(failCert.diagnostics.some((d) => d.code === "P8020" && d.rigor === "rigorous"));
  });

  it("P8021 prunes provably safe N-1 contingencies (zero false negatives) and flags violating outages", () => {
    const safeGrid = parseRaw(MESHED_4BUS_RAW);
    const pruneSafe = pruneContingenciesCertified(safeGrid, {
      injectionUncertaintyFraction: 0.05,
      thermalLimitScale: 1.0,
    });

    assert.equal(pruneSafe.zeroFalseNegativesCertified, true);
    assert.equal(pruneSafe.totalContingencies, 5);
    assert.ok(
      pruneSafe.prunedSafeCount >= 3,
      `Expected >= 3 pruned safe N-1 contingencies, got ${pruneSafe.prunedSafeCount}`,
    );
    assert.equal(pruneSafe.violatingCount, 0);
    assert.equal(pruneSafe.diagnostics.length, 0);

    // Create a binding N-1 thermal violation by lowering branch 1-3 rating and raising load at bus 3
    const tightRaw = MESHED_4BUS_RAW.replace("60.000, 15.000", "125.000, 20.000")
      .replace("1, 3, '1 ', 0.00600, 0.05000, 0.02000, 180.0", "1, 3, '1 ', 0.00600, 0.05000, 0.02000, 75.0")
      .replace("1, 4, '1 ', 0.00800, 0.06000, 0.01500, 160.0", "1, 4, '1 ', 0.00800, 0.06000, 0.01500, 70.0");
    const tightGrid = parseRaw(tightRaw);
    const pruneTight = pruneContingenciesCertified(tightGrid, {
      injectionUncertaintyFraction: 0.05,
      maxK: 2,
      maxAutoN2: 3,
    });

    assert.equal(pruneTight.zeroFalseNegativesCertified, true);
    assert.ok(pruneTight.violatingCount >= 1, "Expected at least one certified N-1/N-2 violation");
    assert.ok(pruneTight.diagnostics.some((d) => d.code === "P8021"));
    // Verify no pruned contingency actually violates AC thermal limits
    for (const p of pruneTight.prunedContingencies) {
      assert.ok(p.maxEnclosedLoadingPct <= 100.0);
    }
  });

  it("P8022 lowers .dyr swing+exciter+governor DAEs into SosBarrierSynthesizer and computes certified CCT lower bounds", () => {
    const grid = parseRaw(MESHED_4BUS_RAW);
    grid.dyr = parseDyr(COORDINATED_DYR);

    const fastCct = verifyTransientCctSosBarrier(grid, { targetClearingTimeSec: 0.05 });
    assert.equal(fastCct.daeBalanced, true);
    assert.ok(fastCct.daeVarCount > 0 && fastCct.daeVarCount === fastCct.daeEqCount);
    assert.equal(fastCct.safe, true);
    assert.ok(fastCct.minCctLowerBoundSec >= 0.05, `Expected CCT >= 0.05s, got ${fastCct.minCctLowerBoundSec}`);
    assert.ok(fastCct.machines.some((m) => m.hasExciterDae && m.hasGovernorDae));
    assert.equal(fastCct.diagnostics.length, 0);

    // Excessive target clearing time must violate P8022
    const slowCct = verifyTransientCctSosBarrier(grid, { targetClearingTimeSec: 0.8, postFaultXRatio: 1.8 });
    assert.equal(slowCct.safe, false);
    assert.ok(slowCct.diagnostics.some((d) => d.code === "P8022"));
  });

  it("P8023 proves Distance Zone 1/2/3, UFLS, and UVLS relay selectivity via IC3Engine + StlMonitor", () => {
    const grid = parseRaw(MESHED_4BUS_RAW);
    grid.dyr = parseDyr(COORDINATED_DYR);

    const goodRelays = verifyRelayCoordinationIc3Stl(grid);
    assert.equal(goodRelays.safe, true);
    assert.equal(goodRelays.checkedRelays, 3);
    assert.ok(goodRelays.minStlRobustness > 0);
    assert.ok(goodRelays.entries.every((e) => e.ic3ProvenSafe && e.stlSatisfied));
    assert.equal(goodRelays.diagnostics.length, 0);

    // Mis-coordinated relays: Zone 1 overreaches & T2 <= T1, UFLS inverted/encroaching, UVLS inverted
    const badDyr = `
1 3 '1' 'DISTRL' 1 0.95 0.0 0.80 0.05 1.50 0.10 0.05 /
3 'LDSHBL' 1 59.7 0.15 0.05 0.10 59.8 0.15 0.05 0.10 58.5 0.15 0.05 0.10 /
4 'LVSHBL' 1 0.92 1.50 0.05 0.10 0.94 0.80 0.05 0.10 0.80 0.30 0.05 0.10 /
`;
    const badGrid = parseRaw(MESHED_4BUS_RAW);
    badGrid.dyr = parseDyr(badDyr);

    const badRelays = verifyRelayCoordinationIc3Stl(badGrid);
    assert.equal(badRelays.safe, false);
    assert.equal(badRelays.checkedRelays, 3);
    assert.ok(badRelays.minStlRobustness < 0);
    const p8023 = badRelays.diagnostics.filter((d) => d.code === "P8023");
    assert.equal(p8023.length, 3, `Expected 3 P8023 diagnostics, got ${p8023.length}`);
  });

  it("exports PlantReachabilityEnvelope compatible with verifyDispatchPhysicsSafety and populates generatePsseProofManifest", () => {
    const grid = parseRaw(MESHED_4BUS_RAW);
    grid.dyr = parseDyr(COORDINATED_DYR);

    const solvability = certifyMultibusPowerFlowSolvability(grid);
    const contingencies = pruneContingenciesCertified(grid);
    const cctBarrier = verifyTransientCctSosBarrier(grid, { targetClearingTimeSec: 0.05 });
    const relayCoordination = verifyRelayCoordinationIc3Stl(grid);

    const envelope = exportPssePlantReachabilityEnvelope(grid, {
      systemName: "4-BUS_PLANT",
      solvability,
      cctBarrier,
      relayCoordination,
      targetClearingTimeSec: 0.05,
    });

    assert.equal(envelope.sourceLanguage, "psse");
    assert.equal(envelope.isCertifiedSafe, true);
    assert.ok((envelope.cctLowerBoundSec ?? 0) >= 0.05);
    assert.ok(envelope.stateBounds["V_bus_3"]!.low >= 0.9);
    assert.equal(envelope.proofDigest?.length, 64);

    // Cross-verify against an AMPL OptimizationDispatchEnvelope via @modelscript/runtime
    const v3Mid = 0.5 * (solvability.voltageEnclosures[3]!.vmLo + solvability.voltageEnclosures[3]!.vmHi);
    const v3Half = Math.max(
      1e-6,
      0.25 * (solvability.voltageEnclosures[3]!.vmHi - solvability.voltageEnclosures[3]!.vmLo),
    );
    const amplDispatch: OptimizationDispatchEnvelope = {
      sourceLanguage: "ampl",
      modelName: "ED_4BUS",
      setpoints: { V_bus_3: v3Mid },
      uncertaintyBox: { V_bus_3: { low: -v3Half, high: v3Half } },
      activeLimits: [{ name: "thermal_1_2", expr: "S_1_2 <= 200", slack: 100.0 }],
      kktGap: 1e-7,
      isCertifiedOptimal: true,
      isRobustlyFeasible: true,
    };
    const coVerif = verifyDispatchPhysicsSafety(amplDispatch, envelope);
    assert.equal(coVerif.verified, true, `Expected co-verification pass, got: ${coVerif.summary}`);

    const pf = solvePowerFlow(grid);
    const manifest = generatePsseProofManifest("4-BUS", pf, undefined, "HEAD", undefined, {
      solvability,
      contingencies,
      cctBarrier,
      relayCoordination,
      plantEnvelope: envelope,
    });
    assert.equal(manifest.compositeRootHash.length, 64);
    assert.equal(manifest.items.length, 6);
    assert.ok(manifest.items.some((i) => i.identifier === "psse::4-BUS::multibus_solvability_p8020"));
    assert.ok(manifest.items.some((i) => i.identifier === "psse::4-BUS::certified_contingencies_p8021"));
    assert.ok(manifest.items.some((i) => i.identifier === "psse::4-BUS::transient_cct_sos_p8022"));
    assert.ok(manifest.items.some((i) => i.identifier === "psse::4-BUS::relay_selectivity_p8023"));
    assert.ok(manifest.items.some((i) => i.identifier === "psse::4-BUS::plant_reachability_envelope"));
  });
});

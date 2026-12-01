// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  computePreissmannSection,
  computeWeirFlow,
  parseSwmm,
  routeNetworkFlow,
  serializeSwmm,
  solveSwmmHydraulics,
  type SwmmCrossSection,
  type SwmmWeir,
} from "../src/index.js";
import { SWMM_URBAN_WATERSHED_BENCHMARK } from "./swmm-benchmark-runner.js";

test("SWMM Solver: executes dynamic wave routing with positive conduits flow", () => {
  const project = parseSwmm(SWMM_URBAN_WATERSHED_BENCHMARK);
  const result = solveSwmmHydraulics(project, { durationSeconds: 60.0, timeStepSeconds: 5.0 });

  assert.ok(result.totalInflow > 0, "Total system inflow must be positive");
  assert.ok(result.totalOutflow > 0, "Outfall discharge must be positive");

  for (const [cid, conduitRes] of result.conduits) {
    assert.ok(typeof conduitRes.flowRate === "number", `Conduit ${cid} must have valid numerical flow rate`);
  }
});

test("SWMM Solver: Preissmann slot calculation handles circular sections", () => {
  const partial = computePreissmannSection(1.0, 0.5, 50.0);
  const surcharged = computePreissmannSection(1.0, 1.2, 50.0);

  assert.ok(partial.area > 0, "Partial area must be positive");
  assert.ok(surcharged.area > partial.area, "Surcharged area must exceed partial area");
  assert.ok(surcharged.topWidth > 0, "Preissmann slot top width must be positive");
});

test("SWMM Solver: computeWeirFlow implements EPA SWMM discharge equations, opening limits, submergence, and setting", () => {
  const dummyRange = {
    startLine: 1,
    startColumn: 1,
    endLine: 1,
    endColumn: 1,
    startOffset: 0,
    endOffset: 0,
  };
  const rectXsec: SwmmCrossSection = {
    linkId: "W1",
    shape: "RECT_OPEN",
    geom1: 2.0, // Max opening height 2.0 ft
    geom2: 3.0, // Crest length L = 3.0 ft
    range: dummyRange,
  };

  // 1. Transverse weir: Q = Cd * L * H^(3/2)
  const transWeir: SwmmWeir = {
    id: "W1",
    inletNode: "J1",
    outletNode: "OF1",
    type: "TRANSVERSE",
    offset: 1.0,
    dischargeCoeff: 3.33,
    endContractions: 0,
    canSurcharge: false,
    range: dummyRange,
  };
  // elevIn=10, crest=11, headIn=12.5 => H = 1.5 ft
  const resTrans = computeWeirFlow(transWeir, rectXsec, 12.5, 5.0, 10.0, "DEPTH");
  const expectedTrans = 3.33 * 3.0 * Math.pow(1.5, 1.5);
  assert.ok(Math.abs(resTrans.flow - expectedTrans) < 1e-9);
  assert.equal(resTrans.isSurcharged, false);

  // 2. Opening limit geom1 (canSurcharge=false caps head at geom1=2.0)
  const resCapped = computeWeirFlow(transWeir, rectXsec, 15.0, 5.0, 10.0, "DEPTH");
  const expectedCapped = 3.33 * 3.0 * Math.pow(2.0, 1.5);
  assert.equal(resCapped.isSurcharged, true);
  assert.ok(Math.abs(resCapped.flow - expectedCapped) < 1e-9);

  // 3. Setting multiplier scales weir discharge
  const resHalf = computeWeirFlow({ ...transWeir, setting: 0.5 }, rectXsec, 12.5, 5.0, 10.0, "DEPTH");
  assert.ok(Math.abs(resHalf.flow - 0.5 * expectedTrans) < 1e-9);
  const resClosed = computeWeirFlow({ ...transWeir, setting: 0.0 }, rectXsec, 12.5, 5.0, 10.0, "DEPTH");
  assert.equal(resClosed.flow, 0.0);

  // 4. V-notch weir: Q = Cd * slope * H^(5/2)
  const vXsec: SwmmCrossSection = {
    linkId: "W_V",
    shape: "TRIANGULAR",
    geom1: 2.0,
    geom2: 4.0, // topWidth=4 => slope = (4/2)/2 = 1.0 (90 deg V-notch)
    range: dummyRange,
  };
  const vWeir: SwmmWeir = {
    id: "W_V",
    inletNode: "J1",
    outletNode: "OF1",
    type: "V-NOTCH",
    offset: 0.0,
    dischargeCoeff: 2.5,
    range: dummyRange,
  };
  const resV = computeWeirFlow(vWeir, vXsec, 11.5, 5.0, 10.0, "DEPTH");
  assert.ok(Math.abs(resV.flow - 2.5 * 1.0 * Math.pow(1.5, 2.5)) < 1e-9);

  // 5. Villemonte tailwater submergence reduces discharge when headOut > crest
  const resSub = computeWeirFlow(transWeir, rectXsec, 12.5, 11.75, 10.0, "DEPTH");
  assert.equal(resSub.isSubmerged, true);
  assert.ok(resSub.flow > 0 && resSub.flow < expectedTrans);

  // 6. Flap gate prevents reverse flow
  const flapWeir: SwmmWeir = { ...transWeir, flapGate: true };
  const resRevBlocked = computeWeirFlow(flapWeir, rectXsec, 10.5, 12.5, 10.0, "DEPTH");
  assert.equal(resRevBlocked.flow, 0.0);
});

test("SWMM Solver: routes [WEIRS] outflows cleanly to outfalls in DYNWAVE and KINWAVE without flooding", () => {
  const weirDeckInp = `[OPTIONS]
FLOW_UNITS           CFS
FLOW_ROUTING         DYNWAVE
LINK_OFFSETS         DEPTH

[SUBCATCHMENTS]
S1               GAGE1            J1             1        100      500      0.5      0
S2               GAGE1            J2             2        100      500      0.5      0
S3               GAGE1            J3             3        100      500      0.5      0

[SUBAREAS]
S1               0.01       0.1        0.05       0.05       25         OUTLET
S2               0.01       0.1        0.05       0.05       25         OUTLET
S3               0.01       0.1        0.05       0.05       25         OUTLET

[JUNCTIONS]
J1               20.728     15         0          0          0
J2               13.392     15         0          0          0
J3               6.547      15         0          0          0
J5               27         10         0          0          0

[OUTFALLS]
J4               0          FREE                        NO

[CONDUITS]
C1               J5               J1               251.49     0.01       0          0          0          0
C1:C2            J1               J2               244.63     0.01       0          0          0          0
C2               J2               J3               228.28     0.01       0          0          0          0

[WEIRS]
C3               J3               J4               TRANSVERSE   0          3.33       NO   0        0          NO

[XSECTIONS]
C1               CIRCULAR     1                0          0          0          1
C1:C2            CIRCULAR     1                0          0          0          1
C2               CIRCULAR     1.5              0          0          0          1
C3               RECT_OPEN    5                1          0          0
`;

  // Verify [WEIRS] round-trip parsing and serialization
  const deck = parseSwmm(weirDeckInp);
  const c3 = deck.weirs.get("C3");
  assert.ok(c3, "Weir C3 should be parsed");
  assert.equal(c3.flapGate, false);
  assert.equal(c3.endContractions, 0);
  assert.equal(c3.canSurcharge, false);

  const reParsed = parseSwmm(serializeSwmm(deck));
  assert.equal(reParsed.weirs.size, 1);
  assert.equal(reParsed.weirs.get("C3")?.dischargeCoeff, 3.33);

  // DYNWAVE routing through weir C3 to outfall J4
  const dyn = solveSwmmHydraulics(deck, { durationSeconds: 300, timeStepSeconds: 5 });
  assert.ok(dyn.totalInflow > 0, "Total inflow must be positive");
  assert.ok(dyn.totalOutflow > 0, "Outfall discharge via weir C3 must be positive");
  assert.equal(dyn.isFlooding, false, "Junctions must not flood when weir drains to outfall");
  assert.ok((dyn.weirs?.get("C3")?.flowRate ?? 0) > 0, "Weir C3 must carry positive flow");
  assert.ok((dyn.nodes.get("J3")?.depth ?? 99) < 15.0, "Junction J3 depth must stay bounded below maxDepth");

  // KINWAVE steady/Picard routing through weir C3 to outfall J4
  const kin = routeNetworkFlow(deck);
  assert.ok(kin.totalOutflow > 0, "KINWAVE outfall discharge via weir C3 must be positive");
  assert.equal(kin.isFlooding, false, "KINWAVE must not flood");
  assert.ok((kin.weirs?.get("C3")?.flowRate ?? 0) > 0, "KINWAVE weir C3 flow must be positive");

  // Closing weir via setting=0 stops weir discharge
  const closedDeck = parseSwmm(weirDeckInp);
  closedDeck.weirs.get("C3")!.setting = 0.0;
  const closedDyn = solveSwmmHydraulics(closedDeck, { durationSeconds: 60, timeStepSeconds: 5 });
  assert.equal(closedDyn.weirs?.get("C3")?.flowRate, 0.0);
  assert.equal(closedDyn.totalOutflow, 0.0);
});

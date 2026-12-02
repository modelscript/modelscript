// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { repairKiCadBoard } from "../src/formal/cegis-repair.js";
import { type KiCadFormalSpec, verifyKiCadBoardFormal } from "../src/formal/ecad-theory.js";
import {
  generateGroundStitchingVias,
  generatePadViaTeardrops,
  insertLengthTuningMeander,
  routeDiffPair,
  segmentLengthMm,
} from "../src/layout/routing-ops.js";
import { checkKiCadDiffPairSkew, lintKiCadBoard } from "../src/lints/index.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";
import type { KiCadBoard } from "../src/types.js";

function makeBaseBoard(): KiCadBoard {
  return parseKiCadBoard(`(kicad_pcb
    (version 20240108)
    (generator "pcbnew")
    (setup
      (stackup
        (layer "F.Cu" (type "copper") (thickness 0.035))
        (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.3))
        (layer "B.Cu" (type "copper") (thickness 0.035))
      )
    )
    (net 0 "")
    (gr_line (start 0 0) (end 60 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
    (gr_line (start 60 0) (end 60 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
    (gr_line (start 60 40) (end 0 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
    (gr_line (start 0 40) (end 0 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
  )`);
}

function segmentIntersectsBox(
  a: readonly [number, number],
  b: readonly [number, number],
  box: { minX: number; minY: number; maxX: number; maxY: number },
): boolean {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  let t0 = 0;
  let t1 = 1;
  const checks: ReadonlyArray<[number, number]> = [
    [-dx, a[0] - box.minX],
    [dx, box.maxX - a[0]],
    [-dy, a[1] - box.minY],
    [dy, box.maxY - a[1]],
  ];
  for (const [p, q] of checks) {
    if (Math.abs(p) <= 1e-12) {
      if (q < 0) return false;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 <= t1;
}

function pointInPoly(x: number, y: number, poly: readonly [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const pi = poly[i]!;
    const pj = poly[j]!;
    if (pi[1] > y !== pj[1] > y && x < ((pj[0] - pi[0]) * (y - pi[1])) / (pj[1] - pi[1]) + pi[0]) {
      inside = !inside;
    }
  }
  return inside;
}

describe("@modelscript/kicad — Programmatic Routing, Meanders, Teardrops & Via Stitching", () => {
  it("routes coupled differential pairs with zero skew and detours cleanly around obstacles", () => {
    const board = makeBaseBoard();
    const snapshot = JSON.stringify(board);

    const straight = routeDiffPair(board, {
      netP: "USB_DP",
      netN: "USB_DN",
      widthMm: 0.25,
      spacingMm: 0.2,
      startP: [5, 10],
      endP: [50, 10],
    });

    assert.strictEqual(JSON.stringify(board), snapshot, "Input board must not be mutated");
    assert.strictEqual(straight.segmentsAdded, 2);
    assert(Math.abs(straight.lengthPMm - 45) < 1e-6);
    assert(Math.abs(straight.lengthNMm - 45) < 1e-6);
    assert(straight.skewMm < 1e-6);
    assert(straight.board.nets.some((n) => n.name === "USB_DP"));
    assert(straight.board.nets.some((n) => n.name === "USB_DN"));

    const segP = straight.board.segments.find((s) => s.netName === "USB_DP")!;
    const segN = straight.board.segments.find((s) => s.netName === "USB_DN")!;
    assert(Math.abs(Math.abs(segN.start[1] - segP.start[1]) - 0.45) < 1e-6);

    const obstacle = { minX: 22, minY: 16, maxX: 34, maxY: 24 };
    const detoured = routeDiffPair(board, {
      netP: "PCIE_P",
      netN: "PCIE_N",
      widthMm: 0.2,
      spacingMm: 0.2,
      startP: [8, 20],
      endP: [52, 20],
      obstacles: [obstacle],
    });

    assert(detoured.segmentsAdded > 2, "Expected multi-segment obstacle detour");
    assert(detoured.lengthPMm > 44, "Detoured path must be longer than straight-line distance");
    assert(detoured.lengthNMm > 44);
    assert(detoured.skewMm < 1e-3, `Expected symmetric detour skew < 1e-3, got ${detoured.skewMm}`);

    const paddedObstacle = {
      minX: obstacle.minX - 0.1,
      minY: obstacle.minY - 0.1,
      maxX: obstacle.maxX + 0.1,
      maxY: obstacle.maxY + 0.1,
    };
    for (const seg of detoured.board.segments) {
      assert.strictEqual(
        segmentIntersectsBox(seg.start, seg.end, paddedObstacle),
        false,
        `Segment ${JSON.stringify(seg.start)}->${JSON.stringify(seg.end)} intruded into obstacle`,
      );
    }
  });

  it("inserts length-tuning meanders within < 0.05 mm and eliminates diff-pair skew violations", () => {
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (generator "pcbnew")
      (net 0 "")
      (net 1 "CLK_P")
      (net 2 "CLK_N")
      (gr_line (start 0 0) (end 60 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 60 0) (end 60 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 60 40) (end 0 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 0 40) (end 0 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (segment (start 10 15) (end 30 15) (width 0.2) (layer "F.Cu") (net 1))
      (segment (start 10 15.5) (end 35.5 15.5) (width 0.2) (layer "F.Cu") (net 2))
    )`);

    const initialSkew = checkKiCadDiffPairSkew(board, 0.1);
    assert(initialSkew.length > 0, "Expected initial skew violation");

    const res = insertLengthTuningMeander(board, {
      net: "CLK_P",
      targetLengthMm: 25.5,
      amplitudeMm: 1.5,
      pitchMm: 1.0,
    });

    assert(res.lobesInserted >= 2, `Expected >= 2 lobes, got ${res.lobesInserted}`);
    assert(Math.abs(res.achievedLengthMm - 25.5) < 0.05, `Achieved ${res.achievedLengthMm} vs 25.5`);
    assert(Math.abs(res.addedLengthMm - 5.5) < 0.05);

    const afterSkew = checkKiCadDiffPairSkew(res.board, 0.1);
    assert.strictEqual(afterSkew.length, 0, "Expected 0 diff-pair skew diagnostics after meander");

    // Verify meander avoided crossing CLK_N at y=15.5
    const clkPSegs = res.board.segments.filter((s) => s.netName === "CLK_P");
    for (const seg of clkPSegs) {
      assert(segmentLengthMm(seg) > 0);
      assert(seg.start[1] <= 15.001 && seg.end[1] <= 15.001, "Meander must detour away from adjacent CLK_N");
    }
  });

  it("generates tapered 4-point teardrop fillets at qualifying pad and via junctions", () => {
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (generator "pcbnew")
      (net 0 "")
      (net 1 "SIG")
      (footprint "Test:Pad2" (layer "F.Cu") (at 10 10)
        (pad "1" smd circle (at 0 0) (size 1.2 1.2) (layers "F.Cu") (net 1 "SIG"))
        (pad "2" smd circle (at 20 0) (size 0.35 0.35) (layers "F.Cu") (net 1 "SIG"))
      )
      (via (at 20 10) (size 1.0) (drill 0.4) (layers "F.Cu" "B.Cu") (net 1))
      (segment (start 10 10) (end 20 10) (width 0.25) (layer "F.Cu") (net 1))
      (segment (start 20 10) (end 30 10) (width 0.25) (layer "F.Cu") (net 1))
    )`);

    const res = generatePadViaTeardrops(board, { maxRatio: 1.0, minPadDiameterMm: 0.6 });

    // Pad 1 (r=0.6 >= 0.275) + Via at (20,10) touched by 2 segments (r=0.5 >= 0.275) => 3 teardrops; Pad 2 skipped (d=0.35 < 0.6)
    assert.strictEqual(res.teardropsAdded, 3);
    assert.strictEqual(res.polygons.length, 3);
    assert.strictEqual(res.board.graphicPolys?.length, 3);

    for (const poly of res.polygons) {
      assert.strictEqual(poly.vertices.length, 4);
      assert.strictEqual(poly.layer, "F.Cu");
      assert.strictEqual(poly.netName, "SIG");
    }
  });

  it("generates perimeter and coplanar guard-via fences respecting pads, foreign traces, vias, and keepouts", () => {
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (generator "pcbnew")
      (net 0 "")
      (net 1 "GND")
      (net 2 "RF_IN")
      (net 3 "OTHER")
      (gr_line (start 0 0) (end 40 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 40 0) (end 40 30) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 40 30) (end 0 30) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 0 30) (end 0 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (footprint "Test:Pad1" (layer "F.Cu") (at 10 1)
        (pad "1" smd rect (at 0 0) (size 2.0 2.0) (layers "F.Cu") (net 3 "OTHER"))
      )
      (segment (start 10 15) (end 30 15) (width 0.4) (layer "F.Cu") (net 2))
      (segment (start 15 16.5) (end 25 16.5) (width 0.4) (layer "F.Cu") (net 3))
      (via (at 20 1) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 1))
      (zone (net 0) (net_name "") (layers "F.Cu" "B.Cu")
        (keepout (tracks allowed) (vias not_allowed) (pads allowed) (copperpour allowed) (footprints allowed))
        (polygon (pts (xy 0 25) (xy 40 25) (xy 40 30) (xy 0 30)))
      )
    )`);

    const initialVias = board.vias.length;
    const res = generateGroundStitchingVias(board, {
      netName: "GND",
      pitchMm: 5.0,
      insetMm: 1.0,
      drillMm: 0.3,
      sizeMm: 0.6,
      guardNet: "RF_IN",
      guardOffsetMm: 1.0,
    });

    assert(res.viasAdded > 4, `Expected perimeter + guard stitching vias, got ${res.viasAdded}`);
    assert.strictEqual(res.board.vias.length, initialVias + res.viasAdded);

    const addedVias = res.board.vias.slice(initialVias);
    const keepoutPoly: [number, number][] = [
      [0, 25],
      [40, 25],
      [40, 30],
      [0, 30],
    ];

    let hasGuardBelow = false;
    for (const via of addedVias) {
      assert.strictEqual(via.netName, "GND");
      assert.deepStrictEqual(via.layers, ["F.Cu", "B.Cu"]);
      // Must not intrude into keepout zone y in [25, 30]
      assert.strictEqual(pointInPoly(via.at[0], via.at[1], keepoutPoly), false);
      assert(via.at[1] <= 25 - 0.3, `Via at y=${via.at[1]} too close to keepout`);
      // Must clear the pad at (10, 1) of size 2x2
      assert(Math.hypot(via.at[0] - 10, via.at[1] - 1) >= 1.0 + 0.3 + 0.2 - 1e-6);
      // Must clear the existing via at (20, 1) of size 0.8
      assert(Math.hypot(via.at[0] - 20, via.at[1] - 1) >= 0.4 + 0.3 + 0.2 - 1e-6);
      // Must clear foreign trace OTHER at y=16.5 (width 0.4)
      if (via.at[0] >= 14.5 && via.at[0] <= 25.5) {
        assert(Math.abs(via.at[1] - 16.5) >= 0.2 + 0.3 + 0.2 - 1e-6);
      }
      if (via.at[0] >= 10 && via.at[0] <= 30 && Math.abs(via.at[1] - (15 - 0.2 - 0.3 - 1.0)) < 0.1) {
        hasGuardBelow = true;
      }
    }
    assert(hasGuardBelow, "Expected coplanar guard vias along clear side of RF_IN");
  });

  it("uses meander length tuning inside repairKiCadBoard when useMeanderLengthTuning is enabled", () => {
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (generator "pcbnew")
      (setup
        (stackup
          (layer "F.Cu" (type "copper") (thickness 0.035))
          (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.3))
          (layer "B.Cu" (type "copper") (thickness 0.035))
        )
      )
      (net 0 "")
      (net 1 "GND")
      (net 2 "SIG_P")
      (net 3 "SIG_N")
      (gr_line (start 0 0) (end 60 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 60 0) (end 60 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 60 40) (end 0 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 0 40) (end 0 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (segment (start 10 15) (end 30 15) (width 0.35) (layer "F.Cu") (net 2))
      (segment (start 10 16) (end 34 16) (width 0.35) (layer "F.Cu") (net 3))
      (zone (net 1) (net_name "GND") (layer "B.Cu")
        (connect_pads (clearance 0.25))
        (polygon (pts (xy 2 2) (xy 58 2) (xy 58 38) (xy 2 38)))
      )
    )`);

    const spec: KiCadFormalSpec = {
      targetZ0Ohm: 50,
      z0TolOhm: 8,
      maxSkewMm: 0.2,
    };

    const result = repairKiCadBoard(board, spec, { useMeanderLengthTuning: true });
    assert.strictEqual(result.converged, true);
    assert.strictEqual(result.finalReport.sat, true);
    assert(
      result.appliedRepairs.some((msg) => msg.includes("meander lobe")),
      `Expected meander repair message in ${JSON.stringify(result.appliedRepairs)}`,
    );

    const sigPSegs = result.repairedBoard.segments.filter((s) => s.netName === "SIG_P");
    assert(sigPSegs.length > 1, "Expected SIG_P to be split into meander segments");

    const reparsed = parseKiCadBoard(result.repairedSource);
    assert.strictEqual(lintKiCadBoard(reparsed).length, 0);
    assert.strictEqual(verifyKiCadBoardFormal(reparsed, spec).sat, true);
  });
});

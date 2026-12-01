// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { lintKiCadBoard } from "../src/lints/index.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";
import type { KiCadBoard } from "../src/types.js";
import { pourBoardCopperZones, pourKiCadZone } from "../src/zone-fill.js";

function pointInPolygon(pt: readonly [number, number], poly: readonly [number, number][]): boolean {
  const [x, y] = pt;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function pointInAnyPolygon(pt: readonly [number, number], polygons: readonly (readonly [number, number][])[]): boolean {
  return polygons.some((poly) => pointInPolygon(pt, poly));
}

describe("@modelscript/kicad — Copper Zone Pour & Thermal Relief", () => {
  it("eliminates K5003 unpoured-zone warnings and computes positive filled area", () => {
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (net 0 "")
      (net 1 "GND")
      (gr_rect (start 0 0) (end 40 30) (layer "Edge.Cuts"))
      (zone (net 1) (net_name "GND") (layer "F.Cu")
        (connect_pads (clearance 0.25))
        (polygon (pts (xy 2 2) (xy 38 2) (xy 38 28) (xy 2 28)))
      )
    )`);

    const beforeK5003 = lintKiCadBoard(board).filter((d) => d.code === "K5003");
    assert.strictEqual(beforeK5003.length, 1);

    const pouredBoard = pourBoardCopperZones(board);
    const afterK5003 = lintKiCadBoard(pouredBoard).filter((d) => d.code === "K5003");
    assert.strictEqual(afterK5003.length, 0);

    const result = pourKiCadZone(board, board.zones[0]!);
    assert(result.filledPolygons.length > 0, "Expected non-empty filled polygons");
    assert(result.filledAreaMm2 > 0, "Expected positive filled area");
    // Unobstructed 36x26 zone clipped inside 40x30 board should be ~936 mm^2
    assert(Math.abs(result.filledAreaMm2 - 36 * 26) < 25, `Unexpected area: ${result.filledAreaMm2}`);
  });

  it("carves exclusion voids for foreign-net pads, traces, and keepout zones", () => {
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (net 0 "")
      (net 1 "GND")
      (net 2 "VCC")
      (gr_rect (start 0 0) (end 50 40) (layer "Edge.Cuts"))
      (footprint "Test:Pad" (layer "F.Cu") (at 15 20)
        (property "Reference" "U1") (property "Value" "TEST")
        (pad "1" smd rect (at 0 0) (size 2 2) (layers "F.Cu") (net 2 "VCC"))
      )
      (segment (start 25 8) (end 25 32) (width 1.0) (layer "F.Cu") (net 2))
      (zone (net 0) (net_name "") (layer "F.Cu")
        (keepout (tracks not_allowed) (vias allowed) (pads allowed) (copperpour not_allowed) (footprints allowed))
        (polygon (pts (xy 32 14) (xy 42 14) (xy 42 26) (xy 32 26)))
      )
      (zone (net 1) (net_name "GND") (layer "F.Cu")
        (connect_pads (clearance 0.3))
        (polygon (pts (xy 2 2) (xy 48 2) (xy 48 38) (xy 2 38)))
      )
    )`);

    const result = pourKiCadZone(board, board.zones[0]!);
    assert(result.filledPolygons.length > 0);

    // Foreign pad center and clearance margin must not be inside any filled polygon
    assert.strictEqual(pointInAnyPolygon([15, 20], result.filledPolygons), false);
    assert.strictEqual(pointInAnyPolygon([16.15, 20], result.filledPolygons), false);

    // Foreign trace centerline and clearance must not be inside any filled polygon
    assert.strictEqual(pointInAnyPolygon([25, 20], result.filledPolygons), false);
    assert.strictEqual(pointInAnyPolygon([25.6, 20], result.filledPolygons), false);

    // Keepout zone interior must not be inside any filled polygon
    assert.strictEqual(pointInAnyPolygon([37, 20], result.filledPolygons), false);

    // Open copper well away from obstacles must be inside a filled polygon
    assert.strictEqual(pointInAnyPolygon([6, 6], result.filledPolygons), true);
  });

  it("generates orthogonal thermal-relief spokes around same-net pads while carving the unbridged moat", () => {
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (net 0 "")
      (net 1 "GND")
      (gr_rect (start 0 0) (end 40 40) (layer "Edge.Cuts"))
      (footprint "Test:GndPad" (layer "F.Cu") (at 20 20)
        (property "Reference" "J1") (property "Value" "GND_CONN")
        (pad "1" smd rect (at 0 0) (size 2.0 2.0) (layers "F.Cu") (net 1 "GND"))
      )
      (zone (net 1) (net_name "GND") (layer "F.Cu")
        (connect_pads (clearance 0.25))
        (polygon (pts (xy 2 2) (xy 38 2) (xy 38 38) (xy 2 38)))
      )
    )`);

    const result = pourKiCadZone(board, board.zones[0]!, {
      thermalGapMm: 0.4,
      thermalBridgeWidthMm: 0.6,
    });

    assert.strictEqual(result.thermalSpokeCount, 4);
    assert(result.filledPolygons.length > 0);

    // Diagonal moat corners (outside 0.6 mm wide bridges, inside 0.4 mm gap around 2x2 pad) must be carved out
    assert.strictEqual(pointInAnyPolygon([21.2, 21.2], result.filledPolygons), false);
    assert.strictEqual(pointInAnyPolygon([18.8, 21.2], result.filledPolygons), false);
    assert.strictEqual(pointInAnyPolygon([21.2, 18.8], result.filledPolygons), false);
    assert.strictEqual(pointInAnyPolygon([18.8, 18.8], result.filledPolygons), false);

    // All 4 orthogonal bridges (N/S/E/W) must connect into the pour
    assert.strictEqual(pointInAnyPolygon([20, 21.2], result.filledPolygons), true);
    assert.strictEqual(pointInAnyPolygon([20, 18.8], result.filledPolygons), true);
    assert.strictEqual(pointInAnyPolygon([21.2, 20], result.filledPolygons), true);
    assert.strictEqual(pointInAnyPolygon([18.8, 20], result.filledPolygons), true);
  });

  it("removes disconnected copper islands by default and preserves them when keepIslands is true", () => {
    const board: KiCadBoard = {
      kind: "kicad_pcb",
      version: "20240108",
      generator: "test",
      layers: [
        { id: 0, name: "F.Cu", type: "signal" },
        { id: 31, name: "B.Cu", type: "signal" },
        { id: 44, name: "Edge.Cuts", type: "user" },
      ],
      stackup: [],
      nets: [
        { id: 0, name: "" },
        { id: 1, name: "GND" },
        { id: 2, name: "SIG" },
      ],
      footprints: [
        {
          libId: "Test:Anchor",
          refDes: "J1",
          value: "GND",
          layer: "F.Cu",
          at: [10, 15],
          rotation: 0,
          pads: [
            {
              number: "1",
              padType: "smd",
              shape: "circle",
              at: [0, 0],
              boardPos: [10, 15],
              rotation: 0,
              size: [1.6, 1.6],
              drill: 0,
              layers: ["F.Cu"],
              netId: 1,
              netName: "GND",
            },
          ],
        },
      ],
      segments: [
        // Foreign-net trace completely bisecting the zone from y=0 to y=30 at x=25
        {
          start: [25, 0],
          end: [25, 30],
          width: 1.0,
          layer: "F.Cu",
          netId: 2,
          netName: "SIG",
        },
      ],
      arcs: [],
      vias: [],
      zones: [
        {
          netId: 1,
          netName: "GND",
          layer: "F.Cu",
          clearance: 0.3,
          vertices: [
            [2, 2],
            [38, 2],
            [38, 28],
            [2, 28],
          ],
        },
      ],
      outline: [
        [0, 0],
        [40, 0],
        [40, 30],
        [0, 30],
      ],
      diagnostics: [],
    };

    const pruned = pourKiCadZone(board, board.zones[0]!, { keepIslands: false });
    assert(pruned.removedIslandCount >= 1, `Expected >= 1 removed island, got ${pruned.removedIslandCount}`);
    // Left region (with GND pad) stays poured; right disconnected island (x=32, y=15) is removed
    assert.strictEqual(pointInAnyPolygon([6, 15], pruned.filledPolygons), true);
    assert.strictEqual(pointInAnyPolygon([32, 15], pruned.filledPolygons), false);

    const kept = pourKiCadZone(board, board.zones[0]!, { keepIslands: true });
    assert.strictEqual(kept.removedIslandCount, 0);
    assert.strictEqual(pointInAnyPolygon([6, 15], kept.filledPolygons), true);
    assert.strictEqual(pointInAnyPolygon([32, 15], kept.filledPolygons), true);
    assert(kept.filledAreaMm2 > pruned.filledAreaMm2);
  });

  it("clips to board outline and handles rotated pads, vias, arcs, and solid zone_connect", () => {
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (net 0 "")
      (net 1 "GND")
      (net 2 "SIG")
      (gr_rect (start 5 5) (end 35 25) (layer "Edge.Cuts"))
      (footprint "Test:Rotated" (layer "F.Cu") (at 15 15 90)
        (property "Reference" "U1") (property "Value" "ROT")
        (pad "1" smd rect (at 0 0) (size 4.0 1.2) (layers "F.Cu") (net 2 "SIG"))
        (pad "2" smd oval (at 0 -8) (size 1.6 1.6) (zone_connect 2) (layers "F.Cu") (net 1 "GND"))
      )
      (via (at 28 15) (size 1.2) (drill 0.6) (layers "F.Cu" "B.Cu") (net 2))
      (arc (start 22 8) (mid 24 10) (end 22 12) (width 0.6) (layer "F.Cu") (net 2))
      (zone (net 1) (net_name "GND") (layer "F.Cu")
        (connect_pads (clearance 0.25))
        (polygon (pts (xy 0 0) (xy 40 0) (xy 40 30) (xy 0 30)))
      )
    )`);

    const clipped = pourKiCadZone(board, board.zones[0]!);
    // Zone extends to (0..40, 0..30), but Edge.Cuts is (5..35, 5..25)
    assert.strictEqual(pointInAnyPolygon([2, 2], clipped.filledPolygons), false);
    assert.strictEqual(pointInAnyPolygon([8, 8], clipped.filledPolygons), true);

    // Rotated 90-deg pad at (15, 15) has size 4.0 along Y (board Y: 13..17) and 1.2 along X (14.4..15.6)
    assert.strictEqual(pointInAnyPolygon([15, 16.5], clipped.filledPolygons), false);
    // Foreign via at (28, 15) and arc mid at (24, 10) are carved out
    assert.strictEqual(pointInAnyPolygon([28, 15], clipped.filledPolygons), false);
    assert.strictEqual(pointInAnyPolygon([24, 10], clipped.filledPolygons), false);

    // Pad 2 has zone_connect 2 (solid) -> 0 thermal spokes, solid copper around it
    assert.strictEqual(clipped.thermalSpokeCount, 0);
    assert.strictEqual(pointInAnyPolygon([23, 15], clipped.filledPolygons), true);
  });
});

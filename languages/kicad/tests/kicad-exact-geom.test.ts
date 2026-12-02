// SPDX-License-Identifier: AGPL-3.0-or-later

import { exportPcbLayoutToStep } from "@modelscript/cad/ecad/pcb-step-export";
import {
  capsulePolygon2D,
  chamferPolygon2D,
  circlePolygon2D,
  clipPolygonConvex,
  ensureCcw,
  generateHatchedPolygons,
  offsetPolygon2D,
  pointInPolygon2D,
  polygonArea2D,
  roundedRectPolygon2D,
  signedPolygonArea2D,
  subtractRectsAndCirclesExact,
  type Poly2D,
} from "@modelscript/cad/ecad/polygon-bool";
import { parseStepAsWrlShapes } from "@modelscript/cad/ecad/vrml-loader";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { kicadBoardToPcbLayout } from "../src/cad-bridge.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";
import type { KiCadBoard, KiCadZone } from "../src/types.js";
import { pourBoardCopperZones, pourKiCadZone } from "../src/zone-fill.js";

function pointInAnyPolygon(pt: readonly [number, number], polys: readonly (readonly [number, number][])[]): boolean {
  return polys.some((poly) => pointInPolygon2D(pt, poly));
}

function assertValidUnitNormals(normals: Float32Array): void {
  for (let i = 0; i < normals.length; i += 3) {
    const len = Math.hypot(normals[i]!, normals[i + 1]!, normals[i + 2]!);
    assert.ok(Math.abs(len - 1) < 1e-4, `Expected unit normal, got length ${len}`);
  }
}

function meshBounds(verts: Float32Array): {
  minX: number;
  maxX: number;
  minYDown: number;
  maxYDown: number;
  minZ: number;
  maxZ: number;
} {
  let minX = Infinity;
  let maxX = -Infinity;
  let minYDown = Infinity;
  let maxYDown = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < verts.length; i += 3) {
    const x = verts[i]!;
    const y = verts[i + 1]!;
    const z = verts[i + 2]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minYDown) minYDown = y;
    if (y > maxYDown) maxYDown = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return { minX, maxX, minYDown, maxYDown, minZ, maxZ };
}

describe("@modelscript/cad & @modelscript/kicad — Exact Polygon Booleans, Zone Priority/Hatching & Curved STEP B-Rep", () => {
  it("computes polygon areas, winding normalization, primitive builders, and Sutherland-Hodgman convex clipping", () => {
    const cwSquare: Poly2D = [
      [0, 0],
      [0, 10],
      [10, 10],
      [10, 0],
    ];
    assert.ok(signedPolygonArea2D(cwSquare) < 0);
    assert.strictEqual(polygonArea2D(cwSquare), 100);
    const ccw = ensureCcw(cwSquare);
    assert.ok(signedPolygonArea2D(ccw) > 0);

    const circle = circlePolygon2D(0, 0, 5, 64);
    assert.strictEqual(circle.length, 64);
    assert.ok(Math.abs(polygonArea2D(circle) - Math.PI * 25) < 0.2);

    const rrect = roundedRectPolygon2D(5, 5, 10, 6, 1.5, 0);
    assert.ok(pointInPolygon2D([5, 5], rrect));
    assert.strictEqual(pointInPolygon2D([0.05, 2.05], rrect), false); // rounded corner cut

    const cap = capsulePolygon2D([0, 0], [10, 0], 2, 16);
    assert.ok(Math.abs(polygonArea2D(cap) - (10 * 4 + Math.PI * 4)) < 0.25);

    const clipped = clipPolygonConvex(
      [
        [0, 0],
        [10, 0],
        [10, 10],
        [0, 10],
      ],
      [
        [4, 2],
        [12, 2],
        [12, 8],
        [4, 8],
      ],
    );
    assert.ok(Math.abs(polygonArea2D(clipped) - 36) < 1e-6);
  });

  it("offsets polygons outward/inward with miter-limit safety and chamfers corners cleanly", () => {
    const sq: Poly2D = [
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
    ];
    const expanded = offsetPolygon2D(sq, 1.5);
    assert.ok(Math.abs(polygonArea2D(expanded) - 13 * 13) < 1e-6);

    const shrunk = offsetPolygon2D(sq, -1.5);
    assert.ok(Math.abs(polygonArea2D(shrunk) - 7 * 7) < 1e-6);

    // Sharp needle triangle tests miter-limit bevel safety (never explodes to infinity)
    const needle: Poly2D = [
      [0, 0],
      [20, 0.2],
      [0, 0.4],
    ];
    const needleOffset = offsetPolygon2D(needle, 1.0);
    assert.ok(needleOffset.length >= 4);
    for (const [x, y] of needleOffset) {
      assert.ok(Number.isFinite(x) && Number.isFinite(y));
      assert.ok(Math.abs(x) < 30 && Math.abs(y) < 10, `Miter exploded to (${x}, ${y})`);
    }

    const chamfered = chamferPolygon2D(sq, 1.0);
    assert.strictEqual(chamfered.length, 8);
    // 100 - 4 * (0.5 * 1 * 1) = 98
    assert.ok(Math.abs(polygonArea2D(chamfered) - 98) < 1e-6);
    assert.strictEqual(pointInPolygon2D([0.2, 0.2], chamfered), false);
    assert.strictEqual(pointInPolygon2D([5, 5], chamfered), true);
  });

  it("subtracts rectangular and circular holes exactly via scanline-slab clipping without grid aliasing", () => {
    const outer: Poly2D = [
      [0, 0],
      [20, 0],
      [20, 20],
      [0, 20],
    ];
    const pieces = subtractRectsAndCirclesExact(outer, [
      {
        kind: "poly",
        vertices: [
          [2, 2],
          [6, 2],
          [6, 6],
          [2, 6],
        ],
      },
      { kind: "circle", cx: 14, cy: 14, r: 3 },
    ]);

    assert.ok(pieces.length >= 3);
    const circleArea = polygonArea2D(circlePolygon2D(14, 14, 3, 32));
    const expectedArea = 400 - 16 - circleArea;
    const totalArea = pieces.reduce((sum, p) => sum + polygonArea2D(p), 0);
    assert.ok(Math.abs(totalArea - expectedArea) < 1e-6, `Expected exact area ${expectedArea}, got ${totalArea}`);

    // Inside holes must be outside all output simple polygons
    assert.strictEqual(pointInAnyPolygon([4, 4], pieces), false);
    assert.strictEqual(pointInAnyPolygon([14, 14], pieces), false);
    // Inside surviving copper must be inside exactly one piece
    assert.strictEqual(pointInAnyPolygon([1, 1], pieces), true);
    assert.strictEqual(pointInAnyPolygon([10, 10], pieces), true);
  });

  it("generates rotated hatched strip polygons clipped cleanly against convex and concave contours", () => {
    const uShape: Poly2D = [
      [0, 0],
      [20, 0],
      [20, 20],
      [14, 20],
      [14, 6],
      [6, 6],
      [6, 20],
      [0, 20],
    ];
    // Horizontal strips: pitch 4mm, width 2mm -> 50% fill
    const hStrips = generateHatchedPolygons(uShape, 4, 2, 0);
    assert.ok(hStrips.length > 0);
    // Strip at y=16 crosses both arms of the U-shape -> must NOT bridge across the middle gap [6..14, 16]
    assert.strictEqual(pointInAnyPolygon([10, 16], hStrips), false);
    assert.strictEqual(pointInAnyPolygon([3, 16], hStrips), true);
    assert.strictEqual(pointInAnyPolygon([17, 16], hStrips), true);

    const rect: Poly2D = [
      [0, 0],
      [20, 0],
      [20, 20],
      [0, 20],
    ];
    const diagStrips = generateHatchedPolygons(rect, 2, 1, 45);
    assert.ok(diagStrips.length >= 5);
    const diagArea = diagStrips.reduce((s, p) => s + polygonArea2D(p), 0);
    // 50% duty cycle on 400 mm^2 should be ~200 mm^2
    assert.ok(Math.abs(diagArea - 200) < 25, `Expected ~200 mm^2 hatched area, got ${diagArea}`);
  });

  it("enforces zone priority carving, corner chamfering, and hatched fills in pourBoardCopperZones", () => {
    const highPriorityZone: KiCadZone & { priority?: number } = {
      netId: 2,
      netName: "PWR_5V",
      layer: "F.Cu",
      clearance: 0.4,
      priority: 10,
      vertices: [
        [12, 10],
        [24, 10],
        [24, 20],
        [12, 20],
      ],
    };
    const lowPriorityZone: KiCadZone & { priority?: number } = {
      netId: 1,
      netName: "GND",
      layer: "F.Cu",
      clearance: 0.4,
      priority: 0,
      vertices: [
        [2, 2],
        [38, 2],
        [38, 28],
        [2, 28],
      ],
    };

    const board: KiCadBoard = {
      kind: "kicad_pcb",
      version: "20240108",
      generator: "test",
      layers: [
        { id: 0, name: "F.Cu", type: "signal" },
        { id: 44, name: "Edge.Cuts", type: "user" },
      ],
      stackup: [],
      nets: [
        { id: 0, name: "" },
        { id: 1, name: "GND" },
        { id: 2, name: "PWR_5V" },
      ],
      footprints: [],
      segments: [],
      arcs: [],
      vias: [],
      // Put lower-priority zone first in array to verify priority sorting works regardless of declaration order
      zones: [lowPriorityZone, highPriorityZone],
      outline: [
        [0, 0],
        [40, 0],
        [40, 30],
        [0, 30],
      ],
      diagnostics: [],
    };

    const pouredPriority = pourBoardCopperZones(board, { respectPriorities: true });
    const gndPolys = pouredPriority.zones[0]!.filledPolygons!.map((fp) => fp.vertices);
    const pwrPolys = pouredPriority.zones[1]!.filledPolygons!.map((fp) => fp.vertices);

    assert.ok(pwrPolys.length > 0);
    assert.ok(gndPolys.length > 0);
    // Inside high-priority PWR_5V zone (18, 15): PWR_5V owns copper, GND is carved out!
    assert.strictEqual(pointInAnyPolygon([18, 15], pwrPolys), true);
    assert.strictEqual(pointInAnyPolygon([18, 15], gndPolys), false);
    // Clearance gap around high-priority zone (11.8, 15) must also be carved from GND
    assert.strictEqual(pointInAnyPolygon([11.8, 15], gndPolys), false);
    // Outer region (5, 5) belongs to GND
    assert.strictEqual(pointInAnyPolygon([5, 5], gndPolys), true);

    // Corner chamfer + hatched fill on single zone
    const solidRes = pourKiCadZone(board, lowPriorityZone);
    const chamferedRes = pourKiCadZone(board, lowPriorityZone, { cornerChamferMm: 3.0 });
    assert.strictEqual(pointInAnyPolygon([2.5, 2.5], solidRes.filledPolygons), true);
    assert.strictEqual(pointInAnyPolygon([2.5, 2.5], chamferedRes.filledPolygons), false);
    assert.ok(chamferedRes.filledAreaMm2 < solidRes.filledAreaMm2 - 10);

    const hatchedRes = pourKiCadZone(board, lowPriorityZone, {
      hatchPitchMm: 2.0,
      hatchWidthMm: 1.0,
      hatchAngleDeg: 0,
    });
    assert.ok(hatchedRes.filledPolygons.length >= 10);
    assert.ok(hatchedRes.filledAreaMm2 < solidRes.filledAreaMm2 * 0.65);
  });

  it("tessellates CYLINDRICAL, CONICAL, SPHERICAL, TOROIDAL, and B_SPLINE_SURFACE_WITH_KNOTS STEP surfaces", () => {
    // 1. CYLINDRICAL_SURFACE with loop CARTESIAN_POINTs determining zMin..zMax (-2..6) and radius 3
    const stepCylinder = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('Cylinder'),'2;1');
ENDSEC;
DATA;
#1 = CARTESIAN_POINT('', (0.0, 0.0, -2.0));
#2 = DIRECTION('', (0.0, 0.0, 1.0));
#3 = DIRECTION('', (1.0, 0.0, 0.0));
#4 = AXIS2_PLACEMENT_3D('', #1, #2, #3);
#5 = CYLINDRICAL_SURFACE('', #4, 3.0);
#10 = CARTESIAN_POINT('', (3.0, 0.0, -2.0));
#11 = CARTESIAN_POINT('', (3.0, 0.0, 6.0));
#12 = VERTEX_POINT('', #10);
#13 = VERTEX_POINT('', #11);
#14 = EDGE_CURVE('', #12, #13, $, .T.);
#15 = ORIENTED_EDGE('', *, *, #14, .T.);
#16 = EDGE_LOOP('', (#15));
#17 = FACE_OUTER_BOUND('', #16, .T.);
#18 = ADVANCED_FACE('', (#17), #5, .T.);
ENDSEC;
END-ISO-10303-21;`;
    const cylShapes = parseStepAsWrlShapes(stepCylinder);
    assert.strictEqual(cylShapes.length, 1);
    const cyl = cylShapes[0]!;
    // Smooth wall + top/bottom caps: far more than 12 box triangles (36 indices)
    assert.ok(cyl.indices.length > 100, `Expected smooth cylinder mesh, got ${cyl.indices.length} indices`);
    assertValidUnitNormals(cyl.normals);
    const cylBox = meshBounds(cyl.verticesMm);
    assert.ok(Math.abs(cylBox.minX - -3) < 0.05 && Math.abs(cylBox.maxX - 3) < 0.05);
    assert.ok(Math.abs(cylBox.minYDown - -3) < 0.05 && Math.abs(cylBox.maxYDown - 3) < 0.05);
    assert.ok(Math.abs(cylBox.minZ - -2) < 1e-4 && Math.abs(cylBox.maxZ - 6) < 1e-4);

    // 2. CONICAL_SURFACE (radius 4 at z=0, semiAngle 0.25 rad, z in [0, 4])
    const stepCone = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('Cone'),'2;1');
ENDSEC;
DATA;
#1 = CARTESIAN_POINT('', (0.0, 0.0, 0.0));
#2 = DIRECTION('', (0.0, 0.0, 1.0));
#3 = DIRECTION('', (1.0, 0.0, 0.0));
#4 = AXIS2_PLACEMENT_3D('', #1, #2, #3);
#5 = CONICAL_SURFACE('', #4, 4.0, -0.25);
#10 = CARTESIAN_POINT('', (4.0, 0.0, 0.0));
#11 = CARTESIAN_POINT('', (2.978, 0.0, 4.0));
#12 = VERTEX_POINT('', #10);
#13 = VERTEX_POINT('', #11);
#14 = EDGE_CURVE('', #12, #13, $, .T.);
#15 = ORIENTED_EDGE('', *, *, #14, .T.);
#16 = EDGE_LOOP('', (#15));
#17 = FACE_OUTER_BOUND('', #16, .T.);
#18 = ADVANCED_FACE('', (#17), #5, .T.);
ENDSEC;
END-ISO-10303-21;`;
    const coneShapes = parseStepAsWrlShapes(stepCone);
    assert.strictEqual(coneShapes.length, 1);
    const cone = coneShapes[0]!;
    assert.ok(cone.indices.length > 100);
    assertValidUnitNormals(cone.normals);
    const coneBox = meshBounds(cone.verticesMm);
    assert.ok(Math.abs(coneBox.minX - -4) < 0.05 && Math.abs(coneBox.maxX - 4) < 0.05);
    assert.ok(Math.abs(coneBox.minZ - 0) < 1e-4 && Math.abs(coneBox.maxZ - 4) < 1e-4);

    // 3. SPHERICAL_SURFACE (center [1, -2, 3], radius 5)
    const stepSphere = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('Sphere'),'2;1');
ENDSEC;
DATA;
#1 = CARTESIAN_POINT('', (1.0, -2.0, 3.0));
#2 = DIRECTION('', (0.0, 0.0, 1.0));
#3 = DIRECTION('', (1.0, 0.0, 0.0));
#4 = AXIS2_PLACEMENT_3D('', #1, #2, #3);
#5 = SPHERICAL_SURFACE('', #4, 5.0);
#18 = ADVANCED_FACE('', (), #5, .T.);
ENDSEC;
END-ISO-10303-21;`;
    const sphShapes = parseStepAsWrlShapes(stepSphere);
    assert.strictEqual(sphShapes.length, 1);
    const sph = sphShapes[0]!;
    assert.ok(sph.indices.length > 300);
    assertValidUnitNormals(sph.normals);
    const sphBox = meshBounds(sph.verticesMm);
    assert.ok(Math.abs(sphBox.minX - -4) < 0.1 && Math.abs(sphBox.maxX - 6) < 0.1);
    assert.ok(Math.abs(sphBox.minYDown - -3) < 0.1 && Math.abs(sphBox.maxYDown - 7) < 0.1);
    assert.ok(Math.abs(sphBox.minZ - -2) < 0.1 && Math.abs(sphBox.maxZ - 8) < 0.1);

    // 4. TOROIDAL_SURFACE (majorRadius 6, minorRadius 1.5)
    const stepTorus = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('Torus'),'2;1');
ENDSEC;
DATA;
#1 = CARTESIAN_POINT('', (0.0, 0.0, 0.0));
#2 = DIRECTION('', (0.0, 0.0, 1.0));
#3 = DIRECTION('', (1.0, 0.0, 0.0));
#4 = AXIS2_PLACEMENT_3D('', #1, #2, #3);
#5 = TOROIDAL_SURFACE('', #4, 6.0, 1.5);
#18 = ADVANCED_FACE('', (), #5, .T.);
ENDSEC;
END-ISO-10303-21;`;
    const torShapes = parseStepAsWrlShapes(stepTorus);
    assert.strictEqual(torShapes.length, 1);
    const tor = torShapes[0]!;
    assert.ok(tor.indices.length > 500);
    assertValidUnitNormals(tor.normals);
    const torBox = meshBounds(tor.verticesMm);
    assert.ok(Math.abs(torBox.minX - -7.5) < 0.1 && Math.abs(torBox.maxX - 7.5) < 0.1);
    assert.ok(Math.abs(torBox.minZ - -1.5) < 0.1 && Math.abs(torBox.maxZ - 1.5) < 0.1);

    // 5. B_SPLINE_SURFACE_WITH_KNOTS (3x3 quadratic Bezier patch with raised center)
    const stepBSpline = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('BSpline'),'2;1');
ENDSEC;
DATA;
#1 = CARTESIAN_POINT('', (0.0, 0.0, 0.0));
#2 = CARTESIAN_POINT('', (2.0, 0.0, 0.0));
#3 = CARTESIAN_POINT('', (4.0, 0.0, 0.0));
#4 = CARTESIAN_POINT('', (0.0, 2.0, 0.0));
#5 = CARTESIAN_POINT('', (2.0, 2.0, 4.0));
#6 = CARTESIAN_POINT('', (4.0, 2.0, 0.0));
#7 = CARTESIAN_POINT('', (0.0, 4.0, 0.0));
#8 = CARTESIAN_POINT('', (2.0, 4.0, 0.0));
#9 = CARTESIAN_POINT('', (4.0, 4.0, 0.0));
#20 = B_SPLINE_SURFACE_WITH_KNOTS('', 2, 2, ((#1,#2,#3),(#4,#5,#6),(#7,#8,#9)), .UNSPECIFIED., .F., .F., .F., (3,3), (3,3), (0.0,1.0), (0.0,1.0), .UNSPECIFIED.);
#30 = ADVANCED_FACE('', (), #20, .T.);
ENDSEC;
END-ISO-10303-21;`;
    const bsShapes = parseStepAsWrlShapes(stepBSpline);
    assert.strictEqual(bsShapes.length, 1);
    const bs = bsShapes[0]!;
    assert.strictEqual(bs.indices.length, 16 * 16 * 2 * 3);
    assertValidUnitNormals(bs.normals);
    const bsBox = meshBounds(bs.verticesMm);
    assert.ok(Math.abs(bsBox.minX - 0) < 1e-4 && Math.abs(bsBox.maxX - 4) < 1e-4);
    // Center control point (2,2,4) raises midpoint Z to 1.0 (0.5*0.5*4 = 1.0)
    assert.ok(bsBox.minZ >= -1e-6 && Math.abs(bsBox.maxZ - 1.0) < 0.05);
  });

  it("exports PCBLayout to ISO-10303-21 STEP B-Rep and round-trips cleanly through parseStepAsWrlShapes", () => {
    const board = parseKiCadBoard(`(kicad_pcb (version 20240108) (generator "pcbnew")
      (general (thickness 1.6))
      (layers
        (0 "F.Cu" signal)
        (31 "B.Cu" signal)
        (44 "Edge.Cuts" user)
      )
      (net 0 "")
      (net 1 "VCC")
      (gr_rect (start 0 0) (end 50 30) (layer "Edge.Cuts") (width 0.1))
      (footprint "Resistor_SMD:R_0805_2012Metric" (layer "F.Cu") (at 15 10 0)
        (property "Reference" "R1") (property "Value" "10k")
        (pad "1" smd rect (at -0.95 0) (size 0.9 1.3) (layers "F.Cu") (net 1 "VCC"))
        (pad "2" smd rect (at 0.95 0) (size 0.9 1.3) (layers "F.Cu") (net 1 "VCC"))
      )
      (footprint "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm" (layer "F.Cu") (at 35 20 90)
        (property "Reference" "U1") (property "Value" "LM358")
        (pad "1" smd rect (at -2.4 0) (size 1.2 0.6) (layers "F.Cu") (net 1 "VCC"))
      )
    )`);

    const layout = kicadBoardToPcbLayout(board);
    const stepText = exportPcbLayoutToStep(layout, { boardName: "AmpBoard", thicknessMm: 1.6 });

    assert.ok(stepText.startsWith("ISO-10303-21;"));
    assert.ok(stepText.includes("MANIFOLD_SOLID_BREP('AmpBoard_Substrate'"));
    assert.ok(stepText.includes("MANIFOLD_SOLID_BREP('Comp_R1'"));
    assert.ok(stepText.includes("MANIFOLD_SOLID_BREP('Comp_U1'"));
    assert.ok(stepText.includes("CLOSED_SHELL("));
    assert.ok(stepText.includes("ADVANCED_FACE("));
    assert.ok(stepText.trimEnd().endsWith("END-ISO-10303-21;"));

    const roundTripped = parseStepAsWrlShapes(stepText);
    // Board green shape + dark component body shape
    assert.strictEqual(roundTripped.length, 2);

    const allVerts: number[] = [];
    for (const s of roundTripped) {
      assert.ok(s.indices.length >= 36);
      assertValidUnitNormals(s.normals);
      for (let i = 0; i < s.verticesMm.length; i++) {
        allVerts.push(s.verticesMm[i]!);
      }
    }
    const overall = meshBounds(new Float32Array(allVerts));
    // Board outline [0..50] x [0..30], z starts at 0 (board) and rises above 1.6 for SOIC-8 (1.75mm -> 3.35mm)
    assert.ok(Math.abs(overall.minX - 0) < 1e-4 && Math.abs(overall.maxX - 50) < 1e-4);
    assert.ok(Math.abs(overall.minYDown - 0) < 1e-4 && Math.abs(overall.maxYDown - 30) < 1e-4);
    assert.ok(Math.abs(overall.minZ - 0) < 1e-4 && overall.maxZ > 3.0);
  });
});

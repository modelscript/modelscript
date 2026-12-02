// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PCBLayout } from "../src/ecad/gerber.js";
import type { NetlistGraph } from "../src/ecad/netlist.js";
import { generateHatchedPolygons } from "../src/ecad/polygon-bool.js";
import {
  evaluateMultiBoardAssembly,
  runRigidFlexDrc,
  type MultiBoardMate,
  type RigidFlexSpec,
} from "../src/ecad/rigid-flex.js";

function emptyNetlist(): NetlistGraph {
  return {
    nets: [],
    components: [],
    totalPins: 0,
    totalConnections: 0,
  };
}

function makeBaseLayout(overrides?: Partial<PCBLayout>): PCBLayout {
  return {
    traces: [],
    pads: [],
    vias: [],
    outline: {
      vertices: [
        [0, 0],
        [60, 0],
        [60, 20],
        [0, 20],
      ],
    },
    netlist: emptyNetlist(),
    ...overrides,
  };
}

function makeBaseSpec(overrides?: Partial<RigidFlexSpec>): RigidFlexSpec {
  return {
    zones: [
      {
        id: "rigid-left",
        kind: "rigid",
        vertices: [
          [0, 0],
          [20, 0],
          [20, 20],
          [0, 20],
        ],
        thicknessMm: 1.6,
        layers: ["TopCopper", "BottomCopper"],
        material: "FR4",
      },
      {
        id: "flex-bridge",
        kind: "flex",
        vertices: [
          [20, 0],
          [40, 0],
          [40, 20],
          [20, 20],
        ],
        thicknessMm: 0.2,
        layers: ["TopCopper"],
        material: "Polyimide",
      },
      {
        id: "rigid-right",
        kind: "rigid",
        vertices: [
          [40, 0],
          [60, 0],
          [60, 20],
          [40, 20],
        ],
        thicknessMm: 1.6,
        layers: ["TopCopper", "BottomCopper"],
        material: "FR4",
      },
    ],
    bendRegions: [
      {
        id: "bend-1",
        vertices: [
          [25, 0],
          [35, 0],
          [35, 20],
          [25, 20],
        ],
        bendRadiusMm: 2.0, // >= 6 * 0.2 = 1.2 mm static IPC-2223 minimum
        bendAngleDeg: 90,
        dynamicFlex: false,
        clearanceMm: 0.5,
      },
    ],
    ...overrides,
  };
}

describe("Rigid-Flex DRC & Multi-Board Assembly", () => {
  it("passes a clean rigid-flex layout with hatched flex pour and transition teardrops", () => {
    const hatchedStrips = generateHatchedPolygons(
      [
        [21, 2],
        [39, 2],
        [39, 18],
        [21, 18],
      ],
      2.0,
      0.8,
      45,
    );
    assert.ok(hatchedStrips.length >= 4, "Expected multiple hatched strips");

    const layout = makeBaseLayout({
      vias: [{ center: [10, 10], drill: 0.3, annularRing: 0.15, net: "GND" }],
      pads: [
        {
          center: [8, 10],
          shape: "rect",
          width: 1.2,
          height: 0.8,
          drill: 0,
          layer: "TopCopper",
          net: "SIG1",
          component: "R1",
        },
        {
          center: [52, 10],
          shape: "rect",
          width: 1.2,
          height: 0.8,
          drill: 0,
          layer: "TopCopper",
          net: "SIG1",
          component: "R2",
        },
      ],
      traces: [
        {
          start: [8, 10],
          end: [52, 10],
          width: 0.25,
          layer: "TopCopper",
          net: "SIG1",
        },
      ],
      zones: [
        {
          net: "GND",
          layer: "TopCopper",
          vertices: [
            [21, 2],
            [39, 2],
            [39, 18],
            [21, 18],
          ],
          filledPolygons: hatchedStrips,
        },
      ],
      graphicPolys: [
        // Transition teardrop at x=20 boundary
        {
          layer: "TopCopper",
          filled: true,
          vertices: [
            [19.2, 9.4],
            [20.6, 9.8],
            [20.6, 10.2],
            [19.2, 10.6],
          ],
        },
        // Transition teardrop at x=40 boundary
        {
          layer: "TopCopper",
          filled: true,
          vertices: [
            [39.4, 9.8],
            [40.8, 9.4],
            [40.8, 10.6],
            [39.4, 10.2],
          ],
        },
      ],
    });

    const result = runRigidFlexDrc(layout, makeBaseSpec());
    assert.equal(result.passed, true);
    assert.equal(result.violations.length, 0);
  });

  it("flags via-in-bend-zone inside bend region and clearance margin", () => {
    const layout = makeBaseLayout({
      vias: [
        { center: [30, 10], drill: 0.3, annularRing: 0.15, net: "SIG" }, // directly inside [25..35]
        { center: [24.7, 10], drill: 0.3, annularRing: 0.15, net: "GND" }, // inside 0.5mm clearance
      ],
    });

    const result = runRigidFlexDrc(layout, makeBaseSpec());
    assert.equal(result.passed, false);
    assert.equal(result.violations.length, 2);
    for (const v of result.violations) {
      assert.equal(v.rule, "via-in-bend-zone");
      assert.equal(v.severity, "error");
    }
  });

  it("flags smd-pad-in-bend-zone while ignoring through-hole pads", () => {
    const layout = makeBaseLayout({
      pads: [
        {
          center: [30, 10],
          shape: "rect",
          width: 1.0,
          height: 0.6,
          drill: 0,
          layer: "TopCopper",
          net: "SIG",
          component: "C1",
        },
        {
          center: [32, 10],
          shape: "circle",
          width: 1.6,
          height: 1.6,
          drill: 0.8, // through-hole, not SMD
          layer: "TopCopper",
          net: "GND",
          component: "J1",
        },
      ],
    });

    const result = runRigidFlexDrc(layout, makeBaseSpec());
    assert.equal(result.passed, false);
    assert.equal(result.violations.length, 1);
    assert.equal(result.violations[0]?.rule, "smd-pad-in-bend-zone");
    assert.equal(result.violations[0]?.severity, "error");
    assert.equal(result.violations[0]?.objectId, "C1");
  });

  it("flags min-bend-radius for static (<6x) and dynamic (<12x) flex", () => {
    const specStaticViolation = makeBaseSpec({
      bendRegions: [
        {
          id: "bend-tight",
          vertices: [
            [25, 0],
            [35, 0],
            [35, 20],
            [25, 20],
          ],
          bendRadiusMm: 0.8, // < 6 * 0.2 = 1.2 mm
          bendAngleDeg: 90,
          dynamicFlex: false,
        },
      ],
    });
    const resStatic = runRigidFlexDrc(makeBaseLayout(), specStaticViolation);
    assert.equal(resStatic.passed, false);
    assert.equal(resStatic.violations.length, 1);
    assert.equal(resStatic.violations[0]?.rule, "min-bend-radius");
    assert.equal(resStatic.violations[0]?.severity, "error");

    const specDynamicViolation = makeBaseSpec({
      bendRegions: [
        {
          id: "bend-dyn",
          vertices: [
            [25, 0],
            [35, 0],
            [35, 20],
            [25, 20],
          ],
          bendRadiusMm: 2.0, // >= 6 * 0.2, but < 12 * 0.2 = 2.4 mm
          bendAngleDeg: 90,
          dynamicFlex: true,
        },
      ],
    });
    const resDynamic = runRigidFlexDrc(makeBaseLayout(), specDynamicViolation);
    assert.equal(resDynamic.passed, false);
    assert.equal(resDynamic.violations.length, 1);
    assert.equal(resDynamic.violations[0]?.rule, "min-bend-radius");
  });

  it("flags unhatched-pour-in-flex for solid copper zones overlapping flex", () => {
    const layout = makeBaseLayout({
      zones: [
        {
          net: "GND",
          layer: "TopCopper",
          vertices: [
            [21, 1],
            [39, 1],
            [39, 19],
            [21, 19],
          ],
        },
      ],
    });

    const result = runRigidFlexDrc(layout, makeBaseSpec());
    assert.equal(result.violations.length, 1);
    assert.equal(result.violations[0]?.rule, "unhatched-pour-in-flex");
    assert.equal(result.violations[0]?.severity, "warning");
  });

  it("flags missing-transition-teardrop when trace crosses rigid-flex boundary without teardrop", () => {
    const layout = makeBaseLayout({
      traces: [
        {
          start: [10, 10],
          end: [30, 10],
          width: 0.25,
          layer: "TopCopper",
          net: "CLK",
        },
      ],
    });

    const result = runRigidFlexDrc(layout, makeBaseSpec());
    assert.equal(result.violations.length, 1);
    assert.equal(result.violations[0]?.rule, "missing-transition-teardrop");
    assert.equal(result.violations[0]?.severity, "warning");
    assert.ok(Math.abs((result.violations[0]?.position[0] ?? 0) - 20) < 1e-4);

    // Can be disabled via enforceTransitionTeardrops: false
    const suppressed = runRigidFlexDrc(layout, makeBaseSpec({ enforceTransitionTeardrops: false }));
    assert.equal(suppressed.violations.length, 0);
  });

  it("detects all 5 rigid-flex DRC rules together", () => {
    const layout = makeBaseLayout({
      vias: [{ center: [30, 5], drill: 0.3, annularRing: 0.15, net: "VCC" }],
      pads: [
        {
          center: [30, 15],
          shape: "rect",
          width: 1.0,
          height: 0.8,
          drill: 0,
          layer: "TopCopper",
          net: "SIG",
          component: "U1",
        },
      ],
      traces: [
        {
          start: [10, 10],
          end: [30, 10],
          width: 0.2,
          layer: "TopCopper",
          net: "SIG",
        },
      ],
      zones: [
        {
          net: "GND",
          layer: "BottomCopper",
          vertices: [
            [20, 0],
            [40, 0],
            [40, 20],
            [20, 20],
          ],
        },
      ],
    });

    const spec = makeBaseSpec({
      bendRegions: [
        {
          id: "bend-all",
          vertices: [
            [25, 0],
            [35, 0],
            [35, 20],
            [25, 20],
          ],
          bendRadiusMm: 0.5,
          bendAngleDeg: 180,
          dynamicFlex: false,
        },
      ],
    });

    const result = runRigidFlexDrc(layout, spec);
    assert.equal(result.passed, false);
    const rules = new Set(result.violations.map((v) => v.rule));
    assert.deepEqual(
      rules,
      new Set([
        "via-in-bend-zone",
        "smd-pad-in-bend-zone",
        "min-bend-radius",
        "unhatched-pour-in-flex",
        "missing-transition-teardrop",
      ]),
    );
  });

  it("evaluates stacked aligned multi-board assembly as valid", () => {
    const mainBoard: MultiBoardMate = {
      boardId: "MAIN",
      layout: makeBaseLayout({
        outline: {
          vertices: [
            [0, 0],
            [80, 0],
            [80, 50],
            [0, 50],
          ],
        },
      }),
      offsetMm: [0, 0, 0],
      rotationDeg: [0, 0, 0],
      thicknessMm: 1.6,
      connectors: [
        {
          ref: "J_MEZZ",
          posMm: [40, 25],
          mateBoardId: "MEZZ",
          mateConnectorRef: "J_HDR",
        },
      ],
    };

    const mezzBoard: MultiBoardMate = {
      boardId: "MEZZ",
      layout: makeBaseLayout({
        outline: {
          vertices: [
            [0, 0],
            [40, 0],
            [40, 30],
            [0, 30],
          ],
        },
      }),
      offsetMm: [20, 10, 10], // stacked 10 mm above MAIN
      rotationDeg: [0, 0, 0],
      thicknessMm: 1.6,
      connectors: [
        {
          ref: "J_HDR",
          posMm: [20, 15], // world XY = (20+20, 10+15) = (40, 25)
          mateBoardId: "MAIN",
          mateConnectorRef: "J_MEZZ",
        },
      ],
    };

    const result = evaluateMultiBoardAssembly([mainBoard, mezzBoard]);
    assert.equal(result.valid, true);
    assert.equal(result.collisions.length, 0);
    assert.equal(result.connectorMates.length, 1);
    assert.equal(result.connectorMates[0]?.aligned, true);
    assert.ok((result.connectorMates[0]?.alignmentErrorMm ?? 1) < 1e-6);
    assert.deepEqual(result.boardBoundsMm["MAIN"], [0, 0, 0, 80, 50, 1.6]);
    assert.deepEqual(result.boardBoundsMm["MEZZ"], [20, 10, 10, 60, 40, 11.6]);
  });

  it("detects 3D AABB collisions between overlapping boards", () => {
    const boardA: MultiBoardMate = {
      boardId: "A",
      layout: makeBaseLayout({
        outline: {
          vertices: [
            [0, 0],
            [40, 0],
            [40, 40],
            [0, 40],
          ],
        },
      }),
      offsetMm: [0, 0, 0],
      rotationDeg: [0, 0, 0],
      thicknessMm: 1.6,
    };
    const boardB: MultiBoardMate = {
      boardId: "B",
      layout: makeBaseLayout({
        outline: {
          vertices: [
            [0, 0],
            [30, 0],
            [30, 30],
            [0, 30],
          ],
        },
      }),
      offsetMm: [10, 10, 0.8], // intersects A in Z=[0.8, 1.6] and XY=[10..40, 10..40]
      rotationDeg: [0, 0, 0],
      thicknessMm: 1.6,
    };

    const result = evaluateMultiBoardAssembly([boardA, boardB]);
    assert.equal(result.valid, false);
    assert.equal(result.collisions.length, 1);
    assert.equal(result.collisions[0]?.boardA, "A");
    assert.equal(result.collisions[0]?.boardB, "B");
    // 30 * 30 * 0.8 = 720 mm^3
    assert.ok(Math.abs((result.collisions[0]?.overlapMm3 ?? 0) - 720) < 1e-4);
  });

  it("detects misaligned mezzanine connectors and rotated daughterboard alignment", () => {
    const mainBoard: MultiBoardMate = {
      boardId: "MAIN",
      layout: makeBaseLayout({
        outline: {
          vertices: [
            [0, 0],
            [60, 0],
            [60, 40],
            [0, 40],
          ],
        },
      }),
      offsetMm: [0, 0, 0],
      rotationDeg: [0, 0, 0],
      thicknessMm: 1.6,
      connectors: [
        {
          ref: "J1",
          posMm: [30, 20],
          mateBoardId: "MEZZ",
          mateConnectorRef: "J2",
        },
      ],
    };

    const misalignedMezz: MultiBoardMate = {
      boardId: "MEZZ",
      layout: makeBaseLayout({
        outline: {
          vertices: [
            [0, 0],
            [30, 0],
            [30, 20],
            [0, 20],
          ],
        },
      }),
      offsetMm: [15, 10, 8],
      rotationDeg: [0, 0, 0],
      thicknessMm: 1.6,
      connectors: [
        {
          ref: "J2",
          posMm: [16.5, 10], // world XY = (31.5, 20) -> 1.5 mm misaligned
        },
      ],
    };

    const misalignedRes = evaluateMultiBoardAssembly([mainBoard, misalignedMezz]);
    assert.equal(misalignedRes.valid, false);
    assert.equal(misalignedRes.collisions.length, 0);
    assert.equal(misalignedRes.connectorMates.length, 1);
    assert.equal(misalignedRes.connectorMates[0]?.aligned, false);
    assert.ok(Math.abs((misalignedRes.connectorMates[0]?.alignmentErrorMm ?? 0) - 1.5) < 1e-6);

    // Orthogonal 90-degree daughter card whose edge connector meets CARRIER origin plane (z=0)
    const carrier: MultiBoardMate = {
      boardId: "CARRIER",
      layout: makeBaseLayout({
        outline: {
          vertices: [
            [0, 0],
            [60, 0],
            [60, 40],
            [0, 40],
          ],
        },
      }),
      offsetMm: [0, 0, 0],
      rotationDeg: [0, 0, 0],
      thicknessMm: 1.6,
      connectors: [
        {
          ref: "J_EDGE",
          posMm: [30, 20],
          mateBoardId: "DAUGHTER",
          mateConnectorRef: "P1",
        },
      ],
    };
    const daughter: MultiBoardMate = {
      boardId: "DAUGHTER",
      layout: makeBaseLayout({
        outline: {
          vertices: [
            [0, 0],
            [20, 0],
            [20, 25],
            [0, 25],
          ],
        },
      }),
      // Rotated -90 deg around X: local Y -> -worldZ (worldZ in [-25, 0], non-overlapping with CARRIER [0, 1.6])
      // and local (10, 0, 0) -> world (30, 20, 0)
      offsetMm: [20, 20, 0],
      rotationDeg: [-90, 0, 0],
      thicknessMm: 1.6,
      connectors: [
        {
          ref: "P1",
          posMm: [10, 0],
        },
      ],
    };

    const orthoAligned = evaluateMultiBoardAssembly([carrier, daughter]);
    assert.equal(orthoAligned.collisions.length, 0);
    assert.equal(orthoAligned.connectorMates[0]?.aligned, true);
    assert.ok((orthoAligned.connectorMates[0]?.alignmentErrorMm ?? 1) < 1e-6);
    assert.equal(orthoAligned.valid, true);

    const orthoMisaligned = evaluateMultiBoardAssembly([carrier, { ...daughter, offsetMm: [20, 20, -2.0] }]);
    assert.equal(orthoMisaligned.valid, false);
    assert.equal(orthoMisaligned.connectorMates[0]?.aligned, false);
    assert.ok(Math.abs((orthoMisaligned.connectorMates[0]?.alignmentErrorMm ?? 0) - 2.0) < 1e-6);
  });
});

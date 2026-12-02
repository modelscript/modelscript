// SPDX-License-Identifier: AGPL-3.0-or-later

import { generateManufacturingFiles, parseGerber } from "@modelscript/cad/ecad";
import assert from "node:assert";
import { describe, it } from "node:test";
import {
  evaluateKiCadDruCondition,
  parseKiCadDru,
  resolveKiCadDruConstraintsForContext,
  resolveKiCadDruPairwiseClearance,
  resolveKiCadDruRulesForContext,
} from "../src/project.js";

describe("@modelscript/kicad — Track E (.kicad_dru Full Expression Grammar & CAM-Grade Gerber X2 / Slotted Drills)", () => {
  it("evaluates numeric fields with units, AB.intersectsCourtyard(), and A/B.intersectsArea()", () => {
    // Numeric comparisons
    assert.strictEqual(evaluateKiCadDruCondition("A.Pin_Count >= 8", { pinCount: 8 }), true);
    assert.strictEqual(evaluateKiCadDruCondition("A.Pin_Count >= 8", { pinCount: 4 }), false);
    assert.strictEqual(
      evaluateKiCadDruCondition("A.Pin_Count < 16 && A.Thickness <= 1.6mm", { pinCount: 12, thicknessMm: 1.6 }),
      true,
    );
    assert.strictEqual(evaluateKiCadDruCondition("A.Width < 0.2mm", { widthMm: 0.15 }), true);
    assert.strictEqual(evaluateKiCadDruCondition("A.Width < 0.2mm", { widthMm: 0.25 }), false);
    assert.strictEqual(evaluateKiCadDruCondition("A.Orientation == 90", { orientationDeg: 90 }), true);
    assert.strictEqual(evaluateKiCadDruCondition("A.Orientation == 90deg", { orientationDeg: 90 }), true);
    assert.strictEqual(evaluateKiCadDruCondition("A.Orientation != 0", { orientationDeg: 90 }), true);
    assert.strictEqual(evaluateKiCadDruCondition("A.Orientation != 90", { orientationDeg: 0 }), true);
    assert.strictEqual(
      evaluateKiCadDruCondition(
        "A.Width < B.Width && B.Pin_Count > 4",
        { widthMm: 0.1 },
        { widthMm: 0.25, pinCount: 8 },
      ),
      true,
    );

    // Spatial: AB.intersectsCourtyard()
    assert.strictEqual(
      evaluateKiCadDruCondition(
        "AB.intersectsCourtyard()",
        { courtyardBbox: [0, 0, 10, 10] },
        { courtyardBbox: [5, 5, 15, 15] },
      ),
      true,
    );
    // Touching edge = non-negative area
    assert.strictEqual(
      evaluateKiCadDruCondition(
        "AB.intersectsCourtyard()",
        { courtyardBbox: [0, 0, 10, 10] },
        { courtyardBbox: [10, 0, 20, 10] },
      ),
      true,
    );
    // Disjoint courtyards
    assert.strictEqual(
      evaluateKiCadDruCondition(
        "AB.intersectsCourtyard()",
        { courtyardBbox: [0, 0, 10, 10] },
        { courtyardBbox: [11, 0, 20, 10] },
      ),
      false,
    );
    // Missing ctxB or courtyardBbox
    assert.strictEqual(evaluateKiCadDruCondition("AB.intersectsCourtyard()", { courtyardBbox: [0, 0, 10, 10] }), false);

    // Spatial: A.intersectsArea / B.intersectsArea
    assert.strictEqual(
      evaluateKiCadDruCondition(
        "A.intersectsArea('KEEP_*') && B.intersectsArea('BGA_FANOUT')",
        { intersectsAreas: ["KEEP_RF"] },
        { areas: ["BGA_FANOUT"] },
      ),
      true,
    );
    assert.strictEqual(
      evaluateKiCadDruCondition("A.intersectsArea('PWR_ZONE')", { intersectsAreas: ["SIG_ZONE"] }),
      false,
    );
  });

  it("parses (priority <n>), (constraint disallow ...), and extended constraints with priority override", () => {
    const dru = parseKiCadDru(`(version 1)
      (rule "Base Rules"
        (priority 1)
        (constraint clearance (min 0.3mm))
        (constraint track_width (min 0.25mm))
        (constraint hole_clearance (min 0.4mm))
        (constraint hole_to_hole (min 0.5mm))
        (constraint edge_clearance (min 0.6mm))
        (constraint annular_width (min 0.15mm))
        (constraint silk_clearance (min 0.2mm))
        (constraint disallow vias tracks)
      )
      (rule "BGA Fine Pitch Override"
        (priority 10)
        (condition "A.intersectsArea('BGA') && A.Pin_Count >= 8")
        (constraint clearance (min 0.1mm))
        (constraint track_width (min 0.12mm))
        (constraint disallow vias)
      )
      (rule "High Voltage Hole Check"
        (priority 1)
        (condition "A.NetClass == 'HV'")
        (constraint hole_clearance (min 0.8mm))
        (constraint hole_to_hole (min 0.9mm))
        (constraint edge_clearance (min 1.2mm))
      )
    `);

    assert.strictEqual(dru.diagnostics.length, 0);
    assert.strictEqual(dru.rules.length, 3);
    assert.strictEqual(dru.rules[0]!.priority, 1);
    assert.deepStrictEqual(dru.rules[0]!.disallow, ["vias", "tracks"]);
    assert.strictEqual(dru.rules[1]!.priority, 10);
    assert.deepStrictEqual(dru.rules[1]!.disallow, ["vias"]);

    // Priority 10 overrides Priority 1 (even though 0.1mm < 0.3mm!)
    const bgaConstraints = resolveKiCadDruConstraintsForContext(dru, {
      intersectsAreas: ["BGA"],
      pinCount: 64,
    });
    assert.strictEqual(bgaConstraints.clearance, 0.1);
    assert.strictEqual(bgaConstraints.trackWidth, 0.12);
    // Unoverridden constraints from priority 1 still apply
    assert.strictEqual(bgaConstraints.holeClearance, 0.4);
    assert.strictEqual(bgaConstraints.holeToHole, 0.5);
    assert.strictEqual(bgaConstraints.edgeClearance, 0.6);
    assert.strictEqual(bgaConstraints.annularWidth, 0.15);
    assert.strictEqual(bgaConstraints.silkClearance, 0.2);
    // Higher priority disallow overrides lower priority disallow
    assert.deepStrictEqual(bgaConstraints.disallow, ["vias"]);
    assert(bgaConstraints.appliedRules.includes("Base Rules"));
    assert(bgaConstraints.appliedRules.includes("BGA Fine Pitch Override"));

    const bgaDesignRules = resolveKiCadDruRulesForContext(dru, {
      intersectsAreas: ["BGA"],
      pinCount: 64,
    });
    assert.strictEqual(bgaDesignRules.minClearance, 0.1);
    assert.strictEqual(bgaDesignRules.minTraceWidth, 0.12);
    assert.strictEqual(bgaDesignRules.boardEdgeClearance, 0.6);

    // Same priority (1 == 1) keeps strictest constraint
    const hvConstraints = resolveKiCadDruConstraintsForContext(dru, { netClass: "HV" });
    assert.strictEqual(hvConstraints.holeClearance, 0.8);
    assert.strictEqual(hvConstraints.holeToHole, 0.9);
    assert.strictEqual(hvConstraints.edgeClearance, 1.2);
    assert.deepStrictEqual(hvConstraints.disallow, ["vias", "tracks"]);

    // Pairwise priority override
    const pairRes = resolveKiCadDruPairwiseClearance(
      dru,
      { intersectsAreas: ["BGA"], pinCount: 16 },
      { netClass: "Default" },
      0.2,
    );
    assert.strictEqual(pairRes.clearanceMm, 0.1);
    assert.strictEqual(pairRes.ruleName, "BGA Fine Pitch Override");
  });

  it("emits Gerber X2 attributes, %AMROUNDRECT macro, %LPC negative plane polarity, and Excellon G85 slotted drills", () => {
    const files = generateManufacturingFiles({
      traces: [
        { start: [0, 0], end: [10, 0], width: 0.25, layer: "TopCopper", net: "VCC" },
        { start: [0, 5], end: [10, 5], width: 0.25, layer: "TopCopper", net: "GND" },
      ],
      pads: [
        {
          center: [10, 0],
          shape: "roundrect",
          width: 1.6,
          height: 0.8,
          chamferRatio: 0.25,
          drill: 0,
          layer: "TopCopper",
          net: "VCC",
          component: "U1",
        },
        {
          // Slotted drill via drillWidth / drillHeight
          center: [20, 10],
          shape: "oval",
          width: 3.0,
          height: 1.6,
          drill: 0.8,
          drillWidth: 2.0,
          drillHeight: 0.8,
          layer: "TopCopper",
          net: "GND",
          component: "J1",
        },
        {
          // Slotted drill via slotLength + slotAngle
          center: [30, 10],
          shape: "oval",
          width: 1.6,
          height: 3.2,
          drill: 0.8,
          slotLength: 2.4,
          slotAngle: 90,
          layer: "TopCopper",
          net: "VCC",
          component: "J1",
        },
        {
          // Normal round through-hole drill
          center: [40, 10],
          shape: "circle",
          width: 1.8,
          height: 1.8,
          drill: 1.0,
          layer: "TopCopper",
          net: "GND",
          component: "J1",
        },
      ],
      vias: [{ center: [5, 0], drill: 0.3, annularRing: 0.15, net: "VCC" }],
      outline: {
        vertices: [
          [0, 0],
          [50, 0],
          [50, 20],
          [0, 20],
        ],
      },
      negativePlaneLayers: ["InnerCopper1"],
      gerberX2: true,
      netlist: {
        totalPins: 4,
        totalConnections: 2,
        nets: [],
        components: [
          {
            name: "U1",
            pins: ["1"],
            placement: { footprint: "SOIC-8", x: 10, y: 0, angle: 0, layer: "TopCopper" },
          },
        ],
      },
    });

    const topCopper = files.find((f) => f.layer === "TopCopper")!.content;
    // Gerber X2 file & aperture & net attributes
    assert(topCopper.includes("%TF.GenerationSoftware,ModelScript,CAD,0.1*%"));
    assert(topCopper.includes("%TF.FileFunction,Copper,L1,Top*%"));
    assert(topCopper.includes("%TF.Part,Single*%"));
    assert(topCopper.includes("%TA.AperFunction,Conductor*%"));
    assert(topCopper.includes("%TA.AperFunction,SMDPad,CuDef*%"));
    assert(topCopper.includes("%TA.AperFunction,ComponentPad*%"));
    assert(topCopper.includes("%TA.AperFunction,ViaPad*%"));
    assert(topCopper.includes("%TO.N,VCC*%"));
    assert(topCopper.includes("%TO.N,GND*%"));
    assert(topCopper.includes("%AMROUNDRECT*"));

    // Verify parseGerber still parses TopCopper cleanly with X2 attributes present
    const parsedTop = parseGerber(topCopper, "TopCopper");
    assert.strictEqual(parsedTop.traces.length, 2);

    // Negative plane layer polarity toggle
    const innerPlane = files.find((f) => f.layer === "InnerCopper1")!.content;
    assert(innerPlane.includes("%TF.FilePolarity,Negative*%"));
    assert(innerPlane.includes("%LPC*%"));
    assert(innerPlane.includes("%LPD*%"));

    // Solder mask X2 header & ROUNDRECT macro
    const topMask = files.find((f) => f.layer === "TopSolderMask")!.content;
    assert(topMask.includes("%TF.FileFunction,Soldermask,Top*%"));
    assert(topMask.includes("%AMROUNDRECT*"));

    // Excellon G85 slotted drills & normal round hits
    const drill = files.find((f) => f.layer === "Drill")!.content;
    // Pad at (20, 10) with drillWidth=2.0, drillHeight=0.8 -> span=1.2, half=0.6 -> X19400Y10000G85X20600Y10000
    assert(drill.includes("X19400Y10000G85X20600Y10000"), `Expected horizontal G85 slot in:\n${drill}`);
    // Pad at (30, 10) with drill=0.8, slotLength=2.4, slotAngle=90 -> span=1.6, half=0.8 -> X30000Y9200G85X30000Y10800
    assert(drill.includes("X30000Y9200G85X30000Y10800"), `Expected vertical G85 slot in:\n${drill}`);
    // Normal round pad at (40, 10) -> X40000Y10000
    assert(drill.includes("X40000Y10000"));
    // Normal via at (5, 0) -> X5000Y0
    assert(drill.includes("X5000Y0"));

    // Opting out of Gerber X2 suppresses %TF/%TA/%TO attributes
    const legacyFiles = generateManufacturingFiles({
      traces: [{ start: [0, 0], end: [5, 0], width: 0.2, layer: "TopCopper", net: "SIG" }],
      pads: [],
      vias: [],
      outline: null,
      gerberX2: false,
      netlist: { totalPins: 0, totalConnections: 0, nets: [], components: [] },
    });
    const legacyTop = legacyFiles.find((f) => f.layer === "TopCopper")!.content;
    assert(!legacyTop.includes("%TF."));
    assert(!legacyTop.includes("%TA."));
    assert(!legacyTop.includes("%TO."));
  });
});

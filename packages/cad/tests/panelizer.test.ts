// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { generateManufacturingFiles, type PCBLayout } from "../src/ecad/gerber.js";
import { panelizePcbLayout } from "../src/ecad/panelizer.js";

function createSampleBoard(): PCBLayout {
  return {
    outline: {
      vertices: [
        [10, 10],
        [40, 10],
        [40, 30],
        [10, 30],
      ],
    },
    traces: [
      { start: [12, 12], end: [25, 12], width: 0.25, layer: "TopCopper", net: "VCC" },
      { start: [25, 12], end: [35, 22], width: 0.25, layer: "BottomCopper", net: "GND" },
    ],
    arcs: [{ start: [14, 15], mid: [16, 17], end: [18, 15], width: 0.2, layer: "TopCopper", net: "VCC" }],
    pads: [
      {
        center: [12, 12],
        shape: "rect",
        width: 1.2,
        height: 0.8,
        rotation: 0,
        drill: 0,
        layer: "TopCopper",
        net: "VCC",
        component: "R1",
      },
      {
        center: [16, 12],
        shape: "rect",
        width: 1.2,
        height: 0.8,
        rotation: 90,
        drill: 0,
        layer: "TopCopper",
        net: "GND",
        component: "R1",
      },
      {
        center: [35, 22],
        shape: "circle",
        width: 1.6,
        height: 1.6,
        drill: 0.8,
        plated: true,
        layer: "TopCopper",
        net: "GND",
        component: "J1",
      },
    ],
    vias: [{ center: [25, 12], drill: 0.3, annularRing: 0.15, net: "VCC" }],
    zones: [
      {
        net: "GND",
        layer: "BottomCopper",
        vertices: [
          [11, 11],
          [39, 11],
          [39, 29],
          [11, 29],
        ],
      },
    ],
    keepouts: [
      {
        layer: "ALL",
        vertices: [
          [30, 24],
          [38, 24],
          [38, 28],
          [30, 28],
        ],
        noComponents: true,
      },
    ],
    graphicLines: [{ start: [11, 28], end: [20, 28], width: 0.15, layer: "TopSilkscreen" }],
    graphicPolys: [
      {
        vertices: [
          [12, 24],
          [14, 24],
          [14, 26],
        ],
        layer: "TopSilkscreen",
        filled: true,
      },
    ],
    graphicTexts: [
      {
        text: "REV A",
        at: [15, 27],
        rotation: 0,
        charHeightMm: 1.2,
        strokeWidthMm: 0.15,
        layer: "TopSilkscreen",
      },
    ],
    bom: {
      R1: { refDes: "R1", value: "10k", footprint: "0603" },
      J1: { refDes: "J1", value: "HDR_1X1", footprint: "PinHeader_1x01" },
    },
    netlist: {
      totalPins: 3,
      totalConnections: 2,
      nets: [
        {
          id: "VCC",
          pins: [{ name: "R1.1", component: "R1", localName: "1" }],
        },
        {
          id: "GND",
          pins: [
            { name: "R1.2", component: "R1", localName: "2" },
            { name: "J1.1", component: "J1", localName: "1" },
          ],
        },
      ],
      components: [
        {
          name: "R1",
          pins: ["1", "2"],
          placement: { footprint: "0603", layer: "TopCopper", x: 14, y: 12, angle: 0 },
        },
        {
          name: "J1",
          pins: ["1"],
          placement: { footprint: "PinHeader_1x01", layer: "TopCopper", x: 35, y: 22, angle: 0 },
        },
      ],
    },
  };
}

describe("ECAD PCB Panelizer", () => {
  it("builds a 2x2 V-score panel with alternate-row rotation, tooling holes, fiducials, and valid Gerbers", () => {
    const board = createSampleBoard();
    const res = panelizePcbLayout(board, {
      rows: 2,
      cols: 2,
      railWidthMm: 5.0,
      separationStyle: "v-score",
      rotateAlternateRows: true,
    });

    // Source board is 30mm x 20mm (from [10,10] to [40,30])
    assert.strictEqual(res.boardWidthMm, 30);
    assert.strictEqual(res.boardHeightMm, 20);
    assert.strictEqual(res.rows, 2);
    assert.strictEqual(res.cols, 2);
    assert.strictEqual(res.instanceCount, 4);
    assert.strictEqual(res.panelWidthMm, 70); // 2*5 + 2*30
    assert.strictEqual(res.panelHeightMm, 50); // 2*5 + 2*20

    // Verify 4x refdes & net multiplicity with unique suffixes
    const expectedSuffixes = ["_R1C1", "_R1C2", "_R2C1", "_R2C2"];
    assert.deepStrictEqual(
      res.instances.map((i) => i.suffix),
      expectedSuffixes,
    );
    assert.strictEqual(res.layout.netlist.components.length, 8);
    assert.strictEqual(res.layout.netlist.nets.length, 8);
    assert.strictEqual(Object.keys(res.layout.bom ?? {}).length, 8);

    const compNames = new Set(res.layout.netlist.components.map((c) => c.name));
    const netNames = new Set(res.layout.netlist.nets.map((n) => n.id));
    for (const sfx of expectedSuffixes) {
      assert(compNames.has(`R1${sfx}`), `missing R1${sfx}`);
      assert(compNames.has(`J1${sfx}`), `missing J1${sfx}`);
      assert(netNames.has(`VCC${sfx}`), `missing VCC${sfx}`);
      assert(netNames.has(`GND${sfx}`), `missing GND${sfx}`);
      assert(res.layout.bom?.[`R1${sfx}`]?.refDes === `R1${sfx}`);
    }

    // Check coordinate normalization + 180-deg rotation on row 1 (R2C1)
    const r1c1Pad = res.layout.pads.find((p) => p.component === "R1_R1C1" && p.net === "VCC_R1C1");
    assert(r1c1Pad);
    // Source (12, 12) -> local (2, 2) -> panel (5 + 2, 5 + 2) = (7, 7)
    assert.deepStrictEqual(r1c1Pad.center, [7, 7]);
    assert.strictEqual(r1c1Pad.rotation, 0);

    const r2c1Pad = res.layout.pads.find((p) => p.component === "R1_R2C1" && p.net === "VCC_R2C1");
    assert(r2c1Pad);
    // Row 1 rotated 180° around 30x20 board center: local (2, 2) -> (28, 18) -> panel (5 + 28, 25 + 18) = (33, 43)
    assert.deepStrictEqual(r2c1Pad.center, [33, 43]);
    assert.strictEqual(r2c1Pad.rotation, 180);

    const r2c1Text = res.layout.graphicTexts?.find((_, idx) => idx === 2);
    assert.strictEqual(r2c1Text?.rotation, 180);

    // 4 corner NPTH tooling holes
    assert.strictEqual(res.toolingHoles.length, 4);
    const toolingPads = res.layout.pads.filter((p) => p.component === "PANEL_TOOLING");
    assert.strictEqual(toolingPads.length, 4);
    for (const tp of toolingPads) {
      assert.strictEqual(tp.plated, false);
      assert.strictEqual(tp.drill, 3.2);
      assert.strictEqual(tp.layer, "Multi");
    }

    // 3 asymmetric global copper fiducials (TopCopper + BottomCopper pads)
    assert.strictEqual(res.fiducials.length, 3);
    const fidPads = res.layout.pads.filter((p) => p.component === "PANEL_FID");
    assert.strictEqual(fidPads.length, 6);
    assert.strictEqual(fidPads.filter((p) => p.layer === "TopCopper").length, 3);
    assert.strictEqual(fidPads.filter((p) => p.layer === "BottomCopper").length, 3);
    const blFid = res.fiducials[0]!;
    const brFid = res.fiducials[2]!;
    const leftDist = blFid.center[0];
    const rightDist = res.panelWidthMm - brFid.center[0];
    assert.notStrictEqual(leftDist, rightDist, "fiducials should be asymmetric");

    // V-score lines
    assert(res.vScoreLines.length >= 4);
    assert(res.vScoreLines.some((l) => l.orientation === "horizontal"));
    assert(res.vScoreLines.some((l) => l.orientation === "vertical"));
    const vScoreGraphics = (res.layout.graphicLines ?? []).filter((g) => g.layer === "VScore");
    assert.strictEqual(vScoreGraphics.length, res.vScoreLines.length);
    assert.strictEqual(res.mouseBiteDrills.length, 0);

    // Gerber + Excellon manufacturing output
    const mfg = generateManufacturingFiles(res.layout);
    const filenames = new Set(mfg.map((f) => f.filename));
    assert(filenames.has("TopCopper.gbr"));
    assert(filenames.has("BottomCopper.gbr"));
    assert(filenames.has("TopSilkscreen.gbr"));
    assert(filenames.has("TopSolderMask.gbr"));
    assert(filenames.has("BoardOutline.gbr"));
    assert(filenames.has("drill.xln"));

    const drillFile = mfg.find((f) => f.filename === "drill.xln")!;
    assert(drillFile.content.includes("C3.200"), "tooling hole drill tool missing");
    assert(drillFile.content.includes("C0.800"), "component PTH drill tool missing");
    assert(drillFile.content.includes("C0.300"), "via drill tool missing");
  });

  it("builds a 2x3 mouse-bite panel with exact dimensions and breakaway NPTH drills", () => {
    const board = createSampleBoard();
    const res = panelizePcbLayout(board, {
      rows: 2,
      cols: 3,
      railWidthMm: 5.0,
      gapMm: 2.0,
      separationStyle: "mouse-bites",
      mouseBiteDrillMm: 0.5,
      mouseBitePitchMm: 0.8,
      mouseBiteCount: 5,
    });

    // 30x20 board, 2x3, gap=2.0, rail=5.0
    // Width = 2*5 + 3*30 + 2*2 = 104
    // Height = 2*5 + 2*20 + 1*2 = 52
    assert.strictEqual(res.instanceCount, 6);
    assert.strictEqual(res.panelWidthMm, 104);
    assert.strictEqual(res.panelHeightMm, 52);
    assert.strictEqual(res.vScoreLines.length, 0);

    // Horizontal inter-board clusters: 3; Vertical inter-board clusters: 4
    // Top/bottom rail clusters: 6; Left/right rail clusters: 4 => 17 clusters * 5 holes = 85 drills
    assert(res.mouseBiteDrills.length > 0);
    assert.strictEqual(res.mouseBiteDrills.length % 5, 0);

    const mbPads = res.layout.pads.filter((p) => p.component === "PANEL_MOUSEBITE");
    assert.strictEqual(mbPads.length, res.mouseBiteDrills.length);
    for (const pad of mbPads) {
      assert.strictEqual(pad.plated, false);
      assert.strictEqual(pad.drill, 0.5);
      assert.strictEqual(pad.layer, "Multi");
    }

    assert((res.layout.outline?.holes?.length ?? 0) > 0, "expected routed gap cutout slots");

    const mfg = generateManufacturingFiles(res.layout);
    const drillFile = mfg.find((f) => f.filename === "drill.xln");
    assert(drillFile);
    assert(drillFile.content.includes("C0.500"), "mouse-bite drill tool missing");
  });

  it("falls back to pad/trace bounds when outline is null and validates dimensions", () => {
    const board = createSampleBoard();
    board.outline = null;
    const res = panelizePcbLayout(board, { rows: 1, cols: 2, railWidthMm: 4.0 });
    assert(res.boardWidthMm > 0);
    assert(res.boardHeightMm > 0);
    assert.strictEqual(res.instanceCount, 2);

    assert.throws(() => panelizePcbLayout(board, { rows: 0 }), RangeError);
    assert.throws(() => panelizePcbLayout(board, { cols: -1 }), RangeError);
  });
});

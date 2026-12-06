// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PCBLayout } from "../src/ecad/gerber.js";
import { generatePcbEnclosure } from "../src/ecad/pcb-enclosure.js";

function makeSampleLayout(opts?: {
  origin?: [number, number];
  width?: number;
  length?: number;
  withNpth?: boolean;
}): PCBLayout {
  const [ox, oy] = opts?.origin ?? [0, 0];
  const w = opts?.width ?? 60;
  const l = opts?.length ?? 40;

  const pads: PCBLayout["pads"] = [
    {
      center: [ox + 30, oy + 20],
      shape: "rect",
      width: 1.0,
      height: 1.0,
      drill: 0,
      layer: "TopCopper",
      net: "VCC",
      component: "U1",
    },
  ];

  if (opts?.withNpth) {
    pads.push(
      {
        center: [ox + 4, oy + 4],
        shape: "circle",
        width: 3.2,
        height: 3.2,
        drill: 3.2,
        plated: false,
        layer: "TopCopper",
        net: "",
        component: "MH1",
      },
      {
        center: [ox + w - 4, oy + 4],
        shape: "circle",
        width: 3.2,
        height: 3.2,
        drill: 3.2,
        plated: false,
        layer: "TopCopper",
        net: "",
        component: "MH2",
      },
      {
        center: [ox + w - 4, oy + l - 4],
        shape: "circle",
        width: 3.2,
        height: 3.2,
        drill: 3.2,
        plated: false,
        layer: "TopCopper",
        net: "",
        component: "MH3",
      },
      {
        center: [ox + 4, oy + l - 4],
        shape: "circle",
        width: 3.2,
        height: 3.2,
        drill: 3.2,
        plated: false,
        layer: "TopCopper",
        net: "",
        component: "MH4",
      },
    );
  }

  return {
    traces: [],
    pads,
    vias: [],
    outline: {
      vertices: [
        [ox, oy],
        [ox + w, oy],
        [ox + w, oy + l],
        [ox, oy + l],
      ],
    },
    netlist: {
      components: [
        {
          name: "U1",
          pins: ["1", "2"],
          placement: { footprint: "QFN-32", layer: "TopCopper", x: ox + 30, y: oy + 20, angle: 0 },
        },
        {
          name: "J1",
          pins: ["1", "2", "3", "4"],
          placement: { footprint: "USB-C", layer: "TopCopper", x: ox + 4.5, y: oy + 20, angle: 90 },
        },
        {
          name: "C1",
          pins: ["1", "2"],
          placement: { footprint: "ELECTROLYTIC_CAN_8x10", layer: "TopCopper", x: ox + 46, y: oy + 20, angle: 0 },
        },
        {
          name: "R1",
          pins: ["1", "2"],
          placement: { footprint: "0603", layer: "BottomCopper", x: ox + 20, y: oy + 12, angle: 0 },
        },
      ],
      nets: [],
      totalPins: 10,
      totalConnections: 0,
    },
    bom: {
      U1: { refDes: "U1", footprint: "QFN-32" },
      J1: { refDes: "J1", footprint: "USB-C" },
      C1: { refDes: "C1", footprint: "ELECTROLYTIC_CAN_8x10" },
      R1: { refDes: "R1", footprint: "0603" },
    },
  };
}

describe("Automatic 3D PCB Enclosure Generator", () => {
  it("emits valid ISO-10303-21 STEP output for both stepEnclosure and stepCombined", () => {
    const layout = makeSampleLayout();
    const res = generatePcbEnclosure(layout, { name: "SensorBox" });

    for (const stepText of [res.stepEnclosure, res.stepCombined]) {
      assert.ok(stepText.includes("ISO-10303-21;"));
      assert.ok(stepText.includes("HEADER;"));
      assert.ok(stepText.includes("DATA;"));
      assert.ok(stepText.includes("MANIFOLD_SOLID_BREP"));
      assert.ok(stepText.includes("END-ISO-10303-21;"));
    }

    const encBreps = (res.stepEnclosure.match(/MANIFOLD_SOLID_BREP/g) ?? []).length;
    const combBreps = (res.stepCombined.match(/MANIFOLD_SOLID_BREP/g) ?? []).length;
    assert.ok(encBreps >= 8, `Expected multiple B-Rep solids for enclosure walls/standoffs/lid, got ${encBreps}`);
    assert.ok(combBreps > encBreps, "Combined STEP must include additional PCB & component B-Rep solids");
    assert.ok(res.stepCombined.includes("SensorBox_PCB"));
    assert.ok(res.stepCombined.includes("Comp_J1"));
  });

  it("computes outer > inner dimensions consistent with wall thickness and clearances", () => {
    const layout = makeSampleLayout({ width: 60, length: 40 });
    const wall = 2.5;
    const xyClear = 1.5;
    const botClear = 4.0;
    const topHead = 3.0;
    const boardThick = 1.6;

    const res = generatePcbEnclosure(layout, {
      wallThicknessMm: wall,
      xyClearanceMm: xyClear,
      bottomClearanceMm: botClear,
      topHeadroomMm: topHead,
      boardThicknessMm: boardThick,
    });

    const d = res.dimensionsMm;
    assert.equal(d.boardWidth, 60);
    assert.equal(d.boardLength, 40);
    assert.equal(d.boardThickness, 1.6);
    assert.equal(d.maxComponentHeightTopMm, 10.2); // ELECTROLYTIC_CAN_8x10
    assert.equal(d.maxComponentHeightBottomMm, 0.8); // 0603

    assert.equal(d.innerWidth, 60 + 2 * xyClear);
    assert.equal(d.innerLength, 40 + 2 * xyClear);
    assert.ok(d.innerHeight >= botClear + boardThick + d.maxComponentHeightTopMm + topHead - 1e-9);

    assert.equal(d.outerWidth, d.innerWidth + 2 * wall);
    assert.equal(d.outerLength, d.innerLength + 2 * wall);
    assert.equal(d.outerHeight, d.innerHeight + 2 * wall);

    assert.ok(d.outerWidth > d.innerWidth);
    assert.ok(d.outerLength > d.innerLength);
    assert.ok(d.outerHeight > d.innerHeight);
  });

  it("auto-detects USB-C edge connector cutouts and splits perforated wall into B-Rep segments", () => {
    const layout = makeSampleLayout({ width: 60, length: 40 });
    // Also add an interior vertical PinHeader & a custom cutout
    layout.netlist.components.push({
      name: "J2",
      pins: ["1", "2", "3", "4"],
      placement: { footprint: "PinHeader_1x04_P2.54mm", layer: "TopCopper", x: 30, y: 30, angle: 0 },
    });

    const res = generatePcbEnclosure(layout, {
      cutoutMarginMm: 0.5,
      customCutouts: [
        {
          name: "VentSlot",
          side: "east",
          centerAlongMm: 0,
          centerHeightMm: 4,
          widthMm: 8,
          heightMm: 3,
        },
      ],
    });

    const usbCutout = res.cutouts.find((c) => c.refDes === "J1");
    assert.ok(usbCutout, "Must detect J1 USB-C cutout");
    assert.equal(usbCutout.side, "west");
    assert.ok(usbCutout.widthMm > 8.94, "Cutout width must include margin around rotated USB-C");
    assert.ok(usbCutout.heightMm > 3.26, "Cutout height must include margin");

    const hdrCutout = res.cutouts.find((c) => c.refDes === "J2");
    assert.ok(hdrCutout, "Must detect interior PinHeader cutout on top lid");
    assert.equal(hdrCutout.side, "top");

    const custom = res.cutouts.find((c) => c.name === "VentSlot");
    assert.ok(custom, "Must include custom cutout");
    assert.equal(custom.side, "east");

    // West wall should be split into multiple non-overlapping box segments around the USB-C aperture
    const westSegments = res.assembly.parts.filter((p) => p.solid.name.includes("_west_Seg_"));
    assert.ok(westSegments.length >= 4, `Expected >= 4 segments around west cutout, got ${westSegments.length}`);

    // Top lid should also be segmented around J2
    const topSegments = res.assembly.parts.filter((p) => p.solid.name.includes("_top_Seg_"));
    assert.ok(topSegments.length >= 4, `Expected >= 4 segments around top cutout, got ${topSegments.length}`);
  });

  it("generates corner standoffs by default and aligns standoffs with NPTH mounting holes when present", () => {
    const cornerLayout = makeSampleLayout({ withNpth: false });
    const cornerRes = generatePcbEnclosure(cornerLayout);
    assert.equal(cornerRes.standoffs.length, 4);
    assert.equal(cornerRes.standoffs[0]!.heightMm, 3.0);

    const npthLayout = makeSampleLayout({ origin: [100, 80], width: 60, length: 40, withNpth: true });
    const npthRes = generatePcbEnclosure(npthLayout);
    assert.equal(npthRes.standoffs.length, 4);
    assert.deepEqual(
      npthRes.standoffs.map((s) => [s.x, s.y]),
      [
        [104, 84],
        [156, 84],
        [156, 116],
        [104, 116],
      ],
    );
    assert.equal(npthRes.standoffs[0]!.innerHoleRadiusMm, 1.6); // 3.2 / 2
    assert.ok(npthRes.standoffs[0]!.outerRadiusMm > npthRes.standoffs[0]!.innerHoleRadiusMm);
  });

  it("supports includeLid: false without emitting a lid solid or lid parts", () => {
    const layout = makeSampleLayout();
    const res = generatePcbEnclosure(layout, { includeLid: false, wallThicknessMm: 2.0 });

    assert.equal(res.lidSolid, null);
    assert.equal(res.dimensionsMm.outerHeight, res.dimensionsMm.innerHeight + 2.0);
    const lidParts = res.assembly.parts.filter((p) => p.solid.name.includes("_top_Seg_"));
    assert.equal(lidParts.length, 0);
  });

  it("verifies clearanceReport.isCompliant === true including non-zero board origin", () => {
    const layout = makeSampleLayout({ origin: [120, 90], width: 60, length: 40, withNpth: true });
    const res = generatePcbEnclosure(layout);

    assert.equal(res.clearanceReport.isCompliant, true);
    assert.equal(res.clearanceReport.collisions.length, 0);
    assert.equal(res.clearanceReport.clearanceViolations.length, 0);
    assert.equal(res.clearanceReport.totalComponentsChecked, 4);
    assert.ok((res.clearanceReport.enclosureHeadroomMm ?? 0) >= 2.0 - 1e-6);
  });

  it("falls back to pad extents and 50x50mm when board outline is absent", () => {
    const emptyLayout: PCBLayout = {
      traces: [],
      pads: [],
      vias: [],
      outline: null,
      netlist: { components: [], nets: [], totalPins: 0, totalConnections: 0 },
    };
    const resEmpty = generatePcbEnclosure(emptyLayout);
    assert.equal(resEmpty.dimensionsMm.boardWidth, 50);
    assert.equal(resEmpty.dimensionsMm.boardLength, 50);
    assert.equal(resEmpty.clearanceReport.isCompliant, true);

    const padOnlyLayout: PCBLayout = {
      traces: [],
      pads: [
        {
          center: [10, 10],
          shape: "rect",
          width: 2,
          height: 2,
          drill: 0,
          layer: "TopCopper",
          net: "GND",
          component: "U1",
        },
        {
          center: [30, 20],
          shape: "rect",
          width: 2,
          height: 2,
          drill: 0,
          layer: "TopCopper",
          net: "VCC",
          component: "U1",
        },
      ],
      vias: [],
      outline: null,
      netlist: { components: [], nets: [], totalPins: 0, totalConnections: 0 },
    };
    const resPads = generatePcbEnclosure(padOnlyLayout);
    // X: [10-1-2, 30+1+2] = [7, 33] -> 26mm; Y: [10-1-2, 20+1+2] = [7, 23] -> 16mm
    assert.equal(resPads.dimensionsMm.boardWidth, 26);
    assert.equal(resPads.dimensionsMm.boardLength, 16);
    assert.equal(resPads.clearanceReport.isCompliant, true);
  });
});

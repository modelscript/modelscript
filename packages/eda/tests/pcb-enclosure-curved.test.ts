// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PCBLayout } from "../src/ecad/gerber.js";
import { generatePcbEnclosure } from "../src/ecad/pcb-enclosure.js";

function makeRfAndIndicatorLayout(): PCBLayout {
  return {
    traces: [],
    pads: [
      {
        center: [30, 20],
        shape: "rect",
        width: 1.0,
        height: 1.0,
        drill: 0,
        layer: "TopCopper",
        net: "VCC",
        component: "U1",
      },
    ],
    vias: [],
    outline: {
      vertices: [
        [0, 0],
        [60, 0],
        [60, 40],
        [0, 40],
      ],
    },
    netlist: {
      components: [
        {
          name: "U1",
          pins: ["1", "2"],
          placement: { footprint: "QFN-32", layer: "TopCopper", x: 30, y: 20, angle: 0 },
        },
        {
          name: "J1",
          pins: ["1", "2"],
          placement: { footprint: "SMA-CONNECTOR", layer: "TopCopper", x: 56, y: 20, angle: 90 },
        },
        {
          name: "LED1",
          pins: ["1", "2"],
          placement: { footprint: "LED_D5.0mm", layer: "TopCopper", x: 20, y: 20, angle: 0 },
        },
        {
          name: "J2",
          pins: ["1", "2", "3", "4"],
          placement: { footprint: "USB-C", layer: "TopCopper", x: 4.5, y: 20, angle: 90 },
        },
        {
          name: "J3",
          pins: ["1", "2", "3", "4"],
          placement: { footprint: "PinHeader_1x04_P2.54mm", layer: "TopCopper", x: 40, y: 20, angle: 0 },
        },
      ],
      nets: [],
      totalPins: 14,
      totalConnections: 0,
    },
    bom: {
      U1: { refDes: "U1", footprint: "QFN-32" },
      J1: { refDes: "J1", footprint: "SMA-CONNECTOR" },
      LED1: { refDes: "LED1", footprint: "LED_D5.0mm" },
      J2: { refDes: "J2", footprint: "USB-C" },
      J3: { refDes: "J3", footprint: "PinHeader_1x04_P2.54mm" },
    },
  };
}

describe("Curved & Circular B-Rep PCB Enclosure Cutouts", () => {
  it("classifies SMA/LED/BARREL/SW_PUSH cutouts as circular while keeping USB-C/PinHeader/RJ45 rectangular", () => {
    const layout = makeRfAndIndicatorLayout();
    layout.netlist.components.push(
      {
        name: "J4",
        pins: ["1", "2"],
        placement: { footprint: "BarrelJack_Horizontal", layer: "TopCopper", x: 30, y: 4, angle: 0 },
      },
      {
        name: "SW1",
        pins: ["1", "2"],
        placement: { footprint: "SW_PUSH_6mm", layer: "TopCopper", x: 30, y: 30, angle: 0 },
      },
      {
        name: "J5",
        pins: ["1", "2"],
        placement: { footprint: "RJ45_Amphenol", layer: "TopCopper", x: 30, y: 36, angle: 0 },
      },
    );

    const res = generatePcbEnclosure(layout, { name: "CurvedRfBox" });

    const sma = res.cutouts.find((c) => c.refDes === "J1");
    const led = res.cutouts.find((c) => c.refDes === "LED1");
    const barrel = res.cutouts.find((c) => c.refDes === "J4");
    const swPush = res.cutouts.find((c) => c.refDes === "SW1");
    const usbc = res.cutouts.find((c) => c.refDes === "J2");
    const header = res.cutouts.find((c) => c.refDes === "J3");
    const rj45 = res.cutouts.find((c) => c.refDes === "J5");

    assert.ok(sma);
    assert.equal(sma.shape, "circle");
    assert.equal(sma.side, "east");
    assert.ok((sma.diameterMm ?? 0) > 6.35);

    assert.ok(led);
    assert.equal(led.shape, "circle");
    assert.equal(led.side, "top");
    assert.ok((led.diameterMm ?? 0) > 2.0);

    assert.ok(barrel);
    assert.equal(barrel.shape, "circle");
    assert.ok((barrel.diameterMm ?? 0) > 0);

    assert.ok(swPush);
    assert.equal(swPush.shape, "circle");
    assert.equal(swPush.side, "top");
    assert.ok((swPush.diameterMm ?? 0) > 0);

    assert.ok(usbc);
    assert.equal(usbc.shape, "rect");

    assert.ok(header);
    assert.equal(header.shape, "rect");

    assert.ok(rj45);
    assert.equal(rj45.shape, "rect");
  });

  it("emits valid ISO-10303-21 STEP with non-box faceted hole geometry and passes clearance", () => {
    const layout = makeRfAndIndicatorLayout();
    const res = generatePcbEnclosure(layout, { name: "RfLedBox" });

    assert.equal(res.clearanceReport.isCompliant, true);
    assert.equal(res.clearanceReport.collisions.length, 0);
    assert.equal(res.clearanceReport.clearanceViolations.length, 0);

    for (const stepText of [res.stepEnclosure, res.stepCombined]) {
      assert.ok(stepText.includes("ISO-10303-21;"));
      assert.ok(stepText.includes("HEADER;"));
      assert.ok(stepText.includes("DATA;"));
      assert.ok(stepText.includes("MANIFOLD_SOLID_BREP"));
      assert.ok(stepText.includes("END-ISO-10303-21;"));
    }

    // East wall (SMA circular cutout) and top lid (LED circular + PinHeader rect cutouts)
    // must be emitted as non-box faceted B-Rep solids with > 6 ADVANCED_FACE entities
    const eastWallPart = res.assembly.parts.find((p) => p.solid.name.includes("RfLedBox_east_Wall"));
    const topLidPart = res.assembly.parts.find((p) => p.solid.name.includes("RfLedBox_top_Wall"));
    assert.ok(eastWallPart, "Expected subtracted east wall solid in assembly parts");
    assert.ok(topLidPart, "Expected subtracted top lid solid in assembly parts");

    // West wall has only rectangular USB-C cutout, so it retains exact segmented boxes
    const westSegments = res.assembly.parts.filter((p) => p.solid.name.includes("RfLedBox_west_Seg_"));
    assert.ok(westSegments.length >= 4, "Rectangular-only wall must stay segmented");

    const advFaceCount = (res.stepEnclosure.match(/ADVANCED_FACE\(/g) ?? []).length;
    const brepCount = (res.stepEnclosure.match(/MANIFOLD_SOLID_BREP\(/g) ?? []).length;
    assert.ok(brepCount >= 6);
    // A plain box has 6 faces; faceted circular cutouts yield dozens of faces per perforated plate
    assert.ok(
      advFaceCount > brepCount * 10,
      `Expected non-box faceted circular hole geometry in STEP (got ${advFaceCount} ADVANCED_FACE across ${brepCount} BREPs)`,
    );
  });

  it("supports north/south analytical/faceted circular holes and custom circular cutouts", () => {
    const layout = makeRfAndIndicatorLayout();
    const res = generatePcbEnclosure(layout, {
      name: "NorthSouthCircularBox",
      customCutouts: [
        {
          name: "NorthBncHole",
          side: "north",
          centerAlongMm: 0,
          centerHeightMm: 4.5,
          widthMm: 6.0,
          heightMm: 6.0,
          shape: "circle",
          diameterMm: 6.0,
        },
        {
          name: "BottomAccessHole",
          side: "bottom",
          centerAlongMm: 0,
          centerHeightMm: 0,
          widthMm: 8.0,
          heightMm: 8.0,
          shape: "circle",
          diameterMm: 8.0,
        },
      ],
    });

    assert.equal(res.clearanceReport.isCompliant, true);
    assert.ok(res.stepEnclosure.includes("MANIFOLD_SOLID_BREP"));
    assert.ok(
      res.stepEnclosure.includes("CYLINDRICAL_SURFACE") ||
        (res.stepEnclosure.match(/ADVANCED_FACE\(/g) ?? []).length > 60,
      "Expected curved cylindrical or faceted hole B-Rep geometry",
    );
  });
});

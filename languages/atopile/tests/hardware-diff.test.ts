// SPDX-License-Identifier: AGPL-3.0-or-later

import type { LayerStackup, PCBLayout } from "@modelscript/eda/ecad";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeSemanticHardwareDiff } from "../src/hardware-diff.js";

const TWO_LAYER_STACKUP: LayerStackup[] = [
  { name: "TopCopper", type: "CONDUCTOR", sequence: 1, side: "TOP", thicknessMm: 0.035, material: "Copper" },
  {
    name: "CoreDielectric",
    type: "DIELECTRIC",
    sequence: 2,
    thicknessMm: 1.53,
    material: "FR4",
    dielectricConstant: 4.3,
    lossTangent: 0.02,
  },
  { name: "BottomCopper", type: "CONDUCTOR", sequence: 3, side: "BOTTOM", thicknessMm: 0.035, material: "Copper" },
];

describe("@modelscript/atopile — Semantic Hardware Diff", () => {
  it("computes component, net, routing, and DFM readiness deltas between two PCB revisions", () => {
    const before: PCBLayout = {
      outline: {
        vertices: [
          [0, 0],
          [50, 0],
          [50, 40],
          [0, 40],
        ],
      },
      stackup: TWO_LAYER_STACKUP,
      traces: [
        {
          start: [10, 10],
          end: [20, 10],
          width: 0.05, // Violates jlcpcb-standard-2l minTraceWidth
          layer: "TopCopper",
          net: "VCC",
        },
      ],
      pads: [
        {
          center: [10, 10],
          shape: "roundrect",
          width: 0.8,
          height: 0.9,
          drill: 0,
          layer: "TopCopper",
          net: "VCC",
          component: "R1",
        },
        {
          center: [20, 10],
          shape: "roundrect",
          width: 0.8,
          height: 0.9,
          drill: 0,
          layer: "TopCopper",
          net: "VCC",
          component: "R2",
        },
      ],
      vias: [],
      netlist: {
        components: [
          {
            name: "R1",
            pins: ["1", "2"],
            placement: { footprint: "0603", layer: "TopCopper", x: 10, y: 10, angle: 0 },
          },
          {
            name: "R2",
            pins: ["1", "2"],
            placement: { footprint: "0603", layer: "TopCopper", x: 20, y: 10, angle: 0 },
          },
        ],
        nets: [
          {
            id: "VCC",
            pins: [
              { name: "R1.1", component: "R1", localName: "1" },
              { name: "R2.1", component: "R2", localName: "1" },
            ],
          },
        ],
        totalPins: 4,
        totalConnections: 1,
      },
      bom: {
        R1: { refDes: "R1", footprint: "0603" },
        R2: { refDes: "R2", footprint: "0603" },
      },
    };

    const after: PCBLayout = {
      outline: {
        vertices: [
          [0, 0],
          [50, 0],
          [50, 40],
          [0, 40],
        ],
      },
      stackup: TWO_LAYER_STACKUP,
      traces: [
        {
          start: [10, 10],
          end: [25, 14],
          width: 0.25, // Compliant with jlcpcb-standard-2l minTraceWidth
          layer: "TopCopper",
          net: "VCC",
        },
        {
          start: [26.8, 14],
          end: [35, 14],
          width: 0.25,
          layer: "TopCopper",
          net: "SIG_OUT",
        },
      ],
      pads: [
        {
          center: [10, 10],
          shape: "roundrect",
          width: 0.8,
          height: 0.9,
          drill: 0,
          layer: "TopCopper",
          net: "VCC",
          component: "R1",
        },
        {
          center: [25, 14],
          shape: "roundrect",
          width: 0.8,
          height: 0.9,
          drill: 0,
          layer: "TopCopper",
          net: "VCC",
          component: "R2",
        },
        {
          center: [26.8, 14],
          shape: "roundrect",
          width: 0.8,
          height: 0.9,
          drill: 0,
          layer: "TopCopper",
          net: "SIG_OUT",
          component: "R2",
        },
        {
          center: [35, 14],
          shape: "roundrect",
          width: 0.8,
          height: 0.9,
          drill: 0,
          layer: "TopCopper",
          net: "SIG_OUT",
          component: "C1",
        },
      ],
      vias: [],
      netlist: {
        components: [
          {
            name: "R1",
            pins: ["1", "2"],
            placement: { footprint: "0603", layer: "TopCopper", x: 10, y: 10, angle: 0 },
          },
          {
            name: "R2",
            pins: ["1", "2"],
            placement: { footprint: "0603", layer: "TopCopper", x: 25, y: 14, angle: 0 },
          },
          {
            name: "C1",
            pins: ["1", "2"],
            placement: { footprint: "0603", layer: "TopCopper", x: 35, y: 14, angle: 0 },
          },
        ],
        nets: [
          {
            id: "VCC",
            pins: [
              { name: "R1.1", component: "R1", localName: "1" },
              { name: "R2.1", component: "R2", localName: "1" },
            ],
          },
          {
            id: "SIG_OUT",
            pins: [
              { name: "R2.2", component: "R2", localName: "2" },
              { name: "C1.1", component: "C1", localName: "1" },
            ],
          },
        ],
        totalPins: 6,
        totalConnections: 2,
      },
      bom: {
        R1: { refDes: "R1", footprint: "0603" },
        R2: { refDes: "R2", footprint: "0603" },
        C1: { refDes: "C1", footprint: "0603" },
      },
    };

    const diff = computeSemanticHardwareDiff(before, after, { fabProfileId: "jlcpcb-standard-2l" });

    assert.ok(diff.addedComponents.includes("C1"));
    assert.deepEqual(diff.removedComponents, []);

    const movedR2 = diff.movedComponents.find((m) => m.refDes === "R2");
    assert.ok(movedR2, "Expected R2 in movedComponents");
    assert.equal(movedR2.dxMm, 5);
    assert.equal(movedR2.dyMm, 4);
    assert.ok(Math.abs(movedR2.distanceMm - Math.hypot(5, 4)) < 1e-9);

    assert.ok(diff.addedNets.includes("SIG_OUT"));
    assert.deepEqual(diff.removedNets, []);
    assert.equal(diff.traceCountDelta, 1);
    assert.equal(diff.viaCountDelta, 0);
    assert.ok(diff.totalTraceLengthDeltaMm > 0);

    assert.equal(diff.dfmDelta.profileId, "jlcpcb-standard-2l");
    assert.ok(diff.dfmDelta.scoreDelta > 0);
    assert.ok(diff.dfmDelta.afterErrors < diff.dfmDelta.beforeErrors);
    assert.ok(diff.markdownSummary.length > 0);
  });

  it("tracks removed components, footprint changes, modified net pins, and via deltas", () => {
    const base: PCBLayout = {
      outline: {
        vertices: [
          [0, 0],
          [40, 0],
          [40, 30],
          [0, 30],
        ],
      },
      stackup: TWO_LAYER_STACKUP,
      traces: [
        {
          start: [10, 10],
          end: [20, 10],
          width: 0.25,
          layer: "TopCopper",
          net: "NET_A",
        },
      ],
      pads: [
        {
          center: [10, 10],
          shape: "roundrect",
          width: 0.8,
          height: 0.9,
          drill: 0,
          layer: "TopCopper",
          net: "NET_A",
          component: "R1",
        },
        {
          center: [20, 10],
          shape: "roundrect",
          width: 0.8,
          height: 0.9,
          drill: 0,
          layer: "TopCopper",
          net: "NET_A",
          component: "R2",
        },
      ],
      vias: [],
      netlist: {
        components: [
          {
            name: "R1",
            pins: ["1", "2"],
            placement: { footprint: "0603", layer: "TopCopper", x: 10, y: 10, angle: 0 },
          },
          {
            name: "R2",
            pins: ["1", "2"],
            placement: { footprint: "0603", layer: "TopCopper", x: 20, y: 10, angle: 0 },
          },
        ],
        nets: [
          {
            id: "NET_A",
            pins: [
              { name: "R1.1", component: "R1", localName: "1" },
              { name: "R2.1", component: "R2", localName: "1" },
            ],
          },
        ],
        totalPins: 4,
        totalConnections: 1,
      },
    };

    const revised: PCBLayout = {
      ...base,
      vias: [{ center: [15, 10], drill: 0.3, annularRing: 0.15, net: "NET_A" }],
      netlist: {
        components: [
          {
            name: "R1",
            pins: ["1", "2"],
            placement: { footprint: "0805", layer: "TopCopper", x: 10, y: 10, angle: 0 },
          },
        ],
        nets: [
          {
            id: "NET_A",
            pins: [
              { name: "R1.1", component: "R1", localName: "1" },
              { name: "R1.2", component: "R1", localName: "2" },
            ],
          },
        ],
        totalPins: 2,
        totalConnections: 1,
      },
    };

    const diff = computeSemanticHardwareDiff(base, revised);
    assert.deepEqual(diff.removedComponents, ["R2"]);
    assert.deepEqual(diff.changedFootprints, [{ refDes: "R1", beforeFootprint: "0603", afterFootprint: "0805" }]);
    assert.deepEqual(diff.modifiedNets, [{ netId: "NET_A", addedPins: ["R1.2"], removedPins: ["R2.1"] }]);
    assert.equal(diff.viaCountDelta, 1);
    assert.equal(diff.movedComponents.length, 0);
  });
});

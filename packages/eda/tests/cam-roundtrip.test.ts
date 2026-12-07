// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verifyCamRoundTrip } from "../src/ecad/cam-roundtrip.js";
import type { PCBLayout } from "../src/ecad/gerber.js";

function createValidLayout(): PCBLayout {
  return {
    traces: [
      { start: [10, 10], end: [20, 10], width: 0.25, layer: "TopCopper", net: "VIN" },
      { start: [20, 10], end: [30, 10], width: 0.25, layer: "BottomCopper", net: "GND" },
    ],
    pads: [
      {
        center: [10, 10],
        shape: "rect",
        width: 1.2,
        height: 0.8,
        drill: 0,
        layer: "TopCopper",
        net: "VIN",
        component: "R1",
      },
      {
        center: [14, 10],
        shape: "rect",
        width: 1.2,
        height: 0.8,
        drill: 0,
        layer: "TopCopper",
        net: "MID",
        component: "R1",
      },
      {
        center: [26, 10],
        shape: "circle",
        width: 1.6,
        height: 1.6,
        drill: 0.8,
        layer: "TopCopper",
        net: "MID",
        component: "R2",
      },
      {
        center: [30, 10],
        shape: "rect",
        width: 1.2,
        height: 0.8,
        drill: 0,
        layer: "BottomCopper",
        net: "GND",
        component: "R2",
      },
    ],
    vias: [{ center: [20, 10], drill: 0.3, annularRing: 0.15, net: "VIN" }],
    outline: {
      vertices: [
        [0, 0],
        [40, 0],
        [40, 25],
        [0, 25],
      ],
    },
    netlist: {
      nets: [
        {
          id: "VIN",
          pins: [{ name: "R1.1", component: "R1", localName: "1" }],
        },
        {
          id: "MID",
          pins: [
            { name: "R1.2", component: "R1", localName: "2" },
            { name: "R2.1", component: "R2", localName: "1" },
          ],
        },
        {
          id: "GND",
          pins: [{ name: "R2.2", component: "R2", localName: "2" }],
        },
      ],
      components: [
        {
          name: "R1",
          pins: ["1", "2"],
          placement: { footprint: "R_0603", layer: "TopCopper", x: 12, y: 10, angle: 0 },
        },
        {
          name: "R2",
          pins: ["1", "2"],
          placement: { footprint: "R_0805", layer: "TopCopper", x: 28, y: 10, angle: 0 },
        },
      ],
      totalPins: 4,
      totalConnections: 1,
    },
  };
}

describe("CAM Round-Trip Verifier", () => {
  it("passes full Gerber, Excellon, ODB++, IPC-2581, LVS, and cross-format parity for a valid layout", () => {
    const layout = createValidLayout();
    const report = verifyCamRoundTrip(layout, { boardName: "TwoResistorBoard" });

    assert.equal(report.passed, true, `Unexpected discrepancies: ${JSON.stringify(report.discrepancies)}`);
    assert.equal(report.discrepancies.filter((d) => d.severity === "error").length, 0);

    // Gerber & Excellon
    assert.equal(report.gerber.enabled, true);
    assert.equal(report.gerber.passed, true);
    assert.ok(report.gerber.fileCount >= 4);
    assert.equal(report.gerber.traceCount, 2);
    assert.equal(report.gerber.padCount, 6); // 4 pads + 2 via flashes (TopCopper + BottomCopper)
    assert.equal(report.gerber.drillCount, 2); // 1 via + 1 thru-hole pad (drill > 0)

    // ODB++
    assert.equal(report.odb.enabled, true);
    assert.equal(report.odb.passed, true);
    assert.equal(report.odb.lvsPassed, true);
    assert.equal(report.odb.traceCount, 2);
    assert.equal(report.odb.padCount, 5); // 4 pads + 1 via flash on top_copper
    assert.equal(report.odb.netCount, 3);

    // IPC-2581
    assert.equal(report.ipc2581.enabled, true);
    assert.equal(report.ipc2581.passed, true);
    assert.equal(report.ipc2581.lvsPassed, true);
    assert.equal(report.ipc2581.traceCount, 2);
    assert.equal(report.ipc2581.padCount, 4);
    assert.equal(report.ipc2581.viaCount, 1);
    assert.equal(report.ipc2581.netCount, 3);

    // Cross-Format Parity
    assert.equal(report.crossFormatParity.enabled, true);
    assert.equal(report.crossFormatParity.passed, true);
  });

  it("handles empty and malformed layouts defensively with structured discrepancies", () => {
    const emptyLayout: PCBLayout = {
      traces: [],
      pads: [],
      vias: [],
      outline: null,
      netlist: {
        nets: [],
        components: [],
        totalPins: 0,
        totalConnections: 0,
      },
    };

    const report = verifyCamRoundTrip(emptyLayout);
    assert.equal(report.passed, false);
    assert.equal(report.gerber.passed, false);
    assert.equal(report.odb.passed, false);
    assert.equal(report.ipc2581.passed, false);
    assert.ok(report.discrepancies.length > 0);
    assert.ok(report.discrepancies.some((d) => d.severity === "error" && d.stage === "gerber"));
    assert.ok(report.discrepancies.some((d) => d.severity === "error" && d.stage === "odb"));
    assert.ok(report.discrepancies.some((d) => d.severity === "error" && d.stage === "ipc2581"));

    // Runtime-malformed partial object should also not throw
    const malformed = {
      traces: undefined,
      pads: undefined,
      vias: undefined,
      outline: { vertices: [[0, 0]] },
      netlist: undefined,
    } as unknown as PCBLayout;

    const malformedReport = verifyCamRoundTrip(malformed);
    assert.equal(malformedReport.passed, false);
    assert.ok(malformedReport.discrepancies.some((d) => d.severity === "error"));
  });

  it("respects stage enable/disable options", () => {
    const layout = createValidLayout();
    const report = verifyCamRoundTrip(layout, {
      verifyGerber: true,
      verifyOdb: false,
      verifyIpc2581: false,
      verifyCrossFormatParity: false,
    });

    assert.equal(report.passed, true);
    assert.equal(report.gerber.enabled, true);
    assert.equal(report.gerber.passed, true);
    assert.equal(report.odb.enabled, false);
    assert.equal(report.ipc2581.enabled, false);
    assert.equal(report.crossFormatParity.enabled, false);
  });
});

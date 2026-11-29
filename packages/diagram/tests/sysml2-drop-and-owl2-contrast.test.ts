// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { prepareDiagramRenderModel } from "../src/canvas-render-normalize.js";
import type { Graph, RenderDiagramInput } from "../src/canvas-types.js";

const mockGraph = {} as unknown as Graph;

describe("SysML2 explicit drop layout, header sync, and OWL2 dark-mode contrast", () => {
  it("preserves explicit sidecar positions on package children without subDagre overwriting them", () => {
    const input: RenderDiagramInput = {
      nodes: [
        {
          id: "n_1",
          x: 100,
          y: 80,
          width: 420,
          height: 300,
          autoLayout: false,
          data: { name: "ElectricPowertrain", hasExplicitPosition: true },
          attrs: {
            body: { fill: "#ffffff", stroke: "#475569" },
            tab: { width: 180, height: 32 },
          },
        },
        {
          id: "n_2",
          parent: "n_1",
          x: 140,
          y: 160,
          width: 240,
          height: 80,
          autoLayout: false,
          data: { name: "battery", hasExplicitPosition: true },
          attrs: {
            body: { fill: "#ffffff", stroke: "#059669" },
            headerBody: { d: "M 0 6 A 6 6 0 0 1 6 0 L 174 0 A 6 6 0 0 1 180 6 L 180 46 L 0 46 Z", fill: "#ecfdf5" },
            headerSep: { x1: 0, y1: 46, x2: 180, y2: 46, stroke: "#059669" },
            label: { text: "battery : BatteryPack", fill: "#0f172a" },
            entry_0: { text: "ElectricPowertrain::BatteryPack", fill: "#334155" },
          },
        },
      ],
      edges: [],
    };

    const result = prepareDiagramRenderModel(mockGraph, input, true);
    const pkg = result.nodes.find((n) => n.id === "n_1");
    const child = result.nodes.find((n) => n.id === "n_2");
    assert.ok(pkg && child);

    // Explicit positions must be preserved verbatim (not overwritten by subDagre)
    assert.equal(pkg.x, 100);
    assert.equal(pkg.y, 80);
    assert.equal(pkg.width, 420);
    assert.equal(pkg.height, 300);
    assert.equal(child.x, 140);
    assert.equal(child.y, 160);

    // Header band path and separator must match the final 240px width (not stale 180px)
    const headerBody = child.attrs?.["headerBody"] as { d?: string } | undefined;
    const headerSep = child.attrs?.["headerSep"] as { x2?: number } | undefined;
    assert.ok(
      headerBody?.d?.includes("L 234 0 A 6 6 0 0 1 240 6 L 240 46"),
      `Expected synced headerBody d, got: ${headerBody?.d}`,
    );
    assert.equal(headerSep?.x2, 240);

    // Compartment entry_0 must be adapted as crisp light text in dark mode (not inverted as dark fill)
    const entry0 = child.attrs?.["entry_0"] as { fill?: string } | undefined;
    assert.ok(entry0?.fill?.startsWith("rgb("));
    const rgbMatch = entry0?.fill?.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
    assert.ok(rgbMatch);
    const avgLum = (Number(rgbMatch[1]) + Number(rgbMatch[2]) + Number(rgbMatch[3])) / 3;
    assert.ok(avgLum > 200, `Expected bright compartment text in dark mode, got ${entry0?.fill}`);
  });

  it("renders light-base OWL2 cards as dark charcoal with bright white text in dark mode", () => {
    const input: RenderDiagramInput = {
      nodes: [
        {
          id: ":AvionicsLRU",
          x: 0,
          y: 0,
          width: 200,
          height: 68,
          autoLayout: true,
          attrs: {
            body: { fill: "#ffffff", stroke: "#ca8a04", rx: 8, ry: 8 },
            headerBand: { fill: "#ca8a04", fillOpacity: 0.14 },
            header: { text: "«owl:Class»", fill: "#ca8a04" },
            label: { text: "AvionicsLRU", fill: "#0f172a" },
            entry_0: { text: "mtbfHours : xsd:double", fill: "#334155" },
          },
        },
      ],
      edges: [],
    };

    const result = prepareDiagramRenderModel(mockGraph, input, true);
    const node = result.nodes[0];
    assert.ok(node);

    const bodyFill = String((node.attrs?.["body"] as { fill?: string } | undefined)?.fill ?? "");
    const labelFill = String((node.attrs?.["label"] as { fill?: string } | undefined)?.fill ?? "");

    const bodyRgb = bodyFill.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
    const labelRgb = labelFill.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
    assert.ok(bodyRgb, `Expected rgb() body fill, got ${bodyFill}`);
    assert.ok(labelRgb, `Expected rgb() label fill, got ${labelFill}`);

    const bodyAvg = (Number(bodyRgb[1]) + Number(bodyRgb[2]) + Number(bodyRgb[3])) / 3;
    const labelAvg = (Number(labelRgb[1]) + Number(labelRgb[2]) + Number(labelRgb[3])) / 3;

    // Dark charcoal card (NOT light grey > 120!) and crisp bright white text (> 210)
    assert.ok(bodyAvg < 60, `Expected dark card fill in dark mode, got ${bodyFill}`);
    assert.ok(labelAvg > 210, `Expected bright label text in dark mode, got ${labelFill}`);
  });
});

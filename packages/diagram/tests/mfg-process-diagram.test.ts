// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildManufacturingProcessDiagramSvg,
  buildManufacturingProcessGraph,
  type MfgDiagramEdge,
  type MfgDiagramNode,
} from "../src/mfg-process-diagram-builder.js";

describe("Manufacturing Process Plan Diagram Builder", () => {
  const sampleNodes: MfgDiagramNode[] = [
    {
      id: "op_rough",
      kind: "ump",
      label: "5-Axis Rough Milling",
      umpPackage: "@mfg/ump-milling",
      toolPackage: "@mfg/tool-endmill-12mm",
      materialPackage: "@mfg/mat-ti6al4v",
      cycleTimeSec: 420,
      energyKwh: 3.4,
      co2Kg: 1.5,
    },
    {
      id: "op_inspect",
      kind: "inspect",
      label: "CMM Bore Inspection",
      cycleTimeSec: 95,
      inSpec: false,
    },
    {
      id: "op_join",
      kind: "join",
      label: "EBW Flange Join",
      cycleTimeSec: 180,
      energyKwh: 1.9,
      co2Kg: 0.85,
      inSpec: true,
    },
  ];

  const sampleEdges: MfgDiagramEdge[] = [
    { fromId: "op_rough", toId: "op_inspect", kind: "flow", label: "semi-finish" },
    { fromId: "op_inspect", toId: "op_join", kind: "flow", label: "pass" },
    { fromId: "op_inspect", toId: "op_rough", kind: "rework", label: "re-cut" },
  ];

  it("computes layered left-to-right graph layout positions ignoring rework back-edges", () => {
    const model = buildManufacturingProcessGraph({
      planId: "PLAN-TI-001",
      planName: "Impeller Housing Process Plan",
      nodes: sampleNodes,
      edges: sampleEdges,
    });

    assert.strictEqual(model.planId, "PLAN-TI-001");
    assert.strictEqual(model.planName, "Impeller Housing Process Plan");
    assert.strictEqual(model.nodes.length, 3);
    assert.strictEqual(model.edges.length, 3);
    assert.ok(model.width > 0 && model.height > 0);

    const byId = new Map(model.nodes.map((n) => [n.id, n]));
    const rough = byId.get("op_rough")!;
    const inspect = byId.get("op_inspect")!;
    const join = byId.get("op_join")!;

    assert.ok(rough.x < inspect.x, "Inspect node should be placed to the right of rough node");
    assert.ok(inspect.x < join.x, "Join node should be placed to the right of inspect node");
    assert.ok(rough.width > 0 && rough.height > 0);
  });

  it("stacks parallel branches vertically within the same topological column", () => {
    const model = buildManufacturingProcessGraph({
      planId: "PLAN-PAR",
      planName: "Parallel Branch Plan",
      nodes: [
        { id: "n1", kind: "ump", label: "Start Mill" },
        { id: "n2a", kind: "inspect", label: "Inspect A", inSpec: true },
        { id: "n2b", kind: "inspect", label: "Inspect B", inSpec: true },
        { id: "n3", kind: "join", label: "Final Join" },
      ],
      edges: [
        { fromId: "n1", toId: "n2a", kind: "flow" },
        { fromId: "n1", toId: "n2b", kind: "flow" },
        { fromId: "n2a", toId: "n3", kind: "flow" },
        { fromId: "n2b", toId: "n3", kind: "flow" },
      ],
    });

    const byId = new Map(model.nodes.map((n) => [n.id, n]));
    const a = byId.get("n2a")!;
    const b = byId.get("n2b")!;
    assert.strictEqual(a.x, b.x, "Parallel nodes should share the same X column");
    assert.ok(a.y < b.y, "Second parallel branch should sit below the first");
  });

  it("renders valid SVG with node cards, UMP/tool/material tags, KPI badges, and dashed amber rework arrow", () => {
    const svg = buildManufacturingProcessDiagramSvg({
      planId: "PLAN-TI-001",
      planName: "Impeller & Housing <Plan>",
      nodes: sampleNodes,
      edges: sampleEdges,
      theme: "light",
    });

    assert.ok(svg.startsWith("<svg"), "Output should start with <svg");
    assert.ok(svg.endsWith("</svg>"), "Output should end with </svg>");
    assert.ok(svg.includes("Impeller &amp; Housing &lt;Plan&gt;"), "Plan name should be XML-escaped");
    assert.ok(svg.includes("5-Axis Rough Milling"), "Should include node label");
    assert.ok(svg.includes("UMP: @mfg/ump-milling"), "Should include UMP package tag");
    assert.ok(svg.includes("Tool: @mfg/tool-endmill-12mm"), "Should include tool tag");
    assert.ok(svg.includes("Mat: @mfg/mat-ti6al4v"), "Should include material tag");
    assert.ok(svg.includes("420s"), "Should include cycle time KPI badge");
    assert.ok(svg.includes("3.4 kWh"), "Should include energy KPI badge");
    assert.ok(svg.includes("1.5 kg CO2"), "Should include CO2 KPI badge");
    assert.ok(svg.includes("OUT OF SPEC"), "Should include out-of-spec badge");
    assert.ok(svg.includes("IN SPEC"), "Should include in-spec badge");
    assert.ok(svg.includes('stroke-dasharray="6 4"'), "Rework edge must be dashed");
    assert.ok(svg.includes("#d97706"), "Light-theme rework edge must use amber stroke");
    assert.ok(svg.includes('marker-end="url(#mfg-arrow-rework)"'), "Rework edge must use rework arrowhead");
    assert.ok(svg.includes('marker-end="url(#mfg-arrow-flow)"'), "Flow edge must use flow arrowhead");
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later

import { renderPolyglotDiagramToSvg } from "@modelscript/diagram";
import type { DiagramBackendHost } from "@modelscript/diagram/protocol";
import assert from "node:assert";
import { describe, it } from "node:test";
import { createOpenDriveDiagramBackend } from "../src/diagram-backend.js";
import { renderOpenDriveSvg } from "../src/diagram/index.js";
import { parseOpenDrive } from "../src/parser/index.js";

const sampleXml = `<?xml version="1.0" encoding="UTF-8"?>
<OpenDRIVE>
  <header revMajor="1" revMinor="6" name="Highway_Visual"/>
  <road id="1" name="Main_Route" length="100.0" junction="-1">
    <link>
      <successor elementType="road" elementId="2" contactPoint="start"/>
    </link>
    <planView>
      <geometry s="0" x="0" y="0" hdg="0" length="50"><line/></geometry>
      <geometry s="50" x="50" y="0" hdg="0" length="50"><arc curvature="0.02"/></geometry>
    </planView>
    <lanes>
      <laneSection s="0">
        <left><lane id="1" type="driving"><width sOffset="0" a="3.5" b="0" c="0" d="0"/></lane></left>
        <center><lane id="0" type="none"/></center>
        <right><lane id="-1" type="driving"><width sOffset="0" a="3.5" b="0" c="0" d="0"/></lane></right>
      </laneSection>
    </lanes>
  </road>
  <road id="2" name="Exit_Ramp" length="80.0" junction="20">
    <planView>
      <geometry s="0" x="100" y="0" hdg="0" length="80"><line/></geometry>
    </planView>
    <lanes>
      <laneSection s="0">
        <center><lane id="0" type="none"/></center>
        <right><lane id="-1" type="driving"><width sOffset="0" a="3.5" b="0" c="0" d="0"/></lane></right>
      </laneSection>
    </lanes>
  </road>
  <junction id="20" name="Junction_A">
    <connection id="0" incomingRoad="1" connectingRoad="2" contactPoint="start"/>
    <connection id="1" incomingRoad="1" connectingRoad="999" contactPoint="start"/>
  </junction>
</OpenDRIVE>`;

function createTestHost(docs: Map<string, string>): DiagramBackendHost {
  return {
    getDocumentText: (uri: string) => docs.get(uri),
    documents: {
      get: (uri: string) => {
        const text = docs.get(uri);
        return text !== undefined ? { getText: () => text } : undefined;
      },
    },
  } as unknown as DiagramBackendHost;
}

describe("OpenDRIVE Vector SVG Road Visualizer", () => {
  it("renders well-formed dark-mode SVG markup with asphalt and reference lines", () => {
    const doc = parseOpenDrive(sampleXml);
    const svg = renderOpenDriveSvg(doc, { theme: "dark" });

    assert(svg.startsWith("<svg"), "Must start with <svg root tag");
    assert(svg.endsWith("</svg>"), "Must end with </svg> close tag");
    assert(svg.includes("viewBox="), "Must contain dynamic viewBox");
    assert(svg.includes("<polygon"), "Must contain asphalt road polygon");
    assert(svg.includes("<path"), "Must contain road center line path");
    assert(svg.includes("#f59e0b") || svg.includes("#d97706"), "Must contain yellow/golden center line");
    assert(svg.includes("Main_Route (#1)"), "Must render road label");
    assert(svg.includes("Junction 20"), "Must render junction badge");
  });

  it("supports light mode theme rendering", () => {
    const doc = parseOpenDrive(sampleXml);
    const svg = renderOpenDriveSvg(doc, { theme: "light" });

    assert(svg.includes("#f8fafc"), "Must use light background color");
    assert(svg.includes("<polygon"), "Must render asphalt polygon in light mode");
  });
});

describe("OpenDRIVE Canonical Diagram Backend", () => {
  it("emits canonical DiagramNode and DiagramEdge schema and renders via renderPolyglotDiagramToSvg", async () => {
    const uri = "file:///highway.xodr";
    const backend = createOpenDriveDiagramBackend(createTestHost(new Map([[uri, sampleXml]])));
    const data = await backend.getData({ uri });

    assert(data !== null, "getData must return DiagramData");
    assert.strictEqual(data.nodes.length, 3, "Expected 2 roads + 1 junction");
    assert.strictEqual(data.edges.length, 2, "Expected 1 road successor edge + 1 valid junction connection");

    for (const node of data.nodes) {
      assert.strictEqual(typeof node.x, "number");
      assert.strictEqual(typeof node.y, "number");
      assert.strictEqual(typeof node.width, "number");
      assert.strictEqual(typeof node.height, "number");
      assert(Number.isFinite(node.x) && Number.isFinite(node.y), `Finite coords for ${node.id}`);
      assert(node.width > 0 && node.height > 0, `Positive dimensions for ${node.id}`);
      assert(node.attrs?.label?.text, `Label text required for ${node.id}`);
      assert(node.ports && !Array.isArray(node.ports) && Array.isArray(node.ports.items), "Canonical ports object");
      assert(node.ports.items.length > 0, `Ports expected on ${node.id}`);
      for (const port of node.ports.items) {
        assert(Number.isFinite(port.args.x) && Number.isFinite(port.args.y), `Finite port args on ${port.id}`);
      }
    }

    const road1 = data.nodes.find((n) => n.id === "road_1")!;
    assert.strictEqual(road1.attrs?.label?.text, "Main_Route (#1)");

    const nodeIds = new Set(data.nodes.map((n) => n.id));
    for (const edge of data.edges) {
      assert.strictEqual(typeof edge.source, "object");
      assert.strictEqual(typeof edge.target, "object");
      assert(nodeIds.has(edge.source.cell), `Valid source cell ${edge.source.cell}`);
      assert(nodeIds.has(edge.target.cell), `Valid target cell ${edge.target.cell}`);
      assert(edge.source.port, "Edge source port must be specified");
      assert(edge.target.port, "Edge target port must be specified");
      assert(edge.attrs?.line?.stroke, "Edge line attrs required");
    }

    const svgLight = renderPolyglotDiagramToSvg(data, { theme: "light" });
    const svgDark = renderPolyglotDiagramToSvg(data, { theme: "dark" });
    assert(svgLight.includes("<svg") && svgLight.includes("Main_Route (#1)"));
    assert(svgDark.includes("<svg") && svgDark.includes("Junction Junction_A"));
    assert.notStrictEqual(svgLight, svgDark);
  });

  it("emits canonical DiagramData on drillDown into road planView geometries", async () => {
    const uri = "file:///highway.xodr";
    const backend = createOpenDriveDiagramBackend(createTestHost(new Map([[uri, sampleXml]])));
    const drill = await backend.drillDown!({ uri, nodeId: "road_1" });

    assert(drill !== null && drill.data !== null);
    assert.strictEqual(drill.data.nodes.length, 2);
    assert.strictEqual(drill.data.edges.length, 1);

    for (const node of drill.data.nodes) {
      assert(Number.isFinite(node.x) && Number.isFinite(node.y));
      assert(node.width > 0 && node.height > 0);
      assert(node.attrs?.label?.text);
      assert(Array.isArray(node.ports.items) && node.ports.items.length === 2);
    }

    const flow = drill.data.edges[0]!;
    assert.strictEqual(flow.source.cell, "geom_0");
    assert.strictEqual(flow.source.port, "out");
    assert.strictEqual(flow.target.cell, "geom_1");
    assert.strictEqual(flow.target.port, "in");
  });
});

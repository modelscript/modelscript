// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import type { DiagramData } from "../src/protocol.js";
import {
  cellsToDiagramData,
  type RawGraphCell,
  renderCellsSvg,
  renderDiagramDataToSvg,
  renderPolyglotDiagramToSvg,
} from "../src/svg-renderer.js";

describe("Headless SVG Renderer (Zero DOM)", () => {
  const sampleDiagram: DiagramData = {
    coordinateSystem: { x: 0, y: 0, width: 800, height: 600 },
    diagramBackground: null,
    nodes: [
      {
        id: "n_1",
        x: 100,
        y: 100,
        width: 200,
        height: 120,
        shape: "rect",
        attrs: {
          body: { fill: "#1e293b", stroke: "#38bdf8", rx: 6, ry: 6 },
          label: { text: "PumpController" },
        },
        data: {
          ruleName: "PartDefinition",
          multiplicity: 3,
          sections: [
            { header: "attributes", entries: ["pressure : Real", "flowRate : Real"] },
            { header: "operations", entries: ["startPump()", "stopPump()"] },
          ],
        },
        ports: {
          groups: {},
          items: [{ id: "p1", group: "out", args: { x: 200, y: 60 } }],
        },
      },
      {
        id: "n_2",
        x: 450,
        y: 100,
        width: 160,
        height: 80,
        shape: "rect",
        attrs: {
          body: { fill: "#1e293b", stroke: "#38bdf8", rx: 6, ry: 6 },
          label: { text: "Valve" },
        },
        ports: {
          groups: {},
          items: [{ id: "p2", group: "in", args: { x: 0, y: 40 } }],
        },
      },
    ],
    edges: [
      {
        id: "e_1",
        source: { cell: "n_1", port: "p1" },
        target: { cell: "n_2", port: "p2" },
        connector: "jumpover",
        attrs: {
          line: {
            stroke: "#38bdf8",
            strokeWidth: 2,
            targetMarker: { name: "classic" },
            sourceMarker: { name: "diamond" },
          },
        },
        labels: [{ attrs: { text: { text: "fluid_flow" } } }],
      },
    ],
  };

  it("renders pure SVG XML string with nodes, compartments, and markers", () => {
    const svg = renderPolyglotDiagramToSvg(sampleDiagram, { theme: "dark" });
    assert.ok(svg.startsWith("<svg"), "Output must start with <svg");
    assert.ok(svg.endsWith("</svg>"), "Output must end with </svg>");
    assert.ok(svg.includes("viewBox="), "Must contain viewBox");
    assert.ok(svg.includes("PumpController"), "Must contain node title");
    assert.ok(svg.includes("pressure : Real"), "Must contain compartment attribute");
    assert.ok(svg.includes("startPump()"), "Must contain compartment operation");
    assert.ok(svg.includes("fluid_flow"), "Must contain edge label");
    assert.ok(svg.includes("marker-classic"), "Must contain marker def");
    assert.ok(svg.includes("marker-diamond"), "Must contain diamond marker");
  });

  it("renders 2.5D multiplicity cascade shadows for arrayed nodes", () => {
    const svg = renderPolyglotDiagramToSvg(sampleDiagram, { theme: "dark" });
    // Should render offset shadow rectangles with opacity 0.4 and 0.7
    assert.ok(svg.includes('opacity="0.4"'), "Must render 2.5D background shadow card");
    assert.ok(svg.includes('opacity="0.7"'), "Must render 2.5D midground shadow card");
  });

  it("supports light theme rendering", () => {
    const svg = renderPolyglotDiagramToSvg(sampleDiagram, { theme: "light" });
    assert.ok(svg.includes("background-color: #ffffff"), "Light theme must use white background");
  });

  it("renders procedural 3D lighting gradients in SVG defs", () => {
    const svg = renderPolyglotDiagramToSvg(sampleDiagram);
    assert.ok(svg.includes('id="grad-cylinder-horizontal"'), "Must include horizontal cylinder 3D shader");
    assert.ok(svg.includes('id="grad-cylinder-vertical"'), "Must include vertical cylinder 3D shader");
    assert.ok(svg.includes('id="grad-sphere"'), "Must include spherical 3D lighting shader");
  });

  it("renders smooth Catmull-Rom cubic Bezier spline for smooth connectors", () => {
    const bezierDiagram: DiagramData = {
      nodes: [
        { id: "a", x: 10, y: 10, width: 50, height: 50, shape: "rect" },
        { id: "b", x: 200, y: 100, width: 50, height: 50, shape: "rect" },
      ],
      edges: [
        {
          id: "e1",
          source: { cell: "a", port: "" },
          target: { cell: "b", port: "" },
          connector: "smooth",
          vertices: [
            { x: 50, y: 30 },
            { x: 100, y: 80 },
            { x: 150, y: 40 },
            { x: 200, y: 100 },
          ],
          attrs: { line: { stroke: "#38bdf8", strokeWidth: 2 } },
        },
      ],
    };

    const svg = renderPolyglotDiagramToSvg(bezierDiagram);
    assert.ok(svg.includes("<path"), "Bezier edge must render as an SVG path");
    assert.ok(svg.includes(" C "), "Smooth Bezier curve must contain cubic Bezier 'C' commands");
  });

  it("renders embedded raster image icons with xlink:href", () => {
    const iconDiagram: DiagramData = {
      nodes: [
        {
          id: "n_icon",
          x: 20,
          y: 20,
          width: 80,
          height: 80,
          shape: "rect",
          attrs: {
            icon: {
              href: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
              refWidth: "32",
              refHeight: "32",
            },
          },
        },
      ],
      edges: [],
    };

    const svg = renderPolyglotDiagramToSvg(iconDiagram);
    assert.ok(svg.includes("<image"), "Must render <image> SVG element");
    assert.ok(svg.includes("data:image/png;base64"), "Must include image data URI");
  });

  it("auto-grids unplaced (0,0) nodes and resolves markup.children for OWL 2 / SSP diagrams", () => {
    const unplacedDiagram: DiagramData = {
      nodes: [
        {
          id: "cls1",
          x: 0,
          y: 0,
          width: 140,
          height: 50,
          autoLayout: true,
          properties: { name: "Vehicle", className: "Class" } as any,
          markup: {
            tagName: "g",
            children: [
              { tagName: "rect", selector: "body", attrs: { fill: "#1e293b", stroke: "#569cd6" } },
              { tagName: "text", selector: "header", textContent: "«class»" },
              { tagName: "text", selector: "label", textContent: "Vehicle" },
            ],
          } as any,
        },
        {
          id: "cls2",
          x: 0,
          y: 0,
          width: 140,
          height: 50,
          autoLayout: true,
          properties: { name: "Sedan", className: "Class" } as any,
          markup: {
            tagName: "g",
            children: [
              { tagName: "rect", selector: "body", attrs: { fill: "#1e293b", stroke: "#569cd6" } },
              { tagName: "text", selector: "header", textContent: "«class»" },
              { tagName: "text", selector: "label", textContent: "Sedan" },
            ],
          } as any,
        },
      ],
      edges: [
        {
          id: "sub1",
          source: { cell: "cls2", port: "right" },
          target: { cell: "cls1", port: "left" },
          attrs: { line: { stroke: "#569cd6", strokeWidth: 1.5 } },
        },
      ],
    };

    const svg = renderDiagramDataToSvg(unplacedDiagram, { theme: "dark" });
    assert.ok(svg.includes("Vehicle"), "Must render Vehicle node title");
    assert.ok(svg.includes("Sedan"), "Must render Sedan node title");
    assert.ok(svg.includes("«class»"), "Must render header stereotype from markup.children");
    assert.ok(!svg.includes('transform="translate(0, 0)"'), "Unplaced nodes should be auto-gridded away from (0, 0)");
  });

  it("renders semicircular wire jumpover bridge in SVG and suppresses it over solder dots", () => {
    // 2 crossing edges:
    // e_h from (0, 100) to (200, 100) [horizontal]
    // e_v from (100, 0) to (100, 200) [vertical]
    const crossingDiagram: DiagramData = {
      nodes: [
        { id: "n_left", x: 0, y: 100, width: 20, height: 20, ports: { items: [{ id: "p", args: { x: 20, y: 10 } }] } },
        {
          id: "n_right",
          x: 180,
          y: 100,
          width: 20,
          height: 20,
          ports: { items: [{ id: "p", args: { x: 0, y: 10 } }] },
        },
        { id: "n_top", x: 100, y: 0, width: 20, height: 20, ports: { items: [{ id: "p", args: { x: 10, y: 20 } }] } },
        {
          id: "n_bottom",
          x: 100,
          y: 180,
          width: 20,
          height: 20,
          ports: { items: [{ id: "p", args: { x: 10, y: 0 } }] },
        },
      ],
      edges: [
        {
          id: "e_h",
          source: { cell: "n_left", port: "p" },
          target: { cell: "n_right", port: "p" },
          connector: "jumpover",
          vertices: [],
        },
        {
          id: "e_v",
          source: { cell: "n_top", port: "p" },
          target: { cell: "n_bottom", port: "p" },
          connector: "jumpover",
          vertices: [],
        },
      ],
    };

    const svgWithJump = renderPolyglotDiagramToSvg(crossingDiagram);
    assert.ok(svgWithJump.includes("A 5 5"), "Must render jumpover arc bridge in SVG");

    // Now add a solder dot at the crossing (110, 110)
    const diagramWithSolderDot: DiagramData = {
      ...crossingDiagram,
      nodes: [...crossingDiagram.nodes, { id: "solder_dot_1", x: 107, y: 107, width: 6, height: 6 }],
    };

    const svgWithDot = renderPolyglotDiagramToSvg(diagramWithSolderDot);
    assert.ok(!svgWithDot.includes("A 5 5"), "Must suppress jumpover arc when a solder dot is present at the junction");
  });

  it("preserves { x, y } point endpoints in cellsToDiagramData and renders accurate paths in renderCellsSvg", () => {
    const cells: RawGraphCell[] = [
      {
        id: "bus_1",
        shape: "rect",
        x: 40,
        y: 60,
        width: 80,
        height: 40,
        label: "Bus 1",
      },
      {
        id: "edge_point_to_point",
        shape: "edge",
        source: { x: 10, y: 25 },
        target: { x: 350, y: 220 },
      },
      {
        id: "edge_node_to_point",
        shape: "edge",
        source: { cell: "bus_1" },
        target: { x: 260, y: 80 },
      },
      {
        id: "edge_point_to_node",
        shape: "edge",
        source: { x: 20, y: 80 },
        target: "bus_1",
      },
    ];

    const diagram = cellsToDiagramData({ cells });
    assert.strictEqual(diagram.edges.length, 3);

    const p2p = diagram.edges.find((e) => e.id === "edge_point_to_point")!;
    assert.deepStrictEqual(p2p.source, { x: 10, y: 25 });
    assert.deepStrictEqual(p2p.target, { x: 350, y: 220 });
    assert.ok(!("cell" in p2p.source), "Point source must not be coerced to { cell: '' }");
    assert.ok(!("cell" in p2p.target), "Point target must not be coerced to { cell: '' }");

    const n2p = diagram.edges.find((e) => e.id === "edge_node_to_point")!;
    assert.ok("cell" in n2p.source && n2p.source.cell === "bus_1");
    assert.deepStrictEqual(n2p.target, { x: 260, y: 80 });

    const p2n = diagram.edges.find((e) => e.id === "edge_point_to_node")!;
    assert.deepStrictEqual(p2n.source, { x: 20, y: 80 });
    assert.ok("cell" in p2n.target && p2n.target.cell === "bus_1");

    const svg = renderCellsSvg({ cells }, { theme: "dark" });
    assert.ok(!/\b(?:NaN|Infinity|undefined)\b/.test(svg), "Rendered SVG must not contain NaN, Infinity, or undefined");
    assert.ok(svg.includes("M 10 25"), "Point-to-point edge must start at source point (10, 25)");
    assert.ok(svg.includes("350 220"), "Point-to-point edge must end at target point (350, 220)");
    assert.ok(svg.includes("260 80"), "Node-to-point edge must end at target point (260, 80)");
    assert.ok(svg.includes("M 20 80"), "Point-to-node edge must start at source point (20, 80)");
    assert.ok(svg.includes('marker-end="url(#marker-classic)"'), "Edge markers must be rendered");

    // Verify viewBox expands to enclose out-of-node point endpoints (10,25) .. (350,220) with default padding 40
    const vbMatch = /viewBox="([^"]+)"/.exec(svg);
    assert.ok(vbMatch, "SVG must include viewBox");
    const [vbX, vbY, vbW, vbH] = vbMatch[1]!.split(/\s+/).map(Number);
    assert.ok(vbX! <= 10 - 40 && vbY! <= 25 - 40, "viewBox origin must cover min point endpoint");
    assert.ok(vbX! + vbW! >= 350 + 40 && vbY! + vbH! >= 220 + 40, "viewBox extent must cover max point endpoint");
  });
});

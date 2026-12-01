// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSpiceDiagram,
  formatSpiceValue,
  renderSpiceSvg,
  type SpiceCircuitLike,
} from "../src/spice-diagram-builder.js";
import { renderCellsSvg, type RawGraphCell } from "../src/svg-renderer.js";

const sampleRlcCircuit: SpiceCircuitLike = {
  title: "RLC Low-Pass Filter with Diode Clamp",
  components: [
    { name: "Vin", kind: "V", nodes: ["in", "0"], value: 5.0 },
    { name: "R1", kind: "R", nodes: ["in", "node1"], value: 1000 },
    { name: "L1", kind: "L", nodes: ["node1", "out"], value: 0.001 },
    { name: "C1", kind: "C", nodes: ["out", "0"], value: 1e-6 },
    { name: "D1", kind: "D", nodes: ["out", "0"], model: "1N4148" },
  ],
};

test("formatSpiceValue: Formats electrical engineering notation with metric prefixes", () => {
  assert.equal(formatSpiceValue(1000, "R"), "1.00kΩ");
  assert.equal(formatSpiceValue(1e-6, "C"), "1.00µF");
  assert.equal(formatSpiceValue(0.001, "L"), "1.00mH");
  assert.equal(formatSpiceValue(5, "V"), "5.00V");
  assert.equal(formatSpiceValue(0.02, "I"), "20.0mA");
});

test("buildSpiceDiagram: Generates X6 diagram cells for components and interconnected nets", () => {
  const diag = buildSpiceDiagram(sampleRlcCircuit);
  assert.equal(diag.title, "RLC Low-Pass Filter with Diode Clamp");

  // 5 components + net edges
  const comps = diag.cells.filter((c) => c.id.startsWith("comp_"));
  assert.equal(comps.length, 5);

  const r1 = comps.find((c) => c.id === "comp_R1");
  assert.ok(r1);
  assert.equal(r1.data?.["badge"], "RES");

  const wires = diag.cells.filter((c) => c.id.startsWith("wire_"));
  assert.ok(wires.length >= 3);
});

test("renderSpiceSvg: Renders IEEE Std 315 vector glyphs and computes topological solder dots", () => {
  const svg = renderSpiceSvg(sampleRlcCircuit);
  assert.ok(svg.startsWith("<?xml"));
  assert.ok(svg.includes("RLC Low-Pass Filter with Diode Clamp — SPICE Circuit Schematic"));

  // Check IEEE 315 vector glyphs
  assert.ok(svg.includes('<g id="comp_R1"'));
  // Resistor zig-zag path from resistorGlyph
  assert.ok(svg.includes("M 0,15 L 0,22 L -8,26 L 8,32"));
  // Capacitor parallel plates from capacitorGlyph
  assert.ok(svg.includes("plateTop") || svg.includes('x1="-12" y1="33"'));
  // Inductor coils from inductorGlyph
  assert.ok(svg.includes("A 6,6 0 0,1 0,34"));

  // Solder dots layer
  assert.ok(svg.includes('id="spice-wires-layer"'));
  assert.ok(svg.includes('id="spice-components-layer"'));
});

function boxesOverlap(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
  padding = 0,
): boolean {
  return !(
    a.x + a.width + padding <= b.x ||
    b.x + b.width + padding <= a.x ||
    a.y + a.height + padding <= b.y ||
    b.y + b.height + padding <= a.y
  );
}

test("buildSpiceDiagram & renderCellsSvg: Shunt RC lowpass topology has clean net label padding and GND drop clearance", () => {
  const lowpassCircuit: SpiceCircuitLike = {
    title: "A Simple AC Run",
    components: [
      { name: "V1", kind: "V", nodes: ["1", "0"], value: 0 },
      { name: "R1", kind: "R", nodes: ["1", "2"], value: 10000 },
      { name: "R2", kind: "R", nodes: ["2", "0"], value: 10000 },
      { name: "C1", kind: "C", nodes: ["2", "0"], value: 1e-9 },
    ],
  };

  const diag = buildSpiceDiagram(lowpassCircuit);
  const compNodes = diag.cells.filter((c) => c.id.startsWith("comp_"));
  const gndNode = diag.cells.find((c) => c.id === "gnd_0");

  assert.equal(compNodes.length, 4);
  assert.ok(gndNode && gndNode.x !== undefined && gndNode.y !== undefined, "Dedicated GND node should be present");

  const maxCompBottom = Math.max(...compNodes.map((c) => (c.y ?? 0) + (c.height ?? 0)));
  assert.ok(
    gndNode.y! >= maxCompBottom + 50,
    `GND node y (${gndNode.y}) must have >= 50px drop clearance below components (${maxCompBottom})`,
  );

  for (const comp of compNodes) {
    assert.ok(comp.ports?.items.length === 2, `Component '${comp.id}' must define explicit terminal ports`);
  }

  // Verify no ground wire emits a redundant edge label overlapping C1/R2
  const gndWires = diag.cells.filter((c) => c.shape === "edge" && c.data?.["isGround"] === true);
  assert.equal(gndWires.length, 3);
  for (const gw of gndWires) {
    assert.equal(gw.label, undefined, "Ground wires route cleanly to gnd_0 without redundant overlapping edge badges");
    assert.ok(gw.vertices && gw.vertices.length >= 1);
    assert.ok(gw.vertices[0]!.y >= maxCompBottom + 40, "Ground bus rail must stay >= 40px below components");
  }

  // Render via renderCellsSvg and check parsed edge-label badge rectangles vs component rectangles and viewBox
  const svg = renderCellsSvg({ cells: diag.cells as unknown as RawGraphCell[] }, { theme: "light" });
  const vbMatch = /viewBox="([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)"/.exec(svg);
  assert.ok(vbMatch, "SVG must contain a valid viewBox");
  const vbLeft = Number(vbMatch[1]);
  const vbRight = vbLeft + Number(vbMatch[3]);

  const badgeRects: Array<{ x: number; y: number; width: number; height: number; text: string }> = [];
  const badgeRe =
    /<rect x="([-\d.]+)" y="([-\d.]+)" width="([-\d.]+)" height="([-\d.]+)"[^>]*\/>\s*<text[^>]*class="edge-label">([^<]+)<\/text>/g;
  let m: RegExpExecArray | null;
  while ((m = badgeRe.exec(svg)) !== null) {
    badgeRects.push({
      x: Number(m[1]),
      y: Number(m[2]),
      width: Number(m[3]),
      height: Number(m[4]),
      text: m[5]!,
    });
  }

  assert.equal(badgeRects.length, 2, "Lowpass should render net_1 and net_2 edge badges cleanly");

  const nodeBoxes = [...compNodes, gndNode].map((n) => ({
    id: n.id,
    x: n.x!,
    y: n.y!,
    width: n.width!,
    height: n.height!,
  }));

  for (const badge of badgeRects) {
    assert.ok(badge.x >= vbLeft + 15, `Badge '${badge.text}' must stay inside left viewBox margin`);
    assert.ok(badge.x + badge.width <= vbRight - 15, `Badge '${badge.text}' must stay inside right viewBox margin`);
    for (const nodeBox of nodeBoxes) {
      assert.equal(
        boxesOverlap(badge, nodeBox, 10),
        false,
        `Net label '${badge.text}' must maintain >= 10px padding from '${nodeBox.id}'`,
      );
    }
  }

  assert.equal(boxesOverlap(badgeRects[0]!, badgeRects[1]!, 8), false, "Net label badges must not overlap each other");
});

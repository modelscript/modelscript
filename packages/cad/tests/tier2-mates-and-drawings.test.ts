// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import {
  box,
  createMateConnectorFromTopology,
  exportDrawingToDxf,
  exportDrawingToPdf,
  exportDrawingToSvg,
  exportMatesToModelicaMultiBody,
  extractSubShapeTopologyFromMesh,
  generateDrawingSheet2D,
  hole,
  ManifoldWorker,
  solveAssemblyMates,
  type AssemblyMate,
} from "../src/index.js";

console.log("=== Testing Tier 2: Assembly Mates, Modelica Sync & Associative 2D Drawings ===");

{
  // 1. Assembly Mates solver + Modelica MultiBody export
  const partA = box({ width: 20, height: 10, depth: 10, name: "Base" });
  const partB = box({ width: 30, height: 6, depth: 6, name: "Arm" });
  const topoA = extractSubShapeTopologyFromMesh(ManifoldWorker.evaluateSolid(partA), "Base");
  const topoB = extractSubShapeTopologyFromMesh(ManifoldWorker.evaluateSolid(partB), "Arm");

  const connA = createMateConnectorFromTopology("Base", topoA, { faceId: topoA.faces[0]!.id });
  const connB = createMateConnectorFromTopology("Arm", topoB, { faceId: topoB.faces[1]!.id });

  const mate1: AssemblyMate = {
    id: "hinge_1",
    name: "Hinge",
    kind: "revolute",
    connectorA: connA,
    connectorB: connB,
    value: 45,
    limits: [-90, 90],
  };

  const solved = solveAssemblyMates(["Base", "Arm"], [mate1], "Base");
  assert(solved.converged);
  assert.strictEqual(solved.transforms["Base"]!.length, 16);
  assert.strictEqual(solved.transforms["Arm"]!.length, 16);
  assert.deepStrictEqual(solved.freeDofsByPart["Arm"], ["revolute"]);

  const moCode = exportMatesToModelicaMultiBody([mate1]);
  assert(moCode.includes("Modelica.Mechanics.MultiBody.Joints.Revolute hinge_1"));
  assert(moCode.includes("connect(Base.frame_b, hinge_1.frame_a);"));

  // 2. Associative 2D Engineering Drawing Sheet (SVG, DXF, PDF)
  const block = hole(box({ width: 30, height: 20, depth: 10, name: "Hub" }), {
    position: [0, 0, 5],
    diameter: 8,
    depth: 12,
    holeKind: "simple",
  });
  const mesh = ManifoldWorker.evaluateSolid(block);
  const topo = extractSubShapeTopologyFromMesh(mesh, "Hub");
  const sheet = generateDrawingSheet2D(mesh, topo, {
    title: "Hub Bracket",
    scale: 1,
    views: ["front", "top", "right", "iso"],
    includeHiddenLines: true,
  });

  assert.strictEqual(sheet.views.length, 4);
  assert(
    sheet.views.every((v) => v.lines.length > 0),
    "Every projected 2D view must emit lines",
  );

  const svg = exportDrawingToSvg(sheet);
  assert(svg.startsWith("<svg") && svg.includes("Hub Bracket") && svg.includes("<line"));

  const dxf = exportDrawingToDxf(sheet);
  assert(dxf.includes("ENTITIES") && dxf.includes("LINE") && dxf.endsWith("EOF"));

  const pdf = exportDrawingToPdf(sheet);
  assert(pdf.startsWith("%PDF-1.4") && pdf.includes("%%EOF"));
}

console.log("✅ Tier 2 Assembly Mates & 2D Engineering Drawing tests passed");

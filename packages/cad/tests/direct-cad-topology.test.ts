// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import {
  applyDirectStepEdit,
  box,
  compileToStep,
  deleteFaces,
  expandTangentEdgeChain,
  extractSubShapeTopologyFromMesh,
  generateParametricMsxOverlay,
  ManifoldWorker,
  offsetFace,
  selectBrepEdges,
  selectBrepFaces,
  shell,
  SolidKind,
} from "../src/index.js";

console.log("=== Testing Sub-Shape Topology, B-Rep Ops & Dual-Mode STEP Direct Edit ===");

{
  // 1. Sub-shape topology extraction on a box mesh
  const b = box({ width: 20, height: 10, depth: 5, name: "Plate" });
  const mesh = ManifoldWorker.evaluateSolid(b);
  const topo = extractSubShapeTopologyFromMesh(mesh, "Plate");

  assert.strictEqual(topo.faces.length, 6, `Expected 6 planar faces on box, got ${topo.faces.length}`);
  assert.strictEqual(topo.edges.length, 12, `Expected 12 sharp edges on box, got ${topo.edges.length}`);
  assert.strictEqual(topo.vertices.length, 8, `Expected 8 corners on box, got ${topo.vertices.length}`);
  assert(
    topo.faces.every((f) => f.surfaceKind === "plane"),
    "All box faces should be planar",
  );
  assert(
    topo.edges.every((e) => e.convexity === "convex"),
    "All box edges should be convex",
  );

  // 2. Semantic face & edge selectors + tangent chain
  const topFaces = selectBrepFaces(topo, { kind: "plane", normalAxis: "Z" });
  assert.strictEqual(topFaces.length, 1, "Should find 1 +Z planar face");
  assert(Math.abs(topFaces[0]!.area - 200) < 1e-3, `Expected +Z area=200, got ${topFaces[0]!.area}`);

  const zEdges = selectBrepEdges(topo, { convexity: "convex", parallelTo: "Z" });
  assert.strictEqual(zEdges.length, 4, `Expected 4 Z-parallel edges, got ${zEdges.length}`);

  const chain = expandTangentEdgeChain(topo, zEdges[0]!.id);
  assert(chain.includes(zEdges[0]!.id), "Tangent chain must contain seed edge");

  // 3. New SolidKind constructors
  const shelled = shell(b, 1.5, [topFaces[0]!.id], { name: "ShelledPlate" });
  assert.strictEqual(shelled.kind, SolidKind.Shell);
  assert.strictEqual(shelled.thickness, 1.5);
  assert.deepStrictEqual(shelled.openFaces, [topFaces[0]!.id]);

  const pushed = offsetFace(b, [topFaces[0]!.id], 4.0, { name: "PushedPlate" });
  assert.strictEqual(pushed.kind, SolidKind.OffsetFace);
  assert.strictEqual(pushed.distance, 4.0);

  const defeatured = deleteFaces(b, ["face_2"], { name: "DefeaturedPlate" });
  assert.strictEqual(defeatured.kind, SolidKind.DeleteFaces);
  assert.deepStrictEqual(defeatured.faces, ["face_2"]);

  // 4. Dual-Mode STEP Direct Editing: Mode A (in-place Part-21 push/pull)
  const stepText = compileToStep(b);
  const directRes = applyDirectStepEdit(stepText, {
    kind: "push_pull",
    faceId: topFaces[0]!.id,
    distance: 3.0,
    normal: [0, 0, 1],
    centroid: [0, 0, 2.5],
  });
  assert.strictEqual(directRes.applied, true, `Expected STEP push/pull to apply: ${directRes.summary}`);
  assert(
    directRes.updatedStep.includes("CARTESIAN_POINT") && directRes.updatedStep.includes("5.5"),
    "Updated STEP should contain Z=2.5 shifted by +3.0 to 5.5",
  );
  assert(directRes.updatedStep.includes("END-ISO-10303-21;"), "Updated STEP must keep Part-21 footer");

  // 5. Dual-Mode STEP Direct Editing: Mode B (Promote to parametric .msx overlay)
  const overlay = generateParametricMsxOverlay("assemblies/bracket.step", {
    kind: "fillet_edge",
    edgeIds: ["edge_0", "edge_1"],
    radius: 2.5,
  });
  assert.strictEqual(overlay.suggestedFilename, "bracket.cad.msx");
  assert(overlay.msxSource.includes('importStep("assemblies/bracket.step")'));
  assert(overlay.msxSource.includes('fillet(base_solid, edges: ["edge_0", "edge_1"], radius: fillet_radius)'));
  assert(overlay.msxSource.includes("return model_out;"));
}

console.log("All direct CAD topology & STEP dual-mode tests passed!");

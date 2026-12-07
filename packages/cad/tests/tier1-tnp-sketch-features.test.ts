// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import {
  assignProvenanceTagsToTopology,
  box,
  classifySketchEntityDof,
  computeMeshVolume,
  createDatumPlane,
  createSlotEntities,
  draft,
  extractSubShapeTopologyFromMesh,
  hole,
  linearExtrude,
  ManifoldWorker,
  mirrorSketchEntities,
  mirrorSolid,
  patternSketchEntities,
  PersistentTopologyResolver,
  projectEdgeToSketch,
  resolvePersistentEntity,
  SolidKind,
  solveSketch2D,
  type Sketch2DDocument,
} from "../src/index.js";

console.log("=== Testing Tier 1: Persistent TNP, Advanced Sketcher & Standard Features ===");

{
  // 1. Persistent Topological Naming (TNP) survives upstream box resize
  const b1 = box({ width: 20, height: 10, depth: 5, name: "Bracket" });
  const m1 = ManifoldWorker.evaluateSolid(b1);
  const topo1 = extractSubShapeTopologyFromMesh(m1, "Bracket");
  const resolver = new PersistentTopologyResolver();
  const tagged1 = resolver.recordTopology(topo1, "extrude_1");
  const topFace1 = tagged1.faces.find((f) => f.provenanceId?.endsWith(".top"));
  assert(topFace1, "Expected provenance .top face on extruded bracket");

  const b2 = box({ width: 40, height: 15, depth: 12, name: "Bracket" });
  const m2 = ManifoldWorker.evaluateSolid(b2);
  const { topology: tagged2 } = assignProvenanceTagsToTopology(
    extractSubShapeTopologyFromMesh(m2, "Bracket"),
    "extrude_1",
  );
  const resolved = resolvePersistentEntity(tagged2, {
    idOrProvenance: topFace1.provenanceId!,
    entityKind: "face",
    fallbackSignature: {
      surfaceKind: topFace1.surfaceKind,
      normal: topFace1.normal,
      centroid: topFace1.centroid,
      area: topFace1.area,
    },
  });
  assert(
    resolved && resolved.matchedBy === "exact_provenance",
    "Expected TNP exact_provenance resolution across rebuild",
  );
  const remapped = resolver.remapFaceIds(tagged2, [topFace1.provenanceId!]);
  assert.strictEqual(remapped.length, 1);

  // 2. Advanced 2D Sketcher: point_on_entity, DOF classification, slot, mirror, pattern, 3D edge projection
  const plane = createDatumPlane("XY");
  const doc: Sketch2DDocument = {
    id: "sk_adv",
    plane,
    points: [
      { id: "p0", x: 0, y: 0, fixed: true },
      { id: "p1", x: 10, y: 0 },
      { id: "p2", x: 5, y: 3 },
    ],
    entities: [
      { id: "l1", kind: "line", startId: "p0", endId: "p1" },
      { id: "c1", kind: "circle", centerId: "p2", radius: 2 },
    ],
    constraints: [
      { id: "c_h", kind: "horizontal", lineId: "l1" },
      { id: "c_d", kind: "distance", pointA: "p0", pointB: "p1", value: 10 },
      { id: "c_poe", kind: "point_on_entity", pointId: "p2", entityId: "l1" },
    ],
  };
  const solved = solveSketch2D(doc);
  assert(solved.converged, "Expected point_on_entity sketch solve to converge");
  const p2Solved = solved.sketch.points.find((p) => p.id === "p2")!;
  assert(Math.abs(p2Solved.y) < 1e-2, `Expected point_on_entity y ~ 0, got ${p2Solved.y}`);

  const dofClass = classifySketchEntityDof(solved);
  assert.strictEqual(dofClass.points["p0"], "fully");

  const slot = createSlotEntities(0, 0, 10, 0, 2);
  assert.strictEqual(slot.entities.length, 4);
  const mirroredSk = mirrorSketchEntities(doc, "l1");
  assert(mirroredSk.constraints.some((c) => c.kind === "symmetric"));
  const patSk = patternSketchEntities(doc, 15, 0, 3);
  assert.strictEqual(patSk.entities.length, 6);

  const proj = projectEdgeToSketch(
    [
      [0, 0, 5],
      [10, 5, 5],
    ],
    plane,
  );
  assert.strictEqual(proj.entities.length, 1);
  assert(proj.entities[0]!.construction, "Projected edge must be marked construction");

  // 3. Mechanical features: Hole (counterbore), MirrorSolid, Draft, Extrude (symmetric)
  const plate = linearExtrude(
    [
      [0, 0],
      [20, 0],
      [20, 20],
      [0, 20],
    ],
    10,
    { symmetric: true, mode: "new" },
  );
  const plateVol = computeMeshVolume(ManifoldWorker.evaluateSolid(plate));
  assert(Math.abs(plateVol - 4000) < 10, `Expected symmetric extrude volume ~4000, got ${plateVol}`);

  const withHole = hole(plate, {
    position: [10, 10, 5],
    diameter: 6,
    depth: 12,
    holeKind: "counterbore",
    cboreDiameter: 10,
    cboreDepth: 3,
  });
  assert.strictEqual(withHole.kind, SolidKind.Hole);
  const holeVol = computeMeshVolume(ManifoldWorker.evaluateSolid(withHole));
  assert(holeVol < plateVol - 100, `Expected counterbore hole volume (${holeVol}) < plate (${plateVol})`);

  const mirrored = mirrorSolid(b1, "YZ", { merge: true });
  const mirroredVol = computeMeshVolume(ManifoldWorker.evaluateSolid(mirrored));
  assert(Math.abs(mirroredVol - 2000) < 20, `Expected merged mirror volume ~2000, got ${mirroredVol}`);

  const drafted = draft(b1, 5);
  const draftedVol = computeMeshVolume(ManifoldWorker.evaluateSolid(drafted));
  assert(
    draftedVol > 500 && draftedVol < 1000,
    `Expected positive draft taper to reduce volume (<1000), got ${draftedVol}`,
  );
}

console.log("✅ Tier 1 TNP, Sketcher & Mechanical Feature tests passed");

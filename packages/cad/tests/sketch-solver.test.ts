// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import {
  box,
  createDatumPlane,
  createFacePlane,
  extractClosedProfiles2D,
  extractSubShapeTopologyFromMesh,
  ManifoldWorker,
  projectFaceBoundaryToSketch,
  selectBrepFaces,
  solveSketch2D,
  type Sketch2DDocument,
} from "../src/index.js";

console.log("=== Testing 2D Geometric Constraint Solver & Profile Loop Extraction ===");

{
  // 1. Fully-constrained rectangle (fixed origin + horizontal/vertical + distance width/height)
  const rectDoc: Sketch2DDocument = {
    id: "rect_test",
    plane: createDatumPlane("XY"),
    points: [
      { id: "p0", x: 0.3, y: -0.2 },
      { id: "p1", x: 35, y: 1.5 },
      { id: "p2", x: 38, y: 18 },
      { id: "p3", x: -1, y: 22 },
    ],
    entities: [
      { id: "l0", kind: "line", startId: "p0", endId: "p1" },
      { id: "l1", kind: "line", startId: "p1", endId: "p2" },
      { id: "l2", kind: "line", startId: "p2", endId: "p3" },
      { id: "l3", kind: "line", startId: "p3", endId: "p0" },
    ],
    constraints: [
      { id: "c_fix", kind: "fixed", pointId: "p0", x: 0, y: 0 },
      { id: "c_h0", kind: "horizontal", lineId: "l0" },
      { id: "c_v1", kind: "vertical", lineId: "l1" },
      { id: "c_h2", kind: "horizontal", lineId: "l2" },
      { id: "c_v3", kind: "vertical", lineId: "l3" },
      { id: "c_w", kind: "horizontal_distance", pointA: "p0", pointB: "p1", value: 40 },
      { id: "c_h", kind: "vertical_distance", pointA: "p1", pointB: "p2", value: 25 },
    ],
  };

  const res = solveSketch2D(rectDoc);
  assert.strictEqual(res.converged, true, `Expected convergence, maxResidual=${res.maxResidual}`);
  assert.strictEqual(res.dof, 0, `Expected DOF=0, got ${res.dof}`);
  assert.strictEqual(res.status, "fully_constrained", `Expected fully_constrained, got ${res.status}`);
  const p2 = res.sketch.points.find((p) => p.id === "p2")!;
  assert(Math.abs(p2.x - 40) < 1e-5, `Expected p2.x=40, got ${p2.x}`);
  assert(Math.abs(p2.y - 25) < 1e-5, `Expected p2.y=25, got ${p2.y}`);

  // 2. Profile loop extraction with inner circular hole
  const withHole: Sketch2DDocument = {
    ...res.sketch,
    points: [...res.sketch.points, { id: "c_hole", x: 20, y: 12.5, fixed: true }],
    entities: [...res.sketch.entities, { id: "hole_1", kind: "circle", centerId: "c_hole", radius: 5 }],
  };
  const loops = extractClosedProfiles2D(withHole);
  assert.strictEqual(loops.length, 2, `Expected 2 loops (outer + hole), got ${loops.length}`);
  const outer = loops.find((l) => !l.isHole);
  const hole = loops.find((l) => l.isHole);
  assert(outer && Math.abs(outer.area - 1000) < 1e-2, `Expected outer area=1000, got ${outer?.area}`);
  assert(hole && Math.abs(hole.area - Math.PI * 25) < 2, `Expected circle area~78.5, got ${hole?.area}`);
}

{
  // 3. Multi-constraint solve: tangent, concentric, perpendicular, equal_length, midpoint, symmetric
  const complexDoc: Sketch2DDocument = {
    id: "complex_test",
    plane: createDatumPlane("XY"),
    points: [
      { id: "a", x: 0, y: 0, fixed: true },
      { id: "b", x: 18, y: 2 },
      { id: "c", x: 19, y: 20 },
      { id: "m", x: 5, y: 5 },
      { id: "center", x: 10, y: 10 },
      { id: "sym_a", x: 10, y: 5 },
      { id: "sym_b", x: 11, y: -4 },
    ],
    entities: [
      { id: "base", kind: "line", startId: "a", endId: "b" },
      { id: "side", kind: "line", startId: "b", endId: "c" },
      { id: "c1", kind: "circle", centerId: "center", radius: 4 },
      { id: "c2", kind: "circle", centerId: "m", radius: 2 },
    ],
    constraints: [
      { id: "ch", kind: "horizontal", lineId: "base" },
      { id: "cperp", kind: "perpendicular", lineA: "base", lineB: "side" },
      { id: "ceq", kind: "equal_length", lineA: "base", lineB: "side" },
      { id: "cdist", kind: "distance", pointA: "a", pointB: "b", value: 20 },
      { id: "cmid", kind: "midpoint", pointId: "m", lineId: "base" },
      { id: "cconc", kind: "concentric", entityA: "c1", entityB: "c2" },
      { id: "cr1", kind: "radius", entityId: "c1", value: 5 },
      { id: "csym", kind: "symmetric", pointA: "sym_a", pointB: "sym_b", lineId: "base" },
    ],
  };

  const res = solveSketch2D(complexDoc);
  assert.strictEqual(res.converged, true, `Complex sketch failed to converge: maxRes=${res.maxResidual}`);
  const cPt = res.sketch.points.find((p) => p.id === "c")!;
  assert(Math.abs(cPt.x - 20) < 1e-4, `Expected c.x=20, got ${cPt.x}`);
  assert(Math.abs(Math.abs(cPt.y) - 20) < 1e-4, `Expected |c.y|=20, got ${cPt.y}`);
  const symA = res.sketch.points.find((p) => p.id === "sym_a")!;
  const symB = res.sketch.points.find((p) => p.id === "sym_b")!;
  assert(Math.abs(symA.x - symB.x) < 1e-4, "Symmetric points across horizontal line must share X");
  assert(Math.abs(symA.y + symB.y) < 1e-4, "Symmetric points across Y=0 line must have opposite Y");
}

{
  // 4. Inconsistent / conflicting constraint detection
  const conflictDoc: Sketch2DDocument = {
    id: "conflict_test",
    plane: createDatumPlane("XY"),
    points: [
      { id: "p0", x: 0, y: 0, fixed: true },
      { id: "p1", x: 10, y: 0 },
    ],
    entities: [{ id: "l0", kind: "line", startId: "p0", endId: "p1" }],
    constraints: [
      { id: "c_d10", kind: "distance", pointA: "p0", pointB: "p1", value: 10 },
      { id: "c_d20", kind: "distance", pointA: "p0", pointB: "p1", value: 20 },
    ],
  };

  const res = solveSketch2D(conflictDoc);
  assert.strictEqual(res.status, "inconsistent");
  assert(res.conflictingConstraintIds.length > 0, "Conflicting constraints must be flagged");
}

{
  // 5. Host B-Rep face projection onto on-face sketch plane
  const b = box({ width: 20, height: 10, depth: 6 });
  const mesh = ManifoldWorker.evaluateSolid(b);
  const topo = extractSubShapeTopologyFromMesh(mesh, "Block");
  const topFace = selectBrepFaces(topo, { kind: "plane", normalAxis: "Z" })[0]!;
  const facePlane = createFacePlane(topFace, "Block");
  const projected = projectFaceBoundaryToSketch(topo, topFace.id, facePlane);
  assert.strictEqual(projected.entities.length, 4, `Expected 4 projected face edges, got ${projected.entities.length}`);
  assert(
    projected.entities.every((e) => e.construction === true),
    "Projected edges must be construction geometry",
  );
}

console.log("All 2D constraint solver & profile extraction tests passed!");

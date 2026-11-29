// SPDX-License-Identifier: AGPL-3.0-or-later

import { ManifoldWorker, SolidKind } from "@modelscript/cad";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateScad } from "../src/evaluator.js";

function pointInMesh(verts: Float32Array, indices: Uint32Array, px: number, py: number, pz: number): boolean {
  // Ray-casting along +X for closed triangle meshes
  let crossings = 0;
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const i0 = indices[i]! * 3;
    const i1 = indices[i + 1]! * 3;
    const i2 = indices[i + 2]! * 3;
    const ax = verts[i0]!,
      ay = verts[i0 + 1]!,
      az = verts[i0 + 2]!;
    const bx = verts[i1]!,
      by = verts[i1 + 1]!,
      bz = verts[i1 + 2]!;
    const cx = verts[i2]!,
      cy = verts[i2 + 1]!,
      cz = verts[i2 + 2]!;

    // Project onto YZ plane and test ray from (py, pz)
    const e1y = by - ay,
      e1z = bz - az;
    const e2y = cy - ay,
      e2z = cz - az;
    const det = e1y * e2z - e1z * e2y;
    if (Math.abs(det) < 1e-12) continue;
    const dy = py - ay,
      dz = pz - az;
    const u = (dy * e2z - dz * e2y) / det;
    const v = (e1y * dz - e1z * dy) / det;
    if (u >= 0 && v >= 0 && u + v <= 1) {
      const hitX = ax + u * (bx - ax) + v * (cx - ax);
      if (hitX > px) crossings++;
    }
  }
  return crossings % 2 === 1;
}

describe("OpenSCAD import(), surface(), and Non-Convex minkowski()", () => {
  it("imports ASCII STL meshes via resolveFile into watertight @modelscript/cad solids", () => {
    const tetraStl = `solid tetra
  facet normal 0 0 -1
    outer loop
      vertex 0 0 0
      vertex 0 10 0
      vertex 10 0 0
    endloop
  endfacet
  facet normal 0 -1 0
    outer loop
      vertex 0 0 0
      vertex 10 0 0
      vertex 0 0 10
    endloop
  endfacet
  facet normal -1 0 0
    outer loop
      vertex 0 0 0
      vertex 0 0 10
      vertex 0 10 0
    endloop
  endfacet
  facet normal 0.577 0.577 0.577
    outer loop
      vertex 10 0 0
      vertex 0 10 0
      vertex 0 0 10
    endloop
  endfacet
endsolid tetra`;

    const res = evaluateScad(`import("tetra.stl", center = true);`, {
      resolveFile: (f) => (f === "tetra.stl" ? tetraStl : undefined),
    });

    assert.ok(res.solid);
    assert.equal(res.solid.kind, SolidKind.Polyhedron);
    assert.equal(res.triangleCount, 4);
    assert.ok(Math.abs(res.boundingBox.min[0] + 5) < 1e-4);
    assert.ok(Math.abs(res.boundingBox.max[0] - 5) < 1e-4);
  });

  it("imports Wavefront OBJ meshes via resolveFile", () => {
    const prismObj = `
v 0 0 0
v 4 0 0
v 0 4 0
v 0 0 6
v 4 0 6
v 0 4 6
f 1 3 2
f 4 5 6
f 1 2 5 4
f 2 3 6 5
f 3 1 4 6
`;
    const res = evaluateScad(`import("prism.obj");`, {
      resolveFile: (f) => (f === "prism.obj" ? prismObj : undefined),
    });

    assert.ok(res.solid);
    assert.equal(res.solid.kind, SolidKind.Polyhedron);
    assert.ok(res.triangleCount >= 8);
    assert.ok(Math.abs(res.boundingBox.max[0] - 4) < 1e-4);
    assert.ok(Math.abs(res.boundingBox.max[2] - 6) < 1e-4);
  });

  it("imports SVG <polygon>, <rect>, and <circle> paths and supports linear_extrude", () => {
    const svgDoc = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
  <rect x="0" y="0" width="20" height="10"/>
  <polygon points="30,0 40,0 35,10"/>
  <circle cx="60" cy="5" r="5"/>
</svg>`;
    const res = evaluateScad(`linear_extrude(height = 12) import("shapes.svg");`, {
      resolveFile: (f) => (f === "shapes.svg" ? svgDoc : undefined),
    });

    assert.ok(res.solid);
    assert.ok(res.triangleCount > 20);
    assert.ok(Math.abs(res.boundingBox.max[2] - 12) < 1e-4);
    assert.ok(res.boundingBox.max[0] >= 64.9);
  });

  it("generates heightmap solids from surface(file, center, invert)", () => {
    const heightDat = `# elevation matrix
1 1 1
1 5 1
1 1 1
`;
    const res = evaluateScad(`surface(file = "terrain.dat", center = true, invert = false);`, {
      resolveFile: (f) => (f === "terrain.dat" ? heightDat : undefined),
    });

    assert.ok(res.solid);
    assert.equal(res.solid.kind, SolidKind.Polyhedron);
    assert.ok(Math.abs(res.boundingBox.min[0] + 1) < 1e-4);
    assert.ok(Math.abs(res.boundingBox.max[0] - 1) < 1e-4);
    assert.ok(Math.abs(res.boundingBox.min[2] - 0) < 1e-4);
    assert.ok(Math.abs(res.boundingBox.max[2] - 5) < 1e-4);

    const inverted = evaluateScad(`surface(file = "terrain.dat", center = true, invert = true);`, {
      resolveFile: (f) => (f === "terrain.dat" ? heightDat : undefined),
    });
    assert.ok(inverted.solid);
    assert.ok(inverted.boundingBox.min[2] < -4.5);
    assert.ok(inverted.boundingBox.max[2] < -0.5);
  });

  it("distributes minkowski() over Union children so non-convex L-shapes retain concavity", () => {
    const lShapeMinkowski = `
minkowski() {
  union() {
    cube([20, 4, 4]);
    cube([4, 20, 4]);
  }
  cube([2, 2, 2]);
}
`;
    const res = evaluateScad(lShapeMinkowski);
    assert.ok(res.solid);
    assert.equal(res.solid.kind, SolidKind.Union, "minkowski over Union should return a Union preserving concavity");

    const mesh = ManifoldWorker.evaluateSolid(res.solid);
    // Point inside the horizontal arm (15, 2, 2) must be inside
    assert.equal(pointInMesh(mesh.vertices, mesh.indices, 15, 2, 2), true);
    // Point inside the vertical arm (2, 15, 2) must be inside
    assert.equal(pointInMesh(mesh.vertices, mesh.indices, 2, 15, 2), true);
    // Point in the concave notch (15, 15, 2) must remain OUTSIDE (not convex-hulled!)
    assert.equal(pointInMesh(mesh.vertices, mesh.indices, 15, 15, 2), false);
  });
});

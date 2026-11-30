// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ManifoldWorker,
  box,
  chamfer,
  computeMeshVolumeAndArea,
  cylinder,
  fillet,
  mirror,
  polyhedron,
  type ManifoldSurfaceMesh,
  type Vec3,
} from "../src/index.js";

function computeSignedVolume(mesh: ManifoldSurfaceMesh): number {
  let signedVol6 = 0;
  for (let i = 0; i < mesh.indices.length; i += 3) {
    const i0 = mesh.indices[i]! * 3;
    const i1 = mesh.indices[i + 1]! * 3;
    const i2 = mesh.indices[i + 2]! * 3;
    const x0 = mesh.vertices[i0]!,
      y0 = mesh.vertices[i0 + 1]!,
      z0 = mesh.vertices[i0 + 2]!;
    const x1 = mesh.vertices[i1]!,
      y1 = mesh.vertices[i1 + 1]!,
      z1 = mesh.vertices[i1 + 2]!;
    const x2 = mesh.vertices[i2]!,
      y2 = mesh.vertices[i2 + 1]!,
      z2 = mesh.vertices[i2 + 2]!;
    signedVol6 += x0 * (y1 * z2 - z1 * y2) + y0 * (z1 * x2 - x1 * z2) + z0 * (x1 * y2 - y1 * x2);
  }
  return signedVol6 / 6.0;
}

function findTrianglesByCentroid(
  mesh: ManifoldSurfaceMesh,
  predicate: (cx: number, cy: number, cz: number) => boolean,
): Array<[number, number, number]> {
  const normals: Array<[number, number, number]> = [];
  for (let i = 0; i < mesh.indices.length; i += 3) {
    const a = mesh.indices[i]! * 3;
    const b = mesh.indices[i + 1]! * 3;
    const c = mesh.indices[i + 2]! * 3;
    const cx = (mesh.vertices[a]! + mesh.vertices[b]! + mesh.vertices[c]!) / 3;
    const cy = (mesh.vertices[a + 1]! + mesh.vertices[b + 1]! + mesh.vertices[c + 1]!) / 3;
    const cz = (mesh.vertices[a + 2]! + mesh.vertices[b + 2]! + mesh.vertices[c + 2]!) / 3;
    if (predicate(cx, cy, cz)) {
      normals.push([mesh.normals[a]!, mesh.normals[a + 1]!, mesh.normals[a + 2]!]);
    }
  }
  return normals;
}

describe("CAD Polyhedron Concavity & Fillet Arc Accuracy", () => {
  it("preserves positive signed volume and outward inner-notch normals on a concave L-shaped prism", () => {
    // 6-sided L-shaped footprint in XY:
    // (0,0) -> (4,0) -> (4,1) -> (1,1) -> (1,4) -> (0,4), extruded to z = 2.
    // Area = 4*1 + 1*3 = 7, Volume = 14.
    // Vertex centroid is (1.667, 1.667, 1), which lies inside the L-cavity!
    const points: Vec3[] = [
      [0, 0, 0], // 0
      [4, 0, 0], // 1
      [4, 1, 0], // 2
      [1, 1, 0], // 3 (reflex corner)
      [1, 4, 0], // 4
      [0, 4, 0], // 5
      [0, 0, 2], // 6
      [4, 0, 2], // 7
      [4, 1, 2], // 8
      [1, 1, 2], // 9 (reflex corner)
      [1, 4, 2], // 10
      [0, 4, 2], // 11
    ];

    // Outward-facing polygon loops (CCW looking from outside)
    const outwardFaces: number[][] = [
      [0, 5, 4, 3, 2, 1], // bottom (-Z)
      [6, 7, 8, 9, 10, 11], // top (+Z)
      [0, 1, 7, 6], // outer bottom wall (-Y)
      [1, 2, 8, 7], // outer right stub (+X)
      [2, 3, 9, 8], // inner horizontal notch wall (+Y, into cavity)
      [3, 4, 10, 9], // inner vertical notch wall (+X, into cavity)
      [4, 5, 11, 10], // outer top stub (+Y)
      [5, 0, 6, 11], // outer left wall (-X)
    ];

    const lPrism = polyhedron({ points, faces: outwardFaces, name: "LPrismOutward" });
    const mesh = ManifoldWorker.evaluateSolid(lPrism);

    const signedVol = computeSignedVolume(mesh);
    assert.ok(Math.abs(signedVol - 14) < 1e-4, `Expected positive signed volume 14, got ${signedVol}`);
    const { volume } = computeMeshVolumeAndArea(mesh);
    assert.ok(Math.abs(volume - 14) < 1e-4, `Expected mesh volume 14, got ${volume}`);

    // Inner horizontal notch wall (y = 1, x in [1, 4]) must point +Y into the cavity
    const horizNotchNormals = findTrianglesByCentroid(
      mesh,
      (cx, cy) => Math.abs(cy - 1) < 1e-4 && cx > 1.01 && cx < 3.99,
    );
    assert.equal(horizNotchNormals.length, 2, "Expected 2 triangles on horizontal inner notch wall");
    for (const [nx, ny, nz] of horizNotchNormals) {
      assert.ok(
        ny > 0.99 && Math.abs(nx) < 1e-4 && Math.abs(nz) < 1e-4,
        `Expected +Y normal, got (${nx}, ${ny}, ${nz})`,
      );
    }

    // Inner vertical notch wall (x = 1, y in [1, 4]) must point +X into the cavity
    const vertNotchNormals = findTrianglesByCentroid(
      mesh,
      (cx, cy) => Math.abs(cx - 1) < 1e-4 && cy > 1.01 && cy < 3.99,
    );
    assert.equal(vertNotchNormals.length, 2, "Expected 2 triangles on vertical inner notch wall");
    for (const [nx, ny, nz] of vertNotchNormals) {
      assert.ok(
        nx > 0.99 && Math.abs(ny) < 1e-4 && Math.abs(nz) < 1e-4,
        `Expected +X normal, got (${nx}, ${ny}, ${nz})`,
      );
    }

    // Also test globally inward-wound faces (every face loop reversed -> negative initial volume -> global flip)
    const inwardFaces = outwardFaces.map((f) => [...f].reverse());
    const inwardPrism = polyhedron({ points, faces: inwardFaces, name: "LPrismInward" });
    const flippedMesh = ManifoldWorker.evaluateSolid(inwardPrism);

    const flippedSignedVol = computeSignedVolume(flippedMesh);
    assert.ok(
      Math.abs(flippedSignedVol - 14) < 1e-4,
      `Expected positive signed volume 14 after global flip, got ${flippedSignedVol}`,
    );

    const flippedHoriz = findTrianglesByCentroid(
      flippedMesh,
      (cx, cy) => Math.abs(cy - 1) < 1e-4 && cx > 1.01 && cx < 3.99,
    );
    assert.equal(flippedHoriz.length, 2);
    for (const [nx, ny, nz] of flippedHoriz) {
      assert.ok(
        ny > 0.99 && Math.abs(nx) < 1e-4 && Math.abs(nz) < 1e-4,
        `Expected +Y normal after flip, got (${nx}, ${ny}, ${nz})`,
      );
    }

    const flippedVert = findTrianglesByCentroid(
      flippedMesh,
      (cx, cy) => Math.abs(cx - 1) < 1e-4 && cy > 1.01 && cy < 3.99,
    );
    assert.equal(flippedVert.length, 2);
    for (const [nx, ny, nz] of flippedVert) {
      assert.ok(
        nx > 0.99 && Math.abs(ny) < 1e-4 && Math.abs(nz) < 1e-4,
        `Expected +X normal after flip, got (${nx}, ${ny}, ${nz})`,
      );
    }

    // Mirrored L-prism should also maintain positive signed volume
    const mirroredMesh = ManifoldWorker.evaluateSolid(mirror(lPrism, [1, 0, 0]));
    const mirroredSignedVol = computeSignedVolume(mirroredMesh);
    assert.ok(
      Math.abs(mirroredSignedVol - 14) < 1e-4,
      `Expected positive signed volume 14 for mirrored L-prism, got ${mirroredSignedVol}`,
    );
  });

  it("tessellates filleted box and filleted cylinder with smooth 8-segment arcs", () => {
    // Filleted box with arcSegs = 8:
    // 6 planar faces (12 tris) + 12 edges * 8 * 2 (192 tris) + 8 octant corners * (8 + 7 * 8 * 2) (960 tris) = 1164 tris
    const filletedBox = fillet(box({ width: 10, height: 10, depth: 10 }), 1.0);
    const boxMesh = ManifoldWorker.evaluateSolid(filletedBox);
    const boxTriCount = boxMesh.indices.length / 3;
    assert.equal(boxTriCount, 1164, `Expected 1164 triangles for arcSegs=8 filleted box, got ${boxTriCount}`);
    assert.ok(computeSignedVolume(boxMesh) > 0, "Filleted box must have positive signed volume");

    // Filleted cylinder with segments = 24 and rimSteps = 8:
    // 17 profile bands * 24 segs * 2 tris (816 tris) + 24 top cap + 24 bottom cap = 864 tris
    const baseCyl = cylinder({ radius: 5, height: 10, segments: 24 });
    const filletedCyl = fillet(baseCyl, 1.0);
    const chamferedCyl = chamfer(baseCyl, 1.0);
    const cylFilletMesh = ManifoldWorker.evaluateSolid(filletedCyl);
    const cylChamferMesh = ManifoldWorker.evaluateSolid(chamferedCyl);
    const cylFilletTris = cylFilletMesh.indices.length / 3;
    const cylChamferTris = cylChamferMesh.indices.length / 3;

    assert.equal(cylFilletTris, 864, `Expected 864 triangles for rimSteps=8 filleted cylinder, got ${cylFilletTris}`);
    assert.ok(
      cylFilletTris > cylChamferTris,
      `Expected filleted cylinder tris (${cylFilletTris}) > chamfered (${cylChamferTris})`,
    );
    assert.ok(computeSignedVolume(cylFilletMesh) > 0, "Filleted cylinder must have positive signed volume");
  });
});

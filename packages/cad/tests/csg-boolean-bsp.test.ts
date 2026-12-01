// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  box,
  compileToStep,
  computeMeshVolumeAndArea,
  cylinder,
  intersect,
  linearExtrude,
  ManifoldWorker,
  mirror,
  polyhedron,
  revolve,
  scale,
  sphere,
  subtract,
  torus,
  translate,
  union,
  type ManifoldSurfaceMesh,
} from "../src/index.js";

function computeRawSignedVolume(mesh: ManifoldSurfaceMesh): number {
  let signedVol6 = 0;
  const { vertices, indices } = mesh;
  for (let i = 0; i < indices.length; i += 3) {
    const i0 = indices[i]! * 3;
    const i1 = indices[i + 1]! * 3;
    const i2 = indices[i + 2]! * 3;
    const x0 = vertices[i0]!,
      y0 = vertices[i0 + 1]!,
      z0 = vertices[i0 + 2]!;
    const x1 = vertices[i1]!,
      y1 = vertices[i1 + 1]!,
      z1 = vertices[i1 + 2]!;
    const x2 = vertices[i2]!,
      y2 = vertices[i2 + 1]!,
      z2 = vertices[i2 + 2]!;
    signedVol6 += x0 * (y1 * z2 - z1 * y2) + y0 * (z1 * x2 - x1 * z2) + z0 * (x1 * y2 - y1 * x2);
  }
  return signedVol6 / 6.0;
}

function assertOutwardTriangleWinding(mesh: ManifoldSurfaceMesh, label: string, checkOriginCentroid = false): void {
  const { vertices, indices, normals } = mesh;
  assert.ok(indices.length > 0 && indices.length % 3 === 0, `${label}: invalid index buffer`);
  for (let i = 0; i < indices.length; i += 3) {
    const i0 = indices[i]! * 3;
    const i1 = indices[i + 1]! * 3;
    const i2 = indices[i + 2]! * 3;
    const ux = vertices[i1]! - vertices[i0]!,
      uy = vertices[i1 + 1]! - vertices[i0 + 1]!,
      uz = vertices[i1 + 2]! - vertices[i0 + 2]!;
    const vx = vertices[i2]! - vertices[i0]!,
      vy = vertices[i2 + 1]! - vertices[i0 + 1]!,
      vz = vertices[i2 + 2]! - vertices[i0 + 2]!;
    const fx = uy * vz - uz * vy;
    const fy = uz * vx - ux * vz;
    const fz = ux * vy - uy * vx;

    const dotNormal = fx * normals[i0]! + fy * normals[i0 + 1]! + fz * normals[i0 + 2]!;
    assert.ok(dotNormal > 0, `${label}: triangle ${i / 3} winding opposes stored outward normal (${dotNormal})`);

    if (checkOriginCentroid) {
      const cx = (vertices[i0]! + vertices[i1]! + vertices[i2]!) / 3;
      const cy = (vertices[i0 + 1]! + vertices[i1 + 1]! + vertices[i2 + 1]!) / 3;
      const cz = (vertices[i0 + 2]! + vertices[i1 + 2]! + vertices[i2 + 2]!) / 3;
      const dotCentroid = fx * cx + fy * cy + fz * cz;
      assert.ok(dotCentroid > 0, `${label}: triangle ${i / 3} faces inward relative to origin (${dotCentroid})`);
    }
  }
}

describe("3D BSP CSG Boolean Clipping & Mesh Metrics", () => {
  it("computes exact volume and surface area for a Box solid", () => {
    const b = box({ width: 10, height: 20, depth: 30 });
    const mesh = ManifoldWorker.evaluateSolid(b);
    const { volume, surfaceArea } = computeMeshVolumeAndArea(mesh);

    assert.ok(Math.abs(volume - 6000) < 1e-2, `Expected volume 6000, got ${volume}`);
    assert.ok(Math.abs(surfaceArea - 2200) < 1e-2, `Expected area 2200, got ${surfaceArea}`);
  });

  it("clips geometry and reduces volume when subtracting a hole from a block (difference)", () => {
    const baseBox = box({ width: 20, height: 10, depth: 20 }); // Volume = 4000
    const holeBox = box({ width: 6, height: 20, depth: 6 }); // Cuts 6 x 10 x 6 = 360 through center
    const drilled = subtract(baseBox, holeBox);

    const mesh = ManifoldWorker.evaluateSolid(drilled);
    const { volume, surfaceArea } = computeMeshVolumeAndArea(mesh);

    // Expected volume = 4000 - 360 = 3640
    assert.ok(Math.abs(volume - 3640) < 1.0, `Expected subtracted volume ~3640, got ${volume}`);
    // Surface area increases by interior hole walls (4 * 6 * 10 = 240) minus top/bottom hole caps (2 * 36 = 72)
    // Original box area = 2*(20*10 + 20*20 + 10*20) = 1600 -> 1600 - 72 + 240 = 1768
    assert.ok(Math.abs(surfaceArea - 1768) < 1.0, `Expected subtracted surface area ~1768, got ${surfaceArea}`);
  });

  it("computes exact intersection of two overlapping boxes", () => {
    const a = box({ width: 10, height: 10, depth: 10 }); // [-5, 5]^3
    const b = translate(box({ width: 10, height: 10, depth: 10 }), [5, 0, 0]); // [0, 10] x [-5, 5]^2
    const common = intersect(a, b); // [0, 5] x [-5, 5] x [-5, 5] => 5 x 10 x 10 = 500

    const mesh = ManifoldWorker.evaluateSolid(common);
    const { volume } = computeMeshVolumeAndArea(mesh);
    assert.ok(Math.abs(volume - 500) < 1.0, `Expected intersection volume ~500, got ${volume}`);
  });

  it("removes internal overlapping faces in union of two overlapping boxes", () => {
    const a = box({ width: 10, height: 10, depth: 10 }); // Vol 1000
    const b = translate(box({ width: 10, height: 10, depth: 10 }), [5, 0, 0]); // Vol 1000, overlap 500
    const merged = union(a, b); // Expected union volume = 1500

    const mesh = ManifoldWorker.evaluateSolid(merged);
    const { volume } = computeMeshVolumeAndArea(mesh);
    assert.ok(Math.abs(volume - 1500) < 1.0, `Expected union volume ~1500, got ${volume}`);
  });

  it("evaluates cylinder frustum (r1 != r2) and polyhedron primitives", () => {
    const frustum = cylinder({ radius: 7.5, radiusBottom: 10, radiusTop: 5, height: 12, segments: 64 });
    const fMesh = ManifoldWorker.evaluateSolid(frustum);
    const { volume: fVol } = computeMeshVolumeAndArea(fMesh);
    const expectedFrustumVol = (Math.PI * 12 * (100 + 50 + 25)) / 3;
    assert.ok(
      Math.abs(fVol - expectedFrustumVol) / expectedFrustumVol < 0.02,
      `Expected frustum volume ~${expectedFrustumVol.toFixed(1)}, got ${fVol.toFixed(1)}`,
    );

    // Tetrahedron polyhedron with vertices (0,0,0), (6,0,0), (0,6,0), (0,0,6) -> Vol = 36
    const tetra = polyhedron({
      points: [
        [0, 0, 0],
        [6, 0, 0],
        [0, 6, 0],
        [0, 0, 6],
      ],
      faces: [
        [0, 2, 1],
        [0, 1, 3],
        [0, 3, 2],
        [1, 2, 3],
      ],
    });
    const tMesh = ManifoldWorker.evaluateSolid(tetra);
    const { volume: tVol } = computeMeshVolumeAndArea(tMesh);
    assert.ok(Math.abs(tVol - 36) < 1e-2, `Expected tetrahedron volume 36, got ${tVol}`);
  });

  it("compiles polygonal linear_extrude to true multi-face STEP B-Rep", () => {
    const prism = linearExtrude(
      [
        [0, 0],
        [20, 0],
        [10, 15],
      ],
      10,
      { name: "TriPrism" },
    );
    const step = compileToStep(prism, "TriPrism");
    assert.ok(step.includes("MANIFOLD_SOLID_BREP('TriPrism'"));
    // Triangular prism has 5 faces (bottom + top + 3 sides)
    const faceMatches = step.match(/ADVANCED_FACE\(/g) ?? [];
    assert.strictEqual(faceMatches.length, 5, "Triangular prism must emit 5 ADVANCED_FACE entities");
  });

  it("emits outward CCW triangle winding and positive signed volume for all CSG primitives", () => {
    const centeredConvexPrimitives = [
      { label: "box", solid: box({ width: 15, height: 15, depth: 15 }) },
      { label: "sphere", solid: sphere({ radius: 10 }) },
      { label: "sphere-coarse-args", solid: sphere({ radius: 10, widthSegments: 32, heightSegments: 16 }) },
      { label: "cylinder", solid: cylinder({ radius: 6, height: 12, segments: 32 }) },
      { label: "cone", solid: cylinder({ radius: 6, radiusBottom: 6, radiusTop: 0, height: 12, segments: 32 }) },
      { label: "cone-top", solid: cylinder({ radius: 6, radiusBottom: 0, radiusTop: 6, height: 12, segments: 32 }) },
      { label: "mirror(sphere)", solid: mirror(sphere({ radius: 7 }), [1, 0, 0]) },
      { label: "scale(sphere)", solid: scale(sphere({ radius: 7 }), [1.5, 0.8, 1.2]) },
    ];

    for (const { label, solid } of centeredConvexPrimitives) {
      const mesh = ManifoldWorker.evaluateSolid(solid);
      const signedVol = computeRawSignedVolume(mesh);
      assert.ok(signedVol > 0, `${label}: expected positive signed volume, got ${signedVol}`);
      assertOutwardTriangleWinding(mesh, label, true);
    }

    const otherPrimitives = [
      { label: "torus", solid: torus({ major: 10, minor: 3 }) },
      {
        label: "extrusion",
        solid: linearExtrude(
          [
            [-4, -4],
            [4, -4],
            [4, 4],
            [-4, 4],
          ],
          8,
        ),
      },
      {
        label: "revolve",
        solid: revolve([
          [4, -3],
          [8, -3],
          [8, 3],
          [4, 3],
        ]),
      },
      {
        label: "polyhedron-flipped-input",
        solid: polyhedron({
          points: [
            [0, 0, 0],
            [6, 0, 0],
            [0, 6, 0],
            [0, 0, 6],
          ],
          faces: [
            [0, 1, 2],
            [0, 3, 1],
            [0, 2, 3],
            [1, 3, 2],
          ],
        }),
      },
    ];

    for (const { label, solid } of otherPrimitives) {
      const mesh = ManifoldWorker.evaluateSolid(solid);
      const signedVol = computeRawSignedVolume(mesh);
      assert.ok(signedVol > 0, `${label}: expected positive signed volume, got ${signedVol}`);
      assertOutwardTriangleWinding(mesh, label, false);
    }
  });

  it("satisfies CSG monotonicity and analytical integrals for sphere-cube and nested sphere booleans", () => {
    const cube = box({ width: 15, height: 15, depth: 15 });
    const ball = sphere({ radius: 10, widthSegments: 32, heightSegments: 16 });

    const cubeVol = computeRawSignedVolume(ManifoldWorker.evaluateSolid(cube));
    const ballVol = computeRawSignedVolume(ManifoldWorker.evaluateSolid(ball));
    assert.ok(Math.abs(cubeVol - 3375) < 1e-6);
    assert.ok(ballVol > 0);

    const uMesh = ManifoldWorker.evaluateSolid(union(cube, ball));
    const iMesh = ManifoldWorker.evaluateSolid(intersect(cube, ball));
    const dMesh = ManifoldWorker.evaluateSolid(subtract(cube, ball));

    const vUnion = computeRawSignedVolume(uMesh);
    const vIntersect = computeRawSignedVolume(iMesh);
    const vDiff = computeRawSignedVolume(dMesh);

    assert.ok(vUnion > 0 && vIntersect > 0 && vDiff > 0, "Boolean results must have positive signed volume");
    // Monotonicity invariants
    assert.ok(
      vIntersect <= Math.min(cubeVol, ballVol),
      `Monotonicity violated: V(A∩B)=${vIntersect} > min(V(A)=${cubeVol}, V(B)=${ballVol})`,
    );
    assert.ok(
      vUnion >= Math.max(cubeVol, ballVol),
      `Monotonicity violated: V(A∪B)=${vUnion} < max(V(A)=${cubeVol}, V(B)=${ballVol})`,
    );
    assert.ok(vDiff <= cubeVol, `Monotonicity violated: V(A\\B)=${vDiff} > V(A)=${cubeVol}`);
    // Partition identity: V(A ∩ B) + V(A \ B) == V(A)
    assert.ok(
      Math.abs(vIntersect + vDiff - cubeVol) / cubeVol < 1e-4,
      `Cube partition mismatch: ${vIntersect} + ${vDiff} != ${cubeVol}`,
    );

    // Exact analytical CSG volumes for cube(15, center=true) and sphere(r=10):
    // 6 disjoint spherical caps of height h = 10 - 7.5 = 2.5 protrude beyond the cube faces.
    const capH = 2.5;
    const sixCapsVol = 6 * ((Math.PI * capH * capH) / 3) * (3 * 10 - capH);
    const analyticalUnion = 3375 + sixCapsVol; // ~4454.9224
    const analyticalIntersect = (4 / 3) * Math.PI * 10 ** 3 - sixCapsVol; // ~3108.8678
    const analyticalDiff = 3375 - analyticalIntersect; // ~266.1322

    assert.ok(
      Math.abs(vUnion - analyticalUnion) / analyticalUnion < 0.015,
      `Union volume ${vUnion.toFixed(2)} deviates from analytical ${analyticalUnion.toFixed(2)}`,
    );
    assert.ok(
      Math.abs(vIntersect - analyticalIntersect) / analyticalIntersect < 0.015,
      `Intersect volume ${vIntersect.toFixed(2)} deviates from analytical ${analyticalIntersect.toFixed(2)}`,
    );
    assert.ok(
      Math.abs(vDiff - analyticalDiff) / analyticalDiff < 0.035,
      `Difference volume ${vDiff.toFixed(2)} deviates from analytical ${analyticalDiff.toFixed(2)}`,
    );

    // Nested sphere containment: B(r=8) strictly inside A(r=10)
    const outer = sphere({ radius: 10 });
    const inner = sphere({ radius: 8 });
    const vOuter = computeRawSignedVolume(ManifoldWorker.evaluateSolid(outer));
    const vInner = computeRawSignedVolume(ManifoldWorker.evaluateSolid(inner));
    const vNestUnion = computeRawSignedVolume(ManifoldWorker.evaluateSolid(union(outer, inner)));
    const vNestInter = computeRawSignedVolume(ManifoldWorker.evaluateSolid(intersect(outer, inner)));
    const vNestDiff = computeRawSignedVolume(ManifoldWorker.evaluateSolid(subtract(outer, inner)));

    assert.ok(Math.abs(vNestUnion - vOuter) / vOuter < 1e-3, `Nested union ${vNestUnion} != outer ${vOuter}`);
    assert.ok(Math.abs(vNestInter - vInner) / vInner < 1e-3, `Nested intersect ${vNestInter} != inner ${vInner}`);
    assert.ok(
      Math.abs(vNestDiff - (vOuter - vInner)) / (vOuter - vInner) < 1e-3,
      `Nested diff ${vNestDiff} != ${vOuter - vInner}`,
    );
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  compileSdfTapeToWgsl,
  createSdfKernel,
  packSdfParamsBuffer,
  type DualContourMeshResult,
} from "../src/index.js";

function computeMeshMetrics(mesh: DualContourMeshResult): {
  signedVolume: number;
  boundaryEdges: number;
  nonManifoldEdges: number;
  triangleCount: number;
} {
  const { vertices, indices } = mesh;
  let signedVol6 = 0;
  const directedCounts = new Map<string, number>();

  const triCount = Math.floor(indices.length / 3);
  for (let t = 0; t < triCount; t++) {
    const a = indices[t * 3]!;
    const b = indices[t * 3 + 1]!;
    const c = indices[t * 3 + 2]!;

    const ax = vertices[a * 3]!;
    const ay = vertices[a * 3 + 1]!;
    const az = vertices[a * 3 + 2]!;
    const bx = vertices[b * 3]!;
    const by = vertices[b * 3 + 1]!;
    const bz = vertices[b * 3 + 2]!;
    const cx = vertices[c * 3]!;
    const cy = vertices[c * 3 + 1]!;
    const cz = vertices[c * 3 + 2]!;

    signedVol6 += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);

    const edges: Array<[number, number]> = [
      [a, b],
      [b, c],
      [c, a],
    ];
    for (const [u, v] of edges) {
      const k = `${u}:${v}`;
      directedCounts.set(k, (directedCounts.get(k) ?? 0) + 1);
    }
  }

  let boundaryEdges = 0;
  let nonManifoldEdges = 0;
  for (const [key, count] of directedCounts) {
    if (count !== 1) nonManifoldEdges++;
    const [u, v] = key.split(":");
    const rev = `${v}:${u}`;
    if ((directedCounts.get(rev) ?? 0) !== 1) {
      boundaryEdges++;
    }
  }

  return {
    signedVolume: signedVol6 / 6,
    boundaryEdges,
    nonManifoldEdges,
    triangleCount: triCount,
  };
}

describe("Interval-Pruned Dual Contouring & WebGPU WGSL Codegen", () => {
  it("extracts a sharp, watertight box mesh with accurate volume and cardinal face normals", async () => {
    const b = await createSdfKernel();
    const bx = b.box(10, 6, 4, 42);

    const mesh = b.extractDualContourMesh(bx, [-8, -8, -8], [8, 8, 8], 4);
    assert.ok(mesh.stats.vertexCount > 0);
    assert.ok(mesh.stats.triangleCount > 0);

    const metrics = computeMeshMetrics(mesh);
    assert.equal(metrics.boundaryEdges, 0, "box mesh must be watertight (0 boundary edges)");
    assert.equal(metrics.nonManifoldEdges, 0, "box mesh must be 2-manifold");

    // Exact box volume = 10 * 6 * 4 = 240.0
    const relErr = Math.abs(metrics.signedVolume - 240.0) / 240.0;
    assert.ok(relErr < 0.01, `expected volume ~240.0 within 1%, got ${metrics.signedVolume}`);

    // Verify sharp axis-aligned triangle face normals via QEF placement
    let axisAlignedFaces = 0;
    for (let t = 0; t < metrics.triangleCount; t++) {
      const a = mesh.indices[t * 3]!;
      const c = mesh.indices[t * 3 + 2]!;
      const bIdx = mesh.indices[t * 3 + 1]!;
      const ux = mesh.vertices[bIdx * 3]! - mesh.vertices[a * 3]!;
      const uy = mesh.vertices[bIdx * 3 + 1]! - mesh.vertices[a * 3 + 1]!;
      const uz = mesh.vertices[bIdx * 3 + 2]! - mesh.vertices[a * 3 + 2]!;
      const vx = mesh.vertices[c * 3]! - mesh.vertices[a * 3]!;
      const vy = mesh.vertices[c * 3 + 1]! - mesh.vertices[a * 3 + 1]!;
      const vz = mesh.vertices[c * 3 + 2]! - mesh.vertices[a * 3 + 2]!;

      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz);
      if (len > 1e-9) {
        const maxAxis = Math.max(Math.abs(nx), Math.abs(ny), Math.abs(nz)) / len;
        if (maxAxis > 0.999) {
          axisAlignedFaces++;
        }
      }
    }
    const alignedRatio = axisAlignedFaces / metrics.triangleCount;
    assert.ok(alignedRatio > 0.95, `expected >95% sharp cardinal faces, got ${(alignedRatio * 100).toFixed(1)}%`);
  });

  it("prunes >80% of 3D space via interval octree traversal at depth=5", async () => {
    const b = await createSdfKernel();
    const sph = b.sphere(4, 1);

    const mesh = b.extractDualContourMesh(sph, [-8, -8, -8], [8, 8, 8], 5);
    assert.ok(mesh.stats.prunedNodes > 0, `expected prunedNodes > 0, got ${mesh.stats.prunedNodes}`);
    assert.ok(mesh.stats.activeCells < 5000, `expected <5000 active cells out of 32768, got ${mesh.stats.activeCells}`);
  });

  it("extracts a watertight sphere mesh within 2% of analytical volume", async () => {
    const b = await createSdfKernel();
    const sph = b.sphere(5, 7);

    const mesh = b.extractDualContourMesh(sph, [-7, -7, -7], [7, 7, 7], 4);
    const metrics = computeMeshMetrics(mesh);
    assert.equal(metrics.boundaryEdges, 0, "sphere mesh must be watertight");
    assert.equal(metrics.nonManifoldEdges, 0, "sphere mesh must be 2-manifold");

    const expectedVol = (4 / 3) * Math.PI * 5 * 5 * 5;
    const relErr = Math.abs(metrics.signedVolume - expectedVol) / expectedVol;
    assert.ok(
      relErr < 0.02,
      `expected sphere volume ~${expectedVol.toFixed(2)} within 2%, got ${metrics.signedVolume}`,
    );
  });

  it("preserves per-vertex CSG provenance IDs on extracted meshes", async () => {
    const b = await createSdfKernel();
    const PROV_BOX = 101;
    const PROV_HOLE = 202;

    const part = b.subtract(b.box(12, 12, 6, PROV_BOX), b.cylinder(2.5, 10, PROV_HOLE));
    const mesh = b.extractDualContourMesh(part, [-8, -8, -8], [8, 8, 8], 4);

    const metrics = computeMeshMetrics(mesh);
    assert.equal(metrics.boundaryEdges, 0, "CSG mesh must be watertight");

    const uniqueProvs = new Set<number>(mesh.provenanceIds);
    assert.ok(uniqueProvs.has(PROV_BOX), "expected PROV_BOX (101) in extracted mesh provenanceIds");
    assert.ok(uniqueProvs.has(PROV_HOLE), "expected PROV_HOLE (202) in extracted mesh provenanceIds");
  });

  it("compiles parameterized SDF tape to WebGPU WGSL shaders and packs parameter buffers", async () => {
    const b = await createSdfKernel();
    const boxW = b.param("boxW", 10);
    const cylR = b.param("cylR", 2.5);
    const blendK = b.param("blendK", 0.75);
    const gyrScale = b.param("gyrScale", 0.5);

    const solid = b.smoothUnion(b.box(boxW, 8, 4, 11), b.cylinder(cylR, 10, 22), blendK);
    const root = b.intersect(solid, b.gyroid(gyrScale, 0.2, 33));

    const bundle = compileSdfTapeToWgsl(b, root, {
      maxRaySteps: 64,
      workgroupSize: [4, 4, 4],
    });

    assert.deepEqual(bundle.paramLayout, ["boxW", "cylR", "blendK", "gyrScale"]);
    assert.equal(bundle.nodeCount, root.id + 1);

    assert.match(bundle.evalSdfWgsl, /struct SdfHit/);
    assert.match(bundle.evalSdfWgsl, /fn eval_sdf\(p: vec3<f32>\) -> SdfHit/);
    assert.match(bundle.evalSdfWgsl, /sdf_params\[0u\]/);
    assert.match(bundle.evalSdfWgsl, /sdf_smin\(/);

    assert.match(bundle.raymarchFragmentWgsl, /@fragment/);
    assert.match(bundle.raymarchFragmentWgsl, /@location\(1\) provenance: u32/);
    assert.match(bundle.raymarchFragmentWgsl, /step < 64/);

    assert.match(bundle.computeGridWgsl, /@compute @workgroup_size\(4, 4, 4\)/);
    assert.match(bundle.computeGridWgsl, /grid_out\[idx\] = eval_sdf\(p\);/);

    b.setParam("boxW", 14.5);
    b.setParam("blendK", 1.25);
    const buf = packSdfParamsBuffer(b, bundle.paramLayout);
    assert.equal(buf.length, 4);
    assert.ok(Math.abs(buf[0]! - 14.5) < 1e-6);
    assert.ok(Math.abs(buf[1]! - 2.5) < 1e-6);
    assert.ok(Math.abs(buf[2]! - 1.25) < 1e-6);
    assert.ok(Math.abs(buf[3]! - 0.5) < 1e-6);
  });
});

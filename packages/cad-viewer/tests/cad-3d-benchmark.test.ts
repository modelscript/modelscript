// SPDX-License-Identifier: AGPL-3.0-or-later

import { AssemblyBVH, AssemblyClusteringEngine, type AABB, type BVHItem, type FrustumPlane } from "@modelscript/cad";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as THREE from "three";
import type { CadComponent } from "../src/CadViewer";
import {
  computeProceduralGeometryKey,
  extractCameraFrustumPlanes,
  pickInstancedClusterWithBvh,
} from "../src/InstancedCadAssembly";

function makeBoxProceduralMesh(hx: number, hy: number, hz: number) {
  return {
    vertices: [
      -hx,
      -hy,
      -hz,
      hx,
      -hy,
      -hz,
      hx,
      hy,
      -hz,
      -hx,
      hy,
      -hz,
      -hx,
      -hy,
      hz,
      hx,
      -hy,
      hz,
      hx,
      hy,
      hz,
      -hx,
      hy,
      hz,
    ],
    indices: [
      4, 5, 6, 4, 6, 7, 1, 0, 3, 1, 3, 2, 3, 7, 6, 3, 6, 2, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 0, 4, 7, 0, 7, 3,
    ],
    normals: [-1, -1, -1, 1, -1, -1, 1, 1, -1, -1, 1, -1, -1, -1, 1, 1, -1, 1, 1, 1, 1, -1, 1, 1],
  };
}

const INSTANCE_COUNT = 2000;
const FRAME_BUDGET_MS = 16.67;

function createProceduralAssembly(count = INSTANCE_COUNT): {
  components: CadComponent[];
  bvhItems: BVHItem[];
} {
  const variants = [
    makeBoxProceduralMesh(0.4, 0.4, 0.8),
    makeBoxProceduralMesh(0.6, 0.3, 0.3),
    makeBoxProceduralMesh(0.25, 0.9, 0.25),
    makeBoxProceduralMesh(0.5, 0.5, 0.5),
    makeBoxProceduralMesh(0.7, 0.2, 0.4),
  ];
  const halfExtents: readonly [number, number, number][] = [
    [0.4, 0.4, 0.8],
    [0.6, 0.3, 0.3],
    [0.25, 0.9, 0.25],
    [0.5, 0.5, 0.5],
    [0.7, 0.2, 0.4],
  ];

  const components: CadComponent[] = new Array(count);
  const bvhItems: BVHItem[] = new Array(count);

  const cols = 20;
  const rows = 10;
  const spacing = 4.0;

  for (let i = 0; i < count; i++) {
    const vIdx = i % variants.length;
    const gx = (i % cols) - cols / 2;
    const gy = (Math.floor(i / cols) % rows) - rows / 2;
    const gz = Math.floor(i / (cols * rows)) - 5;
    const px = gx * spacing;
    const py = gy * spacing;
    const pz = gz * spacing;
    const he = halfExtents[vIdx]!;

    components[i] = {
      name: `part_${i}`,
      cad: {
        uri: "procedural://benchmark",
        position: [px, py, pz],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
      },
      proceduralMesh: variants[vIdx],
    };

    bvhItems[i] = {
      id: i,
      aabb: {
        min: [px - he[0], py - he[1], pz - he[2]],
        max: [px + he[0], py + he[1], pz + he[2]],
      },
    };
  }

  return { components, bvhItems };
}

describe("@modelscript/cad-viewer 3D performance benchmark (2,000 instances)", () => {
  const { components, bvhItems } = createProceduralAssembly(INSTANCE_COUNT);
  const bvh = new AssemblyBVH(bvhItems);

  it("clusters 2,000 procedural CAD instances via computeProceduralGeometryKey + AssemblyClusteringEngine.cluster", () => {
    const t0 = performance.now();
    const descriptors = components.map((comp) => ({
      name: comp.name,
      geometryKey: computeProceduralGeometryKey(comp)!,
      position: comp.cad.position,
    }));
    const clustered = AssemblyClusteringEngine.cluster(descriptors, { minInstanceCount: 2 });
    const elapsedMs = performance.now() - t0;

    assert.equal(clustered.totalParts, INSTANCE_COUNT);
    assert.equal(clustered.clusters.length, 5);
    assert.equal(clustered.singletons.length, 0);
    assert.ok(
      elapsedMs < 500,
      `Expected 2,000-instance key hashing + clustering < 500ms, got ${elapsedMs.toFixed(2)}ms`,
    );
  });

  it("constructs and refits a 2,000-item AssemblyBVH within real-time frame budget", () => {
    const buildStart = performance.now();
    const freshBvh = new AssemblyBVH(bvhItems);
    const buildMs = performance.now() - buildStart;

    assert.equal(freshBvh.totalItems, INSTANCE_COUNT);
    assert.ok(freshBvh.depth > 1);
    assert.ok(buildMs < 250, `Expected 2,000-item AssemblyBVH construction < 250ms, got ${buildMs.toFixed(2)}ms`);

    const shiftedBounds = new Map<number, AABB>();
    for (let i = 0; i < bvhItems.length; i++) {
      const box = bvhItems[i]!.aabb;
      const dx = 0.5;
      const dy = -0.25;
      shiftedBounds.set(i, {
        min: [box.min[0] + dx, box.min[1] + dy, box.min[2]],
        max: [box.max[0] + dx, box.max[1] + dy, box.max[2]],
      });
    }

    const refitStart = performance.now();
    freshBvh.refit(shiftedBounds);
    const refitMs = performance.now() - refitStart;

    assert.ok(
      refitMs < FRAME_BUDGET_MS,
      `Expected 2,000-item AssemblyBVH.refit < ${FRAME_BUDGET_MS}ms frame budget, got ${refitMs.toFixed(2)}ms`,
    );
  });

  it("runs 100 extractCameraFrustumPlanes + bvh.queryFrustum passes comfortably within 60 FPS frame budget", () => {
    const passes = 100;
    const camera = new THREE.PerspectiveCamera(55, 16 / 9, 0.5, 60);
    const outMatrix = new THREE.Matrix4();
    const outPlanes: [number, number, number, number][] = [
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 0],
    ];
    const bvhPlanes: FrustumPlane[] = Array.from({ length: 6 }, () => ({
      normal: [0, 0, 0] as [number, number, number],
      distance: 0,
    }));

    // Warm up JIT
    camera.position.set(0, 0, 35);
    camera.lookAt(0, 0, 0);
    camera.updateProjectionMatrix();
    extractCameraFrustumPlanes(camera, outMatrix, outPlanes);
    for (let j = 0; j < 6; j++) {
      bvhPlanes[j]!.normal[0] = outPlanes[j]![0];
      bvhPlanes[j]!.normal[1] = outPlanes[j]![1];
      bvhPlanes[j]!.normal[2] = outPlanes[j]![2];
      bvhPlanes[j]!.distance = outPlanes[j]![3];
    }
    const warmupVisible = bvh.queryFrustum(bvhPlanes);
    assert.ok(warmupVisible.length > 0 && warmupVisible.length < INSTANCE_COUNT);

    let totalVisible = 0;
    const t0 = performance.now();
    for (let i = 0; i < passes; i++) {
      const angle = (i / passes) * Math.PI * 2;
      camera.position.set(Math.cos(angle) * 32, Math.sin(angle * 0.5) * 8, Math.sin(angle) * 32);
      camera.lookAt(0, 0, 0);
      extractCameraFrustumPlanes(camera, outMatrix, outPlanes);
      for (let j = 0; j < 6; j++) {
        bvhPlanes[j]!.normal[0] = outPlanes[j]![0];
        bvhPlanes[j]!.normal[1] = outPlanes[j]![1];
        bvhPlanes[j]!.normal[2] = outPlanes[j]![2];
        bvhPlanes[j]!.distance = outPlanes[j]![3];
      }
      const visible = bvh.queryFrustum(bvhPlanes);
      totalVisible += visible.length;
    }
    const totalMs = performance.now() - t0;
    const avgPassMs = totalMs / passes;

    assert.ok(totalVisible > 0);
    assert.ok(
      avgPassMs < FRAME_BUDGET_MS * 0.25,
      `Expected frustum cull pass avg < ${(FRAME_BUDGET_MS * 0.25).toFixed(2)}ms, got ${avgPassMs.toFixed(3)}ms`,
    );
  });

  it("runs 100 pickInstancedClusterWithBvh raycasts comfortably within real-time frame budget", () => {
    const rayCount = 100;
    const groupMatrix = new THREE.Matrix4().compose(
      new THREE.Vector3(2, -1, 3),
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.35),
      new THREE.Vector3(1, 1, 1),
    );
    const hiddenModes = new Uint8Array(INSTANCE_COUNT);
    hiddenModes.fill(1);
    for (let i = 0; i < INSTANCE_COUNT; i += 10) {
      hiddenModes[i] = 0;
    }

    const rayOrigin = new THREE.Vector3();
    const rayDir = new THREE.Vector3(0, 0, -1);

    let hitCount = 0;
    const t0 = performance.now();
    for (let i = 0; i < rayCount; i++) {
      const itemIdx = (i * 19) % INSTANCE_COUNT;
      const box = bvhItems[itemIdx]!.aabb;
      const cx = 0.5 * (box.min[0] + box.max[0]);
      const cy = 0.5 * (box.min[1] + box.max[1]);
      // Aim through the transformed world-space target along local -Z
      rayOrigin.set(cx, cy, 50).applyMatrix4(groupMatrix);
      rayDir.set(0, 0, -1).transformDirection(groupMatrix).normalize();
      const hit = pickInstancedClusterWithBvh(bvh, rayOrigin, rayDir, groupMatrix, hiddenModes);
      if (hit) hitCount++;
    }
    const totalMs = performance.now() - t0;
    const avgRayMs = totalMs / rayCount;

    assert.ok(hitCount > 0, "Expected at least one raycast hit on 2,000-instance assembly");
    assert.ok(
      avgRayMs < FRAME_BUDGET_MS * 0.15,
      `Expected BVH raycast avg < ${(FRAME_BUDGET_MS * 0.15).toFixed(2)}ms, got ${avgRayMs.toFixed(3)}ms`,
    );
  });
});

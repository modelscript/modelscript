// SPDX-License-Identifier: AGPL-3.0-or-later

import { AssemblyBVH, AssemblyClusteringEngine, LoDTier, type FrustumPlane } from "@modelscript/cad";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as THREE from "three";
import type { CadComponent } from "../src/CadViewer";
import {
  computePerInstanceVisibilityMask,
  computeProceduralGeometryKey,
  extractCameraFrustumPlanes,
  pickInstancedClusterWithBvh,
  resolveClusterLodGeometry,
} from "../src/InstancedCadAssembly";

function makeBoxMesh(hx = 1, hy = 1, hz = 1, color?: [number, number, number, number]) {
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
    ...(color ? { color } : {}),
  };
}

describe("@modelscript/cad-viewer InstancedCadAssembly helpers", () => {
  describe("computeProceduralGeometryKey", () => {
    it("returns null when component has no valid proceduralMesh", () => {
      const gltfComp: CadComponent = {
        name: "wheel_1",
        cad: { uri: "modelica://Test/wheel.glb", position: [0, 0, 0] },
      };
      assert.equal(computeProceduralGeometryKey(gltfComp), null);

      const emptyMeshComp: CadComponent = {
        name: "empty_proc",
        cad: { uri: "procedural://inline", position: [0, 0, 0] },
        proceduralMesh: { vertices: [], indices: [], normals: [] },
      };
      assert.equal(computeProceduralGeometryKey(emptyMeshComp), null);
    });

    it("groups identical procedural meshes and separates distinct ones regardless of generic URIs", () => {
      const boltA: CadComponent = {
        name: "bolt_1",
        cad: { uri: "procedural://", position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
        proceduralMesh: makeBoxMesh(0.5, 0.5, 1.0, [0.8, 0.2, 0.2, 1]),
      };
      const boltB: CadComponent = {
        name: "bolt_2",
        cad: { uri: "procedural://inline", position: [10, 2, -5], rotation: [0, 90, 0], scale: [2, 1, 1] },
        proceduralMesh: makeBoxMesh(0.5, 0.5, 1.0, [0.2, 0.6, 0.9, 1]),
      };
      const nut: CadComponent = {
        name: "nut_1",
        cad: { uri: "procedural://inline", position: [3, 0, 0] },
        proceduralMesh: makeBoxMesh(0.75, 0.75, 0.4),
      };
      const reindexedBox: CadComponent = {
        name: "reindexed_1",
        cad: { uri: "procedural://", position: [0, 0, 0] },
        proceduralMesh: {
          ...makeBoxMesh(0.5, 0.5, 1.0),
          indices: [
            4, 6, 5, 4, 7, 6, 1, 3, 0, 1, 2, 3, 3, 6, 7, 3, 2, 6, 0, 5, 1, 0, 4, 5, 1, 6, 2, 1, 5, 6, 0, 7, 4, 0, 3, 7,
          ],
        },
      };

      const keyA = computeProceduralGeometryKey(boltA);
      const keyB = computeProceduralGeometryKey(boltB);
      const keyNut = computeProceduralGeometryKey(nut);
      const keyReindexed = computeProceduralGeometryKey(reindexedBox);

      assert.ok(keyA);
      assert.equal(keyA, keyB);
      assert.notEqual(keyA, keyNut);
      assert.notEqual(keyA, keyReindexed);

      // Verify AssemblyClusteringEngine batches identical procedural parts and keeps singletons separate
      const clustered = AssemblyClusteringEngine.cluster(
        [boltA, boltB, nut].map((c) => ({
          name: c.name,
          geometryKey: computeProceduralGeometryKey(c)!,
          position: c.cad.position,
        })),
        { minInstanceCount: 2 },
      );
      assert.equal(clustered.clusters.length, 1);
      assert.equal(clustered.clusters[0]!.count, 2);
      assert.deepEqual(clustered.clusters[0]!.instanceNames, ["bolt_1", "bolt_2"]);
      assert.equal(clustered.singletons.length, 1);
      assert.equal(clustered.singletons[0]!.name, "nut_1");
    });
  });

  describe("extractCameraFrustumPlanes + AssemblyBVH.queryFrustum", () => {
    it("finds items in front of a PerspectiveCamera and culls items behind or outside it", () => {
      const camera = new THREE.PerspectiveCamera(60, 1.5, 1, 100);
      camera.position.set(0, 0, 10);
      camera.lookAt(0, 0, 0);
      camera.updateProjectionMatrix();

      const outMatrix = new THREE.Matrix4();
      const outPlanes: [number, number, number, number][] = [
        [0, 0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0],
      ];

      const planes = extractCameraFrustumPlanes(camera, outMatrix, outPlanes);
      assert.equal(planes, outPlanes);
      assert.equal(planes.length, 6);

      const bvh = new AssemblyBVH([
        // 0: Directly in front of camera at origin (inside frustum)
        { id: 0, aabb: { min: [-1, -1, -1], max: [1, 1, 1] } },
        // 1: Behind camera (z > 10)
        { id: 1, aabb: { min: [-1, -1, 15], max: [1, 1, 17] } },
        // 2: Beyond far plane (z < -90)
        { id: 2, aabb: { min: [-1, -1, -120], max: [1, 1, -110] } },
        // 3: Far off to the right outside FOV
        { id: 3, aabb: { min: [50, -1, -1], max: [52, 1, 1] } },
        // 4: Near camera but inside frustum (z = 5)
        { id: 4, aabb: { min: [0, 0, 4], max: [1, 1, 6] } },
      ]);

      const bvhPlanes: FrustumPlane[] = planes.map(([a, b, c, d]) => ({
        normal: [a, b, c],
        distance: d,
      }));
      const visibleIds = bvh.queryFrustum(bvhPlanes).sort((a, b) => a - b);
      assert.deepEqual(visibleIds, [0, 4]);
    });

    it("allocates zero new tuples when scratch outMatrix and outPlanes are reused", () => {
      const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.5, 200);
      camera.position.set(5, 5, 15);
      camera.lookAt(0, 0, 0);

      const outMatrix = new THREE.Matrix4();
      const p0: [number, number, number, number] = [0, 0, 0, 0];
      const outPlanes: [number, number, number, number][] = [
        p0,
        [0, 0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0],
      ];

      const res1 = extractCameraFrustumPlanes(camera, outMatrix, outPlanes);
      assert.equal(res1, outPlanes);
      assert.equal(res1[0], p0);

      camera.position.set(-8, 2, 12);
      camera.lookAt(0, 0, 0);
      const res2 = extractCameraFrustumPlanes(camera, outMatrix, outPlanes);
      assert.equal(res2, outPlanes);
      assert.equal(res2[0], p0);
    });
  });

  describe("resolveClusterLodGeometry", () => {
    it("returns the right geometry and visibility for all 4 LoDTier values and fallbacks", () => {
      const fullGeo = { kind: "full" };
      const decGeo = { kind: "decimated" };
      const proxyGeo = { kind: "proxy" };

      assert.deepEqual(resolveClusterLodGeometry(LoDTier.Full, fullGeo, decGeo, proxyGeo), {
        geometry: fullGeo,
        visible: true,
      });
      assert.deepEqual(resolveClusterLodGeometry(LoDTier.Decimated, fullGeo, decGeo, proxyGeo), {
        geometry: decGeo,
        visible: true,
      });
      assert.deepEqual(resolveClusterLodGeometry(LoDTier.Proxy, fullGeo, decGeo, proxyGeo), {
        geometry: proxyGeo,
        visible: true,
      });
      assert.deepEqual(resolveClusterLodGeometry(LoDTier.Culled, fullGeo, decGeo, proxyGeo), {
        geometry: fullGeo,
        visible: false,
      });

      // Fallback chain when decimated / proxy geometries are absent
      assert.deepEqual(resolveClusterLodGeometry(LoDTier.Decimated, fullGeo, undefined, proxyGeo), {
        geometry: fullGeo,
        visible: true,
      });
      assert.deepEqual(resolveClusterLodGeometry(LoDTier.Proxy, fullGeo, decGeo, undefined), {
        geometry: decGeo,
        visible: true,
      });
      assert.deepEqual(resolveClusterLodGeometry(LoDTier.Proxy, fullGeo, undefined, undefined), {
        geometry: fullGeo,
        visible: true,
      });
    });
  });

  describe("pickInstancedClusterWithBvh", () => {
    it("hits the closest instance in cluster-local coordinates and returns null on a miss", () => {
      const bvh = new AssemblyBVH([
        { id: 0, aabb: { min: [-1, -1, 4], max: [1, 1, 6] } },
        { id: 1, aabb: { min: [-1, -1, -2], max: [1, 1, 0] } },
        { id: 2, aabb: { min: [10, 10, -1], max: [12, 12, 1] } },
      ]);

      const rayOrigin = new THREE.Vector3(0, 0, 10);
      const rayDir = new THREE.Vector3(0, 0, -1);

      const hit = pickInstancedClusterWithBvh(bvh, rayOrigin, rayDir, null);
      assert.ok(hit);
      assert.equal(hit.id, 0);
      assert.ok(Math.abs(hit.distance - 4) < 1e-6);

      // Ray missing all instances
      const miss = pickInstancedClusterWithBvh(bvh, new THREE.Vector3(5, 5, 10), new THREE.Vector3(0, 0, -1), null);
      assert.equal(miss, null);
    });

    it("transforms world rays through groupMatrixWorld inverse and respects hiddenModes", () => {
      const bvh = new AssemblyBVH([
        // Near instance along local -Z from local z=10
        { id: 0, aabb: { min: [-1, -1, 1], max: [1, 1, 3] } },
        // Farther instance behind id 0 along local -Z
        { id: 1, aabb: { min: [-1, -1, -5], max: [1, 1, -3] } },
      ]);

      // Rotate cluster +90 deg around Y (local +Z maps to world +X) and translate to (20, 5, 0)
      const groupMatrix = new THREE.Matrix4().compose(
        new THREE.Vector3(20, 5, 0),
        new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2),
        new THREE.Vector3(1, 1, 1),
      );

      // World ray from (30, 5, 0) pointing (-1, 0, 0) maps to local (0, 0, 10) pointing (0, 0, -1)
      const hit = pickInstancedClusterWithBvh(
        bvh,
        new THREE.Vector3(30, 5, 0),
        new THREE.Vector3(-1, 0, 0),
        groupMatrix,
      );
      assert.ok(hit);
      assert.equal(hit.id, 0);

      // World ray aimed at local origin without group offset misses
      const miss = pickInstancedClusterWithBvh(
        bvh,
        new THREE.Vector3(0, 0, 10),
        new THREE.Vector3(0, 0, -1),
        groupMatrix,
      );
      assert.equal(miss, null);

      // Hiding instance 0 (VIS_HIDDEN = 0) skips it and picks instance 1 behind it
      const hiddenModes = new Uint8Array([0, 1]);
      const visibleBehind = pickInstancedClusterWithBvh(
        bvh,
        new THREE.Vector3(30, 5, 0),
        new THREE.Vector3(-1, 0, 0),
        groupMatrix,
        hiddenModes,
      );
      assert.ok(visibleBehind);
      assert.equal(visibleBehind.id, 1);

      // Hiding both instances along the ray returns null
      const allHidden = new Uint8Array([0, 0]);
      const hiddenMiss = pickInstancedClusterWithBvh(
        bvh,
        new THREE.Vector3(30, 5, 0),
        new THREE.Vector3(-1, 0, 0),
        groupMatrix,
        allHidden,
      );
      assert.equal(hiddenMiss, null);
    });
  });

  describe("computePerInstanceVisibilityMask", () => {
    it("culls behind-camera and distant sub-pixel instances while keeping close in-frustum instances visible", () => {
      const camera = new THREE.PerspectiveCamera(60, 1.5, 1, 200);
      camera.position.set(0, 0, 10);
      camera.lookAt(0, 0, 0);
      camera.updateProjectionMatrix();

      const rawPlanes = extractCameraFrustumPlanes(camera);
      const frustumPlanes: FrustumPlane[] = rawPlanes.map(([a, b, c, d]) => ({
        normal: [a, b, c],
        distance: d,
      }));

      const worldAabbs = [
        // 0: Close in-frustum unit cube at origin -> large screen diameter, visible (1)
        { min: [-1, -1, -1] as [number, number, number], max: [1, 1, 1] as [number, number, number] },
        // 1: Behind camera (z > 10) -> frustum culled (0)
        { min: [-1, -1, 15] as [number, number, number], max: [1, 1, 17] as [number, number, number] },
        // 2: In-frustum at z = -140 (distance 150), tiny radius -> < 2px screen diameter, culled (0)
        {
          min: [-0.01, -0.01, -140.01] as [number, number, number],
          max: [0.01, 0.01, -139.99] as [number, number, number],
        },
        // 3: Outside right frustum plane -> frustum culled (0)
        { min: [60, -1, -1] as [number, number, number], max: [62, 1, 1] as [number, number, number] },
        // 4: Near camera at z = 5 -> visible (1)
        { min: [0, 0, 4] as [number, number, number], max: [1, 1, 6] as [number, number, number] },
      ];

      const reusableMask = new Uint8Array(worldAabbs.length);
      const mask = computePerInstanceVisibilityMask(worldAabbs, frustumPlanes, [0, 0, 10], 60, 1080, reusableMask);

      assert.equal(mask, reusableMask);
      assert.deepEqual(Array.from(mask), [1, 0, 0, 0, 1]);

      // Allocates a fresh Uint8Array when outMask is omitted or undersized
      const allocatedMask = computePerInstanceVisibilityMask(
        worldAabbs,
        frustumPlanes,
        [0, 0, 10],
        60,
        1080,
        new Uint8Array(2),
      );
      assert.equal(allocatedMask.length, worldAabbs.length);
      assert.deepEqual(Array.from(allocatedMask), [1, 0, 0, 0, 1]);
    });
  });
});

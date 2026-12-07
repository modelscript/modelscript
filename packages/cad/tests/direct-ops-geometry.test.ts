// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import {
  box,
  computeMeshVolume,
  deleteFaces,
  extractSubShapeTopologyFromMesh,
  ManifoldWorker,
  offsetFace,
  selectBrepFaces,
  shell,
} from "../src/index.js";

console.log("=== Testing Direct B-Rep Geometry: OffsetFace, Shell, DeleteFaces ===");

{
  const base = box({ width: 10, height: 10, depth: 10, name: "Cube" });
  const baseMesh = ManifoldWorker.evaluateSolid(base);
  const baseVol = computeMeshVolume(baseMesh);
  assert(Math.abs(baseVol - 1000) < 1e-2, `Expected base volume ~1000, got ${baseVol}`);

  const topo = extractSubShapeTopologyFromMesh(baseMesh, "Cube");
  const topFaces = selectBrepFaces(topo, { kind: "plane", normalAxis: "Z" });
  assert.strictEqual(topFaces.length, 1, "Expected 1 +Z planar face");
  const topFaceId = topFaces[0]!.id;

  // 1. OffsetFace (+5 outward push along +Z -> 10 x 10 x 15 = 1500)
  const pushedOut = offsetFace(base, [topFaceId], 5, { name: "PushedOut" });
  const pushedOutMesh = ManifoldWorker.evaluateSolid(pushedOut);
  const pushedOutVol = computeMeshVolume(pushedOutMesh);
  assert(Math.abs(pushedOutVol - 1500) < 25, `Expected +5 offsetFace volume ~1500, got ${pushedOutVol}`);

  // 2. OffsetFace (-3 inward pull along -Z -> 10 x 10 x 7 = 700)
  const pulledIn = offsetFace(base, [topFaceId], -3, { name: "PulledIn" });
  const pulledInMesh = ManifoldWorker.evaluateSolid(pulledIn);
  const pulledInVol = computeMeshVolume(pulledInMesh);
  assert(Math.abs(pulledInVol - 700) < 25, `Expected -3 offsetFace volume ~700, got ${pulledInVol}`);

  // 3. Shell (thickness = 1, open top face -> 1000 - 8*8*9 = 424 < 600)
  const shelled = shell(base, 1, [topFaceId], { name: "ShelledCube" });
  const shelledMesh = ManifoldWorker.evaluateSolid(shelled);
  const shelledVol = computeMeshVolume(shelledMesh);
  assert(shelledVol > 200 && shelledVol < 600, `Expected shelled volume in (200, 600), got ${shelledVol}`);

  // 4. DeleteFaces removes targeted face triangles and preserves valid geometry
  const defeatured = deleteFaces(base, [topFaceId], { name: "DefeaturedCube" });
  const defeaturedMesh = ManifoldWorker.evaluateSolid(defeatured);
  assert(
    defeaturedMesh.indices.length > 0 && defeaturedMesh.indices.length < baseMesh.indices.length,
    `Expected fewer triangles after deleteFaces (${defeaturedMesh.indices.length} vs ${baseMesh.indices.length})`,
  );
  assert.strictEqual(defeaturedMesh.normals.length, defeaturedMesh.vertices.length);
  for (let i = 0; i < defeaturedMesh.normals.length; i++) {
    assert(Number.isFinite(defeaturedMesh.normals[i]), "Expected finite normal after deleteFaces");
  }
}

console.log("✅ Direct B-Rep geometry tests passed");

// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as THREE from "three";
import { buildBatchedStepMesh, type BatchedStepSolidInput } from "../src/BatchedStepAssembly";

describe("@modelscript/cad-viewer BatchedStepAssembly", () => {
  it("merges 3 heterogeneous geometries into 1 BatchedMesh, maps batchId <-> solidId, applies colors/matrices, and disposes cleanly", () => {
    const box = new THREE.BoxGeometry(1, 2, 3);
    const cylinder = new THREE.CylinderGeometry(0.5, 0.5, 2, 16);
    const cone = new THREE.ConeGeometry(0.75, 1.5, 12);

    const boxMatrix = new THREE.Matrix4().makeTranslation(4, 0, 0);
    const cylMatrix = new THREE.Matrix4().compose(
      new THREE.Vector3(0, 5, -2),
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 4),
      new THREE.Vector3(1, 2, 1),
    );

    const solids: BatchedStepSolidInput[] = [
      { id: "solid-box", geometry: box, color: "#ff3300", matrix: boxMatrix },
      { id: "solid-cyl", geometry: cylinder, color: "#00aa88", matrix: cylMatrix },
      { id: "solid-cone", geometry: cone, color: "#3366ff", position: [-3, 1, 2] },
    ];

    const material = new THREE.MeshPhysicalMaterial({ color: "#ffffff" });
    const result = buildBatchedStepMesh(solids, material);

    assert.ok(result.batchedMesh instanceof THREE.BatchedMesh);
    assert.equal(result.batchedMesh.isBatchedMesh, true);
    assert.equal(result.batchedMesh.instanceCount, 3);
    assert.equal(result.solidIdByBatchId.size, 3);
    assert.equal(result.batchIdBySolidId.size, 3);

    // Verify bidirectional batchId <-> solidId mappings
    for (const solid of solids) {
      const batchId = result.batchIdBySolidId.get(solid.id);
      assert.equal(typeof batchId, "number");
      assert.equal(result.solidIdByBatchId.get(batchId!), solid.id);
    }

    // Verify transforms were applied
    const outMat = new THREE.Matrix4();
    const boxBatchId = result.batchIdBySolidId.get("solid-box")!;
    result.batchedMesh.getMatrixAt(boxBatchId, outMat);
    for (let i = 0; i < 16; i++) {
      assert.ok(Math.abs(outMat.elements[i]! - boxMatrix.elements[i]!) < 1e-6);
    }

    const cylBatchId = result.batchIdBySolidId.get("solid-cyl")!;
    result.batchedMesh.getMatrixAt(cylBatchId, outMat);
    for (let i = 0; i < 16; i++) {
      assert.ok(Math.abs(outMat.elements[i]! - cylMatrix.elements[i]!) < 1e-6);
    }

    const coneBatchId = result.batchIdBySolidId.get("solid-cone")!;
    result.batchedMesh.getMatrixAt(coneBatchId, outMat);
    const conePos = new THREE.Vector3().setFromMatrixPosition(outMat);
    assert.ok(Math.abs(conePos.x - -3) < 1e-6);
    assert.ok(Math.abs(conePos.y - 1) < 1e-6);
    assert.ok(Math.abs(conePos.z - 2) < 1e-6);

    // Verify per-instance colors were applied
    const outColor = new THREE.Color();
    const expectedBoxColor = new THREE.Color("#ff3300");
    result.batchedMesh.getColorAt(boxBatchId, outColor);
    assert.ok(Math.abs(outColor.r - expectedBoxColor.r) < 1e-5);
    assert.ok(Math.abs(outColor.g - expectedBoxColor.g) < 1e-5);
    assert.ok(Math.abs(outColor.b - expectedBoxColor.b) < 1e-5);

    const expectedConeColor = new THREE.Color("#3366ff");
    result.batchedMesh.getColorAt(coneBatchId, outColor);
    assert.ok(Math.abs(outColor.r - expectedConeColor.r) < 1e-5);
    assert.ok(Math.abs(outColor.g - expectedConeColor.g) < 1e-5);
    assert.ok(Math.abs(outColor.b - expectedConeColor.b) < 1e-5);

    // Verify bounds were computed
    assert.ok(result.batchedMesh.boundingBox !== null);
    assert.ok(!result.batchedMesh.boundingBox.isEmpty());
    assert.ok(result.batchedMesh.boundingSphere !== null);
    assert.ok(result.batchedMesh.boundingSphere.radius > 0);

    // Verify clean disposal
    assert.doesNotThrow(() => result.dispose());

    box.dispose();
    cylinder.dispose();
    cone.dispose();
    material.dispose();
  });

  it("handles mixed indexed/non-indexed geometries and empty solid lists without throwing", () => {
    const nonIndexed = new THREE.BoxGeometry(1, 1, 1).toNonIndexed();
    nonIndexed.deleteAttribute("uv");
    const indexed = new THREE.CylinderGeometry(0.5, 0.5, 1, 8);
    const material = new THREE.MeshStandardMaterial();

    const mixed = buildBatchedStepMesh(
      [
        { id: "non-idx", geometry: nonIndexed, color: "#cccccc" },
        { id: "idx", geometry: indexed, color: "#4488ff", position: [2, 0, 0] },
      ],
      material,
    );
    assert.equal(mixed.batchedMesh.instanceCount, 2);
    mixed.dispose();

    const empty = buildBatchedStepMesh([], material);
    assert.equal(empty.batchedMesh.instanceCount, 0);
    assert.equal(empty.solidIdByBatchId.size, 0);
    assert.equal(empty.batchIdBySolidId.size, 0);
    empty.dispose();

    nonIndexed.dispose();
    indexed.dispose();
    material.dispose();
  });
});

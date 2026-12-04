// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { patchUrdfOriginTransform } from "../src/index.js";

describe("URDF 3D Gizmo <origin> Writeback", () => {
  const sampleUrdf = `<robot name="arm">
  <link name="base_link">
    <visual>
      <origin xyz="0 0 0.1" rpy="0 0 0"/>
      <geometry><box size="0.2 0.2 0.2"/></geometry>
    </visual>
  </link>
  <link name="upper_arm">
    <visual>
      <geometry><cylinder radius="0.05" length="0.4"/></geometry>
    </visual>
  </link>
  <joint name="shoulder_joint" type="revolute">
    <parent link="base_link"/>
    <child link="upper_arm"/>
    <origin xyz="0.1 0.2 0.3" rpy="0 0 0"/>
    <axis xyz="0 1 0"/>
  </joint>
</robot>`;

  it("translates a child link's owning joint <origin> with Y-up to Z-up conversion", () => {
    // Three.js delta (dx=0.5, dy=0.2 (up -> +Z), dz=-0.3 (-Z -> +Y))
    const res = patchUrdfOriginTransform(sampleUrdf, "upper_arm#0", {
      mode: "translate",
      delta: [0.5, 0.2, -0.3],
    });
    assert.strictEqual(res.applied, true);
    assert.ok(res.updatedSource.includes('xyz="0.6 0.5 0.5"'));
    // base_link visual origin remains untouched
    assert.ok(res.updatedSource.includes('xyz="0 0 0.1"'));
  });

  it("rotates a child link's owning joint <origin rpy>", () => {
    // Three.js delta (0, 90, 0) -> URDF rpy delta (0, 0, pi/2 = 1.5708)
    const res = patchUrdfOriginTransform(sampleUrdf, "upper_arm#0", {
      mode: "rotate",
      delta: [0, 90, 0],
    });
    assert.strictEqual(res.applied, true);
    assert.ok(res.updatedSource.includes('rpy="0 0 1.5708"'));
  });

  it("updates root link <visual> <origin> when no parent joint exists", () => {
    const res = patchUrdfOriginTransform(sampleUrdf, "base_link#0", {
      mode: "translate",
      delta: [0.25, 0.1, 0],
    });
    assert.strictEqual(res.applied, true);
    assert.ok(res.updatedSource.includes('xyz="0.25 0 0.2"'));
  });

  it("inserts <origin> when missing on target element", () => {
    const noOriginUrdf = `<robot name="minimal">
  <link name="base_link">
    <visual>
      <geometry><box size="1 1 1"/></geometry>
    </visual>
  </link>
</robot>`;
    const res = patchUrdfOriginTransform(noOriginUrdf, "base_link#0", {
      mode: "translate",
      delta: [1, 2, -3],
    });
    assert.strictEqual(res.applied, true);
    assert.ok(res.updatedSource.includes('<origin xyz="1 3 2" rpy="0 0 0"/>'));
  });

  it("locks scale operations cleanly", () => {
    const res = patchUrdfOriginTransform(sampleUrdf, "upper_arm#0", {
      mode: "scale",
      delta: [0.5, 0, 0],
    });
    assert.strictEqual(res.applied, false);
    assert.strictEqual(res.locked, true);
    assert.strictEqual(res.updatedSource, sampleUrdf);
  });
});

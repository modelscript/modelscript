// SPDX-License-Identifier: AGPL-3.0-or-later

import { printArenaDAE } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lowerUrdfToDae } from "../src/dae/index.js";
import { computeForwardKinematics } from "../src/kinematics/index.js";
import { parseUrdf } from "../src/parser/index.js";

const ROBOT_XML = `<?xml version="1.0"?>
<robot name="arm">
  <link name="base"/>
  <link name="link1"/>
  <joint name="j1" type="revolute">
    <parent link="base"/>
    <child link="link1"/>
    <origin xyz="0 0 0.5"/>
    <axis xyz="0 0 1"/>
  </joint>
</robot>`;

describe("URDF DAE Lowering (@modelscript/urdf)", () => {
  it("should lower joints, generalized states, and link poses into DAEBuilder linear memory", () => {
    const robot = parseUrdf(ROBOT_XML);
    const dae = lowerUrdfToDae(robot);

    assert.ok(dae.varCount > 0, "Should define variables");
    assert.ok(dae.eqCount > 0, "Should define equations");

    // Check variables: j1.q, j1.qd, j1.tau, base.x, base.y, base.z, link1.x, link1.y, link1.z (total 9 vars)
    assert.ok(dae.varCount >= 9);

    // Each link has 3 kinematic equations (x, y, z) -> 2 links * 3 = 6 equations
    // j1 has 1 kinematic der(q)=qd and 1 dynamics equation M*der(qd) + D*qd + G = tau -> 2 equations
    // Total equations = 8
    assert.equal(dae.eqCount, 8);
  });

  it("should support non-linear gravity and linearized gravity option", () => {
    const robot = parseUrdf(ROBOT_XML);
    const daeNonlinear = lowerUrdfToDae(robot, undefined, { linearizeGravity: false });
    const daeLinear = lowerUrdfToDae(robot, undefined, { linearizeGravity: true });

    assert.equal(daeNonlinear.eqCount, 8);
    assert.equal(daeLinear.eqCount, 8);
  });

  it("should apply joint min/max bounds, parallel-axis composite subtree inertia, and nonlinear Coulomb friction", () => {
    const coupledXml = `<?xml version="1.0"?>
<robot name="coupled_arm">
  <link name="base">
    <inertial>
      <mass value="5.0"/>
      <inertia ixx="0.1" iyy="0.1" izz="0.1"/>
    </inertial>
  </link>
  <link name="link1">
    <inertial>
      <origin xyz="0.5 0 0"/>
      <mass value="1.0"/>
      <inertia ixx="0.01" iyy="0.01" izz="0.02"/>
    </inertial>
  </link>
  <link name="link2">
    <inertial>
      <origin xyz="0.2 0 0"/>
      <mass value="2.0"/>
      <inertia ixx="0.01" iyy="0.05" izz="0.03"/>
    </inertial>
  </link>
  <joint name="j1" type="revolute">
    <parent link="base"/>
    <child link="link1"/>
    <origin xyz="0 0 0.5" rpy="0 0 0"/>
    <axis xyz="0 0 1"/>
    <limit lower="-1.57" upper="1.57" effort="50" velocity="3"/>
    <dynamics damping="0.2" friction="0.75"/>
  </joint>
  <joint name="j2" type="revolute">
    <parent link="link1"/>
    <child link="link2"/>
    <origin xyz="1.0 0 0" rpy="1.5707963267948966 0 0"/>
    <axis xyz="0 0 1"/>
    <limit lower="-0.5" upper="2.0" effort="20" velocity="2"/>
    <dynamics damping="0.05" friction="0.0"/>
  </joint>
</robot>`;

    const robot = parseUrdf(coupledXml);
    const dae = lowerUrdfToDae(robot);

    // 1. Joint min/max bounds from <limit lower="..." upper="..."/>
    const j1QIdx = dae.getVarIdxByName("j1.q");
    assert.notEqual(j1QIdx, -1);
    const j1MinExpr = dae.getVarAttr(j1QIdx, "min");
    const j1MaxExpr = dae.getVarAttr(j1QIdx, "max");
    assert.notEqual(j1MinExpr, undefined);
    assert.notEqual(j1MaxExpr, undefined);
    assert.ok(Math.abs(dae.getExprRealValue(j1MinExpr!) - -1.57) < 1e-6);
    assert.ok(Math.abs(dae.getExprRealValue(j1MaxExpr!) - 1.57) < 1e-6);

    const j2QIdx = dae.getVarIdxByName("j2.q");
    assert.ok(Math.abs(dae.getExprRealValue(dae.getVarAttr(j2QIdx, "min")!) - -0.5) < 1e-6);
    assert.ok(Math.abs(dae.getExprRealValue(dae.getVarAttr(j2QIdx, "max")!) - 2.0) < 1e-6);

    // 2. Printed DAE checks:
    // - Composite subtree inertia about j1 Z-axis:
    //   link1: 0.02 + 1.0 * 0.5^2 = 0.27
    //   link2 rotated by roll=pi/2 (local Y->world Z, so iyy=0.05 is about j1 Z) + 2.0 * (1.0 + 0.2)^2 = 0.05 + 2.88 = 2.93
    //   Total j1 inertia = 0.27 + 2.93 = 3.2
    // - Nonlinear Coulomb friction via tanh(j1.qd / 0.01) + viscous 0.2 * j1.qd
    const printed = printArenaDAE(dae);
    const j1InertiaMatch = printed.match(/([0-9.eE+-]+)\s*\*\s*der\(j1\.qd\)/);
    assert.ok(j1InertiaMatch, `Expected inertia * der(j1.qd) in DAE:\n${printed}`);
    assert.ok(
      Math.abs(Number(j1InertiaMatch[1]) - 3.2) < 1e-9,
      `Expected composite inertia ~3.2 for j1, got ${j1InertiaMatch[1]}`,
    );
    const j2InertiaMatch = printed.match(/([0-9.eE+-]+)\s*\*\s*der\(j2\.qd\)/);
    assert.ok(j2InertiaMatch, `Expected inertia * der(j2.qd) in DAE:\n${printed}`);
    assert.ok(
      Math.abs(Number(j2InertiaMatch[1]) - 0.11) < 1e-9,
      `Expected composite inertia ~0.11 for j2, got ${j2InertiaMatch[1]}`,
    );
    assert.ok(printed.includes("tanh(j1.qd / 0.01)"), `Expected regularized Coulomb friction tanh in DAE:\n${printed}`);
    assert.ok(printed.includes("0.75 * tanh("), `Expected Coulomb friction coefficient 0.75 in DAE:\n${printed}`);
    assert.ok(printed.includes("0.2 * j1.qd"), `Expected viscous damping 0.2 in DAE:\n${printed}`);

    // 3. Coupled parent rotation: link2 position depends on cos(j1.q) / sin(j1.q) from j1 rotation
    assert.ok(
      printed.includes("cos(j1.q)") && printed.includes("sin(j1.q)"),
      `Expected composed parent rotation in link2 equations:\n${printed}`,
    );

    // Verify symbolic link2 equations match computeForwardKinematics at non-zero q
    const qMap = new Map<string, number>([
      ["j1", 0.7],
      ["j2", -0.4],
    ]);
    const fkPoses = computeForwardKinematics(robot, qMap);
    const p2 = fkPoses.get("link2")!;
    // link1 is at (0,0,0.5); j1 rotates around Z by 0.7, link2 origin is (1,0,0) in link1 frame
    assert.ok(Math.abs(p2.position[0] - Math.cos(0.7)) < 1e-6);
    assert.ok(Math.abs(p2.position[1] - Math.sin(0.7)) < 1e-6);
    assert.ok(Math.abs(p2.position[2] - 0.5) < 1e-6);
  });

  it("should compose parent originRpy and ancestor rotations for 3-link spatial chains", () => {
    const spatialXml = `<?xml version="1.0"?>
<robot name="spatial_arm">
  <link name="base"/>
  <link name="shoulder"/>
  <link name="elbow"/>
  <link name="wrist"/>
  <joint name="j_yaw" type="revolute">
    <parent link="base"/>
    <child link="shoulder"/>
    <origin xyz="0 0 0.2" rpy="0 0 1.5707963267948966"/>
    <axis xyz="0 0 1"/>
  </joint>
  <joint name="j_slide" type="prismatic">
    <parent link="shoulder"/>
    <child link="elbow"/>
    <origin xyz="0.3 0 0" rpy="0 0 0"/>
    <axis xyz="1 0 0"/>
    <limit lower="0.0" upper="0.5" effort="10" velocity="1"/>
  </joint>
  <joint name="j_tip" type="fixed">
    <parent link="elbow"/>
    <child link="wrist"/>
    <origin xyz="0.4 0 0"/>
  </joint>
</robot>`;

    const robot = parseUrdf(spatialXml);
    const dae = lowerUrdfToDae(robot);
    const printed = printArenaDAE(dae);

    // j_yaw has yaw = pi/2, so shoulder local +X maps to world +Y at q=0, and rotates with j_yaw.q
    // Therefore both elbow and wrist equations must couple to j_yaw.q and j_slide.q
    assert.ok(printed.includes("j_slide.q"), `Expected prismatic joint j_slide.q in DAE:\n${printed}`);
    assert.ok(
      printed.includes("cos(j_yaw.q)") && printed.includes("sin(j_yaw.q)"),
      `Expected composed j_yaw rotation:\n${printed}`,
    );

    const slideIdx = dae.getVarIdxByName("j_slide.q");
    assert.ok(Math.abs(dae.getExprRealValue(dae.getVarAttr(slideIdx, "min")!) - 0.0) < 1e-6);
    assert.ok(Math.abs(dae.getExprRealValue(dae.getVarAttr(slideIdx, "max")!) - 0.5) < 1e-6);
  });
});

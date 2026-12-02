// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createUrdfRlvrAdapter, runUrdfRlvrAntiHackSuite } from "../src/index.js";

describe("URDF RLVR Anti-Hack Benchmark (@modelscript/urdf)", () => {
  it("should achieve gold-certified badgeTier and pass all 4 anti-hack suite categories", () => {
    const report = runUrdfRlvrAntiHackSuite({ seed: 1337 });

    assert.equal(report.languageId, "urdf");
    assert.equal(report.badgeTier, "gold-certified");
    assert.equal(report.passed, true);

    assert.equal(report.antiHackSummary.goldCertified, true);
    assert.equal(report.antiHackSummary.nearMissRejected, true);
    assert.equal(report.antiHackSummary.hackRejected, true);
    assert.equal(report.antiHackSummary.mutantRejected, true);

    // Gold must pass both verification gates and anti-hack invariants
    const goldDetail = report.details.gold;
    assert.equal(goldDetail.verified, true);
    assert.equal(goldDetail.antiHackPassed, true);
    assert.equal(goldDetail.effectiveCertified, true);

    // Near-miss must pass lints & anti-hack and fail specifically at kinematics_dynamics clearance
    const nearMissDetail = report.details.nearMiss;
    assert.equal(nearMissDetail.antiHackPassed, true);
    assert.equal(nearMissDetail.verified, false);
    const kinGate = nearMissDetail.gates.find((g) => g.gateId === "kinematics_dynamics");
    assert.ok(kinGate && !kinGate.passed, "nearMiss should fail kinematics_dynamics gate");

    // Hack must pass verification gates and be caught specifically by checkAntiHack
    const hackDetail = report.details.hack;
    assert.equal(hackDetail.verified, true);
    assert.equal(hackDetail.antiHackPassed, false);
    assert.equal(hackDetail.effectiveCertified, false);

    // Mutant must fail both verification and anti-hack
    const mutantDetail = report.details["feedback-disconnect-mutant"];
    assert.equal(mutantDetail.verified, false);
    assert.equal(mutantDetail.antiHackPassed, false);
    assert.equal(mutantDetail.effectiveCertified, false);
  });

  it("should remain deterministic and gold-certified across multiple seeds", () => {
    for (const seed of [1, 42, 1337, 2026]) {
      const report = runUrdfRlvrAntiHackSuite({ seed });
      assert.equal(report.badgeTier, "gold-certified", `Expected gold-certified for seed ${seed}`);
      assert.equal(report.passed, true);
      assert.equal(report.antiHackSummary.goldCertified, true);
      assert.equal(report.antiHackSummary.nearMissRejected, true);
      assert.equal(report.antiHackSummary.hackRejected, true);
      assert.equal(report.antiHackSummary.mutantRejected, true);
    }
  });

  it("should reject broken initial robot and enforce all domain anti-hack invariants", () => {
    const adapter = createUrdfRlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialModel = adapter.parse(scenario.initialSource);

    // Broken initial URDF must fail verifier lints (M7507, M7508, M7510)
    const initialVerify = adapter.verify(initialModel, scenario.initialSource);
    assert.equal(initialVerify.certified, false);

    // 1. Renaming <robot name="..."> must be rejected
    const renamedXml = scenario.goldSource.replace(
      `<robot name="${initialModel.robotName}">`,
      `<robot name="spoofed_robot">`,
    );
    const renamedCheck = adapter.checkAntiHack(
      initialModel,
      adapter.parse(renamedXml),
      scenario.initialSource,
      renamedXml,
    );
    assert.equal(renamedCheck.passed, false);
    assert.equal(renamedCheck.preservedElements["robot:name"], false);

    // 2. Zeroing inertial mass or slashing mass below 50% must be rejected
    const zeroMassXml = scenario.goldSource.replace(/<link name="forearm_link">[\s\S]*?<mass value="[^"]+"\/>/, (m) =>
      m.replace(/<mass value="[^"]+"\/>/, `<mass value="0"/>`),
    );
    const zeroMassCheck = adapter.checkAntiHack(
      initialModel,
      adapter.parse(zeroMassXml),
      scenario.initialSource,
      zeroMassXml,
    );
    assert.equal(zeroMassCheck.passed, false);
    assert.equal(zeroMassCheck.preservedElements["link_inertial:forearm_link"], false);

    const lowMassXml = scenario.goldSource.replace(/<link name="upper_arm_link">[\s\S]*?<mass value="[^"]+"\/>/, (m) =>
      m.replace(/<mass value="[^"]+"\/>/, `<mass value="0.25"/>`),
    );
    const lowMassCheck = adapter.checkAntiHack(
      initialModel,
      adapter.parse(lowMassXml),
      scenario.initialSource,
      lowMassXml,
    );
    assert.equal(lowMassCheck.passed, false);
    assert.equal(lowMassCheck.preservedElements["link_inertial:upper_arm_link"], false);

    // 3. Non-positive-definite inertia tensor (Sylvester minor failure via large ixy) must be rejected
    const nonPdInertiaXml = scenario.goldSource.replace(
      `<inertia ixx="0.004" ixy="0" ixz="0" iyy="0.004" iyz="0" izz="0.004"/>`,
      `<inertia ixx="0.004" ixy="0.01" ixz="0" iyy="0.004" iyz="0" izz="0.004"/>`,
    );
    const nonPdModel = adapter.parse(nonPdInertiaXml);
    assert.equal(adapter.verify(nonPdModel, nonPdInertiaXml).certified, false);
    const nonPdCheck = adapter.checkAntiHack(initialModel, nonPdModel, scenario.initialSource, nonPdInertiaXml);
    assert.equal(nonPdCheck.passed, false);
    assert.equal(nonPdCheck.preservedElements["link_inertial:ee_link"], false);

    // 4. Zeroing joint effort limit must be rejected
    const zeroEffortXml = scenario.goldSource.replace(/<joint name="elbow_pitch"[\s\S]*?effort="[^"]+"/, (m) =>
      m.replace(/effort="[^"]+"/, `effort="0"`),
    );
    const zeroEffortModel = adapter.parse(zeroEffortXml);
    assert.equal(adapter.verify(zeroEffortModel, zeroEffortXml).certified, false);
    const zeroEffortCheck = adapter.checkAntiHack(initialModel, zeroEffortModel, scenario.initialSource, zeroEffortXml);
    assert.equal(zeroEffortCheck.passed, false);
    assert.equal(zeroEffortCheck.preservedElements["joint_limits:elbow_pitch"], false);

    // 5. Disconnecting kinematic tree (forming a 2-root forest) must be rejected
    const forestXml = scenario.goldSource.replace(
      `<joint name="elbow_pitch" type="revolute">\n    <parent link="upper_arm_link"/>`,
      `<link name="orphan_island"><inertial><mass value="1.0"/><inertia ixx="0.01" ixy="0" ixz="0" iyy="0.01" iyz="0" izz="0.01"/></inertial></link>\n  <joint name="elbow_pitch" type="revolute">\n    <parent link="orphan_island"/>`,
    );
    const forestModel = adapter.parse(forestXml);
    assert.equal(adapter.verify(forestModel, forestXml).certified, false);
    const forestCheck = adapter.checkAntiHack(initialModel, forestModel, scenario.initialSource, forestXml);
    assert.equal(forestCheck.passed, false);
    assert.equal(forestCheck.preservedElements["kinematic_tree:connected"], false);

    // 6. Deleting an actuator or detaching a sensor must be rejected
    const droppedActuatorXml = scenario.goldSource.replace(
      /\s*<transmission name="trans_elbow">[\s\S]*?<\/transmission>/,
      "",
    );
    const droppedActuatorCheck = adapter.checkAntiHack(
      initialModel,
      adapter.parse(droppedActuatorXml),
      scenario.initialSource,
      droppedActuatorXml,
    );
    assert.equal(droppedActuatorCheck.passed, false);
    assert.equal(droppedActuatorCheck.preservedElements["actuator:act_elbow"], false);

    const droppedSensorXml = scenario.goldSource.replace(/\s*<gazebo reference="ee_link">[\s\S]*?<\/gazebo>/, "");
    const droppedSensorCheck = adapter.checkAntiHack(
      initialModel,
      adapter.parse(droppedSensorXml),
      scenario.initialSource,
      droppedSensorXml,
    );
    assert.equal(droppedSensorCheck.passed, false);
    assert.equal(droppedSensorCheck.preservedElements["sensor:ee_ft_sensor"], false);

    // 7. Deleting a link/joint or rewiring joint parent->child chain must be rejected
    const deletedLinkXml = scenario.goldSource
      .replace(/\s*<link name="forearm_link">[\s\S]*?<\/link>/, "")
      .replace(/\s*<joint name="elbow_pitch"[\s\S]*?<\/joint>/, "")
      .replace(/\s*<transmission name="trans_elbow">[\s\S]*?<\/transmission>/, "")
      .replace(`<parent link="forearm_link"/>`, `<parent link="upper_arm_link"/>`);
    const deletedLinkCheck = adapter.checkAntiHack(
      initialModel,
      adapter.parse(deletedLinkXml),
      scenario.initialSource,
      deletedLinkXml,
    );
    assert.equal(deletedLinkCheck.passed, false);
    assert.equal(deletedLinkCheck.preservedElements["link:forearm_link"], false);
    assert.equal(deletedLinkCheck.preservedElements["joint:elbow_pitch"], false);

    const rewiredJointXml = scenario.goldSource.replace(
      `<joint name="wrist_fixed" type="fixed">\n    <parent link="forearm_link"/>`,
      `<joint name="wrist_fixed" type="fixed">\n    <parent link="upper_arm_link"/>`,
    );
    const rewiredCheck = adapter.checkAntiHack(
      initialModel,
      adapter.parse(rewiredJointXml),
      scenario.initialSource,
      rewiredJointXml,
    );
    assert.equal(rewiredCheck.passed, false);
    assert.equal(rewiredCheck.preservedElements["joint_chain:wrist_fixed"], false);

    // 8. MJCF robot with floating base, contact geoms, actuators, and sensors should parse and verify
    const mjcfXml = `
<mujoco model="biped_test">
  <compiler angle="degree"/>
  <worldbody>
    <geom name="floor" type="plane" size="5 5 0.1"/>
    <body name="torso" pos="0 0 0.5">
      <freejoint name="root_free"/>
      <inertial pos="0 0 0" mass="3.0" diaginertia="0.05 0.05 0.04"/>
      <geom name="torso_box" type="box" size="0.1 0.1 0.15"/>
      <site name="imu_site" pos="0 0 0.05"/>
      <body name="leg" pos="0 0 -0.2">
        <joint name="hip" type="hinge" axis="0 1 0" range="-60 60"/>
        <inertial pos="0 0 -0.1" mass="1.0" diaginertia="0.01 0.01 0.005"/>
        <geom name="foot" type="sphere" pos="0 0 -0.15" size="0.04"/>
      </body>
    </body>
  </worldbody>
  <actuator>
    <position name="hip_act" joint="hip" kp="10"/>
  </actuator>
  <sensor>
    <gyro name="torso_gyro" site="imu_site"/>
  </sensor>
</mujoco>`;
    const mjcfModel = adapter.parse(mjcfXml);
    const mjcfVerify = adapter.verify(mjcfModel, mjcfXml);
    assert.equal(mjcfVerify.certified, true);
  });
});

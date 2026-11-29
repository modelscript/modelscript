// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateXacroExpr, expandXacro, parseUrdf } from "../src/parser/index.js";

const TWO_LINK_ROBOT = `<?xml version="1.0"?>
<robot name="planar_2r">
  <link name="base_link">
    <inertial>
      <mass value="5.0"/>
      <origin xyz="0 0 0.1" rpy="0 0 0"/>
      <inertia ixx="0.05" ixy="0" ixz="0" iyy="0.05" iyz="0" izz="0.08"/>
    </inertial>
    <visual>
      <geometry>
        <cylinder length="0.2" radius="0.1"/>
      </geometry>
    </visual>
  </link>

  <link name="link_1">
    <inertial>
      <mass value="2.5"/>
      <origin xyz="0.25 0 0" rpy="0 0 0"/>
      <inertia ixx="0.01" ixy="0" ixz="0" iyy="0.05" iyz="0" izz="0.05"/>
    </inertial>
    <visual>
      <geometry>
        <box size="0.5 0.08 0.08"/>
      </geometry>
    </visual>
  </link>

  <link name="link_2">
    <inertial>
      <mass value="1.5"/>
      <origin xyz="0.2 0 0" rpy="0 0 0"/>
      <inertia ixx="0.005" ixy="0" ixz="0" iyy="0.03" iyz="0" izz="0.03"/>
    </inertial>
  </link>

  <joint name="joint_1" type="revolute">
    <parent link="base_link"/>
    <child link="link_1"/>
    <origin xyz="0 0 0.2" rpy="0 0 0"/>
    <axis xyz="0 0 1"/>
    <limit lower="-3.14159" upper="3.14159" effort="50.0" velocity="2.0"/>
    <dynamics damping="0.1" friction="0.05"/>
  </joint>

  <joint name="joint_2" type="revolute">
    <parent link="link_1"/>
    <child link="link_2"/>
    <origin xyz="0.5 0 0" rpy="0 0 0"/>
    <axis xyz="0 0 1"/>
    <limit lower="-2.5" upper="2.5" effort="30.0" velocity="3.0"/>
    <dynamics damping="0.05" friction="0.02"/>
  </joint>
</robot>
`;

describe("URDF Parser (@modelscript/urdf)", () => {
  it("should parse robot name, links, and joints correctly", () => {
    const robot = parseUrdf(TWO_LINK_ROBOT);
    assert.equal(robot.name, "planar_2r");
    assert.equal(robot.links.size, 3);
    assert.equal(robot.joints.size, 2);

    const base = robot.links.get("base_link");
    assert.ok(base);
    assert.equal(base.inertial?.mass, 5.0);
    assert.equal(base.visuals.length, 1);
    assert.equal(base.visuals[0]?.geometry.type, "cylinder");

    const j1 = robot.joints.get("joint_1");
    assert.ok(j1);
    assert.equal(j1.type, "revolute");
    assert.equal(j1.parentLink, "base_link");
    assert.equal(j1.childLink, "link_1");
    assert.equal(j1.axis.z, 1);
    assert.equal(j1.limits?.effort, 50.0);
    assert.equal(j1.dynamics?.damping, 0.1);
  });

  it("should expand Xacro properties and macros", () => {
    const XACRO_ROBOT = `<?xml version="1.0"?>
<robot xmlns:xacro="http://www.ros.org/wiki/xacro" name="xacro_bot">
  <xacro:property name="arm_mass" value="4.2"/>
  <link name="base_link">
    <inertial>
      <mass value="\${arm_mass}"/>
      <inertia ixx="0.1" ixy="0" ixz="0" iyy="0.1" iyz="0" izz="0.1"/>
    </inertial>
  </link>
</robot>`;
    const robot = parseUrdf(XACRO_ROBOT);
    assert.equal(robot.name, "xacro_bot");
    const base = robot.links.get("base_link");
    assert.ok(base);
    assert.equal(base.inertial?.mass, 4.2);
  });

  it("should evaluate trig and math functions inside Xacro ${...} expressions", () => {
    const props = new Map<string, number | string>([
      ["deg", 90],
      ["x", 3],
      ["y", 4],
    ]);

    assert.ok(Math.abs(evaluateXacroExpr("sin(pi / 2)", props) - 1) < 1e-9);
    assert.ok(Math.abs(evaluateXacroExpr("cos(0)", props) - 1) < 1e-9);
    assert.ok(Math.abs(evaluateXacroExpr("tan(pi / 4)", props) - 1) < 1e-9);
    assert.ok(Math.abs(evaluateXacroExpr("asin(1) - pi / 2", props)) < 1e-9);
    assert.ok(Math.abs(evaluateXacroExpr("acos(0) - pi / 2", props)) < 1e-9);
    assert.ok(Math.abs(evaluateXacroExpr("atan(1) - pi / 4", props)) < 1e-9);
    assert.ok(Math.abs(evaluateXacroExpr("atan2(1, 0) - pi / 2", props)) < 1e-9);
    assert.ok(Math.abs(evaluateXacroExpr("sqrt(x * x + y * y) - 5", props)) < 1e-9);
    assert.equal(evaluateXacroExpr("abs(-7.5)", props), 7.5);
    assert.equal(evaluateXacroExpr("pow(2, 5)", props), 32);
    assert.ok(Math.abs(evaluateXacroExpr("radians(deg) - pi / 2", props)) < 1e-9);
    assert.ok(Math.abs(evaluateXacroExpr("degrees(pi) - 180", props)) < 1e-9);
    assert.equal(evaluateXacroExpr("min(10, x, y, 2)", props), 2);
    assert.equal(evaluateXacroExpr("max(1, x, y, 2)", props), 4);

    // End-to-end inside URDF
    const mathXacro = `<?xml version="1.0"?>
<robot xmlns:xacro="http://www.ros.org/wiki/xacro" name="trig_bot">
  <xacro:property name="angle_deg" value="90"/>
  <xacro:property name="r" value="2.0"/>
  <link name="base_link">
    <inertial>
      <mass value="\${sqrt(pow(3, 2) + pow(4, 2))}"/>
      <origin xyz="\${r * cos(radians(angle_deg))} \${r * sin(radians(angle_deg))} \${min(1.5, max(0.5, abs(-0.75)))}" rpy="0 0 \${atan2(1, 1)}"/>
      <inertia ixx="0.1" iyy="0.1" izz="0.1"/>
    </inertial>
  </link>
</robot>`;
    const robot = parseUrdf(mathXacro);
    const base = robot.links.get("base_link")!;
    assert.ok(Math.abs((base.inertial?.mass ?? 0) - 5.0) < 1e-9);
    assert.ok(Math.abs(base.inertial?.origin?.xyz.x ?? 1) < 1e-9);
    assert.ok(Math.abs((base.inertial?.origin?.xyz.y ?? 0) - 2.0) < 1e-9);
    assert.ok(Math.abs((base.inertial?.origin?.xyz.z ?? 0) - 0.75) < 1e-9);
    assert.ok(Math.abs((base.inertial?.origin?.rpy.z ?? 0) - Math.PI / 4) < 1e-9);
  });

  it("should support <xacro:arg>, $(arg name), <xacro:if>, and <xacro:unless>", () => {
    const condXacro = `<?xml version="1.0"?>
<robot xmlns:xacro="http://www.ros.org/wiki/xacro" name="$(arg robot_name)">
  <xacro:arg name="robot_name" default="default_bot"/>
  <xacro:arg name="use_gripper" default="true"/>
  <xacro:arg name="mass_scale" default="2.0"/>

  <link name="base_link">
    <inertial>
      <mass value="\${$(arg mass_scale) * 3.0}"/>
      <inertia ixx="0.1" iyy="0.1" izz="0.1"/>
    </inertial>
  </link>

  <xacro:if value="$(arg use_gripper)">
    <link name="gripper_link">
      <inertial><mass value="0.5"/><inertia ixx="0.01" iyy="0.01" izz="0.01"/></inertial>
    </link>
    <joint name="gripper_mount" type="fixed">
      <parent link="base_link"/>
      <child link="gripper_link"/>
    </joint>
  </xacro:if>

  <xacro:unless value="$(arg use_gripper)">
    <link name="dummy_tip">
      <inertial><mass value="0.1"/><inertia ixx="0.01" iyy="0.01" izz="0.01"/></inertial>
    </link>
  </xacro:unless>
</robot>`;

    // With defaults: use_gripper=true -> gripper_link present, dummy_tip absent
    const defaultRobot = parseUrdf(condXacro);
    assert.equal(defaultRobot.name, "default_bot");
    assert.equal(defaultRobot.links.get("base_link")?.inertial?.mass, 6.0);
    assert.ok(defaultRobot.links.has("gripper_link"));
    assert.ok(!defaultRobot.links.has("dummy_tip"));

    // With caller overrides: use_gripper=false -> dummy_tip present, gripper_link absent
    const customXml = expandXacro(condXacro, {
      args: { robot_name: "custom_bot", use_gripper: "false", mass_scale: 4 },
    });
    const customRobot = parseUrdf(customXml);
    assert.equal(customRobot.name, "custom_bot");
    assert.equal(customRobot.links.get("base_link")?.inertial?.mass, 12.0);
    assert.ok(!customRobot.links.has("gripper_link"));
    assert.ok(customRobot.links.has("dummy_tip"));
  });

  it("should expand <xacro:include filename='...'/> using resolveInclude callback", () => {
    const legMacroXml = `<?xml version="1.0"?>
<robot xmlns:xacro="http://www.ros.org/wiki/xacro" name="leg_defs">
  <xacro:property name="leg_mass" value="1.25"/>
  <xacro:macro name="make_leg" params="prefix parent_link">
    <link name="\${prefix}_leg">
      <inertial>
        <mass value="\${leg_mass}"/>
        <inertia ixx="0.02" iyy="0.02" izz="0.02"/>
      </inertial>
    </link>
    <joint name="\${prefix}_hip" type="revolute">
      <parent link="\${parent_link}"/>
      <child link="\${prefix}_leg"/>
      <axis xyz="0 1 0"/>
      <limit lower="-1.5" upper="1.5" effort="40" velocity="5"/>
    </joint>
  </xacro:macro>
</robot>`;

    const mainXacro = `<?xml version="1.0"?>
<robot xmlns:xacro="http://www.ros.org/wiki/xacro" name="quadruped_inc">
  <xacro:include filename="leg_macro.xacro"/>
  <link name="trunk">
    <inertial><mass value="10.0"/><inertia ixx="0.2" iyy="0.2" izz="0.2"/></inertial>
  </link>
  <xacro:make_leg prefix="fl" parent_link="trunk"/>
  <xacro:make_leg prefix="fr" parent_link="trunk"/>
</robot>`;

    const expanded = expandXacro(mainXacro, {
      resolveInclude: (filename) => (filename === "leg_macro.xacro" ? legMacroXml : undefined),
    });
    const robot = parseUrdf(expanded);
    assert.equal(robot.name, "quadruped_inc");
    assert.equal(robot.links.size, 3);
    assert.ok(robot.links.has("fl_leg"));
    assert.ok(robot.links.has("fr_leg"));
    assert.equal(robot.links.get("fl_leg")?.inertial?.mass, 1.25);
    assert.equal(robot.joints.size, 2);
    assert.equal(robot.joints.get("fl_hip")?.parentLink, "trunk");
    assert.equal(robot.joints.get("fr_hip")?.childLink, "fr_leg");
  });
});

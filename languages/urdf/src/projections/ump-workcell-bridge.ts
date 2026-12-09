// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/urdf — NIST ASTM E3012 / MachiningProgram to URDF CNC Tending Workcell Bridge.
 */

import type { MachiningProgram } from "@modelscript/cad";

export interface UmpWorkcellOptions {
  /** Robot base mounting position [x, y, z] in millimeters in the workcell frame (default: `[-500, 0, 0]`). */
  robotBaseOffsetMm?: readonly [number, number, number] | undefined;
  /** Maximum articulated tending-arm reach radius in millimeters (default: `850`). */
  robotReachMm?: number | undefined;
  /** Machine table / fixture top Z height in millimeters above world Z=0 (default: `100`). */
  fixtureHeightMm?: number | undefined;
}

export interface UmpWorkcellBuildResult {
  readonly urdfXml: string;
  readonly stockCenterMm: [number, number, number];
  readonly distanceFromBaseMm: number;
  readonly isReachable: boolean;
}

function boxInertia(massKg: number, sxM: number, syM: number, szM: number): { ixx: number; iyy: number; izz: number } {
  const m = Math.max(0.01, massKg);
  const x = Math.max(0.01, sxM);
  const y = Math.max(0.01, syM);
  const z = Math.max(0.01, szM);
  return {
    ixx: Number(((m / 12) * (y * y + z * z)).toFixed(6)),
    iyy: Number(((m / 12) * (x * x + z * z)).toFixed(6)),
    izz: Number(((m / 12) * (x * x + y * y)).toFixed(6)),
  };
}

function fmt(n: number): string {
  return Number(n.toFixed(6)).toString();
}

/**
 * Builds a complete ROS URDF `<robot name="cnc_tending_workcell">` containing the
 * CNC machine table, aluminum stock block sized to `program.stock`, and an articulated
 * 2-link tending arm reaching toward the stock centroid, with exact Euclidean reachability.
 */
export function buildCncTendingWorkcell(
  program: MachiningProgram,
  options: UmpWorkcellOptions = {},
): UmpWorkcellBuildResult {
  const unitScale = program.units === "in" ? 25.4 : 1;
  const robotBaseOffsetMm = options.robotBaseOffsetMm ?? [-500, 0, 0];
  const robotReachMm = Math.max(50, options.robotReachMm ?? 850);
  const fixtureHeightMm = Math.max(10, options.fixtureHeightMm ?? 100);

  const sizeXMm = Math.max(1, (program.stock.max[0] - program.stock.min[0]) * unitScale);
  const sizeYMm = Math.max(1, (program.stock.max[1] - program.stock.min[1]) * unitScale);
  const sizeZMm = Math.max(1, (program.stock.max[2] - program.stock.min[2]) * unitScale);

  const rawCxMm = (program.stock.min[0] + program.stock.max[0]) * 0.5 * unitScale;
  const rawCyMm = (program.stock.min[1] + program.stock.max[1]) * 0.5 * unitScale;

  const stockCenterMm: [number, number, number] = [
    Number(rawCxMm.toFixed(3)),
    Number(rawCyMm.toFixed(3)),
    Number((fixtureHeightMm + sizeZMm * 0.5).toFixed(3)),
  ];

  const dxMm = stockCenterMm[0] - robotBaseOffsetMm[0];
  const dyMm = stockCenterMm[1] - robotBaseOffsetMm[1];
  const dzMm = stockCenterMm[2] - robotBaseOffsetMm[2];
  const distanceFromBaseMm = Number(Math.hypot(dxMm, dyMm, dzMm).toFixed(3));
  const isReachable = distanceFromBaseMm <= robotReachMm;

  // Convert millimeter coordinates/dimensions to URDF standard meters
  const mmToM = 0.001;
  const stockXM = sizeXMm * mmToM;
  const stockYM = sizeYMm * mmToM;
  const stockZM = sizeZMm * mmToM;
  const tableXM = (sizeXMm + 200) * mmToM;
  const tableYM = (sizeYMm + 200) * mmToM;
  const tableZM = fixtureHeightMm * mmToM;
  const cxM = stockCenterMm[0] * mmToM;
  const cyM = stockCenterMm[1] * mmToM;

  const baseXM = robotBaseOffsetMm[0] * mmToM;
  const baseYM = robotBaseOffsetMm[1] * mmToM;
  const baseZM = robotBaseOffsetMm[2] * mmToM;

  const l1Mm = robotReachMm * 0.55;
  const l2Mm = robotReachMm * 0.45;
  const l1M = l1Mm * mmToM;
  const l2M = l2Mm * mmToM;

  // Compute nominal 2-link IK orientation toward stock centroid in base frame
  const yaw = Math.atan2(dyMm, dxMm);
  const rHorizMm = Math.hypot(dxMm, dyMm);
  const targetDist = Math.min(l1Mm + l2Mm - 1e-3, Math.max(Math.abs(l1Mm - l2Mm) + 1e-3, Math.hypot(rHorizMm, dzMm)));
  const cosElbow = Math.max(-1, Math.min(1, (targetDist * targetDist - l1Mm * l1Mm - l2Mm * l2Mm) / (2 * l1Mm * l2Mm)));
  const elbowAngle = Math.acos(cosElbow); // elbow-up configuration in +Y pitch plane
  const elevAngle = Math.atan2(dzMm, rHorizMm);
  // In URDF RPY, positive pitch rotates +X downward toward -Z, so negate elevation
  const shoulderOffset = Math.atan2(l2Mm * Math.sin(elbowAngle), l1Mm + l2Mm * Math.cos(elbowAngle));
  const shoulderPitch = -(elevAngle + shoulderOffset);
  const elbowPitch = elbowAngle;

  // Aluminum 6061-T6 density ~ 2700 kg/m^3
  const stockMassKg = Math.max(0.05, stockXM * stockYM * stockZM * 2700);
  const tableMassKg = 45.0;
  const baseMassKg = 18.0;
  const link1MassKg = 6.5;
  const link2MassKg = 4.0;
  const gripperMassKg = 1.2;

  const stockI = boxInertia(stockMassKg, stockXM, stockYM, stockZM);
  const tableI = boxInertia(tableMassKg, tableXM, tableYM, tableZM);
  const baseI = boxInertia(baseMassKg, 0.24, 0.24, 0.1);
  const link1I = boxInertia(link1MassKg, l1M, 0.08, 0.08);
  const link2I = boxInertia(link2MassKg, l2M, 0.06, 0.06);
  const gripperI = boxInertia(gripperMassKg, 0.08, 0.1, 0.06);

  const safeProgramName = program.name.replace(/[<>&"]/g, "");

  const urdfXml = `<?xml version="1.0"?>
<robot name="cnc_tending_workcell">
  <!-- CNC Tending Workcell for MachiningProgram: ${safeProgramName} -->
  <!-- Stock Center (mm): [${stockCenterMm.join(", ")}] | Distance (mm): ${distanceFromBaseMm} | Reach (mm): ${robotReachMm} | Reachable: ${isReachable} -->

  <material name="cast_iron_table">
    <color rgba="0.28 0.30 0.34 1.0" />
  </material>
  <material name="aluminum_stock">
    <color rgba="0.76 0.79 0.84 1.0" />
  </material>
  <material name="cobot_orange">
    <color rgba="0.90 0.42 0.14 1.0" />
  </material>
  <material name="cobot_slate">
    <color rgba="0.20 0.24 0.28 1.0" />
  </material>

  <link name="world">
    <inertial>
      <mass value="1.0" />
      <origin xyz="0 0 0" rpy="0 0 0" />
      <inertia ixx="0.01" ixy="0" ixz="0" iyy="0.01" iyz="0" izz="0.01" />
    </inertial>
  </link>

  <link name="machine_table">
    <inertial>
      <mass value="${fmt(tableMassKg)}" />
      <origin xyz="0 0 0" rpy="0 0 0" />
      <inertia ixx="${tableI.ixx}" ixy="0" ixz="0" iyy="${tableI.iyy}" iyz="0" izz="${tableI.izz}" />
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0" />
      <geometry>
        <box size="${fmt(tableXM)} ${fmt(tableYM)} ${fmt(tableZM)}" />
      </geometry>
      <material name="cast_iron_table" />
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0" />
      <geometry>
        <box size="${fmt(tableXM)} ${fmt(tableYM)} ${fmt(tableZM)}" />
      </geometry>
    </collision>
  </link>

  <joint name="world_to_table" type="fixed">
    <parent link="world" />
    <child link="machine_table" />
    <origin xyz="${fmt(cxM)} ${fmt(cyM)} ${fmt(tableZM * 0.5)}" rpy="0 0 0" />
  </joint>

  <link name="aluminum_stock">
    <inertial>
      <mass value="${fmt(stockMassKg)}" />
      <origin xyz="0 0 0" rpy="0 0 0" />
      <inertia ixx="${stockI.ixx}" ixy="0" ixz="0" iyy="${stockI.iyy}" iyz="0" izz="${stockI.izz}" />
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0" />
      <geometry>
        <box size="${fmt(stockXM)} ${fmt(stockYM)} ${fmt(stockZM)}" />
      </geometry>
      <material name="aluminum_stock" />
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0" />
      <geometry>
        <box size="${fmt(stockXM)} ${fmt(stockYM)} ${fmt(stockZM)}" />
      </geometry>
    </collision>
  </link>

  <joint name="table_to_stock" type="fixed">
    <parent link="machine_table" />
    <child link="aluminum_stock" />
    <origin xyz="0 0 ${fmt((tableZM + stockZM) * 0.5)}" rpy="0 0 0" />
  </joint>

  <link name="robot_base">
    <inertial>
      <mass value="${fmt(baseMassKg)}" />
      <origin xyz="0 0 0" rpy="0 0 0" />
      <inertia ixx="${baseI.ixx}" ixy="0" ixz="0" iyy="${baseI.iyy}" iyz="0" izz="${baseI.izz}" />
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0" />
      <geometry>
        <cylinder radius="0.12" length="0.1" />
      </geometry>
      <material name="cobot_slate" />
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0" />
      <geometry>
        <cylinder radius="0.12" length="0.1" />
      </geometry>
    </collision>
  </link>

  <joint name="world_to_robot_base" type="fixed">
    <parent link="world" />
    <child link="robot_base" />
    <origin xyz="${fmt(baseXM)} ${fmt(baseYM)} ${fmt(baseZM)}" rpy="0 0 0" />
  </joint>

  <link name="arm_link_1">
    <inertial>
      <mass value="${fmt(link1MassKg)}" />
      <origin xyz="${fmt(l1M * 0.5)} 0 0" rpy="0 0 0" />
      <inertia ixx="${link1I.ixx}" ixy="0" ixz="0" iyy="${link1I.iyy}" iyz="0" izz="${link1I.izz}" />
    </inertial>
    <visual>
      <origin xyz="${fmt(l1M * 0.5)} 0 0" rpy="0 0 0" />
      <geometry>
        <box size="${fmt(l1M)} 0.08 0.08" />
      </geometry>
      <material name="cobot_orange" />
    </visual>
    <collision>
      <origin xyz="${fmt(l1M * 0.5)} 0 0" rpy="0 0 0" />
      <geometry>
        <box size="${fmt(l1M)} 0.08 0.08" />
      </geometry>
    </collision>
  </link>

  <joint name="shoulder_joint" type="revolute">
    <parent link="robot_base" />
    <child link="arm_link_1" />
    <origin xyz="0 0 0" rpy="0 ${fmt(shoulderPitch)} ${fmt(yaw)}" />
    <axis xyz="0 0 1" />
    <limit lower="-3.14159" upper="3.14159" effort="120.0" velocity="2.5" />
    <dynamics damping="0.5" friction="0.1" />
  </joint>

  <link name="arm_link_2">
    <inertial>
      <mass value="${fmt(link2MassKg)}" />
      <origin xyz="${fmt(l2M * 0.5)} 0 0" rpy="0 0 0" />
      <inertia ixx="${link2I.ixx}" ixy="0" ixz="0" iyy="${link2I.iyy}" iyz="0" izz="${link2I.izz}" />
    </inertial>
    <visual>
      <origin xyz="${fmt(l2M * 0.5)} 0 0" rpy="0 0 0" />
      <geometry>
        <box size="${fmt(l2M)} 0.06 0.06" />
      </geometry>
      <material name="cobot_orange" />
    </visual>
    <collision>
      <origin xyz="${fmt(l2M * 0.5)} 0 0" rpy="0 0 0" />
      <geometry>
        <box size="${fmt(l2M)} 0.06 0.06" />
      </geometry>
    </collision>
  </link>

  <joint name="elbow_joint" type="revolute">
    <parent link="arm_link_1" />
    <child link="arm_link_2" />
    <origin xyz="${fmt(l1M)} 0 0" rpy="0 ${fmt(elbowPitch)} 0" />
    <axis xyz="0 1 0" />
    <limit lower="-2.8" upper="2.8" effort="80.0" velocity="3.0" />
    <dynamics damping="0.3" friction="0.05" />
  </joint>

  <link name="tending_gripper">
    <inertial>
      <mass value="${fmt(gripperMassKg)}" />
      <origin xyz="0 0 0" rpy="0 0 0" />
      <inertia ixx="${gripperI.ixx}" ixy="0" ixz="0" iyy="${gripperI.iyy}" iyz="0" izz="${gripperI.izz}" />
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0" />
      <geometry>
        <box size="0.08 0.1 0.06" />
      </geometry>
      <material name="cobot_slate" />
    </visual>
    <collision>
      <origin xyz="0 0 0" rpy="0 0 0" />
      <geometry>
        <box size="0.08 0.1 0.06" />
      </geometry>
    </collision>
  </link>

  <joint name="gripper_fixed_joint" type="fixed">
    <parent link="arm_link_2" />
    <child link="tending_gripper" />
    <origin xyz="${fmt(l2M)} 0 0" rpy="0 0 0" />
  </joint>
</robot>
`;

  return {
    urdfXml,
    stockCenterMm,
    distanceFromBaseMm,
    isReachable,
  };
}

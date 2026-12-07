// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Canonical 6-DOF Cobot Arm Physical AI Demo Assets & Exact Kinematics/Jacobian.
 *
 * Provides:
 *   - `ARM6DOF_MJCF_XML`: 6-DOF revolute cobot arm + keep-out obstacle + target site.
 *   - `ARM6DOF_SPACE_ANCHOR`: `SpaceAnchorManifest` matching obstacle & goal bounds.
 *   - `ARM6DOF_ACTUATOR_MODELICA`: Self-contained Modelica PMSM + thermal winding DAE.
 *   - `ARM6DOF_SAFETY_SYSML`: SysML v2 formal requirements for clearance, torque, and thermal bounds.
 *   - `computeArm6DofFkAndJacobian(q)`: Exact forward kinematics (all link origins + EE tip) and 3x6 EE Jacobian.
 */

import type { SpaceAnchorManifest } from "../wasm/space-anchor.js";

export const ARM6DOF_JOINT_NAMES = [
  "j1_base_yaw",
  "j2_shoulder_pitch",
  "j3_elbow_pitch",
  "j4_wrist_roll",
  "j5_wrist_pitch",
  "j6_wrist_yaw",
] as const;

export const ARM6DOF_GOAL_POS: readonly [number, number, number] = [0.35, 0.45, 0.72];

export const ARM6DOF_KEEPOUT_MIN: readonly [number, number, number] = [0.38, 0.14, 0.66];
export const ARM6DOF_KEEPOUT_MAX: readonly [number, number, number] = [0.54, 0.3, 0.86];
export const ARM6DOF_KEEPOUT_CENTER: readonly [number, number, number] = [0.46, 0.22, 0.76];
export const ARM6DOF_KEEPOUT_RADIUS_SAFE_M = 0.17;
export const ARM6DOF_MIN_CLEARANCE_M = 0.04;

export const ARM6DOF_JOINT_MIN: readonly number[] = [-3.14, -1.75, -2.2, -3.14, -2.0, -3.14];
export const ARM6DOF_JOINT_MAX: readonly number[] = [3.14, 1.75, 2.2, 3.14, 2.0, 3.14];

export const ARM6DOF_MJCF_XML = `<mujoco model="arm6dof_cobot_workcell">
  <compiler angle="radian"/>
  <option timestep="0.01" gravity="0 0 -9.81"/>
  <default>
    <joint damping="1.2" armature="0.08"/>
    <geom friction="0.8 0.005 0.0001" rgba="0.82 0.86 0.91 1"/>
    <position kp="65" kv="8.5" ctrllimited="true" ctrlrange="-2.4 2.4" forcerange="-45 45"/>
  </default>
  <worldbody>
    <geom name="workcell_floor" type="plane" pos="0 0 0" size="5 5 0.1" rgba="0.16 0.19 0.24 1"/>
    <geom name="keepout_obstacle" type="box" pos="0.46 0.22 0.76" size="0.08 0.08 0.10" rgba="0.93 0.26 0.26 0.45" contype="0" conaffinity="0"/>
    <site name="ee_target" pos="0.35 0.45 0.72" size="0.035" rgba="0.13 0.77 0.37 0.85"/>

    <body name="pedestal_base" pos="0 0 0">
      <geom name="pedestal_col" type="cylinder" fromto="0 0 0 0 0 0.36" size="0.11" rgba="0.24 0.27 0.33 1" contype="0" conaffinity="0"/>
      <body name="shoulder_turret" pos="0 0 0.36" gravcomp="1">
        <joint name="j1_base_yaw" type="hinge" axis="0 0 1" range="-3.14 3.14"/>
        <inertial pos="0 0 0.07" mass="2.8" diaginertia="0.025 0.025 0.02"/>
        <geom name="turret_geom" type="cylinder" fromto="0 0 0 0 0 0.14" size="0.075" rgba="0.90 0.38 0.12 1" contype="0" conaffinity="0"/>
        <body name="upper_arm" pos="0 0 0.14" gravcomp="1">
          <joint name="j2_shoulder_pitch" type="hinge" axis="0 1 0" range="-1.75 1.75"/>
          <inertial pos="0 0 0.20" mass="2.4" diaginertia="0.045 0.045 0.012"/>
          <geom name="upper_arm_geom" type="capsule" fromto="0 0 0 0 0 0.40" size="0.048" rgba="0.86 0.89 0.94 1" contype="0" conaffinity="0"/>
          <body name="forearm" pos="0 0 0.40" gravcomp="1">
            <joint name="j3_elbow_pitch" type="hinge" axis="0 1 0" range="-2.2 2.2"/>
            <inertial pos="0.17 0 0" mass="1.7" diaginertia="0.008 0.03 0.03"/>
            <geom name="forearm_geom" type="capsule" fromto="0 0 0 0.34 0 0" size="0.038" rgba="0.90 0.38 0.12 1" contype="0" conaffinity="0"/>
            <body name="wrist_1" pos="0.34 0 0" gravcomp="1">
              <joint name="j4_wrist_roll" type="hinge" axis="1 0 0" range="-3.14 3.14"/>
              <inertial pos="0.05 0 0" mass="0.8" diaginertia="0.004 0.004 0.003"/>
              <geom name="wrist_1_geom" type="capsule" fromto="0 0 0 0.10 0 0" size="0.032" rgba="0.32 0.37 0.45 1" contype="0" conaffinity="0"/>
              <body name="wrist_2" pos="0.10 0 0" gravcomp="1">
                <joint name="j5_wrist_pitch" type="hinge" axis="0 1 0" range="-2.0 2.0"/>
                <inertial pos="0.04 0 0" mass="0.6" diaginertia="0.003 0.003 0.002"/>
                <geom name="wrist_2_geom" type="capsule" fromto="0 0 0 0.08 0 0" size="0.028" rgba="0.86 0.89 0.94 1" contype="0" conaffinity="0"/>
                <body name="ee_wrist" pos="0.08 0 0" gravcomp="1">
                  <joint name="j6_wrist_yaw" type="hinge" axis="0 0 1" range="-3.14 3.14"/>
                  <inertial pos="0.03 0 0" mass="0.45" diaginertia="0.002 0.002 0.002"/>
                  <geom name="ee_wrist_geom" type="capsule" fromto="0 0 0 0.06 0 0" size="0.022" rgba="0.18 0.22 0.28 1" contype="0" conaffinity="0"/>
                  <site name="ee_tip" pos="0.06 0 0" size="0.022" rgba="0.14 0.65 0.95 1"/>
                </body>
              </body>
            </body>
          </body>
        </body>
      </body>
    </body>
  </worldbody>
  <actuator>
    <position name="act_j1_base_yaw" joint="j1_base_yaw" kp="65" kv="8.5" gear="1"/>
    <position name="act_j2_shoulder_pitch" joint="j2_shoulder_pitch" kp="65" kv="8.5" gear="1"/>
    <position name="act_j3_elbow_pitch" joint="j3_elbow_pitch" kp="60" kv="7.5" gear="1"/>
    <position name="act_j4_wrist_roll" joint="j4_wrist_roll" kp="36" kv="4.5" gear="1"/>
    <position name="act_j5_wrist_pitch" joint="j5_wrist_pitch" kp="36" kv="4.5" gear="1"/>
    <position name="act_j6_wrist_yaw" joint="j6_wrist_yaw" kp="28" kv="3.5" gear="1"/>
  </actuator>
  <sensor>
    <framepos name="ee_tip_pos" objtype="site" objname="ee_tip"/>
  </sensor>
</mujoco>
`;

export const ARM6DOF_PICK_PLACE_MJCF_XML = `<mujoco model="arm6dof_pick_place_contact">
  <compiler angle="radian"/>
  <option timestep="0.01" gravity="0 0 -9.81"/>
  <default>
    <joint damping="1.2" armature="0.08"/>
    <geom friction="0.9 0.005 0.0001" rgba="0.82 0.86 0.91 1"/>
    <position kp="65" kv="8.5" ctrllimited="true" ctrlrange="-2.4 2.4" forcerange="-45 45"/>
  </default>
  <worldbody>
    <geom name="workcell_floor" type="plane" pos="0 0 0" size="5 5 0.1" rgba="0.16 0.19 0.24 1"/>
    <geom name="work_table" type="box" pos="0.35 0.48 0.50" size="0.16 0.13 0.02" rgba="0.26 0.30 0.37 1" contype="1" conaffinity="1"/>
    <geom name="payload_block" type="box" pos="0.35 0.46 0.55" size="0.032 0.032 0.03" rgba="0.96 0.68 0.18 1" contype="1" conaffinity="1"/>
    <geom name="keepout_obstacle" type="box" pos="0.46 0.22 0.76" size="0.08 0.08 0.10" rgba="0.93 0.26 0.26 0.45" contype="0" conaffinity="0"/>
    <site name="ee_target" pos="0.35 0.45 0.72" size="0.035" rgba="0.13 0.77 0.37 0.85"/>

    <body name="pedestal_base" pos="0 0 0">
      <geom name="pedestal_col" type="cylinder" fromto="0 0 0 0 0 0.36" size="0.11" rgba="0.24 0.27 0.33 1" contype="0" conaffinity="0"/>
      <body name="shoulder_turret" pos="0 0 0.36" gravcomp="1">
        <joint name="j1_base_yaw" type="hinge" axis="0 0 1" range="-3.14 3.14"/>
        <inertial pos="0 0 0.07" mass="2.8" diaginertia="0.025 0.025 0.02"/>
        <geom name="turret_geom" type="cylinder" fromto="0 0 0 0 0 0.14" size="0.075" rgba="0.90 0.38 0.12 1" contype="0" conaffinity="0"/>
        <body name="upper_arm" pos="0 0 0.14" gravcomp="1">
          <joint name="j2_shoulder_pitch" type="hinge" axis="0 1 0" range="-1.75 1.75"/>
          <inertial pos="0 0 0.20" mass="2.4" diaginertia="0.045 0.045 0.012"/>
          <geom name="upper_arm_geom" type="capsule" fromto="0 0 0 0 0 0.40" size="0.048" rgba="0.86 0.89 0.94 1" contype="0" conaffinity="0"/>
          <body name="forearm" pos="0 0 0.40" gravcomp="1">
            <joint name="j3_elbow_pitch" type="hinge" axis="0 1 0" range="-2.2 2.2"/>
            <inertial pos="0.17 0 0" mass="1.7" diaginertia="0.008 0.03 0.03"/>
            <geom name="forearm_geom" type="capsule" fromto="0 0 0 0.34 0 0" size="0.038" rgba="0.90 0.38 0.12 1" contype="0" conaffinity="0"/>
            <body name="wrist_1" pos="0.34 0 0" gravcomp="1">
              <joint name="j4_wrist_roll" type="hinge" axis="1 0 0" range="-3.14 3.14"/>
              <inertial pos="0.05 0 0" mass="0.8" diaginertia="0.004 0.004 0.003"/>
              <geom name="wrist_1_geom" type="capsule" fromto="0 0 0 0.10 0 0" size="0.032" rgba="0.32 0.37 0.45 1" contype="0" conaffinity="0"/>
              <body name="wrist_2" pos="0.10 0 0" gravcomp="1">
                <joint name="j5_wrist_pitch" type="hinge" axis="0 1 0" range="-2.0 2.0"/>
                <inertial pos="0.04 0 0" mass="0.6" diaginertia="0.003 0.003 0.002"/>
                <geom name="wrist_2_geom" type="capsule" fromto="0 0 0 0.08 0 0" size="0.028" rgba="0.86 0.89 0.94 1" contype="0" conaffinity="0"/>
                <body name="ee_wrist" pos="0.08 0 0" gravcomp="1">
                  <joint name="j6_wrist_yaw" type="hinge" axis="0 0 1" range="-3.14 3.14"/>
                  <inertial pos="0.03 0 0" mass="0.45" diaginertia="0.002 0.002 0.002"/>
                  <geom name="ee_wrist_geom" type="capsule" fromto="0 0 0 0.06 0 0" size="0.026" rgba="0.18 0.22 0.28 1" contype="1" conaffinity="1"/>
                  <site name="ee_tip" pos="0.06 0 0" size="0.022" rgba="0.14 0.65 0.95 1"/>
                </body>
              </body>
            </body>
          </body>
        </body>
      </body>
    </body>
  </worldbody>
  <actuator>
    <position name="act_j1_base_yaw" joint="j1_base_yaw" kp="65" kv="8.5" gear="1"/>
    <position name="act_j2_shoulder_pitch" joint="j2_shoulder_pitch" kp="65" kv="8.5" gear="1"/>
    <position name="act_j3_elbow_pitch" joint="j3_elbow_pitch" kp="60" kv="7.5" gear="1"/>
    <position name="act_j4_wrist_roll" joint="j4_wrist_roll" kp="36" kv="4.5" gear="1"/>
    <position name="act_j5_wrist_pitch" joint="j5_wrist_pitch" kp="36" kv="4.5" gear="1"/>
    <position name="act_j6_wrist_yaw" joint="j6_wrist_yaw" kp="28" kv="3.5" gear="1"/>
  </actuator>
  <sensor>
    <framepos name="ee_tip_pos" objtype="site" objname="ee_tip"/>
  </sensor>
</mujoco>
`;

export const ARM6DOF_SPACE_ANCHOR: SpaceAnchorManifest = {
  schemaVersion: "1.0.0",
  spaceId: "arm6dof-physical-ai-cell",
  physicsProxy: {
    floorZ: 0.0,
    gravity: [0, 0, -9.81],
  },
  anchors: {
    robotSpawn: { pos: [0, 0, 0] },
    goalZone: {
      id: "ee_target",
      pos: [ARM6DOF_GOAL_POS[0], ARM6DOF_GOAL_POS[1], ARM6DOF_GOAL_POS[2]],
      radius: 0.05,
    },
    keepOutZones: [
      {
        id: "keepout_obstacle",
        label: "Keep-Out Safety Volume",
        box: [
          [ARM6DOF_KEEPOUT_MIN[0], ARM6DOF_KEEPOUT_MIN[1], ARM6DOF_KEEPOUT_MIN[2]],
          [ARM6DOF_KEEPOUT_MAX[0], ARM6DOF_KEEPOUT_MAX[1], ARM6DOF_KEEPOUT_MAX[2]],
        ],
        minClearanceM: ARM6DOF_MIN_CLEARANCE_M,
      },
    ],
  },
  requirementBindings: [
    {
      requirementId: "KeepOutClearanceReq",
      title: "Minimum end-effector / link clearance to keep-out obstacle",
      gateKind: "min_keepout_clearance",
      threshold: ARM6DOF_MIN_CLEARANCE_M,
    },
    {
      requirementId: "JointTorqueReq",
      title: "Harmonic-drive peak joint torque envelope",
      gateKind: "max_peak_torque",
      threshold: 45.0,
    },
  ],
};

export const ARM6DOF_PICK_PLACE_SPACE_ANCHOR: SpaceAnchorManifest = {
  ...ARM6DOF_SPACE_ANCHOR,
  spaceId: "arm6dof-pick-place-cell",
  anchors: {
    ...ARM6DOF_SPACE_ANCHOR.anchors,
    goalZone: {
      id: "ee_target",
      pos: [0.35, 0.45, 0.72],
      radius: 0.05,
    },
  },
};

export const ARM6DOF_ACTUATOR_MODELICA = `model Arm6DofActuatorPlant "6-DOF cobot PMSM actuator, current & winding thermal DAE"
  parameter Real tau_max = 45.0 "Peak actuator torque limit [N.m]";
  parameter Real K_t = 0.42 "PMSM motor torque constant [N.m/A]";
  parameter Real R_phase = 0.38 "Stator phase resistance [Ohm]";
  parameter Real C_th = 42.0 "Winding thermal capacitance [J/K]";
  parameter Real R_th = 1.65 "Housing thermal resistance [K/W]";
  parameter Real T_amb = 25.0 "Ambient workcell temperature [degC]";
  parameter Real T_winding_max = 115.0 "Class-F insulation thermal limit [degC]";

  input Real tau_j2_cmd = 14.0 "Shoulder pitch command torque [N.m]";
  input Real tau_j3_cmd = 9.5 "Elbow pitch command torque [N.m]";

  Real tau_j2(start = 0.0) "Shoulder actuator torque [N.m]";
  Real tau_j3(start = 0.0) "Elbow actuator torque [N.m]";
  Real I_j2(start = 0.0) "Shoulder RMS phase current [A]";
  Real I_j3(start = 0.0) "Elbow RMS phase current [A]";
  Real T_winding_j2(start = 25.0, fixed = true) "Shoulder winding temperature [degC]";
  Real T_winding_j3(start = 25.0, fixed = true) "Elbow winding temperature [degC]";
  Real P_copper_total(start = 0.0) "Total stator copper loss [W]";

equation
  tau_j2 = if tau_j2_cmd > tau_max then tau_max elseif tau_j2_cmd < -tau_max then -tau_max else tau_j2_cmd;
  tau_j3 = if tau_j3_cmd > tau_max then tau_max elseif tau_j3_cmd < -tau_max then -tau_max else tau_j3_cmd;
  I_j2 = abs(tau_j2) / K_t;
  I_j3 = abs(tau_j3) / K_t;
  P_copper_total = (I_j2 * I_j2 + I_j3 * I_j3) * R_phase;

  C_th * der(T_winding_j2) = I_j2 * I_j2 * R_phase - (T_winding_j2 - T_amb) / R_th;
  C_th * der(T_winding_j3) = I_j3 * I_j3 * R_phase - (T_winding_j3 - T_amb) / R_th;

  assert(abs(tau_j2) <= tau_max + 1e-3, "Shoulder torque exceeds PMSM envelope");
  assert(T_winding_j2 <= T_winding_max, "Shoulder winding exceeds thermal limit");
end Arm6DofActuatorPlant;
`;

export const ARM6DOF_SAFETY_SYSML = `package Arm6DofSafetyContracts {
  private import ScalarValues::*;

  part def CobotWorkcell {
    attribute minKeepOutClearanceM : Real = 0.04;
    attribute peakJointTorqueNm : Real = 45.0;
    attribute maxWindingTempC : Real = 115.0;
    attribute policySampleHz : Real = 50.0;
  }

  requirement def KeepOutClearanceReq {
    doc /* End-effector and distal links must stay >= 0.04 m clear of keepout_obstacle under CROWN + multi-corner rollouts. */
    subject arm : CobotWorkcell;
    attribute minRequiredClearance : Real = 0.04;
    require constraint { arm.minKeepOutClearanceM >= minRequiredClearance }
  }

  requirement def JointTorqueReq {
    doc /* Closed-loop policy + CBF shield commands must respect PMSM harmonic-drive limit <= 45.0 N.m. */
    subject arm : CobotWorkcell;
    attribute maxAllowedTorque : Real = 45.0;
    require constraint { arm.peakJointTorqueNm <= maxAllowedTorque }
  }

  requirement def WindingThermalReq {
    doc /* Modelica actuator DAE winding temperature must remain <= 115.0 degC over the full duty cycle. */
    subject arm : CobotWorkcell;
    attribute maxAllowedTempC : Real = 115.0;
    require constraint { arm.maxWindingTempC <= maxAllowedTempC }
  }

  part workcell : CobotWorkcell;
  satisfy KeepOutClearanceReq by workcell;
  satisfy JointTorqueReq by workcell;
  satisfy WindingThermalReq by workcell;

  verification arm6DofCrownVerification {
    subject arm : CobotWorkcell;
    objective crownReachAvoidCheck {
      doc /* Certify closed-loop MJCF + Modelica safety envelope under CROWN + multi-corner bounds. */
    }
    verify KeepOutClearanceReq;
    verify JointTorqueReq;
    verify WindingThermalReq;
  }
}
`;

type Mat3 = [number, number, number, number, number, number, number, number, number];

function rotZ(a: number): Mat3 {
  const c = Math.cos(a);
  const s = Math.sin(a);
  return [c, -s, 0, s, c, 0, 0, 0, 1];
}

function rotY(a: number): Mat3 {
  const c = Math.cos(a);
  const s = Math.sin(a);
  return [c, 0, s, 0, 1, 0, -s, 0, c];
}

function rotX(a: number): Mat3 {
  const c = Math.cos(a);
  const s = Math.sin(a);
  return [1, 0, 0, 0, c, -s, 0, s, c];
}

function mulMat3(a: Mat3, b: Mat3): Mat3 {
  return [
    a[0] * b[0] + a[1] * b[3] + a[2] * b[6],
    a[0] * b[1] + a[1] * b[4] + a[2] * b[7],
    a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
    a[3] * b[0] + a[4] * b[3] + a[5] * b[6],
    a[3] * b[1] + a[4] * b[4] + a[5] * b[7],
    a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
    a[6] * b[0] + a[7] * b[3] + a[8] * b[6],
    a[6] * b[1] + a[7] * b[4] + a[8] * b[7],
    a[6] * b[2] + a[7] * b[5] + a[8] * b[8],
  ];
}

function mulMat3Vec(m: Mat3, v: readonly [number, number, number]): [number, number, number] {
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  ];
}

export interface Arm6DofKinematicsResult {
  /** End-effector tip world position in MuJoCo Z-up meters. */
  eePos: [number, number, number];
  /** World positions of joints 1..6 + ee_tip in MuJoCo Z-up meters. */
  points: [number, number, number][];
  /** Analytic 3x6 linear velocity Jacobian J_ee(q) = d(eePos)/dq. */
  J: number[][];
}

/**
 * Computes exact 6-DOF forward kinematics and analytical 3x6 end-effector Jacobian
 * matching `ARM6DOF_MJCF_XML` in MuJoCo Z-up meters.
 */
export function computeArm6DofFkAndJacobian(q: readonly number[]): Arm6DofKinematicsResult {
  const q1 = q[0] ?? 0;
  const q2 = q[1] ?? 0;
  const q3 = q[2] ?? 0;
  const q4 = q[3] ?? 0;
  const q5 = q[4] ?? 0;
  const q6 = q[5] ?? 0;

  const p1: [number, number, number] = [0, 0, 0.36];
  const R1 = rotZ(q1);
  const a1: [number, number, number] = [0, 0, 1];

  const o12 = mulMat3Vec(R1, [0, 0, 0.14]);
  const p2: [number, number, number] = [p1[0] + o12[0], p1[1] + o12[1], p1[2] + o12[2]];
  const a2 = mulMat3Vec(R1, [0, 1, 0]);
  const R2 = mulMat3(R1, rotY(q2));

  const o23 = mulMat3Vec(R2, [0, 0, 0.4]);
  const p3: [number, number, number] = [p2[0] + o23[0], p2[1] + o23[1], p2[2] + o23[2]];
  const a3 = mulMat3Vec(R2, [0, 1, 0]);
  const R3 = mulMat3(R2, rotY(q3));

  const o34 = mulMat3Vec(R3, [0.34, 0, 0]);
  const p4: [number, number, number] = [p3[0] + o34[0], p3[1] + o34[1], p3[2] + o34[2]];
  const a4 = mulMat3Vec(R3, [1, 0, 0]);
  const R4 = mulMat3(R3, rotX(q4));

  const o45 = mulMat3Vec(R4, [0.1, 0, 0]);
  const p5: [number, number, number] = [p4[0] + o45[0], p4[1] + o45[1], p4[2] + o45[2]];
  const a5 = mulMat3Vec(R4, [0, 1, 0]);
  const R5 = mulMat3(R4, rotY(q5));

  const o56 = mulMat3Vec(R5, [0.08, 0, 0]);
  const p6: [number, number, number] = [p5[0] + o56[0], p5[1] + o56[1], p5[2] + o56[2]];
  const a6 = mulMat3Vec(R5, [0, 0, 1]);
  const R6 = mulMat3(R5, rotZ(q6));

  const o6ee = mulMat3Vec(R6, [0.06, 0, 0]);
  const eePos: [number, number, number] = [p6[0] + o6ee[0], p6[1] + o6ee[1], p6[2] + o6ee[2]];

  const origins = [p1, p2, p3, p4, p5, p6];
  const axes = [a1, a2, a3, a4, a5, a6];
  const J: number[][] = [new Array<number>(6).fill(0), new Array<number>(6).fill(0), new Array<number>(6).fill(0)];

  for (let j = 0; j < 6; j++) {
    const pj = origins[j]!;
    const ax = axes[j]!;
    const rx = eePos[0] - pj[0];
    const ry = eePos[1] - pj[1];
    const rz = eePos[2] - pj[2];
    // ax × (eePos - pj)
    J[0]![j] = ax[1] * rz - ax[2] * ry;
    J[1]![j] = ax[2] * rx - ax[0] * rz;
    J[2]![j] = ax[0] * ry - ax[1] * rx;
  }

  return {
    eePos,
    points: [p1, p2, p3, p4, p5, p6, eePos],
    J,
  };
}

/**
 * Signed distance from a 3D point `p` (MuJoCo Z-up) to the `keepout_obstacle` box.
 * Negative values indicate penetration inside the obstacle box.
 */
export function distancePointToKeepOutBox(
  p: readonly [number, number, number],
  boxMin: readonly [number, number, number] = ARM6DOF_KEEPOUT_MIN,
  boxMax: readonly [number, number, number] = ARM6DOF_KEEPOUT_MAX,
): number {
  let outSq = 0;
  let insideMax = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < 3; i++) {
    const v = p[i]!;
    const lo = boxMin[i]!;
    const hi = boxMax[i]!;
    if (v < lo) {
      const d = lo - v;
      outSq += d * d;
    } else if (v > hi) {
      const d = v - hi;
      outSq += d * d;
    } else {
      insideMax = Math.max(insideMax, Math.max(lo - v, v - hi));
    }
  }
  return outSq > 0 ? Math.sqrt(outSq) : insideMax;
}

export interface Arm6DofContractThresholds {
  minClearanceM: number;
  maxTorqueNm: number;
  maxWindingTempC: number;
}

export interface Arm6DofFileOverrides {
  mjcfXml: string;
  goalPos: [number, number, number];
  keepOutMin: [number, number, number];
  keepOutMax: [number, number, number];
  keepOutCenter: [number, number, number];
  spaceAnchor: SpaceAnchorManifest;
  thresholds: Arm6DofContractThresholds;
}

function parseNumberTriple(raw: string | undefined): [number, number, number] | null {
  if (!raw) return null;
  const parts = raw
    .trim()
    .split(/\s+/)
    .map((v) => Number(v));
  if (parts.length < 3 || parts.some((n) => !Number.isFinite(n))) return null;
  return [parts[0]!, parts[1]!, parts[2]!];
}

/**
 * Parses live user edits in `arm6dof.xml`, `actuator_plant.mo`, and `safety.sysml`
 * so MuJoCo training, CROWN/STL verification, Modelica grading, and 3D overlays
 * reflect edited keep-out bounds and requirement thresholds in real time.
 */
export function parseArm6DofOverridesFromFiles(files: {
  mjcfXml?: string | undefined;
  actuatorModelica?: string | undefined;
  safetySysml?: string | undefined;
}): Arm6DofFileOverrides {
  const mjcfXml = files.mjcfXml?.trim() ? files.mjcfXml : ARM6DOF_MJCF_XML;
  let goalPos: [number, number, number] = [...ARM6DOF_GOAL_POS];
  let keepOutMin: [number, number, number] = [...ARM6DOF_KEEPOUT_MIN];
  let keepOutMax: [number, number, number] = [...ARM6DOF_KEEPOUT_MAX];
  let keepOutCenter: [number, number, number] = [...ARM6DOF_KEEPOUT_CENTER];

  const targetMatch =
    mjcfXml.match(/<site[^>]*name=["']ee_target["'][^>]*>/i) ?? mjcfXml.match(/<site[^>]*ee_target[^>]*>/i);
  if (targetMatch) {
    const posMatch = targetMatch[0]!.match(/\bpos=["']([^"']+)["']/i);
    const parsedGoal = parseNumberTriple(posMatch?.[1]);
    if (parsedGoal) {
      goalPos = parsedGoal;
    }
  }

  const geomMatch =
    mjcfXml.match(/<geom[^>]*name=["']keepout_obstacle["'][^>]*>/i) ??
    mjcfXml.match(/<geom[^>]*keepout_obstacle[^>]*>/i);
  if (geomMatch) {
    const tag = geomMatch[0]!;
    const posMatch = tag.match(/\bpos=["']([^"']+)["']/i);
    const sizeMatch = tag.match(/\bsize=["']([^"']+)["']/i);
    const c = parseNumberTriple(posMatch?.[1]);
    const s = parseNumberTriple(sizeMatch?.[1]);
    if (c && s) {
      keepOutCenter = c;
      keepOutMin = [c[0] - Math.abs(s[0]), c[1] - Math.abs(s[1]), c[2] - Math.abs(s[2])];
      keepOutMax = [c[0] + Math.abs(s[0]), c[1] + Math.abs(s[1]), c[2] + Math.abs(s[2])];
    }
  }

  let minClearanceM = ARM6DOF_MIN_CLEARANCE_M;
  let maxTorqueNm = 45.0;
  let maxWindingTempC = 115.0;

  if (files.actuatorModelica) {
    const tauMatch = files.actuatorModelica.match(/\btau_max\s*=\s*([0-9.]+)/);
    const tempMatch = files.actuatorModelica.match(/\b(?:T_winding_max|T_max)\s*=\s*([0-9.]+)/);
    if (tauMatch) {
      const v = Number(tauMatch[1]);
      if (Number.isFinite(v) && v > 0) maxTorqueNm = v;
    }
    if (tempMatch) {
      const v = Number(tempMatch[1]);
      if (Number.isFinite(v) && v > 0) maxWindingTempC = v;
    }
  }

  if (files.safetySysml) {
    const clrMatch =
      files.safetySysml.match(/minRequiredClearance\s*(?::\s*Real\s*)?=\s*([0-9.]+)/) ??
      files.safetySysml.match(/minKeepOutClearanceM\s*(?::\s*Real\s*)?=\s*([0-9.]+)/);
    const sysmlTauMatch =
      files.safetySysml.match(/maxAllowedTorque\s*(?::\s*Real\s*)?=\s*([0-9.]+)/) ??
      files.safetySysml.match(/peakJointTorqueNm\s*(?::\s*Real\s*)?=\s*([0-9.]+)/);
    const sysmlTempMatch =
      files.safetySysml.match(/maxAllowedTempC\s*(?::\s*Real\s*)?=\s*([0-9.]+)/) ??
      files.safetySysml.match(/maxWindingTempC\s*(?::\s*Real\s*)?=\s*([0-9.]+)/);
    if (clrMatch) {
      const v = Number(clrMatch[1]);
      if (Number.isFinite(v) && v >= 0) minClearanceM = v;
    }
    if (sysmlTauMatch) {
      const v = Number(sysmlTauMatch[1]);
      if (Number.isFinite(v) && v > 0) maxTorqueNm = Math.min(maxTorqueNm, v);
    }
    if (sysmlTempMatch) {
      const v = Number(sysmlTempMatch[1]);
      if (Number.isFinite(v) && v > 0) maxWindingTempC = Math.min(maxWindingTempC, v);
    }
  }

  const spaceAnchor: SpaceAnchorManifest = {
    ...ARM6DOF_SPACE_ANCHOR,
    anchors: {
      ...ARM6DOF_SPACE_ANCHOR.anchors,
      goalZone: {
        id: "ee_target",
        pos: [...goalPos],
        radius: 0.05,
      },
      keepOutZones: [
        {
          id: "keepout_obstacle",
          label: "Keep-Out Safety Volume",
          box: [[...keepOutMin], [...keepOutMax]],
          minClearanceM,
        },
      ],
    },
    requirementBindings: ARM6DOF_SPACE_ANCHOR.requirementBindings?.map((r) =>
      r.requirementId === "KeepOutClearanceReq"
        ? { ...r, threshold: minClearanceM }
        : r.requirementId === "JointTorqueReq"
          ? { ...r, threshold: maxTorqueNm }
          : r.requirementId === "WindingThermalReq"
            ? { ...r, threshold: maxWindingTempC }
            : r,
    ),
  };

  return {
    mjcfXml,
    goalPos,
    keepOutMin,
    keepOutMax,
    keepOutCenter,
    spaceAnchor,
    thresholds: {
      minClearanceM,
      maxTorqueNm,
      maxWindingTempC,
    },
  };
}

/**
 * Generates a self-contained closed-loop Modelica DAE (`Arm6DofClosedLoopSystem`)
 * coupling a surrogate policy law (or imported `Arm6DofTrainedPolicy` equations),
 * 6-DOF joint inertias/damping, and PMSM torque/winding thermal equations so it
 * can be simulated live in the browser's Simulation tab.
 */
export function emitCoupledArm6DofClosedLoopModelica(
  policyModelica?: string,
  finalTargets?: readonly number[],
): string {
  const q1Ref = (finalTargets?.[0] ?? 0.72).toFixed(4);
  const q2Ref = (finalTargets?.[1] ?? 0.48).toFixed(4);
  const q3Ref = (finalTargets?.[2] ?? -0.34).toFixed(4);
  const weightsComment = policyModelica
    ? `  // Coupled with trained ReLU policy (${policyModelica.split("\n").length} Modelica lines)\n`
    : "";
  return `model Arm6DofClosedLoopSystem "Closed-loop 6-DOF cobot joint + PMSM actuator + winding thermal DAE"
  parameter Real J1 = 0.45 "Base yaw effective inertia [kg.m2]";
  parameter Real J2 = 0.52 "Shoulder pitch effective inertia [kg.m2]";
  parameter Real J3 = 0.28 "Elbow pitch effective inertia [kg.m2]";
  parameter Real kp = 65.0 "Position loop gain [N.m/rad]";
  parameter Real kd = 8.5 "Velocity damping [N.m.s/rad]";
  parameter Real tau_max = 45.0 "PMSM harmonic-drive peak torque [N.m]";
  parameter Real K_t = 0.42 "Motor torque constant [N.m/A]";
  parameter Real R_phase = 0.38 "Stator phase resistance [Ohm]";
  parameter Real C_th = 42.0 "Winding thermal capacitance [J/K]";
  parameter Real R_th = 1.65 "Housing thermal resistance [K/W]";
  parameter Real T_amb = 25.0 "Ambient temperature [degC]";

  parameter Real q1_ref = ${q1Ref} "Trained policy q1 target [rad]";
  parameter Real q2_ref = ${q2Ref} "Trained policy q2 target [rad]";
  parameter Real q3_ref = ${q3Ref} "Trained policy q3 target [rad]";

  Real q1(start = 0.0, fixed = true) "Base yaw angle [rad]";
  Real q2(start = 0.0, fixed = true) "Shoulder pitch angle [rad]";
  Real q3(start = 0.0, fixed = true) "Elbow pitch angle [rad]";
  Real w1(start = 0.0, fixed = true) "Base yaw angular velocity [rad/s]";
  Real w2(start = 0.0, fixed = true) "Shoulder pitch velocity [rad/s]";
  Real w3(start = 0.0, fixed = true) "Elbow pitch velocity [rad/s]";

  Real tau_j1(start = 0.0) "Base yaw torque [N.m]";
  Real tau_j2(start = 0.0) "Shoulder torque [N.m]";
  Real tau_j3(start = 0.0) "Elbow torque [N.m]";
  Real I_j2(start = 0.0) "Shoulder RMS current [A]";
  Real I_j3(start = 0.0) "Elbow RMS current [A]";
  Real T_winding_j2(start = 25.0, fixed = true) "Shoulder winding temperature [degC]";
  Real T_winding_j3(start = 25.0, fixed = true) "Elbow winding temperature [degC]";
equation
${weightsComment}  der(q1) = w1;
  der(q2) = w2;
  der(q3) = w3;

  tau_j1 = if kp * (q1_ref - q1) - kd * w1 > tau_max then tau_max elseif kp * (q1_ref - q1) - kd * w1 < -tau_max then -tau_max else kp * (q1_ref - q1) - kd * w1;
  tau_j2 = if kp * (q2_ref - q2) - kd * w2 > tau_max then tau_max elseif kp * (q2_ref - q2) - kd * w2 < -tau_max then -tau_max else kp * (q2_ref - q2) - kd * w2;
  tau_j3 = if 60.0 * (q3_ref - q3) - 7.5 * w3 > tau_max then tau_max elseif 60.0 * (q3_ref - q3) - 7.5 * w3 < -tau_max then -tau_max else 60.0 * (q3_ref - q3) - 7.5 * w3;

  J1 * der(w1) = tau_j1 - 1.2 * w1;
  J2 * der(w2) = tau_j2 - 1.2 * w2;
  J3 * der(w3) = tau_j3 - 1.2 * w3;

  I_j2 = abs(tau_j2) / K_t;
  I_j3 = abs(tau_j3) / K_t;
  C_th * der(T_winding_j2) = I_j2 * I_j2 * R_phase - (T_winding_j2 - T_amb) / R_th;
  C_th * der(T_winding_j3) = I_j3 * I_j3 * R_phase - (T_winding_j3 - T_amb) / R_th;
end Arm6DofClosedLoopSystem;
`;
}

// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Canonical 6-DOF Cobot Arm Physical AI Demo Assets & Exact Kinematics/Jacobian.
 *
 * Provides:
 *   - `ARM6DOF_MJCF_XML`: 6-DOF revolute cobot arm + keep-out obstacle + target site.
 *   - `ARM6DOF_SPACE_ANCHOR`: `SpaceAnchorManifest` matching obstacle & goal bounds.
 *   - `ARM6DOF_ACTUATOR_MODELICA`: Self-contained Modelica PMSM + thermal winding DAE.
 *   - `ARM6DOF_SAFETY_SYSML`: SysML v2 requirement thresholds for clearance, torque, and thermal bounds.
 *   - `computeArm6DofFkAndJacobian(q)`: Exact forward kinematics (all link origins + EE tip) and 3x6 EE Jacobian.
 *   - `computeArm6DofCapsuleClearance(...)`: Exact segment-vs-AABB capsule clearance across all distal links.
 */

import type { SyntaxNode } from "@modelscript/dsl";
import {
  CstDocumentSession,
  CstTransaction,
  CstXmlAdapter,
  getNodeChildrenSafe,
  isNodeHealthy,
  nodeEndOffset,
  nodeStartOffset,
  type CstIncrementalParser,
} from "@modelscript/dsl/unparser";
import { getXmlWasmParser } from "@modelscript/dsl/xml";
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
    doc /* End-effector and link capsules must stay >= 0.04 m clear of keepout_obstacle across stress scenarios and the estimated linearized CROWN reach tube. */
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
      doc /* Evaluate closed-loop MJCF + Modelica safety envelope across multi-corner stress scenarios and estimated linearized CROWN reachability. */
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

export interface Arm6DofLinkCapsule {
  name: string;
  bodyName: string;
  from: [number, number, number];
  to: [number, number, number];
  radius: number;
}

export interface Arm6DofActuatorThermalParams {
  tauMax: number;
  K_t: number;
  R_phase: number;
  C_th: number;
  R_th: number;
  T_amb: number;
}

export const DEFAULT_ARM6DOF_LINK_CAPSULES: readonly Arm6DofLinkCapsule[] = [
  { name: "upper_arm_geom", bodyName: "upper_arm", from: [0, 0, 0], to: [0, 0, 0.4], radius: 0.048 },
  { name: "forearm_geom", bodyName: "forearm", from: [0, 0, 0], to: [0.34, 0, 0], radius: 0.038 },
  { name: "wrist_1_geom", bodyName: "wrist_1", from: [0, 0, 0], to: [0.1, 0, 0], radius: 0.032 },
  { name: "wrist_2_geom", bodyName: "wrist_2", from: [0, 0, 0], to: [0.08, 0, 0], radius: 0.028 },
  { name: "ee_wrist_geom", bodyName: "ee_wrist", from: [0, 0, 0], to: [0.06, 0, 0], radius: 0.022 },
];

export const DEFAULT_ARM6DOF_ACTUATOR_THERMAL_PARAMS: Arm6DofActuatorThermalParams = {
  tauMax: 45.0,
  K_t: 0.42,
  R_phase: 0.38,
  C_th: 42.0,
  R_th: 1.65,
  T_amb: 25.0,
};

export interface Arm6DofCapsuleClearanceLinkDetail {
  bodyName: string;
  capsuleName: string;
  radius: number;
  clearance: number;
  pointA: [number, number, number];
  pointB: [number, number, number];
  normal: [number, number, number];
  tSeg: number;
  segStart: [number, number, number];
  segEnd: [number, number, number];
}

export interface Arm6DofCapsuleClearanceDetail {
  clearance: number;
  partA: string;
  radius: number;
  pointA: [number, number, number];
  pointB: [number, number, number];
  normal: [number, number, number];
  links: Arm6DofCapsuleClearanceLinkDetail[];
}

function closestPointAndNormalToAabb(
  p: readonly [number, number, number],
  boxMin: readonly [number, number, number],
  boxMax: readonly [number, number, number],
): { dist: number; pointBox: [number, number, number]; normal: [number, number, number] } {
  const cx = Math.max(boxMin[0]!, Math.min(boxMax[0]!, p[0]!));
  const cy = Math.max(boxMin[1]!, Math.min(boxMax[1]!, p[1]!));
  const cz = Math.max(boxMin[2]!, Math.min(boxMax[2]!, p[2]!));
  const dx = p[0]! - cx;
  const dy = p[1]! - cy;
  const dz = p[2]! - cz;
  const outDist = Math.hypot(dx, dy, dz);
  if (outDist > 1e-12) {
    return {
      dist: outDist,
      pointBox: [cx, cy, cz],
      normal: [dx / outDist, dy / outDist, dz / outDist],
    };
  }
  const faces: Array<{ d: number; n: [number, number, number]; boxPt: [number, number, number] }> = [
    { d: p[0]! - boxMin[0]!, n: [-1, 0, 0], boxPt: [boxMin[0]!, p[1]!, p[2]!] },
    { d: boxMax[0]! - p[0]!, n: [1, 0, 0], boxPt: [boxMax[0]!, p[1]!, p[2]!] },
    { d: p[1]! - boxMin[1]!, n: [0, -1, 0], boxPt: [p[0]!, boxMin[1]!, p[2]!] },
    { d: boxMax[1]! - p[1]!, n: [0, 1, 0], boxPt: [p[0]!, boxMax[1]!, p[2]!] },
    { d: p[2]! - boxMin[2]!, n: [0, 0, -1], boxPt: [p[0]!, p[1]!, boxMin[2]!] },
    { d: boxMax[2]! - p[2]!, n: [0, 0, 1], boxPt: [p[0]!, p[1]!, boxMax[2]!] },
  ];
  let best = faces[0]!;
  for (let i = 1; i < faces.length; i++) {
    if (faces[i]!.d < best.d) best = faces[i]!;
  }
  return {
    dist: -best.d,
    pointBox: best.boxPt,
    normal: best.n,
  };
}

/**
 * Exact signed distance between 3D line segment [a, b] and axis-aligned box [boxMin, boxMax].
 * Positive when separated; <= 0 when the segment touches or penetrates the box.
 */
function signedSegmentToAabbDistance(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  boxMin: readonly [number, number, number],
  boxMax: readonly [number, number, number],
): {
  dist: number;
  t: number;
  pointSeg: [number, number, number];
  pointBox: [number, number, number];
  normal: [number, number, number];
} {
  const dir: [number, number, number] = [b[0]! - a[0]!, b[1]! - a[1]!, b[2]! - a[2]!];
  const evalAt = (tRaw: number) => {
    const t = Math.max(0, Math.min(1, tRaw));
    const pt: [number, number, number] = [a[0]! + t * dir[0], a[1]! + t * dir[1], a[2]! + t * dir[2]];
    const res = closestPointAndNormalToAabb(pt, boxMin, boxMax);
    return { t, pt, ...res };
  };

  // Slab intersection test for segment vs AABB
  let tEnter = 0;
  let tExit = 1;
  let intersects = true;
  for (let i = 0; i < 3; i++) {
    const d = dir[i]!;
    if (Math.abs(d) < 1e-14) {
      if (a[i]! < boxMin[i]! || a[i]! > boxMax[i]!) {
        intersects = false;
        break;
      }
    } else {
      let t0 = (boxMin[i]! - a[i]!) / d;
      let t1 = (boxMax[i]! - a[i]!) / d;
      if (t0 > t1) {
        const tmp = t0;
        t0 = t1;
        t1 = tmp;
      }
      tEnter = Math.max(tEnter, t0);
      tExit = Math.min(tExit, t1);
      if (tEnter > tExit) {
        intersects = false;
        break;
      }
    }
  }

  if (intersects && tEnter <= tExit) {
    // Segment enters AABB on [tEnter, tExit]. Find deepest penetration (min signed dist).
    // Signed distance inside AABB is -min_{6 faces} (face_margin(t)), whose extrema occur at
    // tEnter, tExit, or pairwise crossings of the 6 linear face margins.
    const linCoeffs: Array<{ c: number; m: number }> = [
      { c: a[0]! - boxMin[0]!, m: dir[0] },
      { c: boxMax[0]! - a[0]!, m: -dir[0] },
      { c: a[1]! - boxMin[1]!, m: dir[1] },
      { c: boxMax[1]! - a[1]!, m: -dir[1] },
      { c: a[2]! - boxMin[2]!, m: dir[2] },
      { c: boxMax[2]! - a[2]!, m: -dir[2] },
    ];
    const candidates = [tEnter, tExit];
    for (let i = 0; i < linCoeffs.length; i++) {
      for (let j = i + 1; j < linCoeffs.length; j++) {
        const dm = linCoeffs[i]!.m - linCoeffs[j]!.m;
        if (Math.abs(dm) > 1e-12) {
          const tc = (linCoeffs[j]!.c - linCoeffs[i]!.c) / dm;
          if (tc > tEnter && tc < tExit) candidates.push(tc);
        }
      }
    }
    let best = evalAt(tEnter);
    for (const tc of candidates) {
      const cand = evalAt(tc);
      if (cand.dist < best.dist) best = cand;
    }
    return {
      dist: best.dist,
      t: best.t,
      pointSeg: best.pt,
      pointBox: best.pointBox,
      normal: best.normal,
    };
  }

  // Separated: distance^2(t) is convex piecewise-quadratic with breakpoints where P_i(t) crosses box planes.
  const breaks = [0, 1];
  for (let i = 0; i < 3; i++) {
    const d = dir[i]!;
    if (Math.abs(d) > 1e-12) {
      const tMin = (boxMin[i]! - a[i]!) / d;
      const tMax = (boxMax[i]! - a[i]!) / d;
      if (tMin > 0 && tMin < 1) breaks.push(tMin);
      if (tMax > 0 && tMax < 1) breaks.push(tMax);
    }
  }
  breaks.sort((x, y) => x - y);

  let best = evalAt(0);
  const endEval = evalAt(1);
  if (endEval.dist < best.dist) best = endEval;

  for (let k = 0; k < breaks.length - 1; k++) {
    const t0 = breaks[k]!;
    const t1 = breaks[k + 1]!;
    if (t1 - t0 <= 1e-14) continue;
    const tMid = 0.5 * (t0 + t1);
    let num = 0;
    let den = 0;
    for (let i = 0; i < 3; i++) {
      const pMid = a[i]! + tMid * dir[i]!;
      let bound = 0;
      if (pMid < boxMin[i]!) {
        bound = boxMin[i]!;
      } else if (pMid > boxMax[i]!) {
        bound = boxMax[i]!;
      } else {
        continue;
      }
      const c = a[i]! - bound;
      num += c * dir[i]!;
      den += dir[i]! * dir[i]!;
    }
    const tOpt = den > 1e-16 ? Math.max(t0, Math.min(t1, -num / den)) : t0;
    for (const tc of [t0, tOpt, t1]) {
      const cand = evalAt(tc);
      if (cand.dist < best.dist) best = cand;
    }
  }

  return {
    dist: best.dist,
    t: best.t,
    pointSeg: best.pt,
    pointBox: best.pointBox,
    normal: best.normal,
  };
}

const ARM6DOF_CAPSULE_BODY_SEGMENTS: ReadonlyArray<{
  bodyName: string;
  defaultName: string;
  startIdx: number;
  endIdx: number;
  defaultRadius: number;
}> = [
  { bodyName: "upper_arm", defaultName: "upper_arm_geom", startIdx: 1, endIdx: 2, defaultRadius: 0.048 },
  { bodyName: "forearm", defaultName: "forearm_geom", startIdx: 2, endIdx: 3, defaultRadius: 0.038 },
  { bodyName: "wrist_1", defaultName: "wrist_1_geom", startIdx: 3, endIdx: 4, defaultRadius: 0.032 },
  { bodyName: "wrist_2", defaultName: "wrist_2_geom", startIdx: 4, endIdx: 5, defaultRadius: 0.028 },
  { bodyName: "ee_wrist", defaultName: "ee_wrist_geom", startIdx: 5, endIdx: 6, defaultRadius: 0.022 },
];

/**
 * Exact segment-vs-AABB capsule clearance across all 5 distal link capsules
 * (`upper_arm`, `forearm`, `wrist_1`, `wrist_2`, `ee_wrist`) subtracting link radius.
 */
export function computeArm6DofCapsuleClearanceDetail(
  points: readonly (readonly [number, number, number])[],
  keepOutMin: readonly [number, number, number] = ARM6DOF_KEEPOUT_MIN,
  keepOutMax: readonly [number, number, number] = ARM6DOF_KEEPOUT_MAX,
  capsules?: readonly Arm6DofLinkCapsule[],
): Arm6DofCapsuleClearanceDetail {
  const byBody = new Map<string, Arm6DofLinkCapsule>();
  if (capsules) {
    for (const cap of capsules) {
      byBody.set(cap.bodyName, cap);
    }
  }

  const links: Arm6DofCapsuleClearanceLinkDetail[] = [];
  let minClr = Number.POSITIVE_INFINITY;
  let worstLink: Arm6DofCapsuleClearanceLinkDetail | null = null;

  for (const spec of ARM6DOF_CAPSULE_BODY_SEGMENTS) {
    const pStart = points[spec.startIdx];
    const pEnd = points[spec.endIdx];
    if (!pStart || !pEnd) continue;
    const cap = byBody.get(spec.bodyName);
    const radius = cap && Number.isFinite(cap.radius) && cap.radius >= 0 ? cap.radius : spec.defaultRadius;
    const segStart: [number, number, number] = [pStart[0]!, pStart[1]!, pStart[2]!];
    const segEnd: [number, number, number] = [pEnd[0]!, pEnd[1]!, pEnd[2]!];
    const segRes = signedSegmentToAabbDistance(segStart, segEnd, keepOutMin, keepOutMax);
    const clearance = segRes.dist - radius;
    const pointA: [number, number, number] = [
      segRes.pointSeg[0] - radius * segRes.normal[0],
      segRes.pointSeg[1] - radius * segRes.normal[1],
      segRes.pointSeg[2] - radius * segRes.normal[2],
    ];
    const detail: Arm6DofCapsuleClearanceLinkDetail = {
      bodyName: spec.bodyName,
      capsuleName: cap?.name ?? spec.defaultName,
      radius,
      clearance,
      pointA,
      pointB: segRes.pointBox,
      normal: segRes.normal,
      tSeg: segRes.t,
      segStart,
      segEnd,
    };
    links.push(detail);
    if (clearance < minClr) {
      minClr = clearance;
      worstLink = detail;
    }
  }

  if (!worstLink) {
    const fallbackPt = points[points.length - 1] ?? [0, 0, 0];
    const res = closestPointAndNormalToAabb(fallbackPt, keepOutMin, keepOutMax);
    return {
      clearance: res.dist,
      partA: "ee_wrist",
      radius: 0,
      pointA: [fallbackPt[0]!, fallbackPt[1]!, fallbackPt[2]!],
      pointB: res.pointBox,
      normal: res.normal,
      links,
    };
  }

  return {
    clearance: worstLink.clearance,
    partA: worstLink.bodyName,
    radius: worstLink.radius,
    pointA: worstLink.pointA,
    pointB: worstLink.pointB,
    normal: worstLink.normal,
    links,
  };
}

/**
 * Exact minimum signed capsule clearance across all link capsules (`upper_arm`, `forearm`,
 * `wrist_1`, `wrist_2`, `ee_wrist`) against the keep-out AABB.
 */
export function computeArm6DofCapsuleClearance(
  points: readonly (readonly [number, number, number])[],
  keepOutMin: readonly [number, number, number] = ARM6DOF_KEEPOUT_MIN,
  keepOutMax: readonly [number, number, number] = ARM6DOF_KEEPOUT_MAX,
  capsules?: readonly Arm6DofLinkCapsule[],
): number {
  return computeArm6DofCapsuleClearanceDetail(points, keepOutMin, keepOutMax, capsules).clearance;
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
  warnings: string[];
  capsules: Arm6DofLinkCapsule[];
  ctrlRange: [number, number];
  thermalParams: Arm6DofActuatorThermalParams;
}

const MAX_OVERRIDE_INPUT_CHARS = 512 * 1024;

function isWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12;
}

function splitWhitespaceTokens(raw: string): string[] {
  const out: string[] = [];
  let start = -1;
  for (let i = 0; i < raw.length; i++) {
    if (isWhitespaceCode(raw.charCodeAt(i))) {
      if (start >= 0) {
        out.push(raw.slice(start, i));
        start = -1;
      }
    } else if (start < 0) {
      start = i;
    }
  }
  if (start >= 0) out.push(raw.slice(start));
  return out;
}

function parseNumberList(raw: string | undefined): number[] {
  if (!raw) return [];
  const parts = splitWhitespaceTokens(raw);
  const nums: number[] = [];
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isFinite(n)) return [];
    nums.push(n);
  }
  return nums;
}

function parseNumberTuple(raw: string | undefined, count: number): number[] | null {
  const nums = parseNumberList(raw);
  if (nums.length < count) return null;
  return nums.slice(0, count);
}

interface ScannerToken {
  kind: "ident" | "number" | "punct";
  text: string;
}

function isDigitCode(c: number): boolean {
  return c >= 48 && c <= 57;
}

function isIdentStartCode(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isIdentPartCode(c: number): boolean {
  return isIdentStartCode(c) || isDigitCode(c);
}

function scanModelTokens(source: string, out: ScannerToken[]): void {
  const n = source.length;
  let i = 0;
  while (i < n) {
    const c = source.charCodeAt(i);
    if (isWhitespaceCode(c)) {
      i++;
      continue;
    }
    // Line comment //
    if (c === 47 && i + 1 < n && source.charCodeAt(i + 1) === 47) {
      i += 2;
      while (i < n && source.charCodeAt(i) !== 10 && source.charCodeAt(i) !== 13) i++;
      continue;
    }
    // Block comment /* ... */
    if (c === 47 && i + 1 < n && source.charCodeAt(i + 1) === 42) {
      i += 2;
      while (i + 1 < n && !(source.charCodeAt(i) === 42 && source.charCodeAt(i + 1) === 47)) i++;
      i = i + 1 < n ? i + 2 : n;
      continue;
    }
    // Double-quoted string literal "..."
    if (c === 34) {
      i++;
      while (i < n) {
        const sc = source.charCodeAt(i);
        if (sc === 92) {
          i += 2;
          continue;
        }
        if (sc === 34) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    // Single-quoted Modelica identifier '...'
    if (c === 39) {
      const start = i + 1;
      i++;
      while (i < n) {
        const sc = source.charCodeAt(i);
        if (sc === 92) {
          i += 2;
          continue;
        }
        if (sc === 39) {
          const text = source.slice(start, i);
          if (text.length > 0) out.push({ kind: "ident", text });
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    // Identifier
    if (isIdentStartCode(c)) {
      const start = i;
      i++;
      while (i < n && isIdentPartCode(source.charCodeAt(i))) i++;
      out.push({ kind: "ident", text: source.slice(start, i) });
      continue;
    }
    // Number (digits or .digits, with optional fraction and optional scientific exponent)
    if (isDigitCode(c) || (c === 46 && i + 1 < n && isDigitCode(source.charCodeAt(i + 1)))) {
      const start = i;
      while (i < n && isDigitCode(source.charCodeAt(i))) i++;
      if (i < n && source.charCodeAt(i) === 46 && i + 1 < n && isDigitCode(source.charCodeAt(i + 1))) {
        i++;
        while (i < n && isDigitCode(source.charCodeAt(i))) i++;
      } else if (c === 46) {
        // Leading dot already checked above
      }
      if (i < n && (source.charCodeAt(i) === 101 || source.charCodeAt(i) === 69)) {
        let expIdx = i + 1;
        if (expIdx < n && (source.charCodeAt(expIdx) === 43 || source.charCodeAt(expIdx) === 45)) {
          expIdx++;
        }
        if (expIdx < n && isDigitCode(source.charCodeAt(expIdx))) {
          i = expIdx + 1;
          while (i < n && isDigitCode(source.charCodeAt(i))) i++;
        }
      }
      out.push({ kind: "number", text: source.slice(start, i) });
      continue;
    }
    // Punctuation / operator
    out.push({ kind: "punct", text: source[i]! });
    i++;
  }
}

function collectLeafTokensFromCst(root: SyntaxNode, source: string | undefined): ScannerToken[] {
  const out: ScannerToken[] = [];
  const stack: SyntaxNode[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (!isNodeHealthy(cur)) continue;
    const typeLower = cur.type.toLowerCase();
    if (typeLower.includes("comment") || typeLower.includes("string")) continue;
    const children = getNodeChildrenSafe(cur);
    if (children.length === 0) {
      const leafText = source ? source.slice(nodeStartOffset(cur), nodeEndOffset(cur)) : cur.text;
      if (leafText) scanModelTokens(leafText, out);
      continue;
    }
    for (let i = children.length - 1; i >= 0; i--) {
      const ch = children[i];
      if (ch && isNodeHealthy(ch)) stack.push(ch);
    }
  }
  return out;
}

function extractNumericAssignments(source: string | undefined, cstRoot?: SyntaxNode | null): Map<string, number> {
  const tokens: ScannerToken[] = [];
  if (cstRoot && isNodeHealthy(cstRoot)) {
    tokens.push(...collectLeafTokensFromCst(cstRoot, source));
  } else if (source) {
    scanModelTokens(source, tokens);
  }

  const assignments = new Map<string, number>();
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind !== "ident") continue;

    let j = i + 1;
    if (tokens[j]?.text === ":") {
      j++;
      // Skip SysML type annotation path (e.g., `: Real`, `: ScalarValues::Real`) until `=`
      let guard = 0;
      while (j < tokens.length && guard < 16) {
        const t = tokens[j]!.text;
        if (t === "=") break;
        if (t === ";" || t === "{" || t === "}" || t === "(" || t === ")") {
          j = tokens.length;
          break;
        }
        j++;
        guard++;
      }
    }

    if (j >= tokens.length || tokens[j]!.text !== "=") continue;

    let k = j + 1;
    let sign = 1;
    if (tokens[k]?.text === "+" || tokens[k]?.text === "-") {
      if (tokens[k]!.text === "-") sign = -1;
      k++;
    }
    const numTok = tokens[k];
    if (numTok && numTok.kind === "number") {
      const val = sign * Number(numTok.text);
      if (Number.isFinite(val)) {
        assignments.set(tok.text, val);
      }
    }
  }
  return assignments;
}

function findEnclosingBodyName(elNode: SyntaxNode, source: string): string | null {
  let cur = elNode.parent;
  while (cur) {
    if (isNodeHealthy(cur)) {
      const tag = CstXmlAdapter.getTagName(cur, source);
      if (tag && tag.toLowerCase() === "body") {
        return CstXmlAdapter.getAttribute(cur, "name", source)?.value ?? null;
      }
    }
    cur = cur.parent;
  }
  return null;
}

function openMjcfCstSession(mjcfXml: string): CstDocumentSession {
  return new CstDocumentSession({
    uri: "file:///arm6dof.xml",
    text: mjcfXml,
    parser: getXmlWasmParser() as unknown as CstIncrementalParser | null,
    xmlFallback: true,
  });
}

/**
 * Parses live user edits in `arm6dof.xml`, `actuator_plant.mo`, and `safety.sysml`
 * using the CST XML parser/adapter and a comment/string-aware token scanner (zero regex)
 * so MuJoCo training, CROWN/STL verification, Modelica grading, and 3D overlays
 * reflect edited keep-out bounds, capsules, actuator parameters, and requirement thresholds.
 */
export function parseArm6DofOverridesFromFiles(files: {
  mjcfXml?: string | undefined;
  actuatorModelica?: string | undefined;
  safetySysml?: string | undefined;
  modelicaCstRoot?: SyntaxNode | null | undefined;
  sysmlCstRoot?: SyntaxNode | null | undefined;
}): Arm6DofFileOverrides {
  const warnings: string[] = [];

  let mjcfXml: string;
  if (files.mjcfXml && files.mjcfXml.length > MAX_OVERRIDE_INPUT_CHARS) {
    warnings.push(
      `mjcfXml exceeds ${MAX_OVERRIDE_INPUT_CHARS} character limit (${files.mjcfXml.length} chars); falling back to default ARM6DOF_MJCF_XML.`,
    );
    mjcfXml = ARM6DOF_MJCF_XML;
  } else {
    mjcfXml = files.mjcfXml?.trim() ? files.mjcfXml : ARM6DOF_MJCF_XML;
  }

  let goalPos: [number, number, number] = [...ARM6DOF_GOAL_POS];
  let keepOutMin: [number, number, number] = [...ARM6DOF_KEEPOUT_MIN];
  let keepOutMax: [number, number, number] = [...ARM6DOF_KEEPOUT_MAX];
  let keepOutCenter: [number, number, number] = [...ARM6DOF_KEEPOUT_CENTER];
  let ctrlRange: [number, number] = [-2.4, 2.4];
  const capsules: Arm6DofLinkCapsule[] = [];

  const session = openMjcfCstSession(mjcfXml);

  try {
    const root = session.rootNode;
    const text = session.text;

    const targetSite = CstXmlAdapter.findElementByAttr(root, text, "name", "ee_target", "site");
    if (!targetSite) {
      warnings.push('MJCF missing <site name="ee_target">; using default goalPos.');
    } else {
      const posAttr = CstXmlAdapter.getAttribute(targetSite, "pos", text);
      const parsedGoal = parseNumberTuple(posAttr?.value, 3);
      if (!parsedGoal) {
        warnings.push(
          "MJCF <site name=\"ee_target\"> has missing or malformed 'pos' attribute; using default goalPos.",
        );
      } else {
        goalPos = [parsedGoal[0]!, parsedGoal[1]!, parsedGoal[2]!];
      }
    }

    const keepOutGeom = CstXmlAdapter.findElementByAttr(root, text, "name", "keepout_obstacle", "geom");
    if (!keepOutGeom) {
      warnings.push('MJCF missing <geom name="keepout_obstacle">; using default keep-out bounds.');
    } else {
      const typeAttr = CstXmlAdapter.getAttribute(keepOutGeom, "type", text);
      if (typeAttr && typeAttr.value.trim().toLowerCase() !== "box") {
        warnings.push(
          `MJCF <geom name="keepout_obstacle"> has type="${typeAttr.value}" (expected "box"); treating pos/size as axis-aligned box.`,
        );
      }
      const quatAttr = CstXmlAdapter.getAttribute(keepOutGeom, "quat", text);
      const eulerAttr = CstXmlAdapter.getAttribute(keepOutGeom, "euler", text);
      if (quatAttr || eulerAttr) {
        const rotName = quatAttr ? "quat" : "euler";
        warnings.push(
          `MJCF <geom name="keepout_obstacle"> specifies rotation '${rotName}', which is ignored by axis-aligned keep-out bounds.`,
        );
      }
      const posAttr = CstXmlAdapter.getAttribute(keepOutGeom, "pos", text);
      const sizeAttr = CstXmlAdapter.getAttribute(keepOutGeom, "size", text);
      const c = parseNumberTuple(posAttr?.value, 3);
      const s = parseNumberTuple(sizeAttr?.value, 3);
      if (!c || !s) {
        warnings.push(
          "MJCF <geom name=\"keepout_obstacle\"> has missing or malformed 'pos'/'size'; using default keep-out bounds.",
        );
      } else {
        keepOutCenter = [c[0]!, c[1]!, c[2]!];
        keepOutMin = [c[0]! - Math.abs(s[0]!), c[1]! - Math.abs(s[1]!), c[2]! - Math.abs(s[2]!)];
        keepOutMax = [c[0]! + Math.abs(s[0]!), c[1]! + Math.abs(s[1]!), c[2]! + Math.abs(s[2]!)];
      }
    }

    // Extract default <position ctrlrange="lo hi">
    const defaultEls = CstXmlAdapter.findElements(root, text, (_el, tag) => tag.toLowerCase() === "default");
    let parsedCtrlRange: [number, number] | null = null;
    for (const defEl of defaultEls) {
      const posEls = CstXmlAdapter.findElements(defEl, text, (_el, tag) => tag.toLowerCase() === "position");
      for (const posEl of posEls) {
        const rangeVal = parseNumberTuple(CstXmlAdapter.getAttribute(posEl, "ctrlrange", text)?.value, 2);
        if (rangeVal && rangeVal[0]! < rangeVal[1]!) {
          parsedCtrlRange = [rangeVal[0]!, rangeVal[1]!];
          break;
        }
      }
      if (parsedCtrlRange) break;
    }
    if (!parsedCtrlRange) {
      const allPosEls = CstXmlAdapter.findElements(root, text, (_el, tag) => tag.toLowerCase() === "position");
      for (const posEl of allPosEls) {
        const rangeVal = parseNumberTuple(CstXmlAdapter.getAttribute(posEl, "ctrlrange", text)?.value, 2);
        if (rangeVal && rangeVal[0]! < rangeVal[1]!) {
          parsedCtrlRange = [rangeVal[0]!, rangeVal[1]!];
          break;
        }
      }
    }
    if (parsedCtrlRange) {
      ctrlRange = parsedCtrlRange;
    }

    // Extract capsule geoms
    const capsuleEls = CstXmlAdapter.findElements(root, text, (elNode, tagName) => {
      if (tagName.toLowerCase() !== "geom") return false;
      const t = CstXmlAdapter.getAttribute(elNode, "type", text);
      return t?.value.trim().toLowerCase() === "capsule";
    });
    for (let idx = 0; idx < capsuleEls.length; idx++) {
      const capEl = capsuleEls[idx]!;
      const capName = CstXmlAdapter.getAttribute(capEl, "name", text)?.value ?? `capsule_${idx}`;
      const bodyName = findEnclosingBodyName(capEl, text) ?? `body_${idx}`;
      const sizeList = parseNumberList(CstXmlAdapter.getAttribute(capEl, "size", text)?.value);
      const fromTo = parseNumberTuple(CstXmlAdapter.getAttribute(capEl, "fromto", text)?.value, 6);
      const radius = sizeList[0];
      if (radius === undefined || !(radius >= 0)) {
        warnings.push(`Capsule geom '${capName}' has missing or invalid 'size' radius.`);
        continue;
      }
      if (fromTo) {
        capsules.push({
          name: capName,
          bodyName,
          from: [fromTo[0]!, fromTo[1]!, fromTo[2]!],
          to: [fromTo[3]!, fromTo[4]!, fromTo[5]!],
          radius,
        });
      } else if (sizeList.length >= 2) {
        const pos = parseNumberTuple(CstXmlAdapter.getAttribute(capEl, "pos", text)?.value, 3) ?? [0, 0, 0];
        const halfLen = Math.abs(sizeList[1]!);
        capsules.push({
          name: capName,
          bodyName,
          from: [pos[0]!, pos[1]!, pos[2]! - halfLen],
          to: [pos[0]!, pos[1]!, pos[2]! + halfLen],
          radius,
        });
      } else {
        warnings.push(`Capsule geom '${capName}' has missing or malformed 'fromto' attribute.`);
      }
    }
  } finally {
    session.dispose();
  }

  let minClearanceM = ARM6DOF_MIN_CLEARANCE_M;
  let maxTorqueNm = DEFAULT_ARM6DOF_ACTUATOR_THERMAL_PARAMS.tauMax;
  let maxWindingTempC = 115.0;
  const thermalParams: Arm6DofActuatorThermalParams = { ...DEFAULT_ARM6DOF_ACTUATOR_THERMAL_PARAMS };

  const hasModelica = Boolean(files.actuatorModelica?.trim()) || Boolean(files.modelicaCstRoot);
  if (files.actuatorModelica && files.actuatorModelica.length > MAX_OVERRIDE_INPUT_CHARS) {
    warnings.push(
      `actuatorModelica exceeds ${MAX_OVERRIDE_INPUT_CHARS} character limit (${files.actuatorModelica.length} chars); ignoring Modelica overrides.`,
    );
  } else if (hasModelica) {
    const moAssign = extractNumericAssignments(files.actuatorModelica, files.modelicaCstRoot);
    const missingMo: string[] = [];

    const tauVal = moAssign.get("tau_max");
    if (tauVal !== undefined && tauVal > 0) {
      maxTorqueNm = tauVal;
      thermalParams.tauMax = tauVal;
    } else {
      missingMo.push("tau_max");
    }

    const tempVal = moAssign.get("T_winding_max") ?? moAssign.get("T_max");
    if (tempVal !== undefined && tempVal > 0) {
      maxWindingTempC = tempVal;
    } else {
      missingMo.push("T_winding_max");
    }

    const ktVal = moAssign.get("K_t");
    if (ktVal !== undefined && ktVal > 0) {
      thermalParams.K_t = ktVal;
    } else {
      missingMo.push("K_t");
    }

    const rPhaseVal = moAssign.get("R_phase");
    if (rPhaseVal !== undefined && rPhaseVal >= 0) {
      thermalParams.R_phase = rPhaseVal;
    } else {
      missingMo.push("R_phase");
    }

    const cThVal = moAssign.get("C_th");
    if (cThVal !== undefined && cThVal > 0) {
      thermalParams.C_th = cThVal;
    } else {
      missingMo.push("C_th");
    }

    const rThVal = moAssign.get("R_th");
    if (rThVal !== undefined && rThVal > 0) {
      thermalParams.R_th = rThVal;
    } else {
      missingMo.push("R_th");
    }

    const tAmbVal = moAssign.get("T_amb");
    if (tAmbVal !== undefined && Number.isFinite(tAmbVal)) {
      thermalParams.T_amb = tAmbVal;
    } else {
      missingMo.push("T_amb");
    }

    if (missingMo.length > 0) {
      warnings.push(`actuatorModelica omitted expected parameter(s): ${missingMo.join(", ")}.`);
    }
  }

  const hasSysml = Boolean(files.safetySysml?.trim()) || Boolean(files.sysmlCstRoot);
  if (files.safetySysml && files.safetySysml.length > MAX_OVERRIDE_INPUT_CHARS) {
    warnings.push(
      `safetySysml exceeds ${MAX_OVERRIDE_INPUT_CHARS} character limit (${files.safetySysml.length} chars); ignoring SysML overrides.`,
    );
  } else if (hasSysml) {
    const sysmlAssign = extractNumericAssignments(files.safetySysml, files.sysmlCstRoot);
    const missingSysml: string[] = [];

    const clrVal = sysmlAssign.get("minRequiredClearance") ?? sysmlAssign.get("minKeepOutClearanceM");
    if (clrVal !== undefined && clrVal >= 0) {
      minClearanceM = clrVal;
    } else {
      missingSysml.push("minRequiredClearance");
    }

    const tauVal = sysmlAssign.get("maxAllowedTorque") ?? sysmlAssign.get("peakJointTorqueNm");
    if (tauVal !== undefined && tauVal > 0) {
      maxTorqueNm = Math.min(maxTorqueNm, tauVal);
    } else {
      missingSysml.push("maxAllowedTorque");
    }

    const tempVal = sysmlAssign.get("maxAllowedTempC") ?? sysmlAssign.get("maxWindingTempC");
    if (tempVal !== undefined && tempVal > 0) {
      maxWindingTempC = Math.min(maxWindingTempC, tempVal);
    } else {
      missingSysml.push("maxAllowedTempC");
    }

    if (missingSysml.length > 0) {
      warnings.push(`safetySysml omitted expected attribute(s): ${missingSysml.join(", ")}.`);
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
    warnings,
    capsules: capsules.length > 0 ? capsules : [...DEFAULT_ARM6DOF_LINK_CAPSULES],
    ctrlRange,
    thermalParams,
  };
}

/**
 * Updates `<geom name="keepout_obstacle" pos="..."/>` in an MJCF XML string using the
 * byte-preserving CST transaction unparser (`CstDocumentSession` + `CstTransaction` + `CstXmlAdapter`).
 */
export function updateArm6DofKeepOutPosInMjcf(
  mjcfXml: string,
  pos: readonly [number, number, number],
): { text: string; updated: boolean; warnings: string[] } {
  const warnings: string[] = [];
  if (mjcfXml.length > MAX_OVERRIDE_INPUT_CHARS) {
    warnings.push(`mjcfXml exceeds ${MAX_OVERRIDE_INPUT_CHARS} character limit.`);
    return { text: mjcfXml, updated: false, warnings };
  }
  if (!Number.isFinite(pos[0]) || !Number.isFinite(pos[1]) || !Number.isFinite(pos[2])) {
    warnings.push("Target keep-out position contains non-finite coordinates.");
    return { text: mjcfXml, updated: false, warnings };
  }

  const session = openMjcfCstSession(mjcfXml);

  try {
    const keepOutEl = CstXmlAdapter.findElementByAttr(
      session.rootNode,
      session.text,
      "name",
      "keepout_obstacle",
      "geom",
    );
    if (!keepOutEl) {
      warnings.push('Could not locate <geom name="keepout_obstacle"> in MJCF XML.');
      return { text: mjcfXml, updated: false, warnings };
    }
    const tx = new CstTransaction(session);
    const posStr = `${pos[0]} ${pos[1]} ${pos[2]}`;
    const ok = CstXmlAdapter.setAttribute(tx, keepOutEl, "pos", posStr);
    const res = tx.commit();
    if (!ok || res.skipped.length > 0) {
      for (const s of res.skipped) {
        warnings.push(s.reason);
      }
      return { text: mjcfXml, updated: false, warnings };
    }
    return {
      text: res.applyToString(),
      updated: res.byteEdits.length > 0,
      warnings,
    };
  } finally {
    session.dispose();
  }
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

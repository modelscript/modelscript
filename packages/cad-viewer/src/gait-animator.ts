// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * 3D Full-Body Gait & Coupled Exercise Physiology Animation Driver.
 *
 * Bridges OpenSim forward kinematics (`isb_opensim` frame) and muscle activation/length
 * states into right-handed Three.js bone transforms, constant-volume muscle belly bulging,
 * and speed-coupled cardio-respiratory parameters for `simulatePulsatileCardioRespiratory`.
 */

import type { Vec3 } from "@modelscript/cad";
import type { PulsatileSimOptions } from "./anatomy-animator";
import { getAnatomicalFrameMatrix4, mapPhysiologyTelemetryToColor, transformAnatomicalPoint } from "./anatomy-atlas";
import type { AnimationBinding } from "./animation-controller";

export interface GaitBonePoseInput {
  readonly bodyName: string;
  readonly positionOsimM: Vec3;
  readonly rotationOsim3x3: readonly number[];
}

export interface GaitMuscleStateInput {
  readonly muscleName: string;
  readonly activation: number;
  readonly lengthRatio: number;
}

export interface ThreeBoneTransform {
  readonly bodyName: string;
  readonly fmaId?: string | undefined;
  readonly positionThreeM: Vec3;
  readonly rotationThree3x3: readonly number[];
  readonly quaternionThree: readonly [number, number, number, number];
}

export interface ThreeMuscleVisualState {
  readonly muscleName: string;
  readonly fmaId?: string | undefined;
  readonly activation: number;
  readonly lengthRatio: number;
  readonly radialBulgeScale: number;
  readonly colorRgb: Vec3;
  readonly colorHex: string;
}

export interface GaitVisualFrame {
  readonly bones: Record<string, ThreeBoneTransform>;
  readonly muscles: Record<string, ThreeMuscleVisualState>;
}

const BODY_FMA_MAP: Readonly<Record<string, string>> = {
  pelvis: "FMA:9578",
  torso: "FMA:13478",
  femur_r: "FMA:24474",
  femur_l: "FMA:24474",
  tibia_r: "FMA:24476",
  tibia_l: "FMA:24476",
  humerus_r: "FMA:13303",
  humerus_l: "FMA:13303",
};

const MUSCLE_FMA_MAP: Readonly<Record<string, string>> = {
  rect_fem_r: "FMA:22428",
  rect_fem_l: "FMA:22428",
  bicep_fem_lh_r: "FMA:43875",
  bicep_fem_lh_l: "FMA:43875",
  gastroc_r: "FMA:22541",
  gastroc_l: "FMA:22541",
};

function mul3x3(A: readonly number[], B: readonly number[]): number[] {
  return [
    A[0]! * B[0]! + A[1]! * B[3]! + A[2]! * B[6]!,
    A[0]! * B[1]! + A[1]! * B[4]! + A[2]! * B[7]!,
    A[0]! * B[2]! + A[1]! * B[5]! + A[2]! * B[8]!,
    A[3]! * B[0]! + A[4]! * B[3]! + A[5]! * B[6]!,
    A[3]! * B[1]! + A[4]! * B[4]! + A[5]! * B[7]!,
    A[3]! * B[2]! + A[4]! * B[5]! + A[5]! * B[8]!,
    A[6]! * B[0]! + A[7]! * B[3]! + A[8]! * B[6]!,
    A[6]! * B[1]! + A[7]! * B[4]! + A[8]! * B[7]!,
    A[6]! * B[2]! + A[7]! * B[5]! + A[8]! * B[8]!,
  ];
}

/**
 * Converts a row-major 3x3 proper rotation matrix into a normalized `[x, y, z, w]` quaternion.
 */
export function rotationMatrix3ToQuaternion(R: readonly number[]): [number, number, number, number] {
  const m00 = R[0] ?? 1;
  const m01 = R[1] ?? 0;
  const m02 = R[2] ?? 0;
  const m10 = R[3] ?? 0;
  const m11 = R[4] ?? 1;
  const m12 = R[5] ?? 0;
  const m20 = R[6] ?? 0;
  const m21 = R[7] ?? 0;
  const m22 = R[8] ?? 1;

  const trace = m00 + m11 + m22;
  let x: number;
  let y: number;
  let z: number;
  let w: number;

  if (trace > 0) {
    const s = Math.sqrt(trace + 1.0) * 2.0;
    w = 0.25 * s;
    x = (m21 - m12) / s;
    y = (m02 - m20) / s;
    z = (m10 - m01) / s;
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1.0 + m00 - m11 - m22) * 2.0;
    w = (m21 - m12) / s;
    x = 0.25 * s;
    y = (m01 + m10) / s;
    z = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = Math.sqrt(1.0 + m11 - m00 - m22) * 2.0;
    w = (m02 - m20) / s;
    x = (m01 + m10) / s;
    y = 0.25 * s;
    z = (m12 + m21) / s;
  } else {
    const s = Math.sqrt(1.0 + m22 - m00 - m11) * 2.0;
    w = (m10 - m01) / s;
    x = (m02 + m20) / s;
    y = (m12 + m21) / s;
    z = 0.25 * s;
  }

  const norm = Math.hypot(x, y, z, w) || 1.0;
  return [x / norm, y / norm, z / norm, w / norm];
}

// Column-major 4x4 from isb_opensim -> threejs converted into row-major 3x3 Q and Q^T
const OSIM_TO_THREE_COL = getAnatomicalFrameMatrix4("isb_opensim", "threejs");
const Q_OSIM_TO_THREE: readonly number[] = [
  OSIM_TO_THREE_COL[0]!,
  OSIM_TO_THREE_COL[4]!,
  OSIM_TO_THREE_COL[8]!,
  OSIM_TO_THREE_COL[1]!,
  OSIM_TO_THREE_COL[5]!,
  OSIM_TO_THREE_COL[9]!,
  OSIM_TO_THREE_COL[2]!,
  OSIM_TO_THREE_COL[6]!,
  OSIM_TO_THREE_COL[10]!,
];
const Q_TRANSPOSE: readonly number[] = [
  Q_OSIM_TO_THREE[0]!,
  Q_OSIM_TO_THREE[3]!,
  Q_OSIM_TO_THREE[6]!,
  Q_OSIM_TO_THREE[1]!,
  Q_OSIM_TO_THREE[4]!,
  Q_OSIM_TO_THREE[7]!,
  Q_OSIM_TO_THREE[2]!,
  Q_OSIM_TO_THREE[5]!,
  Q_OSIM_TO_THREE[8]!,
];

/**
 * Converts OpenSim 3D body transforms (`isb_opensim` frame) and muscle states into
 * Three.js world transforms (`threejs` frame), constant-volume radial belly bulge scales,
 * and activation telemetry colors.
 */
export function convertOsimPoseToThree(
  boneInputs: readonly GaitBonePoseInput[],
  muscleInputs: readonly GaitMuscleStateInput[] = [],
): GaitVisualFrame {
  const bones: Record<string, ThreeBoneTransform> = {};
  for (const b of boneInputs) {
    const positionThreeM = transformAnatomicalPoint(b.positionOsimM, "isb_opensim", "threejs");
    const rotationThree3x3 = mul3x3(Q_OSIM_TO_THREE, mul3x3(b.rotationOsim3x3, Q_TRANSPOSE));
    const quaternionThree = rotationMatrix3ToQuaternion(rotationThree3x3);
    const fmaId = BODY_FMA_MAP[b.bodyName];
    bones[b.bodyName] = {
      bodyName: b.bodyName,
      ...(fmaId ? { fmaId } : {}),
      positionThreeM,
      rotationThree3x3,
      quaternionThree,
    };
  }

  const muscles: Record<string, ThreeMuscleVisualState> = {};
  for (const m of muscleInputs) {
    const act = Math.max(0.01, Math.min(1.0, m.activation));
    const clampedRatio = Math.max(0.65, Math.min(1.35, m.lengthRatio));
    // Constant-volume cylinder belly conservation (r ~ 1/sqrt(L)) + active stiffening bulge
    const radialBulgeScale = (1.0 / Math.sqrt(clampedRatio)) * (1.0 + 0.08 * act);
    const color = mapPhysiologyTelemetryToColor("muscle_activation", act);
    const fmaId = MUSCLE_FMA_MAP[m.muscleName];
    muscles[m.muscleName] = {
      muscleName: m.muscleName,
      ...(fmaId ? { fmaId } : {}),
      activation: act,
      lengthRatio: m.lengthRatio,
      radialBulgeScale,
      colorRgb: color.rgb,
      colorHex: color.hex,
    };
  }

  return { bones, muscles };
}

/**
 * Computes exercise-coupled cardio-respiratory parameters for `simulatePulsatileCardioRespiratory`
 * from walking speed (`m/s`) and body mass (`kg`).
 */
export function buildCoupledWalkingPhysiologyOptions(
  speedMps: number,
  opts?: {
    readonly bodyMassKg?: number | undefined;
    readonly durationSec?: number | undefined;
    readonly dtSec?: number | undefined;
  },
): PulsatileSimOptions {
  const v = Math.max(0, speedMps);
  const m = Math.max(20, opts?.bodyMassKg ?? 72.0);
  const metabolicWatts = v > 0.01 ? m * (1.5 + 1.55 * v * v) : m * 1.25;
  const extraMet = Math.max(0, metabolicWatts - m * 1.25) / m;

  const heartRateBpm = Math.max(65, Math.min(185, 68 + 14.5 * extraMet));
  const respiratoryRateBpm = Math.max(12, Math.min(42, 13 + 3.2 * extraMet));
  // Exercise vasodilation lowers systemic vascular resistance and raises left-atrial filling pressure
  const rSys = Math.max(0.45, 1.09 / (1.0 + 0.14 * extraMet));
  const pLaMmhg = Math.min(12.0, 7.8 + 0.45 * extraMet);

  return {
    durationSec: opts?.durationSec ?? 4.0,
    dtSec: opts?.dtSec ?? 0.002,
    heartRateBpm,
    respiratoryRateBpm,
    rSys,
    pLaMmhg,
  };
}

/**
 * Emits `AnimationBinding[]` for `AnimationController` targeting each skeletal body name.
 */
export function buildGaitAnimationBindings(bodyNames: readonly string[]): AnimationBinding[] {
  return bodyNames.map((bodyName) => ({
    componentName: bodyName,
    bindings: [
      { property: "position", index: 0, variable: `${bodyName}.pos_x` },
      { property: "position", index: 1, variable: `${bodyName}.pos_y` },
      { property: "position", index: 2, variable: `${bodyName}.pos_z` },
      { property: "rotation", index: 0, variable: `${bodyName}.rot_x` },
      { property: "rotation", index: 1, variable: `${bodyName}.rot_y` },
      { property: "rotation", index: 2, variable: `${bodyName}.rot_z` },
    ],
  }));
}

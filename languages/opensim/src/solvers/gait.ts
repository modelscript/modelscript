// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/opensim — Normative Full-Body Human Gait Generator,
 * Metabolic Power Estimator, and 3D Viewer Pose Bridge.
 */

import type { MotData } from "../parser/motion-files.js";
import type { OpenSimDocument } from "../types.js";
import { computeMuscleTendonLength, computeOpenSimForwardKinematics, type Mat3 } from "./multibody.js";

export interface GaitGeneratorOptions {
  readonly speedMps?: number | undefined;
  readonly cadenceStepsPerMin?: number | undefined;
  readonly durationSec?: number | undefined;
  readonly dtSec?: number | undefined;
  readonly inDegrees?: boolean | undefined;
}

export interface GaitMetabolicEstimate {
  readonly speedMps: number;
  readonly bodyMassKg: number;
  readonly metabolicWatts: number;
  readonly vo2LPerMin: number;
  readonly targetHeartRateBpm: number;
  readonly targetRespRateBpm: number;
}

export interface OpenSimViewerBodyPose {
  readonly bodyName: string;
  readonly positionOsimM: [number, number, number];
  readonly rotationOsim3x3: Mat3;
}

export interface OpenSimViewerMuscleState {
  readonly muscleName: string;
  readonly activation: number;
  readonly lengthRatio: number;
}

function wrapPhaseDiff(phi: number, center: number): number {
  let d = (((phi - center) % 1) + 1) % 1;
  if (d > 0.5) d -= 1.0;
  return d;
}

function gauss(phi: number, center: number, width: number): number {
  const d = wrapPhaseDiff(phi, center) / width;
  return Math.exp(-d * d);
}

/**
 * Synthesizes a Winter/Perry normative full-body human walking `.mot` trajectory
 * covering pelvis 3D progression, bilateral hip/knee/ankle cycles, lumbar posture,
 * and counter-phase arm swing.
 */
export function generateNormativeGaitMot(opts?: GaitGeneratorOptions): MotData {
  const speed = Math.max(0.0, opts?.speedMps ?? 1.25);
  const cadence = Math.max(40, opts?.cadenceStepsPerMin ?? 112);
  const duration = Math.max(0.1, opts?.durationSec ?? 2.0);
  const dt = Math.max(0.002, opts?.dtSec ?? 0.02);
  const inDegrees = opts?.inDegrees ?? false;
  const radToOut = inDegrees ? 180.0 / Math.PI : 1.0;

  // 1 stride = 2 steps -> stride frequency = cadence / 120 Hz
  const strideHz = speed > 0.01 ? cadence / 120.0 : 0.0;
  const ampScale = speed > 0.01 ? Math.max(0.4, Math.min(1.3, speed / 1.25)) : 0.0;

  const columnHeaders = [
    "pelvis_tx",
    "pelvis_ty",
    "pelvis_tilt",
    "pelvis_list",
    "pelvis_rotation",
    "hip_flexion_r",
    "knee_angle_r",
    "ankle_angle_r",
    "hip_flexion_l",
    "knee_angle_l",
    "ankle_angle_l",
    "lumbar_extension",
    "arm_flex_r",
    "elbow_flex_r",
    "arm_flex_l",
    "elbow_flex_l",
  ];

  const columns: Record<string, number[]> = {};
  for (const h of columnHeaders) columns[h] = [];
  const time: number[] = [];

  const steps = Math.max(1, Math.round(duration / dt));
  for (let s = 0; s <= steps; s++) {
    const t = Number((s * dt).toFixed(6));
    time.push(t);

    const phiR = (t * strideHz) % 1.0;
    const phiL = (phiR + 0.5) % 1.0;

    const evalLeg = (phi: number) => {
      const hip = ampScale * (0.14 + 0.36 * Math.cos(2 * Math.PI * phi) + 0.04 * Math.sin(4 * Math.PI * phi));
      const knee = ampScale * (-0.04 - 0.22 * gauss(phi, 0.14, 0.08) - 1.0 * gauss(phi, 0.72, 0.11));
      const ankle =
        ampScale *
        (-0.02 - 0.1 * gauss(phi, 0.08, 0.06) + 0.22 * gauss(phi, 0.42, 0.12) - 0.28 * gauss(phi, 0.62, 0.07));
      return { hip, knee, ankle };
    };

    const legR = evalLeg(phiR);
    const legL = evalLeg(phiL);

    columns["pelvis_tx"]!.push(speed * t);
    columns["pelvis_ty"]!.push(0.95 + ampScale * 0.024 * Math.sin(4 * Math.PI * phiR - Math.PI * 0.5));
    columns["pelvis_tilt"]!.push((-0.05 + ampScale * 0.02 * Math.cos(4 * Math.PI * phiR)) * radToOut);
    columns["pelvis_list"]!.push(ampScale * 0.05 * Math.sin(2 * Math.PI * phiR) * radToOut);
    columns["pelvis_rotation"]!.push(-ampScale * 0.08 * Math.cos(2 * Math.PI * phiR) * radToOut);

    columns["hip_flexion_r"]!.push(legR.hip * radToOut);
    columns["knee_angle_r"]!.push(legR.knee * radToOut);
    columns["ankle_angle_r"]!.push(legR.ankle * radToOut);

    columns["hip_flexion_l"]!.push(legL.hip * radToOut);
    columns["knee_angle_l"]!.push(legL.knee * radToOut);
    columns["ankle_angle_l"]!.push(legL.ankle * radToOut);

    columns["lumbar_extension"]!.push((-0.04 - ampScale * 0.02 * Math.cos(4 * Math.PI * phiR)) * radToOut);

    // Counter-phase arm swing opposite to ipsilateral hip flexion
    columns["arm_flex_r"]!.push(-ampScale * 0.28 * Math.cos(2 * Math.PI * phiR) * radToOut);
    columns["elbow_flex_r"]!.push((0.35 + ampScale * 0.15 * (0.5 - 0.5 * Math.cos(2 * Math.PI * phiR))) * radToOut);
    columns["arm_flex_l"]!.push(-ampScale * 0.28 * Math.cos(2 * Math.PI * phiL) * radToOut);
    columns["elbow_flex_l"]!.push((0.35 + ampScale * 0.15 * (0.5 - 0.5 * Math.cos(2 * Math.PI * phiL))) * radToOut);
  }

  return {
    name: "normative_human_gait",
    nRows: time.length,
    nColumns: columnHeaders.length + 1,
    inDegrees,
    columnHeaders,
    time,
    columns,
  };
}

/**
 * Estimates whole-body walking metabolic power, oxygen consumption (`VO2`),
 * and target steady-state heart & respiratory rates for cardio-respiratory coupling.
 */
export function estimateGaitMetabolicPower(speedMps: number, bodyMassKg = 72.0): GaitMetabolicEstimate {
  const v = Math.max(0, speedMps);
  const m = Math.max(20, bodyMassKg);
  // Basal ~1.25 W/kg; walking incremental cost ~ 0.25 W/kg baseline + 1.55 * v^2 W/kg
  const metabolicWatts = v > 0.01 ? m * (1.5 + 1.55 * v * v) : m * 1.25;
  // ~20.9 kJ per liter of O2 -> L/min = (W * 60) / 20900
  const vo2LPerMin = (metabolicWatts * 60.0) / 20900.0;

  const extraMet = Math.max(0, metabolicWatts - m * 1.25) / m; // excess W/kg
  const targetHeartRateBpm = Math.max(65, Math.min(185, 68 + 14.5 * extraMet));
  const targetRespRateBpm = Math.max(12, Math.min(42, 13 + 3.2 * extraMet));

  return {
    speedMps: v,
    bodyMassKg: m,
    metabolicWatts,
    vo2LPerMin,
    targetHeartRateBpm,
    targetRespRateBpm,
  };
}

/**
 * Evaluates full-body 3D OpenSim forward kinematics and muscle-tendon length ratios
 * for rendering in `@modelscript/cad-viewer`.
 */
export function evaluateOpenSimPoseForViewer(
  doc: OpenSimDocument,
  qByCoord: ReadonlyMap<string, number> | Record<string, number>,
  activations?: Record<string, number>,
): { bodies: OpenSimViewerBodyPose[]; muscles: OpenSimViewerMuscleState[] } {
  const transforms = computeOpenSimForwardKinematics(doc, qByCoord);
  const bodies: OpenSimViewerBodyPose[] = doc.bodies.map((b) => {
    const tf = transforms.get(b.name) ?? { position: [0, 0, 0], rotation: [1, 0, 0, 0, 1, 0, 0, 0, 1] as Mat3 };
    return {
      bodyName: b.name,
      positionOsimM: tf.position,
      rotationOsim3x3: tf.rotation,
    };
  });

  const muscles: OpenSimViewerMuscleState[] = doc.muscles.map((m) => {
    const lNominal =
      Math.max(1e-4, m.optimalFiberLength) * Math.cos(m.pennationAngleAtOptimal) + Math.max(0, m.tendonSlackLength);
    const lCurrent = computeMuscleTendonLength(doc, m, qByCoord);
    return {
      muscleName: m.name,
      activation: Math.max(0.01, Math.min(1.0, activations?.[m.name] ?? 0.05)),
      lengthRatio: lNominal > 1e-6 ? lCurrent / lNominal : 1.0,
    };
  });

  return { bodies, muscles };
}

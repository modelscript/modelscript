// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * 3D MuJoCo-WASM & Space-Anchored Rollout Adapter for `@modelscript/cad-viewer`.
 *
 * Bridges MuJoCo Z-up physics poses, multi-corner rollouts, and `SpaceKeepOutZone`
 * safety barriers into Three.js Y-up transforms, `AnimationController` bindings,
 * `EnsembleGhostAssembly`, `BarrierShellOverlay`, and `DynamicClearanceVector`.
 */

import type {
  BarrierCertificateShellSpec,
  CounterexampleWitnessState,
  DynamicClearanceVectorEntry,
  ReachabilityTubeSegment,
  SpatialPinDiagnostic,
  Verification3DOverlayPayload,
} from "@modelscript/cad";
import {
  runMujocoRollout,
  type GhostPoseSample,
  type MujocoRolloutConfig,
  type MujocoRolloutResult,
  type SpaceAnchorManifest,
  type SpaceKeepOutZone,
} from "@modelscript/simulate";
import type { AnimationBinding } from "./animation-controller";

export interface ThreeMujocoPose {
  position: [number, number, number];
  /** Three.js quaternion [x, y, z, w] */
  quaternion: [number, number, number, number];
}

/**
 * Converts MuJoCo Z-up `[x, y, z]` + `[w, x, y, z]` quaternion into Three.js Y-up
 * `[x, z, -y]` + `[qx, qz, -qy, qw]`, with optional world anchor offset (in MuJoCo Z-up meters).
 */
export function convertMujocoPoseToThree(
  pos: readonly [number, number, number],
  quatWxyz: readonly [number, number, number, number],
  anchorOffset?: readonly [number, number, number],
): ThreeMujocoPose {
  const mx = pos[0] + (anchorOffset?.[0] ?? 0);
  const my = pos[1] + (anchorOffset?.[1] ?? 0);
  const mz = pos[2] + (anchorOffset?.[2] ?? 0);

  const qw = quatWxyz[0];
  const qx = quatWxyz[1];
  const qy = quatWxyz[2];
  const qz = quatWxyz[3];
  const tx = qx + 0;
  const ty = qz + 0;
  const tz = -qy + 0;
  const tw = qw + 0;
  const len = Math.hypot(tx, ty, tz, tw) || 1;

  return {
    position: [mx + 0, mz + 0, -my + 0],
    quaternion: [tx / len + 0, ty / len + 0, tz / len + 0, tw / len + 0],
  };
}

/**
 * Emits `AnimationBinding[]` compatible with `AnimationController` and `EnsembleGhostAssembly`
 * for each MuJoCo body name.
 */
export function buildMujocoAnimationBindings(bodyNames: readonly string[]): AnimationBinding[] {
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

export interface MujocoGhostCornerInput {
  label: string;
  paramValues?: Record<string, number> | undefined;
  isCounterexample?: boolean | undefined;
  rollout: MujocoRolloutResult;
}

/**
 * Converts multi-corner MuJoCo rollouts into `GhostPoseSample[]` for `EnsembleGhostAssembly`.
 * Maps base coordinates into Three.js Y-up `(x, z, -y)` aligned with `rollout.states`.
 */
export function buildMujocoGhostSamples(cornerRollouts: readonly MujocoGhostCornerInput[]): GhostPoseSample[] {
  return cornerRollouts.map((entry) => {
    const r = entry.rollout;
    const xIdx = r.states.indexOf("base.x");
    const yIdx = r.states.indexOf("base.y");
    const zIdx = r.states.indexOf("base.z");

    const y = r.y.map((row) => {
      const next = [...row];
      if (xIdx >= 0 && yIdx >= 0 && zIdx >= 0) {
        const mx = row[xIdx] ?? 0;
        const my = row[yIdx] ?? 0;
        const mz = row[zIdx] ?? 0;
        next[xIdx] = mx;
        next[yIdx] = mz;
        next[zIdx] = -my;
      }
      return next;
    });

    return {
      label: entry.label,
      paramValues: entry.paramValues ?? {},
      isCounterexample: entry.isCounterexample,
      t: [...r.t],
      y,
    };
  });
}

function buildBoxShellGeometry(
  minM: readonly [number, number, number],
  maxM: readonly [number, number, number],
): { vertices: number[]; indices: number[]; normals: number[] } {
  // Convert MuJoCo Z-up [min, max] to Three.js Y-up [min, max]: (x, z, -y)
  const x0 = Math.min(minM[0], maxM[0]);
  const x1 = Math.max(minM[0], maxM[0]);
  const y0 = Math.min(minM[2], maxM[2]);
  const y1 = Math.max(minM[2], maxM[2]);
  const z0 = Math.min(-maxM[1], -minM[1]);
  const z1 = Math.max(-maxM[1], -minM[1]);

  // 24 vertices (4 per face) with crisp face normals
  const faces: Array<{ corners: [number, number, number][]; normal: [number, number, number] }> = [
    {
      normal: [0, 0, 1],
      corners: [
        [x0, y0, z1],
        [x1, y0, z1],
        [x1, y1, z1],
        [x0, y1, z1],
      ],
    },
    {
      normal: [0, 0, -1],
      corners: [
        [x1, y0, z0],
        [x0, y0, z0],
        [x0, y1, z0],
        [x1, y1, z0],
      ],
    },
    {
      normal: [1, 0, 0],
      corners: [
        [x1, y0, z1],
        [x1, y0, z0],
        [x1, y1, z0],
        [x1, y1, z1],
      ],
    },
    {
      normal: [-1, 0, 0],
      corners: [
        [x0, y0, z0],
        [x0, y0, z1],
        [x0, y1, z1],
        [x0, y1, z0],
      ],
    },
    {
      normal: [0, 1, 0],
      corners: [
        [x0, y1, z1],
        [x1, y1, z1],
        [x1, y1, z0],
        [x0, y1, z0],
      ],
    },
    {
      normal: [0, -1, 0],
      corners: [
        [x0, y0, z0],
        [x1, y0, z0],
        [x1, y0, z1],
        [x0, y0, z1],
      ],
    },
  ];

  const vertices: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  for (let f = 0; f < faces.length; f++) {
    const face = faces[f]!;
    const base = f * 4;
    for (const c of face.corners) {
      vertices.push(c[0], c[1], c[2]);
      normals.push(face.normal[0], face.normal[1], face.normal[2]);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  return { vertices, indices, normals };
}

/**
 * Generates Three.js Y-up triangulated barrier shells from `SpaceKeepOutZone[]`
 * for direct rendering via `BarrierShellOverlay`.
 */
export function buildSpaceKeepOutBarrierShells(
  keepOutZones: readonly SpaceKeepOutZone[] | undefined,
): BarrierCertificateShellSpec[] {
  if (!keepOutZones || keepOutZones.length === 0) return [];
  return keepOutZones.map((zone) => {
    const geom = buildBoxShellGeometry(zone.box[0], zone.box[1]);
    return {
      id: zone.id,
      label: zone.label ?? zone.id,
      vertices: geom.vertices,
      indices: geom.indices,
      normals: geom.normals,
      color: "#ef4444",
      opacity: 0.24,
    };
  });
}

/**
 * Converts `MujocoRolloutResult.clearanceHistory` from MuJoCo Z-up into
 * Three.js Y-up `DynamicClearanceVectorEntry[]` for `DynamicClearanceVector`.
 */
export function extractMujocoClearanceHistory(rollout: MujocoRolloutResult): DynamicClearanceVectorEntry[] {
  return rollout.clearanceHistory.map((sample) => ({
    id: sample.id,
    time: sample.time,
    partA: sample.partA,
    partB: sample.partB,
    pointA: [sample.pointA[0], sample.pointA[2], -sample.pointA[1]],
    pointB: [sample.pointB[0], sample.pointB[2], -sample.pointB[1]],
    distance: sample.distance,
    requiredClearance: sample.requiredClearance,
    isViolation: sample.isViolation,
  }));
}

/**
 * Browser-safe helper wrapping `runMujocoRollout` for interactive 3D viewport replay.
 */
export async function runLocalMujocoRollout(config: MujocoRolloutConfig): Promise<MujocoRolloutResult> {
  return runMujocoRollout(config);
}

/**
 * Converts a `MujocoRolloutResult` (and optional `SpaceAnchorManifest` + multi-corner
 * rollouts) into the unified `Verification3DOverlayPayload` consumed by `CadViewer`.
 */
export function toMujocoVerification3DOverlay(
  rollout: MujocoRolloutResult,
  anchor?: SpaceAnchorManifest,
  cornerRollouts?: readonly MujocoGhostCornerInput[],
): Verification3DOverlayPayload {
  const clearanceHistory = extractMujocoClearanceHistory(rollout);
  const barrierShells = buildSpaceKeepOutBarrierShells(anchor?.anchors.keepOutZones);

  const counterexamples: CounterexampleWitnessState[] = [];
  const spatialPins: SpatialPinDiagnostic[] = [];

  // Build trunk reachability flowpipe in Three.js Y-up coordinates
  const trunkFlowpipe: ReachabilityTubeSegment[] = [];
  let worstMargin = Number.POSITIVE_INFINITY;
  let worstCaseTime: number | undefined;

  const corners = cornerRollouts ?? [];
  for (let i = 0; i < rollout.t.length; i++) {
    const time = rollout.t[i]!;
    const rootPose = rollout.bodyPoses[i]?.[0];
    const centerThree: [number, number, number] = rootPose
      ? [rootPose.pos[0] + 0, rootPose.pos[2] + 0, -rootPose.pos[1] + 0]
      : [0, 0, 0];

    let rx = 0.05;
    let ry = 0.05;
    let rz = 0.05;
    for (const c of corners) {
      const cPose = c.rollout.bodyPoses[i]?.[0];
      if (cPose) {
        rx = Math.max(rx, Math.abs(cPose.pos[0] - (rootPose?.pos[0] ?? 0)) + 0.04);
        ry = Math.max(ry, Math.abs(cPose.pos[2] - (rootPose?.pos[2] ?? 0)) + 0.04);
        rz = Math.max(rz, Math.abs(-cPose.pos[1] - -(rootPose?.pos[1] ?? 0)) + 0.04);
      }
    }

    const clr = rollout.clearanceHistory[i];
    const margin = clr ? clr.distance - clr.requiredClearance : 0.25;
    if (margin < worstMargin) {
      worstMargin = margin;
      worstCaseTime = time;
    }

    trunkFlowpipe.push({
      time,
      center: centerThree,
      radii: [rx, ry, rz],
      robustness: margin,
    });
  }

  let firstViolation: (typeof clearanceHistory)[number] | undefined;
  for (const c of clearanceHistory) {
    if (c.isViolation) {
      firstViolation = c;
      break;
    }
  }

  if (firstViolation) {
    counterexamples.push({
      time: firstViolation.time,
      contractId: firstViolation.partB,
      metricName: "keepout_clearance_m",
      threshold: firstViolation.requiredClearance,
      actualValue: firstViolation.distance,
      operator: ">=",
      witnessVector: firstViolation.pointB,
      focusPoint: firstViolation.pointA,
    });
    spatialPins.push({
      id: `pin-violation-${firstViolation.id}`,
      position: firstViolation.pointA,
      label: `Keep-Out Violation (${firstViolation.distance.toFixed(3)}m < ${firstViolation.requiredClearance}m)`,
      severity: "error",
      contractId: firstViolation.partB,
    });
  }

  if (anchor?.anchors.goalZone) {
    const gz = anchor.anchors.goalZone;
    spatialPins.push({
      id: `pin-goal-${gz.id ?? "goal"}`,
      position: [gz.pos[0] + 0, gz.pos[2] + 0, -gz.pos[1] + 0],
      label: `Goal: ${gz.id ?? "target"}`,
      severity: "info",
    });
  }

  const isCertifiedSafe = counterexamples.length === 0;
  const resolvedWorstMargin = Number.isFinite(worstMargin) ? Number(worstMargin.toFixed(4)) : 0;

  return {
    version: 1,
    isCertifiedSafe,
    verdict: isCertifiedSafe ? "passed" : "violated",
    summary: isCertifiedSafe
      ? `MuJoCo rollout verified (${rollout.t.length} steps, min clearance ${Math.min(999, rollout.minKeepOutDistanceM).toFixed(3)}m)`
      : `Keep-out violation at t=${firstViolation!.time.toFixed(3)}s (${firstViolation!.partA} vs ${firstViolation!.partB})`,
    worstMargin: resolvedWorstMargin,
    worstCaseTime,
    flowpipes: trunkFlowpipe.length > 0 ? { trunk: trunkFlowpipe } : undefined,
    clearanceHistory: clearanceHistory.length > 0 ? clearanceHistory : undefined,
    barrierShells: barrierShells.length > 0 ? barrierShells : undefined,
    counterexamples: counterexamples.length > 0 ? counterexamples : undefined,
    spatialPins: spatialPins.length > 0 ? spatialPins : undefined,
  };
}

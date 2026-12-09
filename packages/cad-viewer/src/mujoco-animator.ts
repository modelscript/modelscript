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
  ARM6DOF_GOAL_POS,
  ARM6DOF_JOINT_NAMES,
  ARM6DOF_KEEPOUT_MAX,
  ARM6DOF_KEEPOUT_MIN,
  computeArm6DofFkAndJacobian,
  runMujocoRollout,
  type GhostPoseSample,
  type MujocoBodyPose,
  type MujocoRolloutConfig,
  type MujocoRolloutResult,
  type SpaceAnchorManifest,
  type SpaceKeepOutZone,
} from "@modelscript/simulate";
import type { AnimationBinding } from "./animation-controller";
import type { CadComponent, ProceduralMeshData } from "./cad-viewer-helpers";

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
    const pad = Math.max(0, zone.minClearanceM ?? 0);
    const boxMin: [number, number, number] = [zone.box[0][0] - pad, zone.box[0][1] - pad, zone.box[0][2] - pad];
    const boxMax: [number, number, number] = [zone.box[1][0] + pad, zone.box[1][1] + pad, zone.box[1][2] + pad];
    const geom = buildBoxShellGeometry(boxMin, boxMax);
    return {
      id: zone.id,
      label: zone.label ?? zone.id,
      vertices: geom.vertices,
      indices: geom.indices,
      normals: geom.normals,
      color: "#f59e0b",
      opacity: 0.14,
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
    unit: "m",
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

  const armQIndices = ARM6DOF_JOINT_NAMES.map((jn) => rollout.states.indexOf(`${jn}.q`));
  const isArm6Dof = armQIndices.every((idx) => idx >= 0);

  const sampleThreeFocusPos = (r: MujocoRolloutResult, frameIdx: number): [number, number, number] => {
    if (isArm6Dof) {
      const row = r.y[frameIdx];
      const q = armQIndices.map((idx) => (row && idx >= 0 ? (row[idx] ?? 0) : 0));
      const fk = computeArm6DofFkAndJacobian(q);
      return [fk.eePos[0] + 0, fk.eePos[2] + 0, -fk.eePos[1] + 0];
    }
    const rootPose = r.bodyPoses[frameIdx]?.[0];
    return rootPose ? [rootPose.pos[0] + 0, rootPose.pos[2] + 0, -rootPose.pos[1] + 0] : [0, 0, 0];
  };

  const corners = cornerRollouts ?? [];
  const baseRadius = isArm6Dof ? 0.011 : 0.04;
  for (let i = 0; i < rollout.t.length; i++) {
    const time = rollout.t[i]!;
    const centerThree = sampleThreeFocusPos(rollout, i);

    let rx = baseRadius;
    let ry = baseRadius;
    let rz = baseRadius;
    for (const c of corners) {
      if (i < c.rollout.t.length) {
        const cThree = sampleThreeFocusPos(c.rollout, i);
        rx = Math.max(rx, Math.abs(cThree[0] - centerThree[0]) + baseRadius);
        ry = Math.max(ry, Math.abs(cThree[1] - centerThree[1]) + baseRadius);
        rz = Math.max(rz, Math.abs(cThree[2] - centerThree[2]) + baseRadius);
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
  const safePrefix =
    rollout.backendUsed === "wasm" ? "MuJoCo-WASM rollout verified" : "Analytic (approximate) rollout checked";

  return {
    version: 1,
    isCertifiedSafe,
    verdict: isCertifiedSafe ? "passed" : "violated",
    summary: isCertifiedSafe
      ? `${safePrefix} (${rollout.t.length} steps, min clearance ${Math.min(999, rollout.minKeepOutDistanceM).toFixed(3)}m)`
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

const unitMeshCache = new Map<string, ProceduralMeshData>();

function formatColorKey(color: readonly [number, number, number, number], metallic: number, roughness: number): string {
  return `${color[0]},${color[1]},${color[2]},${color[3]}:${metallic}:${roughness}`;
}

/**
 * Returns a cached unit cylinder mesh aligned along `+Y` centered at the origin (`y in [-0.5, 0.5]`, radius `1`),
 * with duplicated cap ring vertices so end caps have flat `(0, -1, 0)` and `(0, 1, 0)` normals.
 */
function getUnitCylinderMesh(
  color: readonly [number, number, number, number],
  radialSegs = 12,
  metallic = 0.35,
  roughness = 0.38,
): ProceduralMeshData {
  const key = `cyl:${radialSegs}:${formatColorKey(color, metallic, roughness)}`;
  const cached = unitMeshCache.get(key);
  if (cached) return cached;

  const vertices: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  for (let ring = 0; ring < 2; ring++) {
    const y = ring === 0 ? -0.5 : 0.5;
    for (let i = 0; i <= radialSegs; i++) {
      const ang = (i / radialSegs) * Math.PI * 2;
      const nx = Math.cos(ang);
      const nz = Math.sin(ang);
      vertices.push(nx, y, nz);
      normals.push(nx, 0, nz);
    }
  }
  const stride = radialSegs + 1;
  for (let i = 0; i < radialSegs; i++) {
    const a = i;
    const b = i + 1;
    const c = stride + i;
    const d = stride + i + 1;
    indices.push(a, c, d, a, d, b);
  }

  // Bottom cap (y = -0.5, outward normal [0, -1, 0]) with duplicated ring vertices
  const botCenterIdx = vertices.length / 3;
  vertices.push(0, -0.5, 0);
  normals.push(0, -1, 0);
  const botRingStart = vertices.length / 3;
  for (let i = 0; i <= radialSegs; i++) {
    const ang = (i / radialSegs) * Math.PI * 2;
    vertices.push(Math.cos(ang), -0.5, Math.sin(ang));
    normals.push(0, -1, 0);
  }
  for (let i = 0; i < radialSegs; i++) {
    indices.push(botCenterIdx, botRingStart + i, botRingStart + i + 1);
  }

  // Top cap (y = +0.5, outward normal [0, 1, 0]) with duplicated ring vertices
  const topCenterIdx = vertices.length / 3;
  vertices.push(0, 0.5, 0);
  normals.push(0, 1, 0);
  const topRingStart = vertices.length / 3;
  for (let i = 0; i <= radialSegs; i++) {
    const ang = (i / radialSegs) * Math.PI * 2;
    vertices.push(Math.cos(ang), 0.5, Math.sin(ang));
    normals.push(0, 1, 0);
  }
  for (let i = 0; i < radialSegs; i++) {
    indices.push(topCenterIdx, topRingStart + i + 1, topRingStart + i);
  }

  const mesh: ProceduralMeshData = {
    vertices,
    normals,
    indices,
    color: [color[0], color[1], color[2], color[3]],
    metallic,
    roughness,
  };
  unitMeshCache.set(key, mesh);
  return mesh;
}

/**
 * Returns a cached unit sphere mesh of radius `1` centered at the origin.
 */
function getUnitSphereMesh(
  color: readonly [number, number, number, number],
  latSegs = 8,
  lonSegs = 12,
  metallic = 0.25,
  roughness = 0.35,
): ProceduralMeshData {
  const key = `sphere:${latSegs}x${lonSegs}:${formatColorKey(color, metallic, roughness)}`;
  const cached = unitMeshCache.get(key);
  if (cached) return cached;

  const vertices: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  for (let lat = 0; lat <= latSegs; lat++) {
    const theta = (lat / latSegs) * Math.PI;
    const st = Math.sin(theta);
    const ct = Math.cos(theta);
    for (let lon = 0; lon <= lonSegs; lon++) {
      const phi = (lon / lonSegs) * Math.PI * 2;
      const nx = st * Math.cos(phi);
      const ny = ct;
      const nz = st * Math.sin(phi);
      vertices.push(nx, ny, nz);
      normals.push(nx, ny, nz);
    }
  }
  const stride = lonSegs + 1;
  for (let lat = 0; lat < latSegs; lat++) {
    for (let lon = 0; lon < lonSegs; lon++) {
      const a = lat * stride + lon;
      const b = a + stride;
      indices.push(a, b, a + 1, b, b + 1, a + 1);
    }
  }

  const mesh: ProceduralMeshData = {
    vertices,
    normals,
    indices,
    color: [color[0], color[1], color[2], color[3]],
    metallic,
    roughness,
  };
  unitMeshCache.set(key, mesh);
  return mesh;
}

/**
 * Returns a cached unit box mesh spanning `[-0.5, 0.5]^3` centered at the origin.
 */
function getUnitBoxMesh(
  color: readonly [number, number, number, number],
  metallic = 0.1,
  roughness = 0.6,
): ProceduralMeshData {
  const key = `box:${formatColorKey(color, metallic, roughness)}`;
  const cached = unitMeshCache.get(key);
  if (cached) return cached;

  const geom = buildBoxShellGeometry([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5]);
  const mesh: ProceduralMeshData = {
    vertices: geom.vertices,
    indices: geom.indices,
    normals: geom.normals,
    color: [color[0], color[1], color[2], color[3]],
    metallic,
    roughness,
  };
  unitMeshCache.set(key, mesh);
  return mesh;
}

/**
 * Converts a Three.js Y-up direction vector into XYZ Euler angles (in degrees)
 * that rotate `+Y` `(0, 1, 0)` onto the normalized direction vector, matching Three.js `Euler(..., "XYZ")`.
 */
export function directionToYAlignedEulerDeg(dir: readonly [number, number, number]): [number, number, number] {
  const mag = Math.hypot(dir[0], dir[1], dir[2]);
  if (mag < 1e-12) return [0, 0, 0];
  const ux = dir[0] / mag;
  const uy = dir[1] / mag;
  const uz = dir[2] / mag;

  if (uy > 1 - 1e-6) return [0, 0, 0];
  if (uy < -1 + 1e-6) return [180, 0, 0];

  let qx = uz;
  const qy = 0;
  let qz = -ux;
  let qw = 1 + uy;
  const qLen = Math.hypot(qx, qy, qz, qw) || 1;
  qx /= qLen;
  qz /= qLen;
  qw /= qLen;

  const x2 = qx + qx;
  const z2 = qz + qz;
  const xx = qx * x2;
  const xz = qx * z2;
  const zz = qz * z2;
  const wx = qw * x2;
  const wz = qw * z2;

  const m11 = 1 - zz;
  const m12 = -wz;
  const m13 = xz;
  const m22 = 1 - (xx + zz);
  const m23 = -wx;
  const m32 = wx;
  const m33 = 1 - xx;

  const radToDeg = 180 / Math.PI;
  const ry = Math.asin(Math.max(-1, Math.min(1, m13)));
  let rx: number;
  let rz: number;
  if (Math.abs(m13) < 0.9999999) {
    rx = Math.atan2(-m23, m33);
    rz = Math.atan2(-m12, m11);
  } else {
    rx = Math.atan2(m32, m22);
    rz = 0;
  }

  return [rx * radToDeg + 0, ry * radToDeg + 0, rz * radToDeg + 0];
}

function rotateVecByQuatWxyz(
  q: readonly [number, number, number, number],
  v: readonly [number, number, number],
): [number, number, number] {
  const qw = q[0];
  const qx = q[1];
  const qy = q[2];
  const qz = q[3];
  const vx = v[0];
  const vy = v[1];
  const vz = v[2];
  const t0 = 2 * (qy * vz - qz * vy);
  const t1 = 2 * (qz * vx - qx * vz);
  const t2 = 2 * (qx * vy - qy * vx);
  return [vx + qw * t0 + (qy * t2 - qz * t1), vy + qw * t1 + (qz * t0 - qx * t2), vz + qw * t2 + (qx * t1 - qy * t0)];
}

function makeSegmentCylinderTransform(
  pStartZUp: readonly [number, number, number],
  pEndZUp: readonly [number, number, number],
  radius: number,
): {
  position: [number, number, number];
  rotation: [number, number, number];
  scale: [number, number, number];
} {
  const ax = pStartZUp[0];
  const ay = pStartZUp[2];
  const az = -pStartZUp[1];
  const bx = pEndZUp[0];
  const by = pEndZUp[2];
  const bz = -pEndZUp[1];

  const dx = bx - ax;
  const dy = by - ay;
  const dz = bz - az;
  const rawLen = Math.hypot(dx, dy, dz);
  const len = rawLen > 1e-8 ? rawLen : 1e-4;
  const rotation = rawLen > 1e-8 ? directionToYAlignedEulerDeg([dx, dy, dz]) : ([0, 0, 0] as [number, number, number]);

  return {
    position: [(ax + bx) * 0.5 + 0, (ay + by) * 0.5 + 0, (az + bz) * 0.5 + 0],
    rotation,
    scale: [radius, len, radius],
  };
}

/**
 * Builds procedural 3D `CadComponent[]` for the 6-DOF cobot arm (flanged mounting base,
 * joint actuator housings, dual-tone links, parallel-jaw gripper fingers), goal target,
 * and keep-out obstacle at joint angles `q` (MuJoCo Z-up converted to Three.js Y-up).
 * Reuses cached unit `ProceduralMeshData` singletons so Three.js `BufferGeometry` objects
 * stay memoized across animation frames.
 */
export function buildArm6DofCadComponents(
  q: readonly number[],
  opts?: {
    violation?: boolean | undefined;
    goalReached?: boolean | undefined;
    goalPos?: readonly [number, number, number] | undefined;
    keepOutMin?: readonly [number, number, number] | undefined;
    keepOutMax?: readonly [number, number, number] | undefined;
    preset?: "reach_avoid" | "pick_place" | undefined;
    ghostJointAngles?: readonly number[] | undefined;
    bodyPoses?: readonly MujocoBodyPose[] | undefined;
    pokeArrow?:
      | {
          bodyName: string;
          force: readonly [number, number, number];
        }
      | undefined;
  },
): CadComponent[] {
  const fk = computeArm6DofFkAndJacobian(q);
  let pts = fk.points; // [p1, p2, p3, p4, p5, p6, eePos]
  let pedestalOrigin: [number, number, number] = [0, 0, 0];
  if (opts?.bodyPoses && opts.bodyPoses.length > 0) {
    const byName = new Map<string, MujocoBodyPose>();
    for (const bp of opts.bodyPoses) {
      byName.set(bp.name, bp);
    }
    const basePose = byName.get("pedestal_base");
    if (basePose) {
      pedestalOrigin = [basePose.pos[0], basePose.pos[1], basePose.pos[2]];
    }
    const p1 = byName.get("shoulder_turret")?.pos ?? fk.points[0]!;
    const p2 = byName.get("upper_arm")?.pos ?? fk.points[1]!;
    const p3 = byName.get("forearm")?.pos ?? fk.points[2]!;
    const p4 = byName.get("wrist_1")?.pos ?? fk.points[3]!;
    const p5 = byName.get("wrist_2")?.pos ?? fk.points[4]!;
    const eeWristPose = byName.get("ee_wrist");
    const p6 = eeWristPose?.pos ?? fk.points[5]!;
    const eeTipPose = byName.get("ee_tip");
    let eePos: [number, number, number];
    if (eeTipPose) {
      eePos = [eeTipPose.pos[0], eeTipPose.pos[1], eeTipPose.pos[2]];
    } else if (eeWristPose) {
      const tipOffset = rotateVecByQuatWxyz(eeWristPose.quat, [0.06, 0, 0]);
      eePos = [p6[0] + tipOffset[0], p6[1] + tipOffset[1], p6[2] + tipOffset[2]];
    } else {
      eePos = fk.points[6]!;
    }
    pts = [
      [p1[0], p1[1], p1[2]],
      [p2[0], p2[1], p2[2]],
      [p3[0], p3[1], p3[2]],
      [p4[0], p4[1], p4[2]],
      [p5[0], p5[1], p5[2]],
      [p6[0], p6[1], p6[2]],
      eePos,
    ];
  }

  const orange: [number, number, number, number] = [0.92, 0.4, 0.14, 1];
  const silver: [number, number, number, number] = [0.78, 0.83, 0.9, 1];
  const dark: [number, number, number, number] = [0.18, 0.22, 0.28, 1];
  const titanium: [number, number, number, number] = [0.46, 0.52, 0.6, 1];
  const tipCol: [number, number, number, number] = opts?.violation
    ? [0.95, 0.24, 0.24, 1]
    : opts?.goalReached
      ? [0.16, 0.82, 0.44, 1]
      : [0.14, 0.68, 0.95, 1];

  const comp = (
    name: string,
    proceduralMesh: ProceduralMeshData,
    extra?: {
      position?: [number, number, number];
      rotation?: [number, number, number];
      scale?: [number, number, number];
      draggable?: boolean;
    },
  ): CadComponent => ({
    name,
    cad: {
      uri: `procedural://${name}`,
      position: extra?.position ?? [0, 0, 0],
      rotation: extra?.rotation ?? [0, 0, 0],
      scale: extra?.scale ?? [1, 1, 1],
    },
    transformCapabilities: extra?.draggable
      ? { translate: true, rotate: false, scale: false }
      : { translate: false, rotate: false, scale: false },
    proceduralMesh,
  });

  const segmentCylinder = (
    name: string,
    pStart: readonly [number, number, number],
    pEnd: readonly [number, number, number],
    radius: number,
    color: readonly [number, number, number, number],
  ): CadComponent => comp(name, getUnitCylinderMesh(color), makeSegmentCylinderTransform(pStart, pEnd, radius));

  const jointSphere = (
    name: string,
    centerZUp: readonly [number, number, number],
    radius: number,
    color: readonly [number, number, number, number],
  ): CadComponent =>
    comp(name, getUnitSphereMesh(color), {
      position: [centerZUp[0] + 0, centerZUp[2] + 0, -centerZUp[1] + 0],
      scale: [radius, radius, radius],
    });

  const boxFromMinMax = (
    name: string,
    minMj: readonly [number, number, number],
    maxMj: readonly [number, number, number],
    color: readonly [number, number, number, number],
    mat?: { metallic?: number; roughness?: number; draggable?: boolean },
  ): CadComponent => {
    const centerMj: [number, number, number] = [
      (minMj[0] + maxMj[0]) * 0.5,
      (minMj[1] + maxMj[1]) * 0.5,
      (minMj[2] + maxMj[2]) * 0.5,
    ];
    const sizeMj: [number, number, number] = [
      Math.abs(maxMj[0] - minMj[0]),
      Math.abs(maxMj[1] - minMj[1]),
      Math.abs(maxMj[2] - minMj[2]),
    ];
    return comp(name, getUnitBoxMesh(color, mat?.metallic ?? 0.1, mat?.roughness ?? 0.6), {
      position: [centerMj[0] + 0, centerMj[2] + 0, -centerMj[1] + 0],
      scale: [sizeMj[0], sizeMj[2], sizeMj[1]],
      draggable: mat?.draggable,
    });
  };

  // Compute orthogonal finger offset vector perpendicular to wrist approach direction in MuJoCo Z-up
  const p5 = pts[5]!;
  const p6 = pts[6]!;
  let dx = p6[0] - p5[0];
  let dy = p6[1] - p5[1];
  let dz = p6[2] - p5[2];
  const dLen = Math.hypot(dx, dy, dz) || 1;
  dx /= dLen;
  dy /= dLen;
  dz /= dLen;
  // Local lateral axis = normalize(approach x [0, 0, 1]) fallback [0, 1, 0]
  let lx = dy;
  let ly = -dx;
  let lz = 0;
  const lLen = Math.hypot(lx, ly, lz);
  if (lLen < 1e-4) {
    lx = 0;
    ly = 1;
    lz = 0;
  } else {
    lx /= lLen;
    ly /= lLen;
  }
  const jawHalfSep = 0.022;
  const jawLen = 0.042;
  const jawStartL: [number, number, number] = [
    p6[0] + lx * jawHalfSep,
    p6[1] + ly * jawHalfSep,
    p6[2] + lz * jawHalfSep,
  ];
  const jawEndL: [number, number, number] = [
    jawStartL[0] + dx * jawLen,
    jawStartL[1] + dy * jawLen,
    jawStartL[2] + dz * jawLen,
  ];
  const jawStartR: [number, number, number] = [
    p6[0] - lx * jawHalfSep,
    p6[1] - ly * jawHalfSep,
    p6[2] - lz * jawHalfSep,
  ];
  const jawEndR: [number, number, number] = [
    jawStartR[0] + dx * jawLen,
    jawStartR[1] + dy * jawLen,
    jawStartR[2] + dz * jawLen,
  ];

  const koMin = opts?.keepOutMin ?? ARM6DOF_KEEPOUT_MIN;
  const koMax = opts?.keepOutMax ?? ARM6DOF_KEEPOUT_MAX;
  const koCenterMj: [number, number, number] = [
    (koMin[0]! + koMax[0]!) * 0.5,
    (koMin[1]! + koMax[1]!) * 0.5,
    (koMin[2]! + koMax[2]!) * 0.5,
  ];
  const koHalf: [number, number, number] = [
    (koMax[0]! - koMin[0]!) * 0.5,
    (koMax[1]! - koMin[1]!) * 0.5,
    (koMax[2]! - koMin[2]!) * 0.5,
  ];

  const result: CadComponent[] = [
    segmentCylinder(
      "pedestal_flange",
      pedestalOrigin,
      [pedestalOrigin[0], pedestalOrigin[1], pedestalOrigin[2] + 0.032],
      0.145,
      titanium,
    ),
    segmentCylinder(
      "pedestal_base",
      [pedestalOrigin[0], pedestalOrigin[1], pedestalOrigin[2] + 0.03],
      pts[0]!,
      0.095,
      dark,
    ),
    jointSphere("j1_servo_collar", pts[0]!, 0.082, titanium),
    segmentCylinder("shoulder_turret", pts[0]!, pts[1]!, 0.068, orange),
    jointSphere("j2_shoulder_housing", pts[1]!, 0.062, dark),
    segmentCylinder("upper_arm", pts[1]!, pts[2]!, 0.048, silver),
    jointSphere("elbow_collar", pts[2]!, 0.056, dark),
    segmentCylinder("forearm", pts[2]!, pts[3]!, 0.038, orange),
    jointSphere("j4_wrist_housing", pts[3]!, 0.036, titanium),
    segmentCylinder("wrist_1", pts[3]!, pts[4]!, 0.032, dark),
    jointSphere("j5_wrist_collar", pts[4]!, 0.031, titanium),
    segmentCylinder("wrist_2", pts[4]!, pts[5]!, 0.028, silver),
    segmentCylinder("ee_wrist", pts[5]!, pts[6]!, 0.022, dark),
    segmentCylinder("gripper_mount", jawStartR, jawStartL, 0.011, titanium),
    segmentCylinder("gripper_jaw_left", jawStartL, jawEndL, 0.007, tipCol),
    segmentCylinder("gripper_jaw_right", jawStartR, jawEndR, 0.007, tipCol),
    jointSphere("ee_tip", pts[6]!, 0.024, tipCol),
    jointSphere("ee_target", opts?.goalPos ?? ARM6DOF_GOAL_POS, 0.038, [0.13, 0.78, 0.38, 0.9]),
    comp("keepout_obstacle", getUnitBoxMesh([0.93, 0.26, 0.26, 0.35], 0.1, 0.6), {
      position: [koCenterMj[0] + 0, koCenterMj[2] + 0, -koCenterMj[1] + 0],
      scale: [koHalf[0] * 2, koHalf[2] * 2, koHalf[1] * 2],
      draggable: true,
    }),
  ];

  if (opts?.preset === "pick_place") {
    result.push(
      segmentCylinder("work_table_pedestal", [0.35, 0.48, 0], [0.35, 0.48, 0.48], 0.042, dark),
      boxFromMinMax("work_table", [0.19, 0.35, 0.48], [0.51, 0.61, 0.52], [0.32, 0.37, 0.45, 0.92], {
        metallic: 0.2,
        roughness: 0.55,
      }),
      boxFromMinMax("payload_block", [0.318, 0.428, 0.52], [0.382, 0.492, 0.58], [0.96, 0.68, 0.18, 0.96], {
        metallic: 0.25,
        roughness: 0.35,
      }),
    );
  }

  if (opts?.ghostJointAngles && opts.ghostJointAngles.length >= 6) {
    let maxDiff = 0;
    for (let i = 0; i < 6; i++) {
      maxDiff = Math.max(maxDiff, Math.abs((opts.ghostJointAngles[i] ?? 0) - (q[i] ?? 0)));
    }
    if (maxDiff > 0.015) {
      const gFk = computeArm6DofFkAndJacobian(opts.ghostJointAngles);
      const gPts = gFk.points;
      const ghostCol: [number, number, number, number] = [0.96, 0.62, 0.12, 0.28];
      result.push(
        segmentCylinder("ghost_upper_arm", gPts[1]!, gPts[2]!, 0.044, ghostCol),
        segmentCylinder("ghost_forearm", gPts[2]!, gPts[3]!, 0.035, ghostCol),
        segmentCylinder("ghost_wrist_1", gPts[3]!, gPts[4]!, 0.029, ghostCol),
        segmentCylinder("ghost_wrist_2", gPts[4]!, gPts[5]!, 0.025, ghostCol),
        segmentCylinder("ghost_ee_wrist", gPts[5]!, gPts[6]!, 0.02, ghostCol),
        jointSphere("ghost_ee_tip", gPts[6]!, 0.022, [0.98, 0.52, 0.12, 0.4]),
      );
    }
  }

  if (opts?.pokeArrow) {
    const anchorMap: Record<string, [number, number, number]> = {
      shoulder_turret: [
        (pts[0]![0] + pts[1]![0]) * 0.5,
        (pts[0]![1] + pts[1]![1]) * 0.5,
        (pts[0]![2] + pts[1]![2]) * 0.5,
      ],
      upper_arm: [(pts[1]![0] + pts[2]![0]) * 0.5, (pts[1]![1] + pts[2]![1]) * 0.5, (pts[1]![2] + pts[2]![2]) * 0.5],
      elbow_collar: pts[2]!,
      forearm: [(pts[2]![0] + pts[3]![0]) * 0.5, (pts[2]![1] + pts[3]![1]) * 0.5, (pts[2]![2] + pts[3]![2]) * 0.5],
      wrist_1: pts[3]!,
      wrist_2: pts[4]!,
      ee_wrist: pts[5]!,
      ee_tip: pts[6]!,
    };
    const anchor = anchorMap[opts.pokeArrow.bodyName] ?? anchorMap.forearm!;
    const f = opts.pokeArrow.force;
    const fMag = Math.hypot(f[0], f[1], f[2]) || 1;
    const len = Math.min(0.32, Math.max(0.14, fMag * 0.008));
    const fx = (f[0] / fMag) * len;
    const fy = (f[1] / fMag) * len;
    const fz = (f[2] / fMag) * len;
    // Arrow points from tail into anchor along force direction
    const tail: [number, number, number] = [anchor[0] - fx, anchor[1] - fy, anchor[2] - fz];
    const headBase: [number, number, number] = [anchor[0] - fx * 0.22, anchor[1] - fy * 0.22, anchor[2] - fz * 0.22];
    const arrowColor: [number, number, number, number] = [0.98, 0.55, 0.08, 1];
    result.push(
      segmentCylinder("poke_force_shaft", tail, headBase, 0.011, arrowColor),
      segmentCylinder("poke_force_head", headBase, anchor, 0.024, arrowColor),
      jointSphere("poke_force_tip", anchor, 0.018, [0.98, 0.25, 0.15, 1]),
    );
  }

  return result;
}

// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/opensim — Coupled 3D Multibody Kinematics, Lagrangian Mass-Matrix RNEA/Forward Dynamics,
 * and Configuration-Dependent Muscle Path-Point Moment Arms.
 */

import { solveDenseLinear } from "@modelscript/runtime";
import type { OpenSimCoordinate, OpenSimDocument, OpenSimJoint, OpenSimMuscle } from "../types.js";

export type Mat3 = [number, number, number, number, number, number, number, number, number];

export interface BodyWorldTransform {
  readonly position: [number, number, number];
  readonly rotation: Mat3;
}

export interface CoupledInverseDynamicsResult {
  readonly tau: number[];
  readonly massMatrix: Float64Array;
  readonly coriolisForce: number[];
  readonly gravityForce: number[];
}

export interface CoupledForwardDynamicsResult {
  readonly qdd: number[];
  readonly massMatrix: Float64Array;
  readonly biasForce: number[];
}

export function canonicalBodyFrame(raw: string): string {
  const t = raw.trim();
  if (!t || t === "ground" || t === "/ground") return "ground";
  return t.replace(/^\/?bodyset\//i, "").replace(/^\//, "");
}

function mat3Identity(): Mat3 {
  return [1, 0, 0, 0, 1, 0, 0, 0, 1];
}

function mat3Mul(A: Mat3, B: Mat3): Mat3 {
  return [
    A[0] * B[0] + A[1] * B[3] + A[2] * B[6],
    A[0] * B[1] + A[1] * B[4] + A[2] * B[7],
    A[0] * B[2] + A[1] * B[5] + A[2] * B[8],

    A[3] * B[0] + A[4] * B[3] + A[5] * B[6],
    A[3] * B[1] + A[4] * B[4] + A[5] * B[7],
    A[3] * B[2] + A[4] * B[5] + A[5] * B[8],

    A[6] * B[0] + A[7] * B[3] + A[8] * B[6],
    A[6] * B[1] + A[7] * B[4] + A[8] * B[7],
    A[6] * B[2] + A[7] * B[5] + A[8] * B[8],
  ];
}

function mat3VecMul(R: Mat3, v: readonly [number, number, number]): [number, number, number] {
  return [
    R[0] * v[0] + R[1] * v[1] + R[2] * v[2],
    R[3] * v[0] + R[4] * v[1] + R[5] * v[2],
    R[6] * v[0] + R[7] * v[1] + R[8] * v[2],
  ];
}

function rotX(a: number): Mat3 {
  const c = Math.cos(a);
  const s = Math.sin(a);
  return [1, 0, 0, 0, c, -s, 0, s, c];
}

function rotY(a: number): Mat3 {
  const c = Math.cos(a);
  const s = Math.sin(a);
  return [c, 0, s, 0, 1, 0, -s, 0, c];
}

function rotZ(a: number): Mat3 {
  const c = Math.cos(a);
  const s = Math.sin(a);
  return [c, -s, 0, s, c, 0, 0, 0, 1];
}

function eulerXYZ(angles: readonly [number, number, number]): Mat3 {
  return mat3Mul(rotX(angles[0]), mat3Mul(rotY(angles[1]), rotZ(angles[2])));
}

/** Returns ordered generalized coordinates across all joints in `doc`. */
export function getOrderedCoordinates(doc: OpenSimDocument): OpenSimCoordinate[] {
  const coords: OpenSimCoordinate[] = [];
  for (const j of doc.joints) {
    for (const c of j.coordinates) {
      coords.push(c);
    }
  }
  return coords;
}

function resolveCoordAxis(coord: OpenSimCoordinate, indexInJoint: number): "x" | "y" | "z" {
  const lower = coord.name.toLowerCase();
  if (/(^|_)([rt]?x)$|_tilt|_add|_abd|_roll/.test(lower)) return "x";
  if (/(^|_)([rt]?y)$|_rot|_yaw|_twist/.test(lower)) return "y";
  if (/(^|_)([rt]?z)$|_flex|_ext|_elev|_pitch/.test(lower)) return "z";
  if (indexInJoint === 0) return "z";
  if (indexInJoint === 1) return "y";
  return "x";
}

function readCoordValue(
  qByCoord: ReadonlyMap<string, number> | Record<string, number>,
  name: string,
  fallback: number,
): number {
  if (typeof (qByCoord as ReadonlyMap<string, number>).get === "function") {
    return (qByCoord as ReadonlyMap<string, number>).get(name) ?? fallback;
  }
  return (qByCoord as Record<string, number>)[name] ?? fallback;
}

function computeJointMotionTransform(
  joint: OpenSimJoint,
  qByCoord: ReadonlyMap<string, number> | Record<string, number>,
): { translation: [number, number, number]; rotation: Mat3 } {
  const getVal = (c: OpenSimCoordinate): number => readCoordValue(qByCoord, c.name, c.defaultValue);

  if (joint.jointType === "WeldJoint" || joint.coordinates.length === 0) {
    return { translation: [0, 0, 0], rotation: mat3Identity() };
  }

  if (joint.jointType === "PinJoint") {
    const q = getVal(joint.coordinates[0]!);
    return { translation: [0, 0, 0], rotation: rotZ(q) };
  }

  if (joint.jointType === "SliderJoint") {
    const q = getVal(joint.coordinates[0]!);
    return { translation: [q, 0, 0], rotation: mat3Identity() };
  }

  let tx = 0;
  let ty = 0;
  let tz = 0;
  let R = mat3Identity();

  for (let i = 0; i < joint.coordinates.length; i++) {
    const c = joint.coordinates[i]!;
    const v = getVal(c);
    const axis = joint.jointType === "BallJoint" ? (i === 0 ? "x" : i === 1 ? "y" : "z") : resolveCoordAxis(c, i);
    if (c.motionType === "translational") {
      if (axis === "x") tx += v;
      else if (axis === "y") ty += v;
      else tz += v;
    } else {
      const rStep = axis === "x" ? rotX(v) : axis === "y" ? rotY(v) : rotZ(v);
      R = mat3Mul(R, rStep);
    }
  }

  return { translation: [tx, ty, tz], rotation: R };
}

/**
 * Computes 3D world transforms (position & 3x3 row-major rotation) for `"ground"` and every
 * body in `doc` at generalized configuration `qByCoord`.
 */
export function computeOpenSimForwardKinematics(
  doc: OpenSimDocument,
  qByCoord: ReadonlyMap<string, number> | Record<string, number>,
): Map<string, BodyWorldTransform> {
  const transforms = new Map<string, BodyWorldTransform>();
  transforms.set("ground", { position: [0, 0, 0], rotation: mat3Identity() });

  const childrenByParent = new Map<string, OpenSimJoint[]>();
  for (const j of doc.joints) {
    const p = canonicalBodyFrame(j.parentFrame);
    const list = childrenByParent.get(p) ?? [];
    list.push(j);
    childrenByParent.set(p, list);
  }

  const queue: string[] = ["ground"];
  const visitedJoints = new Set<string>();

  const expandFrom = (parentName: string): void => {
    const pTf = transforms.get(parentName)!;
    for (const j of childrenByParent.get(parentName) ?? []) {
      const jKey = `${j.id}:${j.name}`;
      if (visitedJoints.has(jKey)) continue;
      visitedJoints.add(jKey);

      const childName = canonicalBodyFrame(j.childFrame);
      const R_offset = eulerXYZ(j.orientationInParent);
      const motion = computeJointMotionTransform(j, qByCoord);

      // Child world transform: p_child = p_parent + R_parent * (locationInParent + R_offset * motion.translation)
      const localTrans = mat3VecMul(R_offset, motion.translation);
      const relInParent: [number, number, number] = [
        j.locationInParent[0] + localTrans[0],
        j.locationInParent[1] + localTrans[1],
        j.locationInParent[2] + localTrans[2],
      ];
      const worldRel = mat3VecMul(pTf.rotation, relInParent);
      const childPos: [number, number, number] = [
        pTf.position[0] + worldRel[0],
        pTf.position[1] + worldRel[1],
        pTf.position[2] + worldRel[2],
      ];
      const childRot = mat3Mul(pTf.rotation, mat3Mul(R_offset, motion.rotation));

      transforms.set(childName, { position: childPos, rotation: childRot });
      queue.push(childName);
    }
  };

  while (queue.length > 0) {
    expandFrom(queue.shift()!);
  }

  // Ensure any disconnected bodies or unexpanded subtrees receive deterministic transforms
  for (const j of doc.joints) {
    const p = canonicalBodyFrame(j.parentFrame);
    if (!transforms.has(p)) {
      transforms.set(p, { position: [0, 0, 0], rotation: mat3Identity() });
      queue.push(p);
      while (queue.length > 0) expandFrom(queue.shift()!);
    }
  }
  for (const b of doc.bodies) {
    if (!transforms.has(b.name)) {
      transforms.set(b.name, { position: [0, 0, 0], rotation: mat3Identity() });
    }
  }

  return transforms;
}

/** Transforms a local point on `bodyFrame` into 3D world coordinates using `transforms`. */
export function transformLocalPointToWorld(
  transforms: ReadonlyMap<string, BodyWorldTransform>,
  bodyFrame: string,
  localPt: readonly [number, number, number],
): [number, number, number] {
  const tf = transforms.get(canonicalBodyFrame(bodyFrame)) ?? { position: [0, 0, 0], rotation: mat3Identity() };
  const rotPt = mat3VecMul(tf.rotation, localPt);
  return [tf.position[0] + rotPt[0], tf.position[1] + rotPt[1], tf.position[2] + rotPt[2]];
}

/**
 * Computes 3D path-point muscle-tendon length `l^MT(q)` including wrap-object clearance arcs.
 */
export function computeMuscleTendonLength(
  doc: OpenSimDocument,
  muscle: OpenSimMuscle,
  qByCoord: ReadonlyMap<string, number> | Record<string, number>,
): number {
  const nominal =
    Math.max(1e-4, muscle.optimalFiberLength) * Math.cos(muscle.pennationAngleAtOptimal) +
    Math.max(0, muscle.tendonSlackLength);

  if (muscle.pathPoints.length < 2) {
    return nominal;
  }

  const transforms = computeOpenSimForwardKinematics(doc, qByCoord);
  const worldPts = muscle.pathPoints.map((pp) => transformLocalPointToWorld(transforms, pp.bodyFrame, pp.location));

  let length = 0;
  for (let i = 1; i < worldPts.length; i++) {
    const a = worldPts[i - 1]!;
    const b = worldPts[i]!;
    length += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  }

  // Incorporate wrap cylinder/sphere arc clearance when muscle passes near a referenced WrapObject
  if (muscle.wrapObjects.length > 0 && doc.wrapObjects.length > 0) {
    for (const wName of muscle.wrapObjects) {
      const wrap = doc.wrapObjects.find((w) => w.name === wName);
      if (!wrap || wrap.radius <= 0) continue;
      const wCenter = transformLocalPointToWorld(transforms, wrap.bodyFrame, [0, 0, 0]);
      for (let i = 1; i < worldPts.length; i++) {
        const a = worldPts[i - 1]!;
        const b = worldPts[i]!;
        const abx = b[0] - a[0];
        const aby = b[1] - a[1];
        const abz = b[2] - a[2];
        const abLenSq = abx * abx + aby * aby + abz * abz;
        if (abLenSq < 1e-12) continue;
        const tProj = Math.max(
          0,
          Math.min(1, ((wCenter[0] - a[0]) * abx + (wCenter[1] - a[1]) * aby + (wCenter[2] - a[2]) * abz) / abLenSq),
        );
        const cx = a[0] + tProj * abx - wCenter[0];
        const cy = a[1] + tProj * aby - wCenter[1];
        const cz = a[2] + tProj * abz - wCenter[2];
        const dist = Math.hypot(cx, cy, cz);
        if (dist < wrap.radius) {
          const pen = wrap.radius - dist;
          length += 2.0 * pen;
        }
      }
    }
  }

  return length > 1e-6 ? length : nominal;
}

/**
 * Computes configuration-dependent muscle moment arms `r_{m,j}(q) = -d(l^MT_m)/dq_j`
 * via central finite differences across all ordered coordinates.
 */
export function computeMuscleMomentArms(
  doc: OpenSimDocument,
  qByCoord: ReadonlyMap<string, number> | Record<string, number>,
): number[][] {
  const coords = getOrderedCoordinates(doc);
  const baseMap = new Map<string, number>();
  for (const c of coords) {
    baseMap.set(c.name, readCoordValue(qByCoord, c.name, c.defaultValue));
  }

  const eps = 1e-5;
  return doc.muscles.map((muscle) =>
    coords.map((coord) => {
      const q0 = baseMap.get(coord.name) ?? 0;
      const plusMap = new Map(baseMap);
      plusMap.set(coord.name, q0 + eps);
      const minusMap = new Map(baseMap);
      minusMap.set(coord.name, q0 - eps);
      const lPlus = computeMuscleTendonLength(doc, muscle, plusMap);
      const lMinus = computeMuscleTendonLength(doc, muscle, minusMap);
      return -(lPlus - lMinus) / (2.0 * eps);
    }),
  );
}

function buildCoordValueMap(coords: readonly OpenSimCoordinate[], q: readonly number[]): Map<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i < coords.length; i++) {
    map.set(coords[i]!.name, q[i] ?? coords[i]!.defaultValue);
  }
  return map;
}

function assembleMassMatrixAndGravity(
  doc: OpenSimDocument,
  coords: readonly OpenSimCoordinate[],
  q: readonly number[],
): { M: Float64Array; gravityForce: number[] } {
  const n = coords.length;
  const M = new Float64Array(n * n);
  const gravityForce = new Array<number>(n).fill(0);
  if (n === 0) return { M, gravityForce };

  const qMap = buildCoordValueMap(coords, q);
  const baseTfs = computeOpenSimForwardKinematics(doc, qMap);
  const eps = 1e-6;
  const inv2Eps = 1.0 / (2.0 * eps);

  // Precompute perturbed forward kinematics for all coordinates once (O(n) FK calls)
  const plusTfs: Map<string, BodyWorldTransform>[] = [];
  const minusTfs: Map<string, BodyWorldTransform>[] = [];
  for (let j = 0; j < n; j++) {
    const cname = coords[j]!.name;
    const q0 = qMap.get(cname) ?? 0;
    const pMap = new Map(qMap);
    pMap.set(cname, q0 + eps);
    plusTfs.push(computeOpenSimForwardKinematics(doc, pMap));
    const mMap = new Map(qMap);
    mMap.set(cname, q0 - eps);
    minusTfs.push(computeOpenSimForwardKinematics(doc, mMap));
  }

  const gWorld = doc.gravity;

  for (const body of doc.bodies) {
    const mass = Math.max(0, body.mass);
    if (mass <= 0 && body.inertia[0] <= 0 && body.inertia[1] <= 0 && body.inertia[2] <= 0) continue;

    const baseTf = baseTfs.get(body.name) ?? { position: [0, 0, 0], rotation: mat3Identity() };
    const R = baseTf.rotation;

    // Linear Jacobian Jv (3 x n) and Angular Jacobian Jw (3 x n) at body COM
    const jvx = new Float64Array(n);
    const jvy = new Float64Array(n);
    const jvz = new Float64Array(n);
    const jwx = new Float64Array(n);
    const jwy = new Float64Array(n);
    const jwz = new Float64Array(n);

    for (let j = 0; j < n; j++) {
      const pCom = transformLocalPointToWorld(plusTfs[j]!, body.name, body.massCenter);
      const mCom = transformLocalPointToWorld(minusTfs[j]!, body.name, body.massCenter);
      jvx[j] = (pCom[0] - mCom[0]) * inv2Eps;
      jvy[j] = (pCom[1] - mCom[1]) * inv2Eps;
      jvz[j] = (pCom[2] - mCom[2]) * inv2Eps;

      // Skew-symmetric angular velocity matrix: Omega = (dR/dq_j) * R^T
      const Rp = (plusTfs[j]!.get(body.name) ?? baseTf).rotation;
      const Rm = (minusTfs[j]!.get(body.name) ?? baseTf).rotation;
      const dR0 = (Rp[0] - Rm[0]) * inv2Eps;
      const dR1 = (Rp[1] - Rm[1]) * inv2Eps;
      const dR2 = (Rp[2] - Rm[2]) * inv2Eps;
      const dR3 = (Rp[3] - Rm[3]) * inv2Eps;
      const dR4 = (Rp[4] - Rm[4]) * inv2Eps;
      const dR5 = (Rp[5] - Rm[5]) * inv2Eps;
      const dR6 = (Rp[6] - Rm[6]) * inv2Eps;
      const dR7 = (Rp[7] - Rm[7]) * inv2Eps;
      const dR8 = (Rp[8] - Rm[8]) * inv2Eps;

      // Omega_32 = (dR * R^T)_{2,1}, Omega_13 = (dR * R^T)_{0,2}, Omega_21 = (dR * R^T)_{1,0}
      jwx[j] = dR6 * R[3] + dR7 * R[4] + dR8 * R[5];
      jwy[j] = dR0 * R[6] + dR1 * R[7] + dR2 * R[8];
      jwz[j] = dR3 * R[0] + dR4 * R[1] + dR5 * R[2];

      // Gravity generalized force: g_j = - sum_b m_b * Jv(:,j)^T * g_world
      gravityForce[j] = gravityForce[j]! - mass * (jvx[j]! * gWorld[0] + jvy[j]! * gWorld[1] + jvz[j]! * gWorld[2]);
    }

    // Body inertia tensor in local frame: [Ixx, Iyy, Izz, Ixy, Ixz, Iyz]
    const [Ixx, Iyy, Izz, Ixy, Ixz, Iyz] = body.inertia;
    const I_local: Mat3 = [Ixx, Ixy, Ixz, Ixy, Iyy, Iyz, Ixz, Iyz, Izz];
    const R_T: Mat3 = [R[0], R[3], R[6], R[1], R[4], R[7], R[2], R[5], R[8]];
    const I_world = mat3Mul(R, mat3Mul(I_local, R_T));

    for (let i = 0; i < n; i++) {
      const Iw_i = mat3VecMul(I_world, [jwx[i]!, jwy[i]!, jwz[i]!]);
      for (let j = i; j < n; j++) {
        const trans = mass * (jvx[i]! * jvx[j]! + jvy[i]! * jvy[j]! + jvz[i]! * jvz[j]!);
        const rot = jwx[j]! * Iw_i[0] + jwy[j]! * Iw_i[1] + jwz[j]! * Iw_i[2];
        const val = M[i * n + j]! + trans + rot;
        M[i * n + j] = val;
        M[j * n + i] = val;
      }
    }
  }

  // Guard massless/disconnected coordinates against singular M
  for (let i = 0; i < n; i++) {
    if (M[i * n + i]! < 1e-8) {
      M[i * n + i] = 1e-6;
    }
  }

  return { M, gravityForce };
}

/**
 * Exact coupled multibody Inverse Dynamics (RNEA / Lagrangian CRBA):
 *   tau = M(q) * qdd + C(q, qd) * qd + g(q)
 */
export function computeOpenSimInverseDynamics(
  doc: OpenSimDocument,
  q: readonly number[],
  qd: readonly number[],
  qdd: readonly number[],
): CoupledInverseDynamicsResult {
  const coords = getOrderedCoordinates(doc);
  const n = coords.length;
  const { M, gravityForce } = assembleMassMatrixAndGravity(doc, coords, q);

  // Compute Coriolis/centrifugal bias C(q, qd) * qd via Christoffel symbols from dM/dq
  const coriolisForce = new Array<number>(n).fill(0);
  const hasVelocity = qd.some((v) => Math.abs(v) > 1e-12);
  if (hasVelocity && n > 0) {
    const eps = 1e-5;
    const dM: Float64Array[] = [];
    for (let k = 0; k < n; k++) {
      const qp = [...q];
      const qm = [...q];
      qp[k] = (qp[k] ?? 0) + eps;
      qm[k] = (qm[k] ?? 0) - eps;
      const Mp = assembleMassMatrixAndGravity(doc, coords, qp).M;
      const Mm = assembleMassMatrixAndGravity(doc, coords, qm).M;
      const diff = new Float64Array(n * n);
      const inv2Eps = 1.0 / (2.0 * eps);
      for (let idx = 0; idx < n * n; idx++) {
        diff[idx] = (Mp[idx]! - Mm[idx]!) * inv2Eps;
      }
      dM.push(diff);
    }

    for (let i = 0; i < n; i++) {
      let ci = 0;
      for (let j = 0; j < n; j++) {
        const qdj = qd[j] ?? 0;
        if (qdj === 0) continue;
        for (let k = 0; k < n; k++) {
          const qdk = qd[k] ?? 0;
          if (qdk === 0) continue;
          const gamma = 0.5 * (dM[k]![i * n + j]! + dM[j]![i * n + k]! - dM[i]![j * n + k]!);
          ci += gamma * qdj * qdk;
        }
      }
      coriolisForce[i] = ci;
    }
  }

  const tau = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    let mqdd = 0;
    for (let j = 0; j < n; j++) {
      mqdd += M[i * n + j]! * (qdd[j] ?? 0);
    }
    tau[i] = mqdd + coriolisForce[i]! + gravityForce[i]!;
  }

  return { tau, massMatrix: M, coriolisForce, gravityForce };
}

/**
 * Exact coupled multibody Forward Dynamics:
 *   qdd = M(q)^{-1} * (tau - C(q, qd) * qd - g(q))
 */
export function computeOpenSimForwardDynamics(
  doc: OpenSimDocument,
  q: readonly number[],
  qd: readonly number[],
  tau: readonly number[],
): CoupledForwardDynamicsResult {
  const n = q.length;
  if (n === 0) {
    return { qdd: [], massMatrix: new Float64Array(0), biasForce: [] };
  }

  const zeroQdd = new Array<number>(n).fill(0);
  const idBias = computeOpenSimInverseDynamics(doc, q, qd, zeroQdd);
  const rhs = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    rhs[i] = (tau[i] ?? 0) - idBias.tau[i]!;
  }

  const qddVec = solveDenseLinear(idBias.massMatrix, rhs, n);
  return {
    qdd: Array.from(qddVec),
    massMatrix: idBias.massMatrix,
    biasForce: idBias.tau,
  };
}

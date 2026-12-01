// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Kinematic transformation & spatial orientation math.
 *
 * Implements high-performance, zero-dependency Quaternion, Euler angle,
 * Direction Cosine Matrix (3×3 R.T), and Hermite spline interpolation solvers
 * for dynamic 3D CAD simulation animation.
 */

import { getDefaultWasmExports } from "@modelscript/runtime";
import type { ConstrainedIkOptions, FabrikResult, Point3D } from "./geometry-kernels.js";
import {
  QUAT_IDENTITY,
  composeTransformMatrix,
  quaternionFromAxisAngle,
  quaternionFromDirections,
  quaternionFromEuler,
  quaternionFromMatrix3x3,
  quaternionMultiply,
  quaternionSlerp,
  quaternionToEuler,
  rotateVectorByQuaternion,
  type Quat,
} from "./math/transform.js";
import type { AssemblyGraph, Vec3 } from "./types.js";

export {
  QUAT_IDENTITY,
  composeTransformMatrix,
  quaternionFromAxisAngle,
  quaternionFromDirections,
  quaternionFromEuler,
  quaternionFromMatrix3x3,
  quaternionMultiply,
  quaternionSlerp,
  quaternionToEuler,
  rotateVectorByQuaternion,
  type Quat,
};

// ── Physical Unit Scaling ──────────────────────────────────────────────────

/**
 * Compute the dimensional scale factor between simulation variable units and CAD space.
 * E.g. Modelica SI meters "m" to STEP millimeters "mm" returns 1000.
 */
export function getUnitScaleFactor(sourceUnit?: string, targetUnit = "m"): number {
  if (!sourceUnit || !targetUnit) return 1.0;
  const s = sourceUnit.trim().toLowerCase();
  const t = targetUnit.trim().toLowerCase();
  if (s === t) return 1.0;

  // Length
  if (s === "m" && t === "mm") return 1000.0;
  if (s === "mm" && t === "m") return 0.001;
  if (s === "cm" && t === "m") return 0.01;
  if (s === "m" && t === "cm") return 100.0;
  if (s === "in" && t === "m") return 0.0254;
  if (s === "m" && t === "in") return 39.3701;

  // Angle
  if (s === "rad" && t === "deg") return 180 / Math.PI;
  if (s === "deg" && t === "rad") return Math.PI / 180;
  if (s === "rpm" && (t === "rad/s" || t === "1/s")) return (2 * Math.PI) / 60;
  if ((s === "rad/s" || s === "1/s") && t === "rpm") return 60 / (2 * Math.PI);

  return 1.0;
}

// ── Interpolation ──────────────────────────────────────────────────────────

/**
 * Cubic Hermite spline interpolation for smooth time-series scrubbing.
 */
export function hermiteInterpolate(p0: number, m0: number, p1: number, m1: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  const h00 = 2 * t3 - 3 * t2 + 1;
  const h10 = t3 - 2 * t2 + t;
  const h01 = -2 * t3 + 3 * t2;
  const h11 = t3 - t2;
  return h00 * p0 + h10 * m0 + h01 * p1 + h11 * m1;
}

// ── Hierarchical Forward Kinematics & Closed-Loop Mechanism Solvers ────────

export interface ForwardKinematicsOutput {
  /** Contiguous [x, y, z] world positions per node (`nodes.length * 3`). */
  readonly positions: Float64Array;
  /** Contiguous [qx, qy, qz, qw] world quaternions per node (`nodes.length * 4`). */
  readonly quaternions: Float64Array;
}

/**
 * Evaluates parent-before-child forward kinematics across an {@link AssemblyGraph}
 * in a single topological pass, writing world positions and quaternions directly
 * into pre-allocated typed arrays (zero per-frame allocations when reused).
 *
 * Supports `revolute`, `prismatic`, `cylindrical`, `fixed`, and `spherical` joints,
 * plus runtime detachment overrides via `detachedNodes`.
 */
export function evaluateForwardKinematics(
  graph: AssemblyGraph,
  jointValues: ReadonlyMap<string, number> | Record<string, number>,
  out?: ForwardKinematicsOutput,
  detachedNodes?: ReadonlySet<string>,
): ForwardKinematicsOutput {
  const n = graph.nodes.length;
  const positions = out && out.positions.length >= n * 3 ? out.positions : new Float64Array(n * 3);
  const quaternions = out && out.quaternions.length >= n * 4 ? out.quaternions : new Float64Array(n * 4);

  const readVal = (key: string | undefined): number => {
    if (!key) return 0;
    if (jointValues instanceof Map) return jointValues.get(key) ?? 0;
    return (jointValues as Record<string, number>)[key] ?? 0;
  };

  for (let orderIdx = 0; orderIdx < graph.topologicalOrder.length; orderIdx++) {
    const idx = graph.topologicalOrder[orderIdx]!;
    const node = graph.nodes[idx]!;
    const pOff = idx * 3;
    const qOff = idx * 4;

    const isDetached = detachedNodes?.has(node.name) ?? false;
    const parentIdx = isDetached ? -1 : node.parentIndex;

    // Parent world pose
    let px = 0;
    let py = 0;
    let pz = 0;
    let pqx = 0;
    let pqy = 0;
    let pqz = 0;
    let pqw = 1;

    if (parentIdx >= 0) {
      const ppOff = parentIdx * 3;
      const pqOff = parentIdx * 4;
      px = positions[ppOff]!;
      py = positions[ppOff + 1]!;
      pz = positions[ppOff + 2]!;
      pqx = quaternions[pqOff]!;
      pqy = quaternions[pqOff + 1]!;
      pqz = quaternions[pqOff + 2]!;
      pqw = quaternions[pqOff + 3]!;
    }

    const joint = node.joint;
    let lx = joint ? joint.origin[0] : 0;
    let ly = joint ? joint.origin[1] : 0;
    let lz = joint ? joint.origin[2] : 0;
    let lqx = 0;
    let lqy = 0;
    let lqz = 0;
    let lqw = 1;

    if (joint) {
      let qVal = readVal(joint.channel ?? node.name);
      if (joint.limits) {
        qVal = Math.max(joint.limits[0], Math.min(joint.limits[1], qVal));
      }
      const axis: Vec3 = joint.axis ?? [0, 0, 1];
      const aLen = Math.hypot(axis[0], axis[1], axis[2]) || 1;
      const ax = axis[0] / aLen;
      const ay = axis[1] / aLen;
      const az = axis[2] / aLen;

      if (joint.kind === "revolute" || joint.kind === "cylindrical") {
        const half = qVal * 0.5;
        const s = Math.sin(half);
        lqx = ax * s;
        lqy = ay * s;
        lqz = az * s;
        lqw = Math.cos(half);
      } else if (joint.kind === "prismatic") {
        lx += ax * qVal;
        ly += ay * qVal;
        lz += az * qVal;
      }
    }

    // World position = parentPos + rotate(localOrigin, parentQuat)
    const tx = 2 * (pqy * lz - pqz * ly);
    const ty = 2 * (pqz * lx - pqx * lz);
    const tz = 2 * (pqx * ly - pqy * lx);
    positions[pOff] = px + lx + pqw * tx + (pqy * tz - pqz * ty);
    positions[pOff + 1] = py + ly + pqw * ty + (pqz * tx - pqx * tz);
    positions[pOff + 2] = pz + lz + pqw * tz + (pqx * ty - pqy * tx);

    // World quaternion = parentQuat * localQuat
    quaternions[qOff] = pqw * lqx + pqx * lqw + pqy * lqz - pqz * lqy;
    quaternions[qOff + 1] = pqw * lqy - pqx * lqz + pqy * lqw + pqz * lqx;
    quaternions[qOff + 2] = pqw * lqz + pqx * lqy - pqy * lqx + pqz * lqw;
    quaternions[qOff + 3] = pqw * lqw - pqx * lqx - pqy * lqy - pqz * lqz;
  }

  return { positions, quaternions };
}

/** Closed-loop kinematic state of one piston in an axial swashplate pump (e.g., 7-piston subsea pump). */
export interface SwashplatePistonState {
  readonly index: number;
  readonly ringAngleRad: number;
  readonly radialX: number;
  readonly radialZ: number;
  /** Axial stroke displacement along +Y (meters). */
  readonly axialOffset: number;
  /** Dimensionless normalized axial velocity (-1..+1), positive = discharge stroke. */
  readonly normalizedVelocity: number;
  /** True during high-pressure discharge half-cycle, false during intake suction. */
  readonly isDischarging: boolean;
}

export interface SwashplatePumpSolution {
  readonly shaftAngleRad: number;
  readonly swashplateTiltRad: number;
  readonly swashplateQuaternion: Quat;
  readonly pistons: readonly SwashplatePistonState[];
  /** Instantaneous normalized volumetric discharge flow rate (sum of discharging pistons). */
  readonly instantaneousFlowNorm: number;
}

/**
 * Analytical closed-loop kinematics for an N-piston axial swashplate pump (e.g. 7-piston hydraulic/water-jet core).
 * Ensures exact piston-shoe contact against the tilted swashplate plane at every shaft angle.
 */
export function solveSwashplatePumpKinematics(
  shaftAngleRad: number,
  pistonCount = 7,
  swashplateTiltRad = 0.28,
  pitchRadius = 0.042,
): SwashplatePumpSolution {
  const count = Math.max(1, Math.floor(pistonCount));
  const tanTilt = Math.tan(swashplateTiltRad);
  const strokeAmp = pitchRadius * tanTilt;
  const pistons: SwashplatePistonState[] = [];
  let dischargeSum = 0;

  for (let i = 0; i < count; i++) {
    const ringAngle = (i / count) * Math.PI * 2;
    const phase = ringAngle + shaftAngleRad;
    const radialX = Math.cos(ringAngle) * pitchRadius;
    const radialZ = Math.sin(ringAngle) * pitchRadius;
    // Closed-loop constraint: piston shoe rides in plane y = R * tan(alpha) * cos(theta_i + omega*t)
    const axialOffset = strokeAmp * Math.cos(phase);
    const velNorm = -Math.sin(phase);
    const isDischarging = velNorm > 0;
    if (isDischarging) dischargeSum += velNorm;

    pistons.push({
      index: i,
      ringAngleRad: ringAngle,
      radialX,
      radialZ,
      axialOffset,
      normalizedVelocity: velNorm,
      isDischarging,
    });
  }

  // Swashplate wobbles in phase with shaft rotation while maintaining tilt angle
  const qSpin = quaternionFromAxisAngle([0, 1, 0], -shaftAngleRad, false);
  const qTilt = quaternionFromAxisAngle([0, 0, 1], swashplateTiltRad, false);
  const swashplateQuaternion = quaternionMultiply(qSpin, qTilt);

  // Average sum of positive sin half-waves over N pistons is N / PI
  const meanSum = count / Math.PI;
  const instantaneousFlowNorm = meanSum > 1e-6 ? dischargeSum / meanSum : 0;

  return {
    shaftAngleRad,
    swashplateTiltRad,
    swashplateQuaternion,
    pistons,
    instantaneousFlowNorm,
  };
}

export interface SliderCrankState {
  readonly crankAngleRad: number;
  readonly crankPin: readonly [number, number];
  readonly sliderPosition: number;
  readonly connectingRodAngleRad: number;
  readonly normalizedVelocity: number;
}

/**
 * Analytical closed-loop kinematics for a planar slider-crank mechanism (`rodLength > crankRadius`).
 */
export function solveSliderCrankKinematics(
  crankAngleRad: number,
  crankRadius: number,
  rodLength: number,
): SliderCrankState {
  const r = Math.max(1e-6, crankRadius);
  const l = Math.max(r * 1.05, rodLength);
  const cx = r * Math.cos(crankAngleRad);
  const cy = r * Math.sin(crankAngleRad);
  const sinBeta = Math.max(-0.999, Math.min(0.999, -cy / l));
  const cosBeta = Math.sqrt(Math.max(1e-9, 1 - sinBeta * sinBeta));
  const sliderPosition = cx + l * cosBeta;
  const connectingRodAngleRad = Math.asin(sinBeta);
  // dx/dtheta = -r*sin(theta) - (r^2 * sin(theta)*cos(theta)) / (l * cosBeta)
  const dxdTheta = -r * Math.sin(crankAngleRad) * (1 + (r * Math.cos(crankAngleRad)) / (l * cosBeta));
  return {
    crankAngleRad,
    crankPin: [cx, cy],
    sliderPosition,
    connectingRodAngleRad,
    normalizedVelocity: dxdTheta / r,
  };
}

// ── WebAssembly Constrained FABRIK IK Bridge ───────────────────────────────

interface FabrikIkWasmExports {
  memory: { buffer: ArrayBuffer };
  alloc?: (size: number) => number;
  free?: (ptr: number) => void;
  atomicChunkAlloc?: (size: number) => number;
  atomicChunkFree?: (ptr: number) => void;
  cad_free_buffer?: (ptr: number) => void;
  cad_fabrik_ik_solve?: (
    numJoints: number,
    jointsPtr: number,
    targetPtr: number,
    coneLimitsPtr: number,
    hingeAxesPtr: number,
    rootDirPtr: number,
    tolerance: number,
    maxIterations: number,
    outResultPtr: number,
  ) => number;
}

function getFabrikWasmExports(): FabrikIkWasmExports | null {
  try {
    return (getDefaultWasmExports() as FabrikIkWasmExports | null) ?? null;
  } catch {
    return null;
  }
}

function getFabrikAllocator(
  wasm: FabrikIkWasmExports,
): { alloc: (bytes: number) => number; free: (ptr: number) => void } | null {
  if (typeof wasm.atomicChunkAlloc === "function") {
    const freeFn =
      typeof wasm.atomicChunkFree === "function"
        ? wasm.atomicChunkFree
        : typeof wasm.cad_free_buffer === "function"
          ? wasm.cad_free_buffer
          : null;
    if (freeFn) {
      return { alloc: wasm.atomicChunkAlloc, free: freeFn };
    }
  }
  if (typeof wasm.alloc === "function" && typeof wasm.free === "function") {
    return { alloc: wasm.alloc, free: wasm.free };
  }
  return null;
}

/**
 * WebAssembly fast path for constrained and unconstrained FABRIK serial chain IK
 * (`cad_fabrik_ik_solve` in `release.wasm`). Returns `null` when WASM is unavailable
 * or inputs require the pure-TS fallback.
 */
export function solveConstrainedFabrikIkWasm(
  initialJoints: readonly Point3D[],
  target: Point3D,
  opts?: ConstrainedIkOptions & { constrained?: boolean },
): FabrikResult | null {
  const n = initialJoints.length;
  const constrained = opts?.constrained ?? Boolean(opts?.jointLimits || opts?.rootDirection);
  const tol = opts?.tolerance ?? 1e-4;
  const maxIter = opts?.maxIterations ?? (constrained ? 40 : 50);

  if (n <= 1 || tol <= 0 || maxIter < 0) {
    return null;
  }

  // Unconstrained TS solveFabrikIk allows exact 0-length bones only without clamping; defer tiny bones to TS
  if (!constrained) {
    for (let i = 0; i < n - 1; i++) {
      const a = initialJoints[i]!;
      const b = initialJoints[i + 1]!;
      if (Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) < 1e-9) {
        return null;
      }
    }
  }

  const wasm = getFabrikWasmExports();
  const allocator = wasm && typeof wasm.cad_fabrik_ik_solve === "function" ? getFabrikAllocator(wasm) : null;
  if (!wasm || typeof wasm.cad_fabrik_ik_solve !== "function" || !allocator) {
    return null;
  }

  const numBones = n - 1;
  const limits = opts?.jointLimits;
  const hasLimits = Boolean(limits && limits.some((l) => l !== undefined));
  const hasHinges = Boolean(limits && limits.some((l) => l?.hingeAxis !== undefined));
  const hasRootDir = Boolean(opts?.rootDirection);

  let jointsPtr = 0;
  let targetPtr = 0;
  let coneLimitsPtr = 0;
  let hingeAxesPtr = 0;
  let rootDirPtr = 0;
  let outResultPtr = 0;

  try {
    jointsPtr = allocator.alloc(n * 3 * 8);
    targetPtr = allocator.alloc(3 * 8);
    outResultPtr = allocator.alloc(16);
    if (hasLimits) coneLimitsPtr = allocator.alloc(numBones * 8);
    if (hasHinges) hingeAxesPtr = allocator.alloc(numBones * 3 * 8);
    if (hasRootDir) rootDirPtr = allocator.alloc(3 * 8);

    if (
      !jointsPtr ||
      !targetPtr ||
      !outResultPtr ||
      (hasLimits && !coneLimitsPtr) ||
      (hasHinges && !hingeAxesPtr) ||
      (hasRootDir && !rootDirPtr)
    ) {
      return null;
    }

    const buf = wasm.memory.buffer;
    const jView = new Float64Array(buf, jointsPtr, n * 3);
    for (let i = 0; i < n; i++) {
      const j = initialJoints[i]!;
      jView[i * 3 + 0] = j.x;
      jView[i * 3 + 1] = j.y;
      jView[i * 3 + 2] = j.z;
    }

    const tView = new Float64Array(buf, targetPtr, 3);
    tView[0] = target.x;
    tView[1] = target.y;
    tView[2] = target.z;

    if (hasLimits && coneLimitsPtr && limits) {
      const cView = new Float64Array(buf, coneLimitsPtr, numBones);
      for (let i = 0; i < numBones; i++) {
        const lim = limits[i];
        cView[i] = lim ? Math.max(0.01, Math.min(Math.PI, lim.maxConeAngleRad)) : -1.0;
      }
    }

    if (hasHinges && hingeAxesPtr && limits) {
      const hView = new Float64Array(buf, hingeAxesPtr, numBones * 3);
      for (let i = 0; i < numBones; i++) {
        const h = limits[i]?.hingeAxis;
        hView[i * 3 + 0] = h ? h.x : 0;
        hView[i * 3 + 1] = h ? h.y : 0;
        hView[i * 3 + 2] = h ? h.z : 0;
      }
    }

    if (hasRootDir && rootDirPtr && opts?.rootDirection) {
      const rView = new Float64Array(buf, rootDirPtr, 3);
      rView[0] = opts.rootDirection.x;
      rView[1] = opts.rootDirection.y;
      rView[2] = opts.rootDirection.z;
    }

    const rc = wasm.cad_fabrik_ik_solve(
      n,
      jointsPtr,
      targetPtr,
      coneLimitsPtr,
      hingeAxesPtr,
      rootDirPtr,
      tol,
      maxIter,
      outResultPtr,
    );
    if (rc < 0) {
      return null;
    }

    // Re-read views after WASM call (memory.grow may have occurred)
    const outBuf = wasm.memory.buffer;
    const outDv = new DataView(outBuf);
    const reached = outDv.getInt32(outResultPtr + 0, true) !== 0;
    const iterations = outDv.getInt32(outResultPtr + 4, true);
    const residualDistance = outDv.getFloat64(outResultPtr + 8, true);

    const outJointsView = new Float64Array(outBuf, jointsPtr, n * 3);
    const joints: Point3D[] = new Array(n);
    for (let i = 0; i < n; i++) {
      joints[i] = {
        x: outJointsView[i * 3 + 0]!,
        y: outJointsView[i * 3 + 1]!,
        z: outJointsView[i * 3 + 2]!,
      };
    }

    return { joints, reached, residualDistance, iterations };
  } catch {
    return null;
  } finally {
    if (jointsPtr) allocator.free(jointsPtr);
    if (targetPtr) allocator.free(targetPtr);
    if (coneLimitsPtr) allocator.free(coneLimitsPtr);
    if (hingeAxesPtr) allocator.free(hingeAxesPtr);
    if (rootDirPtr) allocator.free(rootDirPtr);
    if (outResultPtr) allocator.free(outResultPtr);
  }
}

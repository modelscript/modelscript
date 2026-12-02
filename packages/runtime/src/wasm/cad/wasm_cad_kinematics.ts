// SPDX-License-Identifier: AGPL-3.0-or-later

import { atomicChunkAlloc, atomicChunkFree } from "../core/array";
import { cad_aabb_distance, cad_mesh_pair_min_clearance } from "./wasm_bsp_bvh";

// ─────────────────────────────────────────────────────────────────────────────
// Dynamic Trajectory Clearance Sweep with Thermal Expansion Margins
// ─────────────────────────────────────────────────────────────────────────────

@inline
function resolveTrajectoryClearanceConstraint(
  partA: i32,
  partB: i32,
  constraintsPtr: usize,
  numConstraints: i32,
  defaultMinClearance: f64,
): f64 {
  let bestPriority: i32 = 0;
  let bestClearance: f64 = defaultMinClearance;
  if (constraintsPtr == 0 || numConstraints <= 0) return bestClearance;

  for (let c: i32 = 0; c < numConstraints; c++) {
    const cBase = constraintsPtr + ((<usize>c) << 4);
    const ca = load<i32>(cBase + 0);
    const cb = load<i32>(cBase + 4);
    const req = load<f64>(cBase + 8);

    if (ca >= 0 && cb >= 0) {
      if ((ca == partA && cb == partB) || (ca == partB && cb == partA)) {
        if (bestPriority < 3) {
          bestPriority = 3;
          bestClearance = req;
        }
      }
    } else if (ca >= 0 && cb < 0) {
      if (ca == partA || ca == partB) {
        if (bestPriority < 2) {
          bestPriority = 2;
          bestClearance = req;
        }
      }
    } else if (ca < 0 && cb >= 0) {
      if (cb == partA || cb == partB) {
        if (bestPriority < 2) {
          bestPriority = 2;
          bestClearance = req;
        }
      }
    } else {
      if (bestPriority < 1) {
        bestPriority = 1;
        bestClearance = req;
      }
    }
  }
  return bestClearance;
}

@inline
function transformAabbAndExpand(
  localAabbPtr: usize,
  matPtr: usize,
  thermalMargin: f64,
  outAabbPtr: usize,
): void {
  const minX = load<f64>(localAabbPtr + 0);
  const minY = load<f64>(localAabbPtr + 8);
  const minZ = load<f64>(localAabbPtr + 16);
  const maxX = load<f64>(localAabbPtr + 24);
  const maxY = load<f64>(localAabbPtr + 32);
  const maxZ = load<f64>(localAabbPtr + 40);

  // Column-major 4x4 affine matrix:
  // col0: 0,1,2; col1: 4,5,6; col2: 8,9,10; col3 (translation): 12,13,14
  const m00 = load<f64>(matPtr + 0);
  const m10 = load<f64>(matPtr + 8);
  const m20 = load<f64>(matPtr + 16);

  const m01 = load<f64>(matPtr + 32);
  const m11 = load<f64>(matPtr + 40);
  const m21 = load<f64>(matPtr + 48);

  const m02 = load<f64>(matPtr + 64);
  const m12 = load<f64>(matPtr + 72);
  const m22 = load<f64>(matPtr + 80);

  const tx = load<f64>(matPtr + 96);
  const ty = load<f64>(matPtr + 104);
  const tz = load<f64>(matPtr + 112);

  let outMinX = tx;
  let outMaxX = tx;
  const ax0 = m00 * minX, bx0 = m00 * maxX;
  outMinX += ax0 < bx0 ? ax0 : bx0;
  outMaxX += ax0 < bx0 ? bx0 : ax0;
  const ax1 = m01 * minY, bx1 = m01 * maxY;
  outMinX += ax1 < bx1 ? ax1 : bx1;
  outMaxX += ax1 < bx1 ? bx1 : ax1;
  const ax2 = m02 * minZ, bx2 = m02 * maxZ;
  outMinX += ax2 < bx2 ? ax2 : bx2;
  outMaxX += ax2 < bx2 ? bx2 : ax2;

  let outMinY = ty;
  let outMaxY = ty;
  const ay0 = m10 * minX, by0 = m10 * maxX;
  outMinY += ay0 < by0 ? ay0 : by0;
  outMaxY += ay0 < by0 ? by0 : ay0;
  const ay1 = m11 * minY, by1 = m11 * maxY;
  outMinY += ay1 < by1 ? ay1 : by1;
  outMaxY += ay1 < by1 ? by1 : ay1;
  const ay2 = m12 * minZ, by2 = m12 * maxZ;
  outMinY += ay2 < by2 ? ay2 : by2;
  outMaxY += ay2 < by2 ? by2 : ay2;

  let outMinZ = tz;
  let outMaxZ = tz;
  const az0 = m20 * minX, bz0 = m20 * maxX;
  outMinZ += az0 < bz0 ? az0 : bz0;
  outMaxZ += az0 < bz0 ? bz0 : az0;
  const az1 = m21 * minY, bz1 = m21 * maxY;
  outMinZ += az1 < bz1 ? az1 : bz1;
  outMaxZ += az1 < bz1 ? bz1 : az1;
  const az2 = m22 * minZ, bz2 = m22 * maxZ;
  outMinZ += az2 < bz2 ? az2 : bz2;
  outMaxZ += az2 < bz2 ? bz2 : az2;

  const pad = thermalMargin > 0.0 ? thermalMargin : 0.0;
  store<f64>(outAabbPtr + 0, outMinX - pad);
  store<f64>(outAabbPtr + 8, outMinY - pad);
  store<f64>(outAabbPtr + 16, outMinZ - pad);
  store<f64>(outAabbPtr + 24, outMaxX + pad);
  store<f64>(outAabbPtr + 32, outMaxY + pad);
  store<f64>(outAabbPtr + 40, outMaxZ + pad);
}

@inline
function transformMeshTriangles(
  srcTrisPtr: usize,
  numTris: i32,
  matPtr: usize,
  dstTrisPtr: usize,
): void {
  const m00 = load<f64>(matPtr + 0);
  const m10 = load<f64>(matPtr + 8);
  const m20 = load<f64>(matPtr + 16);

  const m01 = load<f64>(matPtr + 32);
  const m11 = load<f64>(matPtr + 40);
  const m21 = load<f64>(matPtr + 48);

  const m02 = load<f64>(matPtr + 64);
  const m12 = load<f64>(matPtr + 72);
  const m22 = load<f64>(matPtr + 80);

  const tx = load<f64>(matPtr + 96);
  const ty = load<f64>(matPtr + 104);
  const tz = load<f64>(matPtr + 112);

  const numVerts = numTris * 3;
  for (let v: i32 = 0; v < numVerts; v++) {
    const off = (<usize>v) * 24;
    const x = load<f64>(srcTrisPtr + off + 0);
    const y = load<f64>(srcTrisPtr + off + 8);
    const z = load<f64>(srcTrisPtr + off + 16);

    store<f64>(dstTrisPtr + off + 0, m00 * x + m01 * y + m02 * z + tx);
    store<f64>(dstTrisPtr + off + 8, m10 * x + m11 * y + m12 * z + ty);
    store<f64>(dstTrisPtr + off + 16, m20 * x + m21 * y + m22 * z + tz);
  }
}

/**
 * Sweeps articulated 4x4 column-major part transforms `[numSteps * numParts * 16]` and thermal
 * expansion margins against `cad_aabb_distance` (broadphase) and `cad_mesh_pair_min_clearance`
 * (narrowphase) across all time steps in a single WebAssembly call.
 *
 * `partsMetaPtr`: array of `numParts` entries, 64 bytes each (matching `cad_assembly_clearance_sweep`):
 *   - 0..47  (6 f64s): local-space base AABB `[minX, minY, minZ, maxX, maxY, maxZ]`
 *   - 48..51 (u32):    `trisPtr` (pointer to `numTris * 9` f64s in local space; 0 for AABB-only)
 *   - 52..55 (i32):    `numTris` (<= 0 for AABB-only)
 *   - 56..59 (i32):    `partId` (optional caller identifier)
 *   - 60..63 (i32):    `flags` (reserved)
 *
 * `transformsPtr`: `[numSteps * numParts * 16]` packed `f64`s (column-major 4x4 matrices).
 *   Matrix for step `s`, part `p` is at element offset `(s * numParts + p) * 16`.
 *
 * `thermalMarginsPtr`: optional (`0` = zero thermal expansion) radial expansion margins (`f64`s):
 *   - `thermalMarginsMode == 0`: `[numParts]` f64s (constant per-part thermal margin)
 *   - `thermalMarginsMode == 1`: `[numSteps * numParts]` f64s (per-step, per-part thermal margin)
 *
 * `constraintsPtr`: array of `numConstraints` entries, 16 bytes each:
 *   - 0..3 (i32): `partA` index (or -1 for wildcard)
 *   - 4..7 (i32): `partB` index (or -1 for wildcard)
 *   - 8..15 (f64): `minClearance`
 *
 * `outStepHistoryPtr`: optional (`0` to skip), pre-allocated `numSteps * 32` bytes:
 *   - 0..3   (i32): `worstPartA`
 *   - 4..7   (i32): `worstPartB`
 *   - 8..11  (i32): `stepStatus` (`0 = ok`, `1 = collision`, `2 = clearance_violation`)
 *   - 12..15 (i32): `stepViolations`
 *   - 16..23 (f64): `minDistance`
 *   - 24..31 (f64): `worstMargin`
 *
 * `outSummaryPtr`: optional (`0` to skip), pre-allocated 32 bytes:
 *   - 0..3   (i32): `totalViolations`
 *   - 4..7   (i32): `worstStep`
 *   - 8..11  (i32): `worstPartA`
 *   - 12..15 (i32): `worstPartB`
 *   - 16..23 (f64): `globalWorstMargin`
 *   - 24..31 (f64): `globalMinDistance`
 *
 * Returns total violating `(step, pair)` instances (`>= 0`), or `-1` on invalid arguments.
 */
export function cad_dynamic_clearance_trajectory(
  partsMetaPtr: usize,
  numParts: i32,
  numSteps: i32,
  transformsPtr: usize,
  thermalMarginsPtr: usize,
  thermalMarginsMode: i32,
  constraintsPtr: usize,
  numConstraints: i32,
  defaultMinClearance: f64,
  outStepHistoryPtr: usize,
  outSummaryPtr: usize,
): i32 {
  if (numParts < 2 || numSteps <= 0 || partsMetaPtr == 0 || transformsPtr == 0) {
    if (outSummaryPtr != 0) {
      store<i32>(outSummaryPtr + 0, 0);
      store<i32>(outSummaryPtr + 4, -1);
      store<i32>(outSummaryPtr + 8, -1);
      store<i32>(outSummaryPtr + 12, -1);
      store<f64>(outSummaryPtr + 16, 0.0);
      store<f64>(outSummaryPtr + 24, 0.0);
    }
    return -1;
  }

  const numPairs = (numParts * (numParts - 1)) >> 1;
  const worldAabbsPtr = atomicChunkAlloc(((<usize>numParts) * 48) as u32) as usize;
  const worldTrisPtrs = atomicChunkAlloc(((<usize>numParts) << 2) as u32) as usize;
  const transformedFlags = atomicChunkAlloc(numParts as u32) as usize;
  const pairReqPtr = atomicChunkAlloc(((<usize>numPairs) << 3) as u32) as usize;

  if (worldAabbsPtr == 0 || worldTrisPtrs == 0 || transformedFlags == 0 || pairReqPtr == 0) {
    atomicChunkFree(worldAabbsPtr);
    atomicChunkFree(worldTrisPtrs);
    atomicChunkFree(transformedFlags);
    atomicChunkFree(pairReqPtr);
    return -1;
  }

  // Pre-allocate transformed triangle scratch buffers only for mesh-backed parts
  let allocFailed = false;
  for (let p: i32 = 0; p < numParts; p++) {
    const pMeta = partsMetaPtr + ((<usize>p) << 6);
    const trisPtr = load<u32>(pMeta + 48) as usize;
    const numTris = load<i32>(pMeta + 52);
    if (trisPtr != 0 && numTris > 0) {
      const bufPtr = atomicChunkAlloc(((<usize>numTris) * 72) as u32);
      if (bufPtr == 0) {
        allocFailed = true;
        break;
      }
      store<u32>(worldTrisPtrs + ((<usize>p) << 2), bufPtr);
    }
  }

  if (allocFailed) {
    for (let p: i32 = 0; p < numParts; p++) {
      atomicChunkFree(load<u32>(worldTrisPtrs + ((<usize>p) << 2)) as usize);
    }
    atomicChunkFree(worldAabbsPtr);
    atomicChunkFree(worldTrisPtrs);
    atomicChunkFree(transformedFlags);
    atomicChunkFree(pairReqPtr);
    return -1;
  }

  // Precompute required clearance per unordered pair
  let pCursor: i32 = 0;
  for (let i: i32 = 0; i < numParts; i++) {
    for (let j: i32 = i + 1; j < numParts; j++) {
      const req = resolveTrajectoryClearanceConstraint(i, j, constraintsPtr, numConstraints, defaultMinClearance);
      store<f64>(pairReqPtr + ((<usize>pCursor) << 3), req);
      pCursor++;
    }
  }

  let totalViolations: i32 = 0;
  let globalWorstMargin: f64 = Infinity;
  let globalMinDistance: f64 = Infinity;
  let globalWorstStep: i32 = -1;
  let globalWorstA: i32 = -1;
  let globalWorstB: i32 = -1;

  for (let s: i32 = 0; s < numSteps; s++) {
    memory.fill(transformedFlags, 0, numParts as usize);

    // Transform all part AABBs for step `s` and expand by thermal margins
    for (let p: i32 = 0; p < numParts; p++) {
      const pMeta = partsMetaPtr + ((<usize>p) << 6);
      const matOff = ((<usize>(s * numParts + p)) * 16) << 3;
      const matPtr = transformsPtr + matOff;

      let margin: f64 = 0.0;
      if (thermalMarginsPtr != 0) {
        const mIdx = thermalMarginsMode == 1 ? s * numParts + p : p;
        margin = load<f64>(thermalMarginsPtr + ((<usize>mIdx) << 3));
        if (margin < 0.0) margin = 0.0;
      }

      const dstAabb = worldAabbsPtr + (<usize>p) * 48;
      transformAabbAndExpand(pMeta, matPtr, margin, dstAabb);
    }

    let stepMinDist: f64 = Infinity;
    let stepWorstMargin: f64 = Infinity;
    let stepWorstA: i32 = -1;
    let stepWorstB: i32 = -1;
    let stepStatus: i32 = 0;
    let stepViolations: i32 = 0;

    let pairIdx: i32 = 0;
    for (let i: i32 = 0; i < numParts; i++) {
      const aabbA = worldAabbsPtr + (<usize>i) * 48;
      const metaA = partsMetaPtr + ((<usize>i) << 6);
      const trisAPtr = load<u32>(metaA + 48) as usize;
      const numTrisA = load<i32>(metaA + 52);

      let marginA: f64 = 0.0;
      if (thermalMarginsPtr != 0) {
        const mIdxA = thermalMarginsMode == 1 ? s * numParts + i : i;
        marginA = load<f64>(thermalMarginsPtr + ((<usize>mIdxA) << 3));
        if (marginA < 0.0) marginA = 0.0;
      }

      for (let j: i32 = i + 1; j < numParts; j++) {
        const aabbB = worldAabbsPtr + (<usize>j) * 48;
        const metaB = partsMetaPtr + ((<usize>j) << 6);
        const trisBPtr = load<u32>(metaB + 48) as usize;
        const numTrisB = load<i32>(metaB + 52);

        let marginB: f64 = 0.0;
        if (thermalMarginsPtr != 0) {
          const mIdxB = thermalMarginsMode == 1 ? s * numParts + j : j;
          marginB = load<f64>(thermalMarginsPtr + ((<usize>mIdxB) << 3));
          if (marginB < 0.0) marginB = 0.0;
        }

        const reqClearance = load<f64>(pairReqPtr + ((<usize>pairIdx) << 3));
        pairIdx++;

        const aabbDist = cad_aabb_distance(aabbA, aabbB);
        let dist: f64 = aabbDist;
        let status: i32 = 0;

        if (aabbDist >= 0.0 && aabbDist >= reqClearance) {
          // Broadphase pruned: thermal-inflated AABBs already satisfy required clearance
          status = 0;
        } else if (trisAPtr != 0 && numTrisA > 0 && trisBPtr != 0 && numTrisB > 0) {
          const wTrisA = load<u32>(worldTrisPtrs + ((<usize>i) << 2)) as usize;
          if (load<u8>(transformedFlags + (<usize>i)) == 0) {
            const matA = transformsPtr + (((<usize>(s * numParts + i)) * 16) << 3);
            transformMeshTriangles(trisAPtr, numTrisA, matA, wTrisA);
            store<u8>(transformedFlags + (<usize>i), 1);
          }
          const wTrisB = load<u32>(worldTrisPtrs + ((<usize>j) << 2)) as usize;
          if (load<u8>(transformedFlags + (<usize>j)) == 0) {
            const matB = transformsPtr + (((<usize>(s * numParts + j)) * 16) << 3);
            transformMeshTriangles(trisBPtr, numTrisB, matB, wTrisB);
            store<u8>(transformedFlags + (<usize>j), 1);
          }

          const meshDist = cad_mesh_pair_min_clearance(numTrisA, wTrisA, numTrisB, wTrisB, 0.0);
          const thermalSum = marginA + marginB;
          if (meshDist <= 1e-9) {
            if (aabbDist < -1e-9 || thermalSum > 1e-9) {
              dist = thermalSum > 0.0 ? -thermalSum : 0.0;
              status = 1;
            } else {
              dist = 0.0;
              status = reqClearance > 0.0 ? 2 : 0;
            }
          } else {
            dist = meshDist - thermalSum;
            if (dist < 0.0) {
              status = 1;
            } else if (dist < reqClearance) {
              status = 2;
            } else {
              status = 0;
            }
          }
        } else {
          if (aabbDist < 0.0) status = 1;
          else if (aabbDist < reqClearance) status = 2;
          else status = 0;
        }

        const margin = dist - reqClearance;
        if (dist < stepMinDist) {
          stepMinDist = dist;
        }
        if (margin < stepWorstMargin) {
          stepWorstMargin = margin;
          stepWorstA = i;
          stepWorstB = j;
        }
        if (status != 0) {
          stepViolations++;
          totalViolations++;
          if (status == 1 || stepStatus == 0) {
            stepStatus = status;
          }
        }
      }
    }

    if (stepMinDist < globalMinDistance) {
      globalMinDistance = stepMinDist;
    }
    if (stepWorstMargin < globalWorstMargin) {
      globalWorstMargin = stepWorstMargin;
      globalWorstStep = s;
      globalWorstA = stepWorstA;
      globalWorstB = stepWorstB;
    }

    if (outStepHistoryPtr != 0) {
      const hBase = outStepHistoryPtr + ((<usize>s) << 5); // * 32
      store<i32>(hBase + 0, stepWorstA);
      store<i32>(hBase + 4, stepWorstB);
      store<i32>(hBase + 8, stepStatus);
      store<i32>(hBase + 12, stepViolations);
      store<f64>(hBase + 16, stepMinDist);
      store<f64>(hBase + 24, stepWorstMargin);
    }
  }

  if (outSummaryPtr != 0) {
    store<i32>(outSummaryPtr + 0, totalViolations);
    store<i32>(outSummaryPtr + 4, globalWorstStep);
    store<i32>(outSummaryPtr + 8, globalWorstA);
    store<i32>(outSummaryPtr + 12, globalWorstB);
    store<f64>(outSummaryPtr + 16, globalWorstMargin);
    store<f64>(outSummaryPtr + 24, globalMinDistance);
  }

  for (let p: i32 = 0; p < numParts; p++) {
    atomicChunkFree(load<u32>(worldTrisPtrs + ((<usize>p) << 2)) as usize);
  }
  atomicChunkFree(worldAabbsPtr);
  atomicChunkFree(worldTrisPtrs);
  atomicChunkFree(transformedFlags);
  atomicChunkFree(pairReqPtr);

  return totalViolations;
}

// ─────────────────────────────────────────────────────────────────────────────
// Constrained FABRIK Inverse Kinematics Solver
// ─────────────────────────────────────────────────────────────────────────────

@inline
function dist3(ax: f64, ay: f64, az: f64, bx: f64, by: f64, bz: f64): f64 {
  const dx = ax - bx;
  const dy = ay - by;
  const dz = az - bz;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

@inline
function constrainDirectionConeHinge(
  dxIn: f64,
  dyIn: f64,
  dzIn: f64,
  rx: f64,
  ry: f64,
  rz: f64,
  hasHinge: bool,
  hx: f64,
  hy: f64,
  hz: f64,
  hasCone: bool,
  maxConeAngleRad: f64,
  outDirPtr: usize,
): void {
  let dx = dxIn;
  let dy = dyIn;
  let dz = dzIn;

  if (hasHinge) {
    const dotH = dx * hx + dy * hy + dz * hz;
    dx -= dotH * hx;
    dy -= dotH * hy;
    dz -= dotH * hz;
    const pLen = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (pLen > 1e-9) {
      const invP = 1.0 / pLen;
      dx *= invP;
      dy *= invP;
      dz *= invP;
    } else {
      dx = rx;
      dy = ry;
      dz = rz;
    }
  }

  if (hasCone) {
    let maxAngle = maxConeAngleRad;
    if (maxAngle < 1e-4) maxAngle = 1e-4;
    else if (maxAngle > Math.PI) maxAngle = Math.PI;

    let dotR = dx * rx + dy * ry + dz * rz;
    if (dotR < -1.0) dotR = -1.0;
    else if (dotR > 1.0) dotR = 1.0;

    const angle = Math.acos(dotR);
    if (angle > maxAngle) {
      let tx = dx - dotR * rx;
      let ty = dy - dotR * ry;
      let tz = dz - dotR * rz;
      let tLen = Math.sqrt(tx * tx + ty * ty + tz * tz);
      if (tLen < 1e-9) {
        const ax: f64 = Math.abs(rx) < 0.9 ? 1.0 : 0.0;
        const ay: f64 = Math.abs(rx) < 0.9 ? 0.0 : 1.0;
        tx = -rz * ay;
        ty = rz * ax;
        tz = rx * ay - ry * ax;
        tLen = Math.sqrt(tx * tx + ty * ty + tz * tz);
        if (tLen < 1e-12) tLen = 1.0;
      }
      const invT = 1.0 / tLen;
      tx *= invT;
      ty *= invT;
      tz *= invT;

      const c = Math.cos(maxAngle);
      const s = Math.sin(maxAngle);
      dx = rx * c + tx * s;
      dy = ry * c + ty * s;
      dz = rz * c + tz * s;
      const dLen = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (dLen > 1e-12) {
        const invD = 1.0 / dLen;
        dx *= invD;
        dy *= invD;
        dz *= invD;
      } else {
        dx = rx;
        dy = ry;
        dz = rz;
      }
    }
  }

  store<f64>(outDirPtr + 0, dx);
  store<f64>(outDirPtr + 8, dy);
  store<f64>(outDirPtr + 16, dz);
}

/**
 * Constrained FABRIK (Forward And Backward Reaching Inverse Kinematics) solver for 3D serial
 * kinematic chains in WebAssembly linear memory, supporting per-joint cone angular limits and
 * optional planar hinge axis constraints.
 *
 * `jointsPtr`: in-place packed `f64` array of `numJoints * 3` coordinates (`[x0,y0,z0, ...]`,
 *   `numJoints * 24` bytes). On input: initial joint positions; on output: solved joint positions.
 * `targetPtr`: packed `f64` target `[tx, ty, tz]` (24 bytes).
 * `coneLimitsPtr`: optional (`0` = unconstrained) `(numJoints - 1)` `f64`s (`maxConeAngleRad` in
 *   `[0, PI)` for joint `i` constraining bone `i -> i+1`; `< 0` or `>= PI` disables cone clamping).
 * `hingeAxesPtr`: optional (`0` = no hinges) `(numJoints - 1) * 3` `f64`s (`[hx, hy, hz, ...]`;
 *   zero vector `[0, 0, 0]` disables hinge projection for that joint).
 * `rootDirPtr`: optional (`0` = initial bone `0 -> 1` direction) 3 `f64`s `[rx, ry, rz]`.
 * `tolerance`: convergence threshold (`<= 0` falls back to `1e-4`).
 * `maxIterations`: maximum FABRIK sweeps (`<= 0` evaluates initial residual with 0 iterations).
 * `outResultPtr`: optional (`0` to skip) 16-byte result block:
 *   - 0..3  (i32): `reached` (`1` if `residualDistance <= tolerance`, else `0`)
 *   - 4..7  (i32): `iterations`
 *   - 8..15 (f64): `residualDistance`
 *
 * Returns `1` if target reached within `tolerance`, `0` if not reached, or `-1` on invalid arguments.
 */
export function cad_fabrik_ik_solve(
  numJoints: i32,
  jointsPtr: usize,
  targetPtr: usize,
  coneLimitsPtr: usize,
  hingeAxesPtr: usize,
  rootDirPtr: usize,
  tolerance: f64,
  maxIterations: i32,
  outResultPtr: usize,
): i32 {
  if (numJoints <= 0 || jointsPtr == 0 || targetPtr == 0) {
    if (outResultPtr != 0) {
      store<i32>(outResultPtr + 0, 0);
      store<i32>(outResultPtr + 4, 0);
      store<f64>(outResultPtr + 8, 0.0);
    }
    return -1;
  }

  const tol = tolerance > 0.0 ? tolerance : 1e-4;
  const tx = load<f64>(targetPtr + 0);
  const ty = load<f64>(targetPtr + 8);
  const tz = load<f64>(targetPtr + 16);

  if (numJoints == 1) {
    const residual = dist3(load<f64>(jointsPtr + 0), load<f64>(jointsPtr + 8), load<f64>(jointsPtr + 16), tx, ty, tz);
    const reached: i32 = residual <= tol ? 1 : 0;
    if (outResultPtr != 0) {
      store<i32>(outResultPtr + 0, reached);
      store<i32>(outResultPtr + 4, 0);
      store<f64>(outResultPtr + 8, residual);
    }
    return reached;
  }

  const numBones = numJoints - 1;
  const lengthsPtr = atomicChunkAlloc(((<usize>numBones) << 3) as u32) as usize;
  const dirScratch = atomicChunkAlloc(24) as usize;
  if (lengthsPtr == 0 || dirScratch == 0) {
    atomicChunkFree(lengthsPtr);
    atomicChunkFree(dirScratch);
    return -1;
  }

  let totalLen: f64 = 0.0;
  for (let i: i32 = 0; i < numBones; i++) {
    const p0 = jointsPtr + (<usize>i) * 24;
    const p1 = jointsPtr + (<usize>(i + 1)) * 24;
    let bLen = dist3(
      load<f64>(p0 + 0),
      load<f64>(p0 + 8),
      load<f64>(p0 + 16),
      load<f64>(p1 + 0),
      load<f64>(p1 + 8),
      load<f64>(p1 + 16),
    );
    if (bLen < 1e-9) bLen = 1e-9;
    store<f64>(lengthsPtr + ((<usize>i) << 3), bLen);
    totalLen += bLen;
  }

  const rootX = load<f64>(jointsPtr + 0);
  const rootY = load<f64>(jointsPtr + 8);
  const rootZ = load<f64>(jointsPtr + 16);

  // Determine initial root reference direction
  let initDirX: f64 = 1.0;
  let initDirY: f64 = 0.0;
  let initDirZ: f64 = 0.0;
  if (rootDirPtr != 0) {
    const rx = load<f64>(rootDirPtr + 0);
    const ry = load<f64>(rootDirPtr + 8);
    const rz = load<f64>(rootDirPtr + 16);
    const rLen = Math.sqrt(rx * rx + ry * ry + rz * rz);
    if (rLen > 1e-12) {
      const inv = 1.0 / rLen;
      initDirX = rx * inv;
      initDirY = ry * inv;
      initDirZ = rz * inv;
    }
  } else {
    const dx = load<f64>(jointsPtr + 24) - rootX;
    const dy = load<f64>(jointsPtr + 32) - rootY;
    const dz = load<f64>(jointsPtr + 40) - rootZ;
    const dLen = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (dLen > 1e-12) {
      const inv = 1.0 / dLen;
      initDirX = dx * inv;
      initDirY = dy * inv;
      initDirZ = dz * inv;
    }
  }

  const endOff = (<usize>numBones) * 24;
  let iter: i32 = 0;

  // Unconstrained unreachable-target fast path
  const rootToTarget = dist3(rootX, rootY, rootZ, tx, ty, tz);
  if (coneLimitsPtr == 0 && hingeAxesPtr == 0 && maxIterations > 0 && rootToTarget >= totalLen) {
    const invD = rootToTarget > 1e-12 ? 1.0 / rootToTarget : 0.0;
    const dirX = (tx - rootX) * invD;
    const dirY = (ty - rootY) * invD;
    const dirZ = (tz - rootZ) * invD;
    for (let i: i32 = 0; i < numBones; i++) {
      const p0 = jointsPtr + (<usize>i) * 24;
      const p1 = jointsPtr + (<usize>(i + 1)) * 24;
      const len = load<f64>(lengthsPtr + ((<usize>i) << 3));
      store<f64>(p1 + 0, load<f64>(p0 + 0) + dirX * len);
      store<f64>(p1 + 8, load<f64>(p0 + 8) + dirY * len);
      store<f64>(p1 + 16, load<f64>(p0 + 16) + dirZ * len);
    }
    iter = 1;
  } else {
    for (; iter < maxIterations; iter++) {
      const curResidual = dist3(
        load<f64>(jointsPtr + endOff + 0),
        load<f64>(jointsPtr + endOff + 8),
        load<f64>(jointsPtr + endOff + 16),
        tx,
        ty,
        tz,
      );
      if (curResidual <= tol) break;

      // Forward pass: end-effector -> root
      store<f64>(jointsPtr + endOff + 0, tx);
      store<f64>(jointsPtr + endOff + 8, ty);
      store<f64>(jointsPtr + endOff + 16, tz);

      for (let i: i32 = numJoints - 2; i >= 0; i--) {
        const pi = jointsPtr + (<usize>i) * 24;
        const pj = jointsPtr + (<usize>(i + 1)) * 24;
        const pix = load<f64>(pi + 0);
        const piy = load<f64>(pi + 8);
        const piz = load<f64>(pi + 16);
        const pjx = load<f64>(pj + 0);
        const pjy = load<f64>(pj + 8);
        const pjz = load<f64>(pj + 16);
        let r = dist3(pix, piy, piz, pjx, pjy, pjz);
        if (r < 1e-12) r = 1e-12;
        const lam = load<f64>(lengthsPtr + ((<usize>i) << 3)) / r;
        const oml = 1.0 - lam;
        store<f64>(pi + 0, oml * pjx + lam * pix);
        store<f64>(pi + 8, oml * pjy + lam * piy);
        store<f64>(pi + 16, oml * pjz + lam * piz);
      }

      // Backward pass: root -> end-effector with angular cone/hinge clamping
      store<f64>(jointsPtr + 0, rootX);
      store<f64>(jointsPtr + 8, rootY);
      store<f64>(jointsPtr + 16, rootZ);

      let prevDirX = initDirX;
      let prevDirY = initDirY;
      let prevDirZ = initDirZ;

      for (let i: i32 = 0; i < numBones; i++) {
        const pi = jointsPtr + (<usize>i) * 24;
        const pj = jointsPtr + (<usize>(i + 1)) * 24;
        const pix = load<f64>(pi + 0);
        const piy = load<f64>(pi + 8);
        const piz = load<f64>(pi + 16);

        const rawX = load<f64>(pj + 0) - pix;
        const rawY = load<f64>(pj + 8) - piy;
        const rawZ = load<f64>(pj + 16) - piz;
        const rawLen = Math.sqrt(rawX * rawX + rawY * rawY + rawZ * rawZ);
        let dirX: f64 = 1.0;
        let dirY: f64 = 0.0;
        let dirZ: f64 = 0.0;
        if (rawLen > 1e-12) {
          const inv = 1.0 / rawLen;
          dirX = rawX * inv;
          dirY = rawY * inv;
          dirZ = rawZ * inv;
        }

        let hasHinge = false;
        let hx: f64 = 0.0;
        let hy: f64 = 0.0;
        let hz: f64 = 0.0;
        if (hingeAxesPtr != 0) {
          const hBase = hingeAxesPtr + (<usize>i) * 24;
          hx = load<f64>(hBase + 0);
          hy = load<f64>(hBase + 8);
          hz = load<f64>(hBase + 16);
          const hLen = Math.sqrt(hx * hx + hy * hy + hz * hz);
          if (hLen > 1e-12) {
            const invH = 1.0 / hLen;
            hx *= invH;
            hy *= invH;
            hz *= invH;
            hasHinge = true;
          }
        }

        let hasCone = false;
        let coneAngle: f64 = Math.PI;
        if (coneLimitsPtr != 0) {
          const limitVal = load<f64>(coneLimitsPtr + ((<usize>i) << 3));
          if (limitVal >= 0.0 && limitVal < Math.PI) {
            hasCone = true;
            coneAngle = limitVal;
          }
        }

        if (hasHinge || hasCone) {
          constrainDirectionConeHinge(
            dirX,
            dirY,
            dirZ,
            prevDirX,
            prevDirY,
            prevDirZ,
            hasHinge,
            hx,
            hy,
            hz,
            hasCone,
            coneAngle,
            dirScratch,
          );
          dirX = load<f64>(dirScratch + 0);
          dirY = load<f64>(dirScratch + 8);
          dirZ = load<f64>(dirScratch + 16);
        }

        const len = load<f64>(lengthsPtr + ((<usize>i) << 3));
        store<f64>(pj + 0, pix + dirX * len);
        store<f64>(pj + 8, piy + dirY * len);
        store<f64>(pj + 16, piz + dirZ * len);

        prevDirX = dirX;
        prevDirY = dirY;
        prevDirZ = dirZ;
      }
    }
  }

  const finalResidual = dist3(
    load<f64>(jointsPtr + endOff + 0),
    load<f64>(jointsPtr + endOff + 8),
    load<f64>(jointsPtr + endOff + 16),
    tx,
    ty,
    tz,
  );
  const reached: i32 = finalResidual <= tol ? 1 : 0;

  if (outResultPtr != 0) {
    store<i32>(outResultPtr + 0, reached);
    store<i32>(outResultPtr + 4, iter);
    store<f64>(outResultPtr + 8, finalResidual);
  }

  atomicChunkFree(lengthsPtr);
  atomicChunkFree(dirScratch);
  return reached;
}


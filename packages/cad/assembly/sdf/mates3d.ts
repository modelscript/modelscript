// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * In-WASM 3D Rigid-Body Assembly Mate Solver (SE(3) Levenberg-Marquardt).
 *
 * Solves coincident, coaxial, planar, and distance mates over rigid bodies
 * parameterized by `(tx, ty, tz, rx, ry, rz)` with zero GC allocations.
 */

export const MATES3D_MAX_BODIES: i32 = 32;
export const MATES3D_MAX_VARS: i32 = 192; // 32 * 6
export const MATES3D_MAX_MATES: i32 = 128;
export const MATES3D_MAX_EQS: i32 = 512;

export const MATE3D_COINCIDENT: u8 = 1;
export const MATE3D_COAXIAL: u8 = 2;
export const MATE3D_PLANAR: u8 = 3;
export const MATE3D_DISTANCE: u8 = 4;

// Body pose SoA (6 DOFs per body: tx, ty, tz, rx, ry, rz)
const bodyPose = new StaticArray<f64>(MATES3D_MAX_VARS);
const trialPose = new StaticArray<f64>(MATES3D_MAX_VARS);
const bodyFixed = new StaticArray<u8>(MATES3D_MAX_BODIES);
const freeVarList = new StaticArray<i32>(MATES3D_MAX_VARS);

// Mate definitions SoA
const mKind = new StaticArray<u8>(MATES3D_MAX_MATES);
const mBodyA = new StaticArray<u32>(MATES3D_MAX_MATES);
const mBodyB = new StaticArray<u32>(MATES3D_MAX_MATES);
const mPAx = new StaticArray<f64>(MATES3D_MAX_MATES);
const mPAy = new StaticArray<f64>(MATES3D_MAX_MATES);
const mPAz = new StaticArray<f64>(MATES3D_MAX_MATES);
const mNAx = new StaticArray<f64>(MATES3D_MAX_MATES);
const mNAy = new StaticArray<f64>(MATES3D_MAX_MATES);
const mNAz = new StaticArray<f64>(MATES3D_MAX_MATES);
const mPBx = new StaticArray<f64>(MATES3D_MAX_MATES);
const mPBy = new StaticArray<f64>(MATES3D_MAX_MATES);
const mPBz = new StaticArray<f64>(MATES3D_MAX_MATES);
const mNBx = new StaticArray<f64>(MATES3D_MAX_MATES);
const mNBy = new StaticArray<f64>(MATES3D_MAX_MATES);
const mNBz = new StaticArray<f64>(MATES3D_MAX_MATES);
const mVal = new StaticArray<f64>(MATES3D_MAX_MATES);

// Solver scratch arrays
const resA = new StaticArray<f64>(MATES3D_MAX_EQS);
const resB = new StaticArray<f64>(MATES3D_MAX_EQS);
const resPert = new StaticArray<f64>(MATES3D_MAX_EQS);
const jacMat = new StaticArray<f64>(MATES3D_MAX_EQS * MATES3D_MAX_VARS);
const normMat = new StaticArray<f64>(MATES3D_MAX_VARS * MATES3D_MAX_VARS);
const rhsVec = new StaticArray<f64>(MATES3D_MAX_VARS);
const stepVec = new StaticArray<f64>(MATES3D_MAX_VARS);

let bodyCount: u32 = 0;
let mateCount: u32 = 0;
let outResidual: f64 = 0.0;
let outIterations: u32 = 0;

// Scratch transformed outputs
let tfX: f64 = 0.0;
let tfY: f64 = 0.0;
let tfZ: f64 = 0.0;

@inline
function transformEulerXYZ(
  pose: StaticArray<f64>,
  bodyIdx: u32,
  lx: f64,
  ly: f64,
  lz: f64,
  includeTrans: bool,
): void {
  const base = <i32>bodyIdx * 6;
  const rx = unchecked(pose[base + 3]);
  const ry = unchecked(pose[base + 4]);
  const rz = unchecked(pose[base + 5]);

  const cx = Math.cos(rx);
  const sx = Math.sin(rx);
  const cy = Math.cos(ry);
  const sy = Math.sin(ry);
  const cz = Math.cos(rz);
  const sz = Math.sin(rz);

  // R_x
  const y1 = cx * ly - sx * lz;
  const z1 = sx * ly + cx * lz;
  // R_y
  const x2 = cy * lx + sy * z1;
  const z2 = -sy * lx + cy * z1;
  // R_z
  let x3 = cz * x2 - sz * y1;
  let y3 = sz * x2 + cz * y1;
  let z3 = z2;

  if (includeTrans) {
    x3 += unchecked(pose[base]);
    y3 += unchecked(pose[base + 1]);
    z3 += unchecked(pose[base + 2]);
  }
  tfX = x3;
  tfY = y3;
  tfZ = z3;
}

export function mates3dReset(): void {
  bodyCount = 0;
  mateCount = 0;
  outResidual = 0.0;
  outIterations = 0;
}

export function mates3dAllocBody(
  tx: f64,
  ty: f64,
  tz: f64,
  rx: f64,
  ry: f64,
  rz: f64,
  isFixed: u8,
): u32 {
  if (bodyCount >= <u32>MATES3D_MAX_BODIES) return 0xffffffff;
  const idx = bodyCount;
  bodyCount = idx + 1;
  const base = <i32>idx * 6;
  unchecked((bodyPose[base] = tx));
  unchecked((bodyPose[base + 1] = ty));
  unchecked((bodyPose[base + 2] = tz));
  unchecked((bodyPose[base + 3] = rx));
  unchecked((bodyPose[base + 4] = ry));
  unchecked((bodyPose[base + 5] = rz));
  unchecked((bodyFixed[idx] = isFixed));
  return idx;
}

export function mates3dAddMate(
  kind: u8,
  bodyA: u32,
  bodyB: u32,
  pAx: f64,
  pAy: f64,
  pAz: f64,
  nAx: f64,
  nAy: f64,
  nAz: f64,
  pBx: f64,
  pBy: f64,
  pBz: f64,
  nBx: f64,
  nBy: f64,
  nBz: f64,
  value: f64,
): u32 {
  if (mateCount >= <u32>MATES3D_MAX_MATES) return 0xffffffff;
  const idx = mateCount;
  mateCount = idx + 1;
  unchecked((mKind[idx] = kind));
  unchecked((mBodyA[idx] = bodyA));
  unchecked((mBodyB[idx] = bodyB));
  unchecked((mPAx[idx] = pAx));
  unchecked((mPAy[idx] = pAy));
  unchecked((mPAz[idx] = pAz));
  const la = Math.sqrt(nAx * nAx + nAy * nAy + nAz * nAz) || 1.0;
  unchecked((mNAx[idx] = nAx / la));
  unchecked((mNAy[idx] = nAy / la));
  unchecked((mNAz[idx] = nAz / la));
  unchecked((mPBx[idx] = pBx));
  unchecked((mPBy[idx] = pBy));
  unchecked((mPBz[idx] = pBz));
  const lb = Math.sqrt(nBx * nBx + nBy * nBy + nBz * nBz) || 1.0;
  unchecked((mNBx[idx] = nBx / lb));
  unchecked((mNBy[idx] = nBy / lb));
  unchecked((mNBz[idx] = nBz / lb));
  unchecked((mVal[idx] = value));
  return idx;
}

function evalMates(pose: StaticArray<f64>, res: StaticArray<f64>): i32 {
  let row: i32 = 0;
  const mc: i32 = <i32>mateCount;

  for (let i: i32 = 0; i < mc; i++) {
    const kind = unchecked(mKind[i]);
    const bA = unchecked(mBodyA[i]);
    const bB = unchecked(mBodyB[i]);

    transformEulerXYZ(pose, bA, unchecked(mPAx[i]), unchecked(mPAy[i]), unchecked(mPAz[i]), true);
    const pax = tfX, pay = tfY, paz = tfZ;

    transformEulerXYZ(pose, bB, unchecked(mPBx[i]), unchecked(mPBy[i]), unchecked(mPBz[i]), true);
    const pbx = tfX, pby = tfY, pbz = tfZ;

    const dx = pbx - pax;
    const dy = pby - pay;
    const dz = pbz - paz;

    if (kind == MATE3D_COINCIDENT) {
      if (row + 3 > MATES3D_MAX_EQS) break;
      unchecked((res[row++] = dx));
      unchecked((res[row++] = dy));
      unchecked((res[row++] = dz));
    } else if (kind == MATE3D_DISTANCE) {
      if (row + 1 > MATES3D_MAX_EQS) break;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      unchecked((res[row++] = dist - unchecked(mVal[i])));
    } else if (kind == MATE3D_COAXIAL || kind == MATE3D_PLANAR) {
      transformEulerXYZ(pose, bA, unchecked(mNAx[i]), unchecked(mNAy[i]), unchecked(mNAz[i]), false);
      const nax = tfX, nay = tfY, naz = tfZ;

      transformEulerXYZ(pose, bB, unchecked(mNBx[i]), unchecked(mNBy[i]), unchecked(mNBz[i]), false);
      const nbx = tfX, nby = tfY, nbz = tfZ;

      const cx = nay * nbz - naz * nby;
      const cy = naz * nbx - nax * nbz;
      const cz = nax * nby - nay * nbx;

      if (kind == MATE3D_PLANAR) {
        if (row + 4 > MATES3D_MAX_EQS) break;
        const proj = nax * dx + nay * dy + naz * dz;
        unchecked((res[row++] = proj - unchecked(mVal[i])));
        unchecked((res[row++] = cx));
        unchecked((res[row++] = cy));
        unchecked((res[row++] = cz));
      } else {
        // MATE3D_COAXIAL: axis alignment + zero perpendicular offset
        if (row + 6 > MATES3D_MAX_EQS) break;
        const along = nax * dx + nay * dy + naz * dz;
        unchecked((res[row++] = dx - along * nax));
        unchecked((res[row++] = dy - along * nay));
        unchecked((res[row++] = dz - along * naz));
        unchecked((res[row++] = cx));
        unchecked((res[row++] = cy));
        unchecked((res[row++] = cz));
      }
    }
  }
  return row;
}

function solveDense(n: i32): bool {
  for (let k: i32 = 0; k < n; k++) {
    let pivRow = k;
    let pivAbs = Math.abs(unchecked(normMat[k * n + k]));
    for (let r = k + 1; r < n; r++) {
      const av = Math.abs(unchecked(normMat[r * n + k]));
      if (av > pivAbs) {
        pivAbs = av;
        pivRow = r;
      }
    }
    if (pivAbs < 1e-18) return false;
    if (pivRow != k) {
      for (let c = k; c < n; c++) {
        const tmp = unchecked(normMat[k * n + c]);
        unchecked((normMat[k * n + c] = unchecked(normMat[pivRow * n + c])));
        unchecked((normMat[pivRow * n + c] = tmp));
      }
      const tr = unchecked(rhsVec[k]);
      unchecked((rhsVec[k] = unchecked(rhsVec[pivRow])));
      unchecked((rhsVec[pivRow] = tr));
    }

    const diag = unchecked(normMat[k * n + k]);
    const rk = unchecked(rhsVec[k]);
    for (let r = k + 1; r < n; r++) {
      const factor = unchecked(normMat[r * n + k]) / diag;
      if (factor == 0.0) continue;
      for (let c = k + 1; c < n; c++) {
        unchecked((normMat[r * n + c] -= factor * unchecked(normMat[k * n + c])));
      }
      unchecked((rhsVec[r] -= factor * rk));
    }
  }

  for (let k = n - 1; k >= 0; k--) {
    let sum = unchecked(rhsVec[k]);
    for (let c = k + 1; c < n; c++) {
      sum -= unchecked(normMat[k * n + c]) * unchecked(stepVec[c]);
    }
    unchecked((stepVec[k] = sum / unchecked(normMat[k * n + k])));
  }
  return true;
}

export function mates3dSolve(maxIter: u32, tol: f64): i32 {
  let freeCount: i32 = 0;
  const bc: i32 = <i32>bodyCount;
  for (let b: i32 = 0; b < bc; b++) {
    if (unchecked(bodyFixed[b]) == 0) {
      for (let d: i32 = 0; d < 6; d++) {
        unchecked((freeVarList[freeCount++] = b * 6 + d));
      }
    }
  }

  let eqCount = evalMates(bodyPose, resA);
  let cost: f64 = 0.0;
  let maxRes: f64 = 0.0;
  for (let r: i32 = 0; r < eqCount; r++) {
    const rv = unchecked(resA[r]);
    cost += 0.5 * rv * rv;
    const ar = Math.abs(rv);
    if (ar > maxRes) maxRes = ar;
  }

  outIterations = 0;
  if (freeCount > 0 && eqCount > 0) {
    let lambda: f64 = 1e-3;
    const eps: f64 = 1e-6;
    const invEps: f64 = 1.0 / eps;
    const maxI: i32 = <i32>maxIter;
    const totalVars = bc * 6;

    for (let iter: i32 = 0; iter < maxI; iter++) {
      if (maxRes <= tol) break;

      // Forward/central finite-difference Jacobian over active rigid DOFs
      for (let c: i32 = 0; c < freeCount; c++) {
        const vIdx = unchecked(freeVarList[c]);
        const orig = unchecked(bodyPose[vIdx]);
        unchecked((bodyPose[vIdx] = orig + eps));
        evalMates(bodyPose, resPert);
        unchecked((bodyPose[vIdx] = orig));
        for (let r: i32 = 0; r < eqCount; r++) {
          unchecked((jacMat[r * freeCount + c] = (unchecked(resPert[r]) - unchecked(resA[r])) * invEps));
        }
      }

      for (let c1: i32 = 0; c1 < freeCount; c1++) {
        let gSum: f64 = 0.0;
        for (let r: i32 = 0; r < eqCount; r++) {
          gSum -= unchecked(jacMat[r * freeCount + c1]) * unchecked(resA[r]);
        }
        unchecked((rhsVec[c1] = gSum));

        for (let c2 = c1; c2 < freeCount; c2++) {
          let sum: f64 = 0.0;
          for (let r: i32 = 0; r < eqCount; r++) {
            sum += unchecked(jacMat[r * freeCount + c1]) * unchecked(jacMat[r * freeCount + c2]);
          }
          if (c1 == c2) {
            const ds = sum > 1.0 ? sum : 1.0;
            sum += lambda * ds;
          }
          unchecked((normMat[c1 * freeCount + c2] = sum));
          if (c1 != c2) {
            unchecked((normMat[c2 * freeCount + c1] = sum));
          }
        }
      }

      if (!solveDense(freeCount)) {
        lambda *= 10.0;
        if (lambda > 1e10) break;
        outIterations++;
        continue;
      }

      for (let v: i32 = 0; v < totalVars; v++) {
        unchecked((trialPose[v] = unchecked(bodyPose[v])));
      }
      for (let c: i32 = 0; c < freeCount; c++) {
        const vIdx = unchecked(freeVarList[c]);
        unchecked((trialPose[vIdx] += unchecked(stepVec[c])));
      }

      evalMates(trialPose, resB);
      let trialCost: f64 = 0.0;
      let trialMax: f64 = 0.0;
      for (let r: i32 = 0; r < eqCount; r++) {
        const rv = unchecked(resB[r]);
        trialCost += 0.5 * rv * rv;
        const ar = Math.abs(rv);
        if (ar > trialMax) trialMax = ar;
      }

      if (trialCost < cost || trialMax <= tol) {
        for (let v: i32 = 0; v < totalVars; v++) {
          unchecked((bodyPose[v] = unchecked(trialPose[v])));
        }
        for (let r: i32 = 0; r < eqCount; r++) {
          unchecked((resA[r] = unchecked(resB[r])));
        }
        cost = trialCost;
        maxRes = trialMax;
        lambda = lambda * 0.3;
        if (lambda < 1e-12) lambda = 1e-12;
      } else {
        lambda *= 5.0;
        if (lambda > 1e10) break;
      }
      outIterations++;
    }
  }

  outResidual = maxRes;
  return maxRes <= tol ? 1 : 0;
}

export function mates3dGetBodyTx(bodyIdx: u32): f64 {
  return bodyIdx < bodyCount ? unchecked(bodyPose[<i32>bodyIdx * 6]) : 0.0;
}

export function mates3dGetBodyTy(bodyIdx: u32): f64 {
  return bodyIdx < bodyCount ? unchecked(bodyPose[<i32>bodyIdx * 6 + 1]) : 0.0;
}

export function mates3dGetBodyTz(bodyIdx: u32): f64 {
  return bodyIdx < bodyCount ? unchecked(bodyPose[<i32>bodyIdx * 6 + 2]) : 0.0;
}

export function mates3dGetBodyRx(bodyIdx: u32): f64 {
  return bodyIdx < bodyCount ? unchecked(bodyPose[<i32>bodyIdx * 6 + 3]) : 0.0;
}

export function mates3dGetBodyRy(bodyIdx: u32): f64 {
  return bodyIdx < bodyCount ? unchecked(bodyPose[<i32>bodyIdx * 6 + 4]) : 0.0;
}

export function mates3dGetBodyRz(bodyIdx: u32): f64 {
  return bodyIdx < bodyCount ? unchecked(bodyPose[<i32>bodyIdx * 6 + 5]) : 0.0;
}

export function mates3dGetResidual(): f64 {
  return outResidual;
}

export function mates3dGetIterations(): u32 {
  return outIterations;
}

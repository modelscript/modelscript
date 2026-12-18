// SPDX-License-Identifier: AGPL-3.0-or-later
// Polynomial Zonotope Reachability & Quadratic Lyapunov/Barrier Verification:
// - PolyZonotope: sparse exponent matrix + center c + dependent G + independent GI
// - verifyQuadraticBarrier: Lyapunov/barrier PD & Lie-derivative ND verification

import { stdScratchAlloc as scratchAlloc, stdScratchMark as scratchMark, stdScratchReset as scratchReset } from "../alloc/arena";
import { stdAlloc } from "../alloc/arena";
import { choleskyFactorF64, jacobiEigenSymF64 } from "../linalg/linalg";
import { fabs, fmax } from "../math/elementary";

// ============================================================================
// 1. Polynomial Zonotope (PolyZonotope)
// ============================================================================

export struct PolyZonotope {
  dim: i32;
  numFactors: i32;
  numDep: i32;
  numIndep: i32;
  cPtr: ptr<f64>;  // dim
  gPtr: ptr<f64>;  // numDep * dim (column col at col * dim + row)
  giPtr: ptr<f64>; // numIndep * dim (column col at col * dim + row)
  ePtr: ptr<i32>;  // numDep * numFactors (column col at col * numFactors + factor)
}

@inline
function zeroF64(dst: ptr<f64>, len: i32): void {
  for (let i: i32 = 0; i < len; i += 1) dst[i] = 0.0;
}

@inline
function zeroI32(dst: ptr<i32>, len: i32): void {
  for (let i: i32 = 0; i < len; i += 1) dst[i] = 0;
}

export function pzNew(dim: i32, numFactors: i32, numDep: i32, numIndep: i32): usize {
  let n: i32 = dim if dim > 0 else 1;
  let p: i32 = numFactors if numFactors > 0 else 1;
  let h: i32 = numDep if numDep > 0 else 0;
  let q: i32 = numIndep if numIndep > 0 else 0;

  let pzp: usize = stdAlloc(sizeof(PolyZonotope) as i32);
  let pz: PolyZonotope = (pzp as PolyZonotope);
  pz.dim = n;
  pz.numFactors = p;
  pz.numDep = h;
  pz.numIndep = q;

  let gLen: i32 = h * n if h * n > 0 else 1;
  let giLen: i32 = q * n if q * n > 0 else 1;
  let eLen: i32 = h * p if h * p > 0 else 1;

  pz.cPtr = stdAlloc(n * 8) as ptr<f64>;
  pz.gPtr = stdAlloc(gLen * 8) as ptr<f64>;
  pz.giPtr = stdAlloc(giLen * 8) as ptr<f64>;
  pz.ePtr = stdAlloc(eLen * 4) as ptr<i32>;

  zeroF64(pz.cPtr, n);
  zeroF64(pz.gPtr, gLen);
  zeroF64(pz.giPtr, giLen);
  zeroI32(pz.ePtr, eLen);
  return pzp;
}

export function pzFromBox(dim: i32, lo: ptr<f64>, hi: ptr<f64>): usize {
  let n: i32 = dim if dim > 0 else 1;
  let depCnt: i32 = 0;
  for (let i: i32 = 0; i < n; i += 1) {
    if (0.5 * (hi[i] - lo[i]) > 0.0) depCnt += 1;
  }
  let pzp: usize = pzNew(n, n, depCnt, 0);
  let pz: PolyZonotope = (pzp as PolyZonotope);
  let col: i32 = 0;
  for (let i: i32 = 0; i < n; i += 1) {
    pz.cPtr[i] = 0.5 * (lo[i] + hi[i]);
    let rad: f64 = 0.5 * (hi[i] - lo[i]);
    if (rad > 0.0) {
      pz.gPtr[col * n + i] = rad;
      pz.ePtr[col * n + i] = 1;
      col += 1;
    }
  }
  return pzp;
}

export function pzMinkowskiSum(pz1Ptr: usize, pz2Ptr: usize): usize {
  let a: PolyZonotope = (pz1Ptr as PolyZonotope);
  let b: PolyZonotope = (pz2Ptr as PolyZonotope);
  let n: i32 = a.dim;
  let p1: i32 = a.numFactors;
  let p2: i32 = b.numFactors;
  let pOut: i32 = p1 + p2;
  let hOut: i32 = a.numDep + b.numDep;
  let qOut: i32 = a.numIndep + b.numIndep;

  let resPtr: usize = pzNew(n, pOut, hOut, qOut);
  let res: PolyZonotope = (resPtr as PolyZonotope);

  for (let i: i32 = 0; i < n; i += 1) {
    res.cPtr[i] = a.cPtr[i] + b.cPtr[i];
  }
  for (let col: i32 = 0; col < a.numDep; col += 1) {
    for (let i: i32 = 0; i < n; i += 1) {
      res.gPtr[col * n + i] = a.gPtr[col * n + i];
    }
    for (let f: i32 = 0; f < p1; f += 1) {
      res.ePtr[col * pOut + f] = a.ePtr[col * p1 + f];
    }
  }
  for (let col: i32 = 0; col < b.numDep; col += 1) {
    let dstCol: i32 = a.numDep + col;
    for (let i: i32 = 0; i < n; i += 1) {
      res.gPtr[dstCol * n + i] = b.gPtr[col * n + i];
    }
    for (let f: i32 = 0; f < p2; f += 1) {
      res.ePtr[dstCol * pOut + p1 + f] = b.ePtr[col * p2 + f];
    }
  }
  for (let col: i32 = 0; col < a.numIndep; col += 1) {
    for (let i: i32 = 0; i < n; i += 1) {
      res.giPtr[col * n + i] = a.giPtr[col * n + i];
    }
  }
  for (let col: i32 = 0; col < b.numIndep; col += 1) {
    let dstCol: i32 = a.numIndep + col;
    for (let i: i32 = 0; i < n; i += 1) {
      res.giPtr[dstCol * n + i] = b.giPtr[col * n + i];
    }
  }
  return resPtr;
}

export function pzLinearMap(pzPtr: usize, outDim: i32, mat: ptr<f64>, offset: ptr<f64>): usize {
  let pz: PolyZonotope = (pzPtr as PolyZonotope);
  let n: i32 = pz.dim;
  let m: i32 = outDim if outDim > 0 else 1;
  let resPtr: usize = pzNew(m, pz.numFactors, pz.numDep, pz.numIndep);
  let res: PolyZonotope = (resPtr as PolyZonotope);

  for (let i: i32 = 0; i < m; i += 1) {
    let s: f64 = offset[i] if (offset as usize) != (0usize) else 0.0;
    for (let j: i32 = 0; j < n; j += 1) {
      s += mat[i * n + j] * pz.cPtr[j];
    }
    res.cPtr[i] = s;
  }

  for (let col: i32 = 0; col < pz.numDep; col += 1) {
    for (let i: i32 = 0; i < m; i += 1) {
      let s: f64 = 0.0;
      for (let j: i32 = 0; j < n; j += 1) {
        s += mat[i * n + j] * pz.gPtr[col * n + j];
      }
      res.gPtr[col * m + i] = s;
    }
    for (let f: i32 = 0; f < pz.numFactors; f += 1) {
      res.ePtr[col * pz.numFactors + f] = pz.ePtr[col * pz.numFactors + f];
    }
  }

  for (let col: i32 = 0; col < pz.numIndep; col += 1) {
    for (let i: i32 = 0; i < m; i += 1) {
      let s: f64 = 0.0;
      for (let j: i32 = 0; j < n; j += 1) {
        s += mat[i * n + j] * pz.giPtr[col * n + j];
      }
      res.giPtr[col * m + i] = s;
    }
  }
  return resPtr;
}

function pzFindOrInsertExp(
  res: PolyZonotope,
  candExp: ptr<i32>,
  p: i32,
  maxDep: i32
): i32 {
  for (let col: i32 = 0; col < res.numDep; col += 1) {
    let eq: bool = true;
    let off: i32 = col * p;
    for (let f: i32 = 0; f < p; f += 1) {
      if (res.ePtr[off + f] != candExp[f]) {
        eq = false;
        break;
      }
    }
    if (eq) return col;
  }
  if (res.numDep >= maxDep) return -1;
  let newCol: i32 = res.numDep;
  let off: i32 = newCol * p;
  for (let f: i32 = 0; f < p; f += 1) {
    res.ePtr[off + f] = candExp[f];
  }
  res.numDep = newCol + 1;
  return newCol;
}

// Element-wise quadratic map y_i = scale * x_i^2 preserving polynomial exponent dependencies.
export function pzQuadraticScale(pzPtr: usize, scale: f64): usize {
  let pz: PolyZonotope = (pzPtr as PolyZonotope);
  let n: i32 = pz.dim;
  let p: i32 = pz.numFactors;
  let h: i32 = pz.numDep;
  let maxDep: i32 = h + (h * (h + 1)) / 2;
  let hasIndep: i32 = 1 if pz.numIndep > 0 else 0;

  let resPtr: usize = pzNew(n, p, maxDep, hasIndep * n);
  let res: PolyZonotope = (resPtr as PolyZonotope);
  res.numDep = 0;

  let mark: usize = scratchMark();
  let expBuf: ptr<i32> = scratchAlloc(p * 4) as ptr<i32>;

  for (let i: i32 = 0; i < n; i += 1) {
    res.cPtr[i] = scale * pz.cPtr[i] * pz.cPtr[i];
  }

  // Linear terms: 2 * scale * c_i * g_{a,i}
  for (let a: i32 = 0; a < h; a += 1) {
    for (let f: i32 = 0; f < p; f += 1) {
      expBuf[f] = pz.ePtr[a * p + f];
    }
    let colIdx: i32 = pzFindOrInsertExp(res, expBuf, p, maxDep);
    if (colIdx >= 0) {
      for (let i: i32 = 0; i < n; i += 1) {
        res.gPtr[colIdx * n + i] += 2.0 * scale * pz.cPtr[i] * pz.gPtr[a * n + i];
      }
    }
  }

  // Quadratic terms: scale * g_{a,i} * g_{b,i} (multiplied by 2 when a < b)
  for (let a: i32 = 0; a < h; a += 1) {
    for (let b: i32 = a; b < h; b += 1) {
      for (let f: i32 = 0; f < p; f += 1) {
        expBuf[f] = pz.ePtr[a * p + f] + pz.ePtr[b * p + f];
      }
      let colIdx: i32 = pzFindOrInsertExp(res, expBuf, p, maxDep);
      let mult: f64 = scale if a == b else 2.0 * scale;
      if (colIdx >= 0) {
        for (let i: i32 = 0; i < n; i += 1) {
          res.gPtr[colIdx * n + i] += mult * pz.gPtr[a * n + i] * pz.gPtr[b * n + i];
        }
      }
    }
  }

  // Bound independent generator cross/square terms into GI_out
  if (pz.numIndep > 0) {
    let absScale: f64 = fabs(scale);
    for (let i: i32 = 0; i < n; i += 1) {
      let depRad: f64 = 0.0;
      for (let a: i32 = 0; a < h; a += 1) depRad += fabs(pz.gPtr[a * n + i]);
      let indepRad: f64 = 0.0;
      for (let j: i32 = 0; j < pz.numIndep; j += 1) indepRad += fabs(pz.giPtr[j * n + i]);
      let bound: f64 = absScale * (2.0 * (fabs(pz.cPtr[i]) + depRad) * indepRad + indepRad * indepRad);
      res.giPtr[i * n + i] = bound;
    }
  }

  scratchReset(mark);
  return resPtr;
}

export function pzEncloseBox(pzPtr: usize, outLo: ptr<f64>, outHi: ptr<f64>): void {
  if (pzPtr == (0usize)) return;
  let pz: PolyZonotope = (pzPtr as PolyZonotope);
  let n: i32 = pz.dim;
  let p: i32 = pz.numFactors;

  for (let i: i32 = 0; i < n; i += 1) {
    outLo[i] = pz.cPtr[i];
    outHi[i] = pz.cPtr[i];
  }

  for (let col: i32 = 0; col < pz.numDep; col += 1) {
    let allEven: bool = true;
    let eOff: i32 = col * p;
    for (let f: i32 = 0; f < p; f += 1) {
      if ((pz.ePtr[eOff + f] & 1) == 1) {
        allEven = false;
        break;
      }
    }
    let gOff: i32 = col * n;
    if (allEven) {
      for (let i: i32 = 0; i < n; i += 1) {
        let v: f64 = pz.gPtr[gOff + i];
        if (v >= 0.0) outHi[i] += v;
        else outLo[i] += v;
      }
    } else {
      for (let i: i32 = 0; i < n; i += 1) {
        let av: f64 = fabs(pz.gPtr[gOff + i]);
        outLo[i] -= av;
        outHi[i] += av;
      }
    }
  }

  for (let col: i32 = 0; col < pz.numIndep; col += 1) {
    let giOff: i32 = col * n;
    for (let i: i32 = 0; i < n; i += 1) {
      let av: f64 = fabs(pz.giPtr[giOff + i]);
      outLo[i] -= av;
      outHi[i] += av;
    }
  }
}

// ============================================================================
// 2. Quadratic Lyapunov / Barrier Verification (verifyQuadraticBarrier)
// ============================================================================

function checkSymPd(n: i32, mSym: ptr<f64>, eigWork: ptr<f64>, eigVals: ptr<f64>, eigVecs: ptr<f64>): bool {
  // Fast Gershgorin lower-bound check
  let gMin: f64 = 1.0e300;
  for (let i: i32 = 0; i < n; i += 1) {
    let rowOff: i32 = i * n;
    let diag: f64 = mSym[rowOff + i];
    let offSum: f64 = 0.0;
    for (let j: i32 = 0; j < n; j += 1) {
      if (j != i) offSum += fabs(mSym[rowOff + j]);
    }
    let lb: f64 = diag - offSum;
    if (lb < gMin) gMin = lb;
  }
  if (gMin > 1.0e-12) return true;

  // Exact Cholesky + Jacobi eigen-margin check when Gershgorin is inconclusive
  for (let i: i32 = 0; i < n * n; i += 1) eigWork[i] = mSym[i];
  if (!choleskyFactorF64(n, eigWork)) return false;

  for (let i: i32 = 0; i < n * n; i += 1) eigWork[i] = mSym[i];
  jacobiEigenSymF64(n, eigWork, eigVals, eigVecs, 64 * n * n);
  for (let i: i32 = 0; i < n; i += 1) {
    if (eigVals[i] <= 1.0e-12) return false;
  }
  return true;
}

// Verifies positive-definiteness of Lyapunov/barrier matrix P and strict negativity
// of Lie derivative Q = P * A + A^T * P via Gershgorin & eigenvalue margin checks.
// Returns 1 if certified, 0 if counterexample.
export function verifyQuadraticBarrier(
  n: i32,
  pMat: ptr<f64>,
  fMat: ptr<f64>,
  rSafe: f64,
  xSampleRadius: f64
): i32 {
  if (n <= 0 || (pMat as usize) == (0usize) || (fMat as usize) == (0usize) || rSafe < 0.0 || xSampleRadius < 0.0) {
    return 0;
  }

  let mark: usize = scratchMark();
  let pSym: ptr<f64> = scratchAlloc(n * n * 8) as ptr<f64>;
  let negQ: ptr<f64> = scratchAlloc(n * n * 8) as ptr<f64>;
  let eigWork: ptr<f64> = scratchAlloc(n * n * 8) as ptr<f64>;
  let eigVecs: ptr<f64> = scratchAlloc(n * n * 8) as ptr<f64>;
  let eigVals: ptr<f64> = scratchAlloc(n * 8) as ptr<f64>;

  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = 0; j < n; j += 1) {
      pSym[i * n + j] = 0.5 * (pMat[i * n + j] + pMat[j * n + i]);
    }
  }

  if (!checkSymPd(n, pSym, eigWork, eigVals, eigVecs)) {
    scratchReset(mark);
    return 0;
  }

  // Compute -Q = -(P * A + A^T * P) and check positive-definiteness of -Q
  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = 0; j < n; j += 1) {
      let pa: f64 = 0.0;
      let atp: f64 = 0.0;
      for (let k: i32 = 0; k < n; k += 1) {
        pa += pSym[i * n + k] * fMat[k * n + j];
        atp += fMat[k * n + i] * pSym[k * n + j];
      }
      negQ[i * n + j] = -(pa + atp);
    }
  }
  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = i + 1; j < n; j += 1) {
      let avg: f64 = 0.5 * (negQ[i * n + j] + negQ[j * n + i]);
      negQ[i * n + j] = avg;
      negQ[j * n + i] = avg;
    }
  }

  let okLie: bool = checkSymPd(n, negQ, eigWork, eigVals, eigVecs);
  scratchReset(mark);
  return 1 if okLie else 0;
}

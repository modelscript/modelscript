// SPDX-License-Identifier: AGPL-3.0-or-later
// Control Synthesis & Frequency-Domain Analysis:
// - Discrete LQR Riccati Iteration (ctrlLqrDare)
// - State-Space Frequency Response G(j*w) (ctrlFreqRespSiso)
// - CBF-CLF Safety Filter Projection (ctrlCbfSafetyFilter)

import { stdAlloc } from "../alloc/arena";
import { luFactorF64, luSolveF64 } from "../linalg/linalg";
import { atan2F64, sqrtF64 } from "../math/elementary";

// Computes SISO frequency response G(j*omega) = c * (j*omega*I - A)^-1 * b + d.
// Outputs magOut[0] = |G| and phaseOut[0] = arg(G) in radians.
export function ctrlFreqRespSiso(
  n: i32,
  aMat: ptr<f64>,
  bVec: ptr<f64>,
  cVec: ptr<f64>,
  dVal: f64,
  omega: f64,
  magOut: ptr<f64>,
  phaseOut: ptr<f64>
): bool {
  if (n <= 0) return false;
  let n2: i32 = 2 * n;
  // Build real 2n x 2n block system for (j*w*I - A) * (xr + j*xi) = (b + j*0):
  // [ -A,   -w*I ] [xr]   [b]
  // [  w*I, -A   ] [xi] = [0]
  let mMat: ptr<f64> = stdAlloc(n2 * n2 * 8) as ptr<f64>;
  let rhs: ptr<f64> = stdAlloc(n2 * 8) as ptr<f64>;
  let sol: ptr<f64> = stdAlloc(n2 * 8) as ptr<f64>;
  let piv: ptr<i32> = stdAlloc(n2 * 4) as ptr<i32>;

  for (let r: i32 = 0; r < n; r += 1) {
    for (let c: i32 = 0; c < n; c += 1) {
      let aVal: f64 = aMat[r * n + c];
      mMat[r * n2 + c] = -aVal;
      mMat[(r + n) * n2 + (c + n)] = -aVal;
      if (r == c) {
        mMat[r * n2 + (c + n)] = -omega;
        mMat[(r + n) * n2 + c] = omega;
      }
    }
    rhs[r] = bVec[r];
    rhs[r + n] = 0.0;
  }

  if (!luFactorF64(n2, mMat, piv)) return false;
  luSolveF64(n2, mMat, piv, rhs, sol);

  let gRe: f64 = dVal;
  let gIm: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    gRe += cVec[i] * sol[i];
    gIm += cVec[i] * sol[i + n];
  }
  magOut[0] = sqrtF64(gRe * gRe + gIm * gIm);
  phaseOut[0] = atan2F64(gIm, gRe);
  return true;
}

// Solves 1D/nD discrete-time LQR via Riccati value iteration:
// P_{k+1} = Q + A^T P A - A^T P B (R + B^T P B)^-1 B^T P A, returns K (m x n).
export function ctrlLqrDare(
  n: i32,
  m: i32,
  aMat: ptr<f64>,
  bMat: ptr<f64>,
  qMat: ptr<f64>,
  rMat: ptr<f64>,
  kOut: ptr<f64>,
  iters: i32
): bool {
  let pMat: ptr<f64> = stdAlloc(n * n * 8) as ptr<f64>;
  let pNext: ptr<f64> = stdAlloc(n * n * 8) as ptr<f64>;
  let pa: ptr<f64> = stdAlloc(n * n * 8) as ptr<f64>;
  let pb: ptr<f64> = stdAlloc(n * m * 8) as ptr<f64>;
  let btpa: ptr<f64> = stdAlloc(m * n * 8) as ptr<f64>;
  let rbtpb: ptr<f64> = stdAlloc(m * m * 8) as ptr<f64>;
  let piv: ptr<i32> = stdAlloc(m * 4) as ptr<i32>;
  let rhs: ptr<f64> = stdAlloc(m * 8) as ptr<f64>;
  let colSol: ptr<f64> = stdAlloc(m * 8) as ptr<f64>;

  for (let i: i32 = 0; i < n * n; i += 1) pMat[i] = qMat[i];

  for (let it: i32 = 0; it < iters; it += 1) {
    // PA = P * A, PB = P * B
    for (let i: i32 = 0; i < n; i += 1) {
      for (let j: i32 = 0; j < n; j += 1) {
        let s: f64 = 0.0;
        for (let l: i32 = 0; l < n; l += 1) s += pMat[i * n + l] * aMat[l * n + j];
        pa[i * n + j] = s;
      }
      for (let j: i32 = 0; j < m; j += 1) {
        let s: f64 = 0.0;
        for (let l: i32 = 0; l < n; l += 1) s += pMat[i * n + l] * bMat[l * m + j];
        pb[i * m + j] = s;
      }
    }
    // B^T P A (m x n), R + B^T P B (m x m)
    for (let i: i32 = 0; i < m; i += 1) {
      for (let j: i32 = 0; j < n; j += 1) {
        let s: f64 = 0.0;
        for (let l: i32 = 0; l < n; l += 1) s += bMat[l * m + i] * pa[l * n + j];
        btpa[i * n + j] = s;
      }
      for (let j: i32 = 0; j < m; j += 1) {
        let s: f64 = rMat[i * m + j];
        for (let l: i32 = 0; l < n; l += 1) s += bMat[l * m + i] * pb[l * m + j];
        rbtpb[i * m + j] = s;
      }
    }
    if (!luFactorF64(m, rbtpb, piv)) return false;
    for (let j: i32 = 0; j < n; j += 1) {
      for (let i: i32 = 0; i < m; i += 1) rhs[i] = btpa[i * n + j];
      luSolveF64(m, rbtpb, piv, rhs, colSol);
      for (let i: i32 = 0; i < m; i += 1) kOut[i * n + j] = colSol[i];
    }
    // P_next = Q + A^T P A - (B^T P A)^T K
    for (let i: i32 = 0; i < n; i += 1) {
      for (let j: i32 = 0; j < n; j += 1) {
        let s: f64 = qMat[i * n + j];
        for (let l: i32 = 0; l < n; l += 1) s += aMat[l * n + i] * pa[l * n + j];
        for (let l: i32 = 0; l < m; l += 1) s -= btpa[l * n + i] * kOut[l * n + j];
        pNext[i * n + j] = s;
      }
    }
    for (let i: i32 = 0; i < n * n; i += 1) pMat[i] = pNext[i];
  }
  return true;
}

// Single-barrier CBF-QP safety filter: min ||u - uNom||^2 s.t. Lf_h + Lg_h * u + alpha * h >= 0.
export function ctrlCbfSafetyFilter(
  m: i32,
  uNom: ptr<f64>,
  lfH: f64,
  lgH: ptr<f64>,
  alphaH: f64,
  uOut: ptr<f64>
): void {
  let dot: f64 = 0.0;
  let normSq: f64 = 0.0;
  for (let i: i32 = 0; i < m; i += 1) {
    dot += lgH[i] * uNom[i];
    normSq += lgH[i] * lgH[i];
  }
  let margin: f64 = lfH + dot + alphaH;
  if (margin >= 0.0 || normSq <= 1e-18) {
    for (let i: i32 = 0; i < m; i += 1) uOut[i] = uNom[i];
    return;
  }
  let scale: f64 = -margin / normSq;
  for (let i: i32 = 0; i < m; i += 1) {
    uOut[i] = uNom[i] + scale * lgH[i];
  }
}

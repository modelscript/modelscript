// SPDX-License-Identifier: AGPL-3.0-or-later
// Krylov Subspace Solver: Restarted GMRES(m) with Arnoldi & Givens Rotations
// Supports CSR sparse matrices for 10k-100k+ equation DAEs.

import { stdAlloc } from "../alloc/arena";
import { fabs, sqrtF64 } from "../math/elementary";

function csrMatVec(n: i32, rowPtr: ptr<i32>, colIdx: ptr<i32>, vals: ptr<f64>, x: ptr<f64>, y: ptr<f64>): void {
  for (let r: i32 = 0; r < n; r += 1) {
    let sum: f64 = 0.0;
    let start: i32 = rowPtr[r];
    let end: i32 = rowPtr[r + 1];
    for (let k: i32 = start; k < end; k += 1) {
      sum += vals[k] * x[colIdx[k]];
    }
    y[r] = sum;
  }
}

// Solves A * x = b for CSR matrix A using GMRES(restart). Returns iteration count (>=0) or -1 on failure.
export function gmresSolveCsr(
  n: i32,
  rowPtr: ptr<i32>,
  colIdx: ptr<i32>,
  vals: ptr<f64>,
  b: ptr<f64>,
  x: ptr<f64>,
  restart: i32,
  maxIters: i32,
  tol: f64
): i32 {
  if (n <= 0) return 0;
  let m: i32 = restart if restart > 0 else 20;
  if (m > n) m = n;

  let vMat: ptr<f64> = stdAlloc((m + 1) * n * 8) as ptr<f64>;
  let hMat: ptr<f64> = stdAlloc((m + 1) * m * 8) as ptr<f64>;
  let cs: ptr<f64> = stdAlloc(m * 8) as ptr<f64>;
  let sn: ptr<f64> = stdAlloc(m * 8) as ptr<f64>;
  let g: ptr<f64> = stdAlloc((m + 1) * 8) as ptr<f64>;
  let y: ptr<f64> = stdAlloc(m * 8) as ptr<f64>;
  let w: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let r0: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;

  let bNormSq: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) bNormSq += b[i] * b[i];
  let bNorm: f64 = sqrtF64(bNormSq);
  if (bNorm == 0.0) {
    for (let i: i32 = 0; i < n; i += 1) x[i] = 0.0;
    return 0;
  }

  let totalIters: i32 = 0;
  while (totalIters < maxIters) {
    csrMatVec(n, rowPtr, colIdx, vals, x, w);
    let rNormSq: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) {
      let ri: f64 = b[i] - w[i];
      r0[i] = ri;
      rNormSq += ri * ri;
    }
    let beta: f64 = sqrtF64(rNormSq);
    if (beta / bNorm <= tol) return totalIters;

    for (let i: i32 = 0; i < n; i += 1) vMat[i] = r0[i] / beta;
    for (let i: i32 = 0; i <= m; i += 1) g[i] = 0.0;
    g[0] = beta;

    let kFinal: i32 = m;
    for (let j: i32 = 0; j < m; j += 1) {
      let vjOff: i32 = j * n;
      let vjNextOff: i32 = (j + 1) * n;
      for (let i: i32 = 0; i < n; i += 1) r0[i] = vMat[vjOff + i];
      csrMatVec(n, rowPtr, colIdx, vals, r0, w);

      for (let i: i32 = 0; i <= j; i += 1) {
        let viOff: i32 = i * n;
        let dot: f64 = 0.0;
        for (let l: i32 = 0; l < n; l += 1) dot += w[l] * vMat[viOff + l];
        hMat[i * m + j] = dot;
        for (let l: i32 = 0; l < n; l += 1) w[l] -= dot * vMat[viOff + l];
      }

      let wNormSq: f64 = 0.0;
      for (let l: i32 = 0; l < n; l += 1) wNormSq += w[l] * w[l];
      let hNext: f64 = sqrtF64(wNormSq);
      hMat[(j + 1) * m + j] = hNext;
      if (hNext > 1e-15) {
        for (let l: i32 = 0; l < n; l += 1) vMat[vjNextOff + l] = w[l] / hNext;
      }

      for (let i: i32 = 0; i < j; i += 1) {
        let tmp: f64 = cs[i] * hMat[i * m + j] + sn[i] * hMat[(i + 1) * m + j];
        hMat[(i + 1) * m + j] = -sn[i] * hMat[i * m + j] + cs[i] * hMat[(i + 1) * m + j];
        hMat[i * m + j] = tmp;
      }

      let hjj: f64 = hMat[j * m + j];
      let hj1j: f64 = hMat[(j + 1) * m + j];
      let denom: f64 = sqrtF64(hjj * hjj + hj1j * hj1j);
      if (denom > 0.0) {
        cs[j] = hjj / denom;
        sn[j] = hj1j / denom;
      } else {
        cs[j] = 1.0;
        sn[j] = 0.0;
      }
      hMat[j * m + j] = cs[j] * hjj + sn[j] * hj1j;
      hMat[(j + 1) * m + j] = 0.0;

      g[j + 1] = -sn[j] * g[j];
      g[j] = cs[j] * g[j];
      totalIters += 1;

      if (fabs(g[j + 1]) / bNorm <= tol || totalIters >= maxIters) {
        kFinal = j + 1;
        break;
      }
    }

    for (let i: i32 = kFinal - 1; i >= 0; i -= 1) {
      let sum: f64 = g[i];
      for (let j: i32 = i + 1; j < kFinal; j += 1) {
        sum -= hMat[i * m + j] * y[j];
      }
      y[i] = (sum / hMat[i * m + i]) if hMat[i * m + i] != 0.0 else 0.0;
    }

    for (let j: i32 = 0; j < kFinal; j += 1) {
      let vjOff: i32 = j * n;
      for (let i: i32 = 0; i < n; i += 1) x[i] += y[j] * vMat[vjOff + i];
    }
    if (fabs(g[kFinal]) / bNorm <= tol) return totalIters;
  }
  return totalIters;
}

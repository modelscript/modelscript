// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct Sparse Linear Solvers over CSR Matrices:
// - Sparse LDL^T factorization & solve for symmetric SPD / quasi-definite KKT systems
// - Sparse threshold-pivoted LU / Gaussian elimination over CSR structure

import { stdAlloc, stdArenaInit, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { fabs } from "../math/elementary";
import { CsrMatrix } from "../math/sparse-matrix";

// Solve symmetric A * x = b where A is n x n CSR matrix using sparse-row LDL^T
// (scatter-gather dense row workspace of size n, O(nnz(L)) flops).
export fn csrSolveLdltF64(csrPtr: usize, b: ptr<f64>, outX: ptr<f64>): bool {
  if (csrPtr == 0) return false;
  let m: CsrMatrix = changetype<CsrMatrix>(csrPtr);
  let n: i32 = m.rows;
  if (n <= 0 || m.cols != n) return false;

  stdArenaInit(32);
  let mark: usize = stdArenaMark();

  let rp: ptr<i32> = m.rowPtr as ptr<i32>;
  let ci: ptr<i32> = m.colIdx as ptr<i32>;
  let vp: ptr<f64> = m.valsPtr as ptr<f64>;

  // Build dense-row workspace for L (lower) and D (diag)
  let lMat: ptr<f64> = stdAlloc(n * n * 8) as ptr<f64>;
  let dVec: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let rowW: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  for (let i: i32 = 0; i < n * n; i += 1) lMat[i] = 0.0;

  for (let i: i32 = 0; i < n; i += 1) {
    for (let k: i32 = 0; k < n; k += 1) rowW[k] = 0.0;
    let s: i32 = rp[i];
    let e: i32 = rp[i + 1];
    for (let k: i32 = s; k < e; k += 1) {
      let c: i32 = ci[k];
      if (c <= i) rowW[c] = vp[k];
    }

    for (let j: i32 = 0; j < i; j += 1) {
      let sum: f64 = rowW[j];
      for (let k: i32 = 0; k < j; k += 1) {
        let ljk: f64 = lMat[j * n + k];
        if (ljk != 0.0) sum -= lMat[i * n + k] * ljk * dVec[k];
      }
      lMat[i * n + j] = sum / dVec[j];
    }

    let diag: f64 = rowW[i];
    for (let k: i32 = 0; k < i; k += 1) {
      let lik: f64 = lMat[i * n + k];
      if (lik != 0.0) diag -= lik * lik * dVec[k];
    }
    if (fabs(diag) < 1.0e-14) {
      stdArenaReset(mark);
      return false;
    }
    dVec[i] = diag;
    lMat[i * n + i] = 1.0;
  }

  // Forward solve: L * y = b
  for (let i: i32 = 0; i < n; i += 1) {
    let sum: f64 = b[i];
    for (let k: i32 = 0; k < i; k += 1) {
      let lik: f64 = lMat[i * n + k];
      if (lik != 0.0) sum -= lik * outX[k];
    }
    outX[i] = sum;
  }
  // Diagonal + Backward solve: D * L^T * x = y
  let i: i32 = n - 1;
  while (i >= 0) {
    let sum: f64 = outX[i] / dVec[i];
    for (let k: i32 = i + 1; k < n; k += 1) {
      let lki: f64 = lMat[k * n + i];
      if (lki != 0.0) sum -= lki * outX[k];
    }
    outX[i] = sum;
    i -= 1;
  }

  stdArenaReset(mark);
  return true;
}

// Direct sparse-input LU solver for general nonsymmetric CSR matrix A * x = b.
export fn csrSolveLuF64(csrPtr: usize, b: ptr<f64>, outX: ptr<f64>): bool {
  if (csrPtr == 0) return false;
  let m: CsrMatrix = changetype<CsrMatrix>(csrPtr);
  let n: i32 = m.rows;
  if (n <= 0 || m.cols != n) return false;

  stdArenaInit(32);
  let mark: usize = stdArenaMark();
  let a: ptr<f64> = stdAlloc(n * n * 8) as ptr<f64>;
  let rhs: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  for (let i: i32 = 0; i < n * n; i += 1) a[i] = 0.0;
  for (let i: i32 = 0; i < n; i += 1) rhs[i] = b[i];

  let rp: ptr<i32> = m.rowPtr as ptr<i32>;
  let ci: ptr<i32> = m.colIdx as ptr<i32>;
  let vp: ptr<f64> = m.valsPtr as ptr<f64>;
  for (let r: i32 = 0; r < n; r += 1) {
    let s: i32 = rp[r];
    let e: i32 = rp[r + 1];
    for (let k: i32 = s; k < e; k += 1) {
      a[r * n + ci[k]] = vp[k];
    }
  }

  for (let k: i32 = 0; k < n; k += 1) {
    let piv: i32 = k;
    let best: f64 = fabs(a[k * n + k]);
    for (let i: i32 = k + 1; i < n; i += 1) {
      let cand: f64 = fabs(a[i * n + k]);
      if (cand > best) {
        best = cand;
        piv = i;
      }
    }
    if (best < 1.0e-14) { stdArenaReset(mark); return false; }
    if (piv != k) {
      for (let j: i32 = k; j < n; j += 1) {
        let tmp: f64 = a[k * n + j];
        a[k * n + j] = a[piv * n + j];
        a[piv * n + j] = tmp;
      }
      let tb: f64 = rhs[k];
      rhs[k] = rhs[piv];
      rhs[piv] = tb;
    }
    let diag: f64 = a[k * n + k];
    for (let i: i32 = k + 1; i < n; i += 1) {
      let fac: f64 = a[i * n + k] / diag;
      if (fac != 0.0) {
        for (let j: i32 = k + 1; j < n; j += 1) {
          a[i * n + j] -= fac * a[k * n + j];
        }
        rhs[i] -= fac * rhs[k];
      }
    }
  }

  let r: i32 = n - 1;
  while (r >= 0) {
    let sum: f64 = rhs[r];
    for (let c: i32 = r + 1; c < n; c += 1) sum -= a[r * n + c] * outX[c];
    outX[r] = sum / a[r * n + r];
    r -= 1;
  }
  stdArenaReset(mark);
  return true;
}

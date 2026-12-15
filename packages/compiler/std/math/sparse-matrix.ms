// SPDX-License-Identifier: AGPL-3.0-or-later
// CSR Sparse Matrix & Gaussian Elimination Linear Solver over f64.
import { stdAlloc } from "../alloc/arena";
import { fabs } from "./elementary";

export struct CsrMatrix {
  rows: i32;
  cols: i32;
  nnz: i32;
  rowPtr: usize;
  colIdx: usize;
  valsPtr: usize;
}

export function csrFromDense(rows: i32, cols: i32, dense: ptr<f64>, eps: f64): usize {
  let nnz: i32 = 0;
  let total: i32 = rows * cols;
  for (let i: i32 = 0; i < total; i++) {
    if (fabs(dense[i]) > eps) nnz += 1;
  }
  let mp: usize = stdAlloc(sizeof(CsrMatrix));
  let m: CsrMatrix = changetype<CsrMatrix>(mp);
  m.rows = rows;
  m.cols = cols;
  m.nnz = nnz;
  m.rowPtr = stdAlloc((rows + 1) * 4);
  m.colIdx = stdAlloc((nnz > 0 ? nnz : 1) * 4);
  m.valsPtr = stdAlloc((nnz > 0 ? nnz : 1) * 8);

  let rp: ptr<i32> = m.rowPtr as ptr<i32>;
  let ci: ptr<i32> = m.colIdx as ptr<i32>;
  let vp: ptr<f64> = m.valsPtr as ptr<f64>;

  let k: i32 = 0;
  for (let r: i32 = 0; r < rows; r++) {
    rp[r] = k;
    for (let c: i32 = 0; c < cols; c++) {
      let v: f64 = dense[r * cols + c];
      if (fabs(v) > eps) {
        ci[k] = c;
        vp[k] = v;
        k += 1;
      }
    }
  }
  rp[rows] = k;
  return mp;
}

export function csrMatVec(matPtr: usize, x: ptr<f64>, outY: ptr<f64>): void {
  if (matPtr == 0) return;
  let m: CsrMatrix = changetype<CsrMatrix>(matPtr);
  let rp: ptr<i32> = m.rowPtr as ptr<i32>;
  let ci: ptr<i32> = m.colIdx as ptr<i32>;
  let vp: ptr<f64> = m.valsPtr as ptr<f64>;

  for (let r: i32 = 0; r < m.rows; r++) {
    let sum: f64 = 0.0;
    let s: i32 = rp[r];
    let e: i32 = rp[r + 1];
    for (let k: i32 = s; k < e; k++) {
      sum = sum + vp[k] * x[ci[k]];
    }
    outY[r] = sum;
  }
}

export function denseSolveGaussian(n: i32, aMat: ptr<f64>, bVec: ptr<f64>, outX: ptr<f64>): bool {
  if (n <= 0) return false;
  let a: ptr<f64> = stdAlloc(n * n * 8) as ptr<f64>;
  let b: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  for (let i: i32 = 0; i < n * n; i++) a[i] = aMat[i];
  for (let i: i32 = 0; i < n; i++) b[i] = bVec[i];

  for (let col: i32 = 0; col < n; col++) {
    let pivRow: i32 = col;
    let maxAbs: f64 = fabs(a[col * n + col]);
    for (let r: i32 = col + 1; r < n; r++) {
      let av: f64 = fabs(a[r * n + col]);
      if (av > maxAbs) {
        maxAbs = av;
        pivRow = r;
      }
    }
    if (maxAbs < 1.0e-12) return false;

    if (pivRow != col) {
      for (let c: i32 = col; c < n; c++) {
        let tmp: f64 = a[col * n + c];
        a[col * n + c] = a[pivRow * n + c];
        a[pivRow * n + c] = tmp;
      }
      let bt: f64 = b[col];
      b[col] = b[pivRow];
      b[pivRow] = bt;
    }

    let piv: f64 = a[col * n + col];
    for (let r: i32 = col + 1; r < n; r++) {
      let factor: f64 = a[r * n + col] / piv;
      if (fabs(factor) > 0.0) {
        for (let c: i32 = col; c < n; c++) {
          a[r * n + c] = a[r * n + c] - factor * a[col * n + c];
        }
        b[r] = b[r] - factor * b[col];
      }
    }
  }

  let r: i32 = n - 1;
  while (r >= 0) {
    let sum: f64 = b[r];
    for (let c: i32 = r + 1; c < n; c++) {
      sum = sum - a[r * n + c] * outX[c];
    }
    outX[r] = sum / a[r * n + r];
    r -= 1;
  }
  return true;
}

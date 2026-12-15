// SPDX-License-Identifier: AGPL-3.0-or-later
// Primal Simplex LP Maximizer (max c^T x s.t. Ax <= b, x >= 0) with Bland's Rule.
import { stdAlloc } from "../alloc/arena";
import { fabs } from "./elementary";

export struct SimplexLp {
  m: i32;
  n: i32;
  cols: i32;
  tabPtr: usize;
}

export function simplexNew(m: i32, n: i32): usize {
  let rows: i32 = m + 1;
  let cols: i32 = n + m + 1;
  let lpPtr: usize = stdAlloc(sizeof(SimplexLp));
  let lp: SimplexLp = changetype<SimplexLp>(lpPtr);
  lp.m = m;
  lp.n = n;
  lp.cols = cols;
  lp.tabPtr = stdAlloc(rows * cols * 8);
  let t: ptr<f64> = lp.tabPtr as ptr<f64>;
  for (let i: i32 = 0; i < m; i++) {
    t[i * cols + n + i] = 1.0;
  }
  return lpPtr;
}

export function simplexSetConstraint(lpPtr: usize, row: i32, aRow: ptr<f64>, rhs: f64): void {
  if (lpPtr == 0) return;
  let lp: SimplexLp = changetype<SimplexLp>(lpPtr);
  if (row < 0 || row >= lp.m) return;
  let t: ptr<f64> = lp.tabPtr as ptr<f64>;
  let base: i32 = row * lp.cols;
  for (let j: i32 = 0; j < lp.n; j++) {
    t[base + j] = aRow[j];
  }
  t[base + lp.cols - 1] = rhs;
}

export function simplexSetObjective(lpPtr: usize, cVec: ptr<f64>): void {
  if (lpPtr == 0) return;
  let lp: SimplexLp = changetype<SimplexLp>(lpPtr);
  let t: ptr<f64> = lp.tabPtr as ptr<f64>;
  let base: i32 = lp.m * lp.cols;
  for (let j: i32 = 0; j < lp.n; j++) {
    t[base + j] = -cVec[j];
  }
}

// Solve LP using Simplex tableau. Returns 1 = optimal, 0 = unbounded, -1 = iter limit.
export function simplexSolve(lpPtr: usize, outX: ptr<f64>, outOpt: ptr<f64>): i32 {
  if (lpPtr == 0) return -1;
  let lp: SimplexLp = changetype<SimplexLp>(lpPtr);
  let t: ptr<f64> = lp.tabPtr as ptr<f64>;
  let m: i32 = lp.m;
  let n: i32 = lp.n;
  let cols: i32 = lp.cols;
  let rhsCol: i32 = cols - 1;

  for (let iter: i32 = 0; iter < 512; iter++) {
    let enter: i32 = -1;
    for (let j: i32 = 0; j < rhsCol; j++) {
      if (t[m * cols + j] < -1.0e-9) {
        enter = j;
        break;
      }
    }
    if (enter < 0) {
      for (let j: i32 = 0; j < n; j++) {
        let oneRow: i32 = -1;
        let isBasic: bool = true;
        for (let r: i32 = 0; r <= m; r++) {
          let v: f64 = t[r * cols + j];
          if (fabs(v - 1.0) < 1.0e-9 && oneRow < 0) {
            oneRow = r;
          } else if (fabs(v) > 1.0e-9) {
            isBasic = false;
            break;
          }
        }
        outX[j] = (isBasic && oneRow >= 0 && oneRow < m) ? t[oneRow * cols + rhsCol] : 0.0;
      }
      outOpt[0] = t[m * cols + rhsCol];
      return 1;
    }

    let leave: i32 = -1;
    let minRatio: f64 = 1.0e30;
    for (let r: i32 = 0; r < m; r++) {
      let a: f64 = t[r * cols + enter];
      if (a > 1.0e-9) {
        let ratio: f64 = t[r * cols + rhsCol] / a;
        if (ratio < minRatio) {
          minRatio = ratio;
          leave = r;
        }
      }
    }
    if (leave < 0) return 0;

    let piv: f64 = t[leave * cols + enter];
    for (let j: i32 = 0; j < cols; j++) {
      t[leave * cols + j] = t[leave * cols + j] / piv;
    }
    for (let r: i32 = 0; r <= m; r++) {
      if (r == leave) continue;
      let factor: f64 = t[r * cols + enter];
      if (fabs(factor) > 1.0e-12) {
        for (let j: i32 = 0; j < cols; j++) {
          t[r * cols + j] = t[r * cols + j] - factor * t[leave * cols + j];
        }
      }
    }
  }
  return -1;
}

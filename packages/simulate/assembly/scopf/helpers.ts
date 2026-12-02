// SPDX-License-Identifier: AGPL-3.0-or-later

import { solveDenseLinearInPlace } from "../../../wasm-core/assembly/linalg/dense";

export const POWERGRID_RLVR_STRIDE_F64: i32 = 8;

// ---------------------------------------------------------------------------
// Internal Linear Algebra & Grid Helpers
// ---------------------------------------------------------------------------

export function scopf_solveLinearInPlace(aPtr: usize, bPtr: usize, n: i32, outXPtr: usize): bool {
  return solveDenseLinearInPlace(aPtr, bPtr, n, outXPtr);
}

export function scopf_computePtdfLodfInternal(
  nBus: i32,
  nBranch: i32,
  slackBus: i32,
  fromPtr: usize,
  toPtr: usize,
  xPtr: usize,
  outPtdfPtr: usize,
  outLodfPtr: usize,
): bool {
  const nRed = nBus - 1;
  if (nRed <= 0 || nBranch <= 0) return false;

  const busToRed = heap.alloc(<usize>nBus << 2);
  let cursor: i32 = 0;
  for (let i: i32 = 0; i < nBus; i++) {
    if (i == slackBus) {
      store<i32>(busToRed + (<usize>i << 2), -1);
    } else {
      store<i32>(busToRed + (<usize>i << 2), cursor);
      cursor++;
    }
  }

  const redBytes = (<usize>nRed * <usize>nRed) << 3;
  const bMat = heap.alloc(redBytes);
  memory.fill(bMat, 0, redBytes);

  for (let k: i32 = 0; k < nBranch; k++) {
    const f = load<i32>(fromPtr + (<usize>k << 2));
    const t = load<i32>(toPtr + (<usize>k << 2));
    if (f < 0 || f >= nBus || t < 0 || t >= nBus) continue;
    let x = load<f64>(xPtr + (<usize>k << 3));
    if (Math.abs(x) <= 1e-5) x = 0.01;
    const b = 1.0 / x;
    const rf = load<i32>(busToRed + (<usize>f << 2));
    const rt = load<i32>(busToRed + (<usize>t << 2));
    if (rf >= 0) {
      const off = bMat + ((<usize>rf * <usize>nRed + <usize>rf) << 3);
      store<f64>(off, load<f64>(off) + b);
    }
    if (rt >= 0) {
      const off = bMat + ((<usize>rt * <usize>nRed + <usize>rt) << 3);
      store<f64>(off, load<f64>(off) + b);
    }
    if (rf >= 0 && rt >= 0) {
      const o1 = bMat + ((<usize>rf * <usize>nRed + <usize>rt) << 3);
      const o2 = bMat + ((<usize>rt * <usize>nRed + <usize>rf) << 3);
      store<f64>(o1, load<f64>(o1) - b);
      store<f64>(o2, load<f64>(o2) - b);
    }
  }

  const xRed = heap.alloc(redBytes);
  const workA = heap.alloc(redBytes);
  const rhs = heap.alloc(<usize>nRed << 3);
  const col = heap.alloc(<usize>nRed << 3);

  for (let c: i32 = 0; c < nRed; c++) {
    memory.copy(workA, bMat, redBytes);
    memory.fill(rhs, 0, <usize>nRed << 3);
    store<f64>(rhs + (<usize>c << 3), 1.0);
    if (!scopf_solveLinearInPlace(workA, rhs, nRed, col)) {
      heap.free(busToRed);
      heap.free(bMat);
      heap.free(xRed);
      heap.free(workA);
      heap.free(rhs);
      heap.free(col);
      return false;
    }
    for (let r: i32 = 0; r < nRed; r++) {
      store<f64>(xRed + ((<usize>r * <usize>nRed + <usize>c) << 3), load<f64>(col + (<usize>r << 3)));
    }
  }

  memory.fill(outPtdfPtr, 0, (<usize>nBranch * <usize>nBus) << 3);
  for (let l: i32 = 0; l < nBranch; l++) {
    const f = load<i32>(fromPtr + (<usize>l << 2));
    const t = load<i32>(toPtr + (<usize>l << 2));
    if (f < 0 || f >= nBus || t < 0 || t >= nBus) continue;
    let x = load<f64>(xPtr + (<usize>l << 3));
    if (Math.abs(x) <= 1e-5) x = 0.01;
    const invX = 1.0 / x;
    const rf = load<i32>(busToRed + (<usize>f << 2));
    const rt = load<i32>(busToRed + (<usize>t << 2));
    for (let i: i32 = 0; i < nBus; i++) {
      const ri = load<i32>(busToRed + (<usize>i << 2));
      if (ri < 0) continue;
      const xf = rf >= 0 ? load<f64>(xRed + ((<usize>rf * <usize>nRed + <usize>ri) << 3)) : 0.0;
      const xt = rt >= 0 ? load<f64>(xRed + ((<usize>rt * <usize>nRed + <usize>ri) << 3)) : 0.0;
      store<f64>(outPtdfPtr + ((<usize>l * <usize>nBus + <usize>i) << 3), (xf - xt) * invX);
    }
  }

  if (outLodfPtr != 0) {
    memory.fill(outLodfPtr, 0, (<usize>nBranch * <usize>nBranch) << 3);
    for (let k: i32 = 0; k < nBranch; k++) {
      const fk = load<i32>(fromPtr + (<usize>k << 2));
      const tk = load<i32>(toPtr + (<usize>k << 2));
      if (fk < 0 || fk >= nBus || tk < 0 || tk >= nBus) continue;
      const ptdfKK =
        load<f64>(outPtdfPtr + ((<usize>k * <usize>nBus + <usize>fk) << 3)) -
        load<f64>(outPtdfPtr + ((<usize>k * <usize>nBus + <usize>tk) << 3));
      const denom = 1.0 - ptdfKK;
      for (let l: i32 = 0; l < nBranch; l++) {
        if (l == k) {
          store<f64>(outLodfPtr + ((<usize>l * <usize>nBranch + <usize>k) << 3), -1.0);
        } else if (Math.abs(denom) > 1e-4) {
          const ptdfLK =
            load<f64>(outPtdfPtr + ((<usize>l * <usize>nBus + <usize>fk) << 3)) -
            load<f64>(outPtdfPtr + ((<usize>l * <usize>nBus + <usize>tk) << 3));
          store<f64>(outLodfPtr + ((<usize>l * <usize>nBranch + <usize>k) << 3), ptdfLK / denom);
        }
      }
    }
  }

  heap.free(busToRed);
  heap.free(bMat);
  heap.free(xRed);
  heap.free(workA);
  heap.free(rhs);
  heap.free(col);
  return true;
}

@inline
export function clamp01(v: f64): f64 {
  if (v <= 0.0 || isNaN(v)) return 0.0;
  if (v >= 1.0) return 1.0;
  return v;
}

@inline
export function scopf_maxI32(a: i32, b: i32): i32 {
  return a > b ? a : b;
}

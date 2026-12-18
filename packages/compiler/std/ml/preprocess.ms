// SPDX-License-Identifier: AGPL-3.0-or-later
// Feature preprocessing: StandardScaler, MinMaxScaler, and One-Hot Encoding (f32/f64).

import { sqrtF32 } from "../math/elementary";

export function standardScalerFitF32(
  x: ptr<f32>,
  rows: i32,
  cols: i32,
  outMean: ptr<f32>,
  outInvStd: ptr<f32>
): void {
  if (rows <= 0 || cols <= 0) return;
  let invR: f32 = (1.0f32) / (rows as f32);
  for (let c: i32 = 0; c < cols; c += 1) {
    let sum: f32 = 0.0f32;
    for (let r: i32 = 0; r < rows; r += 1) sum = sum + x[r * cols + c];
    let mean: f32 = sum * invR;
    outMean[c] = mean;

    let varSum: f32 = 0.0f32;
    for (let r: i32 = 0; r < rows; r += 1) {
      let d: f32 = x[r * cols + c] - mean;
      varSum = varSum + d * d;
    }
    let std: f32 = sqrtF32(varSum * invR);
    outInvStd[c] = ((1.0f32) / std) if std > (1.0e-6 as f32) else (1.0f32);
  }
}

export function standardScalerTransformF32(
  x: ptr<f32>,
  out: ptr<f32>,
  rows: i32,
  cols: i32,
  mean: ptr<f32>,
  invStd: ptr<f32>
): void {
  for (let r: i32 = 0; r < rows; r += 1) {
    let off: i32 = r * cols;
    for (let c: i32 = 0; c < cols; c += 1) {
      out[off + c] = (x[off + c] - mean[c]) * invStd[c];
    }
  }
}

export function minMaxScalerFitF32(
  x: ptr<f32>,
  rows: i32,
  cols: i32,
  outMin: ptr<f32>,
  outInvRange: ptr<f32>
): void {
  if (rows <= 0 || cols <= 0) return;
  for (let c: i32 = 0; c < cols; c += 1) {
    let lo: f32 = x[c];
    let hi: f32 = x[c];
    for (let r: i32 = 1; r < rows; r += 1) {
      let v: f32 = x[r * cols + c];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    outMin[c] = lo;
    let rng: f32 = hi - lo;
    outInvRange[c] = ((1.0f32) / rng) if rng > (1.0e-6 as f32) else (1.0f32);
  }
}

export function minMaxScalerTransformF32(
  x: ptr<f32>,
  out: ptr<f32>,
  rows: i32,
  cols: i32,
  minV: ptr<f32>,
  invRange: ptr<f32>
): void {
  for (let r: i32 = 0; r < rows; r += 1) {
    let off: i32 = r * cols;
    for (let c: i32 = 0; c < cols; c += 1) {
      out[off + c] = (x[off + c] - minV[c]) * invRange[c];
    }
  }
}

export function oneHotEncodeF32(labels: ptr<i32>, out: ptr<f32>, len: i32, numClasses: i32): void {
  for (let i: i32 = 0; i < len * numClasses; i += 1) out[i] = 0.0f32;
  for (let i: i32 = 0; i < len; i += 1) {
    let c: i32 = labels[i];
    if (c >= 0 && c < numClasses) {
      out[i * numClasses + c] = 1.0f32;
    }
  }
}

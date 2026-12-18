// SPDX-License-Identifier: AGPL-3.0-or-later
// Neural network activation functions & backward gradient kernels over f32 buffers.
// Numerically stable (max-shifted softmax / log-softmax, overflow-safe sigmoid).

import { erfF64, expF32, logF32, sigmoidF32, tanhF32 } from "../math/elementary";

export function reluF32(x: ptr<f32>, out: ptr<f32>, len: i32): void {
  let z: f32 = 0.0f32;
  for (let i: i32 = 0; i < len; i += 1) {
    let v: f32 = x[i];
    out[i] = v if v > z else z;
  }
}

export function reluBackwardF32(x: ptr<f32>, dOut: ptr<f32>, dX: ptr<f32>, len: i32): void {
  let z: f32 = 0.0f32;
  for (let i: i32 = 0; i < len; i += 1) {
    dX[i] = dOut[i] if x[i] > z else z;
  }
}

export function leakyReluF32(x: ptr<f32>, out: ptr<f32>, len: i32, alpha: f32): void {
  let z: f32 = 0.0f32;
  for (let i: i32 = 0; i < len; i += 1) {
    let v: f32 = x[i];
    out[i] = v if v > z else alpha * v;
  }
}

export function sigmoidLayerF32(x: ptr<f32>, out: ptr<f32>, len: i32): void {
  for (let i: i32 = 0; i < len; i += 1) {
    out[i] = sigmoidF32(x[i]);
  }
}

export function sigmoidBackwardF32(sigOut: ptr<f32>, dOut: ptr<f32>, dX: ptr<f32>, len: i32): void {
  let one: f32 = 1.0f32;
  for (let i: i32 = 0; i < len; i += 1) {
    let s: f32 = sigOut[i];
    dX[i] = dOut[i] * s * (one - s);
  }
}

export function tanhLayerF32(x: ptr<f32>, out: ptr<f32>, len: i32): void {
  for (let i: i32 = 0; i < len; i += 1) {
    out[i] = tanhF32(x[i]);
  }
}

export function tanhBackwardF32(tanhOut: ptr<f32>, dOut: ptr<f32>, dX: ptr<f32>, len: i32): void {
  let one: f32 = 1.0f32;
  for (let i: i32 = 0; i < len; i += 1) {
    let t: f32 = tanhOut[i];
    dX[i] = dOut[i] * (one - t * t);
  }
}

export function siluF32(x: ptr<f32>, out: ptr<f32>, len: i32): void {
  for (let i: i32 = 0; i < len; i += 1) {
    let v: f32 = x[i];
    out[i] = v * sigmoidF32(v);
  }
}

export function geluF32(x: ptr<f32>, out: ptr<f32>, len: i32): void {
  let invSqrt2: f64 = 0.7071067811865475;
  for (let i: i32 = 0; i < len; i += 1) {
    let v: f64 = x[i] as f64;
    out[i] = (0.5 * v * (1.0 + erfF64(v * invSqrt2))) as f32;
  }
}

// Numerically stable row-wise softmax over `rows x cols` matrix.
export function softmaxRowsF32(x: ptr<f32>, out: ptr<f32>, rows: i32, cols: i32): void {
  for (let r: i32 = 0; r < rows; r += 1) {
    let off: i32 = r * cols;
    let maxV: f32 = x[off];
    for (let c: i32 = 1; c < cols; c += 1) {
      if (x[off + c] > maxV) maxV = x[off + c];
    }
    let sumExp: f32 = 0.0f32;
    for (let c: i32 = 0; c < cols; c += 1) {
      let e: f32 = expF32(x[off + c] - maxV);
      out[off + c] = e;
      sumExp = sumExp + e;
    }
    let invSum: f32 = (1.0f32) / sumExp;
    for (let c: i32 = 0; c < cols; c += 1) {
      out[off + c] = out[off + c] * invSum;
    }
  }
}

// Numerically stable row-wise log-softmax over `rows x cols` matrix.
export function logSoftmaxRowsF32(x: ptr<f32>, out: ptr<f32>, rows: i32, cols: i32): void {
  for (let r: i32 = 0; r < rows; r += 1) {
    let off: i32 = r * cols;
    let maxV: f32 = x[off];
    for (let c: i32 = 1; c < cols; c += 1) {
      if (x[off + c] > maxV) maxV = x[off + c];
    }
    let sumExp: f32 = 0.0f32;
    for (let c: i32 = 0; c < cols; c += 1) {
      sumExp = sumExp + expF32(x[off + c] - maxV);
    }
    let lse: f32 = maxV + logF32(sumExp);
    for (let c: i32 = 0; c < cols; c += 1) {
      out[off + c] = x[off + c] - lse;
    }
  }
}

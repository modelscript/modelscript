// SPDX-License-Identifier: AGPL-3.0-or-later
// Neural network activation functions & backward gradient kernels over f32 buffers.
// Numerically stable (max-shifted softmax / log-softmax, overflow-safe sigmoid).
// Reuses `@modelscript/std/core/math` and `@modelscript/std/math/dist` (`erf`).

import { cos, exp, log, pow, sin, sqrtF32, tanh } from "../core/math";
import { erf } from "../math/dist";

// f32/f64 elementary wrappers backed by `@modelscript/std/core/math`.
export function expF32(x: f32): f32 {
  return exp(x as f64) as f32;
}

export function logF32(x: f32): f32 {
  return log(x as f64) as f32;
}

export function tanhF32(x: f32): f32 {
  return tanh(x as f64) as f32;
}

export function cosF32(x: f32): f32 {
  return cos(x as f64) as f32;
}

export function sinF32(x: f32): f32 {
  return sin(x as f64) as f32;
}

export function powF32(base: f32, exponent: f32): f32 {
  return pow(base as f64, exponent as f64) as f32;
}

export function rsqrtF32(x: f32): f32 {
  return 1.0f32 / sqrtF32(x);
}

export function sigmoidF64(x: f64): f64 {
  if (x >= 0.0) {
    let e: f64 = exp(-x);
    return 1.0 / (1.0 + e);
  }
  let e: f64 = exp(x);
  return e / (1.0 + e);
}

export function sigmoidF32(x: f32): f32 {
  return sigmoidF64(x as f64) as f32;
}

export function reluF32(x: f32*, out: f32*, len: i32): void {
  let z: f32 = 0.0f32;
  unsafe {
    for (let i: i32 = 0; i < len; i += 1) {
      let v: f32 = x[i];
      out[i] = v if v > z else z;
    }
  }
}

export function reluBackwardF32(x: f32*, dOut: f32*, dX: f32*, len: i32): void {
  let z: f32 = 0.0f32;
  unsafe {
    for (let i: i32 = 0; i < len; i += 1) {
      dX[i] = dOut[i] if x[i] > z else z;
    }
  }
}

export function leakyReluF32(x: f32*, out: f32*, len: i32, alpha: f32): void {
  let z: f32 = 0.0f32;
  unsafe {
    for (let i: i32 = 0; i < len; i += 1) {
      let v: f32 = x[i];
      out[i] = v if v > z else alpha * v;
    }
  }
}

export function sigmoidLayerF32(x: f32*, out: f32*, len: i32): void {
  unsafe {
    for (let i: i32 = 0; i < len; i += 1) {
      out[i] = sigmoidF32(x[i]);
    }
  }
}

export function sigmoidBackwardF32(sigOut: f32*, dOut: f32*, dX: f32*, len: i32): void {
  let one: f32 = 1.0f32;
  unsafe {
    for (let i: i32 = 0; i < len; i += 1) {
      let s: f32 = sigOut[i];
      dX[i] = dOut[i] * s * (one - s);
    }
  }
}

export function tanhLayerF32(x: f32*, out: f32*, len: i32): void {
  unsafe {
    for (let i: i32 = 0; i < len; i += 1) {
      out[i] = tanhF32(x[i]);
    }
  }
}

export function tanhBackwardF32(tanhOut: f32*, dOut: f32*, dX: f32*, len: i32): void {
  let one: f32 = 1.0f32;
  unsafe {
    for (let i: i32 = 0; i < len; i += 1) {
      let t: f32 = tanhOut[i];
      dX[i] = dOut[i] * (one - t * t);
    }
  }
}

export function siluF32(x: f32*, out: f32*, len: i32): void {
  unsafe {
    for (let i: i32 = 0; i < len; i += 1) {
      let v: f32 = x[i];
      out[i] = v * sigmoidF32(v);
    }
  }
}

export function geluF32(x: f32*, out: f32*, len: i32): void {
  let invSqrt2: f64 = 0.7071067811865475;
  unsafe {
    for (let i: i32 = 0; i < len; i += 1) {
      let v: f64 = x[i] as f64;
      out[i] = (0.5 * v * (1.0 + erf(v * invSqrt2))) as f32;
    }
  }
}

// Numerically stable row-wise softmax over `rows x cols` matrix.
export function softmaxRowsF32(x: f32*, out: f32*, rows: i32, cols: i32): void {
  if (rows <= 0 || cols <= 0) return;
  unsafe {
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
      let invSum: f32 = 1.0f32 / sumExp;
      for (let c: i32 = 0; c < cols; c += 1) {
        out[off + c] = out[off + c] * invSum;
      }
    }
  }
}

// Numerically stable row-wise log-softmax over `rows x cols` matrix.
export function logSoftmaxRowsF32(x: f32*, out: f32*, rows: i32, cols: i32): void {
  if (rows <= 0 || cols <= 0) return;
  unsafe {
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
}

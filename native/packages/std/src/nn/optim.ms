// SPDX-License-Identifier: AGPL-3.0-or-later
// Neural network optimizers (SGD w/ momentum, AdamW) & learning-rate schedulers (f32).
// Reuses `PI`, `cos`, `pow`, `sqrtF32` from `@modelscript/std/core/math`.

import { PI, cos, pow, sqrtF32 } from "../core/math";

export struct SgdConfig {
  lr: f32;
  momentum: f32;
  weightDecay: f32;
}

export function sgdStepF32(
  params: f32*,
  grads: f32*,
  velocity: f32*,
  len: i32,
  lr: f32,
  momentum: f32,
  weightDecay: f32
): void {
  unsafe {
    let hasVel: bool = (velocity as usize) != 0 && momentum != 0.0f32;
    for (let i: i32 = 0; i < len; i += 1) {
      let g: f32 = grads[i] + weightDecay * params[i];
      if (hasVel) {
        let v: f32 = momentum * velocity[i] + g;
        velocity[i] = v;
        params[i] = params[i] - lr * v;
      } else {
        params[i] = params[i] - lr * g;
      }
    }
  }
}

export function adamWStepF32(
  params: f32*,
  grads: f32*,
  mBuf: f32*,
  vBuf: f32*,
  len: i32,
  stepNum: i32,
  lr: f32,
  beta1: f32,
  beta2: f32,
  eps: f32,
  weightDecay: f32
): void {
  let t: f64 = (stepNum if stepNum > 0 else 1) as f64;
  let bc1: f32 = (1.0 - pow(beta1 as f64, t)) as f32;
  let bc2: f32 = (1.0 - pow(beta2 as f64, t)) as f32;
  let oneMinusB1: f32 = 1.0f32 - beta1;
  let oneMinusB2: f32 = 1.0f32 - beta2;

  unsafe {
    for (let i: i32 = 0; i < len; i += 1) {
      let p: f32 = params[i];
      let g: f32 = grads[i];
      if (weightDecay != 0.0f32) {
        p = p - lr * weightDecay * p;
      }
      let m: f32 = beta1 * mBuf[i] + oneMinusB1 * g;
      let v: f32 = beta2 * vBuf[i] + oneMinusB2 * g * g;
      mBuf[i] = m;
      vBuf[i] = v;
      let mHat: f32 = m / bc1;
      let vHat: f32 = v / bc2;
      params[i] = p - lr * mHat / (sqrtF32(vHat) + eps);
    }
  }
}

export function clipGradNormF32(grads: f32*, len: i32, maxNorm: f32): f32 {
  let normSq: f32 = 0.0f32;
  unsafe {
    for (let i: i32 = 0; i < len; i += 1) {
      let g: f32 = grads[i];
      normSq = normSq + g * g;
    }
    let norm: f32 = sqrtF32(normSq);
    if (norm > maxNorm && norm > 0.0f32) {
      let scale: f32 = maxNorm / norm;
      for (let i: i32 = 0; i < len; i += 1) {
        grads[i] = grads[i] * scale;
      }
    }
    return norm;
  }
}

export function zeroGradF32(grads: f32*, len: i32): void {
  unsafe {
    for (let i: i32 = 0; i < len; i += 1) {
      grads[i] = 0.0f32;
    }
  }
}

export function cosineAnnealingLr(step: i32, totalSteps: i32, lrMax: f32, lrMin: f32): f32 {
  if (totalSteps <= 0) return lrMax;
  let s: i32 = 0 if step < 0 else (totalSteps if step > totalSteps else step);
  let ratio: f64 = (s as f64) / (totalSteps as f64);
  return lrMin + ((0.5 * (1.0 + cos(PI * ratio))) as f32) * (lrMax - lrMin);
}

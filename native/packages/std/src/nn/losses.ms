// SPDX-License-Identifier: AGPL-3.0-or-later
// Neural network loss functions & fused forward+backward kernels (f32).
// Reuses `absF32` from `@modelscript/std/core/math` and `expF32`, `logF32`, `softmaxRowsF32`.

import { absF32 } from "../core/math";
import { expF32, logF32, softmaxRowsF32 } from "./activations";

// Mean Squared Error loss & gradient w.r.t. `pred`.
export function mseLossF32(pred: f32*, target: f32*, dPred: f32*, len: i32): f32 {
  if (len <= 0) return 0.0f32;
  let invN: f32 = 1.0f32 / (len as f32);
  let twoInvN: f32 = 2.0f32 * invN;
  let sumSq: f32 = 0.0f32;
  unsafe {
    let hasGrad: bool = (dPred as usize) != 0;
    for (let i: i32 = 0; i < len; i += 1) {
      let diff: f32 = pred[i] - target[i];
      sumSq = sumSq + diff * diff;
      if (hasGrad) dPred[i] = twoInvN * diff;
    }
  }
  return sumSq * invN;
}

// Mean Absolute Error (L1) loss & subgradient.
export function maeLossF32(pred: f32*, target: f32*, dPred: f32*, len: i32): f32 {
  if (len <= 0) return 0.0f32;
  let invN: f32 = 1.0f32 / (len as f32);
  let sumAbs: f32 = 0.0f32;
  unsafe {
    let hasGrad: bool = (dPred as usize) != 0;
    for (let i: i32 = 0; i < len; i += 1) {
      let diff: f32 = pred[i] - target[i];
      sumAbs = sumAbs + absF32(diff);
      if (hasGrad) {
        if (diff > 0.0f32) dPred[i] = invN;
        else if (diff < 0.0f32) dPred[i] = -invN;
        else dPred[i] = 0.0f32;
      }
    }
  }
  return sumAbs * invN;
}

// Huber (Smooth L1) loss & gradient.
export function huberLossF32(pred: f32*, target: f32*, dPred: f32*, len: i32, delta: f32): f32 {
  if (len <= 0) return 0.0f32;
  let invN: f32 = 1.0f32 / (len as f32);
  let sum: f32 = 0.0f32;
  unsafe {
    let hasGrad: bool = (dPred as usize) != 0;
    for (let i: i32 = 0; i < len; i += 1) {
      let diff: f32 = pred[i] - target[i];
      let ad: f32 = absF32(diff);
      if (ad <= delta) {
        sum = sum + 0.5f32 * diff * diff;
        if (hasGrad) dPred[i] = invN * diff;
      } else {
        sum = sum + delta * (ad - 0.5f32 * delta);
        if (hasGrad) dPred[i] = invN * (delta if diff > 0.0f32 else -delta);
      }
    }
  }
  return sum * invN;
}

// Numerically stable Binary Cross-Entropy with Logits:
// loss = max(x, 0) - x * y + log(1 + exp(-|x|))
export function bceWithLogitsLossF32(logits: f32*, targets: f32*, dLogits: f32*, len: i32): f32 {
  if (len <= 0) return 0.0f32;
  let invN: f32 = 1.0f32 / (len as f32);
  let sum: f32 = 0.0f32;
  unsafe {
    let hasGrad: bool = (dLogits as usize) != 0;
    for (let i: i32 = 0; i < len; i += 1) {
      let x: f32 = logits[i];
      let y: f32 = targets[i];
      let maxX: f32 = x if x > 0.0f32 else 0.0f32;
      let ax: f32 = absF32(x);
      let eNeg: f32 = expF32(-ax);
      sum = sum + maxX - x * y + logF32(1.0f32 + eNeg);
      if (hasGrad) {
        let sig: f32 = (1.0f32 / (1.0f32 + eNeg)) if x >= 0.0f32 else (eNeg / (1.0f32 + eNeg));
        dLogits[i] = invN * (sig - y);
      }
    }
  }
  return sum * invN;
}

// Fused Cross-Entropy Loss over `batch x numClasses` logits & integer class targets.
// `probsScratch` must have length >= batch * numClasses (stores softmax probs).
// `dLogits` (if non-null) receives gradient `(probs - oneHot) / batch`.
export function crossEntropyLossF32(
  logits: f32*,
  targets: i32*,
  probsScratch: f32*,
  dLogits: f32*,
  batch: i32,
  numClasses: i32
): f32 {
  if (batch <= 0 || numClasses <= 0) return 0.0f32;
  softmaxRowsF32(logits, probsScratch, batch, numClasses);

  let invB: f32 = 1.0f32 / (batch as f32);
  let lossSum: f32 = 0.0f32;
  let eps: f32 = 1.0e-7 as f32;
  unsafe {
    let hasGrad: bool = (dLogits as usize) != 0;
    for (let b: i32 = 0; b < batch; b += 1) {
      let off: i32 = b * numClasses;
      let tgt: i32 = targets[b];
      if (tgt >= 0 && tgt < numClasses) {
        let p: f32 = probsScratch[off + tgt];
        lossSum = lossSum - logF32(p if p > eps else eps);
      }
      if (hasGrad) {
        for (let c: i32 = 0; c < numClasses; c += 1) {
          let p: f32 = probsScratch[off + c];
          dLogits[off + c] = invB * ((p - 1.0f32) if c == tgt else p);
        }
      }
    }
  }
  return lossSum * invB;
}

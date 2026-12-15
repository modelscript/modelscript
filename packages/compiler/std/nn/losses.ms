// SPDX-License-Identifier: AGPL-3.0-or-later
// Neural network loss functions & fused forward+backward kernels (f32).

import { absF32, expF32, logF32 } from "../math/elementary";
import { softmaxRowsF32 } from "./activations";

// Mean Squared Error loss & gradient w.r.t. `pred`.
export fn mseLossF32(pred: ptr<f32>, target: ptr<f32>, dPred: ptr<f32>, len: i32): f32 {
  if (len <= 0) return 0.0 as f32;
  let invN: f32 = (1.0 as f32) / (len as f32);
  let twoInvN: f32 = (2.0 as f32) * invN;
  let sumSq: f32 = 0.0 as f32;
  let hasGrad: bool = (dPred as usize) != 0;
  for (let i: i32 = 0; i < len; i += 1) {
    let diff: f32 = pred[i] - target[i];
    sumSq = sumSq + diff * diff;
    if (hasGrad) dPred[i] = twoInvN * diff;
  }
  return sumSq * invN;
}

// Mean Absolute Error (L1) loss & subgradient.
export fn maeLossF32(pred: ptr<f32>, target: ptr<f32>, dPred: ptr<f32>, len: i32): f32 {
  if (len <= 0) return 0.0 as f32;
  let invN: f32 = (1.0 as f32) / (len as f32);
  let sumAbs: f32 = 0.0 as f32;
  let hasGrad: bool = (dPred as usize) != 0;
  for (let i: i32 = 0; i < len; i += 1) {
    let diff: f32 = pred[i] - target[i];
    sumAbs = sumAbs + absF32(diff);
    if (hasGrad) {
      if (diff > (0.0 as f32)) dPred[i] = invN;
      else if (diff < (0.0 as f32)) dPred[i] = -invN;
      else dPred[i] = 0.0 as f32;
    }
  }
  return sumAbs * invN;
}

// Huber (Smooth L1) loss & gradient.
export fn huberLossF32(pred: ptr<f32>, target: ptr<f32>, dPred: ptr<f32>, len: i32, delta: f32): f32 {
  if (len <= 0) return 0.0 as f32;
  let invN: f32 = (1.0 as f32) / (len as f32);
  let sum: f32 = 0.0 as f32;
  let hasGrad: bool = (dPred as usize) != 0;
  for (let i: i32 = 0; i < len; i += 1) {
    let diff: f32 = pred[i] - target[i];
    let ad: f32 = absF32(diff);
    if (ad <= delta) {
      sum = sum + (0.5 as f32) * diff * diff;
      if (hasGrad) dPred[i] = invN * diff;
    } else {
      sum = sum + delta * (ad - (0.5 as f32) * delta);
      if (hasGrad) dPred[i] = invN * (diff > (0.0 as f32) ? delta : -delta);
    }
  }
  return sum * invN;
}

// Numerically stable Binary Cross-Entropy with Logits:
// loss = max(x, 0) - x * y + log(1 + exp(-|x|))
export fn bceWithLogitsLossF32(logits: ptr<f32>, targets: ptr<f32>, dLogits: ptr<f32>, len: i32): f32 {
  if (len <= 0) return 0.0 as f32;
  let invN: f32 = (1.0 as f32) / (len as f32);
  let sum: f32 = 0.0 as f32;
  let hasGrad: bool = (dLogits as usize) != 0;
  for (let i: i32 = 0; i < len; i += 1) {
    let x: f32 = logits[i];
    let y: f32 = targets[i];
    let maxX: f32 = x > (0.0 as f32) ? x : (0.0 as f32);
    let ax: f32 = absF32(x);
    let eNeg: f32 = expF32(-ax);
    sum = sum + maxX - x * y + logF32((1.0 as f32) + eNeg);
    if (hasGrad) {
      let sig: f32 = x >= (0.0 as f32) ? ((1.0 as f32) / ((1.0 as f32) + eNeg)) : (eNeg / ((1.0 as f32) + eNeg));
      dLogits[i] = invN * (sig - y);
    }
  }
  return sum * invN;
}

// Fused Cross-Entropy Loss over `batch x numClasses` logits & integer class targets.
// `probsScratch` must have length >= batch * numClasses (stores softmax probs).
// `dLogits` (if non-null) receives gradient `(probs - oneHot) / batch`.
export fn crossEntropyLossF32(
  logits: ptr<f32>,
  targets: ptr<i32>,
  probsScratch: ptr<f32>,
  dLogits: ptr<f32>,
  batch: i32,
  numClasses: i32
): f32 {
  if (batch <= 0 || numClasses <= 0) return 0.0 as f32;
  softmaxRowsF32(logits, probsScratch, batch, numClasses);

  let invB: f32 = (1.0 as f32) / (batch as f32);
  let lossSum: f32 = 0.0 as f32;
  let hasGrad: bool = (dLogits as usize) != 0;
  let eps: f32 = 1.0e-7 as f32;

  for (let b: i32 = 0; b < batch; b += 1) {
    let off: i32 = b * numClasses;
    let tgt: i32 = targets[b];
    if (tgt >= 0 && tgt < numClasses) {
      let p: f32 = probsScratch[off + tgt];
      lossSum = lossSum - logF32(p > eps ? p : eps);
    }
    if (hasGrad) {
      for (let c: i32 = 0; c < numClasses; c += 1) {
        let p: f32 = probsScratch[off + c];
        dLogits[off + c] = invB * (c == tgt ? (p - (1.0 as f32)) : p);
      }
    }
  }
  return lossSum * invB;
}

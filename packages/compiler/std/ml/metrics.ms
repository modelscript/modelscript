// SPDX-License-Identifier: AGPL-3.0-or-later
// Classical ML & neural network evaluation metrics (accuracy, F1, R^2, confusion matrix).

import { argmaxF32 } from "../numeric/stats";

export function accuracyI32(preds: ptr<i32>, targets: ptr<i32>, len: i32): f64 {
  if (len <= 0) return 0.0;
  let correct: i32 = 0;
  for (let i: i32 = 0; i < len; i += 1) {
    if (preds[i] == targets[i]) correct += 1;
  }
  return (correct as f64) / (len as f64);
}

export function accuracyLogitsF32(logits: ptr<f32>, targets: ptr<i32>, batch: i32, numClasses: i32): f64 {
  if (batch <= 0 || numClasses <= 0) return 0.0;
  let correct: i32 = 0;
  for (let b: i32 = 0; b < batch; b += 1) {
    let rowPtr: ptr<f32> = ((logits as usize) + ((b * numClasses * 4) as usize)) as ptr<f32>;
    if (argmaxF32(rowPtr, numClasses) == targets[b]) {
      correct += 1;
    }
  }
  return (correct as f64) / (batch as f64);
}

export function r2ScoreF64(preds: ptr<f64>, targets: ptr<f64>, len: i32): f64 {
  if (len <= 0) return 0.0;
  let meanY: f64 = 0.0;
  for (let i: i32 = 0; i < len; i += 1) meanY += targets[i];
  meanY /= (len as f64);

  let ssRes: f64 = 0.0;
  let ssTot: f64 = 0.0;
  for (let i: i32 = 0; i < len; i += 1) {
    let err: f64 = targets[i] - preds[i];
    let dev: f64 = targets[i] - meanY;
    ssRes += err * err;
    ssTot += dev * dev;
  }
  if (ssTot <= 0.0) return 1.0 if ssRes == 0.0 else 0.0;
  return 1.0 - (ssRes / ssTot);
}

export function binaryF1ScoreI32(preds: ptr<i32>, targets: ptr<i32>, len: i32): f64 {
  let tp: i32 = 0;
  let fp: i32 = 0;
  let fnCount: i32 = 0;
  for (let i: i32 = 0; i < len; i += 1) {
    let p: i32 = 1 if preds[i] != 0 else 0;
    let t: i32 = 1 if targets[i] != 0 else 0;
    if (p == 1 && t == 1) tp += 1;
    else if (p == 1 && t == 0) fp += 1;
    else if (p == 0 && t == 1) fnCount += 1;
  }
  let denom: i32 = 2 * tp + fp + fnCount;
  return ((2.0 * (tp as f64)) / (denom as f64)) if denom > 0 else 0.0;
}

export function confusionMatrixAdd(
  preds: ptr<i32>,
  targets: ptr<i32>,
  len: i32,
  numClasses: i32,
  outMat: ptr<i32>
): void {
  for (let i: i32 = 0; i < numClasses * numClasses; i += 1) outMat[i] = 0;
  for (let i: i32 = 0; i < len; i += 1) {
    let t: i32 = targets[i];
    let p: i32 = preds[i];
    if (t >= 0 && t < numClasses && p >= 0 && p < numClasses) {
      outMat[t * numClasses + p] += 1;
    }
  }
}

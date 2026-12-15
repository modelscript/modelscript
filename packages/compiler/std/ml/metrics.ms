// SPDX-License-Identifier: AGPL-3.0-or-later
// Classical ML & neural network evaluation metrics (accuracy, F1, R^2, confusion matrix).

import { argmaxF32 } from "../sci/stats";

export fn accuracyI32(preds: ptr<i32>, targets: ptr<i32>, len: i32): f64 {
  if (len <= 0) return 0.0;
  let correct: i32 = 0;
  for (let i: i32 = 0; i < len; i += 1) {
    if (preds[i] == targets[i]) correct += 1;
  }
  return (correct as f64) / (len as f64);
}

export fn accuracyLogitsF32(logits: ptr<f32>, targets: ptr<i32>, batch: i32, numClasses: i32): f64 {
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

export fn r2ScoreF64(preds: ptr<f64>, targets: ptr<f64>, len: i32): f64 {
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
  if (ssTot <= 0.0) return ssRes == 0.0 ? 1.0 : 0.0;
  return 1.0 - (ssRes / ssTot);
}

export fn binaryF1ScoreI32(preds: ptr<i32>, targets: ptr<i32>, len: i32): f64 {
  let tp: i32 = 0;
  let fp: i32 = 0;
  let fnCount: i32 = 0;
  for (let i: i32 = 0; i < len; i += 1) {
    let p: i32 = preds[i] != 0 ? 1 : 0;
    let t: i32 = targets[i] != 0 ? 1 : 0;
    if (p == 1 && t == 1) tp += 1;
    else if (p == 1 && t == 0) fp += 1;
    else if (p == 0 && t == 1) fnCount += 1;
  }
  let denom: i32 = 2 * tp + fp + fnCount;
  return denom > 0 ? ((2.0 * (tp as f64)) / (denom as f64)) : 0.0;
}

export fn confusionMatrixAdd(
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

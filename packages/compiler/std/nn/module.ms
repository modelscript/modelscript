// SPDX-License-Identifier: AGPL-3.0-or-later
// High-level arena-managed Neural Network layers, AdamW state, & DataLoader helpers (f32).

import { stdAlloc } from "../alloc/arena";
import { initXavierUniformF32, Pcg32 } from "../rand/random";
import { linearBackwardF32, linearForwardF32 } from "./layers";
import { adamWStepF32, zeroGradF32 } from "./optim";

export struct LinearLayer {
  inDim: i32;
  outDim: i32;
  w: ptr<f32>;
  b: ptr<f32>;
  dw: ptr<f32>;
  db: ptr<f32>;
  mw: ptr<f32>;
  vw: ptr<f32>;
  mb: ptr<f32>;
  vb: ptr<f32>;
}

export fn linearLayerNew(rng: Pcg32, inDim: i32, outDim: i32): usize {
  let lp: usize = stdAlloc(sizeof(LinearLayer));
  let l: LinearLayer = changetype<LinearLayer>(lp);
  l.inDim = inDim;
  l.outDim = outDim;
  let wLen: i32 = inDim * outDim;
  l.w = stdAlloc(wLen * 4) as ptr<f32>;
  l.b = stdAlloc(outDim * 4) as ptr<f32>;
  l.dw = stdAlloc(wLen * 4) as ptr<f32>;
  l.db = stdAlloc(outDim * 4) as ptr<f32>;
  l.mw = stdAlloc(wLen * 4) as ptr<f32>;
  l.vw = stdAlloc(wLen * 4) as ptr<f32>;
  l.mb = stdAlloc(outDim * 4) as ptr<f32>;
  l.vb = stdAlloc(outDim * 4) as ptr<f32>;
  initXavierUniformF32(rng, l.w, wLen, inDim, outDim);
  zeroGradF32(l.b, outDim);
  zeroGradF32(l.dw, wLen);
  zeroGradF32(l.db, outDim);
  zeroGradF32(l.mw, wLen);
  zeroGradF32(l.vw, wLen);
  zeroGradF32(l.mb, outDim);
  zeroGradF32(l.vb, outDim);
  return lp;
}

export fn linearLayerForward(lp: usize, x: ptr<f32>, y: ptr<f32>, batch: i32): void {
  let l: LinearLayer = changetype<LinearLayer>(lp);
  linearForwardF32(x, l.w, l.b, y, batch, l.inDim, l.outDim);
}

export fn linearLayerBackward(lp: usize, x: ptr<f32>, dY: ptr<f32>, dX: ptr<f32>, batch: i32): void {
  let l: LinearLayer = changetype<LinearLayer>(lp);
  linearBackwardF32(x, l.w, dY, dX, l.dw, l.db, batch, l.inDim, l.outDim);
}

export fn linearLayerZeroGrad(lp: usize): void {
  let l: LinearLayer = changetype<LinearLayer>(lp);
  zeroGradF32(l.dw, l.inDim * l.outDim);
  zeroGradF32(l.db, l.outDim);
}

export fn linearLayerStepAdamW(lp: usize, stepNum: i32, lr: f32, weightDecay: f32): void {
  let l: LinearLayer = changetype<LinearLayer>(lp);
  let b1: f32 = 0.9 as f32;
  let b2: f32 = 0.999 as f32;
  let eps: f32 = 1.0e-8 as f32;
  adamWStepF32(l.w, l.dw, l.mw, l.vw, l.inDim * l.outDim, stepNum, lr, b1, b2, eps, weightDecay);
  adamWStepF32(l.b, l.db, l.mb, l.vb, l.outDim, stepNum, lr, b1, b2, eps, 0.0 as f32);
}

// Gather a mini-batch of `batchSize` rows using shuffled `indices[start..start+batchSize]`.
export fn dataLoaderBatchF32(
  x: ptr<f32>,
  y: ptr<f32>,
  indices: ptr<i32>,
  start: i32,
  batchSize: i32,
  inDim: i32,
  outDim: i32,
  outX: ptr<f32>,
  outY: ptr<f32>
): void {
  for (let b: i32 = 0; b < batchSize; b += 1) {
    let row: i32 = indices[start + b];
    for (let i: i32 = 0; i < inDim; i += 1) {
      outX[b * inDim + i] = x[row * inDim + i];
    }
    for (let o: i32 = 0; o < outDim; o += 1) {
      outY[b * outDim + o] = y[row * outDim + o];
    }
  }
}

// Unified Dataset / BatchIterator descriptor over contiguous f32 features & targets.
export struct DatasetF32 {
  x: ptr<f32>;
  y: ptr<f32>;
  numSamples: i32;
  inDim: i32;
  outDim: i32;
  batchSize: i32;
  cursor: i32;
  indices: ptr<i32>;
}

export fn datasetF32New(
  x: ptr<f32>,
  y: ptr<f32>,
  numSamples: i32,
  inDim: i32,
  outDim: i32,
  batchSize: i32
): usize {
  let dp: usize = stdAlloc(sizeof(DatasetF32));
  let d: DatasetF32 = changetype<DatasetF32>(dp);
  d.x = x;
  d.y = y;
  d.numSamples = numSamples;
  d.inDim = inDim;
  d.outDim = outDim;
  d.batchSize = batchSize > 0 ? batchSize : 1;
  d.cursor = 0;
  d.indices = stdAlloc((numSamples > 0 ? numSamples : 1) * 4) as ptr<i32>;
  for (let i: i32 = 0; i < numSamples; i += 1) d.indices[i] = i;
  return dp;
}

export fn datasetF32Reset(dp: usize): void {
  if (dp != 0) changetype<DatasetF32>(dp).cursor = 0;
}

export fn datasetF32NextBatch(dp: usize, outX: ptr<f32>, outY: ptr<f32>): i32 {
  if (dp == 0) return 0;
  let d: DatasetF32 = changetype<DatasetF32>(dp);
  if (d.cursor >= d.numSamples) return 0;
  let rem: i32 = d.numSamples - d.cursor;
  let bs: i32 = rem < d.batchSize ? rem : d.batchSize;
  dataLoaderBatchF32(d.x, d.y, d.indices, d.cursor, bs, d.inDim, d.outDim, outX, outY);
  d.cursor += bs;
  return bs;
}

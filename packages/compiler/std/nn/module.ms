// SPDX-License-Identifier: AGPL-3.0-or-later
// High-level arena-managed Neural Network layers, AdamW state, & DataLoader helpers (f32).

import { stdAlloc } from "../alloc/arena";
import { initXavierUniformF32, Pcg32 } from "../rand/random";
import { linearBackwardF32, linearForwardF32 } from "./layers";
import { adamWStepF32, ParamListF32, paramListNew, paramListPush, paramListZeroGrad, ParamViewF32, zeroGradF32 } from "./optim";
export { ParamListF32, paramListNew, paramListPush, paramListZeroGrad, ParamViewF32 } from "./optim";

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

export function linearLayerNew(rng: Pcg32, inDim: i32, outDim: i32): usize {
  let lp: usize = stdAlloc(sizeof(LinearLayer));
  let l: LinearLayer = (lp as LinearLayer);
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

export function linearLayerForward(lp: usize, x: ptr<f32>, y: ptr<f32>, batch: i32): void {
  let l: LinearLayer = (lp as LinearLayer);
  linearForwardF32(x, l.w, l.b, y, batch, l.inDim, l.outDim);
}

export function linearLayerBackward(lp: usize, x: ptr<f32>, dY: ptr<f32>, dX: ptr<f32>, batch: i32): void {
  let l: LinearLayer = (lp as LinearLayer);
  linearBackwardF32(x, l.w, dY, dX, l.dw, l.db, batch, l.inDim, l.outDim);
}

export function linearLayerZeroGrad(lp: usize): void {
  let l: LinearLayer = (lp as LinearLayer);
  zeroGradF32(l.dw, l.inDim * l.outDim);
  zeroGradF32(l.db, l.outDim);
}

export function linearLayerStepAdamW(lp: usize, stepNum: i32, lr: f32, weightDecay: f32): void {
  let l: LinearLayer = (lp as LinearLayer);
  let b1: f32 = 0.9f32;
  let b2: f32 = 0.999f32;
  let eps: f32 = 1.0e-8 as f32;
  adamWStepF32(l.w, l.dw, l.mw, l.vw, l.inDim * l.outDim, stepNum, lr, b1, b2, eps, weightDecay);
  adamWStepF32(l.b, l.db, l.mb, l.vb, l.outDim, stepNum, lr, b1, b2, eps, 0.0f32);
}

// Gather a mini-batch of `batchSize` rows using shuffled `indices[start..start+batchSize]`.
export function dataLoaderBatchF32(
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

export function datasetF32New(
  x: ptr<f32>,
  y: ptr<f32>,
  numSamples: i32,
  inDim: i32,
  outDim: i32,
  batchSize: i32
): usize {
  let dp: usize = stdAlloc(sizeof(DatasetF32));
  let d: DatasetF32 = (dp as DatasetF32);
  d.x = x;
  d.y = y;
  d.numSamples = numSamples;
  d.inDim = inDim;
  d.outDim = outDim;
  d.batchSize = batchSize if batchSize > 0 else 1;
  d.cursor = 0;
  d.indices = stdAlloc((numSamples if numSamples > 0 else 1) * 4) as ptr<i32>;
  for (let i: i32 = 0; i < numSamples; i += 1) d.indices[i] = i;
  return dp;
}

export function datasetF32Reset(dp: usize): void {
  if (dp != 0) (dp as DatasetF32).cursor = 0;
}

export function datasetF32NextBatch(dp: usize, outX: ptr<f32>, outY: ptr<f32>): i32 {
  if (dp == 0) return 0;
  let d: DatasetF32 = (dp as DatasetF32);
  if (d.cursor >= d.numSamples) return 0;
  let rem: i32 = d.numSamples - d.cursor;
  let bs: i32 = rem if rem < d.batchSize else d.batchSize;
  dataLoaderBatchF32(d.x, d.y, d.indices, d.cursor, bs, d.inDim, d.outDim, outX, outY);
  d.cursor += bs;
  return bs;
}

// ============================================================================
// Decoupled Module / Parameter API (weight-only layers; no embedded optimizer state)
// ============================================================================

// Weight-only Linear layer (no embedded AdamW moment buffers)
export struct Linear {
  inDim: i32;
  outDim: i32;
  w: ptr<f32>;
  b: ptr<f32>;
  dw: ptr<f32>;
  db: ptr<f32>;
}

export function linearNew(rng: Pcg32, inDim: i32, outDim: i32): Linear {
  let lp: usize = stdAlloc(sizeof(Linear));
  let l: Linear = lp as Linear;
  l.inDim = inDim;
  l.outDim = outDim;
  let wLen: i32 = inDim * outDim;
  l.w = stdAlloc(wLen * 4) as ptr<f32>;
  l.b = stdAlloc(outDim * 4) as ptr<f32>;
  l.dw = stdAlloc(wLen * 4) as ptr<f32>;
  l.db = stdAlloc(outDim * 4) as ptr<f32>;
  initXavierUniformF32(rng, l.w, wLen, inDim, outDim);
  zeroGradF32(l.b, outDim);
  zeroGradF32(l.dw, wLen);
  zeroGradF32(l.db, outDim);
  return l;
}

export function Linear_forward(l: Linear, x: ptr<f32>, y: ptr<f32>, batch: i32): void {
  linearForwardF32(x, l.w, l.b, y, batch, l.inDim, l.outDim);
}

export function Linear_backward(l: Linear, x: ptr<f32>, dY: ptr<f32>, dX: ptr<f32>, batch: i32): void {
  linearBackwardF32(x, l.w, dY, dX, l.dw, l.db, batch, l.inDim, l.outDim);
}

export function Linear_collectParams(l: Linear, out: ParamListF32): void {
  paramListPush(out, l.w, l.dw, l.inDim * l.outDim, "w" as usize, 1);
  paramListPush(out, l.b, l.db, l.outDim, "b" as usize, 1);
}

export function Linear_zeroGrad(l: Linear): void {
  zeroGradF32(l.dw, l.inDim * l.outDim);
  zeroGradF32(l.db, l.outDim);
}

// Weight-only RMSNorm layer
export struct RMSNorm {
  dim: i32;
  eps: f32;
  w: ptr<f32>;
  dw: ptr<f32>;
}

export function rmsNormNew(dim: i32, eps: f32): RMSNorm {
  let np: usize = stdAlloc(sizeof(RMSNorm));
  let n: RMSNorm = np as RMSNorm;
  n.dim = dim;
  n.eps = eps;
  n.w = stdAlloc(dim * 4) as ptr<f32>;
  n.dw = stdAlloc(dim * 4) as ptr<f32>;
  for (let i: i32 = 0; i < dim; i += 1) {
    n.w[i] = 1.0f32;
    n.dw[i] = 0.0f32;
  }
  return n;
}

export function RMSNorm_collectParams(n: RMSNorm, out: ParamListF32): void {
  paramListPush(out, n.w, n.dw, n.dim, "weight" as usize, 6);
}

export function RMSNorm_zeroGrad(n: RMSNorm): void {
  zeroGradF32(n.dw, n.dim);
}

// Weight-only LayerNorm layer
export struct LayerNorm {
  dim: i32;
  eps: f32;
  gamma: ptr<f32>;
  beta: ptr<f32>;
  dGamma: ptr<f32>;
  dBeta: ptr<f32>;
}

export function layerNormNew(dim: i32, eps: f32): LayerNorm {
  let np: usize = stdAlloc(sizeof(LayerNorm));
  let n: LayerNorm = np as LayerNorm;
  n.dim = dim;
  n.eps = eps;
  n.gamma = stdAlloc(dim * 4) as ptr<f32>;
  n.beta = stdAlloc(dim * 4) as ptr<f32>;
  n.dGamma = stdAlloc(dim * 4) as ptr<f32>;
  n.dBeta = stdAlloc(dim * 4) as ptr<f32>;
  for (let i: i32 = 0; i < dim; i += 1) {
    n.gamma[i] = 1.0f32;
    n.beta[i] = 0.0f32;
    n.dGamma[i] = 0.0f32;
    n.dBeta[i] = 0.0f32;
  }
  return n;
}

export function LayerNorm_collectParams(n: LayerNorm, out: ParamListF32): void {
  paramListPush(out, n.gamma, n.dGamma, n.dim, "gamma" as usize, 5);
  paramListPush(out, n.beta, n.dBeta, n.dim, "beta" as usize, 4);
}

export function LayerNorm_zeroGrad(n: LayerNorm): void {
  zeroGradF32(n.dGamma, n.dim);
  zeroGradF32(n.dBeta, n.dim);
}

// Weight-only Embedding layer
export struct Embedding {
  vocabSize: i32;
  dim: i32;
  w: ptr<f32>;
  dw: ptr<f32>;
}

export function embeddingNew(rng: Pcg32, vocabSize: i32, dim: i32): Embedding {
  let ep: usize = stdAlloc(sizeof(Embedding));
  let e: Embedding = ep as Embedding;
  e.vocabSize = vocabSize;
  e.dim = dim;
  let total: i32 = vocabSize * dim;
  e.w = stdAlloc(total * 4) as ptr<f32>;
  e.dw = stdAlloc(total * 4) as ptr<f32>;
  initXavierUniformF32(rng, e.w, total, vocabSize, dim);
  zeroGradF32(e.dw, total);
  return e;
}

export function Embedding_forward(e: Embedding, tokenIds: ptr<i32>, seqLen: i32, out: ptr<f32>): void {
  for (let t: i32 = 0; t < seqLen; t += 1) {
    let tid: i32 = tokenIds[t];
    let srcOff: i32 = tid * e.dim;
    let dstOff: i32 = t * e.dim;
    for (let d: i32 = 0; d < e.dim; d += 1) out[dstOff + d] = e.w[srcOff + d];
  }
}

export function Embedding_collectParams(e: Embedding, out: ParamListF32): void {
  paramListPush(out, e.w, e.dw, e.vocabSize * e.dim, "embed" as usize, 5);
}

export function Embedding_zeroGrad(e: Embedding): void {
  zeroGradF32(e.dw, e.vocabSize * e.dim);
}

// Weight-only SwiGLU MLP block (gate, up, down)
export struct SwiGLU {
  inDim: i32;
  hiddenDim: i32;
  gate: Linear;
  up: Linear;
  down: Linear;
}

export function swiGluNew(rng: Pcg32, inDim: i32, hiddenDim: i32): SwiGLU {
  let sp: usize = stdAlloc(sizeof(SwiGLU));
  let s: SwiGLU = sp as SwiGLU;
  s.inDim = inDim;
  s.hiddenDim = hiddenDim;
  s.gate = linearNew(rng, inDim, hiddenDim);
  s.up = linearNew(rng, inDim, hiddenDim);
  s.down = linearNew(rng, hiddenDim, inDim);
  return s;
}

export function SwiGLU_collectParams(s: SwiGLU, out: ParamListF32): void {
  Linear_collectParams(s.gate, out);
  Linear_collectParams(s.up, out);
  Linear_collectParams(s.down, out);
}

export function SwiGLU_zeroGrad(s: SwiGLU): void {
  Linear_zeroGrad(s.gate);
  Linear_zeroGrad(s.up);
  Linear_zeroGrad(s.down);
}

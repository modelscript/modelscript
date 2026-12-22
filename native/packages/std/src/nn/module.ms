// SPDX-License-Identifier: AGPL-3.0-or-later
// High-level arena-managed Neural Network layers, weight initializers, AdamW state,
// and DataLoader helpers (f32).
// Reuses `alloc` from `mem/arena`, `sqrt` from `core/math`, and `Rng` (Xoshiro256**) from `math/random`.

import { alloc } from "../mem/arena";
import { sqrt } from "../core/math";
import { Rng } from "../math/random";
import { linearBackwardF32, linearForwardF32 } from "./layers";
import { adamWStepF32, zeroGradF32 } from "./optim";

// --- Weight Initializers & Shuffle (backed by `Rng` from `@modelscript/std/math/random`) ---

export function randFillUniformF32(rng: Rng, dst: f32*, len: i32, lo: f32, hi: f32): void {
  let span: f64 = (hi - lo) as f64;
  let base: f64 = lo as f64;
  unsafe {
    for (let i: i32 = 0; i < len; i += 1) {
      dst[i] = (base + span * rng.nextF64()) as f32;
    }
  }
}

export function randFillNormalF32(rng: Rng, dst: f32*, len: i32, mean: f32, std: f32): void {
  let m: f64 = mean as f64;
  let s: f64 = std as f64;
  unsafe {
    for (let i: i32 = 0; i < len; i += 1) {
      dst[i] = rng.nextNormal(m, s) as f32;
    }
  }
}

export function initXavierUniformF32(rng: Rng, dst: f32*, len: i32, fanIn: i32, fanOut: i32): void {
  let denom: f64 = (fanIn + fanOut) as f64;
  if (denom <= 0.0) return;
  let limit: f32 = sqrt(6.0 / denom) as f32;
  randFillUniformF32(rng, dst, len, -limit, limit);
}

export function initXavierNormalF32(rng: Rng, dst: f32*, len: i32, fanIn: i32, fanOut: i32): void {
  let denom: f64 = (fanIn + fanOut) as f64;
  if (denom <= 0.0) return;
  let std: f32 = sqrt(2.0 / denom) as f32;
  randFillNormalF32(rng, dst, len, 0.0f32, std);
}

export function initKaimingUniformF32(rng: Rng, dst: f32*, len: i32, fanIn: i32): void {
  if (fanIn <= 0) return;
  let limit: f32 = sqrt(6.0 / (fanIn as f64)) as f32;
  randFillUniformF32(rng, dst, len, -limit, limit);
}

export function initKaimingNormalF32(rng: Rng, dst: f32*, len: i32, fanIn: i32): void {
  if (fanIn <= 0) return;
  let std: f32 = sqrt(2.0 / (fanIn as f64)) as f32;
  randFillNormalF32(rng, dst, len, 0.0f32, std);
}

export function shuffleI32(rng: Rng, arr: i32*, len: i32): void {
  let i: i32 = len - 1;
  unsafe {
    while (i > 0) {
      let j: i32 = rng.nextRangeI64(0 as i64, (i + 1) as i64) as i32;
      let tmp: i32 = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
      i -= 1;
    }
  }
}

// --- Arena-Managed Linear Layer with AdamW Optimizer State ---

export class LinearLayer {
  inDim: i32;
  outDim: i32;
  w: f32*;
  b: f32*;
  dw: f32*;
  db: f32*;
  mw: f32*;
  vw: f32*;
  mb: f32*;
  vb: f32*;
}

export function linearLayerNew(rng: Rng, inDim: i32, outDim: i32): LinearLayer {
  let l = new LinearLayer();
  l.inDim = inDim;
  l.outDim = outDim;
  let wLen: i32 = inDim * outDim;
  let wBytes: usize = ((wLen if wLen > 0 else 1) as usize) * 4;
  let bBytes: usize = ((outDim if outDim > 0 else 1) as usize) * 4;
  unsafe {
    l.w = alloc(wBytes) as f32*;
    l.b = alloc(bBytes) as f32*;
    l.dw = alloc(wBytes) as f32*;
    l.db = alloc(bBytes) as f32*;
    l.mw = alloc(wBytes) as f32*;
    l.vw = alloc(wBytes) as f32*;
    l.mb = alloc(bBytes) as f32*;
    l.vb = alloc(bBytes) as f32*;
  }
  initXavierUniformF32(rng, l.w, wLen, inDim, outDim);
  zeroGradF32(l.b, outDim);
  zeroGradF32(l.dw, wLen);
  zeroGradF32(l.db, outDim);
  zeroGradF32(l.mw, wLen);
  zeroGradF32(l.vw, wLen);
  zeroGradF32(l.mb, outDim);
  zeroGradF32(l.vb, outDim);
  return l;
}

export function linearLayerForward(l: LinearLayer, x: f32*, y: f32*, batch: i32): void {
  unsafe {
    if ((l as usize) == 0) return;
  }
  linearForwardF32(x, l.w, l.b, y, batch, l.inDim, l.outDim);
}

export function linearLayerBackward(l: LinearLayer, x: f32*, dY: f32*, dX: f32*, batch: i32): void {
  unsafe {
    if ((l as usize) == 0) return;
  }
  linearBackwardF32(x, l.w, dY, dX, l.dw, l.db, batch, l.inDim, l.outDim);
}

export function linearLayerZeroGrad(l: LinearLayer): void {
  unsafe {
    if ((l as usize) == 0) return;
  }
  zeroGradF32(l.dw, l.inDim * l.outDim);
  zeroGradF32(l.db, l.outDim);
}

export function linearLayerStepAdamW(l: LinearLayer, stepNum: i32, lr: f32, weightDecay: f32): void {
  unsafe {
    if ((l as usize) == 0) return;
  }
  let b1: f32 = 0.9f32;
  let b2: f32 = 0.999f32;
  let eps: f32 = 1.0e-8 as f32;
  adamWStepF32(l.w, l.dw, l.mw, l.vw, l.inDim * l.outDim, stepNum, lr, b1, b2, eps, weightDecay);
  adamWStepF32(l.b, l.db, l.mb, l.vb, l.outDim, stepNum, lr, b1, b2, eps, 0.0f32);
}

// --- Mini-Batch DataLoader & Dataset Iterator ---

// Gather a mini-batch of `batchSize` rows using shuffled `indices[start..start+batchSize]`.
export function dataLoaderBatchF32(
  x: f32*,
  y: f32*,
  indices: i32*,
  start: i32,
  batchSize: i32,
  inDim: i32,
  outDim: i32,
  outX: f32*,
  outY: f32*
): void {
  unsafe {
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
}

export class DatasetF32 {
  x: f32*;
  y: f32*;
  numSamples: i32;
  inDim: i32;
  outDim: i32;
  batchSize: i32;
  cursor: i32;
  indices: i32*;
}

export function datasetF32New(
  x: f32*,
  y: f32*,
  numSamples: i32,
  inDim: i32,
  outDim: i32,
  batchSize: i32
): DatasetF32 {
  let d = new DatasetF32();
  d.x = x;
  d.y = y;
  d.numSamples = numSamples;
  d.inDim = inDim;
  d.outDim = outDim;
  d.batchSize = batchSize if batchSize > 0 else 1;
  d.cursor = 0;
  let nAlloc: usize = ((numSamples if numSamples > 0 else 1) as usize) * 4;
  unsafe {
    d.indices = alloc(nAlloc) as i32*;
    for (let i: i32 = 0; i < numSamples; i += 1) d.indices[i] = i;
  }
  return d;
}

export function datasetF32Reset(d: DatasetF32): void {
  unsafe {
    if ((d as usize) != 0) d.cursor = 0;
  }
}

export function datasetF32NextBatch(d: DatasetF32, outX: f32*, outY: f32*): i32 {
  unsafe {
    if ((d as usize) == 0) return 0;
  }
  if (d.cursor >= d.numSamples) return 0;
  let rem: i32 = d.numSamples - d.cursor;
  let bs: i32 = rem if rem < d.batchSize else d.batchSize;
  dataLoaderBatchF32(d.x, d.y, d.indices, d.cursor, bs, d.inDim, d.outDim, outX, outY);
  d.cursor += bs;
  return bs;
}

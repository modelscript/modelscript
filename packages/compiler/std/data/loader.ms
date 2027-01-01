// SPDX-License-Identifier: AGPL-3.0-or-later
// Shuffled mini-batch DataLoader (L2, zero stage0 deps).

import { stdAlloc } from "../alloc/arena";

export struct BatchLoaderF32 {
  x: ptr<f32>;
  y: ptr<f32>;
  numSamples: i32;
  inDim: i32;
  outDim: i32;
  batchSize: i32;
  cursor: i32;
  indices: ptr<i32>;
  rngState: u32;
}

export function batchLoaderNew(
  x: ptr<f32>,
  y: ptr<f32>,
  numSamples: i32,
  inDim: i32,
  outDim: i32,
  batchSize: i32,
  seed: u32
): BatchLoaderF32 {
  let lp: usize = stdAlloc(sizeof(BatchLoaderF32));
  let l: BatchLoaderF32 = lp as BatchLoaderF32;
  l.x = x;
  l.y = y;
  l.numSamples = numSamples;
  l.inDim = inDim;
  l.outDim = outDim;
  l.batchSize = batchSize if batchSize > 0 else 1;
  l.cursor = 0;
  l.rngState = seed if seed != (0u32) else 0x9e3779b9u32;
  l.indices = stdAlloc((numSamples if numSamples > 0 else 1) * 4) as ptr<i32>;
  for (let i: i32 = 0; i < numSamples; i += 1) l.indices[i] = i;
  return l;
}

function loaderNextU32(l: BatchLoaderF32): u32 {
  let x: u32 = l.rngState;
  x = x ^ (x << (13u32));
  x = x ^ (x >> (17u32));
  x = x ^ (x << (5u32));
  l.rngState = x;
  return x;
}

export function batchLoaderShuffle(l: BatchLoaderF32): void {
  l.cursor = 0;
  let i: i32 = l.numSamples - 1;
  while (i > 0) {
    let j: i32 = ((loaderNextU32(l) & (0x7fffffffu32)) as i32) % (i + 1);
    let tmp: i32 = l.indices[i];
    l.indices[i] = l.indices[j];
    l.indices[j] = tmp;
    i -= 1;
  }
}

export function batchLoaderReset(l: BatchLoaderF32): void {
  l.cursor = 0;
}

export function batchLoaderNext(l: BatchLoaderF32, outX: ptr<f32>, outY: ptr<f32>): i32 {
  if (l.cursor >= l.numSamples) return 0;
  let rem: i32 = l.numSamples - l.cursor;
  let bs: i32 = rem if rem < l.batchSize else l.batchSize;
  for (let b: i32 = 0; b < bs; b += 1) {
    let row: i32 = l.indices[l.cursor + b];
    for (let i: i32 = 0; i < l.inDim; i += 1) {
      outX[b * l.inDim + i] = l.x[row * l.inDim + i];
    }
    for (let o: i32 = 0; o < l.outDim; o += 1) {
      outY[b * l.outDim + o] = l.y[row * l.outDim + o];
    }
  }
  l.cursor += bs;
  return bs;
}

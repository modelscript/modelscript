// SPDX-License-Identifier: AGPL-3.0-or-later
// LLM / Transformer kernels (f32): RoPE, SwiGLU, KV-Cache, Grouped-Query Attention (GQA),
// and FlashAttention-style Tiled Online-Softmax Attention (zero N x N score allocation).

import { stdAlloc } from "../alloc/arena";
import { cosF32, expF32, powF32, rsqrtF32, sigmoidF32, sinF32 } from "../math/elementary";
import { softmaxRowsF32 } from "./activations";

// ============================================================================
// Rotary Position Embeddings (RoPE) & SwiGLU
// ============================================================================

export function applyRopeF32(vec: ptr<f32>, headDim: i32, pos: i32, thetaBase: f32): void {
  let half: i32 = headDim >> 1;
  let posF: f32 = pos as f32;
  for (let i: i32 = 0; i < half; i += 1) {
    let freq: f32 = (1.0f32) / powF32(thetaBase, ((2 * i) as f32) / (headDim as f32));
    let ang: f32 = posF * freq;
    let c: f32 = cosF32(ang);
    let s: f32 = sinF32(ang);
    let idx0: i32 = 2 * i;
    let idx1: i32 = idx0 + 1;
    let v0: f32 = vec[idx0];
    let v1: f32 = vec[idx1];
    vec[idx0] = v0 * c - v1 * s;
    vec[idx1] = v0 * s + v1 * c;
  }
}

export function swigluForwardF32(gate: ptr<f32>, up: ptr<f32>, out: ptr<f32>, len: i32): void {
  for (let i: i32 = 0; i < len; i += 1) {
    let g: f32 = gate[i];
    out[i] = g * sigmoidF32(g) * up[i];
  }
}

// ============================================================================
// KV-Cache & Grouped-Query Attention (GQA) Autoregressive Decode Step
// ============================================================================

export struct KvCacheF32 {
  maxSeq: i32;
  nKvHeads: i32;
  headDim: i32;
  kBuf: ptr<f32>;
  vBuf: ptr<f32>;
}

export function kvCacheNew(maxSeq: i32, nKvHeads: i32, headDim: i32): usize {
  let cp: usize = stdAlloc(sizeof(KvCacheF32));
  let c: KvCacheF32 = (cp as KvCacheF32);
  c.maxSeq = maxSeq;
  c.nKvHeads = nKvHeads;
  c.headDim = headDim;
  let elems: i32 = maxSeq * nKvHeads * headDim;
  c.kBuf = stdAlloc(elems * 4) as ptr<f32>;
  c.vBuf = stdAlloc(elems * 4) as ptr<f32>;
  return cp;
}

export function kvCacheAppendF32(cp: usize, pos: i32, kVec: ptr<f32>, vVec: ptr<f32>): void {
  if (cp == 0) return;
  let c: KvCacheF32 = (cp as KvCacheF32);
  if (pos < 0 || pos >= c.maxSeq) return;
  let stride: i32 = c.nKvHeads * c.headDim;
  let off: i32 = pos * stride;
  for (let i: i32 = 0; i < stride; i += 1) {
    c.kBuf[off + i] = kVec[i];
    c.vBuf[off + i] = vVec[i];
  }
}

// Single-token GQA decode: `q` has `nHeads * headDim`, `scoresScratch` has >= `curLen` f32s.
export function gqaAttentionDecodeF32(
  q: ptr<f32>,
  cp: usize,
  curLen: i32,
  nHeads: i32,
  out: ptr<f32>,
  scoresScratch: ptr<f32>
): void {
  if (cp == 0 || curLen <= 0) return;
  let c: KvCacheF32 = (cp as KvCacheF32);
  let nKv: i32 = c.nKvHeads;
  let hd: i32 = c.headDim;
  let kvStride: i32 = nKv * hd;
  let groupSize: i32 = nHeads / nKv;
  let scale: f32 = rsqrtF32(hd as f32);

  for (let h: i32 = 0; h < nHeads; h += 1) {
    let kvH: i32 = h / (groupSize if groupSize > 0 else 1);
    let qOff: i32 = h * hd;
    for (let t: i32 = 0; t < curLen; t += 1) {
      let kOff: i32 = t * kvStride + kvH * hd;
      let dot: f32 = 0.0f32;
      for (let d: i32 = 0; d < hd; d += 1) {
        dot = dot + q[qOff + d] * c.kBuf[kOff + d];
      }
      scoresScratch[t] = dot * scale;
    }
    softmaxRowsF32(scoresScratch, scoresScratch, 1, curLen);
    let outOff: i32 = h * hd;
    for (let d: i32 = 0; d < hd; d += 1) out[outOff + d] = 0.0f32;
    for (let t: i32 = 0; t < curLen; t += 1) {
      let w: f32 = scoresScratch[t];
      let vOff: i32 = t * kvStride + kvH * hd;
      for (let d: i32 = 0; d < hd; d += 1) {
        out[outOff + d] = out[outOff + d] + w * c.vBuf[vOff + d];
      }
    }
  }
}

// ============================================================================
// FlashAttention-Style Online-Softmax Attention (zero N x N score allocation)
// ============================================================================

export function tiledOnlineSoftmaxAttentionF32(
  q: ptr<f32>,
  k: ptr<f32>,
  v: ptr<f32>,
  out: ptr<f32>,
  seqQ: i32,
  seqK: i32,
  dK: i32,
  dV: i32,
  causal: bool
): void {
  let scale: f32 = rsqrtF32(dK as f32);
  for (let i: i32 = 0; i < seqQ; i += 1) {
    let qOff: i32 = i * dK;
    let outOff: i32 = i * dV;
    let m: f32 = -3.4e38 as f32;
    let l: f32 = 0.0f32;
    for (let d: i32 = 0; d < dV; d += 1) out[outOff + d] = 0.0f32;

    let jMax: i32 = (i + 1 if i + 1 < seqK else seqK) if causal else seqK;
    for (let j: i32 = 0; j < jMax; j += 1) {
      let kOff: i32 = j * dK;
      let dot: f32 = 0.0f32;
      for (let d: i32 = 0; d < dK; d += 1) {
        dot = dot + q[qOff + d] * k[kOff + d];
      }
      let s: f32 = dot * scale;
      let mNew: f32 = s if s > m else m;
      let alpha: f32 = expF32(m - mNew) if m > (-3.0e38 as f32) else (0.0f32);
      let p: f32 = expF32(s - mNew);
      l = l * alpha + p;
      let vOff: i32 = j * dV;
      for (let d: i32 = 0; d < dV; d += 1) {
        out[outOff + d] = out[outOff + d] * alpha + p * v[vOff + d];
      }
      m = mNew;
    }
    if (l > (0.0f32)) {
      let invL: f32 = (1.0f32) / l;
      for (let d: i32 = 0; d < dV; d += 1) out[outOff + d] = out[outOff + d] * invL;
    }
  }
}

// ============================================================================
// Paged KV-Cache (block-table allocator for batched/dynamic LLM serving)
// ============================================================================

export struct PagedKvCacheF32 {
  numBlocks: i32;
  blockSize: i32;
  nKvHeads: i32;
  headDim: i32;
  nextFree: i32;
  kPool: ptr<f32>;
  vPool: ptr<f32>;
}

export function pagedKvNew(numBlocks: i32, blockSize: i32, nKvHeads: i32, headDim: i32): PagedKvCacheF32 {
  let cp: usize = stdAlloc(sizeof(PagedKvCacheF32));
  let c: PagedKvCacheF32 = cp as PagedKvCacheF32;
  c.numBlocks = numBlocks;
  c.blockSize = blockSize;
  c.nKvHeads = nKvHeads;
  c.headDim = headDim;
  c.nextFree = 0;
  let elems: i32 = numBlocks * blockSize * nKvHeads * headDim;
  c.kPool = stdAlloc((elems if elems > 0 else 1) * 4) as ptr<f32>;
  c.vPool = stdAlloc((elems if elems > 0 else 1) * 4) as ptr<f32>;
  return c;
}

export function pagedKvAllocBlock(c: PagedKvCacheF32): i32 {
  if (c.nextFree >= c.numBlocks) return -1;
  let id: i32 = c.nextFree;
  c.nextFree += 1;
  return id;
}

export function pagedKvAppend(c: PagedKvCacheF32, blockTable: ptr<i32>, logicalPos: i32, kVec: ptr<f32>, vVec: ptr<f32>): void {
  let blkIdx: i32 = logicalPos / c.blockSize;
  let slot: i32 = logicalPos % c.blockSize;
  let physBlk: i32 = blockTable[blkIdx];
  if (physBlk < 0 || physBlk >= c.numBlocks) return;
  let stride: i32 = c.nKvHeads * c.headDim;
  let off: i32 = (physBlk * c.blockSize + slot) * stride;
  for (let i: i32 = 0; i < stride; i += 1) {
    c.kPool[off + i] = kVec[i];
    c.vPool[off + i] = vVec[i];
  }
}

export function pagedKvRead(c: PagedKvCacheF32, blockTable: ptr<i32>, logicalPos: i32, outK: ptr<f32>, outV: ptr<f32>): void {
  let blkIdx: i32 = logicalPos / c.blockSize;
  let slot: i32 = logicalPos % c.blockSize;
  let physBlk: i32 = blockTable[blkIdx];
  if (physBlk < 0 || physBlk >= c.numBlocks) return;
  let stride: i32 = c.nKvHeads * c.headDim;
  let off: i32 = (physBlk * c.blockSize + slot) * stride;
  for (let i: i32 = 0; i < stride; i += 1) {
    outK[i] = c.kPool[off + i];
    outV[i] = c.vPool[off + i];
  }
}

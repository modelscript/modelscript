// SPDX-License-Identifier: AGPL-3.0-or-later
// LLM / Transformer kernels (f32): RoPE, SwiGLU, KV-Cache, Grouped-Query Attention (GQA),
// and FlashAttention-style Tiled Online-Softmax Attention (zero N x N score allocation).
// Reuses `alloc` from `mem/arena` and elementary/softmax helpers from `./activations`.

import { alloc } from "../mem/arena";
import { cosF32, expF32, powF32, rsqrtF32, sigmoidF32, sinF32, softmaxRowsF32 } from "./activations";

// ============================================================================
// Rotary Position Embeddings (RoPE) & SwiGLU
// ============================================================================

export function applyRopeF32(vec: f32*, headDim: i32, pos: i32, thetaBase: f32): void {
  if (headDim <= 1) return;
  let half: i32 = headDim >> 1;
  let posF: f32 = pos as f32;
  unsafe {
    for (let i: i32 = 0; i < half; i += 1) {
      let freq: f32 = 1.0f32 / powF32(thetaBase, ((2 * i) as f32) / (headDim as f32));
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
}

export function swigluForwardF32(gate: f32*, up: f32*, out: f32*, len: i32): void {
  unsafe {
    for (let i: i32 = 0; i < len; i += 1) {
      let g: f32 = gate[i];
      out[i] = g * sigmoidF32(g) * up[i];
    }
  }
}

// ============================================================================
// KV-Cache & Grouped-Query Attention (GQA) Autoregressive Decode Step
// ============================================================================

export class KvCacheF32 {
  maxSeq: i32;
  nKvHeads: i32;
  headDim: i32;
  kBuf: f32*;
  vBuf: f32*;
}

export function kvCacheNew(maxSeq: i32, nKvHeads: i32, headDim: i32): KvCacheF32 {
  let c = new KvCacheF32();
  c.maxSeq = maxSeq;
  c.nKvHeads = nKvHeads;
  c.headDim = headDim;
  let elems: i32 = maxSeq * nKvHeads * headDim;
  let bytes: usize = ((elems if elems > 0 else 1) as usize) * 4;
  unsafe {
    c.kBuf = alloc(bytes) as f32*;
    c.vBuf = alloc(bytes) as f32*;
  }
  return c;
}

export function kvCacheAppendF32(c: KvCacheF32, pos: i32, kVec: f32*, vVec: f32*): void {
  unsafe {
    if ((c as usize) == 0) return;
  }
  if (pos < 0 || pos >= c.maxSeq) return;
  let stride: i32 = c.nKvHeads * c.headDim;
  let off: i32 = pos * stride;
  unsafe {
    for (let i: i32 = 0; i < stride; i += 1) {
      c.kBuf[off + i] = kVec[i];
      c.vBuf[off + i] = vVec[i];
    }
  }
}

// Single-token GQA decode: `q` has `nHeads * headDim`, `scoresScratch` has >= `curLen` f32s.
export function gqaAttentionDecodeF32(
  q: f32*,
  c: KvCacheF32,
  curLen: i32,
  nHeads: i32,
  out: f32*,
  scoresScratch: f32*
): void {
  unsafe {
    if ((c as usize) == 0) return;
  }
  if (curLen <= 0 || nHeads <= 0 || c.nKvHeads <= 0 || c.headDim <= 0) return;
  let nKv: i32 = c.nKvHeads;
  let hd: i32 = c.headDim;
  let kvStride: i32 = nKv * hd;
  let groupSize: i32 = nHeads / nKv;
  let scale: f32 = rsqrtF32(hd as f32);

  unsafe {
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
}

// ============================================================================
// FlashAttention-Style Online-Softmax Attention (zero N x N score allocation)
// ============================================================================

export function tiledOnlineSoftmaxAttentionF32(
  q: f32*,
  k: f32*,
  v: f32*,
  out: f32*,
  seqQ: i32,
  seqK: i32,
  dK: i32,
  dV: i32,
  causal: bool
): void {
  if (seqQ <= 0 || seqK <= 0 || dK <= 0 || dV <= 0) return;
  let scale: f32 = rsqrtF32(dK as f32);
  unsafe {
    for (let i: i32 = 0; i < seqQ; i += 1) {
      let qOff: i32 = i * dK;
      let outOff: i32 = i * dV;
      let m: f32 = -3.4e38 as f32;
      let l: f32 = 0.0f32;
      for (let d: i32 = 0; d < dV; d += 1) out[outOff + d] = 0.0f32;

      let jMax: i32 = ((i + 1) if (i + 1 < seqK) else seqK) if causal else seqK;
      for (let j: i32 = 0; j < jMax; j += 1) {
        let kOff: i32 = j * dK;
        let dot: f32 = 0.0f32;
        for (let d: i32 = 0; d < dK; d += 1) {
          dot = dot + q[qOff + d] * k[kOff + d];
        }
        let s: f32 = dot * scale;
        let mNew: f32 = s if s > m else m;
        let alpha: f32 = expF32(m - mNew) if m > (-3.0e38 as f32) else 0.0f32;
        let p: f32 = expF32(s - mNew);
        l = l * alpha + p;
        let vOff: i32 = j * dV;
        for (let d: i32 = 0; d < dV; d += 1) {
          out[outOff + d] = out[outOff + d] * alpha + p * v[vOff + d];
        }
        m = mNew;
      }
      if (l > 0.0f32) {
        let invL: f32 = 1.0f32 / l;
        for (let d: i32 = 0; d < dV; d += 1) out[outOff + d] = out[outOff + d] * invL;
      }
    }
  }
}

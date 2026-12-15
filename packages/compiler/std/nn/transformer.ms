// SPDX-License-Identifier: AGPL-3.0-or-later
// LLM / Transformer kernels (f32): RoPE, SwiGLU, KV-Cache, Grouped-Query Attention (GQA),
// and FlashAttention-style Tiled Online-Softmax Attention (zero N x N score allocation).

import { stdAlloc } from "../alloc/arena";
import { cosF32, expF32, powF32, rsqrtF32, sigmoidF32, sinF32 } from "../math/elementary";
import { softmaxRowsF32 } from "./activations";

// ============================================================================
// Rotary Position Embeddings (RoPE) & SwiGLU
// ============================================================================

export fn applyRopeF32(vec: ptr<f32>, headDim: i32, pos: i32, thetaBase: f32): void {
  let half: i32 = headDim >> 1;
  let posF: f32 = pos as f32;
  for (let i: i32 = 0; i < half; i += 1) {
    let freq: f32 = (1.0 as f32) / powF32(thetaBase, ((2 * i) as f32) / (headDim as f32));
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

export fn swigluForwardF32(gate: ptr<f32>, up: ptr<f32>, out: ptr<f32>, len: i32): void {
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

export fn kvCacheNew(maxSeq: i32, nKvHeads: i32, headDim: i32): usize {
  let cp: usize = stdAlloc(sizeof(KvCacheF32));
  let c: KvCacheF32 = changetype<KvCacheF32>(cp);
  c.maxSeq = maxSeq;
  c.nKvHeads = nKvHeads;
  c.headDim = headDim;
  let elems: i32 = maxSeq * nKvHeads * headDim;
  c.kBuf = stdAlloc(elems * 4) as ptr<f32>;
  c.vBuf = stdAlloc(elems * 4) as ptr<f32>;
  return cp;
}

export fn kvCacheAppendF32(cp: usize, pos: i32, kVec: ptr<f32>, vVec: ptr<f32>): void {
  if (cp == 0) return;
  let c: KvCacheF32 = changetype<KvCacheF32>(cp);
  if (pos < 0 || pos >= c.maxSeq) return;
  let stride: i32 = c.nKvHeads * c.headDim;
  let off: i32 = pos * stride;
  for (let i: i32 = 0; i < stride; i += 1) {
    c.kBuf[off + i] = kVec[i];
    c.vBuf[off + i] = vVec[i];
  }
}

// Single-token GQA decode: `q` has `nHeads * headDim`, `scoresScratch` has >= `curLen` f32s.
export fn gqaAttentionDecodeF32(
  q: ptr<f32>,
  cp: usize,
  curLen: i32,
  nHeads: i32,
  out: ptr<f32>,
  scoresScratch: ptr<f32>
): void {
  if (cp == 0 || curLen <= 0) return;
  let c: KvCacheF32 = changetype<KvCacheF32>(cp);
  let nKv: i32 = c.nKvHeads;
  let hd: i32 = c.headDim;
  let kvStride: i32 = nKv * hd;
  let groupSize: i32 = nHeads / nKv;
  let scale: f32 = rsqrtF32(hd as f32);

  for (let h: i32 = 0; h < nHeads; h += 1) {
    let kvH: i32 = h / (groupSize > 0 ? groupSize : 1);
    let qOff: i32 = h * hd;
    for (let t: i32 = 0; t < curLen; t += 1) {
      let kOff: i32 = t * kvStride + kvH * hd;
      let dot: f32 = 0.0 as f32;
      for (let d: i32 = 0; d < hd; d += 1) {
        dot = dot + q[qOff + d] * c.kBuf[kOff + d];
      }
      scoresScratch[t] = dot * scale;
    }
    softmaxRowsF32(scoresScratch, scoresScratch, 1, curLen);
    let outOff: i32 = h * hd;
    for (let d: i32 = 0; d < hd; d += 1) out[outOff + d] = 0.0 as f32;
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

export fn tiledOnlineSoftmaxAttentionF32(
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
    let l: f32 = 0.0 as f32;
    for (let d: i32 = 0; d < dV; d += 1) out[outOff + d] = 0.0 as f32;

    let jMax: i32 = causal ? (i + 1 < seqK ? i + 1 : seqK) : seqK;
    for (let j: i32 = 0; j < jMax; j += 1) {
      let kOff: i32 = j * dK;
      let dot: f32 = 0.0 as f32;
      for (let d: i32 = 0; d < dK; d += 1) {
        dot = dot + q[qOff + d] * k[kOff + d];
      }
      let s: f32 = dot * scale;
      let mNew: f32 = s > m ? s : m;
      let alpha: f32 = m > (-3.0e38 as f32) ? expF32(m - mNew) : (0.0 as f32);
      let p: f32 = expF32(s - mNew);
      l = l * alpha + p;
      let vOff: i32 = j * dV;
      for (let d: i32 = 0; d < dV; d += 1) {
        out[outOff + d] = out[outOff + d] * alpha + p * v[vOff + d];
      }
      m = mNew;
    }
    if (l > (0.0 as f32)) {
      let invL: f32 = (1.0 as f32) / l;
      for (let d: i32 = 0; d < dV; d += 1) out[outOff + d] = out[outOff + d] * invL;
    }
  }
}

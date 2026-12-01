// SPDX-License-Identifier: AGPL-3.0-or-later

import { persistentAlloc } from "./arena";

// Clean, zero-GC Llama-style Nano-SLM in linear memory:
// tok_embd -> nLayers * (RMSNorm + RoPE Causal MHA + Residual + RMSNorm + SwiGLU FFN + Residual)
// -> output_norm -> output head, with full analytical backpropagation + AdamW.

let g_initialized: bool = false;
let g_vocabSize: i32 = 0;
let g_dim: i32 = 0;
let g_nLayers: i32 = 0;
let g_nHeads: i32 = 0;
let g_headDim: i32 = 0;
let g_ffnDim: i32 = 0;
let g_seqLen: i32 = 0;
let g_totalParams: i32 = 0;
let g_totalTensors: i32 = 0;
let g_adamStep: i32 = 0;
let g_lastLen: i32 = 0;
let g_activeCount: i32 = 0;

// Persistent allocation block
let g_blockPtr: usize = 0;
let g_blockCap: usize = 0;

// Pointers inside persistent block
let g_tensorMetaPtr: usize = 0; // i32[totalTensors * 4]: [ptr, elemCount, rows, cols]
let g_weightsPtr: usize = 0;    // f32[totalParams]
let g_gradsPtr: usize = 0;      // f32[totalParams]
let g_adamMPtr: usize = 0;      // f32[totalParams]
let g_adamVPtr: usize = 0;      // f32[totalParams]

// Per-layer activation cache bases (usize[nLayers])
let g_layerXInPtr: usize = 0;
let g_layerXNorm1Ptr: usize = 0;
let g_layerRstd1Ptr: usize = 0;
let g_layerQPtr: usize = 0;
let g_layerKPtr: usize = 0;
let g_layerVPtr: usize = 0;
let g_layerAttProbsPtr: usize = 0;
let g_layerAttOutPtr: usize = 0;
let g_layerXMidPtr: usize = 0;
let g_layerXNorm2Ptr: usize = 0;
let g_layerRstd2Ptr: usize = 0;
let g_layerGatePrePtr: usize = 0;
let g_layerUpValPtr: usize = 0;
let g_layerFfnActPtr: usize = 0;

// Shared / final scratch buffers
let g_xCurPtr: usize = 0;        // f32[seqLen * dim]
let g_xFinalNormPtr: usize = 0;  // f32[seqLen * dim]
let g_rstdFinalPtr: usize = 0;   // f32[seqLen]
let g_logitsPtr: usize = 0;      // f32[seqLen * vocabSize]
let g_dLogitsPtr: usize = 0;     // f32[seqLen * vocabSize]
let g_dXPtr: usize = 0;          // f32[seqLen * dim]
let g_dXAltPtr: usize = 0;       // f32[seqLen * dim]
let g_dQPtr: usize = 0;          // f32[seqLen * dim]
let g_dKPtr: usize = 0;          // f32[seqLen * dim]
let g_dVPtr: usize = 0;          // f32[seqLen * dim]
let g_dAttOutPtr: usize = 0;     // f32[seqLen * dim]
let g_dGatePtr: usize = 0;       // f32[seqLen * ffnDim]
let g_dUpPtr: usize = 0;         // f32[seqLen * ffnDim]
let g_dFfnActPtr: usize = 0;     // f32[seqLen * ffnDim]
let g_dProbPtr: usize = 0;       // f32[seqLen]
let g_lastTokensPtr: usize = 0;  // i32[seqLen]

// Deterministic local PRNG for weight initialization (independent of sampler RNG)
let g_initSeed: u32 = 0x12345678;

@inline
function initNextF32(): f32 {
  let x: u32 = g_initSeed;
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  g_initSeed = x;
  return (((x >>> 8) as f32) * (5.960464477539063e-8 as f32)) * (2.0 as f32) - (1.0 as f32);
}

@inline
function align16(v: usize): usize {
  return (v + 15) & ~15;
}

@inline
function tensorWeightPtr(idx: i32): usize {
  return load<usize>(g_tensorMetaPtr + (((idx * 4) as usize) << 2));
}

@inline
function tensorGradPtr(idx: i32): usize {
  const wPtr: usize = tensorWeightPtr(idx);
  return g_gradsPtr + (wPtr - g_weightsPtr);
}

@inline
function layerPtr(arrBase: usize, layer: i32): usize {
  return load<usize>(arrBase + ((layer as usize) << 2));
}

function registerTensor(
  idx: i32,
  wOffsetBytes: usize,
  elemCount: i32,
  rows: i32,
  cols: i32,
  isNorm: bool
): usize {
  const ptr: usize = g_weightsPtr + wOffsetBytes;
  const metaBase: usize = g_tensorMetaPtr + (((idx * 4) as usize) << 2);
  store<i32>(metaBase, ptr as i32);
  store<i32>(metaBase + 4, elemCount);
  store<i32>(metaBase + 8, rows);
  store<i32>(metaBase + 12, cols);

  if (isNorm) {
    for (let i: i32 = 0; i < elemCount; i++) {
      store<f32>(ptr + ((i as usize) << 2), 1.0);
    }
  } else {
    const scale: f32 = Mathf.sqrt((1.0 as f32) / (cols as f32));
    for (let i: i32 = 0; i < elemCount; i++) {
      store<f32>(ptr + ((i as usize) << 2), initNextF32() * scale);
    }
  }

  return wOffsetBytes + ((elemCount as usize) << 2);
}

export function nano_init(
  vocabSize: i32,
  dim: i32,
  nLayers: i32,
  nHeads: i32,
  ffnDim: i32,
  seqLen: i32
): i32 {
  if (
    vocabSize <= 0 ||
    dim <= 0 ||
    nLayers < 0 ||
    nHeads <= 0 ||
    dim % nHeads != 0 ||
    ffnDim <= 0 ||
    seqLen <= 0
  ) {
    return -1;
  }

  g_vocabSize = vocabSize;
  g_dim = dim;
  g_nLayers = nLayers;
  g_nHeads = nHeads;
  g_headDim = dim / nHeads;
  g_ffnDim = ffnDim;
  g_seqLen = seqLen;
  g_adamStep = 0;
  g_lastLen = 0;
  g_activeCount = 0;
  g_initSeed = 0x13579BDF;

  const perLayerParams: i32 = dim + 4 * dim * dim + dim + 3 * ffnDim * dim;
  g_totalParams = vocabSize * dim + nLayers * perLayerParams + dim + vocabSize * dim;
  g_totalTensors = 3 + nLayers * 9;

  // Compute total memory needed
  const metaBytes: usize = align16(((g_totalTensors * 4) as usize) << 2);
  const paramBytes: usize = align16((g_totalParams as usize) << 2);
  const layerPtrArrBytes: usize = align16((nLayers > 0 ? (nLayers as usize) : (1 as usize)) << 2);

  const sdBytes: usize = align16(((seqLen * dim) as usize) << 2);
  const sBytes: usize = align16((seqLen as usize) << 2);
  const attProbBytes: usize = align16(((nHeads * seqLen * seqLen) as usize) << 2);
  const sfBytes: usize = align16(((seqLen * ffnDim) as usize) << 2);
  const svBytes: usize = align16(((seqLen * vocabSize) as usize) << 2);

  const perLayerActBytes: usize =
    8 * sdBytes + // xIn, xNorm1, q, k, v, attOut, xMid, xNorm2
    2 * sBytes +
    attProbBytes +
    3 * sfBytes;

  const totalBytes: usize =
    metaBytes +
    4 * paramBytes + // W, G, M, V
    14 * layerPtrArrBytes +
    (nLayers as usize) * perLayerActBytes +
    8 * sdBytes + // xCur, xFinalNorm, dX, dXAlt, dQ, dK, dV, dAttOut
    3 * sBytes +  // rstdFinal, dProb, lastTokens
    2 * svBytes + // logits, dLogits
    3 * sfBytes;  // dGate, dUp, dFfnAct

  if (totalBytes > g_blockCap) {
    const newPtr: usize = persistentAlloc(totalBytes, 16);
    if (newPtr == 0) return -2;
    g_blockPtr = newPtr;
    g_blockCap = totalBytes;
  }

  let cursor: usize = g_blockPtr;
  g_tensorMetaPtr = cursor; cursor += metaBytes;
  g_weightsPtr = cursor; cursor += paramBytes;
  g_gradsPtr = cursor; cursor += paramBytes;
  g_adamMPtr = cursor; cursor += paramBytes;
  g_adamVPtr = cursor; cursor += paramBytes;

  memory.fill(g_gradsPtr, 0, paramBytes);
  memory.fill(g_adamMPtr, 0, paramBytes);
  memory.fill(g_adamVPtr, 0, paramBytes);

  g_layerXInPtr = cursor; cursor += layerPtrArrBytes;
  g_layerXNorm1Ptr = cursor; cursor += layerPtrArrBytes;
  g_layerRstd1Ptr = cursor; cursor += layerPtrArrBytes;
  g_layerQPtr = cursor; cursor += layerPtrArrBytes;
  g_layerKPtr = cursor; cursor += layerPtrArrBytes;
  g_layerVPtr = cursor; cursor += layerPtrArrBytes;
  g_layerAttProbsPtr = cursor; cursor += layerPtrArrBytes;
  g_layerAttOutPtr = cursor; cursor += layerPtrArrBytes;
  g_layerXMidPtr = cursor; cursor += layerPtrArrBytes;
  g_layerXNorm2Ptr = cursor; cursor += layerPtrArrBytes;
  g_layerRstd2Ptr = cursor; cursor += layerPtrArrBytes;
  g_layerGatePrePtr = cursor; cursor += layerPtrArrBytes;
  g_layerUpValPtr = cursor; cursor += layerPtrArrBytes;
  g_layerFfnActPtr = cursor; cursor += layerPtrArrBytes;

  for (let l: i32 = 0; l < nLayers; l++) {
    const lOff: usize = (l as usize) << 2;
    store<usize>(g_layerXInPtr + lOff, cursor); cursor += sdBytes;
    store<usize>(g_layerXNorm1Ptr + lOff, cursor); cursor += sdBytes;
    store<usize>(g_layerRstd1Ptr + lOff, cursor); cursor += sBytes;
    store<usize>(g_layerQPtr + lOff, cursor); cursor += sdBytes;
    store<usize>(g_layerKPtr + lOff, cursor); cursor += sdBytes;
    store<usize>(g_layerVPtr + lOff, cursor); cursor += sdBytes;
    store<usize>(g_layerAttProbsPtr + lOff, cursor); cursor += attProbBytes;
    store<usize>(g_layerAttOutPtr + lOff, cursor); cursor += sdBytes;
    store<usize>(g_layerXMidPtr + lOff, cursor); cursor += sdBytes;
    store<usize>(g_layerXNorm2Ptr + lOff, cursor); cursor += sdBytes;
    store<usize>(g_layerRstd2Ptr + lOff, cursor); cursor += sBytes;
    store<usize>(g_layerGatePrePtr + lOff, cursor); cursor += sfBytes;
    store<usize>(g_layerUpValPtr + lOff, cursor); cursor += sfBytes;
    store<usize>(g_layerFfnActPtr + lOff, cursor); cursor += sfBytes;
  }

  g_xCurPtr = cursor; cursor += sdBytes;
  g_xFinalNormPtr = cursor; cursor += sdBytes;
  g_rstdFinalPtr = cursor; cursor += sBytes;
  g_logitsPtr = cursor; cursor += svBytes;
  g_dLogitsPtr = cursor; cursor += svBytes;
  g_dXPtr = cursor; cursor += sdBytes;
  g_dXAltPtr = cursor; cursor += sdBytes;
  g_dQPtr = cursor; cursor += sdBytes;
  g_dKPtr = cursor; cursor += sdBytes;
  g_dVPtr = cursor; cursor += sdBytes;
  g_dAttOutPtr = cursor; cursor += sdBytes;
  g_dGatePtr = cursor; cursor += sfBytes;
  g_dUpPtr = cursor; cursor += sfBytes;
  g_dFfnActPtr = cursor; cursor += sfBytes;
  g_dProbPtr = cursor; cursor += sBytes;
  g_lastTokensPtr = cursor; cursor += sBytes;

  // Register and initialize weights in GGUF canonical tensor order
  let wOff: usize = 0;
  let tIdx: i32 = 0;

  // 0: tok_embd.weight [vocabSize, dim]
  wOff = registerTensor(tIdx++, wOff, vocabSize * dim, vocabSize, dim, false);

  for (let l: i32 = 0; l < nLayers; l++) {
    wOff = registerTensor(tIdx++, wOff, dim, 1, dim, true);                  // attn_norm
    wOff = registerTensor(tIdx++, wOff, dim * dim, dim, dim, false);         // attn_q
    wOff = registerTensor(tIdx++, wOff, dim * dim, dim, dim, false);         // attn_k
    wOff = registerTensor(tIdx++, wOff, dim * dim, dim, dim, false);         // attn_v
    wOff = registerTensor(tIdx++, wOff, dim * dim, dim, dim, false);         // attn_output
    wOff = registerTensor(tIdx++, wOff, dim, 1, dim, true);                  // ffn_norm
    wOff = registerTensor(tIdx++, wOff, ffnDim * dim, ffnDim, dim, false);   // ffn_gate
    wOff = registerTensor(tIdx++, wOff, ffnDim * dim, ffnDim, dim, false);   // ffn_up
    wOff = registerTensor(tIdx++, wOff, dim * ffnDim, dim, ffnDim, false);   // ffn_down
  }

  // output_norm [dim] & output [vocabSize, dim]
  wOff = registerTensor(tIdx++, wOff, dim, 1, dim, true);
  registerTensor(tIdx++, wOff, vocabSize * dim, vocabSize, dim, false);

  g_initialized = true;
  return 0;
}

// --- Math kernels ---

function rmsnormForward(
  xPtr: usize,
  wPtr: usize,
  outPtr: usize,
  rstdPtr: usize,
  T: i32,
  dim: i32
): void {
  const eps: f32 = 1e-5 as f32;
  const invDim: f32 = (1.0 as f32) / (dim as f32);
  for (let t: i32 = 0; t < T; t++) {
    const rowOff: usize = ((t * dim) as usize) << 2;
    const xRow: usize = xPtr + rowOff;
    const yRow: usize = outPtr + rowOff;
    let ss: f32 = 0.0;
    for (let d: i32 = 0; d < dim; d++) {
      const v: f32 = load<f32>(xRow + ((d as usize) << 2));
      ss += v * v;
    }
    const rstd: f32 = (1.0 as f32) / Mathf.sqrt(ss * invDim + eps);
    store<f32>(rstdPtr + ((t as usize) << 2), rstd);
    for (let d: i32 = 0; d < dim; d++) {
      const off: usize = (d as usize) << 2;
      store<f32>(yRow + off, load<f32>(xRow + off) * rstd * load<f32>(wPtr + off));
    }
  }
}

function rmsnormBackward(
  dYPtr: usize,
  xPtr: usize,
  wPtr: usize,
  rstdPtr: usize,
  dXPtr: usize,
  dWPtr: usize,
  T: i32,
  dim: i32
): void {
  const invDim: f32 = (1.0 as f32) / (dim as f32);
  for (let t: i32 = 0; t < T; t++) {
    const rowOff: usize = ((t * dim) as usize) << 2;
    const xRow: usize = xPtr + rowOff;
    const dYRow: usize = dYPtr + rowOff;
    const dXRow: usize = dXPtr + rowOff;
    const rstd: f32 = load<f32>(rstdPtr + ((t as usize) << 2));

    let dotXG: f32 = 0.0;
    for (let d: i32 = 0; d < dim; d++) {
      const off: usize = (d as usize) << 2;
      const xVal: f32 = load<f32>(xRow + off);
      const dyVal: f32 = load<f32>(dYRow + off);
      const wVal: f32 = load<f32>(wPtr + off);
      dotXG += xVal * dyVal * wVal;
      store<f32>(dWPtr + off, load<f32>(dWPtr + off) + dyVal * xVal * rstd);
    }

    const scale: f32 = rstd * rstd * dotXG * invDim;
    for (let d: i32 = 0; d < dim; d++) {
      const off: usize = (d as usize) << 2;
      const g: f32 = load<f32>(dYRow + off) * load<f32>(wPtr + off);
      const xVal: f32 = load<f32>(xRow + off);
      store<f32>(dXRow + off, load<f32>(dXRow + off) + rstd * (g - xVal * scale));
    }
  }
}

// Y[T, outDim] = X[T, inDim] @ W[outDim, inDim]^T (WASM SIMD128 f32x4 vectorized)
function matmulForward(
  xPtr: usize,
  wPtr: usize,
  yPtr: usize,
  T: i32,
  inDim: i32,
  outDim: i32
): void {
  const vecEnd: i32 = inDim & ~3;
  for (let t: i32 = 0; t < T; t++) {
    const xRow: usize = xPtr + (((t * inDim) as usize) << 2);
    const yRow: usize = yPtr + (((t * outDim) as usize) << 2);
    for (let r: i32 = 0; r < outDim; r++) {
      const wRow: usize = wPtr + (((r * inDim) as usize) << 2);
      let vAcc: v128 = f32x4.splat(0.0);
      let c: i32 = 0;
      for (; c < vecEnd; c += 4) {
        const off: usize = (c as usize) << 2;
        vAcc = f32x4.add(vAcc, f32x4.mul(v128.load(xRow + off), v128.load(wRow + off)));
      }
      let acc: f32 =
        f32x4.extract_lane(vAcc, 0) +
        f32x4.extract_lane(vAcc, 1) +
        f32x4.extract_lane(vAcc, 2) +
        f32x4.extract_lane(vAcc, 3);
      for (; c < inDim; c++) {
        const off: usize = (c as usize) << 2;
        acc += load<f32>(xRow + off) * load<f32>(wRow + off);
      }
      store<f32>(yRow + ((r as usize) << 2), acc);
    }
  }
}

// dX[T, inDim] += dY[T, outDim] @ W[outDim, inDim]
// dW[outDim, inDim] += dY[T, outDim]^T @ X[T, inDim]
// Vectorized with WASM SIMD128 f32x4
function matmulBackward(
  dYPtr: usize,
  xPtr: usize,
  wPtr: usize,
  dXPtr: usize,
  dWPtr: usize,
  T: i32,
  inDim: i32,
  outDim: i32
): void {
  const vecEnd: i32 = inDim & ~3;
  for (let t: i32 = 0; t < T; t++) {
    const xRow: usize = xPtr + (((t * inDim) as usize) << 2);
    const dYRow: usize = dYPtr + (((t * outDim) as usize) << 2);
    const dXRow: usize = dXPtr + (((t * inDim) as usize) << 2);
    for (let r: i32 = 0; r < outDim; r++) {
      const dy: f32 = load<f32>(dYRow + ((r as usize) << 2));
      if (dy == 0.0) continue;
      const vDy: v128 = f32x4.splat(dy);
      const wRow: usize = wPtr + (((r * inDim) as usize) << 2);
      const dWRow: usize = dWPtr + (((r * inDim) as usize) << 2);
      let c: i32 = 0;
      for (; c < vecEnd; c += 4) {
        const cOff: usize = (c as usize) << 2;
        const vDx: v128 = v128.load(dXRow + cOff);
        const vW: v128 = v128.load(wRow + cOff);
        v128.store(dXRow + cOff, f32x4.add(vDx, f32x4.mul(vDy, vW)));

        const vDw: v128 = v128.load(dWRow + cOff);
        const vX: v128 = v128.load(xRow + cOff);
        v128.store(dWRow + cOff, f32x4.add(vDw, f32x4.mul(vDy, vX)));
      }
      for (; c < inDim; c++) {
        const cOff: usize = (c as usize) << 2;
        store<f32>(dXRow + cOff, load<f32>(dXRow + cOff) + dy * load<f32>(wRow + cOff));
        store<f32>(dWRow + cOff, load<f32>(dWRow + cOff) + dy * load<f32>(xRow + cOff));
      }
    }
  }
}

function applyRoPE(vecPtr: usize, T: i32, nHeads: i32, headDim: i32, inverse: bool): void {
  const dim: i32 = nHeads * headDim;
  const half: i32 = headDim >> 1;
  for (let t: i32 = 0; t < T; t++) {
    const pos: f32 = t as f32;
    for (let i: i32 = 0; i < half; i++) {
      const freq: f32 = (1.0 as f32) / Mathf.pow(10000.0 as f32, ((i << 1) as f32) / (headDim as f32));
      const angle: f32 = pos * freq;
      const c: f32 = Mathf.cos(angle);
      const s: f32 = inverse ? -Mathf.sin(angle) : Mathf.sin(angle);
      for (let h: i32 = 0; h < nHeads; h++) {
        const base: usize = vecPtr + (((t * dim + h * headDim + 2 * i) as usize) << 2);
        const v0: f32 = load<f32>(base);
        const v1: f32 = load<f32>(base + 4);
        store<f32>(base, v0 * c - v1 * s);
        store<f32>(base + 4, v0 * s + v1 * c);
      }
    }
  }
}

function forwardInternal(tokensPtr: usize, len: i32): i32 {
  if (!g_initialized || tokensPtr == 0 || len <= 0) return 0;

  const T: i32 = len < g_seqLen ? len : g_seqLen;
  g_lastLen = T;

  const tokEmbdPtr: usize = tensorWeightPtr(0);
  const dim: i32 = g_dim;
  const nHeads: i32 = g_nHeads;
  const headDim: i32 = g_headDim;
  const ffnDim: i32 = g_ffnDim;
  const attnScale: f32 = (1.0 as f32) / Mathf.sqrt(headDim as f32);

  // 1. Embedding lookup
  for (let t: i32 = 0; t < T; t++) {
    let tok: i32 = load<i32>(tokensPtr + ((t as usize) << 2));
    if (tok < 0 || tok >= g_vocabSize) tok = 0;
    store<i32>(g_lastTokensPtr + ((t as usize) << 2), tok);
    memory.copy(
      g_xCurPtr + (((t * dim) as usize) << 2),
      tokEmbdPtr + (((tok * dim) as usize) << 2),
      (dim as usize) << 2
    );
  }

  // 2. Transformer layers
  for (let l: i32 = 0; l < g_nLayers; l++) {
    const baseTIdx: i32 = 1 + l * 9;
    const wNorm1: usize = tensorWeightPtr(baseTIdx + 0);
    const wQ: usize = tensorWeightPtr(baseTIdx + 1);
    const wK: usize = tensorWeightPtr(baseTIdx + 2);
    const wV: usize = tensorWeightPtr(baseTIdx + 3);
    const wO: usize = tensorWeightPtr(baseTIdx + 4);
    const wNorm2: usize = tensorWeightPtr(baseTIdx + 5);
    const wGate: usize = tensorWeightPtr(baseTIdx + 6);
    const wUp: usize = tensorWeightPtr(baseTIdx + 7);
    const wDown: usize = tensorWeightPtr(baseTIdx + 8);

    const xIn: usize = layerPtr(g_layerXInPtr, l);
    const xNorm1: usize = layerPtr(g_layerXNorm1Ptr, l);
    const rstd1: usize = layerPtr(g_layerRstd1Ptr, l);
    const q: usize = layerPtr(g_layerQPtr, l);
    const k: usize = layerPtr(g_layerKPtr, l);
    const v: usize = layerPtr(g_layerVPtr, l);
    const attProbs: usize = layerPtr(g_layerAttProbsPtr, l);
    const attOut: usize = layerPtr(g_layerAttOutPtr, l);
    const xMid: usize = layerPtr(g_layerXMidPtr, l);
    const xNorm2: usize = layerPtr(g_layerXNorm2Ptr, l);
    const rstd2: usize = layerPtr(g_layerRstd2Ptr, l);
    const gatePre: usize = layerPtr(g_layerGatePrePtr, l);
    const upVal: usize = layerPtr(g_layerUpValPtr, l);
    const ffnAct: usize = layerPtr(g_layerFfnActPtr, l);

    memory.copy(xIn, g_xCurPtr, ((T * dim) as usize) << 2);

    // RMSNorm 1
    rmsnormForward(xIn, wNorm1, xNorm1, rstd1, T, dim);

    // QKV projections + RoPE
    matmulForward(xNorm1, wQ, q, T, dim, dim);
    matmulForward(xNorm1, wK, k, T, dim, dim);
    matmulForward(xNorm1, wV, v, T, dim, dim);
    applyRoPE(q, T, nHeads, headDim, false);
    applyRoPE(k, T, nHeads, headDim, false);

    // Causal Multi-Head Attention
    for (let h: i32 = 0; h < nHeads; h++) {
      const hOff: i32 = h * headDim;
      for (let t: i32 = 0; t < T; t++) {
        const qRow: usize = q + (((t * dim + hOff) as usize) << 2);
        const probRow: usize = attProbs + (((h * g_seqLen + t) * g_seqLen) as usize << 2);

        let maxScore: f32 = -1e30 as f32;
        for (let u: i32 = 0; u <= t; u++) {
          const kRow: usize = k + (((u * dim + hOff) as usize) << 2);
          let dot: f32 = 0.0;
          for (let d: i32 = 0; d < headDim; d++) {
            dot += load<f32>(qRow + ((d as usize) << 2)) * load<f32>(kRow + ((d as usize) << 2));
          }
          const score: f32 = dot * attnScale;
          store<f32>(probRow + ((u as usize) << 2), score);
          if (score > maxScore) maxScore = score;
        }

        let sumExp: f32 = 0.0;
        for (let u: i32 = 0; u <= t; u++) {
          const pOff: usize = probRow + ((u as usize) << 2);
          const e: f32 = Mathf.exp(load<f32>(pOff) - maxScore);
          store<f32>(pOff, e);
          sumExp += e;
        }
        const invSum: f32 = sumExp > 0.0 ? (1.0 as f32) / sumExp : 0.0;
        for (let u: i32 = 0; u <= t; u++) {
          const pOff: usize = probRow + ((u as usize) << 2);
          store<f32>(pOff, load<f32>(pOff) * invSum);
        }

        const outRow: usize = attOut + (((t * dim + hOff) as usize) << 2);
        for (let d: i32 = 0; d < headDim; d++) {
          let acc: f32 = 0.0;
          for (let u: i32 = 0; u <= t; u++) {
            const p: f32 = load<f32>(probRow + ((u as usize) << 2));
            const vVal: f32 = load<f32>(v + (((u * dim + hOff + d) as usize) << 2));
            acc += p * vVal;
          }
          store<f32>(outRow + ((d as usize) << 2), acc);
        }
      }
    }

    // Attention Output projection + residual
    matmulForward(attOut, wO, xMid, T, dim, dim);
    for (let i: i32 = 0; i < T * dim; i++) {
      const off: usize = (i as usize) << 2;
      store<f32>(xMid + off, load<f32>(xMid + off) + load<f32>(xIn + off));
    }

    // RMSNorm 2
    rmsnormForward(xMid, wNorm2, xNorm2, rstd2, T, dim);

    // SwiGLU FFN
    matmulForward(xNorm2, wGate, gatePre, T, dim, ffnDim);
    matmulForward(xNorm2, wUp, upVal, T, dim, ffnDim);
    for (let i: i32 = 0; i < T * ffnDim; i++) {
      const off: usize = (i as usize) << 2;
      const g: f32 = load<f32>(gatePre + off);
      const sig: f32 = (1.0 as f32) / ((1.0 as f32) + Mathf.exp(-g));
      const silu: f32 = g * sig;
      store<f32>(ffnAct + off, silu * load<f32>(upVal + off));
    }
    matmulForward(ffnAct, wDown, g_xCurPtr, T, ffnDim, dim);
    for (let i: i32 = 0; i < T * dim; i++) {
      const off: usize = (i as usize) << 2;
      store<f32>(g_xCurPtr + off, load<f32>(g_xCurPtr + off) + load<f32>(xMid + off));
    }
  }

  // 3. Final RMSNorm & Output Head
  const outNormIdx: i32 = 1 + g_nLayers * 9;
  const outHeadIdx: i32 = 2 + g_nLayers * 9;
  rmsnormForward(g_xCurPtr, tensorWeightPtr(outNormIdx), g_xFinalNormPtr, g_rstdFinalPtr, T, dim);
  matmulForward(g_xFinalNormPtr, tensorWeightPtr(outHeadIdx), g_logitsPtr, T, dim, g_vocabSize);

  return T;
}

export function nano_forward_logits(tokensPtr: usize, len: i32, outLogitsPtr: usize): void {
  const T: i32 = forwardInternal(tokensPtr, len);
  if (T <= 0 || outLogitsPtr == 0) return;
  memory.copy(outLogitsPtr, g_logitsPtr, ((T * g_vocabSize) as usize) << 2);
}

export function nano_forward_loss(
  tokensPtr: usize,
  targetPtr: usize,
  maskPtr: usize,
  len: i32
): f32 {
  const T: i32 = forwardInternal(tokensPtr, len);
  if (T <= 0 || targetPtr == 0) {
    g_activeCount = 0;
    return 0.0;
  }

  const V: i32 = g_vocabSize;
  let active: i32 = 0;
  for (let t: i32 = 0; t < T; t++) {
    const m: u8 = maskPtr != 0 ? load<u8>(maskPtr + (t as usize)) : 1;
    const tgt: i32 = load<i32>(targetPtr + ((t as usize) << 2));
    if (m != 0 && tgt >= 0 && tgt < V) active++;
  }

  g_activeCount = active;
  if (active == 0) {
    memory.fill(g_dLogitsPtr, 0, ((T * V) as usize) << 2);
    return 0.0;
  }

  const invActive: f32 = (1.0 as f32) / (active as f32);
  let totalLoss: f32 = 0.0;

  for (let t: i32 = 0; t < T; t++) {
    const logitRow: usize = g_logitsPtr + (((t * V) as usize) << 2);
    const dLogitRow: usize = g_dLogitsPtr + (((t * V) as usize) << 2);
    const m: u8 = maskPtr != 0 ? load<u8>(maskPtr + (t as usize)) : 1;
    const tgt: i32 = load<i32>(targetPtr + ((t as usize) << 2));

    if (m == 0 || tgt < 0 || tgt >= V) {
      memory.fill(dLogitRow, 0, (V as usize) << 2);
      continue;
    }

    let maxLogit: f32 = load<f32>(logitRow);
    for (let v: i32 = 1; v < V; v++) {
      const val: f32 = load<f32>(logitRow + ((v as usize) << 2));
      if (val > maxLogit) maxLogit = val;
    }

    let sumExp: f32 = 0.0;
    for (let v: i32 = 0; v < V; v++) {
      const e: f32 = Mathf.exp(load<f32>(logitRow + ((v as usize) << 2)) - maxLogit);
      store<f32>(dLogitRow + ((v as usize) << 2), e);
      sumExp += e;
    }

    const invSum: f32 = (1.0 as f32) / sumExp;
    const targetLogit: f32 = load<f32>(logitRow + ((tgt as usize) << 2));
    totalLoss += (maxLogit + Mathf.log(sumExp)) - targetLogit;

    for (let v: i32 = 0; v < V; v++) {
      const p: f32 = load<f32>(dLogitRow + ((v as usize) << 2)) * invSum;
      const g: f32 = (v == tgt ? p - (1.0 as f32) : p) * invActive;
      store<f32>(dLogitRow + ((v as usize) << 2), g);
    }
  }

  return totalLoss * invActive;
}

export function nano_zero_grads(): void {
  if (!g_initialized) return;
  memory.fill(g_gradsPtr, 0, (g_totalParams as usize) << 2);
}

export function nano_backward_accumulate(): void {
  if (!g_initialized || g_lastLen <= 0 || g_activeCount <= 0) return;

  const T: i32 = g_lastLen;
  const dim: i32 = g_dim;
  const V: i32 = g_vocabSize;
  const nHeads: i32 = g_nHeads;
  const headDim: i32 = g_headDim;
  const ffnDim: i32 = g_ffnDim;
  const attnScale: f32 = (1.0 as f32) / Mathf.sqrt(headDim as f32);

  // 1. Output Head backward
  const outNormIdx: i32 = 1 + g_nLayers * 9;
  const outHeadIdx: i32 = 2 + g_nLayers * 9;
  memory.fill(g_dXAltPtr, 0, ((T * dim) as usize) << 2); // dXFinalNorm
  matmulBackward(
    g_dLogitsPtr,
    g_xFinalNormPtr,
    tensorWeightPtr(outHeadIdx),
    g_dXAltPtr,
    tensorGradPtr(outHeadIdx),
    T,
    dim,
    V
  );

  // 2. Final RMSNorm backward -> g_dXPtr holds gradient wrt x_after_layers
  memory.fill(g_dXPtr, 0, ((T * dim) as usize) << 2);
  rmsnormBackward(
    g_dXAltPtr,
    g_xCurPtr,
    tensorWeightPtr(outNormIdx),
    g_rstdFinalPtr,
    g_dXPtr,
    tensorGradPtr(outNormIdx),
    T,
    dim
  );

  // 3. Reverse layer loop
  for (let l: i32 = g_nLayers - 1; l >= 0; l--) {
    const baseTIdx: i32 = 1 + l * 9;
    const wNorm1: usize = tensorWeightPtr(baseTIdx + 0);
    const wQ: usize = tensorWeightPtr(baseTIdx + 1);
    const wK: usize = tensorWeightPtr(baseTIdx + 2);
    const wV: usize = tensorWeightPtr(baseTIdx + 3);
    const wO: usize = tensorWeightPtr(baseTIdx + 4);
    const wNorm2: usize = tensorWeightPtr(baseTIdx + 5);
    const wGate: usize = tensorWeightPtr(baseTIdx + 6);
    const wUp: usize = tensorWeightPtr(baseTIdx + 7);
    const wDown: usize = tensorWeightPtr(baseTIdx + 8);

    const dWNorm1: usize = tensorGradPtr(baseTIdx + 0);
    const dWQ: usize = tensorGradPtr(baseTIdx + 1);
    const dWK: usize = tensorGradPtr(baseTIdx + 2);
    const dWV: usize = tensorGradPtr(baseTIdx + 3);
    const dWO: usize = tensorGradPtr(baseTIdx + 4);
    const dWNorm2: usize = tensorGradPtr(baseTIdx + 5);
    const dWGate: usize = tensorGradPtr(baseTIdx + 6);
    const dWUp: usize = tensorGradPtr(baseTIdx + 7);
    const dWDown: usize = tensorGradPtr(baseTIdx + 8);

    const xIn: usize = layerPtr(g_layerXInPtr, l);
    const xNorm1: usize = layerPtr(g_layerXNorm1Ptr, l);
    const rstd1: usize = layerPtr(g_layerRstd1Ptr, l);
    const q: usize = layerPtr(g_layerQPtr, l);
    const k: usize = layerPtr(g_layerKPtr, l);
    const v: usize = layerPtr(g_layerVPtr, l);
    const attProbs: usize = layerPtr(g_layerAttProbsPtr, l);
    const attOut: usize = layerPtr(g_layerAttOutPtr, l);
    const xMid: usize = layerPtr(g_layerXMidPtr, l);
    const xNorm2: usize = layerPtr(g_layerXNorm2Ptr, l);
    const rstd2: usize = layerPtr(g_layerRstd2Ptr, l);
    const gatePre: usize = layerPtr(g_layerGatePrePtr, l);
    const upVal: usize = layerPtr(g_layerUpValPtr, l);
    const ffnAct: usize = layerPtr(g_layerFfnActPtr, l);

    // SwiGLU FFN backward: g_dXPtr is dOut of layer
    memory.fill(g_dFfnActPtr, 0, ((T * ffnDim) as usize) << 2);
    matmulBackward(g_dXPtr, ffnAct, wDown, g_dFfnActPtr, dWDown, T, ffnDim, dim);

    for (let i: i32 = 0; i < T * ffnDim; i++) {
      const off: usize = (i as usize) << 2;
      const g: f32 = load<f32>(gatePre + off);
      const u: f32 = load<f32>(upVal + off);
      const dAct: f32 = load<f32>(g_dFfnActPtr + off);
      const sig: f32 = (1.0 as f32) / ((1.0 as f32) + Mathf.exp(-g));
      const silu: f32 = g * sig;
      const dsilu: f32 = sig * ((1.0 as f32) + g * ((1.0 as f32) - sig));
      store<f32>(g_dUpPtr + off, dAct * silu);
      store<f32>(g_dGatePtr + off, dAct * u * dsilu);
    }

    // dXNorm2 -> g_dXAltPtr
    memory.fill(g_dXAltPtr, 0, ((T * dim) as usize) << 2);
    matmulBackward(g_dGatePtr, xNorm2, wGate, g_dXAltPtr, dWGate, T, dim, ffnDim);
    matmulBackward(g_dUpPtr, xNorm2, wUp, g_dXAltPtr, dWUp, T, dim, ffnDim);

    // RMSNorm2 backward adds into g_dXPtr (which already holds residual from FFN!)
    rmsnormBackward(g_dXAltPtr, xMid, wNorm2, rstd2, g_dXPtr, dWNorm2, T, dim);

    // Attention output proj backward
    memory.fill(g_dAttOutPtr, 0, ((T * dim) as usize) << 2);
    matmulBackward(g_dXPtr, attOut, wO, g_dAttOutPtr, dWO, T, dim, dim);

    // Causal MHA backward
    memory.fill(g_dQPtr, 0, ((T * dim) as usize) << 2);
    memory.fill(g_dKPtr, 0, ((T * dim) as usize) << 2);
    memory.fill(g_dVPtr, 0, ((T * dim) as usize) << 2);

    for (let h: i32 = 0; h < nHeads; h++) {
      const hOff: i32 = h * headDim;
      for (let t: i32 = 0; t < T; t++) {
        const dAttRow: usize = g_dAttOutPtr + (((t * dim + hOff) as usize) << 2);
        const probRow: usize = attProbs + (((h * g_seqLen + t) * g_seqLen) as usize << 2);

        let dotP: f32 = 0.0;
        for (let u: i32 = 0; u <= t; u++) {
          const p: f32 = load<f32>(probRow + ((u as usize) << 2));
          const vRow: usize = v + (((u * dim + hOff) as usize) << 2);
          const dVRow: usize = g_dVPtr + (((u * dim + hOff) as usize) << 2);

          let dp: f32 = 0.0;
          for (let d: i32 = 0; d < headDim; d++) {
            const dOff: usize = (d as usize) << 2;
            const da: f32 = load<f32>(dAttRow + dOff);
            store<f32>(dVRow + dOff, load<f32>(dVRow + dOff) + p * da);
            dp += da * load<f32>(vRow + dOff);
          }
          store<f32>(g_dProbPtr + ((u as usize) << 2), dp);
          dotP += p * dp;
        }

        const qRow: usize = q + (((t * dim + hOff) as usize) << 2);
        const dQRow: usize = g_dQPtr + (((t * dim + hOff) as usize) << 2);
        for (let u: i32 = 0; u <= t; u++) {
          const p: f32 = load<f32>(probRow + ((u as usize) << 2));
          const dp: f32 = load<f32>(g_dProbPtr + ((u as usize) << 2));
          const ds: f32 = p * (dp - dotP) * attnScale;
          const kRow: usize = k + (((u * dim + hOff) as usize) << 2);
          const dKRow: usize = g_dKPtr + (((u * dim + hOff) as usize) << 2);

          for (let d: i32 = 0; d < headDim; d++) {
            const dOff: usize = (d as usize) << 2;
            store<f32>(dQRow + dOff, load<f32>(dQRow + dOff) + ds * load<f32>(kRow + dOff));
            store<f32>(dKRow + dOff, load<f32>(dKRow + dOff) + ds * load<f32>(qRow + dOff));
          }
        }
      }
    }

    // RoPE inverse on dQ and dK
    applyRoPE(g_dQPtr, T, nHeads, headDim, true);
    applyRoPE(g_dKPtr, T, nHeads, headDim, true);

    // QKV proj backward -> g_dXAltPtr
    memory.fill(g_dXAltPtr, 0, ((T * dim) as usize) << 2);
    matmulBackward(g_dQPtr, xNorm1, wQ, g_dXAltPtr, dWQ, T, dim, dim);
    matmulBackward(g_dKPtr, xNorm1, wK, g_dXAltPtr, dWK, T, dim, dim);
    matmulBackward(g_dVPtr, xNorm1, wV, g_dXAltPtr, dWV, T, dim, dim);

    // RMSNorm1 backward adds into g_dXPtr (which already holds residual from Attention!)
    rmsnormBackward(g_dXAltPtr, xIn, wNorm1, rstd1, g_dXPtr, dWNorm1, T, dim);
  }

  // 4. Token embedding gradient accumulation
  const dTokEmbdPtr: usize = tensorGradPtr(0);
  for (let t: i32 = 0; t < T; t++) {
    const tok: i32 = load<i32>(g_lastTokensPtr + ((t as usize) << 2));
    const dXRow: usize = g_dXPtr + (((t * dim) as usize) << 2);
    const dERow: usize = dTokEmbdPtr + (((tok * dim) as usize) << 2);
    for (let d: i32 = 0; d < dim; d++) {
      const off: usize = (d as usize) << 2;
      store<f32>(dERow + off, load<f32>(dERow + off) + load<f32>(dXRow + off));
    }
  }
}

export function nano_apply_adamw(
  lr: f32,
  beta1: f32,
  beta2: f32,
  eps: f32,
  weightDecay: f32
): void {
  if (!g_initialized || g_totalParams <= 0) return;

  // 5. AdamW parameter update
  g_adamStep++;
  const stepF: f32 = g_adamStep as f32;
  const bc1: f32 = (1.0 as f32) - Mathf.pow(beta1, stepF);
  const bc2: f32 = (1.0 as f32) - Mathf.pow(beta2, stepF);
  const invBc1: f32 = bc1 > 0.0 ? (1.0 as f32) / bc1 : (1.0 as f32);
  const invBc2: f32 = bc2 > 0.0 ? (1.0 as f32) / bc2 : (1.0 as f32);
  const oneMinusB1: f32 = (1.0 as f32) - beta1;
  const oneMinusB2: f32 = (1.0 as f32) - beta2;

  for (let i: i32 = 0; i < g_totalParams; i++) {
    const off: usize = (i as usize) << 2;
    const g: f32 = load<f32>(g_gradsPtr + off);
    const w: f32 = load<f32>(g_weightsPtr + off);
    const m: f32 = beta1 * load<f32>(g_adamMPtr + off) + oneMinusB1 * g;
    const v: f32 = beta2 * load<f32>(g_adamVPtr + off) + oneMinusB2 * g * g;
    store<f32>(g_adamMPtr + off, m);
    store<f32>(g_adamVPtr + off, v);

    const mHat: f32 = m * invBc1;
    const vHat: f32 = v * invBc2;
    const stepUpdate: f32 = mHat / (Mathf.sqrt(vHat) + eps) + weightDecay * w;
    store<f32>(g_weightsPtr + off, w - lr * stepUpdate);
  }
}

export function nano_backward_adamw(
  lr: f32,
  beta1: f32,
  beta2: f32,
  eps: f32,
  weightDecay: f32
): void {
  if (!g_initialized || g_lastLen <= 0 || g_activeCount <= 0) return;
  nano_zero_grads();
  nano_backward_accumulate();
  nano_apply_adamw(lr, beta1, beta2, eps, weightDecay);
}

export function nano_policy_logprobs(
  tokensPtr: usize,
  targetPtr: usize,
  maskPtr: usize,
  len: i32,
  outLogprobsPtr: usize
): f32 {
  const T: i32 = forwardInternal(tokensPtr, len);
  if (T <= 0 || targetPtr == 0) return 0.0;

  const V: i32 = g_vocabSize;
  let totalLogp: f32 = 0.0;

  for (let t: i32 = 0; t < T; t++) {
    const logitRow: usize = g_logitsPtr + (((t * V) as usize) << 2);
    const tgt: i32 = load<i32>(targetPtr + ((t as usize) << 2));
    const m: u8 = maskPtr != 0 ? load<u8>(maskPtr + (t as usize)) : 1;

    if (tgt < 0 || tgt >= V) {
      if (outLogprobsPtr != 0) store<f32>(outLogprobsPtr + ((t as usize) << 2), 0.0);
      continue;
    }

    let maxLogit: f32 = load<f32>(logitRow);
    for (let v: i32 = 1; v < V; v++) {
      const val: f32 = load<f32>(logitRow + ((v as usize) << 2));
      if (val > maxLogit) maxLogit = val;
    }

    let sumExp: f32 = 0.0;
    for (let v: i32 = 0; v < V; v++) {
      sumExp += Mathf.exp(load<f32>(logitRow + ((v as usize) << 2)) - maxLogit);
    }

    const logp: f32 = load<f32>(logitRow + ((tgt as usize) << 2)) - (maxLogit + Mathf.log(sumExp));
    if (outLogprobsPtr != 0) {
      store<f32>(outLogprobsPtr + ((t as usize) << 2), logp);
    }
    if (m != 0) {
      totalLogp += logp;
    }
  }

  return totalLogp;
}

export function nano_rlvr_step(
  tokensPtr: usize,
  targetPtr: usize,
  maskPtr: usize,
  advPtr: usize,
  len: i32,
  lr: f32
): f32 {
  const T: i32 = forwardInternal(tokensPtr, len);
  if (T <= 0 || targetPtr == 0) return 0.0;

  const V: i32 = g_vocabSize;
  let active: i32 = 0;
  for (let t: i32 = 0; t < T; t++) {
    const m: u8 = maskPtr != 0 ? load<u8>(maskPtr + (t as usize)) : 1;
    const tgt: i32 = load<i32>(targetPtr + ((t as usize) << 2));
    if (m != 0 && tgt >= 0 && tgt < V) active++;
  }

  g_activeCount = active;
  if (active == 0) {
    memory.fill(g_dLogitsPtr, 0, ((T * V) as usize) << 2);
    return 0.0;
  }

  const invActive: f32 = (1.0 as f32) / (active as f32);
  let totalLoss: f32 = 0.0;

  for (let t: i32 = 0; t < T; t++) {
    const logitRow: usize = g_logitsPtr + (((t * V) as usize) << 2);
    const dLogitRow: usize = g_dLogitsPtr + (((t * V) as usize) << 2);
    const m: u8 = maskPtr != 0 ? load<u8>(maskPtr + (t as usize)) : 1;
    const tgt: i32 = load<i32>(targetPtr + ((t as usize) << 2));

    if (m == 0 || tgt < 0 || tgt >= V) {
      memory.fill(dLogitRow, 0, (V as usize) << 2);
      continue;
    }

    const adv: f32 = advPtr != 0 ? load<f32>(advPtr + ((t as usize) << 2)) : (1.0 as f32);

    let maxLogit: f32 = load<f32>(logitRow);
    for (let v: i32 = 1; v < V; v++) {
      const val: f32 = load<f32>(logitRow + ((v as usize) << 2));
      if (val > maxLogit) maxLogit = val;
    }

    let sumExp: f32 = 0.0;
    for (let v: i32 = 0; v < V; v++) {
      const e: f32 = Mathf.exp(load<f32>(logitRow + ((v as usize) << 2)) - maxLogit);
      store<f32>(dLogitRow + ((v as usize) << 2), e);
      sumExp += e;
    }

    const invSum: f32 = (1.0 as f32) / sumExp;
    const logp: f32 = load<f32>(logitRow + ((tgt as usize) << 2)) - (maxLogit + Mathf.log(sumExp));
    totalLoss += -adv * logp;

    const scale: f32 = adv * invActive;
    for (let v: i32 = 0; v < V; v++) {
      const p: f32 = load<f32>(dLogitRow + ((v as usize) << 2)) * invSum;
      const g: f32 = (v == tgt ? p - (1.0 as f32) : p) * scale;
      store<f32>(dLogitRow + ((v as usize) << 2), g);
    }
  }

  nano_backward_adamw(lr, 0.9 as f32, 0.999 as f32, 1e-8 as f32, 0.0);
  return totalLoss * invActive;
}

export function nano_get_tensor_count(): i32 {
  return g_initialized ? g_totalTensors : 0;
}

export function nano_get_weights_ptr(): usize {
  return g_initialized ? g_weightsPtr : 0;
}

export function nano_get_grads_ptr(): usize {
  return g_initialized ? g_gradsPtr : 0;
}

export function nano_get_param_count(): i32 {
  return g_initialized ? g_totalParams : 0;
}

export function nano_get_tensor_info(idx: i32, outInfoPtr: usize): i32 {
  if (!g_initialized || idx < 0 || idx >= g_totalTensors || outInfoPtr == 0) return -1;
  const metaBase: usize = g_tensorMetaPtr + (((idx * 4) as usize) << 2);
  store<i32>(outInfoPtr, load<i32>(metaBase));
  store<i32>(outInfoPtr + 4, load<i32>(metaBase + 4));
  store<i32>(outInfoPtr + 8, load<i32>(metaBase + 8));
  store<i32>(outInfoPtr + 12, load<i32>(metaBase + 12));
  return 0;
}

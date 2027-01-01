// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 5 Integration Test (M5.1-M5.3):
//   - Named typed @shared(R, C) workgroup buffers & address-space ptr wrappers
//   - @fuse multi-loop fusion numerical parity
//   - AutotuneCache ATN1 binary serialize/deserialize round-trip & autotuneBenchmarkSelect
//   - Q4_K super-block, symmetric per-row INT8, & FP8 E4M3 quantized matmul accuracy
//   - Lion & Muon (2D Newton-Schulz) optimizers decreasing quadratic loss
//   - Multi-rank allReduceSumF32, allGatherF32, reduceScatterSumF32

import { stdAlloc, stdArenaInit } from "../std/alloc/arena";
import {
  ADDR_GLOBAL,
  ADDR_SHARED,
  ADDR_UNIFORM,
  GlobalPtr,
  globalPtrWrap,
  SharedPtr,
  sharedPtrWrap,
  UniformPtr,
  uniformPtrWrap,
} from "../std/gpu/device";
import {
  AutotuneCache,
  autotuneBenchmarkSelect,
  autotuneCacheDeserialize,
  autotuneCacheNew,
  autotuneCacheSerialize,
  autotuneLookup,
} from "../std/gpu/autotune";
import {
  allGatherF32,
  allReduceSumF32,
  reduceScatterSumF32,
} from "../std/gpu/collective";
import {
  dequantizeQ4_K,
  matmulFp8E4m3F32,
  matmulInt8F32,
  matmulQ4_KF32,
  Q4_K_BLOCK_BYTES,
  QK_K,
  quantizeFp8E4m3,
  quantizeInt8PerRow,
  quantizeQ4_K,
} from "../std/ml/quant";
import {
  Lion,
  lionNew,
  lionStepParams,
  Muon,
  muonNew,
  muonSetParamShape,
  muonStepParams,
  ParamListF32,
  paramListNew,
  paramListPush,
} from "../std/nn/optim";

function absF32(x: f32): f32 {
  return -x if x < (0.0f32) else x;
}

function testNamedSharedCpu(): i32 {
  @shared(4, 4) let tileA: ptr<f32>;
  @shared(4, 4) let tileB: ptr<f32>;
  for (let i: i32 = 0; i < 16; i += 1) {
    tileA[i] = (i as f32) * 2.0f32;
    tileB[i] = (i as f32) + 1.0f32;
  }
  let gWrap: GlobalPtr<f32> = globalPtrWrap<f32>(tileA);
  let sWrap: SharedPtr<f32> = sharedPtrWrap<f32>(tileB);
  let uWrap: UniformPtr<f32> = uniformPtrWrap<f32>(tileA);
  if (ADDR_GLOBAL != 0 || ADDR_SHARED != 1 || ADDR_UNIFORM != 2) return 101;
  if (absF32(gWrap.raw[5] - 10.0f32) > 1.0e-5f32) return 102;
  if (absF32(sWrap.raw[5] - 6.0f32) > 1.0e-5f32) return 103;
  if (absF32(uWrap.raw[3] - 6.0f32) > 1.0e-5f32) return 104;
  return 0;
}

@fuse
function fusedThreeLoops(a: ptr<f32>, b: ptr<f32>, out: ptr<f32>, n: i32): f32 {
  for (let i: i32 = 0; i < n; i += 1) {
    a[i] = (i as f32) + 1.0f32;
  }
  for (let i: i32 = 0; i < n; i += 1) {
    b[i] = a[i] * 2.0f32;
  }
  for (let i: i32 = 0; i < n; i += 1) {
    out[i] = b[i] + 3.0f32;
  }
  let s: f32 = 0.0f32;
  for (let i: i32 = 0; i < n; i += 1) {
    s = s + out[i];
  }
  return s;
}

function testFuse(): i32 {
  let n: i32 = 8;
  let a: ptr<f32> = stdAlloc(n * 4) as ptr<f32>;
  let b: ptr<f32> = stdAlloc(n * 4) as ptr<f32>;
  let out: ptr<f32> = stdAlloc(n * 4) as ptr<f32>;
  // sum_{i=0..7} (2*(i+1) + 3) = sum(5, 7, 9, 11, 13, 15, 17, 19) = 96
  let s: f32 = fusedThreeLoops(a, b, out, n);
  if (absF32(s - 96.0f32) > 1.0e-4f32) return 201;
  return 0;
}

function testAutotuneCacheIo(): i32 {
  let cache: AutotuneCache = autotuneCacheNew(16);
  let chosen: i32 = autotuneBenchmarkSelect(cache, 1, 128, 128, 128, 8, 16, 32, 500i64, 120i64, 240i64);
  if (chosen != 16) return 301;
  let chosen2: i32 = autotuneBenchmarkSelect(cache, 1, 128, 128, 128, 8, 16, 32, 10i64, 999i64, 999i64);
  if (chosen2 != 16) return 302;
  let buf: ptr<u8> = stdAlloc(256) as ptr<u8>;
  let nBytes: i32 = autotuneCacheSerialize(cache, buf, 256);
  if (nBytes != 8 + 28) return 303;
  let restored: AutotuneCache = autotuneCacheDeserialize(buf, nBytes);
  if (restored.count != 1) return 304;
  if (autotuneLookup(restored, 1, 128, 128, 128) != 16) return 305;
  return 0;
}

function testQuantExt(): i32 {
  let k: i32 = QK_K; // 256
  let n: i32 = 2;
  let m: i32 = 2;
  let a: ptr<f32> = stdAlloc(m * k * 4) as ptr<f32>;
  let w: ptr<f32> = stdAlloc(n * k * 4) as ptr<f32>;
  let refOut: ptr<f32> = stdAlloc(m * n * 4) as ptr<f32>;
  let q4kOut: ptr<f32> = stdAlloc(m * n * 4) as ptr<f32>;
  let i8Out: ptr<f32> = stdAlloc(m * n * 4) as ptr<f32>;
  let fp8Out: ptr<f32> = stdAlloc(m * n * 4) as ptr<f32>;
  let deq: ptr<f32> = stdAlloc(n * k * 4) as ptr<f32>;

  for (let i: i32 = 0; i < m * k; i += 1) {
    a[i] = (((i % 13) - 6) as f32) * 0.1f32;
  }
  for (let i: i32 = 0; i < n * k; i += 1) {
    w[i] = (((i % 17) - 8) as f32) * 0.125f32;
  }
  for (let i: i32 = 0; i < m; i += 1) {
    for (let j: i32 = 0; j < n; j += 1) {
      let acc: f32 = 0.0f32;
      for (let t: i32 = 0; t < k; t += 1) acc = acc + a[i * k + t] * w[j * k + t];
      refOut[i * n + j] = acc;
    }
  }

  let wQ4k: ptr<u8> = stdAlloc(n * Q4_K_BLOCK_BYTES) as ptr<u8>;
  quantizeQ4_K(w, wQ4k, n);
  dequantizeQ4_K(wQ4k, deq, n);
  matmulQ4_KF32(a, wQ4k, q4kOut, m, n, k);
  for (let i: i32 = 0; i < m * n; i += 1) {
    if (absF32(q4kOut[i] - refOut[i]) > 0.75f32) return 401;
  }

  let wI8: ptr<u8> = stdAlloc(n * k) as ptr<u8>;
  let wSc: ptr<f32> = stdAlloc(n * 4) as ptr<f32>;
  quantizeInt8PerRow(w, wI8, wSc, n, k);
  matmulInt8F32(a, wI8, wSc, i8Out, m, n, k);
  for (let i: i32 = 0; i < m * n; i += 1) {
    if (absF32(i8Out[i] - refOut[i]) > 0.15f32) return 402;
  }

  let wFp8: ptr<u8> = stdAlloc(n * k) as ptr<u8>;
  quantizeFp8E4m3(w, wFp8, n * k);
  matmulFp8E4m3F32(a, wFp8, fp8Out, m, n, k);
  for (let i: i32 = 0; i < m * n; i += 1) {
    if (absF32(fp8Out[i] - refOut[i]) > 0.25f32) return 403;
  }
  return 0;
}

function quadLoss(w: ptr<f32>, target: ptr<f32>, len: i32): f32 {
  let s: f32 = 0.0f32;
  for (let i: i32 = 0; i < len; i += 1) {
    let d: f32 = w[i] - target[i];
    s = s + d * d;
  }
  return s;
}

function testOptimizers(): i32 {
  let len: i32 = 4;
  let target: ptr<f32> = stdAlloc(len * 4) as ptr<f32>;
  target[0] = 1.0f32; target[1] = -0.5f32; target[2] = 0.25f32; target[3] = 2.0f32;

  // Lion on 2x2 matrix
  let wL: ptr<f32> = stdAlloc(len * 4) as ptr<f32>;
  let gL: ptr<f32> = stdAlloc(len * 4) as ptr<f32>;
  wL[0] = -1.0f32; wL[1] = 1.5f32; wL[2] = -2.0f32; wL[3] = 0.0f32;
  let pL: ParamListF32 = paramListNew(4);
  paramListPush(pL, wL, gL, len, "wL" as usize, 2);
  let lion: Lion = lionNew(pL, 0.05f32, 0.9f32, 0.99f32, 0.01f32);
  let lossL0: f32 = quadLoss(wL, target, len);
  for (let st: i32 = 0; st < 20; st += 1) {
    for (let i: i32 = 0; i < len; i += 1) gL[i] = 2.0f32 * (wL[i] - target[i]);
    lionStepParams(lion, pL);
  }
  let lossL1: f32 = quadLoss(wL, target, len);
  if (!(lossL1 < lossL0 * 0.5f32)) return 501;

  // Muon with Newton-Schulz on 2x2 matrix
  let wM: ptr<f32> = stdAlloc(len * 4) as ptr<f32>;
  let gM: ptr<f32> = stdAlloc(len * 4) as ptr<f32>;
  wM[0] = -1.0f32; wM[1] = 1.5f32; wM[2] = -2.0f32; wM[3] = 0.0f32;
  let pM: ParamListF32 = paramListNew(4);
  paramListPush(pM, wM, gM, len, "wM" as usize, 2);
  let muon: Muon = muonNew(pM, 0.15f32, 0.9f32, 0.0f32, 5);
  muonSetParamShape(muon, 0, 2, 2);
  let lossM0: f32 = quadLoss(wM, target, len);
  for (let st: i32 = 0; st < 25; st += 1) {
    for (let i: i32 = 0; i < len; i += 1) gM[i] = 2.0f32 * (wM[i] - target[i]);
    muonStepParams(muon, pM);
  }
  let lossM1: f32 = quadLoss(wM, target, len);
  if (!(lossM1 < lossM0 * 0.5f32)) return 502;
  return 0;
}

function testMultiRankCollectives(): i32 {
  let world: i32 = 4;
  let count: i32 = 2;
  let buf: ptr<f32> = stdAlloc(world * count * 4) as ptr<f32>;
  for (let r: i32 = 0; r < world; r += 1) {
    buf[r * count + 0] = (r + 1) as f32;
    buf[r * count + 1] = ((r + 1) * 10) as f32;
  }
  allReduceSumF32(buf, world, count);
  for (let r: i32 = 0; r < world; r += 1) {
    if (absF32(buf[r * count + 0] - 10.0f32) > 1.0e-5f32) return 601;
    if (absF32(buf[r * count + 1] - 100.0f32) > 1.0e-5f32) return 602;
  }

  let gathered: ptr<f32> = stdAlloc(world * world * count * 4) as ptr<f32>;
  for (let r: i32 = 0; r < world; r += 1) {
    buf[r * count + 0] = r as f32;
    buf[r * count + 1] = (r + 10) as f32;
  }
  allGatherF32(buf, gathered, world, count);
  for (let r: i32 = 0; r < world; r += 1) {
    let base: i32 = r * world * count;
    if (absF32(gathered[base + 3 * count + 1] - 13.0f32) > 1.0e-5f32) return 603;
  }

  let scattered: ptr<f32> = stdAlloc(world * count * 4) as ptr<f32>;
  reduceScatterSumF32(gathered, scattered, world, count);
  // Every rank in gathered had identical shards [r, r+10], so sum over 4 ranks = 4 * [r, r+10]
  if (absF32(scattered[2 * count + 0] - 8.0f32) > 1.0e-5f32) return 604;
  if (absF32(scattered[2 * count + 1] - 48.0f32) > 1.0e-5f32) return 605;
  return 0;
}

export function main(): i32 {
  stdArenaInit(64);
  let r: i32 = 0;
  r = testNamedSharedCpu(); if (r != 0) return r;
  r = testFuse(); if (r != 0) return r;
  r = testAutotuneCacheIo(); if (r != 0) return r;
  r = testQuantExt(); if (r != 0) return r;
  r = testOptimizers(); if (r != 0) return r;
  r = testMultiRankCollectives(); if (r != 0) return r;
  return 0;
}

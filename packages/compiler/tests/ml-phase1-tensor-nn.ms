// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end Phase 1 AI/ML verification:
//   - M1.1: Native f16/bf16/f8e4m3/f8e5m2 types, casts, arithmetic, ptr load/store, float_lowp.ms
//   - M1.2: Const-generics, @ matmul, unary -, multi-dim indexing [r, c], slicing [lo:hi], @shape
//   - M1.3: Zero-copy TensorF32 views (transpose, slice, broadcast, reshape), operators, norms, einsum
//   - M1.4: @derive(Module) MLP + decoupled AdamW training, PagedKvCacheF32, Q8_0/Q4_0, Safetensors/GGUF, BatchLoader

import { alloc } from "../stage0/arena";
import {
  bf16ToF32,
  f16ToF32,
  f16ToF32Bits,
  f32BitsToF16,
  f32ToBf16,
  f32ToF16,
  f32ToF8e4m3,
  f8e4m3ToF32,
} from "../std/core/float_lowp";
import {
  TensorF32,
  tf32FromPtr1D,
  tf32FromPtr2D,
  tf32FromPtr4D,
  tf32Get2,
  tf32Get4,
  tf32LayerNormLast,
  tf32RmsNormLast,
  tf32SoftmaxLast,
  tf32Sum,
  tf32Transpose2D,
  tf32Zeros2D,
} from "../std/tensor/tensor-generic";
import { einsum1F32, einsum2F32 } from "../std/tensor/einsum";
import {
  Linear,
  Linear_backward,
  Linear_collectParams,
  Linear_forward,
  Linear_zeroGrad,
  linearNew,
  ParamListF32,
  paramListNew,
} from "../std/nn/module";
import {
  AdamW,
  adamWNew,
  adamWStepParams,
  clipGradNormParams,
  gradScalerNew,
  gradScalerUnscaleAndCheck,
  warmupCosineLr,
} from "../std/nn/optim";
import {
  pagedKvAllocBlock,
  pagedKvAppend,
  PagedKvCacheF32,
  pagedKvNew,
  pagedKvRead,
} from "../std/nn/transformer";
import {
  dequantizeQ4_0,
  dequantizeQ8_0,
  matmulQ4_0F32,
  matmulQ8_0F32,
  Q4_0_BLOCK_BYTES,
  Q8_0_BLOCK_BYTES,
  quantizeQ4_0,
  quantizeQ8_0,
} from "../std/ml/quant";
import {
  SafetensorEntry,
  SafetensorsFile,
  safetensorsFind,
  safetensorsParse,
  ST_DTYPE_F16,
} from "../std/data/safetensors";
import { GGUF_MAGIC_U32, GGUF_TYPE_F16, ggufFindTensor, GgufFile, ggufParse, GgufTensorInfo } from "../std/data/gguf";
import { BatchLoaderF32, batchLoaderNew, batchLoaderNext, batchLoaderShuffle } from "../std/data/loader";
import { Pcg32, pcg32Init } from "../std/rand/random";

function absDiff(a: f32, b: f32): f32 {
  let d: f32 = a - b;
  return -d if d < (0.0f32) else d;
}

function addConst<const K: i32>(x: i32): i32 {
  return x + K;
}

@shape(q: [B, S, D], k: [B, T, D], 16 % 4 == 0)
function shapeOk(x: i32): i32 {
  return x;
}

@derive(Module)
struct TwoLayerMlp {
  l1: Linear;
  l2: Linear;
}

function testM1_1_Lowp(): i32 {
  let a: f16 = 1.5f16;
  let b: f16 = 2.25f16;
  let c: f16 = a + b;
  if (absDiff(c as f32, 3.75f32) > (1.0e-3f32)) return 101;

  let bf: bf16 = 3.5bf16;
  let bf2: bf16 = bf * (0.5bf16);
  if (absDiff(bf2 as f32, 1.75f32) > (1.0e-2f32)) return 102;

  let e4: f8e4m3 = 2.0f32 as f8e4m3;
  if (absDiff(e4 as f32, 2.0f32) > (1.0e-2f32)) return 103;

  let e5: f8e5m2 = 4.0f32 as f8e5m2;
  if (absDiff(e5 as f32, 4.0f32) > (1.0e-2f32)) return 104;

  let buf: ptr<f16> = alloc(8) as ptr<f16>;
  buf[0] = 1.25f16;
  buf[1] = -3.5f16;
  if (absDiff((buf[0] as f32) + (buf[1] as f32), -2.25f32) > (1.0e-2f32)) return 105;

  if (f32ToF16(1.5f32) != (0x3e00u16)) return 106;
  if (f16ToF32Bits(f32BitsToF16(0x3fc00000u32)) != (0x3fc00000u32)) return 107;
  if (absDiff(bf16ToF32(f32ToBf16(1.0f32)), 1.0f32) > (1.0e-6f32)) return 108;
  if (f32ToF8e4m3(1000.0f32) != (0x7eu8)) return 109;
  if (absDiff(f8e4m3ToF32(0x7eu8), 448.0f32) > (1.0e-3f32)) return 110;
  return 0;
}

function testM1_2_Syntax(): i32 {
  if (addConst<12>(30) != 42) return 201;
  if (shapeOk(7) != 7) return 202;
  return 0;
}

function testM1_3_TensorAndEinsum(): i32 {
  let ad: ptr<f32> = alloc(24) as ptr<f32>;
  ad[0] = 1.0f32; ad[1] = 2.0f32; ad[2] = 3.0f32;
  ad[3] = 4.0f32; ad[4] = 5.0f32; ad[5] = 6.0f32;
  let a: TensorF32 = tf32FromPtr2D(ad, 2, 3);

  let bd: ptr<f32> = alloc(24) as ptr<f32>;
  bd[0] = 7.0f32; bd[1] = 8.0f32;
  bd[2] = 9.0f32; bd[3] = 10.0f32;
  bd[4] = 11.0f32; bd[5] = 12.0f32;
  let b: TensorF32 = tf32FromPtr2D(bd, 3, 2);

  // @ matmul: [[1,2,3],[4,5,6]] @ [[7,8],[9,10],[11,12]] = [[58,64],[139,154]]
  let c: TensorF32 = a @ b;
  if (absDiff(c[0, 0], 58.0f32) > (1.0e-4f32)) return 301;
  if (absDiff(c[1, 1], 154.0f32) > (1.0e-4f32)) return 302;

  // Zero-copy transpose & slice
  let at: TensorF32 = tf32Transpose2D(a);
  if (at.storage != a.storage) return 303;
  if (absDiff(at[2, 1], 6.0f32) > (1.0e-6f32)) return 304;
  let row1: TensorF32 = c[1:2];
  if (row1.storage != c.storage || absDiff(row1[0, 0], 139.0f32) > (1.0e-4f32)) return 305;

  // Operator broadcast + unary -
  let biasD: ptr<f32> = alloc(8) as ptr<f32>;
  biasD[0] = 1.0f32; biasD[1] = 2.0f32;
  let bias: TensorF32 = tf32FromPtr1D(biasD, 2);
  let cb: TensorF32 = c + bias;
  if (absDiff(cb[1, 1], 156.0f32) > (1.0e-4f32)) return 306;
  let neg: TensorF32 = -c;
  if (absDiff(neg[0, 0], -58.0f32) > (1.0e-4f32)) return 307;

  // Softmax, RMSNorm, LayerNorm
  let sm: TensorF32 = tf32SoftmaxLast(c);
  if (absDiff(tf32Sum(sm), 2.0f32) > (1.0e-3f32)) return 308;
  let rn: TensorF32 = tf32RmsNormLast(a, 0 as ptr<f32>, 1.0e-5f32);
  if (rn.rank != 2) return 309;
  let ln: TensorF32 = tf32LayerNormLast(a, 0 as ptr<f32>, 0 as ptr<f32>, 1.0e-5f32);
  if (ln.rank != 2) return 310;

  // einsum1 & einsum2
  let tr: TensorF32 = einsum1F32("ij->ji" as ptr<u8>, 6, a);
  if (absDiff(tr[2, 1], 6.0f32) > (1.0e-6f32)) return 311;
  let mm: TensorF32 = einsum2F32("ij,jk->ik" as ptr<u8>, 9, a, b);
  if (absDiff(mm[1, 0], 139.0f32) > (1.0e-4f32)) return 312;

  // Attention score einsum: "bshd,bthd->bhst" with (1, 2, 1, 2)
  let qd: ptr<f32> = alloc(16) as ptr<f32>;
  let kd: ptr<f32> = alloc(16) as ptr<f32>;
  qd[0] = 1.0f32; qd[1] = 2.0f32; qd[2] = 3.0f32; qd[3] = 4.0f32;
  kd[0] = 5.0f32; kd[1] = 6.0f32; kd[2] = 7.0f32; kd[3] = 8.0f32;
  let q4: TensorF32 = tf32FromPtr4D(qd, 1, 2, 1, 2);
  let k4: TensorF32 = tf32FromPtr4D(kd, 1, 2, 1, 2);
  let sc: TensorF32 = einsum2F32("bshd,bthd->bhst" as ptr<u8>, 15, q4, k4);
  // (1*5 + 2*6) = 17, (3*7 + 4*8) = 53
  if (absDiff(tf32Get4(sc, 0, 0, 0, 0), 17.0f32) > (1.0e-4f32)) return 313;
  if (absDiff(tf32Get4(sc, 0, 0, 1, 1), 53.0f32) > (1.0e-4f32)) return 314;

  // Unused factory check
  let z: TensorF32 = tf32Zeros2D(2, 2);
  if (absDiff(tf32Get2(z, 1, 1), 0.0f32) > (1.0e-6f32)) return 315;
  return 0;
}

function testM1_4_NnQuantAndLoaders(): i32 {
  // 1. Decoupled MLP + AdamW training step verifying MSE loss strictly decreases
  let rng: Pcg32 = alloc(sizeof(Pcg32)) as Pcg32;
  pcg32Init(rng, 42i64, 1i64);
  let mlp: TwoLayerMlp = TwoLayerMlp {
    l1: linearNew(rng, 2, 4),
    l2: linearNew(rng, 4, 1),
  };
  let params: ParamListF32 = paramListNew(8);
  TwoLayerMlp_collectParams(mlp, params);
  if (params.count != 4) return 401;

  let opt: AdamW = adamWNew(params, 0.05f32, 0.9f32, 0.999f32, 1.0e-8f32, 0.0f32);
  let x: ptr<f32> = alloc(8) as ptr<f32>;
  x[0] = 1.0f32; x[1] = -0.5f32;
  let target: f32 = 2.0f32;
  let h: ptr<f32> = alloc(16) as ptr<f32>;
  let y: ptr<f32> = alloc(4) as ptr<f32>;
  let dy: ptr<f32> = alloc(4) as ptr<f32>;
  let dh: ptr<f32> = alloc(16) as ptr<f32>;
  let dx: ptr<f32> = alloc(8) as ptr<f32>;

  let firstLoss: f32 = 0.0f32;
  let lastLoss: f32 = 0.0f32;
  for (let step: i32 = 0; step < 25; step += 1) {
    TwoLayerMlp_zeroGrad(mlp);
    Linear_forward(mlp.l1, x, h, 1);
    Linear_forward(mlp.l2, h, y, 1);
    let diff: f32 = y[0] - target;
    let loss: f32 = diff * diff;
    if (step == 0) firstLoss = loss;
    lastLoss = loss;
    dy[0] = 2.0f32 * diff;
    Linear_backward(mlp.l2, h, dy, dh, 1);
    Linear_backward(mlp.l1, x, dh, dx, 1);
    clipGradNormParams(params, 5.0f32);
    adamWStepParams(opt, params);
  }
  if (!(lastLoss < firstLoss * (0.25f32))) return 402;
  if (warmupCosineLr(0, 5, 100, 1.0e-3f32, 1.0e-5f32) <= (0.0f32)) return 403;

  let scaler: GradScaler = gradScalerNew(64.0f32);
  if (!gradScalerUnscaleAndCheck(scaler, params)) return 404;

  // 2. PagedKvCacheF32
  let kv: PagedKvCacheF32 = pagedKvNew(4, 2, 1, 2);
  let blkTab: ptr<i32> = alloc(16) as ptr<i32>;
  blkTab[0] = pagedKvAllocBlock(kv);
  blkTab[1] = pagedKvAllocBlock(kv);
  let kvIn: ptr<f32> = alloc(8) as ptr<f32>;
  let vvIn: ptr<f32> = alloc(8) as ptr<f32>;
  kvIn[0] = 3.0f32; kvIn[1] = 4.0f32;
  vvIn[0] = 5.0f32; vvIn[1] = 6.0f32;
  pagedKvAppend(kv, blkTab, 3, kvIn, vvIn);
  let kOut: ptr<f32> = alloc(8) as ptr<f32>;
  let vOut: ptr<f32> = alloc(8) as ptr<f32>;
  pagedKvRead(kv, blkTab, 3, kOut, vOut);
  if (absDiff(kOut[0], 3.0f32) > (1.0e-6f32) || absDiff(vOut[1], 6.0f32) > (1.0e-6f32)) return 405;

  // 3. Q8_0 & Q4_0 quantization + fused dequant-matmul
  let wRef: ptr<f32> = alloc(32 * 4) as ptr<f32>;
  let aVec: ptr<f32> = alloc(32 * 4) as ptr<f32>;
  let refDot: f32 = 0.0f32;
  for (let i: i32 = 0; i < 32; i += 1) {
    wRef[i] = ((i - 16) as f32) * 0.25f32;
    aVec[i] = 1.0f32 if (i & 1) == 0 else -0.5f32;
    refDot = refDot + wRef[i] * aVec[i];
  }
  let q8: ptr<u8> = alloc(Q8_0_BLOCK_BYTES) as ptr<u8>;
  let w8Dec: ptr<f32> = alloc(32 * 4) as ptr<f32>;
  quantizeQ8_0(wRef, q8, 1);
  dequantizeQ8_0(q8, w8Dec, 1);
  let outQ8: ptr<f32> = alloc(4) as ptr<f32>;
  matmulQ8_0F32(aVec, q8, outQ8, 1, 1, 32);
  if (absDiff(outQ8[0], refDot) > (0.5f32)) return 406;

  let q4: ptr<u8> = alloc(Q4_0_BLOCK_BYTES) as ptr<u8>;
  let w4Dec: ptr<f32> = alloc(32 * 4) as ptr<f32>;
  quantizeQ4_0(wRef, q4, 1);
  dequantizeQ4_0(q4, w4Dec, 1);
  let outQ4: ptr<f32> = alloc(4) as ptr<f32>;
  matmulQ4_0F32(aVec, q4, outQ4, 1, 1, 32);
  if (absDiff(outQ4[0], refDot) > (4.0f32)) return 407;

  // 4. Zero-copy Safetensors in-memory parse
  // Header JSON: {'w':{'dtype':'F16','shape':[2,2],'data_offsets':[0,8]}} with ' -> "
  let hdr: ptr<u8> = "{'w':{'dtype':'F16','shape':[2,2],'data_offsets':[0,8]}}" as ptr<u8>;
  let hdrLen: i32 = 56;
  let stBuf: ptr<u8> = alloc(8 + hdrLen + 8) as ptr<u8>;
  stBuf[0] = (hdrLen & 0xff) as u8;
  stBuf[1] = 0u8; stBuf[2] = 0u8; stBuf[3] = 0u8;
  stBuf[4] = 0u8; stBuf[5] = 0u8; stBuf[6] = 0u8; stBuf[7] = 0u8;
  for (let i: i32 = 0; i < hdrLen; i += 1) {
    let ch: u8 = hdr[i];
    stBuf[8 + i] = (34u8) if ch == (39u8) else ch;
  }
  stBuf[8 + hdrLen] = 0x00u8;
  stBuf[8 + hdrLen + 1] = 0x3eu8; // 1.5f16 LE
  let stFile: SafetensorsFile = safetensorsParse(stBuf, 8 + hdrLen + 8);
  if (stFile.count != 1) return 408;
  let ep: usize = safetensorsFind(stFile, "w" as ptr<u8>, 1);
  if (ep == 0) return 409;
  let ent: SafetensorEntry = ep as SafetensorEntry;
  if (ent.dtype != ST_DTYPE_F16 || ent.rank != 2 || ent.shape[0] != 2 || ent.byteLen != 8) return 410;
  if (ent.dataPtr[1] != (0x3eu8)) return 411;

  // 5. Zero-copy GGUF v3 in-memory parse (0 KV, 1 tensor named "t" of type F16)
  let gBuf: ptr<u8> = alloc(128) as ptr<u8>;
  for (let i: i32 = 0; i < 128; i += 1) gBuf[i] = 0u8;
  // magic "GGUF"
  gBuf[0] = (GGUF_MAGIC_U32 & 0xff) as u8;
  gBuf[1] = ((GGUF_MAGIC_U32 >> 8) & 0xff) as u8;
  gBuf[2] = ((GGUF_MAGIC_U32 >> 16) & 0xff) as u8;
  gBuf[3] = ((GGUF_MAGIC_U32 >> 24) & 0xff) as u8;
  gBuf[4] = 3u8; // version 3
  gBuf[8] = 1u8; // tensorCount = 1
  // kvCount = 0 at offset 16
  // tensor info starts at 24: nameLen=1 (u64), "t", nDims=1 (u32), dim0=4 (u64), type=F16 (u32), offset=0 (u64)
  gBuf[24] = 1u8;
  gBuf[32] = 116u8; // 't'
  gBuf[33] = 1u8; // nDims = 1
  gBuf[37] = 4u8; // dim0 = 4
  gBuf[45] = GGUF_TYPE_F16 as u8;
  let gFile: GgufFile = ggufParse(gBuf, 128);
  if (gFile.version != 3 || gFile.tensorCount != 1) return 412;
  let gtp: usize = ggufFindTensor(gFile, "t" as ptr<u8>, 1);
  if (gtp == 0) return 413;
  let gti: GgufTensorInfo = gtp as GgufTensorInfo;
  if (gti.ggmlType != GGUF_TYPE_F16 || gti.dims[0] != 4 || gFile.dataBaseOffset != 64) return 414;

  // 6. BatchLoaderF32
  let dsX: ptr<f32> = alloc(16) as ptr<f32>;
  let dsY: ptr<f32> = alloc(16) as ptr<f32>;
  for (let i: i32 = 0; i < 4; i += 1) {
    dsX[i] = i as f32;
    dsY[i] = (i * 10) as f32;
  }
  let loader: BatchLoaderF32 = batchLoaderNew(dsX, dsY, 4, 1, 1, 2, 123u32);
  batchLoaderShuffle(loader);
  let bx: ptr<f32> = alloc(8) as ptr<f32>;
  let by: ptr<f32> = alloc(8) as ptr<f32>;
  let n1: i32 = batchLoaderNext(loader, bx, by);
  let n2: i32 = batchLoaderNext(loader, bx, by);
  let n3: i32 = batchLoaderNext(loader, bx, by);
  if (n1 != 2 || n2 != 2 || n3 != 0) return 415;
  return 0;
}

export function main(): i32 {
  let r1: i32 = testM1_1_Lowp();
  if (r1 != 0) return r1;
  let r2: i32 = testM1_2_Syntax();
  if (r2 != 0) return r2;
  let r3: i32 = testM1_3_TensorAndEinsum();
  if (r3 != 0) return r3;
  let r4: i32 = testM1_4_NnQuantAndLoaders();
  if (r4 != 0) return r4;
  return 0;
}

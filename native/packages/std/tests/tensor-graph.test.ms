// SPDX-License-Identifier: AGPL-3.0-or-later
// Worker 6C Test Suite:
// (a) TensorGraph fused 2-layer MLP forward+backward gradients vs central finite-difference (maxErr < 1e-6)
// (b) f32/f64 broadcast, matmul, conv & vmap/tiling/transpose correctness
// (c) Sparse LU direct solve A*x = b (||Ax-b|| < 1e-12) including refactorization & CSC
// (d) CG (PCG) & GMRES(m) & PBiCGSTAB convergence on SPD and non-symmetric sparse systems (||Ax-b|| < 1e-10)
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { abs, sqrt } from "@modelscript/std/core/math";
import {
  CooBuilder,
  CsrMatrix,
  PRECOND_ILU0,
  PRECOND_JACOBI,
  PRECOND_NONE,
  cscToCsr,
  csrMatVec,
  csrToCsc,
  gmresSolveCsr,
  solveGmres,
  solvePBiCgStab,
  solvePcg,
  sparseLuFactorCsr,
  sparseLuRefactorCsr,
  sparseLuSolve,
  sparseLuSolveCsc,
  sparseLuSolveCsr,
  sparseLuSolveLdltCsr,
  sparseLuSymbolic,
  spmv,
} from "@modelscript/std/math";
import {
  TF_OP_ADD_RELU,
  TF_OP_FMA,
  Tensor,
  TensorF32,
  tensor1D,
  tensor2D,
  tensorAdd,
  tensorBroadcast,
  tensorConv1D,
  tensorConv2D,
  tensorGet1,
  tensorGet2,
  tensorGet4,
  tensorMatmul,
  tensorMatmulTiled,
  tensorMul,
  tensorSet1,
  tensorSet2,
  tensorSum,
  tensorTile2D,
  tensorTranspose2D,
  tensorTransposeTiled,
  tensorUntile2D,
  tf321D,
  tf322D,
  tf32Add,
  tf32Conv1D,
  tf32Conv2D,
  tf32Get1,
  tf32Get2,
  tf32Matmul,
  tf32MatmulTiled,
  tf32Mul,
  tf32Set1,
  tf32Set2,
  tf32Sum,
  tf32Transpose2D,
  tf32TransposeTiled,
  tfCompile,
  tfGrad,
  tfInstCount,
  tfJvp,
  tfRun,
  tfRunGrad,
  tfScratchSlots,
  tfVmap,
  tfVmapPlan,
  tgAdd,
  tgConst,
  tgEvalTape,
  tgGrad,
  tgInput,
  tgInputShape,
  tgMatmul,
  tgMul,
  tgNew,
  tgNodeCount,
  tgRelu,
  tgSetOutput,
  tgSub,
  tgSum,
  tgTanh,
} from "@modelscript/std/tensor/index";

function residualNormInf(a: CsrMatrix, x: f64*, b: f64*, tmp: f64*): f64 {
  spmv(a, x, tmp);
  let maxErr: f64 = 0.0;
  unsafe {
    for (let i: isize = 0; i < a.rows; i += 1) {
      let e: f64 = abs(tmp[i] - b[i]);
      if (e > maxErr) maxErr = e;
    }
  }
  return maxErr;
}

function residualNormL2(a: CsrMatrix, x: f64*, b: f64*, tmp: f64*): f64 {
  spmv(a, x, tmp);
  let sumSq: f64 = 0.0;
  unsafe {
    for (let i: isize = 0; i < a.rows; i += 1) {
      let d: f64 = tmp[i] - b[i];
      sumSq += d * d;
    }
  }
  return sqrt(sumSq);
}

// (a) TensorGraph fused 2-layer MLP forward + backward gradients vs central finite difference.
export function test_tensorgraph_fused_mlp_ad(): i32 {
  arenaInit(32);

  // 2-layer MLP with broadcast bias & fused add+relu + tanh + MSE loss:
  //   X:  (2, 3)  offset 0   (6)
  //   W1: (3, 4)  offset 6   (12)
  //   b1: (1, 4)  offset 18  (4)
  //   W2: (4, 2)  offset 22  (8)
  //   b2: (1, 2)  offset 30  (2)
  //   Y:  (2, 2)  offset 32  (4)
  //   Total inputs: 36
  let g = tgNew(64);
  let xN = tgInputShape(g, 0, 2, 3);
  let w1N = tgInputShape(g, 6, 3, 4);
  let b1N = tgInputShape(g, 18, 1, 4);
  let w2N = tgInputShape(g, 22, 4, 2);
  let b2N = tgInputShape(g, 30, 1, 2);
  let yN = tgInputShape(g, 32, 2, 2);

  let z1 = tgAdd(g, tgMatmul(g, xN, w1N), b1N);
  let h1 = tgRelu(g, z1); // Fuses with tgAdd -> TF_OP_ADD_RELU!
  let z2 = tgAdd(g, tgMatmul(g, h1, w2N), b2N);
  let a2 = tgTanh(g, z2);
  let diff = tgSub(g, a2, yN);
  let sq = tgMul(g, diff, diff);
  let loss = tgSum(g, sq);
  tgSetOutput(g, loss);

  let plan = tfCompile(g);
  // Operator fusion must reduce instruction count (add + relu -> single TF_OP_ADD_RELU).
  if (tfInstCount(plan) >= tgNodeCount(g)) return 1;
  let sawAddRelu: bool = false;
  unsafe {
    for (let i: i32 = 0; i < plan.instCount; i += 1) {
      if (plan.opPtr[i] == TF_OP_ADD_RELU) sawAddRelu = true;
    }
  }
  if (!sawAddRelu) return 2;
  if (tfScratchSlots(plan) <= 0) return 3;

  let nParams: i32 = 36;
  unsafe {
    let theta = alloc((nParams as usize) * 8) as f64*;
    let gradUnfused = alloc((nParams as usize) * 8) as f64*;
    let gradFused = alloc((nParams as usize) * 8) as f64*;
    let outUnfused = alloc(8) as f64*;
    let outFused = alloc(8) as f64*;
    let outPlus = alloc(8) as f64*;
    let outMinus = alloc(8) as f64*;

    // Chosen so every pre-activation z1 is comfortably away from 0 (no ReLU kink).
    let xVals: f64 = 0.0;
    let init = alloc((nParams as usize) * 8) as f64*;
    // X (0..5)
    init[0] = 0.5;
    init[1] = -0.3;
    init[2] = 0.8;
    init[3] = -0.6;
    init[4] = 0.7;
    init[5] = 0.4;
    // W1 (6..17)
    init[6] = 0.4;
    init[7] = -0.5;
    init[8] = 0.6;
    init[9] = 0.3;
    init[10] = -0.7;
    init[11] = 0.8;
    init[12] = -0.2;
    init[13] = 0.5;
    init[14] = 0.9;
    init[15] = 0.3;
    init[16] = 0.7;
    init[17] = -0.4;
    // b1 (18..21)
    init[18] = 0.55;
    init[19] = -0.35;
    init[20] = 0.45;
    init[21] = 0.65;
    // W2 (22..29)
    init[22] = 0.45;
    init[23] = -0.6;
    init[24] = -0.3;
    init[25] = 0.5;
    init[26] = 0.7;
    init[27] = 0.25;
    init[28] = -0.55;
    init[29] = 0.4;
    // b2 (30..31)
    init[30] = 0.15;
    init[31] = -0.25;
    // Y target (32..35)
    init[32] = 0.8;
    init[33] = -0.5;
    init[34] = -0.4;
    init[35] = 0.9;
    for (let i: i32 = 0; i < nParams; i += 1) theta[i] = init[i];

    // Verify forward parity between unfused graph and fused TransformPlan.
    if (tgEvalTape(g, theta, outUnfused) != 0) return 4;
    if (tfRun(plan, theta, outFused) != 0) return 5;
    if (abs(outUnfused[0] - outFused[0]) > 1e-12) return 6;

    // Verify backward parity between unfused tgGrad and fused tfRunGrad.
    if (tgGrad(g, theta, gradUnfused) != 0) return 7;
    if (tfRunGrad(plan, theta, gradFused) != 0) return 8;

    let eps: f64 = 1e-6;
    let maxErrFused: f64 = 0.0;
    let maxErrUnfused: f64 = 0.0;
    for (let i: i32 = 0; i < nParams; i += 1) {
      let orig: f64 = theta[i];
      theta[i] = orig + eps;
      tfRun(plan, theta, outPlus);
      theta[i] = orig - eps;
      tfRun(plan, theta, outMinus);
      theta[i] = orig;

      let fd: f64 = (outPlus[0] - outMinus[0]) / (2.0 * eps);
      let errF: f64 = abs(gradFused[i] - fd);
      let errU: f64 = abs(gradUnfused[i] - fd);
      if (errF > maxErrFused) maxErrFused = errF;
      if (errU > maxErrUnfused) maxErrUnfused = errU;
      xVals = errF;
    }
    if (maxErrFused >= 1e-6) return 9;
    if (maxErrUnfused >= 1e-6) return 10;

    // Verify scalar FMA fusion (a * b + c) & forward-mode JVP parity.
    let gf = tgNew(16);
    let fa = tgInput(gf, 0);
    let fb = tgInput(gf, 1);
    let fc = tgInput(gf, 2);
    let fm = tgMul(gf, fa, fb);
    let fadd = tgAdd(gf, fm, fc);
    tgSetOutput(gf, fadd);
    let fplan = tfCompile(gf);
    let sawFma: bool = false;
    for (let i: i32 = 0; i < fplan.instCount; i += 1) {
      if (fplan.opPtr[i] == TF_OP_FMA) sawFma = true;
    }
    if (!sawFma) return 11;

    let fin = alloc(24) as f64*;
    let ftan = alloc(24) as f64*;
    let fout = alloc(8) as f64*;
    let fder = alloc(8) as f64*;
    let fgrd = alloc(24) as f64*;
    fin[0] = 3.0;
    fin[1] = 4.0;
    fin[2] = -2.5;
    ftan[0] = 1.0;
    ftan[1] = 0.0;
    ftan[2] = 0.0;
    tfRun(fplan, fin, fout);
    if (abs(fout[0] - 9.5) > 1e-12) return 12;
    tfRunGrad(fplan, fin, fgrd);
    if (abs(fgrd[0] - 4.0) > 1e-12 || abs(fgrd[1] - 3.0) > 1e-12 || abs(fgrd[2] - 1.0) > 1e-12) {
      return 13;
    }
    tfJvp(gf, fin, ftan, fout, fder);
    if (abs(fder[0] - 4.0) > 1e-12) return 14;
    if (xVals < 0.0) return 15;
  }

  return 0;
}

// (b) f32/f64 broadcast, matmul, conv & vmap/tiling/transpose correctness.
export function test_tensors_broadcast_conv_vmap_tiling(): i32 {
  arenaInit(32);

  // --- f64 broadcasting: (2, 3) + (1, 3) * scalar(2.0) ---
  let a64 = tensor2D(2, 3);
  let b64 = tensor2D(1, 3);
  tensorSet2(a64, 0, 0, 1.0);
  tensorSet2(a64, 0, 1, 2.0);
  tensorSet2(a64, 0, 2, 3.0);
  tensorSet2(a64, 1, 0, 4.0);
  tensorSet2(a64, 1, 1, 5.0);
  tensorSet2(a64, 1, 2, 6.0);
  tensorSet2(b64, 0, 0, 10.0);
  tensorSet2(b64, 0, 1, 20.0);
  tensorSet2(b64, 0, 2, 30.0);

  let s64 = tensorBroadcast(2, 1, 1, 1, 1, 2.0);
  let sum64 = tensorAdd(a64, tensorMul(b64, s64));
  if (abs(tensorGet2(sum64, 0, 0) - 21.0) > 1e-12) return 1;
  if (abs(tensorGet2(sum64, 1, 2) - 66.0) > 1e-12) return 2;
  if (abs(tensorSum(sum64) - 261.0) > 1e-12) return 3;

  // --- f64 matmul + tiled matmul + transpose + tiled transpose ---
  let m64 = tensor2D(5, 7);
  let n64 = tensor2D(7, 4);
  for (let r: i32 = 0; r < 5; r += 1) {
    for (let c: i32 = 0; c < 7; c += 1) {
      tensorSet2(m64, r, c, ((r * 3 + c * 2 - 5) as f64) * 0.25);
    }
  }
  for (let r: i32 = 0; r < 7; r += 1) {
    for (let c: i32 = 0; c < 4; c += 1) {
      tensorSet2(n64, r, c, ((r - c * 2 + 4) as f64) * 0.5);
    }
  }
  let cRef = tensorMatmul(m64, n64);
  let cTiled = tensorMatmulTiled(m64, n64, 3); // non-divisible tile size 3!
  for (let r: i32 = 0; r < 5; r += 1) {
    for (let c: i32 = 0; c < 4; c += 1) {
      if (abs(tensorGet2(cRef, r, c) - tensorGet2(cTiled, r, c)) > 1e-12) return 4;
    }
  }
  let tView = tensorTranspose2D(m64);
  let tTiled = tensorTransposeTiled(m64, 3);
  for (let r: i32 = 0; r < 7; r += 1) {
    for (let c: i32 = 0; c < 5; c += 1) {
      if (abs(tensorGet2(tView, r, c) - tensorGet2(tTiled, r, c)) > 1e-12) return 5;
    }
  }
  // tile2D -> untile2D roundtrip with non-divisible shape (5, 7) -> (2, 3, 3, 3) -> (5, 7)
  let packed = tensorTile2D(m64, 3, 3);
  if (packed.s0 != 2 || packed.s1 != 3 || packed.s2 != 3 || packed.s3 != 3) return 6;
  if (abs(tensorGet4(packed, 1, 2, 1, 0) - tensorGet2(m64, 4, 6)) > 1e-12) return 7;
  let unpacked = tensorUntile2D(packed, 5, 7);
  for (let r: i32 = 0; r < 5; r += 1) {
    for (let c: i32 = 0; c < 7; c += 1) {
      if (abs(tensorGet2(unpacked, r, c) - tensorGet2(m64, r, c)) > 1e-12) return 8;
    }
  }

  // --- f64 conv1D & conv2D ---
  let x1 = tensor1D(5);
  let k1 = tensor1D(3);
  for (let i: i32 = 0; i < 5; i += 1) tensorSet1(x1, i, (i + 1) as f64); // [1,2,3,4,5]
  tensorSet1(k1, 0, 1.0);
  tensorSet1(k1, 1, 0.0);
  tensorSet1(k1, 2, -1.0);
  let c1 = tensorConv1D(x1, k1, 1, 0); // [-2, -2, -2]
  if (c1.s0 != 3 || abs(tensorGet1(c1, 0) - (-2.0)) > 1e-12 || abs(tensorGet1(c1, 2) - (-2.0)) > 1e-12) {
    return 9;
  }
  let c1Pad = tensorConv1D(x1, k1, 1, 1); // [0-2=-2, 1-3=-2, 2-4=-2, 3-5=-2, 4-0=4]
  if (c1Pad.s0 != 5 || abs(tensorGet1(c1Pad, 4) - 4.0) > 1e-12) return 24;
  let vec = tensor2D(4, 4);
  let k2 = tensor2D(2, 2);
  for (let r: i32 = 0; r < 4; r += 1) {
    for (let c: i32 = 0; c < 4; c += 1) {
      tensorSet2(vec, r, c, (r * 4 + c + 1) as f64);
    }
  }
  tensorSet2(k2, 0, 0, 1.0);
  tensorSet2(k2, 0, 1, 0.0);
  tensorSet2(k2, 1, 0, 0.0);
  tensorSet2(k2, 1, 1, 1.0);
  let convOut = tensorConv2D(vec, k2, 1, 1, 0, 0);
  // (0,0): 1+6=7, (0,1): 2+7=9, (2,2): 11+16=27
  if (convOut.s0 != 3 || convOut.s1 != 3) return 10;
  if (abs(tensorGet2(convOut, 0, 0) - 7.0) > 1e-12) return 11;
  if (abs(tensorGet2(convOut, 0, 1) - 9.0) > 1e-12) return 12;
  if (abs(tensorGet2(convOut, 2, 2) - 27.0) > 1e-12) return 13;

  // --- f32 broadcast, matmul, tiled matmul, transpose, conv1D, conv2D ---
  let a32 = tf322D(2, 3);
  let b32 = tf322D(1, 3);
  for (let c: i32 = 0; c < 3; c += 1) {
    tf32Set2(a32, 0, c, (c + 1) as f32);
    tf32Set2(a32, 1, c, (c + 4) as f32);
    tf32Set2(b32, 0, c, 10.0f32);
  }
  let s32 = tf32Add(a32, b32);
  if (abs((tf32Get2(s32, 0, 0) - 11.0f32) as f64) > 1e-5) return 14;
  if (abs((tf32Sum(s32) - 81.0f32) as f64) > 1e-4) return 15;

  let m32 = tf322D(5, 6);
  let n32 = tf322D(6, 4);
  for (let r: i32 = 0; r < 5; r += 1) {
    for (let c: i32 = 0; c < 6; c += 1) tf32Set2(m32, r, c, ((r + c) as f32) * 0.5f32);
  }
  for (let r: i32 = 0; r < 6; r += 1) {
    for (let c: i32 = 0; c < 4; c += 1) tf32Set2(n32, r, c, ((r - c + 2) as f32) * 0.25f32);
  }
  let c32Ref = tf32Matmul(m32, n32);
  let c32Tiled = tf32MatmulTiled(m32, n32, 3);
  for (let r: i32 = 0; r < 5; r += 1) {
    for (let c: i32 = 0; c < 4; c += 1) {
      if (abs((tf32Get2(c32Ref, r, c) - tf32Get2(c32Tiled, r, c)) as f64) > 1e-5) return 16;
    }
  }
  let t32View = tf32Transpose2D(m32);
  let t32Tiled = tf32TransposeTiled(m32, 2);
  for (let r: i32 = 0; r < 6; r += 1) {
    for (let c: i32 = 0; c < 5; c += 1) {
      if (abs((tf32Get2(t32View, r, c) - tf32Get2(t32Tiled, r, c)) as f64) > 1e-6) return 17;
    }
  }
  let x1_32 = tf321D(5);
  let k1_32 = tf321D(3);
  for (let i: i32 = 0; i < 5; i += 1) tf32Set1(x1_32, i, (i + 1) as f32);
  tf32Set1(k1_32, 0, 1.0f32);
  tf32Set1(k1_32, 1, 0.0f32);
  tf32Set1(k1_32, 2, -1.0f32);
  let c1_32 = tf32Conv1D(x1_32, k1_32, 1, 0);
  if (c1_32.s0 != 3 || abs((tf32Get1(c1_32, 1) - (-2.0f32)) as f64) > 1e-5) return 18;

  let v32 = tf322D(4, 4);
  let k32 = tf322D(2, 2);
  for (let r: i32 = 0; r < 4; r += 1) {
    for (let c: i32 = 0; c < 4; c += 1) tf32Set2(v32, r, c, (r * 4 + c + 1) as f32);
  }
  tf32Set2(k32, 0, 0, 1.0f32);
  tf32Set2(k32, 0, 1, 0.0f32);
  tf32Set2(k32, 1, 0, 0.0f32);
  tf32Set2(k32, 1, 1, 1.0f32);
  let c2_32 = tf32Conv2D(v32, k32, 1, 1, 0, 0);
  if (abs((tf32Get2(c2_32, 2, 2) - 27.0f32) as f64) > 1e-5) return 19;

  // --- vmap over TensorGraph and fused TransformPlan ---
  let vg = tgNew(16);
  let vx = tgInput(vg, 0);
  let vy = tgInput(vg, 1);
  let vc = tgConst(vg, 3.0);
  tgSetOutput(vg, tgAdd(vg, tgMul(vg, vx, vc), vy)); // 3*x + y
  let vplan = tfCompile(vg);
  unsafe {
    let batchIn = alloc(4 * 2 * 8) as f64*;
    let batchOutA = alloc(4 * 8) as f64*;
    let batchOutB = alloc(4 * 8) as f64*;
    for (let b: i32 = 0; b < 4; b += 1) {
      batchIn[b * 2] = (b + 1) as f64;
      batchIn[b * 2 + 1] = -(b as f64);
    }
    if (tfVmap(vg, 4, batchIn, batchOutA) != 0) return 20;
    if (tfVmapPlan(vplan, 4, batchIn, batchOutB) != 0) return 21;
    for (let b: i32 = 0; b < 4; b += 1) {
      let expected: f64 = 3.0 * ((b + 1) as f64) - (b as f64);
      if (abs(batchOutA[b] - expected) > 1e-12) return 22;
      if (abs(batchOutB[b] - expected) > 1e-12) return 23;
    }
  }

  return 0;
}

// (c) Sparse LU direct solve A*x = b (||Ax-b|| < 1e-12).
export function test_sparse_lu_direct_solve(): i32 {
  arenaInit(32);

  let n: isize = 24;
  let builder = new CooBuilder(n, n);
  for (let i: isize = 0; i < n; i += 1) {
    // Non-symmetric, diagonally varied matrix requiring pivoting at row 0/1.
    if (i == 0) {
      builder.add(0, 0, 1e-6); // tiny diagonal triggers partial pivoting!
      builder.add(0, 1, 3.5);
    } else {
      builder.add(i, i, 4.0 + ((i % 5) as f64) * 0.7);
    }
    if (i > 0) builder.add(i, i - 1, -1.8);
    if (i + 1 < n) builder.add(i, i + 1, 0.9);
    if (i + 4 < n) builder.add(i, i + 4, -0.35);
    if (i >= 4) builder.add(i, i - 4, 0.25);
  }
  let a = builder.toCsr();

  unsafe {
    let xTrue = alloc((n as usize) * 8) as f64*;
    let b = alloc((n as usize) * 8) as f64*;
    let x = alloc((n as usize) * 8) as f64*;
    let tmp = alloc((n as usize) * 8) as f64*;
    for (let i: isize = 0; i < n; i += 1) {
      xTrue[i] = ((i as f64) - 10.0) * 0.125 + 1.0;
    }
    csrMatVec(a, xTrue, b);

    // 1. One-shot CSR Sparse LU solve.
    if (!sparseLuSolveCsr(a, b, x)) return 1;
    let res1: f64 = residualNormL2(a, x, b, tmp);
    if (res1 >= 1e-12) return 2;

    // 2. CSR -> CSC roundtrip + CSC Sparse LU solve.
    let aCsc = csrToCsc(a);
    let aBack = cscToCsr(aCsc);
    if (aBack.nnz != a.nnz) return 3;
    for (let i: isize = 0; i < n; i += 1) x[i] = 0.0;
    if (!sparseLuSolveCsc(aCsc, b, x)) return 4;
    let res2: f64 = residualNormL2(a, x, b, tmp);
    if (res2 >= 1e-12) return 5;

    // 3. Symbolic + Numeric + Refactorization on modified diagonal values.
    let sym = sparseLuSymbolic(a);
    let factor = sparseLuFactorCsr(a, sym);
    if (!factor.valid) return 6;
    if (!sparseLuSolve(factor, b, x)) return 7;
    if (residualNormL2(a, x, b, tmp) >= 1e-12) return 8;

    let b2 = new CooBuilder(n, n);
    for (let i: isize = 0; i < n; i += 1) {
      if (i == 0) {
        b2.add(0, 0, 2.5);
        b2.add(0, 1, 1.5);
      } else {
        b2.add(i, i, 5.2 + ((i % 3) as f64) * 0.4);
      }
      if (i > 0) b2.add(i, i - 1, -1.2);
      if (i + 1 < n) b2.add(i, i + 1, 0.7);
      if (i + 4 < n) b2.add(i, i + 4, -0.2);
      if (i >= 4) b2.add(i, i - 4, 0.15);
    }
    let a2 = b2.toCsr();
    csrMatVec(a2, xTrue, b);
    if (!sparseLuRefactorCsr(a2, factor)) return 9;
    if (!sparseLuSolve(factor, b, x)) return 10;
    if (residualNormL2(a2, x, b, tmp) >= 1e-12) return 11;

    // 4. Symmetric LDL^T solve on SPD tridiagonal system.
    let bSym = new CooBuilder(12, 12);
    for (let i: isize = 0; i < 12; i += 1) {
      bSym.add(i, i, 4.0);
      if (i > 0) bSym.add(i, i - 1, -1.0);
      if (i + 1 < 12) bSym.add(i, i + 1, -1.0);
    }
    let aSym = bSym.toCsr();
    csrMatVec(aSym, xTrue, b);
    if (!sparseLuSolveLdltCsr(aSym, b, x)) return 12;
    if (residualNormL2(aSym, x, b, tmp) >= 1e-12) return 13;
  }

  return 0;
}

// (d) CG & GMRES(m) & PBiCGSTAB convergence on SPD and non-symmetric sparse systems (||Ax-b|| < 1e-10).
export function test_krylov_cg_and_gmres(): i32 {
  arenaInit(32);

  // 1. 2D 5-point Poisson SPD system (grid 5x5 -> n = 25).
  let gSize: isize = 5;
  let nSpd: isize = gSize * gSize;
  let bSpd = new CooBuilder(nSpd, nSpd);
  for (let r: isize = 0; r < gSize; r += 1) {
    for (let c: isize = 0; c < gSize; c += 1) {
      let id: isize = r * gSize + c;
      bSpd.add(id, id, 4.5 + ((id % 4) as f64) * 1.5);
      if (r > 0) bSpd.add(id, id - gSize, -1.0);
      if (r + 1 < gSize) bSpd.add(id, id + gSize, -1.0);
      if (c > 0) bSpd.add(id, id - 1, -1.0);
      if (c + 1 < gSize) bSpd.add(id, id + 1, -1.0);
    }
  }
  let aSpd = bSpd.toCsr();

  // 2. Non-symmetric convection-diffusion CSR system (n = 25).
  let bNs = new CooBuilder(nSpd, nSpd);
  for (let r: isize = 0; r < gSize; r += 1) {
    for (let c: isize = 0; c < gSize; c += 1) {
      let id: isize = r * gSize + c;
      bNs.add(id, id, 5.5);
      if (r > 0) bNs.add(id, id - gSize, -1.5);
      if (r + 1 < gSize) bNs.add(id, id + gSize, -0.5);
      if (c > 0) bNs.add(id, id - 1, -1.8);
      if (c + 1 < gSize) bNs.add(id, id + 1, -0.4);
    }
  }
  let aNs = bNs.toCsr();

  unsafe {
    let xTrue = alloc((nSpd as usize) * 8) as f64*;
    let b = alloc((nSpd as usize) * 8) as f64*;
    let x = alloc((nSpd as usize) * 8) as f64*;
    let tmp = alloc((nSpd as usize) * 8) as f64*;
    for (let i: isize = 0; i < nSpd; i += 1) {
      xTrue[i] = 1.0 + ((i % 7) as f64) * 0.25;
    }

    // PCG on SPD with None, Jacobi, and ILU(0) preconditioners.
    csrMatVec(aSpd, xTrue, b);

    for (let i: isize = 0; i < nSpd; i += 1) x[i] = 0.0;
    let rCgNone = solvePcg(aSpd, b, x, PRECOND_NONE, 1e-12, 200);
    if (!rCgNone.converged || residualNormL2(aSpd, x, b, tmp) >= 1e-10) return 1;

    for (let i: isize = 0; i < nSpd; i += 1) x[i] = 0.0;
    let rCgJac = solvePcg(aSpd, b, x, PRECOND_JACOBI, 1e-12, 200);
    if (!rCgJac.converged || residualNormL2(aSpd, x, b, tmp) >= 1e-10) return 2;

    for (let i: isize = 0; i < nSpd; i += 1) x[i] = 0.0;
    let rCgIlu = solvePcg(aSpd, b, x, PRECOND_ILU0, 1e-12, 200);
    if (!rCgIlu.converged || residualNormL2(aSpd, x, b, tmp) >= 1e-10) return 3;
    // ILU(0) should converge strictly faster than unpreconditioned CG.
    if (rCgIlu.iters >= rCgNone.iters) return 4;

    // GMRES(m) on SPD and non-symmetric with None, Jacobi, and ILU(0).
    csrMatVec(aNs, xTrue, b);

    for (let i: isize = 0; i < nSpd; i += 1) x[i] = 0.0;
    let rGmNone = solveGmres(aNs, b, x, 10, PRECOND_NONE, 1e-12, 200);
    if (!rGmNone.converged || residualNormL2(aNs, x, b, tmp) >= 1e-10) return 5;

    for (let i: isize = 0; i < nSpd; i += 1) x[i] = 0.0;
    let rGmJac = solveGmres(aNs, b, x, 10, PRECOND_JACOBI, 1e-12, 200);
    if (!rGmJac.converged || residualNormL2(aNs, x, b, tmp) >= 1e-10) return 6;

    for (let i: isize = 0; i < nSpd; i += 1) x[i] = 0.0;
    let rGmIlu = solveGmres(aNs, b, x, 10, PRECOND_ILU0, 1e-12, 200);
    if (!rGmIlu.converged || residualNormL2(aNs, x, b, tmp) >= 1e-10) return 7;

    // Convenience raw gmresSolveCsr wrapper.
    for (let i: isize = 0; i < nSpd; i += 1) x[i] = 0.0;
    let rawIters: i32 = gmresSolveCsr(nSpd as i32, aNs.rowPtr, aNs.colIdx, aNs.values, b, x, 10, 200, 1e-12);
    if (rawIters < 0 || residualNormInf(aNs, x, b, tmp) >= 1e-10) return 8;

    // Preconditioned BiCGSTAB with ILU(0) on non-symmetric system.
    for (let i: isize = 0; i < nSpd; i += 1) x[i] = 0.0;
    let rBiIlu = solvePBiCgStab(aNs, b, x, PRECOND_ILU0, 1e-12, 200);
    if (!rBiIlu.converged || residualNormL2(aNs, x, b, tmp) >= 1e-10) return 9;
  }

  return 0;
}

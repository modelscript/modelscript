// SPDX-License-Identifier: AGPL-3.0-or-later
// Comprehensive numerical test suite for `@modelscript/std/nn` and `@modelscript/std/ml`.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { abs, absF32, exp, log, sqrt } from "@modelscript/std/core/math";
import { Rng } from "@modelscript/std/math/random";
import { tf32WrapPtr } from "@modelscript/std/tensor/tensor-f32";
import {
  adamWStepF32,
  applyRopeF32,
  bceWithLogitsLossF32,
  clipGradNormF32,
  conv2dBackwardF32,
  conv2dForwardF32,
  cosineAnnealingLr,
  crossEntropyLossF32,
  datasetF32New,
  datasetF32NextBatch,
  datasetF32Reset,
  dropoutForwardF32,
  embeddingBackwardF32,
  embeddingForwardF32,
  geluF32,
  gqaAttentionDecodeF32,
  huberLossF32,
  initKaimingNormalF32,
  initXavierUniformF32,
  kvCacheAppendF32,
  kvCacheNew,
  layerNormBackwardF32,
  layerNormForwardF32,
  leakyReluF32,
  linearBackwardF32,
  linearForwardF32,
  linearLayerBackward,
  linearLayerForward,
  linearLayerNew,
  linearLayerStepAdamW,
  linearLayerZeroGrad,
  logSoftmaxRowsF32,
  maeLossF32,
  maxPool2dForwardF32,
  mseLossF32,
  reluBackwardF32,
  reluF32,
  rmsNormBackwardF32,
  rmsNormForwardF32,
  sampleGreedyF32,
  sampleTopKTopPF32,
  scaledDotProductAttentionBackwardF32,
  scaledDotProductAttentionF32,
  sgdStepF32,
  shuffleI32,
  sigmoidBackwardF32,
  sigmoidF32,
  sigmoidLayerF32,
  siluF32,
  softmaxRowsF32,
  swigluForwardF32,
  tanhBackwardF32,
  tanhLayerF32,
  tiledOnlineSoftmaxAttentionF32,
  zeroGradF32,
} from "@modelscript/std/nn/index";
import {
  DecisionStump,
  DecisionTree,
  accuracyI32,
  accuracyLogitsF32,
  accuracyTensorLogitsF32,
  argmaxF32,
  binaryF1ScoreI32,
  confusionMatrixAdd,
  decisionStumpFitF64,
  decisionStumpPredict,
  decisionTreeFitF64,
  decisionTreePredict,
  kmeansFitF64,
  knnPredictClassF64,
  linearPredictF64,
  logisticFitF64,
  minMaxScalerFitF32,
  minMaxScalerTransformF32,
  oneHotEncodeF32,
  pcaFitTransformF64,
  r2ScoreF64,
  ridgeFitF64,
  standardScalerFitF32,
  standardScalerTransformF32,
  vocabAddPiece,
  vocabDecode,
  vocabEncodeGreedy,
  vocabNew,
} from "@modelscript/std/ml/index";

function approxF32(a: f32, b: f32, tol: f32): bool {
  return absF32(a - b) <= tol;
}

function approxF64(a: f64, b: f64, tol: f64): bool {
  return abs(a - b) <= tol;
}

export function test_nn_activations_and_softmax(): i32 {
  arenaInit(16);
  unsafe {
    let x = alloc(16) as f32*;
    let out = alloc(16) as f32*;
    let dOut = alloc(16) as f32*;
    let dX = alloc(16) as f32*;
    x[0] = -2.0f32;
    x[1] = -0.5f32;
    x[2] = 0.0f32;
    x[3] = 2.0f32;
    for (let i: i32 = 0; i < 4; i += 1) dOut[i] = 1.5f32;

    reluF32(x, out, 4);
    if (!approxF32(out[0], 0.0f32, 1e-6f32) || !approxF32(out[3], 2.0f32, 1e-6f32)) return 1;
    reluBackwardF32(x, dOut, dX, 4);
    if (!approxF32(dX[0], 0.0f32, 1e-6f32) || !approxF32(dX[3], 1.5f32, 1e-6f32)) return 2;

    leakyReluF32(x, out, 4, 0.1f32);
    if (!approxF32(out[0], -0.2f32, 1e-6f32) || !approxF32(out[3], 2.0f32, 1e-6f32)) return 3;

    // Overflow-safe sigmoid forward & backward
    sigmoidLayerF32(x, out, 4);
    if (!approxF32(out[2], 0.5f32, 1e-6f32)) return 4;
    let s3: f32 = out[3];
    if (!approxF32(s3, (1.0 / (1.0 + exp(-2.0))) as f32, 1e-5f32)) return 5;
    if (!approxF32(sigmoidF32(100.0f32), 1.0f32, 1e-6f32)) return 6;
    if (!approxF32(sigmoidF32(-100.0f32), 0.0f32, 1e-6f32)) return 7;
    sigmoidBackwardF32(out, dOut, dX, 4);
    if (!approxF32(dX[2], 1.5f32 * 0.25f32, 1e-6f32)) return 8;

    // Tanh forward & backward
    tanhLayerF32(x, out, 4);
    if (!approxF32(out[2], 0.0f32, 1e-6f32)) return 9;
    tanhBackwardF32(out, dOut, dX, 4);
    if (!approxF32(dX[2], 1.5f32, 1e-6f32)) return 10;

    // SiLU & GELU
    siluF32(x, out, 4);
    if (!approxF32(out[2], 0.0f32, 1e-6f32)) return 11;
    if (!approxF32(out[3], 2.0f32 * s3, 1e-5f32)) return 12;
    geluF32(x, out, 4);
    if (!approxF32(out[2], 0.0f32, 1e-6f32)) return 13;
    if (out[3] < 1.9f32 || out[3] > 2.0f32) return 14;
    if (out[0] < -0.1f32 || out[0] > 0.0f32) return 15;

    // Numerically stable row-wise softmax & log-softmax with huge shift (+1000)
    let smIn = alloc(24) as f32*;
    let smOut = alloc(24) as f32*;
    let lsmOut = alloc(24) as f32*;
    smIn[0] = 1000.0f32;
    smIn[1] = 1001.0f32;
    smIn[2] = 1002.0f32;
    smIn[3] = 0.0f32;
    smIn[4] = 0.0f32;
    smIn[5] = 0.0f32;

    softmaxRowsF32(smIn, smOut, 2, 3);
    let r0Sum: f32 = smOut[0] + smOut[1] + smOut[2];
    if (!approxF32(r0Sum, 1.0f32, 1e-5f32)) return 16;
    if (!approxF32(smOut[3], 1.0f32 / 3.0f32, 1e-5f32)) return 17;
    if (!(smOut[2] > smOut[1] && smOut[1] > smOut[0])) return 18;

    logSoftmaxRowsF32(smIn, lsmOut, 2, 3);
    for (let i: i32 = 0; i < 6; i += 1) {
      if (!approxF32(exp(lsmOut[i] as f64) as f32, smOut[i], 1e-5f32)) return 19;
    }
  }
  return 0;
}

export function test_nn_layers_linear_norm_attn(): i32 {
  arenaInit(16);
  unsafe {
    // 1. Linear forward + backward verified vs central finite difference
    let batch: i32 = 2;
    let inDim: i32 = 3;
    let outDim: i32 = 2;
    let x = alloc(24) as f32*;
    let w = alloc(24) as f32*;
    let b = alloc(8) as f32*;
    let y = alloc(16) as f32*;
    let yP = alloc(16) as f32*;
    let yM = alloc(16) as f32*;
    let dY = alloc(16) as f32*;
    let dX = alloc(24) as f32*;
    let dW = alloc(24) as f32*;
    let dB = alloc(8) as f32*;

    x[0] = 0.5f32; x[1] = -1.2f32; x[2] = 0.8f32;
    x[3] = 1.1f32; x[4] = 0.3f32; x[5] = -0.7f32;
    w[0] = 0.4f32; w[1] = -0.2f32; w[2] = 0.9f32;
    w[3] = -0.5f32; w[4] = 0.7f32; w[5] = 0.1f32;
    b[0] = 0.25f32; b[1] = -0.15f32;
    dY[0] = 1.0f32; dY[1] = -0.5f32;
    dY[2] = 0.3f32; dY[3] = 0.8f32;

    linearForwardF32(x, w, b, y, batch, inDim, outDim);
    // Row 0, col 0: 0.5*0.4 + (-1.2)*(-0.2) + 0.8*0.9 + 0.25 = 0.2 + 0.24 + 0.72 + 0.25 = 1.41
    if (!approxF32(y[0], 1.41f32, 1e-5f32)) return 1;

    zeroGradF32(dW, 6);
    zeroGradF32(dB, 2);
    linearBackwardF32(x, w, dY, dX, dW, dB, batch, inDim, outDim);

    let eps: f32 = 1.0e-3 as f32;
    for (let i: i32 = 0; i < 6; i += 1) {
      let orig: f32 = w[i];
      w[i] = orig + eps;
      linearForwardF32(x, w, b, yP, batch, inDim, outDim);
      w[i] = orig - eps;
      linearForwardF32(x, w, b, yM, batch, inDim, outDim);
      w[i] = orig;
      let fd: f32 = 0.0f32;
      for (let j: i32 = 0; j < 4; j += 1) fd += dY[j] * (yP[j] - yM[j]);
      fd = fd / (2.0f32 * eps);
      if (!approxF32(dW[i], fd, 1e-3f32)) return 2;
    }
    for (let i: i32 = 0; i < 6; i += 1) {
      let orig: f32 = x[i];
      x[i] = orig + eps;
      linearForwardF32(x, w, b, yP, batch, inDim, outDim);
      x[i] = orig - eps;
      linearForwardF32(x, w, b, yM, batch, inDim, outDim);
      x[i] = orig;
      let fd: f32 = 0.0f32;
      for (let j: i32 = 0; j < 4; j += 1) fd += dY[j] * (yP[j] - yM[j]);
      fd = fd / (2.0f32 * eps);
      if (!approxF32(dX[i], fd, 1e-3f32)) return 3;
    }
    if (!approxF32(dB[0], 1.3f32, 1e-5f32) || !approxF32(dB[1], 0.3f32, 1e-5f32)) return 4;

    // 2. LayerNorm & RMSNorm forward + backward
    let lx = alloc(32) as f32*;
    let gamma = alloc(16) as f32*;
    let beta = alloc(16) as f32*;
    let lOut = alloc(32) as f32*;
    let lDx = alloc(32) as f32*;
    let lDg = alloc(16) as f32*;
    let lDb = alloc(16) as f32*;
    let lDy = alloc(32) as f32*;
    lx[0] = 1.0f32; lx[1] = 2.0f32; lx[2] = 3.0f32; lx[3] = 4.0f32;
    lx[4] = -2.0f32; lx[5] = 0.0f32; lx[6] = 2.0f32; lx[7] = 4.0f32;
    for (let i: i32 = 0; i < 4; i += 1) { gamma[i] = 1.0f32; beta[i] = 0.0f32; }
    for (let i: i32 = 0; i < 8; i += 1) lDy[i] = ((i + 1) as f32) * 0.2f32;

    layerNormForwardF32(lx, gamma, beta, lOut, 2, 4, 1.0e-5 as f32);
    let m0: f32 = (lOut[0] + lOut[1] + lOut[2] + lOut[3]) * 0.25f32;
    let v0: f32 = (lOut[0] * lOut[0] + lOut[1] * lOut[1] + lOut[2] * lOut[2] + lOut[3] * lOut[3]) * 0.25f32;
    if (!approxF32(m0, 0.0f32, 1e-5f32) || !approxF32(v0, 1.0f32, 1e-4f32)) return 5;
    zeroGradF32(lDg, 4);
    zeroGradF32(lDb, 4);
    layerNormBackwardF32(lx, gamma, lDy, lDx, lDg, lDb, 2, 4, 1.0e-5 as f32);
    // Sum of dX across each normalized row with constant gamma=1 is 0
    if (!approxF32(lDx[0] + lDx[1] + lDx[2] + lDx[3], 0.0f32, 1e-4f32)) return 6;

    rmsNormForwardF32(lx, gamma, lOut, 2, 4, 1.0e-5 as f32);
    let rms0: f32 = sqrt(((lOut[0] * lOut[0] + lOut[1] * lOut[1] + lOut[2] * lOut[2] + lOut[3] * lOut[3]) * 0.25f32) as f64) as f32;
    if (!approxF32(rms0, 1.0f32, 1e-4f32)) return 7;
    zeroGradF32(lDg, 4);
    rmsNormBackwardF32(lx, gamma, lDy, lDx, lDg, 2, 4, 1.0e-5 as f32);
    if (!approxF32(lDg[0], lDy[0] * lOut[0] + lDy[4] * lOut[4], 1e-4f32)) return 8;

    // 3. Embedding forward + backward
    let emb = alloc(24) as f32*;
    let dEmb = alloc(24) as f32*;
    let idx = alloc(12) as i32*;
    let eOut = alloc(24) as f32*;
    for (let i: i32 = 0; i < 6; i += 1) emb[i] = (i + 1) as f32;
    idx[0] = 2; idx[1] = 0; idx[2] = 2;
    embeddingForwardF32(emb, idx, eOut, 3, 2);
    if (!approxF32(eOut[0], 5.0f32, 1e-6f32) || !approxF32(eOut[2], 1.0f32, 1e-6f32)) return 9;
    zeroGradF32(dEmb, 6);
    for (let i: i32 = 0; i < 6; i += 1) eOut[i] = 1.0f32;
    embeddingBackwardF32(eOut, idx, dEmb, 3, 2);
    if (!approxF32(dEmb[4], 2.0f32, 1e-6f32) || !approxF32(dEmb[0], 1.0f32, 1e-6f32)) return 10;

    // 4. Scaled Dot-Product Attention forward + backward (vs FD on Q)
    let q = alloc(24) as f32*;
    let k = alloc(24) as f32*;
    let v = alloc(24) as f32*;
    let aOut = alloc(24) as f32*;
    let aOutP = alloc(24) as f32*;
    let aOutM = alloc(24) as f32*;
    let scores = alloc(36) as f32*;
    let dScores = alloc(36) as f32*;
    let dAOut = alloc(24) as f32*;
    let dQ = alloc(24) as f32*;
    let dK = alloc(24) as f32*;
    let dV = alloc(24) as f32*;
    let qInit: f32 = 0.0f32;
    q[0] = 0.5f32; q[1] = -0.3f32; q[2] = 0.2f32; q[3] = 0.7f32; q[4] = -0.4f32; q[5] = 0.6f32;
    k[0] = 0.1f32; k[1] = 0.8f32; k[2] = -0.6f32; k[3] = 0.4f32; k[4] = 0.9f32; k[5] = -0.2f32;
    v[0] = 1.0f32; v[1] = 2.0f32; v[2] = 3.0f32; v[3] = 4.0f32; v[4] = 5.0f32; v[5] = 6.0f32;
    for (let i: i32 = 0; i < 6; i += 1) dAOut[i] = ((i % 3) - 1) as f32 + 0.5f32;

    scaledDotProductAttentionF32(q, k, v, aOut, scores, 3, 3, 2, 2, false);
    scaledDotProductAttentionBackwardF32(q, k, v, scores, dAOut, dQ, dK, dV, dScores, 3, 3, 2, 2);

    for (let i: i32 = 0; i < 6; i += 1) {
      let orig: f32 = q[i];
      q[i] = orig + eps;
      scaledDotProductAttentionF32(q, k, v, aOutP, dScores, 3, 3, 2, 2, false);
      q[i] = orig - eps;
      scaledDotProductAttentionF32(q, k, v, aOutM, dScores, 3, 3, 2, 2, false);
      q[i] = orig;
      let fd: f32 = 0.0f32;
      for (let j: i32 = 0; j < 6; j += 1) fd += dAOut[j] * (aOutP[j] - aOutM[j]);
      fd = fd / (2.0f32 * eps);
      qInit = fd;
      if (!approxF32(dQ[i], fd, 5e-3f32)) return 11;
    }
    if (qInit == 9999.0f32) return 12;

    // 5. Conv2d forward/backward + MaxPool2d + Dropout
    let cx = alloc(36) as f32*;
    let cw = alloc(16) as f32*;
    let cb = alloc(4) as f32*;
    let cOut = alloc(16) as f32*;
    let cDx = alloc(36) as f32*;
    let cDw = alloc(16) as f32*;
    let cDb = alloc(4) as f32*;
    for (let i: i32 = 0; i < 9; i += 1) cx[i] = (i + 1) as f32;
    cw[0] = 1.0f32; cw[1] = 0.0f32; cw[2] = 0.0f32; cw[3] = 1.0f32;
    cb[0] = 0.5f32;
    conv2dForwardF32(cx, cw, cb, cOut, 1, 3, 3, 1, 2, 2, 1, 0);
    // (0,0): 1 + 5 + 0.5 = 6.5, (1,1): 5 + 9 + 0.5 = 14.5
    if (!approxF32(cOut[0], 6.5f32, 1e-5f32) || !approxF32(cOut[3], 14.5f32, 1e-5f32)) return 13;
    zeroGradF32(cDx, 9);
    zeroGradF32(cDw, 4);
    zeroGradF32(cDb, 1);
    for (let i: i32 = 0; i < 4; i += 1) cOut[i] = 1.0f32;
    conv2dBackwardF32(cx, cw, cOut, cDx, cDw, cDb, 1, 3, 3, 1, 2, 2, 1, 0);
    if (!approxF32(cDb[0], 4.0f32, 1e-5f32) || !approxF32(cDw[0], 1.0f32 + 2.0f32 + 4.0f32 + 5.0f32, 1e-5f32)) return 14;

    let poolIn = alloc(64) as f32*;
    let poolOut = alloc(16) as f32*;
    for (let i: i32 = 0; i < 16; i += 1) poolIn[i] = (i + 1) as f32;
    maxPool2dForwardF32(poolIn, poolOut, 1, 4, 4, 2, 2);
    if (!approxF32(poolOut[0], 6.0f32, 1e-5f32) || !approxF32(poolOut[3], 16.0f32, 1e-5f32)) return 15;

    let rng = Rng.fromSeed(42 as u64);
    let dIn = alloc(64) as f32*;
    let dRes = alloc(64) as f32*;
    let dMask = alloc(16) as u8*;
    for (let i: i32 = 0; i < 16; i += 1) dIn[i] = 1.0f32;
    dropoutForwardF32(rng, dIn, dRes, dMask, 16, 0.5f32, false);
    if (!approxF32(dRes[5], 1.0f32, 1e-6f32)) return 16;
    dropoutForwardF32(rng, dIn, dRes, dMask, 16, 0.5f32, true);
    for (let i: i32 = 0; i < 16; i += 1) {
      let expected: f32 = 2.0f32 if dMask[i] != (0 as u8) else 0.0f32;
      if (!approxF32(dRes[i], expected, 1e-6f32)) return 17;
    }
  }
  return 0;
}

export function test_nn_losses_optim_and_module(): i32 {
  arenaInit(16);
  unsafe {
    let pred = alloc(16) as f32*;
    let tgt = alloc(16) as f32*;
    let grad = alloc(16) as f32*;
    pred[0] = 1.0f32; pred[1] = 2.0f32; pred[2] = 3.0f32; pred[3] = 4.0f32;
    tgt[0] = 1.0f32; tgt[1] = 0.0f32; tgt[2] = 4.0f32; tgt[3] = 2.0f32;

    let mse: f32 = mseLossF32(pred, tgt, grad, 4); // (0+4+1+4)/4 = 2.25
    if (!approxF32(mse, 2.25f32, 1e-5f32)) return 1;
    if (!approxF32(grad[1], 1.0f32, 1e-5f32)) return 2;

    let mae: f32 = maeLossF32(pred, tgt, grad, 4); // (0+2+1+2)/4 = 1.25
    if (!approxF32(mae, 1.25f32, 1e-5f32)) return 3;
    if (!approxF32(grad[0], 0.0f32, 1e-6f32) || !approxF32(grad[1], 0.25f32, 1e-6f32)) return 4;

    let hub: f32 = huberLossF32(pred, tgt, grad, 4, 1.0f32); // (0 + 1.5 + 0.5 + 1.5)/4 = 0.875
    if (!approxF32(hub, 0.875f32, 1e-5f32)) return 5;
    if (!approxF32(grad[1], 0.25f32, 1e-5f32)) return 6;

    // BCE with logits at 0 -> log(2)
    let bceLog = alloc(8) as f32*;
    let bceTgt = alloc(8) as f32*;
    let bceGrad = alloc(8) as f32*;
    bceLog[0] = 0.0f32; bceLog[1] = 0.0f32;
    bceTgt[0] = 1.0f32; bceTgt[1] = 0.0f32;
    let bce: f32 = bceWithLogitsLossF32(bceLog, bceTgt, bceGrad, 2);
    if (!approxF32(bce, log(2.0) as f32, 1e-5f32)) return 7;
    if (!approxF32(bceGrad[0], -0.25f32, 1e-5f32) || !approxF32(bceGrad[1], 0.25f32, 1e-5f32)) return 8;

    // Cross-entropy with uniform logits -> log(3)
    let ceLog = alloc(24) as f32*;
    let ceTgt = alloc(8) as i32*;
    let ceProbs = alloc(24) as f32*;
    let ceGrad = alloc(24) as f32*;
    for (let i: i32 = 0; i < 6; i += 1) ceLog[i] = 1.0f32;
    ceTgt[0] = 1; ceTgt[1] = 2;
    let ce: f32 = crossEntropyLossF32(ceLog, ceTgt, ceProbs, ceGrad, 2, 3);
    if (!approxF32(ce, log(3.0) as f32, 1e-5f32)) return 9;
    if (!approxF32(ceGrad[1], ((1.0f32 / 3.0f32) - 1.0f32) * 0.5f32, 1e-5f32)) return 10;

    // Optimizers & schedulers
    let p = alloc(8) as f32*;
    let g = alloc(8) as f32*;
    let v = alloc(8) as f32*;
    p[0] = 5.0f32; p[1] = -5.0f32;
    g[0] = 10.0f32; g[1] = 0.0f32;
    zeroGradF32(v, 2);
    let oldNorm: f32 = clipGradNormF32(g, 2, 4.0f32);
    if (!approxF32(oldNorm, 10.0f32, 1e-5f32) || !approxF32(g[0], 4.0f32, 1e-5f32)) return 11;
    sgdStepF32(p, g, v, 2, 0.1f32, 0.9f32, 0.0f32);
    if (!approxF32(p[0], 4.6f32, 1e-5f32)) return 12;

    if (!approxF32(cosineAnnealingLr(0, 100, 1.0f32, 0.1f32), 1.0f32, 1e-5f32)) return 13;
    if (!approxF32(cosineAnnealingLr(50, 100, 1.0f32, 0.1f32), 0.55f32, 1e-5f32)) return 14;
    if (!approxF32(cosineAnnealingLr(100, 100, 1.0f32, 0.1f32), 0.1f32, 1e-5f32)) return 15;

    // AdamW minimizing f(x) = (x - 3)^2
    let ap = alloc(4) as f32*;
    let ag = alloc(4) as f32*;
    let am = alloc(4) as f32*;
    let av = alloc(4) as f32*;
    ap[0] = 0.0f32; am[0] = 0.0f32; av[0] = 0.0f32;
    for (let step: i32 = 1; step <= 200; step += 1) {
      ag[0] = 2.0f32 * (ap[0] - 3.0f32);
      adamWStepF32(ap, ag, am, av, 1, step, 0.1f32, 0.9f32, 0.999f32, 1.0e-8 as f32, 0.0f32);
    }
    if (absF32(ap[0] - 3.0f32) > 0.05f32) return 16;

    // LinearLayer + DatasetF32 + AdamW learning y = 2*x0 - 3*x1 + 1
    let rng = Rng.fromSeed(123 as u64);
    let initTmp = alloc(32) as f32*;
    initXavierUniformF32(rng, initTmp, 8, 4, 4);
    initKaimingNormalF32(rng, initTmp, 8, 4);

    let layer = linearLayerNew(rng, 2, 1);
    let dataX = alloc(32) as f32*;
    let dataY = alloc(16) as f32*;
    dataX[0] = 1.0f32; dataX[1] = 0.0f32; dataY[0] = 3.0f32;
    dataX[2] = 0.0f32; dataX[3] = 1.0f32; dataY[1] = -2.0f32;
    dataX[4] = -1.0f32; dataX[5] = -1.0f32; dataY[2] = 2.0f32;
    dataX[6] = 2.0f32; dataX[7] = -1.0f32; dataY[3] = 8.0f32;

    let ds = datasetF32New(dataX, dataY, 4, 2, 1, 4);
    shuffleI32(rng, ds.indices, 4);
    let bx = alloc(32) as f32*;
    let by = alloc(16) as f32*;
    let predY = alloc(16) as f32*;
    let dPredY = alloc(16) as f32*;

    let lossInit: f32 = 0.0f32;
    let lossFinal: f32 = 0.0f32;
    for (let ep: i32 = 1; ep <= 400; ep += 1) {
      datasetF32Reset(ds);
      let bs: i32 = datasetF32NextBatch(ds, bx, by);
      if (bs != 4) return 17;
      linearLayerZeroGrad(layer);
      linearLayerForward(layer, bx, predY, bs);
      let loss: f32 = mseLossF32(predY, by, dPredY, bs);
      if (ep == 1) lossInit = loss;
      lossFinal = loss;
      let lr: f32 = cosineAnnealingLr(ep - 1, 400, 0.1f32, 0.005f32);
      linearLayerBackward(layer, bx, dPredY, 0 as f32*, bs);
      linearLayerStepAdamW(layer, ep, lr, 0.0f32);
    }
    if (!(lossFinal < 0.01f32 && lossFinal < lossInit * 0.01f32)) return 18;
    if (!approxF32(layer.w[0], 2.0f32, 0.15f32) || !approxF32(layer.w[1], -3.0f32, 0.15f32) || !approxF32(layer.b[0], 1.0f32, 0.15f32)) {
      return 19;
    }
  }
  return 0;
}

export function test_nn_sampling_and_transformer(): i32 {
  arenaInit(16);
  unsafe {
    // 1. Greedy + Top-K / Top-P sampling
    let logits = alloc(20) as f32*;
    let sIdx = alloc(20) as i32*;
    let sProb = alloc(20) as f32*;
    logits[0] = -1.0f32;
    logits[1] = 2.0f32;
    logits[2] = 5.0f32;
    logits[3] = 4.5f32;
    logits[4] = 0.0f32;
    if (sampleGreedyF32(logits, 5) != 2) return 1;

    let rng = Rng.fromSeed(7 as u64);
    if (sampleTopKTopPF32(rng, logits, 5, 3, 0.9f32, 0.0f32, sIdx, sProb) != 2) return 2;
    if (sampleTopKTopPF32(rng, logits, 5, 1, 0.9f32, 1.0f32, sIdx, sProb) != 2) return 3;
    for (let i: i32 = 0; i < 20; i += 1) {
      let tok: i32 = sampleTopKTopPF32(rng, logits, 5, 2, 1.0f32, 1.0f32, sIdx, sProb);
      if (tok != 2 && tok != 3) return 4;
    }

    // 2. RoPE preserves L2 norm
    let rVec = alloc(16) as f32*;
    rVec[0] = 1.0f32; rVec[1] = 2.0f32; rVec[2] = -3.0f32; rVec[3] = 0.5f32;
    let normBefore: f32 = rVec[0] * rVec[0] + rVec[1] * rVec[1] + rVec[2] * rVec[2] + rVec[3] * rVec[3];
    applyRopeF32(rVec, 4, 7, 10000.0f32);
    let normAfter: f32 = rVec[0] * rVec[0] + rVec[1] * rVec[1] + rVec[2] * rVec[2] + rVec[3] * rVec[3];
    if (!approxF32(normBefore, normAfter, 1e-4f32)) return 5;

    // 3. SwiGLU
    let gate = alloc(8) as f32*;
    let up = alloc(8) as f32*;
    let swOut = alloc(8) as f32*;
    gate[0] = 0.0f32; gate[1] = 2.0f32;
    up[0] = 5.0f32; up[1] = 3.0f32;
    swigluForwardF32(gate, up, swOut, 2);
    if (!approxF32(swOut[0], 0.0f32, 1e-6f32)) return 6;
    if (!approxF32(swOut[1], 2.0f32 * sigmoidF32(2.0f32) * 3.0f32, 1e-5f32)) return 7;

    // 4. FlashAttention-style online-softmax attention matches standard SDPA (non-causal & causal)
    let q = alloc(48) as f32*;
    let k = alloc(48) as f32*;
    let v = alloc(48) as f32*;
    let refOut = alloc(48) as f32*;
    let flashOut = alloc(48) as f32*;
    let scores = alloc(64) as f32*;
    for (let i: i32 = 0; i < 12; i += 1) {
      q[i] = ((i % 5) - 2) as f32 * 0.4f32;
      k[i] = (((i * 3) % 5) - 2) as f32 * 0.35f32;
      v[i] = (i + 1) as f32 * 0.5f32;
    }
    scaledDotProductAttentionF32(q, k, v, refOut, scores, 4, 4, 3, 3, false);
    tiledOnlineSoftmaxAttentionF32(q, k, v, flashOut, 4, 4, 3, 3, false);
    for (let i: i32 = 0; i < 12; i += 1) {
      if (!approxF32(refOut[i], flashOut[i], 1e-4f32)) return 8;
    }
    scaledDotProductAttentionF32(q, k, v, refOut, scores, 4, 4, 3, 3, true);
    tiledOnlineSoftmaxAttentionF32(q, k, v, flashOut, 4, 4, 3, 3, true);
    for (let i: i32 = 0; i < 12; i += 1) {
      if (!approxF32(refOut[i], flashOut[i], 1e-4f32)) return 9;
    }

    // 5. KV-Cache + GQA decode matches SDPA for single query with 1 KV head and 2 Q heads
    let cache = kvCacheNew(8, 1, 2);
    let kv0 = alloc(8) as f32*;
    let vv0 = alloc(8) as f32*;
    let kv1 = alloc(8) as f32*;
    let vv1 = alloc(8) as f32*;
    kv0[0] = 1.0f32; kv0[1] = 0.0f32; vv0[0] = 10.0f32; vv0[1] = 20.0f32;
    kv1[0] = 0.0f32; kv1[1] = 1.0f32; vv1[0] = 30.0f32; vv1[1] = 40.0f32;
    kvCacheAppendF32(cache, 0, kv0, vv0);
    kvCacheAppendF32(cache, 1, kv1, vv1);

    let gqaQ = alloc(16) as f32*;
    let gqaOut = alloc(16) as f32*;
    let gqaRef = alloc(16) as f32*;
    gqaQ[0] = 1.0f32; gqaQ[1] = 1.0f32;
    gqaQ[2] = 0.5f32; gqaQ[3] = -0.5f32;
    gqaAttentionDecodeF32(gqaQ, cache, 2, 2, gqaOut, scores);
    scaledDotProductAttentionF32(gqaQ, cache.kBuf, cache.vBuf, gqaRef, scores, 2, 2, 2, 2, false);
    for (let i: i32 = 0; i < 4; i += 1) {
      if (!approxF32(gqaOut[i], gqaRef[i], 1e-4f32)) return 10;
    }
  }
  return 0;
}

export function test_ml_tokenizer_and_preprocess(): i32 {
  arenaInit(16);
  unsafe {
    // 1. Greedy longest-match tokenizer roundtrip
    let vocab = vocabNew(16, 128);
    let p0 = "he" as u8*;
    let p1 = "hello" as u8*;
    let p2 = " " as u8*;
    let p3 = "world" as u8*;
    let id0: i32 = vocabAddPiece(vocab, p0, 2);
    let id1: i32 = vocabAddPiece(vocab, p1, 5);
    let id2: i32 = vocabAddPiece(vocab, p2, 1);
    let id3: i32 = vocabAddPiece(vocab, p3, 5);
    if (id0 != 0 || id1 != 1 || id2 != 2 || id3 != 3) return 1;

    let txt = "hello world" as u8*;
    let ids = alloc(64) as i32*;
    let nIds: i32 = vocabEncodeGreedy(vocab, txt, 11, ids, 16);
    if (nIds != 3 || ids[0] != 1 || ids[1] != 2 || ids[2] != 3) return 2;

    let dec = alloc(64) as u8*;
    let nBytes: i32 = vocabDecode(vocab, ids, nIds, dec, 64);
    if (nBytes != 11) return 3;
    for (let i: i32 = 0; i < 11; i += 1) {
      if (dec[i] != txt[i]) return 4;
    }

    // 2. StandardScaler & MinMaxScaler
    let x = alloc(24) as f32*;
    let out = alloc(24) as f32*;
    let mean = alloc(8) as f32*;
    let invStd = alloc(8) as f32*;
    let minV = alloc(8) as f32*;
    let invRng = alloc(8) as f32*;
    x[0] = 0.0f32; x[1] = 10.0f32;
    x[2] = 2.0f32; x[3] = 20.0f32;
    x[4] = 4.0f32; x[5] = 30.0f32;

    standardScalerFitF32(x, 3, 2, mean, invStd);
    standardScalerTransformF32(x, out, 3, 2, mean, invStd);
    if (!approxF32(mean[0], 2.0f32, 1e-5f32) || !approxF32(mean[1], 20.0f32, 1e-5f32)) return 5;
    if (!approxF32(out[0] + out[2] + out[4], 0.0f32, 1e-5f32)) return 6;
    if (!approxF32(out[2], 0.0f32, 1e-5f32)) return 7;

    minMaxScalerFitF32(x, 3, 2, minV, invRng);
    minMaxScalerTransformF32(x, out, 3, 2, minV, invRng);
    if (!approxF32(out[0], 0.0f32, 1e-5f32) || !approxF32(out[4], 1.0f32, 1e-5f32)) return 8;
    if (!approxF32(out[3], 0.5f32, 1e-5f32)) return 9;

    // 3. One-hot encoding
    let lbls = alloc(12) as i32*;
    let oh = alloc(36) as f32*;
    lbls[0] = 2; lbls[1] = 0; lbls[2] = 1;
    oneHotEncodeF32(lbls, oh, 3, 3);
    if (!approxF32(oh[2], 1.0f32, 1e-6f32) || !approxF32(oh[3], 1.0f32, 1e-6f32) || !approxF32(oh[7], 1.0f32, 1e-6f32)) {
      return 10;
    }
    if (!approxF32(oh[0], 0.0f32, 1e-6f32)) return 11;
  }
  return 0;
}

export function test_ml_models_and_metrics(): i32 {
  arenaInit(16);
  unsafe {
    // 1. Ridge regression recovering y = 2*x0 + 3*x1
    let rx = alloc(80) as f64*;
    let ry = alloc(40) as f64*;
    let rw = alloc(16) as f64*;
    let rPred = alloc(40) as f64*;
    let rWork = alloc(64) as f64*;
    rx[0] = 1.0; rx[1] = 0.0; ry[0] = 2.0;
    rx[2] = 0.0; rx[3] = 1.0; ry[1] = 3.0;
    rx[4] = 1.0; rx[5] = 1.0; ry[2] = 5.0;
    rx[6] = 2.0; rx[7] = 1.0; ry[3] = 7.0;
    rx[8] = -1.0; rx[9] = 2.0; ry[4] = 4.0;
    if (!ridgeFitF64(rx, ry, 5, 2, 1e-8, rw, rWork)) return 1;
    if (!approxF64(rw[0], 2.0, 1e-5) || !approxF64(rw[1], 3.0, 1e-5)) return 2;
    linearPredictF64(rx, rw, 0.0, rPred, 5, 2);
    if (r2ScoreF64(rPred, ry, 5) < 0.9999) return 3;

    // 2. K-Means clustering on 2 well-separated 2D clusters
    let kx = alloc(96) as f64*;
    let cents = alloc(32) as f64*;
    let assign = alloc(24) as i32*;
    let counts = alloc(8) as i32*;
    kx[0] = 0.0; kx[1] = 0.0;
    kx[2] = 0.2; kx[3] = -0.2;
    kx[4] = -0.2; kx[5] = 0.2;
    kx[6] = 10.0; kx[7] = 10.0;
    kx[8] = 10.2; kx[9] = 9.8;
    kx[10] = 9.8; kx[11] = 10.2;
    cents[0] = 1.0; cents[1] = 0.0;
    cents[2] = 8.0; cents[3] = 11.0;
    let iters: i32 = kmeansFitF64(kx, 6, 2, 2, cents, assign, counts, 20);
    if (iters <= 0 || counts[0] != 3 || counts[1] != 3) return 4;
    if (assign[0] != assign[1] || assign[3] != assign[4] || assign[0] == assign[3]) return 5;
    if (!approxF64(cents[0], 0.0, 1e-6) || !approxF64(cents[2], 10.0, 1e-6)) return 6;

    // 3. PCA on points strictly along y = x (PC1 captures ~100% of variance)
    let px = alloc(64) as f64*;
    let pProj = alloc(64) as f64*;
    let pEvals = alloc(16) as f64*;
    let pWork = alloc(128) as f64*; // 3 * 2 * 2 + 2 = 14 f64s
    px[0] = -2.0; px[1] = -2.0;
    px[2] = -1.0; px[3] = -1.0;
    px[4] = 1.0; px[5] = 1.0;
    px[6] = 2.0; px[7] = 2.0;
    if (!pcaFitTransformF64(px, 4, 2, 2, pProj, pEvals, pWork)) return 7;
    if (!(pEvals[0] > 6.0 && pEvals[1] < 1e-10)) return 8;

    // 4. Logistic regression on linearly separable 1D-threshold data
    let lx = alloc(64) as f64*;
    let ly = alloc(32) as f64*;
    let lw = alloc(24) as f64*;
    let lg = alloc(24) as f64*;
    lx[0] = -3.0; lx[1] = -1.0; ly[0] = 0.0;
    lx[2] = -2.0; lx[3] = 0.0; ly[1] = 0.0;
    lx[4] = 2.0; lx[5] = 1.0; ly[2] = 1.0;
    lx[6] = 3.0; lx[7] = 0.0; ly[3] = 1.0;
    let bias: f64 = logisticFitF64(lx, ly, 4, 2, lw, lg, 0.5, 0.01, 200);
    if (bias < -10.0 || lw[0] <= 0.5) return 9;

    // 5. KNN classification
    let kLbl = alloc(16) as i32*;
    let qPt = alloc(16) as f64*;
    let bd = alloc(24) as f64*;
    let bl = alloc(12) as i32*;
    let votes = alloc(8) as i32*;
    kLbl[0] = 0; kLbl[1] = 0; kLbl[2] = 1; kLbl[3] = 1;
    qPt[0] = 2.1; qPt[1] = 0.8;
    if (knnPredictClassF64(lx, kLbl, 4, 2, qPt, 3, 2, bd, bl, votes) != 1) return 10;

    // 6. Decision Stump
    let stump = new DecisionStump();
    decisionStumpFitF64(lx, kLbl, 4, 2, stump);
    if (stump.bestGini > 1e-12) return 11;
    if (decisionStumpPredict(stump, &lx[0]) != 0 || decisionStumpPredict(stump, &lx[4]) != 1) return 12;

    // 7. Decision Tree solving XOR
    let xx = alloc(64) as f64*;
    let xy = alloc(16) as i32*;
    let featBuf = alloc(60) as i32*;
    let threshBuf = alloc(120) as f64*;
    let leafBuf = alloc(60) as i32*;
    let workI32 = alloc(128) as i32*;
    xx[0] = 0.0; xx[1] = 0.0; xy[0] = 0;
    xx[2] = 0.0; xx[3] = 1.0; xy[1] = 1;
    xx[4] = 1.0; xx[5] = 0.0; xy[2] = 1;
    xx[6] = 1.0; xx[7] = 1.0; xy[3] = 0;
    let dt = new DecisionTree();
    decisionTreeFitF64(dt, 15, featBuf, threshBuf, leafBuf, xx, xy, 4, 2, 3, workI32);
    for (let i: i32 = 0; i < 4; i += 1) {
      if (decisionTreePredict(dt, &xx[i * 2]) != xy[i]) return 13;
    }

    // 8. Metrics: argmaxF32, accuracy, TensorF32 logits accuracy, F1, confusion matrix
    let logits = alloc(24) as f32*;
    let tgts = alloc(8) as i32*;
    logits[0] = 0.1f32; logits[1] = 2.0f32; logits[2] = 0.5f32;
    logits[3] = 3.0f32; logits[4] = 1.0f32; logits[5] = 0.2f32;
    tgts[0] = 1; tgts[1] = 1;
    if (argmaxF32(&logits[0], 3) != 1 || argmaxF32(&logits[3], 3) != 0) return 14;
    if (!approxF64(accuracyLogitsF32(logits, tgts, 2, 3), 0.5, 1e-12)) return 15;
    let tLog = tf32WrapPtr(2, 2, 3, 1, 1, logits);
    if (!approxF64(accuracyTensorLogitsF32(tLog, tgts), 0.5, 1e-12)) return 16;

    let preds = alloc(16) as i32*;
    let trues = alloc(16) as i32*;
    let cm = alloc(16) as i32*;
    preds[0] = 1; preds[1] = 1; preds[2] = 0; preds[3] = 0;
    trues[0] = 1; trues[1] = 0; trues[2] = 1; trues[3] = 0;
    if (!approxF64(accuracyI32(preds, trues, 4), 0.5, 1e-12)) return 17;
    if (!approxF64(binaryF1ScoreI32(preds, trues, 4), 0.5, 1e-12)) return 18;
    confusionMatrixAdd(preds, trues, 4, 2, cm);
    if (cm[0] != 1 || cm[1] != 1 || cm[2] != 1 || cm[3] != 1) return 19;
  }
  return 0;
}

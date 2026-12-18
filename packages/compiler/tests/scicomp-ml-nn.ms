// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end verification of std/math/elementary, std/rand, std/linalg, std/sci,
// std/tensor (NN ops + VJP), std/nn, std/ml, and std/data/csv.

import { alloc, arenaInit } from "../stage0/arena";
import { allocBumpNew } from "../std/alloc/allocator";
import { vecF32Get, vecF32Len, vecF32New, vecF32Push } from "../std/collections/containers";
import { hashMapGet, hashMapNew, hashMapPut, ringBufF32New, ringBufF32Pop, ringBufF32Push } from "../std/collections/hashmap";
import { spanF32Get, spanF32New } from "../std/collections/span";
import {
  acosF64, asinF64, atan2F64, dualSqrtInto, dualTanhInto, erfF64, expF64, fabs, logF64,
  MATH_HALF_PI, powF64, sigmoidF64, sinF64, sqrtF64, tanhF64
} from "../std/math/elementary";
import {
  initXavierUniformF32, Pcg32, pcg32Init, pcg32NormalF64, pcg32UniformF64, philoxUniformF32
} from "../std/rand/random";
import {
  cgSolveDenseF64, choleskyFactorF32, choleskyFactorF64, choleskySolveF32, choleskySolveF64,
  gemmF32, jacobiEigenSymF64, luFactorF64, luSolveF64, pinvF64, qrFactorF64, qrSolveF64, svdF64
} from "../std/linalg/linalg";
import { csrSolveLdltF64, csrSolveLuF64 } from "../std/linalg/sparse_lu";
import { csrFromDense } from "../std/math/sparse-matrix";
import { corrF64, meanF64, stdF64 } from "../std/numeric/stats";
import { fft2dRadix2F64, fftRadix2F64, rfftRadix2F64 } from "../std/numeric/fft";
import {
  cubicSplineEvalF64, cubicSplineFitF64, interp1LinearF64, interp2BilinearF64, pchipEvalF64, pchipFitF64
} from "../std/numeric/interp";
import {
  backwardEulerLinearStepF64, gaussLegendre5Integrate, gaussLegendre5Node,
  odeGaussNewtonStep, odeTrajectoryMse,
  rk4Advance, rk4BeginStep, Rk4Stepper, ros2Init, ros2Stage1, ros2Stage2, Ros2State,
  symplecticVerletFinishKick, symplecticVerletHalfKickDrift
} from "../std/numeric/ode/ode";
import { bfgsInit, BfgsState, bfgsStep, lbfgsInit, LbfgsState, lbfgsStep, lmStepF64 } from "../std/numeric/optim";
import { qpSolveBoxF64 } from "../std/numeric/nlp";
import { ocpBuildTrapz1D, optiMinimize, optiNew, optiSetBounds, optiSolve, optiSubjectToEq } from "../std/numeric/ocp";
import {
  pinnGradNormBalance, pinnResidualAdvDiff2D, pinnResidualBurgers1D, pinnResidualHeat2D,
  pinnResidualPoisson2D, pinnSampleHaltonBox, pinnSampleLhsBox, pinnWeightedLoss
} from "../std/numeric/pinn";
import { sdeEulerMaruyamaStep, sdeMilsteinStep1D } from "../std/numeric/ode/sde";
import {
  sindyBuildPolyLibDeg2, sindyBuildPolyTrigLibDeg2, sindyFitStlsq,
  sindyPolyFeatureCountDeg2, sindyPolyTrigFeatureCountDeg2
} from "../std/numeric/sindy";
import {
  deeponetEval, deeponetGrad, fnoSpectralFilter1d, neuralOdeAdjoint, neuralOdeCheckpointAdjoint,
  neuralOdeForward, stiffNeuralOdeStepAdjoint, tfHvp, udeCombineRhs
} from "../std/numeric/sciml";
import { tf32Matmul, tf32Zeros, TensorF32 } from "../std/tensor/tensor-f32";
import {
  tgAdd, tgConst, tgConv2d, tgEvalTape, tgGelu, tgInput, tgInputShape, tgLayerNorm, tgMatmul,
  tgMul, tgNew, tgReduceMax, tgRelu, tgSetOutput, tgSigmoid, tgSoftmax, tgSub, tgSum, tgTanh, tgWhere
} from "../std/tensor/tensor-graph";
import { tfCompile, tfEmitSpirv, tfEmitWgsl, tfGrad, tfHvpExact, tfRun, tfSparseHessian } from "../std/tensor/transform";
import { reluBackwardF32, reluF32, softmaxRowsF32, tanhBackwardF32, tanhLayerF32 } from "../std/nn/activations";
import { bceWithLogitsLossF32, crossEntropyLossF32 } from "../std/nn/losses";
import {
  conv2dBackwardF32, conv2dForwardF32, dropoutForwardF32, layerNormBackwardF32, layerNormForwardF32,
  linearBackwardF32, linearForwardF32, maxPool2dForwardF32, rmsNormBackwardF32,
  scaledDotProductAttentionBackwardF32, scaledDotProductAttentionF32
} from "../std/nn/layers";
import { adamWStepF32, zeroGradF32 } from "../std/nn/optim";
import {
  dataLoaderBatchF32, datasetF32New, datasetF32NextBatch, datasetF32Reset,
  linearLayerBackward, linearLayerForward, linearLayerNew, linearLayerStepAdamW, linearLayerZeroGrad
} from "../std/nn/module";
import {
  applyRopeF32, gqaAttentionDecodeF32, kvCacheAppendF32, kvCacheNew, swigluForwardF32,
  tiledOnlineSoftmaxAttentionF32
} from "../std/nn/transformer";
import { sampleTopKTopPF32 } from "../std/nn/sample";
import { vocabAddPiece, vocabDecode, vocabEncodeGreedy, vocabNew } from "../std/ml/tokenizer";
import { accuracyLogitsF32, r2ScoreF64 } from "../std/ml/metrics";
import { standardScalerFitF32, standardScalerTransformF32 } from "../std/ml/preprocess";
import {
  DecisionStump, decisionStumpFitF64, decisionStumpPredict,
  DecisionTree, decisionTreeFitF64, decisionTreePredict,
  kmeansFitF64, knnPredictClassF64, linearPredictF64, logisticFitF64, pcaFitTransformF64, ridgeFitF64
} from "../std/ml/models";
import { csvParseF64 } from "../std/data/csv";
import {
  gemvQ4_0F32, gemvQ8_0F32, ggufDequantQ8_0, NpyHeader, npyParseHeader, npyReadF32, safetensorsFindOffsets, safetensorsHeaderLen
} from "../std/data/npy";

export function runSciCompMlTest(): i32 {
  arenaInit(64);

  // 1. Elementary Math
  if (fabs(sqrtF64(144.0) - 12.0) > 1.0e-12) return -1;
  if (fabs(logF64(expF64(2.5)) - 2.5) > 1.0e-11) return -2;
  if (fabs(powF64(2.0, 10.0) - 1024.0) > 1.0e-12) return -3;
  if (fabs(powF64(9.0, 0.5) - 3.0) > 1.0e-11) return -4;
  if (fabs(tanhF64(0.0)) > 1.0e-12) return -5;
  if (fabs(sigmoidF64(0.0) - 0.5) > 1.0e-12) return -6;
  if (fabs(atan2F64(1.0, 1.0) - 0.7853981633974483) > 1.0e-11) return -7;
  if (fabs(asinF64(1.0) - MATH_HALF_PI) > 1.0e-11) return -8;
  if (fabs(acosF64(0.0) - MATH_HALF_PI) > 1.0e-11) return -9;
  if (fabs(erfF64(1.0) - 0.84270079) > 1.0e-6) return -10;

  // 2. Random & Distributions
  let rngPtr: usize = alloc(sizeof(Pcg32));
  let rng: Pcg32 = (rngPtr as Pcg32);
  pcg32Init(rng, 42 as i64, 1 as i64);
  let u: f64 = pcg32UniformF64(rng);
  if (u < 0.0 || u >= 1.0) return -20;
  let z: f64 = pcg32NormalF64(rng);
  if (z != z) return -21;
  let pu: f32 = philoxUniformF32((7 as u32), (123 as u32), (456 as u32));
  if (pu < ((0.0 as f32)) || pu >= ((1.0 as f32))) return -22;

  // 3. Linear Algebra: Cholesky, LU, QR, CG
  let aChol: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  aChol[0] = 4.0; aChol[1] = 2.0;
  aChol[2] = 2.0; aChol[3] = 3.0;
  let bChol: ptr<f64> = alloc(2 * 8) as ptr<f64>;
  bChol[0] = 6.0; bChol[1] = 5.0; // solution x = [1, 1]
  let xChol: ptr<f64> = alloc(2 * 8) as ptr<f64>;
  if (!choleskyFactorF64(2, aChol)) return -30;
  choleskySolveF64(2, aChol, bChol, xChol);
  if (fabs(xChol[0] - 1.0) > 1.0e-11 || fabs(xChol[1] - 1.0) > 1.0e-11) return -31;

  let aLu: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  aLu[0] = 2.0; aLu[1] = 1.0;
  aLu[2] = 5.0; aLu[3] = 3.0;
  let piv: ptr<i32> = alloc(2 * 4) as ptr<i32>;
  if (!luFactorF64(2, aLu, piv)) return -32;
  let bLu: ptr<f64> = alloc(2 * 8) as ptr<f64>;
  bLu[0] = 4.0; bLu[1] = 11.0; // x = [1, 2]
  let xLu: ptr<f64> = alloc(2 * 8) as ptr<f64>;
  luSolveF64(2, aLu, piv, bLu, xLu);
  if (fabs(xLu[0] - 1.0) > 1.0e-11 || fabs(xLu[1] - 2.0) > 1.0e-11) return -33;

  // QR least squares: [1 1; 1 2; 1 3] * x = [1; 2; 2]
  let aQr: ptr<f64> = alloc(6 * 8) as ptr<f64>;
  aQr[0] = 1.0; aQr[1] = 1.0;
  aQr[2] = 1.0; aQr[3] = 2.0;
  aQr[4] = 1.0; aQr[5] = 3.0;
  let qMat: ptr<f64> = alloc(6 * 8) as ptr<f64>;
  let rMat: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  if (!qrFactorF64(3, 2, aQr, qMat, rMat)) return -34;
  let bQr: ptr<f64> = alloc(3 * 8) as ptr<f64>;
  bQr[0] = 1.0; bQr[1] = 2.0; bQr[2] = 2.0;
  let xQr: ptr<f64> = alloc(2 * 8) as ptr<f64>;
  qrSolveF64(3, 2, qMat, rMat, bQr, xQr);
  if (fabs(xQr[0] - (2.0 / 3.0)) > 1.0e-10 || fabs(xQr[1] - 0.5) > 1.0e-10) return -35;

  // CG on SPD system [[4, 1], [1, 3]] x = [1, 2]
  let aCg: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  aCg[0] = 4.0; aCg[1] = 1.0; aCg[2] = 1.0; aCg[3] = 3.0;
  let bCg: ptr<f64> = alloc(2 * 8) as ptr<f64>;
  bCg[0] = 1.0; bCg[1] = 2.0;
  let xCg: ptr<f64> = alloc(2 * 8) as ptr<f64>;
  xCg[0] = 0.0; xCg[1] = 0.0;
  let wCg: ptr<f64> = alloc(6 * 8) as ptr<f64>;
  if (cgSolveDenseF64(2, aCg, bCg, xCg, wCg, 20, 1.0e-10) < 0) return -36;
  if (fabs(xCg[0] - (1.0 / 11.0)) > 1.0e-9 || fabs(xCg[1] - (7.0 / 11.0)) > 1.0e-9) return -37;

  // 4. Stats & FFT
  let arr: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  arr[0] = 1.0; arr[1] = 2.0; arr[2] = 3.0; arr[3] = 4.0;
  if (fabs(meanF64(arr, 4) - 2.5) > 1.0e-12) return -40;
  if (fabs(stdF64(arr, 4, 0) - sqrtF64(1.25)) > 1.0e-11) return -41;
  if (fabs(corrF64(arr, arr, 4) - 1.0) > 1.0e-11) return -42;

  let fftRe: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  let fftIm: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  fftRe[0] = 1.0; fftRe[1] = 2.0; fftRe[2] = 3.0; fftRe[3] = 4.0;
  fftIm[0] = 0.0; fftIm[1] = 0.0; fftIm[2] = 0.0; fftIm[3] = 0.0;
  if (!fftRadix2F64(4, fftRe, fftIm, false)) return -43;
  if (!fftRadix2F64(4, fftRe, fftIm, true)) return -44;
  if (fabs(fftRe[0] - 1.0) > 1.0e-10 || fabs(fftRe[3] - 4.0) > 1.0e-10) return -45;

  // 5. ODE RK4: dy/dt = -y, y(0) = 1 => y(1) = e^-1
  let rkPtr: usize = alloc(sizeof(Rk4Stepper));
  let rk: Rk4Stepper = (rkPtr as Rk4Stepper);
  let yOde: ptr<f64> = alloc(8) as ptr<f64>;
  yOde[0] = 1.0;
  let wOde: ptr<f64> = alloc(5 * 8) as ptr<f64>;
  let tOde: f64 = 0.0;
  let dtOde: f64 = 0.05;
  for (let step: i32 = 0; step < 20; step += 1) {
    rk4BeginStep(rk, 1, tOde, dtOde, yOde, wOde);
    rk.evalK[0] = -rk.evalY[0];
    while (rk4Advance(rk)) {
      rk.evalK[0] = -rk.evalY[0];
    }
    tOde += dtOde;
  }
  if (fabs(yOde[0] - expF64(-1.0)) > 1.0e-6) return -50;

  // 6. BFGS minimization of f(x, y) = (x - 3)^2 + (y + 2)^2
  let bfgsPtr: usize = alloc(sizeof(BfgsState));
  let bfgs: BfgsState = (bfgsPtr as BfgsState);
  let wBfgs: ptr<f64> = alloc(12 * 8) as ptr<f64>;
  bfgsInit(bfgs, 2, wBfgs);
  let xOpt: ptr<f64> = alloc(2 * 8) as ptr<f64>;
  let gOpt: ptr<f64> = alloc(2 * 8) as ptr<f64>;
  xOpt[0] = 0.0; xOpt[1] = 0.0;
  for (let it: i32 = 0; it < 30; it += 1) {
    let dx: f64 = xOpt[0] - 3.0;
    let dy: f64 = xOpt[1] + 2.0;
    let fx: f64 = dx * dx + dy * dy;
    gOpt[0] = 2.0 * dx;
    gOpt[1] = 2.0 * dy;
    if (bfgsStep(bfgs, xOpt, fx, gOpt, 1.0e-8)) break;
  }
  if (fabs(xOpt[0] - 3.0) > 1.0e-6 || fabs(xOpt[1] + 2.0) > 1.0e-6) return -55;

  // 7. TensorGraph NN ops + Reverse-mode VJP
  let tg: usize = tgNew(16);
  let xNode: i32 = tgInput(tg, 0);
  let sNode: i32 = tgSigmoid(tg, xNode);
  let rNode: i32 = tgRelu(tg, sNode);
  let tNode: i32 = tgTanh(tg, rNode);
  tgSetOutput(tg, tNode);
  let tgIn: ptr<f64> = alloc(8) as ptr<f64>;
  let tgOut: ptr<f64> = alloc(8) as ptr<f64>;
  let tgGrad: ptr<f64> = alloc(8) as ptr<f64>;
  tgIn[0] = 0.0;
  tgEvalTape(tg, tgIn, tgOut);
  if (fabs(tgOut[0] - tanhF64(0.5)) > 1.0e-10) return -60;
  tfGrad(tg, tgIn, tgGrad);
  let th: f64 = tanhF64(0.5);
  let expectedGrad: f64 = (1.0 - th * th) * 0.25;
  if (fabs(tgGrad[0] - expectedGrad) > 1.0e-9) return -61;

  // 8. Neural Network: Train 2-layer MLP on XOR (4 samples, 2 -> 8 -> 1)
  let xXor: ptr<f32> = alloc(8 * 4) as ptr<f32>;
  xXor[0] = (0.0 as f32); xXor[1] = (0.0 as f32);
  xXor[2] = (0.0 as f32); xXor[3] = (1.0 as f32);
  xXor[4] = (1.0 as f32); xXor[5] = (0.0 as f32);
  xXor[6] = (1.0 as f32); xXor[7] = (1.0 as f32);
  let yXor: ptr<f32> = alloc(4 * 4) as ptr<f32>;
  yXor[0] = (0.0 as f32); yXor[1] = (1.0 as f32); yXor[2] = (1.0 as f32); yXor[3] = (0.0 as f32);

  let w1: ptr<f32> = alloc(16 * 4) as ptr<f32>;
  let b1: ptr<f32> = alloc(8 * 4) as ptr<f32>;
  let w2: ptr<f32> = alloc(8 * 4) as ptr<f32>;
  let b2: ptr<f32> = alloc(4) as ptr<f32>;
  initXavierUniformF32(rng, w1, 16, 2, 8);
  initXavierUniformF32(rng, w2, 8, 8, 1);
  zeroGradF32(b1, 8);
  zeroGradF32(b2, 1);

  let dw1: ptr<f32> = alloc(16 * 4) as ptr<f32>;
  let db1: ptr<f32> = alloc(8 * 4) as ptr<f32>;
  let dw2: ptr<f32> = alloc(8 * 4) as ptr<f32>;
  let db2: ptr<f32> = alloc(4) as ptr<f32>;

  let mW1: ptr<f32> = alloc(16 * 4) as ptr<f32>; zeroGradF32(mW1, 16);
  let vW1: ptr<f32> = alloc(16 * 4) as ptr<f32>; zeroGradF32(vW1, 16);
  let mB1: ptr<f32> = alloc(8 * 4) as ptr<f32>; zeroGradF32(mB1, 8);
  let vB1: ptr<f32> = alloc(8 * 4) as ptr<f32>; zeroGradF32(vB1, 8);
  let mW2: ptr<f32> = alloc(8 * 4) as ptr<f32>; zeroGradF32(mW2, 8);
  let vW2: ptr<f32> = alloc(8 * 4) as ptr<f32>; zeroGradF32(vW2, 8);
  let mB2: ptr<f32> = alloc(4) as ptr<f32>; zeroGradF32(mB2, 1);
  let vB2: ptr<f32> = alloc(4) as ptr<f32>; zeroGradF32(vB2, 1);

  let hPre: ptr<f32> = alloc(32 * 4) as ptr<f32>;
  let hAct: ptr<f32> = alloc(32 * 4) as ptr<f32>;
  let logits: ptr<f32> = alloc(4 * 4) as ptr<f32>;
  let dLogits: ptr<f32> = alloc(4 * 4) as ptr<f32>;
  let dHAct: ptr<f32> = alloc(32 * 4) as ptr<f32>;
  let dHPre: ptr<f32> = alloc(32 * 4) as ptr<f32>;

  let finalLoss: f32 = (10.0 as f32);
  for (let epoch: i32 = 1; epoch <= 400; epoch += 1) {
    linearForwardF32(xXor, w1, b1, hPre, 4, 2, 8);
    tanhLayerF32(hPre, hAct, 32);
    linearForwardF32(hAct, w2, b2, logits, 4, 8, 1);
    finalLoss = bceWithLogitsLossF32(logits, yXor, dLogits, 4);

    zeroGradF32(dw1, 16); zeroGradF32(db1, 8);
    zeroGradF32(dw2, 8); zeroGradF32(db2, 1);
    linearBackwardF32(hAct, w2, dLogits, dHAct, dw2, db2, 4, 8, 1);
    tanhBackwardF32(hAct, dHAct, dHPre, 32);
    linearBackwardF32(xXor, w1, dHPre, 0 as ptr<f32>, dw1, db1, 4, 2, 8);

    let lr: f32 = (0.05 as f32);
    let b1a: f32 = (0.9 as f32);
    let b2a: f32 = (0.999 as f32);
    let eps: f32 = 1.0e-8 as f32;
    adamWStepF32(w1, dw1, mW1, vW1, 16, epoch, lr, b1a, b2a, eps, (0.0 as f32));
    adamWStepF32(b1, db1, mB1, vB1, 8, epoch, lr, b1a, b2a, eps, (0.0 as f32));
    adamWStepF32(w2, dw2, mW2, vW2, 8, epoch, lr, b1a, b2a, eps, (0.0 as f32));
    adamWStepF32(b2, db2, mB2, vB2, 1, epoch, lr, b1a, b2a, eps, (0.0 as f32));
  }
  if (finalLoss > ((0.15 as f32))) return -70;

  // Smoke check LayerNorm, Attention, CrossEntropy
  let lnOut: ptr<f32> = alloc(32 * 4) as ptr<f32>;
  layerNormForwardF32(hAct, 0 as ptr<f32>, 0 as ptr<f32>, lnOut, 4, 8, 1.0e-5 as f32);
  let attnOut: ptr<f32> = alloc(32 * 4) as ptr<f32>;
  let scores: ptr<f32> = alloc(32 * 4) as ptr<f32>;
  scaledDotProductAttentionF32(hAct, hAct, hAct, attnOut, scores, 4, 4, 8, 8, true);

  let ceTgt: ptr<i32> = alloc(4 * 4) as ptr<i32>;
  ceTgt[0] = 0; ceTgt[1] = 1; ceTgt[2] = 2; ceTgt[3] = 3;
  let ceLoss: f32 = crossEntropyLossF32(hPre, ceTgt, scores, 0 as ptr<f32>, 4, 8);
  if (ceLoss <= ((0.0 as f32))) return -71;
  let acc: f64 = accuracyLogitsF32(hPre, ceTgt, 4, 8);
  if (acc < 0.0 || acc > 1.0) return -72;

  // 9. Classical ML: StandardScaler, Ridge Regression, K-Means, CSV
  let scMean: ptr<f32> = alloc(2 * 4) as ptr<f32>;
  let scInv: ptr<f32> = alloc(2 * 4) as ptr<f32>;
  let xScaled: ptr<f32> = alloc(8 * 4) as ptr<f32>;
  standardScalerFitF32(xXor, 4, 2, scMean, scInv);
  standardScalerTransformF32(xXor, xScaled, 4, 2, scMean, scInv);

  // Build "x,y\n1.0,2.0\n2.0,4.0\n3.0,6.0\n" (28 bytes) explicitly
  let csvText: ptr<u8> = alloc(28) as ptr<u8>;
  let csvRaw: ptr<u8> = "x,y;1.0,2.0;2.0,4.0;3.0,6.0;" as ptr<u8>;
  for (let ci: i32 = 0; ci < 28; ci += 1) {
    let b: u8 = load<u8>((csvRaw as usize) + (ci as usize));
    let ch: u8 = b;
    if (ch == (59 as u8)) ch = (10 as u8);
    store<u8>((csvText as usize) + (ci as usize), ch);
  }
  let csvVals: ptr<f64> = alloc(6 * 8) as ptr<f64>;
  let parsed: i32 = csvParseF64(csvText, 28, 1, csvVals, 6);
  if (parsed != 6) return -80;

  let xReg: ptr<f64> = alloc(3 * 8) as ptr<f64>;
  let yReg: ptr<f64> = alloc(3 * 8) as ptr<f64>;
  for (let i: i32 = 0; i < 3; i += 1) {
    xReg[i] = csvVals[i * 2];
    yReg[i] = csvVals[i * 2 + 1];
  }
  let wReg: ptr<f64> = alloc(8) as ptr<f64>;
  let workReg: ptr<f64> = alloc(2 * 8) as ptr<f64>;
  if (!ridgeFitF64(xReg, yReg, 3, 1, 0.0, wReg, workReg)) return -81;
  if (fabs(wReg[0] - 2.0) > 1.0e-10) return -82;

  let yPred: ptr<f64> = alloc(3 * 8) as ptr<f64>;
  linearPredictF64(xReg, wReg, 0.0, yPred, 3, 1);
  if (r2ScoreF64(yPred, yReg, 3) < 0.9999) return -83;

  let kmData: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  kmData[0] = 0.0; kmData[1] = 0.1; kmData[2] = 10.0; kmData[3] = 10.2;
  let cents: ptr<f64> = alloc(2 * 8) as ptr<f64>;
  cents[0] = 0.0; cents[1] = 10.0;
  let assign: ptr<i32> = alloc(4 * 4) as ptr<i32>;
  let counts: ptr<i32> = alloc(2 * 4) as ptr<i32>;
  kmeansFitF64(kmData, 4, 1, 2, cents, assign, counts, 10);
  if (assign[0] != 0 || assign[1] != 0 || assign[2] != 1 || assign[3] != 1) return -84;

  // 10. Collections: VecF32, SpanF32, HashMapI32, RingBufF32
  let bump: usize = allocBumpNew();
  let vf: usize = vecF32New(bump, 4);
  vecF32Push(vf, (1.5 as f32));
  vecF32Push(vf, (2.5 as f32));
  if (vecF32Len(vf) != 2 || vecF32Get(vf, 1) != ((2.5 as f32))) return -90;
  let sp32: usize = spanF32New(xXor as usize, 8);
  if (spanF32Get(sp32, 3, -(1.0 as f32)) != ((1.0 as f32))) return -91;

  let hm: usize = hashMapNew(bump, 16);
  hashMapPut(hm, 42, (9001 as i64));
  let hmOut: ptr<i64> = alloc(8) as ptr<i64>;
  if (!hashMapGet(hm, 42, hmOut) || hmOut[0] != ((9001 as i64))) return -92;

  let rb: usize = ringBufF32New(bump, 4);
  ringBufF32Push(rb, (3.5 as f32));
  let rbOut: ptr<f32> = alloc(4) as ptr<f32>;
  if (!ringBufF32Pop(rb, rbOut) || rbOut[0] != ((3.5 as f32))) return -93;

  // 11. Eigen, SVD, Pinv, f32 Cholesky
  let symA: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  symA[0] = 2.0; symA[1] = 1.0; symA[2] = 1.0; symA[3] = 2.0; // evals: 3.0, 1.0
  let evals: ptr<f64> = alloc(2 * 8) as ptr<f64>;
  let evecs: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  jacobiEigenSymF64(2, symA, evals, evecs, 20);
  if (fabs(evals[0] - 3.0) > 1.0e-9 || fabs(evals[1] - 1.0) > 1.0e-9) return -94;

  let svdA: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  svdA[0] = 3.0; svdA[1] = 0.0; svdA[2] = 0.0; svdA[3] = 4.0;
  let svdU: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  let svdS: ptr<f64> = alloc(2 * 8) as ptr<f64>;
  let svdV: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  svdF64(2, 2, svdA, svdU, svdS, svdV, 20);
  let pinvOut: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  let pinvW: ptr<f64> = alloc(12 * 8) as ptr<f64>;
  if (!pinvF64(2, 2, svdA, pinvOut, pinvW, 1.0e-12)) return -95;
  if (fabs(pinvOut[0] - (1.0 / 3.0)) > 1.0e-9 || fabs(pinvOut[3] - 0.25) > 1.0e-9) return -96;

  let chol32: ptr<f32> = alloc(4 * 4) as ptr<f32>;
  chol32[0] = (4.0 as f32); chol32[1] = (2.0 as f32); chol32[2] = (2.0 as f32); chol32[3] = (3.0 as f32);
  let b32: ptr<f32> = alloc(2 * 4) as ptr<f32>; b32[0] = (6.0 as f32); b32[1] = (5.0 as f32);
  let x32: ptr<f32> = alloc(2 * 4) as ptr<f32>;
  if (!choleskyFactorF32(2, chol32)) return -97;
  choleskySolveF32(2, chol32, b32, x32);
  if (x32[0] < ((0.99 as f32)) || x32[0] > ((1.01 as f32))) return -98;

  // 12. Interp, Gauss-Legendre, L-BFGS, LM, 2D FFT
  let ixs: ptr<f64> = alloc(3 * 8) as ptr<f64>; ixs[0] = 0.0; ixs[1] = 1.0; ixs[2] = 2.0;
  let iys: ptr<f64> = alloc(3 * 8) as ptr<f64>; iys[0] = 0.0; iys[1] = 1.0; iys[2] = 4.0;
  if (fabs(interp1LinearF64(ixs, iys, 3, 1.5) - 2.5) > 1.0e-12) return -99;
  let spB: ptr<f64> = alloc(3 * 8) as ptr<f64>;
  let spC: ptr<f64> = alloc(3 * 8) as ptr<f64>;
  let spD: ptr<f64> = alloc(3 * 8) as ptr<f64>;
  let spW: ptr<f64> = alloc(9 * 8) as ptr<f64>;
  if (!cubicSplineFitF64(ixs, iys, 3, spB, spC, spD, spW)) return -100;
  if (fabs(cubicSplineEvalF64(ixs, iys, spB, spC, spD, 3, 1.0) - 1.0) > 1.0e-11) return -101;
  let z2d: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  z2d[0] = 0.0; z2d[1] = 1.0; z2d[2] = 2.0; z2d[3] = 3.0;
  if (fabs(interp2BilinearF64(ixs, ixs, z2d, 2, 2, 0.5, 0.5) - 1.5) > 1.0e-12) return -102;

  let glVals: ptr<f64> = alloc(5 * 8) as ptr<f64>;
  for (let k: i32 = 0; k < 5; k += 1) {
    let xk: f64 = gaussLegendre5Node(0.0, 1.0, k);
    glVals[k] = xk * xk;
  }
  if (fabs(gaussLegendre5Integrate(0.0, 1.0, glVals) - (1.0 / 3.0)) > 1.0e-12) return -103;

  let lbPtr: usize = alloc(sizeof(LbfgsState));
  let lb: LbfgsState = (lbPtr as LbfgsState);
  let lbW: ptr<f64> = alloc(64 * 8) as ptr<f64>;
  lbfgsInit(lb, 2, 4, lbW);
  let lbX: ptr<f64> = alloc(2 * 8) as ptr<f64>; lbX[0] = 0.0; lbX[1] = 0.0;
  let lbG: ptr<f64> = alloc(2 * 8) as ptr<f64>;
  for (let it: i32 = 0; it < 20; it += 1) {
    lbG[0] = 2.0 * (lbX[0] - 2.0); lbG[1] = 2.0 * (lbX[1] + 1.0);
    if (lbfgsStep(lb, lbX, lbG, 0.5, 1.0e-7)) break;
  }
  if (fabs(lbX[0] - 2.0) > 1.0e-4) return -104;

  let lmX: ptr<f64> = alloc(8) as ptr<f64>; lmX[0] = 0.0;
  let lmR: ptr<f64> = alloc(8) as ptr<f64>; lmR[0] = -4.0;
  let lmJ: ptr<f64> = alloc(8) as ptr<f64>; lmJ[0] = 2.0;
  let lmW: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  if (!lmStepF64(1, 1, lmX, lmR, lmJ, 0.0, lmW) || fabs(lmX[0] - 2.0) > 1.0e-11) return -105;

  let fft2Re: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  let fft2Im: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  let fft2W: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  fft2Re[0] = 1.0; fft2Re[1] = 2.0; fft2Re[2] = 3.0; fft2Re[3] = 4.0;
  for (let i: i32 = 0; i < 4; i += 1) fft2Im[i] = 0.0;
  if (!fft2dRadix2F64(2, 2, fft2Re, fft2Im, fft2W, false)) return -106;
  if (!fft2dRadix2F64(2, 2, fft2Re, fft2Im, fft2W, true)) return -107;
  if (fabs(fft2Re[3] - 4.0) > 1.0e-10) return -108;

  // 13. TensorF32 + WGSL NN emission + Conv2d/MaxPool/Dropout/LayerNormBackward
  let t32a: usize = tf32Zeros(bump, 2, 2, 2, 1, 1);
  let t32b: usize = tf32Zeros(bump, 2, 2, 2, 1, 1);
  (t32a as TensorF32).dataPtr[0] = (2.0 as f32);
  (t32b as TensorF32).dataPtr[0] = (3.0 as f32);
  let t32c: usize = tf32Matmul(bump, t32a, t32b);
  if ((t32c as TensorF32).dataPtr[0] != ((6.0 as f32))) return -109;

  let plan: usize = tfCompile(tg);
  let wgslBuf: usize = alloc(4096);
  let wgslLen: i32 = tfEmitWgsl(plan, wgslBuf, 4096);
  if (wgslLen <= 0) return -110;

  let dLnX: ptr<f32> = alloc(32 * 4) as ptr<f32>;
  layerNormBackwardF32(hAct, 0 as ptr<f32>, hAct, dLnX, 0 as ptr<f32>, 0 as ptr<f32>, 4, 8, 1.0e-5 as f32);
  let cIn: ptr<f32> = alloc(9 * 4) as ptr<f32>;
  let cW: ptr<f32> = alloc(4 * 4) as ptr<f32>;
  let cOut: ptr<f32> = alloc(4 * 4) as ptr<f32>;
  for (let i: i32 = 0; i < 9; i += 1) cIn[i] = (1.0 as f32);
  for (let i: i32 = 0; i < 4; i += 1) cW[i] = (1.0 as f32);
  conv2dForwardF32(cIn, cW, 0 as ptr<f32>, cOut, 1, 3, 3, 1, 2, 2, 1, 0);
  if (cOut[0] != ((4.0 as f32))) return -111;
  let mpOut: ptr<f32> = alloc(4) as ptr<f32>;
  maxPool2dForwardF32(cOut, mpOut, 1, 2, 2, 2, 2);
  if (mpOut[0] != ((4.0 as f32))) return -112;
  let dropOut: ptr<f32> = alloc(4 * 4) as ptr<f32>;
  dropoutForwardF32(rng, cOut, dropOut, 0 as ptr<u8>, 4, (0.5 as f32), false);
  if (dropOut[0] != ((4.0 as f32))) return -113;

  // 14. PCA, Logistic Regression, KNN, NPY/Safetensors
  let pcaProj: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  let pcaEvals: ptr<f64> = alloc(2 * 8) as ptr<f64>;
  let pcaW: ptr<f64> = alloc(16 * 8) as ptr<f64>;
  let pcaX: ptr<f64> = alloc(8 * 8) as ptr<f64>;
  pcaX[0] = 1.0; pcaX[1] = 2.0; pcaX[2] = 2.0; pcaX[3] = 4.0;
  pcaX[4] = 3.0; pcaX[5] = 6.0; pcaX[6] = 4.0; pcaX[7] = 8.0;
  if (!pcaFitTransformF64(pcaX, 4, 2, 1, pcaProj, pcaEvals, pcaW)) return -114;

  let logY: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  logY[0] = 0.0; logY[1] = 0.0; logY[2] = 1.0; logY[3] = 1.0;
  let logW: ptr<f64> = alloc(3 * 8) as ptr<f64>;
  let logG: ptr<f64> = alloc(3 * 8) as ptr<f64>;
  logisticFitF64(pcaX, logY, 4, 2, logW, logG, 0.2, 0.01, 50);

  let knnLbl: ptr<i32> = alloc(4 * 4) as ptr<i32>;
  knnLbl[0] = 0; knnLbl[1] = 0; knnLbl[2] = 1; knnLbl[3] = 1;
  let knnQ: ptr<f64> = alloc(2 * 8) as ptr<f64>; knnQ[0] = 3.9; knnQ[1] = 7.9;
  let kD: ptr<f64> = alloc(3 * 8) as ptr<f64>;
  let kL: ptr<i32> = alloc(3 * 4) as ptr<i32>;
  let kV: ptr<i32> = alloc(2 * 4) as ptr<i32>;
  if (knnPredictClassF64(pcaX, knnLbl, 4, 2, knnQ, 3, 2, kD, kL, kV) != 1) return -115;

  let npyBuf: ptr<u8> = alloc(16) as ptr<u8>;
  store<u8>((npyBuf as usize) + ((0 as usize)), 0x93 as u8);
  store<u8>((npyBuf as usize) + ((1 as usize)), (78 as u8));
  store<u8>((npyBuf as usize) + ((2 as usize)), (85 as u8));
  store<u8>((npyBuf as usize) + ((3 as usize)), (77 as u8));
  store<u8>((npyBuf as usize) + ((4 as usize)), (80 as u8));
  store<u8>((npyBuf as usize) + ((5 as usize)), (89 as u8));
  store<u8>((npyBuf as usize) + ((6 as usize)), (1 as u8));
  store<u8>((npyBuf as usize) + ((8 as usize)), (4 as u8));
  store<u8>((npyBuf as usize) + ((10 as usize)), (60 as u8)); // '<'
  store<u8>((npyBuf as usize) + ((11 as usize)), (102 as u8)); // 'f'
  store<u8>((npyBuf as usize) + ((12 as usize)), (52 as u8)); // '4'
  let hdrPtr: usize = alloc(sizeof(NpyHeader));
  let hdr: NpyHeader = (hdrPtr as NpyHeader);
  if (!npyParseHeader(npyBuf, 16, hdr) || hdr.dataOffset != 14 || hdr.dtypeBytes != 4) return -116;

  let stBuf: ptr<u8> = alloc(16) as ptr<u8>;
  store<u8>((stBuf as usize) + ((0 as usize)), (4 as u8));
  if (safetensorsHeaderLen(stBuf, 16) != 4) return -117;

  // 15. SPIR-V NN emission, RFFT, PCHIP, RMSNorm/Conv2d/Attention Backprop, DecisionStump, Safetensors
  let spvBuf: usize = alloc(8192);
  let spvLen: i32 = tfEmitSpirv(plan, spvBuf, 8192);
  if (spvLen <= 20) return -118;

  let rfftIn: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  rfftIn[0] = 1.0; rfftIn[1] = 1.0; rfftIn[2] = 1.0; rfftIn[3] = 1.0;
  let rfftRe: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  let rfftIm: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  if (!rfftRadix2F64(4, rfftIn, rfftRe, rfftIm) || fabs(rfftRe[0] - 4.0) > 1.0e-10) return -119;

  let pchipD: ptr<f64> = alloc(3 * 8) as ptr<f64>;
  if (!pchipFitF64(ixs, iys, 3, pchipD)) return -120;
  if (fabs(pchipEvalF64(ixs, iys, pchipD, 3, 1.0) - 1.0) > 1.0e-11) return -121;

  rmsNormBackwardF32(hAct, 0 as ptr<f32>, hAct, dLnX, 0 as ptr<f32>, 4, 8, 1.0e-5 as f32);
  let cDx: ptr<f32> = alloc(9 * 4) as ptr<f32>; zeroGradF32(cDx, 9);
  let cDw: ptr<f32> = alloc(4 * 4) as ptr<f32>; zeroGradF32(cDw, 4);
  conv2dBackwardF32(cIn, cW, cOut, cDx, cDw, 0 as ptr<f32>, 1, 3, 3, 1, 2, 2, 1, 0);
  if (cDw[0] <= ((0.0 as f32))) return -122;

  let dQ: ptr<f32> = alloc(32 * 4) as ptr<f32>;
  let dK: ptr<f32> = alloc(32 * 4) as ptr<f32>;
  let dV: ptr<f32> = alloc(32 * 4) as ptr<f32>;
  let dSc: ptr<f32> = alloc(16 * 4) as ptr<f32>;
  scaledDotProductAttentionBackwardF32(hAct, hAct, hAct, scores, attnOut, dQ, dK, dV, dSc, 4, 4, 8, 8);

  let stumpPtr: usize = alloc(sizeof(DecisionStump));
  let stump: DecisionStump = (stumpPtr as DecisionStump);
  decisionStumpFitF64(pcaX, knnLbl, 4, 2, stump);
  if (decisionStumpPredict(stump, knnQ) != 1) return -123;

  // Safetensors JSON: {"w":{"data_offsets":[0,16]}} (28 bytes)
  let stJson: ptr<u8> = "{'w':{'data_offsets':[0,16]}}" as ptr<u8>;
  let stFull: ptr<u8> = alloc(64) as ptr<u8>;
  store<u8>((stFull as usize) + ((0 as usize)), (28 as u8));
  for (let i: i32 = 0; i < 28; i += 1) {
    let b: u8 = load<u8>((stJson as usize) + (i as usize));
    let ch: u8 = b;
    if (ch == (39 as u8)) ch = (34 as u8);
    store<u8>((stFull as usize) + ((8 + i) as usize), ch);
  }
  let offS: ptr<i32> = alloc(4) as ptr<i32>;
  let offE: ptr<i32> = alloc(4) as ptr<i32>;
  if (!safetensorsFindOffsets(stFull, 64, "w" as ptr<u8>, 1, offS, offE)) return -124;
  if (offS[0] != 36 || offE[0] != 52) return -125;

  // 16. SPIR-V OP_GELU & Multi-level DecisionTree (XOR)
  let tgG: usize = tgNew(8);
  let gx: i32 = tgInput(tgG, 0);
  let gg: i32 = tgGelu(tgG, gx);
  tgSetOutput(tgG, gg);
  let planG: usize = tfCompile(tgG);
  if (tfEmitSpirv(planG, spvBuf, 8192) <= 20) return -126;

  let dtPtr: usize = alloc(sizeof(DecisionTree));
  let dt: DecisionTree = (dtPtr as DecisionTree);
  let dtFeat: ptr<i32> = alloc(15 * 4) as ptr<i32>;
  let dtThresh: ptr<f64> = alloc(15 * 8) as ptr<f64>;
  let dtLeaf: ptr<i32> = alloc(15 * 4) as ptr<i32>;
  let dtWork: ptr<i32> = alloc(32 * 4) as ptr<i32>;
  let dtX: ptr<f64> = alloc(8 * 8) as ptr<f64>;
  dtX[0] = 0.0; dtX[1] = 0.0;
  dtX[2] = 0.0; dtX[3] = 1.0;
  dtX[4] = 1.0; dtX[5] = 0.0;
  dtX[6] = 1.0; dtX[7] = 1.0;
  let dtY: ptr<i32> = alloc(4 * 4) as ptr<i32>;
  dtY[0] = 0; dtY[1] = 1; dtY[2] = 1; dtY[3] = 0;
  decisionTreeFitF64(dt, 15, dtFeat, dtThresh, dtLeaf, dtX, dtY, 4, 2, 3, dtWork);
  let dtQ: ptr<f64> = alloc(2 * 8) as ptr<f64>;
  dtQ[0] = 0.0; dtQ[1] = 1.0;
  if (decisionTreePredict(dt, dtQ) != 1) return -127;
  dtQ[0] = 1.0; dtQ[1] = 1.0;
  if (decisionTreePredict(dt, dtQ) != 0) return -128;

  // 17. Graph-level OP_SOFTMAX, OP_LAYERNORM, OP_REDUCE_MAX, OP_WHERE + VJP
  let tg2: usize = tgNew(16);
  let x2: i32 = tgInputShape(tg2, 0, 1, 2);
  let sm2: i32 = tgSoftmax(tg2, x2);
  let ln2: i32 = tgLayerNorm(tg2, sm2);
  let rm2: i32 = tgReduceMax(tg2, ln2);
  let cnd2: i32 = tgConst(tg2, 1.0);
  let alt2: i32 = tgConst(tg2, 0.0);
  let wh2: i32 = tgWhere(tg2, cnd2, rm2, alt2);
  let sum2: i32 = tgSum(tg2, wh2);
  tgSetOutput(tg2, sum2);
  let x2In: ptr<f64> = alloc(2 * 8) as ptr<f64>; x2In[0] = 1.0; x2In[1] = 2.0;
  let x2Out: ptr<f64> = alloc(8) as ptr<f64>;
  let x2Gr: ptr<f64> = alloc(2 * 8) as ptr<f64>;
  tgEvalTape(tg2, x2In, x2Out);
  if (fabs(x2Out[0] - 1.0) > 1.0e-3) return -129;
  if (tfGrad(tg2, x2In, x2Gr) != 0) return -130;

  // 18. OP_CONV2D + VJP, LinearLayer + DataLoader, BackwardEuler stiff ODE, NPY/GGUF Q8_0
  let tgC: usize = tgNew(8);
  let cx: i32 = tgInputShape(tgC, 0, 3, 3);
  let cw: i32 = tgInputShape(tgC, 9, 2, 2);
  let cc: i32 = tgConv2d(tgC, cx, cw);
  let cs: i32 = tgSum(tgC, cc);
  tgSetOutput(tgC, cs);
  let cIn18: ptr<f64> = alloc(13 * 8) as ptr<f64>;
  for (let i: i32 = 0; i < 13; i += 1) cIn18[i] = 1.0;
  let cOut18: ptr<f64> = alloc(8) as ptr<f64>;
  let cGr18: ptr<f64> = alloc(13 * 8) as ptr<f64>;
  tgEvalTape(tgC, cIn18, cOut18);
  if (fabs(cOut18[0] - 16.0) > 1.0e-10) return -131;
  if (tfGrad(tgC, cIn18, cGr18) != 0 || fabs(cGr18[9] - 4.0) > 1.0e-10) return -132;

  let ll: usize = linearLayerNew(rng, 2, 2);
  let llOut: ptr<f32> = alloc(8 * 4) as ptr<f32>;
  let llDx: ptr<f32> = alloc(8 * 4) as ptr<f32>;
  let idxArr: ptr<i32> = alloc(4 * 4) as ptr<i32>;
  idxArr[0] = 0; idxArr[1] = 1; idxArr[2] = 2; idxArr[3] = 3;
  let bX: ptr<f32> = alloc(4 * 4) as ptr<f32>;
  let bY: ptr<f32> = alloc(2 * 4) as ptr<f32>;
  dataLoaderBatchF32(xXor, yXor, idxArr, 0, 2, 2, 1, bX, bY);
  linearLayerZeroGrad(ll);
  linearLayerForward(ll, bX, llOut, 2);
  linearLayerBackward(ll, bX, llOut, llDx, 2);
  linearLayerStepAdamW(ll, 1, (0.01 as f32), (0.01 as f32));

  // Stiff ODE dy/dt = -1000*y, y(0)=1, dt=0.1 -> y_1 = 1 / (1 + 100) = 1/101
  let beY: ptr<f64> = alloc(8) as ptr<f64>; beY[0] = 1.0;
  let beF: ptr<f64> = alloc(8) as ptr<f64>; beF[0] = -1000.0;
  let beJ: ptr<f64> = alloc(8) as ptr<f64>; beJ[0] = -1000.0;
  let beW: ptr<f64> = alloc(8) as ptr<f64>;
  let beR: ptr<f64> = alloc(8) as ptr<f64>;
  let beDy: ptr<f64> = alloc(8) as ptr<f64>;
  let beP: ptr<i32> = alloc(4) as ptr<i32>;
  if (!backwardEulerLinearStepF64(1, 0.1, beY, beF, beJ, beW, beR, beDy, beP)) return -133;
  if (fabs(beY[0] - (1.0 / 101.0)) > 1.0e-12) return -134;

  // GGUF Q8_0: f16 scale 1.0 (0x3C00) + weight[0] = 5 -> 5.0
  let qBuf: ptr<u8> = alloc(34) as ptr<u8>;
  store<u8>((qBuf as usize) + ((0 as usize)), 0x00 as u8);
  store<u8>((qBuf as usize) + ((1 as usize)), 0x3C as u8);
  store<u8>((qBuf as usize) + ((2 as usize)), (5 as u8));
  let qOut: ptr<f32> = alloc(32 * 4) as ptr<f32>;
  ggufDequantQ8_0(qBuf, 1, qOut);
  if (qOut[0] < ((4.99 as f32)) || qOut[0] > ((5.01 as f32))) return -135;

  let npyOut: ptr<f32> = alloc(4 * 4) as ptr<f32>;
  if (npyReadF32(npyBuf, 16, hdr, npyOut, 1) < 0) return -136;

  // 19. WGSL emission for OP_SOFTMAX, OP_LAYERNORM, OP_REDUCE_MAX, OP_WHERE, OP_CONV2D
  let plan2: usize = tfCompile(tg2);
  if (tfEmitWgsl(plan2, wgslBuf, 4096) <= 0) return -137;
  let planC: usize = tfCompile(tgC);
  if (tfEmitWgsl(planC, wgslBuf, 4096) <= 0) return -138;

  // 20. Dual math, DatasetF32, SciML (tfHvp, neuralOde, FNO), LLM (RoPE, SwiGLU, GQA, Flash, Sample, BPE, Q8/Q4), MATMUL+RELU fusion
  let dSlotA: ptr<f64> = alloc(16) as ptr<f64>; dSlotA[0] = 4.0; dSlotA[1] = 1.0;
  let dSlotOut: ptr<f64> = alloc(16) as ptr<f64>;
  dualSqrtInto(dSlotOut, dSlotA);
  if (fabs(dSlotOut[0] - 2.0) > 1.0e-12 || fabs(dSlotOut[1] - 0.25) > 1.0e-12) return -139;
  dSlotA[0] = 0.0; dSlotA[1] = 1.0;
  dualTanhInto(dSlotOut, dSlotA);
  if (fabs(dSlotOut[1] - 1.0) > 1.0e-12) return -140;

  let ds: usize = datasetF32New(xXor, yXor, 4, 2, 1, 2);
  if (datasetF32NextBatch(ds, bX, bY) != 2) return -141;
  datasetF32Reset(ds);

  // HVP of f(x) = 0.5 * x^2 -> H = 1.0, H * 3.0 = 3.0
  let tgH: usize = tgNew(8);
  let hx: i32 = tgInput(tgH, 0);
  let hSq: i32 = tgMul(tgH, hx, hx);
  let hHalf: i32 = tgConst(tgH, 0.5);
  let hOut: i32 = tgMul(tgH, hHalf, hSq);
  tgSetOutput(tgH, hOut);
  let hxIn: ptr<f64> = alloc(8) as ptr<f64>; hxIn[0] = 2.0;
  let hvIn: ptr<f64> = alloc(8) as ptr<f64>; hvIn[0] = 3.0;
  let hvOut: ptr<f64> = alloc(8) as ptr<f64>;
  if (tfHvp(tgH, hxIn, hvIn, hvOut) != 0 || fabs(hvOut[0] - 3.0) > 1.0e-4) return -142;

  // Neural ODE: y_{t+1} = y_t + u_t -> final = 1.0 + 3*0.5 = 2.5, dLoss/dy0 = 1.0
  let tgOde: usize = tgNew(8);
  let oy: i32 = tgInput(tgOde, 0);
  let ou: i32 = tgInput(tgOde, 1);
  let onext: i32 = tgAdd(tgOde, oy, ou);
  tgSetOutput(tgOde, onext);
  let oCtrl: ptr<f64> = alloc(3 * 8) as ptr<f64>;
  oCtrl[0] = 0.5; oCtrl[1] = 0.5; oCtrl[2] = 0.5;
  let oTraj: ptr<f64> = alloc(3 * 8) as ptr<f64>;
  let yFin: f64 = neuralOdeForward(tgOde, 1.0, oCtrl, 3, oTraj);
  if (fabs(yFin - 2.5) > 1.0e-10) return -143;
  let oDy0: ptr<f64> = alloc(8) as ptr<f64>;
  let oDu: ptr<f64> = alloc(3 * 8) as ptr<f64>;
  neuralOdeAdjoint(tgOde, 1.0, oCtrl, 3, 1.0, oDy0, oDu);
  if (fabs(oDy0[0] - 1.0) > 1.0e-10 || fabs(oDu[0] - 1.0) > 1.0e-10) return -144;

  // FNO 1D identity filter (all modes weight = 1 + 0i)
  let fnoX: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  fnoX[0] = 1.0; fnoX[1] = 2.0; fnoX[2] = 3.0; fnoX[3] = 4.0;
  let fnoWr: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  let fnoWi: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  for (let i: i32 = 0; i < 4; i += 1) { fnoWr[i] = 1.0; fnoWi[i] = 0.0; }
  let fnoY: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  let fnoW1: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  let fnoW2: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  if (!fnoSpectralFilter1d(4, 4, fnoX, fnoWr, fnoWi, fnoY, fnoW1, fnoW2) || fabs(fnoY[2] - 3.0) > 1.0e-10) return -145;

  // LLM: RoPE, SwiGLU, KV-Cache + GQA, Tiled Online-Softmax, Sampling, BPE, Q8/Q4 GEMV
  let ropeV: ptr<f32> = alloc(4 * 4) as ptr<f32>;
  ropeV[0] = (1.0 as f32); ropeV[1] = (0.0 as f32); ropeV[2] = (1.0 as f32); ropeV[3] = (0.0 as f32);
  applyRopeF32(ropeV, 4, 1, (10000.0 as f32));
  let swOut: ptr<f32> = alloc(4 * 4) as ptr<f32>;
  swigluForwardF32(ropeV, ropeV, swOut, 4);

  let kvc: usize = kvCacheNew(8, 2, 4);
  let kTmp: ptr<f32> = alloc(8 * 4) as ptr<f32>;
  let vTmp: ptr<f32> = alloc(8 * 4) as ptr<f32>;
  for (let i: i32 = 0; i < 8; i += 1) { kTmp[i] = (1.0 as f32); vTmp[i] = (i as f32); }
  kvCacheAppendF32(kvc, 0, kTmp, vTmp);
  let gqaQ: ptr<f32> = alloc(16 * 4) as ptr<f32>;
  for (let i: i32 = 0; i < 16; i += 1) gqaQ[i] = (1.0 as f32);
  let gqaOut: ptr<f32> = alloc(16 * 4) as ptr<f32>;
  let gqaSc: ptr<f32> = alloc(8 * 4) as ptr<f32>;
  gqaAttentionDecodeF32(gqaQ, kvc, 1, 4, gqaOut, gqaSc);
  if (gqaOut[1] < ((0.99 as f32)) || gqaOut[1] > ((1.01 as f32))) return -146;

  let tiledOut: ptr<f32> = alloc(32 * 4) as ptr<f32>;
  tiledOnlineSoftmaxAttentionF32(hAct, hAct, hAct, tiledOut, 4, 4, 8, 8, true);

  let smpIdx: ptr<i32> = alloc(4 * 4) as ptr<i32>;
  let smpProb: ptr<f32> = alloc(4 * 4) as ptr<f32>;
  let smpLogits: ptr<f32> = alloc(4 * 4) as ptr<f32>;
  smpLogits[0] = (0.0 as f32); smpLogits[1] = (10.0 as f32); smpLogits[2] = (0.0 as f32); smpLogits[3] = (0.0 as f32);
  if (sampleTopKTopPF32(rng, smpLogits, 4, 2, (0.9 as f32), (1.0 as f32), smpIdx, smpProb) != 1) return -147;

  let vocab: usize = vocabNew(16, 256);
  vocabAddPiece(vocab, "hi" as ptr<u8>, 2);
  vocabAddPiece(vocab, "!" as ptr<u8>, 1);
  let tokIds: ptr<i32> = alloc(4 * 4) as ptr<i32>;
  if (vocabEncodeGreedy(vocab, "hi!" as ptr<u8>, 3, tokIds, 4) != 2) return -148;
  let decBuf: ptr<u8> = alloc(8) as ptr<u8>;
  if (vocabDecode(vocab, tokIds, 2, decBuf, 8) != 3) return -149;

  // Fused Q8_0 GEMV & Q4_0 GEMV
  let qX: ptr<f32> = alloc(32 * 4) as ptr<f32>;
  for (let i: i32 = 0; i < 32; i += 1) qX[i] = (1.0 as f32);
  let qY: ptr<f32> = alloc(4) as ptr<f32>;
  gemvQ8_0F32(1, 1, qBuf, qX, qY);
  if (qY[0] < ((4.99 as f32)) || qY[0] > ((5.01 as f32))) return -150;

  let q4Buf: ptr<u8> = alloc(18) as ptr<u8>;
  store<u8>((q4Buf as usize) + ((0 as usize)), 0x00 as u8);
  store<u8>((q4Buf as usize) + ((1 as usize)), 0x3C as u8); // scale = 1.0
  for (let i: i32 = 0; i < 16; i += 1) store<u8>((q4Buf as usize) + ((2 + i) as usize), 0x88 as u8); // 0x88 -> (8-8, 8-8) = (0, 0)
  store<u8>((q4Buf as usize) + ((2 as usize)), 0x89 as u8); // low nibble 9 -> +1
  gemvQ4_0F32(1, 1, q4Buf, qX, qY);
  if (qY[0] < ((0.99 as f32)) || qY[0] > ((1.01 as f32))) return -151;

  // Fused TF_OP_MATMUL_RELU
  let tgMr: usize = tgNew(8);
  let mA: i32 = tgInputShape(tgMr, 0, 1, 2);
  let mB: i32 = tgInputShape(tgMr, 2, 2, 1);
  let mMm: i32 = tgMatmul(tgMr, mA, mB);
  let mRelu: i32 = tgRelu(tgMr, mMm);
  tgSetOutput(tgMr, mRelu);
  let planMr: usize = tfCompile(tgMr);
  let mrIn: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  mrIn[0] = 1.0; mrIn[1] = -2.0; mrIn[2] = 3.0; mrIn[3] = 2.0; // 1*3 + (-2)*2 = -1 -> relu = 0
  let mrOut: ptr<f64> = alloc(8) as ptr<f64>;
  tfRun(planMr, mrIn, mrOut);
  if (fabs(mrOut[0]) > 1.0e-12 || tfEmitWgsl(planMr, wgslBuf, 4096) <= 0) return -152;

  // 21. Box QP, Sparse LDLT/LU, ROS2 Stiff ODE, Exact HVP, & CasADi-style OptiProblem
  let qpH: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  qpH[0] = 1.0; qpH[1] = 0.0; qpH[2] = 0.0; qpH[3] = 1.0;
  let qpC: ptr<f64> = alloc(2 * 8) as ptr<f64>; qpC[0] = -3.0; qpC[1] = -3.0;
  let qpLb: ptr<f64> = alloc(2 * 8) as ptr<f64>; qpLb[0] = 0.0; qpLb[1] = 0.0;
  let qpUb: ptr<f64> = alloc(2 * 8) as ptr<f64>; qpUb[0] = 2.0; qpUb[1] = 2.0;
  let qpX: ptr<f64> = alloc(2 * 8) as ptr<f64>; qpX[0] = 0.5; qpX[1] = 0.5;
  let qpW: ptr<f64> = alloc(6 * 8) as ptr<f64>;
  qpSolveBoxF64(2, qpH, qpC, qpLb, qpUb, qpX, qpW, 50, 1.0e-9);
  if (fabs(qpX[0] - 2.0) > 1.0e-6 || fabs(qpX[1] - 2.0) > 1.0e-6) return -153;

  let csrA: usize = csrFromDense(2, 2, aCg, 1.0e-12); // [[4,1],[1,3]] x = [1,2] -> [1/11, 7/11]
  let ldltX: ptr<f64> = alloc(2 * 8) as ptr<f64>;
  let sluX: ptr<f64> = alloc(2 * 8) as ptr<f64>;
  if (!csrSolveLdltF64(csrA, bCg, ldltX) || fabs(ldltX[0] - (1.0 / 11.0)) > 1.0e-9) return -154;
  if (!csrSolveLuF64(csrA, bCg, sluX) || fabs(sluX[1] - (7.0 / 11.0)) > 1.0e-9) return -155;

  // ROS2 stiff ODE: dy/dt = -10*y, y(0)=1, dt=0.002 -> 1 accepted step
  let rosPtr: usize = alloc(sizeof(Ros2State));
  let ros: Ros2State = (rosPtr as Ros2State);
  let rosWr: ptr<f64> = alloc(6 * 8) as ptr<f64>;
  let rosPiv: ptr<i32> = alloc(4) as ptr<i32>;
  ros2Init(ros, 1, 0.002, 1.0e-3, 1.0e-5, rosWr, rosPiv);
  let rY: ptr<f64> = alloc(8) as ptr<f64>; rY[0] = 1.0;
  let rF0: ptr<f64> = alloc(8) as ptr<f64>; rF0[0] = -10.0;
  let rJ: ptr<f64> = alloc(8) as ptr<f64>; rJ[0] = -10.0;
  let rF1: ptr<f64> = alloc(8) as ptr<f64>;
  if (!ros2Stage1(ros, rY, rF0, rJ)) return -156;
  rF1[0] = -10.0 * ros.yStage[0];
  if (!ros2Stage2(ros, rY, rF1) || fabs(rY[0] - expF64(-0.02)) > 1.0e-4) return -157;

  // Exact HVP of f(x) = exp(x) at x=0 with v=2 -> H*v = exp(0)*2 = 2.0
  let tgHe: usize = tgNew(8);
  let hex: i32 = tgInput(tgHe, 0);
  let hee: i32 = tgInputShape(tgHe, 0, 1, 1);
  let heOut: i32 = tgExp(tgHe, hee);
  tgSetOutput(tgHe, heOut);
  let heX: ptr<f64> = alloc(8) as ptr<f64>; heX[0] = 0.0;
  let heV: ptr<f64> = alloc(8) as ptr<f64>; heV[0] = 2.0;
  let heRes: ptr<f64> = alloc(8) as ptr<f64>;
  if (tfHvpExact(tgHe, heX, heV, heRes) != 0 || fabs(heRes[0] - 2.0) > 1.0e-12) return -158;

  // OptiProblem: min (x0 - 2)^2 + (x1 - 2)^2  s.t. x0 + x1 - 2 = 0 -> [1, 1]
  let tgObj: usize = tgNew(16);
  let ox0: i32 = tgInput(tgObj, 0);
  let ox1: i32 = tgInput(tgObj, 1);
  let oc2: i32 = tgConst(tgObj, 2.0);
  let od0: i32 = tgSub(tgObj, ox0, oc2);
  let od1: i32 = tgSub(tgObj, ox1, oc2);
  let oSq: i32 = tgAdd(tgObj, tgMul(tgObj, od0, od0), tgMul(tgObj, od1, od1));
  tgSetOutput(tgObj, oSq);

  let tgEq: usize = tgNew(8);
  let ex0: i32 = tgInput(tgEq, 0);
  let ex1: i32 = tgInput(tgEq, 1);
  let ec2: i32 = tgConst(tgEq, 2.0);
  let eSum: i32 = tgSub(tgEq, tgAdd(tgEq, ex0, ex1), ec2);
  tgSetOutput(tgEq, eSum);

  let opti: usize = optiNew(2, 2, 0);
  optiSetBounds(opti, 0, 0.0, 5.0);
  optiSetBounds(opti, 1, 0.0, 5.0);
  optiMinimize(opti, tgObj);
  optiSubjectToEq(opti, tgEq);
  let optX: ptr<f64> = alloc(2 * 8) as ptr<f64>; optX[0] = 0.0; optX[1] = 0.0;
  let viol: f64 = optiSolve(opti, optX, 8, 25, 0.25, 1.0e-5);
  if (viol > 1.0e-4 || fabs(optX[0] - 1.0) > 1.0e-3 || fabs(optX[1] - 1.0) > 1.0e-3) return -159;

  // 22. Graph-colored Sparse Hessian & Trapezoidal Direct Collocation (ocpBuildTrapz1D)
  // tgObj = (x0-2)^2 + (x1-2)^2 -> diagonal Hessian [[2, 0], [0, 2]] -> 1 color!
  let hMask: ptr<u8> = alloc(4) as ptr<u8>;
  store<u8>((hMask as usize) + ((0 as usize)), (1 as u8));
  store<u8>((hMask as usize) + ((1 as usize)), (0 as u8));
  store<u8>((hMask as usize) + ((2 as usize)), (0 as u8));
  store<u8>((hMask as usize) + ((3 as usize)), (1 as u8));
  let hOut22: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  let nCol: i32 = tfSparseHessian(tgObj, optX, hMask, hOut22);
  if (nCol != 1 || fabs(hOut22[0] - 2.0) > 1.0e-10 || fabs(hOut22[3] - 2.0) > 1.0e-10) return -160;

  // Direct collocation: dx/dt = u, x(0)=0 -> x(1)=1 over 2 steps (dt=0.5)
  let ocp: usize = ocpBuildTrapz1D(2, 0.5, 0.0, 1.0, 0.1);
  let zOcp: ptr<f64> = alloc(6 * 8) as ptr<f64>;
  for (let i: i32 = 0; i < 6; i += 1) zOcp[i] = 0.0;
  let ocpViol: f64 = optiSolve(ocp, zOcp, 10, 30, 0.2, 1.0e-3);
  if (ocpViol > 1.0e-2 || fabs(zOcp[0]) > 1.0e-2 || zOcp[2] < 0.8) return -161;

  // 23. PINNs: Halton & LHS collocation samplers + Burgers PDE residual + adaptive loss
  let boxLo: ptr<f64> = alloc(16) as ptr<f64>;
  let boxHi: ptr<f64> = alloc(16) as ptr<f64>;
  boxLo[0] = -1.0; boxLo[1] = 0.0;
  boxHi[0] = 1.0;  boxHi[1] = 2.0;
  let halPts: ptr<f64> = alloc(8 * 2 * 8) as ptr<f64>;
  if (!pinnSampleHaltonBox(8, 2, boxLo, boxHi, halPts)) return -162;
  if (fabs(halPts[0] - 0.0) > 1.0e-12 || fabs(halPts[1] - (2.0 / 3.0)) > 1.0e-12) return -163;
  let lhsPts: ptr<f64> = alloc(8 * 2 * 8) as ptr<f64>;
  if (!pinnSampleLhsBox(rng, 8, 2, boxLo, boxHi, lhsPts)) return -164;
  for (let i: i32 = 0; i < 8; i += 1) {
    if (lhsPts[i * 2] < -1.0 || lhsPts[i * 2] > 1.0 || lhsPts[i * 2 + 1] < 0.0 || lhsPts[i * 2 + 1] > 2.0) return -165;
  }
  let bRes: f64 = pinnResidualBurgers1D(0.5, 2.0, -0.25, 0.0, 0.01); // 0.5 + 2*(-0.25) - 0 = 0
  if (fabs(bRes) > 1.0e-12) return -166;
  let wBal: f64 = pinnGradNormBalance(1.0, 4.0, 2.0, 0.5); // 0.5*1 + 0.5*(4/2) = 1.5
  if (fabs(wBal - 1.5) > 1.0e-12) return -167;

  // 24. Checkpointed & Stiff Neural ODEs + UDE + DeepONet
  // Reuse scalar scan graph `tgStep` (y_{t+1} = 0.5*y_t + u_t) over 4 steps with ckptStride=2
  let tgCk: usize = tgNew(8);
  let cInY: i32 = tgInput(tgCk, 0);
  let cInU: i32 = tgInput(tgCk, 1);
  let cHalf: i32 = tgConst(tgCk, 0.5);
  let cNext: i32 = tgAdd(tgCk, tgMul(tgCk, cHalf, cInY), cInU);
  tgSetOutput(tgCk, cNext);
  let ctrls4: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  ctrls4[0] = 1.0; ctrls4[1] = 2.0; ctrls4[2] = 0.5; ctrls4[3] = -1.0;
  let dC_full: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  let dC_ckpt: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  let dY0_full: ptr<f64> = alloc(8) as ptr<f64>;
  let dY0_ckpt: ptr<f64> = alloc(8) as ptr<f64>;
  neuralOdeAdjoint(tgCk, 1.0, ctrls4, 4, 1.0, dY0_full, dC_full);
  if (!neuralOdeCheckpointAdjoint(tgCk, 1.0, ctrls4, 4, 2, 1.0, dY0_ckpt, dC_ckpt)) return -168;
  if (fabs(dY0_full[0] - dY0_ckpt[0]) > 1.0e-12) return -169;
  for (let i: i32 = 0; i < 4; i += 1) {
    if (fabs(dC_full[i] - dC_ckpt[i]) > 1.0e-12) return -170;
  }

  // Stiff Neural ODE implicit adjoint: (I - h * J^T) * lam_0 = lam_1 with J = [[-2, 0], [0, -3]], h = 0.5 => [2*lam0 = 1, 2.5*lam1 = 1]
  let fJac: ptr<f64> = alloc(4 * 8) as ptr<f64>;
  fJac[0] = -2.0; fJac[1] = 0.0; fJac[2] = 0.0; fJac[3] = -3.0;
  let lam1: ptr<f64> = alloc(16) as ptr<f64>;
  let lam0: ptr<f64> = alloc(16) as ptr<f64>;
  lam1[0] = 1.0; lam1[1] = 1.0;
  if (!stiffNeuralOdeStepAdjoint(2, 0.5, fJac, lam1, lam0)) return -171;
  if (fabs(lam0[0] - 0.5) > 1.0e-12 || fabs(lam0[1] - 0.4) > 1.0e-12) return -172;

  // DeepONet eval + grad
  let brOut: ptr<f64> = alloc(24) as ptr<f64>;
  let trOut: ptr<f64> = alloc(24) as ptr<f64>;
  let dBr: ptr<f64> = alloc(24) as ptr<f64>;
  let dTr: ptr<f64> = alloc(24) as ptr<f64>;
  brOut[0] = 1.0; brOut[1] = 2.0; brOut[2] = 3.0;
  trOut[0] = 4.0; trOut[1] = -1.0; trOut[2] = 2.0;
  if (fabs(deeponetEval(brOut, trOut, 3, 0.5) - 8.5) > 1.0e-12) return -173;
  deeponetGrad(brOut, trOut, 3, 2.0, dBr, dTr);
  if (fabs(dBr[2] - 4.0) > 1.0e-12 || fabs(dTr[2] - 6.0) > 1.0e-12) return -174;

  // 25. SINDy sparse discovery (dx0/dt = -2*x0 + 0.5*x1^2, dx1/dt = x0*x1 - x1)
  let nS: i32 = 8;
  let X_sindy: ptr<f64> = alloc(8 * 2 * 8) as ptr<f64>;
  let dX_sindy: ptr<f64> = alloc(8 * 2 * 8) as ptr<f64>;
  let nF: i32 = sindyPolyFeatureCountDeg2(2); // 6 features: [1, x0, x1, x0^2, x0*x1, x1^2]
  let Theta: ptr<f64> = alloc(8 * 6 * 8) as ptr<f64>;
  let Xi: ptr<f64> = alloc(6 * 2 * 8) as ptr<f64>;
  for (let s: i32 = 0; s < nS; s += 1) {
    let x0: f64 = ((s as f64) - 3.5) * 0.4;
    let x1: f64 = ((s % 3) as f64) * 0.7 - 0.5;
    X_sindy[s * 2 + 0] = x0;
    X_sindy[s * 2 + 1] = x1;
    dX_sindy[s * 2 + 0] = -2.0 * x0 + 0.5 * x1 * x1;
    dX_sindy[s * 2 + 1] = x0 * x1 - x1;
  }
  if (sindyBuildPolyLibDeg2(X_sindy, nS, 2, Theta) != nF) return -175;
  if (!sindyFitStlsq(Theta, dX_sindy, nS, nF, 2, 0.1, 5, Xi)) return -176;
  // Target 0: Xi[1*2+0] == -2.0, Xi[5*2+0] == 0.5; Target 1: Xi[2*2+1] == -1.0, Xi[4*2+1] == 1.0
  if (fabs(Xi[1 * 2 + 0] + 2.0) > 1.0e-9 || fabs(Xi[5 * 2 + 0] - 0.5) > 1.0e-9) return -177;
  if (fabs(Xi[2 * 2 + 1] + 1.0) > 1.0e-9 || fabs(Xi[4 * 2 + 1] - 1.0) > 1.0e-9 || fabs(Xi[0]) > 1.0e-9) return -178;

  // 26. Symplectic Verlet (harmonic oscillator q'' = -q) & SDE & ODE Gauss-Newton fit
  let qV: ptr<f64> = alloc(8) as ptr<f64>;
  let pV: ptr<f64> = alloc(8) as ptr<f64>;
  let aPrev: ptr<f64> = alloc(8) as ptr<f64>;
  let aNext: ptr<f64> = alloc(8) as ptr<f64>;
  qV[0] = 1.0; pV[0] = 0.0;
  let dtV: f64 = 0.01;
  for (let st: i32 = 0; st < 100; st += 1) {
    aPrev[0] = -qV[0];
    symplecticVerletHalfKickDrift(1, dtV, qV, pV, aPrev);
    aNext[0] = -qV[0];
    symplecticVerletFinishKick(1, dtV, pV, aNext);
  }
  let hamEnergy: f64 = 0.5 * (qV[0] * qV[0] + pV[0] * pV[0]);
  if (fabs(hamEnergy - 0.5) > 1.0e-5) return -179;

  // SDE Euler-Maruyama & Milstein
  let sdeY: ptr<f64> = alloc(8) as ptr<f64>;
  let sdeDr: ptr<f64> = alloc(8) as ptr<f64>;
  let sdeDf: ptr<f64> = alloc(8) as ptr<f64>;
  let sdeOut: ptr<f64> = alloc(8) as ptr<f64>;
  sdeY[0] = 1.0; sdeDr[0] = -0.5; sdeDf[0] = 0.1;
  sdeEulerMaruyamaStep(rng, 1, 0.01, sdeY, sdeDr, sdeDf, sdeOut);
  let milOut: f64 = sdeMilsteinStep1D(rng, 0.01, 1.0, -0.5, 0.1, 0.1);
  if (sdeOut[0] <= 0.0 || milOut <= 0.0) return -180;

  // ODE Gauss-Newton parameter step: r = [2*(p-3), -1*(p-3)], J = [2, -1]^T -> deltaP = 3 - p
  let gnR: ptr<f64> = alloc(16) as ptr<f64>;
  let gnJ: ptr<f64> = alloc(16) as ptr<f64>;
  let gnDp: ptr<f64> = alloc(8) as ptr<f64>;
  let gnJtj: ptr<f64> = alloc(8) as ptr<f64>;
  let gnRhs: ptr<f64> = alloc(8) as ptr<f64>;
  let gnPiv: ptr<i32> = alloc(4) as ptr<i32>;
  gnR[0] = -4.0; gnR[1] = 2.0; // at p=1, true p=3 => r=[2*(1-3), -(1-3)]=[-4, 2]
  gnJ[0] = 2.0;  gnJ[1] = -1.0;
  if (!odeGaussNewtonStep(1, 2, gnR, gnJ, 0.0, gnDp, gnJtj, gnRhs, gnPiv)) return -181;
  if (fabs(gnDp[0] - 2.0) > 1.0e-12) return -182;

  // 27. Refinements: 2D PINN residuals, pinnWeightedLoss, udeCombineRhs, odeTrajectoryMse, SINDy poly+trig
  if (fabs(pinnResidualPoisson2D(1.0, 2.0, -3.0)) > 1.0e-12) return -183;
  if (fabs(pinnResidualHeat2D(0.5, 1.0, 1.5, 0.2)) > 1.0e-12) return -184;
  if (fabs(pinnResidualAdvDiff2D(0.3, 2.0, -1.0, 0.1, 0.5, 0.0, 0.0, 0.0)) > 1.0e-12) return -185;
  let wlArr: ptr<f64> = alloc(16) as ptr<f64>;
  wlArr[0] = 2.0; wlArr[1] = 2.0;
  let wl: f64 = pinnWeightedLoss(wlArr, 2, 0.5, wlArr, 2, 0.25, wlArr, 2, 0.25); // 4*(0.5+0.25+0.25)=4
  if (fabs(wl - 4.0) > 1.0e-12) return -186;
  let fPh: ptr<f64> = alloc(16) as ptr<f64>;
  let fNn: ptr<f64> = alloc(16) as ptr<f64>;
  let fUde: ptr<f64> = alloc(16) as ptr<f64>;
  fPh[0] = 1.0; fPh[1] = 2.0; fNn[0] = 4.0; fNn[1] = -2.0;
  udeCombineRhs(2, fPh, fNn, 0.5, fUde);
  if (fabs(fUde[0] - 3.0) > 1.0e-12 || fabs(fUde[1] - 1.0) > 1.0e-12) return -187;
  if (fabs(odeTrajectoryMse(fPh, fNn, 2) - 12.5) > 1.0e-12) return -188; // ((1-4)^2 + (2+2)^2)/2 = 25/2

  // SINDy poly+trig: dtheta/dt = -2*sin(theta) for 1D state (features: [1, x, x^2, sin(x), cos(x)])
  let nPt: i32 = sindyPolyTrigFeatureCountDeg2(1); // 5
  let X_tr: ptr<f64> = alloc(8 * 8) as ptr<f64>;
  let dX_tr: ptr<f64> = alloc(8 * 8) as ptr<f64>;
  let Th_tr: ptr<f64> = alloc(8 * 5 * 8) as ptr<f64>;
  let Xi_tr: ptr<f64> = alloc(5 * 8) as ptr<f64>;
  for (let s: i32 = 0; s < 8; s += 1) {
    let th: f64 = ((s as f64) - 3.5) * 0.35;
    X_tr[s] = th;
    dX_tr[s] = -2.0 * sinF64(th);
  }
  if (sindyBuildPolyTrigLibDeg2(X_tr, 8, 1, Th_tr) != nPt) return -189;
  if (!sindyFitStlsq(Th_tr, dX_tr, 8, nPt, 1, 0.1, 5, Xi_tr)) return -190;
  if (fabs(Xi_tr[3] + 2.0) > 1.0e-9 || fabs(Xi_tr[1]) > 1.0e-9 || fabs(Xi_tr[4]) > 1.0e-9) return -191;

  // Unused imports check (gemmF32, softmaxRowsF32, reluF32, reluBackwardF32)
  let dummyA: ptr<f32> = alloc(4 * 4) as ptr<f32>;
  let dummyB: ptr<f32> = alloc(4 * 4) as ptr<f32>;
  let dummyC: ptr<f32> = alloc(4 * 4) as ptr<f32>;
  gemmF32(2, 2, 2, (1.0 as f32), dummyA, dummyB, (0.0 as f32), dummyC);
  softmaxRowsF32(dummyC, dummyC, 2, 2);
  reluF32(dummyA, dummyB, 4);
  reluBackwardF32(dummyA, dummyB, dummyC, 4);

  return 0;
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Neural network kernels, layers, losses, optimizers, sampling, and transformer ops (`@modelscript/std/nn`).

export {
  expF32,
  logF32,
  tanhF32,
  cosF32,
  sinF32,
  powF32,
  rsqrtF32,
  sigmoidF64,
  sigmoidF32,
  reluF32,
  reluBackwardF32,
  leakyReluF32,
  sigmoidLayerF32,
  sigmoidBackwardF32,
  tanhLayerF32,
  tanhBackwardF32,
  siluF32,
  geluF32,
  softmaxRowsF32,
  logSoftmaxRowsF32,
} from "./activations";

export {
  linearForwardF32,
  linearBackwardF32,
  layerNormForwardF32,
  layerNormBackwardF32,
  rmsNormForwardF32,
  rmsNormBackwardF32,
  embeddingForwardF32,
  embeddingBackwardF32,
  scaledDotProductAttentionF32,
  scaledDotProductAttentionBackwardF32,
  conv2dForwardF32,
  conv2dBackwardF32,
  maxPool2dForwardF32,
  dropoutForwardF32,
} from "./layers";

export {
  mseLossF32,
  maeLossF32,
  huberLossF32,
  bceWithLogitsLossF32,
  crossEntropyLossF32,
} from "./losses";

export {
  SgdConfig,
  sgdStepF32,
  adamWStepF32,
  clipGradNormF32,
  zeroGradF32,
  cosineAnnealingLr,
} from "./optim";

export {
  randFillUniformF32,
  randFillNormalF32,
  initXavierUniformF32,
  initXavierNormalF32,
  initKaimingUniformF32,
  initKaimingNormalF32,
  shuffleI32,
  LinearLayer,
  linearLayerNew,
  linearLayerForward,
  linearLayerBackward,
  linearLayerZeroGrad,
  linearLayerStepAdamW,
  dataLoaderBatchF32,
  DatasetF32,
  datasetF32New,
  datasetF32Reset,
  datasetF32NextBatch,
} from "./module";

export {
  sampleGreedyF32,
  sampleTopKTopPF32,
} from "./sample";

export {
  applyRopeF32,
  swigluForwardF32,
  KvCacheF32,
  kvCacheNew,
  kvCacheAppendF32,
  gqaAttentionDecodeF32,
  tiledOnlineSoftmaxAttentionF32,
} from "./transformer";

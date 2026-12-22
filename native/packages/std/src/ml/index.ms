// SPDX-License-Identifier: AGPL-3.0-or-later
// Classical ML algorithms, metrics, preprocessing, and tokenization (`@modelscript/std/ml`).

export {
  argmaxF32,
  accuracyI32,
  accuracyLogitsF32,
  accuracyTensorLogitsF32,
  r2ScoreF64,
  binaryF1ScoreI32,
  confusionMatrixAdd,
} from "./metrics";

export {
  ridgeFitF64,
  linearPredictF64,
  kmeansFitF64,
  pcaFitTransformF64,
  logisticFitF64,
  knnPredictClassF64,
  DecisionStump,
  decisionStumpFitF64,
  decisionStumpPredict,
  DecisionTree,
  decisionTreeFitF64,
  decisionTreePredict,
} from "./models";

export {
  standardScalerFitF32,
  standardScalerTransformF32,
  minMaxScalerFitF32,
  minMaxScalerTransformF32,
  oneHotEncodeF32,
} from "./preprocess";

export {
  VocabTable,
  vocabNew,
  vocabAddPiece,
  vocabEncodeGreedy,
  vocabDecode,
} from "./tokenizer";

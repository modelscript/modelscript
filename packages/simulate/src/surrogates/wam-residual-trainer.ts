// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview Pure-TypeScript in-browser World Action Model (WAM) residual trainer.
 *
 * Trains a compact multi-layer perceptron (MLP) with tanh hidden activations
 * and linear output layer to learn unmodeled robot dynamics / residual torques:
 *
 *   tau_res = f_WAM(q, dq, u; phi)
 *
 * Designed to run inside a Web Worker or main thread in the browser with zero
 * external ML dependencies (no PyTorch/TensorFlow) and emit self-contained
 * Modelica equations via ModelicaSurrogateEmitter.emitWamResidualModelica().
 */

import { getSimulateWasmSync, type SimulateWasmExports } from "../wasm/simulate-wasm.js";

export interface WamTrainingDataset {
  /** Sample timestamps [s]. */
  times: number[];
  /** Ordered joint names corresponding to columns of q, dq, u, tauResidual. */
  jointNames: string[];
  /** Joint positions [N x nJoints]. */
  q: number[][];
  /** Joint velocities [N x nJoints]. */
  dq: number[][];
  /** Control inputs / commands [N x nInputs]. */
  u: number[][];
  /** Target residual torques/accelerations (tau_actual - tau_modelica) [N x nOutputs]. */
  tauResidual: number[][];
}

export interface WamTrainerConfig {
  /** Hidden layer widths (default: [24, 24]). */
  hiddenLayers?: number[] | undefined;
  /** Number of Adam epochs (default: 250). */
  epochs?: number | undefined;
  /** Mini-batch size (default: full-batch `nSamples`). */
  batchSize?: number | undefined;
  /** Adam learning rate (default: 0.015). */
  learningRate?: number | undefined;
  /** L2 weight decay (default: 1e-5). */
  l2Regularization?: number | undefined;
  /** Deterministic PRNG seed (default: 42). */
  seed?: number | undefined;
  /** Optional progress callback invoked every `progressInterval` epochs. */
  onProgress?: ((progress: WamTrainingProgress) => void) | undefined;
  /** Epoch interval for progress callbacks (default: 10). */
  progressInterval?: number | undefined;
}

export interface WamTrainingProgress {
  epoch: number;
  totalEpochs: number;
  mseLoss: number;
}

export interface WamDenseLayer {
  inDim: number;
  outDim: number;
  /** Row-major weights [outDim * inDim]. */
  weights: number[];
  /** Biases [outDim]. */
  biases: number[];
  activation: "tanh" | "linear";
}

export interface TrainedWamResidual {
  jointNames: string[];
  inputDim: number;
  outputDim: number;
  controlDim: number;
  /** Input feature names in order: q_*, dq_*, u_*. */
  inputNames: string[];
  /** Output feature names: tau_res_*. */
  outputNames: string[];
  inputMean: number[];
  inputStd: number[];
  outputMean: number[];
  outputStd: number[];
  layers: WamDenseLayer[];
  lossHistory: number[];
  finalMse: number;
  rSquared: number;
}

function createMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function sanitizeModelicaIdent(str: string, used?: Set<string>): string {
  const safe = (str || "ident").replace(/[^A-Za-z0-9_]/g, "_");
  let base = /^[0-9]/.test(safe) ? `_${safe}` : safe;
  if (!base) base = "ident";
  if (!used) return base;
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${base}_${suffix++}`;
  }
  used.add(candidate);
  return candidate;
}

function computeFeatureStats(matrix: number[][], dim: number): { mean: number[]; std: number[] } {
  const n = matrix.length;
  const mean = new Array<number>(dim).fill(0);
  const sumSq = new Array<number>(dim).fill(0);
  const std = new Array<number>(dim).fill(1);
  if (n === 0) return { mean, std };

  for (let i = 0; i < n; i++) {
    const row = matrix[i]!;
    for (let j = 0; j < dim; j++) {
      mean[j]! += row[j] ?? 0;
    }
  }
  for (let j = 0; j < dim; j++) {
    mean[j]! /= n;
  }

  for (let i = 0; i < n; i++) {
    const row = matrix[i]!;
    for (let j = 0; j < dim; j++) {
      const diff = (row[j] ?? 0) - mean[j]!;
      sumSq[j]! += diff * diff;
    }
  }
  for (let j = 0; j < dim; j++) {
    const s = Math.sqrt(sumSq[j]! / n);
    std[j] = s > 1e-8 ? s : 1.0;
  }

  return { mean, std };
}

export interface WamEvalScratch {
  input: Float64Array;
  layerActs: Float64Array[];
  output: number[];
}

export function createWamEvalScratch(model: TrainedWamResidual): WamEvalScratch {
  return {
    input: new Float64Array(model.inputDim),
    layerActs: model.layers.map((l) => new Float64Array(l.outDim)),
    output: new Array<number>(model.outputDim).fill(0),
  };
}

/**
 * Evaluates a trained WAM residual model on a single state-action point (q, dq, u).
 * Pass a reusable `scratch` buffer from `createWamEvalScratch` to avoid per-step allocations.
 */
export function evaluateWamResidual(
  model: TrainedWamResidual,
  q: number[],
  dq: number[],
  u: number[],
  scratch?: WamEvalScratch,
): number[] {
  const { inputDim, outputDim, inputMean, inputStd, outputMean, outputStd, layers } = model;
  const x = scratch ? scratch.input : new Float64Array(inputDim);
  const nJ = model.jointNames.length;
  const nU = model.controlDim;

  for (let i = 0; i < nJ; i++) {
    x[i] = ((q[i] ?? 0) - (inputMean[i] ?? 0)) / (inputStd[i] ?? 1);
    x[nJ + i] = ((dq[i] ?? 0) - (inputMean[nJ + i] ?? 0)) / (inputStd[nJ + i] ?? 1);
  }
  for (let i = 0; i < nU; i++) {
    x[2 * nJ + i] = ((u[i] ?? 0) - (inputMean[2 * nJ + i] ?? 0)) / (inputStd[2 * nJ + i] ?? 1);
  }

  let cur: Float64Array = x;
  for (let l = 0; l < layers.length; l++) {
    const layer = layers[l]!;
    const next = scratch ? scratch.layerActs[l]! : new Float64Array(layer.outDim);
    for (let o = 0; o < layer.outDim; o++) {
      let sum = layer.biases[o] ?? 0;
      const rowOffset = o * layer.inDim;
      for (let i = 0; i < layer.inDim; i++) {
        sum += (layer.weights[rowOffset + i] ?? 0) * cur[i]!;
      }
      next[o] = layer.activation === "tanh" ? Math.tanh(sum) : sum;
    }
    cur = next;
  }

  const out = scratch ? scratch.output : new Array<number>(outputDim);
  for (let o = 0; o < outputDim; o++) {
    out[o] = cur[o]! * (outputStd[o] ?? 1) + (outputMean[o] ?? 0);
  }
  return out;
}

function hasStandardWamActivations(layers: WamDenseLayer[]): boolean {
  if (layers.length === 0) return false;
  for (let l = 0; l < layers.length - 1; l++) {
    if (layers[l]!.activation !== "tanh") return false;
  }
  return layers[layers.length - 1]!.activation === "linear";
}

/**
 * Evaluates a trained WAM residual model across a batch of state-action points `(q, dq, u)`.
 * Delegates forward evaluation to `simulate.wasm`'s `wam_mlp_forward` when available,
 * falling back to pure TypeScript otherwise.
 */
export function evaluateWamResidualBatch(
  model: TrainedWamResidual,
  q: number[][],
  dq: number[][],
  u: number[][],
): number[][] {
  const nSamples = q.length;
  if (nSamples === 0) return [];

  const { inputDim, outputDim, inputMean, inputStd, outputMean, outputStd, layers } = model;
  const nJ = model.jointNames.length;
  const nU = model.controlDim;
  const w = getSimulateWasmSync();

  if (w && typeof w.wam_mlp_forward === "function" && hasStandardWamActivations(layers)) {
    const numLayers = layers.length;
    const layerDims = new Int32Array(numLayers + 1);
    layerDims[0] = layers[0]!.inDim;
    let totalWeights = 0;
    let totalBiases = 0;
    for (let l = 0; l < numLayers; l++) {
      const layer = layers[l]!;
      layerDims[l + 1] = layer.outDim;
      totalWeights += layer.outDim * layer.inDim;
      totalBiases += layer.outDim;
    }

    const normXFlat = new Float64Array(nSamples * inputDim);
    for (let s = 0; s < nSamples; s++) {
      const qi = q[s] ?? [];
      const dqi = dq[s] ?? [];
      const ui = u[s] ?? [];
      const base = s * inputDim;
      for (let i = 0; i < nJ; i++) {
        normXFlat[base + i] = ((qi[i] ?? 0) - (inputMean[i] ?? 0)) / (inputStd[i] ?? 1);
        normXFlat[base + nJ + i] = ((dqi[i] ?? 0) - (inputMean[nJ + i] ?? 0)) / (inputStd[nJ + i] ?? 1);
      }
      for (let i = 0; i < nU; i++) {
        normXFlat[base + 2 * nJ + i] = ((ui[i] ?? 0) - (inputMean[2 * nJ + i] ?? 0)) / (inputStd[2 * nJ + i] ?? 1);
      }
    }

    const packedWeights = new Float64Array(totalWeights);
    const packedBiases = new Float64Array(totalBiases);
    let wOff = 0;
    let bOff = 0;
    for (let l = 0; l < numLayers; l++) {
      const layer = layers[l]!;
      packedWeights.set(layer.weights, wOff);
      packedBiases.set(layer.biases, bOff);
      wOff += layer.outDim * layer.inDim;
      bOff += layer.outDim;
    }

    const xPtr = w.alloc(normXFlat.byteLength);
    const layerDimsPtr = w.alloc(layerDims.byteLength);
    const weightsPtr = w.alloc(packedWeights.byteLength);
    const biasesPtr = w.alloc(packedBiases.byteLength);
    const outYPtr = w.alloc(nSamples * outputDim * 8);

    try {
      new Float64Array(w.memory.buffer, xPtr, normXFlat.length).set(normXFlat);
      new Int32Array(w.memory.buffer, layerDimsPtr, layerDims.length).set(layerDims);
      new Float64Array(w.memory.buffer, weightsPtr, packedWeights.length).set(packedWeights);
      new Float64Array(w.memory.buffer, biasesPtr, packedBiases.length).set(packedBiases);

      w.wam_mlp_forward(xPtr, nSamples, layerDimsPtr, numLayers, weightsPtr, biasesPtr, 0, outYPtr);

      const yNormView = new Float64Array(w.memory.buffer, outYPtr, nSamples * outputDim);
      const results: number[][] = new Array(nSamples);
      for (let s = 0; s < nSamples; s++) {
        const row = new Array<number>(outputDim);
        const base = s * outputDim;
        for (let o = 0; o < outputDim; o++) {
          row[o] = yNormView[base + o]! * (outputStd[o] ?? 1) + (outputMean[o] ?? 0);
        }
        results[s] = row;
      }
      return results;
    } finally {
      if (xPtr) w.free(xPtr);
      if (layerDimsPtr) w.free(layerDimsPtr);
      if (weightsPtr) w.free(weightsPtr);
      if (biasesPtr) w.free(biasesPtr);
      if (outYPtr) w.free(outYPtr);
    }
  }

  const scratch = createWamEvalScratch(model);
  const results: number[][] = new Array(nSamples);
  for (let s = 0; s < nSamples; s++) {
    results[s] = evaluateWamResidual(model, q[s] ?? [], dq[s] ?? [], u[s] ?? [], scratch).slice();
  }
  return results;
}

function shuffleIndicesInPlace(indices: Int32Array, rand: () => number): void {
  for (let i = indices.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = indices[i]!;
    indices[i] = indices[j]!;
    indices[j] = tmp;
  }
}

interface WamMlpTrainingResult {
  finalWeights: Float64Array;
  finalBiases: Float64Array;
  lossHistory: number[];
  yPredNormFlat: Float64Array;
}

function trainWamMlpWasm(
  w: SimulateWasmExports,
  normXFlat: Float64Array,
  normYFlat: Float64Array,
  nSamples: number,
  inputDim: number,
  outputDim: number,
  layerDims: Int32Array,
  initWeights: Float64Array,
  totalWeights: number,
  totalBiases: number,
  epochs: number,
  effBatchSize: number,
  numBatches: number,
  useShuffle: boolean,
  lr: number,
  l2: number,
  rand: () => number,
  progressInterval: number,
  onProgress?: (progress: WamTrainingProgress) => void,
): WamMlpTrainingResult {
  const numLayers = layerDims.length - 1;
  const shuffleOrder = useShuffle ? Int32Array.from({ length: nSamples }, (_, i) => i) : null;

  const xPtr = w.alloc(nSamples * inputDim * 8);
  const yPtr = w.alloc(nSamples * outputDim * 8);
  const layerDimsPtr = w.alloc((numLayers + 1) * 4);
  const weightsPtr = w.alloc(totalWeights * 8);
  const biasesPtr = w.alloc(totalBiases * 8);
  const mWeightsPtr = w.alloc(totalWeights * 8);
  const vWeightsPtr = w.alloc(totalWeights * 8);
  const mBiasesPtr = w.alloc(totalBiases * 8);
  const vBiasesPtr = w.alloc(totalBiases * 8);
  const outYPtr = w.alloc(nSamples * outputDim * 8);
  const shufflePtr = useShuffle ? w.alloc(nSamples * 4) : 0;

  try {
    new Float64Array(w.memory.buffer, xPtr, nSamples * inputDim).set(normXFlat);
    new Float64Array(w.memory.buffer, yPtr, nSamples * outputDim).set(normYFlat);
    new Int32Array(w.memory.buffer, layerDimsPtr, numLayers + 1).set(layerDims);
    new Float64Array(w.memory.buffer, weightsPtr, totalWeights).set(initWeights);
    new Float64Array(w.memory.buffer, biasesPtr, totalBiases).fill(0);
    new Float64Array(w.memory.buffer, mWeightsPtr, totalWeights).fill(0);
    new Float64Array(w.memory.buffer, vWeightsPtr, totalWeights).fill(0);
    new Float64Array(w.memory.buffer, mBiasesPtr, totalBiases).fill(0);
    new Float64Array(w.memory.buffer, vBiasesPtr, totalBiases).fill(0);

    const lossHistory: number[] = [];
    let epochStepBase = 0;

    for (let epoch = 1; epoch <= epochs; epoch++) {
      if (shuffleOrder && shufflePtr) {
        shuffleIndicesInPlace(shuffleOrder, rand);
        new Int32Array(w.memory.buffer, shufflePtr, nSamples).set(shuffleOrder);
      }

      const mseNorm = w.wam_mlp_train_epoch(
        xPtr,
        yPtr,
        nSamples,
        effBatchSize,
        layerDimsPtr,
        numLayers,
        weightsPtr,
        biasesPtr,
        mWeightsPtr,
        vWeightsPtr,
        mBiasesPtr,
        vBiasesPtr,
        epochStepBase,
        lr,
        l2,
        0,
        shufflePtr,
      );
      epochStepBase += numBatches;
      lossHistory.push(mseNorm);

      if (onProgress && (epoch % progressInterval === 0 || epoch === epochs)) {
        onProgress({ epoch, totalEpochs: epochs, mseLoss: mseNorm });
      }
    }

    w.wam_mlp_forward(xPtr, nSamples, layerDimsPtr, numLayers, weightsPtr, biasesPtr, 0, outYPtr);

    const finalWeights = new Float64Array(totalWeights);
    finalWeights.set(new Float64Array(w.memory.buffer, weightsPtr, totalWeights));
    const finalBiases = new Float64Array(totalBiases);
    finalBiases.set(new Float64Array(w.memory.buffer, biasesPtr, totalBiases));
    const yPredNormFlat = new Float64Array(nSamples * outputDim);
    yPredNormFlat.set(new Float64Array(w.memory.buffer, outYPtr, nSamples * outputDim));

    return { finalWeights, finalBiases, lossHistory, yPredNormFlat };
  } finally {
    if (xPtr) w.free(xPtr);
    if (yPtr) w.free(yPtr);
    if (layerDimsPtr) w.free(layerDimsPtr);
    if (weightsPtr) w.free(weightsPtr);
    if (biasesPtr) w.free(biasesPtr);
    if (mWeightsPtr) w.free(mWeightsPtr);
    if (vWeightsPtr) w.free(vWeightsPtr);
    if (mBiasesPtr) w.free(mBiasesPtr);
    if (vBiasesPtr) w.free(vBiasesPtr);
    if (outYPtr) w.free(outYPtr);
    if (shufflePtr) w.free(shufflePtr);
  }
}

function trainWamMlpTS(
  normXFlat: Float64Array,
  normYFlat: Float64Array,
  nSamples: number,
  inputDim: number,
  outputDim: number,
  layerDims: Int32Array,
  initWeights: Float64Array,
  totalWeights: number,
  totalBiases: number,
  epochs: number,
  effBatchSize: number,
  useShuffle: boolean,
  lr: number,
  l2: number,
  rand: () => number,
  progressInterval: number,
  onProgress?: (progress: WamTrainingProgress) => void,
): WamMlpTrainingResult {
  const numLayers = layerDims.length - 1;
  const shuffleOrder = useShuffle ? Int32Array.from({ length: nSamples }, (_, i) => i) : null;

  const layers: {
    inDim: number;
    outDim: number;
    w: Float64Array;
    b: Float64Array;
    gw: Float64Array;
    gb: Float64Array;
    mw: Float64Array;
    vw: Float64Array;
    mb: Float64Array;
    vb: Float64Array;
    activation: "tanh" | "linear";
  }[] = [];

  let wOffset = 0;
  for (let l = 0; l < numLayers; l++) {
    const inDim = layerDims[l]!;
    const outDim = layerDims[l + 1]!;
    const wLen = outDim * inDim;
    const w = new Float64Array(wLen);
    w.set(initWeights.subarray(wOffset, wOffset + wLen));
    wOffset += wLen;
    layers.push({
      inDim,
      outDim,
      w,
      b: new Float64Array(outDim),
      gw: new Float64Array(wLen),
      gb: new Float64Array(outDim),
      mw: new Float64Array(wLen),
      vw: new Float64Array(wLen),
      mb: new Float64Array(outDim),
      vb: new Float64Array(outDim),
      activation: l < numLayers - 1 ? "tanh" : "linear",
    });
  }

  const acts: Float64Array[] = layers.map((l) => new Float64Array(l.outDim));
  const deltas: Float64Array[] = layers.map((l) => new Float64Array(l.outDim));

  const beta1 = 0.9;
  const beta2 = 0.999;
  const eps = 1e-8;
  const lossHistory: number[] = [];
  let stepT = 0;

  for (let epoch = 1; epoch <= epochs; epoch++) {
    if (shuffleOrder) {
      shuffleIndicesInPlace(shuffleOrder, rand);
    }

    let totalLoss = 0;

    for (let batchStart = 0; batchStart < nSamples; batchStart += effBatchSize) {
      const batchEnd = Math.min(nSamples, batchStart + effBatchSize);
      const curBatchCount = batchEnd - batchStart;
      const invScale = 2 / (curBatchCount * outputDim);

      for (const layer of layers) {
        layer.gw.fill(0);
        layer.gb.fill(0);
      }

      for (let idx = batchStart; idx < batchEnd; idx++) {
        const s = shuffleOrder ? shuffleOrder[idx]! : idx;
        const x0 = normXFlat.subarray(s * inputDim, (s + 1) * inputDim);
        const yOff = s * outputDim;

        // Forward pass
        let prev = x0;
        for (let l = 0; l < numLayers; l++) {
          const layer = layers[l]!;
          const out = acts[l]!;
          for (let o = 0; o < layer.outDim; o++) {
            let sum = layer.b[o]!;
            const rowOffset = o * layer.inDim;
            for (let i = 0; i < layer.inDim; i++) {
              sum += layer.w[rowOffset + i]! * prev[i]!;
            }
            out[o] = layer.activation === "tanh" ? Math.tanh(sum) : sum;
          }
          prev = out;
        }

        // Output loss & delta
        const lastIdx = numLayers - 1;
        const yPred = acts[lastIdx]!;
        const lastDelta = deltas[lastIdx]!;
        for (let o = 0; o < outputDim; o++) {
          const err = yPred[o]! - normYFlat[yOff + o]!;
          totalLoss += err * err;
          lastDelta[o] = err * invScale;
        }

        // Backward pass
        for (let l = lastIdx; l >= 0; l--) {
          const layer = layers[l]!;
          const delta = deltas[l]!;
          const inp = l === 0 ? x0 : acts[l - 1]!;

          for (let o = 0; o < layer.outDim; o++) {
            const d = delta[o]!;
            layer.gb[o]! += d;
            const rowOffset = o * layer.inDim;
            for (let i = 0; i < layer.inDim; i++) {
              layer.gw[rowOffset + i]! += d * inp[i]!;
            }
          }

          if (l > 0) {
            const prevDelta = deltas[l - 1]!;
            const prevAct = acts[l - 1]!;
            const prevLayer = layers[l - 1]!;
            for (let i = 0; i < layer.inDim; i++) {
              let sum = 0;
              for (let o = 0; o < layer.outDim; o++) {
                sum += layer.w[o * layer.inDim + i]! * delta[o]!;
              }
              if (prevLayer.activation === "tanh") {
                const a = prevAct[i]!;
                sum *= 1 - a * a;
              }
              prevDelta[i] = sum;
            }
          }
        }
      }

      // Adam step
      stepT += 1;
      const b1Corr = 1 - Math.pow(beta1, stepT);
      const b2Corr = 1 - Math.pow(beta2, stepT);
      for (const layer of layers) {
        for (let k = 0; k < layer.w.length; k++) {
          const g = layer.gw[k]! + l2 * layer.w[k]!;
          layer.mw[k] = beta1 * layer.mw[k]! + (1 - beta1) * g;
          layer.vw[k] = beta2 * layer.vw[k]! + (1 - beta2) * g * g;
          const mHat = layer.mw[k]! / b1Corr;
          const vHat = layer.vw[k]! / b2Corr;
          layer.w[k]! -= (lr * mHat) / (Math.sqrt(vHat) + eps);
        }
        for (let k = 0; k < layer.b.length; k++) {
          const g = layer.gb[k]!;
          layer.mb[k] = beta1 * layer.mb[k]! + (1 - beta1) * g;
          layer.vb[k] = beta2 * layer.vb[k]! + (1 - beta2) * g * g;
          const mHat = layer.mb[k]! / b1Corr;
          const vHat = layer.vb[k]! / b2Corr;
          layer.b[k]! -= (lr * mHat) / (Math.sqrt(vHat) + eps);
        }
      }
    }

    const mseNorm = totalLoss / (nSamples * outputDim);
    lossHistory.push(mseNorm);

    if (onProgress && (epoch % progressInterval === 0 || epoch === epochs)) {
      onProgress({ epoch, totalEpochs: epochs, mseLoss: mseNorm });
    }
  }

  // Forward pass across all samples for final normalized predictions
  const yPredNormFlat = new Float64Array(nSamples * outputDim);
  for (let s = 0; s < nSamples; s++) {
    let prev = normXFlat.subarray(s * inputDim, (s + 1) * inputDim);
    for (let l = 0; l < numLayers; l++) {
      const layer = layers[l]!;
      const out = acts[l]!;
      for (let o = 0; o < layer.outDim; o++) {
        let sum = layer.b[o]!;
        const rowOffset = o * layer.inDim;
        for (let i = 0; i < layer.inDim; i++) {
          sum += layer.w[rowOffset + i]! * prev[i]!;
        }
        out[o] = layer.activation === "tanh" ? Math.tanh(sum) : sum;
      }
      prev = out;
    }
    yPredNormFlat.set(prev, s * outputDim);
  }

  const finalWeights = new Float64Array(totalWeights);
  const finalBiases = new Float64Array(totalBiases);
  let wOff = 0;
  let bOff = 0;
  for (const layer of layers) {
    finalWeights.set(layer.w, wOff);
    finalBiases.set(layer.b, bOff);
    wOff += layer.w.length;
    bOff += layer.b.length;
  }

  return { finalWeights, finalBiases, lossHistory, yPredNormFlat };
}

/**
 * Trains a residual World Action Model (WAM) MLP using Adam.
 * Uses `simulate.wasm` (`wam_mlp_train_epoch` / `wam_mlp_forward`) when available,
 * with a pure TypeScript fallback when `getSimulateWasmSync()` returns `null`.
 */
export function trainWamResidual(dataset: WamTrainingDataset, config: WamTrainerConfig = {}): TrainedWamResidual {
  const nSamples = dataset.times.length;
  const nJ = dataset.jointNames.length;
  if (nSamples === 0 || nJ === 0) {
    throw new Error("WamTrainingDataset must contain at least one sample and one joint.");
  }

  const controlDim = dataset.u[0]?.length ?? nJ;
  const outputDim = dataset.tauResidual[0]?.length ?? nJ;
  const inputDim = 2 * nJ + controlDim;

  const hiddenLayers = config.hiddenLayers ?? [24, 24];
  const epochs = config.epochs ?? 250;
  const lr = config.learningRate ?? 0.015;
  const l2 = config.l2Regularization ?? 1e-5;
  const progressInterval = Math.max(1, config.progressInterval ?? 10);
  const rand = createMulberry32(config.seed ?? 42);

  const rawBatchSize = config.batchSize !== undefined ? Math.floor(config.batchSize) : 0;
  const effBatchSize = rawBatchSize > 0 && rawBatchSize < nSamples ? rawBatchSize : nSamples;
  const useShuffle = effBatchSize < nSamples;
  const numBatches = Math.ceil(nSamples / effBatchSize);

  // Build raw input and target matrices
  const rawX: number[][] = new Array(nSamples);
  const rawY: number[][] = new Array(nSamples);
  for (let i = 0; i < nSamples; i++) {
    const row = new Array<number>(inputDim);
    const qi = dataset.q[i] ?? [];
    const dqi = dataset.dq[i] ?? [];
    const ui = dataset.u[i] ?? [];
    for (let j = 0; j < nJ; j++) {
      row[j] = qi[j] ?? 0;
      row[nJ + j] = dqi[j] ?? 0;
    }
    for (let j = 0; j < controlDim; j++) {
      row[2 * nJ + j] = ui[j] ?? 0;
    }
    rawX[i] = row;
    rawY[i] = dataset.tauResidual[i] ?? new Array<number>(outputDim).fill(0);
  }

  const { mean: inputMean, std: inputStd } = computeFeatureStats(rawX, inputDim);
  const { mean: outputMean, std: outputStd } = computeFeatureStats(rawY, outputDim);

  const normXFlat = new Float64Array(nSamples * inputDim);
  const normYFlat = new Float64Array(nSamples * outputDim);
  for (let i = 0; i < nSamples; i++) {
    const xBase = i * inputDim;
    const yBase = i * outputDim;
    const rx = rawX[i]!;
    const ry = rawY[i]!;
    for (let j = 0; j < inputDim; j++) {
      normXFlat[xBase + j] = (rx[j]! - inputMean[j]!) / inputStd[j]!;
    }
    for (let j = 0; j < outputDim; j++) {
      normYFlat[yBase + j] = (ry[j]! - outputMean[j]!) / outputStd[j]!;
    }
  }

  // Initialize packed layer dimensions and Xavier/Glorot uniform weights
  const dims = [inputDim, ...hiddenLayers, outputDim];
  const numLayers = dims.length - 1;
  const layerDims = Int32Array.from(dims);
  let totalWeights = 0;
  let totalBiases = 0;
  for (let l = 0; l < numLayers; l++) {
    totalWeights += dims[l + 1]! * dims[l]!;
    totalBiases += dims[l + 1]!;
  }

  const initWeights = new Float64Array(totalWeights);
  let wInitOffset = 0;
  for (let l = 0; l < numLayers; l++) {
    const inDim = dims[l]!;
    const outDim = dims[l + 1]!;
    const limit = Math.sqrt(6 / (inDim + outDim));
    const count = outDim * inDim;
    for (let k = 0; k < count; k++) {
      initWeights[wInitOffset + k] = (rand() * 2 - 1) * limit;
    }
    wInitOffset += count;
  }

  const w = getSimulateWasmSync();
  const useWasm = w !== null && typeof w.wam_mlp_train_epoch === "function" && typeof w.wam_mlp_forward === "function";

  const { finalWeights, finalBiases, lossHistory, yPredNormFlat } = useWasm
    ? trainWamMlpWasm(
        w,
        normXFlat,
        normYFlat,
        nSamples,
        inputDim,
        outputDim,
        layerDims,
        initWeights,
        totalWeights,
        totalBiases,
        epochs,
        effBatchSize,
        numBatches,
        useShuffle,
        lr,
        l2,
        rand,
        progressInterval,
        config.onProgress,
      )
    : trainWamMlpTS(
        normXFlat,
        normYFlat,
        nSamples,
        inputDim,
        outputDim,
        layerDims,
        initWeights,
        totalWeights,
        totalBiases,
        epochs,
        effBatchSize,
        useShuffle,
        lr,
        l2,
        rand,
        progressInterval,
        config.onProgress,
      );

  const trainedLayers: WamDenseLayer[] = new Array(numLayers);
  let wReadOff = 0;
  let bReadOff = 0;
  for (let l = 0; l < numLayers; l++) {
    const inDim = dims[l]!;
    const outDim = dims[l + 1]!;
    const wLen = outDim * inDim;
    trainedLayers[l] = {
      inDim,
      outDim,
      weights: Array.from(finalWeights.subarray(wReadOff, wReadOff + wLen)),
      biases: Array.from(finalBiases.subarray(bReadOff, bReadOff + outDim)),
      activation: l < numLayers - 1 ? "tanh" : "linear",
    };
    wReadOff += wLen;
    bReadOff += outDim;
  }

  const usedJointIdents = new Set<string>();
  const safeJointNames = dataset.jointNames.map((n) => sanitizeModelicaIdent(n, usedJointIdents));
  const inputNames = [
    ...safeJointNames.map((n) => `q_${n}`),
    ...safeJointNames.map((n) => `dq_${n}`),
    ...Array.from({ length: controlDim }, (_, i) => `u_${safeJointNames[i] ?? i}`),
  ];
  const outputNames = Array.from({ length: outputDim }, (_, i) => `tau_res_${safeJointNames[i] ?? i}`);

  // Compute physical-unit MSE and R^2 from forward-pass predictions
  let ssRes = 0;
  let ssTot = 0;
  for (let i = 0; i < nSamples; i++) {
    const target = rawY[i]!;
    const yBase = i * outputDim;
    for (let o = 0; o < outputDim; o++) {
      const pred = yPredNormFlat[yBase + o]! * outputStd[o]! + outputMean[o]!;
      const e = pred - target[o]!;
      const d = target[o]! - outputMean[o]!;
      ssRes += e * e;
      ssTot += d * d;
    }
  }

  return {
    jointNames: [...dataset.jointNames],
    inputDim,
    outputDim,
    controlDim,
    inputNames,
    outputNames,
    inputMean,
    inputStd,
    outputMean,
    outputStd,
    layers: trainedLayers,
    lossHistory,
    finalMse: ssRes / (nSamples * outputDim),
    rSquared: ssTot > 1e-12 ? Math.max(0, 1 - ssRes / ssTot) : 1.0,
  };
}

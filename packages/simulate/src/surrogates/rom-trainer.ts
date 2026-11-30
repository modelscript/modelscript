// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Reduced Order Model (ROM) Trainer.
 *
 * Trains lightweight surrogate models from DoE datasets. Supports:
 *   - **Polynomial**: Least-squares fit of monomials up to degree d
 *   - **RBF**: Radial Basis Function interpolation (Gaussian kernel)
 *   - **MLP**: Multi-layer perceptron via backpropagation + Adam
 *
 * Pure TypeScript — no TensorFlow/ONNX dependencies.
 */

import { getDefaultWasmExports } from "@modelscript/runtime";
import type { ArenaDoEResult } from "../uq/doe.js";
import { getSimulateWasmSync, wasmCholeskySolve, wasmRbfGramMatrix } from "../wasm/simulate-wasm.js";
import { computeMultivariateBounds, type MultivariateBounds } from "./multivariate-bounds.js";

interface RomLuWasmExports {
  memory: WebAssembly.Memory;
  __new(bytes: number, id: number): number;
  __pin?(ptr: number): void;
  solveDenseMultiRhs(aPtr: number, bPtr: number, n: number, m: number, regularization: number, metaPtr: number): number;
}

interface RomLuScratch {
  wasm: RomLuWasmExports;
  capN: number;
  aPtr: number;
  bPtr: number;
  ipivPtr: number;
}

let romLuScratch: RomLuScratch | null = null;

function ensureRomLuScratch(wasm: RomLuWasmExports, n: number): RomLuScratch | null {
  if (!wasm || typeof wasm.__new !== "function") return null;
  if (romLuScratch && romLuScratch.wasm === wasm && romLuScratch.capN >= n) {
    return romLuScratch;
  }
  const capN = Math.max(n, 32);
  const alloc = (bytes: number): number => {
    const ptr = wasm.__new(bytes, 0);
    if (typeof wasm.__pin === "function") wasm.__pin(ptr);
    return ptr;
  };
  romLuScratch = {
    wasm,
    capN,
    aPtr: alloc(capN * capN * 8),
    bPtr: alloc(capN * 8),
    ipivPtr: alloc(capN * 4),
  };
  return romLuScratch;
}

export type { MultivariateBounds };

// ─────────────────────────────────────────────────────────────────────
// Public Interfaces
// ─────────────────────────────────────────────────────────────────────

export interface ROMTrainConfig {
  /** Training data from DoE. */
  data: ArenaDoEResult;
  /** ROM architecture. */
  architecture: "polynomial" | "rbf" | "mlp";
  /** MLP hidden layer sizes (default: [32, 16]). */
  hiddenLayers?: number[] | undefined;
  /** MLP activation (default: "tanh"). */
  activation?: "tanh" | "relu" | "sigmoid" | undefined;
  /** Polynomial degree (default: 2). */
  polynomialDegree?: number | undefined;
  /** RBF kernel (default: "gaussian"). */
  rbfKernel?: "gaussian" | "multiquadric" | undefined;
  /** Training epochs for MLP (default: 500). */
  epochs?: number | undefined;
  /** Learning rate for MLP (default: 0.001). */
  learningRate?: number | undefined;
  /** Validation split fraction (default: 0.2). */
  validationSplit?: number | undefined;
  /** PRNG seed (default: 42). */
  seed?: number | undefined;
  /** Progress callback. */
  onProgress?: ((epoch: number, trainLoss: number, valLoss: number) => void) | undefined;
  /**
   * Transient handling mode for transient DoE datasets:
   * - "final": Use only final steady-state / terminal values (default).
   * - "trajectory": Train on full dynamic trajectories across time (inputs augmented with 'time' dimension).
   */
  transientMode?: "final" | "trajectory" | undefined;
}

export interface ScalingParams {
  mean: number;
  std: number;
  min?: number | undefined;
  max?: number | undefined;
}

export type ROMWeights =
  | { type: "polynomial"; coefficients: number[][]; degree: number; nInputs: number }
  | {
      type: "rbf";
      centers: number[][];
      weights: number[][];
      epsilon: number;
      rbfKernel?: "gaussian" | "multiquadric" | undefined;
    }
  | {
      type: "mlp";
      layers: { W: number[][]; b: number[] }[];
      activation: string;
      layerActivations?: ("tanh" | "relu" | "sigmoid" | "silu" | "elu" | "linear")[] | undefined;
      layerNorms?: ({ gamma: number[]; beta: number[]; eps: number } | undefined)[] | undefined;
      outputClamp?: [number, number] | undefined;
    };

export interface TrainedROM {
  architecture: "polynomial" | "rbf" | "mlp";
  inputNames: string[];
  outputNames: string[];
  inputScaling: ScalingParams[];
  outputScaling: ScalingParams[];
  parameterBounds?: Record<string, { min: number; max: number }> | undefined;
  multivariateBounds?: MultivariateBounds | undefined;
  weights: ROMWeights;
  metrics: { trainMSE: number; valMSE: number; r2: number };
  lossCurve?: { epoch: number; trainLoss: number; valLoss: number }[] | undefined;
}

// ─────────────────────────────────────────────────────────────────────
// Normalization Utilities
// ─────────────────────────────────────────────────────────────────────

function computeScaling(data: number[][]): ScalingParams[] {
  if (data.length === 0) return [];
  const nCols = data[0]!.length;
  const result: ScalingParams[] = [];
  for (let j = 0; j < nCols; j++) {
    let sum = 0;
    let min = Infinity;
    let max = -Infinity;
    for (const row of data) {
      const v = row[j]!;
      sum += v;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    const mean = sum / data.length;
    let sumSq = 0;
    for (const row of data) sumSq += (row[j]! - mean) ** 2;
    const std = Math.sqrt(sumSq / data.length) || 1;
    result.push({
      mean,
      std,
      min: isFinite(min) ? min : undefined,
      max: isFinite(max) ? max : undefined,
    });
  }
  return result;
}

function normalize(data: number[][], scaling: ScalingParams[]): number[][] {
  return data.map((row) => row.map((v, j) => (v - scaling[j]!.mean) / scaling[j]!.std));
}

function splitData(
  inputs: number[][],
  outputs: number[][],
  valFrac: number,
  seed: number,
): { trainIn: number[][]; trainOut: number[][]; valIn: number[][]; valOut: number[][] } {
  const n = inputs.length;
  const indices = Array.from({ length: n }, (_, i) => i);
  // Simple seeded shuffle
  let s = seed;
  for (let i = n - 1; i > 0; i--) {
    s = ((s * 1664525 + 1013904223) >>> 0) % (i + 1);
    const tmp = indices[i]!;
    indices[i] = indices[s]!;
    indices[s] = tmp;
  }
  const nVal = Math.max(1, Math.floor(n * valFrac));
  const valIdx = new Set(indices.slice(0, nVal));
  const trainIn: number[][] = [],
    trainOut: number[][] = [];
  const valIn: number[][] = [],
    valOut: number[][] = [];
  for (let i = 0; i < n; i++) {
    if (valIdx.has(i)) {
      valIn.push(inputs[i]!);
      valOut.push(outputs[i]!);
    } else {
      trainIn.push(inputs[i]!);
      trainOut.push(outputs[i]!);
    }
  }
  return { trainIn, trainOut, valIn, valOut };
}

// ─────────────────────────────────────────────────────────────────────
// Polynomial Trainer
// ─────────────────────────────────────────────────────────────────────

function generateMonomials(nInputs: number, degree: number): number[][] {
  const monomials: number[][] = [];
  function enumerate(d: number, startIdx: number, current: number[]): void {
    monomials.push([...current]);
    if (d === 0) return;
    for (let i = startIdx; i < nInputs; i++) {
      current[i]!++;
      enumerate(d - 1, i, current);
      current[i]!--;
    }
  }
  enumerate(degree, 0, new Array(nInputs).fill(0));
  return monomials;
}

function evaluateMonomial(x: number[], powers: number[]): number {
  let result = 1;
  for (let i = 0; i < x.length; i++) {
    if (powers[i]! > 0) result *= Math.pow(x[i]!, powers[i]!);
  }
  return result;
}

function trainPolynomial(
  trainIn: number[][],
  trainOut: number[][],
  degree: number,
  nInputs: number,
): { coefficients: number[][]; monomials: number[][] } {
  const monomials = generateMonomials(nInputs, degree);
  const nBasis = monomials.length;
  const nOutputs = trainOut[0]!.length;
  const N = trainIn.length;

  // Build Vandermonde matrix Φ
  const Phi: number[][] = [];
  for (let i = 0; i < N; i++) {
    const row: number[] = [];
    for (const mono of monomials) {
      row.push(evaluateMonomial(trainIn[i]!, mono));
    }
    Phi.push(row);
  }

  // Solve Φᵀ Φ β = Φᵀ y via normal equations
  const coefficients: number[][] = [];
  for (let o = 0; o < nOutputs; o++) {
    // Build Φᵀ y
    const PhiTy = new Array<number>(nBasis).fill(0);
    for (let i = 0; i < N; i++) {
      for (let j = 0; j < nBasis; j++) {
        PhiTy[j]! += Phi[i]![j]! * trainOut[i]![o]!;
      }
    }
    // Build Φᵀ Φ
    const PhiTPhi: number[][] = Array.from({ length: nBasis }, () => new Array(nBasis).fill(0));
    for (let i = 0; i < N; i++) {
      for (let j = 0; j < nBasis; j++) {
        for (let k = 0; k <= j; k++) {
          const v = Phi[i]![j]! * Phi[i]![k]!;
          const rowJ = PhiTPhi[j]!;
          const rowK = PhiTPhi[k]!;
          rowJ[k] = (rowJ[k] ?? 0) + v;
          if (j !== k) rowK[j] = (rowK[j] ?? 0) + v;
        }
      }
    }
    // Regularize
    for (let j = 0; j < nBasis; j++) {
      const r = PhiTPhi[j]!;
      r[j] = (r[j] ?? 0) + 1e-10;
    }
    // Solve via Cholesky-like approach (simple Gaussian elimination)
    const beta = solveLinearSystem(PhiTPhi, PhiTy);
    coefficients.push(beta);
  }

  return { coefficients, monomials };
}

function solveLinearSystem(A: number[][], b: number[]): number[] {
  const n = A.length;
  if (n >= 12) {
    const wasm = getDefaultWasmExports() as RomLuWasmExports | null;
    if (wasm && typeof wasm.solveDenseMultiRhs === "function") {
      const s = ensureRomLuScratch(wasm, n);
      if (s) {
        const buf = wasm.memory.buffer;
        const aView = new Float64Array(buf, s.aPtr, n * n);
        for (let i = 0; i < n; i++) {
          const row = A[i]!;
          for (let j = 0; j < n; j++) aView[i * n + j] = row[j]!;
        }
        const bView = new Float64Array(buf, s.bPtr, n);
        for (let i = 0; i < n; i++) bView[i] = b[i]!;
        wasm.solveDenseMultiRhs(n, 1, s.aPtr, s.bPtr, s.ipivPtr, 0.0);
        const out = new Float64Array(wasm.memory.buffer, s.bPtr, n);
        return Array.from(out);
      }
    }
  }
  const aug: number[][] = A.map((row, i) => [...row, b[i]!]);
  for (let col = 0; col < n; col++) {
    // Pivot
    let maxRow = col;
    for (let row = col + 1; row < n; row++) {
      if (Math.abs(aug[row]![col]!) > Math.abs(aug[maxRow]![col]!)) maxRow = row;
    }
    [aug[col], aug[maxRow]] = [aug[maxRow]!, aug[col]!];
    const pivotRow = aug[col]!;
    const pivot = pivotRow[col]!;
    if (Math.abs(pivot) < 1e-15) continue;
    for (let j = col; j <= n; j++) pivotRow[j] = pivotRow[j]! / pivot;
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const rowArr = aug[row]!;
      const factor = rowArr[col]!;
      for (let j = col; j <= n; j++) rowArr[j] = rowArr[j]! - factor * pivotRow[j]!;
    }
  }
  return aug.map((row) => row[n]!);
}

// ─────────────────────────────────────────────────────────────────────
// RBF Trainer
// ─────────────────────────────────────────────────────────────────────

function trainRBF(
  trainIn: number[][],
  trainOut: number[][],
  kernel: "gaussian" | "multiquadric",
): { centers: number[][]; weights: number[][]; epsilon: number } {
  const N = trainIn.length;
  const nOutputs = trainOut[0]!.length;

  // Use all training points as centers
  const centers = trainIn;

  // Compute epsilon as average distance between centers
  let totalDist = 0;
  let count = 0;
  for (let i = 0; i < Math.min(N, 100); i++) {
    for (let j = i + 1; j < Math.min(N, 100); j++) {
      let d = 0;
      for (let k = 0; k < trainIn[0]!.length; k++) {
        d += (trainIn[i]![k]! - trainIn[j]![k]!) ** 2;
      }
      totalDist += Math.sqrt(d);
      count++;
    }
  }
  const epsilon = count > 0 ? totalDist / count : 1;

  // Fast-path: build flat Gaussian Gram matrix and solve via Cholesky in simulate.wasm
  if (kernel === "gaussian" && N > 0) {
    const dim = trainIn[0]!.length;
    const flatX = new Float64Array(N * dim);
    for (let i = 0; i < N; i++) {
      for (let d = 0; d < dim; d++) flatX[i * dim + d] = trainIn[i]![d]!;
    }
    const shapeEps = epsilon > 1e-12 ? 1.0 / (Math.SQRT2 * epsilon) : 1.0;
    const KFlat = wasmRbfGramMatrix(flatX, N, dim, 0, shapeEps, 1e-8);
    if (KFlat) {
      const weights: number[][] = [];
      let allSolved = true;
      for (let o = 0; o < nOutputs; o++) {
        const yVec = new Float64Array(N);
        for (let i = 0; i < N; i++) yVec[i] = trainOut[i]![o]!;
        const wSol = wasmCholeskySolve(KFlat, yVec, N);
        if (!wSol) {
          allSolved = false;
          break;
        }
        weights.push(Array.from(wSol));
      }
      if (allSolved) {
        return { centers, weights, epsilon };
      }
    }
  }

  // Build kernel matrix K
  const K: number[][] = [];
  for (let i = 0; i < N; i++) {
    const row: number[] = [];
    for (let j = 0; j < N; j++) {
      let r2 = 0;
      for (let k = 0; k < trainIn[0]!.length; k++) {
        r2 += (trainIn[i]![k]! - centers[j]![k]!) ** 2;
      }
      if (kernel === "gaussian") {
        row.push(Math.exp(-r2 / (2 * epsilon * epsilon)));
      } else {
        row.push(Math.sqrt(r2 + epsilon * epsilon));
      }
    }
    K.push(row);
  }

  // Regularize
  for (let i = 0; i < N; i++) {
    const row = K[i]!;
    row[i] = (row[i] ?? 0) + 1e-8;
  }

  // Solve K w = y for each output
  const weights: number[][] = [];
  for (let o = 0; o < nOutputs; o++) {
    const y = trainOut.map((row) => row[o]!);
    weights.push(
      solveLinearSystem(
        K.map((r) => [...r]),
        y,
      ),
    );
  }

  return { centers, weights, epsilon };
}

// ─────────────────────────────────────────────────────────────────────
// MLP Trainer (Backpropagation + Adam)
// ─────────────────────────────────────────────────────────────────────

type ActivationFn = (x: number) => number;
type ActivationDeriv = (x: number) => number;

function getActivation(name: string): { fn: ActivationFn; deriv: ActivationDeriv } {
  switch (name) {
    case "linear":
      return { fn: (x) => x, deriv: () => 1 };
    case "relu":
      return { fn: (x) => Math.max(0, x), deriv: (x) => (x > 0 ? 1 : 0) };
    case "sigmoid":
      return {
        fn: (x) => 1 / (1 + Math.exp(-x)),
        deriv: (x) => {
          const s = 1 / (1 + Math.exp(-x));
          return s * (1 - s);
        },
      };
    case "silu":
      return {
        fn: (x) => x / (1 + Math.exp(-x)),
        deriv: (x) => {
          const s = 1 / (1 + Math.exp(-x));
          return s + x * s * (1 - s);
        },
      };
    case "elu":
      return {
        fn: (x) => (x >= 0 ? x : Math.exp(x) - 1),
        deriv: (x) => (x >= 0 ? 1 : Math.exp(x)),
      };
    default: // tanh
      return { fn: Math.tanh, deriv: (x) => 1 - Math.tanh(x) ** 2 };
  }
}

function trainMLP(
  trainIn: number[][],
  trainOut: number[][],
  valIn: number[][],
  valOut: number[][],
  hiddenLayers: number[],
  activation: string,
  epochs: number,
  lr: number,
  seed: number,
  onProgress?: (epoch: number, trainLoss: number, valLoss: number) => void,
): { layers: { W: number[][]; b: number[] }[]; lossCurve: { epoch: number; trainLoss: number; valLoss: number }[] } {
  const nIn = trainIn[0]!.length;
  const nOut = trainOut[0]!.length;
  const sizes = [nIn, ...hiddenLayers, nOut];
  const nLayers = sizes.length - 1;
  const act = getActivation(activation);

  // Xavier initialization
  let s = seed;
  const rand = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return (s / 4294967296) * 2 - 1;
  };

  const layers: { W: number[][]; b: number[] }[] = [];
  for (let l = 0; l < nLayers; l++) {
    const fanIn = sizes[l]!;
    const fanOut = sizes[l + 1]!;
    const scale = Math.sqrt(2 / (fanIn + fanOut));
    const W: number[][] = [];
    for (let i = 0; i < fanOut; i++) {
      const row: number[] = [];
      for (let j = 0; j < fanIn; j++) row.push(rand() * scale);
      W.push(row);
    }
    layers.push({ W, b: new Array(fanOut).fill(0) });
  }

  const beta1 = 0.9,
    beta2 = 0.999,
    eps = 1e-8;
  let t = 0;

  let totalParams = 0;
  const layerOffsets: number[] = [];
  for (let l = 0; l < nLayers; l++) {
    layerOffsets.push(totalParams);
    const { W, b } = layers[l]!;
    totalParams += W.length * (W[0]?.length ?? 0) + b.length;
  }

  const simWasm = totalParams > 0 && Number.isFinite(lr) && lr >= 0 ? getSimulateWasmSync() : null;
  const paramsPtr = simWasm ? simWasm.alloc(totalParams * 8) : 0;
  const gradsPtr = simWasm ? simWasm.alloc(totalParams * 8) : 0;
  const mPtr = simWasm ? simWasm.alloc(totalParams * 8) : 0;
  const vPtr = simWasm ? simWasm.alloc(totalParams * 8) : 0;

  // TS fallback Adam state (only allocated when WASM kernel is unavailable)
  const mW = simWasm ? [] : layers.map((l) => l.W.map((r) => new Array(r.length).fill(0)));
  const vW = simWasm ? [] : layers.map((l) => l.W.map((r) => new Array(r.length).fill(0)));
  const mb = simWasm ? [] : layers.map((l) => new Array(l.b.length).fill(0));
  const vb = simWasm ? [] : layers.map((l) => new Array(l.b.length).fill(0));

  const lossCurve: { epoch: number; trainLoss: number; valLoss: number }[] = [];

  try {
    if (simWasm) {
      const pView = new Float64Array(simWasm.memory.buffer, paramsPtr, totalParams);
      let off = 0;
      for (let l = 0; l < nLayers; l++) {
        const { W, b } = layers[l]!;
        for (let i = 0; i < W.length; i++) {
          const Wrow = W[i]!;
          for (let j = 0; j < Wrow.length; j++) pView[off++] = Wrow[j]!;
        }
        for (let i = 0; i < b.length; i++) pView[off++] = b[i]!;
      }
      new Float64Array(simWasm.memory.buffer, mPtr, totalParams).fill(0);
      new Float64Array(simWasm.memory.buffer, vPtr, totalParams).fill(0);
    }

    for (let epoch = 0; epoch < epochs; epoch++) {
      let trainLoss = 0;

      for (let s = 0; s < trainIn.length; s++) {
        t++;
        // Forward pass
        const activations: number[][] = [trainIn[s]!];
        const preActivations: number[][] = [];

        for (let l = 0; l < nLayers; l++) {
          const input = activations[l]!;
          const { W, b } = layers[l]!;
          const pre: number[] = [];
          const post: number[] = [];
          for (let i = 0; i < W.length; i++) {
            let z = b[i]!;
            for (let j = 0; j < input.length; j++) z += W[i]![j]! * input[j]!;
            pre.push(z);
            post.push(l < nLayers - 1 ? act.fn(z) : z); // Linear output layer
          }
          preActivations.push(pre);
          activations.push(post);
        }

        // Loss
        const output = activations[nLayers]!;
        const target = trainOut[s]!;
        const delta: number[] = [];
        for (let i = 0; i < nOut; i++) {
          const err = output[i]! - target[i]!;
          trainLoss += err * err;
          delta.push((2 * err) / nOut);
        }

        // Backward pass
        let currentDelta = delta;
        if (simWasm) {
          const gView = new Float64Array(simWasm.memory.buffer, gradsPtr, totalParams);
          for (let l = nLayers - 1; l >= 0; l--) {
            const input = activations[l]!;
            const { W } = layers[l]!;
            const pre = preActivations[l]!;
            const localDelta = l < nLayers - 1 ? currentDelta.map((d, i) => d * act.deriv(pre[i]!)) : currentDelta;
            const nextDelta = new Array(input.length).fill(0);
            let off = layerOffsets[l]!;
            for (let i = 0; i < W.length; i++) {
              const Wrow = W[i]!;
              const ld = localDelta[i]!;
              for (let j = 0; j < input.length; j++) {
                nextDelta[j] += ld * Wrow[j]!;
                gView[off++] = ld * input[j]!;
              }
            }
            for (let i = 0; i < W.length; i++) {
              gView[off++] = localDelta[i]!;
            }
            currentDelta = nextDelta;
          }

          const ok = simWasm.opt_adam_step(
            totalParams,
            t,
            lr,
            beta1,
            beta2,
            eps,
            0.0,
            0,
            paramsPtr,
            gradsPtr,
            mPtr,
            vPtr,
            0,
            0,
            0,
          );
          if (ok !== 1) {
            throw new Error("[rom-trainer] opt_adam_step returned failure");
          }

          const pView = new Float64Array(simWasm.memory.buffer, paramsPtr, totalParams);
          let off = 0;
          for (let l = 0; l < nLayers; l++) {
            const { W, b } = layers[l]!;
            for (let i = 0; i < W.length; i++) {
              const Wrow = W[i]!;
              for (let j = 0; j < Wrow.length; j++) Wrow[j] = pView[off++]!;
            }
            for (let i = 0; i < b.length; i++) b[i] = pView[off++]!;
          }
        } else {
          for (let l = nLayers - 1; l >= 0; l--) {
            const input = activations[l]!;
            const { W, b } = layers[l]!;
            const pre = preActivations[l]!;

            // Apply activation derivative (skip for output layer)
            const localDelta = l < nLayers - 1 ? currentDelta.map((d, i) => d * act.deriv(pre[i]!)) : currentDelta;

            // Compute gradients and propagate
            const nextDelta = new Array(input.length).fill(0);
            for (let i = 0; i < W.length; i++) {
              for (let j = 0; j < input.length; j++) {
                const gW = localDelta[i]! * input[j]!;
                // Adam update for W
                const mWRow = mW[l]![i]!;
                const vWRow = vW[l]![i]!;
                mWRow[j] = beta1 * (mWRow[j] ?? 0) + (1 - beta1) * gW;
                vWRow[j] = beta2 * (vWRow[j] ?? 0) + (1 - beta2) * gW * gW;
                const mHat = (mWRow[j] ?? 0) / (1 - Math.pow(beta1, t));
                const vHat = (vWRow[j] ?? 0) / (1 - Math.pow(beta2, t));
                const Wrow = W[i]!;
                nextDelta[j] += localDelta[i]! * Wrow[j]!;
                Wrow[j] = (Wrow[j] ?? 0) - (lr * mHat) / (Math.sqrt(vHat) + eps);
              }
              // Adam update for b
              const gB = localDelta[i]!;
              const mbArr = mb[l]!;
              const vbArr = vb[l]!;
              mbArr[i] = beta1 * (mbArr[i] ?? 0) + (1 - beta1) * gB;
              vbArr[i] = beta2 * (vbArr[i] ?? 0) + (1 - beta2) * gB * gB;
              const mBHat = (mbArr[i] ?? 0) / (1 - Math.pow(beta1, t));
              const vBHat = (vbArr[i] ?? 0) / (1 - Math.pow(beta2, t));
              b[i] = (b[i] ?? 0) - (lr * mBHat) / (Math.sqrt(vBHat) + eps);
            }
            currentDelta = nextDelta;
          }
        }
      }

      trainLoss /= trainIn.length;

      // Validation loss
      let valLoss = 0;
      for (let s = 0; s < valIn.length; s++) {
        let a = valIn[s]!;
        for (let l = 0; l < nLayers; l++) {
          const { W, b } = layers[l]!;
          const next: number[] = [];
          for (let i = 0; i < W.length; i++) {
            let z = b[i]!;
            for (let j = 0; j < a.length; j++) z += W[i]![j]! * a[j]!;
            next.push(l < nLayers - 1 ? act.fn(z) : z);
          }
          a = next;
        }
        for (let i = 0; i < nOut; i++) valLoss += (a[i]! - valOut[s]![i]!) ** 2;
      }
      valLoss /= Math.max(valIn.length, 1);

      onProgress?.(epoch, trainLoss, valLoss);
      lossCurve.push({ epoch, trainLoss, valLoss });
    }
  } finally {
    if (simWasm) {
      simWasm.free(paramsPtr);
      simWasm.free(gradsPtr);
      simWasm.free(mPtr);
      simWasm.free(vPtr);
    }
  }

  return { layers, lossCurve };
}

// ─────────────────────────────────────────────────────────────────────
// Main Entry Point
// ─────────────────────────────────────────────────────────────────────

/**
 * Train a Reduced Order Model from a DoE dataset.
 */
export function trainROM(config: ROMTrainConfig): TrainedROM {
  const { data, architecture } = config;

  // Extract inputs and outputs
  let rawInputs: number[][];
  let rawOutputs: number[][];
  const inputNames = [...data.inputNames];

  if (
    config.transientMode === "trajectory" &&
    data.isTransient &&
    data.snapshotTimes &&
    data.snapshotTimes.length > 0
  ) {
    rawInputs = [];
    rawOutputs = [];
    inputNames.push("time");
    const times = data.snapshotTimes;
    const trajectories = data.outputs as number[][][];
    for (let i = 0; i < data.inputs.length; i++) {
      const p = data.inputs[i]!;
      const traj = trajectories[i]!;
      for (let k = 0; k < times.length && k < traj.length; k++) {
        rawInputs.push([...p, times[k]!]);
        rawOutputs.push(traj[k]!);
      }
    }
  } else {
    rawInputs = data.inputs;
    rawOutputs = data.isTransient
      ? (data.outputs as number[][][]).map((traj) => traj[traj.length - 1]!)
      : (data.outputs as number[][]);
  }

  // Compute normalization
  const inputScaling = computeScaling(rawInputs);
  const outputScaling = computeScaling(rawOutputs);
  const normInputs = normalize(rawInputs, inputScaling);
  const normOutputs = normalize(rawOutputs, outputScaling);

  // Split
  const valFrac = config.validationSplit ?? 0.2;
  const seed = config.seed ?? 42;
  const { trainIn, trainOut, valIn, valOut } = splitData(normInputs, normOutputs, valFrac, seed);

  let weights: ROMWeights;
  let lossCurve: { epoch: number; trainLoss: number; valLoss: number }[] | undefined;

  switch (architecture) {
    case "polynomial": {
      const degree = config.polynomialDegree ?? 2;
      const nInputs = inputNames.length;
      const { coefficients } = trainPolynomial(trainIn, trainOut, degree, nInputs);
      weights = { type: "polynomial", coefficients, degree, nInputs };
      break;
    }
    case "rbf": {
      const kernel = config.rbfKernel ?? "gaussian";
      const result = trainRBF(trainIn, trainOut, kernel);
      weights = { type: "rbf", rbfKernel: kernel, ...result };
      break;
    }
    case "mlp": {
      const hiddenLayers = config.hiddenLayers ?? [32, 16];
      const activation = config.activation ?? "tanh";
      const epochs = config.epochs ?? 500;
      const lr = config.learningRate ?? 0.001;
      const result = trainMLP(
        trainIn,
        trainOut,
        valIn,
        valOut,
        hiddenLayers,
        activation,
        epochs,
        lr,
        seed,
        config.onProgress,
      );
      weights = { type: "mlp", layers: result.layers, activation };
      lossCurve = result.lossCurve;
      break;
    }
  }

  // Compute final metrics
  const { trainMSE, valMSE, r2 } = computeMetrics(
    weights,
    trainIn,
    trainOut,
    valIn,
    valOut,
    architecture,
    config,
    inputNames,
  );

  // Compute parameter bounds for extrapolation guardrails
  const parameterBounds: Record<string, { min: number; max: number }> = {};
  for (let i = 0; i < inputNames.length; i++) {
    const sc = inputScaling[i];
    if (sc && sc.min !== undefined && sc.max !== undefined) {
      parameterBounds[inputNames[i]!] = { min: sc.min, max: sc.max };
    }
  }

  // Compute multivariate ellipsoid bounds
  let multivariateBounds: MultivariateBounds | undefined;
  try {
    if (rawInputs.length > 0 && rawInputs[0]!.length > 0) {
      multivariateBounds = computeMultivariateBounds(rawInputs);
    }
  } catch {
    // Fall back gracefully if samples are degenerate
  }

  const result: TrainedROM = {
    architecture,
    inputNames,
    outputNames: data.outputNames,
    inputScaling,
    outputScaling,
    parameterBounds,
    multivariateBounds,
    weights,
    metrics: { trainMSE, valMSE, r2 },
  };
  if (lossCurve) {
    result.lossCurve = lossCurve;
  }
  return result;
}

/** Evaluate a trained ROM on a single normalized input. */
export function evaluateROM(rom: TrainedROM, rawInput: number[]): number[] {
  // Normalize input
  const normInput = rawInput.map((v, i) => (v - rom.inputScaling[i]!.mean) / rom.inputScaling[i]!.std);

  let normOutput: number[];

  switch (rom.weights.type) {
    case "polynomial": {
      const w = rom.weights;
      const monomials = generateMonomials(w.nInputs, w.degree);
      normOutput = w.coefficients.map((coeffs) => {
        let sum = 0;
        for (let j = 0; j < monomials.length; j++) {
          sum += coeffs[j]! * evaluateMonomial(normInput, monomials[j]!);
        }
        return sum;
      });
      break;
    }
    case "rbf": {
      const w = rom.weights;
      const isMultiquadric = w.rbfKernel === "multiquadric";
      normOutput = w.weights.map((wVec) => {
        let sum = 0;
        for (let j = 0; j < w.centers.length; j++) {
          let r2 = 0;
          for (let k = 0; k < normInput.length; k++) {
            r2 += (normInput[k]! - w.centers[j]![k]!) ** 2;
          }
          const phi = isMultiquadric
            ? Math.sqrt(r2 + w.epsilon * w.epsilon)
            : Math.exp(-r2 / (2 * w.epsilon * w.epsilon));
          sum += wVec[j]! * phi;
        }
        return sum;
      });
      break;
    }
    case "mlp": {
      const w = rom.weights;
      const defaultAct = getActivation(w.activation);
      let a = normInput;
      for (let l = 0; l < w.layers.length; l++) {
        const { W, b } = w.layers[l]!;
        const layerActName = w.layerActivations?.[l];
        const layerAct = layerActName
          ? getActivation(layerActName)
          : l < w.layers.length - 1
            ? defaultAct
            : getActivation("linear");
        const next: number[] = [];
        for (let i = 0; i < W.length; i++) {
          let z = b[i]!;
          for (let j = 0; j < a.length; j++) z += W[i]![j]! * a[j]!;
          next.push(z);
        }
        const ln = w.layerNorms?.[l];
        if (ln) {
          const mean = next.reduce((acc, v) => acc + v, 0) / Math.max(1, next.length);
          const variance = next.reduce((acc, v) => acc + (v - mean) * (v - mean), 0) / Math.max(1, next.length);
          const invStd = 1 / Math.sqrt(variance + ln.eps);
          for (let i = 0; i < next.length; i++) {
            next[i] = (next[i]! - mean) * invStd * (ln.gamma[i] ?? 1.0) + (ln.beta[i] ?? 0.0);
          }
        }
        for (let i = 0; i < next.length; i++) {
          next[i] = layerAct.fn(next[i]!);
        }
        a = next;
      }
      normOutput = a;
      break;
    }
  }

  // Denormalize output and apply optional Clip clamp
  const denorm = normOutput.map((v, i) => v * rom.outputScaling[i]!.std + rom.outputScaling[i]!.mean);
  if (rom.weights.type === "mlp" && rom.weights.outputClamp) {
    const [lo, hi] = rom.weights.outputClamp;
    return denorm.map((v) => Math.min(hi, Math.max(lo, v)));
  }
  return denorm;
}

function computeMetrics(
  weights: ROMWeights,
  trainIn: number[][],
  trainOut: number[][],
  valIn: number[][],
  valOut: number[][],
  architecture: string,
  config: ROMTrainConfig,
  inputNames: string[],
): { trainMSE: number; valMSE: number; r2: number } {
  // Build a temporary ROM for evaluation
  const tempROM: TrainedROM = {
    architecture: architecture as TrainedROM["architecture"],
    inputNames,
    outputNames: config.data.outputNames,
    inputScaling: inputNames.map(() => ({ mean: 0, std: 1 })),
    outputScaling: config.data.outputNames.map(() => ({ mean: 0, std: 1 })),
    weights,
    metrics: { trainMSE: 0, valMSE: 0, r2: 0 },
  };

  const mse = (inputs: number[][], targets: number[][]): number => {
    let total = 0;
    for (let i = 0; i < inputs.length; i++) {
      const pred = evaluateROM(tempROM, inputs[i]!);
      for (let j = 0; j < pred.length; j++) total += (pred[j]! - targets[i]![j]!) ** 2;
    }
    return total / Math.max(inputs.length, 1);
  };

  const trainMSE = mse(trainIn, trainOut);
  const valMSE = mse(valIn, valOut);

  // R² on validation set
  let ssRes = 0,
    ssTot = 0;
  const nOut = valOut[0]?.length ?? 1;
  const means = new Array(nOut).fill(0);
  for (const row of valOut) for (let j = 0; j < nOut; j++) means[j] += row[j]! / valOut.length;
  for (let i = 0; i < valIn.length; i++) {
    const pred = evaluateROM(tempROM, valIn[i]!);
    for (let j = 0; j < nOut; j++) {
      ssRes += (valOut[i]![j]! - pred[j]!) ** 2;
      ssTot += (valOut[i]![j]! - means[j]) ** 2;
    }
  }
  const r2 = ssTot > 0 ? 1 - ssRes / ssTot : 0;

  return { trainMSE, valMSE, r2 };
}

// ─────────────────────────────────────────────────────────────────────
// Interoperability & Export (ONNX, PyTorch, Serialization)
// ─────────────────────────────────────────────────────────────────────

export interface OnnxTensorProto {
  name: string;
  dims: number[];
  dataType: "FLOAT32" | "FLOAT64";
  data: number[];
}

export interface OnnxNodeProto {
  opType: "Gemm" | "MatMul" | "Relu" | "Tanh" | "Sigmoid" | "Add" | "Sub" | "Mul" | "Div";
  inputs: string[];
  outputs: string[];
  name?: string | undefined;
}

export interface OnnxGraphExport {
  producerName: string;
  modelFormat: "ONNX-v1.14";
  metadataProps?: Record<string, string> | undefined;
  graph: {
    name: string;
    inputs: { name: string; dims: (number | string)[] }[];
    outputs: { name: string; dims: (number | string)[] }[];
    nodes: OnnxNodeProto[];
    initializers: OnnxTensorProto[];
  };
}

/**
 * Export a trained ROM (MLP) to an ONNX graph structure with embedded weights and normalization.
 */
export function exportROMToONNX(rom: TrainedROM, modelName = "ROM_Surrogate"): OnnxGraphExport {
  const nodes: OnnxNodeProto[] = [];
  const initializers: OnnxTensorProto[] = [];

  const nIn = rom.inputNames.length;
  const nOut = rom.outputNames.length;

  if (rom.weights.type !== "mlp") {
    throw new Error(`ONNX graph export currently supports 'mlp' architecture, received '${rom.weights.type}'`);
  }

  const mlp = rom.weights;

  // Add initializers for input mean and std
  initializers.push({
    name: "input_mean",
    dims: [1, nIn],
    dataType: "FLOAT64",
    data: rom.inputScaling.map((s) => s.mean),
  });
  initializers.push({
    name: "input_std",
    dims: [1, nIn],
    dataType: "FLOAT64",
    data: rom.inputScaling.map((s) => s.std),
  });

  // Node: sub mean -> div std
  nodes.push({
    opType: "Sub",
    inputs: ["input", "input_mean"],
    outputs: ["norm_sub"],
    name: "norm_sub",
  });
  nodes.push({
    opType: "Div",
    inputs: ["norm_sub", "input_std"],
    outputs: ["norm_in"],
    name: "norm_div",
  });

  let currentActivation = "norm_in";

  for (let l = 0; l < mlp.layers.length; l++) {
    const layer = mlp.layers[l]!;
    const wName = `W_${l}`;
    const bName = `b_${l}`;
    const fanOut = layer.W.length;
    const fanIn = layer.W[0]!.length;

    // Flatten W row-major
    const wFlat: number[] = [];
    for (let i = 0; i < fanOut; i++) {
      for (let j = 0; j < fanIn; j++) {
        wFlat.push(layer.W[i]![j]!);
      }
    }

    initializers.push({
      name: wName,
      dims: [fanOut, fanIn],
      dataType: "FLOAT64",
      data: wFlat,
    });
    initializers.push({
      name: bName,
      dims: [fanOut],
      dataType: "FLOAT64",
      data: [...layer.b],
    });

    const gemmOut = `gemm_${l}`;
    nodes.push({
      opType: "Gemm",
      inputs: [currentActivation, wName, bName],
      outputs: [gemmOut],
      name: `Gemm_${l}`,
    });

    if (l < mlp.layers.length - 1) {
      const actOut = `act_${l}`;
      let opType: OnnxNodeProto["opType"] = "Tanh";
      if (mlp.activation === "relu") opType = "Relu";
      else if (mlp.activation === "sigmoid") opType = "Sigmoid";

      nodes.push({
        opType,
        inputs: [gemmOut],
        outputs: [actOut],
        name: `${opType}_${l}`,
      });
      currentActivation = actOut;
    } else {
      currentActivation = gemmOut;
    }
  }

  // Denormalization
  initializers.push({
    name: "output_mean",
    dims: [1, nOut],
    dataType: "FLOAT64",
    data: rom.outputScaling.map((s) => s.mean),
  });
  initializers.push({
    name: "output_std",
    dims: [1, nOut],
    dataType: "FLOAT64",
    data: rom.outputScaling.map((s) => s.std),
  });

  nodes.push({
    opType: "Mul",
    inputs: [currentActivation, "output_std"],
    outputs: ["unnorm_mul"],
    name: "unnorm_mul",
  });
  nodes.push({
    opType: "Add",
    inputs: ["unnorm_mul", "output_mean"],
    outputs: ["output"],
    name: "unnorm_add",
  });

  return {
    producerName: "ModelScript",
    modelFormat: "ONNX-v1.14",
    metadataProps: {
      inputNames: rom.inputNames.join(","),
      outputNames: rom.outputNames.join(","),
    },
    graph: {
      name: modelName,
      inputs: [{ name: "input", dims: ["batch_size", nIn] }],
      outputs: [{ name: "output", dims: ["batch_size", nOut] }],
      nodes,
      initializers,
    },
  };
}

/**
 * Export a trained ROM to a self-contained PyTorch Python script.
 */
export function exportROMToPyTorch(rom: TrainedROM, className = "SurrogateModel"): string {
  if (rom.weights.type !== "mlp") {
    throw new Error(`PyTorch export currently supports 'mlp' architecture, received '${rom.weights.type}'`);
  }
  const mlp = rom.weights;
  const inMeans = rom.inputScaling.map((s) => s.mean);
  const inStds = rom.inputScaling.map((s) => s.std);
  const outMeans = rom.outputScaling.map((s) => s.mean);
  const outStds = rom.outputScaling.map((s) => s.std);

  const actMap: Record<string, string> = {
    tanh: "nn.Tanh()",
    relu: "nn.ReLU()",
    sigmoid: "nn.Sigmoid()",
  };
  const actModule = actMap[mlp.activation] ?? "nn.Tanh()";

  const lines: string[] = [
    `# Auto-generated by ModelScript Surrogate Pipeline`,
    `import torch`,
    `import torch.nn as nn`,
    ``,
    `class ${className}(nn.Module):`,
    `    def __init__(self):`,
    `        super().__init__()`,
    `        self.register_buffer("in_mean", torch.tensor(${JSON.stringify(inMeans)}, dtype=torch.float64))`,
    `        self.register_buffer("in_std", torch.tensor(${JSON.stringify(inStds)}, dtype=torch.float64))`,
    `        self.register_buffer("out_mean", torch.tensor(${JSON.stringify(outMeans)}, dtype=torch.float64))`,
    `        self.register_buffer("out_std", torch.tensor(${JSON.stringify(outStds)}, dtype=torch.float64))`,
    ``,
  ];

  for (let l = 0; l < mlp.layers.length; l++) {
    const layer = mlp.layers[l]!;
    const fanOut = layer.W.length;
    const fanIn = layer.W[0]!.length;
    lines.push(`        self.fc${l} = nn.Linear(${fanIn}, ${fanOut}, dtype=torch.float64)`);
    lines.push(`        with torch.no_grad():`);
    lines.push(`            self.fc${l}.weight.copy_(torch.tensor(${JSON.stringify(layer.W)}, dtype=torch.float64))`);
    lines.push(`            self.fc${l}.bias.copy_(torch.tensor(${JSON.stringify(layer.b)}, dtype=torch.float64))`);
    if (l < mlp.layers.length - 1) {
      lines.push(`        self.act${l} = ${actModule}`);
    }
  }

  lines.push(``);
  lines.push(`    def forward(self, x: torch.Tensor) -> torch.Tensor:`);
  lines.push(`        x = (x - self.in_mean) / self.in_std`);
  for (let l = 0; l < mlp.layers.length; l++) {
    lines.push(`        x = self.fc${l}(x)`);
    if (l < mlp.layers.length - 1) {
      lines.push(`        x = self.act${l}(x)`);
    }
  }
  lines.push(`        return x * self.out_std + self.out_mean`);
  lines.push(``);

  return lines.join("\n");
}

/**
 * Serialize a trained ROM to JSON.
 */
export function saveROM(rom: TrainedROM): string {
  return JSON.stringify(rom, null, 2);
}

/**
 * Deserialize a trained ROM from JSON.
 */
export function loadROM(json: string): TrainedROM {
  return JSON.parse(json) as TrainedROM;
}

export interface RomCExport {
  header: string;
  source: string;
  functionName: string;
}

/**
 * Export a trained ROM to zero-dependency standalone C code (header + source).
 * Adheres to eFMI principles: zero dynamic memory allocation, static arrays,
 * bounded execution time, suitable for embedded HIL and hard real-time execution.
 */
export function exportROMToC(rom: TrainedROM, functionName = "rom_evaluate"): RomCExport {
  const nIn = rom.inputNames.length;
  const nOut = rom.outputNames.length;
  const prefix = functionName.toUpperCase();

  const headerLines: string[] = [
    `/* Auto-generated zero-allocation C ROM surrogate by ModelScript */`,
    `#ifndef ${prefix}_H`,
    `#define ${prefix}_H`,
    ``,
    `#define ${prefix}_N_INPUTS ${nIn}`,
    `#define ${prefix}_N_OUTPUTS ${nOut}`,
    ``,
    `#ifdef __cplusplus`,
    `extern "C" {`,
    `#endif`,
    ``,
    `/**`,
    ` * Evaluate the surrogate model with physical inputs and write physical outputs.`,
    ` * @param in  Array of ${nIn} physical inputs matching: ${rom.inputNames.join(", ")}`,
    ` * @param out Array of ${nOut} physical outputs matching: ${rom.outputNames.join(", ")}`,
    ` */`,
    `void ${functionName}(const double in[${prefix}_N_INPUTS], double out[${prefix}_N_OUTPUTS]);`,
    ``,
    `#ifdef __cplusplus`,
    `}`,
    `#endif`,
    ``,
    `#endif /* ${prefix}_H */`,
  ];

  const sourceLines: string[] = [
    `/* Auto-generated zero-allocation C ROM surrogate by ModelScript */`,
    `#include "${functionName}.h"`,
    `#include <math.h>`,
    `#include <string.h>`,
    ``,
    `/* Normalization parameters */`,
    `static const double in_mean[${nIn}] = { ${rom.inputScaling.map((s) => s.mean.toExponential(12)).join(", ")} };`,
    `static const double in_std[${nIn}] = { ${rom.inputScaling.map((s) => s.std.toExponential(12)).join(", ")} };`,
    `static const double out_mean[${nOut}] = { ${rom.outputScaling.map((s) => s.mean.toExponential(12)).join(", ")} };`,
    `static const double out_std[${nOut}] = { ${rom.outputScaling.map((s) => s.std.toExponential(12)).join(", ")} };`,
    ``,
  ];

  if (rom.weights.type === "mlp") {
    const mlp = rom.weights;
    let maxDim = Math.max(nIn, nOut);
    for (const layer of mlp.layers) {
      maxDim = Math.max(maxDim, layer.W.length, layer.W[0]?.length ?? 0);
    }

    // Emit weights for each layer
    for (let l = 0; l < mlp.layers.length; l++) {
      const { W, b } = mlp.layers[l]!;
      const rows = W.length;
      const cols = W[0]!.length;
      sourceLines.push(`/* Layer ${l}: ${rows}x${cols} */`);
      sourceLines.push(`static const double W_${l}[${rows}][${cols}] = {`);
      for (let i = 0; i < rows; i++) {
        sourceLines.push(`  { ${W[i]!.map((v) => v.toExponential(12)).join(", ")} }${i < rows - 1 ? "," : ""}`);
      }
      sourceLines.push(`};`);
      sourceLines.push(`static const double b_${l}[${rows}] = { ${b.map((v) => v.toExponential(12)).join(", ")} };`);
      sourceLines.push(``);
    }

    // Activation helper
    sourceLines.push(`static inline double act_fn(double x) {`);
    if (mlp.activation === "relu") {
      sourceLines.push(`  return x > 0.0 ? x : 0.0;`);
    } else if (mlp.activation === "tanh") {
      sourceLines.push(`  return tanh(x);`);
    } else if (mlp.activation === "sigmoid") {
      sourceLines.push(`  return 1.0 / (1.0 + exp(-x));`);
    } else if (mlp.activation === "gelu") {
      sourceLines.push(`  return 0.5 * x * (1.0 + tanh(0.7978845608 * (x + 0.044715 * x * x * x)));`);
    } else {
      sourceLines.push(`  return x; /* linear */`);
    }
    sourceLines.push(`}`);
    sourceLines.push(``);

    // Main evaluation function
    sourceLines.push(`void ${functionName}(const double in[${prefix}_N_INPUTS], double out[${prefix}_N_OUTPUTS]) {`);
    sourceLines.push(`  double bufA[${maxDim}];`);
    sourceLines.push(`  double bufB[${maxDim}];`);
    sourceLines.push(`  double* cur = bufA;`);
    sourceLines.push(`  double* nxt = bufB;`);
    sourceLines.push(``);
    sourceLines.push(`  /* Normalize input */`);
    sourceLines.push(`  for (int j = 0; j < ${nIn}; j++) {`);
    sourceLines.push(`    cur[j] = (in[j] - in_mean[j]) / in_std[j];`);
    sourceLines.push(`  }`);
    sourceLines.push(``);

    for (let l = 0; l < mlp.layers.length; l++) {
      const { W } = mlp.layers[l]!;
      const rows = W.length;
      const cols = W[0]!.length;
      const isLast = l === mlp.layers.length - 1;
      const layerAct = mlp.layerActivations?.[l] ?? (isLast ? "linear" : mlp.activation);

      sourceLines.push(`  /* Layer ${l} */`);
      sourceLines.push(`  for (int i = 0; i < ${rows}; i++) {`);
      sourceLines.push(`    double z = b_${l}[i];`);
      sourceLines.push(`    for (int j = 0; j < ${cols}; j++) {`);
      sourceLines.push(`      z += W_${l}[i][j] * cur[j];`);
      sourceLines.push(`    }`);
      if (layerAct === "linear" || (isLast && !mlp.layerActivations?.[l])) {
        sourceLines.push(`    nxt[i] = z;`);
      } else if (layerAct === mlp.activation) {
        sourceLines.push(`    nxt[i] = act_fn(z);`);
      } else if (layerAct === "relu") {
        sourceLines.push(`    nxt[i] = z > 0.0 ? z : 0.0;`);
      } else if (layerAct === "tanh") {
        sourceLines.push(`    nxt[i] = tanh(z);`);
      } else if (layerAct === "sigmoid") {
        sourceLines.push(`    nxt[i] = 1.0 / (1.0 + exp(-z));`);
      } else if (layerAct === "gelu") {
        sourceLines.push(`    nxt[i] = 0.5 * z * (1.0 + tanh(0.7978845608 * (z + 0.044715 * z * z * z)));`);
      } else {
        sourceLines.push(`    nxt[i] = act_fn(z);`);
      }
      sourceLines.push(`  }`);
      sourceLines.push(`  { double* tmp = cur; cur = nxt; nxt = tmp; }`);
      sourceLines.push(``);
    }

    sourceLines.push(`  /* Denormalize output */`);
    sourceLines.push(`  for (int k = 0; k < ${nOut}; k++) {`);
    sourceLines.push(`    out[k] = cur[k] * out_std[k] + out_mean[k];`);
    sourceLines.push(`  }`);
    sourceLines.push(`}`);
  } else if (rom.weights.type === "rbf") {
    const rbf = rom.weights;
    const nCenters = rbf.centers.length;
    sourceLines.push(`static const double rbf_epsilon = ${rbf.epsilon.toExponential(12)};`);
    sourceLines.push(`static const double rbf_centers[${nCenters}][${nIn}] = {`);
    for (let c = 0; c < nCenters; c++) {
      sourceLines.push(
        `  { ${rbf.centers[c]!.map((v) => v.toExponential(12)).join(", ")} }${c < nCenters - 1 ? "," : ""}`,
      );
    }
    sourceLines.push(`};`);
    sourceLines.push(`static const double rbf_weights[${nOut}][${nCenters}] = {`);
    for (let k = 0; k < nOut; k++) {
      sourceLines.push(`  { ${rbf.weights[k]!.map((v) => v.toExponential(12)).join(", ")} }${k < nOut - 1 ? "," : ""}`);
    }
    sourceLines.push(`};`);
    sourceLines.push(``);

    sourceLines.push(`void ${functionName}(const double in[${prefix}_N_INPUTS], double out[${prefix}_N_OUTPUTS]) {`);
    sourceLines.push(`  double normIn[${nIn}];`);
    sourceLines.push(`  double phi[${nCenters}];`);
    sourceLines.push(`  const double denom = 2.0 * rbf_epsilon * rbf_epsilon;`);
    sourceLines.push(``);
    sourceLines.push(`  for (int j = 0; j < ${nIn}; j++) normIn[j] = (in[j] - in_mean[j]) / in_std[j];`);
    sourceLines.push(``);
    sourceLines.push(`  for (int c = 0; c < ${nCenters}; c++) {`);
    sourceLines.push(`    double r2 = 0.0;`);
    sourceLines.push(`    for (int j = 0; j < ${nIn}; j++) {`);
    sourceLines.push(`      double d = normIn[j] - rbf_centers[c][j];`);
    sourceLines.push(`      r2 += d * d;`);
    sourceLines.push(`    }`);
    if (rbf.rbfKernel === "multiquadric") {
      sourceLines.push(`    phi[c] = sqrt(r2 + rbf_epsilon * rbf_epsilon);`);
    } else {
      sourceLines.push(`    phi[c] = exp(-r2 / denom);`);
    }
    sourceLines.push(`  }`);
    sourceLines.push(``);
    sourceLines.push(`  for (int k = 0; k < ${nOut}; k++) {`);
    sourceLines.push(`    double s = 0.0;`);
    sourceLines.push(`    for (int c = 0; c < ${nCenters}; c++) s += rbf_weights[k][c] * phi[c];`);
    sourceLines.push(`    out[k] = s * out_std[k] + out_mean[k];`);
    sourceLines.push(`  }`);
    sourceLines.push(`}`);
  } else {
    // Polynomial
    const poly = rom.weights;
    const monomials = generateMonomials(poly.nInputs, poly.degree);
    const nMonomials = monomials.length;

    sourceLines.push(`static const int poly_monomials[${nMonomials}][${nIn}] = {`);
    for (let m = 0; m < nMonomials; m++) {
      sourceLines.push(`  { ${monomials[m]!.join(", ")} }${m < nMonomials - 1 ? "," : ""}`);
    }
    sourceLines.push(`};`);
    sourceLines.push(`static const double poly_coeffs[${nOut}][${nMonomials}] = {`);
    for (let k = 0; k < nOut; k++) {
      sourceLines.push(
        `  { ${poly.coefficients[k]!.map((v) => v.toExponential(12)).join(", ")} }${k < nOut - 1 ? "," : ""}`,
      );
    }
    sourceLines.push(`};`);
    sourceLines.push(``);

    sourceLines.push(`void ${functionName}(const double in[${prefix}_N_INPUTS], double out[${prefix}_N_OUTPUTS]) {`);
    sourceLines.push(`  double normIn[${nIn}];`);
    sourceLines.push(`  for (int j = 0; j < ${nIn}; j++) normIn[j] = (in[j] - in_mean[j]) / in_std[j];`);
    sourceLines.push(``);
    sourceLines.push(`  for (int k = 0; k < ${nOut}; k++) {`);
    sourceLines.push(`    double sum = 0.0;`);
    sourceLines.push(`    for (int m = 0; m < ${nMonomials}; m++) {`);
    sourceLines.push(`      double term = poly_coeffs[k][m];`);
    sourceLines.push(`      for (int j = 0; j < ${nIn}; j++) {`);
    sourceLines.push(`        int exp = poly_monomials[m][j];`);
    sourceLines.push(`        for (int p = 0; p < exp; p++) term *= normIn[j];`);
    sourceLines.push(`      }`);
    sourceLines.push(`      sum += term;`);
    sourceLines.push(`    }`);
    sourceLines.push(`    out[k] = sum * out_std[k] + out_mean[k];`);
    sourceLines.push(`  }`);
    sourceLines.push(`}`);
  }

  return {
    header: headerLines.join("\n"),
    source: sourceLines.join("\n"),
    functionName,
  };
}

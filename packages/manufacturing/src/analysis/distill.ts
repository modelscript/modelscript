// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ManufacturingFidelity } from "@modelscript/runtime";
import type { SurrogateModelWeights } from "../engine/types.js";
import { UmpExecutionEngine } from "../engine/ump-runner.js";
import type { UmpBinding, WorkpieceState } from "../types.js";
import {
  extractObjectiveValue,
  generateParameterGrid,
  type ParameterBound,
  type ParetoObjectiveName,
} from "./optimize.js";

export interface DistillSurrogateOptions {
  binding: UmpBinding;
  workpiece: WorkpieceState;
  sourceFidelity?: ManufacturingFidelity | undefined;
  baseParameters?: Record<string, number | string | boolean> | undefined;
  bounds: readonly ParameterBound[];
  outputs?: readonly ParetoObjectiveName[] | undefined;
  ridgeLambda?: number | undefined;
  engine?: UmpExecutionEngine | undefined;
}

export interface DistillSurrogateMetrics {
  rmse: number;
  r2: number;
}

export interface DistillSurrogateResult {
  weights: SurrogateModelWeights;
  sampleCount: number;
  metrics: Record<string, DistillSurrogateMetrics>;
}

function solveLinearSystem(matrix: number[][], rhs: number[]): number[] {
  const n = rhs.length;
  const a = matrix.map((row, idx) => [...row, rhs[idx] ?? 0]);

  for (let col = 0; col < n; col += 1) {
    let pivotRow = col;
    let pivotAbs = Math.abs(a[col]?.[col] ?? 0);
    for (let r = col + 1; r < n; r += 1) {
      const candidateAbs = Math.abs(a[r]?.[col] ?? 0);
      if (candidateAbs > pivotAbs) {
        pivotAbs = candidateAbs;
        pivotRow = r;
      }
    }
    if (pivotRow !== col) {
      const tmp = a[col]!;
      a[col] = a[pivotRow]!;
      a[pivotRow] = tmp;
    }

    const pivot = a[col]![col] ?? 0;
    if (Math.abs(pivot) < 1e-12) continue;

    for (let j = col; j <= n; j += 1) {
      a[col]![j] = (a[col]![j] ?? 0) / pivot;
    }
    for (let r = 0; r < n; r += 1) {
      if (r === col) continue;
      const factor = a[r]![col] ?? 0;
      if (factor === 0) continue;
      for (let j = col; j <= n; j += 1) {
        a[r]![j] = (a[r]![j] ?? 0) - factor * (a[col]![j] ?? 0);
      }
    }
  }

  return a.map((row) => row[n] ?? 0);
}

/**
 * Runs a DOE sweep at `sourceFidelity` (default `"L1-cosim"`) and fits a ridge-regularized
 * surrogate model returning `SurrogateModelWeights` ready for `L3SurrogateAdapter`.
 */
export function distillUmpSurrogate(options: DistillSurrogateOptions): DistillSurrogateResult {
  const engine = options.engine ?? new UmpExecutionEngine();
  const sourceFidelity = options.sourceFidelity ?? "L1-cosim";
  const outputs: readonly ParetoObjectiveName[] = options.outputs ?? [
    "energyKwh",
    "cycleTimeSec",
    "surfaceRoughnessRaUm",
  ];
  const ridgeLambda = options.ridgeLambda ?? 1e-6;
  const featureNames = options.bounds.map((b) => b.name);
  const grid = generateParameterGrid(options.bounds);
  const nSamples = grid.length;
  const d = featureNames.length;

  const yMap = new Map<string, number[]>();
  for (const out of outputs) {
    yMap.set(out, []);
  }

  const xRows: number[][] = [];
  for (const combo of grid) {
    xRows.push(featureNames.map((f) => combo[f] ?? 0));
    const res = engine.execute({
      stepId: "distill-doe",
      binding: options.binding,
      workpiece: options.workpiece,
      fidelity: sourceFidelity,
      parameters: {
        ...(options.binding.processParameters ?? {}),
        ...(options.baseParameters ?? {}),
        ...combo,
      },
    });
    for (const out of outputs) {
      yMap.get(out)!.push(extractObjectiveValue(res, out));
    }
  }

  // Standardize features for numerical stability across vastly different parameter scales
  const xMeans = new Array<number>(d).fill(0);
  const xStds = new Array<number>(d).fill(1);
  for (let j = 0; j < d; j += 1) {
    let sum = 0;
    for (let i = 0; i < nSamples; i += 1) sum += xRows[i]![j] ?? 0;
    const mean = sum / Math.max(1, nSamples);
    xMeans[j] = mean;
    let sq = 0;
    for (let i = 0; i < nSamples; i += 1) {
      const diff = (xRows[i]![j] ?? 0) - mean;
      sq += diff * diff;
    }
    const std = Math.sqrt(sq / Math.max(1, nSamples));
    xStds[j] = std > 1e-12 ? std : 1;
  }

  const xNorm = xRows.map((row) => row.map((val, j) => (val - (xMeans[j] ?? 0)) / (xStds[j] ?? 1)));

  // Precompute X^T X + lambda * I on standardized centered features
  const xtx: number[][] = Array.from({ length: d }, () => new Array<number>(d).fill(0));
  for (let r = 0; r < d; r += 1) {
    for (let c = 0; c < d; c += 1) {
      let acc = r === c ? ridgeLambda : 0;
      for (let i = 0; i < nSamples; i += 1) {
        acc += (xNorm[i]![r] ?? 0) * (xNorm[i]![c] ?? 0);
      }
      xtx[r]![c] = acc;
    }
  }

  const weights: Record<string, readonly number[]> = {};
  const bias: Record<string, number> = {};
  const residualStd: Record<string, number> = {};
  const metrics: Record<string, DistillSurrogateMetrics> = {};

  for (const out of outputs) {
    const ys = yMap.get(out)!;
    let ySum = 0;
    for (const y of ys) ySum += y;
    const yMean = ySum / Math.max(1, nSamples);

    const xty = new Array<number>(d).fill(0);
    for (let r = 0; r < d; r += 1) {
      let acc = 0;
      for (let i = 0; i < nSamples; i += 1) {
        acc += (xNorm[i]![r] ?? 0) * ((ys[i] ?? 0) - yMean);
      }
      xty[r] = acc;
    }

    const wNorm = d > 0 ? solveLinearSystem(xtx, xty) : [];
    const wRaw = wNorm.map((w, j) => w / (xStds[j] ?? 1));
    let b = yMean;
    for (let j = 0; j < d; j += 1) {
      b -= (wRaw[j] ?? 0) * (xMeans[j] ?? 0);
    }

    let ssRes = 0;
    let ssTot = 0;
    for (let i = 0; i < nSamples; i += 1) {
      let yHat = b;
      for (let j = 0; j < d; j += 1) {
        yHat += (wRaw[j] ?? 0) * (xRows[i]![j] ?? 0);
      }
      const err = (ys[i] ?? 0) - yHat;
      const dev = (ys[i] ?? 0) - yMean;
      ssRes += err * err;
      ssTot += dev * dev;
    }

    const rmse = Math.sqrt(ssRes / Math.max(1, nSamples));
    const r2 = ssTot > 1e-15 ? 1 - ssRes / ssTot : 1;

    weights[out] = wRaw.map((w) => Number(w.toFixed(10)));
    bias[out] = Number(b.toFixed(8));
    residualStd[out] = Number(rmse.toFixed(6));
    metrics[out] = {
      rmse: Number(rmse.toFixed(6)),
      r2: Number(r2.toFixed(6)),
    };
  }

  return {
    weights: {
      featureNames,
      weights,
      bias,
      residualStd,
    },
    sampleCount: nSamples,
    metrics,
  };
}

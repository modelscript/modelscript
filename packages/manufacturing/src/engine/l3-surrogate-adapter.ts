// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ManufacturingFidelity } from "@modelscript/runtime";
import { L0DaeAdapter } from "./l0-dae-adapter.js";
import type { SurrogateModelWeights, UmpExecutionRequest, UmpExecutionResult, UmpFidelityAdapter } from "./types.js";

function extractFeatureVector(
  featureNames: readonly string[],
  params: Record<string, number | string | boolean>,
): number[] {
  return featureNames.map((name) => {
    const v = params[name];
    return typeof v === "number" && Number.isFinite(v) ? v : 0;
  });
}

function evaluateLinearSurrogate(
  weights: SurrogateModelWeights,
  params: Record<string, number | string | boolean>,
): Record<string, { mean: number; std: number }> {
  const x = extractFeatureVector(weights.featureNames, params);

  const out: Record<string, { mean: number; std: number }> = {};
  for (const [outputName, row] of Object.entries(weights.weights)) {
    let acc = weights.bias[outputName] ?? 0;
    for (let i = 0; i < row.length; i += 1) {
      acc += (row[i] ?? 0) * (x[i] ?? 0);
    }
    const std = weights.residualStd?.[outputName] ?? Math.abs(acc) * 0.03;
    out[outputName] = {
      mean: Number(acc.toFixed(6)),
      std: Number(std.toFixed(6)),
    };
  }
  return out;
}

function resolveMlpOutputNames(weights: SurrogateModelWeights, count: number): string[] {
  if (weights.outputNames && weights.outputNames.length > 0) {
    return Array.from({ length: count }, (_, idx) => weights.outputNames?.[idx] ?? `y_${idx}`);
  }
  const biasKeys = Object.keys(weights.bias);
  if (biasKeys.length > 0) {
    return Array.from({ length: count }, (_, idx) => biasKeys[idx] ?? `y_${idx}`);
  }
  const weightKeys = Object.keys(weights.weights);
  if (weightKeys.length > 0) {
    return Array.from({ length: count }, (_, idx) => weightKeys[idx] ?? `y_${idx}`);
  }
  return Array.from({ length: count }, (_, idx) => `y_${idx}`);
}

function evaluateMlpSurrogate(
  weights: SurrogateModelWeights,
  params: Record<string, number | string | boolean>,
): Record<string, { mean: number; std: number }> {
  let vec = extractFeatureVector(weights.featureNames, params);
  const layers = weights.mlpLayers ?? [];

  for (const layer of layers) {
    const outDim = Math.max(layer.weights.length, layer.bias.length);
    const next: number[] = [];
    for (let o = 0; o < outDim; o += 1) {
      const row = layer.weights[o] ?? [];
      let z = layer.bias[o] ?? 0;
      for (let i = 0; i < row.length; i += 1) {
        z += (row[i] ?? 0) * (vec[i] ?? 0);
      }
      if (layer.activation === "relu") {
        z = Math.max(0, z);
      } else if (layer.activation === "tanh") {
        z = Math.tanh(z);
      }
      next.push(z);
    }
    vec = next;
  }

  const outputNames = resolveMlpOutputNames(weights, vec.length);
  const out: Record<string, { mean: number; std: number }> = {};
  for (let idx = 0; idx < vec.length; idx += 1) {
    const outputName = outputNames[idx] ?? `y_${idx}`;
    const mean = vec[idx] ?? 0;
    const std = weights.residualStd?.[outputName] ?? Math.abs(mean) * 0.03;
    out[outputName] = {
      mean: Number(mean.toFixed(6)),
      std: Number(std.toFixed(6)),
    };
  }
  return out;
}

/**
 * Distilled L3 neural/linear surrogate adapter:
 * evaluates bundled surrogate weights when provided or wraps L0 with calibrated uncertainty bounds.
 */
export class L3SurrogateAdapter implements UmpFidelityAdapter {
  readonly fidelity: ManufacturingFidelity = "L3-surrogate";
  readonly #l0 = new L0DaeAdapter();

  execute(req: UmpExecutionRequest): UmpExecutionResult {
    const base = this.#l0.execute(req);
    const updatedGenealogy = base.workpieceOut.genealogy.map((g, idx, arr) =>
      idx === arr.length - 1 ? { ...g, fidelity: this.fidelity } : g,
    );

    if (req.surrogateWeights) {
      const hasMlp = Boolean(req.surrogateWeights.mlpLayers && req.surrogateWeights.mlpLayers.length > 0);
      const uncertaintyBounds = hasMlp
        ? evaluateMlpSurrogate(req.surrogateWeights, req.parameters)
        : evaluateLinearSurrogate(req.surrogateWeights, req.parameters);
      const modeLabel = hasMlp ? "MLP surrogate" : "surrogate";
      return {
        ...base,
        workpieceOut: { ...base.workpieceOut, genealogy: updatedGenealogy },
        fidelityUsed: this.fidelity,
        uncertaintyBounds,
        solverNotes: [
          ...base.solverNotes,
          `L3 ${modeLabel} evaluated ${Object.keys(uncertaintyBounds).length} distilled output(s) over [${req.surrogateWeights.featureNames.join(", ")}].`,
        ],
      };
    }

    const uncertaintyBounds: Record<string, { mean: number; std: number }> = {
      energyKwh: {
        mean: base.kpiDelta.energyKwh,
        std: Number((base.kpiDelta.energyKwh * 0.02).toFixed(6)),
      },
      cycleTimeSec: {
        mean: base.kpiDelta.cycleTimeSec,
        std: Number((base.kpiDelta.cycleTimeSec * 0.02).toFixed(4)),
      },
    };
    if (base.workpieceOut.materialState.surfaceRoughnessRaUm !== undefined) {
      uncertaintyBounds["surfaceRoughnessRaUm"] = {
        mean: base.workpieceOut.materialState.surfaceRoughnessRaUm,
        std: Number((base.workpieceOut.materialState.surfaceRoughnessRaUm * 0.05).toFixed(5)),
      };
    }
    if (base.workpieceOut.materialState.residualStressMpa !== undefined) {
      uncertaintyBounds["residualStressMpa"] = {
        mean: base.workpieceOut.materialState.residualStressMpa,
        std: Number((base.workpieceOut.materialState.residualStressMpa * 0.05).toFixed(4)),
      };
    }

    return {
      ...base,
      workpieceOut: { ...base.workpieceOut, genealogy: updatedGenealogy },
      fidelityUsed: this.fidelity,
      uncertaintyBounds,
      solverNotes: [
        ...base.solverNotes,
        "L3 surrogate: fast evaluation with calibrated ±2% energy / ±5% field uncertainty bands.",
      ],
    };
  }
}

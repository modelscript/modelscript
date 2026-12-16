// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/tnavigator — Assisted History Matching & Uncertainty Quantification (UQ) Runner.
 *
 * Performs deterministic seeded Latin Hypercube Sampling (LHS) over
 * `uncertaintyParams`, applies `poro`/`permX`/`permY`/`permZ` multipliers to
 * cloned ECLIPSE decks, executes `solveReservoirDepletion`, and aggregates
 * P10/P50/P90 oil recovery statistics and history-matching RMSE.
 */

import { type EclipseDeck, type EclipseWell, solveReservoirDepletion } from "@modelscript/eclipse";
import type { TNavigatorDeck, TNavigatorUncertaintyParam } from "../types.js";

export interface TNavigatorUqOptions {
  samples?: number | undefined;
  seed?: number | undefined;
  days?: number | undefined;
}

export interface TNavigatorRealization {
  sampleIndex: number;
  parameters: Record<string, number>;
  cumulativeOilProduced: number;
  recoveryFactor: number;
  finalPressure: number;
  hmRmse: number;
  cellPressures: number[];
  cellWaterSaturations: number[];
}

export interface TNavigatorUqResult {
  title: string;
  samples: number;
  seed: number;
  days: number;
  p10Oil: number;
  p50Oil: number;
  p90Oil: number;
  meanOil: number;
  stdDevOil: number;
  p10Recovery: number;
  p50Recovery: number;
  p90Recovery: number;
  meanHmRmse: number;
  bestHmRmse: number;
  bestSampleIndex: number;
  meanCellPressures: number[];
  meanCellWaterSaturations: number[];
  parameterSensitivities: Record<string, number>;
  realizations: TNavigatorRealization[];
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Acklam's rational approximation for the inverse standard normal CDF.
 */
function inverseNormalCdf(pRaw: number): number {
  const p = Math.min(1 - 1e-12, Math.max(1e-12, pRaw));
  const a = [
    -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1,
    2.506628277459239,
  ];
  const b = [
    -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968,
    2.938163982698783,
  ];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];

  const pLow = 0.02425;
  const pHigh = 1 - pLow;

  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      ((((((c[0] ?? 0) * q + (c[1] ?? 0)) * q + (c[2] ?? 0)) * q + (c[3] ?? 0)) * q + (c[4] ?? 0)) * q + (c[5] ?? 0)) /
      (((((d[0] ?? 0) * q + (d[1] ?? 0)) * q + (d[2] ?? 0)) * q + (d[3] ?? 0)) * q + 1)
    );
  }
  if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    return (
      (((((((a[0] ?? 0) * r + (a[1] ?? 0)) * r + (a[2] ?? 0)) * r + (a[3] ?? 0)) * r + (a[4] ?? 0)) * r + (a[5] ?? 0)) *
        q) /
      ((((((b[0] ?? 0) * r + (b[1] ?? 0)) * r + (b[2] ?? 0)) * r + (b[3] ?? 0)) * r + (b[4] ?? 0)) * r + 1)
    );
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  return (
    -((((((c[0] ?? 0) * q + (c[1] ?? 0)) * q + (c[2] ?? 0)) * q + (c[3] ?? 0)) * q + (c[4] ?? 0)) * q + (c[5] ?? 0)) /
    (((((d[0] ?? 0) * q + (d[1] ?? 0)) * q + (d[2] ?? 0)) * q + (d[3] ?? 0)) * q + 1)
  );
}

function sampleFromDistribution(param: TNavigatorUncertaintyParam, u: number): number {
  const lo = Math.min(param.min, param.max);
  const hi = Math.max(param.min, param.max);
  if (hi <= lo) return lo;

  let value = lo + u * (hi - lo);
  switch (param.distribution) {
    case "UNIFORM": {
      value = lo + u * (hi - lo);
      break;
    }
    case "TRIANGULAR": {
      const mode = Math.min(hi, Math.max(lo, param.mode ?? 0.5 * (lo + hi)));
      const fc = (mode - lo) / (hi - lo);
      if (u <= fc) {
        value = lo + Math.sqrt(u * (hi - lo) * Math.max(1e-12, mode - lo));
      } else {
        value = hi - Math.sqrt((1 - u) * (hi - lo) * Math.max(1e-12, hi - mode));
      }
      break;
    }
    case "NORMAL": {
      const mean = param.mean ?? 0.5 * (lo + hi);
      const std = param.stdDev && param.stdDev > 0 ? param.stdDev : (hi - lo) / 6;
      value = mean + std * inverseNormalCdf(u);
      break;
    }
    case "LOGNORMAL": {
      const mean = param.mean && param.mean > 0 ? param.mean : Math.max(1e-6, 0.5 * (lo + hi));
      const std = param.stdDev && param.stdDev > 0 ? param.stdDev : Math.max(1e-6, (hi - lo) / 6);
      const varianceRatio = (std * std) / (mean * mean);
      const sigma2 = Math.log(1 + varianceRatio);
      const sigma = Math.sqrt(sigma2);
      const mu = Math.log(mean) - 0.5 * sigma2;
      value = Math.exp(mu + sigma * inverseNormalCdf(u));
      break;
    }
  }

  return Math.min(hi, Math.max(lo, value));
}

function generateLhsSamples(
  params: TNavigatorUncertaintyParam[],
  samples: number,
  rng: () => number,
): Record<string, number>[] {
  const matrix: Record<string, number>[] = Array.from({ length: samples }, () => ({}));

  for (const param of params) {
    const strata = Array.from({ length: samples }, (_, i) => i);
    for (let i = samples - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = strata[i] ?? i;
      strata[i] = strata[j] ?? j;
      strata[j] = tmp;
    }

    for (let i = 0; i < samples; i++) {
      const stratum = strata[i] ?? i;
      const u = (stratum + Math.min(0.999999, Math.max(1e-6, rng()))) / samples;
      const target = matrix[i];
      if (target) {
        target[param.name] = sampleFromDistribution(param, u);
      }
    }
  }

  return matrix;
}

function cloneEclipseDeck(src: EclipseDeck): EclipseDeck {
  const wells = new Map<string, EclipseWell>();
  for (const [name, w] of src.wells) {
    wells.set(name, {
      ...w,
      completions: w.completions.map((c) => ({ ...c })),
      ...(w.productionControl ? { productionControl: { ...w.productionControl } } : {}),
      ...(w.injectionControl ? { injectionControl: { ...w.injectionControl } } : {}),
    });
  }

  return {
    ...src,
    dimensions: { ...src.dimensions },
    phases: { ...src.phases },
    grid: {
      ...src.grid,
      ...(src.grid.poroArray ? { poroArray: [...src.grid.poroArray] } : {}),
      ...(src.grid.permXArray ? { permXArray: [...src.grid.permXArray] } : {}),
      ...(src.grid.permYArray ? { permYArray: [...src.grid.permYArray] } : {}),
      ...(src.grid.permZArray ? { permZArray: [...src.grid.permZArray] } : {}),
    },
    props: {
      ...src.props,
      density: { ...src.props.density },
      ...(src.props.pvtw ? { pvtw: { ...src.props.pvtw } } : {}),
      pvdo: src.props.pvdo.map((r) => ({ ...r })),
      pvdg: src.props.pvdg.map((r) => ({ ...r })),
      swof: src.props.swof.map((r) => ({ ...r })),
      sgof: src.props.sgof.map((r) => ({ ...r })),
    },
    solution: {
      ...src.solution,
      ...(src.solution.equil ? { equil: { ...src.solution.equil } } : {}),
    },
    wells,
    timeSteps: [...src.timeSteps],
    includes: [...src.includes],
    rawKeywords: [...src.rawKeywords],
  };
}

function applyPropertyMultiplier(deck: EclipseDeck, propName: string, mult: number): void {
  const key = propName.trim().toLowerCase();
  const safeMult = Math.max(1e-6, mult);

  if (key === "poro" || key === "poro_mult" || key === "mult_poro") {
    deck.grid.poro = Math.min(0.999, Math.max(0.001, deck.grid.poro * safeMult));
    if (deck.grid.poroArray) {
      deck.grid.poroArray = deck.grid.poroArray.map((v) => Math.min(0.999, Math.max(0.001, v * safeMult)));
    }
    return;
  }

  if (key === "permx" || key === "permx_mult" || key === "multx" || key === "kx") {
    deck.grid.permX = Math.max(1e-4, deck.grid.permX * safeMult);
    if (deck.grid.permXArray) {
      deck.grid.permXArray = deck.grid.permXArray.map((v) => Math.max(1e-4, v * safeMult));
    }
    return;
  }

  if (key === "permy" || key === "permy_mult" || key === "multy" || key === "ky") {
    deck.grid.permY = Math.max(1e-4, deck.grid.permY * safeMult);
    if (deck.grid.permYArray) {
      deck.grid.permYArray = deck.grid.permYArray.map((v) => Math.max(1e-4, v * safeMult));
    }
    return;
  }

  if (key === "permz" || key === "permz_mult" || key === "multz" || key === "kz") {
    deck.grid.permZ = Math.max(1e-4, deck.grid.permZ * safeMult);
    if (deck.grid.permZArray) {
      deck.grid.permZArray = deck.grid.permZArray.map((v) => Math.max(1e-4, v * safeMult));
    }
    return;
  }

  if (key === "perm" || key === "perm_mult") {
    applyPropertyMultiplier(deck, "permx", safeMult);
    applyPropertyMultiplier(deck, "permy", safeMult);
    applyPropertyMultiplier(deck, "permz", safeMult);
  }
}

function applyArithmeticPrepass(deck: EclipseDeck, tnavDeck: TNavigatorDeck): void {
  for (const expr of tnavDeck.arithmeticBlocks) {
    const target = expr.targetArray.trim().toUpperCase();
    const rhs = expr.expression.trim();
    const mulMatch = new RegExp(`^${target}\\s*\\*\\s*([+-]?[0-9]*\\.?[0-9]+(?:[eE][+-]?[0-9]+)?)$`, "i").exec(rhs);
    if (mulMatch) {
      const factor = Number(mulMatch[1]);
      if (Number.isFinite(factor)) {
        applyPropertyMultiplier(deck, target, factor);
      }
      continue;
    }
    const revMulMatch = new RegExp(`^([+-]?[0-9]*\\.?[0-9]+(?:[eE][+-]?[0-9]+)?)\\s*\\*\\s*${target}$`, "i").exec(rhs);
    if (revMulMatch) {
      const factor = Number(revMulMatch[1]);
      if (Number.isFinite(factor)) {
        applyPropertyMultiplier(deck, target, factor);
      }
    }
  }
}

function quantile(sortedValues: number[], q: number): number {
  if (sortedValues.length === 0) return 0;
  if (sortedValues.length === 1) return sortedValues[0] ?? 0;
  const pos = Math.min(1, Math.max(0, q)) * (sortedValues.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const frac = pos - lo;
  const loVal = sortedValues[lo] ?? 0;
  const hiVal = sortedValues[hi] ?? loVal;
  return loVal + frac * (hiVal - loVal);
}

function pearsonCorrelation(xs: number[], ys: number[]): number {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return 0;

  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i++) {
    sumX += xs[i] ?? 0;
    sumY += ys[i] ?? 0;
  }
  const meanX = sumX / n;
  const meanY = sumY / n;

  let num = 0;
  let varX = 0;
  let varY = 0;
  for (let i = 0; i < n; i++) {
    const dx = (xs[i] ?? 0) - meanX;
    const dy = (ys[i] ?? 0) - meanY;
    num += dx * dy;
    varX += dx * dx;
    varY += dy * dy;
  }

  const denom = Math.sqrt(varX * varY);
  if (denom <= 1e-18) return 0;
  return Math.max(-1, Math.min(1, num / denom));
}

export function runTNavigatorUncertaintyEnsemble(
  deck: TNavigatorDeck,
  options?: TNavigatorUqOptions,
): TNavigatorUqResult {
  const samples = Math.max(1, Math.floor(options?.samples ?? 20));
  const seed = options?.seed ?? 42;
  const days = options?.days ?? 365;
  const rng = createMulberry32(seed);

  const sampleVectors = generateLhsSamples(deck.uncertaintyParams, samples, rng);
  const realizations: TNavigatorRealization[] = [];

  for (let i = 0; i < samples; i++) {
    const sampleParams = sampleVectors[i] ?? {};
    const cloned = cloneEclipseDeck(deck.eclipse);
    applyArithmeticPrepass(cloned, deck);

    for (const param of deck.uncertaintyParams) {
      const sampledVal = sampleParams[param.name];
      if (sampledVal !== undefined) {
        applyPropertyMultiplier(cloned, param.targetProperty, sampledVal);
      }
    }

    const sim = solveReservoirDepletion(cloned, {
      totalDays: days,
      stepDays: Math.min(30, days),
    });

    const lastStep = sim.trajectory[sim.trajectory.length - 1];
    let weightedSqSum = 0;
    let totalWeight = 0;

    for (const obj of deck.hmObjectives) {
      const w = Math.max(0, obj.weight);
      if (w <= 0) continue;

      let simVal = 0;
      const wells = lastStep?.wells ?? [];
      switch (obj.metric) {
        case "FOPR":
          simVal = wells.reduce((acc, ws) => acc + ws.oilRate, 0);
          break;
        case "FPR":
          simVal = sim.finalPressure;
          break;
        case "WOPR":
          simVal = wells.find((ws) => ws.wellName === obj.wellName)?.oilRate ?? 0;
          break;
        case "WWPR":
          simVal = wells.find((ws) => ws.wellName === obj.wellName)?.waterRate ?? 0;
          break;
        case "WGPR":
          simVal = wells.find((ws) => ws.wellName === obj.wellName)?.gasRate ?? 0;
          break;
        case "WBHP":
          simVal = wells.find((ws) => ws.wellName === obj.wellName)?.bhp ?? sim.finalPressure;
          break;
      }

      const diff = simVal - obj.observedValue;
      weightedSqSum += w * diff * diff;
      totalWeight += w;
    }

    const hmRmse = totalWeight > 0 ? Math.sqrt(weightedSqSum / totalWeight) : 0;

    realizations.push({
      sampleIndex: i,
      parameters: sampleParams,
      cumulativeOilProduced: sim.cumulativeOilProduced,
      recoveryFactor: sim.recoveryFactor,
      finalPressure: sim.finalPressure,
      hmRmse,
      cellPressures: [...sim.cellPressures],
      cellWaterSaturations: [...sim.cellWaterSaturations],
    });
  }

  const sortedOil = realizations.map((r) => r.cumulativeOilProduced).sort((a, b) => a - b);
  const sortedRec = realizations.map((r) => r.recoveryFactor).sort((a, b) => a - b);

  const meanOil = sortedOil.reduce((acc, v) => acc + v, 0) / realizations.length;
  const varianceOil =
    realizations.reduce((acc, r) => acc + (r.cumulativeOilProduced - meanOil) ** 2, 0) / realizations.length;

  let bestIdx = 0;
  let bestRmse = realizations[0]?.hmRmse ?? 0;
  let sumRmse = 0;
  for (const r of realizations) {
    sumRmse += r.hmRmse;
    if (r.hmRmse < bestRmse) {
      bestRmse = r.hmRmse;
      bestIdx = r.sampleIndex;
    }
  }

  const numCells = realizations[0]?.cellPressures.length ?? 0;
  const meanCellPressures = new Array<number>(numCells).fill(0);
  const meanCellWaterSaturations = new Array<number>(numCells).fill(0);
  if (numCells > 0 && realizations.length > 0) {
    for (const r of realizations) {
      for (let c = 0; c < numCells; c++) {
        meanCellPressures[c] = (meanCellPressures[c] ?? 0) + (r.cellPressures[c] ?? 0);
        meanCellWaterSaturations[c] = (meanCellWaterSaturations[c] ?? 0) + (r.cellWaterSaturations[c] ?? 0);
      }
    }
    const invN = 1 / realizations.length;
    for (let c = 0; c < numCells; c++) {
      meanCellPressures[c] = (meanCellPressures[c] ?? 0) * invN;
      meanCellWaterSaturations[c] = (meanCellWaterSaturations[c] ?? 0) * invN;
    }
  }

  const oilVector = realizations.map((r) => r.cumulativeOilProduced);
  const parameterSensitivities: Record<string, number> = {};
  for (const param of deck.uncertaintyParams) {
    const paramVector = realizations.map((r) => r.parameters[param.name] ?? 0);
    parameterSensitivities[param.name] = pearsonCorrelation(paramVector, oilVector);
  }

  return {
    title: deck.eclipse.title,
    samples,
    seed,
    days,
    p10Oil: quantile(sortedOil, 0.1),
    p50Oil: quantile(sortedOil, 0.5),
    p90Oil: quantile(sortedOil, 0.9),
    meanOil,
    stdDevOil: Math.sqrt(varianceOil),
    p10Recovery: quantile(sortedRec, 0.1),
    p50Recovery: quantile(sortedRec, 0.5),
    p90Recovery: quantile(sortedRec, 0.9),
    meanHmRmse: sumRmse / realizations.length,
    bestHmRmse: bestRmse,
    bestSampleIndex: bestIdx,
    meanCellPressures,
    meanCellWaterSaturations,
    parameterSensitivities,
    realizations,
  };
}

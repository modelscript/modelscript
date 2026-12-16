// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  solveReservoirDepletion,
  type EclipseDeck,
  type EclipseWell,
  type ReservoirSimulationResult,
} from "@modelscript/eclipse";
import type {
  ProbabilisticStepPoint,
  ReservoirUqAnalysisResult,
  TornadoSensitivityEntry,
  UncertaintyParamSpec,
} from "../types.js";

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function createSeededRng(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Peter Acklam's rational approximation for the inverse standard normal CDF.
 */
function inverseStandardNormalCdf(p: number): number {
  const clamped = clamp(p, 1e-12, 1.0 - 1e-12);
  const a1 = -3.969683028665376e1;
  const a2 = 2.209460984245205e2;
  const a3 = -2.759285104469687e2;
  const a4 = 1.38357751867269e2;
  const a5 = -3.066479806614716e1;
  const a6 = 2.506628277459239;

  const b1 = -5.447609879822406e1;
  const b2 = 1.615858368580409e2;
  const b3 = -1.556989798598866e2;
  const b4 = 6.680131188771972e1;
  const b5 = -1.328068155288572e1;

  const c1 = -7.784894002430293e-3;
  const c2 = -3.223964580411365e-1;
  const c3 = -2.400758277161838;
  const c4 = -2.549732539343734;
  const c5 = 4.374664141464968;
  const c6 = 2.938163982698783;

  const d1 = 7.784695709041462e-3;
  const d2 = 3.224671290700398e-1;
  const d3 = 2.445134137142996;
  const d4 = 3.754408661907416;

  const pLow = 0.02425;
  const pHigh = 1.0 - pLow;

  if (clamped < pLow) {
    const q = Math.sqrt(-2.0 * Math.log(clamped));
    return (((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6) / ((((d1 * q + d2) * q + d3) * q + d4) * q + 1.0);
  }
  if (clamped <= pHigh) {
    const q = clamped - 0.5;
    const r = q * q;
    return (
      ((((((a1 * r + a2) * r + a3) * r + a4) * r + a5) * r + a6) * q) /
      (((((b1 * r + b2) * r + b3) * r + b4) * r + b5) * r + 1.0)
    );
  }
  const q = Math.sqrt(-2.0 * Math.log(1.0 - clamped));
  return -(((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6) / ((((d1 * q + d2) * q + d3) * q + d4) * q + 1.0);
}

function sampleFromDistribution(spec: UncertaintyParamSpec, u: number): number {
  const lo = Math.min(spec.min, spec.max);
  const hi = Math.max(spec.min, spec.max);
  if (hi - lo <= 1e-12) return lo;

  const mid = 0.5 * (lo + hi);
  const stdDefault = (hi - lo) / 4.0;

  switch (spec.distribution) {
    case "UNIFORM":
      return lo + u * (hi - lo);
    case "NORMAL": {
      const mu = spec.mean ?? mid;
      const sigma = Math.max(1e-9, spec.stdDev ?? stdDefault);
      return clamp(mu + sigma * inverseStandardNormalCdf(u), lo, hi);
    }
    case "LOGNORMAL": {
      const muArith = Math.max(1e-9, spec.mean ?? mid);
      const sigmaArith = Math.max(1e-9, spec.stdDev ?? stdDefault);
      const varLog = Math.log(1.0 + (sigmaArith * sigmaArith) / (muArith * muArith));
      const sigmaLog = Math.sqrt(Math.max(1e-12, varLog));
      const muLog = Math.log(muArith) - 0.5 * varLog;
      return clamp(Math.exp(muLog + sigmaLog * inverseStandardNormalCdf(u)), lo, hi);
    }
    case "TRIANGULAR": {
      const mode = clamp(spec.mode ?? spec.mean ?? mid, lo, hi);
      const fc = (mode - lo) / (hi - lo);
      if (u < fc) {
        return clamp(lo + Math.sqrt(u * (hi - lo) * Math.max(0, mode - lo)), lo, hi);
      }
      return clamp(hi - Math.sqrt((1.0 - u) * (hi - lo) * Math.max(0, hi - mode)), lo, hi);
    }
  }
}

function nominalValue(spec: UncertaintyParamSpec): number {
  const lo = Math.min(spec.min, spec.max);
  const hi = Math.max(spec.min, spec.max);
  return clamp(spec.mean ?? spec.mode ?? 0.5 * (lo + hi), lo, hi);
}

function cloneDeck(baseDeck: EclipseDeck): EclipseDeck {
  const clonedWells = new Map<string, EclipseWell>();
  for (const [name, well] of baseDeck.wells.entries()) {
    clonedWells.set(name, {
      ...well,
      completions: well.completions.map((c) => ({ ...c })),
      productionControl: well.productionControl ? { ...well.productionControl } : undefined,
      injectionControl: well.injectionControl ? { ...well.injectionControl } : undefined,
    });
  }

  return {
    ...baseDeck,
    dimensions: { ...baseDeck.dimensions },
    phases: { ...baseDeck.phases },
    grid: {
      ...baseDeck.grid,
      poroArray: baseDeck.grid.poroArray ? [...baseDeck.grid.poroArray] : undefined,
      permXArray: baseDeck.grid.permXArray ? [...baseDeck.grid.permXArray] : undefined,
      permYArray: baseDeck.grid.permYArray ? [...baseDeck.grid.permYArray] : undefined,
      permZArray: baseDeck.grid.permZArray ? [...baseDeck.grid.permZArray] : undefined,
    },
    props: {
      ...baseDeck.props,
      density: { ...baseDeck.props.density },
      pvtw: baseDeck.props.pvtw ? { ...baseDeck.props.pvtw } : undefined,
      pvdo: baseDeck.props.pvdo.map((e) => ({ ...e })),
      pvdg: baseDeck.props.pvdg.map((e) => ({ ...e })),
      swof: baseDeck.props.swof.map((e) => ({ ...e })),
      sgof: baseDeck.props.sgof.map((e) => ({ ...e })),
    },
    solution: {
      ...baseDeck.solution,
      equil: baseDeck.solution.equil ? { ...baseDeck.solution.equil } : undefined,
    },
    wells: clonedWells,
    timeSteps: [...baseDeck.timeSteps],
    includes: [...baseDeck.includes],
    rawKeywords: [...baseDeck.rawKeywords],
  };
}

function runDeckWithUqParams(
  baseDeck: EclipseDeck,
  params: UncertaintyParamSpec[],
  values: number[],
  days: number,
  stepDays: number,
): ReservoirSimulationResult {
  const deck = cloneDeck(baseDeck);

  for (let i = 0; i < params.length; i++) {
    const spec = params[i]!;
    const v = values[i] ?? nominalValue(spec);

    switch (spec.target) {
      case "poro": {
        const basePoro = Math.max(1e-6, deck.grid.poro);
        const clamped = clamp(v, 0.005, 0.55);
        const ratio = clamped / basePoro;
        deck.grid.poro = clamped;
        if (deck.grid.poroArray) {
          deck.grid.poroArray = deck.grid.poroArray.map((x) => clamp(x * ratio, 0.005, 0.55));
        }
        break;
      }
      case "permX": {
        const baseK = Math.max(1e-4, deck.grid.permX);
        const clamped = Math.max(1e-4, v);
        const ratio = clamped / baseK;
        deck.grid.permX = clamped;
        if (deck.grid.permXArray) {
          deck.grid.permXArray = deck.grid.permXArray.map((x) => Math.max(1e-4, x * ratio));
        }
        break;
      }
      case "permY": {
        const baseK = Math.max(1e-4, deck.grid.permY);
        const clamped = Math.max(1e-4, v);
        const ratio = clamped / baseK;
        deck.grid.permY = clamped;
        if (deck.grid.permYArray) {
          deck.grid.permYArray = deck.grid.permYArray.map((x) => Math.max(1e-4, x * ratio));
        }
        break;
      }
      case "permZ": {
        const baseK = Math.max(1e-4, deck.grid.permZ);
        const clamped = Math.max(1e-4, v);
        const ratio = clamped / baseK;
        deck.grid.permZ = clamped;
        if (deck.grid.permZArray) {
          deck.grid.permZArray = deck.grid.permZArray.map((x) => Math.max(1e-4, x * ratio));
        }
        break;
      }
      case "initialPressure": {
        deck.solution.initialPressure = Math.max(200.0, v);
        if (deck.solution.equil) {
          deck.solution.equil.datumPressure = Math.max(200.0, v);
        }
        break;
      }
      case "wellIndex": {
        const wi = Math.max(1e-4, v);
        for (const well of deck.wells.values()) {
          for (const comp of well.completions) {
            comp.wellIndex = wi;
          }
        }
        break;
      }
    }
  }

  return solveReservoirDepletion(deck, { totalDays: days, stepDays });
}

function linearQuantile(sortedValues: number[], q: number): number {
  if (sortedValues.length === 0) return 0;
  if (sortedValues.length === 1) return sortedValues[0]!;
  const pos = clamp(q, 0, 1) * (sortedValues.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const frac = pos - lo;
  return sortedValues[lo]! + frac * (sortedValues[hi]! - sortedValues[lo]!);
}

function computeRanks(values: number[]): number[] {
  const indexed = values.map((val, idx) => ({ val, idx })).sort((a, b) => a.val - b.val);
  const ranks = new Array<number>(values.length).fill(0);
  for (let i = 0; i < indexed.length;) {
    let j = i + 1;
    while (j < indexed.length && indexed[j]!.val === indexed[i]!.val) j++;
    const avgRank = 0.5 * (i + j - 1) + 1;
    for (let k = i; k < j; k++) {
      ranks[indexed[k]!.idx] = avgRank;
    }
    i = j;
  }
  return ranks;
}

function spearmanRankCorrelation(xs: number[], ys: number[]): number {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return 0;
  const rx = computeRanks(xs.slice(0, n));
  const ry = computeRanks(ys.slice(0, n));

  const meanX = rx.reduce((a, b) => a + b, 0) / n;
  const meanY = ry.reduce((a, b) => a + b, 0) / n;

  let cov = 0;
  let varX = 0;
  let varY = 0;
  for (let i = 0; i < n; i++) {
    const dx = rx[i]! - meanX;
    const dy = ry[i]! - meanY;
    cov += dx * dy;
    varX += dx * dx;
    varY += dy * dy;
  }
  const denom = Math.sqrt(varX * varY);
  return denom > 1e-12 ? clamp(cov / denom, -1, 1) : 0;
}

/**
 * Runs deterministic Latin Hypercube Sampling (LHS) uncertainty quantification
 * and Tornado sensitivity analysis over `@modelscript/eclipse` reservoir depletion.
 *
 * Uses SPE-PRMS exceedance probability convention:
 * - `P10` = optimistic (90th percentile of outcome distribution, 10% exceedance)
 * - `P50` = median (50th percentile)
 * - `P90` = conservative (10th percentile of outcome distribution, 90% exceedance)
 */
export function runReservoirUqAnalysis(
  baseDeck: EclipseDeck,
  params: UncertaintyParamSpec[],
  options?: {
    samples?: number | undefined;
    seed?: number | undefined;
    days?: number | undefined;
    stepDays?: number | undefined;
  },
): ReservoirUqAnalysisResult {
  const samples = Math.max(4, Math.floor(options?.samples ?? 32));
  const seed = options?.seed ?? 42;
  const days = Math.max(30, options?.days ?? 365);
  const stepDays = Math.max(1, options?.stepDays ?? 30);
  const rng = createSeededRng(seed);

  // Build stratified LHS design matrix [params.length][samples]
  const paramSamples: number[][] = params.map((spec) => {
    const perm = Array.from({ length: samples }, (_, i) => i);
    for (let i = samples - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = perm[i]!;
      perm[i] = perm[j]!;
      perm[j] = tmp;
    }
    return perm.map((stratum) => {
      const u = (stratum + rng()) / samples;
      return sampleFromDistribution(spec, u);
    });
  });

  // Execute LHS ensemble
  const simResults: ReservoirSimulationResult[] = [];
  for (let s = 0; s < samples; s++) {
    const vals = paramSamples.map((col) => col[s]!);
    simResults.push(runDeckWithUqParams(baseDeck, params, vals, days, stepDays));
  }

  // Final cumulative oil & recovery factor (SPE-PRMS: P10 >= P50 >= P90)
  const cumOils = simResults.map((r) => r.cumulativeOilProduced);
  const sortedCumOils = [...cumOils].sort((a, b) => a - b);
  const sortedRecoveries = simResults.map((r) => r.recoveryFactor).sort((a, b) => a - b);

  const p90CumOil = linearQuantile(sortedCumOils, 0.1);
  const p50CumOil = linearQuantile(sortedCumOils, 0.5);
  const p10CumOil = linearQuantile(sortedCumOils, 0.9);

  const p90Recovery = linearQuantile(sortedRecoveries, 0.1);
  const p50Recovery = linearQuantile(sortedRecoveries, 0.5);
  const p10Recovery = linearQuantile(sortedRecoveries, 0.9);

  // Per-timestep P10 / P50 / P90 profile
  const stepsCount = simResults[0]?.trajectory.length ?? 0;
  const profile: ProbabilisticStepPoint[] = [];

  for (let stepIdx = 0; stepIdx < stepsCount; stepIdx++) {
    const timeDays = simResults[0]!.trajectory[stepIdx]!.timeDays;
    const stepOilRates: number[] = [];
    const stepCumOils: number[] = [];
    const stepWaterCuts: number[] = [];
    const stepPressures: number[] = [];

    for (const sim of simResults) {
      const rec = sim.trajectory[stepIdx];
      if (!rec) continue;
      const wellOilRate = rec.wells.reduce((acc, w) => acc + Math.max(0, w.oilRate), 0);
      stepOilRates.push(wellOilRate);
      stepCumOils.push(rec.cumulativeOil);
      stepWaterCuts.push(rec.waterCut);
      stepPressures.push(rec.averagePressure);
    }

    stepOilRates.sort((a, b) => a - b);
    stepCumOils.sort((a, b) => a - b);
    stepWaterCuts.sort((a, b) => a - b);
    stepPressures.sort((a, b) => a - b);

    profile.push({
      timeDays,
      p10OilRate: linearQuantile(stepOilRates, 0.9),
      p50OilRate: linearQuantile(stepOilRates, 0.5),
      p90OilRate: linearQuantile(stepOilRates, 0.1),
      p10CumOil: linearQuantile(stepCumOils, 0.9),
      p50CumOil: linearQuantile(stepCumOils, 0.5),
      p90CumOil: linearQuantile(stepCumOils, 0.1),
      p50WaterCut: linearQuantile(stepWaterCuts, 0.5),
      p50Pressure: linearQuantile(stepPressures, 0.5),
    });
  }

  // Tornado One-at-a-Time (OAT) sensitivity + Spearman rank correlation
  const nominals = params.map((p) => nominalValue(p));
  const baseSim = runDeckWithUqParams(baseDeck, params, nominals, days, stepDays);
  const baseOutcomeOil = baseSim.cumulativeOilProduced;

  const tornado: TornadoSensitivityEntry[] = params.map((spec, pIdx) => {
    const lowVec = [...nominals];
    lowVec[pIdx] = Math.min(spec.min, spec.max);
    const lowOutcomeOil = runDeckWithUqParams(baseDeck, params, lowVec, days, stepDays).cumulativeOilProduced;

    const highVec = [...nominals];
    highVec[pIdx] = Math.max(spec.min, spec.max);
    const highOutcomeOil = runDeckWithUqParams(baseDeck, params, highVec, days, stepDays).cumulativeOilProduced;

    const swingOil = Math.abs(highOutcomeOil - lowOutcomeOil);
    const rankCorrelation = spearmanRankCorrelation(paramSamples[pIdx]!, cumOils);

    return {
      parameter: spec.name,
      lowOutcomeOil,
      baseOutcomeOil,
      highOutcomeOil,
      swingOil,
      rankCorrelation,
    };
  });

  tornado.sort((a, b) => b.swingOil - a.swingOil);

  return {
    samples,
    seed,
    days,
    p10CumOil,
    p50CumOil,
    p90CumOil,
    p10Recovery,
    p50Recovery,
    p90Recovery,
    profile,
    tornado,
  };
}

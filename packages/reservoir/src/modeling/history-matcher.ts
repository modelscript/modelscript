// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  solveReservoirDepletion,
  type EclipseDeck,
  type EclipseWell,
  type ReservoirSimulationResult,
  type ReservoirStepRecord,
} from "@modelscript/eclipse";
import type { HistoryMatchParamSpec, HistoryMatchResult, HistoryObservation } from "../types.js";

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

function sampleStandardNormal(rng: () => number): number {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
}

function cloneDeckForSimulation(baseDeck: EclipseDeck): EclipseDeck {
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

function runDeckWithParams(
  baseDeck: EclipseDeck,
  params: HistoryMatchParamSpec[],
  values: number[],
  totalDays: number,
  stepDays: number,
): ReservoirSimulationResult {
  const deck = cloneDeckForSimulation(baseDeck);
  const isField = deck.units === "FIELD";
  let totalCompressibility = isField ? 1.2e-5 : 1.7e-4;

  for (let pIdx = 0; pIdx < params.length; pIdx++) {
    const spec = params[pIdx]!;
    const v = values[pIdx] ?? spec.priorMean;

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
      case "sigma": {
        deck.grid.sigma = Math.max(1e-6, v);
        break;
      }
      case "wellIndex": {
        const wiVal = Math.max(1e-4, v);
        for (const well of deck.wells.values()) {
          for (const comp of well.completions) {
            comp.wellIndex = wiVal;
          }
        }
        break;
      }
      case "aquiferStrength": {
        const mult = Math.max(0.1, v);
        totalCompressibility *= mult;
        break;
      }
    }
  }

  return solveReservoirDepletion(deck, {
    totalDays,
    stepDays,
    totalCompressibility,
  });
}

interface SimPointSummary {
  oilRate: number;
  waterRate: number;
  gasRate: number;
  waterCut: number;
  gor: number;
  bhp: number;
}

function summarizeStep(step: ReservoirStepRecord, isField: boolean, wellName?: string): SimPointSummary {
  const producers = step.wells.filter((w) => {
    if (wellName) return w.wellName === wellName;
    return w.oilRate > 0 || w.waterRate > 0;
  });

  if (producers.length === 0) {
    return {
      oilRate: 0,
      waterRate: 0,
      gasRate: 0,
      waterCut: step.waterCut,
      gor: 0,
      bhp: step.averagePressure,
    };
  }

  let oilRate = 0;
  let waterRate = 0;
  let gasRate = 0;
  let bhpSum = 0;

  for (const w of producers) {
    oilRate += Math.max(0, w.oilRate);
    waterRate += Math.max(0, w.waterRate);
    gasRate += Math.max(0, w.gasRate);
    bhpSum += w.bhp;
  }

  const totalLiq = oilRate + waterRate;
  const waterCut = totalLiq > 0 ? waterRate / totalLiq : step.waterCut;
  const gor = oilRate > 1e-6 ? (isField ? (gasRate * 1000.0) / oilRate : gasRate / oilRate) : 0;
  const bhp = bhpSum / producers.length;

  return { oilRate, waterRate, gasRate, waterCut, gor, bhp };
}

function interpolateSimulationAtTime(
  sim: ReservoirSimulationResult,
  timeDays: number,
  wellName?: string,
): SimPointSummary {
  const traj = sim.trajectory;
  const isField = sim.units === "FIELD";
  if (traj.length === 0) {
    return { oilRate: 0, waterRate: 0, gasRate: 0, waterCut: 0, gor: 0, bhp: sim.initialPressure };
  }
  const first = traj[0]!;
  if (timeDays <= first.timeDays) return summarizeStep(first, isField, wellName);
  const last = traj[traj.length - 1]!;
  if (timeDays >= last.timeDays) return summarizeStep(last, isField, wellName);

  for (let i = 0; i < traj.length - 1; i++) {
    const a = traj[i]!;
    const b = traj[i + 1]!;
    if (timeDays >= a.timeDays && timeDays <= b.timeDays) {
      const span = b.timeDays - a.timeDays;
      const f = span > 1e-9 ? (timeDays - a.timeDays) / span : 0;
      const sa = summarizeStep(a, isField, wellName);
      const sb = summarizeStep(b, isField, wellName);
      return {
        oilRate: sa.oilRate + f * (sb.oilRate - sa.oilRate),
        waterRate: sa.waterRate + f * (sb.waterRate - sa.waterRate),
        gasRate: sa.gasRate + f * (sb.gasRate - sa.gasRate),
        waterCut: sa.waterCut + f * (sb.waterCut - sa.waterCut),
        gor: sa.gor + f * (sb.gor - sa.gor),
        bhp: sa.bhp + f * (sb.bhp - sa.bhp),
      };
    }
  }
  return summarizeStep(last, isField, wellName);
}

interface ObservationItem {
  obsIndex: number;
  field: "oilRate" | "waterRate" | "gasRate" | "waterCut" | "gor" | "bhp";
  value: number;
  sigma: number;
  scale: number;
}

function extractObservationItems(observations: HistoryObservation[]): ObservationItem[] {
  const items: ObservationItem[] = [];
  for (let i = 0; i < observations.length; i++) {
    const o = observations[i]!;
    if (o.oilRate !== undefined) {
      const scale = Math.max(10.0, Math.abs(o.oilRate));
      items.push({ obsIndex: i, field: "oilRate", value: o.oilRate, sigma: 0.04 * scale, scale });
    }
    if (o.waterRate !== undefined) {
      const scale = Math.max(10.0, Math.abs(o.waterRate));
      items.push({ obsIndex: i, field: "waterRate", value: o.waterRate, sigma: 0.05 * scale, scale });
    }
    if (o.gasRate !== undefined) {
      const scale = Math.max(10.0, Math.abs(o.gasRate));
      items.push({ obsIndex: i, field: "gasRate", value: o.gasRate, sigma: 0.05 * scale, scale });
    }
    if (o.waterCut !== undefined) {
      items.push({ obsIndex: i, field: "waterCut", value: o.waterCut, sigma: 0.025, scale: 1.0 });
    }
    if (o.gor !== undefined) {
      const scale = Math.max(50.0, Math.abs(o.gor));
      items.push({ obsIndex: i, field: "gor", value: o.gor, sigma: 0.05 * scale, scale });
    }
    if (o.bhp !== undefined) {
      const scale = Math.max(100.0, Math.abs(o.bhp));
      items.push({ obsIndex: i, field: "bhp", value: o.bhp, sigma: 0.03 * scale, scale });
    }
  }
  return items;
}

function buildSimulatedVector(
  sim: ReservoirSimulationResult,
  observations: HistoryObservation[],
  items: ObservationItem[],
): number[] {
  const cachedSummaries = observations.map((obs) => interpolateSimulationAtTime(sim, obs.timeDays, obs.wellName));
  return items.map((item) => cachedSummaries[item.obsIndex]![item.field]);
}

function computeNormalizedRmse(simVec: number[], items: ObservationItem[]): number {
  if (items.length === 0) return 0.0;
  let sq = 0.0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const err = ((simVec[i] ?? 0) - item.value) / item.scale;
    sq += err * err;
  }
  return Math.sqrt(sq / items.length);
}

/**
 * Solves A * X = B for n x n symmetric positive-definite matrix A and n x m RHS B
 * using Gaussian elimination with partial pivoting.
 */
function solveLinearSystemMultiRhs(A: number[][], B: number[][]): number[][] {
  const n = A.length;
  const m = B[0]?.length ?? 0;
  if (n === 0 || m === 0) return [];

  const mat = A.map((row) => [...row]);
  const rhs = B.map((row) => [...row]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let pivotVal = Math.abs(mat[col]![col]!);
    for (let r = col + 1; r < n; r++) {
      const cand = Math.abs(mat[r]![col]!);
      if (cand > pivotVal) {
        pivotVal = cand;
        pivotRow = r;
      }
    }

    if (pivotRow !== col) {
      const tmpA = mat[col]!;
      mat[col] = mat[pivotRow]!;
      mat[pivotRow] = tmpA;
      const tmpB = rhs[col]!;
      rhs[col] = rhs[pivotRow]!;
      rhs[pivotRow] = tmpB;
    }

    const diag = mat[col]![col]!;
    const safeDiag = Math.abs(diag) > 1e-12 ? diag : diag >= 0 ? 1e-12 : -1e-12;

    for (let r = col + 1; r < n; r++) {
      const factor = mat[r]![col]! / safeDiag;
      if (Math.abs(factor) < 1e-15) continue;
      for (let c = col; c < n; c++) {
        mat[r]![c] = mat[r]![c]! - factor * mat[col]![c]!;
      }
      for (let k = 0; k < m; k++) {
        rhs[r]![k] = rhs[r]![k]! - factor * rhs[col]![k]!;
      }
    }
  }

  const X: number[][] = Array.from({ length: n }, () => new Array<number>(m).fill(0));
  for (let r = n - 1; r >= 0; r--) {
    const diag = mat[r]![r]!;
    const safeDiag = Math.abs(diag) > 1e-12 ? diag : diag >= 0 ? 1e-12 : -1e-12;
    for (let k = 0; k < m; k++) {
      let sum = rhs[r]![k]!;
      for (let c = r + 1; c < n; c++) {
        sum -= mat[r]![c]! * X[c]![k]!;
      }
      X[r]![k] = sum / safeDiag;
    }
  }

  return X;
}

/**
 * Performs deterministic Ensemble Smoother with Multiple Data Assimilation (ES-MDA)
 * history matching against field production/pressure observations using `@modelscript/eclipse`.
 */
export function runEsMdaHistoryMatch(
  baseDeck: EclipseDeck,
  params: HistoryMatchParamSpec[],
  observations: HistoryObservation[],
  options?: {
    ensembleSize?: number | undefined;
    iterations?: number | undefined;
    seed?: number | undefined;
    totalDays?: number | undefined;
    stepDays?: number | undefined;
  },
): HistoryMatchResult {
  const ensembleSize = Math.max(4, Math.floor(options?.ensembleSize ?? 24));
  const iterations = Math.max(1, Math.floor(options?.iterations ?? 4));
  const seed = options?.seed ?? 42;
  const rng = createSeededRng(seed);

  const sortedObs = [...observations].sort((a, b) => a.timeDays - b.timeDays);
  const maxObsDay = sortedObs.reduce((m, o) => Math.max(m, o.timeDays), 0);
  const totalDays = Math.max(30, options?.totalDays ?? (maxObsDay > 0 ? maxObsDay : 365));
  const stepDays = Math.max(1, options?.stepDays ?? 30);

  const obsItems = extractObservationItems(sortedObs);
  const nParams = params.length;
  const nObs = obsItems.length;

  // Evaluate prior mean baseline
  const priorMeans = params.map((p) => clamp(p.priorMean, p.min, p.max));
  const priorSim = runDeckWithParams(baseDeck, params, priorMeans, totalDays, stepDays);
  const priorVec = buildSimulatedVector(priorSim, sortedObs, obsItems);
  const initialRmse = computeNormalizedRmse(priorVec, obsItems);

  // Initialize parameter ensemble M [nParams][ensembleSize]
  let ensemble: number[][] = Array.from({ length: nParams }, (_, pIdx) => {
    const spec = params[pIdx]!;
    return Array.from({ length: ensembleSize }, () =>
      clamp(spec.priorMean + spec.priorStd * sampleStandardNormal(rng), spec.min, spec.max),
    );
  });

  let bestMeanParams = [...priorMeans];
  let bestRmse = initialRmse;

  // Standard ES-MDA inflation schedule: alpha_k = iterations (sum(1/alpha_k) = 1)
  const alpha = iterations;

  if (nParams > 0 && nObs > 0) {
    for (let iter = 0; iter < iterations; iter++) {
      // 1. Forward evaluate all ensemble members
      const simVectors: number[][] = [];
      for (let j = 0; j < ensembleSize; j++) {
        const memberParams = ensemble.map((row) => row[j]!);
        const sim = runDeckWithParams(baseDeck, params, memberParams, totalDays, stepDays);
        simVectors.push(buildSimulatedVector(sim, sortedObs, obsItems));
      }

      // 2. Compute ensemble means
      const meanM = ensemble.map((row) => row.reduce((acc, val) => acc + val, 0) / ensembleSize);
      const meanD = new Array<number>(nObs).fill(0);
      for (let i = 0; i < nObs; i++) {
        let sum = 0;
        for (let j = 0; j < ensembleSize; j++) {
          sum += simVectors[j]![i]!;
        }
        meanD[i] = sum / ensembleSize;
      }

      // 3. Compute anomalies and sample covariances C_md [nParams x nObs], C_dd [nObs x nObs]
      const denom = Math.max(1, ensembleSize - 1);
      const cMd: number[][] = Array.from({ length: nParams }, () => new Array<number>(nObs).fill(0));
      const cDd: number[][] = Array.from({ length: nObs }, () => new Array<number>(nObs).fill(0));

      for (let j = 0; j < ensembleSize; j++) {
        for (let p = 0; p < nParams; p++) {
          const dm = ensemble[p]![j]! - meanM[p]!;
          for (let i = 0; i < nObs; i++) {
            const dd = simVectors[j]![i]! - meanD[i]!;
            cMd[p]![i] = cMd[p]![i]! + (dm * dd) / denom;
          }
        }
        for (let i = 0; i < nObs; i++) {
          const ddI = simVectors[j]![i]! - meanD[i]!;
          for (let k = i; k < nObs; k++) {
            const ddK = simVectors[j]![k]! - meanD[k]!;
            cDd[i]![k] = cDd[i]![k]! + (ddI * ddK) / denom;
          }
        }
      }
      for (let i = 0; i < nObs; i++) {
        for (let k = 0; k < i; k++) {
          cDd[i]![k] = cDd[k]![i]!;
        }
      }

      // 4. Add inflated observation error covariance alpha * C_D and Tikhonov damping
      let diagAvg = 0;
      for (let i = 0; i < nObs; i++) {
        const obsVar = obsItems[i]!.sigma * obsItems[i]!.sigma;
        cDd[i]![i] = cDd[i]![i]! + alpha * obsVar;
        diagAvg += cDd[i]![i]!;
      }
      const reg = Math.max(1e-9, (diagAvg / nObs) * 1e-6);
      for (let i = 0; i < nObs; i++) {
        cDd[i]![i] = cDd[i]![i]! + reg;
      }

      // 5. Build perturbed innovation matrix [nObs x ensembleSize]: d_obs + sqrt(alpha)*sigma*eps - d_sim
      const innov: number[][] = Array.from({ length: nObs }, (_, i) => {
        const item = obsItems[i]!;
        const noiseScale = Math.sqrt(alpha) * item.sigma;
        return Array.from({ length: ensembleSize }, (_, j) => {
          const dPert = item.value + noiseScale * sampleStandardNormal(rng);
          return dPert - simVectors[j]![i]!;
        });
      });

      // 6. Solve (C_dd + alpha * C_D) * X = innov
      const X = solveLinearSystemMultiRhs(cDd, innov);

      // 7. Compute Kalman update deltaM = C_md * X and apply with damping safeguard
      const deltaM: number[][] = Array.from({ length: nParams }, () => new Array<number>(ensembleSize).fill(0));
      for (let p = 0; p < nParams; p++) {
        for (let j = 0; j < ensembleSize; j++) {
          let sum = 0;
          for (let i = 0; i < nObs; i++) {
            sum += cMd[p]![i]! * X[i]![j]!;
          }
          deltaM[p]![j] = sum;
        }
      }

      let accepted = false;
      for (const stepDamp of [1.0, 0.5, 0.25]) {
        const candEnsemble = ensemble.map((row, p) => {
          const spec = params[p]!;
          return row.map((val, j) => clamp(val + stepDamp * deltaM[p]![j]!, spec.min, spec.max));
        });
        const candMeans = candEnsemble.map((row) => row.reduce((acc, val) => acc + val, 0) / ensembleSize);
        const candSim = runDeckWithParams(baseDeck, params, candMeans, totalDays, stepDays);
        const candVec = buildSimulatedVector(candSim, sortedObs, obsItems);
        const candRmse = computeNormalizedRmse(candVec, obsItems);

        if (candRmse <= bestRmse + 1e-9) {
          ensemble = candEnsemble;
          if (candRmse <= bestRmse) {
            bestRmse = candRmse;
            bestMeanParams = candMeans;
          }
          accepted = true;
          break;
        }
      }

      if (!accepted) {
        // Gentle contraction toward best parameter mean if full Kalman step overshot bounds
        ensemble = ensemble.map((row, p) => {
          const spec = params[p]!;
          const target = bestMeanParams[p]!;
          return row.map((val) => clamp(0.6 * val + 0.4 * target, spec.min, spec.max));
        });
      }
    }
  }

  // Compute posterior mean & std
  const finalEnsembleMeans = ensemble.map((row) => row.reduce((acc, val) => acc + val, 0) / ensembleSize);
  const finalMeanSim = runDeckWithParams(baseDeck, params, finalEnsembleMeans, totalDays, stepDays);
  const finalMeanVec = buildSimulatedVector(finalMeanSim, sortedObs, obsItems);
  const finalMeanRmse = computeNormalizedRmse(finalMeanVec, obsItems);

  const chosenParams = finalMeanRmse <= bestRmse ? finalEnsembleMeans : bestMeanParams;
  const finalSim =
    finalMeanRmse <= bestRmse ? finalMeanSim : runDeckWithParams(baseDeck, params, chosenParams, totalDays, stepDays);
  const finalVec = buildSimulatedVector(finalSim, sortedObs, obsItems);
  const finalRmse = computeNormalizedRmse(finalVec, obsItems);

  const calibratedParams: Record<string, number> = {};
  const posteriorStd: Record<string, number> = {};

  for (let p = 0; p < nParams; p++) {
    const spec = params[p]!;
    const meanVal = chosenParams[p]!;
    const row = ensemble[p]!;
    const variance =
      row.reduce((acc, val) => acc + (val - meanVal) * (val - meanVal), 0) / Math.max(1, ensembleSize - 1);
    calibratedParams[spec.name] = meanVal;
    posteriorStd[spec.name] = Math.sqrt(Math.max(0, variance));
  }

  const matchedTrajectory: HistoryMatchResult["matchedTrajectory"] = sortedObs.map((obs) => {
    const simPt = interpolateSimulationAtTime(finalSim, obs.timeDays, obs.wellName);
    return {
      timeDays: obs.timeDays,
      simOilRate: simPt.oilRate,
      obsOilRate: obs.oilRate,
      simWaterCut: simPt.waterCut,
      obsWaterCut: obs.waterCut,
      simBhp: simPt.bhp,
      obsBhp: obs.bhp,
    };
  });

  const improvementPct = initialRmse > 1e-12 ? Math.max(0, ((initialRmse - finalRmse) / initialRmse) * 100.0) : 0.0;

  return {
    iterations,
    ensembleSize,
    initialRmse,
    finalRmse,
    improvementPct,
    calibratedParams,
    posteriorStd,
    matchedTrajectory,
  };
}

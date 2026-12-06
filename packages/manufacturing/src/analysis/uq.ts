// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ManufacturingFidelity } from "@modelscript/runtime";
import { executeProcessPlan, type ProcessPlanDefinition, type ProcessPlanNode } from "../composer/process-graph.js";
import { UmpExecutionEngine } from "../engine/ump-runner.js";
import type { WorkpieceKpiTotals, WorkpieceState } from "../types.js";
import { isWorkpieceInSpec } from "../workpiece.js";

export interface ParameterDistribution {
  nodeId: string;
  parameter: string;
  mean: number;
  std: number;
  min?: number | undefined;
  max?: number | undefined;
}

export interface FeatureCapabilityStats {
  featureId: string;
  nominalMm: number;
  meanMm: number;
  stdMm: number;
  cp: number;
  cpk: number;
  passRate: number;
}

export interface ProcessPlanUqOptions {
  samples?: number | undefined;
  seed?: number | undefined;
  fidelity?: ManufacturingFidelity | undefined;
  distributions?: readonly ParameterDistribution[] | undefined;
  measurementNoiseStdMm?: number | undefined;
  engine?: UmpExecutionEngine | undefined;
}

export interface ProcessPlanUqResult {
  samples: number;
  seed: number;
  yieldRate: number;
  scrapRate: number;
  kpiMean: WorkpieceKpiTotals;
  kpiStd: WorkpieceKpiTotals;
  featureStats: readonly FeatureCapabilityStats[];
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

function sampleGaussian(rng: () => number): number {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
}

function clamp(val: number, min?: number, max?: number): number {
  let out = val;
  if (min !== undefined && out < min) out = min;
  if (max !== undefined && out > max) out = max;
  return out;
}

function meanAndStd(values: readonly number[]): { mean: number; std: number } {
  if (values.length === 0) return { mean: 0, std: 0 };
  let sum = 0;
  for (const v of values) sum += v;
  const mean = sum / values.length;
  let sq = 0;
  for (const v of values) {
    const d = v - mean;
    sq += d * d;
  }
  const std = Math.sqrt(sq / values.length);
  return { mean, std };
}

/**
 * Runs seeded Monte Carlo uncertainty quantification across a composed Process Plan,
 * computing process yield, scrap rate, KPI distributions, and per-feature Cp/Cpk capability.
 */
export function runProcessPlanUq(
  plan: ProcessPlanDefinition,
  initialWorkpiece: WorkpieceState,
  options?: ProcessPlanUqOptions,
): ProcessPlanUqResult {
  const samples = Math.max(2, Math.floor(options?.samples ?? 40));
  const seed = options?.seed ?? 42;
  const engine = options?.engine ?? new UmpExecutionEngine();
  const measurementNoiseStdMm = options?.measurementNoiseStdMm ?? 0.003;
  const rng = createMulberry32(seed);

  const dists = options?.distributions ?? [];
  const kpiArrays: Record<keyof WorkpieceKpiTotals, number[]> = {
    cycleTimeSec: [],
    energyKwh: [],
    co2Kg: [],
    costUsd: [],
    scrapMassKg: [],
    toolWearFraction: [],
  };
  const featureSamples = new Map<
    string,
    { nominalMm: number; tolPlus: number; tolMinus: number; values: number[]; passes: number }
  >();

  let passCount = 0;

  for (let s = 0; s < samples; s += 1) {
    const sampledOverrides = new Map<string, Record<string, number>>();
    for (const d of dists) {
      const val = clamp(d.mean + d.std * sampleGaussian(rng), d.min, d.max);
      const existing = sampledOverrides.get(d.nodeId) ?? {};
      existing[d.parameter] = val;
      sampledOverrides.set(d.nodeId, existing);
    }

    const perturbedPlan: ProcessPlanDefinition = {
      ...plan,
      nodes: plan.nodes.map((node): ProcessPlanNode => {
        const overrides = sampledOverrides.get(node.id);
        if (!overrides) return node;
        return {
          ...node,
          parameters: { ...(node.parameters ?? {}), ...overrides },
        };
      }),
    };

    const execRes = executeProcessPlan(perturbedPlan, initialWorkpiece, {
      engine,
      defaultFidelity: options?.fidelity,
    });

    const noisyFeatures = execRes.finalWorkpiece.features.map((f) => {
      const basePred = f.measuredValueMm ?? f.predictedValueMm ?? f.nominalMm;
      const noisyVal = basePred + measurementNoiseStdMm * sampleGaussian(rng);
      const inSpec = noisyVal >= f.nominalMm - f.toleranceMinusMm && noisyVal <= f.nominalMm + f.tolerancePlusMm;

      let tracker = featureSamples.get(f.featureId);
      if (!tracker) {
        tracker = {
          nominalMm: f.nominalMm,
          tolPlus: f.tolerancePlusMm,
          tolMinus: f.toleranceMinusMm,
          values: [],
          passes: 0,
        };
        featureSamples.set(f.featureId, tracker);
      }
      tracker.values.push(noisyVal);
      if (inSpec) tracker.passes += 1;

      return { ...f, predictedValueMm: noisyVal, inSpec };
    });

    const sampleWp: WorkpieceState = {
      ...execRes.finalWorkpiece,
      features: noisyFeatures,
    };

    if (execRes.valid && isWorkpieceInSpec(sampleWp)) {
      passCount += 1;
    }

    const kpis = execRes.finalWorkpiece.kpis;
    kpiArrays.cycleTimeSec.push(kpis.cycleTimeSec);
    kpiArrays.energyKwh.push(kpis.energyKwh);
    kpiArrays.co2Kg.push(kpis.co2Kg);
    kpiArrays.costUsd.push(kpis.costUsd);
    kpiArrays.scrapMassKg.push(kpis.scrapMassKg);
    kpiArrays.toolWearFraction.push(kpis.toolWearFraction);
  }

  const cycleStats = meanAndStd(kpiArrays.cycleTimeSec);
  const energyStats = meanAndStd(kpiArrays.energyKwh);
  const co2Stats = meanAndStd(kpiArrays.co2Kg);
  const costStats = meanAndStd(kpiArrays.costUsd);
  const scrapStats = meanAndStd(kpiArrays.scrapMassKg);
  const wearStats = meanAndStd(kpiArrays.toolWearFraction);

  const featureStats: FeatureCapabilityStats[] = [];
  for (const [featureId, tracker] of featureSamples.entries()) {
    const { mean, std } = meanAndStd(tracker.values);
    const effectiveStd = Math.max(1e-9, std);
    const usl = tracker.nominalMm + tracker.tolPlus;
    const lsl = tracker.nominalMm - tracker.tolMinus;
    const cp = (usl - lsl) / (6 * effectiveStd);
    const cpu = (usl - mean) / (3 * effectiveStd);
    const cpl = (mean - lsl) / (3 * effectiveStd);
    const cpk = Math.min(cpu, cpl);
    featureStats.push({
      featureId,
      nominalMm: tracker.nominalMm,
      meanMm: Number(mean.toFixed(6)),
      stdMm: Number(std.toFixed(6)),
      cp: Number(cp.toFixed(4)),
      cpk: Number(cpk.toFixed(4)),
      passRate: Number((tracker.passes / samples).toFixed(4)),
    });
  }

  const yieldRate = Number((passCount / samples).toFixed(4));
  const scrapRate = Number((1 - yieldRate).toFixed(4));

  return {
    samples,
    seed,
    yieldRate,
    scrapRate,
    kpiMean: {
      cycleTimeSec: Number(cycleStats.mean.toFixed(3)),
      energyKwh: Number(energyStats.mean.toFixed(5)),
      co2Kg: Number(co2Stats.mean.toFixed(5)),
      costUsd: Number(costStats.mean.toFixed(4)),
      scrapMassKg: Number(scrapStats.mean.toFixed(5)),
      toolWearFraction: Number(wearStats.mean.toFixed(5)),
    },
    kpiStd: {
      cycleTimeSec: Number(cycleStats.std.toFixed(3)),
      energyKwh: Number(energyStats.std.toFixed(5)),
      co2Kg: Number(co2Stats.std.toFixed(5)),
      costUsd: Number(costStats.std.toFixed(4)),
      scrapMassKg: Number(scrapStats.std.toFixed(5)),
      toolWearFraction: Number(wearStats.std.toFixed(5)),
    },
    featureStats,
  };
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ManufacturingFidelity } from "@modelscript/runtime";
import type { UmpExecutionResult } from "../engine/types.js";
import { UmpExecutionEngine } from "../engine/ump-runner.js";
import type { UmpBinding, WorkpieceState } from "../types.js";
import { isWorkpieceInSpec } from "../workpiece.js";

export interface ParameterBound {
  name: string;
  min: number;
  max: number;
  steps?: number | undefined;
}

export type ParetoObjectiveName =
  | "cycleTimeSec"
  | "energyKwh"
  | "co2Kg"
  | "costUsd"
  | "toolWearFraction"
  | "surfaceRoughnessRaUm"
  | "residualStressMpa";

export interface ParetoCandidate {
  parameters: Record<string, number>;
  objectives: Record<string, number>;
  dominated: boolean;
  inSpec: boolean;
}

export interface ParetoOptimizationOptions {
  binding: UmpBinding;
  workpiece: WorkpieceState;
  fidelity?: ManufacturingFidelity | undefined;
  baseParameters?: Record<string, number | string | boolean> | undefined;
  bounds: readonly ParameterBound[];
  objectives: readonly ParetoObjectiveName[];
  requireInSpec?: boolean | undefined;
  engine?: UmpExecutionEngine | undefined;
}

export interface ParetoOptimizationResult {
  evaluatedCount: number;
  paretoFront: readonly ParetoCandidate[];
  bestByObjective: Record<string, ParetoCandidate>;
  allCandidates: readonly ParetoCandidate[];
}

export function generateParameterGrid(bounds: readonly ParameterBound[]): Record<string, number>[] {
  if (bounds.length === 0) return [{}];

  let grid: Record<string, number>[] = [{}];
  for (const bound of bounds) {
    const count = Math.max(2, Math.floor(bound.steps ?? 4));
    const values: number[] = [];
    for (let i = 0; i < count; i += 1) {
      const t = count === 1 ? 0 : i / (count - 1);
      values.push(Number((bound.min + (bound.max - bound.min) * t).toFixed(6)));
    }

    const nextGrid: Record<string, number>[] = [];
    for (const row of grid) {
      for (const val of values) {
        nextGrid.push({ ...row, [bound.name]: val });
      }
    }
    grid = nextGrid;
  }

  return grid;
}

export function extractObjectiveValue(res: UmpExecutionResult, name: ParetoObjectiveName): number {
  switch (name) {
    case "cycleTimeSec":
      return res.kpiDelta.cycleTimeSec;
    case "energyKwh":
      return res.kpiDelta.energyKwh;
    case "co2Kg":
      return res.kpiDelta.co2Kg;
    case "costUsd":
      return res.kpiDelta.costUsd;
    case "toolWearFraction":
      return res.kpiDelta.toolWearFraction;
    case "surfaceRoughnessRaUm":
      return res.workpieceOut.materialState.surfaceRoughnessRaUm ?? 0;
    case "residualStressMpa":
      return res.workpieceOut.materialState.residualStressMpa ?? 0;
  }
}

function dominates(
  a: Record<string, number>,
  b: Record<string, number>,
  objectives: readonly ParetoObjectiveName[],
): boolean {
  let strictlyBetter = false;
  for (const obj of objectives) {
    const va = a[obj] ?? 0;
    const vb = b[obj] ?? 0;
    if (va > vb) return false;
    if (va < vb) strictlyBetter = true;
  }
  return strictlyBetter;
}

/**
 * Evaluates a deterministic DOE grid over `options.bounds` and extracts the
 * non-dominated Pareto front minimizing all requested `options.objectives`.
 */
export function optimizeUmpParameters(options: ParetoOptimizationOptions): ParetoOptimizationResult {
  const engine = options.engine ?? new UmpExecutionEngine();
  const fidelity = options.fidelity ?? "L0-dae";
  const grid = generateParameterGrid(options.bounds);
  const requireInSpec = options.requireInSpec ?? true;

  const rawCandidates: ParetoCandidate[] = [];
  for (const paramCombo of grid) {
    const mergedParams: Record<string, number | string | boolean> = {
      ...(options.binding.processParameters ?? {}),
      ...(options.baseParameters ?? {}),
      ...paramCombo,
    };

    const res = engine.execute({
      stepId: "pareto-eval",
      binding: options.binding,
      workpiece: options.workpiece,
      fidelity,
      parameters: mergedParams,
    });

    const objectives: Record<string, number> = {};
    for (const obj of options.objectives) {
      objectives[obj] = extractObjectiveValue(res, obj);
    }

    rawCandidates.push({
      parameters: paramCombo,
      objectives,
      dominated: false,
      inSpec: isWorkpieceInSpec(res.workpieceOut),
    });
  }

  const eligibleIndices: number[] = [];
  for (let i = 0; i < rawCandidates.length; i += 1) {
    const c = rawCandidates[i]!;
    if (!requireInSpec || c.inSpec) {
      eligibleIndices.push(i);
    } else {
      c.dominated = true;
    }
  }

  for (const i of eligibleIndices) {
    const ci = rawCandidates[i]!;
    for (const j of eligibleIndices) {
      if (i === j) continue;
      const cj = rawCandidates[j]!;
      if (dominates(cj.objectives, ci.objectives, options.objectives)) {
        ci.dominated = true;
        break;
      }
    }
  }

  const paretoFront = rawCandidates.filter((c) => !c.dominated);
  const bestPool = paretoFront.length > 0 ? paretoFront : rawCandidates;
  const bestByObjective: Record<string, ParetoCandidate> = {};

  for (const obj of options.objectives) {
    let best: ParetoCandidate | undefined;
    for (const cand of bestPool) {
      if (!best || (cand.objectives[obj] ?? Infinity) < (best.objectives[obj] ?? Infinity)) {
        best = cand;
      }
    }
    if (best) {
      bestByObjective[obj] = best;
    }
  }

  return {
    evaluatedCount: rawCandidates.length,
    paretoFront,
    bestByObjective,
    allCandidates: rawCandidates,
  };
}

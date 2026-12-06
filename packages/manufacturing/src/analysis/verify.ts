// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ManufacturingFidelity } from "@modelscript/runtime";
import { executeProcessPlan, type ProcessPlanDefinition } from "../composer/process-graph.js";
import type { UmpExecutionEngine } from "../engine/ump-runner.js";
import type { WorkpieceState } from "../types.js";
import { isWorkpieceInSpec } from "../workpiece.js";

export type ManufacturingInvariantMetric =
  | "maxPowerKw"
  | "maxSpindleRpm"
  | "maxTemperatureK"
  | "maxResidualStressMpa"
  | "maxRoughnessRaUm"
  | "maxToolWearFraction"
  | "allFeaturesInSpec";

export interface ManufacturingInvariant {
  id: string;
  description: string;
  metric: ManufacturingInvariantMetric;
  limit?: number | undefined;
}

export interface InvariantCheckResult {
  invariantId: string;
  description: string;
  passed: boolean;
  observedValue?: number | undefined;
  limit?: number | undefined;
  counterexampleStepId?: string | undefined;
}

export interface FormalVerificationReport {
  passed: boolean;
  checks: readonly InvariantCheckResult[];
  safetyMargins: Record<string, number>;
}

export const DEFAULT_MANUFACTURING_INVARIANTS: readonly ManufacturingInvariant[] = [
  {
    id: "INV-POWER",
    description: "Peak spindle/chamber power remains within machine electrical capacity",
    metric: "maxPowerKw",
    limit: 150,
  },
  {
    id: "INV-WEAR",
    description: "Cumulative tool wear fraction remains below critical failure threshold (0.85)",
    metric: "maxToolWearFraction",
    limit: 0.85,
  },
  {
    id: "INV-STRESS",
    description: "Final workpiece residual stress remains below yield safety limit",
    metric: "maxResidualStressMpa",
    limit: 250,
  },
  {
    id: "INV-QIF-SPEC",
    description: "All QIF quality features satisfy bilateral dimensional tolerances",
    metric: "allFeaturesInSpec",
  },
];

interface PeakObservation {
  value: number;
  stepId: string;
}

function observeMetricPeak(
  metric: Exclude<ManufacturingInvariantMetric, "allFeaturesInSpec">,
  stepPeaks: ReadonlyArray<{
    stepId: string;
    powerKw: number;
    spindleRpm: number;
    temperatureK: number;
    residualStressMpa: number;
    roughnessRaUm: number;
    toolWearFraction: number;
  }>,
  finalWorkpiece: WorkpieceState,
): PeakObservation {
  if (metric === "maxResidualStressMpa") {
    return {
      value: finalWorkpiece.materialState.residualStressMpa ?? 0,
      stepId: finalWorkpiece.genealogy[finalWorkpiece.genealogy.length - 1]?.stepId ?? "final",
    };
  }
  if (metric === "maxRoughnessRaUm") {
    return {
      value: finalWorkpiece.materialState.surfaceRoughnessRaUm ?? 0,
      stepId: finalWorkpiece.genealogy[finalWorkpiece.genealogy.length - 1]?.stepId ?? "final",
    };
  }

  let best: PeakObservation = { value: 0, stepId: stepPeaks[0]?.stepId ?? "entry" };
  for (const s of stepPeaks) {
    const val =
      metric === "maxPowerKw"
        ? s.powerKw
        : metric === "maxSpindleRpm"
          ? s.spindleRpm
          : metric === "maxTemperatureK"
            ? s.temperatureK
            : s.toolWearFraction;
    if (val > best.value) {
      best = { value: val, stepId: s.stepId };
    }
  }
  return best;
}

/**
 * Verifies safety, equipment, and quality invariants over a Process Plan simulation,
 * returning formal check outcomes, safety margins, and falsifying step counterexamples.
 */
export function verifyProcessPlanSafety(
  plan: ProcessPlanDefinition,
  initialWorkpiece: WorkpieceState,
  invariants: readonly ManufacturingInvariant[] = DEFAULT_MANUFACTURING_INVARIANTS,
  options?: { fidelity?: ManufacturingFidelity | undefined; engine?: UmpExecutionEngine | undefined },
): FormalVerificationReport {
  const execRes = executeProcessPlan(plan, initialWorkpiece, {
    engine: options?.engine,
    defaultFidelity: options?.fidelity,
  });

  const stepPeaks = execRes.steps.map((step) => {
    const telemetry = step.result?.telemetry ?? [];
    let powerKw = 0;
    let spindleRpm = 0;
    let temperatureK = 0;
    let toolWearFraction = step.result?.kpiDelta.toolWearFraction ?? 0;

    for (const sample of telemetry) {
      if (sample.powerKw > powerKw) powerKw = sample.powerKw;
      if ((sample.spindleRpm ?? 0) > spindleRpm) spindleRpm = sample.spindleRpm ?? 0;
      if (sample.temperatureK > temperatureK) temperatureK = sample.temperatureK;
      if ((sample.toolWearFraction ?? 0) > toolWearFraction) {
        toolWearFraction = sample.toolWearFraction ?? 0;
      }
    }

    return {
      stepId: step.nodeId,
      powerKw,
      spindleRpm,
      temperatureK,
      residualStressMpa: step.result?.workpieceOut.materialState.residualStressMpa ?? 0,
      roughnessRaUm: step.result?.workpieceOut.materialState.surfaceRoughnessRaUm ?? 0,
      toolWearFraction,
    };
  });

  const checks: InvariantCheckResult[] = [];
  const safetyMargins: Record<string, number> = {};

  for (const inv of invariants) {
    if (inv.metric === "allFeaturesInSpec") {
      const ok = execRes.valid && isWorkpieceInSpec(execRes.finalWorkpiece);
      checks.push({
        invariantId: inv.id,
        description: inv.description,
        passed: ok,
        ...(ok ? {} : { counterexampleStepId: execRes.steps[execRes.steps.length - 1]?.nodeId ?? "final" }),
      });
      safetyMargins[inv.id] = ok ? 1 : 0;
      continue;
    }

    const peak = observeMetricPeak(inv.metric, stepPeaks, execRes.finalWorkpiece);
    const limit = inv.limit ?? Infinity;
    const passed = execRes.valid && peak.value <= limit;
    if (Number.isFinite(limit)) {
      safetyMargins[inv.id] = Number((limit - peak.value).toFixed(4));
    }

    checks.push({
      invariantId: inv.id,
      description: inv.description,
      passed,
      observedValue: Number(peak.value.toFixed(4)),
      ...(Number.isFinite(limit) ? { limit } : {}),
      ...(passed ? {} : { counterexampleStepId: peak.stepId }),
    });
  }

  return {
    passed: execRes.valid && checks.every((c) => c.passed),
    checks,
    safetyMargins,
  };
}

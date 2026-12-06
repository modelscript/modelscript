// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ManufacturingFidelity } from "@modelscript/runtime";
import type { UmpExecutionRequest, UmpExecutionResult, UmpTelemetrySample } from "../engine/types.js";
import { UmpExecutionEngine } from "../engine/ump-runner.js";

export interface LiveEquipmentSample {
  timeSec: number;
  powerKw?: number | undefined;
  cuttingForceN?: number | undefined;
  temperatureK?: number | undefined;
  spindleRpm?: number | undefined;
  meltPoolDepthUm?: number | undefined;
}

export interface TwinAlarm {
  severity: "warning" | "critical";
  code: string;
  metric: string;
  timeSec: number;
  predicted: number;
  measured: number;
  relativeResidual: number;
  recommendation: string;
}

export interface ShadowTwinOptions {
  warningResidualThreshold?: number | undefined;
  criticalResidualThreshold?: number | undefined;
  fidelity?: ManufacturingFidelity | undefined;
  engine?: UmpExecutionEngine | undefined;
}

export interface ShadowTwinSyncReport {
  stepId: string;
  samplesProcessed: number;
  meanRelativeResidualByMetric: Record<string, number>;
  maxRelativeResidual: number;
  driftDetected: boolean;
  interlockRecommended: boolean;
  alarms: readonly TwinAlarm[];
  predictedResult: UmpExecutionResult;
}

function interpolateSample(telemetry: readonly UmpTelemetrySample[], timeSec: number): UmpTelemetrySample | undefined {
  if (telemetry.length === 0) return undefined;
  const first = telemetry[0]!;
  const last = telemetry[telemetry.length - 1]!;
  if (timeSec <= first.timeSec) return first;
  if (timeSec >= last.timeSec) return last;

  for (let i = 0; i < telemetry.length - 1; i += 1) {
    const a = telemetry[i]!;
    const b = telemetry[i + 1]!;
    if (timeSec >= a.timeSec && timeSec <= b.timeSec) {
      const span = b.timeSec - a.timeSec;
      const t = span > 1e-9 ? (timeSec - a.timeSec) / span : 0;
      const lerp = (x: number | undefined, y: number | undefined): number | undefined =>
        x !== undefined && y !== undefined ? x + (y - x) * t : (x ?? y);
      return {
        timeSec,
        powerKw: a.powerKw + (b.powerKw - a.powerKw) * t,
        temperatureK: a.temperatureK + (b.temperatureK - a.temperatureK) * t,
        spindleRpm: lerp(a.spindleRpm, b.spindleRpm),
        cuttingForceN: lerp(a.cuttingForceN, b.cuttingForceN),
        torqueNm: lerp(a.torqueNm, b.torqueNm),
        toolWearFraction: lerp(a.toolWearFraction, b.toolWearFraction),
        meltPoolDepthUm: lerp(a.meltPoolDepthUm, b.meltPoolDepthUm),
      };
    }
  }
  return last;
}

/**
 * Synchronizes a Shadow Digital Twin against live equipment telemetry,
 * computing residuals, detecting process/tool drift, and raising interlock alarms.
 */
export function runShadowTwinSync(
  req: UmpExecutionRequest,
  liveSamples: readonly LiveEquipmentSample[],
  options?: ShadowTwinOptions,
): ShadowTwinSyncReport {
  const engine = options?.engine ?? new UmpExecutionEngine();
  const warnThresh = options?.warningResidualThreshold ?? 0.15;
  const critThresh = options?.criticalResidualThreshold ?? 0.3;

  const effectiveReq: UmpExecutionRequest = options?.fidelity ? { ...req, fidelity: options.fidelity } : req;
  const predictedResult = engine.execute(effectiveReq);

  const alarms: TwinAlarm[] = [];
  const residualSums = new Map<string, { sum: number; count: number }>();
  let maxRelativeResidual = 0;

  const metrics: ReadonlyArray<keyof Omit<LiveEquipmentSample, "timeSec">> = [
    "powerKw",
    "cuttingForceN",
    "temperatureK",
    "spindleRpm",
    "meltPoolDepthUm",
  ];

  for (const live of liveSamples) {
    const pred = interpolateSample(predictedResult.telemetry, live.timeSec);
    if (!pred) continue;

    for (const metric of metrics) {
      const measured = live[metric];
      const predicted = pred[metric];
      if (measured === undefined || predicted === undefined) continue;

      const rel = Math.abs(measured - predicted) / Math.max(Math.abs(predicted), 1e-6);
      if (rel > maxRelativeResidual) maxRelativeResidual = rel;

      const tracker = residualSums.get(metric) ?? { sum: 0, count: 0 };
      tracker.sum += rel;
      tracker.count += 1;
      residualSums.set(metric, tracker);

      if (rel >= critThresh) {
        alarms.push({
          severity: "critical",
          code: "TWIN_INTERLOCK_CRITICAL",
          metric,
          timeSec: live.timeSec,
          predicted: Number(predicted.toFixed(4)),
          measured: Number(measured.toFixed(4)),
          relativeResidual: Number(rel.toFixed(4)),
          recommendation: `Trigger feed-hold / safety interlock: ${metric} drifted ${(rel * 100).toFixed(1)}% from twin prediction.`,
        });
      } else if (rel >= warnThresh) {
        alarms.push({
          severity: "warning",
          code: "TWIN_DRIFT_WARNING",
          metric,
          timeSec: live.timeSec,
          predicted: Number(predicted.toFixed(4)),
          measured: Number(measured.toFixed(4)),
          relativeResidual: Number(rel.toFixed(4)),
          recommendation: `Schedule tool inspection / recalibrate overlay: ${metric} drifted ${(rel * 100).toFixed(1)}%.`,
        });
      }
    }
  }

  const meanRelativeResidualByMetric: Record<string, number> = {};
  for (const [metric, tracker] of residualSums.entries()) {
    meanRelativeResidualByMetric[metric] = Number((tracker.sum / tracker.count).toFixed(5));
  }

  return {
    stepId: req.stepId,
    samplesProcessed: liveSamples.length,
    meanRelativeResidualByMetric,
    maxRelativeResidual: Number(maxRelativeResidual.toFixed(5)),
    driftDetected: alarms.length > 0,
    interlockRecommended: alarms.some((a) => a.severity === "critical"),
    alarms,
    predictedResult,
  };
}

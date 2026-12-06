// SPDX-License-Identifier: AGPL-3.0-or-later

import { stringifyModelScriptYaml, type ModelScriptManifest } from "@modelscript/runtime";
import type { WorkpieceState } from "../types.js";
import type { ShadowTwinSyncReport } from "./shadow-twin.js";

export interface QifMeasurementObservation {
  featureId: string;
  measuredValueMm: number;
}

export interface CalibrationInput {
  baseManifest: ModelScriptManifest;
  overlayPackageName: string;
  overlayVersion: string;
  twinReport: ShadowTwinSyncReport;
  qifMeasurements?: readonly QifMeasurementObservation[] | undefined;
  workpiece?: WorkpieceState | undefined;
}

export interface CalibratedParameterDelta {
  metric: string;
  previousValue: number;
  calibratedValue: number;
  scaleFactor: number;
}

export interface CalibrationResult {
  calibratedDeltas: readonly CalibratedParameterDelta[];
  overlayManifest: ModelScriptManifest;
  overlayYaml: string;
  summary: string;
}

/**
 * Re-identifies drifted material/tool parameters from Shadow Digital Twin residuals
 * and post-process QIF metrology observations, emitting a valid calibrated overlay `modelscript.yaml`.
 */
export function calibrateManufacturingOverlay(input: CalibrationInput): CalibrationResult {
  const base = input.baseManifest;
  const baseMfg = base.manufacturing;
  if (!baseMfg) {
    throw new Error(`Base manifest '${base.name}' does not contain a 'manufacturing' section.`);
  }

  const forceRes = input.twinReport.meanRelativeResidualByMetric["cuttingForceN"] ?? 0;
  const powerRes = input.twinReport.meanRelativeResidualByMetric["powerKw"] ?? 0;
  const tempRes = input.twinReport.meanRelativeResidualByMetric["temperatureK"] ?? 0;
  const loadDrift = Math.max(forceRes, powerRes);

  const baseMetrics: Record<string, number> = { ...(baseMfg.envelope?.metrics ?? {}) };
  const calibratedDeltas: CalibratedParameterDelta[] = [];

  if (loadDrift > 0 && baseMetrics["machinabilityIndex"] !== undefined) {
    const prev = baseMetrics["machinabilityIndex"];
    const scale = 1 / (1 + loadDrift);
    const next = Number((prev * scale).toFixed(5));
    baseMetrics["machinabilityIndex"] = next;
    calibratedDeltas.push({
      metric: "machinabilityIndex",
      previousValue: prev,
      calibratedValue: next,
      scaleFactor: Number(scale.toFixed(5)),
    });
  } else if (loadDrift > 0) {
    const prev = baseMetrics["wearMultiplier"] ?? 1.0;
    const scale = 1 + loadDrift;
    const next = Number((prev * scale).toFixed(5));
    baseMetrics["wearMultiplier"] = next;
    calibratedDeltas.push({
      metric: "wearMultiplier",
      previousValue: prev,
      calibratedValue: next,
      scaleFactor: Number(scale.toFixed(5)),
    });
  }

  if (tempRes > 0) {
    const prev = baseMetrics["thermalDriftCoeff"] ?? 1.0;
    const scale = 1 + tempRes;
    const next = Number((prev * scale).toFixed(5));
    baseMetrics["thermalDriftCoeff"] = next;
    calibratedDeltas.push({
      metric: "thermalDriftCoeff",
      previousValue: prev,
      calibratedValue: next,
      scaleFactor: Number(scale.toFixed(5)),
    });
  }

  let calibratedToleranceMm = baseMfg.envelope?.toleranceMinMm;
  if (input.qifMeasurements && input.qifMeasurements.length > 0 && input.workpiece) {
    let maxAbsError = 0;
    for (const obs of input.qifMeasurements) {
      const feat = input.workpiece.features.find((f) => f.featureId === obs.featureId);
      if (feat) {
        const err = Math.abs(obs.measuredValueMm - feat.nominalMm);
        if (err > maxAbsError) maxAbsError = err;
      }
    }
    if (maxAbsError > 0 && calibratedToleranceMm !== undefined && maxAbsError > calibratedToleranceMm) {
      const prevTol = calibratedToleranceMm;
      calibratedToleranceMm = Number(maxAbsError.toFixed(5));
      calibratedDeltas.push({
        metric: "toleranceMinMm",
        previousValue: prevTol,
        calibratedValue: calibratedToleranceMm,
        scaleFactor: Number((calibratedToleranceMm / prevTol).toFixed(5)),
      });
    }
  }

  const overlayManifest: ModelScriptManifest = {
    name: input.overlayPackageName,
    version: input.overlayVersion,
    description: `Calibrated overlay extending ${base.name}@${base.version} from twin step '${input.twinReport.stepId}'`,
    license: base.license ?? "AGPL-3.0-or-later",
    dependencies: {
      [base.name]: base.version,
    },
    manufacturing: {
      ...baseMfg,
      envelope: {
        ...(baseMfg.envelope ?? {}),
        ...(calibratedToleranceMm !== undefined ? { toleranceMinMm: calibratedToleranceMm } : {}),
        metrics: baseMetrics,
      },
    },
  };

  const overlayYaml = stringifyModelScriptYaml(overlayManifest);
  const summary =
    calibratedDeltas.length > 0
      ? `Calibrated ${calibratedDeltas.length} parameter(s) from ${base.name}@${base.version} -> ${input.overlayPackageName}@${input.overlayVersion}.`
      : `No drift adjustment required; generated identity overlay ${input.overlayPackageName}@${input.overlayVersion}.`;

  return {
    calibratedDeltas,
    overlayManifest,
    overlayYaml,
    summary,
  };
}

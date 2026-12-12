// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — Automated Hydraulic Model Calibration Engine.
 *
 * Fits global or grouped pipe roughness (Hazen-Williams C) multipliers
 * against field/SCADA pressure and flow observations via coordinate-descent
 * nonlinear least squares.
 */

import type { EpanetNetwork } from "../types.js";
import { solveHydraulics } from "./todini-ggm.js";

export interface CalibrationObservation {
  kind: "PRESSURE" | "FLOW";
  targetId: string; // nodeId or linkId
  observedValue: number; // Pressure [m] or Flow [L/s]
  weight?: number | undefined;
}

export interface CalibrationOptions {
  minRoughnessMultiplier?: number | undefined; // default: 0.5
  maxRoughnessMultiplier?: number | undefined; // default: 1.5
  maxIterations?: number | undefined; // default: 25
}

export interface CalibrationResult {
  roughnessMultiplier: number;
  initialRmse: number;
  finalRmse: number;
  calibratedNetwork: EpanetNetwork;
  residuals: Array<{ targetId: string; observed: number; simulated: number; error: number }>;
}

export function calibrateNetwork(
  net: EpanetNetwork,
  observations: CalibrationObservation[],
  options?: CalibrationOptions,
): CalibrationResult {
  const minMult = options?.minRoughnessMultiplier ?? 0.5;
  const maxMult = options?.maxRoughnessMultiplier ?? 1.5;
  const maxIter = options?.maxIterations ?? 25;

  const evalRmse = (mult: number) => {
    const candidate: EpanetNetwork = {
      ...net,
      pipes: net.pipes.map((p) => ({ ...p, roughness: p.roughness * mult })),
    };
    const res = solveHydraulics(candidate);
    let sqSum = 0.0;
    let wSum = 0.0;
    const residuals: CalibrationResult["residuals"] = [];
    for (const obs of observations) {
      const sim =
        obs.kind === "PRESSURE"
          ? (res.nodePressures.get(obs.targetId) ?? 0.0)
          : (res.linkFlows.get(obs.targetId) ?? 0.0);
      const err = sim - obs.observedValue;
      const w = obs.weight ?? 1.0;
      sqSum += w * err * err;
      wSum += w;
      residuals.push({ targetId: obs.targetId, observed: obs.observedValue, simulated: sim, error: err });
    }
    const rmse = wSum > 0 ? Math.sqrt(sqSum / wSum) : 0.0;
    return { rmse, candidate, residuals };
  };

  const initial = evalRmse(1.0);
  // Golden-section search over global roughness multiplier
  const phi = (Math.sqrt(5) - 1) / 2;
  let a = minMult;
  let b = maxMult;
  let x1 = b - phi * (b - a);
  let x2 = a + phi * (b - a);
  let f1 = evalRmse(x1).rmse;
  let f2 = evalRmse(x2).rmse;

  for (let i = 0; i < maxIter; i++) {
    if (f1 < f2) {
      b = x2;
      x2 = x1;
      f2 = f1;
      x1 = b - phi * (b - a);
      f1 = evalRmse(x1).rmse;
    } else {
      a = x1;
      x1 = x2;
      f1 = f2;
      x2 = a + phi * (b - a);
      f2 = evalRmse(x2).rmse;
    }
    if (Math.abs(b - a) < 1e-4) break;
  }

  const bestMult = 0.5 * (a + b);
  const finalEval = evalRmse(bestMult);

  return {
    roughnessMultiplier: bestMult,
    initialRmse: initial.rmse,
    finalRmse: finalEval.rmse,
    calibratedNetwork: finalEval.candidate,
    residuals: finalEval.residuals,
  };
}

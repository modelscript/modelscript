// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — Live SCADA Operational Digital Twin Engine.
 *
 * Forks a `TableArena` with live SCADA demand/status overrides, executes a fast
 * WASM-cached hydraulic solve, and flags pressure/flow residual anomalies for
 * real-time burst and leakage detection.
 */

import type { TableArena } from "@modelscript/dsl";
import { solveHydraulicsFromArena } from "./todini-ggm.js";

export interface ScadaTelemetryPoint {
  sensorId: string;
  kind: "PRESSURE" | "FLOW";
  targetId: string;
  measuredValue: number; // Pressure [m] or Flow [L/s]
}

export interface ScadaAnomalyAlert {
  sensorId: string;
  targetId: string;
  kind: "PRESSURE" | "FLOW";
  measured: number;
  predicted: number;
  residual: number;
  severity: "LOW" | "MODERATE" | "HIGH";
}

export interface ScadaDigitalTwinResult {
  converged: boolean;
  rmse: number;
  alerts: ScadaAnomalyAlert[];
  burstSuspected: boolean;
}

export function runScadaDigitalTwinStep(
  arena: TableArena,
  telemetry: ScadaTelemetryPoint[],
  options?: {
    pressureAlertThresholdM?: number | undefined; // default: 3.0 m
    flowAlertThresholdLps?: number | undefined; // default: 5.0 L/s
    demandScaleFactor?: number | undefined;
    useWasm?: boolean | undefined;
  },
): ScadaDigitalTwinResult {
  const pThresh = options?.pressureAlertThresholdM ?? 3.0;
  const qThresh = options?.flowAlertThresholdLps ?? 5.0;

  let activeArena = arena;
  if (options?.demandScaleFactor !== undefined && options.demandScaleFactor !== 1.0) {
    const jSlab = arena.slabs.get("JUNCTIONS");
    const dems = jSlab?.f64Cols.get("demand");
    if (dems) {
      const f64 = [];
      for (let i = 0; i < dems.length; i++) {
        f64.push({
          section: "JUNCTIONS",
          column: "demand",
          rowIndex: i,
          value: dems[i]! * options.demandScaleFactor,
        });
      }
      activeArena = arena.fork({ f64 });
    }
  }

  const hyd = solveHydraulicsFromArena(activeArena, { useWasm: options?.useWasm ?? true });
  const alerts: ScadaAnomalyAlert[] = [];
  let sqSum = 0.0;

  for (const pt of telemetry) {
    const predicted =
      pt.kind === "PRESSURE" ? (hyd.nodePressures.get(pt.targetId) ?? 0.0) : (hyd.linkFlows.get(pt.targetId) ?? 0.0);
    const residual = pt.measuredValue - predicted;
    sqSum += residual * residual;

    const thresh = pt.kind === "PRESSURE" ? pThresh : qThresh;
    const absRes = Math.abs(residual);
    if (absRes >= thresh) {
      alerts.push({
        sensorId: pt.sensorId,
        targetId: pt.targetId,
        kind: pt.kind,
        measured: pt.measuredValue,
        predicted,
        residual,
        severity: absRes >= thresh * 2.5 ? "HIGH" : absRes >= thresh * 1.5 ? "MODERATE" : "LOW",
      });
    }
  }

  const rmse = telemetry.length > 0 ? Math.sqrt(sqSum / telemetry.length) : 0.0;
  return {
    converged: hyd.converged,
    rmse,
    alerts,
    burstSuspected: alerts.some((a) => a.severity === "HIGH" || (a.kind === "PRESSURE" && a.residual < -pThresh)),
  };
}

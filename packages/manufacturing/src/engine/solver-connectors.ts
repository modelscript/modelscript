// SPDX-License-Identifier: AGPL-3.0-or-later

import type { WorkpieceKpiTotals } from "../types.js";
import { advanceWorkpieceState } from "../workpiece.js";
import type { UmpExecutionRequest, UmpExecutionResult } from "./types.js";

/** Configuration options for the Modelica L0 DAE solver connector hook. */
export interface ModelicaDaeConnectorOptions {
  simulateFn?:
    | ((
        sourcePath: string,
        params: Record<string, number | string | boolean>,
      ) => {
        cycleTimeSec?: number | undefined;
        energyKwh?: number | undefined;
        residualStressMpa?: number | undefined;
        surfaceRoughnessRaUm?: number | undefined;
        notes?: readonly string[] | undefined;
      })
    | undefined;
  sourceResolver?: ((relPath: string) => string | undefined) | undefined;
}

/** Supported external continuum & batch compute backends for L2 UMP execution. */
export type ContinuumDispatchBackend = "fea" | "cfd" | "cantera" | "slurm";

/** Configuration options for the L2 continuum solver dispatch hook. */
export interface ContinuumDispatchConnectorOptions {
  backend?: ContinuumDispatchBackend | undefined;
  dispatchFn?:
    | ((
        deck: string,
        backend: ContinuumDispatchBackend,
        req: UmpExecutionRequest,
      ) => {
        residualStressMpa?: number | undefined;
        maxTemperatureK?: number | undefined;
        notes?: readonly string[] | undefined;
      })
    | undefined;
}

const MODELICA_REAL_PARAM_RE =
  /\bparameter\s+Real\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*\([^)]*\))?\s*=\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)\b/g;

function extractModelicaRealParameters(sourceText: string): Record<string, number> {
  const defaults: Record<string, number> = {};
  MODELICA_REAL_PARAM_RE.lastIndex = 0;
  let match: RegExpExecArray | null = MODELICA_REAL_PARAM_RE.exec(sourceText);
  while (match !== null) {
    const name = match[1];
    const rawValue = match[2];
    if (name !== undefined && rawValue !== undefined) {
      const parsed = Number(rawValue);
      if (Number.isFinite(parsed)) {
        defaults[name] = parsed;
      }
    }
    match = MODELICA_REAL_PARAM_RE.exec(sourceText);
  }
  return defaults;
}

/**
 * Builds a turnkey `daeSolverHook` for `L0DaeAdapter` that resolves the manifest's
 * `L0-dae` Modelica asset, parses `parameter Real` defaults, and delegates execution
 * to a caller-provided Modelica DAE runner.
 */
export function createModelicaDaeHook(
  options?: ModelicaDaeConnectorOptions,
): NonNullable<UmpExecutionRequest["daeSolverHook"]> {
  return (req: UmpExecutionRequest): Partial<UmpExecutionResult> | undefined => {
    const l0Path = req.binding.ump.manufacturing?.fidelities?.["L0-dae"];
    if (!l0Path) {
      return undefined;
    }

    const solverNotes: string[] = [];
    let parsedDefaults: Record<string, number> = {};

    if (options?.sourceResolver) {
      const sourceText = options.sourceResolver(l0Path);
      if (sourceText !== undefined) {
        parsedDefaults = extractModelicaRealParameters(sourceText);
        const paramCount = Object.keys(parsedDefaults).length;
        solverNotes.push(`Modelica L0 hook parsed ${paramCount} parameters from ${l0Path}`);
      }
    }

    if (!options?.simulateFn) {
      return solverNotes.length > 0 ? { solverNotes } : undefined;
    }

    const effectiveParams: Record<string, number | string | boolean> = {
      ...parsedDefaults,
      ...req.parameters,
    };
    const simOut = options.simulateFn(l0Path, effectiveParams);
    if (simOut.notes) {
      solverNotes.push(...simOut.notes);
    }

    const hasKpiOverride = simOut.cycleTimeSec !== undefined || simOut.energyKwh !== undefined;
    let kpiDelta: WorkpieceKpiTotals | undefined;
    if (hasKpiOverride) {
      const cycleTimeSec = simOut.cycleTimeSec ?? 60;
      const energyKwh = simOut.energyKwh ?? 0;
      const carbonIntensity = req.carbonIntensityKgPerKwh ?? 0.4;
      kpiDelta = {
        cycleTimeSec,
        energyKwh,
        co2Kg: Number((energyKwh * carbonIntensity).toFixed(5)),
        costUsd: Number(((cycleTimeSec / 3600) * 65 + energyKwh * 0.15).toFixed(4)),
        scrapMassKg: 0,
        toolWearFraction: 0,
      };
    }

    const hasMaterialOverride = simOut.residualStressMpa !== undefined || simOut.surfaceRoughnessRaUm !== undefined;
    const workpieceOut = hasMaterialOverride
      ? advanceWorkpieceState(req.workpiece, {
          step: {
            stepId: req.stepId,
            umpPackage: req.binding.ump.name,
            umpVersion: req.binding.ump.version,
            toolPackage: Object.values(req.binding.tools)[0]?.name,
            materialPackage: Object.values(req.binding.materials)[0]?.name,
            timestampIso: req.timestampIso ?? "2026-12-05T00:00:00Z",
            fidelity: "L0-dae",
            parameters: effectiveParams,
          },
          materialState: {
            ...(simOut.residualStressMpa !== undefined ? { residualStressMpa: simOut.residualStressMpa } : {}),
            ...(simOut.surfaceRoughnessRaUm !== undefined ? { surfaceRoughnessRaUm: simOut.surfaceRoughnessRaUm } : {}),
          },
          ...(kpiDelta !== undefined ? { kpiDelta } : {}),
        })
      : undefined;

    return {
      ...(kpiDelta !== undefined ? { kpiDelta } : {}),
      ...(workpieceOut !== undefined ? { workpieceOut } : {}),
      ...(solverNotes.length > 0 ? { solverNotes } : {}),
    };
  };
}

/**
 * Builds a turnkey `continuumRunnerHook` for `L2ContinuumAdapter` that dispatches
 * synthesized continuum decks to FEA/CFD/Cantera/Slurm backends or validates
 * deck directives deterministically when no external dispatcher is configured.
 */
export function createContinuumDispatchHook(
  options?: ContinuumDispatchConnectorOptions,
): NonNullable<UmpExecutionRequest["continuumRunnerHook"]> {
  const backend: ContinuumDispatchBackend = options?.backend ?? "fea";
  return (deck: string, req: UmpExecutionRequest) => {
    if (options?.dispatchFn) {
      return options.dispatchFn(deck, backend, req);
    }

    const lines = deck.split("\n");
    const stepMatch = /^\*STEP_ID\s+(.+)$/m.exec(deck);
    const materialMatch = /^\*MATERIAL\s+(.+)$/m.exec(deck);
    const stepId = stepMatch?.[1]?.trim();
    const material = materialMatch?.[1]?.trim();

    const notes: string[] = [`L2 continuum dispatch (${backend}): deck validated (${lines.length} lines).`];
    if (!stepId || !material) {
      notes.push(`L2 continuum dispatch (${backend}): deck missing ${!stepId ? "*STEP_ID" : "*MATERIAL"} directive.`);
    }

    return { notes };
  };
}

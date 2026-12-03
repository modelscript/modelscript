// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CadComponent } from "@modelscript/cad-viewer";
import type { EnsembleConfig, EnsembleMode, EnsembleParameterSpec, TrackedFrame3DSpec } from "@modelscript/simulate";

export function buildDefaultEnsembleParamSpec(
  name: string,
  nominalValue: number,
  mode: EnsembleMode,
): EnsembleParameterSpec {
  const span = Math.abs(nominalValue) > 1e-6 ? Math.abs(nominalValue) * 0.25 : 0.5;
  if (mode === "monte-carlo") {
    return {
      name,
      distribution: "uniform",
      min: nominalValue - span,
      max: nominalValue + span,
      nominal: nominalValue,
      stddev: span / 3,
    };
  }
  if (mode === "reachability") {
    return {
      name,
      center: nominalValue,
      radius: span,
      nominal: nominalValue,
    };
  }
  return {
    name,
    start: nominalValue,
    end: nominalValue !== 0 ? nominalValue * 2 : 1,
    steps: 5,
    nominal: nominalValue,
  };
}

export function toggleEnsembleParameter(
  current: EnsembleConfig | null | undefined,
  paramName: string,
  nominalValue: number,
): EnsembleConfig | null {
  if (!current) {
    return {
      mode: "deterministic",
      preferGpu: true,
      parameters: [buildDefaultEnsembleParamSpec(paramName, nominalValue, "deterministic")],
    };
  }
  const exists = current.parameters.some((p) => p.name === paramName);
  if (exists) {
    const remaining = current.parameters.filter((p) => (p.name === paramName ? false : true));
    return remaining.length > 0 ? { ...current, parameters: remaining } : null;
  }
  return {
    ...current,
    parameters: [...current.parameters, buildDefaultEnsembleParamSpec(paramName, nominalValue, current.mode)],
  };
}

export function switchEnsembleMode(current: EnsembleConfig, nextMode: EnsembleMode): EnsembleConfig {
  const nextParams = current.parameters.map((p) => {
    const base = p.nominal ?? p.center ?? p.start ?? 0;
    const prevSpan =
      p.radius ??
      (p.max !== undefined && p.min !== undefined
        ? 0.5 * Math.abs(p.max - p.min)
        : p.end !== undefined && p.start !== undefined
          ? 0.5 * Math.abs(p.end - p.start)
          : Math.max(0.1, Math.abs(base) * 0.2));
    if (nextMode === "monte-carlo") {
      return {
        ...p,
        distribution: p.distribution ?? "uniform",
        min: p.min ?? base - prevSpan,
        max: p.max ?? base + prevSpan,
        nominal: base,
        stddev: p.stddev ?? prevSpan / 3,
      };
    }
    if (nextMode === "reachability") {
      return {
        ...p,
        center: p.center ?? base,
        radius: p.radius ?? prevSpan,
        nominal: base,
      };
    }
    return {
      ...p,
      start: p.start ?? base - prevSpan,
      end: p.end ?? base + prevSpan,
      steps: p.steps ?? 5,
      nominal: base,
    };
  });
  return {
    ...current,
    mode: nextMode,
    numSamples:
      nextMode === "monte-carlo"
        ? current.numSamples && current.numSamples >= 16
          ? current.numSamples
          : 128
        : current.numSamples,
    sampler: nextMode === "monte-carlo" ? (current.sampler ?? "lhs") : current.sampler,
    setMethod: nextMode === "reachability" ? (current.setMethod ?? "zonotope") : current.setMethod,
    preferGpu: current.preferGpu ?? true,
    parameters: nextParams,
  };
}

/**
 * Extracts 3D tracked frame position `(x, y, z)` variable tuples from CAD / multibody
 * components with `dynamicBindings` so 3D uncertainty tubes render automatically.
 */
export function extractTrackedFramesFromCadComponents(cadComponents: readonly CadComponent[]): TrackedFrame3DSpec[] {
  const frames: TrackedFrame3DSpec[] = [];
  for (const comp of cadComponents) {
    if (!comp.dynamicBindings || comp.dynamicBindings.length === 0) continue;
    let xVar: string | undefined;
    let yVar: string | undefined;
    let zVar: string | undefined;
    for (const b of comp.dynamicBindings) {
      if (b.property === "position") {
        if (b.index === 0) xVar = b.variable;
        else if (b.index === 1) yVar = b.variable;
        else if (b.index === 2) zVar = b.variable;
      }
    }
    if (xVar && yVar && zVar) {
      frames.push({
        id: comp.name,
        bodyName: comp.name,
        xVar,
        yVar,
        zVar,
      });
    }
  }
  return frames;
}

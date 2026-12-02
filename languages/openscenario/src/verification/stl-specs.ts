// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/openscenario — Quantitative Signal Temporal Logic (STL) Safety Specifications.
 *
 * Bridges scenario simulation trajectories to `@modelscript/runtime`'s `StlMonitor`
 * for quantitative robustness evaluation across collision, RSS, TTC, comfort, and friction envelopes.
 */

import { type StlEvaluationResult, type StlFormula, StlMonitor, type TrajectoryTrace } from "@modelscript/runtime";
import type { ScenarioSimulationResult } from "../solvers/scenario-orchestrator.js";

export interface NamedStlSpec {
  name: string;
  formula: StlFormula;
}

export interface NamedStlSpecResult {
  name: string;
  evaluation: StlEvaluationResult;
}

export interface ScenarioStlReport {
  isSatisfied: boolean;
  minRobustness: number;
  results: NamedStlSpecResult[];
  trace: TrajectoryTrace;
}

export interface TraceConversionOptions {
  frictionMu?: number | undefined;
  gravity?: number | undefined;
}

/**
 * Converts a `ScenarioSimulationResult` trajectory into a zero-copy `Float64Array`-backed
 * `TrajectoryTrace` compatible with `StlMonitor`.
 */
export function scenarioResultToTrajectoryTrace(
  result: ScenarioSimulationResult,
  options?: TraceConversionOptions,
): TrajectoryTrace {
  const frictionMu = options?.frictionMu ?? 0.85;
  const gravity = options?.gravity ?? 9.81;
  const maxLatAccel = frictionMu * gravity;

  const steps = result.trajectory;
  const n = steps.length;

  const time = new Float64Array(n);
  const egoX = new Float64Array(n);
  const egoY = new Float64Array(n);
  const egoSpeed = new Float64Array(n);
  const egoAccel = new Float64Array(n);
  const egoLatAccel = new Float64Array(n);
  const leadDistance = new Float64Array(n);
  const ttc = new Float64Array(n);
  const rssMargin = new Float64Array(n);
  const frictionMargin = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    const step = steps[i];
    if (!step) continue;
    // Round to avoid IEEE-754 boundary overshoot past [0, duration]
    time[i] = Math.round(step.time * 1e9) / 1e9;
    egoX[i] = step.egoState?.x ?? 0;
    egoY[i] = step.egoState?.y ?? 0;
    egoSpeed[i] = step.egoState?.speed ?? 0;
    egoAccel[i] = step.egoState?.acceleration ?? 0;
    const latA = step.egoState?.lateralAccel ?? 0;
    egoLatAccel[i] = latA;

    const dist = step.distance ?? 1000.0;
    leadDistance[i] = dist;
    ttc[i] = step.ttc ?? 999.0;
    rssMargin[i] =
      step.distance !== undefined && step.rssMinDistance !== undefined ? step.distance - step.rssMinDistance : dist;
    frictionMargin[i] = maxLatAccel - latA;
  }

  return {
    time,
    signals: {
      ego_x: egoX,
      ego_y: egoY,
      ego_speed: egoSpeed,
      ego_accel: egoAccel,
      ego_lat_accel: egoLatAccel,
      lead_distance: leadDistance,
      ttc,
      rss_margin: rssMargin,
      friction_margin: frictionMargin,
    },
  };
}

/**
 * Always[0, duration] (rss_margin >= 0).
 */
export function buildRssSafetyFormula(duration: number): StlFormula {
  return StlMonitor.always([0, duration], StlMonitor.predicate("rss_margin", ">=", 0));
}

/**
 * Always[0, duration] (ttc >= minTtcSec).
 */
export function buildTtcSafetyFormula(duration: number, minTtcSec = 1.5): StlFormula {
  return StlMonitor.always([0, duration], StlMonitor.predicate("ttc", ">=", minTtcSec));
}

/**
 * Always[0, duration] (ego_accel >= -maxDecel AND ego_lat_accel <= maxLatAccel).
 */
export function buildComfortEnvelopeFormula(duration: number, maxDecel = 6.0, maxLatAccel = 5.0): StlFormula {
  return StlMonitor.always(
    [0, duration],
    StlMonitor.and(
      StlMonitor.predicate("ego_accel", ">=", -maxDecel),
      StlMonitor.predicate("ego_lat_accel", "<=", maxLatAccel),
    ),
  );
}

/**
 * Always[0, duration] (friction_margin >= 0).
 */
export function buildFrictionEnvelopeFormula(duration: number): StlFormula {
  return StlMonitor.always([0, duration], StlMonitor.predicate("friction_margin", ">=", 0));
}

/**
 * Always[0, duration] (lead_distance >= minGap).
 */
export function buildNoCollisionFormula(duration: number, minGap = 4.0): StlFormula {
  return StlMonitor.always([0, duration], StlMonitor.predicate("lead_distance", ">=", minGap));
}

/**
 * Constructs the default suite of quantitative STL safety specifications over `[0, duration]`.
 */
export function buildDefaultSafetySpecs(duration: number): NamedStlSpec[] {
  return [
    { name: "no_collision", formula: buildNoCollisionFormula(duration) },
    { name: "rss_safety", formula: buildRssSafetyFormula(duration) },
    { name: "ttc_safety", formula: buildTtcSafetyFormula(duration) },
    { name: "friction_envelope", formula: buildFrictionEnvelopeFormula(duration) },
  ];
}

/**
 * Evaluates a `ScenarioSimulationResult` against quantitative STL safety specifications.
 */
export function evaluateScenarioStl(
  result: ScenarioSimulationResult,
  specs?: NamedStlSpec[],
  options?: TraceConversionOptions,
): ScenarioStlReport {
  const trace = scenarioResultToTrajectoryTrace(result, options);
  const activeSpecs = specs ?? buildDefaultSafetySpecs(result.totalDuration);

  const results: NamedStlSpecResult[] = [];
  let isSatisfied = true;
  let minRobustness = Infinity;

  for (const spec of activeSpecs) {
    const evaluation = StlMonitor.evaluate(spec.formula, trace);
    results.push({ name: spec.name, evaluation });
    if (!evaluation.isSatisfied) {
      isSatisfied = false;
    }
    if (evaluation.robustness < minRobustness) {
      minRobustness = evaluation.robustness;
    }
  }

  return {
    isSatisfied,
    minRobustness: Number.isFinite(minRobustness) ? minRobustness : 0,
    results,
    trace,
  };
}

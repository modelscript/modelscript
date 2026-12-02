// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  RlvrBltSummary,
  RlvrCheckEvaluation,
  RlvrCheckOperator,
  RlvrDiagnosticItem,
  RlvrGateResult,
  RlvrMetricCheck,
  RlvrSimulationSeries,
  RlvrVariableStats,
  RlvrVerificationReport,
} from "./types";

export interface SimulateArrayResult {
  t: number[];
  y: number[][];
  states: string[];
}

export interface EvaluateActiveModelInput {
  sourceCode?: string | undefined;
  dialect: string;
  diagnostics: readonly RlvrDiagnosticItem[];
  blt?: RlvrBltSummary | null | undefined;
  simSeries?: RlvrSimulationSeries | null | undefined;
  simulationError?: string | null | undefined;
  checks: readonly RlvrMetricCheck[];
  elapsedMs?: number | undefined;
  hasManifest?: boolean | undefined;
}

const VALID_OPERATORS = new Set<RlvrCheckOperator>(["max_le", "min_ge", "always_in", "final_in", "abs_err_le"]);

/**
 * Serializes spec checks into a compact JSON string for localStorage or export.
 */
export function serializeChecksJson(checks: readonly RlvrMetricCheck[]): string {
  return JSON.stringify(checks);
}

/**
 * Parses and validates serialized spec checks JSON, returning `[]` on invalid input.
 */
export function parseChecksJson(raw: string): RlvrMetricCheck[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: RlvrMetricCheck[] = [];
    for (const item of parsed) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.id !== "string" || !rec.id.trim()) continue;
      if (typeof rec.variable !== "string" || !rec.variable.trim()) continue;
      if (typeof rec.operator !== "string" || !VALID_OPERATORS.has(rec.operator as RlvrCheckOperator)) continue;
      if (typeof rec.target !== "number" || !Number.isFinite(rec.target)) continue;
      const check: RlvrMetricCheck = {
        id: rec.id,
        variable: rec.variable,
        operator: rec.operator as RlvrCheckOperator,
        target: rec.target,
      };
      if (typeof rec.upper === "number" && Number.isFinite(rec.upper)) check.upper = rec.upper;
      if (typeof rec.afterTime === "number" && Number.isFinite(rec.afterTime)) check.afterTime = rec.afterTime;
      if (typeof rec.weight === "number" && Number.isFinite(rec.weight)) check.weight = rec.weight;
      out.push(check);
    }
    return out;
  } catch {
    return [];
  }
}

function toNumeric(value: number | string | undefined): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") return Number(value);
  return Number.NaN;
}

/**
 * Normalizes either editor row-oriented simulation data (`Record<string, number | string>[]`)
 * or raw LSP `SimulateResult` (`{ t, y, states }`) into a unified column-major series.
 */
export function extractSimulationSeries(
  localData?: Record<string, number | string>[] | null,
  simResult?: SimulateArrayResult | null,
): RlvrSimulationSeries | null {
  if (simResult && Array.isArray(simResult.t) && simResult.t.length > 0 && Array.isArray(simResult.states)) {
    const time = simResult.t.map((v) => Number(v));
    const series: Record<string, number[]> = {};
    const variables: string[] = [];
    for (let sIdx = 0; sIdx < simResult.states.length; sIdx++) {
      const name = simResult.states[sIdx];
      if (!name || name === "time" || name === "t") continue;
      variables.push(name);
      const col: number[] = new Array(time.length);
      for (let i = 0; i < time.length; i++) {
        col[i] = Number(simResult.y[i]?.[sIdx] ?? Number.NaN);
      }
      series[name] = col;
    }
    return { time, series, variables };
  }

  if (localData && localData.length > 0) {
    const firstRow = localData[0];
    const allKeys = Object.keys(firstRow);
    if (allKeys.length === 0) return null;

    const timeKey =
      allKeys.find((k) => k === "time") ??
      allKeys.find((k) => k === "t") ??
      allKeys.find((k) => typeof firstRow[k] === "number" || !Number.isNaN(toNumeric(firstRow[k])));
    if (!timeKey) return null;

    const variables = allKeys.filter((k) => k !== timeKey);
    const time: number[] = new Array(localData.length);
    const series: Record<string, number[]> = {};
    for (const v of variables) {
      series[v] = new Array(localData.length);
    }

    for (let i = 0; i < localData.length; i++) {
      const row = localData[i];
      const rawT = toNumeric(row[timeKey]);
      time[i] = Number.isFinite(rawT) ? rawT : i;
      for (const v of variables) {
        series[v][i] = toNumeric(row[v]);
      }
    }

    return { time, series, variables };
  }

  return null;
}

/**
 * Computes per-variable summary statistics across a simulation series.
 */
export function computeVariableStats(simSeries: RlvrSimulationSeries): Record<string, RlvrVariableStats> {
  const stats: Record<string, RlvrVariableStats> = {};
  for (const name of simSeries.variables) {
    const values = simSeries.series[name] ?? [];
    let min = Infinity;
    let max = -Infinity;
    let finite = values.length > 0;
    for (const val of values) {
      if (!Number.isFinite(val)) {
        finite = false;
        continue;
      }
      if (val < min) min = val;
      if (val > max) max = val;
    }
    const lastVal = values.length > 0 ? values[values.length - 1] : Number.NaN;
    stats[name] = {
      min: Number.isFinite(min) ? min : Number.NaN,
      max: Number.isFinite(max) ? max : Number.NaN,
      final: lastVal,
      samples: values.length,
      finite,
    };
  }
  return stats;
}

function formatNum(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  const abs = Math.abs(value);
  if (abs === 0) return "0";
  if (abs >= 1e4 || abs < 1e-3) return value.toExponential(2);
  return Number(value.toPrecision(4)).toString();
}

/**
 * Evaluates a single user-defined variable metric check against a real simulation trajectory.
 */
export function evaluateMetricCheck(check: RlvrMetricCheck, simSeries: RlvrSimulationSeries): RlvrCheckEvaluation {
  const values = simSeries.series[check.variable];
  if (!values || values.length === 0) {
    return {
      check,
      passed: false,
      score: 0,
      margin: -Infinity,
      observedSummary: `Variable '${check.variable}' not found in simulation output.`,
    };
  }

  const windowValues: number[] = [];
  for (let i = 0; i < simSeries.time.length && i < values.length; i++) {
    if (check.afterTime !== undefined && simSeries.time[i] < check.afterTime) {
      continue;
    }
    windowValues.push(values[i]);
  }

  if (windowValues.length === 0) {
    return {
      check,
      passed: false,
      score: 0,
      margin: -Infinity,
      observedSummary: `No samples found for t >= ${formatNum(check.afterTime ?? 0)}.`,
    };
  }

  let minVal = Infinity;
  let maxVal = -Infinity;
  for (const val of windowValues) {
    if (!Number.isFinite(val)) {
      return {
        check,
        passed: false,
        score: 0,
        margin: -Infinity,
        observedSummary: `Non-finite value encountered in '${check.variable}'.`,
      };
    }
    if (val < minVal) minVal = val;
    if (val > maxVal) maxVal = val;
  }
  const finalVal = windowValues[windowValues.length - 1];

  let margin = 0;
  let observedSummary = "";

  switch (check.operator) {
    case "max_le": {
      margin = check.target - maxVal;
      observedSummary = `max=${formatNum(maxVal)} (limit ≤ ${formatNum(check.target)})`;
      break;
    }
    case "min_ge": {
      margin = minVal - check.target;
      observedSummary = `min=${formatNum(minVal)} (limit ≥ ${formatNum(check.target)})`;
      break;
    }
    case "always_in": {
      const upper = check.upper ?? check.target;
      const lo = Math.min(check.target, upper);
      const hi = Math.max(check.target, upper);
      margin = Math.min(minVal - lo, hi - maxVal);
      observedSummary = `[${formatNum(minVal)}, ${formatNum(maxVal)}] in [${formatNum(lo)}, ${formatNum(hi)}]`;
      break;
    }
    case "final_in": {
      const upper = check.upper ?? check.target;
      const lo = Math.min(check.target, upper);
      const hi = Math.max(check.target, upper);
      margin = Math.min(finalVal - lo, hi - finalVal);
      observedSummary = `final=${formatNum(finalVal)} in [${formatNum(lo)}, ${formatNum(hi)}]`;
      break;
    }
    case "abs_err_le": {
      const tol = Math.abs(check.upper ?? 0.05);
      const err = Math.abs(finalVal - check.target);
      margin = tol - err;
      observedSummary = `|${formatNum(finalVal)} − ${formatNum(check.target)}| = ${formatNum(err)} (tol ≤ ${formatNum(tol)})`;
      break;
    }
  }

  const passed = Number.isFinite(margin) && margin >= 0;
  const score = passed
    ? 1.0
    : Number.isFinite(margin)
      ? Math.max(0, Math.min(0.45, Number((0.45 * Math.exp(margin)).toFixed(4))))
      : 0;

  return {
    check,
    passed,
    score,
    margin,
    observedSummary,
  };
}

function makeSkippedGate(gateIndex: 1 | 2 | 3, name: string, weight: number, failedGateIndex: number): RlvrGateResult {
  return {
    gateIndex,
    name,
    status: "skipped",
    score: 0,
    weight,
    summary: `Skipped after Gate ${failedGateIndex} failure.`,
    diagnostics: [],
  };
}

function finalizeReport(
  gates: [RlvrGateResult, RlvrGateResult, RlvrGateResult, RlvrGateResult],
  checkResults: RlvrCheckEvaluation[],
  variableStats: Record<string, RlvrVariableStats>,
  elapsedMs: number,
): RlvrVerificationReport {
  const compositeReward = Number(gates.reduce((sum, g) => sum + g.score * g.weight, 0).toFixed(4));
  const hardPass = gates.every((g) => g.status === "pass");
  return {
    gates,
    compositeReward,
    hardPass,
    checkResults,
    variableStats,
    elapsedMs,
  };
}

/**
 * Evaluates the 4-Gate RLVR Verifier on the active editor model, BLT summary,
 * real simulation trajectory, and user-defined metric checks.
 */
export function evaluateActiveModelVerification(input: EvaluateActiveModelInput): RlvrVerificationReport {
  const elapsedMs = input.elapsedMs ?? 0;
  const sourceEmpty = !input.sourceCode || input.sourceCode.trim().length === 0;
  const errorDiags = input.diagnostics.filter((d) => d.severity === "error");
  const warningDiags = input.diagnostics.filter((d) => d.severity === "warning");

  // Gate 0: Syntax & Diagnostics
  if (sourceEmpty && input.hasManifest) {
    return finalizeReport(
      [
        {
          gateIndex: 0,
          name: "Gate 0 · Syntax & Diagnostics",
          status: "pending",
          score: 0,
          weight: 0.2,
          summary: "Open in editor or paste candidate source to verify against manifest.",
          diagnostics: [],
        },
        {
          gateIndex: 1,
          name: "Gate 1 · BLT Causality",
          status: "pending",
          score: 0,
          weight: 0.2,
          summary: "Waiting for candidate source.",
          diagnostics: [],
        },
        {
          gateIndex: 2,
          name: "Gate 2 · Numerical Simulation",
          status: "pending",
          score: 0,
          weight: 0.25,
          summary: "Waiting for candidate source.",
          diagnostics: [],
        },
        {
          gateIndex: 3,
          name: "Gate 3 · Spec & Reward Checks",
          status: "pending",
          score: 0,
          weight: 0.35,
          summary: "Waiting for candidate source.",
          diagnostics: [],
        },
      ],
      [],
      {},
      elapsedMs,
    );
  }

  const gate0Diagnostics: RlvrDiagnosticItem[] = sourceEmpty
    ? [{ severity: "error", message: "Active document has no source code." }]
    : [...errorDiags, ...warningDiags];
  const gate0Pass = !sourceEmpty && errorDiags.length === 0;
  const gate0: RlvrGateResult = {
    gateIndex: 0,
    name: "Gate 0 · Syntax & Diagnostics",
    status: gate0Pass ? "pass" : "fail",
    score: gate0Pass ? 1.0 : 0.0,
    weight: 0.2,
    summary: gate0Pass
      ? warningDiags.length > 0
        ? `0 errors (${warningDiags.length} warning${warningDiags.length === 1 ? "" : "s"})`
        : "0 errors · parser & compiler diagnostics clean"
      : sourceEmpty
        ? "No active source code to verify."
        : `${errorDiags.length} compiler/parser error${errorDiags.length === 1 ? "" : "s"}`,
    diagnostics: gate0Diagnostics,
  };

  if (!gate0Pass) {
    return finalizeReport(
      [
        gate0,
        makeSkippedGate(1, "Gate 1 · BLT Causality", 0.2, 0),
        makeSkippedGate(2, "Gate 2 · Numerical Simulation", 0.25, 0),
        makeSkippedGate(3, "Gate 3 · Spec & Reward Checks", 0.35, 0),
      ],
      [],
      {},
      elapsedMs,
    );
  }

  // Gate 1: BLT Causality
  const blt = input.blt;
  const gate1Diagnostics: RlvrDiagnosticItem[] = [];
  let gate1Pass = true;
  let gate1Summary = `No BLT errors (${input.dialect})`;

  if (blt?.error) {
    gate1Pass = false;
    gate1Summary = blt.error;
    gate1Diagnostics.push({ severity: "error", message: blt.error });
  } else if (blt && blt.algebraicLoops > 0) {
    gate1Pass = false;
    gate1Summary = `${blt.algebraicLoops} algebraic loop${blt.algebraicLoops === 1 ? "" : "s"} across ${blt.blocksCount} BLT blocks`;
    gate1Diagnostics.push({ severity: "error", message: gate1Summary, code: "M6012" });
  } else if (blt) {
    gate1Summary = `${blt.statesCount} states, ${blt.equationsCount} equations, 0 algebraic loops`;
  }

  const gate1: RlvrGateResult = {
    gateIndex: 1,
    name: "Gate 1 · BLT Causality",
    status: gate1Pass ? "pass" : "fail",
    score: gate1Pass ? 1.0 : 0.0,
    weight: 0.2,
    summary: gate1Summary,
    diagnostics: gate1Diagnostics,
  };

  if (!gate1Pass) {
    return finalizeReport(
      [
        gate0,
        gate1,
        makeSkippedGate(2, "Gate 2 · Numerical Simulation", 0.25, 1),
        makeSkippedGate(3, "Gate 3 · Spec & Reward Checks", 0.35, 1),
      ],
      [],
      {},
      elapsedMs,
    );
  }

  // Gate 2: Numerical Simulation
  const simSeries = input.simSeries ?? null;
  const variableStats = simSeries ? computeVariableStats(simSeries) : {};

  if (input.simulationError) {
    const gate2: RlvrGateResult = {
      gateIndex: 2,
      name: "Gate 2 · Numerical Simulation",
      status: "fail",
      score: 0.0,
      weight: 0.25,
      summary: input.simulationError,
      diagnostics: [{ severity: "error", message: input.simulationError }],
    };
    return finalizeReport(
      [gate0, gate1, gate2, makeSkippedGate(3, "Gate 3 · Spec & Reward Checks", 0.35, 2)],
      [],
      variableStats,
      elapsedMs,
    );
  }

  if (!simSeries || simSeries.time.length < 2) {
    const gate2: RlvrGateResult = {
      gateIndex: 2,
      name: "Gate 2 · Numerical Simulation",
      status: "pending",
      score: 0.0,
      weight: 0.25,
      summary: "Run Verification to simulate the active model.",
      diagnostics: [],
    };
    const gate3: RlvrGateResult = {
      gateIndex: 3,
      name: "Gate 3 · Spec & Reward Checks",
      status: "pending",
      score: 0.0,
      weight: 0.35,
      summary: "Waiting for simulation trajectory.",
      diagnostics: [],
    };
    return finalizeReport([gate0, gate1, gate2, gate3], [], variableStats, elapsedMs);
  }

  const nonFiniteVars = Object.entries(variableStats)
    .filter(([, st]) => !st.finite)
    .map(([name]) => name);

  if (nonFiniteVars.length > 0) {
    const msg = `Non-finite values (NaN/Inf) in: ${nonFiniteVars.slice(0, 5).join(", ")}${nonFiniteVars.length > 5 ? "…" : ""}`;
    const gate2: RlvrGateResult = {
      gateIndex: 2,
      name: "Gate 2 · Numerical Simulation",
      status: "fail",
      score: 0.0,
      weight: 0.25,
      summary: msg,
      diagnostics: [{ severity: "error", message: msg }],
    };
    return finalizeReport(
      [gate0, gate1, gate2, makeSkippedGate(3, "Gate 3 · Spec & Reward Checks", 0.35, 2)],
      [],
      variableStats,
      elapsedMs,
    );
  }

  const gate2: RlvrGateResult = {
    gateIndex: 2,
    name: "Gate 2 · Numerical Simulation",
    status: "pass",
    score: 1.0,
    weight: 0.25,
    summary: `${simSeries.time.length} samples · ${simSeries.variables.length} variables · all finite`,
    diagnostics: [],
  };

  // Gate 3: Spec & Reward Checks
  if (input.checks.length === 0) {
    const gate3: RlvrGateResult = {
      gateIndex: 3,
      name: "Gate 3 · Spec & Reward Checks",
      status: "pass",
      score: 1.0,
      weight: 0.35,
      summary: "Baseline stability passed (add spec checks below to score target behavior).",
      diagnostics: [],
    };
    return finalizeReport([gate0, gate1, gate2, gate3], [], variableStats, elapsedMs);
  }

  const checkResults = input.checks.map((check) => evaluateMetricCheck(check, simSeries));
  let totalWeight = 0;
  let weightedSum = 0;
  for (const res of checkResults) {
    const w = res.check.weight && res.check.weight > 0 ? res.check.weight : 1;
    totalWeight += w;
    weightedSum += res.score * w;
  }
  const gate3Score = totalWeight > 0 ? Number((weightedSum / totalWeight).toFixed(4)) : 0;
  const passedCount = checkResults.filter((r) => r.passed).length;
  const gate3Pass = passedCount === checkResults.length;
  const gate3Diagnostics: RlvrDiagnosticItem[] = checkResults
    .filter((r) => !r.passed)
    .map((r) => ({
      severity: "error",
      message: `${r.check.variable}: ${r.observedSummary}`,
    }));

  const gate3: RlvrGateResult = {
    gateIndex: 3,
    name: "Gate 3 · Spec & Reward Checks",
    status: gate3Pass ? "pass" : "fail",
    score: gate3Score,
    weight: 0.35,
    summary: `${passedCount}/${checkResults.length} spec check${checkResults.length === 1 ? "" : "s"} passed`,
    diagnostics: gate3Diagnostics,
  };

  return finalizeReport([gate0, gate1, gate2, gate3], checkResults, variableStats, elapsedMs);
}

/**
 * Builds a clean JSON-serializable verdict payload for export/copying.
 */
export function buildVerdictPayload(
  meta: { documentUri?: string | undefined; activeFileName?: string | undefined; dialect: string },
  report: RlvrVerificationReport,
): Record<string, unknown> {
  return {
    documentUri: meta.documentUri ?? null,
    activeFileName: meta.activeFileName ?? null,
    dialect: meta.dialect,
    verified: report.hardPass,
    reward: report.compositeReward,
    elapsedMs: Number(report.elapsedMs.toFixed(2)),
    gates: report.gates.map((g) => ({
      gate: g.gateIndex,
      name: g.name,
      status: g.status,
      score: g.score,
      weight: g.weight,
      summary: g.summary,
      diagnostics: g.diagnostics,
    })),
    checks: report.checkResults.map((c) => ({
      id: c.check.id,
      variable: c.check.variable,
      operator: c.check.operator,
      target: c.check.target,
      ...(c.check.upper !== undefined ? { upper: c.check.upper } : {}),
      ...(c.check.afterTime !== undefined ? { afterTime: c.check.afterTime } : {}),
      passed: c.passed,
      score: c.score,
      margin: Number.isFinite(c.margin) ? Number(c.margin.toFixed(6)) : null,
      observed: c.observedSummary,
    })),
  };
}

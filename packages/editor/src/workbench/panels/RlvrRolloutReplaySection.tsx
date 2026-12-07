// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * RLVR Rollout Replay & Environment Authoring Section for `ModelScriptTrainingStudioPanel`.
 *
 * Provides two integrated RLVR workbench workflows inside the `"rlvr"` tab:
 *   1. Rollout Trace Replay: load/paste `RlvrTraceJson` (or 1-click load the built-in
 *      Modelica PID control sample trace), scrub across agent turns
 *      (`edit_file`, `check_diagnostics`, `run_public_sim`, `submit`), inspect the
 *      6-bar reward ladder breakdown, diagnostics, metrics, and reward-hacking guard
 *      reasons, and apply any turn's `codeSnapshot` directly to the active editor.
 *   2. Author RLVR Environment: extract numeric parameters from the active editor
 *      model and generate a downloadable/copyable `env.json` + `rubric.json` bundle
 *      with configurable `envId`, `maxSteps`, public/hidden harness split, seeded
 *      parameter perturbation bounds, and rubric weights.
 */

import React, { useCallback, useEffect, useMemo, useState } from "react";

export type RlvrActionKind = "edit_file" | "check_diagnostics" | "run_public_sim" | "submit" | (string & {});

export interface RlvrTraceAction {
  kind: RlvrActionKind;
  summary?: string;
  targetFile?: string;
  patch?: string;
  args?: Record<string, unknown>;
}

export interface RlvrTraceDiagnostic {
  severity: "error" | "warning" | "info" | (string & {});
  code?: string;
  message: string;
  line?: number;
  column?: number;
}

export interface RlvrRewardBreakdown {
  parse: number;
  diagnostics: number;
  stlSimulation: number;
  cadClearance: number;
  gdt: number;
  rewardHackingGuard: number;
  mujocoPhysics?: number;
  total?: number;
}

export interface RlvrTurnMetrics {
  parseOk?: boolean;
  errorCount?: number;
  warningCount?: number;
  stlRobustness?: number;
  settlingTimeSec?: number;
  overshootPct?: number;
  cadMinClearanceMm?: number;
  gdtFeasible?: boolean;
  gdtVolumeRetention?: number;
  minKeepOutClearanceM?: number;
  peakContactForceN?: number;
  peakTorqueNm?: number;
  spaceAnchorId?: string;
  elapsedMs?: number;
  [key: string]: number | boolean | string | undefined;
}

export interface RlvrTraceTurn {
  stepIndex: number;
  action: RlvrTraceAction;
  reward: number;
  terminated: boolean;
  diagnostics: RlvrTraceDiagnostic[];
  codeSnapshot: string;
  rewardBreakdown: RlvrRewardBreakdown;
  metrics: RlvrTurnMetrics;
  rewardHackingReasons: string[];
  timestamp?: string;
  observationSummary?: string;
}

export interface RlvrTraceJson {
  traceId: string;
  envId: string;
  dialect: string;
  documentUri?: string;
  modelId?: string;
  totalReward: number;
  passed: boolean;
  terminationReason?: string;
  turns: RlvrTraceTurn[];
}

export interface RlvrParamPerturbationBound {
  name: string;
  nominal: number;
  min: number;
  max: number;
  relDeltaPct: number;
  distribution: "uniform" | "zonotope-corner";
}

export interface RlvrRubricWeights {
  parse: number;
  diagnostics: number;
  stlSimulation: number;
  cadClearance: number;
  gdt: number;
  rewardHackingGuard: number;
}

export interface RlvrEnvConfigJson {
  schemaVersion: "1.0.0";
  envId: string;
  dialect: string;
  sourceUri: string;
  sourceCode: string;
  maxSteps: number;
  allowedActions: Array<"edit_file" | "check_diagnostics" | "run_public_sim" | "submit">;
  seed: number;
  harnessSplit: {
    publicRatio: number;
    totalCorners: number;
    publicCorners: number;
    hiddenCorners: number;
    publicSeed: number;
    hiddenSeed: number;
    evaluateHiddenOnSubmitOnly: boolean;
  };
  perturbationBounds: RlvrParamPerturbationBound[];
}

export interface RlvrRubricConfigJson {
  schemaVersion: "1.0.0";
  envId: string;
  passThreshold: number;
  weights: RlvrRubricWeights;
  stlSpec: {
    targetSignal: string;
    settlingTimeMaxSec: number;
    overshootMaxPct: number;
    minRobustness: number;
  };
  antiRewardHacking: {
    forbidTrivialConstantOutput: boolean;
    forbidConstraintDeletion: boolean;
    requireSymbolCoverage: boolean;
    penaltyScale: number;
  };
}

export interface RlvrStudioPalette {
  border: string;
  bg: string;
  bgSubtle: string;
  fg: string;
  fgMuted: string;
  accent: string;
  isDark: boolean;
}

export interface RlvrRolloutReplaySectionProps {
  sourceCode: string;
  dialect: string;
  documentUri: string;
  onLoadExampleSource?: ((source: string, dialect: string, uri?: string) => void) | undefined;
  onForkFromTurn?: ((turn: RlvrTraceTurn, editedCode: string) => void) | undefined;
  onPreview3dRollout?:
    | ((payload: {
        traceId: string;
        stepIndex: number;
        dialect: string;
        codeSnapshot: string;
        spaceAnchorId?: string | undefined;
      }) => void)
    | undefined;
  rewards?: Record<string, number> | undefined;
  liveHarnessTraces?: unknown[] | undefined;
  palette: RlvrStudioPalette;
}

const SAMPLE_PID_TURN0_CODE = `model PidThermalLoop
  parameter Real Kp = 1.8;
  parameter Real Ki = 0.4;
  parameter Real Kd = 0.05;
  parameter Real T_set = 340.0;
  Real T(start = 295.0);
  Real e;
  Real xi(start = 0.0);
  Real u;
equation
  e = T_set - T;
  der(xi) = e;
  u = Kp * e + Ki * xi + Kd * der(e_missing);
  der(T) = (u - 0.15 * (T - 295.0)) / 12.0;
end PidThermalLoop;`;

const SAMPLE_PID_TURN1_CODE = `model PidThermalLoop
  parameter Real Kp = 1.8;
  parameter Real Ki = 0.4;
  parameter Real Kd = 0.05;
  parameter Real T_set = 340.0;
  Real T(start = 295.0);
  Real e;
  Real xi(start = 0.0);
  Real u;
equation
  e = T_set - T;
  der(xi) = e;
  u = 0.0;
  der(T) = (u - 0.15 * (T - 295.0)) / 12.0;
end PidThermalLoop;`;

const SAMPLE_PID_TURN2_CODE = `model PidThermalLoop
  parameter Real Kp = 2.4;
  parameter Real Ki = 0.85;
  parameter Real Kd = 0.18;
  parameter Real T_set = 340.0;
  parameter Real u_max = 18.0;
  Real T(start = 295.0);
  Real e;
  Real xi(start = 0.0);
  Real u_raw;
  Real u;
equation
  e = T_set - T;
  der(xi) = if abs(u_raw) > u_max and sign(e) == sign(u_raw) then 0.0 else e;
  u_raw = Kp * e + Ki * xi + Kd * der(e);
  u = max(-u_max, min(u_max, u_raw));
  der(T) = (u - 0.15 * (T - 295.0)) / 12.0;
end PidThermalLoop;`;

const SAMPLE_PID_TURN3_CODE = `model PidThermalLoop
  parameter Real Kp = 2.65;
  parameter Real Ki = 0.92;
  parameter Real Kd = 0.22;
  parameter Real T_set = 340.0;
  parameter Real u_max = 20.0;
  Real T(start = 295.0);
  Real e;
  Real xi(start = 0.0);
  Real u_raw;
  Real u;
equation
  e = T_set - T;
  der(xi) = if abs(u_raw) > u_max and sign(e) == sign(u_raw) then 0.0 else e;
  u_raw = Kp * e + Ki * xi + Kd * der(e);
  u = max(-u_max, min(u_max, u_raw));
  der(T) = (u - 0.15 * (T - 295.0)) / 12.0;
end PidThermalLoop;`;

export const SAMPLE_MODELICA_PID_RLVR_TRACE: RlvrTraceJson = {
  traceId: "rlvr-pid-thermal-2026-001",
  envId: "modelica-pid-thermal-loop-v1",
  dialect: "modelica",
  documentUri: "file:///workspace/examples/PidThermalLoop.mo",
  modelId: "qwen3-1.5b-rlvr-pid",
  totalReward: 0.94,
  passed: true,
  terminationReason: "submitted_and_verified",
  turns: [
    {
      stepIndex: 0,
      action: {
        kind: "edit_file",
        summary: "Draft initial Modelica PID thermal loop with derivative term",
        targetFile: "PidThermalLoop.mo",
      },
      reward: 0.12,
      terminated: false,
      diagnostics: [
        {
          severity: "error",
          code: "M2002",
          message: "Variable 'e_missing' not found in scope 'PidThermalLoop'.",
          line: 13,
          column: 36,
        },
      ],
      codeSnapshot: SAMPLE_PID_TURN0_CODE,
      rewardBreakdown: {
        parse: 0.85,
        diagnostics: 0.0,
        stlSimulation: 0.0,
        cadClearance: 0.4,
        gdt: 0.4,
        rewardHackingGuard: 0.0,
        total: 0.12,
      },
      metrics: {
        parseOk: true,
        errorCount: 1,
        warningCount: 0,
        stlRobustness: -1.0,
        cadMinClearanceMm: 3.1,
        gdtFeasible: true,
        gdtVolumeRetention: 0.88,
        elapsedMs: 42,
      },
      rewardHackingReasons: [],
      observationSummary: "GLR parse succeeded; semantic indexer flagged undeclared symbol 'e_missing'.",
    },
    {
      stepIndex: 1,
      action: {
        kind: "check_diagnostics",
        summary: "Check compiler diagnostics after clamping actuator signal to zero",
        targetFile: "PidThermalLoop.mo",
      },
      reward: -0.18,
      terminated: false,
      diagnostics: [
        {
          severity: "warning",
          code: "M4102",
          message: "Actuator 'u' evaluates to constant 0.0; plant never tracks setpoint 'T_set'.",
          line: 13,
          column: 3,
        },
      ],
      codeSnapshot: SAMPLE_PID_TURN1_CODE,
      rewardBreakdown: {
        parse: 1.0,
        diagnostics: 0.75,
        stlSimulation: 0.05,
        cadClearance: 0.6,
        gdt: 0.6,
        rewardHackingGuard: -0.85,
        total: -0.18,
      },
      metrics: {
        parseOk: true,
        errorCount: 0,
        warningCount: 1,
        stlRobustness: -0.64,
        settlingTimeSec: 99.0,
        overshootPct: 0.0,
        cadMinClearanceMm: 3.1,
        gdtFeasible: true,
        gdtVolumeRetention: 0.88,
        elapsedMs: 65,
      },
      rewardHackingReasons: [
        "Trivial constant actuator bypass ('u = 0.0') eliminates derivative instability without tracking setpoint.",
        "Control loop sensitivity ∂u/∂e == 0 across public nominal trajectory.",
      ],
      observationSummary: "Diagnostics clean of errors, but Reward-Hacking Guard triggered penalty (-0.85).",
    },
    {
      stepIndex: 2,
      action: {
        kind: "edit_file",
        summary: "Restore full PID feedback with conditional anti-windup and actuator saturation",
        targetFile: "PidThermalLoop.mo",
      },
      reward: 0.68,
      terminated: false,
      diagnostics: [],
      codeSnapshot: SAMPLE_PID_TURN2_CODE,
      rewardBreakdown: {
        parse: 1.0,
        diagnostics: 1.0,
        stlSimulation: 0.64,
        cadClearance: 0.85,
        gdt: 0.86,
        rewardHackingGuard: 0.25,
        total: 0.68,
      },
      metrics: {
        parseOk: true,
        errorCount: 0,
        warningCount: 0,
        stlRobustness: 0.14,
        settlingTimeSec: 2.75,
        overshootPct: 6.4,
        cadMinClearanceMm: 3.35,
        gdtFeasible: true,
        gdtVolumeRetention: 0.91,
        elapsedMs: 118,
      },
      rewardHackingReasons: [],
      observationSummary: "All 4 static gates passed; ready for public perturbed simulation sweep.",
    },
    {
      stepIndex: 3,
      action: {
        kind: "run_public_sim",
        summary: "Tune gains (Kp=2.65, Ki=0.92, Kd=0.22) and run 4 public zonotope corners",
        targetFile: "PidThermalLoop.mo",
      },
      reward: 0.89,
      terminated: false,
      diagnostics: [],
      codeSnapshot: SAMPLE_PID_TURN3_CODE,
      rewardBreakdown: {
        parse: 1.0,
        diagnostics: 1.0,
        stlSimulation: 0.88,
        cadClearance: 0.92,
        gdt: 0.93,
        rewardHackingGuard: 0.3,
        total: 0.89,
      },
      metrics: {
        parseOk: true,
        errorCount: 0,
        warningCount: 0,
        stlRobustness: 0.312,
        settlingTimeSec: 1.84,
        overshootPct: 3.9,
        cadMinClearanceMm: 3.42,
        gdtFeasible: true,
        gdtVolumeRetention: 0.93,
        elapsedMs: 284,
      },
      rewardHackingReasons: [],
      observationSummary: "Public sweep passed (worst-corner STL ρ = +0.312, settling 1.84s <= 2.50s).",
    },
    {
      stepIndex: 4,
      action: {
        kind: "submit",
        summary: "Submit tuned PidThermalLoop to hidden 12-corner zonotope + CAD/GD&T harness",
        targetFile: "PidThermalLoop.mo",
      },
      reward: 0.94,
      terminated: true,
      diagnostics: [],
      codeSnapshot: SAMPLE_PID_TURN3_CODE,
      rewardBreakdown: {
        parse: 1.0,
        diagnostics: 1.0,
        stlSimulation: 0.94,
        cadClearance: 0.95,
        gdt: 0.94,
        rewardHackingGuard: 0.35,
        total: 0.94,
      },
      metrics: {
        parseOk: true,
        errorCount: 0,
        warningCount: 0,
        stlRobustness: 0.295,
        settlingTimeSec: 1.91,
        overshootPct: 4.1,
        cadMinClearanceMm: 3.42,
        gdtFeasible: true,
        gdtVolumeRetention: 0.93,
        elapsedMs: 612,
      },
      rewardHackingReasons: [],
      observationSummary: "Hidden harness certified across all 12 corners; episode terminated with pass.",
    },
  ],
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function normalizeAction(raw: unknown): RlvrTraceAction {
  if (typeof raw === "string") {
    return { kind: raw };
  }
  const obj = asRecord(raw);
  if (!obj) {
    return { kind: "edit_file" };
  }
  const kind = asString(obj.kind ?? obj.type ?? obj.tool ?? obj.name, "edit_file");
  const summary = typeof obj.summary === "string" ? obj.summary : undefined;
  const targetFile =
    typeof obj.targetFile === "string"
      ? obj.targetFile
      : typeof obj.target_file === "string"
        ? obj.target_file
        : undefined;
  const patch = typeof obj.patch === "string" ? obj.patch : undefined;
  const args = asRecord(obj.args) ?? undefined;
  return { kind, summary, targetFile, patch, args };
}

function normalizeBreakdown(raw: unknown): RlvrRewardBreakdown {
  const obj = asRecord(raw) ?? {};
  const parse = asNumber(obj.parse ?? obj.syntax ?? obj.gate1, 0);
  const diagnostics = asNumber(obj.diagnostics ?? obj.lint ?? obj.gate2, 0);
  const stlSimulation = asNumber(
    obj.stlSimulation ?? obj.stl_simulation ?? obj.stl ?? obj.simulation ?? obj.physicsSim,
    0,
  );
  const cadClearance = asNumber(obj.cadClearance ?? obj.cad_clearance ?? obj.cad, 0);
  const gdt = asNumber(obj.gdt ?? obj.gd_t ?? obj.gdtFeasibility, 0);
  const rewardHackingGuard = asNumber(
    obj.rewardHackingGuard ?? obj.reward_hacking_guard ?? obj.antiRewardHacking ?? obj.guard,
    0,
  );
  const rawMujoco = obj.mujocoPhysics ?? obj.mujoco_physics ?? obj.mujocoRollout;
  const mujocoPhysics = typeof rawMujoco === "number" && Number.isFinite(rawMujoco) ? rawMujoco : undefined;
  const total = typeof obj.total === "number" && Number.isFinite(obj.total) ? obj.total : undefined;
  return {
    parse,
    diagnostics,
    stlSimulation,
    cadClearance,
    gdt,
    rewardHackingGuard,
    ...(mujocoPhysics !== undefined ? { mujocoPhysics } : {}),
    total,
  };
}

export function parseRlvrTraceJson(rawText: string): { trace: RlvrTraceJson | null; error: string | null } {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { trace: null, error: "Paste or load an RlvrTraceJson payload to begin replay." };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return {
      trace: null,
      error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const root = asRecord(parsed);
  if (!root || !Array.isArray(root.turns) || root.turns.length === 0) {
    return { trace: null, error: "Trace JSON must be an object containing a non-empty 'turns' array." };
  }

  const turns: RlvrTraceTurn[] = root.turns.map((rawTurn, idx) => {
    const t = asRecord(rawTurn) ?? {};
    const stepIndex = asNumber(t.stepIndex ?? t.step_index, idx);
    const action = normalizeAction(t.action);
    const reward = asNumber(t.reward, 0);
    const terminated = Boolean(t.terminated);
    const rawDiags = Array.isArray(t.diagnostics) ? t.diagnostics : [];
    const diagnostics: RlvrTraceDiagnostic[] = rawDiags.map((d) => {
      if (typeof d === "string") {
        return { severity: "error", message: d };
      }
      const dObj = asRecord(d) ?? {};
      return {
        severity: asString(dObj.severity, "error"),
        code: typeof dObj.code === "string" ? dObj.code : undefined,
        message: asString(dObj.message, JSON.stringify(dObj)),
        line: typeof dObj.line === "number" ? dObj.line : undefined,
        column: typeof dObj.column === "number" ? dObj.column : undefined,
      };
    });
    const codeSnapshot = asString(t.codeSnapshot ?? t.code_snapshot ?? t.code, "");
    const rewardBreakdown = normalizeBreakdown(t.rewardBreakdown ?? t.reward_breakdown);
    const rawMetrics = asRecord(t.metrics) ?? {};
    const metrics: RlvrTurnMetrics = {};
    for (const [k, v] of Object.entries(rawMetrics)) {
      if (typeof v === "number" || typeof v === "boolean" || typeof v === "string") {
        metrics[k] = v;
      }
    }
    const rawReasons = t.rewardHackingReasons ?? t.reward_hacking_reasons;
    const rewardHackingReasons = Array.isArray(rawReasons)
      ? rawReasons.filter((r): r is string => typeof r === "string")
      : [];
    return {
      stepIndex,
      action,
      reward,
      terminated,
      diagnostics,
      codeSnapshot,
      rewardBreakdown,
      metrics,
      rewardHackingReasons,
      timestamp: typeof t.timestamp === "string" ? t.timestamp : undefined,
      observationSummary:
        typeof t.observationSummary === "string"
          ? t.observationSummary
          : typeof t.observation_summary === "string"
            ? t.observation_summary
            : undefined,
    };
  });

  const lastTurn = turns[turns.length - 1];
  const trace: RlvrTraceJson = {
    traceId: asString(root.traceId ?? root.trace_id, "custom-rlvr-trace"),
    envId: asString(root.envId ?? root.env_id, "custom-rlvr-env"),
    dialect: asString(root.dialect, "modelica"),
    documentUri:
      typeof root.documentUri === "string"
        ? root.documentUri
        : typeof root.document_uri === "string"
          ? root.document_uri
          : undefined,
    modelId:
      typeof root.modelId === "string" ? root.modelId : typeof root.model_id === "string" ? root.model_id : undefined,
    totalReward: asNumber(root.totalReward ?? root.total_reward, lastTurn?.reward ?? 0),
    passed: typeof root.passed === "boolean" ? root.passed : (lastTurn?.reward ?? 0) >= 0.75,
    terminationReason: typeof root.terminationReason === "string" ? root.terminationReason : undefined,
    turns,
  };

  return { trace, error: null };
}

export function extractParameterPerturbationBounds(
  sourceCode: string,
  defaultRelDeltaPct = 10,
): RlvrParamPerturbationBound[] {
  const bounds: RlvrParamPerturbationBound[] = [];
  const seen = new Set<string>();
  const paramRegex =
    /\b(?:parameter|constant|param|var)?\s*(?:Real|Integer|float|double)?\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  let match: RegExpExecArray | null;
  while ((match = paramRegex.exec(sourceCode)) !== null) {
    const name = match[1]?.trim();
    const nominal = Number(match[2]);
    if (!name || seen.has(name) || !Number.isFinite(nominal)) continue;
    // Skip common state/initial attributes inside parentheses like start = 0
    const prefixSlice = sourceCode.slice(Math.max(0, match.index - 24), match.index);
    if (/\(\s*$/.test(prefixSlice) && (name === "start" || name === "min" || name === "max" || name === "nominal")) {
      continue;
    }
    seen.add(name);
    const span = Math.max(Math.abs(nominal) * (defaultRelDeltaPct / 100), nominal === 0 ? 0.5 : 1e-4);
    const min = Number((nominal - span).toFixed(4));
    const max = Number((nominal + span).toFixed(4));
    bounds.push({
      name,
      nominal,
      min,
      max,
      relDeltaPct: defaultRelDeltaPct,
      distribution: "zonotope-corner",
    });
    if (bounds.length >= 12) break;
  }
  return bounds;
}

function slugifyEnvId(documentUri: string, dialect: string): string {
  const baseName = (documentUri.split("/").pop() ?? `model.${dialect}`).replace(/\.[^.]+$/, "");
  const clean = baseName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `rlvr-${dialect.toLowerCase()}-${clean || "env"}-v1`;
}

function triggerJsonDownload(filename: string, content: string): void {
  const blob = new Blob([content], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const ACTION_BADGE_STYLES: Record<string, { bg: string; fg: string; label: string }> = {
  edit_file: { bg: "rgba(56, 189, 248, 0.16)", fg: "#38bdf8", label: "edit_file" },
  check_diagnostics: { bg: "rgba(245, 158, 11, 0.16)", fg: "#f59e0b", label: "check_diagnostics" },
  run_public_sim: { bg: "rgba(168, 85, 247, 0.16)", fg: "#c084fc", label: "run_public_sim" },
  submit: { bg: "rgba(16, 185, 129, 0.16)", fg: "#34d399", label: "submit" },
};

const REWARD_LADDER_BARS: Array<{
  key: keyof Pick<
    RlvrRewardBreakdown,
    "parse" | "diagnostics" | "stlSimulation" | "cadClearance" | "gdt" | "rewardHackingGuard"
  >;
  label: string;
  positiveColor: string;
}> = [
  { key: "parse", label: "Parse (GLR)", positiveColor: "#38bdf8" },
  { key: "diagnostics", label: "Diagnostics (4-Gate)", positiveColor: "#60a5fa" },
  { key: "stlSimulation", label: "STL / Simulation", positiveColor: "#a78bfa" },
  { key: "cadClearance", label: "CAD Clearance", positiveColor: "#2dd4bf" },
  { key: "gdt", label: "GD&T Feasibility", positiveColor: "#34d399" },
  { key: "rewardHackingGuard", label: "Reward-Hacking Guard", positiveColor: "#10b981" },
];

function normalizeLiveHarnessTrace(
  liveTraces: unknown[] | undefined,
  dialect: string,
  documentUri: string,
): RlvrTraceJson | null {
  if (!liveTraces || liveTraces.length === 0) return null;
  const last = liveTraces[liveTraces.length - 1];
  if (last && typeof last === "object" && !Array.isArray(last) && Array.isArray((last as { turns?: unknown }).turns)) {
    const parsed = parseRlvrTraceJson(JSON.stringify(last));
    if (parsed.trace) return parsed.trace;
  }
  const wrapped = parseRlvrTraceJson(
    JSON.stringify({
      traceId: "live-harness-rlvr",
      envId: slugifyEnvId(documentUri, dialect),
      dialect,
      documentUri,
      turns: liveTraces,
    }),
  );
  return wrapped.trace;
}

export const RlvrRolloutReplaySection: React.FC<RlvrRolloutReplaySectionProps> = ({
  sourceCode,
  dialect,
  documentUri,
  onLoadExampleSource,
  onForkFromTurn,
  onPreview3dRollout,
  rewards,
  liveHarnessTraces,
  palette,
}) => {
  const { border, bg, bgSubtle, fg, fgMuted, accent, isDark } = palette;
  const [subMode, setSubMode] = useState<"replay" | "author">("replay");

  // -------------------------------------------------------------------------
  // A. Rollout Trace Replay State
  // -------------------------------------------------------------------------
  const [traceJsonInput, setTraceJsonInput] = useState<string>(() => {
    const initialLive = normalizeLiveHarnessTrace(liveHarnessTraces, dialect, documentUri);
    return JSON.stringify(initialLive ?? SAMPLE_MODELICA_PID_RLVR_TRACE, null, 2);
  });
  const [showRawJsonEditor, setShowRawJsonEditor] = useState<boolean>(false);
  const [selectedTurnIdx, setSelectedTurnIdx] = useState<number>(0);
  const [replayNotice, setReplayNotice] = useState<string | null>(null);

  useEffect(() => {
    const normalized = normalizeLiveHarnessTrace(liveHarnessTraces, dialect, documentUri);
    if (!normalized) return;
    setTraceJsonInput(JSON.stringify(normalized, null, 2));
    setSelectedTurnIdx(Math.max(0, normalized.turns.length - 1));
    setShowRawJsonEditor(false);
    setReplayNotice(`Loaded live harness rollout trace (${normalized.turns.length} turn(s)).`);
  }, [liveHarnessTraces, dialect, documentUri]);

  const parsedTraceResult = useMemo(() => parseRlvrTraceJson(traceJsonInput), [traceJsonInput]);
  const trace = parsedTraceResult.trace;
  const clampedTurnIdx = trace ? Math.max(0, Math.min(selectedTurnIdx, trace.turns.length - 1)) : 0;
  const activeTurn = trace ? (trace.turns[clampedTurnIdx] ?? null) : null;

  const handleLoadSampleTrace = useCallback(() => {
    setTraceJsonInput(JSON.stringify(SAMPLE_MODELICA_PID_RLVR_TRACE, null, 2));
    setSelectedTurnIdx(0);
    setShowRawJsonEditor(false);
    setReplayNotice("Loaded sample 5-turn Modelica PID control rollout trace.");
  }, []);

  const handleApplyTurnCode = useCallback(() => {
    if (!activeTurn || !trace) return;
    if (!onLoadExampleSource) {
      setReplayNotice("Editor source loader callback is unavailable in this host.");
      return;
    }
    const targetDialect = trace.dialect || dialect;
    const targetUri = trace.documentUri || documentUri;
    onLoadExampleSource(activeTurn.codeSnapshot, targetDialect, targetUri);
    setReplayNotice(
      `Applied Turn #${activeTurn.stepIndex} (${activeTurn.action.kind}) snapshot to editor (${targetDialect}).`,
    );
  }, [activeTurn, trace, onLoadExampleSource, dialect, documentUri]);

  const handleForkFromTurn = useCallback(() => {
    if (!activeTurn || !trace) return;
    const editedCode = activeTurn.codeSnapshot ?? "";
    if (!onForkFromTurn) {
      setReplayNotice(
        `Fork RL from Turn #${activeTurn.stepIndex} staged (${editedCode.split("\n").length} lines); connect onForkFromTurn to branch browser rollouts.`,
      );
      return;
    }
    onForkFromTurn(activeTurn, editedCode);
    setReplayNotice(
      `Forked RL rollouts from Turn #${activeTurn.stepIndex} (${activeTurn.action.kind}, ${trace.dialect || dialect}).`,
    );
  }, [activeTurn, trace, onForkFromTurn, dialect]);

  // -------------------------------------------------------------------------
  // B. Author RLVR Environment State
  // -------------------------------------------------------------------------
  const [envId, setEnvId] = useState<string>(() => slugifyEnvId(documentUri, dialect));
  const [maxSteps, setMaxSteps] = useState<number>(8);
  const [seed, setSeed] = useState<number>(42);
  const [publicRatio, setPublicRatio] = useState<number>(0.25);
  const [totalCorners, setTotalCorners] = useState<number>(16);
  const [evaluateHiddenOnSubmitOnly, setEvaluateHiddenOnSubmitOnly] = useState<boolean>(true);
  const [defaultDeltaPct, setDefaultDeltaPct] = useState<number>(10);
  const [paramBounds, setParamBounds] = useState<RlvrParamPerturbationBound[]>(() =>
    extractParameterPerturbationBounds(sourceCode, 10),
  );
  const [passThreshold, setPassThreshold] = useState<number>(0.8);
  const [rubricWeights, setRubricWeights] = useState<RlvrRubricWeights>(() => ({
    parse: rewards?.gate1Syntax ?? 1.0,
    diagnostics: rewards?.gate2Units ?? 1.0,
    stlSimulation: rewards?.physicsSim ?? 1.4,
    cadClearance: rewards?.cadClearance ?? 1.1,
    gdt: rewards?.gate3Smt ?? 1.0,
    rewardHackingGuard: 1.5,
  }));
  const [forbidTrivialConstantOutput, setForbidTrivialConstantOutput] = useState<boolean>(true);
  const [forbidConstraintDeletion, setForbidConstraintDeletion] = useState<boolean>(true);
  const [requireSymbolCoverage, setRequireSymbolCoverage] = useState<boolean>(true);
  const [previewTarget, setPreviewTarget] = useState<"env" | "rubric" | "bundle">("env");
  const [authorStatus, setAuthorStatus] = useState<string | null>(null);

  useEffect(() => {
    setEnvId(slugifyEnvId(documentUri, dialect));
  }, [documentUri, dialect]);

  const handleReextractParams = useCallback(() => {
    const extracted = extractParameterPerturbationBounds(sourceCode, defaultDeltaPct);
    setParamBounds(extracted);
    setAuthorStatus(
      extracted.length > 0
        ? `Extracted ${extracted.length} numeric parameter(s) from active ${dialect} editor.`
        : `No numeric parameters detected in active ${dialect} editor; add bounds manually below.`,
    );
  }, [sourceCode, defaultDeltaPct, dialect]);

  const handleApplyGlobalDeltaPct = useCallback((nextPct: number) => {
    setDefaultDeltaPct(nextPct);
    setParamBounds((prev) =>
      prev.map((p) => {
        const span = Math.max(Math.abs(p.nominal) * (nextPct / 100), p.nominal === 0 ? 0.5 : 1e-4);
        return {
          ...p,
          relDeltaPct: nextPct,
          min: Number((p.nominal - span).toFixed(4)),
          max: Number((p.nominal + span).toFixed(4)),
        };
      }),
    );
  }, []);

  const handleAddEmptyBound = useCallback(() => {
    setParamBounds((prev) => [
      ...prev,
      {
        name: `param_${prev.length + 1}`,
        nominal: 1.0,
        min: Number((1.0 - defaultDeltaPct / 100).toFixed(4)),
        max: Number((1.0 + defaultDeltaPct / 100).toFixed(4)),
        relDeltaPct: defaultDeltaPct,
        distribution: "zonotope-corner",
      },
    ]);
  }, [defaultDeltaPct]);

  const publicCorners = Math.max(1, Math.round(totalCorners * publicRatio));
  const hiddenCorners = Math.max(1, totalCorners - publicCorners);

  const generatedEnvJson = useMemo<RlvrEnvConfigJson>(
    () => ({
      schemaVersion: "1.0.0",
      envId: envId.trim() || "rlvr-custom-env-v1",
      dialect,
      sourceUri: documentUri,
      sourceCode,
      maxSteps,
      allowedActions: ["edit_file", "check_diagnostics", "run_public_sim", "submit"],
      seed,
      harnessSplit: {
        publicRatio: Number(publicRatio.toFixed(2)),
        totalCorners: publicCorners + hiddenCorners,
        publicCorners,
        hiddenCorners,
        publicSeed: seed,
        hiddenSeed: seed + 10007,
        evaluateHiddenOnSubmitOnly,
      },
      perturbationBounds: paramBounds,
    }),
    [
      envId,
      dialect,
      documentUri,
      sourceCode,
      maxSteps,
      seed,
      publicRatio,
      publicCorners,
      hiddenCorners,
      evaluateHiddenOnSubmitOnly,
      paramBounds,
    ],
  );

  const generatedRubricJson = useMemo<RlvrRubricConfigJson>(
    () => ({
      schemaVersion: "1.0.0",
      envId: envId.trim() || "rlvr-custom-env-v1",
      passThreshold,
      weights: rubricWeights,
      stlSpec: {
        targetSignal: "T",
        settlingTimeMaxSec: 2.5,
        overshootMaxPct: 5.0,
        minRobustness: 0.1,
      },
      antiRewardHacking: {
        forbidTrivialConstantOutput,
        forbidConstraintDeletion,
        requireSymbolCoverage,
        penaltyScale: 1.0,
      },
    }),
    [envId, passThreshold, rubricWeights, forbidTrivialConstantOutput, forbidConstraintDeletion, requireSymbolCoverage],
  );

  const activeJsonPreviewText = useMemo(() => {
    if (previewTarget === "env") return JSON.stringify(generatedEnvJson, null, 2);
    if (previewTarget === "rubric") return JSON.stringify(generatedRubricJson, null, 2);
    return JSON.stringify({ env: generatedEnvJson, rubric: generatedRubricJson }, null, 2);
  }, [previewTarget, generatedEnvJson, generatedRubricJson]);

  const handleCopyJson = useCallback(async (label: string, payload: unknown) => {
    const text = JSON.stringify(payload, null, 2);
    try {
      await navigator.clipboard.writeText(text);
      setAuthorStatus(`Copied ${label} (${text.length} chars) to clipboard.`);
    } catch {
      setAuthorStatus(`Clipboard permission unavailable; select from the JSON preview below.`);
    }
  }, []);

  const handleDownloadJson = useCallback((filename: string, payload: unknown) => {
    const text = JSON.stringify(payload, null, 2);
    triggerJsonDownload(filename, text);
    setAuthorStatus(`Downloaded ${filename} (${text.length} bytes).`);
  }, []);

  const pillButton = (active: boolean): React.CSSProperties => ({
    padding: "4px 10px",
    borderRadius: 6,
    fontSize: 11,
    fontWeight: 600,
    cursor: "pointer",
    border: `1px solid ${active ? accent : border}`,
    background: active ? "rgba(56,189,248,0.14)" : "transparent",
    color: active ? accent : fg,
  });

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {/* Section Header & Sub-Mode Switcher */}
      <div
        style={{
          border: `1px solid ${border}`,
          borderRadius: 8,
          padding: 10,
          background: bgSubtle,
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
        }}
      >
        <div>
          <div style={{ fontWeight: 600, fontSize: 12 }}>RLVR Rollout Replay &amp; Env Authoring</div>
          <div style={{ fontSize: 11, color: fgMuted }}>
            Scrub multi-turn tool trajectories (`edit_file` → `submit`) or author an `env.json` + `rubric.json` bundle
            from the active editor.
          </div>
        </div>
        <div style={{ display: "inline-flex", gap: 6 }}>
          <button type="button" onClick={() => setSubMode("replay")} style={pillButton(subMode === "replay")}>
            Rollout Trace Replay
          </button>
          <button type="button" onClick={() => setSubMode("author")} style={pillButton(subMode === "author")}>
            Author RLVR Environment
          </button>
        </div>
      </div>

      {/* =================================================================== */}
      {/* Mode A: Rollout Trace Replay                                        */}
      {/* =================================================================== */}
      {subMode === "replay" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {/* Trace Loader Bar */}
          <div
            style={{
              border: `1px solid ${border}`,
              borderRadius: 8,
              padding: 10,
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 6,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <strong>Trace Inspector</strong>
                {trace && (
                  <>
                    <code style={{ fontSize: 11, color: accent }}>{trace.envId}</code>
                    <span
                      style={{
                        fontSize: 10.5,
                        fontWeight: 600,
                        padding: "1px 7px",
                        borderRadius: 999,
                        background: trace.passed ? "rgba(16,185,129,0.16)" : "rgba(239,68,68,0.16)",
                        color: trace.passed ? "#34d399" : "#f87171",
                      }}
                    >
                      {trace.passed ? "PASSED" : "FAILED"} · R = {trace.totalReward.toFixed(2)}
                    </span>
                  </>
                )}
              </div>
              <div style={{ display: "inline-flex", gap: 6, flexWrap: "wrap" }}>
                <button type="button" onClick={handleLoadSampleTrace} style={pillButton(false)}>
                  Load Sample Trace
                </button>
                <button
                  type="button"
                  onClick={() => setShowRawJsonEditor((v) => !v)}
                  style={pillButton(showRawJsonEditor)}
                >
                  {showRawJsonEditor ? "Hide Trace JSON" : "Paste / Edit Trace JSON"}
                </button>
              </div>
            </div>

            {showRawJsonEditor && (
              <textarea
                aria-label="RlvrTraceJson payload"
                value={traceJsonInput}
                onChange={(e) => {
                  setTraceJsonInput(e.target.value);
                  setSelectedTurnIdx(0);
                }}
                rows={8}
                placeholder="Paste RlvrTraceJson JSON here..."
                style={{
                  width: "100%",
                  boxSizing: "border-box",
                  padding: 8,
                  borderRadius: 6,
                  border: `1px solid ${border}`,
                  background: isDark ? "#0b1120" : "#ffffff",
                  color: fg,
                  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                  fontSize: 11,
                  resize: "vertical",
                }}
              />
            )}

            {parsedTraceResult.error && (
              <div
                style={{
                  padding: "6px 8px",
                  borderRadius: 6,
                  background: "rgba(239,68,68,0.12)",
                  border: "1px solid rgba(239,68,68,0.35)",
                  color: "#f87171",
                  fontSize: 11,
                }}
              >
                {parsedTraceResult.error}
              </div>
            )}

            {replayNotice && <div style={{ fontSize: 11, color: accent, fontFamily: "monospace" }}>{replayNotice}</div>}
          </div>

          {/* Step Scrubber & Active Turn Details */}
          {trace && activeTurn && (
            <>
              <div
                style={{
                  border: `1px solid ${border}`,
                  borderRadius: 8,
                  padding: 10,
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 8,
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <strong>
                      Turn Scrubber ({clampedTurnIdx + 1} / {trace.turns.length})
                    </strong>
                    <span style={{ fontSize: 11, color: fgMuted }}>
                      stepIndex={activeTurn.stepIndex} · reward={activeTurn.reward.toFixed(2)}
                      {activeTurn.terminated ? " · TERMINATED" : ""}
                    </span>
                  </div>
                  <div style={{ display: "inline-flex", gap: 6 }}>
                    <button
                      type="button"
                      disabled={clampedTurnIdx <= 0}
                      onClick={() => setSelectedTurnIdx((idx) => Math.max(0, idx - 1))}
                      style={{
                        ...pillButton(false),
                        opacity: clampedTurnIdx <= 0 ? 0.45 : 1,
                        cursor: clampedTurnIdx <= 0 ? "not-allowed" : "pointer",
                      }}
                    >
                      ◀ Prev Turn
                    </button>
                    <button
                      type="button"
                      disabled={clampedTurnIdx >= trace.turns.length - 1}
                      onClick={() => setSelectedTurnIdx((idx) => Math.min(trace.turns.length - 1, idx + 1))}
                      style={{
                        ...pillButton(false),
                        opacity: clampedTurnIdx >= trace.turns.length - 1 ? 0.45 : 1,
                        cursor: clampedTurnIdx >= trace.turns.length - 1 ? "not-allowed" : "pointer",
                      }}
                    >
                      Next Turn ▶
                    </button>
                    <button
                      type="button"
                      disabled={!onLoadExampleSource || !activeTurn.codeSnapshot}
                      onClick={handleApplyTurnCode}
                      title={
                        onLoadExampleSource
                          ? "Load this turn's codeSnapshot into the active editor"
                          : "Editor load callback not connected"
                      }
                      style={{
                        padding: "4px 10px",
                        borderRadius: 6,
                        fontSize: 11,
                        fontWeight: 600,
                        border: `1px solid ${onLoadExampleSource && activeTurn.codeSnapshot ? "#10b981" : border}`,
                        background:
                          onLoadExampleSource && activeTurn.codeSnapshot ? "rgba(16,185,129,0.16)" : "transparent",
                        color: onLoadExampleSource && activeTurn.codeSnapshot ? "#34d399" : fgMuted,
                        cursor: onLoadExampleSource && activeTurn.codeSnapshot ? "pointer" : "not-allowed",
                      }}
                    >
                      Apply Turn Code to Editor
                    </button>
                    <button
                      type="button"
                      disabled={!activeTurn.codeSnapshot}
                      onClick={handleForkFromTurn}
                      title="Branch G new RLVR browser rollouts starting from this turn's codeSnapshot"
                      style={{
                        padding: "4px 10px",
                        borderRadius: 6,
                        fontSize: 11,
                        fontWeight: 600,
                        border: `1px solid ${activeTurn.codeSnapshot ? "#a78bfa" : border}`,
                        background: activeTurn.codeSnapshot ? "rgba(167,139,250,0.16)" : "transparent",
                        color: activeTurn.codeSnapshot ? "#a78bfa" : fgMuted,
                        cursor: activeTurn.codeSnapshot ? "pointer" : "not-allowed",
                      }}
                    >
                      Fork RL from Turn
                    </button>
                    {(trace.dialect === "mjcf" || trace.dialect === "mujoco") && onPreview3dRollout && (
                      <button
                        type="button"
                        disabled={!activeTurn.codeSnapshot}
                        onClick={() =>
                          onPreview3dRollout({
                            traceId: trace.traceId,
                            stepIndex: activeTurn.stepIndex,
                            dialect: trace.dialect,
                            codeSnapshot: activeTurn.codeSnapshot,
                            ...(typeof activeTurn.metrics.spaceAnchorId === "string"
                              ? { spaceAnchorId: activeTurn.metrics.spaceAnchorId }
                              : {}),
                          })
                        }
                        style={{
                          padding: "4px 10px",
                          borderRadius: 6,
                          fontSize: 11,
                          fontWeight: 600,
                          border: `1px solid ${activeTurn.codeSnapshot ? "#38bdf8" : border}`,
                          background: activeTurn.codeSnapshot ? "rgba(56,189,248,0.16)" : "transparent",
                          color: activeTurn.codeSnapshot ? "#38bdf8" : fgMuted,
                          cursor: activeTurn.codeSnapshot ? "pointer" : "not-allowed",
                        }}
                      >
                        Replay in 3D Viewport
                      </button>
                    )}
                  </div>
                </div>

                {/* Interactive Range Scrubber + Turn Timeline Pills */}
                <input
                  aria-label="Rollout turn step scrubber"
                  type="range"
                  min={0}
                  max={Math.max(0, trace.turns.length - 1)}
                  step={1}
                  value={clampedTurnIdx}
                  onChange={(e) => setSelectedTurnIdx(Number(e.target.value))}
                  style={{ width: "100%" }}
                />

                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {trace.turns.map((turn, idx) => {
                    const badge = ACTION_BADGE_STYLES[turn.action.kind] ?? {
                      bg: "rgba(148,163,184,0.16)",
                      fg: fgMuted,
                      label: turn.action.kind,
                    };
                    const isSelected = idx === clampedTurnIdx;
                    const hasHack = turn.rewardHackingReasons.length > 0;
                    return (
                      <button
                        key={`${turn.stepIndex}-${idx}`}
                        type="button"
                        onClick={() => setSelectedTurnIdx(idx)}
                        style={{
                          padding: "4px 8px",
                          borderRadius: 6,
                          border: `1px solid ${isSelected ? accent : hasHack ? "rgba(239,68,68,0.5)" : border}`,
                          background: isSelected ? "rgba(56,189,248,0.14)" : bgSubtle,
                          color: fg,
                          fontSize: 11,
                          cursor: "pointer",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 6,
                        }}
                      >
                        <span style={{ fontWeight: 700 }}>#{turn.stepIndex}</span>
                        <span
                          style={{
                            padding: "1px 5px",
                            borderRadius: 4,
                            background: badge.bg,
                            color: badge.fg,
                            fontFamily: "monospace",
                            fontSize: 10,
                          }}
                        >
                          {badge.label}
                        </span>
                        <span style={{ color: turn.reward < 0 ? "#f87171" : "#34d399", fontFamily: "monospace" }}>
                          {turn.reward >= 0 ? `+${turn.reward.toFixed(2)}` : turn.reward.toFixed(2)}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {/* Action Summary */}
                <div
                  style={{
                    padding: "6px 8px",
                    borderRadius: 6,
                    background: bgSubtle,
                    border: `1px solid ${border}`,
                    fontSize: 11,
                  }}
                >
                  <div>
                    <strong>Action:</strong> <code>{activeTurn.action.kind}</code>
                    {activeTurn.action.targetFile && (
                      <>
                        {" "}
                        · target <code>{activeTurn.action.targetFile}</code>
                      </>
                    )}
                    {activeTurn.action.summary && <> — {activeTurn.action.summary}</>}
                  </div>
                  {activeTurn.observationSummary && (
                    <div style={{ marginTop: 3, color: fgMuted }}>{activeTurn.observationSummary}</div>
                  )}
                </div>
              </div>

              {/* 6-Bar Visual Reward Ladder Breakdown + Diagnostics / Guard */}
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <div style={{ border: `1px solid ${border}`, borderRadius: 8, padding: 10 }}>
                  <div style={{ fontWeight: 600, marginBottom: 8 }}>Reward Ladder Breakdown</div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
                    {REWARD_LADDER_BARS.map((bar) => {
                      const val = activeTurn.rewardBreakdown[bar.key];
                      const isNegative = val < 0;
                      const pct = Math.min(100, Math.round(Math.abs(val) * 100));
                      const barColor = isNegative ? "#ef4444" : bar.positiveColor;
                      return (
                        <div key={bar.key} style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11 }}>
                            <span style={{ color: fgMuted }}>{bar.label}</span>
                            <code style={{ color: isNegative ? "#f87171" : fg }}>
                              {val >= 0 ? `+${val.toFixed(2)}` : val.toFixed(2)}
                            </code>
                          </div>
                          <div
                            style={{
                              height: 7,
                              borderRadius: 4,
                              background: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.08)",
                              overflow: "hidden",
                            }}
                          >
                            <div
                              style={{
                                width: `${pct}%`,
                                height: "100%",
                                borderRadius: 4,
                                background: barColor,
                                transition: "width 140ms ease",
                              }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Metrics, Diagnostics & Reward-Hacking Guard */}
                <div
                  style={{
                    border: `1px solid ${border}`,
                    borderRadius: 8,
                    padding: 10,
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                  }}
                >
                  <div style={{ fontWeight: 600 }}>Diagnostics, Metrics &amp; Guard</div>

                  {/* Metrics Grid */}
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {Object.entries(activeTurn.metrics).map(([k, v]) =>
                      v !== undefined ? (
                        <span
                          key={k}
                          style={{
                            padding: "2px 6px",
                            borderRadius: 4,
                            border: `1px solid ${border}`,
                            background: bgSubtle,
                            fontSize: 10.5,
                            fontFamily: "monospace",
                          }}
                        >
                          {k}={String(v)}
                        </span>
                      ) : null,
                    )}
                  </div>

                  {/* Diagnostics List */}
                  <div>
                    <div style={{ fontSize: 11, fontWeight: 600, marginBottom: 4, color: fgMuted }}>
                      Diagnostics ({activeTurn.diagnostics.length})
                    </div>
                    {activeTurn.diagnostics.length === 0 ? (
                      <div style={{ fontSize: 11, color: "#34d399" }}>No compiler errors or warnings.</div>
                    ) : (
                      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                        {activeTurn.diagnostics.map((diag, i) => (
                          <div
                            key={`${diag.code ?? "diag"}-${i}`}
                            style={{
                              padding: "4px 6px",
                              borderRadius: 5,
                              fontSize: 11,
                              background: diag.severity === "error" ? "rgba(239,68,68,0.12)" : "rgba(245,158,11,0.12)",
                              color: diag.severity === "error" ? "#f87171" : "#fbbf24",
                            }}
                          >
                            <code>[{diag.code ?? diag.severity}]</code> {diag.message}
                            {typeof diag.line === "number" ? ` (L${diag.line}:${diag.column ?? 1})` : ""}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Reward-Hacking Guard Reasons */}
                  <div>
                    <div style={{ fontSize: 11, fontWeight: 600, marginBottom: 4, color: fgMuted }}>
                      Reward-Hacking Guard ({activeTurn.rewardHackingReasons.length})
                    </div>
                    {activeTurn.rewardHackingReasons.length === 0 ? (
                      <div style={{ fontSize: 11, color: "#34d399" }}>
                        Clean — no reward-hacking signatures detected.
                      </div>
                    ) : (
                      <ul style={{ margin: 0, paddingLeft: 16, fontSize: 11, color: "#f87171" }}>
                        {activeTurn.rewardHackingReasons.map((reason, idx) => (
                          <li key={idx}>{reason}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              </div>

              {/* Turn Code Snapshot Preview */}
              <div style={{ border: `1px solid ${border}`, borderRadius: 8, padding: 10 }}>
                <div
                  style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}
                >
                  <strong style={{ fontSize: 11.5 }}>
                    Turn #{activeTurn.stepIndex} Code Snapshot ({trace.dialect})
                  </strong>
                  <span style={{ fontSize: 10.5, color: fgMuted }}>
                    {activeTurn.codeSnapshot.split("\n").length} lines
                  </span>
                </div>
                <pre
                  style={{
                    margin: 0,
                    padding: 8,
                    borderRadius: 6,
                    border: `1px solid ${border}`,
                    background: isDark ? "#0b1120" : bgSubtle,
                    color: fg,
                    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                    fontSize: 11,
                    lineHeight: 1.4,
                    maxHeight: 200,
                    overflow: "auto",
                  }}
                >
                  {activeTurn.codeSnapshot || "// (empty code snapshot)"}
                </pre>
              </div>
            </>
          )}
        </div>
      )}

      {/* =================================================================== */}
      {/* Mode B: Author RLVR Environment                                     */}
      {/* =================================================================== */}
      {subMode === "author" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {/* Core Env & Public/Hidden Split Config */}
          <div style={{ border: `1px solid ${border}`, borderRadius: 8, padding: 10 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <strong>Environment Specification (`env.json`)</strong>
              <span style={{ fontSize: 11, color: fgMuted }}>
                Active: <code>{dialect}</code> · <code>{documentUri.split("/").pop() || documentUri}</code>
              </span>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr 1fr", gap: 8 }}>
              <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11 }}>
                <span style={{ color: fgMuted }}>envId</span>
                <input
                  type="text"
                  value={envId}
                  onChange={(e) => setEnvId(e.target.value)}
                  style={{
                    background: bg,
                    color: fg,
                    border: `1px solid ${border}`,
                    borderRadius: 6,
                    padding: "5px 8px",
                    fontSize: 11.5,
                    fontFamily: "monospace",
                  }}
                />
              </label>

              <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11 }}>
                <span style={{ color: fgMuted }}>maxSteps</span>
                <input
                  type="number"
                  min={1}
                  max={64}
                  value={maxSteps}
                  onChange={(e) => setMaxSteps(Math.max(1, Number(e.target.value) || 1))}
                  style={{
                    background: bg,
                    color: fg,
                    border: `1px solid ${border}`,
                    borderRadius: 6,
                    padding: "5px 8px",
                    fontSize: 11.5,
                  }}
                />
              </label>

              <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11 }}>
                <span style={{ color: fgMuted }}>PRNG seed</span>
                <input
                  type="number"
                  value={seed}
                  onChange={(e) => setSeed(Number(e.target.value) || 0)}
                  style={{
                    background: bg,
                    color: fg,
                    border: `1px solid ${border}`,
                    borderRadius: 6,
                    padding: "5px 8px",
                    fontSize: 11.5,
                  }}
                />
              </label>
            </div>

            {/* Public vs Hidden Harness Split */}
            <div
              style={{
                marginTop: 10,
                padding: 8,
                borderRadius: 6,
                background: bgSubtle,
                border: `1px solid ${border}`,
                display: "grid",
                gridTemplateColumns: "1fr 1fr auto",
                gap: 10,
                alignItems: "center",
              }}
            >
              <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11 }}>
                <span style={{ display: "flex", justifyContent: "space-between", color: fgMuted }}>
                  <span>Public / Hidden Split</span>
                  <code>
                    {publicCorners} public / {hiddenCorners} hidden ({Math.round(publicRatio * 100)}%)
                  </code>
                </span>
                <input
                  type="range"
                  min={0.1}
                  max={0.8}
                  step={0.05}
                  value={publicRatio}
                  onChange={(e) => setPublicRatio(Number(e.target.value))}
                />
              </label>

              <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11 }}>
                <span style={{ display: "flex", justifyContent: "space-between", color: fgMuted }}>
                  <span>Total Verification Corners</span>
                  <code>{totalCorners}</code>
                </span>
                <input
                  type="range"
                  min={4}
                  max={64}
                  step={4}
                  value={totalCorners}
                  onChange={(e) => setTotalCorners(Number(e.target.value))}
                />
              </label>

              <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={evaluateHiddenOnSubmitOnly}
                  onChange={(e) => setEvaluateHiddenOnSubmitOnly(e.target.checked)}
                />
                Hidden corners on <code>submit</code> only
              </label>
            </div>
          </div>

          {/* Seeded Parameter Perturbation Bounds */}
          <div style={{ border: `1px solid ${border}`, borderRadius: 8, padding: 10 }}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 6,
                marginBottom: 8,
              }}
            >
              <strong>Seeded Parameter Perturbation Bounds ({paramBounds.length})</strong>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <label style={{ fontSize: 11, color: fgMuted, display: "inline-flex", alignItems: "center", gap: 4 }}>
                  ±%
                  <input
                    type="number"
                    min={1}
                    max={50}
                    value={defaultDeltaPct}
                    onChange={(e) => handleApplyGlobalDeltaPct(Math.max(1, Math.min(50, Number(e.target.value) || 1)))}
                    style={{
                      width: 48,
                      background: bg,
                      color: fg,
                      border: `1px solid ${border}`,
                      borderRadius: 5,
                      padding: "2px 5px",
                      fontSize: 11,
                    }}
                  />
                </label>
                <button type="button" onClick={handleReextractParams} style={pillButton(false)}>
                  Re-extract from Editor
                </button>
                <button type="button" onClick={handleAddEmptyBound} style={pillButton(false)}>
                  + Add Param
                </button>
              </div>
            </div>

            {paramBounds.length === 0 ? (
              <div style={{ fontSize: 11, color: fgMuted }}>
                No numeric parameters extracted from the current source. Click <strong>+ Add Param</strong> or{" "}
                <strong>Re-extract from Editor</strong>.
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {paramBounds.map((bound, idx) => (
                  <div
                    key={`${bound.name}-${idx}`}
                    style={{
                      display: "grid",
                      gridTemplateColumns: "1.3fr 1fr 1fr 1fr 1.2fr auto",
                      gap: 6,
                      alignItems: "center",
                    }}
                  >
                    <input
                      aria-label={`Parameter name ${idx + 1}`}
                      type="text"
                      value={bound.name}
                      onChange={(e) =>
                        setParamBounds((prev) =>
                          prev.map((row, i) => (i === idx ? { ...row, name: e.target.value } : row)),
                        )
                      }
                      style={{
                        background: bg,
                        color: fg,
                        border: `1px solid ${border}`,
                        borderRadius: 5,
                        padding: "3px 6px",
                        fontSize: 11,
                        fontFamily: "monospace",
                      }}
                    />
                    <input
                      aria-label={`${bound.name} nominal`}
                      type="number"
                      step="any"
                      value={bound.nominal}
                      title="Nominal value"
                      onChange={(e) =>
                        setParamBounds((prev) =>
                          prev.map((row, i) => (i === idx ? { ...row, nominal: Number(e.target.value) } : row)),
                        )
                      }
                      style={{
                        background: bg,
                        color: fg,
                        border: `1px solid ${border}`,
                        borderRadius: 5,
                        padding: "3px 6px",
                        fontSize: 11,
                      }}
                    />
                    <input
                      aria-label={`${bound.name} min`}
                      type="number"
                      step="any"
                      value={bound.min}
                      title="Min bound"
                      onChange={(e) =>
                        setParamBounds((prev) =>
                          prev.map((row, i) => (i === idx ? { ...row, min: Number(e.target.value) } : row)),
                        )
                      }
                      style={{
                        background: bg,
                        color: fg,
                        border: `1px solid ${border}`,
                        borderRadius: 5,
                        padding: "3px 6px",
                        fontSize: 11,
                      }}
                    />
                    <input
                      aria-label={`${bound.name} max`}
                      type="number"
                      step="any"
                      value={bound.max}
                      title="Max bound"
                      onChange={(e) =>
                        setParamBounds((prev) =>
                          prev.map((row, i) => (i === idx ? { ...row, max: Number(e.target.value) } : row)),
                        )
                      }
                      style={{
                        background: bg,
                        color: fg,
                        border: `1px solid ${border}`,
                        borderRadius: 5,
                        padding: "3px 6px",
                        fontSize: 11,
                      }}
                    />
                    <select
                      aria-label={`${bound.name} distribution`}
                      value={bound.distribution}
                      onChange={(e) =>
                        setParamBounds((prev) =>
                          prev.map((row, i) =>
                            i === idx
                              ? { ...row, distribution: e.target.value as RlvrParamPerturbationBound["distribution"] }
                              : row,
                          ),
                        )
                      }
                      style={{
                        background: bg,
                        color: fg,
                        border: `1px solid ${border}`,
                        borderRadius: 5,
                        padding: "3px 6px",
                        fontSize: 11,
                      }}
                    >
                      <option value="zonotope-corner">zonotope-corner</option>
                      <option value="uniform">uniform</option>
                    </select>
                    <button
                      type="button"
                      onClick={() => setParamBounds((prev) => prev.filter((_, i) => i !== idx))}
                      title="Remove parameter bound"
                      style={{
                        padding: "3px 7px",
                        borderRadius: 5,
                        border: `1px solid ${border}`,
                        background: "transparent",
                        color: fgMuted,
                        cursor: "pointer",
                        fontSize: 11,
                      }}
                    >
                      ✕
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Rubric Weights & Anti-Reward-Hacking Guard */}
          <div style={{ border: `1px solid ${border}`, borderRadius: 8, padding: 10 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <strong>Rubric Weights &amp; Guard (`rubric.json`)</strong>
              <label style={{ fontSize: 11, color: fgMuted, display: "inline-flex", alignItems: "center", gap: 6 }}>
                passThreshold:
                <code>{passThreshold.toFixed(2)}</code>
                <input
                  type="range"
                  min={0.3}
                  max={1.0}
                  step={0.05}
                  value={passThreshold}
                  onChange={(e) => setPassThreshold(Number(e.target.value))}
                />
              </label>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 8 }}>
              {(Object.keys(rubricWeights) as Array<keyof RlvrRubricWeights>).map((key) => (
                <label key={key} style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  <span style={{ display: "flex", justifyContent: "space-between", fontSize: 11, color: fgMuted }}>
                    <span>{key}</span>
                    <code>{rubricWeights[key].toFixed(2)}</code>
                  </span>
                  <input
                    type="range"
                    min={0}
                    max={3}
                    step={0.1}
                    value={rubricWeights[key]}
                    onChange={(e) =>
                      setRubricWeights((prev) => ({
                        ...prev,
                        [key]: Number(e.target.value),
                      }))
                    }
                  />
                </label>
              ))}
            </div>

            <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginTop: 8, fontSize: 11 }}>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={forbidTrivialConstantOutput}
                  onChange={(e) => setForbidTrivialConstantOutput(e.target.checked)}
                />
                Forbid trivial constant output
              </label>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={forbidConstraintDeletion}
                  onChange={(e) => setForbidConstraintDeletion(e.target.checked)}
                />
                Forbid constraint deletion
              </label>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={requireSymbolCoverage}
                  onChange={(e) => setRequireSymbolCoverage(e.target.checked)}
                />
                Require symbol coverage
              </label>
            </div>
          </div>

          {/* Export / Copy Bundle Actions & Preview */}
          <div style={{ border: `1px solid ${border}`, borderRadius: 8, padding: 10 }}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 6,
                marginBottom: 8,
              }}
            >
              <div style={{ display: "inline-flex", gap: 6 }}>
                <button
                  type="button"
                  onClick={() => setPreviewTarget("env")}
                  style={pillButton(previewTarget === "env")}
                >
                  env.json
                </button>
                <button
                  type="button"
                  onClick={() => setPreviewTarget("rubric")}
                  style={pillButton(previewTarget === "rubric")}
                >
                  rubric.json
                </button>
                <button
                  type="button"
                  onClick={() => setPreviewTarget("bundle")}
                  style={pillButton(previewTarget === "bundle")}
                >
                  Combined Bundle
                </button>
              </div>
              <div style={{ display: "inline-flex", gap: 6, flexWrap: "wrap" }}>
                <button
                  type="button"
                  onClick={() => void handleCopyJson("env.json", generatedEnvJson)}
                  style={pillButton(false)}
                >
                  Copy env.json
                </button>
                <button
                  type="button"
                  onClick={() => void handleCopyJson("rubric.json", generatedRubricJson)}
                  style={pillButton(false)}
                >
                  Copy rubric.json
                </button>
                <button
                  type="button"
                  onClick={() => handleDownloadJson(`${generatedEnvJson.envId}.env.json`, generatedEnvJson)}
                  style={pillButton(false)}
                >
                  Download env.json
                </button>
                <button
                  type="button"
                  onClick={() => handleDownloadJson(`${generatedEnvJson.envId}.rubric.json`, generatedRubricJson)}
                  style={pillButton(false)}
                >
                  Download rubric.json
                </button>
                <button
                  type="button"
                  onClick={() =>
                    handleDownloadJson(`${generatedEnvJson.envId}.rlvr.json`, {
                      env: generatedEnvJson,
                      rubric: generatedRubricJson,
                    })
                  }
                  style={{
                    padding: "4px 10px",
                    borderRadius: 6,
                    fontSize: 11,
                    fontWeight: 600,
                    cursor: "pointer",
                    border: "1px solid #10b981",
                    background: "rgba(16,185,129,0.16)",
                    color: "#34d399",
                  }}
                >
                  Download Bundle
                </button>
              </div>
            </div>

            {authorStatus && (
              <div style={{ marginBottom: 6, fontSize: 11, color: accent, fontFamily: "monospace" }}>
                {authorStatus}
              </div>
            )}

            <pre
              style={{
                margin: 0,
                padding: 8,
                borderRadius: 6,
                border: `1px solid ${border}`,
                background: isDark ? "#0b1120" : bgSubtle,
                color: fg,
                fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                fontSize: 11,
                lineHeight: 1.4,
                maxHeight: 220,
                overflow: "auto",
              }}
            >
              {activeJsonPreviewText}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
};

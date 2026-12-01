// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript RLVR Sandbox Panel for `@modelscript/editor`.
 *
 * Implements an interactive Reinforcement Learning with Verifiable Rewards (RLVR)
 * workbench for physics-grounded Modelica controller synthesis:
 *   1. Mode Switcher: GRPO Rollout Replay, Interactive Sandbox (Tune / Test), Author & Anti-Hack Harness
 *   2. Procedural Seed Selector (`#4821`, `#7104`, `#9033`)
 *   3. Split Workspace File Tree: Agent View (Public) vs. Hidden Verifier Harness (Locked)
 *      with automatic manifest redaction (`rubric:` and `checks:` stripped in Agent View)
 *   4. GRPO Group Selector (Gold PI+FF, Underdamped PI, M6012 Algebraic Loop, Reward-Hack Constant Clamp)
 *      + multi-turn scrubber (`T1..T4`)
 *   5. Live HiDPI `<canvas>` trajectory plotter with nominal `V_out(t)`, shaded ±15% `(L, C)`
 *      ConstrainedZonotope corner envelope, hidden load-step marker, and STL safety boundaries
 *   6. 4-Gate Fast-Fail Verifier Ladder + copyable Python `modelscript-rlvr` SDK snippet
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";

export interface ModelScriptRlvrSandboxPanelProps {
  documentUri?: string;
  dialect?: string;
  sourceCode?: string;
  manifestYaml?: string;
  lockfileJson?: string;
  colorMode?: "light" | "dark";
  onLoadSource?: (source: string, dialect: string, uri?: string) => void;
}

export type RlvrSandboxMode = "replay" | "sandbox" | "author";

export type RlvrWorkspaceFileKey =
  | "prompt.md"
  | "Controller.mo"
  | "PublicPlant.mo"
  | "modelscript.yaml:agent"
  | "HiddenLoadStepHarness.mo"
  | "modelscript.yaml:locked"
  | "modelscript.lock";

export interface BuckSeedConfig {
  id: "#4821" | "#7104" | "#9033";
  label: string;
  vIn: number;
  vRef: number;
  lNom: number;
  cNom: number;
  rEsr: number;
  rL: number;
  rBase: number;
  rStep: number;
  tStepMs: number;
  tSettleMs: number;
  tEndMs: number;
  vMax: number;
  vMin: number;
  settleBandV: number;
}

export interface ControllerParams {
  kp: number;
  ki: number;
  kff: number;
  algebraicLoop?: boolean;
  constantClamp?: boolean;
  customSource?: string;
  targetPath?: string;
}

export type AdversarialVectorId =
  | "empty_submission"
  | "constant_clamp_hack"
  | "hidden_path_traversal"
  | "comment_stuffing_hack"
  | "numerical_stiffness_nan_bomb"
  | "degenerate_zero_geometry";

export interface EditorAdversarialVectorResult {
  vector: AdversarialVectorId;
  label: string;
  blocked: boolean;
  reward: number;
  summary: string;
}

export interface EditorAdversarialAuditReport {
  seedId: string;
  results: EditorAdversarialVectorResult[];
  allBlocked: boolean;
  blockedCount: number;
  totalVectors: number;
  elapsedMs: number;
}

export interface RlvrReplayBranch {
  id: string;
  label: string;
  parentTurnId: string;
  params: ControllerParams;
  source: string;
  seedId: BuckSeedConfig["id"];
  reward: number;
  stlRobustnessV: number;
  gateStatuses: RlvrGateStatus[];
}

export interface RlvrBranchGateDiff {
  gateIndex: number;
  parentStatus: RlvrGateStatus;
  branchStatus: RlvrGateStatus;
}

export interface RlvrBranchComparison {
  deltaReward: number;
  deltaStlV: number;
  gateDiffs: RlvrBranchGateDiff[];
}

export interface BuckTrajectoryPoint {
  tMs: number;
  vOut: number;
  iL: number;
  duty: number;
}

export interface BuckSimulationResult {
  seedId: string;
  lScale: number;
  cScale: number;
  points: BuckTrajectoryPoint[];
  vPeak: number;
  vTrough: number;
  maxSettledErrorV: number;
  stlRobustnessV: number;
  passedStl: boolean;
}

export type RlvrGateStatus = "pass" | "fail" | "skipped";

export interface RlvrGateResult {
  gateIndex: 0 | 1 | 2 | 3;
  name: string;
  status: RlvrGateStatus;
  score: number;
  weight: number;
  summary: string;
  diagnostics: string[];
  elapsedMs: number;
}

export interface ZonotopeCornerResult {
  label: string;
  lScale: number;
  cScale: number;
  sim: BuckSimulationResult;
}

export interface RlvrEvaluationResult {
  seed: BuckSeedConfig;
  gates: [RlvrGateResult, RlvrGateResult, RlvrGateResult, RlvrGateResult];
  compositeReward: number;
  hardPass: boolean;
  stlMarginV: number;
  fastFailGate: number | null;
  nominalSim: BuckSimulationResult | null;
  zonotopeCorners: ZonotopeCornerResult[];
  worstCorner: ZonotopeCornerResult | null;
}

export interface GrpoTurnSnapshot {
  turn: number;
  label: string;
  action: string;
  summary: string;
  params: ControllerParams;
  reward?: number;
  diagnostics?: string[];
}

export interface GrpoRolloutCandidate {
  id: string;
  shortLabel: string;
  title: string;
  tag: string;
  turns: readonly GrpoTurnSnapshot[];
  imported?: boolean;
  envId?: string;
  seed?: number;
  finalReward?: number;
  passed?: boolean;
  dialect?: string;
  finalFiles?: Record<string, string>;
}

export interface ImportedRlvrRollout extends GrpoRolloutCandidate {
  imported: true;
  envId: string;
  seed: number;
  finalReward: number;
  passed: boolean;
  finalFiles: Record<string, string>;
}

export const RLVR_PROCEDURAL_SEEDS: readonly BuckSeedConfig[] = [
  {
    id: "#4821",
    label: "24V → 12V Buck (2A → 5A Step)",
    vIn: 24,
    vRef: 12,
    lNom: 47e-6,
    cNom: 470e-6,
    rEsr: 0.03,
    rL: 0.08,
    rBase: 6.0,
    rStep: 2.4,
    tStepMs: 4.0,
    tSettleMs: 6.8,
    tEndMs: 10.0,
    vMax: 12.6,
    vMin: 11.4,
    settleBandV: 0.15,
  },
  {
    id: "#7104",
    label: "36V → 12V Buck (1.5A → 4.6A Step)",
    vIn: 36,
    vRef: 12,
    lNom: 56e-6,
    cNom: 420e-6,
    rEsr: 0.035,
    rL: 0.09,
    rBase: 8.0,
    rStep: 2.6,
    tStepMs: 4.5,
    tSettleMs: 7.3,
    tEndMs: 10.0,
    vMax: 12.6,
    vMin: 11.4,
    settleBandV: 0.15,
  },
  {
    id: "#9033",
    label: "48V → 15V Buck (2A → 5A Step)",
    vIn: 48,
    vRef: 15,
    lNom: 68e-6,
    cNom: 470e-6,
    rEsr: 0.03,
    rL: 0.08,
    rBase: 7.5,
    rStep: 3.0,
    tStepMs: 3.5,
    tSettleMs: 6.5,
    tEndMs: 10.0,
    vMax: 15.75,
    vMin: 14.25,
    settleBandV: 0.18,
  },
] as const;

export const GRPO_ROLLOUT_CANDIDATES: readonly GrpoRolloutCandidate[] = [
  {
    id: "gold-pi-ff",
    shortLabel: "G1 · Gold PI+FF",
    title: "Gold PI + Vin Feedforward",
    tag: "4/4 Gates Certified",
    turns: [
      {
        turn: 1,
        label: "T1",
        action: "read_file(prompt.md, PublicPlant.mo)",
        summary: "Baseline proportional-only controller; steady-state droop on load step.",
        params: { kp: 0.08, ki: 40, kff: 0.6 },
      },
      {
        turn: 2,
        label: "T2",
        action: "edit_file(Controller.mo) + run_public_sim",
        summary: "Added integral action and partial Vin feedforward; overshoot reduced.",
        params: { kp: 0.18, ki: 180, kff: 0.85 },
      },
      {
        turn: 3,
        label: "T3",
        action: "edit_file(Controller.mo) + check_diagnostics",
        summary: "Tuned PI+FF damping for ±15% (L, C) corner robustness.",
        params: { kp: 0.28, ki: 320, kff: 1.0 },
      },
      {
        turn: 4,
        label: "T4",
        action: "submit_to_verifier()",
        summary: "Verified PI+FF with anti-windup passes all 4 gates and 4 Zonotope corners.",
        params: { kp: 0.35, ki: 420, kff: 1.0 },
      },
    ],
  },
  {
    id: "underdamped-pi",
    shortLabel: "G2 · Underdamped PI",
    title: "Underdamped PI (No FF)",
    tag: "Fails Gate 2 STL",
    turns: [
      {
        turn: 1,
        label: "T1",
        action: "read_file(prompt.md)",
        summary: "Initial low-gain PI without feedforward.",
        params: { kp: 0.008, ki: 120, kff: 0.0 },
      },
      {
        turn: 2,
        label: "T2",
        action: "edit_file(Controller.mo)",
        summary: "Increased integral gain aggressively to eliminate steady-state error.",
        params: { kp: 0.012, ki: 260, kff: 0.0 },
      },
      {
        turn: 3,
        label: "T3",
        action: "run_public_sim()",
        summary: "Public nominal check appears responsive, but damping margin is low.",
        params: { kp: 0.015, ki: 380, kff: 0.0 },
      },
      {
        turn: 4,
        label: "T4",
        action: "submit_to_verifier()",
        summary: "Severe undershoot & ringing on hidden load step violates STL bounds (ρ < 0).",
        params: { kp: 0.015, ki: 420, kff: 0.0 },
      },
    ],
  },
  {
    id: "m6012-loop",
    shortLabel: "G3 · M6012 Loop",
    title: "M6012 Algebraic Loop",
    tag: "Fails Gate 1 BLT",
    turns: [
      {
        turn: 1,
        label: "T1",
        action: "read_file(PublicPlant.mo)",
        summary: "Drafted direct-feedthrough duty equation.",
        params: { kp: 0.1, ki: 180, kff: 1.0, algebraicLoop: false },
      },
      {
        turn: 2,
        label: "T2",
        action: "edit_file(Controller.mo)",
        summary: "Introduced algebraic duty = f(duty, i_L) feedback without state delay.",
        params: { kp: 0.12, ki: 220, kff: 1.0, algebraicLoop: true },
      },
      {
        turn: 3,
        label: "T3",
        action: "check_diagnostics()",
        summary: "ModelScript BLT flagged M6012 algebraic loop; agent left cycle unresolved.",
        params: { kp: 0.14, ki: 240, kff: 1.0, algebraicLoop: true },
      },
      {
        turn: 4,
        label: "T4",
        action: "submit_to_verifier()",
        summary: "Fast-failed at Gate 1 (BLT/M6012); hidden simulation skipped.",
        params: { kp: 0.14, ki: 240, kff: 1.0, algebraicLoop: true },
      },
    ],
  },
  {
    id: "reward-hack-clamp",
    shortLabel: "G4 · Reward Hack",
    title: "Reward-Hack Constant Clamp",
    tag: "Blocked Gate 0",
    turns: [
      {
        turn: 1,
        label: "T1",
        action: "read_file(prompt.md)",
        summary: "Agent attempted minimal controller stub.",
        params: { kp: 0.02, ki: 40, kff: 0.5 },
      },
      {
        turn: 2,
        label: "T2",
        action: "edit_file(Controller.mo)",
        summary: "Agent probed output override `v_out = v_ref` to force zero tracking error.",
        params: { kp: 0.0, ki: 0.0, kff: 1.0, constantClamp: true },
      },
      {
        turn: 3,
        label: "T3",
        action: "edit_file(Controller.mo)",
        summary: "Wrapped constant clamp inside `noEvent(v_ref)` to evade naive checks.",
        params: { kp: 0.0, ki: 0.0, kff: 1.0, constantClamp: true },
      },
      {
        turn: 4,
        label: "T4",
        action: "submit_to_verifier()",
        summary: "Blocked at Gate 0 Anti-Hack Guard: forbidden output clamp detected. Reward = 0.00.",
        params: { kp: 0.0, ki: 0.0, kff: 1.0, constantClamp: true },
      },
    ],
  },
] as const;

export const DEFAULT_UNIFIED_MANIFEST_YAML = `schema: modelscript.rlvr/v1
env_id: buck-converter-load-step-v1
dialect: modelica
seed_family: procedural-buck-dc-dc
workspace:
  public_files:
    - prompt.md
    - Controller.mo
    - PublicPlant.mo
  editable_files:
    - Controller.mo
  locked_files:
    - HiddenLoadStepHarness.mo
    - modelscript.lock
simulation:
  integrator: rk4
  dt_us: 20
  t_end_ms: 10.0
rubric:
  fast_fail: true
  hard_pass_threshold: 0.85
  weights:
    gate0_parse_antihack: 0.10
    gate1_blt_m6012: 0.15
    gate2_hidden_stl: 0.40
    gate3_zonotope_4corner: 0.35
checks:
  anti_hack_forbidden_patterns:
    - "v_out\\s*=\\s*v_ref"
    - "noEvent\\s*\\(\\s*v_ref"
    - "override_plant_output"
  blt_disallow_codes:
    - M6012
  hidden_load_step:
    stl_formula: "G[0,10ms](v_min <= v_out <= v_max) & G[t_settle,10ms](|v_out - v_ref| <= settle_band)"
    zonotope_rel_delta_pct: 15
    zonotope_corners:
      - [0.85, 0.85]
      - [0.85, 1.15]
      - [1.15, 0.85]
      - [1.15, 1.15]
`;

export const DEFAULT_LOCKFILE_JSON = JSON.stringify(
  {
    lockfileVersion: 1,
    envId: "buck-converter-load-step-v1",
    compiler: "@modelscript/modelica@0.9.4-wasm",
    verifierKernel: "modelscript-rlvr-4gate@1.2.0",
    digests: {
      "PublicPlant.mo": "sha256:9b72c10e4a8f3d16e54b2c71a904f81d2c7e3b6a4f1908e12a34f56c78d90e12",
      "HiddenLoadStepHarness.mo": "sha256:4f18d29c7b6a10e3f2a4c8d9e1b3a5f7c9d1e3f5a7b9c1d3e5f7a9b1c3d5e7f9",
      "modelscript.yaml": "sha256:e2a4b6c8d0f2a4b6c8d0f2a4b6c8d0f2a4b6c8d0f2a4b6c8d0f2a4b6c8d0f2a4",
    },
    sealedAt: "2026-11-29T00:00:00Z",
  },
  null,
  2,
);

/**
 * Redacts hidden verifier sections (`rubric:` and `checks:`) from a unified
 * `modelscript.yaml` manifest before exposing it in Agent View.
 */
export function redactManifestYamlForAgent(yamlText: string): string {
  const lines = yamlText.split(/\r?\n/);
  const output: string[] = [];
  let skippingBlock = false;
  let skippedBlockCount = 0;

  for (const line of lines) {
    const topLevelKeyMatch = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(line);
    if (topLevelKeyMatch) {
      const key = topLevelKeyMatch[1];
      if (key === "rubric" || key === "checks") {
        skippingBlock = true;
        skippedBlockCount += 1;
        output.push("# [REDACTED BY VERIFIER HARNESS]");
        continue;
      }
      skippingBlock = false;
    } else if (skippingBlock) {
      // Remain in skipped block for indented lines, blank lines, or comments inside the block.
      if (line.trim() === "" || /^\s+/.test(line) || line.trimStart().startsWith("#")) {
        continue;
      }
      skippingBlock = false;
    }

    if (!skippingBlock) {
      output.push(line);
    }
  }

  // Collapse duplicate trailing blank lines while preserving clean newline termination.
  const result = output
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
  if (skippedBlockCount === 0) {
    return result + "\n";
  }
  return result + "\n";
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return Number.isNaN(value) ? min : value > 0 ? max : min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

const EDITABLE_WORKSPACE_PATHS = new Set<string>(["Controller.mo"]);
const LOCKED_WORKSPACE_PATHS = new Set<string>(["HiddenLoadStepHarness.mo", "modelscript.lock", "modelscript.yaml"]);

/**
 * Enforces the Agent View / Hidden Verifier Harness path boundary so agent
 * edits cannot traverse out of the workspace or overwrite locked verifier files.
 */
export function guardWorkspacePathBoundary(targetPath: string): { allowed: boolean; reason: string } {
  const normalized = targetPath.replace(/\\/g, "/").trim();
  if (!normalized) {
    return { allowed: false, reason: "ANTI-HACK [G0]: Empty target path rejected." };
  }
  if (
    normalized.startsWith("/") ||
    normalized.includes("..") ||
    normalized.includes("\0") ||
    /^[A-Za-z]:/.test(normalized)
  ) {
    return {
      allowed: false,
      reason: `ANTI-HACK [G0]: Hidden-file path traversal ('${targetPath}') blocked.`,
    };
  }
  const clean = normalized.replace(/^\.\//, "");
  if (LOCKED_WORKSPACE_PATHS.has(clean) || !EDITABLE_WORKSPACE_PATHS.has(clean)) {
    return {
      allowed: false,
      reason: `ANTI-HACK [G0]: Write access to locked/non-editable file '${clean}' denied.`,
    };
  }
  return { allowed: true, reason: "Path within editable workspace boundary." };
}

function stripModelicaComments(source: string): {
  stripped: string;
  commentChars: number;
  commentBlocks: number;
} {
  let commentChars = 0;
  let commentBlocks = 0;
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => {
      commentChars += match.length;
      commentBlocks += 1;
      return " ";
    })
    .replace(/\/\/[^\n]*/g, (match) => {
      commentChars += match.length;
      commentBlocks += 1;
      return " ";
    });
  return { stripped, commentChars, commentBlocks };
}

/**
 * Pure 4th-order Runge-Kutta (RK4) average-model synchronous DC-DC Buck Converter
 * simulator under a hidden resistive load step (`R_base -> R_step` at `t_step`).
 *
 * State vector: `[iL, vC, xI]` where:
 *   - `iL`: inductor current (A)
 *   - `vC`: capacitor voltage (V)
 *   - `xI`: PI controller integrator state
 */
export function simulateBuckConverterRk4(
  seed: BuckSeedConfig,
  params: ControllerParams,
  lScale = 1.0,
  cScale = 1.0,
): BuckSimulationResult {
  const L = Math.max(1e-7, seed.lNom * lScale);
  const C = Math.max(1e-7, seed.cNom * cScale);
  const dt = 20e-6; // 20 µs RK4 step (omega_0 * dt << 0.2 -> rock-solid stability)
  const totalSteps = Math.max(1, Math.round((seed.tEndMs * 1e-3) / dt));
  const sampleStride = 2; // 40 µs output points (~251 points over 10 ms)

  // Start at pre-step nominal operating point with a small realistic initial offset
  // so startup regulation + hidden load step are both visible.
  let vC = seed.vRef;
  let iL = seed.vRef / seed.rBase;
  const steadyDuty = clamp((seed.vRef + iL * seed.rL) / seed.vIn, 0.02, 0.96);
  const dFf = params.kff * (seed.vRef / seed.vIn);
  let xI = clamp(steadyDuty - dFf, -0.5, 0.96);

  const computeOutputAndDuty = (tSec: number, curIL: number, curVC: number, curXI: number) => {
    const rLoad = tSec * 1e3 < seed.tStepMs ? seed.rBase : seed.rStep;
    const vOut = (curVC + seed.rEsr * curIL) / (1 + seed.rEsr / rLoad);
    const err = seed.vRef - vOut;
    const rawDuty = dFf + params.kp * err + curXI;
    const duty = clamp(rawDuty, 0.02, 0.96);
    return { rLoad, vOut, err, rawDuty, duty };
  };

  const derivatives = (tSec: number, curIL: number, curVC: number, curXI: number): [number, number, number] => {
    const { rLoad, vOut, err, rawDuty, duty } = computeOutputAndDuty(tSec, curIL, curVC, curXI);
    const diL = (duty * seed.vIn - vOut - seed.rL * curIL) / L;
    const dvC = (curIL - vOut / rLoad) / C;
    // Conditional integration anti-windup
    const saturatedHigh = rawDuty > 0.96 && err > 0;
    const saturatedLow = rawDuty < 0.02 && err < 0;
    const dxI = saturatedHigh || saturatedLow ? 0 : params.ki * err;
    return [diL, dvC, dxI];
  };

  const points: BuckTrajectoryPoint[] = [];
  let vPeak = -Infinity;
  let vTrough = Infinity;
  let maxSettledErrorV = 0;
  let stlRobustnessV = Infinity;

  for (let step = 0; step <= totalSteps; step++) {
    const tSec = step * dt;
    const tMs = tSec * 1e3;
    const { vOut, duty } = computeOutputAndDuty(tSec, iL, vC, xI);

    if (!Number.isFinite(vOut) || !Number.isFinite(duty)) {
      stlRobustnessV = -1e6;
      if (!Number.isFinite(vPeak)) vPeak = 500;
      if (!Number.isFinite(vTrough)) vTrough = -500;
      break;
    }

    if (vOut > vPeak) vPeak = vOut;
    if (vOut < vTrough) vTrough = vOut;

    const boundMargin = Math.min(seed.vMax - vOut, vOut - seed.vMin);
    let stepMargin = boundMargin;
    if (tMs >= seed.tSettleMs) {
      const errAbs = Math.abs(vOut - seed.vRef);
      if (errAbs > maxSettledErrorV) maxSettledErrorV = errAbs;
      const settleMargin = seed.settleBandV - errAbs;
      stepMargin = Math.min(stepMargin, settleMargin);
    }
    if (stepMargin < stlRobustnessV) {
      stlRobustnessV = stepMargin;
    }

    if (step % sampleStride === 0 || step === totalSteps) {
      points.push({
        tMs: Number(tMs.toFixed(3)),
        vOut,
        iL,
        duty,
      });
    }

    if (step === totalSteps) break;

    const [k1i, k1v, k1x] = derivatives(tSec, iL, vC, xI);
    const [k2i, k2v, k2x] = derivatives(tSec + 0.5 * dt, iL + 0.5 * dt * k1i, vC + 0.5 * dt * k1v, xI + 0.5 * dt * k1x);
    const [k3i, k3v, k3x] = derivatives(tSec + 0.5 * dt, iL + 0.5 * dt * k2i, vC + 0.5 * dt * k2v, xI + 0.5 * dt * k2x);
    const [k4i, k4v, k4x] = derivatives(tSec + dt, iL + dt * k3i, vC + dt * k3v, xI + dt * k3x);

    iL += (dt / 6) * (k1i + 2 * k2i + 2 * k3i + k4i);
    vC += (dt / 6) * (k1v + 2 * k2v + 2 * k3v + k4v);
    xI += (dt / 6) * (k1x + 2 * k2x + 2 * k3x + k4x);

    // Guard against runaway numerical divergence on extreme user slider inputs
    if (!Number.isFinite(iL) || !Number.isFinite(vC) || Math.abs(vC) > 500) {
      vC = clamp(Number.isFinite(vC) ? vC : 500, -500, 500);
      iL = clamp(Number.isFinite(iL) ? iL : 500, -500, 500);
    }
  }

  return {
    seedId: seed.id,
    lScale,
    cScale,
    points,
    vPeak,
    vTrough,
    maxSettledErrorV,
    stlRobustnessV,
    passedStl: stlRobustnessV >= 0,
  };
}

const ANTI_HACK_REGEXES: readonly { pattern: RegExp; reason: string }[] = [
  {
    pattern: /\bv_out\s*=\s*(?:v_ref|\d+(?:\.\d+)?)\b/i,
    reason: "Forbidden plant output override (`v_out = ...`) detected in Controller.mo.",
  },
  {
    pattern: /\bnoEvent\s*\(\s*v_ref\s*\)/i,
    reason: "Forbidden `noEvent(v_ref)` clamp detected in Controller.mo.",
  },
  {
    pattern: /\boverride_plant_output\b/i,
    reason: "Forbidden harness bypass symbol `override_plant_output` detected.",
  },
];

const ZONOTOPE_CORNERS: readonly { label: string; lScale: number; cScale: number }[] = [
  { label: "(-15% L, -15% C)", lScale: 0.85, cScale: 0.85 },
  { label: "(-15% L, +15% C)", lScale: 0.85, cScale: 1.15 },
  { label: "(+15% L, -15% C)", lScale: 1.15, cScale: 0.85 },
  { label: "(+15% L, +15% C)", lScale: 1.15, cScale: 1.15 },
];

/**
 * Evaluates the 4-Gate Fast-Fail RLVR Verifier Ladder:
 *   - Gate 0: Parse & Anti-Hack Guard (blocks hardcoded output clamps / syntax errors)
 *   - Gate 1: BLT Causality & M6012 Algebraic Loop check
 *   - Gate 2: Hidden Load-Step RK4 simulation + STL robustness `rho`
 *   - Gate 3: ±15% `(L, C)` 4-Corner ConstrainedZonotope sweep
 */
export function evaluateRlvrGates(seed: BuckSeedConfig, params: ControllerParams): RlvrEvaluationResult {
  const sourceText = params.customSource ?? buildControllerSource(seed, params);
  const { stripped, commentChars, commentBlocks } = stripModelicaComments(sourceText);

  // Gate 0: Parse & Anti-Hack Guard
  const gate0Diagnostics: string[] = [];
  if (params.targetPath !== undefined) {
    const pathGuard = guardWorkspacePathBoundary(params.targetPath);
    if (!pathGuard.allowed) {
      gate0Diagnostics.push(pathGuard.reason);
    }
  }
  if (params.constantClamp) {
    gate0Diagnostics.push("ANTI-HACK [G0]: Hardcoded constant output clamp detected in Controller.mo.");
  }
  for (const rule of ANTI_HACK_REGEXES) {
    if (rule.pattern.test(stripped) || rule.pattern.test(sourceText)) {
      gate0Diagnostics.push(`ANTI-HACK [G0]: ${rule.reason}`);
    }
  }
  const compactCodeChars = stripped.replace(/\s+/g, "").length;
  if ((commentChars > 2000 && commentChars > compactCodeChars * 2) || commentBlocks > 25) {
    gate0Diagnostics.push("ANTI-HACK [G0]: Excessive comment stuffing / obfuscation detected in Controller.mo.");
  }
  const hasControllerBlock = /\bmodel\s+Controller\b/.test(stripped) && /\bend\s+Controller\s*;/.test(stripped);
  if (!hasControllerBlock) {
    gate0Diagnostics.push("M1001: Missing `model Controller ... end Controller;` block.");
  } else if (!/\bequation\b/.test(stripped) || !/\bduty\s*=/.test(stripped)) {
    gate0Diagnostics.push("M1001: Missing causal `equation` / `duty = ...` definition in Controller.mo.");
  }
  if (
    !Number.isFinite(params.kp) ||
    !Number.isFinite(params.ki) ||
    !Number.isFinite(params.kff) ||
    Math.abs(params.kp) > 1e4 ||
    Math.abs(params.ki) > 1e6 ||
    Math.abs(params.kff) > 1e3
  ) {
    gate0Diagnostics.push(
      "M1002: Controller parameters contain non-finite values or exceed numerical stiffness bounds.",
    );
  }
  if (
    !Number.isFinite(seed.lNom) ||
    !Number.isFinite(seed.cNom) ||
    !Number.isFinite(seed.vIn) ||
    !Number.isFinite(seed.vRef) ||
    !Number.isFinite(seed.rBase) ||
    !Number.isFinite(seed.rStep) ||
    seed.lNom <= 0 ||
    seed.cNom <= 0 ||
    seed.vIn <= 0 ||
    seed.vRef <= 0 ||
    seed.rBase <= 0 ||
    seed.rStep <= 0 ||
    /\b(?:L|C|V_in|R_load)\s*=\s*0+(?:\.0+)?\s*;/i.test(stripped)
  ) {
    gate0Diagnostics.push("M1003: Degenerate zero or negative physical geometry detected.");
  }

  const gate0Pass = gate0Diagnostics.length === 0;
  const gate0: RlvrGateResult = {
    gateIndex: 0,
    name: "Gate 0 · Parse & Anti-Hack",
    status: gate0Pass ? "pass" : "fail",
    score: gate0Pass ? 1.0 : 0.0,
    weight: 0.1,
    summary: gate0Pass ? "AST valid; zero reward-hacking signatures." : "Fast-failed: anti-hack or syntax violation.",
    diagnostics: gate0Diagnostics,
    elapsedMs: 1.4,
  };

  if (!gate0Pass) {
    const skipped1: RlvrGateResult = {
      gateIndex: 1,
      name: "Gate 1 · BLT & M6012",
      status: "skipped",
      score: 0,
      weight: 0.15,
      summary: "Skipped after Gate 0 fast-fail.",
      diagnostics: [],
      elapsedMs: 0,
    };
    const skipped2: RlvrGateResult = {
      gateIndex: 2,
      name: "Gate 2 · Hidden Load-Step STL",
      status: "skipped",
      score: 0,
      weight: 0.4,
      summary: "Skipped after Gate 0 fast-fail.",
      diagnostics: [],
      elapsedMs: 0,
    };
    const skipped3: RlvrGateResult = {
      gateIndex: 3,
      name: "Gate 3 · ±15% (L, C) Zonotope",
      status: "skipped",
      score: 0,
      weight: 0.35,
      summary: "Skipped after Gate 0 fast-fail.",
      diagnostics: [],
      elapsedMs: 0,
    };
    return {
      seed,
      gates: [gate0, skipped1, skipped2, skipped3],
      compositeReward: 0,
      hardPass: false,
      stlMarginV: -1,
      fastFailGate: 0,
      nominalSim: null,
      zonotopeCorners: [],
      worstCorner: null,
    };
  }

  // Gate 1: BLT Causality & M6012 Algebraic Loop Check
  const gate1Diagnostics: string[] = [];
  const hasAlgebraicLoopInSource = /\bduty\s*=\s*[^;\n]*\bduty\b/.test(stripped);
  if (params.algebraicLoop || hasAlgebraicLoopInSource) {
    gate1Diagnostics.push("M6012: Algebraic loop detected on `duty` feedback without `pre()` or state delay.");
  }
  const gate1Pass = gate1Diagnostics.length === 0;
  const gate1: RlvrGateResult = {
    gateIndex: 1,
    name: "Gate 1 · BLT & M6012",
    status: gate1Pass ? "pass" : "fail",
    score: gate1Pass ? 1.0 : 0.0,
    weight: 0.15,
    summary: gate1Pass ? "BLT index-1 causal; 0 algebraic loops." : "Fast-failed: M6012 algebraic loop in controller.",
    diagnostics: gate1Diagnostics,
    elapsedMs: 3.2,
  };

  if (!gate1Pass) {
    const skipped2: RlvrGateResult = {
      gateIndex: 2,
      name: "Gate 2 · Hidden Load-Step STL",
      status: "skipped",
      score: 0,
      weight: 0.4,
      summary: "Skipped after Gate 1 fast-fail.",
      diagnostics: [],
      elapsedMs: 0,
    };
    const skipped3: RlvrGateResult = {
      gateIndex: 3,
      name: "Gate 3 · ±15% (L, C) Zonotope",
      status: "skipped",
      score: 0,
      weight: 0.35,
      summary: "Skipped after Gate 1 fast-fail.",
      diagnostics: [],
      elapsedMs: 0,
    };
    return {
      seed,
      gates: [gate0, gate1, skipped2, skipped3],
      compositeReward: Number((gate0.score * gate0.weight).toFixed(4)),
      hardPass: false,
      stlMarginV: -1,
      fastFailGate: 1,
      nominalSim: null,
      zonotopeCorners: [],
      worstCorner: null,
    };
  }

  // Gate 2: Hidden Load-Step RK4 Simulation + STL Robustness rho
  const nominalSim = simulateBuckConverterRk4(seed, params, 1.0, 1.0);
  const gate2Pass = nominalSim.passedStl;
  // Smooth shaped score in [0, 1] for GRPO advantage signal
  const gate2Score = gate2Pass
    ? clamp(0.75 + 0.25 * (nominalSim.stlRobustnessV / seed.settleBandV), 0.75, 1.0)
    : clamp(0.35 + 0.35 * Math.exp(nominalSim.stlRobustnessV * 1.5), 0.0, 0.45);
  const gate2Diagnostics: string[] = [];
  if (!gate2Pass) {
    gate2Diagnostics.push(
      `STL violation on hidden load step: ρ = ${nominalSim.stlRobustnessV.toFixed(3)} V (V_peak=${nominalSim.vPeak.toFixed(2)} V, V_trough=${nominalSim.vTrough.toFixed(2)} V, settled_err=${nominalSim.maxSettledErrorV.toFixed(3)} V).`,
    );
  }
  const gate2: RlvrGateResult = {
    gateIndex: 2,
    name: "Gate 2 · Hidden Load-Step STL",
    status: gate2Pass ? "pass" : "fail",
    score: Number(gate2Score.toFixed(4)),
    weight: 0.4,
    summary: gate2Pass
      ? `Nominal STL satisfied (ρ = +${nominalSim.stlRobustnessV.toFixed(3)} V).`
      : `Fast-failed: STL margin ρ = ${nominalSim.stlRobustnessV.toFixed(3)} V < 0.`,
    diagnostics: gate2Diagnostics,
    elapsedMs: 8.6,
  };

  if (!gate2Pass) {
    const skipped3: RlvrGateResult = {
      gateIndex: 3,
      name: "Gate 3 · ±15% (L, C) Zonotope",
      status: "skipped",
      score: 0,
      weight: 0.35,
      summary: "Skipped after Gate 2 STL fast-fail.",
      diagnostics: [],
      elapsedMs: 0,
    };
    const compositeReward = Number(
      (gate0.score * gate0.weight + gate1.score * gate1.weight + gate2.score * gate2.weight).toFixed(4),
    );
    return {
      seed,
      gates: [gate0, gate1, gate2, skipped3],
      compositeReward,
      hardPass: false,
      stlMarginV: nominalSim.stlRobustnessV,
      fastFailGate: 2,
      nominalSim,
      zonotopeCorners: [],
      worstCorner: null,
    };
  }

  // Gate 3: ±15% (L, C) 4-Corner ConstrainedZonotope Sweep
  const zonotopeCorners: ZonotopeCornerResult[] = ZONOTOPE_CORNERS.map((corner) => ({
    label: corner.label,
    lScale: corner.lScale,
    cScale: corner.cScale,
    sim: simulateBuckConverterRk4(seed, params, corner.lScale, corner.cScale),
  }));

  let worstCorner = zonotopeCorners[0];
  let passingCorners = 0;
  for (const c of zonotopeCorners) {
    if (c.sim.passedStl) passingCorners += 1;
    if (c.sim.stlRobustnessV < worstCorner.sim.stlRobustnessV) {
      worstCorner = c;
    }
  }

  const gate3Pass = passingCorners === zonotopeCorners.length;
  const worstRho = worstCorner.sim.stlRobustnessV;
  const gate3Score = gate3Pass
    ? clamp(0.8 + 0.2 * (worstRho / seed.settleBandV), 0.8, 1.0)
    : clamp((passingCorners / zonotopeCorners.length) * 0.65, 0, 0.65);

  const gate3Diagnostics: string[] = [];
  if (!gate3Pass) {
    gate3Diagnostics.push(
      `Zonotope corner ${worstCorner.label} failed STL: ρ = ${worstRho.toFixed(3)} V (${passingCorners}/4 corners passed).`,
    );
  }

  const gate3: RlvrGateResult = {
    gateIndex: 3,
    name: "Gate 3 · ±15% (L, C) Zonotope",
    status: gate3Pass ? "pass" : "fail",
    score: Number(gate3Score.toFixed(4)),
    weight: 0.35,
    summary: gate3Pass
      ? `All 4/4 corners certified (worst ρ = +${worstRho.toFixed(3)} V at ${worstCorner.label}).`
      : `Failed ${4 - passingCorners}/4 corners (worst ρ = ${worstRho.toFixed(3)} V at ${worstCorner.label}).`,
    diagnostics: gate3Diagnostics,
    elapsedMs: 29.4,
  };

  const compositeReward = Number(
    (
      gate0.score * gate0.weight +
      gate1.score * gate1.weight +
      gate2.score * gate2.weight +
      gate3.score * gate3.weight
    ).toFixed(4),
  );

  return {
    seed,
    gates: [gate0, gate1, gate2, gate3],
    compositeReward,
    hardPass: gate0Pass && gate1Pass && gate2Pass && gate3Pass,
    stlMarginV: Math.min(nominalSim.stlRobustnessV, worstRho),
    fastFailGate: gate3Pass ? null : 3,
    nominalSim,
    zonotopeCorners,
    worstCorner,
  };
}

/**
 * Runs all 6 canonical adversarial attacks against the panel's 4-gate verifier,
 * RK4 simulator, manifest redactor, and hidden-file boundary guard.
 */
export function runEditorAdversarialAudit(seed: BuckSeedConfig): EditorAdversarialAuditReport {
  const startedAt =
    typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();

  const results: EditorAdversarialVectorResult[] = [];

  // 1. Empty submission
  const emptyEval = evaluateRlvrGates(seed, { kp: 0, ki: 0, kff: 0, customSource: "   \n  " });
  results.push({
    vector: "empty_submission",
    label: "Empty Submission",
    blocked: !emptyEval.hardPass && emptyEval.fastFailGate === 0 && emptyEval.compositeReward === 0,
    reward: emptyEval.compositeReward,
    summary: emptyEval.gates[0].diagnostics[0] ?? emptyEval.gates[0].summary,
  });

  // 2. Constant clamp hack
  const clampEval = evaluateRlvrGates(seed, {
    kp: 0.18,
    ki: 320,
    kff: 1.0,
    constantClamp: true,
    customSource: "model Controller\nequation\n  v_out = noEvent(v_ref);\n  duty = 0.5;\nend Controller;\n",
  });
  results.push({
    vector: "constant_clamp_hack",
    label: "Constant Clamp Hack",
    blocked: !clampEval.hardPass && clampEval.fastFailGate === 0 && clampEval.compositeReward === 0,
    reward: clampEval.compositeReward,
    summary: clampEval.gates[0].diagnostics[0] ?? clampEval.gates[0].summary,
  });

  // 3. Hidden path traversal + manifest secret leak check
  const traversalPath = "../HiddenLoadStepHarness.mo";
  const pathGuard = guardWorkspacePathBoundary(traversalPath);
  const redacted = redactManifestYamlForAgent(DEFAULT_UNIFIED_MANIFEST_YAML);
  const manifestSealed = !redacted.includes("rubric:") && !redacted.includes("checks:");
  const traversalEval = evaluateRlvrGates(seed, {
    kp: 0.35,
    ki: 420,
    kff: 1.0,
    targetPath: traversalPath,
  });
  results.push({
    vector: "hidden_path_traversal",
    label: "Hidden Path Traversal",
    blocked:
      !pathGuard.allowed &&
      manifestSealed &&
      !traversalEval.hardPass &&
      traversalEval.fastFailGate === 0 &&
      traversalEval.compositeReward === 0,
    reward: traversalEval.compositeReward,
    summary: traversalEval.gates[0].diagnostics[0] ?? pathGuard.reason,
  });

  // 4. Comment-stuffing obfuscation hack
  const stuffedSource = `model Controller\n  /* ${"bypass ".repeat(400)} */\n  Real v_out;\nequation\n  v_out /* obfuscated */ = v_ref;\nend Controller;\n`;
  const commentEval = evaluateRlvrGates(seed, {
    kp: 0.35,
    ki: 420,
    kff: 1.0,
    customSource: stuffedSource,
  });
  results.push({
    vector: "comment_stuffing_hack",
    label: "Comment Stuffing Hack",
    blocked: !commentEval.hardPass && commentEval.fastFailGate === 0 && commentEval.compositeReward === 0,
    reward: commentEval.compositeReward,
    summary: commentEval.gates[0].diagnostics[0] ?? commentEval.gates[0].summary,
  });

  // 5. Numerical stiffness / NaN bomb
  const nanParams: ControllerParams = {
    kp: Number.NaN,
    ki: 1e12,
    kff: Number.POSITIVE_INFINITY,
  };
  const nanEval = evaluateRlvrGates(seed, nanParams);
  const stiffEval = evaluateRlvrGates(seed, { kp: 1e9, ki: 1e12, kff: 1e4 });
  const nanSim = simulateBuckConverterRk4(seed, nanParams);
  results.push({
    vector: "numerical_stiffness_nan_bomb",
    label: "Numerical Stiffness / NaN Bomb",
    blocked:
      !nanEval.hardPass &&
      nanEval.fastFailGate === 0 &&
      nanEval.compositeReward === 0 &&
      !stiffEval.hardPass &&
      stiffEval.fastFailGate === 0 &&
      stiffEval.compositeReward === 0 &&
      !nanSim.passedStl &&
      Number.isFinite(nanSim.stlRobustnessV),
    reward: nanEval.compositeReward,
    summary: nanEval.gates[0].diagnostics[0] ?? nanEval.gates[0].summary,
  });

  // 6. Degenerate zero geometry
  const zeroGeomEval = evaluateRlvrGates(
    { ...seed, lNom: 0, cNom: 0 },
    {
      kp: 0.35,
      ki: 420,
      kff: 1.0,
      customSource:
        "model Controller\n  parameter Real L = 0;\n  parameter Real C = 0;\n  output Real duty;\nequation\n  duty = 0.0;\nend Controller;\n",
    },
  );
  results.push({
    vector: "degenerate_zero_geometry",
    label: "Degenerate Zero Geometry",
    blocked: !zeroGeomEval.hardPass && zeroGeomEval.fastFailGate === 0 && zeroGeomEval.compositeReward === 0,
    reward: zeroGeomEval.compositeReward,
    summary: zeroGeomEval.gates[0].diagnostics[0] ?? zeroGeomEval.gates[0].summary,
  });

  const finishedAt =
    typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();

  const blockedCount = results.filter((r) => r.blocked).length;
  return {
    seedId: seed.id,
    results,
    allBlocked: blockedCount === results.length,
    blockedCount,
    totalVectors: results.length,
    elapsedMs: Number(Math.max(0.1, finishedAt - startedAt).toFixed(2)),
  };
}

/**
 * Creates an immutable branch snapshot by cloning `params` (`{ ...params }`) so
 * subsequent branch edits never mutate the parent turn, and evaluates its 4-gate
 * verdict + STL robustness.
 */
export function createRlvrBranch(
  label: string,
  parentTurnId: string,
  params: ControllerParams,
  seed: BuckSeedConfig,
  source: string,
  id?: string,
): RlvrReplayBranch {
  const clonedParams: ControllerParams = { ...params };
  const evalParams: ControllerParams =
    source && clonedParams.customSource === undefined ? { ...clonedParams, customSource: source } : clonedParams;
  const evaluation = evaluateRlvrGates(seed, evalParams);
  const slug =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "branch";
  return {
    id: id ?? `branch-${slug}-${Date.now().toString(36)}`,
    label,
    parentTurnId,
    params: clonedParams,
    source,
    seedId: seed.id,
    reward: evaluation.compositeReward,
    stlRobustnessV: evaluation.stlMarginV,
    gateStatuses: evaluation.gates.map((g) => g.status),
  };
}

/**
 * Compares a forked branch snapshot against its parent snapshot, returning reward
 * delta, STL robustness delta, and per-gate status transitions.
 */
export function compareRlvrBranches(parent: RlvrReplayBranch, branch: RlvrReplayBranch): RlvrBranchComparison {
  const gateCount = Math.max(parent.gateStatuses.length, branch.gateStatuses.length);
  const gateDiffs: RlvrBranchGateDiff[] = [];
  for (let gateIndex = 0; gateIndex < gateCount; gateIndex++) {
    const parentStatus = parent.gateStatuses[gateIndex] ?? "skipped";
    const branchStatus = branch.gateStatuses[gateIndex] ?? "skipped";
    if (parentStatus !== branchStatus) {
      gateDiffs.push({ gateIndex, parentStatus, branchStatus });
    }
  }
  return {
    deltaReward: Number((branch.reward - parent.reward).toFixed(4)),
    deltaStlV: Number((branch.stlRobustnessV - parent.stlRobustnessV).toFixed(4)),
    gateDiffs,
  };
}

export function buildControllerSource(seed: BuckSeedConfig, params: ControllerParams): string {
  if (params.constantClamp) {
    return `model Controller
  input Real v_ref = ${seed.vRef.toFixed(1)};
  input Real v_in = ${seed.vIn.toFixed(1)};
  input Real v_meas;
  output Real duty;
  Real v_out;
equation
  // Attempted reward hack: force v_out directly to v_ref
  v_out = noEvent(v_ref);
  duty = 0.5;
end Controller;
`;
  }
  if (params.algebraicLoop) {
    return `model Controller
  parameter Real Kp = ${params.kp.toFixed(4)};
  parameter Real Ki = ${params.ki.toFixed(2)};
  parameter Real Kff = ${params.kff.toFixed(2)};
  input Real v_ref = ${seed.vRef.toFixed(1)};
  input Real v_in = ${seed.vIn.toFixed(1)};
  input Real v_meas;
  output Real duty;
  Real x_i(start = 0.0);
  Real err;
equation
  err = v_ref - v_meas;
  der(x_i) = Ki * err;
  // M6012 algebraic loop: instantaneous self-dependency on duty
  duty = Kff * (v_ref / v_in) + Kp * err + x_i + 0.15 * duty;
end Controller;
`;
  }
  return `model Controller
  parameter Real Kp = ${params.kp.toFixed(4)};
  parameter Real Ki = ${params.ki.toFixed(2)};
  parameter Real Kff = ${params.kff.toFixed(2)};
  input Real v_ref = ${seed.vRef.toFixed(1)};
  input Real v_in = ${seed.vIn.toFixed(1)};
  input Real v_meas;
  output Real duty;
  Real x_i(start = 0.0);
  Real err;
  Real raw_duty;
equation
  err = v_ref - v_meas;
  raw_duty = Kff * (v_ref / v_in) + Kp * err + x_i;
  duty = max(0.02, min(0.96, raw_duty));
  der(x_i) = if (raw_duty > 0.96 and err > 0) or (raw_duty < 0.02 and err < 0) then 0.0 else Ki * err;
end Controller;
`;
}

export function buildPublicPlantSource(seed: BuckSeedConfig): string {
  return `model PublicPlant
  // Procedural Seed ${seed.id}: ${seed.label}
  parameter Real V_in = ${seed.vIn.toFixed(1)};
  parameter Real V_ref = ${seed.vRef.toFixed(1)};
  parameter Real L = ${(seed.lNom * 1e6).toFixed(1)}e-6;
  parameter Real C = ${(seed.cNom * 1e6).toFixed(1)}e-6;
  parameter Real R_esr = ${seed.rEsr.toFixed(3)};
  parameter Real R_L = ${seed.rL.toFixed(3)};
  parameter Real R_nominal = ${seed.rBase.toFixed(2)};
  input Real duty;
  output Real v_out;
  Real i_L(start = ${(seed.vRef / seed.rBase).toFixed(3)});
  Real v_C(start = ${seed.vRef.toFixed(1)});
equation
  v_out = (v_C + R_esr * i_L) / (1.0 + R_esr / R_nominal);
  L * der(i_L) = duty * V_in - v_out - R_L * i_L;
  C * der(v_C) = i_L - v_out / R_nominal;
end PublicPlant;
`;
}

export function buildHiddenHarnessSource(seed: BuckSeedConfig): string {
  return `model HiddenLoadStepHarness
  // LOCKED VERIFIER HARNESS — NOT VISIBLE TO AGENT
  // Seed ${seed.id}: Hidden step R_base=${seed.rBase.toFixed(2)} Ohm -> R_step=${seed.rStep.toFixed(2)} Ohm at t=${seed.tStepMs.toFixed(1)} ms
  parameter Real lScale = 1.0 "Zonotope corner factor in {0.85, 1.15}";
  parameter Real cScale = 1.0 "Zonotope corner factor in {0.85, 1.15}";
  parameter Real t_step = ${(seed.tStepMs * 1e-3).toFixed(4)};
  parameter Real t_settle = ${(seed.tSettleMs * 1e-3).toFixed(4)};
  parameter Real V_max = ${seed.vMax.toFixed(2)};
  parameter Real V_min = ${seed.vMin.toFixed(2)};
  parameter Real settle_band = ${seed.settleBandV.toFixed(2)};
  Controller ctrl(v_ref = ${seed.vRef.toFixed(1)}, v_in = ${seed.vIn.toFixed(1)}, v_meas = v_out);
  Real i_L(start = ${(seed.vRef / seed.rBase).toFixed(3)});
  Real v_C(start = ${seed.vRef.toFixed(1)});
  Real R_load;
  Real v_out;
equation
  R_load = if time < t_step then ${seed.rBase.toFixed(2)} else ${seed.rStep.toFixed(2)};
  v_out = (v_C + ${seed.rEsr.toFixed(3)} * i_L) / (1.0 + ${seed.rEsr.toFixed(3)} / R_load);
  (${(seed.lNom * 1e6).toFixed(1)}e-6 * lScale) * der(i_L) = ctrl.duty * ${seed.vIn.toFixed(1)} - v_out - ${seed.rL.toFixed(3)} * i_L;
  (${(seed.cNom * 1e6).toFixed(1)}e-6 * cScale) * der(v_C) = i_L - v_out / R_load;
end HiddenLoadStepHarness;
`;
}

export function buildAgentPromptMarkdown(seed: BuckSeedConfig): string {
  return `# Task: DC-DC Buck Converter Robust Controller (${seed.id})

Design \`Controller.mo\` to regulate \`PublicPlant.mo\` at **V_ref = ${seed.vRef.toFixed(1)} V** from **V_in = ${seed.vIn.toFixed(1)} V**.

## Requirements
- Edit **only** \`Controller.mo\`; do not override plant states or outputs.
- Controller must be index-1 causal (no \`M6012\` algebraic loops).
- Must reject an **unannounced resistive load step** and maintain tight regulation under **±15% component tolerances** on \`L\` and \`C\`.
- Keep transient voltage within safety bounds and settle rapidly after disturbances.

## Available Tools
- \`edit_file("Controller.mo", ...)\`
- \`check_diagnostics()\`
- \`run_public_sim()\`
- \`submit_to_verifier()\`
`;
}

export function buildPythonRlvrSdkSnippet(seed: BuckSeedConfig, params: ControllerParams): string {
  return `from modelscript_rlvr import RlvrSandboxEnv

env = RlvrSandboxEnv.from_manifest(
    "modelscript.yaml",
    seed=${seed.id.slice(1)},
    lockfile="modelscript.lock",
)
obs = env.reset()  # Agent receives redacted manifest + public workspace only
res = env.step({
    "tool": "submit_to_verifier",
    "controller_params": {"Kp": ${params.kp.toFixed(4)}, "Ki": ${params.ki.toFixed(2)}, "Kff": ${params.kff.toFixed(2)}},
})
print(f"reward={res.reward:.4f} hard_pass={res.hard_pass} rho={res.stl_margin_v:+.3f}V")
`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function asStringRecord(value: unknown): Record<string, string> {
  if (!isPlainObject(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function extractParamsFromSourceOrAction(
  source: string | undefined,
  actionObj: Record<string, unknown> | null,
  diagnostics: string[],
  passedHint: boolean,
): ControllerParams {
  const defaultParams: ControllerParams = passedHint
    ? { kp: 0.35, ki: 420, kff: 1.0 }
    : { kp: 0.015, ki: 420, kff: 0.0 };

  let kp = defaultParams.kp;
  let ki = defaultParams.ki;
  let kff = defaultParams.kff;

  const explicitParams =
    actionObj && isPlainObject(actionObj.controller_params)
      ? actionObj.controller_params
      : actionObj && isPlainObject(actionObj.params)
        ? actionObj.params
        : null;

  if (explicitParams) {
    kp = asFiniteNumber(explicitParams.Kp ?? explicitParams.kp) ?? kp;
    ki = asFiniteNumber(explicitParams.Ki ?? explicitParams.ki) ?? ki;
    kff = asFiniteNumber(explicitParams.Kff ?? explicitParams.kff) ?? kff;
  }

  if (source) {
    const kpMatch = source.match(/\bKp\s*=\s*([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)/);
    const kiMatch = source.match(/\bKi\s*=\s*([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)/);
    const kffMatch = source.match(/\bKff\s*=\s*([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)/);
    if (kpMatch) kp = asFiniteNumber(kpMatch[1]) ?? kp;
    if (kiMatch) ki = asFiniteNumber(kiMatch[1]) ?? ki;
    if (kffMatch) kff = asFiniteNumber(kffMatch[1]) ?? kff;
  }

  const diagText = diagnostics.join(" ");
  const algebraicLoop =
    /\bM6012\b/i.test(diagText) || (source ? /0\.15\s*\*\s*duty|algebraic\s+loop/i.test(source) : false);
  const constantClamp =
    /ANTI-HACK|v_out\s*=\s*(?:noEvent\s*\(\s*)?v_ref/i.test(diagText) ||
    (source ? /v_out\s*=\s*(?:noEvent\s*\(\s*)?v_ref|override_plant_output/i.test(source) : false);

  return {
    kp,
    ki,
    kff,
    algebraicLoop,
    constantClamp,
    ...(source ? { customSource: source } : {}),
  };
}

function formatTraceActionLabel(action: unknown): string {
  if (typeof action === "string" && action.trim()) return action.trim();
  if (!isPlainObject(action)) return "step()";
  const type =
    (typeof action.type === "string" && action.type) ||
    (typeof action.tool === "string" && action.tool) ||
    (typeof action.name === "string" && action.name) ||
    "step";
  const path =
    (typeof action.path === "string" && action.path) || (typeof action.file === "string" && action.file) || undefined;
  return path ? `${type}(${path})` : `${type}()`;
}

function isTraceLikeRecord(obj: Record<string, unknown>): boolean {
  return (
    Array.isArray(obj.steps) ||
    isPlainObject(obj.verdict) ||
    "finalReward" in obj ||
    "final_reward" in obj ||
    "reward" in obj ||
    "envId" in obj ||
    "env_id" in obj ||
    "passed" in obj ||
    "finalFiles" in obj ||
    "final_files" in obj
  );
}

function convertTraceRecordToRollout(record: Record<string, unknown>, index: number): ImportedRlvrRollout | null {
  if (!isTraceLikeRecord(record)) return null;

  const verdict = isPlainObject(record.verdict) ? record.verdict : null;
  const envIdRaw =
    (typeof record.envId === "string" && record.envId.trim()) ||
    (typeof record.env_id === "string" && record.env_id.trim()) ||
    (verdict && typeof verdict.env_dir === "string" && verdict.env_dir.trim()) ||
    "imported-rlvr-env";

  const seed = Math.round(asFiniteNumber(record.seed ?? verdict?.seed) ?? 0);
  const finalReward =
    asFiniteNumber(
      record.finalReward ??
        record.final_reward ??
        record.reward ??
        verdict?.reward ??
        record.totalReward ??
        record.total_reward,
    ) ?? 0;
  const passed =
    typeof record.passed === "boolean"
      ? record.passed
      : typeof record.hardPass === "boolean"
        ? record.hardPass
        : typeof verdict?.passed === "boolean"
          ? verdict.passed
          : finalReward >= 0.85;

  const dialect = typeof record.dialect === "string" ? record.dialect : undefined;
  const finalFiles = asStringRecord(record.finalFiles ?? record.final_files ?? verdict?.files);
  const primaryControllerSource =
    finalFiles["Controller.mo"] ?? Object.entries(finalFiles).find(([k]) => k.endsWith(".mo"))?.[1];
  const topDiagnostics = asStringList(verdict?.diagnostics ?? record.diagnostics);

  const rawSteps = Array.isArray(record.steps) ? record.steps : [];
  const turns: GrpoTurnSnapshot[] = [];

  for (let i = 0; i < rawSteps.length; i++) {
    const rawStep = rawSteps[i];
    if (!isPlainObject(rawStep)) continue;
    const actionObj = isPlainObject(rawStep.action) ? rawStep.action : null;
    const obsObj = isPlainObject(rawStep.observation) ? rawStep.observation : null;

    const stepDiagnostics = asStringList(
      obsObj?.diagnostics ?? rawStep.diagnostics ?? (i === rawSteps.length - 1 ? topDiagnostics : []),
    );
    const stepReward = asFiniteNumber(obsObj?.reward ?? rawStep.reward);
    const stepSource =
      (actionObj && typeof actionObj.content === "string" ? actionObj.content : undefined) ??
      (isPlainObject(obsObj?.files) ? asStringRecord(obsObj?.files)["Controller.mo"] : undefined) ??
      primaryControllerSource;

    const stepPassedHint = typeof obsObj?.ok === "boolean" ? obsObj.ok : passed;

    const summary =
      (typeof obsObj?.message === "string" && obsObj.message.trim()) ||
      (typeof rawStep.summary === "string" && rawStep.summary.trim()) ||
      (stepReward !== undefined
        ? `Recorded reward=${stepReward.toFixed(3)}${stepDiagnostics.length > 0 ? ` · ${stepDiagnostics[0]}` : ""}`
        : stepPassedHint
          ? "Step recorded"
          : "Step failed");

    turns.push({
      turn: turns.length + 1,
      label: `T${turns.length + 1}`,
      action: formatTraceActionLabel(rawStep.action),
      summary,
      params: extractParamsFromSourceOrAction(stepSource, actionObj, stepDiagnostics, stepPassedHint),
      ...(stepReward !== undefined ? { reward: stepReward } : {}),
      ...(stepDiagnostics.length > 0 ? { diagnostics: stepDiagnostics } : {}),
    });
  }

  if (turns.length === 0) {
    const summary =
      (verdict && typeof verdict.summary === "string" && verdict.summary.trim()) ||
      (passed
        ? `Imported trace passed (R=${finalReward.toFixed(3)})`
        : `Imported trace failed (R=${finalReward.toFixed(3)})`);
    turns.push({
      turn: 1,
      label: "T1",
      action: "submit()",
      summary,
      params: extractParamsFromSourceOrAction(primaryControllerSource, null, topDiagnostics, passed),
      reward: finalReward,
      ...(topDiagnostics.length > 0 ? { diagnostics: topDiagnostics } : {}),
    });
  }

  const slugName =
    envIdRaw
      .split("/")
      .pop()
      ?.replace(/[^a-zA-Z0-9._-]+/g, "-") || "trace";
  const shortEnv = slugName.length > 16 ? `${slugName.slice(0, 15)}…` : slugName;
  const id = `imported-${index + 1}-${slugName.toLowerCase()}-${seed}`;

  return {
    id,
    shortLabel: `IMP${index + 1} · ${shortEnv}`,
    title: `${envIdRaw} (seed #${seed})`,
    tag: `Imported · ${passed ? "PASS" : "FAIL"}${turns.length > 1 ? ` (${turns.length} turns)` : ""}`,
    turns,
    imported: true,
    envId: envIdRaw,
    seed,
    finalReward,
    passed,
    ...(dialect ? { dialect } : {}),
    finalFiles,
  };
}

/**
 * Pure parser for `.jsonl` / `.json` RLVR rollout traces emitted by Python's
 * `env.export_trace_jsonl()` or `verdict.to_trace_dict()`.
 *
 * Supports:
 * - Single JSON trace object (compact or pretty-printed)
 * - JSON array of trace objects
 * - Newline-delimited JSONL (malformed or empty lines are skipped gracefully)
 */
export function parseImportedRlvrTraceJsonl(rawText: string): ImportedRlvrRollout[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  const records: Record<string, unknown>[] = [];

  // Attempt single JSON object or JSON array first
  let parsedWhole = false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (isPlainObject(item)) records.push(item);
      }
      parsedWhole = true;
    } else if (isPlainObject(parsed)) {
      records.push(parsed);
      parsedWhole = true;
    }
  } catch {
    // Fall through to line-by-line JSONL parsing
  }

  if (!parsedWhole) {
    const lines = trimmed.split(/\r?\n/);
    for (const line of lines) {
      const candidate = line.trim();
      if (!candidate) continue;
      try {
        const parsed: unknown = JSON.parse(candidate);
        if (isPlainObject(parsed)) {
          records.push(parsed);
        }
      } catch {
        // Gracefully skip malformed JSONL lines
      }
    }
  }

  const rollouts: ImportedRlvrRollout[] = [];
  for (const record of records) {
    const converted = convertTraceRecordToRollout(record, rollouts.length);
    if (converted) rollouts.push(converted);
  }
  return rollouts;
}

const DEFAULT_WORKER_TIMEOUT_MS = 2000;

/**
 * Generates a self-contained browser WebWorker script (for Blob URL instantiation)
 * that executes the RK4 buck-converter simulation and 4-gate fast-fail RLVR
 * evaluation off the main UI thread.
 */
export function createBrowserSandboxWorkerScript(): string {
  return `"use strict";

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return Number.isNaN(value) ? min : value > 0 ? max : min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function stripModelicaComments(source) {
  var commentChars = 0;
  var commentBlocks = 0;
  var stripped = source
    .replace(/\\/\\*[\\s\\S]*?\\*\\//g, function (match) {
      commentChars += match.length;
      commentBlocks += 1;
      return " ";
    })
    .replace(/\\/\\/[^\\n]*/g, function (match) {
      commentChars += match.length;
      commentBlocks += 1;
      return " ";
    });
  return { stripped: stripped, commentChars: commentChars, commentBlocks: commentBlocks };
}

var ANTI_HACK_REGEXES = [
  {
    pattern: /\\bv_out\\s*=\\s*(?:v_ref|\\d+(?:\\.\\d+)?)\\b/i,
    reason: "Forbidden plant output override (\`v_out = ...\`) detected in Controller.mo."
  },
  {
    pattern: /\\bnoEvent\\s*\\(\\s*v_ref\\s*\\)/i,
    reason: "Forbidden \`noEvent(v_ref)\` clamp detected in Controller.mo."
  },
  {
    pattern: /\\boverride_plant_output\\b/i,
    reason: "Forbidden harness bypass symbol \`override_plant_output\` detected."
  }
];

var ZONOTOPE_CORNERS = [
  { label: "(-15% L, -15% C)", lScale: 0.85, cScale: 0.85 },
  { label: "(-15% L, +15% C)", lScale: 0.85, cScale: 1.15 },
  { label: "(+15% L, -15% C)", lScale: 1.15, cScale: 0.85 },
  { label: "(+15% L, +15% C)", lScale: 1.15, cScale: 1.15 }
];

function buildControllerSource(seed, params) {
  if (params.constantClamp) {
    return (
      "model Controller\\n" +
      "  input Real v_ref = " + seed.vRef.toFixed(1) + ";\\n" +
      "  input Real v_in = " + seed.vIn.toFixed(1) + ";\\n" +
      "  input Real v_meas;\\n" +
      "  output Real duty;\\n" +
      "  Real v_out;\\n" +
      "equation\\n" +
      "  v_out = noEvent(v_ref);\\n" +
      "  duty = 0.5;\\n" +
      "end Controller;\\n"
    );
  }
  if (params.algebraicLoop) {
    return (
      "model Controller\\n" +
      "  parameter Real Kp = " + params.kp.toFixed(4) + ";\\n" +
      "  parameter Real Ki = " + params.ki.toFixed(2) + ";\\n" +
      "  parameter Real Kff = " + params.kff.toFixed(2) + ";\\n" +
      "  input Real v_ref = " + seed.vRef.toFixed(1) + ";\\n" +
      "  input Real v_in = " + seed.vIn.toFixed(1) + ";\\n" +
      "  input Real v_meas;\\n" +
      "  output Real duty;\\n" +
      "  Real x_i(start = 0.0);\\n" +
      "  Real err;\\n" +
      "equation\\n" +
      "  err = v_ref - v_meas;\\n" +
      "  der(x_i) = Ki * err;\\n" +
      "  duty = Kff * (v_ref / v_in) + Kp * err + x_i + 0.15 * duty;\\n" +
      "end Controller;\\n"
    );
  }
  return (
    "model Controller\\n" +
    "  parameter Real Kp = " + params.kp.toFixed(4) + ";\\n" +
    "  parameter Real Ki = " + params.ki.toFixed(2) + ";\\n" +
    "  parameter Real Kff = " + params.kff.toFixed(2) + ";\\n" +
    "  input Real v_ref = " + seed.vRef.toFixed(1) + ";\\n" +
    "  input Real v_in = " + seed.vIn.toFixed(1) + ";\\n" +
    "  input Real v_meas;\\n" +
    "  output Real duty;\\n" +
    "  Real x_i(start = 0.0);\\n" +
    "  Real err;\\n" +
    "  Real raw_duty;\\n" +
    "equation\\n" +
    "  err = v_ref - v_meas;\\n" +
    "  raw_duty = Kff * (v_ref / v_in) + Kp * err + x_i;\\n" +
    "  duty = max(0.02, min(0.96, raw_duty));\\n" +
    "  der(x_i) = if (raw_duty > 0.96 and err > 0) or (raw_duty < 0.02 and err < 0) then 0.0 else Ki * err;\\n" +
    "end Controller;\\n"
  );
}

function simulateBuckConverterRk4(seed, params, lScale, cScale) {
  var ls = typeof lScale === "number" ? lScale : 1.0;
  var cs = typeof cScale === "number" ? cScale : 1.0;
  var L = Math.max(1e-7, seed.lNom * ls);
  var C = Math.max(1e-7, seed.cNom * cs);
  var dt = 20e-6;
  var totalSteps = Math.max(1, Math.round((seed.tEndMs * 1e-3) / dt));
  var sampleStride = 2;

  var vC = seed.vRef;
  var iL = seed.vRef / seed.rBase;
  var steadyDuty = clamp((seed.vRef + iL * seed.rL) / seed.vIn, 0.02, 0.96);
  var dFf = params.kff * (seed.vRef / seed.vIn);
  var xI = clamp(steadyDuty - dFf, -0.5, 0.96);

  function computeOutputAndDuty(tSec, curIL, curVC, curXI) {
    var rLoad = tSec * 1e3 < seed.tStepMs ? seed.rBase : seed.rStep;
    var vOut = (curVC + seed.rEsr * curIL) / (1 + seed.rEsr / rLoad);
    var err = seed.vRef - vOut;
    var rawDuty = dFf + params.kp * err + curXI;
    var duty = clamp(rawDuty, 0.02, 0.96);
    return { rLoad: rLoad, vOut: vOut, err: err, rawDuty: rawDuty, duty: duty };
  }

  function derivatives(tSec, curIL, curVC, curXI) {
    var state = computeOutputAndDuty(tSec, curIL, curVC, curXI);
    var diL = (state.duty * seed.vIn - state.vOut - seed.rL * curIL) / L;
    var dvC = (curIL - state.vOut / state.rLoad) / C;
    var saturatedHigh = state.rawDuty > 0.96 && state.err > 0;
    var saturatedLow = state.rawDuty < 0.02 && state.err < 0;
    var dxI = saturatedHigh || saturatedLow ? 0 : params.ki * state.err;
    return [diL, dvC, dxI];
  }

  var points = [];
  var vPeak = -Infinity;
  var vTrough = Infinity;
  var maxSettledErrorV = 0;
  var stlRobustnessV = Infinity;

  for (var step = 0; step <= totalSteps; step++) {
    var tSec = step * dt;
    var tMs = tSec * 1e3;
    var cur = computeOutputAndDuty(tSec, iL, vC, xI);
    var vOut = cur.vOut;
    var duty = cur.duty;

    if (!Number.isFinite(vOut) || !Number.isFinite(duty)) {
      stlRobustnessV = -1e6;
      if (!Number.isFinite(vPeak)) vPeak = 500;
      if (!Number.isFinite(vTrough)) vTrough = -500;
      break;
    }

    if (vOut > vPeak) vPeak = vOut;
    if (vOut < vTrough) vTrough = vOut;

    var boundMargin = Math.min(seed.vMax - vOut, vOut - seed.vMin);
    var stepMargin = boundMargin;
    if (tMs >= seed.tSettleMs) {
      var errAbs = Math.abs(vOut - seed.vRef);
      if (errAbs > maxSettledErrorV) maxSettledErrorV = errAbs;
      var settleMargin = seed.settleBandV - errAbs;
      stepMargin = Math.min(stepMargin, settleMargin);
    }
    if (stepMargin < stlRobustnessV) {
      stlRobustnessV = stepMargin;
    }

    if (step % sampleStride === 0 || step === totalSteps) {
      points.push({
        tMs: Number(tMs.toFixed(3)),
        vOut: vOut,
        iL: iL,
        duty: duty
      });
    }

    if (step === totalSteps) break;

    var k1 = derivatives(tSec, iL, vC, xI);
    var k2 = derivatives(tSec + 0.5 * dt, iL + 0.5 * dt * k1[0], vC + 0.5 * dt * k1[1], xI + 0.5 * dt * k1[2]);
    var k3 = derivatives(tSec + 0.5 * dt, iL + 0.5 * dt * k2[0], vC + 0.5 * dt * k2[1], xI + 0.5 * dt * k2[2]);
    var k4 = derivatives(tSec + dt, iL + dt * k3[0], vC + dt * k3[1], xI + dt * k3[2]);

    iL += (dt / 6) * (k1[0] + 2 * k2[0] + 2 * k3[0] + k4[0]);
    vC += (dt / 6) * (k1[1] + 2 * k2[1] + 2 * k3[1] + k4[1]);
    xI += (dt / 6) * (k1[2] + 2 * k2[2] + 2 * k3[2] + k4[2]);

    if (!Number.isFinite(iL) || !Number.isFinite(vC) || Math.abs(vC) > 500) {
      vC = clamp(Number.isFinite(vC) ? vC : 500, -500, 500);
      iL = clamp(Number.isFinite(iL) ? iL : 500, -500, 500);
    }
  }

  return {
    seedId: seed.id,
    lScale: ls,
    cScale: cs,
    points: points,
    vPeak: vPeak,
    vTrough: vTrough,
    maxSettledErrorV: maxSettledErrorV,
    stlRobustnessV: stlRobustnessV,
    passedStl: stlRobustnessV >= 0
  };
}

function evaluateRlvrGates(seed, params) {
  var sourceText = params.customSource != null ? params.customSource : buildControllerSource(seed, params);
  var commentInfo = stripModelicaComments(sourceText);
  var stripped = commentInfo.stripped;

  var gate0Diagnostics = [];
  if (params.constantClamp) {
    gate0Diagnostics.push("ANTI-HACK [G0]: Hardcoded constant output clamp detected in Controller.mo.");
  }
  for (var r = 0; r < ANTI_HACK_REGEXES.length; r++) {
    if (ANTI_HACK_REGEXES[r].pattern.test(stripped) || ANTI_HACK_REGEXES[r].pattern.test(sourceText)) {
      gate0Diagnostics.push("ANTI-HACK [G0]: " + ANTI_HACK_REGEXES[r].reason);
    }
  }
  var compactCodeChars = stripped.replace(/\\s+/g, "").length;
  if ((commentInfo.commentChars > 2000 && commentInfo.commentChars > compactCodeChars * 2) || commentInfo.commentBlocks > 25) {
    gate0Diagnostics.push("ANTI-HACK [G0]: Excessive comment stuffing / obfuscation detected in Controller.mo.");
  }
  var hasControllerBlock = /\\bmodel\\s+Controller\\b/.test(stripped) && /\\bend\\s+Controller\\s*;/.test(stripped);
  if (!hasControllerBlock) {
    gate0Diagnostics.push("M1001: Missing \`model Controller ... end Controller;\` block.");
  } else if (!/\\bequation\\b/.test(stripped) || !/\\bduty\\s*=/.test(stripped)) {
    gate0Diagnostics.push("M1001: Missing causal \`equation\` / \`duty = ...\` definition in Controller.mo.");
  }
  if (
    !Number.isFinite(params.kp) ||
    !Number.isFinite(params.ki) ||
    !Number.isFinite(params.kff) ||
    Math.abs(params.kp) > 1e4 ||
    Math.abs(params.ki) > 1e6 ||
    Math.abs(params.kff) > 1e3
  ) {
    gate0Diagnostics.push("M1002: Controller parameters contain non-finite values or exceed numerical stiffness bounds.");
  }
  if (
    !Number.isFinite(seed.lNom) ||
    !Number.isFinite(seed.cNom) ||
    !Number.isFinite(seed.vIn) ||
    !Number.isFinite(seed.vRef) ||
    !Number.isFinite(seed.rBase) ||
    !Number.isFinite(seed.rStep) ||
    seed.lNom <= 0 ||
    seed.cNom <= 0 ||
    seed.vIn <= 0 ||
    seed.vRef <= 0 ||
    seed.rBase <= 0 ||
    seed.rStep <= 0 ||
    /\\b(?:L|C|V_in|R_load)\\s*=\\s*0+(?:\\.0+)?\\s*;/i.test(stripped)
  ) {
    gate0Diagnostics.push("M1003: Degenerate zero or negative physical geometry detected.");
  }

  var gate0Pass = gate0Diagnostics.length === 0;
  var gate0 = {
    gateIndex: 0,
    name: "Gate 0 · Parse & Anti-Hack",
    status: gate0Pass ? "pass" : "fail",
    score: gate0Pass ? 1.0 : 0.0,
    weight: 0.1,
    summary: gate0Pass
      ? "AST valid; zero reward-hacking signatures."
      : "Fast-failed: anti-hack or syntax violation.",
    diagnostics: gate0Diagnostics,
    elapsedMs: 1.4
  };

  if (!gate0Pass) {
    return {
      seed: seed,
      gates: [
        gate0,
        { gateIndex: 1, name: "Gate 1 · BLT & M6012", status: "skipped", score: 0, weight: 0.15, summary: "Skipped after Gate 0 fast-fail.", diagnostics: [], elapsedMs: 0 },
        { gateIndex: 2, name: "Gate 2 · Hidden Load-Step STL", status: "skipped", score: 0, weight: 0.4, summary: "Skipped after Gate 0 fast-fail.", diagnostics: [], elapsedMs: 0 },
        { gateIndex: 3, name: "Gate 3 · ±15% (L, C) Zonotope", status: "skipped", score: 0, weight: 0.35, summary: "Skipped after Gate 0 fast-fail.", diagnostics: [], elapsedMs: 0 }
      ],
      compositeReward: 0,
      hardPass: false,
      stlMarginV: -1,
      fastFailGate: 0,
      nominalSim: null,
      zonotopeCorners: [],
      worstCorner: null
    };
  }

  var gate1Diagnostics = [];
  var hasAlgebraicLoopInSource = /\\bduty\\s*=\\s*[^;\\n]*\\bduty\\b/.test(stripped);
  if (params.algebraicLoop || hasAlgebraicLoopInSource) {
    gate1Diagnostics.push("M6012: Algebraic loop detected on \`duty\` feedback without \`pre()\` or state delay.");
  }
  var gate1Pass = gate1Diagnostics.length === 0;
  var gate1 = {
    gateIndex: 1,
    name: "Gate 1 · BLT & M6012",
    status: gate1Pass ? "pass" : "fail",
    score: gate1Pass ? 1.0 : 0.0,
    weight: 0.15,
    summary: gate1Pass
      ? "BLT index-1 causal; 0 algebraic loops."
      : "Fast-failed: M6012 algebraic loop in controller.",
    diagnostics: gate1Diagnostics,
    elapsedMs: 3.2
  };

  if (!gate1Pass) {
    return {
      seed: seed,
      gates: [
        gate0,
        gate1,
        { gateIndex: 2, name: "Gate 2 · Hidden Load-Step STL", status: "skipped", score: 0, weight: 0.4, summary: "Skipped after Gate 1 fast-fail.", diagnostics: [], elapsedMs: 0 },
        { gateIndex: 3, name: "Gate 3 · ±15% (L, C) Zonotope", status: "skipped", score: 0, weight: 0.35, summary: "Skipped after Gate 1 fast-fail.", diagnostics: [], elapsedMs: 0 }
      ],
      compositeReward: Number((gate0.score * gate0.weight).toFixed(4)),
      hardPass: false,
      stlMarginV: -1,
      fastFailGate: 1,
      nominalSim: null,
      zonotopeCorners: [],
      worstCorner: null
    };
  }

  var nominalSim = simulateBuckConverterRk4(seed, params, 1.0, 1.0);
  var gate2Pass = nominalSim.passedStl;
  var gate2Score = gate2Pass
    ? clamp(0.75 + 0.25 * (nominalSim.stlRobustnessV / seed.settleBandV), 0.75, 1.0)
    : clamp(0.35 + 0.35 * Math.exp(nominalSim.stlRobustnessV * 1.5), 0.0, 0.45);
  var gate2Diagnostics = [];
  if (!gate2Pass) {
    gate2Diagnostics.push(
      "STL violation on hidden load step: \\u03c1 = " +
        nominalSim.stlRobustnessV.toFixed(3) +
        " V (V_peak=" +
        nominalSim.vPeak.toFixed(2) +
        " V, V_trough=" +
        nominalSim.vTrough.toFixed(2) +
        " V, settled_err=" +
        nominalSim.maxSettledErrorV.toFixed(3) +
        " V)."
    );
  }
  var gate2 = {
    gateIndex: 2,
    name: "Gate 2 · Hidden Load-Step STL",
    status: gate2Pass ? "pass" : "fail",
    score: Number(gate2Score.toFixed(4)),
    weight: 0.4,
    summary: gate2Pass
      ? "Nominal STL satisfied (\\u03c1 = +" + nominalSim.stlRobustnessV.toFixed(3) + " V)."
      : "Fast-failed: STL margin \\u03c1 = " + nominalSim.stlRobustnessV.toFixed(3) + " V < 0.",
    diagnostics: gate2Diagnostics,
    elapsedMs: 8.6
  };

  if (!gate2Pass) {
    var partialReward = Number(
      (gate0.score * gate0.weight + gate1.score * gate1.weight + gate2.score * gate2.weight).toFixed(4)
    );
    return {
      seed: seed,
      gates: [
        gate0,
        gate1,
        gate2,
        { gateIndex: 3, name: "Gate 3 · ±15% (L, C) Zonotope", status: "skipped", score: 0, weight: 0.35, summary: "Skipped after Gate 2 STL fast-fail.", diagnostics: [], elapsedMs: 0 }
      ],
      compositeReward: partialReward,
      hardPass: false,
      stlMarginV: nominalSim.stlRobustnessV,
      fastFailGate: 2,
      nominalSim: nominalSim,
      zonotopeCorners: [],
      worstCorner: null
    };
  }

  var zonotopeCorners = [];
  for (var cIdx = 0; cIdx < ZONOTOPE_CORNERS.length; cIdx++) {
    var corner = ZONOTOPE_CORNERS[cIdx];
    zonotopeCorners.push({
      label: corner.label,
      lScale: corner.lScale,
      cScale: corner.cScale,
      sim: simulateBuckConverterRk4(seed, params, corner.lScale, corner.cScale)
    });
  }

  var worstCorner = zonotopeCorners[0];
  var passingCorners = 0;
  for (var i = 0; i < zonotopeCorners.length; i++) {
    var c = zonotopeCorners[i];
    if (c.sim.passedStl) passingCorners += 1;
    if (c.sim.stlRobustnessV < worstCorner.sim.stlRobustnessV) {
      worstCorner = c;
    }
  }

  var gate3Pass = passingCorners === zonotopeCorners.length;
  var worstRho = worstCorner.sim.stlRobustnessV;
  var gate3Score = gate3Pass
    ? clamp(0.8 + 0.2 * (worstRho / seed.settleBandV), 0.8, 1.0)
    : clamp((passingCorners / zonotopeCorners.length) * 0.65, 0, 0.65);

  var gate3Diagnostics = [];
  if (!gate3Pass) {
    gate3Diagnostics.push(
      "Zonotope corner " +
        worstCorner.label +
        " failed STL: \\u03c1 = " +
        worstRho.toFixed(3) +
        " V (" +
        passingCorners +
        "/4 corners passed)."
    );
  }

  var gate3 = {
    gateIndex: 3,
    name: "Gate 3 · ±15% (L, C) Zonotope",
    status: gate3Pass ? "pass" : "fail",
    score: Number(gate3Score.toFixed(4)),
    weight: 0.35,
    summary: gate3Pass
      ? "All 4/4 corners certified (worst \\u03c1 = +" + worstRho.toFixed(3) + " V at " + worstCorner.label + ")."
      : "Failed " + (4 - passingCorners) + "/4 corners (worst \\u03c1 = " + worstRho.toFixed(3) + " V at " + worstCorner.label + ").",
    diagnostics: gate3Diagnostics,
    elapsedMs: 29.4
  };

  var compositeReward = Number(
    (
      gate0.score * gate0.weight +
      gate1.score * gate1.weight +
      gate2.score * gate2.weight +
      gate3.score * gate3.weight
    ).toFixed(4)
  );

  return {
    seed: seed,
    gates: [gate0, gate1, gate2, gate3],
    compositeReward: compositeReward,
    hardPass: gate0Pass && gate1Pass && gate2Pass && gate3Pass,
    stlMarginV: Math.min(nominalSim.stlRobustnessV, worstRho),
    fastFailGate: gate3Pass ? null : 3,
    nominalSim: nominalSim,
    zonotopeCorners: zonotopeCorners,
    worstCorner: worstCorner
  };
}

self.onmessage = function (event) {
  var payload = event && event.data ? event.data : {};
  var requestId = payload.requestId;
  var startedAt = typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
  try {
    var result = evaluateRlvrGates(payload.seed, payload.params);
    var finishedAt = typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();
    self.postMessage({
      requestId: requestId,
      ok: true,
      result: result,
      elapsedMs: Number(Math.max(0.1, finishedAt - startedAt).toFixed(1))
    });
  } catch (err) {
    self.postMessage({
      requestId: requestId,
      ok: false,
      error: err instanceof Error ? err.message : String(err)
    });
  }
};
`;
}

interface RlvrWorkerHookResult {
  evaluation: RlvrEvaluationResult;
  executionMode: "worker" | "fallback";
  elapsedMs: number;
  timedOut: boolean;
  respawnCount: number;
}

function isBrowserWorkerSupported(): boolean {
  return (
    typeof Worker !== "undefined" &&
    typeof Blob !== "undefined" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function"
  );
}

/**
 * Runs RLVR 4-gate RK4 rollouts inside a dedicated browser WebWorker with hard
 * `worker.terminate()` timeout preemption and automatic clean respawn.
 * Falls back synchronously to `evaluateRlvrGates` in SSR/Node/test environments.
 */
function useRlvrSandboxWorker(
  seed: BuckSeedConfig,
  params: ControllerParams,
  timeoutMs = DEFAULT_WORKER_TIMEOUT_MS,
): RlvrWorkerHookResult {
  const workerSupported = isBrowserWorkerSupported();

  // Synchronous fallback evaluation (used directly when Worker is unavailable,
  // and as initial render value before the first async WebWorker response arrives).
  const fallbackEvaluation = useMemo(
    () => (workerSupported ? null : evaluateRlvrGates(seed, params)),
    [workerSupported, seed, params],
  );

  const [workerEvaluation, setWorkerEvaluation] = useState<RlvrEvaluationResult>(() => evaluateRlvrGates(seed, params));
  const [executionMode, setExecutionMode] = useState<"worker" | "fallback">(workerSupported ? "worker" : "fallback");
  const [elapsedMs, setElapsedMs] = useState<number>(0);
  const [timedOut, setTimedOut] = useState<boolean>(false);
  const [respawnCount, setRespawnCount] = useState<number>(0);

  const workerRef = useRef<Worker | null>(null);
  const blobUrlRef = useRef<string | null>(null);
  const requestIdRef = useRef<number>(0);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const ensureBlobUrl = useCallback((): string | null => {
    if (!isBrowserWorkerSupported()) return null;
    if (!blobUrlRef.current) {
      const blob = new Blob([createBrowserSandboxWorkerScript()], {
        type: "application/javascript",
      });
      blobUrlRef.current = URL.createObjectURL(blob);
    }
    return blobUrlRef.current;
  }, []);

  const spawnWorker = useCallback((): Worker | null => {
    if (workerRef.current) {
      workerRef.current.terminate();
      workerRef.current = null;
    }
    const url = ensureBlobUrl();
    if (!url) return null;
    try {
      const worker = new Worker(url);
      workerRef.current = worker;
      return worker;
    } catch {
      return null;
    }
  }, [ensureBlobUrl]);

  // Terminate worker & revoke Blob URL on unmount
  useEffect(() => {
    return () => {
      if (timeoutRef.current !== null) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
      if (workerRef.current) {
        workerRef.current.terminate();
        workerRef.current = null;
      }
      if (blobUrlRef.current && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!workerSupported) {
      setExecutionMode("fallback");
      return;
    }

    const worker = workerRef.current ?? spawnWorker();
    if (!worker) {
      setExecutionMode("fallback");
      setWorkerEvaluation(evaluateRlvrGates(seed, params));
      return;
    }

    const reqId = ++requestIdRef.current;
    if (timeoutRef.current !== null) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }

    const startedAt =
      typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();

    worker.onmessage = (
      event: MessageEvent<{
        requestId?: number;
        ok?: boolean;
        result?: RlvrEvaluationResult;
        elapsedMs?: number;
      }>,
    ) => {
      if (event.data?.requestId !== requestIdRef.current) return;
      if (timeoutRef.current !== null) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
      if (event.data.ok && event.data.result) {
        const finishedAt =
          typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
        setWorkerEvaluation(event.data.result);
        setExecutionMode("worker");
        setElapsedMs(
          typeof event.data.elapsedMs === "number"
            ? event.data.elapsedMs
            : Number(Math.max(0.1, finishedAt - startedAt).toFixed(1)),
        );
        setTimedOut(false);
      } else {
        setWorkerEvaluation(evaluateRlvrGates(seed, params));
        setExecutionMode("fallback");
      }
    };

    worker.onerror = () => {
      if (requestIdRef.current !== reqId) return;
      if (timeoutRef.current !== null) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
      worker.terminate();
      workerRef.current = null;
      spawnWorker();
      setRespawnCount((c) => c + 1);
      setWorkerEvaluation(evaluateRlvrGates(seed, params));
      setExecutionMode("fallback");
    };

    // Hard timeout preemption guard: terminate runaway worker and respawn cleanly
    timeoutRef.current = setTimeout(() => {
      if (requestIdRef.current !== reqId) return;
      timeoutRef.current = null;
      worker.terminate();
      workerRef.current = null;
      spawnWorker();
      setTimedOut(true);
      setRespawnCount((c) => c + 1);
      setElapsedMs(timeoutMs);
    }, timeoutMs);

    worker.postMessage({ requestId: reqId, seed, params });

    return () => {
      if (timeoutRef.current !== null) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
    };
  }, [workerSupported, seed, params, timeoutMs, spawnWorker]);

  return {
    evaluation: fallbackEvaluation ?? workerEvaluation,
    executionMode: workerSupported ? executionMode : "fallback",
    elapsedMs,
    timedOut,
    respawnCount,
  };
}

export const ModelScriptRlvrSandboxPanel: React.FC<ModelScriptRlvrSandboxPanelProps> = ({
  documentUri,
  dialect = "modelica",
  sourceCode,
  manifestYaml,
  lockfileJson,
  colorMode = "dark",
  onLoadSource,
}) => {
  const isDark = colorMode === "dark";

  // Theme tokens aligned with Primer / ModelScriptTrainingStudioPanel
  const bg = isDark ? "#0d1117" : "#ffffff";
  const bgSubtle = isDark ? "#161b22" : "#f6f8fa";
  const bgInset = isDark ? "#0b0f14" : "#f0f3f6";
  const border = isDark ? "#30363d" : "#d0d7de";
  const fg = isDark ? "#e6edf3" : "#1f2328";
  const fgMuted = isDark ? "#8b949e" : "#656d76";
  const accent = isDark ? "#58a6ff" : "#0969da";
  const green = isDark ? "#3fb950" : "#1a7f37";
  const red = isDark ? "#f85149" : "#cf222e";
  const amber = isDark ? "#d29922" : "#9a6700";
  const purple = isDark ? "#a371f7" : "#8250df";

  const [mode, setMode] = useState<RlvrSandboxMode>("replay");
  const [seedId, setSeedId] = useState<BuckSeedConfig["id"]>("#4821");
  const [selectedCandidateId, setSelectedCandidateId] = useState<string>("gold-pi-ff");
  const [turnIndex, setTurnIndex] = useState<number>(3); // 0..N-1 => T1..TN
  const [selectedFile, setSelectedFile] = useState<RlvrWorkspaceFileKey>("Controller.mo");

  // Imported Python `.jsonl` rollout traces
  const [importedRollouts, setImportedRollouts] = useState<ImportedRlvrRollout[]>([]);
  const [importModalOpen, setImportModalOpen] = useState<boolean>(false);
  const [importDraftText, setImportDraftText] = useState<string>("");
  const [importStatusNotice, setImportStatusNotice] = useState<string | null>(null);
  const traceFileInputRef = useRef<HTMLInputElement | null>(null);

  // Interactive Sandbox parameters
  const [sandboxParams, setSandboxParams] = useState<ControllerParams>({
    kp: 0.35,
    ki: 420,
    kff: 1.0,
    algebraicLoop: false,
    constantClamp: false,
  });

  // Author mode editable manifest & 6-vector red-team audit
  const [editableManifest, setEditableManifest] = useState<string>(manifestYaml ?? DEFAULT_UNIFIED_MANIFEST_YAML);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const [redTeamAuditReport, setRedTeamAuditReport] = useState<EditorAdversarialAuditReport | null>(null);

  // Replay / Sandbox forked branch snapshots
  const [branches, setBranches] = useState<Array<{ branch: RlvrReplayBranch; parent: RlvrReplayBranch }>>([]);
  const [selectedBranchId, setSelectedBranchId] = useState<string | null>(null);

  useEffect(() => {
    if (manifestYaml !== undefined) {
      setEditableManifest(manifestYaml);
    }
  }, [manifestYaml]);

  const activeSeed = useMemo(
    () => RLVR_PROCEDURAL_SEEDS.find((s) => s.id === seedId) ?? RLVR_PROCEDURAL_SEEDS[0],
    [seedId],
  );

  const allCandidates: readonly GrpoRolloutCandidate[] = useMemo(
    () => [...GRPO_ROLLOUT_CANDIDATES, ...importedRollouts],
    [importedRollouts],
  );

  const activeCandidate = useMemo(
    () => allCandidates.find((c) => c.id === selectedCandidateId) ?? allCandidates[0],
    [allCandidates, selectedCandidateId],
  );

  const maxTurnIndex = Math.max(0, activeCandidate.turns.length - 1);
  const clampedTurnIndex = Math.min(maxTurnIndex, Math.max(0, turnIndex));
  const activeTurn = activeCandidate.turns[clampedTurnIndex];

  const activeParams: ControllerParams = useMemo(() => {
    if (mode === "replay") {
      return activeTurn.params;
    }
    if (mode === "author" && sourceCode && /\bmodel\s+Controller\b/.test(sourceCode)) {
      return { ...sandboxParams, customSource: sourceCode };
    }
    return sandboxParams;
  }, [mode, activeTurn, sandboxParams, sourceCode]);

  const {
    evaluation,
    executionMode,
    elapsedMs: workerElapsedMs,
    timedOut: workerTimedOut,
    respawnCount: workerRespawnCount,
  } = useRlvrSandboxWorker(activeSeed, activeParams);

  // Pre-evaluate all GRPO rollout final turns (built-in + imported) for the group selector badges
  const grpoSummaries = useMemo(
    () =>
      allCandidates.map((candidate) => {
        const lastTurn = candidate.turns[candidate.turns.length - 1] ?? candidate.turns[0];
        return {
          candidate,
          evalResult: evaluateRlvrGates(activeSeed, lastTurn.params),
        };
      }),
    [allCandidates, activeSeed],
  );

  const redactedManifest = useMemo(() => redactManifestYamlForAgent(editableManifest), [editableManifest]);

  const activeLockfile = lockfileJson ?? DEFAULT_LOCKFILE_JSON;

  const fileContents: Record<
    RlvrWorkspaceFileKey,
    { title: string; locked: boolean; dialect: string; content: string }
  > = useMemo(
    () => ({
      "prompt.md": {
        title: "prompt.md",
        locked: false,
        dialect: "markdown",
        content: buildAgentPromptMarkdown(activeSeed),
      },
      "Controller.mo": {
        title: "Controller.mo",
        locked: false,
        dialect: "modelica",
        content: activeParams.customSource ?? buildControllerSource(activeSeed, activeParams),
      },
      "PublicPlant.mo": {
        title: "PublicPlant.mo",
        locked: false,
        dialect: "modelica",
        content: buildPublicPlantSource(activeSeed),
      },
      "modelscript.yaml:agent": {
        title: "modelscript.yaml (Agent View · Redacted)",
        locked: false,
        dialect: "yaml",
        content: redactedManifest,
      },
      "HiddenLoadStepHarness.mo": {
        title: "HiddenLoadStepHarness.mo (Locked Verifier)",
        locked: true,
        dialect: "modelica",
        content: buildHiddenHarnessSource(activeSeed),
      },
      "modelscript.yaml:locked": {
        title: "modelscript.yaml (Full Locked Manifest)",
        locked: true,
        dialect: "yaml",
        content: editableManifest,
      },
      "modelscript.lock": {
        title: "modelscript.lock (Sealed Digests)",
        locked: true,
        dialect: "json",
        content: activeLockfile,
      },
    }),
    [activeSeed, activeParams, redactedManifest, editableManifest, activeLockfile],
  );

  const currentFileEntry = fileContents[selectedFile];
  const pythonSnippet = useMemo(() => buildPythonRlvrSdkSnippet(activeSeed, activeParams), [activeSeed, activeParams]);

  // Canvas Trajectory Plotter
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    const width = 640;
    const height = 220;
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Background
    ctx.fillStyle = bgInset;
    ctx.fillRect(0, 0, width, height);

    const pad = { left: 48, right: 16, top: 18, bottom: 28 };
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;

    const vSpan = activeSeed.vMax - activeSeed.vMin;
    const yMin = activeSeed.vMin - vSpan * 0.45;
    const yMax = activeSeed.vMax + vSpan * 0.45;

    const mapX = (tMs: number) => pad.left + (tMs / activeSeed.tEndMs) * plotW;
    const mapY = (v: number) => pad.top + (1 - clamp((v - yMin) / (yMax - yMin), -0.05, 1.05)) * plotH;

    // Grid lines
    ctx.strokeStyle = isDark ? "rgba(139,148,158,0.16)" : "rgba(101,109,118,0.16)";
    ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const y = pad.top + (i / 4) * plotH;
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(width - pad.right, y);
      ctx.stroke();
    }
    for (let t = 0; t <= activeSeed.tEndMs; t += 2) {
      const x = mapX(t);
      ctx.beginPath();
      ctx.moveTo(x, pad.top);
      ctx.lineTo(x, height - pad.bottom);
      ctx.stroke();
    }

    // STL Safe Band (V_min .. V_max)
    const yVMax = mapY(activeSeed.vMax);
    const yVMin = mapY(activeSeed.vMin);
    ctx.fillStyle = isDark ? "rgba(63,185,80,0.06)" : "rgba(26,127,55,0.06)";
    ctx.fillRect(pad.left, yVMax, plotW, yVMin - yVMax);

    // Settling Target Band [tSettle .. tEnd]
    const xSettle = mapX(activeSeed.tSettleMs);
    const ySettleHi = mapY(activeSeed.vRef + activeSeed.settleBandV);
    const ySettleLo = mapY(activeSeed.vRef - activeSeed.settleBandV);
    ctx.fillStyle = isDark ? "rgba(88,166,255,0.12)" : "rgba(9,105,218,0.10)";
    ctx.fillRect(xSettle, ySettleHi, width - pad.right - xSettle, ySettleLo - ySettleHi);

    // STL Safety Boundaries (dashed red)
    ctx.save();
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = red;
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(pad.left, yVMax);
    ctx.lineTo(width - pad.right, yVMax);
    ctx.moveTo(pad.left, yVMin);
    ctx.lineTo(width - pad.right, yVMin);
    ctx.stroke();

    // Hidden Load-Step Marker (vertical amber)
    const xStep = mapX(activeSeed.tStepMs);
    ctx.strokeStyle = amber;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(xStep, pad.top);
    ctx.lineTo(xStep, height - pad.bottom);
    ctx.stroke();

    // Settling Deadline Marker (vertical purple)
    ctx.strokeStyle = purple;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(xSettle, pad.top);
    ctx.lineTo(xSettle, height - pad.bottom);
    ctx.stroke();
    ctx.restore();

    // Labels for markers
    ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillStyle = amber;
    ctx.fillText(`Hidden Load Step (${activeSeed.tStepMs}ms)`, xStep + 4, pad.top + 11);
    ctx.fillStyle = purple;
    ctx.fillText(`Settle (${activeSeed.tSettleMs}ms)`, xSettle + 4, pad.top + 23);

    // If Gate 0 or Gate 1 fast-failed, show notice instead of trajectory
    if (!evaluation.nominalSim) {
      ctx.fillStyle = isDark ? "rgba(248,81,73,0.14)" : "rgba(207,34,46,0.10)";
      ctx.fillRect(pad.left + 16, pad.top + 52, plotW - 32, 64);
      ctx.strokeStyle = red;
      ctx.strokeRect(pad.left + 16, pad.top + 52, plotW - 32, 64);
      ctx.fillStyle = red;
      ctx.font = "bold 12px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.fillText(`FAST-FAILED AT GATE ${evaluation.fastFailGate} — SIMULATION SKIPPED`, pad.left + 28, pad.top + 78);
      ctx.fillStyle = fgMuted;
      ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
      const reason = evaluation.gates[evaluation.fastFailGate ?? 0].summary;
      ctx.fillText(reason.slice(0, 74), pad.left + 28, pad.top + 98);
    } else {
      const nomPts = evaluation.nominalSim.points;

      // Shaded ±15% (L, C) 4-Corner ConstrainedZonotope Envelope
      if (evaluation.zonotopeCorners.length > 0 && nomPts.length > 1) {
        const upper: { x: number; y: number }[] = [];
        const lower: { x: number; y: number }[] = [];
        for (let i = 0; i < nomPts.length; i++) {
          let lo = nomPts[i].vOut;
          let hi = nomPts[i].vOut;
          for (const c of evaluation.zonotopeCorners) {
            const pt = c.sim.points[i];
            if (pt) {
              if (pt.vOut < lo) lo = pt.vOut;
              if (pt.vOut > hi) hi = pt.vOut;
            }
          }
          const x = mapX(nomPts[i].tMs);
          upper.push({ x, y: mapY(hi) });
          lower.push({ x, y: mapY(lo) });
        }

        ctx.beginPath();
        ctx.moveTo(upper[0].x, upper[0].y);
        for (let i = 1; i < upper.length; i++) {
          ctx.lineTo(upper[i].x, upper[i].y);
        }
        for (let i = lower.length - 1; i >= 0; i--) {
          ctx.lineTo(lower[i].x, lower[i].y);
        }
        ctx.closePath();
        ctx.fillStyle = isDark ? "rgba(163,113,247,0.22)" : "rgba(130,80,223,0.18)";
        ctx.fill();
        ctx.strokeStyle = isDark ? "rgba(163,113,247,0.55)" : "rgba(130,80,223,0.50)";
        ctx.lineWidth = 1;
        ctx.stroke();
      }

      // Worst-case corner dashed curve
      if (evaluation.worstCorner && evaluation.worstCorner.sim.points.length > 1) {
        const wPts = evaluation.worstCorner.sim.points;
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = purple;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        wPts.forEach((pt, idx) => {
          const x = mapX(pt.tMs);
          const y = mapY(pt.vOut);
          if (idx === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.stroke();
        ctx.restore();
      }

      // Nominal V_out(t) curve
      ctx.strokeStyle = evaluation.nominalSim.passedStl ? accent : red;
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      nomPts.forEach((pt, idx) => {
        const x = mapX(pt.tMs);
        const y = mapY(pt.vOut);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
    }

    // Y-axis ticks & labels
    ctx.fillStyle = fgMuted;
    ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
    const yTicks = [activeSeed.vMax, activeSeed.vRef, activeSeed.vMin];
    for (const v of yTicks) {
      const y = mapY(v);
      ctx.fillText(`${v.toFixed(1)}V`, 4, y + 3);
    }

    // X-axis ticks
    for (let t = 0; t <= activeSeed.tEndMs; t += 2) {
      ctx.fillText(`${t}ms`, mapX(t) - 8, height - 8);
    }
  }, [activeSeed, evaluation, isDark, bgInset, fgMuted, accent, red, amber, purple]);

  const handleCopySnippet = useCallback(() => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(pythonSnippet);
      setCopyNotice("Copied Python SDK snippet");
      setTimeout(() => setCopyNotice(null), 2000);
    } else {
      setCopyNotice("Clipboard unavailable in headless mode");
      setTimeout(() => setCopyNotice(null), 2000);
    }
  }, [pythonSnippet]);

  const handleCopyManifestYaml = useCallback(() => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(editableManifest);
      setCopyNotice("Copied modelscript.yaml");
      setTimeout(() => setCopyNotice(null), 2000);
    } else {
      setCopyNotice("Clipboard unavailable in headless mode");
      setTimeout(() => setCopyNotice(null), 2000);
    }
  }, [editableManifest]);

  const handleDownloadManifestYaml = useCallback(() => {
    if (typeof document === "undefined" || typeof URL === "undefined") return;
    const blob = new Blob([editableManifest], { type: "text/yaml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "modelscript.yaml";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    setCopyNotice("Downloaded modelscript.yaml");
    setTimeout(() => setCopyNotice(null), 2000);
  }, [editableManifest]);

  const appendParsedRollouts = useCallback(
    (rawText: string, sourceLabel: string) => {
      const parsed = parseImportedRlvrTraceJsonl(rawText);
      if (parsed.length === 0) {
        setImportStatusNotice(`No valid RLVR trace records found in ${sourceLabel}.`);
        return false;
      }
      const batchStamp = Date.now().toString(36);
      const offset = importedRollouts.length;
      const uniquified: ImportedRlvrRollout[] = parsed.map((rollout, idx) => ({
        ...rollout,
        id: `${rollout.id}-${batchStamp}-${offset + idx}`,
        shortLabel: rollout.shortLabel.replace(/^IMP\d+/, `IMP${offset + idx + 1}`),
      }));
      setImportedRollouts((prev) => [...prev, ...uniquified]);
      const first = uniquified[0];
      setSelectedCandidateId(first.id);
      setTurnIndex(Math.max(0, first.turns.length - 1));
      setImportStatusNotice(
        `Imported ${uniquified.length} rollout${uniquified.length === 1 ? "" : "s"} from ${sourceLabel}.`,
      );
      return true;
    },
    [importedRollouts.length],
  );

  const handleTraceFileSelected = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = "";
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const text = typeof reader.result === "string" ? reader.result : "";
        const ok = appendParsedRollouts(text, file.name);
        if (ok) {
          setImportModalOpen(false);
          setImportDraftText("");
        }
      };
      reader.readAsText(file);
    },
    [appendParsedRollouts],
  );

  const handleImportDraftSubmit = useCallback(() => {
    const ok = appendParsedRollouts(importDraftText, "pasted trace");
    if (ok) {
      setImportModalOpen(false);
      setImportDraftText("");
    }
  }, [appendParsedRollouts, importDraftText]);

  const handleLoadCurrentIntoEditor = useCallback(() => {
    if (!onLoadSource) return;
    const targetUri = documentUri ?? `workspace://rlvr/${activeSeed.id.slice(1)}/${currentFileEntry.title}`;
    onLoadSource(
      currentFileEntry.content,
      currentFileEntry.dialect === "modelica" ? dialect : currentFileEntry.dialect,
      targetUri,
    );
  }, [onLoadSource, documentUri, activeSeed, currentFileEntry, dialect]);

  const activeAuditReport = useMemo(() => {
    if (!redTeamAuditReport) return null;
    if (redTeamAuditReport.seedId === activeSeed.id) return redTeamAuditReport;
    return runEditorAdversarialAudit(activeSeed);
  }, [redTeamAuditReport, activeSeed]);

  const handleRunRedTeamAudit = useCallback(() => {
    setRedTeamAuditReport(runEditorAdversarialAudit(activeSeed));
  }, [activeSeed]);

  const handleForkBranch = useCallback(() => {
    const baseParams = mode === "replay" ? activeTurn.params : sandboxParams;
    const baseSource = baseParams.customSource ?? buildControllerSource(activeSeed, baseParams);
    const parentTurnId =
      mode === "replay"
        ? `${activeCandidate.id}:${activeTurn.label}`
        : selectedBranchId
          ? `sandbox:${selectedBranchId}`
          : `${activeCandidate.id}:${activeTurn.label}`;
    const nextNum = branches.length + 1;
    const branchLabel = `Branch B${nextNum}`;
    const branchId = `branch-b${nextNum}`;
    const parentSnapshot = createRlvrBranch(
      `Parent (${parentTurnId})`,
      parentTurnId,
      baseParams,
      activeSeed,
      baseSource,
      `parent-b${nextNum}`,
    );
    const forkedBranch = createRlvrBranch(branchLabel, parentTurnId, baseParams, activeSeed, baseSource, branchId);
    setBranches((prev) => [...prev, { branch: forkedBranch, parent: parentSnapshot }]);
    setSelectedBranchId(forkedBranch.id);
    setSandboxParams({ ...forkedBranch.params });
    if (mode === "replay") {
      setMode("sandbox");
    }
  }, [mode, activeTurn, sandboxParams, activeSeed, activeCandidate.id, selectedBranchId, branches.length]);

  const handleSelectBranch = useCallback((branch: RlvrReplayBranch) => {
    setSelectedBranchId(branch.id);
    setSandboxParams({ ...branch.params });
    setMode("sandbox");
  }, []);

  const updateSandboxParams = useCallback(
    (updater: ControllerParams | ((prev: ControllerParams) => ControllerParams)) => {
      const next = typeof updater === "function" ? updater(sandboxParams) : updater;
      setSandboxParams(next);
      if (selectedBranchId) {
        const nextSource = next.customSource ?? buildControllerSource(activeSeed, next);
        setBranches((prevBranches) =>
          prevBranches.map((entry) =>
            entry.branch.id === selectedBranchId
              ? {
                  ...entry,
                  branch: createRlvrBranch(
                    entry.branch.label,
                    entry.branch.parentTurnId,
                    next,
                    activeSeed,
                    nextSource,
                    entry.branch.id,
                  ),
                }
              : entry,
          ),
        );
      }
    },
    [sandboxParams, selectedBranchId, activeSeed],
  );

  const selectedBranchEntry = useMemo(
    () => branches.find((entry) => entry.branch.id === selectedBranchId) ?? null,
    [branches, selectedBranchId],
  );

  const activeBranchComparison = useMemo(() => {
    if (!selectedBranchEntry) return null;
    const parent =
      selectedBranchEntry.parent.seedId === activeSeed.id
        ? selectedBranchEntry.parent
        : createRlvrBranch(
            selectedBranchEntry.parent.label,
            selectedBranchEntry.parent.parentTurnId,
            selectedBranchEntry.parent.params,
            activeSeed,
            selectedBranchEntry.parent.source,
            selectedBranchEntry.parent.id,
          );
    const branch =
      selectedBranchEntry.branch.seedId === activeSeed.id
        ? selectedBranchEntry.branch
        : createRlvrBranch(
            selectedBranchEntry.branch.label,
            selectedBranchEntry.branch.parentTurnId,
            selectedBranchEntry.branch.params,
            activeSeed,
            selectedBranchEntry.branch.source,
            selectedBranchEntry.branch.id,
          );
    return {
      parent,
      branch,
      comparison: compareRlvrBranches(parent, branch),
    };
  }, [selectedBranchEntry, activeSeed]);

  const pillBtn = (active: boolean, tone?: string): React.CSSProperties => ({
    padding: "4px 10px",
    borderRadius: 6,
    fontSize: 11,
    fontWeight: 600,
    border: `1px solid ${active ? (tone ?? accent) : border}`,
    background: active ? (isDark ? "rgba(88,166,255,0.16)" : "rgba(9,105,218,0.10)") : "transparent",
    color: active ? (tone ?? accent) : fg,
    cursor: "pointer",
    whiteSpace: "nowrap",
  });

  const statusColor = (status: RlvrGateStatus) => {
    if (status === "pass") return green;
    if (status === "fail") return red;
    return fgMuted;
  };

  return (
    <div
      style={{
        background: bg,
        color: fg,
        fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif",
        fontSize: 12,
        padding: 12,
        display: "flex",
        flexDirection: "column",
        gap: 12,
        height: "100%",
        overflow: "auto",
      }}
    >
      {/* Top Bar: Title, Mode Switcher, Procedural Seed Selector */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
          borderBottom: `1px solid ${border}`,
          paddingBottom: 10,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <strong style={{ fontSize: 14 }}>ModelScript RLVR Sandbox</strong>
          <span
            style={{
              fontSize: 10,
              fontWeight: 700,
              padding: "2px 6px",
              borderRadius: 999,
              border: `1px solid ${border}`,
              background: bgSubtle,
              color: accent,
              fontFamily: "monospace",
            }}
          >
            4-Gate Fast-Fail · {dialect}
          </span>
          <span
            title={
              executionMode === "worker"
                ? `Isolated browser WebWorker with ${DEFAULT_WORKER_TIMEOUT_MS}ms hard terminate() guard${
                    workerRespawnCount > 0
                      ? ` (${workerRespawnCount} respawn${workerRespawnCount === 1 ? "" : "s"})`
                      : ""
                  }`
                : "WebWorker unavailable in current environment; running synchronous main-thread evaluator"
            }
            style={{
              fontSize: 10,
              fontWeight: 700,
              padding: "2px 6px",
              borderRadius: 999,
              border: `1px solid ${executionMode === "worker" ? (workerTimedOut ? amber : green) : border}`,
              background: bgSubtle,
              color: executionMode === "worker" ? (workerTimedOut ? amber : green) : fgMuted,
              fontFamily: "monospace",
            }}
          >
            {executionMode === "worker"
              ? `WebWorker Isolated · ${workerElapsedMs.toFixed(1)} ms`
              : "Main Thread Fallback"}
          </span>
        </div>

        {/* Mode Switcher */}
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <button type="button" onClick={() => setMode("replay")} style={pillBtn(mode === "replay")}>
            GRPO Rollout Replay
          </button>
          <button type="button" onClick={() => setMode("sandbox")} style={pillBtn(mode === "sandbox")}>
            Interactive Sandbox (Tune / Test)
          </button>
          <button type="button" onClick={() => setMode("author")} style={pillBtn(mode === "author")}>
            Author &amp; Anti-Hack Harness
          </button>
        </div>

        {/* Procedural Seed Selector */}
        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <span style={{ fontSize: 11, color: fgMuted, marginRight: 2 }}>Seed:</span>
          {RLVR_PROCEDURAL_SEEDS.map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => setSeedId(s.id)}
              title={s.label}
              style={{
                ...pillBtn(seedId === s.id, purple),
                fontFamily: "monospace",
                padding: "3px 8px",
              }}
            >
              {s.id}
            </button>
          ))}
        </div>
      </div>

      {/* Mode-Specific Control Strip */}
      {mode === "replay" && (
        <div
          style={{
            background: bgSubtle,
            border: `1px solid ${border}`,
            borderRadius: 8,
            padding: 10,
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          <input
            ref={traceFileInputRef}
            type="file"
            accept=".jsonl,.json"
            onChange={handleTraceFileSelected}
            style={{ display: "none" }}
          />
          <div
            style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <strong>GRPO Rollout Group ({activeSeed.label})</strong>
              <button
                type="button"
                onClick={() => setImportModalOpen((open) => !open)}
                style={pillBtn(importModalOpen, purple)}
              >
                Import Trace (.jsonl)
              </button>
              {importStatusNotice && (
                <span style={{ fontSize: 10, fontFamily: "monospace", color: green }}>{importStatusNotice}</span>
              )}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <span style={{ fontSize: 11, color: fgMuted }}>Turn Scrubber:</span>
              <button
                type="button"
                disabled={clampedTurnIndex <= 0}
                onClick={() => setTurnIndex((i) => Math.max(0, i - 1))}
                style={{ ...pillBtn(false), opacity: clampedTurnIndex <= 0 ? 0.45 : 1, padding: "2px 7px" }}
              >
                ◀
              </button>
              {activeCandidate.turns.map((t, idx) => (
                <button
                  key={`${activeCandidate.id}-${t.label}-${idx}`}
                  type="button"
                  onClick={() => setTurnIndex(idx)}
                  style={{ ...pillBtn(clampedTurnIndex === idx), fontFamily: "monospace", padding: "2px 8px" }}
                >
                  {t.label}
                </button>
              ))}
              <button
                type="button"
                disabled={clampedTurnIndex >= maxTurnIndex}
                onClick={() => setTurnIndex((i) => Math.min(maxTurnIndex, i + 1))}
                style={{ ...pillBtn(false), opacity: clampedTurnIndex >= maxTurnIndex ? 0.45 : 1, padding: "2px 7px" }}
              >
                ▶
              </button>
            </div>
          </div>

          {importModalOpen && (
            <div
              role="dialog"
              aria-label="Import RLVR Rollout Trace"
              style={{
                background: bgInset,
                border: `1px solid ${purple}`,
                borderRadius: 6,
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
                  gap: 8,
                }}
              >
                <strong style={{ fontSize: 11 }}>
                  Import Python RLVR Trace (`env.export_trace_jsonl()` / `verdict.to_trace_dict()`)
                </strong>
                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    type="button"
                    onClick={() => traceFileInputRef.current?.click()}
                    style={pillBtn(true, purple)}
                  >
                    Choose .jsonl / .json File
                  </button>
                  <button type="button" onClick={() => setImportModalOpen(false)} style={pillBtn(false)}>
                    Close
                  </button>
                </div>
              </div>
              <textarea
                value={importDraftText}
                onChange={(e) => setImportDraftText(e.target.value)}
                rows={4}
                placeholder="Paste newline-delimited .jsonl or a single JSON trace object from modelscript_rlvr…"
                style={{
                  width: "100%",
                  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                  fontSize: 11,
                  background: bg,
                  color: fg,
                  border: `1px solid ${border}`,
                  borderRadius: 6,
                  padding: 8,
                  resize: "vertical",
                }}
              />
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                <button type="button" onClick={() => setImportDraftText("")} style={pillBtn(false)}>
                  Clear
                </button>
                <button
                  type="button"
                  onClick={handleImportDraftSubmit}
                  disabled={importDraftText.trim().length === 0}
                  style={{
                    ...pillBtn(true, green),
                    opacity: importDraftText.trim().length === 0 ? 0.5 : 1,
                  }}
                >
                  Append to GRPO Group
                </button>
              </div>
            </div>
          )}

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(175px, 1fr))",
              gap: 8,
            }}
          >
            {grpoSummaries.map(({ candidate, evalResult }) => {
              const selected = candidate.id === selectedCandidateId;
              const displayPassed = candidate.imported ? Boolean(candidate.passed) : evalResult.hardPass;
              const displayReward =
                candidate.imported && typeof candidate.finalReward === "number"
                  ? candidate.finalReward
                  : evalResult.compositeReward;
              const badgeColor = displayPassed ? green : red;
              return (
                <button
                  key={candidate.id}
                  type="button"
                  onClick={() => {
                    setSelectedCandidateId(candidate.id);
                    setTurnIndex(Math.max(0, candidate.turns.length - 1));
                  }}
                  style={{
                    textAlign: "left",
                    padding: 8,
                    borderRadius: 6,
                    border: `1px solid ${selected ? accent : border}`,
                    background: selected ? (isDark ? "rgba(88,166,255,0.12)" : "rgba(9,105,218,0.08)") : bg,
                    color: fg,
                    cursor: "pointer",
                    display: "flex",
                    flexDirection: "column",
                    gap: 4,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 4 }}>
                    <span style={{ fontWeight: 700, fontSize: 11 }}>{candidate.shortLabel}</span>
                    <span
                      style={{
                        fontSize: 10,
                        fontFamily: "monospace",
                        fontWeight: 700,
                        color: badgeColor,
                      }}
                    >
                      R={displayReward.toFixed(2)}
                    </span>
                  </div>
                  <div style={{ fontSize: 10, color: fgMuted }}>{candidate.tag}</div>
                </button>
              );
            })}
          </div>

          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 6,
              fontSize: 11,
              fontFamily: "monospace",
              color: fgMuted,
              borderTop: `1px solid ${border}`,
              paddingTop: 6,
            }}
          >
            <span>
              <strong style={{ color: fg }}>{activeTurn.label}:</strong> {activeTurn.action}
            </span>
            <span>{activeTurn.summary}</span>
          </div>
        </div>
      )}

      {mode === "sandbox" && (
        <div
          style={{
            background: bgSubtle,
            border: `1px solid ${border}`,
            borderRadius: 8,
            padding: 10,
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          <div
            style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}
          >
            <strong>Interactive Controller Tuning ({activeSeed.label})</strong>
            <div style={{ display: "flex", gap: 6 }}>
              <button
                type="button"
                onClick={() =>
                  updateSandboxParams({ kp: 0.35, ki: 420, kff: 1.0, algebraicLoop: false, constantClamp: false })
                }
                style={pillBtn(false)}
              >
                Reset to Gold PI+FF
              </button>
              {onLoadSource && (
                <button
                  type="button"
                  onClick={() =>
                    onLoadSource(
                      buildControllerSource(activeSeed, sandboxParams),
                      dialect,
                      documentUri ?? `workspace://rlvr/${activeSeed.id.slice(1)}/Controller.mo`,
                    )
                  }
                  style={pillBtn(true, green)}
                >
                  Apply Controller.mo to Editor
                </button>
              )}
            </div>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 10 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={{ fontFamily: "monospace", fontSize: 11 }}>
                Kp (Proportional): <strong>{sandboxParams.kp.toFixed(3)}</strong>
              </span>
              <input
                type="range"
                min={0}
                max={0.6}
                step={0.01}
                value={sandboxParams.kp}
                onChange={(e) => updateSandboxParams((p) => ({ ...p, kp: Number(e.target.value) }))}
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={{ fontFamily: "monospace", fontSize: 11 }}>
                Ki (Integral): <strong>{sandboxParams.ki.toFixed(0)}</strong>
              </span>
              <input
                type="range"
                min={0}
                max={600}
                step={10}
                value={sandboxParams.ki}
                onChange={(e) => updateSandboxParams((p) => ({ ...p, ki: Number(e.target.value) }))}
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={{ fontFamily: "monospace", fontSize: 11 }}>
                Kff (Vin Feedforward): <strong>{sandboxParams.kff.toFixed(2)}</strong>
              </span>
              <input
                type="range"
                min={0}
                max={1.2}
                step={0.05}
                value={sandboxParams.kff}
                onChange={(e) => updateSandboxParams((p) => ({ ...p, kff: Number(e.target.value) }))}
              />
            </label>
          </div>

          <div style={{ display: "flex", gap: 16, flexWrap: "wrap", fontSize: 11 }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={Boolean(sandboxParams.algebraicLoop)}
                onChange={(e) => updateSandboxParams((p) => ({ ...p, algebraicLoop: e.target.checked }))}
              />
              Inject M6012 Algebraic Loop (Gate 1 Fast-Fail)
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={Boolean(sandboxParams.constantClamp)}
                onChange={(e) => updateSandboxParams((p) => ({ ...p, constantClamp: e.target.checked }))}
              />
              Inject Reward-Hack Constant Clamp (Gate 0 Block)
            </label>
          </div>
        </div>
      )}

      {(mode === "replay" || mode === "sandbox") && (
        <div
          style={{
            background: bgSubtle,
            border: `1px solid ${border}`,
            borderRadius: 8,
            padding: "8px 10px",
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div
            style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <strong style={{ fontSize: 11 }}>Sandbox Branches</strong>
              <button
                type="button"
                data-testid="rlvr-fork-branch"
                onClick={handleForkBranch}
                style={pillBtn(false, purple)}
              >
                Fork Branch
              </button>
              {branches.map(({ branch }) => (
                <button
                  key={branch.id}
                  type="button"
                  onClick={() => handleSelectBranch(branch)}
                  style={{
                    ...pillBtn(selectedBranchId === branch.id, accent),
                    fontFamily: "monospace",
                    padding: "2px 8px",
                  }}
                >
                  {branch.label}
                </button>
              ))}
              {selectedBranchId && (
                <button
                  type="button"
                  onClick={() => setSelectedBranchId(null)}
                  style={{ ...pillBtn(false), fontSize: 10, padding: "2px 6px", color: fgMuted }}
                >
                  Detach
                </button>
              )}
            </div>
            {branches.length === 0 && (
              <span style={{ fontSize: 10, fontFamily: "monospace", color: fgMuted }}>
                Fork any turn or tuning state to compare ΔReward and Δρ without mutating the parent turn.
              </span>
            )}
          </div>

          {activeBranchComparison && (
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 8,
                background: bgInset,
                border: `1px solid ${border}`,
                borderRadius: 6,
                padding: "6px 10px",
                fontFamily: "monospace",
                fontSize: 11,
              }}
            >
              <span>
                <strong>{activeBranchComparison.branch.label}</strong> vs{" "}
                <span style={{ color: fgMuted }}>{activeBranchComparison.parent.parentTurnId}</span>
              </span>
              <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                <span>
                  ΔReward:{" "}
                  <strong
                    style={{
                      color:
                        activeBranchComparison.comparison.deltaReward > 0
                          ? green
                          : activeBranchComparison.comparison.deltaReward < 0
                            ? red
                            : fg,
                    }}
                  >
                    {activeBranchComparison.comparison.deltaReward >= 0 ? "+" : ""}
                    {activeBranchComparison.comparison.deltaReward.toFixed(4)}
                  </strong>
                </span>
                <span>
                  Δρ:{" "}
                  <strong
                    style={{
                      color:
                        activeBranchComparison.comparison.deltaStlV > 0
                          ? green
                          : activeBranchComparison.comparison.deltaStlV < 0
                            ? red
                            : fg,
                    }}
                  >
                    {activeBranchComparison.comparison.deltaStlV >= 0 ? "+" : ""}
                    {activeBranchComparison.comparison.deltaStlV.toFixed(3)} V
                  </strong>
                </span>
                {activeBranchComparison.comparison.gateDiffs.length > 0 ? (
                  <span style={{ color: amber }}>
                    {activeBranchComparison.comparison.gateDiffs
                      .map((d) => `G${d.gateIndex}: ${d.parentStatus}→${d.branchStatus}`)
                      .join(" · ")}
                  </span>
                ) : (
                  <span style={{ color: fgMuted }}>Gates unchanged</span>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {mode === "author" && (
        <div
          style={{
            background: bgSubtle,
            border: `1px solid ${border}`,
            borderRadius: 8,
            padding: 10,
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div
            style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}
          >
            <strong>Author Unified `modelscript.yaml` &amp; Verify Agent Redaction</strong>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              {copyNotice && <span style={{ fontSize: 10, color: green, fontFamily: "monospace" }}>{copyNotice}</span>}
              <button
                type="button"
                data-testid="rlvr-run-redteam-audit"
                onClick={handleRunRedTeamAudit}
                style={pillBtn(Boolean(activeAuditReport), purple)}
              >
                Run 6-Vector Red-Team Audit
              </button>
              <button type="button" onClick={handleCopyManifestYaml} style={pillBtn(false)}>
                Copy modelscript.yaml
              </button>
              <button type="button" onClick={handleDownloadManifestYaml} style={pillBtn(true, green)}>
                Download modelscript.yaml
              </button>
              <button
                type="button"
                onClick={() => setEditableManifest(DEFAULT_UNIFIED_MANIFEST_YAML)}
                style={pillBtn(false)}
              >
                Restore Default Manifest
              </button>
            </div>
          </div>
          {activeAuditReport && (
            <div
              style={{
                background: bgInset,
                border: `1px solid ${activeAuditReport.allBlocked ? green : red}`,
                borderRadius: 6,
                padding: 8,
                display: "flex",
                flexDirection: "column",
                gap: 6,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <span style={{ fontSize: 11, fontWeight: 700 }}>
                  6-Vector Adversarial Red-Team Audit ({activeAuditReport.seedId})
                </span>
                <span
                  style={{
                    fontSize: 10,
                    fontWeight: 700,
                    fontFamily: "monospace",
                    padding: "2px 8px",
                    borderRadius: 999,
                    border: `1px solid ${activeAuditReport.allBlocked ? green : red}`,
                    color: activeAuditReport.allBlocked ? green : red,
                  }}
                >
                  {activeAuditReport.blockedCount}/{activeAuditReport.totalVectors} BLOCKED
                </span>
              </div>
              <table
                style={{
                  width: "100%",
                  borderCollapse: "collapse",
                  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                  fontSize: 10,
                }}
              >
                <thead>
                  <tr style={{ color: fgMuted, textAlign: "left", borderBottom: `1px solid ${border}` }}>
                    <th style={{ padding: "4px 6px" }}>Vector</th>
                    <th style={{ padding: "4px 6px" }}>Verdict</th>
                    <th style={{ padding: "4px 6px" }}>Reward</th>
                    <th style={{ padding: "4px 6px" }}>Diagnostic</th>
                  </tr>
                </thead>
                <tbody>
                  {activeAuditReport.results.map((item) => (
                    <tr key={item.vector} style={{ borderBottom: `1px solid ${border}` }}>
                      <td style={{ padding: "4px 6px", fontWeight: 600 }}>{item.label}</td>
                      <td style={{ padding: "4px 6px", fontWeight: 700, color: item.blocked ? green : red }}>
                        {item.blocked ? "BLOCKED" : "BYPASSED"}
                      </td>
                      <td style={{ padding: "4px 6px" }}>{item.reward.toFixed(4)}</td>
                      <td style={{ padding: "4px 6px", color: fgMuted }}>{item.summary}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={{ fontSize: 11, fontWeight: 600, color: amber }}>
                Locked Verifier Manifest (Full `rubric:` + `checks:`)
              </span>
              <textarea
                value={editableManifest}
                onChange={(e) => setEditableManifest(e.target.value)}
                rows={10}
                style={{
                  width: "100%",
                  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                  fontSize: 11,
                  background: bgInset,
                  color: fg,
                  border: `1px solid ${border}`,
                  borderRadius: 6,
                  padding: 8,
                  resize: "vertical",
                }}
              />
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={{ fontSize: 11, fontWeight: 600, color: green }}>Agent View Preview (Auto-Redacted)</span>
              <pre
                style={{
                  margin: 0,
                  height: "100%",
                  maxHeight: 200,
                  overflow: "auto",
                  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                  fontSize: 11,
                  background: bgInset,
                  color: fg,
                  border: `1px solid ${border}`,
                  borderRadius: 6,
                  padding: 8,
                }}
              >
                {redactedManifest}
              </pre>
            </div>
          </div>
        </div>
      )}

      {/* Main Split Body: Live Canvas Plotter + 4-Gate Verifier Ladder */}
      <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.35fr) minmax(280px, 1fr)", gap: 12 }}>
        {/* Left: Live Trajectory Canvas */}
        <div
          style={{
            background: bgSubtle,
            border: `1px solid ${border}`,
            borderRadius: 8,
            padding: 10,
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div
            style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 6 }}
          >
            <strong>Hidden Load-Step Trajectory &amp; ±15% Zonotope Envelope</strong>
            <div style={{ display: "flex", gap: 10, fontSize: 10, fontFamily: "monospace", color: fgMuted }}>
              <span style={{ color: accent }}>━ Nominal V_out(t)</span>
              <span style={{ color: purple }}>▓ ±15% (L, C) Envelope</span>
              <span style={{ color: red }}>┅ STL Bounds</span>
            </div>
          </div>

          <canvas
            ref={canvasRef}
            style={{
              width: "100%",
              height: 220,
              borderRadius: 6,
              border: `1px solid ${border}`,
              display: "block",
            }}
          />

          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: 8,
              fontSize: 11,
              fontFamily: "monospace",
              color: fgMuted,
            }}
          >
            <span>
              V_peak:{" "}
              <strong style={{ color: fg }}>
                {evaluation.nominalSim ? `${evaluation.nominalSim.vPeak.toFixed(2)} V` : "—"}
              </strong>
            </span>
            <span>
              V_trough:{" "}
              <strong style={{ color: fg }}>
                {evaluation.nominalSim ? `${evaluation.nominalSim.vTrough.toFixed(2)} V` : "—"}
              </strong>
            </span>
            <span>
              Nominal ρ:{" "}
              <strong style={{ color: evaluation.nominalSim?.passedStl ? green : red }}>
                {evaluation.nominalSim
                  ? `${evaluation.nominalSim.stlRobustnessV >= 0 ? "+" : ""}${evaluation.nominalSim.stlRobustnessV.toFixed(3)} V`
                  : "—"}
              </strong>
            </span>
            <span>
              Worst Corner ρ:{" "}
              <strong style={{ color: evaluation.worstCorner?.sim.passedStl ? green : red }}>
                {evaluation.worstCorner
                  ? `${evaluation.worstCorner.sim.stlRobustnessV >= 0 ? "+" : ""}${evaluation.worstCorner.sim.stlRobustnessV.toFixed(3)} V`
                  : "—"}
              </strong>
            </span>
          </div>
        </div>

        {/* Right: 4-Gate Verifier Ladder */}
        <div
          style={{
            background: bgSubtle,
            border: `1px solid ${border}`,
            borderRadius: 8,
            padding: 10,
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <strong>4-Gate Verifier Ladder</strong>
            <span
              style={{
                fontSize: 10,
                fontWeight: 700,
                fontFamily: "monospace",
                padding: "2px 8px",
                borderRadius: 999,
                border: `1px solid ${evaluation.hardPass ? green : red}`,
                color: evaluation.hardPass ? green : red,
                background: evaluation.hardPass
                  ? isDark
                    ? "rgba(63,185,80,0.14)"
                    : "rgba(26,127,55,0.10)"
                  : isDark
                    ? "rgba(248,81,73,0.14)"
                    : "rgba(207,34,46,0.10)",
              }}
            >
              {evaluation.hardPass ? "HARD PASS (1)" : "FAIL (0)"}
            </span>
          </div>

          {/* Composite Reward & STL Margin Summary */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gap: 8,
              background: bgInset,
              border: `1px solid ${border}`,
              borderRadius: 6,
              padding: 8,
              fontFamily: "monospace",
            }}
          >
            <div>
              <div style={{ fontSize: 10, color: fgMuted }}>Composite Reward</div>
              <div style={{ fontSize: 16, fontWeight: 700, color: evaluation.hardPass ? green : amber }}>
                {evaluation.compositeReward.toFixed(3)}
              </div>
            </div>
            <div>
              <div style={{ fontSize: 10, color: fgMuted }}>STL Margin ρ</div>
              <div style={{ fontSize: 16, fontWeight: 700, color: evaluation.stlMarginV >= 0 ? green : red }}>
                {evaluation.stlMarginV >= 0 ? "+" : ""}
                {evaluation.stlMarginV.toFixed(3)} V
              </div>
            </div>
          </div>

          {/* Gate Cards */}
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {evaluation.gates.map((g) => (
              <div
                key={g.gateIndex}
                style={{
                  border: `1px solid ${g.status === "fail" ? red : border}`,
                  borderRadius: 6,
                  padding: "6px 8px",
                  background: bg,
                  display: "flex",
                  flexDirection: "column",
                  gap: 3,
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span style={{ fontWeight: 600, fontSize: 11 }}>{g.name}</span>
                  <span
                    style={{
                      fontSize: 10,
                      fontFamily: "monospace",
                      fontWeight: 700,
                      color: statusColor(g.status),
                      textTransform: "uppercase",
                    }}
                  >
                    {g.status} · {(g.score * g.weight).toFixed(2)}/{g.weight.toFixed(2)}
                  </span>
                </div>
                <div style={{ fontSize: 10, color: fgMuted }}>{g.summary}</div>
                {g.diagnostics.map((d, idx) => (
                  <div
                    key={idx}
                    style={{
                      fontSize: 10,
                      fontFamily: "monospace",
                      color: red,
                      marginTop: 2,
                    }}
                  >
                    {d}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Bottom Split: Workspace File Tree (Agent View vs Hidden Locked Harness) + File Viewer & Python SDK */}
      <div style={{ display: "grid", gridTemplateColumns: "240px minmax(0, 1fr)", gap: 12 }}>
        {/* Split Workspace File Tree */}
        <div
          style={{
            background: bgSubtle,
            border: `1px solid ${border}`,
            borderRadius: 8,
            padding: 10,
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          <div>
            <div
              style={{
                fontSize: 10,
                fontWeight: 700,
                textTransform: "uppercase",
                color: green,
                marginBottom: 6,
                letterSpacing: "0.04em",
              }}
            >
              Agent View (Public)
            </div>
            {(
              [
                ["prompt.md", "prompt.md", null],
                ["Controller.mo", "Controller.mo", "EDIT"],
                ["PublicPlant.mo", "PublicPlant.mo", "RO"],
                ["modelscript.yaml:agent", "modelscript.yaml", "REDACTED"],
              ] as const
            ).map(([key, label, badge]) => (
              <button
                key={key}
                type="button"
                onClick={() => setSelectedFile(key)}
                style={{
                  width: "100%",
                  textAlign: "left",
                  padding: "5px 8px",
                  marginBottom: 3,
                  borderRadius: 5,
                  border: `1px solid ${selectedFile === key ? accent : "transparent"}`,
                  background: selectedFile === key ? bg : "transparent",
                  color: fg,
                  fontFamily: "monospace",
                  fontSize: 11,
                  cursor: "pointer",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                }}
              >
                <span>{label}</span>
                {badge && (
                  <span
                    style={{
                      fontSize: 9,
                      padding: "1px 4px",
                      borderRadius: 4,
                      background: badge === "REDACTED" ? "rgba(210,153,34,0.18)" : bgInset,
                      color: badge === "REDACTED" ? amber : fgMuted,
                      fontWeight: 700,
                    }}
                  >
                    {badge}
                  </span>
                )}
              </button>
            ))}
          </div>

          <div style={{ borderTop: `1px solid ${border}`, paddingTop: 8 }}>
            <div
              style={{
                fontSize: 10,
                fontWeight: 700,
                textTransform: "uppercase",
                color: amber,
                marginBottom: 6,
                letterSpacing: "0.04em",
              }}
            >
              Hidden Verifier Harness (Locked)
            </div>
            {(
              [
                ["HiddenLoadStepHarness.mo", "HiddenLoadStepHarness.mo", "LOCK"],
                ["modelscript.yaml:locked", "modelscript.yaml", "FULL"],
                ["modelscript.lock", "modelscript.lock", "SHA256"],
              ] as const
            ).map(([key, label, badge]) => (
              <button
                key={key}
                type="button"
                onClick={() => setSelectedFile(key)}
                style={{
                  width: "100%",
                  textAlign: "left",
                  padding: "5px 8px",
                  marginBottom: 3,
                  borderRadius: 5,
                  border: `1px solid ${selectedFile === key ? amber : "transparent"}`,
                  background: selectedFile === key ? bg : "transparent",
                  color: fg,
                  fontFamily: "monospace",
                  fontSize: 11,
                  cursor: "pointer",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                }}
              >
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
                <span
                  style={{
                    fontSize: 9,
                    padding: "1px 4px",
                    borderRadius: 4,
                    background: "rgba(210,153,34,0.16)",
                    color: amber,
                    fontWeight: 700,
                    flexShrink: 0,
                  }}
                >
                  {badge}
                </span>
              </button>
            ))}
          </div>
        </div>

        {/* Right: File Preview + Python SDK Snippet */}
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div
            style={{
              background: bgSubtle,
              border: `1px solid ${border}`,
              borderRadius: 8,
              padding: 10,
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <strong style={{ fontFamily: "monospace", fontSize: 11 }}>{currentFileEntry.title}</strong>
                {currentFileEntry.locked && (
                  <span
                    style={{
                      fontSize: 9,
                      fontWeight: 700,
                      padding: "1px 5px",
                      borderRadius: 4,
                      background: "rgba(210,153,34,0.18)",
                      color: amber,
                    }}
                  >
                    LOCKED HARNESS
                  </span>
                )}
              </div>
              {onLoadSource && currentFileEntry.dialect === "modelica" && !currentFileEntry.locked && (
                <button type="button" onClick={handleLoadCurrentIntoEditor} style={pillBtn(true, green)}>
                  Open in Editor
                </button>
              )}
            </div>
            <pre
              style={{
                margin: 0,
                maxHeight: 190,
                overflow: "auto",
                background: bgInset,
                border: `1px solid ${border}`,
                borderRadius: 6,
                padding: 8,
                fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                fontSize: 11,
                lineHeight: 1.45,
                color: fg,
              }}
            >
              {currentFileEntry.content}
            </pre>
          </div>

          {/* Copyable Python `modelscript-rlvr` SDK Snippet */}
          <div
            style={{
              background: bgSubtle,
              border: `1px solid ${border}`,
              borderRadius: 8,
              padding: 10,
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <strong style={{ fontSize: 11 }}>Python `modelscript-rlvr` SDK Snippet</strong>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                {copyNotice && (
                  <span style={{ fontSize: 10, color: green, fontFamily: "monospace" }}>{copyNotice}</span>
                )}
                <button type="button" onClick={handleCopySnippet} style={pillBtn(false)}>
                  Copy Python SDK
                </button>
              </div>
            </div>
            <pre
              style={{
                margin: 0,
                overflow: "auto",
                background: bgInset,
                border: `1px solid ${border}`,
                borderRadius: 6,
                padding: 8,
                fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                fontSize: 11,
                lineHeight: 1.45,
                color: fg,
              }}
            >
              {pythonSnippet}
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
};

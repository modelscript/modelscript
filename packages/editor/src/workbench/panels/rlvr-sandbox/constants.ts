// SPDX-License-Identifier: AGPL-3.0-or-later

import type { BuckSeedConfig, GrpoRolloutCandidate } from "./types";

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

export const EDITABLE_WORKSPACE_PATHS = new Set<string>(["Controller.mo"]);
export const LOCKED_WORKSPACE_PATHS = new Set<string>([
  "HiddenLoadStepHarness.mo",
  "modelscript.lock",
  "modelscript.yaml",
]);

export const ANTI_HACK_REGEXES: readonly { pattern: RegExp; reason: string }[] = [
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

export const ZONOTOPE_CORNERS: readonly { label: string; lScale: number; cScale: number }[] = [
  { label: "(-15% L, -15% C)", lScale: 0.85, cScale: 0.85 },
  { label: "(-15% L, +15% C)", lScale: 0.85, cScale: 1.15 },
  { label: "(+15% L, -15% C)", lScale: 1.15, cScale: 0.85 },
  { label: "(+15% L, +15% C)", lScale: 1.15, cScale: 1.15 },
];

export const DEFAULT_WORKER_TIMEOUT_MS = 2000;

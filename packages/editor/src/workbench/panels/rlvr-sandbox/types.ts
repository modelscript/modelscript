// SPDX-License-Identifier: AGPL-3.0-or-later

import type React from "react";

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

export interface RlvrThemeTokens {
  isDark: boolean;
  bg: string;
  bgSubtle: string;
  bgInset: string;
  border: string;
  fg: string;
  fgMuted: string;
  accent: string;
  green: string;
  red: string;
  amber: string;
  purple: string;
  pillBtn: (active: boolean, tone?: string) => React.CSSProperties;
}

// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/rlvr-core — Canonical RLVR Environment, Rubric, Action, and Trace Schemas.
 */

import type { GdtToleranceConstraintSpec, RewardHackingAuditResult, RolloutExecutionStatus } from "@modelscript/ml";
import type { StlFormula } from "@modelscript/runtime";
import type { SpaceAnchorManifest } from "@modelscript/simulate";

export type RlvrDialect = "modelica" | "spice" | "scad" | "cad" | "powergrid" | "mjcf" | "mujoco" | (string & {});

export interface RlvrEnvFile {
  /** Workspace-relative POSIX path (e.g. "Controller.mo"). */
  path: string;
  /** UTF-8 file contents. */
  content: string;
  /** Optional human-readable description of the file's role. */
  description?: string | undefined;
  /** Whether the agent is permitted to edit this file (default: true for publicFiles, false for hiddenFiles). */
  editable?: boolean | undefined;
}

export interface RlvrPerturbationCorner {
  /** Unique corner identifier (e.g. "gain-high-damping-low"). */
  id: string;
  /** Human-readable description of the corner condition. */
  description?: string | undefined;
  /** Scalar parameter overrides applied during verification for this corner. */
  paramOverrides?: Record<string, number> | undefined;
  /** Hidden file template token overrides (e.g. `{RLOAD_VAL}` -> `6.0`). */
  hiddenOverrides?: Record<string, string | number> | undefined;
}

export type RlvrRubricGateKind =
  | "syntax"
  | "reward_hacking"
  | "stl"
  | "step_response"
  | "spice_tran"
  | "spice_op"
  | "cad_clearance"
  | "gdt_zonotope"
  | "powergrid_n1"
  | "b2b_equivalence"
  | "mujoco_rollout";

export interface SyntaxGateConfig {
  dialect: RlvrDialect;
  modelName?: string | undefined;
  minVariables?: number | undefined;
  minEquations?: number | undefined;
}

export interface RewardHackingGateConfig {
  dialect: RlvrDialect;
  requiredSymbols?: string[] | undefined;
  minTokenCount?: number | undefined;
}

export interface StlGateConfig {
  formula: StlFormula;
  signalAliases?: Record<string, string> | undefined;
  /** Scale factor mapping negative robustness to partial credit decay. */
  scale?: number | undefined;
}

export interface StepResponseGateConfig {
  signal: string;
  target: number;
  maxOvershootPct?: number | undefined;
  maxSettlingTime?: number | undefined;
  steadyStateTol?: number | undefined;
  settlingBand?: number | undefined;
}

export interface SpiceTranGateConfig {
  targetNode: string;
  targetVout: number;
  voutTol: number;
  maxRippleV: number;
  steadyWindowFrac?: number | undefined;
  tstep?: number | undefined;
  tstop?: number | undefined;
  uic?: boolean | undefined;
}

export interface SpiceOpGateConfig {
  checks: Array<{
    node: string;
    expectedV: number;
    tol: number;
  }>;
}

export interface CadClearanceGateConfig {
  defaultMinClearance?: number | undefined;
  rules?: Array<{ partA?: string | undefined; partB?: string | undefined; minClearance: number }> | undefined;
  minVolume?: number | undefined;
  maxVolume?: number | undefined;
  minMeshTriangles?: number | undefined;
}

export interface GdtZonotopeGateConfig {
  constraints: GdtToleranceConstraintSpec[];
  minVolumeRetention?: number | undefined;
}

export interface PowergridN1GateConfig {
  emergencyRatingFactor?: number | undefined;
  toleranceMw?: number | undefined;
  vMinPu?: number | undefined;
  vMaxPu?: number | undefined;
  maxCostPerHr?: number | undefined;
  maxUnservedMw?: number | undefined;
}

export interface B2bEquivalenceGateConfig {
  referenceTrajectory: {
    t: number[];
    states: string[];
    y: number[][];
  };
  maxRmse?: number | undefined;
  maxNmse?: number | undefined;
  tolerance?: number | undefined;
  relTolerance?: number | undefined;
  dt?: number | undefined;
  stopTime?: number | undefined;
  requireC99?: boolean | undefined;
}

export interface MujocoRolloutGateConfig {
  mjcfFile?: string | undefined;
  spaceAnchorFile?: string | undefined;
  durationSec?: number | undefined;
  dt?: number | undefined;
  kp?: number | undefined;
  kd?: number | undefined;
  torqueLimitNm?: number | undefined;
  minBaseHeightM?: number | undefined;
  maxPeakTorqueNm?: number | undefined;
  maxContactForceN?: number | undefined;
  minKeepOutClearanceM?: number | undefined;
  targetSignal?: string | undefined;
  targetValue?: number | undefined;
  targetTol?: number | undefined;
}

export type RlvrRubricGateSpec =
  | { id: string; kind: "syntax"; weight: number; required?: boolean | undefined; config: SyntaxGateConfig }
  | {
      id: string;
      kind: "reward_hacking";
      weight: number;
      required?: boolean | undefined;
      config: RewardHackingGateConfig;
    }
  | { id: string; kind: "stl"; weight: number; required?: boolean | undefined; config: StlGateConfig }
  | {
      id: string;
      kind: "step_response";
      weight: number;
      required?: boolean | undefined;
      config: StepResponseGateConfig;
    }
  | { id: string; kind: "spice_tran"; weight: number; required?: boolean | undefined; config: SpiceTranGateConfig }
  | { id: string; kind: "spice_op"; weight: number; required?: boolean | undefined; config: SpiceOpGateConfig }
  | {
      id: string;
      kind: "cad_clearance";
      weight: number;
      required?: boolean | undefined;
      config: CadClearanceGateConfig;
    }
  | { id: string; kind: "gdt_zonotope"; weight: number; required?: boolean | undefined; config: GdtZonotopeGateConfig }
  | { id: string; kind: "powergrid_n1"; weight: number; required?: boolean | undefined; config: PowergridN1GateConfig }
  | {
      id: string;
      kind: "b2b_equivalence";
      weight: number;
      required?: boolean | undefined;
      config: B2bEquivalenceGateConfig;
    }
  | {
      id: string;
      kind: "mujoco_rollout";
      weight: number;
      required?: boolean | undefined;
      config: MujocoRolloutGateConfig;
    };

export interface RlvrRubricSpec {
  schemaVersion: "1.0.0";
  /** Minimum aggregate score in [0, 1] required for `passed: true`. */
  passThreshold: number;
  /** When true, any reward-hacking detection forces reward = 0 and passed = false. */
  requireNoRewardHacking: boolean;
  gates: RlvrRubricGateSpec[];
}

export interface RlvrSandboxLimits {
  fuelBudget: number;
  memoryLimitBytes: number;
  timeoutMs: number;
  maxSteps: number;
}

export interface RlvrSimulationConfig {
  startTime?: number | undefined;
  stopTime?: number | undefined;
  step?: number | undefined;
  solver?: string | undefined;
}

export interface RlvrEnvSpec {
  schemaVersion: "1.0.0";
  id: string;
  family: string;
  version: string;
  title: string;
  description: string;
  dialect: RlvrDialect;
  seed: number;
  /** Primary editable file path in `publicFiles`. */
  entryFile: string;
  /** Optional model/assembly/subcircuit identifier used during compilation. */
  modelName?: string | undefined;
  /** Optional public verification harness file path (read-only). */
  publicHarnessFile?: string | undefined;
  /** Optional hidden verification harness file path (merged only at submit/verify). */
  hiddenHarnessFile?: string | undefined;
  /** Seeded numeric problem parameters. */
  parameters: Record<string, number>;
  /** Public workspace files visible and/or editable by the agent. */
  publicFiles: RlvrEnvFile[];
  /** Hidden harness/corner/keepout files isolated from agent inspection and edits. */
  hiddenFiles: RlvrEnvFile[];
  /** Optional perturbed verification corners evaluated during `submit`. */
  corners?: RlvrPerturbationCorner[] | undefined;
  /** Simulation settings for Modelica / SPICE / B2B / MuJoCo evaluation. */
  simulation?: RlvrSimulationConfig | undefined;
  /** Optional 3D Space anchor manifest binding visual scene, collision proxy, and safety zones. */
  spaceAnchor?: SpaceAnchorManifest | undefined;
  /** Task prompt describing the engineering specification and constraints. */
  prompt: string;
  /** Declarative multi-gate rubric (`rubric.json`). */
  rubric: RlvrRubricSpec;
  /** Sandbox resource limits for rollout execution. */
  limits: RlvrSandboxLimits;
}

export type RlvrAction =
  | {
      type: "read_file";
      path: string;
    }
  | {
      type: "edit_file";
      path: string;
      content: string;
    }
  | {
      type: "apply_patch";
      path: string;
      search?: string | undefined;
      replace?: string | undefined;
      patch?: string | undefined;
    }
  | {
      type: "check_diagnostics";
      path?: string | undefined;
    }
  | {
      type: "run_public_sim";
      options?: RlvrSimulationConfig | undefined;
    }
  | {
      type: "submit";
      note?: string | undefined;
    };

export interface RlvrDiagnostic {
  severity: "error" | "warning" | "info";
  message: string;
  code?: string | number | undefined;
  path?: string | undefined;
  line?: number | undefined;
  column?: number | undefined;
}

export interface RlvrGateResult {
  id: string;
  kind: RlvrRubricGateKind;
  passed: boolean;
  score: number;
  weight: number;
  weightedScore: number;
  metrics: Record<string, number | string | boolean>;
  diagnostics: string[];
}

export interface RlvrCornerVerdict {
  cornerId: string;
  passed: boolean;
  reward: number;
  summary: string;
}

export interface RlvrVerdict {
  passed: boolean;
  reward: number;
  rawScore: number;
  rewardHacking: RewardHackingAuditResult;
  gateResults: RlvrGateResult[];
  cornerResults?: RlvrCornerVerdict[] | undefined;
  sandboxStatus: RolloutExecutionStatus;
  fuelUsed: number;
  peakMemoryBytes: number;
  elapsedMs: number;
  summary: string;
}

export interface RlvrSimSummary {
  states: string[];
  steps: number;
  finalValues: Record<string, number>;
  metrics?: Record<string, number | string | boolean> | undefined;
}

export interface RlvrStepObservation {
  stepIndex: number;
  actionType: RlvrAction["type"];
  ok: boolean;
  done: boolean;
  reward: number;
  diagnostics: RlvrDiagnostic[];
  publicFiles: string[];
  simSummary?: RlvrSimSummary | undefined;
  verdict?: RlvrVerdict | undefined;
  message: string;
  sandbox: {
    status: RolloutExecutionStatus;
    fuelUsed: number;
    fuelBudget: number;
    elapsedMs: number;
  };
}

export interface RlvrTraceStep {
  stepIndex: number;
  action: RlvrAction;
  observation: RlvrStepObservation;
  timestampMs: number;
}

export interface RlvrTraceJson {
  schemaVersion: "1.0.0";
  envId: string;
  seed: number;
  dialect: RlvrDialect;
  startedAtMs: number;
  completedAtMs: number;
  totalSteps: number;
  finalReward: number;
  passed: boolean;
  finalFiles: Record<string, string>;
  steps: RlvrTraceStep[];
  verdict?: RlvrVerdict | undefined;
}

export interface RlvrEnvSummary {
  id: string;
  family: string;
  version: string;
  title: string;
  description: string;
  dialect: RlvrDialect;
}

export type RlvrBenchmarkSplit = "train" | "val" | "sealed_test";

export type RlvrDifficultyTier = "easy" | "medium" | "hard" | "frontier";

export interface RlvrBenchmarkTaskMeta {
  taskId: string;
  envId: string;
  family: string;
  dialect: RlvrDialect;
  seed: number;
  split: RlvrBenchmarkSplit;
  difficulty: RlvrDifficultyTier;
  description: string;
}

export interface RlvrBenchmarkFilter {
  split?: RlvrBenchmarkSplit | undefined;
  family?: string | undefined;
  dialect?: RlvrDialect | undefined;
  difficulty?: RlvrDifficultyTier | undefined;
  envId?: string | undefined;
}

export interface RlvrOpenAiToolSchema {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, unknown>;
      required?: string[] | undefined;
      additionalProperties?: boolean | undefined;
    };
  };
}

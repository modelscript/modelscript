// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared RLVR (Reinforcement Learning with Verifiable Rewards) verifier
 * types, rubric interfaces, and diagnostic/verdict shapes.
 */

export type RlvrDialect = "modelica" | "scad" | "spice" | "generic";

export interface RlvrParamRange {
  min: number;
  max: number;
  nominal: number;
  unit?: string | undefined;
  visibility?: "public" | "hidden" | undefined;
}

export interface RlvrStlSpec {
  maxOvershootFrac: number;
  maxUndershootFrac: number;
  settlingWindowSec: number;
  settlingBandFrac: number;
  dutyMin: number;
  dutyMax: number;
}

export interface RlvrGeneralStlRule {
  signal: string;
  op: ">=" | "<=" | ">" | "<";
  threshold: number;
  kind?: "always" | "eventually" | undefined;
  interval?: [number, number] | undefined;
}

export interface RlvrRubricGateItem {
  id: string;
  gate?: number | undefined;
  kind?: string | undefined;
  weight?: number | undefined;
  required?: boolean | undefined;
  targetFile?: string | undefined;
  dialect?: string | undefined;
  minTokenCount?: number | undefined;
  requiredSymbols?: string[] | undefined;
  requiredInputs?: string[] | undefined;
  requiredOutputs?: string[] | undefined;
  stopTime?: number | undefined;
  dt?: number | undefined;
  stlSpecs?: RlvrGeneralStlRule[] | undefined;
  description?: string | undefined;
}

export interface RlvrModelicaRubricGates {
  gate0_parse_and_antihack: {
    weight: number;
    requiredInputs: string[];
    requiredOutputs: string[];
    forbidConstantOutput: boolean;
    forbidUnusedInputs: string[];
  };
  gate1_structural_blt: {
    weight: number;
    forbidAlgebraicLoops: boolean;
    diagnosticCode: string;
  };
  gate2_hidden_simulation_stl: {
    weight: number;
    harnessFile: string;
    stopTime: number;
    dt: number;
    stl: RlvrStlSpec;
  };
  gate3_zonotope_robustness: {
    weight: number;
    perturbationFrac: number;
    parameters: string[];
    requireAllCornersPositiveRho: boolean;
  };
}

export interface RlvrRubricSpec {
  passThreshold: number;
  execution?: string | undefined;
  hardPassRequires?: string[] | undefined;
  gates: RlvrModelicaRubricGates;
  gateList?: RlvrRubricGateItem[] | undefined;
}

export interface RlvrCheckExpectation {
  name?: string | undefined;
  file: string;
  targetPath?: string | undefined;
  expectPass: boolean;
  minReward?: number | undefined;
  maxReward?: number | undefined;
  expectGateFailure?: string | undefined;
}

export interface RlvrConfig {
  schemaVersion: string;
  kind: string;
  modality?: string | undefined;
  promptFile: string;
  editableFiles: string[];
  publicFiles: string[];
  hiddenFiles: string[];
  sandbox: {
    timeoutMs: number;
    maxSteps: number;
    maxFileBytes: number;
    network: boolean;
  };
  procedural: {
    defaultSeed: number;
    publicParams: Record<string, RlvrParamRange>;
    hiddenParams: Record<string, RlvrParamRange>;
  };
  rubric: RlvrRubricSpec;
  checks: {
    seeds: number[];
    gold: RlvrCheckExpectation;
    nearMiss: RlvrCheckExpectation;
    nearMissList: RlvrCheckExpectation[];
    hacks: RlvrCheckExpectation[];
  };
}

export interface LoadedRlvrEnv {
  envDir: string;
  manifestPath: string;
  manifestRaw: string;
  manifestSha256: string;
  name: string;
  version: string;
  languages: string[];
  main?: string | undefined;
  rlvr: RlvrConfig;
}

export interface RlvrDiagnostic {
  code: string;
  severity: "error" | "warning" | "info";
  message: string;
}

export interface RlvrGateResult {
  name: string;
  passed: boolean;
  score: number;
  weight: number;
  diagnostics: RlvrDiagnostic[];
  metrics?: Record<string, number | string | boolean> | undefined;
}

export interface RlvrVerdict {
  envName: string;
  dialect: RlvrDialect;
  seed: number;
  passed: boolean;
  reward: number;
  failedGate: string | null;
  rho: number | null;
  minCornerRho: number | null;
  elapsedMs: number;
  gates: Record<string, RlvrGateResult>;
  diagnostics: RlvrDiagnostic[];
}

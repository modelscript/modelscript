// SPDX-License-Identifier: AGPL-3.0-or-later

export interface RlvrDiagnosticItem {
  severity: "error" | "warning" | "info";
  line?: number | undefined;
  message: string;
  code?: string | number | undefined;
}

export interface ModelScriptRlvrSandboxPanelProps {
  documentUri?: string | undefined;
  dialect?: string | undefined;
  sourceCode?: string | undefined;
  manifestYaml?: string | undefined;
  lockfileJson?: string | undefined;
  colorMode?: "light" | "dark" | undefined;
  onLoadSource?: ((source: string, dialect: string, uri?: string) => void) | undefined;
  activeFileName?: string | undefined;
  diagnostics?: readonly RlvrDiagnosticItem[] | undefined;
  localSimulationData?: Record<string, number | string>[] | null | undefined;
  simulationVariables?: string[] | undefined;
  simulationStatus?: { status: string; error?: string | null | undefined } | null | undefined;
  onSimulate?: (() => void) | undefined;
  onRevealLine?: ((line: number, identifier?: string) => void) | undefined;
}

export type RlvrCheckOperator = "max_le" | "min_ge" | "always_in" | "final_in" | "abs_err_le";

export interface RlvrMetricCheck {
  id: string;
  variable: string;
  operator: RlvrCheckOperator;
  target: number;
  upper?: number | undefined;
  afterTime?: number | undefined;
  weight?: number | undefined;
}

export interface RlvrCheckEvaluation {
  check: RlvrMetricCheck;
  passed: boolean;
  score: number;
  margin: number;
  observedSummary: string;
}

export type RlvrGateStatus = "pass" | "fail" | "skipped" | "pending";

export interface RlvrGateResult {
  gateIndex: 0 | 1 | 2 | 3;
  name: string;
  status: RlvrGateStatus;
  score: number;
  weight: number;
  summary: string;
  diagnostics: RlvrDiagnosticItem[];
}

export interface RlvrVariableStats {
  min: number;
  max: number;
  final: number;
  samples: number;
  finite: boolean;
}

export interface RlvrSimulationSeries {
  time: number[];
  series: Record<string, number[]>;
  variables: string[];
}

export interface RlvrBltSummary {
  blocksCount: number;
  algebraicLoops: number;
  statesCount: number;
  equationsCount: number;
  error?: string | undefined;
}

export interface RlvrVerificationReport {
  gates: [RlvrGateResult, RlvrGateResult, RlvrGateResult, RlvrGateResult];
  compositeReward: number;
  hardPass: boolean;
  checkResults: RlvrCheckEvaluation[];
  variableStats: Record<string, RlvrVariableStats>;
  elapsedMs: number;
}

export interface RlvrRunHistoryEntry {
  id: number;
  timestamp: string;
  reward: number;
  hardPass: boolean;
  passedGates: number;
  elapsedMs: number;
}

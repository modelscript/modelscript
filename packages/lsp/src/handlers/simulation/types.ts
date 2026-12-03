// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DAEBuilder } from "@modelscript/runtime";
import type { ArenaSimulator, EnsembleConfig, EnsembleResult, simulateArenaAsync } from "@modelscript/simulate";

/** Solver option type accepted by `simulateArenaAsync`. */
export type SimSolverOption = NonNullable<Parameters<typeof simulateArenaAsync>[1]>["solver"];

/** Session expiration TTL (30 minutes). */
export const SESSION_TTL_MS = 30 * 60 * 1000;

/** Maximum concurrent entries retained in a bounded session map. */
export const MAX_ACTIVE_SESSIONS = 64;

/** Timestamped entry stored in bounded LRU-like session maps. */
export interface SessionEntry<T> {
  value: T;
  lastAccessMs: number;
}

/** Evicts expired or excess session entries from a bounded map. */
export function pruneSessionMap<T>(map: Map<string, SessionEntry<T>>, now: number): void {
  for (const [k, entry] of map) {
    if (now - entry.lastAccessMs > SESSION_TTL_MS) {
      map.delete(k);
    }
  }
  while (map.size >= MAX_ACTIVE_SESSIONS) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

/** State for an active step-wise co-simulation participant simulator. */
export interface CosimSimulatorEntry {
  arena: DAEBuilder;
  sim: ArenaSimulator;
  valuesByStringId: Float64Array;
  stateStringIds: number[];
  derivStringIds: number[];
  knownVarIds: Map<string, number>;
  timeId: number;
  stepSize: number;
}

/** Metadata describing a tunable simulation parameter. */
export interface SimParameterInfo {
  name: string;
  type: "real" | "integer" | "boolean" | "enumeration";
  defaultValue: number;
  min?: number | undefined;
  max?: number | undefined;
  step: number;
  unit?: string | undefined;
  description?: string | undefined;
  enumLiterals?: { ordinal: number; label: string }[] | undefined;
}

/** Variable unit and description metadata returned alongside simulation trajectories. */
export interface VariableMeta {
  unit?: string | undefined;
  description?: string | undefined;
}

/** Experiment configuration echoed in simulation responses. */
export interface SimulateExperimentMeta {
  startTime?: number | undefined;
  stopTime?: number | undefined;
  interval?: number | undefined;
  tolerance?: number | undefined;
  solver?: SimSolverOption | string | undefined;
}

/** Net availability summary returned for KiCad PCB simulations. */
export interface PcbAvailableNetInfo {
  net: string;
  role: "signal" | "power";
  totalLengthMm: number;
  nominalZ0Ohm: number;
}

/** Request payload for `modelscript/simulate`. */
export interface SimulateRequestParams {
  uri: string;
  className?: string | undefined;
  startTime?: number | undefined;
  stopTime?: number | undefined;
  interval?: number | undefined;
  equidistant?: boolean | undefined;
  solver?: string | undefined;
  rtol?: number | undefined;
  atol?: number | undefined;
  numberOfIntervals?: number | undefined;
  maxStep?: number | undefined;
  steadyStateOnly?: boolean | undefined;
  format?: string | undefined;
  parameterOverrides?: Record<string, number> | undefined;
  sweepConfig?: { parameterName: string; start: number; end: number; steps: number } | undefined;
  ensembleConfig?: EnsembleConfig | undefined;
  physicsType?: string | undefined;
  domain?: string | undefined;
  cadUri?: string | undefined;
  initialSnapshot?: string | undefined;
  skipValidation?: boolean | undefined;
  pcbAnalysisMode?: "transient" | "ac" | undefined;
  targetNets?: string[] | undefined;
}

/** Response payload for `modelscript/simulate`. */
export interface SimulateResponse {
  t: number[];
  y: number[][];
  states: string[];
  parameters?: SimParameterInfo[] | undefined;
  variableMetadata?: Record<string, VariableMeta> | undefined;
  experiment?: SimulateExperimentMeta | undefined;
  error?: string | undefined;
  sweepResults?: { value: number; y: number[][] }[] | undefined;
  ensembleResult?: EnsembleResult | undefined;
  telemetry?: { executionTimeMs: number; stepCount: number } | undefined;
  complianceReport?: unknown | undefined;
  simulationReport?: unknown | undefined;
  pcbAvailableNets?: PcbAvailableNetInfo[] | undefined;
  pscadExports?:
    | {
        projectName?: string | undefined;
        psoutBase64?: string | undefined;
        comtrade?: { cfg: string; dat: string } | undefined;
        pscadOut?: unknown | undefined;
        snapshot?: string | undefined;
        graphFrames?: unknown | undefined;
        nominalFreqHz?: number | undefined;
      }
    | undefined;
}

/** Request payload for `modelscript/computeReachability`. */
export interface ReachabilityRequestParams {
  uri: string;
  className?: string | undefined;
  variable?: string | undefined;
  startTime?: number | undefined;
  stopTime?: number | undefined;
  interval?: number | undefined;
  solver?: string | undefined;
  rtol?: number | undefined;
  atol?: number | undefined;
  numberOfIntervals?: number | undefined;
  maxStep?: number | undefined;
  parameterOverrides?: Record<string, number> | undefined;
}

/** Single reachability envelope series (interval, Taylor, or zonotope). */
export interface ReachabilityEnvelope {
  name: string;
  kind: "interval" | "affine" | "zonotope";
  color: string;
  fillColor: string;
  borderDash?: number[] | undefined;
  lo: number[];
  hi: number[];
  peakVal: number;
  breachTime?: number | undefined;
  isViolation?: boolean | undefined;
}

/** Reachability flowpipe profile for a single state or algebraic variable. */
export interface VariableReachabilityProfile {
  nominalTrajectory: number[];
  envelopes: ReachabilityEnvelope[];
  requirementLimit: number;
  requirementLabel: string;
  isCertifiedSafe: boolean;
  statusBadges: { text: string; kind: "pass" | "warn" | "fail" }[];
  yRange: [number, number];
}

/** Duck-typed document entry returned by document managers. */
export interface OpenDocLike {
  uri?: string | undefined;
  languageId?: string | undefined;
  text?: string | undefined;
  getText?: () => string;
}

/** Formats a debugger runtime value for display in LSP variable views. */
export function _formatDebugValue(val: unknown): string {
  if (typeof val === "number") return val.toFixed(4);
  if (typeof val === "boolean") return val ? "true" : "false";
  if (typeof val === "object" && val !== null && "elements" in val) {
    const arrVal = val as { elements: unknown[] };
    return `[${arrVal.elements.map(_formatDebugValue).join(", ")}]`;
  }
  return String(val);
}

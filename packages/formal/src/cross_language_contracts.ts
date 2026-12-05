// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Standardized Cross-Language Formal Verification Contracts.
 *
 * Serializable JSON-safe contract envelopes enabling digital-thread co-verification across:
 *   - C / Fortran external routines (`ExternalRoutineContract`)
 *   - AMPL robust optimization dispatches (`OptimizationDispatchEnvelope`)
 *   - Modelica / PSCAD / PSS/E plant reachability envelopes (`PlantReachabilityEnvelope`)
 *   - Unified co-verification reports (`DigitalThreadCoVerificationReport`)
 */

import type { DigitalThreadProofManifest } from "@modelscript/runtime";

/**
 * Bounded input specification for an external C or Fortran routine.
 */
export interface ExternalRoutineInputBound {
  name: string;
  low: number;
  high: number;
  unit?: string | undefined;
}

/**
 * Bounded output and floating-point error specification for an external C or Fortran routine.
 */
export interface ExternalRoutineOutputBound {
  name: string;
  low: number;
  high: number;
  maxFloatError?: number | undefined;
  unit?: string | undefined;
}

/**
 * Relational algebraic bound declared by an external routine contract.
 */
export interface ExternalRoutineRelationalBound {
  expr: string;
  relation: "<=" | ">=" | "==";
  rhs: number;
}

/**
 * Serializable formal contract for an external C or Fortran numerical routine.
 */
export interface ExternalRoutineContract {
  routineName: string;
  sourceLanguage: "c" | "fortran";
  inputs: Array<ExternalRoutineInputBound>;
  outputs: Array<ExternalRoutineOutputBound>;
  relationalBounds: Array<ExternalRoutineRelationalBound>;
  assumptions: string[];
  guarantees: string[];
  isCertifiedSafe: boolean;
  proofDigest?: string | undefined;
}

/**
 * Active constraint limit reported by an AMPL optimization dispatch solve.
 */
export interface DispatchActiveLimit {
  name: string;
  expr: string;
  slack: number;
}

/**
 * Serializable optimization dispatch envelope emitted by AMPL or mathematical programming backends.
 */
export interface OptimizationDispatchEnvelope {
  sourceLanguage: "ampl";
  modelName: string;
  setpoints: Record<string, number>;
  uncertaintyBox: Record<string, { low: number; high: number }>;
  activeLimits: Array<DispatchActiveLimit>;
  kktGap: number;
  isCertifiedOptimal: boolean;
  isRobustlyFeasible: boolean;
  proofDigest?: string | undefined;
}

/**
 * Serializable continuous/hybrid plant reachability and stability envelope from Modelica, PSCAD, or PSS/E.
 */
export interface PlantReachabilityEnvelope {
  sourceLanguage: "modelica" | "pscad" | "psse";
  systemName: string;
  stateBounds: Record<string, { low: number; high: number }>;
  safetyMargins: Record<string, number>;
  cctLowerBoundSec?: number | undefined;
  passivityMargin?: number | undefined;
  isCertifiedSafe: boolean;
  proofDigest?: string | undefined;
}

/**
 * Structured violation diagnostic recorded during cross-language co-verification.
 */
export interface CoVerificationViolation {
  code: string;
  variable?: string | undefined;
  margin?: string | undefined;
  expected?: string | undefined;
  actual?: string | undefined;
  counterexample?: Record<string, number> | undefined;
  message: string;
}

/**
 * Unified cross-language co-verification summary bundled with its cryptographic Digital Thread Proof Manifest.
 */
export interface DigitalThreadCoVerificationReport {
  reportId: string;
  kind: "dispatch_physics_safety" | "external_routine_equivalence";
  verified: boolean;
  status: "CERTIFIED_SAFE" | "VIOLATED" | "RELATIONAL_DRIFT" | "UNKNOWN";
  sourceDomains: string[];
  targetSystem: string;
  violations: CoVerificationViolation[];
  summary: string;
  durationMs: number;
  manifest: DigitalThreadProofManifest;
  digest: string;
  timestamp: string;
}

// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ampl — Unified Formal Verification Pipeline.
 *
 * Orchestrates:
 *   - Pre-solve Abstract Interpretation (`NumericalInterval`, `Hc4Contractor`, `OctagonDBMF64`, `TvpiState`):
 *     early infeasibility + minimal IIS (`M9520`), unboundedness (`M9521`), tight Big-M OBBT (`M9522`)
 *   - DCP & Interval Hessian Convexity Certification (`M9523`)
 *   - Outward-Rounded KKT / Strong Duality Certification (`M9524`)
 *   - P-Box & HC4 Robust Feasibility Verification (`M9525`) & `OptimizationDispatchEnvelope` export
 *   - `DimensionalTheoryOracle` ISO 80000 Unit Consistency (`M9526`)
 */

import type { OptimizationDispatchEnvelope } from "@modelscript/formal";
import type { DimensionVector } from "@modelscript/runtime";
import type { DiagnosticItem } from "../errors.js";
import { instantiateAmpl, type InstantiateOptions } from "../instantiator/model-instantiator.js";
import { parseAmplData } from "../parser/ampl-dat-parser.js";
import { parseAmplModel } from "../parser/ampl-mod-parser.js";
import type { AmplData, AmplModel, AmplSolverResult, InstantiatedProblem } from "../types.js";
import {
  analyzeAmplConvexity,
  type ConvexityAnalysisOptions,
  type ConvexityAnalysisResult,
} from "./convexity-dcp-analyzer.js";
import {
  verifyAmplDimensions,
  type DimensionalVerificationReport,
  type DimensionalVerifierOptions,
} from "./dimensional-verifier.js";
import { analyzeAmplPresolveAI, type PresolveAIOptions, type PresolveAIResult } from "./presolve-ai.js";
import {
  certifyAmplSolution,
  exportAmplDispatchEnvelope,
  verifyAmplRobustFeasibility,
  type KktCertificationReport,
  type RobustFeasibilityReport,
  type RobustVerificationOptions,
  type SolutionCertifierOptions,
  type UncertainParamInput,
} from "./solution-certifier.js";

export * from "./convexity-dcp-analyzer.js";
export * from "./dimensional-verifier.js";
export * from "./expr-bridge.js";
export * from "./presolve-ai.js";
export * from "./solution-certifier.js";

export interface AmplFormalVerificationOptions {
  instantiateOptions?: InstantiateOptions | undefined;
  presolve?: PresolveAIOptions | undefined;
  convexity?: ConvexityAnalysisOptions | undefined;
  dimensional?: DimensionalVerifierOptions | undefined;
  solution?: AmplSolverResult | undefined;
  solutionCertifier?: SolutionCertifierOptions | undefined;
  uncertainParams?: Record<string, UncertainParamInput> | undefined;
  robust?: RobustVerificationOptions | undefined;
  /** Optional shorthand for `dimensional.units`. */
  units?: Record<string, string | DimensionVector> | undefined;
}

export interface AmplFormalVerificationReport {
  verified: boolean;
  strictVerified: boolean;
  model: AmplModel;
  problem: InstantiatedProblem;
  presolve: PresolveAIResult;
  convexity: ConvexityAnalysisResult;
  dimensional: DimensionalVerificationReport;
  solutionCertificate?: KktCertificationReport | undefined;
  robustCertificate?: RobustFeasibilityReport | undefined;
  dispatchEnvelope?: OptimizationDispatchEnvelope | undefined;
  diagnostics: DiagnosticItem[];
  summary: string;
}

/**
 * Runs the unified formal verification pipeline on an AMPL model (raw source text or `AmplModel`),
 * optional `.dat` data, and optional solver result / uncertainty specifications.
 */
export function verifyAmplFormal(
  modelOrSource: string | AmplModel,
  data?: string | AmplData | undefined,
  options: AmplFormalVerificationOptions = {},
): AmplFormalVerificationReport {
  const sourceText = typeof modelOrSource === "string" ? modelOrSource : options.dimensional?.sourceText;
  const model = typeof modelOrSource === "string" ? parseAmplModel(modelOrSource) : modelOrSource;
  const parsedData = typeof data === "string" ? parseAmplData(data) : data;
  const problem = instantiateAmpl(model, parsedData, options.instantiateOptions);

  // 1. Pre-solve Abstract Interpretation (M9520, M9521, M9522)
  const presolve = analyzeAmplPresolveAI(problem, model, options.presolve);

  // 2. DCP & Interval Hessian Convexity Analysis (M9523)
  const convexity = analyzeAmplConvexity(problem, model, {
    ...options.convexity,
    varBounds: options.convexity?.varBounds ?? (presolve.feasible ? presolve.tightenedBounds : undefined),
  });

  // 3. ISO 80000 Dimensional Consistency Verification (M9526)
  const dimensional = verifyAmplDimensions(model, problem, {
    ...options.dimensional,
    sourceText,
    units: options.units ?? options.dimensional?.units,
  });

  // 4. Optional Solution Certification (M9524), Robust Feasibility (M9525), and Dispatch Envelope Export
  let solutionCertificate: KktCertificationReport | undefined;
  let robustCertificate: RobustFeasibilityReport | undefined;
  let dispatchEnvelope: OptimizationDispatchEnvelope | undefined;

  if (options.solution) {
    solutionCertificate = certifyAmplSolution(problem, options.solution, {
      ...options.solutionCertifier,
      model,
    });
    if (options.uncertainParams) {
      robustCertificate = verifyAmplRobustFeasibility(problem, options.solution, options.uncertainParams, {
        ...options.robust,
        model,
        data: parsedData,
      });
    }
    dispatchEnvelope = exportAmplDispatchEnvelope(problem, options.solution, {
      model,
      data: parsedData,
      uncertainParams: options.uncertainParams,
      tolerance: options.solutionCertifier?.tolerance,
      epsilon: options.solutionCertifier?.epsilon,
    });
  }

  const diagnostics: DiagnosticItem[] = [
    ...presolve.diagnostics,
    ...convexity.diagnostics,
    ...dimensional.diagnostics,
    ...(solutionCertificate?.diagnostics ?? []),
    ...(robustCertificate?.diagnostics ?? []),
  ];

  const errorCount = diagnostics.filter((d) => d.severity === "error").length;
  const verified = errorCount === 0;
  const strictVerified = diagnostics.length === 0;

  const summary = verified
    ? `AMPL formal verification passed (${diagnostics.length} warning(s), convex=${convexity.isGloballyConvex}, dims=${dimensional.verified}).`
    : `AMPL formal verification failed with ${errorCount} error(s) and ${diagnostics.length - errorCount} warning(s).`;

  return {
    verified,
    strictVerified,
    model,
    problem,
    presolve,
    convexity,
    dimensional,
    solutionCertificate,
    robustCertificate,
    dispatchEnvelope,
    diagnostics,
    summary,
  };
}

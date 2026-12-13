// SPDX-License-Identifier: AGPL-3.0-or-later

export * from "./actions.js";
export * from "./code-lens.js";
export * from "./connections.js";
export * from "./cosim-graph.js";
export { modelicaLanguage } from "./language.js";
export * from "./modifications.js";

export * from "./constants.js";
export * from "./context.js";
export * from "./diagnostic-reconciliation.js";
export * from "./document-queries.js";
export * from "./errors.js";
export * from "./factory.js";
export * from "./flattener.js";
export * from "./formatter.js";
export * from "./interop.js";
export * from "./lints/index.js";
export * from "./lsp-formal-validator.js";
export {
  findTopLevelEquationEquals,
  indexLocalSymbolLines,
  sanitizeModelicaSource,
  scanModelicaStructure,
  type ModelicaSectionKind,
  type ScannedDeclaration,
  type ScannedEquation,
  type ScannedModelStructure,
} from "./structure-scanner.js";
export * from "./types.js";
export * from "./units.js";
export { extractModelicaEquations, splitModelicaStatements } from "./utils/source-inspector.js";

// Domain and Prototype Extensions
export * from "./extensions/index.js";
export * from "./projections/index.js";

// Formal Verification & Abstract Interpretation
export * from "./analysis/static-formal-checks.js";
export * from "./cosim-emt-participant.js";
export * from "./formal/advanced-ai-lints.js";
export * from "./formal/clock-sm-verifier.js";
export * from "./formal/equation-domain-verifier.js";
export * from "./formal/external-contract-bridge.js";
export * from "./formal/formal-verifier.js";
export * from "./formal/hybrid-ownership-tgg-lints.js";
export * from "./formal/initialization-verifier.js";
export * from "./formal/modelica-abstract-evaluator.js";
export * from "./formal/modelica-analyzer.js";
export * from "./formal/modelica-cfg-lowerer.js";
export * from "./formal/nonlinear-reach-lints.js";
export * from "./formal/physical-invariant-bridge.js";
export * from "./ml/modelica-rlvr-benchmark.js";

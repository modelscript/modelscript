// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Multi-dialect RLVR (Reinforcement Learning with Verifiable Rewards) verifier
 * modules for ModelScript CLI (`msx rlvr`).
 */

export type {
  LoadedRlvrEnv,
  RlvrCheckExpectation,
  RlvrConfig,
  RlvrDiagnostic,
  RlvrDialect,
  RlvrGateResult,
  RlvrGeneralStlRule,
  RlvrModelicaRubricGates,
  RlvrParamRange,
  RlvrRubricGateItem,
  RlvrRubricSpec,
  RlvrStlSpec,
  RlvrVerdict,
} from "./types.js";

export {
  checkDiagnosticsForDialect,
  detectRlvrDialect,
  runPublicCheckForDialect,
  verifyGenericOrSpiceSubmission,
  verifySubmissionForDialect,
} from "./dispatcher.js";
export { sampleProceduralParams } from "./helpers.js";
export { verifyArbitraryModelicaSubmission, verifyModelicaSubmission } from "./modelica.js";
export { verifyScadSubmission } from "./scad.js";

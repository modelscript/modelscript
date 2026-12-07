// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Multi-dialect RLVR (Reinforcement Learning with Verifiable Rewards) verifier
 * dispatcher for ModelScript CLI (`msx rlvr`).
 *
 * Barrel re-exporting all public symbols from `./rlvr/*.js`.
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
} from "./rlvr/types.js";

export {
  checkDiagnosticsForDialect,
  detectRlvrDialect,
  runPublicCheckForDialect,
  verifyGenericOrSpiceSubmission,
  verifySubmissionForDialect,
} from "./rlvr/dispatcher.js";
export { sampleProceduralParams } from "./rlvr/helpers.js";
export { verifyArbitraryModelicaSubmission, verifyModelicaSubmission } from "./rlvr/modelica.js";
export { verifyScadSubmission } from "./rlvr/scad.js";

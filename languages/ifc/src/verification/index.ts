// SPDX-License-Identifier: AGPL-3.0-or-later

export {
  evaluateLinearAssertionsFallback,
  isZ3Available,
  parseSExpr,
  runSmtVerification,
  runZ3SmtScript,
  type IfcSmtValue,
  type SExpr,
  type Z3QueryResult,
  type Z3RunOptions,
} from "./z3-driver.js";

export {
  DEFAULT_CODE_THRESHOLDS,
  emitSmtLibForRulePack,
  extractCodeFactsFromIndex,
  parseFireRatingHours,
  resolveCodeThresholds,
  type ClearanceFact,
  type CodeRulePack,
  type CodeThresholds,
  type CorridorFact,
  type DoorFact,
  type EnvelopeWallFact,
  type EnvelopeWindowFact,
  type FireCompartmentBoundaryFact,
  type IfcCodeVerificationFacts,
  type ResolvedCodeThresholds,
  type SpaceEgressFact,
} from "./smtlib-exporter.js";

export {
  verifyIfcBuildingCodes,
  verifyIfcBuildingCodesSync,
  type VerifyBuildingCodesOptions,
} from "./code-verifier.js";

export {
  CODE_PACK_PRESETS,
  computeEgressTravelPaths,
  detectSprinklerProtection,
  verifyIfcCodePack,
  verifyIfcCodePackSync,
  type CodePackId,
  type ComputeEgressOptions,
  type IfcCodePackPreset,
  type IfcCodePackReport,
  type IfcEgressPathResult,
  type IfcEgressWaypoint,
} from "./code-packs.js";

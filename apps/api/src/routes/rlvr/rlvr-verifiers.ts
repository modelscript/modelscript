// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * RLVR environment discovery, Modelica/polyglot/equation verification,
 * trace scoring, public redaction, leaderboard persistence, and benchmark catalog helpers.
 */

export {
  checkConfigAntiHackRules,
  createServerRlvrGateExecutor,
  extractEquationSection,
  extractNumericParam,
  extractStlMargin,
  extractSubmissionFiles,
  isSafeSubmissionPath,
  normalizeProceduralSpec,
  normalizeRlvrManifestForEval,
  normalizeRubricSpec,
  parseBuckStlSpec,
  sanitizeDiagnosticsForPublic,
  sanitizeErrorMessage,
  sanitizePublicValue,
  simulateBuckStl,
  stripComments,
  type BuckStlSpec,
} from "@modelscript/rlvr-core";

export { queryBenchmarkCatalog } from "./verifiers/catalog.js";
export { createRlvrRouterContext } from "./verifiers/context.js";
export { buildRedactedExportData, findEnvById, findEnvByOrgAndName } from "./verifiers/discovery.js";
export { sortLeaderboardEntries } from "./verifiers/leaderboard.js";
export type {
  BenchmarkCatalogQuery,
  DiscoveredRlvrEnv,
  RlvrEnvironmentCard,
  RlvrRouterContext,
  RlvrRouterOptions,
} from "./verifiers/types.js";

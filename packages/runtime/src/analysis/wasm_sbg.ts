// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Set-Based Graph (SBGraph) & Multi-Dimensional Interval (MDI) Structural Analysis,
 * Vector Causalization, Array-Preserving Alias Elimination, Set-Based Connector
 * Expansion, and Micro-Modelica (μ-Modelica) Discontinuity Lowering on `DAEBuilder`.
 *
 * Implements the mathematical abstractions and algorithms from CIFASIS/modelicacc:
 *   - 1D Strided Intervals (`SBGInterval`: `[lo, step, hi]`), Multi-Dimensional Intervals
 *     (`MultiInterval` / `MDI`), Disjoint Multi-Interval Sets (`SBGSet`), Affine Maps (`LMap`),
 *     and Piecewise Linear Maps (`PWLMap`).
 *   - Set-Based Graph (`SBGraph`) Connected Components (`connectedComponents`) and
 *     Set-Based Bipartite Matching (`sbgMatching` via `waspf` / `waspu` augmenting paths).
 *   - Multi-Dimensional Intentional Vector Causalization (`VectorCausalizationGraph`,
 *     `VectorMatching`, `VectorTarjan`, `splitForArena`, `isolateSymbolicallyForArena`,
 *     `causalizeVectorArena`) operating directly on `DAEBuilder` `EqKind.For` (`ForEquationMeta`)
 *     without unrolling loops.
 *   - Array-Preserving Loop Alias Elimination (`eliminateVectorArenaAliases`), Set-Based
 *     Connector Expansion (`expandSetBasedConnectionsArena`), and μ-Modelica Discontinuity
 *     Lowering (`convertArenaToMicroModelica`).
 */

export { expandSetBasedConnectionsArena } from "./sbg/connectors.js";
export { SBGMatchingEngine, SBGraph, connectedComponents, sbgMatching } from "./sbg/graph.js";
export { MDI, MultiInterval, SBGInterval } from "./sbg/intervals.js";
export { LMap, PWLMap, type PWLMapPiece } from "./sbg/maps.js";
export { convertArenaToMicroModelica, type MicroModelicaLoweringResult } from "./sbg/micro_modelica.js";
export { SBGSet } from "./sbg/set.js";
export { eliminateVectorArenaAliases, type VectorAliasEntry } from "./sbg/vector_alias.js";
export {
  buildVectorUsageExpr,
  causalizeVectorArena,
  isolateSymbolicallyForArena,
  matchesVectorUsage,
  splitForArena,
} from "./sbg/vector_causalize.js";
export { VectorCausalizationGraph } from "./sbg/vector_graph.js";
export {
  cloneArenaExpression,
  extractRangeInterval,
  getSubscriptArgs,
  parseAffineSubscriptExpr,
  usageEquationToUnknownMDI,
  usageUnknownToEquationMDI,
  type VectorCausalizationEdge,
  type VectorCausalizedBlock,
  type VectorEquationVertex,
  type VectorUnknownVertex,
  type VectorUsage,
} from "./sbg/vector_usage.js";

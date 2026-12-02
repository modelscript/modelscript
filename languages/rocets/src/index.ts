// SPDX-License-Identifier: AGPL-3.0-or-later

export * from "./catalog/index.js";
export {
  lowerRocetsToDae,
  resolveRocetsSchemaParamDefaults,
  rocetsToDae,
  type RocetsDaeLoweringResult,
  type RocetsToDaeOptions,
} from "./dae/index.js";
export {
  buildRocetsDiagramData,
  renderRocetsPidSvg,
  type AntvEdge,
  type AntvGraphData,
  type AntvNode,
} from "./diagram/index.js";
export * from "./grammar/index.js";
export { rocetsLanguage } from "./language.js";
export { RocetsErrorCode, lintRocets, type RocetsDiagnostic } from "./lints/index.js";
export * from "./ml/rocets-rlvr-benchmark.js";

export * from "./indexing.js";
export * from "./lsp-actions.js";
export {
  executeRocetsAction,
  getRocetsDocumentSymbols,
  getRocetsHover,
  validateRocets,
  type LspDiagnostic,
  type LspDocumentSymbol,
  type LspHover,
  type LspPosition,
  type LspRange,
} from "./lsp.js";
export { parseRocetsDeck } from "./parser/deck-parser.js";
export { parseRocetsMap } from "./parser/map-parser.js";
export { rocetsToModelica, rocetsToSsp } from "./projections/index.js";
export {
  compileRocetsRoutineStep,
  lowerRocetsRoutineToDae,
  validateRocetsFortranRoutine,
} from "./script/user-routines.js";
export {
  simulateRocetsTransient,
  solveRocetsBalance,
  type RocetsBalanceResult,
  type RocetsTransientPoint,
  type RocetsTransientResult,
} from "./solver/index.js";
export {
  calculateBartzHeatTransfer,
  evaluateCombustionCEA,
  evaluateNozzlePerformance,
  getFluidProperties,
  type CEACombustionResult,
  type FluidProperties,
  type NozzleGasDynamics,
} from "./thermo/index.js";
export type {
  RocetsComponent,
  RocetsConnection,
  RocetsEngineModel,
  RocetsPerformanceMap,
  RocetsPort,
} from "./types.js";

// SPDX-License-Identifier: AGPL-3.0-or-later

export * from "./catalog/index.js";
export {
  easy5ToDae,
  lowerEasy5ToDae,
  resolveEasy5SchemaParamDefaults,
  type Easy5DaeLoweringResult,
  type Easy5ToDaeOptions,
} from "./dae/index.js";
export {
  buildEasy5DiagramData,
  renderEasy5SchematicSvg,
  renderEasy5SchematicSvg as renderEasy5SvgDiagram,
  type AntvEdge,
  type AntvGraphData,
  type AntvNode,
} from "./diagram/easy5-diagram.js";
export * from "./grammar/index.js";
export { easy5Language } from "./language.js";

export { getEasy5Model, indexEasy5Document } from "./indexing.js";
export {
  buildModelEvaluator,
  computeBodePlot,
  computeBodePlot as computeEasy5FrequencyResponse,
  computeEigenvalues,
  linearizeEasy5,
  trimEasy5,
  type EvaluatorContext,
  type TrimResult,
} from "./linear/index.js";
export { Easy5ErrorCode, lintEasy5, type Easy5Diagnostic } from "./lints/index.js";
export * from "./lsp-actions.js";
export {
  executeEasy5Action,
  getEasy5DocumentSymbols,
  getEasy5Hover,
  validateEasy5,
  type LspDiagnostic,
  type LspDocumentSymbol,
  type LspHover,
  type LspPosition,
  type LspRange,
} from "./lsp.js";
export { parseEasy5 } from "./parser/easy5-parser.js";
export { parseEasy5Table } from "./parser/table-parser.js";
export { easy5ToModelica, easy5ToSsp } from "./projections/index.js";
export {
  compileUserComponentStep,
  compileUserComponentWasmStep,
  lowerUserComponentToDae,
  validateUserFortranCode,
} from "./script/user-code.js";
export * from "./tgg/index.js";
export type {
  BodeChannelData,
  BodePlotData,
  Easy5AnalysisDirectives,
  Easy5Component,
  Easy5Connection,
  Easy5LinearConfig,
  Easy5Model,
  Easy5Port,
  Easy5SimulationConfig,
  Easy5Table,
  LinearSystemModel,
  PortKind,
  SystemEigenvalue,
} from "./types.js";

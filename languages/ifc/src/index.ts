// SPDX-License-Identifier: AGPL-3.0-or-later

export * from "./api/index.js";
export * from "./dae/index.js";
export * from "./diagram.js";
export * from "./diff-bcf.js";
export * from "./errors.js";
export * from "./ifc-utils.js";
export * from "./indexing.js";
export * from "./interop/index.js";
export * from "./language.js";
export { default } from "./language.js";
export * from "./lifecycle/index.js";
export * from "./lints/index.js";
export {
  IFC_ENTITY_SCHEMA,
  formatIfcDocument,
  getIfcCodeActions,
  getIfcCodeLenses,
  getIfcCompletions,
  getIfcDefinition,
  getIfcDocumentSymbols,
  getIfcHover,
  getIfcReferences,
  getIfcSignatureHelp,
  scanIfcEntities as scanIfcLspEntities,
  splitIfcArgs,
  unquoteIfcString,
  type IfcCodeAction,
  type IfcCodeLensContext,
  type IfcCompletionItem,
  type IfcDocumentSymbol,
  type IfcEntitySchemaEntry,
  type IfcLspLocation,
  type IfcLspPosition,
  type IfcLspRange,
  type IfcScannedEntity,
  type IfcSchemaParam,
} from "./lsp-providers.js";
export * from "./ml/ifc-rlvr-benchmark.js";
export * from "./multiphysics/index.js";
export * from "./repair/index.js";
export * from "./schema-gen/index.js";
export * from "./schema.js";
export * from "./semantic-tokens.js";
export * from "./streaming-indexer.js";
export * from "./tessellator.js";
export * from "./tgg/index.js";
export * from "./types.js";
export * from "./verification/index.js";
export * from "./writeback.js";

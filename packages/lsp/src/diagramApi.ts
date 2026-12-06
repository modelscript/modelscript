// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Unified Diagram API dispatch layer.
// Routes diagram requests to language-specific backends (Modelica / SysML2 / Generic DSL / Domain builders)
// based on the document URI.

export {
  ModelicaDiagramBackend,
  computeMinimalTextEdit,
  deduplicateAndSort,
  processDiagramEditBatch,
  type DiagramBackend,
  type ModelicaBackendDeps,
} from "./diagram/modelica-diagram-backend.js";

export { Owl2DiagramBackend, type Owl2BackendDeps } from "@modelscript/owl2/diagram";
export { SysML2DiagramBackend, type SysML2BackendDeps } from "@modelscript/sysml2/diagram-backend";

export type {
  DiagramDispatchDeps,
  DiagramScopeResolverLike,
  DiagramSymbolIndexLike,
  GenericDSLBackendDeps,
  GenericDiagramConfigLike,
  RawAstDataLike,
} from "./diagram/diagram-api-types.js";
export { maskComments } from "./diagram/diagram-edit-helpers.js";
export { createDiagramDispatch, getUnifiedIndexFromDeps } from "./diagram/domain-diagram-dispatch.js";
export { GenericDSLDiagramBackend } from "./diagram/generic-dsl-diagram-backend.js";

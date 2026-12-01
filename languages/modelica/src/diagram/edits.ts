// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Diagram-to-code edit computation.
// Ported from editor's editor.tsx (getPlacementEdit, getConnectEdits,
// handleEdgeDelete, handleComponentsDelete) to produce LSP TextEdit arrays.

export {
  buildFallbackClassInstance,
  computeMinimalNonOverlappingEdits,
  findBalancedClose,
  healStrandedClassAnnotationsInText,
  maskModelicaCommentsAndStrings,
  scanModelicaClassLayout,
} from "./scanner.js";

export { computeComponentsDelete } from "./edits/component-delete.js";
export { computeConnectInsert, computeConnectRemove, computeEdgePointEdits } from "./edits/connect-and-edge-edits.js";
export {
  applyEditsToText,
  deduplicateAndSort,
  findMatchingParen,
  findStatementSemicolon,
  formatModelicaIdentifier,
  stripModelicaIdentQuotes,
} from "./edits/identifiers-and-text.js";
export {
  computeComponentInsert,
  computeCoordinateSystemEdits,
  planModelicaEditsOnSession,
  type ComponentIconCoordinateSystem,
  type CoordinateSystemEditOptions,
} from "./edits/insert-and-session.js";
export { computeDescriptionEdit, computeNameEdit } from "./edits/name-and-description-edits.js";
export { computeParameterEdit } from "./edits/parameter-edits.js";
export { computePlacementEdits } from "./edits/placement-edits.js";
export { validatePostEditModelicaSyntax } from "./edits/syntax-validation.js";

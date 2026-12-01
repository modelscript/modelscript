// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Barrel entry point for PSS/E Language Server Protocol providers, diagnostics,
 * navigation, refactoring, actions, and diagram CST editing helpers.
 */

export { validatePsse } from "./lsp/diagnostics.js";
export { createPsseCstSession } from "./lsp/diagram-helpers.js";
export {
  addPsseDiagramComponent,
  connectPsseDiagramBuses,
  deletePsseDiagramComponents,
  disconnectPsseDiagramBuses,
  planPsseStructuralEditsOnSession,
} from "./lsp/diagram-structural.js";
export {
  applyPsseDiagramWriteback,
  planPsseOptimisticEditsOnSession,
  planPsseWritebackIntoTransaction,
} from "./lsp/diagram-writeback.js";
export { getPsseCompletions, getPsseHover, getPsseInlayHints } from "./lsp/hover-and-completion.js";
export {
  executePsseAction,
  formatPsseDocument,
  getPsseCodeActions,
  getPsseRenameEdits,
} from "./lsp/refactoring-and-actions.js";
export { getPsseDefinition, getPsseDocumentSymbols, getPsseReferences } from "./lsp/symbols-and-navigation.js";
export {
  LspSymbolKind,
  type LspCodeAction,
  type LspCompletionItem,
  type LspDiagnostic,
  type LspDocumentSymbol,
  type LspHover,
  type LspInlayHint,
  type LspLocation,
  type LspPosition,
  type LspRange,
  type LspTextEdit,
  type LspWorkspaceEdit,
} from "./lsp/types.js";

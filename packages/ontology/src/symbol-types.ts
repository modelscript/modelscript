// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Structural interfaces matching `@modelscript/runtime`'s `SymbolId`, `SymbolKind`,
 * `SymbolEntry`, and `SymbolIndex` so `@modelscript/ontology` stays dependency-free
 * while remaining mutually assignable with core runtime symbol tables.
 */

export type OntologySymbolKind = string;
export type OntologySymbolId = number;

export interface OntologySymbolEntry {
  id: OntologySymbolId;
  kind: OntologySymbolKind;
  name: string;
  ruleName: string;
  namePath: string;
  startOffset: number;
  endOffset: number;
  parentId: OntologySymbolId | null;
  exports: string[];
  inherits: string[];
  metadata: Record<string, unknown>;
  fieldRanges?: Record<string, { startOffset: number; endOffset: number }> | undefined;
  fieldName: string | null;
  resourceId?: string | undefined;
  documentUri?: string | undefined;
  language?: string | undefined;
  merkleLow?: number | undefined;
  merkleHigh?: number | undefined;
}

export interface OntologySymbolIndex {
  symbols: Map<OntologySymbolId, OntologySymbolEntry>;
  byName: Map<string, OntologySymbolId[]>;
  childrenOf: Map<OntologySymbolId | null, OntologySymbolId[]>;
  symbolsByResource?: Map<string, OntologySymbolId[]> | undefined;
  lastChangedIds?: Set<OntologySymbolId> | undefined;
}

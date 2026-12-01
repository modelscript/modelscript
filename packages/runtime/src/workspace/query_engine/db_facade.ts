// SPDX-License-Identifier: AGPL-3.0-or-later

import type { TaxonomyIndex } from "@modelscript/dsl";
import type {
  ExpressionEvaluator,
  LanguageDomainId,
  ParityReport,
  QueryDB,
  Revision,
  ShapeBinding,
  SpecializationArgs,
  SymbolEntry,
  SymbolId,
  SymbolIndex,
} from "../../runtime.js";
import { type DependencyTracker, stableStringifyArgs } from "./types.js";

export interface QueryDBEngineHost {
  currentRevision: Revision;
  index: SymbolIndex;
  activeTracker: DependencyTracker | null;
  evaluator: ExpressionEvaluator | null;
  taxonomy: TaxonomyIndex;
  specializationBases: Map<SymbolId, SymbolId>;
  specializationArgs: Map<SymbolId, SpecializationArgs>;
  virtualChildrenOf: Map<SymbolId, SymbolEntry[]>;
  ensureFQNIndexed(fqn: string): void;
  resolveEntry(id: SymbolId): SymbolEntry | undefined;
  allEntries(): IterableIterator<SymbolEntry>;
  fetch(queryName: string, symbolId: SymbolId, argsHash?: string, args?: Record<string, unknown>): unknown;
  resolvePolyglotSymbol(fqn: string, targetDomain?: LanguageDomainId): SymbolId | null;
  crossDomainBinding(symbolId: SymbolId): SymbolId[];
  physicalQuantityParity(modelicaVarId: SymbolId, sysmlAttrId: SymbolId): ParityReport;
  geometricShapeBinding(cadSymbolId: SymbolId, feaMeshId: SymbolId): ShapeBinding;
  getDomainRevision(domain: LanguageDomainId): Revision;
  hasDomainChanged(domain: LanguageDomainId, sinceRevision: Revision): boolean;
  specializeSymbol<T = unknown>(baseId: SymbolId, args: SpecializationArgs<T>): SymbolId;
  getCstText(startOffset: number, endOffset: number, entry?: SymbolEntry): string | null;
  getCstNode(id: SymbolId): unknown | null;
  getCstNodeRange(startOffset: number, endOffset: number, entry?: SymbolEntry): unknown | null;
  verification3DOverlay<T = unknown>(symbolId: SymbolId): T;
  flushVolatile(): void;
  clearMemos(): void;
}

/**
 * Builds either the Salsa dependency-tracked `QueryDB` facade (`tracked = true`)
 * or the untracked external `QueryDB` facade (`tracked = false`).
 */
export function buildQueryDBFacade(engine: QueryDBEngineHost, tracked: boolean): QueryDB {
  const tracker = () => (tracked ? engine.activeTracker : null);

  const collectChildren = (id: SymbolId, fieldName?: string): SymbolEntry[] => {
    const t = tracker();
    if (t) t.recordInput(id);
    const results: SymbolEntry[] = [];
    const lookupId = engine.specializationBases.get(id) ?? id;
    if (t && lookupId !== id) t.recordInput(lookupId);
    if (lookupId === null || lookupId === undefined || lookupId === 0) {
      const seen = new Set<SymbolId>();
      for (const rootKey of [0, null] as (SymbolId | null)[]) {
        const childIds = engine.index.childrenOf.get(rootKey as SymbolId);
        if (childIds) {
          for (const cid of childIds) {
            if (!seen.has(cid)) {
              seen.add(cid);
              const entry = engine.resolveEntry(cid);
              if (entry && (fieldName === undefined || entry.fieldName === fieldName)) {
                if (t) t.recordInput(cid);
                results.push(entry);
              }
            }
          }
        }
      }
    } else {
      const childIds = engine.index.childrenOf.get(lookupId);
      if (childIds) {
        for (const cid of childIds) {
          const entry = engine.resolveEntry(cid);
          if (entry && (fieldName === undefined || entry.fieldName === fieldName)) {
            if (t) t.recordInput(cid);
            results.push(entry);
          }
        }
      }
    }
    const vChildren = engine.virtualChildrenOf.get(id);
    if (vChildren) {
      for (const vEntry of vChildren) {
        if (fieldName === undefined || vEntry.fieldName === fieldName) {
          if (t) t.recordInput(vEntry.id);
          results.push(vEntry);
        }
      }
    }
    return results;
  };

  const db: QueryDB = {
    ensureFQNIndexed(fqn: string): void {
      engine.ensureFQNIndexed(fqn);
    },

    getRevision(): Revision {
      return engine.currentRevision;
    },

    symbol(id: SymbolId): SymbolEntry | undefined {
      const t = tracker();
      if (t) t.recordInput(id);
      return engine.resolveEntry(id);
    },

    childrenOf(id: SymbolId): SymbolEntry[] {
      return collectChildren(id);
    },

    childrenOfField(id: SymbolId, fieldName: string): SymbolEntry[] {
      return collectChildren(id, fieldName);
    },

    parentOf(id: SymbolId): SymbolEntry | undefined {
      const entry = tracked ? this.symbol(id) : engine.resolveEntry(id);
      if (!entry || entry.parentId === null) return undefined;
      return tracked ? this.symbol(entry.parentId) : engine.resolveEntry(entry.parentId);
    },

    exportsOf(id: SymbolId): SymbolEntry[] {
      return this.childrenOf(id);
    },

    query<T = unknown>(queryName: string, id: SymbolId): T {
      return engine.fetch(queryName, id) as T;
    },

    byName(name: string): SymbolEntry[] {
      const t = tracker();
      if (t) t.recordByName(name);
      const ids = engine.index.byName.get(name);
      if (!ids) return [];
      return ids
        .map((id: SymbolId) => {
          if (t) t.recordInput(id);
          return engine.resolveEntry(id);
        })
        .filter(Boolean) as SymbolEntry[];
    },

    allEntries(): SymbolEntry[] {
      const t = tracker();
      const entries = Array.from(engine.allEntries());
      if (t) {
        t.recordAllEntries();
        for (const e of entries) t.recordInput(e.id);
      }
      return entries;
    },

    resolvePolyglotSymbol(fqn: string, targetDomain?: LanguageDomainId): SymbolId | null {
      const t = tracker();
      if (t) {
        t.recordByName(fqn);
        const segments = fqn
          .trim()
          .split(/::|\.|\/\//)
          .filter((s) => s.length > 0);
        if (segments.length > 0) {
          t.recordByName(segments[segments.length - 1]!);
        }
      }
      return engine.resolvePolyglotSymbol(fqn, targetDomain);
    },

    crossDomainBinding(symbolId: SymbolId): SymbolId[] {
      const t = tracker();
      if (t) {
        t.recordInput(symbolId);
        t.recordByName("__tgg_correspondence__");
        const entry = engine.resolveEntry(symbolId);
        if (entry?.name) t.recordByName(entry.name);
      }
      const results = engine.crossDomainBinding(symbolId);
      if (t) {
        for (const rid of results) {
          t.recordInput(rid);
        }
      }
      return results;
    },

    physicalQuantityParity(modelicaVarId: SymbolId, sysmlAttrId: SymbolId): ParityReport {
      const t = tracker();
      if (t) {
        t.recordInput(modelicaVarId);
        t.recordInput(sysmlAttrId);
      }
      return engine.physicalQuantityParity(modelicaVarId, sysmlAttrId);
    },

    geometricShapeBinding(cadSymbolId: SymbolId, feaMeshId: SymbolId): ShapeBinding {
      const t = tracker();
      if (t) {
        t.recordInput(cadSymbolId);
        t.recordInput(feaMeshId);
      }
      return engine.geometricShapeBinding(cadSymbolId, feaMeshId);
    },

    getDomainRevision(domain: LanguageDomainId): Revision {
      const t = tracker();
      if (t) t.recordDomain(domain);
      return engine.getDomainRevision(domain);
    },

    hasDomainChanged(domain: LanguageDomainId, sinceRevision: Revision): boolean {
      const t = tracker();
      if (t) t.recordDomain(domain);
      return engine.hasDomainChanged(domain, sinceRevision);
    },

    queryWith<T = unknown>(queryName: string, id: SymbolId, args: Record<string, unknown>, hashOverride?: string): T {
      const argsHash = stableStringifyArgs(args, hashOverride);
      return engine.fetch(queryName, id, argsHash, args) as T;
    },

    specialize<T = unknown>(baseId: SymbolId, args: SpecializationArgs<T>): SymbolId {
      const t = tracker();
      if (t) t.recordInput(baseId);
      return engine.specializeSymbol(baseId, args);
    },

    argsOf<T = unknown>(id: SymbolId): SpecializationArgs<T> | null {
      return (engine.specializationArgs.get(id) as SpecializationArgs<T>) ?? null;
    },

    baseOf(id: SymbolId): SymbolId | null {
      return engine.specializationBases.get(id) ?? null;
    },

    evaluate(expression: unknown, scopeId?: SymbolId | null): unknown {
      if (!engine.evaluator) {
        throw new Error("No expression evaluator configured on the QueryEngine");
      }
      const t = tracker();
      if (t && scopeId) t.recordInput(scopeId);
      const scope = scopeId ? (engine.resolveEntry(scopeId) ?? null) : null;
      return engine.evaluator(expression, scope, this);
    },

    cstText(startOffset: number, endOffset: number, entry?: SymbolEntry): string | null {
      const t = tracker();
      if (t && entry) t.recordInput(entry.id);
      return engine.getCstText(startOffset, endOffset, entry);
    },

    cstNode(id: SymbolId): unknown | null {
      const t = tracker();
      if (t) t.recordInput(id);
      return engine.getCstNode(id);
    },

    cstNodeRange(startOffset: number, endOffset: number, entry?: SymbolEntry): unknown | null {
      const t = tracker();
      if (t && entry) t.recordInput(entry.id);
      return engine.getCstNodeRange(startOffset, endOffset, entry);
    },

    ...(tracked
      ? {}
      : {
          verification3DOverlay<T = unknown>(symbolId: SymbolId): T {
            return engine.verification3DOverlay<T>(symbolId);
          },
        }),

    flushVolatile(): void {
      engine.flushVolatile();
    },

    clearMemos(): void {
      engine.clearMemos();
    },

    taxonomy: engine.taxonomy,
  };

  return db;
}

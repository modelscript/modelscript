// SPDX-License-Identifier: AGPL-3.0-or-later

import type { QueryFn, QueryHooks, Revision, SymbolEntry, SymbolId, SymbolIndex } from "../../runtime.js";
import { type LintDiagnostic, type LintResult, QueryCancelledError } from "./types.js";

export const LINT_PREFIX = "lint__";

export interface LintHost {
  index: SymbolIndex;
  currentRevision: Revision;
  hooksByRule: Map<string, QueryHooks>;
  lintCache: Map<string, Map<SymbolId, LintDiagnostic[]>>;
  dirtyLintSymbols: Map<string, Set<SymbolId>>;
  lintCacheRevision: Map<string, Revision>;
  lintFailuresBySymbol: Map<
    SymbolId,
    Array<{ symbolId: SymbolId; symbolName: string; lintName: string; message: string }>
  >;
  resolveEntry(id: SymbolId): SymbolEntry | undefined;
  getCstNode(id: SymbolId): unknown | null;
  fetch(queryName: string, symbolId: SymbolId): unknown;
}

/** Executes all `lint__*` query hooks registered for `symbolId`'s grammar rule. */
export function runLintsForSymbol(host: LintHost, symbolId: SymbolId): { lintName: string; result: LintResult }[] {
  host.lintFailuresBySymbol.delete(symbolId);
  const entry = host.resolveEntry(symbolId);
  if (!entry) return [];
  const hooks = host.hooksByRule.get(entry.ruleName);
  if (!hooks) return [];

  const results: { lintName: string; result: LintResult }[] = [];
  for (const key of Object.keys(hooks)) {
    if (!key.startsWith(LINT_PREFIX)) continue;
    const lintName = key.slice(LINT_PREFIX.length);
    try {
      const result = host.fetch(key, symbolId) as LintResult | LintResult[] | null;
      if (result) {
        if (Array.isArray(result)) {
          for (const r of result) results.push({ lintName, result: r });
        } else {
          results.push({ lintName, result });
        }
      }
    } catch (e: unknown) {
      const errObj = e instanceof Error ? e : null;
      const errMsg = errObj?.message ? String(errObj.message) : String(e);
      let list = host.lintFailuresBySymbol.get(symbolId);
      if (!list) {
        list = [];
        host.lintFailuresBySymbol.set(symbolId, list);
      }
      list.push({
        symbolId,
        symbolName: entry.name,
        lintName,
        message: errMsg,
      });
      console.warn(`[lint] ${lintName} failed for ${entry.name}: ${errObj?.stack ?? String(e)}`);
    }
  }
  return results;
}

/** Registers an incremental lint hook on `hooksByRule`. */
export function registerLintHookOnMap(
  hooksByRule: Map<string, QueryHooks>,
  ruleName: string,
  lintName: string,
  fn: QueryFn,
): void {
  let hooks = hooksByRule.get(ruleName);
  if (!hooks) {
    hooks = {};
    hooksByRule.set(ruleName, hooks);
  }
  const hookKey = lintName.startsWith(LINT_PREFIX) ? lintName : `${LINT_PREFIX}${lintName}`;
  hooks[hookKey] = fn;
}

/**
 * Resolves the precise character offset range for a `LintResult` against its `SymbolEntry`.
 */
export function resolveLintDiagnosticRange(
  host: LintHost,
  entry: SymbolEntry,
  result: LintResult,
): { startOffset: number; endOffset: number } {
  const entryStart = entry.startOffset;
  const entryEnd = entry.endOffset;
  const rStart = result.startOffset;
  const rEnd = result.endOffset;
  const isWholeEntryRange = rStart === entryStart && rEnd === entryEnd;

  const trimWithinEntry = (s: number, e: number): { startOffset: number; endOffset: number } => {
    if (e <= s + 1) return { startOffset: s, endOffset: e };
    const cstText = (host.getCstNode(entry.id) as { text?: string } | null)?.text;
    if (!cstText || s < entryStart || e > entryStart + cstText.length) {
      return { startOffset: s, endOffset: e };
    }
    let relS = s - entryStart;
    let relE = e - entryStart;
    while (relS < relE - 1 && (cstText[relS] === " " || cstText[relS] === "\t")) {
      relS++;
    }
    while (
      relE > relS + 1 &&
      (cstText[relE - 1] === " " ||
        cstText[relE - 1] === "\t" ||
        cstText[relE - 1] === "\r" ||
        cstText[relE - 1] === "\n")
    ) {
      relE--;
    }
    return { startOffset: entryStart + relS, endOffset: entryStart + relE };
  };

  if (rStart !== undefined && rEnd !== undefined && rEnd >= rStart && !isWholeEntryRange) {
    return trimWithinEntry(rStart, rEnd);
  }

  const fieldRange = result.field ? entry.fieldRanges?.[result.field] : undefined;
  if (fieldRange) {
    return trimWithinEntry(fieldRange.startOffset, fieldRange.endOffset);
  }

  const fallbackField =
    entry.fieldRanges?.["declaredName"] ??
    entry.fieldRanges?.["name"] ??
    entry.fieldRanges?.["id"] ??
    entry.fieldRanges?.["typeName"];
  if (fallbackField) {
    return trimWithinEntry(fallbackField.startOffset, fallbackField.endOffset);
  }

  const cstText = (host.getCstNode(entry.id) as { text?: string } | null)?.text;
  if (cstText) {
    const leadMatch = cstText.match(/^[A-Za-z_][A-Za-z0-9_]*/);
    if (leadMatch) {
      return {
        startOffset: entryStart,
        endOffset: entryStart + leadMatch[0].length,
      };
    }
  }

  return {
    startOffset: entryStart,
    endOffset: entryEnd,
  };
}

/**
 * Synchronously runs all registered `lint__*` hooks across all symbols (or `resourceId`).
 */
export function runAllLintsSync(host: LintHost, resourceId?: string): LintDiagnostic[] {
  const diagnostics: LintDiagnostic[] = [];
  let symbolsToCheck: Iterable<[SymbolId, SymbolEntry]>;

  if (resourceId && host.index.symbolsByResource) {
    const resourceSymbolIds = host.index.symbolsByResource.get(resourceId);
    if (!resourceSymbolIds) return diagnostics;
    symbolsToCheck = resourceSymbolIds
      .map((id: SymbolId): [SymbolId, SymbolEntry | undefined] => [id, host.index.symbols.get(id)])
      .filter((pair): pair is [SymbolId, SymbolEntry] => pair[1] !== undefined);
  } else {
    symbolsToCheck = host.index.symbols;
  }

  for (const [id, entry] of symbolsToCheck) {
    if (resourceId && entry.resourceId !== resourceId) continue;
    for (const { lintName, result } of runLintsForSymbol(host, id)) {
      const { startOffset, endOffset } = resolveLintDiagnosticRange(host, entry, result);
      diagnostics.push({
        symbolId: id,
        startOffset,
        endOffset,
        message: result.message,
        severity: result.severity,
        lintName,
        code: result.code,
        ...(result.rule ? { rule: result.rule } : {}),
        ...(result.tags && result.tags.length > 0 ? { tags: result.tags } : {}),
        ...(result.relatedInformation && result.relatedInformation.length > 0
          ? { relatedInformation: result.relatedInformation }
          : {}),
      });
    }
  }
  return diagnostics;
}

/**
 * Incrementally evaluates dirty `lint__*` hooks asynchronously with cooperative yielding
 * and optional viewport-first prioritization.
 */
export async function runAllLintsIncrementalAsync(
  host: LintHost,
  resourceId?: string,
  yieldFn?: () => Promise<boolean>,
  viewportRange?: {
    startOffset?: number | undefined;
    endOffset?: number | undefined;
  },
): Promise<LintDiagnostic[]> {
  const cacheKey = resourceId ?? "__all__";
  const norm = (u: string) => u.replace(/^([a-z0-9+-]+):\/{1,3}/i, "$1:///");
  const targetNorm = resourceId ? norm(resourceId) : undefined;
  let perSymbolCache = host.lintCache.get(cacheKey);
  let cacheDirtySet = host.dirtyLintSymbols.get(cacheKey);

  if (!perSymbolCache || !cacheDirtySet) {
    perSymbolCache = new Map();
    host.lintCache.set(cacheKey, perSymbolCache);
    if (resourceId) {
      const resIds =
        host.index.symbolsByResource?.get(resourceId) ??
        (targetNorm ? host.index.symbolsByResource?.get(targetNorm) : undefined);
      if (resIds) {
        cacheDirtySet = new Set(resIds);
      } else {
        cacheDirtySet = new Set<SymbolId>();
        for (const [id, entry] of host.index.symbols) {
          if (entry.resourceId && (entry.resourceId === resourceId || norm(entry.resourceId) === targetNorm)) {
            cacheDirtySet.add(id);
          }
        }
      }
    } else {
      cacheDirtySet = new Set(host.index.symbols.keys());
    }
    host.dirtyLintSymbols.set(cacheKey, cacheDirtySet);
  }

  const symbolsToRelint: [SymbolId, SymbolEntry][] = [];

  for (const id of cacheDirtySet) {
    const entry = host.index.symbols.get(id);
    if (!entry) {
      cacheDirtySet.delete(id);
      perSymbolCache.delete(id);
      continue;
    }
    if (resourceId && entry.resourceId !== resourceId) {
      if (!entry.resourceId || norm(entry.resourceId) !== targetNorm) {
        cacheDirtySet.delete(id);
        continue;
      }
    }
    symbolsToRelint.push([id, entry]);
  }

  if (viewportRange && symbolsToRelint.length > 1) {
    const vpStart = viewportRange.startOffset ?? 0;
    const vpEnd = viewportRange.endOffset ?? Infinity;
    const inViewport: [SymbolId, SymbolEntry][] = [];
    const outViewport: [SymbolId, SymbolEntry][] = [];
    for (const pair of symbolsToRelint) {
      const entry = pair[1];
      const entryStart = entry.startOffset;
      const entryEnd = entry.endOffset;
      if (entryStart <= vpEnd && entryEnd >= vpStart) {
        inViewport.push(pair);
      } else {
        outViewport.push(pair);
      }
    }
    symbolsToRelint.length = 0;
    symbolsToRelint.push(...inViewport, ...outViewport);
  }

  for (const [id, entry] of symbolsToRelint) {
    if (yieldFn && (await yieldFn())) {
      throw new QueryCancelledError();
    }
    const diags: LintDiagnostic[] = [];
    for (const { lintName, result } of runLintsForSymbol(host, id)) {
      const { startOffset, endOffset } = resolveLintDiagnosticRange(host, entry, result);
      diags.push({
        symbolId: id,
        startOffset,
        endOffset,
        message: result.message,
        severity: result.severity,
        lintName,
        code: result.code,
        ...(result.rule ? { rule: result.rule } : {}),
        ...(result.tags && result.tags.length > 0 ? { tags: result.tags } : {}),
        ...(result.relatedInformation && result.relatedInformation.length > 0
          ? { relatedInformation: result.relatedInformation }
          : {}),
      });
    }
    perSymbolCache.set(id, diags);
    cacheDirtySet.delete(id);
  }

  host.lintCacheRevision.set(cacheKey, host.currentRevision);

  const allDiags: LintDiagnostic[] = [];
  for (const diags of perSymbolCache.values()) {
    allDiags.push(...diags);
  }
  return allDiags;
}

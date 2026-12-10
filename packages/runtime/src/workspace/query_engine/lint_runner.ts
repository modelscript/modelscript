// SPDX-License-Identifier: AGPL-3.0-or-later

import type { QueryDB, QueryFn, QueryHooks, Revision, SymbolEntry, SymbolId, SymbolIndex } from "../../runtime.js";
import { type LintDiagnostic, type LintResult, QueryCancelledError } from "./types.js";

export const LINT_PREFIX = "lint__";

/** Options controlling which `lint__*` hooks execute and how incremental results are cached. */
export interface RunLintsOptions {
  /** Optional predicate returning `true` for unprefixed lint hook names that should execute. */
  lintFilter?: ((lintName: string) => boolean) | undefined;
  /** Optional allow-list set of unprefixed lint hook names that should execute. */
  allowedLints?: ReadonlySet<string> | undefined;
  /** Optional cache key discriminator for incremental lint runs (prevents filtered runs from colliding with full runs). */
  cacheKey?: string | undefined;
  /** Optional tier names metadata used to derive a cache key discriminator when `cacheKey` is omitted. */
  tiers?: readonly string[] | undefined;
  /** When `true`, executes `lint__*` hooks directly via untracked `QueryDB` without per-hook Salsa `fetch` / memo allocation. */
  batchFastPath?: boolean | undefined;
}

let nextFilterFnId = 1;
const filterFnIds = new WeakMap<(lintName: string) => boolean, number>();

function resolveFilterCacheSuffix(options?: RunLintsOptions): string | null {
  if (!options) return null;
  if (options.cacheKey) return options.cacheKey;
  if (options.tiers && options.tiers.length > 0) {
    return `tiers:${[...new Set(options.tiers)].sort().join(",")}`;
  }
  const fnCacheKey = (options.lintFilter as ({ cacheKey?: string } & ((n: string) => boolean)) | undefined)?.cacheKey;
  if (fnCacheKey && !options.allowedLints) {
    return fnCacheKey;
  }
  const parts: string[] = [];
  if (options.allowedLints) {
    const sorted = Array.from(options.allowedLints).sort();
    let hash = 2166136261;
    for (const name of sorted) {
      for (let i = 0; i < name.length; i++) {
        hash ^= name.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
      hash ^= 0xff;
      hash = Math.imul(hash, 16777619);
    }
    parts.push(`set:${sorted.length}:${(hash >>> 0).toString(36)}`);
  }
  if (options.lintFilter) {
    if (fnCacheKey) {
      parts.push(fnCacheKey);
    } else {
      let id = filterFnIds.get(options.lintFilter);
      if (id === undefined) {
        id = nextFilterFnId++;
        filterFnIds.set(options.lintFilter, id);
      }
      parts.push(`fn:${id}`);
    }
  }
  return parts.length > 0 ? parts.join("|") : null;
}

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
  getQueryDB?(): QueryDB;
  runLintHookDirect?(hookKey: string, symbolId: SymbolId): unknown;
  checkCancelled?(): void;
}

interface CompiledRuleLintHook {
  key: string;
  lintName: string;
  queryFn: QueryFn | undefined;
}

function getFilteredLintHooksForRule(
  host: LintHost,
  ruleName: string,
  options: RunLintsOptions | undefined,
  ruleCache?: Map<string, CompiledRuleLintHook[]>,
): CompiledRuleLintHook[] {
  if (ruleCache) {
    const cached = ruleCache.get(ruleName);
    if (cached) return cached;
  }
  const hooks = host.hooksByRule.get(ruleName);
  const compiled: CompiledRuleLintHook[] = [];
  if (hooks) {
    const allowedLints = options?.allowedLints;
    const lintFilter = options?.lintFilter;
    for (const key of Object.keys(hooks)) {
      if (!key.startsWith(LINT_PREFIX)) continue;
      const lintName = key.slice(LINT_PREFIX.length);
      if (allowedLints && !allowedLints.has(lintName)) continue;
      if (lintFilter && !lintFilter(lintName)) continue;
      const rawQuery = hooks[key];
      const queryFn =
        typeof rawQuery === "function"
          ? rawQuery
          : rawQuery && typeof rawQuery === "object" && typeof rawQuery.execute === "function"
            ? rawQuery.execute
            : undefined;
      compiled.push({ key, lintName, queryFn });
    }
  }
  if (ruleCache) {
    ruleCache.set(ruleName, compiled);
  }
  return compiled;
}

function executeLintsForEntry(
  host: LintHost,
  entry: SymbolEntry,
  compiledHooks: CompiledRuleLintHook[],
  useFastPath: boolean,
  directDb: QueryDB | undefined,
): { lintName: string; result: LintResult }[] {
  if (host.lintFailuresBySymbol.size > 0) {
    host.lintFailuresBySymbol.delete(entry.id);
  }
  if (compiledHooks.length === 0) return [];
  const results: { lintName: string; result: LintResult }[] = [];
  for (let i = 0; i < compiledHooks.length; i++) {
    const { key, lintName, queryFn } = compiledHooks[i]!;
    try {
      let result: LintResult | LintResult[] | null;
      if (useFastPath) {
        if (directDb) {
          host.checkCancelled?.();
          result = queryFn ? (queryFn(directDb, entry) as LintResult | LintResult[] | null) : null;
        } else if (host.runLintHookDirect) {
          result = host.runLintHookDirect(key, entry.id) as LintResult | LintResult[] | null;
        } else {
          result = host.fetch(key, entry.id) as LintResult | LintResult[] | null;
        }
      } else {
        result = host.fetch(key, entry.id) as LintResult | LintResult[] | null;
      }
      if (result) {
        if (Array.isArray(result)) {
          for (const r of result) results.push({ lintName, result: r });
        } else {
          results.push({ lintName, result });
        }
      }
    } catch (e: unknown) {
      if (e instanceof QueryCancelledError) throw e;
      const errObj = e instanceof Error ? e : null;
      const errMsg = errObj?.message ? String(errObj.message) : String(e);
      let list = host.lintFailuresBySymbol.get(entry.id);
      if (!list) {
        list = [];
        host.lintFailuresBySymbol.set(entry.id, list);
      }
      list.push({
        symbolId: entry.id,
        symbolName: entry.name,
        lintName,
        message: errMsg,
      });
      console.warn(`[lint] ${lintName} failed for ${entry.name}: ${errObj?.stack ?? String(e)}`);
    }
  }
  return results;
}

function buildLintDiagnostic(host: LintHost, entry: SymbolEntry, lintName: string, result: LintResult): LintDiagnostic {
  const { startOffset, endOffset } = resolveLintDiagnosticRange(host, entry, result);
  return {
    symbolId: entry.id,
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
  };
}

/** Executes registered `lint__*` query hooks (or those matching `options`) for `symbolId`'s grammar rule. */
export function runLintsForSymbol(
  host: LintHost,
  symbolId: SymbolId,
  options?: RunLintsOptions,
): { lintName: string; result: LintResult }[] {
  if (host.lintFailuresBySymbol.size > 0) {
    host.lintFailuresBySymbol.delete(symbolId);
  }
  const entry = host.resolveEntry(symbolId);
  if (!entry) return [];
  const compiled = getFilteredLintHooksForRule(host, entry.ruleName, options);
  if (compiled.length === 0) return [];
  const useFastPath = Boolean(options?.batchFastPath);
  const directDb = useFastPath ? host.getQueryDB?.() : undefined;
  return executeLintsForEntry(host, entry, compiled, useFastPath, directDb);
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
 * Synchronously runs registered `lint__*` hooks across all symbols (or `resourceId`).
 */
export function runAllLintsSync(host: LintHost, resourceId?: string, options?: RunLintsOptions): LintDiagnostic[] {
  const diagnostics: LintDiagnostic[] = [];
  const useFastPath = Boolean(options?.batchFastPath);
  const directDb = useFastPath ? host.getQueryDB?.() : undefined;
  const ruleCache = new Map<string, CompiledRuleLintHook[]>();

  if (resourceId && host.index.symbolsByResource) {
    const resourceSymbolIds = host.index.symbolsByResource.get(resourceId);
    if (!resourceSymbolIds) return diagnostics;
    for (let i = 0; i < resourceSymbolIds.length; i++) {
      const id = resourceSymbolIds[i]!;
      const entry = host.index.symbols.get(id);
      if (!entry || entry.resourceId !== resourceId) continue;
      const compiled = getFilteredLintHooksForRule(host, entry.ruleName, options, ruleCache);
      if (compiled.length === 0) {
        if (host.lintFailuresBySymbol.size > 0) host.lintFailuresBySymbol.delete(id);
        continue;
      }
      for (const { lintName, result } of executeLintsForEntry(host, entry, compiled, useFastPath, directDb)) {
        diagnostics.push(buildLintDiagnostic(host, entry, lintName, result));
      }
    }
    return diagnostics;
  }

  for (const [id, entry] of host.index.symbols) {
    if (resourceId && entry.resourceId !== resourceId) continue;
    const compiled = getFilteredLintHooksForRule(host, entry.ruleName, options, ruleCache);
    if (compiled.length === 0) {
      if (host.lintFailuresBySymbol.size > 0) host.lintFailuresBySymbol.delete(id);
      continue;
    }
    for (const { lintName, result } of executeLintsForEntry(host, entry, compiled, useFastPath, directDb)) {
      diagnostics.push(buildLintDiagnostic(host, entry, lintName, result));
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
  options?: RunLintsOptions,
): Promise<LintDiagnostic[]> {
  const baseKey = resourceId ?? "__all__";
  const filterSuffix = resolveFilterCacheSuffix(options);
  const cacheKey = filterSuffix ? `${baseKey}::${filterSuffix}` : baseKey;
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

  const useFastPath = Boolean(options?.batchFastPath);
  const directDb = useFastPath ? host.getQueryDB?.() : undefined;
  const ruleCache = new Map<string, CompiledRuleLintHook[]>();

  for (const [id, entry] of symbolsToRelint) {
    if (yieldFn && (await yieldFn())) {
      throw new QueryCancelledError();
    }
    const compiled = getFilteredLintHooksForRule(host, entry.ruleName, options, ruleCache);
    if (compiled.length === 0) {
      if (host.lintFailuresBySymbol.size > 0) host.lintFailuresBySymbol.delete(id);
      perSymbolCache.set(id, []);
      cacheDirtySet.delete(id);
      continue;
    }
    const diags: LintDiagnostic[] = [];
    for (const { lintName, result } of executeLintsForEntry(host, entry, compiled, useFastPath, directDb)) {
      diags.push(buildLintDiagnostic(host, entry, lintName, result));
    }
    perSymbolCache.set(id, diags);
    cacheDirtySet.delete(id);
  }

  host.lintCacheRevision.set(cacheKey, host.currentRevision);

  const allDiags: LintDiagnostic[] = [];
  for (const diags of perSymbolCache.values()) {
    for (let i = 0; i < diags.length; i++) {
      allDiags.push(diags[i]!);
    }
  }
  return allDiags;
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import { ArenaQueryFlattener } from "@modelscript/modelica/flattener";
import type { DAEBuilder } from "@modelscript/runtime";
import type { LspContext } from "../../lsp-context.js";
import { lowerPolyglotToDae } from "../../services/polyglot-sim-dispatcher.js";
import { getCompositeName } from "../../utils/hierarchy-utils.js";

/** Resolved Modelica/polyglot class target descriptor. */
export interface ResolvedTargetClass {
  symbolId: number;
  className: string;
  classKind: string;
}

/**
 * Resolves the target simulatable class symbol in the unified workspace or Modelica workspace index.
 */
export function resolveTargetClass(context: LspContext, uri: string, className?: string): ResolvedTargetClass | null {
  const unifiedIndex = context.workspaceManager?.unifiedWorkspace?.getIndex?.() ?? {
    symbols: new Map(),
    byName: new Map(),
    childrenOf: new Map(),
  };
  const isSimulatableClassKind = (kind: string) => {
    const k = kind.toLowerCase();
    return k === "model" || k === "block" || k === "class";
  };

  const normUri = uri ? uri.replace(/^([a-z0-9+-]+):\/{1,3}/i, "$1:///") : "";
  const matchesUri = (resId?: string): boolean => {
    if (!resId || !uri) return false;
    if (resId === uri) return true;
    const rNorm = resId.replace(/^([a-z0-9+-]+):\/{1,3}/i, "$1:///");
    if (rNorm === normUri) return true;
    try {
      if (decodeURIComponent(resId) === decodeURIComponent(uri)) return true;
      if (decodeURIComponent(rNorm) === decodeURIComponent(normUri)) return true;
    } catch {
      // ignore
    }
    const resPath = resId.replace(/^[a-z0-9+-]+:\/{1,3}/i, "/");
    const uriPath = uri.replace(/^[a-z0-9+-]+:\/{1,3}/i, "/");
    if (resPath === uriPath) return true;
    try {
      if (decodeURIComponent(resPath) === decodeURIComponent(uriPath)) return true;
    } catch {
      // ignore
    }
    const resBase = resId.split("/").pop() || "";
    const uriBase = uri.split("/").pop() || "";
    if (resBase && uriBase && resBase === uriBase) return true;
    return false;
  };

  if (className) {
    const parts = className.split(".");
    const candidates = unifiedIndex.byName.get(parts[parts.length - 1]!);
    if (candidates && candidates.length > 0) {
      let firstMatch: ResolvedTargetClass | null = null;
      for (const id of candidates) {
        const entry = unifiedIndex.symbols.get(id);
        if (
          entry &&
          (entry.kind === "Class" || entry.kind === "Def") &&
          (entry.name === className || getCompositeName(entry, unifiedIndex) === className)
        ) {
          const candidate: ResolvedTargetClass = {
            symbolId: id,
            className: entry.name,
            classKind: (entry.metadata?.["classKind"] as string) ?? "class",
          };
          if (matchesUri(entry.resourceId)) {
            return candidate;
          }
          if (!firstMatch) firstMatch = candidate;
        }
      }
      if (firstMatch) return firstMatch;
    }
  }

  // Fallback: search for top-level class in the specified URI, preferring model/block/class over connector/record/type
  let fallbackUnified: ResolvedTargetClass | null = null;
  let preferredUnified: ResolvedTargetClass | null = null;
  for (const [id, entry] of unifiedIndex.symbols.entries()) {
    if (matchesUri(entry.resourceId) && (entry.kind === "Class" || entry.kind === "Def") && entry.parentId === null) {
      const classKind = (entry.metadata?.["classKind"] as string) ?? "class";
      const candidate: ResolvedTargetClass = { symbolId: id, className: entry.name, classKind };
      if (!fallbackUnified) fallbackUnified = candidate;
      if (isSimulatableClassKind(classKind)) {
        preferredUnified = candidate;
      }
    }
  }
  if (preferredUnified) return preferredUnified;

  // Second fallback: check language workspace index directly
  const wsIndex = context.workspaceManager?.getWorkspaceIndex("modelica");
  if (wsIndex?.unifiedIndex?.symbols) {
    if (className) {
      const wsCandidates = wsIndex.unifiedIndex.byName?.get(className);
      if (wsCandidates && wsCandidates.length > 0) {
        for (const id of wsCandidates) {
          const entry = wsIndex.unifiedIndex.symbols.get(id);
          if (entry && (entry.kind === "Class" || entry.kind === "Def")) {
            return {
              symbolId: id,
              className: entry.name,
              classKind: (entry.metadata?.["classKind"] as string) ?? "class",
            };
          }
        }
      }
    }
    let fallbackWs: ResolvedTargetClass | null = null;
    let preferredWs: ResolvedTargetClass | null = null;
    for (const [id, entry] of wsIndex.unifiedIndex.symbols.entries()) {
      if (matchesUri(entry.resourceId) && (entry.kind === "Class" || entry.kind === "Def") && entry.parentId === null) {
        const classKind = (entry.metadata?.["classKind"] as string) ?? "class";
        const candidate: ResolvedTargetClass = { symbolId: id, className: entry.name, classKind };
        if (!fallbackWs) fallbackWs = candidate;
        if (isSimulatableClassKind(classKind)) {
          preferredWs = candidate;
        }
      }
    }
    if (preferredWs) return preferredWs;
    if (fallbackWs) return fallbackWs;
  }

  return fallbackUnified;
}

/**
 * Resolves and flattens a Modelica target class into a `DAEBuilder` arena.
 */
export function flattenTargetClass(
  context: LspContext,
  uri: string,
  className?: string,
): { arena: DAEBuilder; target: ResolvedTargetClass } | { error: string } {
  const target = resolveTargetClass(context, uri, className);
  if (!target) {
    return { error: `No class definition found for '${className || uri}'` };
  }
  if (/\.(raw|dyr|sav|psse)($|\?|#)/i.test(uri) || target.className === "PsseCase") {
    return {
      error: `Class '${target.className}' is a PSS/E power grid case and cannot be flattened with the Modelica flattener.`,
    };
  }
  const sharedContext = context.parserService.sharedContext;
  let arena: DAEBuilder | null = null;
  const sharedCtx = sharedContext as unknown as {
    flattenArena?: (
      className: string,
      symbolId: unknown,
      uri: string,
      opts: { arrayMode: string; omcCompatibility?: boolean },
    ) => DAEBuilder | null;
  } | null;
  if (sharedCtx && typeof sharedCtx.flattenArena === "function") {
    try {
      arena = sharedCtx.flattenArena(target.className, target.symbolId, uri, {
        arrayMode: "scalarize",
        omcCompatibility: true,
      });
    } catch {
      arena = null;
    }
  }
  if (!arena) {
    const qe = context.workspaceManager?.getQueryEngine?.("modelica");
    if (qe) {
      try {
        const queryDB = qe.toQueryDB();
        const flattenOpts = { arrayMode: "scalarize" as const, omcCompatibility: true };
        const flattener = new ArenaQueryFlattener(queryDB, flattenOpts);
        let simClassId = target.symbolId;
        if (!qe.index?.symbols?.has(simClassId)) {
          const c = qe.index?.byName?.get(target.className);
          if (c && c.length > 0) simClassId = c[0]!;
        }
        arena = flattener.flatten(simClassId, null, flattenOpts);
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        return { error: `Failed to flatten class '${target.className}': ${msg}` };
      }
    }
  }
  if (!arena) {
    return { error: `Failed to flatten class '${target.className}'` };
  }
  return { arena, target };
}

/**
 * Polyglot-aware arena resolver for all 170 languages.
 * For non-Modelica documents, lowers directly via `lowerPolyglotToDae`;
 * for Modelica documents, uses `flattenTargetClass`.
 */
export async function flattenTargetClassOrPolyglot(
  context: LspContext,
  uri: string,
  className?: string,
): Promise<{ arena: DAEBuilder; target: ResolvedTargetClass; isPolyglot: boolean } | { error: string }> {
  const polyglot = await lowerPolyglotToDae(context, uri);
  if (polyglot.handled) {
    if ("arena" in polyglot) {
      return {
        arena: polyglot.arena,
        target: { symbolId: 0, className: polyglot.modelName, classKind: "model" },
        isPolyglot: true,
      };
    }
    return { error: polyglot.error };
  }
  const flat = flattenTargetClass(context, uri, className);
  if ("error" in flat) return flat;
  return { ...flat, isPolyglot: false };
}

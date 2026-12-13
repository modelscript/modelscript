// SPDX-License-Identifier: AGPL-3.0-or-later

import { ExprKind } from "@modelscript/dsl";
import { type DAEBuilder, type SymbolEntry, type SymbolId } from "@modelscript/runtime";
import { getShortClassSpecifierNode } from "../../../queries.js";
import { isDottedIdentifierChain, stripLeadingEquals } from "../../expressions/index.js";
import { collectExtendsMods } from "./modifications.js";
import { resolveRedeclarationType } from "./redeclare-and-alias.js";
import {
  getCstNode,
  getSymMeta,
  type ArrayDimRawEntry,
  type ComponentFlattener,
  type ComponentInstanceInfo,
  type ModArgData,
  type ParentModData,
  type ResolveNameFn,
  type ResolveSimpleNameFn,
} from "./types.js";

export interface SiblingFieldInfo {
  bindingText: string | null;
  rawDims: ArrayDimRawEntry[] | null;
  ownerScopeId: SymbolId;
  ownerPrefix: string;
  activeArgs: ModArgData[];
}

interface RedeclEntry {
  targetId: SymbolId;
  nestedArgs: ModArgData[];
}

function unwrapShortClassAlias(
  flattener: ComponentFlattener,
  startId: SymbolId,
): { targetId: SymbolId; aliasModArgs: ModArgData[] } {
  let curId = startId;
  const aliasModArgs: ModArgData[] = [];
  const visited = new Set<SymbolId>();
  while (!visited.has(curId)) {
    visited.add(curId);
    const curCst = getCstNode(flattener.db, curId);
    if (!getShortClassSpecifierNode(curCst)) break;
    const sym = flattener.db.symbol(curId);
    const meta = getSymMeta(sym);
    if (
      String(meta.classKind ?? meta.classPrefixes ?? "")
        .toLowerCase()
        .includes("type")
    ) {
      break;
    }
    const effMod = flattener.db.query<ParentModData | null>("effectiveModification", curId);
    if (effMod?.args?.length) {
      aliasModArgs.push(...effMod.args);
    }
    const baseSym = flattener.db.query<SymbolEntry | null>("resolvedBaseClass", curId);
    if (!baseSym || getSymMeta(baseSym).isPredefined) break;
    curId = baseSym.id;
  }
  return { targetId: curId, aliasModArgs };
}

function updateRedeclMap(
  flattener: ComponentFlattener,
  enclosingClassId: SymbolId,
  args: readonly ModArgData[],
  enclosingRedeclMap: ReadonlyMap<string, RedeclEntry>,
): Map<string, RedeclEntry> {
  const next = new Map<string, RedeclEntry>();
  for (const a of args) {
    if (!a || a.isBreak || !(a.isRedeclaration || a.redeclaredTypeSpecifier) || !a.redeclaredTypeSpecifier || !a.name) {
      continue;
    }
    const rhs = a.redeclaredTypeSpecifier.trim();
    const ownNested = a.nestedArgs ?? a.args ?? [];
    const inherited = !rhs.includes(".") ? enclosingRedeclMap.get(rhs) : undefined;
    if (inherited) {
      next.set(a.name, {
        targetId: inherited.targetId,
        nestedArgs: [...inherited.nestedArgs, ...ownNested],
      });
      continue;
    }
    const resolvedId = resolveRedeclarationType(flattener, a.evaluationScopeId ?? enclosingClassId, rhs);
    if (resolvedId != null) {
      const unwrapped = unwrapShortClassAlias(flattener, resolvedId);
      next.set(a.name, {
        targetId: unwrapped.targetId,
        nestedArgs: [...unwrapped.aliasModArgs, ...ownNested],
      });
    }
  }
  return next;
}

function resolveComponentClass(
  flattener: ComponentFlattener,
  curClassId: SymbolId,
  seg: string,
  compSym: SymbolEntry | undefined,
  compInst: ComponentInstanceInfo | null | undefined,
  redeclMap: ReadonlyMap<string, RedeclEntry>,
): { nextClassId: SymbolId | null; redeclNestedArgs: ModArgData[] } {
  const compRedecl = redeclMap.get(seg);
  if (compRedecl) {
    return { nextClassId: compRedecl.targetId, redeclNestedArgs: compRedecl.nestedArgs };
  }
  const typeSpec = compInst?.typeSpecifier?.trim();
  if (typeSpec && !typeSpec.includes(".")) {
    const typeRedecl = redeclMap.get(typeSpec);
    if (typeRedecl) {
      return { nextClassId: typeRedecl.targetId, redeclNestedArgs: typeRedecl.nestedArgs };
    }
  }
  let rawClassId: SymbolId | null = compSym
    ? (flattener.db.query<SymbolId | null>("classInstance", compSym.id) ??
      (typeSpec
        ? ((typeSpec.includes(".")
            ? flattener.db.query<ResolveNameFn | undefined>("resolveName", curClassId)?.(typeSpec)
            : flattener.db.query<ResolveSimpleNameFn | undefined>("resolveSimpleName", curClassId)?.(typeSpec)
          )?.id ?? null)
        : null))
    : null;
  if (rawClassId == null && typeSpec && !typeSpec.includes(".")) {
    const typeSym = flattener.db.query<ResolveSimpleNameFn | undefined>("resolveSimpleName", curClassId)?.(typeSpec);
    if (typeSym && (typeSym.kind === "Class" || typeSym.kind === "Package")) {
      rawClassId = typeSym.id;
    }
  }
  if (rawClassId == null) {
    return { nextClassId: null, redeclNestedArgs: [] };
  }
  const unwrapped = unwrapShortClassAlias(flattener, rawClassId);
  return { nextClassId: unwrapped.targetId, redeclNestedArgs: unwrapped.aliasModArgs };
}

/**
 * Resolves a dotted component/record path (e.g. `generator1.gUDynamics.guDynamics.pss.M` or
 * `gen58567.iEEEST.b`) against QueryDB starting from `scopeId`, propagating `extends`
 * modifications and `redeclare` type bindings across nested components even when the target
 * sibling has not yet been elaborated into `dae`.
 */
export function resolveSiblingFieldInDb(
  flattener: ComponentFlattener,
  scopeId: SymbolId | null | undefined,
  dottedPath: string,
  depth = 0,
): SiblingFieldInfo | null {
  if (!scopeId || depth > 8 || !dottedPath) return null;
  const parts = dottedPath.split(".").map((p) => p.replace(/\[[^\]]*\]/g, "").trim());
  if (parts.some((p) => !p)) return null;

  let curClassId: SymbolId | null | undefined = scopeId;
  let activeArgs: ModArgData[] = collectExtendsMods(flattener, scopeId);
  let redeclMap = updateRedeclMap(flattener, scopeId, activeArgs, new Map());

  for (let i = 0; i < parts.length; i++) {
    if (!curClassId) return null;
    const seg = parts[i]!;
    const matchingArg = activeArgs
      .slice()
      .reverse()
      .find((a) => !a.isBreak && a.name === seg);
    const elems: SymbolId[] = flattener.db.query<SymbolId[]>("instantiate", curClassId) ?? [];
    const compSymId = elems.find((eid: SymbolId) => flattener.db.symbol(eid)?.name === seg);
    const compSym: SymbolEntry | undefined =
      compSymId !== undefined
        ? flattener.db.symbol(compSymId)
        : flattener.db.childrenOf(curClassId).find((c) => c.kind === "Component" && c.name === seg);
    const compInst: ComponentInstanceInfo | null | undefined = compSym
      ? flattener.db.query<ComponentInstanceInfo>("componentInstance", compSym.id)
      : null;
    const rawBind = matchingArg?.value?.text ?? compInst?.modification?.bindingExpression?.text ?? null;
    const cleanBind = rawBind ? stripLeadingEquals(rawBind).trim() : null;

    if (i === parts.length - 1) {
      if (cleanBind && isDottedIdentifierChain(cleanBind)) {
        if (cleanBind.includes(".")) {
          const chained = resolveSiblingFieldInDb(flattener, scopeId, cleanBind, depth + 1);
          if (chained) return chained;
        } else if (cleanBind === seg && i > 0) {
          const parentPath = [...parts.slice(0, i - 1), cleanBind].join(".");
          const chained = resolveSiblingFieldInDb(flattener, scopeId, parentPath, depth + 1);
          if (chained) return chained;
        }
      }
      const rawDims = compSym ? flattener.db.query<ArrayDimRawEntry[] | null>("arrayDimensions", compSym.id) : null;
      const ownerPrefix = parts.slice(0, i).join(".");
      return { bindingText: cleanBind, rawDims, ownerScopeId: curClassId, ownerPrefix, activeArgs };
    }

    if (cleanBind && isDottedIdentifierChain(cleanBind)) {
      const targetPath = `${cleanBind}.${parts.slice(i + 1).join(".")}`;
      const chained = resolveSiblingFieldInDb(flattener, scopeId, targetPath, depth + 1);
      if (chained) return chained;
    }

    const { nextClassId, redeclNestedArgs } = resolveComponentClass(
      flattener,
      curClassId,
      seg,
      compSym,
      compInst,
      redeclMap,
    );
    if (!nextClassId) return null;

    const extMods = collectExtendsMods(flattener, nextClassId);
    const instanceMods = [
      ...redeclNestedArgs,
      ...(compInst?.modification?.args ?? []),
      ...(matchingArg?.nestedArgs ?? matchingArg?.args ?? []),
    ];
    const nextRedeclMap = updateRedeclMap(flattener, curClassId, [...extMods, ...instanceMods], redeclMap);
    activeArgs = [...extMods, ...instanceMods];
    redeclMap = nextRedeclMap;
    curClassId = nextClassId;
  }
  return null;
}

/**
 * Convenience wrapper returning the resolved binding text of a dotted sibling field path.
 */
export function resolveSiblingRecordFieldText(
  flattener: ComponentFlattener,
  scopeId: SymbolId | null | undefined,
  dottedPath: string,
  depth = 0,
): string | null {
  if (!dottedPath.includes(".")) return null;
  return resolveSiblingFieldInDb(flattener, scopeId, dottedPath, depth)?.bindingText ?? null;
}

/**
 * Follows `ExprKind.Name` alias chains starting at `startVarIdx` in `dae` until encountering an
 * unelaborated dotted sibling field name, then resolves its binding text from QueryDB.
 */
export function resolveDaeNameChainToSiblingText(
  flattener: ComponentFlattener,
  dae: DAEBuilder,
  startVarIdx: number,
): { sibText: string | null; terminalExprId: number | undefined } {
  let curVarIdx = startVarIdx;
  const visitedVars = new Set<number>();
  let terminalRefName: string | null = null;
  let curExprId = dae.getVarExpression(curVarIdx);

  while (
    curExprId !== undefined &&
    curExprId >= 0 &&
    dae.getExprKind(curExprId) === ExprKind.Name &&
    !visitedVars.has(curVarIdx)
  ) {
    visitedVars.add(curVarIdx);
    const refName = dae.interner.resolve(dae.getExprData1(curExprId));
    if (!refName) break;
    const nextIdx = dae.lookupVariable(refName);
    if (nextIdx < 0) {
      terminalRefName = refName;
      break;
    }
    curVarIdx = nextIdx;
    curExprId = dae.getVarExpression(curVarIdx);
  }

  if (terminalRefName && terminalRefName.includes(".")) {
    const sibText = resolveSiblingRecordFieldText(
      flattener,
      flattener.currentRootClassId ?? flattener.currentClassId,
      terminalRefName,
    );
    return { sibText, terminalExprId: curExprId };
  }
  return { sibText: null, terminalExprId: curExprId };
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import type { LintRangeOptions, LintRelatedLocation, LintResult } from "@modelscript/dsl";
import { isTypeLikeSymbol, type QueryDB, type SymbolEntry } from "@modelscript/runtime";
import {
  collectCstLeaves,
  findFirstDescendant,
  getCstChildren,
  parseSysmlSource,
  readDottedChainFromLeaves,
  stripLeadingTilde,
  stripNamespaceWildcard,
  stripSurroundingQuotes,
  type CstLeaf,
  type SysmlCstNode,
} from "../cst-utils.js";
import { createSysML2Diagnostic, type ErrorCodeDef } from "../errors.js";
import { getRelationshipTargetName, metaStr, resolveFeatureInScope, resolveTypeOf } from "../queries.js";
import {
  getVerifiedShortName,
  isStdlibOrBuiltinSymbol,
  isTypeFeaturingTypingChild,
  normalizeTypeName,
  resolvePathInScope,
} from "../type-checker.js";

export type SysML2LintFn = (db: QueryDB, self: SymbolEntry) => LintResult | LintResult[] | null;

// ---------------------------------------------------------------------------
// Zero-Reparse CST & Narrow Diagnostic Span Helpers
// ---------------------------------------------------------------------------

export function cstHasError(node: SysmlCstNode | null | undefined): boolean {
  if (!node) return false;
  if (typeof node.hasError === "function") return Boolean(node.hasError());
  return Boolean(node.hasError);
}

export function getSymbolCst(db: QueryDB, entry: SymbolEntry): { node: SysmlCstNode | null; baseOffset: number } {
  const direct = db.cstNode(entry.id) as SysmlCstNode | null | undefined;
  if (direct) {
    return { node: direct, baseOffset: 0 };
  }
  const text = db.cstText(entry.startOffset, entry.endOffset, entry);
  if (text) {
    const parsed = parseSysmlSource(text);
    if (parsed) return { node: parsed, baseOffset: entry.startOffset };
  }
  return { node: null, baseOffset: 0 };
}

interface CachedSymbolLeaves {
  leaves: CstLeaf[];
  baseOffset: number;
}

interface RevisionedLeavesCache {
  revision: number;
  map: Map<number, CachedSymbolLeaves>;
}

const symbolLeavesCache = new WeakMap<QueryDB, RevisionedLeavesCache>();
const headerLeavesCache = new WeakMap<QueryDB, RevisionedLeavesCache>();
const EMPTY_CST_LEAVES: CstLeaf[] = [];

function getLeavesCacheMap(
  cache: WeakMap<QueryDB, RevisionedLeavesCache>,
  db: QueryDB,
): Map<number, CachedSymbolLeaves> {
  const rev = typeof db.getRevision === "function" ? db.getRevision() : 0;
  let bucket = cache.get(db);
  if (!bucket || bucket.revision !== rev) {
    bucket = { revision: rev, map: new Map<number, CachedSymbolLeaves>() };
    cache.set(db, bucket);
  }
  return bucket.map;
}

export function getSymbolLeavesFast(db: QueryDB, entry: SymbolEntry): { leaves: CstLeaf[]; baseOffset: number } {
  const map = getLeavesCacheMap(symbolLeavesCache, db);
  const cached = map.get(entry.id);
  if (cached) {
    // Preserve Salsa input dependency tracking on cache hits
    db.symbol(entry.id);
    return cached;
  }
  const { node, baseOffset } = getSymbolCst(db, entry);
  const result: CachedSymbolLeaves = node
    ? { leaves: collectCstLeaves(node), baseOffset }
    : { leaves: EMPTY_CST_LEAVES, baseOffset: 0 };
  map.set(entry.id, result);
  return result;
}

export function getNodeOffsets(node: SysmlCstNode, baseOffset = 0): { startOffset: number; endOffset: number } | null {
  const rawStart = node.startIndex ?? node.startOffset;
  const rawEnd = node.endIndex ?? node.endOffset;
  if (typeof rawStart === "number" && typeof rawEnd === "number" && rawEnd > rawStart) {
    return { startOffset: baseOffset + rawStart, endOffset: baseOffset + rawEnd };
  }
  return null;
}

export function clampSingleLineSpan(
  db: QueryDB,
  owner: SymbolEntry,
  startOffset: number,
  endOffset: number,
): { startOffset: number; endOffset: number } {
  if (endOffset <= startOffset) {
    return { startOffset, endOffset: Math.max(startOffset + 1, endOffset) };
  }
  if (endOffset - startOffset <= 80) {
    const slice = db.cstText(startOffset, endOffset, owner);
    if (!slice || (!slice.includes("\n") && !slice.includes("{"))) {
      return { startOffset, endOffset };
    }
  }
  const probeEnd = Math.min(endOffset, startOffset + 160);
  const head = db.cstText(startOffset, probeEnd, owner);
  if (head) {
    let cut = head.length;
    const nl = head.indexOf("\n");
    if (nl > 0 && nl < cut) cut = nl;
    const brace = head.indexOf("{");
    if (brace > 0 && brace < cut) cut = brace;
    while (cut > 1 && (head[cut - 1] === " " || head[cut - 1] === "\t" || head[cut - 1] === "\r")) {
      cut--;
    }
    if (cut > 0) {
      return { startOffset, endOffset: startOffset + cut };
    }
  }
  return { startOffset, endOffset: Math.min(endOffset, startOffset + 32) };
}

/**
 * Computes a narrow, single-token or header-level diagnostic byte span,
 * never emitting full multi-line block ranges.
 */
export function narrowDiagnosticRange(
  db: QueryDB,
  self: SymbolEntry,
  target?: SymbolEntry | { node: SysmlCstNode; baseOffset?: number | undefined } | LintRangeOptions | null,
): LintRangeOptions {
  if (target && "id" in target) {
    const nameRange =
      target.fieldRanges?.["declaredName"] ?? target.fieldRanges?.["name"] ?? target.fieldRanges?.["memberName"];
    if (nameRange && nameRange.endOffset > nameRange.startOffset) {
      return { startOffset: nameRange.startOffset, endOffset: nameRange.endOffset };
    }
    const clamped = clampSingleLineSpan(db, target, target.startOffset, target.endOffset);
    return clamped;
  }

  if (target && "node" in target) {
    const offs = getNodeOffsets(target.node, target.baseOffset ?? 0);
    if (offs) {
      return clampSingleLineSpan(db, self, offs.startOffset, offs.endOffset);
    }
  }

  if (
    target &&
    "startOffset" in target &&
    typeof target.startOffset === "number" &&
    typeof target.endOffset === "number" &&
    target.endOffset > target.startOffset
  ) {
    const clamped = clampSingleLineSpan(db, self, target.startOffset, target.endOffset);
    return {
      ...clamped,
      ...(target.tags ? { tags: target.tags } : {}),
      ...(target.relatedInformation ? { relatedInformation: target.relatedInformation } : {}),
      ...(target.rule ? { rule: target.rule } : {}),
    };
  }

  const selfFieldRange =
    self.fieldRanges?.["declaredName"] ?? self.fieldRanges?.["name"] ?? self.fieldRanges?.["memberName"];
  if (selfFieldRange && selfFieldRange.endOffset > selfFieldRange.startOffset) {
    return {
      field: "declaredName",
      startOffset: selfFieldRange.startOffset,
      endOffset: selfFieldRange.endOffset,
    };
  }

  const { node, baseOffset } = getSymbolCst(db, self);
  if (node) {
    const children = getCstChildren(node);
    for (const ch of children) {
      if (ch.type === "{" || ch.text === "{") break;
      const idNode = ch.type === "Name" || ch.type === "ID" ? ch : findFirstDescendant(ch, "Name");
      if (idNode) {
        const offs = getNodeOffsets(idNode, baseOffset);
        if (offs) return offs;
      }
    }
    const leaves = collectCstLeaves(node);
    if (leaves.length > 0) {
      const nameLeaf = leaves.find((l) => l.text === self.name) ?? leaves[0]!;
      if (nameLeaf.end > nameLeaf.start) {
        return { startOffset: baseOffset + nameLeaf.start, endOffset: baseOffset + nameLeaf.end };
      }
    }
  }

  return clampSingleLineSpan(db, self, self.startOffset, self.endOffset);
}

/**
 * Builds a `LintRelatedLocation` from a `SymbolEntry` or CST node, safely using
 * same-file byte offsets or cross-file 1-indexed line/column spans when available.
 */
export function makeSysmlRelatedLocation(
  db: QueryDB,
  message: string,
  target: SymbolEntry | { node: SysmlCstNode; baseOffset?: number | undefined },
  self: SymbolEntry,
): LintRelatedLocation | null {
  const selfUri = self.resourceId ?? self.documentUri;
  if ("id" in target) {
    const targetUri = target.resourceId ?? target.documentUri;
    const span = narrowDiagnosticRange(db, target, target);
    if (targetUri && selfUri && targetUri !== selfUri) {
      const cst = db.cstNode(target.id) as SysmlCstNode | null | undefined;
      const sp = cst?.startPosition;
      if (!sp) return null;
      const ep = cst?.endPosition ?? sp;
      return {
        message,
        uri: targetUri,
        line: sp.row + 1,
        col: sp.column + 1,
        endLine: ep.row + 1,
        endCol: ep.column + 1,
      };
    }
    const startOffset = span.startOffset ?? target.startOffset;
    const endOffset = span.endOffset ?? target.endOffset;
    if (endOffset <= startOffset) return null;
    return {
      message,
      ...(targetUri ? { uri: targetUri } : {}),
      startOffset,
      endOffset,
    };
  }

  const offs = getNodeOffsets(target.node, target.baseOffset ?? 0);
  if (!offs) return null;
  const clamped = clampSingleLineSpan(db, self, offs.startOffset, offs.endOffset);
  return {
    message,
    ...(selfUri ? { uri: selfUri } : {}),
    startOffset: clamped.startOffset,
    endOffset: clamped.endOffset,
  };
}

export function emitDiag<TArgs extends readonly unknown[]>(
  db: QueryDB,
  self: SymbolEntry,
  def: ErrorCodeDef<TArgs>,
  args: TArgs,
  target?: SymbolEntry | { node: SysmlCstNode; baseOffset?: number | undefined } | LintRangeOptions | null,
  extraOptions?: Partial<LintRangeOptions>,
): LintResult {
  return createSysML2Diagnostic(def, args, {
    ...narrowDiagnosticRange(db, self, target),
    ...extraOptions,
  });
}

export function isTruthyMeta(entry: SymbolEntry, key: string): boolean {
  const raw = entry.metadata?.[key];
  if (raw === true) return true;
  if (typeof raw === "string") {
    const clean = raw.trim().toLowerCase();
    return (
      clean === "true" || clean === key.toLowerCase() || (key.startsWith("is") && clean === key.slice(2).toLowerCase())
    );
  }
  return false;
}

export function getHeaderLeavesBeforeBody(db: QueryDB, entry: SymbolEntry): { leaves: CstLeaf[]; baseOffset: number } {
  const map = getLeavesCacheMap(headerLeavesCache, db);
  const cached = map.get(entry.id);
  if (cached) {
    // Preserve Salsa input dependency tracking on cache hits
    db.symbol(entry.id);
    return cached;
  }
  const { leaves, baseOffset } = getSymbolLeavesFast(db, entry);
  const out: CstLeaf[] = [];
  for (const lf of leaves) {
    if (lf.text === "{" || lf.text === ";" || lf.text === "=" || lf.text === ":=") break;
    out.push(lf);
  }
  const result: CachedSymbolLeaves = { leaves: out, baseOffset };
  map.set(entry.id, result);
  return result;
}

export function hasHeaderKeyword(db: QueryDB, entry: SymbolEntry, keyword: string): boolean {
  const { leaves } = getHeaderLeavesBeforeBody(db, entry);
  return leaves.some((l) => l.text === keyword);
}

export function getFeatureDeclaredTypeRaw(
  db: QueryDB,
  entry: SymbolEntry,
): { raw: string; refChild?: SymbolEntry } | null {
  for (const child of db.childrenOf(entry.id)) {
    if ((child.ruleName === "OwnedFeatureTyping" || child.ruleName === "ConjugatedPortTyping") && child.name) {
      if (isTypeFeaturingTypingChild(db, entry, child)) continue;
      return { raw: stripLeadingTilde(child.name), refChild: child };
    }
  }
  if (entry.metadata?.["typeSpecifier"]) {
    const { leaves } = getHeaderLeavesBeforeBody(db, entry);
    let hasFeaturedBy = false;
    let hasExplicitTyping = false;
    for (let i = 0; i < leaves.length; i++) {
      const t = leaves[i]!.text;
      if (t === ":" || (t === "typed" && leaves[i + 1]?.text === "by")) hasExplicitTyping = true;
      if (t === "featured" && leaves[i + 1]?.text === "by") hasFeaturedBy = true;
    }
    if (hasFeaturedBy && !hasExplicitTyping) {
      return null;
    }
    return { raw: stripLeadingTilde(String(entry.metadata["typeSpecifier"])) };
  }
  if (entry.resourceId?.startsWith("sysml2://stdlib/")) {
    const rawOrdered = entry.metadata?.["isOrdered"];
    if (
      typeof rawOrdered === "string" &&
      rawOrdered !== "ordered" &&
      rawOrdered !== "nonunique" &&
      /^[A-Za-z_][A-Za-z0-9_:]*$/.test(rawOrdered.trim())
    ) {
      return { raw: stripLeadingTilde(rawOrdered.trim()) };
    }
  }
  return null;
}

export function isSysmlLanguageSymbol(entry: SymbolEntry): boolean {
  if (!entry.language) return true;
  const lower = entry.language.toLowerCase();
  return lower === "sysml2" || lower === "sysml" || lower === "kerml";
}

export function isDeclarationEntry(entry: SymbolEntry): boolean {
  return entry.kind !== "Reference" && entry.kind !== "Specialization" && entry.kind !== "Import";
}

// ---------------------------------------------------------------------------
// Inherited / Enclosing Scope Feature Resolution (S2007, S3012, S3013, S3014)
// ---------------------------------------------------------------------------

export const EXCLUDED_REFERENCE_SUBSETTING_OWNERS = new Set<string>([
  "SatisfyRequirementUsage",
  "VerifyRequirementUsage",
  "AllocationUsage",
  "AllocateUsage",
  "ConnectionUsage",
  "BindingConnectorAsUsage",
  "SuccessionAsUsage",
  "FlowUsage",
  "SuccessionFlowUsage",
  "InterfaceUsage",
  "KermlConnectorUsage",
  "KermlSuccessionUsage",
  "KermlFlowUsage",
  "KermlBindingConnectorUsage",
  "PerformActionUsage",
  "ExhibitStateUsage",
  "IncludeUseCaseUsage",
  "AssertConstraintUsage",
  "RequirementConstraintUsage",
  "TransitionUsage",
  "TargetTransitionUsage",
  "AcceptActionNode",
  "SendActionNode",
  "ControlNode",
  "MergeNode",
  "DecisionNode",
  "ForkNode",
  "JoinNode",
  "ConnectorEnd",
  "FlowEnd",
  "MetadataUsage",
  "PrefixMetadataUsage",
]);

const typeClassifierCache = new WeakMap<QueryDB, { revision: number; map: Map<string, SymbolEntry | null> }>();
const specTargetCache = new WeakMap<QueryDB, { revision: number; map: Map<string, SymbolEntry | null> }>();
const externalBaseCache = new WeakMap<QueryDB, { revision: number; map: Map<number, boolean> }>();

function getSharedStringCache<V>(
  cache: WeakMap<QueryDB, { revision: number; map: Map<string, V> }>,
  db: QueryDB,
): Map<string, V> {
  const rev = typeof db.getRevision === "function" ? db.getRevision() : 0;
  let bucket = cache.get(db);
  if (!bucket || bucket.revision !== rev) {
    bucket = { revision: rev, map: new Map<string, V>() };
    cache.set(db, bucket);
  }
  return bucket.map;
}

export function resolveTypeOrClassifierByName(
  db: QueryDB,
  scopeId: number | null,
  rawName: string,
): SymbolEntry | null {
  const clean = stripLeadingTilde(rawName).trim();
  if (!clean || clean === "<anonymous>") return null;
  const cacheMap = getSharedStringCache(typeClassifierCache, db);
  const key = `${scopeId ?? -1}|${clean}`;
  if (cacheMap.has(key)) {
    const hit = cacheMap.get(key) ?? null;
    if (hit) db.symbol(hit.id);
    return hit;
  }
  const scoped = resolvePathInScope(db, scopeId, clean) ?? resolveFeatureInScope(db, scopeId, clean);
  if (scoped && isDeclarationEntry(scoped)) {
    cacheMap.set(key, scoped);
    return scoped;
  }
  const short = stripSurroundingQuotes(normalizeTypeName(clean));
  const cands = [...db.byName(short), ...db.byName(`'${short}'`)];
  const res = cands.find((c) => isTypeLikeSymbol(c)) ?? cands.find(isDeclarationEntry) ?? null;
  cacheMap.set(key, res);
  return res;
}

/**
 * Returns true if `owner` (or any supertype in its inheritance/typing chain) explicitly
 * references a built-in KerML/SysML stdlib type or an unresolved external base, in which
 * case inherited features of that base may legitimately live outside the user SymbolIndex.
 */
export function hasExternalOrStdlibBaseInHierarchy(
  db: QueryDB,
  owner: SymbolEntry | undefined,
  visited = new Set<number>(),
): boolean {
  if (!owner || visited.has(owner.id)) return false;
  const isTopLevel = visited.size === 0;
  let extMap: Map<number, boolean> | null = null;
  if (isTopLevel) {
    const rev = typeof db.getRevision === "function" ? db.getRevision() : 0;
    let bucket = externalBaseCache.get(db);
    if (!bucket || bucket.revision !== rev) {
      bucket = { revision: rev, map: new Map<number, boolean>() };
      externalBaseCache.set(db, bucket);
    }
    extMap = bucket.map;
    const cached = extMap.get(owner.id);
    if (cached !== undefined) {
      db.symbol(owner.id);
      return cached;
    }
  }
  visited.add(owner.id);

  if (owner.ruleName === "MetadataUsage" || owner.ruleName === "PrefixMetadataUsage") {
    const metaRef = db.childrenOf(owner.id).find((c) => c.ruleName === "MetadataTyping");
    const rawMeta = (
      metaRef?.name ||
      (metaRef ? db.cstText(metaRef.startOffset, metaRef.endOffset, metaRef) : "") ||
      ""
    ).trim();
    if (!rawMeta || isStdlibOrBuiltinSymbol(rawMeta)) {
      if (extMap) extMap.set(owner.id, true);
      return true;
    }
    const metaDef = db.byName(normalizeTypeName(rawMeta)).find((s) => s.ruleName === "MetadataDefinition");
    if (!metaDef) {
      if (extMap) extMap.set(owner.id, true);
      return true;
    }
    const res = hasExternalOrStdlibBaseInHierarchy(db, metaDef, visited);
    if (extMap) extMap.set(owner.id, res);
    return res;
  }

  for (const child of db.childrenOf(owner.id)) {
    if (
      child.ruleName === "OwnedSubclassification" ||
      child.ruleName === "Subclassification" ||
      child.ruleName === "OwnedFeatureTyping" ||
      child.ruleName === "ConjugatedPortTyping" ||
      child.ruleName === "OwnedSubsetting" ||
      child.ruleName === "OwnedRedefinition" ||
      child.ruleName === "OwnedReferenceSubsetting"
    ) {
      if (child.ruleName === "OwnedFeatureTyping" && isTypeFeaturingTypingChild(db, owner, child)) {
        continue;
      }
      const raw = stripLeadingTilde((child.name || db.cstText(child.startOffset, child.endOffset, child) || "").trim());
      if (!raw || raw === "<anonymous>") continue;
      if (isStdlibOrBuiltinSymbol(raw)) {
        if (extMap) extMap.set(owner.id, true);
        return true;
      }
      const target = resolveTypeOrClassifierByName(db, owner.parentId, raw);
      if (!target) {
        if (extMap) extMap.set(owner.id, true);
        return true;
      }
      if (!isSysmlLanguageSymbol(target)) {
        if (extMap) extMap.set(owner.id, true);
        return true;
      }
      if (hasExternalOrStdlibBaseInHierarchy(db, target, visited)) {
        if (extMap) extMap.set(owner.id, true);
        return true;
      }
    }
  }

  if (owner.ruleName === "SatisfyRequirementUsage" || owner.ruleName === "VerifyRequirementUsage") {
    const reqName = getRelationshipTargetName(db, owner);
    if (!reqName || isStdlibOrBuiltinSymbol(reqName)) {
      if (extMap) extMap.set(owner.id, true);
      return true;
    }
    const reqSym = db
      .byName(reqName)
      .find((s) => s.ruleName === "RequirementDefinition" || s.ruleName === "RequirementUsage");
    if (!reqSym) {
      if (extMap) extMap.set(owner.id, true);
      return true;
    }
    if (hasExternalOrStdlibBaseInHierarchy(db, reqSym, visited)) {
      if (extMap) extMap.set(owner.id, true);
      return true;
    }
  }

  if (extMap) extMap.set(owner.id, false);
  return false;
}

function findMetadataDefForTag(db: QueryDB, container: SymbolEntry, rawTag: string): SymbolEntry | null {
  const normTag = normalizeTypeName(rawTag);
  const direct = db.byName(normTag).find((s) => s.ruleName === "MetadataDefinition");
  if (direct) return direct;

  const matchesShortName = (s: SymbolEntry): boolean => {
    if (s.ruleName !== "MetadataDefinition") return false;
    const sn = metaStr(s, "shortName") ?? metaStr(s, "declaredShortName");
    return sn === rawTag || sn === normTag;
  };

  let curId: number | null = container.parentId;
  const visitedScopes = new Set<number>();
  while (curId !== null && !visitedScopes.has(curId)) {
    visitedScopes.add(curId);
    const scopeSym = db.symbol(curId);
    if (!scopeSym) break;
    const children = db.childrenOf(scopeSym.id);
    for (const ch of children) {
      if (matchesShortName(ch)) return ch;
    }
    for (const ch of children) {
      if (ch.kind !== "Import" || !ch.name) continue;
      const pkgBase = stripNamespaceWildcard(ch.name).split("::").pop() || ch.name;
      for (const pkgSym of db.byName(pkgBase)) {
        if (pkgSym.kind !== "Package") continue;
        for (const mem of db.childrenOf(pkgSym.id)) {
          if (matchesShortName(mem)) return mem;
        }
      }
    }
    curId = scopeSym.parentId;
  }
  return null;
}

function resolveSemanticMetadataBaseTarget(
  db: QueryDB,
  metaDef: SymbolEntry,
  visited = new Set<number>(),
): SymbolEntry | null {
  if (visited.has(metaDef.id)) return null;
  visited.add(metaDef.id);

  for (const ch of db.childrenOf(metaDef.id)) {
    const isBaseTypeRedef =
      ch.name === "baseType" ||
      db.childrenOf(ch.id).some((sub) => sub.ruleName === "OwnedRedefinition" && sub.name === "baseType");
    if (isBaseTypeRedef) {
      const { leaves } = getSymbolLeavesFast(db, ch);
      const eqIdx = leaves.findIndex((l) => l.text === "=" || l.text === "default");
      if (eqIdx !== -1) {
        let startIdx = eqIdx + 1;
        if (leaves[startIdx]?.text === "=" || leaves[startIdx]?.text === "default") startIdx++;
        const chain = readDottedChainFromLeaves(leaves, startIdx);
        if (chain?.text) {
          const target =
            resolvePathInScope(db, metaDef.parentId, chain.text) ??
            resolveFeatureInScope(db, metaDef.parentId, chain.text);
          if (target) {
            return resolveTypeOf(db, target) ?? target;
          }
        }
      }
    }
  }

  for (const ch of db.childrenOf(metaDef.id)) {
    if ((ch.ruleName === "OwnedSubclassification" || ch.ruleName === "Subclassification") && ch.name) {
      const supMeta = findMetadataDefForTag(db, metaDef, ch.name);
      if (supMeta) {
        const hit = resolveSemanticMetadataBaseTarget(db, supMeta, visited);
        if (hit) return hit;
      }
    }
  }
  return null;
}

function getImplicitStdlibBasesForSymbol(db: QueryDB, entry: SymbolEntry): string[] {
  switch (entry.ruleName) {
    case "PartDefinition":
    case "PartUsage":
      return ["Part", "Item", "Object", "Occurrence"];
    case "ItemDefinition":
    case "ItemUsage":
      return ["Item", "Object", "Occurrence"];
    case "PortDefinition":
    case "PortUsage":
      return ["Port", "Object", "Occurrence"];
    case "OccurrenceDefinition":
    case "OccurrenceUsage":
    case "KermlClassDefinition":
    case "KermlStructureDefinition":
    case "KermlAssociationStructureDefinition":
      return ["Object", "Occurrence"];
    case "ActionDefinition":
    case "ActionUsage":
    case "PerformActionUsage":
    case "KermlBehaviorDefinition":
    case "KermlStepUsage":
    case "CalculationDefinition":
    case "CalculationUsage":
    case "StateDefinition":
    case "StateUsage":
    case "ExhibitStateUsage":
    case "CaseDefinition":
    case "CaseUsage":
    case "AnalysisCaseDefinition":
    case "AnalysisCaseUsage":
    case "VerificationCaseDefinition":
    case "VerificationCaseUsage":
    case "UseCaseDefinition":
    case "UseCaseUsage":
      return ["Performance", "Action", "Occurrence"];
    case "TransitionUsage":
      return ["TransitionAction", "TransitionPerformance", "Action", "Performance", "Occurrence"];
    case "FlowUsage":
    case "SuccessionFlowUsage":
    case "KermlFlowUsage":
      return ["Message", "Transfer", "Occurrence"];
    case "ConnectionDefinition":
    case "ConnectionUsage":
    case "InterfaceDefinition":
    case "InterfaceUsage":
    case "BindingConnectorAsUsage":
    case "SuccessionAsUsage":
    case "KermlConnectorUsage":
    case "KermlAssociationDefinition":
      return ["Link", "Occurrence"];
    case "DefaultReferenceUsage":
    case "KermlFeatureUsage":
    case "ReferenceUsage": {
      if (
        hasHeaderKeyword(db, entry, "portion") ||
        hasHeaderKeyword(db, entry, "timeslice") ||
        hasHeaderKeyword(db, entry, "snapshot")
      ) {
        return ["Occurrence"];
      }
      return [];
    }
    default:
      return [];
  }
}

export function findInheritedMemberOnSymbol(
  db: QueryDB,
  container: SymbolEntry,
  memberName: string,
  excludeId: number,
  visited = new Set<number>(),
): SymbolEntry | null {
  if (visited.has(container.id)) return null;
  visited.add(container.id);
  const cleanTargetName = stripSurroundingQuotes(memberName.trim());

  for (const child of db.childrenOf(container.id)) {
    if (child.id === excludeId) continue;
    if (child.ruleName === "TransitionUsage") {
      const head = db.cstText(child.startOffset, Math.min(child.endOffset, child.startOffset + 80), child) ?? "";
      const trMatch = /^\s*(?:[a-z]+\s+)*transition\s+(?:'([^']+)'|([A-Za-z_][A-Za-z0-9_]*))\b/.exec(head);
      const trName = trMatch?.[1] || trMatch?.[2];
      if (trName && trName === cleanTargetName) return child;
    }
    if (!isDeclarationEntry(child)) continue;
    if (stripSurroundingQuotes(child.name.trim()) === cleanTargetName) return child;
    const childShort = getVerifiedShortName(db, child);
    if (childShort && childShort === cleanTargetName) return child;
    if (child.name === "<anonymous>" || child.name === child.ruleName) {
      for (const sub of db.childrenOf(child.id)) {
        if (sub.ruleName === "OwnedRedefinition" && sub.name) {
          const last = stripSurroundingQuotes(sub.name.split("::").pop()?.split(".").pop()?.trim() ?? "");
          if (last === cleanTargetName) return child;
        }
      }
    }
  }

  const metaRefs = db.childrenOf(container.id).filter((c) => c.ruleName === "MetadataTyping");
  for (const metaRef of metaRefs) {
    const rawMeta = (metaRef.name || db.cstText(metaRef.startOffset, metaRef.endOffset, metaRef) || "").trim();
    if (rawMeta) {
      const metaDef = findMetadataDefForTag(db, container, rawMeta);
      if (metaDef) {
        const metaHit = findInheritedMemberOnSymbol(db, metaDef, memberName, excludeId, visited);
        if (metaHit) return metaHit;
        const baseTarget = resolveSemanticMetadataBaseTarget(db, metaDef);
        if (baseTarget) {
          const baseHit = findInheritedMemberOnSymbol(db, baseTarget, memberName, excludeId, visited);
          if (baseHit) return baseHit;
        }
      }
    }
  }

  if (container.ruleName === "SatisfyRequirementUsage" || container.ruleName === "VerifyRequirementUsage") {
    const reqName = getRelationshipTargetName(db, container);
    if (reqName) {
      const reqSym = db
        .byName(reqName)
        .find((s) => s.ruleName === "RequirementDefinition" || s.ruleName === "RequirementUsage");
      if (reqSym) {
        const hit = findInheritedMemberOnSymbol(db, reqSym, memberName, excludeId, visited);
        if (hit) return hit;
      }
    }
  }

  for (const child of db.childrenOf(container.id)) {
    if (
      child.ruleName === "OwnedSubclassification" ||
      child.ruleName === "Subclassification" ||
      child.ruleName === "OwnedFeatureTyping" ||
      child.ruleName === "ConjugatedPortTyping" ||
      child.ruleName === "OwnedSubsetting" ||
      child.ruleName === "OwnedRedefinition" ||
      child.ruleName === "OwnedReferenceSubsetting"
    ) {
      if (child.ruleName === "OwnedFeatureTyping" && isTypeFeaturingTypingChild(db, container, child)) {
        continue;
      }
      const raw = stripLeadingTilde((child.name || db.cstText(child.startOffset, child.endOffset, child) || "").trim());
      if (!raw || raw === "<anonymous>") continue;
      const baseSym =
        child.ruleName === "OwnedSubsetting" ||
        child.ruleName === "OwnedRedefinition" ||
        child.ruleName === "OwnedReferenceSubsetting"
          ? (resolveSpecializationTarget(db, container, raw, child.ruleName) ??
            resolveTypeOrClassifierByName(db, container.parentId, raw))
          : resolveTypeOrClassifierByName(db, container.parentId, raw);
      if (baseSym && baseSym.id !== container.id) {
        const hit = findInheritedMemberOnSymbol(db, baseSym, memberName, excludeId, visited);
        if (hit) return hit;
        const baseType = resolveTypeOf(db, baseSym);
        if (baseType && baseType.id !== container.id) {
          const typeHit = findInheritedMemberOnSymbol(db, baseType, memberName, excludeId, visited);
          if (typeHit) return typeHit;
        }
      }
    }
  }

  // Follow declared type from stdlib metadata fallback (e.g. `startShot : Occurrence`, `localClock : Clock`)
  if (container.resourceId?.startsWith("sysml2://stdlib/")) {
    const stdType = getFeatureDeclaredTypeRaw(db, container);
    if (stdType?.raw) {
      const rawType = stdType.raw.trim();
      const typeSym = resolveTypeOrClassifierByName(db, container.parentId, rawType);
      if (typeSym && typeSym.id !== container.id) {
        const hit = findInheritedMemberOnSymbol(db, typeSym, memberName, excludeId, visited);
        if (hit) return hit;
      }
      if (!rawType.includes("::") && !rawType.includes(".")) {
        const allCands = db
          .byName(stripSurroundingQuotes(rawType))
          .filter((c) => c.id !== container.id && isTypeLikeSymbol(c))
          .sort((a, b) => {
            const aK = a.resourceId?.includes("Kernel Libraries") ? 0 : 1;
            const bK = b.resourceId?.includes("Kernel Libraries") ? 0 : 1;
            return aK - bK;
          });
        for (const cand of allCands) {
          if (typeSym && cand.id === typeSym.id) continue;
          const hit = findInheritedMemberOnSymbol(db, cand, memberName, excludeId, visited);
          if (hit) return hit;
        }
      }
    }
  }

  // Follow Import children inside container (e.g. `public import selectedProduct::selectedProduct1;`, `public import 'Event Occurrence Example'::*;`)
  for (const imp of db.childrenOf(container.id)) {
    if (imp.kind !== "Import") continue;
    const rawImp = (
      (imp.name && imp.name !== "<anonymous>" ? imp.name : "") ||
      db.childrenOf(imp.id).find((c) => c.kind === "Reference" && c.name)?.name ||
      ""
    ).trim();
    if (!rawImp) continue;
    const isWildcard = imp.ruleName === "NamespaceImport" || rawImp.endsWith("::*") || rawImp.endsWith("::**");
    const cleanImp = rawImp.replace(/::\*+$/, "").trim();
    if (!cleanImp) continue;
    if (isWildcard) {
      const pkgSym =
        resolvePathInScope(db, container.id, cleanImp) ?? resolveTypeOrClassifierByName(db, container.id, cleanImp);
      if (pkgSym && pkgSym.id !== container.id) {
        const hit = findInheritedMemberOnSymbol(db, pkgSym, memberName, excludeId, visited);
        if (hit) return hit;
      }
    } else {
      const tail = stripSurroundingQuotes(cleanImp.split("::").pop()?.trim() ?? "");
      if (tail === cleanTargetName) {
        const memSym = resolvePathInScope(db, container.id, cleanImp, excludeId);
        if (memSym && memSym.id !== excludeId) return memSym;
      }
    }
  }

  // Fallback to implicit KerML / SysML standard library base classifiers (Occurrence, Message, Performance, etc.)
  for (const baseName of getImplicitStdlibBasesForSymbol(db, container)) {
    const baseCandidates = db.byName(baseName).filter((c) => c.kind === "Definition" && isTypeLikeSymbol(c));
    for (const baseDef of baseCandidates) {
      const hit = findInheritedMemberOnSymbol(db, baseDef, memberName, excludeId, visited);
      if (hit) return hit;
    }
  }

  return null;
}

export function resolveSpecializationTarget(
  db: QueryDB,
  self: SymbolEntry,
  targetPath: string,
  specRule: string,
): SymbolEntry | null {
  const clean = targetPath.trim();
  if (!clean) return null;

  const specMap = getSharedStringCache(specTargetCache, db);
  const specKey = `${self.id}|${specRule}|${clean}`;
  if (specMap.has(specKey)) {
    const hit = specMap.get(specKey) ?? null;
    if (hit) db.symbol(hit.id);
    return hit;
  }

  const res = resolveSpecializationTargetUncached(db, self, clean, specRule);
  specMap.set(specKey, res);
  return res;
}

function resolveSpecializationTargetUncached(
  db: QueryDB,
  self: SymbolEntry,
  clean: string,
  specRule: string,
): SymbolEntry | null {
  const parentSym = self.parentId !== null ? db.symbol(self.parentId) : undefined;

  // 1. Dotted feature chain: e.g. `engine.power`, `presidentOfCountry.asPresident`, `objectToFinish.beforePaint.startShot.timeCoincidentOccurrences`
  if (clean.includes(".")) {
    const segments = clean
      .split(".")
      .map((s) => s.trim())
      .filter(Boolean);
    if (segments.length === 0) return null;
    let curr = resolveSpecializationTarget(db, self, segments[0]!, specRule);
    if (!curr && segments.length >= 2) {
      const seg0 = stripSurroundingQuotes(segments[0]!);
      if (
        stripSurroundingQuotes(self.name.trim()) === seg0 ||
        db
          .childrenOf(self.id)
          .some(
            (c) =>
              c.ruleName === "OwnedRedefinition" &&
              stripSurroundingQuotes((c.name || "").split("::").pop()?.split(".").pop()?.trim() ?? "") === seg0,
          )
      ) {
        curr = self;
      }
    }
    if (!curr) return null;
    for (let i = 1; i < segments.length; i++) {
      const seg = segments[i]!;
      const next = findInheritedMemberOnSymbol(db, curr, seg, self.id);
      if (!next) return null;
      curr = next;
    }
    return curr;
  }

  // 2. Qualified path `Pkg::Classifier::feature`
  if (clean.includes("::")) {
    const resolved =
      resolvePathInScope(db, self.parentId, clean, self.id) ?? resolveFeatureInScope(db, self.parentId, clean);
    if (resolved && resolved.id !== self.id && isDeclarationEntry(resolved)) return resolved;
    return null;
  }

  // 3. For `:>>` (`OwnedRedefinition`), prioritize inherited members of enclosing classifier/usage first
  if (parentSym) {
    if (specRule === "OwnedRedefinition") {
      // Search supertypes / typed definitions of parent first (skipping direct sibling with self.id)
      for (const rel of db.childrenOf(parentSym.id)) {
        if (
          rel.ruleName === "OwnedSubclassification" ||
          rel.ruleName === "Subclassification" ||
          rel.ruleName === "OwnedFeatureTyping" ||
          rel.ruleName === "ConjugatedPortTyping" ||
          rel.ruleName === "OwnedSubsetting" ||
          rel.ruleName === "OwnedRedefinition" ||
          rel.ruleName === "OwnedReferenceSubsetting" ||
          rel.ruleName === "MetadataTyping"
        ) {
          if (rel.ruleName === "OwnedFeatureTyping" && isTypeFeaturingTypingChild(db, parentSym, rel)) {
            continue;
          }
          const raw = stripLeadingTilde((rel.name || db.cstText(rel.startOffset, rel.endOffset, rel) || "").trim());
          if (!raw) continue;
          const baseSym =
            rel.ruleName === "OwnedSubsetting" ||
            rel.ruleName === "OwnedRedefinition" ||
            rel.ruleName === "OwnedReferenceSubsetting"
              ? (resolveSpecializationTarget(db, parentSym, raw, rel.ruleName) ??
                resolveTypeOrClassifierByName(db, parentSym.parentId, raw))
              : resolveTypeOrClassifierByName(db, parentSym.parentId, raw);
          if (baseSym && baseSym.id !== parentSym.id) {
            const hit = findInheritedMemberOnSymbol(db, baseSym, clean, self.id);
            if (hit) return hit;
          }
        }
      }
      if (parentSym.ruleName === "SatisfyRequirementUsage" || parentSym.ruleName === "VerifyRequirementUsage") {
        const hit = findInheritedMemberOnSymbol(db, parentSym, clean, self.id);
        if (hit) return hit;
      }
    }

    // For state entry/transition reference subsettings (`entry; then off;`), resolve target states inside `self` first.
    if (
      specRule === "OwnedReferenceSubsetting" &&
      (self.ruleName === "StateDefinition" || self.ruleName === "StateUsage" || self.ruleName === "ExhibitStateUsage")
    ) {
      const inSelf = findInheritedMemberOnSymbol(db, self, clean, self.id);
      if (inSelf) return inSelf;
    }

    // Search enclosing parent + its inheritance chain (excluding `self.id`)
    const inParent = findInheritedMemberOnSymbol(db, parentSym, clean, self.id);
    if (inParent) return inParent;
  }

  // 4. Walk lexical outer scopes (excluding `self.id`)
  let scopeId = parentSym?.parentId ?? null;
  while (scopeId !== null) {
    const scopeSym = db.symbol(scopeId);
    if (!scopeSym) break;
    const hit = findInheritedMemberOnSymbol(db, scopeSym, clean, self.id);
    if (hit) return hit;
    scopeId = scopeSym.parentId;
  }

  // 5. Fallback via general scope/import lookup (if not resolving to `self`)
  const fallback =
    resolvePathInScope(db, self.parentId, clean, self.id) ?? resolveFeatureInScope(db, self.parentId, clean);
  if (fallback && fallback.id !== self.id && isDeclarationEntry(fallback)) {
    return fallback;
  }

  return null;
}

export interface SpecializationClauseInfo {
  ruleName:
    "OwnedRedefinition" | "OwnedSubsetting" | "OwnedReferenceSubsetting" | "OwnedCrossSubsetting" | "AliasMember";
  kindLabel: string;
  targetPath: string;
  range: LintRangeOptions;
}

const NON_SPECIALIZATION_INTRO_KEYWORDS = new Set<string>([
  "unions",
  "intersects",
  "differences",
  "chains",
  "inverse",
  "from",
  "to",
  "connect",
  "allocate",
  "render",
  "expose",
  "satisfy",
  "verify",
  "via",
  "after",
  "when",
  "then",
  "first",
  "accept",
  "send",
  "perform",
  "exhibit",
  "include",
  "assert",
  "(",
]);

function isNonSpecializationClauseChild(
  db: QueryDB,
  self: SymbolEntry,
  child: SymbolEntry,
  headerLeaves: readonly CstLeaf[],
  baseOffset: number,
): boolean {
  if (headerLeaves.length > 0) {
    const headerEnd = baseOffset + headerLeaves[headerLeaves.length - 1]!.end;
    if (child.startOffset > headerEnd) {
      return true;
    }
    const relStart = child.startOffset - baseOffset;
    let idxBefore = -1;
    for (let i = 0; i < headerLeaves.length; i++) {
      if (headerLeaves[i]!.start < relStart) {
        idxBefore = i;
      } else {
        break;
      }
    }
    // Walk backwards across `,` separated list items and dotted/qualified segments to find introducing keyword
    let k = idxBefore;
    let parenDepth = 0;
    while (k >= 0) {
      const tok = headerLeaves[k]!.text;
      if (tok === ")") {
        parenDepth++;
        k--;
        continue;
      }
      if (tok === "(") {
        if (parenDepth > 0) {
          parenDepth--;
          k--;
          continue;
        }
        return true;
      }
      if (parenDepth > 0) {
        k--;
        continue;
      }
      if (
        tok === ":>" ||
        tok === "subsets" ||
        tok === "subset" ||
        tok === ":>>" ||
        tok === "redefines" ||
        tok === "redefine" ||
        tok === "::>" ||
        tok === "references" ||
        tok === "reference" ||
        tok === "=>" ||
        tok === "crosses"
      ) {
        return false;
      }
      if (tok === "of" && k > 0 && headerLeaves[k - 1]!.text === "inverse") {
        return true;
      }
      if (NON_SPECIALIZATION_INTRO_KEYWORDS.has(tok)) {
        return true;
      }
      if (tok === "{" || tok === ";") {
        return true;
      }
      k--;
    }
  }
  const before = db.cstText(Math.max(self.startOffset, child.startOffset - 24), child.startOffset, self);
  if (before && /\b(?:unions|intersects|differences|chains|inverse\s+of|from|to|render)\s*$/i.test(before)) {
    return true;
  }
  return false;
}

export function extractSpecializationClauses(db: QueryDB, self: SymbolEntry): SpecializationClauseInfo[] {
  const clauses: SpecializationClauseInfo[] = [];

  if (self.ruleName === "AliasMember" || self.kind === "Alias") {
    const { leaves, baseOffset } = getSymbolLeavesFast(db, self);
    const forIdx = leaves.findIndex((l) => l.text === "for");
    if (forIdx !== -1) {
      const chain = readDottedChainFromLeaves(leaves, forIdx + 1);
      if (chain) {
        const firstLeaf = leaves[forIdx + 1]!;
        const lastLeaf = leaves[chain.nextIdx - 1]!;
        clauses.push({
          ruleName: "AliasMember",
          kindLabel: "alias",
          targetPath: chain.text,
          range: { startOffset: baseOffset + firstLeaf.start, endOffset: baseOffset + lastLeaf.end },
        });
      }
    }
    return clauses;
  }

  const seenKeys = new Set<string>();
  const kindLabelOf = (
    r: "OwnedRedefinition" | "OwnedSubsetting" | "OwnedReferenceSubsetting" | "OwnedCrossSubsetting",
  ): string => {
    switch (r) {
      case "OwnedRedefinition":
        return "redefinition";
      case "OwnedSubsetting":
        return "subsetting";
      case "OwnedReferenceSubsetting":
        return "reference subsetting";
      case "OwnedCrossSubsetting":
        return "cross subsetting";
    }
  };

  const { leaves, baseOffset } = getHeaderLeavesBeforeBody(db, self);

  for (const child of db.childrenOf(self.id)) {
    if (
      child.ruleName === "OwnedRedefinition" ||
      child.ruleName === "OwnedSubsetting" ||
      child.ruleName === "OwnedReferenceSubsetting" ||
      child.ruleName === "OwnedCrossSubsetting"
    ) {
      if (child.ruleName === "OwnedReferenceSubsetting" && EXCLUDED_REFERENCE_SUBSETTING_OWNERS.has(self.ruleName)) {
        continue;
      }
      if (isNonSpecializationClauseChild(db, self, child, leaves, baseOffset)) {
        continue;
      }
      const chainParts = db
        .childrenOf(child.id)
        .filter((c) => c.ruleName === "OwnedFeatureChaining" && c.name)
        .map((c) => c.name.trim());
      const rawText =
        chainParts.length > 0
          ? chainParts.join(".")
          : (child.name || db.cstText(child.startOffset, child.endOffset, child) || "").trim();
      if (!rawText || rawText === "<anonymous>" || rawText === child.ruleName) continue;
      const key = `${child.ruleName}:${rawText}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      clauses.push({
        ruleName: child.ruleName,
        kindLabel: kindLabelOf(child.ruleName),
        targetPath: rawText,
        range: narrowDiagnosticRange(db, self, child),
      });
    }
  }

  // CST header scan for OwnedFeatureChain specializations (`:>> a.b`, `:> a.b`, `=> a.b`) where ref was nested
  for (let i = 0; i < leaves.length; i++) {
    const tok = leaves[i]!.text;
    let ruleName: "OwnedRedefinition" | "OwnedSubsetting" | "OwnedReferenceSubsetting" | "OwnedCrossSubsetting" | null =
      null;
    if (tok === ":>>" || tok === "redefines" || tok === "redefine") {
      ruleName = "OwnedRedefinition";
    } else if ((tok === ":>" || tok === "subsets" || tok === "subset") && self.kind === "Usage") {
      ruleName = "OwnedSubsetting";
    } else if (
      (tok === "::>" || tok === "references" || tok === "reference") &&
      !EXCLUDED_REFERENCE_SUBSETTING_OWNERS.has(self.ruleName)
    ) {
      ruleName = "OwnedReferenceSubsetting";
    } else if (tok === "=>" || tok === "crosses") {
      ruleName = "OwnedCrossSubsetting";
    }
    if (!ruleName) continue;

    let k = i + 1;
    while (k < leaves.length) {
      const chain = readDottedChainFromLeaves(leaves, k);
      if (!chain) break;
      const key = `${ruleName}:${chain.text}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        const startLf = leaves[k]!;
        const endLf = leaves[chain.nextIdx - 1]!;
        clauses.push({
          ruleName,
          kindLabel: kindLabelOf(ruleName),
          targetPath: chain.text,
          range: { startOffset: baseOffset + startLf.start, endOffset: baseOffset + endLf.end },
        });
      }
      if (leaves[chain.nextIdx]?.text === ",") {
        k = chain.nextIdx + 1;
      } else {
        break;
      }
    }
  }

  return clauses;
}

export interface ParsedMultiplicity {
  lower: number;
  upper: number;
  label: string;
}

export function parseExplicitMultiplicity(db: QueryDB, entry: SymbolEntry): ParsedMultiplicity | null {
  let lowerStr = metaStr(entry, "multiplicityLower")?.trim() ?? "";
  let upperStr = metaStr(entry, "multiplicityUpper")?.trim() ?? "";

  if (!lowerStr) {
    const { node } = getSymbolCst(db, entry);
    if (node) {
      for (const ch of getCstChildren(node)) {
        if (ch.type === "{" || ch.text === "{") break;
        const multRange = ch.type === "MultiplicityRange" ? ch : findFirstDescendant(ch, "MultiplicityRange");
        if (multRange) {
          const lbNode = multRange.childForFieldName?.("lowerBound");
          const ubNode = multRange.childForFieldName?.("upperBound");
          if (lbNode) lowerStr = lbNode.text.trim();
          if (ubNode) upperStr = ubNode.text.trim();
          break;
        }
      }
    }
  }

  if (!lowerStr) return null;

  if (lowerStr === "*" && !upperStr) {
    return { lower: 0, upper: Infinity, label: "*" };
  }

  const parseBoundVal = (s: string): number => {
    const clean = s.trim();
    if (clean === "*" || clean === "Infinity") return Infinity;
    const num = Number(clean);
    return Number.isFinite(num) && Number.isInteger(num) && num >= 0 ? num : NaN;
  };

  const lower = parseBoundVal(lowerStr);
  const upper = upperStr ? parseBoundVal(upperStr) : lower;
  if (Number.isNaN(lower) || Number.isNaN(upper) || lower === Infinity || lower > upper) {
    return null;
  }

  const label = upperStr ? `${lowerStr}..${upperStr}` : lowerStr;
  return { lower, upper, label };
}

export function hasFeatureValueInfo(
  db: QueryDB,
  entry: SymbolEntry,
): { hasValue: boolean; isInitialMutable: boolean; isDefault: boolean } {
  const { node } = getSymbolCst(db, entry);
  if (node) {
    for (const ch of getCstChildren(node)) {
      if (ch.type === "{" || ch.text === "{") break;
      const fv = ch.type === "FeatureValue" ? ch : findFirstDescendant(ch, "FeatureValue");
      if (fv) {
        const fvLeaves = collectCstLeaves(fv);
        const isInitialMutable = fvLeaves.some((l) => l.text === ":=");
        const isDefault = fvLeaves.some((l) => l.text === "default");
        return { hasValue: true, isInitialMutable, isDefault };
      }
    }
  }
  const { leaves } = getSymbolLeavesFast(db, entry);
  for (const lf of leaves) {
    if (lf.text === "{") break;
    if (lf.text === ":=") return { hasValue: true, isInitialMutable: true, isDefault: false };
    if (lf.text === "=") {
      const isDefault = leaves.some((p) => p.end <= lf.start && p.text === "default");
      return { hasValue: true, isInitialMutable: false, isDefault };
    }
  }
  return { hasValue: false, isInitialMutable: false, isDefault: false };
}

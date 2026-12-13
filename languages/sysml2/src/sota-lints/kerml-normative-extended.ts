// SPDX-License-Identifier: AGPL-3.0-or-later

import type { LintRangeOptions, LintResult } from "@modelscript/dsl";
import type { QueryDB, SymbolEntry } from "@modelscript/runtime";
import {
  collectCstLeaves,
  findFirstDescendant,
  getCstChildren,
  getSysmlParser,
  isSysmlIdentLeaf,
  readDottedChainFromLeaves,
  stripLeadingTilde,
  stripSurroundingQuotes,
  type CstLeaf,
  type SysmlCstNode,
} from "../cst-utils.js";
import { isDimensionless, KNOWN_DIMENSIONS, resolveTypeDimension } from "../dimensions.js";
import { createSysML2Diagnostic, SysML2ErrorCode, type SysML2Diagnostic } from "../errors.js";
import { toJsNumber, unwrapSingletonSequence } from "../exact-value.js";
import { createSysML2QueryEngine, createSysML2WorkspaceIndex, loadEmbeddedKerMLStdlib } from "../factory.js";
import { SysML2ModelEvaluator } from "../model-evaluator.js";
import { metaStr, resolveFeatureInScope, resolveTypeOf } from "../queries.js";
import {
  inferExpressionType,
  isStdlibOrBuiltinSymbol,
  isTypeAssignable,
  normalizeTypeName,
  resolvePathInScope,
} from "../type-checker.js";
import { collectOwnExpressionSubtrees } from "./behavioral-modifiers.js";
import { extractMetadataTypeName } from "./hygiene-metadata.js";
import {
  cstHasError,
  emitDiag,
  extractSpecializationClauses,
  findInheritedMemberOnSymbol,
  getFeatureDeclaredTypeRaw,
  getHeaderLeavesBeforeBody,
  getNodeOffsets,
  getSymbolCst,
  hasExternalOrStdlibBaseInHierarchy,
  hasHeaderKeyword,
  isDeclarationEntry,
  isSysmlLanguageSymbol,
  isTruthyMeta,
  resolveSpecializationTarget,
  resolveTypeOrClassifierByName,
  type SysML2LintFn,
} from "./shared.js";

// ---------------------------------------------------------------------------
// Shared Helpers
// ---------------------------------------------------------------------------

function isUserWorkspaceEntry(entry: SymbolEntry): boolean {
  if (!isSysmlLanguageSymbol(entry)) return false;
  if (entry.resourceId?.startsWith("sysml2://stdlib/")) return false;
  return true;
}

function getEffectiveName(db: QueryDB, entry: SymbolEntry): string {
  if (entry.name && entry.name !== "<anonymous>" && entry.name !== entry.ruleName) {
    return stripSurroundingQuotes(entry.name);
  }
  for (const child of db.childrenOf(entry.id)) {
    if (child.ruleName === "OwnedRedefinition" && child.name) {
      const seg = child.name.split("::").pop()?.split(".").pop()?.trim();
      if (seg) return stripSurroundingQuotes(seg);
    }
  }
  return entry.name && entry.name !== "<anonymous>" ? entry.name : entry.ruleName;
}

function getBodyStartOffset(cst: SysmlCstNode, baseOffset: number): number | null {
  for (const ch of getCstChildren(cst)) {
    if (ch.type === "{" || ch.text === "{" || ch.type.endsWith("Body")) {
      const offs = getNodeOffsets(ch, baseOffset);
      if (offs) return offs.startOffset;
    }
  }
  return null;
}

function resolveScopeForOffset(
  db: QueryDB,
  self: SymbolEntry,
  cst: SysmlCstNode,
  baseOffset: number,
  absOffset: number,
): SymbolEntry | undefined {
  if (self.kind === "Definition" || self.kind === "Package" || self.kind === "Enumeration") {
    return self;
  }
  const bodyStart = getBodyStartOffset(cst, baseOffset);
  if (bodyStart !== null && absOffset >= bodyStart) {
    return self;
  }
  return self.parentId !== null ? db.symbol(self.parentId) : self;
}

function resolveIdentInHierarchy(
  db: QueryDB,
  startScope: SymbolEntry | undefined,
  name: string,
  excludeId = -1,
): SymbolEntry | null {
  const clean = stripLeadingTilde(stripSurroundingQuotes(name.trim()));
  if (!clean) return null;

  let cur: SymbolEntry | undefined = startScope;
  const visited = new Set<number>();
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id);
    if (stripSurroundingQuotes(cur.name.trim()) === clean && isDeclarationEntry(cur) && cur.id !== excludeId) {
      return cur;
    }
    const inherited = findInheritedMemberOnSymbol(db, cur, clean, excludeId);
    if (inherited && isDeclarationEntry(inherited)) return inherited;
    cur = cur.parentId !== null ? db.symbol(cur.parentId) : undefined;
  }

  const scopeId = startScope?.id ?? null;
  const viaPath = resolvePathInScope(db, scopeId, clean) ?? resolveFeatureInScope(db, scopeId, clean);
  if (viaPath && viaPath.id !== excludeId && isDeclarationEntry(viaPath)) return viaPath;
  return null;
}

function resolveDottedPathWithConjugation(
  db: QueryDB,
  startScope: SymbolEntry | undefined,
  rawPath: string,
): { symbol: SymbolEntry | null; conjugated: boolean } {
  const clean = rawPath
    .split(".")
    .map((s) => stripSurroundingQuotes(s.trim()))
    .filter(Boolean);
  if (clean.length === 0) return { symbol: null, conjugated: false };

  let curr = resolveIdentInHierarchy(db, startScope, clean[0]!);
  if (!curr) {
    const fallback =
      resolvePathInScope(db, startScope?.id ?? null, clean.join(".")) ??
      resolveFeatureInScope(db, startScope?.id ?? null, clean.join("."));
    return { symbol: fallback, conjugated: false };
  }

  let conjugated = false;
  const checkConj = (sym: SymbolEntry) => {
    if (
      db.childrenOf(sym.id).some((c) => c.ruleName === "ConjugatedPortTyping") ||
      getHeaderLeavesBeforeBody(db, sym).leaves.some((l) => l.text === "~")
    ) {
      conjugated = !conjugated;
    }
  };
  checkConj(curr);

  for (let i = 1; i < clean.length; i++) {
    const seg = clean[i]!;
    const next = findInheritedMemberOnSymbol(db, curr, seg, -1);
    if (!next) return { symbol: null, conjugated };
    curr = next;
    if (i < clean.length - 1) {
      checkConj(curr);
    }
  }

  return { symbol: curr, conjugated };
}

function resolvePortMemberConjugation(db: QueryDB, portSym: SymbolEntry): boolean {
  return (
    db.childrenOf(portSym.id).some((c) => c.ruleName === "ConjugatedPortTyping") ||
    getHeaderLeavesBeforeBody(db, portSym).leaves.some((l) => l.text === "~")
  );
}

// ---------------------------------------------------------------------------
// S5101: Feature Chaining Validation (a.b.c)
// ---------------------------------------------------------------------------

const IMPLICIT_SYSML_CHAIN_FEATURES = new Set<string>([
  "self",
  "that",
  "subparts",
  "startShot",
  "endShot",
  "start",
  "done",
  "entry",
  "exit",
  "all",
  "elements",
  "timeCoincidentOccurrences",
  "spaceTimeCoincidentOccurrences",
  "portions",
  "snapshots",
  "timeslices",
  "enactedPerformances",
  "involvingPerformances",
]);

function hasKnownClosedType(db: QueryDB, sym: SymbolEntry): boolean {
  if (!isUserWorkspaceEntry(sym)) return false;
  if (hasExternalOrStdlibBaseInHierarchy(db, sym)) return false;

  const declared = getFeatureDeclaredTypeRaw(db, sym);
  if (declared?.raw) {
    if (isStdlibOrBuiltinSymbol(declared.raw)) return false;
    const typeSym = resolveTypeOrClassifierByName(db, sym.parentId ?? sym.id, declared.raw);
    if (!typeSym || !isUserWorkspaceEntry(typeSym)) return false;
    if (hasExternalOrStdlibBaseInHierarchy(db, typeSym)) return false;
    return true;
  }

  // Own declaration members directly inside feature body (anonymous/local structure)
  const hasOwnDeclChildren = db.childrenOf(sym.id).some((c) => isDeclarationEntry(c) && c.kind !== "Alias");
  if (hasOwnDeclChildren) return true;

  // Subsetting/redefinition target that itself has a known closed type
  for (const clause of extractSpecializationClauses(db, sym)) {
    if (!clause.targetPath || isStdlibOrBuiltinSymbol(clause.targetPath)) continue;
    const target = resolveSpecializationTarget(db, sym, clause.targetPath, clause.ruleName);
    if (target && isUserWorkspaceEntry(target) && hasKnownClosedType(db, target)) {
      return true;
    }
  }

  return false;
}

function extractChainedTargetsOfFeature(db: QueryDB, sym: SymbolEntry): string[] {
  const { leaves } = getHeaderLeavesBeforeBody(db, sym);
  const chains: string[] = [];
  for (let i = 0; i < leaves.length; i++) {
    if (leaves[i]!.text !== "chains") continue;
    let idx = i + 1;
    while (idx < leaves.length) {
      const ch = readDottedChainFromLeaves(leaves, idx);
      if (!ch) break;
      chains.push(ch.text);
      idx = ch.nextIdx;
      if (leaves[idx]?.text === ",") {
        idx++;
        continue;
      }
      break;
    }
  }
  return chains;
}

function stepFeatureSegment(
  db: QueryDB,
  curr: SymbolEntry,
  seg: string,
  visitedChainIds = new Set<number>(),
): SymbolEntry | null {
  if (visitedChainIds.has(curr.id)) return null;
  visitedChainIds.add(curr.id);

  const direct = findInheritedMemberOnSymbol(db, curr, seg, -1);
  if (direct) return direct;

  const typeSym = resolveTypeOf(db, curr);
  if (typeSym && typeSym.id !== curr.id) {
    const viaType = findInheritedMemberOnSymbol(db, typeSym, seg, -1);
    if (viaType) return viaType;
  }

  // Follow `chains x.y` on `curr` if present
  for (const chainText of extractChainedTargetsOfFeature(db, curr)) {
    const segs = chainText
      .split(".")
      .map((s) => s.trim())
      .filter(Boolean);
    if (segs.length === 0) continue;
    const scopeSym = curr.parentId !== null ? db.symbol(curr.parentId) : curr;
    let target: SymbolEntry | null = resolveIdentInHierarchy(db, scopeSym, segs[0]!);
    for (let i = 1; i < segs.length && target; i++) {
      target = stepFeatureSegment(db, target, segs[i]!, new Set(visitedChainIds));
    }
    if (target) {
      const hit = stepFeatureSegment(db, target, seg, visitedChainIds);
      if (hit) return hit;
    }
  }

  return null;
}

function collectChainOccurrences(
  db: QueryDB,
  self: SymbolEntry,
  cst: SysmlCstNode,
  baseOffset: number,
): Array<{ segments: string[]; chainText: string; node: SysmlCstNode; isHeaderSelfClause: boolean }> {
  const results: Array<{ segments: string[]; chainText: string; node: SysmlCstNode; isHeaderSelfClause: boolean }> = [];
  const seenOffsets = new Set<string>();
  const bodyStart = getBodyStartOffset(cst, baseOffset);

  const ownChainNodes = collectOwnExpressionSubtrees(
    db,
    self,
    cst,
    baseOffset,
    new Set(["OwnedFeatureChain", "PrimaryExpression"]),
  );

  for (const n of ownChainNodes) {
    if (cstHasError(n)) continue;
    const offs = getNodeOffsets(n, baseOffset);
    if (!offs) continue;
    const key = `${offs.startOffset}:${offs.endOffset}`;
    if (seenOffsets.has(key)) continue;

    if (n.type === "OwnedFeatureChain") {
      const segs: string[] = [];
      for (const ch of getCstChildren(n)) {
        if (ch.type === "OwnedFeatureChaining") {
          const txt = stripSurroundingQuotes((ch.text || "").trim());
          if (txt) segs.push(txt);
        }
      }
      if (segs.length >= 2) {
        seenOffsets.add(key);
        const isHeaderSelfClause = bodyStart === null || offs.startOffset < bodyStart;
        results.push({ segments: segs, chainText: segs.join("."), node: n, isHeaderSelfClause });
      }
      continue;
    }

    if (n.type === "PrimaryExpression") {
      // Only handle PrimaryExpression whose base is a FeatureReferenceExpression followed by `.FeatureChainMember`
      const chs = getCstChildren(n);
      const baseNode = n.childForFieldName?.("base") ?? chs[0];
      if (!baseNode || baseNode.type !== "FeatureReferenceExpression") continue;
      const baseOffs = getNodeOffsets(baseNode, baseOffset);
      const baseLeaves = collectCstLeaves(baseNode);
      if (baseLeaves.length !== 1 || !isSysmlIdentLeaf(baseLeaves[0]!.text)) continue;

      const segs: string[] = [stripSurroundingQuotes(baseLeaves[0]!.text)];
      let sawInvalidPostfix = false;
      for (let ci = 0; ci < chs.length; ci++) {
        const ch = chs[ci]!;
        const chOffs = getNodeOffsets(ch, baseOffset);
        if (
          ch.text === "." ||
          ch.type === "." ||
          ch.type === '"."' ||
          (ci === 0 && ch.type === "FeatureReferenceExpression") ||
          (baseOffs && chOffs && chOffs.startOffset === baseOffs.startOffset && chOffs.endOffset === baseOffs.endOffset)
        ) {
          continue;
        }
        if (ch.type === "FeatureChainMember") {
          const segText = stripSurroundingQuotes(
            (ch.childForFieldName?.("memberElement")?.text ?? ch.text ?? "").trim(),
          );
          if (segText && !segText.includes("::")) {
            segs.push(segText);
          } else {
            sawInvalidPostfix = true;
            break;
          }
        } else {
          // Stop at `->`, `#(`, `[`, `.?` — validate the contiguous `.` prefix if length >= 2
          break;
        }
      }
      if (!sawInvalidPostfix && segs.length >= 2) {
        seenOffsets.add(key);
        const isHeaderSelfClause = bodyStart === null || offs.startOffset < bodyStart;
        results.push({ segments: segs, chainText: segs.join("."), node: n, isHeaderSelfClause });
      }
    }
  }

  return results;
}

/**
 * S5101 (`feature-chaining-invalid`): validates `FeatureChaining` (`a.b.c`) segments via `db`
 * resolution and checks for cyclic `chains` / feature-chaining definitions.
 */
export const checkFeatureChainingValidity: SysML2LintFn = (db: QueryDB, self: SymbolEntry) => {
  if (!isUserWorkspaceEntry(self)) return null;
  const { node: cst, baseOffset } = getSymbolCst(db, self);
  if (!cst || cstHasError(cst)) return null;

  const diagnostics: LintResult[] = [];
  const emittedKeys = new Set<string>();

  const pushChainDiag = (chainText: string, detail: string, targetNode?: SysmlCstNode) => {
    const key = `${chainText}:${detail}`;
    if (emittedKeys.has(key)) return;
    emittedKeys.add(key);
    diagnostics.push(
      emitDiag(
        db,
        self,
        SysML2ErrorCode.FEATURE_CHAINING_INVALID,
        [chainText, detail],
        targetNode ? { node: targetNode, baseOffset } : null,
      ),
    );
  };

  // 1. Check cyclic `chains` declarations on `self` (e.g. `feature a chains b.c; feature b chains a.d;` or `feature a chains a.b;`)
  if (self.kind === "Usage") {
    const ownChains = extractChainedTargetsOfFeature(db, self);
    if (ownChains.length > 0) {
      const queue: Array<{ sym: SymbolEntry; trail: string[] }> = [];
      const selfName = getEffectiveName(db, self);
      const scopeSym = self.parentId !== null ? db.symbol(self.parentId) : undefined;
      for (const chText of ownChains) {
        const segs = chText
          .split(".")
          .map((s) => stripSurroundingQuotes(s.trim()))
          .filter(Boolean);
        if (segs.length === 0) continue;
        let curr = resolveIdentInHierarchy(db, scopeSym, segs[0]!);
        if (curr?.id === self.id) {
          pushChainDiag(chText, `cyclic feature chaining back to '${selfName}'`);
          continue;
        }
        for (let i = 1; i < segs.length && curr; i++) {
          curr = stepFeatureSegment(db, curr, segs[i]!);
          if (curr?.id === self.id) {
            pushChainDiag(chText, `cyclic feature chaining back to '${selfName}'`);
            break;
          }
        }
        if (curr && curr.id !== self.id) {
          queue.push({ sym: curr, trail: [selfName, chText] });
        }
      }

      const visited = new Set<number>([self.id]);
      while (queue.length > 0) {
        const { sym, trail } = queue.shift()!;
        if (visited.has(sym.id)) continue;
        visited.add(sym.id);
        for (const nextChain of extractChainedTargetsOfFeature(db, sym)) {
          const segs = nextChain
            .split(".")
            .map((s) => stripSurroundingQuotes(s.trim()))
            .filter(Boolean);
          if (segs.length === 0) continue;
          const symScope = sym.parentId !== null ? db.symbol(sym.parentId) : undefined;
          let cur = resolveIdentInHierarchy(db, symScope, segs[0]!);
          if (cur?.id === self.id) {
            pushChainDiag(ownChains[0]!, `cyclic feature chaining (${[...trail, nextChain].join(" -> ")})`);
            break;
          }
          for (let i = 1; i < segs.length && cur; i++) {
            cur = stepFeatureSegment(db, cur, segs[i]!);
            if (cur?.id === self.id) {
              pushChainDiag(ownChains[0]!, `cyclic feature chaining (${[...trail, nextChain].join(" -> ")})`);
              break;
            }
          }
          if (cur && cur.id !== self.id) {
            queue.push({ sym: cur, trail: [...trail, nextChain] });
          }
        }
      }
    }
  }

  // 2. Validate every feature chain `a.b.c` owned by `self`
  const chains = collectChainOccurrences(db, self, cst, baseOffset);
  for (const item of chains) {
    const { segments, chainText, node, isHeaderSelfClause } = item;
    const firstSeg = segments[0]!;
    if (IMPLICIT_SYSML_CHAIN_FEATURES.has(firstSeg) || isStdlibOrBuiltinSymbol(firstSeg)) continue;

    const offs = getNodeOffsets(node, baseOffset);
    const scopeSym = resolveScopeForOffset(db, self, cst, baseOffset, offs?.startOffset ?? self.startOffset);
    let curr = resolveIdentInHierarchy(db, scopeSym, firstSeg);
    if (!curr || !isUserWorkspaceEntry(curr)) continue;

    if (isHeaderSelfClause && curr.id === self.id && self.kind === "Usage") {
      pushChainDiag(chainText, `cyclic self-referencing feature chain through '${firstSeg}'`, node);
      continue;
    }

    for (let i = 1; i < segments.length; i++) {
      const seg = segments[i]!;
      if (IMPLICIT_SYSML_CHAIN_FEATURES.has(seg)) break;

      const next = stepFeatureSegment(db, curr, seg);
      if (!next) {
        if (hasKnownClosedType(db, curr)) {
          const currType = getFeatureDeclaredTypeRaw(db, curr)?.raw ?? getEffectiveName(db, curr);
          pushChainDiag(
            chainText,
            `segment '${seg}' does not exist on resolved type '${currType}' of '${segments[i - 1]!}'`,
            node,
          );
        }
        break;
      }

      if (isHeaderSelfClause && next.id === self.id && self.kind === "Usage") {
        pushChainDiag(chainText, `cyclic self-referencing feature chain through '${seg}'`, node);
        break;
      }

      if (!isUserWorkspaceEntry(next)) break;
      curr = next;
    }
  }

  if (diagnostics.length === 0) return null;
  return diagnostics.length === 1 ? diagnostics[0]! : diagnostics;
};

// ---------------------------------------------------------------------------
// S5102: Feature Modifier Legality
// ---------------------------------------------------------------------------

const ALLOWED_END_OWNER_RULES = new Set<string>([
  "ConnectionDefinition",
  "ConnectionUsage",
  "InterfaceDefinition",
  "InterfaceUsage",
  "FlowDefinition",
  "FlowUsage",
  "SuccessionFlowUsage",
  "AllocationDefinition",
  "AllocationUsage",
  "BindingConnectorAsUsage",
  "SuccessionAsUsage",
  "KermlConnectorUsage",
  "KermlFlowUsage",
  "KermlSuccessionUsage",
  "KermlBindingConnectorUsage",
  "KermlAssociationDefinition",
  "KermlAssociationStructureDefinition",
  "KermlInteractionDefinition",
]);

function extractAssignParts(assignNode: SysmlCstNode): {
  targetNode: SysmlCstNode | null;
  valueNode: SysmlCstNode | null;
  targetPath: string;
} {
  const targetNode = assignNode.childForFieldName?.("targetFeature") ?? null;
  const valueNode = assignNode.childForFieldName?.("assignedValue") ?? null;
  const targetPath = targetNode?.text?.replace(/\s*\.\s*/g, ".").trim() ?? "";
  return { targetNode, valueNode, targetPath };
}

function hasActualModifier(db: QueryDB, sym: SymbolEntry, keyword: string, metaKey?: string): boolean {
  const { leaves } = getHeaderLeavesBeforeBody(db, sym);
  if (leaves.length > 0) {
    return leaves.some((l) => l.text === keyword);
  }
  return metaKey ? isTruthyMeta(sym, metaKey) : false;
}

function isReadonlyOrConstantTarget(db: QueryDB, sym: SymbolEntry): boolean {
  const { leaves } = getHeaderLeavesBeforeBody(db, sym);
  if (leaves.length > 0) {
    return leaves.some((l) => l.text === "constant" || l.text === "const" || l.text === "readonly");
  }
  return isTruthyMeta(sym, "isConstant");
}

/**
 * S5102 (`feature-modifier-illegal`): validates `end` container legality, `composite` on
 * `AttributeUsage`, `composite` + `portion` mutual exclusion, and `assign` mutating `constant`/`readonly`.
 */
export const checkFeatureModifierLegality: SysML2LintFn = (db: QueryDB, self: SymbolEntry) => {
  if (!isUserWorkspaceEntry(self)) return null;
  const { node: cst, baseOffset } = getSymbolCst(db, self);
  if (cst && cstHasError(cst)) return null;

  const diagnostics: LintResult[] = [];
  const selfName = getEffectiveName(db, self);

  if (self.kind === "Usage") {
    const isEnd = hasActualModifier(db, self, "end", "isEnd");
    if (isEnd) {
      const parentSym = self.parentId !== null ? db.symbol(self.parentId) : undefined;
      if (!parentSym || !ALLOWED_END_OWNER_RULES.has(parentSym.ruleName)) {
        const ownerDesc = parentSym ? `'${parentSym.ruleName}'` : "top-level scope";
        diagnostics.push(
          emitDiag(db, self, SysML2ErrorCode.FEATURE_MODIFIER_ILLEGAL, [
            selfName,
            `'end' modifier is only allowed inside connector, connection, interface, or association definitions/usages (found in ${ownerDesc})`,
          ]),
        );
      }
    }

    const isComposite = hasActualModifier(db, self, "composite");
    if (isComposite && self.ruleName === "AttributeUsage") {
      diagnostics.push(
        emitDiag(db, self, SysML2ErrorCode.FEATURE_MODIFIER_ILLEGAL, [
          selfName,
          `'composite' modifier is disallowed on 'AttributeUsage'`,
        ]),
      );
    }

    const isPortion =
      hasActualModifier(db, self, "portion") ||
      hasActualModifier(db, self, "snapshot") ||
      hasActualModifier(db, self, "timeslice");
    if (isComposite && isPortion) {
      diagnostics.push(
        emitDiag(db, self, SysML2ErrorCode.FEATURE_MODIFIER_ILLEGAL, [
          selfName,
          `'composite' and 'portion' modifiers are mutually exclusive`,
        ]),
      );
    }
  }

  // `constant` / `readonly` mutation check on `AssignActionNode` (both direct symbol and nested CST inside loops/if)
  const assignNodes: SysmlCstNode[] = [];
  if (self.ruleName === "AssignActionNode" && cst) {
    assignNodes.push(cst);
  } else if (cst && (self.kind === "Definition" || self.kind === "Usage")) {
    for (const n of collectOwnExpressionSubtrees(db, self, cst, baseOffset, new Set(["AssignActionNode"]))) {
      assignNodes.push(n);
    }
  }

  for (const aNode of assignNodes) {
    if (cstHasError(aNode)) continue;
    const { targetNode, targetPath } = extractAssignParts(aNode);
    if (!targetNode || !targetPath) continue;
    const offs = getNodeOffsets(aNode, baseOffset);
    const scopeSym =
      self.ruleName === "AssignActionNode"
        ? self.parentId !== null
          ? db.symbol(self.parentId)
          : self
        : resolveScopeForOffset(db, self, cst!, baseOffset, offs?.startOffset ?? self.startOffset);
    const { symbol: targetSym } = resolveDottedPathWithConjugation(db, scopeSym, targetPath);
    if (targetSym && isUserWorkspaceEntry(targetSym) && isReadonlyOrConstantTarget(db, targetSym)) {
      const mod = hasHeaderKeyword(db, targetSym, "readonly") ? "readonly" : "constant";
      diagnostics.push(
        emitDiag(
          db,
          self,
          SysML2ErrorCode.FEATURE_MODIFIER_ILLEGAL,
          [targetPath, `'${mod}' feature '${targetPath}' cannot be mutated by 'assign'`],
          { node: targetNode, baseOffset },
        ),
      );
    }
  }

  if (diagnostics.length === 0) return null;
  return diagnostics.length === 1 ? diagnostics[0]! : diagnostics;
};

// ---------------------------------------------------------------------------
// S5103: Action Control Nodes & Succession Target Validation
// ---------------------------------------------------------------------------

const ACTION_OR_STATE_CONTAINER_RULES = new Set<string>([
  "ActionDefinition",
  "ActionUsage",
  "PerformActionUsage",
  "StateDefinition",
  "StateUsage",
  "ExhibitStateUsage",
  "CalculationDefinition",
  "CalculationUsage",
  "CaseDefinition",
  "CaseUsage",
  "AnalysisCaseDefinition",
  "AnalysisCaseUsage",
  "VerificationCaseDefinition",
  "VerificationCaseUsage",
  "UseCaseDefinition",
  "UseCaseUsage",
]);

const CONTROL_NODE_TYPES = new Set<string>(["DecisionNode", "MergeNode", "ForkNode", "JoinNode"]);

const IMPLICIT_SUCCESSION_ANCHORS = new Set<string>(["start", "done", "entry", "exit", "self", "that"]);

const VALID_SUCCESSION_TARGET_RULES = new Set<string>([
  "ActionUsage",
  "PerformActionUsage",
  "AcceptActionNode",
  "SendActionNode",
  "AssignActionNode",
  "TerminateActionNode",
  "CalculationUsage",
  "CaseUsage",
  "AnalysisCaseUsage",
  "VerificationCaseUsage",
  "UseCaseUsage",
  "KermlStepUsage",
  "KermlExprUsage",
  "StateUsage",
  "ExhibitStateUsage",
  "OccurrenceUsage",
  "EventOccurrenceUsage",
  "ItemUsage",
  "PartUsage",
  "MergeNode",
  "DecisionNode",
  "JoinNode",
  "ForkNode",
]);

const INVALID_SUCCESSION_TARGET_RULES = new Set<string>([
  "AttributeUsage",
  "AttributeDefinition",
  "EnumerationUsage",
  "EnumerationDefinition",
  "EnumeratedValue",
  "Package",
  "LibraryPackage",
  "MetadataDefinition",
  "MetadataUsage",
  "PrefixMetadataUsage",
  "PartDefinition",
  "ItemDefinition",
  "PortDefinition",
  "ConnectionDefinition",
  "InterfaceDefinition",
  "AllocationDefinition",
  "FlowDefinition",
  "ConstraintDefinition",
  "RequirementDefinition",
  "ActionDefinition",
  "StateDefinition",
  "CalculationDefinition",
]);

interface ControlNodeRecord {
  idKey: string;
  name: string;
  kind: "decide" | "merge" | "fork" | "join";
  node: SysmlCstNode;
}

interface SuccessionEdgeRecord {
  sourceKey: string;
  targetKey: string;
  hasGuard: boolean;
}

function unwrapBodyItemsForControl(cst: SysmlCstNode): SysmlCstNode[] {
  const unwrap = (node: SysmlCstNode): SysmlCstNode[] => {
    if (
      node.type.endsWith("BodyItem") ||
      node.type.endsWith("BodyPart") ||
      node.type === "StateDefBody" ||
      node.type === "CalculationBodyPart"
    ) {
      const inner: SysmlCstNode[] = [];
      for (const ch of getCstChildren(node)) {
        if (
          ch.type === "{" ||
          ch.text === "{" ||
          ch.type === "}" ||
          ch.text === "}" ||
          ch.type === ";" ||
          ch.text === ";"
        ) {
          continue;
        }
        inner.push(...unwrap(ch));
      }
      return inner;
    }
    return [node];
  };

  const out: SysmlCstNode[] = [];
  let seenOpenBrace = false;
  const scan = (n: SysmlCstNode) => {
    for (const ch of getCstChildren(n)) {
      if (ch.type === "{" || ch.text === "{") {
        seenOpenBrace = true;
        continue;
      }
      if (!seenOpenBrace) {
        if (ch.type.includes("Body")) scan(ch);
        continue;
      }
      if (ch.type === "}" || ch.text === "}") break;
      out.push(...unwrap(ch));
    }
  };
  scan(cst);
  return out;
}

function extractDeclaredNameFromControlOrStepNode(n: SysmlCstNode): string | null {
  const leaves = collectCstLeaves(n);
  for (let i = 0; i < leaves.length; i++) {
    const t = leaves[i]!.text;
    if (t === "{" || t === ";" || t === ":" || t === ":>" || t === ":>>" || t === "=" || t === ":=") break;
    if (
      t === "decide" ||
      t === "merge" ||
      t === "fork" ||
      t === "join" ||
      t === "action" ||
      t === "state" ||
      t === "perform" ||
      t === "exhibit"
    ) {
      const next = leaves[i + 1]?.text;
      if (next && next !== "action" && next !== "state" && next !== "{" && next !== ";" && next !== ":") {
        return stripSurroundingQuotes(next);
      }
    }
  }
  return null;
}

function cleanConnectorEndTarget(raw: string): string {
  return raw
    .replace(/^[A-Za-z_][A-Za-z0-9_]*\s+(?:references|::>)\s+/, "")
    .replace(/\s*\.\s*/g, ".")
    .replace(/;$/, "")
    .trim();
}

function isInvalidSuccessionTargetSymbol(db: QueryDB, sym: SymbolEntry): boolean {
  if (!isUserWorkspaceEntry(sym)) return false;
  if (VALID_SUCCESSION_TARGET_RULES.has(sym.ruleName)) return false;
  if (INVALID_SUCCESSION_TARGET_RULES.has(sym.ruleName)) return true;

  if (
    sym.ruleName === "ReferenceUsage" ||
    sym.ruleName === "DefaultReferenceUsage" ||
    sym.ruleName === "KermlFeatureUsage"
  ) {
    const typeInfo = getFeatureDeclaredTypeRaw(db, sym);
    if (typeInfo?.raw) {
      const norm = normalizeTypeName(typeInfo.raw);
      if (["Real", "Integer", "Boolean", "String", "Natural", "Positive", "Rational"].includes(norm)) {
        return true;
      }
      const typeSym = resolveTypeOrClassifierByName(db, sym.parentId ?? sym.id, typeInfo.raw);
      if (typeSym && (typeSym.ruleName === "AttributeDefinition" || typeSym.ruleName === "EnumerationDefinition")) {
        return true;
      }
    }
  }
  return false;
}

/**
 * S5103 (`action-control-node-invalid`): validates `decision`/`merge`/`fork`/`join` succession
 * fan-in/fan-out & guards, and ensures `first`/`then` targets resolve to occurrence/action/state/control nodes.
 */
export const checkActionControlNodes: SysML2LintFn = (db: QueryDB, self: SymbolEntry) => {
  if (!isUserWorkspaceEntry(self)) return null;
  const { node: cst, baseOffset } = getSymbolCst(db, self);
  if (!cst || cstHasError(cst)) return null;

  const diagnostics: LintResult[] = [];

  // 1. Validate `SuccessionAsUsage` endpoints directly
  if (self.ruleName === "SuccessionAsUsage") {
    const parentSym = self.parentId !== null ? db.symbol(self.parentId) : undefined;
    const endMembers = getCstChildren(cst).filter((c) => c.type === "ConnectorEndMember");
    for (const em of endMembers) {
      const rawTarget = cleanConnectorEndTarget(em.text || "");
      if (!rawTarget || IMPLICIT_SUCCESSION_ANCHORS.has(rawTarget) || rawTarget.includes(".")) continue;
      const targetSym = resolveIdentInHierarchy(db, parentSym, rawTarget, self.id);
      if (targetSym && isInvalidSuccessionTargetSymbol(db, targetSym)) {
        diagnostics.push(
          emitDiag(
            db,
            self,
            SysML2ErrorCode.ACTION_CONTROL_NODE_INVALID,
            [
              rawTarget,
              `'first'/'then' target '${rawTarget}' (${targetSym.ruleName}) must be an occurrence, action, state, or control node`,
            ],
            { node: em, baseOffset },
          ),
        );
      }
    }
    if (diagnostics.length === 0) return null;
    return diagnostics.length === 1 ? diagnostics[0]! : diagnostics;
  }

  if (!ACTION_OR_STATE_CONTAINER_RULES.has(self.ruleName)) return null;

  const bodyItems = unwrapBodyItemsForControl(cst);
  if (bodyItems.length === 0) return null;

  const controlNodes: ControlNodeRecord[] = [];
  const edges: SuccessionEdgeRecord[] = [];
  const controlNodeByName = new Map<string, ControlNodeRecord>();
  let anonCounter = 0;
  let lastNodeKey: string | null = null;
  let pendingFirstSourceKey: string | null = null;

  const controlKindFromCstType = (t: string): ControlNodeRecord["kind"] | null => {
    switch (t) {
      case "DecisionNode":
        return "decide";
      case "MergeNode":
        return "merge";
      case "ForkNode":
        return "fork";
      case "JoinNode":
        return "join";
      default:
        return null;
    }
  };

  const checkTargetEndpoint = (rawTarget: string, targetCst: SysmlCstNode) => {
    if (!rawTarget || IMPLICIT_SUCCESSION_ANCHORS.has(rawTarget) || rawTarget.includes(".")) return;
    const targetSym = resolveIdentInHierarchy(db, self, rawTarget);
    if (targetSym && isInvalidSuccessionTargetSymbol(db, targetSym)) {
      diagnostics.push(
        emitDiag(
          db,
          self,
          SysML2ErrorCode.ACTION_CONTROL_NODE_INVALID,
          [
            rawTarget,
            `'first'/'then' target '${rawTarget}' (${targetSym.ruleName}) must be an occurrence, action, state, or control node`,
          ],
          { node: targetCst, baseOffset },
        ),
      );
    }
  };

  // Note: inside `_ActionBodyItem`: `seq($["_OptEmptySuccession"]!, $["OccurrenceUsageMember"]!)`
  // and `seq($["_OptEmptySuccession"]!, $["ActionNodeMember"]!)` flatten into siblings:
  // `[EmptySuccessionMember?, OccurrenceUsageMember|ActionNodeMember]`!
  let pendingEmptySuccession = false;

  for (const item of bodyItems) {
    if (item.type === "EmptySuccessionMember") {
      pendingEmptySuccession = true;
      continue;
    }

    // Extract inner node from OccurrenceUsageMember / ActionNodeMember / NonOccurrenceUsageMember
    let innerNode = item;
    if (
      item.type === "ActionNodeMember" ||
      item.type === "OccurrenceUsageMember" ||
      item.type === "NonOccurrenceUsageMember"
    ) {
      const inner =
        item.childForFieldName?.("ownedRelatedElement") ??
        getCstChildren(item).find((c) => c.type !== "VisibilityIndicator");
      if (inner) innerNode = inner;
      if (innerNode.type === "ControlNode") {
        const cn = getCstChildren(innerNode).find((c) => CONTROL_NODE_TYPES.has(c.type));
        if (cn) innerNode = cn;
      }
    }

    const ctrlKind = controlKindFromCstType(innerNode.type);
    if (ctrlKind) {
      const declaredName = extractDeclaredNameFromControlOrStepNode(innerNode);
      const idKey = declaredName ?? `__anon_${ctrlKind}_${++anonCounter}`;
      const rec: ControlNodeRecord = {
        idKey,
        name: declaredName ?? ctrlKind,
        kind: ctrlKind,
        node: innerNode,
      };
      controlNodes.push(rec);
      if (declaredName) controlNodeByName.set(declaredName, rec);

      if (pendingEmptySuccession && lastNodeKey) {
        edges.push({ sourceKey: lastNodeKey, targetKey: idKey, hasGuard: false });
      }
      if (pendingFirstSourceKey) {
        edges.push({ sourceKey: pendingFirstSourceKey, targetKey: idKey, hasGuard: false });
        pendingFirstSourceKey = null;
      }

      // Inspect DecisionNode's own body (`decide d { if cond then a; else b; }`) for outgoing edges
      if (ctrlKind === "decide") {
        for (const sub of unwrapBodyItemsForControl(innerNode)) {
          if (sub.type === "TargetSuccessionMember") {
            const subEnd = getCstChildren(sub).find((c) => c.type === "ConnectorEndMember");
            const tgt = cleanConnectorEndTarget(subEnd?.text || "");
            if (tgt) {
              if (subEnd) checkTargetEndpoint(tgt, subEnd);
              const subLeaves = collectCstLeaves(sub);
              const kw =
                subLeaves[0]?.text === "private" ||
                subLeaves[0]?.text === "public" ||
                subLeaves[0]?.text === "protected"
                  ? subLeaves[1]?.text
                  : subLeaves[0]?.text;
              const hasGuard = kw === "if" || kw === "else" || Boolean(sub.childForFieldName?.("guard"));
              edges.push({ sourceKey: idKey, targetKey: tgt, hasGuard });
            }
          }
        }
      }

      lastNodeKey = idKey;
      pendingEmptySuccession = false;
      continue;
    }

    if (
      innerNode.type === "ActionUsage" ||
      innerNode.type === "PerformActionUsage" ||
      innerNode.type === "AcceptActionNode" ||
      innerNode.type === "SendActionNode" ||
      innerNode.type === "AssignActionNode" ||
      innerNode.type === "TerminateActionNode" ||
      innerNode.type === "StateUsage" ||
      innerNode.type === "ExhibitStateUsage" ||
      innerNode.type === "OccurrenceUsage" ||
      innerNode.type === "EventOccurrenceUsage" ||
      innerNode.type === "IfNode" ||
      innerNode.type === "WhileLoopNode" ||
      innerNode.type === "ForLoopNode"
    ) {
      const stepName = extractDeclaredNameFromControlOrStepNode(innerNode) ?? `__step_${++anonCounter}`;
      if (pendingEmptySuccession && lastNodeKey) {
        edges.push({ sourceKey: lastNodeKey, targetKey: stepName, hasGuard: false });
      }
      if (pendingFirstSourceKey) {
        edges.push({ sourceKey: pendingFirstSourceKey, targetKey: stepName, hasGuard: false });
        pendingFirstSourceKey = null;
      }
      lastNodeKey = stepName;
      pendingEmptySuccession = false;
      continue;
    }

    pendingEmptySuccession = false;

    if (item.type === "TargetSuccessionMember") {
      const endMem = getCstChildren(item).find((c) => c.type === "ConnectorEndMember");
      if (!endMem) continue;
      const targetName = cleanConnectorEndTarget(endMem.text || "");
      if (!targetName) continue;
      checkTargetEndpoint(targetName, endMem);

      const leaves = collectCstLeaves(item);
      const firstKw =
        leaves[0]?.text === "private" || leaves[0]?.text === "public" || leaves[0]?.text === "protected"
          ? leaves[1]?.text
          : leaves[0]?.text;
      if (firstKw === "first") {
        pendingFirstSourceKey = targetName;
      } else if (lastNodeKey) {
        const hasGuard = firstKw === "if" || firstKw === "else" || Boolean(item.childForFieldName?.("guard"));
        edges.push({ sourceKey: lastNodeKey, targetKey: targetName, hasGuard });
      }
      continue;
    }

    if (innerNode.type === "SuccessionAsUsage" || innerNode.type === "SuccessionFlowUsage") {
      const ends = getCstChildren(innerNode).filter(
        (c) => c.type === "ConnectorEndMember" || c.type === "FlowEndMember",
      );
      if (ends.length >= 2) {
        const srcName = cleanConnectorEndTarget(ends[0]!.text || "");
        const tgtName = cleanConnectorEndTarget(ends[1]!.text || "");
        if (srcName && tgtName) {
          const hasGuard =
            Boolean(innerNode.childForFieldName?.("guard")) ||
            collectCstLeaves(innerNode).some((l) => l.text === "if" || l.text === "else");
          edges.push({ sourceKey: srcName, targetKey: tgtName, hasGuard });
        }
      }
    }
  }

  // Evaluate control node fan-in, fan-out, and guard constraints
  for (const ctrl of controlNodes) {
    const incoming = edges.filter((e) => e.targetKey === ctrl.idKey);
    const outgoing = edges.filter((e) => e.sourceKey === ctrl.idKey);

    if (ctrl.kind === "fork" && outgoing.length < 2) {
      diagnostics.push(
        emitDiag(
          db,
          self,
          SysML2ErrorCode.ACTION_CONTROL_NODE_INVALID,
          [
            ctrl.name,
            `'fork' node '${ctrl.name}' must have at least 2 outgoing successions (found ${outgoing.length})`,
          ],
          { node: ctrl.node, baseOffset },
        ),
      );
    } else if (ctrl.kind === "join" && incoming.length < 2) {
      diagnostics.push(
        emitDiag(
          db,
          self,
          SysML2ErrorCode.ACTION_CONTROL_NODE_INVALID,
          [
            ctrl.name,
            `'join' node '${ctrl.name}' must have at least 2 incoming successions (found ${incoming.length})`,
          ],
          { node: ctrl.node, baseOffset },
        ),
      );
    } else if (ctrl.kind === "merge" && incoming.length < 2) {
      diagnostics.push(
        emitDiag(
          db,
          self,
          SysML2ErrorCode.ACTION_CONTROL_NODE_INVALID,
          [
            ctrl.name,
            `'merge' node '${ctrl.name}' must have at least 2 incoming successions (found ${incoming.length})`,
          ],
          { node: ctrl.node, baseOffset },
        ),
      );
    } else if (ctrl.kind === "decide") {
      if (outgoing.length === 0 || !outgoing.some((e) => e.hasGuard)) {
        diagnostics.push(
          emitDiag(
            db,
            self,
            SysML2ErrorCode.ACTION_CONTROL_NODE_INVALID,
            [ctrl.name, `'decision' node '${ctrl.name}' must have guarded outgoing branches`],
            { node: ctrl.node, baseOffset },
          ),
        );
      }
    }
  }

  if (diagnostics.length === 0) return null;
  return diagnostics.length === 1 ? diagnostics[0]! : diagnostics;
};

// ---------------------------------------------------------------------------
// S5104: Send / Accept Payload & Assign Action Validation
// ---------------------------------------------------------------------------

function collectPortPayloadTypes(
  db: QueryDB,
  portOrFlowSym: SymbolEntry,
  wantDirection: "send" | "accept",
  conjugated: boolean,
): string[] {
  if (!isUserWorkspaceEntry(portOrFlowSym)) return [];

  // Direct ItemUsage / AttributeUsage / ReferenceUsage target
  if (
    portOrFlowSym.ruleName === "ItemUsage" ||
    portOrFlowSym.ruleName === "AttributeUsage" ||
    portOrFlowSym.ruleName === "ReferenceUsage" ||
    portOrFlowSym.ruleName === "DefaultReferenceUsage"
  ) {
    const t = getFeatureDeclaredTypeRaw(db, portOrFlowSym)?.raw;
    return t ? [t] : [];
  }

  const effConj = resolvePortMemberConjugation(db, portOrFlowSym) ? !conjugated : conjugated;
  // On a normal port: `send` expects `out`/`inout`, `accept` expects `in`/`inout`.
  // When conjugated (`~`): `send` expects `in`/`inout`, `accept` expects `out`/`inout`.
  const expectedDir = wantDirection === "send" ? (effConj ? "in" : "out") : effConj ? "out" : "in";

  const portDef = resolveTypeOf(db, portOrFlowSym);
  const sources = portDef && isUserWorkspaceEntry(portDef) ? [portOrFlowSym, portDef] : [portOrFlowSym];

  const matchingDirTypes: string[] = [];
  const allItemTypes: string[] = [];

  for (const src of sources) {
    for (const ch of db.childrenOf(src.id)) {
      if (!isDeclarationEntry(ch) || ch.kind !== "Usage") continue;
      if (
        ch.ruleName !== "ItemUsage" &&
        ch.ruleName !== "AttributeUsage" &&
        ch.ruleName !== "ReferenceUsage" &&
        ch.ruleName !== "DefaultReferenceUsage" &&
        ch.ruleName !== "PortUsage"
      ) {
        continue;
      }
      const tInfo = getFeatureDeclaredTypeRaw(db, ch);
      if (!tInfo?.raw) continue;
      const dir =
        metaStr(ch, "direction")?.toLowerCase() ??
        (hasHeaderKeyword(db, ch, "in")
          ? "in"
          : hasHeaderKeyword(db, ch, "out")
            ? "out"
            : hasHeaderKeyword(db, ch, "inout")
              ? "inout"
              : null);
      if (dir === expectedDir || dir === "inout") {
        matchingDirTypes.push(tInfo.raw);
      } else if (!dir && ch.ruleName === "ItemUsage") {
        allItemTypes.push(tInfo.raw);
      }
    }
  }

  return matchingDirTypes.length > 0 ? matchingDirTypes : allItemTypes;
}

function isKnownResolvableType(db: QueryDB, scopeId: number | null, typeName: string): boolean {
  if (!typeName) return false;
  if (isStdlibOrBuiltinSymbol(typeName)) return true;
  const sym = resolveTypeOrClassifierByName(db, scopeId, typeName);
  return Boolean(sym && isSysmlLanguageSymbol(sym));
}

/**
 * S5104 (`action-payload-or-target-invalid`): validates `send`/`accept` payload type conformance
 * against target port/item types, and validates `assign` LHS mutability & RHS type conformance.
 */
export const checkActionPayloadAndAssignment: SysML2LintFn = (db: QueryDB, self: SymbolEntry) => {
  if (!isUserWorkspaceEntry(self)) return null;
  const { node: cst, baseOffset } = getSymbolCst(db, self);
  if (!cst || cstHasError(cst)) return null;

  const diagnostics: LintResult[] = [];
  const evalScopeId = self.kind === "Definition" || self.kind === "Package" ? self.id : (self.parentId ?? self.id);
  const evalScopeSym = evalScopeId !== null ? db.symbol(evalScopeId) : undefined;

  const validateSendNode = (sendNode: SysmlCstNode, scopeSym: SymbolEntry | undefined, scopeId: number | null) => {
    if (cstHasError(sendNode)) return;
    const sentItemNode = sendNode.childForFieldName?.("sentItem") ?? null;
    if (!sentItemNode) return;
    const sentInfer = inferExpressionType(db, sentItemNode, scopeId);
    const sentType = sentInfer.typeName;
    if (!sentType || !isKnownResolvableType(db, scopeId, sentType)) return;

    // Locate `via <OwnedReferenceSubsetting>` or `to <receiver>`
    const viaNode = getCstChildren(sendNode).find((c) => c.type === "OwnedReferenceSubsetting");
    const receiverNode = sendNode.childForFieldName?.("receiver") ?? null;
    const targetPath = (viaNode?.text ?? receiverNode?.text ?? "").replace(/\s*\.\s*/g, ".").trim();
    if (!targetPath) return;

    const { symbol: targetSym, conjugated } = resolveDottedPathWithConjugation(db, scopeSym, targetPath);
    if (!targetSym || !isUserWorkspaceEntry(targetSym)) return;

    const expectedTypes = collectPortPayloadTypes(db, targetSym, "send", conjugated).filter((t) =>
      isKnownResolvableType(db, targetSym.parentId ?? scopeId, t),
    );
    if (expectedTypes.length === 0) return;

    const matchesAny = expectedTypes.some((exp) => isTypeAssignable(db, sentType, exp));
    if (!matchesAny) {
      const actionLabel = getEffectiveName(db, self);
      diagnostics.push(
        emitDiag(
          db,
          self,
          SysML2ErrorCode.ACTION_PAYLOAD_OR_TARGET_INVALID,
          [
            actionLabel,
            `'send' payload type '${normalizeTypeName(sentType)}' does not conform to target '${targetPath}' expected type '${expectedTypes.map(normalizeTypeName).join(" | ")}'`,
          ],
          { node: sentItemNode, baseOffset },
        ),
      );
    }
  };

  const validateAcceptNode = (acceptNode: SysmlCstNode, scopeSym: SymbolEntry | undefined, scopeId: number | null) => {
    if (cstHasError(acceptNode)) return;
    const payloadMember = getCstChildren(acceptNode).find((c) => c.type === "PayloadFeatureMember");
    const viaNode = getCstChildren(acceptNode).find((c) => c.type === "OwnedReferenceSubsetting");
    if (!payloadMember || !viaNode) return;

    const typing = findFirstDescendant(payloadMember, "OwnedFeatureTyping");
    if (!typing) return;
    const qn = findFirstDescendant(typing, "QualifiedName");
    const payloadType = stripLeadingTilde((qn?.text ?? typing.text ?? "").replace(/^:\s*|^typed\s+by\s+/i, "").trim());
    if (!payloadType || !isKnownResolvableType(db, scopeId, payloadType)) return;

    const portPath = (viaNode.text ?? "").replace(/\s*\.\s*/g, ".").trim();
    if (!portPath) return;

    const { symbol: portSym, conjugated } = resolveDottedPathWithConjugation(db, scopeSym, portPath);
    if (!portSym || !isUserWorkspaceEntry(portSym)) return;

    const expectedTypes = collectPortPayloadTypes(db, portSym, "accept", conjugated).filter((t) =>
      isKnownResolvableType(db, portSym.parentId ?? scopeId, t),
    );
    if (expectedTypes.length === 0) return;

    const matchesAny = expectedTypes.some(
      (exp) => isTypeAssignable(db, exp, payloadType) || isTypeAssignable(db, payloadType, exp),
    );
    if (!matchesAny) {
      const actionLabel = getEffectiveName(db, self);
      diagnostics.push(
        emitDiag(
          db,
          self,
          SysML2ErrorCode.ACTION_PAYLOAD_OR_TARGET_INVALID,
          [
            actionLabel,
            `'accept' payload type '${normalizeTypeName(payloadType)}' does not conform to port '${portPath}' item type '${expectedTypes.map(normalizeTypeName).join(" | ")}'`,
          ],
          { node: qn ?? typing, baseOffset },
        ),
      );
    }
  };

  const validateAssignNode = (assignNode: SysmlCstNode, scopeSym: SymbolEntry | undefined, scopeId: number | null) => {
    if (cstHasError(assignNode)) return;
    const { targetNode, valueNode, targetPath } = extractAssignParts(assignNode);
    if (!targetNode || !valueNode || !targetPath) return;

    const { symbol: targetSym } = resolveDottedPathWithConjugation(db, scopeSym, targetPath);
    if (!targetSym || !isUserWorkspaceEntry(targetSym)) return;

    if (isReadonlyOrConstantTarget(db, targetSym)) {
      const mod = hasHeaderKeyword(db, targetSym, "readonly") ? "readonly" : "constant";
      diagnostics.push(
        emitDiag(
          db,
          self,
          SysML2ErrorCode.ACTION_PAYLOAD_OR_TARGET_INVALID,
          [targetPath, `cannot assign to '${mod}' feature '${targetPath}'`],
          { node: targetNode, baseOffset },
        ),
      );
    }

    const lhsType = getFeatureDeclaredTypeRaw(db, targetSym)?.raw;
    if (!lhsType || !isKnownResolvableType(db, targetSym.parentId ?? scopeId, lhsType)) return;

    const rhsInfer = inferExpressionType(db, valueNode, scopeId);
    const rhsType = rhsInfer.typeName;
    if (!rhsType || !isKnownResolvableType(db, scopeId, rhsType)) return;

    if (!isTypeAssignable(db, rhsType, lhsType)) {
      diagnostics.push(
        emitDiag(
          db,
          self,
          SysML2ErrorCode.ACTION_PAYLOAD_OR_TARGET_INVALID,
          [
            targetPath,
            `assigned value type '${normalizeTypeName(rhsType)}' does not conform to target '${targetPath}' type '${normalizeTypeName(lhsType)}'`,
          ],
          { node: valueNode, baseOffset },
        ),
      );
    }
  };

  if (self.ruleName === "SendActionNode") {
    validateSendNode(cst, evalScopeSym, evalScopeId);
  } else if (self.ruleName === "AcceptActionNode") {
    validateAcceptNode(cst, evalScopeSym, evalScopeId);
  } else if (self.ruleName === "AssignActionNode") {
    validateAssignNode(cst, evalScopeSym, evalScopeId);
  } else if (self.kind === "Definition" || self.kind === "Usage") {
    // Also inspect nested send/accept/assign nodes inside IfNode/WhileLoopNode/ForLoopNode not owned by child symbols
    for (const sNode of collectOwnExpressionSubtrees(db, self, cst, baseOffset, new Set(["SendActionNode"]))) {
      validateSendNode(sNode, self, self.id);
    }
    for (const acNode of collectOwnExpressionSubtrees(db, self, cst, baseOffset, new Set(["AcceptActionNode"]))) {
      validateAcceptNode(acNode, self, self.id);
    }
    for (const asNode of collectOwnExpressionSubtrees(db, self, cst, baseOffset, new Set(["AssignActionNode"]))) {
      validateAssignNode(asNode, self, self.id);
    }
  }

  if (diagnostics.length === 0) return null;
  return diagnostics.length === 1 ? diagnostics[0]! : diagnostics;
};

// ---------------------------------------------------------------------------
// S5105: Flow Direction & Multiplicity Compatibility
// ---------------------------------------------------------------------------

interface FlowMultRange {
  lower: number;
  upper: number | null; // null represents `*`
  label: string;
}

function extractExplicitFlowMultiplicity(db: QueryDB, sym: SymbolEntry): FlowMultRange | null {
  const { leaves } = getHeaderLeavesBeforeBody(db, sym);
  const openBrk = leaves.findIndex((l, idx) => l.text === "[" && (idx === 0 || !/^[0-9]/.test(leaves[idx - 1]!.text)));
  if (openBrk === -1) return null;

  let depth = 0;
  let closeBrk = -1;
  for (let i = openBrk; i < leaves.length; i++) {
    if (leaves[i]!.text === "[") depth++;
    else if (leaves[i]!.text === "]") {
      depth--;
      if (depth === 0) {
        closeBrk = i;
        break;
      }
    }
  }
  if (closeBrk <= openBrk + 1) return null;

  const inner = leaves.slice(openBrk + 1, closeBrk);
  const dotDot = inner.findIndex((l) => l.text === "..");
  const ev = new SysML2ModelEvaluator(db);
  const scopeSym = sym.parentId !== null ? db.symbol(sym.parentId) : undefined;

  const evalScalar = (slice: readonly CstLeaf[]): number | null => {
    const txt = slice
      .map((l) => l.text)
      .join(" ")
      .trim();
    if (!txt || txt === "*") return null;
    const raw = unwrapSingletonSequence(ev.evaluateExpression(txt, scopeSym ?? null));
    if (raw.kind !== "integer" && raw.kind !== "rational" && raw.kind !== "approx") return null;
    const n = toJsNumber(raw);
    return n !== null && Number.isInteger(n) && n >= 0 ? n : null;
  };

  if (dotDot === -1) {
    const singleText = inner
      .map((l) => l.text)
      .join("")
      .trim();
    if (singleText === "*") return { lower: 0, upper: null, label: "*" };
    const n = evalScalar(inner);
    if (n === null) return null;
    return { lower: n, upper: n, label: String(n) };
  }

  const loSlice = inner.slice(0, dotDot);
  const hiSlice = inner.slice(dotDot + 1);
  const lo = evalScalar(loSlice);
  if (lo === null) return null;
  const hiText = hiSlice
    .map((l) => l.text)
    .join("")
    .trim();
  if (hiText === "*") return { lower: lo, upper: null, label: `${lo}..*` };
  const hi = evalScalar(hiSlice);
  if (hi === null || hi < lo) return null;
  return { lower: lo, upper: hi, label: `${lo}..${hi}` };
}

function getEffectiveEndpointDirection(
  db: QueryDB,
  sym: SymbolEntry,
  conjugatedByPrefix: boolean,
): "in" | "out" | "inout" | null {
  let rawDir = metaStr(sym, "direction")?.toLowerCase() ?? null;
  if (!rawDir) {
    if (hasHeaderKeyword(db, sym, "in")) rawDir = "in";
    else if (hasHeaderKeyword(db, sym, "out")) rawDir = "out";
    else if (hasHeaderKeyword(db, sym, "inout")) rawDir = "inout";
  }

  // If the endpoint is a PortUsage without explicit direction, inspect its PortDefinition if unambiguous
  if (!rawDir && sym.ruleName === "PortUsage") {
    const portDef = resolveTypeOf(db, sym);
    if (portDef && isUserWorkspaceEntry(portDef)) {
      const dirs = new Set<string>();
      for (const ch of db.childrenOf(portDef.id)) {
        if (!isDeclarationEntry(ch) || ch.kind !== "Usage") continue;
        const d =
          metaStr(ch, "direction")?.toLowerCase() ??
          (hasHeaderKeyword(db, ch, "in")
            ? "in"
            : hasHeaderKeyword(db, ch, "out")
              ? "out"
              : hasHeaderKeyword(db, ch, "inout")
                ? "inout"
                : null);
        if (d) dirs.add(d);
      }
      if (dirs.size === 1) {
        rawDir = dirs.values().next().value ?? null;
      }
    }
  }

  if (rawDir !== "in" && rawDir !== "out" && rawDir !== "inout") return null;
  const effConj = resolvePortMemberConjugation(db, sym) ? !conjugatedByPrefix : conjugatedByPrefix;
  if (effConj) {
    if (rawDir === "in") return "out";
    if (rawDir === "out") return "in";
  }
  return rawDir;
}

/**
 * S5105 (`flow-direction-multiplicity-mismatch`): validates `FlowUsage` / `SuccessionFlowUsage`
 * endpoint directions (`source` is `out`/`inout`, `target` is `in`/`inout`) and multiplicity compatibility.
 */
export const checkFlowDirectionAndMultiplicity: SysML2LintFn = (db: QueryDB, self: SymbolEntry) => {
  if (!isUserWorkspaceEntry(self)) return null;
  if (self.ruleName !== "FlowUsage" && self.ruleName !== "SuccessionFlowUsage" && self.ruleName !== "KermlFlowUsage") {
    return null;
  }

  const { node: cst, baseOffset } = getSymbolCst(db, self);
  if (!cst || cstHasError(cst)) return null;

  const endMembers: SysmlCstNode[] = [];
  for (const ch of getCstChildren(cst)) {
    if (ch.type === "{" || ch.text === "{") break;
    if (ch.type === "FlowEndMember" || ch.type === "ConnectorEndMember") {
      endMembers.push(ch);
    }
  }
  if (endMembers.length < 2) return null;

  const srcPath = cleanConnectorEndTarget(endMembers[0]!.text || "");
  const dstPath = cleanConnectorEndTarget(endMembers[1]!.text || "");
  if (!srcPath || !dstPath) return null;

  const parentSym = self.parentId !== null ? db.symbol(self.parentId) : undefined;
  const srcRes = resolveDottedPathWithConjugation(db, parentSym, srcPath);
  const dstRes = resolveDottedPathWithConjugation(db, parentSym, dstPath);
  if (!srcRes.symbol || !dstRes.symbol) return null;
  if (!isUserWorkspaceEntry(srcRes.symbol) || !isUserWorkspaceEntry(dstRes.symbol)) return null;

  const diagnostics: LintResult[] = [];
  const flowLabel = getEffectiveName(db, self);

  const srcDir = getEffectiveEndpointDirection(db, srcRes.symbol, srcRes.conjugated);
  if (srcDir === "in") {
    diagnostics.push(
      emitDiag(
        db,
        self,
        SysML2ErrorCode.FLOW_DIRECTION_MULTIPLICITY_MISMATCH,
        [flowLabel, `flow source '${srcPath}' has direction 'in', expected 'out' or 'inout'`],
        { node: endMembers[0]!, baseOffset },
      ),
    );
  }

  const dstDir = getEffectiveEndpointDirection(db, dstRes.symbol, dstRes.conjugated);
  if (dstDir === "out") {
    diagnostics.push(
      emitDiag(
        db,
        self,
        SysML2ErrorCode.FLOW_DIRECTION_MULTIPLICITY_MISMATCH,
        [flowLabel, `flow target '${dstPath}' has direction 'out', expected 'in' or 'inout'`],
        { node: endMembers[1]!, baseOffset },
      ),
    );
  }

  const srcMult = extractExplicitFlowMultiplicity(db, srcRes.symbol);
  const dstMult = extractExplicitFlowMultiplicity(db, dstRes.symbol);
  if (srcMult && dstMult) {
    const incompatLower = srcMult.lower < dstMult.lower;
    const incompatUpper = dstMult.upper !== null && (srcMult.upper === null || srcMult.upper > dstMult.upper);
    if (incompatLower || incompatUpper) {
      diagnostics.push(
        emitDiag(
          db,
          self,
          SysML2ErrorCode.FLOW_DIRECTION_MULTIPLICITY_MISMATCH,
          [
            flowLabel,
            `source '${srcPath}' multiplicity [${srcMult.label}] is incompatible with target '${dstPath}' multiplicity [${dstMult.label}]`,
          ],
          { node: endMembers[1]!, baseOffset },
        ),
      );
    }
  }

  if (diagnostics.length === 0) return null;
  return diagnostics.length === 1 ? diagnostics[0]! : diagnostics;
};

// ---------------------------------------------------------------------------
// S5106: Verification Case Verdict & Actor/Stakeholder Classifier Typing
// ---------------------------------------------------------------------------

const VALID_ACTOR_CLASSIFIER_RULES = new Set<string>([
  "PartDefinition",
  "ItemDefinition",
  "OccurrenceDefinition",
  "IndividualDefinition",
  "UserDefinedDefinition",
  "KermlClassDefinition",
  "KermlStructureDefinition",
]);

const INVALID_ACTOR_CLASSIFIER_RULES = new Set<string>([
  "AttributeDefinition",
  "EnumerationDefinition",
  "ActionDefinition",
  "StateDefinition",
  "CalculationDefinition",
  "ConstraintDefinition",
  "RequirementDefinition",
  "ConcernDefinition",
  "CaseDefinition",
  "AnalysisCaseDefinition",
  "VerificationCaseDefinition",
  "UseCaseDefinition",
  "PortDefinition",
  "ConnectionDefinition",
  "InterfaceDefinition",
  "AllocationDefinition",
  "FlowDefinition",
  "MetadataDefinition",
  "ViewDefinition",
  "ViewpointDefinition",
  "RenderingDefinition",
  "KermlDataTypeDefinition",
  "KermlBehaviorDefinition",
  "KermlFunctionDefinition",
  "KermlPredicateDefinition",
  "KermlMetaclassDefinition",
  "Package",
  "LibraryPackage",
]);

function isVerdictKindConforming(db: QueryDB, typeName: string): boolean {
  const norm = normalizeTypeName(typeName);
  if (norm === "VerdictKind") return true;
  return isTypeAssignable(db, typeName, "VerdictKind");
}

function inferVerificationResultExprType(db: QueryDB, exprNode: SysmlCstNode, scopeId: number | null): string | null {
  const txt = (exprNode.text ?? "").trim();
  if (!txt) return null;
  if (txt.startsWith("VerdictKind::") || /^PassIf\s*\(/.test(txt)) {
    return "VerdictKind";
  }
  const res = inferExpressionType(db, exprNode, scopeId);
  if (res.typeName) return res.typeName;

  // Handle `VerdictKind::pass` / enum literal resolved to EnumeratedValue whose parent is VerdictKind
  const refSym = resolvePathInScope(db, scopeId, txt);
  if (refSym?.ruleName === "EnumeratedValue" && refSym.parentId !== null) {
    const enumDef = db.symbol(refSym.parentId);
    if (enumDef && isVerdictKindConforming(db, enumDef.name)) {
      return "VerdictKind";
    }
  }
  return null;
}

/**
 * S5106 (`verification-verdict-type-mismatch`): validates that `VerificationCaseDefinition` /
 * `VerificationCaseUsage` return/result conforms to `VerdictKind`, and `actor`/`stakeholder`
 * usages are typed by valid part/item/person/occurrence classifiers.
 */
export const checkVerificationVerdictAndActors: SysML2LintFn = (db: QueryDB, self: SymbolEntry) => {
  if (!isUserWorkspaceEntry(self)) return null;
  const { node: cst, baseOffset } = getSymbolCst(db, self);
  if (cst && cstHasError(cst)) return null;

  const diagnostics: LintResult[] = [];
  const selfName = getEffectiveName(db, self);

  // 1. VerificationCaseDefinition / VerificationCaseUsage return & result verdict check
  if (self.ruleName === "VerificationCaseDefinition" || self.ruleName === "VerificationCaseUsage") {
    if (cst) {
      const returnMembers = collectOwnExpressionSubtrees(db, self, cst, baseOffset, new Set(["ReturnParameterMember"]));
      for (const rm of returnMembers) {
        const usageEl =
          rm.childForFieldName?.("ownedRelatedElement") ?? getCstChildren(rm).find((c) => c.type !== "return");
        if (!usageEl) continue;

        const typing = findFirstDescendant(usageEl, "OwnedFeatureTyping");
        if (typing) {
          const qn = findFirstDescendant(typing, "QualifiedName");
          const rawType = stripLeadingTilde(
            (qn?.text ?? typing.text ?? "").replace(/^:\s*|^typed\s+by\s+/i, "").trim(),
          );
          if (rawType && isKnownResolvableType(db, self.id, rawType) && !isVerdictKindConforming(db, rawType)) {
            diagnostics.push(
              emitDiag(
                db,
                self,
                SysML2ErrorCode.VERIFICATION_VERDICT_TYPE_MISMATCH,
                [selfName, `verification 'return' type '${rawType}' does not conform to 'VerdictKind'`],
                { node: qn ?? typing, baseOffset },
              ),
            );
          }
          continue;
        }

        const valNode = findFirstDescendant(usageEl, "FeatureValue");
        const valExpr =
          valNode?.childForFieldName?.("ownedRelatedElement") ?? findFirstDescendant(valNode, "OwnedExpression");
        if (valExpr) {
          const inferred = inferVerificationResultExprType(db, valExpr, self.id);
          if (inferred && isKnownResolvableType(db, self.id, inferred) && !isVerdictKindConforming(db, inferred)) {
            diagnostics.push(
              emitDiag(
                db,
                self,
                SysML2ErrorCode.VERIFICATION_VERDICT_TYPE_MISMATCH,
                [
                  selfName,
                  `verification 'return' expression type '${normalizeTypeName(inferred)}' does not conform to 'VerdictKind'`,
                ],
                { node: valExpr, baseOffset },
              ),
            );
          }
        }
      }

      // Direct ResultExpressionMember on VerificationCase body
      for (const ch of getCstChildren(cst)) {
        if (ch.type === "ResultExpressionMember") {
          const expr = ch.childForFieldName?.("ownedRelatedElement") ?? findFirstDescendant(ch, "OwnedExpression");
          if (!expr) continue;
          const inferred = inferVerificationResultExprType(db, expr, self.id);
          if (inferred && isKnownResolvableType(db, self.id, inferred) && !isVerdictKindConforming(db, inferred)) {
            diagnostics.push(
              emitDiag(
                db,
                self,
                SysML2ErrorCode.VERIFICATION_VERDICT_TYPE_MISMATCH,
                [
                  selfName,
                  `verification result expression type '${normalizeTypeName(inferred)}' does not conform to 'VerdictKind'`,
                ],
                { node: expr, baseOffset },
              ),
            );
          }
        }
      }
    }
  }

  // 2. ActorUsage / StakeholderUsage classifier typing check
  const validateActorOrStakeholder = (actorSym: SymbolEntry, ownerLabel: string) => {
    const typeInfo = getFeatureDeclaredTypeRaw(db, actorSym);
    if (!typeInfo?.raw) return;
    const rawType = typeInfo.raw;
    const typeSym = resolveTypeOrClassifierByName(db, actorSym.parentId ?? self.id, rawType);
    if (!typeSym || !isSysmlLanguageSymbol(typeSym)) return;

    if (VALID_ACTOR_CLASSIFIER_RULES.has(typeSym.ruleName)) return;

    if (INVALID_ACTOR_CLASSIFIER_RULES.has(typeSym.ruleName)) {
      const kindKw = actorSym.ruleName === "StakeholderUsage" ? "stakeholder" : "actor";
      const actorName = getEffectiveName(db, actorSym);
      diagnostics.push(
        emitDiag(
          db,
          self,
          SysML2ErrorCode.VERIFICATION_VERDICT_TYPE_MISMATCH,
          [
            ownerLabel,
            `${kindKw} '${actorName}' cannot be typed by '${rawType}' (${typeSym.ruleName}); expected a part, item, or person/occurrence classifier`,
          ],
          actorSym,
        ),
      );
      return;
    }

    if (
      isTypeAssignable(db, rawType, "Part") ||
      isTypeAssignable(db, rawType, "Item") ||
      isTypeAssignable(db, rawType, "Person")
    ) {
      return;
    }
  };

  if (self.ruleName === "ActorUsage" || self.ruleName === "StakeholderUsage") {
    const ownerSym = self.parentId !== null ? db.symbol(self.parentId) : undefined;
    validateActorOrStakeholder(self, ownerSym ? getEffectiveName(db, ownerSym) : selfName);
  } else if (self.kind === "Definition" || self.kind === "Usage") {
    // ActorUsage & StakeholderUsage lack `lints` hooks in grammar, so inspect direct children from container
    for (const ch of db.childrenOf(self.id)) {
      if (ch.ruleName === "ActorUsage" || ch.ruleName === "StakeholderUsage") {
        validateActorOrStakeholder(ch, selfName);
      }
    }
  }

  if (diagnostics.length === 0) return null;
  return diagnostics.length === 1 ? diagnostics[0]! : diagnostics;
};

// ---------------------------------------------------------------------------
// S5107: Metadata Target Metaclass Compatibility
// ---------------------------------------------------------------------------

const METACLASS_PARENTS: Readonly<Record<string, readonly string[]>> = {
  Package: ["Namespace", "Element"],
  LibraryPackage: ["Package", "Namespace", "Element"],
  AttributeDefinition: ["Definition", "DataType", "Classifier", "Type", "Namespace", "Element"],
  EnumerationDefinition: [
    "AttributeDefinition",
    "Definition",
    "DataType",
    "Classifier",
    "Type",
    "Namespace",
    "Element",
  ],
  OccurrenceDefinition: ["Definition", "Class", "Classifier", "Type", "Namespace", "Element"],
  ItemDefinition: [
    "OccurrenceDefinition",
    "Definition",
    "Structure",
    "Class",
    "Classifier",
    "Type",
    "Namespace",
    "Element",
  ],
  PartDefinition: [
    "ItemDefinition",
    "OccurrenceDefinition",
    "Definition",
    "Structure",
    "Class",
    "Classifier",
    "Type",
    "Namespace",
    "Element",
  ],
  PortDefinition: [
    "OccurrenceDefinition",
    "Definition",
    "Structure",
    "Class",
    "Classifier",
    "Type",
    "Namespace",
    "Element",
  ],
  ConnectionDefinition: [
    "AssociationStructure",
    "Association",
    "PartDefinition",
    "ItemDefinition",
    "OccurrenceDefinition",
    "Definition",
    "Classifier",
    "Type",
    "Namespace",
    "Element",
  ],
  FlowDefinition: ["ConnectionDefinition", "Association", "Definition", "Classifier", "Type", "Namespace", "Element"],
  InterfaceDefinition: [
    "ConnectionDefinition",
    "AssociationStructure",
    "Definition",
    "Classifier",
    "Type",
    "Namespace",
    "Element",
  ],
  AllocationDefinition: [
    "ConnectionDefinition",
    "Association",
    "Definition",
    "Classifier",
    "Type",
    "Namespace",
    "Element",
  ],
  ActionDefinition: [
    "Behavior",
    "OccurrenceDefinition",
    "Definition",
    "Class",
    "Classifier",
    "Type",
    "Namespace",
    "Element",
  ],
  CalculationDefinition: [
    "Function",
    "ActionDefinition",
    "Behavior",
    "OccurrenceDefinition",
    "Definition",
    "Classifier",
    "Type",
    "Namespace",
    "Element",
  ],
  StateDefinition: [
    "ActionDefinition",
    "Behavior",
    "OccurrenceDefinition",
    "Definition",
    "Classifier",
    "Type",
    "Namespace",
    "Element",
  ],
  ConstraintDefinition: [
    "Predicate",
    "OccurrenceDefinition",
    "Definition",
    "Classifier",
    "Type",
    "Namespace",
    "Element",
  ],
  RequirementDefinition: [
    "ConstraintDefinition",
    "OccurrenceDefinition",
    "Definition",
    "Classifier",
    "Type",
    "Namespace",
    "Element",
  ],
  ConcernDefinition: [
    "RequirementDefinition",
    "ConstraintDefinition",
    "OccurrenceDefinition",
    "Definition",
    "Classifier",
    "Type",
    "Namespace",
    "Element",
  ],
  CaseDefinition: [
    "CalculationDefinition",
    "ActionDefinition",
    "OccurrenceDefinition",
    "Definition",
    "Classifier",
    "Type",
    "Namespace",
    "Element",
  ],
  AnalysisCaseDefinition: [
    "CaseDefinition",
    "CalculationDefinition",
    "ActionDefinition",
    "Definition",
    "Classifier",
    "Type",
    "Namespace",
    "Element",
  ],
  VerificationCaseDefinition: [
    "CaseDefinition",
    "CalculationDefinition",
    "ActionDefinition",
    "Definition",
    "Classifier",
    "Type",
    "Namespace",
    "Element",
  ],
  UseCaseDefinition: [
    "CaseDefinition",
    "CalculationDefinition",
    "ActionDefinition",
    "Definition",
    "Classifier",
    "Type",
    "Namespace",
    "Element",
  ],
  ViewDefinition: [
    "PartDefinition",
    "ItemDefinition",
    "OccurrenceDefinition",
    "Definition",
    "Classifier",
    "Type",
    "Namespace",
    "Element",
  ],
  ViewpointDefinition: [
    "RequirementDefinition",
    "ConstraintDefinition",
    "OccurrenceDefinition",
    "Definition",
    "Classifier",
    "Type",
    "Namespace",
    "Element",
  ],
  RenderingDefinition: [
    "PartDefinition",
    "ItemDefinition",
    "OccurrenceDefinition",
    "Definition",
    "Classifier",
    "Type",
    "Namespace",
    "Element",
  ],
  IndividualDefinition: ["OccurrenceDefinition", "Definition", "Classifier", "Type", "Namespace", "Element"],
  MetadataDefinition: ["Metaclass", "ItemDefinition", "Definition", "Classifier", "Type", "Namespace", "Element"],
  DefaultReferenceUsage: ["ReferenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  ReferenceUsage: ["Usage", "Feature", "Type", "Namespace", "Element"],
  AttributeUsage: ["Usage", "Feature", "Type", "Namespace", "Element"],
  EnumerationUsage: ["AttributeUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  OccurrenceUsage: ["Usage", "Feature", "Type", "Namespace", "Element"],
  EventOccurrenceUsage: ["OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  ItemUsage: ["OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  PartUsage: ["ItemUsage", "OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  PortUsage: ["OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  ConnectionUsage: [
    "Connector",
    "PartUsage",
    "ItemUsage",
    "OccurrenceUsage",
    "Usage",
    "Feature",
    "Type",
    "Namespace",
    "Element",
  ],
  BindingConnectorAsUsage: ["Connector", "ConnectionUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  SuccessionAsUsage: ["Connector", "ConnectionUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  FlowUsage: ["ConnectionUsage", "OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  SuccessionFlowUsage: [
    "FlowUsage",
    "ConnectionUsage",
    "OccurrenceUsage",
    "Usage",
    "Feature",
    "Type",
    "Namespace",
    "Element",
  ],
  InterfaceUsage: ["ConnectionUsage", "OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  AllocationUsage: ["ConnectionUsage", "OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  ActionUsage: ["Step", "OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  PerformActionUsage: ["ActionUsage", "Step", "OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  AcceptActionNode: ["ActionUsage", "Step", "OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  SendActionNode: ["ActionUsage", "Step", "OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  AssignActionNode: ["ActionUsage", "Step", "OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  TerminateActionNode: ["ActionUsage", "Step", "OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  CalculationUsage: [
    "Expression",
    "ActionUsage",
    "OccurrenceUsage",
    "Usage",
    "Feature",
    "Type",
    "Namespace",
    "Element",
  ],
  StateUsage: ["ActionUsage", "OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  ExhibitStateUsage: [
    "StateUsage",
    "ActionUsage",
    "OccurrenceUsage",
    "Usage",
    "Feature",
    "Type",
    "Namespace",
    "Element",
  ],
  ConstraintUsage: ["BooleanExpression", "OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  AssertConstraintUsage: ["ConstraintUsage", "OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  RequirementConstraintUsage: [
    "ConstraintUsage",
    "OccurrenceUsage",
    "Usage",
    "Feature",
    "Type",
    "Namespace",
    "Element",
  ],
  RequirementUsage: ["ConstraintUsage", "OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  SatisfyRequirementUsage: [
    "RequirementUsage",
    "ConstraintUsage",
    "OccurrenceUsage",
    "Usage",
    "Feature",
    "Type",
    "Namespace",
    "Element",
  ],
  VerifyRequirementUsage: [
    "RequirementUsage",
    "ConstraintUsage",
    "OccurrenceUsage",
    "Usage",
    "Feature",
    "Type",
    "Namespace",
    "Element",
  ],
  ObjectiveRequirementUsage: [
    "RequirementUsage",
    "ConstraintUsage",
    "OccurrenceUsage",
    "Usage",
    "Feature",
    "Type",
    "Namespace",
    "Element",
  ],
  ConcernUsage: [
    "RequirementUsage",
    "ConstraintUsage",
    "OccurrenceUsage",
    "Usage",
    "Feature",
    "Type",
    "Namespace",
    "Element",
  ],
  CaseUsage: ["CalculationUsage", "ActionUsage", "OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  AnalysisCaseUsage: [
    "CaseUsage",
    "CalculationUsage",
    "ActionUsage",
    "OccurrenceUsage",
    "Usage",
    "Feature",
    "Type",
    "Namespace",
    "Element",
  ],
  VerificationCaseUsage: [
    "CaseUsage",
    "CalculationUsage",
    "ActionUsage",
    "OccurrenceUsage",
    "Usage",
    "Feature",
    "Type",
    "Namespace",
    "Element",
  ],
  UseCaseUsage: [
    "CaseUsage",
    "CalculationUsage",
    "ActionUsage",
    "OccurrenceUsage",
    "Usage",
    "Feature",
    "Type",
    "Namespace",
    "Element",
  ],
  SubjectUsage: ["ReferenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  ActorUsage: ["PartUsage", "ItemUsage", "OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  StakeholderUsage: ["PartUsage", "ItemUsage", "OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  MergeNode: ["ControlNode", "ActionUsage", "OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  DecisionNode: ["ControlNode", "ActionUsage", "OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  ForkNode: ["ControlNode", "ActionUsage", "OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  JoinNode: ["ControlNode", "ActionUsage", "OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  ViewUsage: ["PartUsage", "ItemUsage", "OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  RenderingUsage: ["PartUsage", "ItemUsage", "OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  MetadataUsage: ["ItemUsage", "OccurrenceUsage", "Usage", "Feature", "Type", "Namespace", "Element"],
  KermlFeatureUsage: ["Feature", "Type", "Namespace", "Element"],
  KermlConnectorUsage: ["Connector", "Feature", "Type", "Namespace", "Element"],
  KermlStepUsage: ["Step", "Feature", "Type", "Namespace", "Element"],
  KermlExprUsage: ["Expression", "Step", "Feature", "Type", "Namespace", "Element"],
  KermlClassifierDefinition: ["Classifier", "Type", "Namespace", "Element"],
  KermlTypeDefinition: ["Type", "Namespace", "Element"],
  KermlDataTypeDefinition: ["DataType", "Classifier", "Type", "Namespace", "Element"],
  KermlClassDefinition: ["Class", "Classifier", "Type", "Namespace", "Element"],
  KermlStructureDefinition: ["Structure", "Class", "Classifier", "Type", "Namespace", "Element"],
  KermlAssociationDefinition: ["Association", "Classifier", "Type", "Namespace", "Element"],
  KermlInteractionDefinition: ["Interaction", "Association", "Behavior", "Classifier", "Type", "Namespace", "Element"],
  KermlBehaviorDefinition: ["Behavior", "Class", "Classifier", "Type", "Namespace", "Element"],
  KermlFunctionDefinition: ["Function", "Behavior", "Classifier", "Type", "Namespace", "Element"],
  KermlPredicateDefinition: ["Predicate", "Function", "Behavior", "Classifier", "Type", "Namespace", "Element"],
  KermlMetaclassDefinition: ["Metaclass", "Structure", "Class", "Classifier", "Type", "Namespace", "Element"],
};

function resolveMetadataDefByTag(db: QueryDB, scopeId: number | null, rawMeta: string): SymbolEntry | null {
  const clean = rawMeta.trim();
  if (!clean) return null;
  const scoped = resolvePathInScope(db, scopeId, clean) ?? resolveFeatureInScope(db, scopeId, clean);
  if (scoped && (scoped.ruleName === "MetadataDefinition" || scoped.ruleName === "KermlMetaclassDefinition")) {
    return scoped;
  }
  const norm = normalizeTypeName(clean);
  return (
    db
      .byName(norm)
      .find(
        (s) =>
          isUserWorkspaceEntry(s) && (s.ruleName === "MetadataDefinition" || s.ruleName === "KermlMetaclassDefinition"),
      ) ?? null
  );
}

function collectAllowedAnnotatedMetaclasses(db: QueryDB, metaDef: SymbolEntry, visited = new Set<number>()): string[] {
  if (visited.has(metaDef.id)) return [];
  visited.add(metaDef.id);

  const allowed: string[] = [];
  for (const ch of db.childrenOf(metaDef.id)) {
    const isAnnotatedEl =
      ch.name === "annotatedElement" ||
      db
        .childrenOf(ch.id)
        .some(
          (sub) =>
            (sub.ruleName === "OwnedRedefinition" || sub.ruleName === "OwnedSubsetting") &&
            sub.name === "annotatedElement",
        );
    if (!isAnnotatedEl) continue;

    // Collect explicit typing children (`: SysML::PartUsage` or `: PartUsage, ActionUsage`)
    for (const sub of db.childrenOf(ch.id)) {
      if (sub.ruleName === "OwnedFeatureTyping" && sub.name) {
        allowed.push(normalizeTypeName(sub.name));
      }
    }
    if (allowed.length === 0) {
      const tInfo = getFeatureDeclaredTypeRaw(db, ch);
      if (tInfo?.raw) allowed.push(normalizeTypeName(tInfo.raw));
    }
  }

  if (allowed.length > 0) return allowed;

  // Inherit `annotatedElement` restriction from super MetadataDefinitions if not overridden
  for (const ch of db.childrenOf(metaDef.id)) {
    if ((ch.ruleName === "OwnedSubclassification" || ch.ruleName === "Subclassification") && ch.name) {
      const supMeta = resolveMetadataDefByTag(db, metaDef.parentId, ch.name);
      if (supMeta && isUserWorkspaceEntry(supMeta)) {
        allowed.push(...collectAllowedAnnotatedMetaclasses(db, supMeta, visited));
      }
    }
  }

  return allowed;
}

function doesMetaclassMatchAllowed(ruleName: string, allowedMetaclasses: readonly string[]): boolean {
  const ancestors = new Set<string>([ruleName, ...(METACLASS_PARENTS[ruleName] ?? [])]);
  for (const allowed of allowedMetaclasses) {
    const norm = normalizeTypeName(allowed);
    if (norm === "Element" || norm === "Anything" || norm === "AnnotatingElement") return true;
    if (ancestors.has(norm)) return true;
  }
  return false;
}

/**
 * S5107 (`metadata-target-metaclass-mismatch`): validates that `@MetaDef` / `#MetaDef` /
 * `metadata MetaDef` annotates an element whose SysML/KerML metaclass matches the
 * `MetadataDefinition`'s `annotatedElement` / `about` restriction.
 */
export const checkMetadataTargetMetaclass: SysML2LintFn = (db: QueryDB, self: SymbolEntry) => {
  if (!isUserWorkspaceEntry(self)) return null;
  const { node: cst, baseOffset } = getSymbolCst(db, self);
  if (cst && cstHasError(cst)) return null;

  const diagnostics: LintResult[] = [];

  const checkMetaAgainstTarget = (
    metaName: string,
    metaDef: SymbolEntry,
    targetSym: SymbolEntry,
    diagTarget: SymbolEntry | { node: SysmlCstNode; baseOffset?: number } | LintRangeOptions | null,
  ) => {
    const allowed = collectAllowedAnnotatedMetaclasses(db, metaDef);
    if (allowed.length === 0) return;

    if (!doesMetaclassMatchAllowed(targetSym.ruleName, allowed)) {
      const targetName = getEffectiveName(db, targetSym);
      diagnostics.push(
        emitDiag(
          db,
          self,
          SysML2ErrorCode.METADATA_TARGET_METACLASS_MISMATCH,
          [
            metaName,
            targetName,
            `metaclass '${targetSym.ruleName}' does not match allowed annotatedElement '${allowed.join(" | ")}'`,
          ],
          diagTarget,
        ),
      );
    }
  };

  if (self.ruleName === "MetadataUsage" || self.ruleName === "PrefixMetadataUsage") {
    const rawMeta = extractMetadataTypeName(db, self);
    if (rawMeta && !isStdlibOrBuiltinSymbol(rawMeta)) {
      const metaDef = resolveMetadataDefByTag(db, self.parentId, rawMeta);
      if (metaDef && isUserWorkspaceEntry(metaDef)) {
        // Check `about Target1, Target2` annotations if present on MetadataUsage
        const aboutTargets: Array<{ sym: SymbolEntry; node: SysmlCstNode }> = [];
        if (cst && self.ruleName === "MetadataUsage") {
          for (const ch of getCstChildren(cst)) {
            if (ch.type === "{" || ch.text === "{") break;
            if (ch.type === "Annotation") {
              const qn = findFirstDescendant(ch, "QualifiedName");
              const tName = (qn?.text ?? ch.text ?? "").trim();
              if (tName) {
                const tSym =
                  resolvePathInScope(db, self.parentId, tName) ?? resolveFeatureInScope(db, self.parentId, tName);
                if (tSym && isUserWorkspaceEntry(tSym) && isDeclarationEntry(tSym)) {
                  aboutTargets.push({ sym: tSym, node: ch });
                }
              }
            }
          }
        }

        if (aboutTargets.length > 0) {
          for (const at of aboutTargets) {
            checkMetaAgainstTarget(`@${rawMeta}`, metaDef, at.sym, { node: at.node, baseOffset });
          }
        } else if (self.parentId !== null) {
          const ownerSym = db.symbol(self.parentId);
          if (ownerSym && isUserWorkspaceEntry(ownerSym) && isDeclarationEntry(ownerSym)) {
            checkMetaAgainstTarget(`@${rawMeta}`, metaDef, ownerSym, self);
          }
        }
      }
    }
  } else {
    // Also check `#MetaDef` prefix metadata tags in `self`'s header (e.g. `#MyPartMeta attribute x : Real;`)
    const { leaves: headerLeaves, baseOffset: hBase } = getHeaderLeavesBeforeBody(db, self);
    for (let i = 0; i < headerLeaves.length; i++) {
      if (headerLeaves[i]!.text !== "#") continue;
      const chain = readDottedChainFromLeaves(headerLeaves, i + 1);
      if (!chain || isStdlibOrBuiltinSymbol(chain.text)) continue;
      const metaDef = resolveMetadataDefByTag(db, self.parentId ?? self.id, chain.text);
      if (metaDef && isUserWorkspaceEntry(metaDef)) {
        const span: LintRangeOptions = {
          startOffset: hBase + headerLeaves[i]!.start,
          endOffset: hBase + headerLeaves[chain.nextIdx - 1]!.end,
        };
        checkMetaAgainstTarget(`#${chain.text}`, metaDef, self, span);
      }
    }
  }

  if (diagnostics.length === 0) return null;
  return diagnostics.length === 1 ? diagnostics[0]! : diagnostics;
};

// ---------------------------------------------------------------------------
// S5108: ISQ Dimensionless Literal Check
// ---------------------------------------------------------------------------

function getIsqQuantityTargetInfo(
  db: QueryDB,
  self: SymbolEntry,
): { typeName: string; isDimensionalIsq: boolean } | null {
  let rawType = getFeatureDeclaredTypeRaw(db, self)?.raw ?? null;
  if (!rawType) {
    const sub = extractSpecializationClauses(db, self).find(
      (c) => c.ruleName === "OwnedSubsetting" || c.ruleName === "OwnedRedefinition",
    );
    if (sub?.targetPath) rawType = sub.targetPath;
  }
  if (!rawType) return null;

  const clean = stripLeadingTilde(rawType.trim());
  const norm = normalizeTypeName(clean);
  const explicitlyIsqPkg = /^(?:ISQ[A-Za-z]*|Quantities)::/i.test(clean);

  // Exclude dimensionless/scalar types
  if (
    [
      "Real",
      "Integer",
      "Natural",
      "Positive",
      "Rational",
      "Boolean",
      "String",
      "ScalarValue",
      "NumericalValue",
      "DataValue",
      "DimensionlessValue",
      "CountValue",
      "RatioValue",
    ].includes(norm)
  ) {
    return null;
  }

  const isIsqValueName =
    norm.endsWith("Value") &&
    (Object.prototype.hasOwnProperty.call(KNOWN_DIMENSIONS, norm.slice(0, -5)) || explicitlyIsqPkg);
  const isIsqLowerFeature =
    explicitlyIsqPkg && Object.prototype.hasOwnProperty.call(KNOWN_DIMENSIONS, norm[0]!.toUpperCase() + norm.slice(1));

  let isIsqStdlibSym = explicitlyIsqPkg || isIsqValueName || isIsqLowerFeature;
  if (!isIsqStdlibSym) {
    const typeSym = resolveTypeOrClassifierByName(db, self.parentId ?? self.id, clean);
    if (typeSym?.resourceId?.startsWith("sysml2://stdlib/") && norm.endsWith("Value")) {
      isIsqStdlibSym = true;
    }
  }
  if (!isIsqStdlibSym) return null;

  const dim = resolveTypeDimension(db, clean);
  if (!dim || isDimensionless(dim)) return null;
  return { typeName: clean, isDimensionalIsq: true };
}

function unwrapBareNumericLiteral(
  node: SysmlCstNode,
): { literalNode: SysmlCstNode; isZero: boolean; text: string } | null {
  let cur: SysmlCstNode | undefined = node;
  let negCount = 0;

  while (cur) {
    if (cur.type === "MeasurementExpression") return null;
    if (cur.type === "OwnedExpression" || cur.type === "SequenceExpression") {
      const inner: SysmlCstNode[] = getCstChildren(cur).filter((c) => c.type !== "(" && c.type !== ")");
      if (inner.length === 1) {
        cur = inner[0];
        continue;
      }
      return null;
    }
    if (cur.type === "UnaryExpression") {
      const op = cur.childForFieldName?.("operator")?.text?.trim() ?? "";
      if (op !== "+" && op !== "-") return null;
      if (op === "-") negCount++;
      cur = cur.childForFieldName?.("operand") ?? getCstChildren(cur)[1];
      continue;
    }
    if (
      cur.type === "LiteralInteger" ||
      cur.type === "LiteralReal" ||
      cur.type === "DECIMAL_VALUE" ||
      cur.type === "RealValue"
    ) {
      const rawText = (cur.text ?? "").trim();
      const num = Number(rawText);
      if (!Number.isFinite(num)) return null;
      const signedText = negCount % 2 === 1 ? `-${rawText}` : rawText;
      return { literalNode: cur, isZero: num === 0, text: signedText };
    }
    return null;
  }
  return null;
}

/**
 * S5108 (`isq-dimensionless-literal`): warns when a bare non-zero numeric literal without
 * a unit bracket (e.g. `5` instead of `5 [SI::m]`) is assigned to a dimensional `ISQ::*Value` attribute.
 */
export const checkIsqDimensionlessLiteral: SysML2LintFn = (db: QueryDB, self: SymbolEntry) => {
  if (!isUserWorkspaceEntry(self)) return null;
  if (
    self.ruleName !== "AttributeUsage" &&
    self.ruleName !== "DefaultReferenceUsage" &&
    self.ruleName !== "ReferenceUsage"
  ) {
    return null;
  }

  const isqInfo = getIsqQuantityTargetInfo(db, self);
  if (!isqInfo || !isqInfo.isDimensionalIsq) return null;

  const { node: cst, baseOffset } = getSymbolCst(db, self);
  if (!cst || cstHasError(cst)) return null;

  let exprNode: SysmlCstNode | null = null;
  for (const ch of getCstChildren(cst)) {
    if (ch.type === "{" || ch.text === "{") break;
    if (ch.type === "FeatureValue") {
      exprNode = ch.childForFieldName?.("ownedRelatedElement") ?? findFirstDescendant(ch, "OwnedExpression");
      break;
    }
  }
  if (!exprNode) return null;

  const bare = unwrapBareNumericLiteral(exprNode);
  if (!bare || bare.isZero) return null;

  const attrName = getEffectiveName(db, self);
  return emitDiag(
    db,
    self,
    SysML2ErrorCode.ISQ_DIMENSIONLESS_LITERAL,
    [
      attrName,
      `value '${bare.text}' for '${isqInfo.typeName}' should include a unit annotation (e.g. '${bare.text} [SI::...]')`,
    ],
    { node: exprNode, baseOffset },
  );
};

// ---------------------------------------------------------------------------
// S5109: INCOSE GtWR Extended Requirement Quality Lints
// ---------------------------------------------------------------------------

const NON_PARTICIPLE_ED_WORDS = new Set<string>([
  "red",
  "bed",
  "hundred",
  "naked",
  "sacred",
  "wicked",
  "rugged",
  "dogged",
  "jagged",
  "ragged",
  "aged",
  "beloved",
  "crooked",
  "winged",
]);

const IRREGULAR_PAST_PARTICIPLES = new Set<string>([
  "written",
  "driven",
  "given",
  "taken",
  "broken",
  "chosen",
  "frozen",
  "hidden",
  "proven",
  "ridden",
  "risen",
  "shaken",
  "spoken",
  "stolen",
  "sworn",
  "torn",
  "woken",
  "worn",
  "woven",
  "built",
  "sent",
  "kept",
  "held",
  "made",
  "paid",
  "said",
  "sold",
  "told",
  "left",
  "lost",
  "felt",
  "met",
  "set",
  "put",
  "shut",
  "cut",
  "shown",
  "known",
  "drawn",
  "thrown",
  "grown",
  "blown",
  "flown",
  "bound",
  "found",
  "ground",
  "brought",
  "bought",
  "caught",
  "fought",
  "sought",
  "taught",
  "thought",
  "understood",
  "withdrawn",
  "undergone",
  "overcome",
  "done",
  "seen",
  "led",
]);

const INCOSE_VAGUE_QUANTIFIERS: ReadonlyArray<{ term: string; regex: RegExp }> = [
  { term: "sufficient", regex: /\bsufficient(?:ly)?\b/i },
  { term: "adequate", regex: /\badequate(?:ly)?\b/i },
  { term: "user-friendly", regex: /\buser[\s-]friendly\b/i },
  { term: "TBD", regex: /\btbd\b/i },
  { term: "TBC", regex: /\btbc\b/i },
  { term: "TBR", regex: /\btbr\b/i },
  { term: "etc.", regex: /\betc\.(?!\w)/i },
  { term: "approximately", regex: /\bapproximately\b/i },
  { term: "roughly", regex: /\broughly\b/i },
  { term: "timely", regex: /\btimely\b/i },
  { term: "seamless", regex: /\bseamless(?:ly)?\b/i },
  { term: "reasonable", regex: /\breasonabl[ey]\b/i },
];

const INCOSE_ESCAPE_CLAUSES: ReadonlyArray<{ term: string; regex: RegExp }> = [
  { term: "if possible", regex: /\bif\s+possible\b/i },
  { term: "as appropriate", regex: /\bas\s+appropriate\b/i },
  { term: "where practicable", regex: /\bwhere\s+practicable\b/i },
  { term: "as practicable", regex: /\bas\s+practicable\b/i },
  { term: "if practicable", regex: /\bif\s+practicable\b/i },
  { term: "as applicable", regex: /\bas\s+applicable\b/i },
  { term: "when possible", regex: /\bwhen\s+possible\b/i },
  { term: "where possible", regex: /\bwhere\s+possible\b/i },
  { term: "if practical", regex: /\bif\s+practical\b/i },
  { term: "where practical", regex: /\bwhere\s+practical\b/i },
  { term: "to the extent possible", regex: /\bto\s+the\s+extent\s+possible\b/i },
  { term: "to the extent practicable", regex: /\bto\s+the\s+extent\s+practicable\b/i },
  { term: "as necessary", regex: /\bas\s+necessary\b/i },
  { term: "if necessary", regex: /\bif\s+necessary\b/i },
  { term: "unless otherwise specified", regex: /\bunless\s+otherwise\s+specified\b/i },
];

const RECOGNIZED_DOC_UNITS = new Set<string>([
  "%",
  "percent",
  "m",
  "mm",
  "cm",
  "km",
  "um",
  "nm",
  "in",
  "ft",
  "yd",
  "mi",
  "nmi",
  "kg",
  "g",
  "mg",
  "t",
  "lb",
  "lbs",
  "oz",
  "s",
  "sec",
  "secs",
  "ms",
  "us",
  "ns",
  "min",
  "mins",
  "hr",
  "hrs",
  "h",
  "day",
  "days",
  "a",
  "ma",
  "ua",
  "v",
  "mv",
  "kv",
  "vdc",
  "vac",
  "w",
  "mw",
  "kw",
  "j",
  "kj",
  "mj",
  "wh",
  "kwh",
  "hz",
  "khz",
  "mhz",
  "ghz",
  "n",
  "kn",
  "mn",
  "pa",
  "kpa",
  "mpa",
  "gpa",
  "bar",
  "psi",
  "k",
  "degc",
  "degf",
  "c",
  "f",
  "deg",
  "rad",
  "mrad",
  "rpm",
  "bps",
  "kbps",
  "mbps",
  "gbps",
  "b",
  "kb",
  "mb",
  "gb",
  "tb",
  "ohm",
  "ohms",
  "db",
  "lux",
  "lm",
  "mol",
  "cd",
  "l",
  "ml",
  "gal",
  "mph",
  "kph",
  "kts",
  "knots",
  "g0",
  // Full unit words
  "meter",
  "meters",
  "metre",
  "metres",
  "millimeter",
  "millimeters",
  "centimeter",
  "centimeters",
  "kilometer",
  "kilometers",
  "second",
  "seconds",
  "millisecond",
  "milliseconds",
  "microsecond",
  "microseconds",
  "minute",
  "minutes",
  "hour",
  "hours",
  "kilogram",
  "kilograms",
  "gram",
  "grams",
  "newton",
  "newtons",
  "pascal",
  "pascals",
  "joule",
  "joules",
  "watt",
  "watts",
  "volt",
  "volts",
  "ampere",
  "amperes",
  "amp",
  "amps",
  "hertz",
  "degree",
  "degrees",
  "radian",
  "radians",
  "kelvin",
  "celsius",
  "fahrenheit",
  "byte",
  "bytes",
  "bit",
  "bits",
  "foot",
  "feet",
  "inch",
  "inches",
  "pound",
  "pounds",
  // Countable discrete system nouns (non-dimensional)
  "channel",
  "channels",
  "sensor",
  "sensors",
  "node",
  "nodes",
  "core",
  "cores",
  "item",
  "items",
  "retry",
  "retries",
  "attempt",
  "attempts",
  "fault",
  "faults",
  "failure",
  "failures",
  "component",
  "components",
  "wheel",
  "wheels",
  "sample",
  "samples",
  "cycle",
  "cycles",
  "frame",
  "frames",
  "step",
  "steps",
  "time",
  "times",
]);

function extractDocumentationBody(
  self: SymbolEntry,
  docNode: SysmlCstNode,
  baseOffset: number,
  rawSelfText: string,
): { body: string; bodyStartAbs: number } | null {
  const bodyNode = docNode.childForFieldName?.("body");
  if (bodyNode) {
    const offs = getNodeOffsets(bodyNode, baseOffset);
    const txt = bodyNode.text ?? "";
    if (offs && txt.startsWith("/*") && txt.endsWith("*/")) {
      return { body: txt.slice(2, -2), bodyStartAbs: offs.startOffset + 2 };
    }
    if (offs && ((txt.startsWith('"') && txt.endsWith('"')) || (txt.startsWith("'") && txt.endsWith("'")))) {
      return { body: txt.slice(1, -1), bodyStartAbs: offs.startOffset + 1 };
    }
  }

  const leaves = collectCstLeaves(docNode);
  const strLeaf = leaves.find(
    (l) => (l.text.startsWith('"') && l.text.endsWith('"')) || (l.text.startsWith("'") && l.text.endsWith("'")),
  );
  if (strLeaf) {
    return { body: strLeaf.text.slice(1, -1), bodyStartAbs: baseOffset + strLeaf.start + 1 };
  }

  if (rawSelfText) {
    const offs = getNodeOffsets(docNode, baseOffset);
    const relSearch = offs ? offs.endOffset - self.startOffset : 0;
    if (relSearch >= 0 && relSearch <= rawSelfText.length) {
      let pos = relSearch;
      while (pos < rawSelfText.length && /\s/.test(rawSelfText[pos]!)) pos++;
      if (rawSelfText.startsWith("/*", pos)) {
        const closeIdx = rawSelfText.indexOf("*/", pos + 2);
        if (closeIdx !== -1) {
          return { body: rawSelfText.slice(pos + 2, closeIdx), bodyStartAbs: self.startOffset + pos + 2 };
        }
      }
    }
  }

  return null;
}

function hasUnitOrToleranceAfterNumber(docBody: string, numEndIdx: number): boolean {
  const tail = docBody.slice(numEndIdx);
  // Immediate attached unit/percent (`100ms`, `50%`, `50°C`, `[kg]`)
  if (/^\s*(?:%|°|\[[^\]]+\])/.test(tail)) return true;
  if (/^\s*(?:\+\/-|±)/.test(tail)) return true;
  if (/^[a-zA-Z]+/.test(tail)) {
    const attached = /^([a-zA-Z]+)/.exec(tail)![1]!.toLowerCase();
    if (RECOGNIZED_DOC_UNITS.has(attached)) return true;
  }

  // Space-separated unit (`50 kg`, `10 m/s`, `100 percent`)
  const spaceUnit = /^\s+([a-zA-Z]+)(?:\/[a-zA-Z0-9^]+)?/.exec(tail);
  if (spaceUnit) {
    const w = spaceUnit[1]!.toLowerCase();
    if (RECOGNIZED_DOC_UNITS.has(w)) return true;
  }

  // Range like `between 10 and 20 ms` where the unit appears on the upper bound
  const rangeUnit = /^\s+(?:and|to|-)\s+-?\d+(?:\.\d+)?\s*([a-zA-Z%°]+)/.exec(tail);
  if (rangeUnit) {
    const u = rangeUnit[1]!.toLowerCase();
    if (u === "%" || u.startsWith("°") || RECOGNIZED_DOC_UNITS.has(u)) return true;
  }

  return false;
}

/**
 * S5109 (`incose-gtwr-extended`): inspects `doc` comments in `RequirementDefinition` /
 * `RequirementUsage` for INCOSE Guide to Writing Requirements (GtWR) anti-patterns:
 * passive voice, vague quantifiers, compound `shall` statements, escape clauses, and
 * numeric bounds lacking units or tolerances.
 */
export const checkIncoseGtwrExtended: SysML2LintFn = (db: QueryDB, self: SymbolEntry) => {
  if (!isUserWorkspaceEntry(self)) return null;
  if (self.ruleName !== "RequirementDefinition" && self.ruleName !== "RequirementUsage") return null;

  const { node: cst, baseOffset } = getSymbolCst(db, self);
  if (!cst || cstHasError(cst)) return null;

  const docNodes = collectOwnExpressionSubtrees(db, self, cst, baseOffset, new Set(["Documentation"]));
  if (docNodes.length === 0) return null;

  const rawSelfText = db.cstText(self.startOffset, self.endOffset, self) ?? "";
  const reqName = getEffectiveName(db, self);
  const diagnostics: LintResult[] = [];

  for (const docNode of docNodes) {
    const extracted = extractDocumentationBody(self, docNode, baseOffset, rawSelfText);
    if (!extracted || !extracted.body.trim()) continue;
    const { body, bodyStartAbs } = extracted;

    // 1. Passive voice: `shall be [adverb] <past-participle>`
    const passiveRe =
      /\b(?:shall|must)\s+be\s+(?:(?:not|never|always|automatically|continuously|actively)\s+)?([a-z]{3,})\b/gi;
    let pm: RegExpExecArray | null;
    while ((pm = passiveRe.exec(body)) !== null) {
      const verb = pm[1]!.toLowerCase();
      const isEdParticiple = verb.endsWith("ed") && verb.length >= 4 && !NON_PARTICIPLE_ED_WORDS.has(verb);
      if (isEdParticiple || IRREGULAR_PAST_PARTICIPLES.has(verb)) {
        diagnostics.push(
          createSysML2Diagnostic(
            SysML2ErrorCode.INCOSE_GTWR_EXTENDED,
            [reqName, `passive voice '${pm[0]}' obscures the responsible actor/system (use active voice)`],
            { startOffset: bodyStartAbs + pm.index, endOffset: bodyStartAbs + pm.index + pm[0].length },
          ),
        );
        break;
      }
    }

    // 2. Vague quantifiers
    for (const vq of INCOSE_VAGUE_QUANTIFIERS) {
      const m = vq.regex.exec(body);
      if (m && typeof m.index === "number") {
        diagnostics.push(
          createSysML2Diagnostic(
            SysML2ErrorCode.INCOSE_GTWR_EXTENDED,
            [reqName, `vague or unverifiable quantifier '${m[0]}'`],
            { startOffset: bodyStartAbs + m.index, endOffset: bodyStartAbs + m.index + m[0].length },
          ),
        );
        break;
      }
    }

    // 3. Compound requirements (multiple `shall` statements)
    const shallRe = /\bshall\b/gi;
    const shallMatches: Array<{ index: number; len: number }> = [];
    let sm: RegExpExecArray | null;
    while ((sm = shallRe.exec(body)) !== null) {
      shallMatches.push({ index: sm.index, len: sm[0].length });
    }
    if (shallMatches.length >= 2) {
      const second = shallMatches[1]!;
      diagnostics.push(
        createSysML2Diagnostic(
          SysML2ErrorCode.INCOSE_GTWR_EXTENDED,
          [
            reqName,
            `compound requirement contains ${shallMatches.length} 'shall' statements; decompose into atomic requirements`,
          ],
          { startOffset: bodyStartAbs + second.index, endOffset: bodyStartAbs + second.index + second.len },
        ),
      );
    }

    // 4. Escape clauses
    for (const ec of INCOSE_ESCAPE_CLAUSES) {
      const m = ec.regex.exec(body);
      if (m && typeof m.index === "number") {
        diagnostics.push(
          createSysML2Diagnostic(
            SysML2ErrorCode.INCOSE_GTWR_EXTENDED,
            [reqName, `escape clause '${m[0]}' makes requirement non-binding/untestable`],
            { startOffset: bodyStartAbs + m.index, endOffset: bodyStartAbs + m.index + m[0].length },
          ),
        );
        break;
      }
    }

    // 5. Numeric bounds lacking units or tolerances
    const boundRe =
      /(?:\b(?:less\s+than|greater\s+than|more\s+than|fewer\s+than|at\s+least|at\s+most|no\s+more\s+than|no\s+less\s+than|within|exceeds?|under|over|below|above|between|up\s+to|maximum\s+of|minimum\s+of)\s+|(?:<=|>=|<|>)\s*)(-?\d+(?:\.\d+)?)\b/gi;
    let bm: RegExpExecArray | null;
    while ((bm = boundRe.exec(body)) !== null) {
      const numStr = bm[1]!;
      const numEndIdx = bm.index + bm[0].length;
      if (!hasUnitOrToleranceAfterNumber(body, numEndIdx)) {
        diagnostics.push(
          createSysML2Diagnostic(
            SysML2ErrorCode.INCOSE_GTWR_EXTENDED,
            [reqName, `numeric bound '${bm[0].trim()}' lacks physical unit or tolerance specification`],
            { startOffset: bodyStartAbs + bm.index, endOffset: bodyStartAbs + numEndIdx },
          ),
        );
        break;
      }
      // Also avoid re-matching the same bound number if `between X and Y` had a unit on Y
      void numStr;
    }
  }

  if (diagnostics.length === 0) return null;
  return diagnostics.length === 1 ? diagnostics[0]! : diagnostics;
};

// ---------------------------------------------------------------------------
// Composable Bundle & Standalone Runners
// ---------------------------------------------------------------------------

export const kermlNormativeExtendedLints = {
  featureChainingValidity: checkFeatureChainingValidity,
  featureModifierLegality: checkFeatureModifierLegality,
  actionControlNodes: checkActionControlNodes,
  actionPayloadAndAssignment: checkActionPayloadAndAssignment,
  flowDirectionAndMultiplicity: checkFlowDirectionAndMultiplicity,
  verificationVerdictAndActors: checkVerificationVerdictAndActors,
  metadataTargetMetaclass: checkMetadataTargetMetaclass,
  isqDimensionlessLiteral: checkIsqDimensionlessLiteral,
  incoseGtwrExtended: checkIncoseGtwrExtended,
} as const;

function toSysml2Diagnostic(res: LintResult): SysML2Diagnostic {
  return {
    code: typeof res.code === "number" ? res.code : 5101,
    rule: typeof res.rule === "string" ? res.rule : "kerml-normative-extended",
    severity: res.severity ?? "error",
    message: res.message,
    ...(res.field !== undefined ? { field: res.field } : {}),
    ...(typeof res.startOffset === "number" ? { startOffset: res.startOffset } : {}),
    ...(typeof res.endOffset === "number" ? { endOffset: res.endOffset } : {}),
  };
}

/**
 * Runs all 9 extended KerML 1.0 / SysML v2.0 & INCOSE GtWR validation checks (S5101–S5109)
 * across every user workspace entry in `db`.
 */
export function runKermlNormativeExtendedChecks(db: QueryDB): SysML2Diagnostic[] {
  const checks: readonly SysML2LintFn[] = Object.values(kermlNormativeExtendedLints);
  const results: SysML2Diagnostic[] = [];
  const seen = new Set<string>();

  for (const entry of db.allEntries()) {
    if (!isUserWorkspaceEntry(entry)) continue;
    if (entry.kind === "Reference" || entry.kind === "Specialization" || entry.kind === "Import") continue;
    for (const fn of checks) {
      const res = fn(db, entry);
      if (!res) continue;
      const items = Array.isArray(res) ? res : [res];
      for (const item of items) {
        const diag = toSysml2Diagnostic(item);
        const key = `${diag.code}:${diag.startOffset ?? ""}:${diag.endOffset ?? ""}:${diag.message}`;
        if (seen.has(key)) continue;
        seen.add(key);
        results.push(diag);
      }
    }
  }

  return results;
}

/**
 * Parses a SysML v2 / KerML source string, indexes it alongside the embedded KerML/OMG
 * standard library, and runs all extended normative checks (S5101–S5109).
 */
export function runKermlNormativeExtendedOnSource(source: string): SysML2Diagnostic[] {
  const parser = getSysmlParser();
  if (!parser) return [];
  const tree = parser.parse(source);
  if (!tree?.rootNode) return [];

  const ws = createSysML2WorkspaceIndex();
  loadEmbeddedKerMLStdlib(ws, parser as unknown as Parameters<typeof loadEmbeddedKerMLStdlib>[1]);
  const uri = "file:///workspace/ExtendedNormativeCheck.sysml";
  type RegisterNode = ReturnType<NonNullable<Parameters<typeof ws.register>[1]>>;
  ws.register(uri, () => (tree.rootNode ?? null) as unknown as RegisterNode, source);

  const unified = ws.getIndex({ eager: true });
  const qe = createSysML2QueryEngine(unified, tree as unknown as Parameters<typeof createSysML2QueryEngine>[1]);
  return runKermlNormativeExtendedChecks(qe.toQueryDB());
}

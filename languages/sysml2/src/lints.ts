// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/sysml2 — Static and Formal Verification Lints.
 *
 * Implements multi-tier diagnostics for SysML v2 / KerML declarations:
 * - Structural, semantic, and SOTA KerML/SysML v2 lints (S1xxx - S5xxx)
 * - Live <10ms formal verification lints (S6xxx: Craig interpolation, abstract interpretation, Nyquist, RCC-8)
 * - Interprocedural control-flow analysis (CFA)
 * - State machine reachability and determinism verification
 * - Requirement satisfaction and contract verification
 * - Physical dimensional compatibility checking
 */

import { error, info, warning, type CSTNode, type LintResult } from "@modelscript/dsl";
import type { QueryDB, SymbolEntry } from "@modelscript/runtime";
import { analyzeInterproceduralCfa } from "./activity-cfa.js";
import { checkActivitySoundnessForSymbol } from "./activity-soundness.js";
import { extractActivityInvariants, SysML2ActivityVerifier } from "./activity-verifier.js";
import {
  collectCstLeaves,
  findMatchingBraceLeaf,
  isSysmlIdentLeaf,
  parseSignedNumberFromLeaves,
  parseSysmlSource,
  readDottedChainFromLeaves,
  sliceBetweenLeaves,
  stripNamespaceWildcard,
  stripSurroundingQuotes,
  type CstLeaf,
} from "./cst-utils.js";
import { DecisionTableVerifier } from "./decision-table-verifier.js";
import {
  areDimensionsEqual,
  getDimensionLabel,
  inferExpressionDimension,
  isDimensionless,
  resolveTypeDimension,
} from "./dimensions.js";
import { createSysML2Diagnostic, SysML2ErrorCode } from "./errors.js";
import type { SysmlCstNode } from "./flattener/cst-lowerer.js";
import { LoopInvariantAnalyzer } from "./loop-invariant-analyzer.js";
import {
  collectDescendants,
  evaluateConstraintBody,
  evaluateConstraintsMet,
  evaluateExpressionNode,
  evaluateRequirementCompliance,
  findApplicableStandardRequirements,
  findExplicitSatisfyTargetsForSubject,
  findRelationshipsTargeting,
  getAllocationEndpointName,
  getRelationshipTargetName,
  getUnresolvedFeatureRange,
  metaStr,
  resolveFeatureInScope,
  resolveSatisfyingSubject,
  resolveSatisfyingTargetRequirement,
  resolveTypeOf,
  type RequirementComplianceResult,
} from "./queries.js";
import { emitAxioms } from "./reasoner-bridge.js";
import {
  createSysml2LintFilter,
  sotaAliasLints,
  sotaDefinitionLints,
  sotaImportLints,
  sotaPackageLints,
  sotaUsageLints,
  SYSML2_LINT_TIERS,
  type Sysml2LintFilterFn,
  type Sysml2LintTier,
} from "./sota-lints.js";
import { getSymbolLeavesFast, hasHeaderKeyword, isTruthyMeta } from "./sota-lints/shared.js";
import {
  checkBindingConnectorTypeMismatch,
  checkConnectionTypeCompatibility,
  checkFeatureAssignmentType,
  checkImportResolution,
  checkPortConjugationMismatch,
  checkSymbolResolution,
  resolvePathInScope,
} from "./type-checker.js";
import { verifySingleSatisfactionClaim } from "./verification.js";

export { createSysml2LintFilter, SYSML2_LINT_TIERS, type Sysml2LintFilterFn, type Sysml2LintTier };

function getSymbolLeavesZeroReparse(
  db: QueryDB,
  entry: SymbolEntry,
  fallbackText?: string,
): { leaves: CstLeaf[]; baseOffset: number } {
  if (fallbackText === undefined || fallbackText === "") {
    return getSymbolLeavesFast(db, entry);
  }
  if (db.cstNode(entry.id)) {
    return getSymbolLeavesFast(db, entry);
  }
  return { leaves: collectCstLeaves(parseSysmlSource(fallbackText)), baseOffset: entry.startOffset };
}

function isNegatedAssertion(db: QueryDB, self: SymbolEntry): boolean {
  const metaNeg = metaStr(self, "isNegated");
  if (metaNeg === "true" || metaNeg === "not") return true;
  const { leaves } = getSymbolLeavesZeroReparse(db, self);
  for (let i = 0; i < leaves.length; i++) {
    const t = leaves[i]!.text;
    if (t === "{" || t === ";") break;
    if (t === "assert" && leaves[i + 1]?.text === "not") return true;
    if (t === "not" && (leaves[i + 1]?.text === "satisfy" || leaves[i + 1]?.text === "constraint")) return true;
  }
  return false;
}

function resolveTargetSymbolById(
  db: QueryDB,
  scopeId: number | null,
  rawName: string,
  expectedKind?: "Definition" | "Usage" | "Requirement",
): SymbolEntry | null {
  const clean = rawName.trim();
  if (!clean) return null;
  const matchesKind = (s: SymbolEntry): boolean => {
    if (expectedKind === "Definition") return s.kind === "Definition";
    if (expectedKind === "Usage") return s.kind === "Usage";
    if (expectedKind === "Requirement") {
      return s.ruleName === "RequirementDefinition" || s.ruleName === "RequirementUsage";
    }
    return true;
  };

  if (clean.includes("::") || clean.includes(".")) {
    const viaPath = resolvePathInScope(db, scopeId, clean) ?? resolveFeatureInScope(db, scopeId, clean);
    if (viaPath && matchesKind(viaPath)) return viaPath;
    const segs = clean.split(/::|\./).filter(Boolean);
    const tail = segs[segs.length - 1];
    if (!tail) return null;
    const cands = db.byName(tail).filter(matchesKind);
    if (cands.length === 0) return null;
    if (segs.length >= 2) {
      const ownerName = segs[segs.length - 2]!;
      const qualifiedMatch = cands.find((c) => {
        const p = c.parentId !== null ? db.symbol(c.parentId) : undefined;
        return p?.name === ownerName;
      });
      if (qualifiedMatch) return qualifiedMatch;
      return null;
    }
    return cands[0]!;
  }

  // Unqualified name: walk lexical ancestor scopes first so same-package symbols shadow external homonyms
  let curScope = scopeId;
  const visitedScopes = new Set<number>();
  while (curScope !== null && !visitedScopes.has(curScope)) {
    visitedScopes.add(curScope);
    for (const child of db.childrenOf(curScope)) {
      if (child.name === clean && matchesKind(child)) return child;
    }
    curScope = db.symbol(curScope)?.parentId ?? null;
  }

  const viaScope = resolveFeatureInScope(db, scopeId, clean);
  if (viaScope && matchesKind(viaScope)) return viaScope;
  return db.byName(clean).find(matchesKind) ?? null;
}

function isAsciiWordCharCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function startsWithLowerAscii(value: string): boolean {
  if (value.length === 0 || value.startsWith("'")) return false;
  const code = value.charCodeAt(0);
  return code >= 97 && code <= 122;
}

function startsWithUpperAscii(value: string): boolean {
  if (value.length === 0 || value.startsWith("'")) return false;
  const code = value.charCodeAt(0);
  return code >= 65 && code <= 90;
}

function hasWordPrefixCaseInsensitive(text: string, prefix: string): boolean {
  const lower = text.toLowerCase();
  const needle = prefix.toLowerCase();
  let from = 0;
  while (from < lower.length) {
    const idx = lower.indexOf(needle, from);
    if (idx < 0) return false;
    if (idx === 0 || !isAsciiWordCharCode(text.charCodeAt(idx - 1))) {
      return true;
    }
    from = idx + 1;
  }
  return false;
}

function hasCriticalRequirementMarker(db: QueryDB, self: SymbolEntry, text: string): boolean {
  const name = self.name;
  if (name && hasWordPrefixCaseInsensitive(name, "critical")) {
    return true;
  }
  if (!text) return false;
  const { leaves } = getSymbolLeavesZeroReparse(db, self, text);
  for (let i = 0; i < leaves.length; i++) {
    const tok = leaves[i]!.text;
    const lowerTok = tok.toLowerCase();
    if (lowerTok === "criticality") return true;
    if (tok === "@" && i + 1 < leaves.length) {
      const nextLower = leaves[i + 1]!.text.toLowerCase();
      if (nextLower === "critical" || nextLower === "safetycritical") {
        return true;
      }
    }
    if (tok === "#" && i + 1 < leaves.length) {
      const nextLower = leaves[i + 1]!.text.toLowerCase();
      if (nextLower === "critical" || nextLower === "safety") {
        return true;
      }
    }
  }
  // Block comments are discarded by the WASM lexer, so inspect /* ... */ spans directly.
  let pos = 0;
  while (pos < text.length) {
    const open = text.indexOf("/*", pos);
    if (open < 0) break;
    const close = text.indexOf("*/", open + 2);
    const end = close < 0 ? text.length : close;
    const commentBody = text.slice(open + 2, end);
    if (hasWordPrefixCaseInsensitive(commentBody, "critical")) {
      return true;
    }
    pos = close < 0 ? text.length : close + 2;
  }
  return false;
}

/** Shared lint rules for all Definition rules */
export const definitionLints = {
  definitionNaming: (_db: QueryDB, self: SymbolEntry) => {
    if (self.ruleName === "CalculationDefinition") return null;
    if (self.name && startsWithLowerAscii(self.name)) {
      return info(SysML2ErrorCode.DEFINITION_NAMING.message(self.name), {
        code: SysML2ErrorCode.DEFINITION_NAMING.code,
        field: "declaredName",
      });
    }
    return null;
  },
  emptyDefinition: (db: QueryDB, self: SymbolEntry) => {
    if (db.childrenOf(self.id).length === 0) {
      return info(SysML2ErrorCode.EMPTY_DEFINITION.message(self.name), {
        code: SysML2ErrorCode.EMPTY_DEFINITION.code,
        field: "declaredName",
      });
    }
    return null;
  },
  /** Error when two direct children share the same name. */
  duplicateFeatureName: (db: QueryDB, self: SymbolEntry) => {
    let getBlockIdAtOffset: ((offset: number) => number) | null = null;
    if (self.ruleName === "DefaultReferenceUsage") {
      const { leaves, baseOffset } = getSymbolLeavesZeroReparse(db, self);
      if (leaves.length > 0) {
        const transitions: { offset: number; blockId: number }[] = [{ offset: self.startOffset, blockId: 0 }];
        const stack: number[] = [0];
        let nextBlockId = 1;
        for (let i = 0; i < leaves.length; i++) {
          const lf = leaves[i]!;
          if (lf.text === "{") {
            const id = nextBlockId++;
            stack.push(id);
            transitions.push({ offset: baseOffset + lf.start, blockId: id });
          } else if (lf.text === "}" && stack.length > 1) {
            stack.pop();
            transitions.push({ offset: baseOffset + lf.end, blockId: stack[stack.length - 1]! });
          }
        }
        if (nextBlockId > 1) {
          getBlockIdAtOffset = (offset: number): number => {
            let blockId = 0;
            for (let i = 0; i < transitions.length; i++) {
              if (transitions[i]!.offset <= offset) blockId = transitions[i]!.blockId;
              else break;
            }
            return blockId;
          };
        }
      }
    }

    const seen = new Map<string, SymbolEntry>();
    for (const child of db.childrenOf(self.id)) {
      if (!child.name || child.name === "<anonymous>" || child.name === child.ruleName) continue;
      if (
        child.kind === "Specialization" ||
        child.kind === "Import" ||
        child.kind === "Reference" ||
        child.ruleName === "OwnedSubclassification" ||
        child.ruleName === "OwnedFeatureTyping" ||
        child.ruleName === "OwnedRedefinition" ||
        child.ruleName === "OwnedSubsetting" ||
        child.ruleName === "SatisfyRequirementUsage" ||
        child.ruleName === "VerifyRequirementUsage" ||
        child.ruleName === "IncludeUseCaseUsage" ||
        child.name === child.ruleName ||
        child.name === "<anonymous>"
      ) {
        continue;
      }
      // Sibling DefaultReferenceUsage parameters in separate `{ ... }` closure blocks (e.g. `->select { in sys ... }->collect { in sys ... }`) are distinct lexical scopes.
      const seenKey =
        getBlockIdAtOffset && child.ruleName === "DefaultReferenceUsage"
          ? `${getBlockIdAtOffset(child.startOffset)}:${child.name}`
          : child.name;
      const prev = seen.get(seenKey);
      if (prev) {
        const dupRange = child.fieldRanges?.["declaredName"] ?? child.fieldRanges?.["name"];
        const prevRange = prev.fieldRanges?.["declaredName"] ?? prev.fieldRanges?.["name"];
        const prevStart = prevRange?.startOffset ?? prev.startOffset;
        const prevEnd = prevRange?.endOffset ?? prev.endOffset;
        return warning(SysML2ErrorCode.DUPLICATE_MEMBER.message(child.name, self.name), {
          code: SysML2ErrorCode.DUPLICATE_MEMBER.code,
          rule: SysML2ErrorCode.DUPLICATE_MEMBER.rule,
          field: "declaredName",
          ...(dupRange
            ? { startOffset: dupRange.startOffset, endOffset: dupRange.endOffset }
            : { startOffset: child.startOffset, endOffset: child.endOffset }),
          ...(prevEnd > prevStart
            ? {
                relatedInformation: [
                  {
                    message: `Previous declaration of '${prev.name}' in '${self.name}'.`,
                    startOffset: prevStart,
                    endOffset: prevEnd,
                  },
                ],
              }
            : {}),
        });
      }
      seen.set(seenKey, child);
    }
    return null;
  },
  /** Error when a definition's superclassifier chain creates a cycle (tracked by SymbolId, not raw name). */
  circularSpecialization: (db: QueryDB, self: SymbolEntry) => {
    if (!self.name) return null;
    const queue: SymbolEntry[] = [];
    for (const child of db.childrenOf(self.id)) {
      if (child.ruleName === "OwnedSubclassification") {
        const raw = (child.name || db.cstText(child.startOffset, child.endOffset, child) || "").trim();
        if (!raw) continue;
        if (!raw.includes("::") && !raw.includes(".") && raw === self.name) {
          return error(SysML2ErrorCode.CIRCULAR_SPECIALIZATION.message(self.name), {
            code: SysML2ErrorCode.CIRCULAR_SPECIALIZATION.code,
            field: "declaredName",
          });
        }
        const resolved = resolveTargetSymbolById(db, self.parentId, raw, "Definition");
        if (resolved) queue.push(resolved);
      }
    }
    const visited = new Set<number>();
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current.id === self.id) {
        return error(SysML2ErrorCode.CIRCULAR_SPECIALIZATION.message(self.name), {
          code: SysML2ErrorCode.CIRCULAR_SPECIALIZATION.code,
          field: "declaredName",
        });
      }
      if (visited.has(current.id)) continue;
      visited.add(current.id);
      for (const sc of db.childrenOf(current.id)) {
        if (sc.ruleName === "OwnedSubclassification") {
          const raw = (sc.name || db.cstText(sc.startOffset, sc.endOffset, sc) || "").trim();
          if (!raw) continue;
          const next = resolveTargetSymbolById(db, current.parentId, raw, "Definition");
          if (next) queue.push(next);
        }
      }
    }
    return null;
  },
  symbolNotFound: (db: QueryDB, self: SymbolEntry) => checkSymbolResolution(db, self),
  ...sotaDefinitionLints,
};

/** Shared lint rules for all Usage rules */
export const usageLints = {
  usageNaming: (db: QueryDB, self: SymbolEntry) => {
    if (
      self.ruleName === "SatisfyRequirementUsage" ||
      self.ruleName === "VerifyRequirementUsage" ||
      self.ruleName === "IncludeUseCaseUsage" ||
      self.ruleName === "AllocationUsage" ||
      self.ruleName === "AllocateUsage" ||
      self.ruleName === "EnumeratedValue"
    ) {
      return null;
    }
    if (self.parentId !== null) {
      const parentSym = db.symbol(self.parentId);
      if (parentSym?.ruleName === "EnumerationDefinition" || parentSym?.ruleName === "EnumerationUsage") {
        return null;
      }
    }
    if (self.name && self.name !== self.ruleName && startsWithUpperAscii(self.name)) {
      return info(SysML2ErrorCode.USAGE_NAMING.message(self.name), {
        code: SysML2ErrorCode.USAGE_NAMING.code,
        field: "declaredName",
      });
    }
    return null;
  },
  duplicateFeatureName: (db: QueryDB, self: SymbolEntry) => definitionLints.duplicateFeatureName(db, self),
  circularSpecialization: (db: QueryDB, self: SymbolEntry) => {
    if (!self.name || self.name === "<anonymous>") return null;
    // In KerML / SysML v2, cyclic feature subsetting (`:>`) is valid (denotes co-extensional sets,
    // e.g. `part p1 :> p2; part p2 :> p3; part p3 :> p1;`). Only cyclic redefinition (`:>>`) is disallowed on usages.
    const queue: SymbolEntry[] = [];
    for (const child of db.childrenOf(self.id)) {
      if (child.ruleName === "OwnedRedefinition") {
        const raw = (child.name || db.cstText(child.startOffset, child.endOffset, child) || "").trim();
        if (!raw) continue;
        const resolved =
          (raw.includes("::") || raw.includes(".")
            ? resolvePathInScope(db, self.parentId, raw, self.id)
            : resolveTargetSymbolById(db, self.parentId, raw, "Usage")) ?? null;
        if (resolved && resolved.id !== self.id) {
          queue.push(resolved);
        }
      }
    }
    if (queue.length === 0) return null;
    const visited = new Set<number>();
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current.id === self.id) {
        return error(SysML2ErrorCode.CIRCULAR_SPECIALIZATION.message(self.name), {
          code: SysML2ErrorCode.CIRCULAR_SPECIALIZATION.code,
          field: "declaredName",
        });
      }
      if (visited.has(current.id)) continue;
      visited.add(current.id);
      for (const sc of db.childrenOf(current.id)) {
        if (sc.ruleName === "OwnedRedefinition") {
          const raw = (sc.name || db.cstText(sc.startOffset, sc.endOffset, sc) || "").trim();
          if (!raw) continue;
          const next =
            (raw.includes("::") || raw.includes(".")
              ? resolvePathInScope(db, current.parentId, raw, current.id)
              : resolveTargetSymbolById(db, current.parentId, raw, "Usage")) ?? null;
          if (next && next.id !== current.id) queue.push(next);
        }
      }
    }
    return null;
  },
  symbolNotFound: (db: QueryDB, self: SymbolEntry) => checkSymbolResolution(db, self),
  multiplicityBounds: (db: QueryDB, self: SymbolEntry) => {
    // metadata fields are extracted as strings from the CST if they existed
    const lowerStr = self.metadata?.["multiplicityLower"] as string | undefined;
    if (!lowerStr) return null; // No multiplicity declared

    let upperStr = self.metadata?.["multiplicityUpper"] as string | undefined;
    if (!upperStr) upperStr = lowerStr; // e.g. [3] means lower=3, upper=3

    const parseBound = (s: string) => (s.trim() === "*" || s.includes("Infinity") ? Infinity : parseFloat(s));
    const lower = parseBound(lowerStr);
    const upper = parseBound(upperStr);

    if (!isNaN(lower) && !isNaN(upper) && lower > upper) {
      let startOffset = self.fieldRanges?.["multiplicityLower"]?.startOffset;
      let endOffset =
        self.fieldRanges?.["multiplicityUpper"]?.endOffset ?? self.fieldRanges?.["multiplicityLower"]?.endOffset;
      if (startOffset === undefined || endOffset === undefined) {
        const cst = db.cstNode(self.id) as CSTNode | null;
        const findMult = (n: CSTNode | null): CSTNode | null => {
          if (!n) return null;
          if (n.type === "MultiplicityBounds" || n.type === "OwnedMultiplicity" || n.type === "MultiplicityRange") {
            return n;
          }
          for (const ch of n.children || []) {
            if (ch.type === "{") break;
            const found = findMult(ch);
            if (found) return found;
          }
          return null;
        };
        const multNode = findMult(cst) as (CSTNode & { startOffset?: number; endOffset?: number }) | null;
        if (multNode && typeof multNode.startOffset === "number" && typeof multNode.endOffset === "number") {
          startOffset = multNode.startOffset;
          endOffset = multNode.endOffset;
        }
      }
      return error(SysML2ErrorCode.MULTIPLICITY_LOWER_GT_UPPER.message(lowerStr, upperStr), {
        code: SysML2ErrorCode.MULTIPLICITY_LOWER_GT_UPPER.code,
        ...(startOffset !== undefined && endOffset !== undefined
          ? { startOffset, endOffset }
          : { field: "declaredName" }),
      });
    }

    return null;
  },
  dimensionalAssignment: (db: QueryDB, self: SymbolEntry) => {
    let typeName: string | null = null;
    for (const child of db.childrenOf(self.id)) {
      if (child.ruleName === "OwnedFeatureTyping" && child.name) {
        typeName = child.name;
        break;
      }
    }
    if (!typeName && self.metadata?.["typeSpecifier"]) {
      typeName = String(self.metadata["typeSpecifier"]);
    }
    if (!typeName) return null;

    const targetDim = resolveTypeDimension(db, typeName);
    if (!targetDim) return null;

    const cst = db.cstNode(self.id) as SysmlCstNode | null;
    if (!cst) return null;

    let exprNode: SysmlCstNode | null | undefined = null;
    for (const child of cst.children || []) {
      if (child.type === "OwnedExpression" || child.type === "ResultExpressionMember") {
        exprNode = child.type === "ResultExpressionMember" ? child.childForFieldName?.("ownedRelatedElement") : child;
        break;
      }
      if (child.type === "FeatureValue" || child.type === "_ValuePart" || child.type === "ValuePart") {
        exprNode =
          child.children?.find((c: SysmlCstNode) => c.type === "OwnedExpression") ||
          child.childForFieldName?.("ownedRelatedElement") ||
          child;
        break;
      }
    }
    if (!exprNode) return null;

    const inferRes = inferExpressionDimension(db, exprNode, self.parentId);
    if (inferRes.error) {
      return error(inferRes.error.message, {
        code: SysML2ErrorCode.DIMENSIONAL_MISMATCH.code,
        ...(inferRes.error.startOffset !== undefined && inferRes.error.endOffset !== undefined
          ? { startOffset: inferRes.error.startOffset, endOffset: inferRes.error.endOffset }
          : { field: "declaredName" }),
      });
    }

    // Dimensionless target types (`Real`, `ScalarValues::Real`, etc.) allow dimensionless or scalar values,
    // while dimensional target types (`ISQ::LengthValue`, etc.) allow polymorphic zero (`0`, `0.0`) or matching dimensions.
    if (isDimensionless(targetDim)) {
      return null;
    }

    if (inferRes.isZeroLiteral) {
      return null;
    }

    if (inferRes.dimension && !areDimensionsEqual(targetDim, inferRes.dimension)) {
      const exprStart =
        (exprNode as { startIndex?: number; startOffset?: number }).startIndex ??
        (exprNode as { startOffset?: number }).startOffset;
      const exprEnd =
        (exprNode as { endIndex?: number; endOffset?: number }).endIndex ??
        (exprNode as { endOffset?: number }).endOffset;
      return error(
        SysML2ErrorCode.DIMENSIONAL_MISMATCH.message(
          self.name || "<anonymous>",
          getDimensionLabel(targetDim),
          getDimensionLabel(inferRes.dimension),
        ),
        {
          code: SysML2ErrorCode.DIMENSIONAL_MISMATCH.code,
          ...(typeof exprStart === "number" && typeof exprEnd === "number" && exprEnd > exprStart
            ? { startOffset: exprStart, endOffset: exprEnd }
            : { field: "declaredName" }),
        },
      );
    }

    return null;
  },
  typeMismatchAssignment: (db: QueryDB, self: SymbolEntry) => checkFeatureAssignmentType(db, self),
  /** Automatically checks PartUsage/ItemUsage/OccurrenceUsage against imported or workspace-active standard clauses matching its type. */
  standardComplianceCheck: (db: QueryDB, self: SymbolEntry): LintResult[] | null => {
    if (self.ruleName !== "PartUsage" && self.ruleName !== "ItemUsage" && self.ruleName !== "OccurrenceUsage") {
      return null;
    }
    if (metaStr(self, "isAbstract") === "true") return null;

    const applicableReqs = findApplicableStandardRequirements(db, self);
    if (applicableReqs.length === 0) return null;

    const explicitlyCovered = findExplicitSatisfyTargetsForSubject(db, self);
    const diagnostics: LintResult[] = [];
    const subjectLabel = self.name || self.ruleName;

    for (const req of applicableReqs) {
      if (explicitlyCovered.has(req.id)) continue;
      const compliance = evaluateRequirementCompliance(db, req, self);
      // Assume guards make inapplicable requirements vacuously satisfied during implicit profile scanning
      if (compliance.status !== "violated") continue;
      const range = self.name
        ? { field: "declaredName" as const }
        : { startOffset: self.startOffset, endOffset: self.endOffset };
      diagnostics.push(formatStandardComplianceDiagnostic(compliance, subjectLabel, req.name || req.ruleName, range));
    }

    return diagnostics.length > 0 ? diagnostics : null;
  },
  ...sotaUsageLints,
};

function formatStandardComplianceDiagnostic(
  compliance: RequirementComplianceResult,
  subjectName: string,
  reqName: string,
  range: { field?: string; startOffset?: number; endOffset?: number },
): LintResult {
  const clauseLabel = compliance.clauseMeta.label ?? "";
  const detail = compliance.failedConstraints.join("; ");
  const def =
    compliance.clauseMeta.severity === "warning"
      ? SysML2ErrorCode.STANDARD_COMPLIANCE_WARNING
      : SysML2ErrorCode.STANDARD_COMPLIANCE_VIOLATION;
  return createSysML2Diagnostic(def, [clauseLabel, subjectName, reqName, detail], range);
}

/** Lint rules for Constraint Definition/Usage — report violated constraints */
export const constraintLints = {
  constraintViolated: (db: QueryDB, self: SymbolEntry) => {
    const result = evaluateConstraintBody(db, self);
    if (typeof result !== "boolean") return null;
    const negated = self.ruleName === "AssertConstraintUsage" && isNegatedAssertion(db, self);
    const violated = negated ? result === true : result === false;
    if (violated) {
      return error(SysML2ErrorCode.CONSTRAINT_VIOLATED.message(self.name || "<anonymous>"), {
        code: SysML2ErrorCode.CONSTRAINT_VIOLATED.code,
        field: "declaredName",
      });
    }
    return null;
  },
  dimensionalConstraint: (db: QueryDB, self: SymbolEntry) => {
    const cst = db.cstNode(self.id) as SysmlCstNode | null;
    if (!cst) return null;

    let exprNode: SysmlCstNode | null | undefined = null;
    for (const child of cst.children || []) {
      if (child.type === "OwnedExpression" || child.type === "ExpressionBody") {
        exprNode = child;
        break;
      }
      if (child.type === "ResultExpressionMember") {
        exprNode =
          child.children?.find((c: SysmlCstNode) => c.type === "OwnedExpression") ||
          child.childForFieldName?.("ownedRelatedElement") ||
          child;
        break;
      }
    }
    if (!exprNode) return null;

    const inferRes = inferExpressionDimension(db, exprNode, self.parentId ?? self.id);
    if (inferRes.error) {
      return error(inferRes.error.message, {
        code: SysML2ErrorCode.DIMENSIONAL_MISMATCH.code,
        ...(inferRes.error.startOffset !== undefined && inferRes.error.endOffset !== undefined
          ? { startOffset: inferRes.error.startOffset, endOffset: inferRes.error.endOffset }
          : { field: "declaredName" }),
      });
    }
    return null;
  },
};

export const constraintDefinitionLints = {
  ...definitionLints,
  ...constraintLints,
};

export const constraintUsageLintRules = {
  ...usageLints,
  ...constraintLints,
};

export const requirementLints = {
  missingSubject: (db: QueryDB, self: SymbolEntry) => {
    if (isTruthyMeta(self, "isAbstract") || hasHeaderKeyword(db, self, "abstract")) return null;

    const subjects = db.childrenOf(self.id).filter((c) => c.ruleName === "SubjectUsage");
    const satisfied = db.childrenOf(self.id).filter((c) => c.ruleName === "SatisfyRequirementUsage");
    if (subjects.length === 0 && satisfied.length === 0 && self.name && self.kind === "Definition") {
      return info(SysML2ErrorCode.MISSING_SUBJECT.message(self.name), {
        code: SysML2ErrorCode.MISSING_SUBJECT.code,
        field: "declaredName",
      });
    }
    return null;
  },
  cyclicSatisfaction: (db: QueryDB, self: SymbolEntry) => {
    if (!self.name) return null;
    const satisfyUsages = db.childrenOf(self.id).filter((c) => c.ruleName === "SatisfyRequirementUsage");
    const queue: SymbolEntry[] = [];
    for (const satisfy of satisfyUsages) {
      const targetName = getRelationshipTargetName(db, satisfy);
      if (!targetName) continue;
      const reqTarget = resolveTargetSymbolById(db, self.id, targetName, "Requirement");
      if (reqTarget) queue.push(reqTarget);
    }
    const visited = new Set<number>();
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current.id === self.id) {
        return error(SysML2ErrorCode.CYCLIC_SATISFACTION.message(self.name), {
          code: SysML2ErrorCode.CYCLIC_SATISFACTION.code,
          field: "declaredName",
        });
      }
      if (visited.has(current.id)) continue;
      visited.add(current.id);
      for (const nextSat of db.childrenOf(current.id)) {
        if (nextSat.ruleName === "SatisfyRequirementUsage") {
          const nextTargetName = getRelationshipTargetName(db, nextSat);
          if (nextTargetName) {
            const nextReq = resolveTargetSymbolById(db, current.id, nextTargetName, "Requirement");
            if (nextReq) queue.push(nextReq);
          }
        }
      }
    }
    return null;
  },
  /** Error when a requirement's require-constraints evaluate to false */
  requirementConstraintViolated: (db: QueryDB, self: SymbolEntry) => {
    const result = evaluateConstraintsMet(db, self);
    if (result === false) {
      return error(SysML2ErrorCode.REQUIREMENT_CONSTRAINT_VIOLATED.message(self.name), {
        code: SysML2ErrorCode.REQUIREMENT_CONSTRAINT_VIOLATED.code,
        field: "declaredName",
      });
    }
    return null;
  },
};

const REQUIREMENT_LIKE_RULES = new Set([
  "RequirementDefinition",
  "RequirementUsage",
  "ViewpointDefinition",
  "ViewpointUsage",
  "ConcernDefinition",
  "ConcernUsage",
  "SatisfyRequirementUsage",
  "VerifyRequirementUsage",
  "ObjectiveRequirementUsage",
  "RequirementConstraintUsage",
  "reqif_requirement",
  "SpecObject",
  "qif_characteristic",
  "DimensionalCharacteristic",
]);

function isRequirementSymbol(db: QueryDB, sym: SymbolEntry, visited = new Set<number>()): boolean {
  if (visited.has(sym.id)) return false;
  visited.add(sym.id);
  if (REQUIREMENT_LIKE_RULES.has(sym.ruleName)) return true;
  if (sym.kind === "Alias") {
    const aliasRef =
      sym.inherits?.[0] ??
      db.childrenOf(sym.id).find((c) => c.kind === "Reference" && c.name && c.name !== "<anonymous>")?.name;
    if (aliasRef) {
      const target =
        resolvePathInScope(db, sym.parentId, aliasRef, sym.id) ?? resolveFeatureInScope(db, sym.parentId, aliasRef);
      if (target) return isRequirementSymbol(db, target, visited);
    }
  }
  return false;
}

function checkRequirementRelationshipTarget(db: QueryDB, self: SymbolEntry, isVerify: boolean): LintResult | null {
  const satisfyingFeatureIds = new Set(db.childrenOfField(self.id, "satisfyingFeature").map((c) => c.id));
  const cst = db.cstNode(self.id) as CSTNode | null;
  const satFeatNode = cst?.childForFieldName?.("satisfyingFeature") ?? null;
  const isSatisfyingRef = (c: SymbolEntry): boolean =>
    satisfyingFeatureIds.has(c.id) ||
    Boolean(satFeatNode && c.startOffset >= satFeatNode.startIndex && c.endOffset <= satFeatNode.endIndex);

  const readRefName = (c: SymbolEntry): string =>
    (c.name && c.name !== "<anonymous>" && c.name !== c.ruleName
      ? c.name
      : (db.cstText(c.startOffset, c.endOffset, c) ?? "")
    ).trim();

  const hasDeclaredName = Boolean(self.name && self.name !== self.ruleName && self.name !== "<anonymous>");
  const nonSatRefs = db
    .childrenOf(self.id)
    .filter((c) => (c.kind === "Reference" || c.kind === "Specialization") && !isSatisfyingRef(c));

  let rawTarget = "";
  let refNode: SymbolEntry | undefined;
  if (hasDeclaredName) {
    // e.g. `satisfy requirement req1 : Req1 by system;` or `verify requirement m : MassRequirement;`
    const typingOrSpec = nonSatRefs.find(
      (c) =>
        c.ruleName === "OwnedFeatureTyping" ||
        c.ruleName === "OwnedReferenceSubsetting" ||
        c.ruleName === "OwnedSubsetting" ||
        c.ruleName === "OwnedRedefinition",
    );
    if (!typingOrSpec) return null;
    rawTarget = readRefName(typingOrSpec);
    refNode = typingOrSpec;
  } else {
    const primaryRef =
      nonSatRefs.find((c) => c.ruleName === "OwnedReferenceSubsetting") ??
      nonSatRefs.find(
        (c) =>
          c.ruleName === "OwnedRedefinition" || c.ruleName === "OwnedSubsetting" || c.ruleName === "OwnedFeatureTyping",
      ) ??
      nonSatRefs[0];
    rawTarget = primaryRef ? readRefName(primaryRef) : (getRelationshipTargetName(db, self) ?? "");
    refNode = primaryRef;
  }

  if (!rawTarget || rawTarget === self.ruleName) return null;
  const shortName = rawTarget.split("::").pop()?.split(".").pop() ?? rawTarget;

  const errDef = isVerify
    ? SysML2ErrorCode.VERIFY_TARGET_NOT_A_REQUIREMENT
    : SysML2ErrorCode.SATISFY_TARGET_NOT_REQUIREMENT;
  const makeError = () =>
    error(errDef.message(shortName), {
      code: errDef.code,
      ...(refNode ? { startOffset: refNode.startOffset, endOffset: refNode.endOffset } : { field: "declaredName" }),
    });

  const scoped =
    resolvePathInScope(db, self.parentId, rawTarget, self.id) ?? resolveFeatureInScope(db, self.parentId, rawTarget);
  if (scoped && scoped.id !== self.id) {
    return isRequirementSymbol(db, scoped) ? null : makeError();
  }

  const globals = db
    .byName(shortName)
    .filter((t) => t.id !== self.id && t.kind !== "Reference" && t.kind !== "Specialization" && t.kind !== "Import");
  if (globals.length > 0 && !globals.some((t) => isRequirementSymbol(db, t))) {
    return makeError();
  }
  return null;
}

export const satisfyRequirementLints = {
  ...usageLints,
  invalidTarget: (db: QueryDB, self: SymbolEntry) => checkRequirementRelationshipTarget(db, self, false),
  /** Error/Warning when satisfying a requirement whose constraints are violated or inapplicable */
  satisfyingViolatedRequirement: (db: QueryDB, self: SymbolEntry) => {
    const reqTarget = resolveSatisfyingTargetRequirement(db, self);
    const targetName = reqTarget?.name || getRelationshipTargetName(db, self);
    if (!reqTarget || !targetName) return null;

    const negated = isNegatedAssertion(db, self);
    const subjectSym = resolveSatisfyingSubject(db, self);
    const compliance = evaluateRequirementCompliance(db, reqTarget, subjectSym);
    const ref = db.childrenOf(self.id).find((c) => c.kind === "Reference" || c.kind === "Specialization");
    const range = ref ? { startOffset: ref.startOffset, endOffset: ref.endOffset } : { field: "declaredName" as const };

    if (negated) {
      if (compliance.status === "satisfied") {
        return warning(
          `Negated satisfaction 'assert not satisfy ${targetName}' failed because '${targetName}' is satisfied.`,
          {
            code: SysML2ErrorCode.SATISFYING_VIOLATED_REQUIREMENT.code,
            ...range,
          },
        );
      }
      return null;
    }

    if (compliance.status === "inapplicable") {
      return createSysML2Diagnostic(
        SysML2ErrorCode.REQUIREMENT_NOT_APPLICABLE,
        [
          reqTarget.name || targetName,
          compliance.subjectName ?? subjectSym?.name ?? "",
          compliance.clauseMeta.label ?? "",
        ],
        range,
      );
    }

    if (compliance.status === "violated") {
      if (compliance.clauseMeta.label) {
        const subjectLabel = compliance.subjectName ?? subjectSym?.name ?? targetName;
        return formatStandardComplianceDiagnostic(compliance, subjectLabel, reqTarget.name || targetName, range);
      }
      return warning(`Satisfying '${targetName}' whose constraints evaluate to false`, {
        code: SysML2ErrorCode.SATISFYING_VIOLATED_REQUIREMENT.code,
        ...range,
      });
    }

    if (compliance.status === "indeterminate") {
      const claimReport = verifySingleSatisfactionClaim(db, self);
      if (claimReport.verdict === "violated") {
        if (negated) {
          return warning(
            `Negated satisfaction 'assert not satisfy ${targetName}' failed because '${targetName}' is satisfied.`,
            {
              code: SysML2ErrorCode.SATISFYING_VIOLATED_REQUIREMENT.code,
              ...range,
            },
          );
        }
        return warning(`Satisfying '${targetName}' whose constraints evaluate to false`, {
          code: SysML2ErrorCode.SATISFYING_VIOLATED_REQUIREMENT.code,
          ...range,
        });
      }
    }
    return null;
  },
};

// ---------------------------------------------------------------------------
// Verification Case models, queries, and lints
// ---------------------------------------------------------------------------

/** Model config for VerificationCaseDefinition */
export const verificationCaseDefinitionLints = {
  ...definitionLints,
  emptyVerificationCase: (db: QueryDB, self: SymbolEntry) => {
    const verifyMembers = db.childrenOf(self.id).filter((c) => c.ruleName === "VerifyRequirementUsage");
    if (verifyMembers.length === 0 && self.name) {
      return info(`Verification case '${self.name}' has no 'verify' members`, {
        code: SysML2ErrorCode.EMPTY_VERIFICATION_CASE.code,
        field: "declaredName",
      });
    }
    return null;
  },
  missingObjective: (db: QueryDB, self: SymbolEntry) => {
    if (metaStr(self, "isAbstract") === "true") return null;
    const objectives = db.childrenOf(self.id).filter((c) => c.ruleName === "ObjectiveRequirementUsage");
    if (objectives.length === 0 && self.name) {
      return info(`Verification case '${self.name}' has no objective`, {
        code: SysML2ErrorCode.MISSING_VERIFICATION_OBJECTIVE.code,
        field: "declaredName",
      });
    }
    return null;
  },
};

/** Lint rules for VerificationCaseUsage */
export const verificationCaseUsageLints = {
  ...usageLints,
  emptyVerificationCase: (db: QueryDB, self: SymbolEntry) => {
    const verifyMembers = db.childrenOf(self.id).filter((c) => c.ruleName === "VerifyRequirementUsage");
    if (verifyMembers.length === 0 && self.name) {
      return info(`Verification case '${self.name}' has no 'verify' members`, {
        code: SysML2ErrorCode.EMPTY_VERIFICATION_CASE.code,
        field: "declaredName",
      });
    }
    return null;
  },
  /** Provide a hook into the VerificationRunner for incremental verification */
  verificationResult: (_db: QueryDB, _self: SymbolEntry) => {
    // Requires a SimulationResult object to evaluate.
    // In practice, this would look up another query that returns the simulation object:
    // const simResult = db.query<SimulationResult>("simulationData", self.id);
    return null;
  },
};

function getAllocationEndpointRefs(db: QueryDB, self: SymbolEntry): SymbolEntry[] {
  const allRefs = db.childrenOf(self.id).filter((c) => c.kind === "Reference");
  const endpointRefs = allRefs.filter((c) => c.ruleName === "OwnedReferenceSubsetting");
  if (endpointRefs.length >= 2) return endpointRefs;
  return allRefs.filter(
    (c) =>
      c.ruleName !== "OwnedFeatureTyping" &&
      c.ruleName !== "ConjugatedPortTyping" &&
      c.ruleName !== "OwnedRedefinition" &&
      c.ruleName !== "OwnedSubclassification" &&
      c.ruleName !== "OwnedSubsetting",
  );
}

function findPerformOrExhibitSubusage(
  db: QueryDB,
  owner: SymbolEntry,
  seg: string,
  visited = new Set<number>(),
): SymbolEntry | null {
  if (visited.has(owner.id)) return null;
  visited.add(owner.id);
  const cleanSeg = stripSurroundingQuotes(seg.trim());
  for (const ch of db.childrenOf(owner.id)) {
    if (
      ch.ruleName === "PerformActionUsage" ||
      ch.ruleName === "ExhibitStateUsage" ||
      ch.ruleName === "IncludeUseCaseUsage"
    ) {
      if (
        ch.name &&
        ch.name !== ch.ruleName &&
        ch.name !== "<anonymous>" &&
        stripSurroundingQuotes(ch.name) === cleanSeg
      ) {
        return ch;
      }
      for (const sub of db.childrenOf(ch.id)) {
        if (sub.ruleName === "OwnedReferenceSubsetting" || sub.ruleName === "OwnedRedefinition") {
          const raw = (
            sub.name && sub.name !== "<anonymous>" && sub.name !== sub.ruleName
              ? sub.name
              : (db.cstText(sub.startOffset, sub.endOffset, sub) ?? "")
          ).trim();
          const tail = stripSurroundingQuotes(raw.split(/::|\./).pop()?.trim() ?? "");
          if (tail === cleanSeg) {
            const target =
              resolvePathInScope(db, owner.parentId, raw) ?? resolveFeatureInScope(db, owner.parentId, raw);
            return target ?? ch;
          }
        }
      }
    }
  }
  const typeDef = resolveTypeOf(db, owner);
  if (typeDef && typeDef.id !== owner.id) {
    return findPerformOrExhibitSubusage(db, typeDef, seg, visited);
  }
  return null;
}

function findDirectOrInheritedMember(
  db: QueryDB,
  owner: SymbolEntry,
  seg: string,
  visited = new Set<number>(),
): SymbolEntry | null {
  if (visited.has(owner.id)) return null;
  visited.add(owner.id);
  const cleanSeg = stripSurroundingQuotes(seg.trim());
  for (const ch of db.childrenOf(owner.id)) {
    if (ch.kind !== "Reference" && ch.kind !== "Specialization" && ch.kind !== "Import") {
      if (
        ch.name &&
        ch.name !== ch.ruleName &&
        ch.name !== "<anonymous>" &&
        stripSurroundingQuotes(ch.name) === cleanSeg
      ) {
        return ch;
      }
      if (
        (ch.name === ch.ruleName || ch.name === "<anonymous>") &&
        db
          .childrenOf(ch.id)
          .some(
            (r) =>
              r.ruleName === "OwnedRedefinition" &&
              r.name &&
              stripSurroundingQuotes(r.name.split(/::|\./).pop() ?? "") === cleanSeg,
          )
      ) {
        return ch;
      }
    }
  }
  const typeDef = resolveTypeOf(db, owner);
  if (typeDef && typeDef.id !== owner.id) {
    const hit = findDirectOrInheritedMember(db, typeDef, seg, visited);
    if (hit) return hit;
  }
  for (const sc of db.childrenOf(owner.id)) {
    if (
      (sc.ruleName === "OwnedSubclassification" ||
        sc.ruleName === "OwnedSubsetting" ||
        sc.ruleName === "OwnedRedefinition") &&
      sc.name
    ) {
      const sup = resolvePathInScope(db, owner.parentId, sc.name, owner.id);
      if (sup) {
        const hit = findDirectOrInheritedMember(db, sup, seg, visited);
        if (hit) return hit;
      }
    }
  }
  return null;
}

function resolveAllocationEndpoint(db: QueryDB, scopeId: number | null, endpointName: string): SymbolEntry | null {
  const direct = resolvePathInScope(db, scopeId, endpointName) ?? resolveFeatureInScope(db, scopeId, endpointName);
  if (direct) return direct;

  if (!endpointName.includes(".") && !endpointName.includes("::")) return null;
  const segments = endpointName.split(/::|\./).filter(Boolean);
  if (segments.length === 0) return null;

  let curr: SymbolEntry | null =
    resolvePathInScope(db, scopeId, segments[0]!) ?? resolveFeatureInScope(db, scopeId, segments[0]!);
  if (!curr && scopeId != null) {
    const scopeSym = db.symbol(scopeId);
    if (scopeSym) {
      curr =
        findDirectOrInheritedMember(db, scopeSym, segments[0]!) ??
        findPerformOrExhibitSubusage(db, scopeSym, segments[0]!);
    }
  }
  for (let i = 1; i < segments.length && curr; i++) {
    const seg = segments[i]!;
    const nextPath = segments.slice(0, i + 1).join(".");
    curr =
      resolvePathInScope(db, scopeId, nextPath) ??
      findDirectOrInheritedMember(db, curr, seg) ??
      findPerformOrExhibitSubusage(db, curr, seg);
  }
  return curr;
}

export const allocationLints = {
  ...usageLints,
  allocationTargetUnresolved: (db: QueryDB, self: SymbolEntry) => {
    const refs = getAllocationEndpointRefs(db, self);
    if (refs.length >= 2) {
      const targetRef = refs[1]!;
      const targetName = getAllocationEndpointName(db, targetRef);
      if (!targetName) return null;
      const resolved = resolveAllocationEndpoint(db, self.parentId, targetName);
      if (!resolved) {
        const range = getUnresolvedFeatureRange(db, self.parentId, targetRef, targetName);
        return error(SysML2ErrorCode.ALLOCATION_TARGET_UNRESOLVED.message(targetName), {
          code: SysML2ErrorCode.ALLOCATION_TARGET_UNRESOLVED.code,
          field: "declaredName",
          startOffset: range.startOffset,
          endOffset: range.endOffset,
        });
      }
    }
    return null;
  },
  allocationSourceUnresolved: (db: QueryDB, self: SymbolEntry) => {
    const refs = getAllocationEndpointRefs(db, self);
    if (refs.length >= 2) {
      const sourceRef = refs[0]!;
      const sourceName = getAllocationEndpointName(db, sourceRef);
      if (!sourceName) return null;
      const resolved = resolveAllocationEndpoint(db, self.parentId, sourceName);
      if (!resolved) {
        const range = getUnresolvedFeatureRange(db, self.parentId, sourceRef, sourceName);
        return error(SysML2ErrorCode.ALLOCATION_SOURCE_UNRESOLVED.message(sourceName), {
          code: SysML2ErrorCode.ALLOCATION_SOURCE_UNRESOLVED.code,
          field: "declaredName",
          startOffset: range.startOffset,
          endOffset: range.endOffset,
        });
      }
    }
    return null;
  },
  portInterfaceMismatch: (db: QueryDB, self: SymbolEntry) => {
    const refs = getAllocationEndpointRefs(db, self);
    if (refs.length >= 2) {
      const sourceName = getAllocationEndpointName(db, refs[0]!);
      const targetName = getAllocationEndpointName(db, refs[1]!);
      const sourceEntry = resolveAllocationEndpoint(db, self.parentId, sourceName);
      const targetEntry = resolveAllocationEndpoint(db, self.parentId, targetName);
      if (sourceEntry && targetEntry) {
        const sourceType = resolveTypeOf(db, sourceEntry);
        const targetType = resolveTypeOf(db, targetEntry);
        if (sourceType && targetType) {
          const sourceDim = resolveTypeDimension(db, sourceType);
          const targetDim = resolveTypeDimension(db, targetType);
          if (
            sourceDim &&
            targetDim &&
            !isDimensionless(sourceDim) &&
            !isDimensionless(targetDim) &&
            !areDimensionsEqual(sourceDim, targetDim)
          ) {
            return error(
              SysML2ErrorCode.DIMENSIONAL_CONNECTION_MISMATCH.message(
                sourceName,
                getDimensionLabel(sourceDim),
                targetName,
                getDimensionLabel(targetDim),
              ),
              {
                code: SysML2ErrorCode.DIMENSIONAL_CONNECTION_MISMATCH.code,
                startOffset: refs[1]!.startOffset,
                endOffset: refs[1]!.endOffset,
              },
            );
          }
        }
      }
    }
    return null;
  },
};

/** Lint rules for ConnectionUsage and BindingConnectorAsUsage */
export const connectionLints = {
  ...usageLints,
  connectionDimensionalConsistency: (db: QueryDB, self: SymbolEntry) => {
    const refs = db.childrenOf(self.id).filter((c) => c.kind === "Reference");
    if (refs.length >= 2) {
      const sourceName = getAllocationEndpointName(db, refs[0]!);
      const targetName = getAllocationEndpointName(db, refs[1]!);
      const sourceEntry = resolveFeatureInScope(db, self.parentId, sourceName);
      const targetEntry = resolveFeatureInScope(db, self.parentId, targetName);
      if (sourceEntry && targetEntry) {
        const sourceType = resolveTypeOf(db, sourceEntry);
        const targetType = resolveTypeOf(db, targetEntry);
        if (sourceType && targetType) {
          const sourceDim = resolveTypeDimension(db, sourceType);
          const targetDim = resolveTypeDimension(db, targetType);
          if (
            sourceDim &&
            targetDim &&
            !isDimensionless(sourceDim) &&
            !isDimensionless(targetDim) &&
            !areDimensionsEqual(sourceDim, targetDim)
          ) {
            return error(
              SysML2ErrorCode.DIMENSIONAL_CONNECTION_MISMATCH.message(
                sourceName,
                getDimensionLabel(sourceDim),
                targetName,
                getDimensionLabel(targetDim),
              ),
              {
                code: SysML2ErrorCode.DIMENSIONAL_CONNECTION_MISMATCH.code,
                startOffset: refs[1]!.startOffset,
                endOffset: refs[1]!.endOffset,
              },
            );
          }
        }
      }
    }
    return null;
  },
  connectionTypeCompatibility: (db: QueryDB, self: SymbolEntry) => checkConnectionTypeCompatibility(db, self),
  portConjugationMismatch: (db: QueryDB, self: SymbolEntry) => checkPortConjugationMismatch(db, self),
  circularPortDelegation: (db: QueryDB, self: SymbolEntry) => {
    const refs = db.childrenOf(self.id).filter((c) => c.kind === "Reference");
    if (refs.length < 2) return null;
    const sourceName = getAllocationEndpointName(db, refs[0]!);
    const targetName = getAllocationEndpointName(db, refs[1]!);
    if (!sourceName || !targetName) return null;

    if (sourceName === targetName) {
      return error(SysML2ErrorCode.CIRCULAR_PORT_DELEGATION.message(sourceName), {
        code: SysML2ErrorCode.CIRCULAR_PORT_DELEGATION.code,
        startOffset: refs[1]!.startOffset,
        endOffset: refs[1]!.endOffset,
      });
    }

    if (self.parentId == null) return null;
    const connSiblings = db.childrenOf(self.parentId).filter((c) => c.ruleName === "ConnectionUsage");
    const adj = new Map<string, string[]>();
    for (const conn of connSiblings) {
      const cRefs = db.childrenOf(conn.id).filter((c) => c.kind === "Reference");
      if (cRefs.length >= 2) {
        const u = getAllocationEndpointName(db, cRefs[0]!);
        const v = getAllocationEndpointName(db, cRefs[1]!);
        if (u && v) {
          let list = adj.get(u);
          if (!list) {
            list = [];
            adj.set(u, list);
          }
          list.push(v);
        }
      }
    }

    const visited = new Set<string>();
    const queue: string[] = [targetName];
    while (queue.length > 0) {
      const curr = queue.shift()!;
      if (curr === sourceName) {
        return error(SysML2ErrorCode.CIRCULAR_PORT_DELEGATION.message(sourceName), {
          code: SysML2ErrorCode.CIRCULAR_PORT_DELEGATION.code,
          ...(refs[1] ? { startOffset: refs[1].startOffset, endOffset: refs[1].endOffset } : { field: "declaredName" }),
        });
      }
      if (visited.has(curr)) continue;
      visited.add(curr);
      for (const next of adj.get(curr) || []) {
        queue.push(next);
      }
    }
    return null;
  },
  interfaceContract: (db: QueryDB, self: SymbolEntry) => {
    const res = verifyAllInterfaceContracts(db, self.id);
    if (!res.isSatisfied && res.violations.length > 0) {
      const v = res.violations[0]!;
      const connName = self.name && self.name !== "<anonymous>" ? self.name : v.connectionName || "<anonymous>";
      const refs = db.childrenOf(self.id).filter((c) => c.kind === "Reference");
      return error(SysML2ErrorCode.INTERFACE_CONTRACT_BROKEN.message(connName, v.reason), {
        code: SysML2ErrorCode.INTERFACE_CONTRACT_BROKEN.code,
        ...(self.fieldRanges?.["declaredName"]
          ? { field: "declaredName" }
          : refs.length > 0
            ? { startOffset: refs[0]!.startOffset, endOffset: refs[refs.length - 1]!.endOffset }
            : { startOffset: self.startOffset, endOffset: self.endOffset }),
      });
    }
    return null;
  },
};

/** Lint rules for BindingConnectorAsUsage */
export const bindingConnectorLints = {
  ...connectionLints,
  bindingConnectorTypeMismatch: (db: QueryDB, self: SymbolEntry) => checkBindingConnectorTypeMismatch(db, self),
};

/** Helper to check incompatible flow dimensions on FlowUsage and SuccessionFlowUsage (Code S4019). */
export const checkFlowDimensionalCompatibility = (db: QueryDB, self: SymbolEntry): LintResult | null => {
  const refs = db.childrenOf(self.id).filter((c) => c.kind === "Reference");
  let sourceName = "";
  let targetName = "";
  if (refs.length >= 2) {
    sourceName = getAllocationEndpointName(db, refs[refs.length - 2]!);
    targetName = getAllocationEndpointName(db, refs[refs.length - 1]!);
  }
  if (!sourceName || !targetName) {
    const { leaves } = getSymbolLeavesZeroReparse(db, self);
    const fromIdx = leaves.findIndex((l) => l.text === "from");
    if (fromIdx !== -1) {
      const src = readDottedChainFromLeaves(leaves, fromIdx + 1);
      if (src && leaves[src.nextIdx]?.text === "to") {
        const tgt = readDottedChainFromLeaves(leaves, src.nextIdx + 1);
        if (tgt) {
          sourceName = src.text;
          targetName = tgt.text;
        }
      }
    }
    if (!sourceName || !targetName) {
      const flowIdx = leaves.findIndex((l) => l.text === "flow");
      if (flowIdx !== -1) {
        let src = readDottedChainFromLeaves(leaves, flowIdx + 1);
        if (src && leaves[src.nextIdx]?.text !== "to") {
          src = readDottedChainFromLeaves(leaves, src.nextIdx);
        }
        if (src && leaves[src.nextIdx]?.text === "to") {
          const tgt = readDottedChainFromLeaves(leaves, src.nextIdx + 1);
          if (tgt) {
            sourceName = src.text;
            targetName = tgt.text;
          }
        }
      }
    }
  }
  if (!sourceName || !targetName) return null;

  const resolveEndpointDimension = (endpointName: string) => {
    const entry = resolveFeatureInScope(db, self.parentId, endpointName);
    if (!entry) return null;
    const typeSym = resolveTypeOf(db, entry);
    if (typeSym) {
      const dim = resolveTypeDimension(db, typeSym);
      if (dim && !isDimensionless(dim)) return dim;
      for (const member of db.childrenOf(typeSym.id)) {
        if (member.kind === "Usage") {
          const memberTypeChild = db.childrenOf(member.id).find((c) => c.ruleName === "OwnedFeatureTyping");
          const memberDim =
            (memberTypeChild?.name ? resolveTypeDimension(db, memberTypeChild.name) : null) ??
            (resolveTypeOf(db, member) ? resolveTypeDimension(db, resolveTypeOf(db, member)!) : null);
          if (memberDim && !isDimensionless(memberDim)) return memberDim;
        }
      }
    }
    const typeChild = db.childrenOf(entry.id).find((c) => c.ruleName === "OwnedFeatureTyping");
    if (typeChild?.name) {
      const dim = resolveTypeDimension(db, typeChild.name);
      if (dim && !isDimensionless(dim)) return dim;
    }
    if (entry.metadata?.["typeSpecifier"]) {
      const dim = resolveTypeDimension(db, String(entry.metadata["typeSpecifier"]));
      if (dim && !isDimensionless(dim)) return dim;
    }
    return null;
  };

  const sourceDim = resolveEndpointDimension(sourceName);
  const targetDim = resolveEndpointDimension(targetName);
  if (
    sourceDim &&
    targetDim &&
    !isDimensionless(sourceDim) &&
    !isDimensionless(targetDim) &&
    !areDimensionsEqual(sourceDim, targetDim)
  ) {
    return error(SysML2ErrorCode.INCOMPATIBLE_FLOW_DIMENSIONS.message(sourceName, targetName), {
      code: SysML2ErrorCode.INCOMPATIBLE_FLOW_DIMENSIONS.code,
      ...(refs.length >= 2
        ? { startOffset: refs[refs.length - 1]!.startOffset, endOffset: refs[refs.length - 1]!.endOffset }
        : self.fieldRanges?.["declaredName"]
          ? { field: "declaredName" }
          : { startOffset: self.startOffset, endOffset: self.endOffset }),
    });
  }
  return null;
};

/** Lint rules for FlowUsage and SuccessionFlowUsage */
export const flowLints = {
  ...usageLints,
  incompatibleFlowDimensions: (db: QueryDB, self: SymbolEntry) => checkFlowDimensionalCompatibility(db, self),
};

/** Helper to check that a calculation with a non-empty body has a return parameter or result expression (Code S4012). */
export const checkCalculationReturn = (db: QueryDB, self: SymbolEntry): LintResult | null => {
  if (metaStr(self, "isAbstract") === "true") return null;
  // A CalculationUsage typed by a CalculationDefinition inherits its return parameter from the definition.
  if (
    self.ruleName === "CalculationUsage" &&
    (metaStr(self, "typeSpecifier") !== "" || db.childrenOf(self.id).some((c) => c.ruleName === "OwnedFeatureTyping"))
  ) {
    return null;
  }
  const text = db.cstText(self.startOffset, self.endOffset, self) || "";
  const openBrace = text.indexOf("{");
  const closeBrace = text.lastIndexOf("}");
  if (openBrace === -1 || closeBrace <= openBrace) return null;
  const bodyText = text.slice(openBrace + 1, closeBrace).trim();
  if (!bodyText) return null;

  const { leaves: allLeaves } = getSymbolLeavesZeroReparse(db, self, text);
  const openBraceLeafIdx = allLeaves.findIndex((l) => l.text === "{");
  const closeBraceLeafIdx = openBraceLeafIdx !== -1 ? findMatchingBraceLeaf(allLeaves, openBraceLeafIdx) : -1;
  const bodyLeaves =
    openBraceLeafIdx !== -1 && closeBraceLeafIdx > openBraceLeafIdx
      ? allLeaves.slice(openBraceLeafIdx + 1, closeBraceLeafIdx)
      : collectCstLeaves(parseSysmlSource(bodyText));
  if (bodyLeaves.length === 0) return null;

  // Check for explicit `return` keyword or `out` parameter
  if (bodyLeaves.some((l) => l.text === "return")) return null;
  const children = db.childrenOf(self.id);
  if (children.some((c) => metaStr(c, "direction") === "out" || c.name === "return")) return null;

  // Check CST for ResultExpressionMember
  const cst = db.cstNode(self.id) as CSTNode | null;
  if (cst) {
    const hasResultMember = (node: CSTNode): boolean => {
      if (node.type === "ResultExpressionMember") return true;
      return (node.children || []).some(hasResultMember);
    };
    if (hasResultMember(cst)) return null;
  } else {
    if (bodyLeaves.length > 0 && bodyLeaves[bodyLeaves.length - 1]!.text !== ";") return null;
  }

  return warning(SysML2ErrorCode.CALC_RETURN_MISSING.message(self.name || "<anonymous>"), {
    code: SysML2ErrorCode.CALC_RETURN_MISSING.code,
    field: "declaredName",
  });
};

export const calculationDefinitionLints = {
  ...definitionLints,
  calcReturnMissing: (db: QueryDB, self: SymbolEntry) => checkCalculationReturn(db, self),
};

export const calculationUsageLints = {
  ...usageLints,
  calcReturnMissing: (db: QueryDB, self: SymbolEntry) => checkCalculationReturn(db, self),
};

/** Helper to validate exposed/filtered target elements in ViewDefinition and ViewUsage (Code S4013). */
export const checkViewExposeTargets = (db: QueryDB, self: SymbolEntry): LintResult | null => {
  const candidates: string[] = [];
  for (const child of db.childrenOf(self.id)) {
    if (child.ruleName === "ElementFilterMember" && child.name && child.name !== "<anonymous>") {
      candidates.push(child.name.trim());
    } else if ((child.name === "expose" || child.name === "exposed") && child.kind === "Usage") {
      for (const sub of db.childrenOf(child.id)) {
        if (sub.name && sub.name !== "<anonymous>") candidates.push(sub.name.trim());
      }
    }
  }

  const { leaves: allLeaves } = getSymbolLeavesZeroReparse(db, self);
  const openBraceLeafIdx = allLeaves.findIndex((l) => l.text === "{");
  const closeBraceLeafIdx = openBraceLeafIdx !== -1 ? findMatchingBraceLeaf(allLeaves, openBraceLeafIdx) : -1;
  if (openBraceLeafIdx !== -1 && closeBraceLeafIdx > openBraceLeafIdx) {
    const bodyLeaves = allLeaves.slice(openBraceLeafIdx + 1, closeBraceLeafIdx);
    for (let i = 0; i < bodyLeaves.length; i++) {
      const kw = bodyLeaves[i]!.text;
      if (kw === "expose") {
        let k = i + 1;
        if (bodyLeaves[k]?.text === "all") k++;
        const mod = bodyLeaves[k]?.text;
        if (mod === ":>" || mod === "::>" || mod === ":" || mod === "=") k++;
        const chain = readDottedChainFromLeaves(bodyLeaves, k);
        if (chain) {
          let target = chain.text;
          if (bodyLeaves[chain.nextIdx]?.text === "::") {
            const wild = bodyLeaves[chain.nextIdx + 1]?.text;
            if (wild === "*" || wild === "**") target += `::${wild}`;
          }
          candidates.push(target);
        }
      } else if (kw === "filter") {
        let k = i + 1;
        if (bodyLeaves[k]?.text === "@") k++;
        const chain = readDottedChainFromLeaves(bodyLeaves, k);
        if (chain && bodyLeaves[chain.nextIdx]?.text === ";") {
          const tok = chain.text;
          if (tok !== "true" && tok !== "false" && tok !== "null") {
            candidates.push(tok);
          }
        }
      }
    }
  }

  const isDecl = (s: SymbolEntry | null | undefined): s is SymbolEntry =>
    Boolean(s && s.kind !== "Reference" && s.kind !== "Specialization" && s.kind !== "Import");
  const ignored = new Set(["true", "false", "null", "all", "Real", "Integer", "Boolean", "String", "Natural"]);
  for (const rawTarget of candidates) {
    const cleanTarget = stripNamespaceWildcard(rawTarget).trim();
    if (!cleanTarget || ignored.has(cleanTarget)) continue;
    const scopeRes =
      resolvePathInScope(db, self.parentId, cleanTarget) ?? resolveFeatureInScope(db, self.parentId, cleanTarget);
    const resolved =
      (isDecl(scopeRes) ? scopeRes : null) ??
      (!cleanTarget.includes("::") && !cleanTarget.includes(".") ? db.byName(cleanTarget)?.find(isDecl) : null) ??
      null;
    if (!resolved) {
      return error(SysML2ErrorCode.EXPOSE_TARGET_INVALID.message(rawTarget, self.name || "<anonymous>"), {
        code: SysML2ErrorCode.EXPOSE_TARGET_INVALID.code,
        field: "declaredName",
      });
    }
  }
  return null;
};

export const viewDefinitionLints = {
  ...definitionLints,
  exposeTargetInvalid: (db: QueryDB, self: SymbolEntry) => checkViewExposeTargets(db, self),
};

export const viewUsageLints = {
  ...usageLints,
  exposeTargetInvalid: (db: QueryDB, self: SymbolEntry) => checkViewExposeTargets(db, self),
};

/** Lint rules for VerifyRequirementUsage */
export const verifyRequirementLints = {
  verifyTargetNotRequirement: (db: QueryDB, self: SymbolEntry) => checkRequirementRelationshipTarget(db, self, true),
};

/** Lint rules for ActionDefinition and ActionUsage: Activity CFA, Definite Assignment, Soundness, Decision Tables & BMC */
export const actionCommonLints = {
  activitySoundness: (db: QueryDB, self: SymbolEntry) => {
    const children = db.childrenOf(self.id);
    const hasActivityMembers = children.some(
      (c) =>
        c.ruleName === "ActionUsage" ||
        c.ruleName === "PerformActionUsage" ||
        c.ruleName === "AcceptActionNode" ||
        c.ruleName === "SendActionNode" ||
        c.ruleName === "AssignActionNode" ||
        c.ruleName === "DecisionNode" ||
        c.ruleName === "MergeNode" ||
        c.ruleName === "ForkNode" ||
        c.ruleName === "JoinNode" ||
        c.ruleName === "SuccessionAsUsage" ||
        c.ruleName === "SuccessionFlowUsage" ||
        c.ruleName === "FlowUsage",
    );
    if (!hasActivityMembers) return null;
    const res = checkActivitySoundnessForSymbol(db, self);
    if (res.diagnostics.length > 0) {
      const results = res.diagnostics.map((d) => {
        const isUnreachable = d.rule === "unreachable-action";
        const errDef = isUnreachable
          ? SysML2ErrorCode.ACTIVITY_CFA_UNREACHABLE
          : d.rule === "use-before-def" || d.rule === "definite-output-assignment"
            ? SysML2ErrorCode.DEFINITE_ASSIGNMENT_VIOLATION
            : SysML2ErrorCode.ACTIVITY_SOUNDNESS_VIOLATION;
        const emitFn = d.severity === "warning" ? warning : error;
        const tags = d.tags ?? (isUnreachable ? ["unnecessary" as const] : undefined);
        return emitFn(d.message, {
          code: errDef.code,
          rule: errDef.rule,
          startOffset: d.startOffset ?? self.startOffset,
          endOffset: d.endOffset ?? self.endOffset,
          ...(tags && tags.length > 0 ? { tags } : {}),
          ...(d.relatedInformation && d.relatedInformation.length > 0
            ? { relatedInformation: d.relatedInformation }
            : {}),
        });
      });
      return results.length === 1 ? results[0]! : results;
    }
    return null;
  },
  interproceduralContracts: (db: QueryDB, self: SymbolEntry) => {
    const children = db.childrenOf(self.id);
    const hasPerformChild = children.some((c) => c.ruleName === "PerformActionUsage");
    const { leaves: actionLeaves } = hasPerformChild
      ? { leaves: [] as CstLeaf[] }
      : getSymbolLeavesZeroReparse(db, self);
    const hasInvocationSyntax =
      hasPerformChild ||
      actionLeaves.some(
        (l, idx) =>
          l.text === "perform" ||
          (l.text === "action" && idx > 0 && actionLeaves.slice(idx + 1, idx + 5).some((t) => t.text === ":")),
      );
    if (hasInvocationSyntax) {
      const res = analyzeInterproceduralCfa(db, self.name);
      const localRules = new Set([
        "unreachable-action",
        "use-before-def",
        "definite-output-assignment",
        "join-decide-deadlock",
        "unbound-action-input",
      ]);
      const childNames = new Set(children.map((c) => c.name).filter(Boolean));
      const myErr = res.diagnostics.find(
        (d) =>
          !localRules.has(d.rule) &&
          (d.nodeName === self.name ||
            childNames.has(d.nodeName) ||
            (d.startOffset !== undefined &&
              d.startOffset >= self.startOffset &&
              (d.endOffset ?? d.startOffset) <= self.endOffset)),
      );
      if (myErr) {
        const emitFn = myErr.severity === "warning" ? warning : error;
        return emitFn(myErr.message, {
          code: SysML2ErrorCode.INTERPROCEDURAL_CONTRACT_VIOLATION.code,
          rule: SysML2ErrorCode.INTERPROCEDURAL_CONTRACT_VIOLATION.rule,
          ...(myErr.startOffset !== undefined && myErr.endOffset !== undefined
            ? { startOffset: myErr.startOffset, endOffset: myErr.endOffset }
            : { field: "declaredName" }),
          ...(myErr.tags && myErr.tags.length > 0 ? { tags: myErr.tags } : {}),
          ...(myErr.relatedInformation && myErr.relatedInformation.length > 0
            ? { relatedInformation: myErr.relatedInformation }
            : {}),
        });
      }
    }
    return null;
  },
  loopTermination: (db: QueryDB, self: SymbolEntry) => {
    const text = db.cstText(self.startOffset, self.endOffset, self) || "";
    if (!text || (!text.includes("while") && !text.includes("loop"))) return null;
    const { leaves, baseOffset } = getSymbolLeavesZeroReparse(db, self, text);
    const fullDocBase = baseOffset === 0 ? 0 : self.startOffset;
    const results: LintResult[] = [];

    for (let i = 0; i < leaves.length; i++) {
      const kw = leaves[i]!.text;
      if (kw !== "while" && kw !== "loop") continue;
      const openIdx = leaves.findIndex((l, idx) => idx > i && l.text === "{");
      if (openIdx === -1) continue;

      let cond = "true";
      if (kw === "while" && openIdx > i + 1) {
        const condStart =
          leaves[i + 1]!.text === "(" && leaves[openIdx - 1]!.text === ")" ? leaves[i + 1]!.end : leaves[i]!.end;
        const condEnd =
          leaves[i + 1]!.text === "(" && leaves[openIdx - 1]!.text === ")"
            ? leaves[openIdx - 1]!.start
            : leaves[openIdx]!.start;
        cond =
          baseOffset === 0
            ? (db.cstText(condStart, condEnd, self) || "").trim()
            : text.slice(condStart, condEnd).trim();
      }

      const closeIdx = findMatchingBraceLeaf(leaves, openIdx);
      const bodyStart = leaves[openIdx]!.end;
      const bodyEnd =
        leaves[closeIdx]?.text === "}" ? leaves[closeIdx]!.start : baseOffset === 0 ? self.endOffset : text.length;
      const body = baseOffset === 0 ? db.cstText(bodyStart, bodyEnd, self) || "" : text.slice(bodyStart, bodyEnd);

      // Check optional trailing `until <expr>;`
      let untilCond: string | undefined;
      if (closeIdx !== -1 && leaves[closeIdx + 1]?.text === "until") {
        const semiIdx = leaves.findIndex((l, idx) => idx > closeIdx + 1 && l.text === ";");
        if (semiIdx > closeIdx + 2) {
          const uStart = leaves[closeIdx + 1]!.end;
          const uEnd = leaves[semiIdx]!.start;
          untilCond = (baseOffset === 0 ? db.cstText(uStart, uEnd, self) || "" : text.slice(uStart, uEnd)).trim();
        }
      }

      const loopRes = LoopInvariantAnalyzer.analyzeLoop({
        condition: cond,
        body,
        ...(untilCond ? { untilCondition: untilCond } : {}),
      });
      if (!loopRes.isTerminating && loopRes.diagnostics.length > 0) {
        const firstErr = loopRes.diagnostics[0]!;
        results.push(
          warning(firstErr.message, {
            code: SysML2ErrorCode.LOOP_NON_TERMINATING.code,
            startOffset: fullDocBase + leaves[i]!.start,
            endOffset: fullDocBase + leaves[openIdx]!.start,
          }),
        );
      }
    }

    if (results.length === 0) return null;
    return results.length === 1 ? results[0]! : results;
  },
  decisionTableExhaustiveness: (db: QueryDB, self: SymbolEntry) => {
    const decisionChildren = db.childrenOf(self.id).filter((c) => c.ruleName === "DecisionNode");
    const hasDecisions = decisionChildren.length > 0;
    const text = db.cstText(self.startOffset, self.endOffset, self) || "";
    const hasDecideToken =
      !hasDecisions && text.includes("decide")
        ? getSymbolLeavesZeroReparse(db, self, text).leaves.some((l) => l.text === "decide")
        : false;
    if (!hasDecisions && !hasDecideToken) return null;

    let dtMap = DecisionTableVerifier.verifyAllDecisionsInDb(db, self);
    if (dtMap.size === 0 && hasDecideToken) {
      dtMap = DecisionTableVerifier.verifyAllDecisionsFromText(text);
    }
    const results: LintResult[] = [];
    for (const [decideName, dtRes] of dtMap) {
      const decideSym = decisionChildren.find((c) => c.name === decideName) ?? decisionChildren[0];
      const rangeOpt = decideSym?.fieldRanges?.["declaredName"]
        ? {
            startOffset: decideSym.fieldRanges["declaredName"].startOffset,
            endOffset: decideSym.fieldRanges["declaredName"].endOffset,
          }
        : decideSym
          ? { startOffset: decideSym.startOffset, endOffset: decideSym.endOffset }
          : { field: "declaredName" as const };

      if (!dtRes.isDeterministic && dtRes.overlappingBranches.length > 0) {
        const pairStr = dtRes.overlappingBranches.map((o) => `'${o.branchA}' and '${o.branchB}'`).join(", ");
        results.push(
          error(SysML2ErrorCode.DECISION_TABLE_NONDETERMINISTIC.message(decideName, pairStr), {
            code: SysML2ErrorCode.DECISION_TABLE_NONDETERMINISTIC.code,
            rule: SysML2ErrorCode.DECISION_TABLE_NONDETERMINISTIC.rule,
            ...rangeOpt,
          }),
        );
      }
      if (dtRes.hasDeadBranches && dtRes.deadBranches.length > 0) {
        results.push(
          warning(SysML2ErrorCode.DECISION_TABLE_DEAD_BRANCH.message(decideName, dtRes.deadBranches.join(", ")), {
            code: SysML2ErrorCode.DECISION_TABLE_DEAD_BRANCH.code,
            rule: SysML2ErrorCode.DECISION_TABLE_DEAD_BRANCH.rule,
            tags: ["unnecessary"],
            ...rangeOpt,
          }),
        );
      }
      if (!dtRes.isExhaustive && dtRes.summary !== "Empty decision table: no branches specified.") {
        results.push(
          warning(
            SysML2ErrorCode.DECISION_TABLE_NON_EXHAUSTIVE.message(
              decideName,
              dtRes.suggestedFixCondition || dtRes.summary,
            ),
            {
              code: SysML2ErrorCode.DECISION_TABLE_NON_EXHAUSTIVE.code,
              rule: SysML2ErrorCode.DECISION_TABLE_NON_EXHAUSTIVE.rule,
              ...rangeOpt,
            },
          ),
        );
      }
    }
    if (results.length === 0) return null;
    return results.length === 1 ? results[0]! : results;
  },
  activitySafetyVerification: (db: QueryDB, self: SymbolEntry) => {
    const text = db.cstText(self.startOffset, self.endOffset, self) || "";
    if (!text || (!text.includes("hazard") && !text.includes("error") && !text.includes("assert"))) {
      return null;
    }
    const invariant = extractActivityInvariants(text);
    const hasForbidden = (invariant.forbiddenNodes?.length ?? 0) > 0;
    const hasMutex = (invariant.mutuallyExclusiveNodes?.length ?? 0) > 0;
    if (!hasForbidden && !hasMutex && invariant.maxTokenCapacity === undefined) return null;
    const res = SysML2ActivityVerifier.verify(text);
    if (!res.isCertified && res.bmcResult?.violation) {
      return error(res.summary, {
        code: SysML2ErrorCode.ACTIVITY_SAFETY_VIOLATION.code,
        field: "declaredName",
      });
    }
    return null;
  },
};

export const actionDefinitionLints = {
  ...definitionLints,
  ...actionCommonLints,
};

export const actionUsageLints = {
  ...usageLints,
  ...actionCommonLints,
};

// ---------------------------------------------------------------------------
// RequirementUsage — promoted model and queries
// ---------------------------------------------------------------------------

/** Model config for RequirementUsage (promoted from generic UsageNode) */
export const requirementStructuralLints = {
  requirementWithoutConstraint: (db: QueryDB, self: SymbolEntry) => {
    if (isTruthyMeta(self, "isAbstract") || hasHeaderKeyword(db, self, "abstract")) return null;
    const children = db.childrenOf(self.id);
    const hasConstraintChild = children.some(
      (c) =>
        c.ruleName === "RequirementConstraintUsage" ||
        c.ruleName === "RequirementConstraintMember" ||
        (c.ruleName === "ConstraintUsage" &&
          (metaStr(c, "constraintKind") === "assume" || metaStr(c, "constraintKind") === "require")),
    );
    if (!hasConstraintChild && self.name) {
      return info(`Requirement '${self.name}' has no assume or require constraints`, {
        code: SysML2ErrorCode.REQUIREMENT_WITHOUT_CONSTRAINT.code,
        field: "declaredName",
      });
    }
    return null;
  },
  unsatisfiedCriticalRequirement: (db: QueryDB, self: SymbolEntry) => {
    if (!self.name || isTruthyMeta(self, "isAbstract") || hasHeaderKeyword(db, self, "abstract")) return null;
    const text = db.cstText(self.startOffset, self.endOffset, self) || "";
    if (!hasCriticalRequirementMarker(db, self, text)) return null;

    const hasSatisfy =
      findRelationshipsTargeting(db, self, self.name, ["SatisfyRequirementUsage"]).length > 0 ||
      db.childrenOf(self.id).some((c) => c.ruleName === "SatisfyRequirementUsage");
    const hasVerify =
      findRelationshipsTargeting(db, self, self.name, ["VerifyRequirementUsage"]).length > 0 ||
      db.childrenOf(self.id).some((c) => c.ruleName === "VerifyRequirementUsage");
    if (!hasSatisfy && !hasVerify) {
      return warning(SysML2ErrorCode.UNSATISFIED_CRITICAL_REQUIREMENT.message(self.name), {
        code: SysML2ErrorCode.UNSATISFIED_CRITICAL_REQUIREMENT.code,
        field: "declaredName",
      });
    }
    return null;
  },
};

// Re-compose requirement lints with structural checks
export const requirementDefinitionLintsEnhanced = {
  ...definitionLints,
  ...requirementLints,
  ...requirementStructuralLints,
};

export const requirementUsageLintsEnhanced = {
  ...usageLints,
  ...requirementLints,
  ...requirementStructuralLints,
};

import { TableauReasoner } from "@modelscript/ontology";
import { verifyAllInterfaceContracts } from "./contract-verifier.js";
import { checkRequirementConsistency } from "./smt-bridge.js";
import { parseGuardConstraints, verifyAllStateMachineTransitions } from "./state-machine-verifier.js";

// ---------------------------------------------------------------------------
// Package-level traceability queries
// ---------------------------------------------------------------------------

/** Walk all descendants to find requirement/verification symbols */
export const packageTraceabilityLints = {
  packageNaming: (_db: QueryDB, self: SymbolEntry) => {
    if (self.name && startsWithLowerAscii(self.name)) {
      return warning(SysML2ErrorCode.PACKAGE_NAMING.message(self.name), {
        code: SysML2ErrorCode.PACKAGE_NAMING.code,
        field: "declaredName",
      });
    }
    return null;
  },
  duplicateFeatureName: (db: QueryDB, self: SymbolEntry) => definitionLints.duplicateFeatureName(db, self),
  emptyPackage: (db: QueryDB, self: SymbolEntry) => {
    if (db.childrenOf(self.id).length === 0) {
      return info(SysML2ErrorCode.EMPTY_PACKAGE.message(self.name), {
        code: SysML2ErrorCode.EMPTY_PACKAGE.code,
        field: "declaredName",
      });
    }
    return null;
  },
  unverifiedRequirement: (db: QueryDB, self: SymbolEntry) => {
    const unverified = collectDescendants(db, self.id, ["RequirementDefinition", "RequirementUsage"]).filter(
      (r) =>
        r.name &&
        !isTruthyMeta(r, "isAbstract") &&
        !hasHeaderKeyword(db, r, "abstract") &&
        findRelationshipsTargeting(db, r, r.name, ["VerifyRequirementUsage"]).length === 0,
    );
    if (unverified.length > 0) {
      const names = unverified.map((r) => r.name).join(", ");
      return warning(`Package '${self.name}' has unverified requirements: ${names}`, {
        code: SysML2ErrorCode.UNVERIFIED_REQUIREMENT.code,
        field: "declaredName",
      });
    }
    return null;
  },
  ontologicalInconsistency: (db: QueryDB, self: SymbolEntry) => {
    let consistency:
      { isConsistent: boolean; minimalConflictCore?: readonly { type?: string | undefined }[] | undefined } | undefined;
    try {
      consistency = db.query("ontologyConsistency", self.id);
    } catch {
      consistency = undefined;
    }
    if (!consistency) {
      const axioms = emitAxioms(db, self);
      if (!axioms || axioms.length === 0) return null;
      const reasoner = new TableauReasoner();
      reasoner.loadOntology(axioms);
      reasoner.classify();
      consistency = reasoner.checkConsistency();
    }
    if (consistency && !consistency.isConsistent) {
      const core = consistency.minimalConflictCore;
      const detail =
        core && core.length > 0
          ? `: conflicting axioms [${core.map((a: { type?: string | undefined }) => a.type).join(", ")}]`
          : "";
      return error(SysML2ErrorCode.ONTOLOGICAL_INCONSISTENCY.message(self.name || "package", detail), {
        code: SysML2ErrorCode.ONTOLOGICAL_INCONSISTENCY.code,
        field: "declaredName",
      });
    }
    return null;
  },
  conflictingRequirements: (db: QueryDB, self: SymbolEntry) => {
    const smtResult = checkRequirementConsistency(db, self.name);
    if (!smtResult.isConsistent) {
      const coreNames =
        smtResult.conflictingRequirements.length > 0 ? ` (${smtResult.conflictingRequirements.join(", ")})` : "";
      return error(
        `Conflicting requirements detected in '${self.name || "package"}'${coreNames}: ${smtResult.violatedConstraints[0]?.reason || "unsatisfiable constraints"}`,
        {
          code: SysML2ErrorCode.CONFLICTING_REQUIREMENTS.code,
          field: "declaredName",
        },
      );
    }
    return null;
  },
  stateMachineDeterminism: (db: QueryDB, self: SymbolEntry) => {
    // Only inspect transitions owned directly by the package itself; nested StateDefinitions/StateUsages
    // run `stateMachineCommonLints` directly with numeric `self.id` without duplicating diagnostics.
    const hasDirectTransitions = db.childrenOf(self.id).some((c) => c.ruleName === "TransitionUsage");
    if (!hasDirectTransitions) return null;
    const smResult = verifyAllStateMachineTransitions(db, self.id);
    if (!smResult.isDeterministic && smResult.diagnostics.length > 0) {
      const diag = smResult.diagnostics.find((d) => d.type === "nondeterminism");
      if (diag) {
        return error(diag.message, {
          code: SysML2ErrorCode.STATEMACHINE_NONDETERMINISTIC.code,
          field: "declaredName",
        });
      }
    }
    if (!smResult.isComplete && smResult.diagnostics.length > 0) {
      const diag = smResult.diagnostics.find((d) => d.type === "deadlock");
      if (diag) {
        return warning(diag.message, {
          code: SysML2ErrorCode.STATEMACHINE_DEADLOCK.code,
          field: "declaredName",
        });
      }
    }
    return null;
  },
  ...sotaPackageLints,
};

/** Lint rules for Import declarations */
export const importLints = {
  unresolvedImport: (db: QueryDB, self: SymbolEntry) => checkImportResolution(db, self),
  ...sotaImportLints,
};

/** Lint rules for Alias declarations */
export const aliasLints = {
  ...sotaAliasLints,
};

/** Lint rules for EnumeratedValue declarations */
export const enumValueLints = {
  ...usageLints,
  duplicateEnumValue: (db: QueryDB, self: SymbolEntry) => {
    if (!self.name || self.name === self.ruleName || self.name === "<anonymous>" || self.parentId == null) return null;
    const siblings = db
      .childrenOf(self.parentId)
      .filter((c) => c.ruleName === "EnumeratedValue" && c.name === self.name);
    if (siblings.length > 1 && siblings[0]?.id !== self.id) {
      const parentSym = db.symbol(self.parentId);
      const firstSym = siblings[0]!;
      const firstRange = firstSym.fieldRanges?.["declaredName"] ?? firstSym.fieldRanges?.["name"];
      const firstStart = firstRange?.startOffset ?? firstSym.startOffset;
      const firstEnd = firstRange?.endOffset ?? firstSym.endOffset;
      const selfRange = self.fieldRanges?.["declaredName"] ?? self.fieldRanges?.["name"];
      return warning(SysML2ErrorCode.DUPLICATE_MEMBER.message(self.name, parentSym?.name || "enum"), {
        code: SysML2ErrorCode.DUPLICATE_MEMBER.code,
        rule: SysML2ErrorCode.DUPLICATE_MEMBER.rule,
        field: "declaredName",
        ...(selfRange
          ? { startOffset: selfRange.startOffset, endOffset: selfRange.endOffset }
          : { startOffset: self.startOffset, endOffset: self.endOffset }),
        ...(firstEnd > firstStart
          ? {
              relatedInformation: [
                {
                  message: `First declaration of enumeration literal '${firstSym.name}'.`,
                  startOffset: firstStart,
                  endOffset: firstEnd,
                },
              ],
            }
          : {}),
      });
    }
    return null;
  },
};

/** Helper to parse transition source, trigger, guard, and target from a TransitionUsage symbol. */
export const parseTransitionComponents = (
  db: QueryDB,
  trans: SymbolEntry,
): { source: string; trigger: string; guard: string; target: string } => {
  const cst = db.cstNode(trans.id);
  const text = cst ? "" : db.cstText(trans.startOffset, trans.endOffset, trans) || "";
  const { leaves, baseOffset } = getSymbolLeavesZeroReparse(db, trans, text);

  const sliceLeavesText = (startLeaf: CstLeaf, endLeaf: CstLeaf): string => {
    if (baseOffset === 0) {
      return (db.cstText(startLeaf.end, endLeaf.start, trans) || "").trim();
    }
    return sliceBetweenLeaves(text, startLeaf, endLeaf);
  };

  let source = "";
  let trigger = "";
  let guard = "";
  let target = "";

  // Handle SysML v2 shorthand without `first`: `transition idle [accept ...] [if ...] [do ...] then active;`
  if (leaves[0]?.text === "transition") {
    let hasExplicitFirst = false;
    for (let k = 1; k < leaves.length; k++) {
      const kt = leaves[k]!.text;
      if (kt === "first") {
        hasExplicitFirst = true;
        break;
      }
      if (kt === "accept" || kt === "if" || kt === "do" || kt === "then" || kt === "{" || kt === ";") {
        break;
      }
    }
    if (!hasExplicitFirst) {
      const chain = readDottedChainFromLeaves(leaves, 1);
      const nextTok = chain ? leaves[chain.nextIdx]?.text : undefined;
      if (chain && (nextTok === "accept" || nextTok === "if" || nextTok === "do" || nextTok === "then")) {
        source = chain.text;
      }
    }
  }

  let braceDepth = 0;
  for (let i = 0; i < leaves.length; i++) {
    const tok = leaves[i]!.text;
    if (tok === "{") {
      braceDepth++;
      continue;
    }
    if (tok === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }
    if (braceDepth > 0) continue;

    if (tok === "first" && !source) {
      const chain = readDottedChainFromLeaves(leaves, i + 1);
      if (chain) source = chain.text;
    } else if (tok === "accept" && !trigger) {
      let innerBrace = 0;
      for (let j = i + 1; j < leaves.length; j++) {
        const endTok = leaves[j]!.text;
        if (endTok === "{") innerBrace++;
        else if (endTok === "}") innerBrace = Math.max(0, innerBrace - 1);
        else if (innerBrace === 0 && (endTok === "if" || endTok === "do" || endTok === "then")) {
          trigger = sliceLeavesText(leaves[i]!, leaves[j]!);
          break;
        }
      }
    } else if (tok === "if" && !guard) {
      let innerBrace = 0;
      for (let j = i + 1; j < leaves.length; j++) {
        const endTok = leaves[j]!.text;
        if (endTok === "{") innerBrace++;
        else if (endTok === "}") innerBrace = Math.max(0, innerBrace - 1);
        else if (innerBrace === 0 && (endTok === "do" || endTok === "then")) {
          guard = sliceLeavesText(leaves[i]!, leaves[j]!);
          break;
        }
      }
    } else if (tok === "then" && !target) {
      const chain = readDottedChainFromLeaves(leaves, i + 1);
      if (chain) target = chain.text;
    }
  }

  return { source, trigger, guard, target };
};

/** Helper to check if a guard expression is tautologically false (Code S5017). */
export const isGuardTautologicallyFalse = (db: QueryDB, self: SymbolEntry, guardText: string): boolean => {
  const trimmed = guardText.trim();
  if (!trimmed) return false;
  if (trimmed === "false" || trimmed === "not true" || trimmed === "!true") return true;

  // Check CST evaluation first
  const cst = db.cstNode(self.id) as CSTNode | null;
  if (cst) {
    const guardNode = cst.childForFieldName?.("guard") ?? cst.children?.find((c) => c.type === "OwnedExpression");
    if (guardNode) {
      const evalRes = evaluateExpressionNode(db, guardNode, self.parentId);
      if (evalRes === false) return true;
    }
  }

  const leaves = collectCstLeaves(parseSysmlSource(trimmed));

  // Check simple literal relational / equality expressions (e.g. 0 > 1, 1 == 2)
  const lhsLit = parseSignedNumberFromLeaves(leaves, 0);
  if (lhsLit) {
    const op = leaves[lhsLit.nextIdx]?.text;
    if (op === "==" || op === "!=" || op === "<=" || op === ">=" || op === "<" || op === ">") {
      const rhsLit = parseSignedNumberFromLeaves(leaves, lhsLit.nextIdx + 1);
      if (rhsLit && rhsLit.nextIdx === leaves.length) {
        const a = lhsLit.value;
        const b = rhsLit.value;
        if (op === "==" && !(a === b)) return true;
        if (op === "!=" && !(a !== b)) return true;
        if (op === "<" && !(a < b)) return true;
        if (op === ">" && !(a > b)) return true;
        if (op === "<=" && !(a <= b)) return true;
        if (op === ">=" && !(a >= b)) return true;
      }
    }
  }

  // Check self-contradictory variable comparison (x < x, x > x, x != x)
  const lhsVar = readDottedChainFromLeaves(leaves, 0);
  if (lhsVar) {
    const op = leaves[lhsVar.nextIdx]?.text;
    if (op === "<" || op === ">" || op === "!=") {
      const rhsVar = readDottedChainFromLeaves(leaves, lhsVar.nextIdx + 1);
      if (rhsVar && rhsVar.nextIdx === leaves.length && rhsVar.text === lhsVar.text) {
        return true;
      }
    }
  }

  // Check conjunctive numeric bounds (e.g., x > 10 and x < 5)
  const hasDisjunction = leaves.some((l) => {
    const low = l.text.toLowerCase();
    return low === "or" || low === "xor" || low === "implies" || low === "||";
  });
  if (!hasDisjunction) {
    const constraints = parseGuardConstraints(trimmed);
    if (constraints.length >= 2) {
      const byVar = new Map<string, typeof constraints>();
      for (const c of constraints) {
        let arr = byVar.get(c.variable);
        if (!arr) {
          arr = [];
          byVar.set(c.variable, arr);
        }
        arr.push(c);
      }
      for (const [, vConstraints] of byVar) {
        let lower = -Infinity;
        let lowerStrict = false;
        let upper = Infinity;
        let upperStrict = false;
        const notEquals = new Set<number>();
        for (const c of vConstraints) {
          if (c.operator === ">") {
            if (c.value > lower || (c.value === lower && !lowerStrict)) {
              lower = c.value;
              lowerStrict = true;
            }
          } else if (c.operator === ">=") {
            if (c.value > lower) {
              lower = c.value;
              lowerStrict = false;
            }
          } else if (c.operator === "<") {
            if (c.value < upper || (c.value === upper && !upperStrict)) {
              upper = c.value;
              upperStrict = true;
            }
          } else if (c.operator === "<=") {
            if (c.value < upper) {
              upper = c.value;
              upperStrict = false;
            }
          } else if (c.operator === "==") {
            if (c.value > lower) {
              lower = c.value;
              lowerStrict = false;
            }
            if (c.value < upper) {
              upper = c.value;
              upperStrict = false;
            }
          } else if (c.operator === "!=") {
            notEquals.add(c.value);
          }
        }
        if (lower > upper) return true;
        if (lower === upper && (lowerStrict || upperStrict || notEquals.has(lower))) return true;
      }
    }
  }

  return false;
};

const stateReachabilityCache = new WeakMap<object, Map<number, Set<string>>>();

function getReachableStatesForParent(db: QueryDB, parentId: number): Set<string> | null {
  let byParent = stateReachabilityCache.get(db as unknown as object);
  if (!byParent) {
    byParent = new Map<number, Set<string>>();
    stateReachabilityCache.set(db as unknown as object, byParent);
  }
  const cached = byParent.get(parentId);
  if (cached) return cached;

  const children = db.childrenOf(parentId);
  const stateSiblings = children.filter(
    (c) => c.ruleName === "StateUsage" || c.ruleName === "ExhibitStateUsage" || c.ruleName === "StateDefinition",
  );
  const transSiblings = children.filter((c) => c.ruleName === "TransitionUsage");
  if (stateSiblings.length < 2 || transSiblings.length === 0) return null;

  const validStateNames = new Set(stateSiblings.map((s) => s.name).filter(Boolean));
  const parentSym = db.symbol(parentId);
  const parentLeaves = parentSym ? getSymbolLeavesZeroReparse(db, parentSym).leaves : [];
  let entryTarget: string | undefined;
  let braceDepth = 0;
  for (let i = 0; i < parentLeaves.length; i++) {
    const t = parentLeaves[i]!.text;
    if (t === "{") {
      braceDepth++;
      continue;
    }
    if (t === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }
    if (braceDepth !== 1 || t !== "entry") continue;
    let k = i + 1;
    if (parentLeaves[k]?.text === ";") k++;
    if (parentLeaves[k]?.text === "then" && isSysmlIdentLeaf(parentLeaves[k + 1]?.text)) {
      entryTarget = parentLeaves[k + 1]!.text;
      break;
    }
  }

  const initialStates = new Set<string>();
  if (entryTarget && validStateNames.has(entryTarget)) {
    initialStates.add(entryTarget);
  } else if (stateSiblings[0]?.name) {
    initialStates.add(stateSiblings[0].name);
  }

  const adj = new Map<string, string[]>();
  for (const tr of transSiblings) {
    const c = parseTransitionComponents(db, tr);
    if (!c.source || !c.target) continue;
    if (c.guard && isGuardTautologicallyFalse(db, tr, c.guard)) continue;
    let list = adj.get(c.source);
    if (!list) {
      list = [];
      adj.set(c.source, list);
    }
    list.push(c.target);
  }

  const reachable = new Set<string>(initialStates);
  const queue = Array.from(initialStates);
  while (queue.length > 0) {
    const curr = queue.shift()!;
    for (const next of adj.get(curr) || []) {
      if (!reachable.has(next)) {
        reachable.add(next);
        queue.push(next);
      }
    }
  }

  byParent.set(parentId, reachable);
  return reachable;
}

/** Lint rules for StateDefinition and StateUsage */
export const stateMachineCommonLints = {
  stateMachineDeterminism: (db: QueryDB, self: SymbolEntry) => {
    const hasTransitions = db.childrenOf(self.id).some((c) => c.ruleName === "TransitionUsage");
    if (!hasTransitions) return null;
    const smResult = verifyAllStateMachineTransitions(db, self.id);
    const results: LintResult[] = [];
    for (const diag of smResult.diagnostics) {
      if (diag.type === "nondeterminism") {
        results.push(
          error(diag.message, {
            code: SysML2ErrorCode.STATEMACHINE_NONDETERMINISTIC.code,
            field: "declaredName",
          }),
        );
      } else if (diag.type === "deadlock") {
        results.push(
          warning(diag.message, {
            code: SysML2ErrorCode.STATEMACHINE_DEADLOCK.code,
            field: "declaredName",
          }),
        );
      }
    }
    if (results.length === 0) return null;
    return results.length === 1 ? results[0]! : results;
  },
  nonDeterministicTransitions: (db: QueryDB, self: SymbolEntry) => {
    // Case 1: StateDefinition or composite StateUsage containing TransitionUsage children
    const childTransitions = db.childrenOf(self.id).filter((c) => c.ruleName === "TransitionUsage");
    if (childTransitions.length >= 2) {
      const smResult = verifyAllStateMachineTransitions(db, self.id);
      const nonDetDiag = smResult.diagnostics.find((d) => d.type === "nondeterminism");
      if (nonDetDiag) {
        return warning(SysML2ErrorCode.NON_DETERMINISTIC_TRANSITIONS.message(nonDetDiag.stateName || self.name), {
          code: SysML2ErrorCode.NON_DETERMINISTIC_TRANSITIONS.code,
          field: "declaredName",
        });
      }
      // Also check for multiple unguarded or identical-guard transitions from the same source state and trigger
      const bySourceAndTrigger = new Map<string, string[]>();
      for (const tr of childTransitions) {
        const comp = parseTransitionComponents(db, tr);
        if (!comp.source) continue;
        const key = `${comp.source}::${comp.trigger}`;
        let guards = bySourceAndTrigger.get(key);
        if (!guards) {
          guards = [];
          bySourceAndTrigger.set(key, guards);
        }
        guards.push(comp.guard);
      }
      for (const [key, guards] of bySourceAndTrigger) {
        if (guards.length >= 2) {
          const srcState = key.split("::")[0]!;
          const unguardedCount = guards.filter((g) => !g || g === "true").length;
          const uniqueGuards = new Set(guards.filter(Boolean));
          if (unguardedCount >= 2 || uniqueGuards.size < guards.filter(Boolean).length) {
            return warning(SysML2ErrorCode.NON_DETERMINISTIC_TRANSITIONS.message(srcState), {
              code: SysML2ErrorCode.NON_DETERMINISTIC_TRANSITIONS.code,
              field: "declaredName",
            });
          }
        }
      }
    }

    // Case 2: Leaf StateUsage inside a non-State container (e.g. PartDefinition owning states + transitions)
    if (self.parentId != null && self.name && childTransitions.length === 0) {
      const parentSym = db.symbol(self.parentId);
      if (
        parentSym &&
        parentSym.ruleName !== "StateDefinition" &&
        parentSym.ruleName !== "StateUsage" &&
        parentSym.ruleName !== "ExhibitStateUsage"
      ) {
        const siblingTransitions = db
          .childrenOf(self.parentId)
          .filter((c) => c.ruleName === "TransitionUsage")
          .map((tr) => parseTransitionComponents(db, tr))
          .filter((comp) => comp.source === self.name);
        if (siblingTransitions.length >= 2) {
          const smResult = verifyAllStateMachineTransitions(db, self.parentId);
          if (smResult.diagnostics.some((d) => d.type === "nondeterminism" && d.stateName === self.name)) {
            return warning(SysML2ErrorCode.NON_DETERMINISTIC_TRANSITIONS.message(self.name), {
              code: SysML2ErrorCode.NON_DETERMINISTIC_TRANSITIONS.code,
              field: "declaredName",
            });
          }
        }
      }
    }

    return null;
  },
};

export const stateDefinitionLints = {
  ...definitionLints,
  ...stateMachineCommonLints,
};

export const stateUsageLints = {
  ...usageLints,
  ...stateMachineCommonLints,
};

/** Lint rules for TransitionUsage */
export const transitionUsageLints = {
  ...usageLints,
  unresolvedTransitionState: (db: QueryDB, self: SymbolEntry) => {
    if (self.parentId == null) return null;
    const parentSym = db.symbol(self.parentId);
    const stateSiblings = db
      .childrenOf(self.parentId)
      .filter(
        (c) => c.ruleName === "StateUsage" || c.ruleName === "ExhibitStateUsage" || c.ruleName === "StateDefinition",
      );
    if (stateSiblings.length === 0) return null;

    const validStateNames = new Set<string>(["start", "done"]);
    const visitedContainers = new Set<number>();
    const collectStatesFromContainer = (containerId: number): void => {
      if (visitedContainers.has(containerId)) return;
      visitedContainers.add(containerId);
      const containerSym = db.symbol(containerId);
      for (const c of db.childrenOf(containerId)) {
        if (
          c.name &&
          c.name !== "<anonymous>" &&
          c.name !== c.ruleName &&
          (c.ruleName === "StateUsage" ||
            c.ruleName === "ExhibitStateUsage" ||
            c.ruleName === "StateDefinition" ||
            c.ruleName === "ActionUsage" ||
            c.ruleName === "PerformActionUsage" ||
            c.ruleName === "AcceptActionNode" ||
            c.ruleName === "SendActionNode" ||
            c.ruleName === "MergeNode" ||
            c.ruleName === "DecisionNode" ||
            c.ruleName === "ForkNode" ||
            c.ruleName === "JoinNode")
        ) {
          validStateNames.add(c.name);
          validStateNames.add(stripSurroundingQuotes(c.name));
        }
      }
      // EntryActionMember / DoActionMember / ExitActionMember (e.g. `entry action initial;`) are not def() symbols.
      const containerCst = db.cstNode(containerId) as CSTNode | null;
      if (containerCst && typeof containerCst.childCount === "number") {
        for (let i = 0; i < containerCst.childCount; i++) {
          const ch = containerCst.child(i);
          if (
            ch &&
            (ch.type === "EntryActionMember" || ch.type === "DoActionMember" || ch.type === "ExitActionMember")
          ) {
            const leaves = collectCstLeaves(ch as Parameters<typeof collectCstLeaves>[0]);
            const kwIdx = leaves.findIndex((l) => l.text === "entry" || l.text === "do" || l.text === "exit");
            if (kwIdx !== -1) {
              let k = kwIdx + 1;
              const hasActionKw = leaves[k]?.text === "action";
              if (hasActionKw) k++;
              const identLeaf = leaves[k];
              if (
                identLeaf &&
                isSysmlIdentLeaf(identLeaf.text) &&
                identLeaf.text !== "send" &&
                identLeaf.text !== "accept" &&
                identLeaf.text !== "assign" &&
                identLeaf.text !== "perform"
              ) {
                const nextTok = leaves[k + 1]?.text;
                if (hasActionKw || nextTok === "{" || nextTok === ":" || nextTok === ":>" || nextTok === ":>>") {
                  validStateNames.add(identLeaf.text);
                  validStateNames.add(stripSurroundingQuotes(identLeaf.text));
                }
              }
            }
          }
        }
      }
      if (containerSym) {
        const typeDef = resolveTypeOf(db, containerSym);
        if (typeDef) collectStatesFromContainer(typeDef.id);
        for (const sc of db.childrenOf(containerId)) {
          if (
            sc.ruleName === "OwnedSubclassification" ||
            sc.ruleName === "OwnedSubsetting" ||
            sc.ruleName === "OwnedRedefinition" ||
            sc.ruleName === "OwnedReferenceSubsetting"
          ) {
            const raw = (
              sc.name && sc.name !== "<anonymous>" && sc.name !== sc.ruleName
                ? sc.name
                : (db.cstText(sc.startOffset, sc.endOffset, sc) ?? "")
            ).trim();
            if (!raw) continue;
            const sup =
              resolvePathInScope(db, containerSym.parentId, raw) ??
              resolveFeatureInScope(db, containerSym.parentId, raw);
            if (sup) collectStatesFromContainer(sup.id);
          }
        }
      }
    };
    collectStatesFromContainer(self.parentId);

    const comp = parseTransitionComponents(db, self);
    for (const stateName of [comp.source, comp.target]) {
      if (!stateName) continue;
      if (validStateNames.has(stateName) || validStateNames.has(stripSurroundingQuotes(stateName))) continue;
      const resolved =
        stateName.includes(".") || stateName.includes("::")
          ? (resolvePathInScope(db, self.parentId, stateName) ??
            resolveFeatureInScope(db, self.parentId, stateName) ??
            (parentSym ? resolvePathInScope(db, parentSym.id, stateName) : null))
          : resolveFeatureInScope(db, self.parentId, stateName);
      if (!resolved) {
        const refs = db.childrenOf(self.id).filter((c) => c.kind === "Reference" && c.name === stateName);
        return error(SysML2ErrorCode.UNRESOLVED_TRANSITION_STATE.message(stateName), {
          code: SysML2ErrorCode.UNRESOLVED_TRANSITION_STATE.code,
          ...(refs[0]
            ? { startOffset: refs[0].startOffset, endOffset: refs[0].endOffset }
            : self.fieldRanges?.["declaredName"]
              ? { field: "declaredName" }
              : { startOffset: self.startOffset, endOffset: self.endOffset }),
        });
      }
    }
    return null;
  },
  deadStateTransition: (db: QueryDB, self: SymbolEntry) => {
    const comp = parseTransitionComponents(db, self);
    if (!comp.guard) return null;
    if (isGuardTautologicallyFalse(db, self, comp.guard)) {
      const transName =
        self.name && self.name !== "<anonymous>" && self.name !== "TransitionUsage" ? self.name : "transition";
      const cst = db.cstNode(self.id) as CSTNode | null;
      const guardNode = cst?.childForFieldName?.("guard") as
        (CSTNode & { startIndex?: number; endIndex?: number; startOffset?: number; endOffset?: number }) | undefined;
      const gStart = guardNode?.startIndex ?? guardNode?.startOffset;
      const gEnd = guardNode?.endIndex ?? guardNode?.endOffset;
      return warning(SysML2ErrorCode.DEAD_STATE_TRANSITION.message(transName), {
        code: SysML2ErrorCode.DEAD_STATE_TRANSITION.code,
        rule: SysML2ErrorCode.DEAD_STATE_TRANSITION.rule,
        tags: ["unnecessary"],
        ...(typeof gStart === "number" && typeof gEnd === "number" && gEnd > gStart
          ? { startOffset: gStart, endOffset: gEnd }
          : self.fieldRanges?.["declaredName"]
            ? { field: "declaredName" }
            : { startOffset: self.startOffset, endOffset: self.endOffset }),
      });
    }
    return null;
  },
  stateTransitionUnreachable: (db: QueryDB, self: SymbolEntry) => {
    if (self.parentId == null) return null;
    const stateSiblings = db
      .childrenOf(self.parentId)
      .filter(
        (c) => c.ruleName === "StateUsage" || c.ruleName === "ExhibitStateUsage" || c.ruleName === "StateDefinition",
      );
    const validStateNames = new Set(stateSiblings.map((s) => s.name).filter(Boolean));
    const myComp = parseTransitionComponents(db, self);
    if (!myComp.source || !validStateNames.has(myComp.source)) return null;

    const reachable = getReachableStatesForParent(db, self.parentId);
    if (!reachable) return null;

    if (!reachable.has(myComp.source)) {
      const transName =
        self.name && self.name !== "<anonymous>" && self.name !== "TransitionUsage" ? self.name : "transition";
      const srcSym = stateSiblings.find((s) => s.name === myComp.source);
      const srcRange = srcSym?.fieldRanges?.["declaredName"] ?? srcSym?.fieldRanges?.["name"];
      const srcStart = srcRange?.startOffset ?? srcSym?.startOffset;
      const srcEnd = srcRange?.endOffset ?? srcSym?.endOffset;
      return warning(SysML2ErrorCode.STATE_TRANSITION_UNREACHABLE.message(transName, myComp.source), {
        code: SysML2ErrorCode.STATE_TRANSITION_UNREACHABLE.code,
        rule: SysML2ErrorCode.STATE_TRANSITION_UNREACHABLE.rule,
        tags: ["unnecessary"],
        ...(self.fieldRanges?.["declaredName"]
          ? { field: "declaredName" }
          : { startOffset: self.startOffset, endOffset: self.endOffset }),
        ...(srcSym && typeof srcStart === "number" && typeof srcEnd === "number" && srcEnd > srcStart
          ? {
              relatedInformation: [
                {
                  message: `Source state '${myComp.source}' is unreachable from the initial state.`,
                  startOffset: srcStart,
                  endOffset: srcEnd,
                },
              ],
            }
          : {}),
      });
    }
    return null;
  },
};

// ---------------------------------------------------------------------------

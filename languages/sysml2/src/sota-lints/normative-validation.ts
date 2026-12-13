// SPDX-License-Identifier: AGPL-3.0-or-later

import type { LintRangeOptions, LintResult } from "@modelscript/dsl";
import { isTypeLikeSymbol, type QueryDB, type SymbolEntry } from "@modelscript/runtime";
import {
  collectCstLeaves,
  findFirstDescendant,
  getCstChildren,
  stripLeadingTilde,
  type CstLeaf,
  type SysmlCstNode,
} from "../cst-utils.js";
import { createSysML2Diagnostic, SysML2ErrorCode } from "../errors.js";
import { parseKermlExpression, type SysML2ExprAst } from "../evaluator.js";
import { toJsNumber, unwrapSingletonSequence } from "../exact-value.js";
import { extractFeatureValueExpressionText, SysML2ModelEvaluator } from "../model-evaluator.js";
import { metaStr, resolveFeatureInScope } from "../queries.js";
import {
  inferExpressionType,
  isStdlibOrBuiltinSymbol,
  isTypeAssignable,
  normalizeTypeName,
  resolvePathInScope,
} from "../type-checker.js";
import { collectOwnExpressionSubtrees, unwrapArgOwnedExpr } from "./behavioral-modifiers.js";
import {
  cstHasError,
  emitDiag,
  extractSpecializationClauses,
  findInheritedMemberOnSymbol,
  getFeatureDeclaredTypeRaw,
  getHeaderLeavesBeforeBody,
  getNodeOffsets,
  getSymbolCst,
  getSymbolLeavesFast,
  hasFeatureValueInfo,
  hasHeaderKeyword,
  isDeclarationEntry,
  isSysmlLanguageSymbol,
  isTruthyMeta,
  makeSysmlRelatedLocation,
  narrowDiagnosticRange,
  resolveSpecializationTarget,
  resolveTypeOrClassifierByName,
  type SysML2LintFn,
} from "./shared.js";
import { extractDeclaredVisibility } from "./type-hierarchy.js";

function isUserWorkspaceEntry(entry: SymbolEntry): boolean {
  if (!isSysmlLanguageSymbol(entry)) return false;
  if (entry.resourceId?.startsWith("sysml2://stdlib/")) return false;
  return true;
}

function getEffectiveFeatureName(db: QueryDB, entry: SymbolEntry): string {
  if (entry.name && entry.name !== "<anonymous>" && entry.name !== entry.ruleName) {
    return entry.name;
  }
  for (const child of db.childrenOf(entry.id)) {
    if (child.ruleName === "OwnedRedefinition" && child.name) {
      return child.name.split("::").pop()?.split(".").pop()?.trim() ?? entry.name;
    }
  }
  return entry.name;
}

// ---------------------------------------------------------------------------
// Shared Constructor Extraction & Type Resolution Helpers
// ---------------------------------------------------------------------------

interface ExtractedCtorArg {
  name?: string | undefined;
  exprNode?: SysmlCstNode | undefined;
  exprAst?: SysML2ExprAst | undefined;
  range: LintRangeOptions;
}

interface ExtractedCtorCall {
  typeName: string;
  args: ExtractedCtorArg[];
  range: LintRangeOptions;
}

const NON_CONSTRUCTOR_FIELD_RULES = new Set<string>([
  "ConstraintUsage",
  "AssertConstraintUsage",
  "RequirementConstraintUsage",
  "SatisfyRequirementUsage",
  "VerifyRequirementUsage",
  "ObjectiveRequirementUsage",
  "SubjectUsage",
  "TransitionUsage",
  "TargetTransitionUsage",
  "SuccessionAsUsage",
  "BindingConnectorAsUsage",
  "ConnectionUsage",
  "FlowUsage",
  "SuccessionFlowUsage",
  "ReturnParameterMember",
  "MetadataUsage",
  "PrefixMetadataUsage",
  "Documentation",
  "Comment",
]);

function hasUnresolvedSupertype(db: QueryDB, typeSym: SymbolEntry, visited = new Set<number>()): boolean {
  if (visited.has(typeSym.id)) return false;
  visited.add(typeSym.id);

  for (const child of db.childrenOf(typeSym.id)) {
    if (child.ruleName === "OwnedSubclassification" || child.ruleName === "Subclassification") {
      const raw = stripLeadingTilde((child.name || db.cstText(child.startOffset, child.endOffset, child) || "").trim());
      if (!raw || raw === "<anonymous>") continue;
      if (isStdlibOrBuiltinSymbol(raw)) return true;
      const sup = resolveTypeOrClassifierByName(db, typeSym.parentId, raw);
      if (!sup || !isSysmlLanguageSymbol(sup)) return true;
      if (hasUnresolvedSupertype(db, sup, visited)) return true;
    }
  }
  return false;
}

function resolveConstructorTypeSymbol(
  db: QueryDB,
  ev: SysML2ModelEvaluator,
  evalScopeId: number | null,
  typeName: string,
): SymbolEntry | null {
  const direct = resolveTypeOrClassifierByName(db, evalScopeId, typeName);
  if (direct && isSysmlLanguageSymbol(direct)) return direct;
  const evRes = ev.resolveQualified(typeName, evalScopeId);
  if (evRes && isSysmlLanguageSymbol(evRes) && isDeclarationEntry(evRes) && isTypeLikeSymbol(evRes)) {
    return evRes;
  }
  return null;
}

function collectPublicConstructorFeatures(
  db: QueryDB,
  ev: SysML2ModelEvaluator,
  typeSym: SymbolEntry,
): { features: SymbolEntry[]; byName: Map<string, SymbolEntry> } {
  const features: SymbolEntry[] = [];
  const byName = new Map<string, SymbolEntry>();

  for (const cls of ev.collectTypeChain(typeSym)) {
    for (const c of db.childrenOf(cls.id)) {
      if (!isDeclarationEntry(c)) continue;
      if (c.kind !== "Usage" && !c.ruleName.endsWith("Usage")) continue;
      if (NON_CONSTRUCTOR_FIELD_RULES.has(c.ruleName)) continue;

      const vis = extractDeclaredVisibility(db, c);
      if (vis === "private" || vis === "protected") continue;

      const fname = getEffectiveFeatureName(db, c);
      if (!fname || fname === "<anonymous>") continue;
      if (byName.has(fname)) continue;
      byName.set(fname, c);
      // `ref` usages (ReferenceUsage or `ref` DefaultReferenceUsage) are valid named bindings but do not occupy positional slots before composite attributes.
      const isRefUsage = c.ruleName === "ReferenceUsage" || isTruthyMeta(c, "isRef") || hasHeaderKeyword(db, c, "ref");
      if (!isRefUsage) {
        features.push(c);
      }
    }
  }

  return { features, byName };
}

function collectNewExprsFromAst(ast: SysML2ExprAst, out: Array<Extract<SysML2ExprAst, { kind: "NewExpr" }>>): void {
  switch (ast.kind) {
    case "NewExpr":
      out.push(ast);
      for (const a of ast.args) collectNewExprsFromAst(a.value, out);
      return;
    case "UnaryExpr":
      collectNewExprsFromAst(ast.operand, out);
      return;
    case "BinaryExpr":
      collectNewExprsFromAst(ast.left, out);
      collectNewExprsFromAst(ast.right, out);
      return;
    case "ConditionalExpr":
      collectNewExprsFromAst(ast.condition, out);
      collectNewExprsFromAst(ast.thenExpr, out);
      collectNewExprsFromAst(ast.elseExpr, out);
      return;
    case "CallExpr":
      for (const a of ast.args) collectNewExprsFromAst(a, out);
      if (ast.namedArgs) {
        for (const na of ast.namedArgs) collectNewExprsFromAst(na.value, out);
      }
      return;
    case "QuantityExpr":
      collectNewExprsFromAst(ast.expr, out);
      return;
    case "SequenceExpr":
      for (const item of ast.items) collectNewExprsFromAst(item, out);
      return;
    case "RangeExpr":
      collectNewExprsFromAst(ast.start, out);
      collectNewExprsFromAst(ast.end, out);
      return;
    case "LambdaExpr":
      collectNewExprsFromAst(ast.body, out);
      return;
    case "ArrowExpr":
      collectNewExprsFromAst(ast.target, out);
      if (ast.lambda) collectNewExprsFromAst(ast.lambda.body, out);
      if (ast.args) {
        for (const a of ast.args) collectNewExprsFromAst(a, out);
      }
      return;
    case "MemberExpr":
      collectNewExprsFromAst(ast.target, out);
      return;
    case "IndexExpr":
      collectNewExprsFromAst(ast.target, out);
      collectNewExprsFromAst(ast.index, out);
      return;
    case "TypeOpExpr":
      collectNewExprsFromAst(ast.expr, out);
      return;
    default:
      return;
  }
}

function collectOwnNewExpressions(
  db: QueryDB,
  self: SymbolEntry,
  cst: SysmlCstNode | null,
  baseOffset: number,
): ExtractedCtorCall[] {
  const rawSpanText = db.cstText(self.startOffset, self.endOffset, self) ?? cst?.text;
  if (rawSpanText !== null && rawSpanText !== undefined && !/\bnew\b/.test(rawSpanText)) {
    return [];
  }
  const calls: ExtractedCtorCall[] = [];

  if (cst && !cstHasError(cst)) {
    const ctorNodes = collectOwnExpressionSubtrees(db, self, cst, baseOffset, new Set(["ConstructorExpression"]));
    for (const ctorNode of ctorNodes) {
      if (cstHasError(ctorNode)) continue;
      const typeNode =
        ctorNode.childForFieldName?.("type") ??
        getCstChildren(ctorNode).find((c) => c.type === "InstantiatedTypeMember");
      const rawTypeName = typeNode?.text?.trim();
      if (!rawTypeName) continue;

      const ctorRange = narrowDiagnosticRange(db, self, { node: ctorNode, baseOffset });
      const args: ExtractedCtorArg[] = [];

      const collectDirectArgs = (cur: SysmlCstNode) => {
        if (cur !== ctorNode && (cur.type === "ConstructorExpression" || cur.type === "InvocationExpression")) return;
        if (cur.type === "ArgumentMember") {
          const exprNode = unwrapArgOwnedExpr(cur) ?? undefined;
          args.push({
            exprNode,
            range: narrowDiagnosticRange(db, self, { node: exprNode ?? cur, baseOffset }),
          });
          return;
        }
        if (cur.type === "NamedArgumentMember") {
          const namedNode = getCstChildren(cur).find((c) => c.type === "NamedArgument") ?? cur;
          const paramRedef =
            namedNode.childForFieldName?.("parameterRedefinition") ??
            findFirstDescendant(namedNode, "ParameterRedefinition");
          const valNode = namedNode.childForFieldName?.("value") ?? findFirstDescendant(namedNode, "ArgumentValue");
          const paramName = paramRedef?.text?.trim().split("::").pop()?.trim() ?? "";
          const exprNode = unwrapArgOwnedExpr(valNode) ?? undefined;
          args.push({
            name: paramName || undefined,
            exprNode,
            range: narrowDiagnosticRange(db, self, { node: exprNode ?? cur, baseOffset }),
          });
          return;
        }
        for (const ch of getCstChildren(cur)) {
          collectDirectArgs(ch);
        }
      };
      collectDirectArgs(ctorNode);

      if (args.length === 0 && ctorNode.text) {
        const parsedAst = parseKermlExpression(ctorNode.text);
        const parsedNewExprs: Array<Extract<SysML2ExprAst, { kind: "NewExpr" }>> = [];
        collectNewExprsFromAst(parsedAst, parsedNewExprs);
        const matched = parsedNewExprs.find((ne) => ne.typeName === rawTypeName) ?? parsedNewExprs[0];
        if (matched) {
          for (const a of matched.args) {
            args.push({ name: a.name, exprAst: a.value, range: ctorRange });
          }
        }
      }

      calls.push({ typeName: rawTypeName, args, range: ctorRange });
    }
    if (calls.length > 0) return calls;
  }

  // Fallback: scan own value expression with `parseKermlExpression` (handles mixed positional+named args e.g. `new T(1, x = 2)`)
  const valExprText = extractFeatureValueExpressionText(db, self);
  if (valExprText && /\bnew\b/.test(valExprText)) {
    const ast = parseKermlExpression(valExprText);
    const newExprs: Array<Extract<SysML2ExprAst, { kind: "NewExpr" }>> = [];
    collectNewExprsFromAst(ast, newExprs);
    const fallbackRange = narrowDiagnosticRange(db, self);
    for (const ne of newExprs) {
      calls.push({
        typeName: ne.typeName,
        args: ne.args.map((a) => ({
          name: a.name,
          exprAst: a.value,
          range: fallbackRange,
        })),
        range: fallbackRange,
      });
    }
  }

  return calls;
}

function hasNonDefaultFeatureBinding(
  db: QueryDB,
  target: SymbolEntry,
  visited = new Set<number>(),
): { isNonDefaultBound: boolean; sourceSym: SymbolEntry } {
  if (visited.has(target.id)) return { isNonDefaultBound: false, sourceSym: target };
  visited.add(target.id);

  const info = hasFeatureValueInfo(db, target);
  if (info.hasValue) {
    return {
      isNonDefaultBound: !info.isDefault && !info.isInitialMutable,
      sourceSym: target,
    };
  }

  // Walk up redefinition chain if target itself did not introduce a FeatureValue
  for (const clause of extractSpecializationClauses(db, target)) {
    if (clause.ruleName !== "OwnedRedefinition") continue;
    const clean = stripLeadingTilde(clause.targetPath).trim();
    if (!clean || isStdlibOrBuiltinSymbol(clean)) continue;
    const base = resolveSpecializationTarget(db, target, clean, "OwnedRedefinition");
    if (base && isSysmlLanguageSymbol(base)) {
      const res = hasNonDefaultFeatureBinding(db, base, visited);
      if (res.isNonDefaultBound) return res;
    }
  }

  return { isNonDefaultBound: false, sourceSym: target };
}

// ---------------------------------------------------------------------------
// 1. validate-feature-value-overriding
// ---------------------------------------------------------------------------

/**
 * Checks `:>>` / `redefines` feature usages and `new T(...)` constructor arguments
 * that attempt to override a non-default feature binding (`= <expr>` without `default`).
 */
export const checkFeatureValueOverriding: SysML2LintFn = (db: QueryDB, self: SymbolEntry) => {
  if (!isUserWorkspaceEntry(self)) return null;
  const rawSpanText = db.cstText(self.startOffset, self.endOffset, self);
  const mayHaveNew = rawSpanText === null || /\bnew\b/.test(rawSpanText);
  const mayHaveRedefValue =
    self.kind === "Usage" &&
    (rawSpanText === null ||
      ((rawSpanText.includes(":>>") || /\bredefines\b/.test(rawSpanText)) && rawSpanText.includes("=")));
  if (!mayHaveNew && !mayHaveRedefValue) return null;

  const { node: cst, baseOffset } = getSymbolCst(db, self);
  const diagnostics: LintResult[] = [];

  // Part A: `:>>` / `redefines` feature usages assigning a new value (`= <expr>`)
  if (mayHaveRedefValue && !(cst && cstHasError(cst))) {
    const selfValInfo = hasFeatureValueInfo(db, self);
    if (selfValInfo.hasValue) {
      const clauses = extractSpecializationClauses(db, self).filter((c) => c.ruleName === "OwnedRedefinition");
      if (clauses.length > 0) {
        const ev = new SysML2ModelEvaluator(db);
        const parentSym = self.parentId !== null ? db.symbol(self.parentId) : undefined;
        for (const clause of clauses) {
          const cleanTarget = stripLeadingTilde(clause.targetPath).trim();
          if (!cleanTarget || isStdlibOrBuiltinSymbol(cleanTarget)) continue;

          let target: SymbolEntry | null = null;
          if (cleanTarget.includes("::") || cleanTarget.includes(".")) {
            target = resolveSpecializationTarget(db, self, cleanTarget, "OwnedRedefinition");
          } else if (parentSym) {
            // Resolve strictly along `parentSym`'s specialization/inheritance chain (never walking outer lexical scopes).
            for (const anc of ev.collectTypeChain(parentSym)) {
              if (anc.id === parentSym.id) continue;
              const directHit = db.childrenOf(anc.id).find((c) => {
                if (c.id === self.id || !isDeclarationEntry(c)) return false;
                return getEffectiveFeatureName(db, c) === cleanTarget;
              });
              if (directHit) {
                target = directHit;
                break;
              }
            }
            if (!target) {
              target = findInheritedMemberOnSymbol(db, parentSym, cleanTarget, self.id);
            }
          }
          if (!target || target.id === self.id || !isSysmlLanguageSymbol(target)) continue;

          const targetBinding = hasNonDefaultFeatureBinding(db, target);
          if (targetBinding.isNonDefaultBound) {
            const selfDisplay = getEffectiveFeatureName(db, self) || clause.targetPath;
            const targetDisplay = getEffectiveFeatureName(db, targetBinding.sourceSym) || clause.targetPath;
            const rel = makeSysmlRelatedLocation(
              db,
              `Non-default value binding of '${targetDisplay}' defined here.`,
              targetBinding.sourceSym,
              self,
            );
            diagnostics.push(
              emitDiag(
                db,
                self,
                SysML2ErrorCode.FEATURE_VALUE_OVERRIDING,
                [selfDisplay, targetDisplay],
                clause.range,
                rel ? { relatedInformation: [rel] } : undefined,
              ),
            );
          }
        }
      }
    }
  }

  // Part B: `new T(...)` constructor arguments overriding non-default features of `T`
  const evalScopeId = self.kind === "Definition" || self.kind === "Package" ? self.id : (self.parentId ?? self.id);
  const ctorCalls = mayHaveNew ? collectOwnNewExpressions(db, self, cst, baseOffset) : [];
  if (ctorCalls.length > 0) {
    const ev = new SysML2ModelEvaluator(db);
    for (const call of ctorCalls) {
      const typeSym = resolveConstructorTypeSymbol(db, ev, evalScopeId, call.typeName);
      if (!typeSym || !isUserWorkspaceEntry(typeSym)) continue;

      const { features, byName } = collectPublicConstructorFeatures(db, ev, typeSym);
      let posIdx = 0;
      for (const arg of call.args) {
        const targetFeat = arg.name ? byName.get(arg.name) : features[posIdx++];
        if (!targetFeat) continue;

        const targetBinding = hasNonDefaultFeatureBinding(db, targetFeat);
        if (targetBinding.isNonDefaultBound) {
          const featName = getEffectiveFeatureName(db, targetFeat);
          const rel = makeSysmlRelatedLocation(
            db,
            `Non-default value binding of '${featName}' defined here.`,
            targetBinding.sourceSym,
            self,
          );
          diagnostics.push(
            createSysML2Diagnostic(
              SysML2ErrorCode.FEATURE_VALUE_OVERRIDING,
              [`${call.typeName}.${featName}`, featName],
              {
                ...arg.range,
                ...(rel ? { relatedInformation: [rel] } : {}),
              },
            ),
          );
        }
      }
    }
  }

  if (diagnostics.length === 0) return null;
  return diagnostics.length === 1 ? diagnostics[0]! : diagnostics;
};

// ---------------------------------------------------------------------------
// 2. validate-multiplicity-bounds (evaluated via SysML2ModelEvaluator)
// ---------------------------------------------------------------------------

function extractHeaderBracketBounds(
  db: QueryDB,
  self: SymbolEntry,
  ownOnly = false,
): { lowerText: string; upperText: string | null; span: LintRangeOptions } | null {
  const { leaves, baseOffset } = getHeaderLeavesBeforeBody(db, self);
  if (leaves.length === 0) return null;

  const isConnectorLike =
    ownOnly &&
    (self.ruleName.includes("Connector") ||
      self.ruleName.includes("Connection") ||
      self.ruleName.includes("Flow") ||
      self.ruleName.includes("Succession") ||
      self.ruleName.includes("Interface") ||
      self.ruleName.includes("Allocation"));

  const usageKwIdx = ownOnly
    ? leaves.findIndex((l) =>
        ["feature", "part", "item", "port", "attribute", "ref", "action", "state", "occurrence"].includes(l.text),
      )
    : -1;
  const startScanIdx = ownOnly && leaves[0]?.text === "end" && usageKwIdx > 0 ? usageKwIdx + 1 : 0;

  let openBrk = -1;
  for (let i = startScanIdx; i < leaves.length; i++) {
    const t = leaves[i]!.text;
    if (isConnectorLike && (t === "from" || t === "to" || t === "connect")) break;
    if (t === "[" && (i === 0 || !/^[0-9]/.test(leaves[i - 1]!.text))) {
      openBrk = i;
      break;
    }
  }
  if (openBrk === -1) return null;

  let brkDepth = 0;
  let closeBrk = -1;
  for (let i = openBrk; i < leaves.length; i++) {
    if (leaves[i]!.text === "[") brkDepth++;
    else if (leaves[i]!.text === "]") {
      brkDepth--;
      if (brkDepth === 0) {
        closeBrk = i;
        break;
      }
    }
  }
  if (closeBrk <= openBrk + 1) return null;

  const innerLeaves = leaves.slice(openBrk + 1, closeBrk);
  const span: LintRangeOptions = {
    startOffset: baseOffset + leaves[openBrk]!.start,
    endOffset: baseOffset + leaves[closeBrk]!.end,
  };

  // Find top-level `..` inside `[ ... ]`
  let pDepth = 0;
  let bDepth = 0;
  let dotDotIdx = -1;
  for (let i = 0; i < innerLeaves.length; i++) {
    const t = innerLeaves[i]!.text;
    if (t === "(") pDepth++;
    else if (t === ")") pDepth = Math.max(0, pDepth - 1);
    else if (t === "[") bDepth++;
    else if (t === "]") bDepth = Math.max(0, bDepth - 1);
    else if (t === ".." && pDepth === 0 && bDepth === 0) {
      dotDotIdx = i;
      break;
    }
  }

  const sliceLeavesText = (slice: readonly CstLeaf[]): string => {
    if (slice.length === 0) return "";
    const raw = db.cstText(baseOffset + slice[0]!.start, baseOffset + slice[slice.length - 1]!.end, self);
    if (raw) return raw.trim();
    return slice.map((l) => l.text).join(" ");
  };

  if (dotDotIdx !== -1) {
    const lowerText = sliceLeavesText(innerLeaves.slice(0, dotDotIdx));
    const upperText = sliceLeavesText(innerLeaves.slice(dotDotIdx + 1));
    if (!lowerText || !upperText) return null;
    return { lowerText, upperText, span };
  }

  const lowerText = sliceLeavesText(innerLeaves);
  if (!lowerText) return null;
  return { lowerText, upperText: null, span };
}

function evaluateBoundScalar(
  ev: SysML2ModelEvaluator,
  exprText: string,
  scopeSym: SymbolEntry | undefined,
): number | null {
  const clean = exprText.trim();
  if (!clean || clean === "*") return null;

  // Guard against non-numeric literals (e.g. boolean/string) so symbolic/non-numeric stays clean
  if (clean === "true" || clean === "false" || clean.startsWith('"') || clean.startsWith("'")) {
    return null;
  }

  const rawVal = unwrapSingletonSequence(ev.evaluateExpression(clean, scopeSym ?? null));
  if (rawVal.kind === "undecided") return null;
  if (rawVal.kind !== "integer" && rawVal.kind !== "rational" && rawVal.kind !== "approx") {
    return null;
  }
  const num = toJsNumber(rawVal);
  if (num === null || !Number.isFinite(num)) return null;
  return num;
}

/**
 * Evaluates multiplicity bounds `[lo..hi]` / `[n]` via `SysML2ModelEvaluator(db)`
 * and flags negative lower/upper bounds or `lower > upper`. Stays silent on undecided/symbolic bounds.
 */
export const checkEvaluatedMultiplicityBounds: SysML2LintFn = (db: QueryDB, self: SymbolEntry) => {
  if (!isUserWorkspaceEntry(self)) return null;
  if (self.kind !== "Usage" && self.kind !== "Definition") return null;
  const rawSpanText = db.cstText(self.startOffset, self.endOffset, self);
  if (rawSpanText !== null && !rawSpanText.includes("[")) return null;

  const bounds = extractHeaderBracketBounds(db, self);
  if (!bounds) return null;

  const { lowerText, upperText, span } = bounds;
  if (lowerText === "*" && upperText === null) return null;

  const scopeSym = self.parentId !== null ? db.symbol(self.parentId) : undefined;
  const ev = new SysML2ModelEvaluator(db);

  const lowerNum = evaluateBoundScalar(ev, lowerText, scopeSym);
  if (lowerNum !== null && lowerNum < 0) {
    const detail =
      lowerText === String(lowerNum)
        ? `lower bound (${lowerNum}) cannot be negative`
        : `lower bound '${lowerText}' (${lowerNum}) cannot be negative`;
    return createSysML2Diagnostic(SysML2ErrorCode.INVALID_MULTIPLICITY_BOUNDS, [detail], span);
  }

  if (upperText !== null && upperText !== "*") {
    const upperNum = evaluateBoundScalar(ev, upperText, scopeSym);
    if (upperNum !== null && upperNum < 0) {
      const detail =
        upperText === String(upperNum)
          ? `upper bound (${upperNum}) cannot be negative`
          : `upper bound '${upperText}' (${upperNum}) cannot be negative`;
      return createSysML2Diagnostic(SysML2ErrorCode.INVALID_MULTIPLICITY_BOUNDS, [detail], span);
    }
    if (lowerNum !== null && upperNum !== null && lowerNum > upperNum) {
      return createSysML2Diagnostic(
        SysML2ErrorCode.INVALID_MULTIPLICITY_BOUNDS,
        [String(lowerNum), String(upperNum)],
        span,
      );
    }
  }

  return null;
};

// ---------------------------------------------------------------------------
// 3. validate-constructor-arg-type
// ---------------------------------------------------------------------------

function inferAstPrimitiveOrInstanceType(
  db: QueryDB,
  ev: SysML2ModelEvaluator,
  ast: SysML2ExprAst,
  scopeId: number | null,
): string | null {
  switch (ast.kind) {
    case "StringLiteral":
      return "String";
    case "BooleanLiteral":
      return "Boolean";
    case "NumberLiteral":
      return ast.raw && (ast.raw.includes(".") || ast.raw.includes("e") || ast.raw.includes("E")) ? "Real" : "Integer";
    case "UnaryExpr":
      if (ast.op === "not") return "Boolean";
      return inferAstPrimitiveOrInstanceType(db, ev, ast.operand, scopeId);
    case "NewExpr":
      return ast.typeName;
    default: {
      const scopeSym = scopeId !== null ? db.symbol(scopeId) : undefined;
      const val = unwrapSingletonSequence(ev.evaluateAst(ast, ev.createContext(scopeSym ? [scopeSym] : []), scopeId));
      switch (val.kind) {
        case "undecided":
          return null;
        case "string":
          return "String";
        case "boolean":
          return "Boolean";
        case "integer":
          return "Integer";
        case "rational":
        case "approx":
          return "Real";
        case "instance":
          return val.typeName;
        case "enum":
          return val.typeName;
        default:
          return null;
      }
    }
  }
}

function inferCtorArgType(
  db: QueryDB,
  ev: SysML2ModelEvaluator,
  arg: ExtractedCtorArg,
  evalScopeId: number | null,
): string | null {
  if (arg.exprNode) {
    const res = inferExpressionType(db, arg.exprNode, evalScopeId);
    if (res.typeName) return res.typeName;
    if (arg.exprNode.text) {
      const parsed = parseKermlExpression(arg.exprNode.text);
      return inferAstPrimitiveOrInstanceType(db, ev, parsed, evalScopeId);
    }
    return null;
  }
  if (arg.exprAst) {
    return inferAstPrimitiveOrInstanceType(db, ev, arg.exprAst, evalScopeId);
  }
  return null;
}

/**
 * Validates `new T(...)` constructor calls: positional/named binding conflicts,
 * unknown named fields, excess positional arguments, and type mismatches.
 * Stays conservative when argument or target types are undecided.
 */
export const checkConstructorArguments: SysML2LintFn = (db: QueryDB, self: SymbolEntry) => {
  if (!isUserWorkspaceEntry(self)) return null;
  const rawSpanText = db.cstText(self.startOffset, self.endOffset, self);
  if (rawSpanText !== null && !/\bnew\b/.test(rawSpanText)) return null;
  const { node: cst, baseOffset } = getSymbolCst(db, self);

  const ctorCalls = collectOwnNewExpressions(db, self, cst, baseOffset);
  if (ctorCalls.length === 0) return null;

  const evalScopeId = self.kind === "Definition" || self.kind === "Package" ? self.id : (self.parentId ?? self.id);
  const ev = new SysML2ModelEvaluator(db);
  const diagnostics: LintResult[] = [];

  for (const call of ctorCalls) {
    const typeSym = resolveConstructorTypeSymbol(db, ev, evalScopeId, call.typeName);
    if (!typeSym || !isUserWorkspaceEntry(typeSym)) continue;

    const { features, byName } = collectPublicConstructorFeatures(db, ev, typeSym);
    const unresolvedSuper = hasUnresolvedSupertype(db, typeSym);

    const boundByPos = new Set<string>();
    const boundByName = new Set<string>();
    let posIdx = 0;

    for (const arg of call.args) {
      let targetFeat: SymbolEntry | undefined;
      if (arg.name) {
        if (boundByPos.has(arg.name)) {
          diagnostics.push(
            createSysML2Diagnostic(
              SysML2ErrorCode.CONSTRUCTOR_ARG_TYPE_MISMATCH,
              [call.typeName, `feature '${arg.name}' is already bound by a positional argument`],
              arg.range,
            ),
          );
          continue;
        }
        if (boundByName.has(arg.name)) {
          diagnostics.push(
            createSysML2Diagnostic(
              SysML2ErrorCode.CONSTRUCTOR_ARG_TYPE_MISMATCH,
              [call.typeName, `duplicate named argument '${arg.name}'`],
              arg.range,
            ),
          );
          continue;
        }
        boundByName.add(arg.name);
        targetFeat = byName.get(arg.name);
        if (!targetFeat) {
          if (!unresolvedSuper) {
            diagnostics.push(
              createSysML2Diagnostic(
                SysML2ErrorCode.CONSTRUCTOR_ARG_TYPE_MISMATCH,
                [call.typeName, `unknown feature '${arg.name}'`],
                arg.range,
              ),
            );
          }
          continue;
        }
      } else {
        targetFeat = features[posIdx];
        if (!targetFeat) {
          if (!unresolvedSuper) {
            diagnostics.push(
              createSysML2Diagnostic(
                SysML2ErrorCode.CONSTRUCTOR_ARG_TYPE_MISMATCH,
                [call.typeName, `too many positional arguments (expected at most ${features.length})`],
                arg.range,
              ),
            );
          }
          posIdx++;
          continue;
        }
        const featName = getEffectiveFeatureName(db, targetFeat);
        boundByPos.add(featName);
        posIdx++;
      }

      const featTypeInfo = getFeatureDeclaredTypeRaw(db, targetFeat);
      if (!featTypeInfo) continue;

      const actualType = inferCtorArgType(db, ev, arg, evalScopeId);
      if (!actualType) continue; // Conservative on undecided types

      const declaredKnown =
        isStdlibOrBuiltinSymbol(featTypeInfo.raw) ||
        Boolean(resolveTypeOrClassifierByName(db, targetFeat.parentId, featTypeInfo.raw));
      const actualKnown =
        isStdlibOrBuiltinSymbol(actualType) || Boolean(resolveTypeOrClassifierByName(db, evalScopeId, actualType));
      if (!declaredKnown || !actualKnown) continue;

      if (!isTypeAssignable(db, actualType, featTypeInfo.raw)) {
        const featName = getEffectiveFeatureName(db, targetFeat);
        diagnostics.push(
          createSysML2Diagnostic(
            SysML2ErrorCode.CONSTRUCTOR_ARG_TYPE_MISMATCH,
            [
              call.typeName,
              `argument for '${featName}' expects '${featTypeInfo.raw}', got '${normalizeTypeName(actualType)}'`,
            ],
            arg.range,
          ),
        );
      }
    }
  }

  if (diagnostics.length === 0) return null;
  return diagnostics.length === 1 ? diagnostics[0]! : diagnostics;
};

// ---------------------------------------------------------------------------
// 4. validate-element-filter-evaluability
// ---------------------------------------------------------------------------

const NON_MODEL_LEVEL_CST_TYPES = new Set<string>([
  "AcceptActionNode",
  "SendActionNode",
  "AssignActionNode",
  "TransitionUsage",
  "TargetTransitionUsage",
  "IfNode",
  "WhileLoopNode",
  "ForLoopNode",
  "PerformActionUsage",
  "ExhibitStateUsage",
  "TriggerInvocationExpression",
]);

const NON_MODEL_LEVEL_TOKENS = new Set<string>([
  "accept",
  "send",
  "assign",
  "after",
  "when",
  "perform",
  "exhibit",
  "while",
  "loop",
  "terminate",
]);

const NON_MODEL_LEVEL_SYMBOL_RULES = new Set<string>([
  "ActionDefinition",
  "ActionUsage",
  "PerformActionUsage",
  "AcceptActionNode",
  "SendActionNode",
  "AssignActionNode",
  "StateDefinition",
  "StateUsage",
  "ExhibitStateUsage",
  "TransitionUsage",
  "TargetTransitionUsage",
  "PortUsage",
  "ConnectionUsage",
  "FlowUsage",
  "SuccessionFlowUsage",
  "InterfaceUsage",
  "UseCaseDefinition",
  "UseCaseUsage",
]);

function checkNonModelLevelFilterNode(db: QueryDB, condExpr: SysmlCstNode, evalScopeId: number | null): string | null {
  if (cstHasError(condExpr)) {
    return "filter expression contains syntax errors";
  }

  // 1. Check CST subtree for runtime/behavioral CST node kinds or keywords
  const stack: SysmlCstNode[] = [condExpr];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (NON_MODEL_LEVEL_CST_TYPES.has(cur.type)) {
      return `contains non-model-level runtime construct '${cur.type}'`;
    }
    if (cur.type === "InvocationExpression") {
      const typeNode = cur.childForFieldName?.("type") ?? getCstChildren(cur)[0];
      const callee = typeNode?.text?.trim();
      if (callee && !isStdlibOrBuiltinSymbol(callee)) {
        const calleeSym = resolvePathInScope(db, evalScopeId, callee) ?? resolveFeatureInScope(db, evalScopeId, callee);
        if (calleeSym && NON_MODEL_LEVEL_SYMBOL_RULES.has(calleeSym.ruleName)) {
          return `invokes non-model-level '${calleeSym.ruleName}' '${callee}'`;
        }
      }
    }
    if (cur.type === "FeatureReferenceMember" || cur.type === "FeatureReference") {
      const refName = (cur.childForFieldName?.("memberElement")?.text ?? cur.text ?? "").trim();
      if (refName && !isStdlibOrBuiltinSymbol(refName)) {
        const refSym = resolvePathInScope(db, evalScopeId, refName) ?? resolveFeatureInScope(db, evalScopeId, refName);
        if (refSym && isSysmlLanguageSymbol(refSym)) {
          if (NON_MODEL_LEVEL_SYMBOL_RULES.has(refSym.ruleName)) {
            return `references non-model-level '${refSym.ruleName}' '${refName}'`;
          }
          if (refSym.kind === "Usage") {
            const valInfo = hasFeatureValueInfo(db, refSym);
            if (valInfo.isInitialMutable || hasHeaderKeyword(db, refSym, "var")) {
              return `references mutable 'var' / ':=' feature '${refName}'`;
            }
          }
        }
      }
    }
    for (const ch of getCstChildren(cur)) {
      stack.push(ch);
    }
  }

  // 2. Check leaves for runtime action keywords outside string literals
  const leaves = collectCstLeaves(condExpr);
  for (const lf of leaves) {
    if (lf.text.startsWith('"') || lf.text.startsWith("'")) continue;
    if (NON_MODEL_LEVEL_TOKENS.has(lf.text)) {
      return `uses runtime behavioral keyword '${lf.text}'`;
    }
  }

  return null;
}

function collectOwnBodyTopLevelSpans(
  db: QueryDB,
  self: SymbolEntry,
  baseOffset: number,
): Array<{ leaves: CstLeaf[]; startIdx: number }> {
  const childSpans: Array<{ start: number; end: number }> = [];
  for (const ch of db.childrenOf(self.id)) {
    if (ch.kind === "Usage" || ch.kind === "Definition" || ch.kind === "Package" || ch.kind === "Enumeration") {
      if (ch.startOffset > self.startOffset || ch.endOffset < self.endOffset) {
        childSpans.push({ start: ch.startOffset, end: ch.endOffset });
      }
    }
  }

  const isInsideChild = (absStart: number, absEnd: number) =>
    childSpans.some((sp) => absStart >= sp.start && absEnd <= sp.end);

  const { leaves } = getSymbolLeavesFast(db, self);
  if (leaves.length === 0) return [];

  const statements: Array<{ leaves: CstLeaf[]; startIdx: number }> = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let curStmt: CstLeaf[] = [];

  for (let i = 0; i < leaves.length; i++) {
    const lf = leaves[i]!;
    const absStart = baseOffset + lf.start;
    const absEnd = baseOffset + lf.end;

    if (lf.text === "{") {
      if (braceDepth === 1 && !isInsideChild(absStart, absEnd) && curStmt.length > 0) {
        statements.push({ leaves: curStmt, startIdx: i - curStmt.length });
        curStmt = [];
      }
      braceDepth++;
      continue;
    }
    if (lf.text === "}") {
      if (braceDepth === 1 && curStmt.length > 0) {
        statements.push({ leaves: curStmt, startIdx: i - curStmt.length });
        curStmt = [];
      }
      braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }

    if (braceDepth !== 1) continue;
    if (curStmt.length === 0 && isInsideChild(absStart, absEnd)) {
      continue;
    }

    if (lf.text === "(") parenDepth++;
    else if (lf.text === ")") parenDepth = Math.max(0, parenDepth - 1);

    if (lf.text === ";" && parenDepth === 0) {
      if (curStmt.length > 0) {
        statements.push({ leaves: curStmt, startIdx: i - curStmt.length });
        curStmt = [];
      }
      continue;
    }
    curStmt.push(lf);
  }
  if (curStmt.length > 0) {
    statements.push({ leaves: curStmt, startIdx: leaves.length - curStmt.length });
  }
  return statements;
}

/**
 * Checks `ElementFilterMember` (`filter ...;`) expressions for model-level evaluability,
 * rejecting clearly non-model-level runtime/action constructs or invalid syntax while
 * remaining conservative on valid metadata/feature filters (`@M`, `meta M`).
 */
export const checkElementFilterEvaluability: SysML2LintFn = (db: QueryDB, self: SymbolEntry) => {
  if (!isUserWorkspaceEntry(self)) return null;
  const rawSpanText = db.cstText(self.startOffset, self.endOffset, self);
  if (rawSpanText !== null && !/\bfilter\b/.test(rawSpanText)) return null;
  const { node: cst, baseOffset } = getSymbolCst(db, self);
  if (!cst) return null;

  const evalScopeId = self.kind === "Definition" || self.kind === "Package" ? self.id : (self.parentId ?? self.id);
  const diagnostics: LintResult[] = [];
  const coveredSpans: Array<{ start: number; end: number }> = [];

  const filterNodes = collectOwnExpressionSubtrees(db, self, cst, baseOffset, new Set(["ElementFilterMember"]));
  for (const filterNode of filterNodes) {
    const offs = getNodeOffsets(filterNode, baseOffset);
    if (offs) coveredSpans.push({ start: offs.startOffset, end: offs.endOffset });

    const condExpr =
      filterNode.childForFieldName?.("ownedRelatedElement") ?? findFirstDescendant(filterNode, "OwnedExpression");
    const rawFilterText = (condExpr?.text ?? filterNode.text ?? "").trim().replace(/\s+/g, " ");

    if (!condExpr) {
      diagnostics.push(
        emitDiag(
          db,
          self,
          SysML2ErrorCode.FILTER_NOT_MODEL_LEVEL_EVALUABLE,
          [rawFilterText || "filter", "missing or invalid filter condition expression"],
          { node: filterNode, baseOffset },
        ),
      );
      continue;
    }

    const problem = cstHasError(filterNode)
      ? "filter expression contains syntax errors"
      : checkNonModelLevelFilterNode(db, condExpr, evalScopeId);
    if (problem) {
      diagnostics.push(
        emitDiag(db, self, SysML2ErrorCode.FILTER_NOT_MODEL_LEVEL_EVALUABLE, [rawFilterText, problem], {
          node: condExpr,
          baseOffset,
        }),
      );
    }
  }

  // Fallback for recovered syntax-error `filter ...;` statements in direct body
  if (cstHasError(cst)) {
    const stmts = collectOwnBodyTopLevelSpans(db, self, baseOffset);
    for (const stmt of stmts) {
      let idx = 0;
      if (
        stmt.leaves[idx]?.text === "private" ||
        stmt.leaves[idx]?.text === "public" ||
        stmt.leaves[idx]?.text === "protected"
      ) {
        idx++;
      }
      if (stmt.leaves[idx]?.text !== "filter") continue;
      const absStart = baseOffset + stmt.leaves[idx]!.start;
      const absEnd = baseOffset + stmt.leaves[stmt.leaves.length - 1]!.end;
      if (coveredSpans.some((sp) => absStart >= sp.start && absEnd <= sp.end)) continue;

      const bodyLeaves = stmt.leaves.slice(idx + 1);
      const rawText = bodyLeaves.map((l) => l.text).join(" ") || "filter";
      const runtimeTok = bodyLeaves.find((l) => NON_MODEL_LEVEL_TOKENS.has(l.text));
      const reason = runtimeTok
        ? `uses runtime behavioral keyword '${runtimeTok.text}'`
        : "filter expression contains invalid syntax";
      diagnostics.push(
        createSysML2Diagnostic(SysML2ErrorCode.FILTER_NOT_MODEL_LEVEL_EVALUABLE, [rawText, reason], {
          startOffset: absStart,
          endOffset: absEnd,
        }),
      );
    }
  }

  if (diagnostics.length === 0) return null;
  return diagnostics.length === 1 ? diagnostics[0]! : diagnostics;
};

// ---------------------------------------------------------------------------
// 5. validate-body-context-legality
// ---------------------------------------------------------------------------

const LEGAL_VERIFY_PARENTS = new Set<string>([
  "ObjectiveRequirementUsage",
  "VerificationCaseDefinition",
  "VerificationCaseUsage",
]);

const LEGAL_TRANSITION_PARENTS = new Set<string>(["StateDefinition", "StateUsage", "ExhibitStateUsage"]);

function collectDirectBodyMembersLocal(cst: SysmlCstNode): SysmlCstNode[] {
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

/**
 * Checks structural body-context legality:
 * - `Variant` member (`variant ...`) only allowed inside a `variation` definition/usage.
 * - `VerifyRequirementUsage` (`verify ...`) only allowed inside an `objective` / `VerificationCaseDefinition` / `VerificationCaseUsage`.
 * - `TransitionUsage` (`transition ...`) only allowed inside a `StateDefinition` / `StateUsage`.
 */
export const checkBodyContextLegality: SysML2LintFn = (db: QueryDB, self: SymbolEntry) => {
  if (!isUserWorkspaceEntry(self)) return null;
  const isVerifyOrTransition =
    self.ruleName === "VerifyRequirementUsage" ||
    self.ruleName === "TransitionUsage" ||
    self.ruleName === "TargetTransitionUsage";
  const rawSpanText = db.cstText(self.startOffset, self.endOffset, self);
  if (!isVerifyOrTransition && rawSpanText !== null && !/\b(?:variant|verify|transition)\b/.test(rawSpanText)) {
    return null;
  }
  const { node: cst, baseOffset } = getSymbolCst(db, self);
  const diagnostics: LintResult[] = [];
  const parentSym = self.parentId !== null ? db.symbol(self.parentId) : undefined;

  // Rule A: Symbol-level VerifyRequirementUsage check
  if (self.ruleName === "VerifyRequirementUsage") {
    if (!parentSym || !LEGAL_VERIFY_PARENTS.has(parentSym.ruleName)) {
      diagnostics.push(
        emitDiag(db, self, SysML2ErrorCode.INVALID_BODY_CONTEXT_ITEM, [
          "verify",
          parentSym?.ruleName ?? "Package",
          "'verify' requirement usage is only allowed inside an 'objective', 'VerificationCaseDefinition', or 'VerificationCaseUsage'",
        ]),
      );
    }
  }

  // Rule B: Symbol-level TransitionUsage / TargetTransitionUsage check
  if (self.ruleName === "TransitionUsage" || self.ruleName === "TargetTransitionUsage") {
    if (!parentSym || !LEGAL_TRANSITION_PARENTS.has(parentSym.ruleName)) {
      diagnostics.push(
        emitDiag(db, self, SysML2ErrorCode.INVALID_BODY_CONTEXT_ITEM, [
          "transition",
          parentSym?.ruleName ?? "Package",
          "'transition' is only allowed inside a 'StateDefinition' or 'StateUsage'",
        ]),
      );
    }
  }

  // Rule C: Container-level checks (VariantUsageMember + recovered ERROR statements)
  if (cst) {
    const selfIsVariation =
      isTruthyMeta(self, "isVariation") ||
      hasHeaderKeyword(db, self, "variation") ||
      self.ruleName === "EnumerationDefinition" ||
      self.ruleName === "EnumerationUsage";

    const coveredVariantSpans: Array<{ start: number; end: number }> = [];
    if (!selfIsVariation) {
      for (const bm of collectDirectBodyMembersLocal(cst)) {
        if (bm.type === "VariantUsageMember") {
          const offs = getNodeOffsets(bm, baseOffset);
          if (offs) coveredVariantSpans.push({ start: offs.startOffset, end: offs.endOffset });
          diagnostics.push(
            emitDiag(
              db,
              self,
              SysML2ErrorCode.INVALID_BODY_CONTEXT_ITEM,
              ["variant", self.ruleName, "'variant' member is only allowed inside a 'variation' definition or usage"],
              { node: bm, baseOffset },
            ),
          );
        }
      }
    }

    // Fallback scan of direct body statements when GLR recovery emitted ERROR nodes
    // (skipping spans already owned by child symbols so VerifyRequirementUsage/TransitionUsage aren't double-reported).
    if (cstHasError(cst)) {
      const stmts = collectOwnBodyTopLevelSpans(db, self, baseOffset);
      for (const stmt of stmts) {
        let idx = 0;
        const vis = stmt.leaves[idx]?.text;
        if (vis === "private" || vis === "public" || vis === "protected") idx++;
        const kw = stmt.leaves[idx]?.text;
        if (!kw) continue;

        const firstLeaf = stmt.leaves[idx]!;
        const lastLeaf = stmt.leaves[stmt.leaves.length - 1]!;
        const span: LintRangeOptions = {
          startOffset: baseOffset + firstLeaf.start,
          endOffset: baseOffset + lastLeaf.end,
        };

        if (kw === "variant" && !selfIsVariation) {
          if (coveredVariantSpans.some((sp) => span.startOffset! >= sp.start && span.endOffset! <= sp.end)) {
            continue;
          }
          diagnostics.push(
            createSysML2Diagnostic(
              SysML2ErrorCode.INVALID_BODY_CONTEXT_ITEM,
              ["variant", self.ruleName, "'variant' member is only allowed inside a 'variation' definition or usage"],
              span,
            ),
          );
        } else if (kw === "verify" && !LEGAL_VERIFY_PARENTS.has(self.ruleName)) {
          diagnostics.push(
            createSysML2Diagnostic(
              SysML2ErrorCode.INVALID_BODY_CONTEXT_ITEM,
              [
                "verify",
                self.ruleName,
                "'verify' requirement usage is only allowed inside an 'objective', 'VerificationCaseDefinition', or 'VerificationCaseUsage'",
              ],
              span,
            ),
          );
        } else if (kw === "transition" && !LEGAL_TRANSITION_PARENTS.has(self.ruleName)) {
          diagnostics.push(
            createSysML2Diagnostic(
              SysML2ErrorCode.INVALID_BODY_CONTEXT_ITEM,
              ["transition", self.ruleName, "'transition' is only allowed inside a 'StateDefinition' or 'StateUsage'"],
              span,
            ),
          );
        }
      }
    }
  }

  if (diagnostics.length === 0) return null;
  return diagnostics.length === 1 ? diagnostics[0]! : diagnostics;
};

// ---------------------------------------------------------------------------
// 6. validate-redefinition-multiplicity-narrowing
// ---------------------------------------------------------------------------

interface EvaluatedMultRange {
  lower: number;
  upper: number | null; // null = *
  label: string;
  span?: LintRangeOptions | undefined;
}

function resolveRedefinitionTargetSym(
  db: QueryDB,
  ev: SysML2ModelEvaluator,
  self: SymbolEntry,
  cleanTarget: string,
): SymbolEntry | null {
  if (cleanTarget.includes("::") || cleanTarget.includes(".")) {
    return resolveSpecializationTarget(db, self, cleanTarget, "OwnedRedefinition");
  }
  const parentSym = self.parentId !== null ? db.symbol(self.parentId) : undefined;
  if (!parentSym) return null;
  for (const anc of ev.collectTypeChain(parentSym)) {
    if (anc.id === parentSym.id) continue;
    const directHit = db.childrenOf(anc.id).find((c) => {
      if (c.id === self.id || !isDeclarationEntry(c)) return false;
      return getEffectiveFeatureName(db, c) === cleanTarget;
    });
    if (directHit) return directHit;
  }
  return findInheritedMemberOnSymbol(db, parentSym, cleanTarget, self.id);
}

function resolveEvaluatedExplicitMultiplicity(
  db: QueryDB,
  ev: SysML2ModelEvaluator,
  sym: SymbolEntry,
): EvaluatedMultRange | null {
  const bounds = extractHeaderBracketBounds(db, sym, true);
  if (bounds) {
    const { lowerText, upperText, span } = bounds;
    if (lowerText === "*" && upperText === null) {
      return { lower: 0, upper: null, label: "*", span };
    }
    const scopeSym = sym.parentId !== null ? db.symbol(sym.parentId) : undefined;
    const lo = evaluateBoundScalar(ev, lowerText, scopeSym);
    if (lo === null || !Number.isInteger(lo) || lo < 0) return null;
    if (upperText === null) {
      return { lower: lo, upper: lo, label: String(lo), span };
    }
    if (upperText === "*") {
      return { lower: lo, upper: null, label: `${lo}..*`, span };
    }
    const hi = evaluateBoundScalar(ev, upperText, scopeSym);
    if (hi === null || !Number.isInteger(hi) || hi < 0 || lo > hi) return null;
    return { lower: lo, upper: hi, label: `${lo}..${hi}`, span };
  }

  if (sym.resourceId?.startsWith("sysml2://stdlib/")) {
    const loRaw = sym.metadata?.["multiplicityLower"];
    const hiRaw = sym.metadata?.["multiplicityUpper"];
    if (loRaw == null && hiRaw == null) return null;
    const loStr = String(loRaw ?? "").trim();
    if (!loStr) return null;
    if (loStr === "*" && hiRaw == null) {
      return { lower: 0, upper: null, label: "*" };
    }
    const lo = Number(loStr);
    if (!Number.isInteger(lo) || lo < 0) return null;
    if (hiRaw == null) {
      return { lower: lo, upper: lo, label: String(lo) };
    }
    const hiStr = String(hiRaw).trim();
    if (hiStr === "*") {
      return { lower: lo, upper: null, label: `${lo}..*` };
    }
    const hi = Number(hiStr);
    if (!Number.isInteger(hi) || hi < 0 || lo > hi) return null;
    return { lower: lo, upper: hi, label: `${lo}..${hi}` };
  }

  return null;
}

function resolveInheritedTargetMultiplicity(
  db: QueryDB,
  ev: SysML2ModelEvaluator,
  target: SymbolEntry,
  visited = new Set<number>(),
): { bounds: EvaluatedMultRange; owner: SymbolEntry } | null {
  if (visited.has(target.id) || visited.size > 16) return null;
  visited.add(target.id);

  const direct = resolveEvaluatedExplicitMultiplicity(db, ev, target);
  if (direct) return { bounds: direct, owner: target };

  for (const clause of extractSpecializationClauses(db, target)) {
    if (clause.ruleName !== "OwnedRedefinition") continue;
    const clean = stripLeadingTilde(clause.targetPath).trim();
    if (!clean || isStdlibOrBuiltinSymbol(clean)) continue;
    const next = resolveRedefinitionTargetSym(db, ev, target, clean);
    if (next && next.id !== target.id && isSysmlLanguageSymbol(next)) {
      const hit = resolveInheritedTargetMultiplicity(db, ev, next, visited);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * Checks that `:>>` / `redefines` features with explicit evaluated multiplicity `[lo2..hi2]`
 * do not widen outside their inherited target multiplicity `[lo1..hi1]`.
 */
export const checkRedefinitionMultiplicityNarrowing: SysML2LintFn = (db: QueryDB, self: SymbolEntry) => {
  if (!isUserWorkspaceEntry(self)) return null;
  if (self.kind !== "Usage") return null;
  const rawSpanText = db.cstText(self.startOffset, self.endOffset, self);
  if (
    rawSpanText !== null &&
    (!rawSpanText.includes("[") || (!rawSpanText.includes(":>>") && !/\bredefines\b/.test(rawSpanText)))
  ) {
    return null;
  }
  const { node: cst } = getSymbolCst(db, self);
  if (cst && cstHasError(cst)) return null;

  const clauses = extractSpecializationClauses(db, self).filter((c) => c.ruleName === "OwnedRedefinition");
  if (clauses.length === 0) return null;

  const ev = new SysML2ModelEvaluator(db);
  const selfMult = resolveEvaluatedExplicitMultiplicity(db, ev, self);
  if (!selfMult) return null;

  const selfIsEnd = isTruthyMeta(self, "isEnd") || hasHeaderKeyword(db, self, "end");
  const diagnostics: LintResult[] = [];
  const selfDisplay = getEffectiveFeatureName(db, self) || clauses[0]!.targetPath;

  for (const clause of clauses) {
    const cleanTarget = stripLeadingTilde(clause.targetPath).trim();
    if (!cleanTarget) continue;

    const target = resolveRedefinitionTargetSym(db, ev, self, cleanTarget);
    if (!target || target.id === self.id || !isSysmlLanguageSymbol(target)) continue;

    const targetIsEnd = isTruthyMeta(target, "isEnd") || hasHeaderKeyword(db, target, "end");
    if (selfIsEnd !== targetIsEnd) continue;

    const inherited = resolveInheritedTargetMultiplicity(db, ev, target);
    if (!inherited) continue;

    const { lower: lo1, upper: hi1, label: targetLabel } = inherited.bounds;
    const { lower: lo2, upper: hi2, label: selfLabel, span } = selfMult;
    const widensLower = lo2 < lo1;
    const widensUpper = (hi2 === null && hi1 !== null) || (hi1 !== null && hi2 !== null && hi2 > hi1);

    if (widensLower || widensUpper) {
      const targetDisplay = getEffectiveFeatureName(db, inherited.owner) || clause.targetPath;
      const rel = makeSysmlRelatedLocation(
        db,
        `Inherited multiplicity '[${targetLabel}]' of '${targetDisplay}' declared here.`,
        inherited.owner,
        self,
      );
      diagnostics.push(
        emitDiag(
          db,
          self,
          SysML2ErrorCode.REDEFINITION_MULTIPLICITY_WIDENING,
          [selfDisplay, selfLabel, targetDisplay, targetLabel],
          span ?? clause.range,
          rel ? { relatedInformation: [rel] } : undefined,
        ),
      );
    }
  }

  if (diagnostics.length === 0) return null;
  return diagnostics.length === 1 ? diagnostics[0]! : diagnostics;
};

// ---------------------------------------------------------------------------
// 7. validate-flow-item-type-conformance
// ---------------------------------------------------------------------------

const KNOWN_FLOW_STDLIB_SCALAR_TYPES = new Set([
  "Boolean",
  "BooleanValue",
  "String",
  "StringValue",
  "Integer",
  "IntegerValue",
  "Natural",
  "Positive",
  "Rational",
  "Real",
  "RealValue",
  "Number",
  "NumericalValue",
  "ScalarValue",
]);

function isKnownFlowItemType(db: QueryDB, scopeId: number | null, rawType: string): boolean {
  if (!rawType) return false;
  if (isStdlibOrBuiltinSymbol(rawType)) {
    return KNOWN_FLOW_STDLIB_SCALAR_TYPES.has(normalizeTypeName(rawType));
  }
  const def = resolveTypeOrClassifierByName(db, scopeId, rawType);
  return Boolean(def && isSysmlLanguageSymbol(def) && !def.resourceId?.startsWith("sysml2://stdlib/"));
}

function extractFlowPayloadType(cst: SysmlCstNode): { typeName: string; node: SysmlCstNode } | null {
  for (const ch of getCstChildren(cst)) {
    if (ch.type === "{" || ch.text === "{") break;
    const pfm = ch.type === "PayloadFeatureMember" ? ch : findFirstDescendant(ch, "PayloadFeatureMember");
    if (pfm) {
      const typing = findFirstDescendant(pfm, "OwnedFeatureTyping");
      if (typing) {
        const qn = findFirstDescendant(typing, "QualifiedName");
        const raw = stripLeadingTilde((qn?.text ?? typing.text ?? "").replace(/^:\s*|^typed\s+by\s+/i, "").trim());
        if (raw) return { typeName: raw, node: qn ?? typing };
      }
    }
  }
  return null;
}

function extractFlowEndpointItemType(db: QueryDB, sym: SymbolEntry): string | null {
  const dir = metaStr(sym, "direction")?.toLowerCase();
  const hasDir =
    dir === "in" ||
    dir === "out" ||
    dir === "inout" ||
    hasHeaderKeyword(db, sym, "in") ||
    hasHeaderKeyword(db, sym, "out") ||
    hasHeaderKeyword(db, sym, "inout");
  const isItemOrAttr = sym.ruleName === "ItemUsage" || sym.ruleName === "AttributeUsage";
  const isDirectedFeature =
    hasDir &&
    (sym.ruleName === "DefaultReferenceUsage" ||
      sym.ruleName === "ReferenceUsage" ||
      sym.ruleName === "KermlFeatureUsage");
  if (!isItemOrAttr && !isDirectedFeature) return null;
  const declared = getFeatureDeclaredTypeRaw(db, sym);
  return declared?.raw ?? null;
}

/**
 * Validates that explicit `flow ... of PayloadType from src to dst` / `succession flow ...`
 * payload types conform with resolved `out`/`in`/item endpoint types.
 * Stays strictly silent on untyped ports, nested features without item type, or unresolved types.
 */
export const checkFlowItemTypeConformance: SysML2LintFn = (db: QueryDB, self: SymbolEntry) => {
  if (!isUserWorkspaceEntry(self)) return null;
  if (self.ruleName !== "FlowUsage" && self.ruleName !== "SuccessionFlowUsage") return null;
  const rawSpanText = db.cstText(self.startOffset, self.endOffset, self);
  if (rawSpanText !== null && !/\bof\b/.test(rawSpanText)) return null;

  const { node: cst, baseOffset } = getSymbolCst(db, self);
  if (!cst || cstHasError(cst)) return null;

  const payload = extractFlowPayloadType(cst);
  if (!payload) return null;
  if (!isKnownFlowItemType(db, self.parentId, payload.typeName)) return null;

  const endMembers: SysmlCstNode[] = [];
  for (const ch of getCstChildren(cst)) {
    if (ch.type === "{" || ch.text === "{") break;
    if (ch.type === "FlowEndMember") {
      endMembers.push(ch);
    }
  }
  if (endMembers.length < 2) return null;

  const srcPath = endMembers[0]!.text.replace(/\s*\.\s*/g, ".").trim();
  const dstPath = endMembers[1]!.text.replace(/\s*\.\s*/g, ".").trim();
  if (!srcPath || !dstPath) return null;

  const resolveEndpointSym = (epPath: string): SymbolEntry | null => {
    const direct = resolvePathInScope(db, self.parentId, epPath);
    if (direct && isSysmlLanguageSymbol(direct)) return direct;
    if (!epPath.includes(".") && !epPath.includes("::")) {
      const feat = resolveFeatureInScope(db, self.parentId, epPath);
      if (feat && isSysmlLanguageSymbol(feat)) return feat;
    }
    return null;
  };

  const srcSym = resolveEndpointSym(srcPath);
  const dstSym = resolveEndpointSym(dstPath);
  if (!srcSym || !dstSym) return null;

  const srcType = extractFlowEndpointItemType(db, srcSym);
  const dstType = extractFlowEndpointItemType(db, dstSym);
  if (!srcType || !dstType) return null;

  if (!isKnownFlowItemType(db, srcSym.parentId, srcType) || !isKnownFlowItemType(db, dstSym.parentId, dstType)) {
    return null;
  }

  const srcCompatible = isTypeAssignable(db, srcType, payload.typeName);
  const dstCompatible = isTypeAssignable(db, payload.typeName, dstType);
  if (srcCompatible && dstCompatible) return null;

  const issues: string[] = [];
  if (!srcCompatible) {
    issues.push(
      `source '${srcPath}' type '${normalizeTypeName(srcType)}' is not assignable to payload '${normalizeTypeName(payload.typeName)}'`,
    );
  }
  if (!dstCompatible) {
    issues.push(
      `payload '${normalizeTypeName(payload.typeName)}' is not assignable to target '${dstPath}' type '${normalizeTypeName(dstType)}'`,
    );
  }

  return emitDiag(db, self, SysML2ErrorCode.FLOW_ITEM_TYPE_MISMATCH, [issues.join("; ")], {
    node: payload.node,
    baseOffset,
  });
};

// ---------------------------------------------------------------------------
// 8. validate-specialization-kind-compatibility (4030)
// ---------------------------------------------------------------------------

/**
 * Allowed specialization super-definition kinds for each SysML v2 definition metaclass,
 * following the SysML v2 abstract syntax metamodel hierarchy.
 */
const COMPATIBLE_SUPER_DEF_KINDS: Readonly<Record<string, ReadonlySet<string>>> = {
  AttributeDefinition: new Set(["AttributeDefinition", "DataType"]),
  EnumerationDefinition: new Set(["EnumerationDefinition", "AttributeDefinition", "DataType"]),
  OccurrenceDefinition: new Set(["OccurrenceDefinition", "Class"]),
  ItemDefinition: new Set(["ItemDefinition", "OccurrenceDefinition", "Class"]),
  PartDefinition: new Set(["PartDefinition", "ItemDefinition", "OccurrenceDefinition", "Class"]),
  PortDefinition: new Set(["PortDefinition", "OccurrenceDefinition", "Class"]),
  ConnectionDefinition: new Set([
    "ConnectionDefinition",
    "AssociationStructure",
    "Association",
    "PartDefinition",
    "ItemDefinition",
  ]),
  FlowDefinition: new Set(["FlowDefinition", "ConnectionDefinition", "Association"]),
  InterfaceDefinition: new Set(["InterfaceDefinition", "ConnectionDefinition", "AssociationStructure"]),
  AllocationDefinition: new Set(["AllocationDefinition", "ConnectionDefinition", "Association"]),
  ActionDefinition: new Set(["ActionDefinition", "Behavior", "OccurrenceDefinition"]),
  CalculationDefinition: new Set(["CalculationDefinition", "ActionDefinition", "Function", "Behavior"]),
  StateDefinition: new Set(["StateDefinition", "ActionDefinition", "Behavior"]),
  ConstraintDefinition: new Set(["ConstraintDefinition", "Predicate", "Function", "OccurrenceDefinition"]),
  RequirementDefinition: new Set(["RequirementDefinition", "ConstraintDefinition", "Predicate"]),
  ConcernDefinition: new Set(["ConcernDefinition", "RequirementDefinition", "ConstraintDefinition"]),
  CaseDefinition: new Set(["CaseDefinition", "CalculationDefinition", "ActionDefinition"]),
  AnalysisCaseDefinition: new Set([
    "AnalysisCaseDefinition",
    "CaseDefinition",
    "CalculationDefinition",
    "ActionDefinition",
  ]),
  VerificationCaseDefinition: new Set([
    "VerificationCaseDefinition",
    "CaseDefinition",
    "CalculationDefinition",
    "ActionDefinition",
  ]),
  UseCaseDefinition: new Set(["UseCaseDefinition", "CaseDefinition", "CalculationDefinition", "ActionDefinition"]),
  ViewDefinition: new Set(["ViewDefinition", "PartDefinition", "ItemDefinition"]),
  ViewpointDefinition: new Set(["ViewpointDefinition", "RequirementDefinition", "ConstraintDefinition"]),
  RenderingDefinition: new Set(["RenderingDefinition", "PartDefinition", "ItemDefinition"]),
  MetadataDefinition: new Set(["MetadataDefinition", "Metaclass", "ItemDefinition"]),
};

export const checkSpecializationKindCompatibility: SysML2LintFn = (db: QueryDB, self: SymbolEntry) => {
  if (!isUserWorkspaceEntry(self)) return null;
  const allowedSupers = COMPATIBLE_SUPER_DEF_KINDS[self.ruleName];
  if (!allowedSupers) return null;

  const superNames: string[] = [];
  for (const child of db.childrenOf(self.id)) {
    if ((child.ruleName === "OwnedSubclassification" || child.ruleName === "Subclassification") && child.name) {
      superNames.push(child.name);
    }
  }
  for (const clause of extractSpecializationClauses(db, self)) {
    if (clause.targetPath) superNames.push(clause.targetPath);
  }
  if (superNames.length === 0) return null;

  for (const supName of superNames) {
    const supSym = resolveTypeOrClassifierByName(db, self.parentId ?? self.id, supName);
    if (!supSym || !isUserWorkspaceEntry(supSym) || isStdlibOrBuiltinSymbol(supName)) continue;
    if (!(supSym.ruleName in COMPATIBLE_SUPER_DEF_KINDS)) continue;

    if (!allowedSupers.has(supSym.ruleName)) {
      return emitDiag(db, self, SysML2ErrorCode.SPECIALIZATION_KIND_INCOMPATIBLE, [
        self.name || self.ruleName,
        self.ruleName,
        supSym.name || supName,
        supSym.ruleName,
      ]);
    }
  }

  return null;
};

// ---------------------------------------------------------------------------
// 9. validate-conjugation-target (4031)
// ---------------------------------------------------------------------------

const VALID_CONJUGATION_TARGET_RULES = new Set<string>([
  "PortDefinition",
  "ConjugatedPortDefinition",
  "InterfaceDefinition",
]);

export const checkConjugationTarget: SysML2LintFn = (db: QueryDB, self: SymbolEntry) => {
  if (!isUserWorkspaceEntry(self)) return null;
  if (self.ruleName !== "PortUsage" && self.ruleName !== "ReferenceUsage") return null;

  const hasConjChild = db.childrenOf(self.id).some((c) => c.ruleName === "ConjugatedPortTyping");
  const hasTildeLeaf = hasConjChild || getHeaderLeavesBeforeBody(db, self).leaves.some((l) => l.text === "~");
  if (!hasTildeLeaf) return null;

  const rawTypeInfo = getFeatureDeclaredTypeRaw(db, self);
  if (!rawTypeInfo) return null;

  const targetName = stripLeadingTilde(rawTypeInfo.raw).trim();
  if (!targetName) return null;

  const targetSym = resolveTypeOrClassifierByName(db, self.parentId ?? self.id, targetName);
  if (!targetSym || !isUserWorkspaceEntry(targetSym) || isStdlibOrBuiltinSymbol(targetName)) return null;
  if (!targetSym.ruleName.endsWith("Definition")) return null;

  if (!VALID_CONJUGATION_TARGET_RULES.has(targetSym.ruleName)) {
    return emitDiag(db, self, SysML2ErrorCode.INVALID_CONJUGATION_TARGET, [
      getEffectiveFeatureName(db, self),
      targetName,
      targetSym.ruleName,
    ]);
  }

  return null;
};

// ---------------------------------------------------------------------------
// 10. validate-cyclic-subsetting-redefinition (4032)
// ---------------------------------------------------------------------------

export const checkCyclicSubsettingRedefinition: SysML2LintFn = (db: QueryDB, self: SymbolEntry) => {
  if (!isUserWorkspaceEntry(self)) return null;
  if (self.kind !== "Usage" && !self.ruleName.endsWith("Usage")) return null;

  // Mutual subsetting (:>) is valid in KerML to assert equivalence (e.g. Circular.kerml);
  // cyclic redefinition (:>> / redefines) is always invalid.
  const clauses = extractSpecializationClauses(db, self).filter((c) => c.ruleName === "OwnedRedefinition");
  if (clauses.length === 0) return null;

  const visited = new Set<number>([self.id]);
  const trail: string[] = [getEffectiveFeatureName(db, self)];
  const queue: Array<{ sym: SymbolEntry; path: string[] }> = [];

  for (const c of clauses) {
    if (!c.targetPath || c.targetPath.includes(".")) continue;
    const target = resolveFeatureInScope(db, self.parentId ?? self.id, c.targetPath);
    if (target && target.id !== self.id) {
      queue.push({ sym: target, path: [...trail, getEffectiveFeatureName(db, target)] });
    }
  }

  while (queue.length > 0) {
    const { sym, path } = queue.shift()!;
    if (sym.id === self.id) {
      return emitDiag(db, self, SysML2ErrorCode.CYCLIC_SUBSETTING_REDEFINITION, [
        getEffectiveFeatureName(db, self),
        path.join(" :>> "),
      ]);
    }
    if (visited.has(sym.id)) continue;
    visited.add(sym.id);

    const nextClauses = extractSpecializationClauses(db, sym).filter((c) => c.ruleName === "OwnedRedefinition");
    for (const nc of nextClauses) {
      if (!nc.targetPath || nc.targetPath.includes(".")) continue;
      const nextTarget = resolveFeatureInScope(db, sym.parentId ?? sym.id, nc.targetPath);
      if (nextTarget) {
        queue.push({ sym: nextTarget, path: [...path, getEffectiveFeatureName(db, nextTarget)] });
      }
    }
  }

  return null;
};

// ---------------------------------------------------------------------------
// 11. validate-readonly-reassignment (4033)
// ---------------------------------------------------------------------------

export const checkReadonlyReassignment: SysML2LintFn = (db: QueryDB, self: SymbolEntry) => {
  if (!isUserWorkspaceEntry(self)) return null;
  if (self.kind !== "Usage" && !self.ruleName.endsWith("Usage")) return null;
  if (!hasFeatureValueInfo(db, self)) return null;

  const redefClauses = extractSpecializationClauses(db, self).filter((c) => c.ruleName === "OwnedRedefinition");
  if (redefClauses.length === 0) return null;

  const parentSym = self.parentId !== null ? db.symbol(self.parentId) : null;
  if (!parentSym) return null;

  for (const clause of redefClauses) {
    if (!clause.targetPath) continue;
    const inherited = findInheritedMemberOnSymbol(db, parentSym, clause.targetPath, self.id);
    const target = inherited ?? resolveFeatureInScope(db, self.parentId ?? self.id, clause.targetPath);
    if (!target || target.id === self.id || !isUserWorkspaceEntry(target)) continue;

    const isTargetReadonly = isTruthyMeta(target, "isReadOnly") || hasHeaderKeyword(db, target, "readonly");
    if (isTargetReadonly && hasFeatureValueInfo(db, target)) {
      return emitDiag(db, self, SysML2ErrorCode.READONLY_FEATURE_REASSIGNMENT, [
        getEffectiveFeatureName(db, self),
        getEffectiveFeatureName(db, target),
      ]);
    }
  }

  return null;
};

// ---------------------------------------------------------------------------
// Standalone Normative Validation Runner
// ---------------------------------------------------------------------------

/**
 * Runs all 11 OMG SysML v2 / KerML normative validation checks across every user symbol in `db`.
 */
export function runNormativeValidationChecks(db: QueryDB): LintResult[] {
  const checks: readonly SysML2LintFn[] = [
    checkFeatureValueOverriding,
    checkEvaluatedMultiplicityBounds,
    checkConstructorArguments,
    checkElementFilterEvaluability,
    checkBodyContextLegality,
    checkRedefinitionMultiplicityNarrowing,
    checkFlowItemTypeConformance,
    checkSpecializationKindCompatibility,
    checkConjugationTarget,
    checkCyclicSubsettingRedefinition,
    checkReadonlyReassignment,
  ];

  // Filter allEntries() once, skipping stdlib and non-SysML entries before dispatching checks.
  const userEntries: SymbolEntry[] = [];
  for (const entry of db.allEntries()) {
    if (!isUserWorkspaceEntry(entry)) continue;
    if (entry.kind === "Reference" || entry.kind === "Specialization") continue;
    userEntries.push(entry);
  }

  const results: LintResult[] = [];
  const seen = new Set<string>();

  for (const entry of userEntries) {
    for (const fn of checks) {
      const res = fn(db, entry);
      if (!res) continue;
      const items = Array.isArray(res) ? res : [res];
      for (const diag of items) {
        const key = `${diag.code ?? ""}:${diag.startOffset ?? ""}:${diag.endOffset ?? ""}:${diag.message}`;
        if (seen.has(key)) continue;
        seen.add(key);
        results.push(diag);
      }
    }
  }

  return results;
}

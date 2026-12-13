// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  DAEBuilder,
  inferArenaExprVarType,
  varTypeName,
  type DaeDiagnostic,
  type SymbolEntry,
  type SymbolId,
} from "@modelscript/runtime";
import type { SyntaxNode } from "../../../../../src-gen/bindings.js";
import { BUILTIN_FUNCTIONS } from "../../../../builtins.js";
import { ModelicaErrorCode } from "../../../../errors.js";
import { isScopeEncapsulated } from "../../../../queries.js";
import { getFlatteningState } from "../../../support/state.js";
import type { ComponentInstanceData, LoweringContext } from "../../../types.js";
import { stripLeadingDots } from "../../cst-utils.js";
import {
  getSymbolQualifiedName,
  hasMatchingInnerFunction,
  isOuterFunctionSymbol,
  SCALAR_VECTORIZABLE_FUNCTIONS,
} from "../../functions.js";
import { asDaeExt, asFlattenerExt, extractExternalBuiltinCall, findLastItem, getModArgs } from "../helpers.js";
import type { EffectiveModLike, LowererDaeExt, NameResolver } from "../types.js";
import { getClauseOrCallDiagRange } from "./diag-range.js";

export type FunctionResolutionResult =
  { handledExprId: number } | { handledExprId?: undefined; fnName: string; fnDae: DAEBuilder | undefined };

/**
 * Resolves a user-defined function, record constructor, or `ExternalObject` constructor,
 * handles redeclarations and scope lookups, flattens the target function DAE if needed,
 * and emits `CALLED_FUNCTION_PARTIAL` / `CLASS_NOT_FOUND` diagnostics on errors.
 */
export function resolveAndFlattenFunctionCall(
  node: SyntaxNode,
  initialFnName: string,
  cleanFnName: string,
  argExprIds: number[],
  dae: DAEBuilder,
  ctx: LoweringContext,
): FunctionResolutionResult {
  const { prefix = "", db, flattener } = ctx;
  let fnName = initialFnName;
  const hadLeadingDot = typeof fnName === "string" && fnName.startsWith(".");

  const hasParentRedecl = Boolean(
    asDaeExt(dae)?.specializedPrefix ||
    flattener?.currentParentMods?.specializedPkgPrefix ||
    getModArgs(flattener?.currentParentMods)?.some(
      (a) =>
        !a.isBreak &&
        Boolean(a.isRedeclaration || a.isRedeclare || a.redeclaredTypeSpecifier) &&
        (a.name === cleanFnName ||
          a.name === cleanFnName.split(".")[0] ||
          (!cleanFnName.includes(".") && (a.name === cleanFnName || Boolean(prefix && dae.classKind !== "function")))),
    ),
  );

  let matchingFnSym: SymbolEntry | null = null;
  const isBuiltinOp =
    !cleanFnName.includes(".") &&
    (SCALAR_VECTORIZABLE_FUNCTIONS.has(cleanFnName) || BUILTIN_FUNCTIONS.has(cleanFnName));
  let fnDae =
    isBuiltinOp || hasParentRedecl || (fnName.startsWith(".") && !cleanFnName.includes("."))
      ? undefined
      : (dae.getFunction(fnName) ?? (cleanFnName ? dae.getFunction(cleanFnName) : undefined));
  if (
    !fnDae &&
    !isBuiltinOp &&
    !hasParentRedecl &&
    cleanFnName &&
    !cleanFnName.includes(".") &&
    !fnName.startsWith(".")
  ) {
    fnDae = dae.getFunction(cleanFnName);
  }
  if (dae.classKind === "function" && getFlatteningState(dae).functionParameterNames?.has(cleanFnName)) {
    return { handledExprId: dae.addCallExpr(cleanFnName, argExprIds) };
  }
  if (fnName.startsWith(".")) {
    fnName = cleanFnName;
  }
  const fnDaeAlias = fnDae ? asDaeExt(fnDae).aliasTo : undefined;
  if (fnDae && fnDaeAlias) {
    fnName = fnDaeAlias;
    fnDae = undefined;
  }
  if (fnDae && fnDae.externalDecl && fnDae.externalDecl.includes('"builtin"')) {
    const extCall = extractExternalBuiltinCall(fnDae.externalDecl);
    fnName = extCall ? extCall.fnName : fnDae.name.split(".").pop()!;
    fnDae = undefined;
  }
  if (fnDae && flattener && db) {
    const currentScope = flattener.currentClassId ?? flattener.currentRootClassId;
    const resolved = currentScope
      ? db.query<(n: string) => SymbolEntry | null>("resolveName", currentScope)?.(cleanFnName)
      : null;
    if (resolved && (flattener.isExternalObject?.(resolved.id) || flattener.isRecordSym?.(resolved))) {
      fnDae = undefined;
    } else if (fnDae) {
      asDaeExt(fnDae).wasCalled = true;
      const fnDaeSymId = asDaeExt(fnDae).symId;
      if (fnDaeSymId) flattener.calledFunctionSymIds?.add(fnDaeSymId);
    }
  }
  if (
    !fnDae &&
    flattener &&
    db &&
    cleanFnName &&
    cleanFnName !== "String" &&
    cleanFnName !== "Real" &&
    cleanFnName !== "Integer" &&
    cleanFnName !== "Boolean" &&
    cleanFnName !== "print"
  ) {
    const parts = cleanFnName.split(".");
    const fnBase = parts[parts.length - 1]!;
    let specializedQualifiedName: string | null = null;
    let aliasCloneFnName: string | null = null;
    let enclosingScopeId: SymbolId | undefined = undefined;
    let componentInstancePrefix: string | undefined = asDaeExt(dae)?.componentPrefix;
    let componentSpecializedPrefix: string | undefined = asDaeExt(dae)?.specializedPrefix;
    let redeclModifiers: ReturnType<typeof getModArgs> | undefined;

    // 1. Check if parentMods redeclared this function (e.g. RedeclareFunction1.mo)
    const currentParentMods = flattener?.currentParentMods;
    const redeclArg = findLastItem(
      getModArgs(currentParentMods),
      (a) =>
        !a.isBreak &&
        (a.name === cleanFnName || (parts.length === 1 && a.name === parts[0])) &&
        Boolean(a.isRedeclaration || a.isRedeclare || a.redeclaredTypeSpecifier),
    );
    if (redeclArg?.redeclaredTypeSpecifier) {
      const rawRedeclSpec = stripLeadingDots(String(redeclArg.redeclaredTypeSpecifier));
      const ownerScopeId = redeclArg.ownerClassId ?? currentParentMods?.ownerClassId ?? flattener?.currentClassId;
      const evalScopeId = redeclArg.evaluationScopeId ?? ownerScopeId;
      const redeclTarget =
        (evalScopeId
          ? db.query<(n: string) => SymbolEntry | null>("resolveName", evalScopeId)?.(rawRedeclSpec)
          : null) ??
        (ownerScopeId && ownerScopeId !== evalScopeId
          ? db.query<(n: string) => SymbolEntry | null>("resolveName", ownerScopeId)?.(rawRedeclSpec)
          : null) ??
        (flattener?.currentClassId
          ? db.query<(n: string) => SymbolEntry | null>("resolveName", flattener.currentClassId)?.(rawRedeclSpec)
          : null) ??
        (flattener?.currentRootClassId
          ? db.query<(n: string) => SymbolEntry | null>("resolveName", flattener.currentRootClassId)?.(rawRedeclSpec)
          : null) ??
        db
          .byName(rawRedeclSpec.split(".").pop()!)
          .find((e) => (e.kind === "Class" || e.kind === "Function") && flattener.isFunctionSym?.(e));
      if (redeclTarget) {
        matchingFnSym = redeclTarget;
        if (redeclArg.nestedArgs?.length) {
          redeclModifiers = redeclArg.nestedArgs;
        }
        const ownerClassSym = ownerScopeId ? db.symbol(ownerScopeId) : null;
        const ownerName = ownerClassSym?.name ?? "";
        if (dae.classKind === "function") {
          const daeRest =
            componentSpecializedPrefix && dae.name.startsWith(`${componentSpecializedPrefix}.`)
              ? dae.name.slice(componentSpecializedPrefix.length + 1)
              : "";
          if (componentSpecializedPrefix && daeRest.includes(".") && asDaeExt(dae).isShortFunc) {
            specializedQualifiedName = `${componentSpecializedPrefix}.${redeclArg.name}`;
            if (ownerName) {
              aliasCloneFnName = `${componentSpecializedPrefix}.${ownerName}.${redeclArg.name}`;
            }
          } else {
            specializedQualifiedName = `${dae.name}.${redeclArg.name}`;
            if (componentSpecializedPrefix && asDaeExt(dae).shortBaseFuncName) {
              aliasCloneFnName = `${componentSpecializedPrefix}.${asDaeExt(dae).shortBaseFuncName}.${redeclArg.name}`;
            }
          }
          enclosingScopeId = asDaeExt(dae).enclosingScopeId ?? ownerScopeId;
        } else if (prefix && dae.name) {
          const rootQual = flattener?.currentRootClassId
            ? getSymbolQualifiedName(db, flattener.currentRootClassId)
            : dae.name;
          specializedQualifiedName = `${rootQual || dae.name}.${prefix}.${redeclArg.name}`;
          enclosingScopeId = ownerScopeId;
        } else if (ownerName) {
          specializedQualifiedName = `${ownerName}.${redeclArg.name}`;
          enclosingScopeId = ownerScopeId;
        }
      }
    }

    // 2. Check if cleanFnName is a qualified call on a package/class or component (e.g. B.usePart, n1.f)
    if (!matchingFnSym && parts.length > 1) {
      const prefixStr = parts.slice(0, -1).join(".");
      const fnBaseName = parts[parts.length - 1]!;
      const currentScope = flattener?.currentClassId ?? flattener?.currentRootClassId;
      const aliasPrefixSym =
        currentScope && parts.length === 2
          ? (db
              .childrenOf(currentScope)
              .find((c) => c.name === parts[0] && (c.kind === "Class" || c.kind === "Package")) ?? null)
          : null;
      let prefixSym = currentScope
        ? db.query<(n: string) => SymbolEntry | null>("resolveName", currentScope)?.(prefixStr)
        : null;
      if (!prefixSym) {
        const candidates = db.byName(parts[0]!).filter((e) => e.kind === "Class" || e.kind === "Package");
        for (const cand of candidates) {
          let cur: SymbolEntry | null = cand;
          for (let pIdx = 1; pIdx < parts.length - 1 && cur; pIdx++) {
            cur = db.query<(n: string) => SymbolEntry | null>("resolveName", cur.id)?.(parts[pIdx]!) ?? null;
          }
          if (cur) {
            const leafFn = db.query<(n: string) => SymbolEntry | null>("resolveName", cur.id)?.(fnBaseName) ?? null;
            if (leafFn && (leafFn.kind === "Class" || leafFn.kind === "Function")) {
              prefixSym = cur;
              break;
            }
            if (!prefixSym) prefixSym = cur;
          }
        }
      }
      if (prefixSym) {
        if (prefixSym.kind === "Component") {
          const compClassId =
            db.query<SymbolId | null>("classInstance", prefixSym.id) ??
            (() => {
              const ci = db.query<ComponentInstanceData>("componentInstance", prefixSym.id);
              const tSpec = ci?.typeSpecifier;
              return tSpec
                ? (((currentScope ?? prefixSym.parentId)
                    ? db.query<NameResolver | null>("resolveName", (currentScope ?? prefixSym.parentId)!)?.(tSpec)?.id
                    : null) ??
                    db.byName(tSpec.split(".").pop()!).find((e) => e.kind === "Class")?.id ??
                    null)
                : null;
            })();
          if (compClassId) {
            const memberFn = db.query<(n: string) => SymbolEntry | null>("resolveName", compClassId)?.(fnBaseName);
            if (
              memberFn &&
              (memberFn.kind === "Class" || memberFn.kind === "Function") &&
              flattener.isFunctionSym?.(memberFn)
            ) {
              matchingFnSym = memberFn;
              const classQual = getSymbolQualifiedName(db, compClassId);
              const compPrefix = prefix ? `${prefix}.${prefixStr}` : prefixStr;
              const compMod = db.query<EffectiveModLike | null>("effectiveModification", prefixSym.id);
              const hasCompMod = Boolean(compMod?.args && compMod.args.length > 0);
              const specPrefix = hasCompMod ? `${classQual}$${compPrefix.replaceAll(".", "$")}` : classQual;
              specializedQualifiedName = `${specPrefix}.${fnBaseName}`;
              enclosingScopeId = compClassId;
              componentInstancePrefix = compPrefix;
              componentSpecializedPrefix = hasCompMod ? specPrefix : undefined;
            }
          }
        } else {
          const effectivePrefixSym = aliasPrefixSym ?? prefixSym;
          const outerPkgRedeclCandidate = findLastItem(
            getModArgs(currentParentMods),
            (a) =>
              !a.isBreak &&
              a.name === prefixStr &&
              Boolean((a.isRedeclaration || a.isRedeclare || a.redeclaredTypeSpecifier) && a.redeclaredTypeSpecifier),
          );
          let preResolvedRedeclPkgSym: SymbolEntry | null = null;
          if (outerPkgRedeclCandidate?.redeclaredTypeSpecifier) {
            const pkgSpec = stripLeadingDots(String(outerPkgRedeclCandidate.redeclaredTypeSpecifier));
            let pkgScopeId =
              outerPkgRedeclCandidate.evaluationScopeId ??
              outerPkgRedeclCandidate.ownerClassId ??
              currentScope ??
              flattener?.currentRootClassId;
            if (pkgScopeId && db.symbol(pkgScopeId)?.kind === "Component") {
              pkgScopeId = db.symbol(pkgScopeId)?.parentId ?? flattener?.currentRootClassId;
            }
            preResolvedRedeclPkgSym =
              (pkgScopeId
                ? pkgSpec.includes(".")
                  ? db.query<(n: string) => SymbolEntry | null>("resolveName", pkgScopeId)?.(pkgSpec)
                  : db.query<(n: string) => SymbolEntry | null>("resolveSimpleName", pkgScopeId)?.(pkgSpec)
                : null) ??
              (flattener?.currentRootClassId
                ? pkgSpec.includes(".")
                  ? db.query<(n: string) => SymbolEntry | null>("resolveName", flattener.currentRootClassId)?.(pkgSpec)
                  : db.query<(n: string) => SymbolEntry | null>(
                      "resolveSimpleName",
                      flattener.currentRootClassId,
                    )?.(pkgSpec)
                : null) ??
              db.byName(pkgSpec.split(".").pop()!).find((e) => e.kind === "Class" || e.kind === "Package") ??
              null;
          }
          const memberFn =
            db.query<(n: string) => SymbolEntry | null>("resolveName", prefixSym.id)?.(fnBaseName) ??
            (preResolvedRedeclPkgSym
              ? db.query<(n: string) => SymbolEntry | null>("resolveName", preResolvedRedeclPkgSym.id)?.(fnBaseName)
              : null);
          if (
            memberFn &&
            (memberFn.kind === "Class" || memberFn.kind === "Function") &&
            (flattener.isFunctionSym?.(memberFn) ||
              flattener.isExternalObject?.(memberFn.id) ||
              flattener.isRecordSym?.(memberFn))
          ) {
            const prefixMod =
              db.query<EffectiveModLike | null>("effectiveModification", effectivePrefixSym.id) ??
              db.query<EffectiveModLike | null>("effectiveModification", prefixSym.id);
            const prefixRedeclArg = prefixMod?.args?.find(
              (a) => !a.isBreak && a.name === fnBaseName && (a.isRedeclaration || a.redeclaredTypeSpecifier),
            );
            const intermediateFnName = prefixRedeclArg?.redeclaredTypeSpecifier ?? memberFn.name;
            const pkgRedeclArg = findLastItem(
              getModArgs(currentParentMods),
              (a) =>
                !a.isBreak &&
                (a.name === intermediateFnName || a.name === memberFn.name) &&
                Boolean(a.isRedeclaration || a.isRedeclare || a.redeclaredTypeSpecifier),
            );
            const outerPkgRedeclArg = !pkgRedeclArg ? outerPkgRedeclCandidate : null;
            const redeclaredPkgSym: SymbolEntry | null = outerPkgRedeclArg ? preResolvedRedeclPkgSym : null;
            const targetSpec = pkgRedeclArg?.redeclaredTypeSpecifier ?? prefixRedeclArg?.redeclaredTypeSpecifier;
            let lookupScopeId =
              pkgRedeclArg?.evaluationScopeId ??
              effectivePrefixSym.parentId ??
              prefixSym.parentId ??
              flattener?.currentRootClassId;
            if (lookupScopeId && db.symbol(lookupScopeId)?.kind === "Component") {
              lookupScopeId = db.symbol(lookupScopeId)?.parentId ?? flattener?.currentRootClassId;
            }
            const pkgRedeclTarget = targetSpec
              ? ((lookupScopeId
                  ? targetSpec.includes(".")
                    ? db.query<(n: string) => SymbolEntry | null>("resolveName", lookupScopeId)?.(targetSpec)
                    : db.query<(n: string) => SymbolEntry | null>("resolveSimpleName", lookupScopeId)?.(targetSpec)
                  : null) ??
                (flattener?.currentRootClassId
                  ? targetSpec.includes(".")
                    ? db.query<(n: string) => SymbolEntry | null>(
                        "resolveName",
                        flattener.currentRootClassId,
                      )?.(targetSpec)
                    : db.query<(n: string) => SymbolEntry | null>(
                        "resolveSimpleName",
                        flattener.currentRootClassId,
                      )?.(targetSpec)
                  : null) ??
                db
                  .byName(targetSpec.split(".").pop()!)
                  .find((e) => (e.kind === "Class" || e.kind === "Function") && flattener.isFunctionSym?.(e)))
              : redeclaredPkgSym
                ? db.query<(n: string) => SymbolEntry | null>("resolveName", redeclaredPkgSym.id)?.(fnBaseName)
                : null;
            if (pkgRedeclTarget) {
              matchingFnSym = pkgRedeclTarget;
              const compConcreteClassId =
                currentParentMods?.currentClassId ?? currentParentMods?.ownerClassId ?? currentScope;
              const ownerQual =
                redeclaredPkgSym && compConcreteClassId && db.symbol(compConcreteClassId)?.kind === "Class"
                  ? getSymbolQualifiedName(db, compConcreteClassId)
                  : effectivePrefixSym.parentId
                    ? getSymbolQualifiedName(db, effectivePrefixSym.parentId)
                    : getSymbolQualifiedName(db, effectivePrefixSym.id);
              const rootQual = flattener.currentRootClassId
                ? getSymbolQualifiedName(db, flattener.currentRootClassId)
                : ownerQual;
              const specPkgPrefix =
                prefix && (pkgRedeclArg || outerPkgRedeclArg)
                  ? dae.extensionMetadata?.["isOldFrontend"]
                    ? `${ownerQual}$${prefix.replaceAll(".", "$")}.${prefixStr}`
                    : `${rootQual}.${prefix}.${prefixStr}`
                  : `${ownerQual}.${prefixStr}`;
              specializedQualifiedName = `${specPkgPrefix}.${fnBaseName}`;
              enclosingScopeId = redeclaredPkgSym?.id ?? pkgRedeclTarget.parentId ?? undefined;
              if (redeclaredPkgSym && prefix) {
                componentSpecializedPrefix = specPkgPrefix;
              }
            } else {
              matchingFnSym = memberFn;
              const prefixQual = getSymbolQualifiedName(db, effectivePrefixSym.id);
              specializedQualifiedName = `${prefixQual}.${fnBaseName}`;
              enclosingScopeId = effectivePrefixSym.id;
              componentInstancePrefix = undefined;
              componentSpecializedPrefix = undefined;
            }
          }
        }
      }
    }

    // 3. Check if cleanFnName is an unqualified call in the current enclosing scope (e.g. part(a) inside B.usePart)
    if (!matchingFnSym && parts.length === 1) {
      // 3a. First check the enclosing scope for inherited functions (redeclare function extends).
      // When flattening an inherited function (e.g., usePart from A in B's scope),
      // the enclosing scope (B) may have redeclared sibling functions that should
      // take priority over the ones inherited from the original parent (A).
      const fnEncScope = flattener?.currentFunctionEnclosingScope ?? null;
      if (fnEncScope) {
        const encScopeFn = db.query<(n: string) => SymbolEntry | null>("resolveName", fnEncScope)?.(cleanFnName);
        if (
          encScopeFn &&
          (encScopeFn.kind === "Class" || encScopeFn.kind === "Function") &&
          (flattener.isFunctionSym?.(encScopeFn) || flattener.isRecordSym?.(encScopeFn))
        ) {
          const encScopeQual = componentSpecializedPrefix ?? getSymbolQualifiedName(db, fnEncScope);
          if (!(SCALAR_VECTORIZABLE_FUNCTIONS.has(cleanFnName) && encScopeQual.includes("ComplexMath"))) {
            matchingFnSym = encScopeFn;
            const encScopeSym = db.symbol(fnEncScope);
            if (encScopeSym && (encScopeSym.kind === "Class" || encScopeSym.kind === "Package")) {
              specializedQualifiedName = `${encScopeQual}.${cleanFnName}`;
              enclosingScopeId = fnEncScope;
            }
          }
        }
      }

      if (!matchingFnSym && currentParentMods?.packageScopeId && currentParentMods?.specializedPkgPrefix) {
        const pkgFn =
          db.query<(n: string) => SymbolEntry | null>(
            "resolveSimpleName",
            currentParentMods.packageScopeId,
          )?.(cleanFnName) ??
          db.query<(n: string) => SymbolEntry | null>("resolveName", currentParentMods.packageScopeId)?.(cleanFnName);
        if (
          pkgFn &&
          (pkgFn.kind === "Class" || pkgFn.kind === "Function") &&
          (flattener.isFunctionSym?.(pkgFn) || flattener.isRecordSym?.(pkgFn))
        ) {
          matchingFnSym = pkgFn;
          componentSpecializedPrefix = currentParentMods.specializedPkgPrefix;
          componentInstancePrefix =
            typeof currentParentMods["specializedPkgInstPrefix"] === "string"
              ? currentParentMods["specializedPkgInstPrefix"]
              : undefined;
          specializedQualifiedName = `${currentParentMods.specializedPkgPrefix}.${cleanFnName}`;
          enclosingScopeId = currentParentMods.packageScopeId;
        }
      }

      // 3b. Fallback: check the current scope (function or class being flattened)
      if (!matchingFnSym) {
        const currentScope = flattener?.currentClassId ?? flattener?.currentFlatteningFunctionId;
        if (currentScope) {
          const inScopeFn = db.query<(n: string) => SymbolEntry | null>("resolveName", currentScope)?.(cleanFnName);
          if (inScopeFn && inScopeFn.kind === "Component") {
            const compCi = db.query<ComponentInstanceData>("componentInstance", inScopeFn.id);
            const tSpec = compCi?.typeSpecifier;
            const targetSym = tSpec
              ? (db.query<NameResolver | null>("resolveName", currentScope)?.(tSpec) ??
                db
                  .byName(tSpec.split(".").pop()!)
                  .find((e) => (e.kind === "Class" || e.kind === "Function") && flattener.isFunctionSym?.(e)))
              : null;
            if (targetSym && flattener.isFunctionSym?.(targetSym)) {
              return { handledExprId: dae.addCallExpr(cleanFnName, argExprIds) };
            }
          }
          if (
            inScopeFn &&
            (inScopeFn.kind === "Class" || inScopeFn.kind === "Function") &&
            (flattener.isFunctionSym?.(inScopeFn) || flattener.isRecordSym?.(inScopeFn))
          ) {
            const inScopeQual = getSymbolQualifiedName(db, inScopeFn.id);
            if (!(SCALAR_VECTORIZABLE_FUNCTIONS.has(cleanFnName) && inScopeQual.includes("ComplexMath"))) {
              matchingFnSym = inScopeFn;
            }
            const rawScopeId = flattener?.currentClassId;
            let qualScopeId = rawScopeId;
            if (qualScopeId) {
              const scopeSym = db.symbol(qualScopeId);
              if (scopeSym && flattener.isFunctionSym?.(scopeSym)) {
                qualScopeId = scopeSym.parentId ?? qualScopeId;
              }
            }
            if (qualScopeId) {
              const scopeSym = db.symbol(qualScopeId);
              if (scopeSym && (scopeSym.kind === "Class" || scopeSym.kind === "Package")) {
                const isClassAncestor = (
                  ancestorId: SymbolId,
                  descendantId: SymbolId,
                  visited = new Set<SymbolId>(),
                ): boolean => {
                  if (ancestorId === descendantId) return true;
                  if (visited.has(descendantId)) return false;
                  visited.add(descendantId);
                  const extendsChildren = db.childrenOf(descendantId).filter((c) => c.kind === "Extends");
                  for (const ext of extendsChildren) {
                    const baseClass = db.query<SymbolEntry | null>("resolvedBaseClass", ext.id);
                    const baseTargets = baseClass ? [baseClass] : db.byName(ext.name);
                    for (const target of baseTargets) {
                      if (target.id === ancestorId || isClassAncestor(ancestorId, target.id, visited)) {
                        return true;
                      }
                    }
                  }
                  return false;
                };

                const isLocalToCurrentFn = Boolean(
                  rawScopeId && rawScopeId !== qualScopeId && inScopeFn.parentId === rawScopeId,
                );
                const isDirectChild = inScopeFn.parentId === qualScopeId || isLocalToCurrentFn;
                const isInherited =
                  inScopeFn.parentId != null &&
                  (isClassAncestor(inScopeFn.parentId, qualScopeId) ||
                    Boolean(
                      rawScopeId && rawScopeId !== qualScopeId && isClassAncestor(inScopeFn.parentId, rawScopeId),
                    ));
                if (isDirectChild || isInherited) {
                  const isOldFeFn = Boolean(
                    dae.extensionMetadata?.["isOldFrontend"] ||
                    flattener?.isOldFrontend ||
                    flattener?.currentRootDae?.extensionMetadata?.["isOldFrontend"],
                  );
                  if (!componentSpecializedPrefix && prefix && dae.classKind !== "function") {
                    if (!isOldFeFn && flattener?.currentRootClassId) {
                      const rootQual = getSymbolQualifiedName(db, flattener.currentRootClassId);
                      if (rootQual) {
                        componentSpecializedPrefix = `${rootQual}.${prefix}`;
                        componentInstancePrefix = prefix;
                      }
                    } else if (
                      getModArgs(currentParentMods)?.some(
                        (a) => !a.isBreak && Boolean(a.isRedeclaration || a.isRedeclare || a.redeclaredTypeSpecifier),
                      )
                    ) {
                      const baseQual = getSymbolQualifiedName(db, qualScopeId);
                      componentSpecializedPrefix = `${baseQual}$${prefix.replaceAll(".", "$")}`;
                      componentInstancePrefix = prefix;
                    }
                  } else if (
                    dae.classKind === "function" &&
                    isLocalToCurrentFn &&
                    asDaeExt(dae)?.enclosingScopeId &&
                    qualScopeId !== asDaeExt(dae).enclosingScopeId
                  ) {
                    componentSpecializedPrefix = undefined;
                    componentInstancePrefix = undefined;
                  }
                  let scopeQual = componentSpecializedPrefix ?? getSymbolQualifiedName(db, qualScopeId);
                  if (!componentSpecializedPrefix && !prefix && dae.classKind !== "package" && dae.name.includes(".")) {
                    const encPkgName = dae.name.split(".").slice(0, -1).join(".");
                    const encPkgShort = encPkgName.split(".").pop()!;
                    const encPkgSym = db
                      .byName(encPkgShort)
                      .find(
                        (s) =>
                          (s.kind === "Package" || s.kind === "Class") &&
                          getSymbolQualifiedName(db, s.id) === encPkgName,
                      );
                    if (encPkgSym) {
                      const resolvedInPkg =
                        db.query<(n: string) => SymbolEntry | null>("resolveSimpleName", encPkgSym.id)?.(cleanFnName) ??
                        db.query<(n: string) => SymbolEntry | null>("resolveName", encPkgSym.id)?.(cleanFnName);
                      if (resolvedInPkg) {
                        scopeQual = encPkgName;
                        matchingFnSym = resolvedInPkg;
                      }
                    }
                  }
                  specializedQualifiedName = `${scopeQual}.${cleanFnName}`;
                  enclosingScopeId = qualScopeId;
                }
              }
            }
          }
        }
      }
    }

    // 4. Fallback to existing search
    const isEncapsulatedScope = flattener?.currentClassId ? isScopeEncapsulated(db, flattener.currentClassId) : false;
    if (!matchingFnSym && (!isEncapsulatedScope || hadLeadingDot)) {
      const candidates = db.byName(fnBase).filter((e) => {
        if (e.kind !== "Class") return false;
        if (parts.length > 1) {
          const qual = getSymbolQualifiedName(db, e.id);
          return qual === cleanFnName || qual.endsWith("." + cleanFnName);
        }
        return parts.length === 1;
      });
      if (candidates.length > 0) {
        if (parts.length === 1) {
          matchingFnSym = SCALAR_VECTORIZABLE_FUNCTIONS.has(fnBase)
            ? null
            : (candidates.find((e) => getSymbolQualifiedName(db, e.id) === `Modelica.Math.${fnBase}`) ??
              candidates.find((e) => !getSymbolQualifiedName(db, e.id).includes("ComplexMath")) ??
              candidates[0] ??
              null);
        } else {
          matchingFnSym = candidates[0] ?? null;
        }
      }
    }

    if (matchingFnSym && flattener.isExternalObject?.(matchingFnSym.id)) {
      const qualifiedName = getSymbolQualifiedName(db, matchingFnSym.id);
      const ctorName = `${qualifiedName}.constructor`;
      flattener.usedExternalObjects?.add(matchingFnSym.id);
      return { handledExprId: dae.addCallExpr(ctorName, argExprIds) };
    }
    if (matchingFnSym && (flattener.isRecordSym?.(matchingFnSym) || flattener.isOperatorRecordSym?.(matchingFnSym))) {
      const targetCtorName =
        specializedQualifiedName && specializedQualifiedName.includes("$") ? specializedQualifiedName : undefined;
      if (!targetCtorName) {
        flattener.usedRecordSymIds?.add(matchingFnSym.id);
        if (matchingFnSym.name) flattener.usedRecordNames?.add(matchingFnSym.name);
      }
      let ctorFn = targetCtorName
        ? dae.getFunction(targetCtorName)
        : (dae.getFunction(cleanFnName) ?? dae.getFunction(fnName));
      const extFlattener = asFlattenerExt(flattener);
      if (!ctorFn && extFlattener?.generateRecordConstructorFor) {
        ctorFn =
          extFlattener.generateRecordConstructorFor(matchingFnSym, dae, flattener.currentRootClassId, targetCtorName) ??
          undefined;
      }
      if (ctorFn) {
        fnDae = ctorFn;
        fnName = targetCtorName ?? (ctorFn.name || cleanFnName);
      }
    } else if (matchingFnSym && flattener.isFunctionSym?.(matchingFnSym)) {
      const getOverloadShortSpec = (sym: SymbolEntry): SyntaxNode | null => {
        const cst = db.cstNode(sym.id) as SyntaxNode | null;
        if (!cst) return null;
        const spec =
          cst.type === "short_class_specifier"
            ? cst
            : (cst.namedChildren?.find((c) => c.type === "short_class_specifier") ??
              cst.namedChildren
                ?.find((c) => c.type === "class_specifier")
                ?.namedChildren?.find((c) => c.type === "short_class_specifier") ??
              null);
        if (spec?.children?.some((c) => c.text === "$overload")) return spec;
        return null;
      };
      if (getOverloadShortSpec(matchingFnSym)) {
        const collectedCands: SymbolEntry[] = [];
        const visitedOv = new Set<SymbolId>();
        const collectOvCands = (ovSym: SymbolEntry) => {
          if (visitedOv.has(ovSym.id)) return;
          visitedOv.add(ovSym.id);
          const ovSpec = getOverloadShortSpec(ovSym);
          if (!ovSpec) {
            collectedCands.push(ovSym);
            return;
          }
          const lookupScope = ovSym.parentId ?? enclosingScopeId;
          for (const ch of ovSpec.namedChildren ?? []) {
            if (ch.type !== "type_specifier") continue;
            const targetName = ch.text.trim();
            const resolved =
              (lookupScope != null ? db.query<NameResolver | null>("resolveName", lookupScope)?.(targetName) : null) ??
              db.byName(targetName.split(".").pop()!).find((e) => flattener.isFunctionSym?.(e)) ??
              null;
            if (resolved) collectOvCands(resolved);
          }
        };
        collectOvCands(matchingFnSym);

        const rawArgTexts: string[] = [];
        const callArgsNode = node.namedChildren?.find(
          (c) => c.type === "function_call_args" || c.type === "function_arguments",
        );
        if (callArgsNode) {
          const collectArgTexts = (cn: SyntaxNode) => {
            if (cn.type === "function_argument" || cn.type === "named_argument") {
              rawArgTexts.push(cn.text.trim());
              return;
            }
            for (const sub of cn.namedChildren ?? []) collectArgTexts(sub);
          };
          collectArgTexts(callArgsNode);
        }
        const argTypes = argExprIds.map((id) => {
          const vt = inferArenaExprVarType(dae, id);
          return vt !== null && vt !== undefined ? varTypeName(vt) : "Real";
        });

        type OvCand = {
          sym: SymbolEntry;
          sig: string;
          inputs: { name: string; type: string; defaultVal?: string | undefined }[];
        };
        const candInfos: OvCand[] = collectedCands.map((candSym) => {
          const inputs: { name: string; type: string; defaultVal?: string | undefined }[] = [];
          const outputs: { name: string; type: string }[] = [];
          for (const ch of db.childrenOf(candSym.id) ?? []) {
            if (ch.kind !== "Component") continue;
            const ci = db.query<ComponentInstanceData>("componentInstance", ch.id);
            const chCst = db.cstNode(ch.id) as SyntaxNode | null;
            let defaultVal = ci?.modification?.bindingExpression?.text?.trim();
            if (!defaultVal && chCst) {
              const eqIdx = chCst.text.indexOf("=");
              if (eqIdx >= 0)
                defaultVal = chCst.text
                  .slice(eqIdx + 1)
                  .replace(/;\s*$/, "")
                  .trim();
            }
            const tName = ci?.typeSpecifier ?? "Real";
            if (ci?.causality === "input") {
              inputs.push({ name: ch.name, type: tName, ...(defaultVal ? { defaultVal } : {}) });
            } else if (ci?.causality === "output") {
              outputs.push({ name: ch.name, type: tName });
            }
          }
          const qName = getSymbolQualifiedName(db, candSym.id);
          const inStr = inputs.map((p) => `${p.type} ${p.name}${p.defaultVal ? ` = ${p.defaultVal}` : ""}`).join(", ");
          const outStr =
            outputs.length === 0
              ? "()"
              : outputs.length === 1
                ? outputs[0]!.type
                : `(${outputs.map((o) => o.type).join(", ")})`;
          return { sym: candSym, sig: `${qName}(${inStr}) => ${outStr}`, inputs };
        });

        const exactMatches: OvCand[] = [];
        const convertedMatches: OvCand[] = [];
        for (const c of candInfos) {
          if (argExprIds.length > c.inputs.length) continue;
          let missingRequired = false;
          for (let k = argExprIds.length; k < c.inputs.length; k++) {
            if (!c.inputs[k]!.defaultVal) {
              missingRequired = true;
              break;
            }
          }
          if (missingRequired) continue;
          let exact = true;
          let compatible = true;
          for (let k = 0; k < argExprIds.length; k++) {
            const gotT = argTypes[k]!;
            const expT = c.inputs[k]!.type;
            if (gotT === expT) continue;
            if (gotT === "Integer" && expT === "Real") {
              exact = false;
              continue;
            }
            compatible = false;
            break;
          }
          if (compatible) {
            if (exact) exactMatches.push(c);
            else convertedMatches.push(c);
          }
        }
        const bestMatches = exactMatches.length > 0 ? exactMatches : convertedMatches;
        const ovQual = getSymbolQualifiedName(db, matchingFnSym.id);
        const formattedArgs = argTypes.map((t, idx) => `/*${t}*/ ${rawArgTexts[idx] ?? ""}`).join(", ");
        if (bestMatches.length === 0) {
          const callRange = getClauseOrCallDiagRange(node, true);
          const candLines = candInfos.map((c) => `  ${c.sig}`).join("\n");
          dae.diagnostics.push({
            severity: "error",
            code: ModelicaErrorCode.NO_MATCHING_OPERATOR_FUNCTION.code,
            message: `No matching function found for ${ovQual}(${formattedArgs}).\nCandidates are:\n${candLines}`,
            range: callRange,
          });
          return { handledExprId: -1 };
        }
        if (bestMatches.length > 1) {
          const callRange = getClauseOrCallDiagRange(node, true);
          const candLines = bestMatches
            .slice()
            .reverse()
            .map((c) => `  ${c.sig}`)
            .join("\n");
          dae.diagnostics.push({
            severity: "error",
            code: ModelicaErrorCode.AMBIGUOUS_OPERATOR_OVERLOAD.code,
            message: `Ambiguous matching functions found for ${ovQual}(${formattedArgs}).\nCandidates are:\n${candLines}`,
            range: callRange,
          });
          return { handledExprId: -1 };
        }
        matchingFnSym = bestMatches[0]!.sym;
        fnName = matchingFnSym.name;
        specializedQualifiedName = getSymbolQualifiedName(db, matchingFnSym.id);
      }
      const isOuterFn = isOuterFunctionSymbol(db, matchingFnSym);
      const hasInnerMatch = isOuterFn && hasMatchingInnerFunction(db, flattener, matchingFnSym.name ?? fnName);
      if (flattener.isClassPartial?.(matchingFnSym.id) && !(isOuterFn && hasInnerMatch)) {
        const callRange = getClauseOrCallDiagRange(node, true);
        dae.diagnostics.push({
          severity: "error",
          code: ModelicaErrorCode.CALLED_FUNCTION_PARTIAL.code,
          message: ModelicaErrorCode.CALLED_FUNCTION_PARTIAL.message(matchingFnSym.name || fnName),
          range: callRange,
        });
        return { handledExprId: -1 };
      }
      if (flattener.invalidInterfaceFunctionIds?.has(matchingFnSym.id)) {
        const scopeName = (flattener.currentRootClassId ? db.symbol(flattener.currentRootClassId)?.name : "") ?? "";
        const callRange = getClauseOrCallDiagRange(node, false);
        if (dae.extensionMetadata?.["isOldFrontend"]) {
          dae.diagnostics.push({
            severity: "error",
            code: ModelicaErrorCode.CLASS_NOT_FOUND.code,
            message: ModelicaErrorCode.CLASS_NOT_FOUND.message(cleanFnName, scopeName),
            range: callRange,
          });
        }
        const emitFnName =
          flattener.options?.omcCompatibility && !dae.extensionMetadata?.["isOldFrontend"]
            ? (specializedQualifiedName ?? getSymbolQualifiedName(db, matchingFnSym.id))
            : fnName;
        return { handledExprId: dae.addCallExpr(emitFnName, argExprIds) };
      }
      if (!specializedQualifiedName && parts.length === 1 && matchingFnSym) {
        const encPkgName =
          flattener?.currentParentMods?.specializedPkgPrefix ??
          (dae.classKind !== "package" && dae.name.includes(".") ? dae.name.split(".").slice(0, -1).join(".") : null);
        if (encPkgName) {
          const encPkgShort = encPkgName.split(".").pop()!;
          const encPkgSym = db
            .byName(encPkgShort)
            .find(
              (s) => (s.kind === "Package" || s.kind === "Class") && getSymbolQualifiedName(db, s.id) === encPkgName,
            );
          if (encPkgSym) {
            const resolvedInPkg =
              db.query<(n: string) => SymbolEntry | null>("resolveSimpleName", encPkgSym.id)?.(cleanFnName) ??
              db.query<(n: string) => SymbolEntry | null>("resolveName", encPkgSym.id)?.(cleanFnName);
            if (resolvedInPkg && (flattener.isFunctionSym?.(resolvedInPkg) || flattener.isRecordSym?.(resolvedInPkg))) {
              matchingFnSym = resolvedInPkg;
              specializedQualifiedName = `${encPkgName}.${cleanFnName}`;
            }
          }
        }
      }
      const qualifiedFnName = specializedQualifiedName ?? getSymbolQualifiedName(db, matchingFnSym.id);
      flattener.calledFunctionSymIds?.add(matchingFnSym.id);
      const isRecursiveCall = Boolean(flattener.activeFlatteningFunctionIds?.has(matchingFnSym.id));
      const prevCompPrefix = asFlattenerExt(flattener)!.currentFunctionComponentPrefix;
      const prevSpecPrefix = asFlattenerExt(flattener)!.currentFunctionSpecializedPrefix;
      asFlattenerExt(flattener)!.currentFunctionComponentPrefix = componentInstancePrefix;
      asFlattenerExt(flattener)!.currentFunctionSpecializedPrefix = componentSpecializedPrefix;
      let fn: DAEBuilder;
      try {
        fn = isRecursiveCall
          ? (dae.getFunction(qualifiedFnName) ?? dae.getFunction(cleanFnName) ?? dae.getFunction(fnName) ?? dae)
          : (flattener.flattenFunction?.(
              matchingFnSym.id,
              qualifiedFnName,
              redeclModifiers?.length ? (redeclModifiers as unknown[]) : undefined,
              dae,
              enclosingScopeId,
            ) ?? dae);
      } finally {
        asFlattenerExt(flattener)!.currentFunctionComponentPrefix = prevCompPrefix;
        asFlattenerExt(flattener)!.currentFunctionSpecializedPrefix = prevSpecPrefix;
      }
      if (isRecursiveCall) {
        asDaeExt(fn).isRecursive = true;
      }
      asDaeExt(fn).symId = matchingFnSym.id;
      if (fn.diagnostics.some((d) => d.severity === "error")) {
        for (const d of fn.diagnostics) {
          (d as DaeDiagnostic & { fromFunction?: boolean }).fromFunction = true;
          if (!dae.diagnostics.some((existing) => existing.message === d.message)) {
            dae.diagnostics.push(d);
          }
        }
        const isInPartialParent = Boolean(matchingFnSym.parentId && flattener.isClassPartial?.(matchingFnSym.parentId));
        if (!isInPartialParent) {
          flattener.failedFunctionIds?.add(matchingFnSym.id);
        }
        const hasInterfaceError = fn.diagnostics.some(
          (d) =>
            d.severity === "error" &&
            d.code !== ModelicaErrorCode.EXTERNAL_WITH_ALGORITHM.code &&
            d.code !== ModelicaErrorCode.CYCLIC_FUNCTION_COMPONENTS.code &&
            !d.message.includes("looking for a function or record"),
        );
        if (hasInterfaceError) {
          if (!isInPartialParent) {
            flattener.invalidInterfaceFunctionIds?.add(matchingFnSym.id);
          }
          const scopeName = (flattener.currentRootClassId ? db.symbol(flattener.currentRootClassId)?.name : "") ?? "";
          const callRange = getClauseOrCallDiagRange(node, false);
          if (dae.extensionMetadata?.["isOldFrontend"]) {
            dae.diagnostics.push({
              severity: "error",
              code: ModelicaErrorCode.CLASS_NOT_FOUND.code,
              message: ModelicaErrorCode.CLASS_NOT_FOUND.message(cleanFnName, scopeName),
              range: callRange,
            });
          }
        }
        const emitFnName =
          flattener.options?.omcCompatibility && !dae.extensionMetadata?.["isOldFrontend"]
            ? (specializedQualifiedName ?? getSymbolQualifiedName(db, matchingFnSym.id))
            : fnName;
        return { handledExprId: dae.addCallExpr(emitFnName, argExprIds) };
      }
      const fnAlias = asDaeExt(fn).aliasTo;
      if (fnAlias) {
        fnName = fnAlias;
        fnDae = undefined;
      } else {
        const isBuiltinExt = Boolean(fn.externalDecl && fn.externalDecl.includes('"builtin"'));
        if (!isBuiltinExt) {
          dae.addFunction(qualifiedFnName, fn);
          if (!specializedQualifiedName) {
            dae.addFunction(cleanFnName, fn);
            dae.addFunction(fnName, fn);
            if (
              parts.length === 1 &&
              fnBase &&
              !SCALAR_VECTORIZABLE_FUNCTIONS.has(fnBase) &&
              !BUILTIN_FUNCTIONS.has(fnBase)
            ) {
              dae.addFunction(fnBase, fn);
            }
          }
          let rootDae: LowererDaeExt = asDaeExt(flattener?.currentRootDae ?? dae);
          while (rootDae.parentDae) rootDae = rootDae.parentDae;
          rootDae.addFunction(qualifiedFnName, fn);
          if (aliasCloneFnName && !rootDae.functions.has(aliasCloneFnName)) {
            const aliasFn = fn.clone();
            aliasFn.name = aliasCloneFnName;
            asDaeExt(aliasFn).wasCalled = true;
            dae.addFunction(aliasCloneFnName, aliasFn);
            rootDae.addFunction(aliasCloneFnName, aliasFn);
          }
          if (fn.functions && fn.functions.size > 0) {
            for (const [nestedName, nestedFn] of fn.functions.entries()) {
              rootDae.addFunction(nestedName, nestedFn);
            }
          }
          fnDae = fn;
          fnName = qualifiedFnName;
        } else {
          const extCall = extractExternalBuiltinCall(fn.externalDecl!);
          fnName = extCall ? extCall.fnName : fnBase || fn.name.split(".").pop()!;
          fnDae = undefined;
        }
      }
      if (qualifiedFnName.startsWith("Modelica.Math.")) {
        const mathBase = qualifiedFnName.slice("Modelica.Math.".length);
        if (
          mathBase === "sin" ||
          mathBase === "cos" ||
          mathBase === "tan" ||
          mathBase === "asin" ||
          mathBase === "acos" ||
          mathBase === "atan" ||
          mathBase === "atan2" ||
          mathBase === "sinh" ||
          mathBase === "cosh" ||
          mathBase === "tanh" ||
          mathBase === "exp" ||
          mathBase === "log" ||
          mathBase === "log10" ||
          mathBase === "sqrt"
        ) {
          fnName = mathBase;
          fnDae = undefined;
        }
      }
    } else if (!matchingFnSym) {
      const isBuiltin =
        SCALAR_VECTORIZABLE_FUNCTIONS.has(cleanFnName) ||
        (!cleanFnName.includes(".") && SCALAR_VECTORIZABLE_FUNCTIONS.has(fnBase)) ||
        BUILTIN_FUNCTIONS.has(cleanFnName) ||
        (!cleanFnName.includes(".") && BUILTIN_FUNCTIONS.has(fnBase)) ||
        cleanFnName === "size" ||
        cleanFnName === "ndims" ||
        cleanFnName === "min" ||
        cleanFnName === "max" ||
        cleanFnName === "sum" ||
        cleanFnName === "product" ||
        cleanFnName === "cross" ||
        cleanFnName === "skew" ||
        cleanFnName === "array" ||
        cleanFnName === "zeros" ||
        cleanFnName === "ones" ||
        cleanFnName === "fill" ||
        cleanFnName === "identity" ||
        cleanFnName === "diagonal" ||
        cleanFnName === "linspace" ||
        cleanFnName === "transpose" ||
        cleanFnName === "symmetric" ||
        cleanFnName === "cat" ||
        cleanFnName === "inStream" ||
        cleanFnName === "actualStream" ||
        cleanFnName === "spatialDistribution" ||
        cleanFnName === "cardinality" ||
        cleanFnName === "homotopy" ||
        cleanFnName === "semiLinear" ||
        cleanFnName === "delay" ||
        cleanFnName === "smooth" ||
        cleanFnName === "sample" ||
        cleanFnName === "reinit" ||
        cleanFnName === "assert" ||
        cleanFnName === "terminate" ||
        cleanFnName === "initial" ||
        cleanFnName === "terminal" ||
        cleanFnName === "div" ||
        cleanFnName === "mod" ||
        cleanFnName === "rem" ||
        cleanFnName === "String" ||
        cleanFnName === "Real" ||
        cleanFnName === "Integer" ||
        cleanFnName === "Boolean";
      if (!isBuiltin) {
        if (cleanFnName === "connect") {
          let cur: SyntaxNode | null = node;
          while (cur) {
            if (cur.type === "algorithm_section" || cur.type === "ERROR" || cur.hasError) {
              return { handledExprId: -1 };
            }
            cur = cur.parent;
          }
        }
        const scopeId = flattener.currentFlatteningFunctionId ?? flattener.currentRootClassId;
        const scopeName = (scopeId ? db.symbol(scopeId)?.name : "") ?? "";
        const callRange = getClauseOrCallDiagRange(node, false);
        const curScopeForComp = flattener.currentClassId ?? scopeId;
        if (parts.length === 1 && curScopeForComp && !dae.extensionMetadata?.["isOldFrontend"]) {
          const compSym =
            db.query<(n: string) => SymbolEntry | null>("resolveSimpleName", curScopeForComp)?.(cleanFnName) ??
            db.query<(n: string) => SymbolEntry | null>("resolveName", curScopeForComp)?.(cleanFnName);
          if (compSym && compSym.kind === "Component") {
            dae.diagnostics.push({
              severity: "error",
              code: ModelicaErrorCode.EXPECTED_FUNCTION_FOUND_COMPONENT.code,
              message: ModelicaErrorCode.EXPECTED_FUNCTION_FOUND_COMPONENT.message(cleanFnName),
              range: callRange,
            });
            return { handledExprId: -1 };
          }
        }
        dae.diagnostics.push({
          severity: "error",
          code: ModelicaErrorCode.CLASS_NOT_FOUND.code,
          message: ModelicaErrorCode.CLASS_NOT_FOUND.message(cleanFnName, scopeName),
          range: callRange,
        });
        return { handledExprId: -1 };
      }
    }
  }

  return { fnName, fnDae };
}

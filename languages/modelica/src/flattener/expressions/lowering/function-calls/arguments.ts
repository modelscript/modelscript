// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder, type SymbolEntry, type SymbolId } from "@modelscript/runtime";
import type { SyntaxNode } from "../../../../../src-gen/bindings.js";
import { ModelicaErrorCode } from "../../../../errors.js";
import { getElementDiagRange } from "../../../support/range-utils.js";
import { getFlatteningState } from "../../../support/state.js";
import type { ComponentInstanceData, LoweringContext } from "../../../types.js";
import { cstContainsNodeType, extractBindingExprFromDeclCst, stripLeadingDots } from "../../cst-utils.js";
import { ensureCstRealConstantsResolved } from "../../eval.js";
import {
  getSymbolQualifiedName,
  hasMatchingInnerFunction,
  isOuterFunctionSymbol,
  SCALAR_VECTORIZABLE_FUNCTIONS,
} from "../../functions.js";
import { asDaeExt, findLastItem, getDaeExtMeta, getModArgs } from "../helpers.js";
import type { LowerExprFn, NameResolver } from "../types.js";
import { findEnclosingStmtOrEqNode, getClauseOrCallDiagRange } from "./diag-range.js";

export interface CollectedCallArgs {
  argExprIds: number[];
  argNodes: SyntaxNode[];
  namedArgs: Map<string, number>;
}

/**
 * Lowers positional, named, and partial function arguments for a function call node,
 * preserving `isInsidePrevious` and `isInsideClock` flattening state flags.
 */
export function collectFunctionCallArgs(
  argsNode: SyntaxNode | null | undefined,
  fnName: string,
  dae: DAEBuilder,
  ctx: LoweringContext,
  lowerExpr: LowerExprFn,
): CollectedCallArgs {
  const { prefix = "", substitutions, imports, db, flattener } = ctx;
  const argExprIds: number[] = [];
  const argNodes: SyntaxNode[] = [];
  const namedArgs = new Map<string, number>();

  if (!argsNode) {
    return { argExprIds, argNodes, namedArgs };
  }

  const noArrayExpandForArgs =
    typeof fnName === "string" &&
    (fnName.startsWith("Connections.") ||
      fnName === "equalityConstraint" ||
      fnName.endsWith(".equalityConstraint") ||
      ((fnName === "Modelica.Math.Vectors.interpolate" ||
        fnName === "Vectors.interpolate" ||
        fnName === "interpolate") &&
        Boolean(flattener?.options?.omcCompatibility) &&
        !getDaeExtMeta(dae)?.["isOldFrontend"]) ||
      ((fnName === "min" || fnName === "max") &&
        Boolean(flattener?.options?.omcCompatibility) &&
        !getDaeExtMeta(dae)?.["scalarizeMinMax"] &&
        !flattener?.options?.scalarizeMinMax));

  const lowerPartialFuncNode = (pfNode: SyntaxNode): number => {
    const typeSpecNode = pfNode.children?.find((c) => c.type === "type_specifier") ?? pfNode.child(1);
    const passedFnName = typeSpecNode?.text?.trim() ?? "";
    const callingScope = flattener?.currentClassId ?? flattener?.currentRootClassId;
    const argFnSym =
      db && passedFnName
        ? callingScope
          ? (db.query<NameResolver | null>("resolveName", callingScope)?.(passedFnName) ??
            db
              .byName(passedFnName.split(".").pop()!)
              .find((e) => (e.kind === "Class" || e.kind === "Function") && flattener?.isFunctionSym?.(e)))
          : db
              .byName(passedFnName.split(".").pop()!)
              .find((e) => (e.kind === "Class" || e.kind === "Function") && flattener?.isFunctionSym?.(e))
        : null;
    const qualFnName = argFnSym && db ? getSymbolQualifiedName(db, argFnSym.id) : passedFnName;
    if (argFnSym && flattener?.flattenFunction && !dae.getFunction(qualFnName)) {
      const fnDae = flattener.flattenFunction(argFnSym.id, qualFnName, undefined, dae);
      if (fnDae) asDaeExt(fnDae).wasCalled = true;
    } else if (dae.getFunction(qualFnName)) {
      asDaeExt(dae.getFunction(qualFnName)!).wasCalled = true;
    }
    const boundArgIds: number[] = [];
    const walkNamed = (cn: SyntaxNode | null | undefined) => {
      if (!cn) return;
      if (cn.type === "named_argument") {
        let valChild = cn.child(2) ?? cn.child(1);
        if (valChild && valChild.type === "function_argument" && valChild.childCount === 1) {
          valChild = valChild.child(0);
        }
        if (valChild) {
          const bId = lowerExpr(
            valChild,
            dae,
            prefix,
            substitutions,
            imports,
            db,
            flattener,
            false,
            noArrayExpandForArgs,
          );
          if (bId >= 0) boundArgIds.push(bId);
        }
        return;
      }
      for (let k = 0; k < (cn.childCount ?? 0); k++) {
        walkNamed(cn.child(k));
      }
    };
    walkNamed(pfNode);
    return dae.addPartialFuncExpr(qualFnName, boundArgIds);
  };

  const collectArgs = (n: SyntaxNode | null | undefined) => {
    if (!n) return;
    if (n.type === "named_argument") {
      const propName = n.child(0)?.text?.trim();
      let exprChild = n.child(2) ?? n.child(1);
      if (exprChild && exprChild.type === "function_argument" && exprChild.childCount === 1) {
        exprChild = exprChild.child(0);
      }
      if (propName && exprChild) {
        let exprId = -1;
        if (exprChild.type === "function_partial_application") {
          exprId = lowerPartialFuncNode(exprChild);
        } else {
          exprId = lowerExpr(
            exprChild,
            dae,
            prefix,
            substitutions,
            imports,
            db,
            flattener,
            false,
            noArrayExpandForArgs,
          );
        }
        namedArgs.set(propName, exprId);
        argNodes.push(exprChild);
        return;
      }
    }
    if (n.type === "function_partial_application") {
      argNodes.push(n);
      argExprIds.push(lowerPartialFuncNode(n));
      return;
    }
    if (n.type === "function_argument") {
      const firstChild = n.child(0);
      if (firstChild && firstChild.type === "function_partial_application") {
        argNodes.push(firstChild);
        argExprIds.push(lowerPartialFuncNode(firstChild));
        return;
      }
    }
    if (n.type === "expression") {
      argNodes.push(n);
      argExprIds.push(lowerExpr(n, dae, prefix, substitutions, imports, db, flattener, false, noArrayExpandForArgs));
      return;
    }
    for (let i = 0; i < n.childCount; i++) {
      collectArgs(n.child(i));
    }
  };

  const state = getFlatteningState(dae);
  const prevInsidePrevious = state.isInsidePrevious;
  const prevInsideClock = state.isInsideClock;
  if (fnName === "previous") {
    state.isInsidePrevious = true;
  }
  if (fnName === "Clock") {
    state.isInsideClock = true;
  }
  if (db) {
    ensureCstRealConstantsResolved(argsNode, db, flattener?.currentClassId, flattener?.currentRootClassId);
  }
  try {
    collectArgs(argsNode);
  } finally {
    state.isInsidePrevious = prevInsidePrevious;
    state.isInsideClock = prevInsideClock;
  }

  return { argExprIds, argNodes, namedArgs };
}

/**
 * Validates call-site constraints prior to builtin dispatch:
 * - No array subscripts directly on the function reference
 * - No explicit `.constructor` / `.destructor` calls on `ExternalObject`
 * - Partial / failed / invalid-interface checks on resolved function symbols
 * - Higher-order function parameter signature compatibility and `ExternalObject` argument matching
 *
 * Returns `-1` when an error diagnostic was emitted and lowering should abort, or `null` to continue.
 */
export function validatePreBuiltinCall(
  node: SyntaxNode,
  cleanFnName: string,
  argNodes: SyntaxNode[],
  dae: DAEBuilder,
  ctx: LoweringContext,
): number | null {
  const { db, flattener } = ctx;

  if (cstContainsNodeType(node.child(0), "array_subscripts")) {
    const callText = node.child(0)?.text?.trim() ?? cleanFnName;
    const diagRange = getElementDiagRange(findEnclosingStmtOrEqNode(node));
    dae.diagnostics.push({
      severity: "error",
      code: ModelicaErrorCode.FUNCTION_CALL_CONTAINS_SUBSCRIPTS.code,
      message: ModelicaErrorCode.FUNCTION_CALL_CONTAINS_SUBSCRIPTS.message(callText),
      range: diagRange,
    });
    return -1;
  }

  if (db && (cleanFnName.endsWith(".constructor") || cleanFnName.endsWith(".destructor"))) {
    const parts = cleanFnName.split(".");
    parts.pop(); // remove constructor / destructor
    const parentName = parts.join(".");
    const parentSym = flattener?.currentClassId
      ? (db.query<NameResolver | null>("resolveName", flattener.currentClassId)?.(parentName) ??
        db.byName(parts[parts.length - 1]!).find((e) => e.kind === "Class"))
      : db.byName(parts[parts.length - 1]!).find((e) => e.kind === "Class");
    if (parentSym) {
      const extendsExtObj = db
        .childrenOf(parentSym.id)
        ?.some((c) => c.kind === "Extends" && c.name === "ExternalObject");
      if (extendsExtObj) {
        const scopeName = flattener?.currentClassId ? (db.symbol(flattener.currentClassId)?.name ?? "") : "";
        const callRange = getClauseOrCallDiagRange(node, true);
        dae.diagnostics.push({
          severity: "error",
          code: ModelicaErrorCode.VARIABLE_NOT_FOUND.code,
          message: `Function ${cleanFnName} not found in scope ${scopeName}.`,
          range: callRange,
        });
        return -1;
      }
    }
  }

  if (db && flattener && cleanFnName) {
    let calledFnSym: SymbolEntry | null = null;
    const fnEncScope = flattener?.currentFunctionEnclosingScope ?? null;
    if (fnEncScope && !cleanFnName.includes(".")) {
      const encScopeFn = db.query<(n: string) => SymbolEntry | null>("resolveName", fnEncScope)?.(cleanFnName);
      if (
        encScopeFn &&
        (encScopeFn.kind === "Class" || encScopeFn.kind === "Function") &&
        flattener.isFunctionSym?.(encScopeFn)
      ) {
        calledFnSym = encScopeFn;
      }
    }
    if (!calledFnSym && flattener.currentClassId) {
      const resolver =
        db.query<NameResolver | null>("resolveName", flattener.currentClassId) ??
        db.query<NameResolver | null>("resolveSimpleName", flattener.currentClassId);
      if (resolver) calledFnSym = resolver(cleanFnName) ?? null;
    }
    if (!calledFnSym && flattener.currentRootClassId) {
      const resolver =
        db.query<NameResolver | null>("resolveName", flattener.currentRootClassId) ??
        db.query<NameResolver | null>("resolveSimpleName", flattener.currentRootClassId);
      if (resolver) calledFnSym = resolver(cleanFnName) ?? null;
    }
    if (!calledFnSym) {
      const parts = cleanFnName.split(".");
      const fnBase = parts[parts.length - 1]!;
      const candidates = db.byName(fnBase).filter((e) => {
        if (e.kind !== "Class" && e.kind !== "Function") return false;
        if (!flattener.isFunctionSym?.(e)) return false;
        if (parts.length > 1) {
          const qual = getSymbolQualifiedName(db, e.id);
          return qual === cleanFnName || qual.endsWith("." + cleanFnName);
        }
        return parts.length === 1;
      });
      if (candidates.length > 0) {
        if (parts.length === 1) {
          calledFnSym =
            candidates.find((e) => getSymbolQualifiedName(db, e.id) === `Modelica.Math.${fnBase}`) ??
            candidates.find((e) => !getSymbolQualifiedName(db, e.id).includes("ComplexMath")) ??
            (SCALAR_VECTORIZABLE_FUNCTIONS.has(fnBase) ? null : (candidates[0] ?? null));
        } else {
          calledFnSym = candidates[0] ?? null;
        }
      }
    }
    const isOuterFn = isOuterFunctionSymbol(db, calledFnSym);
    const hasInnerMatch = isOuterFn && hasMatchingInnerFunction(db, flattener, calledFnSym?.name ?? cleanFnName);
    if (calledFnSym) {
      const currentParentMods = flattener?.currentParentMods;
      const redeclArg = findLastItem(
        getModArgs(currentParentMods),
        (a) =>
          !a.isBreak &&
          (a.name === cleanFnName || a.name === cleanFnName.split(".").pop()) &&
          Boolean(a.isRedeclaration || a.isRedeclare || a.redeclaredTypeSpecifier),
      );
      if (redeclArg?.redeclaredTypeSpecifier) {
        const ownerScopeId = redeclArg.ownerClassId ?? currentParentMods?.ownerClassId ?? flattener?.currentClassId;
        const redeclTarget =
          (ownerScopeId
            ? db.query<(n: string) => SymbolEntry | null>(
                "resolveName",
                ownerScopeId,
              )?.(redeclArg.redeclaredTypeSpecifier)
            : null) ??
          (flattener?.currentClassId
            ? db.query<(n: string) => SymbolEntry | null>(
                "resolveName",
                flattener.currentClassId,
              )?.(redeclArg.redeclaredTypeSpecifier)
            : null) ??
          db
            .byName(redeclArg.redeclaredTypeSpecifier)
            .find((e) => (e.kind === "Class" || e.kind === "Function") && flattener.isFunctionSym?.(e));
        if (redeclTarget) {
          calledFnSym = redeclTarget;
        }
      } else if (cleanFnName.includes(".")) {
        const pkgPrefix = cleanFnName.split(".")[0]!;
        const fnRest = cleanFnName.split(".").slice(1).join(".");
        const pkgRedecl = findLastItem(
          getModArgs(currentParentMods),
          (a) =>
            !a.isBreak &&
            a.name === pkgPrefix &&
            Boolean((a.isRedeclaration || a.isRedeclare || a.redeclaredTypeSpecifier) && a.redeclaredTypeSpecifier),
        );
        if (pkgRedecl?.redeclaredTypeSpecifier) {
          const evalScopeId =
            pkgRedecl.evaluationScopeId ??
            pkgRedecl.ownerClassId ??
            currentParentMods?.ownerClassId ??
            flattener?.currentClassId ??
            flattener?.currentRootClassId;
          const pkgSpec = stripLeadingDots(String(pkgRedecl.redeclaredTypeSpecifier));
          const pkgTarget =
            (evalScopeId ? db.query<(n: string) => SymbolEntry | null>("resolveName", evalScopeId)?.(pkgSpec) : null) ??
            (flattener?.currentRootClassId
              ? db.query<(n: string) => SymbolEntry | null>("resolveName", flattener.currentRootClassId)?.(pkgSpec)
              : null) ??
            db.byName(pkgSpec.split(".").pop()!).find((e) => e.kind === "Class" || e.kind === "Package");
          if (pkgTarget) {
            const fnInPkg = db.query<(n: string) => SymbolEntry | null>("resolveName", pkgTarget.id)?.(fnRest);
            if (fnInPkg) {
              calledFnSym = fnInPkg;
            }
          }
        }
      }
    }
    if (calledFnSym && flattener.isClassPartial?.(calledFnSym.id) && !(isOuterFn && hasInnerMatch)) {
      const callRange = getClauseOrCallDiagRange(node, true);
      dae.diagnostics.push({
        severity: "error",
        code: ModelicaErrorCode.CALLED_FUNCTION_PARTIAL.code,
        message: ModelicaErrorCode.CALLED_FUNCTION_PARTIAL.message(calledFnSym.name || cleanFnName),
        range: callRange,
      });
      return -1;
    }

    if (calledFnSym && flattener.failedFunctionIds?.has(calledFnSym.id)) {
      if (flattener.invalidInterfaceFunctionIds?.has(calledFnSym.id)) {
        const isOldFrontend = Boolean(dae.extensionMetadata?.["isOldFrontend"] || flattener?.options?.isOldFrontend);
        if (isOldFrontend && getDaeExtMeta(dae)?.hasOldInstOption) {
          const diagRange = getElementDiagRange(findEnclosingStmtOrEqNode(node));
          const scopeName = flattener.currentClassId ? (db.symbol(flattener.currentClassId)?.name ?? "") : "";
          dae.diagnostics.push({
            severity: "error",
            code: ModelicaErrorCode.CLASS_NOT_FOUND.code,
            message: `Class ${cleanFnName} not found in scope ${scopeName} (looking for a function or record).`,
            range: diagRange,
          });
        }
      }
      return -1;
    }

    if (calledFnSym) {
      interface SpecialParamMeta {
        index: number;
        param: SymbolEntry;
        paramTarget: SymbolEntry;
        isParamFunction: boolean;
        isParamExtObj: boolean;
      }
      const dbMeta = db as unknown as { _validateSpecialParamsCache?: Map<SymbolId, SpecialParamMeta[]> };
      let specialCache = dbMeta._validateSpecialParamsCache;
      if (!specialCache) {
        specialCache = new Map();
        dbMeta._validateSpecialParamsCache = specialCache;
      }
      let specialParams = specialCache.get(calledFnSym.id);
      if (!specialParams) {
        specialParams = [];
        const fnChildren = db.childrenOf(calledFnSym.id) || [];
        let inputIdx = 0;
        for (const c of fnChildren) {
          if (c.kind !== "Component") continue;
          const ci = db.query<ComponentInstanceData>("componentInstance", c.id);
          if (ci?.causality !== "input") continue;
          const i = inputIdx++;
          const paramTypeName = ci?.typeSpecifier;
          if (
            paramTypeName &&
            paramTypeName !== "Real" &&
            paramTypeName !== "Integer" &&
            paramTypeName !== "Boolean" &&
            paramTypeName !== "String"
          ) {
            const leafType = paramTypeName.includes(".") ? paramTypeName.split(".").pop()! : paramTypeName;
            const paramTarget =
              db.query<NameResolver | null>("resolveName", calledFnSym.id)?.(paramTypeName) ??
              db
                .byName(leafType)
                .find((e) => (e.kind === "Class" || e.kind === "Function") && flattener.isFunctionSym?.(e)) ??
              db.byName(leafType).find((e) => e.kind === "Class");
            if (paramTarget) {
              const isParamFunction = Boolean(flattener.isFunctionSym?.(paramTarget));
              const isParamExtObj = Boolean(
                !isParamFunction &&
                db.childrenOf(paramTarget.id)?.some((ch) => ch.kind === "Extends" && ch.name === "ExternalObject"),
              );
              if (isParamFunction || isParamExtObj) {
                specialParams.push({ index: i, param: c, paramTarget, isParamFunction, isParamExtObj });
              }
            }
          }
        }
        specialCache.set(calledFnSym.id, specialParams);
      }

      for (const { index: i, param, paramTarget, isParamFunction, isParamExtObj } of specialParams) {
        if (i >= argNodes.length) break;
        {
          if (isParamFunction) {
            const argNode = argNodes[i];
            let passedFnName = "";
            const boundParamNames = new Set<string>();
            const boundNamedArgs: { name: string; valNode: SyntaxNode | null }[] = [];
            if (argNode?.type === "function_partial_application") {
              const typeSpecNode = argNode.children?.find((c) => c.type === "type_specifier") ?? argNode.child(1);
              passedFnName = typeSpecNode?.text?.trim() ?? "";
              const collectBoundNames = (cn: SyntaxNode | null | undefined) => {
                if (!cn) return;
                if (cn.type === "named_argument") {
                  const bName = cn.child(0)?.text?.trim();
                  const bVal = cn.child(2) ?? cn.child(1) ?? null;
                  if (bName) {
                    boundParamNames.add(bName);
                    boundNamedArgs.push({ name: bName, valNode: bVal });
                  }
                  return;
                }
                for (let k = 0; k < (cn.childCount ?? 0); k++) collectBoundNames(cn.child(k));
              };
              collectBoundNames(argNode);
            } else {
              passedFnName = argNode?.text?.trim() ?? "";
            }

            const callingScope = flattener.currentClassId ?? flattener.currentRootClassId;
            const argFnSym = callingScope
              ? (db.query<NameResolver | null>("resolveName", callingScope)?.(passedFnName) ??
                db
                  .byName(passedFnName.split(".").pop()!)
                  .find((e) => (e.kind === "Class" || e.kind === "Function") && flattener.isFunctionSym?.(e)))
              : db
                  .byName(passedFnName.split(".").pop()!)
                  .find((e) => (e.kind === "Class" || e.kind === "Function") && flattener.isFunctionSym?.(e));

            if (argFnSym && flattener.isFunctionSym?.(argFnSym)) {
              if (boundNamedArgs.length > 0) {
                const instIds = db.query<SymbolId[]>("instantiate", argFnSym.id);
                const chs =
                  instIds && instIds.length > 0
                    ? instIds.map((id) => db.symbol(id)).filter((s): s is SymbolEntry => Boolean(s))
                    : db.childrenOf(argFnSym.id) || [];
                const inputTypeMap = new Map<string, string>();
                for (const ch of chs) {
                  if (ch.kind !== "Component") continue;
                  const ci = db.query<ComponentInstanceData>("componentInstance", ch.id);
                  if (ci?.causality === "input") {
                    inputTypeMap.set(ch.name, ci.typeSpecifier ?? "Real");
                  }
                }
                const diagRange = getElementDiagRange(findEnclosingStmtOrEqNode(node));
                for (const { name: bName, valNode } of boundNamedArgs) {
                  const expT = inputTypeMap.get(bName);
                  if (!expT) {
                    dae.diagnostics.push({
                      severity: "error",
                      code: ModelicaErrorCode.FUNCTION_NO_NAMED_PARAMETER.code,
                      message: ModelicaErrorCode.FUNCTION_NO_NAMED_PARAMETER.message(passedFnName, bName),
                      range: diagRange,
                    });
                    return -1;
                  }
                  const valText = valNode?.text?.trim() ?? "";
                  let gotT: string | null = null;
                  if (valText.startsWith('"') && valText.endsWith('"')) gotT = "String";
                  else if (valText === "true" || valText === "false") gotT = "Boolean";
                  else if (/^[+-]?\d+$/.test(valText)) gotT = "Integer";
                  else if (/^[+-]?(?:\d+\.\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(valText)) gotT = "Real";
                  if (gotT && gotT !== expT && !(expT === "Real" && gotT === "Integer")) {
                    dae.diagnostics.push({
                      severity: "error",
                      code: ModelicaErrorCode.FUNCTION_ARG_TYPE_MISMATCH.code,
                      message: `Type mismatch for named argument in ${passedFnName}(${bName}=${valText}). The argument has type:\n  ${gotT}\nexpected type:\n  ${expT}`,
                      range: diagRange,
                    });
                    return -1;
                  }
                }
              }
              const getFnSig = (sym: SymbolEntry, excludeNames?: Set<string>) => {
                const instIds = db.query<SymbolId[]>("instantiate", sym.id);
                const chs =
                  instIds && instIds.length > 0
                    ? instIds.map((id) => db.symbol(id)).filter((s): s is SymbolEntry => Boolean(s))
                    : db.childrenOf(sym.id) || [];
                const inParams: {
                  name: string;
                  type: string;
                  hasDefault: boolean;
                  defaultVal?: string | undefined;
                }[] = [];
                const outParams: { name: string; type: string }[] = [];
                for (const ch of chs) {
                  if (ch.kind === "Component") {
                    if (excludeNames?.has(ch.name)) continue;
                    const ci = db.query<ComponentInstanceData>("componentInstance", ch.id);
                    const cst = db.cstNode(ch.id) as SyntaxNode | null | undefined;
                    const bindingText = extractBindingExprFromDeclCst(cst, ch.name)?.text?.trim();
                    const ciBindingText = ci?.modification?.bindingExpression?.text?.trim();
                    const resolvedDefault =
                      ciBindingText && ciBindingText !== "break"
                        ? ciBindingText
                        : bindingText && bindingText !== "break"
                          ? bindingText
                          : undefined;
                    const hasDefault = Boolean(ci?.modification?.bindingExpression || resolvedDefault !== undefined);
                    const defaultVal: string | undefined = hasDefault ? resolvedDefault : undefined;
                    const t = ci?.typeSpecifier ?? "Real";
                    if (ci?.causality === "input") {
                      inParams.push({ name: ch.name, type: t, hasDefault, defaultVal });
                    } else if (ci?.causality === "output") {
                      outParams.push({ name: ch.name, type: t });
                    }
                  }
                }
                return { inParams, outParams };
              };

              const expectedSig = getFnSig(paramTarget);
              const actualSig = getFnSig(argFnSym, boundParamNames);

              let isCompatible = true;
              if (actualSig.inParams.filter((p) => !p.hasDefault).length > expectedSig.inParams.length) {
                isCompatible = false;
              } else {
                for (let j = 0; j < expectedSig.inParams.length; j++) {
                  if (j >= actualSig.inParams.length) {
                    isCompatible = false;
                    break;
                  }
                  if (expectedSig.inParams[j]!.type !== actualSig.inParams[j]!.type) {
                    isCompatible = false;
                    break;
                  }
                }
                if (isCompatible && expectedSig.outParams.length !== actualSig.outParams.length) {
                  isCompatible = false;
                }
              }

              if (!isCompatible) {
                const diagRange = getElementDiagRange(findEnclosingStmtOrEqNode(node));
                const fnQual = getSymbolQualifiedName(db, calledFnSym.id);
                const argQual = getSymbolQualifiedName(db, argFnSym.id);
                const paramQual = getSymbolQualifiedName(db, paramTarget.id);

                const isOldFrontend = Boolean(
                  dae.extensionMetadata?.["isOldFrontend"] || flattener?.options?.isOldFrontend,
                );

                const formatInParam = (
                  p: { name: string; type: string; hasDefault: boolean; defaultVal?: string | undefined },
                  hasAlgorithm: boolean,
                ) => {
                  let tStr = p.type;
                  if (hasAlgorithm && (p.type === "Integer" || p.type === "Real" || p.type === "Boolean")) {
                    tStr = `#${p.type}`;
                  }
                  if (p.hasDefault && isOldFrontend) {
                    return `${tStr} ${p.name} := ${p.defaultVal ?? "1"}`;
                  }
                  return `${tStr} ${p.name}`;
                };

                const formatSig = (
                  sym: SymbolEntry,
                  prefixName: string,
                  sig: {
                    inParams: { name: string; type: string; hasDefault: boolean; defaultVal?: string | undefined }[];
                    outParams: { name: string; type: string }[];
                  },
                ) => {
                  const hasAlg = cstContainsNodeType(
                    db.cstNode(sym.id) as SyntaxNode | null | undefined,
                    "algorithm_section",
                  );
                  const inStr = sig.inParams.map((p) => formatInParam(p, hasAlg)).join(", ");
                  let outStr = "";
                  if (sig.outParams.length === 0) {
                    outStr = isOldFrontend ? " => #NORETCALL#" : " => ()";
                  } else {
                    const outHasAlg = hasAlg && isOldFrontend;
                    outStr =
                      " => " +
                      sig.outParams
                        .map(
                          (o) =>
                            `${outHasAlg && (o.type === "Integer" || o.type === "Real" || o.type === "Boolean") ? `#${o.type}` : o.type} ${o.name}`,
                        )
                        .join(", ");
                  }
                  return `${prefixName}<function>(${inStr})${outStr}`;
                };

                const argPrefix = argQual.includes(".") ? (argQual.startsWith(".") ? argQual : `.${argQual}`) : argQual;
                const paramPrefix = paramQual.includes(".")
                  ? paramQual.startsWith(".")
                    ? paramQual
                    : `.${paramQual}`
                  : param.name;

                const actualSigStr = formatSig(argFnSym, argPrefix, actualSig);
                const expectedSigStr = formatSig(paramTarget, paramPrefix, expectedSig);

                dae.diagnostics.push({
                  severity: "error",
                  code: ModelicaErrorCode.FUNCTION_ARG_TYPE_MISMATCH.code,
                  message: ModelicaErrorCode.FUNCTION_ARG_TYPE_MISMATCH.message(
                    `${fnQual}(${param.name}=${argQual})`,
                    String(i + 1),
                    actualSigStr,
                    expectedSigStr,
                  ),
                  range: diagRange,
                });
                return -1;
              }
            }
          }

          if (isParamExtObj) {
            const argNode = argNodes[i];
            const argText = argNode?.text?.trim() ?? "";
            const argSym = flattener.currentClassId
              ? (db.query<NameResolver | null>("resolveName", flattener.currentClassId)?.(argText) ??
                db.byName(argText).find((e) => e.kind === "Component"))
              : null;
            if (argSym) {
              const argCi = db.query<ComponentInstanceData>("componentInstance", argSym.id);
              const argTypeName = argCi?.typeSpecifier;
              const argTarget = argTypeName
                ? (db.query<NameResolver | null>("resolveName", flattener.currentClassId!)?.(argTypeName) ??
                  db.byName(argTypeName.split(".").pop()!).find((e) => e.kind === "Class"))
                : null;
              if (argTarget && argTarget.id !== paramTarget.id) {
                const diagRange = getElementDiagRange(findEnclosingStmtOrEqNode(node));
                const fnQual = getSymbolQualifiedName(db, calledFnSym.id);
                const argQual = getSymbolQualifiedName(db, argTarget.id);
                const paramQual = getSymbolQualifiedName(db, paramTarget.id);
                dae.diagnostics.push({
                  severity: "error",
                  code: ModelicaErrorCode.FUNCTION_ARG_TYPE_MISMATCH.code,
                  message: `Type mismatch for positional argument ${i + 1} in ${fnQual}(${param.name}=${argText}). The argument has type:\n  ExternalObject ${argQual}\nexpected type:\n  ExternalObject ${paramQual}`,
                  range: diagRange,
                });
                return -1;
              }
            }
          }
        }
      }
    }
  }

  return null;
}

// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Modelica Flattener - Function Call Lowering & Vectorization.
 *
 * Implements scalar function vectorization over array arguments, built-in function
 * evaluation/folding, outer/inner function resolution, and symbol naming.
 */

import { ExprKind } from "@modelscript/dsl";
import {
  Causality,
  DAEBuilder,
  evaluateArenaFunctionCall,
  StmtKind,
  VarType,
  type ArenaValue,
  type QueryDB,
  type SymbolEntry,
  type SymbolId,
} from "@modelscript/runtime";
import { isInnerQuery, isOuterQuery } from "../../queries.js";
import { getFlatteningState } from "../support/state.js";
import type { ComponentModArgData, FlattenerCstNode, FlattenerHostLike } from "../types.js";
import { getArrayCtorElements } from "./binary-ops.js";
import { copyExprBetweenDaes } from "./cst-utils.js";
import {
  addArenaValueAsExpr,
  castToRealExpr,
  evalDaeExpr,
  exprContainsNameRef,
  getExprDims,
  isRealExpr,
} from "./eval.js";

type SymbolWithFqn = SymbolEntry & { _fqn?: string };
type EquationExprNode = FlattenerCstNode & { isTerminal?: boolean | undefined };
type FunctionDaeMeta = DAEBuilder & {
  wasCalled?: boolean;
  wasInlined?: boolean;
  isExplicitImpure?: boolean;
  isBeingFlattened?: boolean;
  isRecursive?: boolean;
  symId?: SymbolId;
  isEarlyInline?: boolean;
  specializedPrefix?: string;
};
type FlattenerHostExt = FlattenerHostLike & {
  currentFunctionSpecializedPrefix?: string;
};
type NameResolverFn = (name: string) => SymbolEntry | null | undefined;
type ModArgExt = ComponentModArgData & { isRedeclaration?: boolean };

export const SCALAR_VECTORIZABLE_FUNCTIONS = new Map<
  string,
  { arity: number; fold?: ((...args: number[]) => number | null) | undefined }
>([
  ["sin", { arity: 1, fold: Math.sin }],
  ["cos", { arity: 1, fold: Math.cos }],
  ["tan", { arity: 1, fold: Math.tan }],
  ["asin", { arity: 1, fold: Math.asin }],
  ["acos", { arity: 1, fold: Math.acos }],
  ["atan", { arity: 1, fold: Math.atan }],
  ["atan2", { arity: 2, fold: Math.atan2 }],
  ["sinh", { arity: 1, fold: Math.sinh }],
  ["cosh", { arity: 1, fold: Math.cosh }],
  ["tanh", { arity: 1, fold: Math.tanh }],
  ["exp", { arity: 1, fold: Math.exp }],
  ["log", { arity: 1, fold: Math.log }],
  ["log10", { arity: 1, fold: Math.log10 }],
  ["sqrt", { arity: 1, fold: Math.sqrt }],
  ["abs", { arity: 1, fold: Math.abs }],
  ["sign", { arity: 1, fold: Math.sign }],
  ["floor", { arity: 1, fold: Math.floor }],
  ["ceil", { arity: 1, fold: Math.ceil }],
  ["div", { arity: 2, fold: (a, b) => (b !== 0 ? Math.trunc(a / b) : null) }],
  ["rem", { arity: 2, fold: (a, b) => (b !== 0 ? a - Math.trunc(a / b) * b : null) }],
  ["mod", { arity: 2, fold: (a, b) => (b !== 0 ? a - Math.floor(a / b) * b : null) }],
]);

export function getSymbolQualifiedName(db: QueryDB, symId: SymbolId): string {
  const sym = db.symbol(symId);
  if (!sym) return "";
  const cached = (sym as SymbolWithFqn)._fqn;
  if (cached !== undefined) return cached;
  const parts: string[] = [];
  let curr: SymbolEntry | null | undefined = sym;
  while (curr) {
    if (curr.kind !== "Extends") {
      parts.unshift(curr.name);
    }
    curr = curr.parentId !== null ? db.symbol(curr.parentId) : null;
  }
  const fqn = parts.join(".");
  (sym as SymbolWithFqn)._fqn = fqn;
  return fqn;
}

export function isEquationExpr(c: EquationExprNode | null | undefined): boolean {
  if (!c) return false;
  const t = c.type;
  if (t === "=" || t === '"="' || t === "comment" || t === "description" || t === ";" || t === '";"') {
    return false;
  }
  return (
    t === "expression" ||
    t === "Expression" ||
    t === "lhs_expression" ||
    t === "LhsExpression" ||
    t === "component_reference" ||
    t === "primary" ||
    t === "output_expression_list" ||
    !c.isTerminal
  );
}

export function isOuterFunctionSymbol(db: QueryDB | null | undefined, sym: SymbolEntry | null | undefined): boolean {
  if (!sym || !db) return false;
  if (db.query?.("isOuter", sym.id) || isOuterQuery(db, sym)) return true;
  if (sym.parentId) {
    const parentSym = db.symbol ? db.symbol(sym.parentId) : null;
    if (parentSym && (db.query?.("isOuter", parentSym.id) || isOuterQuery(db, parentSym))) return true;
  }
  return false;
}

export function hasMatchingInnerFunction(
  db: QueryDB | null | undefined,
  flattener: FlattenerHostLike | null | undefined,
  name: string,
): boolean {
  if (!db || !name) return false;
  const shortName = name.includes(".") ? name.split(".").pop()! : name;
  const candidates = db.byName(shortName);
  if (!candidates) return false;
  return candidates.some((c) => {
    if (c.kind !== "Class" && c.kind !== "Function") return false;
    const hasInner = db.query?.("isInner", c.id) || isInnerQuery(db, c);
    if (!hasInner) return false;
    return !flattener?.isClassPartial?.(c.id);
  });
}

export function vectorizeFunctionCall(
  fnName: string,
  argExprIds: number[],
  dae: DAEBuilder,
  flattener?: FlattenerHostLike | null,
  db?: QueryDB | null,
  resolvedFnDae?: DAEBuilder,
): number | null {
  if (
    fnName === "subSample" ||
    fnName === "superSample" ||
    fnName === "sample" ||
    fnName === "noClock" ||
    fnName === "interval" ||
    fnName === "Integer" ||
    fnName === "Real" ||
    fnName === "Boolean" ||
    fnName === "String" ||
    fnName === "sum" ||
    fnName === "product" ||
    fnName === "min" ||
    fnName === "max" ||
    fnName === "fill" ||
    fnName === "zeros" ||
    fnName === "ones" ||
    fnName === "identity" ||
    fnName === "diagonal" ||
    fnName === "linspace" ||
    fnName === "cat"
  ) {
    return null;
  }
  const scalarBuiltin = SCALAR_VECTORIZABLE_FUNCTIONS.get(fnName);
  let isScalarFn = Boolean(scalarBuiltin);
  let fnDae: FunctionDaeMeta | undefined = resolvedFnDae as FunctionDaeMeta | undefined;
  let pendingSym: SymbolEntry | null = null;
  let pendingQualifiedFnName = "";
  let pendingFnBase = "";
  if (!isScalarFn) {
    const hasArrayArg = argExprIds.some((aid) => (getExprDims(aid, dae, db ?? undefined)?.length ?? 0) > 0);
    if (!hasArrayArg) return null;
    if (!fnDae) fnDae = dae.getFunction(fnName) as FunctionDaeMeta | undefined;
    if (!fnDae && flattener && db) {
      const parts = fnName.split(".");
      const fnBase = parts[parts.length - 1]!;
      let sym: SymbolEntry | null = null;
      let enclosingScopeId: SymbolId | undefined = undefined;
      const currentScopeId =
        flattener.currentClassId ?? getFlatteningState(dae).currentClassId ?? flattener.currentRootClassId;
      let resolvedLookupName = fnName;
      if (parts.length > 1 && flattener.currentImports?.has(parts[0]!)) {
        resolvedLookupName = [flattener.currentImports.get(parts[0]!)!, ...parts.slice(1)].join(".");
      }
      if (
        (dae as FunctionDaeMeta)?.specializedPrefix ||
        flattener.currentParentMods?.specializedPkgPrefix ||
        (flattener as FlattenerHostExt)?.currentFunctionSpecializedPrefix
      ) {
        return null;
      }
      if (parts.length > 1) {
        const hasPkgRedecl = flattener.currentParentMods?.args?.some(
          (a) => !a.isBreak && a.name === parts[0] && ((a as ModArgExt).isRedeclaration || a.redeclaredTypeSpecifier),
        );
        if (hasPkgRedecl) {
          return null;
        }
      }
      if (currentScopeId && parts.length > 1) {
        const prefixStr = parts.slice(0, -1).join(".");
        const prefixSym = db.query<NameResolverFn | null | undefined>("resolveName", currentScopeId)?.(prefixStr);
        if (prefixSym && (prefixSym.kind === "Class" || prefixSym.kind === "Package")) {
          enclosingScopeId = prefixSym.id;
        }
      }
      if (currentScopeId) {
        const resolver = resolvedLookupName.includes(".")
          ? db.query<NameResolverFn | null | undefined>("resolveName", currentScopeId)
          : db.query<NameResolverFn | null | undefined>("resolveSimpleName", currentScopeId);
        const resSym = resolver?.(resolvedLookupName) ?? (resolvedLookupName !== fnName ? resolver?.(fnName) : null);
        if (
          resSym &&
          (resSym.kind === "Function" || flattener.isFunctionSym?.(resSym)) &&
          !flattener.isExternalObject?.(resSym.id) &&
          !flattener.isRecordSym?.(resSym)
        ) {
          sym = resSym;
        }
      }
      if (!sym && resolvedLookupName.includes(".")) {
        sym =
          db
            .byName(fnBase)
            .find(
              (e) =>
                (e.kind === "Class" || e.kind === "Function") &&
                flattener.isFunctionSym?.(e) &&
                !flattener.isExternalObject?.(e.id) &&
                !flattener.isRecordSym?.(e) &&
                getSymbolQualifiedName(db, e.id).endsWith(resolvedLookupName),
            ) ?? null;
      }
      if (!sym) {
        sym =
          db
            .byName(fnBase)
            .find(
              (e) =>
                (e.kind === "Class" || e.kind === "Function") &&
                flattener.isFunctionSym?.(e) &&
                !flattener.isExternalObject?.(e.id) &&
                !flattener.isRecordSym?.(e),
            ) ?? null;
      }
      if (sym && (flattener.failedFunctionIds?.has(sym.id) || flattener.isClassPartial?.(sym.id))) {
        return null;
      }
      if (sym && flattener.flattenFunction) {
        const qualifiedFnName = enclosingScopeId
          ? `${getSymbolQualifiedName(db, enclosingScopeId)}.${fnBase}`
          : getSymbolQualifiedName(db, sym.id);
        fnDae = flattener.flattenFunction(
          sym.id,
          qualifiedFnName,
          undefined,
          undefined,
          enclosingScopeId,
        ) as FunctionDaeMeta;
        if (fnDae && !fnDae.diagnostics.some((d: { severity?: string }) => d.severity === "error")) {
          pendingSym = sym;
          pendingQualifiedFnName = qualifiedFnName;
          pendingFnBase = parts.length === 1 ? fnBase : "";
        } else {
          fnDae = undefined;
        }
      }
    }
  }

  let inputShapes: number[][] = [];
  let allScalarInputs = true;
  if (scalarBuiltin) {
    isScalarFn = true;
    inputShapes = argExprIds.map(() => []);
  } else if (fnDae) {
    const inputMap = new Map<string, number[]>();
    for (let i = 0; i < fnDae.varCount; i++) {
      if (fnDae.getVarCausality(i) === Causality.Input) {
        const vName = fnDae.getVarName(i);
        const isRecordField = vName.includes(".");
        const firstPart = vName.split(".")[0]!;
        const bracketIdx = firstPart.indexOf("[");
        const baseName = bracketIdx >= 0 ? firstPart.slice(0, bracketIdx) : firstPart;
        const shape = isRecordField ? [] : (fnDae.getVarShape(i) ?? []);
        if (shape.length > 0) {
          inputMap.set(baseName, shape);
          allScalarInputs = false;
        } else if (bracketIdx >= 0 && firstPart.endsWith("]")) {
          const idxNums = firstPart
            .slice(bracketIdx + 1, -1)
            .split(",")
            .map((s) => Number(s.trim()));
          const prev = inputMap.get(baseName) ?? [];
          const next = [...prev];
          for (let d = 0; d < idxNums.length; d++) {
            const val = idxNums[d]!;
            if (!isNaN(val)) {
              next[d] = Math.max(next[d] ?? 0, val);
            }
          }
          inputMap.set(baseName, next);
          allScalarInputs = false;
        } else if (!inputMap.has(baseName)) {
          inputMap.set(baseName, []);
        }
      }
    }
    inputShapes = [...inputMap.values()];
  } else if (
    fnName === "backSample" ||
    fnName === "shiftSample" ||
    fnName === "hold" ||
    fnName === "subSample" ||
    fnName === "superSample"
  ) {
    isScalarFn = true;
    inputShapes = argExprIds.map(() => []);
  } else {
    return null;
  }

  if (!isScalarFn && inputShapes.length !== argExprIds.length) {
    return null;
  }

  const dbOpt = db ?? undefined;
  const extraDimsPerArg: number[] = [];
  for (let i = 0; i < argExprIds.length; i++) {
    const expShape = inputShapes[i] ?? [];
    const actDims = getExprDims(argExprIds[i]!, dae, dbOpt) ?? [];
    const extra = actDims.length - expShape.length;
    if (extra < 0) return null;
    if (extra > 0) {
      const innerDims = actDims.slice(extra);
      const match = innerDims.every((d, idx) => expShape[idx] === -1 || expShape[idx] === d);
      if (!match) return null;
    }
    extraDimsPerArg.push(extra);
  }

  const argsWithExtraIndices: number[] = [];
  for (let i = 0; i < extraDimsPerArg.length; i++) {
    if (extraDimsPerArg[i]! > 0) {
      argsWithExtraIndices.push(i);
    }
  }

  if (argsWithExtraIndices.length === 0) return null;
  if (!allScalarInputs && argsWithExtraIndices.length > 1) return null;

  let arrLen = -1;
  let targetIdx = -1;
  if (allScalarInputs) {
    for (const idx of argsWithExtraIndices) {
      const id = argExprIds[idx]!;
      let len = -1;
      if (dae.getExprKind(id) === ExprKind.ArrayCtor) {
        len = dae.getExprData1(id);
      } else {
        const dims = getExprDims(id, dae, dbOpt);
        if (dims && dims.length > 0 && dims[0]! > 0) {
          len = dims[0]!;
        }
      }
      if (len > 0) {
        if (arrLen === -1) arrLen = len;
        else if (arrLen !== len) return null;
      }
    }
  } else {
    targetIdx = argsWithExtraIndices[0]!;
    const id = argExprIds[targetIdx]!;
    if (dae.getExprKind(id) === ExprKind.ArrayCtor) {
      arrLen = dae.getExprData1(id);
    } else {
      const dims = getExprDims(id, dae, dbOpt);
      if (dims && dims.length > 0 && dims[0]! > 0) {
        arrLen = dims[0]!;
      } else {
        return null;
      }
    }
  }
  if (arrLen < 0) {
    if (argsWithExtraIndices.length === 1 && isScalarFn) {
      const targetArgId = argExprIds[argsWithExtraIndices[0]!]!;
      const targetName =
        dae.getExprKind(targetArgId) === ExprKind.Name ? dae.interner.resolve(dae.getExprData1(targetArgId)) : "";
      const state = getFlatteningState(dae);
      if (!state.tmpVarMap) state.tmpVarMap = new Map<string, string>();
      let tmpVarName = state.tmpVarMap.get(targetName);
      if (!tmpVarName) {
        const tmpVarNum = state.tmpVarCounter !== undefined ? ++state.tmpVarCounter : (state.tmpVarCounter = 0);
        tmpVarName = `$tmpVar${tmpVarNum}`;
        state.tmpVarMap.set(targetName, tmpVarName);
      }
      const callArgs = argExprIds.map((aid, idx) =>
        idx === argsWithExtraIndices[0] ? dae.addNameExpr(tmpVarName) : aid,
      );
      const scalarCall = dae.addCallExpr(fnName, callArgs);
      return dae.addComprehensionExpr("array", scalarCall, [{ name: tmpVarName, rangeId: targetArgId }]);
    }
    return null;
  }

  if (pendingSym && fnDae) {
    flattener?.calledFunctionSymIds?.add(pendingSym.id);
    dae.addFunction(pendingQualifiedFnName, fnDae);
    dae.addFunction(fnName, fnDae);
    if (pendingFnBase) dae.addFunction(pendingFnBase, fnDae);
    if (fnDae.functions && fnDae.functions.size > 0) {
      for (const [nestedName, nestedFn] of fnDae.functions.entries()) {
        dae.addFunction(nestedName, nestedFn);
      }
    }
  }

  const elemResults: number[] = [];
  for (let i = 0; i < arrLen; i++) {
    const subArgs: number[] = [];
    for (let j = 0; j < argExprIds.length; j++) {
      const argId = argExprIds[j]!;
      if (allScalarInputs) {
        if (extraDimsPerArg[j]! > 0) {
          if (dae.getExprKind(argId) === ExprKind.ArrayCtor) {
            const elems = getArrayCtorElements(argId, dae);
            subArgs.push(elems[i] ?? argId);
          } else {
            subArgs.push(dae.addSubscriptExpr(argId, [dae.addIntLiteral(i + 1)]));
          }
        } else {
          subArgs.push(argId);
        }
      } else {
        if (j === targetIdx) {
          if (dae.getExprKind(argId) === ExprKind.ArrayCtor) {
            const elems = getArrayCtorElements(argId, dae);
            subArgs.push(elems[i] ?? argId);
          } else {
            subArgs.push(dae.addSubscriptExpr(argId, [dae.addIntLiteral(i + 1)]));
          }
        } else {
          subArgs.push(argId);
        }
      }
    }

    let subHasExtra = false;
    for (let p = 0; p < subArgs.length; p++) {
      const expLen = inputShapes[p]?.length ?? 0;
      const actLen = (getExprDims(subArgs[p]!, dae, dbOpt) ?? []).length;
      if (actLen > expLen) {
        subHasExtra = true;
        break;
      }
    }

    if (subHasExtra) {
      const rec = vectorizeFunctionCall(fnName, subArgs, dae, flattener, db, resolvedFnDae);
      if (rec !== null) {
        elemResults.push(rec);
        continue;
      }
    }

    if (scalarBuiltin?.fold) {
      const constVals: number[] = [];
      let allConst = true;
      for (const sa of subArgs) {
        if (exprContainsNameRef(sa, dae)) {
          allConst = false;
          break;
        }
        const v = evalDaeExpr(sa, dae);
        if (typeof v === "number") {
          constVals.push(v);
        } else {
          allConst = false;
          break;
        }
      }
      if (allConst && constVals.length === subArgs.length) {
        const folded = scalarBuiltin.fold(...constVals);
        if (folded !== null && typeof folded === "number" && isFinite(folded)) {
          const isIntOp =
            (fnName === "abs" || fnName === "sign" || fnName === "div" || fnName === "rem" || fnName === "mod") &&
            subArgs.every((a) => !isRealExpr(a, dae)) &&
            Number.isInteger(folded);
          elemResults.push(isIntOp ? dae.addIntLiteral(folded) : dae.addRealLiteral(folded));
          continue;
        }
      }
    } else if (fnDae) {
      const constVals: ArenaValue[] = [];
      let allConst = true;
      for (const sa of subArgs) {
        if (exprContainsNameRef(sa, dae)) {
          allConst = false;
          break;
        }
        const v = evalDaeExpr(sa, dae);
        if (v !== null && v !== undefined) {
          constVals.push(v as ArenaValue);
        } else {
          allConst = false;
          break;
        }
      }
      if (!fnDae.isImpure && allConst && constVals.length === subArgs.length) {
        try {
          const targetEvalName = resolvedFnDae?.name || fnName;
          const fnInternId = typeof targetEvalName === "string" ? dae.interner.intern(targetEvalName) : targetEvalName;
          const outVal = evaluateArenaFunctionCall(
            dae,
            fnInternId,
            constVals,
            dbOpt,
            flattener?.currentRootClassId ?? undefined,
          );
          if (outVal !== null && outVal !== undefined) {
            fnDae.wasCalled = true;
            for (const f of dae.functions.values()) {
              if (f.name === fnDae.name) {
                (f as FunctionDaeMeta).wasCalled = true;
              }
            }
            let firstOutputType: VarType | null = null;
            for (let i = 0; i < fnDae.varCount; i++) {
              if (fnDae.getVarCausality(i) === Causality.Output) {
                firstOutputType = fnDae.getVarType(i);
                break;
              }
            }
            const inlinedId = addArenaValueAsExpr(dae, outVal, firstOutputType ?? undefined);
            if (inlinedId >= 0) {
              elemResults.push(inlinedId);
              continue;
            }
          }
        } catch {
          // ignore evaluation error and fall through
        }
      }
    }

    const shouldCastReal =
      fnName === "sin" ||
      fnName === "cos" ||
      fnName === "tan" ||
      fnName === "asin" ||
      fnName === "acos" ||
      fnName === "atan" ||
      fnName === "sinh" ||
      fnName === "cosh" ||
      fnName === "tanh" ||
      fnName === "exp" ||
      fnName === "log" ||
      fnName === "log10" ||
      fnName === "sqrt";
    let castedArgs = shouldCastReal ? subArgs.map((sa) => castToRealExpr(sa, dae)) : subArgs;
    if (fnDae && !shouldCastReal) {
      let inIdx = 0;
      castedArgs = [...castedArgs];
      for (let vi = 0; vi < fnDae.varCount; vi++) {
        if (fnDae.getVarCausality(vi) === Causality.Input) {
          if (inIdx < castedArgs.length) {
            const expectedType = fnDae.getVarType(vi);
            if (expectedType === VarType.Real && !fnDae.getVarCustomType(vi) && !isRealExpr(castedArgs[inIdx]!, dae)) {
              castedArgs[inIdx] = castToRealExpr(castedArgs[inIdx]!, dae);
            }
          }
          inIdx++;
        }
      }
    }
    if (
      fnDae &&
      !fnDae.isExplicitImpure &&
      !fnDae.isBeingFlattened &&
      !fnDae.isRecursive &&
      (!fnDae.symId || !flattener?.activeFlatteningFunctionIds?.has(fnDae.symId)) &&
      fnDae.isEarlyInline &&
      fnDae.stmtCount === 1 &&
      fnDae.getStmtKind(0) === StmtKind.Assignment
    ) {
      const subs = new Map<string, number>();
      let inputIdx = 0;
      for (let vi = 0; vi < fnDae.varCount; vi++) {
        if (fnDae.getVarCausality(vi) === Causality.Input) {
          const inName = fnDae.getVarName(vi);
          if (inputIdx < castedArgs.length) {
            subs.set(inName, castedArgs[inputIdx]!);
          }
          inputIdx++;
        }
      }
      const rhsExprId = fnDae.getStmtLeft(0);
      if (rhsExprId >= 0) {
        const inlinedId = copyExprBetweenDaes(fnDae, rhsExprId, dae, subs);
        if (inlinedId >= 0) {
          fnDae.wasInlined = true;
          elemResults.push(inlinedId);
          continue;
        }
      }
    }
    const activeFnDae = resolvedFnDae ?? fnDae;
    const callFnName = activeFnDae
      ? activeFnDae.externalDecl && activeFnDae.externalDecl.includes('"builtin"')
        ? fnName
        : pendingQualifiedFnName || activeFnDae.name || fnName
      : fnName;
    if (fnDae) fnDae.wasCalled = true;
    elemResults.push(dae.addCallExpr(callFnName, castedArgs));
  }

  return dae.addArrayCtorExpr(elemResults);
}

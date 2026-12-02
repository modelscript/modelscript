// SPDX-License-Identifier: AGPL-3.0-or-later

import { ExprKind } from "@modelscript/dsl";
import {
  BinOp,
  DAEBuilder,
  inferArenaExprVarType,
  Variability,
  VarType,
  varTypeName,
  type SymbolEntry,
} from "@modelscript/runtime";
import type { SyntaxNode } from "../../../../../src-gen/bindings.js";
import { ModelicaErrorCode } from "../../../../errors.js";
import { getElementDiagRange } from "../../../support/range-utils.js";
import { getNamedArrayShape } from "../../../support/state.js";
import type { LoweringContext } from "../../../types.js";
import { castToRealExpr, evalDaeExpr, exprContainsNonConstantRef, isRealExpr } from "../../eval.js";
import {
  getSymbolQualifiedName,
  hasMatchingInnerFunction,
  isOuterFunctionSymbol,
  SCALAR_VECTORIZABLE_FUNCTIONS,
} from "../../functions.js";
import type { NameResolver } from "../types.js";
import { findEnclosingStmtOrEqNode, getStmtOrEqDiagRange } from "./diag-range.js";

export interface BuiltinPostAndMathParams {
  node: SyntaxNode;
  fnName: string;
  cleanFnName: string;
  argExprIds: number[];
  argNodes: SyntaxNode[];
  dae: DAEBuilder;
  ctx: LoweringContext;
}

/**
 * Handles post-resolution builtin diagnostics (`assert`, `terminate`), scalar math constant
 * folding and Real coercion (`div`, `rem`, `mod`, `integer`, `SCALAR_VECTORIZABLE_FUNCTIONS`),
 * `sqrt(sqrt(x))` / `noEvent` / `inStream` / `actualStream` simplifications, fallback partial
 * function checks, and final `dae.addCallExpr` emission.
 */
export function lowerBuiltinPostAndScalarMath(params: BuiltinPostAndMathParams): number {
  const { node, fnName, cleanFnName, argExprIds, argNodes, dae, ctx } = params;
  const { prefix = "", db, flattener } = ctx;

  if (cleanFnName === "assert") {
    const range = getStmtOrEqDiagRange(node);

    // Arg 1: condition: Boolean
    if (argExprIds.length >= 1) {
      const aid0 = argExprIds[0]!;
      const t0 = inferArenaExprVarType(dae, aid0);
      if (t0 !== null && t0 !== VarType.Boolean) {
        const actualType = varTypeName(t0);
        const argText = argNodes[0]?.text?.trim() ?? "...";
        const callText = `assert(condition=${argText})`;
        dae.diagnostics.push({
          severity: "error",
          code: ModelicaErrorCode.FUNCTION_ARG_TYPE_MISMATCH.code,
          message: ModelicaErrorCode.FUNCTION_ARG_TYPE_MISMATCH.message(callText, "1", actualType, "Boolean"),
          range,
        });
        return -1;
      }
    }

    // Arg 2: message: String
    if (argExprIds.length >= 2) {
      const aid1 = argExprIds[1]!;
      const t1 = inferArenaExprVarType(dae, aid1);
      if (t1 !== null && t1 !== VarType.String) {
        const actualType = varTypeName(t1);
        const argText = argNodes[1]?.text?.trim() ?? "...";
        const callText = `assert(message=${argText})`;
        dae.diagnostics.push({
          severity: "error",
          code: ModelicaErrorCode.FUNCTION_ARG_TYPE_MISMATCH.code,
          message: ModelicaErrorCode.FUNCTION_ARG_TYPE_MISMATCH.message(callText, "2", actualType, "String"),
          range,
        });
        return -1;
      }
    }

    // Arg 3: level: enumeration AssertionLevel(warning, error)
    if (argExprIds.length >= 3) {
      const aid2 = argExprIds[2]!;
      const t2 = inferArenaExprVarType(dae, aid2);
      if (t2 !== null && t2 !== VarType.Enumeration) {
        const actualType = varTypeName(t2);
        const argText = argNodes[2]?.text?.trim() ?? "...";
        const callText = `assert(level=${argText})`;
        dae.diagnostics.push({
          severity: "error",
          code: ModelicaErrorCode.FUNCTION_ARG_TYPE_MISMATCH.code,
          message: ModelicaErrorCode.FUNCTION_ARG_TYPE_MISMATCH.message(
            callText,
            "3",
            actualType,
            "enumeration AssertionLevel(warning, error)",
          ),
          range,
        });
        return -1;
      }

      // Check variability: must be parameter or constant
      const argText = argNodes[2]?.text?.trim() ?? "";
      let vIdx = -1;
      if (dae.getExprKind(aid2) === ExprKind.Name) {
        const vName = dae.interner.resolve(dae.getExprData1(aid2));
        vIdx = vName ? dae.getVarIdxByName(vName) : -1;
        if (vIdx < 0 && prefix && vName) vIdx = dae.getVarIdxByName(`${prefix}.${vName}`);
      }
      if (vIdx < 0 && argText) {
        vIdx = dae.getVarIdxByName(argText);
        if (vIdx < 0 && prefix) vIdx = dae.getVarIdxByName(`${prefix}.${argText}`);
      }
      if (vIdx >= 0) {
        const v = dae.getVarVariability(vIdx);
        if (v !== Variability.Parameter && v !== Variability.Constant) {
          const varbStr =
            v === Variability.Continuous && dae.getVarType(vIdx) === VarType.Real ? "continuous" : "discrete";
          dae.diagnostics.push({
            severity: "error",
            code: ModelicaErrorCode.FUNCTION_ARG_VARIABILITY.code,
            message: ModelicaErrorCode.FUNCTION_ARG_VARIABILITY.message(
              "level",
              argText,
              "assert",
              "parameter",
              varbStr,
            ),
            range,
          });
          return -1;
        }
      }
    }
  }

  if (cleanFnName === "terminate") {
    const range = getStmtOrEqDiagRange(node);

    if (argExprIds.length >= 1) {
      const aid0 = argExprIds[0]!;
      const t0 = inferArenaExprVarType(dae, aid0);
      if (t0 !== null && t0 !== VarType.String) {
        const actualType = varTypeName(t0);
        const argText = argNodes[0]?.text?.trim() ?? "...";
        const callText = `terminate(message=${argText})`;
        dae.diagnostics.push({
          severity: "error",
          code: ModelicaErrorCode.FUNCTION_ARG_TYPE_MISMATCH.code,
          message: ModelicaErrorCode.FUNCTION_ARG_TYPE_MISMATCH.message(callText, "1", actualType, "String"),
          range,
        });
        return -1;
      }
    }
  }

  const cleanFn = cleanFnName || (typeof fnName === "string" ? (fnName.split(".").pop() ?? "") : fnName);
  if (
    cleanFn === "div" ||
    cleanFn === "rem" ||
    cleanFn === "mod" ||
    cleanFn === "integer" ||
    SCALAR_VECTORIZABLE_FUNCTIONS.has(cleanFn)
  ) {
    let allConstant = true;
    const constArgs: number[] = [];
    for (const aid of argExprIds) {
      if (exprContainsNonConstantRef(aid, dae)) {
        allConstant = false;
        break;
      }
      const cVal = evalDaeExpr(aid, dae);
      if (typeof cVal !== "number") {
        allConstant = false;
        break;
      }
      constArgs.push(cVal);
    }
    if (allConstant && constArgs.length === argExprIds.length) {
      if (cleanFn === "integer" && constArgs.length === 1) {
        return dae.addIntLiteral(Math.floor(constArgs[0]!));
      }
      if (cleanFn === "div" && constArgs.length === 2) {
        const res = constArgs[1] !== 0 ? Math.trunc(constArgs[0]! / constArgs[1]!) : 0;
        const isInt =
          inferArenaExprVarType(dae, argExprIds[0]!) === VarType.Integer &&
          inferArenaExprVarType(dae, argExprIds[1]!) === VarType.Integer;
        return isInt ? dae.addIntLiteral(res) : dae.addRealLiteral(res);
      }
      if (cleanFn === "rem" && constArgs.length === 2) {
        const res = constArgs[1] !== 0 ? constArgs[0]! - Math.trunc(constArgs[0]! / constArgs[1]!) * constArgs[1]! : 0;
        const isInt =
          inferArenaExprVarType(dae, argExprIds[0]!) === VarType.Integer &&
          inferArenaExprVarType(dae, argExprIds[1]!) === VarType.Integer;
        return isInt ? dae.addIntLiteral(res) : dae.addRealLiteral(res);
      }
      if (cleanFn === "mod" && constArgs.length === 2) {
        const res = constArgs[1] !== 0 ? constArgs[0]! - Math.floor(constArgs[0]! / constArgs[1]!) * constArgs[1]! : 0;
        const isInt =
          inferArenaExprVarType(dae, argExprIds[0]!) === VarType.Integer &&
          inferArenaExprVarType(dae, argExprIds[1]!) === VarType.Integer;
        return isInt ? dae.addIntLiteral(res) : dae.addRealLiteral(res);
      }
      const scalarBuiltin = SCALAR_VECTORIZABLE_FUNCTIONS.get(cleanFn);
      if (scalarBuiltin?.fold && constArgs.length === scalarBuiltin.arity) {
        if ((cleanFn === "acos" || cleanFn === "asin") && (constArgs[0]! < -1 || constArgs[0]! > 1)) {
          const diagRange = getElementDiagRange(findEnclosingStmtOrEqNode(node));
          dae.diagnostics.push({
            severity: "error",
            code: ModelicaErrorCode.FUNCTION_ARG_TYPE_MISMATCH.code,
            message: `Argument ${constArgs[0]} of ${cleanFn} is out of range (-1 <= x <= 1)`,
            range: diagRange,
          });
          return -1;
        }
        if ((cleanFn === "log" || cleanFn === "log10") && constArgs[0]! <= 0) {
          const diagRange = getElementDiagRange(findEnclosingStmtOrEqNode(node));
          dae.diagnostics.push({
            severity: "error",
            code: ModelicaErrorCode.FUNCTION_ARG_TYPE_MISMATCH.code,
            message: `Argument ${constArgs[0]} of ${cleanFn} is out of range (x > 0)`,
            range: diagRange,
          });
          return -1;
        }
        const val = scalarBuiltin.fold(...constArgs);
        const isInt =
          cleanFn === "sign" || (cleanFn === "abs" && inferArenaExprVarType(dae, argExprIds[0]!) === VarType.Integer);
        if (val !== null) return isInt ? dae.addIntLiteral(Math.round(val)) : dae.addRealLiteral(val);
      }
    } else if ((cleanFn === "div" || cleanFn === "rem" || cleanFn === "mod") && argExprIds.length === 2) {
      if (isRealExpr(argExprIds[0]!, dae) && !isRealExpr(argExprIds[1]!, dae)) {
        argExprIds[1] = castToRealExpr(argExprIds[1]!, dae);
      } else if (!isRealExpr(argExprIds[0]!, dae) && isRealExpr(argExprIds[1]!, dae)) {
        argExprIds[0] = castToRealExpr(argExprIds[0]!, dae);
      }
    } else if ((cleanFn === "integer" || cleanFn === "floor" || cleanFn === "ceil") && argExprIds.length === 1) {
      if (!isRealExpr(argExprIds[0]!, dae)) {
        argExprIds[0] = castToRealExpr(argExprIds[0]!, dae);
      }
    }
  }
  if (
    cleanFn === "sqrt" &&
    argExprIds.length === 1 &&
    Boolean(dae.extensionMetadata?.["isOldFrontend"]) &&
    argExprIds[0]! >= 0 &&
    dae.getExprKind(argExprIds[0]!) === ExprKind.Call &&
    dae.interner.resolve(dae.getExprData1(argExprIds[0]!)) === "sqrt" &&
    dae.getExprRight(argExprIds[0]!) === 1
  ) {
    const innerArg = dae.getExprLeft(argExprIds[0]!);
    return dae.addBinaryExpr(BinOp.Pow, innerArg, dae.addRealLiteral(0.25));
  }
  if (cleanFn === "noEvent" && argExprIds.length === 1 && flattener?.options?.omcCompatibility) {
    const innerId = argExprIds[0]!;
    if (innerId >= 0 && dae.getExprKind(innerId) === ExprKind.Binary) {
      const innerOp = dae.getExprData1(innerId);
      if (
        innerOp === BinOp.Add ||
        innerOp === BinOp.Sub ||
        innerOp === BinOp.Mul ||
        innerOp === BinOp.Div ||
        innerOp === BinOp.Pow
      ) {
        return innerId;
      }
    }
  }
  if ((cleanFn === "inStream" || cleanFn === "actualStream") && argExprIds.length === 1) {
    const innerId = argExprIds[0]!;
    if (innerId >= 0 && dae.getExprKind(innerId) === ExprKind.Name) {
      const vName = dae.interner.resolve(dae.getExprData1(innerId));
      const arrShape = vName ? getNamedArrayShape(dae, vName) : null;
      if (arrShape && arrShape.some((d) => d === 0)) {
        return dae.addArrayCtorExpr([]);
      }
    }
    if (innerId >= 0 && dae.getExprKind(innerId) === ExprKind.ArrayCtor) {
      const count = dae.getExprData1(innerId);
      if (count === 0) return innerId;
      const elems: number[] = [];
      for (let i = 0; i < count; i++) {
        const eId = i === 0 ? dae.getExprLeft(innerId) : dae.getExprLeft(innerId + i);
        elems.push(dae.addCallExpr(cleanFn, [eId]));
      }
      return dae.addArrayCtorExpr(elems);
    }
  }

  if (db && fnName) {
    let fnSym: SymbolEntry | null = null;
    if (flattener?.currentRootClassId) {
      const resolver =
        db.query<NameResolver | null>("resolveName", flattener.currentRootClassId) ??
        db.query<NameResolver | null>("resolveSimpleName", flattener.currentRootClassId);
      if (resolver) fnSym = resolver(fnName) ?? null;
    }
    if (!fnSym) {
      fnSym =
        db.byName(fnName).find((s) => {
          if (s.kind !== "Function" && s.kind !== "Class") return false;
          if (SCALAR_VECTORIZABLE_FUNCTIONS.has(fnName)) {
            const qual = getSymbolQualifiedName(db, s.id);
            if (qual.includes("ComplexMath")) return false;
          }
          return true;
        }) ?? null;
    }
    const isOuterFn = isOuterFunctionSymbol(db, fnSym);
    const hasInnerMatch = isOuterFn && hasMatchingInnerFunction(db, flattener, fnSym?.name ?? fnName);
    if (fnSym && flattener?.isClassPartial?.(fnSym.id) && !(isOuterFn && hasInnerMatch)) {
      const range = getStmtOrEqDiagRange(node, { stopAtParent: true });
      dae.diagnostics.push({
        severity: "error",
        code: ModelicaErrorCode.CALLED_FUNCTION_PARTIAL.code,
        message: ModelicaErrorCode.CALLED_FUNCTION_PARTIAL.message(fnName),
        range,
      });
      return -1;
    }
  }

  return dae.addCallExpr(fnName, argExprIds);
}

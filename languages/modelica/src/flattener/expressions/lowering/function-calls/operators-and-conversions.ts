// SPDX-License-Identifier: AGPL-3.0-or-later

import { ExprKind } from "@modelscript/dsl";
import { DAEBuilder, evaluateArenaExpression, UnaryOp, type SymbolEntry } from "@modelscript/runtime";
import type { SyntaxNode } from "../../../../../src-gen/bindings.js";
import { ModelicaErrorCode } from "../../../../errors.js";
import type { ComponentInstanceData, LoweringContext } from "../../../types.js";
import { dispatchUnaryOperator, resolveOperatorRecord } from "../../binary-ops.js";
import { extractEnumLiteralsFromCst, isIntegerTypeSpec, stripLeadingDot } from "../../cst-utils.js";
import { castToRealExpr, isRealExpr } from "../../eval.js";
import { getModArgs } from "../helpers.js";
import type { OperatorFnData, SymbolMetaLike } from "../types.js";
import { getStmtOrEqDiagRange } from "./diag-range.js";

export interface OperatorOrConversionParams {
  node: SyntaxNode;
  fnName: string;
  cleanFnName: string;
  argExprIds: number[];
  argNodes: SyntaxNode[];
  namedArgs: Map<string, number>;
  dae: DAEBuilder;
  ctx: LoweringContext;
}

/**
 * Lowers operator-record calls (`'0'`, unary `not`/`-`/`+`/`abs`, overloaded constructors),
 * `String(...)` conversions, enumeration index constructors `E(i)`, and `getInstanceName()`.
 * Returns `null` if the call is not one of these forms.
 */
export function lowerOperatorOrConversionCall(params: OperatorOrConversionParams): number | null {
  const { node, fnName, cleanFnName, argExprIds, argNodes, namedArgs, dae, ctx } = params;
  const { prefix = "", db, flattener } = ctx;

  // 1. Inlined '0' operator call: Complex.'0'()
  if (fnName.endsWith(".'0'") || fnName.endsWith(".0") || cleanFnName.endsWith(".'0'")) {
    const recName = cleanFnName.split(".")[0]!;
    const recSym = db?.byName(recName).find((e) => e.kind === "Class" && flattener?.isOperatorRecordSym?.(e));
    if (recSym && db) {
      const ops = db.query<Map<string, OperatorFnData[]> | null>("operatorFunctions", recSym.id);
      const zeroOps = ops?.get("'0'") ?? ops?.get("0");
      if (zeroOps && zeroOps.length > 0 && zeroOps[0]?.isInline) {
        const comps = db.childrenOf(recSym.id).filter((c) => c.kind === "Component");
        let args: number[];
        if (comps && comps.length > 0) {
          args = comps.map((comp) => {
            const compInst = db.query<ComponentInstanceData | null>("componentInstance", comp.id);
            const typeSpec =
              compInst?.typeSpecifier ??
              (comp.metadata as SymbolMetaLike | undefined)?.typeSpecifier ??
              db.query<string | null>("typeSpecifier", comp.id);
            if (typeSpec === "Integer" || isIntegerTypeSpec(typeSpec, db)) {
              return dae.addIntLiteral(0);
            } else if (typeSpec === "Boolean") {
              return dae.addBoolLiteral(false);
            } else if (typeSpec === "String") {
              return dae.addStringLiteral("");
            } else {
              return dae.addRealLiteral(0.0);
            }
          });
        } else {
          args = [dae.addRealLiteral(0.0), dae.addRealLiteral(0.0)];
        }
        return dae.addCallExpr(recName, args);
      }
    }
  }

  // 1.5. Unary operator function calls: not(c), -(c), +(c), abs(c)
  if ((cleanFnName === "not" || cleanFnName === "'not'") && argExprIds.length === 1) {
    if (db && flattener) {
      const dispatched = dispatchUnaryOperator("'not'", argExprIds[0]!, argNodes[0], dae, db, flattener);
      if (dispatched !== null) return dispatched;
    }
    return dae.addExpression(ExprKind.Unary, UnaryOp.Not, argExprIds[0]!);
  }
  if ((cleanFnName === "-" || cleanFnName === "'-'") && argExprIds.length === 1) {
    if (db && flattener) {
      const dispatched = dispatchUnaryOperator("'-'", argExprIds[0]!, argNodes[0], dae, db, flattener);
      if (dispatched !== null) return dispatched;
    }
  }
  if ((cleanFnName === "+" || cleanFnName === "'+'") && argExprIds.length === 1) {
    if (db && flattener) {
      const dispatched = dispatchUnaryOperator("'+'", argExprIds[0]!, argNodes[0], dae, db, flattener);
      if (dispatched !== null) return dispatched;
    }
  }
  if ((cleanFnName === "abs" || cleanFnName === "'abs'") && argExprIds.length === 1) {
    if (db && flattener) {
      const dispatched = dispatchUnaryOperator("'abs'", argExprIds[0]!, argNodes[0], dae, db, flattener);
      if (dispatched !== null) return dispatched;
    }
  }

  // 2. String(c, ...) operator
  if (cleanFnName === "String" && argExprIds.length >= 1) {
    const rec = resolveOperatorRecord(argExprIds[0]!, argNodes[0], dae, db, flattener);
    if (rec) {
      const ops = db?.query<Map<string, OperatorFnData[]> | null>("operatorFunctions", rec.symId);
      const strOps = ops?.get("'String'") ?? ops?.get("String");
      if (strOps && strOps.length > 0) {
        const strOverload = strOps[0]!;
        flattener?.usedOperatorFunctions?.set(strOverload.qualifiedName, strOverload.funcSymId);
        return dae.addCallExpr(strOverload.qualifiedName, argExprIds);
      }
    }
    if (argExprIds.length === 1 && dae.getExprKind(argExprIds[0]!) === ExprKind.EnumLiteral) {
      const enumPath = dae.interner.resolve(dae.getExprLeft(argExprIds[0]!));
      const litShort = enumPath.includes(".") ? enumPath.split(".").pop()! : enumPath;
      return dae.addStringLiteral(litShort);
    }
    if (argExprIds.length === 1 && namedArgs.size === 0 && dae.getExprKind(argExprIds[0]!) === ExprKind.IntLiteral) {
      return dae.addStringLiteral(String(dae.getExprData1(argExprIds[0]!)));
    }
    if (argExprIds.length === 1 && isRealExpr(argExprIds[0]!, dae)) {
      if (namedArgs.has("format")) {
        argExprIds.push(namedArgs.get("format")!);
      } else if (
        (dae.extensionMetadata?.["isOldFrontend"] || flattener?.currentRootDae?.extensionMetadata?.["isOldFrontend"]) &&
        namedArgs.has("significantDigits") &&
        !namedArgs.has("minimumLength") &&
        !namedArgs.has("leftJustified")
      ) {
        argExprIds.push(namedArgs.get("significantDigits")!);
      } else {
        argExprIds.push(namedArgs.get("significantDigits") ?? dae.addIntLiteral(6));
        argExprIds.push(namedArgs.get("minimumLength") ?? dae.addIntLiteral(0));
        argExprIds.push(namedArgs.get("leftJustified") ?? dae.addBoolLiteral(true));
      }
    } else if (
      argExprIds.length === 1 &&
      dae.getExprKind(argExprIds[0]!) !== ExprKind.IntLiteral &&
      dae.getExprKind(argExprIds[0]!) !== ExprKind.BoolLiteral &&
      dae.getExprKind(argExprIds[0]!) !== ExprKind.StringLiteral
    ) {
      if (namedArgs.has("format")) {
        argExprIds.push(namedArgs.get("format")!);
      } else {
        argExprIds.push(namedArgs.get("minimumLength") ?? dae.addIntLiteral(0));
        argExprIds.push(namedArgs.get("leftJustified") ?? dae.addBoolLiteral(true));
      }
    }
    return dae.addCallExpr("String", argExprIds);
  }

  // 2b. Enumeration constructor: E(intVal) or AE(intVal)
  if (argExprIds.length === 1 && db && flattener && cleanFnName) {
    let targetTypeName = cleanFnName;
    const currentParentMods = flattener?.currentParentMods;
    const redeclArg = getModArgs(currentParentMods)?.find(
      (a) =>
        !a.isBreak &&
        (a.name === cleanFnName || a.name === cleanFnName.split(".").pop()) &&
        Boolean(a.isRedeclaration || a.isRedeclare || a.redeclaredTypeSpecifier),
    );
    if (redeclArg?.redeclaredTypeSpecifier) {
      targetTypeName = redeclArg.redeclaredTypeSpecifier;
    }

    const ownerScopeId = currentParentMods?.ownerClassId ?? flattener?.currentClassId;
    let enumSym = ownerScopeId
      ? db.query<(n: string) => SymbolEntry | null>("resolveName", ownerScopeId)?.(targetTypeName)
      : null;
    if (!enumSym && flattener?.currentClassId) {
      enumSym = db.query<(n: string) => SymbolEntry | null>("resolveName", flattener.currentClassId)?.(targetTypeName);
    }
    if (!enumSym) {
      const byN = db.byName(targetTypeName.split(".").pop()!);
      if (byN.length > 0) enumSym = byN[0]!;
    }
    if (enumSym) {
      const targetMeta = enumSym.metadata as SymbolMetaLike | undefined;
      const isEnum =
        targetMeta?.classPrefixes === "enumeration" ||
        targetMeta?.isEnumeration ||
        Boolean((db.cstNode(enumSym.id) as SyntaxNode | null | undefined)?.text?.includes("enumeration("));
      if (isEnum) {
        let val: number | null = null;
        if (dae.getExprKind(argExprIds[0]!) === ExprKind.IntLiteral) {
          val = dae.getExprData1(argExprIds[0]!);
        } else {
          const evalRes = evaluateArenaExpression(dae, argExprIds[0]!);
          if (typeof evalRes === "number" && Number.isInteger(evalRes)) {
            val = evalRes;
          }
        }
        if (val !== null) {
          const enumLits = extractEnumLiteralsFromCst(
            db.cstNode(enumSym.id) as SyntaxNode | null | undefined,
            targetMeta,
          );
          if (enumLits && val >= 1 && val <= enumLits.length) {
            const litName = enumLits[val - 1]!;
            const parts: string[] = [enumSym.name];
            let curr = enumSym.parentId ? db.symbol(enumSym.parentId) : null;
            while (curr && curr.id !== flattener?.currentRootClassId && curr.parentId !== null) {
              parts.unshift(curr.name);
              curr = db.symbol(curr.parentId);
            }
            const enumPrefix = parts.join(".");
            const fullLit = enumPrefix ? `${enumPrefix}.${litName}` : litName;
            return dae.addEnumLiteral(val, fullLit);
          }
        }
      }
    }
  }

  // 2.7. Builtin getInstanceName() function
  if ((fnName === "getInstanceName" || cleanFnName === "getInstanceName") && argExprIds.length === 0) {
    const rootName =
      flattener?.currentRootClassName ||
      (flattener?.currentRootClassId && db ? (db.symbol(flattener.currentRootClassId)?.name ?? "") : "") ||
      (dae.name ? dae.name.split(".").pop()! : "");
    const instPath = prefix ? (rootName ? `${rootName}.${prefix}` : prefix) : rootName;
    return dae.addStringLiteral(instPath);
  }

  const hadLeadingDot = typeof fnName === "string" && fnName.startsWith(".");

  // 3. Overloaded constructor: Complex(...)
  if (db && flattener && cleanFnName && !hadLeadingDot) {
    const recSym = db.byName(cleanFnName).find((e) => e.kind === "Class" && flattener.isOperatorRecordSym?.(e));
    if (recSym) {
      const ctors = db.query<OperatorFnData[] | null>("operatorConstructors", recSym.id);
      if (ctors && ctors.length > 0) {
        for (const ctor of ctors) {
          const inParams = ctor.inputParams || [];
          let canMatch = true;
          const finalArgs: number[] = [];
          if (namedArgs.size > 0) {
            for (const param of inParams) {
              const pType = param.typeSpec ? stripLeadingDot(param.typeSpec) : undefined;
              if (namedArgs.has(param.name)) {
                const aid = namedArgs.get(param.name)!;
                finalArgs.push(pType === "Real" ? castToRealExpr(aid, dae) : aid);
              } else if (param.hasDefault && param.defaultValue !== undefined) {
                const num = Number(param.defaultValue);
                finalArgs.push(isNaN(num) ? dae.addRealLiteral(0.0) : dae.addRealLiteral(num));
              } else {
                canMatch = false;
                break;
              }
            }
          } else if (argExprIds.length <= inParams.length) {
            for (let p = 0; p < inParams.length; p++) {
              if (p < argExprIds.length) {
                const aid = argExprIds[p]!;
                const akind = dae.getExprKind(aid);
                const pType = inParams[p]?.typeSpec ? stripLeadingDot(inParams[p]!.typeSpec!) : undefined;
                if (
                  (akind === ExprKind.RealLiteral || akind === ExprKind.IntLiteral) &&
                  pType !== "Real" &&
                  pType !== "Integer"
                ) {
                  canMatch = false;
                  break;
                }
                finalArgs.push(pType === "Real" && akind !== ExprKind.ArrayCtor ? castToRealExpr(aid, dae) : aid);
              } else {
                const param = inParams[p]!;
                if (param.hasDefault && param.defaultValue !== undefined) {
                  const num = Number(param.defaultValue);
                  finalArgs.push(isNaN(num) ? dae.addRealLiteral(0.0) : dae.addRealLiteral(num));
                } else {
                  canMatch = false;
                  break;
                }
              }
            }
          } else {
            canMatch = false;
          }

          if (canMatch) {
            flattener.usedOperatorFunctions?.set(ctor.qualifiedName, ctor.funcSymId);
            return dae.addCallExpr(ctor.qualifiedName, finalArgs);
          }
        }

        // MLS §14.2.1: Default constructor is hidden when overloaded constructor is defined.
        const candidateLines = ctors
          .map((c) => {
            const paramsStr = (c.inputParams || []).map((p) => `${p.typeSpec} ${p.name}`).join(", ");
            return `  ${c.qualifiedName}(${paramsStr}) => ${cleanFnName}`;
          })
          .join("\n");

        const formatArg = (aid: number): string => {
          const k = dae.getExprKind(aid);
          if (k === ExprKind.RealLiteral) {
            const val = dae.getExprRealValue(aid);
            return `/*Real*/ ${Number.isInteger(val) ? val.toFixed(1) : val}`;
          }
          if (k === ExprKind.IntLiteral) {
            return String(dae.getExprData1(aid));
          }
          return dae.interner.resolve(dae.getExprData1(aid)) || "";
        };
        const formattedArgs = argExprIds.map(formatArg).join(", ");
        const callStr = `${cleanFnName}(${formattedArgs})`;
        const range = getStmtOrEqDiagRange(node, { includePositions: false });

        dae.diagnostics.push({
          severity: "error",
          code: ModelicaErrorCode.NO_MATCHING_OPERATOR_FUNCTION.code,
          message: `No matching function found for ${callStr}.\nCandidates are:\n${candidateLines}`,
          range,
        });
        return -1;
      }
    }
  }

  return null;
}

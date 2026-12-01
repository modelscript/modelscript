// SPDX-License-Identifier: AGPL-3.0-or-later

import { ExprKind } from "@modelscript/dsl";
import { BinOp, DAEBuilder, inferArenaExprVarType, VarType } from "@modelscript/runtime";
import { Cst, type SyntaxNode } from "../../../../../src-gen/bindings.js";
import { ModelicaErrorCode } from "../../../../errors.js";
import { getFlatteningState, popLoopVar, pushLoopVar } from "../../../support/state.js";
import type { LoweringContext } from "../../../types.js";
import { findOperatorRecordComponentType } from "../../binary-ops.js";
import { cartesianProduct, findArraySubscriptsForIter, reduceNestedValues } from "../../comprehensions.js";
import {
  evaluateCSTNumber,
  evaluateEnumRange,
  flattenColonNodes,
  getArrayLiteralItems,
  resolveEnumType,
  stripLeadingDots,
} from "../../cst-utils.js";
import { evalDaeExpr, getExprDims, isRealExpr } from "../../eval.js";
import { asDaeExt, asStateExt, readLeadingAsciiIdentifier } from "../helpers.js";
import type { LowerExprFn, OperatorFnData } from "../types.js";
import { getStmtOrEqDiagRange } from "./diag-range.js";

export interface ComprehensionReductionParams {
  node: SyntaxNode;
  fArgsNode: SyntaxNode | undefined;
  cleanFn: string;
  dae: DAEBuilder;
  ctx: LoweringContext;
  lowerExpr: LowerExprFn;
}

/**
 * Lowers reduction comprehensions (`sum`, `product`, `min`, `max`, `array` with `for` indices)
 * using static Cartesian product unrolling or a symbolic `ComprehensionExpr` fallback.
 */
export function lowerComprehensionReduction(params: ComprehensionReductionParams): number {
  const { node, fArgsNode, cleanFn, dae, ctx, lowerExpr } = params;
  const { prefix = "", substitutions, imports, db, flattener } = ctx;

  const fChildren = fArgsNode?.children || [];
  const forIdx = fChildren.findIndex((c) => c.text === "for" || c.type === "for");
  const bodyNode = forIdx > 0 ? fChildren[forIdx - 1]! : fChildren[0]!;
  const forIndicesNode = fChildren.find((c) => c.type === "for_indices");

  let baseCompName = "";
  const findCR = (n: SyntaxNode | null | undefined): SyntaxNode | null => {
    if (!n) return null;
    if (n.type === "component_reference") return n;
    for (const c of n.children || []) {
      const found = findCR(c);
      if (found) return found;
    }
    return null;
  };
  const crNode = findCR(bodyNode);
  if (crNode) {
    baseCompName = crNode.text?.split(".")[0]?.split("[")[0]?.trim() ?? "";
  } else if (bodyNode?.text) {
    const leadingId = readLeadingAsciiIdentifier(bodyNode.text);
    if (leadingId) baseCompName = leadingId;
  }
  if (baseCompName) {
    const compType = findOperatorRecordComponentType(baseCompName, dae, db, flattener);
    if (compType) {
      const ops = db?.query<Map<string, OperatorFnData[]> | null>("operatorFunctions", compType.symId);
      if (cleanFn === "sum") {
        const plusOps = ops?.get("'+'") ?? ops?.get("+");
        if (plusOps && plusOps.length > 0) {
          const plusOp = plusOps[0]!;
          flattener?.usedOperatorFunctions?.set(plusOp.qualifiedName, plusOp.funcSymId);
        }
      } else if (cleanFn === "product") {
        const mulOps = ops?.get("'*'") ?? ops?.get("*");
        if (mulOps && mulOps.length > 0) {
          const mulOp = mulOps[0]!;
          flattener?.usedOperatorFunctions?.set(mulOp.qualifiedName, mulOp.funcSymId);
        }
      }
    }
  }

  const forIndices = (forIndicesNode?.children || []).filter((k) => k.type === "for_index");
  const iters: { name: string; values: (number | string)[]; sampleValue?: number | string | undefined }[] = [];
  for (const fi of forIndices) {
    const varName = (Cst.ForIndex.variable(fi)?.text?.trim() || fi.child(0)?.text?.trim() || "").trim();
    if (!varName) continue;
    const rangeNode = Cst.ForIndex.range(fi) || fi.children?.find?.((k) => k.type === "expression");
    let values: (number | string)[] = [];
    let rangeResolved = false;
    let sampleValue: number | string | undefined;
    const isImplicit = !rangeNode;
    if (rangeNode) {
      flattener?.lowerExpr?.(rangeNode, dae, prefix, substitutions);
      if (dae.diagnostics.some((d) => d.severity === "error")) {
        return -1;
      }
      const enumRange = evaluateEnumRange(
        rangeNode,
        substitutions,
        flattener?.currentClassId ?? flattener?.currentRootClassId ?? getFlatteningState(dae).currentClassId,
        db,
        dae,
        prefix,
      );
      if (enumRange !== null) {
        values = enumRange;
        rangeResolved = true;
        if (enumRange.length === 0) {
          const cNodes = flattenColonNodes(rangeNode);
          if (cNodes.length >= 1) {
            sampleValue = stripLeadingDots(cNodes[0]?.text?.trim() ?? "");
          }
        }
      } else {
        const colonNodes = flattenColonNodes(rangeNode);
        if (colonNodes.length >= 2) {
          const c0Text = colonNodes[0]?.text?.trim() ?? "";
          const c1Text = colonNodes[colonNodes.length - 1]?.text?.trim() ?? "";
          if (
            colonNodes.length === 2 &&
            (c0Text === "true" || c0Text === "false") &&
            (c1Text === "true" || c1Text === "false")
          ) {
            rangeResolved = true;
            sampleValue = c0Text;
            const b0 = c0Text === "true" ? 1 : 0;
            const b1 = c1Text === "true" ? 1 : 0;
            for (let b = b0; b <= b1; b++) {
              values.push(b === 1 ? "true" : "false");
            }
          } else {
            const s = evaluateCSTNumber(colonNodes[0], substitutions, undefined, db, dae, prefix);
            let e: number | null = null;
            let step = 1;
            if (colonNodes.length === 2) {
              e = evaluateCSTNumber(colonNodes[1], substitutions, undefined, db, dae, prefix);
            } else if (colonNodes.length >= 3) {
              step = evaluateCSTNumber(colonNodes[1], substitutions, undefined, db, dae, prefix) ?? 1;
              e = evaluateCSTNumber(colonNodes[2], substitutions, undefined, db, dae, prefix);
            }
            if (s !== null && e !== null) {
              rangeResolved = true;
              sampleValue = s;
              if (step === 0 || Math.abs(step) < 1e-12) {
                dae.diagnostics.push({
                  severity: "error",
                  code: ModelicaErrorCode.RANGE_STEP_TOO_SMALL.code,
                  message: ModelicaErrorCode.RANGE_STEP_TOO_SMALL.message(String(step)),
                  range: { startOffset: 0, endOffset: 0 },
                });
              } else {
                for (let val = s; step > 0 ? val <= e : val >= e; val += step) values.push(val);
              }
            }
          }
        } else {
          const rangeText = rangeNode.text?.trim() ?? "";
          if (rangeText.startsWith("{") && rangeText.endsWith("}")) {
            const items = getArrayLiteralItems(rangeNode);
            let allItemsResolved = true;
            for (const item of items) {
              const itemText = item.text?.trim() ?? "";
              if (itemText === "true" || itemText === "false") {
                values.push(itemText);
                continue;
              }
              const v = evaluateCSTNumber(item, substitutions, undefined, db, dae, prefix);
              if (v !== null) {
                if (
                  itemText.includes(".") ||
                  itemText.includes("e") ||
                  itemText.includes("E") ||
                  !Number.isInteger(v)
                ) {
                  values.push(`expr:${dae.addRealLiteral(v)}`);
                } else {
                  values.push(v);
                }
              } else if (
                (itemText.startsWith('"') && itemText.endsWith('"')) ||
                (itemText.startsWith("{") && itemText.endsWith("}"))
              ) {
                const itemExprId = lowerExpr(item, dae, prefix, substitutions, imports, db, flattener);
                if (itemExprId >= 0) {
                  values.push(`expr:${itemExprId}`);
                } else {
                  allItemsResolved = false;
                  break;
                }
              } else {
                allItemsResolved = false;
                break;
              }
            }
            if (!allItemsResolved) {
              values = [];
            } else {
              rangeResolved = true;
            }
          }
        }
      }
    }
    if (values.length === 0 && !rangeResolved) {
      values = findArraySubscriptsForIter(bodyNode, varName, dae, db, prefix, isImplicit, fi);
    }
    if (values.length > 0 || rangeResolved) {
      iters.push({ name: varName, values, sampleValue });
    }
  }

  let sampleBodyId = -1;
  if (cleanFn === "sum" || cleanFn === "product" || cleanFn === "min" || cleanFn === "max") {
    const range = getStmtOrEqDiagRange(node);

    const testSubs = new Map(substitutions);
    if (iters.length > 0) {
      for (const it of iters) {
        const sv = it.values.length > 0 ? it.values[0]! : it.sampleValue;
        if (sv !== undefined) testSubs.set(it.name, sv);
      }
    }
    sampleBodyId = lowerExpr(bodyNode, dae, prefix, testSubs, imports, db, flattener);
    if (sampleBodyId >= 0) {
      const bKind = dae.getExprKind(sampleBodyId);
      let actualTypeName = "";
      let isArray = false;
      let isString = false;
      let isBoolean = false;

      if (bKind === ExprKind.StringLiteral) {
        actualTypeName = "String";
        isString = true;
      } else if (bKind === ExprKind.BoolLiteral) {
        actualTypeName = "Boolean";
        isBoolean = true;
      } else if (bKind === ExprKind.IntLiteral) {
        actualTypeName = "Integer";
      } else if (bKind === ExprKind.RealLiteral) {
        actualTypeName = "Real";
      } else if (bKind === ExprKind.ArrayCtor) {
        isArray = true;
        const count = dae.getExprData1(sampleBodyId);
        let elemType = "Integer";
        const firstElem = dae.getExprLeft(sampleBodyId);
        if (firstElem >= 0 && dae.getExprKind(firstElem) === ExprKind.RealLiteral) {
          elemType = "Real";
        }
        actualTypeName = `${elemType}[${count}]`;
      } else {
        const t = inferArenaExprVarType(dae, sampleBodyId);
        if (t === VarType.String) {
          actualTypeName = "String";
          isString = true;
        } else if (t === VarType.Boolean) {
          actualTypeName = "Boolean";
          isBoolean = true;
        } else if (t === VarType.Real) {
          actualTypeName = "Real";
        } else if (t === VarType.Integer) {
          actualTypeName = "Integer";
        }
        const dims = getExprDims(sampleBodyId, dae, db, flattener);
        if (dims && dims.length > 0) {
          isArray = true;
          actualTypeName = `${actualTypeName || "Integer"}[${dims.join(",")}]`;
        }
      }

      if (cleanFn === "min" || cleanFn === "max") {
        if (isString || isArray) {
          dae.diagnostics.push({
            severity: "error",
            code: ModelicaErrorCode.REDUCTION_INVALID_EXPR_TYPE.code,
            message: ModelicaErrorCode.REDUCTION_INVALID_EXPR_TYPE.message(
              bodyNode.text?.trim() ?? "",
              actualTypeName,
              cleanFn,
              "scalar enumeration, Boolean, Integer, or Real",
            ),
            range,
          });
          return -1;
        }
      } else if (cleanFn === "product") {
        if (isString || isBoolean || isArray) {
          dae.diagnostics.push({
            severity: "error",
            code: ModelicaErrorCode.REDUCTION_INVALID_EXPR_TYPE.code,
            message: ModelicaErrorCode.REDUCTION_INVALID_EXPR_TYPE.message(
              bodyNode.text?.trim() ?? "",
              actualTypeName,
              "product",
              "scalar Integer or Real",
            ),
            range,
          });
          return -1;
        }
      } else if (cleanFn === "sum") {
        if ((isString && !dae.extensionMetadata?.["isOldFrontend"]) || isBoolean) {
          dae.diagnostics.push({
            severity: "error",
            code: ModelicaErrorCode.REDUCTION_INVALID_EXPR_TYPE.code,
            message: ModelicaErrorCode.REDUCTION_INVALID_EXPR_TYPE.message(
              bodyNode.text?.trim() ?? "",
              actualTypeName,
              "sum",
              "Integer or Real, or operator record",
            ),
            range,
          });
          return -1;
        }
      }
    }
  }

  if (cleanFn === "array") {
    if (iters.length >= 1 && iters.length === forIndices.length) {
      for (const it of iters) pushLoopVar(flattener, it.name);
      try {
        // Modelica 3.6 §10.4.2: {expr for i1 in r1, i2 in r2} === {{expr for i1 in r1} for i2 in r2}
        const buildComprehensionDim = (dimIdx: number, currentSubs: Map<string, number | string>): number => {
          const iter = iters[dimIdx]!;
          const elemIds: number[] = [];
          for (const val of iter.values) {
            const nextSubs = new Map(currentSubs);
            nextSubs.set(iter.name, val);
            if (dimIdx === 0) {
              elemIds.push(lowerExpr(bodyNode, dae, prefix, nextSubs, imports, db, flattener));
            } else {
              elemIds.push(buildComprehensionDim(dimIdx - 1, nextSubs));
            }
          }
          return dae.addArrayCtorExpr(elemIds);
        };
        return buildComprehensionDim(iters.length - 1, new Map(substitutions));
      } finally {
        for (const it of iters) popLoopVar(flattener, it.name);
      }
    }
  } else if (cleanFn === "sum" || cleanFn === "product") {
    if (iters.length > 0 && iters.length === forIndices.length) {
      if (iters.some((it) => it.values.length === 0)) {
        const isReal = sampleBodyId >= 0 && isRealExpr(sampleBodyId, dae);
        if (cleanFn === "sum") {
          return isReal ? dae.addRealLiteral(0.0) : dae.addIntLiteral(0);
        }
        return isReal ? dae.addRealLiteral(1.0) : dae.addIntLiteral(1);
      }
      const tuples = cartesianProduct(iters.map((it) => it.values));
      for (const it of iters) pushLoopVar(flattener, it.name);
      const terms: number[] = [];
      try {
        for (const tuple of tuples) {
          const newSubs = new Map(substitutions);
          for (let idx = 0; idx < iters.length; idx++) {
            newSubs.set(iters[idx]!.name, tuple[idx]!);
          }
          terms.push(lowerExpr(bodyNode, dae, prefix, newSubs, imports, db, flattener));
        }
      } finally {
        for (const it of iters) popLoopVar(flattener, it.name);
      }

      if (
        cleanFn === "sum" &&
        terms.length > 0 &&
        terms.every((t) => t >= 0 && dae.getExprKind(t) === ExprKind.StringLiteral)
      ) {
        const strVal = terms.map((t) => dae.interner.resolve(dae.getExprData1(t)) ?? "").join("");
        return dae.addStringLiteral(strVal);
      }

      if (terms.length > 0 && terms.every((t) => t >= 0 && dae.getExprKind(t) === ExprKind.ArrayCtor)) {
        const firstLen = dae.getExprData1(terms[0]!);
        if (firstLen > 0 && terms.every((t) => dae.getExprData1(t) === firstLen)) {
          const reducedElemIds: number[] = [];
          let allElemsConst = true;
          for (let elemIdx = 0; elemIdx < firstLen; elemIdx++) {
            const elemTerms: number[] = [];
            const elemVals: number[] = [];
            for (const t of terms) {
              const elId = elemIdx === 0 ? dae.getExprLeft(t) : dae.getExprLeft(t + elemIdx);
              elemTerms.push(elId);
              const ev = evalDaeExpr(elId, dae);
              if (typeof ev === "number") {
                elemVals.push(ev);
              } else {
                allElemsConst = false;
                break;
              }
            }
            if (!allElemsConst) break;
            const resVal =
              cleanFn === "sum" ? elemVals.reduce((a, b) => a + b, 0) : elemVals.reduce((a, b) => a * b, 1);
            const isAllInt =
              elemVals.every((v) => Number.isInteger(v)) && elemTerms.every((et) => !isRealExpr(et, dae));
            reducedElemIds.push(isAllInt ? dae.addIntLiteral(Math.round(resVal)) : dae.addRealLiteral(resVal));
          }
          if (allElemsConst && reducedElemIds.length === firstLen) {
            return dae.addArrayCtorExpr(reducedElemIds);
          }
        }
      }

      const numValues: number[] = [];
      let allConstant = true;
      for (const termId of terms) {
        const ev = evalDaeExpr(termId, dae);
        if (typeof ev === "number") {
          numValues.push(ev);
        } else {
          allConstant = false;
          break;
        }
      }
      if (allConstant && numValues.length > 0) {
        const shape = iters.map((it) => it.values.length);
        const resVal = reduceNestedValues(numValues, shape, cleanFn === "sum" ? "sum" : "product");
        const isAllInteger = numValues.every((v) => Number.isInteger(v)) && terms.every((t) => !isRealExpr(t, dae));
        return isAllInteger ? dae.addIntLiteral(Math.round(resVal)) : dae.addRealLiteral(resVal);
      } else if (terms.length > 0) {
        const op = cleanFn === "sum" ? BinOp.Add : BinOp.Mul;
        let accId = terms[0]!;
        for (let idx = 1; idx < terms.length; idx++) {
          accId = dae.addBinaryExpr(op, accId, terms[idx]!);
        }
        return accId;
      }
    }
  } else if (cleanFn === "min" || cleanFn === "max") {
    if (iters.length > 0 && iters.length === forIndices.length) {
      if (iters.some((it) => it.values.length === 0)) {
        const bKind = sampleBodyId >= 0 ? dae.getExprKind(sampleBodyId) : -1;
        if (bKind === ExprKind.BoolLiteral || inferArenaExprVarType(dae, sampleBodyId) === VarType.Boolean) {
          return dae.addBoolLiteral(cleanFn === "min");
        }
        if (bKind === ExprKind.EnumLiteral) {
          const enumPath = dae.interner.resolve(dae.getExprLeft(sampleBodyId)) ?? "";
          const lastDot = enumPath.lastIndexOf(".");
          if (lastDot > 0) {
            const pfx = enumPath.slice(0, lastDot);
            const scopeId =
              flattener?.currentClassId ?? flattener?.currentRootClassId ?? getFlatteningState(dae).currentClassId;
            const enumInfo = resolveEnumType(pfx, scopeId, db);
            if (enumInfo && enumInfo.literals.length > 0) {
              const idx = cleanFn === "min" ? enumInfo.literals.length - 1 : 0;
              let qual = enumInfo.qual;
              const rootName =
                (flattener?.currentRootClassId && db ? db.symbol(flattener.currentRootClassId)?.name : "") ||
                asDaeExt(dae).className;
              if (!dae.extensionMetadata?.["isOldFrontend"] && rootName && qual.startsWith(`${rootName}.`)) {
                qual = qual.slice(rootName.length + 1);
              }
              return dae.addEnumLiteral(idx + 1, `${qual}.${enumInfo.literals[idx]}`);
            }
          }
        }
        if (sampleBodyId >= 0 && isRealExpr(sampleBodyId, dae)) {
          return dae.addRealLiteral(cleanFn === "min" ? 8.777798510069901e304 : -8.777798510069901e304);
        }
        return dae.addExpression(
          ExprKind.Name,
          dae.interner.intern(cleanFn === "min" ? "4611686018427387903" : "-4611686018427387903"),
        );
      }

      const tuples = cartesianProduct(iters.map((it) => it.values));
      for (const it of iters) pushLoopVar(flattener, it.name);
      const terms: number[] = [];
      try {
        for (const tuple of tuples) {
          const newSubs = new Map(substitutions);
          for (let idx = 0; idx < iters.length; idx++) {
            newSubs.set(iters[idx]!.name, tuple[idx]!);
          }
          terms.push(lowerExpr(bodyNode, dae, prefix, newSubs, imports, db, flattener));
        }
      } finally {
        for (const it of iters) popLoopVar(flattener, it.name);
      }

      if (terms.length > 0 && terms.every((t) => t >= 0 && dae.getExprKind(t) === ExprKind.EnumLiteral)) {
        let bestTerm = terms[0]!;
        let bestOrd = dae.getExprData1(bestTerm);
        for (let i = 1; i < terms.length; i++) {
          const ord = dae.getExprData1(terms[i]!);
          if (cleanFn === "min" ? ord < bestOrd : ord > bestOrd) {
            bestOrd = ord;
            bestTerm = terms[i]!;
          }
        }
        return bestTerm;
      }

      const evalVals = terms.map((t) => evalDaeExpr(t, dae));
      if (evalVals.length > 0 && evalVals.every((v) => typeof v === "boolean")) {
        const bools = evalVals as boolean[];
        return dae.addBoolLiteral(cleanFn === "min" ? bools.every(Boolean) : bools.some(Boolean));
      }
      if (evalVals.length > 0 && evalVals.every((v) => typeof v === "number")) {
        const nums = evalVals as number[];
        const resVal = cleanFn === "min" ? Math.min(...nums) : Math.max(...nums);
        const isAllInteger = nums.every((v) => Number.isInteger(v)) && terms.every((t) => !isRealExpr(t, dae));
        return isAllInteger ? dae.addIntLiteral(Math.round(resVal)) : dae.addRealLiteral(resVal);
      }
    }

    if (forIndices.length === 1) {
      const fi = forIndices[0]!;
      const rangeNode = Cst.ForIndex.range(fi) || fi.children?.find?.((k) => k.type === "expression");
      if (rangeNode) {
        const rangeText = rangeNode.text?.trim() ?? "";
        if (rangeText.startsWith("{") && rangeText.endsWith("}")) {
          const items = getArrayLiteralItems(rangeNode);
          const varName = (Cst.ForIndex.variable(fi)?.text?.trim() || fi.child(0)?.text?.trim() || "").trim();
          if (bodyNode.text?.trim() === varName) {
            let bestNum: number | null = null;
            const nonConsts: number[] = [];
            let hasFloat = false;
            for (const it of items) {
              const lId = lowerExpr(it, dae, prefix, substitutions, imports, db, flattener);
              const ev = evalDaeExpr(lId, dae);
              if (typeof ev === "number") {
                if (!Number.isInteger(ev)) hasFloat = true;
                if (bestNum === null) {
                  bestNum = ev;
                } else {
                  bestNum = cleanFn === "max" ? Math.max(bestNum, ev) : Math.min(bestNum, ev);
                }
              } else {
                nonConsts.push(lId);
              }
            }
            if (bestNum !== null) {
              const bestId = hasFloat ? dae.addRealLiteral(bestNum) : dae.addIntLiteral(bestNum);
              if (nonConsts.length === 0) {
                return bestId;
              }
              return dae.addCallExpr(cleanFn, [bestId, ...nonConsts]);
            } else if (nonConsts.length > 0) {
              if (nonConsts.length === 1) return nonConsts[0]!;
              return dae.addCallExpr(cleanFn, nonConsts);
            }
          }
        }
      }
    }
    if (iters.length === 1 && iters[0]!.values.length === 1) {
      const val = iters[0]!.values[0]!;
      const newSubs = new Map(substitutions);
      newSubs.set(iters[0]!.name, val);
      return lowerExpr(bodyNode, dae, prefix, newSubs, imports, db, flattener);
    }

    const iterators: { name: string; rangeId: number }[] = [];
    if (iters.length > 0) {
      for (const it of iters) {
        const rangeItems = it.values.map((v) =>
          typeof v === "number"
            ? dae.addIntLiteral(v)
            : typeof v === "string" && v.startsWith("expr:")
              ? Number(v.slice(5))
              : dae.addExpression(ExprKind.Name, dae.interner.intern(String(v))),
        );
        const evalRangeId = dae.addArrayCtorExpr(rangeItems);
        iterators.push({ name: it.name, rangeId: evalRangeId });
      }
    } else if (forIndicesNode) {
      for (const idxNode of forIndicesNode.children || []) {
        if (idxNode.type === "for_index") {
          const varNode = idxNode.childForFieldName?.("variable") ?? idxNode.child(0);
          const rangeNode = idxNode.childForFieldName?.("range") ?? idxNode.child(2) ?? idxNode.child(1);
          const varName = varNode?.text?.trim() ?? "";
          let rangeId = -1;
          if (rangeNode) {
            rangeId = lowerExpr(rangeNode, dae, prefix, substitutions, imports, db, flattener);
          }
          if (varName) {
            iterators.push({ name: varName, rangeId });
          }
        }
      }
    }
    for (const it of iterators) pushLoopVar(flattener, it.name);
    let bodyId: number;
    try {
      bodyId = lowerExpr(bodyNode, dae, prefix, substitutions, imports, db, flattener);
    } finally {
      for (const it of iterators) popLoopVar(flattener, it.name);
    }
    return dae.addComprehensionExpr(cleanFn, bodyId, iterators);
  }

  const iterators: { name: string; rangeId: number }[] = [];
  if (forIndicesNode) {
    for (const idxNode of forIndicesNode.children || []) {
      if (idxNode.type === "for_index") {
        const varNode = idxNode.childForFieldName?.("variable") ?? idxNode.child(0);
        const rangeNode = idxNode.childForFieldName?.("range") ?? idxNode.child(2) ?? idxNode.child(1);
        const varName = varNode?.text?.trim() ?? "";
        let rangeId = -1;
        if (rangeNode) {
          rangeId = lowerExpr(rangeNode, dae, prefix, substitutions, imports, db, flattener);
        }
        if (varName) {
          iterators.push({ name: varName, rangeId });
        }
      }
    }
  }
  const compState = getFlatteningState(dae);
  const realIterVars: string[] = [];
  for (const it of iterators) {
    pushLoopVar(flattener, it.name);
    if (isRealExpr(it.rangeId, dae)) {
      const rlv = (asStateExt(compState).realLoopVars ??= new Set<string>());
      rlv.add(it.name);
      realIterVars.push(it.name);
    }
  }
  let bodyId: number;
  try {
    bodyId = lowerExpr(bodyNode, dae, prefix, substitutions, imports, db, flattener);
  } finally {
    for (const it of iterators) popLoopVar(flattener, it.name);
    for (const rv of realIterVars) asStateExt(compState).realLoopVars?.delete(rv);
  }

  if (iterators.length > 1 && (cleanFn === "sum" || cleanFn === "product")) {
    let currBodyId = bodyId;
    for (const it of iterators) {
      currBodyId = dae.addComprehensionExpr(cleanFn, currBodyId, [it]);
    }
    return currBodyId;
  }
  return dae.addComprehensionExpr(cleanFn, bodyId, iterators);
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import { ExprKind } from "@modelscript/dsl";
import {
  ArenaDAEPrinter,
  Causality,
  DAEBuilder,
  evaluateArenaFunctionCall,
  inferArenaExprVarType,
  isAssignableType,
  StmtKind,
  Variability,
  VarType,
  varTypeName,
  type ArenaValue,
  type SymbolId,
} from "@modelscript/runtime";
import type { SyntaxNode } from "../../../../../src-gen/bindings.js";
import { ModelicaErrorCode } from "../../../../errors.js";
import { getShortClassSpecifierNode, resolveQualified } from "../../../../queries.js";
import type { FlattenerHostLike, LoweringContext } from "../../../types.js";
import { getArrayCtorElements } from "../../binary-ops.js";
import { copyExprBetweenDaes, expandVarToArrayCtor, resolveScopedName } from "../../cst-utils.js";
import {
  addArenaValueAsExpr,
  castToRealExpr,
  evalDaeExpr,
  exprContainsNonConstantRef,
  getExprDims,
  isRealExpr,
} from "../../eval.js";
import { SCALAR_VECTORIZABLE_FUNCTIONS, vectorizeFunctionCall } from "../../functions.js";
import { asDaeExt, extractExternalBuiltinCall, getDaeExtMeta } from "../helpers.js";
import type { EvalErrorLike, NameResolver, SymbolMetaLike } from "../types.js";
import { getClauseOrCallDiagRange, getStmtOrEqDiagRange } from "./diag-range.js";

/**
 * Returns `true` if `exprId` is a function call whose single output is a scalar record
 * (e.g. `Frames.relativeRotation(...)` returning `Orientation`), whose scalarized output
 * fields (like `R_rel.w[1..3]`) would otherwise cause `getExprDims` to report a spurious
 * array dimension.
 */
export function isScalarRecordCallExpr(
  exprId: number,
  dae: DAEBuilder,
  db?: import("@modelscript/runtime").QueryDB | null,
  flattener?: FlattenerHostLike | null,
): boolean {
  if (exprId < 0 || dae.getExprKind(exprId) !== ExprKind.Call) return false;
  const fnName = dae.interner.resolve(dae.getExprData1(exprId));
  if (!fnName || fnName.startsWith("/*")) return false;
  const cleanName = fnName.startsWith(".") ? fnName.slice(1) : fnName;
  const fnObj = dae.getFunction?.(fnName) ?? (cleanName ? dae.getFunction?.(cleanName) : undefined);
  let fnSymIdFromDae: SymbolId | undefined;
  if (fnObj) {
    fnSymIdFromDae = asDaeExt(fnObj).symId;
    let outCount = 0;
    let sharedRoot: string | null = null;
    let allDotted = true;
    for (let vi = 0; vi < fnObj.varCount; vi++) {
      if (fnObj.getVarCausality(vi) !== Causality.Output) continue;
      outCount++;
      const vName = fnObj.getVarName(vi);
      const dotIdx = vName.indexOf(".");
      if (dotIdx <= 0) {
        allDotted = false;
        break;
      }
      const rootSeg = vName.slice(0, dotIdx);
      if (rootSeg.includes("[")) return false;
      if (sharedRoot === null) sharedRoot = rootSeg;
      else if (sharedRoot !== rootSeg) return false;
    }
    if (allDotted && outCount > 0 && sharedRoot !== null) return true;
  }
  if (db) {
    const shortName = cleanName.includes(".") ? cleanName.split(".").pop()! : cleanName;
    const directSym = fnSymIdFromDae !== undefined ? db.symbol(fnSymIdFromDae) : undefined;
    let fnSyms = directSym
      ? [directSym]
      : db.byName(shortName).filter((s) => s.kind === "Function" || s.kind === "Class");
    if (!directSym && cleanName.includes(".") && fnSyms.length > 1) {
      const qualified = fnSyms.filter((s) => {
        const fqn = String(db.query<string | null>("symbolFullName", s.id) ?? s.name);
        return fqn === cleanName || fqn.endsWith(`.${cleanName}`) || cleanName.endsWith(`.${fqn}`);
      });
      if (qualified.length > 0) fnSyms = qualified;
    }
    for (const fnSym of fnSyms) {
      const outputs = (db.childrenOf(fnSym.id) || []).filter(
        (c) => c.kind === "Component" && db.query<string | null>("causality", c.id) === "output",
      );
      if (outputs.length === 1) {
        const outSym = outputs[0]!;
        const rawDims = db.query<unknown[] | null>("arrayDimensions", outSym.id);
        if (rawDims && rawDims.length > 0) continue;
        const typeSpec =
          db.query<string | null>("typeSpecifier", outSym.id) ??
          (outSym.metadata as SymbolMetaLike | undefined)?.typeSpecifier;
        if (
          typeSpec &&
          typeSpec !== "Real" &&
          typeSpec !== "Integer" &&
          typeSpec !== "Boolean" &&
          typeSpec !== "String"
        ) {
          const typeSym =
            db.query<NameResolver | null>("resolveName", fnSym.id)?.(typeSpec) ??
            db.byName(typeSpec.split(".").pop()!).find((e) => e.kind === "Class");
          if (
            typeSym &&
            (flattener?.isRecordSym?.(typeSym) || String(typeSym.metadata?.["classKind"] ?? "").includes("record"))
          ) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

export interface UserFunctionLoweringParams {
  node: SyntaxNode;
  fnName: string;
  cleanFnName: string;
  fnDae: DAEBuilder;
  argExprIds: number[];
  argNodes: SyntaxNode[];
  namedArgs: Map<string, number>;
  dae: DAEBuilder;
  ctx: LoweringContext;
}

/**
 * Lowers a resolved user-defined function or record constructor call (`fnDae`):
 * - Checks default-argument dependency cycles
 * - Binds positional, named, and default arguments with shape/type/variability validation
 * - Attempts compile-time constant evaluation and single-assignment inlining
 * - Collapses whole-array arguments and emits the final call expression
 */
export function lowerResolvedUserFunctionCall(params: UserFunctionLoweringParams): number {
  const { node, fnName, cleanFnName, fnDae, argNodes, namedArgs, dae, ctx } = params;
  const { prefix = "", db, flattener, tupleContext } = ctx;
  let argExprIds = params.argExprIds;

  if (flattener?.options?.omcCompatibility) {
    // Check for cyclic dependencies in default arguments by constructing a dependency graph
    // over omitted input parameters and running a DFS cycle detector (hasCycle).
    const unfilledDefaults = new Map<string, Set<string>>();
    const positionalCount = argExprIds.length;
    let inCount = 0;
    for (let i = 0; i < fnDae.varCount; i++) {
      if (fnDae.getVarCausality(i) === Causality.Input) {
        const inputName = fnDae.getVarName(i);
        const isProvided = namedArgs.has(inputName) || inCount < positionalCount;
        inCount++;
        if (!isProvided) {
          const defExprId = fnDae.getVarExpression(i);
          if (typeof defExprId === "number" && defExprId >= 0) {
            const names = fnDae.collectExprVarNames(defExprId);
            unfilledDefaults.set(inputName, names);
          }
        }
      }
    }
    if (unfilledDefaults.size > 1) {
      const visited = new Set<string>();
      const inStack = new Set<string>();
      let cycleArg: string | null = null;
      const hasCycle = (curr: string): boolean => {
        visited.add(curr);
        inStack.add(curr);
        const neighbors = unfilledDefaults.get(curr);
        if (neighbors) {
          for (const next of neighbors) {
            if (next === curr) continue;
            const rawCallPrefix = cleanFnName.includes(".") ? cleanFnName.slice(0, cleanFnName.lastIndexOf(".")) : "";
            const callPrefix =
              rawCallPrefix && prefix ? resolveScopedName(rawCallPrefix, prefix, dae) : rawCallPrefix || prefix;
            const isOuterVar =
              (callPrefix &&
                (dae.getVarIdxByName(`${callPrefix}.${next}`) >= 0 ||
                  dae.getVarIdxByName(`${callPrefix}.${next}[1]`) >= 0)) ||
              dae.getVarIdxByName(next) >= 0 ||
              dae.getVarIdxByName(`${next}[1]`) >= 0;
            if (isOuterVar) {
              continue;
            }
            if (unfilledDefaults.has(next)) {
              if (inStack.has(next)) {
                cycleArg = next;
                return true;
              }
              if (!visited.has(next) && hasCycle(next)) {
                return true;
              }
            }
          }
        }
        inStack.delete(curr);
        return false;
      };
      for (const name of unfilledDefaults.keys()) {
        if (!visited.has(name) && hasCycle(name)) break;
      }
      if (cycleArg) {
        const callRange = getClauseOrCallDiagRange(node, false);
        dae.diagnostics.push({
          severity: "error",
          code: ModelicaErrorCode.FUNCTION_DEFAULT_ARG_CYCLE.code,
          message: ModelicaErrorCode.FUNCTION_DEFAULT_ARG_CYCLE.message(cycleArg),
          range: callRange,
        });
        return -1;
      }
    }
  }

  // Bind formal input parameters in declaration order from named arguments, positional arguments,
  // or default binding expressions cloned from fnDae into the caller DAE via copyExprBetweenDaes.
  const positionalArgs = [...argExprIds];
  const newArgExprIds: number[] = [];
  const inputSubstitutions = new Map<string, number>();
  const structuralInputNames = new Set<string>();
  for (let vi = 0; vi < fnDae.varCount; vi++) {
    const sExprs = fnDae.getVarShapeExprs ? fnDae.getVarShapeExprs(vi) : null;
    if (sExprs) {
      for (const seId of sExprs) {
        if (seId >= 0) {
          for (const nm of fnDae.collectExprVarNames(seId)) {
            structuralInputNames.add(nm);
          }
        }
      }
    }
  }
  let prePosIdx = 0;
  for (let i = 0; i < fnDae.varCount; i++) {
    if (fnDae.getVarCausality(i) === Causality.Input) {
      const inputName = fnDae.getVarName(i);
      let preAid: number | undefined = undefined;
      if (namedArgs.has(inputName)) {
        preAid = namedArgs.get(inputName)!;
      } else if (prePosIdx < positionalArgs.length) {
        preAid = positionalArgs[prePosIdx];
        prePosIdx++;
      }
      if (preAid !== undefined && preAid >= 0) {
        let substVal = preAid;
        const expectedShape = fnDae.getVarShape(i) ?? [];
        const cVal = evalDaeExpr(preAid, dae);
        if (cVal !== null) {
          if (expectedShape.length === 0 && typeof cVal === "number") {
            const foldedId = addArenaValueAsExpr(dae, cVal);
            if (foldedId >= 0) substVal = foldedId;
          } else if (expectedShape.length > 0 && Array.isArray(cVal)) {
            const foldedId = addArenaValueAsExpr(dae, cVal);
            if (foldedId >= 0) substVal = foldedId;
          }
        }
        const expectedType = fnDae.getVarType(i);
        const expectedCustomType = fnDae.getVarCustomType(i);
        const providedType = inferArenaExprVarType(dae, substVal);
        const preDims = getExprDims(substVal, dae, flattener?.db) ?? [];
        if (
          expectedType === VarType.Real &&
          !expectedCustomType &&
          expectedShape.length === preDims.length &&
          (providedType === VarType.Integer || providedType === null)
        ) {
          substVal = castToRealExpr(substVal, dae);
        }
        inputSubstitutions.set(inputName, substVal);
      }
    }
  }
  let posIdx = 0;
  let emitShapeMismatchDiag: (() => void) | null = null;
  for (let i = 0; i < fnDae.varCount; i++) {
    if (fnDae.getVarCausality(i) === Causality.Input) {
      const inputName = fnDae.getVarName(i);
      let aid: number | undefined = undefined;
      let argNode: SyntaxNode | undefined = undefined;
      let isFromDefault = false;
      if (namedArgs.has(inputName)) {
        aid = namedArgs.get(inputName)!;
      } else if (posIdx < positionalArgs.length) {
        aid = positionalArgs[posIdx];
        argNode = argNodes[posIdx];
        posIdx++;
      } else if (flattener?.options?.omcCompatibility || namedArgs.size > 0) {
        const defExprId = fnDae.getVarExpression(i);
        if (typeof defExprId === "number" && defExprId >= 0) {
          const compPfx = asDaeExt(fnDae).componentPrefix;
          const rawCallPrefix =
            compPfx ?? (cleanFnName.includes(".") ? cleanFnName.slice(0, cleanFnName.lastIndexOf(".")) : "");
          const callPrefix =
            rawCallPrefix && prefix ? resolveScopedName(rawCallPrefix, prefix, dae) : rawCallPrefix || prefix;
          const defId = copyExprBetweenDaes(fnDae, defExprId, dae, inputSubstitutions, callPrefix);
          if (defId >= 0) {
            aid = defId;
            isFromDefault = true;
          }
        }
        if (
          flattener?.options?.omcCompatibility &&
          aid === undefined &&
          !asDaeExt(fnDae).isOperatorRecord &&
          !fnDae.description?.includes("record constructor") &&
          !fnDae.externalDecl &&
          !dae.extensionMetadata?.["isOldFrontend"]
        ) {
          const callRange = getClauseOrCallDiagRange(node, false);
          dae.diagnostics.push({
            severity: "error",
            code: ModelicaErrorCode.FUNCTION_MISSING_DEFAULT_ARG.code,
            message: ModelicaErrorCode.FUNCTION_MISSING_DEFAULT_ARG.message(inputName),
            range: callRange,
          });
          return -1;
        }
      }
      if (aid !== undefined && aid >= 0) {
        let substVal = aid;
        const expectedShape = fnDae.getVarShape(i) ?? [];
        const cVal = evalDaeExpr(aid, dae);
        if (cVal !== null) {
          if (expectedShape.length === 0 && typeof cVal === "number") {
            const foldedId = addArenaValueAsExpr(dae, cVal);
            if (foldedId >= 0) substVal = foldedId;
          } else if (expectedShape.length > 0 && Array.isArray(cVal)) {
            const foldedId = addArenaValueAsExpr(dae, cVal);
            if (foldedId >= 0) substVal = foldedId;
          }
        }
        if (structuralInputNames.has(inputName) && fnDae.getVarType(i) === VarType.Integer && substVal !== aid) {
          aid = substVal;
        } else if (
          isFromDefault &&
          substVal !== aid &&
          dae.getExprKind(aid) === ExprKind.Call &&
          dae.interner.resolve(dae.getExprData1(aid)) === "fill"
        ) {
          aid = substVal;
        }
        inputSubstitutions.set(inputName, substVal);
        let actualDims = getExprDims(aid, dae, flattener?.db) ?? [];
        if (expectedShape.length === 0 && isScalarRecordCallExpr(aid, dae, flattener?.db, flattener)) {
          actualDims = [];
        }
        if (
          actualDims.length === 0 &&
          expectedShape.length > 0 &&
          dae.getExprKind(aid) === ExprKind.Name &&
          flattener?.db
        ) {
          const vName = dae.interner.resolve(dae.getExprData1(aid)) ?? "";
          const simpleName = vName.includes(".") ? vName.split(".").pop()! : vName;
          const scopeId = flattener.currentClassId ?? flattener.currentRootClassId;
          const resolver = scopeId
            ? (flattener.db.query<NameResolver | null>("resolveName", scopeId) ??
              flattener.db.query<NameResolver | null>("resolveSimpleName", scopeId))
            : null;
          let sym = resolver?.(vName);
          if (!sym && vName.includes(".") && scopeId) {
            const fDb = flattener.db;
            const walkSegments = (startClsId: SymbolId, segs: string[]) => {
              let clsId: SymbolId | undefined = startClsId;
              let found: ReturnType<NameResolver> | undefined;
              for (let si = 0; si < segs.length && clsId !== undefined; si++) {
                const segName = segs[si]!.replace(/\[.*$/, "");
                const els: SymbolId[] = fDb.query<SymbolId[]>("instantiate", clsId) ?? [];
                const compId = els.find((eid) => fDb.symbol(eid)?.name === segName);
                if (compId === undefined) return undefined;
                if (si === segs.length - 1) {
                  found = fDb.symbol(compId) ?? undefined;
                  break;
                }
                const nextCls = fDb.query<SymbolId | { id?: SymbolId | null } | null>("classInstance", compId);
                clsId = typeof nextCls === "number" ? nextCls : (nextCls?.id ?? undefined);
              }
              return found;
            };
            const rawSegs = vName.split(".");
            const roots = [scopeId, flattener.currentRootClassId].filter(
              (r, idx, arr): r is SymbolId => r !== undefined && arr.indexOf(r) === idx,
            );
            for (const rId of roots) {
              for (let drop = 0; drop < rawSegs.length - 1 && !sym; drop++) {
                sym = walkSegments(rId, rawSegs.slice(drop));
              }
              if (sym) break;
            }
            if (!sym && rawSegs.length >= 2) {
              const baseVarIdx = dae.getVarIdxByName(rawSegs[0]!);
              if (baseVarIdx >= 0) {
                const customType = dae.getVarCustomType(baseVarIdx);
                if (customType) {
                  const fnParentScopeId = flattener.currentFlatteningFunctionId
                    ? (fDb.symbol(flattener.currentFlatteningFunctionId)?.parentId ?? undefined)
                    : undefined;
                  const recScopes = [
                    asDaeExt(dae).enclosingScopeId,
                    (flattener as { currentFunctionEnclosingScope?: SymbolId | null }).currentFunctionEnclosingScope ??
                      undefined,
                    fnParentScopeId,
                    scopeId,
                    flattener.currentRootClassId,
                  ].filter((r, idx, arr): r is SymbolId => r !== undefined && arr.indexOf(r) === idx);
                  const shortCustomType = customType.includes(".") ? customType.split(".").pop()! : customType;
                  for (const rSc of recScopes) {
                    const recSym =
                      fDb.query<NameResolver | null>("resolveName", rSc)?.(customType) ??
                      fDb.query<NameResolver | null>("resolveSimpleName", rSc)?.(customType) ??
                      (shortCustomType !== customType
                        ? (fDb.query<NameResolver | null>("resolveSimpleName", rSc)?.(shortCustomType) ?? null)
                        : null);
                    if (recSym) {
                      sym = walkSegments(recSym.id, rawSegs.slice(1));
                      if (sym) break;
                    }
                  }
                }
              }
            }
          }
          if (!sym && !vName.includes(".")) {
            sym = resolver?.(simpleName) ?? flattener.db.byName(simpleName)?.find((s) => s.kind === "Component");
          }
          if (sym && sym.kind === "Component") {
            const rawDims = flattener.db.query<unknown[] | null>("arrayDimensions", sym.id);
            if (Array.isArray(rawDims) && rawDims.length === expectedShape.length) {
              actualDims = rawDims.map(() => -1);
            }
          }
          // Handle array-of-components field projection (e.g. `compositeStep.suspend.reset`
          // where `suspend[nSuspend]` is an array and `reset` is a scalar field) before
          // sibling components have been instantiated in `dae`.
          if (actualDims.length === 0 && vName.includes(".") && dae.getVarIdxByName(vName) < 0) {
            const segs = vName.split(".");
            for (let si = segs.length - 2; si >= 0; si--) {
              const seg = segs[si]!;
              if (!seg || seg.includes("[")) continue;
              const segSym = resolver?.(seg) ?? flattener.db.byName(seg)?.find((s) => s.kind === "Component");
              if (segSym && segSym.kind === "Component") {
                const segDims = flattener.db.query<unknown[] | null>("arrayDimensions", segSym.id);
                if (Array.isArray(segDims) && segDims.length > 0) {
                  actualDims = [...actualDims, ...segDims.map(() => -1)];
                  if (actualDims.length >= expectedShape.length) break;
                }
              }
            }
          }
        }
        const isColonDim = (d: number) => d === -1;
        const shapeMatches =
          expectedShape.length === actualDims.length &&
          expectedShape.every((ed, idx) => isColonDim(ed) || isColonDim(actualDims[idx]!) || ed === actualDims[idx]!);
        if (!shapeMatches) {
          if (!emitShapeMismatchDiag) {
            emitShapeMismatchDiag = () => {
              const printer = new ArenaDAEPrinter({ write: () => {} }, dae, true);
              const callArgsStr = positionalArgs.map((paId) => printer.printExprToString(paId)).join(", ");
              const callExpr = `${cleanFnName || fnName}(${callArgsStr})`;

              let retTypeStr = "Real";
              for (let vi = 0; vi < fnDae.varCount; vi++) {
                if (fnDae.getVarCausality(vi) === Causality.Output) {
                  const vt = fnDae.getVarType(vi);
                  retTypeStr =
                    vt === VarType.Integer
                      ? "Integer"
                      : vt === VarType.Boolean
                        ? "Boolean"
                        : vt === VarType.String
                          ? "String"
                          : "Real";
                  break;
                }
              }

              const callArgSigParts: string[] = [];
              const candArgSigParts: string[] = [];
              let inP = 0;
              for (let vi = 0; vi < fnDae.varCount; vi++) {
                if (fnDae.getVarCausality(vi) === Causality.Input) {
                  const pName = fnDae.getVarName(vi);
                  const expType = fnDae.getVarType(vi);
                  const expShape = fnDae.getVarShape(vi) ?? [];
                  const expTypeName =
                    expType === VarType.Integer
                      ? "Integer"
                      : expType === VarType.Boolean
                        ? "Boolean"
                        : expType === VarType.String
                          ? "String"
                          : "Real";
                  const expShapeStr = expShape.length > 0 ? `[${expShape.join(", ")}]` : "";
                  candArgSigParts.push(`${expTypeName}${expShapeStr} ${pName}`);

                  const provId = positionalArgs[inP];
                  if (provId !== undefined) {
                    const provType = inferArenaExprVarType(dae, provId);
                    const provDims = getExprDims(provId, dae, flattener?.db) ?? [];
                    const provTypeName =
                      provType === VarType.Integer
                        ? "Integer"
                        : provType === VarType.Boolean
                          ? "Boolean"
                          : provType === VarType.String
                            ? "String"
                            : "Real";
                    const provDimsStr = provDims.length > 0 ? `[${provDims.join(", ")}]` : "";
                    callArgSigParts.push(`${provTypeName}${provDimsStr} ${pName}`);
                  }
                  inP++;
                }
              }

              const callSig = `.${cleanFnName || fnName}<function>(${callArgSigParts.join(", ")}) => ${retTypeStr} in component <NO COMPONENT>`;
              const candidateSig = `.${cleanFnName || fnName}<function>(${candArgSigParts.join(", ")}) => ${retTypeStr}`;

              const startB = node.startIndex ?? node.startOffset;
              const endB = node.endIndex ?? node.endOffset;
              dae.diagnostics.push({
                severity: "error",
                code: ModelicaErrorCode.NO_MATCHING_FUNCTION.code,
                message: ModelicaErrorCode.NO_MATCHING_FUNCTION.message(callExpr, callSig, candidateSig),
                range:
                  startB != null && endB != null
                    ? {
                        startOffset: startB,
                        endOffset: endB,
                        startPosition: node.startPosition,
                        endPosition: node.endPosition,
                      }
                    : undefined,
              });
            };
          }
        }

        const expectedType = fnDae.getVarType(i);
        const expectedCustomType = fnDae.getVarCustomType(i);
        const providedType = inferArenaExprVarType(dae, aid);
        let finalType = providedType;
        if (
          shapeMatches &&
          expectedType === VarType.Real &&
          !expectedCustomType &&
          (providedType === VarType.Integer || providedType === null)
        ) {
          aid = castToRealExpr(aid, dae);
          finalType = VarType.Real;
        }
        if (expectedCustomType && flattener?.db) {
          let actualCustomType: string | null = null;
          if (dae.getExprKind(aid) === ExprKind.Name) {
            const vName = dae.interner.resolve(dae.getExprData1(aid)) ?? "";
            const vIdx = dae.getVarIdxByName(vName);
            actualCustomType = (vIdx >= 0 ? dae.getVarCustomType(vIdx) : null) ?? null;
            if (!actualCustomType && vName) {
              const scopeId = flattener.currentClassId ?? flattener.currentRootClassId;
              const resolver = scopeId
                ? (flattener.db.query<NameResolver | null>("resolveSimpleName", scopeId) ??
                  flattener.db.query<NameResolver | null>("resolveName", scopeId))
                : null;
              const segs = vName.split(".");
              let curSym = resolver?.(segs[0]!) ?? null;
              for (let si = 1; si < segs.length && curSym; si++) {
                const clsId = flattener.db.query<number | null>("classInstance", curSym.id);
                curSym = clsId
                  ? (flattener.db.query<NameResolver | null>("resolveSimpleName", clsId)?.(segs[si]!) ?? null)
                  : null;
              }
              if (curSym && curSym.kind === "Component") {
                actualCustomType =
                  flattener.db.query<string | null>("typeSpecifier", curSym.id)?.trim()?.replace(/^\./, "") ?? null;
              }
            }
          } else if (dae.getExprKind(aid) === ExprKind.Call) {
            const cName = dae.interner.resolve(dae.getExprData1(aid)) ?? "";
            if (cName && !cName.startsWith("/*")) {
              const cDae = dae.getFunction(cName);
              if (cDae?.description?.includes("record constructor")) {
                actualCustomType = cName;
              }
            }
          }
          const cleanExp = expectedCustomType.replace(/^\./, "");
          const cleanAct = actualCustomType?.replace(/^\./, "") ?? null;
          if (cleanAct && cleanAct !== cleanExp) {
            const fnScope = asDaeExt(fnDae).symId
              ? (flattener.db.symbol(asDaeExt(fnDae).symId!)?.parentId ?? flattener.currentRootClassId)
              : flattener.currentRootClassId;
            const callerScope = flattener.currentClassId ?? flattener.currentRootClassId;
            const expSym =
              (fnScope
                ? (flattener.db.query<NameResolver | null>("resolveName", fnScope)?.(cleanExp) ?? null)
                : null) ?? resolveQualified(flattener.db, cleanExp);
            const actSym =
              (callerScope
                ? (flattener.db.query<NameResolver | null>("resolveName", callerScope)?.(cleanAct) ?? null)
                : null) ?? resolveQualified(flattener.db, cleanAct);
            const isSameOrSubtype = (() => {
              if (expSym && actSym && expSym.id === actSym.id) return true;
              if (!expSym || !actSym) return false;
              const expTargets = new Set<number>([expSym.id]);
              let expCur: number | null = expSym.id;
              const expSeen = new Set<number>();
              while (expCur !== null && !expSeen.has(expCur)) {
                expSeen.add(expCur);
                const shortSpec = getShortClassSpecifierNode(
                  flattener.db.cstNode(expCur) as SyntaxNode | null | undefined,
                );
                if (!shortSpec) break;
                const base: { id: number } | null = flattener.db.query<{ id: number } | null>(
                  "resolvedBaseClass",
                  expCur,
                );
                if (!base) break;
                expTargets.add(base.id);
                expCur = base.id;
              }
              const q = [actSym.id];
              const seen = new Set<number>();
              while (q.length > 0) {
                const cur = q.shift()!;
                if (expTargets.has(cur)) return true;
                if (seen.has(cur)) continue;
                seen.add(cur);
                const shortSpec = getShortClassSpecifierNode(
                  flattener.db.cstNode(cur) as SyntaxNode | null | undefined,
                );
                if (shortSpec) {
                  const base: { id: number } | null = flattener.db.query<{ id: number } | null>(
                    "resolvedBaseClass",
                    cur,
                  );
                  if (base) q.push(base.id);
                }
                for (const ch of flattener.db.childrenOf(cur)) {
                  if (ch.kind === "Extends") {
                    const base = flattener.db.query<{ id: number } | null>("resolvedBaseClass", ch.id);
                    if (base) q.push(base.id);
                  }
                }
              }
              return false;
            })();
            if (!isSameOrSubtype) {
              const range = getStmtOrEqDiagRange(node, { alwaysReturnObject: true });
              const argText = argNode?.text?.trim() ?? "...";
              const callText = `${cleanFnName || fnName}(${inputName}=${argText})`;
              dae.diagnostics.push({
                severity: "error",
                code: ModelicaErrorCode.FUNCTION_ARG_TYPE_MISMATCH.code,
                message: ModelicaErrorCode.FUNCTION_ARG_TYPE_MISMATCH.message(
                  callText,
                  String(newArgExprIds.length + 1),
                  cleanAct,
                  cleanExp,
                ),
                range,
              });
              return -1;
            }
          }
        }
        if (
          finalType !== null &&
          !isAssignableType(finalType, expectedType, { intEnumConversion: flattener?.options?.intEnumConversion })
        ) {
          const range = getStmtOrEqDiagRange(node, { alwaysReturnObject: true });
          const argText = argNode?.text?.trim() ?? "...";
          const callText = `${cleanFnName || fnName}(${inputName}=${argText})`;
          dae.diagnostics.push({
            severity: "error",
            code: ModelicaErrorCode.FUNCTION_ARG_TYPE_MISMATCH.code,
            message: ModelicaErrorCode.FUNCTION_ARG_TYPE_MISMATCH.message(
              callText,
              String(newArgExprIds.length + 1),
              varTypeName(finalType),
              varTypeName(expectedType),
            ),
            range,
          });
          return -1;
        }
        newArgExprIds.push(aid);
      }
    }
  }
  if (emitShapeMismatchDiag) {
    let vecFnName =
      flattener?.options?.omcCompatibility && fnDae.name.includes(".") ? fnDae.name : cleanFnName || fnName;
    if (vecFnName.startsWith("Modelica.Math.")) {
      const shortMath = vecFnName.slice("Modelica.Math.".length);
      if (SCALAR_VECTORIZABLE_FUNCTIONS.has(shortMath)) {
        vecFnName = shortMath;
      }
    }
    const vecId = vectorizeFunctionCall(vecFnName, newArgExprIds, dae, flattener, db, fnDae);
    if (vecId !== null) {
      asDaeExt(fnDae).wasCalled = true;
      return vecId;
    }
    (emitShapeMismatchDiag as () => void)();
    return -1;
  }
  argExprIds = newArgExprIds;

  // Verify that formal parameters declared with `constant` variability receive constant arguments
  if (!asDaeExt(fnDae).isOperatorRecord && !fnDae.description?.includes("record constructor")) {
    let inputParamIdx = 0;
    for (let i = 0; i < fnDae.varCount; i++) {
      if (fnDae.getVarCausality(i) === Causality.Input) {
        const reqVariability = fnDae.getVarVariability(i);
        if (reqVariability === Variability.Constant) {
          const actualArgId = argExprIds[inputParamIdx];
          if (actualArgId !== undefined && exprContainsNonConstantRef(actualArgId, dae)) {
            const paramName = fnDae.getVarName(i);
            const argNode = argNodes[inputParamIdx];
            const argText = argNode?.text?.trim() ?? dae.interner.resolve(dae.getExprData1(actualArgId)) ?? "";
            const funcName = cleanFnName || fnDae.name;

            let compClause: SyntaxNode | null | undefined = node;
            while (
              compClause &&
              compClause.type !== "component_clause" &&
              compClause.type !== "simple_equation" &&
              !compClause.type?.endsWith("_equation") &&
              compClause.type !== "statement"
            ) {
              compClause = compClause.parent;
            }
            const diagNode = compClause ?? node;
            const startB = diagNode?.startIndex ?? diagNode?.startOffset;
            const endB = diagNode?.endIndex ?? diagNode?.endOffset;
            dae.diagnostics.push({
              severity: "error",
              code: ModelicaErrorCode.FUNCTION_ARG_VARIABILITY.code,
              message: ModelicaErrorCode.FUNCTION_ARG_VARIABILITY.message(paramName, argText, funcName, "constant"),
              range: {
                startOffset: startB,
                endOffset: endB,
                startPosition: diagNode?.startPosition,
                endPosition: diagNode?.endPosition,
              },
            });
            return -1;
          }
        }
        inputParamIdx++;
      }
    }
  }

  if (flattener?.options?.omcCompatibility && fnDae.name.endsWith("Vectors.interpolate") && argExprIds.length > 0) {
    const firstArg = argExprIds[0];
    if (firstArg !== undefined && firstArg >= 0 && dae.getExprKind(firstArg) === ExprKind.ArrayCtor) {
      const elems = getArrayCtorElements(firstArg, dae);
      const literalElems: number[] = [];
      let allLiterals = true;
      for (const e of elems) {
        const val = evalDaeExpr(e, dae);
        if (typeof val === "number") {
          literalElems.push(dae.addRealLiteral(val));
        } else {
          allLiterals = false;
          break;
        }
      }
      if (allLiterals && literalElems.length === elems.length) {
        argExprIds[0] = dae.addArrayCtorExpr(literalElems);
      }
    }
  }

  // Attempt compile-time constant evaluation (evaluateArenaFunctionCall) when all arguments
  // are constant, or inline single-assignment pure functions (isEarlyInline).
  if (!asDaeExt(fnDae).isOperatorRecord && !fnDae.description?.includes("record constructor")) {
    let hasOutputExpr = false;
    for (let i = 0; i < fnDae.varCount; i++) {
      if (fnDae.getVarCausality(i) === Causality.Output) {
        const expr = fnDae.getVarExpression(i);
        if (typeof expr === "number" && expr >= 0) {
          hasOutputExpr = true;
          break;
        }
      }
    }

    let allConstant = true;
    const constArgs: ArenaValue[] = [];
    for (const aid of argExprIds) {
      let evalAid = aid;
      if (dae.getExprKind(aid) === ExprKind.Name) {
        const vName = dae.interner.resolve(dae.getExprData1(aid));
        const expanded = vName ? expandVarToArrayCtor(vName, dae) : null;
        if (expanded !== null) evalAid = expanded;
      }
      if (exprContainsNonConstantRef(evalAid, dae)) {
        allConstant = false;
        break;
      }
      const cVal = evalDaeExpr(evalAid, dae);
      if (cVal === null) {
        allConstant = false;
        break;
      }
      constArgs.push(cVal);
    }

    if (
      flattener?.options?.omcCompatibility &&
      Boolean(getDaeExtMeta(dae)?.hasOldInstOption) &&
      !asDaeExt(fnDae).isBeingFlattened &&
      !asDaeExt(fnDae).isRecursive &&
      (!asDaeExt(fnDae).symId || !flattener?.activeFlatteningFunctionIds?.has(asDaeExt(fnDae).symId!)) &&
      fnDae.eqCount === 0 &&
      fnDae.algorithmSections.length === 0 &&
      !fnDae.externalDecl &&
      !fnDae.name.endsWith("Utilities.automaticLocalSeed") &&
      !hasOutputExpr &&
      argExprIds.every((aid) => evalDaeExpr(aid, dae) !== null)
    ) {
      let firstOutputType: VarType | null = null;
      let firstOutputHasArrayDims = false;
      let outputCount = 0;
      for (let i = 0; i < fnDae.varCount; i++) {
        if (fnDae.getVarCausality(i) === Causality.Output) {
          if (outputCount === 0) {
            firstOutputType = fnDae.getVarType(i);
            firstOutputHasArrayDims = (fnDae.getVarShape(i)?.length ?? 0) > 0;
          }
          outputCount++;
        }
      }
      if (
        outputCount === 1 &&
        firstOutputType !== null &&
        !firstOutputHasArrayDims &&
        cleanFnName !== "equalityConstraint"
      ) {
        asDaeExt(fnDae).wasCalled = true;
        if (firstOutputType === VarType.Integer) return dae.addIntLiteral(0);
        if (firstOutputType === VarType.Boolean) return dae.addBoolLiteral(false);
        if (firstOutputType === VarType.String) return dae.addStringLiteral("");
        return dae.addRealLiteral(0.0);
      }
    }

    if (
      (fnDae.name === "Modelica.ComplexMath.fromPolar" || cleanFnName === "Modelica.ComplexMath.fromPolar") &&
      allConstant &&
      constArgs.length >= 2 &&
      typeof constArgs[0] === "number" &&
      typeof constArgs[1] === "number"
    ) {
      asDaeExt(fnDae).wasCalled = true;
      const len = constArgs[0];
      const phi = constArgs[1];
      return dae.addCallExpr("Complex", [
        dae.addRealLiteral(len * Math.cos(phi)),
        dae.addRealLiteral(len * Math.sin(phi)),
      ]);
    }

    const isFramesNullRotation =
      Boolean(flattener?.options?.omcCompatibility) &&
      !getDaeExtMeta(dae)?.["isOldFrontend"] &&
      (fnDae.name === "Modelica.Mechanics.MultiBody.Frames.nullRotation" ||
        fnDae.name.endsWith(".Frames.nullRotation"));
    if (
      allConstant &&
      !isFramesNullRotation &&
      !asDaeExt(fnDae).isExplicitImpure &&
      !asDaeExt(fnDae).isBeingFlattened &&
      (!asDaeExt(fnDae).symId || !flattener?.activeFlatteningFunctionIds?.has(asDaeExt(fnDae).symId!))
    ) {
      try {
        const fnInternId = typeof fnName === "string" ? dae.interner.intern(fnName) : fnName;
        const outVal = evaluateArenaFunctionCall(
          dae,
          fnInternId,
          constArgs,
          db,
          flattener?.currentRootClassId ?? undefined,
        );
        if (outVal !== null && outVal !== undefined && !(typeof outVal === "number" && Number.isNaN(outVal))) {
          asDaeExt(fnDae).wasCalled = true;
          let outputCount = 0;
          let firstOutputType: VarType | null = null;
          let firstOutputCustomType: string | null = null;
          let firstOutputIsScalar = true;
          const outputTypes: VarType[] = [];
          for (let i = 0; i < fnDae.varCount; i++) {
            if (fnDae.getVarCausality(i) === Causality.Output) {
              if (outputCount === 0) {
                firstOutputType = fnDae.getVarType(i);
                firstOutputCustomType = fnDae.getVarCustomType(i) ?? null;
                firstOutputIsScalar = (fnDae.getVarShape(i)?.length ?? 0) === 0;
              }
              outputTypes.push(fnDae.getVarType(i));
              outputCount++;
            }
          }
          if (tupleContext && Array.isArray(outVal) && outputCount > 1) {
            const tupleElemExprIds: number[] = [];
            for (let i = 0; i < outVal.length; i++) {
              const elemId = addArenaValueAsExpr(dae, outVal[i], outputTypes[i] ?? undefined);
              if (elemId >= 0) tupleElemExprIds.push(elemId);
            }
            if (tupleElemExprIds.length === outVal.length) {
              return dae.addTupleExpr(tupleElemExprIds);
            }
          }
          const firstVal = Array.isArray(outVal) && outputCount > 1 ? outVal[0] : outVal;
          if (firstOutputCustomType && firstOutputIsScalar && Array.isArray(firstVal)) {
            const leafCtor = firstOutputCustomType.includes(".")
              ? firstOutputCustomType.split(".").pop()!
              : firstOutputCustomType;
            let ctorFn =
              dae.getFunction(firstOutputCustomType) ??
              dae.getFunction(leafCtor) ??
              fnDae.getFunction(firstOutputCustomType) ??
              fnDae.getFunction(leafCtor);
            if (!ctorFn) {
              const suffix = `.${leafCtor}`;
              for (const sDae of [fnDae, dae, asDaeExt(dae).parentDae]) {
                if (!sDae?.functions) continue;
                for (const candFn of sDae.functions.values()) {
                  if (
                    candFn.description?.includes("record constructor") &&
                    (candFn.name === firstOutputCustomType || candFn.name === leafCtor || candFn.name.endsWith(suffix))
                  ) {
                    ctorFn = candFn;
                    break;
                  }
                }
                if (ctorFn) break;
              }
            }
            const fieldTypes: VarType[] = [];
            if (ctorFn) {
              for (let vi = 0; vi < ctorFn.varCount; vi++) {
                if (!ctorFn.isVarRemoved(vi) && ctorFn.getVarCausality(vi) === Causality.Input) {
                  fieldTypes.push(ctorFn.getVarType(vi));
                }
              }
            }
            const ctorElemIds = firstVal.map((v, idx) => addArenaValueAsExpr(dae, v, fieldTypes[idx]));
            if (ctorElemIds.every((id) => id >= 0)) {
              return dae.addCallExpr(ctorFn?.name || firstOutputCustomType, ctorElemIds);
            }
          }
          const inlinedId = addArenaValueAsExpr(dae, firstVal, firstOutputType ?? undefined);
          if (inlinedId >= 0) return inlinedId;
        }
      } catch (err: unknown) {
        const evalErr = err as EvalErrorLike | null | undefined;
        if (
          evalErr?.code === 4009 ||
          evalErr?.message?.includes("causes a cyclic dependency") ||
          evalErr?.message?.includes("assert triggered:") ||
          evalErr?.message?.includes("limit (--eval")
        ) {
          let compClause: SyntaxNode | null | undefined = node;
          while (compClause && compClause.type !== "component_clause") {
            compClause = compClause.parent;
          }
          const diagNode = compClause ?? node;
          const startB = evalErr.range?.startOffset ?? diagNode?.startIndex ?? diagNode?.startOffset;
          const endB = evalErr.range?.endOffset ?? diagNode?.endIndex ?? diagNode?.endOffset;
          dae.diagnostics.push({
            severity: "error",
            code: evalErr?.code ?? 0,
            message: evalErr.message ?? "",
            range: {
              startOffset: startB,
              endOffset: endB,
              startPosition: evalErr.range?.startPosition ?? diagNode?.startPosition,
              endPosition: evalErr.range?.endPosition ?? diagNode?.endPosition,
            },
          });
          return -1;
        }
        // ignore evaluation error and fall back to call expression
      }
    }

    if (
      !asDaeExt(fnDae).isExplicitImpure &&
      !asDaeExt(fnDae).isBeingFlattened &&
      !asDaeExt(fnDae).isRecursive &&
      (!asDaeExt(fnDae).symId || !flattener?.activeFlatteningFunctionIds?.has(asDaeExt(fnDae).symId!)) &&
      asDaeExt(fnDae).isEarlyInline &&
      fnDae.stmtCount === 1 &&
      fnDae.getStmtKind(0) === StmtKind.Assignment
    ) {
      const subs = new Map<string, number>();
      let inputIdx = 0;
      for (let i = 0; i < fnDae.varCount; i++) {
        if (fnDae.getVarCausality(i) === Causality.Input) {
          const inName = fnDae.getVarName(i);
          if (inputIdx < argExprIds.length) {
            subs.set(inName, argExprIds[inputIdx]!);
          }
          inputIdx++;
        }
      }
      const rhsExprId = fnDae.getStmtLeft(0);
      if (rhsExprId >= 0) {
        const inlinedId = copyExprBetweenDaes(fnDae, rhsExprId, dae, subs);
        if (inlinedId >= 0) {
          asDaeExt(fnDae).wasInlined = true;
          return inlinedId;
        }
      }
    }
  }

  let outCount = 0;
  for (let i = 0; i < fnDae.varCount; i++) {
    if (fnDae.getVarCausality(i) === Causality.Output) outCount++;
  }
  let targetFnCallName =
    fnDae.externalDecl && fnDae.externalDecl.includes('"builtin"')
      ? typeof fnName === "string"
        ? fnName
        : fnDae.name.split(".").pop()!
      : fnDae.name;
  if (dae.extensionMetadata?.["isOldFrontend"] && fnDae.externalDecl) {
    const extCall = extractExternalBuiltinCall(fnDae.externalDecl);
    if (extCall && extCall.hasNonEmptyArg && (extCall.fnName === "sin" || extCall.fnName === "cos")) {
      targetFnCallName = extCall.fnName;
    }
  }
  const isOldFeForArgs = Boolean(
    dae.extensionMetadata?.["isOldFrontend"] ||
    flattener?.isOldFrontend ||
    flattener?.currentRootDae?.extensionMetadata?.["isOldFrontend"],
  );
  const tryCollapseWholeArrayArg = (argId: number): number => {
    if (isOldFeForArgs || dae.getExprKind(argId) !== ExprKind.ArrayCtor) return argId;
    const elems = getArrayCtorElements(argId, dae);
    if (elems.length === 0) return argId;
    // 1D whole-array check: {base[1], ..., base[N]}
    if (dae.getExprKind(elems[0]!) === ExprKind.Name) {
      const firstName = dae.interner.resolve(dae.getExprData1(elems[0]!));
      const m = firstName?.match(/^(.+)\[1\]$/);
      if (!m) return argId;
      const base = m[1]!;
      for (let i = 0; i < elems.length; i++) {
        if (dae.getExprKind(elems[i]!) !== ExprKind.Name) return argId;
        if (dae.interner.resolve(dae.getExprData1(elems[i]!)) !== `${base}[${i + 1}]`) return argId;
      }
      // Ensure it's the whole array (not a slice like v[1:2] of a larger array)
      if (dae.getVarIdxByName(`${base}[${elems.length + 1}]`) >= 0) return argId;
      return dae.addExpression(ExprKind.Name, dae.interner.intern(base));
    }
    // 2D whole-array check: {{base[1,1], ..., base[1,C]}, ..., {base[R,1], ..., base[R,C]}}
    if (dae.getExprKind(elems[0]!) === ExprKind.ArrayCtor) {
      const row0 = getArrayCtorElements(elems[0]!, dae);
      if (row0.length === 0 || dae.getExprKind(row0[0]!) !== ExprKind.Name) return argId;
      const firstName = dae.interner.resolve(dae.getExprData1(row0[0]!));
      const m = firstName?.match(/^(.+)\[1,1\]$/);
      if (!m) return argId;
      const base = m[1]!;
      const numRows = elems.length;
      const numCols = row0.length;
      for (let r = 0; r < numRows; r++) {
        if (dae.getExprKind(elems[r]!) !== ExprKind.ArrayCtor) return argId;
        const row = getArrayCtorElements(elems[r]!, dae);
        if (row.length !== numCols) return argId;
        for (let c = 0; c < numCols; c++) {
          if (dae.getExprKind(row[c]!) !== ExprKind.Name) return argId;
          if (dae.interner.resolve(dae.getExprData1(row[c]!)) !== `${base}[${r + 1},${c + 1}]`) return argId;
        }
      }
      if (
        dae.getVarIdxByName(`${base}[${numRows + 1},1]`) >= 0 ||
        dae.getVarIdxByName(`${base}[1,${numCols + 1}]`) >= 0
      ) {
        return argId;
      }
      return dae.addExpression(ExprKind.Name, dae.interner.intern(base));
    }
    return argId;
  };
  let inIdx = 0;
  for (let vi = 0; vi < fnDae.varCount; vi++) {
    if (fnDae.getVarCausality(vi) === Causality.Input) {
      if (inIdx < argExprIds.length) {
        argExprIds[inIdx] = tryCollapseWholeArrayArg(argExprIds[inIdx]!);
        const expectedType = fnDae.getVarType(vi);
        if (expectedType === VarType.Real && !fnDae.getVarCustomType(vi) && !isRealExpr(argExprIds[inIdx]!, dae)) {
          argExprIds[inIdx] = castToRealExpr(argExprIds[inIdx]!, dae);
        }
      }
      inIdx++;
    }
  }
  let callExprId = dae.addCallExpr(targetFnCallName, argExprIds);
  if (outCount > 1 && !tupleContext) {
    callExprId = dae.addSubscriptExpr(callExprId, [dae.addIntLiteral(1)]);
  }
  return callExprId;
}

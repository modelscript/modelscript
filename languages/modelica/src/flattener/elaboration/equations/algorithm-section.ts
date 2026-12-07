// SPDX-License-Identifier: AGPL-3.0-or-later

import { StringWriter } from "@modelscript/dsl/utils";
import {
  ArenaDAEPrinter,
  BinOp,
  Causality,
  ExprKind,
  inferArenaExprVarType,
  simplifyArenaExpr,
  StmtKind,
  UnaryOp,
  Variability,
  VarType,
  varTypeName,
  type SymbolEntry,
  type SymbolId,
} from "@modelscript/runtime";
import { Cst, type SyntaxNode } from "../../../../src-gen/bindings.js";
import { ModelicaErrorCode } from "../../../errors.js";
import {
  isSignedAsciiIntText,
  stripArraySubscripts,
  tokenizeCommentStrippedWords,
} from "../../expressions/cst-utils.js";
import { ensureCstRealConstantsResolved } from "../../expressions/eval.js";
import {
  castToRealExpr,
  evalDaeExpr,
  evaluateEnumRange,
  getArrayCtorElements,
  getExprDims,
  isRealExpr,
} from "../../expressions/index.js";
import { getFlatteningState, getNamedArrayShape } from "../../support/state.js";
import { formatQualifiedIntArgCallFromCst, hasCommandLineOptionInCst, isReinitCallNode } from "./cst-helpers.js";
import { isStaticTrueAssert } from "./function-call-eq.js";
import type { EquationCstNode, EquationWalkContext, FlattenOptionsWithNonStd, SymbolMetaLike } from "./types.js";

export function lowerAlgorithmSection(
  ctx: EquationWalkContext,
  node: EquationCstNode,
  substitutions: Map<string, number | string> | undefined,
  isInitial: boolean | undefined,
): void {
  const { flattener, db, prefix, dae } = ctx;
  const state = getFlatteningState(dae);
  state.hasAlgorithmSection = true;
  const prevInAlg = state.inAlgorithmSection;
  state.inAlgorithmSection = true;
  const secStart = dae.stmtCount;
  const isInitAlg =
    (node.text?.trim()?.startsWith("initial") ?? false) ||
    (node.children || []).some(
      (c: SyntaxNode) => c.text?.trim() === "initial" || c.type === '"initial"' || c.type === "initial",
    );
  const isOldFrontend = Boolean(flattener.isOldFrontend || dae.extensionMetadata?.["isOldFrontend"]);
  const isNewInstOmc = Boolean(flattener.options.omcCompatibility && !isOldFrontend);

  let currentBlockCount = 0;
  const emitAndCount = (fn: () => void): number => {
    const saved = currentBlockCount;
    currentBlockCount = 0;
    try {
      fn();
      return currentBlockCount;
    } finally {
      currentBlockCount = saved;
    }
  };

  const isStaticOrFinalRefExpr = (id: number, visited = new Set<number>()): boolean => {
    if (id < 0 || visited.has(id)) return false;
    visited.add(id);
    const kind = dae.getExprKind(id);
    if (
      kind === ExprKind.IntLiteral ||
      kind === ExprKind.RealLiteral ||
      kind === ExprKind.BoolLiteral ||
      kind === ExprKind.StringLiteral ||
      kind === ExprKind.EnumLiteral
    ) {
      return true;
    }
    if (kind === ExprKind.Name) {
      const name = dae.interner.resolve(dae.getExprData1(id));
      if (!name) return false;
      if (name === "true" || name === "false") return true;
      const vIdx = dae.lookupVariable(name);
      if (vIdx < 0) return false;
      const v = dae.getVarVariability(vIdx);
      if (v === Variability.Constant) return true;
      const evalParams =
        state.evaluatedParams ?? (dae.extensionMetadata?.["evaluatedParams"] as Set<string> | undefined);
      return (
        v === Variability.Parameter &&
        (dae.isVarFinal(vIdx) || Boolean(evalParams?.has(name)) || dae.getVarType(vIdx) === VarType.Enumeration)
      );
    }
    if (kind === ExprKind.Unary || kind === ExprKind.Negate) {
      return isStaticOrFinalRefExpr(dae.getExprLeft(id), visited);
    }
    if (kind === ExprKind.Binary) {
      return (
        isStaticOrFinalRefExpr(dae.getExprLeft(id), visited) && isStaticOrFinalRefExpr(dae.getExprRight(id), visited)
      );
    }
    if (kind === ExprKind.Call) {
      const fn = dae.interner.resolve(dae.getExprData1(id));
      const argCount = dae.getExprRight(id);
      if ((fn === "noEvent" || fn === ".noEvent") && argCount === 1) {
        return isStaticOrFinalRefExpr(dae.getExprLeft(id), visited);
      }
      if ((fn === "smooth" || fn === ".smooth") && argCount === 2) {
        return isStaticOrFinalRefExpr(dae.getExprRight(id), visited);
      }
      return false;
    }
    return false;
  };

  const foldFinalScalarExpr = (id: number): number => {
    if (!isNewInstOmc || id < 0 || !isStaticOrFinalRefExpr(id)) return id;
    const val = evalDaeExpr(id, dae);
    if (typeof val === "boolean") {
      return dae.addExpression(ExprKind.BoolLiteral, val ? 1 : 0);
    }
    if (typeof val === "number" && Number.isFinite(val)) {
      if (Number.isInteger(val) && !isRealExpr(id, dae)) {
        return dae.addIntLiteral(val);
      }
      return dae.addRealLiteral(val);
    }
    return id;
  };

  const foldFinalRangeExpr = (rangeId: number): number => {
    if (!isNewInstOmc || rangeId < 0) return rangeId;
    const kind = dae.getExprKind(rangeId);
    if (kind === ExprKind.Binary && (dae.getExprData1(rangeId) as BinOp) === BinOp.Colon) {
      const l = dae.getExprLeft(rangeId);
      const r = dae.getExprRight(rangeId);
      const nl = foldFinalScalarExpr(l);
      const nr = foldFinalScalarExpr(r);
      if (nl !== l || nr !== r) {
        return dae.addBinaryExpr(BinOp.Colon, nl, nr);
      }
    } else if (kind === ExprKind.Range) {
      const s = dae.getExprData1(rangeId);
      const step = dae.getExprLeft(rangeId);
      const e = dae.getExprRight(rangeId);
      const ns = foldFinalScalarExpr(s);
      const nstep = step >= 0 ? foldFinalScalarExpr(step) : step;
      const ne = foldFinalScalarExpr(e);
      if (ns !== s || nstep !== step || ne !== e) {
        return dae.addExpression(ExprKind.Range, ns, nstep, ne);
      }
    }
    return rangeId;
  };

  const emitProcedureCall = (sNode: SyntaxNode, rawCallId: number, inInitialContext: boolean): void => {
    let callId = rawCallId;
    if (isNewInstOmc && callId >= 0 && dae.getExprKind(callId) === ExprKind.Call) {
      const callee = dae.interner.resolve(dae.getExprData1(callId));
      if (callee === "assert") {
        const argCount = dae.getExprRight(callId);
        const firstArg = argCount > 0 ? dae.getExprLeft(callId) : -1;
        if (firstArg >= 0 && dae.getExprKind(firstArg) !== ExprKind.BoolLiteral && isStaticOrFinalRefExpr(firstArg)) {
          const ev = evalDaeExpr(firstArg, dae);
          if (typeof ev === "boolean") {
            const restArgs: number[] = [];
            for (let a = 1; a < argCount; a++) {
              restArgs.push(dae.getExprLeft(callId + a));
            }
            callId = dae.addCallExpr("assert", [dae.addExpression(ExprKind.BoolLiteral, ev ? 1 : 0), ...restArgs]);
          }
        }
      }
    }
    if (!(isInitial || isInitAlg || inInitialContext) && isStaticTrueAssert(callId, dae)) {
      return;
    }
    const sId = dae.addStatement(StmtKind.ProcedureCall, callId);
    currentBlockCount++;
    state.stmtRanges.set(sId, {
      startOffset: sNode.startIndex ?? sNode.startOffset,
      endOffset: sNode.endIndex ?? sNode.endOffset,
      startPosition: sNode.startPosition,
      endPosition: sNode.endPosition,
    });
  };

  const isInitialCondition = (condId: number): boolean => {
    if (condId < 0 || dae.getExprKind(condId) !== ExprKind.Call) return false;
    const fn = dae.interner.resolve(dae.getExprData1(condId));
    return fn === "initial" || fn === ".initial";
  };

  // Recursively unwraps generic `statement` / `statement_or_procedure` CST wrappers
  // into concrete executable statement CST nodes while preserving multi-output
  // tuple assignments `(a, b) := fn(...)` and standalone procedure calls.
  const extractExecutableStmts = (n: SyntaxNode | null | undefined): SyntaxNode[] => {
    if (!n) return [];
    const text = n.text?.trim() ?? "";
    if (
      n.type === "assignment_statement" ||
      n.type === "when_statement" ||
      n.type === "for_statement" ||
      n.type === "while_statement" ||
      n.type === "if_statement" ||
      n.type === "function_call" ||
      n.type === "break" ||
      n.type === '"break"' ||
      text === "break" ||
      n.type === "return" ||
      n.type === '"return"' ||
      text === "return"
    ) {
      return [n];
    }
    if (n.type === "statement" || n.type === "statement_or_procedure") {
      if ((n.children || []).some((c: SyntaxNode) => c.type === "output_expression_list")) {
        return [n];
      }
      const hasAssign = (n.children || []).some((c: SyntaxNode) => c.text?.trim() === ":=" || c.type === ":=");
      const hasCallArgs = (n.children || []).some(
        (c: SyntaxNode) => c.type === "function_call_args" || c.text?.trim() === "(",
      );
      if (!hasAssign && hasCallArgs) {
        return [n];
      }
      const res: SyntaxNode[] = [];
      for (const c of n.children || []) {
        if (c.type !== "description" && c.type !== ";" && c.text?.trim() !== ";") {
          res.push(...extractExecutableStmts(c));
        }
      }
      return res;
    }
    return [];
  };

  // Lowers a single imperative statement CST node into `DAEBuilder` statement arena entries.
  const lowerStatement = (sNode: SyntaxNode, inInitialContext = false): void => {
    if (!sNode) return;

    // Validate `reinit(v, expr)`: forbidden inside algorithm sections by MLS §12.2
    // unless `--allowNonStandardModelica=reinitInAlgorithms` is active.
    if (isReinitCallNode(sNode)) {
      const sText = (sNode.text ?? "").trim();
      let allowsReinitInAlg =
        Boolean(dae.extensionMetadata?.["isOldFrontend"]) ||
        Boolean(
          (flattener.options as FlattenOptionsWithNonStd)?.allowNonStandardModelica?.includes("reinitInAlgorithms"),
        );
      if (!allowsReinitInAlg) {
        let rootP: SyntaxNode | null | undefined = sNode;
        while (rootP?.parent) rootP = rootP.parent;
        allowsReinitInAlg = hasCommandLineOptionInCst(rootP, "reinitInAlgorithms");
      }
      if (!allowsReinitInAlg) {
        let startB = sNode.startIndex ?? sNode.startOffset;
        let endB = sNode.endIndex ?? sNode.endOffset;
        if (endB != null && sText.endsWith(";")) endB -= 1;
        dae.diagnostics.push({
          severity: "error",
          code: ModelicaErrorCode.REINIT_IN_ALGORITHM.code,
          message: ModelicaErrorCode.REINIT_IN_ALGORITHM.message(),
          range: {
            startOffset: startB,
            endOffset: endB,
            startPosition: sNode.startPosition,
            endPosition: sNode.endPosition,
          },
        });
        return;
      }
    }

    // Handle wrapper `statement` nodes: either multi-output tuple assignments
    // `(y1, y2) := fn(x)` or standalone procedure call statements `proc(x)`.
    if (sNode.type === "statement" || sNode.type === "statement_or_procedure") {
      const outList = (sNode.children || []).find((c: SyntaxNode) => c.type === "output_expression_list");
      const fnCall = (sNode.children || []).find((c: SyntaxNode) => c.type === "function_call");
      if (outList && fnCall) {
        // Extract comma-separated LHS target expressions, preserving null slots for wildcards.
        const rawTargets: (SyntaxNode | null)[] = [];
        let currentExpr: SyntaxNode | null = null;
        for (const k of outList.children || []) {
          if (k.type === "," || k.text?.trim() === ",") {
            rawTargets.push(currentExpr);
            currentExpr = null;
          } else if (k.type === "expression" || k.type === "component_reference") {
            currentExpr = k;
          }
        }
        rawTargets.push(currentExpr);
        let stmtText = sNode.text?.trim() ?? "";
        if (stmtText.endsWith(";")) stmtText = stmtText.slice(0, -1).trim();
        // Verify that none of the tuple LHS targets are read-only parameters or constants
        // (except `fixed=false` parameters inside `initial algorithm`).
        for (const rt of rawTargets) {
          if (!rt) continue;
          const rText = rt.text?.trim() ?? "";
          const vIdx = dae.getVarIdxByName(prefix ? `${prefix}.${rText}` : rText);
          if (vIdx >= 0) {
            const vari = dae.getVarVariability(vIdx);
            if (vari === Variability.Parameter || vari === Variability.Constant) {
              const isFixed = dae.getVarAttr(vIdx, "fixed");
              const isExplicitFalse =
                isFixed !== undefined &&
                isFixed >= 0 &&
                dae.getExprKind(isFixed) === ExprKind.BoolLiteral &&
                dae.getExprData1(isFixed) === 0;
              if ((isInitial || isInitAlg) && isExplicitFalse && vari === Variability.Parameter) {
                continue;
              }
              let fixedStr = "";
              if (
                isFixed !== undefined &&
                isFixed >= 0 &&
                dae.getExprKind(isFixed) === ExprKind.BoolLiteral &&
                dae.getExprData1(isFixed) === 1
              ) {
                fixedStr = "(fixed=true)";
              } else if (vari === Variability.Parameter) {
                fixedStr = "(fixed=true)";
              }
              const formattedCall = formatQualifiedIntArgCallFromCst(
                stmtText,
                fnCall,
                flattener.currentRootClassId ? db.symbol(flattener.currentRootClassId)?.name : undefined,
              );
              const startB = sNode.startIndex ?? sNode.startOffset;
              const endB = sNode.endIndex ?? sNode.endOffset;
              dae.diagnostics.push({
                severity: "error",
                code: ModelicaErrorCode.ASSIGNMENT_TO_PARAMETER.code,
                message: `Trying to assign to parameter component ${rText}${fixedStr} in ${formattedCall}`,
                range: {
                  startOffset: startB,
                  endOffset: endB,
                  startPosition: sNode.startPosition,
                  endPosition: sNode.endPosition,
                },
              });
              return;
            }
          }
        }

        // Validate that the number of LHS tuple targets matches the function's output arity.
        const fnCallId = flattener.lowerExpr(fnCall, dae, prefix, substitutions, true);
        const fnName = fnCall.children?.[0]?.text?.trim() ?? fnCall.text?.split("(")[0]?.trim() ?? "";
        const fnObj =
          dae.getFunction(fnName) ||
          dae.getFunction(`${prefix}${fnName}`) ||
          dae.getFunction(fnName.split(".").pop() ?? "");
        if (fnObj) {
          const fnOutputs: { name: string; type: string }[] = [];
          for (let i = 0; i < fnObj.varCount; i++) {
            if (fnObj.getVarCausality(i) === Causality.Output) {
              const vType = fnObj.getVarType(i);
              const typeName =
                vType === VarType.Integer
                  ? "Integer"
                  : vType === VarType.Boolean
                    ? "Boolean"
                    : vType === VarType.String
                      ? "String"
                      : "Real";
              fnOutputs.push({ name: fnObj.getVarName(i), type: typeName });
            }
          }
          if (fnOutputs.length > 0 && rawTargets.length !== fnOutputs.length) {
            const targetTypes: string[] = [];
            for (const rt of rawTargets) {
              if (!rt) {
                targetTypes.push("Unknown");
              } else {
                const rText = rt.text?.trim() ?? "";
                const vIdx = dae.getVarIdxByName(prefix ? `${prefix}${rText}` : rText);
                if (vIdx >= 0) {
                  const vType = dae.getVarType(vIdx);
                  targetTypes.push(
                    vType === VarType.Integer
                      ? "Integer"
                      : vType === VarType.Boolean
                        ? "Boolean"
                        : vType === VarType.String
                          ? "String"
                          : "Real",
                  );
                } else {
                  targetTypes.push("Real");
                }
              }
            }
            const targetSig = `(${targetTypes.join(", ")})`;
            const fnSig = `(${fnOutputs.map((o) => o.type).join(", ")})`;
            const startB = sNode.startIndex ?? sNode.startOffset;
            const endB = sNode.endIndex ?? sNode.endOffset;
            let stmtText = sNode.text?.trim() ?? "";
            if (stmtText.endsWith(";")) stmtText = stmtText.slice(0, -1).trim();
            dae.diagnostics.push({
              severity: "error",
              code: ModelicaErrorCode.ASSIGNMENT_TYPE_MISMATCH.code,
              message: `Type mismatch in assignment in ${stmtText} of ${targetSig} := ${fnSig}`,
              range: {
                startOffset: startB,
                endOffset: endB,
                startPosition: sNode.startPosition,
                endPosition: sNode.endPosition,
              },
            });
            return;
          }
        }
        // If the function call was inlined directly into an `ExprKind.Tuple`, decompose into
        // individual `StmtKind.Assignment` statements; otherwise emit `StmtKind.ComplexAssignment`
        // followed by one `StmtKind.Assignment` slot per output target.
        if (dae.getExprKind(fnCallId) === ExprKind.Tuple) {
          const tupleElems = getArrayCtorElements(fnCallId, dae);
          if (tupleElems.length === rawTargets.length) {
            for (let i = 0; i < rawTargets.length; i++) {
              const rt = rawTargets[i];
              if (!rt) continue;
              const tid = flattener.lowerExpr(rt, dae, prefix, substitutions, undefined, true);
              if (tid >= 0) {
                dae.addStatement(StmtKind.Assignment, tid, tupleElems[i]!);
                currentBlockCount++;
              }
            }
            return;
          }
        }
        dae.addStatement(StmtKind.ComplexAssignment, rawTargets.length, fnCallId);
        currentBlockCount++;
        for (const rt of rawTargets) {
          const tid = rt ? flattener.lowerExpr(rt, dae, prefix, substitutions, undefined, true) : -1;
          dae.addStatement(StmtKind.Assignment, tid);
        }
        return;
      }

      const hasAssign = (sNode.children || []).some((c: SyntaxNode) => c.text?.trim() === ":=" || c.type === ":=");
      const hasCallArgs = (sNode.children || []).some(
        (c: SyntaxNode) => c.type === "function_call_args" || c.text?.trim() === "(",
      );
      if (!hasAssign && hasCallArgs) {
        const callId = flattener.lowerExpr(sNode, dae, prefix, substitutions);
        emitProcedureCall(sNode, callId, inInitialContext);
        return;
      }

      for (const c of sNode.children || []) {
        if (c.type !== "description" && c.type !== ";" && c.text?.trim() !== ";") {
          lowerStatement(c, inInitialContext);
        }
      }
      return;
    }

    const trimmedText = sNode.text?.trim() ?? "";
    if (sNode.type === "break" || sNode.type === '"break"' || trimmedText === "break") {
      dae.addStatement(StmtKind.Break);
      currentBlockCount++;
      return;
    }

    if (sNode.type === "return" || sNode.type === '"return"' || trimmedText === "return") {
      dae.addStatement(StmtKind.Return);
      currentBlockCount++;
      return;
    }

    if (sNode.type === "function_call") {
      const callId = flattener.lowerExpr(sNode, dae, prefix, substitutions);
      emitProcedureCall(sNode, callId, inInitialContext);
      return;
    }

    // `for` statements in algorithms: preserve loop structure as nested `StmtKind.For`
    // arena statements rather than unrolling, deducing implicit `for i loop` bounds
    // from subscripted array shapes in the loop body when the `in range` clause is omitted.
    if (sNode.type === "for_statement") {
      const indicesNode = (sNode.children || []).find((c: SyntaxNode) => c.type === "for_indices");
      const forIndices = (indicesNode?.children || []).filter((c: SyntaxNode) => c.type === "for_index");
      if (forIndices.length === 0) {
        const fIndex = indicesNode
          ? (indicesNode.children || []).find((c: SyntaxNode) => c.type === "for_index")
          : null;
        if (fIndex) forIndices.push(fIndex);
      }

      const bodyStmts: SyntaxNode[] = [];
      let inLoop = false;
      for (const child of sNode.children || []) {
        const t = child.text?.trim() ?? "";
        const ty = child.type ?? "";
        if (t === "loop" || ty === '"loop"') {
          inLoop = true;
          continue;
        }
        if (t === "end for" || ty === '"end for"') {
          inLoop = false;
          break;
        }
        if (inLoop && child.type !== ";" && child.text?.trim() !== ";") {
          bodyStmts.push(...extractExecutableStmts(child));
        }
      }

      // Infers `1:maxIdx` (or `firstEnum:lastEnum`) when a `for` index omits an explicit range
      // by inspecting which array dimension is indexed by `varName` inside `bodyStmts`.
      const deduceRange = (varName: string): number => {
        let targetArr = "";
        let targetDimIdx = -1;

        const findSubscript = (node: SyntaxNode | null | undefined) => {
          if (!node || targetArr) return;
          if (node.type === "array_subscripts" && node.childCount > 0) {
            const p = node.parent;
            let baseText = "";
            if (p && p.childCount >= 2) {
              baseText = p.child(0)?.text?.trim() ?? "";
            }
            let dim = 0;
            for (const sc of node.children || []) {
              if (sc.type === "subscript" || sc.type === "expression") {
                if (sc.text?.trim() === varName) {
                  targetArr = baseText;
                  targetDimIdx = dim;
                  return;
                }
                dim++;
              }
            }
          }
          for (const c of node.children || []) {
            findSubscript(c);
          }
        };

        for (const s of bodyStmts) {
          findSubscript(s);
          if (targetArr) break;
        }

        if (targetArr && targetDimIdx >= 0) {
          let maxIdx = 0;
          const namedShape = getNamedArrayShape(dae, targetArr);
          if (namedShape && namedShape.length > targetDimIdx && namedShape[targetDimIdx]! > 0) {
            maxIdx = namedShape[targetDimIdx]!;
          } else {
            const vIdx = dae.getVarIdxByName(targetArr);
            if (vIdx >= 0) {
              const shape = dae.getVarShape(vIdx);
              if (shape && shape.length > targetDimIdx && shape[targetDimIdx]! > 0) {
                maxIdx = shape[targetDimIdx]!;
              }
            }
          }
          if (maxIdx === 0) {
            const arrPrefix = prefix ? `${prefix}.${targetArr}[` : `${targetArr}[`;
            const fallbackPrefix = `${targetArr}[`;
            const enumIndices: string[] = [];
            for (let v = 0; v < dae.varCount; v++) {
              const vName = dae.getVarName(v);
              const matchedPrefix =
                vName.startsWith(arrPrefix) && vName.endsWith("]")
                  ? arrPrefix
                  : vName.startsWith(fallbackPrefix) && vName.endsWith("]")
                    ? fallbackPrefix
                    : null;
              if (matchedPrefix) {
                const rest = vName.slice(matchedPrefix.length, -1);
                const rawParts = rest.split(",");
                if (targetDimIdx < rawParts.length) {
                  const part = rawParts[targetDimIdx]!.trim();
                  const num = Number(part);
                  if (!isNaN(num)) {
                    if (num > maxIdx) maxIdx = num;
                  } else if (part && !enumIndices.includes(part)) {
                    enumIndices.push(part);
                  }
                }
              }
            }
            if (maxIdx === 0 && enumIndices.length > 0) {
              const firstId = dae.addExpression(ExprKind.Name, dae.interner.intern(enumIndices[0]!));
              const lastId = dae.addExpression(
                ExprKind.Name,
                dae.interner.intern(enumIndices[enumIndices.length - 1]!),
              );
              return dae.addBinaryExpr(BinOp.Colon, firstId, lastId);
            }
          }
          if (maxIdx > 0) {
            const oneId = dae.addIntLiteral(1);
            const maxExprId = dae.addIntLiteral(maxIdx);
            return dae.addBinaryExpr(BinOp.Colon, oneId, maxExprId);
          }
        }
        return -1;
      };

      if (bodyStmts.length === 0 && isNewInstOmc) {
        return;
      }

      // Recursively emits one `StmtKind.For` header per multi-index `for i in ..., j in ...` level.
      const lowerForIndexAt = (idx: number) => {
        if (idx >= forIndices.length) {
          emitAndCount(() => {
            for (const s of bodyStmts) {
              lowerStatement(s, inInitialContext);
            }
          });
          return;
        }
        const fi = forIndices[idx]!;
        const varName = fi.child(0)?.text?.trim() ?? "i";
        const rangeNode = (fi.children || []).find((c: SyntaxNode) => c.type === "expression");
        let rangeExprId = -1;
        const enumVals = evaluateEnumRange(
          rangeNode,
          substitutions,
          flattener.currentRootClassId,
          flattener.db,
          dae,
          prefix,
        );
        if (enumVals && enumVals.length > 0) {
          const litExprIds = enumVals.map((lit: string) => dae.addExpression(ExprKind.Name, dae.interner.intern(lit)));
          if (rangeNode?.text?.includes(":") && litExprIds.length >= 2) {
            rangeExprId = dae.addBinaryExpr(BinOp.Colon, litExprIds[0]!, litExprIds[litExprIds.length - 1]!);
          } else {
            rangeExprId = dae.addArrayCtorExpr(litExprIds);
          }
        }
        if (rangeExprId < 0) {
          rangeExprId = rangeNode ? flattener.lowerExpr(rangeNode, dae, prefix, substitutions) : -1;
        }
        if (rangeExprId < 0) {
          rangeExprId = deduceRange(varName);
        }
        rangeExprId = foldFinalRangeExpr(rangeExprId);
        const isInnermost = idx === forIndices.length - 1;
        const childCount = isInnermost ? bodyStmts.length : 1;
        dae.addStatement(StmtKind.For, dae.interner.intern(varName), rangeExprId, childCount);
        if (idx === 0) currentBlockCount++;
        flattener.pushLoopVar(varName);
        try {
          lowerForIndexAt(idx + 1);
        } finally {
          flattener.popLoopVar(varName);
        }
      };

      lowerForIndexAt(0);
      return;
    }

    // `while` statement: emits `StmtKind.While` with condition expression ID and body statement count,
    // followed immediately in the statement arena by its lowered body statements.
    if (Cst.WhileStatement.is(sNode) || sNode.type === "while_statement") {
      const cond =
        Cst.WhileStatement.condition(sNode) ?? (sNode.children || []).find((c: SyntaxNode) => c.type === "expression");
      const condId = cond ? flattener.lowerExpr(cond, dae, prefix, substitutions) : -1;
      const bodyStmts: SyntaxNode[] = [];
      const cstBodies = Cst.WhileStatement.bodyList(sNode);
      if (cstBodies && cstBodies.length > 0) {
        for (const b of cstBodies) {
          bodyStmts.push(...extractExecutableStmts(b));
        }
      } else {
        let inLoop = false;
        for (const child of sNode.children || []) {
          const norm = Cst.kind(child);
          if (norm === "loop") {
            inLoop = true;
            continue;
          }
          if (norm === "end while") {
            inLoop = false;
            break;
          }
          if (inLoop && norm !== ";") {
            bodyStmts.push(...extractExecutableStmts(child));
          }
        }
      }
      const sId = dae.addStatement(StmtKind.While, condId, bodyStmts.length);
      currentBlockCount++;
      state.stmtRanges.set(sId, {
        startOffset: sNode.startIndex ?? sNode.startOffset,
        endOffset: sNode.endIndex ?? sNode.endOffset,
        startPosition: sNode.startPosition,
        endPosition: sNode.endPosition,
      });
      const bodyCount = emitAndCount(() => {
        for (const s of bodyStmts) {
          lowerStatement(s, inInitialContext);
        }
      });
      dae.setStmtLeft(sId, bodyCount);
      return;
    }

    // `if` statement: collects `then`, `elseif`, and `else` branches, prunes branches
    // whose conditions fold to `ExprKind.BoolLiteral`, and emits `StmtKind.If` followed
    // by `StmtKind.Block` headers for any remaining `elseif`/`else` clauses.
    if (Cst.IfStatement.is(sNode) || sNode.type === "if_statement") {
      const cond =
        Cst.IfStatement.condition(sNode) ?? (sNode.children || []).find((c: SyntaxNode) => c.type === "expression");
      const condId = cond ? flattener.lowerExpr(cond, dae, prefix, substitutions) : -1;

      let inThen = false;
      let inElseIf = false;
      let inElseIfThen = false;
      let inElse = false;
      const thenStmts: SyntaxNode[] = [];
      const branches: { condNode: SyntaxNode | null; stmts: SyntaxNode[] }[] = [];
      let currBranch: { condNode: SyntaxNode | null; stmts: SyntaxNode[] } | null = null;

      for (const child of sNode.children || []) {
        const norm = Cst.kind(child);
        if (norm === "then") {
          if (inElseIf) {
            inElseIfThen = true;
          } else if (!inElse) {
            inThen = true;
          }
          continue;
        }
        if (norm === "elseif") {
          inThen = false;
          inElseIf = true;
          inElseIfThen = false;
          inElse = false;
          currBranch = { condNode: null, stmts: [] };
          branches.push(currBranch);
          continue;
        }
        if (norm === "else") {
          inThen = false;
          inElseIf = false;
          inElseIfThen = false;
          inElse = true;
          currBranch = { condNode: null, stmts: [] };
          branches.push(currBranch);
          continue;
        }
        if (norm === "end if") {
          inThen = false;
          inElseIf = false;
          inElseIfThen = false;
          inElse = false;
          break;
        }
        if (inElseIf && currBranch) {
          if (!inElseIfThen) {
            if (child.type === "expression") {
              currBranch.condNode = child;
            }
          } else if (norm !== ";") {
            currBranch.stmts.push(...extractExecutableStmts(child));
          }
        } else if (inElse && currBranch) {
          if (norm !== ";") {
            currBranch.stmts.push(...extractExecutableStmts(child));
          }
        } else if (inThen) {
          if (norm !== ";") {
            thenStmts.push(...extractExecutableStmts(child));
          }
        }
      }

      const evalCond = (id: number, visited = new Set<number>()): boolean | undefined => {
        if (id < 0 || visited.has(id)) return undefined;
        visited.add(id);
        const k = dae.getExprKind(id);
        if (k === ExprKind.BoolLiteral) {
          return dae.getExprData1(id) !== 0;
        }
        if (k === ExprKind.Call) {
          const fn = dae.interner.resolve(dae.getExprData1(id));
          const argCount = dae.getExprRight(id);
          if ((fn === "noEvent" || fn === ".noEvent") && argCount === 1) {
            return evalCond(dae.getExprLeft(id), visited);
          }
          if ((fn === "smooth" || fn === ".smooth") && argCount === 2) {
            return evalCond(dae.getExprRight(id), visited);
          }
          return undefined;
        }
        if (k === ExprKind.Unary && (dae.getExprData1(id) as UnaryOp) === UnaryOp.Not) {
          const inner = evalCond(dae.getExprLeft(id), visited);
          return inner === undefined ? undefined : !inner;
        }
        if (k === ExprKind.Binary) {
          const op = dae.getExprData1(id) as BinOp;
          if (op === BinOp.And) {
            const l = evalCond(dae.getExprLeft(id), visited);
            if (l === false) return false;
            const r = evalCond(dae.getExprRight(id), visited);
            if (r === false) return false;
            return l === true && r === true ? true : undefined;
          }
          if (op === BinOp.Or) {
            const l = evalCond(dae.getExprLeft(id), visited);
            if (l === true) return true;
            const r = evalCond(dae.getExprRight(id), visited);
            if (r === true) return true;
            return l === false && r === false ? false : undefined;
          }
        }
        if (isNewInstOmc && isStaticOrFinalRefExpr(id)) {
          const ev = evalDaeExpr(id, dae);
          if (typeof ev === "boolean") return ev;
        }
        return undefined;
      };
      const allBranches: { condNode: SyntaxNode | null; condId: number; stmts: SyntaxNode[]; condVal?: unknown }[] = [
        {
          condNode: cond ?? null,
          condId,
          stmts: thenStmts,
          condVal: evalCond(condId),
        },
      ];
      for (const b of branches) {
        const bCondId = b.condNode ? flattener.lowerExpr(b.condNode, dae, prefix, substitutions) : -1;
        const bCondVal = evalCond(bCondId);
        allBranches.push({ condNode: b.condNode, condId: bCondId, stmts: b.stmts, condVal: bCondVal });
      }

      // Skip leading branches whose conditions are statically false.
      let startIdx = 0;
      while (startIdx < allBranches.length && allBranches[startIdx]!.condVal === false) {
        startIdx++;
      }
      if (startIdx >= allBranches.length) {
        // All branches false
        return;
      }

      const rootBranch = allBranches[startIdx]!;
      if (rootBranch.condVal === true || !rootBranch.condNode) {
        // Statically true or unconditional else
        const initCtx = inInitialContext || isInitialCondition(rootBranch.condId);
        for (const s of rootBranch.stmts) {
          lowerStatement(s, initCtx);
        }
        return;
      }

      const activeBranches: { condId: number; stmts: SyntaxNode[] }[] = [];
      for (let i = startIdx + 1; i < allBranches.length; i++) {
        const b = allBranches[i]!;
        if (b.condVal === false) continue;
        if (b.condVal === true || !b.condNode) {
          activeBranches.push({ condId: -1, stmts: b.stmts });
          break;
        }
        activeBranches.push({ condId: b.condId, stmts: b.stmts });
      }

      const ifId = dae.addStatement(StmtKind.If, rootBranch.condId, rootBranch.stmts.length, activeBranches.length);
      currentBlockCount++;
      const rootInitCtx = inInitialContext || isInitialCondition(rootBranch.condId);
      const thenEmitted = emitAndCount(() => {
        for (const s of rootBranch.stmts) {
          lowerStatement(s, rootInitCtx);
        }
      });
      dae.setStmtLeft(ifId, thenEmitted);
      for (const b of activeBranches) {
        const blkId = dae.addStatement(StmtKind.Block, b.condId, b.stmts.length);
        const bInitCtx = inInitialContext || isInitialCondition(b.condId);
        const blkEmitted = emitAndCount(() => {
          for (const s of b.stmts) {
            lowerStatement(s, bInitCtx);
          }
        });
        dae.setStmtLeft(blkId, blkEmitted);
      }
      return;
    }

    // Scalar/array/tuple assignment statement (`lhs := rhs`):
    // Validates LHS mutability, array rank/dimension compatibility, and type conversions
    // before emitting `StmtKind.Assignment`.
    if (sNode.type === "assignment_statement") {
      const exprs = (sNode.children || []).filter(
        (c: SyntaxNode) => c.type === "expression" || c.type === "component_reference",
      );
      if (exprs.length >= 2) {
        const targetText = exprs[0]!.text?.trim() ?? "";
        const cleanTargetText = targetText.split("[")[0]?.trim() ?? targetText;

        // 1. Check assignment to iterator
        if (flattener.activeLoopVars.has(cleanTargetText)) {
          dae.diagnostics.push({
            severity: "error",
            code: ModelicaErrorCode.ASSIGNMENT_TO_ITERATOR.code,
            message: ModelicaErrorCode.ASSIGNMENT_TO_ITERATOR.message(cleanTargetText),
            range: {
              startOffset: sNode.startIndex ?? sNode.startOffset,
              endOffset: sNode.endIndex ?? sNode.endOffset,
              startPosition: sNode.startPosition,
              endPosition: sNode.endPosition,
            },
          });
          return;
        }

        // 2. Check assignment to non-assignable class specialization (model, package, block)
        let targetCompSym: SymbolEntry | null = null;
        if (!stripArraySubscripts(targetText).includes(".")) {
          if (flattener.currentClassId) {
            const children = db.childrenOf(flattener.currentClassId);
            targetCompSym = children.find((c) => c.kind === "Component" && c.name === cleanTargetText) ?? null;
          }
          if (!targetCompSym) {
            targetCompSym = db.byName(cleanTargetText).find((s) => s.kind === "Component") ?? null;
          }
        }
        if (targetCompSym) {
          let typeName = db.query<string | null>("typeSpecifier", targetCompSym.id);
          if (!typeName) typeName = (targetCompSym.metadata as SymbolMetaLike | undefined)?.typeSpecifier ?? null;
          let classSym: SymbolEntry | null = null;
          const typeClassId = db.query<SymbolId | null>("classInstance", targetCompSym.id);
          if (typeClassId) classSym = db.symbol(typeClassId) ?? null;
          if (!classSym && targetCompSym.parentId !== null && typeName) {
            const simpleResolver = db.query<(n: string) => SymbolEntry | null>(
              "resolveSimpleName",
              targetCompSym.parentId,
            );
            if (simpleResolver) classSym = simpleResolver(typeName);
          }
          if (!classSym && typeName) {
            const entries = db.byName(typeName);
            classSym =
              entries?.find((e: SymbolEntry) => e.kind === "Package" || e.kind === "Class" || e.kind === "Function") ??
              null;
          }
          if (classSym) {
            const classMeta = classSym.metadata as SymbolMetaLike | undefined;
            const rawKind = String(
              classMeta?.classKind ?? classMeta?.classPrefixes ?? classSym.kind ?? "",
            ).toLowerCase();
            const words = tokenizeCommentStrippedWords(rawKind);
            let specialization: string | null = null;
            if (classSym.kind === "Package" || words.includes("package")) specialization = "package";
            else if (classSym.kind === "Model" || words.includes("model")) specialization = "model";
            else if (classSym.kind === "Block" || words.includes("block")) specialization = "block";
            if (specialization) {
              dae.diagnostics.push({
                severity: "error",
                code: ModelicaErrorCode.ASSIGNMENT_TO_NON_VARIABLE.code,
                message: ModelicaErrorCode.ASSIGNMENT_TO_NON_VARIABLE.message(cleanTargetText, specialization),
                range: {
                  startOffset: sNode.startIndex ?? sNode.startOffset,
                  endOffset: sNode.endIndex ?? sNode.endOffset,
                  startPosition: sNode.startPosition,
                  endPosition: sNode.endPosition,
                },
              });
              return;
            }
          }
        }

        const targetId = flattener.lowerExpr(exprs[0], dae, prefix, substitutions, undefined, true);
        const isTupleTarget = dae.getExprKind(targetId) === ExprKind.Tuple;
        let valId = flattener.lowerExpr(exprs[1], dae, prefix, substitutions, isTupleTarget);

        // 3. Check assignment to constant or parameter, and propagate deduced array shapes
        // from the RHS expression onto dynamically sized output variables.
        let targetStr =
          targetId >= 0 && dae.getExprKind(targetId) === ExprKind.Name
            ? (dae.interner.resolve(dae.getExprData1(targetId)) ?? "")
            : new ArenaDAEPrinter({ write: () => {} }, dae, true).printExprToString(targetId);

        let vIdx = dae.getVarIdxByName(targetStr);
        if (vIdx < 0 && cleanTargetText) vIdx = dae.getVarIdxByName(cleanTargetText);
        if (vIdx < 0 && cleanTargetText && prefix) vIdx = dae.getVarIdxByName(`${prefix}.${cleanTargetText}`);
        if (vIdx >= 0 && state.lastLoweredShape) {
          const existingShape = dae.getVarShape(vIdx);
          const hasConcreteExisting =
            existingShape && existingShape.length > 0 && existingShape.every((d: number) => d > 0);
          const deducedShape = state.lastLoweredShape;
          if (
            !hasConcreteExisting &&
            deducedShape &&
            deducedShape.length > 0 &&
            deducedShape.every((d: number) => d > 0)
          ) {
            state.deducedOutputShapes.set(dae.getVarName(vIdx), deducedShape);
            if (cleanTargetText !== dae.getVarName(vIdx)) {
              state.deducedOutputShapes.set(cleanTargetText, deducedShape);
            }
            if (dae.classKind !== "function") {
              dae.setVarShape(vIdx, deducedShape);
            }
          }
        }
        if (vIdx >= 0) {
          const variability = dae.getVarVariability(vIdx);
          if (variability === Variability.Constant || variability === Variability.Parameter) {
            const displayTarget = targetText || cleanTargetText || targetStr;
            let valStr = new ArenaDAEPrinter({ write: () => {} }, dae, true).printExprToString(valId);
            if (dae.getVarType(vIdx) === VarType.Real && isSignedAsciiIntText(valStr)) {
              valStr = `${valStr}.0`;
            }
            if (variability === Variability.Constant) {
              const msg = dae.extensionMetadata?.["isOldFrontend"]
                ? `Trying to assign to constant component ${displayTarget}.`
                : ModelicaErrorCode.ASSIGNMENT_TO_CONSTANT.message(displayTarget, valStr);
              dae.diagnostics.push({
                severity: "error",
                code: ModelicaErrorCode.ASSIGNMENT_TO_CONSTANT.code,
                message: msg,
                range: {
                  startOffset: sNode.startIndex ?? sNode.startOffset,
                  endOffset: sNode.endIndex ?? sNode.endOffset,
                  startPosition: sNode.startPosition,
                  endPosition: sNode.endPosition,
                },
              });
              return;
            }
            if (variability === Variability.Parameter) {
              const isFixed = dae.getVarAttr(vIdx, "fixed");
              const isExplicitFalse =
                isFixed !== undefined &&
                isFixed >= 0 &&
                dae.getExprKind(isFixed) === ExprKind.BoolLiteral &&
                dae.getExprData1(isFixed) === 0;
              if (!(isInitial || isInitAlg) || !isExplicitFalse) {
                dae.diagnostics.push({
                  severity: "error",
                  code: ModelicaErrorCode.ASSIGNMENT_TO_PARAMETER.code,
                  message: ModelicaErrorCode.ASSIGNMENT_TO_PARAMETER.message(displayTarget, valStr),
                  range: {
                    startOffset: sNode.startIndex ?? sNode.startOffset,
                    endOffset: sNode.endIndex ?? sNode.endOffset,
                    startPosition: sNode.startPosition,
                    endPosition: sNode.endPosition,
                  },
                });
                return;
              }
            }
          }
        }

        // 4. Verify array dimension compatibility between target and value expressions.
        const targetDims = getExprDims(targetId, dae, flattener.db);
        if (targetDims && targetDims.length > 0 && targetDims[0] === 0 && !exprs[1]?.text?.includes("[")) {
          return;
        }
        const valDims = getExprDims(valId, dae, flattener.db);
        if (
          targetDims &&
          valDims &&
          (targetDims.length !== valDims.length ||
            targetDims.some((d, idx) => d > 0 && valDims[idx]! > 0 && d !== valDims[idx]))
        ) {
          const printer = new ArenaDAEPrinter({ write: () => {} }, dae, true);
          const targetStr = printer.printExprToString(targetId);
          const valStr = printer.printExprToString(valId);
          const tType = inferArenaExprVarType(dae, targetId);
          const vType = inferArenaExprVarType(dae, valId);
          const tTypeName = varTypeName(tType ?? VarType.Real);
          const vTypeName = varTypeName(vType ?? VarType.Real);
          const startB = sNode.startIndex ?? sNode.startOffset;
          const endB = sNode.endIndex ?? sNode.endOffset;
          dae.diagnostics.push({
            severity: "error",
            code: ModelicaErrorCode.ASSIGNMENT_TYPE_MISMATCH.code,
            message: `Type mismatch in assignment in ${targetStr} := ${valStr} of ${tTypeName}[${targetDims.join(", ")}] := ${vTypeName}[${valDims.join(", ")}]`,
            range: {
              startOffset: startB,
              endOffset: endB,
              startPosition: sNode.startPosition,
              endPosition: sNode.endPosition,
            },
          });
          return;
        }

        // 5. Apply Real promotion, Enumeration integer-index coercion, and type checks.
        if (isRealExpr(targetId, dae) && !isRealExpr(valId, dae)) {
          valId = castToRealExpr(valId, dae);
        }
        const targetType = inferArenaExprVarType(dae, targetId);
        const valType = inferArenaExprVarType(dae, valId);
        if (targetType === VarType.Enumeration && valType === VarType.Integer) {
          const val = dae.getExprKind(valId) === ExprKind.IntLiteral ? dae.getExprData1(valId) : null;
          if (val !== null && dae.getExprKind(targetId) === ExprKind.Name) {
            const nameId = dae.getExprData1(targetId);
            let vIdx = dae.lookupVariable(nameId);
            if (vIdx < 0) {
              const nameStr = dae.interner.resolve(nameId);
              if (nameStr) vIdx = dae.getVarIdxByName(nameStr);
            }
            if (vIdx >= 0) {
              const lits = dae.getVarEnumerationLiterals(vIdx);
              const cType = dae.getVarCustomType(vIdx);
              if (lits && val >= 1 && val <= lits.length) {
                const lit = lits[val - 1];
                const litName =
                  typeof lit === "string"
                    ? lit
                    : ((lit as { stringValue?: string; name?: string }).stringValue ??
                      (lit as { stringValue?: string; name?: string }).name ??
                      String(lit));
                const varName = dae.getVarName(vIdx);
                const enumPrefix =
                  flattener.options.omcCompatibility && varName ? `${cType ?? ""}$${varName}` : (cType ?? "");
                const fullLit = enumPrefix ? `${enumPrefix}.${litName}` : litName;
                valId = dae.addEnumLiteral(val, fullLit);
              }
            }
          }
        }
        if (targetType === VarType.Integer && valType === VarType.Real) {
          const printer = new ArenaDAEPrinter({ write: () => {} }, dae, true);
          const targetStr = printer.printExprToString(targetId);
          const valStr = printer.printExprToString(valId);
          const startB = sNode.startIndex ?? sNode.startOffset;
          const endB = sNode.endIndex ?? sNode.endOffset;
          dae.diagnostics.push({
            severity: "error",
            code: ModelicaErrorCode.ASSIGNMENT_TYPE_MISMATCH.code,
            message: `Type mismatch in assignment in ${targetStr} := ${valStr} of Integer := Real`,
            range: {
              startOffset: startB,
              endOffset: endB,
              startPosition: sNode.startPosition,
              endPosition: sNode.endPosition,
            },
          });
          return;
        }
        // When assigning a multi-output function call to a single scalar LHS, bind to output #1 (`call[1]`).
        if (dae.getExprKind(valId) === ExprKind.Call) {
          const fnName = dae.interner.resolve(dae.getExprData1(valId));
          const fn = fnName
            ? dae.getFunction(fnName) ||
              dae.getFunction(`${prefix}${fnName}`) ||
              dae.getFunction(fnName.split(".").pop() ?? "")
            : null;
          if (fn) {
            let outCount = 0;
            for (let i = 0; i < fn.varCount; i++) {
              if (fn.getVarCausality(i) === Causality.Output) outCount++;
            }
            if (outCount > 1 && dae.getExprKind(targetId) !== ExprKind.Tuple) {
              valId = dae.addSubscriptExpr(valId, [dae.addIntLiteral(1)]);
            }
          }
        }
        if (valId >= 0) {
          valId = simplifyArenaExpr(dae, valId);
        }
        if (dae.getExprKind(targetId) === ExprKind.Tuple && dae.getExprKind(valId) === ExprKind.Tuple) {
          const targetElems = getArrayCtorElements(targetId, dae);
          const valElems = getArrayCtorElements(valId, dae);
          if (targetElems.length === valElems.length) {
            for (let i = 0; i < targetElems.length; i++) {
              if (targetElems[i]! >= 0) {
                dae.addStatement(StmtKind.Assignment, targetElems[i]!, valElems[i]!);
                currentBlockCount++;
              }
            }
            return;
          }
        }
        let normTargetId = targetId;
        if (flattener.options.omcCompatibility && !flattener.isOldFrontend) {
          const getArrDimSize = (arrName: string, dimIdx: number): number => {
            const ns = getNamedArrayShape(dae, arrName);
            if (ns && ns.length > dimIdx && ns[dimIdx]! > 0) return ns[dimIdx]!;
            const vIdx = dae.getVarIdxByName(arrName);
            if (vIdx >= 0) {
              const sh = dae.getVarShape(vIdx);
              if (sh && sh.length > dimIdx && sh[dimIdx]! > 0) return sh[dimIdx]!;
            }
            const arrPrefix = `${arrName}[`;
            let maxIdx = 0;
            for (let v = 0; v < dae.varCount; v++) {
              const vName = dae.getVarName(v);
              if (vName.startsWith(arrPrefix) && vName.endsWith("]")) {
                const parts = vName.slice(arrPrefix.length, -1).split(",");
                if (dimIdx < parts.length) {
                  const num = Number(parts[dimIdx]!.trim());
                  if (Number.isInteger(num) && num > maxIdx) maxIdx = num;
                }
              }
            }
            return maxIdx;
          };

          if (exprs[0]?.text?.includes(":") && dae.getExprKind(normTargetId) === ExprKind.Subscript) {
            const baseId = dae.getExprData1(normTargetId);
            const subCount = dae.getExprRight(normTargetId);
            if (dae.getExprKind(baseId) === ExprKind.Name && subCount > 0) {
              const baseName = dae.interner.resolve(dae.getExprData1(baseId));
              if (baseName) {
                let changed = false;
                const newSubs: number[] = [];
                for (let si = 0; si < subCount; si++) {
                  const subId = dae.getExprLeft(normTargetId + si);
                  if (dae.getExprKind(subId) === ExprKind.ArrayCtor) {
                    const elems = getArrayCtorElements(subId, dae);
                    const dimSize = getArrDimSize(baseName, si);
                    if (
                      dimSize > 0 &&
                      elems.length === dimSize &&
                      elems.every(
                        (eId, k) => dae.getExprKind(eId) === ExprKind.IntLiteral && dae.getExprData1(eId) === k + 1,
                      )
                    ) {
                      newSubs.push(dae.addColonExpr());
                      changed = true;
                      continue;
                    }
                  }
                  newSubs.push(subId);
                }
                if (changed) {
                  normTargetId = dae.addSubscriptExpr(baseId, newSubs);
                }
              }
            }
          }

          if (exprs[1]?.text?.includes(":") && dae.getExprKind(valId) === ExprKind.ArrayCtor) {
            const elems = getArrayCtorElements(valId, dae);
            if (elems.length > 0) {
              type ParsedSub = { baseName: string; args: (string | number)[] };
              const findOpenBracket = (s: string): number => {
                let depth = 0;
                for (let i = s.length - 1; i >= 0; i--) {
                  if (s[i] === "]") depth++;
                  else if (s[i] === "[") {
                    depth--;
                    if (depth === 0) return i;
                  }
                }
                return -1;
              };
              const parseSubArgsStr = (inside: string): string[] => {
                const res: string[] = [];
                let depth = 0;
                let start = 0;
                for (let ci = 0; ci < inside.length; ci++) {
                  const ch = inside[ci]!;
                  if (ch === "(" || ch === "[" || ch === "{") depth++;
                  else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
                  else if (ch === "," && depth === 0) {
                    res.push(inside.slice(start, ci).trim());
                    start = ci + 1;
                  }
                }
                res.push(inside.slice(start).trim());
                return res;
              };
              const parsed: (ParsedSub | null)[] = elems.map((eId) => {
                const ek = dae.getExprKind(eId);
                if (ek === ExprKind.Name) {
                  const nm = dae.interner.resolve(dae.getExprData1(eId));
                  if (nm && nm.endsWith("]")) {
                    const br = findOpenBracket(nm);
                    if (br > 0) {
                      return { baseName: nm.slice(0, br), args: parseSubArgsStr(nm.slice(br + 1, -1)) };
                    }
                  }
                } else if (ek === ExprKind.Subscript) {
                  const bId = dae.getExprData1(eId);
                  const sc = dae.getExprRight(eId);
                  if (dae.getExprKind(bId) === ExprKind.Name && sc > 0) {
                    const bn = dae.interner.resolve(dae.getExprData1(bId));
                    if (bn) {
                      const subArgs: number[] = [];
                      for (let si = 0; si < sc; si++) subArgs.push(dae.getExprLeft(eId + si));
                      return { baseName: bn, args: subArgs };
                    }
                  }
                }
                return null;
              });
              const p0 = parsed[0];
              if (
                p0 &&
                parsed.every(
                  (p): p is ParsedSub => p !== null && p.baseName === p0.baseName && p.args.length === p0.args.length,
                )
              ) {
                const rank = p0.args.length;
                let sliceDim = -1;
                for (let d = 0; d < rank; d++) {
                  const isSeq = parsed.every((p, idx) => {
                    const a = p.args[d]!;
                    if (typeof a === "number") {
                      return dae.getExprKind(a) === ExprKind.IntLiteral && dae.getExprData1(a) === idx + 1;
                    }
                    return a === String(idx + 1);
                  });
                  if (!isSeq) continue;
                  const othersEqual = parsed.every((p) => {
                    for (let od = 0; od < rank; od++) {
                      if (od === d) continue;
                      const a = p.args[od]!;
                      const a0 = p0.args[od]!;
                      if (typeof a === "number" && typeof a0 === "number") {
                        if (a !== a0) {
                          if (
                            dae.getExprKind(a) !== dae.getExprKind(a0) ||
                            dae.getExprData1(a) !== dae.getExprData1(a0)
                          ) {
                            return false;
                          }
                        }
                      } else if (a !== a0) {
                        return false;
                      }
                    }
                    return true;
                  });
                  if (othersEqual && getArrDimSize(p0.baseName, d) === elems.length) {
                    sliceDim = d;
                    break;
                  }
                }
                if (sliceDim >= 0) {
                  const newSubs = p0.args.map((a, d) => {
                    if (d === sliceDim) return dae.addColonExpr();
                    if (typeof a === "number") return a;
                    if (/^\d+$/.test(a)) return dae.addIntLiteral(parseInt(a, 10));
                    return dae.addNameExpr(a);
                  });
                  valId = dae.addSubscriptExpr(dae.addNameExpr(p0.baseName), newSubs);
                }
              }
            }
          }
        }
        dae.addStatement(StmtKind.Assignment, normTargetId, valId);
        currentBlockCount++;
      }
      return;
    }

    // `when` statement in algorithms: validates discrete-time Boolean conditions
    // (rejecting `noEvent(...)` and `Clock(...)`) and enforces that every `elsewhen`
    // branch assigns to the exact same set of target variables as the primary `when` branch.
    if (Cst.WhenStatement.is(sNode) || sNode.type === "when_statement") {
      const cond =
        Cst.WhenStatement.condition(sNode) ?? (sNode.children || []).find((c: SyntaxNode) => c.type === "expression");
      if (cond && cond.text?.trim()?.includes("noEvent")) {
        dae.diagnostics.push({
          severity: "error",
          code: ModelicaErrorCode.WHEN_CONDITION_NOT_DISCRETE.code,
          message: `When-condition '${cond.text.trim()}' is not a discrete-time expression.`,
          range: {
            startPosition: sNode.startPosition,
            endPosition: sNode.endPosition,
          },
        });
        return;
      }
      const condId = cond ? flattener.lowerExpr(cond, dae, prefix, substitutions) : -1;
      if (condId >= 0 && dae.getExprKind(condId) === ExprKind.Call) {
        const callee = dae.interner.resolve(dae.getExprData1(condId));
        if (callee === "Clock" || callee === ".Clock") {
          const out = new StringWriter();
          const printer = new ArenaDAEPrinter(out, dae, true);
          printer.printExpr(condId);
          const condStr = out.toString();
          dae.diagnostics.push({
            severity: "error",
            code: ModelicaErrorCode.WHEN_CONDITIONAL_EXPECTED_BOOLEAN.code,
            message: `Type error in when conditional '${condStr}'. Expected Boolean scalar or vector, got Clock.`,
            range: {
              startPosition: sNode.startPosition,
              endPosition: sNode.endPosition,
            },
          });
          return;
        }
      }

      let inThen = false;
      let inElseWhen = false;
      const thenStmts: SyntaxNode[] = [];
      const elseWhenList: { condNode: SyntaxNode | null; stmts: SyntaxNode[] }[] = [];
      let currEw: { condNode: SyntaxNode | null; stmts: SyntaxNode[] } | null = null;

      for (const child of sNode.children || []) {
        const norm = Cst.kind(child);
        if (norm === "then") {
          if (!inElseWhen) inThen = true;
          continue;
        }
        if (norm === "elsewhen") {
          inThen = false;
          inElseWhen = true;
          currEw = { condNode: null, stmts: [] };
          elseWhenList.push(currEw);
          continue;
        }
        if (norm === "end when") {
          inThen = false;
          inElseWhen = false;
          break;
        }
        if (inElseWhen && currEw) {
          if (!currEw.condNode && child.type === "expression") {
            currEw.condNode = child;
          } else if (norm !== ";") {
            currEw.stmts.push(...extractExecutableStmts(child));
          }
        } else if (inThen) {
          if (norm !== ";") {
            thenStmts.push(...extractExecutableStmts(child));
          }
        }
      }

      const whenId = dae.addStatement(StmtKind.When, condId, thenStmts.length, elseWhenList.length);
      currentBlockCount++;
      const thenEmitted = emitAndCount(() => {
        for (const s of thenStmts) {
          lowerStatement(s, inInitialContext);
        }
      });
      dae.setStmtLeft(whenId, thenEmitted);
      for (const ew of elseWhenList) {
        const ewCondId = ew.condNode ? flattener.lowerExpr(ew.condNode, dae, prefix, substitutions) : -1;
        const blkId = dae.addStatement(StmtKind.Block, ewCondId, ew.stmts.length);
        const ewEmitted = emitAndCount(() => {
          for (const s of ew.stmts) {
            lowerStatement(s, inInitialContext);
          }
        });
        dae.setStmtLeft(blkId, ewEmitted);
      }
      return;
    }

    for (const child of sNode.children || []) {
      if (
        child.type === "statement" ||
        child.type === "assignment_statement" ||
        child.type === "when_statement" ||
        child.type === "for_statement" ||
        child.type === "while_statement" ||
        child.type === "if_statement"
      ) {
        lowerStatement(child, inInitialContext);
      }
    }
  };

  if (db) {
    ensureCstRealConstantsResolved(node, db, ctx.classId ?? flattener.currentClassId, flattener.currentRootClassId);
  }
  for (const stmt of node.children || []) {
    if (
      stmt.type === "statement" ||
      stmt.type === "assignment_statement" ||
      stmt.type === "when_statement" ||
      stmt.type === "for_statement" ||
      stmt.type === "while_statement" ||
      stmt.type === "if_statement"
    ) {
      lowerStatement(stmt);
    }
  }
  if (isInitAlg) {
    dae.initialAlgorithmSections.push({ start: secStart, count: dae.stmtCount - secStart });
  } else {
    dae.algorithmSections.push({ start: secStart, count: dae.stmtCount - secStart });
  }
  state.inAlgorithmSection = Boolean(prevInAlg);
  return;
}

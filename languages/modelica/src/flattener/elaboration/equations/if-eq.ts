// SPDX-License-Identifier: AGPL-3.0-or-later

import { BinOp, EqKind, ExprKind, Variability, VarType } from "@modelscript/runtime";
import { Cst, type SyntaxNode } from "../../../../src-gen/bindings.js";
import { ModelicaErrorCode } from "../../../errors.js";
import {
  castToRealExpr,
  evalDaeExpr,
  evaluateCSTNumber,
  evaluateEnumRange,
  expandVarToArrayCtor,
  exprReferencesRuntimeParameter,
  flattenColonNodes,
  getArrayCtorElements,
  getArrayLiteralItems,
  isRealExpr,
} from "../../expressions/index.js";
import { getFlatteningState } from "../../support/state.js";
import { isCstNode } from "./cst-helpers.js";
import { extractSimpleEquationSides } from "./simple-eq.js";
import type { EquationCstNode, EquationWalkContext, LoweredBodyEquation } from "./types.js";

function branchNodeHasConnectOrAssert(node: SyntaxNode | null | undefined): boolean {
  if (!node) return false;
  if (node.type === "connect_equation" || node.type === "when_equation") return true;
  if (node.type === "function_call") {
    const fnName = node.child(0)?.text?.trim();
    if (fnName === "assert") return true;
  }
  for (const child of node.children || []) {
    if (branchNodeHasConnectOrAssert(child)) return true;
  }
  return false;
}

function condTouchesNestedRecordArray(condExprId: number, dae: EquationWalkContext["dae"]): boolean {
  if (condExprId < 0) return false;
  const condVars = new Set<string>();
  dae.collectExprVarNames(condExprId, condVars);
  if (condVars.size === 0) return false;

  const varTouchesNestedRecordArray = (varIdx: number, seen = new Set<number>()): boolean => {
    if (seen.has(varIdx)) return false;
    seen.add(varIdx);
    if (dae.getVarVariability(varIdx) !== Variability.Parameter) return false;
    if (dae.isVarEvaluate(varIdx)) return false;
    const nm = dae.getVarName(varIdx);
    if (nm) {
      const dotIdx = nm.lastIndexOf(".");
      if (dotIdx > 0) {
        const recPfx = `${nm.slice(0, dotIdx)}.`;
        for (let vi = 0; vi < dae.varCount; vi++) {
          const vn = dae.getVarName(vi);
          if (vn && vn.startsWith(recPfx) && vn.indexOf("[1].", recPfx.length) > 0) {
            return true;
          }
        }
      }
    }
    const bId = dae.getVarExpression(varIdx);
    if (bId !== undefined && bId >= 0) {
      const bRefs = new Set<string>();
      dae.collectExprVarNames(bId, bRefs);
      for (const bn of bRefs) {
        const bIdx = dae.getVarIdxByName(bn);
        if (bIdx >= 0 && varTouchesNestedRecordArray(bIdx, seen)) return true;
      }
    }
    return false;
  };

  for (const vName of condVars) {
    const vIdx = dae.getVarIdxByName(vName);
    if (vIdx >= 0 && dae.getVarType(vIdx) === VarType.Enumeration && varTouchesNestedRecordArray(vIdx)) {
      return true;
    }
  }
  return false;
}

function unrollInlineForEquation(
  forNode: EquationCstNode,
  flattener: EquationWalkContext["flattener"],
  dae: EquationWalkContext["dae"],
  prefix: string,
  substitutions: Map<string, number | string> | undefined,
  lowerBodyWithSubs: (eqNode: EquationCstNode, nextSubs: Map<string, number | string>) => LoweredBodyEquation[],
): LoweredBodyEquation[] {
  const indicesNode = Cst.ForEquation.indices(forNode);
  const forIndexNodes: SyntaxNode[] = [];
  if (indicesNode) {
    if (Cst.ForIndex.is(indicesNode)) {
      forIndexNodes.push(indicesNode);
    } else {
      for (const c of indicesNode.children || []) {
        if (Cst.ForIndex.is(c)) forIndexNodes.push(c);
      }
    }
  }
  const bodyNodes: EquationCstNode[] = [];
  let inLoop = false;
  for (const child of forNode.children || []) {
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
    if (inLoop && t !== ";" && ty !== '";"') {
      bodyNodes.push(child);
    }
  }
  if (bodyNodes.length === 0) {
    for (const child of forNode.children || []) {
      if (
        child.type !== "for" &&
        child.type !== "loop" &&
        child.type !== "end for" &&
        child.type !== "for_indices" &&
        child.type !== "for_index" &&
        child !== indicesNode &&
        child.text?.trim() !== ";"
      ) {
        bodyNodes.push(child);
      }
    }
  }
  if (forIndexNodes.length === 0 || bodyNodes.length === 0) return [];

  const classId = getFlatteningState(dae).currentClassId ?? flattener.currentClassId;
  const resolveBound = (bNode: SyntaxNode | undefined, curSubs: Map<string, number | string>): number | null => {
    if (!bNode) return null;
    const cNum = evaluateCSTNumber(bNode, curSubs, classId, flattener.db, dae, prefix);
    if (cNum !== null) return cNum;
    const eId = flattener.lowerExpr(bNode, dae, prefix, curSubs);
    const ev = eId >= 0 ? evalDaeExpr(eId, dae) : null;
    return typeof ev === "number" && Number.isFinite(ev) ? ev : null;
  };

  const getIndexValues = (fIndex: SyntaxNode, curSubs: Map<string, number | string>): (number | string)[] => {
    const rangeNode = Cst.ForIndex.range(fIndex) || fIndex.children?.find?.((c: SyntaxNode) => c.type === "expression");
    if (!rangeNode) return [];
    const rangeText = rangeNode.text?.trim() ?? "";
    if (rangeText.startsWith("{") && rangeText.endsWith("}")) {
      const enumVals = classId ? evaluateEnumRange(rangeNode, curSubs, classId, flattener.db, dae, prefix) : null;
      if (enumVals !== null && enumVals.length > 0) return enumVals;
      const items = getArrayLiteralItems(rangeNode);
      const vals: number[] = [];
      for (const item of items) {
        const v = resolveBound(item, curSubs);
        if (v !== null) vals.push(v);
      }
      return vals;
    }
    const colonNodes = flattenColonNodes(rangeNode);
    if (colonNodes.length >= 2) {
      const enumVals = classId ? evaluateEnumRange(rangeNode, curSubs, classId, flattener.db, dae, prefix) : null;
      if (enumVals !== null) return enumVals;
      const sVal = resolveBound(colonNodes[0], curSubs);
      const stVal = colonNodes.length >= 3 ? resolveBound(colonNodes[1], curSubs) : 1;
      const eVal = resolveBound(colonNodes.length >= 3 ? colonNodes[2] : colonNodes[1], curSubs);
      if (sVal !== null && stVal !== null && eVal !== null && stVal !== 0) {
        const vals: number[] = [];
        if (stVal > 0) {
          for (let v = sVal; v <= eVal; v += stVal) vals.push(v);
        } else {
          for (let v = sVal; v >= eVal; v += stVal) vals.push(v);
        }
        return vals;
      }
    }
    return [];
  };

  const out: LoweredBodyEquation[] = [];
  const unrollAt = (idx: number, curSubs: Map<string, number | string>): void => {
    if (idx >= forIndexNodes.length) {
      for (const bn of bodyNodes) {
        out.push(...lowerBodyWithSubs(bn, curSubs));
      }
      return;
    }
    const fIndex = forIndexNodes[idx]!;
    const varName = Cst.ForIndex.variable(fIndex)?.text?.trim() || fIndex.child(0)?.text?.trim();
    if (!varName) return;
    const vals = getIndexValues(fIndex, curSubs);
    for (const val of vals) {
      const nextSubs = new Map<string, number | string>(curSubs);
      nextSubs.set(varName, val);
      unrollAt(idx + 1, nextSubs);
    }
  };
  unrollAt(0, new Map<string, number | string>(substitutions || []));
  return out;
}

interface IfBranch {
  conditionNode?: EquationCstNode;
  equationNodes: EquationCstNode[];
}

function collectIfBranches(node: EquationCstNode): IfBranch[] {
  const branches: IfBranch[] = [];
  let currentBranch: IfBranch | null = null;
  let inCondition = false;
  let inBody = false;

  for (const child of node.children || []) {
    const text = child.text?.trim() ?? "";
    const type = child.type ?? "";

    if (text === "if" || type === '"if"' || text === "elseif" || type === '"elseif"') {
      inCondition = true;
      inBody = false;
      currentBranch = { equationNodes: [] };
      branches.push(currentBranch);
    } else if (text === "else" || type === '"else"') {
      inCondition = false;
      inBody = true;
      currentBranch = { equationNodes: [] };
      branches.push(currentBranch);
    } else if (text === "then" || type === '"then"') {
      inCondition = false;
      inBody = true;
    } else if (text === "end if" || type === '"end if"') {
      inCondition = false;
      inBody = false;
      currentBranch = null;
    } else {
      if (inCondition && currentBranch && !currentBranch.conditionNode) {
        currentBranch.conditionNode = child;
      } else if (inBody && currentBranch) {
        if (text !== ";" && type !== '";"') {
          currentBranch.equationNodes.push(child);
        }
      }
    }
  }
  return branches;
}

export function lowerIfBodyEquationNode(
  flattener: EquationWalkContext["flattener"],
  dae: EquationWalkContext["dae"],
  prefix: string,
  node: EquationCstNode,
  substitutions: Map<string, number | string> | undefined,
  isInitial: boolean | undefined,
): LoweredBodyEquation[] {
  const scalarizeInlineSimpleEq = (
    lId: number,
    rId: number,
  ): { kind: EqKind; lhsExprId: number; rhsExprId: number }[] => {
    let expL = lId;
    let expR = rId;
    const isInlineArrayCall = (id: number): boolean => {
      if (id < 0) return false;
      const k = dae.getExprKind(id);
      if (k === ExprKind.Call) {
        const fn = dae.interner.resolve(dae.getExprData1(id));
        return Boolean(fn && !fn.startsWith("/*Real") && fn !== "Real");
      }
      if (k === ExprKind.Negate || k === ExprKind.Unary) {
        return isInlineArrayCall(dae.getExprLeft(id));
      }
      if (k === ExprKind.Binary) {
        return isInlineArrayCall(dae.getExprLeft(id)) || isInlineArrayCall(dae.getExprRight(id));
      }
      return false;
    };
    if (dae.getExprKind(expL) === ExprKind.Name) {
      const lName = dae.interner.resolve(dae.getExprData1(expL));
      if (lName && dae.hasArrayElements(lName)) {
        if (isInlineArrayCall(expR)) {
          return [{ kind: EqKind.Array, lhsExprId: expL, rhsExprId: expR }];
        }
        const ctor = expandVarToArrayCtor(lName, dae);
        if (ctor !== null) expL = ctor;
      }
    } else if (
      dae.getExprKind(expL) === ExprKind.ArrayCtor &&
      dae.getExprKind(expR) !== ExprKind.ArrayCtor &&
      isInlineArrayCall(expR)
    ) {
      let finalLhs = expL;
      let firstElem = dae.getExprLeft(expL);
      while (firstElem >= 0 && dae.getExprKind(firstElem) === ExprKind.ArrayCtor) {
        firstElem = dae.getExprLeft(firstElem);
      }
      if (firstElem >= 0 && dae.getExprKind(firstElem) === ExprKind.Name) {
        const elemName = dae.interner.resolve(dae.getExprData1(firstElem));
        if (elemName && elemName.includes("[")) {
          finalLhs = dae.addNameExpr(elemName.split("[")[0]!);
        }
      }
      return [{ kind: EqKind.Array, lhsExprId: finalLhs, rhsExprId: expR }];
    }
    if (dae.getExprKind(expR) === ExprKind.Name) {
      const rName = dae.interner.resolve(dae.getExprData1(expR));
      if (rName && dae.hasArrayElements(rName)) {
        const ctor = expandVarToArrayCtor(rName, dae);
        if (ctor !== null) expR = ctor;
      }
    }
    if (dae.getExprKind(expL) === ExprKind.ArrayCtor && dae.getExprKind(expR) === ExprKind.ArrayCtor) {
      const lElems = getArrayCtorElements(expL, dae);
      const rElems = getArrayCtorElements(expR, dae);
      if (lElems.length === rElems.length) {
        const out: { kind: EqKind; lhsExprId: number; rhsExprId: number }[] = [];
        for (let k = 0; k < lElems.length; k++) {
          out.push(...scalarizeInlineSimpleEq(lElems[k]!, rElems[k]!));
        }
        return out;
      }
    }
    if (isRealExpr(expL, dae) && !isRealExpr(expR, dae)) {
      expR = castToRealExpr(expR, dae);
    }
    return [{ kind: isInitial ? EqKind.InitialSimple : EqKind.Simple, lhsExprId: expL, rhsExprId: expR }];
  };

  const lowerInlineEqsWithSubs = (
    n: EquationCstNode | null | undefined,
    activeSubs: Map<string, number | string> | undefined,
  ): LoweredBodyEquation[] => {
    if (!n) return [];
    if (n.type === "some_equation" && n.childCount === 1) n = n.child(0);
    if (!n) return [];
    if (isCstNode(Cst.ForEquation, n) || n.type === "for_equation") {
      return unrollInlineForEquation(n, flattener, dae, prefix, activeSubs, (bn, nextSubs) =>
        lowerInlineEqsWithSubs(bn, nextSubs),
      );
    }
    if (isCstNode(Cst.IfEquation, n) || n.type === "if_equation") {
      const subBranches = collectIfBranches(n);
      let subStaticIdx: number | null = null;
      let subDynamic = false;
      for (let bi = 0; bi < subBranches.length; bi++) {
        const sb = subBranches[bi]!;
        if (sb.conditionNode) {
          const cId = flattener.lowerExpr(sb.conditionNode, dae, prefix, activeSubs);
          const ev = evalDaeExpr(cId, dae);
          if (ev === null) {
            subDynamic = true;
            break;
          } else if (ev === true) {
            subStaticIdx = bi;
            break;
          }
        } else {
          subStaticIdx = bi;
          break;
        }
      }
      if (!subDynamic) {
        if (subStaticIdx !== null) {
          const out: LoweredBodyEquation[] = [];
          for (const eqN of subBranches[subStaticIdx]!.equationNodes) {
            out.push(...lowerInlineEqsWithSubs(eqN, activeSubs));
          }
          return out;
        }
        return [];
      }
      if (subBranches.length > 0 && subBranches[0]!.conditionNode) {
        const subCondId = flattener.lowerExpr(subBranches[0]!.conditionNode, dae, prefix, activeSubs);
        const subThen: LoweredBodyEquation[] = [];
        for (const eqN of subBranches[0]!.equationNodes) {
          subThen.push(...lowerInlineEqsWithSubs(eqN, activeSubs));
        }
        const subElseIf: { conditionExprId: number; bodyEquations: LoweredBodyEquation[] }[] = [];
        const subElse: LoweredBodyEquation[] = [];
        for (let bi = 1; bi < subBranches.length; bi++) {
          const sb = subBranches[bi]!;
          if (sb.conditionNode) {
            const eCondId = flattener.lowerExpr(sb.conditionNode, dae, prefix, activeSubs);
            const bEqs: LoweredBodyEquation[] = [];
            for (const eqN of sb.equationNodes) bEqs.push(...lowerInlineEqsWithSubs(eqN, activeSubs));
            subElseIf.push({ conditionExprId: eCondId, bodyEquations: bEqs });
          } else {
            for (const eqN of sb.equationNodes) subElse.push(...lowerInlineEqsWithSubs(eqN, activeSubs));
          }
        }
        return [
          {
            kind: EqKind.If,
            lhsExprId: subCondId,
            rhsExprId: -1,
            thenEquations: subThen,
            elseIfClauses: subElseIf,
            elseEquations: subElse,
          },
        ];
      }
      return [];
    }
    if (n.type === "simple_equation") {
      const sides = extractSimpleEquationSides(n, flattener, dae, prefix, activeSubs);
      if (sides) {
        const lId = sides.lhsExprId;
        const rId = flattener.lowerExpr(sides.rhsNode, dae, prefix, activeSubs);
        return scalarizeInlineSimpleEq(lId, rId);
      }
    }
    if (n.type === "function_call") {
      const callId = flattener.lowerExpr(n, dae, prefix, activeSubs);
      return [{ kind: EqKind.FunctionCall, lhsExprId: callId, rhsExprId: -1 }];
    }
    for (const kid of n.children || []) {
      const res = lowerInlineEqsWithSubs(kid, activeSubs);
      if (res.length > 0) return res;
    }
    return [];
  };

  return lowerInlineEqsWithSubs(node, substitutions);
}

export function lowerIfEquation(
  ctx: EquationWalkContext,
  node: EquationCstNode,
  substitutions: Map<string, number | string> | undefined,
  isInitial: boolean | undefined,
): void {
  const { flattener, prefix, dae, walk } = ctx;
  const branches = collectIfBranches(node);

  // Check if condition can be statically evaluated
  let staticBranchIndex: number | null = null;
  let isDynamic = false;
  const keepBalancedRuntimeParamIf =
    !dae.extensionMetadata?.["isOldFrontend"] &&
    Boolean(flattener.options?.omcCompatibility) &&
    branches.some((br) => !br.conditionNode) &&
    !branches.some((br) => br.equationNodes.some((eqn) => branchNodeHasConnectOrAssert(eqn)));

  for (let i = 0; i < branches.length; i++) {
    const b = branches[i]!;
    if (b.conditionNode) {
      const condExprId = flattener.lowerExpr(b.conditionNode, dae, prefix, substitutions);
      if (condExprId >= 0) {
        let condType: string | null = null;
        const cKind = dae.getExprKind(condExprId);
        if (cKind === ExprKind.StringLiteral) condType = "String";
        else if (cKind === ExprKind.IntLiteral) condType = "Integer";
        else if (cKind === ExprKind.RealLiteral) condType = "Real";
        else if (cKind === ExprKind.Name) {
          const nm = dae.interner.resolve(dae.getExprData1(condExprId));
          const vIdx = dae.lookupVariable(nm) ?? dae.lookupVariable(`${prefix}${nm}`);
          if (vIdx >= 0) {
            const vt = dae.getVarType(vIdx);
            if (vt === VarType.String) condType = "String";
            else if (vt === VarType.Integer) condType = "Integer";
            else if (vt === VarType.Real) condType = "Real";
          }
        }
        if (condType !== null && condType !== "Boolean") {
          const condText = b.conditionNode.text?.trim() ?? "cond";
          dae.diagnostics.push({
            severity: "error",
            code: ModelicaErrorCode.CONDITIONAL_TYPE_MISMATCH.code,
            message: `Type error in conditional '${condText}'. Expected Boolean, got ${condType}.`,
            range: {
              startPosition: node.startPosition,
              endPosition: node.endPosition,
            },
          });
          return;
        }
      }
      if (
        keepBalancedRuntimeParamIf &&
        condExprId >= 0 &&
        exprReferencesRuntimeParameter(condExprId, dae, new Set(), true, false) &&
        condTouchesNestedRecordArray(condExprId, dae)
      ) {
        isDynamic = true;
        break;
      }
      const evaluated = evalDaeExpr(condExprId, dae);
      if (evaluated !== null && !dae.extensionMetadata?.["isOldFrontend"]) {
        const collectEvaluatedCondVarNames = (eId: number, out: Set<string>, depth = 0): void => {
          if (eId < 0 || depth > 64) return;
          const k = dae.getExprKind(eId);
          if (k === ExprKind.Binary) {
            const op = dae.getExprData1(eId);
            const l = dae.getExprLeft(eId);
            const r = dae.getExprRight(eId);
            collectEvaluatedCondVarNames(l, out, depth + 1);
            if (op === BinOp.And) {
              if (evalDaeExpr(l, dae) === false) return;
            } else if (op === BinOp.Or) {
              if (evalDaeExpr(l, dae) === true) return;
            }
            collectEvaluatedCondVarNames(r, out, depth + 1);
            return;
          }
          if (k === ExprKind.IfElse) {
            const c = dae.getExprData1(eId);
            collectEvaluatedCondVarNames(c, out, depth + 1);
            const cv = evalDaeExpr(c, dae);
            if (cv !== false) collectEvaluatedCondVarNames(dae.getExprLeft(eId), out, depth + 1);
            if (cv !== true) collectEvaluatedCondVarNames(dae.getExprRight(eId), out, depth + 1);
            return;
          }
          if (k === ExprKind.Unary || k === ExprKind.Negate) {
            collectEvaluatedCondVarNames(dae.getExprLeft(eId), out, depth + 1);
            return;
          }
          dae.collectExprVarNames(eId, out);
        };
        const condVars = new Set<string>();
        collectEvaluatedCondVarNames(condExprId, condVars);
        const meta = (dae.extensionMetadata ??= {});
        let evalSet = meta["evaluatedParams"] as Set<string> | undefined;
        if (!evalSet) {
          evalSet = new Set<string>();
          meta["evaluatedParams"] = evalSet;
        }
        let structSet = meta["structuralIfParams"] as Set<string> | undefined;
        if (!structSet) {
          structSet = new Set<string>();
          meta["structuralIfParams"] = structSet;
        }
        for (const vName of condVars) {
          const vIdx = dae.getVarIdxByName(vName);
          if (vIdx >= 0 && dae.getVarVariability(vIdx) === Variability.Parameter) {
            dae.setVarFinal(vIdx, true);
            evalSet.add(vName);
            structSet.add(vName);
          }
        }
      }
      if (evaluated === null) {
        isDynamic = true;
        break;
      } else if (evaluated === true) {
        staticBranchIndex = i;
        break;
      }
    } else {
      // else branch
      staticBranchIndex = i;
      break;
    }
  }

  if (!isDynamic) {
    if (!dae.extensionMetadata?.["isOldFrontend"] && !flattener.isOldFrontend) {
      const state = getFlatteningState(dae);
      for (let bi = 0; bi <= (staticBranchIndex ?? branches.length - 1); bi++) {
        const b = branches[bi];
        if (!b?.conditionNode) continue;
        const cId = flattener.lowerExpr(b.conditionNode, dae, prefix, substitutions);
        if (cId >= 0) {
          const condVars = new Set<string>();
          dae.collectExprVarNames(cId, condVars);
          for (const vName of condVars) {
            const vIdx = dae.getVarIdxByName(vName);
            if (vIdx >= 0 && dae.getVarVariability(vIdx) === Variability.Parameter) {
              (state.evaluatedParams ??= new Set<string>()).add(vName);
              if (dae.getVarType(vIdx) === VarType.Enumeration) {
                const extMeta = (dae.extensionMetadata ??= {});
                let evalSet = extMeta["evaluateParamNames"] as Set<string> | undefined;
                if (!evalSet) {
                  evalSet = new Set<string>();
                  extMeta["evaluateParamNames"] = evalSet;
                }
                evalSet.add(vName);
              }
            }
          }
        }
      }
    }
    if (staticBranchIndex !== null) {
      // Statically chosen branch: emit only its equations!
      const chosen = branches[staticBranchIndex]!;
      for (const eqNode of chosen.equationNodes) {
        walk(eqNode, substitutions, isInitial);
      }
    }
    return;
  }

  // Otherwise dynamic If equation in DAE
  if (isDynamic) {
    let hasConnectInNonParamIf = false;
    for (const b of branches) {
      for (const eq of b.equationNodes) {
        const connNode =
          eq.type === "connect_equation"
            ? eq
            : (eq.children || []).find((c: SyntaxNode) => c.type === "connect_equation");
        if (connNode) {
          const rawConn = connNode.text?.trim();
          const connText =
            rawConn === undefined ? "connect(...)" : rawConn.endsWith(";") ? rawConn.slice(0, -1) : rawConn;
          dae.diagnostics.push({
            severity: "error",
            code: ModelicaErrorCode.CONNECT_IN_NON_PARAM_IF.code,
            message: ModelicaErrorCode.CONNECT_IN_NON_PARAM_IF.message(connText),
            range: {
              startPosition: connNode.startPosition,
              endPosition: connNode.endPosition,
            },
          });
          hasConnectInNonParamIf = true;
          break;
        }
      }
      if (hasConnectInNonParamIf) break;
    }
    if (hasConnectInNonParamIf) return;
  }

  if (branches.length > 0 && branches[0]!.conditionNode) {
    const firstCondId = flattener.lowerExpr(branches[0]!.conditionNode, dae, prefix, substitutions);
    const ifIdx = dae.addIfEquation(firstCondId, isInitial ? 1 : 0);
    const meta = dae.getIfEquationMeta(ifIdx);

    const scalarizeInlineSimpleEq = (
      lId: number,
      rId: number,
    ): { kind: EqKind; lhsExprId: number; rhsExprId: number }[] => {
      let expL = lId;
      let expR = rId;
      const isInlineArrayCall = (id: number): boolean => {
        if (id < 0) return false;
        const k = dae.getExprKind(id);
        if (k === ExprKind.Call) {
          const fn = dae.interner.resolve(dae.getExprData1(id));
          return Boolean(fn && !fn.startsWith("/*Real") && fn !== "Real");
        }
        if (k === ExprKind.Negate || k === ExprKind.Unary) {
          return isInlineArrayCall(dae.getExprLeft(id));
        }
        if (k === ExprKind.Binary) {
          return isInlineArrayCall(dae.getExprLeft(id)) || isInlineArrayCall(dae.getExprRight(id));
        }
        return false;
      };
      if (dae.getExprKind(expL) === ExprKind.Name) {
        const lName = dae.interner.resolve(dae.getExprData1(expL));
        if (lName && dae.hasArrayElements(lName)) {
          if (isInlineArrayCall(expR)) {
            return [{ kind: EqKind.Array, lhsExprId: expL, rhsExprId: expR }];
          }
          const ctor = expandVarToArrayCtor(lName, dae);
          if (ctor !== null) expL = ctor;
        }
      } else if (
        dae.getExprKind(expL) === ExprKind.ArrayCtor &&
        dae.getExprKind(expR) !== ExprKind.ArrayCtor &&
        isInlineArrayCall(expR)
      ) {
        let finalLhs = expL;
        let firstElem = dae.getExprLeft(expL);
        while (firstElem >= 0 && dae.getExprKind(firstElem) === ExprKind.ArrayCtor) {
          firstElem = dae.getExprLeft(firstElem);
        }
        if (firstElem >= 0 && dae.getExprKind(firstElem) === ExprKind.Name) {
          const elemName = dae.interner.resolve(dae.getExprData1(firstElem));
          if (elemName && elemName.includes("[")) {
            finalLhs = dae.addNameExpr(elemName.split("[")[0]!);
          }
        }
        return [{ kind: EqKind.Array, lhsExprId: finalLhs, rhsExprId: expR }];
      }
      if (dae.getExprKind(expR) === ExprKind.Name) {
        const rName = dae.interner.resolve(dae.getExprData1(expR));
        if (rName && dae.hasArrayElements(rName)) {
          const ctor = expandVarToArrayCtor(rName, dae);
          if (ctor !== null) expR = ctor;
        }
      }
      if (dae.getExprKind(expL) === ExprKind.ArrayCtor && dae.getExprKind(expR) === ExprKind.ArrayCtor) {
        const lElems = getArrayCtorElements(expL, dae);
        const rElems = getArrayCtorElements(expR, dae);
        if (lElems.length === rElems.length) {
          const out: { kind: EqKind; lhsExprId: number; rhsExprId: number }[] = [];
          for (let k = 0; k < lElems.length; k++) {
            out.push(...scalarizeInlineSimpleEq(lElems[k]!, rElems[k]!));
          }
          return out;
        }
      }
      if (isRealExpr(expL, dae) && !isRealExpr(expR, dae)) {
        expR = castToRealExpr(expR, dae);
      }
      return [{ kind: isInitial ? EqKind.InitialSimple : EqKind.Simple, lhsExprId: expL, rhsExprId: expR }];
    };

    const lowerInlineEqs = (
      n: EquationCstNode | null | undefined,
      activeSubs: Map<string, number | string> | undefined = substitutions,
    ): LoweredBodyEquation[] => {
      if (!n) return [];
      if (n.type === "some_equation" && n.childCount === 1) n = n.child(0);
      if (!n) return [];
      if (isCstNode(Cst.ForEquation, n) || n.type === "for_equation") {
        return unrollInlineForEquation(n, flattener, dae, prefix, activeSubs, (bn, nextSubs) =>
          lowerInlineEqs(bn, nextSubs),
        );
      }
      if (isCstNode(Cst.IfEquation, n) || n.type === "if_equation") {
        const subBranches: IfBranch[] = [];
        let curB: IfBranch | null = null;
        let inCond = false;
        let inB = false;
        for (const child of n.children || []) {
          const text = child.text?.trim() ?? "";
          const type = child.type ?? "";
          if (text === "if" || type === '"if"' || text === "elseif" || type === '"elseif"') {
            inCond = true;
            inB = false;
            curB = { equationNodes: [] };
            subBranches.push(curB);
          } else if (text === "else" || type === '"else"') {
            inCond = false;
            inB = true;
            curB = { equationNodes: [] };
            subBranches.push(curB);
          } else if (text === "then" || type === '"then"') {
            inCond = false;
            inB = true;
          } else if (text === "end if" || type === '"end if"') {
            inCond = false;
            inB = false;
            curB = null;
          } else if (inCond && curB && !curB.conditionNode) {
            curB.conditionNode = child;
          } else if (inB && curB && text !== ";" && type !== '";"') {
            curB.equationNodes.push(child);
          }
        }
        let subStaticIdx: number | null = null;
        let subDynamic = false;
        for (let bi = 0; bi < subBranches.length; bi++) {
          const sb = subBranches[bi]!;
          if (sb.conditionNode) {
            const cId = flattener.lowerExpr(sb.conditionNode, dae, prefix, activeSubs);
            const ev = evalDaeExpr(cId, dae);
            if (ev === null) {
              subDynamic = true;
              break;
            } else if (ev === true) {
              subStaticIdx = bi;
              break;
            }
          } else {
            subStaticIdx = bi;
            break;
          }
        }
        if (!subDynamic) {
          if (subStaticIdx !== null) {
            const out: { kind: EqKind; lhsExprId: number; rhsExprId: number }[] = [];
            for (const eqN of subBranches[subStaticIdx]!.equationNodes) {
              out.push(...lowerInlineEqs(eqN, activeSubs));
            }
            return out;
          }
          return [];
        }
        if (subBranches.length > 0 && subBranches[0]!.conditionNode) {
          const subCondId = flattener.lowerExpr(subBranches[0]!.conditionNode, dae, prefix, activeSubs);
          const subThen: { kind: EqKind; lhsExprId: number; rhsExprId: number }[] = [];
          for (const eqN of subBranches[0]!.equationNodes) {
            subThen.push(...lowerInlineEqs(eqN, activeSubs));
          }
          const subElseIf: {
            conditionExprId: number;
            bodyEquations: LoweredBodyEquation[];
          }[] = [];
          const subElse: LoweredBodyEquation[] = [];
          for (let bi = 1; bi < subBranches.length; bi++) {
            const sb = subBranches[bi]!;
            if (sb.conditionNode) {
              const eCondId = flattener.lowerExpr(sb.conditionNode, dae, prefix, activeSubs);
              const bEqs: LoweredBodyEquation[] = [];
              for (const eqN of sb.equationNodes) bEqs.push(...lowerInlineEqs(eqN, activeSubs));
              subElseIf.push({ conditionExprId: eCondId, bodyEquations: bEqs });
            } else {
              for (const eqN of sb.equationNodes) subElse.push(...lowerInlineEqs(eqN, activeSubs));
            }
          }
          return [
            {
              kind: EqKind.If,
              lhsExprId: subCondId,
              rhsExprId: -1,
              thenEquations: subThen,
              elseIfClauses: subElseIf,
              elseEquations: subElse,
            },
          ];
        }
        return [];
      }
      if (n.type === "simple_equation") {
        const sides = extractSimpleEquationSides(n, flattener, dae, prefix, activeSubs);
        if (sides) {
          const lId = sides.lhsExprId;
          const rId = flattener.lowerExpr(sides.rhsNode, dae, prefix, activeSubs);
          return scalarizeInlineSimpleEq(lId, rId);
        }
      }
      if (n.type === "function_call") {
        const callId = flattener.lowerExpr(n, dae, prefix, activeSubs);
        return [{ kind: EqKind.FunctionCall, lhsExprId: callId, rhsExprId: -1 }];
      }
      for (const kid of n.children || []) {
        const res = lowerInlineEqs(kid, activeSubs);
        if (res.length > 0) return res;
      }
      return [];
    };

    for (const eqNode of branches[0]!.equationNodes) {
      const eqs = lowerInlineEqs(eqNode);
      if (eqs.length > 0 && meta) {
        meta.thenEquations.push(...eqs);
      }
    }

    for (let i = 1; i < branches.length; i++) {
      const b = branches[i]!;
      if (b.conditionNode) {
        const elseCondId = flattener.lowerExpr(b.conditionNode, dae, prefix, substitutions);
        const bodyEqs: { kind: EqKind; lhsExprId: number; rhsExprId: number }[] = [];
        for (const eqNode of b.equationNodes) {
          const eqs = lowerInlineEqs(eqNode);
          if (eqs.length > 0) bodyEqs.push(...eqs);
        }
        if (meta) {
          meta.elseIfClauses.push({
            conditionExprId: elseCondId,
            bodyEquations: bodyEqs,
          });
        }
      } else {
        // Else branch
        if (meta) {
          if (!meta.elseEquations) meta.elseEquations = [];
          for (const eqNode of b.equationNodes) {
            const eqs = lowerInlineEqs(eqNode);
            if (eqs.length > 0) meta.elseEquations.push(...eqs);
          }
        }
      }
    }
    return;
  }
  for (const kid of (node.children || []) as EquationCstNode[]) {
    if (kid.type !== "class_definition") {
      walk(kid, substitutions, isInitial);
    }
  }
}

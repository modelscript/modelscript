// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Union-find alias elimination pass over DAE arena equations and expressions.
 */

import type { WasmDaeEquations } from "./equations.js";
import {
  type ArenaStateMachine,
  BinOp,
  Causality,
  EqKind,
  ExprKind,
  StmtKind,
  UnaryOp,
  VarAttrKind,
  VarType,
  Variability,
} from "./types.js";

function isZeroLiteralExpr(dae: WasmDaeEquations, exprId: number): boolean {
  if (exprId < 0 || exprId === 0xffffffff) return false;
  const kind = dae.getExprKind(exprId);
  if (kind === ExprKind.IntLiteral) return dae.getExprData1(exprId) === 0;
  if (kind === ExprKind.RealLiteral) return dae.getExprRealValue(exprId) === 0;
  if (kind === ExprKind.Negate) {
    const inner = dae.getExprLeft(exprId) >= 0 ? dae.getExprLeft(exprId) : dae.getExprData1(exprId);
    return isZeroLiteralExpr(dae, inner);
  }
  if (kind === ExprKind.Unary && dae.getExprData1(exprId) === UnaryOp.Negate) {
    return isZeroLiteralExpr(dae, dae.getExprLeft(exprId));
  }
  return false;
}

function extractSignedName(dae: WasmDaeEquations, exprId: number): { nameId: number; negated: boolean } | null {
  let curr = exprId;
  let negated = false;
  for (let depth = 0; depth < 16; depth++) {
    if (curr < 0 || curr === 0xffffffff) return null;
    const kind = dae.getExprKind(curr);
    if (kind === ExprKind.Name) {
      return { nameId: dae.getExprData1(curr), negated };
    }
    if (kind === ExprKind.Negate) {
      curr = dae.getExprLeft(curr) >= 0 ? dae.getExprLeft(curr) : dae.getExprData1(curr);
      negated = !negated;
      continue;
    }
    if (kind === ExprKind.Unary && dae.getExprData1(curr) === UnaryOp.Negate) {
      curr = dae.getExprLeft(curr);
      negated = !negated;
      continue;
    }
    return null;
  }
  return null;
}

function extractTwoTermZeroSum(
  dae: WasmDaeEquations,
  exprId: number,
): { name1: number; name2: number; negated: boolean } | null {
  if (exprId < 0 || exprId === 0xffffffff) return null;
  if (dae.getExprKind(exprId) !== ExprKind.Binary) return null;
  const op = dae.getExprData1(exprId) as BinOp;
  if (op !== BinOp.Add && op !== BinOp.Sub) return null;
  const s1 = extractSignedName(dae, dae.getExprLeft(exprId));
  if (!s1) return null;
  const s2 = extractSignedName(dae, dae.getExprRight(exprId));
  if (!s2) return null;
  // s1 + s2 = 0  <=>  s1 = -s2  (negated iff s1.negated === s2.negated)
  // s1 - s2 = 0  <=>  s1 =  s2  (negated iff s1.negated !== s2.negated)
  const negated = op === BinOp.Add ? s1.negated === s2.negated : s1.negated !== s2.negated;
  return { name1: s1.nameId, name2: s2.nameId, negated };
}

function extractAliasEquation(
  dae: WasmDaeEquations,
  lhs: number,
  rhs: number,
): { name1: number; name2: number; negated: boolean; isZeroSum: boolean } | null {
  const sl = extractSignedName(dae, lhs);
  const sr = extractSignedName(dae, rhs);
  if (sl && sr) {
    return {
      name1: sl.nameId,
      name2: sr.nameId,
      negated: sl.negated !== sr.negated,
      isZeroSum: false,
    };
  }
  if (isZeroLiteralExpr(dae, rhs)) {
    const pair = extractTwoTermZeroSum(dae, lhs);
    if (pair) return { ...pair, isZeroSum: true };
  }
  if (isZeroLiteralExpr(dae, lhs)) {
    const pair = extractTwoTermZeroSum(dae, rhs);
    if (pair) return { ...pair, isZeroSum: true };
  }
  return null;
}

function negateAttrExpr(dae: WasmDaeEquations, exprId: number): number {
  if (exprId < 0) return exprId;
  const kind = dae.getExprKind(exprId);
  if (kind === ExprKind.RealLiteral) {
    return dae.addRealLiteral(-dae.getExprRealValue(exprId));
  }
  if (kind === ExprKind.IntLiteral) {
    return dae.addIntLiteral(-dae.getExprData1(exprId));
  }
  if (kind === ExprKind.Negate) {
    return dae.getExprLeft(exprId) >= 0 ? dae.getExprLeft(exprId) : dae.getExprData1(exprId);
  }
  if (kind === ExprKind.Unary && dae.getExprData1(exprId) === UnaryOp.Negate) {
    return dae.getExprLeft(exprId);
  }
  return dae.addNegateExpr(exprId);
}

/**
 * Performs union-find alias elimination across trivial positive and negated equality and
 * connection equations (`x = y`, `x = -y`, `-x = y`, `x + y = 0`) in `dae`, propagating
 * attributes (`start`, `fixed`, `min`, `max`, `nominal`, `stateSelect`) to the canonical
 * representative variable, rewriting references cleanly, and removing only the spanning-tree
 * alias equations.
 *
 * @param dae - Target `WasmDaeEquations` (`DAEBuilder`) arena.
 */
export function eliminateArenaAliases(dae: WasmDaeEquations): void {
  // Union-find parent map: childNameId -> { parent: parentNameId, negated: child == -parent }
  const aliasMap = new Map<number, { parent: number; negated: boolean }>();

  function find(id: number): { root: number; negated: boolean } {
    let curr = id;
    let parity = false;
    const path: { node: number; edgeNeg: boolean }[] = [];
    while (aliasMap.has(curr)) {
      const entry = aliasMap.get(curr)!;
      path.push({ node: curr, edgeNeg: entry.negated });
      parity = parity !== entry.negated;
      curr = entry.parent;
    }
    let accParity = false;
    for (let k = path.length - 1; k >= 0; k--) {
      const item = path[k]!;
      accParity = accParity !== item.edgeNeg;
      aliasMap.set(item.node, { parent: curr, negated: accParity });
    }
    return { root: curr, negated: parity };
  }

  const connectorPrefixes = new Set<string>();
  for (let i = 0; i < dae.varCount; i++) {
    if (dae.isVarFlow(i) || dae.isVarStream(i)) {
      const vn = dae.getVarName(i);
      const lastDot = vn.lastIndexOf(".");
      if (lastDot > 0) {
        connectorPrefixes.add(vn.slice(0, lastDot));
      }
    }
  }

  const scoreCache = new Map<number, number>();
  function getVarScore(nameId: number): number {
    const cached = scoreCache.get(nameId);
    if (cached !== undefined) return cached;

    const vIdx = dae.lookupVariable(nameId);
    const name = dae.interner.resolve(nameId) || "";
    let score = 0;
    if (vIdx >= 0) {
      const vari = dae.getVarVariability(vIdx);
      if (vari === Variability.Constant) score += 2000;
      else if (vari === Variability.Parameter) score += 1000;
    }
    const lastDot = name.lastIndexOf(".");
    const parentPrefix = lastDot > 0 ? name.slice(0, lastDot) : "";
    if (
      (parentPrefix && connectorPrefixes.has(parentPrefix)) ||
      name.includes(".flange") ||
      name.includes(".port") ||
      name.includes(".support")
    ) {
      score -= 500;
    }
    const dotCount = (name.match(/\./g) || []).length;
    score -= dotCount * 10;
    score -= name.length;
    scoreCache.set(nameId, score);
    return score;
  }

  const treeEqIndices = new Set<number>();

  function union(id1: number, id2: number, edgeNegated: boolean, eqIdx: number): void {
    const r1 = find(id1);
    const r2 = find(id2);
    if (r1.root !== r2.root) {
      const rootNegated = (r1.negated !== r2.negated) !== edgeNegated;
      if (getVarScore(r1.root) >= getVarScore(r2.root)) {
        aliasMap.set(r2.root, { parent: r1.root, negated: rootNegated });
      } else {
        aliasMap.set(r1.root, { parent: r2.root, negated: rootNegated });
      }
      treeEqIndices.add(eqIdx);
    }
  }

  for (let i = 0; i < dae.eqCount; i++) {
    if (dae.isEqRemoved(i) || dae.isEqInitial(i)) continue;
    const kind = dae.getEqKind(i);
    if (kind === EqKind.Connect || kind === EqKind.Simple) {
      const lhs = dae.getEqLhs(i);
      const rhs = dae.getEqRhs(i);
      const parsed = extractAliasEquation(dae, lhs, rhs);
      if (!parsed) continue;

      const { name1, name2, negated, isZeroSum } = parsed;
      const vIdx1 = dae.lookupVariable(name1);
      const vIdx2 = dae.lookupVariable(name2);

      // Do not collapse raw positive Connect equations involving unexpanded flow variables
      if (
        kind === EqKind.Connect &&
        !isZeroSum &&
        !negated &&
        ((vIdx1 >= 0 && dae.isVarFlow(vIdx1)) || (vIdx2 >= 0 && dae.isVarFlow(vIdx2)))
      ) {
        continue;
      }
      if (vIdx1 < 0 || vIdx2 < 0) {
        continue;
      }
      const type1 = dae.getVarType(vIdx1);
      const type2 = dae.getVarType(vIdx2);
      if (type1 !== type2) {
        continue;
      }
      if (negated && type1 !== VarType.Real && type1 !== VarType.Integer) {
        continue;
      }
      union(name1, name2, negated, i);
    }
  }

  if (aliasMap.size === 0) return;

  let hasNegatedAlias = false;
  const nonTreeEqLhsRoots = new Set<number>();
  for (let i = 0; i < dae.eqCount; i++) {
    if (dae.isEqRemoved(i) || dae.isEqInitial(i) || treeEqIndices.has(i)) continue;
    if (dae.getEqKind(i) !== EqKind.Simple) continue;
    const lhs = dae.getEqLhs(i);
    if (lhs >= 0 && dae.getExprKind(lhs) === ExprKind.Name) {
      nonTreeEqLhsRoots.add(find(dae.getExprData1(lhs)).root);
    }
  }
  const pendingBindingEqs: { rootNameId: number; targetExpr: number }[] = [];

  for (const elimNameId of aliasMap.keys()) {
    const { root: rootNameId, negated: isNegated } = find(elimNameId);
    if (rootNameId === elimNameId) continue;
    if (isNegated) hasNegatedAlias = true;

    const vElim = dae.lookupVariable(elimNameId);
    const vRoot = dae.lookupVariable(rootNameId);
    if (vElim < 0 || vRoot < 0 || vElim === vRoot) continue;

    const vElimVar = dae.getVarVariability(vElim);
    const vRootVar = dae.getVarVariability(vRoot);

    if (dae.isVarFixed(vElim) && !dae.isVarFixed(vRoot)) {
      if (vElimVar === vRootVar) {
        dae.setVarFixed(vRoot, true);
        const fixedAttr = dae.getVarAttrExprId(vElim, "fixed");
        if (fixedAttr !== undefined) {
          dae.setVarAttr(vRoot, "fixed", fixedAttr);
          dae.setVarAttrExpr(vRoot, VarAttrKind.Fixed, fixedAttr);
        }
      }
    }

    const elimExplicitExpr = dae.getExplicitVarExpression?.(vElim);
    const elimExpr = elimExplicitExpr ?? dae.getVarExpression(vElim);
    const rootExpr = dae.getExplicitVarExpression?.(vRoot) ?? dae.getVarExpression(vRoot);
    if (elimExpr !== undefined && elimExpr >= 0) {
      const targetExpr = isNegated ? negateAttrExpr(dae, elimExpr) : elimExpr;
      const isNonParamExplicit =
        elimExplicitExpr !== undefined &&
        elimExplicitExpr >= 0 &&
        vElimVar !== Variability.Parameter &&
        vElimVar !== Variability.Constant;
      if ((rootExpr === undefined || rootExpr < 0) && !(isNonParamExplicit && nonTreeEqLhsRoots.has(rootNameId))) {
        dae.setVarExpression(vRoot, targetExpr);
      } else if (isNonParamExplicit) {
        pendingBindingEqs.push({ rootNameId, targetExpr });
      }
    }

    const isTopLevelInputRoot = dae.getVarCausality(vRoot) === Causality.Input && !dae.getVarName(vRoot).includes(".");
    if (!isTopLevelInputRoot) {
      const elimStartVal = dae.getVarStartValue(vElim);
      if (elimStartVal !== 0 && dae.getVarStartValue(vRoot) === 0) {
        dae.setVarStartValue(vRoot, isNegated ? -elimStartVal : elimStartVal);
      }

      const elimStartAttr = dae.getVarAttrExprId(vElim, "start");
      if (elimStartAttr !== undefined && dae.getVarAttrExprId(vRoot, "start") === undefined) {
        const targetStartAttr = isNegated ? negateAttrExpr(dae, elimStartAttr) : elimStartAttr;
        dae.setVarAttr(vRoot, "start", targetStartAttr);
      }
    }

    const elimMin = dae.getVarAttrExprId(vElim, "min");
    const elimMax = dae.getVarAttrExprId(vElim, "max");
    if (isNegated) {
      if (elimMin !== undefined && dae.getVarAttrExprId(vRoot, "max") === undefined) {
        const flippedMax = negateAttrExpr(dae, elimMin);
        dae.setVarAttr(vRoot, "max", flippedMax);
        dae.setVarAttrExpr(vRoot, VarAttrKind.Max, flippedMax);
      }
      if (elimMax !== undefined && dae.getVarAttrExprId(vRoot, "min") === undefined) {
        const flippedMin = negateAttrExpr(dae, elimMax);
        dae.setVarAttr(vRoot, "min", flippedMin);
        dae.setVarAttrExpr(vRoot, VarAttrKind.Min, flippedMin);
      }
    } else {
      if (elimMin !== undefined && dae.getVarAttrExprId(vRoot, "min") === undefined) {
        dae.setVarAttr(vRoot, "min", elimMin);
        dae.setVarAttrExpr(vRoot, VarAttrKind.Min, elimMin);
      }
      if (elimMax !== undefined && dae.getVarAttrExprId(vRoot, "max") === undefined) {
        dae.setVarAttr(vRoot, "max", elimMax);
        dae.setVarAttrExpr(vRoot, VarAttrKind.Max, elimMax);
      }
    }

    const elimNominal = dae.getVarAttrExprId(vElim, "nominal");
    if (elimNominal !== undefined && dae.getVarAttrExprId(vRoot, "nominal") === undefined) {
      dae.setVarAttr(vRoot, "nominal", elimNominal);
      dae.setVarAttrExpr(vRoot, VarAttrKind.Nominal, elimNominal);
    }

    const elimStateSelect = dae.getVarAttrExprId(vElim, "stateSelect") ?? dae.getVarAttrExprId(vElim, "StateSelect");
    if (
      elimStateSelect !== undefined &&
      dae.getVarAttrExprId(vRoot, "stateSelect") === undefined &&
      dae.getVarAttrExprId(vRoot, "StateSelect") === undefined
    ) {
      dae.setVarAttr(vRoot, "stateSelect", elimStateSelect);
    }

    dae.removeVariable(vElim);
    dae.addAlias(vElim, rootNameId, isNegated);
  }

  // 1. Update positive Name expressions in-place so existing positive expression IDs remain stable
  const initialExprCount = dae.exprCount;
  for (let i = 0; i < initialExprCount; i++) {
    if (dae.getExprKind(i) === ExprKind.Name) {
      const nameId = dae.getExprData1(i);
      const res = find(nameId);
      if (res.root !== nameId && !res.negated) {
        if (dae.exports?.dae_setExprData1) {
          dae.exports.dae_setExprData1(dae.ptr, i, res.root);
        }
      }
    }
  }

  for (const { rootNameId, targetExpr } of pendingBindingEqs) {
    if (dae.getExprKind(targetExpr) === ExprKind.Name) {
      const res = find(dae.getExprData1(targetExpr));
      if (res.root === rootNameId && !res.negated) continue;
    }
    dae.addEquation(EqKind.Simple, dae.addExpression(ExprKind.Name, rootNameId), targetExpr);
  }

  // 2. If any negated aliases exist, cleanly rewrite expressions containing negated aliases
  const rewriteMemo = new Map<number, number>();
  const visitingExprs = new Set<number>();
  const negNameCache = new Map<number, number>();

  const rewriteAliasExpr = (exprId: number): number => {
    if (!hasNegatedAlias) return exprId;
    if (exprId < 0 || exprId === 0xffffffff) return exprId;
    const cached = rewriteMemo.get(exprId);
    if (cached !== undefined) return cached;
    if (visitingExprs.has(exprId)) return exprId;
    visitingExprs.add(exprId);

    let resId = exprId;
    const kind = dae.getExprKind(exprId);

    switch (kind) {
      case ExprKind.Name: {
        const nameId = dae.getExprData1(exprId);
        const resolved = find(nameId);
        if (resolved.negated) {
          let negNode = negNameCache.get(resolved.root);
          if (negNode === undefined) {
            const rootNameExpr = dae.addExpression(ExprKind.Name, resolved.root, 0, 0);
            negNode = dae.addNegateExpr(rootNameExpr);
            negNameCache.set(resolved.root, negNode);
          }
          resId = negNode;
        }
        break;
      }
      case ExprKind.Negate:
      case ExprKind.Unary: {
        const isNeg = kind === ExprKind.Negate || dae.getExprData1(exprId) === UnaryOp.Negate;
        const operand =
          kind === ExprKind.Negate
            ? dae.getExprLeft(exprId) >= 0
              ? dae.getExprLeft(exprId)
              : dae.getExprData1(exprId)
            : dae.getExprLeft(exprId);
        if (isNeg && operand >= 0 && dae.getExprKind(operand) === ExprKind.Name) {
          const resolved = find(dae.getExprData1(operand));
          if (resolved.negated) {
            // -(-root) -> +root (collapse double negation cleanly)
            resId = dae.addExpression(ExprKind.Name, resolved.root, 0, 0);
            break;
          }
        }
        const newOp = rewriteAliasExpr(operand);
        if (newOp !== operand) {
          if (isNeg) {
            const nk = dae.getExprKind(newOp);
            if (nk === ExprKind.Negate) {
              resId = dae.getExprLeft(newOp) >= 0 ? dae.getExprLeft(newOp) : dae.getExprData1(newOp);
            } else if (nk === ExprKind.Unary && dae.getExprData1(newOp) === UnaryOp.Negate) {
              resId = dae.getExprLeft(newOp);
            } else {
              resId = kind === ExprKind.Negate ? dae.addNegateExpr(newOp) : dae.addUnaryExpr(UnaryOp.Negate, newOp);
            }
          } else {
            resId = dae.addUnaryExpr(dae.getExprData1(exprId) as UnaryOp, newOp);
          }
        }
        break;
      }
      case ExprKind.Der:
      case ExprKind.Pre: {
        const inner = dae.getExprData1(exprId);
        if (inner >= 0 && dae.getExprKind(inner) === ExprKind.Name) {
          const resolved = find(dae.getExprData1(inner));
          if (resolved.negated) {
            const rootNameExpr = dae.addExpression(ExprKind.Name, resolved.root, 0, 0);
            const wrapped = kind === ExprKind.Der ? dae.addDerExpr(rootNameExpr) : dae.addPreExpr(rootNameExpr);
            resId = dae.addNegateExpr(wrapped);
            break;
          }
        }
        const newInner = rewriteAliasExpr(inner);
        if (newInner !== inner) {
          resId = kind === ExprKind.Der ? dae.addDerExpr(newInner) : dae.addPreExpr(newInner);
        }
        break;
      }
      case ExprKind.Binary: {
        const op = dae.getExprData1(exprId) as BinOp;
        const left = dae.getExprLeft(exprId);
        const right = dae.getExprRight(exprId);
        const nLeft = rewriteAliasExpr(left);
        const nRight = rewriteAliasExpr(right);
        if (nLeft !== left || nRight !== right) {
          if (op === BinOp.Sub && nRight !== right && dae.getExprKind(nRight) === ExprKind.Negate) {
            const innerRight = dae.getExprLeft(nRight) >= 0 ? dae.getExprLeft(nRight) : dae.getExprData1(nRight);
            resId = dae.addBinaryExpr(BinOp.Add, nLeft, innerRight);
          } else {
            resId = dae.addBinaryExpr(op, nLeft, nRight);
          }
        }
        break;
      }
      case ExprKind.IfElse: {
        const c = dae.getExprData1(exprId);
        const t = dae.getExprLeft(exprId);
        const f = dae.getExprRight(exprId);
        const nc = rewriteAliasExpr(c);
        const nt = rewriteAliasExpr(t);
        const nf = rewriteAliasExpr(f);
        if (nc !== c || nt !== t || nf !== f) {
          resId = dae.addIfElse(nc, nt, nf);
        }
        break;
      }
      case ExprKind.Call: {
        const fnId = dae.getExprData1(exprId);
        const argCount = dae.getExprRight(exprId);
        if (argCount > 0) {
          const firstArg = dae.getExprLeft(exprId);
          const args: number[] = [];
          let changed = false;
          for (let a = 0; a < argCount; a++) {
            const orig = a === 0 ? firstArg : dae.getExprLeft(exprId + a);
            const next = rewriteAliasExpr(orig);
            if (next !== orig) changed = true;
            args.push(next);
          }
          if (changed) {
            resId = dae.addCallExpr(fnId, args);
          }
        }
        break;
      }
      case ExprKind.Subscript: {
        const baseExpr = dae.getExprData1(exprId);
        const subCount = dae.getExprRight(exprId);
        const nBase = rewriteAliasExpr(baseExpr);
        let changed = nBase !== baseExpr;
        const subs: number[] = [];
        if (subCount > 0) {
          for (let a = 0; a < subCount; a++) {
            const orig = a === 0 ? dae.getExprLeft(exprId) : dae.getExprLeft(exprId + a);
            const next = rewriteAliasExpr(orig);
            if (next !== orig) changed = true;
            subs.push(next);
          }
          if (changed) {
            resId = dae.addSubscriptExpr(nBase, subs);
          }
        } else {
          const orig = dae.getExprLeft(exprId);
          const next = orig >= 0 && orig !== 0xffffffff ? rewriteAliasExpr(orig) : orig;
          if (changed || next !== orig) {
            resId = next >= 0 && next !== 0xffffffff ? dae.addSubscript(nBase, next) : nBase;
          }
        }
        break;
      }
      case ExprKind.ArrayCtor:
      case ExprKind.Tuple: {
        const count = dae.getExprData1(exprId);
        if (count > 0) {
          const redirect = dae.getExprRight(exprId);
          const baseId = redirect >= 0 && redirect !== 0xffffffff ? redirect : exprId;
          const elems: number[] = [];
          let changed = false;
          for (let a = 0; a < count; a++) {
            const orig = a === 0 ? dae.getExprLeft(exprId) : dae.getExprLeft(baseId + a);
            const next = rewriteAliasExpr(orig);
            if (next !== orig) changed = true;
            elems.push(next);
          }
          if (changed) {
            resId = kind === ExprKind.ArrayCtor ? dae.addArrayCtorExpr(elems) : dae.addTupleExpr(elems);
          }
        }
        break;
      }
      case ExprKind.Range: {
        const start = dae.getExprData1(exprId);
        const step = dae.getExprLeft(exprId);
        const stop = dae.getExprRight(exprId);
        const nStart = rewriteAliasExpr(start);
        const nStep = step >= 0 && step !== 0xffffffff ? rewriteAliasExpr(step) : step;
        const nStop = rewriteAliasExpr(stop);
        if (nStart !== start || nStep !== step || nStop !== stop) {
          resId = dae.addRange(nStart, nStop, nStep);
        }
        break;
      }
      default:
        break;
    }

    visitingExprs.delete(exprId);
    rewriteMemo.set(exprId, resId);
    return resId;
  };

  if (hasNegatedAlias) {
    for (let i = 0; i < dae.eqCount; i++) {
      if (dae.isEqRemoved(i) || treeEqIndices.has(i)) continue;
      const lhs = dae.getEqLhs(i);
      const rhs = dae.getEqRhs(i);
      const nLhs = rewriteAliasExpr(lhs);
      const nRhs = rewriteAliasExpr(rhs);
      if (nLhs !== lhs) dae.setEqLhs(i, nLhs);
      if (nRhs !== rhs) dae.setEqRhs(i, nRhs);

      const whenMeta = dae.getWhenEquationMeta(i);
      if (whenMeta) {
        whenMeta.conditionExprId = rewriteAliasExpr(whenMeta.conditionExprId);
        for (const eq of whenMeta.bodyEquations) {
          eq.lhsExprId = rewriteAliasExpr(eq.lhsExprId);
          eq.rhsExprId = rewriteAliasExpr(eq.rhsExprId);
        }
        for (const ew of whenMeta.elseWhenClauses) {
          ew.conditionExprId = rewriteAliasExpr(ew.conditionExprId);
          for (const eq of ew.bodyEquations) {
            eq.lhsExprId = rewriteAliasExpr(eq.lhsExprId);
            eq.rhsExprId = rewriteAliasExpr(eq.rhsExprId);
          }
        }
        if (whenMeta.elseEquations) {
          for (const eq of whenMeta.elseEquations) {
            eq.lhsExprId = rewriteAliasExpr(eq.lhsExprId);
            eq.rhsExprId = rewriteAliasExpr(eq.rhsExprId);
          }
        }
      }

      const forMeta = dae.getForEquationMeta(i);
      if (forMeta) {
        forMeta.rangeExprId = rewriteAliasExpr(forMeta.rangeExprId);
        for (const eq of forMeta.bodyEquations) {
          eq.lhsExprId = rewriteAliasExpr(eq.lhsExprId);
          eq.rhsExprId = rewriteAliasExpr(eq.rhsExprId);
        }
      }

      const ifMeta = dae.getIfEquationMeta(i);
      if (ifMeta) {
        ifMeta.conditionExprId = rewriteAliasExpr(ifMeta.conditionExprId);
        for (const eq of ifMeta.thenEquations) {
          eq.lhsExprId = rewriteAliasExpr(eq.lhsExprId);
          eq.rhsExprId = rewriteAliasExpr(eq.rhsExprId);
        }
        for (const ei of ifMeta.elseIfClauses) {
          ei.conditionExprId = rewriteAliasExpr(ei.conditionExprId);
          for (const eq of ei.bodyEquations) {
            eq.lhsExprId = rewriteAliasExpr(eq.lhsExprId);
            eq.rhsExprId = rewriteAliasExpr(eq.rhsExprId);
          }
        }
        if (ifMeta.elseEquations) {
          for (const eq of ifMeta.elseEquations) {
            eq.lhsExprId = rewriteAliasExpr(eq.lhsExprId);
            eq.rhsExprId = rewriteAliasExpr(eq.rhsExprId);
          }
        }
      }
    }

    for (let i = 0; i < dae.varCount; i++) {
      if (dae.isVarRemoved(i)) continue;
      const exprId = dae.getVarExpression(i);
      if (exprId !== undefined && exprId >= 0) {
        const nExpr = rewriteAliasExpr(exprId);
        if (nExpr !== exprId) {
          dae.setVarExpression(i, nExpr);
        }
      }
      for (const attr of ["start", "min", "max", "nominal", "fixed"] as const) {
        const attrId = dae.getVarAttrExprId(i, attr);
        if (attrId !== undefined && attrId >= 0) {
          const nAttrId = rewriteAliasExpr(attrId);
          if (nAttrId !== attrId) {
            dae.setVarAttr(i, attr, nAttrId);
          }
        }
      }
    }

    for (let s = 0; s < dae.stmtCount; s++) {
      const sk = dae.getStmtKind(s);
      if (sk === StmtKind.Assignment) {
        const target = dae.getStmtData1(s);
        const src = dae.getStmtLeft(s);
        const nSrc = src >= 0 ? rewriteAliasExpr(src) : src;
        if (target >= 0 && dae.getExprKind(target) === ExprKind.Name) {
          const resolved = find(dae.getExprData1(target));
          if (resolved.negated) {
            dae.setStmtData1(s, dae.addExpression(ExprKind.Name, resolved.root, 0, 0));
            dae.setStmtLeft(s, negateAttrExpr(dae, nSrc));
            continue;
          }
        }
        if (nSrc !== src) dae.setStmtLeft(s, nSrc);
      } else if (sk === StmtKind.If || sk === StmtKind.While || sk === StmtKind.When || sk === StmtKind.Block) {
        const cond = dae.getStmtData1(s);
        if (cond >= 0 && cond !== 0xffffffff) {
          const nCond = rewriteAliasExpr(cond);
          if (nCond !== cond) dae.setStmtData1(s, nCond);
        }
      } else if (sk === StmtKind.For || sk === StmtKind.ComplexAssignment) {
        const rhs = dae.getStmtLeft(s);
        if (rhs >= 0 && rhs !== 0xffffffff) {
          const nRhs = rewriteAliasExpr(rhs);
          if (nRhs !== rhs) dae.setStmtLeft(s, nRhs);
        }
      } else if (sk === StmtKind.ProcedureCall) {
        const callId = dae.getStmtData1(s);
        if (callId >= 0 && callId !== 0xffffffff) {
          const nCallId = rewriteAliasExpr(callId);
          if (nCallId !== callId) dae.setStmtData1(s, nCallId);
        }
      }
    }
  }

  // Update targetNameId and expressions in stateMachines if any state equation targets an aliased variable
  const updateStateMachineAliases = (sm: ArenaStateMachine): void => {
    for (const st of sm.states) {
      for (const eq of st.equations) {
        const resolved = find(eq.targetNameId);
        if (resolved.root !== eq.targetNameId || resolved.negated) {
          eq.targetNameId = resolved.root;
          eq.exprId = rewriteAliasExpr(eq.exprId);
          if (resolved.negated) {
            eq.exprId = negateAttrExpr(dae, eq.exprId);
          }
        } else if (hasNegatedAlias) {
          eq.exprId = rewriteAliasExpr(eq.exprId);
        }
      }
      if (hasNegatedAlias) {
        for (const tr of sm.transitions) {
          tr.conditionExprId = rewriteAliasExpr(tr.conditionExprId);
        }
      }
      if (st.stateMachines) {
        for (const childSm of st.stateMachines) {
          updateStateMachineAliases(childSm);
        }
      }
    }
  };
  for (const sm of dae.stateMachines) {
    updateStateMachineAliases(sm);
  }

  // Clear self-referential binding expressions (x = x) introduced by alias substitution
  for (let i = 0; i < dae.varCount; i++) {
    if (dae.isVarRemoved(i)) continue;
    const exprId = dae.getVarExpression(i);
    if (exprId !== undefined && exprId >= 0 && dae.getExprKind(exprId) === ExprKind.Name) {
      if (dae.getExprData1(exprId) === dae.getVarNameId(i)) {
        dae.removeVarAttr(i, "binding");
      }
    }
  }

  // Remove ONLY the spanning-tree alias equations that established each alias union
  // (preserving any duplicate or over-constraining equations such as `x = y; x = y;`).
  for (const eqIdx of treeEqIndices) {
    dae.removeEquation(eqIdx);
  }
}

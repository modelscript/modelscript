// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Array-Preserving Loop Alias Elimination (`eliminateVectorArenaAliases`).
 */

import { BinOp, type DAEBuilder, EqKind, ExprKind, UnaryOp, Variability } from "../../dae/wasm_dae.js";
import {
  cloneArenaExpression,
  extractRangeInterval,
  getSubscriptArgs,
  parseAffineSubscriptExpr,
} from "./vector_usage.js";

export interface VectorAliasEntry {
  /** Eliminated array variable name. */
  readonly eliminatedVar: string;
  /** Target canonical array variable name (or `null` when aliased to a constant/parameter). */
  readonly targetVar: string | null;
  /** Index shift `targetIdx = eliminatedIdx + indexShift`. */
  readonly indexShift: number;
  /** Multiplier (`+1` or `-1` for negated aliases). */
  readonly sign: 1 | -1;
  /** Constant/parameter `ExprId` when `targetVar === null`. */
  readonly constantExprId?: number | undefined;
}

/**
 * Eliminates whole-array and `ForEq` loop aliases (`for i in 1:N loop a[i + o1] = ±b[i + o2]`
 * and `for i in 1:N loop a[i] = K`) directly on `DAEBuilder` without unrolling loops
 * (faithful to and generalizing `RemoveAlias::removeAliasEquations` in `CIFASIS/modelicacc`).
 */
export function eliminateVectorArenaAliases(arena: DAEBuilder): VectorAliasEntry[] {
  const aliases = new Map<string, VectorAliasEntry>();
  const aliasForEqIndices: number[] = [];

  for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
    if (arena.isEqRemoved(eqIdx)) continue;
    if (arena.getEqKind(eqIdx) !== EqKind.For) continue;
    const meta = arena.getForEquationMeta(eqIdx);
    if (!meta || meta.bodyEquations.length !== 1) continue;
    const bodyEq = meta.bodyEquations[0]!;
    if (bodyEq.kind !== EqKind.Simple) continue;

    const rangeIv = extractRangeInterval(arena, meta.rangeExprId);
    if (!rangeIv || rangeIv.isEmpty() || rangeIv.step !== 1) continue;
    const iterName = arena.interner.resolve(meta.indexNameId) ?? "i";

    const parseSide = (
      exprId: number,
    ):
      | {
          kind: "subscript";
          varIdx: number;
          varName: string;
          offset: number;
          sign: 1 | -1;
        }
      | {
          kind: "const";
          exprId: number;
        }
      | null => {
      if (exprId < 0) return null;
      let sign: 1 | -1 = 1;
      let curr = exprId;
      while (
        arena.getExprKind(curr) === ExprKind.Negate ||
        (arena.getExprKind(curr) === ExprKind.Unary && (arena.getExprData1(curr) as UnaryOp) === UnaryOp.Negate)
      ) {
        sign = (sign * -1) as 1 | -1;
        curr = arena.getExprLeft(curr);
      }

      const k = arena.getExprKind(curr);
      if (k === ExprKind.Subscript) {
        const { baseExprId, subIds } = getSubscriptArgs(arena, curr);
        if (subIds.length !== 1 || baseExprId < 0 || arena.getExprKind(baseExprId) !== ExprKind.Name) return null;
        const varName = arena.interner.resolve(arena.getExprData1(baseExprId)) ?? "";
        const varIdx = arena.getVarIdxByName(varName);
        if (varIdx < 0 || arena.isVarRemoved(varIdx)) return null;
        const aff = parseAffineSubscriptExpr(arena, subIds[0]!, iterName);
        if (!aff || !aff.isLoopIndexed || aff.coeff !== 1) return null;
        return { kind: "subscript", varIdx, varName, offset: aff.offset, sign };
      }
      if (k === ExprKind.IntLiteral || k === ExprKind.RealLiteral || k === ExprKind.BoolLiteral) {
        return { kind: "const", exprId };
      }
      if (k === ExprKind.Name) {
        const nameId = arena.getExprData1(curr);
        const vIdx = arena.lookupVariable(nameId);
        if (vIdx >= 0) {
          const v = arena.getVarVariability(vIdx);
          if (v === Variability.Parameter || v === Variability.Constant) {
            return { kind: "const", exprId };
          }
        }
      }
      return null;
    };

    const lhsSide = parseSide(bodyEq.lhsExprId);
    const rhsSide = parseSide(bodyEq.rhsExprId);
    if (!lhsSide || !rhsSide) continue;

    if (lhsSide.kind === "subscript" && rhsSide.kind === "subscript") {
      if (lhsSide.varName === rhsSide.varName) continue;
      const shape1 = arena.getVarShape(lhsSide.varIdx);
      const shape2 = arena.getVarShape(rhsSide.varIdx);
      if (shape1.length !== 1 || shape2.length !== 1) continue;

      // Verify the loop covers the entire array dimension of the eliminated variable
      const covered1 = rangeIv.offset(lhsSide.offset);
      const covered2 = rangeIv.offset(rhsSide.offset);
      const full1 = covered1.lo === 1 && covered1.hi === shape1[0];
      const full2 = covered2.lo === 1 && covered2.hi === shape2[0];
      if (!full1 && !full2) continue;

      const relSign = (lhsSide.sign * rhsSide.sign) as 1 | -1;
      // Prefer keeping the state/shorter-named variable and eliminating the connector/longer-named one
      const chooseElim1 = full1 && (!full2 || lhsSide.varName.length >= rhsSide.varName.length);
      const elimSide = chooseElim1 ? lhsSide : rhsSide;
      const keepSide = chooseElim1 ? rhsSide : lhsSide;
      if (aliases.has(elimSide.varName) || aliases.has(keepSide.varName)) continue;

      aliases.set(elimSide.varName, {
        eliminatedVar: elimSide.varName,
        targetVar: keepSide.varName,
        indexShift: keepSide.offset - elimSide.offset,
        sign: relSign,
      });
      aliasForEqIndices.push(eqIdx);
    } else if (lhsSide.kind === "subscript" && rhsSide.kind === "const") {
      const shape1 = arena.getVarShape(lhsSide.varIdx);
      if (shape1.length !== 1) continue;
      const covered1 = rangeIv.offset(lhsSide.offset);
      if (covered1.lo !== 1 || covered1.hi !== shape1[0]) continue;
      if (aliases.has(lhsSide.varName)) continue;

      const constExpr = lhsSide.sign === -1 ? arena.addNegateExpr(rhsSide.exprId) : rhsSide.exprId;
      aliases.set(lhsSide.varName, {
        eliminatedVar: lhsSide.varName,
        targetVar: null,
        indexShift: 0,
        sign: 1,
        constantExprId: constExpr,
      });
      aliasForEqIndices.push(eqIdx);
    } else if (rhsSide.kind === "subscript" && lhsSide.kind === "const") {
      const shape2 = arena.getVarShape(rhsSide.varIdx);
      if (shape2.length !== 1) continue;
      const covered2 = rangeIv.offset(rhsSide.offset);
      if (covered2.lo !== 1 || covered2.hi !== shape2[0]) continue;
      if (aliases.has(rhsSide.varName)) continue;

      const constExpr = rhsSide.sign === -1 ? arena.addNegateExpr(lhsSide.exprId) : lhsSide.exprId;
      aliases.set(rhsSide.varName, {
        eliminatedVar: rhsSide.varName,
        targetVar: null,
        indexShift: 0,
        sign: 1,
        constantExprId: constExpr,
      });
      aliasForEqIndices.push(eqIdx);
    }
  }

  if (aliases.size === 0) return [];

  // Resolve transitive alias chains
  const resolveAlias = (varName: string): VectorAliasEntry | undefined => {
    let curr = aliases.get(varName);
    if (!curr) return undefined;
    let totalShift = curr.indexShift;
    let totalSign: 1 | -1 = curr.sign;
    let target = curr.targetVar;
    let constId = curr.constantExprId;
    const seen = new Set<string>([varName]);
    while (target && aliases.has(target) && !seen.has(target)) {
      seen.add(target);
      const next = aliases.get(target)!;
      totalShift += next.indexShift;
      totalSign = (totalSign * next.sign) as 1 | -1;
      target = next.targetVar;
      constId = next.constantExprId;
    }
    return {
      eliminatedVar: varName,
      targetVar: target,
      indexShift: totalShift,
      sign: totalSign,
      constantExprId: constId,
    };
  };

  // Propagate start/fixed attributes and mark eliminated array variables & alias ForEqs as removed
  for (const [elimName] of aliases) {
    const resolved = resolveAlias(elimName)!;
    aliases.set(elimName, resolved);
    const vElim = arena.getVarIdxByName(elimName);
    if (vElim >= 0) {
      if (resolved.targetVar) {
        const vKeep = arena.getVarIdxByName(resolved.targetVar);
        if (vKeep >= 0) {
          if (arena.isVarFixed(vElim) && !arena.isVarFixed(vKeep)) {
            arena.setVarFixed(vKeep, true);
          }
          const sElim = arena.getVarStartValue(vElim);
          if (sElim !== 0 && arena.getVarStartValue(vKeep) === 0) {
            arena.setVarStartValue(vKeep, sElim * resolved.sign);
          }
          arena.addAlias(vElim, arena.getVarNameId(vKeep));
        }
      }
      arena.markVarRemoved(vElim);
    }
  }

  for (const eqIdx of aliasForEqIndices) {
    arena.markEqRemoved(eqIdx);
  }

  // Rewrite expressions across all remaining equations (including inside ForEq bodies)
  const rewriteExpr = (exprId: number): number => {
    if (exprId < 0) return exprId;
    const kind = arena.getExprKind(exprId);
    switch (kind) {
      case ExprKind.Subscript: {
        const { baseExprId, subIds } = getSubscriptArgs(arena, exprId);
        const newSubs = subIds.map(rewriteExpr);
        if (baseExprId >= 0 && arena.getExprKind(baseExprId) === ExprKind.Name) {
          const baseName = arena.interner.resolve(arena.getExprData1(baseExprId)) ?? "";
          const alias = aliases.get(baseName);
          if (alias && newSubs.length === 1) {
            if (alias.targetVar === null && alias.constantExprId !== undefined) {
              return cloneArenaExpression(arena, alias.constantExprId);
            }
            if (alias.targetVar) {
              const newBase = arena.addNameExpr(alias.targetVar);
              const shiftedSub =
                alias.indexShift === 0
                  ? newSubs[0]!
                  : alias.indexShift > 0
                    ? arena.addBinaryExpr(BinOp.Add, newSubs[0]!, arena.addIntLiteral(alias.indexShift))
                    : arena.addBinaryExpr(BinOp.Sub, newSubs[0]!, arena.addIntLiteral(-alias.indexShift));
              const subNode = arena.addSubscriptExpr(newBase, [shiftedSub]);
              return alias.sign === -1 ? arena.addNegateExpr(subNode) : subNode;
            }
          }
        }
        const newBase = rewriteExpr(baseExprId);
        if (newBase === baseExprId && newSubs.every((s, idx) => s === subIds[idx])) {
          return exprId;
        }
        return arena.addSubscriptExpr(newBase, newSubs);
      }
      case ExprKind.Der: {
        const arg = arena.getExprData1(exprId);
        const newArg = rewriteExpr(arg);
        if (newArg === arg) return exprId;
        // If `der(-u[i])` was produced by a negated alias, pull negation outside `der`: `-der(u[i])`
        if (arena.getExprKind(newArg) === ExprKind.Negate) {
          return arena.addNegateExpr(arena.addDerExpr(arena.getExprLeft(newArg)));
        }
        return arena.addDerExpr(newArg);
      }
      case ExprKind.Pre: {
        const arg = arena.getExprData1(exprId);
        const newArg = rewriteExpr(arg);
        return newArg === arg ? exprId : arena.addPreExpr(newArg);
      }
      case ExprKind.Negate: {
        const op = arena.getExprLeft(exprId);
        const newOp = rewriteExpr(op);
        return newOp === op ? exprId : arena.addNegateExpr(newOp);
      }
      case ExprKind.Unary: {
        const op = arena.getExprLeft(exprId);
        const newOp = rewriteExpr(op);
        return newOp === op ? exprId : arena.addUnaryExpr(arena.getExprData1(exprId) as UnaryOp, newOp);
      }
      case ExprKind.Binary: {
        const l = arena.getExprLeft(exprId);
        const r = arena.getExprRight(exprId);
        const nl = rewriteExpr(l);
        const nr = rewriteExpr(r);
        return nl === l && nr === r ? exprId : arena.addBinaryExpr(arena.getExprData1(exprId) as BinOp, nl, nr);
      }
      case ExprKind.IfElse: {
        const c = arena.getExprData1(exprId);
        const t = arena.getExprLeft(exprId);
        const f = arena.getExprRight(exprId);
        const nc = rewriteExpr(c);
        const nt = rewriteExpr(t);
        const nf = rewriteExpr(f);
        return nc === c && nt === t && nf === f ? exprId : arena.addIfElse(nc, nt, nf);
      }
      case ExprKind.Call: {
        const fnId = arena.getExprData1(exprId);
        const argc = arena.getExprRight(exprId);
        const args: number[] = [];
        let changed = false;
        for (let i = 0; i < argc; i++) {
          const orig = i === 0 ? arena.getExprLeft(exprId) : arena.getExprLeft(exprId + i);
          const rw = rewriteExpr(orig);
          if (rw !== orig) changed = true;
          args.push(rw);
        }
        return changed ? arena.addCallExpr(fnId, args) : exprId;
      }
      default:
        return exprId;
    }
  };

  for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
    if (arena.isEqRemoved(eqIdx)) continue;
    const kind = arena.getEqKind(eqIdx);
    if (kind === EqKind.Simple || kind === EqKind.InitialSimple) {
      arena.setEqLhs(eqIdx, rewriteExpr(arena.getEqLhs(eqIdx)));
      arena.setEqRhs(eqIdx, rewriteExpr(arena.getEqRhs(eqIdx)));
    } else if (kind === EqKind.For) {
      const meta = arena.getForEquationMeta(eqIdx);
      if (meta) {
        for (let i = 0; i < meta.bodyEquations.length; i++) {
          const b = meta.bodyEquations[i]!;
          b.lhsExprId = rewriteExpr(b.lhsExprId);
          b.rhsExprId = rewriteExpr(b.rhsExprId);
        }
      }
    }
  }

  return Array.from(aliases.values());
}

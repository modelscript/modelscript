// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Micro-Modelica (μ-Modelica) Discontinuity Lowering (`convertArenaToMicroModelica`).
 */

import {
  BinOp,
  Causality,
  type DAEBuilder,
  EqKind,
  ExprKind,
  UnaryOp,
  VarAttrKind,
  Variability,
  VarType,
} from "../../dae/wasm_dae.js";
import { cloneArenaExpression } from "./vector_usage.js";

export interface MicroModelicaLoweringResult {
  /** Names of newly synthesized `discrete Real` variables (`_d1`, `_d2`, ...). */
  readonly discreteVars: string[];
  /** Arena indices of newly synthesized `EqKind.When` zero-crossing equations. */
  readonly whenEquationIndices: number[];
  /** Zero-crossing event indicator `ExprId`s registered on `arena`. */
  readonly eventIndicatorExprIds: number[];
}

/**
 * Lowers discontinuous expressions (`abs(x)`, `sign(x)`, `min(a, b)`, `max(a, b)`,
 * `IfElse` expressions) in `arena` into canonical $\mu$-Modelica form
 * (`ConvertToMicro` in `CIFASIS/modelicacc` `src/mmo/util/convert_to_micro.cpp`),
 * introducing auxiliary `discrete Real` variables updated inside complementary
 * `When` zero-crossing clauses and registering event indicators on `arena`.
 */
export function convertArenaToMicroModelica(
  arena: DAEBuilder,
  options?: { hysteresisEps?: number | undefined },
): MicroModelicaLoweringResult {
  const eps = options?.hysteresisEps ?? 1e-9;
  const discreteVars: string[] = [];
  const whenEquationIndices: number[] = [];
  const eventIndicatorExprIds: number[] = [];
  let discCounter = 1;

  const allocDiscreteVar = (initialVal: number): { name: string; nameId: number; varIdx: number } => {
    let name = `_d${discCounter++}`;
    while (arena.getVarIdxByName(name) >= 0) {
      name = `_d${discCounter++}`;
    }
    const varIdx = arena.addVariable(name, VarType.Real, Variability.Discrete, Causality.Local, initialVal);
    const nameId = arena.getVarNameId(varIdx);
    arena.setVarStartValue(varIdx, initialVal);
    discreteVars.push(name);
    return { name, nameId, varIdx };
  };

  /**
   * Emits a complementary pair of `When` zero-crossing clauses for condition `argExpr > 0`:
   *   - `when argExpr > eps then d = posVal; end when;`
   *   - `when argExpr < -eps then d = negVal; end when;`
   * and registers `argExpr` as a zero-crossing event indicator.
   */
  const addComplementaryWhenZeroCrossing = (
    argExpr: number,
    discNameId: number,
    posVal: number,
    negVal: number,
  ): void => {
    const condPos = arena.addBinaryExpr(BinOp.Gt, cloneArenaExpression(arena, argExpr), arena.addRealLiteral(eps));
    const condNeg = arena.addBinaryExpr(BinOp.Lt, cloneArenaExpression(arena, argExpr), arena.addRealLiteral(-eps));

    const whenIdx = arena.addWhenEquation(condPos);
    arena.addWhenBodyEquation(whenIdx, EqKind.Simple, arena.addName(discNameId), arena.addRealLiteral(posVal));
    const meta = arena.getWhenEquationMeta(whenIdx);
    if (meta) {
      const elseLhs = arena.addName(discNameId);
      const elseRhs = arena.addRealLiteral(negVal);
      meta.elseWhenClauses.push({
        conditionExprId: condNeg,
        bodyEquations: [{ kind: EqKind.Simple, lhsExprId: elseLhs, rhsExprId: elseRhs }],
      });
    }
    whenEquationIndices.push(whenIdx);
    const zcExpr = cloneArenaExpression(arena, argExpr);
    arena.addEventIndicator(zcExpr);
    eventIndicatorExprIds.push(zcExpr);
  };

  const lowerExpr = (exprId: number): number => {
    if (exprId < 0) return exprId;
    const kind = arena.getExprKind(exprId);

    switch (kind) {
      case ExprKind.Call: {
        const fnName = arena.getExprFuncName(exprId);
        const argc = arena.getExprRight(exprId);
        const args: number[] = [];
        for (let i = 0; i < argc; i++) {
          const rawArg = i === 0 ? arena.getExprLeft(exprId) : arena.getExprLeft(exprId + i);
          args.push(lowerExpr(rawArg));
        }

        if (fnName === "abs" && args.length === 1) {
          // abs(x) -> _d * x where _d in {+1, -1} switches on x > 0 / x < 0
          const xExpr = args[0]!;
          const disc = allocDiscreteVar(1.0);
          addComplementaryWhenZeroCrossing(xExpr, disc.nameId, 1.0, -1.0);
          return arena.addBinaryExpr(BinOp.Mul, arena.addName(disc.nameId), xExpr);
        }

        if (fnName === "sign" && args.length === 1) {
          // sign(x) -> _d where _d in {+1, -1} switches on x > 0 / x < 0
          const xExpr = args[0]!;
          const disc = allocDiscreteVar(1.0);
          addComplementaryWhenZeroCrossing(xExpr, disc.nameId, 1.0, -1.0);
          return arena.addName(disc.nameId);
        }

        if ((fnName === "min" || fnName === "max") && args.length === 2) {
          // max(a, b) -> _d * a + (1 - _d) * b where _d in {1, 0} switches on (a - b) > 0
          // min(a, b) -> _d * b + (1 - _d) * a
          const aExpr = args[0]!;
          const bExpr = args[1]!;
          const diffExpr = arena.addBinaryExpr(BinOp.Sub, aExpr, bExpr);
          const disc = allocDiscreteVar(1.0);
          addComplementaryWhenZeroCrossing(diffExpr, disc.nameId, 1.0, 0.0);

          const dRef1 = arena.addName(disc.nameId);
          const dRef2 = arena.addName(disc.nameId);
          const oneMinusD = arena.addBinaryExpr(BinOp.Sub, arena.addRealLiteral(1.0), dRef2);
          if (fnName === "max") {
            return arena.addBinaryExpr(
              BinOp.Add,
              arena.addBinaryExpr(BinOp.Mul, dRef1, aExpr),
              arena.addBinaryExpr(BinOp.Mul, oneMinusD, bExpr),
            );
          }
          return arena.addBinaryExpr(
            BinOp.Add,
            arena.addBinaryExpr(BinOp.Mul, dRef1, bExpr),
            arena.addBinaryExpr(BinOp.Mul, oneMinusD, aExpr),
          );
        }

        return arena.addCallExpr(arena.getExprData1(exprId), args);
      }

      case ExprKind.IfElse: {
        const condId = arena.getExprData1(exprId);
        const thenId = lowerExpr(arena.getExprLeft(exprId));
        const elseId = lowerExpr(arena.getExprRight(exprId));

        // If condition is a relational comparison `lhs > rhs`, `lhs >= rhs`, `lhs < rhs`, `lhs <= rhs`,
        // lower to `_d * thenExpr + (1 - _d) * elseExpr`
        if (condId >= 0 && arena.getExprKind(condId) === ExprKind.Binary) {
          const op = arena.getExprData1(condId) as BinOp;
          const cLeft = lowerExpr(arena.getExprLeft(condId));
          const cRight = lowerExpr(arena.getExprRight(condId));
          if (op === BinOp.Gt || op === BinOp.Gte || op === BinOp.Lt || op === BinOp.Lte) {
            const zcDiff =
              op === BinOp.Gt || op === BinOp.Gte
                ? arena.addBinaryExpr(BinOp.Sub, cLeft, cRight)
                : arena.addBinaryExpr(BinOp.Sub, cRight, cLeft);
            const disc = allocDiscreteVar(1.0);
            addComplementaryWhenZeroCrossing(zcDiff, disc.nameId, 1.0, 0.0);
            const dRef1 = arena.addName(disc.nameId);
            const dRef2 = arena.addName(disc.nameId);
            const oneMinusD = arena.addBinaryExpr(BinOp.Sub, arena.addRealLiteral(1.0), dRef2);
            return arena.addBinaryExpr(
              BinOp.Add,
              arena.addBinaryExpr(BinOp.Mul, dRef1, thenId),
              arena.addBinaryExpr(BinOp.Mul, oneMinusD, elseId),
            );
          }
        }
        return arena.addIfElse(condId, thenId, elseId);
      }

      case ExprKind.Binary: {
        const l = arena.getExprLeft(exprId);
        const r = arena.getExprRight(exprId);
        const nl = lowerExpr(l);
        const nr = lowerExpr(r);
        return nl === l && nr === r ? exprId : arena.addBinaryExpr(arena.getExprData1(exprId) as BinOp, nl, nr);
      }

      case ExprKind.Negate: {
        const op = arena.getExprLeft(exprId);
        const nop = lowerExpr(op);
        return nop === op ? exprId : arena.addNegateExpr(nop);
      }

      case ExprKind.Unary: {
        const op = arena.getExprLeft(exprId);
        const nop = lowerExpr(op);
        return nop === op ? exprId : arena.addUnaryExpr(arena.getExprData1(exprId) as UnaryOp, nop);
      }

      default:
        return exprId;
    }
  };

  // Snapshot original equation count so we don't re-traverse newly added When equations
  const origEqCount = arena.eqCount;
  for (let eqIdx = 0; eqIdx < origEqCount; eqIdx++) {
    if (arena.isEqRemoved(eqIdx)) continue;
    const kind = arena.getEqKind(eqIdx);
    if (kind === EqKind.Simple) {
      arena.setEqLhs(eqIdx, lowerExpr(arena.getEqLhs(eqIdx)));
      arena.setEqRhs(eqIdx, lowerExpr(arena.getEqRhs(eqIdx)));
    } else if (kind === EqKind.For) {
      const meta = arena.getForEquationMeta(eqIdx);
      if (meta) {
        for (let i = 0; i < meta.bodyEquations.length; i++) {
          const b = meta.bodyEquations[i]!;
          if (b.kind === EqKind.Simple) {
            b.lhsExprId = lowerExpr(b.lhsExprId);
            b.rhsExprId = lowerExpr(b.rhsExprId);
          }
        }
      }
    }
  }

  void VarAttrKind;
  return {
    discreteVars,
    whenEquationIndices,
    eventIndicatorExprIds,
  };
}

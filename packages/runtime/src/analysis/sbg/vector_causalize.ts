// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Loop splitting (`splitForArena`), symbolic usage isolation (`isolateSymbolicallyForArena`),
 * and high-level multi-dimensional vector causalization (`causalizeVectorArena`).
 */

import { BinOp, type DAEBuilder, EqKind, ExprKind, type ForEquationMeta, UnaryOp } from "../../dae/wasm_dae.js";
import { isZeroExpr } from "../wasm_blt.js";
import type { SBGInterval } from "./intervals.js";
import { VectorCausalizationGraph } from "./vector_graph.js";
import {
  cloneArenaExpression,
  getSubscriptArgs,
  parseAffineSubscriptExpr,
  type VectorCausalizedBlock,
  type VectorUsage,
} from "./vector_usage.js";

/**
 * Splits an existing `EqKind.For` equation in `arena` across multiple disjoint `SBGInterval`
 * sub-ranges (`CausalizationStrategyVector::SplitIrregularLoops` / `TestBreak` in `modelicacc`).
 *
 * When a sub-range has `size() === 1` (`lo === hi`), it can either remain a 1-iteration `For`
 * or be specialized by substituting `iterator = lo` directly. By default, preserves `EqKind.For`
 * with updated range expressions `[sub.lo : sub.step : sub.hi]`.
 *
 * @returns Array of new `EqKind.For` equation indices in `arena` corresponding to `subRanges`.
 */
export function splitForArena(arena: DAEBuilder, forEqIdx: number, subRanges: readonly SBGInterval[]): number[] {
  const meta = arena.getForEquationMeta(forEqIdx);
  if (!meta) return [forEqIdx];
  const validRanges = subRanges.filter((r) => !r.isEmpty());
  if (validRanges.length <= 1) return [forEqIdx];

  const newEqIndices: number[] = [];
  for (let rIdx = 0; rIdx < validRanges.length; rIdx++) {
    const sub = validRanges[rIdx]!;
    const startExpr = arena.addIntLiteral(sub.lo);
    const stopExpr = arena.addIntLiteral(sub.hi);
    const stepExpr = sub.step === 1 ? -1 : arena.addIntLiteral(sub.step);
    const rangeExprId = arena.addRange(startExpr, stopExpr, stepExpr);

    if (rIdx === 0) {
      // Update the original `For` equation in-place for the first sub-range
      arena.setEqRhs(forEqIdx, rangeExprId);
      meta.rangeExprId = rangeExprId;
      newEqIndices.push(forEqIdx);
    } else {
      const clonedForIdx = arena.addForEquation(meta.indexNameId, rangeExprId);
      for (const bodyEq of meta.bodyEquations) {
        const clonedLhs = cloneArenaExpression(arena, bodyEq.lhsExprId);
        const clonedRhs = cloneArenaExpression(arena, bodyEq.rhsExprId);
        arena.addForBodyEquation(clonedForIdx, bodyEq.kind, clonedLhs, clonedRhs);
      }
      newEqIndices.push(clonedForIdx);
    }
  }
  return newEqIndices;
}

/**
 * Checks if `exprId` matches the target `VectorUsage` (e.g. `u[a*i + b]` or `der(u[a*i + b])`).
 */
export function matchesVectorUsage(
  arena: DAEBuilder,
  exprId: number,
  usage: VectorUsage,
  iteratorName: string | null,
): boolean {
  if (exprId < 0) return false;
  const kind = arena.getExprKind(exprId);
  if (usage.isDerivative) {
    if (kind !== ExprKind.Der) return false;
    const inner = arena.getExprData1(exprId);
    return matchesVectorUsage(
      arena,
      inner,
      { ...usage, isDerivative: false, varName: usage.varName.replace(/^der\((.*)\)$/, "$1") },
      iteratorName,
    );
  }
  if (usage.offset.length === 0) {
    if (kind !== ExprKind.Name) return false;
    const nm = arena.interner.resolve(arena.getExprData1(exprId));
    return nm === usage.varName;
  }
  if (kind === ExprKind.Subscript) {
    const { baseExprId, subIds } = getSubscriptArgs(arena, exprId);
    if (baseExprId < 0 || arena.getExprKind(baseExprId) !== ExprKind.Name) return false;
    const baseName = arena.interner.resolve(arena.getExprData1(baseExprId));
    const expectedBase = usage.varName.replace(/^der\((.*)\)$/, "$1");
    if (baseName !== expectedBase) return false;
    if (subIds.length !== usage.offset.length) return false;
    for (let d = 0; d < subIds.length; d++) {
      const parsed = parseAffineSubscriptExpr(arena, subIds[d]!, iteratorName);
      if (!parsed) return false;
      if (
        parsed.isLoopIndexed !== usage.isLoopIndexed[d] ||
        parsed.coeff !== usage.coeff[d] ||
        parsed.offset !== usage.offset[d]
      ) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function containsVectorUsage(
  arena: DAEBuilder,
  exprId: number,
  usage: VectorUsage,
  iteratorName: string | null,
): boolean {
  if (exprId < 0) return false;
  if (matchesVectorUsage(arena, exprId, usage, iteratorName)) return true;
  const kind = arena.getExprKind(exprId);
  switch (kind) {
    case ExprKind.Binary:
      return (
        containsVectorUsage(arena, arena.getExprLeft(exprId), usage, iteratorName) ||
        containsVectorUsage(arena, arena.getExprRight(exprId), usage, iteratorName)
      );
    case ExprKind.Unary:
    case ExprKind.Negate:
      return containsVectorUsage(arena, arena.getExprLeft(exprId), usage, iteratorName);
    case ExprKind.Der:
    case ExprKind.Pre:
      return containsVectorUsage(arena, arena.getExprData1(exprId), usage, iteratorName);
    case ExprKind.IfElse:
      return (
        containsVectorUsage(arena, arena.getExprData1(exprId), usage, iteratorName) ||
        containsVectorUsage(arena, arena.getExprLeft(exprId), usage, iteratorName) ||
        containsVectorUsage(arena, arena.getExprRight(exprId), usage, iteratorName)
      );
    case ExprKind.Subscript: {
      const { subIds } = getSubscriptArgs(arena, exprId);
      return subIds.some((s) => containsVectorUsage(arena, s, usage, iteratorName));
    }
    case ExprKind.Call: {
      const argc = arena.getExprRight(exprId);
      for (let i = 0; i < argc; i++) {
        const arg = i === 0 ? arena.getExprLeft(exprId) : arena.getExprLeft(exprId + i);
        if (containsVectorUsage(arena, arg, usage, iteratorName)) return true;
      }
      return false;
    }
    default:
      return false;
  }
}

function extractLinearCoeffsForUsage(
  arena: DAEBuilder,
  exprId: number,
  usage: VectorUsage,
  iteratorName: string | null,
): { aId: number; bId: number } | null {
  if (exprId < 0) return null;
  if (!containsVectorUsage(arena, exprId, usage, iteratorName)) {
    return { aId: arena.addRealLiteral(0), bId: exprId };
  }
  if (matchesVectorUsage(arena, exprId, usage, iteratorName)) {
    return { aId: arena.addRealLiteral(1), bId: arena.addRealLiteral(0) };
  }

  const kind = arena.getExprKind(exprId);
  if (
    kind === ExprKind.Negate ||
    (kind === ExprKind.Unary && (arena.getExprData1(exprId) as UnaryOp) === UnaryOp.Negate)
  ) {
    const inner = extractLinearCoeffsForUsage(arena, arena.getExprLeft(exprId), usage, iteratorName);
    if (!inner) return null;
    return {
      aId: isZeroExpr(arena, inner.aId) ? inner.aId : arena.addNegateExpr(inner.aId),
      bId: isZeroExpr(arena, inner.bId) ? inner.bId : arena.addNegateExpr(inner.bId),
    };
  }

  if (kind === ExprKind.Binary) {
    const op = arena.getExprData1(exprId) as BinOp;
    const left = arena.getExprLeft(exprId);
    const right = arena.getExprRight(exprId);
    const lCoeff = extractLinearCoeffsForUsage(arena, left, usage, iteratorName);
    const rCoeff = extractLinearCoeffsForUsage(arena, right, usage, iteratorName);
    if (!lCoeff || !rCoeff) return null;

    if (op === BinOp.Add || op === BinOp.ElemAdd) {
      const aId = isZeroExpr(arena, lCoeff.aId)
        ? rCoeff.aId
        : isZeroExpr(arena, rCoeff.aId)
          ? lCoeff.aId
          : arena.addBinaryExpr(BinOp.Add, lCoeff.aId, rCoeff.aId);
      const bId = isZeroExpr(arena, lCoeff.bId)
        ? rCoeff.bId
        : isZeroExpr(arena, rCoeff.bId)
          ? lCoeff.bId
          : arena.addBinaryExpr(BinOp.Add, lCoeff.bId, rCoeff.bId);
      return { aId, bId };
    }
    if (op === BinOp.Sub || op === BinOp.ElemSub) {
      const aId = isZeroExpr(arena, rCoeff.aId)
        ? lCoeff.aId
        : isZeroExpr(arena, lCoeff.aId)
          ? arena.addNegateExpr(rCoeff.aId)
          : arena.addBinaryExpr(BinOp.Sub, lCoeff.aId, rCoeff.aId);
      const bId = isZeroExpr(arena, rCoeff.bId)
        ? lCoeff.bId
        : isZeroExpr(arena, lCoeff.bId)
          ? arena.addNegateExpr(rCoeff.bId)
          : arena.addBinaryExpr(BinOp.Sub, lCoeff.bId, rCoeff.bId);
      return { aId, bId };
    }
    if (op === BinOp.Mul || op === BinOp.ElemMul) {
      if (isZeroExpr(arena, lCoeff.aId)) {
        return {
          aId: isZeroExpr(arena, rCoeff.aId) ? rCoeff.aId : arena.addBinaryExpr(BinOp.Mul, lCoeff.bId, rCoeff.aId),
          bId: isZeroExpr(arena, rCoeff.bId) ? rCoeff.bId : arena.addBinaryExpr(BinOp.Mul, lCoeff.bId, rCoeff.bId),
        };
      }
      if (isZeroExpr(arena, rCoeff.aId)) {
        return {
          aId: arena.addBinaryExpr(BinOp.Mul, lCoeff.aId, rCoeff.bId),
          bId: isZeroExpr(arena, lCoeff.bId) ? lCoeff.bId : arena.addBinaryExpr(BinOp.Mul, lCoeff.bId, rCoeff.bId),
        };
      }
      return null; // Nonlinear product
    }
    if (op === BinOp.Div || op === BinOp.ElemDiv) {
      if (isZeroExpr(arena, rCoeff.aId)) {
        return {
          aId: isZeroExpr(arena, lCoeff.aId) ? lCoeff.aId : arena.addBinaryExpr(BinOp.Div, lCoeff.aId, rCoeff.bId),
          bId: isZeroExpr(arena, lCoeff.bId) ? lCoeff.bId : arena.addBinaryExpr(BinOp.Div, lCoeff.bId, rCoeff.bId),
        };
      }
      return null;
    }
  }

  return null;
}

/**
 * Constructs an arena expression for `usage` (e.g. `u[a*i + b]` or `der(u[a*i + b])`).
 */
export function buildVectorUsageExpr(arena: DAEBuilder, usage: VectorUsage, iteratorName: string | null): number {
  const baseName = usage.varName.replace(/^der\((.*)\)$/, "$1");
  const baseExpr = arena.addNameExpr(baseName);
  let targetExpr = baseExpr;

  if (usage.offset.length > 0) {
    const subExprs: number[] = [];
    for (let d = 0; d < usage.offset.length; d++) {
      const c = usage.coeff[d] ?? 0;
      const o = usage.offset[d] ?? 0;
      if (!usage.isLoopIndexed[d] || c === 0 || !iteratorName) {
        subExprs.push(arena.addIntLiteral(o));
      } else {
        const iterExpr = arena.addNameExpr(iteratorName);
        const scaled = c === 1 ? iterExpr : arena.addBinaryExpr(BinOp.Mul, arena.addIntLiteral(c), iterExpr);
        if (o === 0) {
          subExprs.push(scaled);
        } else if (o > 0) {
          subExprs.push(arena.addBinaryExpr(BinOp.Add, scaled, arena.addIntLiteral(o)));
        } else {
          subExprs.push(arena.addBinaryExpr(BinOp.Sub, scaled, arena.addIntLiteral(-o)));
        }
      }
    }
    targetExpr = arena.addSubscriptExpr(baseExpr, subExprs);
  }

  if (usage.isDerivative) {
    return arena.addDerExpr(targetExpr);
  }
  return targetExpr;
}

/**
 * Symbolically isolates `usage` (e.g. `u[i + offset]` or `der(u[i + offset])`) inside an
 * `EqKind.For` or `EqKind.Simple` equation in `arena` without unrolling the loop!
 * Rewrites the equation in-place to `targetUsageExpr = isolatedRhsExpr` and returns `isolatedRhsExpr`
 * (or `-1` if symbolic isolation fails).
 */
export function isolateSymbolicallyForArena(arena: DAEBuilder, eqIdx: number, usage: VectorUsage, bodyIdx = 0): number {
  const kind = arena.getEqKind(eqIdx);
  let lhs = -1;
  let rhs = -1;
  let iteratorName: string | null = null;
  let meta: ForEquationMeta | undefined;

  if (kind === EqKind.For) {
    meta = arena.getForEquationMeta(eqIdx);
    if (!meta || bodyIdx >= meta.bodyEquations.length) return -1;
    lhs = meta.bodyEquations[bodyIdx]!.lhsExprId;
    rhs = meta.bodyEquations[bodyIdx]!.rhsExprId;
    iteratorName = arena.interner.resolve(meta.indexNameId) ?? null;
  } else if (kind === EqKind.Simple) {
    lhs = arena.getEqLhs(eqIdx);
    rhs = arena.getEqRhs(eqIdx);
  } else {
    return -1;
  }

  let isolatedRhs = -1;
  if (matchesVectorUsage(arena, lhs, usage, iteratorName) && !containsVectorUsage(arena, rhs, usage, iteratorName)) {
    isolatedRhs = rhs;
  } else if (
    matchesVectorUsage(arena, rhs, usage, iteratorName) &&
    !containsVectorUsage(arena, lhs, usage, iteratorName)
  ) {
    isolatedRhs = lhs;
  } else {
    // Linear symbolic isolation: A * usage + B = 0 => usage = -B / A
    const residual = arena.addBinaryExpr(BinOp.Sub, lhs, rhs);
    const coeffs = extractLinearCoeffsForUsage(arena, residual, usage, iteratorName);
    if (coeffs && !isZeroExpr(arena, coeffs.aId)) {
      const negB = isZeroExpr(arena, coeffs.bId) ? arena.addRealLiteral(0) : arena.addNegateExpr(coeffs.bId);
      const isUnitA =
        (arena.getExprKind(coeffs.aId) === ExprKind.RealLiteral && arena.getExprRealValue(coeffs.aId) === 1) ||
        (arena.getExprKind(coeffs.aId) === ExprKind.IntLiteral && arena.getExprData1(coeffs.aId) === 1);
      const isNegUnitA =
        (arena.getExprKind(coeffs.aId) === ExprKind.RealLiteral && arena.getExprRealValue(coeffs.aId) === -1) ||
        (arena.getExprKind(coeffs.aId) === ExprKind.IntLiteral && arena.getExprData1(coeffs.aId) === -1);
      if (isUnitA) {
        isolatedRhs = negB;
      } else if (isNegUnitA) {
        isolatedRhs = coeffs.bId;
      } else {
        isolatedRhs = arena.addBinaryExpr(BinOp.Div, negB, coeffs.aId);
      }
    }
  }

  if (isolatedRhs === -1) return -1;

  const targetLhs = buildVectorUsageExpr(arena, usage, iteratorName);
  if (kind === EqKind.For && meta) {
    meta.bodyEquations[bodyIdx]!.lhsExprId = targetLhs;
    meta.bodyEquations[bodyIdx]!.rhsExprId = isolatedRhs;
  } else if (kind === EqKind.Simple) {
    arena.setEqLhs(eqIdx, targetLhs);
    arena.setEqRhs(eqIdx, isolatedRhs);
  }
  return isolatedRhs;
}

/**
 * High-level entry point for Multi-Dimensional Intentional Vector Causalization on `DAEBuilder`
 * (`CausalizationStrategyVector::Causalize` in `CIFASIS/modelicacc`).
 *
 * 1. Builds the `VectorCausalizationGraph` directly from `arena`.
 * 2. Runs `VectorMatching` (with automatic `MDI` splitting when boundary equations cover sub-ranges).
 * 3. Splits `EqKind.For` loops via `splitForArena` whenever a single `For` equation is matched across
 *    multiple disjoint `MDI` sub-ranges with different causal usages.
 * 4. Runs `VectorTarjan` to order the vector blocks topologically.
 * 5. Isolates the matched array unknown in each causal `For` / scalar equation via `isolateSymbolicallyForArena`.
 */
export function causalizeVectorArena(arena: DAEBuilder): {
  graph: VectorCausalizationGraph;
  isFullMatch: boolean;
  blocks: VectorCausalizedBlock[];
} {
  const graph = new VectorCausalizationGraph(arena);
  const matchRes = graph.runVectorMatching();

  // Check if any `For` equation was matched across multiple disjoint `MDI` sub-intervals
  // with different usages, and split it in the arena if needed
  for (const eqV of graph.equations) {
    if (!eqV.isForEq) continue;
    const incEdges = graph.edges.filter((e) => e.eqVertexId === eqV.id && e.matchedPairs.length > 0);
    const subIntervals: SBGInterval[] = [];
    for (const edge of incEdges) {
      for (const pair of edge.matchedPairs) {
        if (pair.eqMdi.intervals[0]) {
          subIntervals.push(pair.eqMdi.intervals[0]);
        }
      }
    }
    if (subIntervals.length > 1) {
      splitForArena(arena, eqV.arenaEqIdx, subIntervals);
    }
  }

  const rawBlocks = graph.runVectorTarjan();
  const blocks: VectorCausalizedBlock[] = rawBlocks.map((b) => {
    if (!b.isAlgebraicLoop && b.usage && b.arenaEqIndices.length === 1) {
      const isolatedRhs = isolateSymbolicallyForArena(arena, b.arenaEqIndices[0]!, b.usage);
      if (isolatedRhs !== -1) {
        return { ...b, isolatedRhsExprId: isolatedRhs };
      }
    }
    return b;
  });

  return {
    graph,
    isFullMatch: matchRes.isFullMatch,
    blocks,
  };
}

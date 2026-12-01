// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Vector causalization types, affine subscript parsing, range extraction,
 * usage MDI mappings, and arena expression cloning helpers.
 */

import { BinOp, type DAEBuilder, ExprKind, UnaryOp, Variability } from "../../dae/wasm_dae.js";
import { MultiInterval, SBGInterval } from "./intervals.js";

/**
 * Affine subscript usage of an array unknown inside a `For` equation or scalar equation
 * (`Usage` & `Offset` in `multidim_vector_graph_definition.h`).
 *
 * For dimension $d$:
 *   - If `isLoopIndexed[d]` is true, subscript is $a_d \cdot i_d + b_d$ where $i_d$ is the loop iterator.
 *   - If `isLoopIndexed[d]` is false, subscript is the constant index $b_d$.
 */
export interface VectorUsage {
  /** Target variable index in `DAEBuilder` (or derivative pseudo-variable index). */
  readonly varIdx: number;
  /** Variable base name (e.g. `"u"` or `"der(u)"`). */
  readonly varName: string;
  /** True if this usage is inside `der(...)`. */
  readonly isDerivative: boolean;
  /** Per-dimension whether the subscript depends on the loop index variable. */
  readonly isLoopIndexed: readonly boolean[];
  /** Per-dimension multiplier $a_d$ on the loop iterator (1 by default when loop-indexed, 0 when constant). */
  readonly coeff: readonly number[];
  /** Per-dimension integer offset $b_d$. */
  readonly offset: readonly number[];
  /** Expression arena ID of the subscript or variable reference node. */
  readonly exprId: number;
}

/**
 * Maps an equation domain `MultiInterval` to the corresponding variable `MultiInterval`
 * under a `VectorUsage`.
 */
export function usageEquationToUnknownMDI(eqMdi: MultiInterval, usage: VectorUsage): MultiInterval {
  if (eqMdi.isEmpty()) return eqMdi;
  const dims = usage.offset.length;
  if (dims === 0) {
    // Scalar variable
    return new MultiInterval([new SBGInterval(1, 1, 1)]);
  }
  const out: SBGInterval[] = [];
  for (let d = 0; d < dims; d++) {
    const c = usage.coeff[d] ?? 0;
    const o = usage.offset[d] ?? 0;
    if (!usage.isLoopIndexed[d] || c === 0) {
      out.push(new SBGInterval(o, 1, o));
    } else {
      const eqIv = eqMdi.intervals[Math.min(d, eqMdi.intervals.length - 1)]!;
      out.push(eqIv.scale(c).offset(o));
    }
  }
  return new MultiInterval(out);
}

/**
 * Inverse map: given a variable sub-interval `unkMdi` and a `VectorUsage` on an equation
 * with domain `eqDomain`, returns the equation `MultiInterval` that accesses `unkMdi`
 * (`Usage::UsedToUse` in `multidim_vector_graph_definition.h`).
 */
export function usageUnknownToEquationMDI(
  unkMdi: MultiInterval,
  eqDomain: MultiInterval,
  usage: VectorUsage,
): MultiInterval {
  if (unkMdi.isEmpty() || eqDomain.isEmpty()) {
    return new MultiInterval(eqDomain.intervals.map(() => SBGInterval.empty()));
  }
  if (usage.offset.length === 0) {
    return eqDomain;
  }
  const out: SBGInterval[] = [...eqDomain.intervals];
  for (let d = 0; d < usage.offset.length; d++) {
    const c = usage.coeff[d] ?? 0;
    const o = usage.offset[d] ?? 0;
    const uIv = unkMdi.intervals[d]!;
    if (!usage.isLoopIndexed[d] || c === 0) {
      if (!uIv.isIn(o)) {
        return new MultiInterval(eqDomain.intervals.map(() => SBGInterval.empty()));
      }
    } else {
      const eqDim = Math.min(d, out.length - 1);
      const eqIv = out[eqDim]!;
      const fwd = eqIv.scale(c).offset(o);
      const inter = fwd.cap(uIv);
      if (inter.isEmpty()) {
        return new MultiInterval(eqDomain.intervals.map(() => SBGInterval.empty()));
      }
      const lo = Math.trunc((inter.lo - o) / c);
      const hi = Math.trunc((inter.hi - o) / c);
      const step = Math.max(1, Math.trunc(inter.step / Math.abs(c)));
      out[eqDim] = new SBGInterval(Math.min(lo, hi), step, Math.max(lo, hi)).cap(eqIv);
    }
  }
  return new MultiInterval(out);
}

/**
 * Equation vertex in the `VectorCausalizationGraph`.
 */
export interface VectorEquationVertex {
  readonly id: number;
  readonly arenaEqIdx: number;
  readonly isForEq: boolean;
  readonly iteratorName: string | null;
  readonly domain: MultiInterval;
  readonly bodyLhsExprId: number;
  readonly bodyRhsExprId: number;
}

/**
 * Unknown (variable or state derivative) vertex in the `VectorCausalizationGraph`.
 */
export interface VectorUnknownVertex {
  readonly id: number;
  readonly arenaVarIdx: number;
  readonly name: string;
  readonly isDerivative: boolean;
  readonly domain: MultiInterval;
}

/**
 * Edge in the `VectorCausalizationGraph` connecting an equation vertex and an unknown vertex
 * with one or more `VectorUsage` descriptors (`Label` / `IndexPairSet`).
 */
export interface VectorCausalizationEdge {
  readonly id: number;
  readonly eqVertexId: number;
  readonly unkVertexId: number;
  readonly usages: VectorUsage[];
  /** Matched equation sub-domains paired with their matched unknown sub-domains and active usage. */
  matchedPairs: { eqMdi: MultiInterval; unkMdi: MultiInterval; usage: VectorUsage }[];
}

/**
 * Causalized vector execution step produced by `VectorTarjan` + `causalizeVectorArena`.
 */
export interface VectorCausalizedBlock {
  /** Equation vertex IDs participating in this causal step. */
  readonly eqVertexIds: number[];
  /** Arena equation indices (`EqId`s) corresponding to this block (after any `splitForArena`). */
  readonly arenaEqIndices: number[];
  /** Unknown vertex IDs solved in this block. */
  readonly unkVertexIds: number[];
  /** Equation domain `MultiInterval` over which this causal step executes. */
  readonly eqMdi: MultiInterval;
  /** Unknown domain `MultiInterval` solved by this causal step. */
  readonly unkMdi: MultiInterval;
  /** Chosen `VectorUsage` for explicit/linear isolation when `eqVertexIds.length === 1`. */
  readonly usage?: VectorUsage | undefined;
  /** Isolated right-hand side `ExprId` when symbolically isolated in-place. */
  readonly isolatedRhsExprId?: number | undefined;
  /** True if this block is an algebraic loop (SCC with >1 equations or self-coupled stencil). */
  readonly isAlgebraicLoop: boolean;
}

/**
 * Extracts integer `[lo, step, hi]` bounds from an `ExprKind.Range` expression in `arena`.
 */
export function extractRangeInterval(arena: DAEBuilder, rangeExprId: number): SBGInterval | null {
  if (rangeExprId < 0 || arena.getExprKind(rangeExprId) !== ExprKind.Range) return null;
  const startId = arena.getExprData1(rangeExprId);
  const stepId = arena.getExprLeft(rangeExprId);
  const stopId = arena.getExprRight(rangeExprId);

  const evalInt = (id: number): number | null => {
    if (id < 0 || id === 0xffffffff) return null;
    const k = arena.getExprKind(id);
    if (k === ExprKind.IntLiteral) return arena.getExprData1(id);
    if (k === ExprKind.RealLiteral) return Math.round(arena.getExprRealValue(id));
    if (k === ExprKind.Negate || (k === ExprKind.Unary && (arena.getExprData1(id) as UnaryOp) === UnaryOp.Negate)) {
      const inner = evalInt(arena.getExprLeft(id));
      return inner !== null ? -inner : null;
    }
    if (k === ExprKind.Name) {
      const nameId = arena.getExprData1(id);
      const vIdx = arena.lookupVariable(nameId);
      if (vIdx >= 0) {
        const v = arena.getVarVariability(vIdx);
        if (v === Variability.Parameter || v === Variability.Constant) {
          const bindId = arena.getVarExpression(vIdx);
          if (typeof bindId === "number" && bindId >= 0) {
            const bVal = evalInt(bindId);
            if (bVal !== null) return bVal;
          }
          return Math.round(arena.getVarStartValue(vIdx));
        }
      }
    }
    if (k === ExprKind.Binary) {
      const op = arena.getExprData1(id) as BinOp;
      const l = evalInt(arena.getExprLeft(id));
      const r = evalInt(arena.getExprRight(id));
      if (l !== null && r !== null) {
        if (op === BinOp.Add) return l + r;
        if (op === BinOp.Sub) return l - r;
        if (op === BinOp.Mul) return l * r;
      }
    }
    return null;
  };

  const lo = evalInt(startId);
  const hi = evalInt(stopId);
  if (lo === null || hi === null) return null;
  let step = 1;
  if (stepId >= 0 && stepId !== 0xffffffff) {
    const s = evalInt(stepId);
    if (s !== null && s !== 0) step = s;
  }
  return new SBGInterval(lo, step, hi);
}

/**
 * Parses an affine index expression $a \cdot i + b$ in terms of `iteratorName` (or constant $b$).
 */
export function parseAffineSubscriptExpr(
  arena: DAEBuilder,
  subExprId: number,
  iteratorName: string | null,
): { isLoopIndexed: boolean; coeff: number; offset: number } | null {
  if (subExprId < 0) return null;
  const kind = arena.getExprKind(subExprId);

  if (kind === ExprKind.IntLiteral) {
    return { isLoopIndexed: false, coeff: 0, offset: arena.getExprData1(subExprId) };
  }
  if (kind === ExprKind.RealLiteral) {
    return { isLoopIndexed: false, coeff: 0, offset: Math.round(arena.getExprRealValue(subExprId)) };
  }
  if (kind === ExprKind.Name) {
    const nameId = arena.getExprData1(subExprId);
    const name = arena.interner.resolve(nameId);
    if (iteratorName && name === iteratorName) {
      return { isLoopIndexed: true, coeff: 1, offset: 0 };
    }
    const vIdx = arena.lookupVariable(nameId);
    if (vIdx >= 0) {
      const v = arena.getVarVariability(vIdx);
      if (v === Variability.Parameter || v === Variability.Constant) {
        return { isLoopIndexed: false, coeff: 0, offset: Math.round(arena.getVarStartValue(vIdx)) };
      }
    }
    return null;
  }
  if (
    kind === ExprKind.Negate ||
    (kind === ExprKind.Unary && (arena.getExprData1(subExprId) as UnaryOp) === UnaryOp.Negate)
  ) {
    const inner = parseAffineSubscriptExpr(arena, arena.getExprLeft(subExprId), iteratorName);
    if (!inner) return null;
    return {
      isLoopIndexed: inner.isLoopIndexed,
      coeff: -inner.coeff,
      offset: -inner.offset,
    };
  }
  if (kind === ExprKind.Binary) {
    const op = arena.getExprData1(subExprId) as BinOp;
    const left = parseAffineSubscriptExpr(arena, arena.getExprLeft(subExprId), iteratorName);
    const right = parseAffineSubscriptExpr(arena, arena.getExprRight(subExprId), iteratorName);
    if (!left || !right) return null;
    if (op === BinOp.Add) {
      return {
        isLoopIndexed: left.isLoopIndexed || right.isLoopIndexed,
        coeff: left.coeff + right.coeff,
        offset: left.offset + right.offset,
      };
    }
    if (op === BinOp.Sub) {
      return {
        isLoopIndexed: left.isLoopIndexed || right.isLoopIndexed,
        coeff: left.coeff - right.coeff,
        offset: left.offset - right.offset,
      };
    }
    if (op === BinOp.Mul) {
      if (!left.isLoopIndexed) {
        return {
          isLoopIndexed: right.isLoopIndexed,
          coeff: left.offset * right.coeff,
          offset: left.offset * right.offset,
        };
      }
      if (!right.isLoopIndexed) {
        return {
          isLoopIndexed: left.isLoopIndexed,
          coeff: right.offset * left.coeff,
          offset: right.offset * left.offset,
        };
      }
    }
  }
  return null;
}

/**
 * Extracts all subscripts of an `ExprKind.Subscript` node in `arena`.
 */
export function getSubscriptArgs(arena: DAEBuilder, subExprId: number): { baseExprId: number; subIds: number[] } {
  const baseExprId = arena.getExprData1(subExprId);
  const firstSub = arena.getExprLeft(subExprId);
  const count = arena.getExprRight(subExprId);
  const subIds: number[] = [];
  const n = count > 0 ? count : 1;
  for (let i = 0; i < n; i++) {
    if (i === 0) {
      subIds.push(firstSub);
    } else {
      subIds.push(arena.getExprLeft(subExprId + i));
    }
  }
  return { baseExprId, subIds };
}

/**
 * Deep-clones an expression subtree in `arena`, optionally substituting a target expression node
 * or shifting loop iterator references.
 */
export function cloneArenaExpression(arena: DAEBuilder, exprId: number, replacements?: Map<number, number>): number {
  if (exprId < 0) return exprId;
  if (replacements?.has(exprId)) return replacements.get(exprId)!;

  const kind = arena.getExprKind(exprId);
  switch (kind) {
    case ExprKind.IntLiteral:
      return arena.addIntLiteral(arena.getExprData1(exprId));
    case ExprKind.RealLiteral:
      return arena.addRealLiteral(arena.getExprRealValue(exprId));
    case ExprKind.BoolLiteral:
      return arena.addBoolLiteral(arena.getExprData1(exprId) !== 0);
    case ExprKind.StringLiteral:
      return arena.addStringLiteral(arena.getExprData1(exprId));
    case ExprKind.Name:
      return arena.addName(arena.getExprData1(exprId));
    case ExprKind.Der:
      return arena.addDerExpr(cloneArenaExpression(arena, arena.getExprData1(exprId), replacements));
    case ExprKind.Pre:
      return arena.addPreExpr(cloneArenaExpression(arena, arena.getExprData1(exprId), replacements));
    case ExprKind.Negate:
      return arena.addNegateExpr(cloneArenaExpression(arena, arena.getExprLeft(exprId), replacements));
    case ExprKind.Unary:
      return arena.addUnaryExpr(
        arena.getExprData1(exprId) as UnaryOp,
        cloneArenaExpression(arena, arena.getExprLeft(exprId), replacements),
      );
    case ExprKind.Binary:
      return arena.addBinaryExpr(
        arena.getExprData1(exprId) as BinOp,
        cloneArenaExpression(arena, arena.getExprLeft(exprId), replacements),
        cloneArenaExpression(arena, arena.getExprRight(exprId), replacements),
      );
    case ExprKind.IfElse:
      return arena.addIfElse(
        cloneArenaExpression(arena, arena.getExprData1(exprId), replacements),
        cloneArenaExpression(arena, arena.getExprLeft(exprId), replacements),
        cloneArenaExpression(arena, arena.getExprRight(exprId), replacements),
      );
    case ExprKind.Subscript: {
      const { baseExprId, subIds } = getSubscriptArgs(arena, exprId);
      const newBase = cloneArenaExpression(arena, baseExprId, replacements);
      const newSubs = subIds.map((s) => cloneArenaExpression(arena, s, replacements));
      return arena.addSubscriptExpr(newBase, newSubs);
    }
    case ExprKind.Call: {
      const fnNameId = arena.getExprData1(exprId);
      const argc = arena.getExprRight(exprId);
      const args: number[] = [];
      for (let i = 0; i < argc; i++) {
        const argId = i === 0 ? arena.getExprLeft(exprId) : arena.getExprLeft(exprId + i);
        args.push(cloneArenaExpression(arena, argId, replacements));
      }
      return arena.addCallExpr(fnNameId, args);
    }
    case ExprKind.Range: {
      const startId = cloneArenaExpression(arena, arena.getExprData1(exprId), replacements);
      const stepRaw = arena.getExprLeft(exprId);
      const stepId = stepRaw >= 0 && stepRaw !== 0xffffffff ? cloneArenaExpression(arena, stepRaw, replacements) : -1;
      const stopId = cloneArenaExpression(arena, arena.getExprRight(exprId), replacements);
      return arena.addRange(startId, stopId, stepId);
    }
    default:
      return exprId;
  }
}

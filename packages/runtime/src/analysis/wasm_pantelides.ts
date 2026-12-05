// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  BinOp,
  DAEBuilder,
  EqKind,
  ExprKind,
  Variability,
  differentiateArenaExpression,
  simplifyArenaExpression,
} from "../dae/wasm_dae.js";
import type { StringId } from "../workspace/wasm_string_pool.js";
import { collectArenaExprDeps } from "./wasm_blt.js";

/**
 * Result of Pryce's Sigma-method structural analysis on the DAE arena.
 */
export interface PryceSignatureMatrix {
  /** Active equation indices in the arena (rows of Sigma) */
  eqIdxs: number[];
  /** Active fundamental variable indices in the arena (columns of Sigma: states + algebraic variables) */
  varIdxs: number[];
  /**
   * Signature matrix Sigma[i][j]: highest derivative order of variable varIdxs[j]
   * appearing in equation eqIdxs[i], or -Infinity if varIdxs[j] does not appear.
   */
  sigma: number[][];
  /** Equation differentiation offsets c[i] >= 0 from Pryce's Sigma-method */
  c: number[];
  /** Variable highest derivative orders d[j] >= 0 from Pryce's Sigma-method */
  d: number[];
  /** Bipartite matching on the highest-order transversal: eqRow -> varCol (-1 if unmatched) */
  rowMatch: number[];
  /** Bipartite matching on the highest-order transversal: varCol -> eqRow (-1 if unmatched) */
  colMatch: number[];
  /** Structural index computed from Pryce's dual offsets (1 for index-1 ODE/DAE, >= 2 for higher-index) */
  structuralIndex: number;
  /**
   * True when bipartite matching was intentionally skipped (e.g., large Index-1 fast-path where
   * `M > 200 || N > 200`). Callers must NOT interpret `-1` entries in `rowMatch`/`colMatch` as
   * structurally unmatched equations/variables when this flag is set.
   */
  matchingSkipped?: boolean | undefined;
}

/**
 * Full structural DAE index analysis result.
 */
export interface StructuralDaeIndexAnalysis {
  structuralIndex: number;
  signatureMatrix: PryceSignatureMatrix;
  singularSubsets: number[][];
  equationDiffOrders: Map<number, number>;
  variableOrders: Map<number, number>;
}

/**
 * Result of Pantelides Index Reduction on the arena.
 */
export interface ArenaPantelidesResult {
  /** Variable indices of the states that have been demoted to dummy derivatives. */
  dummyDerivatives: Set<number>;
  /** newly generated constraint equations (EqIdxs added to the arena). */
  generatedEquations: number[];
  /** Structural index computed (defaults to 1 for index-1 ODE systems). */
  structuralIndex?: number | undefined;
  /** Mattsson-Söderlind dynamic state selection mapping: constraint eqIdx -> chosen dummy derivative state */
  stateSelectionMap?: Map<number, number> | undefined;
  /** Optional Pryce Sigma-method dual offsets (c_i for equations, d_j for variables) */
  pryceOffsets?: { c: Map<number, number>; d: Map<number, number> } | undefined;
}

export interface PantelidesOptions {
  /** Optional state prioritization for Mattsson-Söderlind dynamic state selection (higher score preferred) */
  statePriority?: Map<number, number> | ((varIdx: number) => number) | undefined;
}

/**
 * Returns true if the expression contains a derivative operator `der()`.
 */
export function containsDerivative(arena: DAEBuilder, exprId: number, visited?: Set<number>): boolean {
  if (exprId < 0) return false;
  if (visited) {
    if (visited.has(exprId)) return false;
    visited.add(exprId);
  }
  const kind = arena.getExprKind(exprId);
  if (kind === ExprKind.Der) return true;

  // Recurse into children based on kind
  const seen = visited ?? new Set<number>([exprId]);
  switch (kind) {
    case ExprKind.Binary:
    case ExprKind.IfElse:
    case ExprKind.Range:
      if (containsDerivative(arena, arena.getExprLeft(exprId), seen)) return true;
      if (containsDerivative(arena, arena.getExprRight(exprId), seen)) return true;
      if (kind === ExprKind.IfElse || kind === ExprKind.Range) {
        if (containsDerivative(arena, arena.getExprData1(exprId), seen)) return true;
      }
      return false;
    case ExprKind.Subscript: {
      if (containsDerivative(arena, arena.getExprData1(exprId), seen)) return true;
      const subCount = Math.max(1, arena.getExprRight(exprId));
      const firstSub = arena.getExprLeft(exprId);
      for (let i = 0; i < subCount; i++) {
        const subExpr = i === 0 ? firstSub : arena.getExprLeft(exprId + i);
        if (subExpr >= 0 && subExpr !== 0xffffffff && containsDerivative(arena, subExpr, seen)) return true;
      }
      return false;
    }
    case ExprKind.Unary:
    case ExprKind.Negate:
      return containsDerivative(arena, arena.getExprLeft(exprId), seen);
    case ExprKind.Pre:
      return (
        containsDerivative(arena, arena.getExprData1(exprId), seen) ||
        containsDerivative(arena, arena.getExprLeft(exprId), seen)
      );
    case ExprKind.Call:
    case ExprKind.ArrayCtor:
    case ExprKind.Tuple: {
      const rightVal = arena.getExprRight(exprId);
      const data1Val = arena.getExprData1(exprId);
      const count = kind === ExprKind.Call ? rightVal : rightVal > 0 ? rightVal : data1Val;
      const first = arena.getExprLeft(exprId);
      if (count > 0 && first >= 0) {
        if (containsDerivative(arena, first, seen)) return true;
        for (let j = 1; j < count; j++) {
          const slotIdx = exprId + j;
          const argExpr =
            slotIdx < arena.exprCount && arena.getExprKind(slotIdx) === ExprKind.Tuple
              ? arena.getExprLeft(slotIdx)
              : first + j;
          if (containsDerivative(arena, argExpr, seen)) return true;
        }
      }
      return false;
    }
  }
  return false;
}

function substituteStateDerAliases(arena: DAEBuilder, exprId: number, derToStateNameId: Map<number, number>): number {
  if (exprId < 0 || derToStateNameId.size === 0) return exprId;
  const kind = arena.getExprKind(exprId);
  if (kind === ExprKind.Der) {
    const argId = arena.getExprData1(exprId);
    if (argId >= 0 && arena.getExprKind(argId) === ExprKind.Name) {
      const stateNameId = arena.getExprData1(argId);
      const velNameId = derToStateNameId.get(stateNameId);
      if (velNameId !== undefined) {
        return arena.addExpression(ExprKind.Name, velNameId);
      }
    }
    const newArg = substituteStateDerAliases(arena, argId, derToStateNameId);
    return newArg !== argId ? arena.addDerExpr(newArg) : exprId;
  }
  switch (kind) {
    case ExprKind.Binary: {
      const l = arena.getExprLeft(exprId);
      const r = arena.getExprRight(exprId);
      const nl = substituteStateDerAliases(arena, l, derToStateNameId);
      const nr = substituteStateDerAliases(arena, r, derToStateNameId);
      if (nl !== l || nr !== r) {
        return arena.addBinaryExpr(arena.getExprData1(exprId), nl, nr);
      }
      return exprId;
    }
    case ExprKind.Negate: {
      const l = arena.getExprLeft(exprId);
      const nl = substituteStateDerAliases(arena, l, derToStateNameId);
      return nl !== l ? arena.addNegateExpr(nl) : exprId;
    }
    case ExprKind.Unary: {
      const l = arena.getExprLeft(exprId);
      const nl = substituteStateDerAliases(arena, l, derToStateNameId);
      return nl !== l ? arena.addUnaryExpr(arena.getExprData1(exprId), nl) : exprId;
    }
    case ExprKind.IfElse: {
      const cond = arena.getExprData1(exprId);
      const l = arena.getExprLeft(exprId);
      const r = arena.getExprRight(exprId);
      const nCond = substituteStateDerAliases(arena, cond, derToStateNameId);
      const nl = substituteStateDerAliases(arena, l, derToStateNameId);
      const nr = substituteStateDerAliases(arena, r, derToStateNameId);
      if (nCond !== cond || nl !== l || nr !== r) {
        return arena.addExpression(ExprKind.IfElse, nCond, nl, nr);
      }
      return exprId;
    }
    case ExprKind.Call: {
      const funcNameId = arena.getExprData1(exprId);
      const firstArg = arena.getExprLeft(exprId);
      const count = arena.getExprRight(exprId);
      if (count <= 0 || firstArg < 0) return exprId;
      let changed = false;
      const newArgs: number[] = [];
      for (let j = 0; j < count; j++) {
        const slotIdx = exprId + j;
        const origArg =
          j === 0
            ? firstArg
            : slotIdx < arena.exprCount && arena.getExprKind(slotIdx) === ExprKind.Tuple
              ? arena.getExprLeft(slotIdx)
              : firstArg + j;
        const substArg = substituteStateDerAliases(arena, origArg, derToStateNameId);
        if (substArg !== origArg) changed = true;
        newArgs.push(substArg);
      }
      if (!changed) return exprId;
      const callId = arena.addExpression(ExprKind.Call, funcNameId, newArgs[0]!, count);
      for (let j = 1; j < count; j++) {
        arena.addExpression(ExprKind.Tuple, 0, newArgs[j]!, 0);
      }
      return callId;
    }
    case ExprKind.Subscript: {
      const baseExpr = arena.getExprData1(exprId);
      const subCount = Math.max(1, arena.getExprRight(exprId));
      const nBase = substituteStateDerAliases(arena, baseExpr, derToStateNameId);
      let changed = nBase !== baseExpr;
      const newSubs: number[] = [];
      for (let j = 0; j < subCount; j++) {
        const slotIdx = exprId + j;
        const origSub =
          j === 0
            ? arena.getExprLeft(exprId)
            : slotIdx < arena.exprCount && arena.getExprKind(slotIdx) === ExprKind.Tuple
              ? arena.getExprLeft(slotIdx)
              : arena.getExprLeft(exprId + j);
        const nSub = substituteStateDerAliases(arena, origSub, derToStateNameId);
        if (nSub !== origSub) changed = true;
        newSubs.push(nSub);
      }
      if (changed) {
        return arena.addSubscriptExpr(nBase, newSubs);
      }
      return exprId;
    }
    case ExprKind.ArrayCtor:
    case ExprKind.Tuple: {
      const rightVal = arena.getExprRight(exprId);
      const data1Val = arena.getExprData1(exprId);
      const count = rightVal > 0 ? rightVal : data1Val;
      const first = arena.getExprLeft(exprId);
      if (count <= 0 || first < 0) return exprId;
      let changed = false;
      const newElems: number[] = [];
      for (let j = 0; j < count; j++) {
        const slotIdx = exprId + j;
        const origElem =
          j === 0
            ? first
            : slotIdx < arena.exprCount && arena.getExprKind(slotIdx) === ExprKind.Tuple
              ? arena.getExprLeft(slotIdx)
              : first + j;
        const substElem = substituteStateDerAliases(arena, origElem, derToStateNameId);
        if (substElem !== origElem) changed = true;
        newElems.push(substElem);
      }
      if (!changed) return exprId;
      const headId = arena.addExpression(kind, count, newElems[0]!, count);
      for (let j = 1; j < count; j++) {
        arena.addExpression(ExprKind.Tuple, 0, newElems[j]!, 0);
      }
      return headId;
    }
    case ExprKind.Range: {
      const startExpr = arena.getExprData1(exprId);
      const stepExpr = arena.getExprLeft(exprId);
      const stopExpr = arena.getExprRight(exprId);
      const nStart = substituteStateDerAliases(arena, startExpr, derToStateNameId);
      const nStep = stepExpr >= 0 ? substituteStateDerAliases(arena, stepExpr, derToStateNameId) : stepExpr;
      const nStop = substituteStateDerAliases(arena, stopExpr, derToStateNameId);
      if (nStart !== startExpr || nStep !== stepExpr || nStop !== stopExpr) {
        return arena.addExpression(ExprKind.Range, nStart, nStep, nStop);
      }
      return exprId;
    }
    default:
      return exprId;
  }
}

function substituteAlgebraicDefinitions(
  arena: DAEBuilder,
  exprId: number,
  algVarDefs: Map<number, number>,
  depth = 0,
  memoByDepth: Array<Map<number, number>> = [],
): number {
  if (exprId < 0 || algVarDefs.size === 0 || depth > 8) return exprId;
  let memo = memoByDepth[depth];
  if (!memo) {
    memo = new Map<number, number>();
    memoByDepth[depth] = memo;
  }
  const cached = memo.get(exprId);
  if (cached !== undefined) return cached;

  let res = exprId;
  const kind = arena.getExprKind(exprId);
  if (kind === ExprKind.Name) {
    const nameId = arena.getExprData1(exprId);
    const varIdx = arena.lookupVariable(nameId);
    if (varIdx >= 0) {
      const defExpr = algVarDefs.get(varIdx);
      if (defExpr !== undefined) {
        res = substituteAlgebraicDefinitions(arena, defExpr, algVarDefs, depth + 1, memoByDepth);
      }
    }
    memo.set(exprId, res);
    return res;
  }
  switch (kind) {
    case ExprKind.Binary: {
      const l = arena.getExprLeft(exprId);
      const r = arena.getExprRight(exprId);
      const nl = substituteAlgebraicDefinitions(arena, l, algVarDefs, depth, memoByDepth);
      const nr = substituteAlgebraicDefinitions(arena, r, algVarDefs, depth, memoByDepth);
      res = nl !== l || nr !== r ? arena.addBinaryExpr(arena.getExprData1(exprId), nl, nr) : exprId;
      break;
    }
    case ExprKind.Negate: {
      const l = arena.getExprLeft(exprId);
      const nl = substituteAlgebraicDefinitions(arena, l, algVarDefs, depth, memoByDepth);
      res = nl !== l ? arena.addNegateExpr(nl) : exprId;
      break;
    }
    case ExprKind.Unary: {
      const l = arena.getExprLeft(exprId);
      const nl = substituteAlgebraicDefinitions(arena, l, algVarDefs, depth, memoByDepth);
      res = nl !== l ? arena.addUnaryExpr(arena.getExprData1(exprId), nl) : exprId;
      break;
    }
    case ExprKind.Der: {
      const inner = arena.getExprData1(exprId);
      const nInner = substituteAlgebraicDefinitions(arena, inner, algVarDefs, depth, memoByDepth);
      res = nInner !== inner ? arena.addDerExpr(nInner) : exprId;
      break;
    }
    case ExprKind.Pre: {
      const inner = arena.getExprData1(exprId);
      const nInner = substituteAlgebraicDefinitions(arena, inner, algVarDefs, depth, memoByDepth);
      res = nInner !== inner ? arena.addPreExpr(nInner) : exprId;
      break;
    }
    case ExprKind.IfElse: {
      const c = arena.getExprData1(exprId);
      const l = arena.getExprLeft(exprId);
      const r = arena.getExprRight(exprId);
      const nc = substituteAlgebraicDefinitions(arena, c, algVarDefs, depth, memoByDepth);
      const nl = substituteAlgebraicDefinitions(arena, l, algVarDefs, depth, memoByDepth);
      const nr = substituteAlgebraicDefinitions(arena, r, algVarDefs, depth, memoByDepth);
      res = nc !== c || nl !== l || nr !== r ? arena.addExpression(ExprKind.IfElse, nc, nl, nr) : exprId;
      break;
    }
    case ExprKind.Call: {
      const funcNameId = arena.getExprData1(exprId);
      const firstArg = arena.getExprLeft(exprId);
      const count = arena.getExprRight(exprId);
      if (count <= 0 || firstArg < 0) break;
      let changed = false;
      const newArgs: number[] = [];
      for (let j = 0; j < count; j++) {
        const slotIdx = exprId + j;
        const origArg =
          j === 0
            ? firstArg
            : slotIdx < arena.exprCount && arena.getExprKind(slotIdx) === ExprKind.Tuple
              ? arena.getExprLeft(slotIdx)
              : firstArg + j;
        const substArg = substituteAlgebraicDefinitions(arena, origArg, algVarDefs, depth, memoByDepth);
        if (substArg !== origArg) changed = true;
        newArgs.push(substArg);
      }
      if (!changed) break;
      const callId = arena.addExpression(ExprKind.Call, funcNameId, newArgs[0]!, count);
      for (let j = 1; j < count; j++) {
        arena.addExpression(ExprKind.Tuple, 0, newArgs[j]!, 0);
      }
      res = callId;
      break;
    }
    case ExprKind.Subscript: {
      const baseExpr = arena.getExprData1(exprId);
      const subCount = Math.max(1, arena.getExprRight(exprId));
      const nBase = substituteAlgebraicDefinitions(arena, baseExpr, algVarDefs, depth, memoByDepth);
      let changed = nBase !== baseExpr;
      const newSubs: number[] = [];
      for (let j = 0; j < subCount; j++) {
        const slotIdx = exprId + j;
        const origSub =
          j === 0
            ? arena.getExprLeft(exprId)
            : slotIdx < arena.exprCount && arena.getExprKind(slotIdx) === ExprKind.Tuple
              ? arena.getExprLeft(slotIdx)
              : arena.getExprLeft(exprId + j);
        const nSub = substituteAlgebraicDefinitions(arena, origSub, algVarDefs, depth, memoByDepth);
        if (nSub !== origSub) changed = true;
        newSubs.push(nSub);
      }
      res = changed ? arena.addSubscriptExpr(nBase, newSubs) : exprId;
      break;
    }
    case ExprKind.ArrayCtor:
    case ExprKind.Tuple: {
      const rightVal = arena.getExprRight(exprId);
      const data1Val = arena.getExprData1(exprId);
      const count = rightVal > 0 ? rightVal : data1Val;
      const first = arena.getExprLeft(exprId);
      if (count <= 0 || first < 0) break;
      let changed = false;
      const newElems: number[] = [];
      for (let j = 0; j < count; j++) {
        const slotIdx = exprId + j;
        const origElem =
          j === 0
            ? first
            : slotIdx < arena.exprCount && arena.getExprKind(slotIdx) === ExprKind.Tuple
              ? arena.getExprLeft(slotIdx)
              : first + j;
        const substElem = substituteAlgebraicDefinitions(arena, origElem, algVarDefs, depth, memoByDepth);
        if (substElem !== origElem) changed = true;
        newElems.push(substElem);
      }
      if (!changed) break;
      const headId = arena.addExpression(kind, count, newElems[0]!, count);
      for (let j = 1; j < count; j++) {
        arena.addExpression(ExprKind.Tuple, 0, newElems[j]!, 0);
      }
      res = headId;
      break;
    }
    case ExprKind.Range: {
      const startExpr = arena.getExprData1(exprId);
      const stepExpr = arena.getExprLeft(exprId);
      const stopExpr = arena.getExprRight(exprId);
      const nStart = substituteAlgebraicDefinitions(arena, startExpr, algVarDefs, depth, memoByDepth);
      const nStep =
        stepExpr >= 0 ? substituteAlgebraicDefinitions(arena, stepExpr, algVarDefs, depth, memoByDepth) : stepExpr;
      const nStop = substituteAlgebraicDefinitions(arena, stopExpr, algVarDefs, depth, memoByDepth);
      res =
        nStart !== startExpr || nStep !== stepExpr || nStop !== stopExpr
          ? arena.addExpression(ExprKind.Range, nStart, nStep, nStop)
          : exprId;
      break;
    }
    default:
      break;
  }
  memo.set(exprId, res);
  return res;
}

function isSkipArenaEq(arena: DAEBuilder, eqIdx: number): boolean {
  if (arena.isEqRemoved?.(eqIdx) || arena.isEqInitial?.(eqIdx)) return true;
  const eqFlags = arena.getEqFlags?.(eqIdx) ?? 0;
  if (eqFlags !== -1 && eqFlags >>> 0 !== 0xffffffff && (eqFlags & 1) /* FLAG_EQ_INITIAL */ !== 0) return true;
  const lhs = arena.getEqLhs(eqIdx);
  const rhs = arena.getEqRhs(eqIdx);
  if (lhs === rhs) return true;
  if (
    lhs >= 0 &&
    rhs >= 0 &&
    arena.getExprKind(lhs) === ExprKind.Name &&
    arena.getExprKind(rhs) === ExprKind.Name &&
    arena.getExprData1(lhs) === arena.getExprData1(rhs)
  ) {
    return true;
  }
  return false;
}

function containsTargetExpr(
  arena: DAEBuilder,
  exprId: number,
  matchFn: (id: number) => boolean,
  visited?: Set<number>,
): boolean {
  if (exprId < 0) return false;
  if (visited) {
    if (visited.has(exprId)) return false;
    visited.add(exprId);
  }
  if (matchFn(exprId)) return true;
  const seen = visited ?? new Set<number>([exprId]);
  const kind = arena.getExprKind(exprId);
  switch (kind) {
    case ExprKind.Binary:
    case ExprKind.IfElse:
    case ExprKind.Range:
      if (containsTargetExpr(arena, arena.getExprLeft(exprId), matchFn, seen)) return true;
      if (containsTargetExpr(arena, arena.getExprRight(exprId), matchFn, seen)) return true;
      if (kind === ExprKind.IfElse || kind === ExprKind.Range) {
        if (containsTargetExpr(arena, arena.getExprData1(exprId), matchFn, seen)) return true;
      }
      return false;
    case ExprKind.Unary:
    case ExprKind.Negate: {
      const inner = arena.getExprLeft(exprId) >= 0 ? arena.getExprLeft(exprId) : arena.getExprData1(exprId);
      return containsTargetExpr(arena, inner, matchFn, seen);
    }
    case ExprKind.Der:
    case ExprKind.Pre:
      return containsTargetExpr(arena, arena.getExprData1(exprId), matchFn, seen);
    case ExprKind.Subscript: {
      if (containsTargetExpr(arena, arena.getExprData1(exprId), matchFn, seen)) return true;
      const subCount = Math.max(1, arena.getExprRight(exprId));
      const firstSub = arena.getExprLeft(exprId);
      for (let i = 0; i < subCount; i++) {
        const subExpr = i === 0 ? firstSub : arena.getExprLeft(exprId + i);
        if (subExpr >= 0 && subExpr !== 0xffffffff && containsTargetExpr(arena, subExpr, matchFn, seen)) return true;
      }
      return false;
    }
    case ExprKind.Call:
    case ExprKind.ArrayCtor:
    case ExprKind.Tuple: {
      const rightVal = arena.getExprRight(exprId);
      const data1Val = arena.getExprData1(exprId);
      const count = kind === ExprKind.Call ? rightVal : rightVal > 0 ? rightVal : data1Val;
      const first = arena.getExprLeft(exprId);
      if (count > 0 && first >= 0) {
        if (containsTargetExpr(arena, first, matchFn, seen)) return true;
        for (let j = 1; j < count; j++) {
          const slotIdx = exprId + j;
          const argExpr =
            slotIdx < arena.exprCount && arena.getExprKind(slotIdx) === ExprKind.Tuple
              ? arena.getExprLeft(slotIdx)
              : first + j;
          if (containsTargetExpr(arena, argExpr, matchFn, seen)) return true;
        }
      }
      return false;
    }
    default:
      return false;
  }
}

function isStructuralZeroExpr(arena: DAEBuilder, exprId: number, memo?: Map<number, boolean>, depth = 0): boolean {
  if (exprId < 0 || depth > 32) return false;
  if (memo) {
    const cached = memo.get(exprId);
    if (cached !== undefined) return cached;
  }
  let res = false;
  const k = arena.getExprKind(exprId);
  if (k === ExprKind.RealLiteral) {
    res = arena.getExprRealValue(exprId) === 0;
  } else if (k === ExprKind.IntLiteral) {
    res = arena.getExprData1(exprId) === 0;
  } else if (k === ExprKind.Name) {
    const nameId = arena.getExprData1(exprId);
    const varIdx = arena.lookupVariable(nameId);
    if (varIdx !== -1) {
      const v = arena.getVarVariability(varIdx);
      if (v === Variability.Parameter || v === Variability.Constant) {
        const bindExpr = arena.getExplicitVarExpression
          ? arena.getExplicitVarExpression(varIdx)
          : arena.getVarExpression(varIdx);
        if (bindExpr !== undefined && bindExpr >= 0) {
          res = isStructuralZeroExpr(arena, bindExpr, memo, depth + 1);
        } else {
          const startExpr = arena.getVarAttr?.(varIdx, "start");
          if (startExpr !== undefined && startExpr >= 0) {
            res = isStructuralZeroExpr(arena, startExpr, memo, depth + 1);
          }
        }
      }
    }
  } else if (k === ExprKind.Negate) {
    const left = arena.getExprLeft(exprId) >= 0 ? arena.getExprLeft(exprId) : arena.getExprData1(exprId);
    res = isStructuralZeroExpr(arena, left, memo, depth + 1);
  } else if (k === ExprKind.Binary) {
    const op = arena.getExprData1(exprId);
    if (op === BinOp.Mul || op === BinOp.ElemMul) {
      res =
        isStructuralZeroExpr(arena, arena.getExprLeft(exprId), memo, depth + 1) ||
        isStructuralZeroExpr(arena, arena.getExprRight(exprId), memo, depth + 1);
    }
  }
  if (memo) memo.set(exprId, res);
  return res;
}

function solveLinearSideForTarget(
  arena: DAEBuilder,
  exprId: number,
  otherSideExprId: number,
  matchFn: (id: number) => boolean,
): number | null {
  if (exprId < 0) return null;
  if (matchFn(exprId)) {
    if (containsTargetExpr(arena, otherSideExprId, matchFn)) return null;
    return otherSideExprId;
  }
  const kind = arena.getExprKind(exprId);
  if (kind === ExprKind.Negate) {
    const inner = arena.getExprLeft(exprId) >= 0 ? arena.getExprLeft(exprId) : arena.getExprData1(exprId);
    const negOther = isStructuralZeroExpr(arena, otherSideExprId)
      ? otherSideExprId
      : arena.addNegateExpr(otherSideExprId);
    return solveLinearSideForTarget(arena, inner, negOther, matchFn);
  }
  if (kind === ExprKind.Binary) {
    const op = arena.getExprData1(exprId);
    const l = arena.getExprLeft(exprId);
    const r = arena.getExprRight(exprId);
    const inL = containsTargetExpr(arena, l, matchFn);
    const inR = containsTargetExpr(arena, r, matchFn);
    if ((inL && inR) || (!inL && !inR)) return null;

    if (op === BinOp.Add) {
      if (inL) {
        const nextOther = isStructuralZeroExpr(arena, otherSideExprId)
          ? arena.addNegateExpr(r)
          : arena.addBinaryExpr(BinOp.Sub, otherSideExprId, r);
        return solveLinearSideForTarget(arena, l, nextOther, matchFn);
      } else {
        const nextOther = isStructuralZeroExpr(arena, otherSideExprId)
          ? arena.addNegateExpr(l)
          : arena.addBinaryExpr(BinOp.Sub, otherSideExprId, l);
        return solveLinearSideForTarget(arena, r, nextOther, matchFn);
      }
    }
    if (op === BinOp.Sub) {
      if (inL) {
        const nextOther = isStructuralZeroExpr(arena, otherSideExprId)
          ? r
          : arena.addBinaryExpr(BinOp.Add, otherSideExprId, r);
        return solveLinearSideForTarget(arena, l, nextOther, matchFn);
      } else {
        const nextOther = isStructuralZeroExpr(arena, otherSideExprId)
          ? l
          : arena.addBinaryExpr(BinOp.Sub, l, otherSideExprId);
        return solveLinearSideForTarget(arena, r, nextOther, matchFn);
      }
    }
    if (op === BinOp.Mul) {
      if (inL && !isStructuralZeroExpr(arena, r)) {
        const nextOther = isStructuralZeroExpr(arena, otherSideExprId)
          ? otherSideExprId
          : arena.addBinaryExpr(BinOp.Div, otherSideExprId, r);
        return solveLinearSideForTarget(arena, l, nextOther, matchFn);
      }
      if (inR && !isStructuralZeroExpr(arena, l)) {
        const nextOther = isStructuralZeroExpr(arena, otherSideExprId)
          ? otherSideExprId
          : arena.addBinaryExpr(BinOp.Div, otherSideExprId, l);
        return solveLinearSideForTarget(arena, r, nextOther, matchFn);
      }
    }
  }
  return null;
}

function tryIsolateLinearTargetInEq(
  arena: DAEBuilder,
  lhs: number,
  rhs: number,
  matchFn: (id: number) => boolean,
): number | null {
  const inL = containsTargetExpr(arena, lhs, matchFn);
  const inR = containsTargetExpr(arena, rhs, matchFn);
  if (inL && !inR) {
    return solveLinearSideForTarget(arena, lhs, rhs, matchFn);
  }
  if (inR && !inL) {
    return solveLinearSideForTarget(arena, rhs, lhs, matchFn);
  }
  return null;
}

function substituteDerExpressions(
  arena: DAEBuilder,
  exprId: number,
  derDefsByStateVarIdx: Map<number, number>,
  depth = 0,
): number {
  if (exprId < 0 || derDefsByStateVarIdx.size === 0 || depth > 8) return exprId;
  const kind = arena.getExprKind(exprId);
  if (kind === ExprKind.Der) {
    const argId = arena.getExprData1(exprId);
    if (argId >= 0 && arena.getExprKind(argId) === ExprKind.Name) {
      const stateNameId = arena.getExprData1(argId);
      const qIdx = arena.lookupVariable(stateNameId);
      if (qIdx >= 0) {
        const defExpr = derDefsByStateVarIdx.get(qIdx);
        if (defExpr !== undefined) {
          return substituteDerExpressions(arena, defExpr, derDefsByStateVarIdx, depth + 1);
        }
      }
    }
    const nArg = substituteDerExpressions(arena, argId, derDefsByStateVarIdx, depth);
    return nArg !== argId ? arena.addDerExpr(nArg) : exprId;
  }
  if (kind === ExprKind.Name) {
    const nameId = arena.getExprData1(exprId);
    const name = arena.interner.resolve(nameId);
    if (name && name.startsWith("der(") && name.endsWith(")")) {
      const innerName = name.slice(4, -1);
      const qIdx = arena.getVarIdxByName(innerName);
      if (qIdx >= 0) {
        const defExpr = derDefsByStateVarIdx.get(qIdx);
        if (defExpr !== undefined) {
          return substituteDerExpressions(arena, defExpr, derDefsByStateVarIdx, depth + 1);
        }
      }
    }
    return exprId;
  }
  switch (kind) {
    case ExprKind.Binary: {
      const l = arena.getExprLeft(exprId);
      const r = arena.getExprRight(exprId);
      const nl = substituteDerExpressions(arena, l, derDefsByStateVarIdx, depth);
      const nr = substituteDerExpressions(arena, r, derDefsByStateVarIdx, depth);
      return nl !== l || nr !== r ? arena.addBinaryExpr(arena.getExprData1(exprId), nl, nr) : exprId;
    }
    case ExprKind.Negate: {
      const l = arena.getExprLeft(exprId) >= 0 ? arena.getExprLeft(exprId) : arena.getExprData1(exprId);
      const nl = substituteDerExpressions(arena, l, derDefsByStateVarIdx, depth);
      return nl !== l ? arena.addNegateExpr(nl) : exprId;
    }
    case ExprKind.Unary: {
      const l = arena.getExprLeft(exprId);
      const nl = substituteDerExpressions(arena, l, derDefsByStateVarIdx, depth);
      return nl !== l ? arena.addUnaryExpr(arena.getExprData1(exprId), nl) : exprId;
    }
    case ExprKind.IfElse: {
      const c = arena.getExprData1(exprId);
      const l = arena.getExprLeft(exprId);
      const r = arena.getExprRight(exprId);
      const nc = substituteDerExpressions(arena, c, derDefsByStateVarIdx, depth);
      const nl = substituteDerExpressions(arena, l, derDefsByStateVarIdx, depth);
      const nr = substituteDerExpressions(arena, r, derDefsByStateVarIdx, depth);
      return nc !== c || nl !== l || nr !== r ? arena.addExpression(ExprKind.IfElse, nc, nl, nr) : exprId;
    }
    default:
      return exprId;
  }
}

/**
 * Computes Pryce's Sigma-Method signature matrix Sigma_ij and dual offsets (c_i, d_j)
 * via maximum-weight bipartite matching and fixed-point dual propagation.
 */
export function computePryceSignatureMatrix(
  arena: DAEBuilder,
  stateVars?: Set<number>,
  derivativeVars?: Set<number>,
  parameters?: Set<number>,
): PryceSignatureMatrix {
  const eqIdxs: number[] = [];
  for (let i = 0; i < arena.eqCount; i++) {
    if (isSkipArenaEq(arena, i)) continue;
    if (arena.getEqKind(i) === EqKind.Simple) {
      eqIdxs.push(i);
    }
  }

  // Map explicit derivative variables `der(x)` to their base variable `x`
  const derVarToBase = new Map<number, { baseVarIdx: number; order: number }>();
  const inferredStates = new Set<number>(stateVars);

  for (let v = 0; v < arena.varCount; v++) {
    if (arena.isVarRemoved(v)) continue;
    const name = arena.getVarName(v);
    let curName = name;
    let order = 0;
    while (curName.startsWith("der(") && curName.endsWith(")")) {
      curName = curName.slice(4, -1);
      order++;
    }
    if (order > 0) {
      const baseIdx = arena.getVarIdxByName(curName);
      if (baseIdx >= 0) {
        derVarToBase.set(v, { baseVarIdx: baseIdx, order });
        inferredStates.add(baseIdx);
      }
    }
  }

  // Also infer differential states directly from `der(x)` AST expressions in equations
  // (needed when called before synthetic `der(...)` variables are materialized).
  if (inferredStates.size === 0) {
    const scanExprForStates = (exprId: number): void => {
      if (exprId < 0) return;
      const kind = arena.getExprKind(exprId);
      if (kind === ExprKind.Der) {
        const inner = arena.getExprData1(exprId);
        if (inner >= 0 && arena.getExprKind(inner) === ExprKind.Name) {
          const vIdx = arena.lookupVariable(arena.getExprData1(inner));
          if (vIdx >= 0 && !arena.isVarRemoved(vIdx)) {
            inferredStates.add(vIdx);
          }
        }
        return;
      }
      if (kind === ExprKind.Binary) {
        scanExprForStates(arena.getExprLeft(exprId));
        scanExprForStates(arena.getExprRight(exprId));
      } else if (kind === ExprKind.Unary || kind === ExprKind.Negate) {
        const l = arena.getExprLeft(exprId);
        scanExprForStates(l >= 0 ? l : arena.getExprData1(exprId));
      } else if (kind === ExprKind.IfElse) {
        scanExprForStates(arena.getExprData1(exprId));
        scanExprForStates(arena.getExprLeft(exprId));
        scanExprForStates(arena.getExprRight(exprId));
      }
    };
    for (let i = 0; i < eqIdxs.length; i++) {
      const eqIdx = eqIdxs[i]!;
      scanExprForStates(arena.getEqLhs(eqIdx));
      scanExprForStates(arena.getEqRhs(eqIdx));
    }
  }

  const varIdxs: number[] = [];
  for (let v = 0; v < arena.varCount; v++) {
    if (arena.isVarRemoved(v)) continue;
    if (derVarToBase.has(v) || derivativeVars?.has(v)) continue;
    const variability = arena.getVarVariability(v);
    if (variability === Variability.Parameter || variability === Variability.Constant || parameters?.has(v)) {
      continue;
    }
    varIdxs.push(v);
  }

  const M = eqIdxs.length;
  const N = varIdxs.length;

  if (M === 0 || N === 0) {
    return {
      eqIdxs,
      varIdxs,
      sigma: [],
      c: [],
      d: [],
      rowMatch: [],
      colMatch: [],
      structuralIndex: 1,
    };
  }

  // Fast-Path for Index-1 ODE/DAE: if no derivative-free equation touches continuous states
  // without also involving algebraic variables, the system is an ordinary semi-explicit Index-1 DAE
  // (c_i = 0, d_j = 1 for states, 0 for algebraic).
  let hasStateConstraints = false;
  const checkDeps = new Set<number>();
  for (let i = 0; i < M; i++) {
    const eqIdx = eqIdxs[i]!;
    const lhs = arena.getEqLhs(eqIdx);
    const rhs = arena.getEqRhs(eqIdx);
    if (!containsDerivative(arena, lhs) && !containsDerivative(arena, rhs)) {
      checkDeps.clear();
      collectArenaExprDeps(arena, lhs, checkDeps);
      collectArenaExprDeps(arena, rhs, checkDeps);
      let hasState = false;
      let hasAlgebraic = false;
      for (const v of checkDeps) {
        if (inferredStates.has(v)) {
          hasState = true;
        } else if (arena.getVarVariability(v) === Variability.Continuous && !parameters?.has(v)) {
          hasAlgebraic = true;
        }
      }
      if (hasState && !hasAlgebraic) {
        hasStateConstraints = true;
        break;
      }
    }
  }

  if (!hasStateConstraints && (M > 200 || N > 200)) {
    const c = new Array<number>(M).fill(0);
    const d = new Array<number>(N);
    for (let j = 0; j < N; j++) {
      d[j] = inferredStates.has(varIdxs[j]!) ? 1 : 0;
    }
    return {
      eqIdxs,
      varIdxs,
      sigma: [],
      c,
      d,
      rowMatch: new Array<number>(M).fill(-1),
      colMatch: new Array<number>(N).fill(-1),
      structuralIndex: 1,
      matchingSkipped: true,
    };
  }

  const varToCol = new Map<number, number>();
  for (let j = 0; j < N; j++) {
    varToCol.set(varIdxs[j]!, j);
  }

  const isSmallMatrix = M * N <= 100000;
  const sigma: number[][] = isSmallMatrix ? Array.from({ length: M }, () => Array(N).fill(-Infinity)) : [];
  const rowOrders: Map<number, number>[] = Array.from({ length: M }, () => new Map<number, number>());
  const colOrders: Map<number, number>[] = Array.from({ length: N }, () => new Map<number, number>());
  const zeroMemo = new Map<number, boolean>();

  const collectOrders = (rootExprId: number, row: number): void => {
    if (rootExprId < 0 || rootExprId >= arena.exprCount) return;
    const stack: { id: number; ord: number }[] = [{ id: rootExprId, ord: 0 }];
    const seenOrder = new Map<number, number>();
    while (stack.length > 0) {
      const { id: exprId, ord: curOrder } = stack.pop()!;
      if (exprId < 0 || exprId >= arena.exprCount || curOrder > 64) continue;
      const prevBest = seenOrder.get(exprId);
      if (prevBest !== undefined && curOrder <= prevBest) continue;
      seenOrder.set(exprId, curOrder);

      const kind = arena.getExprKind(exprId);
      switch (kind) {
        case ExprKind.Der: {
          stack.push({ id: arena.getExprData1(exprId), ord: curOrder + 1 });
          break;
        }
        case ExprKind.Name: {
          const nameId = arena.getExprData1(exprId);
          const vIdx = arena.lookupVariable(nameId);
          if (vIdx >= 0) {
            const derInfo = derVarToBase.get(vIdx);
            if (derInfo) {
              const col = varToCol.get(derInfo.baseVarIdx);
              if (col !== undefined) {
                const totalOrd = curOrder + derInfo.order;
                const prev = rowOrders[row]!.get(col) ?? -Infinity;
                if (totalOrd > prev) {
                  rowOrders[row]!.set(col, totalOrd);
                  colOrders[col]!.set(row, totalOrd);
                  if (isSmallMatrix) sigma[row]![col] = totalOrd;
                }
              }
            } else {
              const col = varToCol.get(vIdx);
              if (col !== undefined) {
                const prev = rowOrders[row]!.get(col) ?? -Infinity;
                if (curOrder > prev) {
                  rowOrders[row]!.set(col, curOrder);
                  colOrders[col]!.set(row, curOrder);
                  if (isSmallMatrix) sigma[row]![col] = curOrder;
                }
                if (curOrder > 0) inferredStates.add(vIdx);
              }
            }
          }
          break;
        }
        case ExprKind.Binary: {
          const op = arena.getExprData1(exprId);
          const l = arena.getExprLeft(exprId);
          const r = arena.getExprRight(exprId);
          if (
            (op === BinOp.Mul || op === BinOp.ElemMul) &&
            (isStructuralZeroExpr(arena, l, zeroMemo) || isStructuralZeroExpr(arena, r, zeroMemo))
          ) {
            break;
          }
          stack.push({ id: r, ord: curOrder }, { id: l, ord: curOrder });
          break;
        }
        case ExprKind.Negate:
        case ExprKind.Unary: {
          const inner = arena.getExprLeft(exprId) >= 0 ? arena.getExprLeft(exprId) : arena.getExprData1(exprId);
          stack.push({ id: inner, ord: curOrder });
          break;
        }
        case ExprKind.Pre:
          stack.push({ id: arena.getExprData1(exprId), ord: curOrder });
          break;
        case ExprKind.IfElse:
        case ExprKind.Range:
          stack.push(
            { id: arena.getExprRight(exprId), ord: curOrder },
            { id: arena.getExprLeft(exprId), ord: curOrder },
            { id: arena.getExprData1(exprId), ord: curOrder },
          );
          break;
        case ExprKind.Call:
        case ExprKind.ArrayCtor:
        case ExprKind.Tuple: {
          const rightVal = arena.getExprRight(exprId);
          const data1Val = arena.getExprData1(exprId);
          const count = kind === ExprKind.Call ? rightVal : rightVal > 0 ? rightVal : data1Val;
          const first = arena.getExprLeft(exprId);
          if (count > 0 && first >= 0) {
            for (let j = count - 1; j >= 1; j--) {
              const slotIdx = exprId + j;
              if (slotIdx < arena.exprCount && arena.getExprKind(slotIdx) === ExprKind.Tuple) {
                stack.push({ id: arena.getExprLeft(slotIdx), ord: curOrder });
              }
            }
            stack.push({ id: first, ord: curOrder });
          }
          break;
        }
        case ExprKind.Subscript: {
          const subCount = Math.max(1, arena.getExprRight(exprId));
          const firstSub = arena.getExprLeft(exprId);
          for (let i = subCount - 1; i >= 0 && exprId + i < arena.exprCount; i--) {
            const subExpr = i === 0 ? firstSub : arena.getExprLeft(exprId + i);
            if (subExpr >= 0 && subExpr !== 0xffffffff) stack.push({ id: subExpr, ord: curOrder });
          }
          stack.push({ id: arena.getExprData1(exprId), ord: curOrder });
          break;
        }
      }
    }
  };

  for (let i = 0; i < M; i++) {
    const eqIdx = eqIdxs[i]!;
    collectOrders(arena.getEqLhs(eqIdx), i);
    collectOrders(arena.getEqRhs(eqIdx), i);
  }

  // Maximum-cardinality, maximum-weight bipartite matching via Johnson-potential
  // multi-source Dijkstra with vertex-disjoint shortest augmenting paths.
  // Eliminates O(M^3) Bellman-Ford passes while remaining exact for any M, N.
  const rowMatch = new Array<number>(M).fill(-1);
  const colMatch = new Array<number>(N).fill(-1);
  const rowCols: Int32Array[] = new Array(M);
  const rowSigs: Int32Array[] = new Array(M);
  let maxSigma = 0;
  for (let i = 0; i < M; i++) {
    const mp = rowOrders[i]!;
    const len = mp.size;
    const cols = new Int32Array(len);
    const sigs = new Int32Array(len);
    let idx = 0;
    for (const [j, s] of mp) {
      cols[idx] = j;
      sigs[idx] = s;
      if (s > maxSigma) maxSigma = s;
      idx++;
    }
    rowCols[i] = cols;
    rowSigs[i] = sigs;
  }

  const W_MAX = Math.max(1000, maxSigma + 1);
  const totalNodes = M + N;
  const potRow = new Float64Array(M);
  const potCol = new Float64Array(N);
  const matchedSigma = new Int32Array(M).fill(-1);
  const distStamp = new Int32Array(totalNodes);
  const distVal = new Float64Array(totalNodes);
  const parentArr = new Int32Array(totalNodes);
  const usedStamp = new Int32Array(totalNodes);
  const settledNodes = new Int32Array(totalNodes);
  let heapCap = Math.max(256, totalNodes * 4);
  let heapNode = new Int32Array(heapCap);
  let heapDist = new Float64Array(heapCap);
  let heapSize = 0;

  const heapPush = (node: number, dist: number): void => {
    if (heapSize >= heapCap) {
      heapCap *= 2;
      const nextNode = new Int32Array(heapCap);
      nextNode.set(heapNode);
      heapNode = nextNode;
      const nextDist = new Float64Array(heapCap);
      nextDist.set(heapDist);
      heapDist = nextDist;
    }
    let idx = heapSize++;
    while (idx > 0) {
      const p = (idx - 1) >> 1;
      if (heapDist[p]! <= dist) break;
      heapNode[idx] = heapNode[p]!;
      heapDist[idx] = heapDist[p]!;
      idx = p;
    }
    heapNode[idx] = node;
    heapDist[idx] = dist;
  };

  let stamp = 0;
  let matchedCount = 0;
  const maxAugments = Math.min(M, N);
  const targetCols: number[] = [];
  const augTriples: number[] = [];

  while (matchedCount < maxAugments) {
    stamp++;
    heapSize = 0;
    let settledCount = 0;
    let bestTargetDist = Infinity;
    targetCols.length = 0;

    for (let i = 0; i < M; i++) {
      if (rowMatch[i] === -1) {
        distStamp[i] = stamp;
        distVal[i] = 0;
        parentArr[i] = -1;
        heapPush(i, 0);
      }
    }

    if (heapSize === 0) break;

    while (heapSize > 0) {
      const u = heapNode[0]!;
      const d = heapDist[0]!;
      const lastIdx = --heapSize;
      if (lastIdx > 0) {
        const lastNode = heapNode[lastIdx]!;
        const lastDist = heapDist[lastIdx]!;
        let idx = 0;
        const half = heapSize >> 1;
        while (idx < half) {
          let child = (idx << 1) + 1;
          let cDist = heapDist[child]!;
          const right = child + 1;
          if (right < heapSize && heapDist[right]! < cDist) {
            child = right;
            cDist = heapDist[right]!;
          }
          if (lastDist <= cDist) break;
          heapNode[idx] = heapNode[child]!;
          heapDist[idx] = cDist;
          idx = child;
        }
        heapNode[idx] = lastNode;
        heapDist[idx] = lastDist;
      }

      if (d > bestTargetDist) break;
      if (distStamp[u] !== stamp || d !== distVal[u]) continue;

      settledNodes[settledCount++] = u;

      if (u < M) {
        const cols = rowCols[u]!;
        const sigs = rowSigs[u]!;
        const len = cols.length;
        const pRow = potRow[u]!;
        const mCol = rowMatch[u]!;
        for (let k = 0; k < len; k++) {
          const j = cols[k]!;
          if (j === mCol) continue;
          const s = sigs[k]!;
          if (s < 0) continue;
          let rc = W_MAX - s + pRow - potCol[j]!;
          if (rc < 0) rc = 0;
          const cand = d + rc;
          if (cand > bestTargetDist) continue;
          const colNode = M + j;
          if (distStamp[colNode] !== stamp || cand < distVal[colNode]!) {
            distStamp[colNode] = stamp;
            distVal[colNode] = cand;
            parentArr[colNode] = u;
            heapPush(colNode, cand);
          }
        }
      } else {
        const j = u - M;
        const mRow = colMatch[j]!;
        if (mRow === -1) {
          if (d <= bestTargetDist) {
            bestTargetDist = d;
            targetCols.push(j);
          }
        } else {
          const s = matchedSigma[mRow]!;
          if (s >= 0) {
            let revRc = -(W_MAX - s) + potCol[j]! - potRow[mRow]!;
            if (revRc < 0) revRc = 0;
            const cand = d + revRc;
            if (cand <= bestTargetDist && (distStamp[mRow] !== stamp || cand < distVal[mRow]!)) {
              distStamp[mRow] = stamp;
              distVal[mRow] = cand;
              parentArr[mRow] = u;
              heapPush(mRow, cand);
            }
          }
        }
      }
    }

    if (targetCols.length === 0 || bestTargetDist === Infinity) break;

    if (bestTargetDist > 0) {
      for (let k = 0; k < settledCount; k++) {
        const u = settledNodes[k]!;
        const du = distVal[u]!;
        if (du < bestTargetDist) {
          const delta = du - bestTargetDist;
          if (u < M) potRow[u] = potRow[u]! + delta;
          else potCol[u - M] = potCol[u - M]! + delta;
        }
      }
    }

    let augmentedAny = false;
    for (let t = 0; t < targetCols.length; t++) {
      const j0 = targetCols[t]!;
      if (colMatch[j0] !== -1) continue;
      let cur = M + j0;
      let ok = true;
      let steps = 0;
      augTriples.length = 0;
      while (cur !== -1) {
        if (++steps > totalNodes || usedStamp[cur] === stamp) {
          ok = false;
          break;
        }
        const row = parentArr[cur]!;
        if (row < 0 || row >= M || usedStamp[row] === stamp) {
          ok = false;
          break;
        }
        augTriples.push(row, cur - M, cur);
        cur = parentArr[row]!;
      }
      if (ok && augTriples.length > 0) {
        const startRow = augTriples[augTriples.length - 3]!;
        if (rowMatch[startRow] !== -1) continue;
        for (let k = 0; k < augTriples.length; k += 3) {
          const r = augTriples[k]!;
          const c = augTriples[k + 1]!;
          const cNode = augTriples[k + 2]!;
          usedStamp[r] = stamp;
          usedStamp[cNode] = stamp;
          rowMatch[r] = c;
          colMatch[c] = r;
          matchedSigma[r] = rowOrders[r]!.get(c) ?? -Infinity;
        }
        matchedCount++;
        augmentedAny = true;
      }
    }

    if (!augmentedAny) break;
  }

  // Pryce's Fixed-Point Iteration for dual offsets c_i >= 0 and d_j >= 0
  const c = new Array<number>(M).fill(0);
  const d = new Array<number>(N).fill(0);
  const maxIter = Math.min(M * N + 10, 100);

  for (let iter = 0; iter < maxIter; iter++) {
    let changed = false;
    for (let j = 0; j < N; j++) {
      const vIdx = varIdxs[j]!;
      let maxVal = inferredStates.has(vIdx) ? 1 : 0;
      const eqMap = colOrders[j]!;
      for (const [i, s] of eqMap) {
        if (s >= 0 && s + c[i]! > maxVal) {
          maxVal = s + c[i]!;
        }
      }
      if (maxVal !== d[j]) {
        d[j] = maxVal;
        changed = true;
      }
    }

    for (let i = 0; i < M; i++) {
      const mCol = rowMatch[i]!;
      if (mCol >= 0) {
        const s = rowOrders[i]!.get(mCol) ?? -Infinity;
        if (s >= 0) {
          const reqC = d[mCol]! - s;
          if (reqC > c[i]!) {
            c[i] = reqC;
            changed = true;
          }
        }
      } else {
        // Unmatched equation in a structurally singular subset:
        // must be differentiated at least enough to reach the highest derivative order of its variables
        let reqC = c[i]!;
        const colMap = rowOrders[i]!;
        for (const [j, s] of colMap) {
          if (s >= 0 && d[j]! - s > reqC) {
            reqC = d[j]! - s;
          }
        }
        if (reqC === 0) reqC = 1;
        if (reqC > c[i]!) {
          c[i] = reqC;
          changed = true;
        }
      }
    }

    if (!changed) break;
  }

  let maxC = 0;
  for (let i = 0; i < M; i++) {
    if (c[i]! > maxC) maxC = c[i]!;
  }

  return {
    eqIdxs,
    varIdxs,
    sigma,
    c,
    d,
    rowMatch,
    colMatch,
    structuralIndex: maxC > 0 ? 1 + maxC : 1,
  };
}

/**
 * Analyzes the structural index and minimal structurally singular (MSS) equation subsets
 * of a DAE in the arena using Pryce's Sigma-method and bipartite augmenting paths.
 */
export function analyzeStructuralDaeIndex(
  arena: DAEBuilder,
  stateVars?: Set<number>,
  derivativeVars?: Set<number>,
  parameters?: Set<number>,
): StructuralDaeIndexAnalysis {
  const sig = computePryceSignatureMatrix(arena, stateVars, derivativeVars, parameters);
  const equationDiffOrders = new Map<number, number>();
  const variableOrders = new Map<number, number>();
  const singularSubsets: number[][] = [];

  for (let i = 0; i < sig.eqIdxs.length; i++) {
    equationDiffOrders.set(sig.eqIdxs[i]!, sig.c[i]!);
  }
  for (let j = 0; j < sig.varIdxs.length; j++) {
    variableOrders.set(sig.varIdxs[j]!, sig.d[j]!);
  }

  // Build highest-derivative incidence graph (edges where sigma[i][j] === maxOrderOfCol(j))
  // to identify Hall / KönigMinimal Structurally Singular (MSS) subsets
  const M = sig.eqIdxs.length;
  const N = sig.varIdxs.length;

  if (sig.sigma.length === 0 || M === 0 || N === 0) {
    return {
      structuralIndex: sig.structuralIndex,
      signatureMatrix: sig,
      singularSubsets,
      equationDiffOrders,
      variableOrders,
    };
  }

  const colMaxSigma = new Array<number>(N).fill(0);
  for (let j = 0; j < N; j++) {
    const vIdx = sig.varIdxs[j]!;
    let mx = stateVars?.has(vIdx) ? 1 : 0;
    for (let i = 0; i < M; i++) {
      if (sig.sigma[i]![j]! > mx) mx = sig.sigma[i]![j]!;
    }
    colMaxSigma[j] = mx;
  }

  const rowToHighCols: number[][] = Array.from({ length: M }, () => []);
  for (let i = 0; i < M; i++) {
    for (let j = 0; j < N; j++) {
      const sVal = sig.sigma[i]![j]!;
      if (sVal >= 0 && sVal === colMaxSigma[j]) {
        rowToHighCols[i]!.push(j);
      }
    }
  }

  const highColMatch = new Int32Array(N).fill(-1);
  const visitedRowStamp = new Int32Array(M);
  const visitedColStamp = new Int32Array(N);
  let hStamp = 0;
  for (let i = 0; i < M; i++) {
    hStamp++;
    const curVisitedRows: number[] = [];
    const dfs = (r: number): boolean => {
      visitedRowStamp[r] = hStamp;
      curVisitedRows.push(r);
      const cols = rowToHighCols[r]!;
      for (let k = 0; k < cols.length; k++) {
        const c = cols[k]!;
        if (visitedColStamp[c] === hStamp) continue;
        visitedColStamp[c] = hStamp;
        if (highColMatch[c] === -1 || dfs(highColMatch[c]!)) {
          highColMatch[c] = r;
          return true;
        }
      }
      return false;
    };
    if (!dfs(i)) {
      singularSubsets.push(curVisitedRows.map((r) => sig.eqIdxs[r]!));
    }
  }

  return {
    structuralIndex: sig.structuralIndex,
    signatureMatrix: sig,
    singularSubsets,
    equationDiffOrders,
    variableOrders,
  };
}

/**
 * Pantelides / Pryce Sigma-method index reduction using DAEBuilder indices.
 * Identifies algebraic constraints between states as well as coupled multi-equation
 * structural singularities (via bipartite matching on highest-order derivatives and
 * linear/algebraic elimination) and differentiates them (including multi-step Index-3
 * holonomic constraints such as the Cartesian pendulum).
 */
export function pantelidesIndexReductionArena(
  arena: DAEBuilder,
  stateVars: Set<number>,
  derivativeVars: Set<number>,
  parameters: Set<number>,
  options?: PantelidesOptions,
): ArenaPantelidesResult {
  const dummyDerivatives = new Set<number>();
  const generatedEquations: number[] = [];
  const stateSelectionMap = new Map<number, number>();

  // In-WASM zero-allocation Index-1 verification fast-path
  if (
    arena.ptr !== 0 &&
    (arena as unknown as { _renamedVars?: { size: number } })._renamedVars?.size === 0 &&
    typeof arena.exports?.dae_checkPantelidesIndex1 === "function" &&
    typeof arena.exports?.alloc === "function" &&
    (arena.eqCount > 200 || arena.varCount > 200)
  ) {
    const varCount = arena.varCount;
    let maskPtr = 0;
    try {
      if (varCount > 0 && (stateVars.size > 0 || derivativeVars.size > 0 || parameters.size > 0)) {
        maskPtr = arena.exports.alloc(varCount);
        const maskView = new Uint8Array(arena.exports.memory.buffer, maskPtr, varCount);
        maskView.fill(0);
        for (const s of stateVars) {
          if (s >= 0 && s < varCount) maskView[s] = 1;
        }
        for (const d of derivativeVars) {
          if (d >= 0 && d < varCount) maskView[d] = 2;
        }
        for (const p of parameters) {
          if (p >= 0 && p < varCount) maskView[p] = 3;
        }
      }
      if (arena.exports.dae_checkPantelidesIndex1(arena.ptr, maskPtr) === 1) {
        return {
          dummyDerivatives,
          generatedEquations,
          structuralIndex: 1,
          stateSelectionMap,
          pryceOffsets: { c: new Map(), d: new Map() },
        };
      }
    } finally {
      if (maskPtr !== 0 && typeof arena.exports?.free === "function") {
        arena.exports.free(maskPtr);
      }
    }
  }

  // Compute initial Pryce signature matrix before mutations for reference offsets
  const initialSig = computePryceSignatureMatrix(arena, stateVars, derivativeVars, parameters);
  const pryceC = new Map<number, number>();
  const pryceD = new Map<number, number>();
  if (initialSig.structuralIndex > 1 || initialSig.eqIdxs.length + initialSig.varIdxs.length <= 1000) {
    for (let i = 0; i < initialSig.eqIdxs.length; i++) {
      pryceC.set(initialSig.eqIdxs[i]!, initialSig.c[i]!);
    }
    for (let j = 0; j < initialSig.varIdxs.length; j++) {
      pryceD.set(initialSig.varIdxs[j]!, initialSig.d[j]!);
    }
  }

  // Fast-path: Index-1 systems require zero reduction passes or dummy derivatives
  if (initialSig.structuralIndex === 1) {
    return {
      dummyDerivatives,
      generatedEquations,
      structuralIndex: 1,
      stateSelectionMap,
      pryceOffsets: { c: pryceC, d: pryceD },
    };
  }

  // We need the string IDs for state vars for the CAS differentiator
  const stateVarStringIds = new Set<StringId>();
  const stateNameIdToIdx = new Map<number, number>();
  for (const sv of stateVars) {
    const nid = arena.getVarNameId(sv);
    stateVarStringIds.add(nid);
    stateNameIdToIdx.set(nid, sv);
  }

  const collectDerStateNameIds = (exprId: number, out: Set<number>): void => {
    if (exprId < 0) return;
    const k = arena.getExprKind(exprId);
    if (k === ExprKind.Der) {
      const argId = arena.getExprData1(exprId);
      if (argId >= 0 && arena.getExprKind(argId) === ExprKind.Name) {
        const nid = arena.getExprData1(argId);
        if (stateNameIdToIdx.has(nid)) {
          out.add(nid);
        }
      }
      return;
    }
    if (k === ExprKind.Binary) {
      collectDerStateNameIds(arena.getExprLeft(exprId), out);
      collectDerStateNameIds(arena.getExprRight(exprId), out);
    } else if (k === ExprKind.Unary || k === ExprKind.Negate) {
      const inner = arena.getExprLeft(exprId) >= 0 ? arena.getExprLeft(exprId) : arena.getExprData1(exprId);
      collectDerStateNameIds(inner, out);
    } else if (k === ExprKind.IfElse) {
      collectDerStateNameIds(arena.getExprData1(exprId), out);
      collectDerStateNameIds(arena.getExprLeft(exprId), out);
      collectDerStateNameIds(arena.getExprRight(exprId), out);
    }
  };

  // Identify explicit or residual kinematic state-derivative definitions `der(q) = v` or `der(q) - v = 0`
  // where both q, v ∈ stateVars in O(E) time
  const derToStateNameId = new Map<number, number>();
  const velocityStates = new Set<number>();
  const eqDerStateNameIds = new Set<number>();
  for (let i = 0; i < arena.eqCount; i++) {
    if (isSkipArenaEq(arena, i)) continue;
    if (arena.getEqKind(i) !== EqKind.Simple) continue;
    const lhs = arena.getEqLhs(i);
    const rhs = arena.getEqRhs(i);

    eqDerStateNameIds.clear();
    collectDerStateNameIds(lhs, eqDerStateNameIds);
    collectDerStateNameIds(rhs, eqDerStateNameIds);
    if (eqDerStateNameIds.size === 0) continue;

    for (const qNameId of eqDerStateNameIds) {
      const qIdx = stateNameIdToIdx.get(qNameId)!;
      const isDerOfQ = (id: number): boolean => {
        if (id < 0 || arena.getExprKind(id) !== ExprKind.Der) return false;
        const argId = arena.getExprData1(id);
        return argId >= 0 && arena.getExprKind(argId) === ExprKind.Name && arena.getExprData1(argId) === qNameId;
      };
      const isolated = tryIsolateLinearTargetInEq(arena, lhs, rhs, isDerOfQ);
      if (isolated !== null && arena.getExprKind(isolated) === ExprKind.Name) {
        const vNameId = arena.getExprData1(isolated);
        const vIdx = arena.lookupVariable(vNameId);
        if (vIdx >= 0 && stateVars.has(vIdx) && vIdx !== qIdx) {
          derToStateNameId.set(qNameId, vNameId);
          velocityStates.add(vIdx);
        }
      }
    }
  }

  const selectDummyState = (involvedStates: Set<number>): number => {
    const candidates = Array.from(involvedStates);
    let bestScore = -Infinity;
    let constrainedState = candidates[0] ?? -1;

    for (const s of candidates) {
      let score = 0;
      if (typeof options?.statePriority === "function") {
        score = options.statePriority(s);
      } else if (options?.statePriority instanceof Map) {
        score = options.statePriority.get(s) ?? 0;
      } else {
        score = dummyDerivatives.has(s) ? -100 : velocityStates.has(s) ? 10 : 1;
      }
      if (score > bestScore) {
        bestScore = score;
        constrainedState = s;
      }
    }
    return constrainedState;
  };

  let reductionPasses = 0;
  const maxPasses = 4;

  for (let pass = 0; pass < maxPasses; pass++) {
    let differentiatedInPass = false;
    const eqCountSnapshot = arena.eqCount;

    // 1. Collect explicit or linearly-isolable algebraic definitions `algVar = expr(states, params)`
    // from derivative-free equations so coupled constraints through algebraic variables can be reduced.
    const algVarDefs = new Map<number, number>();
    const algDefEqIndices = new Set<number>();
    for (let i = 0; i < eqCountSnapshot; i++) {
      if (isSkipArenaEq(arena, i)) continue;
      if (arena.getEqKind(i) !== EqKind.Simple) continue;
      const lhs = arena.getEqLhs(i);
      const rhs = arena.getEqRhs(i);
      if (containsDerivative(arena, lhs) || containsDerivative(arena, rhs)) continue;

      const eqDeps = new Set<number>();
      collectArenaExprDeps(arena, lhs, eqDeps);
      collectArenaExprDeps(arena, rhs, eqDeps);

      for (const vIdx of eqDeps) {
        if (stateVars.has(vIdx) || derivativeVars.has(vIdx) || parameters.has(vIdx) || algVarDefs.has(vIdx)) {
          continue;
        }
        const vNameId = arena.getVarNameId(vIdx);
        const isolated = tryIsolateLinearTargetInEq(
          arena,
          lhs,
          rhs,
          (id) => arena.getExprKind(id) === ExprKind.Name && arena.getExprData1(id) === vNameId,
        );
        if (isolated !== null) {
          const substIsolated =
            algVarDefs.size > 0 ? substituteAlgebraicDefinitions(arena, isolated, algVarDefs) : isolated;
          const isoDeps = new Set<number>();
          collectArenaExprDeps(arena, substIsolated, isoDeps);
          if (!isoDeps.has(vIdx)) {
            algVarDefs.set(vIdx, isolated);
            algDefEqIndices.add(i);
            break;
          }
        }
      }
    }

    for (let i = 0; i < eqCountSnapshot; i++) {
      if (isSkipArenaEq(arena, i)) continue;
      if (arena.getEqKind(i) !== EqKind.Simple) continue;
      if (algDefEqIndices.has(i) || stateSelectionMap.has(i)) continue;

      const rawLeft = arena.getEqLhs(i);
      const rawRight = arena.getEqRhs(i);

      if (containsDerivative(arena, rawLeft) || containsDerivative(arena, rawRight)) continue;

      const left = algVarDefs.size > 0 ? substituteAlgebraicDefinitions(arena, rawLeft, algVarDefs) : rawLeft;
      const right = algVarDefs.size > 0 ? substituteAlgebraicDefinitions(arena, rawRight, algVarDefs) : rawRight;

      const deps = new Set<number>();
      collectArenaExprDeps(arena, left, deps);
      collectArenaExprDeps(arena, right, deps);

      const involvedStates = new Set<number>();
      let hasUndefinedNonState = false;

      for (const v of deps) {
        if (stateVars.has(v)) {
          involvedStates.add(v);
        } else if (!derivativeVars.has(v) && !parameters.has(v)) {
          hasUndefinedNonState = true;
        }
      }

      if (involvedStates.size < 1 || hasUndefinedNonState) continue;

      const constrainedState = selectDummyState(involvedStates);
      if (constrainedState < 0 || dummyDerivatives.has(constrainedState)) continue;
      dummyDerivatives.add(constrainedState);
      stateSelectionMap.set(i, constrainedState);

      const dLeft = differentiateArenaExpression(arena, left, stateVarStringIds);
      const dRight = differentiateArenaExpression(arena, right, stateVarStringIds);

      const simplifiedLeft = simplifyArenaExpression(arena, dLeft);
      const simplifiedRight = simplifyArenaExpression(arena, dRight);

      const substLeft = substituteStateDerAliases(arena, simplifiedLeft, derToStateNameId);
      const substRight = substituteStateDerAliases(arena, simplifiedRight, derToStateNameId);

      const newEqIdx = arena.addEquation(EqKind.Simple, substLeft, substRight);
      generatedEquations.push(newEqIdx);
      differentiatedInPass = true;
    }

    // 2. Bipartite Augmenting-Path MSS (Minimal Structurally Singular) Pass:
    // Detects coupled multi-equation singularities where derivative-containing equations
    // share the same highest-order derivatives / algebraic variables (e.g., Hall deficiency |S_eqs| > |S_vars|).
    if (!differentiatedInPass) {
      const activeEqs: number[] = [];
      for (let i = 0; i < eqCountSnapshot; i++) {
        if (!isSkipArenaEq(arena, i) && arena.getEqKind(i) === EqKind.Simple) {
          activeEqs.push(i);
        }
      }

      // Highest-order variables:
      // - Token >= 0 && < arena.varCount: algebraic variable `vIdx`
      // - Token >= arena.varCount: state derivative `der(stateIdx)` encoded as `arena.varCount + stateIdx`
      const DER_OFFSET = arena.varCount + 1;
      const eqHighTokens = new Map<number, number[]>();
      const mssZeroMemo = new Map<number, boolean>();

      const collectHighTokens = (exprId: number, tokens: Set<number>): void => {
        if (exprId < 0) return;
        const kind = arena.getExprKind(exprId);
        if (kind === ExprKind.Der) {
          const argId = arena.getExprData1(exprId);
          if (argId >= 0 && arena.getExprKind(argId) === ExprKind.Name) {
            const qIdx = arena.lookupVariable(arena.getExprData1(argId));
            if (qIdx >= 0 && stateVars.has(qIdx)) {
              tokens.add(DER_OFFSET + qIdx);
            }
          }
          return;
        }
        if (kind === ExprKind.Name) {
          const vIdx = arena.lookupVariable(arena.getExprData1(exprId));
          if (vIdx >= 0) {
            const vName = arena.getVarName(vIdx);
            if (vName.startsWith("der(") && vName.endsWith(")")) {
              const baseIdx = arena.getVarIdxByName(vName.slice(4, -1));
              if (baseIdx >= 0 && stateVars.has(baseIdx)) {
                tokens.add(DER_OFFSET + baseIdx);
                return;
              }
            }
            if (!stateVars.has(vIdx) && !derivativeVars.has(vIdx) && !parameters.has(vIdx)) {
              const variability = arena.getVarVariability(vIdx);
              if (variability !== Variability.Parameter && variability !== Variability.Constant) {
                tokens.add(vIdx);
              }
            }
          }
          return;
        }
        switch (kind) {
          case ExprKind.Binary: {
            const op = arena.getExprData1(exprId);
            const l = arena.getExprLeft(exprId);
            const r = arena.getExprRight(exprId);
            if (
              (op === BinOp.Mul || op === BinOp.ElemMul) &&
              (isStructuralZeroExpr(arena, l, mssZeroMemo) || isStructuralZeroExpr(arena, r, mssZeroMemo))
            ) {
              break;
            }
            collectHighTokens(l, tokens);
            collectHighTokens(r, tokens);
            break;
          }
          case ExprKind.Negate:
          case ExprKind.Unary: {
            const inner = arena.getExprLeft(exprId) >= 0 ? arena.getExprLeft(exprId) : arena.getExprData1(exprId);
            collectHighTokens(inner, tokens);
            break;
          }
          case ExprKind.IfElse:
          case ExprKind.Range:
            collectHighTokens(arena.getExprData1(exprId), tokens);
            collectHighTokens(arena.getExprLeft(exprId), tokens);
            collectHighTokens(arena.getExprRight(exprId), tokens);
            break;
        }
      };

      for (const eqIdx of activeEqs) {
        const tSet = new Set<number>();
        collectHighTokens(arena.getEqLhs(eqIdx), tSet);
        collectHighTokens(arena.getEqRhs(eqIdx), tSet);
        eqHighTokens.set(eqIdx, Array.from(tSet));
      }

      const tokenToEq = new Map<number, number>();
      const visitedTokStamp = new Int32Array(arena.varCount * 2 + 4);
      let mssStamp = 0;
      const visitedTokensList: number[] = [];
      for (const eqIdx of activeEqs) {
        mssStamp++;
        visitedTokensList.length = 0;

        const dfs = (curEq: number): boolean => {
          const toks = eqHighTokens.get(curEq);
          if (!toks) return false;
          for (let ti = 0; ti < toks.length; ti++) {
            const tok = toks[ti]!;
            if (tok < visitedTokStamp.length && visitedTokStamp[tok] === mssStamp) continue;
            if (tok < visitedTokStamp.length) visitedTokStamp[tok] = mssStamp;
            visitedTokensList.push(tok);
            const matchedEq = tokenToEq.get(tok);
            if (matchedEq === undefined || dfs(matchedEq)) {
              tokenToEq.set(tok, curEq);
              return true;
            }
          }
          return false;
        };

        if (!dfs(eqIdx) && !stateSelectionMap.has(eqIdx) && visitedTokensList.length > 0) {
          // Found a coupled multi-equation Minimal Structurally Singular (MSS) subset!
          // Isolate matched highest-order tokens from their matched equations in the MSS component
          // and substitute them into the unmatched equation `eqIdx`.
          const derDefs = new Map<number, number>();
          const localAlgDefs = new Map<number, number>(algVarDefs);

          for (const tok of visitedTokensList) {
            const mEq = tokenToEq.get(tok);
            if (mEq === undefined || mEq === eqIdx) continue;
            const mLhs = arena.getEqLhs(mEq);
            const mRhs = arena.getEqRhs(mEq);

            if (tok >= DER_OFFSET) {
              const qIdx = tok - DER_OFFSET;
              const qNameId = arena.getVarNameId(qIdx);
              const derVarIdx = arena.getVarIdxByName(`der(${arena.getVarName(qIdx)})`);
              const derVarNameId = derVarIdx >= 0 ? arena.getVarNameId(derVarIdx) : -1;
              const iso = tryIsolateLinearTargetInEq(arena, mLhs, mRhs, (id) => {
                const k = arena.getExprKind(id);
                if (k === ExprKind.Der) {
                  const arg = arena.getExprData1(id);
                  return arg >= 0 && arena.getExprKind(arg) === ExprKind.Name && arena.getExprData1(arg) === qNameId;
                }
                if (k === ExprKind.Name && derVarNameId >= 0) {
                  return arena.getExprData1(id) === derVarNameId;
                }
                return false;
              });
              if (iso !== null) {
                derDefs.set(qIdx, iso);
              }
            } else {
              const vNameId = arena.getVarNameId(tok);
              const iso = tryIsolateLinearTargetInEq(
                arena,
                mLhs,
                mRhs,
                (id) => arena.getExprKind(id) === ExprKind.Name && arena.getExprData1(id) === vNameId,
              );
              if (iso !== null) {
                localAlgDefs.set(tok, iso);
              }
            }
          }

          let redLeft = arena.getEqLhs(eqIdx);
          let redRight = arena.getEqRhs(eqIdx);
          if (derDefs.size > 0) {
            redLeft = substituteDerExpressions(arena, redLeft, derDefs);
            redRight = substituteDerExpressions(arena, redRight, derDefs);
          }
          if (localAlgDefs.size > 0) {
            redLeft = substituteAlgebraicDefinitions(arena, redLeft, localAlgDefs);
            redRight = substituteAlgebraicDefinitions(arena, redRight, localAlgDefs);
          }

          if (!containsDerivative(arena, redLeft) && !containsDerivative(arena, redRight)) {
            const deps = new Set<number>();
            collectArenaExprDeps(arena, redLeft, deps);
            collectArenaExprDeps(arena, redRight, deps);

            const involvedStates = new Set<number>();
            let hasUndefinedNonState = false;
            for (const v of deps) {
              if (stateVars.has(v)) {
                involvedStates.add(v);
              } else if (!derivativeVars.has(v) && !parameters.has(v)) {
                hasUndefinedNonState = true;
              }
            }

            if (involvedStates.size >= 1 && !hasUndefinedNonState) {
              const constrainedState = selectDummyState(involvedStates);
              if (constrainedState >= 0 && !dummyDerivatives.has(constrainedState)) {
                dummyDerivatives.add(constrainedState);
                stateSelectionMap.set(eqIdx, constrainedState);

                const dLeft = differentiateArenaExpression(arena, redLeft, stateVarStringIds);
                const dRight = differentiateArenaExpression(arena, redRight, stateVarStringIds);
                const simplifiedLeft = simplifyArenaExpression(arena, dLeft);
                const simplifiedRight = simplifyArenaExpression(arena, dRight);
                const substLeft = substituteStateDerAliases(arena, simplifiedLeft, derToStateNameId);
                const substRight = substituteStateDerAliases(arena, simplifiedRight, derToStateNameId);

                const newEqIdx = arena.addEquation(EqKind.Simple, substLeft, substRight);
                generatedEquations.push(newEqIdx);
                differentiatedInPass = true;
              }
            }
          }
        }
      }
    }

    if (differentiatedInPass) {
      reductionPasses++;
    } else {
      break;
    }
  }

  const computedIndex = reductionPasses > 0 ? Math.max(1 + reductionPasses, initialSig.structuralIndex) : 1;

  return {
    dummyDerivatives,
    generatedEquations,
    structuralIndex: computedIndex,
    stateSelectionMap,
    pryceOffsets: { c: pryceC, d: pryceD },
  };
}

export interface WasmPantelidesExports {
  runPantelidesIndexReduction?: (daePtr: number, bltPtr: number) => void;
  getPantelidesStructuralIndex?: () => number;
  getPantelidesDummyDerivativeCount?: () => number;
  dae_createPantelides?: (daePtr: number, bltPtr: number) => number;
  dae_runPantelides?: (pantPtr: number, flags: number) => number;
  dae_getPantelidesIndex?: (pantPtr: number) => number;
  dae_getDummyDerivativeCount?: (pantPtr: number) => number;
  dae_getDummyDerivativeVar?: (pantPtr: number, i: number) => number;
}

type WasmPantelidesInstanceOrExports = WasmPantelidesExports | { exports?: WasmPantelidesExports } | null | undefined;

/**
 * WebAssembly-backed Pantelides Index Reduction Engine instance.
 */
export class WasmPantelides {
  constructor(private wasmInstance: WasmPantelidesInstanceOrExports) {}

  reduceIndex(
    daePtr: number,
    bltPtr: number = 0,
  ): {
    structuralIndex: number;
    dummyDerivativeCount: number;
    generatedEquations?: number | undefined;
    dummyDerivatives?: number[] | undefined;
  } {
    const raw = this.wasmInstance;
    const exports: WasmPantelidesExports | undefined =
      raw && "exports" in raw ? raw.exports : (raw as WasmPantelidesExports | undefined);
    if (typeof exports?.runPantelidesIndexReduction === "function") {
      exports.runPantelidesIndexReduction(daePtr, bltPtr);
      const structuralIndex = exports.getPantelidesStructuralIndex?.() ?? 1;
      const dummyDerivativeCount = exports.getPantelidesDummyDerivativeCount?.() ?? 0;
      return { structuralIndex, dummyDerivativeCount };
    }
    if (typeof exports?.dae_createPantelides === "function" && typeof exports?.dae_runPantelides === "function") {
      const pantPtr = exports.dae_createPantelides(daePtr, bltPtr);
      const generatedEquations = exports.dae_runPantelides(pantPtr, 0);
      const structuralIndex = exports.dae_getPantelidesIndex?.(pantPtr) ?? 1;
      const dummyDerivativeCount = exports.dae_getDummyDerivativeCount?.(pantPtr) ?? 0;
      const dummyDerivatives: number[] = [];
      if (typeof exports.dae_getDummyDerivativeVar === "function") {
        for (let i = 0; i < dummyDerivativeCount; i++) {
          const v = exports.dae_getDummyDerivativeVar(pantPtr, i);
          if (v >= 0) dummyDerivatives.push(v);
        }
      }
      return { structuralIndex, dummyDerivativeCount, generatedEquations, dummyDerivatives };
    }
    throw new Error("WasmPantelides: WASM module does not export Pantelides index-reduction routines.");
  }
}

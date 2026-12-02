// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  DaeBuilder,
  ExprKind,
  BinOp,
  Variability,
  EXPR_STRIDE,
  EXPR_KIND,
  EXPR_DATA1,
  EXPR_LEFT,
  EXPR_RIGHT,
  EQ_STRIDE,
  EQ_KIND,
  EQ_LHS,
  EQ_RHS,
  EQ_AUX,
  EqKind,
  VAR_STRIDE,
  VAR_NAME,
  VAR_VARIABILITY,
  VAR_FLAGS,
  FLAG_TEARING_VAR,
  FLAG_VAR_STATE,
  FLAG_VAR_STATE_DER,
  FLAG_VAR_FIXED,
  FLAG_EQ_INITIAL,
  FLAG_HIGH_INDEX_EQ,
} from "../dae/builder";
import { BltEngine } from "./blt";
import { simplifyAst } from "../parser";
import { ChunkedInt32Array, createChunkedInt32Array, createChunkedUint8Array } from "../core/array";
import { atomicChunkAlloc } from "../arena";
import { isZeroExpr, isOneExpr, containsDerivative, differentiateExpr } from "./pantelides_diff";
export { isZeroExpr, isOneExpr, containsDerivative, differentiateExpr } from "./pantelides_diff";

/**
 * Pantelides Structural Index Reduction Engine.
 *
 * Implements structural index reduction for high-index Differential-Algebraic Equation (DAE)
 * systems using Pantelides algorithm and Mattsson-Söderlind dummy derivative selection.
 *
 * Academic Citations:
 *   - Pantelides, C. C. (1988). "The consistent initialization of differential-algebraic systems."
 *     SIAM Journal on Scientific and Statistical Computing, 9(2), pp. 213–231. DOI: 10.1137/0909014.
 *   - Mattsson, S. E., & Söderlind, G. (1993). "Index reduction in differential-algebraic equations
 *     using dummy derivatives." SIAM Journal on Scientific Computing, 14(3), pp. 677–692.
 *     DOI: 10.1137/0914043.
 *
 * ModelScript Architectural Rationale:
 *   Object-oriented physical models (e.g. multi-body mechanics, closed kinematic loops, incompressible
 *   fluid networks) frequently yield high-index DAEs (index >= 2). Standard numerical integrators
 *   are unstable or fail to converge on systems with differential index > 1. Pantelides algorithm
 *   identifies structurally singular subsets of equations and differentiates them analytically
 *   until an index-1 formulation is achieved. Mattsson-Söderlind dummy derivatives select a minimal
 *   set of independent state derivatives to avoid equation over-determination and drift.
 *
 * Modifications:
 *   - Implemented as an in-WASM zero-GC kernel directly inspecting `DAEBuilder` linear arrays.
 *   - Performs symbolic differentiation directly on AST expression nodes in WebAssembly linear memory.
 *   - Tracks differentiation levels and dummy derivative substitutions using flat `ChunkedInt32Array` buffers.
 *   - Seamlessly pairs with `BltEngine` for alternating augmenting path matching on highest-order variables.
 */
@unmanaged
export class PantelidesEngine {
  /** Target DAE arena containing equations, variables, and expressions. */
  dae: DaeBuilder;
  /** Companion BLT engine used for downstream block partitioning. */
  blt: BltEngine;

  // CSR Graph adjacency
  /** CSR row pointer array mapping each equation to its dependent variables slice. */
  eqDepPtrs: ChunkedInt32Array;
  /** CSR column index array storing variable IDs referenced by each equation. */
  eqDepVars: ChunkedInt32Array;

  // Bipartite matching arrays
  /** Maps each equation index to its matched highest-order variable ID (-1 if unmatched). */
  matchEqToVar: ChunkedInt32Array; // eq -> var
  /** Maps each variable ID to its matched equation index (-1 if unmatched). */
  matchVarToEq: ChunkedInt32Array; // var -> eq

  // Alternating path search markers
  /** Visited generation tokens for equations during DFS augmenting path search. */
  visitedEq: ChunkedInt32Array;
  /** Visited generation tokens for variables during DFS augmenting path search. */
  visitedVar: ChunkedInt32Array;

  // Differentiation tracking
  /** Tracks how many times each equation has been differentiated during Pantelides reduction. */
  eqDiffLevel: ChunkedInt32Array;
  /** Tracks the maximum differentiation order of each variable. */
  varDiffLevel: ChunkedInt32Array;
  /** Maps each variable to its immediate derivative variable ID (-1 if none). */
  varDerivativeOf: ChunkedInt32Array;

  // Mattsson-Söderlind dummy derivatives
  /** Variable IDs selected as algebraic dummy derivatives to eliminate overdetermination. */
  dummyDerivatives: ChunkedInt32Array;

  /** Total number of Pantelides differentiation rounds executed. */
  diffRounds: u32;
  /** Computed structural index of the DAE system (1 for standard index-1 systems, >1 for higher-index). */
  structuralIndex: u32;

  /**
   * Initializes the Pantelides engine and allocates unmanaged CSR, matching, and differentiation arrays.
   */
  init(dae: DaeBuilder, blt: BltEngine | null = null): void {
    this.dae = dae;
    if (blt != null) {
      this.blt = blt;
    } else {
      let bltPtr = atomicChunkAlloc(max<u32>(offsetof<BltEngine>() as u32, 256));
      this.blt = changetype<BltEngine>(bltPtr);
      this.blt.init(dae);
    }

    this.eqDepPtrs = createChunkedInt32Array(1024);
    this.eqDepVars = createChunkedInt32Array(4096);
    this.matchEqToVar = createChunkedInt32Array(1024);
    this.matchVarToEq = createChunkedInt32Array(1024);
    this.visitedEq = createChunkedInt32Array(1024);
    this.visitedVar = createChunkedInt32Array(1024);
    this.eqDiffLevel = createChunkedInt32Array(1024);
    this.varDiffLevel = createChunkedInt32Array(1024);
    this.varDerivativeOf = createChunkedInt32Array(1024);
    this.dummyDerivatives = createChunkedInt32Array(256);
    this.diffRounds = 0;
    this.structuralIndex = 1;
  }

  /**
   * Phase 1: Build the CSR equation-to-variable dependency graph.
   * Identifies highest-order derivative unknowns for state variables
   * and order-0 unknowns for algebraic variables.
   * Excludes parameters and constants.
   */
  @inline
  buildDependencies(): void {
    let eqCount = this.dae.eqCount;
    let varCount = this.dae.varCount;

    this.eqDepPtrs.clear();
    this.eqDepVars.clear();

    for (let i: u32 = 0; i <= eqCount; i++) {
      this.eqDepPtrs.push(0);
    }

    // Track maximum derivative order of each variable across all equations.
    // Variables flagged as state variables start at order 1; algebraic variables start at 0.
    let maxVarOrder = createChunkedInt32Array(varCount);
    for (let i: u32 = 0; i < varCount; i++) {
      let flags = this.dae.getVarData().get(i * VAR_STRIDE + VAR_FLAGS);
      maxVarOrder.push((flags & (FLAG_VAR_STATE | FLAG_VAR_STATE_DER)) != 0 ? 1 : 0);
    }

    let exprStack = createChunkedInt32Array(256);
    for (let i: u32 = 0; i < eqCount; i++) {
      if (this.dae.isEqInitial(i) || this.dae.isEqRemoved(i)) continue;
      let offset = i * EQ_STRIDE;
      if (this.dae.getEqData().get(offset + EQ_KIND) != EqKind.Simple) continue;
      let lhsId = this.dae.getEqData().get(offset + EQ_LHS) as u32;
      let rhsId = this.dae.getEqData().get(offset + EQ_RHS) as u32;
      exprStack.clear();
      if (lhsId != 0xffffffff) exprStack.push(lhsId as i32);
      if (rhsId != 0xffffffff) exprStack.push(rhsId as i32);

      while (exprStack.length > 0) {
        let exprId = exprStack.pop() as u32;
        if (exprId == 0xffffffff || exprId >= this.dae.exprCount) continue;
        let exprOffset = exprId * EXPR_STRIDE;
        let kind = this.dae.getExprData().get(exprOffset + EXPR_KIND);
        if (kind == ExprKind.Der) {
          let depth: i32 = 1;
          let curr = this.dae.getExprData().get(exprOffset + EXPR_DATA1) as u32;
          while (curr != 0xffffffff && curr < this.dae.exprCount) {
            let cOff = curr * EXPR_STRIDE;
            let cKind = this.dae.getExprData().get(cOff + EXPR_KIND);
            if (cKind == ExprKind.Der) {
              depth++;
              curr = this.dae.getExprData().get(cOff + EXPR_DATA1) as u32;
            } else if (cKind == ExprKind.Name) {
              let rawId = this.dae.getExprData().get(cOff + EXPR_DATA1) as u32;
              let resolvedId = this.dae.resolveExprVarId(rawId);
              if (resolvedId >= 0 && (resolvedId as u32) < varCount) {
                let vId = resolvedId as u32;
                if (depth > maxVarOrder.get(vId)) {
                  maxVarOrder.set(vId, depth);
                }
                this.dae.setVarFlag(vId, FLAG_VAR_STATE);
                while (this.varDerivativeOf.length <= vId) this.varDerivativeOf.push(-1);
                if (this.varDerivativeOf.get(vId) == -1) {
                  this.varDerivativeOf.set(vId, vId as i32);
                }
              }
              break;
            } else {
              exprStack.push(curr as i32);
              break;
            }
          }
        } else if (kind == ExprKind.Binary || kind == ExprKind.Range) {
          let data1 = this.dae.getExprData().get(exprOffset + EXPR_DATA1) as u32;
          let left = this.dae.getExprData().get(exprOffset + EXPR_LEFT) as u32;
          let right = this.dae.getExprData().get(exprOffset + EXPR_RIGHT) as u32;
          if (kind == ExprKind.Range && data1 != 0xffffffff) exprStack.push(data1 as i32);
          if (left != 0xffffffff) exprStack.push(left as i32);
          if (right != 0xffffffff) exprStack.push(right as i32);
        } else if (kind == ExprKind.Unary || kind == ExprKind.Negate) {
          let left = this.dae.getExprData().get(exprOffset + EXPR_LEFT) as u32;
          if (left != 0xffffffff) exprStack.push(left as i32);
        } else if (kind == ExprKind.Pre) {
          let data1 = this.dae.getExprData().get(exprOffset + EXPR_DATA1) as u32;
          let left = this.dae.getExprData().get(exprOffset + EXPR_LEFT) as u32;
          if (data1 != 0xffffffff && data1 < this.dae.exprCount) exprStack.push(data1 as i32);
          if (left != 0xffffffff && left < this.dae.exprCount) exprStack.push(left as i32);
        } else if (kind == ExprKind.IfElse) {
          let cond = this.dae.getExprData().get(exprOffset + EXPR_DATA1) as u32;
          let left = this.dae.getExprData().get(exprOffset + EXPR_LEFT) as u32;
          let right = this.dae.getExprData().get(exprOffset + EXPR_RIGHT) as u32;
          if (cond != 0xffffffff) exprStack.push(cond as i32);
          if (left != 0xffffffff) exprStack.push(left as i32);
          if (right != 0xffffffff) exprStack.push(right as i32);
        } else if (kind == ExprKind.Subscript || kind == ExprKind.Call || kind == ExprKind.ArrayCtor || kind == ExprKind.Tuple) {
          if (kind == ExprKind.Subscript) {
            let baseExpr = this.dae.getExprData().get(exprOffset + EXPR_DATA1) as u32;
            if (baseExpr != 0xffffffff) exprStack.push(baseExpr as i32);
          }
          let left = this.dae.getExprData().get(exprOffset + EXPR_LEFT) as u32;
          let rightVal = this.dae.getExprData().get(exprOffset + EXPR_RIGHT) as u32;
          let data1Val = this.dae.getExprData().get(exprOffset + EXPR_DATA1) as u32;
          let count: u32 =
            kind == ExprKind.Call || kind == ExprKind.Subscript
              ? rightVal
              : rightVal > 0 && rightVal != 0xffffffff
                ? rightVal
                : data1Val;
          if (count > 0 && count != 0xffffffff && left != 0xffffffff) {
            exprStack.push(left as i32);
            for (let a: u32 = 1; a < count; a++) {
              let argExpr = this.dae.getCallArgExprId(exprId, a);
              if (argExpr != 0xffffffff) exprStack.push(argExpr as i32);
            }
          }
        }
      }
    }

    let seenVars = createChunkedUint8Array(varCount);
    for (let i: u32 = 0; i < varCount; i++) seenVars.push(0);

    for (let i: u32 = 0; i < eqCount; i++) {
      this.eqDepPtrs.set(i, this.eqDepVars.length as i32);
      if (this.dae.isEqInitial(i) || this.dae.isEqRemoved(i)) continue;

      let offset = i * EQ_STRIDE;
      if (this.dae.getEqData().get(offset + EQ_KIND) != EqKind.Simple) continue;

      let lhsId = this.dae.getEqData().get(offset + EQ_LHS) as u32;
      let rhsId = this.dae.getEqData().get(offset + EQ_RHS) as u32;

      exprStack.clear();
      if (lhsId != 0xffffffff) exprStack.push(lhsId as i32);
      if (rhsId != 0xffffffff) exprStack.push(rhsId as i32);

      while (exprStack.length > 0) {
        let exprId = exprStack.pop() as u32;
        if (exprId == 0xffffffff || exprId >= this.dae.exprCount) continue;

        let exprOffset = exprId * EXPR_STRIDE;
        let kind = this.dae.getExprData().get(exprOffset + EXPR_KIND);

        if (kind == ExprKind.Der) {
          let depth: i32 = 1;
          let curr = this.dae.getExprData().get(exprOffset + EXPR_DATA1) as u32;
          while (curr != 0xffffffff && curr < this.dae.exprCount) {
            let cOff = curr * EXPR_STRIDE;
            let cKind = this.dae.getExprData().get(cOff + EXPR_KIND);
            if (cKind == ExprKind.Der) {
              depth++;
              curr = this.dae.getExprData().get(cOff + EXPR_DATA1) as u32;
            } else if (cKind == ExprKind.Name) {
              let rawId = this.dae.getExprData().get(cOff + EXPR_DATA1) as u32;
              let resolvedId = this.dae.resolveExprVarId(rawId);
              if (resolvedId >= 0 && (resolvedId as u32) < varCount) {
                let varId = resolvedId as u32;
                if (depth == maxVarOrder.get(varId) && seenVars.get(varId) == 0) {
                  seenVars.set(varId, 1);
                  this.eqDepVars.push(varId as i32);
                }
              }
              break;
            } else {
              exprStack.push(curr as i32);
              break;
            }
          }
        } else if (kind == ExprKind.Name) {
          let rawId: u32 = u32(this.dae.getExprData().get(exprOffset + EXPR_DATA1));
          let resolvedId = this.dae.resolveExprVarId(rawId);
          if (resolvedId >= 0 && (resolvedId as u32) < varCount) {
            let varId = resolvedId as u32;
            let variability = this.dae.getVarData().get(varId * VAR_STRIDE + VAR_VARIABILITY);
            if (variability != Variability.Parameter && variability != Variability.Constant) {
              if (maxVarOrder.get(varId) == 0) {
                if (seenVars.get(varId) == 0) {
                  seenVars.set(varId, 1);
                  this.eqDepVars.push(varId as i32);
                }
              }
            }
          }
        } else if (kind == ExprKind.Binary || kind == ExprKind.Range) {
          let data1 = this.dae.getExprData().get(exprOffset + EXPR_DATA1) as u32;
          let left = this.dae.getExprData().get(exprOffset + EXPR_LEFT) as u32;
          let right = this.dae.getExprData().get(exprOffset + EXPR_RIGHT) as u32;
          if (kind == ExprKind.Range && data1 != 0xffffffff) exprStack.push(data1 as i32);
          if (left != 0xffffffff) exprStack.push(left as i32);
          if (right != 0xffffffff) exprStack.push(right as i32);
        } else if (kind == ExprKind.Unary || kind == ExprKind.Negate) {
          let left = this.dae.getExprData().get(exprOffset + EXPR_LEFT) as u32;
          if (left != 0xffffffff) exprStack.push(left as i32);
        } else if (kind == ExprKind.Pre) {
          let data1 = this.dae.getExprData().get(exprOffset + EXPR_DATA1) as u32;
          let left = this.dae.getExprData().get(exprOffset + EXPR_LEFT) as u32;
          if (data1 != 0xffffffff && data1 < this.dae.exprCount) exprStack.push(data1 as i32);
          if (left != 0xffffffff && left < this.dae.exprCount) exprStack.push(left as i32);
        } else if (kind == ExprKind.IfElse) {
          let cond = this.dae.getExprData().get(exprOffset + EXPR_DATA1) as u32;
          let left = this.dae.getExprData().get(exprOffset + EXPR_LEFT) as u32;
          let right = this.dae.getExprData().get(exprOffset + EXPR_RIGHT) as u32;
          if (cond != 0xffffffff) exprStack.push(cond as i32);
          if (left != 0xffffffff) exprStack.push(left as i32);
          if (right != 0xffffffff) exprStack.push(right as i32);
        } else if (kind == ExprKind.Subscript || kind == ExprKind.Call || kind == ExprKind.ArrayCtor || kind == ExprKind.Tuple) {
          if (kind == ExprKind.Subscript) {
            let baseExpr = this.dae.getExprData().get(exprOffset + EXPR_DATA1) as u32;
            if (baseExpr != 0xffffffff) exprStack.push(baseExpr as i32);
          }
          let left = this.dae.getExprData().get(exprOffset + EXPR_LEFT) as u32;
          let rightVal = this.dae.getExprData().get(exprOffset + EXPR_RIGHT) as u32;
          let data1Val = this.dae.getExprData().get(exprOffset + EXPR_DATA1) as u32;
          let count: u32 =
            kind == ExprKind.Call || kind == ExprKind.Subscript
              ? rightVal
              : rightVal > 0 && rightVal != 0xffffffff
                ? rightVal
                : data1Val;
          if (count > 0 && count != 0xffffffff && left != 0xffffffff) {
            exprStack.push(left as i32);
            for (let a: u32 = 1; a < count; a++) {
              let argExpr = this.dae.getCallArgExprId(exprId, a);
              if (argExpr != 0xffffffff) exprStack.push(argExpr as i32);
            }
          }
        }
      }

      let startVars = this.eqDepPtrs.get(i) as u32;
      let endVars = this.eqDepVars.length;
      for (let j: u32 = startVars; j < endVars; j++) {
        let v = this.eqDepVars.get(j) as u32;
        if (v < varCount) seenVars.set(v, 0);
      }
    }

    this.eqDepPtrs.set(eqCount, this.eqDepVars.length as i32);
  }

  /**
   * Performs an augmenting path search from equation `eqIdx`.
   */
  private augment(eqIdx: u32, token: i32): boolean {
    if (this.visitedEq.get(eqIdx) == token) return false;
    this.visitedEq.set(eqIdx, token);

    let start = this.eqDepPtrs.get(eqIdx) as u32;
    let end = this.eqDepPtrs.get(eqIdx + 1) as u32;

    for (let i: u32 = start; i < end; i++) {
      let varIdx = this.eqDepVars.get(i) as u32;
      if (this.visitedVar.get(varIdx) != token) {
        this.visitedVar.set(varIdx, token);
        let prevEq = this.matchVarToEq.get(varIdx);

        if (prevEq == -1 || this.augment(prevEq as u32, token)) {
          this.matchVarToEq.set(varIdx, eqIdx as i32);
          this.matchEqToVar.set(eqIdx, varIdx as i32);
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Applies Pantelides structural index reduction.
   * Differentiates minimally singular equation subsets until full bipartite matching is achieved.
   * Returns the count of newly synthesized constraint equations.
   */
  @inline
  reduceIndex(stateVars: ChunkedInt32Array | null = null): u32 {
    if (stateVars == null) {
      stateVars = createChunkedInt32Array(0);
    }
    let initialEqCount = this.dae.eqCount;
    let initialVarCount = this.dae.varCount;
    if (initialEqCount == 0 || initialVarCount == 0) {
      this.structuralIndex = 1;
      return 0;
    }

    this.eqDiffLevel.clear();
    for (let i: u32 = 0; i < initialEqCount; i++) this.eqDiffLevel.push(0);

    this.varDiffLevel.clear();
    this.varDerivativeOf.clear();
    for (let i: u32 = 0; i < initialVarCount; i++) {
      this.varDiffLevel.push(0);
      let flags = this.dae.getVarData().get(i * VAR_STRIDE + VAR_FLAGS);
      this.varDerivativeOf.push((flags & (FLAG_VAR_STATE | FLAG_VAR_STATE_DER)) != 0 ? (i as i32) : -1);
    }

    let activeEqs = createChunkedInt32Array(initialEqCount);
    for (let i: u32 = 0; i < initialEqCount; i++) {
      activeEqs.push(i as i32);
    }

    this.dummyDerivatives.clear();
    this.diffRounds = 0;
    let generatedEquations: u32 = 0;
    const maxRounds: u32 = 50;

    while (this.diffRounds < maxRounds) {
      let currentEqCount = this.dae.eqCount;
      let currentVarCount = this.dae.varCount;

      this.buildDependencies();

      while (this.matchVarToEq.length < currentVarCount) this.matchVarToEq.push(-1);
      while (this.matchEqToVar.length < currentEqCount) this.matchEqToVar.push(-1);
      while (this.visitedVar.length < currentVarCount) this.visitedVar.push(0);
      while (this.visitedEq.length < currentEqCount) this.visitedEq.push(0);

      for (let i: u32 = 0; i < currentVarCount; i++) {
        this.matchVarToEq.set(i, -1);
        this.visitedVar.set(i, 0);
      }
      for (let i: u32 = 0; i < currentEqCount; i++) {
        this.matchEqToVar.set(i, -1);
        this.visitedEq.set(i, 0);
      }

      // Fast O(E) greedy matching pass
      for (let a: u32 = 0; a < initialEqCount; a++) {
        let eqIdx = activeEqs.get(a) as u32;
        let start = this.eqDepPtrs.get(eqIdx) as u32;
        let end = this.eqDepPtrs.get(eqIdx + 1) as u32;
        for (let k: u32 = start; k < end; k++) {
          let varIdx = this.eqDepVars.get(k) as u32;
          if (this.matchVarToEq.get(varIdx) == -1) {
            this.matchVarToEq.set(varIdx, eqIdx as i32);
            this.matchEqToVar.set(eqIdx, varIdx as i32);
            break;
          }
        }
      }

      let allMatched = true;
      let unmatchedActive = createChunkedInt32Array(64);
      let token: i32 = 1;

      for (let a: u32 = 0; a < initialEqCount; a++) {
        let eqIdx = activeEqs.get(a) as u32;
        if (this.matchEqToVar.get(eqIdx) != -1) continue;

        if (!this.augment(eqIdx, token++)) {
          allMatched = false;
          unmatchedActive.push(a as i32);
        }
      }

      if (allMatched || unmatchedActive.length == 0) {
        break;
      }

      this.diffRounds++;

      // Collect all equations in the alternating search tree for unmatched active equations
      let treeToken = token++;

      let queue = createChunkedInt32Array(64);
      for (let u: u32 = 0; u < unmatchedActive.length; u++) {
        let a = unmatchedActive.get(u) as u32;
        let eqIdx = activeEqs.get(a) as u32;
        this.visitedEq.set(eqIdx, treeToken);
        queue.push(eqIdx as i32);
      }

      let qHead: u32 = 0;
      while (qHead < queue.length) {
        let eqIdx = queue.get(qHead++) as u32;
        let start = this.eqDepPtrs.get(eqIdx) as u32;
        let end = this.eqDepPtrs.get(eqIdx + 1) as u32;

        for (let i: u32 = start; i < end; i++) {
          let varIdx = this.eqDepVars.get(i) as u32;
          if (this.visitedVar.get(varIdx) != treeToken) {
            this.visitedVar.set(varIdx, treeToken);
            let matchedEq = this.matchVarToEq.get(varIdx);
            if (matchedEq != -1 && (matchedEq as u32) < currentEqCount) {
              if (this.visitedEq.get(matchedEq as u32) != treeToken) {
                this.visitedEq.set(matchedEq as u32, treeToken);
                queue.push(matchedEq);
              }
            }
          }
        }
      }

      // Differentiate the visited active equations
      for (let a: u32 = 0; a < initialEqCount; a++) {
        let eqIdx = activeEqs.get(a) as u32;
        if (this.visitedEq.get(eqIdx) == treeToken) {
          let offset = eqIdx * EQ_STRIDE;
          let lhsId = this.dae.getEqData().get(offset + EQ_LHS) as u32;
          let rhsId = this.dae.getEqData().get(offset + EQ_RHS) as u32;

          // Mark the source constraint equation as a high-index constraint equation
          let srcAux = this.dae.getEqData().get(offset + EQ_AUX);
          this.dae.getEqData().set(offset + EQ_AUX, srcAux | FLAG_HIGH_INDEX_EQ | FLAG_EQ_INITIAL);

          let dLhs = differentiateExpr(lhsId, this.dae, stateVars);
          let dRhs = differentiateExpr(rhsId, this.dae, stateVars);

          let simLhs = simplifyAst(dLhs, this.dae);
          let simRhs = simplifyAst(dRhs, this.dae);

          let newEqIdx = this.dae.addEquation(EqKind.Simple, simLhs, simRhs, FLAG_HIGH_INDEX_EQ);
          let currLevel = eqIdx < this.eqDiffLevel.length ? this.eqDiffLevel.get(eqIdx) : 0;
          this.eqDiffLevel.push(currLevel + 1);

          let start = this.eqDepPtrs.get(eqIdx) as u32;
          let end = this.eqDepPtrs.get(eqIdx + 1) as u32;
          for (let j: u32 = start; j < end; j++) {
            let vIdx = this.eqDepVars.get(j) as u32;
            while (this.varDiffLevel.length <= vIdx) this.varDiffLevel.push(0);
            let vLevel = this.varDiffLevel.get(vIdx);
            if (currLevel + 1 > vLevel) {
              this.varDiffLevel.set(vIdx, currLevel + 1);
            }
          }

          activeEqs.set(a, newEqIdx as i32);
          generatedEquations++;
        }
      }
    }

    this.structuralIndex = this.diffRounds + 1;

    // Phase 4: Mattsson-Söderlind Dummy Derivative Selection
    this.selectDummyDerivatives();

    return generatedEquations;
  }

  /**
   * Selects dummy derivatives according to the Mattsson-Söderlind algorithm.
   * For each differentiated constraint equation (eqDiffLevel > 0), selects the highest-priority
   * candidate state variable (preferring non-fixed states with higher differentiation order),
   * marks the equation with FLAG_HIGH_INDEX_EQ, and demotes the selected variable (and any
   * remaining unmatched state variables) to dummy derivatives.
   */
  @inline
  selectDummyDerivatives(): void {
    if (this.diffRounds == 0) return;
    let varCount = this.dae.varCount;
    let eqCount = this.dae.eqCount;
    let chosenMask = createChunkedUint8Array(varCount);
    for (let i: u32 = 0; i < varCount; i++) chosenMask.push(0);

    // 1. For each differentiated constraint equation, pick the best candidate state variable
    for (let eqIdx: u32 = 0; eqIdx < eqCount; eqIdx++) {
      let level = eqIdx < this.eqDiffLevel.length ? this.eqDiffLevel.get(eqIdx) : 0;
      if (level <= 0) continue;

      let eqOff = eqIdx * EQ_STRIDE;
      let curAux = this.dae.getEqData().get(eqOff + EQ_AUX);
      this.dae.getEqData().set(eqOff + EQ_AUX, curAux | FLAG_HIGH_INDEX_EQ);

      let matchedVar = eqIdx < this.matchEqToVar.length ? this.matchEqToVar.get(eqIdx) : -1;
      let bestVar: i32 = -1;
      let bestScore: i32 = -0x7fffffff;

      if (eqIdx + 1 < this.eqDepPtrs.length) {
        let start = this.eqDepPtrs.get(eqIdx) as u32;
        let end = this.eqDepPtrs.get(eqIdx + 1) as u32;
        for (let j: u32 = start; j < end; j++) {
          let v = this.eqDepVars.get(j) as u32;
          if (v >= varCount || chosenMask.get(v) != 0) continue;
          let parent = v < this.varDerivativeOf.length ? this.varDerivativeOf.get(v) : -1;
          if (parent == -1 || (parent as u32) >= varCount) continue;
          let vFlags = this.dae.getVarData().get(v * VAR_STRIDE + VAR_FLAGS);
          let parentFlags = this.dae.getVarData().get((parent as u32) * VAR_STRIDE + VAR_FLAGS);
          let parentIsState = (parentFlags & (FLAG_VAR_STATE | FLAG_VAR_STATE_DER)) != 0 || parent == (v as i32);
          if (!parentIsState) continue;

          // Score: prefer matched variable, non-fixed initial state, and higher diff level
          let score: i32 = 0;
          if ((v as i32) == matchedVar) score += 100;
          if ((vFlags & FLAG_VAR_FIXED) == 0) score += 20;
          if (v < this.varDiffLevel.length) score += this.varDiffLevel.get(v) * 10;
          score += v as i32; // deterministic tie-break preferring later state variables

          if (score > bestScore) {
            bestScore = score;
            bestVar = v as i32;
          }
        }
      }

      if (bestVar == -1 && matchedVar >= 0 && (matchedVar as u32) < varCount && chosenMask.get(matchedVar as u32) == 0) {
        bestVar = matchedVar;
      }

      if (bestVar >= 0 && (bestVar as u32) < varCount) {
        let bv = bestVar as u32;
        chosenMask.set(bv, 1);
        this.dummyDerivatives.push(bestVar);
        this.dae.setVarFlag(bv, FLAG_TEARING_VAR | FLAG_VAR_STATE_DER);
      }
    }

    // 2. Also demote any remaining state variables left unmatched or matched to high-index equations
    for (let v: u32 = 0; v < varCount; v++) {
      if (chosenMask.get(v) != 0) continue;
      let parent = v < this.varDerivativeOf.length ? this.varDerivativeOf.get(v) : -1;

      if (parent != -1 && (parent as u32) < varCount) {
        let parentFlags = this.dae.getVarData().get((parent as u32) * VAR_STRIDE + VAR_FLAGS);
        let parentIsState = (parentFlags & (FLAG_VAR_STATE | FLAG_VAR_STATE_DER)) != 0 || parent == (v as i32);
        if (parentIsState) {
          let matchedEq = v < this.matchVarToEq.length ? this.matchVarToEq.get(v) : -1;
          let isDummy = false;
          if (matchedEq == -1) {
            isDummy = true;
          } else if ((matchedEq as u32) < this.eqDiffLevel.length && this.eqDiffLevel.get(matchedEq as u32) > 0) {
            isDummy = true;
          }
          if (isDummy) {
            chosenMask.set(v, 1);
            this.dummyDerivatives.push(v as i32);
            this.dae.setVarFlag(v, FLAG_TEARING_VAR | FLAG_VAR_STATE_DER);
          }
        }
      }
    }
  }

  /**
   * Dynamically swaps dynamic state variables when approaching kinematic singularities.
   */
  swapDynamicState(oldVar: u32, newVar: u32): boolean {
    if (oldVar >= this.dae.varCount || newVar >= this.dae.varCount) return false;

    let eq = this.matchVarToEq.get(oldVar);
    if (eq >= 0) {
      this.matchVarToEq.set(oldVar, -1);
      this.matchVarToEq.set(newVar, eq);
      this.matchEqToVar.set(eq, newVar as i32);
    }

    this.dae.setVarFlag(oldVar, FLAG_TEARING_VAR);
    let currFlags = this.dae.getVarData().get(newVar * VAR_STRIDE + VAR_FLAGS);
    this.dae.getVarData().set(newVar * VAR_STRIDE + VAR_FLAGS, currFlags & ~FLAG_TEARING_VAR);
    return true;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Exported C/WASM Bridge Functions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Allocates and initializes a new `PantelidesEngine` in WebAssembly linear memory.
 */
export function dae_createPantelides(daePtr: u32, bltPtr: u32): u32 {
  let pantPtr = atomicChunkAlloc(max<u32>(offsetof<PantelidesEngine>() as u32, 256));
  let pant = changetype<PantelidesEngine>(pantPtr);
  let dae = changetype<DaeBuilder>(daePtr);
  let blt: BltEngine | null = null;
  if (bltPtr != 0) {
    blt = changetype<BltEngine>(bltPtr);
  }
  pant.init(dae, blt);
  return pantPtr as u32;
}

/**
 * Executes Pantelides index reduction and Mattsson-Söderlind dummy derivative selection on the engine.
 */
export function dae_runPantelides(pantPtr: u32, stateVarsPtr: u32): u32 {
  if (pantPtr == 0) return 0;
  let stateVars = stateVarsPtr != 0 ? changetype<ChunkedInt32Array>(stateVarsPtr) : changetype<PantelidesEngine>(pantPtr).dummyDerivatives;
  return changetype<PantelidesEngine>(pantPtr).reduceIndex(stateVars);
}

/**
 * Returns the computed structural DAE index after running Pantelides analysis.
 */
export function dae_getPantelidesIndex(pantPtr: u32): u32 {
  if (pantPtr == 0) return 1;
  return changetype<PantelidesEngine>(pantPtr).structuralIndex;
}

/**
 * Returns the number of variables selected as Mattsson-Söderlind dummy derivatives.
 */
export function dae_getDummyDerivativeCount(pantPtr: u32): u32 {
  if (pantPtr == 0) return 0;
  return changetype<PantelidesEngine>(pantPtr).dummyDerivatives.length;
}

/**
 * Returns the variable ID of the `idx`-th selected dummy derivative, or -1 if out of bounds.
 */
export function dae_getDummyDerivativeVar(pantPtr: u32, idx: u32): i32 {
  if (pantPtr == 0) return -1;
  let pant = changetype<PantelidesEngine>(pantPtr);
  if (idx >= pant.dummyDerivatives.length) return -1;
  return pant.dummyDerivatives.get(idx);
}

/**
 * Returns the number of times equation `eqIdx` was differentiated during index reduction.
 */
export function dae_getEqDiffLevel(pantPtr: u32, eqIdx: u32): i32 {
  if (pantPtr == 0) return 0;
  let pant = changetype<PantelidesEngine>(pantPtr);
  if (eqIdx >= pant.eqDiffLevel.length) return 0;
  return pant.eqDiffLevel.get(eqIdx);
}

/**
 * Returns the maximum differentiation order recorded for variable `varIdx`.
 */
export function dae_getVarDiffLevel(pantPtr: u32, varIdx: u32): i32 {
  if (pantPtr == 0) return 0;
  let pant = changetype<PantelidesEngine>(pantPtr);
  if (varIdx >= pant.varDiffLevel.length) return 0;
  return pant.varDiffLevel.get(varIdx);
}

/**
 * Dynamically swaps an active continuous state variable with a dummy derivative candidate at runtime.
 */
export function dae_swapDynamicState(pantPtr: u32, oldVar: u32, newVar: u32): boolean {
  if (pantPtr == 0) return false;
  return changetype<PantelidesEngine>(pantPtr).swapDynamicState(oldVar, newVar);
}

@inline
function isPantStructuralZero(dae: DaeBuilder, exprId: u32): boolean {
  let cur = exprId;
  for (let depth: u32 = 0; depth < 16; depth++) {
    if (cur >= dae.exprCount) return false;
    let k = dae.getExprKind(cur);
    if (k == ExprKind.RealLiteral) return dae.getExprRealValue(cur) == 0.0;
    if (k == ExprKind.IntLiteral) return (dae.getExprData1(cur) as i32) == 0;
    if (k == ExprKind.Negate) {
      let l = dae.getExprLeft(cur);
      cur = l != 0xffffffff ? l : dae.getExprData1(cur);
      continue;
    }
    return false;
  }
  return false;
}

/**
 * Zero-GC in-WASM Pryce / Pantelides Index-1 fast-path verifier.
 *
 * Scans variables and equations directly in WebAssembly linear memory without crossing
 * the JS boundary or allocating strings:
 *   - Classifies states (`varMask == 1` or base of `"der(...)"`), derivative variables
 *     (`varMask == 2` or `"der(...)"`), parameters/constants (`varMask == 3`), and
 *     algebraic continuous variables.
 *   - Checks whether any active `EqKind.Simple` equation is a pure holonomic state
 *     constraint (`!containsDerivative && hasState && !hasAlgebraic`).
 *   - Returns `1` if the system is confirmed Index-1 (`!hasStateConstraints && (M > 200 || N > 200)`
 *     or `M == 0 || N == 0`), or `0` if full Pryce/Pantelides analysis is required.
 */
export function dae_checkPantelidesIndex1(daePtr: u32, varMaskPtr: usize): i32 {
  if (daePtr == 0) return 0;
  let dae = changetype<DaeBuilder>(daePtr);
  let varCount = dae.varCount;
  let eqCount = dae.eqCount;
  if (varCount == 0 || eqCount == 0) return 1;

  // varKind: 0 = ignored (removed/param/const/discrete), 1 = algebraic continuous, 2 = state, 3 = derivative var
  let varKindPtr = heap.alloc(varCount as usize);
  let vData = dae.getVarData();

  for (let v: u32 = 0; v < varCount; v++) {
    if (dae.isVarRemoved(v)) {
      store<u8>(varKindPtr + (v as usize), 0);
      continue;
    }
    let maskVal: u8 = varMaskPtr != 0 ? load<u8>(varMaskPtr + (v as usize)) : 0;
    let variability = vData.get(v * VAR_STRIDE + VAR_VARIABILITY);
    if (maskVal == 3 || variability == Variability.Parameter || variability == Variability.Constant) {
      store<u8>(varKindPtr + (v as usize), 0);
      continue;
    }
    if (maskVal == 2) {
      store<u8>(varKindPtr + (v as usize), 3);
      continue;
    }
    if (maskVal == 1) {
      store<u8>(varKindPtr + (v as usize), 2);
      continue;
    }
    store<u8>(varKindPtr + (v as usize), variability == Variability.Continuous ? 1 : 0);
  }

  // Unwrap any "der(...)" variables directly in ArenaStringPool (1-byte fast rejection for non-'d' names)
  if (changetype<usize>(dae.stringPool) != 0) {
    let pool = dae.stringPool;
    for (let v: u32 = 0; v < varCount; v++) {
      if (dae.isVarRemoved(v)) continue;
      let nameId = vData.get(v * VAR_STRIDE + VAR_NAME) as u32;
      let baseNameId = pool.unwrapDerBase(nameId);
      if (baseNameId != 0) {
        let baseIdx = dae.lookupVariableByName(baseNameId);
        if (baseIdx >= 0 && (baseIdx as u32) < varCount) {
          store<u8>(varKindPtr + (v as usize), 3);
          if (load<u8>(varKindPtr + (baseIdx as usize)) != 0) {
            store<u8>(varKindPtr + (baseIdx as usize), 2);
          }
        }
      }
    }
  }

  let activeVarCount: u32 = 0;
  for (let v: u32 = 0; v < varCount; v++) {
    let vk = load<u8>(varKindPtr + (v as usize));
    if (vk == 1 || vk == 2) {
      activeVarCount++;
    } else if (vk == 0 && !dae.isVarRemoved(v)) {
      let maskVal: u8 = varMaskPtr != 0 ? load<u8>(varMaskPtr + (v as usize)) : 0;
      let variability = vData.get(v * VAR_STRIDE + VAR_VARIABILITY);
      if (maskVal != 3 && variability != Variability.Parameter && variability != Variability.Constant) {
        activeVarCount++;
      }
    }
  }

  let stackCap: u32 = 1024;
  let exprStackPtr = heap.alloc((stackCap as usize) << 2);
  let activeEqCount: u32 = 0;
  let hasStateConstraints = false;
  let exprCount = dae.exprCount;

  for (let i: u32 = 0; i < eqCount; i++) {
    if (dae.isEqRemoved(i) || dae.isEqInitial(i)) continue;
    let eqOffset = i * EQ_STRIDE;
    if (dae.getEqData().get(eqOffset + EQ_KIND) != EqKind.Simple) continue;
    let lhs = dae.getEqData().get(eqOffset + EQ_LHS) as u32;
    let rhs = dae.getEqData().get(eqOffset + EQ_RHS) as u32;
    if (lhs == rhs) continue;
    if (
      lhs < exprCount &&
      rhs < exprCount &&
      dae.getExprKind(lhs) == ExprKind.Name &&
      dae.getExprKind(rhs) == ExprKind.Name &&
      dae.getExprData1(lhs) == dae.getExprData1(rhs)
    ) {
      continue;
    }
    activeEqCount++;

    if (hasStateConstraints) continue;

    let stackTop: u32 = 0;
    if (rhs < exprCount) {
      store<u32>(exprStackPtr + ((stackTop++) << 2), rhs);
    }
    if (lhs < exprCount) {
      store<u32>(exprStackPtr + ((stackTop++) << 2), lhs);
    }

    let hasDerOp = false;
    let hasState = false;
    let hasAlgebraic = false;

    while (stackTop > 0) {
      let exprId = load<u32>(exprStackPtr + ((--stackTop) << 2));
      if (exprId >= exprCount) continue;

      let kind = dae.getExprKind(exprId);
      if (kind == ExprKind.Der) {
        hasDerOp = true;
        break;
      }
      if (kind == ExprKind.Name) {
        let nameId = dae.getExprData1(exprId);
        let vIdx = dae.lookupVariableByName(nameId);
        if (vIdx >= 0 && (vIdx as u32) < varCount) {
          let vk = load<u8>(varKindPtr + (vIdx as usize));
          if (vk == 2) {
            hasState = true;
          } else if (vk == 1 || vk == 3) {
            hasAlgebraic = true;
            break;
          }
        }
        continue;
      }
      if (
        kind == ExprKind.IntLiteral ||
        kind == ExprKind.RealLiteral ||
        kind == ExprKind.BoolLiteral ||
        kind == ExprKind.StringLiteral ||
        kind == ExprKind.EnumLiteral ||
        kind == ExprKind.Colon
      ) {
        continue;
      }

      // Ensure stack capacity for children
      if (stackTop + 16 >= stackCap) {
        let nextCap = stackCap * 2;
        let nextPtr = heap.alloc((nextCap as usize) << 2);
        memory.copy(nextPtr, exprStackPtr, (stackTop as usize) << 2);
        heap.free(exprStackPtr);
        exprStackPtr = nextPtr;
        stackCap = nextCap;
      }

      if (kind == ExprKind.Binary) {
        let op = dae.getExprData1(exprId);
        let l = dae.getExprLeft(exprId);
        let r = dae.getExprRight(exprId);
        if ((op == BinOp.Mul || op == BinOp.ElemMul) && (isPantStructuralZero(dae, l) || isPantStructuralZero(dae, r))) {
          continue;
        }
        if (r < exprCount) store<u32>(exprStackPtr + ((stackTop++) << 2), r);
        if (l < exprCount) store<u32>(exprStackPtr + ((stackTop++) << 2), l);
        continue;
      }
      if (kind == ExprKind.Unary || kind == ExprKind.Negate) {
        let l = dae.getExprLeft(exprId);
        let inner = l < exprCount ? l : dae.getExprData1(exprId);
        if (inner < exprCount) store<u32>(exprStackPtr + ((stackTop++) << 2), inner);
        continue;
      }
      if (kind == ExprKind.Pre) {
        let inner = dae.getExprData1(exprId);
        if (inner < exprCount) store<u32>(exprStackPtr + ((stackTop++) << 2), inner);
        continue;
      }
      if (kind == ExprKind.IfElse || kind == ExprKind.Range) {
        let d1 = dae.getExprData1(exprId);
        let l = dae.getExprLeft(exprId);
        let r = dae.getExprRight(exprId);
        if (r < exprCount) store<u32>(exprStackPtr + ((stackTop++) << 2), r);
        if (l < exprCount) store<u32>(exprStackPtr + ((stackTop++) << 2), l);
        if (d1 < exprCount) store<u32>(exprStackPtr + ((stackTop++) << 2), d1);
        continue;
      }
      if (kind == ExprKind.Call || kind == ExprKind.Subscript || kind == ExprKind.ArrayCtor || kind == ExprKind.Tuple) {
        let rightVal = dae.getExprRight(exprId);
        let data1Val = dae.getExprData1(exprId);
        let count: u32 =
          kind == ExprKind.Call
            ? rightVal
            : kind == ExprKind.Subscript
              ? max<u32>(1, rightVal)
              : data1Val;
        let first = dae.getExprLeft(exprId);
        if (stackTop + count + 2 >= stackCap) {
          let nextCap = max<u32>(stackCap * 2, stackTop + count + 16);
          let nextPtr = heap.alloc((nextCap as usize) << 2);
          memory.copy(nextPtr, exprStackPtr, (stackTop as usize) << 2);
          heap.free(exprStackPtr);
          exprStackPtr = nextPtr;
          stackCap = nextCap;
        }
        for (let j: i32 = (count as i32) - 1; j >= 0; j--) {
          let slotIdx = exprId + (j as u32);
          let argExpr: u32 =
            j == 0
              ? first
              : slotIdx < exprCount && dae.getExprKind(slotIdx) == ExprKind.Tuple
                ? dae.getExprLeft(slotIdx)
                : first + (j as u32);
          if (argExpr < exprCount) store<u32>(exprStackPtr + ((stackTop++) << 2), argExpr);
        }
        if (kind == ExprKind.Subscript && data1Val < exprCount) {
          store<u32>(exprStackPtr + ((stackTop++) << 2), data1Val);
        }
        continue;
      }
    }

    if (!hasDerOp && hasState && !hasAlgebraic) {
      hasStateConstraints = true;
      break;
    }
  }

  heap.free(exprStackPtr);
  heap.free(varKindPtr);

  if (activeEqCount == 0 || activeVarCount == 0) return 1;
  if (!hasStateConstraints && (activeEqCount > 200 || activeVarCount > 200)) {
    return 1;
  }
  return 0;
}





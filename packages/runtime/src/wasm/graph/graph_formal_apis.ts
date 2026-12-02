// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import {
  initOctagonDBM,
  setOctagonBound,
  closeOctagonDBM,
  assumeOctagonDiff,
  checkOctagonDiff,
  assumeOctagonInterval,
  checkOctagonInterval,
  getOctagonUpperBound,
  getOctagonLowerBound,
  hasNegativeCycle,
  resetOctagonDBM,
  widenOctagonDBM,
  narrowOctagonDBM,
} from "../octagon";
import {
  initSATArena,
  satAddClause,
  solveDPLL,
  satGetModelValue,
  registerLraConstraint,
  checkTheoryLRA,
} from "../sat";

/**
 * WebAssembly bridge API for the Octagon Difference Bound Matrix (DBM) relational abstract domain.
 * Supports $O(N^3)$ Floyd-Warshall strong closure, interval/difference assumptions, widening, and narrowing.
 */
export class OctagonAPI {
  /** Initializes the Octagon DBM for `numVars` program variables ($2N \times 2N$ signed matrix). */
  @inline init(numVars: u32): void {
    initOctagonDBM(numVars);
  }
  /** Sets the raw DBM entry $m_{i,j} \le \text{bound}$ between signed variable indices $i$ and $j$. */
  @inline setBound(i: u32, j: u32, bound: i32): void {
    setOctagonBound(i, j, bound);
  }
  /** Computes the strong closure of the Octagon DBM to propagate transitive difference bounds. */
  @inline close(): void {
    closeOctagonDBM();
  }
  /** Asserts the difference constraint $v_1 - v_2 \le \text{maxDiff}$ into the Octagon domain. */
  @inline assumeDiff(var1: u32, var2: u32, maxDiff: i32): void {
    assumeOctagonDiff(var1, var2, maxDiff);
  }
  /** Checks whether $v_1 - v_2 \le \text{limit}$ is entailed by the closed Octagon DBM. */
  @inline checkDiff(var1: u32, var2: u32, limit: i32): boolean {
    return checkOctagonDiff(var1, var2, limit);
  }
  /** Constrains variable `varIdx` to the interval $[\text{lower}, \text{upper}]$. */
  @inline assumeInterval(varIdx: u32, lower: i32, upper: i32): void {
    assumeOctagonInterval(varIdx, lower, upper);
  }
  /** Checks whether variable `varIdx` is guaranteed to lie within $[\text{lower}, \text{upper}]$. */
  @inline checkInterval(varIdx: u32, lower: i32, upper: i32): boolean {
    return checkOctagonInterval(varIdx, lower, upper);
  }
  /** Returns the current upper bound of `varIdx` from its unary diagonal DBM entry. */
  @inline getUpperBound(varIdx: u32): i32 {
    return getOctagonUpperBound(varIdx);
  }
  /** Returns the current lower bound of `varIdx` from its unary diagonal DBM entry. */
  @inline getLowerBound(varIdx: u32): i32 {
    return getOctagonLowerBound(varIdx);
  }
  /** Returns `true` if a negative cycle exists on the main diagonal (indicating an inconsistent/bottom state). */
  @inline hasNegativeCycle(): boolean {
    return hasNegativeCycle();
  }
  /** Resets all Octagon DBM entries to $+\infty$ (unconstrained top state). */
  @inline reset(): void {
    resetOctagonDBM();
  }
  /** Applies the standard Octagon widening operator against `prevDBM` to accelerate loop fixpoint convergence. */
  @inline widen(prevDBM: u32): void {
    widenOctagonDBM(prevDBM);
  }
  /** Applies the Octagon narrowing operator against `prevDBM` to refine over-approximated loop invariants. */
  @inline narrow(prevDBM: u32): void {
    narrowOctagonDBM(prevDBM);
  }
}

/**
 * WebAssembly bridge API for the in-arena DPLL(T) SAT and Linear Real Arithmetic (LRA) solver.
 */
export class SatAPI {
  /** Initializes the SAT solver arena at `startOffset` in linear memory. */
  @inline init(startOffset: u32): void {
    initSATArena(startOffset);
  }
  /** Appends a disjunction clause of `len` signed literals from `clausePtr`; returns `false` on immediate conflict. */
  @inline addClause(clausePtr: u32, len: u32): boolean {
    return satAddClause(clausePtr, len);
  }
  /** Runs the DPLL boolean satisfiability search, returning `true` if SAT and `false` if UNSAT. */
  @inline solve(): boolean {
    return solveDPLL();
  }
  /** Retrieves the assigned truth value (`0` = false, `1` = true, `2` = unassigned) for variable `varIdx`. */
  @inline getModelValue(varIdx: u32): u8 {
    return satGetModelValue(varIdx);
  }
  /** Registers a Linear Real Arithmetic half-space constraint associated with boolean indicator `satVar`. */
  @inline registerLraConstraint(satVar: u32, coeffsPtr: u32, limit: f64, isUpper: u8): void {
    registerLraConstraint(satVar, coeffsPtr, limit, isUpper);
  }
  /** Checks joint feasibility of active LRA constraints under the current boolean assignment. */
  @inline checkLRA(): u32 {
    return checkTheoryLRA();
  }
}


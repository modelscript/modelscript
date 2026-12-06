// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/formal — Affine Loop-Carried Dependence Analyzer.
 *
 * Combines GCD (Congruence) and Banerjee / Interval Bounds tests on affine array
 * subscripts `c1 * i + d1` vs `c2 * j + d2` over loop iteration bounds `[L, U]`
 * to prove parallel loops (`DO CONCURRENT`, OpenMP `PARALLEL DO`) race-free or
 * emit a concrete loop-carried dependence witness `(i, j)`.
 */

import type { NumericalInterval } from "@modelscript/runtime";
import { CongruenceValue } from "./congruence_domain.js";

export interface AffineSubscript {
  readonly coeff: number;
  readonly offset: number;
  readonly loopVar: string;
}

export type AffineDependenceResult =
  | {
      readonly dependent: false;
      readonly reason: "gcd_disjoint" | "bounds_disjoint" | "loop_independent" | "empty_loop";
    }
  | {
      readonly dependent: true;
      readonly kind: "loop_carried";
      readonly witness?: { readonly i: number; readonly j: number } | undefined;
    };

function gcdInt(a: number, b: number): number {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

/**
 * Tests whether `write` at iteration `i` and `readOrWrite` at iteration `j`
 * (with `i, j ∈ loopBounds` and `i != j`) can access the same element:
 *   c1 * i + d1 == c2 * j + d2   <=>   c1 * i - c2 * j == d2 - d1
 */
export function analyzeAffineDependence(
  write: AffineSubscript,
  readOrWrite: AffineSubscript,
  loopBounds: NumericalInterval,
): AffineDependenceResult {
  if (loopBounds.isBottom()) {
    return { dependent: false, reason: "empty_loop" };
  }

  const c1 = Math.trunc(write.coeff);
  const d1 = Math.trunc(write.offset);
  const c2 = Math.trunc(readOrWrite.coeff);
  const d2 = Math.trunc(readOrWrite.offset);
  const rhs = d2 - d1;

  // Empty loop check when finite
  if (Number.isFinite(loopBounds.low) && Number.isFinite(loopBounds.high)) {
    const l = Math.ceil(loopBounds.low);
    const u = Math.floor(loopBounds.high);
    if (l > u) {
      return { dependent: false, reason: "empty_loop" };
    }
    // Single iteration cannot have a loop-carried (i != j) dependence
    if (l === u) {
      return { dependent: false, reason: "loop_independent" };
    }
  }

  // Exact loop-independent self-access: A(c*i + d) vs A(c*j + d) with c != 0 implies i == j
  if (c1 === c2 && d1 === d2 && c1 !== 0) {
    return { dependent: false, reason: "loop_independent" };
  }

  // Constant subscript (c1 == 0 && c2 == 0): race iff d1 == d2 across >= 2 iterations
  if (c1 === 0 && c2 === 0) {
    if (d1 !== d2) {
      return { dependent: false, reason: "gcd_disjoint" };
    }
    const l = Number.isFinite(loopBounds.low) ? Math.ceil(loopBounds.low) : 1;
    const u = Number.isFinite(loopBounds.high) ? Math.floor(loopBounds.high) : l + 1;
    return {
      dependent: true,
      kind: "loop_carried",
      witness: u > l ? { i: l, j: l + 1 } : undefined,
    };
  }

  // 1. GCD / Congruence test: gcd(c1, c2) must divide (d2 - d1)
  const g = gcdInt(c1, c2);
  if (g > 0) {
    const congW = CongruenceValue.from(Math.abs(c1), d1);
    const congR = CongruenceValue.from(Math.abs(c2), d2);
    if (congW.meet(congR).isBottom() || rhs % g !== 0) {
      return { dependent: false, reason: "gcd_disjoint" };
    }
  }

  // 2. Banerjee / Interval Bounds test over [L, U]
  if (Number.isFinite(loopBounds.low) && Number.isFinite(loopBounds.high)) {
    const L = Math.ceil(loopBounds.low);
    const U = Math.floor(loopBounds.high);

    const minC1 = c1 >= 0 ? c1 * L : c1 * U;
    const maxC1 = c1 >= 0 ? c1 * U : c1 * L;
    const minNegC2 = -c2 >= 0 ? -c2 * L : -c2 * U;
    const maxNegC2 = -c2 >= 0 ? -c2 * U : -c2 * L;

    const minDiff = minC1 + minNegC2;
    const maxDiff = maxC1 + maxNegC2;

    if (rhs < minDiff || rhs > maxDiff) {
      return { dependent: false, reason: "bounds_disjoint" };
    }

    // Small bounded witness search (i != j) to rule out integer-grid misses & provide counterexample
    const span = U - L;
    if (span <= 256) {
      let witness: { i: number; j: number } | undefined;
      for (let i = L; i <= U; i++) {
        const val = c1 * i + d1;
        if (c2 === 0) {
          if (val === d2) {
            const j = i === L ? L + 1 : L;
            witness = { i, j };
            break;
          }
        } else {
          const num = val - d2;
          if (num % c2 === 0) {
            const j = num / c2;
            if (j >= L && j <= U && j !== i) {
              witness = { i, j };
              break;
            }
          }
        }
      }
      if (!witness) {
        return { dependent: false, reason: "bounds_disjoint" };
      }
      return { dependent: true, kind: "loop_carried", witness };
    }
  }

  return { dependent: true, kind: "loop_carried" };
}

export interface MultiDimAffineTerm {
  readonly coeff: number;
  readonly loopVar: string;
}

export interface MultiDimAffineExpr {
  readonly terms: readonly MultiDimAffineTerm[];
  readonly offset: number;
}

export type MultiDimAffineSubscript = readonly MultiDimAffineExpr[];

export type MultiDimAffineDependenceResult =
  | {
      readonly dependent: false;
      readonly reason: "gcd_disjoint" | "bounds_disjoint" | "loop_independent" | "empty_loop";
      readonly disjointDimension?: number | undefined;
    }
  | {
      readonly dependent: true;
      readonly kind: "loop_carried";
      readonly witness?: Readonly<Record<string, { readonly i: number; readonly j: number }>> | undefined;
    };

function getLoopBound(
  bounds: ReadonlyMap<string, NumericalInterval> | Readonly<Record<string, NumericalInterval>>,
  loopVar: string,
): NumericalInterval | undefined {
  if (bounds instanceof Map) {
    return bounds.get(loopVar) ?? bounds.get(loopVar.toLowerCase()) ?? bounds.get(loopVar.toUpperCase());
  }
  const rec = bounds as Readonly<Record<string, NumericalInterval>>;
  return rec[loopVar] ?? rec[loopVar.toLowerCase()] ?? rec[loopVar.toUpperCase()];
}

function exprCoeffForVar(expr: MultiDimAffineExpr, loopVar: string): number {
  const lower = loopVar.toLowerCase();
  let sum = 0;
  for (const t of expr.terms) {
    if (t.loopVar.toLowerCase() === lower) {
      sum += Math.trunc(t.coeff);
    }
  }
  return sum;
}

function evalExprRange(
  expr: MultiDimAffineExpr,
  bounds: ReadonlyMap<string, NumericalInterval> | Readonly<Record<string, NumericalInterval>>,
): { min: number; max: number; bounded: boolean } {
  let min = Math.trunc(expr.offset);
  let max = min;
  let bounded = true;
  for (const t of expr.terms) {
    const c = Math.trunc(t.coeff);
    if (c === 0) continue;
    const iv = getLoopBound(bounds, t.loopVar);
    if (!iv || iv.isBottom() || !Number.isFinite(iv.low) || !Number.isFinite(iv.high)) {
      bounded = false;
      return { min: -Infinity, max: Infinity, bounded };
    }
    const l = Math.ceil(iv.low);
    const u = Math.floor(iv.high);
    if (l > u) {
      return { min: Infinity, max: -Infinity, bounded: true };
    }
    if (c >= 0) {
      min += c * l;
      max += c * u;
    } else {
      min += c * u;
      max += c * l;
    }
  }
  return { min, max, bounded };
}

/**
 * Separable multi-dimensional / nested-loop affine dependence test.
 * Checks each array dimension independently via GCD + Banerjee interval bounds;
 * if any dimension is provably disjoint, the multi-D array access has no dependence.
 */
export function analyzeMultiDimAffineDependence(
  write: MultiDimAffineSubscript,
  readOrWrite: MultiDimAffineSubscript,
  loopBoundsByVar: ReadonlyMap<string, NumericalInterval> | Readonly<Record<string, NumericalInterval>>,
): MultiDimAffineDependenceResult {
  const dims = Math.min(write.length, readOrWrite.length);
  if (dims === 0) {
    return { dependent: true, kind: "loop_carried" };
  }

  let allSingleVarLoopIndependent = true;
  const witness: Record<string, { i: number; j: number }> = {};

  for (let d = 0; d < dims; d++) {
    const wExpr = write[d]!;
    const rExpr = readOrWrite[d]!;

    // Collect distinct loop variables in this dimension
    const varNames = new Set<string>();
    for (const t of wExpr.terms) {
      if (Math.trunc(t.coeff) !== 0) varNames.add(t.loopVar.toLowerCase());
    }
    for (const t of rExpr.terms) {
      if (Math.trunc(t.coeff) !== 0) varNames.add(t.loopVar.toLowerCase());
    }

    if (varNames.size === 0) {
      // ZIV dimension: constant offsets
      if (Math.trunc(wExpr.offset) !== Math.trunc(rExpr.offset)) {
        return { dependent: false, reason: "gcd_disjoint", disjointDimension: d };
      }
      continue;
    }

    if (varNames.size === 1) {
      // SIV dimension: delegate to exact 1D GCD + Banerjee test
      const loopVar = [...varNames][0]!;
      const bounds = getLoopBound(loopBoundsByVar, loopVar);
      if (!bounds) {
        allSingleVarLoopIndependent = false;
        continue;
      }
      if (bounds.isBottom()) {
        return { dependent: false, reason: "empty_loop", disjointDimension: d };
      }
      if (
        Number.isFinite(bounds.low) &&
        Number.isFinite(bounds.high) &&
        Math.ceil(bounds.low) > Math.floor(bounds.high)
      ) {
        return { dependent: false, reason: "empty_loop", disjointDimension: d };
      }

      const c1 = exprCoeffForVar(wExpr, loopVar);
      const c2 = exprCoeffForVar(rExpr, loopVar);
      const d1 = Math.trunc(wExpr.offset);
      const d2 = Math.trunc(rExpr.offset);

      // Exact same SIV subscript A(..., c*i+d, ...) forces i_write == i_read
      if (c1 === c2 && d1 === d2 && c1 !== 0) {
        const l = Number.isFinite(bounds.low) ? Math.ceil(bounds.low) : 1;
        witness[loopVar] = { i: l, j: l };
        continue;
      }

      allSingleVarLoopIndependent = false;
      const res = analyzeAffineDependence(
        { coeff: c1, offset: d1, loopVar },
        { coeff: c2, offset: d2, loopVar },
        bounds,
      );
      if (!res.dependent) {
        return { dependent: false, reason: res.reason, disjointDimension: d };
      }
      if (res.witness) {
        witness[loopVar] = res.witness;
      }
      continue;
    }

    // MIV dimension: GCD across all term coefficients + interval bounds overlap check
    allSingleVarLoopIndependent = false;
    let g = 0;
    for (const t of wExpr.terms) g = gcdInt(g, t.coeff);
    for (const t of rExpr.terms) g = gcdInt(g, t.coeff);
    const diffOffset = Math.trunc(rExpr.offset) - Math.trunc(wExpr.offset);
    if (g > 0 && diffOffset % g !== 0) {
      return { dependent: false, reason: "gcd_disjoint", disjointDimension: d };
    }

    const wRange = evalExprRange(wExpr, loopBoundsByVar);
    const rRange = evalExprRange(rExpr, loopBoundsByVar);
    if (wRange.bounded && rRange.bounded) {
      if (wRange.min > wRange.max || rRange.min > rRange.max) {
        return { dependent: false, reason: "empty_loop", disjointDimension: d };
      }
      if (wRange.max < rRange.min || rRange.max < wRange.min) {
        return { dependent: false, reason: "bounds_disjoint", disjointDimension: d };
      }
    }
  }

  if (allSingleVarLoopIndependent) {
    return { dependent: false, reason: "loop_independent" };
  }

  return {
    dependent: true,
    kind: "loop_carried",
    ...(Object.keys(witness).length > 0 ? { witness } : {}),
  };
}

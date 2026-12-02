// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Constrained Polynomial Zonotopes (CPZ) & Hybrid Guard-Splitting Reachability.
 *
 * Combines Sparse Polynomial Zonotopes (`<c, G, GI, E>`) with linear and polynomial factor
 * constraints (`A * α <= b`, `C * α == d`, `p_i(α) <= 0`, `q_j(α) == 0`) over `α ∈ [-1, 1]^p`:
 *
 *   CPZ = { c + Σ_i G_{:,i} α^{E_{:,i}} + Σ_j GI_{:,j} β_j |
 *           α ∈ [-1, 1]^p, β ∈ [-1, 1]^q, A α <= b, C α == d, p_i(α) <= 0, q_j(α) == 0 }
 *
 * Bridges directly to {@link ConstrainedZonotope} for exact LP-based halfspace/hyperplane
 * slicing, factor-bound tightening (`shrinkWrap`), and branch-and-prune domain splitting
 * (`intersectGuardWithDomainSplitting`) across nonlinear hybrid guards.
 */

import type { HybridAutomaton, HybridMode } from "./hybrid_flowpipe.js";
import { PolynomialZonotope } from "./polynomial_zonotope.js";
import { ConstrainedZonotope } from "./wasm_constrained_zonotope.js";
import { Interval } from "./wasm_interval.js";
import {
  addInterval,
  mulInterval,
  scaleInterval,
  TaylorModel,
  TaylorModelFlowpipeSolver,
} from "./wasm_taylor_model.js";
import { computeMatrixExponential } from "./wasm_zonotope_reach.js";

const ZERO_TOL = 1e-15;
const FEAS_TOL = 1e-10;

function padExp(e: Int32Array, numFactors: number): Int32Array {
  if (e.length === numFactors) return new Int32Array(e);
  const out = new Int32Array(numFactors);
  out.set(e.subarray(0, Math.min(e.length, numFactors)));
  return out;
}

function padRow(row: number[], numCols: number): number[] {
  if (row.length === numCols) return [...row];
  const out = new Array<number>(numCols).fill(0);
  for (let i = 0; i < Math.min(row.length, numCols); i++) {
    out[i] = row[i] ?? 0;
  }
  return out;
}

function isAllEven(e: Int32Array): boolean {
  for (let k = 0; k < e.length; k++) {
    if ((e[k]! & 1) === 1) return false;
  }
  return true;
}

function linearFactorIndex(e: Int32Array): number {
  let found = -1;
  for (let k = 0; k < e.length; k++) {
    const exp = e[k]!;
    if (exp === 0) continue;
    if (exp !== 1 || found !== -1) return -1;
    found = k;
  }
  return found;
}

function isZeroExp(e: Int32Array): boolean {
  for (let k = 0; k < e.length; k++) {
    if (e[k]! !== 0) return false;
  }
  return true;
}

function hullIntervals(a: Interval[], b: Interval[]): Interval[] {
  const n = Math.min(a.length, b.length);
  const out: Interval[] = new Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = new Interval(Math.min(a[i]!.lo, b[i]!.lo), Math.max(a[i]!.hi, b[i]!.hi));
  }
  return out;
}

function intersectIntervals(a: Interval[], b: Interval[]): Interval[] {
  const n = Math.min(a.length, b.length);
  const out: Interval[] = new Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = new Interval(Math.max(a[i]!.lo, b[i]!.lo), Math.min(a[i]!.hi, b[i]!.hi));
  }
  return out;
}

function binomialCoeff(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  if (k === 0 || k === n) return 1;
  let res = 1;
  const kk = Math.min(k, n - k);
  for (let i = 1; i <= kk; i++) {
    res = (res * (n - kk + i)) / i;
  }
  return res;
}

/**
 * Exact polynomial substitution `α_k = mid + rad * α'_k` for a PolynomialZonotope.
 */
function reparameterizePZFactor(
  pz: PolynomialZonotope,
  factorIdx: number,
  mid: number,
  rad: number,
): PolynomialZonotope {
  const n = pz.dim;
  const p = pz.numFactors;
  if (factorIdx < 0 || factorIdx >= p || (Math.abs(mid) <= ZERO_TOL && Math.abs(rad - 1) <= ZERO_TOL)) {
    return new PolynomialZonotope(
      new Float64Array(pz.c),
      pz.G.map((g) => new Float64Array(g)),
      pz.GI.map((g) => new Float64Array(g)),
      pz.E.map((e) => padExp(e, p)),
      p,
    );
  }

  const newC = new Float64Array(pz.c);
  const monoMap = new Map<string, { g: Float64Array; e: Int32Array }>();

  const addMonomial = (gVec: Float64Array, expVec: Int32Array): void => {
    if (isZeroExp(expVec)) {
      for (let d = 0; d < n; d++) newC[d] = newC[d]! + gVec[d]!;
      return;
    }
    const key = expVec.join(",");
    const existing = monoMap.get(key);
    if (existing) {
      for (let d = 0; d < n; d++) existing.g[d] = existing.g[d]! + gVec[d]!;
    } else {
      monoMap.set(key, { g: new Float64Array(gVec), e: new Int32Array(expVec) });
    }
  };

  for (let idx = 0; idx < pz.G.length; idx++) {
    const g = pz.G[idx]!;
    const e = padExp(pz.E[idx]!, p);
    const deg = e[factorIdx]!;
    if (deg === 0) {
      addMonomial(g, e);
      continue;
    }
    // Expand (mid + rad * α'_k)^deg = Σ_{t=0..deg} C(deg, t) * mid^{deg-t} * rad^t * (α'_k)^t
    for (let t = 0; t <= deg; t++) {
      const mPow = deg - t === 0 ? 1 : Math.pow(mid, deg - t);
      const rPow = t === 0 ? 1 : Math.pow(rad, t);
      const coeff = binomialCoeff(deg, t) * mPow * rPow;
      if (Math.abs(coeff) <= 1e-16) continue;
      const scaledG = new Float64Array(n);
      let norm = 0;
      for (let d = 0; d < n; d++) {
        const val = coeff * g[d]!;
        scaledG[d] = val;
        norm += Math.abs(val);
      }
      if (norm <= ZERO_TOL) continue;
      const newE = new Int32Array(e);
      newE[factorIdx] = t;
      addMonomial(scaledG, newE);
    }
  }

  const newG: Float64Array[] = [];
  const newE: Int32Array[] = [];
  for (const { g, e } of monoMap.values()) {
    let norm = 0;
    for (let d = 0; d < n; d++) norm += Math.abs(g[d]!);
    if (norm > ZERO_TOL) {
      newG.push(g);
      newE.push(e);
    }
  }

  return new PolynomialZonotope(
    newC,
    newG,
    pz.GI.map((g) => new Float64Array(g)),
    newE,
    p,
  );
}

/**
 * Shared linear constraint substitution `α_k = mid + rad * α'_k` for `rows * α <= rhs` or `== rhs`.
 */
function reparameterizeLinearRows(
  rows: number[][],
  rhs: number[],
  factorIdx: number,
  mid: number,
  rad: number,
  numFactors: number,
): { rows: number[][]; rhs: number[] } {
  const newRows: number[][] = [];
  const newRhs: number[] = [];
  for (let r = 0; r < rows.length; r++) {
    const row = padRow(rows[r]!, numFactors);
    const coeff = row[factorIdx] ?? 0;
    row[factorIdx] = coeff * rad;
    newRows.push(row);
    newRhs.push((rhs[r] ?? 0) - coeff * mid);
  }
  return { rows: newRows, rhs: newRhs };
}

/**
 * Decomposes a scalar (1D) PolynomialZonotope `p(α, β) = c0 + w^T α + nl(α, β)`
 * and computes a sound interval enclosure `[nlLo, nlHi]` of the nonlinear + independent part.
 */
function decomposeScalarPZ(
  scalarPz: PolynomialZonotope,
  numFactors: number,
): {
  c0: number;
  linear: number[];
  nlLo: number;
  nlHi: number;
  isPureLinear: boolean;
} {
  let c0 = scalarPz.c[0] ?? 0;
  const linear = new Array<number>(numFactors).fill(0);
  let nlLo = 0;
  let nlHi = 0;
  let hasNonlinear = false;

  for (let i = 0; i < scalarPz.G.length; i++) {
    const coeff = scalarPz.G[i]![0] ?? 0;
    if (Math.abs(coeff) <= ZERO_TOL) continue;
    const e = scalarPz.E[i]!;
    if (isZeroExp(e)) {
      c0 += coeff;
      continue;
    }
    const linIdx = linearFactorIndex(e);
    if (linIdx >= 0 && linIdx < numFactors) {
      linear[linIdx] = linear[linIdx]! + coeff;
    } else {
      hasNonlinear = true;
      if (isAllEven(e)) {
        if (coeff >= 0) nlHi += coeff;
        else nlLo += coeff;
      } else {
        const ac = Math.abs(coeff);
        nlLo -= ac;
        nlHi += ac;
      }
    }
  }

  for (const gi of scalarPz.GI) {
    const ac = Math.abs(gi[0] ?? 0);
    if (ac > ZERO_TOL) {
      hasNonlinear = true;
      nlLo -= ac;
      nlHi += ac;
    }
  }

  return {
    c0,
    linear,
    nlLo,
    nlHi,
    isPureLinear: !hasNonlinear,
  };
}

function dot(a: ReadonlyArray<number>, b: Float64Array | ReadonlyArray<number>): number {
  const n = Math.min(a.length, b.length);
  let s = 0;
  for (let i = 0; i < n; i++) s += (a[i] ?? 0) * (b[i] ?? 0);
  return s;
}

function projectScalarPZ(pz: PolynomialZonotope, normal: number[], minusGamma: number): PolynomialZonotope {
  const cVal = dot(normal, pz.c) + minusGamma;
  const newG: Float64Array[] = [];
  const newE: Int32Array[] = [];
  for (let i = 0; i < pz.G.length; i++) {
    const v = dot(normal, pz.G[i]!);
    if (Math.abs(v) > ZERO_TOL) {
      newG.push(new Float64Array([v]));
      newE.push(new Int32Array(pz.E[i]!));
    }
  }
  const newGI: Float64Array[] = [];
  for (const gi of pz.GI) {
    const v = dot(normal, gi);
    if (Math.abs(v) > ZERO_TOL) {
      newGI.push(new Float64Array([v]));
    }
  }
  return new PolynomialZonotope(new Float64Array([cVal]), newG, newGI, newE, pz.numFactors);
}

/**
 * Evaluates a TaylorModel's polynomial terms after substituting `v_0 = timeVal` (if `hasTimeVar`)
 * and `v_{j+off} = halfWidths[j] * α_j` (`α_j ∈ [-1, 1]`), returning a PolynomialZonotope.
 */
function taylorModelsToPZ(tms: TaylorModel[], halfWidths: number[], timeVal: number | null): PolynomialZonotope {
  const outDim = tms.length;
  const nFactors = halfWidths.length;
  const varOffset = timeVal !== null ? 1 : 0;

  const newC = new Float64Array(outDim);
  const monoMap = new Map<string, { g: Float64Array; e: Int32Array }>();
  const giList: Float64Array[] = [];

  for (let d = 0; d < outDim; d++) {
    const tm = tms[d]!;
    const rem = tm.remainder;
    const remMid = 0.5 * (rem.lo + rem.hi);
    const remRad = 0.5 * (rem.hi - rem.lo);
    newC[d] = newC[d]! + remMid;
    if (remRad > ZERO_TOL) {
      const gi = new Float64Array(outDim);
      gi[d] = remRad;
      giList.push(gi);
    }

    const M = tm.basis.totalMonomials;
    for (let mIdx = 0; mIdx < M; mIdx++) {
      const coeff = tm.coeffs[mIdx]!;
      if (Math.abs(coeff) <= ZERO_TOL) continue;
      const exps = tm.basis.exponents[mIdx]!;

      let scale = coeff;
      if (timeVal !== null) {
        const tExp = exps[0] ?? 0;
        if (tExp > 0) scale *= Math.pow(timeVal, tExp);
      }

      const factorExp = new Int32Array(nFactors);
      let allZero = true;
      for (let j = 0; j < nFactors; j++) {
        const e = exps[j + varOffset] ?? 0;
        factorExp[j] = e;
        if (e > 0) {
          allZero = false;
          scale *= Math.pow(halfWidths[j]!, e);
        }
      }

      if (Math.abs(scale) <= ZERO_TOL) continue;
      if (allZero) {
        newC[d] = newC[d]! + scale;
      } else {
        const key = factorExp.join(",");
        const existing = monoMap.get(key);
        if (existing) {
          existing.g[d] = existing.g[d]! + scale;
        } else {
          const g = new Float64Array(outDim);
          g[d] = scale;
          monoMap.set(key, { g, e: factorExp });
        }
      }
    }
  }

  const newG: Float64Array[] = [];
  const newE: Int32Array[] = [];
  for (const { g, e } of monoMap.values()) {
    let norm = 0;
    for (let d = 0; d < outDim; d++) norm += Math.abs(g[d]!);
    if (norm > ZERO_TOL) {
      newG.push(g);
      newE.push(e);
    }
  }

  return new PolynomialZonotope(newC, newG, giList, newE, nFactors);
}

function addScalarPZ(a: PolynomialZonotope, b: PolynomialZonotope): PolynomialZonotope {
  const p = Math.max(a.numFactors, b.numFactors);
  const c = new Float64Array([(a.c[0] ?? 0) + (b.c[0] ?? 0)]);
  const monoMap = new Map<string, { val: number; e: Int32Array }>();
  const addTerms = (pz: PolynomialZonotope): void => {
    for (let i = 0; i < pz.G.length; i++) {
      const v = pz.G[i]![0] ?? 0;
      if (Math.abs(v) <= ZERO_TOL) continue;
      const ep = padExp(pz.E[i]!, p);
      if (isZeroExp(ep)) {
        c[0] = c[0]! + v;
        continue;
      }
      const key = ep.join(",");
      const ex = monoMap.get(key);
      if (ex) ex.val += v;
      else monoMap.set(key, { val: v, e: ep });
    }
  };
  addTerms(a);
  addTerms(b);
  const newG: Float64Array[] = [];
  const newE: Int32Array[] = [];
  for (const { val, e } of monoMap.values()) {
    if (Math.abs(val) > ZERO_TOL) {
      newG.push(new Float64Array([val]));
      newE.push(e);
    }
  }
  return new PolynomialZonotope(
    c,
    newG,
    [...a.GI.map((g) => new Float64Array(g)), ...b.GI.map((g) => new Float64Array(g))],
    newE,
    p,
  );
}

function mulScalarPZ(a: PolynomialZonotope, b: PolynomialZonotope): PolynomialZonotope {
  const p = Math.max(a.numFactors, b.numFactors);
  const termsA = [
    { val: a.c[0] ?? 0, e: new Int32Array(p) },
    ...a.G.map((g, i) => ({ val: g[0] ?? 0, e: padExp(a.E[i]!, p) })),
  ];
  const termsB = [
    { val: b.c[0] ?? 0, e: new Int32Array(p) },
    ...b.G.map((g, i) => ({ val: g[0] ?? 0, e: padExp(b.E[i]!, p) })),
  ];

  let c0 = 0;
  const monoMap = new Map<string, { val: number; e: Int32Array }>();
  for (const ta of termsA) {
    if (Math.abs(ta.val) <= ZERO_TOL) continue;
    for (const tb of termsB) {
      const prod = ta.val * tb.val;
      if (Math.abs(prod) <= ZERO_TOL) continue;
      const sumE = new Int32Array(p);
      let allZero = true;
      for (let k = 0; k < p; k++) {
        const v = ta.e[k]! + tb.e[k]!;
        sumE[k] = v;
        if (v > 0) allZero = false;
      }
      if (allZero) {
        c0 += prod;
      } else {
        const key = sumE.join(",");
        const ex = monoMap.get(key);
        if (ex) ex.val += prod;
        else monoMap.set(key, { val: prod, e: sumE });
      }
    }
  }

  // Sound interval bound for GI cross and self terms
  const depA = new PolynomialZonotope(a.c, a.G, [], a.E, p).toIntervalBox()[0]!;
  const depB = new PolynomialZonotope(b.c, b.G, [], b.E, p).toIntervalBox()[0]!;
  let radA = 0;
  for (const gi of a.GI) radA += Math.abs(gi[0] ?? 0);
  let radB = 0;
  for (const gi of b.GI) radB += Math.abs(gi[0] ?? 0);
  const giIvA = new Interval(-radA, radA);
  const giIvB = new Interval(-radB, radB);
  const rem = addInterval(addInterval(mulInterval(depA, giIvB), mulInterval(depB, giIvA)), mulInterval(giIvA, giIvB));
  c0 += rem.mid;

  const newG: Float64Array[] = [];
  const newE: Int32Array[] = [];
  for (const { val, e } of monoMap.values()) {
    if (Math.abs(val) > ZERO_TOL) {
      newG.push(new Float64Array([val]));
      newE.push(e);
    }
  }
  const newGI: Float64Array[] = [];
  if (0.5 * rem.width > ZERO_TOL) {
    newGI.push(new Float64Array([0.5 * rem.width]));
  }
  return new PolynomialZonotope(new Float64Array([c0]), newG, newGI, newE, p);
}

/**
 * Composes a scalar TaylorModel `g(dx)` (centered at `centerPoint`) with `cpz(α)`
 * so that `g(cpz(α) - centerPoint)` is expressed in `cpz`'s exact factor space `α`.
 */
function composeScalarTMOnCpz(
  tm: TaylorModel,
  cpz: ConstrainedPolynomialZonotope,
  centerPoint: number[],
): PolynomialZonotope {
  const n = cpz.dim;
  const p = cpz.numFactors;

  // Build shifted scalar PZ for each dx_j = cpz_j - centerPoint[j]
  const dxPzs: PolynomialZonotope[] = [];
  for (let j = 0; j < n; j++) {
    const cVal = (cpz.pz.c[j] ?? 0) - (centerPoint[j] ?? 0);
    const gList = cpz.pz.G.map((col) => new Float64Array([col[j] ?? 0]));
    const giList = cpz.pz.GI.map((col) => new Float64Array([col[j] ?? 0]));
    dxPzs.push(
      new PolynomialZonotope(
        new Float64Array([cVal]),
        gList,
        giList,
        cpz.pz.E.map((e) => padExp(e, p)),
        p,
      ),
    );
  }

  let acc = new PolynomialZonotope(new Float64Array([tm.coeffs[0] ?? 0]), [], [], [], p);
  const M = tm.basis.totalMonomials;
  for (let mIdx = 1; mIdx < M; mIdx++) {
    const coeff = tm.coeffs[mIdx]!;
    if (Math.abs(coeff) <= ZERO_TOL) continue;
    const exps = tm.basis.exponents[mIdx]!;
    let term = new PolynomialZonotope(new Float64Array([coeff]), [], [], [], p);
    for (let j = 0; j < n; j++) {
      const deg = exps[j] ?? 0;
      for (let rep = 0; rep < deg; rep++) {
        term = mulScalarPZ(term, dxPzs[j]!);
      }
    }
    acc = addScalarPZ(acc, term);
  }

  const remMid = 0.5 * (tm.remainder.lo + tm.remainder.hi);
  const remRad = 0.5 * (tm.remainder.hi - tm.remainder.lo);
  const finalC = new Float64Array([(acc.c[0] ?? 0) + remMid]);
  const finalGI = [...acc.GI.map((g) => new Float64Array(g))];
  if (remRad > ZERO_TOL) finalGI.push(new Float64Array([remRad]));
  return new PolynomialZonotope(finalC, acc.G, finalGI, acc.E, p);
}

export type CpzGuardSpec =
  | { normal: number[]; threshold: number; operator?: "<=" | "==" | undefined }
  | { poly: PolynomialZonotope; operator?: "<=" | "==" | undefined }
  | { evalCpz: (cpz: ConstrainedPolynomialZonotope) => PolynomialZonotope; operator?: "<=" | "==" | undefined };

export interface CpzSplitOptions {
  /** Maximum split depth along sensitive generators (default: 4). */
  maxSplits?: number | undefined;
  /** Maximum number of retained leaf subdomains (default: 32). */
  maxSubdomains?: number | undefined;
  /** Minimum factor width below which splitting stops (default: 1e-4). */
  minWidth?: number | undefined;
  /** Whether to shrink-wrap each subdomain via CZ LP tightening (default: true). */
  shrinkWrap?: boolean | undefined;
}

export interface CpzGuardIntersectionResult {
  feasible: boolean;
  /** Tightened axis-aligned interval enclosure across all feasible subdomains. */
  enclosure: Interval[];
  /** Retained feasible post-guard CPZ subdomains. */
  subdomains: ConstrainedPolynomialZonotope[];
  /** Merged CPZ enclosing the union of feasible subdomains. */
  cpz: ConstrainedPolynomialZonotope;
  splitCount: number;
  prunedCount: number;
}

/**
 * Constrained Polynomial Zonotope (CPZ):
 *   `{ c + Σ G_i α^{E_i} + Σ GI_j β_j | α ∈ [-1, 1]^p, β ∈ [-1, 1]^q, A α <= b, C α == d, polyInequalities <= 0, polyEqualities == 0 }`
 */
export class ConstrainedPolynomialZonotope {
  public readonly pz: PolynomialZonotope;
  /** Linear inequality constraint matrix `A * α <= b` (`m_i × p`). */
  public readonly A: number[][];
  public readonly b: number[];
  /** Linear equality constraint matrix `C * α == d` (`m_e × p`). */
  public readonly C: number[][];
  public readonly d: number[];
  /** Polynomial inequality constraints `p_k(α, β) <= 0` (each 1D PZ). */
  public readonly polyInequalities: PolynomialZonotope[];
  /** Polynomial equality constraints `q_k(α, β) == 0` (each 1D PZ). */
  public readonly polyEqualities: PolynomialZonotope[];
  /** Optional axis-aligned state bounds from direct coordinate halfspace/hyperplane slices. */
  public readonly stateBounds: Interval[] | undefined;
  private readonly _empty: boolean;

  constructor(
    pz: PolynomialZonotope,
    A: number[][] = [],
    b: number[] = [],
    C: number[][] = [],
    d: number[] = [],
    polyInequalities: PolynomialZonotope[] = [],
    polyEqualities: PolynomialZonotope[] = [],
    empty = false,
    stateBounds?: Interval[],
  ) {
    this.pz = pz;
    const p = pz.numFactors;
    this.A = A.map((row) => padRow(row, p));
    this.b = [...b];
    this.C = C.map((row) => padRow(row, p));
    this.d = [...d];
    this.polyInequalities = polyInequalities;
    this.polyEqualities = polyEqualities;
    this._empty = empty;
    this.stateBounds = stateBounds ? stateBounds.map((iv) => new Interval(iv.lo, iv.hi)) : undefined;
  }

  public get dim(): number {
    return this.pz.dim;
  }

  public get numFactors(): number {
    return this.pz.numFactors;
  }

  public get c(): Float64Array {
    return this.pz.c;
  }

  public get G(): Float64Array[] {
    return this.pz.G;
  }

  public get GI(): Float64Array[] {
    return this.pz.GI;
  }

  public get E(): Int32Array[] {
    return this.pz.E;
  }

  public static fromPolynomialZonotope(pz: PolynomialZonotope): ConstrainedPolynomialZonotope {
    return new ConstrainedPolynomialZonotope(pz);
  }

  public static fromBox(box: Interval[]): ConstrainedPolynomialZonotope {
    return new ConstrainedPolynomialZonotope(PolynomialZonotope.fromBox(box));
  }

  /**
   * Constructs a CPZ from a linear {@link ConstrainedZonotope} (`A_cz ξ = b_cz`, `C_cz ξ <= d_cz`).
   */
  public static fromConstrainedZonotope(cz: ConstrainedZonotope): ConstrainedPolynomialZonotope {
    const p = cz.numGenerators;
    const G: Float64Array[] = [];
    const E: Int32Array[] = [];
    for (let j = 0; j < p; j++) {
      G.push(Float64Array.from(cz.generators[j]!));
      const e = new Int32Array(p);
      e[j] = 1;
      E.push(e);
    }
    const pz = new PolynomialZonotope(Float64Array.from(cz.center), G, [], E, p);
    return new ConstrainedPolynomialZonotope(
      pz,
      cz.C.map((r) => [...r]),
      [...cz.d],
      cz.A.map((r) => [...r]),
      [...cz.b],
    );
  }

  public static empty(dim: number, numFactors = 0): ConstrainedPolynomialZonotope {
    return new ConstrainedPolynomialZonotope(
      new PolynomialZonotope(new Float64Array(dim), [], [], [], numFactors),
      [],
      [],
      [],
      [],
      [],
      [],
      true,
    );
  }

  public clone(): ConstrainedPolynomialZonotope {
    const pzClone = new PolynomialZonotope(
      new Float64Array(this.pz.c),
      this.pz.G.map((g) => new Float64Array(g)),
      this.pz.GI.map((g) => new Float64Array(g)),
      this.pz.E.map((e) => new Int32Array(e)),
      this.pz.numFactors,
    );
    return new ConstrainedPolynomialZonotope(
      pzClone,
      this.A.map((r) => [...r]),
      [...this.b],
      this.C.map((r) => [...r]),
      [...this.d],
      this.polyInequalities.map((p) => new PolynomialZonotope(p.c, p.G, p.GI, p.E, p.numFactors)),
      this.polyEqualities.map((q) => new PolynomialZonotope(q.c, q.G, q.GI, q.E, q.numFactors)),
      this._empty,
      this.stateBounds,
    );
  }

  /**
   * Promotes independent generators `GI` into dependent factors `α_{p}, ..., α_{p+q-1}`
   * so linear/guard constraints can slice across `GI` as well.
   */
  public promoteIndependentGenerators(): ConstrainedPolynomialZonotope {
    const q = this.pz.GI.length;
    if (q === 0) return this.clone();
    const oldP = this.pz.numFactors;
    const newP = oldP + q;
    const newG = this.pz.G.map((g) => new Float64Array(g));
    const newE = this.pz.E.map((e) => padExp(e, newP));

    for (let j = 0; j < q; j++) {
      newG.push(new Float64Array(this.pz.GI[j]!));
      const e = new Int32Array(newP);
      e[oldP + j] = 1;
      newE.push(e);
    }

    const newPz = new PolynomialZonotope(new Float64Array(this.pz.c), newG, [], newE, newP);
    const padPoly = (poly: PolynomialZonotope): PolynomialZonotope =>
      new PolynomialZonotope(
        new Float64Array(poly.c),
        poly.G.map((g) => new Float64Array(g)),
        poly.GI.map((g) => new Float64Array(g)),
        poly.E.map((e) => padExp(e, newP)),
        newP,
      );

    return new ConstrainedPolynomialZonotope(
      newPz,
      this.A.map((r) => padRow(r, newP)),
      [...this.b],
      this.C.map((r) => padRow(r, newP)),
      [...this.d],
      this.polyInequalities.map(padPoly),
      this.polyEqualities.map(padPoly),
      this._empty,
      this.stateBounds,
    );
  }

  /** Exact affine map `M * CPZ + offset` preserving all factor constraints. */
  public linearMap(M: number[][], offset?: number[]): ConstrainedPolynomialZonotope {
    if (this._empty) return ConstrainedPolynomialZonotope.empty(M.length, this.numFactors);
    return new ConstrainedPolynomialZonotope(
      this.pz.linearMap(M, offset),
      this.A.map((r) => [...r]),
      [...this.b],
      this.C.map((r) => [...r]),
      [...this.d],
      this.polyInequalities,
      this.polyEqualities,
    );
  }

  /**
   * Exact addition `CPZ1 + CPZ2` preserving shared dependent factors `α`.
   * Concatenates factor constraints from both operands (padded to `max(p1, p2)`).
   */
  public exactAdd(other: ConstrainedPolynomialZonotope): ConstrainedPolynomialZonotope {
    if (this._empty || other._empty) {
      return ConstrainedPolynomialZonotope.empty(this.dim, Math.max(this.numFactors, other.numFactors));
    }
    const newPz = this.pz.exactAdd(other.pz);
    const p = newPz.numFactors;
    const padPoly = (poly: PolynomialZonotope) =>
      new PolynomialZonotope(
        poly.c,
        poly.G,
        poly.GI,
        poly.E.map((e) => padExp(e, p)),
        p,
      );
    return new ConstrainedPolynomialZonotope(
      newPz,
      [...this.A.map((r) => padRow(r, p)), ...other.A.map((r) => padRow(r, p))],
      [...this.b, ...other.b],
      [...this.C.map((r) => padRow(r, p)), ...other.C.map((r) => padRow(r, p))],
      [...this.d, ...other.d],
      [...this.polyInequalities.map(padPoly), ...other.polyInequalities.map(padPoly)],
      [...this.polyEqualities.map(padPoly), ...other.polyEqualities.map(padPoly)],
    );
  }

  /**
   * Minkowski addition with an interval box (or another CPZ using independent generators).
   */
  public minkowskiSum(other: ConstrainedPolynomialZonotope | Interval[]): ConstrainedPolynomialZonotope {
    if (this._empty) return this.clone();
    if (Array.isArray(other)) {
      const n = this.dim;
      const newC = new Float64Array(this.pz.c);
      const newGI = this.pz.GI.map((g) => new Float64Array(g));
      for (let i = 0; i < n; i++) {
        const iv = other[i]!;
        newC[i] = newC[i]! + iv.mid;
        const rad = 0.5 * iv.width;
        if (rad > ZERO_TOL) {
          const g = new Float64Array(n);
          g[i] = rad;
          newGI.push(g);
        }
      }
      const newPz = new PolynomialZonotope(newC, this.pz.G, newGI, this.pz.E, this.numFactors);
      return new ConstrainedPolynomialZonotope(
        newPz,
        this.A,
        this.b,
        this.C,
        this.d,
        this.polyInequalities,
        this.polyEqualities,
      );
    }

    if (other._empty) return ConstrainedPolynomialZonotope.empty(this.dim, this.numFactors);
    // Shift `other` factors to fresh disjoint indices `[p1 .. p1 + p2 - 1]`
    const p1 = this.numFactors;
    const p2 = other.numFactors;
    const totalP = p1 + p2;
    const n = this.dim;

    const newC = new Float64Array(n);
    for (let i = 0; i < n; i++) newC[i] = this.pz.c[i]! + other.pz.c[i]!;

    const shiftExp = (e: Int32Array): Int32Array => {
      const out = new Int32Array(totalP);
      out.set(e.subarray(0, Math.min(e.length, p2)), p1);
      return out;
    };

    const newG = [...this.pz.G.map((g) => new Float64Array(g)), ...other.pz.G.map((g) => new Float64Array(g))];
    const newE = [...this.pz.E.map((e) => padExp(e, totalP)), ...other.pz.E.map(shiftExp)];
    const newGI = [...this.pz.GI.map((g) => new Float64Array(g)), ...other.pz.GI.map((g) => new Float64Array(g))];

    const newA = [
      ...this.A.map((r) => padRow(r, totalP)),
      ...other.A.map((r) => [...new Array<number>(p1).fill(0), ...padRow(r, p2)]),
    ];
    const newCMat = [
      ...this.C.map((r) => padRow(r, totalP)),
      ...other.C.map((r) => [...new Array<number>(p1).fill(0), ...padRow(r, p2)]),
    ];
    const shiftPoly = (poly: PolynomialZonotope) =>
      new PolynomialZonotope(poly.c, poly.G, poly.GI, poly.E.map(shiftExp), totalP);
    const padPoly = (poly: PolynomialZonotope) =>
      new PolynomialZonotope(
        poly.c,
        poly.G,
        poly.GI,
        poly.E.map((e) => padExp(e, totalP)),
        totalP,
      );

    return new ConstrainedPolynomialZonotope(
      new PolynomialZonotope(newC, newG, newGI, newE, totalP),
      newA,
      [...this.b, ...other.b],
      newCMat,
      [...this.d, ...other.d],
      [...this.polyInequalities.map(padPoly), ...other.polyInequalities.map(shiftPoly)],
      [...this.polyEqualities.map(padPoly), ...other.polyEqualities.map(shiftPoly)],
    );
  }

  /**
   * Exact component-wise quadratic map `y_d = x^T Q[d] x` on dependent terms,
   * with sound interval enclosure for `GI` cross and quadratic terms.
   */
  public quadraticMap(Q: number[][][]): ConstrainedPolynomialZonotope {
    const outDim = Q.length;
    if (this._empty) return ConstrainedPolynomialZonotope.empty(outDim, this.numFactors);

    const depOnly = new PolynomialZonotope(this.pz.c, this.pz.G, [], this.pz.E, this.numFactors);
    const quadPz = depOnly.quadraticMap(Q);

    if (this.pz.GI.length === 0) {
      return new ConstrainedPolynomialZonotope(
        quadPz,
        this.A,
        this.b,
        this.C,
        this.d,
        this.polyInequalities,
        this.polyEqualities,
      );
    }

    // Sound enclosure of x_dep^T (Q_d + Q_d^T) x_gi + x_gi^T Q_d x_gi
    const n = this.dim;
    const depBox = depOnly.toIntervalBox();
    const giBox: Interval[] = Array.from({ length: n }, () => new Interval(0, 0));
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (const gi of this.pz.GI) r += Math.abs(gi[i]!);
      giBox[i] = new Interval(-r, r);
    }

    const newC = new Float64Array(quadPz.c);
    const newGI: Float64Array[] = [];
    for (let d = 0; d < outDim; d++) {
      const Qd = Q[d]!;
      let rem = new Interval(0, 0);
      for (let a = 0; a < n; a++) {
        for (let b = 0; b < n; b++) {
          const qab = Qd[a]![b]!;
          if (Math.abs(qab) <= ZERO_TOL) continue;
          const qSym = qab + Qd[b]![a]!;
          const cross = scaleInterval(mulInterval(depBox[a]!, giBox[b]!), qSym);
          const selfTerm = scaleInterval(mulInterval(giBox[a]!, giBox[b]!), qab);
          rem = addInterval(addInterval(rem, cross), selfTerm);
        }
      }
      newC[d] = newC[d]! + rem.mid;
      const rad = 0.5 * rem.width;
      if (rad > ZERO_TOL) {
        const g = new Float64Array(outDim);
        g[d] = rad;
        newGI.push(g);
      }
    }

    return new ConstrainedPolynomialZonotope(
      new PolynomialZonotope(newC, quadPz.G, newGI, quadPz.E, quadPz.numFactors),
      this.A,
      this.b,
      this.C,
      this.d,
      this.polyInequalities,
      this.polyEqualities,
    );
  }

  /**
   * Exact factor-domain restriction/reparameterization `α_k = mid + rad * α'_k` for `[lo, hi] ⊆ [-1, 1]`.
   */
  public reparameterizeFactor(factorIdx: number, lo: number, hi: number): ConstrainedPolynomialZonotope {
    if (this._empty || lo > hi + FEAS_TOL) {
      return ConstrainedPolynomialZonotope.empty(this.dim, this.numFactors);
    }
    const clampedLo = Math.max(-1, Math.min(1, lo));
    const clampedHi = Math.max(clampedLo, Math.min(1, hi));
    const mid = 0.5 * (clampedLo + clampedHi);
    const rad = 0.5 * (clampedHi - clampedLo);
    const p = this.numFactors;

    const newPz = reparameterizePZFactor(this.pz, factorIdx, mid, rad);
    const newA = reparameterizeLinearRows(this.A, this.b, factorIdx, mid, rad, p);
    const newC = reparameterizeLinearRows(this.C, this.d, factorIdx, mid, rad, p);
    const newPolyIneq = this.polyInequalities.map((poly) => reparameterizePZFactor(poly, factorIdx, mid, rad));
    const newPolyEq = this.polyEqualities.map((poly) => reparameterizePZFactor(poly, factorIdx, mid, rad));

    return new ConstrainedPolynomialZonotope(
      newPz,
      newA.rows,
      newA.rhs,
      newC.rows,
      newC.rhs,
      newPolyIneq,
      newPolyEq,
      false,
      this.stateBounds,
    );
  }

  /** Reparameterizes all factors with tighter sub-bounds `bounds[k] ⊆ [-1, 1]`. */
  public reparameterizeFactors(bounds: Interval[]): ConstrainedPolynomialZonotope {
    let curr: ConstrainedPolynomialZonotope | undefined;
    for (let k = 0; k < Math.min(this.numFactors, bounds.length); k++) {
      const iv = bounds[k]!;
      if (iv.lo > iv.hi + FEAS_TOL) {
        return ConstrainedPolynomialZonotope.empty(this.dim, this.numFactors);
      }
      if (iv.lo > -1 + 1e-12 || iv.hi < 1 - 1e-12) {
        curr = (curr ?? this).reparameterizeFactor(k, iv.lo, iv.hi);
      }
    }
    return curr ?? this;
  }

  /**
   * Builds the sound outer-approximating {@link ConstrainedZonotope} in state space `R^n`,
   * preserving all linear factor constraints `A α <= b`, `C α == d`, and linear relaxations
   * of polynomial constraints.
   */
  public toConstrainedZonotope(): ConstrainedZonotope {
    const n = this.dim;
    const p = this.numFactors;

    const center = Array.from(this.pz.c);
    const generators: number[][] = Array.from({ length: p }, () => new Array<number>(n).fill(0));
    const boxRadii = new Array<number>(n).fill(0);

    for (let i = 0; i < this.pz.G.length; i++) {
      const g = this.pz.G[i]!;
      const e = this.pz.E[i]!;
      if (isZeroExp(e)) {
        for (let d = 0; d < n; d++) center[d] = center[d]! + g[d]!;
        continue;
      }
      const linIdx = linearFactorIndex(e);
      if (linIdx >= 0 && linIdx < p) {
        const col = generators[linIdx]!;
        for (let d = 0; d < n; d++) col[d] = col[d]! + g[d]!;
      } else if (isAllEven(e)) {
        // α^{2m} ∈ [0, 1] => 0.5 + 0.5 * η
        for (let d = 0; d < n; d++) {
          const v = g[d]!;
          center[d] = center[d]! + 0.5 * v;
          boxRadii[d] = boxRadii[d]! + 0.5 * Math.abs(v);
        }
      } else {
        for (let d = 0; d < n; d++) {
          boxRadii[d] = boxRadii[d]! + Math.abs(g[d]!);
        }
      }
    }

    for (const gi of this.pz.GI) {
      for (let d = 0; d < n; d++) {
        boxRadii[d] = boxRadii[d]! + Math.abs(gi[d]!);
      }
    }

    for (let d = 0; d < n; d++) {
      if (boxRadii[d]! > ZERO_TOL) {
        const bg = new Array<number>(n).fill(0);
        bg[d] = boxRadii[d]!;
        generators.push(bg);
      }
    }

    const totalGens = generators.length;
    const czEqA: number[][] = this.C.map((row) => padRow(row, totalGens));
    const czEqB: number[] = [...this.d];
    const czIneqC: number[][] = this.A.map((row) => padRow(row, totalGens));
    const czIneqD: number[] = [...this.b];

    for (const poly of this.polyInequalities) {
      const dec = decomposeScalarPZ(poly, p);
      czIneqC.push(padRow(dec.linear, totalGens));
      czIneqD.push(-(dec.c0 + dec.nlLo));
    }

    for (const poly of this.polyEqualities) {
      const dec = decomposeScalarPZ(poly, p);
      if (dec.isPureLinear) {
        czEqA.push(padRow(dec.linear, totalGens));
        czEqB.push(-dec.c0);
      } else {
        czIneqC.push(padRow(dec.linear, totalGens));
        czIneqD.push(-(dec.c0 + dec.nlLo));
        czIneqC.push(
          padRow(
            dec.linear.map((v) => -v),
            totalGens,
          ),
        );
        czIneqD.push(dec.c0 + dec.nlHi);
      }
    }

    return new ConstrainedZonotope(center, generators, czEqA, czEqB, czIneqC, czIneqD);
  }

  /**
   * Computes LP-tightened factor bounds `[l_k, u_k] ⊆ [-1, 1]` in factor space `α ∈ R^p`.
   */
  public tightenFactorBounds(): { bounds: Interval[]; feasible: boolean } {
    if (this._empty) {
      return { bounds: [], feasible: false };
    }
    const p = this.numFactors;

    // Direct polynomial interval feasibility check
    for (const poly of this.polyInequalities) {
      const iv = poly.toIntervalBox()[0]!;
      if (iv.lo > FEAS_TOL) return { bounds: [], feasible: false };
    }
    for (const poly of this.polyEqualities) {
      const iv = poly.toIntervalBox()[0]!;
      if (iv.lo > FEAS_TOL || iv.hi < -FEAS_TOL) return { bounds: [], feasible: false };
    }

    if (p === 0) {
      for (let r = 0; r < this.A.length; r++) {
        if (0 > (this.b[r] ?? 0) + FEAS_TOL) return { bounds: [], feasible: false };
      }
      for (let r = 0; r < this.C.length; r++) {
        if (Math.abs(this.d[r] ?? 0) > FEAS_TOL) return { bounds: [], feasible: false };
      }
      return { bounds: [], feasible: true };
    }

    const eqA: number[][] = this.C.map((row) => padRow(row, p));
    const eqB: number[] = [...this.d];
    const ineqC: number[][] = this.A.map((row) => padRow(row, p));
    const ineqD: number[] = [...this.b];

    for (const poly of this.polyInequalities) {
      const dec = decomposeScalarPZ(poly, p);
      ineqC.push(dec.linear);
      ineqD.push(-(dec.c0 + dec.nlLo));
    }
    for (const poly of this.polyEqualities) {
      const dec = decomposeScalarPZ(poly, p);
      if (dec.isPureLinear) {
        eqA.push(dec.linear);
        eqB.push(-dec.c0);
      } else {
        ineqC.push(dec.linear);
        ineqD.push(-(dec.c0 + dec.nlLo));
        ineqC.push(dec.linear.map((v) => -v));
        ineqD.push(dec.c0 + dec.nlHi);
      }
    }

    const eyeGens = Array.from({ length: p }, (_, j) => {
      const g = new Array<number>(p).fill(0);
      g[j] = 1;
      return g;
    });
    const factorCz = new ConstrainedZonotope(new Array<number>(p).fill(0), eyeGens, eqA, eqB, ineqC, ineqD);
    if (!factorCz.isFeasible()) {
      return { bounds: [], feasible: false };
    }

    const raw = factorCz.toIntervals();
    const bounds: Interval[] = [];
    for (let k = 0; k < p; k++) {
      const iv = raw[k]!;
      if (iv.lo > iv.hi + FEAS_TOL) {
        return { bounds: [], feasible: false };
      }
      const lo = Math.max(-1, Math.min(1, iv.lo));
      const hi = Math.max(lo, Math.min(1, iv.hi));
      bounds.push(new Interval(lo, hi));
    }
    return { bounds, feasible: true };
  }

  public isFeasible(): boolean {
    if (this._empty) return false;
    const fb = this.tightenFactorBounds();
    return fb.feasible;
  }

  public isEmpty(): boolean {
    return !this.isFeasible();
  }

  /**
   * Computes a sound axis-aligned interval box enclosure by intersecting the
   * PolynomialZonotope even/odd box with the LP-tightened ConstrainedZonotope enclosure.
   */
  public toIntervalBox(): Interval[] {
    const n = this.dim;
    if (this._empty) {
      return Array.from({ length: n }, () => new Interval(Infinity, -Infinity));
    }

    for (const poly of this.polyInequalities) {
      if (poly.toIntervalBox()[0]!.lo > FEAS_TOL) {
        return Array.from({ length: n }, () => new Interval(Infinity, -Infinity));
      }
    }
    for (const poly of this.polyEqualities) {
      const iv = poly.toIntervalBox()[0]!;
      if (iv.lo > FEAS_TOL || iv.hi < -FEAS_TOL) {
        return Array.from({ length: n }, () => new Interval(Infinity, -Infinity));
      }
    }

    const applyStateBounds = (box: Interval[]): Interval[] => {
      if (!this.stateBounds) return box;
      const clipped = intersectIntervals(box, this.stateBounds);
      for (let i = 0; i < n; i++) {
        if (clipped[i]!.lo > clipped[i]!.hi + FEAS_TOL) {
          return Array.from({ length: n }, () => new Interval(Infinity, -Infinity));
        }
      }
      return clipped;
    };

    const pzBox = this.pz.toIntervalBox();
    const hasLinearConstraints =
      this.A.length > 0 || this.C.length > 0 || this.polyInequalities.length > 0 || this.polyEqualities.length > 0;
    if (!hasLinearConstraints) {
      return applyStateBounds(pzBox);
    }

    if (this.numFactors === 0) {
      if (!this.isFeasible()) {
        return Array.from({ length: n }, () => new Interval(Infinity, -Infinity));
      }
      return applyStateBounds(pzBox);
    }

    const czBox = this.toConstrainedZonotope().toIntervals();
    for (let i = 0; i < n; i++) {
      if (czBox[i]!.lo > czBox[i]!.hi + FEAS_TOL) {
        return Array.from({ length: n }, () => new Interval(Infinity, -Infinity));
      }
    }
    return applyStateBounds(intersectIntervals(pzBox, czBox));
  }

  public evaluateAt(alpha: number[]): Float64Array {
    return this.pz.evaluateAt(alpha);
  }

  /** Checks whether a factor vector `α ∈ [-1, 1]^p` satisfies all linear and polynomial constraints. */
  public isSatisfiedBy(alpha: number[], tol = 1e-8): boolean {
    if (this._empty) return false;
    const p = this.numFactors;
    for (let k = 0; k < p; k++) {
      const a = alpha[k] ?? 0;
      if (a < -1 - tol || a > 1 + tol) return false;
    }
    for (let r = 0; r < this.A.length; r++) {
      if (dot(this.A[r]!, alpha) > (this.b[r] ?? 0) + tol) return false;
    }
    for (let r = 0; r < this.C.length; r++) {
      if (Math.abs(dot(this.C[r]!, alpha) - (this.d[r] ?? 0)) > tol) return false;
    }
    for (const poly of this.polyInequalities) {
      if ((poly.evaluateAt(alpha)[0] ?? 0) > tol) return false;
    }
    for (const poly of this.polyEqualities) {
      if (Math.abs(poly.evaluateAt(alpha)[0] ?? 0) > tol) return false;
    }
    return true;
  }

  private narrowStateBounds(h: number[], gamma: number, isEquality: boolean): Interval[] | undefined {
    let nzIdx = -1;
    let nzVal = 0;
    for (let i = 0; i < h.length; i++) {
      const v = h[i] ?? 0;
      if (Math.abs(v) > ZERO_TOL) {
        if (nzIdx !== -1) return this.stateBounds?.map((iv) => new Interval(iv.lo, iv.hi));
        nzIdx = i;
        nzVal = v;
      }
    }
    if (nzIdx === -1) return this.stateBounds?.map((iv) => new Interval(iv.lo, iv.hi));
    const bounds = this.stateBounds
      ? this.stateBounds.map((iv) => new Interval(iv.lo, iv.hi))
      : Array.from({ length: this.dim }, () => new Interval(-Infinity, Infinity));
    const cur = bounds[nzIdx]!;
    const boundVal = gamma / nzVal;
    if (isEquality) {
      bounds[nzIdx] = new Interval(Math.max(cur.lo, boundVal), Math.min(cur.hi, boundVal));
    } else if (nzVal > 0) {
      bounds[nzIdx] = new Interval(cur.lo, Math.min(cur.hi, boundVal));
    } else {
      bounds[nzIdx] = new Interval(Math.max(cur.lo, boundVal), cur.hi);
    }
    return bounds;
  }

  /**
   * Intersects CPZ with linear halfspace `h^T x <= gamma`.
   * Adds an exact linear row to `A * α <= b` when linear, or a polynomial constraint
   * `h^T x(α) - gamma <= 0` when curved.
   */
  public intersectHalfspace(h: number[], gamma: number): ConstrainedPolynomialZonotope {
    if (this._empty) return this.clone();
    // Promote GI if any GI direction has non-zero projection onto h
    const needsPromote = this.pz.GI.some((gi) => Math.abs(dot(h, gi)) > ZERO_TOL);
    const base = needsPromote ? this.promoteIndependentGenerators() : this.clone();

    const scalarPz = projectScalarPZ(base.pz, h, -gamma);
    const dec = decomposeScalarPZ(scalarPz, base.numFactors);
    const nextStateBounds = base.narrowStateBounds(h, gamma, false);

    if (dec.isPureLinear) {
      return new ConstrainedPolynomialZonotope(
        base.pz,
        [...base.A, dec.linear],
        [...base.b, -dec.c0],
        base.C,
        base.d,
        base.polyInequalities,
        base.polyEqualities,
        false,
        nextStateBounds,
      );
    }

    return new ConstrainedPolynomialZonotope(
      base.pz,
      base.A,
      base.b,
      base.C,
      base.d,
      [...base.polyInequalities, scalarPz],
      base.polyEqualities,
      false,
      nextStateBounds,
    );
  }

  /**
   * Intersects CPZ with linear hyperplane `h^T x == gamma`.
   */
  public intersectHyperplane(h: number[], gamma: number): ConstrainedPolynomialZonotope {
    if (this._empty) return this.clone();
    const needsPromote = this.pz.GI.some((gi) => Math.abs(dot(h, gi)) > ZERO_TOL);
    const base = needsPromote ? this.promoteIndependentGenerators() : this.clone();

    const scalarPz = projectScalarPZ(base.pz, h, -gamma);
    const dec = decomposeScalarPZ(scalarPz, base.numFactors);
    const nextStateBounds = base.narrowStateBounds(h, gamma, true);

    if (dec.isPureLinear) {
      return new ConstrainedPolynomialZonotope(
        base.pz,
        base.A,
        base.b,
        [...base.C, dec.linear],
        [...base.d, -dec.c0],
        base.polyInequalities,
        base.polyEqualities,
        false,
        nextStateBounds,
      );
    }

    return new ConstrainedPolynomialZonotope(
      base.pz,
      base.A,
      base.b,
      base.C,
      base.d,
      base.polyInequalities,
      [...base.polyEqualities, scalarPz],
      false,
      nextStateBounds,
    );
  }

  public intersectPolyInequality(poly: PolynomialZonotope): ConstrainedPolynomialZonotope {
    if (this._empty) return this.clone();
    const p = Math.max(this.numFactors, poly.numFactors);
    const padded = new PolynomialZonotope(
      poly.c,
      poly.G,
      poly.GI,
      poly.E.map((e) => padExp(e, p)),
      p,
    );
    const dec = decomposeScalarPZ(padded, p);
    if (dec.isPureLinear) {
      return new ConstrainedPolynomialZonotope(
        this.pz,
        [...this.A.map((r) => padRow(r, p)), dec.linear],
        [...this.b, -dec.c0],
        this.C.map((r) => padRow(r, p)),
        this.d,
        this.polyInequalities,
        this.polyEqualities,
      );
    }
    return new ConstrainedPolynomialZonotope(
      this.pz,
      this.A,
      this.b,
      this.C,
      this.d,
      [...this.polyInequalities, padded],
      this.polyEqualities,
    );
  }

  public intersectPolyEquality(poly: PolynomialZonotope): ConstrainedPolynomialZonotope {
    if (this._empty) return this.clone();
    const p = Math.max(this.numFactors, poly.numFactors);
    const padded = new PolynomialZonotope(
      poly.c,
      poly.G,
      poly.GI,
      poly.E.map((e) => padExp(e, p)),
      p,
    );
    const dec = decomposeScalarPZ(padded, p);
    if (dec.isPureLinear) {
      return new ConstrainedPolynomialZonotope(
        this.pz,
        this.A,
        this.b,
        [...this.C.map((r) => padRow(r, p)), dec.linear],
        [...this.d, -dec.c0],
        this.polyInequalities,
        this.polyEqualities,
      );
    }
    return new ConstrainedPolynomialZonotope(this.pz, this.A, this.b, this.C, this.d, this.polyInequalities, [
      ...this.polyEqualities,
      padded,
    ]);
  }

  /**
   * Shrink-wraps the CPZ by solving LP factor bounds via {@link ConstrainedZonotope},
   * rescaling constrained factors back onto `[-1, 1]^p`, and pruning trivially satisfied constraints.
   */
  public shrinkWrap(): ConstrainedPolynomialZonotope {
    if (this._empty) return this.clone();
    const { bounds, feasible } = this.tightenFactorBounds();
    if (!feasible) {
      return ConstrainedPolynomialZonotope.empty(this.dim, this.numFactors);
    }
    const rescaled = this.reparameterizeFactors(bounds);

    // Prune trivially satisfied linear inequalities (∑ |row_j| <= rhs) and polynomial inequalities (hi <= 0)
    const keptA: number[][] = [];
    const keptB: number[] = [];
    for (let r = 0; r < rescaled.A.length; r++) {
      const row = rescaled.A[r]!;
      const rhs = rescaled.b[r]!;
      let maxLhs = 0;
      for (let j = 0; j < row.length; j++) maxLhs += Math.abs(row[j]!);
      if (maxLhs > rhs + ZERO_TOL) {
        keptA.push(row);
        keptB.push(rhs);
      }
    }

    const keptPolyIneq = rescaled.polyInequalities.filter((poly) => poly.toIntervalBox()[0]!.hi > ZERO_TOL);

    return new ConstrainedPolynomialZonotope(
      rescaled.pz,
      keptA,
      keptB,
      rescaled.C,
      rescaled.d,
      keptPolyIneq,
      rescaled.polyEqualities,
      false,
      rescaled.stateBounds,
    );
  }

  /**
   * Intersects the CPZ with a linear or polynomial guard and performs branch-and-prune
   * factor-domain splitting along sensitive generators up to `maxSplits`, pruning infeasible
   * subdomains via interval bounds and {@link ConstrainedZonotope} feasibility checks.
   */
  public intersectGuardWithDomainSplitting(guard: CpzGuardSpec, options?: CpzSplitOptions): CpzGuardIntersectionResult {
    const maxSplits = options?.maxSplits ?? 4;
    const maxSubdomains = options?.maxSubdomains ?? 32;
    const minWidth = options?.minWidth ?? 1e-4;
    const doShrinkWrap = options?.shrinkWrap ?? true;
    const n = this.dim;

    if (this._empty) {
      return {
        feasible: false,
        enclosure: Array.from({ length: n }, () => new Interval(Infinity, -Infinity)),
        subdomains: [],
        cpz: ConstrainedPolynomialZonotope.empty(n, this.numFactors),
        splitCount: 0,
        prunedCount: 0,
      };
    }

    // Build intersected root CPZ + identify guard polynomials for uncertainty monitoring
    const op = guard.operator ?? "<=";
    let baseIntersected: ConstrainedPolynomialZonotope;
    let guardPoly: PolynomialZonotope;

    if ("normal" in guard) {
      baseIntersected =
        op === "=="
          ? this.intersectHyperplane(guard.normal, guard.threshold)
          : this.intersectHalfspace(guard.normal, guard.threshold);
      const needsPromote = this.pz.GI.some((gi) => Math.abs(dot(guard.normal, gi)) > ZERO_TOL);
      const ref = needsPromote ? this.promoteIndependentGenerators() : this;
      guardPoly = projectScalarPZ(ref.pz, guard.normal, -guard.threshold);
    } else if ("poly" in guard) {
      guardPoly = guard.poly;
      baseIntersected = op === "==" ? this.intersectPolyEquality(guardPoly) : this.intersectPolyInequality(guardPoly);
    } else {
      guardPoly = guard.evalCpz(this);
      baseIntersected = op === "==" ? this.intersectPolyEquality(guardPoly) : this.intersectPolyInequality(guardPoly);
    }

    const p = baseIntersected.numFactors;

    interface WorkItem {
      cpz: ConstrainedPolynomialZonotope;
      guardSubPoly: PolynomialZonotope;
      origBounds: Interval[];
      depth: number;
    }

    const initialOrigBounds = Array.from({ length: p }, () => new Interval(-1, 1));
    const queue: WorkItem[] = [
      { cpz: baseIntersected, guardSubPoly: guardPoly, origBounds: initialOrigBounds, depth: 0 },
    ];
    const leaves: WorkItem[] = [];
    let splitCount = 0;
    let prunedCount = 0;

    const selectSensitiveFactor = (item: WorkItem): number => {
      if (p === 0) return -1;
      const scores = new Float64Array(p);

      // Weight curvature and slope of the guard polynomial
      for (let i = 0; i < item.guardSubPoly.G.length; i++) {
        const coeff = Math.abs(item.guardSubPoly.G[i]![0] ?? 0);
        if (coeff <= ZERO_TOL) continue;
        const e = item.guardSubPoly.E[i]!;
        let deg = 0;
        for (let k = 0; k < e.length; k++) deg += e[k]!;
        const weight = deg >= 2 ? 3.0 * coeff : coeff;
        for (let k = 0; k < p; k++) {
          if ((e[k] ?? 0) > 0) scores[k] = scores[k]! + weight * (e[k] ?? 0);
        }
      }

      // Weight nonlinear curvature & generator magnitude of the state CPZ
      for (let i = 0; i < item.cpz.pz.G.length; i++) {
        const g = item.cpz.pz.G[i]!;
        let norm1 = 0;
        for (let d = 0; d < n; d++) norm1 += Math.abs(g[d]!);
        if (norm1 <= ZERO_TOL) continue;
        const e = item.cpz.pz.E[i]!;
        let deg = 0;
        for (let k = 0; k < e.length; k++) deg += e[k]!;
        const weight = deg >= 2 ? 2.0 * norm1 : 0.25 * norm1;
        for (let k = 0; k < p; k++) {
          if ((e[k] ?? 0) > 0) scores[k] = scores[k]! + weight;
        }
      }

      let bestK = -1;
      let bestScore = -1;
      for (let k = 0; k < p; k++) {
        const w = item.origBounds[k]!.width;
        if (w <= minWidth) continue;
        const s = scores[k]! * w;
        if (s > bestScore) {
          bestScore = s;
          bestK = k;
        }
      }
      return bestK;
    };

    while (queue.length > 0) {
      const item = queue.shift()!;
      const gIv = item.guardSubPoly.toIntervalBox()[0]!;

      // Fast interval pruning on guard polynomial
      if (op === "==" ? gIv.lo > FEAS_TOL || gIv.hi < -FEAS_TOL : gIv.lo > FEAS_TOL) {
        prunedCount++;
        continue;
      }

      // LP-based factor bound tightening + CZ feasibility pruning
      let refinedCpz = item.cpz;
      let refinedGuardPoly = item.guardSubPoly;
      let refinedOrigBounds = item.origBounds;

      if (doShrinkWrap) {
        const fb = item.cpz.tightenFactorBounds();
        if (!fb.feasible) {
          prunedCount++;
          continue;
        }
        // Map tightened local bounds back into original factor coordinates
        refinedOrigBounds = item.origBounds.map((ob, k) => {
          const lb = fb.bounds[k]!;
          const oMid = ob.mid;
          const oRad = 0.5 * ob.width;
          return new Interval(oMid + oRad * lb.lo, oMid + oRad * lb.hi);
        });
        refinedCpz = item.cpz.reparameterizeFactors(fb.bounds);
        for (let k = 0; k < p; k++) {
          const lb = fb.bounds[k]!;
          if (lb.lo > -1 + 1e-12 || lb.hi < 1 - 1e-12) {
            refinedGuardPoly = reparameterizePZFactor(refinedGuardPoly, k, lb.mid, 0.5 * lb.width);
          }
        }
      } else if (!item.cpz.isFeasible()) {
        prunedCount++;
        continue;
      }

      const refinedGIv = refinedGuardPoly.toIntervalBox()[0]!;
      const guardUncertain =
        op === "=="
          ? refinedGIv.lo < -minWidth || refinedGIv.hi > minWidth
          : refinedGIv.lo <= FEAS_TOL && refinedGIv.hi > ZERO_TOL;

      const canSplit = guardUncertain && item.depth < maxSplits && leaves.length + queue.length + 2 <= maxSubdomains;

      if (canSplit) {
        const splitK = selectSensitiveFactor({
          cpz: refinedCpz,
          guardSubPoly: refinedGuardPoly,
          origBounds: refinedOrigBounds,
          depth: item.depth,
        });
        if (splitK >= 0) {
          splitCount++;
          const ob = refinedOrigBounds[splitK]!;
          const obMid = ob.mid;

          const leftCpz = refinedCpz.reparameterizeFactor(splitK, -1, 0);
          const leftGuard = reparameterizePZFactor(refinedGuardPoly, splitK, -0.5, 0.5);
          const leftOrig = refinedOrigBounds.map((iv, idx) =>
            idx === splitK ? new Interval(ob.lo, obMid) : new Interval(iv.lo, iv.hi),
          );

          const rightCpz = refinedCpz.reparameterizeFactor(splitK, 0, 1);
          const rightGuard = reparameterizePZFactor(refinedGuardPoly, splitK, 0.5, 0.5);
          const rightOrig = refinedOrigBounds.map((iv, idx) =>
            idx === splitK ? new Interval(obMid, ob.hi) : new Interval(iv.lo, iv.hi),
          );

          queue.push(
            { cpz: leftCpz, guardSubPoly: leftGuard, origBounds: leftOrig, depth: item.depth + 1 },
            { cpz: rightCpz, guardSubPoly: rightGuard, origBounds: rightOrig, depth: item.depth + 1 },
          );
          continue;
        }
      }

      leaves.push({
        cpz: refinedCpz,
        guardSubPoly: refinedGuardPoly,
        origBounds: refinedOrigBounds,
        depth: item.depth,
      });
    }

    if (leaves.length === 0) {
      return {
        feasible: false,
        enclosure: Array.from({ length: n }, () => new Interval(Infinity, -Infinity)),
        subdomains: [],
        cpz: ConstrainedPolynomialZonotope.empty(n, p),
        splitCount,
        prunedCount,
      };
    }

    // Compute union enclosure across all feasible leaf subdomains
    const leafSubdomains: ConstrainedPolynomialZonotope[] = [];
    let enclosure: Interval[] | null = null;
    let unionOrigBounds = leaves[0]!.origBounds.map((iv) => new Interval(iv.lo, iv.hi));

    for (const leaf of leaves) {
      const box = leaf.cpz.toIntervalBox();
      if (box.some((iv) => iv.lo > iv.hi + FEAS_TOL)) {
        prunedCount++;
        continue;
      }
      leafSubdomains.push(leaf.cpz);
      enclosure = enclosure ? hullIntervals(enclosure, box) : box;
      unionOrigBounds = hullIntervals(unionOrigBounds, leaf.origBounds);
    }

    if (leafSubdomains.length === 0 || !enclosure) {
      return {
        feasible: false,
        enclosure: Array.from({ length: n }, () => new Interval(Infinity, -Infinity)),
        subdomains: [],
        cpz: ConstrainedPolynomialZonotope.empty(n, p),
        splitCount,
        prunedCount,
      };
    }

    if (leafSubdomains.length === 1) {
      return {
        feasible: true,
        enclosure,
        subdomains: leafSubdomains,
        cpz: leafSubdomains[0]!,
        splitCount,
        prunedCount,
      };
    }

    // Reparameterize base intersected CPZ onto the union original-factor bounding box
    // and enforce the tight union enclosure bounds via axis-aligned halfspaces.
    let merged = baseIntersected.reparameterizeFactors(unionOrigBounds);
    for (let i = 0; i < n; i++) {
      const ePos = new Array<number>(n).fill(0);
      ePos[i] = 1;
      const eNeg = new Array<number>(n).fill(0);
      eNeg[i] = -1;
      merged = merged.intersectHalfspace(ePos, enclosure[i]!.hi).intersectHalfspace(eNeg, -enclosure[i]!.lo);
    }

    return {
      feasible: true,
      enclosure,
      subdomains: leafSubdomains,
      cpz: merged,
      splitCount,
      prunedCount,
    };
  }
}

export interface CpzHybridStepOptions {
  automaton: HybridAutomaton;
  modeId: string;
  state: ConstrainedPolynomialZonotope | Interval[];
  dt: number;
  time?: number | undefined;
  /** Optional custom nonlinear/polynomial step map `x_{k+1} = Phi(x_k, dt)` on CPZ. */
  nonlinearStepMap?: ((cpz: ConstrainedPolynomialZonotope, dt: number) => ConstrainedPolynomialZonotope) | undefined;
  /** Taylor model order when stepping via `mode.dynamics` (default: 2). */
  order?: number | undefined;
  /** Maximum guard domain-splitting depth (default: 4). */
  maxSplits?: number | undefined;
  /** Maximum retained leaf subdomains per guard intersection (default: 32). */
  maxSubdomains?: number | undefined;
}

export interface CpzHybridTransitionBranch {
  transitionId: string;
  targetModeId: string;
  preJumpCpz: ConstrainedPolynomialZonotope;
  preJumpEnclosure: Interval[];
  postJumpCpz: ConstrainedPolynomialZonotope;
  postJumpEnclosure: Interval[];
  prunedSubdomains: number;
  splitCount: number;
}

export interface CpzHybridStepResult {
  modeId: string;
  time: number;
  nextTime: number;
  continuousCpz: ConstrainedPolynomialZonotope;
  continuousEnclosure: Interval[];
  modeInvariantFeasible: boolean;
  triggeredTransitions: CpzHybridTransitionBranch[];
}

function resolveMode(automaton: HybridAutomaton, modeId: string): HybridMode {
  const mode = Array.isArray(automaton.modes)
    ? automaton.modes.find((m) => m.id === modeId)
    : automaton.modes.get(modeId);
  if (!mode) {
    throw new Error(`propagateHybridStepWithCpz: Mode '${modeId}' not found in HybridAutomaton.`);
  }
  return mode;
}

function stepContinuousViaPicard(
  mode: HybridMode,
  inputCpz: ConstrainedPolynomialZonotope,
  time: number,
  dt: number,
  order: number,
): ConstrainedPolynomialZonotope {
  let currCpz = inputCpz;
  let remaining = dt;
  let localT = time;
  let subDt = dt;

  for (let iter = 0; iter < 64 && remaining > 1e-12; iter++) {
    subDt = Math.min(subDt, remaining);
    const box = currCpz.toIntervalBox();
    const halfWidths = box.map((iv) => 0.5 * iv.width);
    const stepDomain: Interval[] = [new Interval(0, subDt), ...halfWidths.map((hw) => new Interval(-hw, hw))];
    const timeTM = TaylorModel.variable(0, stepDomain, order, localT);
    const stateTMs = box.map((iv, j) => TaylorModel.variable(j + 1, stepDomain, order, iv.mid));

    const validated = TaylorModelFlowpipeSolver.validatedPicardStep(
      mode.dynamics,
      timeTM,
      stateTMs,
      Math.max(5, order + 1),
    );
    if (!validated) {
      subDt *= 0.5;
      if (subDt < 1e-9) {
        throw new Error(`propagateHybridStepWithCpz: Picard step failed to converge in mode '${mode.id}'.`);
      }
      continue;
    }

    const stepPz = taylorModelsToPZ(validated, halfWidths, subDt);
    currCpz = ConstrainedPolynomialZonotope.fromPolynomialZonotope(stepPz);
    localT += subDt;
    remaining -= subDt;
  }

  return currCpz;
}

/**
 * Propagates one hybrid automaton step using {@link ConstrainedPolynomialZonotope}
 * with mode invariant enforcement and domain-splitting guard intersection on outgoing
 * {@link HybridTransition}s.
 */
export function propagateHybridStepWithCpz(options: CpzHybridStepOptions): CpzHybridStepResult {
  const {
    automaton,
    modeId,
    state,
    dt,
    time = 0,
    nonlinearStepMap,
    order = 2,
    maxSplits = 4,
    maxSubdomains = 32,
  } = options;

  const mode = resolveMode(automaton, modeId);
  const inputCpz =
    state instanceof ConstrainedPolynomialZonotope ? state : ConstrainedPolynomialZonotope.fromBox(state);
  const n = inputCpz.dim;

  let continuousCpz: ConstrainedPolynomialZonotope;
  if (nonlinearStepMap) {
    continuousCpz = nonlinearStepMap(inputCpz, dt);
  } else if (mode.linearDynamics) {
    const { expM } = computeMatrixExponential(mode.linearDynamics.A, dt);
    continuousCpz = inputCpz.linearMap(expM);
  } else {
    continuousCpz = stepContinuousViaPicard(mode, inputCpz, time, dt, order);
  }

  // Enforce mode invariants if specified
  if (mode.invariants) {
    for (const inv of mode.invariants) {
      if (inv.min !== undefined) {
        const hNeg = new Array<number>(n).fill(0);
        hNeg[inv.stateIndex] = -1;
        continuousCpz = continuousCpz.intersectHalfspace(hNeg, -inv.min);
      }
      if (inv.max !== undefined) {
        const hPos = new Array<number>(n).fill(0);
        hPos[inv.stateIndex] = 1;
        continuousCpz = continuousCpz.intersectHalfspace(hPos, inv.max);
      }
    }
  }

  const continuousEnclosure = continuousCpz.toIntervalBox();
  const modeInvariantFeasible = !continuousEnclosure.some((iv) => iv.lo > iv.hi + FEAS_TOL);

  const triggeredTransitions: CpzHybridTransitionBranch[] = [];
  if (modeInvariantFeasible) {
    const outgoing = automaton.transitions.filter((tr) => tr.sourceModeId === modeId);
    for (const tr of outgoing) {
      let guardSpec: CpzGuardSpec;
      if (tr.linearGuard) {
        guardSpec = {
          normal: tr.linearGuard.normal,
          threshold: tr.linearGuard.threshold,
          operator: tr.linearGuard.operator ?? "<=",
        };
      } else {
        // Evaluate scalar TaylorModel guard over continuousEnclosure and compose into continuousCpz's factors
        const halfWidths = continuousEnclosure.map((iv) => 0.5 * iv.width);
        const stateDomain = halfWidths.map((hw) => new Interval(-hw, hw));
        const centers = continuousEnclosure.map((iv) => iv.mid);
        const stateTMs = continuousEnclosure.map((_, j) => TaylorModel.variable(j, stateDomain, order, centers[j]!));
        const guardTM = tr.guard(stateTMs);
        const guardPz = composeScalarTMOnCpz(guardTM, continuousCpz, centers);
        guardSpec = { poly: guardPz, operator: "<=" };
      }

      const guardRes = continuousCpz.intersectGuardWithDomainSplitting(guardSpec, {
        maxSplits,
        maxSubdomains,
      });

      if (!guardRes.feasible) continue;

      let postJumpCpz: ConstrainedPolynomialZonotope;
      let postJumpEnclosure: Interval[];
      if (tr.linearReset) {
        postJumpCpz = guardRes.cpz.linearMap(tr.linearReset.matrix, tr.linearReset.offset);
        postJumpEnclosure = postJumpCpz.toIntervalBox();
      } else if (tr.reset) {
        postJumpEnclosure = tr.reset(guardRes.enclosure);
        postJumpCpz = ConstrainedPolynomialZonotope.fromBox(postJumpEnclosure);
      } else {
        postJumpCpz = guardRes.cpz;
        postJumpEnclosure = guardRes.enclosure;
      }

      triggeredTransitions.push({
        transitionId: tr.id,
        targetModeId: tr.targetModeId,
        preJumpCpz: guardRes.cpz,
        preJumpEnclosure: guardRes.enclosure,
        postJumpCpz,
        postJumpEnclosure,
        prunedSubdomains: guardRes.prunedCount,
        splitCount: guardRes.splitCount,
      });
    }
  }

  return {
    modeId,
    time,
    nextTime: time + dt,
    continuousCpz,
    continuousEnclosure,
    modeInvariantFeasible,
    triggeredTransitions,
  };
}

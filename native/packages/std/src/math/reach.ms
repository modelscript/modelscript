// SPDX-License-Identifier: AGPL-3.0-or-later
// Validated reachability, outward-rounded interval arithmetic, error-free transforms (EFT),
// Zonotopes (with Girard order reduction), Taylor Models, Rump interval Cholesky PSD
// certification, continuous-time Lyapunov solver, and Signal Temporal Logic (STL) monitors.
import { abs, isNaN, max, min, sqrt } from "@modelscript/std/core/math";
import { alloc } from "@modelscript/std/mem/arena";

const F64_ROUND_EPS: f64 = 2.220446049250313e-16; // 2^-52
const F64_MIN_NORMAL: f64 = 2.2250738585072014e-308;
// Veltkamp splitting constant for IEEE-754 binary64: 2^27 + 1.
const VELTKAMP_SPLIT: f64 = 134217729.0;

function posInf(): f64 {
  return 1.0 / 0.0;
}

function negInf(): f64 {
  return -1.0 / 0.0;
}

function isFiniteVal(x: f64): bool {
  let inf = posInf();
  return x == x && x > -inf && x < inf;
}

// ─── 1. Portable Outward Rounding & IEEE-754 EFT ─────────────────────────────

export struct EftPair {
  hi: f64;
  lo: f64;
}

// Knuth's exact error-free transformation for floating-point sum: a + b = hi + lo.
export function twoSum(a: f64, b: f64): EftPair {
  let s = a + b;
  let bb = s - a;
  let e = (a - (s - bb)) + (b - bb);
  return EftPair { hi: s, lo: e };
}

// Veltkamp-Dekker exact error-free transformation for floating-point product: a * b = hi + lo.
export function twoProd(a: f64, b: f64): EftPair {
  let p = a * b;
  let ca = VELTKAMP_SPLIT * a;
  let aHi = ca - (ca - a);
  let aLo = a - aHi;
  let cb = VELTKAMP_SPLIT * b;
  let bHi = cb - (cb - b);
  let bLo = b - bHi;
  let err = ((aHi * bHi - p) + aHi * bLo + aLo * bHi) + aLo * bLo;
  return EftPair { hi: p, lo: err };
}

// Strict outward rounding toward -Infinity (preserves Inf/NaN).
export function roundDown(x: f64): f64 {
  if (!isFiniteVal(x)) return x;
  let d = abs(x) * F64_ROUND_EPS + F64_MIN_NORMAL;
  return x - d;
}

// Strict outward rounding toward +Infinity (preserves Inf/NaN).
export function roundUp(x: f64): f64 {
  if (!isFiniteVal(x)) return x;
  let d = abs(x) * F64_ROUND_EPS + F64_MIN_NORMAL;
  return x + d;
}

// ─── 2. Outward-Rounded Value-Struct Interval ────────────────────────────────

export struct IntervalF64 {
  lo: f64;
  hi: f64;

  static point(x: f64): IntervalF64 {
    return IntervalF64 { lo: x, hi: x };
  }

  static bounds(lo: f64, hi: f64): IntervalF64 {
    return IntervalF64 { lo: lo, hi: hi };
  }

  static empty(): IntervalF64 {
    return IntervalF64 { lo: 1.0, hi: 0.0 };
  }

  static entire(): IntervalF64 {
    return IntervalF64 { lo: negInf(), hi: posInf() };
  }

  isEmpty(): bool {
    return isNaN(this.lo) || isNaN(this.hi) || this.lo > this.hi;
  }

  isFinite(): bool {
    return isFiniteVal(this.lo) && isFiniteVal(this.hi);
  }

  width(): f64 {
    if (this.isEmpty()) return 0.0;
    return this.hi - this.lo;
  }

  mid(): f64 {
    return 0.5 * (this.lo + this.hi);
  }

  contains(x: f64): bool {
    if (this.isEmpty() || isNaN(x)) return false;
    return x >= this.lo && x <= this.hi;
  }

  neg(): IntervalF64 {
    return IntervalF64 { lo: -this.hi, hi: -this.lo };
  }

  add(other: IntervalF64): IntervalF64 {
    return IntervalF64 {
      lo: roundDown(this.lo + other.lo),
      hi: roundUp(this.hi + other.hi),
    };
  }

  sub(other: IntervalF64): IntervalF64 {
    return IntervalF64 {
      lo: roundDown(this.lo - other.hi),
      hi: roundUp(this.hi - other.lo),
    };
  }

  mul(other: IntervalF64): IntervalF64 {
    let p00 = this.lo * other.lo;
    let p01 = this.lo * other.hi;
    let p10 = this.hi * other.lo;
    let p11 = this.hi * other.hi;
    let lo = min(min(p00, p01), min(p10, p11));
    let hi = max(max(p00, p01), max(p10, p11));
    return IntervalF64 { lo: roundDown(lo), hi: roundUp(hi) };
  }

  div(other: IntervalF64): IntervalF64 {
    if (other.lo <= 0.0 && other.hi >= 0.0) {
      return IntervalF64.entire();
    }
    let q00 = this.lo / other.lo;
    let q01 = this.lo / other.hi;
    let q10 = this.hi / other.lo;
    let q11 = this.hi / other.hi;
    let lo = min(min(q00, q01), min(q10, q11));
    let hi = max(max(q00, q01), max(q10, q11));
    return IntervalF64 { lo: roundDown(lo), hi: roundUp(hi) };
  }

  sqr(): IntervalF64 {
    if (this.lo >= 0.0) {
      return IntervalF64 { lo: roundDown(this.lo * this.lo), hi: roundUp(this.hi * this.hi) };
    }
    if (this.hi <= 0.0) {
      return IntervalF64 { lo: roundDown(this.hi * this.hi), hi: roundUp(this.lo * this.lo) };
    }
    let m = max(-this.lo, this.hi);
    return IntervalF64 { lo: 0.0, hi: roundUp(m * m) };
  }

  sqrt(): IntervalF64 {
    if (this.hi < 0.0) return IntervalF64.empty();
    let cLo = max(0.0, this.lo);
    let cHi = max(0.0, this.hi);
    let lo = roundDown(sqrt(cLo));
    return IntervalF64 { lo: max(0.0, lo), hi: roundUp(sqrt(cHi)) };
  }

  hull(other: IntervalF64): IntervalF64 {
    if (this.isEmpty()) return other;
    if (other.isEmpty()) return this;
    return IntervalF64 { lo: min(this.lo, other.lo), hi: max(this.hi, other.hi) };
  }

  intersect(other: IntervalF64): IntervalF64 {
    if (this.isEmpty() || other.isEmpty()) return IntervalF64.empty();
    let lo = max(this.lo, other.lo);
    let hi = min(this.hi, other.hi);
    if (lo > hi) return IntervalF64.empty();
    return IntervalF64 { lo: lo, hi: hi };
  }
}

// ─── 3. Zonotope (Center + Generator Matrix) ─────────────────────────────────

export class Zonotope {
  dim: i32;
  genCount: i32;
  center: f64*;
  gens: f64*; // dim * genCount row-major

  constructor(dim: i32, genCount: i32) {
    unsafe {
      let n = dim if dim > 0 else 1;
      let m = genCount if genCount >= 0 else 0;
      this.dim = dim if dim > 0 else 0;
      this.genCount = m;
      this.center = alloc((n as usize) * 8) as f64*;
      let gAlloc = (n * m) if m > 0 else 1;
      this.gens = alloc((gAlloc as usize) * 8) as f64*;
      for (let i = 0; i < n; i += 1) this.center[i] = 0.0;
      for (let i = 0; i < gAlloc; i += 1) this.gens[i] = 0.0;
    }
  }

  static fromBox(lo: f64*, hi: f64*, dim: i32): Zonotope {
    unsafe {
      let z = new Zonotope(dim, dim);
      for (let i = 0; i < dim; i += 1) {
        z.center[i] = 0.5 * (lo[i] + hi[i]);
        z.gens[i * dim + i] = 0.5 * (hi[i] - lo[i]);
      }
      return z;
    }
  }

  boxBounds(outLo: f64*, outHi: f64*): void {
    unsafe {
      let n = this.dim;
      let m = this.genCount;
      for (let i = 0; i < n; i += 1) {
        let rad = 0.0;
        let row = i * m;
        for (let j = 0; j < m; j += 1) {
          rad += abs(this.gens[row + j]);
        }
        let ci = this.center[i];
        outLo[i] = roundDown(ci - rad);
        outHi[i] = roundUp(ci + rad);
      }
    }
  }

  affineMap(aMat: f64*, bVec: f64*): Zonotope {
    unsafe {
      let n = this.dim;
      let m = this.genCount;
      let out = new Zonotope(n, m);
      for (let i = 0; i < n; i += 1) {
        let cs = bVec[i] if (bVec as usize) != 0 else 0.0;
        let aRow = i * n;
        for (let k = 0; k < n; k += 1) {
          cs += aMat[aRow + k] * this.center[k];
        }
        out.center[i] = cs;
        let oRow = i * m;
        for (let j = 0; j < m; j += 1) {
          let gs = 0.0;
          for (let k = 0; k < n; k += 1) {
            gs += aMat[aRow + k] * this.gens[k * m + j];
          }
          out.gens[oRow + j] = gs;
        }
      }
      return out;
    }
  }

  minkowskiSum(other: Zonotope): Zonotope {
    unsafe {
      let n = this.dim;
      let m1 = this.genCount;
      let m2 = other.genCount;
      let m = m1 + m2;
      let out = new Zonotope(n, m);
      for (let i = 0; i < n; i += 1) {
        out.center[i] = this.center[i] + other.center[i];
        let oRow = i * m;
        let r1 = i * m1;
        let r2 = i * m2;
        for (let j = 0; j < m1; j += 1) out.gens[oRow + j] = this.gens[r1 + j];
        for (let j = 0; j < m2; j += 1) out.gens[oRow + m1 + j] = other.gens[r2 + j];
      }
      return out;
    }
  }

  // Girard's generator order reduction: keeps the largest (maxGens - dim) generators
  // by (||g||_1 - ||g||_inf) metric and lumps the remaining generators into a diagonal box.
  reduceOrder(maxGens: i32): Zonotope {
    unsafe {
      let n = this.dim;
      let m = this.genCount;
      if (m <= maxGens || maxGens < n) return this;
      let keep = maxGens - n;
      let outM = keep + n;
      let out = new Zonotope(n, outM);
      for (let i = 0; i < n; i += 1) out.center[i] = this.center[i];

      let scores = alloc((m as usize) * 8) as f64*;
      let order = alloc((m as usize) * 4) as i32*;
      for (let j = 0; j < m; j += 1) {
        let l1 = 0.0;
        let lInf = 0.0;
        for (let i = 0; i < n; i += 1) {
          let a = abs(this.gens[i * m + j]);
          l1 += a;
          if (a > lInf) lInf = a;
        }
        scores[j] = l1 - lInf;
        order[j] = j;
      }

      // Selection sort descending by score (small m).
      for (let i = 0; i < m - 1; i += 1) {
        let best = i;
        for (let j = i + 1; j < m; j += 1) {
          if (scores[order[j]] > scores[order[best]]) best = j;
        }
        if (best != i) {
          let tmp = order[i];
          order[i] = order[best];
          order[best] = tmp;
        }
      }

      for (let j = 0; j < keep; j += 1) {
        let srcJ = order[j];
        for (let i = 0; i < n; i += 1) {
          out.gens[i * outM + j] = this.gens[i * m + srcJ];
        }
      }
      for (let i = 0; i < n; i += 1) {
        let rad = 0.0;
        for (let j = keep; j < m; j += 1) {
          rad += abs(this.gens[i * m + order[j]]);
        }
        out.gens[i * outM + keep + i] = roundUp(rad);
      }
      return out;
    }
  }
}

// ─── 4. Multivariate Monomial Basis & Taylor Models ──────────────────────────

function genMonomialsRec(out: i32*, nv: i32, varIdx: i32, remDeg: i32, cur: i32*, idxPtr: i32*): void {
  unsafe {
    if (varIdx == nv - 1) {
      cur[varIdx] = remDeg;
      let idx = idxPtr[0];
      let off = idx * nv;
      for (let v = 0; v < nv; v += 1) out[off + v] = cur[v];
      idxPtr[0] = idx + 1;
      return;
    }
    let d = remDeg;
    while (d >= 0) {
      cur[varIdx] = d;
      genMonomialsRec(out, nv, varIdx + 1, remDeg - d, cur, idxPtr);
      d -= 1;
    }
  }
}

export class MonomialBasis {
  numVars: i32;
  order: i32;
  totalMonomials: i32;
  exps: i32*; // totalMonomials * numVars

  constructor(numVars: i32, order: i32) {
    unsafe {
      let nv = numVars if numVars > 0 else 1;
      let ord = order if order >= 0 else 0;
      this.numVars = nv;
      this.order = ord;
      let total: i64 = 1 as i64;
      for (let i = 1; i <= ord; i += 1) {
        total = (total * ((nv + i) as i64)) / (i as i64);
      }
      let m = total as i32;
      this.totalMonomials = m;
      this.exps = alloc(((m * nv) as usize) * 4) as i32*;
      for (let i = 0; i < m * nv; i += 1) this.exps[i] = 0;
      let cur = alloc((nv as usize) * 4) as i32*;
      let idxPtr = alloc(4) as i32*;
      idxPtr[0] = 0;
      for (let d = 0; d <= ord; d += 1) {
        for (let i = 0; i < nv; i += 1) cur[i] = 0;
        genMonomialsRec(this.exps, nv, 0, d, cur, idxPtr);
      }
    }
  }

  indexOf(exps: i32*): i32 {
    unsafe {
      let nv = this.numVars;
      for (let i = 0; i < this.totalMonomials; i += 1) {
        let off = i * nv;
        let eq = true;
        for (let v = 0; v < nv; v += 1) {
          if (this.exps[off + v] != exps[v]) {
            eq = false;
            break;
          }
        }
        if (eq) return i;
      }
      return -1;
    }
  }

  degreeOf(idx: i32): i32 {
    unsafe {
      if (idx < 0 || idx >= this.totalMonomials) return 0;
      let off = idx * this.numVars;
      let d = 0;
      for (let v = 0; v < this.numVars; v += 1) d += this.exps[off + v];
      return d;
    }
  }
}

function ivPowInt(base: IntervalF64, exp: i32): IntervalF64 {
  if (exp <= 0) return IntervalF64.point(1.0);
  if (exp == 1) return base;
  if (exp == 2) return base.sqr();
  let res = IntervalF64.point(1.0);
  let cur = base;
  let e = exp;
  while (e > 0) {
    if ((e & 1) != 0) res = res.mul(cur);
    e = e >> 1;
    if (e > 0) cur = cur.sqr();
  }
  return res;
}

export class TaylorModel {
  basis: MonomialBasis;
  coeffs: f64*;
  domainLo: f64*;
  domainHi: f64*;
  rem: IntervalF64;

  constructor(basis: MonomialBasis, domainLo: f64*, domainHi: f64*) {
    unsafe {
      this.basis = basis;
      let m = basis.totalMonomials;
      let nv = basis.numVars;
      this.coeffs = alloc((m as usize) * 8) as f64*;
      for (let i = 0; i < m; i += 1) this.coeffs[i] = 0.0;
      this.domainLo = alloc((nv as usize) * 8) as f64*;
      this.domainHi = alloc((nv as usize) * 8) as f64*;
      for (let v = 0; v < nv; v += 1) {
        this.domainLo[v] = domainLo[v];
        this.domainHi[v] = domainHi[v];
      }
      this.rem = IntervalF64.point(0.0);
    }
  }

  static constant(basis: MonomialBasis, domainLo: f64*, domainHi: f64*, c: f64): TaylorModel {
    unsafe {
      let tm = new TaylorModel(basis, domainLo, domainHi);
      tm.coeffs[0] = c;
      return tm;
    }
  }

  static variable(basis: MonomialBasis, varIdx: i32, domainLo: f64*, domainHi: f64*): TaylorModel {
    unsafe {
      let tm = new TaylorModel(basis, domainLo, domainHi);
      let nv = basis.numVars;
      let e = alloc((nv as usize) * 4) as i32*;
      for (let v = 0; v < nv; v += 1) e[v] = 0;
      if (varIdx >= 0 && varIdx < nv) {
        e[varIdx] = 1;
        let idx = basis.indexOf(e);
        if (idx >= 0) tm.coeffs[idx] = 1.0;
      }
      return tm;
    }
  }

  add(other: TaylorModel): TaylorModel {
    unsafe {
      let out = new TaylorModel(this.basis, this.domainLo, this.domainHi);
      let m = this.basis.totalMonomials;
      for (let i = 0; i < m; i += 1) {
        let s = twoSum(this.coeffs[i], other.coeffs[i]);
        out.coeffs[i] = s.hi;
        out.rem = out.rem.add(IntervalF64.point(s.lo));
      }
      out.rem = out.rem.add(this.rem).add(other.rem);
      return out;
    }
  }

  sub(other: TaylorModel): TaylorModel {
    unsafe {
      let out = new TaylorModel(this.basis, this.domainLo, this.domainHi);
      let m = this.basis.totalMonomials;
      for (let i = 0; i < m; i += 1) {
        let s = twoSum(this.coeffs[i], -other.coeffs[i]);
        out.coeffs[i] = s.hi;
        out.rem = out.rem.add(IntervalF64.point(s.lo));
      }
      out.rem = out.rem.add(this.rem).sub(other.rem);
      return out;
    }
  }

  evalPolyBound(): IntervalF64 {
    unsafe {
      let m = this.basis.totalMonomials;
      let nv = this.basis.numVars;
      // Exact 1D quadratic vertex tightening for degree <= 2 univariate Taylor models.
      if (nv == 1 && this.basis.order <= 2) {
        let c0 = this.coeffs[0];
        let c1 = this.coeffs[1] if m > 1 else 0.0;
        let c2 = this.coeffs[2] if m > 2 else 0.0;
        let xLo = this.domainLo[0];
        let xHi = this.domainHi[0];
        let ivX = IntervalF64.bounds(xLo, xHi);
        let y0 = IntervalF64.point(c0).add(IntervalF64.point(c1).mul(IntervalF64.point(xLo))).add(IntervalF64.point(c2).mul(IntervalF64.point(xLo).sqr()));
        let y1 = IntervalF64.point(c0).add(IntervalF64.point(c1).mul(IntervalF64.point(xHi))).add(IntervalF64.point(c2).mul(IntervalF64.point(xHi).sqr()));
        let res = y0.hull(y1);
        if (c2 != 0.0) {
          let vx = -c1 / (2.0 * c2);
          if (ivX.contains(vx)) {
            let yv = IntervalF64.point(c0).add(IntervalF64.point(c1).mul(IntervalF64.point(vx))).add(IntervalF64.point(c2).mul(IntervalF64.point(vx).sqr()));
            res = res.hull(yv);
          }
        }
        return res;
      }

      let acc = IntervalF64.point(0.0);
      for (let i = 0; i < m; i += 1) {
        let ci = this.coeffs[i];
        if (ci == 0.0) continue;
        let term = IntervalF64.point(ci);
        let off = i * nv;
        for (let v = 0; v < nv; v += 1) {
          let deg = this.basis.exps[off + v];
          if (deg > 0) {
            term = term.mul(ivPowInt(IntervalF64.bounds(this.domainLo[v], this.domainHi[v]), deg));
          }
        }
        acc = acc.add(term);
      }
      return acc;
    }
  }

  bound(): IntervalF64 {
    return this.evalPolyBound().add(this.rem);
  }

  mul(other: TaylorModel): TaylorModel {
    unsafe {
      let basis = this.basis;
      let m = basis.totalMonomials;
      let nv = basis.numVars;
      let ord = basis.order;
      let out = new TaylorModel(basis, this.domainLo, this.domainHi);
      let tmpExp = alloc((nv as usize) * 4) as i32*;
      let remAcc = IntervalF64.point(0.0);

      for (let i = 0; i < m; i += 1) {
        let ai = this.coeffs[i];
        if (ai == 0.0) continue;
        for (let j = 0; j < m; j += 1) {
          let bj = other.coeffs[j];
          if (bj == 0.0) continue;
          let degSum = 0;
          for (let v = 0; v < nv; v += 1) {
            let e = basis.exps[i * nv + v] + basis.exps[j * nv + v];
            tmpExp[v] = e;
            degSum += e;
          }
          let prod = twoProd(ai, bj);
          if (degSum <= ord) {
            let idx = basis.indexOf(tmpExp);
            if (idx >= 0) {
              let s = twoSum(out.coeffs[idx], prod.hi);
              out.coeffs[idx] = s.hi;
              let err = IntervalF64.point(s.lo).add(IntervalF64.point(prod.lo));
              for (let v = 0; v < nv; v += 1) {
                if (tmpExp[v] > 0) {
                  err = err.mul(ivPowInt(IntervalF64.bounds(this.domainLo[v], this.domainHi[v]), tmpExp[v]));
                }
              }
              remAcc = remAcc.add(err);
            }
          } else {
            let truncIv = IntervalF64.point(prod.hi).add(IntervalF64.point(prod.lo));
            for (let v = 0; v < nv; v += 1) {
              if (tmpExp[v] > 0) {
                truncIv = truncIv.mul(ivPowInt(IntervalF64.bounds(this.domainLo[v], this.domainHi[v]), tmpExp[v]));
              }
            }
            remAcc = remAcc.add(truncIv);
          }
        }
      }

      let pA = this.evalPolyBound();
      let pB = other.evalPolyBound();
      remAcc = remAcc.add(pA.mul(other.rem)).add(pB.mul(this.rem)).add(this.rem.mul(other.rem));
      out.rem = remAcc;
      return out;
    }
  }
}

// ─── 5. Rump Interval Cholesky & Continuous Lyapunov Certification ───────────

// Rigorous outward-rounded interval Cholesky check proving (M - margin*I) > 0 (PSD).
export function certifyPsdInterval(
  mPtr: f64*,
  n: i32,
  margin: f64,
  outMinPivot: f64*
): bool {
  unsafe {
    if (n <= 0) {
      if ((outMinPivot as usize) != 0) outMinPivot[0] = posInf();
      return true;
    }
    let lLo = alloc(((n * n) as usize) * 8) as f64*;
    let lHi = alloc(((n * n) as usize) * 8) as f64*;
    for (let i = 0; i < n * n; i += 1) {
      lLo[i] = 0.0;
      lHi[i] = 0.0;
    }
    let minPivot = posInf();

    for (let i = 0; i < n; i += 1) {
      for (let j = 0; j <= i; j += 1) {
        let mij = 0.5 * (mPtr[i * n + j] + mPtr[j * n + i]);
        let sum = IntervalF64.point(mij);
        if (i == j && margin != 0.0) {
          sum = sum.sub(IntervalF64.point(margin));
        }
        for (let k = 0; k < j; k += 1) {
          let lik = IntervalF64.bounds(lLo[i * n + k], lHi[i * n + k]);
          let ljk = IntervalF64.bounds(lLo[j * n + k], lHi[j * n + k]);
          sum = sum.sub(lik.mul(ljk));
        }
        if (i == j) {
          if (!isFiniteVal(sum.lo) || sum.lo <= 0.0) {
            if ((outMinPivot as usize) != 0) outMinPivot[0] = sum.lo;
            return false;
          }
          let diag = sum.sqrt();
          if (!isFiniteVal(diag.lo) || diag.lo <= 0.0) {
            if ((outMinPivot as usize) != 0) outMinPivot[0] = diag.lo;
            return false;
          }
          lLo[i * n + i] = diag.lo;
          lHi[i * n + i] = diag.hi;
          if (diag.lo < minPivot) minPivot = diag.lo;
        } else {
          let ljjLo = lLo[j * n + j];
          let ljjHi = lHi[j * n + j];
          if (ljjLo <= 0.0) {
            if ((outMinPivot as usize) != 0) outMinPivot[0] = 0.0;
            return false;
          }
          let invIv = IntervalF64.bounds(roundDown(1.0 / ljjHi), roundUp(1.0 / ljjLo));
          let lij = sum.mul(invIv);
          lLo[i * n + j] = lij.lo;
          lHi[i * n + j] = lij.hi;
        }
      }
    }
    if ((outMinPivot as usize) != 0) outMinPivot[0] = minPivot;
    return true;
  }
}

function symUpperIdx(i: i32, j: i32, n: i32): i32 {
  let r = i if i <= j else j;
  let c = j if i <= j else i;
  let off = 0;
  for (let k = 0; k < r; k += 1) off += n - k;
  return off + (c - r);
}

// Solves continuous-time Lyapunov equation A^T P + P A = -Q (symmetric n x n P)
// via dense partial-pivoted Gaussian elimination on the n(n+1)/2 upper-triangular entries.
export function solveLyapunovMatrix(
  aPtr: f64*,
  qPtr: f64*,
  n: i32,
  outPPtr: f64*
): bool {
  unsafe {
    if (n <= 0) return false;
    let m = (n * (n + 1)) / 2;
    let sys = alloc(((m * m) as usize) * 8) as f64*;
    let rhs = alloc((m as usize) * 8) as f64*;
    for (let i = 0; i < m * m; i += 1) sys[i] = 0.0;
    for (let i = 0; i < m; i += 1) rhs[i] = 0.0;

    let eq = 0;
    for (let i = 0; i < n; i += 1) {
      for (let j = i; j < n; j += 1) {
        rhs[eq] = -0.5 * (qPtr[i * n + j] + qPtr[j * n + i]);
        for (let k = 0; k < n; k += 1) {
          let u1 = symUpperIdx(k, j, n);
          sys[eq * m + u1] += aPtr[k * n + i];
          let u2 = symUpperIdx(i, k, n);
          sys[eq * m + u2] += aPtr[k * n + j];
        }
        eq += 1;
      }
    }

    // Partial-pivoted Gaussian elimination.
    for (let col = 0; col < m; col += 1) {
      let pivRow = col;
      let bestAbs = abs(sys[col * m + col]);
      for (let r = col + 1; r < m; r += 1) {
        let a = abs(sys[r * m + col]);
        if (a > bestAbs) {
          bestAbs = a;
          pivRow = r;
        }
      }
      if (bestAbs < 1e-15 || !isFiniteVal(bestAbs)) return false;
      if (pivRow != col) {
        for (let c = col; c < m; c += 1) {
          let tmp = sys[col * m + c];
          sys[col * m + c] = sys[pivRow * m + c];
          sys[pivRow * m + c] = tmp;
        }
        let tr = rhs[col];
        rhs[col] = rhs[pivRow];
        rhs[pivRow] = tr;
      }
      let diag = sys[col * m + col];
      for (let r = col + 1; r < m; r += 1) {
        let factor = sys[r * m + col] / diag;
        sys[r * m + col] = 0.0;
        for (let c = col + 1; c < m; c += 1) {
          sys[r * m + c] -= factor * sys[col * m + c];
        }
        rhs[r] -= factor * rhs[col];
      }
    }

    let sol = alloc((m as usize) * 8) as f64*;
    let r = m - 1;
    while (r >= 0) {
      let s = rhs[r];
      for (let c = r + 1; c < m; c += 1) s -= sys[r * m + c] * sol[c];
      sol[r] = s / sys[r * m + r];
      if (!isFiniteVal(sol[r])) return false;
      r -= 1;
    }

    for (let i = 0; i < n; i += 1) {
      for (let j = 0; j < n; j += 1) {
        outPPtr[i * n + j] = sol[symUpperIdx(i, j, n)];
      }
    }
    return true;
  }
}

// ─── 6. Signal Temporal Logic (STL) Robustness Monitors ──────────────────────

// G_[loIdx, hiIdx] phi = min_{k in [loIdx, hiIdx]} vals[k].
export function stlRobustnessAlways(vals: f64*, n: i32, loIdx: i32, hiIdx: i32): f64 {
  unsafe {
    let lo = max(0.0, loIdx as f64) as i32;
    let hi = min((n - 1) as f64, hiIdx as f64) as i32;
    if (n <= 0 || lo > hi) return posInf();
    let r = vals[lo];
    for (let k = lo + 1; k <= hi; k += 1) {
      if (vals[k] < r) r = vals[k];
    }
    return r;
  }
}

// F_[loIdx, hiIdx] phi = max_{k in [loIdx, hiIdx]} vals[k].
export function stlRobustnessEventually(vals: f64*, n: i32, loIdx: i32, hiIdx: i32): f64 {
  unsafe {
    let lo = max(0.0, loIdx as f64) as i32;
    let hi = min((n - 1) as f64, hiIdx as f64) as i32;
    if (n <= 0 || lo > hi) return negInf();
    let r = vals[lo];
    for (let k = lo + 1; k <= hi; k += 1) {
      if (vals[k] > r) r = vals[k];
    }
    return r;
  }
}

// phi U_[loIdx, hiIdx] psi = max_{j in [loIdx, hiIdx]} min(psi[j], min_{k in [0, j]} phi[k]).
export function stlRobustnessUntil(phi: f64*, psi: f64*, n: i32, loIdx: i32, hiIdx: i32): f64 {
  unsafe {
    let lo = max(0.0, loIdx as f64) as i32;
    let hi = min((n - 1) as f64, hiIdx as f64) as i32;
    if (n <= 0 || lo > hi) return negInf();
    let prefixPhi = phi[0];
    for (let k = 1; k < lo; k += 1) {
      if (phi[k] < prefixPhi) prefixPhi = phi[k];
    }
    let best = negInf();
    for (let j = lo; j <= hi; j += 1) {
      if (phi[j] < prefixPhi) prefixPhi = phi[j];
      let cand = min(psi[j], prefixPhi);
      if (cand > best) best = cand;
    }
    return best;
  }
}

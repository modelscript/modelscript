// SPDX-License-Identifier: AGPL-3.0-or-later
// Advanced Reachability & Synthesis: Taylor Models, Polynomial Zonotopes, Star Sets,
// Dense-Time STL Robustness, CEGIS Synthesis Loop, & Structural Causal Models (SCM).
// Ported from packages/formal/src/{analysis,synthesis,causal}/*.ts.

import { stdAlloc, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { fabs, fmax, fmin } from "../math/elementary";
import { Interval, addDown, addUp, f64NegInf, f64PosInf, ivIsFinite, subDown, subUp } from "../math/interval";

// ============================================================================
// 1. Multivariate Monomial Basis & Taylor Models
// ============================================================================

export struct MonomialBasis {
  numVars: i32;
  order: i32;
  totalMonomials: i32;
  expsPtr: ptr<i32>; // totalMonomials * numVars

  export create(numVars: i32, order: i32): ptr<MonomialBasis> {
    let nv: i32 = numVars if numVars > 0 else 1;
    let ord: i32 = order if order >= 0 else 0;
    let b: ptr<MonomialBasis> = stdAlloc(sizeof(MonomialBasis) as i32) as ptr<MonomialBasis>;
    b.numVars = nv;
    b.order = ord;

    // Compute C(nv + ord, ord)
    let total: i64 = 1i64;
    for (let i: i32 = 1; i <= ord; i += 1) {
      total = (total * ((nv + i) as i64)) / (i as i64);
    }
    let m: i32 = total as i32;
    b.totalMonomials = m;
    b.expsPtr = stdAlloc(m * nv * 4) as ptr<i32>;
    for (let i: i32 = 0; i < m * nv; i += 1) b.expsPtr[i] = 0;

    // Enumerate graded-lex monomials degree by degree
    let cur: ptr<i32> = stdAlloc(nv * 4) as ptr<i32>;
    let idxPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
    idxPtr[0] = 0;
    for (let d: i32 = 0; d <= ord; d += 1) {
      for (let i: i32 = 0; i < nv; i += 1) cur[i] = 0;
      genMonomialsRec(b.expsPtr, nv, 0, d, cur, idxPtr);
    }
    return b;
  }

  export indexOf(exps: ptr<i32>): i32 {
    let nv: i32 = this.numVars;
    for (let i: i32 = 0; i < this.totalMonomials; i += 1) {
      let off: i32 = i * nv;
      let eq: bool = true;
      for (let v: i32 = 0; v < nv; v += 1) {
        if (this.expsPtr[off + v] != exps[v]) { eq = false; break; }
      }
      if (eq) return i;
    }
    return -1;
  }

  export degreeOf(idx: i32): i32 {
    if (idx < 0 || idx >= this.totalMonomials) return 0;
    let off: i32 = idx * this.numVars;
    let d: i32 = 0;
    for (let v: i32 = 0; v < this.numVars; v += 1) d += this.expsPtr[off + v];
    return d;
  }
}

function genMonomialsRec(out: ptr<i32>, nv: i32, varIdx: i32, remDeg: i32, cur: ptr<i32>, idxPtr: ptr<i32>): void {
  if (varIdx == nv - 1) {
    cur[varIdx] = remDeg;
    let idx: i32 = idxPtr[0];
    let off: i32 = idx * nv;
    for (let v: i32 = 0; v < nv; v += 1) out[off + v] = cur[v];
    idxPtr[0] = idx + 1;
    return;
  }
  for (let d: i32 = remDeg; d >= 0; d -= 1) {
    cur[varIdx] = d;
    genMonomialsRec(out, nv, varIdx + 1, remDeg - d, cur, idxPtr);
  }
}

export struct TaylorModel {
  basis: ptr<MonomialBasis>;
  coeffsPtr: ptr<f64>;
  domainLoPtr: ptr<f64>;
  domainHiPtr: ptr<f64>;
  remLo: f64;
  remHi: f64;

  export create(basis: ptr<MonomialBasis>, domainLoPtr: ptr<f64>, domainHiPtr: ptr<f64>): ptr<TaylorModel> {
    let tm: ptr<TaylorModel> = stdAlloc(sizeof(TaylorModel) as i32) as ptr<TaylorModel>;
    tm.basis = basis;
    let m: i32 = basis.totalMonomials;
    let nv: i32 = basis.numVars;
    tm.coeffsPtr = stdAlloc(m * 8) as ptr<f64>;
    for (let i: i32 = 0; i < m; i += 1) tm.coeffsPtr[i] = 0.0;
    tm.domainLoPtr = stdAlloc(nv * 8) as ptr<f64>;
    tm.domainHiPtr = stdAlloc(nv * 8) as ptr<f64>;
    for (let v: i32 = 0; v < nv; v += 1) {
      tm.domainLoPtr[v] = domainLoPtr[v];
      tm.domainHiPtr[v] = domainHiPtr[v];
    }
    tm.remLo = 0.0;
    tm.remHi = 0.0;
    return tm;
  }

  export constant(val: f64, basis: ptr<MonomialBasis>, domainLoPtr: ptr<f64>, domainHiPtr: ptr<f64>): ptr<TaylorModel> {
    let tm: ptr<TaylorModel> = TaylorModel.create(basis, domainLoPtr, domainHiPtr);
    tm.coeffsPtr[0] = val;
    return tm;
  }

  export variable(varIdx: i32, center: f64, basis: ptr<MonomialBasis>, domainLoPtr: ptr<f64>, domainHiPtr: ptr<f64>): ptr<TaylorModel> {
    let tm: ptr<TaylorModel> = TaylorModel.create(basis, domainLoPtr, domainHiPtr);
    tm.coeffsPtr[0] = center;
    let mark: usize = stdArenaMark();
    let exps: ptr<i32> = stdAlloc(basis.numVars * 4) as ptr<i32>;
    for (let v: i32 = 0; v < basis.numVars; v += 1) exps[v] = 0;
    if (varIdx >= 0 && varIdx < basis.numVars) {
      exps[varIdx] = 1;
      let idx: i32 = basis.indexOf(exps);
      if (idx >= 0) tm.coeffsPtr[idx] = 1.0;
    }
    stdArenaReset(mark);
    return tm;
  }

  export clone(): ptr<TaylorModel> {
    let c: ptr<TaylorModel> = TaylorModel.create(this.basis, this.domainLoPtr, this.domainHiPtr);
    for (let i: i32 = 0; i < this.basis.totalMonomials; i += 1) c.coeffsPtr[i] = this.coeffsPtr[i];
    c.remLo = this.remLo;
    c.remHi = this.remHi;
    return c;
  }

  export remainder(): Interval {
    return Interval.fromBounds(this.remLo, this.remHi);
  }

  export add(other: ptr<TaylorModel>): ptr<TaylorModel> {
    let res: ptr<TaylorModel> = this.clone();
    let m: i32 = this.basis.totalMonomials;
    for (let i: i32 = 0; i < m; i += 1) {
      res.coeffsPtr[i] = this.coeffsPtr[i] + other.coeffsPtr[i];
    }
    let r: Interval = this.remainder().add(other.remainder());
    res.remLo = r.lo;
    res.remHi = r.hi;
    return res;
  }

  export sub(other: ptr<TaylorModel>): ptr<TaylorModel> {
    let res: ptr<TaylorModel> = this.clone();
    let m: i32 = this.basis.totalMonomials;
    for (let i: i32 = 0; i < m; i += 1) {
      res.coeffsPtr[i] = this.coeffsPtr[i] - other.coeffsPtr[i];
    }
    let r: Interval = this.remainder().sub(other.remainder());
    res.remLo = r.lo;
    res.remHi = r.hi;
    return res;
  }

  export scale(k: f64): ptr<TaylorModel> {
    let res: ptr<TaylorModel> = this.clone();
    let m: i32 = this.basis.totalMonomials;
    for (let i: i32 = 0; i < m; i += 1) res.coeffsPtr[i] = res.coeffsPtr[i] * k;
    let r: Interval = this.remainder().mul(Interval.fromPoint(k));
    res.remLo = r.lo;
    res.remHi = r.hi;
    return res;
  }

  export mul(other: ptr<TaylorModel>): ptr<TaylorModel> {
    let basis: ptr<MonomialBasis> = this.basis;
    let nv: i32 = basis.numVars;
    let m: i32 = basis.totalMonomials;
    let ord: i32 = basis.order;
    let res: ptr<TaylorModel> = TaylorModel.create(basis, this.domainLoPtr, this.domainHiPtr);

    let mark: usize = stdArenaMark();
    let sumExps: ptr<i32> = stdAlloc(nv * 4) as ptr<i32>;

    // P1 * P2 with high-order truncation swept into remainder
    let truncRem: Interval = Interval.fromPoint(0.0);
    for (let i: i32 = 0; i < m; i += 1) {
      let c1: f64 = this.coeffsPtr[i];
      if (c1 == 0.0) continue;
      for (let j: i32 = 0; j < m; j += 1) {
        let c2: f64 = other.coeffsPtr[j];
        if (c2 == 0.0) continue;
        let prod: f64 = c1 * c2;
        let deg: i32 = 0;
        for (let v: i32 = 0; v < nv; v += 1) {
          let e: i32 = basis.expsPtr[i * nv + v] + basis.expsPtr[j * nv + v];
          sumExps[v] = e;
          deg += e;
        }
        if (deg <= ord) {
          let tidx: i32 = basis.indexOf(sumExps);
          if (tidx >= 0) {
            res.coeffsPtr[tidx] = res.coeffsPtr[tidx] + prod;
            continue;
          }
        }
        // Sweep truncated term into remainder interval
        let monIv: Interval = tmEvalMonomialExps(this, sumExps);
        truncRem = truncRem.add(monIv.mul(Interval.fromPoint(prod)));
      }
    }

    // Cross remainder terms: P1 * r2 + P2 * r1 + r1 * r2
    let p1Iv: Interval = tmEvalPolyBound(this);
    let p2Iv: Interval = tmEvalPolyBound(other);
    let r1: Interval = this.remainder();
    let r2: Interval = other.remainder();
    let totRem: Interval = truncRem.add(p1Iv.mul(r2)).add(p2Iv.mul(r1)).add(r1.mul(r2));
    res.remLo = totRem.lo;
    res.remHi = totRem.hi;
    stdArenaReset(mark);
    return res;
  }

  export evaluateBound(): Interval {
    return tmEvalPolyBound(this).add(this.remainder());
  }
}

function tmEvalMonomialExps(tm: ptr<TaylorModel>, exps: ptr<i32>): Interval {
  let acc: Interval = Interval.fromPoint(1.0);
  for (let v: i32 = 0; v < tm.basis.numVars; v += 1) {
    let e: i32 = exps[v];
    if (e > 0) {
      let dom: Interval = Interval.fromBounds(tm.domainLoPtr[v], tm.domainHiPtr[v]);
      acc = acc.mul(dom.powInt(e));
    }
  }
  return acc;
}

function tmEvalPolyBound(tm: ptr<TaylorModel>): Interval {
  let basis: ptr<MonomialBasis> = tm.basis;
  let nv: i32 = basis.numVars;
  let m: i32 = basis.totalMonomials;
  let acc: Interval = Interval.fromPoint(tm.coeffsPtr[0]);
  for (let i: i32 = 1; i < m; i += 1) {
    let c: f64 = tm.coeffsPtr[i];
    if (c == 0.0) continue;
    let monIv: Interval = Interval.fromPoint(1.0);
    for (let v: i32 = 0; v < nv; v += 1) {
      let e: i32 = basis.expsPtr[i * nv + v];
      if (e > 0) {
        let dom: Interval = Interval.fromBounds(tm.domainLoPtr[v], tm.domainHiPtr[v]);
        monIv = monIv.mul(dom.powInt(e));
      }
    }
    acc = acc.add(monIv.mul(Interval.fromPoint(c)));
  }
  return acc;
}

// ============================================================================
// 2. Sparse Polynomial Zonotopes
// ============================================================================

export struct PolyZonotope {
  dim: i32;
  numFactors: i32;
  numDep: i32;
  numIndep: i32;
  cPtr: ptr<f64>;  // dim
  gPtr: ptr<f64>;  // numDep * dim (column col at col * dim + row)
  giPtr: ptr<f64>; // numIndep * dim
  ePtr: ptr<i32>;  // numDep * numFactors

  export create(dim: i32, numFactors: i32, numDep: i32, numIndep: i32): ptr<PolyZonotope> {
    let n: i32 = dim if dim > 0 else 1;
    let p: i32 = numFactors if numFactors > 0 else 1;
    let pz: ptr<PolyZonotope> = stdAlloc(sizeof(PolyZonotope) as i32) as ptr<PolyZonotope>;
    pz.dim = n;
    pz.numFactors = p;
    pz.numDep = numDep;
    pz.numIndep = numIndep;
    pz.cPtr = stdAlloc(n * 8) as ptr<f64>;
    pz.gPtr = stdAlloc((numDep * n if numDep * n > 0 else 1) * 8) as ptr<f64>;
    pz.giPtr = stdAlloc((numIndep * n if numIndep * n > 0 else 1) * 8) as ptr<f64>;
    pz.ePtr = stdAlloc((numDep * p if numDep * p > 0 else 1) * 4) as ptr<i32>;
    for (let i: i32 = 0; i < n; i += 1) pz.cPtr[i] = 0.0;
    for (let i: i32 = 0; i < numDep * n; i += 1) pz.gPtr[i] = 0.0;
    for (let i: i32 = 0; i < numIndep * n; i += 1) pz.giPtr[i] = 0.0;
    for (let i: i32 = 0; i < numDep * p; i += 1) pz.ePtr[i] = 0;
    return pz;
  }

  export fromBox(loPtr: ptr<f64>, hiPtr: ptr<f64>, dim: i32): ptr<PolyZonotope> {
    let depCnt: i32 = 0;
    for (let i: i32 = 0; i < dim; i += 1) {
      if (0.5 * (hiPtr[i] - loPtr[i]) > 0.0) depCnt += 1;
    }
    let pz: ptr<PolyZonotope> = PolyZonotope.create(dim, dim, depCnt, 0);
    let col: i32 = 0;
    for (let i: i32 = 0; i < dim; i += 1) {
      pz.cPtr[i] = 0.5 * (loPtr[i] + hiPtr[i]);
      let rad: f64 = 0.5 * (hiPtr[i] - loPtr[i]);
      if (rad > 0.0) {
        pz.gPtr[col * dim + i] = rad;
        pz.ePtr[col * dim + i] = 1;
        col += 1;
      }
    }
    return pz;
  }

  export linearMap(matPtr: ptr<f64>, outDim: i32, offsetPtr: ptr<f64>): ptr<PolyZonotope> {
    let n: i32 = this.dim;
    let res: ptr<PolyZonotope> = PolyZonotope.create(outDim, this.numFactors, this.numDep, this.numIndep);
    for (let i: i32 = 0; i < outDim; i += 1) {
      let s: f64 = offsetPtr[i] if (offsetPtr as usize) != 0 else 0.0;
      for (let j: i32 = 0; j < n; j += 1) s += matPtr[i * n + j] * this.cPtr[j];
      res.cPtr[i] = s;
    }
    for (let col: i32 = 0; col < this.numDep; col += 1) {
      for (let i: i32 = 0; i < outDim; i += 1) {
        let s: f64 = 0.0;
        for (let j: i32 = 0; j < n; j += 1) s += matPtr[i * n + j] * this.gPtr[col * n + j];
        res.gPtr[col * outDim + i] = s;
      }
      for (let f: i32 = 0; f < this.numFactors; f += 1) {
        res.ePtr[col * this.numFactors + f] = this.ePtr[col * this.numFactors + f];
      }
    }
    for (let col: i32 = 0; col < this.numIndep; col += 1) {
      for (let i: i32 = 0; i < outDim; i += 1) {
        let s: f64 = 0.0;
        for (let j: i32 = 0; j < n; j += 1) s += matPtr[i * n + j] * this.giPtr[col * n + j];
        res.giPtr[col * outDim + i] = s;
      }
    }
    return res;
  }

  export exactAdd(other: ptr<PolyZonotope>): ptr<PolyZonotope> {
    let n: i32 = this.dim;
    let p: i32 = this.numFactors if this.numFactors > other.numFactors else other.numFactors;
    let maxDep: i32 = this.numDep + other.numDep;
    let res: ptr<PolyZonotope> = PolyZonotope.create(n, p, maxDep, this.numIndep + other.numIndep);
    for (let i: i32 = 0; i < n; i += 1) res.cPtr[i] = this.cPtr[i] + other.cPtr[i];

    let outDep: i32 = 0;
    // Copy self dependent terms
    for (let c: i32 = 0; c < this.numDep; c += 1) {
      for (let i: i32 = 0; i < n; i += 1) res.gPtr[outDep * n + i] = this.gPtr[c * n + i];
      for (let f: i32 = 0; f < this.numFactors; f += 1) res.ePtr[outDep * p + f] = this.ePtr[c * this.numFactors + f];
      outDep += 1;
    }
    // Merge other dependent terms
    for (let c: i32 = 0; c < other.numDep; c += 1) {
      let matchIdx: i32 = -1;
      for (let ec: i32 = 0; ec < outDep; ec += 1) {
        let eq: bool = true;
        for (let f: i32 = 0; f < p; f += 1) {
          let eOther: i32 = other.ePtr[c * other.numFactors + f] if f < other.numFactors else 0;
          if (res.ePtr[ec * p + f] != eOther) { eq = false; break; }
        }
        if (eq) { matchIdx = ec; break; }
      }
      if (matchIdx >= 0) {
        for (let i: i32 = 0; i < n; i += 1) {
          res.gPtr[matchIdx * n + i] = res.gPtr[matchIdx * n + i] + other.gPtr[c * n + i];
        }
      } else {
        for (let i: i32 = 0; i < n; i += 1) res.gPtr[outDep * n + i] = other.gPtr[c * n + i];
        for (let f: i32 = 0; f < other.numFactors; f += 1) res.ePtr[outDep * p + f] = other.ePtr[c * other.numFactors + f];
        outDep += 1;
      }
    }
    res.numDep = outDep;

    for (let c: i32 = 0; c < this.numIndep; c += 1) {
      for (let i: i32 = 0; i < n; i += 1) res.giPtr[c * n + i] = this.giPtr[c * n + i];
    }
    for (let c: i32 = 0; c < other.numIndep; c += 1) {
      let dst: i32 = this.numIndep + c;
      for (let i: i32 = 0; i < n; i += 1) res.giPtr[dst * n + i] = other.giPtr[c * n + i];
    }
    return res;
  }

  export toIntervalBox(outLo: ptr<f64>, outHi: ptr<f64>): void {
    let n: i32 = this.dim;
    let p: i32 = this.numFactors;
    for (let i: i32 = 0; i < n; i += 1) {
      outLo[i] = this.cPtr[i];
      outHi[i] = this.cPtr[i];
    }
    for (let col: i32 = 0; col < this.numDep; col += 1) {
      let allEven: bool = true;
      for (let f: i32 = 0; f < p; f += 1) {
        if ((this.ePtr[col * p + f] & 1) == 1) { allEven = false; break; }
      }
      if (allEven) {
        for (let i: i32 = 0; i < n; i += 1) {
          let v: f64 = this.gPtr[col * n + i];
          if (v >= 0.0) outHi[i] = outHi[i] + v;
          else outLo[i] = outLo[i] + v;
        }
      } else {
        for (let i: i32 = 0; i < n; i += 1) {
          let av: f64 = fabs(this.gPtr[col * n + i]);
          outLo[i] = outLo[i] - av;
          outHi[i] = outHi[i] + av;
        }
      }
    }
    for (let col: i32 = 0; col < this.numIndep; col += 1) {
      for (let i: i32 = 0; i < n; i += 1) {
        let av: f64 = fabs(this.giPtr[col * n + i]);
        outLo[i] = outLo[i] - av;
        outHi[i] = outHi[i] + av;
      }
    }
  }
}

// ============================================================================
// 3. Star Sets (High-Dimensional Reachability: c + V * alpha | C * alpha <= d)
// ============================================================================

export struct StarSet {
  dim: i32;
  numBasis: i32;
  numConstraints: i32;
  constraintCap: i32;
  cPtr: ptr<f64>;     // dim
  vPtr: ptr<f64>;     // numBasis * dim
  cMatPtr: ptr<f64>;  // constraintCap * numBasis
  dPtr: ptr<f64>;     // constraintCap
  aLoPtr: ptr<f64>;   // numBasis
  aHiPtr: ptr<f64>;   // numBasis

  export create(dim: i32, numBasis: i32): ptr<StarSet> {
    let n: i32 = dim if dim > 0 else 1;
    let m: i32 = numBasis;
    let s: ptr<StarSet> = stdAlloc(sizeof(StarSet) as i32) as ptr<StarSet>;
    s.dim = n;
    s.numBasis = m;
    s.numConstraints = 0;
    s.constraintCap = 16;
    s.cPtr = stdAlloc(n * 8) as ptr<f64>;
    s.vPtr = stdAlloc((m * n if m * n > 0 else 1) * 8) as ptr<f64>;
    s.cMatPtr = stdAlloc((s.constraintCap * (m if m > 0 else 1)) * 8) as ptr<f64>;
    s.dPtr = stdAlloc(s.constraintCap * 8) as ptr<f64>;
    s.aLoPtr = stdAlloc((m if m > 0 else 1) * 8) as ptr<f64>;
    s.aHiPtr = stdAlloc((m if m > 0 else 1) * 8) as ptr<f64>;
    for (let i: i32 = 0; i < n; i += 1) s.cPtr[i] = 0.0;
    for (let j: i32 = 0; j < m; j += 1) {
      s.aLoPtr[j] = -1.0;
      s.aHiPtr[j] = 1.0;
    }
    return s;
  }

  export fromBox(loPtr: ptr<f64>, hiPtr: ptr<f64>, dim: i32): ptr<StarSet> {
    let m: i32 = 0;
    for (let i: i32 = 0; i < dim; i += 1) {
      if (0.5 * (hiPtr[i] - loPtr[i]) > 1.0e-14) m += 1;
    }
    let s: ptr<StarSet> = StarSet.create(dim, m);
    let col: i32 = 0;
    for (let i: i32 = 0; i < dim; i += 1) {
      s.cPtr[i] = 0.5 * (loPtr[i] + hiPtr[i]);
      let rad: f64 = 0.5 * (hiPtr[i] - loPtr[i]);
      if (rad > 1.0e-14) {
        for (let r: i32 = 0; r < dim; r += 1) s.vPtr[col * dim + r] = 0.0;
        s.vPtr[col * dim + i] = rad;
        col += 1;
      }
    }
    return s;
  }

  export clone(): ptr<StarSet> {
    let c: ptr<StarSet> = StarSet.create(this.dim, this.numBasis);
    c.numConstraints = this.numConstraints;
    if (this.numConstraints > c.constraintCap) {
      c.constraintCap = this.numConstraints;
      c.cMatPtr = stdAlloc(c.constraintCap * (this.numBasis if this.numBasis > 0 else 1) * 8) as ptr<f64>;
      c.dPtr = stdAlloc(c.constraintCap * 8) as ptr<f64>;
    }
    for (let i: i32 = 0; i < this.dim; i += 1) c.cPtr[i] = this.cPtr[i];
    for (let i: i32 = 0; i < this.numBasis * this.dim; i += 1) c.vPtr[i] = this.vPtr[i];
    for (let j: i32 = 0; j < this.numBasis; j += 1) {
      c.aLoPtr[j] = this.aLoPtr[j];
      c.aHiPtr[j] = this.aHiPtr[j];
    }
    for (let k: i32 = 0; k < this.numConstraints; k += 1) {
      c.dPtr[k] = this.dPtr[k];
      for (let j: i32 = 0; j < this.numBasis; j += 1) {
        c.cMatPtr[k * this.numBasis + j] = this.cMatPtr[k * this.numBasis + j];
      }
    }
    return c;
  }

  export linearMap(matPtr: ptr<f64>, outDim: i32): ptr<StarSet> {
    let res: ptr<StarSet> = this.clone();
    res.dim = outDim;
    res.cPtr = stdAlloc(outDim * 8) as ptr<f64>;
    res.vPtr = stdAlloc((this.numBasis * outDim if this.numBasis * outDim > 0 else 1) * 8) as ptr<f64>;
    let inDim: i32 = this.dim;
    for (let i: i32 = 0; i < outDim; i += 1) {
      let s: f64 = 0.0;
      for (let j: i32 = 0; j < inDim; j += 1) s += matPtr[i * inDim + j] * this.cPtr[j];
      res.cPtr[i] = s;
    }
    for (let col: i32 = 0; col < this.numBasis; col += 1) {
      for (let i: i32 = 0; i < outDim; i += 1) {
        let s: f64 = 0.0;
        for (let j: i32 = 0; j < inDim; j += 1) s += matPtr[i * inDim + j] * this.vPtr[col * inDim + j];
        res.vPtr[col * outDim + i] = s;
      }
    }
    return res;
  }

  export intersectHalfspace(hPtr: ptr<f64>, gamma: f64): ptr<StarSet> {
    let res: ptr<StarSet> = this.clone();
    let m: i32 = res.numBasis;
    if (res.numConstraints >= res.constraintCap) {
      let nc: i32 = res.constraintCap * 2;
      let ncm: ptr<f64> = stdAlloc(nc * (m if m > 0 else 1) * 8) as ptr<f64>;
      let nd: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let k: i32 = 0; k < res.numConstraints; k += 1) {
        nd[k] = res.dPtr[k];
        for (let j: i32 = 0; j < m; j += 1) ncm[k * m + j] = res.cMatPtr[k * m + j];
      }
      res.cMatPtr = ncm;
      res.dPtr = nd;
      res.constraintCap = nc;
    }
    let hDotC: f64 = 0.0;
    for (let i: i32 = 0; i < res.dim; i += 1) hDotC += hPtr[i] * res.cPtr[i];
    let kIdx: i32 = res.numConstraints;
    res.dPtr[kIdx] = gamma - hDotC;
    for (let j: i32 = 0; j < m; j += 1) {
      let s: f64 = 0.0;
      for (let i: i32 = 0; i < res.dim; i += 1) s += hPtr[i] * res.vPtr[j * res.dim + i];
      res.cMatPtr[kIdx * m + j] = s;
    }
    res.numConstraints += 1;
    return res;
  }

  export toIntervals(outLo: ptr<f64>, outHi: ptr<f64>): bool {
    let n: i32 = this.dim;
    let m: i32 = this.numBasis;
    let mark: usize = stdArenaMark();
    let effLo: ptr<f64> = stdAlloc((m if m > 0 else 1) * 8) as ptr<f64>;
    let effHi: ptr<f64> = stdAlloc((m if m > 0 else 1) * 8) as ptr<f64>;
    for (let j: i32 = 0; j < m; j += 1) {
      effLo[j] = this.aLoPtr[j];
      effHi[j] = this.aHiPtr[j];
    }
    for (let k: i32 = 0; k < this.numConstraints; k += 1) {
      let nz: i32 = 0;
      let sIdx: i32 = -1;
      for (let j: i32 = 0; j < m; j += 1) {
        if (this.cMatPtr[k * m + j] != 0.0) { sIdx = j; nz += 1; if (nz > 1) break; }
      }
      if (nz == 0 && this.dPtr[k] < 0.0) {
        stdArenaReset(mark);
        return false;
      }
      if (nz == 1 && sIdx >= 0) {
        let cv: f64 = this.cMatPtr[k * m + sIdx];
        let lim: f64 = this.dPtr[k] / cv;
        if (cv > 0.0) { if (lim < effHi[sIdx]) effHi[sIdx] = lim; }
        else { if (lim > effLo[sIdx]) effLo[sIdx] = lim; }
        if (effLo[sIdx] > effHi[sIdx]) {
          stdArenaReset(mark);
          return false;
        }
      }
    }
    for (let i: i32 = 0; i < n; i += 1) {
      let mn: f64 = this.cPtr[i];
      let mx: f64 = this.cPtr[i];
      for (let j: i32 = 0; j < m; j += 1) {
        let coeff: f64 = this.vPtr[j * n + i];
        if (coeff >= 0.0) { mn += coeff * effLo[j]; mx += coeff * effHi[j]; }
        else { mn += coeff * effHi[j]; mx += coeff * effLo[j]; }
      }
      outLo[i] = mn;
      outHi[i] = mx;
    }
    stdArenaReset(mark);
    return true;
  }
}

// ============================================================================
// 4. Dense-Time Quantitative Signal Temporal Logic (STL) Robustness
// ============================================================================

export enum StlOp {
  Predicate = 0,
  Not = 1,
  And = 2,
  Or = 3,
  Always = 4,
  Eventually = 5,
  Until = 6,
}

export enum StlCmp {
  Le = 0,
  Lt = 1,
  Ge = 2,
  Gt = 3,
  Eq = 4,
}

export struct StlResult {
  satisfied: bool;
  robustness: f64;
  violationTime: f64;
  hasViolation: bool;
}

@no_gc
export function stlInterpolate(timesPtr: ptr<f64>, valsPtr: ptr<f64>, len: i32, t: f64): f64 {
  if (len <= 0) return 0.0;
  if (t <= timesPtr[0]) return valsPtr[0];
  if (t >= timesPtr[len - 1]) return valsPtr[len - 1];
  let lo: i32 = 0;
  let hi: i32 = len - 1;
  while (lo <= hi) {
    let mid: i32 = (lo + hi) >> 1;
    if (timesPtr[mid] <= t) {
      if (mid == len - 1 || timesPtr[mid + 1] > t) {
        let t0: f64 = timesPtr[mid];
        let t1: f64 = timesPtr[mid + 1];
        let v0: f64 = valsPtr[mid];
        let v1: f64 = valsPtr[mid + 1];
        if (fabs(t1 - t0) < 1.0e-12) return v0;
        return v0 + ((t - t0) / (t1 - t0)) * (v1 - v0);
      }
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return valsPtr[0];
}

export struct StlMonitor {
  opPtr: ptr<i32>;
  cmpPtr: ptr<i32>;
  varPtr: ptr<i32>;
  threshPtr: ptr<f64>;
  tLoPtr: ptr<f64>;
  tHiPtr: ptr<f64>;
  leftPtr: ptr<i32>;
  rightPtr: ptr<i32>;
  nodeCount: i32;
  nodeCap: i32;

  export create(): ptr<StlMonitor> {
    let m: ptr<StlMonitor> = stdAlloc(sizeof(StlMonitor) as i32) as ptr<StlMonitor>;
    m.nodeCap = 64;
    m.nodeCount = 0;
    m.opPtr = stdAlloc(m.nodeCap * 4) as ptr<i32>;
    m.cmpPtr = stdAlloc(m.nodeCap * 4) as ptr<i32>;
    m.varPtr = stdAlloc(m.nodeCap * 4) as ptr<i32>;
    m.threshPtr = stdAlloc(m.nodeCap * 8) as ptr<f64>;
    m.tLoPtr = stdAlloc(m.nodeCap * 8) as ptr<f64>;
    m.tHiPtr = stdAlloc(m.nodeCap * 8) as ptr<f64>;
    m.leftPtr = stdAlloc(m.nodeCap * 4) as ptr<i32>;
    m.rightPtr = stdAlloc(m.nodeCap * 4) as ptr<i32>;
    return m;
  }

  export addPredicate(varIdx: i32, cmp: StlCmp, threshold: f64): i32 {
    return stlPushNode(this, StlOp.Predicate, cmp, varIdx, threshold, 0.0, 0.0, -1, -1);
  }

  export addNot(child: i32): i32 {
    return stlPushNode(this, StlOp.Not, StlCmp.Le, 0, 0.0, 0.0, 0.0, child, -1);
  }

  export addAnd(left: i32, right: i32): i32 {
    return stlPushNode(this, StlOp.And, StlCmp.Le, 0, 0.0, 0.0, 0.0, left, right);
  }

  export addOr(left: i32, right: i32): i32 {
    return stlPushNode(this, StlOp.Or, StlCmp.Le, 0, 0.0, 0.0, 0.0, left, right);
  }

  export addAlways(tLo: f64, tHi: f64, child: i32): i32 {
    return stlPushNode(this, StlOp.Always, StlCmp.Le, 0, 0.0, tLo, tHi, child, -1);
  }

  export addEventually(tLo: f64, tHi: f64, child: i32): i32 {
    return stlPushNode(this, StlOp.Eventually, StlCmp.Le, 0, 0.0, tLo, tHi, child, -1);
  }

  export addUntil(tLo: f64, tHi: f64, left: i32, right: i32): i32 {
    return stlPushNode(this, StlOp.Until, StlCmp.Le, 0, 0.0, tLo, tHi, left, right);
  }

  // signalsPtr: flat [varIdx * numSteps + stepIdx]
  export evaluate(
    rootIdx: i32,
    timesPtr: ptr<f64>,
    signalsPtr: ptr<f64>,
    numVars: i32,
    numSteps: i32,
  ): StlResult {
    if (numSteps <= 0) {
      return StlResult { satisfied: false, robustness: f64NegInf(), violationTime: 0.0, hasViolation: false };
    }
    let rob0: f64 = stlEvalAt(this, rootIdx, timesPtr[0], timesPtr, signalsPtr, numVars, numSteps);
    let sat: bool = rob0 >= 0.0;
    let violT: f64 = 0.0;
    let hasViol: bool = false;
    if (!sat) {
      for (let i: i32 = 0; i < numSteps; i += 1) {
        let r: f64 = stlEvalAt(this, rootIdx, timesPtr[i], timesPtr, signalsPtr, numVars, numSteps);
        if (r < 0.0) { violT = timesPtr[i]; hasViol = true; break; }
      }
    }
    return StlResult { satisfied: sat, robustness: rob0, violationTime: violT, hasViolation: hasViol };
  }
}

function stlPushNode(
  m: ptr<StlMonitor>,
  op: StlOp,
  cmp: StlCmp,
  varIdx: i32,
  thresh: f64,
  tLo: f64,
  tHi: f64,
  left: i32,
  right: i32,
): i32 {
  if (m.nodeCount >= m.nodeCap) {
    let nc: i32 = m.nodeCap * 2;
    let nop: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let ncmp: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nv: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nth: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    let ntlo: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    let nthi: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    let nl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nr: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < m.nodeCount; i += 1) {
      nop[i] = m.opPtr[i]; ncmp[i] = m.cmpPtr[i]; nv[i] = m.varPtr[i];
      nth[i] = m.threshPtr[i]; ntlo[i] = m.tLoPtr[i]; nthi[i] = m.tHiPtr[i];
      nl[i] = m.leftPtr[i]; nr[i] = m.rightPtr[i];
    }
    m.opPtr = nop; m.cmpPtr = ncmp; m.varPtr = nv;
    m.threshPtr = nth; m.tLoPtr = ntlo; m.tHiPtr = nthi;
    m.leftPtr = nl; m.rightPtr = nr;
    m.nodeCap = nc;
  }
  let id: i32 = m.nodeCount;
  m.opPtr[id] = op as i32;
  m.cmpPtr[id] = cmp as i32;
  m.varPtr[id] = varIdx;
  m.threshPtr[id] = thresh;
  m.tLoPtr[id] = tLo;
  m.tHiPtr[id] = tHi;
  m.leftPtr[id] = left;
  m.rightPtr[id] = right;
  m.nodeCount += 1;
  return id;
}

function stlEvalAt(
  m: ptr<StlMonitor>,
  idx: i32,
  t: f64,
  timesPtr: ptr<f64>,
  signalsPtr: ptr<f64>,
  numVars: i32,
  numSteps: i32,
): f64 {
  if (idx < 0 || idx >= m.nodeCount) return 0.0;
  let op: StlOp = m.opPtr[idx] as StlOp;
  if (op == StlOp.Predicate) {
    let v: i32 = m.varPtr[idx];
    if (v < 0 || v >= numVars) return f64NegInf();
    let sig: ptr<f64> = (signalsPtr as usize + ((v * numSteps * 8) as usize)) as ptr<f64>;
    let val: f64 = stlInterpolate(timesPtr, sig, numSteps, t);
    let th: f64 = m.threshPtr[idx];
    let cmp: StlCmp = m.cmpPtr[idx] as StlCmp;
    if (cmp == StlCmp.Le || cmp == StlCmp.Lt) return th - val;
    if (cmp == StlCmp.Ge || cmp == StlCmp.Gt) return val - th;
    return -fabs(val - th);
  }
  if (op == StlOp.Not) {
    return -stlEvalAt(m, m.leftPtr[idx], t, timesPtr, signalsPtr, numVars, numSteps);
  }
  if (op == StlOp.And) {
    let a: f64 = stlEvalAt(m, m.leftPtr[idx], t, timesPtr, signalsPtr, numVars, numSteps);
    let b: f64 = stlEvalAt(m, m.rightPtr[idx], t, timesPtr, signalsPtr, numVars, numSteps);
    return fmin(a, b);
  }
  if (op == StlOp.Or) {
    let a: f64 = stlEvalAt(m, m.leftPtr[idx], t, timesPtr, signalsPtr, numVars, numSteps);
    let b: f64 = stlEvalAt(m, m.rightPtr[idx], t, timesPtr, signalsPtr, numVars, numSteps);
    return fmax(a, b);
  }
  let tEnd: f64 = timesPtr[numSteps - 1];
  let tStart: f64 = fmin(tEnd, t + m.tLoPtr[idx]);
  let tStop: f64 = fmin(tEnd, t + m.tHiPtr[idx]);
  if (op == StlOp.Always) {
    if (tStart > tStop) return f64PosInf();
    let infR: f64 = stlEvalAt(m, m.leftPtr[idx], tStart, timesPtr, signalsPtr, numVars, numSteps);
    let endR: f64 = stlEvalAt(m, m.leftPtr[idx], tStop, timesPtr, signalsPtr, numVars, numSteps);
    if (endR < infR) infR = endR;
    for (let i: i32 = 0; i < numSteps; i += 1) {
      let tau: f64 = timesPtr[i];
      if (tau > tStart && tau < tStop) {
        let r: f64 = stlEvalAt(m, m.leftPtr[idx], tau, timesPtr, signalsPtr, numVars, numSteps);
        if (r < infR) infR = r;
      }
    }
    return infR;
  }
  if (op == StlOp.Eventually) {
    if (tStart > tStop) return f64NegInf();
    let supR: f64 = stlEvalAt(m, m.leftPtr[idx], tStart, timesPtr, signalsPtr, numVars, numSteps);
    let endR: f64 = stlEvalAt(m, m.leftPtr[idx], tStop, timesPtr, signalsPtr, numVars, numSteps);
    if (endR > supR) supR = endR;
    for (let i: i32 = 0; i < numSteps; i += 1) {
      let tau: f64 = timesPtr[i];
      if (tau > tStart && tau < tStop) {
        let r: f64 = stlEvalAt(m, m.leftPtr[idx], tau, timesPtr, signalsPtr, numVars, numSteps);
        if (r > supR) supR = r;
      }
    }
    return supR;
  }
  if (op == StlOp.Until) {
    if (tStart > tStop) return f64NegInf();
    let supU: f64 = f64NegInf();
    for (let i: i32 = 0; i < numSteps; i += 1) {
      let t2: f64 = timesPtr[i];
      if (t2 < tStart || t2 > tStop) continue;
      let r2: f64 = stlEvalAt(m, m.rightPtr[idx], t2, timesPtr, signalsPtr, numVars, numSteps);
      let infL: f64 = stlEvalAt(m, m.leftPtr[idx], t, timesPtr, signalsPtr, numVars, numSteps);
      for (let j: i32 = 0; j < numSteps; j += 1) {
        let t1: f64 = timesPtr[j];
        if (t1 >= t && t1 <= t2) {
          let rl: f64 = stlEvalAt(m, m.leftPtr[idx], t1, timesPtr, signalsPtr, numVars, numSteps);
          if (rl < infL) infL = rl;
        }
      }
      let cand: f64 = fmin(r2, infL);
      if (cand > supU) supU = cand;
    }
    return supU;
  }
  return 0.0;
}

// ============================================================================
// 5. Counterexample-Guided Inductive Synthesis (CEGIS) Engine
// ============================================================================

export enum CegisStatus {
  Synthesized = 0,
  Unrealizable = 1,
  MaxIterations = 2,
}

export struct CegisLoop {
  candDim: i32;
  cexDim: i32;
  maxIterations: i32;
  iterations: i32;
  status: CegisStatus;
  candPtr: ptr<f64>;
  cexPtr: ptr<f64>; // cexCount * cexDim
  cexCount: i32;
  cexCap: i32;

  export create(candDim: i32, cexDim: i32, maxIterations: i32): ptr<CegisLoop> {
    let cd: i32 = candDim if candDim > 0 else 1;
    let xd: i32 = cexDim if cexDim > 0 else 1;
    let c: ptr<CegisLoop> = stdAlloc(sizeof(CegisLoop) as i32) as ptr<CegisLoop>;
    c.candDim = cd;
    c.cexDim = xd;
    c.maxIterations = maxIterations if maxIterations > 0 else 50;
    c.iterations = 0;
    c.status = CegisStatus.MaxIterations;
    c.candPtr = stdAlloc(cd * 8) as ptr<f64>;
    for (let i: i32 = 0; i < cd; i += 1) c.candPtr[i] = 0.0;
    c.cexCap = 32;
    c.cexCount = 0;
    c.cexPtr = stdAlloc(c.cexCap * xd * 8) as ptr<f64>;
    return c;
  }

  export addCounterexample(cexVecPtr: ptr<f64>): void {
    if (this.cexCount >= this.cexCap) {
      let nc: i32 = this.cexCap * 2;
      let nbuf: ptr<f64> = stdAlloc(nc * this.cexDim * 8) as ptr<f64>;
      for (let i: i32 = 0; i < this.cexCount * this.cexDim; i += 1) nbuf[i] = this.cexPtr[i];
      this.cexPtr = nbuf;
      this.cexCap = nc;
    }
    let off: i32 = this.cexCount * this.cexDim;
    for (let j: i32 = 0; j < this.cexDim; j += 1) this.cexPtr[off + j] = cexVecPtr[j];
    this.cexCount += 1;
  }

  // Synthesize scalar parameter p in [pLo, pHi] satisfying p >= x_i for all counterexamples x_i,
  // and verify over domain [domLo, domHi]: returns Synthesized when p >= domHi.
  export solveThreshold1D(pLo: f64, pHi: f64, domLo: f64, domHi: f64): CegisStatus {
    let lo: f64 = pLo;
    let hi: f64 = pHi;
    this.iterations = 0;
    for (let iter: i32 = 1; iter <= this.maxIterations; iter += 1) {
      this.iterations = iter;
      for (let k: i32 = 0; k < this.cexCount; k += 1) {
        let xk: f64 = this.cexPtr[k * this.cexDim];
        if (xk > lo) lo = xk;
      }
      if (lo > hi) {
        this.status = CegisStatus.Unrealizable;
        return this.status;
      }
      let cand: f64 = 0.5 * (lo + hi);
      this.candPtr[0] = cand;
      // Verify: does cand >= domHi hold? If not, domHi (or midpoint toward domHi) is a counterexample!
      if (cand >= domHi) {
        this.status = CegisStatus.Synthesized;
        return this.status;
      }
      let cexVal: f64 = domHi;
      this.addCounterexample([cexVal] as ptr<f64>);
    }
    this.status = CegisStatus.MaxIterations;
    return this.status;
  }
}

// ============================================================================
// 6. Structural Causal Model (SCM), Do-Calculus, Counterfactuals, & Shapley
// ============================================================================

export enum ScmEqKind {
  Linear = 0,
  Product = 1,
}

export struct ScmGraph {
  numNodes: i32;
  eqKindPtr: ptr<i32>;
  biasPtr: ptr<f64>;
  defNoisePtr: ptr<f64>;

  // Adjacency (parent -> child edges)
  edgeParentPtr: ptr<i32>;
  edgeChildPtr: ptr<i32>;
  edgeWeightPtr: ptr<f64>;
  edgeCount: i32;
  edgeCap: i32;

  topoOrderPtr: ptr<i32>;
  topoLen: i32;

  export create(numNodes: i32): ptr<ScmGraph> {
    let nn: i32 = numNodes if numNodes > 0 else 1;
    let g: ptr<ScmGraph> = stdAlloc(sizeof(ScmGraph) as i32) as ptr<ScmGraph>;
    g.numNodes = nn;
    g.eqKindPtr = stdAlloc(nn * 4) as ptr<i32>;
    g.biasPtr = stdAlloc(nn * 8) as ptr<f64>;
    g.defNoisePtr = stdAlloc(nn * 8) as ptr<f64>;
    for (let i: i32 = 0; i < nn; i += 1) {
      g.eqKindPtr[i] = ScmEqKind.Linear as i32;
      g.biasPtr[i] = 0.0;
      g.defNoisePtr[i] = 0.0;
    }
    g.edgeCap = 64;
    g.edgeCount = 0;
    g.edgeParentPtr = stdAlloc(g.edgeCap * 4) as ptr<i32>;
    g.edgeChildPtr = stdAlloc(g.edgeCap * 4) as ptr<i32>;
    g.edgeWeightPtr = stdAlloc(g.edgeCap * 8) as ptr<f64>;
    g.topoOrderPtr = stdAlloc(nn * 4) as ptr<i32>;
    g.topoLen = 0;
    return g;
  }

  export setNodeConfig(node: i32, kind: ScmEqKind, bias: f64, defaultNoise: f64): void {
    if (node < 0 || node >= this.numNodes) return;
    this.eqKindPtr[node] = kind as i32;
    this.biasPtr[node] = bias;
    this.defNoisePtr[node] = defaultNoise;
  }

  export addEdge(parentNode: i32, childNode: i32, weight: f64): void {
    if (this.edgeCount >= this.edgeCap) {
      let nc: i32 = this.edgeCap * 2;
      let np: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nch: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nw: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < this.edgeCount; i += 1) {
        np[i] = this.edgeParentPtr[i];
        nch[i] = this.edgeChildPtr[i];
        nw[i] = this.edgeWeightPtr[i];
      }
      this.edgeParentPtr = np;
      this.edgeChildPtr = nch;
      this.edgeWeightPtr = nw;
      this.edgeCap = nc;
    }
    this.edgeParentPtr[this.edgeCount] = parentNode;
    this.edgeChildPtr[this.edgeCount] = childNode;
    this.edgeWeightPtr[this.edgeCount] = weight;
    this.edgeCount += 1;
  }

  export buildTopoOrder(): bool {
    let nn: i32 = this.numNodes;
    let mark: usize = stdArenaMark();
    let inDeg: ptr<i32> = stdAlloc(nn * 4) as ptr<i32>;
    let q: ptr<i32> = stdAlloc(nn * 4) as ptr<i32>;
    for (let i: i32 = 0; i < nn; i += 1) inDeg[i] = 0;
    for (let e: i32 = 0; e < this.edgeCount; e += 1) {
      let c: i32 = this.edgeChildPtr[e];
      if (c >= 0 && c < nn) inDeg[c] = inDeg[c] + 1;
    }
    let head: i32 = 0;
    let tail: i32 = 0;
    for (let i: i32 = 0; i < nn; i += 1) {
      if (inDeg[i] == 0) { q[tail] = i; tail += 1; }
    }
    this.topoLen = 0;
    while (head < tail) {
      let u: i32 = q[head];
      head += 1;
      this.topoOrderPtr[this.topoLen] = u;
      this.topoLen += 1;
      for (let e: i32 = 0; e < this.edgeCount; e += 1) {
        if (this.edgeParentPtr[e] == u) {
          let v: i32 = this.edgeChildPtr[e];
          inDeg[v] = inDeg[v] - 1;
          if (inDeg[v] == 0) { q[tail] = v; tail += 1; }
        }
      }
    }
    stdArenaReset(mark);
    return this.topoLen == nn;
  }

  export evaluate(
    interveneMaskPtr: ptr<u8>,
    interveneValsPtr: ptr<f64>,
    noisePtr: ptr<f64>,
    outValsPtr: ptr<f64>,
  ): void {
    if (this.topoLen != this.numNodes) this.buildTopoOrder();
    for (let ti: i32 = 0; ti < this.topoLen; ti += 1) {
      let u: i32 = this.topoOrderPtr[ti];
      if ((interveneMaskPtr as usize) != 0 && interveneMaskPtr[u] != 0) {
        outValsPtr[u] = interveneValsPtr[u];
      } else {
        let noise: f64 = noisePtr[u] if (noisePtr as usize) != 0 else this.defNoisePtr[u];
        outValsPtr[u] = scmEvalNode(this, u, outValsPtr, noise);
      }
    }
  }

  // Abduction -> Action -> Prediction counterfactual query
  export counterfactual(
    factualObsPtr: ptr<f64>,
    hasObsPtr: ptr<u8>,
    interveneMaskPtr: ptr<u8>,
    interveneValsPtr: ptr<f64>,
    outFactualPtr: ptr<f64>,
    outNoisePtr: ptr<f64>,
    outCfPtr: ptr<f64>,
  ): void {
    if (this.topoLen != this.numNodes) this.buildTopoOrder();
    for (let ti: i32 = 0; ti < this.topoLen; ti += 1) {
      let u: i32 = this.topoOrderPtr[ti];
      if ((hasObsPtr as usize) != 0 && hasObsPtr[u] != 0) {
        let base: f64 = scmEvalNode(this, u, factualObsPtr, 0.0);
        outNoisePtr[u] = factualObsPtr[u] - base;
        outFactualPtr[u] = factualObsPtr[u];
      } else {
        outNoisePtr[u] = this.defNoisePtr[u];
        outFactualPtr[u] = scmEvalNode(this, u, outFactualPtr, outNoisePtr[u]);
      }
    }
    this.evaluate(interveneMaskPtr, interveneValsPtr, outNoisePtr, outCfPtr);
  }

  // Exact Shapley causal root-cause attribution (for numCandidates <= 12)
  export shapleyAttribution(
    targetNode: i32,
    candNodesPtr: ptr<i32>,
    numCand: i32,
    anomalyNoisePtr: ptr<f64>,
    outShapleyPtr: ptr<f64>,
  ): void {
    let k: i32 = 12 if numCand > 12 else numCand;
    for (let i: i32 = 0; i < numCand; i += 1) outShapleyPtr[i] = 0.0;
    if (k <= 0) return;

    let totalSubsets: i32 = 1 << k;
    let mark: usize = stdArenaMark();
    let cache: ptr<f64> = stdAlloc(totalSubsets * 8) as ptr<f64>;
    let nBuf: ptr<f64> = stdAlloc(this.numNodes * 8) as ptr<f64>;
    let vBuf: ptr<f64> = stdAlloc(this.numNodes * 8) as ptr<f64>;

    for (let mask: i32 = 0; mask < totalSubsets; mask += 1) {
      for (let i: i32 = 0; i < this.numNodes; i += 1) nBuf[i] = 0.0;
      for (let i: i32 = 0; i < k; i += 1) {
        if ((mask & (1 << i)) != 0) {
          let cn: i32 = candNodesPtr[i];
          nBuf[cn] = anomalyNoisePtr[cn];
        }
      }
      this.evaluate(0 as ptr<u8>, 0 as ptr<f64>, nBuf, vBuf);
      cache[mask] = vBuf[targetNode];
    }

    let kFact: f64 = scmFact(k);
    for (let i: i32 = 0; i < k; i += 1) {
      let bit: i32 = 1 << i;
      let phi: f64 = 0.0;
      for (let mask: i32 = 0; mask < totalSubsets; mask += 1) {
        if ((mask & bit) != 0) continue;
        let pop: i32 = 0;
        let mm: i32 = mask;
        while (mm > 0) { mm = mm & (mm - 1); pop += 1; }
        let w: f64 = (scmFact(pop) * scmFact(k - pop - 1)) / kFact;
        phi += w * (cache[mask | bit] - cache[mask]);
      }
      outShapleyPtr[i] = phi;
    }
    stdArenaReset(mark);
  }

  // Bayes-Ball d-separation check: is x d-separated from y given conditioning set zMaskPtr?
  export isDSeparated(x: i32, y: i32, zMaskPtr: ptr<u8>): bool {
    let nn: i32 = this.numNodes;
    if (x < 0 || y < 0 || x >= nn || y >= nn) return true;
    let mark: usize = stdArenaMark();

    let zAnc: ptr<u8> = stdAlloc(nn) as ptr<u8>;
    let stack: ptr<i32> = stdAlloc(nn * 4) as ptr<i32>;
    let top: i32 = 0;
    for (let i: i32 = 0; i < nn; i += 1) {
      zAnc[i] = zMaskPtr[i];
      if (zMaskPtr[i] != 0) { stack[top] = i; top += 1; }
    }
    while (top > 0) {
      top -= 1;
      let cur: i32 = stack[top];
      for (let e: i32 = 0; e < this.edgeCount; e += 1) {
        if (this.edgeChildPtr[e] == cur) {
          let p: i32 = this.edgeParentPtr[e];
          if (zAnc[p] == 0) { zAnc[p] = 1; stack[top] = p; top += 1; }
        }
      }
    }

    // BFS queue of (node, dir: 0=up, 1=down)
    let visUp: ptr<u8> = stdAlloc(nn) as ptr<u8>;
    let visDn: ptr<u8> = stdAlloc(nn) as ptr<u8>;
    for (let i: i32 = 0; i < nn; i += 1) { visUp[i] = 0; visDn[i] = 0; }
    let qNode: ptr<i32> = stdAlloc(nn * 4 * 2) as ptr<i32>;
    let qDir: ptr<i32> = stdAlloc(nn * 4 * 2) as ptr<i32>;
    let qh: i32 = 0;
    let qt: i32 = 0;
    qNode[qt] = x; qDir[qt] = 0; qt += 1;
    qNode[qt] = x; qDir[qt] = 1; qt += 1;

    while (qh < qt) {
      let node: i32 = qNode[qh];
      let dir: i32 = qDir[qh];
      qh += 1;
      if (dir == 0) {
        if (visUp[node] != 0) continue;
        visUp[node] = 1;
      } else {
        if (visDn[node] != 0) continue;
        visDn[node] = 1;
      }
      if (node == y) {
        stdArenaReset(mark);
        return false;
      }
      let inZ: bool = zMaskPtr[node] != 0;
      if (dir == 0 && !inZ) {
        for (let e: i32 = 0; e < this.edgeCount; e += 1) {
          if (this.edgeChildPtr[e] == node) { qNode[qt] = this.edgeParentPtr[e]; qDir[qt] = 0; qt += 1; }
          if (this.edgeParentPtr[e] == node) { qNode[qt] = this.edgeChildPtr[e]; qDir[qt] = 1; qt += 1; }
        }
      } else if (dir == 1) {
        if (!inZ) {
          for (let e: i32 = 0; e < this.edgeCount; e += 1) {
            if (this.edgeParentPtr[e] == node) { qNode[qt] = this.edgeChildPtr[e]; qDir[qt] = 1; qt += 1; }
          }
        }
        if (inZ || zAnc[node] != 0) {
          for (let e: i32 = 0; e < this.edgeCount; e += 1) {
            if (this.edgeChildPtr[e] == node) { qNode[qt] = this.edgeParentPtr[e]; qDir[qt] = 0; qt += 1; }
          }
        }
      }
    }
    stdArenaReset(mark);
    return true;
  }
}

function scmEvalNode(g: ptr<ScmGraph>, u: i32, vals: ptr<f64>, noise: f64): f64 {
  let kind: ScmEqKind = g.eqKindPtr[u] as ScmEqKind;
  if (kind == ScmEqKind.Product) {
    let prod: f64 = 1.0;
    let hasP: bool = false;
    for (let e: i32 = 0; e < g.edgeCount; e += 1) {
      if (g.edgeChildPtr[e] == u) {
        hasP = true;
        prod = prod * (g.edgeWeightPtr[e] * vals[g.edgeParentPtr[e]]);
      }
    }
    return (prod if hasP else 0.0) + g.biasPtr[u] + noise;
  }
  let acc: f64 = g.biasPtr[u] + noise;
  for (let e: i32 = 0; e < g.edgeCount; e += 1) {
    if (g.edgeChildPtr[e] == u) {
      acc += g.edgeWeightPtr[e] * vals[g.edgeParentPtr[e]];
    }
  }
  return acc;
}

function scmFact(n: i32): f64 {
  let r: f64 = 1.0;
  for (let i: i32 = 2; i <= n; i += 1) r = r * (i as f64);
  return r;
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Octagon Abstract Domain (+/- x_i +/- x_j <= c) with Strong Floyd-Warshall + Mine closure.
// Ported from packages/compiler/std/verify/octagon.ms for native stage0-compatible compilation.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import { FarkasTerm, verifyOctFarkasCert } from "./cert";

export const OCT_INF: i32 = 1000000000;
export const MAX_OCT_VARS: i32 = 24;
const MAX_OCT_HYPS: i32 = 256;

const PRED_BASE: i32 = 0;
const PRED_FW: i32 = 1;
const PRED_MINE: i32 = 2;

function floorDiv2(val: i32): i32 {
  if (val >= 0) return val / 2;
  return (val - 1) / 2;
}

export class Octagon {
  numVars: i32;
  dim: i32;
  varCount: i32;
  mat: i32*;
  predKind: i32*;
  predK: i32*;
  hypI: i32*;
  hypJ: i32*;
  hypC: i32*;
  hypCount: i32;
  conflictNode: i32;
  lastSlack: i32;
  varPtrs: usize*;
  varLens: i32*;
  joinMap: i32*;

  constructor(maxVars: i32) {
    let nv: i32 = maxVars if maxVars > 0 else 1;
    let dim: i32 = nv * 2;
    this.numVars = nv;
    this.dim = dim;
    this.varCount = 0;
    unsafe { this.mat = alloc((dim * dim * 4) as usize) as i32*;
    this.predKind = alloc((dim * dim * 4) as usize) as i32*;
    this.predK = alloc((dim * dim * 4) as usize) as i32*;
    this.hypI = alloc((MAX_OCT_HYPS * 4) as usize) as i32*;
    this.hypJ = alloc((MAX_OCT_HYPS * 4) as usize) as i32*;
    this.hypC = alloc((MAX_OCT_HYPS * 4) as usize) as i32*; }
    this.hypCount = 0;
    this.conflictNode = -1;
    this.lastSlack = 0;
    unsafe { this.varPtrs = alloc((nv * 8) as usize) as usize*;
    this.varLens = alloc((nv * 4) as usize) as i32*;
    this.joinMap = alloc((nv * 4) as usize) as i32*; }
    let m: i32* = this.mat;
    let pk: i32* = this.predKind;
    let pnode: i32* = this.predK;
    let i: i32 = 0;
    while (i < dim) {
      let j: i32 = 0;
      while (j < dim) {
        let idx = i * dim + j;
        unsafe { m[idx] = 0 if i == j else OCT_INF;
        pk[idx] = PRED_BASE;
        pnode[idx] = -1; }
        j += 1;
      }
      i += 1;
    }
  }

  recordHyp(i: i32, j: i32, c: i32): i32 {
    if (this.hypCount >= MAX_OCT_HYPS) return -1;
    let id = this.hypCount;
    unsafe { this.hypI[id] = i;
    this.hypJ[id] = j;
    this.hypC[id] = c; }
    this.hypCount = id + 1;
    return id;
  }

  snapshotHyps(): void {
    this.hypCount = 0;
    this.conflictNode = -1;
    let activeDim = this.varCount * 2;
    let d = this.dim;
    let m: i32* = this.mat;
    let pk: i32* = this.predKind;
    let pnode: i32* = this.predK;
    let halfInf = OCT_INF / 2;
    let r: i32 = 0;
    while (r < activeDim) {
      let c: i32 = 0;
      while (c < activeDim) {
        let idx = r * d + c;
        unsafe { pk[idx] = PRED_BASE;
        if (r != c && m[idx] < halfInf) {
          pnode[idx] = this.recordHyp(r, c, m[idx]);
        } else {
          pnode[idx] = -1;
        } }
        c += 1;
      }
      r += 1;
    }
  }

  findVar(name: String): i32 {
    let i: i32 = 0;
    while (i < this.varCount) {
      unsafe { if (bytesSliceEqual(this.varPtrs[i], this.varLens[i] as usize, name.data as usize, name.len as usize)) {
        return i;
      } }
      i += 1;
    }
    return -1;
  }

  internVar(name: String): i32 {
    let existing = this.findVar(name);
    if (existing >= 0) return existing;
    if (this.varCount >= this.numVars) return -1;
    let idx = this.varCount;
    unsafe { this.varPtrs[idx] = name.data as usize;
    this.varLens[idx] = name.len as i32; }
    this.varCount = idx + 1;
    return idx;
  }

  reset(): void {
    let oldDim = this.varCount * 2;
    let d = this.dim;
    let m: i32* = this.mat;
    let pk: i32* = this.predKind;
    let pnode: i32* = this.predK;
    let i: i32 = 0;
    while (i < oldDim) {
      let j: i32 = 0;
      while (j < oldDim) {
        let idx = i * d + j;
        unsafe { m[idx] = 0 if i == j else OCT_INF;
        pk[idx] = PRED_BASE;
        pnode[idx] = -1; }
        j += 1;
      }
      i += 1;
    }
    this.varCount = 0;
    this.hypCount = 0;
    this.conflictNode = -1;
    this.lastSlack = 0;
  }

  copyFrom(src: Octagon): void {
    this.reset();
    this.varCount = src.varCount;
    this.hypCount = src.hypCount;
    this.conflictNode = src.conflictNode;
    this.lastSlack = src.lastSlack;
    let i: i32 = 0;
    while (i < src.varCount) {
      unsafe { this.varPtrs[i] = src.varPtrs[i];
      this.varLens[i] = src.varLens[i]; }
      i += 1;
    }
    let h: i32 = 0;
    while (h < src.hypCount) {
      unsafe { this.hypI[h] = src.hypI[h];
      this.hypJ[h] = src.hypJ[h];
      this.hypC[h] = src.hypC[h]; }
      h += 1;
    }
    let activeDim = src.varCount * 2;
    let d = this.dim;
    let sd = src.dim;
    let r: i32 = 0;
    while (r < activeDim) {
      let c: i32 = 0;
      while (c < activeDim) {
        let dstIdx = r * d + c;
        let srcIdx = r * sd + c;
        unsafe { this.mat[dstIdx] = src.mat[srcIdx];
        this.predKind[dstIdx] = src.predKind[srcIdx];
        this.predK[dstIdx] = src.predK[srcIdx]; }
        c += 1;
      }
      r += 1;
    }
  }

  clone(): Octagon {
    let copy = new Octagon(this.numVars);
    copy.copyFrom(this);
    return copy;
  }

  addConstraint(i: i32, j: i32, c: i32): void {
    if (i < 0 || j < 0 || i >= this.dim || j >= this.dim) return;
    let m: i32* = this.mat;
    let d = this.dim;
    let idx1 = i * d + j;
    let bi = j ^ 1;
    let bj = i ^ 1;
    let idx2 = bi * d + bj;
    unsafe { let imp1 = c < m[idx1];
    let imp2 = c < m[idx2];
    if (!imp1 && !imp2) return;
    let hid = this.recordHyp(i, j, c);
    if (imp1) {
      m[idx1] = c;
      this.predKind[idx1] = PRED_BASE;
      this.predK[idx1] = hid;
    }
    if (imp2) {
      m[idx2] = c;
      this.predKind[idx2] = PRED_BASE;
      this.predK[idx2] = hid;
    } }
  }

  // x_v <= c  =>  +x_v - (-x_v) <= 2*c
  addUpper(v: i32, c: i32): void {
    if (v < 0 || v >= this.numVars) return;
    this.addConstraint(v * 2 + 1, v * 2, c * 2);
  }

  // x_v >= c  =>  -x_v - (+x_v) <= -2*c
  addLower(v: i32, c: i32): void {
    if (v < 0 || v >= this.numVars) return;
    this.addConstraint(v * 2, v * 2 + 1, -2 * c);
  }

  // x_v - x_u <= c
  addDiff(v: i32, u: i32, c: i32): void {
    if (v < 0 || u < 0 || v >= this.numVars || u >= this.numVars) return;
    this.addConstraint(u * 2, v * 2, c);
  }

  // x_v + x_u <= c
  addSumUpper(v: i32, u: i32, c: i32): void {
    if (v < 0 || u < 0 || v >= this.numVars || u >= this.numVars) return;
    this.addConstraint(u * 2 + 1, v * 2, c);
  }

  // x_v + x_u >= c  =>  -x_v - x_u <= -c
  addSumLower(v: i32, u: i32, c: i32): void {
    if (v < 0 || u < 0 || v >= this.numVars || u >= this.numVars) return;
    this.addConstraint(u * 2, v * 2 + 1, -c);
  }

  get(i: i32, j: i32): i32 {
    if (i < 0 || j < 0 || i >= this.dim || j >= this.dim) return OCT_INF;
    unsafe { return this.mat[i * this.dim + j]; }
  }

  upperBound(v: i32): i32 {
    if (v < 0 || v >= this.varCount) return OCT_INF;
    let raw = this.get(v * 2 + 1, v * 2);
    if (raw >= OCT_INF / 2) return OCT_INF;
    return floorDiv2(raw);
  }

  lowerBound(v: i32): i32 {
    if (v < 0 || v >= this.varCount) return -OCT_INF;
    let raw = this.get(v * 2, v * 2 + 1);
    if (raw >= OCT_INF / 2) return -OCT_INF;
    return -floorDiv2(raw);
  }

  forgetVar(v: i32): void {
    if (v < 0 || v >= this.varCount) return;
    // Preserve transitive facts among other variables before forgetting `v`.
    this.close();
    let d = this.dim;
    let m: i32* = this.mat;
    let activeDim = this.varCount * 2;
    let p = v * 2;
    let n = p + 1;
    let i: i32 = 0;
    while (i < activeDim) {
      if (i != p) {
        unsafe { m[i * d + p] = OCT_INF;
        m[p * d + i] = OCT_INF; }
      }
      if (i != n) {
        unsafe { m[i * d + n] = OCT_INF;
        m[n * d + i] = OCT_INF; }
      }
      i += 1;
    }
    unsafe { m[p * d + p] = 0;
    m[n * d + n] = 0; }
    this.snapshotHyps();
  }

  // Strong Floyd-Warshall + Mine tightening closure over active variables only.
  // Returns false if the constraints are inconsistent, recording `conflictNode`.
  close(): bool {
    let activeDim = this.varCount * 2;
    let d = this.dim;
    let m: i32* = this.mat;
    let pk: i32* = this.predKind;
    let pnode: i32* = this.predK;
    let halfInf = OCT_INF / 2;
    this.conflictNode = -1;

    let k: i32 = 0;
    while (k < activeDim) {
      let i: i32 = 0;
      while (i < activeDim) {
        unsafe { let mik = m[i * d + k];
        if (mik < halfInf) {
          let rowI = i * d;
          let rowK = k * d;
          let j: i32 = 0;
          while (j < activeDim) {
            let mkj = m[rowK + j];
            if (mkj < halfInf) {
              let cand = mik + mkj;
              let idx = rowI + j;
              if (cand < m[idx]) {
                m[idx] = cand;
                pk[idx] = PRED_FW;
                pnode[idx] = k;
                if (i == j && cand < 0) {
                  this.conflictNode = i;
                  return false;
                }
              }
            }
            j += 1;
          }
        } }
        i += 1;
      }
      k += 1;
    }

    let i: i32 = 0;
    while (i < activeDim) {
      unsafe { let bi = m[i * d + (i ^ 1)];
      if (bi < halfInf) {
        let j: i32 = 0;
        while (j < activeDim) {
          let bj = m[(j ^ 1) * d + j];
          if (bj < halfInf) {
            let tightened = floorDiv2(bi + bj);
            let idx = i * d + j;
            if (tightened < m[idx]) {
              m[idx] = tightened;
              pk[idx] = PRED_MINE;
              pnode[idx] = -1;
              if (i == j && tightened < 0) {
                this.conflictNode = i;
                return false;
              }
            }
          }
          j += 1;
        }
      } }
      i += 1;
    }

    i = 0;
    while (i < activeDim) {
      unsafe { if (m[i * d + i] < 0) {
        this.conflictNode = i;
        return false;
      } }
      i += 1;
    }
    return true;
  }

  traceFarkasEdge(
    i: i32,
    j: i32,
    mult: i32,
    acc: FarkasTerm?,
    slackOut: i32*,
    okOut: i32*,
    depth: i32
  ): FarkasTerm? {
    unsafe { if (okOut[0] == 0 || depth > 48 || mult <= 0) {
      okOut[0] = 0;
      return acc;
    } }
    let idx = i * this.dim + j;
    unsafe { let kind = this.predKind[idx];
    if (kind == PRED_BASE) {
      let hid = this.predK[idx];
      if (hid < 0) {
        if (i == j) return acc;
        okOut[0] = 0;
        return acc;
      }
      return new FarkasTerm(hid, mult, acc);
    }
    if (kind == PRED_FW) {
      let k = this.predK[idx];
      let a1 = this.traceFarkasEdge(i, k, mult, acc, slackOut, okOut, depth + 1);
      return this.traceFarkasEdge(k, j, mult, a1, slackOut, okOut, depth + 1);
    }
    if (kind == PRED_MINE) {
      if ((mult & 1) != 0) {
        okOut[0] = 0;
        return acc;
      }
      let half = mult / 2;
      slackOut[0] = slackOut[0] + half;
      let a1 = this.traceFarkasEdge(i, i ^ 1, half, acc, slackOut, okOut, depth + 1);
      return this.traceFarkasEdge(j ^ 1, j, half, a1, slackOut, okOut, depth + 1);
    }
    okOut[0] = 0; }
    return acc;
  }

  // Extract a Farkas refutation certificate for the detected conflict (`conflictNode`)
  // and independently verify it with `verifyOctFarkasCert`. Returns null if verification fails.
  extractVerifiedFarkas(rhsOut: i32*): FarkasTerm? {
    unsafe { rhsOut[0] = 0; }
    if (this.conflictNode < 0 || this.varCount <= 0) return null;
    unsafe { let slackOut = alloc(4 as usize) as i32*;
    let okOut = alloc(4 as usize) as i32*;
    // First try weight 1 (pure Floyd-Warshall); if Mine tightening was used, retry with weight 4.
    let attempt: i32 = 0;
    while (attempt < 2) {
      let initMult: i32 = 1 if attempt == 0 else 4;
      slackOut[0] = 0;
      okOut[0] = 1;
      let terms = this.traceFarkasEdge(this.conflictNode, this.conflictNode, initMult, null, slackOut, okOut, 0);
      if (okOut[0] != 0 && terms != null) {
        if (verifyOctFarkasCert(this.hypI, this.hypJ, this.hypC, this.hypCount, this.varCount, terms, slackOut[0], rhsOut)) {
          this.lastSlack = slackOut[0];
          return terms;
        }
      }
      attempt += 1;
    } }
    return null;
  }

  // Pointwise max (lub) over variables present in `this`, writing into `dst` without allocating.
  joinInto(other: Octagon, dst: Octagon): void {
    dst.reset();
    dst.varCount = this.varCount;
    let map = dst.joinMap;
    let i: i32 = 0;
    while (i < this.varCount) {
      unsafe { dst.varPtrs[i] = this.varPtrs[i];
      dst.varLens[i] = this.varLens[i];
      map[i] = other.findVar(String.new(this.varPtrs[i], this.varLens[i] as isize)); }
      i += 1;
    }
    let d = dst.dim;
    let ad = this.dim;
    let od = other.dim;
    let rm: i32* = dst.mat;
    let am: i32* = this.mat;
    let om: i32* = other.mat;
    let v1: i32 = 0;
    while (v1 < this.varCount) {
      unsafe { let ov1 = map[v1];
      let v2: i32 = 0;
      while (v2 < this.varCount) {
        let ov2 = map[v2];
        let s1: i32 = 0;
        while (s1 < 2) {
          let s2: i32 = 0;
          while (s2 < 2) {
            let ri = v1 * 2 + s1;
            let rj = v2 * 2 + s2;
            if (ri == rj) {
              rm[ri * d + rj] = 0;
            } else {
              let va = am[ri * ad + rj];
              let vb = OCT_INF;
              if (ov1 >= 0 && ov2 >= 0) {
                vb = om[(ov1 * 2 + s1) * od + (ov2 * 2 + s2)];
              }
              let mx = va if va > vb else vb;
              if (mx >= OCT_INF / 2) mx = OCT_INF;
              rm[ri * d + rj] = mx;
            }
            s2 += 1;
          }
          s1 += 1;
        }
        v2 += 1;
      } }
      v1 += 1;
    }
    dst.snapshotHyps();
  }

  // Pointwise max (lub) over variables present in `this`, remapping indices from `other`.
  joinWith(other: Octagon): Octagon {
    let res = new Octagon(this.numVars);
    this.joinInto(other, res);
    return res;
  }

  widenWith(next: Octagon): Octagon {
    let res = this.clone();
    let d = this.dim;
    let rm: i32* = res.mat;
    let pm: i32* = this.mat;
    let i: i32 = 0;
    while (i < this.varCount) {
      unsafe { let oi = next.findVar(String.new(this.varPtrs[i], this.varLens[i] as isize));
      let j: i32 = 0;
      while (j < this.varCount) {
        let oj = next.findVar(String.new(this.varPtrs[j], this.varLens[j] as isize));
        let s1: i32 = 0;
        while (s1 < 2) {
          let s2: i32 = 0;
          while (s2 < 2) {
            let ri = i * 2 + s1;
            let rj = j * 2 + s2;
            if (ri != rj) {
              let pv = pm[ri * d + rj];
              let nv = OCT_INF;
              if (oi >= 0 && oj >= 0) {
                nv = next.mat[(oi * 2 + s1) * next.dim + (oj * 2 + s2)];
              }
              rm[ri * d + rj] = OCT_INF if nv > pv else pv;
            }
            s2 += 1;
          }
          s1 += 1;
        }
        j += 1;
      } }
      i += 1;
    }
    res.snapshotHyps();
    return res;
  }
}

// ─── Affine Index & Octagon DBM Disjointness Proofs ──────────────────────────

export class AffineIndex {
  coeff: i32;
  offset: i32;
  hasInner: bool;
  innerCoeff: i32;
  innerLo: i32;
  innerHi: i32;

  constructor(coeff: i32, offset: i32) {
    this.coeff = coeff;
    this.offset = offset;
    this.hasInner = false;
    this.innerCoeff = 0;
    this.innerLo = 0;
    this.innerHi = 0;
  }

  setInner(innerCoeff: i32, innerLo: i32, innerHi: i32): void {
    this.hasInner = true;
    this.innerCoeff = innerCoeff;
    this.innerLo = innerLo;
    this.innerHi = innerHi;
  }
}

function octAbs64(v: i64): i64 {
  return (-v) if v < (0 as i64) else v;
}

function octGcd64(a: i64, b: i64): i64 {
  let x = octAbs64(a);
  let y = octAbs64(b);
  while (y != (0 as i64)) {
    let t = x % y;
    x = y;
    y = t;
  }
  return x;
}

// Exact mathematical floor(num / den) for den > 0.
function octFloorDiv64(num: i64, den: i64): i64 {
  let q = num / den;
  let r = num % den;
  if (r != (0 as i64) && num < (0 as i64)) {
    q = q - (1 as i64);
  }
  return q;
}

// Exact mathematical ceil(num / den) for den > 0.
function octCeilDiv64(num: i64, den: i64): i64 {
  let q = num / den;
  let r = num % den;
  if (r != (0 as i64) && num > (0 as i64)) {
    q = q + (1 as i64);
  }
  return q;
}

function octInSafeRange(v: i64): bool {
  let lim = (OCT_INF / 4) as i64;
  return v >= -lim && v <= lim;
}

// Checks via Octagon DBM whether the conjunction:
//   (lo <= i <= hi - 1 && lo <= j <= hi - 1 if hasBounds)
//   && (dLo <= i - j <= dHi)   (if hasDiff)
//   && (sVal == i + j)         (if hasSum)
//   && (i != j)
// is UNSAT (returns true when provably disjoint / infeasible).
function octCheckDisjointBranches(
  iVar: String,
  jVar: String,
  hasBounds: bool,
  lo: i32,
  hi: i32,
  hasDiff: bool,
  dLo: i32,
  dHi: i32,
  hasSum: bool,
  sVal: i32
): bool {
  let branch = 0;
  while (branch < 2) {
    let oct = new Octagon(4);
    let iv = oct.internVar(iVar);
    let jv = oct.internVar(jVar);
    if (iv < 0 || jv < 0 || iv == jv) return false;
    if (hasBounds) {
      oct.addLower(iv, lo);
      oct.addUpper(iv, hi - 1);
      oct.addLower(jv, lo);
      oct.addUpper(jv, hi - 1);
    }
    if (hasDiff) {
      // dLo <= i - j <= dHi
      oct.addDiff(iv, jv, dHi);
      oct.addDiff(jv, iv, -dLo);
    }
    if (hasSum) {
      oct.addSumUpper(iv, jv, sVal);
      oct.addSumLower(iv, jv, sVal);
    }
    if (branch == 0) {
      // i < j  =>  i - j <= -1
      oct.addDiff(iv, jv, -1);
    } else {
      // j < i  =>  j - i <= -1
      oct.addDiff(jv, iv, -1);
    }
    // If branch is SAT (close() returns true), overlap is feasible.
    if (oct.close()) return false;
    branch += 1;
  }
  return true;
}

// Proves via GCD test + Octagon DBM feasibility whether two affine accesses
//   a1 * iVar + b1 == a2 * jVar + b2
// are UNSAT (provably disjoint) under:
//   iVar != jVar && (lo <= iVar < hi && lo <= jVar < hi if hasBounds).
// Returns true iff provably disjoint (UNSAT).
export function proveArrayIndicesDisjoint(
  iVar: String,
  jVar: String,
  a1: i32,
  b1: i32,
  a2: i32,
  b2: i32,
  hasBounds: bool,
  lo: i32,
  hi: i32
): bool {
  if (hasBounds && hi <= lo + 1) {
    // At most one iteration exists: iVar != jVar is vacuously UNSAT.
    return true;
  }
  let la1 = a1 as i64;
  let lb1 = b1 as i64;
  let la2 = a2 as i64;
  let lb2 = b2 as i64;
  let rhs = lb2 - lb1;

  // Both constant / loop-invariant.
  if (la1 == (0 as i64) && la2 == (0 as i64)) {
    return rhs != (0 as i64);
  }

  // Linear Diophantine GCD test: a1 * i - a2 * j == b2 - b1.
  let g = octGcd64(la1, la2);
  if (g > (0 as i64) && (rhs % g) != (0 as i64)) {
    return true;
  }

  // Interval non-overlap test when iteration bounds are known.
  if (hasBounds) {
    let lLo = lo as i64;
    let lHi = (hi - 1) as i64;
    let v1a = la1 * lLo + lb1;
    let v1b = la1 * lHi + lb1;
    let min1 = v1a if v1a < v1b else v1b;
    let max1 = v1b if v1a < v1b else v1a;
    let v2a = la2 * lLo + lb2;
    let v2b = la2 * lHi + lb2;
    let min2 = v2a if v2a < v2b else v2b;
    let max2 = v2b if v2a < v2b else v2a;
    if (max1 < min2 || max2 < min1) {
      return true;
    }
  }

  if (hasBounds && (!octInSafeRange(lo as i64) || !octInSafeRange((hi - 1) as i64))) {
    return false;
  }

  // Same stride: a1 * (i - j) == b2 - b1  =>  i - j == d.
  if (la1 == la2 && la1 != (0 as i64)) {
    if ((rhs % la1) != (0 as i64)) return true;
    let d = rhs / la1;
    if (!octInSafeRange(d)) return false;
    let di = d as i32;
    return octCheckDisjointBranches(iVar, jVar, hasBounds, lo, hi, true, di, di, false, 0);
  }

  // Opposite stride: a1 * (i + j) == b2 - b1  =>  i + j == s.
  if (la1 == -la2 && la1 != (0 as i64)) {
    if ((rhs % la1) != (0 as i64)) return true;
    let s = rhs / la1;
    if (!octInSafeRange(s)) return false;
    let si = s as i32;
    return octCheckDisjointBranches(iVar, jVar, hasBounds, lo, hi, false, 0, 0, true, si);
  }

  return false;
}

// Convenience wrapper using canonical variable names "i" and "j".
export function proveAffineIndicesDisjoint(
  a1: i32,
  b1: i32,
  a2: i32,
  b2: i32,
  hasBounds: bool,
  lo: i32,
  hi: i32
): bool {
  return proveArrayIndicesDisjoint(
    String.fromCString("i" as usize),
    String.fromCString("j" as usize),
    a1,
    b1,
    a2,
    b2,
    hasBounds,
    lo,
    hi
  );
}

// Proves whether two sliced affine accesses:
//   e1: a1 * i + c1 * k1 + b1   (k1 in [lo1, hi1) if e1.hasInner)
//   e2: a2 * j + c2 * k2 + b2   (k2 in [lo2, hi2) if e2.hasInner)
// are provably disjoint (UNSAT) for all i != j in [lo, hi) (when hasBounds).
export function proveSlicedIndicesDisjoint(
  e1: AffineIndex,
  e2: AffineIndex,
  hasBounds: bool,
  lo: i32,
  hi: i32
): bool {
  if (!e1.hasInner && !e2.hasInner) {
    return proveAffineIndicesDisjoint(e1.coeff, e1.offset, e2.coeff, e2.offset, hasBounds, lo, hi);
  }
  if (hasBounds && hi <= lo + 1) {
    return true;
  }

  let la1 = e1.coeff as i64;
  let la2 = e2.coeff as i64;
  let lb1 = e1.offset as i64;
  let lb2 = e2.offset as i64;

  // Inner term intervals: t1 = c1 * k1, t2 = c2 * k2.
  let t1Lo: i64 = 0 as i64;
  let t1Hi: i64 = 0 as i64;
  let lc1: i64 = 0 as i64;
  if (e1.hasInner) {
    if (e1.innerHi <= e1.innerLo) return true; // empty inner loop => no access
    lc1 = e1.innerCoeff as i64;
    let p1 = lc1 * (e1.innerLo as i64);
    let p2 = lc1 * ((e1.innerHi - 1) as i64);
    t1Lo = p1 if p1 < p2 else p2;
    t1Hi = p2 if p1 < p2 else p1;
  }

  let t2Lo: i64 = 0 as i64;
  let t2Hi: i64 = 0 as i64;
  let lc2: i64 = 0 as i64;
  if (e2.hasInner) {
    if (e2.innerHi <= e2.innerLo) return true;
    lc2 = e2.innerCoeff as i64;
    let q1 = lc2 * (e2.innerLo as i64);
    let q2 = lc2 * ((e2.innerHi - 1) as i64);
    t2Lo = q1 if q1 < q2 else q2;
    t2Hi = q2 if q1 < q2 else q1;
  }

  // Generalized GCD test: a1 * i - a2 * j + c1 * k1 - c2 * k2 == b2 - b1.
  let rhs = lb2 - lb1;
  let g = octGcd64(octGcd64(la1, la2), octGcd64(lc1, lc2));
  if (g > (0 as i64) && (rhs % g) != (0 as i64)) {
    return true;
  }

  // Outer-loop interval non-overlap test when bounds are known.
  if (hasBounds) {
    let lLo = lo as i64;
    let lHi = (hi - 1) as i64;
    let u1a = la1 * lLo;
    let u1b = la1 * lHi;
    let min1 = (u1a if u1a < u1b else u1b) + lb1 + t1Lo;
    let max1 = (u1b if u1a < u1b else u1a) + lb1 + t1Hi;
    let u2a = la2 * lLo;
    let u2b = la2 * lHi;
    let min2 = (u2a if u2a < u2b else u2b) + lb2 + t2Lo;
    let max2 = (u2b if u2a < u2b else u2a) + lb2 + t2Hi;
    if (max1 < min2 || max2 < min1) {
      return true;
    }
  }

  // Same non-zero outer stride:
  //   a1 * (i - j) == (b2 + t2) - (b1 + t1)  in [rLo, rHi].
  if (la1 == la2 && la1 != (0 as i64)) {
    let rLo = rhs + t2Lo - t1Hi;
    let rHi = rhs + t2Hi - t1Lo;
    let absA = octAbs64(la1);
    let dLo: i64 = 0 as i64;
    let dHi: i64 = 0 as i64;
    if (la1 > (0 as i64)) {
      dLo = octCeilDiv64(rLo, absA);
      dHi = octFloorDiv64(rHi, absA);
    } else {
      dLo = octCeilDiv64(-rHi, absA);
      dHi = octFloorDiv64(-rLo, absA);
    }
    if (dLo > dHi) {
      return true;
    }
    if (!octInSafeRange(dLo) || !octInSafeRange(dHi)) {
      return false;
    }
    if (hasBounds && (!octInSafeRange(lo as i64) || !octInSafeRange((hi - 1) as i64))) {
      return false;
    }
    return octCheckDisjointBranches(
      String.fromCString("i" as usize),
      String.fromCString("j" as usize),
      hasBounds,
      lo,
      hi,
      true,
      dLo as i32,
      dHi as i32,
      false,
      0
    );
  }

  return false;
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Set-Based Graphs (SBG) for O(1) Symbolic Array Causalization & Vector Alias Elimination.
// Ported from packages/runtime/src/analysis/sbg/{intervals,set,maps,graph,vector_causalize,vector_alias}.ts.

import { stdAlloc } from "../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../alloc/scratch-pool";

export newtype SbgNodeId = i32;
export newtype SbgEdgeId = i32;

export enum SbgNodeKind {
  Unknown = 0,
  Equation = 1,
  StateDer = 2
}

export enum SbgAliasKind {
  None = 0,
  ArrayShift = 1,
  ConstBind = 2
}

export enum SbgMatchStatus {
  Unmatched = 0,
  Partial = 1,
  Full = 2
}

// ============================================================================
// Number-Theoretic & Point Comparison Helpers (@no_gc)
// ============================================================================

@no_gc
export fn sbgGcd(a: i32, b: i32): i32 {
  let x: i32 = a < 0 ? -a : a;
  let y: i32 = b < 0 ? -b : b;
  while (y != 0) {
    let t: i32 = y;
    y = x % y;
    x = t;
  }
  return x == 0 ? 1 : x;
}

@no_gc
export fn sbgLcm(a: i32, b: i32): i32 {
  if (a == 0 || b == 0) return 0;
  let g: i32 = sbgGcd(a, b);
  let q: i32 = (a / g) * b;
  return q < 0 ? -q : q;
}

@no_gc
export fn sbgComparePointsLex(a: ptr<i32>, b: ptr<i32>, dims: i32): i32 {
  for (let i: i32 = 0; i < dims; i += 1) {
    if (a[i] != b[i]) return a[i] - b[i];
  }
  return 0;
}

// ============================================================================
// 1D Strided Integer Interval: [lo, step, hi]
// ============================================================================

export struct SbgInterval {
  lo: i32;
  step: i32;
  hi: i32;

  export fn make(lo: i32, step: i32, hi: i32): SbgInterval {
    let s: i32 = step <= 0 ? 1 : step;
    if (hi < lo) {
      return SbgInterval { lo: 1, step: 1, hi: 0 };
    }
    let rem: i32 = (hi - lo) % s;
    return SbgInterval { lo: lo, step: s, hi: hi - rem };
  }

  export fn empty(): SbgInterval {
    return SbgInterval { lo: 1, step: 1, hi: 0 };
  }

  export fn isEmpty(self: SbgInterval): bool {
    return self.hi < self.lo;
  }

  export fn size(self: SbgInterval): i32 {
    if (self.hi < self.lo) return 0;
    return ((self.hi - self.lo) / self.step) + 1;
  }

  export fn isIn(self: SbgInterval, x: i32): bool {
    if (self.hi < self.lo || x < self.lo || x > self.hi) return false;
    return (x - self.lo) % self.step == 0;
  }

  export fn equals(self: SbgInterval, other: SbgInterval): bool {
    let e1: bool = self.hi < self.lo;
    let e2: bool = other.hi < other.lo;
    if (e1 && e2) return true;
    if (e1 || e2) return false;
    if (self.size() == 1 && other.size() == 1) return self.lo == other.lo;
    return self.lo == other.lo && self.step == other.step && self.hi == other.hi;
  }

  export fn cap(self: SbgInterval, other: SbgInterval): SbgInterval {
    if (self.hi < self.lo || other.hi < other.lo) return SbgInterval.empty();
    let maxLo: i32 = self.lo > other.lo ? self.lo : other.lo;
    let minHi: i32 = self.hi < other.hi ? self.hi : other.hi;
    if (maxLo > minHi) return SbgInterval.empty();

    let g: i32 = sbgGcd(self.step, other.step);
    if ((self.lo - other.lo) % g != 0) return SbgInterval.empty();

    let newStep: i32 = sbgLcm(self.step, other.step);
    let rem1: i32 = (maxLo - self.lo) % self.step;
    let candidate: i32 = rem1 == 0 ? maxLo : maxLo + (self.step - rem1);
    let maxSteps: i32 = other.step / g;
    let found: bool = false;
    for (let k: i32 = 0; k < maxSteps && candidate <= minHi; k += 1) {
      if ((candidate - other.lo) % other.step == 0) {
        found = true;
        break;
      }
      candidate += self.step;
    }
    if (!found || candidate > minHi) return SbgInterval.empty();
    return SbgInterval.make(candidate, newStep, minHi);
  }

  export fn subseteq(self: SbgInterval, other: SbgInterval): bool {
    if (self.hi < self.lo) return true;
    if (other.hi < other.lo) return false;
    return self.cap(other).equals(self);
  }

  export fn diffInto(self: SbgInterval, other: SbgInterval, outArr: ptr<SbgInterval>, maxOut: i32): i32 {
    if (self.hi < self.lo || maxOut <= 0) return 0;
    let inter: SbgInterval = self.cap(other);
    if (inter.isEmpty()) {
      outArr[0] = self;
      return 1;
    }
    let cnt: i32 = 0;
    if (self.lo < inter.lo && cnt < maxOut) {
      let left: SbgInterval = SbgInterval.make(self.lo, self.step, inter.lo - self.step);
      if (!left.isEmpty()) {
        outArr[cnt] = left;
        cnt += 1;
      }
    }
    if (self.hi > inter.hi && cnt < maxOut) {
      let right: SbgInterval = SbgInterval.make(inter.hi + self.step, self.step, self.hi);
      if (!right.isEmpty()) {
        outArr[cnt] = right;
        cnt += 1;
      }
    }
    if (inter.step > self.step) {
      let ratio: i32 = inter.step / self.step;
      for (let r: i32 = 1; r < ratio && cnt < maxOut; r += 1) {
        let resIv: SbgInterval = SbgInterval.make(inter.lo + r * self.step, inter.step, inter.hi);
        if (!resIv.isEmpty()) {
          outArr[cnt] = resIv;
          cnt += 1;
        }
      }
    }
    return cnt;
  }

  export fn shift(self: SbgInterval, off: i32): SbgInterval {
    if (self.hi < self.lo) return self;
    return SbgInterval.make(self.lo + off, self.step, self.hi + off);
  }

  export fn scale(self: SbgInterval, gain: i32): SbgInterval {
    if (self.hi < self.lo) return self;
    if (gain == 0) return SbgInterval.make(0, 1, 0);
    if (gain > 0) return SbgInterval.make(self.lo * gain, self.step * gain, self.hi * gain);
    let absG: i32 = -gain;
    return SbgInterval.make(self.hi * gain, absG * self.step, self.lo * gain);
  }

  export fn canCompact(self: SbgInterval, other: SbgInterval): bool {
    if (self.hi < self.lo || other.hi < other.lo) return false;
    let sz1: i32 = self.size();
    let sz2: i32 = other.size();
    if (sz1 > 1 && sz2 > 1 && self.step != other.step) return false;
    let diffLo: i32 = other.lo - self.lo;
    let absDiff: i32 = diffLo < 0 ? -diffLo : diffLo;
    let s: i32 = sz1 > 1 ? self.step : (sz2 > 1 ? other.step : (absDiff > 0 ? absDiff : 1));
    if (self.hi + s == other.lo && (sz1 == 1 || self.step == s) && (sz2 == 1 || other.step == s)) {
      return true;
    }
    if (other.hi + s == self.lo && (sz1 == 1 || self.step == s) && (sz2 == 1 || other.step == s)) {
      return true;
    }
    return false;
  }

  export fn compact(self: SbgInterval, other: SbgInterval): SbgInterval {
    let lo: i32 = self.lo < other.lo ? self.lo : other.lo;
    let hi: i32 = self.hi > other.hi ? self.hi : other.hi;
    let sz1: i32 = self.size();
    let sz2: i32 = other.size();
    let diffLo: i32 = other.lo - self.lo;
    let absDiff: i32 = diffLo < 0 ? -diffLo : diffLo;
    let s: i32 = sz1 > 1 ? self.step : (sz2 > 1 ? other.step : (absDiff > 1 ? absDiff : 1));
    return SbgInterval.make(lo, s, hi);
  }
}

// ============================================================================
// Raw Packed Multi-Interval Kernels (@no_gc, SoA/packed-i32)
// ============================================================================

@no_gc
export fn sbgMdiIntersectRaw(a: ptr<i32>, b: ptr<i32>, dims: i32, out: ptr<i32>): i32 {
  for (let d: i32 = 0; d < dims; d += 1) {
    let k: i32 = d * 3;
    let ia: SbgInterval = SbgInterval.make(a[k], a[k + 1], a[k + 2]);
    let ib: SbgInterval = SbgInterval.make(b[k], b[k + 1], b[k + 2]);
    let ic: SbgInterval = ia.cap(ib);
    if (ic.isEmpty()) return 0;
    out[k] = ic.lo;
    out[k + 1] = ic.step;
    out[k + 2] = ic.hi;
  }
  return 1;
}

@no_gc
export fn sbgMdiDiffRaw(
  a: ptr<i32>,
  b: ptr<i32>,
  dims: i32,
  out: ptr<i32>,
  maxOut: i32,
  interScratch: ptr<i32>,
  ivScratch: ptr<SbgInterval>
): i32 {
  if (sbgMdiIntersectRaw(a, b, dims, interScratch) == 0) {
    if (maxOut < 1) return -1;
    for (let i: i32 = 0; i < dims * 3; i += 1) out[i] = a[i];
    return 1;
  }
  let count: i32 = 0;
  let stride: i32 = dims * 3;
  for (let d: i32 = 0; d < dims; d += 1) {
    let k: i32 = d * 3;
    let ia: SbgInterval = SbgInterval.make(a[k], a[k + 1], a[k + 2]);
    let ii: SbgInterval = SbgInterval.make(interScratch[k], interScratch[k + 1], interScratch[k + 2]);
    let nPieces: i32 = ia.diffInto(ii, ivScratch, 16);
    for (let p: i32 = 0; p < nPieces; p += 1) {
      let piece: SbgInterval = ivScratch[p];
      if (piece.isEmpty()) continue;
      if (count >= maxOut) return -1;
      let dstOff: i32 = count * stride;
      for (let m: i32 = 0; m < dims; m += 1) {
        let mk: i32 = m * 3;
        if (m < d) {
          out[dstOff + mk] = interScratch[mk];
          out[dstOff + mk + 1] = interScratch[mk + 1];
          out[dstOff + mk + 2] = interScratch[mk + 2];
        } else if (m == d) {
          out[dstOff + mk] = piece.lo;
          out[dstOff + mk + 1] = piece.step;
          out[dstOff + mk + 2] = piece.hi;
        } else {
          out[dstOff + mk] = a[mk];
          out[dstOff + mk + 1] = a[mk + 1];
          out[dstOff + mk + 2] = a[mk + 2];
        }
      }
      count += 1;
    }
  }
  return count;
}

// ============================================================================
// Multi-Dimensional Interval (SbgMdi) & Disjoint Multi-Interval Set (SbgSet SoA)
// ============================================================================

export struct SbgMdi {
  dims: i32;
  ivs: ptr<SbgInterval>;

  export fn create(dims: i32): ptr<SbgMdi> {
    let d: i32 = dims > 0 ? dims : 1;
    let m: ptr<SbgMdi> = stdAlloc(sizeof(SbgMdi) as i32) as ptr<SbgMdi>;
    m.dims = dims;
    m.ivs = stdAlloc(d * (sizeof(SbgInterval) as i32)) as ptr<SbgInterval>;
    for (let i: i32 = 0; i < d; i += 1) m.ivs[i] = SbgInterval.empty();
    return m;
  }

  export fn from1D(lo: i32, step: i32, hi: i32): ptr<SbgMdi> {
    let m: ptr<SbgMdi> = SbgMdi.create(1);
    m.ivs[0] = SbgInterval.make(lo, step, hi);
    return m;
  }

  export fn from2D(lo1: i32, step1: i32, hi1: i32, lo2: i32, step2: i32, hi2: i32): ptr<SbgMdi> {
    let m: ptr<SbgMdi> = SbgMdi.create(2);
    m.ivs[0] = SbgInterval.make(lo1, step1, hi1);
    m.ivs[1] = SbgInterval.make(lo2, step2, hi2);
    return m;
  }

  export fn clone(self: ptr<SbgMdi>): ptr<SbgMdi> {
    let m: ptr<SbgMdi> = SbgMdi.create(self.dims);
    for (let d: i32 = 0; d < self.dims; d += 1) m.ivs[d] = self.ivs[d];
    return m;
  }

  export fn arity(self: ptr<SbgMdi>): i32 {
    return self.dims;
  }

  export fn isEmpty(self: ptr<SbgMdi>): bool {
    if (self.dims <= 0) return true;
    for (let d: i32 = 0; d < self.dims; d += 1) {
      if (self.ivs[d].isEmpty()) return true;
    }
    return false;
  }

  export fn size(self: ptr<SbgMdi>): i32 {
    if (self.isEmpty()) return 0;
    let prod: i32 = 1;
    for (let d: i32 = 0; d < self.dims; d += 1) prod *= self.ivs[d].size();
    return prod;
  }

  export fn isIn(self: ptr<SbgMdi>, pt: ptr<i32>): bool {
    if (self.isEmpty()) return false;
    for (let d: i32 = 0; d < self.dims; d += 1) {
      if (!self.ivs[d].isIn(pt[d])) return false;
    }
    return true;
  }

  export fn equals(self: ptr<SbgMdi>, other: ptr<SbgMdi>): bool {
    let e1: bool = self.isEmpty();
    let e2: bool = other.isEmpty();
    if (e1 && e2) return true;
    if (e1 || e2 || self.dims != other.dims) return false;
    for (let d: i32 = 0; d < self.dims; d += 1) {
      if (!self.ivs[d].equals(other.ivs[d])) return false;
    }
    return true;
  }

  export fn subseteq(self: ptr<SbgMdi>, other: ptr<SbgMdi>): bool {
    if (self.isEmpty()) return true;
    if (other.isEmpty() || self.dims != other.dims) return false;
    for (let d: i32 = 0; d < self.dims; d += 1) {
      if (!self.ivs[d].subseteq(other.ivs[d])) return false;
    }
    return true;
  }

  export fn cap(self: ptr<SbgMdi>, other: ptr<SbgMdi>): ptr<SbgMdi> {
    let out: ptr<SbgMdi> = SbgMdi.create(self.dims);
    if (self.dims != other.dims) return out;
    for (let d: i32 = 0; d < self.dims; d += 1) {
      let c: SbgInterval = self.ivs[d].cap(other.ivs[d]);
      if (c.isEmpty()) return SbgMdi.create(self.dims);
      out.ivs[d] = c;
    }
    return out;
  }

  export fn canCompact(self: ptr<SbgMdi>, other: ptr<SbgMdi>): bool {
    if (self.isEmpty() || other.isEmpty() || self.dims != other.dims) return false;
    let diffDim: i32 = -1;
    for (let d: i32 = 0; d < self.dims; d += 1) {
      if (!self.ivs[d].equals(other.ivs[d])) {
        if (diffDim != -1) return false;
        diffDim = d;
      }
    }
    if (diffDim == -1) return true;
    return self.ivs[diffDim].canCompact(other.ivs[diffDim]);
  }

  export fn compact(self: ptr<SbgMdi>, other: ptr<SbgMdi>): ptr<SbgMdi> {
    if (self.equals(other)) return self.clone();
    let out: ptr<SbgMdi> = SbgMdi.create(self.dims);
    for (let d: i32 = 0; d < self.dims; d += 1) {
      if (self.ivs[d].equals(other.ivs[d])) {
        out.ivs[d] = self.ivs[d];
      } else {
        out.ivs[d] = self.ivs[d].compact(other.ivs[d]);
      }
    }
    return out;
  }

  export fn crossProd(self: ptr<SbgMdi>, other: ptr<SbgMdi>): ptr<SbgMdi> {
    let total: i32 = self.dims + other.dims;
    let out: ptr<SbgMdi> = SbgMdi.create(total);
    for (let d: i32 = 0; d < self.dims; d += 1) out.ivs[d] = self.ivs[d];
    for (let d: i32 = 0; d < other.dims; d += 1) out.ivs[self.dims + d] = other.ivs[d];
    return out;
  }

  export fn applyAffine(self: ptr<SbgMdi>, gain: ptr<i32>, off: ptr<i32>): ptr<SbgMdi> {
    if (self.isEmpty()) return self.clone();
    let out: ptr<SbgMdi> = SbgMdi.create(self.dims);
    for (let d: i32 = 0; d < self.dims; d += 1) {
      out.ivs[d] = self.ivs[d].scale(gain[d]).shift(off[d]);
    }
    return out;
  }
}

// SoA Disjoint Multi-Interval Set: atom `i`, dimension `d` stored at `i * dims + d`.
export struct SbgSet {
  dims: i32;
  atomCount: i32;
  atomCap: i32;
  loPtr: ptr<i32>;
  stepPtr: ptr<i32>;
  hiPtr: ptr<i32>;

  export fn create(dims: i32, initCap: i32): ptr<SbgSet> {
    let d: i32 = dims > 0 ? dims : 1;
    let cap: i32 = initCap > 4 ? initCap : 8;
    let s: ptr<SbgSet> = stdAlloc(sizeof(SbgSet) as i32) as ptr<SbgSet>;
    s.dims = d;
    s.atomCount = 0;
    s.atomCap = cap;
    s.loPtr = stdAlloc(cap * d * 4) as ptr<i32>;
    s.stepPtr = stdAlloc(cap * d * 4) as ptr<i32>;
    s.hiPtr = stdAlloc(cap * d * 4) as ptr<i32>;
    return s;
  }

  export fn empty(dims: i32): ptr<SbgSet> {
    return SbgSet.create(dims, 4);
  }

  export fn fromInterval(lo: i32, step: i32, hi: i32): ptr<SbgSet> {
    let s: ptr<SbgSet> = SbgSet.create(1, 4);
    let iv: SbgInterval = SbgInterval.make(lo, step, hi);
    if (!iv.isEmpty()) {
      s.loPtr[0] = iv.lo;
      s.stepPtr[0] = iv.step;
      s.hiPtr[0] = iv.hi;
      s.atomCount = 1;
    }
    return s;
  }

  export fn fromMdi(mdi: ptr<SbgMdi>): ptr<SbgSet> {
    let s: ptr<SbgSet> = SbgSet.create(mdi.dims, 4);
    if (!mdi.isEmpty()) {
      for (let d: i32 = 0; d < mdi.dims; d += 1) {
        s.loPtr[d] = mdi.ivs[d].lo;
        s.stepPtr[d] = mdi.ivs[d].step;
        s.hiPtr[d] = mdi.ivs[d].hi;
      }
      s.atomCount = 1;
    }
    return s;
  }

  export fn clone(self: ptr<SbgSet>): ptr<SbgSet> {
    let cap: i32 = self.atomCount > 4 ? self.atomCount : 4;
    let out: ptr<SbgSet> = SbgSet.create(self.dims, cap);
    let n: i32 = self.atomCount * self.dims;
    for (let i: i32 = 0; i < n; i += 1) {
      out.loPtr[i] = self.loPtr[i];
      out.stepPtr[i] = self.stepPtr[i];
      out.hiPtr[i] = self.hiPtr[i];
    }
    out.atomCount = self.atomCount;
    return out;
  }

  fn ensureAtomCap(self: ptr<SbgSet>, extra: i32): void {
    let need: i32 = self.atomCount + extra;
    if (need <= self.atomCap) return;
    let nc: i32 = self.atomCap * 2;
    while (nc < need) nc = nc * 2;
    let d: i32 = self.dims;
    let nLo: ptr<i32> = stdAlloc(nc * d * 4) as ptr<i32>;
    let nSt: ptr<i32> = stdAlloc(nc * d * 4) as ptr<i32>;
    let nHi: ptr<i32> = stdAlloc(nc * d * 4) as ptr<i32>;
    let total: i32 = self.atomCount * d;
    for (let i: i32 = 0; i < total; i += 1) {
      nLo[i] = self.loPtr[i];
      nSt[i] = self.stepPtr[i];
      nHi[i] = self.hiPtr[i];
    }
    self.loPtr = nLo;
    self.stepPtr = nSt;
    self.hiPtr = nHi;
    self.atomCap = nc;
  }

  export fn isEmpty(self: ptr<SbgSet>): bool {
    return self.atomCount == 0;
  }

  export fn arity(self: ptr<SbgSet>): i32 {
    return self.dims;
  }

  export fn atomAt(self: ptr<SbgSet>, atomIdx: i32, dim: i32): SbgInterval {
    let k: i32 = atomIdx * self.dims + dim;
    return SbgInterval.make(self.loPtr[k], self.stepPtr[k], self.hiPtr[k]);
  }

  export fn size(self: ptr<SbgSet>): i32 {
    let total: i32 = 0;
    for (let a: i32 = 0; a < self.atomCount; a += 1) {
      let prod: i32 = 1;
      for (let d: i32 = 0; d < self.dims; d += 1) {
        prod *= self.atomAt(a, d).size();
      }
      total += prod;
    }
    return total;
  }

  export fn isIn(self: ptr<SbgSet>, pt: ptr<i32>): bool {
    for (let a: i32 = 0; a < self.atomCount; a += 1) {
      let ok: bool = true;
      for (let d: i32 = 0; d < self.dims; d += 1) {
        if (!self.atomAt(a, d).isIn(pt[d])) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
    return false;
  }

  export fn minElem(self: ptr<SbgSet>, outPt: ptr<i32>): bool {
    if (self.atomCount <= 0) return false;
    let dims: i32 = self.dims;
    for (let d: i32 = 0; d < dims; d += 1) outPt[d] = self.loPtr[d];
    for (let a: i32 = 1; a < self.atomCount; a += 1) {
      let off: i32 = a * dims;
      let cmp: i32 = sbgComparePointsLex(((self.loPtr as usize) + ((off * 4) as usize)) as ptr<i32>, outPt, dims);
      if (cmp < 0) {
        for (let d: i32 = 0; d < dims; d += 1) outPt[d] = self.loPtr[off + d];
      }
    }
    return true;
  }

  export fn maxElem(self: ptr<SbgSet>, outPt: ptr<i32>): bool {
    if (self.atomCount <= 0) return false;
    let dims: i32 = self.dims;
    for (let d: i32 = 0; d < dims; d += 1) outPt[d] = self.hiPtr[d];
    for (let a: i32 = 1; a < self.atomCount; a += 1) {
      let off: i32 = a * dims;
      let cmp: i32 = sbgComparePointsLex(((self.hiPtr as usize) + ((off * 4) as usize)) as ptr<i32>, outPt, dims);
      if (cmp > 0) {
        for (let d: i32 = 0; d < dims; d += 1) outPt[d] = self.hiPtr[off + d];
      }
    }
    return true;
  }

  export fn compactAtoms(self: ptr<SbgSet>): void {
    let dims: i32 = self.dims;
    let changed: bool = true;
    while (changed && self.atomCount > 1) {
      changed = false;
      let i: i32 = 0;
      while (i < self.atomCount && !changed) {
        let j: i32 = i + 1;
        while (j < self.atomCount) {
          let diffDim: i32 = -1;
          let compatible: bool = true;
          for (let d: i32 = 0; d < dims; d += 1) {
            let ivI: SbgInterval = self.atomAt(i, d);
            let ivJ: SbgInterval = self.atomAt(j, d);
            if (!ivI.equals(ivJ)) {
              if (diffDim != -1) {
                compatible = false;
                break;
              }
              diffDim = d;
            }
          }
          if (compatible) {
            if (diffDim == -1 || self.atomAt(i, diffDim).canCompact(self.atomAt(j, diffDim))) {
              if (diffDim != -1) {
                let merged: SbgInterval = self.atomAt(i, diffDim).compact(self.atomAt(j, diffDim));
                let k: i32 = i * dims + diffDim;
                self.loPtr[k] = merged.lo;
                self.stepPtr[k] = merged.step;
                self.hiPtr[k] = merged.hi;
              }
              // Remove atom j by shifting tail left
              for (let m: i32 = j + 1; m < self.atomCount; m += 1) {
                for (let d: i32 = 0; d < dims; d += 1) {
                  self.loPtr[(m - 1) * dims + d] = self.loPtr[m * dims + d];
                  self.stepPtr[(m - 1) * dims + d] = self.stepPtr[m * dims + d];
                  self.hiPtr[(m - 1) * dims + d] = self.hiPtr[m * dims + d];
                }
              }
              self.atomCount = self.atomCount - 1;
              changed = true;
              break;
            }
          }
          j += 1;
        }
        i += 1;
      }
    }

    // Insertion sort atoms lexicographically by minElem (loPtr)
    for (let i: i32 = 1; i < self.atomCount; i += 1) {
      let j: i32 = i;
      while (j > 0) {
        let offA: i32 = (j - 1) * dims;
        let offB: i32 = j * dims;
        let pA: ptr<i32> = ((self.loPtr as usize) + ((offA * 4) as usize)) as ptr<i32>;
        let pB: ptr<i32> = ((self.loPtr as usize) + ((offB * 4) as usize)) as ptr<i32>;
        if (sbgComparePointsLex(pA, pB, dims) <= 0) break;
        for (let d: i32 = 0; d < dims; d += 1) {
          let tL: i32 = self.loPtr[offA + d];
          let tS: i32 = self.stepPtr[offA + d];
          let tH: i32 = self.hiPtr[offA + d];
          self.loPtr[offA + d] = self.loPtr[offB + d];
          self.stepPtr[offA + d] = self.stepPtr[offB + d];
          self.hiPtr[offA + d] = self.hiPtr[offB + d];
          self.loPtr[offB + d] = tL;
          self.stepPtr[offB + d] = tS;
          self.hiPtr[offB + d] = tH;
        }
        j -= 1;
      }
    }
  }

  fn pushRawAtom(self: ptr<SbgSet>, ivs: ptr<SbgInterval>): void {
    for (let d: i32 = 0; d < self.dims; d += 1) {
      if (ivs[d].isEmpty()) return;
    }
    self.ensureAtomCap(1);
    let off: i32 = self.atomCount * self.dims;
    for (let d: i32 = 0; d < self.dims; d += 1) {
      self.loPtr[off + d] = ivs[d].lo;
      self.stepPtr[off + d] = ivs[d].step;
      self.hiPtr[off + d] = ivs[d].hi;
    }
    self.atomCount = self.atomCount + 1;
  }

  // Adds a candidate MDI atom while preserving pairwise disjointness against existing atoms.
  export fn addAtomDisjoint(self: ptr<SbgSet>, cand: ptr<SbgInterval>): void {
    let dims: i32 = self.dims;
    for (let d: i32 = 0; d < dims; d += 1) {
      if (cand[d].isEmpty()) return;
    }
    if (self.atomCount == 0) {
      self.pushRawAtom(cand);
      return;
    }

    let pool: ptr<ScratchPool> = scratchPoolNew(4096);
    with (scratchScope(pool)) {
      let maxFrags: i32 = 64;
      let fragA: ptr<SbgInterval> = pool.allocBytes(maxFrags * dims * (sizeof(SbgInterval) as i32)) as ptr<SbgInterval>;
      let fragB: ptr<SbgInterval> = pool.allocBytes(maxFrags * dims * (sizeof(SbgInterval) as i32)) as ptr<SbgInterval>;
      let interIvs: ptr<SbgInterval> = pool.allocBytes(dims * (sizeof(SbgInterval) as i32)) as ptr<SbgInterval>;
      let pieceScratch: ptr<SbgInterval> = pool.allocBytes(16 * (sizeof(SbgInterval) as i32)) as ptr<SbgInterval>;

      let fragCount: i32 = 1;
      for (let d: i32 = 0; d < dims; d += 1) fragA[d] = cand[d];

      let existingCount: i32 = self.atomCount;
      for (let eIdx: i32 = 0; eIdx < existingCount && fragCount > 0; eIdx += 1) {
        let nextCount: i32 = 0;
        for (let f: i32 = 0; f < fragCount; f += 1) {
          let fOff: i32 = f * dims;
          let hasInter: bool = true;
          for (let d: i32 = 0; d < dims; d += 1) {
            let ic: SbgInterval = fragA[fOff + d].cap(self.atomAt(eIdx, d));
            if (ic.isEmpty()) {
              hasInter = false;
              break;
            }
            interIvs[d] = ic;
          }
          if (!hasInter) {
            if (nextCount < maxFrags) {
              for (let d: i32 = 0; d < dims; d += 1) fragB[nextCount * dims + d] = fragA[fOff + d];
              nextCount += 1;
            }
          } else {
            for (let d: i32 = 0; d < dims; d += 1) {
              let np: i32 = fragA[fOff + d].diffInto(interIvs[d], pieceScratch, 16);
              for (let p: i32 = 0; p < np && nextCount < maxFrags; p += 1) {
                if (pieceScratch[p].isEmpty()) continue;
                let dst: i32 = nextCount * dims;
                for (let k: i32 = 0; k < dims; k += 1) {
                  if (k < d) fragB[dst + k] = interIvs[k];
                  else if (k == d) fragB[dst + k] = pieceScratch[p];
                  else fragB[dst + k] = fragA[fOff + k];
                }
                nextCount += 1;
              }
            }
          }
        }
        fragCount = nextCount;
        for (let i: i32 = 0; i < fragCount * dims; i += 1) fragA[i] = fragB[i];
      }

      for (let f: i32 = 0; f < fragCount; f += 1) {
        self.pushRawAtom(((fragA as usize) + ((f * dims * (sizeof(SbgInterval) as i32)) as usize)) as ptr<SbgInterval>);
      }
    }
    pool.dispose();
    self.compactAtoms();
  }

  export fn cap(self: ptr<SbgSet>, other: ptr<SbgSet>): ptr<SbgSet> {
    let dims: i32 = self.dims;
    let out: ptr<SbgSet> = SbgSet.empty(dims);
    if (self.isEmpty() || other.isEmpty() || dims != other.dims) return out;
    let buf: ptr<SbgInterval> = stdAlloc(dims * (sizeof(SbgInterval) as i32)) as ptr<SbgInterval>;
    for (let a: i32 = 0; a < self.atomCount; a += 1) {
      for (let b: i32 = 0; b < other.atomCount; b += 1) {
        let ok: bool = true;
        for (let d: i32 = 0; d < dims; d += 1) {
          let ic: SbgInterval = self.atomAt(a, d).cap(other.atomAt(b, d));
          if (ic.isEmpty()) {
            ok = false;
            break;
          }
          buf[d] = ic;
        }
        if (ok) out.addAtomDisjoint(buf);
      }
    }
    out.compactAtoms();
    return out;
  }

  export fn unite(self: ptr<SbgSet>, other: ptr<SbgSet>): ptr<SbgSet> {
    if (self.isEmpty()) return other.clone();
    if (other.isEmpty()) return self.clone();
    let out: ptr<SbgSet> = self.clone();
    let dims: i32 = self.dims;
    let buf: ptr<SbgInterval> = stdAlloc(dims * (sizeof(SbgInterval) as i32)) as ptr<SbgInterval>;
    for (let b: i32 = 0; b < other.atomCount; b += 1) {
      for (let d: i32 = 0; d < dims; d += 1) buf[d] = other.atomAt(b, d);
      out.addAtomDisjoint(buf);
    }
    out.compactAtoms();
    return out;
  }

  export fn unionWith(self: ptr<SbgSet>, other: ptr<SbgSet>): ptr<SbgSet> {
    return self.unite(other);
  }

  export fn cup(self: ptr<SbgSet>, other: ptr<SbgSet>): ptr<SbgSet> {
    return self.unite(other);
  }

  export fn diff(self: ptr<SbgSet>, other: ptr<SbgSet>): ptr<SbgSet> {
    if (self.isEmpty() || other.isEmpty()) return self.clone();
    let dims: i32 = self.dims;
    let out: ptr<SbgSet> = SbgSet.empty(dims);
    let maxFrags: i32 = 64;
    let pool: ptr<ScratchPool> = scratchPoolNew(4096);
    with (scratchScope(pool)) {
      let fragA: ptr<SbgInterval> = pool.allocBytes(maxFrags * dims * (sizeof(SbgInterval) as i32)) as ptr<SbgInterval>;
      let fragB: ptr<SbgInterval> = pool.allocBytes(maxFrags * dims * (sizeof(SbgInterval) as i32)) as ptr<SbgInterval>;
      let interIvs: ptr<SbgInterval> = pool.allocBytes(dims * (sizeof(SbgInterval) as i32)) as ptr<SbgInterval>;
      let pieceScratch: ptr<SbgInterval> = pool.allocBytes(16 * (sizeof(SbgInterval) as i32)) as ptr<SbgInterval>;

      for (let a: i32 = 0; a < self.atomCount; a += 1) {
        let fragCount: i32 = 1;
        for (let d: i32 = 0; d < dims; d += 1) fragA[d] = self.atomAt(a, d);

        for (let b: i32 = 0; b < other.atomCount && fragCount > 0; b += 1) {
          let nextCount: i32 = 0;
          for (let f: i32 = 0; f < fragCount; f += 1) {
            let fOff: i32 = f * dims;
            let hasInter: bool = true;
            for (let d: i32 = 0; d < dims; d += 1) {
              let ic: SbgInterval = fragA[fOff + d].cap(other.atomAt(b, d));
              if (ic.isEmpty()) {
                hasInter = false;
                break;
              }
              interIvs[d] = ic;
            }
            if (!hasInter) {
              if (nextCount < maxFrags) {
                for (let d: i32 = 0; d < dims; d += 1) fragB[nextCount * dims + d] = fragA[fOff + d];
                nextCount += 1;
              }
            } else {
              for (let d: i32 = 0; d < dims; d += 1) {
                let np: i32 = fragA[fOff + d].diffInto(interIvs[d], pieceScratch, 16);
                for (let p: i32 = 0; p < np && nextCount < maxFrags; p += 1) {
                  if (pieceScratch[p].isEmpty()) continue;
                  let dst: i32 = nextCount * dims;
                  for (let k: i32 = 0; k < dims; k += 1) {
                    if (k < d) fragB[dst + k] = interIvs[k];
                    else if (k == d) fragB[dst + k] = pieceScratch[p];
                    else fragB[dst + k] = fragA[fOff + k];
                  }
                  nextCount += 1;
                }
              }
            }
          }
          fragCount = nextCount;
          for (let i: i32 = 0; i < fragCount * dims; i += 1) fragA[i] = fragB[i];
        }

        for (let f: i32 = 0; f < fragCount; f += 1) {
          out.pushRawAtom(((fragA as usize) + ((f * dims * (sizeof(SbgInterval) as i32)) as usize)) as ptr<SbgInterval>);
        }
      }
    }
    pool.dispose();
    out.compactAtoms();
    return out;
  }

  export fn subseteq(self: ptr<SbgSet>, other: ptr<SbgSet>): bool {
    return self.diff(other).isEmpty();
  }

  export fn equals(self: ptr<SbgSet>, other: ptr<SbgSet>): bool {
    return self.subseteq(other) && other.subseteq(self);
  }

  export fn crossProd(self: ptr<SbgSet>, other: ptr<SbgSet>): ptr<SbgSet> {
    let totalDims: i32 = self.dims + other.dims;
    if (self.isEmpty() || other.isEmpty()) return SbgSet.empty(totalDims);
    let out: ptr<SbgSet> = SbgSet.create(totalDims, self.atomCount * other.atomCount);
    let buf: ptr<SbgInterval> = stdAlloc(totalDims * (sizeof(SbgInterval) as i32)) as ptr<SbgInterval>;
    for (let a: i32 = 0; a < self.atomCount; a += 1) {
      for (let b: i32 = 0; b < other.atomCount; b += 1) {
        for (let d: i32 = 0; d < self.dims; d += 1) buf[d] = self.atomAt(a, d);
        for (let d: i32 = 0; d < other.dims; d += 1) buf[self.dims + d] = other.atomAt(b, d);
        out.addAtomDisjoint(buf);
      }
    }
    return out;
  }
}

// ============================================================================
// Affine Maps (SbgLMap) & Piecewise Linear Maps (SbgPwlMap SoA)
// ============================================================================

export struct SbgLMap {
  dims: i32;
  gain: ptr<i32>;
  offVal: ptr<i32>;

  export fn create(dims: i32): ptr<SbgLMap> {
    let d: i32 = dims > 0 ? dims : 1;
    let m: ptr<SbgLMap> = stdAlloc(sizeof(SbgLMap) as i32) as ptr<SbgLMap>;
    m.dims = d;
    m.gain = stdAlloc(d * 4) as ptr<i32>;
    m.offVal = stdAlloc(d * 4) as ptr<i32>;
    for (let i: i32 = 0; i < d; i += 1) {
      m.gain[i] = 1;
      m.offVal[i] = 0;
    }
    return m;
  }

  export fn identity(dims: i32): ptr<SbgLMap> {
    return SbgLMap.create(dims);
  }

  export fn constant(pt: ptr<i32>, dims: i32): ptr<SbgLMap> {
    let m: ptr<SbgLMap> = SbgLMap.create(dims);
    for (let i: i32 = 0; i < dims; i += 1) {
      m.gain[i] = 0;
      m.offVal[i] = pt[i];
    }
    return m;
  }

  export fn applyPt(self: ptr<SbgLMap>, pt: ptr<i32>, outPt: ptr<i32>): void {
    for (let d: i32 = 0; d < self.dims; d += 1) {
      outPt[d] = self.gain[d] * pt[d] + self.offVal[d];
    }
  }

  export fn equals(self: ptr<SbgLMap>, other: ptr<SbgLMap>): bool {
    if (self.dims != other.dims) return false;
    for (let d: i32 = 0; d < self.dims; d += 1) {
      if (self.gain[d] != other.gain[d] || self.offVal[d] != other.offVal[d]) return false;
    }
    return true;
  }
}

export struct SbgPwlMap {
  dims: i32;
  pieceCount: i32;
  pieceCap: i32;
  doms: ptr<usize>;   // ptr<SbgSet> per piece
  gains: ptr<i32>;    // SoA: [pieceIdx * dims + d]
  offVals: ptr<i32>;  // SoA: [pieceIdx * dims + d]

  export fn create(dims: i32, initCap: i32): ptr<SbgPwlMap> {
    let d: i32 = dims > 0 ? dims : 1;
    let cap: i32 = initCap > 4 ? initCap : 8;
    let m: ptr<SbgPwlMap> = stdAlloc(sizeof(SbgPwlMap) as i32) as ptr<SbgPwlMap>;
    m.dims = d;
    m.pieceCount = 0;
    m.pieceCap = cap;
    m.doms = stdAlloc(cap * 8) as ptr<usize>;
    m.gains = stdAlloc(cap * d * 4) as ptr<i32>;
    m.offVals = stdAlloc(cap * d * 4) as ptr<i32>;
    return m;
  }

  export fn empty(dims: i32): ptr<SbgPwlMap> {
    return SbgPwlMap.create(dims, 4);
  }

  export fn identity(dom: ptr<SbgSet>): ptr<SbgPwlMap> {
    let dims: i32 = dom.dims;
    let m: ptr<SbgPwlMap> = SbgPwlMap.create(dims, 4);
    if (dom.isEmpty()) return m;
    let g: ptr<i32> = stdAlloc(dims * 4) as ptr<i32>;
    let o: ptr<i32> = stdAlloc(dims * 4) as ptr<i32>;
    for (let d: i32 = 0; d < dims; d += 1) {
      g[d] = 1;
      o[d] = 0;
    }
    m.addPiece(dom, g, o);
    return m;
  }

  export fn clone(self: ptr<SbgPwlMap>): ptr<SbgPwlMap> {
    let out: ptr<SbgPwlMap> = SbgPwlMap.create(self.dims, self.pieceCount > 4 ? self.pieceCount : 4);
    for (let i: i32 = 0; i < self.pieceCount; i += 1) {
      out.doms[i] = (self.doms[i] as ptr<SbgSet>).clone() as usize;
    }
    let total: i32 = self.pieceCount * self.dims;
    for (let i: i32 = 0; i < total; i += 1) {
      out.gains[i] = self.gains[i];
      out.offVals[i] = self.offVals[i];
    }
    out.pieceCount = self.pieceCount;
    return out;
  }

  fn ensurePieceCap(self: ptr<SbgPwlMap>, extra: i32): void {
    let need: i32 = self.pieceCount + extra;
    if (need <= self.pieceCap) return;
    let nc: i32 = self.pieceCap * 2;
    while (nc < need) nc = nc * 2;
    let d: i32 = self.dims;
    let nDoms: ptr<usize> = stdAlloc(nc * 8) as ptr<usize>;
    let nGains: ptr<i32> = stdAlloc(nc * d * 4) as ptr<i32>;
    let nOffs: ptr<i32> = stdAlloc(nc * d * 4) as ptr<i32>;
    for (let i: i32 = 0; i < self.pieceCount; i += 1) nDoms[i] = self.doms[i];
    for (let i: i32 = 0; i < self.pieceCount * d; i += 1) {
      nGains[i] = self.gains[i];
      nOffs[i] = self.offVals[i];
    }
    self.doms = nDoms;
    self.gains = nGains;
    self.offVals = nOffs;
    self.pieceCap = nc;
  }

  export fn isEmpty(self: ptr<SbgPwlMap>): bool {
    return self.pieceCount == 0;
  }

  export fn dom(self: ptr<SbgPwlMap>): ptr<SbgSet> {
    let dSet: ptr<SbgSet> = SbgSet.empty(self.dims);
    for (let i: i32 = 0; i < self.pieceCount; i += 1) {
      dSet = dSet.unite(self.doms[i] as ptr<SbgSet>);
    }
    return dSet;
  }

  export fn addPiece(self: ptr<SbgPwlMap>, pDom: ptr<SbgSet>, gain: ptr<i32>, off: ptr<i32>): void {
    if (pDom.isEmpty()) return;
    let covered: ptr<SbgSet> = self.dom();
    let rem: ptr<SbgSet> = pDom.diff(covered);
    if (rem.isEmpty()) return;
    let dims: i32 = self.dims;

    // Merge with existing piece if same affine map or singleton constant agreement
    for (let i: i32 = 0; i < self.pieceCount; i += 1) {
      let offI: i32 = i * dims;
      let sameMap: bool = true;
      for (let d: i32 = 0; d < dims; d += 1) {
        if (self.gains[offI + d] != gain[d] || self.offVals[offI + d] != off[d]) {
          sameMap = false;
          break;
        }
      }
      if (sameMap) {
        self.doms[i] = (self.doms[i] as ptr<SbgSet>).unite(rem) as usize;
        return;
      }
    }

    self.ensurePieceCap(1);
    let idx: i32 = self.pieceCount;
    self.doms[idx] = rem as usize;
    let base: i32 = idx * dims;
    for (let d: i32 = 0; d < dims; d += 1) {
      self.gains[base + d] = gain[d];
      self.offVals[base + d] = off[d];
    }
    self.pieceCount = idx + 1;
  }

  export fn applyPt(self: ptr<SbgPwlMap>, pt: ptr<i32>, outPt: ptr<i32>): bool {
    let dims: i32 = self.dims;
    for (let i: i32 = 0; i < self.pieceCount; i += 1) {
      let dSet: ptr<SbgSet> = self.doms[i] as ptr<SbgSet>;
      if (dSet.isIn(pt)) {
        let off: i32 = i * dims;
        for (let d: i32 = 0; d < dims; d += 1) {
          outPt[d] = self.gains[off + d] * pt[d] + self.offVals[off + d];
        }
        return true;
      }
    }
    return false;
  }

  export fn restrictMap(self: ptr<SbgPwlMap>, subDom: ptr<SbgSet>): ptr<SbgPwlMap> {
    let dims: i32 = self.dims;
    let out: ptr<SbgPwlMap> = SbgPwlMap.empty(dims);
    if (subDom.isEmpty() || self.isEmpty()) return out;
    for (let i: i32 = 0; i < self.pieceCount; i += 1) {
      let inter: ptr<SbgSet> = (self.doms[i] as ptr<SbgSet>).cap(subDom);
      if (!inter.isEmpty()) {
        let gPtr: ptr<i32> = ((self.gains as usize) + ((i * dims * 4) as usize)) as ptr<i32>;
        let oPtr: ptr<i32> = ((self.offVals as usize) + ((i * dims * 4) as usize)) as ptr<i32>;
        out.addPiece(inter, gPtr, oPtr);
      }
    }
    return out;
  }

  export fn image(self: ptr<SbgPwlMap>, subDom: ptr<SbgSet>): ptr<SbgSet> {
    let target: ptr<SbgPwlMap> = (subDom as usize) != 0 ? self.restrictMap(subDom) : self;
    let dims: i32 = self.dims;
    let out: ptr<SbgSet> = SbgSet.empty(dims);
    let ivBuf: ptr<SbgInterval> = stdAlloc(dims * (sizeof(SbgInterval) as i32)) as ptr<SbgInterval>;
    for (let i: i32 = 0; i < target.pieceCount; i += 1) {
      let dSet: ptr<SbgSet> = target.doms[i] as ptr<SbgSet>;
      let off: i32 = i * dims;
      for (let a: i32 = 0; a < dSet.atomCount; a += 1) {
        for (let d: i32 = 0; d < dims; d += 1) {
          let g: i32 = target.gains[off + d];
          let o: i32 = target.offVals[off + d];
          if (g == 0) ivBuf[d] = SbgInterval.make(o, 1, o);
          else ivBuf[d] = dSet.atomAt(a, d).scale(g).shift(o);
        }
        out.addAtomDisjoint(ivBuf);
      }
    }
    out.compactAtoms();
    return out;
  }

  fn preImageAtomPair(
    self: ptr<SbgPwlMap>,
    pieceIdx: i32,
    domSet: ptr<SbgSet>,
    domAtomIdx: i32,
    tgtSet: ptr<SbgSet>,
    tgtAtomIdx: i32,
    outIvs: ptr<SbgInterval>
  ): bool {
    let dims: i32 = self.dims;
    let pOff: i32 = pieceIdx * dims;
    for (let d: i32 = 0; d < dims; d += 1) {
      let g: i32 = self.gains[pOff + d];
      let o: i32 = self.offVals[pOff + d];
      let domIv: SbgInterval = domSet.atomAt(domAtomIdx, d);
      let tgtIv: SbgInterval = tgtSet.atomAt(tgtAtomIdx, d);
      if (g == 0) {
        if (!tgtIv.isIn(o)) return false;
        outIvs[d] = domIv;
      } else {
        let fwdDom: SbgInterval = domIv.scale(g).shift(o);
        let common: SbgInterval = fwdDom.cap(tgtIv);
        if (common.isEmpty()) return false;
        let yLo: i32 = g > 0 ? common.lo : common.hi;
        let yHi: i32 = g > 0 ? common.hi : common.lo;
        let xLo: i32 = (yLo - o) / g;
        let xHi: i32 = (yHi - o) / g;
        let absG: i32 = g < 0 ? -g : g;
        let xStep: i32 = common.step / absG;
        if (xStep < 1) xStep = 1;
        let loB: i32 = xLo < xHi ? xLo : xHi;
        let hiB: i32 = xLo > xHi ? xLo : xHi;
        let pre: SbgInterval = SbgInterval.make(loB, xStep, hiB).cap(domIv);
        if (pre.isEmpty()) return false;
        outIvs[d] = pre;
      }
    }
    return true;
  }

  export fn preImage(self: ptr<SbgPwlMap>, targetSet: ptr<SbgSet>): ptr<SbgSet> {
    let dims: i32 = self.dims;
    let out: ptr<SbgSet> = SbgSet.empty(dims);
    if (targetSet.isEmpty() || self.isEmpty()) return out;
    let ivBuf: ptr<SbgInterval> = stdAlloc(dims * (sizeof(SbgInterval) as i32)) as ptr<SbgInterval>;
    for (let i: i32 = 0; i < self.pieceCount; i += 1) {
      let dSet: ptr<SbgSet> = self.doms[i] as ptr<SbgSet>;
      for (let da: i32 = 0; da < dSet.atomCount; da += 1) {
        for (let ta: i32 = 0; ta < targetSet.atomCount; ta += 1) {
          if (self.preImageAtomPair(i, dSet, da, targetSet, ta, ivBuf)) {
            out.addAtomDisjoint(ivBuf);
          }
        }
      }
    }
    out.compactAtoms();
    return out;
  }

  export fn combine(self: ptr<SbgPwlMap>, other: ptr<SbgPwlMap>): ptr<SbgPwlMap> {
    if (self.isEmpty()) return other.clone();
    if (other.isEmpty()) return self.clone();
    let dims: i32 = self.dims;
    let out: ptr<SbgPwlMap> = self.clone();
    for (let i: i32 = 0; i < other.pieceCount; i += 1) {
      let gPtr: ptr<i32> = ((other.gains as usize) + ((i * dims * 4) as usize)) as ptr<i32>;
      let oPtr: ptr<i32> = ((other.offVals as usize) + ((i * dims * 4) as usize)) as ptr<i32>;
      out.addPiece(other.doms[i] as ptr<SbgSet>, gPtr, oPtr);
    }
    return out;
  }

  // Composition (this o other)(x) = this(other(x))
  export fn compPW(self: ptr<SbgPwlMap>, other: ptr<SbgPwlMap>): ptr<SbgPwlMap> {
    let dims: i32 = self.dims;
    let out: ptr<SbgPwlMap> = SbgPwlMap.empty(dims);
    if (self.isEmpty() || other.isEmpty()) return out;

    let ivImg: ptr<SbgInterval> = stdAlloc(dims * (sizeof(SbgInterval) as i32)) as ptr<SbgInterval>;
    let ivPre: ptr<SbgInterval> = stdAlloc(dims * (sizeof(SbgInterval) as i32)) as ptr<SbgInterval>;
    let compG: ptr<i32> = stdAlloc(dims * 4) as ptr<i32>;
    let compO: ptr<i32> = stdAlloc(dims * 4) as ptr<i32>;

    for (let i2: i32 = 0; i2 < other.pieceCount; i2 += 1) {
      let dSet2: ptr<SbgSet> = other.doms[i2] as ptr<SbgSet>;
      let off2: i32 = i2 * dims;
      for (let a2: i32 = 0; a2 < dSet2.atomCount; a2 += 1) {
        let imgSet: ptr<SbgSet> = SbgSet.empty(dims);
        for (let d: i32 = 0; d < dims; d += 1) {
          let g: i32 = other.gains[off2 + d];
          let o: i32 = other.offVals[off2 + d];
          ivImg[d] = g == 0 ? SbgInterval.make(o, 1, o) : dSet2.atomAt(a2, d).scale(g).shift(o);
        }
        imgSet.pushRawAtom(ivImg);

        for (let i1: i32 = 0; i1 < self.pieceCount; i1 += 1) {
          let overlap: ptr<SbgSet> = (self.doms[i1] as ptr<SbgSet>).cap(imgSet);
          if (overlap.isEmpty()) continue;
          let off1: i32 = i1 * dims;
          for (let oa: i32 = 0; oa < overlap.atomCount; oa += 1) {
            if (other.preImageAtomPair(i2, dSet2, a2, overlap, oa, ivPre)) {
              let subSet: ptr<SbgSet> = SbgSet.empty(dims);
              subSet.pushRawAtom(ivPre);
              for (let d: i32 = 0; d < dims; d += 1) {
                let g1: i32 = self.gains[off1 + d];
                let o1: i32 = self.offVals[off1 + d];
                let g2: i32 = other.gains[off2 + d];
                let o2: i32 = other.offVals[off2 + d];
                compG[d] = g1 * g2;
                compO[d] = g1 * o2 + o1;
              }
              out.addPiece(subSet, compG, compO);
            }
          }
        }
      }
    }
    return out;
  }

  export fn minInv(self: ptr<SbgPwlMap>, subDom: ptr<SbgSet>): ptr<SbgPwlMap> {
    let restricted: ptr<SbgPwlMap> = (subDom as usize) != 0 ? self.restrictMap(subDom) : self;
    let dims: i32 = self.dims;
    let out: ptr<SbgPwlMap> = SbgPwlMap.empty(dims);
    let coveredImg: ptr<SbgSet> = SbgSet.empty(dims);

    let ivImg: ptr<SbgInterval> = stdAlloc(dims * (sizeof(SbgInterval) as i32)) as ptr<SbgInterval>;
    let invG: ptr<i32> = stdAlloc(dims * 4) as ptr<i32>;
    let invO: ptr<i32> = stdAlloc(dims * 4) as ptr<i32>;

    for (let i: i32 = 0; i < restricted.pieceCount; i += 1) {
      let dSet: ptr<SbgSet> = restricted.doms[i] as ptr<SbgSet>;
      let off: i32 = i * dims;
      let isBij: bool = true;
      for (let d: i32 = 0; d < dims; d += 1) {
        let g: i32 = restricted.gains[off + d];
        if (g != 1 && g != -1) {
          isBij = false;
          break;
        }
      }
      for (let a: i32 = 0; a < dSet.atomCount; a += 1) {
        let imgAtomSet: ptr<SbgSet> = SbgSet.empty(dims);
        for (let d: i32 = 0; d < dims; d += 1) {
          let g: i32 = restricted.gains[off + d];
          let o: i32 = restricted.offVals[off + d];
          ivImg[d] = g == 0 ? SbgInterval.make(o, 1, o) : dSet.atomAt(a, d).scale(g).shift(o);
        }
        imgAtomSet.pushRawAtom(ivImg);
        let newImg: ptr<SbgSet> = imgAtomSet.diff(coveredImg);
        if (newImg.isEmpty()) continue;
        coveredImg = coveredImg.unite(newImg);

        if (isBij) {
          for (let d: i32 = 0; d < dims; d += 1) {
            let g: i32 = restricted.gains[off + d];
            invG[d] = g;
            invO[d] = -g * restricted.offVals[off + d];
          }
          out.addPiece(newImg, invG, invO);
        } else {
          for (let d: i32 = 0; d < dims; d += 1) {
            invG[d] = 0;
            invO[d] = dSet.atomAt(a, d).lo;
          }
          out.addPiece(newImg, invG, invO);
        }
      }
    }
    return out;
  }

  export fn equalImage(self: ptr<SbgPwlMap>, other: ptr<SbgPwlMap>): ptr<SbgSet> {
    let dims: i32 = self.dims;
    let out: ptr<SbgSet> = SbgSet.empty(dims);
    let ivBuf: ptr<SbgInterval> = stdAlloc(dims * (sizeof(SbgInterval) as i32)) as ptr<SbgInterval>;

    for (let i1: i32 = 0; i1 < self.pieceCount; i1 += 1) {
      let off1: i32 = i1 * dims;
      let dSet1: ptr<SbgSet> = self.doms[i1] as ptr<SbgSet>;
      for (let i2: i32 = 0; i2 < other.pieceCount; i2 += 1) {
        let shared: ptr<SbgSet> = dSet1.cap(other.doms[i2] as ptr<SbgSet>);
        if (shared.isEmpty()) continue;
        let off2: i32 = i2 * dims;
        for (let a: i32 = 0; a < shared.atomCount; a += 1) {
          let ok: bool = true;
          for (let d: i32 = 0; d < dims; d += 1) {
            let g1: i32 = self.gains[off1 + d];
            let o1: i32 = self.offVals[off1 + d];
            let g2: i32 = other.gains[off2 + d];
            let o2: i32 = other.offVals[off2 + d];
            let iv: SbgInterval = shared.atomAt(a, d);
            if (g1 == g2) {
              if (o1 != o2) {
                ok = false;
                break;
              }
              ivBuf[d] = iv;
            } else {
              let dg: i32 = g1 - g2;
              let doff: i32 = o2 - o1;
              if (doff % dg != 0) {
                ok = false;
                break;
              }
              let xSol: i32 = doff / dg;
              if (!iv.isIn(xSol)) {
                ok = false;
                break;
              }
              ivBuf[d] = SbgInterval.make(xSol, 1, xSol);
            }
          }
          if (ok) out.addAtomDisjoint(ivBuf);
        }
      }
    }
    out.compactAtoms();
    return out;
  }

  export fn equals(self: ptr<SbgPwlMap>, other: ptr<SbgPwlMap>): bool {
    let d1: ptr<SbgSet> = self.dom();
    let d2: ptr<SbgSet> = other.dom();
    if (!d1.equals(d2)) return false;
    return self.equalImage(other).equals(d1);
  }

  export fn mapInf(self: ptr<SbgPwlMap>, maxIters: i32): ptr<SbgPwlMap> {
    let iters: i32 = maxIters > 0 ? maxIters : 32;
    let dims: i32 = self.dims;
    let fullDom: ptr<SbgSet> = self.dom();
    let curr: ptr<SbgPwlMap> = SbgPwlMap.empty(dims);

    let ptBuf: ptr<i32> = stdAlloc(dims * 4) as ptr<i32>;
    let zeroG: ptr<i32> = stdAlloc(dims * 4) as ptr<i32>;
    let cOff: ptr<i32> = stdAlloc(dims * 4) as ptr<i32>;
    for (let d: i32 = 0; d < dims; d += 1) zeroG[d] = 0;

    // Accelerate 1D negative unit-step translations x -> x - step inside finite atom
    for (let i: i32 = 0; i < self.pieceCount; i += 1) {
      let offI: i32 = i * dims;
      let isTrans: bool = dims == 1 && self.gains[offI] == 1 && self.offVals[offI] != 0;
      let dSet: ptr<SbgSet> = self.doms[i] as ptr<SbgSet>;
      if (!isTrans) {
        let gPtr: ptr<i32> = ((self.gains as usize) + ((offI * 4) as usize)) as ptr<i32>;
        let oPtr: ptr<i32> = ((self.offVals as usize) + ((offI * 4) as usize)) as ptr<i32>;
        curr.addPiece(dSet, gPtr, oPtr);
      } else {
        let shiftVal: i32 = self.offVals[offI];
        for (let a: i32 = 0; a < dSet.atomCount; a += 1) {
          let iv: SbgInterval = dSet.atomAt(a, 0);
          let absShift: i32 = shiftVal < 0 ? -shiftVal : shiftVal;
          let atomSet: ptr<SbgSet> = SbgSet.fromInterval(iv.lo, iv.step, iv.hi);
          if (shiftVal < 0 && absShift == iv.step) {
            ptBuf[0] = iv.lo + shiftVal;
            cOff[0] = fullDom.isIn(ptBuf) ? ptBuf[0] : iv.lo;
            curr.addPiece(atomSet, zeroG, cOff);
          } else {
            let gPtr: ptr<i32> = ((self.gains as usize) + ((offI * 4) as usize)) as ptr<i32>;
            let oPtr: ptr<i32> = ((self.offVals as usize) + ((offI * 4) as usize)) as ptr<i32>;
            curr.addPiece(atomSet, gPtr, oPtr);
          }
        }
      }
    }

    for (let it: i32 = 0; it < iters; it += 1) {
      let next: ptr<SbgPwlMap> = curr.compPW(curr).combine(curr);
      if (next.equalImage(curr).equals(curr.dom())) return next;
      curr = next;
    }
    return curr;
  }
}

// ============================================================================
// Set-Based Graph (SbgGraph), Connected Components, & SBG Bipartite Matching
// ============================================================================

export struct SbgMatchResult {
  status: SbgMatchStatus;
  matchedEdges: ptr<SbgSet>;
  matchedUnknowns: ptr<SbgSet>;
  matchedEquations: ptr<SbgSet>;
  isFullEquationMatch: bool;
}

export struct SbgGraph {
  dims: i32;
  vSet: ptr<SbgSet>;
  eSet: ptr<SbgSet>;
  map1: ptr<SbgPwlMap>; // mapU: E -> U
  map2: ptr<SbgPwlMap>; // mapF: E -> F

  // Explicit SoA vector node & edge registry
  nodeCount: i32;
  nodeCap: i32;
  nodeKinds: ptr<i32>;
  nodeArenaIds: ptr<i32>;
  nodeDoms: ptr<usize>;

  edgeCount: i32;
  edgeCap: i32;
  edgeEqNodes: ptr<i32>;
  edgeUnkNodes: ptr<i32>;
  edgeDoms: ptr<usize>;
  edgeGains: ptr<i32>;
  edgeOffsets: ptr<i32>;

  export fn create(
    dims: i32,
    vSet: ptr<SbgSet>,
    eSet: ptr<SbgSet>,
    map1: ptr<SbgPwlMap>,
    map2: ptr<SbgPwlMap>
  ): ptr<SbgGraph> {
    let d: i32 = dims > 0 ? dims : 1;
    let g: ptr<SbgGraph> = stdAlloc(sizeof(SbgGraph) as i32) as ptr<SbgGraph>;
    g.dims = d;
    g.vSet = (vSet as usize) != 0 ? vSet : SbgSet.empty(d);
    g.eSet = (eSet as usize) != 0 ? eSet : SbgSet.empty(d);
    g.map1 = (map1 as usize) != 0 ? map1 : SbgPwlMap.empty(d);
    g.map2 = (map2 as usize) != 0 ? map2 : SbgPwlMap.empty(d);

    g.nodeCount = 0;
    g.nodeCap = 16;
    g.nodeKinds = stdAlloc(16 * 4) as ptr<i32>;
    g.nodeArenaIds = stdAlloc(16 * 4) as ptr<i32>;
    g.nodeDoms = stdAlloc(16 * 8) as ptr<usize>;

    g.edgeCount = 0;
    g.edgeCap = 32;
    g.edgeEqNodes = stdAlloc(32 * 4) as ptr<i32>;
    g.edgeUnkNodes = stdAlloc(32 * 4) as ptr<i32>;
    g.edgeDoms = stdAlloc(32 * 8) as ptr<usize>;
    g.edgeGains = stdAlloc(32 * d * 4) as ptr<i32>;
    g.edgeOffsets = stdAlloc(32 * d * 4) as ptr<i32>;
    return g;
  }

  export fn addNode(self: ptr<SbgGraph>, kind: SbgNodeKind, arenaId: i32, dom: ptr<SbgSet>): SbgNodeId {
    if (self.nodeCount >= self.nodeCap) {
      let nc: i32 = self.nodeCap * 2;
      let nk: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let na: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nd: ptr<usize> = stdAlloc(nc * 8) as ptr<usize>;
      for (let i: i32 = 0; i < self.nodeCount; i += 1) {
        nk[i] = self.nodeKinds[i];
        na[i] = self.nodeArenaIds[i];
        nd[i] = self.nodeDoms[i];
      }
      self.nodeKinds = nk;
      self.nodeArenaIds = na;
      self.nodeDoms = nd;
      self.nodeCap = nc;
    }
    let id: i32 = self.nodeCount;
    self.nodeKinds[id] = kind as i32;
    self.nodeArenaIds[id] = arenaId;
    self.nodeDoms[id] = dom as usize;
    self.nodeCount = id + 1;
    return id as SbgNodeId;
  }

  export fn addEdge(
    self: ptr<SbgGraph>,
    eqNode: SbgNodeId,
    unkNode: SbgNodeId,
    dom: ptr<SbgSet>,
    gain: ptr<i32>,
    off: ptr<i32>
  ): SbgEdgeId {
    let d: i32 = self.dims;
    if (self.edgeCount >= self.edgeCap) {
      let nc: i32 = self.edgeCap * 2;
      let nEq: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nUn: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nDm: ptr<usize> = stdAlloc(nc * 8) as ptr<usize>;
      let nGn: ptr<i32> = stdAlloc(nc * d * 4) as ptr<i32>;
      let nOf: ptr<i32> = stdAlloc(nc * d * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.edgeCount; i += 1) {
        nEq[i] = self.edgeEqNodes[i];
        nUn[i] = self.edgeUnkNodes[i];
        nDm[i] = self.edgeDoms[i];
      }
      for (let i: i32 = 0; i < self.edgeCount * d; i += 1) {
        nGn[i] = self.edgeGains[i];
        nOf[i] = self.edgeOffsets[i];
      }
      self.edgeEqNodes = nEq;
      self.edgeUnkNodes = nUn;
      self.edgeDoms = nDm;
      self.edgeGains = nGn;
      self.edgeOffsets = nOf;
      self.edgeCap = nc;
    }
    let id: i32 = self.edgeCount;
    self.edgeEqNodes[id] = eqNode as i32;
    self.edgeUnkNodes[id] = unkNode as i32;
    self.edgeDoms[id] = dom as usize;
    let base: i32 = id * d;
    for (let k: i32 = 0; k < d; k += 1) {
      self.edgeGains[base + k] = gain[k];
      self.edgeOffsets[base + k] = off[k];
    }
    self.edgeCount = id + 1;
    return id as SbgEdgeId;
  }

  export fn connectedComponents(self: ptr<SbgGraph>): ptr<SbgPwlMap> {
    if (self.vSet.isEmpty()) return SbgPwlMap.empty(self.dims);
    let rmap: ptr<SbgPwlMap> = SbgPwlMap.identity(self.vSet);
    if (self.eSet.isEmpty()) return rmap;

    let dims: i32 = self.dims;
    let uMin: ptr<i32> = stdAlloc(dims * 4) as ptr<i32>;
    let vMin: ptr<i32> = stdAlloc(dims * 4) as ptr<i32>;
    let idG: ptr<i32> = stdAlloc(dims * 4) as ptr<i32>;
    let idO: ptr<i32> = stdAlloc(dims * 4) as ptr<i32>;
    for (let d: i32 = 0; d < dims; d += 1) {
      idG[d] = 1;
      idO[d] = 0;
    }

    for (let iter: i32 = 0; iter < 32; iter += 1) {
      let map1Comp: ptr<SbgPwlMap> = rmap.compPW(self.map1);
      let map2Comp: ptr<SbgPwlMap> = rmap.compPW(self.map2);

      let ediff1: ptr<SbgSet> = self.eSet.diff(map1Comp.equalImage(map2Comp));
      let rmap1: ptr<SbgPwlMap> = map2Comp.compPW(map1Comp.minInv(ediff1)).combine(rmap);

      let map1Comp2: ptr<SbgPwlMap> = rmap1.compPW(self.map1);
      let map2Comp2: ptr<SbgPwlMap> = rmap1.compPW(self.map2);
      let ediff2: ptr<SbgSet> = self.eSet.diff(map2Comp2.equalImage(map1Comp2));
      let rmap2: ptr<SbgPwlMap> = map1Comp2.compPW(map2Comp2.minInv(ediff2)).combine(rmap1);

      let combined: ptr<SbgPwlMap> = SbgPwlMap.empty(dims);

      // Symmetrize: ensure higher indices map to lower indices
      for (let ea: i32 = 0; ea < self.eSet.atomCount; ea += 1) {
        let eAtomSet: ptr<SbgSet> = SbgSet.empty(dims);
        let ivBuf: ptr<SbgInterval> = stdAlloc(dims * (sizeof(SbgInterval) as i32)) as ptr<SbgInterval>;
        for (let d: i32 = 0; d < dims; d += 1) ivBuf[d] = self.eSet.atomAt(ea, d);
        eAtomSet.pushRawAtom(ivBuf);

        let uSet: ptr<SbgSet> = self.map1.image(eAtomSet);
        let vSet: ptr<SbgSet> = self.map2.image(eAtomSet);
        if (uSet.minElem(uMin) && vSet.minElem(vMin)) {
          let cmp: i32 = sbgComparePointsLex(uMin, vMin, dims);
          if (cmp < 0) {
            let vToU: ptr<SbgPwlMap> = self.map1.restrictMap(eAtomSet).compPW(self.map2.restrictMap(eAtomSet).minInv(eAtomSet));
            combined = combined.combine(vToU);
          } else if (cmp > 0) {
            let uToV: ptr<SbgPwlMap> = self.map2.restrictMap(eAtomSet).compPW(self.map1.restrictMap(eAtomSet).minInv(eAtomSet));
            combined = combined.combine(uToV);
          }
        }
      }

      for (let p: i32 = 0; p < rmap2.pieceCount; p += 1) {
        let offP: i32 = p * dims;
        let allUnitGain: bool = true;
        let hasPosShift: bool = false;
        for (let d: i32 = 0; d < dims; d += 1) {
          if (rmap2.gains[offP + d] != 1) allUnitGain = false;
          if (rmap2.offVals[offP + d] > 0) hasPosShift = true;
        }
        let dSet: ptr<SbgSet> = rmap2.doms[p] as ptr<SbgSet>;
        if (allUnitGain && hasPosShift) {
          combined.addPiece(dSet, idG, idO);
        } else {
          let gPtr: ptr<i32> = ((rmap2.gains as usize) + ((offP * 4) as usize)) as ptr<i32>;
          let oPtr: ptr<i32> = ((rmap2.offVals as usize) + ((offP * 4) as usize)) as ptr<i32>;
          combined.addPiece(dSet, gPtr, oPtr);
        }
      }
      combined = combined.combine(rmap2);

      let nextRmap: ptr<SbgPwlMap> = combined.mapInf(32);
      if (nextRmap.equals(rmap)) return nextRmap;
      rmap = nextRmap;
    }
    return rmap;
  }

  fn findAugmentingSetPath(
    self: ptr<SbgGraph>,
    mSet: ptr<SbgSet>,
    fStart: ptr<SbgSet>,
    outAdd: ptr<usize>,
    outRem: ptr<usize>
  ): bool {
    let dims: i32 = self.dims;
    let emptyS: ptr<SbgSet> = SbgSet.empty(dims);
    let unmatchedEdges: ptr<SbgSet> = self.eSet.diff(mSet);
    let matchedU: ptr<SbgSet> = self.map1.image(mSet);

    // Step 1: Direct unmatched edges from fStart to free U
    let cand1: ptr<SbgSet> = self.map2.restrictMap(unmatchedEdges).preImage(fStart);
    let free1: ptr<SbgSet> = cand1.diff(self.map1.preImage(matchedU));
    if (!free1.isEmpty()) {
      let injF: ptr<SbgSet> = self.map2.restrictMap(free1).minInv(0 as ptr<SbgSet>).image(0 as ptr<SbgSet>);
      let injBoth: ptr<SbgSet> = self.map1.restrictMap(injF).minInv(0 as ptr<SbgSet>).image(0 as ptr<SbgSet>);
      if (!injBoth.isEmpty()) {
        outAdd[0] = injBoth as usize;
        outRem[0] = emptyS as usize;
        return true;
      }
    }

    // Step 1.5: O(1) Set-Interval Shift Augmentation
    let ivBuf: ptr<SbgInterval> = stdAlloc(dims * (sizeof(SbgInterval) as i32)) as ptr<SbgInterval>;
    for (let ua: i32 = 0; ua < unmatchedEdges.atomCount; ua += 1) {
      let uEdgeSet: ptr<SbgSet> = SbgSet.empty(dims);
      for (let d: i32 = 0; d < dims; d += 1) ivBuf[d] = unmatchedEdges.atomAt(ua, d);
      uEdgeSet.pushRawAtom(ivBuf);

      let uF: ptr<SbgSet> = self.map2.image(uEdgeSet);
      if (uF.cap(fStart).isEmpty()) continue;
      let displacedF: ptr<SbgSet> = uF.diff(fStart);
      let mSub: ptr<SbgSet> = self.map2.restrictMap(mSet).preImage(displacedF);
      if (self.map2.image(mSub).equals(displacedF)) {
        let freedU: ptr<SbgSet> = self.map1.image(mSub);
        let stillOccU: ptr<SbgSet> = matchedU.diff(freedU);
        let targetU: ptr<SbgSet> = self.map1.image(uEdgeSet);
        if (targetU.cap(stillOccU).isEmpty() && targetU.size() == uEdgeSet.size()) {
          outAdd[0] = uEdgeSet as usize;
          outRem[0] = mSub as usize;
          return true;
        }
      }
    }

    // Step 2: Multi-hop alternating BFS/DFS
    let visitedF: ptr<SbgSet> = fStart.clone();
    let visitedU: ptr<SbgSet> = SbgSet.empty(dims);
    let maxLayers: i32 = 64;
    let layerUnm: ptr<usize> = stdAlloc(maxLayers * 8) as ptr<usize>;
    let layerMat: ptr<usize> = stdAlloc(maxLayers * 8) as ptr<usize>;
    let layerCnt: i32 = 0;
    let frontierF: ptr<SbgSet> = fStart;

    for (let depth: i32 = 0; depth < maxLayers; depth += 1) {
      let eOut: ptr<SbgSet> = self.map2.restrictMap(unmatchedEdges).preImage(frontierF).diff(self.map1.preImage(visitedU));
      if (eOut.isEmpty()) break;

      let eToFreeU: ptr<SbgSet> = eOut.diff(self.map1.preImage(matchedU));
      if (!eToFreeU.isEmpty()) {
        let fInj: ptr<SbgSet> = self.map2.restrictMap(eToFreeU).minInv(0 as ptr<SbgSet>).image(0 as ptr<SbgSet>);
        let activeAdd: ptr<SbgSet> = self.map1.restrictMap(fInj).minInv(0 as ptr<SbgSet>).image(0 as ptr<SbgSet>);
        let totalAdd: ptr<SbgSet> = activeAdd;
        let totalRem: ptr<SbgSet> = SbgSet.empty(dims);

        let l: i32 = layerCnt - 1;
        while (l >= 0) {
          let lUnm: ptr<SbgSet> = layerUnm[l] as ptr<SbgSet>;
          let lMat: ptr<SbgSet> = layerMat[l] as ptr<SbgSet>;
          let neededF: ptr<SbgSet> = self.map2.image(activeAdd);
          let mEdges: ptr<SbgSet> = self.map2.restrictMap(lMat).preImage(neededF);
          totalRem = totalRem.unite(mEdges);
          let neededU: ptr<SbgSet> = self.map1.image(mEdges);
          let prevAdd: ptr<SbgSet> = self.map2
            .restrictMap(self.map1.restrictMap(lUnm).preImage(neededU))
            .minInv(0 as ptr<SbgSet>)
            .image(0 as ptr<SbgSet>);
          totalAdd = totalAdd.unite(prevAdd);
          activeAdd = prevAdd;
          l -= 1;
        }
        outAdd[0] = totalAdd as usize;
        outRem[0] = totalRem as usize;
        return true;
      }

      let reachedU: ptr<SbgSet> = self.map1.image(eOut);
      visitedU = visitedU.unite(reachedU);
      let eMatched: ptr<SbgSet> = self.map1.restrictMap(mSet).preImage(reachedU);
      if (eMatched.isEmpty()) break;
      let nextF: ptr<SbgSet> = self.map2.image(eMatched).diff(visitedF);
      if (nextF.isEmpty()) break;
      visitedF = visitedF.unite(nextF);
      layerUnm[layerCnt] = eOut as usize;
      layerMat[layerCnt] = eMatched as usize;
      layerCnt += 1;
      frontierF = nextF;
    }

    return false;
  }

  export fn matchBipartite(self: ptr<SbgGraph>): SbgMatchResult {
    let dims: i32 = self.dims;
    let mSet: ptr<SbgSet> = SbgSet.empty(dims);
    if (self.eSet.isEmpty()) {
      return SbgMatchResult {
        status: SbgMatchStatus.Full,
        matchedEdges: mSet,
        matchedUnknowns: SbgSet.empty(dims),
        matchedEquations: SbgSet.empty(dims),
        isFullEquationMatch: true,
      };
    }

    let ivBuf: ptr<SbgInterval> = stdAlloc(dims * (sizeof(SbgInterval) as i32)) as ptr<SbgInterval>;

    // Greedy initial set-based assignment
    for (let ea: i32 = 0; ea < self.eSet.atomCount; ea += 1) {
      let eAtomSet: ptr<SbgSet> = SbgSet.empty(dims);
      for (let d: i32 = 0; d < dims; d += 1) ivBuf[d] = self.eSet.atomAt(ea, d);
      eAtomSet.pushRawAtom(ivBuf);

      let matchedU: ptr<SbgSet> = self.map1.image(mSet);
      let matchedF: ptr<SbgSet> = self.map2.image(mSet);
      let freeBoth: ptr<SbgSet> = eAtomSet.diff(self.map1.preImage(matchedU)).diff(self.map2.preImage(matchedF));
      if (!freeBoth.isEmpty()) {
        let uniqueF: ptr<SbgSet> = self.map2.restrictMap(freeBoth).minInv(0 as ptr<SbgSet>).image(0 as ptr<SbgSet>);
        let uniqueBoth: ptr<SbgSet> = self.map1.restrictMap(uniqueF).minInv(0 as ptr<SbgSet>).image(0 as ptr<SbgSet>);
        mSet = mSet.unite(uniqueBoth);
      }
    }

    let allF: ptr<SbgSet> = self.map2.image(self.eSet);
    let addOut: ptr<usize> = stdAlloc(8) as ptr<usize>;
    let remOut: ptr<usize> = stdAlloc(8) as ptr<usize>;

    for (let iter: i32 = 0; iter < 64; iter += 1) {
      let matchedF: ptr<SbgSet> = self.map2.image(mSet);
      let unmatchedF: ptr<SbgSet> = allF.diff(matchedF);
      if (unmatchedF.isEmpty()) break;

      let augmented: bool = false;
      for (let fa: i32 = 0; fa < unmatchedF.atomCount; fa += 1) {
        let fStart: ptr<SbgSet> = SbgSet.empty(dims);
        for (let d: i32 = 0; d < dims; d += 1) ivBuf[d] = unmatchedF.atomAt(fa, d);
        fStart.pushRawAtom(ivBuf);
        if (self.findAugmentingSetPath(mSet, fStart, addOut, remOut)) {
          let addS: ptr<SbgSet> = addOut[0] as ptr<SbgSet>;
          let remS: ptr<SbgSet> = remOut[0] as ptr<SbgSet>;
          mSet = mSet.diff(remS).unite(addS);
          augmented = true;
          break;
        }
      }
      if (!augmented) break;
    }

    let finalU: ptr<SbgSet> = self.map1.image(mSet);
    let finalF: ptr<SbgSet> = self.map2.image(mSet);
    let fullMatch: bool = allF.diff(finalF).isEmpty();
    let st: SbgMatchStatus = fullMatch
      ? SbgMatchStatus.Full
      : (mSet.isEmpty() ? SbgMatchStatus.Unmatched : SbgMatchStatus.Partial);

    return SbgMatchResult {
      status: st,
      matchedEdges: mSet,
      matchedUnknowns: finalU,
      matchedEquations: finalF,
      isFullEquationMatch: fullMatch,
    };
  }
}

// ============================================================================
// Vector Causalization & Loop Splitting Helpers
// ============================================================================

export struct SbgVectorUsage {
  varIdx: i32;
  isDerivative: bool;
  dims: i32;
  isLoopIndexed: ptr<u8>;
  coeff: ptr<i32>;
  offVal: ptr<i32>;

  export fn create(varIdx: i32, isDerivative: bool, dims: i32): ptr<SbgVectorUsage> {
    let d: i32 = dims > 0 ? dims : 1;
    let u: ptr<SbgVectorUsage> = stdAlloc(sizeof(SbgVectorUsage) as i32) as ptr<SbgVectorUsage>;
    u.varIdx = varIdx;
    u.isDerivative = isDerivative;
    u.dims = dims;
    u.isLoopIndexed = stdAlloc(d) as ptr<u8>;
    u.coeff = stdAlloc(d * 4) as ptr<i32>;
    u.offVal = stdAlloc(d * 4) as ptr<i32>;
    for (let i: i32 = 0; i < d; i += 1) {
      u.isLoopIndexed[i] = 1 as u8;
      u.coeff[i] = 1;
      u.offVal[i] = 0;
    }
    return u;
  }

  export fn eqToUnknownMdi(self: ptr<SbgVectorUsage>, eqMdi: ptr<SbgMdi>): ptr<SbgMdi> {
    if (eqMdi.isEmpty()) return eqMdi.clone();
    if (self.dims == 0) return SbgMdi.from1D(1, 1, 1);
    let out: ptr<SbgMdi> = SbgMdi.create(self.dims);
    for (let d: i32 = 0; d < self.dims; d += 1) {
      let c: i32 = self.coeff[d];
      let o: i32 = self.offVal[d];
      if (self.isLoopIndexed[d] == (0 as u8) || c == 0) {
        out.ivs[d] = SbgInterval.make(o, 1, o);
      } else {
        let eqDim: i32 = d < eqMdi.dims ? d : eqMdi.dims - 1;
        out.ivs[d] = eqMdi.ivs[eqDim].scale(c).shift(o);
      }
    }
    return out;
  }

  export fn unknownToEqMdi(self: ptr<SbgVectorUsage>, unkMdi: ptr<SbgMdi>, eqDomain: ptr<SbgMdi>): ptr<SbgMdi> {
    if (unkMdi.isEmpty() || eqDomain.isEmpty()) return SbgMdi.create(eqDomain.dims);
    if (self.dims == 0) return eqDomain.clone();
    let out: ptr<SbgMdi> = eqDomain.clone();
    for (let d: i32 = 0; d < self.dims; d += 1) {
      let c: i32 = self.coeff[d];
      let o: i32 = self.offVal[d];
      let uIv: SbgInterval = unkMdi.ivs[d];
      if (self.isLoopIndexed[d] == (0 as u8) || c == 0) {
        if (!uIv.isIn(o)) return SbgMdi.create(eqDomain.dims);
      } else {
        let eqDim: i32 = d < out.dims ? d : out.dims - 1;
        let eqIv: SbgInterval = out.ivs[eqDim];
        let inter: SbgInterval = eqIv.scale(c).shift(o).cap(uIv);
        if (inter.isEmpty()) return SbgMdi.create(eqDomain.dims);
        let lo: i32 = (inter.lo - o) / c;
        let hi: i32 = (inter.hi - o) / c;
        let absC: i32 = c < 0 ? -c : c;
        let st: i32 = inter.step / absC;
        if (st < 1) st = 1;
        let loB: i32 = lo < hi ? lo : hi;
        let hiB: i32 = lo > hi ? lo : hi;
        out.ivs[eqDim] = SbgInterval.make(loB, st, hiB).cap(eqIv);
      }
    }
    return out;
  }
}

// ============================================================================
// Vector Alias Elimination Table (SoA layout, O(1) without unrolling loops)
// ============================================================================

export struct SbgVectorAliasTable {
  count: i32;
  cap: i32;
  elimVarIds: ptr<i32>;
  targetVarIds: ptr<i32>; // -1 when bound to constant
  aliasKinds: ptr<i32>;   // SbgAliasKind
  indexShifts: ptr<i32>;
  signs: ptr<i32>;        // +1 or -1
  constExprIds: ptr<i32>;

  export fn create(initCap: i32): ptr<SbgVectorAliasTable> {
    let cap: i32 = initCap > 8 ? initCap : 16;
    let t: ptr<SbgVectorAliasTable> = stdAlloc(sizeof(SbgVectorAliasTable) as i32) as ptr<SbgVectorAliasTable>;
    t.count = 0;
    t.cap = cap;
    t.elimVarIds = stdAlloc(cap * 4) as ptr<i32>;
    t.targetVarIds = stdAlloc(cap * 4) as ptr<i32>;
    t.aliasKinds = stdAlloc(cap * 4) as ptr<i32>;
    t.indexShifts = stdAlloc(cap * 4) as ptr<i32>;
    t.signs = stdAlloc(cap * 4) as ptr<i32>;
    t.constExprIds = stdAlloc(cap * 4) as ptr<i32>;
    return t;
  }

  fn ensureCap(self: ptr<SbgVectorAliasTable>): void {
    if (self.count < self.cap) return;
    let nc: i32 = self.cap * 2;
    let nEv: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nTv: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nAk: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nIs: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nSg: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nCe: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < self.count; i += 1) {
      nEv[i] = self.elimVarIds[i];
      nTv[i] = self.targetVarIds[i];
      nAk[i] = self.aliasKinds[i];
      nIs[i] = self.indexShifts[i];
      nSg[i] = self.signs[i];
      nCe[i] = self.constExprIds[i];
    }
    self.elimVarIds = nEv;
    self.targetVarIds = nTv;
    self.aliasKinds = nAk;
    self.indexShifts = nIs;
    self.signs = nSg;
    self.constExprIds = nCe;
    self.cap = nc;
  }

  export fn findEntry(self: ptr<SbgVectorAliasTable>, varId: i32): i32 {
    for (let i: i32 = 0; i < self.count; i += 1) {
      if (self.elimVarIds[i] == varId) return i;
    }
    return -1;
  }

  // Registers `a[i + o1] = sign * b[i + o2]` if range covers [1..arrLen] completely.
  export fn tryAddVectorAlias(
    self: ptr<SbgVectorAliasTable>,
    elimVarId: i32,
    targetVarId: i32,
    rangeIv: SbgInterval,
    elimOff: i32,
    targetOff: i32,
    elimLen: i32,
    relSign: i32
  ): bool {
    if (elimVarId == targetVarId || rangeIv.isEmpty() || rangeIv.step != 1) return false;
    let covered: SbgInterval = rangeIv.shift(elimOff);
    if (covered.lo != 1 || covered.hi != elimLen) return false;
    if (self.findEntry(elimVarId) >= 0) return false;

    self.ensureCap();
    let idx: i32 = self.count;
    self.elimVarIds[idx] = elimVarId;
    self.targetVarIds[idx] = targetVarId;
    self.aliasKinds[idx] = SbgAliasKind.ArrayShift as i32;
    self.indexShifts[idx] = targetOff - elimOff;
    self.signs[idx] = relSign < 0 ? -1 : 1;
    self.constExprIds[idx] = -1;
    self.count = idx + 1;
    return true;
  }

  // Registers `a[i + o1] = constExpr` if range covers [1..arrLen] completely.
  export fn tryAddConstAlias(
    self: ptr<SbgVectorAliasTable>,
    elimVarId: i32,
    rangeIv: SbgInterval,
    elimOff: i32,
    elimLen: i32,
    constExprId: i32
  ): bool {
    if (rangeIv.isEmpty() || rangeIv.step != 1) return false;
    let covered: SbgInterval = rangeIv.shift(elimOff);
    if (covered.lo != 1 || covered.hi != elimLen) return false;
    if (self.findEntry(elimVarId) >= 0) return false;

    self.ensureCap();
    let idx: i32 = self.count;
    self.elimVarIds[idx] = elimVarId;
    self.targetVarIds[idx] = -1;
    self.aliasKinds[idx] = SbgAliasKind.ConstBind as i32;
    self.indexShifts[idx] = 0;
    self.signs[idx] = 1;
    self.constExprIds[idx] = constExprId;
    self.count = idx + 1;
    return true;
  }

  // Flattens transitive alias chains in-place (a -> b -> c ==> a -> c with summed shifts & multiplied signs).
  export fn resolveTransitive(self: ptr<SbgVectorAliasTable>): void {
    for (let i: i32 = 0; i < self.count; i += 1) {
      let curTarget: i32 = self.targetVarIds[i];
      let totalShift: i32 = self.indexShifts[i];
      let totalSign: i32 = self.signs[i];
      let curKind: i32 = self.aliasKinds[i];
      let curConst: i32 = self.constExprIds[i];
      let hops: i32 = 0;
      while (curTarget >= 0 && hops < self.count) {
        let nextIdx: i32 = self.findEntry(curTarget);
        if (nextIdx < 0) break;
        totalShift += self.indexShifts[nextIdx];
        totalSign *= self.signs[nextIdx];
        curKind = self.aliasKinds[nextIdx];
        curConst = self.constExprIds[nextIdx];
        curTarget = self.targetVarIds[nextIdx];
        hops += 1;
      }
      self.targetVarIds[i] = curTarget;
      self.indexShifts[i] = totalShift;
      self.signs[i] = totalSign;
      self.aliasKinds[i] = curKind;
      self.constExprIds[i] = curConst;
    }
  }

  export fn rewriteIndex(self: ptr<SbgVectorAliasTable>, varId: i32, rawIdx: i32, outTargetVar: ptr<i32>, outSign: ptr<i32>): i32 {
    let e: i32 = self.findEntry(varId);
    if (e < 0) {
      outTargetVar[0] = varId;
      outSign[0] = 1;
      return rawIdx;
    }
    outTargetVar[0] = self.targetVarIds[e];
    outSign[0] = self.signs[e];
    return rawIdx + self.indexShifts[e];
  }
}

@no_gc
export fn sbgSetSizeHot(s: ptr<SbgSet>): i32 {
  let total: i32 = 0;
  for (let a: i32 = 0; a < s.atomCount; a += 1) {
    let prod: i32 = 1;
    for (let d: i32 = 0; d < s.dims; d += 1) {
      let k: i32 = a * s.dims + d;
      let lo: i32 = s.loPtr[k];
      let st: i32 = s.stepPtr[k];
      let hi: i32 = s.hiPtr[k];
      let sz: i32 = hi < lo ? 0 : ((hi - lo) / (st <= 0 ? 1 : st)) + 1;
      prod *= sz;
    }
    total += prod;
  }
  return total;
}

@no_gc
export fn sbgSetIsInHot(s: ptr<SbgSet>, pt: ptr<i32>): bool {
  for (let a: i32 = 0; a < s.atomCount; a += 1) {
    let ok: bool = true;
    for (let d: i32 = 0; d < s.dims; d += 1) {
      let k: i32 = a * s.dims + d;
      let lo: i32 = s.loPtr[k];
      let st: i32 = s.stepPtr[k] <= 0 ? 1 : s.stepPtr[k];
      let hi: i32 = s.hiPtr[k];
      let x: i32 = pt[d];
      if (hi < lo || x < lo || x > hi || ((x - lo) % st != 0)) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

@no_gc
export fn sbgAliasResolveHot(t: ptr<SbgVectorAliasTable>): void {
  for (let i: i32 = 0; i < t.count; i += 1) {
    let curTarget: i32 = t.targetVarIds[i];
    let totalShift: i32 = t.indexShifts[i];
    let totalSign: i32 = t.signs[i];
    let curKind: i32 = t.aliasKinds[i];
    let curConst: i32 = t.constExprIds[i];
    let hops: i32 = 0;
    while (curTarget >= 0 && hops < t.count) {
      let nextIdx: i32 = -1;
      for (let j: i32 = 0; j < t.count; j += 1) {
        if (t.elimVarIds[j] == curTarget) {
          nextIdx = j;
          break;
        }
      }
      if (nextIdx < 0) break;
      totalShift += t.indexShifts[nextIdx];
      totalSign *= t.signs[nextIdx];
      curKind = t.aliasKinds[nextIdx];
      curConst = t.constExprIds[nextIdx];
      curTarget = t.targetVarIds[nextIdx];
      hops += 1;
    }
    t.targetVarIds[i] = curTarget;
    t.indexShifts[i] = totalShift;
    t.signs[i] = totalSign;
    t.aliasKinds[i] = curKind;
    t.constExprIds[i] = curConst;
  }
}
